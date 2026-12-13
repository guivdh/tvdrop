// TV Drop - checks that a subtitle fits the film, and fixes its timing.
//
// 1. Voice map: ffmpeg decodes the film's audio (speech band, centre channel
//    for 5.1) and we keep, every 100 ms, how much louder it is than the
//    surrounding 4 s. Speech pops out of music and noise that way; plain
//    loudness does not work on films. Cached in ~/Library/Caches/tvdrop-subs/voice/.
// 2. The subtitle is slid over that map: for each time shift (±2 min) and each
//    frame-rate ratio (23.976 / 24 / 25 fps conversions), we measure how loud the
//    film is while lines are on screen. Right timing = lines sit on speech.
// 3. Verdict: in sync, shifted (fixed), or does not match this film.
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn } = require('child_process');

const VOICE_DIR = path.join(os.homedir(), 'Library', 'Caches', 'tvdrop-subs', 'voice');
const STEP = 0.1;                 // seconds per frame of the voice map
const MAX_SHIFT = 120;            // seconds searched each way
const RATIOS = [1, 25 / 23.976, 23.976 / 25, 24 / 23.976, 23.976 / 24, 25 / 24, 24 / 25];

let FFMPEG = null;
function setFfmpeg(bin) { FFMPEG = bin; }

function inputArgs(target) {
  if (target.file) return ['-i', target.file];
  const h = Object.entries(target.headers || {}).map(([k, v]) => `${k}: ${v}\r\n`).join('');
  return [...(h ? ['-headers', h] : []), '-i', target.url];
}
function cacheName(key, target) {
  let stamp = '';
  if (target.file) { try { const s = fs.statSync(target.file); stamp = s.size + ':' + s.mtimeMs; } catch { /* none */ } }
  return path.join(VOICE_DIR, crypto.createHash('sha1').update('v2|' + key + '|' + stamp).digest('hex') + '.f32');
}

// ---------- voice map ----------
const jobs = new Map();
function voiceMap(key, target, audioIndex, channels) {
  const file = cacheName(key, target);
  if (fs.existsSync(file)) {
    const b = fs.readFileSync(file);
    return Promise.resolve(new Float32Array(b.buffer, b.byteOffset, b.length / 4));
  }
  if (jobs.has(file)) return jobs.get(file);
  if (!FFMPEG) return Promise.reject(new Error('ffmpeg is not installed'));
  const job = new Promise((resolve, reject) => {
    const RATE = 8000, SUB = RATE * 0.02;            // 20 ms sub-frames
    const pick = channels >= 6 ? 'pan=mono|c0=FC,' : '';   // dialogue lives in the centre channel
    const p = spawn(FFMPEG, ['-v', 'error', '-nostdin', ...inputArgs(target), '-map', '0:a:' + (audioIndex || 0), '-vn', '-sn',
      '-af', pick + 'highpass=f=300,highpass=f=300,lowpass=f=3400,lowpass=f=3400', '-ac', '1', '-ar', String(RATE), '-f', 's16le', 'pipe:1'],
      { stdio: ['ignore', 'pipe', 'pipe'] });
    const sub = [];
    let acc = 0, n = 0, carry = null, err = '';
    p.stdout.on('data', (chunk) => {
      if (carry) { chunk = Buffer.concat([carry, chunk]); carry = null; }
      const even = chunk.length & ~1;
      if (even < chunk.length) carry = chunk.subarray(even);
      for (let i = 0; i < even; i += 2) {
        const v = chunk.readInt16LE(i);
        acc += v * v;
        if (++n === SUB) { sub.push(10 * Math.log10(acc / SUB + 1)); acc = 0; n = 0; }
      }
    });
    p.stderr.on('data', (d) => { err = (err + d).slice(-1000); });
    p.on('error', reject);
    p.on('close', (code) => {
      const nf = Math.floor(sub.length / 5);
      if (code !== 0 || nf < 600) return reject(new Error('voice map failed: ' + (err.trim().split('\n').pop() || 'code ' + code)));
      const db = new Float64Array(nf);
      for (let i = 0; i < nf; i++) db[i] = (sub[5 * i] + sub[5 * i + 1] + sub[5 * i + 2] + sub[5 * i + 3] + sub[5 * i + 4]) / 5;
      // Contrast with the median of the surrounding ±2 s.
      const W = 20, win = [];
      const contrast = new Float64Array(nf);
      for (let i = 0; i < nf; i++) {
        win.length = 0;
        for (let j = Math.max(0, i - W); j <= Math.min(nf - 1, i + W); j++) win.push(db[j]);
        win.sort((a, b) => a - b);
        contrast[i] = db[i] - win[win.length >> 1];
      }
      // Normalise: 0 = average, clipped to ±3 standard deviations.
      let mean = 0; for (const v of contrast) mean += v; mean /= nf;
      let sd = 0; for (const v of contrast) sd += (v - mean) * (v - mean); sd = Math.sqrt(sd / nf) || 1;
      const out = new Float32Array(nf);
      for (let i = 0; i < nf; i++) out[i] = Math.max(-3, Math.min(3, (contrast[i] - mean) / sd));
      fs.mkdirSync(VOICE_DIR, { recursive: true });
      fs.writeFileSync(file, Buffer.from(out.buffer));
      resolve(out);
    });
  });
  jobs.set(file, job);
  job.finally(() => jobs.delete(file)).catch(() => {});
  return job;
}

