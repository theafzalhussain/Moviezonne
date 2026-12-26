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
 *  Website issues (POST /api/reviews/issue) share the form but not the data:
 *  they are validated, rate-limited and emailed to the same owner address, and
 *  never written to MongoDB. The email is the only copy, so a failed send is
 *  reported to the visitor as a failure.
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
const ISSUE_PATH = '/api/reviews/issue';
const PUBLIC_MIN_RATING = 4;
/*  The list is paged on the server. A title page asks for a handful and the
 *  visitor pulls more with "Show more", so a title with thousands of reviews
 *  costs the same first load as one with ten. */
const PAGE_DEFAULT = 10;
const PAGE_MAX = 20;
const OFFSET_MAX = 10000;
const SORTS = {
  newest: { createdAt: -1, _id: -1 },
  helpful: { helpful: -1, createdAt: -1, _id: -1 },
  rating: { rating: -1, helpful: -1, createdAt: -1, _id: -1 }
};
// Rating summaries are cached per title for this long, and dropped when a public review arrives.
const STATS_TTL_MS = 60 * 1000;
const LIMITS = { name: 40, headline: 100, comment: 2000, title: 200, note: 300, description: 2000, context: 300, agent: 400 };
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
/*  Website issue types. reviews.js carries the same keys and labels;
 *  reviews.test.js fails if the two lists drift apart. */
const ISSUE_TAGS = {
  server: 'Server Down', lag: 'Lag / Buffering', playback: 'Movie Not Playing',
  audio: 'Audio / Subtitles', info: 'Wrong Info', page: 'Page Not Working'
};
// Without a picked type, the description has to say what went wrong.
const ISSUE_MIN_TEXT = 10;
/*  Browser context reviews.js attaches to an issue, in email order. Anything
 *  else in body.context is dropped. The user agent comes from the request
 *  header instead. */
