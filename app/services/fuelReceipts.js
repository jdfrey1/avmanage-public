const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Anthropic = require('@anthropic-ai/sdk');
const { google } = require('googleapis');
const pool = require('../db');
const googleAuth = require('./googleAuth');
const { findMember, walk } = require('./foreflightEmail');

// Fuel receipts → fuel cost per flight. A member forwards a fuel receipt (PDF, photo, or the
// FBO's email itself) to the shared Gmail account, or attaches one on a flight. Claude reads the
// date, airport, gallons, price and total; the receipt is stored and matched to the flight the
// fuel was bought on (by gallons added, date and airport), and that flight's fuel cost is set.
// Fuel receipts are never posted to the ledger.

const UPLOADS_DIR = process.env.UPLOADS_DIR || '/data/uploads';
const FUEL_DIR = path.join(UPLOADS_DIR, 'fuel');
const DAY = 86400000;

const PROMPT = `This is a document a pilot sent in, possibly an aviation fuel receipt or invoice.
If it is a receipt/invoice for aircraft fuel (100LL, avgas, Jet A, UL94…), extract the fuel purchase.
Respond with ONLY a JSON object, no other text:
{"is_fuel_receipt": true|false, "date": "YYYY-MM-DD" or null,
 "airport": "ICAO or FAA identifier: as printed, or if none is printed, the identifier of the airport named by the receipt's airport/FBO name and address when you are confident which airport it is (e.g. Phoenix Sky Harbor International, Phoenix AZ → KPHX); else null",
 "vendor": "FBO / seller name or null", "fuel_type": "e.g. 100LL or null", "gallons": number or null,
 "price_per_gal": number or null, "total": number or null (amount charged for the fuel including its taxes/fees)}`;

// One identifier per airport: a 3-letter FAA code (BIV) becomes its ICAO form (KBIV); codes with
// digits (8D4) have no ICAO form and stay as they are.
function normalizeAirport(a) {
  const c = a ? String(a).toUpperCase().trim() : '';
  if (!c) return null;
  return /^[A-Z]{3}$/.test(c) ? `K${c}` : c;
}

const num = (v) => v == null || v === '' || isNaN(Number(v)) ? null : Number(v);

async function extract({ buffer, mime, text }) {
  if (!process.env.ANTHROPIC_API_KEY) throw new Error('Fuel receipt reading is not configured');
  const content = [];
  if (buffer && mime === 'application/pdf') {
    content.push({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: buffer.toString('base64') } });
  } else if (buffer && /^image\/(jpeg|png|gif|webp)$/.test(mime)) {
    content.push({ type: 'image', source: { type: 'base64', media_type: mime, data: buffer.toString('base64') } });
  }
  if (text) content.push({ type: 'text', text: `Email text:\n${text.slice(0, 20000)}` });
  if (!content.length) throw new Error('Nothing to read');
  content.push({ type: 'text', text: PROMPT });
  const msg = await new Anthropic().messages.create({ model: 'claude-sonnet-5-5', max_tokens: 1024, messages: [{ role: 'user', content }] });
  const raw = (msg.content.find(b => b.type === 'text')?.text ?? '').trim();
  const m = raw.match(/\{[\s\S]*\}/);
  const r = JSON.parse(m ? m[0] : raw);
  let gallons = num(r.gallons), price = num(r.price_per_gal), total = num(r.total);
  if (total == null && gallons && price) total = +(gallons * price).toFixed(2);
  if (price == null && gallons && total) price = +(total / gallons).toFixed(3);
  return {
    is_fuel: !!r.is_fuel_receipt,
    receipt_date: /^\d{4}-\d{2}-\d{2}$/.test(r.date || '') ? r.date : null,
    airport: normalizeAirport(r.airport),
    vendor: r.vendor || null, fuel_type: r.fuel_type || null, gallons, price_per_gal: price, total,
  };
}