// ---------- matching ----------
// Mean loudness while lines are on screen, for every shift, at one ratio.
function scores(prefix, n, cues, ratio) {
  const shifts = Math.round(MAX_SHIFT / STEP);
  const out = new Float64Array(2 * shifts + 1);
  let total = 0;
  const iv = cues.map((c) => {
    const a = Math.round(c.s * ratio / STEP), b = Math.max(a + 1, Math.round(c.e * ratio / STEP));
    total += b - a;
    return [a, b];
  });
  for (let k = -shifts; k <= shifts; k++) {
    let sum = 0;
    for (let i = 0; i < iv.length; i++) {
      const a = Math.max(0, iv[i][0] + k), b = Math.min(n, iv[i][1] + k);
      if (b > a) sum += prefix[b] - prefix[a];
    }
    out[k + shifts] = sum / total;
  }
  return out;
}

function analyse(cues, voice, duration) {
  const n = voice.length;
  const filmLen = duration || n * STEP;
  const issues = [];
  if (cues.length < 20) issues.push('très peu de lignes (' + cues.length + ')');
  const last = cues.length ? cues[cues.length - 1].e : 0;

  const prefix = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) prefix[i + 1] = prefix[i] + voice[i];

  const shifts = Math.round(MAX_SHIFT / STEP);
  let best = null;
  for (const ratio of RATIOS) {
    const sc = scores(prefix, n, cues, ratio);
    let bi = 0;
    for (let i = 1; i < sc.length; i++) if (sc[i] > sc[bi]) bi = i;
    let mean = 0; for (const v of sc) mean += v; mean /= sc.length;
    let sd = 0; for (const v of sc) sd += (v - mean) * (v - mean); sd = Math.sqrt(sd / sc.length) || 1e-9;
    const z = (sc[bi] - mean) / sd;
    // Prominence: best score against the best one at least 5 s away from it.
    let second = -Infinity;
    for (let i = 0; i < sc.length; i++) if (Math.abs(i - bi) * STEP >= 5 && sc[i] > second) second = sc[i];
    const cand = { ratio, offset: (bi - shifts) * STEP, score: sc[bi], zero: sc[shifts], z, prom: (sc[bi] - mean) / ((second - mean) || 1e-9) };
    if (!best || cand.score > best.score + 0.01 || (Math.abs(cand.score - best.score) <= 0.01 && cand.ratio === 1)) best = cand;
    if (ratio === 1) best.at1 = cand;
  }
  // Keep plain timing unless another ratio is clearly better.
  const plain = best.at1 || best;
  if (best !== plain && best.score - plain.score < 0.03) best = plain;

  // Tuned on a real film: right subtitle z ≈ 8, prominence ≈ 2; random timings z ≈ 3, prominence ≈ 1.2.
  const confident = best.z >= 4 && best.prom >= 1.35;
  const fixed = { offset: Math.round(best.offset * 10) / 10, ratio: best.ratio };
  const endAfter = last * fixed.ratio + fixed.offset;
  if (endAfter > filmLen + 60) issues.push('finit ' + Math.round((endAfter - filmLen) / 60) + ' min après le film');
  if (endAfter < filmLen * 0.6) issues.push('s’arrête à ' + Math.round(endAfter / filmLen * 100) + ' % du film');
  // Drift: first and second half should need the same shift.
  if (confident && cues.length >= 40) {
    const local = (part) => {
      const sc = scores(prefix, n, part.map((c) => ({ s: c.s * fixed.ratio + fixed.offset, e: c.e * fixed.ratio + fixed.offset })), 1);
      let bi = shifts;
      for (let i = shifts - 150; i <= shifts + 150; i++) if (sc[i] > sc[bi]) bi = i;
      return (bi - shifts) * STEP;
    };
    const h = cues.length >> 1;
    const d = Math.abs(local(cues.slice(0, h)) - local(cues.slice(h)));
    if (d > 1.5) issues.push('décalage qui varie de ' + d.toFixed(1).replace('.', ',') + ' s en cours de film');
  }
  let status, text;
  if (!confident) {
    status = 'nomatch';
    text = 'synchro incertaine : sans doute pas la même version';
  } else if (Math.abs(fixed.offset) < 0.8 && fixed.ratio === 1) {
    status = 'ok'; text = 'synchro OK';
    fixed.offset = 0;
  } else {
    status = 'fixed';
    const parts = [];
    if (fixed.ratio !== 1) parts.push('vitesse ' + (fixed.ratio > 1 ? '+' : '') + ((fixed.ratio - 1) * 100).toFixed(1).replace('.', ',') + ' %');
    if (Math.abs(fixed.offset) >= 0.8) parts.push('décalage ' + (fixed.offset > 0 ? '+' : '') + fixed.offset.toFixed(1).replace('.', ',') + ' s');
    text = 'corrigé : ' + parts.join(', ');
  }
  if (issues.length && status !== 'nomatch') { status = status === 'ok' ? 'warn' : status; text += ' · ' + issues.join(', '); }
  else if (issues.length) text += ' · ' + issues.join(', ');
  return { status, text, offset: confident ? fixed.offset : 0, ratio: confident ? fixed.ratio : 1, z: Math.round(best.z * 10) / 10, score: Math.round(best.score * 100) / 100,
    prom: Math.round(best.prom * 100) / 100, raw: { offset: Math.round(best.offset * 10) / 10, ratio: best.ratio } };
}

