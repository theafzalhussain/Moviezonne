#!/usr/bin/env node
'use strict';
/**
 * Package a movie/episode you own or are licensed to stream into HLS + DASH (one set of fMP4 segments).
 *
 *   npm run stream:package -- --input movie.mkv --id my-movie --tmdb 550 --title "My Movie" --year 2024
 *        [--hindi hindi.mka | --hindi-track 1]   Hindi dub: separate file, or audio track N of the input
 *        [--src-lang en] [--src-track 0]          original audio language / track
 *        [--type tv --season 1 --episode 3]       for an episode (one folder per episode)
 *        [--hdr auto|sdr|hdr10|hlg] [--max 2160] [--no-dolby] [--no-avc] [--preset medium]
 *        [--force] [--dry-run]
 *
 * Needs ffmpeg + ffprobe (>= 6) on PATH, or FFMPEG / FFPROBE env vars pointing at them.
 *
 *  Video: HEVC Main10 ladder (2160/1440/1080/720, never above the source) keeping HDR10/HLG, plus an
 *         H.264 SDR fallback (1080/720, tone-mapped from HDR) for browsers without HEVC.
 *  Audio: per language, Dolby Digital Plus 5.1 (E-AC-3; copied untouched when the source already is
 *         E-AC-3, so Atmos survives) when the track has 5.1+, and an AAC stereo track that plays everywhere.
 *  Output: manifest.mpd (DASH) + master.m3u8 (HLS). The HLS master is written here, not by ffmpeg, so it
 *         carries LANGUAGE/NAME/CHANNELS/VIDEO-RANGE and keeps AAC and Dolby in separate audio groups.
 *  Not possible with ffmpeg: Dolby Vision. A DV source comes out as HDR10 (DV TVs play HDR10 too).
 */
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const FFMPEG = process.env.FFMPEG || 'ffmpeg';
const FFPROBE = process.env.FFPROBE || 'ffprobe';
const ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const HEVC_LADDER = [
  { h: 2160, kbps: 16000 },
  { h: 1440, kbps: 9000 },
  { h: 1080, kbps: 5000 },
  { h: 720, kbps: 2500 },
];
const AVC_LADDER = [
  { h: 1080, kbps: 6000 },
  { h: 720, kbps: 3000 },
];
// ISO 639-2 for MP4 metadata, BCP 47 for HLS/DASH, display name.
const LANG = {
  hi: ['hin', 'Hindi'], en: ['eng', 'English'], ta: ['tam', 'Tamil'], te: ['tel', 'Telugu'],
  ml: ['mal', 'Malayalam'], kn: ['kan', 'Kannada'], mr: ['mar', 'Marathi'], bn: ['ben', 'Bengali'],
  ja: ['jpn', 'Japanese'], ko: ['kor', 'Korean'], zh: ['zho', 'Chinese'], es: ['spa', 'Spanish'], fr: ['fra', 'French'],
};

function parseArgs(argv) {
  const o = { hdr: 'auto', max: 2160, dolby: true, avc: true, dryRun: false, force: false, srcLang: 'en',
    srcTrack: 0, hindiTrack: null, segment: 6, preset: 'medium', type: 'movie' };
  const num = (v, name) => { const n = Number(v); if (!Number.isFinite(n)) throw new Error(name + ' needs a number'); return n; };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => { if (i + 1 >= argv.length) throw new Error(a + ' needs a value'); return argv[++i]; };
    if (a === '--input') o.input = next();
    else if (a === '--hindi') o.hindi = next();
    else if (a === '--hindi-track') o.hindiTrack = num(next(), a);
    else if (a === '--src-track') o.srcTrack = num(next(), a);
    else if (a === '--src-lang') o.srcLang = next().toLowerCase();
    else if (a === '--id') o.id = next();
    else if (a === '--tmdb') o.tmdb = num(next(), a);
    else if (a === '--type') o.type = next() === 'tv' ? 'tv' : 'movie';
    else if (a === '--season') o.season = num(next(), a);
    else if (a === '--episode') o.episode = num(next(), a);
    else if (a === '--title') o.title = next();
    else if (a === '--year') o.year = num(next(), a);
    else if (a === '--poster') o.poster = next();
    else if (a === '--hdr') o.hdr = next();
    else if (a === '--max') o.max = num(next(), a);
    else if (a === '--preset') o.preset = next();
    else if (a === '--segment') o.segment = num(next(), a);
    else if (a === '--no-dolby') o.dolby = false;
    else if (a === '--no-avc') o.avc = false;
    else if (a === '--force') o.force = true;
    else if (a === '--dry-run') o.dryRun = true;
    else throw new Error('Unknown option: ' + a);
  }
  if (!['auto', 'sdr', 'hdr10', 'hlg'].includes(o.hdr)) throw new Error('--hdr must be auto, sdr, hdr10 or hlg');
  if (!/^(ultrafast|superfast|veryfast|faster|fast|medium|slow|slower|veryslow)$/.test(o.preset)) throw new Error('bad --preset');
  return o;
}

