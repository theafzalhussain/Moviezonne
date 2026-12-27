/* MovieZone discovery. Reads the existing feed and local lists without changing them. */
(function () {
  'use strict';

  const moods = [
    ['Feel good', [35, 10751]], ['Adrenaline', [28, 12, 10759]],
    ['Romantic', [10749]], ['Mind-bending', [878, 9648, 10765]],
    ['Suspense', [53, 80]], ['Animated', [16]]
  ];
  const type = m => m.media_type === 'tv' || (m.name && !m.title) ? 'tv' : 'movie';
  const key = m => type(m) + ':' + m.id;
  const date = m => m.release_date || m.first_air_date || '';
  const genres = m => Array.isArray(m.genre_ids) ? m.genre_ids : [];
  const dayKey = d => d.getFullYear() + '-' + String(d.getMonth()+1).padStart(2,'0') + '-' + String(d.getDate()).padStart(2,'0');
  const dayDate = s => new Date(s + 'T12:00:00');
  const shift = (d, months) => new Date(d.getFullYear(), d.getMonth()+months, 1, 12);
  const pretty = (d, opts) => d.toLocaleDateString('en-GB', opts);

  function unique(items) {
    const seen = new Set();
    const current = upcomingToday();
    return items.map(window.mzReleaseRecord).filter(m => {
      if (!m || !Number.isSafeInteger(+m.id) || +m.id <= 0 || m.adult ||
          typeof (m.title || m.name) !== 'string' || !m.poster_path || isFeedBlocked(m) ||
          releaseDays(date(m),current)===null || seen.has(key(m))) return false;
      seen.add(key(m));
      return true;
    });
  }

  function rank(items, saved, history, done, today, mood) {
    const byId = new Map(items.map(m => [key(m), m]));
    const scores = new Map();
    const skip = new Set(done.map(v => String(v).includes(':') ?
      'tv:' + String(v).split(':')[0] : 'movie:' + v));
    const counted = new Set();
    function learn(m, weight) {
      if (!m || !m.id) return;
      const id = key(m);
      skip.add(id);
      if (counted.has(id)) return;
      counted.add(id);
      const ids = genres(m).length ? genres(m) : genres(byId.get(id) || {});
      for (const g of ids) scores.set(g, (scores.get(g) || 0) + weight / ids.length);
    }
    history.forEach(m => {
      if (m && (m.watchedSec >= 60 || m.progress >= 2)) learn(m, 3);
    });
    saved.forEach(m => learn(m, 2));
    const filter = moods[mood]?.[1];
    const ranked = items.filter(m => date(m) <= today && !skip.has(key(m)) &&
      (!filter || genres(m).some(g => filter.includes(g)))).map(m => {
      const affinity = genres(m).reduce((sum,g) => sum + Math.log1p(scores.get(g) || 0), 0);
      const quality = (+m.vote_average || 0) * Math.min(1, (+m.vote_count || 0) / 60);
      const score = affinity * 5 + quality * .45 + Math.log1p(Math.max(0,+m.popularity || 0)) * .55;
      return { m, score };
    }).sort((a,b) => b.score - a.score);
    return { list: ranked.map(x => x.m), interests: [...scores.keys()].sort((a,b) => scores.get(b) - scores.get(a)) };
  }

  // Draw without replacement, including after a mood change.
  function draw(list, used, last) {
    if (!list.length) return null;
    let options = list.filter(m => !used.has(key(m)));
    if (!options.length) {
      used.clear();
      options = list.filter(m => !last || key(m) !== key(last));
    }
    const item = options[Math.floor(Math.random()*options.length)] || list[0];
    used.add(key(item));
    return item;
  }

  if (typeof document === 'undefined') {
    module.exports = { rank, draw, dayKey, shift, moods };
    return;
  }
  const root = document.getElementById('mz-discovery');
  if (!root || typeof tmdb !== 'function') return;
  const esc = escapeHTML;
  const title = m => esc(m.title || m.name);
  const art = (m, large) => {
    const path = large && m.backdrop_path || m.poster_path;
    return /^\/[\w.-]+$/.test(path) ? 'https://image.tmdb.org/t/p/' + (large ? 'w780' : 'w342') + path : '';
  };
  const genre = g => GENRE_MAP[g] || ({10759:'Adventure',10765:'Fantasy',10762:'Kids',10764:'Reality'})[g];
  const meta = m => [type(m) === 'tv' ? 'Series' : 'Movie',date(m).slice(0,4),genres(m).map(genre).find(Boolean)].filter(Boolean).join(' · ');
  function stored(name) {
    try {
      const data = JSON.parse(localStorage.getItem(name));
      if (Array.isArray(data)) return data;
    } catch (_) {}
    return [];
  }

  const paths = {
    movie: 'M4 3h16a1 1 0 0 1 1 1v16a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1ZM7 3v18M17 3v18M3 8h4m10 0h4M3 16h4m10 0h4M7 12h10',
    tv: 'M4 5h16a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2ZM8 21h8',
    star: 'm12 2 3 6.4 7 .9-5.1 4.9 1.3 7-6.2-3.4-6.2 3.4 1.3-7L2 9.3l7-.9Z',
    bell: 'M18 9a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9M10 21q2 2 4 0M12 1v2',
    spark: 'M10 3Q10 12 2 13Q10 13 10 22Q11 13 19 13Q11 12 10 3Z M19 2v6m-3-3h6',
    dice: 'M6 3h12q3 0 3 3v12q0 3-3 3H6q-3 0-3-3V6q0-3 3-3Z M8 8h.2m7.8 0h.2M12 12h.2M8 16h.2m7.8 0h.2',
    left: 'M15 5l-7 7 7 7', right: 'M9 5l7 7-7 7', close: 'M6 6l12 12M18 6L6 18',
    mood: 'M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0M8 10h.2m7.8 0h.2M8 15q4 4 8 0',
    calendar: 'M5 5h14q2 0 2 2v12q0 2-2 2H5q-2 0-2-2V7q0-2 2-2ZM3 10h18M8 3v4m8-4v4M8 14h1m3 0h1m3 0h1M8 17h1m3 0h1'
  };
  const icon = k => '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="'+paths[k]+'"/></svg>';
  const arrow = (name,dir,label) => '<button type="button" class="md-arrow" data-'+name+'="'+dir+'" aria-label="'+label+'">'+icon(dir<0?'left':'right')+'</button>';
  root.innerHTML = '<div class="md-header">'+
    '<div class="md-id">'+
    '<p class="md-brow">MovieZone \u00b7 Curated</p>'+
    '<h2><svg viewBox="0 0 36 36" aria-hidden="true"><path d="M14 3Q15 16 27 18Q15 20 14 33Q12 20 1 18Q12 16 14 3ZM28 0Q29 7 35 8Q29 9 28 16Q27 9 21 8Q27 7 28 0ZM29 22Q30 27 34 28Q30 29 29 34Q28 29 24 28Q28 27 29 22Z"/></svg>Discover</h2>'+
    '<div class="md-note" role="status"></div></div>'+
    '<div class="md-tabs" role="group" aria-label="Explore titles">'+
    '<i class="md-ink" aria-hidden="true"></i>'+
    ['For you','By mood','Release calendar'].map((label,i) => '<button type="button" data-view="'+i+'" aria-pressed="'+(i===0)+'">'+
      icon(['spark','mood','calendar'][i])+'<span>'+label+'</span></button>').join('')+'</div>'+
    '<div class="md-tools"><button type="button" class="md-today" data-today hidden>'+icon('calendar')+'Today</button>'+
    '<button type="button" class="md-dice" data-draw>'+icon('dice')+'<span>Surprise me</span></button>'+
    '<div class="md-nav" hidden>'+arrow('step',-1,'Previous picks')+arrow('step',1,'Next picks')+'</div></div></div>'+
    '<div class="md-moods" role="group" aria-label="Choose a mood" hidden>'+
    moods.map(([label],i)=>'<button type="button" data-mood="'+i+'">'+label+'</button>').join('')+'</div>'+
    '<div class="md-due" role="status" hidden></div><div class="md-stage"></div>';
  const $ = sel => root.querySelector(sel);
  const stage = $('.md-stage'), note = $('.md-note'), dice = $('.md-dice');
  const nav = $('.md-nav'), tabs = $('.md-tabs');

  // Slides the highlight under the selected tab. Measured rather than guessed,
  // because the three labels have different widths and the row reflows between
  // one line and two on small screens.
  function inkTo() {
    const active = tabs.querySelector('[data-view][aria-pressed="true"]');
    if (!active || !active.offsetWidth) return;
    tabs.style.setProperty('--ink-x', active.offsetLeft + 'px');
    tabs.style.setProperty('--ink-y', active.offsetTop + 'px');
    tabs.style.setProperty('--ink-w', active.offsetWidth + 'px');
    tabs.style.setProperty('--ink-h', active.offsetHeight + 'px');
    // Animate only after the first placement, or it slides in from nowhere.
    tabs.dataset.ink = 'set';
  }
  // Fires once the row has a size and again whenever it reflows, which covers
  // the first paint, rotation and a resized window without a resize listener.
  if (window.ResizeObserver) new ResizeObserver(inkTo).observe(tabs);
  dice.disabled = true;
  root.hidden = false;
  let view = 0, mood = 0, focusDay = '', month = shift(dayDate(upcomingToday()),0);
  let items = [], picked = null, lastPick = null, version = 0, mounted = false;
  const used = new Set(), cache = new Map();
  const today = () => upcomingToday();
  // Device-only reminders stay visible until dismissed, including after a reload.
  let previousDue = '';
  function displayDue() {
    const due = (window.getNotifyList?.() || []).filter(m => m.local && m.releaseDate<=today());
    const signature = JSON.stringify(due);
    if (previousDue===signature) return;
    previousDue = signature;
    const box = $('.md-due');
    box.hidden = !due.length;
    box.innerHTML = due.map(m => '<div>'+icon('bell')+'<span>Release reminder · <strong>'+esc(m.title)+
      '</strong> · '+esc(m.releaseDate)+'</span><button type="button" data-dismiss-due="'+m.id+
      '" aria-label="Dismiss reminder for '+esc(m.title)+'">'+icon('close')+'</button></div>').join('');
  }
  let releaseDay = today();
  function checkDate() {
    displayDue();
    if (releaseDay===today()) return;
    releaseDay=today();
    cache.clear();
    intelligentSearchCache.clear();
    window.mzDates.reset();
    detailDates.clear();
    _mzFeedPools.clear();
    _mzQualityFetches.clear();
    for (const url of tmdbCache.keys()) {
      if (MZ_TMDB_VOLATILE_RE.test(url)) tmdbCache.delete(url);
    }
    if (isWatchlistMode) renderWatchlist();
    else if (isSearchResultsMode && allMovies.length) renderMovies(allMovies);
    else if (allMovies.length) {
      if (isFullViewMovies) renderMovies(allMovies);
      else renderCurrentFeedPage();
      if (!isLoadingMore && !isFullViewMovies && mzFeedPage===1 && navigator.onLine!==false) {
        loadMovies(mzFeedPagerCategory);
      }
    }
    if (carouselMovies.length) refreshCarouselIfStale();
    if (_mzTop10CacheDay) loadTop10();
    if (mounted && view!==2 && !picked) picks();
    if (currentUpcomingMovie) renderReleaseCountdown(releaseDays(date(currentUpcomingMovie)));
    if (view===2) calendar();
    if (upcomingRendered && !upcomingBusy) {
      upcomingRendered=currentUpcomingPage=0;
      allUpcoming=[];
      loadUpcoming();
    }
  }
  function rollover() {
    displayDue();
    const next = Date.parse(today()+'T00:00:00+05:30') + 86400000;
    setTimeout(() => {
      rollover();
      checkDate();
    }, Math.max(1000,next-Date.now()));
  }
  rollover();
  window.addEventListener('mz:reminders',displayDue);
  window.addEventListener('pageshow',checkDate);
  document.addEventListener('visibilitychange',()=>{ if (!document.hidden) checkDate(); });
  const poster = m => '<img alt="" loading="lazy" decoding="async" src="'+art(m)+'">';
  const busy = text => {
    nav.hidden = true;
    note.textContent = text;
    stage.innerHTML = '<div class="md-loading" aria-hidden="true">'+ '<i></i>'.repeat(8) +'</div>';
  };
  busy('Finding your next watch…');
  function message(text) {
    nav.hidden = true;
    stage.innerHTML = '<div class="md-empty">'+text+' <button type="button" data-retry>Retry</button></div>';
  }

  // Only fetch additional movie metadata on demand. Reuse successful requests.
  function discover(params) {
    const id = JSON.stringify(params);
    if (!cache.has(id)) {
      const task = tmdb('/discover/movie', { include_adult:'false',language:'en-US',sort_by:'popularity.desc',page:'1', ...params })
        .then(data => {
          if (!Array.isArray(data?.results)) throw Error('Discovery unavailable');
          if (!data.results.length) cache.delete(id);
          return data.results;
        }).catch(err => { cache.delete(id); throw err; });
      if (cache.size >= 24) cache.delete(cache.keys().next().value);
      cache.set(id, task);
    }
    return cache.get(id);
  }

  function renderRail() {
    const cards = items.slice(0,14).map((m,i) => {
      const kind = type(m)==='tv' ? 'Series' : 'Movie';
      const category = genres(m).map(genre).find(Boolean);
      const score = Number(m.vote_average);
      const rating = score>0 && score<=10 ? '<small>'+icon('star')+score.toFixed(1)+'</small>' : '';
      return '<button type="button" data-item="'+i+'" class="md-card">'+
        '<span class="md-cover">'+poster(m)+rating+'</span>'+
        '<span class="md-caption"><strong dir="auto">'+title(m)+'</strong>'+
          '<span class="md-info"><span class="md-kind" role="img" aria-label="'+kind+'" title="'+kind+'">'+
          icon(type(m))+'</span>'+date(m).slice(0,4)+
          (category ? '<span class="md-genre">'+esc(category)+'</span>' : '')+
        '</span></span></button>';
    }).join('');
    stage.innerHTML = '<div class="md-rail">'+cards+'</div>';
    const rail = $('.md-rail');
    function edges() {
      if (!rail.isConnected) return;
      const max = rail.scrollWidth-rail.clientWidth;
      nav.hidden = max <= 1;
      $('[data-step="-1"]').disabled = rail.scrollLeft <= 1;
      $('[data-step="1"]').disabled = rail.scrollLeft >= max-2;
    }
    rail.onscroll = edges;
    if ('ResizeObserver' in window) {
      const resize = new ResizeObserver(() => rail.isConnected ? edges() : resize.disconnect());
      resize.observe(rail);
    }
    edges();
  }

  function surprise() {
    if (!items.length || view===2) return;
    nav.hidden = true;
    picked = lastPick = draw(items.slice(0,30), used, lastPick);
    const index = items.indexOf(picked);
    dice.querySelector('span').textContent = 'Pick again';
    note.textContent = view===1 ? 'Your '+moods[mood][0].toLowerCase()+' pick' : 'Your surprise pick';
    const score = Number(picked.vote_average);
    const rating = score>0 && picked.vote_count>0 ? '<b>★ '+score.toFixed(1)+'</b>' : '';
    dice.classList.add('md-rolling');
    stage.innerHTML = '<article class="md-feature"><img class="md-scene" alt="" src="'+art(picked,true)+'">'+
      '<figure class="md-print" aria-hidden="true"><img alt="" decoding="async" src="'+art(picked,false)+'"></figure>'+
      '<button type="button" class="md-arrow" data-dismiss aria-label="Back to picks">'+icon('close')+'</button>'+
      '<div class="md-copy"><span class="md-film-meta">'+rating+meta(picked)+'</span><h3>'+title(picked)+'</h3><p>'+esc(String(picked.overview||''))+'</p>'+
      '<button type="button" class="md-action" data-item="'+index+'">View details '+icon('right')+'</button></div></article>';
  }

  dice.addEventListener('animationend',()=>dice.classList.remove('md-rolling'));

  async function picks() {
    const token = ++version;
    dice.disabled = true;
    items = [];
    const day = today(), filter = view===1 ? mood : -1;
    const pool = _mzReadPool('all')?.movies || (mzFeedPagerCategory==='all' ? allMovies : []);
    let rows = unique([...pool.slice(0,400),...carouselMovies]);
    const history = stored('mz_continue_watching');
    const done = stored('mz_watched_done');
    const saved = readWatchlist();
    const score = () => rank(rows, saved, history, done, day, filter);
    let result = score();
    const preferred = result.interests.filter(g=>Number.isInteger(g) && g<10759).slice(0,2);
    const sparse = filter<0 && preferred.length && !result.list.some(m=>genres(m).some(g=>preferred.includes(g)));
    if (result.list.length < 6 || sparse) {
      busy('Finding matches…');
      try {
        const params = { 'primary_release_date.lte': day, 'vote_count.gte': '25' };
        if (filter>=0) params.with_genres = moods[filter][1].filter(g=>g!==10759 && g!==10765).join('|');
        else if (sparse && result.list.length) params.with_genres = preferred.join('|');
        const extra = await discover(params);
        if (token!==version) return;
        rows = unique(rows.concat(extra));
        result = score();
      } catch (_) { if (token!==version) return; }
    }
    items = result.list;
    dice.disabled = !items.length;
    const favorites = result.interests.map(genre).filter(Boolean).slice(0,2);
    note.textContent = view===1 ? moods[mood][0]+' picks · Movies & series' :
      favorites.length ? 'Inspired by your activity · '+favorites.join(' & ') :
      'Save titles to personalise your picks';
    if (items.length) renderRail();
    else message('No new matches found. Try another mood or refresh your picks.');
  }

  function monthGrid(records, start, end) {
    const first = dayKey(month), current = today();
    const marked = new Set(records.map(date));
    let html = '<div class="md-month"><div class="md-month-title">'+arrow('month',-1,'Previous month')+
      '<strong>'+pretty(month,{month:'long',year:'numeric'})+'</strong>'+arrow('month',1,'Next month')+'</div>'+
      '<div class="md-days">'+['Mo','Tu','We','Th','Fr','Sa','Su'].map(x=>'<span>'+x+'</span>').join('')+
      '<i></i>'.repeat((month.getDay()+6)%7);
    for (let d=dayDate(first);dayKey(d)<=end;d.setDate(d.getDate()+1)) {
      const iso = dayKey(d);
      html += '<button type="button" data-day="'+iso+'" aria-pressed="'+(iso===focusDay)+'" aria-label="'+
        pretty(d,{day:'numeric',month:'long'})+(marked.has(iso)?', releases listed':'')+'"'+
        (iso===current?' aria-current="date"':'')+(iso<start?' disabled':'')+'>'+d.getDate()+
        (marked.has(iso)?'<i></i>':'')+'</button>';
    }
    return html+'</div><div class="md-legend"><i></i> Featured release dates</div></div>';
  }

  // Prefer the title detail response over older discover results for this visit.
  const detailDates = new Map();
  window.mzReleaseRecord = m => m && type(m)==='movie' && detailDates.has(m.id) ?
    {...m,release_date:detailDates.get(m.id)} : window.mzDates.record(m);
  window.mzUpdateRelease = (details,days) => {
    const iso = days===null ? '' : details.release_date;
    const index = allUpcoming.findIndex(m=>m.id===details.id);
    const changed = view===2 && items.some(m=>m.id===details.id && date(m)!==iso);
    detailDates.set(details.id,iso);
    if (index>=0 && allUpcoming[index].release_date!==iso) {
      const card = document.querySelector('[data-upcoming-id="'+details.id+'"]');
      if (!(days>0) || iso>upcomingWindowDates().lte) {
        allUpcoming.splice(index,1);
        if (index<upcomingRendered) upcomingRendered--;
        card?.remove();
        setupUpcomingInfiniteScroll();
      } else {
        allUpcoming[index]=window.mzReleaseRecord(allUpcoming[index]);
        if (card) {
          card.querySelector('.upcoming-release-badge').lastChild.textContent=releaseLabel(iso);
          card.querySelector('.upcoming-countdown-badge').textContent=days===1?'Tomorrow':days+' days left';
          card.querySelector('.notify-me-btn').dataset.release=iso;
        }
      }
    }
    if (changed) calendar(focusDay);
    if (window.getNotifyList?.().some(m=>m.id===details.id && m.releaseDate!==iso)) {
      showToast('Release date changed. Check your saved reminder.');
    }
  };

  let monthRecords = [];
  async function calendar(selected='') {
    const token = ++version;
    const restoreMonth = stage.contains(document.activeElement);
    const now = dayDate(today());
    const base = shift(now,0);
    if (month < base) month=base;
    const start = dayKey(month<now ? now : month);
    const next = shift(month,1);
    const end = dayKey(new Date(next.getFullYear(),next.getMonth(),0,12));
    const query = (a,b) => discover({'release_date.gte':a,'release_date.lte':b});
    const valid = rows => unique(rows).filter(m => type(m)==='movie' && date(m)>=start && date(m)<=end);
    let records = valid(allUpcoming), failed = false;
    items = [];
    note.textContent = 'Upcoming movies · Release dates may change';
    if (!selected) {
      stage.innerHTML = '<div class="md-empty">Loading release dates…</div>';
      try {
        const popular = await query(start,end);
        if (token!==version) return;
        records = valid(popular.concat(allUpcoming));
      } catch (_) { failed = true; }
      if (token!==version) return;
    } else {
      records = valid(records.concat(monthRecords));
    }
    monthRecords = records;
    records.sort((a,b)=>date(a).localeCompare(date(b)));
    focusDay = selected || date(records.find(m=>date(m)>today()) || records[0] || {}) || start;
    const render = () => {
      const restore = stage.contains(document.activeElement) || (restoreMonth && document.activeElement===document.body);
      stage.innerHTML = '<div class="md-calendar">'+monthGrid(records,start,end)+'<div class="md-agenda">'+
        '<div class="md-agenda-head"><div><small>'+(focusDay===today()?'Out today':'Coming soon')+'</small>'+
        '<h3>'+pretty(dayDate(focusDay),{weekday:'long',month:'long',day:'numeric'})+'</h3></div>'+
        '<span class="md-count"></span></div><div class="md-feedback" role="status"></div>'+
        '<div class="md-events"></div></div></div>';
      $('[data-month="-1"]').disabled = month<=base;
      $('[data-month="1"]').disabled = month>=shift(base,3);
      if (restore) $('[data-day="'+focusDay+'"]').focus({preventScroll:true});
    };
    render();
    if (selected) {
      $('.md-events').textContent = 'Checking this date…';
      try {
        const onDate = await query(selected,selected);
        if (token!==version) return;
        monthRecords = records = valid(onDate.concat(records));
        if (!$('[data-day="'+selected+'"] i') && records.some(m=>date(m)===selected)) render();
      } catch (_) { failed = true; }
      if (token!==version) return;
    }
    items = records.filter(m=>date(m)===focusDay);
    const list = $('.md-events');
    $('.md-count').textContent = items.length+' '+(items.length===1?'film':'films');
    function reminder(m) {
      if (focusDay<=today()) return '<span class="md-released">Out today</span>';
      return '<button type="button" data-movie-id="'+Number(m.id)+'" data-title="'+title(m)+'" data-release="'+focusDay+'">'+
        icon('bell')+'<span>Notify Me</span></button>';
    }
    list.innerHTML = items.map((m,i) => '<div class="md-event"><button type="button" data-item="'+i+'">'+poster(m)+
      '<span><strong>'+title(m)+'</strong><span>'+[genre(genres(m)[0]),String(m.original_language||'').toUpperCase()].filter(Boolean).map(esc).join(' · ')+
      '</span></span>'+icon('right')+'</button>'+reminder(m)+'</div>').join('');
    if (!items.length) list.innerHTML = failed ?
      'Could not check releases. <button type="button" data-retry>Retry</button>' :
      'No featured movies listed. Pick another day to check its releases.';
    window.refreshNotifyButtons?.();
    note.textContent = focusDay===today() ? 'Choose a future date to set a release reminder.' :
      items.length ? 'Set a reminder for release day · Dates may change' :
      'Upcoming movies · Choose a date to explore';
  }

  function show() {
    nav.hidden = true;
    picked=null;
    root.querySelectorAll('[data-view]').forEach(b=>b.setAttribute('aria-pressed',+b.dataset.view===view));
    root.querySelectorAll('[data-mood]').forEach(b=>b.setAttribute('aria-pressed',+b.dataset.mood===mood));
    inkTo();
    $('.md-moods').hidden = view!==1;
    dice.hidden = view===2;
    $('.md-today').hidden = view!==2;
    dice.querySelector('span').textContent='Surprise me';
    if (view===2) calendar();
    else picks();
  }
  root.addEventListener('click',e=>{
    const button = e.target.closest('button');
    if (!button || button.disabled) return;
    const data = button.dataset;
    if ('dismissDue' in data) {
      const m = window.getNotifyList().find(m=>m.local && m.id===Number(data.dismissDue));
      if (m) window.toggleNotifyMe(m.id,m.title,m.releaseDate);
      return;
    }
    if ('today' in data) {
      month=shift(dayDate(upcomingToday()),0);
      return calendar(today());
    }
    if ('movieId' in data) {
      return handleNotifyMe(button);
    }
    if ('item' in data) {
      const m = items[+data.item];
      if (!m) return;
      if (date(m)>today()) openUpcomingDetail(+m.id,type(m),e);
      else openModal(+m.id,type(m),e);
      return;
    }
    if ('step' in data) {
      const rail = $('.md-rail');
      if (!rail) return;
      const page = rail.clientWidth + parseFloat(getComputedStyle(rail).columnGap);
      rail.scrollBy({left:+data.step*page,behavior:matchMedia('(prefers-reduced-motion:reduce)').matches?'auto':'smooth'});
      return;
    }
    if ('draw' in data) return surprise();
    mounted=true;
    if ('day' in data) return calendar(data.day);
    if ('month' in data) {
      month=shift(month,+data.month);
      calendar();
      return;
    }
    if ('retry' in data) cache.clear();
    if ('view' in data) view=+data.view;
    if ('mood' in data) mood=+data.mood;
    show();
    if ('dismiss' in data) dice.focus({preventScroll:true});
  });

  // Populate only as the strip approaches the viewport. Never start playback here.
  function mount() {
    if (mounted) return;
    mounted=true;
    show();
  }
  if ('IntersectionObserver' in window) {
    const observer=new IntersectionObserver(entries=>{
      if (entries[0].isIntersecting) {observer.disconnect();mount();}
    },{rootMargin:'250px'});
    observer.observe(root);
  } else mount();

  let timer;
  function refresh() {
    clearTimeout(timer);
    timer=setTimeout(()=>{
      if (mounted && !picked && view!==2 && !stage.contains(document.activeElement)) picks();
    },150);
  }
  const grid = document.getElementById('movieGrid');
  if (grid) {
    const feed = new MutationObserver(()=>{
      if (!allMovies.length) return;
      feed.disconnect();
      refresh();
    });
    feed.observe(grid,{ childList:true });
  }
  for (const id of ['modal-overlay','upcoming-detail-overlay']) {
    const overlay=document.getElementById(id);
    if (overlay) new MutationObserver(()=>{
      if (!overlay.classList.contains('open')) refresh();
    }).observe(overlay,{attributes:true,attributeFilter:['class']});
  }
  window.addEventListener('storage',e=>{
    if (['mz_watchlist','mz_continue_watching','mz_watched_done'].includes(e.key)) refresh();
  });
})();
