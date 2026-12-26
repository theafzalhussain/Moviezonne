'use strict';
/*  Title reviews, shared by server.js (Express + ws) and the Worker's ReviewHub
 *  Durable Object so both runtimes validate, store, email and broadcast a
 *  review the same way.
 *
 *  A review is anonymous: no login, only a self-chosen display name. Each one is
 *  stored in MongoDB (moviezone.reviews) and emailed to the site owner through
 *  Brevo. Only 4 and 5 star reviews are ever listed or broadcast publicly. Lower
 *  ratings reach the owner's inbox and the database, never another visitor.
 *
 *  A stored review:
 *    { movieId, mediaType, title, name, rating, headline, comment, spoiler,
 *      tags, helpful, reports, hidden, createdAt }
 *  Moderation: set `hidden: true` on a document in MongoDB to take it off the
 *  site without deleting it. Report emails include the document id.
 *
 *  Configuration (server .env or `wrangler secret put`):
 *    MONGODB_URI           the same cluster the push layer uses
 *    BREVO_API_KEY         Brevo -> SMTP & API -> API keys
 *    REVIEW_NOTIFY_EMAIL   where review emails go (comma-separated for several)
 *    BREVO_SENDER_EMAIL    optional, a sender verified in Brevo. Defaults to the
 *                          first REVIEW_NOTIFY_EMAIL address.
 *    BREVO_SENDER_NAME     optional, defaults to "MovieZone Reviews"
 */

const DB_NAME = 'moviezone';
const COLLECTION = 'reviews';
const LIVE_PATH = '/api/reviews/live';
const HELPFUL_PATH = '/api/reviews/helpful';
const REPORT_PATH = '/api/reviews/report';
const PUBLIC_MIN_RATING = 4;
const LIST_LIMIT = 100;
const LIMITS = { name: 40, headline: 100, comment: 2000, title: 200, note: 300 };
// Request bodies above this are refused before parsing (worker.js and review-hub.js).
const MAX_BODY = 16384;
/*  "What stood out?" highlights. reviews.js carries the same keys and labels;
 *  reviews.test.js fails if the two lists drift apart. */
const TAGS = {
  story: 'Story', acting: 'Acting', direction: 'Direction', music: 'Music',
  visuals: 'Visuals', action: 'Action', emotional: 'Emotional', rewatch: 'Rewatchable'
};
const MAX_TAGS = 4;
const REPORT_REASONS = {
  spoiler: 'Unmarked spoilers', offensive: 'Offensive or hateful', spam: 'Spam or advertising', other: 'Something else'
};
const SITE_URL = 'https://moviezone.dev';
const BREVO_URL = 'https://api.brevo.com/v3/smtp/email';

// Strip control and bidi-override characters. Comments keep their line breaks.
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u200b\u202a-\u202e\u2066-\u2069]/g;
const chars = value => [...value].length;
const has = (object, key) => typeof key === 'string' && Object.prototype.hasOwnProperty.call(object, key);
function cleanLine(value) {
  return typeof value === 'string' ? value.replace(CONTROL, '').replace(/\s+/g, ' ').trim() : '';
}
function cleanText(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/\r\n?/g, '\n').replace(CONTROL, '').replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n').trim();
}

function mediaKey(type, id) {
  const n = typeof id === 'string' && /^\d{1,10}$/.test(id) ? Number(id) : id;
  if (!Number.isSafeInteger(n) || n < 1 || n > 2147483647) return null;
  if (type !== 'movie' && type !== 'tv') return null;
  return { mediaType: type, movieId: n, key: type + ':' + n };
}
const roomKey = params => mediaKey(params.get('type') || 'movie', params.get('id'))?.key || '';

/*  Review ids are MongoDB ObjectIds. `mongodb` is required here, on use, so the
 *  Worker never loads the driver outside the ReviewHub object. */
const OBJECT_ID = /^[a-f0-9]{24}$/i;
function objectId(value) {
  if (typeof value !== 'string' || !OBJECT_ID.test(value)) return null;
  const { ObjectId } = require('mongodb');
  return new ObjectId(value.toLowerCase());
}
// Driver 6+ returns the document; older drivers wrap it in { value, ok }.
const unwrap = res => (res && typeof res === 'object' && 'ok' in res && 'value' in res ? res.value : res);

