// TV Drop - TV side.
// Finds the PC running pc-server.js, shows its films as rows of cards and plays them.
// Written for the webOS 5 browser engine (Chromium 68): no optional chaining,
// nothing newer than ES2017.
'use strict';

var PORT = (window.TVDROP_CONFIG && window.TVDROP_CONFIG.port) || 8765;
var KEY = {
  LEFT: 37, UP: 38, RIGHT: 39, DOWN: 40, OK: 13, BACK: 461,
  PLAY: 415, PAUSE: 19, STOP: 413, FF: 417, RW: 412, RED: 403, GREEN: 404, YELLOW: 405, BLUE: 406
};
var ICON_PLAY = '<svg width="84" height="84" viewBox="0 0 24 24"><path fill="#fff" d="M8 5v14l11-7z"/></svg>';
var ICON_PAUSE = '<svg width="84" height="84" viewBox="0 0 24 24"><path fill="#fff" d="M6 5h4v14H6zM14 5h4v14h-4z"/></svg>';

var serverBase = null;
var films = [];
var sourceList = [];   // [{ id, name, count, error? }]
var rows = [];            // [{ title, items: [film] }]
var rowIdx = 0;
var colIdx = [];          // remembered column per row
var current = null;
var osdTimer = null, centerTimer = null, saveTimer = null, seekTimer = null;
var seekTarget = null;
var backdropFlip = 0, backdropUrl = null, backdropTimer = null;
var pendingTimer = null, pendingTries = 0;

var $ = function (id) { return document.getElementById(id); };
var video = $('video');

// ---------- helpers ----------
function fmtSize(b) {
  if (b >= 1e9) return (b / 1e9).toFixed(1).replace('.', ',') + ' Go';
  return Math.round(b / 1e6) + ' Mo';
}
function fmtTime(s) {
  if (!isFinite(s) || s < 0) s = 0;
  s = Math.floor(s);
  var h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  var mm = h ? (m < 10 ? '0' + m : m) : m;
  return (h ? h + ':' : '') + mm + ':' + (sec < 10 ? '0' + sec : sec);
}
function fmtDuration(s) {
  var h = Math.floor(s / 3600), m = Math.round((s % 3600) / 60);
  return h ? h + ' h ' + (m < 10 ? '0' : '') + m : m + ' min';
}
function sourceName(id) {
  for (var i = 0; i < sourceList.length; i++) if (sourceList[i].id === id) return sourceList[i].name;
  return id;
}
function fmtAgo(ms) {
  var d = Math.floor((Date.now() - ms) / 86400000);
  if (d < 1) return 'aujourd’hui';
  if (d === 1) return 'hier';
  if (d < 30) return 'il y a ' + d + ' jours';
  if (d < 365) return 'il y a ' + Math.floor(d / 30) + ' mois';
  return 'il y a ' + Math.floor(d / 365) + ' an' + (d >= 730 ? 's' : '');
}
function esc(s) {
  return String(s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; });
}
function hue(str) {
  var h = 0;
  for (var i = 0; i < str.length; i++) h = (h * 31 + str.charCodeAt(i)) % 360;
  return h;
}
function thumbUrl(f) { return serverBase + '/thumb/' + encodeURIComponent(f.key); }
function fileExt(f) { return (f.ext || '').toUpperCase(); }
function fetchJson(url, timeoutMs) {
  var ctrl = new AbortController();
  var t = setTimeout(function () { ctrl.abort(); }, timeoutMs || 3000);
  return fetch(url, { signal: ctrl.signal, cache: 'no-store' })
    .then(function (r) { clearTimeout(t); if (!r.ok) throw new Error(r.status); return r.json(); });
}

// ---------- resume positions ----------
function getResume(path) {
  var raw = localStorage.getItem('tvdrop.pos.' + path);
  if (!raw) return null;
  try {
    var o = JSON.parse(raw);
    if (typeof o === 'number') return { pos: o, dur: 0, at: 0 };   // older format
    return o;
  } catch (e) { return null; }
}
function setResume(path, pos, dur) {
  localStorage.setItem('tvdrop.pos.' + path, JSON.stringify({ pos: Math.floor(pos), dur: Math.floor(dur || 0), at: Date.now() }));
}
function clearResume(path) { localStorage.removeItem('tvdrop.pos.' + path); }

// ---------- finding the PC ----------
function luna(uri, params) {
  return new Promise(function (resolve) {
    try {
      var b = new PalmServiceBridge();
      b.onservicecallback = function (raw) { try { resolve(JSON.parse(raw)); } catch (e) { resolve({}); } };
      b.call(uri, JSON.stringify(params || {}));
    } catch (e) { resolve({}); }
  });
}
function tvIp() {
  return luna('luna://com.palm.connectionmanager/getStatus', {}).then(function (r) {
    var w = r.wired || {}, wifi = r.wifi || {};
    return w.ipAddress || wifi.ipAddress || null;
  });
}
function ping(host) {
  return fetchJson('http://' + host + ':' + PORT + '/api/ping', 1500).then(function () { return host; });
}
function firstOk(promises) {
  return new Promise(function (resolve) {
    var left = promises.length;
    if (!left) resolve(null);
    promises.forEach(function (p) {
      p.then(resolve, function () { if (--left === 0) resolve(null); });
    });
  });
}
function scanPrefix(prefix) {
  var hosts = [];
  for (var i = 1; i < 255; i++) hosts.push(prefix + '.' + i);
  function next(start) {
    if (start >= hosts.length) return Promise.resolve(null);
    return firstOk(hosts.slice(start, start + 64).map(ping)).then(function (h) { return h || next(start + 64); });
  }
  return next(0);
}
function findServer() {
  var candidates = [];
  var saved = localStorage.getItem('tvdrop.server');
  if (saved) candidates.push(saved);
  var cfg = window.TVDROP_CONFIG && window.TVDROP_CONFIG.host;
  if (cfg && candidates.indexOf(cfg) < 0) candidates.push(cfg);
  return firstOk(candidates.map(ping)).then(function (h) {
    if (h) return h;
    setStatus('', 'Recherche du PC sur le réseau…');
    return tvIp().then(function (ip) {
      var prefixes = [];
      [ip].concat(candidates).forEach(function (a) {
        if (!a) return;
        var p = a.split('.').slice(0, 3).join('.');
        if (prefixes.indexOf(p) < 0) prefixes.push(p);
      });
      var chain = Promise.resolve(null);
      prefixes.forEach(function (p) { chain = chain.then(function (f) { return f || scanPrefix(p); }); });
      return chain;
    });
  });
}
function setStatus(cls, text) {
  $('status').className = cls;
  $('status-text').textContent = text;
}