const ISSUE_CONTEXT = {
  page: 'Page', app: 'Opened as', viewport: 'Viewport', screen: 'Screen',
  connection: 'Connection', language: 'Language', timezone: 'Time zone'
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
const clip = (value, max) => [...value].slice(0, max).join('');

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

/*  A website issue report. Returns { ok, issue } or { ok:false, status, error,
 *  field }, and `spam` for a filled honeypot, like validate(). The title is
 *  optional context: a report is still accepted without a valid one. */
function validateIssue(body, agent) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, status: 400, error: 'Send the report as JSON.' };
  }
  if (typeof body.website === 'string' && body.website.trim()) return { ok: true, spam: true };
  const issues = Array.isArray(body.issues) ? [...new Set(body.issues.filter(t => has(ISSUE_TAGS, t)))] : [];
  const description = cleanText(body.description);
  if (chars(description) > LIMITS.description) {
    return { ok: false, status: 400, field: 'description', error: 'Keep the description under ' + LIMITS.description + ' characters.' };
  }
  if (!issues.length && chars(description) < ISSUE_MIN_TEXT) {
    return { ok: false, status: 400, field: 'description', error: 'Pick what went wrong, or describe the issue in a few words.' };
  }
  const name = cleanLine(body.name);
  if (chars(name) > LIMITS.name) return { ok: false, status: 400, field: 'name', error: 'Keep your name under ' + LIMITS.name + ' characters.' };
  const media = mediaKey(body.mediaType || 'movie', body.movieId);
  const context = {};
  const given = body.context && typeof body.context === 'object' && !Array.isArray(body.context) ? body.context : {};
  for (const key of Object.keys(ISSUE_CONTEXT)) {
    const value = clip(cleanLine(given[key]), LIMITS.context);
    if (value) context[key] = value;
  }
  return {
    ok: true,
    issue: {
      issues, description, name,
      movieId: media ? media.movieId : null,
      mediaType: media ? media.mediaType : null,
      title: media ? clip(cleanLine(body.title), LIMITS.title) : '',
      context,
      agent: clip(cleanLine(agent), LIMITS.agent)
    }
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

/*  One page request: ?sort=newest|helpful|rating &filter=all|5|4|nospoiler|tag:<key>
 *  &offset=<n> &limit=<n>. Anything unknown falls back to the default rather
 *  than failing, so an old cached client still gets a list. */
function pageQuery(params) {
  const int = (value, min, max, fallback) => {
    const n = /^\d{1,6}$/.test(String(value)) ? Number(value) : NaN;
    return Number.isInteger(n) ? Math.min(max, Math.max(min, n)) : fallback;
  };
  const sort = has(SORTS, params.get('sort')) ? params.get('sort') : 'newest';
  const raw = params.get('filter') || 'all';
  const filter = raw === '5' || raw === '4' || raw === 'nospoiler' || (raw.startsWith('tag:') && has(TAGS, raw.slice(4))) ? raw : 'all';
  return {
    sort, filter,
    offset: int(params.get('offset'), 0, OFFSET_MAX, 0),
    limit: int(params.get('limit'), 1, PAGE_MAX, PAGE_DEFAULT)
  };
}

function listFilter(key, filter) {
  const query = publicFilter(key);
  if (filter === '5' || filter === '4') query.rating = Number(filter);
  else if (filter === 'nospoiler') query.spoiler = { $ne: true };
  else if (filter.startsWith('tag:')) query.tags = filter.slice(4);
  return query;
}

/*  Indexes for the queries the site runs: one title's public reviews, newest
 *  or most helpful first. Creating an existing index is a no-op. */
function ensureIndexes(collection) {
  return Promise.all([
    collection.createIndex({ mediaType: 1, movieId: 1, rating: 1, createdAt: -1 }, { name: 'title_public_newest' }),
    collection.createIndex({ mediaType: 1, movieId: 1, helpful: -1, createdAt: -1 }, { name: 'title_public_helpful' })
  ]);
}

/*  One page. Reads limit + 1 rows so `next` is only set when another page
 *  really exists. */
async function listReviews(collection, key, page = { sort: 'newest', filter: 'all', offset: 0, limit: PAGE_DEFAULT }) {
  const docs = await collection
    .find(listFilter(key, page.filter), {
      projection: { name: 1, rating: 1, headline: 1, comment: 1, spoiler: 1, tags: 1, helpful: 1, createdAt: 1, movieId: 1, mediaType: 1 }
    })
    .sort(SORTS[page.sort])
    .skip(page.offset)
    .limit(page.limit + 1)
    .toArray();
  const more = docs.length > page.limit;
  return { reviews: docs.slice(0, page.limit).map(publicReview), next: more ? page.offset + page.limit : null };
}

/*  Totals over every public review of the title, not just the listed page:
 *  how many there are, the 5 and 4 star split, their average, how many are
 *  spoiler-free, the most mentioned highlights and the most helpful review. */
async function reviewStats(collection, key) {
  const [facet] = await collection.aggregate([
    { $match: publicFilter(key) },
    {
      $facet: {
        ratings: [{ $group: { _id: '$rating', n: { $sum: 1 } } }],
        tags: [{ $unwind: '$tags' }, { $group: { _id: '$tags', n: { $sum: 1 } } }, { $sort: { n: -1, _id: 1 } }, { $limit: 8 }],
        spoilers: [{ $match: { spoiler: true } }, { $count: 'n' }],
        top: [{ $match: { helpful: { $gte: 2 } } }, { $sort: { helpful: -1, createdAt: -1 } }, { $limit: 1 }, { $project: { _id: 1 } }]
      }
    }
  ]).toArray();
  const breakdown = { 5: 0, 4: 0 };
  for (const row of (facet && facet.ratings) || []) if (row._id === 5 || row._id === 4) breakdown[row._id] = row.n;
  const count = breakdown[5] + breakdown[4];
  const spoilers = (facet && facet.spoilers && facet.spoilers[0] && facet.spoilers[0].n) || 0;
  const top = facet && facet.top && facet.top[0];
  return {
    count,
    average: count ? Math.round(((5 * breakdown[5] + 4 * breakdown[4]) / count) * 10) / 10 : 0,
    breakdown,
    spoilerFree: Math.max(0, count - spoilers),
    tags: ((facet && facet.tags) || []).filter(t => has(TAGS, t._id)).map(t => ({ tag: t._id, count: t.n })),
    topId: top ? String(top._id) : ''
  };
}

/*  Per-title rating summaries, kept in memory by whichever process serves the
 *  reviews (the Durable Object, or the Node server). A popular title opened by
 *  thousands of viewers runs the aggregation about once a minute instead of
 *  once per visit. Bounded like RateLimiter. */
class StatsCache {
  constructor(ttlMs = STATS_TTL_MS, max = 2000) {
    this.ttlMs = ttlMs;
    this.max = max;
    this.items = new Map();
  }
  get(key, now = Date.now()) {
    const hit = this.items.get(key);
    if (!hit) return null;
    if (now - hit.at >= this.ttlMs) { this.items.delete(key); return null; }
    return hit.value;
  }
  set(key, value, now = Date.now()) {
    if (this.items.size >= this.max) this.items.delete(this.items.keys().next().value);
    this.items.set(key, { value, at: now });
  }
  delete(key) { this.items.delete(key); }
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
  issue: new RateLimiter(5, 10 * 60 * 1000),
  stats: new StatsCache(),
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

function emailLayout(heading, rows, link, linkText = 'Open the title page') {
  const row = ([k, v]) => '<tr><td style="padding:8px 12px;color:#8a8799;font:600 13px Arial,sans-serif;vertical-align:top;white-space:nowrap">' +
    k + '</td><td style="padding:8px 12px;color:#17151f;font:15px Arial,sans-serif">' + v + '</td></tr>';
  return '<!doctype html><html><body style="margin:0;background:#f4f2ee;padding:24px">' +
    '<table role="presentation" style="max-width:560px;margin:auto;background:#fff;border-radius:14px;border:1px solid #e6e1d6;border-collapse:separate;width:100%">' +
    '<tr><td colspan="2" style="padding:18px 12px 6px;font:700 18px Arial,sans-serif;color:#17151f">' + heading + '</td></tr>' +
    rows.map(row).join('') +
    (link ? '<tr><td colspan="2" style="padding:14px 12px 18px"><a href="' + escapeHtml(link) +
    '" style="color:#a66f0f;font:600 14px Arial,sans-serif">' + escapeHtml(linkText) + '</a></td></tr>' : '') +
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

function issueEmail(issue, now = new Date()) {
  const types = issue.issues.map(t => ISSUE_TAGS[t]);
  const where = issue.movieId ? titleLabel(issue) : '';
  const summary = types.length ? types.join(', ') : 'Other issue';
  const subject = '🛠️ Website issue: ' + summary + (where ? ' on ' + where : '');
  const none = '<span style="color:#8a8799">None</span>';
  const rows = [
    ['Issue', '<b>' + escapeHtml(summary) + '</b>'],
    ['Details', issue.description ? escapeHtml(issue.description).replace(/\n/g, '<br>') : none],
    ['From', issue.name ? escapeHtml(issue.name) : 'Anonymous visitor'],
    ['Title', where ? escapeHtml(where + ' (' + issue.mediaType + ' ' + issue.movieId + ')') : none]
  ];
  for (const [key, label] of Object.entries(ISSUE_CONTEXT)) {
    if (issue.context[key]) rows.push([label, escapeHtml(issue.context[key])]);
  }
  if (issue.agent) rows.push(['Browser', '<span style="font-size:13px;color:#4b4858">' + escapeHtml(issue.agent) + '</span>']);
  rows.push(['Reported', escapeHtml(utc(now))]);
  const text = [
    'A website issue was reported on MovieZone',
    '',
    'Issue: ' + summary,
    'Details:',
    issue.description || 'none',
    '',
    'From: ' + (issue.name || 'anonymous visitor'),
    'Title: ' + (where ? where + ' (' + issue.mediaType + ' ' + issue.movieId + ')' : 'none'),
    ...Object.entries(ISSUE_CONTEXT).filter(([key]) => issue.context[key]).map(([key, label]) => label + ': ' + issue.context[key]),
    issue.agent ? 'Browser: ' + issue.agent : null,
    'Reported: ' + utc(now),
    issue.movieId ? titleUrl(issue) : SITE_URL
  ].filter(line => line !== null).join('\n');
  const link = issue.movieId ? titleUrl(issue) : SITE_URL;
  return { subject, html: emailLayout('A website issue was reported', rows, link, issue.movieId ? 'Open the title page' : 'Open MovieZone'), text };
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
async function submitReview({ body, ip, limiter, getCollection, broadcast, cache, env, fetchImpl, log = console }) {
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
    if (cache) cache.delete(review.mediaType + ':' + review.movieId);
    try { broadcast(review.mediaType + ':' + review.movieId, { op: 'review', review: pub }); } catch (err) { log.error('[reviews] broadcast failed:', err.message); }
  }
  const mail = await emailOwner(env, review, createdAt, fetchImpl);
  if (!mail.sent) log.warn('[reviews] owner email not sent:', mail.status || '', mail.reason);
  return { status: 201, body: { ok: true, public: shown, review: shown ? pub : undefined, emailed: mail.sent } };
}

async function getReviews({ params, getCollection, cache, log = console }) {
  const key = mediaKey(params.get('type') || 'movie', params.get('id'));
  if (!key) return { status: 400, body: { error: 'Unknown title.' } };
  const page = pageQuery(params);
  const collection = await openCollection(getCollection, log);
  if (!collection) return UNAVAILABLE;
  try {
    // The summary is title-wide, so only the first page of a query carries it.
    const wantStats = page.offset === 0;
    const cached = wantStats && cache ? cache.get(key.key) : null;
    const [list, stats] = await Promise.all([
      listReviews(collection, key, page),
      wantStats ? (cached ? Promise.resolve(cached) : reviewStats(collection, key)) : Promise.resolve(undefined)
    ]);
    if (wantStats && cache && !cached) cache.set(key.key, stats);
    const body = { reviews: list.reviews, next: list.next, sort: page.sort, filter: page.filter };
    if (stats) body.stats = stats;
    return { status: 200, body };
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

/*  Website issue: validated, rate-limited and emailed to the owner. Never
 *  touches MongoDB, so the email is the only record and a failed send is a
 *  failed submission. `agent` is the request's User-Agent header. */
async function submitIssue({ body, ip, agent, limiter, env, fetchImpl, log = console }) {
  const checked = validateIssue(body, agent);
  if (!checked.ok) return { status: checked.status, body: { error: checked.error, field: checked.field } };
  if (!limiter.allow(ip || 'unknown')) {
    return { status: 429, body: { error: 'You have sent several reports in a short time. Try again in a few minutes.' } };
  }
  if (checked.spam) return { status: 201, body: { ok: true } };
  const mail = await sendEmail(env, issueEmail(checked.issue), fetchImpl);
  if (!mail.sent) {
    log.error('[reviews] issue email not sent:', mail.status || '', mail.reason);
    return { status: 503, body: { error: 'Could not send your report right now. Please try again in a moment.' } };
  }
  return { status: 201, body: { ok: true } };
}

// Browsers always send Origin on a cross-site POST or WebSocket; a mismatch is another site.
const sameOrigin = (origin, host) => origin === 'https://' + host || origin === 'http://' + host;

const encode = message => JSON.stringify(message);
const presence = count => ({ op: 'presence', count });

module.exports = {
  DB_NAME, COLLECTION, LIVE_PATH, HELPFUL_PATH, REPORT_PATH, ISSUE_PATH, PUBLIC_MIN_RATING, LIMITS, MAX_BODY,
  PAGE_DEFAULT, PAGE_MAX, OFFSET_MAX, SORTS,
  TAGS, MAX_TAGS, REPORT_REASONS, ISSUE_TAGS, ISSUE_MIN_TEXT, ISSUE_CONTEXT,
  validate, validateIssue, publicReview, publicFilter, pageQuery, listFilter, ensureIndexes, listReviews, reviewStats, mediaKey, roomKey, objectId,
  RateLimiter, RecentSet, StatsCache, createLimiter, createGuards,
  reviewEmail, reportEmail, issueEmail, sendEmail, emailOwner,
  submitReview, getReviews, markHelpful, reportReview, submitIssue,
  sameOrigin, encode, presence, escapeHtml
};
