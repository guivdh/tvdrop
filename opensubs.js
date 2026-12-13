// TV Drop - subtitles from OpenSubtitles.com (REST API v1).
// Config, in tvdrop.config.json (the values come from .env):
//   "opensubtitles": {
//     "apiKey": "${OPENSUBTITLES_API_KEY}",     // required: opensubtitles.com > Profile > API consumers
//     "username": "${OPENSUBTITLES_USERNAME}",  // optional: a logged-in account gets more downloads per day
//     "password": "${OPENSUBTITLES_PASSWORD}",
//     "languages": "fr,en"          // preferred languages, in order
//   }
// Downloaded files are kept in ~/Library/Caches/tvdrop-subs/online/<video>/,
// never next to your videos.
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const ONLINE_DIR = path.join(os.homedir(), 'Library', 'Caches', 'tvdrop-subs', 'online');
const USER_AGENT = 'TVDrop v1.0';

let cfg = null;
let token = null, apiBase = null;

function init(config) {
  const c = config && config.opensubtitles;
  cfg = c && c.apiKey ? c : null;
  if (cfg) apiBase = (cfg.apiUrl || 'https://api.opensubtitles.com/api/v1').replace(/\/$/, '');
}
function enabled() { return Boolean(cfg); }
function languages() {
  return String((cfg && cfg.languages) || 'fr,en').toLowerCase().split(/[\s,]+/).filter(Boolean);
}

// OpenSubtitles hash: file size + sum of the first and last 64 KiB as 64-bit
// little-endian integers, modulo 2^64. Finds subtitles timed for this exact file.
function movieHash(file) {
  const CHUNK = 65536;
  const size = fs.statSync(file).size;
  if (size < CHUNK * 2) return null;
  const fd = fs.openSync(file, 'r');
  try {
    let sum = BigInt(size);
    const buf = Buffer.alloc(CHUNK);
    for (const pos of [0, size - CHUNK]) {
      fs.readSync(fd, buf, 0, CHUNK, pos);
      for (let i = 0; i < CHUNK; i += 8) sum += buf.readBigUInt64LE(i);
    }
    return (sum & 0xffffffffffffffffn).toString(16).padStart(16, '0');
  } finally {
    fs.closeSync(fd);
  }
}

async function api(method, route, body, retried) {
  const headers = { 'Api-Key': cfg.apiKey, 'User-Agent': USER_AGENT, Accept: 'application/json' };
  if (body) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = 'Bearer ' + token;
  const r = await fetch(apiBase + route, { method, headers, body: body ? JSON.stringify(body) : undefined, redirect: 'follow' });
  const text = await r.text();
  let j = null;
  try { j = JSON.parse(text); } catch { /* not JSON */ }
  if (r.status === 401 && token && !retried) { token = null; await login(); return api(method, route, body, true); }
  if (!r.ok) {
    const msg = (j && (j.message || (j.errors && j.errors.join(', ')))) || text.slice(0, 200) || 'HTTP ' + r.status;
    throw Object.assign(new Error('OpenSubtitles: ' + msg), { code: r.status === 406 || r.status === 429 ? 429 : 502 });
  }
  return j;
}

async function login() {
  if (token || !cfg.username || !cfg.password) return;
  const j = await api('POST', '/login', { username: cfg.username, password: cfg.password });
  token = j.token;
  // VIP accounts are told to use another host.
  if (j.base_url && !cfg.apiUrl) apiBase = 'https://' + j.base_url.replace(/^https?:\/\//, '').replace(/\/$/, '') + '/api/v1';
}

// The query must be sorted and lower-case, or the API answers with a redirect.
function qs(params) {
  return Object.keys(params).filter((k) => params[k] !== undefined && params[k] !== null && params[k] !== '').sort()
    .map((k) => encodeURIComponent(k) + '=' + encodeURIComponent(String(params[k]).toLowerCase()).replace(/%2C/g, ',')).join('&');
}

const LANG_LABEL = { fr: 'Français', en: 'Anglais', de: 'Allemand', es: 'Espagnol', it: 'Italien', nl: 'Néerlandais', 'pt-pt': 'Portugais', 'pt-br': 'Portugais (Brésil)', ja: 'Japonais', ru: 'Russe' };

// Words of a release name, to favour subtitles made for the same release (group name, "1080p"...).
function words(str) { return String(str || '').toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 1); }
function norm(str) { return words(str).join(' '); }