// ---------- home: rows of cards ----------
function buildRows() {
  rows = [];
  var resume = films.filter(function (f) { var r = getResume(f.key); return r && r.pos > 0; })
    .sort(function (a, b) { return getResume(b.key).at - getResume(a.key).at; });
  if (resume.length) rows.push({ title: 'Reprendre', items: resume });
  var weekAgo = Date.now() - 7 * 86400000;
  var fresh = films.filter(function (f) { return f.added && f.added > weekAgo; });
  if (fresh.length && fresh.length < films.length) rows.push({ title: 'Ajoutés récemment', items: fresh });
  // One row per source, in the order of the Mac's config file.
  sourceList.forEach(function (src) {
    var items = films.filter(function (f) { return f.source === src.id; })
      .sort(function (a, b) { return a.title.localeCompare(b.title, 'fr'); });
    if (items.length) rows.push({ title: src.name, items: items });
  });
  if (rowIdx >= rows.length) rowIdx = 0;
  colIdx = rows.map(function (r, i) { return Math.min(colIdx[i] || 0, r.items.length - 1); });
}
function cardHtml(f) {
  var r = getResume(f.key);
  var pct = r && r.dur ? Math.min(100, r.pos / r.dur * 100) : 0;
  var ext = fileExt(f);
  var h = hue(f.title);
  return '<div class="card" style="background:linear-gradient(135deg,hsl(' + h + ',45%,26%),hsl(' + ((h + 50) % 360) + ',50%,12%))">' +
    '<div class="ph">' + esc(f.title.charAt(0).toUpperCase()) + '</div>' +
    '<img data-src="' + esc(thumbUrl(f)) + '" alt="">' +
    (ext && ext !== 'MP4' ? '<div class="badge">' + esc(ext) + '</div>' : '') +
    '<div class="label">' + esc(f.title) + '</div>' +
    (pct ? '<div class="bar" style="width:' + pct + '%"></div>' : '') +
    '</div>';
}
function renderRows() {
  var html = rows.map(function (r) {
    return '<div class="row"><div class="row-title">' + esc(r.title) + '</div><div class="track">' +
      r.items.map(cardHtml).join('') + '</div></div>';
  }).join('');
  $('rows-inner').innerHTML = html;
  // Load thumbnails; keep the letter placeholder if there is none (e.g. MKV).
  var imgs = $('rows-inner').querySelectorAll('img');
  for (var i = 0; i < imgs.length; i++) {
    (function (img) {
      img.onload = function () { img.className = 'loaded'; };
      img.onerror = function () { img.parentNode.removeChild(img); };
      img.src = img.getAttribute('data-src');
    })(imgs[i]);
  }
  updateFocus();
}
function focused() {
  var r = rows[rowIdx];
  return r ? r.items[colIdx[rowIdx]] : null;
}
function updateFocus() {
  var rowEls = $('rows-inner').children;
  for (var i = 0; i < rowEls.length; i++) {
    rowEls[i].className = 'row' + (i === rowIdx ? ' active' : '');
    var cards = rowEls[i].querySelector('.track').children;
    for (var j = 0; j < cards.length; j++) {
      cards[j].className = 'card' + (i === rowIdx && j === colIdx[i] ? ' focus' : '');
    }
    // Keep the focused card near the left edge of its row.
    var shift = Math.max(0, colIdx[i] - 1) * (384 + 28);
    rowEls[i].querySelector('.track').style.transform = 'translateX(' + (-shift) + 'px)';
  }
  $('rows-inner').style.transform = 'translateY(' + (-Math.max(0, rowIdx - 0) * 300) + 'px)';
  renderHero();
}
function renderHero() {
  var f = focused();
  if (!f) return;
  var r = getResume(f.key);
  $('hero-kicker').textContent = rows[rowIdx].title;
  $('hero-title').textContent = f.title;
  var meta = [];
  if (f.year) meta.push('<b>' + f.year + '</b>');
  if (f.rating) meta.push('<b class="star">★ ' + String(f.rating).replace('.', ',') + '</b>');
  if (f.duration) meta.push(fmtDuration(f.duration));
  if (f.genres && f.genres.length) meta.push(esc(f.genres.slice(0, 3).join(', ')));
  if (fileExt(f)) meta.push(esc(fileExt(f)));
  if (f.size) meta.push(fmtSize(f.size));
  if (f.added) meta.push('ajouté ' + fmtAgo(f.added));
  meta.push(esc(sourceName(f.source)));
  $('hero-meta').innerHTML = meta.join('<span class="sep">·</span>');
  $('hero-overview').textContent = f.overview || '';
  var prog = $('hero-progress');
  if (r && r.pos > 0) {
    prog.style.display = 'block';
    prog.firstChild.style.width = (r.dur ? Math.min(100, r.pos / r.dur * 100) : 5) + '%';
    $('hero-actions').innerHTML =
      '<span class="act"><span class="key">OK</span>Reprendre à ' + fmtTime(r.pos) + '</span>' +
      '<span class="act"><span class="key yellow">●</span>Depuis le début</span>' +
      '<span class="act"><span class="key red">●</span>Actualiser</span>';
  } else {
    prog.style.display = 'none';
    $('hero-actions').innerHTML =
      '<span class="act"><span class="key">OK</span>Lire</span>' +
      '<span class="act"><span class="key red">●</span>Actualiser</span>';
  }
  setBackdrop(thumbUrl(f));
}
function setBackdrop(url) {
  // Wait for focus to settle before swapping the big blurred image.
  clearTimeout(backdropTimer);
  backdropTimer = setTimeout(function () {
    if (url === backdropUrl) return;
    backdropUrl = url;
    var img = new Image();
    img.onload = function () {
      if (url !== backdropUrl) return;
      var next = $('bd' + (backdropFlip ^ 1)), prev = $('bd' + backdropFlip);
      next.style.backgroundImage = 'url("' + url + '")';
      next.className = 'backdrop on';
      prev.className = 'backdrop';
      backdropFlip ^= 1;
    };
    img.onerror = function () {
      if (url !== backdropUrl) return;
      $('bd0').className = 'backdrop';
      $('bd1').className = 'backdrop';
    };
    img.src = url;
  }, 250);
}
function showEmpty(text) {
  $('rows').style.display = 'none';
  $('hero').style.display = 'none';
  $('empty').style.display = 'block';
  $('empty').textContent = text;
}
function loadList(refresh) {
  return fetchJson(serverBase + '/api/list' + (refresh ? '?refresh=1' : ''), 20000).then(function (j) {
    films = j.files || [];
    sourceList = j.sources || [];
    var broken = sourceList.filter(function (s) { return s.error; }).map(function (s) { return s.name; });
    setStatus(broken.length ? 'err' : 'ok', serverBase.replace('http://', '').replace(':' + PORT, '') + ' · ' + films.length + ' vidéo' + (films.length > 1 ? 's' : '') +
      (broken.length ? ' · erreur : ' + broken.join(', ') : ''));
    if (!films.length) return showEmpty('Aucune vidéo dans les sources du Mac' + (broken.length ? ' (erreur : ' + broken.join(', ') + ')' : '') + '. Appuie sur Rouge pour actualiser.');
    $('empty').style.display = 'none';
    $('rows').style.display = 'block';
    $('hero').style.display = 'block';
    // Keep the focus on the same film when the list is refreshed.
    var keep = focused();
    buildRows();
    if (keep) rows.forEach(function (r, i) { r.items.forEach(function (f, j) { if (f.key === keep.key && i === rowIdx) colIdx[i] = j; }); });
    if (!current) renderRows();
    // The Mac is still fetching posters and summaries: ask again shortly.
    clearTimeout(pendingTimer);
    if (j.pending > 0 && pendingTries++ < 20) pendingTimer = setTimeout(function () { loadList(false); }, 4000);
    else pendingTries = 0;
  }).catch(function () {
    setStatus('err', 'PC injoignable');
    showEmpty('Impossible de joindre le PC. Vérifie que pc-server.js tourne, puis appuie sur Rouge.');
  });
}
// LG removes sideloaded apps when the developer mode session runs out: warn ahead.
function checkDevmode() {
  fetchJson(serverBase + '/api/devmode', 5000).then(function (d) {
    var el = $('devmode');
    if (!d.enabled || d.hoursLeft == null || d.hoursLeft > 14 * 24) { el.style.display = 'none'; return; }
    var days = Math.floor(d.hoursLeft / 24);
    el.className = d.hoursLeft < 3 * 24 ? 'urgent' : '';
    el.innerHTML = '⚠ Mode développeur LG : ' + (days >= 1 ? 'plus que ' + days + ' jour' + (days > 1 ? 's' : '') : 'moins d’un jour') +
      '. Prolonge-le : app <b>Developer Mode</b> › Extend, ou <b>npm run devmode-extend</b> sur le Mac.';
    el.style.display = 'block';
  }).catch(function () { /* older Mac server */ });
}
setInterval(function () { if (serverBase) checkDevmode(); }, 3 * 3600 * 1000);

