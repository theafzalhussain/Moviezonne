'use strict';
/*  reviews.test.js: title reviews end to end, without a real database or inbox.
 *
 *  - review-core.js   validation, the MongoDB document, the Brevo request, the
 *                     4-5 star public filter, rating summary, helpful votes and
 *                     reports
 *  - review-node.js   the real Express routes and the real `ws` live socket on a
 *                     listening server, with an in-memory collection
 *  - review-hub.js    the Worker Durable Object's routing and broadcast glue
 *  - reviews.js       its highlight and report lists match the server's
 *
 *  Run: node --test reviews.test.js
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const express = require('express');
const WebSocket = require('ws');
const core = require('./review-core');
const { registerReviewRoutes } = require('./review-node');
const { ReviewHub } = require('./review-hub');

const ENV = { BREVO_API_KEY: 'test-brevo-key', REVIEW_NOTIFY_EMAIL: 'owner@example.com', BREVO_SENDER_EMAIL: 'reviews@example.com' };
const quiet = { error() {}, warn() {}, log() {} };

/*  Enough of a MongoDB collection for the review queries. It records every
 *  find() filter and counts aggregate() calls, so a test can prove the 4-5 star
 *  filter runs in the database and that the summary is cached. */
function memoryCollection() {
  const docs = [];
  const finds = [];
  let next = 0;
  let aggregates = 0;
  const matches = (d, filter) => {
    if (filter._id && String(d._id) !== String(filter._id)) return false;
    if (filter.mediaType && d.mediaType !== filter.mediaType) return false;
    if (filter.movieId && d.movieId !== filter.movieId) return false;
    if (typeof filter.rating === 'number' && d.rating !== filter.rating) return false;
    if (filter.rating && filter.rating.$gte && !(d.rating >= filter.rating.$gte)) return false;
    if (filter.hidden && filter.hidden.$ne === true && d.hidden === true) return false;
    if (filter.spoiler && filter.spoiler.$ne === true && d.spoiler === true) return false;
    if (typeof filter.tags === 'string' && !(d.tags || []).includes(filter.tags)) return false;
    return true;
  };
  const bySpec = spec => (a, b) => {
    for (const [k, dir] of Object.entries(spec)) {
      const x = k === '_id' ? String(a._id) : a[k] ?? -Infinity;
      const y = k === '_id' ? String(b._id) : b[k] ?? -Infinity;
      if (x < y) return -dir;
      if (x > y) return dir;
    }
    return 0;
  };
  return {
    docs,
    finds,
    get aggregates() { return aggregates; },
    async createIndex(spec, options) { return options.name; },
    async insertOne(doc) {
      const _id = (++next).toString(16).padStart(24, 'a');
      doc._id = _id;
      docs.push({ ...doc });
      return { insertedId: _id };
    },
    async findOneAndUpdate(filter, update) {
      const d = docs.find(x => matches(x, filter));
      if (!d) return null;
      for (const [k, v] of Object.entries(update.$inc || {})) d[k] = (d[k] || 0) + v;
      Object.assign(d, update.$set || {});
      return { ...d };
    },
    aggregate(pipeline) {
      aggregates++;
      const rows = docs.filter(d => matches(d, pipeline[0].$match));
      const ratings = {};
      const tags = {};
      for (const d of rows) {
        ratings[d.rating] = (ratings[d.rating] || 0) + 1;
        for (const t of d.tags || []) tags[t] = (tags[t] || 0) + 1;
      }
      const spoilers = rows.filter(d => d.spoiler === true).length;
      const top = rows.filter(d => (d.helpful || 0) >= 2).sort(bySpec({ helpful: -1, createdAt: -1 }))[0];
      const out = {
        ratings: Object.entries(ratings).map(([k, n]) => ({ _id: Number(k), n })),
        tags: Object.entries(tags).map(([k, n]) => ({ _id: k, n })).sort((a, b) => b.n - a.n),
        spoilers: spoilers ? [{ n: spoilers }] : [],
        top: top ? [{ _id: top._id }] : []
      };
      return { toArray: async () => [out] };
    },
    find(filter, options = {}) {
      finds.push(filter);
      let rows = docs.filter(d => matches(d, filter));
      const keep = Object.keys(options.projection || {});
      const cursor = {
        sort(spec) { rows = rows.slice().sort(bySpec(spec)); return cursor; },
        skip(n) { rows = rows.slice(n); return cursor; },
        limit(n) { rows = rows.slice(0, n); return cursor; },
        async toArray() {
          return rows.map(d => {
            const out = { _id: d._id };
            for (const k of keep) if (k in d) out[k] = d[k];
            return out;
          });
        }
      };
      return cursor;
    }
  };
}

function fakeBrevo(status = 201) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    return { ok: status < 300, status, text: async () => (status < 300 ? '{"messageId":"m1"}' : '{"code":"unauthorized"}') };
  };
  impl.calls = calls;
  return impl;
}

const review = (over = {}) => ({ movieId: 550, mediaType: 'movie', title: 'Fight Club', name: 'Afzal', rating: 5, comment: 'Brilliant film.', ...over });
const submitWith = (collection, extra = {}) => body => core.submitReview({
  body, ip: extra.ip || Math.random().toString(), limiter: core.createLimiter(), getCollection: async () => collection,
  broadcast: extra.broadcast || (() => {}), env: extra.env || ENV, fetchImpl: extra.brevo || fakeBrevo(), log: quiet
});

