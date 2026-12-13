// TV Drop - posters, summaries and genres from The Movie Database (TMDB).
// Config, in tvdrop.config.json (the key comes from .env):
//   "tmdb": { "apiKey": "${TMDB_API_KEY}", "language": "fr-FR" }
// Either key from themoviedb.org > Settings > API works: the short "API Key"
// or the long "API Read Access Token".
// Results are cached in ~/Library/Caches/tvdrop-tmdb.json; not-found films are retried after a week.
// Only fills in what a source does not give (sources with "tmdb": false are skipped).
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');

const CACHE_FILE = path.join(os.homedir(), 'Library', 'Caches', 'tvdrop-tmdb.json');
const IMG = 'https://image.tmdb.org/t/p/';
const RETRY_MISS = 7 * 86400000;

let cfg = null, apiBase = null;
let cache = {};
try { cache = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8')); } catch { /* empty */ }
let saveTimer = null;
function saveSoon() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    fs.mkdirSync(path.dirname(CACHE_FILE), { recursive: true });
    fs.writeFileSync(CACHE_FILE, JSON.stringify(cache));
  }, 1000);
}

function init(config) {
  const c = config && config.tmdb;
  cfg = c && c.apiKey ? c : null;
  if (cfg) apiBase = (cfg.apiUrl || 'https://api.themoviedb.org/3').replace(/\/$/, '');
}
function enabled() { return Boolean(cfg); }

async function api(route, params) {
  const u = new URL(apiBase + route);
  for (const [k, v] of Object.entries(params || {})) if (v !== undefined && v !== null && v !== '') u.searchParams.set(k, v);
  const headers = { Accept: 'application/json' };
  // Short v3 key goes in the URL, long v4 token in a header.
  if (cfg.apiKey.length <= 40) u.searchParams.set('api_key', cfg.apiKey);
  else headers.Authorization = 'Bearer ' + cfg.apiKey;
  const r = await fetch(u, { headers });
  if (r.status === 429) { await new Promise((res) => setTimeout(res, 1500)); return api(route, params); }
  if (!r.ok) throw new Error(`TMDB: HTTP ${r.status} on ${route}`);
  return r.json();
}

function keyOf(title, year) { return (title || '').toLowerCase().trim() + '|' + (year || ''); }
const EPISODE = /\bs\d{1,2}\s?e\d{1,3}\b|\b\d{1,2}x\d{2}\b/i;

function norm(t) {
  return String(t || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/&/g, 'and')
    .replace(/[^a-z0-9]+/g, ' ').trim();
}
function hasWords(t, want) { const w = ' ' + norm(t) + ' '; return want.split(' ').every((x) => w.indexOf(' ' + x + ' ') >= 0); }
// Only accept a clear match: same title (local or original), or, when the file
// name gives a year, a title that starts the same and a year within one.
function pick(results, title, year) {
  const want = norm(title);
  const y = (r) => (r.release_date ? Number(r.release_date.slice(0, 4)) : null);
  const same = (r) => norm(r.title) === want || norm(r.original_title) === want;
  const close = (r) => year && y(r) && Math.abs(y(r) - year) <= 1;
  return results.find((r) => same(r) && (!year || close(r)))
    || (year && results.find((r) => close(r) && (hasWords(r.title, want) || hasWords(r.original_title, want))))
    || (!year && results.find(same))
    || null;
}

async function lookup(title, year) {
  const lang = cfg.language || 'fr-FR';
  let hit = pick((await api('/search/movie', { query: title, year: year || undefined, language: lang, include_adult: 'false' })).results || [], title, year);
  if (!hit && year) hit = pick((await api('/search/movie', { query: title, language: lang, include_adult: 'false' })).results || [], title, year);
  // File names are often in English: "Spirited Away" is "Le Voyage de Chihiro" in French.
  if (!hit && !/^en/.test(lang)) hit = pick((await api('/search/movie', { query: title, year: year || undefined, language: 'en-US', include_adult: 'false' })).results || [], title, year);
  if (!hit) return null;
  const m = await api('/movie/' + hit.id, { language: lang });
  return {
    tmdbId: m.id,
    title: m.title || hit.title,
    year: m.release_date ? Number(m.release_date.slice(0, 4)) : null,
    overview: m.overview || null,
    duration: m.runtime ? m.runtime * 60 : null,
    genres: (m.genres || []).map((g) => g.name),
    rating: m.vote_average ? Math.round(m.vote_average * 10) / 10 : null,
    poster: m.poster_path ? IMG + 'w500' + m.poster_path : null,
    backdrop: m.backdrop_path ? IMG + 'w780' + m.backdrop_path : null,
  };
}

function apply(item, meta) {
  if (!meta) return item;
  const out = Object.assign({}, item);
  out.title = meta.title || item.title;
  for (const f of ['year', 'overview', 'duration', 'genres', 'rating']) if (out[f] == null && meta[f] != null) out[f] = meta[f];
  if (!out.poster && meta.poster) out.poster = { url: meta.poster };
  if (!out.backdrop && meta.backdrop) out.backdrop = { url: meta.backdrop };
  return out;
}

// Fills items from the cache right away; films not in the cache yet are looked up
// in the background, and onUpdate() is called when some arrive.
const queue = [];
const queued = new Set();
let running = 0;
function enrich(items, onUpdate) {
  if (!cfg) return { items, pending: 0 };
  let pending = 0;
  const out = items.map((it) => {
    if (it.overview && (it.poster || it.backdrop)) return it;
    if (EPISODE.test(it.title) || EPISODE.test(String(it.id))) return it;
    const k = keyOf(it.title, it.year);
    const c = cache[k];
    if (c && (c.meta || Date.now() - c.at < RETRY_MISS)) return apply(it, c.meta);
    pending++;
    if (!queued.has(k)) {
      queued.add(k);
      queue.push({ k, title: it.title, year: it.year, onUpdate });
      pump();
    }
    return it;
  });
  return { items: out, pending };
}
function pump() {
  while (running < 3 && queue.length) {
    const job = queue.shift();
    running++;
    lookup(job.title, job.year)
      .then((meta) => { cache[job.k] = { at: Date.now(), meta }; saveSoon(); })
      .catch((e) => { console.error(e.message); })
      .finally(() => {
        running--;
        queued.delete(job.k);
        if (!queue.length && !running) job.onUpdate && job.onUpdate();
        pump();
      });
  }
}

module.exports = { init, enabled, enrich, lookup };