function connect() {
  setStatus('', 'Recherche du PC…');
  return findServer().then(function (host) {
    if (!host) {
      setStatus('err', 'PC introuvable');
      return showEmpty('Lance pc-server.js sur le PC, puis appuie sur le bouton Rouge.');
    }
    localStorage.setItem('tvdrop.server', host);
    serverBase = 'http://' + host + ':' + PORT;
    checkDevmode();
    return loadList();
  });
}
function tickClock() {
  var d = new Date();
  $('clock').textContent = d.getHours() + ':' + (d.getMinutes() < 10 ? '0' : '') + d.getMinutes();
}

// ---------- player ----------
// Playback has two modes:
//   - direct: the TV reads the file as is (seeking with currentTime);
//   - remux: the Mac's ffmpeg sends the video with another audio track, from
//     time `offset` (seeking reloads the stream). Used when the TV cannot switch
//     audio tracks itself, or cannot decode the chosen track (DTS, TrueHD...).
var trackInfo = null;     // { duration, audio: [...], subs: [...] } from /api/tracks
var audioSel = 0;         // index of the chosen audio track
var subSel = null;        // id of the chosen subtitle, or null
var cues = [];            // [{ s, e, t }] of the chosen subtitle
var cueHtml = '';
var remuxMode = false, remuxConvert = false, offset = 0;
var videoMode = 'copy';     // 'h264' when the Mac converts the video
var triedConvert = false;  // automatic conversion already tried after a playback error
var panel = null;         // { items: [...], idx } while the tracks panel is open

function pos() { return offset + (video.currentTime || 0); }
function dur() {
  if (remuxMode && trackInfo && trackInfo.duration) return trackInfo.duration;
  if (isFinite(video.duration) && video.duration > 0) return video.duration;
  return trackInfo && trackInfo.duration ? trackInfo.duration : NaN;
}
function mediaUrl(t) {
  var u = serverBase + '/media/' + encodeURIComponent(current.key);
  if (!remuxMode) return u;
  return u + '?audio=' + audioSel + '&t=' + Math.floor(t) + (remuxConvert ? '&convert=1' : '') + (videoMode === 'h264' ? '&v=h264' : '');
}
// Start (or restart) the stream at time t.
function loadAt(t) {
  $('perror').style.display = 'none';
  $('spinner').style.display = 'block';
  var wasPaused = video.src && video.paused && !video.ended;
  offset = remuxMode ? Math.max(0, Math.floor(t)) : 0;
  video.src = mediaUrl(t);
  video.onloadedmetadata = function () {
    if (!remuxMode && t > 0 && t < video.duration - 10) video.currentTime = t;
    applyNativeAudio();
    updateOsd();
  };
  if (!wasPaused) video.play().catch(function () { /* the error event explains it */ });
}

function showOsd() {
  $('osd-top').className = 'osd';
  $('osd-bottom').className = 'osd';
  $('subs').className = 'up';
  applySubStyle();
  clearTimeout(osdTimer);
  osdTimer = setTimeout(function () {
    if (!video.paused && seekTarget === null && !panel) {
      $('osd-top').className = 'osd hidden';
      $('osd-bottom').className = 'osd hidden';
      $('subs').className = '';
      applySubStyle();
    }
  }, 3500);
}
function flashCenter(icon, stay) {
  $('center').innerHTML = icon;
  $('center').className = 'on';
  clearTimeout(centerTimer);
  if (!stay) centerTimer = setTimeout(function () { $('center').className = ''; }, 700);
}
function updateOsd() {
  var d = dur(), c = seekTarget !== null ? seekTarget : pos();
  var pct = isFinite(d) && d > 0 ? Math.min(100, c / d * 100) : 0;
  $('track').querySelector('.fill').style.width = pct + '%';
  $('track').querySelector('.knob').style.left = pct + '%';
  var target = $('track').querySelector('.target');
  if (seekTarget !== null) {
    target.style.display = 'block';
    target.style.left = pct + '%';
    target.textContent = fmtTime(seekTarget);
  } else target.style.display = 'none';
  if (video.buffered.length && isFinite(d) && d > 0) {
    $('track').querySelector('.buf').style.width = Math.min(100, (offset + video.buffered.end(video.buffered.length - 1)) / d * 100) + '%';
  }
  $('p-now').textContent = fmtTime(c);
  $('p-left').textContent = isFinite(d) ? '−' + fmtTime(d - c) + ' · fin à ' + endsAt(d - c) : '';
  renderSubs();
}
function endsAt(left) {
  var t = new Date(Date.now() + left * 1000);
  return t.getHours() + ':' + (t.getMinutes() < 10 ? '0' : '') + t.getMinutes();
}
function savePosition() {
  if (!current) return;
  var d = dur(), c = pos();
  if (isFinite(d) && d - c < 120) clearResume(current.key);
  else if (c > 30) setResume(current.key, c, d);
}