/*  Returns { ok, review } or { ok:false, status, error, field }. `spam` marks a
 *  filled honeypot: the caller answers as if it succeeded and stores nothing. */
function validate(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, status: 400, error: 'Send the review as JSON.' };
  }
  if (typeof body.website === 'string' && body.website.trim()) return { ok: true, spam: true };
  const media = mediaKey(body.mediaType || 'movie', body.movieId);
  if (!media) return { ok: false, status: 400, field: 'movieId', error: 'Unknown title.' };
  const rating = typeof body.rating === 'string' && /^[1-5]$/.test(body.rating) ? Number(body.rating) : body.rating;
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
    return { ok: false, status: 400, field: 'rating', error: 'Choose a rating from 1 to 5 stars.' };
  }
  const name = cleanLine(body.name);
  if (chars(name) < 2) return { ok: false, status: 400, field: 'name', error: 'Enter your name (at least 2 characters).' };
  if (chars(name) > LIMITS.name) return { ok: false, status: 400, field: 'name', error: 'Keep your name under ' + LIMITS.name + ' characters.' };
  const headline = cleanLine(body.headline);
  if (chars(headline) > LIMITS.headline) {
    return { ok: false, status: 400, field: 'headline', error: 'Keep the headline under ' + LIMITS.headline + ' characters.' };
  }
  const comment = cleanText(body.comment);
  if (chars(comment) < 3) return { ok: false, status: 400, field: 'comment', error: 'Write a few words about the title.' };
  if (chars(comment) > LIMITS.comment) {
    return { ok: false, status: 400, field: 'comment', error: 'Keep your review under ' + LIMITS.comment + ' characters.' };
  }
  const tags = Array.isArray(body.tags) ? [...new Set(body.tags.filter(t => has(TAGS, t)))].slice(0, MAX_TAGS) : [];
  const title = [...cleanLine(body.title)].slice(0, LIMITS.title).join('');
  return {
    ok: true,
    review: { movieId: media.movieId, mediaType: media.mediaType, title, name, rating, headline, comment, spoiler: body.spoiler === true, tags }
  };
}

function publicReview(doc) {
  return {
    id: String(doc._id),
    movieId: doc.movieId,
    mediaType: doc.mediaType,
    name: doc.name,
    rating: doc.rating,
    headline: typeof doc.headline === 'string' ? doc.headline : '',
    comment: doc.comment,
    spoiler: doc.spoiler === true,
    tags: Array.isArray(doc.tags) ? doc.tags.filter(t => has(TAGS, t)) : [],
    helpful: Number.isSafeInteger(doc.helpful) && doc.helpful > 0 ? doc.helpful : 0,
    createdAt: new Date(doc.createdAt).toISOString()
  };
}

const publicFilter = key => ({
  mediaType: key.mediaType, movieId: key.movieId, rating: { $gte: PUBLIC_MIN_RATING }, hidden: { $ne: true }
});

// Index for the only query the site runs: one title's public reviews, newest first.
function ensureIndexes(collection) {
  return collection.createIndex({ mediaType: 1, movieId: 1, rating: 1, createdAt: -1 }, { name: 'title_public_newest' });
}

async function listReviews(collection, key) {
  const docs = await collection
    .find(publicFilter(key), {
      projection: { name: 1, rating: 1, headline: 1, comment: 1, spoiler: 1, tags: 1, helpful: 1, createdAt: 1, movieId: 1, mediaType: 1 }
    })
    .sort({ createdAt: -1 })
    .limit(LIST_LIMIT)
    .toArray();
  return docs.map(publicReview);
}

/*  Totals over every public review of the title, not just the listed page:
 *  how many there are, the 5 and 4 star split, their average and the most
 *  mentioned highlights. */
