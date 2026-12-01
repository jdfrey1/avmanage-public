const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const archiver = require('archiver');
const cron = require('node-cron');
const pool = require('../db');

// Uploads Garmin avionics data logs to FlySto (flysto.net) for flight analysis. Only logs attached
// to a logged flight are sent, one at a time, with a pause between uploads so a backlog doesn't
// hammer their service. FlySto answers a re-upload with 409 and the original file id, and logs
// already in FlySto (e.g. uploaded by hand) are recognised by their engine start time first.
//
// API (public-api, Bearer API key):
//   POST /public-api/log-upload        zip of the CSV → {"fileId"}  (409 = already uploaded)
//   GET  /public-api/log-files/<file>  → {"processed": bool, "logs": ["<logId>"]}
//   GET  /public-api/logs              → {"logs": [{id, date, from, to, parameters: [...]}]}

const BASE = 'https://www.flysto.net/public-api';
const UPLOADS_DIR = process.env.UPLOADS_DIR || '/data/uploads';
// Kept on the uploads volume so the key survives the container being recreated.
const SETTINGS_FILE = process.env.FLYSTO_SETTINGS_FILE || path.join(UPLOADS_DIR, '.flysto-settings.json');
const GAP_MS = 15000;           // pause between uploads
const MAX_ATTEMPTS = 5;
const MATCH_WINDOW_MS = 3 * 60000; // FlySto startup time vs our engine start