function probe(file) {
  const r = spawnSync(FFPROBE, ['-v', 'error', '-print_format', 'json', '-show_streams', file], { encoding: 'utf8', maxBuffer: 1 << 26 });
  if (r.error || r.status !== 0) throw new Error('ffprobe failed for ' + file + ': ' + (r.error ? r.error.message : r.stderr));
  const streams = JSON.parse(r.stdout).streams || [];
  const v = streams.find(s => s.codec_type === 'video' && !(s.disposition && s.disposition.attached_pic));
  const tr = v && v.color_transfer;
  const frac = (f) => { const [n, d] = String(f || '').split('/').map(Number); return n > 0 && d > 0 ? n / d : 24; };
  return {
    height: v ? v.height : 0,
    fps: v ? frac(v.avg_frame_rate || v.r_frame_rate) : 24,
    hdr: tr === 'smpte2084' ? 'hdr10' : tr === 'arib-std-b67' ? 'hlg' : 'sdr',
    audio: streams.filter(s => s.codec_type === 'audio').map(a => ({
      codec: a.codec_name, channels: a.channels || 2, atmos: /atmos/i.test(a.profile || ''),
    })),
  };
}

function hasFilter(name) {
  const r = spawnSync(FFMPEG, ['-hide_banner', '-filters'], { encoding: 'utf8', maxBuffer: 1 << 24 });
  return !r.error && new RegExp('\\s' + name + '\\s').test(r.stdout || '');
}