// ---------- audio tracks and subtitles ----------
function getTrackPrefs(key) {
  try { return JSON.parse(localStorage.getItem('tvdrop.tracks.' + key)) || {}; } catch (e) { return {}; }
}
function saveTrackPrefs() {
  if (!current || !trackInfo) return;
  var a = trackInfo.audio[audioSel];
  var s = subSel && findSub(subSel);
  localStorage.setItem('tvdrop.tracks.' + current.key, JSON.stringify({ audio: audioSel, sub: subSel }));
  // Remembered across films: the next film starts with the same languages if it has them.
  if (a && a.lang) localStorage.setItem('tvdrop.audiolang', a.lang);
  localStorage.setItem('tvdrop.sublang', s ? (s.lang || '') : 'off');
}
function findSub(id) {
  var list = trackInfo ? trackInfo.subs : [];
  for (var i = 0; i < list.length; i++) if (list[i].id === id) return list[i];
  return null;
}
function sameLang(a, b) {
  if (!a || !b) return false;
  var map = { fre: 'fr', fra: 'fr', eng: 'en', ger: 'de', deu: 'de', spa: 'es', ita: 'it', dut: 'nl', nld: 'nl', por: 'pt', jpn: 'ja', kor: 'ko', chi: 'zh', zho: 'zh', rus: 'ru' };
  a = a.toLowerCase(); b = b.toLowerCase();
  return (map[a] || a) === (map[b] || b);
}
function defaultAudio() {
  var list = trackInfo.audio;
  for (var i = 0; i < list.length; i++) if (list[i].default) return i;
  return 0;
}
function nativeAudioOk() {
  return video.audioTracks && trackInfo && video.audioTracks.length === trackInfo.audio.length && trackInfo.audio.length > 1;
}
function applyNativeAudio() {
  if (remuxMode || !trackInfo || !nativeAudioOk()) return;
  for (var i = 0; i < video.audioTracks.length; i++) video.audioTracks[i].enabled = (i === audioSel);
}
// Called once the Mac answered /api/tracks for the film being played.
function onTracks(info) {
  trackInfo = info;
  var prefs = getTrackPrefs(current.key);
  var a = defaultAudio();
  if (typeof prefs.audio === 'number' && prefs.audio < info.audio.length) a = prefs.audio;
  else {
    var lang = localStorage.getItem('tvdrop.audiolang');
    for (var i = 0; i < info.audio.length; i++) if (sameLang(info.audio[i].lang, lang)) { a = i; break; }
  }
  var s = null;
  if (prefs.sub !== undefined) s = prefs.sub && findSub(prefs.sub) ? prefs.sub : null;
  else {
    var sl = localStorage.getItem('tvdrop.sublang');
    info.subs.forEach(function (x) {
      if (s || !x.supported) return;
      if (sl && sl !== 'off' && sameLang(x.lang, sl) && !x.forced) s = x.id;
    });
    // Forced subtitles (e.g. foreign-language scenes) are shown by default.
    if (!s) info.subs.forEach(function (x) { if (!s && x.supported && x.forced && (x.default || sameLang(x.lang, info.audio[a] && info.audio[a].lang))) s = x.id; });
  }
  // Ask the Mac which way the TV went, to help debugging.
  fetch(serverBase + '/api/ping?caps=' + encodeURIComponent('audioTracks=' + (video.audioTracks ? video.audioTracks.length : 'none') + ',probe=' + info.audio.length)).catch(function () {});
  if (info.playback === 'transcode') videoMode = 'h264';
  if (info.playback && info.playback !== 'direct') {
    toast(info.playback === 'transcode'
      ? 'Vidéo ' + String(info.video && info.video.codec || '').toUpperCase() + ' : conversion en H.264 par le Mac'
      : 'Format ' + (current.ext || '').toUpperCase() + ' : le Mac le réemballe pour la télé');
    if (!info.audio.length && !remuxMode) { remuxMode = true; loadAt(pos()); }
  }
  setAudio(a, true);
  setSub(s, true);
  if (panel && panel.mode === 'main') openPanel(true);
}
// The Mac must rewrap the stream when the container, the video codec or the
// chosen audio track is something the TV cannot handle by itself.
function baseRemux() { return Boolean(trackInfo && trackInfo.playback && trackInfo.playback !== 'direct') || videoMode === 'h264'; }
function setAudio(n, quiet) {
  if (!trackInfo || !trackInfo.audio[n]) return;
  var t = trackInfo.audio[n];
  var needRemux = baseRemux() || t.needsConvert || (n !== defaultAudio() && !nativeAudioOk());
  var wasRemux = remuxMode, wasConvert = remuxConvert, wasSel = audioSel;
  audioSel = n;
  if (needRemux) {
    remuxMode = true;
    remuxConvert = Boolean(t.needsConvert);
    if (!wasRemux || wasSel !== n || wasConvert !== remuxConvert) loadAt(pos());
  } else if (wasRemux) {
    var p = pos();
    remuxMode = false; remuxConvert = false;
    loadAt(p);
  } else applyNativeAudio();
  if (!quiet) { saveTrackPrefs(); toast('Audio : ' + t.label); }
}
function setSub(id, quiet) {
  subSel = id;
  cues = []; cueHtml = ''; renderSubs();
  if (!quiet) saveTrackPrefs();
  if (!id) { if (!quiet) toast('Sous-titres désactivés'); return; }
  var s = findSub(id);
  var key = current.key;
  if (!quiet) toast('Sous-titres : ' + (s ? s.label : ''));
  fetchJson(serverBase + '/sub/' + encodeURIComponent(key) + '?id=' + encodeURIComponent(id), 120000).then(function (j) {
    if (!current || current.key !== key || subSel !== id) return;
    rawCues = j.cues || [];
    rebuildCues();
    if (j.sync) applySync(id, j.sync, quiet);
    else checkSync(key, id, quiet);
  }).catch(function () {
    if (subSel === id) toast('Impossible de charger ces sous-titres');
  });
}
// ---------- subtitle check (the Mac compares the lines with the film's dialogue) ----------
var rawCues = [];
var syncInfo = {};    // sub id -> { status, text, offset, ratio }
function checkSync(key, id, quiet) {
  if (!quiet) setTimeout(function () { if (subSel === id && !syncInfo[id]) toast('Vérification de la synchro…'); }, 2300);
  fetchJson(serverBase + '/api/subsync/' + encodeURIComponent(key) + '?id=' + encodeURIComponent(id), 240000).then(function (r) {
    if (!current || current.key !== key) return;
    applySync(id, r, false);
  }).catch(function () { /* the subtitle still shows, unchecked */ });
}
function applySync(id, r, quiet) {
  syncInfo[id] = r;
  if (subSel !== id) return;
  rebuildCues();
  if (!quiet || r.status !== 'ok') toast((r.status === 'ok' ? '✓ ' : r.status === 'fixed' ? '⟳ ' : '⚠ ') + r.text.charAt(0).toUpperCase() + r.text.slice(1));
  if (panel && panel.mode === 'main') openPanel(true);
}
// ---------- automatic re-sync every 10 minutes of playback ----------
// The Mac re-checks the lines of the last 10 minutes against the dialogue and
// answers with an extra shift when the timing has drifted (a cut or added scene).
var RESYNC_EVERY = 600;
var resyncWatched = 0, resyncLast = null, resyncBusy = false;
function resyncOn() { return localStorage.getItem('tvdrop.resync') !== 'off'; }
setInterval(function () {
  if (!current || video.paused || seekTarget !== null) { resyncLast = null; return; }
  var p = pos();
  // Count real playback time. A jump (seek) restarts the count; a stall
  // (buffering, position unchanged) does not.
  if (resyncLast !== null) {
    var d = p - resyncLast;
    if (d > 0 && d < 5) resyncWatched += d;
    else if (Math.abs(d) >= 5) resyncWatched = 0;
  }
  resyncLast = p;
  if (resyncWatched < RESYNC_EVERY) return;
  resyncWatched = 0;
  if (resyncOn()) runResync(false);
}, 1000);
// Ask the Mac to re-check the last 10 minutes (or what has been watched so far).
function runResync(manual) {
  var r = syncInfo[subSel];
  if (!subSel) { if (manual) toast('Active d’abord des sous-titres'); return; }
  if (resyncBusy) return;
  if (!r || r.status === 'unknown') { if (manual) toast('Vérification de la synchro en cours…'); return; }
  if (r.status === 'nomatch' && !manual) return;
  var p = pos();
  var from = Math.max(0, Math.floor(p - RESYNC_EVERY));
  if (p - from < 120) { if (manual) toast('Regarde au moins 2 minutes avant de resynchroniser'); return; }
  resyncBusy = true;
  if (manual) toast('Resynchronisation…');
  var key = current.key, id = subSel;
  var url = serverBase + '/api/subsync/' + encodeURIComponent(key) + '?id=' + encodeURIComponent(id) +
    '&from=' + from + '&to=' + Math.floor(p) +
    '&ratio=' + (r.ratio || 1) + '&offset=' + ((r.offset || 0) + manualOffset() + segShiftAt(r, p - (r.offset || 0)));
  fetchJson(url, 60000).then(function (w) {
    resyncBusy = false;
    if (!current || current.key !== key || subSel !== id) return;
    if (!w.shift) { if (manual) toast(w.status === 'ok' ? '✓ Synchro OK sur les dernières minutes' : 'Synchro difficile à mesurer ici (peu de dialogues ?)'); return; }
    // From the window's start on: add a part to the timing map (earlier lines keep theirs).
    var at = Math.max(0, p - RESYNC_EVERY);
    var segs = (r.segments || [{ at: 0, shift: 0 }]).filter(function (sg) { return sg.at < at; });
    if (!segs.length) segs = [{ at: 0, shift: 0 }];
    segs.push({ at: at, shift: Math.round((segShiftAt(r, at) + w.shift) * 10) / 10 });
    r.segments = segs;
    r.resyncs = (r.resyncs || 0) + 1;
    rebuildCues();
    toast('⟳ Sous-titres recalés de ' + fmtOffset(w.shift));
    if (panel && panel.mode === 'main') openPanel(true);
  }).catch(function () { resyncBusy = false; if (manual) toast('Resynchronisation impossible'); });
}

