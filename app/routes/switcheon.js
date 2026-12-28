const express = require('express');
const pool = require('../db');
const requireAuth = require('../middleware/requireAuth');
const switcheon = require('../services/switcheon');

// Hangar heaters (SwitcheOn). Any member can see the box and switch an output; only an owner or
// administrator can set the SwitcheOn sign-in.
const router = express.Router();
router.use(requireAuth);

async function getMembership(userId) {
  const { rows: [m] } = await pool.query(
    `SELECT pm.partnership_id, pm.role, u.is_admin, u.name FROM partnership_members pm
     JOIN users u ON u.id = pm.user_id WHERE pm.user_id = $1 LIMIT 1`, [userId]);
  if (!m) throw Object.assign(new Error('No partnership found'), { status: 403 });
  return m;
}
const fail = (res, err, tag) => {
  if (err.status) return res.status(err.status).json({ error: err.message });
  console.error(`${tag} error:`, err.message);
  res.status(502).json({ error: err.message || 'SwitcheOn request failed' });
};

// GET /api/switcheon/status — configured?, live connection state, and each box's outputs/temp
router.get('/status', async (req, res) => {
  try {
    await getMembership(req.session.userId);
    res.json(await switcheon.status());
  } catch (err) { fail(res, err, 'GET /switcheon/status'); }
});

// POST /api/switcheon/credentials { email, password } — checked against SwitcheOn before saving;
// a blank email removes them.
router.post('/credentials', async (req, res) => {
  try {
    const m = await getMembership(req.session.userId);
    if (m.role !== 'owner' && !m.is_admin) return res.status(403).json({ error: 'Owner or administrator only' });
    const email = (req.body.email || '').trim();
    const password = req.body.password || '';
    if (email && !password) return res.status(400).json({ error: 'Enter the SwitcheOn password' });
    res.json(await switcheon.saveCredentials(email, password));
  } catch (err) { fail(res, err, 'POST /switcheon/credentials'); }
});

// GET /api/switcheon/history?box_id=..&hours=24 — check-ins (temperature and output state) for the trend chart
router.get('/history', async (req, res) => {
  try {
    await getMembership(req.session.userId);
    if (!req.query.box_id) return res.status(400).json({ error: 'box_id is required' });
    res.json(await switcheon.history(String(req.query.box_id), req.query.hours));
  } catch (err) { fail(res, err, 'GET /switcheon/history'); }
});

// POST /api/switcheon/switch { box_id, channel, on } — queues the change; the box confirms on its next check-in
router.post('/switch', async (req, res) => {
  try {
    const m = await getMembership(req.session.userId);
    const { box_id, channel, on } = req.body || {};
    if (!box_id || typeof on !== 'boolean') return res.status(400).json({ error: 'box_id, channel and on are required' });
    const box = await switcheon.setChannel(box_id, Number(channel), on);
    console.log(`[switcheon] ${m.name} switched output ${channel} ${on ? 'on' : 'off'}`);
    res.json(box);
  } catch (err) { fail(res, err, 'POST /switcheon/switch'); }
});

module.exports = router;
