'use strict';
// One in-memory authority per private room. Shared by Node and Cloudflare.
// The random guest invitation travels as the WebSocket subprotocol, never in
// the HTTP URL. The separate host credential is only sent in the first frame.
function allowParty(origin, host, protocol) {
  return (origin === 'https://' + host || origin === 'http://' + host) &&
    /^mz\.(?:[a-f0-9]{32}|[A-HJ-NP-Z2-9]{10})$/.test(protocol || '');
}

// Only public player identifiers travel over the socket, never iframe URLs.
const sources = new Set(['omni','flicky','ultra','multi','phantom','hindi']);
// Mesh voice/video seats, deliberately far below the 12 room seats: every
// participant uploads one copy of its own media per other participant, so the
// cost grows with the square of the group. Five is the ceiling a mid-range
// phone can still encode while it also decodes the movie.
const CALL_SEATS = 5;
// A WebRTC session description is a few kilobytes; everything else in this
// protocol is tiny. Two budgets rather than one, so carrying signalling here
// does not also raise the ceiling for chat or playback control.
const FRAME_MAX = 10240;
const SMALL_MAX = 1024;
const integer = (n, max) => Number.isSafeInteger(n) && n > 0 && n <= max;
function mediaFor(m) {
  if (!m || !integer(m.id, 2147483647)) return null;
  if (m.type === 'movie') return { type: 'movie', id: m.id };
  if (m.type === 'tv' && integer(m.season, 9999) && integer(m.episode, 99999)) {
    return { type: 'tv', id: m.id, season: m.season, episode: m.episode };
  }
  return null;
}

const clean = (value, limit) => typeof value === 'string'
  ? [...value.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g,' ').trim()].slice(0,limit).join('') : '';

class PartyRoom {
  constructor(dispose = () => {}) {
    this.dispose = dispose;
    this.peers = new Map();
    this.rev = 0;
    this.nextId = 0;
    this.settings = {title:'Movie night',capacity:12,locked:false,chat:true,theme:'gold'};
    this.passes = new Map();
    this.created = Date.now();
    this.host = null;
    this.state = { source: 'omni', playing: false, time: 0, rate: 1, at: Date.now() };
    this.timer = setInterval(() => this.check(), 2000);
    this.timer.unref?.();
  }

  attachIO(client) {
    // Keep the previous WebSocket clients working during rolling deployments.
    const socket = {
      get readyState() { return client.connected ? 1 : 3; },
      send: text => client.emit('party', JSON.parse(text)),
      close(code, reason) {
        client.emit('party:close', {code,reason});
        client.disconnect(true);
      },
      addEventListener(event, fn) {
        if (event === 'message') client.on('party', data => fn({data:JSON.stringify(data)}));
        else client.on(event === 'close' ? 'disconnect' : event, fn);
      }
    };
    this.attach(socket);
  }

  attach(socket) {
    if (this.closed || this.peers.size >= 16) return socket.close(4003, 'Room full');
    const peer = { socket, seen: Date.now(), joined: false, start: Date.now(), count: 0 };
    this.peers.set(socket, peer);
    socket.addEventListener('message', event => this.receive(peer, event.data));
    socket.addEventListener('error', () => this.remove(peer));
    socket.addEventListener('close', () => this.remove(peer));
  }

  send(peer, data) {
    const ws = peer.socket;
    if (ws.readyState !== 1) return;
    if (ws.bufferedAmount > 262144) return ws.close(4008, 'Slow connection');
    try { ws.send(JSON.stringify({ ...data, now: Date.now() })); }
    catch { this.remove(peer); }
  }

  broadcast(data, except) {
    for (const peer of this.peers.values()) {
      if (peer.joined && peer !== except) this.send(peer, data);
    }
  }

  presence() {
    const members = [];
    for (const peer of this.peers.values()) {
      if (peer.joined) members.push({id:peer.id,name:peer.name,host:peer===this.host,ready:peer.ready});
    }
    this.broadcast({op:'people',count:members.length,members,settings:this.settings,online:!!this.host});
  }