function readSettings() {
  try { return JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')); } catch { return {}; }
}
function getApiKey() { return process.env.FLYSTO_API_KEY || readSettings().apiKey || null; }
function saveApiKey(key) {
  const s = readSettings();
  if (key) s.apiKey = key; else delete s.apiKey;
  fs.writeFileSync(SETTINGS_FILE, JSON.stringify(s), { mode: 0o600 });
}

async function api(method, p, body) {
  const res = await fetch(BASE + p, {
    method,
    headers: { Authorization: `Bearer ${getApiKey()}`, ...(body ? { 'Content-Type': 'application/zip' } : {}) },
    body,
    signal: AbortSignal.timeout(120000),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, json, text };
}

function zipCsv(name, csv) {
  return new Promise((resolve, reject) => {
    const a = archiver('zip');
    const bufs = [];
    a.on('data', b => bufs.push(b));
    a.on('end', () => resolve(Buffer.concat(bufs)));
    a.on('error', reject);
    a.append(csv, { name });
    a.finalize();
  });
}

// FlySto's logs, as [{ id, startMs }], for recognising ones uploaded outside the app.
async function remoteLogs() {
  const r = await api('GET', '/logs');
  if (r.status !== 200 || !Array.isArray(r.json?.logs)) return [];
  return r.json.logs.map(l => {
    const p = (l.parameters || []).find(x => x.name === 'Startup time' || x.name === 'Takeoff time');
    return { id: l.id, startMs: p?.value ? Date.parse(p.value) : null };
  }).filter(l => l.startMs);
}

// The FlySto log id(s) a file became; null while FlySto is still processing it.
async function logIdFor(fileId) {
  for (let i = 0; i < 6; i++) {
    const r = await api('GET', `/log-files/${encodeURIComponent(fileId)}`);
    if (r.status === 200 && r.json?.processed) return (r.json.logs || []).join(',') || null;
    await new Promise(res => setTimeout(res, 5000));
  }
  return null;
}

async function mark(id, fields) {
  const keys = Object.keys(fields);
  await pool.query(
    `UPDATE garmin_data_logs SET ${keys.map((k, i) => `${k} = $${i + 2}`).join(', ')} WHERE id = $1`,
    [id, ...keys.map(k => fields[k])]);
}

async function uploadOne(log, remote) {
  const start = log.engine_on_at || log.started_at;
  const known = start && remote.find(r => Math.abs(r.startMs - new Date(start).getTime()) <= MATCH_WINDOW_MS);
  if (known) {
    await mark(log.id, { flysto_status: 'uploaded', flysto_log_id: known.id, flysto_error: null, flysto_synced_at: new Date() });
    console.log(`[flysto] ${log.filename}: already in FlySto (${known.id})`);
    return;
  }

  const csv = zlib.gunzipSync(fs.readFileSync(path.join(UPLOADS_DIR, log.file_key)));
  const name = log.filename || path.basename(log.file_key, '.gz');
  const r = await api('POST', '/log-upload', await zipCsv(name, csv));
  const fileId = r.json?.fileId || null;
  if ((r.status === 200 || r.status === 409) && fileId) {
    const logId = await logIdFor(fileId);
    await mark(log.id, {
      flysto_status: 'uploaded', flysto_file_id: fileId, flysto_log_id: logId,
      flysto_error: null, flysto_synced_at: new Date(),
    });
    console.log(`[flysto] ${name}: ${r.status === 409 ? 'already uploaded' : 'uploaded'} (${logId || fileId})`);
    return;
  }
  throw Object.assign(new Error(`FlySto ${r.status}: ${(r.text || '').slice(0, 200)}`), { status: r.status });
}

let running = false;
let again = false;

// Uploads every attached log not yet in FlySto, oldest first, one at a time.
async function syncPending() {
  if (!getApiKey()) return { skipped: 'no API key' };
  if (running) { again = true; return { queued: true }; }
  running = true;
  let uploaded = 0, failed = 0;
  try {
    do {
      again = false;
      const { rows } = await pool.query(
        `SELECT id, filename, file_key, started_at, engine_on_at, flysto_attempts
           FROM garmin_data_logs
          WHERE flight_id IS NOT NULL
            AND (flysto_status IS NULL OR (flysto_status = 'error' AND flysto_attempts < $1))
          ORDER BY started_at`, [MAX_ATTEMPTS]);
      if (!rows.length) break;
      const remote = await remoteLogs();
      for (const [i, log] of rows.entries()) {
        if (i) await new Promise(res => setTimeout(res, GAP_MS));
        try {
          await uploadOne(log, remote);
          uploaded++;
        } catch (err) {
          failed++;
          console.error(`[flysto] ${log.filename}: ${err.message}`);
          await mark(log.id, { flysto_status: 'error', flysto_error: err.message, flysto_attempts: log.flysto_attempts + 1 });
          if (err.status === 401 || err.status === 403) return { uploaded, failed, error: 'FlySto refused the API key' };
        }
      }
    } while (again);

    // Uploads FlySto was still processing: pick up their log ids now.
    const { rows: pending } = await pool.query(
      `SELECT id, flysto_file_id FROM garmin_data_logs
        WHERE flysto_status = 'uploaded' AND flysto_log_id IS NULL AND flysto_file_id IS NOT NULL`);
    for (const p of pending) {
      const r = await api('GET', `/log-files/${encodeURIComponent(p.flysto_file_id)}`);
      const logId = r.status === 200 && r.json?.processed ? (r.json.logs || []).join(',') : '';
      if (logId) await mark(p.id, { flysto_log_id: logId });
    }
  } finally {
    running = false;
  }
  return { uploaded, failed };
}

// Fire-and-forget trigger after a log is stored or attached.
function kick() {
  if (!getApiKey()) return;
  setTimeout(() => syncPending().catch(err => console.error('[flysto] sync failed:', err.message)), 2000);
}

function start() {
  // Catch-all for anything missed (FlySto down, app restarted mid-backlog).
  cron.schedule('17 * * * *', () => syncPending().catch(err => console.error('[flysto] sync failed:', err.message)));
  kick();
}

async function status() {
  const { rows: [s] } = await pool.query(`
    SELECT COUNT(*) FILTER (WHERE flight_id IS NOT NULL)::int AS attached,
           COUNT(*) FILTER (WHERE flysto_status = 'uploaded')::int AS uploaded,
           COUNT(*) FILTER (WHERE flysto_status = 'error')::int AS errors
      FROM garmin_data_logs`);
  return { hasApiKey: !!getApiKey(), running, ...s };
}

module.exports = { getApiKey, saveApiKey, syncPending, kick, start, status };