// Final timing = automatic fix from the Mac (speed, shift) + the viewer's own shift.
function manualKey() { return 'tvdrop.suboff.' + (current ? current.key : '') + '|' + subSel; }
function manualOffset() { return subSel ? Number(localStorage.getItem(manualKey())) || 0 : 0; }
// segments: [{ at, shift }] from the Mac's timing map (jumps inside the film).
function segShiftAt(r, t) {
  var segs = r && r.segments, v = 0;
  if (!segs) return 0;
  for (var i = 0; i < segs.length && segs[i].at <= t; i++) v = segs[i].shift;
  return v;
}
function rebuildCues() {
  var r = syncInfo[subSel] || {};
  var ratio = r.ratio || 1, off = (r.offset || 0) + manualOffset();
  var segs = r.segments && r.segments.length;
  cues = ratio === 1 && !off && !segs ? rawCues : rawCues.map(function (c) {
    var s0 = c.s * ratio + (r.offset || 0);
    var d = off + (segs ? segShiftAt(r, s0) : 0);
    return { s: c.s * ratio + d, e: c.e * ratio + d, t: c.t };
  }).sort(function (a, b) { return a.s - b.s; });
  cueHtml = null;
  renderSubs();
}
function fmtOffset(v) { return (v > 0 ? '+' : v < 0 ? '−' : '') + Math.abs(v).toFixed(2).replace(/0$/, '').replace('.', ',') + ' s'; }

// ---------- subtitle style (saved on the TV, for every film) ----------
var STYLE_OPTS = {
  size: { label: 'Taille', values: [['s', 'Petite', 38], ['m', 'Moyenne', 46], ['l', 'Grande', 54], ['xl', 'Très grande', 64]] },
  color: { label: 'Couleur', values: [['white', 'Blanc', '#ffffff'], ['yellow', 'Jaune', '#ffe14d'], ['cyan', 'Cyan', '#7fe7ff'], ['green', 'Vert', '#9dff8a']] },
  bg: { label: 'Fond', values: [['none', 'Aucun', 'transparent'], ['light', 'Léger', 'rgba(0,0,0,.35)'], ['band', 'Bandeau', 'rgba(0,0,0,.6)'], ['solid', 'Opaque', 'rgba(0,0,0,.92)']] },
  edge: { label: 'Contour', values: [['none', 'Aucun', 'none'], ['thin', 'Fin', '1px 1px 0 #000,-1px 1px 0 #000,1px -1px 0 #000,-1px -1px 0 #000'],
    ['thick', 'Épais', '2px 2px 0 #000,-2px 2px 0 #000,2px -2px 0 #000,-2px -2px 0 #000,0 3px 0 #000,0 -3px 0 #000,3px 0 0 #000,-3px 0 0 #000'],
    ['drop', 'Ombre portée', '3px 3px 0 rgba(0,0,0,.9)']] },
  weight: { label: 'Graisse', values: [['400', 'Normale', 400], ['600', 'Demi-grasse', 600], ['800', 'Grasse', 800]] },
  font: { label: 'Police', values: [['sans', 'Sans empattement', '"LG Smart UI","Helvetica Neue",Helvetica,Arial,sans-serif'], ['serif', 'À empattement', 'Georgia,"Times New Roman",serif'], ['mono', 'Machine à écrire', '"Courier New",Courier,monospace']] },
  pos: { label: 'Position', values: [['low', 'Tout en bas', 50], ['mid', 'Bas', 110], ['high', 'Plus haut', 200]] },
};
var STYLE_ORDER = ['size', 'color', 'bg', 'edge', 'weight', 'font', 'pos'];
var STYLE_DEFAULT = { size: 'm', color: 'white', bg: 'band', edge: 'thin', weight: '600', font: 'sans', pos: 'mid' };
function subStyle() {
  var st = {};
  try { st = JSON.parse(localStorage.getItem('tvdrop.substyle')) || {}; } catch (e) { st = {}; }
  STYLE_ORDER.forEach(function (k) { if (!styleValue(k, st[k])) st[k] = STYLE_DEFAULT[k]; });
  return st;
}
function styleValue(k, id) {
  var v = STYLE_OPTS[k].values;
  for (var i = 0; i < v.length; i++) if (v[i][0] === id) return v[i];
  return null;
}
function applySubStyle() {
  var st = subStyle(), el = $('subs-text');
  el.style.fontSize = styleValue('size', st.size)[2] + 'px';
  el.style.color = styleValue('color', st.color)[2];
  el.style.background = styleValue('bg', st.bg)[2];
  el.style.textShadow = styleValue('edge', st.edge)[2];
  el.style.fontWeight = styleValue('weight', st.weight)[2];
  el.style.fontFamily = styleValue('font', st.font)[2];
  subsBottom = styleValue('pos', st.pos)[2];
  $('subs').style.bottom = ($('subs').className === 'up' ? Math.max(subsBottom, 300) : subsBottom) + 'px';
}
var subsBottom = 110;
function stepStyle(k, d) {
  var st = subStyle(), v = STYLE_OPTS[k].values, i = 0;
  for (var j = 0; j < v.length; j++) if (v[j][0] === st[k]) i = j;
  st[k] = v[(i + d + v.length) % v.length][0];
  localStorage.setItem('tvdrop.substyle', JSON.stringify(st));
  applySubStyle();
  cueHtml = null; renderSubs();
}
function toggleResync() {
  localStorage.setItem('tvdrop.resync', resyncOn() ? 'off' : 'on');
  toast(resyncOn() ? 'Resynchro auto activée' : 'Resynchro auto désactivée');
}
function stepOffset(d) {
  if (!subSel) return toast('Active d’abord des sous-titres');
  var v = Math.round((manualOffset() + d * 0.25) * 100) / 100;
  if (v) localStorage.setItem(manualKey(), String(v)); else localStorage.removeItem(manualKey());
  rebuildCues();
}
function subHtml(t) {
  return esc(t).replace(/&lt;(\/?)([ibu])&gt;/gi, '<$1$2>').replace(/\n/g, '<br>');
}
function renderSubs() {
  var html = '';
  if (cues.length) {
    var now = seekTarget !== null ? seekTarget : pos();
    // Binary search for the last cue starting before now, then look back for overlaps.
    var lo = 0, hi = cues.length - 1, last = -1;
    while (lo <= hi) { var mid = (lo + hi) >> 1; if (cues[mid].s <= now) { last = mid; lo = mid + 1; } else hi = mid - 1; }
    var lines = [];
    for (var i = last; i >= 0 && i > last - 8; i--) if (cues[i].e > now) lines.unshift(subHtml(cues[i].t));
    html = lines.join('<br>');
  }
  // While a style setting is focused, show a sample if no line is on screen.
  if (!html && panel && panel.mode === 'main' && panel.items[panel.idx] && (panel.items[panel.idx].kind === 'style' || panel.items[panel.idx].kind === 'offset')) {
    html = 'Exemple de sous-titre<br><i>sur deux lignes</i>';
  }
  if (html !== cueHtml) {
    cueHtml = html;
    $('subs-text').innerHTML = html;
    $('subs-text').style.display = html ? 'inline-block' : 'none';
  }
}
setInterval(function () { if (current && cues.length && !video.paused) renderSubs(); }, 200);