async function reviewStats(collection, key) {
  const [facet] = await collection.aggregate([
    { $match: publicFilter(key) },
    {
      $facet: {
        ratings: [{ $group: { _id: '$rating', n: { $sum: 1 } } }],
        tags: [{ $unwind: '$tags' }, { $group: { _id: '$tags', n: { $sum: 1 } } }, { $sort: { n: -1, _id: 1 } }, { $limit: 8 }]
      }
    }
  ]).toArray();
  const breakdown = { 5: 0, 4: 0 };
  for (const row of (facet && facet.ratings) || []) if (row._id === 5 || row._id === 4) breakdown[row._id] = row.n;
  const count = breakdown[5] + breakdown[4];
  return {
    count,
    average: count ? Math.round(((5 * breakdown[5] + 4 * breakdown[4]) / count) * 10) / 10 : 0,
    breakdown,
    tags: ((facet && facet.tags) || []).filter(t => has(TAGS, t._id)).map(t => ({ tag: t._id, count: t.n }))
  };
}

/*  Fixed-window counter per key. Bounded: the map is pruned once it grows past
 *  `max` entries so a flood of new addresses cannot exhaust memory. */
class RateLimiter {
  constructor(limit, windowMs, max = 10000) {
    this.limit = limit;
    this.windowMs = windowMs;
    this.max = max;
    this.hits = new Map();
  }
  allow(key, now = Date.now()) {
    let entry = this.hits.get(key);
    if (!entry || now - entry.start >= this.windowMs) {
      if (this.hits.size >= this.max) {
        for (const [k, v] of this.hits) if (now - v.start >= this.windowMs) this.hits.delete(k);
        if (this.hits.size >= this.max) this.hits.delete(this.hits.keys().next().value);
      }
      entry = { start: now, count: 0 };
      this.hits.set(key, entry);
    }
    entry.count += 1;
    return entry.count <= this.limit;
  }
}

// Remembers recent (address, review) pairs so one visitor counts once. Oldest out first.
class RecentSet {
  constructor(max = 20000) {
    this.max = max;
    this.items = new Set();
  }
  has(key) { return this.items.has(key); }
  add(key) {
    if (this.items.size >= this.max) this.items.delete(this.items.values().next().value);
    this.items.add(key);
  }
}

// Five reviews per visitor address per ten minutes is plenty for a person.
const createLimiter = () => new RateLimiter(5, 10 * 60 * 1000);
const createGuards = () => ({
  submit: createLimiter(),
  vote: new RateLimiter(60, 10 * 60 * 1000),
  report: new RateLimiter(5, 10 * 60 * 1000),
  voted: new RecentSet(),
  reported: new RecentSet()
});

/* ── Email ── */

