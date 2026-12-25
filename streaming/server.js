'use strict';
/**
 * MovieZone streaming server: HLS + DASH (CMAF/fMP4) with multi-audio (Hindi dub),
 * 4K, HDR10/HLG and Dolby Digital Plus (E-AC-3, Atmos passthrough).
 *
 * Serves only what you package into streaming/media/<id>/ (see scripts/package.js).
 *
 *   Mounted:    the main server.js mounts it at /stream (same origin as the site).
 *   Standalone: npm run stream   ->  http://localhost:8090
 *
 * Env:
 *   STREAM_MEDIA_DIR        library folder (default streaming/media)
 *   STREAM_PORT             standalone port (default 8090)
 *   STREAM_FRAME_ANCESTORS  extra origins allowed to frame the player, space separated
 *                           (needed only when the site and this server are on different origins)
 */
const path = require('path');
const fs = require('fs');
const express = require('express');

const ROOT = __dirname;
const MEDIA_DIR = path.resolve(process.env.STREAM_MEDIA_DIR || path.join(ROOT, 'media'));
const PUBLIC_DIR = path.join(ROOT, 'public');
const NM = path.join(ROOT, '..', 'node_modules');
const ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const ORIGIN_RE = /^(https?:\/\/[a-z0-9.*-]+(:(\d{1,5}|\*))?|'self')$/i;

const MIME = {
  '.m3u8': 'application/vnd.apple.mpegurl',
  '.mpd': 'application/dash+xml',
  '.m4s': 'video/iso.segment',
  '.mp4': 'video/mp4',
  '.m4a': 'audio/mp4',
  '.m4v': 'video/mp4',
  '.vtt': 'text/vtt; charset=utf-8',
  '.jpg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
};

function frameAncestors() {
  const extra = String(process.env.STREAM_FRAME_ANCESTORS || '').split(/\s+/).filter(o => ORIGIN_RE.test(o));
  return ["'self'"].concat(extra).join(' ');
}

function toInt(v) { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : null; }