/* ── review-core ── */

test('validate keeps every field and rejects bad input', () => {
  const ok = core.validate(review({
    movieId: '550', rating: '4', name: '  Afzal  ', comment: ' Great\r\n\r\n\r\n\r\nfilm ', headline: '  A  classic ',
    tags: ['acting', 'acting', 'bogus', 'story', 'music', 'visuals', 'action'], spoiler: true
  }));
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.review, {
    movieId: 550, mediaType: 'movie', title: 'Fight Club', name: 'Afzal', rating: 4, headline: 'A classic',
    comment: 'Great\n\nfilm', spoiler: true, tags: ['acting', 'story', 'music', 'visuals']
  });
  assert.equal(core.validate(review({ spoiler: 'yes' })).review.spoiler, false);
  assert.deepEqual(core.validate(review({ tags: 'acting' })).review.tags, []);

  assert.equal(core.validate(review({ rating: 0 })).field, 'rating');
  assert.equal(core.validate(review({ rating: 6 })).field, 'rating');
  assert.equal(core.validate(review({ rating: 4.5 })).field, 'rating');
  assert.equal(core.validate(review({ name: 'A' })).field, 'name');
  assert.equal(core.validate(review({ name: 'x'.repeat(41) })).field, 'name');
  assert.equal(core.validate(review({ headline: 'x'.repeat(101) })).field, 'headline');
  assert.equal(core.validate(review({ comment: 'ok' })).field, 'comment');
  assert.equal(core.validate(review({ comment: 'x'.repeat(2001) })).field, 'comment');
  assert.equal(core.validate(review({ comment: 'x'.repeat(2000) })).ok, true);
  assert.equal(core.validate(review({ movieId: 'abc' })).field, 'movieId');
  assert.equal(core.validate(review({ mediaType: 'person' })).field, 'movieId');
  assert.equal(core.validate([]).ok, false);
  assert.equal(core.validate(review({ website: 'http://spam' })).spam, true);
});

test('a submission is stored in MongoDB, then emailed to the owner through Brevo', async () => {
  const collection = memoryCollection();
  const brevo = fakeBrevo();
  const broadcasts = [];
  const out = await core.submitReview({
    body: review({ name: 'Riya <b>', comment: 'Loved it & more', headline: 'Pure <i>cinema</i>', tags: ['acting', 'music'], spoiler: true }),
    ip: '1.1.1.1', limiter: core.createLimiter(),
    getCollection: async () => collection, broadcast: (key, m) => broadcasts.push({ key, m }), env: ENV, fetchImpl: brevo, log: quiet
  });

  assert.equal(out.status, 201);
  assert.equal(out.body.public, true);
  assert.equal(out.body.emailed, true);

  assert.equal(collection.docs.length, 1);
  const doc = collection.docs[0];
  assert.equal(doc.name, 'Riya <b>');
  assert.equal(doc.movieId, 550);
  assert.equal(doc.rating, 5);
  assert.equal(doc.comment, 'Loved it & more');
  assert.equal(doc.headline, 'Pure <i>cinema</i>');
  assert.deepEqual(doc.tags, ['acting', 'music']);
  assert.equal(doc.spoiler, true);
  assert.equal(doc.helpful, 0);
  assert.ok(doc.createdAt instanceof Date);

  assert.equal(brevo.calls.length, 1);
  const call = brevo.calls[0];
  assert.equal(call.url, 'https://api.brevo.com/v3/smtp/email');
  assert.equal(call.init.method, 'POST');
  assert.equal(call.init.headers['api-key'], 'test-brevo-key');
  assert.deepEqual(call.body.to, [{ email: 'owner@example.com' }]);
  assert.equal(call.body.sender.email, 'reviews@example.com');
  assert.match(call.body.subject, /5\/5 review for Fight Club by Riya <b>/);
  // Every detail is in the mail, and user text is escaped in the HTML part.
  assert.match(call.body.htmlContent, /Riya &lt;b&gt;/);
  assert.match(call.body.htmlContent, /movie 550/);
  assert.match(call.body.htmlContent, /5\/5/);
  assert.match(call.body.htmlContent, /Loved it &amp; more/);
  assert.match(call.body.htmlContent, /Pure &lt;i&gt;cinema&lt;\/i&gt;/);
  assert.match(call.body.htmlContent, /Acting, Music/);
  assert.doesNotMatch(call.body.htmlContent, /<b>Riya|<i>cinema/);
  for (const part of ['Name: Riya <b>', 'Movie ID: movie 550', 'Rating: 5/5', 'Loved it & more', 'Headline: Pure <i>cinema</i>', 'Highlights: Acting, Music', 'Spoilers: yes']) {
    assert.ok(call.body.textContent.includes(part), 'text email has ' + part);
  }

  assert.deepEqual(broadcasts.map(b => b.key), ['movie:550']);
  assert.equal(broadcasts[0].m.op, 'review');
  assert.equal(broadcasts[0].m.review.name, 'Riya <b>');
  assert.deepEqual(Object.keys(broadcasts[0].m.review).sort(),
    ['comment', 'createdAt', 'headline', 'helpful', 'id', 'mediaType', 'movieId', 'name', 'rating', 'spoiler', 'tags']);
});

