'use strict';
// Offline behavioral regressions. Runs actual declarations from the client,
// not copies of their logic; no browser, TMDB requests or production traffic.
const fs = require('fs');
const vm = require('vm');
const assert = require('assert/strict');
const acorn = require('acorn'); // pinned transitively by the existing terser build
const source = (process.env.MZ_CLIENT_SOURCE ? fs.readFileSync(process.env.MZ_CLIENT_SOURCE, 'utf8') : require('./scripts/app-source.cjs').readAppSource());
const functions = new Map(acorn.parse(source, { ecmaVersion: 'latest' }).body
  .filter(n => n.type === 'FunctionDeclaration').map(n => [n.id.name, source.slice(n.start, n.end)]));
function load(names, ctx) {
  vm.createContext(ctx);
  vm.runInContext(names.filter(n => functions.has(n)).map(n => functions.get(n)).join('\n'), ctx);
  return ctx;
}
const noop = () => {};
const typeOf = m => m.media_type || (m.name && !m.title ? 'tv' : 'movie');
function pending() { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; }
function setupFeed() {
  const batch = pending(), grid = {innerHTML: ''}, calls = {ranked: 0, cartoon: [], anime: [], ott: []};
  const ctx = {
    console, Date, Set, Map, navigator: {onLine: true},
    document: {getElementById: id => id === 'movieGrid' ? grid : null},
    mzFeedPagerCategory: 'all', mzFeedPage: 1, mzFeedPoolExhausted: false,
    isLoadingMore: false, renderMoviesRunId: 0, _mzFeedLoadGeneration: 0, _mzFeedChainBudget: 0,
    currentMoviePage: 1, currentOttMode: 'all', currentCartoonMode: 'all', currentAnimeMode: 'all',
    OTT: {netflix: {}}, _mzFetchFailureCount: 0, allMovies: [],
    _mzPoolKey: cat => cat + ':' + (cat === 'kids' ? ctx.currentCartoonMode : cat === 'anime' ? ctx.currentAnimeMode : ctx.currentOttMode),
    _mzReadPool: () => null, _mzCatPlan: () => [['/fixture']], tmdbBatch: () => batch.promise,
    mediaTypeOf: typeOf, rankByFreshness: rows => { calls.ranked += rows.length; },
    diversifyByLanguageWithinPriority: rows => rows, interleaveFeedByType: rows => rows,
    isNonDramaTvRow: row => (row.genre_ids || []).includes(10767),
    fetchCartoonMovies: async (mode, page) => { calls.cartoon.push([mode, page]); return []; },
    fetchAnimeMovies: async (mode, page) => { calls.anime.push([mode, page]); return []; },
    fetchOttMovies: async (cat, mode, page) => { calls.ott.push([cat, mode, page]); return []; },
    ottRankLikeAllFeed: rows => rows,
    isFeedBlocked: () => false, isPreMillenniumMovie: () => false,
    FEED_LADDER: {}, FEED_SELF_RANKED: new Set(['all', 'kids', 'anime']), FEED_LEAD_LANGUAGE_BY_CATEGORY: {},
    rankCategoryFeed: rows => rows, _mzFeedRetryState: () => ({attempts: 0}),
    renderFeedEmpty: noop, renderFeedPager: noop, renderFeedError: noop,
    MZ_FEED_PAGED: true, isFullViewMovies: false, mzLowTier: false,
    renderCurrentFeedPage: () => 1, _mzSavePool: noop,
    setTimeout: noop, clearTimeout: noop
  };
  load(['mzInterleave', 'mzDedupeById', 'collectFeedMovies', 'loadMovies'], ctx);
  return {ctx, calls, batch};
}
let pass = 0, fail = 0;
async function test(label, fn) {
  try { await fn(); pass++; console.log('PASS ' + label); }
  catch (e) { fail++; console.error('FAIL ' + label + ': ' + e.message); }
}
(async () => {
  await test('superseded ALL gather performs zero ranking work on 320 unused rows', async () => {
    const {ctx, calls, batch} = setupFeed();
    const task = ctx.loadMovies('all');
    ctx.mzFeedPagerCategory = 'horror'; ctx._mzFeedLoadGeneration++;
    const responses = Array.from({length: 16}, (_, i) => ({status: 'fulfilled', value: {results:
      Array.from({length: 20}, (_, j) => ({id: i * 20 + j + 1, title: 'Fixture', popularity: 1}))}}));
    batch.resolve(responses); await task;
    assert.equal(calls.ranked, 0, 'obsolete rows must not enter ranking');
    assert.equal(ctx.allMovies.length, 0);
  });
  for (const category of ['kids', 'anime']) await test('superseded ' + category + ' starts no follow-up gather for the new mode', async () => {
    const {ctx, calls, batch} = setupFeed();
    const task = ctx.loadMovies(category);
    ctx[category === 'kids' ? 'currentCartoonMode' : 'currentAnimeMode'] = 'movies';
    ctx.currentMoviePage = 7; ctx._mzFeedLoadGeneration++;
    batch.resolve([{status: 'fulfilled', value: {results: []}}]); await task;
    assert.equal(calls[category === 'kids' ? 'cartoon' : 'anime'].length, 0);
  });
  await test('in-flight extension releases its gate when superseded', async () => {
    const {ctx, batch} = setupFeed();
    const task = ctx.loadMovies('all', true);
    assert.equal(ctx.isLoadingMore, true);
    ctx.mzFeedPagerCategory = 'tv'; ctx._mzFeedLoadGeneration++;
    batch.resolve([]); await task;
    assert.equal(ctx.isLoadingMore, false);
    assert.equal(ctx._mzFeedChainBudget, 0);
  });
  for (const category of ['trending', 'toprated']) await test(category + ' preserves movie and TV rows sharing numeric IDs', async () => {
    const {ctx} = setupFeed();
    const rows = [{results: [{id: 42, title: 'Film'}, {id: 42, title: 'Film duplicate'}]}, {results: []}, {results: []}, {results: []}];
    const tvIndex = category === 'trending' ? 2 : 3;
    rows[tvIndex].results = [{id: 42, name: 'Series'}];
    const got = ctx.mzDedupeById(rows, (item, idx) => { if (idx === tvIndex) item.media_type = 'tv'; });
    assert.deepEqual(Array.from(got, m => typeOf(m) + ':' + m.id), ['movie:42', 'tv:42']);
    assert.equal(got[0].title, 'Film', 'first occurrence still wins within the same type');
  });
  if (functions.has('collectFeedMovies')) {
    await test('category collectors receive immutable request mode/page snapshots', async () => {
      const {ctx, calls} = setupFeed();
      ctx.currentMoviePage = 99; ctx.currentCartoonMode = 'new'; ctx.currentAnimeMode = 'new'; ctx.currentOttMode = 'new';
      const modes = {cartoon: 'tv', anime: 'movies', ott: 'webseries'};
      await ctx.collectFeedMovies('kids', [], 3, modes);
      await ctx.collectFeedMovies('anime', [], 4, modes);
      await ctx.collectFeedMovies('netflix', null, 5, modes);
      assert.deepEqual(calls.cartoon, [['tv', 3]]);
      assert.deepEqual(calls.anime, [['movies', 4]]);
      assert.deepEqual(calls.ott, [['netflix', 'webseries', 5]]);
    });
    await test('ALL collector tags TV sources, keeps most-popular duplicates and ranking order', async () => {
      const {ctx, calls} = setupFeed();
      const rows = Array.from({length: 12}, () => ({results: []}));
      rows[0].results = [{id: 7, title: 'less popular', popularity: 1}, null, {id: 8, title: 'second', popularity: 2}];
      rows[1].results = [{id: 7, title: 'more popular', popularity: 9}];
      rows[11].results = [{id: 7, name: 'TV', popularity: 4}];
      const got = await ctx.collectFeedMovies('all', rows, 1, {});
      assert.deepEqual(Array.from(got, m => m.title || m.name), ['more popular', 'second', 'TV']);
      assert.equal(got[2].media_type, 'tv'); assert.equal(calls.ranked, 3);
    });
    await test('TV collector retains source order and excludes duplicate/non-drama rows', async () => {
      const {ctx} = setupFeed();
      const got = await ctx.collectFeedMovies('tv', [{results: [{id: 1}, {id: 2, genre_ids: [10767]}]}, {results: [{id: 1}, {id: 3}]}], 1, {});
      assert.deepEqual(Array.from(got, m => m.id), [1, 3]);
    });
    await test('round-robin genre collectors preserve source ordering and adult filtering', async () => {
      const {ctx} = setupFeed();
      const rows = [{results: [{id: 1}, {id: 2}]}, {results: [{id: 3}]}];
      for (const cat of ['horror', 'dubbed']) {
        assert.deepEqual(Array.from(await ctx.collectFeedMovies(cat, rows, 1, {}), m => m.id), [1, 3, 2]);
      }
      const adult = await ctx.collectFeedMovies('adult', [{results: [{id: 1, genre_ids: [28]}, {id: 2, genre_ids: [28], adult: true}]}, {results: [{id: 3, genre_ids: [18]}]}], 1, {});
      assert.deepEqual(Array.from(adult, m => typeOf(m) + ':' + m.id), ['tv:3', 'movie:2']);
    });
  }
  await test('a tap before the deferred bundle wins over the shell URL without loading an extra feed', async () => {
    const html = fs.readFileSync('index.html','utf8');
    const start = html.indexOf('window.filterCat =');
    assert(start > 0 && start < html.indexOf('onclick="filterCat('));
    const calls = [];
    const ctx = load(['init','_mzTabCat'], {
      window:{}, location:{pathname:'/movies/tollywood'},
      console:{error:(_,err)=>{throw err;}},
      document:{getElementById:()=>null, querySelectorAll:()=>['tollywood','bollywood','tv']
        .map(cat=>({getAttribute:()=>"filterCat('"+cat+"')"}))},
      loadCarousel:noop, loadMovies:cat=>calls.push(cat), filterCat:cat=>calls.push(cat),
      initTop10:noop, setupInfiniteScroll:noop, ensureTabPrefetch:noop
    });
    vm.runInContext(html.slice(start,html.indexOf('};',start)+2),ctx);
    let prevented = false;
    ctx.window.filterCat('tv');
    ctx.window.filterCat('bollywood',{preventDefault(){prevented=true;}});
    assert(prevented);
    await ctx.init();
    assert.deepEqual(calls,['bollywood']);
    assert.equal(ctx.window.__mzPendingCategory,undefined);
    await ctx.init();
    ctx.location.pathname='/series/web-series/';
    await ctx.init();
    ctx.location.pathname='/movies/unknown';
    await ctx.init();
    assert.deepEqual(calls,['bollywood','tollywood','tv','all']);
  });
  await test('homepage shares requests, keeps slot order and never re-requests a slow edge path on first paint', async () => {
    const posts = [], gets = [], release = pending(), cache = new Map();
    const ctx = load(['tmdbBatch','_mzTmdbProbe','_mzScreenBatch','_mzSendBatchOnce','_mzSendBatch'], {
      window:{}, navigator:{onLine:true}, _mzPageHiding:false, _mzFetchFailureCount:0,
      console:{debug:noop}, BASE:'', isLocalhost:false, tmdbCache:cache,
      _mzScreenPending:new Map(), _mzBatchInFlight:new Map(), _mzTmdbUrl:p=>p,
      setTimeout, clearTimeout, MZ_STALE_PAINT_AFTER_MS:1000,
      _mzQueueCacheWrite:noop, _mzTimeoutSignal:noop, MZ_BATCH_TIMEOUT_MS:10000,
      MZ_BATCH_MIN_REQUESTS:3, MZ_STALE_PAINT_MAX_MS:720000, _mzTmdbFreshMs:()=>100,
      localStorage:{ getItem:key => key==='mz_cache_/2'
        ? JSON.stringify({timestamp:Date.now()-2000,data:{id:'yesterday'}}) : null },
      tmdb(path) {
        if (!cache.has(path)) gets.push(path);
        return cache.get(path) || {id:'fallback'};
      },
      async fetch(url,opts) {
        const {paths, firstScreen} = JSON.parse(opts.body);
        posts.push(paths);
        await release.promise;
        return Response.json({results: paths.map(id => firstScreen && ['/2','/3'].includes(id)
          ? {status:'rejected', reason:'still loading at the edge'}
          : {status:'fulfilled', value:{id}})});
      }
    });
    const plan = Array.from({length:24}, (_,n)=>['/'+n]);
    const first = ctx.tmdbBatch(plan.slice(0,12),true);
    const second = ctx.tmdbBatch([...plan.slice(0,4),...plan.slice(12)],true);
    assert.deepEqual(posts.flat(),plan.flat());
    release.resolve();
    const [hero,feed] = await Promise.all([first,second]);
    assert.deepEqual(gets,[]);
    for (const rows of [hero,feed]) {
      assert.equal(rows[2].value.id,'yesterday');
      assert.equal(rows[3].value.results.length,0);
    }
    assert.equal(feed[4].value.id,'/12');
    assert.equal(hero[11].value.id,'/11');
    assert(!cache.has('/2') && !cache.has('/3'), 'fallback must not become a new fresh cache entry');
    assert.equal(ctx._mzScreenPending.size,0);
    await ctx.tmdbBatch(plan.slice(0,4));
    assert.deepEqual(gets,['/2','/3'], 'later explicit requests must still recover the missing paths');
  });
  for (const delay of [0, 50]) await test('grid can paint while the carousel is pending, grid delay ' + delay + 'ms', async () => {
    const hero = pending(), cache = new Map();
    const ctx = load(['_mzScreenBatch'], {
      _mzScreenPending:new Map(), tmdbCache:cache, setTimeout, clearTimeout,
      MZ_STALE_PAINT_AFTER_MS:15,
      async _mzSendBatchOnce(paths) {
        if (paths.includes('/0')) await hero.promise;
        else if (delay) await new Promise(resolve => setTimeout(resolve,delay));
        for (const url of paths) cache.set(url, {url});
      }
    });
    const urls = Array.from({length:16}, (_,n)=>'/'+n);
    const first = ctx._mzScreenBatch(urls.slice(0,4));
    const guard = setTimeout(()=>hero.resolve(),1000);
    try {
      const missing = await ctx._mzScreenBatch(urls);
      assert.deepEqual([...missing],urls.slice(0,4));
      assert.equal(cache.size,12);
    } finally {
      clearTimeout(guard);
      hero.resolve();
      await first;
    }
    assert.equal(cache.size,16);
    assert.equal(ctx._mzScreenPending.size,0);
  });
  await test('offline and transport failures preserve cached rows without a GET storm, then recover', async () => {
    const gets = [], cache = new Map([['/1',{id:'warm'}]]);
    let posts = 0, healthy = false;
    const ctx = load(['tmdbBatch','_mzTmdbProbe','_mzScreenBatch','_mzSendBatchOnce','_mzSendBatch'], {
      window:{}, navigator:{onLine:false}, _mzPageHiding:false, _mzFetchFailureCount:0,
      console:{debug:noop}, BASE:'', isLocalhost:false, tmdbCache:cache,
      _mzScreenPending:new Map(), _mzBatchInFlight:new Map(), _mzTmdbUrl:p=>p,
      setTimeout, clearTimeout, MZ_STALE_PAINT_AFTER_MS:1000,
      _mzQueueCacheWrite:noop, _mzTimeoutSignal:noop, MZ_BATCH_TIMEOUT_MS:10000,
      MZ_BATCH_MIN_REQUESTS:3, MZ_STALE_PAINT_MAX_MS:720000, _mzTmdbFreshMs:()=>100,
      localStorage:{getItem:key => key==='mz_cache_/2'
        ? JSON.stringify({timestamp:Date.now()-2000,data:{id:'stale'}}) : null},
      tmdb(path) {
        if (cache.has(path)) return cache.get(path);
        gets.push(path);
        return {results:[], _mzFailed:true};
      },
      async fetch(url, opts) {
        posts++;
        if (!healthy && posts === 1) throw new TypeError('Failed to fetch');
        const {paths} = JSON.parse(opts.body);
        if (!healthy) return Response.json({results:paths.map(()=>({status:'rejected'}))});
        return Response.json({results:paths.map(id=>({status:'fulfilled',value:{id}}))});
      }
    });
    const plan = Array.from({length:16}, (_,n)=>['/'+n]);
    const offline = await ctx.tmdbBatch(plan,true);
    assert.equal(posts,0);
    assert.equal(gets.length,0);
    assert.equal(offline[1].value.id,'warm');
    assert.equal(offline[2].value.id,'stale');
    ctx.navigator.onLine = true;
    const outage = await ctx.tmdbBatch(plan,true);
    assert.equal(posts,1);
    assert.deepEqual(gets,['/0']);
    assert.equal(outage[2].value.id,'stale');
    assert.equal(outage[4].value._mzFailed,true);
    assert.equal(ctx._mzFetchFailureCount,1);
    assert.equal(cache.size,1);
    const failedRows = await ctx.tmdbBatch(plan,true);
    assert.equal(failedRows[2].value.id,'stale');
    assert.deepEqual(gets,['/0','/0'], 'a fully rejected HTTP 200 must not launch 16 fallback GETs');
    healthy = true;
    const recovered = await ctx.tmdbBatch(plan,true);
    assert.equal(posts,3);
    assert.equal(recovered[2].value.id,'/2');
    assert.equal(recovered[4].value.id,'/4');
    assert.equal(cache.size,16);
  });
  console.log('client-feed-lifecycle: ' + pass + ' passed, ' + fail + ' failed');
  process.exitCode = fail ? 1 : 0;
})();
