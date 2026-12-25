'use strict';
/* MovieZone 4K stream server + packager. Offline: no ffmpeg, no browser. */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const express = require('express');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mzs-'));
process.env.STREAM_MEDIA_DIR = tmp;
process.env.STREAM_FRAME_ANCESTORS = 'https://moviezone.dev javascript:alert(1) https://*.moviezone.dev';
const { createApp } = require('./server');
const { buildPlan, buildMaster, parseMpd, fixMpdLanguages, parseArgs } = require('./scripts/package');

let passed = 0;
async function test(name, fn) { await fn(); passed++; console.log('  ok  ' + name); }

function get(port, p, headers) {
  return new Promise((resolve, reject) => {
    http.get({ port, path: p, headers }, res => {
      const chunks = []; res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    }).on('error', reject);
  });
}
const json = (r) => JSON.parse(r.body.toString());

function title(id, meta) {
  const dir = path.join(tmp, id);
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'master.m3u8'), '#EXTM3U\n');
  fs.writeFileSync(path.join(dir, 'manifest.mpd'), '<MPD/>');
  fs.writeFileSync(path.join(dir, 'chunk-0-00001.m4s'), Buffer.alloc(1000, 1));
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(meta));
}

(async () => {
  title('demo', { title: 'Demo', tmdb: 550, type: 'movie', hdr: 'hdr10', maxHeight: 2160, defaultAudio: 'hi' });
  title('got-s01e02', { title: 'GoT 1x2', tmdb: 1399, type: 'tv', season: 1, episode: 2 });
  fs.mkdirSync(path.join(tmp, 'empty'));
  fs.writeFileSync(path.join(tmp, 'secret.txt'), 'nope');

  // Standalone (root) and mounted (/stream, like server.js) side by side.
  const srv = createApp().listen(0);
  const host = express();
  host.use('/stream', createApp({ cors: false, compress: false }));
  const mounted = host.listen(0);
  const port = srv.address().port, mport = mounted.address().port;
  try {
    await test('library lists packaged titles by TMDB id', async () => {
      const r = await get(port, '/api/library');
      assert.deepStrictEqual(json(r), { movie: [550], tv: [1399] });
      const list = json(await get(port, '/api/titles'));
      assert.strictEqual(list.length, 2, 'folders without a manifest are not titles');
    });

    await test('lookup resolves movies and the exact episode', async () => {
      let r = await get(port, '/api/lookup?type=movie&tmdb=550');
      assert.strictEqual(json(r).id, 'demo');
      assert.strictEqual(json(r).hls, '/media/demo/master.m3u8');
      r = await get(port, '/api/lookup?type=tv&tmdb=1399&s=1&e=2');
      assert.strictEqual(json(r).id, 'got-s01e02');
      assert.strictEqual((await get(port, '/api/lookup?type=tv&tmdb=1399&s=1&e=3')).status, 404);
      assert.strictEqual((await get(port, '/api/lookup?type=movie&tmdb=1')).status, 404);
      assert.strictEqual((await get(port, '/api/lookup?type=movie&tmdb=abc')).status, 400);
    });

    await test('mounted at /stream: URLs and <base href> carry the prefix', async () => {
      const t = json(await get(mport, '/stream/api/lookup?type=movie&tmdb=550'));
      assert.strictEqual(t.hls, '/stream/media/demo/master.m3u8');
      assert.strictEqual(t.dash, '/stream/media/demo/manifest.mpd');
      const page = await get(mport, '/stream/embed/movie/550?autoplay=1');
      assert.strictEqual(page.status, 200);
      assert.ok(page.body.toString().includes('<base href="/stream/">'));
      assert.strictEqual((await get(mport, '/stream/player.js')).status, 200);
      assert.strictEqual((await get(mport, '/stream/vendor/dash.all.min.js')).status, 200);
      assert.strictEqual((await get(mport, '/stream/vendor/hls.min.js')).status, 200);
      const seg = await get(mport, '/stream/media/demo/chunk-0-00001.m4s', { Range: 'bytes=10-19' });
      assert.strictEqual(seg.status, 206);
      assert.strictEqual(seg.headers['access-control-allow-origin'], undefined, 'mounted mode leaves CORS to the host app');
    });

    await test('player page: framing limited to self + configured origins', async () => {
      const r = await get(port, '/embed/tv/1399/1/2');
      assert.ok(r.body.toString().includes('<base href="/">'));
      assert.strictEqual(r.headers['content-security-policy'], "frame-ancestors 'self' https://moviezone.dev https://*.moviezone.dev");
      assert.strictEqual(r.headers['x-frame-options'], undefined);
      assert.strictEqual((await get(port, '/watch/demo')).status, 200);
    });

    await test('manifests and segments: MIME, caching, Range, CORS (standalone)', async () => {
      let r = await get(port, '/media/demo/master.m3u8');
      assert.strictEqual(r.headers['content-type'].split(';')[0], 'application/vnd.apple.mpegurl');
      assert.strictEqual(r.headers['cache-control'], 'no-cache');
      assert.strictEqual(r.headers['access-control-allow-origin'], '*');
      r = await get(port, '/media/demo/manifest.mpd');
      assert.strictEqual(r.headers['content-type'].split(';')[0], 'application/dash+xml');
      r = await get(port, '/media/demo/chunk-0-00001.m4s', { Range: 'bytes=0-99' });
      assert.strictEqual(r.status, 206);
      assert.strictEqual(r.body.length, 100);
      assert.match(r.headers['cache-control'], /immutable/);
    });

    await test('no path traversal, bad ids rejected, unknown paths 404', async () => {
      assert.notStrictEqual((await get(port, '/media/%2e%2e/secret.txt')).status, 200);
      assert.notStrictEqual((await get(port, '/media/..%2fsecret.txt')).status, 200);
      assert.notStrictEqual((await get(mport, '/stream/media/%2e%2e/secret.txt')).status, 200);
      assert.strictEqual((await get(port, '/api/titles/..%2f..')).status, 400);
      assert.strictEqual((await get(port, '/api/titles/nope')).status, 404);
      assert.strictEqual((await get(mport, '/stream/nope')).status, 404);
    });
  } finally { srv.close(); mounted.close(); }

  // ---------- packager ----------
  const src4k = { height: 2160, fps: 23.976, hdr: 'hdr10', audio: [{ codec: 'eac3', channels: 6, atmos: true }, { codec: 'ac3', channels: 6 }] };

  await test('4K HDR10 plan: HEVC ladder, H.264 SDR fallback, Dolby + AAC per language', async () => {
    const o = parseArgs(['--input', 'a.mkv', '--hindi', 'h.mka', '--id', 'x', '--tmdb', '550']);
    const plan = buildPlan(o, src4k, { audio: [{ codec: 'ac3', channels: 6 }] });
    const a = plan.args.join(' ');
    assert.deepStrictEqual(plan.video.map(v => v.codec + v.h), ['hevc2160', 'hevc1440', 'hevc1080', 'hevc720', 'avc1080', 'avc720']);
    assert.match(a, /transfer=smpte2084/);
    assert.match(a, /high-tier=0/);
    assert.match(a, /tonemap=tonemap=hable/, 'H.264 rungs are tone-mapped to SDR');
    assert.match(a, /keyint=144/, 'GOP = 6s at 23.976fps');
    assert.match(a, /-c:a:0 copy/, 'E-AC-3 (Atmos) source is copied');
    assert.match(a, /-c:a:2 eac3/, 'Hindi AC-3 becomes E-AC-3');
    assert.match(a, /language=hin/);
    assert.match(a, /id=0,streams=0,1,2,3 id=1,streams=4,5 id=2,streams=6 id=3,streams=7 id=4,streams=8 id=5,streams=9/);
    assert.deepStrictEqual(plan.audio.map(x => x.name), ['English (Dolby Atmos)', 'English', 'Hindi (Dolby 5.1)', 'Hindi']);
    assert.strictEqual(plan.meta.defaultAudio, 'hi');
    assert.strictEqual(plan.meta.tmdb, 550);
  });

  await test('SDR 1080p source: no upscale, no tone-map, Hindi from a track of the same file', async () => {
    const p = buildPlan(parseArgs(['--input', 'a.mkv', '--id', 'x', '--hindi-track', '1']),
      { height: 1080, fps: 25, hdr: 'sdr', audio: [{ codec: 'aac', channels: 2 }, { codec: 'aac', channels: 2 }] }, null);
    const a = p.args.join(' ');
    assert.deepStrictEqual(p.video.map(v => v.codec + v.h), ['hevc1080', 'hevc720', 'avc1080', 'avc720']);
    assert.doesNotMatch(a, /smpte2084|tonemap/);
    assert.match(a, /-map 0:a:1/);
    assert.deepStrictEqual(p.audio.map(x => x.group), ['aac', 'aac'], 'stereo sources get no Dolby track');
  });

  await test('HDR without zscale skips the H.264 fallback with a warning; tiny sources are refused', async () => {
    const p = buildPlan(parseArgs(['--input', 'a', '--id', 'x']), src4k, null, { zscale: false });
    assert.ok(p.video.every(v => v.codec === 'hevc'));
    assert.strictEqual(p.warnings.length, 1);
    assert.throws(() => buildPlan(parseArgs(['--input', 'a', '--id', 'x']), { height: 480, fps: 24, hdr: 'sdr', audio: [{ codec: 'aac', channels: 2 }] }, null));
    assert.throws(() => parseArgs(['--hdr', 'dolby']));
  });

  await test('HLS master: languages, Hindi default, separate AAC / Dolby groups, real codec strings', async () => {
    const plan = buildPlan(parseArgs(['--input', 'a', '--hindi', 'h', '--id', 'x']), src4k, { audio: [{ codec: 'ac3', channels: 6 }] });
    // Shape ffmpeg 9 writes (verified against a real encode).
    const mpd = '<AdaptationSet id="0" contentType="video">\n<Representation id="0" mimeType="video/mp4" codecs="hvc1.2.4.L153.90" bandwidth="16000000" width="3840" height="2160" sar="1:1">'
      + '\n<Representation id="4" mimeType="video/mp4" codecs="avc1.640028" bandwidth="6000000" width="1920" height="1080">'
      + '\n<AdaptationSet id="4" contentType="audio">\n<Representation id="8" mimeType="audio/mp4" codecs="ec-3" bandwidth="640000">';
    const m = buildMaster(plan, parseMpd(mpd));
    assert.match(m, /GROUP-ID="aac",LANGUAGE="hi",NAME="Hindi",DEFAULT=YES/);
    assert.match(m, /GROUP-ID="aac",LANGUAGE="en",NAME="English",DEFAULT=NO/);
    assert.match(m, /GROUP-ID="dolby",LANGUAGE="hi",NAME="Hindi \(Dolby 5\.1\)",DEFAULT=YES,AUTOSELECT=YES,CHANNELS="6",URI="media_8\.m3u8"/);
    assert.match(m, /CHANNELS="16\/JOC"/, 'Atmos copy is signalled');
    assert.match(m, /CODECS="hvc1\.2\.4\.L153\.90,mp4a\.40\.2",RESOLUTION=3840x2160,FRAME-RATE=23\.976,VIDEO-RANGE=PQ,AUDIO="aac"\nmedia_0\.m3u8/);
    assert.match(m, /CODECS="hvc1\.2\.4\.L153\.90,ec-3",RESOLUTION=3840x2160,FRAME-RATE=23\.976,VIDEO-RANGE=PQ,AUDIO="dolby"\nmedia_0\.m3u8/);
    assert.match(m, /CODECS="avc1\.640028,mp4a\.40\.2",RESOLUTION=1920x1080,FRAME-RATE=23\.976,VIDEO-RANGE=SDR/);
    assert.strictEqual((m.match(/#EXT-X-STREAM-INF/g) || []).length, 12, '6 pictures x 2 audio groups');
  });

  await test('MPD: missing audio lang is added, existing lang and self-closing tags kept', async () => {
    const audio = [{ set: 2, lang: 'en' }, { set: 3, lang: 'hi' }];
    const xml = '<AdaptationSet id="2" contentType="audio"><AdaptationSet id="3" lang="hin" contentType="audio"><AdaptationSet id="0" contentType="video"/>';
    const out = fixMpdLanguages(xml.replace(' lang="hin"', ''), audio);
    assert.ok(out.includes('<AdaptationSet id="2" contentType="audio" lang="en">'));
    assert.ok(out.includes('<AdaptationSet id="3" contentType="audio" lang="hi">'));
    assert.ok(out.includes('<AdaptationSet id="0" contentType="video"/>'));
    assert.strictEqual(fixMpdLanguages(xml, audio).match(/lang=/g).length, 2, 'never a second lang attribute');
  });

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('streaming tests: ' + passed + ' passed');
})().catch(e => { console.error(e); fs.rmSync(tmp, { recursive: true, force: true }); process.exit(1); });
