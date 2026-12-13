// TV Drop - LG Developer Mode session.
// A dev-mode TV removes sideloaded apps (TV Drop included) when its session
// runs out (1000 h). This module asks LG how much time is left, so the TV can
// warn you a week ahead.
//
// It uses the device you registered with the ares CLI (~/.webos/tv/novacom-devices.json):
// it connects over SSH, reads the session token, and sends it only to LG
// (developer.lge.com). The token is never logged or sent to the TV.
//
//   node devmode.js           show the time left
//   node devmode.js --extend  extend the session (same as "Extend" in the TV's Developer Mode app)
//
// Config, in tvdrop.config.json: "devmode": { "device": "tv" }  (false to turn off)
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');

const LG = 'https://developer.lge.com/secure/';
const TOKEN_FILE = '/var/luna/preferences/devmode_enabled';

function device(name) {
  const file = path.join(os.homedir(), '.webos', 'tv', 'novacom-devices.json');
  let list;
  try { list = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
  return list.find((d) => d.name === name && d.host !== '127.0.0.1') || null;
}

function readToken(dev) {
  let Client;
  try { ({ Client } = require('ssh2')); } catch { return Promise.reject(new Error('run "npm install" (ssh2 is missing)')); }
  return new Promise((resolve, reject) => {
    const c = new Client();
    const keyFile = path.join(os.homedir(), '.ssh', (dev.privateKey && dev.privateKey.openSsh) || '');
    let out = '';
    c.on('ready', () => c.exec('cat ' + TOKEN_FILE, (e, s) => {
      if (e) { c.end(); return reject(e); }
      s.on('data', (d) => { out += d; });
      s.on('close', () => { c.end(); const t = out.trim(); /^[0-9a-f]{20,}$/i.test(t) ? resolve(t) : reject(new Error('no dev-mode token on the TV')); });
    }));
    c.on('error', reject);
    c.connect({
      host: dev.host, port: dev.port || 9922, username: dev.username || 'prisoner',
      privateKey: fs.readFileSync(keyFile), passphrase: dev.passphrase || undefined, readyTimeout: 8000,
    });
  });
}

// LG answers { result: "success", errorMsg: "996:27:07" } (hours:minutes:seconds left).
async function call(endpoint, token) {
  const r = await fetch(LG + endpoint + '?sessionToken=' + encodeURIComponent(token), { headers: { Accept: 'application/json' } });
  if (!r.ok) throw new Error('LG: HTTP ' + r.status);
  const j = await r.json();
  if (j.result !== 'success') throw new Error('LG: ' + (j.errorMsg || j.result));
  const m = /^(\d+):(\d{2}):(\d{2})$/.exec(String(j.errorMsg || ''));
  return m ? Number(m[1]) + Number(m[2]) / 60 : null;
}

let cfgDevice = null;
let state = { enabled: false };
function init(config) {
  const d = config && config.devmode;
  cfgDevice = d === false ? null : (d && d.device) || 'tv';
  state = { enabled: Boolean(cfgDevice && device(cfgDevice)) };
}

async function check() {
  const dev = cfgDevice && device(cfgDevice);
  if (!dev) return state;
  try {
    const hours = await call('CheckDevModeSession.dev', await readToken(dev));
    state = { enabled: true, hoursLeft: hours, checkedAt: Date.now() };
  } catch (e) {
    state = Object.assign({}, state, { enabled: true, error: e.message, checkedAt: Date.now() });
  }
  return state;
}
function current() { return state; }
function start(log) {
  if (!state.enabled) return;
  const run = () => check().then((s) => {
    if (s.hoursLeft != null) log(`LG developer mode: ${Math.floor(s.hoursLeft / 24)} days ${Math.round(s.hoursLeft % 24)} h left` +
      (s.hoursLeft < 7 * 24 ? '. Extend it: npm run devmode-extend' : ''));
    else if (s.error) log('LG developer mode: cannot check (' + s.error + ')');
  });
  run();
  setInterval(run, 6 * 3600 * 1000).unref();
}

module.exports = { init, check, current, start };

if (require.main === module) {
  const cfgPath = path.join(__dirname, 'tvdrop.config.json');
  let cfg = {};
  try { cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8')); } catch { /* defaults */ }
  init(cfg);
  const dev = cfgDevice && device(cfgDevice);
  if (!dev) { console.error(`No TV named "${cfgDevice}" in ~/.webos/tv/novacom-devices.json (ares-setup-device).`); process.exit(1); }
  const extend = process.argv.includes('--extend');
  readToken(dev)
    .then((t) => call(extend ? 'ResetDevModeSession.dev' : 'CheckDevModeSession.dev', t).then((h) => extend ? call('CheckDevModeSession.dev', t) : h))
    .then((h) => console.log((extend ? 'Extended. ' : '') + `Developer mode: ${Math.floor(h / 24)} days ${Math.round(h % 24)} h left.`))
    .catch((e) => { console.error(e.message); process.exit(1); });
}
