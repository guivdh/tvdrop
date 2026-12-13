// TV Drop - audio tracks and subtitles.
// Uses ffprobe / ffmpeg (brew install ffmpeg) to:
//   - list the audio tracks and subtitles of a video,
//   - extract a subtitle (embedded, or a .srt/.vtt/.ass file next to the video) as JSON cues,
//   - remux a video with another audio track, for when the TV cannot switch tracks itself.
// Works without ffmpeg too: then only subtitle files next to the video are listed.
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn } = require('child_process');
const opensubs = require('./opensubs');

function findBin(name) {
  for (const dir of ['/opt/homebrew/bin', '/usr/local/bin', ...(process.env.PATH || '').split(':')]) {
    const p = path.join(dir, name);
    try { fs.accessSync(p, fs.constants.X_OK); return p; } catch { /* next */ }
  }
  return null;
}
const FFPROBE = findBin('ffprobe');
const FFMPEG = findBin('ffmpeg');
const SUB_CACHE = path.join(os.homedir(), 'Library', 'Caches', 'tvdrop-subs');
const SUB_EXT = new Set(['.srt', '.vtt', '.ass', '.ssa']);
const VIDEO_EXT = new Set(['.mp4', '.m4v', '.mkv', '.mov', '.ts', '.m2ts', '.webm', '.avi']);
// Audio codecs LG webOS TVs (2020+) cannot decode: these are converted to AC-3.
const TV_UNSUPPORTED_AUDIO = new Set(['dts', 'truehd', 'mlp', 'flac', 'vorbis', 'pcm_s24le', 'pcm_s16le', 'pcm_bluray', 'pcm_dvd']);
// Video the TV decodes itself (LG webOS 5, 2020). Anything else is converted to H.264 by the Mac.
const TV_VIDEO = new Set(['h264', 'hevc', 'vp9', 'av1', 'mpeg2video']);
// Containers the TV's player opens from a URL. Others (AVI, WMV, FLV...) are rewrapped as MPEG-TS.
const TV_CONTAINERS = new Set(['.mp4', '.m4v', '.mov', '.mkv', '.webm', '.ts', '.m2ts']);
// Picture-based subtitles cannot be turned into text.
const BITMAP_SUBS = new Set(['hdmv_pgs_subtitle', 'dvd_subtitle', 'dvb_subtitle', 'xsub']);

const LANG_NAMES = {
  fr: 'Français', fre: 'Français', fra: 'Français', en: 'Anglais', eng: 'Anglais', de: 'Allemand', ger: 'Allemand', deu: 'Allemand',
  es: 'Espagnol', spa: 'Espagnol', it: 'Italien', ita: 'Italien', nl: 'Néerlandais', dut: 'Néerlandais', nld: 'Néerlandais',
  pt: 'Portugais', por: 'Portugais', ja: 'Japonais', jpn: 'Japonais', ko: 'Coréen', kor: 'Coréen', zh: 'Chinois', chi: 'Chinois', zho: 'Chinois',
  ru: 'Russe', rus: 'Russe', ar: 'Arabe', ara: 'Arabe', pl: 'Polonais', pol: 'Polonais', sv: 'Suédois', swe: 'Suédois',
  da: 'Danois', dan: 'Danois', no: 'Norvégien', nor: 'Norvégien', fi: 'Finnois', fin: 'Finnois', tr: 'Turc', tur: 'Turc',
  el: 'Grec', gre: 'Grec', ell: 'Grec', he: 'Hébreu', heb: 'Hébreu', hi: 'Hindi', hin: 'Hindi', cs: 'Tchèque', cze: 'Tchèque', ces: 'Tchèque',
  hu: 'Hongrois', hun: 'Hongrois', ro: 'Roumain', rum: 'Roumain', ron: 'Roumain', uk: 'Ukrainien', ukr: 'Ukrainien',
};
const LANG_WORDS = {
  french: 'fr', francais: 'fr', 'français': 'fr', vf: 'fr', vff: 'fr', vfq: 'fr', english: 'en', anglais: 'en', german: 'de',
  spanish: 'es', italian: 'it', dutch: 'nl', portuguese: 'pt', japanese: 'ja', korean: 'ko', chinese: 'zh', russian: 'ru',
};
function langName(code) {
  if (!code || code === 'und') return null;
  return LANG_NAMES[code.toLowerCase()] || code;
}
const CHANNELS = { 1: 'mono', 2: 'stéréo', 6: '5.1', 8: '7.1' };
const CODEC_NAMES = { ac3: 'Dolby Digital', eac3: 'Dolby Digital+', truehd: 'Dolby TrueHD', dts: 'DTS', aac: 'AAC', mp3: 'MP3', opus: 'Opus', flac: 'FLAC' };

