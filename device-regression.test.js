'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const vm = require('node:vm');
const source = require('./scripts/app-source.cjs').readAppSource();

function section(start, end) {
  const at = source.indexOf(start);
  const to = source.indexOf(end, at + start.length);
  assert.ok(at >= 0 && to > at, start);
  return source.slice(at, to);
}

function list(storage) {
  const bookmark = { dataset: { save: '5', type: 'movie' }, setAttribute(_, state) { this.saved = state; } };
  const ctx = { bookmark, document: { querySelectorAll: () => [bookmark] }, localStorage: storage, isWatchlistMode: false, showToast(msg) { ctx.message = msg; } };
  vm.runInNewContext(section('let pendingWatchlistCard', 'let isFullViewMovies') +
    '\nthis.items = watchlist; this.toggle = toggleWatchlistItem;', ctx);
  return ctx;
}

test('blocked storage, malformed JSON and old rows do not break startup', () => {
  for (const raw of ['{', 'null', '{}', '[7,{},null]']) {
    assert.equal(list({ getItem: () => raw }).items.length, 0);
  }
  const blocked = list({
    getItem() { throw new Error('disabled'); },
    setItem() { throw new Error('disabled'); }
  });
  blocked.toggle({ id: 1, title: 'Orbit' }, 'movie');
  assert.equal(blocked.items.length, 1);
  assert.match(blocked.message, /tab only/);
});

test('saved titles are compact, reloadable, and distinguished by media type', () => {
  let raw = '[]';
  const storage = { getItem: () => raw, setItem: (_, value) => { raw = value; } };
  const ctx = list(storage);
  ctx.toggle({ id: 5, title: 'Orbit', credits: { cast: ['x'.repeat(10000)] } }, 'movie');
  ctx.toggle({ id: 5, name: 'Stars' }, 'tv');
  assert.ok(raw.length < 1024);
  assert.equal(ctx.bookmark.saved, 'true');
  const restored = list(storage);
  assert.equal(restored.items.length, 2);
  restored.toggle({ id: 5, title: 'Orbit' }, 'movie');
  assert.equal(restored.items.length, 1);
  assert.equal(restored.bookmark.saved, 'false');
  assert.equal(restored.items[0].name, 'Stars');
});

test('background traffic leaves capacity for clicks without exceeding the total rate', () => {
  const ctx = { Date: { now: () => 5000 } };
  vm.runInNewContext(section('const MZ_RATE_LIMIT =', 'let _mzActiveFetches') +
    '\nthis.stamps = _mzRateStamps; this.delay = _mzRateDelayMs;', ctx);
  ctx.stamps.push(...Array(26).fill(5000));
  assert.ok(ctx.delay(true) > 0);
  assert.equal(ctx.delay(), 0);
  ctx.stamps.push(...Array(4).fill(5000));
  assert.ok(ctx.delay() > 0);
  ctx.Date.now = () => 15001;
  assert.equal(ctx.delay(true), 0);
});

test('a timed-out idle callback makes progress without draining the queue', () => {
  const queued = [];
  const ctx = { requestIdleCallback: fn => queued.push(fn) };
  ctx.window = ctx;
  vm.runInNewContext(section('function scheduleIdleWork(', 'let isWatchlistMode'), ctx);
  let done = 0;
  ctx.scheduleIdleWork([() => done++, () => done++]);
  queued.shift()({ didTimeout: true, timeRemaining: () => 0 });
  assert.equal(done, 1);
  queued.shift()({ didTimeout: false, timeRemaining: () => 10 });
  assert.equal(done, 2);
});

test('the client stays on its own origin and Vercel includes the browser assets', () => {
  const ctx = {};
  vm.runInNewContext(section('const LIVE_BACKEND_URL', 'const IMG =') + '\nthis.base = BASE;', ctx);
  assert.equal(ctx.base, '/api/tmdb');
  const config = require('./vercel.json');
  const shipped = new Set();
  for (const { src } of config.builds) {
    const match = src.match(/^\{([^}]+)\}(\.\w+)$/);
    if (match) match[1].split(',').forEach(name => shipped.add(name + match[2]));
    else shipped.add(src);
  }
  const html = fs.readFileSync('index.html', 'utf8');
  const scripts = Array.from(html.matchAll(/<script src="\/([^"?]+)/g), m => m[1]);
  for (const name of [...scripts, ...Object.keys(require('./asset-versions.json')), 'search-vocab.json']) {
    if (!name.endsWith('.css')) assert.ok(shipped.has(name), name);
  }
  for (const route of ['/collection', '/collection/(.*)']) {
    assert.ok(config.rewrites.some(r => r.source === route && r.destination === '/server.js'));
  }
});

test('player UI signals, playback progress and terminal errors are distinct', () => {
  const frame = { isConnected: true, contentWindow: {} };
  const signal = { origin: 'https://player.test', prefix: 'vidrift:' };
  let listener, timer, loads = 0, failures = 0;
  const ctx = {
    window: { addEventListener(_, fn) { listener = fn; } },
    document: { getElementById() { return frame; } },
    setTimeout(fn) { timer = fn; return 1; },
    clearTimeout() { timer = null; },
    recordPlayerLoad() { loads++; }
  };
  vm.runInNewContext(section('const MZ_SIGNAL_GRACE_MS', 'const MZ_FRAME_REFERRER'), ctx);
  const start = () => {
    ctx.armSignalWatch({ name: 'Sample', signal }, frame, () => { failures++; });
    ctx.startSignalGrace(frame);
  };
  const send = (type, extra = {}, sender = frame.contentWindow) =>
    listener({ source: sender, origin: signal.origin, data: { type: signal.prefix + type, ...extra } });
  start();
  send('error', { fatal: true }, {});
  assert.equal(failures, 0);
  assert.equal(typeof timer, 'function');
  send('providers');
  assert.equal(timer, null);
  send('error', { fatal: false, status: 404 });
  assert.equal(loads, 0);
  assert.equal(failures, 0);
  send('error', { fatal: true, status: 502 });
  send('error', { fatal: true, status: 502 });
  assert.equal(failures, 1);
  start();
  send('progress', { currentTime: 1 });
  send('progress', { currentTime: 2 });
  assert.equal(loads, 1);
  start();
  frame.isConnected = false;
  timer();
  assert.equal(failures, 1);
  frame.isConnected = true;
  start();
  timer();
  assert.equal(failures, 2);
});

test('automatic retries stop at exhaustion and never reset the tried set', () => {
  const tried = new Set(['First', 'Second']);
  const ctx = {
    currentModalMovie: {}, candidateSourceIdxs: () => [0, 1], rankSourceIdxs: arr => arr,
    playerSources: [{ name: 'First' }, { name: 'Second' }], _mzTriedSources: tried,
    document: { getElementById: () => null }, showToast: text => { ctx.notice = text; },
    loadPlayer() { assert.fail('retried a failed source'); }
  };
  vm.runInNewContext(section('function autoRetryNextServer(', 'let _tryAllRunning'), ctx);
  ctx.autoRetryNextServer(1, 1, 'en', 'auto', 'movie');
  assert.match(ctx.notice, /servers tried/);
  assert.equal(tried.size, 2);
});
