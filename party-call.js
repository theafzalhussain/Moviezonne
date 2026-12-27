/* MovieZone watch party — voice and video.
 *
 * Topology is a full mesh: every participant holds one RTCPeerConnection to
 * every other participant, so media never touches a server. The cost grows
 * with the square of the group, so the room caps the call at five seats and
 * party-room.js counts them server-side. The browser never decides who gets
 * the last seat.
 *
 * Signalling rides the room's own socket (op 'signal'). The room already holds
 * every connection for its participants, which is exactly the registry WebRTC
 * needs, so there is no second signalling server, no extra endpoint to proxy,
 * and the feature behaves identically on the Node server and on Cloudflare.
 * party-room.js allows a larger frame for this one op, because a session
 * description is a few kilobytes while the rest of the protocol is tiny, and
 * it relays only between two people it has already seated in the call.
 *
 * Identity is the room's own member id. There is nothing extra to register,
 * and an id is reissued on every join, so a stale signal from a previous
 * session cannot be mistaken for a current one.
 *
 * Defaults are audio-first: joining takes the microphone only. The camera is
 * acquired on demand and released the moment it is switched off, so the
 * recording indicator is never on while the camera is idle.
 *
 * The room broadcasts its call roster to everybody in the room, not only to
 * the people in the call, which is already everything an incoming call needs:
 * a seat claimed while this browser is out of the call is an incoming call
 * here. It rings on the empty-to-occupied transition only, so somebody joining
 * a call that is already running never interrupts the film, and the roster the
 * room sends on arrival is flagged `ongoing` so walking into a room mid-call
 * shows an invitation instead of ringing.
 */
