const fs = require('fs');
const path = require('path');
const webpush = require('web-push');
const pool = require('../db');

// Web push notifications to the home-screen app (free: Apple/Google push services, no account).
// The VAPID key pair is made once and kept in a 0600 settings file outside the repo.

const UPLOADS_DIR = process.env.UPLOADS_DIR || '/data/uploads';
const SETTINGS_FILE = process.env.PUSH_SETTINGS_FILE || path.join(UPLOADS_DIR, '.webpush-settings.json');

function readSettings() {
  try { return JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')); } catch { return {}; }
}

// The key pair, made on first use. `subject` identifies this app to the push service; it's the
// app's own address (PUBLIC_URL, else the address a member subscribed from).
function vapid(origin) {
  let s = readSettings();
  if (!s.publicKey) {
    const k = webpush.generateVAPIDKeys();
    s = { publicKey: k.publicKey, privateKey: k.privateKey };
  }
  const subject = process.env.PUBLIC_URL || s.subject || origin;
  if (origin && !s.subject && !process.env.PUBLIC_URL) s.subject = origin;
  fs.writeFileSync(SETTINGS_FILE, JSON.stringify(s), { mode: 0o600 });
  return { ...s, subject: subject || 'https://localhost' };
}

const publicKey = (origin) => vapid(origin).publicKey;

async function subscribe(userId, sub, device, origin) {
  vapid(origin);
  if (!sub?.endpoint || !sub.keys?.p256dh || !sub.keys?.auth) throw Object.assign(new Error('Invalid subscription'), { status: 400 });
  await pool.query(
    `INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth, device) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (endpoint) DO UPDATE SET user_id = $1, p256dh = $3, auth = $4, device = $5`,
    [userId, sub.endpoint, sub.keys.p256dh, sub.keys.auth, device || null]);
}

async function unsubscribe(userId, endpoint) {
  await pool.query('DELETE FROM push_subscriptions WHERE user_id = $1 AND endpoint = $2', [userId, endpoint]);
}

async function devices(userId) {
  const { rows } = await pool.query(
    'SELECT endpoint, device, created_at, last_ok_at FROM push_subscriptions WHERE user_id = $1 ORDER BY created_at', [userId]);
  return rows;
}

// Send to every device of a member. { title, body, url, tag }. Returns how many got it.
// Devices the push service says are gone (404/410) are removed.
async function notify(userId, msg) {
  const { rows } = await pool.query('SELECT * FROM push_subscriptions WHERE user_id = $1', [userId]);
  if (!rows.length) return 0;
  const v = vapid();
  let sent = 0;
  for (const r of rows) {
    try {
      await webpush.sendNotification(
        { endpoint: r.endpoint, keys: { p256dh: r.p256dh, auth: r.auth } },
        JSON.stringify(msg),
        { vapidDetails: { subject: v.subject, publicKey: v.publicKey, privateKey: v.privateKey }, TTL: 6 * 3600, urgency: 'high' });
      sent++;
      pool.query('UPDATE push_subscriptions SET last_ok_at = now() WHERE id = $1', [r.id]).catch(() => {});
    } catch (err) {
      if (err.statusCode === 404 || err.statusCode === 410) {
        await pool.query('DELETE FROM push_subscriptions WHERE id = $1', [r.id]);
        console.log('[push] removed an expired device subscription');
      } else console.error('[push] send failed:', err.statusCode || '', err.body || err.message);
    }
  }
  return sent;
}

module.exports = { publicKey, subscribe, unsubscribe, devices, notify };
