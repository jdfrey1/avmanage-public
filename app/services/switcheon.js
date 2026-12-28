const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const WebSocket = require('ws');
const pool = require('../db');

// SwitcheOn cellular power switch in the hangar (engine and cabin heaters). Talks to the
// SwitcheOn API directly (https://github.com/SeanMollet/SwitcheOn-API):
//  - signs in with the account's email and password (stored here, password encrypted, outside
//    the repo) and renews the 8-hour token 5 minutes early;
//  - keeps a live SignalR connection for check-ins instead of polling, as SwitcheOn asks, and
//    reads the account now and then for `online` (which isn't pushed);
//  - switches one output by sending the whole channel bitmask with only that bit changed.
// A switch request is only queued by SwitcheOn; it's confirmed when the box next checks in.

const BASE = 'https://www.switcheon.com';
const HUB = 'wss://www.switcheon.com/api/userhub';
const RS = '\x1e';
const UPLOADS_DIR = process.env.UPLOADS_DIR || '/data/uploads';
const SETTINGS_FILE = process.env.SWITCHEON_SETTINGS_FILE || path.join(UPLOADS_DIR, '.switcheon-settings.json');
const REFRESH_MS = 15 * 60 * 1000;     // account read for `online` / names
const OFFLINE_MS = 11 * 60 * 1000;     // SwitcheOn marks a box offline after 11 min without a check-in

// ── Settings (email + encrypted password) ────────────────────────────────────────────────────
const keyOf = () => crypto.createHash('sha256').update(`switcheon:${process.env.SESSION_SECRET || 'avmanage'}`).digest();
function encrypt(text) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', keyOf(), iv);
  const enc = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  return [iv, c.getAuthTag(), enc].map(b => b.toString('base64')).join('.');
}
function decrypt(blob) {
  const [iv, tag, enc] = blob.split('.').map(s => Buffer.from(s, 'base64'));
  const d = crypto.createDecipheriv('aes-256-gcm', keyOf(), iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(enc), d.final()]).toString('utf8');
}
function readSettings() {
  try { return JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')); } catch { return {}; }
}
function writeSettings(s) { fs.writeFileSync(SETTINGS_FILE, JSON.stringify(s), { mode: 0o600 }); }
function credentials() {
  const s = readSettings();
  if (!s.email || !s.password) return null;
  try { return { email: s.email, password: decrypt(s.password) }; } catch { return null; }
}

// ── State ─────────────────────────────────────────────────────────────────────────────────────
let session = null;        // { userIdBin, token, exp (s) }
let boxes = new Map();     // boxIdBin → box (from GET /api/User, kept current by check-ins)
let lastCheckin = new Map(); // boxIdBin → ms of the last live check-in
let ws = null, wsState = 'disconnected', pingTimer = null, retry = 0, reconnectTimer = null;
let refreshTimer = null, lastError = null, started = false;

const tokenExp = (token) => {
  try { return JSON.parse(Buffer.from(token.replace(/^jwt:/, '').split('.')[1], 'base64url').toString()).exp; } catch { return 0; }
};

async function login(email, password) {
  const res = await fetch(`${BASE}/api/User`, {
    method: 'POST', body: new URLSearchParams({ Email: email, UserPassword: password }), signal: AbortSignal.timeout(30000),
  });
  if (res.status === 401) throw Object.assign(new Error('SwitcheOn did not accept that email and password'), { status: 400 });
  if (!res.ok) throw new Error(`SwitcheOn sign-in failed (${res.status})`);
  const j = await res.json();
  return { userIdBin: j.userIdBin, token: j.token, exp: tokenExp(j.token) };
}

// A valid session, signing in again 5 minutes before the token expires.
async function ensureSession() {
  if (session && Date.now() / 1000 < session.exp - 300) return session;
  const c = credentials();
  if (!c) throw new Error('SwitcheOn is not set up');
  session = await login(c.email, c.password);
  return session;
}

async function readAccount() {
  const s = await ensureSession();
  const q = new URLSearchParams({ UserIdBin: s.userIdBin, UserSecret: s.token });
  const res = await fetch(`${BASE}/api/User?${q}`, { signal: AbortSignal.timeout(30000) });
  if (res.status === 404) { session = null; throw new Error('SwitcheOn rejected the session'); }
  if (!res.ok) throw new Error(`SwitcheOn account read failed (${res.status})`);
  // iccid is a 20-digit number; keep it as text so JSON.parse doesn't round it.
  const j = JSON.parse((await res.text()).replace(/"iccid"\s*:\s*(\d+)/g, '"iccid":"$1"'));
  const first = !boxes.size;
  boxes = new Map((j.boxes || []).map(b => [b.boxIdBin, b]));
  if (first) for (const b of boxes.values()) record(b);   // a starting point after a restart
  lastError = null;
  return j;
}

// ── Live updates (SignalR JSON protocol over a WebSocket) ────────────────────────────────────
function send(msg) { if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg) + RS); }

