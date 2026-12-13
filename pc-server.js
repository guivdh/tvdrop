#!/usr/bin/env node
// TV Drop - Mac side.
// Gathers videos from "sources" (a local folder, your own video APIs...) and
// serves them on the local network to the TV Drop app on the TV.
//
// Usage: node pc-server.js [config file]
//   The config defaults to tvdrop.config.json next to this file.
//   See README.md and sources/ to plug in your own API.
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { Readable } = require('stream');
const tracks = require('./tracks');
const opensubs = require('./opensubs');
const subsync = require('./subsync');
const tmdb = require('./tmdb');
const devmode = require('./devmode');
subsync.setFfmpeg(tracks.FFMPEG);

// Secrets (API keys, tokens) live in .env, never in the config file.
// The config refers to them as "${NAME}".
const ENV_PATH = path.join(__dirname, '.env');
if (fs.existsSync(ENV_PATH)) process.loadEnvFile(ENV_PATH);
const CONFIG_PATH = path.resolve(process.argv[2] || path.join(__dirname, 'tvdrop.config.json'));
if (!fs.existsSync(CONFIG_PATH) && !process.argv[2]) {
  fs.copyFileSync(path.join(__dirname, 'tvdrop.config.example.json'), CONFIG_PATH);
  console.log('Created tvdrop.config.json from tvdrop.config.example.json.');
}
function withEnv(v) {
  if (typeof v === 'string') return v.replace(/\$\{([A-Z0-9_]+)\}/g, (_, name) => process.env[name] || '');
  if (Array.isArray(v)) return v.map(withEnv);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, withEnv(x)]));
  return v;
}
const config = withEnv(JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')));
const PORT = Number(config.port || 8765);
tracks.init(config);
tmdb.init(config);
devmode.init(config);
const MIME = {
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/mp4',
  '.mkv': 'video/x-matroska', '.webm': 'video/webm',
  '.ts': 'video/mp2t', '.m2ts': 'video/mp2t', '.avi': 'video/x-msvideo',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp',
};

// ---------- sources ----------
// Each entry of config.sources loads sources/<module>.js and calls its
// create(options) factory. See sources/README in README.md for the contract.
function expandHome(p) { return typeof p === 'string' && p.startsWith('~') ? path.join(os.homedir(), p.slice(1)) : p; }
const sources = [];
for (const entry of config.sources || []) {
  if (entry.enabled === false) continue;
  const modPath = path.join(__dirname, 'sources', entry.module + '.js');
  const opts = {};
  for (const [k, v] of Object.entries(entry.options || {})) opts[k] = expandHome(v);
  try {
    const src = require(modPath).create(opts);
    src.id = entry.id || entry.module;
    src.name = entry.name || src.id;
    src.tmdb = entry.tmdb !== false;
    if (sources.some((s) => s.id === src.id)) throw new Error(`duplicate source id "${src.id}"`);
    sources.push(src);
  } catch (e) {
    console.error(`Source "${entry.module}" ignored: ${e.message}`);
  }
}
const byId = new Map(sources.map((s) => [s.id, s]));

// Short in-memory cache so the TV does not hit your APIs on every key press.
const LIST_TTL = Number(config.listCacheSeconds || 60) * 1000;
const listCache = new Map();
const lastSearch = new Map();   // key -> last OpenSubtitles results
async function listSource(src) {
  const c = listCache.get(src.id);
  if (c && Date.now() - c.at < LIST_TTL) return c.items;
  let items = (await src.list()) || [];
  // Posters, summaries and genres from TMDB for items that lack them.
  let pending = 0;
  if (src.tmdb) ({ items, pending } = tmdb.enrich(items, () => listCache.clear()));
  const clean = items.filter((it) => it && it.id != null && it.title).map((it) => ({
    key: src.id + ':' + String(it.id),
    source: src.id,
    id: String(it.id),
    title: String(it.title),
    year: it.year || null,
    overview: it.overview || null,
    duration: it.duration || null,       // seconds
    size: it.size || null,                // bytes
    added: it.added || null,              // ms timestamp
    genres: it.genres || null,
    rating: it.rating || null,
    hasThumb: Boolean(it.poster || it.backdrop || src.thumb),
    ext: it.ext || null,
  }));
  listCache.set(src.id, { at: Date.now(), items: clean, pending, raw: new Map(items.map((it) => [String(it.id), it])) });
  return clean;
}
function rawItem(srcId, id) {
  const c = listCache.get(srcId);
  return c ? c.raw.get(id) : null;
}
function parseKey(key) {
  const i = key.indexOf(':');
  if (i < 0) return null;
  const src = byId.get(key.slice(0, i));
  return src ? { src, id: key.slice(i + 1) } : null;
}

// ---------- HTTP helpers ----------
function send(res, code, body, type) {
  res.writeHead(code, {
    'Content-Type': type || 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'no-store',
  });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
}

// Serve a file on disk, with HTTP Range support so the TV can seek.
function streamFile(req, res, abs) {
  let st;
  try { st = fs.statSync(abs); } catch { return send(res, 404, { error: 'not found' }); }
  if (!st.isFile()) return send(res, 404, { error: 'not found' });
  const size = st.size;
  const headers = {
    'Content-Type': MIME[path.extname(abs).toLowerCase()] || 'application/octet-stream',
    'Accept-Ranges': 'bytes',
    'Access-Control-Allow-Origin': '*',
  };
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  let start = 0, end = size - 1, code = 200;
  if (m) {
    if (m[1] === '' && m[2] !== '') start = Math.max(0, size - Number(m[2]));
    else { start = Number(m[1]); if (m[2] !== '') end = Math.min(Number(m[2]), size - 1); }
    if (start > end || start >= size) {
      res.writeHead(416, { 'Content-Range': `bytes */${size}` });
      return res.end();
    }
    code = 206;
    headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
  }
  headers['Content-Length'] = end - start + 1;
  res.writeHead(code, headers);
  if (req.method === 'HEAD') return res.end();
  const stream = fs.createReadStream(abs, { start, end, highWaterMark: 1 << 20 });
  stream.pipe(res);
  res.on('close', () => stream.destroy());
}

// Relay a remote URL to the TV. The Range header is forwarded, so seeking works
// if your API supports it. Your API headers (tokens...) stay on the Mac.
async function proxyUrl(req, res, target) {
  const ctrl = new AbortController();
  res.on('close', () => ctrl.abort());
  const headers = Object.assign({}, target.headers || {});
  if (req.headers.range) headers.Range = req.headers.range;
  let r;
  try {
    r = await fetch(target.url, { headers, redirect: 'follow', signal: ctrl.signal });
  } catch (e) {
    return send(res, 502, { error: 'source unreachable: ' + e.message });
  }
  const out = { 'Access-Control-Allow-Origin': '*' };
  for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'last-modified', 'etag']) {
    const v = r.headers.get(h);
    if (v) out[h] = v;
  }
  if (target.contentType) out['content-type'] = target.contentType;
  res.writeHead(r.status, out);
  if (!r.body || req.method === 'HEAD') return res.end();
  Readable.fromWeb(r.body).on('error', () => res.destroy()).pipe(res);
}