// ---------- results cache (per subtitle) ----------
const results = new Map();
async function check(key, target, subId, cues, duration, audioIndex, channels) {
  const id = key + '|' + subId;
  if (results.has(id)) return results.get(id);
  const voice = await voiceMap(key, target, audioIndex, channels);
  const r = analyse(cues, voice, duration);
  results.set(id, r);
  return r;
}
function cached(key, subId) { return results.get(key + '|' + subId) || null; }

// ---------- periodic re-check on a window of the film ----------
// Lines shown between `from` and `to` (film time, with the current correction
// applied) are slid ±15 s over the voice map. Returns the extra shift they need,
// only when the answer is clear. Catches drift: a scene cut or added in this version.
const WIN_SHIFT = 15;
function analyseWindow(cues, voice, base, from, to) {
  const n = voice.length;
  const ratio = base.ratio || 1, off = base.offset || 0;
  const part = [];
  for (const c of cues) {
    const s = c.s * ratio + off, e = c.e * ratio + off;
    if (s >= from && e <= to) part.push({ s, e });
  }
  if (part.length < 25) return { status: 'skip', reason: 'too few lines (' + part.length + ')', lines: part.length };
  const prefix = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) prefix[i + 1] = prefix[i] + voice[i];
  const shifts = Math.round(WIN_SHIFT / STEP);
  const iv = part.map((c) => [Math.round(c.s / STEP), Math.max(Math.round(c.s / STEP) + 1, Math.round(c.e / STEP))]);
  let total = 0; for (const [a, b] of iv) total += b - a;
  const sc = new Float64Array(2 * shifts + 1);
  for (let k = -shifts; k <= shifts; k++) {
    let sum = 0;
    for (const [a0, b0] of iv) { const a = Math.max(0, a0 + k), b = Math.min(n, b0 + k); if (b > a) sum += prefix[b] - prefix[a]; }
    sc[k + shifts] = sum / total;
  }
  let bi = 0; for (let i = 1; i < sc.length; i++) if (sc[i] > sc[bi]) bi = i;
  let mean = 0; for (const v of sc) mean += v; mean /= sc.length;
  let sd = 0; for (const v of sc) sd += (v - mean) * (v - mean); sd = Math.sqrt(sd / sc.length) || 1e-9;
  let second = -Infinity;
  for (let i = 0; i < sc.length; i++) if (Math.abs(i - bi) * STEP >= 3 && sc[i] > second) second = sc[i];
  const z = (sc[bi] - mean) / sd, prom = (sc[bi] - mean) / ((second - mean) || 1e-9);
  const delta = Math.round((bi - shifts) * STEP * 10) / 10;
  // A window gives a weaker signal than the whole film: ask for a clear peak.
  const clear = z >= 3.3 && prom >= 1.4;
  return { status: clear ? 'ok' : 'unclear', delta: clear ? delta : 0, raw: delta, z: Math.round(z * 10) / 10, prom: Math.round(prom * 100) / 100, lines: part.length };
}
// Shift only when the whole window and its last 5 minutes agree, and by 1 s or more
// (smaller differences are normal jitter between lines and speech).
function recheck(cues, voice, base, from, to) {
  const all = analyseWindow(cues, voice, base, from, to);
  if (all.status !== 'ok' || Math.abs(all.delta) < 1) return Object.assign(all, { shift: 0 });
  const last = analyseWindow(cues, voice, base, Math.max(from, to - 300), to);
  const agree = last.status !== 'skip' && Math.abs(last.raw - all.delta) <= 0.8;
  return Object.assign(all, { shift: agree ? all.delta : 0, confirm: last.raw });
}
async function checkWindow(key, target, cues, base, from, to, audioIndex, channels) {
  const voice = await voiceMap(key, target, audioIndex, channels);
  return recheck(cues, voice, base, from, to);
}

module.exports = { setFfmpeg, voiceMap, check, cached, analyse, analyseWindow, recheck, checkWindow };