// ---------- inputs: a file on the Mac, or a URL (with the source's headers) ----------
function inputArgs(target) {
  if (target.file) return ['-i', target.file];
  const h = Object.entries(target.headers || {}).map(([k, v]) => `${k}: ${v}\r\n`).join('');
  return [...(h ? ['-headers', h] : []), '-i', target.url];
}

function run(bin, args, opts) {
  return new Promise((resolve, reject) => {
    const p = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const out = [], err = [];
    const t = setTimeout(() => p.kill('SIGKILL'), (opts && opts.timeout) || 30000);
    p.stdout.on('data', (d) => out.push(d));
    p.stderr.on('data', (d) => err.push(d));
    p.on('error', (e) => { clearTimeout(t); reject(e); });
    p.on('close', (code) => {
      clearTimeout(t);
      if (code === 0) resolve(Buffer.concat(out));
      else reject(new Error(Buffer.concat(err).toString().trim().split('\n').pop() || `${path.basename(bin)} exited ${code}`));
    });
  });
}

// ---------- subtitle files next to a video on the Mac ----------
// Matches "Movie.srt", "Movie.fr.srt", "Movie.French.forced.srt", and files in
// a "Subs" / "Subtitles" folder. If the folder holds a single video, every subtitle file in it counts.
function sidecarSubs(videoFile) {
  const dir = path.dirname(videoFile);
  const base = path.parse(videoFile).name.toLowerCase();
  let names;
  try { names = fs.readdirSync(dir); } catch { return []; }
  const videos = names.filter((n) => VIDEO_EXT.has(path.extname(n).toLowerCase()));
  const found = [];
  const consider = (abs, rel, always) => {
    if (!SUB_EXT.has(path.extname(abs).toLowerCase())) return;
    const stem = path.parse(abs).name;
    if (!always && !stem.toLowerCase().startsWith(base)) return;
    const rest = (stem.toLowerCase().startsWith(base) ? stem.slice(base.length) : stem)
      .split(/[._\-\s]+/).filter(Boolean).map((w) => w.toLowerCase());
    let lang = null;
    for (const w of rest) {
      if (LANG_NAMES[w]) { lang = w; break; }
      if (LANG_WORDS[w]) { lang = LANG_WORDS[w]; break; }
    }
    found.push({ file: abs, rel, lang, forced: rest.includes('forced'), sdh: rest.includes('sdh') || rest.includes('hi') });
  };
  for (const n of names) consider(path.join(dir, n), n, videos.length === 1);
  for (const n of names) {
    if (!/^(subs?|subtitles?|sous-titres)$/i.test(n)) continue;
    let inner;
    try { inner = fs.readdirSync(path.join(dir, n)); } catch { continue; }
    for (const m of inner) consider(path.join(dir, n, m), n + '/' + m, true);
  }
  return found.sort((a, b) => a.rel.localeCompare(b.rel));
}