// A source answers with { file } or { url, headers?, contentType? }.
async function serveTarget(req, res, target) {
  if (!target) return send(res, 404, { error: 'not found' });
  if (target.file) return streamFile(req, res, target.file);
  if (target.url) return proxyUrl(req, res, target);
  return send(res, 404, { error: 'not found' });
}

// ---------- routes ----------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const who = req.socket.remoteAddress.replace('::ffff:', '');
  try {
    if (url.pathname === '/api/ping') {
      if (url.searchParams.get('caps')) console.log(`${who} player: ${url.searchParams.get('caps').slice(0, 200)}`);
      return send(res, 200, { ok: true, name: os.hostname() });
    }

    // Time left in the TV's LG developer mode session (the TV warns a week ahead).
    if (url.pathname === '/api/devmode') {
      const d = devmode.current();
      return send(res, 200, { enabled: d.enabled, hoursLeft: d.hoursLeft == null ? null : d.hoursLeft, error: d.error || null });
    }

    if (url.pathname === '/api/list') {
      if (url.searchParams.get('refresh')) listCache.clear();
      const out = { sources: [], files: [] };
      await Promise.all(sources.map(async (src) => {
        try {
          const items = await listSource(src);
          out.sources.push({ id: src.id, name: src.name, count: items.length });
          out.pending = (out.pending || 0) + (listCache.get(src.id).pending || 0);
          out.files.push(...items);
        } catch (e) {
          console.error(`${src.id}: list failed: ${e.message}`);
          out.sources.push({ id: src.id, name: src.name, count: 0, error: e.message });
        }
      }));
      // Keep the order of the config file.
      out.sources.sort((a, b) => sources.indexOf(byId.get(a.id)) - sources.indexOf(byId.get(b.id)));
      console.log(`${who} list (${out.files.length} videos, ${out.sources.length} sources)`);
      return send(res, 200, out);
    }

    // OpenSubtitles: /api/subsearch/<key> lists, /api/subget/<key>?file=<file id> downloads.
    if (url.pathname.startsWith('/api/subsearch/') || url.pathname.startsWith('/api/subget/')) {
      const isGet = url.pathname.startsWith('/api/subget/');
      const key = decodeURIComponent(url.pathname.slice(isGet ? 12 : 15));
      const k = parseKey(key);
      if (!k) return send(res, 404, { error: 'unknown source' });
      if (!listCache.has(k.src.id)) await listSource(k.src);
      const item = rawItem(k.src.id, k.id);
      if (!item) return send(res, 404, { error: 'unknown video' });
      try {
        if (!isGet) {
          const target = await k.src.resolve(item);
          const results = await opensubs.search({ file: target && target.file, title: item.title, year: item.year });
          lastSearch.set(key, results);
          console.log(`${who} OpenSubtitles search: ${item.title} (${results.length} results)`);
          return send(res, 200, { results });
        }
        const fileId = Number(url.searchParams.get('file'));
        const result = (lastSearch.get(key) || []).find((r) => r.fileId === fileId);
        if (!result) return send(res, 404, { error: 'search again' });
        const out = await opensubs.download(key, result);
        tracks.forget(key);
        console.log(`${who} OpenSubtitles download: ${item.title} (${result.lang}, ${out.remaining === null ? '?' : out.remaining} left today)`);
        return send(res, 200, { id: 'o' + out.sub.fileId, remaining: out.remaining });
      } catch (e) {
        console.error(`${key}: ${e.message}`);
        return send(res, e.code || 500, { error: e.message });
      }
    }

    // Audio tracks and subtitles of a video: /api/tracks/<key>, then /sub/<key>?id=<sub id>,
    // and /api/subsync/<key>?id=<sub id> to check the subtitle against the film's dialogue.
    if (url.pathname.startsWith('/api/tracks/') || url.pathname.startsWith('/sub/') || url.pathname.startsWith('/api/subsync/')) {
      const isSub = url.pathname.startsWith('/sub/');
      const isSync = url.pathname.startsWith('/api/subsync/');
      const key = decodeURIComponent(url.pathname.slice(isSub ? 5 : isSync ? 13 : 12));
      const k = parseKey(key);
      if (!k) return send(res, 404, { error: 'unknown source' });
      if (!listCache.has(k.src.id)) await listSource(k.src);
      const item = rawItem(k.src.id, k.id);
      if (!item) return send(res, 404, { error: 'unknown video' });
      const target = await k.src.resolve(item);
      if (!target) return send(res, 404, { error: 'not found' });
      try {
        const info = await tracks.probe(key, target, item);
        const main = info.audio.find((a) => a.default) || info.audio[0];
        if (!isSub && !isSync) {
          // Start building the film's voice map now, so subtitle checks are quick later.
          if (main && tracks.FFMPEG) subsync.voiceMap(key, target, main.index, main.channels).catch(() => {});
          return send(res, 200, tracks.publicTracks(info));
        }
        const subId = url.searchParams.get('id') || '';
        const cues = await tracks.subtitleCues(key, target, item, subId);
        if (isSub) {
          console.log(`${who} subtitles ${subId} (${cues.length} lines): ${item.title}`);
          return send(res, 200, { cues, sync: subsync.cached(key, subId) });
        }
        if (!main) return send(res, 200, { status: 'unknown', text: 'pas de piste audio à comparer', offset: 0, ratio: 1 });
        // ?from=&to=&ratio=&offset=: periodic re-check of the last minutes watched.
        if (url.searchParams.has('from')) {
          const base = { ratio: Number(url.searchParams.get('ratio')) || 1, offset: Number(url.searchParams.get('offset')) || 0 };
          const from = Number(url.searchParams.get('from')) || 0, to = Number(url.searchParams.get('to')) || 0;
          const w = await subsync.checkWindow(key, target, cues, base, from, to, main.index, main.channels);
          console.log(`${who} subtitle re-check ${subId} ${Math.round(from / 60)}-${Math.round(to / 60)} min: ` +
            (w.shift ? `shift ${w.shift > 0 ? '+' : ''}${w.shift} s` : 'no change') + ` (z ${w.z}, p ${w.prom}, ${w.lines} lines): ${item.title}`);
          return send(res, 200, w);
        }
        const r = await subsync.check(key, target, subId, cues, info.duration, main.index, main.channels);
        console.log(`${who} subtitle check ${subId}: ${r.text} (z ${r.z}, p ${r.prom}): ${item.title}`);
        return send(res, 200, r);
      } catch (e) {
        console.error(`${key}: ${e.message}`);
        return send(res, e.code || 500, { error: e.message });
      }
    }

    if (url.pathname.startsWith('/media/') || url.pathname.startsWith('/thumb/')) {
      const isThumb = url.pathname.startsWith('/thumb/');
      const k = parseKey(decodeURIComponent(url.pathname.slice(isThumb ? 7 : 7)));
      if (!k) return send(res, 404, { error: 'unknown source' });
      if (!listCache.has(k.src.id)) await listSource(k.src);
      const item = rawItem(k.src.id, k.id);
      if (!item) return send(res, 404, { error: 'unknown video' });
      if (isThumb) {
        const pic = item.backdrop || item.poster;
        if (pic) return serveTarget(req, res, typeof pic === 'string' ? { url: pic } : pic);
        if (k.src.thumb) return serveTarget(req, res, await k.src.thumb(item));
        return send(res, 404, { error: 'no thumbnail' });
      }
      if (!req.headers.range || req.headers.range.startsWith('bytes=0-')) console.log(`${who} play ${k.src.id}: ${item.title}`);
      // ?audio=<n>&t=<seconds>[&convert=1][&v=h264]: rewrapped (and maybe converted) by ffmpeg,
      // for another audio track, an audio codec or container the TV cannot read, or a video codec it cannot decode.
      if (url.searchParams.has('audio')) {
        const target = await k.src.resolve(item);
        if (!target) return send(res, 404, { error: 'not found' });
        const n = Math.max(0, parseInt(url.searchParams.get('audio'), 10) || 0);
        const t = Math.max(0, Number(url.searchParams.get('t')) || 0);
        const video = url.searchParams.get('v') === 'h264' ? 'h264' : 'copy';
        const info = await tracks.probe(k.src.id + ':' + k.id, target, item);
        const convertAudio = Boolean(url.searchParams.get('convert'));
        console.log(`${who} play ${k.src.id}: ${item.title} (audio ${n}${convertAudio ? ' to AC-3' : ''}${video === 'h264' ? ', video to H.264' : ''}, from ${Math.round(t)} s)`);
        return tracks.remux(req, res, target, { audio: n, t, convertAudio, video, height: info.video && info.video.height });
      }
      return serveTarget(req, res, await k.src.resolve(item));
    }

    send(res, 404, { error: 'not found' });
  } catch (e) {
    console.error(`${req.url}: ${e.message}`);
    if (!res.headersSent) send(res, 500, { error: e.message });
    else res.destroy();
  }
});

server.listen(PORT, '0.0.0.0', () => {
  const ips = Object.values(os.networkInterfaces()).flat()
    .filter((i) => i && i.family === 'IPv4' && !i.internal).map((i) => i.address);
  console.log(`TV Drop on ${ips.map((ip) => `http://${ip}:${PORT}`).join(', ')}`);
  console.log(`Sources: ${sources.map((s) => `${s.name} (${s.id})`).join(', ') || 'none'}`);
  if (!tracks.available) console.log('ffmpeg not found: audio track switching and embedded subtitles are off (brew install ffmpeg).');
  console.log('Ctrl+C to stop.');
  devmode.start((line) => console.log(line));
});
