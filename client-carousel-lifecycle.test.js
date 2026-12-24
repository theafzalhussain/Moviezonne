'use strict';
// Deterministic scheduler/DOM fixture: reproduce two carousel builds before
// the first idle drain. No browser launch or network access.
const fs = require('fs');
const vm = require('vm');
const assert = require('assert/strict');
const acorn = require('acorn');
const src = (process.env.MZ_CLIENT_SOURCE ? fs.readFileSync(process.env.MZ_CLIENT_SOURCE, 'utf8') : require('./scripts/app-source.cjs').readAppSource());
const node = acorn.parse(src, {ecmaVersion: 'latest'}).body.find(n => n.type === 'FunctionDeclaration' && n.id.name === 'buildCarousel');
assert(node, 'buildCarousel declaration exists');
function setup(nativeIdle = true) {
  const idle = [], timers = [], calls = {warm: [], quality: [], batch: []}, images = [];
  class Element {
    constructor(tag) { this.tag = tag; this.children = []; this.dataset = {}; this.classList = {contains: () => false}; this._html = ''; }
    set innerHTML(s) { this._html = s; this.children = []; }
    get innerHTML() { return this._html; }
    appendChild(el) { if (el.tag === 'fragment') this.children.push(...el.children); else this.children.push(el); return el; }
    contains(node) { return this.children.includes(node); }
    querySelectorAll() { return []; }
    querySelector(selector) {
      if (selector === '.hero-save') return new Element('button');
      if (selector !== '.slide-bg-img') return null;
      const listeners = {};
      const img = {complete: false, addEventListener: (event, fn) => {listeners[event] = fn;}, fire: event => {if (listeners[event]) listeners[event]();}};
      images.push(img); return img;
    }
    setAttribute(key,value) { this[key] = value; } addEventListener() {}
  }
  const els = Object.fromEntries(['carouselTrack', 'carouselDots', 'carouselThumbs', 'heroQueue'].map(k => [k, new Element('div')]));
  const ctx = {
    console, Date, Set, Map, carouselBuildRunId: 0, carouselMovies: [], currentSlide: 0,
    document: {getElementById: id => els[id], createElement: tag => new Element(tag), createDocumentFragment: () => new Element('fragment')},
    window: {}, requestIdleCallback: fn => idle.push(fn), setTimeout: fn => timers.push(fn),
    GENRE_MAP: {}, CAROUSEL_BACKDROP_OVERRIDES: {},
    getHeroBackdrop: p => 'hero' + p, getResponsiveBackdrop: p => 'next' + p,
    slideBackdropMarkup: () => '<img class="slide-bg-img">', heroPosterUrl: p => p,
    localStorage: {setItem() {}}, titleQualityState: () => ({cls: '', qual: 'HD'}),
    escapeHTML: String, mzLangName: s => s || 'English',
    goToSlide() {}, resetAutoSlide() {}, startAutoSlide() {},
    ensureSlideBg: i => calls.warm.push(i), refreshSlideQuality: i => calls.quality.push(i),
    watchlistIndex: () => -1, isDataSaver: () => false, mediaTypeOf: () => 'movie',
    tmdbBatch: plan => calls.batch.push(plan), CAROUSEL_AUTOPLAY_MS: 6000, MZ_BATCH_MIN_REQUESTS: 2
  };
  if (nativeIdle) ctx.window.requestIdleCallback = ctx.requestIdleCallback;
  vm.createContext(ctx); vm.runInContext(src.slice(node.start, node.end), ctx);
  const deck = base => Array.from({length: 10}, (_, i) => ({id: base + i, title: 'Title ' + (base + i), backdrop_path: '/backdrop.jpg', poster_path: '/poster.jpg'}));
  const drain = queue => {let max = 100; while (queue.length) {assert(max-- > 0, 'scheduler must terminate'); queue.shift()();}};
  return {ctx, els, idle, timers, calls, images, deck, drain};
}
let pass = 0, fail = 0;
function test(label, fn) {
  try {fn(); pass++; console.log('PASS ' + label);}
  catch (e) {fail++; console.error('FAIL ' + label + ': ' + e.message);}
}
for (const nativeIdle of [true, false]) test('rebuild discards old deferred slides; nativeIdle=' + nativeIdle, () => {
  const {ctx, els, idle, timers, deck, drain} = setup(nativeIdle);
  ctx.carouselMovies = deck(100); ctx.buildCarousel();
  ctx.carouselMovies = deck(200); ctx.buildCarousel();
  assert.equal(els.carouselTrack.children.length, 2);
  drain(nativeIdle ? idle : timers);
  assert.equal(els.carouselTrack.children.length, 10, 'old idle chunks must not append eight extra slides');
  assert.equal(els.carouselDots.children.length, 10);
  assert.equal(els.carouselThumbs.children.length, 10);
  assert(els.carouselTrack.children.every(el => !el.innerHTML.includes('Title 10')), 'only current deck remains');
});
test('hidden thumbnails follow rotation, idle batches and deck replacement', () => {
  const {ctx, els, idle, deck, drain} = setup();
  const listeners = new Set();
  const media = {
    matches: true,
    addEventListener(_, fn) { listeners.add(fn); },
    removeEventListener(_, fn) { listeners.delete(fn); }
  };
  ctx.window.matchMedia = () => media;
  const rotate = hidden => { media.matches = hidden; listeners.forEach(fn => fn()); };
  ctx.carouselMovies = deck(100); ctx.buildCarousel();
  assert.equal(els.carouselThumbs.children.length, 0);
  rotate(false);
  assert.equal(els.carouselThumbs.children.length, 2);
  drain(idle);
  assert.equal(els.carouselThumbs.children.length, 10);
  rotate(true);
  assert.equal(els.carouselThumbs.children.length, 0);
  ctx.carouselMovies = deck(200); ctx.buildCarousel(); drain(idle);
  assert.equal(listeners.size, 1);
  assert.equal(els.carouselThumbs.children.length, 0);
  assert.equal(els.carouselDots.children.length, 10);
  ctx.currentSlide = 3;
  rotate(false);
  assert.equal(els.carouselThumbs.children.length, 10);
  const buttons = els.carouselThumbs.children;
  assert.equal(buttons[3]['aria-label'], 'Title 203');
  assert.equal(buttons[3]['aria-current'], 'true');
  ctx.currentSlide = 9;
  ctx.buildCarousel.syncQueue();
  assert.equal(buttons[3]['aria-current'], 'false');
  assert.equal(buttons[9]['aria-current'], 'true');
  assert.equal(buttons.filter(button => button['aria-current'] === 'true').length,1);
});
test('scrolling the full lineup loads only visible posters after first artwork', () => {
  const {ctx, els, idle, deck, drain, images} = setup();
  const requested = [];
  const observed = new Set();
  let intersect;
  ctx.IntersectionObserver = class {
    constructor(callback, opts) { intersect = callback; assert.equal(opts.root, els.carouselThumbs); }
    observe(node) { observed.add(node); }
    unobserve(node) { observed.delete(node); }
    disconnect() { observed.clear(); }
  };
  const create = ctx.document.createElement;
  ctx.document.createElement = tag => {
    const el = create(tag);
    if (tag === 'img') Object.defineProperty(el,'src',{set: url => requested.push(url)});
    return el;
  };
  ctx.carouselMovies = deck(400).map((m,i) => ({...m,poster_path:'/'+i+'.jpg'}));
  ctx.buildCarousel(); drain(idle);
  assert.equal(observed.size, 0);
  images[0].fire('load');
  const buttons = els.carouselThumbs.children;
  assert.equal(observed.size, 10);
  assert.equal(requested.length, 0);
  intersect(buttons.map((target,i) => ({target, isIntersecting: i < 3})));
  assert.equal(requested.length, 3);
  ctx.currentSlide = 1;
  ctx.buildCarousel.syncQueue();
  assert.equal(buttons[0]['aria-label'], 'Title 400');
  assert.equal(buttons[1]['aria-current'],'true');
  intersect(buttons.slice(1,4).map(target => ({target, isIntersecting:true})));
  assert.equal(requested.length, 4);
  assert.equal(observed.size, 6);
  const stale = intersect;
  ctx.carouselMovies = deck(500); ctx.buildCarousel(); drain(idle);
  assert.equal(observed.size, 0);
  stale([{target:buttons[6], isIntersecting:true}]);
  assert.equal(requested.length, 4, 'obsolete posters never start downloads');
});
test('data saver keeps text and navigation without preview images or backdrop preloads', () => {
  const {ctx, els, idle, deck, drain, images, calls} = setup();
  ctx.isDataSaver = () => true;
  ctx.carouselMovies = deck(300); ctx.buildCarousel();
  images[0].fire('load'); drain(idle);
  assert.equal(els.carouselThumbs.children.length, 0);
  assert.equal(els.heroQueue.hidden, true);
  assert.equal(els.carouselDots.children.length, 10);
  assert.deepEqual(calls.warm, []);
});
test('a single title hides the queue and never advertises itself', () => {
  const {ctx, els, deck} = setup();
  ctx.carouselMovies = deck(100).slice(0,1); ctx.buildCarousel();
  assert.equal(els.heroQueue.hidden, true);
  assert.equal(els.carouselThumbs.children.length, 0);
});
test('detached hero load cannot warm the replacement deck', () => {
  const {ctx, idle, images, calls, deck, drain} = setup();
  ctx.carouselMovies = deck(100); ctx.buildCarousel(); const oldHero = images[0];
  ctx.carouselMovies = deck(200); ctx.buildCarousel();
  oldHero.fire('load'); drain(idle);
  assert.equal(calls.warm.length, 0);
  images[1].fire('load'); drain(idle);
  assert.deepEqual(calls.warm, [1], 'current hero still warms its next slide');
});
test('superseded idle quality work does not duplicate requests', () => {
  const {ctx, idle, timers, calls, deck, drain} = setup();
  ctx.carouselMovies = deck(100); ctx.buildCarousel();
  ctx.carouselMovies = deck(200); ctx.buildCarousel();
  drain(idle); drain(timers);
  assert.equal(calls.quality.length, 1, 'one current-deck quality refresh');
  assert.equal(calls.batch.length, 1, 'one current-deck release-date batch');
  assert(calls.batch[0].every(row => row[0].startsWith('/movie/2')));
});
test('already scheduled old quality timer is cancelled logically on rebuild', () => {
  const {ctx, idle, timers, calls, deck, drain} = setup();
  ctx.carouselMovies = deck(100); ctx.buildCarousel(); drain(idle);
  assert.equal(timers.length, 1);
  ctx.carouselMovies = deck(200); ctx.buildCarousel(); drain(idle); drain(timers);
  assert.equal(calls.batch.length, 1, 'old timer must not send another request');
});
console.log('client-carousel-lifecycle: ' + pass + ' passed, ' + fail + ' failed');
process.exitCode = fail ? 1 : 0;