function readTitle(id, base) {
  const dir = path.join(MEDIA_DIR, id);
  let meta = {};
  try { meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8')); } catch (_) { /* optional */ }
  const hls = fs.existsSync(path.join(dir, 'master.m3u8'));
  const dash = fs.existsSync(path.join(dir, 'manifest.mpd'));
  if (!hls && !dash) return null;
  const media = (base || '') + '/media/' + id + '/';
  return {
    id,
    title: meta.title || id,
    year: meta.year || null,
    tmdb: toInt(meta.tmdb),
    type: meta.type === 'tv' ? 'tv' : 'movie',
    season: meta.type === 'tv' ? toInt(meta.season) : null,
    episode: meta.type === 'tv' ? toInt(meta.episode) : null,
    poster: meta.poster ? media + meta.poster : null,
    audio: Array.isArray(meta.audio) ? meta.audio : [],
    hdr: meta.hdr || 'sdr',
    maxHeight: meta.maxHeight || null,
    defaultAudio: meta.defaultAudio || 'hi',
    hls: hls ? media + 'master.m3u8' : null,
    dash: dash ? media + 'manifest.mpd' : null,
  };
}

// The library is read from disk at most every few seconds, not on every request.
let _cache = { at: 0, base: null, list: [] };
function listTitles(base) {
  if (_cache.base === (base || '') && Date.now() - _cache.at < 5000) return _cache.list;
  let names = [];
  try { names = fs.readdirSync(MEDIA_DIR, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name); } catch (_) { /* no library yet */ }
  const list = names.filter(n => ID_RE.test(n)).map(n => readTitle(n, base)).filter(Boolean);
  _cache = { at: Date.now(), base: base || '', list };
  return list;
}

function findByTmdb(base, type, tmdb, s, e) {
  const list = listTitles(base).filter(t => t.tmdb === tmdb && t.type === type);
  if (type !== 'tv') return list[0] || null;
  return list.find(t => t.season === s && t.episode === e) || null;
}

function createApp(opts) {
  const o = Object.assign({ cors: true, compress: true }, opts);
  const app = express();
  app.disable('x-powered-by');
  if (o.compress) {
    const compression = require('compression');
    app.use(compression({ filter: (req, res) => /m3u8|mpd|vtt|json|html|javascript|css/.test(String(res.getHeader('Content-Type') || '')) }));
  }

  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (o.cors) {
      // Lets a player on another origin read manifests and segments (standalone mode).
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Range');
      res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Accept-Ranges');
      if (req.method === 'OPTIONS') return res.sendStatus(204);
    }
    next();
  });

  app.get('/api/health', (req, res) => res.json({ ok: true, titles: listTitles(req.baseUrl).length }));
  app.get('/api/titles', (req, res) => { res.set('Cache-Control', 'no-cache'); res.json(listTitles(req.baseUrl)); });
  app.get('/api/titles/:id', (req, res) => {
    if (!ID_RE.test(req.params.id)) return res.status(400).json({ error: 'bad id' });
    const t = readTitle(req.params.id, req.baseUrl);
    if (!t) return res.status(404).json({ error: 'not found' });
    res.set('Cache-Control', 'no-cache');
    res.json(t);
  });

  // Which TMDB titles the library has. The site reads this once per session to decide
  // whether to show the "MovieZone 4K" server card on a title.
  app.get('/api/library', (req, res) => {
    const movie = new Set(), tv = new Set();
    listTitles(req.baseUrl).forEach(t => { if (t.tmdb) (t.type === 'tv' ? tv : movie).add(t.tmdb); });
    res.set('Cache-Control', 'public, max-age=60');
    res.json({ movie: Array.from(movie), tv: Array.from(tv) });
  });

  app.get('/api/lookup', (req, res) => {
    const type = req.query.type === 'tv' ? 'tv' : 'movie';
    const tmdb = toInt(req.query.tmdb);
    if (!tmdb) return res.status(400).json({ error: 'bad tmdb id' });
    const t = findByTmdb(req.baseUrl, type, tmdb, toInt(req.query.s) || 1, toInt(req.query.e) || 1);
    res.set('Cache-Control', 'no-cache');
    if (!t) return res.status(404).json({ error: 'not in library' });
    res.json(t);
  });

  // Media files: express.static gives Range support and ETag, and blocks traversal and dotfiles.
  app.use('/media', express.static(MEDIA_DIR, {
    dotfiles: 'ignore',
    index: false,
    fallthrough: false,
    setHeaders(res, file) {
      const ext = path.extname(file).toLowerCase();
      if (MIME[ext]) res.setHeader('Content-Type', MIME[ext]);
      // Playlists/manifests can change on re-package; segments never do.
      res.setHeader('Cache-Control', ext === '.m3u8' || ext === '.mpd' || ext === '.json'
        ? 'no-cache' : 'public, max-age=31536000, immutable');
    },
  }));

  // Player libraries served locally (no CDN). dash.js legacy build also runs on older TV browsers.
  const vendor = {
    '/vendor/hls.min.js': path.join(NM, 'hls.js', 'dist', 'hls.min.js'),
    '/vendor/dash.all.min.js': path.join(NM, 'dashjs', 'dist', 'legacy', 'umd', 'dash.all.min.js'),
  };
  Object.keys(vendor).forEach(url => app.get(url, (req, res) => {
    res.set('Cache-Control', 'public, max-age=86400');
    res.type('application/javascript').sendFile(vendor[url], err => { if (err && !res.headersSent) res.sendStatus(404); });
  }));

  // HTML pages get a <base href> so the same files work at / (standalone) and /stream (mounted).
  const templates = {};
  function page(name) {
    return (req, res) => {
      let html = templates[name];
      if (!html) html = templates[name] = fs.readFileSync(path.join(PUBLIC_DIR, name), 'utf8');
      const base = (req.baseUrl || '').replace(/[^a-z0-9/_-]/gi, '') + '/';
      res.set({
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-cache',
        'Content-Security-Policy': 'frame-ancestors ' + frameAncestors(),
        'Referrer-Policy': 'no-referrer',
      });
      // Same-origin framing is allowed by CSP above; drop a stricter header set by a parent app.
      res.removeHeader('X-Frame-Options');
      res.send(html.replace('{{BASE}}', base));
    };
  }
  app.get('/', page('index.html'));
  app.get('/watch/:id', page('player.html'));
  app.get('/embed/movie/:tmdb', page('player.html'));
  app.get('/embed/tv/:tmdb/:s/:e', page('player.html'));
  app.use(express.static(PUBLIC_DIR, { index: false, maxAge: '5m' }));

  app.use((req, res) => res.status(404).json({ error: 'not found' }));
  app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
    const status = err && err.status ? err.status : 500;
    if (res.headersSent) return next(err);
    res.status(status).json({ error: status === 404 ? 'not found' : 'server error' });
  });
  return app;
}

if (require.main === module) {
  const port = Number(process.env.STREAM_PORT || 8090);
  createApp().listen(port, () => {
    console.log(`[stream] http://localhost:${port}  media=${MEDIA_DIR}`);
  });
}

module.exports = { createApp, listTitles, MEDIA_DIR };
