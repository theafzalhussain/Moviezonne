const test = require('node:test');
const assert = require('node:assert/strict');
const {rank, draw, dayKey, shift, moods} = require('./discovery.js');
const today = '2026-12-25';
const movie = (id,g,extras={}) => ({id,genre_ids:[g],release_date:today,...extras});
const rows = [movie(1,35,{popularity:120}),movie(2,28),movie(3,16),movie(4,28),
  movie(5,35,{release_date:'2027-01-01'}),movie(1,16,{media_type:'tv'})];

test('cold start uses popularity and hides upcoming movies',()=>{
  const {list}=rank(rows,[],[],[],today,-1);
  assert.equal(list[0].id,1);
  assert.equal(list.length,5);
});
test('watchlist and history boost matches and exclude seen titles by media type',()=>{
  const saved=[movie(3,16)];
  const history=[movie(4,28,{watchedSec:90})];
  const result=rank(rows,saved,history,['1'],today,-1);
  assert.deepEqual(result.interests,[28,16]);
  assert.deepEqual(result.list,[rows[1],rows[5]]);
  assert.ok(!rank(rows,[],[],['1:2:3'],today,-1).list.includes(rows[5]));
});
test('legacy activity can learn genres from the feed and ignores brief starts',()=>{
  const {interests}=rank(rows,[],[{id:2,progress:12},{id:3,watchedSec:10}],[],today,-1);
  assert.deepEqual(interests,[28]);
});
test('all moods filter results by genre',()=>{
  const films=moods.map(([,ids],i)=>movie(i+1,ids[0]));
  moods.forEach((_,i)=>assert.deepEqual(rank(films,[],[],[],today,i).list,[films[i]]));
});
test('draw cycles without repetition and handles small pools',()=>{
  const used=new Set(), pool=rows.slice(0,3);
  const picks=pool.map(()=>draw(pool,used));
  assert.equal(new Set(picks).size,3);
  assert.notEqual(draw(pool,used,{...picks[2]}),picks[2]);
  assert.equal(draw([pool[0]],used,pool[0]),pool[0]);
  assert.equal(draw([],used),null);
});
test('calendar respects local month boundaries and leap years',()=>{
  assert.equal(dayKey(shift(new Date(2026,11,31),1)),'2027-01-01');
  assert.equal(dayKey(shift(new Date(2028,2,31),-1)),'2028-02-01');
  assert.equal(dayKey(new Date(2028,2,0)),'2028-02-29');
});

const vm = require('node:vm');
const source = require('node:fs').readFileSync(require.resolve('./moviezone.js'), 'utf8');
const dates = {Date};
vm.runInNewContext(source.slice(source.indexOf('const UPCOMING_WINDOW_MONTHS'),
  source.indexOf('function upcomingQuery')) +
  source.slice(source.indexOf('function releaseLabel'),source.indexOf('async function loadUpcoming(')), dates);

test('date-only countdown respects IST dates at midnight and ignores clock changes',()=>{
  const local = new Date('2026-12-25T00:05:00+05:30');
  const day = dates.upcomingToday(local);
  assert.equal(day,'2026-12-25');
  assert.equal(dates.releaseDays('2026-12-25',day),0);
  assert.equal(dates.releaseDays('2026-12-26',day),1);
  assert.equal(dates.releaseDays('2026-12-24',day),-1);
  assert.equal(dates.releaseDays('2027-01-26',day),32);
  assert.equal(dates.releaseDays('2028-03-01','2028-02-28'),2);
  assert.equal(dates.releaseDays('2026-03-09','2026-03-07'),2);
  assert.match(dates.releaseLabel(day),/^25 Dec 2026$/);
});
test('malformed or missing release dates are never counted',()=>{
  for (const value of ['2026-02-29','2026-09-31','2027-13-04','2027-01','','TBA',null,undefined]) {
    assert.equal(dates.releaseDays(value,today),null);
  }
});
test('upcoming excludes today and ends on the final calendar month, even on month end',()=>{
  const fakeClock = {Date:class extends Date {
    static now(){return Date.parse('2026-11-30T23:59:00+05:30');}
  }};
  vm.runInNewContext(source.slice(source.indexOf('const UPCOMING_WINDOW_MONTHS'),
    source.indexOf('function upcomingQuery')), fakeClock);
  assert.deepEqual({...fakeClock.upcomingWindowDates()},{gte:'2026-12-01',lte:'2027-02-28'});
});

const {indiaDate} = require('./release-dates.js');
const kingDates={results:[
  {iso_3166_1:'US',release_dates:[{type:3,release_date:'2026-12-23T00:00:00Z'}]},
  {iso_3166_1:'IN',release_dates:[
    {type:1,release_date:'2026-12-21T00:00:00Z'},
    {type:3,release_date:'2026-12-24T00:00:00Z'},
    {type:4,release_date:'2027-02-01T00:00:00Z'}
  ]}
]};
test('King opens on 24 December IST, ignoring an earlier international date and premiere',()=>{
  const iso=indiaDate(kingDates);
  assert.equal(iso,'2026-12-24');
  for (const [time,remaining] of [
    ['2026-12-23T18:29:59Z',1],['2026-12-23T18:30:00Z',0],
    ['2026-12-24T18:29:59Z',0],['2026-12-24T18:30:00Z',-1]
  ]) {
    const day=dates.upcomingToday(new Date(time));
    assert.equal(dates.releaseDays(iso,day),remaining);
    assert.equal(dates.releasedTitle({release_date:iso},day),remaining<=0);
    assert.equal(dates.releasedTitle({first_air_date:iso},day),remaining<=0);
  }
  assert.equal(dates.releasedTitle({},iso),false);
  assert.equal(dates.releasedTitle({release_date:'2026-02-30'},iso),false);
  assert.equal(indiaDate({results:[kingDates.results[0]]}),undefined);
});

test('regional dates survive conflicting lists and simultaneous lookups share a request',async()=>{
  let count=0;
  const ctx={window:{},upcomingToday:()=> '2026-12-23',releaseDays:dates.releaseDays,
    tmdbBatch:async plan=>{
      count+=plan.length;
      return plan.map(()=>({value:kingDates}));
    }};
  vm.runInNewContext(require('node:fs').readFileSync(require.resolve('./release-dates.js'),'utf8'),ctx);
  const api=ctx.window.mzDates;
  const movie={id:1145110,title:'King',release_date:'2026-12-23'};
  const show={id:movie.id,media_type:'tv',first_air_date:'2026-12-22'};
  const [hero,grid]=await Promise.all([api.sync([movie]),api.sync([movie,show])]);
  assert.equal(count,1);
  assert.equal(hero[0].release_date,'2026-12-24');
  assert.equal(grid[0].release_date,'2026-12-24');
  assert.equal(grid[1],show);
  assert.equal(movie.release_date,'2026-12-23');
  api.regional([['/discover/movie']],[{value:{results:[movie]}}]);
  assert.equal(api.record(movie).release_date,'2026-12-24');
  api.reset();
  api.regional([['/discover/movie']],[{value:{results:hero}}]);
  assert.equal((await api.sync([movie]))[0].release_date,'2026-12-24');
  assert.equal(count,1);
});