  seated() {
    let count = 0;
    for (const peer of this.peers.values()) if (peer.joined && peer.call) count++;
    return count;
  }

  // The roster is the only authority a browser trusts before it answers an
  // offer, so a signal from somebody the room has not seated is ignored.
  callMembers() {
    const members = [];
    for (const peer of this.peers.values()) {
      if (peer.joined && peer.call) {
        members.push({id:peer.id, name:peer.name, cam:peer.call.cam});
      }
    }
    return members;
  }

  calls() {
    this.broadcast({op:'call', seats:CALL_SEATS, members:this.callMembers()});
  }

  configure(settings) {
    if (!settings || typeof settings !== 'object') return;
    const s = this.settings;
    if (clean(settings.title,36)) s.title = clean(settings.title,36);
    if (integer(settings.capacity,12) && settings.capacity>=2) {
      const seats = [...this.peers.values()].filter(p => p.joined && p!==this.host).length + 1;
      if (settings.capacity >= seats) s.capacity=settings.capacity;
      else this.send(this.host,{op:'notice',text:'Capacity must fit everyone already here.'});
    }
    if (['gold','violet','mint'].includes(settings.theme)) s.theme=settings.theme;
    for (const flag of ['locked','chat']) if (typeof settings[flag]==='boolean') s[flag]=settings[flag];
  }