function onUpdate(raw) {
  const u = typeof raw === 'string' ? JSON.parse(raw) : raw;
  const box = boxes.get(u.BoxIdBin);
  if (!box) return;
  if (u.req != null) {                     // request echo: a change is waiting for the box
    box.pendingStatus = u.req;
  } else {                                  // check-in: what the box is doing now
    if (u.stat != null) box.currentStatus = u.stat;
    if (u.temp != null) box.temp = u.temp;
    if (box.pendingStatus != null && box.pendingStatus === box.currentStatus) box.pendingStatus = null;
    box.online = 1;
    lastCheckin.set(u.BoxIdBin, Date.now());
    record(box);
  }
}

// One row per check-in for the trend chart; older than a year is dropped now and then.
let lastPrune = 0;
function record(b) {
  pool.query('INSERT INTO switcheon_readings (box_id, temp, status) VALUES ($1, $2, $3)', [b.boxIdBin, b.temp ?? null, b.currentStatus ?? null])
    .catch(err => console.error('[switcheon] record failed:', err.message));
  if (Date.now() - lastPrune > 86400000) {
    lastPrune = Date.now();
    pool.query("DELETE FROM switcheon_readings WHERE at < now() - interval '400 days'").catch(() => {});
  }
}

// Readings for the last `hours`, oldest first. A reading from just before the window is
// included so the chart and on/off bands start at its left edge.
async function history(boxId, hours) {
  const h = Math.min(Math.max(Number(hours) || 24, 1), 24 * 400);
  const { rows } = await pool.query(
    `(SELECT at, temp::float AS temp, status FROM switcheon_readings
       WHERE box_id = $1 AND at < now() - make_interval(hours => $2) ORDER BY at DESC LIMIT 1)
     UNION ALL
     (SELECT at, temp::float AS temp, status FROM switcheon_readings
       WHERE box_id = $1 AND at >= now() - make_interval(hours => $2))
     ORDER BY at`, [boxId, h]);
  return rows;
}

function scheduleReconnect() {
  clearInterval(pingTimer); pingTimer = null;
  if (!credentials() || reconnectTimer) return;
  const delay = Math.min(30, 2 ** retry++) * 1000;
  wsState = 'reconnecting';
  reconnectTimer = setTimeout(() => { reconnectTimer = null; connect().catch(() => scheduleReconnect()); }, delay);
}

async function connect() {
  const s = await ensureSession();
  if (ws) { ws.removeAllListeners(); ws.terminate(); }
  ws = new WebSocket(HUB, { handshakeTimeout: 30000 });
  wsState = 'connecting';
  let buf = '';
  ws.on('open', () => {
    send({ protocol: 'json', version: 1 });
  });
  ws.on('message', (data) => {
    buf += data.toString();
    const parts = buf.split(RS);
    buf = parts.pop();
    for (const p of parts) {
      if (!p) continue;
      let m; try { m = JSON.parse(p); } catch { continue; }
      if (m.error) { lastError = `Live connection: ${m.error}`; console.error('[switcheon]', lastError); ws.close(); return; }
      if (m.type === undefined) {           // handshake reply → register this connection
        send({ type: 1, invocationId: '1', target: 'registerConnectionSecure', arguments: [s.userIdBin, s.token] });
      } else if (m.type === 3 && m.invocationId === '1') {
        wsState = 'connected'; retry = 0;
        console.log('[switcheon] live connection registered');
      } else if (m.type === 1 && m.target === 'updateFromServer') {
        try { onUpdate(m.arguments?.[0]); } catch (err) { console.error('[switcheon] bad update:', err.message); }
      } else if (m.type === 7) {
        ws.close();
      }
    }
  });
  ws.on('close', () => { wsState = 'disconnected'; scheduleReconnect(); });
  ws.on('error', (err) => { lastError = `Live connection: ${err.message}`; });
  clearInterval(pingTimer);
  pingTimer = setInterval(() => send({ type: 6 }), 15000);
}