(function (global) {
  'use strict';

  var SEATS = 5;
  var ICE_PATH = '/api/party-ice';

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

  var VIDEO_BITRATE = 250000;
  var AUDIO_BITRATE = 32000;
  var ICE_BATCH = 150;      // candidates are collected this long before sending
  var OPEN_TIMEOUT = 20000;
  var RING_TIMEOUT = 45000; // how long an unanswered call keeps ringing
  var RING_EVERY = 2600;    // gap between ringtone pulses
  var TALK_HOLD = 500;      // speaking ring is held this long between syllables
  var TALK_LEVEL = 0.05;    // RMS above which a tile counts as speaking

  function usable() {
    return !!(global.RTCPeerConnection && global.MediaStream &&
      navigator.mediaDevices && navigator.mediaDevices.getUserMedia);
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
    var stage = $('callStage');    // the call's own panel, under the film
    var grid = $('callTiles');
    var dock = $('callDock');      // large controls under the tiles
    var joinBtn = $('callJoin');
    var micBtn = $('callMic');
    var camBtn = $('callCam');
    var seatLabel = $('callSeats');
    var noteEl = $('callNote');
    var headingEl = $('callHeading');
    var countEl = $('callCount');
    var collapseBtn = $('callCollapse');
    var inviteEl = $('callInvite');
    var ringEl = $('callRing');
    if (!bar || !stage || !grid || !joinBtn) return null;

    // The header icons and the dock under the tiles are two views of the same
    // three controls, so every state change is applied to both lists rather
    // than to one element that the other can drift from.
    var micBtns = [micBtn, $('callDockMic')].filter(Boolean);
    var camBtns = [camBtn, $('callDockCam')].filter(Boolean);
    var endBtns = [$('callDockLeave')].filter(Boolean);

    // Plain closure state, never re-read from the DOM, never stale.
    var local = null;         // MediaStream sent to the mesh
    var mic = null;           // live microphone track
    var camera = null;        // live camera track, null while the camera is off
    var links = new Map();    // member id -> connection record
    var tiles = new Map();    // 'self' | member id -> tile record
    var roster = new Map();   // member id -> member, as published by the room
    var state = 'idle';       // idle | starting | live | unavailable
    var micOn = true;
    var camOn = false;
    var wantCamera = false;
    var ready = false;
    var gone = false;
    var seats = SEATS;
    var healTimer = null;
    var dialled = 0;          // when we last sent a seat claim to the room
    var openTimer = null;
    var iceConfig = null;
    var iceTimer = null;
    var available = null;     // null = not probed, false = no voice on this host
    var opener = null;        // who started the call we are being invited to
    var ringing = null;       // the member whose call is ringing right now
    var ringTimer = null;
    var declined = false;     // this call was dismissed on this device
    var open = true;          // tile grid expanded

    var myId = function () { return Number(self()) || 0; };
    // Same formula the People list uses, so one person is one colour anywhere.
    var hue = function (id) { return (Number(id) * 47 + 28) % 360; };
    var initial = function (name) { return (String(name || '?').trim()[0] || '?').toUpperCase(); };

    function note(text, kind) {
      if (!noteEl) return;
      noteEl.textContent = text || '';
      noteEl.hidden = !text;
      if (kind) noteEl.dataset.kind = kind; else delete noteEl.dataset.kind;
      showStage();
    }

    // The panel has three faces: gone when nothing is happening, an invitation
    // while a call runs without us, and the tile grid once we are in it. It
    // only takes space in the column when it has one of them to show.
    function stageMode() {
      if (state === 'live' || state === 'starting') return 'live';
      // While the call is ringing the card already says all of this, with
      // better buttons. Two join prompts at once is noise, not emphasis.
      if (roster.size && !ringing) return 'invite';
      return 'off';
    }

    function showStage() {
      var mode = stageMode();
      var wanted = mode !== 'off' || !(!noteEl || noteEl.hidden);
      if (stage.hidden === wanted) stage.hidden = !wanted;
      if (stage.dataset.mode !== mode) stage.dataset.mode = mode;
      if (inviteEl) inviteEl.hidden = mode !== 'invite';
      if (dock) dock.hidden = mode !== 'live';
      if (collapseBtn) collapseBtn.hidden = mode !== 'live';
      grid.hidden = mode !== 'live';
      grid.dataset.count = String(tiles.size);
      if (headingEl) {
        headingEl.textContent = mode === 'invite' ? 'Call in progress'
          : camOn || anyCamera() ? 'Video call' : 'Voice call';
      }
      if (countEl) {
        countEl.textContent = roster.size ? roster.size + ' of ' + seats : '';
        countEl.hidden = !countEl.textContent;
      }
    }

    function anyCamera() {
      var on = false;
      roster.forEach(function (member) { if (member.cam) on = true; });
      return on;
    }

    // A 16:9 player capped at 74vh leaves the panel below it off screen on a
    // desktop, so joining a call would show nothing until you thought to
    // scroll. Nudged once, on joining only, and never while it is already in
    // view: moving the page under somebody who is watching a film is worse
    // than a scrollbar.
    function reveal() {
      if (!stage || stage.hidden || !stage.scrollIntoView) return;
      try {
        if (stage.getBoundingClientRect().top < global.innerHeight - 40) return;
        stage.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      } catch (err) {}
    }

    /* ── Sound ─────────────────────────────────────────────────────────── */

    // One context for the ringtone and the speaking meters. No ringtone file
    // ships with the room: an audio asset would be another request on a page
    // that is already loading a film, cached for the one moment it is needed,
    // and it would 404 the day somebody prunes the deploy list. Three short
    // sine notes cost nothing and cannot go missing.
    var ctx = null;
    var ringGain = null;
    var chimeTimer = null;

    function audio() {
      if (!ctx) {
        var Ctx = global.AudioContext || global.webkitAudioContext;
        if (!Ctx) return null;
        try { ctx = new Ctx(); } catch (err) { return null; }
      }
      if (ctx.state === 'suspended' && ctx.resume) {
        try {
          var resumed = ctx.resume();
          if (resumed && resumed.catch) resumed.catch(function () {});
        } catch (err) {}
      }
      return ctx;
    }

    // Deliberately quiet. The film is still playing underneath, and a ringtone
    // that drowns it is worse than a missed call.
    function pulse(ac) {
      var start = ac.currentTime;
      [587.33, 784, 987.77].forEach(function (hz, i) {
        var at = start + i * 0.17, osc, gain;
        try {
          osc = ac.createOscillator();
          gain = ac.createGain();
        } catch (err) { return; }
        osc.type = 'sine';
        osc.frequency.setValueAtTime(hz, at);
        gain.gain.setValueAtTime(0.0001, at);
        gain.gain.exponentialRampToValueAtTime(0.16, at + 0.04);
        gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.42);
        osc.connect(gain);
        gain.connect(ringGain);
        osc.start(at);
        osc.stop(at + 0.45);
      });
    }

    function buzz() {
      if (!navigator.vibrate) return;
      try { navigator.vibrate([260, 180, 260]); } catch (err) {}
    }

    function chime() {
      var ac = audio();
      if (!ac) return;
      if (!ringGain) {
        try {
          ringGain = ac.createGain();
          ringGain.connect(ac.destination);
        } catch (err) { ringGain = null; return; }
      }
      try { ringGain.gain.setValueAtTime(0.5, ac.currentTime); } catch (err) {}
      pulse(ac);
      buzz();
      clearInterval(chimeTimer);
      chimeTimer = setInterval(function () {
        if (!ringing) return hush();
        pulse(ac);
        buzz();
      }, RING_EVERY);
    }

    function hush() {
      clearInterval(chimeTimer);
      chimeTimer = null;
      // Notes already scheduled would otherwise keep sounding for most of a
      // second after the call is answered or declined.
      if (ringGain && ctx) {
        try { ringGain.gain.setTargetAtTime(0, ctx.currentTime, 0.02); } catch (err) {}
      }
      if (navigator.vibrate) { try { navigator.vibrate(0); } catch (err) {} }
    }

    /* ── Speaking meters ───────────────────────────────────────────────── */

    // Who is talking. The stream is already attached to the tile's video
    // element, which is what Chrome needs before a MediaStreamSource on a
    // remote stream produces anything; the analyser is never connected to the
    // destination, so this adds no second copy of anyone's audio.
    var meters = new Map();   // tile key -> analyser record
    var meterTimer = null;

    function watch(key, stream) {
      if (meters.has(key) || !stream) return;
      var tracks;
      try { tracks = stream.getAudioTracks(); } catch (err) { return; }
      if (!tracks.length) return;
      var ac = audio();
      if (!ac) return;
      var src, analyser;
      try {
        src = ac.createMediaStreamSource(stream);
        analyser = ac.createAnalyser();
        analyser.fftSize = 512;
        analyser.smoothingTimeConstant = 0.6;
        src.connect(analyser);
      } catch (err) { return; }
      meters.set(key, { src: src, analyser: analyser, data: new Uint8Array(analyser.fftSize), until: 0 });
      if (!meterTimer) meterTimer = setInterval(sample, 140);
    }

    function unwatch(key) {
      var meter = meters.get(key);
      if (!meter) return;
      try { meter.src.disconnect(); meter.analyser.disconnect(); } catch (err) {}
      meters.delete(key);
      if (!meters.size) {
        clearInterval(meterTimer);
        meterTimer = null;
      }
    }

    function sample() {
      if (gone || state !== 'live') return;
      var now = Date.now();
      meters.forEach(function (meter, key) {
        var rec = tiles.get(key);
        if (!rec) return;
        try { meter.analyser.getByteTimeDomainData(meter.data); } catch (err) { return; }
        var sum = 0;
        for (var i = 0; i < meter.data.length; i++) {
          var value = (meter.data[i] - 128) / 128;
          sum += value * value;
        }
        if (Math.sqrt(sum / meter.data.length) > TALK_LEVEL) meter.until = now + TALK_HOLD;
        // Our own tile follows the mute button: the analyser still hears the
        // room through a muted microphone, but nobody else does.
        var loud = now < meter.until && (key !== 'self' || micOn);
        if (loud === !!rec.el.dataset.talking) return;
        if (loud) rec.el.dataset.talking = '1';
        else delete rec.el.dataset.talking;
      });
    }

    /* ── Incoming call ─────────────────────────────────────────────────── */

    // The room publishes its call roster to everybody in it, which is already
    // everything an incoming call needs: a seat claimed while we are out of the
    // call IS the ring. Only the empty-to-occupied transition rings. Somebody
    // joining a call that is already running is not worth interrupting a film
    // for, and the snapshot the room sends on arrival never rings at all.
    function startRing() {
      if (ringing || !ringEl || gone) return;
      var who = opener;
      if (!who) roster.forEach(function (member) { if (!who) who = member; });
      if (!who) return;
      ringing = who;
      ringEl.hidden = false;
      paintRing();
      chime();
      clearTimeout(ringTimer);
      ringTimer = setTimeout(function () { stopRing(true); }, RING_TIMEOUT);
    }

    // Repainted on every roster change, not only when the ring starts. Claiming
    // a seat and switching the camera on are two separate messages and the room
    // throttles the second one, so a video call reads as voice-only for the
    // first half second and the card would be left saying so.
    function paintRing() {
      if (!ringing) return;
      var face = $('ringFace');
      if (face) {
        face.textContent = initial(ringing.name);
        face.style.setProperty('--h', hue(ringing.id));
      }
      var nameEl = $('ringName');
      if (nameEl) nameEl.textContent = ringing.name || 'Someone';
      var metaEl = $('ringMeta');
      if (metaEl) {
        var others = roster.size - 1;
        metaEl.textContent = 'Incoming ' + (anyCamera() ? 'video' : 'voice') + ' call'
          + (others > 0 ? ' · ' + roster.size + ' people in' : ' · Watch Party');
      }
    }

    function stopRing(missed) {
      clearTimeout(ringTimer);
      ringTimer = null;
      hush();
      if (!ringing) return;
      var who = ringing;
      ringing = null;
      if (ringEl) ringEl.hidden = true;
      if (missed) {
        // Declining is a decision; letting it ring out is not, so the invitation
        // stays in the panel either way and only this one is worth a chat line.
        system((who.name || 'Someone') + ' called. You missed it.', '\ud83d\udcde');
      }
    }

    function answer(withCamera) {
      declined = false;
      stopRing(false);
      if (state === 'idle' && ready) join(withCamera);
      else render();
    }

    function decline() {
      declined = true;
      stopRing(false);
      render();
    }

    function paintInvite() {
      if (!inviteEl || inviteEl.hidden) return;
      var list = [];
      roster.forEach(function (member) { list.push(member); });
      var first = opener && roster.has(Number(opener.id)) ? opener : list[0];
      if (!first) return;
      var face = $('callInviteFace');
      if (face) {
        face.textContent = initial(first.name);
        face.style.setProperty('--h', hue(first.id));
      }
      var nameEl = $('callInviteName');
      if (nameEl) {
        nameEl.textContent = list.length > 1
          ? first.name + ' and ' + (list.length - 1) + (list.length > 2 ? ' others' : ' other')
          : first.name;
      }
      var metaEl = $('callInviteMeta');
      if (metaEl) {
        metaEl.textContent = state === 'unavailable'
          ? 'Voice chat is unavailable on this device'
          : list.length >= seats ? 'Call is full · ' + seats + ' of ' + seats
          : (anyCamera() ? 'On a video call' : 'On a voice call') + ' · tap to join';
      }
      var full = list.length >= seats;
      var blocked = full || state !== 'idle' || !ready;
      [$('callInviteAudio'), $('callInviteVideo')].forEach(function (button) {
        if (button) button.disabled = blocked;
      });
    }

    function publish() {
      if (!ready || gone) return;
      if (state !== 'live') {
        dialled = 0;
        return send({ op: 'call', value: false });
      }
      // The room throttles seat claims, so a camera flag sent inside 400ms of
      // the previous claim is dropped on purpose - which is exactly what
      // happens when the video-call button joins and switches the camera on as
      // one action. Nothing comes back to say so, so schedule the repeat before
      // sending and let the room ignore it when it changes nothing.
      var now = Date.now();
      if (now - dialled < 450) heal();
      dialled = now;
      send({ op: 'call', value: true, cam: camOn });
    }

    // Re-sends the published state once the room's throttle window has passed.
    function heal() {
      if (healTimer || gone || state !== 'live') return;
      healTimer = setTimeout(function () {
        healTimer = null;
        publish();
      }, 450);
    }

    /* ── ICE configuration ─────────────────────────────────────────────── */

    // Asks the server for ICE servers and, with that, whether voice chat is
    // supported here at all.
    function loadIce() {
      return fetch(ICE_PATH, { headers: { accept: 'application/json' }, cache: 'no-store' })
        .then(function (res) {
          if (res.status === 501 || res.status === 503 || res.status === 404) {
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
    // expiry and push the new list onto every live connection.
    function scheduleIce() {
      clearTimeout(iceTimer);
      iceTimer = null;
      if (!iceConfig || !iceConfig.relay || !iceConfig.ttl) return;
      iceTimer = setTimeout(function () {
        iceTimer = null;
        if (gone || state !== 'live') return;
        loadIce().then(function () {
          if (gone || state !== 'live' || !iceConfig) return;
          links.forEach(function (link) {
            if (!link.pc || !link.pc.setConfiguration || !link.pc.getConfiguration) return;
            try {
              var conf = link.pc.getConfiguration();
              conf.iceServers = iceConfig.iceServers;
              link.pc.setConfiguration(conf);
            } catch (err) {}
          });
          scheduleIce();
        });
      }, Math.max(60, iceConfig.ttl * 0.8) * 1000);
    }

    /* ── Tiles ─────────────────────────────────────────────────────────── */

    function shell(key, name, id, isSelf) {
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
      face.style.setProperty('--h', hue(id));
      var label = document.createElement('span');
      label.className = 'calllabel';
      var flag = document.createElement('span');
      flag.className = 'callflag';
      el.append(video, face, label, flag);
      var rec = { el: el, video: video, face: face, label: label, flag: flag, name: '' };
      paint(rec, name, false, 'waiting', false);
      return rec;
    }

    function paint(rec, name, cam, status, muted) {
      if (rec.name !== name) {
        rec.name = name;
        rec.label.textContent = name;
        rec.face.textContent = initial(name);
      }
      var camState = cam ? 'on' : 'off';
      if (rec.el.dataset.cam !== camState) rec.el.dataset.cam = camState;
      if (rec.el.dataset.state !== status) rec.el.dataset.state = status;
      var mark = status === 'failed' ? '\u26a0' : status === 'waiting' ? '\u2026'
        : muted ? '\ud83d\udd07' : '';
      if (rec.flag.textContent !== mark) rec.flag.textContent = mark;
      rec.flag.hidden = !mark;
    }

    function mine() {
      var rec = tiles.get('self');
      if (!rec) {
        rec = shell('self', 'You', myId(), true);
        tiles.set('self', rec);
        grid.prepend(rec.el);
      }
      if (rec.video.srcObject !== local) rec.video.srcObject = local;
      paint(rec, 'You', camOn, state === 'live' ? 'live' : 'waiting', !micOn);
      watch('self', local);
      play(rec.video);
    }

    function play(video) {
      var attempt = video.play();
      if (attempt && attempt.catch) {
        attempt.catch(function () {
          // A rejection here is usually just a newer stream interrupting the
          // previous play(), so only say something if the element really is
          // still stopped a moment later.
          setTimeout(function () {
            if (!gone && video.isConnected && video.paused) {
              note('Tap a tile to start playback.', 'warn');
            }
          }, 600);
        });
      }
    }

    function tileFor(id, name) {
      var key = String(id);
      var rec = tiles.get(key);
      if (!rec) {
        rec = shell(key, name, id, false);
        tiles.set(key, rec);
        grid.append(rec.el);
      }
      return rec;
    }

    function dropTile(key) {
      var rec = tiles.get(key);
      if (!rec) return;
      unwatch(key);
      rec.video.srcObject = null;
      rec.el.remove();
      tiles.delete(key);
    }

    /* ── Media ─────────────────────────────────────────────────────────── */

    // Swaps the outgoing video track on every live connection at once. The
    // video transceiver is created up front, so this needs no new offer and
    // never interrupts anyone's audio.
    function pushVideo(track) {
      var jobs = [];
      links.forEach(function (link) {
        if (!link.videoSender || !link.videoSender.replaceTrack) return;
        var job = link.videoSender.replaceTrack(track);
        if (job && job.catch) jobs.push(job.catch(function () {}));
        if (track) limit(link.videoSender, VIDEO_BITRATE);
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
      if (local) local.addTrack(camera);
      await pushVideo(camera);
      return true;
    }

    function stopCamera() {
      if (!camera) return;
      if (local) local.removeTrack(camera);
      try { camera.stop(); } catch (err) {}   // releases the recording indicator
      camera = null;
      pushVideo(null);
    }

    async function setCamera(on) {
      if (state !== 'live' || camOn === on) return;
      camBtns.forEach(function (button) { button.disabled = true; });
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
        camBtns.forEach(function (button) { button.disabled = state !== 'live'; });
      }
    }

    function setMic(on) {
      if (!mic) return;
      micOn = on;
      mic.enabled = on;                        // keeps the sender, drops the audio
      render();
    }

    /* ── Connections ───────────────────────────────────────────────────── */

    function signalTo(id, data) {
      if (gone || !ready) return;
      send({ op: 'signal', to: Number(id), data: data });
    }

    // Candidates arrive in a burst. Sending each one costs a frame against the
    // room's per-second budget, so they are collected and flushed together.
    function queueCandidate(link, candidate) {
      link.queue.push(candidate);
      if (link.flush) return;
      link.flush = setTimeout(function () {
        link.flush = null;
        if (gone || !link.queue.length) return;
        var batch = link.queue.splice(0, link.queue.length);
        signalTo(link.id, { kind: 'ice', list: batch });
      }, ICE_BATCH);
    }

    function connect(member) {
      var id = Number(member.id);
      if (links.has(id) || id === myId()) return links.get(id);
      var rec = tileFor(id, member.name);
      var pc;
      try {
        pc = new RTCPeerConnection({
          iceServers: iceConfig ? iceConfig.iceServers : FALLBACK_ICE,
          iceCandidatePoolSize: 2,
          bundlePolicy: 'max-bundle'
        });
      } catch (err) {
        return null;
      }
      var link = {
        id: id,
        pc: pc,
        rec: rec,
        stream: new MediaStream(),
        queue: [],
        flush: null,
        pending: [],      // candidates that arrived before the description
        // Exactly one side offers, or both would and the descriptions would
        // collide. The lower member id offers; the higher one answers.
        offerer: myId() < id,
        tries: 0,
        failed: false,
        making: false
      };
      links.set(id, link);

      // Transceivers belong to the offering side only. An answer cannot add a
      // media line, so a transceiver the answerer creates before applying the
      // remote offer never gets associated with one: the answer comes back
      // recvonly and that side is heard by nobody. The answerer attaches its
      // tracks to the transceivers the offer creates instead, in attachLocal().
      if (link.offerer) {
        try {
          if (mic) pc.addTransceiver(mic, { direction: 'sendrecv', streams: [local] });
          var vt = pc.addTransceiver(camera || 'video', { direction: 'sendrecv' });
          link.videoSender = vt.sender;
        } catch (err) {
          if (mic) { try { pc.addTrack(mic, local); } catch (e) {} }
        }
        limit(pc.getSenders().find(function (s) { return s.track && s.track.kind === 'audio'; }),
          AUDIO_BITRATE);
        if (camera) limit(link.videoSender, VIDEO_BITRATE);
      }

      // Adding the transceivers above is what triggers the first offer, through
      // onnegotiationneeded below. Offering here as well would send two.
      pc.onicecandidate = function (event) {
        if (event.candidate) queueCandidate(link, event.candidate.toJSON ?
          event.candidate.toJSON() : event.candidate);
      };

      pc.ontrack = function (event) {
        // Always collect into this link's own stream and ignore event.streams.
        // The offering side announces its audio with a stream but adds the
        // video transceiver without one, so the two tracks would arrive under
        // different streams and whichever landed second would replace the
        // element's source - dropping the other one's audio.
        var have = link.stream.getTracks();
        if (have.indexOf(event.track) < 0) link.stream.addTrack(event.track);
        if (rec.video.srcObject !== link.stream) rec.video.srcObject = link.stream;
        link.failed = false;
        play(rec.video);
        // The analyser snapshots the stream's tracks, so it can only be built
        // once the audio track has actually landed.
        if (event.track.kind === 'audio') watch(String(id), link.stream);
        render();
      };

      pc.onnegotiationneeded = function () {
        if (gone || !links.has(id)) return;
        // Only the offering side ever acts on this. The answering side gets the
        // same event every time it applies a remote offer, so letting it ask
        // for renegotiation here puts the pair in an endless offer/answer loop.
        // Its transceivers are created up front and the camera is switched with
        // replaceTrack, so it genuinely never needs to renegotiate.
        if (!link.offerer) return;
        if (pc.signalingState !== 'stable') return;
        offer(link);
      };

      pc.onconnectionstatechange = function () {
        if (gone || !links.has(id)) return;
        var s = pc.connectionState;
        if (s === 'connected') {
          link.tries = 0;
          link.failed = false;
          render();
          return;
        }
        if (s !== 'failed') return;
        // No path was found. Shedding video is the one thing left that can
        // help, by removing the bulk of the bandwidth.
        if (camOn) {
          setCamera(false);
          note('Direct video failed. Continuing with voice only.', 'warn');
        }
        if (link.tries < 1) {
          link.tries++;
          var member2 = roster.get(id);
          teardownLink(id, true);
          if (member2 && state === 'live') {
            setTimeout(function () {
              if (!gone && state === 'live' && roster.has(id) && !links.has(id)) connect(member2);
            }, 700);
          }
          return;
        }
        link.failed = true;
        note(iceConfig && iceConfig.relay
          ? 'Could not reach everyone, even through the relay.'
          : 'Could not reach everyone. No TURN relay is configured, so people on '
            + 'mobile networks may not connect.', 'warn');
        render();
      };

      render();
      return link;    }

    async function offer(link) {
      if (gone || link.making) return;
      link.making = true;
      try {
        await link.pc.setLocalDescription(await link.pc.createOffer());
        if (gone || !links.has(link.id)) return;
        signalTo(link.id, { kind: 'offer', sdp: link.pc.localDescription.sdp });
      } catch (err) {
        link.failed = true;
        render();
      } finally {
        link.making = false;
      }
    }

    async function drain(link) {
      var list = link.pending.splice(0, link.pending.length);
      for (var i = 0; i < list.length; i++) {
        try { await link.pc.addIceCandidate(list[i]); } catch (err) {}
      }
    }

    // The answering side's half of the handshake. The remote offer has just
    // created one transceiver per media line, so the local tracks go onto
    // those senders. Claiming them here, rather than creating transceivers of
    // our own earlier, is what keeps the answer sendrecv in both directions.
    function attachLocal(link) {
      var list;
      try { list = link.pc.getTransceivers(); } catch (err) { return; }
      for (var i = 0; i < list.length; i++) {
        var t = list[i];
        var kind = (t.receiver && t.receiver.track && t.receiver.track.kind) ||
          (t.sender && t.sender.track && t.sender.track.kind);
        if (kind === 'audio') {
          if (!mic || t.sender.track) continue;
          try { t.direction = 'sendrecv'; } catch (err) {}
          var a = t.sender.replaceTrack(mic);
          if (a && a.catch) a.catch(function () {});
          limit(t.sender, AUDIO_BITRATE);
        } else if (kind === 'video') {
          if (link.videoSender) continue;
          try { t.direction = 'sendrecv'; } catch (err) {}
          link.videoSender = t.sender;
          if (camera) {
            var v = t.sender.replaceTrack(camera);
            if (v && v.catch) v.catch(function () {});
            limit(t.sender, VIDEO_BITRATE);
          }
        }
      }
    }

    async function onSignal(msg) {
      if (gone || state !== 'live') return;
      var id = Number(msg.from);
      var data = msg.data;
      if (!id || !data || typeof data.kind !== 'string') return;
      // Only ever from somebody the room has seated in this call.
      var member = roster.get(id);
      if (!member) return;

      var link = links.get(id);
      if (!link) {
        if (data.kind !== 'offer') return;      // nothing to answer yet
        if (links.size >= seats - 1) return;
        link = connect(member);
        if (!link) return;
      }

      try {
        if (data.kind === 'offer') {
          await link.pc.setRemoteDescription({ type: 'offer', sdp: data.sdp });
          attachLocal(link);
          await drain(link);
          await link.pc.setLocalDescription(await link.pc.createAnswer());
          signalTo(id, { kind: 'answer', sdp: link.pc.localDescription.sdp });
          return;
        }
        if (data.kind === 'answer') {
          if (link.pc.signalingState !== 'have-local-offer') return;
          await link.pc.setRemoteDescription({ type: 'answer', sdp: data.sdp });
          await drain(link);
          return;
        }
        if (data.kind === 'ice') {
          var list = Array.isArray(data.list) ? data.list : [];
          for (var i = 0; i < list.length; i++) {
            // A candidate can outrun the description it belongs to.
            if (!link.pc.remoteDescription) link.pending.push(list[i]);
            else { try { await link.pc.addIceCandidate(list[i]); } catch (err) {} }
          }
          return;
        }
      } catch (err) {
        link.failed = true;
        render();
      }
    }

    function teardownLink(id, keepTile) {
      var link = links.get(id);
      if (!link) return;
      clearTimeout(link.flush);
      try {
        link.pc.onicecandidate = link.pc.ontrack = null;
        link.pc.onnegotiationneeded = link.pc.onconnectionstatechange = null;
        link.pc.close();
      } catch (err) {}
      links.delete(id);
      if (!keepTile) dropTile(String(id));
      else if (link.rec) paint(link.rec, link.rec.name, false, 'waiting', false);
    }

    // Brings the mesh in line with the roster.
    function reconcile() {
      if (gone || state !== 'live' || !local) return;
      roster.forEach(function (member) {
        var id = Number(member.id);
        if (id === myId() || links.has(id)) return;
        if (links.size >= seats - 1) return;
        // Both sides create the connection; only the lower id sends the offer.
        connect(member);
      });
    }

    /* ── Lifecycle ─────────────────────────────────────────────────────── */

    async function join(withCamera) {
      if (state !== 'idle') return;
      stopRing(false);
      declined = false;
      state = 'starting';
      wantCamera = !!withCamera;
      render();
      note('Checking voice chat\u2026');
      var cfg = await loadIce();
      if (gone) return;
      if (!available || (cfg && cfg.error)) {
        return fail((cfg && cfg.error) || 'Voice chat is unavailable on this server.');
      }
      note('Asking for your microphone\u2026');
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
      if (gone || state !== 'starting') {
        stream.getTracks().forEach(function (t) { t.stop(); });
        return;
      }
      mic = stream.getAudioTracks()[0] || null;
      if (mic) mic.enabled = micOn;
      local = new MediaStream();
      if (mic) local.addTrack(mic);

      if (!myId()) return fail('Wait for the room to connect, then try again.', true);

      // Nothing else to register: the seat claim IS the announcement, and the
      // roster that comes back is what every browser connects from.
      state = 'live';
      note('');
      mine();
      publish();
      scheduleIce();
      render();
      reveal();
      system('You joined the voice call', '\ud83c\udf99\ufe0f');

      // A seat that never shows up in the roster means the claim was refused.
      clearTimeout(openTimer);
      openTimer = setTimeout(function () {
        openTimer = null;
        if (!gone && state === 'live' && !roster.has(myId())) {
          fail('Could not join the call. Try again.', true);
        }
      }, OPEN_TIMEOUT);

      if (wantCamera) { wantCamera = false; setCamera(true); }
    }

    function teardown() {
      clearTimeout(healTimer);
      clearTimeout(iceTimer);
      clearTimeout(openTimer);
      healTimer = iceTimer = openTimer = null;
      links.forEach(function (link, id) { teardownLink(id); });
      links.clear();
      Array.from(tiles.keys()).forEach(dropTile);
      Array.from(meters.keys()).forEach(unwatch);
      if (camera) { try { camera.stop(); } catch (err) {} camera = null; }
      if (local) {
        // Release every device this tab opened, or the recording indicator
        // stays on and the next join inherits a dead track.
        local.getTracks().forEach(function (t) { try { t.stop(); } catch (err) {} });
        local = null;
      }
      if (mic) { try { mic.stop(); } catch (err) {} mic = null; }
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
        system('You left the voice call', '\ud83c\udf99\ufe0f');
      }
    }

    // `retry` keeps the control usable: a transient failure should not look the
    // same as a deployment that cannot do voice chat at all.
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
        : taken ? 'Join the call (' + taken + ' in)'
        : 'Join voice call';
      label(joinBtn, live ? 'Leave call' : 'Join call');
      endBtns.forEach(function (button) {
        button.disabled = !live;
        button.title = 'Leave the call';
        label(button, 'Leave call');
      });

      micBtns.forEach(function (button) {
        if (button === micBtn) button.hidden = !live;
        button.disabled = !live;
        button.classList.toggle('off', !micOn);
        button.setAttribute('aria-pressed', String(!micOn));
        button.title = micOn ? 'Mute microphone' : 'Unmute microphone';
        label(button, button.title);
      });

      camBtns.forEach(function (button) {
        // Shown before joining as well: pressing it joins straight into video,
        // which is what a video-call button is expected to do.
        button.disabled = live ? false : blocked;
        // Only reads as "off" during a call. Before joining this is the
        // start-video-call button, so a struck-through icon would be wrong.
        button.classList.toggle('off', live && !camOn);
        button.setAttribute('aria-pressed', String(camOn));
        button.title = camOn ? 'Turn camera off' : live ? 'Turn camera on' : 'Start video call';
        label(button, button.title);
      });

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
          var id = Number(member.id);
          if (id === myId()) return;
          var rec = tiles.get(String(id));
          if (!rec) return;
          var link = links.get(id);
          var status = link && link.failed ? 'failed'
            : link && link.pc && link.pc.connectionState === 'connected' ? 'live'
            : 'waiting';
          paint(rec, member.name, member.cam, status, false);
        });
      }
      showStage();
      paintInvite();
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
        if (member && Number.isFinite(Number(member.id))) next.set(Number(member.id), member);
      });
      var previous = roster;
      roster = next;

      // Somebody we were connected to is no longer listed: close immediately
      // rather than waiting for an ICE timeout to notice.
      links.forEach(function (link, id) { if (!roster.has(id)) teardownLink(id); });
      tiles.forEach(function (rec, key) {
        if (key !== 'self' && !roster.has(Number(key))) dropTile(key);
      });

      if (state === 'live') {
        if (!roster.has(myId())) {
          // The room refused or dropped our seat, usually because it filled up.
          leave(true);
          note('The call is full (' + seats + ' of ' + seats + ').', 'warn');
          render();
          return;
        }
        clearTimeout(openTimer);
        openTimer = null;
        var me = roster.get(myId());
        if (me && me.cam !== camOn) heal();
        reconcile();
      }

      // An empty call that now has somebody in it is a call starting, and from
      // out here that is an incoming call. `ongoing` marks the roster the room
      // sends on arrival: a call that was already running when we walked in is
      // shown as an invitation, never rung, so joining a room mid-film does not
      // set off a ringtone for a call nobody just placed.
      if (!roster.size) {
        opener = null;
        declined = false;
        stopRing(false);
      } else if (!previous.size) {
        var first = null;
        roster.forEach(function (member) { if (!first) first = member; });
        if (first && Number(first.id) !== myId()) opener = first;
        if (opener && state === 'idle' && ready && !msg.ongoing && !declined) startRing();
      } else if (ringing && (state !== 'idle' || !ready)) {
        stopRing(false);
      }

      if (previous.size !== roster.size) announce(previous);
      paintRing();
      render();
    }

    function announce(previous) {
      roster.forEach(function (member, id) {
        if (id !== myId() && !previous.has(id)) {
          system(member.name + ' joined the voice call', '\ud83c\udf99\ufe0f');
        }
      });
      previous.forEach(function (member, id) {
        if (id !== myId() && !roster.has(id)) {
          system(member.name + ' left the voice call', '\ud83c\udf99\ufe0f');
        }
      });
    }

    /* ── Wiring ────────────────────────────────────────────────────────── */

    joinBtn.addEventListener('click', function () {
      if (state === 'live') leave(false);
      else if (state === 'idle') join(false);
    });
    endBtns.forEach(function (button) {
      button.addEventListener('click', function () { if (state === 'live') leave(false); });
    });
    micBtns.forEach(function (button) {
      button.addEventListener('click', function () { setMic(!micOn); });
    });
    // Before joining this is the video-call button, so it opens the call and
    // turns the camera on as one action rather than making it two clicks.
    camBtns.forEach(function (button) {
      button.addEventListener('click', function () {
        if (state === 'live') setCamera(!camOn);
        else if (state === 'idle') join(true);
      });
    });
    if (collapseBtn) {
      collapseBtn.addEventListener('click', function () {
        open = !open;
        stage.dataset.open = open ? 'open' : 'closed';
        collapseBtn.setAttribute('aria-expanded', String(open));
        collapseBtn.title = open ? 'Hide video' : 'Show video';
        label(collapseBtn, collapseBtn.title);
      });
    }
    // Answering from the invitation panel, for a call that rang out, was
    // declined, or started before this person arrived.
    var inviteAudio = $('callInviteAudio');
    var inviteVideo = $('callInviteVideo');
    if (inviteAudio) inviteAudio.addEventListener('click', function () { answer(false); });
    if (inviteVideo) inviteVideo.addEventListener('click', function () { answer(true); });
    var ringAnswer = $('ringAnswer');
    var ringVideo = $('ringVideo');
    var ringDecline = $('ringDecline');
    if (ringAnswer) ringAnswer.addEventListener('click', function () { answer(false); });
    if (ringVideo) ringVideo.addEventListener('click', function () { answer(true); });
    if (ringDecline) ringDecline.addEventListener('click', decline);
    // Escape silences a ringing call the way it dismisses any other overlay.
    // The card never takes focus - somebody typing in chat when the phone
    // rings should not lose their message - so the handler is on the document.
    document.addEventListener('keydown', function (event) {
      if (ringing && event.key === 'Escape') {
        event.preventDefault();
        decline();
      }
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
    stage.dataset.open = 'open';
    render();
    // Probe once on entry so a deployment that cannot serve voice shows the
    // control as unavailable straight away, rather than after somebody clicks.
    if (state === 'idle') {
      loadIce().then(function (cfg) {
        if (gone || state !== 'idle') return;
        if (!available || (cfg && cfg.error)) {
          state = 'unavailable';
          note((cfg && cfg.error) || 'Voice chat is unavailable on this server.', 'warn');
        }
        render();
      });
    }

    return {
      // Room reconnects hand out new member ids, so a live call cannot survive
      // one: the seat is re-claimed and the mesh rebuilt from the new roster.
      ready: function (value) {
        var was = ready;
        ready = !!value;
        if (!value) {
          // A ring that cannot be answered is noise. The room re-sends its
          // call roster on reconnect, so the invitation comes back by itself.
          stopRing(false);
          roster.clear();
          opener = null;
          links.forEach(function (link, id) { teardownLink(id, true); });
          render();
          return;
        }
        if (!was && state === 'live') publish();
        else if (state === 'live') publish();
        render();
      },
      roster: onRoster,
      signal: onSignal,
      seats: SEATS,
      destroy: function () {
        gone = true;
        state = 'idle';
        stopRing(false);
        teardown();
        roster.clear();
        opener = null;
        if (ctx && ctx.close) { try { ctx.close(); } catch (err) {} }
        ctx = ringGain = null;
        bar.hidden = true;
        stage.hidden = true;
      }
    };
  };

  global.PartyCall.SEATS = SEATS;
  global.PartyCall.usable = usable;
})(window);