var toastTimer = null;
function toast(text) {
  $('toast').textContent = text;
  $('toast').className = 'on';
  clearTimeout(toastTimer);
  toastTimer = setTimeout(function () { $('toast').className = ''; }, text.length > 40 ? 4500 : 2200);
}

// ---------- tracks panel ----------
function openPanel(keepIdx) {
  var items = [{ head: 'Audio' }];
  if (!trackInfo) items.push({ text: 'Lecture des pistes…', disabled: true });
  else if (!trackInfo.audio.length) items.push({ text: 'Piste par défaut', disabled: true, on: true });
  else trackInfo.audio.forEach(function (a, i) {
    items.push({ kind: 'audio', value: i, text: a.label, note: a.needsConvert ? 'converti par le Mac' : '', on: i === audioSel });
  });
  items.push({ head: 'Sous-titres' });
  items.push({ kind: 'sub', value: null, text: 'Désactivés', on: !subSel });
  if (trackInfo) trackInfo.subs.forEach(function (s) {
    var chk = syncInfo[s.id];
    var note = !s.supported ? 'image, non pris en charge' : chk ? (chk.status === 'ok' ? '✓ ' : chk.status === 'fixed' ? '⟳ ' : '⚠ ') + chk.text : '';
    items.push({ kind: 'sub', value: s.id, text: s.label, note: note, warn: chk && (chk.status === 'nomatch' || chk.status === 'warn'), disabled: !s.supported, on: s.id === subSel });
  });
  if (trackInfo && trackInfo.online) items.push({ kind: 'search', text: 'Chercher en ligne…', note: 'OpenSubtitles · français, anglais' });
  else if (trackInfo) items.push({ text: 'Sous-titres en ligne : ajoute ta clé OpenSubtitles sur le Mac', disabled: true, small: true });
  if (trackInfo && !trackInfo.ffmpeg) items.push({ text: 'Installe ffmpeg sur le Mac pour plus de pistes', disabled: true, small: true });
  items.push({ head: 'Réglages des sous-titres' });
  var auto = syncInfo[subSel];
  items.push({ kind: 'offset', text: 'Décalage', value: subSel ? fmtOffset(manualOffset()) : '—',
    note: subSel ? (manualOffset() > 0 ? 'texte plus tard' : manualOffset() < 0 ? 'texte plus tôt' : '◀ ▶ par 0,25 s') + (auto && auto.offset ? ' · en plus de la correction auto (' + fmtOffset(auto.offset) + ')' : '') : 'aucun sous-titre actif' });
  items.push({ kind: 'resyncnow', text: 'Resynchroniser maintenant', note: 'sur les 10 dernières minutes' });
  items.push({ kind: 'resync', text: 'Resynchro auto', value: resyncOn() ? 'Toutes les 10 min' : 'Désactivée',
    note: auto && auto.resyncs ? 'recalés ' + auto.resyncs + ' fois pendant ce film' : 'recale si la synchro dérive en cours de film' });
  var st = subStyle();
  STYLE_ORDER.forEach(function (k) { items.push({ kind: 'style', key: k, text: STYLE_OPTS[k].label, value: styleValue(k, st[k])[1] }); });
  items.push({ kind: 'reset', text: 'Style par défaut' });
  var idx = keepIdx && panel ? panel.idx : -1;
  if (idx < 0 || idx >= items.length || !selectable(items[idx])) {
    idx = 0;
    for (var i = 0; i < items.length; i++) if (selectable(items[i]) && items[i].on) { idx = i; break; }
    if (!selectable(items[idx])) for (var j = 0; j < items.length; j++) if (selectable(items[j])) { idx = j; break; }
  }
  panel = { items: items, idx: idx, mode: 'main' };
  renderPanel();
  $('tracks').className = 'on';
  showOsd();
}
function selectable(it) { return it && !it.head && !it.disabled; }
function closePanel() {
  panel = null;
  cueHtml = null; renderSubs();
  $('tracks').className = '';
  showOsd();
}
function renderPanel() {
  $('tracks-list').innerHTML = panel.items.map(function (it, i) {
    if (it.head) return '<div class="th">' + esc(it.head) + '</div>';
    return '<div class="ti' + (i === panel.idx ? ' focus' : '') + (it.disabled ? ' off' : '') + (it.small ? ' small' : '') + '" data-i="' + i + '">' +
      '<span class="check">' + (it.on ? '✓' : '') + '</span><span class="tt">' + esc(it.text) +
      (it.value !== undefined && (it.kind === 'style' || it.kind === 'offset' || it.kind === 'resync') ? '<span class="tv">◀ ' + esc(it.value) + ' ▶</span>' : '') +
      (it.note ? '<span class="tn' + (it.warn ? ' warn' : '') + '">' + esc(it.note) + '</span>' : '') + '</span></div>';
  }).join('');
  var el = $('tracks-list').querySelector('.focus');
  if (el) {
    var box = $('tracks-list');
    if (el.offsetTop + el.offsetHeight > box.scrollTop + box.clientHeight) box.scrollTop = el.offsetTop + el.offsetHeight - box.clientHeight + 20;
    if (el.offsetTop < box.scrollTop) box.scrollTop = Math.max(0, el.offsetTop - 70);
  }
}
function movePanel(d) {
  var i = panel.idx + d;
  while (i >= 0 && i < panel.items.length && !selectable(panel.items[i])) i += d;
  if (i >= 0 && i < panel.items.length) { panel.idx = i; renderPanel(); }
}
// ---------- OpenSubtitles search (the Mac does the API calls) ----------
var searchCache = {};   // key -> results of the last search
function showSearch(items, idx) {
  panel = { items: [{ head: 'OpenSubtitles' }].concat(items), idx: idx || 1, mode: 'search' };
  if (!selectable(panel.items[panel.idx])) movePanel(1);
  renderPanel();
  $('tracks').className = 'on';
}
function searchOnline() {
  var key = current.key;
  if (searchCache[key]) return showResults(searchCache[key]);
  showSearch([{ text: 'Recherche…', disabled: true }]);
  fetchJson(serverBase + '/api/subsearch/' + encodeURIComponent(key), 30000).then(function (j) {
    if (!current || current.key !== key || !panel || panel.mode !== 'search') return;
    searchCache[key] = j.results || [];
    showResults(searchCache[key]);
  }).catch(function () {
    if (panel && panel.mode === 'search') showSearch([{ text: 'Recherche impossible (clé, quota ou réseau : voir le Mac)', disabled: true }]);
  });
}
function showResults(results) {
  if (!results.length) return showSearch([{ text: 'Aucun sous-titre français ou anglais trouvé', disabled: true }]);
  showSearch(results.map(function (r) {
    var note = [r.release, r.downloads + ' téléch.', r.sdh ? 'SDH' : '', r.machine ? 'traduction auto' : ''].filter(Boolean).join(' · ');
    return { kind: 'online', value: r.fileId, text: r.langLabel + (r.sameVersion ? ' · ✓ même version que ton fichier' : ''), note: note };
  }));
}
function downloadOnline(fileId) {
  var key = current.key;
  toast('Téléchargement…');
  fetchJson(serverBase + '/api/subget/' + encodeURIComponent(key) + '?file=' + fileId, 30000).then(function (j) {
    return fetchJson(serverBase + '/api/tracks/' + encodeURIComponent(key), 30000).then(function (info) {
      if (!current || current.key !== key) return;
      trackInfo = info;
      setSub(j.id);
      if (typeof j.remaining === 'number') setTimeout(function () { toast(j.remaining + ' téléchargement' + (j.remaining > 1 ? 's' : '') + ' restant' + (j.remaining > 1 ? 's' : '') + ' aujourd’hui'); }, 2300);
      if (panel) openPanel();
      for (var i = 0; panel && i < panel.items.length; i++) if (panel.items[i].value === j.id) { panel.idx = i; renderPanel(); }
    });
  }).catch(function () { toast('Téléchargement impossible (quota OpenSubtitles ?)'); });
}
function backPanel() {
  if (panel && panel.mode === 'search') openPanel();
  else closePanel();
}

