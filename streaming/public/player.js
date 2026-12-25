/* MovieZone 4K player: DASH (dash.js) / HLS (hls.js or native) with Hindi-first audio.
 * ES5 on purpose: this page also runs inside the site's player frame on TV browsers. */
(function () {
  'use strict';
  function $(id) { return document.getElementById(id); }
  var video = $('v'), stage = $('stage'), audioSel = $('audioSel'), qualSel = $('qualSel'), protoSel = $('protoSel');

  // ---------- Route ----------
  function parseQuery(q) {
    var out = {};
    q.replace(/^\?/, '').split('&').forEach(function (kv) {
      if (!kv) return;
      var i = kv.indexOf('='), k = i < 0 ? kv : kv.slice(0, i), v = i < 0 ? '' : kv.slice(i + 1);
      try { out[decodeURIComponent(k)] = decodeURIComponent(v.replace(/\+/g, ' ')); } catch (e) { /* skip bad pair */ }
    });
    return out;
  }
  var params = parseQuery(location.search);
  var baseA = document.createElement('a'); baseA.href = document.baseURI || '/';
  var basePath = baseA.pathname.charAt(0) === '/' ? baseA.pathname : '/' + baseA.pathname;
  var rel = location.pathname.indexOf(basePath) === 0 ? location.pathname.slice(basePath.length) : location.pathname.slice(1);
  var seg = rel.split('/').map(function (s) { try { return decodeURIComponent(s); } catch (e) { return ''; } });
  var embed = seg[0] === 'embed';
  var autoplay = params.autoplay === '1';
  // A hidden warm-up frame (autoplay=0) only resolves the title; nothing is downloaded until Play.
  var lazy = embed && !autoplay;
  if (embed) document.body.className += ' embed';

  var LANGS = {
    hi: ['hin', 'Hindi'], en: ['eng', 'English'], ta: ['tam', 'Tamil'], te: ['tel', 'Telugu'],
    ml: ['mal', 'Malayalam'], kn: ['kan', 'Kannada'], mr: ['mar', 'Marathi'], bn: ['ben', 'Bengali'],
    pa: ['pan', 'Punjabi'], gu: ['guj', 'Gujarati'], ur: ['urd', 'Urdu'], ja: ['jpn', 'Japanese'],
    ko: ['kor', 'Korean'], zh: ['zho', 'Chinese'], es: ['spa', 'Spanish'], fr: ['fra', 'French']
  };
  function norm(code) {
    code = String(code || '').toLowerCase().split(/[-_]/)[0];
    if (code.length === 3) for (var k in LANGS) if (LANGS[k][0] === code) return k;
    if (code === 'hindi') return 'hi';
    return code;
  }
  function langName(code) { var n = norm(code); return LANGS[n] ? LANGS[n][1] : (code || 'Audio'); }
  function store(k, v) { try { if (v == null) localStorage.removeItem(k); else localStorage.setItem(k, v); } catch (e) { /* private mode */ } }
  function load(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }

  var title = null, engine = null, kind = '', tried = {}, pendingSeek = 0, started = false;

  // ---------- Parent frame messaging (site failover + Continue Watching) ----------
  var parentWin = window.parent !== window ? window.parent : null;
  var target = (location.ancestorOrigins && location.ancestorOrigins.length) ? location.ancestorOrigins[0] : '*';
  function post(msg) { if (parentWin) { try { parentWin.postMessage(msg, target); } catch (e) { /* detached */ } } }
  window.addEventListener('message', function (e) {
    if (!parentWin || e.source !== parentWin) return;
    var d = e.data;
    if (d && d.type === 'mzstream:resume' && Number(d.currentTime) > 0) seekTo(Number(d.currentTime));
  });

  // ---------- UI helpers ----------
  function showError(msg) { var e = $('err'); e.textContent = msg; e.hidden = false; }
  function hideError() { $('err').hidden = true; }
  function opt(sel, value, text) { var o = document.createElement('option'); o.value = String(value); o.textContent = text; sel.appendChild(o); }
  function trim(sel, keep) { while (sel.options.length > keep) sel.remove(sel.options.length - 1); }
  function mbps(b) { return (b / 1e6).toFixed(1) + ' Mbps'; }
  function rangeName(r, codec) {
    if (r === 'PQ') return 'HDR10';
    if (r === 'HLG') return 'HLG';
    if (r === 'SDR') return '';
    return /^(hvc1|hev1)/.test(codec || '') && title && title.hdr !== 'sdr' ? String(title.hdr).toUpperCase() : '';
  }
  function codecName(c) { return /^(hvc1|hev1)/.test(c || '') ? 'HEVC' : /^avc/.test(c || '') ? 'H.264' : /^av01/.test(c || '') ? 'AV1' : ''; }
  function isDolby(codec) { return /ec-3|ac-3|ec3|ac3/i.test(codec || ''); }
  function audioLabel(lang, name, codec, channels) {
    if (name && !/^audio_\d+$/.test(name)) return name;
    var s = langName(lang);
    if (isDolby(codec)) s += /JOC/i.test(channels || '') ? ' (Dolby Atmos)' : ' (Dolby 5.1)';
    else if (Number(channels) > 2) s += ' (5.1)';
    return s;
  }
  function wantedLang() { return norm(params.lang || load('mzs.audio') || (title && title.defaultAudio) || 'hi'); }
  function langMatches(lang, name, want) { return norm(lang) === want || (want === 'hi' && /hindi|हिन्दी|हिंदी/i.test(name || '')); }

  // Capability badges: lets a viewer see why they get 1080p SDR instead of 4K HDR.
  function mse(type) {
    var M = window.ManagedMediaSource || window.MediaSource;
    try { return !!(M && M.isTypeSupported(type)); } catch (e) { return false; }
  }
  function canPlay(type) { try { return !!video.canPlayType(type); } catch (e) { return false; } }
  function mq(q) { try { return matchMedia(q).matches; } catch (e) { return false; } }
  function capabilities() {
    var hevc = 'video/mp4; codecs="hvc1.2.4.L153.B0"';
    var caps = [
      ['HEVC 4K', mse(hevc) || canPlay(hevc)],
      ['HDR display', mq('(dynamic-range: high)')],
      ['Dolby Audio', mse('audio/mp4; codecs="ec-3"') || canPlay('audio/mp4; codecs="ec-3"')],
      ['Dolby Vision', mse('video/mp4; codecs="dvh1.08.06"') || canPlay('video/mp4; codecs="dvh1.08.06"')],
      ['4K screen', Math.max(screen.width, screen.height) * (window.devicePixelRatio || 1) >= 3800]
    ];
    var box = $('caps');
    while (box.firstChild) box.removeChild(box.firstChild);
    caps.forEach(function (c) {
      var s = document.createElement('span'); s.className = 'cap' + (c[1] ? ' on' : ''); s.textContent = c[0]; box.appendChild(s);
    });
  }

  function getJSON(url, cb) {
    var x = new XMLHttpRequest();
    x.open('GET', url, true);
    x.onload = function () { var d = null; try { d = JSON.parse(x.responseText); } catch (e) { /* not JSON */ } cb(x.status, d); };
    x.onerror = function () { cb(0, null); };
    x.send();
  }
  var loaded = {};
  function loadScript(src, cb) {
    if (loaded[src]) return cb(null);
    var s = document.createElement('script');
    s.src = src;
    s.onload = function () { loaded[src] = true; cb(null); };
    s.onerror = function () { cb(new Error('Could not load ' + src)); };
    document.head.appendChild(s);
  }

  // ---------- Engine selection ----------
  var apple = /Apple/.test(navigator.vendor || '');
  var hasMse = !!(window.ManagedMediaSource || window.MediaSource);
  var nativeHls = canPlay('application/vnd.apple.mpegurl');
  function choose(pref) {
    var t = title;
    // Safari/iOS: native HLS is the only path to Dolby Vision/Atmos there.
    if (pref !== 'dash' && apple && nativeHls && t.hls && !tried.native) return 'native';
    if (pref === 'hls' && t.hls && hasMse && !tried.hls) return 'hls';
    if (pref !== 'hls' && t.dash && hasMse && !tried.dash) return 'dash';
    if (t.hls && hasMse && !tried.hls) return 'hls';
    if (t.hls && nativeHls && !tried.native) return 'native';
    return '';
  }

  function destroy() {
    if (engine) { try { if (kind === 'dash') engine.reset(); else engine.destroy(); } catch (e) { /* already gone */ } }
    engine = null; kind = '';
    try { video.removeAttribute('src'); video.load(); } catch (e) { /* ignore */ }
    trim(audioSel, 0); trim(qualSel, 1); qualSel.disabled = false; qualSel.value = '-1';
    audioSel.onchange = qualSel.onchange = null;
  }

  function fail(reason) {
    tried[kind] = true;
    var next = choose(protoSel.value);
    if (next) { console.warn('[mzstream] ' + kind + ' failed (' + reason + '), trying ' + next); start(next); return; }
    destroy();
    showError('Yeh stream is device par nahi chal paayi (' + reason + '). Doosra server try karein.');
    post({ type: 'mzstream:fatal', reason: String(reason) });
  }

  function play() {
    var p;
    try { p = video.play(); } catch (e) { return; }
    if (p && p.catch) p.catch(function (err) {
      // Autoplay with sound blocked: start muted, the viewer can unmute from the controls.
      if (err && err.name === 'NotAllowedError' && !video.muted) { video.muted = true; play(); }
    });
  }

  function seekTo(t) {
    if (!(t > 0)) return;
    if (video.readyState >= 1 && kind) {
      if (kind === 'dash' && engine) { try { engine.seek(t); } catch (e) { video.currentTime = t; } } else video.currentTime = t;
      pendingSeek = 0;
    } else pendingSeek = t;
  }
  video.addEventListener('loadedmetadata', function () { if (pendingSeek) seekTo(pendingSeek); });

  function fillAudio(tracks, currentId) {
    trim(audioSel, 0);
    tracks.forEach(function (t) { opt(audioSel, t.id, t.label); });
    audioSel.value = String(currentId);
    audioSel.disabled = tracks.length < 2;
  }
  // Best track for the wanted language: more channels (Dolby) first. Only playable tracks are passed in.
  function bestTrack(tracks) {
    var want = wantedLang(), best = null;
    tracks.forEach(function (t) {
      if (!langMatches(t.lang, t.name, want)) return;
      if (!best || (t.score || 0) > (best.score || 0)) best = t;
    });
    return best;
  }
  function setInfo(parts) { $('info').textContent = parts.filter(Boolean).join(' · '); }

  // ---------- HLS (hls.js) ----------
  function startHls() {
    // With HEVC available, start on the 4K HEVC (HDR) ladder rather than the H.264 SDR fallback.
    // hls.js keeps ABR inside the chosen ladder; without HEVC those levels are dropped at parse.
    var hevc = mse('video/mp4; codecs="hvc1.2.4.L150.90"');
    var hls = engine = new window.Hls({ enableWorker: true, startLevel: -1, maxBufferLength: 30, backBufferLength: 30,
      capLevelOnFPSDrop: true, videoPreference: hevc ? { preferHDR: true } : undefined });
    var mediaRetries = 0, netRetries = 0;
    hls.on(window.Hls.Events.MANIFEST_PARSED, function () {
      // Same picture can be listed once per audio group (AAC and Dolby): one menu entry per picture.
      var seen = {}, items = [];
      hls.levels.forEach(function (l, i) {
        var key = l.height + '|' + codecName(l.videoCodec);
        if (seen[key]) return;
        seen[key] = true;
        items.push({ i: i, h: l.height, b: l.bitrate, label: l.height + 'p ' + [rangeName(l.videoRange, l.videoCodec), codecName(l.videoCodec)].filter(Boolean).join(' ') + ' · ' + mbps(l.bitrate) });
      });
      items.sort(function (a, b) { return b.h - a.h || b.b - a.b; }).forEach(function (x) { opt(qualSel, x.i, x.label); });
      if (!lazy || started) play();
    });
    function tracks() {
      return hls.audioTracks.map(function (t) {
        var ch = String(t.channels || (t.attrs && t.attrs.CHANNELS) || '2');
        return { id: t.id, lang: t.lang, name: t.name, label: audioLabel(t.lang, t.name, t.audioCodec, ch), score: parseInt(ch, 10) || 2 };
      });
    }
    hls.on(window.Hls.Events.AUDIO_TRACKS_UPDATED, function () {
      var list = tracks(), best = bestTrack(list);
      if (best && hls.audioTrack !== best.id) hls.audioTrack = best.id;
      fillAudio(list, hls.audioTrack);
    });
    hls.on(window.Hls.Events.AUDIO_TRACK_SWITCHED, function (e, d) { audioSel.value = String(d.id); });
    hls.on(window.Hls.Events.LEVEL_SWITCHED, function (e, d) {
      var l = hls.levels[d.level], a = hls.audioTracks[hls.audioTrack];
      if (l) setInfo(['HLS', l.width + '×' + l.height, rangeName(l.videoRange, l.videoCodec), codecName(l.videoCodec), mbps(l.bitrate), a ? audioLabel(a.lang, a.name, a.audioCodec, a.channels) : '']);
    });
    hls.on(window.Hls.Events.ERROR, function (e, d) {
      if (!d.fatal) return;
      if (d.type === window.Hls.ErrorTypes.NETWORK_ERROR && netRetries++ < 3 && d.details !== 'manifestLoadError') return hls.startLoad();
      if (d.type === window.Hls.ErrorTypes.MEDIA_ERROR && mediaRetries++ < 2) return hls.recoverMediaError();
      fail(d.details || 'hls error');
    });
    audioSel.onchange = function () {
      hls.audioTrack = Number(audioSel.value);
      var t = hls.audioTracks[hls.audioTrack];
      if (t && t.lang) store('mzs.audio', norm(t.lang));
    };
    qualSel.onchange = function () {
      var v = Number(qualSel.value);
      if (v < 0) { hls.currentLevel = -1; return; }
      // Stay in the current audio group (AAC vs Dolby) when the same picture exists there.
      var cur = hls.levels[hls.currentLevel] || hls.levels[v], want = hls.levels[v], pick = v;
      hls.levels.forEach(function (l, i) {
        if (l.height === want.height && codecName(l.videoCodec) === codecName(want.videoCodec) && cur && l.attrs && cur.attrs && l.attrs.AUDIO === cur.attrs.AUDIO) pick = i;
      });
      hls.currentLevel = pick;
    };
    hls.loadSource(title.hls);
    hls.attachMedia(video);
  }

  // ---------- HLS (native: Safari / iOS / Apple TV) ----------
  function startNative() {
    video.src = title.hls;
    qualSel.disabled = true;
    qualSel.title = 'Safari quality khud manage karta hai';
    var onMeta = function () {
      video.removeEventListener('loadedmetadata', onMeta);
      var at = video.audioTracks;
      if (at && at.length) {
        var list = [];
        for (var i = 0; i < at.length; i++) list.push({ id: i, lang: at[i].language, name: at[i].label, label: audioLabel(at[i].language, at[i].label), score: 0 });
        var best = bestTrack(list), chosen = best ? best.id : 0;
        if (best) for (var j = 0; j < at.length; j++) at[j].enabled = (j === chosen);
        fillAudio(list, chosen);
        audioSel.onchange = function () {
          var n = Number(audioSel.value);
          for (var k = 0; k < at.length; k++) at[k].enabled = (k === n);
          if (at[n] && at[n].language) store('mzs.audio', norm(at[n].language));
        };
      }
      setInfo(['HLS (native)', video.videoWidth ? video.videoWidth + '×' + video.videoHeight : '']);
    };
    video.addEventListener('loadedmetadata', onMeta);
    var onErr = function () { video.removeEventListener('error', onErr); if (kind === 'native') fail('native error ' + (video.error && video.error.code)); };
    video.addEventListener('error', onErr);
    if (!lazy || started) play();
  }

  // ---------- DASH (dash.js) ----------
  function startDash() {
    var d = window.dashjs, p = engine = d.MediaPlayer().create(), E = d.MediaPlayer.events;
    var want = wantedLang(), three = LANGS[want] ? LANGS[want][0] : want;
    p.updateSettings({ streaming: { abr: { autoSwitchBitrate: { video: true } }, buffer: { fastSwitchEnabled: true } } });
    function tracks() {
      return p.getTracksFor('audio').map(function (t, i) {
        var nm = t.labels && t.labels.length ? t.labels[0].text : '';
        var ch = t.audioChannelConfiguration && t.audioChannelConfiguration[0] ? t.audioChannelConfiguration[0].value : '';
        var many = isDolby(t.codec) || Number(ch) > 2 || /^F801|^A000/i.test(ch);
        return { id: i, t: t, lang: t.lang, name: nm, label: audioLabel(t.lang, nm, t.codec, many ? 6 : 2), score: many ? 6 : 2 };
      });
    }
    p.on(E.STREAM_INITIALIZED, function () {
      p.getRepresentationsByType('video').slice().sort(function (a, b) { return b.height - a.height || b.bandwidth - a.bandwidth; })
        .forEach(function (r) { opt(qualSel, r.id, r.height + 'p ' + [rangeName('', r.codecs), codecName(r.codecs)].filter(Boolean).join(' ') + ' · ' + mbps(r.bandwidth)); });
      var list = tracks(), best = bestTrack(list), cur = p.getCurrentTrackFor('audio');
      if (best && best.t !== cur) p.setCurrentTrack(best.t);
      var curIdx = 0;
      list.forEach(function (x) { if (x.t === (best ? best.t : cur)) curIdx = x.id; });
      fillAudio(list, curIdx);
      if (!lazy || started) play();
    });
    p.on(E.QUALITY_CHANGE_RENDERED, function (e) {
      if (e.mediaType !== 'video') return;
      var r = e.newRepresentation || p.getCurrentRepresentationForType('video');
      var a = p.getCurrentTrackFor('audio');
      if (r) setInfo(['DASH', r.width + '×' + r.height, rangeName('', r.codecs), codecName(r.codecs), mbps(r.bandwidth), a ? audioLabel(a.lang, a.labels && a.labels[0] && a.labels[0].text, a.codec) : '']);
    });
    p.on(E.ERROR, function (e) { fail('dash ' + (e && e.error && (e.error.code || e.error.message) || 'error')); });
    p.on(E.PLAYBACK_ERROR, function () { fail('dash playback error'); });
    audioSel.onchange = function () {
      var x = tracks()[Number(audioSel.value)];
      if (x) { p.setCurrentTrack(x.t); if (x.lang) store('mzs.audio', norm(x.lang)); }
    };
    qualSel.onchange = function () {
      var v = qualSel.value;
      if (v === '-1') { p.updateSettings({ streaming: { abr: { autoSwitchBitrate: { video: true } } } }); return; }
      p.updateSettings({ streaming: { abr: { autoSwitchBitrate: { video: false } } } });
      p.setRepresentationForTypeById('video', v, true);
    };
    p.initialize(video, title.dash, false);
    // Only valid after initialize(); still ahead of the manifest, so playback starts in this language.
    p.setInitialMediaSettingsFor('audio', { lang: new RegExp('^(' + want + '|' + three + ')(-|$)', 'i') });
  }

  function start(which) {
    destroy(); hideError();
    kind = which || choose(protoSel.value);
    if (!kind) { showError('Is browser par HLS/DASH playback supported nahi hai.'); post({ type: 'mzstream:fatal', reason: 'unsupported' }); return; }
    var lib = kind === 'hls' ? 'vendor/hls.min.js' : kind === 'dash' ? 'vendor/dash.all.min.js' : null;
    var my = kind;
    var go = function () {
      if (kind !== my) return;
      try { if (kind === 'hls') startHls(); else if (kind === 'dash') startDash(); else startNative(); } catch (e) { fail(e.message || 'init'); }
    };
    if (!lib) return go();
    loadScript(lib, function (err) {
      if (kind !== my) return;
      if (err || (kind === 'hls' && !(window.Hls && window.Hls.isSupported())) || (kind === 'dash' && !window.dashjs)) return fail(err ? err.message : 'not supported');
      go();
    });
  }

  protoSel.onchange = function () { tried = {}; store('mzs.proto', protoSel.value); start(); };

  // ---------- Progress, resume, controls ----------
  var lastPost = 0;
  video.addEventListener('timeupdate', function () {
    var now = Date.now();
    if (now - lastPost < 5000 || !(video.currentTime > 0)) return;
    lastPost = now;
    var cur = Math.floor(video.currentTime), dur = isFinite(video.duration) ? Math.floor(video.duration) : 0;
    post({ type: 'mzstream:progress', currentTime: cur, duration: dur });
    // Same shape the site's Continue Watching rail already reads (PLAYER_EVENT).
    if (dur > 0) post({ type: 'PLAYER_EVENT', data: { event: 'timeupdate', currentTime: cur, duration: dur } });
    if (!embed && title) store('mzs.pos.' + title.id, String(cur));
  });
  video.addEventListener('ended', function () { if (!embed && title) store('mzs.pos.' + title.id, null); });

  function toggleFs() {
    var fsEl = document.fullscreenElement || document.webkitFullscreenElement;
    if (fsEl) { (document.exitFullscreen || document.webkitExitFullscreen).call(document); return; }
    var req = stage.requestFullscreen || stage.webkitRequestFullscreen;
    if (req) req.call(stage);
    else if (video.webkitEnterFullscreen) video.webkitEnterFullscreen(); // iPhone
  }
  $('fsBtn').onclick = toggleFs;
  video.addEventListener('dblclick', toggleFs);
  document.addEventListener('keydown', function (e) {
    var tag = (e.target && e.target.tagName) || '';
    if (/INPUT|SELECT|TEXTAREA|BUTTON/.test(tag)) return;
    if (e.key === ' ' || e.key === 'k') { e.preventDefault(); if (video.paused) play(); else video.pause(); }
    else if (e.key === 'ArrowRight') video.currentTime += 10;
    else if (e.key === 'ArrowLeft') video.currentTime = Math.max(0, video.currentTime - 10);
    else if (e.key === 'f') toggleFs();
    else if (e.key === 'm') video.muted = !video.muted;
  });

  // Toolbar hides while the video plays and nobody touches it.
  var idleTimer = 0;
  function wake() {
    stage.classList.remove('idle');
    clearTimeout(idleTimer);
    idleTimer = setTimeout(function () { if (!video.paused) stage.classList.add('idle'); }, 3000);
  }
  ['mousemove', 'touchstart', 'keydown', 'focusin'].forEach(function (ev) { stage.addEventListener(ev, wake, { passive: true }); });
  video.addEventListener('pause', wake);
  video.addEventListener('play', wake);

  function begin() {
    if (started) return;
    started = true;
    start();
  }

  function onTitle(status, t) {
    if (status !== 200 || !t || (!t.hls && !t.dash)) {
      $('title').textContent = 'Not in library';
      showError(embed ? 'Yeh title MovieZone 4K library mein nahi hai. Neeche doosra server chunein.' : 'Title nahi mila.');
      post({ type: 'mzstream:unavailable' });
      return;
    }
    title = t;
    $('title').textContent = t.title + (t.year ? ' (' + t.year + ')' : '');
    document.title = t.title + ' · MovieZone 4K';
    var saved = load('mzs.proto');
    if (params.proto) protoSel.value = params.proto; else if (saved) protoSel.value = saved;
    if (!embed) { var pos = Number(load('mzs.pos.' + t.id) || 0); if (pos > 5) pendingSeek = pos; }
    post({ type: 'mzstream:ready' });
    if (lazy) {
      // Warm-up frame: wait for an explicit Play instead of downloading 4K segments in the background.
      video.addEventListener('play', function onPlay() { video.removeEventListener('play', onPlay); if (!started) { video.pause(); begin(); } });
      setInfo(['Ready']);
      return;
    }
    begin();
  }

  capabilities();
  wake();
  if (seg[0] === 'watch' && seg[1]) getJSON('api/titles/' + encodeURIComponent(seg[1]), onTitle);
  else if (embed && seg[1] === 'movie' && /^\d+$/.test(seg[2] || '')) getJSON('api/lookup?type=movie&tmdb=' + seg[2], onTitle);
  else if (embed && seg[1] === 'tv' && /^\d+$/.test(seg[2] || '')) {
    getJSON('api/lookup?type=tv&tmdb=' + seg[2] + '&s=' + (parseInt(seg[3], 10) || 1) + '&e=' + (parseInt(seg[4], 10) || 1), onTitle);
  } else onTitle(404, null);
})();