test('1-3 star reviews are stored and emailed but never broadcast, listed or counted', async () => {
  const collection = memoryCollection();
  const brevo = fakeBrevo();
  const broadcasts = [];
  const submit = submitWith(collection, { brevo, broadcast: (key, m) => broadcasts.push(m.review.rating) });
  for (const rating of [1, 2, 3, 4, 5, 5]) {
    const out = await submit(review({ rating, tags: rating === 5 ? ['acting', 'story'] : ['acting'] }));
    assert.equal(out.status, 201);
    assert.equal(out.body.public, rating >= 4);
    assert.equal(out.body.review === undefined, rating < 4);
  }
  assert.equal(collection.docs.length, 6);
  assert.equal(brevo.calls.length, 6);
  assert.deepEqual(broadcasts, [4, 5, 5]);

  const listed = await core.getReviews({ params: new URLSearchParams('type=movie&id=550'), getCollection: async () => collection, log: quiet });
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.body.reviews.map(r => r.rating).sort(), [4, 5, 5]);
  assert.deepEqual(collection.finds.at(-1).rating, { $gte: 4 });
  assert.deepEqual(collection.finds.at(-1).hidden, { $ne: true });
  assert.deepEqual(listed.body.stats, {
    count: 3, average: 4.7, breakdown: { 5: 2, 4: 1 }, spoilerFree: 3, topId: '',
    tags: [{ tag: 'acting', count: 3 }, { tag: 'story', count: 2 }]
  });
});

test('a review the owner hides in MongoDB leaves the list and the totals', async () => {
  const collection = memoryCollection();
  const submit = submitWith(collection);
  await submit(review({ name: 'Kept' }));
  await submit(review({ name: 'Hidden', rating: 4 }));
  collection.docs[1].hidden = true;
  const listed = await core.getReviews({ params: new URLSearchParams('type=movie&id=550'), getCollection: async () => collection, log: quiet });
  assert.deepEqual(listed.body.reviews.map(r => r.name), ['Kept']);
  assert.equal(listed.body.stats.count, 1);
  assert.equal(listed.body.stats.breakdown[4], 0);
});

test('older documents without the new fields still list cleanly', () => {
  const pub = core.publicReview({ _id: 'x', movieId: 1, mediaType: 'movie', name: 'Old', rating: 5, comment: 'best', createdAt: new Date(0) });
  assert.equal(pub.headline, '');
  assert.deepEqual(pub.tags, []);
  assert.equal(pub.spoiler, false);
  assert.equal(pub.helpful, 0);
});

test('a failed email never fails a stored review; a failed database sends no email', async () => {
  const collection = memoryCollection();
  const failing = fakeBrevo(401);
  const out = await submitWith(collection, { brevo: failing })(review());
  assert.equal(out.status, 201);
  assert.equal(out.body.emailed, false);
  assert.equal(collection.docs.length, 1);

  const unconfigured = await submitWith(collection, { brevo: failing, env: {} })(review());
  assert.equal(unconfigured.status, 201);
  assert.equal(failing.calls.length, 1, 'no Brevo call without a key and owner address');

  const brevo = fakeBrevo();
  const down = await core.submitReview({
    body: review(), ip: 'c', limiter: core.createLimiter(), getCollection: async () => { throw new Error('ECONNREFUSED'); },
    broadcast() {}, env: ENV, fetchImpl: brevo, log: quiet
  });
  assert.equal(down.status, 503);
  assert.equal(brevo.calls.length, 0);
});

test('rate limit and honeypot', async () => {
  const collection = memoryCollection();
  const limiter = core.createLimiter();
  const send = body => core.submitReview({ body, ip: '9.9.9.9', limiter, getCollection: async () => collection, broadcast() {}, env: {}, log: quiet });
  assert.equal((await send(review({ website: 'bot' }))).status, 201);
  assert.equal(collection.docs.length, 0, 'honeypot stores nothing');
  for (let i = 0; i < 4; i++) assert.equal((await send(review())).status, 201);
  assert.equal((await send(review())).status, 429);
});

test('helpful: counted once per visitor, stored and pushed to the title', async () => {
  const collection = memoryCollection();
  await submitWith(collection)(review());
  await submitWith(collection)(review({ rating: 2, name: 'Low' }));
  const [good, low] = collection.docs.map(d => d._id);
  const guards = core.createGuards();
  const sent = [];
  const vote = (id, ip = '5.5.5.5') => core.markHelpful({
    body: { id }, ip, guards, getCollection: async () => collection, broadcast: (key, m) => sent.push({ key, m }), log: quiet
  });

  const first = await vote(good);
  assert.equal(first.status, 200);
  assert.equal(first.body.helpful, 1);
  assert.equal(collection.docs[0].helpful, 1);
  assert.deepEqual(sent, [{ key: 'movie:550', m: { op: 'helpful', id: good, helpful: 1 } }]);

  assert.equal((await vote(good)).status, 409, 'same visitor twice');
  assert.equal(collection.docs[0].helpful, 1);
  assert.equal((await vote(good, '6.6.6.6')).body.helpful, 2, 'another visitor counts');

  assert.equal((await vote(low)).status, 404, 'a private low rating cannot be voted on');
  assert.equal((await vote('not-an-id')).status, 400);
  assert.equal((await vote('f'.repeat(24))).status, 404);
});