const escapeHtml = value => String(value).replace(/[&<>"']/g, c =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const EMAIL = /^[^\s@,;<>"]+@[^\s@,;<>"]+\.[^\s@,;<>"]+$/;
const addresses = value => String(value || '').split(',').map(s => s.trim()).filter(s => EMAIL.test(s));
const titleUrl = review => SITE_URL + '/' + review.mediaType + '/' + review.movieId;
const titleLabel = review => review.title || (review.mediaType === 'tv' ? 'Series' : 'Movie') + ' #' + review.movieId;
const utc = date => date.toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
const tagLabels = tags => (Array.isArray(tags) ? tags.filter(t => has(TAGS, t)).map(t => TAGS[t]) : []);
const starText = rating => '★'.repeat(rating) + '☆'.repeat(5 - rating);

function emailLayout(heading, rows, link) {
  const row = ([k, v]) => '<tr><td style="padding:8px 12px;color:#8a8799;font:600 13px Arial,sans-serif;vertical-align:top;white-space:nowrap">' +
    k + '</td><td style="padding:8px 12px;color:#17151f;font:15px Arial,sans-serif">' + v + '</td></tr>';
  return '<!doctype html><html><body style="margin:0;background:#f4f2ee;padding:24px">' +
    '<table role="presentation" style="max-width:560px;margin:auto;background:#fff;border-radius:14px;border:1px solid #e6e1d6;border-collapse:separate;width:100%">' +
    '<tr><td colspan="2" style="padding:18px 12px 6px;font:700 18px Arial,sans-serif;color:#17151f">' + heading + '</td></tr>' +
    rows.map(row).join('') +
    '<tr><td colspan="2" style="padding:14px 12px 18px"><a href="' + escapeHtml(link) +
    '" style="color:#a66f0f;font:600 14px Arial,sans-serif">Open the title page</a></td></tr>' +
    '</table></body></html>';
}

function reviewEmail(review, createdAt = new Date()) {
  const label = titleLabel(review);
  const tags = tagLabels(review.tags);
  const subject = '⭐ ' + review.rating + '/5 review for ' + label + ' by ' + review.name;
  const rows = [
    ['Name', escapeHtml(review.name)],
    ['Title', escapeHtml(label)],
    ['Movie ID', escapeHtml(review.mediaType + ' ' + review.movieId)],
    ['Rating', '<span style="color:#d69a1f;font-size:18px;letter-spacing:2px">' + starText(review.rating) + '</span> ' + review.rating + '/5']
  ];
  if (review.headline) rows.push(['Headline', '<b>' + escapeHtml(review.headline) + '</b>']);
  rows.push(['Comment', escapeHtml(review.comment).replace(/\n/g, '<br>')]);
  if (tags.length) rows.push(['Highlights', escapeHtml(tags.join(', '))]);
  rows.push(['Spoilers', review.spoiler ? 'Marked as containing spoilers' : 'No']);
  rows.push(['Submitted', escapeHtml(utc(createdAt))]);
  rows.push(['Public', review.rating >= PUBLIC_MIN_RATING ? 'Yes, shown on the title page' : 'No, below 4 stars']);
  const text = [
    'New review on MovieZone',
    '',
    'Name: ' + review.name,
    'Title: ' + label,
    'Movie ID: ' + review.mediaType + ' ' + review.movieId,
    'Rating: ' + review.rating + '/5',
    review.headline ? 'Headline: ' + review.headline : null,
    'Comment:',
    review.comment,
    '',
    tags.length ? 'Highlights: ' + tags.join(', ') : null,
    'Spoilers: ' + (review.spoiler ? 'yes' : 'no'),
    'Submitted: ' + utc(createdAt),
    'Public: ' + (review.rating >= PUBLIC_MIN_RATING ? 'yes' : 'no, below 4 stars'),
    titleUrl(review)
  ].filter(line => line !== null).join('\n');
  return { subject, html: emailLayout('New review on MovieZone', rows, titleUrl(review)), text };
}

function reportEmail(doc, reason, note, now = new Date()) {
  const label = titleLabel(doc);
  const id = String(doc._id);
  const subject = '🚩 Review reported (' + REPORT_REASONS[reason] + ') on ' + label;
  const rows = [
    ['Reason', '<b>' + escapeHtml(REPORT_REASONS[reason]) + '</b>'],
    ['Note', note ? escapeHtml(note).replace(/\n/g, '<br>') : '<span style="color:#8a8799">None</span>'],
    ['Reports', escapeHtml(String(doc.reports || 1)) + ' in total'],
    ['Title', escapeHtml(label + ' (' + doc.mediaType + ' ' + doc.movieId + ')')],
    ['Reviewer', escapeHtml(doc.name)],
    ['Rating', starText(doc.rating) + ' ' + doc.rating + '/5'],
    ['Headline', doc.headline ? escapeHtml(doc.headline) : '<span style="color:#8a8799">None</span>'],
    ['Review', escapeHtml(doc.comment).replace(/\n/g, '<br>')],
    ['Document', '<code>' + escapeHtml(id) + '</code> in moviezone.reviews'],
    ['To hide it', 'Set <code>hidden: true</code> on that document'],
    ['Reported', escapeHtml(utc(now))]
  ];
  const text = [
    'A review was reported on MovieZone',
    '',
    'Reason: ' + REPORT_REASONS[reason],
    'Note: ' + (note || 'none'),
    'Reports: ' + (doc.reports || 1),
    'Title: ' + label + ' (' + doc.mediaType + ' ' + doc.movieId + ')',
    'Reviewer: ' + doc.name,
    'Rating: ' + doc.rating + '/5',
    'Headline: ' + (doc.headline || 'none'),
    'Review:',
    doc.comment,
    '',
    'Document: ' + id + ' in moviezone.reviews',
    'To hide it, set hidden: true on that document.',
    titleUrl(doc)
  ].join('\n');
  return { subject, html: emailLayout('A review was reported', rows, titleUrl(doc)), text };
}

/*  Sends one transactional email. Never throws: the caller has already stored
 *  what matters, so a mail failure is reported and logged, not shown as a failed
 *  submission. */
async function sendEmail(env, message, fetchImpl = fetch) {
  const to = addresses(env.REVIEW_NOTIFY_EMAIL);
  if (!env.BREVO_API_KEY || !to.length) return { sent: false, reason: 'not-configured' };
  const senderEmail = addresses(env.BREVO_SENDER_EMAIL)[0] || to[0];
  try {
    const res = await fetchImpl(BREVO_URL, {
      method: 'POST',
      headers: { 'api-key': env.BREVO_API_KEY, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        sender: { name: cleanLine(env.BREVO_SENDER_NAME) || 'MovieZone Reviews', email: senderEmail },
        to: to.map(email => ({ email })),
        subject: message.subject,
        htmlContent: message.html,
        textContent: message.text
      }),
      signal: AbortSignal.timeout(8000)
    });
    if (!res.ok) {
      const detail = (await res.text().catch(() => '')).slice(0, 300);
      return { sent: false, status: res.status, reason: detail || 'brevo-error' };
    }
    return { sent: true, status: res.status };
  } catch (err) {
    return { sent: false, reason: err.name === 'TimeoutError' ? 'timeout' : 'network' };
  }
}