// ---------- probe ----------
const probeCache = new Map();
async function probe(key, target, item) {
  const stamp = target.file ? (() => { try { const s = fs.statSync(target.file); return s.size + ':' + s.mtimeMs; } catch { return ''; } })() : '';
  const c = probeCache.get(key);
  if (c && c.stamp === stamp) return c.result;

  const result = { ffmpeg: Boolean(FFPROBE && FFMPEG), duration: null, audio: [], subs: [] };
  if (FFPROBE) {
    try {
      const raw = await run(FFPROBE, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', ...inputArgs(target)], { timeout: 20000 });
      const j = JSON.parse(raw.toString());
      result.duration = Number(j.format && j.format.duration) || null;
      let a = 0, s = 0;
      for (const st of j.streams || []) {
        const tags = st.tags || {};
        const disp = st.disposition || {};
        if (st.codec_type === 'video' && !result.video && !(disp.attached_pic)) {
          const tenBitH264 = st.codec_name === 'h264' && /10|12/.test(st.pix_fmt || '') ;
          result.video = { codec: st.codec_name, pixFmt: st.pix_fmt || null, width: st.width || 0, height: st.height || 0,
            ok: TV_VIDEO.has(st.codec_name) && !tenBitH264 };
        } else if (st.codec_type === 'audio') {
          const parts = [langName(tags.language), CODEC_NAMES[st.codec_name] || st.codec_name, CHANNELS[st.channels] || (st.channels ? st.channels + ' canaux' : null)].filter(Boolean);
          result.audio.push({
            index: a++, lang: tags.language || null, codec: st.codec_name, channels: st.channels || 0,
            label: tags.title && !parts.includes(tags.title) ? tags.title + ' · ' + parts.join(' · ') : parts.join(' · ') || 'Piste ' + a,
            default: Boolean(disp.default), needsConvert: TV_UNSUPPORTED_AUDIO.has(st.codec_name),
          });
        } else if (st.codec_type === 'subtitle') {
          const n = s++;
          const flags = [disp.forced ? 'forcés' : null, disp.hearing_impaired ? 'SDH' : null].filter(Boolean);
          result.subs.push({
            id: 'e' + n, lang: tags.language || null, codec: st.codec_name,
            label: [tags.title || langName(tags.language) || 'Sous-titres ' + (n + 1), ...flags].join(' · '),
            forced: Boolean(disp.forced), default: Boolean(disp.default),
            supported: !BITMAP_SUBS.has(st.codec_name),
          });
        }
      }
    } catch (e) {
      result.error = e.message;
    }
  }
  // How the TV should get this video:
  //   direct    - the file as is
  //   remux     - same video and audio, rewrapped as MPEG-TS (container the TV cannot open)
  //   transcode - video converted to H.264 (codec the TV cannot decode)
  const ext = target.file ? path.extname(target.file).toLowerCase() : path.extname(new URL(target.url).pathname).toLowerCase();
  result.playback = 'direct';
  if (result.video && !result.video.ok && FFMPEG) result.playback = 'transcode';
  else if (result.video && ext && !TV_CONTAINERS.has(ext) && FFMPEG) result.playback = 'remux';
  if (target.file) {
    sidecarSubs(target.file).forEach((f, i) => {
      result.subs.push({
        id: 'f' + i, lang: f.lang, codec: path.extname(f.file).slice(1).toLowerCase(),
        label: [langName(f.lang) || f.rel, f.forced ? 'forcés' : null, f.sdh ? 'SDH' : null, 'fichier'].filter(Boolean).join(' · '),
        forced: f.forced, default: false, supported: true, file: f.file,
      });
    });
  }
  // Subtitles downloaded from OpenSubtitles for this video.
  opensubs.downloaded(key).forEach((o) => {
    result.subs.push({ id: 'o' + o.fileId, lang: o.lang, codec: 'srt', label: o.label, forced: false, default: false, supported: true, file: o.file });
  });
  // Subtitles given by the source itself (e.g. json-api "subtitles": [{ lang, label, url }]).
  (item.subtitles || []).forEach((sub, i) => {
    if (!sub || !sub.url) return;
    result.subs.push({
      id: 'x' + i, lang: sub.lang || null, codec: (path.extname(new URL(sub.url).pathname).slice(1) || 'srt').toLowerCase(),
      label: sub.label || langName(sub.lang) || 'Sous-titres ' + (i + 1), forced: Boolean(sub.forced), default: false, supported: true,
      remote: { url: sub.url, headers: sub.headers },
    });
  });
  probeCache.set(key, { stamp, result });
  return result;
}

// What the TV gets: no file paths, no URLs, no headers.
// Only subtitles in these languages are shown (config "subtitleLanguages"); unknown languages are kept.
let subLangs = ['fr', 'en'];
function init(config) {
  opensubs.init(config);
  if (Array.isArray(config.subtitleLanguages) && config.subtitleLanguages.length) subLangs = config.subtitleLanguages.map((l) => String(l).toLowerCase());
}
const ISO1 = { fre: 'fr', fra: 'fr', eng: 'en', ger: 'de', deu: 'de', spa: 'es', ita: 'it', dut: 'nl', nld: 'nl', por: 'pt', jpn: 'ja', rus: 'ru', chi: 'zh', zho: 'zh', kor: 'ko' };
function langOk(lang) {
  if (!lang || lang === 'und') return true;
  const l = lang.toLowerCase().split('-')[0];
  return subLangs.includes(ISO1[l] || l);
}
function publicTracks(r) {
  return {
    ffmpeg: r.ffmpeg, duration: r.duration, error: r.error, online: opensubs.enabled(),
    playback: r.playback, video: r.video ? { codec: r.video.codec, width: r.video.width, height: r.video.height } : null,
    audio: r.audio,
    subs: r.subs.filter((s) => langOk(s.lang)).map((s) => ({ id: s.id, lang: s.lang, label: s.label, forced: s.forced, default: s.default, supported: s.supported })),
  };
}

// ---------- subtitles as JSON cues ----------
function decodeText(buf) {
  if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) buf = buf.subarray(3);
  try { return new TextDecoder('utf-8', { fatal: true }).decode(buf); } catch { return new TextDecoder('windows-1252').decode(buf); }
}
function parseTime(t) {
  const m = /(?:(\d+):)?(\d{1,2}):(\d{2})[.,](\d{1,3})/.exec(t);
  if (!m) return NaN;
  return (Number(m[1] || 0) * 3600) + Number(m[2]) * 60 + Number(m[3]) + Number(m[4].padEnd(3, '0')) / 1000;
}
// Parses SRT and WebVTT. Keeps <i>, <b>, <u> and line breaks; drops other tags and {\an8}-style codes.
function parseCues(text) {
  const cues = [];
  const blocks = text.replace(/\r/g, '').split(/\n{2,}/);
  for (const block of blocks) {
    const lines = block.split('\n');
    const i = lines.findIndex((l) => l.includes('-->'));
    if (i < 0) continue;
    const [a, b] = lines[i].split('-->');
    const s = parseTime(a), e = parseTime(b);
    if (!isFinite(s) || !isFinite(e)) continue;
    const body = lines.slice(i + 1).join('\n')
      .replace(/\{\\[^}]*\}/g, '')
      .replace(/<(?!\/?[ibu]>)[^>]*>/gi, '')
      .trim();
    if (body) cues.push({ s: Math.round(s * 1000) / 1000, e: Math.round(e * 1000) / 1000, t: body });
  }
  return cues.sort((x, y) => x.s - y.s);
}