test('report: counted on the document and emailed to the owner, once per visitor', async () => {
  const collection = memoryCollection();
  await submitWith(collection)(review({ name: 'Spoiler Guy', comment: 'The narrator is <script>' }));
  const id = collection.docs[0]._id;
  const guards = core.createGuards();
  const brevo = fakeBrevo();
  const report = (body, ip = '7.7.7.7') => core.reportReview({ body, ip, guards, getCollection: async () => collection, env: ENV, fetchImpl: brevo, log: quiet });

  assert.equal((await report({ id, reason: 'nope' })).body.field, 'reason');
  const out = await report({ id, reason: 'spoiler', note: 'Ruins the twist' });
  assert.equal(out.status, 200);
  assert.equal(collection.docs[0].reports, 1);
  assert.ok(collection.docs[0].lastReportedAt instanceof Date);
  assert.equal(brevo.calls.length, 1);
  const mail = brevo.calls[0].body;
  assert.deepEqual(mail.to, [{ email: 'owner@example.com' }]);
  assert.match(mail.subject, /Unmarked spoilers/);
  assert.match(mail.htmlContent, new RegExp(id));
  assert.match(mail.htmlContent, /Ruins the twist/);
  assert.match(mail.htmlContent, /&lt;script&gt;/);
  assert.match(mail.textContent, /hidden: true/);

  assert.equal((await report({ id, reason: 'spam' })).status, 200);
  assert.equal(brevo.calls.length, 1, 'a repeat report from the same visitor sends no second email');
  assert.equal(collection.docs[0].reports, 1);
  await report({ id, reason: 'spam' }, '8.8.8.8');
  assert.equal(collection.docs[0].reports, 2);
  assert.equal(brevo.calls.length, 2);
});

