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
 *  find() filter so a test can prove the 4-5 star filter runs in the database. */
function memoryCollection() {
  const docs = [];
  const finds = [];
  let next = 0;
  const matches = (d, filter) => {
    if (filter._id && String(d._id) !== String(filter._id)) return false;
    if (filter.mediaType && d.mediaType !== filter.mediaType) return false;
    if (filter.movieId && d.movieId !== filter.movieId) return false;
    if (filter.rating && !(d.rating >= filter.rating.$gte)) return false;
    if (filter.hidden && filter.hidden.$ne === true && d.hidden === true) return false;
    return true;
  };
  return {
    docs,
    finds,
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
      const rows = docs.filter(d => matches(d, pipeline[0].$match));
      const ratings = {};
      const tags = {};
      for (const d of rows) {
        ratings[d.rating] = (ratings[d.rating] || 0) + 1;
        for (const t of d.tags || []) tags[t] = (tags[t] || 0) + 1;
      }
      const out = {
        ratings: Object.entries(ratings).map(([k, n]) => ({ _id: Number(k), n })),
        tags: Object.entries(tags).map(([k, n]) => ({ _id: k, n })).sort((a, b) => b.n - a.n)
      };
      return { toArray: async () => [out] };
    },
    find(filter, options = {}) {
      finds.push(filter);
      let rows = docs.filter(d => matches(d, filter));
      const keep = Object.keys(options.projection || {});
      const cursor = {
        sort() { rows = rows.slice().sort((a, b) => b.createdAt - a.createdAt); return cursor; },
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
    count: 3, average: 4.7, breakdown: { 5: 2, 4: 1 },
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
  assert.match(src, /minShown:\s*4,/);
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
