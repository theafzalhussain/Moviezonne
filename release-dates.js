/* India release metadata shared by the feed, hero, search and details.
 * Keep TV ids separate. Never use a festival premiere or a re-release
 * to turn an old film into a new one. */
(function () {
  'use strict';
  function valid(iso) {
    return /^\d{4}-\d\d-\d\d$/.test(iso) && Number.isFinite(Date.parse(iso)) &&
      new Date(iso).toISOString().slice(0,10)===iso;
  }
  function indiaDate(payload) {
    if (!Array.isArray(payload?.results)) return;
    const region = payload.results.find(r => r?.iso_3166_1==='IN');
    if (!Array.isArray(region?.release_dates)) return;
    return region.release_dates
      .filter(r => [2,3,4].includes(r?.type))
      .map(r => String(r.release_date).slice(0,10)).filter(valid).sort()[0];
  }
  if (typeof window==='undefined') {
    module.exports={indiaDate};
    return;
  }

  const known = new Map(), checks = new Map(), verified = new Set();
  let generation = 0;
  const isFilm = m => m && m.media_type!=='tv' && !m.first_air_date &&
    Number.isSafeInteger(m.id) && m.id>0 && valid(m.release_date);

  function record(m) {
    if (!isFilm(m)) return m;
    const date = known.get(m.id);
    if (!date || date===m.release_date) return m;
    return {...m, release_date:date};
  }

  // India-filtered discovery already carries the regional date. Prefer a
  // dedicated release_dates response when the two sources disagree.
  function regional(pairs, results) {
    pairs.forEach(([endpoint],i)=>{
      if (endpoint!=='/discover/movie') return;
      const rows = results[i]?.value?.results;
      if (!Array.isArray(rows)) return;
      for (const m of rows) if (isFilm(m) && !verified.has(m.id)) known.set(m.id,m.release_date);
    });
    return results;
  }

  // Global trending / search lists can be a few days ahead of Indian cinemas.
  // Share outstanding checks and batch only titles around the release boundary.
  async function sync(rows) {
    const current=generation, day=upcomingToday(), ids=new Set(), pending=new Set();
    for (const m of rows) {
      if (!isFilm(m)) continue;
      if (checks.has(m.id)) pending.add(checks.get(m.id));
      else if (!known.has(m.id) && Math.abs(releaseDays(m.release_date,day))<=14) ids.add(m.id);
    }
    const queue=[...ids];
    while (queue.length) {
      const group=queue.splice(0,24);
      const job=tmdbBatch(group.map(id=>['/movie/'+id+'/release_dates'])).then(results=>{
        if (current!==generation) return;
        group.forEach((id,i)=>{
          const data=results[i]?.value;
          if (!data || data._mzFailed) { checks.delete(id); return; }
          const date=indiaDate(data);
          if (date && !verified.has(id)) {
            verified.add(id);
            known.set(id,date);
          }
        });
      }).catch(()=>current===generation && group.forEach(id=>checks.delete(id)));
      group.forEach(id=>checks.set(id,job));
      pending.add(job);
    }
    if (pending.size) await Promise.all(pending);
    return rows.map(record);
  }

  function details(m) {
    const date = indiaDate(m.release_dates);
    if (date) {
      verified.add(m.id);
      known.set(m.id,date);
    }
    return record(m);
  }

  async function showSaved(rows) {
    const snapshot=rows.slice(), current=generation;
    const movies=await sync(snapshot);
    // Ignore completions after navigation, removal or a change of calendar day.
    if (current===generation && isWatchlistMode && rows===watchlist &&
        rows.length===snapshot.length && snapshot.every((m,i)=>rows[i]===m)) renderMovies(movies);
  }

  function reset() {
    generation++;
    known.clear();
    checks.clear();
    verified.clear();
  }
  window.mzDates={regional,sync,record,details,showSaved,reset};
})();