test('reviews.js highlight and report lists match the server', () => {
  const src = fs.readFileSync(__dirname + '/reviews.js', 'utf8');
  const list = name => {
    const block = new RegExp(name + ':\\s*\\[([\\s\\S]*?\\])\\]\\s*,').exec(src)[1];
    return Object.fromEntries([...block.matchAll(/\['(\w+)',\s*'([^']+)'\]/g)].map(m => [m[1], m[2]]));
  };
  assert.deepEqual(list('tags'), core.TAGS);
  assert.deepEqual(list('reasons'), core.REPORT_REASONS);
  assert.deepEqual(list('issueTags'), core.ISSUE_TAGS);
  assert.match(src, /minShown:\s*4,/);
  assert.match(src, new RegExp('issueMinText:\\s*' + core.ISSUE_MIN_TEXT + ','));
  assert.match(src, new RegExp('description:\\s*' + core.LIMITS.description + '\\b'));
});

/* ── Paging: thousands of reviews per title ── */

// 25 public reviews (5 and 4 stars, some spoilers, some tagged, varied votes) plus 3 private low ratings.
async function seeded() {
  const collection = memoryCollection();
  for (let i = 0; i < 25; i++) {
    await collection.insertOne({
      movieId: 550, mediaType: 'movie', title: 'Fight Club', name: 'R' + i, rating: i % 3 ? 5 : 4,
      headline: '', comment: 'Review number ' + i, spoiler: i % 5 === 0, tags: i % 4 ? [] : ['music'],
      helpful: i === 7 ? 9 : i % 6, createdAt: new Date(Date.UTC(2026, 0, 1) + i * 60000)
    });
  }
  for (let i = 0; i < 3; i++) {
    await collection.insertOne({ movieId: 550, mediaType: 'movie', name: 'Low' + i, rating: 2, comment: 'meh', helpful: 50, createdAt: new Date() });
  }
  return collection;
}
const page = (collection, query, cache) => core.getReviews({
  params: new URLSearchParams('type=movie&id=550&' + query), getCollection: async () => collection, cache, log: quiet
});

test('pageQuery clamps every parameter and falls back instead of failing', () => {
  const q = s => core.pageQuery(new URLSearchParams(s));
  assert.deepEqual(q(''), { sort: 'newest', filter: 'all', offset: 0, limit: core.PAGE_DEFAULT });
  assert.deepEqual(q('sort=helpful&filter=5&offset=20&limit=6'), { sort: 'helpful', filter: '5', offset: 20, limit: 6 });
  assert.equal(q('limit=500').limit, core.PAGE_MAX);
  assert.equal(q('limit=0').limit, 1);
  assert.equal(q('offset=99999999').offset, 0, 'non-numeric or huge offsets fall back to 0');
  assert.equal(q('offset=50000').offset, core.OFFSET_MAX);
  assert.equal(q('offset=-5').offset, 0);
  assert.equal(q('sort=$where').sort, 'newest');
  assert.equal(q('filter=3').filter, 'all', 'a private rating cannot be asked for');
  assert.equal(q('filter=tag:music').filter, 'tag:music');
  assert.equal(q('filter=tag:nope').filter, 'all');
  assert.equal(q('filter=nospoiler').filter, 'nospoiler');
});

test('the list is paged on the server: every public review exactly once, summary on the first page only', async () => {
  const collection = await seeded();
  const first = await page(collection, 'limit=10');
  assert.equal(first.status, 200);
  assert.equal(first.body.reviews.length, 10);
  assert.equal(first.body.next, 10);
  assert.equal(first.body.stats.count, 25);
  assert.equal(first.body.stats.spoilerFree, 20);
  assert.deepEqual(first.body.reviews.map(r => r.name).slice(0, 3), ['R24', 'R23', 'R22'], 'newest first');

  const second = await page(collection, 'limit=10&offset=10');
  assert.equal(second.body.next, 20);
  assert.equal(second.body.stats, undefined, 'later pages skip the summary');
  const last = await page(collection, 'limit=10&offset=20');
  assert.equal(last.body.reviews.length, 5);
  assert.equal(last.body.next, null, 'no next page past the end');

  const names = [...first.body.reviews, ...second.body.reviews, ...last.body.reviews].map(r => r.name);
  assert.equal(new Set(names).size, 25);
  assert.ok(names.every(n => n.startsWith('R')), 'no private low rating on any page');
});

test('sort and filter run in the database, not on the loaded page', async () => {
  const collection = await seeded();
  const helpful = await page(collection, 'sort=helpful&limit=3');
  assert.deepEqual(helpful.body.reviews.map(r => r.helpful), [9, 5, 5]);
  assert.equal(helpful.body.reviews[0].name, 'R7');
  assert.equal(helpful.body.stats.topId, helpful.body.reviews[0].id, 'the most helpful review is named in the summary');

  const rating = await page(collection, 'sort=rating&limit=20');
  assert.ok(rating.body.reviews.every((r, i, all) => i === 0 || all[i - 1].rating >= r.rating));

  const fours = await page(collection, 'filter=4&limit=20');
  assert.equal(fours.body.reviews.length, 9);
  assert.ok(fours.body.reviews.every(r => r.rating === 4));
  assert.deepEqual(collection.finds.at(-1).rating, 4);

  const clean = await page(collection, 'filter=nospoiler&limit=20&offset=0');
  assert.equal(clean.body.reviews.length, 20);
  assert.ok(clean.body.reviews.every(r => !r.spoiler));

  const music = await page(collection, 'filter=tag:music&limit=20');
  assert.equal(music.body.reviews.length, 7);
  assert.ok(music.body.reviews.every(r => r.tags.includes('music')));
  assert.equal(music.body.filter, 'tag:music');
});

test('the rating summary is cached per title and dropped when a public review arrives', async () => {
  const collection = await seeded();
  const cache = new core.StatsCache();
  await page(collection, '', cache);
  await page(collection, 'filter=5', cache);
  await page(collection, 'sort=helpful', cache);
  assert.equal(collection.aggregates, 1, 'three first pages, one aggregation');

  // A private 2-star review changes nothing public, so the cache stays.
  const submit = body => core.submitReview({
    body, ip: Math.random().toString(), limiter: core.createLimiter(), getCollection: async () => collection,
    broadcast() {}, cache, env: {}, log: quiet
  });
  await submit(review({ rating: 2 }));
  assert.equal((await page(collection, '', cache)).body.stats.count, 25);
  assert.equal(collection.aggregates, 1);

  await submit(review({ rating: 5 }));
  assert.equal((await page(collection, '', cache)).body.stats.count, 26, 'a new public review is counted at once');
  assert.equal(collection.aggregates, 2);

  // Expires on its own, and stays bounded.
  const small = new core.StatsCache(1000, 2);
  small.set('a', 1, 0);
  assert.equal(small.get('a', 999), 1);
  assert.equal(small.get('a', 1000), null);
  small.set('a', 1, 0); small.set('b', 2, 0); small.set('c', 3, 0);
  assert.equal(small.items.size, 2);
  assert.equal(small.get('a', 1), null, 'the oldest entry is evicted first');
});

test('Node: the list route passes sort, filter, offset and limit through', async () => {
  const collection = await seeded();
  const app = await startNode(collection, fakeBrevo());
  try {
    const res = await fetch(app.origin + '/api/reviews?type=movie&id=550&sort=helpful&filter=5&offset=1&limit=2');
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.reviews.length, 2);
    assert.ok(body.reviews.every(r => r.rating === 5));
    assert.equal(body.sort, 'helpful');
    assert.equal(body.next, 3);
    assert.equal(body.stats, undefined);
  } finally {
    await app.close();
  }
});

/* ── Website issues: emailed, never stored ── */

const issue = (over = {}) => ({
  movieId: 550, mediaType: 'movie', title: 'Fight Club', name: 'Afzal', issues: ['playback', 'lag'],
  description: 'Server 2 shows a black screen.',
  context: { page: '/movie/550-fight-club', viewport: '390 x 844', connection: 'Online, 4g', bogus: 'dropped' },
  ...over
});
const sendIssueWith = (extra = {}) => core.submitIssue({
  body: extra.body, ip: extra.ip || Math.random().toString(), agent: extra.agent, limiter: extra.limiter || core.createLimiter(),
  env: extra.env || ENV, fetchImpl: extra.brevo || fakeBrevo(), log: quiet
});

test('validateIssue: a picked type or a description is required; unknown keys are dropped', () => {
  const ok = core.validateIssue(issue({ issues: ['lag', 'lag', 'nope', 'server'], name: '  Riya  ', description: ' Buffers\r\n\r\n\r\nevery minute ' }), 'Mozilla/5.0 Test');
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.issue, {
    issues: ['lag', 'server'], description: 'Buffers\n\nevery minute', name: 'Riya',
    movieId: 550, mediaType: 'movie', title: 'Fight Club',
    context: { page: '/movie/550-fight-club', viewport: '390 x 844', connection: 'Online, 4g' },
    agent: 'Mozilla/5.0 Test'
  });
  // A type alone is enough; so is a description alone.
  assert.equal(core.validateIssue(issue({ description: '' })).ok, true);
  assert.equal(core.validateIssue(issue({ issues: [], description: 'The search box does nothing.' })).ok, true);
  // Neither, or a description too short to mean anything.
  assert.equal(core.validateIssue(issue({ issues: [], description: '' })).field, 'description');
  assert.equal(core.validateIssue(issue({ issues: ['bogus'], description: 'broken' })).field, 'description');
  assert.equal(core.validateIssue(issue({ description: 'x'.repeat(2001) })).field, 'description');
  // Name is optional but bounded; the title is optional context.
  assert.equal(core.validateIssue(issue({ name: '' })).ok, true);
  assert.equal(core.validateIssue(issue({ name: 'x'.repeat(41) })).field, 'name');
  const noTitle = core.validateIssue(issue({ movieId: 'abc', title: 'Ignored' }));
  assert.equal(noTitle.ok, true);
  assert.equal(noTitle.issue.movieId, null);
  assert.equal(noTitle.issue.title, '');
  assert.equal(core.validateIssue(issue({ context: 'nope' })).issue.context.page, undefined);
  assert.equal(core.validateIssue(issue({ website: 'http://spam' })).spam, true);
  assert.equal(core.validateIssue([]).ok, false);
});

