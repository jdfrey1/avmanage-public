// Annual inspection planning (Maintenance → Annual). A plan gathers what the shop should look at
// during the annual: open squawks, To-Do items, tracked items and recurring ADs due by then, and
// hour-based items projected to come due at the current flying rate. Each line gets an estimate
// (labor hours at the shop's rate + parts); after the annual the plan is compared with the invoice.
const express = require('express');
const pool = require('../db');
const requireAuth = require('../middleware/requireAuth');
const reports = require('../services/reports');
const { getAdItems } = require('../services/adCompliance');

const router = express.Router();
router.use(requireAuth);

const STATUSES = ['planning', 'at_shop', 'done'];
const OUTCOMES = ['pending', 'done', 'deferred'];
const DAY = 86400000;

async function getPartnershipId(userId) {
  const { rows } = await pool.query('SELECT partnership_id FROM partnership_members WHERE user_id = $1 LIMIT 1', [userId]);
  if (!rows[0]) throw Object.assign(new Error('No partnership found'), { status: 403 });
  return rows[0].partnership_id;
}

const handle = (label, fn) => async (req, res) => {
  try { await fn(req, res); } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    console.error(`${label} error:`, err);
    res.status(500).json({ error: 'Internal server error' });
  }
};

const ymd = (d) => d.toISOString().slice(0, 10);
const money = (n) => '$' + Number(n).toLocaleString('en-US', { maximumFractionDigits: 0 });
const fmt = (s) => new Date(s + 'T12:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });

// Hours flown per day over the last 180 days, to project hour-based items to the annual date.
async function flyingRate(partnershipId) {
  const { rows: [r] } = await pool.query(
    `SELECT COALESCE(SUM(flight_time), 0)::float AS hrs, MIN(flight_date) AS first
       FROM flights WHERE partnership_id = $1 AND flight_date >= CURRENT_DATE - 180`, [partnershipId]);
  if (!r.first) return 0;
  const days = Math.max(30, (Date.now() - new Date(r.first).getTime()) / DAY);
  return r.hrs / days;
}

// The most recent annual's invoice, as the baseline for the inspection itself.
async function lastAnnualInvoice(partnershipId) {
  const { rows: [inv] } = await pool.query(
    `SELECT id, vendor, invoice_number, TO_CHAR(invoice_date, 'YYYY-MM-DD') AS invoice_date,
            labor::float, parts::float, total::float,
            (SELECT MAX(labor_rate)::float FROM invoice_items it WHERE it.invoice_id = i.id) AS rate
       FROM invoices i
      WHERE partnership_id = $1 AND summary ~* '\\mannual\\M'
        -- the inspection itself is the largest-labor invoice of the latest annual (follow-up
        -- discrepancy invoices mention the annual too)
        AND invoice_date >= (SELECT MAX(invoice_date) - 60 FROM invoices WHERE partnership_id = $1 AND summary ~* '\\mannual\\M')
      ORDER BY labor DESC NULLS LAST LIMIT 1`, [partnershipId]);
  return inv || null;
}

async function annualDueDate(partnershipId) {
  const inspections = await reports.getInspections(partnershipId);
  return inspections.find(i => /\bannual\b/i.test(i.title))?.due_date ?? null;
}

// Everything that could go on the plan for an annual due on dueDate.
async function gatherCandidates(partnershipId, dueDate, shopRate) {
  const due = dueDate ? new Date(dueDate + 'T12:00:00') : new Date(Date.now() + 365 * DAY);
  const horizon = new Date(due.getTime() + 60 * DAY); // things due shortly after are worth doing at the annual
  const daysToDue = Math.max(0, (due - Date.now()) / DAY);
  const [inspections, hours, ads, rate, last, { rows: squawks }, { rows: todos }] = await Promise.all([
    reports.getInspections(partnershipId),
    reports.getHourIntervals(partnershipId),
    getAdItems(partnershipId),
    flyingRate(partnershipId),
    lastAnnualInvoice(partnershipId),
    pool.query(`SELECT id, description, severity FROM squawks WHERE partnership_id = $1 AND status <> 'resolved'
                ORDER BY CASE severity WHEN 'major' THEN 0 WHEN 'minor' THEN 1 ELSE 2 END, reported_at`, [partnershipId]),
    pool.query(`SELECT id, description, priority, est_cost::float FROM maintenance_todos
                 WHERE partnership_id = $1 AND status <> 'done'
                 ORDER BY CASE priority WHEN 'high' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END, created_at`, [partnershipId]),
  ]);
  const projected = hours.current_hours != null ? +(hours.current_hours + rate * daysToDue).toFixed(1) : null;
  const out = [];

  const lastRate = last?.rate || shopRate;
  out.push({
    source_type: 'inspection', source_id: 'annual', title: 'Annual inspection',
    detail: last ? `Last: ${last.invoice_number}${last.invoice_date ? ` (${fmt(last.invoice_date)})` : ''} · ${money(last.labor)} labor, ${money(last.parts)} parts, ${money(last.total)} total` : null,
    est_hours: last?.labor ? +(last.labor / lastRate).toFixed(1) : null, est_parts: null,
  });
  for (const s of squawks) out.push({
    source_type: 'squawk', source_id: s.id, title: s.description, detail: `Open squawk (${s.severity})`, est_hours: null, est_parts: null,
  });
  for (const t of todos) out.push({
    source_type: 'todo', source_id: t.id, title: t.description, detail: `To-Do (${t.priority} priority)`, est_hours: null, est_parts: t.est_cost,
  });
  for (const i of inspections) {
    if (i.source === 'database' || !i.due_date || /\bannual\b|insurance|registration/i.test(i.title)) continue;
    if (new Date(i.due_date + 'T12:00:00') > horizon) continue;
    out.push({ source_type: 'tracking', source_id: i.id, title: i.title, detail: `Due ${fmt(i.due_date)}`, est_hours: null, est_parts: null });
  }
  if (projected != null) for (const i of hours.items) {
    if (i.next_due_hours > projected + (i.warn_hours || 0)) continue;
    out.push({
      source_type: 'hours', source_id: i.id, title: i.title,
      // A short interval (oil change) comes due several times before the annual: just do one with it.
      detail: i.interval_hours < projected - hours.current_hours
        ? `Every ${i.interval_hours} hrs · include one with the annual`
        : `Due at ${i.next_due_hours} hrs · about ${projected} hrs expected at the annual`,
      est_hours: null, est_parts: null,
    });
  }
  for (const a of ads.items) {
    if (a.status !== 'complied') continue;
    const byHours = a.next_due_hours != null && projected != null && a.next_due_hours <= projected + 25;
    const byDate = a.next_due_date && new Date(a.next_due_date + 'T12:00:00') <= horizon;
    if (!byHours && !byDate) continue;
    out.push({
      source_type: 'ad', source_id: a.id, title: `AD ${a.number}${a.subject ? ` — ${a.subject}` : ''}`,
      detail: byHours ? `Due at ${a.next_due_hours} hrs` : `Due ${fmt(a.next_due_date)}`, est_hours: null, est_parts: null,
    });
  }
  return { candidates: out, projected_hours: projected, hours_per_month: +(rate * 30.4).toFixed(1), current_hours: hours.current_hours };
}

const ITEM_COLS = `id, source_type, source_id, title, detail, included, est_hours::float, est_parts::float, outcome, notes, sort_order`;

async function loadPlan(partnershipId, planId) {
  const { rows: [plan] } = await pool.query(
    `SELECT id, TO_CHAR(annual_due_date, 'YYYY-MM-DD') AS annual_due_date, shop_name, shop_rate::float, status,
            invoice_ids, notes, created_at, completed_at
       FROM annual_plans WHERE id = $1 AND partnership_id = $2`, [planId, partnershipId]);
  if (!plan) throw Object.assign(new Error('Plan not found'), { status: 404 });
  const { rows: items } = await pool.query(
    `SELECT ${ITEM_COLS} FROM annual_plan_items WHERE plan_id = $1 ORDER BY sort_order, created_at`, [planId]);
  const { rows: invoices } = await pool.query(
    `SELECT id, vendor, invoice_number, TO_CHAR(invoice_date, 'YYYY-MM-DD') AS invoice_date,
            labor::float, parts::float, shipping::float, tax::float, total::float
       FROM invoices WHERE id = ANY($1::uuid[]) ORDER BY invoice_date`, [plan.invoice_ids]);
  return { ...plan, items, invoices };
}

async function ownItem(partnershipId, itemId) {
  const { rows: [r] } = await pool.query(
    `SELECT i.id, i.plan_id FROM annual_plan_items i JOIN annual_plans p ON p.id = i.plan_id
      WHERE i.id = $1 AND p.partnership_id = $2`, [itemId, partnershipId]);
  if (!r) throw Object.assign(new Error('Item not found'), { status: 404 });
  return r;
}

async function insertItems(planId, items) {
  const { rows: [{ n }] } = await pool.query('SELECT COALESCE(MAX(sort_order), 0)::int AS n FROM annual_plan_items WHERE plan_id = $1', [planId]);
  let order = n;
  for (const c of items) {
    await pool.query(
      `INSERT INTO annual_plan_items (plan_id, source_type, source_id, title, detail, est_hours, est_parts, sort_order)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [planId, c.source_type, c.source_id ?? null, c.title, c.detail ?? null, c.est_hours ?? null, c.est_parts ?? null, ++order]);
  }
}

// GET /api/annual — the open plan (if any) with candidates not yet on it, past plans, and the
// invoices that can be linked.
router.get('/', handle('GET /annual', async (req, res) => {
  const partnershipId = await getPartnershipId(req.session.userId);
  const { rows: plans } = await pool.query(
    `SELECT id, status, TO_CHAR(annual_due_date, 'YYYY-MM-DD') AS annual_due_date, completed_at
       FROM annual_plans WHERE partnership_id = $1 ORDER BY created_at DESC`, [partnershipId]);
  const wanted = req.query.plan_id && plans.find(p => p.id === req.query.plan_id);
  const active = wanted || plans.find(p => p.status !== 'done') || null;
  const plan = active ? await loadPlan(partnershipId, active.id) : null;
  const dueDate = plan?.annual_due_date ?? await annualDueDate(partnershipId);
  const gathered = await gatherCandidates(partnershipId, dueDate, plan?.shop_rate ?? 130);
  const onPlan = new Set((plan?.items ?? []).map(i => `${i.source_type}:${i.source_id}`));
  const { rows: invoices } = await pool.query(
    `SELECT id, vendor, invoice_number, TO_CHAR(invoice_date, 'YYYY-MM-DD') AS invoice_date, total::float
       FROM invoices WHERE partnership_id = $1 ORDER BY invoice_date DESC NULLS LAST`, [partnershipId]);
  const last = await lastAnnualInvoice(partnershipId);
  res.json({
    plan,
    plans,
    annual_due_date: dueDate,
    default_shop: last?.vendor ?? null,
    projected_hours: gathered.projected_hours,
    current_hours: gathered.current_hours,
    hours_per_month: gathered.hours_per_month,
    candidates: gathered.candidates.filter(c => !onPlan.has(`${c.source_type}:${c.source_id}`)),
    invoices,
  });
}));

// POST /api/annual — start a plan for the next annual, with every candidate on it.
router.post('/', handle('POST /annual', async (req, res) => {
  const partnershipId = await getPartnershipId(req.session.userId);
  const { rows: [open] } = await pool.query(`SELECT id FROM annual_plans WHERE partnership_id = $1 AND status <> 'done'`, [partnershipId]);
  if (open) return res.status(409).json({ error: 'An annual plan is already open' });
  const dueDate = await annualDueDate(partnershipId);
  const last = await lastAnnualInvoice(partnershipId);
  const rate = Number(req.body?.shop_rate) || 130;
  const { rows: [plan] } = await pool.query(
    `INSERT INTO annual_plans (partnership_id, annual_due_date, shop_name, shop_rate) VALUES ($1,$2,$3,$4) RETURNING id`,
    [partnershipId, dueDate, last?.vendor ?? null, rate]);
  const { candidates } = await gatherCandidates(partnershipId, dueDate, rate);
  await insertItems(plan.id, candidates);
  res.status(201).json(await loadPlan(partnershipId, plan.id));
}));

router.patch('/items/:itemId', handle('PATCH /annual/items', async (req, res) => {
  const partnershipId = await getPartnershipId(req.session.userId);
  await ownItem(partnershipId, req.params.itemId);
  const b = req.body || {};
  const sets = [], vals = [req.params.itemId];
  const num = (v) => v === '' || v == null ? null : Number(v);
  if ('title' in b) { if (!String(b.title).trim()) return res.status(400).json({ error: 'title is required' }); vals.push(String(b.title).trim()); sets.push(`title = $${vals.length}`); }
  if ('included' in b) { vals.push(!!b.included); sets.push(`included = $${vals.length}`); }
  if ('est_hours' in b) { vals.push(num(b.est_hours)); sets.push(`est_hours = $${vals.length}`); }
  if ('est_parts' in b) { vals.push(num(b.est_parts)); sets.push(`est_parts = $${vals.length}`); }
  if ('notes' in b) { vals.push(b.notes?.trim() || null); sets.push(`notes = $${vals.length}`); }
  if ('outcome' in b) {
    if (!OUTCOMES.includes(b.outcome)) return res.status(400).json({ error: 'invalid outcome' });
    vals.push(b.outcome); sets.push(`outcome = $${vals.length}`);
  }
  if (!sets.length) return res.status(400).json({ error: 'nothing to update' });
  const { rows: [row] } = await pool.query(`UPDATE annual_plan_items SET ${sets.join(', ')} WHERE id = $1 RETURNING ${ITEM_COLS}`, vals);
  res.json(row);
}));

router.delete('/items/:itemId', handle('DELETE /annual/items', async (req, res) => {
  const partnershipId = await getPartnershipId(req.session.userId);
  await ownItem(partnershipId, req.params.itemId);
  await pool.query('DELETE FROM annual_plan_items WHERE id = $1', [req.params.itemId]);
  res.json({ ok: true });
}));

// POST /api/annual/:id/items { items: [{ source_type, source_id, title, detail, est_hours, est_parts }] }
router.post('/:id/items', handle('POST /annual/items', async (req, res) => {
  const partnershipId = await getPartnershipId(req.session.userId);
  await loadPlan(partnershipId, req.params.id);
  const items = (Array.isArray(req.body?.items) ? req.body.items : [req.body])
    .filter(i => i && String(i.title || '').trim())
    .map(i => ({ ...i, title: String(i.title).trim(), source_type: i.source_type || 'custom' }));
  if (!items.length) return res.status(400).json({ error: 'title is required' });
  await insertItems(req.params.id, items);
  res.status(201).json(await loadPlan(partnershipId, req.params.id));
}));

router.patch('/:id', handle('PATCH /annual', async (req, res) => {
  const partnershipId = await getPartnershipId(req.session.userId);
  await loadPlan(partnershipId, req.params.id);
  const b = req.body || {};
  const sets = [], vals = [req.params.id];
  if ('shop_name' in b) { vals.push(b.shop_name?.trim() || null); sets.push(`shop_name = $${vals.length}`); }
  if ('shop_rate' in b) { vals.push(Number(b.shop_rate) || 0); sets.push(`shop_rate = $${vals.length}`); }
  if ('notes' in b) { vals.push(b.notes?.trim() || null); sets.push(`notes = $${vals.length}`); }
  if ('annual_due_date' in b) { vals.push(b.annual_due_date || null); sets.push(`annual_due_date = $${vals.length}`); }
  if ('invoice_ids' in b) { vals.push(Array.isArray(b.invoice_ids) ? b.invoice_ids : []); sets.push(`invoice_ids = $${vals.length}::uuid[]`); }
  if ('status' in b) {
    if (!STATUSES.includes(b.status)) return res.status(400).json({ error: 'invalid status' });
    vals.push(b.status); sets.push(`status = $${vals.length}`);
    sets.push(`completed_at = ${b.status === 'done' ? 'COALESCE(completed_at, NOW())' : 'NULL'}`);
  }
  if (!sets.length) return res.status(400).json({ error: 'nothing to update' });
  await pool.query(`UPDATE annual_plans SET ${sets.join(', ')} WHERE id = $1`, vals);
  res.json(await loadPlan(partnershipId, req.params.id));
}));

router.delete('/:id', handle('DELETE /annual', async (req, res) => {
  const partnershipId = await getPartnershipId(req.session.userId);
  const { rowCount } = await pool.query('DELETE FROM annual_plans WHERE id = $1 AND partnership_id = $2', [req.params.id, partnershipId]);
  if (!rowCount) return res.status(404).json({ error: 'Plan not found' });
  res.json({ ok: true });
}));

module.exports = router;
module.exports.gatherCandidates = gatherCandidates; // for scripts/tests