  receive(peer, text) {
    if (this.closed || !this.peers.has(peer.socket)) return;
    const now = Date.now();
    const reject = (reason, code = 4001) => {
      peer.socket.close(code, reason);
      this.remove(peer);
    };
    if (now - peer.start >= 1000) { peer.start = now; peer.count = 0; peer.signals = 0; }
    if (typeof text !== 'string' || text.length > FRAME_MAX) return reject('Invalid message');
    let msg;
    try { msg = JSON.parse(text); } catch { return reject('Invalid message'); }
    if (!msg || typeof msg.op !== 'string') return reject('Invalid message');
    // Establishing a five-way mesh needs an offer, an answer and a burst of
    // candidates for each pair. The browser batches candidates, which keeps a
    // normal join an order of magnitude below this ceiling.
    if (msg.op === 'signal') {
      if (++peer.signals > 90) return reject('Too many signals');
    } else if (++peer.count > 24 || text.length > SMALL_MAX) {
      return reject('Invalid message');
    }
    peer.seen = now;

    if (!peer.joined) {
      if (msg.op === 'create') {
        const media = mediaFor(msg.media);
        if (this.media) return reject('Room code already in use',4009);
        if (!media || typeof msg.key !== 'string' || !/^[a-f0-9]{64}$/.test(msg.key)) {
          return reject('Cannot create room');
        }
        this.media = media;
        this.key = msg.key;
        this.expires = now + 6 * 3600000;
        this.host = peer;
        this.configure(msg.settings);
      } else {
        if (msg.op !== 'join' || !this.media) return reject('Room not found or expired', 4004);
        if (msg.key != null) {
          if (msg.key !== this.key) return reject('Invalid host key');
          const old = this.host;
          this.host = peer;
          if (old) {
            old.socket.close(4005, 'Host connected elsewhere');
            this.remove(old);
          }
        } else {
          const pass = typeof msg.pass==='string' && /^[a-f0-9]{32}$/.test(msg.pass) ? msg.pass : '';
          // A mobile reconnect can arrive before the previous connection times out.
          const old = pass && [...this.peers.values()].find(p=>p.joined && p.pass===pass);
          const returning = old || (pass && this.passes.get(pass) > now);
          if (old) {
            old.socket.close(4005,'Reconnected on another session');
            this.remove(old);
          }
          if (this.settings.locked && !returning) return reject('Room locked by host',4006);
          const guests = [...this.peers.values()].filter(p=>p.joined && p!==this.host);
          if (guests.length >= this.settings.capacity-1) return reject('Room full',4003);
          peer.pass=pass;
          if (pass) this.passes.delete(pass);
        }
      }
      peer.joined = true;
      peer.id = ++this.nextId;
      peer.name = clean(msg.name,22) || (peer===this.host?'Host':'Guest '+peer.id);
      peer.ready = false;
      this.send(peer, { op: 'welcome', id:peer.id, host: peer === this.host, media: this.media,
        state: this.state, rev: this.rev });
      this.presence();
      // A call already in progress is part of the room's current state. Without
      // this the arrival learns nothing until somebody's seat next changes, so
      // they could sit beside a live call for an entire film with no sign of
      // it. `ongoing` marks it as the state on arrival rather than a call being
      // placed, which is what stops the browser ringing for a call that started
      // before this person opened the room.
      if (this.seated()) {
        this.send(peer, {op:'call', seats:CALL_SEATS, members:this.callMembers(), ongoing:true});
      }
      return;
    }

    if (msg.op === 'ping' && Number.isFinite(msg.sent)) {
      return this.send(peer, { op: 'pong', sent: msg.sent, state: this.state, rev: this.rev });
    }
    if (msg.op === 'leave') {
      if (peer === this.host) return this.end('Host ended the party');
      peer.pass = '';
      return reject('Left room', 4000);
    }
    if (msg.op === 'ready' && typeof msg.value === 'boolean') {
      if (now-(peer.toggled || 0)<350) return;
      peer.toggled=now;
      if (peer.ready !== msg.value) { peer.ready=msg.value; this.presence(); }
      return;
    }
    if (msg.op === 'typing') {
      if (!this.settings.chat || typeof msg.value !== 'boolean') return;
      if (msg.value && now - (peer.lastTyping || 0) < 450) return;
      if (msg.value) peer.lastTyping = now;
      if (msg.value || peer.typing) {
        peer.typing = msg.value;
        this.broadcast({op:'typing',id:peer.id,name:peer.name,value:msg.value},peer);
      }
      return;
    }
    if (msg.op === 'chat' || msg.op === 'reaction') {
      if (now - (peer.spoke || 0) < 650) return this.send(peer,{op:'notice',text:'Give others a moment to respond.'});
      const text = clean(msg.text,180);
      if (!text || (msg.op==='chat' && !this.settings.chat) ||
          (msg.op==='reaction' && !['👏','😂','❤️','😮','🔥','🍿'].includes(text))) return;
      if (msg.op==='chat') peer.typing=false;
      peer.spoke=now;
      this.broadcast({op:msg.op,id:peer.id,name:peer.name,host:peer===this.host,text});
      return;
    }
    // Voice and video. The room is the signalling channel: this Durable Object
    // (or Node process) already holds every socket for the room, which is
    // exactly the peer registry WebRTC needs, so no second server is involved
    // and the feature behaves the same on both runtimes. Seats are counted
    // here, not in the browser, so two people racing for the last one cannot
    // both win.
    if (msg.op === 'call') {
      if (typeof msg.value !== 'boolean') return;
      if (!msg.value) {
        // Leaving is never throttled. It only ever frees a seat, and dropping
        // one would strand a tile that nobody in the room can clear.
        if (!peer.call) return;
        peer.call = null;
        return this.calls();
      }
      if (now - (peer.dialled || 0) < 400) return;
      peer.dialled = now;
      const cam = msg.cam === true;
      if (peer.call) {
        if (peer.call.cam === cam) return;
        peer.call = { cam };
        return this.calls();
      }
      if (this.seated() >= CALL_SEATS) {
        return this.send(peer, {op:'notice', text:'Voice chat is full ('+CALL_SEATS+' of '+CALL_SEATS+').'});
      }
      peer.call = { cam };
      return this.calls();
    }
    // Offers, answers and ICE candidates, relayed to one named participant.
    // Both ends must already hold a seat, so this cannot be used as a
    // general-purpose message channel between people who are not in the call.
    if (msg.op === 'signal') {
      if (!peer.call || msg.data == null) return;
      for (const other of this.peers.values()) {
        if (other !== peer && other.joined && other.call && other.id === msg.to) {
          return this.send(other, { op:'signal', from: peer.id, data: msg.data });
        }
      }
      return;
    }
    if (peer !== this.host) return reject('Only the host controls playback');
    if (msg.op==='remove') {
      const target=[...this.peers.values()].find(p=>p.joined && p!==peer && p.id===msg.id);
      if (target) {
        target.pass='';
        target.socket.close(4007,'Removed by host');
        this.remove(target);
      }
      return;
    }
    if (msg.op === 'settings') {
      this.configure(msg.settings);
      this.presence();
      return;
    }
    if (msg.op === 'source') {
      if (!sources.has(msg.source)) return this.send(peer,{op:'notice',text:'Unknown server.'});
      if (msg.source === this.state.source) return;
      const state=this.state;
      if (state.playing) state.time += Math.max(0,now-state.at)*state.rate/1000;
      state.source=msg.source;
      state.controlled=false;
      state.playing=false;
      state.at=now;
      this.broadcast({op:'source',state,rev:++this.rev});
      return;
    }
    // A late progress sample from the previous iframe cannot restart a paused timeline.
    if ((msg.source ?? 'omni') !== this.state.source) return;
    if (!['play','pause','seek','sync'].includes(msg.op) || typeof msg.playing !== 'boolean' ||
        !Number.isFinite(msg.time) || msg.time < 0 || msg.time > 604800 ||
        !Number.isFinite(msg.rate) || msg.rate < 0.25 || msg.rate > 4) return reject('Invalid playback');
    // Charge only bounded upstream latency to the timeline. A paused position
    // is always exact, and older clients can omit the sample timestamp.
    const at = Number.isFinite(msg.sampledAt) ? Math.min(now, Math.max(now-1000, msg.sampledAt)) : now;
    this.state = { source: this.state.source, controlled:true, time: msg.time, rate: msg.rate, at,
      playing: msg.op === 'play' || (msg.op !== 'pause' && msg.playing) };
    this.broadcast({ op: msg.op, state: this.state, rev: ++this.rev }, peer);
  }