test('a website issue is emailed to the owner with tags, text and context, and never stored', async () => {
  const collection = memoryCollection();
  const brevo = fakeBrevo();
  const out = await core.submitIssue({
    body: issue({ name: 'Riya <b>', description: 'Player <script> freezes\nat 10:02' }), ip: '3.3.3.3', agent: 'Mozilla/5.0 (Linux; Android 14)',
    limiter: core.createLimiter(), env: ENV, fetchImpl: brevo, log: quiet
  });
  assert.equal(out.status, 201);
  assert.equal(out.body.ok, true);
  assert.equal(collection.docs.length, 0);
  assert.equal(brevo.calls.length, 1);
  const mail = brevo.calls[0].body;
  assert.equal(brevo.calls[0].url, 'https://api.brevo.com/v3/smtp/email');
  assert.deepEqual(mail.to, [{ email: 'owner@example.com' }]);
  assert.equal(mail.subject, '🛠️ Website issue: Movie Not Playing, Lag / Buffering on Fight Club');
  for (const part of ['Movie Not Playing, Lag / Buffering', 'Player &lt;script&gt; freezes<br>at 10:02', 'Riya &lt;b&gt;',
    'Fight Club (movie 550)', '/movie/550-fight-club', '390 x 844', 'Online, 4g', 'Mozilla/5.0 (Linux; Android 14)']) {
    assert.ok(mail.htmlContent.includes(part), 'html email has ' + part);
  }
  assert.doesNotMatch(mail.htmlContent, /<script>|<b>Riya|dropped/);
  for (const part of ['Issue: Movie Not Playing, Lag / Buffering', 'Player <script> freezes\nat 10:02', 'From: Riya <b>',
    'Page: /movie/550-fight-club', 'Viewport: 390 x 844', 'Connection: Online, 4g', 'Browser: Mozilla/5.0 (Linux; Android 14)',
    'https://moviezone.dev/movie/550']) {
    assert.ok(mail.textContent.includes(part), 'text email has ' + part);
  }

  const bare = fakeBrevo();
  await sendIssueWith({ body: issue({ issues: [], name: '', movieId: undefined, description: 'Search shows nothing at all.' }), brevo: bare });
  assert.equal(bare.calls[0].body.subject, '🛠️ Website issue: Other issue');
  assert.match(bare.calls[0].body.textContent, /From: anonymous visitor/);
  assert.match(bare.calls[0].body.htmlContent, /Open MovieZone/);
});

test('website issue: the email is the only record, so a failed or unconfigured send fails the submission', async () => {
  assert.equal((await sendIssueWith({ body: issue(), brevo: fakeBrevo(401) })).status, 503);
  const brevo = fakeBrevo();
  assert.equal((await sendIssueWith({ body: issue(), env: {}, brevo })).status, 503);
  assert.equal(brevo.calls.length, 0);

  const bad = await sendIssueWith({ body: issue({ issues: [], description: '' }), brevo });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.field, 'description');
  assert.equal(brevo.calls.length, 0);

  // Honeypot and rate limit, per visitor address.
  const limiter = core.createLimiter();
  const spam = await sendIssueWith({ body: issue({ website: 'bot' }), ip: '4.4.4.4', limiter, brevo });
  assert.equal(spam.status, 201);
  assert.equal(brevo.calls.length, 0, 'honeypot sends nothing');
  for (let i = 0; i < 4; i++) assert.equal((await sendIssueWith({ body: issue(), ip: '4.4.4.4', limiter, brevo })).status, 201);
  assert.equal((await sendIssueWith({ body: issue(), ip: '4.4.4.4', limiter, brevo })).status, 429);
  assert.equal(brevo.calls.length, 4);
});

