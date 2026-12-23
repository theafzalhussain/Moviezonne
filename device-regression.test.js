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
  const ctx = { localStorage: storage, isWatchlistMode: false, showToast(msg) { ctx.message = msg; } };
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
  const restored = list(storage);
  assert.equal(restored.items.length, 2);
  restored.toggle({ id: 5, title: 'Orbit' }, 'movie');
  assert.equal(restored.items.length, 1);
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