function choosePanel(i) {
  var it = panel.items[i];
  if (!selectable(it)) return;
  panel.idx = i;
  if (it.kind === 'style') { stepStyle(it.key, 1); return openPanel(true); }
  if (it.kind === 'offset') { stepOffset(1); return openPanel(true); }
  if (it.kind === 'resync') { toggleResync(); return openPanel(true); }
  if (it.kind === 'resyncnow') { runResync(true); return; }
  if (it.kind === 'reset') { localStorage.removeItem('tvdrop.substyle'); applySubStyle(); cueHtml = null; renderSubs(); toast('Style par défaut'); return openPanel(true); }
  if (it.kind === 'search') return searchOnline();
  if (it.kind === 'online') return downloadOnline(it.value);
  if (it.kind === 'audio') setAudio(it.value);
  else if (it.kind === 'sub') setSub(it.value);
  openPanel(true);
}
// Magic Remote pointer: hover moves the focus, click chooses.
$('tracks-list').addEventListener('mouseover', function (e) {
  var el = e.target.closest ? e.target.closest('.ti') : null;
  if (el && panel && selectable(panel.items[+el.getAttribute('data-i')])) { panel.idx = +el.getAttribute('data-i'); renderPanel(); }
});
$('tracks-list').addEventListener('click', function (e) {
  var el = e.target.closest ? e.target.closest('.ti') : null;
  if (el && panel) choosePanel(+el.getAttribute('data-i'));
});
$('tracks-btn').addEventListener('click', function () { if (current) { if (panel) closePanel(); else openPanel(); } });