/* ── review-node: real HTTP + WebSocket ── */

async function startNode(collection, brevo) {
  const app = express();
  app.use(express.json({ limit: '100kb' }));
  const reviews = registerReviewRoutes(app, { getDatabase: async () => ({ collection: () => collection }), env: ENV, fetchImpl: brevo, log: quiet });
  const server = http.createServer(app);
  const stop = reviews.attach(server);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  return {
    origin,
    close: () => { stop(); return new Promise(resolve => server.close(resolve)); }
  };
}

function openLive(origin, query, from = origin) {
  const ws = new WebSocket(origin.replace('http', 'ws') + '/api/reviews/live?' + query, { origin: from });
  ws.messages = [];
  ws.on('message', data => ws.messages.push(JSON.parse(String(data))));
  ws.of = op => ws.messages.filter(m => m.op === op);
  return new Promise((resolve, reject) => {
    ws.once('open', () => resolve(ws));
    ws.once('unexpected-response', (req, res) => reject(new Error('HTTP ' + res.statusCode)));
    ws.once('error', reject);
  });
}

const post = (origin, body, path = '/api/reviews', from = origin) => fetch(origin + path, {
  method: 'POST', headers: { 'content-type': 'application/json', origin: from }, body: JSON.stringify(body)
});
const waitFor = async (check, ms = 2000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise(r => setTimeout(r, 10));
  }
};

test('Node: reviews, helpful votes and viewer counts reach open viewers of that title live', async () => {
  const collection = memoryCollection();
  const brevo = fakeBrevo();
  const app = await startNode(collection, brevo);
  try {
    const viewer = await openLive(app.origin, 'type=movie&id=550');
    await waitFor(() => viewer.of('presence').length === 1);
    assert.equal(viewer.of('presence')[0].count, 1);
    const second = await openLive(app.origin, 'type=movie&id=550');
    const other = await openLive(app.origin, 'type=movie&id=551');
    await waitFor(() => viewer.of('presence').length === 2);
    assert.equal(viewer.of('presence')[1].count, 2, 'a second viewer of the same title is announced');

    const good = await post(app.origin, review({ name: 'Kabir', rating: 5, headline: 'Wow' }));
    assert.equal(good.status, 201);
    await waitFor(() => viewer.of('review').length === 1);
    assert.equal(viewer.of('review')[0].review.name, 'Kabir');
    assert.equal(viewer.of('review')[0].review.headline, 'Wow');

    const low = await post(app.origin, review({ name: 'Meera', rating: 2 }));
    assert.equal(low.status, 201);
    assert.equal((await low.json()).public, false);

    const id = viewer.of('review')[0].review.id;
    const vote = await post(app.origin, { id }, core.HELPFUL_PATH);
    assert.equal(vote.status, 200);
    await waitFor(() => second.of('helpful').length === 1);
    assert.deepEqual(second.of('helpful')[0], { op: 'helpful', id, helpful: 1 });

    const report = await post(app.origin, { id, reason: 'spam' }, core.REPORT_PATH);
    assert.equal(report.status, 200);

    await new Promise(r => setTimeout(r, 150));
    assert.equal(viewer.of('review').length, 1, 'a 2 star review is not pushed');
    assert.equal(other.of('review').length + other.of('helpful').length, 0, 'viewers of another title get nothing');

    const list = await (await fetch(app.origin + '/api/reviews?type=movie&id=550')).json();
    assert.deepEqual(list.reviews.map(r => r.name), ['Kabir']);
    assert.equal(list.reviews[0].helpful, 1);
    assert.equal(list.stats.count, 1);
    assert.deepEqual(collection.docs.map(d => d.name), ['Kabir', 'Meera'], 'both are in MongoDB');
    assert.equal(brevo.calls.length, 3, 'two reviews and one report were emailed');

    second.close();
    await waitFor(() => viewer.of('presence').length === 3);
    assert.equal(viewer.of('presence')[2].count, 1, 'a viewer leaving is announced');
    viewer.close();
    other.close();
  } finally {
    await app.close();
  }
});

test('Node: another site cannot write or open the live socket', async () => {
  const collection = memoryCollection();
  const app = await startNode(collection, fakeBrevo());
  try {
    assert.equal((await post(app.origin, review(), '/api/reviews', 'https://evil.example')).status, 403);
    assert.equal((await post(app.origin, issue(), core.ISSUE_PATH, 'https://evil.example')).status, 403);
    assert.equal((await post(app.origin, { id: 'a'.repeat(24) }, core.HELPFUL_PATH, 'https://evil.example')).status, 403);
    assert.equal((await post(app.origin, { id: 'a'.repeat(24), reason: 'spam' }, core.REPORT_PATH, 'https://evil.example')).status, 403);
    assert.equal(collection.docs.length, 0);
    await assert.rejects(openLive(app.origin, 'type=movie&id=550', 'https://evil.example'), /403/);
    await assert.rejects(openLive(app.origin, 'type=movie&id=abc'), /403/);
    const bad = await post(app.origin, review({ rating: 9 }));
    assert.equal(bad.status, 400);
    assert.equal((await bad.json()).field, 'rating');
  } finally {
    await app.close();
  }
});

