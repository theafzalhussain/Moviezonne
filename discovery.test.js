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

test('date-only countdown respects local dates at midnight and ignores clock changes',()=>{
  const local = new Date(2026,11,25,0,5);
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
    constructor(...args){ super(...(args.length?args:[2026,10,30,23,59])); }
  }};
  vm.runInNewContext(source.slice(source.indexOf('const UPCOMING_WINDOW_MONTHS'),
    source.indexOf('function upcomingQuery')), fakeClock);
  assert.deepEqual({...fakeClock.upcomingWindowDates()},{gte:'2026-12-01',lte:'2027-02-28'});
});
