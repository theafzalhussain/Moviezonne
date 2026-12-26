'use strict';
/*  Reviews on the Node server. Shares every rule with the Worker through
 *  review-core.js.
 *    GET  /api/reviews?type=movie&id=<tmdb id>   one page + rating summary
 *         &sort=newest|helpful|rating &filter=all|5|4|nospoiler|tag:<key>
 *         &offset=<n> &limit=<1-20>              (see pageQuery in review-core.js)
 *    POST /api/reviews                           submit (MongoDB + Brevo email)
 *    POST /api/reviews/helpful   { id }          one helpful vote
 *    POST /api/reviews/report    { id, reason }  report to the owner
 *    POST /api/reviews/issue                     website issue, emailed only
 *    WS   /api/reviews/live?type=&id=            new reviews, votes, viewer count
 *
 *    const reviews = registerReviewRoutes(app, { getDatabase });
 *    ...
 *    const stopReviews = reviews.attach(server);   // after app.listen()
 */
const { WebSocketServer } = require('ws');
const core = require('./review-core');

function registerReviewRoutes(app, { getDatabase, env = process.env, fetchImpl, log = console }) {
  const guards = core.createGuards();
  const rooms = new Map();
  let indexed = null;

  async function getCollection() {
    const db = await getDatabase();
    if (!db) return null;
    const collection = db.collection(core.COLLECTION);
    if (!indexed) indexed = core.ensureIndexes(collection).catch(err => {
      indexed = null;
      log.warn('[reviews] index creation failed:', err.message);
    });
    return collection;
  }

  function broadcast(key, message) {
    const viewers = rooms.get(key);
    if (!viewers) return;
    const text = core.encode(message);
    for (const ws of viewers) if (ws.readyState === 1) ws.send(text);
  }

  const send = (res, out) => res.set('Cache-Control', 'no-store').status(out.status).json(out.body);
  // Writes must come from this site.
  const guardOrigin = (req, res) => {
    const origin = req.headers.origin;
    if (origin && !core.sameOrigin(origin, req.headers.host)) {
      res.status(403).json({ error: 'Forbidden' });
      return false;
    }
    return true;
  };
  const mail = fetchImpl || globalThis.fetch;

  app.get('/api/reviews', async (req, res) => {
    const params = new URLSearchParams({ type: String(req.query.type || 'movie'), id: String(req.query.id || '') });
    for (const name of ['sort', 'filter', 'offset', 'limit']) {
      if (typeof req.query[name] === 'string') params.set(name, req.query[name]);
    }
    send(res, await core.getReviews({ params, getCollection, cache: guards.stats, log }));
  });

  app.post('/api/reviews', async (req, res) => {
    if (!guardOrigin(req, res)) return;
    send(res, await core.submitReview({
      body: req.body, ip: req.ip, limiter: guards.submit, getCollection, broadcast, cache: guards.stats, env, fetchImpl: mail, log
    }));
  });

  app.post(core.HELPFUL_PATH, async (req, res) => {
    if (!guardOrigin(req, res)) return;
    send(res, await core.markHelpful({ body: req.body, ip: req.ip, guards, getCollection, broadcast, log }));
  });

  app.post(core.REPORT_PATH, async (req, res) => {
    if (!guardOrigin(req, res)) return;
    send(res, await core.reportReview({ body: req.body, ip: req.ip, guards, getCollection, env, fetchImpl: mail, log }));
  });

  // Website issues are emailed to the owner and never stored.
  app.post(core.ISSUE_PATH, async (req, res) => {
    if (!guardOrigin(req, res)) return;
    send(res, await core.submitIssue({
      body: req.body, ip: req.ip, agent: req.headers['user-agent'], limiter: guards.issue, env, fetchImpl: mail, log
    }));
  });

  return {
    broadcast,
    attach(server) {
      const sockets = new WebSocketServer({ noServer: true, maxPayload: 64, perMessageDeflate: false });
      server.on('upgrade', (req, socket, head) => {
        const url = new URL(req.url, 'http://localhost');
        if (url.pathname !== core.LIVE_PATH) return;
        const key = core.roomKey(url.searchParams);
        if (!key || !core.sameOrigin(req.headers.origin, req.headers.host) || sockets.clients.size >= 5000) {
          return socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        }
        sockets.handleUpgrade(req, socket, head, ws => {
          if (!rooms.has(key)) rooms.set(key, new Set());
          const viewers = rooms.get(key);
          viewers.add(ws);
          broadcast(key, core.presence(viewers.size));
          ws.on('message', data => { if (String(data) === 'ping') ws.send('pong'); });
          let left = false;
          const leave = () => {
            if (left) return;
            left = true;
            if (viewers.delete(ws) && !viewers.size) rooms.delete(key);
            else broadcast(key, core.presence(viewers.size));
          };
          ws.on('close', leave);
          ws.on('error', leave);
        });
      });
      return () => {
        for (const ws of sockets.clients) ws.terminate();
        sockets.close();
      };
    }
  };
}

module.exports = { registerReviewRoutes };