function play(f, fromStart) {
  current = f;
  if (fromStart) clearResume(f.key);
  var r = getResume(f.key);
  trackInfo = null; audioSel = 0; subSel = null; cues = []; rawCues = []; cueHtml = ''; syncInfo = {};
  remuxMode = false; remuxConvert = false; offset = 0; videoMode = 'copy'; triedConvert = false;
  resyncWatched = 0; resyncLast = null;
  $('subs-text').innerHTML = ''; $('subs-text').style.display = 'none';
  $('home').style.display = 'none';
  $('player').style.display = 'block';
  $('p-title').textContent = f.title;
  seekTarget = null;
  video.removeAttribute('src');
  loadAt(r ? r.pos : 0);
  fetchJson(serverBase + '/api/tracks/' + encodeURIComponent(f.key), 30000).then(function (info) {
    if (current === f) onTracks(info);
  }).catch(function () {
    if (current === f) onTracks({ ffmpeg: false, duration: null, audio: [], subs: [] });
  });
  showOsd();
  clearInterval(saveTimer);
  saveTimer = setInterval(savePosition, 10000);
}
function stop() {
  savePosition();
  clearInterval(saveTimer);
  clearTimeout(seekTimer);
  seekTarget = null;
  if (panel) { panel = null; $('tracks').className = ''; }
  video.pause();
  video.removeAttribute('src');
  video.load();
  current = null;
  cues = [];
  $('player').style.display = 'none';
  $('home').style.display = 'block';
  $('center').className = '';
  // The "Reprendre" row may have changed.
  var keep = focused();
  buildRows();
  renderRows();
  if (keep) renderHero();
}
function togglePause() {
  if (video.paused) { video.play(); flashCenter(ICON_PLAY); }
  else { video.pause(); flashCenter(ICON_PAUSE, true); }
  showOsd();
}
// Several presses add up; the real seek happens once the user stops pressing,
// so the TV does not fetch a new chunk from the PC for every press.
function seek(delta) {
  var d = dur();
  if (!isFinite(d)) return;
  var base = seekTarget !== null ? seekTarget : pos();
  seekTarget = Math.max(0, Math.min(d - 1, base + delta));
  updateOsd();
  showOsd();
  clearTimeout(seekTimer);
  seekTimer = setTimeout(function () {
    var t = seekTarget;
    seekTarget = null;
    if (remuxMode) loadAt(t);
    else video.currentTime = t;
    updateOsd();
    showOsd();
  }, 700);
}
video.addEventListener('timeupdate', updateOsd);
video.addEventListener('progress', updateOsd);
video.addEventListener('playing', function () { $('spinner').style.display = 'none'; $('center').className = ''; });
video.addEventListener('waiting', function () { $('spinner').style.display = 'block'; });
video.addEventListener('seeked', function () { $('spinner').style.display = 'none'; });
video.addEventListener('ended', function () { if (current) clearResume(current.key); stop(); });
video.addEventListener('error', function () {
  if (!video.getAttribute('src')) return;
  var code = video.error ? video.error.code : 0;
  // The TV cannot read this file: ask the Mac to convert it, once.
  if ((code === 3 || code === 4) && current && !triedConvert && !(trackInfo && trackInfo.ffmpeg === false)) {
    triedConvert = true;
    var p = pos();
    videoMode = 'h264'; remuxMode = true;
    toast('La télé ne lit pas ce fichier : conversion par le Mac…');
    loadAt(p);
    return;
  }
  var title = code === 4 ? 'Format non pris en charge' : code === 2 ? 'Le PC ne répond plus' : 'Erreur de lecture';
  var text = code === 4
    ? 'La télé ne sait pas lire ce fichier, même converti par le Mac. Vérifie que ffmpeg est installé sur le Mac (brew install ffmpeg), ou essaie une autre piste audio.'
    : code === 2 ? 'La connexion au PC a été coupée. Vérifie que pc-server.js tourne toujours.'
    : 'Code d’erreur ' + code + '.';
  $('spinner').style.display = 'none';
  $('perror').innerHTML = '<h2>' + esc(title) + '</h2><p>' + esc(text) + '</p><span class="key">▼</span> Pistes <span class="key" style="margin-left:24px">↩</span> Retour';
  $('perror').style.display = 'block';
});

// Colour keys while playing: Red = next audio track, Green = next subtitles,
// Yellow = subtitles on/off, Blue = tracks menu.
var lastSub = null;
function nextAudio() {
  if (!trackInfo) return toast('Lecture des pistes…');
  if (trackInfo.audio.length < 2) return toast('Une seule piste audio');
  setAudio((audioSel + 1) % trackInfo.audio.length);
}
function usableSubs() { return trackInfo ? trackInfo.subs.filter(function (x) { return x.supported; }) : []; }
function nextSub() {
  if (!trackInfo) return toast('Lecture des pistes…');
  var list = usableSubs();
  if (!list.length) return toast('Aucun sous-titre');
  var i = -1;
  for (var k = 0; k < list.length; k++) if (list[k].id === subSel) i = k;
  var next = i + 1 < list.length ? list[i + 1].id : null;   // after the last one: off
  if (next) lastSub = next;
  setSub(next);
}
function toggleSub() {
  if (!trackInfo) return toast('Lecture des pistes…');
  var list = usableSubs();
  if (!list.length) return toast('Aucun sous-titre');
  if (subSel) { lastSub = subSel; setSub(null); }
  else setSub(lastSub && findSub(lastSub) ? lastSub : list[0].id);
}

// ---------- remote control ----------
document.addEventListener('keydown', function (e) {
  var k = e.keyCode;
  if (current) {
    if (panel) {
      var it = panel.items[panel.idx] || {};
      var adj = panel.mode === 'main' && (it.kind === 'style' || it.kind === 'offset' || it.kind === 'resync');
      if (adj && (k === KEY.LEFT || k === KEY.RIGHT)) {
        var d = k === KEY.LEFT ? -1 : 1;
        if (it.kind === 'style') stepStyle(it.key, d); else if (it.kind === 'resync') toggleResync(); else stepOffset(d);
        openPanel(true);
      }
      // Only Back closes the menu (or leaves the online search).
      else if (k === KEY.BACK) backPanel();
      else if (k === KEY.UP) { movePanel(-1); cueHtml = null; renderSubs(); }
      else if (k === KEY.DOWN) { movePanel(1); cueHtml = null; renderSubs(); }
      else if (k === KEY.OK || k === KEY.RIGHT) choosePanel(panel.idx);
      else if (k === KEY.STOP) stop();
      else if (k === KEY.RED) { nextAudio(); if (panel.mode === 'main') openPanel(true); }
      else if (k === KEY.GREEN) { nextSub(); if (panel.mode === 'main') openPanel(true); }
      else if (k === KEY.YELLOW) { toggleSub(); if (panel.mode === 'main') openPanel(true); }
      else { showOsd(); return; }
      e.preventDefault();
      return;
    }
    if (k === KEY.BACK || k === KEY.STOP) stop();
    else if (k === KEY.OK) togglePause();
    else if (k === KEY.PLAY) { video.play(); flashCenter(ICON_PLAY); showOsd(); }
    else if (k === KEY.PAUSE) { video.pause(); flashCenter(ICON_PAUSE, true); showOsd(); }
    else if (k === KEY.LEFT) seek(-10);
    else if (k === KEY.RIGHT) seek(10);
    else if (k === KEY.FF) seek(60);
    else if (k === KEY.RW) seek(-60);
    else if (k === KEY.UP || k === KEY.DOWN || k === KEY.BLUE) openPanel();
    else if (k === KEY.RED) { nextAudio(); showOsd(); }
    else if (k === KEY.GREEN) { nextSub(); showOsd(); }
    else if (k === KEY.YELLOW) { toggleSub(); showOsd(); }
    else { showOsd(); return; }
    e.preventDefault();
    return;
  }
  var row = rows[rowIdx];
  if (k === KEY.RED) { if (serverBase) loadList(true); else connect(); }
  else if (k === KEY.BACK) window.close();
  else if (!row) return;
  else if (k === KEY.RIGHT && colIdx[rowIdx] < row.items.length - 1) { colIdx[rowIdx]++; updateFocus(); }
  else if (k === KEY.LEFT && colIdx[rowIdx] > 0) { colIdx[rowIdx]--; updateFocus(); }
  else if (k === KEY.DOWN && rowIdx < rows.length - 1) { rowIdx++; updateFocus(); }
  else if (k === KEY.UP && rowIdx > 0) { rowIdx--; updateFocus(); }
  else if (k === KEY.OK && focused()) play(focused(), false);
  else if (k === KEY.YELLOW && focused()) play(focused(), true);
  else return;
  e.preventDefault();
});

document.addEventListener('visibilitychange', function () {
  if (document.hidden && current) { savePosition(); video.pause(); }
});

applySubStyle();
tickClock();
setInterval(tickClock, 15000);
connect();
