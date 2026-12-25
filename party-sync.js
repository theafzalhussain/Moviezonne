/* Browser transport. No sockets until somebody chooses to host or join. */
class PartySync {
  constructor({room, key, media, name, settings, pass, onEvent, endpoint = '/api/party-io'}) {
    this.room = room;
    this.key = key;
    this.media = media;
    this.onEvent = onEvent;
    this.offset = 0;
    this.rev = -1;
    this.socket = io(location.origin, {
      path:endpoint, transports:['websocket'], protocols:['mz.'+room], forceNew:true,
      autoConnect:false, reconnectionAttempts:6, reconnectionDelay:500, reconnectionDelayMax:5000, timeout:6000
    });
    const socket = this.socket;
    const heartbeat = () => this.send({op:'ping', sent:Date.now()});
    const offline = () => {
      clearInterval(this.pings);
      this.ready=false;
      if (!this.stopped) this.onEvent({op:'offline'},this);
    };
    const close = ({reason,code}) => {
      if (this.stopped) return;
      this.stop();
      this.onEvent({op:'closed',reason,code},this);
    };
    socket.on('connect', () => {
      socket.emit('party',{op:this.media?'create':'join',key,media:this.media,name,settings,pass});
    });
    socket.on('party',msg => {
      if (this.stopped) return;
      const now=Date.now();
      if (msg.op==='welcome') {
        this.media=undefined;
        this.host=msg.host;
        this.id=msg.id;
        this.ready=true;
        this.offset=msg.now-now;
        this.rev=-1;
        heartbeat();
        this.pings=setInterval(heartbeat,6000);
      }
      if (msg.op==='pong' && now-msg.sent<2000) this.offset=msg.now-(now+msg.sent)/2;
      if (msg.state) {
        if (msg.rev<this.rev) return;
        this.state=msg.state;
        this.rev=msg.rev;
      }
      this.onEvent(msg,this);
    });
    socket.on('party:close',close);
    socket.on('disconnect',why=>{
      if (why==='io server disconnect') close({reason:'Room closed'});
      else offline();
    });
    socket.on('connect_error',offline);
    socket.io.on('reconnect_failed',()=>close({reason:'Could not connect. Check your network and try again.'}));
    socket.connect();
  }

  static random(bytes = 16) {
    return Array.from(crypto.getRandomValues(new Uint8Array(bytes)), b => b.toString(16).padStart(2,'0')).join('');
  }

  static code() {
    const alphabet='ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    return Array.from(crypto.getRandomValues(new Uint8Array(10)), b => alphabet[b & 31]).join('');
  }

  send(packet) {
    if (this.socket.connected && this.ready) this.socket.emit('party',packet);
  }

  // Publish a full snapshot so a dropped event is repaired on the next sample.
  update(op, {time, playing, rate = 1}) {
    if (this.ready && this.host) this.send({op, time, playing, rate});
  }

  target() {
    const s = this.state;
    return s.time + (s.playing ? Math.max(0, Date.now()+this.offset-s.at)*s.rate/1000 : 0);
  }

  stop() {
    this.stopped=true;
    this.ready=false;
    clearInterval(this.pings);
    this.socket.disconnect();
  }

  leave() {
    this.send({op:'leave'});
    this.stop();
  }
}

// Adapter for an HTMLMediaElement. The caller owns the media source.
function partyVideo(video, report, blocked) {
  const abort = new AbortController();
  const read = () => ({time:video.currentTime, playing:!video.paused && !video.ended, rate:video.playbackRate});
  for (const event of ['loadedmetadata','play','playing','pause','seeked','ratechange','timeupdate','ended','waiting']) {
    video.addEventListener(event, () => {
      if (video.readyState || event==='waiting') {
        const state = read();
        if (event==='waiting') state.playing = false;
        report(state, event);
      }
    }, {signal:abort.signal});
  }
  return {
    apply({time, playing, rate}, tolerance) {
      if (!video.readyState) return;
      if (Math.abs(video.currentTime-time) > tolerance) video.currentTime = Math.min(time,video.duration || time);
      if (video.playbackRate !== rate) video.playbackRate = rate;
      if (!playing) video.pause();
      else if (video.paused) video.play().catch(blocked);
    },
    stop() { abort.abort(); video.pause(); }
  };
}