// video: { file?, title, year }
async function search(video) {
  if (!cfg) throw Object.assign(new Error('OpenSubtitles is not set up'), { code: 501 });
  await login();
  const langs = languages();
  const hash = video.file ? movieHash(video.file) : null;
  const fileWords = new Set(words(video.file ? path.parse(video.file).name : video.title));
  const raw = [];
  const take = (data) => { for (const d of (data && data.data) || []) raw.push(d.attributes || {}); };

  // 1. By file hash. The hash index holds some wrong entries, so the film is the
  //    IMDb id most of the hash results agree on.
  let imdb = null;
  if (hash) {
    const before = raw.length;
    take(await api('GET', '/subtitles?' + qs({ languages: langs.join(','), moviehash: hash })));
    const votes = {};
    raw.slice(before).forEach((a) => {
      const f = a.feature_details || {};
      if (a.moviehash_match && f.imdb_id) votes[f.imdb_id] = (votes[f.imdb_id] || 0) + 1;
    });
    const best = Object.keys(votes).sort((x, y) => votes[y] - votes[x])[0];
    if (best && votes[best] >= 2) imdb = Number(best);
  }
  // 2. Every subtitle of that film, or a title + year search.
  take(await api('GET', '/subtitles?' + qs(imdb ? { imdb_id: imdb, languages: langs.join(',') }
    : { languages: langs.join(','), query: video.title, year: video.year || undefined })));

  const wanted = norm(video.title);
  const seen = new Map();
  for (const a of raw) {
    const f = (a.files || [])[0];
    const fd = a.feature_details || {};
    if (!f || (a.files || []).length > 1) continue;                  // skip multi-CD subtitles
    if (!langs.includes(String(a.language).toLowerCase())) continue;
    if (imdb ? fd.imdb_id !== imdb
      : (fd.title && norm(fd.title) !== wanted && norm(fd.movie_name || '').indexOf(wanted) < 0) ||
        (video.year && fd.year && Math.abs(fd.year - video.year) > 1)) continue;
    const prev = seen.get(f.file_id);
    const match = Boolean(a.moviehash_match);
    if (prev) { prev.match = prev.match || match; continue; }
    seen.set(f.file_id, {
      fileId: f.file_id,
      lang: a.language || null,
      langLabel: LANG_LABEL[a.language] || a.language || '?',
      release: a.release || f.file_name || '',
      match,
      same: words(a.release).filter((w) => fileWords.has(w)).length,
      downloads: a.download_count || 0,
      sdh: Boolean(a.hearing_impaired),
      machine: Boolean(a.machine_translated || a.ai_translated),
    });
  }
  // "Same version": the release name shares almost all the words of the file name.
  const need = Math.max(3, fileWords.size - 1);
  const list = [...seen.values()];
  list.forEach((r) => { r.score = r.same + (r.match ? 1 : 0); r.sameVersion = r.same >= need; });
  const rank = (l) => { const i = langs.indexOf(l); return i < 0 ? 99 : i; };
  return list.sort((x, y) =>
    rank(x.lang) - rank(y.lang) || (x.machine - y.machine) || (y.score - x.score) || (y.downloads - x.downloads))
    .slice(0, 40)
    .map(({ score, same, ...r }) => r);
}

function dirFor(key) { return path.join(ONLINE_DIR, crypto.createHash('sha1').update(key).digest('hex')); }

// Subtitles already downloaded for this video: [{ fileId, file, lang, label }].
function downloaded(key) {
  const dir = dirFor(key);
  try { return JSON.parse(fs.readFileSync(path.join(dir, 'index.json'), 'utf8')).filter((s) => fs.existsSync(path.join(dir, s.name))).map((s) => Object.assign({ file: path.join(dir, s.name) }, s)); }
  catch { return []; }
}

async function download(key, result) {
  if (!cfg) throw Object.assign(new Error('OpenSubtitles is not set up'), { code: 501 });
  const done = downloaded(key).find((s) => s.fileId === result.fileId);
  if (done) return { sub: done, remaining: null };
  await login();
  const j = await api('POST', '/download', { file_id: result.fileId, sub_format: 'srt' });
  if (!j || !j.link) throw new Error('OpenSubtitles: no download link' + (j && j.message ? ' (' + j.message + ')' : ''));
  const r = await fetch(j.link, { headers: { 'User-Agent': USER_AGENT } });
  if (!r.ok) throw new Error('OpenSubtitles: download failed, HTTP ' + r.status);
  const buf = Buffer.from(await r.arrayBuffer());
  const dir = dirFor(key);
  fs.mkdirSync(dir, { recursive: true });
  const name = result.fileId + '.srt';
  fs.writeFileSync(path.join(dir, name), buf);
  const label = [result.langLabel, result.sdh ? 'SDH' : null, 'OpenSubtitles'].filter(Boolean).join(' · ');
  const entry = { fileId: result.fileId, name, lang: result.lang, label, release: result.release };
  const list = downloaded(key).map((s) => ({ fileId: s.fileId, name: s.name, lang: s.lang, label: s.label, release: s.release }));
  list.push(entry);
  fs.writeFileSync(path.join(dir, 'index.json'), JSON.stringify(list, null, 1));
  return { sub: Object.assign({ file: path.join(dir, name) }, entry), remaining: typeof j.remaining === 'number' ? j.remaining : null };
}

module.exports = { init, enabled, search, download, downloaded, movieHash };
