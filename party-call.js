/* MovieZone watch party — voice and video.
 *
 * Topology is a full mesh: every participant holds one PeerJS MediaConnection
 * to every other participant. That keeps the server out of the media path
 * entirely, but the cost grows with the square of the group, so the room caps
 * the call at five seats and party-room.js counts them server-side. The browser
 * never decides who gets the last seat.
 *
 * Signalling is split on purpose. PeerJS identities travel over the room's
 * existing Socket.IO channel (op 'call'), which is how a browser learns who is
 * allowed to ring it. Offers, answers and ICE candidates go to the self-hosted
 * PeerJS server at /api/party-peer instead, because a single SDP blob is
 * several kilobytes and the room socket closes any frame over 1024 bytes.
 *
 * Defaults are audio-first: joining takes the microphone only. The camera is
 * acquired on demand, and is released the moment it is switched off, so the
 * recording indicator is never on while the camera is idle.
 */
(function (global) {
  'use strict';

  var SEATS = 5;
  var PEER_PATH = '/api/party-peer';

  // Mono voice. Echo cancellation matters more here than anywhere else: every
  // participant is playing the same film out loud, and without it each open
  // microphone feeds that audio back into the mesh.
  var AUDIO = {
    echoCancellation: true,
    noiseSuppression: true,
    autoGainControl: true,
    channelCount: 1
  };

  // Deliberately small. At five seats each browser encodes four copies of this
  // while it also decodes four incoming streams and plays the film, so the
  // ceiling is set by the weakest phone in the room, not by the best camera.
  var VIDEO = {
    width: { ideal: 320, max: 480 },
    height: { ideal: 240, max: 360 },
    frameRate: { ideal: 15, max: 20 },
    facingMode: 'user'
  };

  // Address discovery only, used when no relay is configured. Media never
  // flows through these. A participant behind a symmetric or carrier-grade NAT
  // (ordinary on Indian mobile carriers) cannot be reached this way at all,
  // which is what the TURN relay in /api/party-ice exists to solve.
  var FALLBACK_ICE = [{ urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'] }];
  var ICE_PATH = '/api/party-ice';

  var VIDEO_BITRATE = 250000;
  var AUDIO_BITRATE = 32000;
  var GRACE = 5000;

  function usable() {
    return !!(global.Peer && global.RTCPeerConnection &&
      navigator.mediaDevices && navigator.mediaDevices.getUserMedia);
  }

  function identity() {
    var bytes = crypto.getRandomValues(new Uint8Array(12));
    return 'mz' + Array.from(bytes, function (b) {
      return b.toString(16).padStart(2, '0');
    }).join('');
  }

  // A still frame stands in for the camera so that every connection is
  // negotiated with a video sender from the start. Switching the camera on then
  // becomes replaceTrack() on an existing sender, which needs no new offer and
  // no renegotiation — PeerJS does not renegotiate a live MediaConnection, so
  // without this placeholder the only way to add video later would be to drop
  // and redial every connection and cut everyone's audio while doing it.
  function placeholder() {
    var canvas = document.createElement('canvas');
    canvas.width = 320;
    canvas.height = 240;
    var ctx = canvas.getContext && canvas.getContext('2d');
    if (!ctx || !canvas.captureStream) return null;
    var paint = function () {
      ctx.fillStyle = '#07070d';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
    };
    paint();
    var stream;
    try { stream = canvas.captureStream(1); } catch (err) { return null; }
    var track = stream && stream.getVideoTracks()[0];
    if (!track) return null;
    // A canvas that never changes can stop producing frames and stall the
    // encoder. One repaint a second at this size costs nothing and keeps the
    // sender alive while the camera is off.
    var timer = setInterval(paint, 1000);
    return {
      track: track,
      stop: function () {
        clearInterval(timer);
        try { track.stop(); } catch (err) {}
      }
    };
  }

  // Caps what each sender is allowed to push. Without this the browser scales
  // one connection up to whatever bandwidth it finds and then starves the other
  // three, which shows up as stuttering film playback rather than bad video.
  function limit(sender, bitrate) {
    if (!sender || !sender.getParameters) return;
    var params;
    try { params = sender.getParameters(); } catch (err) { return; }
    if (!params) return;
    if (!params.encodings || !params.encodings.length) params.encodings = [{}];
    params.encodings[0].maxBitrate = bitrate;
    if (bitrate === VIDEO_BITRATE) params.encodings[0].maxFramerate = VIDEO.frameRate.max;
    try {
      var applied = sender.setParameters(params);
      if (applied && applied.catch) applied.catch(function () {});
    } catch (err) {}
  }

  global.PartyCall = function (config) {
    var send = config.send;
    var notice = config.notice || function () {};
    var system = config.system || function () {};
    var self = config.self || function () { return 0; };

    var $ = function (id) { return document.getElementById(id); };
    var bar = $('callBar');        // icon row in the chat header
    var strip = $('callStrip');    // tiles and status, above the message log
    var grid = $('callTiles');
    var joinBtn = $('callJoin');
    var micBtn = $('callMic');
    var camBtn = $('callCam');
    var seatLabel = $('callSeats');
    var noteEl = $('callNote');
    if (!bar || !strip || !grid || !joinBtn) return null;

    // Everything the old React draft kept in a ref lives here instead: plain
    // closure state, never re-read from the DOM, never stale.
    var peer = null;          // PeerJS instance
    var myPeerId = '';        // identity published to the room
    var local = null;         // MediaStream actually sent to the mesh
    var mic = null;           // live microphone track
    var camera = null;        // live camera track, null while the camera is off
    var blank = null;         // placeholder video sender track
    var tiles = new Map();    // peerId -> tile record, hard-capped at SEATS - 1
    var roster = new Map();   // peerId -> member, as published by the room
    var waiting = new Map();  // incoming calls that arrived before the roster
    var retries = new Map();  // peerId -> failed attempts, kept across redials
    var state = 'idle';       // idle | starting | live | unavailable
    var micOn = true;
    var camOn = false;
    var wantCamera = false;
    var ready = false;
    var gone = false;
    var seats = SEATS;
    var healTimer = null;
    var mendTimer = null;
    var iceConfig = null;     // { iceServers, relay, ttl } from the server
    var iceTimer = null;      // credential refresh, for calls that outlast a TTL
    var openTimer = null;     // guards the connecting state
    var available = null;     // null = not probed, false = no voice on this host

    // Asks the server for ICE servers and, with that, whether voice chat is
    // supported here at all. A Cloudflare-only deployment answers 501, so the
    // control is disabled up front instead of failing after somebody clicks it.
    function loadIce() {
      return fetch(ICE_PATH, { headers: { accept: 'application/json' }, cache: 'no-store' })
        .then(function (res) {
          if (res.status === 501 || res.status === 503) {
            return res.json().catch(function () { return {}; }).then(function (body) {
              available = false;
              return { error: body.error || 'Voice chat is unavailable on this server.' };
            });
          }
          if (!res.ok) throw new Error('ICE ' + res.status);
          return res.json();
        })
        .then(function (body) {
          if (body && body.error) return body;
          available = true;
          iceConfig = {
            iceServers: Array.isArray(body.iceServers) && body.iceServers.length
              ? body.iceServers : FALLBACK_ICE,
            relay: !!body.relay,
            ttl: Number(body.ttl) || 0
          };
          return iceConfig;
        })
        .catch(function () {
          // Reachable room, unreachable config: try direct paths rather than
          // refusing to connect people who are on the same network.
          available = true;
          iceConfig = { iceServers: FALLBACK_ICE, relay: false, ttl: 0 };
          return iceConfig;
        });
    }

    // Credentials are short-lived and a film outlasts them. Refresh ahead of
    // expiry and push the new list onto every live connection: setConfiguration
    // applies to candidates gathered from then on, so an existing path keeps
    // working and a later reconnect uses fresh credentials.
    function scheduleIce() {
      clearTimeout(iceTimer);
      iceTimer = null;
      if (!iceConfig || !iceConfig.relay || !iceConfig.ttl) return;
      var delay = Math.max(60, iceConfig.ttl * 0.8) * 1000;
      iceTimer = setTimeout(function () {
        iceTimer = null;
        if (gone || state !== 'live') return;
        loadIce().then(function () {
          if (gone || state !== 'live' || !iceConfig) return;
          tiles.forEach(function (rec, key) {
            if (key === 'self') return;
            var pc = rec.call && rec.call.peerConnection;
            if (!pc || !pc.setConfiguration || !pc.getConfiguration) return;
            try {
              var conf = pc.getConfiguration();
              conf.iceServers = iceConfig.iceServers;
              pc.setConfiguration(conf);
            } catch (err) {}
          });
          scheduleIce();
        });
      }, delay);
    }

    // The room throttles seat updates, so a camera flag sent too soon after the
    // previous one is dropped on purpose. Rather than let the published state
    // drift from the real one, re-send it once the throttle window has passed.
    function heal() {
      if (healTimer || gone || state !== 'live') return;
      healTimer = setTimeout(function () {
        healTimer = null;
        publish();
      }, 450);
    }

    // A connection can drop while both sides are still seated in the room. The
    // roster does not change in that case, so nothing else would ever rebuild
    // it and the pair would sit there listed but silent.
    function mend() {
      if (mendTimer || gone || state !== 'live') return;
      mendTimer = setTimeout(function () {
        mendTimer = null;
        reconcile();
      }, 800);
    }

    function note(text, kind) {
      if (!noteEl) return;
      noteEl.textContent = text || '';
      noteEl.hidden = !text;
      if (kind) noteEl.dataset.kind = kind; else delete noteEl.dataset.kind;
      showStrip();
    }

    // The strip only takes space when it has something to say, so an idle room
    // keeps every pixel of the message log.
    function showStrip() {
      var wanted = !!tiles.size || !(!noteEl || noteEl.hidden);
      if (strip.hidden === !wanted) return;
      strip.hidden = !wanted;
    }

    function publish() {
      if (!ready || gone) return;
      if (state === 'live' && myPeerId) send({ op: 'call', value: true, peer: myPeerId, cam: camOn });
      else send({ op: 'call', value: false });
    }

    /* ── Tiles ─────────────────────────────────────────────────────────── */

    function shell(key, name, isSelf) {
      var el = document.createElement('div');
      el.className = 'calltile';
      el.dataset.peer = key;
      var video = document.createElement('video');
      video.autoplay = true;
      video.playsInline = true;
      video.setAttribute('playsinline', '');
      video.muted = !!isSelf;           // never play your own microphone back
      if (isSelf) video.setAttribute('muted', '');
      var face = document.createElement('span');
      face.className = 'callface';
      var label = document.createElement('span');
      label.className = 'calllabel';
      var flag = document.createElement('span');
      flag.className = 'callflag';
      el.append(video, face, label, flag);
      // name stays empty so the first paint() always writes the label.
      var rec = { el: el, video: video, face: face, label: label, flag: flag, name: '' };
      paint(rec, name, false, 'waiting', false);
      return rec;
    }

    function paint(rec, name, cam, status, muted) {
      if (rec.name !== name) {
        rec.name = name;
        rec.label.textContent = name;
        rec.face.textContent = (String(name || '?').trim()[0] || '?').toUpperCase();
      }
      var camState = cam ? 'on' : 'off';
      if (rec.el.dataset.cam !== camState) rec.el.dataset.cam = camState;
      if (rec.el.dataset.state !== status) rec.el.dataset.state = status;
      var mark = status === 'failed' ? '⚠' : status === 'waiting' ? '…' : muted ? '🔇' : '';
      if (rec.flag.textContent !== mark) rec.flag.textContent = mark;
      rec.flag.hidden = !mark;
    }

    function mine() {
      var rec = tiles.get('self');
      if (!rec) {
        rec = shell('self', 'You', true);
        tiles.set('self', rec);
        grid.prepend(rec.el);
      }
      if (rec.video.srcObject !== local) rec.video.srcObject = local;
      paint(rec, 'You', camOn, state === 'live' ? 'live' : 'waiting', !micOn);
      play(rec.video);
    }

    function play(video) {
      var attempt = video.play();
      if (attempt && attempt.catch) {
        attempt.catch(function () {
          // Autoplay was refused even though joining was a click. Surface it
          // rather than leaving a silent tile nobody can explain.
          note('Tap a tile to start playback.', 'warn');
        });
      }
    }

    function drop(peerId) {
      var rec = tiles.get(peerId);
      if (!rec) return;
      if (rec.call) { try { rec.call.close(); } catch (err) {} }
      rec.video.srcObject = null;
      rec.el.remove();
      tiles.delete(peerId);
    }

    function clearTiles() {
      for (var key of Array.from(tiles.keys())) drop(key);
    }

    /* ── Media ─────────────────────────────────────────────────────────── */

    function senderFor(rec, kind) {
      var pc = rec.call && rec.call.peerConnection;
      if (!pc || !pc.getSenders) return null;
      return pc.getSenders().find(function (s) {
        return s.track && s.track.kind === kind;
      }) || pc.getSenders().find(function (s) {
        return !s.track && kind === 'video';
      }) || null;
    }

    // Swap the outgoing video track on every live connection at once. No offer,
    // no answer, no interruption to audio.
    function pushVideo(track) {
      var jobs = [];
      tiles.forEach(function (rec, key) {
        if (key === 'self') return;
        var sender = senderFor(rec, 'video');
        if (!sender || !sender.replaceTrack) return;
        var job = sender.replaceTrack(track);
        if (job && job.catch) jobs.push(job.catch(function () {}));
        limit(sender, VIDEO_BITRATE);
      });
      return Promise.all(jobs);
    }

    async function startCamera() {
      if (camera) return true;
      var stream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({ video: VIDEO, audio: false });
      } catch (err) {
        note(err && err.name === 'NotAllowedError'
          ? 'Camera blocked. Voice still works.'
          : 'No camera available. Voice still works.', 'warn');
        return false;
      }
      if (gone || state !== 'live') {
        stream.getTracks().forEach(function (t) { t.stop(); });
        return false;
      }
      camera = stream.getVideoTracks()[0] || null;
      if (!camera) return false;
      camera.addEventListener('ended', function () { if (camOn) setCamera(false); });
      if (blank && local) local.removeTrack(blank.track);
      if (local) local.addTrack(camera);
      await pushVideo(camera);
      return true;
    }

    function stopCamera() {
      if (!camera) return;
      if (local) local.removeTrack(camera);
      try { camera.stop(); } catch (err) {}   // releases the recording indicator
      camera = null;
      if (blank && local) local.addTrack(blank.track);
      pushVideo(blank ? blank.track : null);
    }

    async function setCamera(on) {
      if (state !== 'live' || camOn === on) return;
      camBtn.disabled = true;
      try {
        if (on) {
          var ok = await startCamera();
          if (!ok) return;
          camOn = true;
        } else {
          stopCamera();
          camOn = false;
        }
        publish();
        render();
      } finally {
        camBtn.disabled = state !== 'live';
      }
    }

    function setMic(on) {
      if (!mic) return;
      micOn = on;
      mic.enabled = on;                        // keeps the sender, drops the audio
      render();
    }

    /* ── Connections ───────────────────────────────────────────────────── */

    function guard(rec, peerId) {
      var pc = rec.call && rec.call.peerConnection;
      if (!pc) return;
      limit(senderFor(rec, 'audio'), AUDIO_BITRATE);
      if (camOn) limit(senderFor(rec, 'video'), VIDEO_BITRATE);
      pc.addEventListener('iceconnectionstatechange', function () {
        if (gone || !tiles.has(peerId)) return;
        var ice = pc.iceConnectionState;
        if (ice === 'connected' || ice === 'completed') {
          retries.delete(peerId);
          render();
          return;
        }
        if (ice !== 'failed') return;
        // No TURN relay exists, so a failed path cannot be relayed. Shedding
        // video is the one thing left that can help: it removes the bulk of
        // the bandwidth and lets a constrained path carry voice alone.
        if (camOn) {
          setCamera(false);
          note('Direct video failed. Continuing with voice only.', 'warn');
        }
        var tried = (retries.get(peerId) || 0) + 1;
        retries.set(peerId, tried);
        if (tried <= 1) {
          // Rebuild through reconcile() so the retry still honours the rule
          // that only one side of a pair dials. Retrying with dial() here
          // would let both ends ring each other after a mutual failure.
          drop(peerId);
          mend();
          render();
          return;
        }
        rec.failed = true;
        note(iceConfig && iceConfig.relay
          ? 'Could not reach everyone, even through the relay.'
          : 'Could not reach everyone. No TURN relay is configured, so people on '
            + 'mobile networks may not connect.', 'warn');
        render();
      });
    }

    function bind(rec, peerId) {
      rec.call.on('stream', function (stream) {
        if (gone || !tiles.has(peerId)) return;
        if (rec.video.srcObject !== stream) rec.video.srcObject = stream;
        play(rec.video);
        rec.failed = false;
        render();
      });
      rec.call.on('close', function () {
        if (gone) return drop(peerId);
        drop(peerId);
        // Still listed in the room: treat it as a dropped path, not a departure.
        if (roster.has(peerId)) mend();
        render();
      });
      rec.call.on('error', function () {
        if (!gone) { rec.failed = true; render(); }
      });
      guard(rec, peerId);
    }

    function dial(member) {
      if (!peer || gone || state !== 'live' || !local) return;
      if (tiles.has(member.peer) || tiles.size - 1 >= seats - 1) return;
      var rec = shell(member.peer, member.name, false);
      tiles.set(member.peer, rec);
      grid.append(rec.el);
      try {
        rec.call = peer.call(member.peer, local, { metadata: { room: true } });
      } catch (err) {
        drop(member.peer);
        return;
      }
      if (!rec.call) { drop(member.peer); return; }
      bind(rec, member.peer);
      render();
    }

    function accept(incoming) {
      var peerId = incoming.peer;
      var member = roster.get(peerId);
      if (!local) { try { incoming.close(); } catch (err) {} return; }
      if (!member) {
        // The roster broadcast may still be in flight. Hold the call briefly
        // instead of refusing a legitimate participant.
        waiting.set(peerId, { call: incoming, at: Date.now() });
        setTimeout(function () {
          var held = waiting.get(peerId);
          if (held && held.call === incoming) {
            waiting.delete(peerId);
            try { incoming.close(); } catch (err) {}
          }
        }, GRACE);
        return;
      }
      if (tiles.has(peerId)) { try { incoming.close(); } catch (err) {} return; }
      if (tiles.size - 1 >= seats - 1) { try { incoming.close(); } catch (err) {} return; }
      var rec = shell(peerId, member.name, false);
      rec.call = incoming;
      tiles.set(peerId, rec);
      grid.append(rec.el);
      incoming.answer(local);
      bind(rec, peerId);
      render();
    }

    /* ── Lifecycle ─────────────────────────────────────────────────────── */

    async function join(withCamera) {
      if (state !== 'idle') return;      state = 'starting';
      wantCamera = !!withCamera;
      render();
      note('Checking voice chat…');
      var config = await loadIce();
      if (gone) return;
      if (!available || (config && config.error)) {
        return fail((config && config.error) || 'Voice chat is unavailable on this server.');
      }
      note('Asking for your microphone…');
      var stream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: AUDIO, video: false });
      } catch (err) {
        state = 'idle';
        note(err && err.name === 'NotAllowedError'
          ? 'Microphone blocked. Allow it in your browser to join the call.'
          : 'No microphone found.', 'warn');
        render();
        return;
      }
      if (gone) { stream.getTracks().forEach(function (t) { t.stop(); }); return; }
      mic = stream.getAudioTracks()[0] || null;
      mic.enabled = micOn;
      local = new MediaStream();
      local.addTrack(mic);
      blank = placeholder();
      if (blank) local.addTrack(blank.track);

      myPeerId = identity();
      note('Connecting…');
      try {
        peer = new global.Peer(myPeerId, {
          host: location.hostname,
          port: location.port || (location.protocol === 'https:' ? 443 : 80),
          path: PEER_PATH,
          secure: location.protocol === 'https:',
          config: {
            iceServers: iceConfig ? iceConfig.iceServers : FALLBACK_ICE,
            iceCandidatePoolSize: 2
          },
          debug: 0
        });
      } catch (err) {
        return fail('Voice chat is unavailable on this server.');
      }

      // PeerJS reports some failures as neither an error nor an open event, and
      // a connecting state has its controls disabled. Without this the button
      // would sit on "Connecting" with no way back.
      openTimer = setTimeout(function () {
        openTimer = null;
        if (!gone && state === 'starting') fail('Could not reach voice chat. Try again.', true);
      }, 15000);

      peer.on('open', function () {
        if (gone || state !== 'starting') return;
        clearTimeout(openTimer);
        openTimer = null;
        state = 'live';
        note(blank ? '' : 'Camera switching needs a reconnect on this browser.');
        mine();
        publish();
        scheduleIce();
        render();
        // Started from the video-call button: bring the camera up now that
        // there is a connection to put it on.
        if (wantCamera) { wantCamera = false; setCamera(true); }
        system('You joined the voice call', '🎙️');
      });

      peer.on('call', function (incoming) {
        if (gone || state !== 'live' || !local) { try { incoming.close(); } catch (err) {} return; }
        accept(incoming);
      });

      peer.on('error', function (err) {
        if (gone) return;
        var type = err && err.type;
        if (type === 'peer-unavailable') {
          // The other side left between the roster update and the dial.
          return;
        }
        if (type === 'unavailable-id') {
          myPeerId = identity();
          return fail('Could not register for voice chat. Try again.', true);
        }
        if (type === 'network' || type === 'server-error' || type === 'socket-error' ||
            type === 'socket-closed' || type === 'disconnected') {
          return fail('Voice chat is unavailable on this server.');
        }
        fail('Voice chat failed to start.', true);
      });

      peer.on('disconnected', function () {
        if (!gone && state === 'live') { try { peer.reconnect(); } catch (err) {} }
      });
    }

    function teardown() {
      clearTimeout(healTimer);
      clearTimeout(mendTimer);
      clearTimeout(iceTimer);
      clearTimeout(openTimer);
      healTimer = mendTimer = iceTimer = openTimer = null;
      clearTiles();
      retries.clear();
      waiting.forEach(function (held) { try { held.call.close(); } catch (err) {} });
      waiting.clear();
      if (peer) { try { peer.destroy(); } catch (err) {} peer = null; }
      if (camera) { try { camera.stop(); } catch (err) {} camera = null; }
      if (blank) { blank.stop(); blank = null; }
      if (local) {
        // Release every device this tab opened, or the recording indicator
        // stays on and the next join inherits a dead track.
        local.getTracks().forEach(function (t) { try { t.stop(); } catch (err) {} });
        local = null;
      }
      if (mic) { try { mic.stop(); } catch (err) {} mic = null; }
      myPeerId = '';
      camOn = false;
      micOn = true;
      wantCamera = false;
    }

    function leave(quiet) {
      if (state === 'idle') return;
      var was = state;
      state = 'idle';
      teardown();
      publish();
      render();
      if (was === 'live' && !quiet) {
        note('');
        system('You left the voice call', '🎙️');
      }
    }

    // `retry` keeps the control usable: a transient connect failure should not
    // look the same as a deployment that cannot do voice chat at all.
    function fail(text, retry) {
      state = retry ? 'idle' : 'unavailable';
      teardown();
      note(text, 'warn');
      render();
    }

    /* ── Rendering ─────────────────────────────────────────────────────── */

    function render() {
      var live = state === 'live';
      var busy = state === 'starting';
      var taken = roster.size;
      var full = !live && taken >= seats;
      var blocked = busy || state === 'unavailable' || full || !ready;

      // The handset doubles as the end-call control, the way a phone does.
      joinBtn.classList.toggle('live', live);
      joinBtn.disabled = blocked;
      joinBtn.setAttribute('aria-pressed', String(live));
      joinBtn.title = live ? 'Leave the call'
        : busy ? 'Connecting'
        : state === 'unavailable' ? 'Voice chat is unavailable here'
        : full ? 'Call is full (' + seats + ' of ' + seats + ')'
        : 'Join voice call';
      label(joinBtn, live ? 'Leave call' : 'Join call');

      micBtn.hidden = !live;
      micBtn.disabled = !live;
      micBtn.classList.toggle('off', !micOn);
      micBtn.setAttribute('aria-pressed', String(!micOn));
      micBtn.title = micOn ? 'Mute microphone' : 'Unmute microphone';
      label(micBtn, micBtn.title);

      // Shown before joining as well: pressing it joins straight into video,
      // which is what a video-call button is expected to do.
      // Only reads as "off" during a call. Before joining this is the
      // start-video-call button, so a struck-through icon would be wrong.
      camBtn.disabled = live ? false : blocked;
      camBtn.classList.toggle('off', live && !camOn);
      camBtn.setAttribute('aria-pressed', String(camOn));
      camBtn.title = camOn ? 'Turn camera off' : live ? 'Turn camera on' : 'Start video call';
      label(camBtn, camBtn.title);

      if (seatLabel) {
        seatLabel.textContent = busy ? 'Connecting'
          : taken ? taken + '/' + seats + ' in call'
          : '';
        seatLabel.hidden = !seatLabel.textContent;
        seatLabel.classList.toggle('live', live);
      }
      bar.dataset.state = state;

      if (live) {
        mine();
        roster.forEach(function (member) {
          if (member.peer === myPeerId) return;
          var rec = tiles.get(member.peer);
          if (rec) paint(rec, member.name, member.cam, rec.failed ? 'failed' : 'live', false);
        });
      }
      showStrip();
    }

    // Keeps the screen-reader name in step with the icon's current meaning.
    function label(button, text) {
      var sr = button.querySelector('.sr');
      if (sr && sr.textContent !== text) sr.textContent = text;
    }

    /* ── Room events ───────────────────────────────────────────────────── */

    function onRoster(msg) {
      seats = Number.isInteger(msg.seats) && msg.seats > 0 ? Math.min(msg.seats, SEATS) : SEATS;
      var next = new Map();
      (Array.isArray(msg.members) ? msg.members : []).slice(0, seats).forEach(function (member) {
        if (member && typeof member.peer === 'string') next.set(member.peer, member);
      });
      var previous = roster;
      roster = next;

      // Somebody we were connected to is no longer listed: close immediately
      // rather than waiting for an ICE timeout to notice.
      tiles.forEach(function (rec, key) {
        if (key !== 'self' && !roster.has(key)) drop(key);
      });
      retries.forEach(function (count, key) { if (!roster.has(key)) retries.delete(key); });

      if (state === 'live' && myPeerId) {
        if (!roster.has(myPeerId)) {
          // The room refused or dropped our seat, usually because it filled up.
          leave(true);
          note('The call is full (' + seats + ' of ' + seats + ').', 'warn');
          render();
          return;
        }
        var me = roster.get(myPeerId);
        if (me && me.cam !== camOn) heal();
        reconcile();
      }

      if (previous.size !== roster.size) announce(previous);
      render();
    }

    // Brings the mesh in line with the roster: answer anything held back,
    // and open the connections this browser is the one responsible for.
    function reconcile() {
      if (gone || state !== 'live' || !myPeerId || !local) return;
      var me = roster.get(myPeerId);
      if (!me) return;
      roster.forEach(function (member) {
        if (member.peer === myPeerId) return;
        var held = waiting.get(member.peer);
        if (tiles.has(member.peer)) {
          if (held) {
            waiting.delete(member.peer);
            try { held.call.close(); } catch (err) {}
          }
          return;
        }
        if (held) {
          waiting.delete(member.peer);
          var rec = shell(member.peer, member.name, false);
          rec.call = held.call;
          tiles.set(member.peer, rec);
          grid.append(rec.el);
          held.call.answer(local);
          bind(rec, member.peer);
          return;
        }
        // Exactly one side dials, or both would ring and two media connections
        // would be built for the same pair. The lower room seat number calls,
        // the higher one answers.
        if (Number(me.id) < Number(member.id)) dial(member);
      });
    }

    function announce(previous) {
      roster.forEach(function (member) {
        if (member.peer !== myPeerId && !previous.has(member.peer)) {
          system(member.name + ' joined the voice call', '🎙️');
        }
      });
      previous.forEach(function (member, key) {
        if (member.peer !== myPeerId && !roster.has(key)) {
          system(member.name + ' left the voice call', '🎙️');
        }
      });
    }

    /* ── Wiring ────────────────────────────────────────────────────────── */

    joinBtn.addEventListener('click', function () {
      if (state === 'live') leave(false);
      else if (state === 'idle') join(false);
    });
    micBtn.addEventListener('click', function () { setMic(!micOn); });
    // Before joining this is the video-call button, so it opens the call and
    // turns the camera on as one action rather than making it two clicks.
    camBtn.addEventListener('click', function () {
      if (state === 'live') setCamera(!camOn);
      else if (state === 'idle') join(true);
    });
    // Autoplay can still refuse the first remote stream on a locked-down
    // browser. A tap on the tile itself is the gesture that clears it.
    grid.addEventListener('click', function (event) {
      var el = event.target.closest && event.target.closest('.calltile');
      if (!el) return;
      var video = el.querySelector('video');
      if (video && video.paused) { play(video); note(''); }
    });

    if (!usable()) {
      state = 'unavailable';
      note(global.isSecureContext === false
        ? 'Voice chat needs a secure (HTTPS) connection.'
        : 'This browser cannot join voice chat.', 'warn');
    }
    bar.hidden = false;
    render();
    // Probe once on entry so a deployment without the Node signalling server
    // shows the control as unavailable straight away, rather than after
    // somebody clicks Join call and waits.
    if (state === 'idle') {
      loadIce().then(function (config) {
        if (gone || state !== 'idle') return;
        if (!available || (config && config.error)) {
          state = 'unavailable';
          note((config && config.error) || 'Voice chat is unavailable on this server.', 'warn');
        }
        render();
      });
    }

    return {
      // Room reconnects hand out new seat numbers, so the identity is
      // republished once the socket is live again.
      ready: function (value) {
        ready = !!value;
        if (value) publish();
        else { roster.clear(); clearTiles(); }
        render();
      },
      roster: onRoster,
      seats: SEATS,
      destroy: function () {
        gone = true;
        state = 'idle';
        teardown();
        roster.clear();
        bar.hidden = true;
        strip.hidden = true;
      }
    };
  };

  global.PartyCall.SEATS = SEATS;
  global.PartyCall.usable = usable;
})(window);
