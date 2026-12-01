const express = require('express');
const pool = require('../db');
const requireAuth = require('../middleware/requireAuth');
const flysto = require('../services/flysto');

const router = express.Router();
router.use(requireAuth);

async function getMembership(userId) {
  const { rows: [m] } = await pool.query(
    `SELECT pm.partnership_id, pm.role, u.is_admin FROM partnership_members pm
     JOIN users u ON u.id = pm.user_id WHERE pm.user_id = $1 LIMIT 1`, [userId]);
  if (!m) throw Object.assign(new Error('No partnership found'), { status: 403 });
  return m;
}
const fail = (res, err, tag) => {
  if (err.status) return res.status(err.status).json({ error: err.message });
  console.error(`${tag} error:`, err);
  res.status(500).json({ error: 'Internal server error' });
};

// GET /api/flysto/status — key configured (never returned) and upload counts
router.get('/status', async (req, res) => {
  try {
    await getMembership(req.session.userId);
    res.json(await flysto.status());
  } catch (err) { fail(res, err, 'GET /flysto/status'); }
});

// POST /api/flysto/api-key { api_key } — owner/admin only; blank removes it
router.post('/api-key', async (req, res) => {
  try {
    const m = await getMembership(req.session.userId);
    if (m.role !== 'owner' && !m.is_admin) return res.status(403).json({ error: 'Owner or administrator only' });
    const key = (req.body.api_key || '').trim();
    flysto.saveApiKey(key || null);
    if (key) flysto.kick();
    res.json({ hasApiKey: !!key });
  } catch (err) { fail(res, err, 'POST /flysto/api-key'); }
});

// POST /api/flysto/sync — upload anything not yet sent (runs in the background)
router.post('/sync', async (req, res) => {
  try {
    await getMembership(req.session.userId);
    // Failed logs get a fresh set of attempts when someone asks for a sync.
    await pool.query(`UPDATE garmin_data_logs SET flysto_attempts = 0 WHERE flysto_status = 'error'`);
    flysto.kick();
    res.json({ started: true });
  } catch (err) { fail(res, err, 'POST /flysto/sync'); }
});

module.exports = router;