const emailOwner = (env, review, createdAt, fetchImpl) => sendEmail(env, reviewEmail(review, createdAt), fetchImpl);

/* ── Requests ── */

const UNAVAILABLE = { status: 503, body: { error: 'Reviews are temporarily unavailable. Please try again.' } };

async function openCollection(getCollection, log) {
  try {
    return (await getCollection()) || null;
  } catch (err) {
    log.error('[reviews] database unavailable:', err.message);
    return null;
  }
}

/*  The whole POST: validate, rate-limit, insert, broadcast, email.
 *    collection  a MongoDB collection (or anything with insertOne)
 *    ip          the visitor address, used only for the in-memory rate limit
 *    broadcast   (titleKey, message) => void, sends to live viewers of the title
 *  Resolves to { status, body } for the caller to send. */
async function submitReview({ body, ip, limiter, getCollection, broadcast, env, fetchImpl, log = console }) {
  const checked = validate(body);
  if (!checked.ok) return { status: checked.status, body: { error: checked.error, field: checked.field } };
  if (!limiter.allow(ip || 'unknown')) {
    return { status: 429, body: { error: 'You have sent several reviews in a short time. Try again in a few minutes.' } };
  }
  if (checked.spam) return { status: 201, body: { ok: true, public: false } };
  const review = checked.review;
  const collection = await openCollection(getCollection, log);
  if (!collection) return UNAVAILABLE;
  const createdAt = new Date();
  const doc = { ...review, helpful: 0, createdAt };
  try {
    const result = await collection.insertOne(doc);
    doc._id = result.insertedId;
  } catch (err) {
    log.error('[reviews] insert failed:', err.message);
    return { status: 503, body: { error: 'Could not save your review. Please try again.' } };
  }
  const shown = review.rating >= PUBLIC_MIN_RATING;
  const pub = publicReview(doc);
  if (shown) {
    try { broadcast(review.mediaType + ':' + review.movieId, { op: 'review', review: pub }); } catch (err) { log.error('[reviews] broadcast failed:', err.message); }
  }
  const mail = await emailOwner(env, review, createdAt, fetchImpl);
  if (!mail.sent) log.warn('[reviews] owner email not sent:', mail.status || '', mail.reason);
  return { status: 201, body: { ok: true, public: shown, review: shown ? pub : undefined, emailed: mail.sent } };
}

async function getReviews({ params, getCollection, log = console }) {
  const key = mediaKey(params.get('type') || 'movie', params.get('id'));
  if (!key) return { status: 400, body: { error: 'Unknown title.' } };
  const collection = await openCollection(getCollection, log);
  if (!collection) return UNAVAILABLE;
  try {
    const [reviews, stats] = await Promise.all([listReviews(collection, key), reviewStats(collection, key)]);
    return { status: 200, body: { reviews, stats } };
  } catch (err) {
    log.error('[reviews] list failed:', err.message);
    return UNAVAILABLE;
  }
}

