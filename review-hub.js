'use strict';
/*  ReviewHub, the Worker's single review Durable Object.
 *
 *  WHY A DURABLE OBJECT
 *  - MongoDB: a plain Worker cannot reuse a TCP connection between requests,
 *    so every request would pay a fresh TLS + auth handshake (~300 ms). The
 *    MongoClient lives here instead and is reused while the object is warm, as
 *    Cloudflare's MongoDB guide recommends.
 *  - Live updates: every open title page holds one WebSocket to this object,
 *    tagged with its title key, so a new 4/5 star review, a helpful vote or a
 *    change in the viewer count reaches exactly the viewers of that title.
 *    Sockets use the hibernation API, so idle viewers cost no duration, and
 *    "ping" is answered by the runtime without waking it.
 *
 *  Routes (worker.js forwards only these, after its Origin check):
 *    GET/POST /api/reviews, POST /api/reviews/helpful, POST /api/reviews/report,
 *    POST /api/reviews/issue (email only, no database), WS /api/reviews/live
 *
 *  Secrets: MONGODB_URI, BREVO_API_KEY, REVIEW_NOTIFY_EMAIL, and optionally
 *  BREVO_SENDER_EMAIL and BREVO_SENDER_NAME. See review-core.js.
 *
 *  `mongodb` is required inside collection(), not at the top. worker.js imports
 *  this file, and the bundler evaluates a top-level require when the Worker
 *  starts, so every isolate serving pages would pay for loading the driver.
 */
const core = require('./review-core');

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
});

class ReviewHub {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.client = null;
    this.indexed = null;
    this.guards = core.createGuards();
    if (typeof WebSocketRequestResponsePair === 'function' && state.setWebSocketAutoResponse) {
      state.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
    }
  }

  async collection() {
    if (!this.env.MONGODB_URI) throw new Error('MONGODB_URI is not set');
    if (!this.client) {
      const { MongoClient } = require('mongodb');
      this.client = new MongoClient(this.env.MONGODB_URI, {
        maxPoolSize: 1, minPoolSize: 0, serverSelectionTimeoutMS: 5000, maxIdleTimeMS: 20000
      });
    }
    try {
      await this.client.connect();
    } catch (err) {
      // A failed client cannot be reused; the next request builds a new one.
      const dead = this.client;
      this.client = null;
      dead.close().catch(() => {});
      throw err;
    }
    const collection = this.client.db(core.DB_NAME).collection(core.COLLECTION);
    if (!this.indexed) this.indexed = core.ensureIndexes(collection).catch(() => { this.indexed = null; });
    return collection;
  }

  async readJson(request) {
    // worker.js rejects a large Content-Length; this also covers chunked bodies.
    const text = await request.text();
    if (text.length > core.MAX_BODY) return { error: json({ error: 'Review is too long.' }, 413) };
    try { return { body: JSON.parse(text) }; } catch { return { error: json({ error: 'Send the review as JSON.' }, 400) }; }
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === core.LIVE_PATH) {
      const key = core.roomKey(url.searchParams);
      if (!key) return new Response('Unknown title', { status: 400 });
      const [client, server] = Object.values(new WebSocketPair());
      this.state.acceptWebSocket(server, [key]);
      this.sendPresence(key);
      return new Response(null, { status: 101, webSocket: client });
    }
    const getCollection = () => this.collection();
    const ip = request.headers.get('CF-Connecting-IP');
    const broadcast = (key, message) => this.broadcast(key, message);
    if (url.pathname === '/api/reviews' && request.method === 'GET') {
      const out = await core.getReviews({ params: url.searchParams, getCollection, cache: this.guards.stats });
      return json(out.body, out.status);
    }
    if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405);
    const read = await this.readJson(request);
    if (read.error) return read.error;
    let out;
    if (url.pathname === '/api/reviews') {
      out = await core.submitReview({ body: read.body, ip, limiter: this.guards.submit, getCollection, broadcast, cache: this.guards.stats, env: this.env });
    } else if (url.pathname === core.HELPFUL_PATH) {
      out = await core.markHelpful({ body: read.body, ip, guards: this.guards, getCollection, broadcast });
    } else if (url.pathname === core.REPORT_PATH) {
      out = await core.reportReview({ body: read.body, ip, guards: this.guards, getCollection, env: this.env });
    } else if (url.pathname === core.ISSUE_PATH) {
      // No database: the issue is only emailed to the owner.
      out = await core.submitIssue({ body: read.body, ip, agent: request.headers.get('User-Agent'), limiter: this.guards.issue, env: this.env });
    } else {
      return json({ error: 'Not found' }, 404);
    }
    return json(out.body, out.status);
  }

  broadcast(key, message) {
    const text = core.encode(message);
    for (const ws of this.state.getWebSockets(key)) {
      try { ws.send(text); } catch {}
    }
  }

  // Tells a title's viewers how many of them are on the page. `leaving` is the
  // socket being closed, which the runtime may still list.
  sendPresence(key, leaving) {
    const open = this.state.getWebSockets(key).filter(ws => ws !== leaving && ws.readyState === 1);
    const text = core.encode(core.presence(open.length));
    for (const ws of open) {
      try { ws.send(text); } catch {}
    }
  }

  leave(ws) {
    let tags = [];
    try { tags = this.state.getTags ? this.state.getTags(ws) : []; } catch {}
    for (const key of tags) this.sendPresence(key, ws);
  }

  webSocketMessage(ws, message) {
    if (message === 'ping') ws.send('pong');
  }

  webSocketClose(ws) {
    this.leave(ws);
    try { ws.close(1000, 'Closed'); } catch {}
  }

  webSocketError(ws) {
    this.leave(ws);
    try { ws.close(1011, 'Error'); } catch {}
  }
}

module.exports = { ReviewHub };