/* ── review-hub: the Worker Durable Object ── */

test('Node: a website issue is emailed through the real route and never reaches the list or the database', async () => {
  const collection = memoryCollection();
  const brevo = fakeBrevo();
  const app = await startNode(collection, brevo);
  try {
    const viewer = await openLive(app.origin, 'type=movie&id=550');
    const res = await fetch(app.origin + core.ISSUE_PATH, {
      method: 'POST', headers: { 'content-type': 'application/json', origin: app.origin, 'user-agent': 'NodeTestAgent/1' }, body: JSON.stringify(issue())
    });
    assert.equal(res.status, 201);
    assert.equal(brevo.calls.length, 1);
    assert.match(brevo.calls[0].body.textContent, /Browser: NodeTestAgent\/1/);
    assert.equal(collection.docs.length, 0);
    const list = await (await fetch(app.origin + '/api/reviews?type=movie&id=550')).json();
    assert.equal(list.reviews.length, 0);
    await new Promise(r => setTimeout(r, 100));
    assert.equal(viewer.of('review').length, 0, 'an issue is never broadcast');
    viewer.close();
  } finally {
    await app.close();
  }
});

function hubWith(collection) {
  const sent = { 'movie:550': [], 'movie:551': [] };
  const socket = list => ({ readyState: 1, send: text => list.push(JSON.parse(text)) });
  const sockets = { 'movie:550': [socket(sent['movie:550'])], 'movie:551': [socket(sent['movie:551'])] };
  const state = { getWebSockets: tag => sockets[tag] || [], getTags: ws => Object.keys(sockets).filter(k => sockets[k].includes(ws)) };
  const hub = new ReviewHub(state, ENV);
  hub.collection = async () => collection;
  return { hub, sent, sockets };
}

test('Worker hub: routes submit, list, helpful and report; broadcasts to the title tag only', async (t) => {
  const brevo = fakeBrevo();
  t.mock.method(globalThis, 'fetch', brevo);
  const collection = memoryCollection();
  const { hub, sent, sockets } = hubWith(collection);
  const req = (body, path = '/api/reviews') => new Request('https://moviezone.dev' + path, {
    method: 'POST', headers: { 'content-type': 'application/json', 'CF-Connecting-IP': '2.2.2.2' }, body
  });

  const res = await hub.fetch(req(JSON.stringify(review({ name: 'Zoya', rating: 4, tags: ['music'] }))));
  assert.equal(res.status, 201);
  assert.equal(collection.docs[0].name, 'Zoya');
  assert.equal(brevo.calls.length, 1);
  assert.deepEqual(sent['movie:550'].map(m => m.review.name), ['Zoya']);
  assert.equal(sent['movie:551'].length, 0);

  const big = await hub.fetch(req(JSON.stringify(review({ comment: 'x'.repeat(17000) }))));
  assert.equal(big.status, 413);
  assert.equal((await hub.fetch(req('{nope'))).status, 400);

  const id = collection.docs[0]._id;
  const vote = await hub.fetch(req(JSON.stringify({ id }), core.HELPFUL_PATH));
  assert.equal(vote.status, 200);
  assert.deepEqual(sent['movie:550'].at(-1), { op: 'helpful', id, helpful: 1 });
  const report = await hub.fetch(req(JSON.stringify({ id, reason: 'offensive' }), core.REPORT_PATH));
  assert.equal(report.status, 200);
  assert.equal(brevo.calls.length, 2);
  assert.equal((await hub.fetch(req('{}', '/api/reviews/nope'))).status, 404);

  const docs = collection.docs.length;
  const sentBefore = sent['movie:550'].length;
  const filed = await hub.fetch(req(JSON.stringify(issue({ issues: ['server'] })), core.ISSUE_PATH));
  assert.equal(filed.status, 201);
  assert.equal(brevo.calls.length, 3);
  assert.match(brevo.calls[2].body.subject, /Website issue: Server Down on Fight Club/);
  assert.equal(collection.docs.length, docs, 'an issue is not stored');
  assert.equal(sent['movie:550'].length, sentBefore, 'an issue is not broadcast');

  const list = await hub.fetch(new Request('https://moviezone.dev/api/reviews?type=movie&id=550'));
  const body = await list.json();
  assert.deepEqual(body.reviews.map(r => r.name), ['Zoya']);
  assert.deepEqual(body.stats.breakdown, { 5: 0, 4: 1 });

  // A closing socket is left out of the count sent to the others.
  const leaving = { readyState: 1, send() { throw new Error('closed'); } };
  sockets['movie:550'].push(leaving);
  hub.webSocketClose(Object.assign(leaving, { close() {} }));
  assert.deepEqual(sent['movie:550'].at(-1), { op: 'presence', count: 1 });
});
