const express = require('express');
const pool = require('../db');
const requireAuth = require('../middleware/requireAuth');
const push = require('../services/push');
const heaterPlans = require('../services/heaterPlans');
const heaterWatch = require('../services/heaterWatch');

// Push notifications (per device) and pre-flight heater plans.
const router = express.Router();
router.use(requireAuth);

async function getMembership(userId) {
  const { rows: [m] } = await pool.query(
    `SELECT pm.partnership_id, pm.role, u.is_admin FROM partnership_members pm
     JOIN users u ON u.id = pm.user_id WHERE pm.user_id = $1 LIMIT 1`, [userId]);
  if (!m) throw Object.assign(new Error('No partnership found'), { status: 403 });
  return m;
}
const isAdmin = (m) => m.role === 'owner' || m.is_admin;
const wrap = (fn) => async (req, res) => {
  try { await fn(req, res); }
  catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    console.error(`${req.method} ${req.originalUrl} error:`, err.message);
    res.status(500).json({ error: 'Server error' });
  }
};
const origin = (req) => req.get('origin') || `${req.protocol}://${req.get('host')}`;

// ── Push: /api/heater/push/* ─────────────────────────────────────────────────────────────────
router.get('/push/key', wrap(async (req, res) => {
  res.json({ publicKey: push.publicKey(origin(req)), devices: await push.devices(req.session.userId) });
}));
router.post('/push/subscribe', wrap(async (req, res) => {
  await push.subscribe(req.session.userId, req.body.subscription, req.body.device, origin(req));
  res.json({ ok: true });
}));
router.post('/push/unsubscribe', wrap(async (req, res) => {
  await push.unsubscribe(req.session.userId, req.body.endpoint);
  res.json({ ok: true });
}));
router.post('/push/test', wrap(async (req, res) => {
  const sent = await push.notify(req.session.userId, { title: 'avManage', body: 'Notifications are working on this device.', url: '/settings', tag: 'test' });
  res.json({ sent });
}));

// ── Heater reminder settings (owner/admin to change) ────────────────────────────────────────
router.get('/settings', wrap(async (req, res) => {
  const m = await getMembership(req.session.userId);
  res.json(await heaterPlans.getSettings(m.partnership_id));
}));
router.patch('/settings', wrap(async (req, res) => {
  const m = await getMembership(req.session.userId);
  if (!isAdmin(m)) return res.status(403).json({ error: 'Owner or administrator only' });
  const { enabled, ask_time, lead_hours, below_temp, shutoff_hours, manual_shutoff, max_on_hours } = req.body || {};
  res.json(await heaterPlans.saveSettings(m.partnership_id, { enabled, ask_time, lead_hours, below_temp, shutoff_hours, manual_shutoff, max_on_hours }));
}));

// POST /api/heater/test { simulate } — run the whole flow on a pretend flight for yourself
router.post('/test', wrap(async (req, res) => {
  const m = await getMembership(req.session.userId);
  res.json({ id: await heaterPlans.startTest(req.session.userId, m.partnership_id, req.body?.simulate !== false) });
}));

// ── Plans ───────────────────────────────────────────────────────────────────────────────────
router.get('/plans', wrap(async (req, res) => {
  const m = await getMembership(req.session.userId);
  res.json(await heaterPlans.upcoming(m.partnership_id));
}));
router.get('/plans/:id', wrap(async (req, res) => {
  const m = await getMembership(req.session.userId);
  const p = await heaterPlans.getPlan(req.params.id);
  if (!p) return res.status(404).json({ error: 'Not found' });
  res.json({ ...p, mine: p.user_id === req.session.userId, can_act: p.user_id === req.session.userId || isAdmin(m) });
}));
router.post('/plans/:id', wrap(async (req, res) => {
  const m = await getMembership(req.session.userId);
  const p = await heaterPlans.act(req.params.id, req.session.userId, isAdmin(m), req.body || {});
  res.json({ ...p, mine: p.user_id === req.session.userId, can_act: true });
}));

// ── Heat turned on by hand (safety shutoff) ─────────────────────────────────────────────────
router.get('/watches', wrap(async (req, res) => {
  const m = await getMembership(req.session.userId);
  res.json(await heaterWatch.active(m.partnership_id));
}));
router.post('/watches', wrap(async (req, res) => {
  const m = await getMembership(req.session.userId);
  res.json(await heaterWatch.startFor(m.partnership_id, req.body?.channel));
}));
router.get('/watches/:id', wrap(async (req, res) => {
  const m = await getMembership(req.session.userId);
  const w = await heaterWatch.get(req.params.id);
  if (!w || w.partnership_id !== m.partnership_id) return res.status(404).json({ error: 'Not found' });
  res.json(w);
}));
router.post('/watches/:id', wrap(async (req, res) => {
  const m = await getMembership(req.session.userId);
  res.json(await heaterWatch.act(req.params.id, m.partnership_id, req.body?.action, req.body?.off_at));
}));

module.exports = router;