// The flight this fuel was bought on: gallons added that match, on or around the receipt date, with
// the airport in the route. Returns null unless one flight is clearly the best match.
async function findFlight(partnershipId, r) {
  if (!r.receipt_date) return null;
  const { rows } = await pool.query(
    `SELECT id, TO_CHAR(flight_date, 'YYYY-MM-DD') AS d, route, fuel_added_gallons::float AS added
       FROM flights
      WHERE partnership_id = $1 AND flight_date BETWEEN $2::date - 1 AND $2::date + 2
        AND NOT EXISTS (SELECT 1 FROM fuel_receipts fr WHERE fr.flight_id = flights.id)`,
    [partnershipId, r.receipt_date]);
  const code = r.airport?.replace(/^K(?=[A-Z0-9]{3}$)/, '');
  const scored = rows.map(f => {
    let score = 0;
    if (f.d === r.receipt_date) score += 2;
    if (code && new RegExp(`(^|[^A-Z0-9])K?${code}([^A-Z0-9]|$)`, 'i').test(f.route || '')) score += 2;
    if (r.gallons && f.added != null) score += Math.abs(f.added - r.gallons) <= 1.5 ? 4 : -2;
    return { ...f, score };
  }).sort((a, b) => b.score - a.score);
  const [best, next] = scored;
  if (!best || best.score < 3 || (next && next.score === best.score)) return null;
  return best.id;
}

// Set a flight's fuel cost from a receipt (and the gallons added, if the flight didn't have them).
// The flight's $/gal is what was actually paid — the total with taxes and fees over the gallons.
async function applyToFlight(receipt, flightId) {
  const paid = receipt.total != null && receipt.gallons > 0 ? +(receipt.total / receipt.gallons).toFixed(3) : receipt.price_per_gal;
  await pool.query(
    `UPDATE flights SET fuel_cost = COALESCE($2, fuel_cost), fuel_price_per_gal = COALESCE($3, fuel_price_per_gal),
            fuel_added_gallons = COALESCE(fuel_added_gallons, $4)
      WHERE id = $1`,
    [flightId, receipt.total, paid, receipt.gallons]);
  await pool.query(`UPDATE fuel_receipts SET flight_id = $2, status = 'matched' WHERE id = $1`, [receipt.id, flightId]);
}

// Unmatched receipts from the last 60 days, tried again: the flight is often logged after the
// receipt was forwarded. Receipts detached by hand (auto_match false) are skipped.
async function matchUnmatched(partnershipId) {
  const { rows } = await pool.query(
    `SELECT id, TO_CHAR(receipt_date, 'YYYY-MM-DD') AS receipt_date, airport, gallons::float, price_per_gal::float, total::float
       FROM fuel_receipts
      WHERE partnership_id = $1 AND status = 'unmatched' AND auto_match AND flight_id IS NULL
        AND receipt_date >= CURRENT_DATE - 60
      ORDER BY receipt_date`, [partnershipId]);
  let matched = 0;
  for (const r of rows) {
    const target = await findFlight(partnershipId, r);
    if (target) { await applyToFlight(r, target); matched++; console.log(`[fuel] receipt ${r.id} matched to flight ${target}`); }
  }
  return matched;
}

const RCOLS = `id, flight_id, source, filename, mime_type, TO_CHAR(receipt_date, 'YYYY-MM-DD') AS receipt_date, airport, vendor,
  gallons::float, price_per_gal::float, total::float, status, detail, created_at, file_key IS NOT NULL AS has_file`;

// Store, read and match one receipt. flightId: attach to this flight regardless of matching.
async function storeReceipt({ partnershipId, userId, source, msgId = null, buffer = null, filename = null, mime = null, text = null, flightId = null }) {
  let fileKey = null;
  if (buffer) {
    fs.mkdirSync(FUEL_DIR, { recursive: true });
    const ext = path.extname(filename || '') || (mime === 'application/pdf' ? '.pdf' : mime?.startsWith('image/') ? '.' + mime.split('/')[1] : '.bin');
    fileKey = path.join('fuel', `${crypto.randomUUID()}${ext}`);
    fs.writeFileSync(path.join(UPLOADS_DIR, fileKey), buffer);
  }
  let r, status, detail = null;
  try {
    r = await extract({ buffer, mime, text });
    status = r.is_fuel || flightId ? 'unmatched' : 'not_fuel';
    if (r.fuel_type) detail = r.fuel_type;
  } catch (err) {
    r = {}; status = 'error'; detail = err.message;
  }
  const { rows: [row] } = await pool.query(
    `INSERT INTO fuel_receipts (partnership_id, source, msg_id, submitted_by, file_key, filename, mime_type,
       receipt_date, airport, vendor, gallons, price_per_gal, total, status, detail)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
     ON CONFLICT (msg_id) DO NOTHING RETURNING ${RCOLS}`,
    [partnershipId, source, msgId, userId, fileKey, filename, mime, r.receipt_date ?? null, r.airport ?? null, r.vendor ?? null,
     r.gallons ?? null, r.price_per_gal ?? null, r.total ?? null, status, detail]);
  if (!row) return null;
  if (status === 'unmatched') {
    const target = flightId || await findFlight(partnershipId, row);
    if (target) { await applyToFlight(row, target); row.flight_id = target; row.status = 'matched'; }
  }
  return row;
}