const subJobs = new Map();
async function subtitleCues(key, target, item, subId) {
  const r = await probe(key, target, item);
  const sub = r.subs.find((s) => s.id === subId);
  if (!sub) throw Object.assign(new Error('unknown subtitle'), { code: 404 });
  if (!sub.supported) throw Object.assign(new Error('picture-based subtitles cannot be shown'), { code: 415 });

  if (sub.file && /^(srt|vtt)$/.test(sub.codec)) return parseCues(decodeText(fs.readFileSync(sub.file)));
  if (sub.remote) {
    const res = await fetch(sub.remote.url, { headers: sub.remote.headers || {} });
    if (!res.ok) throw new Error(`HTTP ${res.status} on subtitle`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (/^(srt|vtt)$/.test(sub.codec)) return parseCues(decodeText(buf));
    return parseCues(await convertToSrt(['-i', 'pipe:0'], buf));
  }
  if (!FFMPEG) throw new Error('ffmpeg is not installed (brew install ffmpeg)');

  // Embedded subtitles or .ass files: convert to SRT with ffmpeg, cached on disk.
  const id = crypto.createHash('sha1').update(key + '|' + subId + '|' + (target.file ? fs.statSync(target.file).mtimeMs : '')).digest('hex');
  const cacheFile = path.join(SUB_CACHE, id + '.json');
  if (fs.existsSync(cacheFile)) return JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
  if (!subJobs.has(id)) {
    const job = (async () => {
      const args = sub.file ? ['-i', sub.file, '-map', '0:s:0'] : [...inputArgs(target), '-map', '0:s:' + subId.slice(1)];
      const cues = parseCues(await convertToSrt(args));
      fs.mkdirSync(SUB_CACHE, { recursive: true });
      fs.writeFileSync(cacheFile, JSON.stringify(cues));
      return cues;
    })();
    subJobs.set(id, job);
    job.finally(() => subJobs.delete(id)).catch(() => {});
  }
  return subJobs.get(id);
}
function convertToSrt(args, stdin) {
  return new Promise((resolve, reject) => {
    const p = spawn(FFMPEG, ['-v', 'error', '-nostdin', ...args, '-c:s', 'srt', '-f', 'srt', 'pipe:1'].filter((a) => !(stdin && a === '-nostdin')),
      { stdio: [stdin ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
    const out = [], err = [];
    const t = setTimeout(() => p.kill('SIGKILL'), 10 * 60000);
    p.stdout.on('data', (d) => out.push(d));
    p.stderr.on('data', (d) => err.push(d));
    p.on('error', reject);
    p.on('close', (code) => {
      clearTimeout(t);
      if (code === 0) resolve(decodeText(Buffer.concat(out)));
      else reject(new Error(Buffer.concat(err).toString().trim().split('\n').pop() || 'ffmpeg failed'));
    });
    if (stdin) p.stdin.end(stdin);
  });
}

// ---------- video with another audio track ----------
// Streams MPEG-TS from time t: video copied as is, chosen audio copied (or
// converted to AC-3 if the TV cannot decode it). No seeking inside the stream:
// the TV asks again with a new t.
// opts: { audio: index, t: seconds, convertAudio: bool, video: 'copy' | 'h264', height: source height }
function remux(req, res, target, opts) {
  if (!FFMPEG) {
    res.writeHead(501, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
    return res.end(JSON.stringify({ error: 'ffmpeg is not installed (brew install ffmpeg)' }));
  }
  const args = ['-v', 'error', '-nostdin'];
  if (opts.t > 0) args.push('-ss', String(opts.t));
  args.push(...inputArgs(target), '-map', '0:v:0', '-map', '0:a:' + (opts.audio || 0) + '?');
  if (opts.video === 'h264') {
    // Apple's hardware encoder: fast enough for real time, even 4K on Apple Silicon.
    const h = opts.height || 1080;
    const rate = h > 1440 ? '20M' : h > 800 ? '10M' : '5M';
    args.push('-vf', 'format=yuv420p', '-c:v', 'h264_videotoolbox', '-allow_sw', '1', '-realtime', '1',
      '-b:v', rate, '-maxrate', rate, '-bufsize', rate, '-profile:v', 'high', '-g', '48');
  } else args.push('-c:v', 'copy');
  if (opts.convertAudio) args.push('-c:a', 'ac3', '-b:a', '640k');
  else args.push('-c:a', 'copy');
  args.push('-sn', '-dn', '-muxdelay', '0', '-f', 'mpegts', 'pipe:1');
  const p = spawn(FFMPEG, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  let err = '';
  p.stderr.on('data', (d) => { err = (err + d).slice(-2000); });
  p.on('close', (code) => { if (code && code !== 255 && !res.destroyed) console.error('remux: ' + err.trim().split('\n').pop()); });
  res.writeHead(200, { 'Content-Type': 'video/mp2t', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' });
  if (req.method === 'HEAD') { p.kill('SIGKILL'); return res.end(); }
  p.stdout.pipe(res);
  res.on('close', () => p.kill('SIGKILL'));
}

function forget(key) { probeCache.delete(key); }

module.exports = { FFMPEG, init, forget, probe, publicTracks, subtitleCues, remux, available: Boolean(FFPROBE && FFMPEG) };