/*  "Helpful" vote: one per visitor address per review, counted in MongoDB and
 *  pushed to everyone viewing the title. */
async function markHelpful({ body, ip, guards, getCollection, broadcast, log = console }) {
  const _id = objectId(body && body.id);
  if (!_id) return { status: 400, body: { error: 'Unknown review.' } };
  const id = String(_id);
  const who = ip || 'unknown';
  if (!guards.vote.allow(who)) return { status: 429, body: { error: 'Too many votes in a short time. Try again in a few minutes.' } };
  if (guards.voted.has(who + '|' + id)) return { status: 409, body: { error: 'You already marked this review as helpful.' } };
  const collection = await openCollection(getCollection, log);
  if (!collection) return UNAVAILABLE;
  let doc;
  try {
    doc = unwrap(await collection.findOneAndUpdate(
      { _id, rating: { $gte: PUBLIC_MIN_RATING }, hidden: { $ne: true } },
      { $inc: { helpful: 1 } },
      { returnDocument: 'after', projection: { helpful: 1, mediaType: 1, movieId: 1 } }
    ));
  } catch (err) {
    log.error('[reviews] helpful vote failed:', err.message);
    return UNAVAILABLE;
  }
  if (!doc) return { status: 404, body: { error: 'This review is no longer available.' } };
  guards.voted.add(who + '|' + id);
  try { broadcast(doc.mediaType + ':' + doc.movieId, { op: 'helpful', id, helpful: doc.helpful }); } catch (err) { log.error('[reviews] broadcast failed:', err.message); }
  return { status: 200, body: { ok: true, id, helpful: doc.helpful } };
}

/*  Report: counted on the document and emailed to the owner with the document
 *  id. Nothing is hidden automatically; the owner decides. */
async function reportReview({ body, ip, guards, getCollection, env, fetchImpl, log = console }) {
  const _id = objectId(body && body.id);
  if (!_id) return { status: 400, body: { error: 'Unknown review.' } };
  if (!has(REPORT_REASONS, body.reason)) return { status: 400, body: { error: 'Choose a reason for the report.', field: 'reason' } };
  const note = [...cleanText(body.note)].slice(0, LIMITS.note).join('');
  const id = String(_id);
  const who = ip || 'unknown';
  if (!guards.report.allow(who)) return { status: 429, body: { error: 'Too many reports in a short time. Try again later.' } };
  // A repeat report from the same visitor is acknowledged without a second email.
  if (guards.reported.has(who + '|' + id)) return { status: 200, body: { ok: true } };
  const collection = await openCollection(getCollection, log);
  if (!collection) return UNAVAILABLE;
  let doc;
  try {
    doc = unwrap(await collection.findOneAndUpdate(
      { _id },
      { $inc: { reports: 1 }, $set: { lastReportedAt: new Date() } },
      { returnDocument: 'after' }
    ));
  } catch (err) {
    log.error('[reviews] report failed:', err.message);
    return UNAVAILABLE;
  }
  if (!doc) return { status: 404, body: { error: 'This review is no longer available.' } };
  guards.reported.add(who + '|' + id);
  const mail = await sendEmail(env, reportEmail(doc, body.reason, note), fetchImpl);
  if (!mail.sent) log.warn('[reviews] report email not sent:', mail.status || '', mail.reason);
  return { status: 200, body: { ok: true } };
}

// Browsers always send Origin on a cross-site POST or WebSocket; a mismatch is another site.
const sameOrigin = (origin, host) => origin === 'https://' + host || origin === 'http://' + host;

const encode = message => JSON.stringify(message);
const presence = count => ({ op: 'presence', count });

module.exports = {
  DB_NAME, COLLECTION, LIVE_PATH, HELPFUL_PATH, REPORT_PATH, PUBLIC_MIN_RATING, LIMITS, MAX_BODY,
  TAGS, MAX_TAGS, REPORT_REASONS,
  validate, publicReview, publicFilter, ensureIndexes, listReviews, reviewStats, mediaKey, roomKey, objectId,
  RateLimiter, RecentSet, createLimiter, createGuards,
  reviewEmail, reportEmail, sendEmail, emailOwner,
  submitReview, getReviews, markHelpful, reportReview,
  sameOrigin, encode, presence, escapeHtml
};
