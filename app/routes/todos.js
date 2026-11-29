// Maintenance to-do / wish list: non-critical items (no alerts, never counted as squawks).
const express = require('express');
const fs   = require('fs');
const path = require('path');
const pool = require('../db');
const requireAuth = require('../middleware/requireAuth');

const router = express.Router();
router.use(requireAuth);

const UPLOADS_DIR = process.env.UPLOADS_DIR || '/data/uploads';
const PRIORITIES = ['high', 'normal', 'low'];
const STATUSES   = ['open', 'planned', 'done'];

async function getPartnershipId(userId) {
  const { rows } = await pool.query(
    'SELECT partnership_id FROM partnership_members WHERE user_id = $1 LIMIT 1',
    [userId]
  );
  if (!rows[0]) throw Object.assign(new Error('No partnership found'), { status: 403 });
  return rows[0].partnership_id;
}

const COLS = `t.id, t.description, t.notes, t.priority, t.status, t.est_cost,
  t.created_at, t.completed_at, u.name AS created_by_name`;

async function fetchOne(id) {
  const { rows: [row] } = await pool.query(
    `SELECT ${COLS} FROM maintenance_todos t JOIN users u ON u.id = t.created_by WHERE t.id = $1`, [id]
  );
  return row;
}

function parseCost(v) {
  if (v === undefined) return undefined;
  if (v === null || v === '') return null;
  const n = Number(String(v).replace(/[$,]/g, ''));
  if (!Number.isFinite(n) || n < 0) throw Object.assign(new Error('Invalid estimated cost'), { status: 400 });
  return n;
}

function fail(res, err, where) {
  if (err.status) return res.status(err.status).json({ error: err.message });
  console.error(`${where} error:`, err);
  res.status(500).json({ error: 'Internal server error' });
}

router.get('/', async (req, res) => {
  try {
    const partnershipId = await getPartnershipId(req.session.userId);
    const { rows } = await pool.query(`
      SELECT ${COLS}
      FROM maintenance_todos t JOIN users u ON u.id = t.created_by
      WHERE t.partnership_id = $1
      ORDER BY
        CASE t.status WHEN 'open' THEN 0 WHEN 'planned' THEN 1 ELSE 2 END,
        CASE t.priority WHEN 'high' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END,
        COALESCE(t.completed_at, t.created_at) DESC
    `, [partnershipId]);
    res.json(rows);
  } catch (err) { fail(res, err, 'GET /todos'); }
});

router.post('/', async (req, res) => {
  try {
    const partnershipId = await getPartnershipId(req.session.userId);
    const { description, notes, priority = 'normal' } = req.body;
    if (!description?.trim()) return res.status(400).json({ error: 'description is required' });
    if (!PRIORITIES.includes(priority)) return res.status(400).json({ error: 'Invalid priority' });
    const cost = parseCost(req.body.est_cost) ?? null;
    const { rows: [{ id }] } = await pool.query(`
      INSERT INTO maintenance_todos (partnership_id, created_by, description, notes, priority, est_cost)
      VALUES ($1, $2, $3, $4, $5, $6) RETURNING id
    `, [partnershipId, req.session.userId, description.trim(), notes?.trim() || null, priority, cost]);
    res.status(201).json(await fetchOne(id));
  } catch (err) { fail(res, err, 'POST /todos'); }
});

router.patch('/:id', async (req, res) => {
  try {
    const partnershipId = await getPartnershipId(req.session.userId);
    const { id } = req.params;
    const { rows: [existing] } = await pool.query(
      'SELECT id FROM maintenance_todos WHERE id = $1 AND partnership_id = $2', [id, partnershipId]
    );
    if (!existing) return res.status(404).json({ error: 'To-do not found' });

    const { description, notes, priority, status } = req.body;
    if (priority !== undefined && !PRIORITIES.includes(priority)) return res.status(400).json({ error: 'Invalid priority' });
    if (status !== undefined && !STATUSES.includes(status)) return res.status(400).json({ error: 'Invalid status' });
    if (description !== undefined && !description?.trim()) return res.status(400).json({ error: 'description is required' });
    const cost = parseCost(req.body.est_cost);

    const sets = [];
    const params = [];
    const set = (col, v) => { params.push(v); sets.push(`${col} = $${params.length}`); };
    if (description !== undefined) set('description', description.trim());
    if (notes !== undefined)       set('notes', notes?.trim() || null);
    if (priority !== undefined)    set('priority', priority);
    if (cost !== undefined)        set('est_cost', cost);
    if (status !== undefined) {
      set('status', status);
      // Keep the original completion date when a done item is saved again.
      sets.push(status === 'done'
        ? `completed_at = CASE WHEN status = 'done' THEN completed_at ELSE NOW() END`
        : 'completed_at = NULL');
    }
    if (!sets.length) return res.status(400).json({ error: 'No fields to update' });

    params.push(id);
    await pool.query(`UPDATE maintenance_todos SET ${sets.join(', ')} WHERE id = $${params.length}`, params);
    res.json(await fetchOne(id));
  } catch (err) { fail(res, err, 'PATCH /todos/:id'); }
});

router.delete('/:id', async (req, res) => {
  try {
    const partnershipId = await getPartnershipId(req.session.userId);
    const { rows: [existing] } = await pool.query(
      'SELECT id FROM maintenance_todos WHERE id = $1 AND partnership_id = $2', [req.params.id, partnershipId]
    );
    if (!existing) return res.status(404).json({ error: 'To-do not found' });
    const { rows: attaches } = await pool.query(
      "SELECT file_key FROM maintenance_attachments WHERE parent_type = 'todo' AND parent_id = $1", [req.params.id]
    );
    for (const a of attaches) fs.unlink(path.join(UPLOADS_DIR, a.file_key), () => {});
    await pool.query("DELETE FROM maintenance_attachments WHERE parent_type = 'todo' AND parent_id = $1", [req.params.id]);
    await pool.query('DELETE FROM maintenance_todos WHERE id = $1', [req.params.id]);
    res.sendStatus(204);
  } catch (err) { fail(res, err, 'DELETE /todos/:id'); }
});

module.exports = router;