async function listReceipts(partnershipId) {
  const { rows } = await pool.query(
    `SELECT r.id, r.flight_id, r.source, r.filename, r.mime_type, TO_CHAR(r.receipt_date, 'YYYY-MM-DD') AS receipt_date,
            r.airport, r.vendor, r.gallons::float, r.price_per_gal::float, r.total::float, r.status, r.detail, r.created_at,
            r.file_key IS NOT NULL AS has_file,
            TO_CHAR(f.flight_date, 'YYYY-MM-DD') AS flight_date, f.route, u.name AS pilot, f.pilot_id
       FROM fuel_receipts r LEFT JOIN flights f ON f.id = r.flight_id LEFT JOIN users u ON u.id = f.pilot_id
      WHERE r.partnership_id = $1 AND r.status <> 'not_fuel'
      ORDER BY r.receipt_date DESC NULLS FIRST, r.created_at DESC`, [partnershipId]);
  return rows;
}

// ── Email ─────────────────────────────────────────────────────────────────────────────────
const QUERY = '(fuel OR avgas OR 100LL OR "100 LL" OR gallons) -filename:csv';

function bodyText(payload) {
  const out = [];
  walk(payload, p => {
    if (p.body?.data && (p.mimeType === 'text/plain' || p.mimeType === 'text/html')) {
      out.push(Buffer.from(p.body.data, 'base64url').toString('utf8')
        .replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+\n/g, '\n'));
    }
  });
  return out.join('\n').replace(/[ \t]{2,}/g, ' ').trim();
}

async function pollEmails(days = 14) {
  if (!process.env.ANTHROPIC_API_KEY || !(await googleAuth.isConnected())) return { skipped: true };
  const { rows: [p] } = await pool.query('SELECT id FROM partnerships LIMIT 1');
  if (!p) return { skipped: true };
  await matchUnmatched(p.id).catch(err => console.error('[fuel] re-match failed:', err.message));
  const gmail = google.gmail({ version: 'v1', auth: await googleAuth.getAuthorizedOAuth2Client() });
  const { data } = await gmail.users.messages.list({ userId: 'me', q: `${QUERY} newer_than:${days}d`, maxResults: 50 });
  const ids = (data.messages || []).map(m => m.id);
  if (!ids.length) return { imported: 0 };
  const { rows: seen } = await pool.query('SELECT msg_id FROM fuel_receipts WHERE msg_id = ANY($1)', [ids]);
  const done = new Set(seen.map(r => r.msg_id));
  let imported = 0;
  for (const id of ids.filter(i => !done.has(i)).reverse()) {
    try {
      const { data: msg } = await gmail.users.messages.get({ userId: 'me', id, format: 'full' });
      // Only receipts a member sent in (also keeps the app's own update emails out).
      const member = await findMember(p.id, msg.payload, '');
      if (!member) continue;
      let file = null;
      const parts = [];
      walk(msg.payload, part => {
        if (part.filename && (part.body?.attachmentId || part.body?.data) &&
            (/pdf$/i.test(part.mimeType) || /^image\/(jpeg|png|gif|webp)$/i.test(part.mimeType))) parts.push(part);
      });
      if (parts[0]) {
        const part = parts[0];
        const buffer = part.body.attachmentId
          ? Buffer.from((await gmail.users.messages.attachments.get({ userId: 'me', messageId: id, id: part.body.attachmentId })).data.data, 'base64url')
          : Buffer.from(part.body.data, 'base64url');
        file = { buffer, filename: part.filename, mime: part.mimeType.toLowerCase() };
      }
      const row = await storeReceipt({
        partnershipId: p.id, userId: member.id, source: 'email', msgId: id,
        buffer: file?.buffer, filename: file?.filename, mime: file?.mime, text: bodyText(msg.payload),
      });
      if (row && row.status !== 'not_fuel') imported++;
      console.log(`[fuel-email] ${id}: ${row?.status ?? 'seen'}${row?.total != null ? ` $${row.total}` : ''}`);
    } catch (err) {
      console.error(`[fuel-email] ${id} failed:`, err.message);
    }
  }
  return { imported };
}

module.exports = { normalizeAirport, storeReceipt, listReceipts, applyToFlight, findFlight, matchUnmatched, pollEmails, RCOLS, UPLOADS_DIR };