/** Pure: ffmpeg args + a description of every output stream, from options and probe results. */
function buildPlan(o, src, hin, env) {
  const e = Object.assign({ zscale: true }, env);
  const hdr = o.hdr === 'auto' ? src.hdr : o.hdr;
  const top = Math.min(o.max, src.height || 0);
  const hevc = HEVC_LADDER.filter(r => r.h <= top);
  if (!hevc.length) throw new Error('Source height ' + src.height + ' is below the smallest rung (720).');
  const warnings = [];
  let avc = o.avc ? AVC_LADDER.filter(r => r.h <= top) : [];
  if (avc.length && hdr !== 'sdr' && !e.zscale) {
    warnings.push('ffmpeg has no zscale filter, so the H.264 SDR fallback (for browsers without HEVC) is skipped.');
    avc = [];
  }
  const fps = Math.round(src.fps * 1000) / 1000;
  const gop = Math.max(1, Math.round(src.fps * o.segment));
  const color = hdr === 'hdr10' ? ['bt2020', 'smpte2084', 'bt2020nc'] : hdr === 'hlg' ? ['bt2020', 'arib-std-b67', 'bt2020nc'] : ['bt709', 'bt709', 'bt709'];
  // Main tier only (high-tier=0, VBV buffer = maxrate): many TV/PC hardware decoders reject High tier HEVC.
  const x265 = ['keyint=' + gop, 'min-keyint=' + gop, 'scenecut=0', 'open-gop=0', 'repeat-headers=1', 'log-level=error',
    'high-tier=0', 'colorprim=' + color[0], 'transfer=' + color[1], 'colormatrix=' + color[2]];
  if (hdr === 'hdr10') x265.push('hdr10=1', 'hdr10-opt=1');

  const args = ['-hide_banner', '-y', '-i', o.input];
  if (o.hindi) args.push('-i', o.hindi);

  // Filter graph: one decode, split into the HEVC rungs and (once, tone-mapped) the H.264 rungs.
  const parts = [];
  const branches = hevc.length + (avc.length ? 1 : 0);
  parts.push('[0:v:0]split=' + branches + Array.from({ length: branches }, (_, i) => '[s' + i + ']').join(''));
  hevc.forEach((r, i) => parts.push('[s' + i + ']scale=-2:' + r.h + ':flags=lanczos,format=yuv420p10le[v' + i + ']'));
  if (avc.length) {
    const tin = hdr === 'hlg' ? 'arib-std-b67' : 'smpte2084';
    const sdr = hdr === 'sdr' ? 'format=yuv420p'
      : 'zscale=tin=' + tin + ':min=bt2020nc:pin=bt2020:rin=tv:t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,'
        + 'tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv,format=yuv420p';
    const outs = avc.map((_, j) => '[t' + j + ']').join('');
    parts.push('[s' + hevc.length + ']' + sdr + (avc.length > 1 ? ',split=' + avc.length + outs : outs));
    avc.forEach((r, j) => parts.push('[t' + j + ']scale=-2:' + r.h + ':flags=lanczos[v' + (hevc.length + j) + ']'));
  }
  args.push('-filter_complex', parts.join(';'));

  const video = [];
  hevc.forEach((r, i) => {
    args.push('-map', '[v' + i + ']',
      '-c:v:' + i, 'libx265', '-preset:v:' + i, o.preset, '-profile:v:' + i, 'main10',
      '-b:v:' + i, r.kbps + 'k', '-maxrate:v:' + i, Math.round(r.kbps * 1.5) + 'k', '-bufsize:v:' + i, Math.round(r.kbps * 1.5) + 'k',
      '-x265-params:v:' + i, x265.join(':'), '-tag:v:' + i, 'hvc1',
      '-color_primaries:v:' + i, color[0], '-color_trc:v:' + i, color[1], '-colorspace:v:' + i, color[2]);
    video.push({ index: i, codec: 'hevc', h: r.h, kbps: r.kbps, peak: Math.round(r.kbps * 1.5), range: hdr === 'hdr10' ? 'PQ' : hdr === 'hlg' ? 'HLG' : 'SDR' });
  });
  avc.forEach((r, j) => {
    const i = hevc.length + j;
    args.push('-map', '[v' + i + ']',
      '-c:v:' + i, 'libx264', '-preset:v:' + i, o.preset, '-profile:v:' + i, 'high',
      '-b:v:' + i, r.kbps + 'k', '-maxrate:v:' + i, Math.round(r.kbps * 1.5) + 'k', '-bufsize:v:' + i, r.kbps * 2 + 'k',
      '-g:v:' + i, String(gop), '-keyint_min:v:' + i, String(gop), '-sc_threshold:v:' + i, '0',
      '-color_primaries:v:' + i, 'bt709', '-color_trc:v:' + i, 'bt709', '-colorspace:v:' + i, 'bt709');
    video.push({ index: i, codec: 'avc', h: r.h, kbps: r.kbps, peak: Math.round(r.kbps * 1.5), range: 'SDR' });
  });

  // Audio: original language first, then the Hindi dub.
  const tracks = [{ input: 0, track: o.srcTrack, lang: o.srcLang, info: src.audio[o.srcTrack] }];
  if (o.hindi) tracks.push({ input: 1, track: 0, lang: 'hi', info: hin && hin.audio[0] });
  else if (o.hindiTrack != null) tracks.push({ input: 0, track: o.hindiTrack, lang: 'hi', info: src.audio[o.hindiTrack] });

  const audio = [];
  let out = video.length;
  tracks.forEach(t => {
    if (!t.info) throw new Error('Audio track ' + t.track + ' not found for language "' + t.lang + '"');
    const [code, name] = LANG[t.lang] || [t.lang, t.lang];
    const add = (codec) => {
      const n = audio.length;
      args.push('-map', t.input + ':a:' + t.track);
      if (codec === 'copy') args.push('-c:a:' + n, 'copy');
      else if (codec === 'eac3') args.push('-c:a:' + n, 'eac3', '-b:a:' + n, '640k', '-ac:a:' + n, '6');
      else args.push('-c:a:' + n, 'aac', '-b:a:' + n, '160k', '-ac:a:' + n, '2');
      const dolby = codec !== 'aac';
      const label = name + (dolby ? (t.info.atmos && codec === 'copy' ? ' (Dolby Atmos)' : ' (Dolby 5.1)') : '');
      args.push('-metadata:s:a:' + n, 'language=' + code, '-metadata:s:a:' + n, 'title=' + label);
      audio.push({ index: out++, lang: t.lang, name: label, group: dolby ? 'dolby' : 'aac',
        codec: dolby ? 'ec-3' : 'mp4a.40.2', channels: dolby ? (t.info.atmos && codec === 'copy' ? '16/JOC' : '6') : '2',
        kbps: dolby ? 640 : 160 });
    };
    if (o.dolby && t.info.channels >= 6) add(t.info.codec === 'eac3' ? 'copy' : 'eac3');
    add('aac');
  });

  const sets = [];
  const hevcIdx = video.filter(v => v.codec === 'hevc').map(v => v.index);
  const avcIdx = video.filter(v => v.codec === 'avc').map(v => v.index);
  sets.push('id=0,streams=' + hevcIdx.join(','));
  if (avcIdx.length) sets.push('id=1,streams=' + avcIdx.join(','));
  audio.forEach(a => { a.set = sets.length; sets.push('id=' + a.set + ',streams=' + a.index); });

  args.push('-f', 'dash', '-seg_duration', String(o.segment), '-use_template', '1', '-use_timeline', '1',
    '-hls_playlist', '1', '-init_seg_name', 'init-$RepresentationID$.m4s',
    '-media_seg_name', 'chunk-$RepresentationID$-$Number%05d$.m4s',
    '-adaptation_sets', sets.join(' '), 'manifest.mpd');

  const defaultAudio = tracks.some(t => t.lang === 'hi') ? 'hi' : o.srcLang;
  const meta = {
    title: o.title || o.id, year: o.year || null, tmdb: o.tmdb || null, type: o.type,
    season: o.type === 'tv' ? (o.season || 1) : undefined, episode: o.type === 'tv' ? (o.episode || 1) : undefined,
    hdr, maxHeight: hevc[0].h, defaultAudio,
    audio: audio.map(a => ({ lang: a.lang, codec: a.codec, channels: a.channels })),
  };
  return { args, meta, video, audio, fps, defaultAudio, warnings };
}

