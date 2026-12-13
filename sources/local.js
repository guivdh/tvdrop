// Source "local": video files in a folder on the Mac (and its subfolders).
// Options: { "folder": "~/Movies" }
// Read-only: never writes, moves or deletes anything in the folder.
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFile } = require('child_process');

const VIDEO_EXT = new Set(['.mp4', '.m4v', '.mkv', '.mov', '.ts', '.m2ts', '.webm', '.avi']);
const THUMB_DIR = path.join(os.homedir(), 'Library', 'Caches', 'tvdrop-thumbs');

// "The.Big.Movie.2019.1080p.BluRay.x264-GRP" -> { title: "The Big Movie", year: 2019 }
const JUNK = /\b(2160p|1080p|720p|480p|4k|uhd|hdr10?\+?|hdr|dv|dolby ?vision|bluray|blu-ray|brrip|bdrip|web-?dl|webrip|web|hdtv|dvdrip|remux|x264|x265|h\.?264|h\.?265|hevc|avc|10bit|aac|ac3|eac3|dts(-hd)?|truehd|atmos|ddp?5\.1|5\.1|7\.1|multi|vff|vfq|vf|vostfr|french|truefrench|proper|repack|extended|unrated|imax)\b.*$/i;
function cleanTitle(raw) {
  let t = raw.replace(/[._]+/g, ' ').replace(/\s+/g, ' ').trim();
  let year = null;
  const y = /^(.*?)[\s(\[]+((?:19|20)\d{2})(?:[\s)\]].*)?$/.exec(t);
  if (y && y[1].length > 1) { t = y[1]; year = Number(y[2]); }
  t = t.replace(JUNK, '').replace(/[\s\-\[(]+$/, '').trim();
  return { title: t || raw, year };
}

// Thumbnails come from macOS Quick Look and are cached in ~/Library/Caches/tvdrop-thumbs.
let running = 0;
const queue = [];
function pump() {
  while (running < 2 && queue.length) {
    const job = queue.shift();
    running++;
    job(() => { running--; pump(); });
  }
}
function makeThumb(abs) {
  return new Promise((resolve) => {
    const st = fs.statSync(abs);
    const key = crypto.createHash('sha1').update(abs + '|' + st.size + '|' + st.mtimeMs).digest('hex');
    const jpg = path.join(THUMB_DIR, key + '.jpg');
    if (fs.existsSync(jpg)) return resolve(jpg);
    queue.push((done) => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tvdrop-'));
      const finish = (ok) => { fs.rmSync(tmp, { recursive: true, force: true }); done(); resolve(ok ? jpg : null); };
      execFile('qlmanage', ['-t', '-s', '720', '-o', tmp, abs], { timeout: 30000 }, () => {
        const png = path.join(tmp, path.basename(abs) + '.png');
        if (!fs.existsSync(png)) return finish(false);
        fs.mkdirSync(THUMB_DIR, { recursive: true });
        execFile('sips', ['-s', 'format', 'jpeg', '-s', 'formatOptions', '80', png, '--out', jpg], { timeout: 30000 },
          () => finish(fs.existsSync(jpg)));
      });
    });
    pump();
  });
}

exports.create = function (options) {
  const root = path.resolve(options.folder || path.join(os.homedir(), 'Movies'));
  if (!fs.existsSync(root)) throw new Error(`folder not found: ${root}`);

  function walk(dir, rel, out) {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
    for (const e of entries) {
      if (e.name.startsWith('.')) continue;
      const abs = path.join(dir, e.name);
      const r = rel ? rel + '/' + e.name : e.name;
      if (e.isDirectory()) walk(abs, r, out);
      else if (VIDEO_EXT.has(path.extname(e.name).toLowerCase())) {
        const st = fs.statSync(abs);
        const { title, year } = cleanTitle(path.parse(e.name).name);
        out.push({ id: r, title, year, size: st.size, added: st.mtimeMs, ext: path.extname(e.name).slice(1), abs });
      }
    }
    return out;
  }

  return {
    async list() { return walk(root, '', []); },
    async resolve(item) { return { file: item.abs }; },
    async thumb(item) {
      const jpg = await makeThumb(item.abs);
      return jpg ? { file: jpg } : null;
    },
  };
};
