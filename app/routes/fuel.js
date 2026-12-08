// Fuel receipts and fuel cost information (Ledger → Fuel). Receipts are read and matched to flights
// (services/fuelReceipts); they never post to the ledger.
const express = require('express');
const fs = require('fs');
const path = require('path');
const multer = require('multer');
const pool = require('../db');
const requireAuth = require('../middleware/requireAuth');
const fuel = require('../services/fuelReceipts');

const router = express.Router();
router.use(requireAuth);
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024 } });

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

async function ownReceipt(partnershipId, id) {
  const { rows: [r] } = await pool.query(
    `SELECT id, flight_id, file_key, filename, mime_type, gallons::float, price_per_gal::float, total::float
       FROM fuel_receipts WHERE id = $1 AND partnership_id = $2`, [id, partnershipId]);
  if (!r) throw Object.assign(new Error('Receipt not found'), { status: 404 });
  return r;
}

// A flight that loses its receipt loses the fuel cost that came from it.
async function clearFlightCost(flightId) {
  if (flightId) await pool.query('UPDATE flights SET fuel_cost = NULL, fuel_price_per_gal = NULL WHERE id = $1', [flightId]);
}

router.get('/receipts', handle('GET /fuel/receipts', async (req, res) => {
  res.json(await fuel.listReceipts(await getPartnershipId(req.session.userId)));
}));

// POST /api/fuel/receipts (multipart: file, flight_id?) — read a receipt; attach it to flight_id
// if given, otherwise match it to a flight.
router.post('/receipts', upload.single('file'), handle('POST /fuel/receipts', async (req, res) => {
  const partnershipId = await getPartnershipId(req.session.userId);
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
  let flightId = req.body.flight_id || null;
  if (flightId) {
    const { rows: [f] } = await pool.query('SELECT id FROM flights WHERE id = $1 AND partnership_id = $2', [flightId, partnershipId]);
    if (!f) return res.status(404).json({ error: 'Flight not found' });
    // Replacing the flight's receipt: the old one is detached.
    await pool.query(`UPDATE fuel_receipts SET flight_id = NULL, status = 'unmatched' WHERE flight_id = $1`, [flightId]);
  }
  const row = await fuel.storeReceipt({
    partnershipId, userId: req.session.userId, source: 'upload',
    buffer: req.file.buffer, filename: req.file.originalname, mime: req.file.mimetype, flightId,
  });
  res.status(201).json(row);
}));

router.get('/receipts/:id/file', handle('GET /fuel/receipts/file', async (req, res) => {
  const r = await ownReceipt(await getPartnershipId(req.session.userId), req.params.id);
  if (!r.file_key) return res.status(404).json({ error: 'No file' });
  const fp = path.join(fuel.UPLOADS_DIR, r.file_key);
  if (!fs.existsSync(fp)) return res.status(404).json({ error: 'File not found' });
  res.setHeader('Content-Type', r.mime_type || 'application/octet-stream');
  res.setHeader('Content-Disposition', `inline; filename="${(r.filename || 'receipt').replace(/"/g, '')}"`);
  fs.createReadStream(fp).pipe(res);
}));

// PATCH /api/fuel/receipts/:id — correct what was read, or attach it to a different flight
// (flight_id: null detaches it).
router.patch('/receipts/:id', handle('PATCH /fuel/receipts', async (req, res) => {
  const partnershipId = await getPartnershipId(req.session.userId);
  const r = await ownReceipt(partnershipId, req.params.id);
  const b = req.body || {};
  const num = (v) => v === '' || v == null ? null : Number(v);
  const sets = [], vals = [r.id];
  if ('airport' in b) b.airport = fuel.normalizeAirport(b.airport);
  for (const k of ['receipt_date', 'airport', 'vendor']) if (k in b) { vals.push(b[k] || null); sets.push(`${k} = $${vals.length}`); }
  for (const k of ['gallons', 'price_per_gal', 'total']) if (k in b) { vals.push(num(b[k])); sets.push(`${k} = $${vals.length}`); }
  if (sets.length) await pool.query(`UPDATE fuel_receipts SET ${sets.join(', ')} WHERE id = $1`, vals);

  const { rows: [cur] } = await pool.query(
    'SELECT id, flight_id, gallons::float, price_per_gal::float, total::float FROM fuel_receipts WHERE id = $1', [r.id]);
  if ('flight_id' in b && b.flight_id !== r.flight_id) {
    await clearFlightCost(r.flight_id);
    if (b.flight_id) {
      const { rows: [f] } = await pool.query('SELECT id FROM flights WHERE id = $1 AND partnership_id = $2', [b.flight_id, partnershipId]);
      if (!f) return res.status(404).json({ error: 'Flight not found' });
      await pool.query(`UPDATE fuel_receipts SET flight_id = NULL, status = 'unmatched' WHERE flight_id = $1 AND id <> $2`, [b.flight_id, r.id]);
      await fuel.applyToFlight(cur, b.flight_id);
    } else {
      await pool.query(`UPDATE fuel_receipts SET flight_id = NULL, status = 'unmatched' WHERE id = $1`, [r.id]);
    }
  } else if (cur.flight_id && sets.length) {
    await fuel.applyToFlight(cur, cur.flight_id); // corrected amounts follow through to the flight
  }
  res.json((await fuel.listReceipts(partnershipId)).find(x => x.id === r.id));
}));