/** Pure: read Representation attributes (codecs, size) that ffmpeg wrote into the MPD. */
function parseMpd(xml) {
  const reps = {};
  (xml.match(/<Representation\b[^>]*>/g) || []).forEach(tag => {
    const attr = (n) => { const m = tag.match(new RegExp('\\s' + n + '="([^"]*)"')); return m ? m[1] : null; };
    const id = attr('id');
    if (id != null) reps[id] = { codecs: attr('codecs'), width: Number(attr('width')) || 0, height: Number(attr('height')) || 0 };
  });
  return reps;
}

/** Pure: add lang="xx" to audio AdaptationSets ffmpeg left without one. */
function fixMpdLanguages(xml, audio) {
  const bySet = {};
  audio.forEach(a => { bySet[a.set] = a.lang; });
  return xml.replace(/<AdaptationSet\b[^>]*>/g, tag => {
    const m = tag.match(/\sid="(\d+)"/);
    if (!m || bySet[m[1]] == null || /\slang="/.test(tag)) return tag;
    return tag.replace(/(\s*\/?)>$/, ' lang="' + bySet[m[1]] + '"$1>');
  });
}

/** Pure: the HLS master playlist. Every picture is listed once per audio group (AAC / Dolby). */
function buildMaster(plan, reps) {
  const q = (s) => '"' + String(s).replace(/"/g, "'") + '"';
  const lines = ['#EXTM3U', '#EXT-X-VERSION:7', '#EXT-X-INDEPENDENT-SEGMENTS', ''];
  const groups = ['aac', 'dolby'].filter(g => plan.audio.some(a => a.group === g));
  groups.forEach(g => {
    const list = plan.audio.filter(a => a.group === g);
    const def = list.find(a => a.lang === plan.defaultAudio) || list[0];
    list.forEach(a => {
      lines.push('#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=' + q(g) + ',LANGUAGE=' + q(a.lang) + ',NAME=' + q(a.name)
        + ',DEFAULT=' + (a === def ? 'YES' : 'NO') + ',AUTOSELECT=YES,CHANNELS=' + q(a.channels) + ',URI=' + q('media_' + a.index + '.m3u8'));
    });
  });
  lines.push('');
  plan.video.forEach(v => {
    const r = reps[String(v.index)] || {};
    const vcodec = r.codecs || (v.codec === 'hevc' ? 'hvc1.2.4.L153.B0' : 'avc1.640028');
    const res = (r.width && r.height) ? r.width + 'x' + r.height : null;
    groups.forEach(g => {
      const a = plan.audio.filter(x => x.group === g);
      const acodec = (reps[String(a[0].index)] || {}).codecs || a[0].codec;
      const akbps = Math.max.apply(null, a.map(x => x.kbps));
      lines.push('#EXT-X-STREAM-INF:BANDWIDTH=' + (v.peak + akbps) * 1000 + ',AVERAGE-BANDWIDTH=' + (v.kbps + akbps) * 1000
        + ',CODECS=' + q(vcodec + ',' + acodec) + (res ? ',RESOLUTION=' + res : '') + ',FRAME-RATE=' + plan.fps.toFixed(3)
        + ',VIDEO-RANGE=' + v.range + ',AUDIO=' + q(g));
      lines.push('media_' + v.index + '.m3u8');
    });
  });
  return lines.join('\n') + '\n';
}

function main() {
  const o = parseArgs(process.argv.slice(2));
  if (!o.input || !o.id) throw new Error('Usage: --input <file> --id <slug> --tmdb <id> [--hindi <audio file> | --hindi-track N] [--dry-run]');
  if (!ID_RE.test(o.id)) throw new Error('--id must match ' + ID_RE);
  if (!o.tmdb) console.warn('[package] no --tmdb: the title plays at /stream/watch/' + o.id + ' but the site cannot match it to a movie page.');
  if (!fs.existsSync(o.input)) throw new Error('Input not found: ' + o.input);
  if (o.hindi && !fs.existsSync(o.hindi)) throw new Error('Hindi audio not found: ' + o.hindi);
  const libDir = path.resolve(process.env.STREAM_MEDIA_DIR || path.join(__dirname, '..', 'media'));
  const outDir = path.join(libDir, o.id);
  if (fs.existsSync(outDir) && !o.force && !o.dryRun) throw new Error(outDir + ' already exists. Use --force to replace it.');

  const src = probe(o.input);
  const hin = o.hindi ? probe(o.hindi) : null;
  const plan = buildPlan(o, src, hin, { zscale: hasFilter('zscale') });
  plan.warnings.forEach(w => console.warn('[package] WARNING: ' + w));
  console.log('[package] source %dp %s %sfps, audio %s', src.height, src.hdr, plan.fps, JSON.stringify(src.audio));
  console.log('[package] video %s', plan.video.map(v => v.codec + ' ' + v.h + 'p').join(', '));
  console.log('[package] audio %s', plan.audio.map(a => a.name).join(', '));
  if (o.dryRun) { console.log(FFMPEG + ' ' + plan.args.map(a => /[\s$[\];'"]/.test(a) ? JSON.stringify(a) : a).join(' ')); return; }

  // Encode into a temp folder; the library only ever sees a complete title.
  const tmp = path.join(libDir, '.' + o.id + '.tmp-' + process.pid);
  fs.mkdirSync(tmp, { recursive: true });
  try {
    const r = spawnSync(FFMPEG, plan.args.map(a => (a === o.input || a === o.hindi) ? path.resolve(a) : a), { cwd: tmp, stdio: 'inherit' });
    if (r.error || r.status !== 0) throw new Error('ffmpeg failed' + (r.error ? ': ' + r.error.message : ' (exit ' + r.status + ')'));
    const mpdPath = path.join(tmp, 'manifest.mpd');
    const mpd = fixMpdLanguages(fs.readFileSync(mpdPath, 'utf8'), plan.audio);
    fs.writeFileSync(mpdPath, mpd);
    const missing = plan.video.concat(plan.audio).filter(s => !fs.existsSync(path.join(tmp, 'media_' + s.index + '.m3u8')));
    if (missing.length) throw new Error('ffmpeg did not write HLS media playlists for streams ' + missing.map(s => s.index).join(','));
    fs.writeFileSync(path.join(tmp, 'master.m3u8'), buildMaster(plan, parseMpd(mpd)));
    if (o.poster && fs.existsSync(o.poster)) {
      const ext = path.extname(o.poster).toLowerCase();
      fs.copyFileSync(o.poster, path.join(tmp, 'poster' + ext));
      plan.meta.poster = 'poster' + ext;
    }
    fs.writeFileSync(path.join(tmp, 'meta.json'), JSON.stringify(plan.meta, null, 2));
    if (fs.existsSync(outDir)) fs.rmSync(outDir, { recursive: true, force: true }); // --force was given
    fs.renameSync(tmp, outDir);
  } catch (err) {
    fs.rmSync(tmp, { recursive: true, force: true });
    throw err;
  }
  console.log('[package] done -> ' + outDir);
}

if (require.main === module) {
  try { main(); } catch (e) { console.error('[package] ' + e.message); process.exit(1); }
}
module.exports = { buildPlan, buildMaster, parseMpd, fixMpdLanguages, parseArgs, HEVC_LADDER, AVC_LADDER };