// Re-register with a fresh token before the old one expires (the registration uses it).
function scheduleTokenRenewal() {
  clearInterval(refreshTimer);
  refreshTimer = setInterval(async () => {
    try {
      const before = session?.token;
      await readAccount();
      if (session?.token !== before && ws) ws.close();   // reconnects and registers with the new token
    } catch (err) { lastError = err.message; console.error('[switcheon] refresh failed:', err.message); }
  }, REFRESH_MS);
}

async function start() {
  if (!credentials()) return;
  started = true;
  try { await readAccount(); } catch (err) { lastError = err.message; console.error('[switcheon] start:', err.message); }
  connect().catch(err => { lastError = err.message; scheduleReconnect(); });
  scheduleTokenRenewal();
}

function stop() {
  started = false;
  clearInterval(pingTimer); clearInterval(refreshTimer); clearTimeout(reconnectTimer);
  pingTimer = refreshTimer = reconnectTimer = null;
  if (ws) { ws.removeAllListeners(); ws.terminate(); ws = null; }
  wsState = 'disconnected'; session = null; boxes = new Map(); lastCheckin = new Map();
}

// Save credentials after checking they work; blank email removes them.
async function saveCredentials(email, password) {
  stop();
  if (!email) { try { fs.unlinkSync(SETTINGS_FILE); } catch { /* none */ } return { configured: false }; }
  session = await login(email, password);      // throws on a bad login; nothing saved
  writeSettings({ ...readSettings(), email, password: encrypt(password) });
  await start();
  return { configured: true };
}

// ── What the app shows ───────────────────────────────────────────────────────────────────────
function boxView(b) {
  const n = b.channels || 0;
  const names = b.channelNames || [];
  const seen = lastCheckin.get(b.boxIdBin);
  const channels = [];
  for (let i = 0; i < n; i++) {
    const bit = 1 << i;
    const pending = b.pendingStatus != null && (b.pendingStatus & bit) !== (b.currentStatus & bit);
    channels.push({ channel: i + 1, name: (names[i] || '').trim() || null, on: !!(b.currentStatus & bit),
                    pending: pending ? !!(b.pendingStatus & bit) : null });
  }
  return {
    id: b.boxIdBin, location: b.location || null,
    online: seen ? Date.now() - seen < OFFLINE_MS : b.online === 1,
    temp: b.temp ?? null, unit: b.celcius ? 'C' : 'F',
    last_checkin: seen ? new Date(seen).toISOString() : null,
    // Unnamed outputs are left off; if none have names, show them all.
    channels: channels.some(c => c.name) ? channels.filter(c => c.name) : channels,
  };
}

async function status() {
  const configured = !!credentials();
  if (configured && !started) await start();
  if (configured && !boxes.size && !lastError) await readAccount().catch(err => { lastError = err.message; });
  return {
    configured, email: configured ? readSettings().email : null,
    live: wsState, error: lastError,
    boxes: [...boxes.values()].map(boxView),
  };
}

// Turn one output on or off: read the box fresh, change only that bit of the newest requested
// state (pending, else current) and send the whole mask. Returns the box as now known.
async function setChannel(boxId, channel, on) {
  await readAccount();
  const b = boxes.get(boxId);
  if (!b) throw Object.assign(new Error('Box not found on the SwitcheOn account'), { status: 404 });
  if (!Number.isInteger(channel) || channel < 1 || channel > (b.channels || 0)) throw Object.assign(new Error('No such output'), { status: 400 });
  const base = b.pendingStatus ?? b.currentStatus ?? 0;
  const bit = 1 << (channel - 1);
  const requested = on ? base | bit : base & ~bit;
  const s = await ensureSession();
  const res = await fetch(`${BASE}/api/req`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(30000),
    body: JSON.stringify({ userIdBin: s.userIdBin, userSecret: s.token, boxIdBin: boxId, requestedStatus: requested }),
  });
  if (res.status === 401) { session = null; throw new Error('SwitcheOn rejected the session; try again'); }
  if (res.status === 403) throw Object.assign(new Error('That box is not on this SwitcheOn account'), { status: 403 });
  if (!res.ok) throw new Error(`SwitcheOn switch request failed (${res.status})`);
  if (requested !== b.currentStatus) b.pendingStatus = requested; else b.pendingStatus = null;
  console.log(`[switcheon] output ${channel} → ${on ? 'on' : 'off'} requested (mask ${base} → ${requested})`);
  return boxView(b);
}

module.exports = { start, stop, status, saveCredentials, setChannel, history };
