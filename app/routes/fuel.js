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
    await pool.query(`UPDATE fuel_receipts SET flight_id = NULL, status = 'unmatched', auto_match = false WHERE flight_id = $1`, [flightId]);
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
      await pool.query(`UPDATE fuel_receipts SET flight_id = NULL, status = 'unmatched', auto_match = false WHERE flight_id = $1 AND id <> $2`, [b.flight_id, r.id]);
      await fuel.applyToFlight(cur, b.flight_id);
    } else {
      await pool.query(`UPDATE fuel_receipts SET flight_id = NULL, status = 'unmatched', auto_match = false WHERE id = $1`, [r.id]);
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
// paid (from flights with a fuel cost), by airport, and fuel burned per Hobbs hour, flight hour and
// nautical mile from the Garmin data logs.
router.get('/summary', handle('GET /fuel/summary', async (req, res) => {
  const partnershipId = await getPartnershipId(req.session.userId);
  const start = /^\d{4}-\d{2}-\d{2}$/.test(req.query.start || '') ? req.query.start : '1900-01-01';
  const end = /^\d{4}-\d{2}-\d{2}$/.test(req.query.end || '') ? req.query.end : '2999-12-31';
  const [{ rows: [paid] }, { rows: byAirport }, { rows: burned }, { rows: [all] }, { rows: unmatched }, { rows: recent }, { rows: byPilot }] = await Promise.all([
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
    // Fuel actually burned (Garmin engine-monitor logs) and airborne track distance, per flight.
    pool.query(`
      WITH g AS (
        SELECT flight_id, SUM(fuel_used_gal)::float AS gal,
               CASE WHEN BOOL_AND(stats ? 'track_nm' AND stats->>'track_nm' IS NOT NULL)
                    THEN SUM((stats->>'track_nm')::numeric)::float END AS nm
          FROM garmin_data_logs WHERE flight_id IS NOT NULL AND fuel_used_gal > 0 GROUP BY flight_id)
      SELECT f.id, TO_CHAR(f.flight_date, 'YYYY-MM-DD') AS flight_date, f.route, u.name AS pilot, f.pilot_id,
             f.tach_time::float AS hobbs, f.flight_time::float AS flight_hrs, g.gal, g.nm
        FROM flights f JOIN g ON g.flight_id = f.id LEFT JOIN users u ON u.id = f.pilot_id
       WHERE f.partnership_id = $1 AND f.flight_date BETWEEN $2 AND $3
       ORDER BY f.flight_date DESC, f.created_at DESC`, [partnershipId, start, end]),
    pool.query(`
      SELECT COALESCE(SUM(fuel_added_gallons), 0)::float AS gallons_added, COALESCE(SUM(flight_time), 0)::float AS hours, COUNT(*)::int AS flights
        FROM flights WHERE partnership_id = $1 AND flight_date BETWEEN $2 AND $3`, [partnershipId, start, end]),
    pool.query(`SELECT COUNT(*)::int AS n FROM fuel_receipts WHERE partnership_id = $1 AND status IN ('unmatched', 'error')`, [partnershipId]),
    pool.query(`
      SELECT f.id, TO_CHAR(f.flight_date, 'YYYY-MM-DD') AS flight_date, f.route, u.name AS pilot, f.pilot_id, f.fuel_added_gallons::float AS gallons,
             f.fuel_cost::float AS cost, f.fuel_price_per_gal::float AS price,
             (SELECT fr.id FROM fuel_receipts fr WHERE fr.flight_id = f.id LIMIT 1) AS receipt_id
        FROM flights f LEFT JOIN users u ON u.id = f.pilot_id
       WHERE f.partnership_id = $1 AND f.fuel_added_gallons > 0 AND f.flight_date BETWEEN $2 AND $3
       ORDER BY f.flight_date DESC, f.created_at DESC`, [partnershipId, start, end]),
    // Fuel by the member each flight is logged under, to understand usage: gallons burned (Garmin
    // logs), total paid and average price paid per gallon (receipts / costs on flights; taxes and
    // fees included).
    pool.query(`
      WITH g AS (SELECT flight_id, SUM(fuel_used_gal) AS gal FROM garmin_data_logs
                  WHERE flight_id IS NOT NULL AND fuel_used_gal > 0 GROUP BY flight_id)
      SELECT u.name AS pilot, f.pilot_id, COUNT(*)::int AS flights, COALESCE(SUM(f.tach_time), 0)::float AS hobbs,
             SUM(g.gal)::float AS gal_burned,
             COALESCE(SUM(f.fuel_cost), 0)::float AS paid,
             (SUM(f.fuel_cost) / NULLIF(SUM(f.fuel_added_gallons) FILTER (WHERE f.fuel_cost IS NOT NULL), 0))::float AS avg_price
        FROM flights f LEFT JOIN users u ON u.id = f.pilot_id LEFT JOIN g ON g.flight_id = f.id
       WHERE f.partnership_id = $1 AND f.flight_date BETWEEN $2 AND $3
       GROUP BY u.name, f.pilot_id ORDER BY u.name`, [partnershipId, start, end]),
  ]);
  const avgPrice = paid.gallons > 0 ? paid.cost / paid.gallons : null;
  // Fuel cost is estimated as gallons burned × the average price paid (taxes and fees included):
  // the period's average, or the all-time average when no receipts fall in the period.
  let price = avgPrice, priceBasis = 'period';
  if (price == null) {
    const { rows: [a] } = await pool.query(
      `SELECT (SUM(fuel_cost) / NULLIF(SUM(fuel_added_gallons), 0))::float AS p FROM flights
        WHERE partnership_id = $1 AND fuel_cost IS NOT NULL`, [partnershipId]);
    price = a.p; priceBasis = 'all-time';
  }
  const sum = (rows, k) => rows.reduce((t, r) => t + (r[k] || 0), 0);
  const div = (a, b) => (b > 0 ? a / b : null);
  const mul = (a) => (a != null && price != null ? a * price : null);
  // Each rate only counts flights that have its denominator (Hobbs, flight time, track distance).
  const having = (k) => burned.filter(r => r[k] > 0);
  const [wh, wf, wn] = [having('hobbs'), having('flight_hrs'), having('nm')];
  const t = { gal: sum(burned, 'gal'), hobbs: sum(wh, 'hobbs'), flight_hrs: sum(wf, 'flight_hrs'), nm: sum(wn, 'nm'),
              hobbs_gal: sum(wh, 'gal'), flight_gal: sum(wf, 'gal'), nm_gal: sum(wn, 'gal') };
  const economics = {
    flights: burned.length, price, price_basis: priceBasis,
    gallons: t.gal, hobbs: t.hobbs, flight_hrs: t.flight_hrs, nm: t.nm,
    cost: mul(t.gal),
    gph_hobbs: div(t.hobbs_gal, t.hobbs), gph_flight: div(t.flight_gal, t.flight_hrs), nm_per_gal: div(t.nm, t.nm_gal),
    per_hobbs: mul(div(t.hobbs_gal, t.hobbs)), per_flight_hr: mul(div(t.flight_gal, t.flight_hrs)), per_nm: mul(div(t.nm_gal, t.nm)),
  };
  const byFlight = burned.map(r => ({
    ...r, cost: mul(r.gal),
    per_hobbs: mul(div(r.gal, r.hobbs)), per_flight_hr: mul(div(r.gal, r.flight_hrs)), per_nm: mul(div(r.gal, r.nm)),
  }));
  res.json({
    start, end,
    priced_flights: paid.flights, priced_gallons: paid.gallons, priced_cost: paid.cost,
    avg_price: avgPrice, // what was actually paid per gallon, taxes and fees included
    gallons_added: all.gallons_added, hours: all.hours, flights: all.flights,
    economics, by_flight: byFlight,
    by_airport: byAirport,
    by_pilot: byPilot,
    needs_attention: unmatched[0].n,
    fills: recent,
  });
}));

module.exports = router;