router.delete('/receipts/:id', handle('DELETE /fuel/receipts', async (req, res) => {
  const r = await ownReceipt(await getPartnershipId(req.session.userId), req.params.id);
  await clearFlightCost(r.flight_id);
  await pool.query('DELETE FROM fuel_receipts WHERE id = $1', [r.id]);
  if (r.file_key) fs.promises.unlink(path.join(fuel.UPLOADS_DIR, r.file_key)).catch(() => {});
  res.json({ ok: true });
}));

// GET /api/fuel/summary?start=YYYY-MM-DD&end=YYYY-MM-DD — what's known about fuel so far: price
// paid (from flights with a fuel cost), by airport, and burn per hour from the Garmin data logs.
router.get('/summary', handle('GET /fuel/summary', async (req, res) => {
  const partnershipId = await getPartnershipId(req.session.userId);
  const start = /^\d{4}-\d{2}-\d{2}$/.test(req.query.start || '') ? req.query.start : '1900-01-01';
  const end = /^\d{4}-\d{2}-\d{2}$/.test(req.query.end || '') ? req.query.end : '2999-12-31';
  const [{ rows: [paid] }, { rows: byAirport }, { rows: [burn] }, { rows: [all] }, { rows: unmatched }, { rows: recent }] = await Promise.all([
    pool.query(`
      SELECT COUNT(*)::int AS flights, COALESCE(SUM(fuel_cost), 0)::float AS cost,
             COALESCE(SUM(fuel_added_gallons) FILTER (WHERE fuel_cost IS NOT NULL), 0)::float AS gallons
        FROM flights WHERE partnership_id = $1 AND fuel_cost IS NOT NULL AND flight_date BETWEEN $2 AND $3`, [partnershipId, start, end]),
    pool.query(`
      SELECT COALESCE(r.airport, '?') AS airport, MAX(r.vendor) AS vendor, COUNT(*)::int AS fills,
             SUM(r.gallons)::float AS gallons, (SUM(r.total) / NULLIF(SUM(r.gallons), 0))::float AS avg_price, -- incl. taxes & fees
             TO_CHAR(MAX(r.receipt_date), 'YYYY-MM-DD') AS last_date
        FROM fuel_receipts r
       WHERE r.partnership_id = $1 AND r.status IN ('matched', 'unmatched') AND r.total IS NOT NULL
         AND COALESCE(r.receipt_date, r.created_at::date) BETWEEN $2 AND $3
       GROUP BY 1 ORDER BY fills DESC, airport`, [partnershipId, start, end]),
    // Burn rate from the engine monitor: fuel used over engine-run hours of attached logs.
    pool.query(`
      SELECT COALESCE(SUM(g.fuel_used_gal), 0)::float AS gal,
             COALESCE(SUM(EXTRACT(EPOCH FROM (COALESCE(g.engine_off_at, g.ended_at) - COALESCE(g.engine_on_at, g.started_at))) / 3600), 0)::float AS hrs,
             COUNT(*)::int AS logs
        FROM garmin_data_logs g JOIN flights f ON f.id = g.flight_id
       WHERE f.partnership_id = $1 AND g.fuel_used_gal > 0 AND f.flight_date BETWEEN $2 AND $3`, [partnershipId, start, end]),
    pool.query(`
      SELECT COALESCE(SUM(fuel_added_gallons), 0)::float AS gallons_added, COALESCE(SUM(flight_time), 0)::float AS hours, COUNT(*)::int AS flights
        FROM flights WHERE partnership_id = $1 AND flight_date BETWEEN $2 AND $3`, [partnershipId, start, end]),
    pool.query(`SELECT COUNT(*)::int AS n FROM fuel_receipts WHERE partnership_id = $1 AND status IN ('unmatched', 'error')`, [partnershipId]),
    pool.query(`
      SELECT f.id, TO_CHAR(f.flight_date, 'YYYY-MM-DD') AS flight_date, f.route, f.fuel_added_gallons::float AS gallons,
             f.fuel_cost::float AS cost, f.fuel_price_per_gal::float AS price,
             (SELECT fr.id FROM fuel_receipts fr WHERE fr.flight_id = f.id LIMIT 1) AS receipt_id
        FROM flights f
       WHERE f.partnership_id = $1 AND f.fuel_added_gallons > 0 AND f.flight_date BETWEEN $2 AND $3
       ORDER BY f.flight_date DESC, f.created_at DESC`, [partnershipId, start, end]),
  ]);
  const avgPrice = paid.gallons > 0 ? paid.cost / paid.gallons : null;
  const gph = burn.hrs > 0 ? burn.gal / burn.hrs : null;
  res.json({
    start, end,
    priced_flights: paid.flights, priced_gallons: paid.gallons, priced_cost: paid.cost,
    avg_price: avgPrice, // what was actually paid per gallon, taxes and fees included
    gallons_added: all.gallons_added, hours: all.hours, flights: all.flights,
    burn_gph: gph, burn_logs: burn.logs,
    est_cost_per_hour: gph != null && avgPrice != null ? gph * avgPrice : null,
    by_airport: byAirport,
    needs_attention: unmatched[0].n,
    fills: recent,
  });
}));

module.exports = router;