  remove(peer) {
    if (!this.peers.delete(peer.socket) || this.closed) return;
    if (peer.pass) {
      if (this.passes.size >= 48) this.passes.delete(this.passes.keys().next().value);
      this.passes.set(peer.pass, this.expires);
    }
    if (peer === this.host) {
      const now = Date.now(), state = this.state;
      if (state.playing) state.time += (now - state.at) / 1000 * state.rate;
      state.playing = false;
      state.at = now;
      this.host = null;
      this.resumeUntil = now + 45000;
      this.broadcast({ op: 'pause', state, rev: ++this.rev });
    }
    if (peer.joined) this.presence();
    // Tell the others to tear the tile down instead of waiting for an ICE timeout.
    if (peer.joined && peer.call) this.calls();
    if (!this.media && !this.peers.size) this.end('Empty room');
  }

  check() {
    const now = Date.now();
    if (this.host && this.peers.size > 1 && this.state.playing) {
      this.broadcast({op:'clock', state:this.state, rev:this.rev}, this.host);
    }
    if (!this.peers.size && !this.media && now-this.created>10000) return this.end('Empty room');
    if (now >= this.expires || (!this.host && now >= this.resumeUntil)) return this.end('Room expired');
    for (const peer of this.peers.values()) {
      if (now - peer.seen > (peer.joined ? 35000 : 8000)) {
        peer.socket.close(4008, 'Timed out');
        this.remove(peer);
      }
    }
  }

  end(reason) {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.timer);
    for (const { socket } of this.peers.values()) {
      try { socket.close(4000, reason); } catch {}
    }
    this.peers.clear();
    this.dispose();
  }
}
module.exports = { PartyRoom, allowParty, CALL_SEATS, FRAME_MAX, SMALL_MAX };
