const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Anthropic = require('@anthropic-ai/sdk');
const { google } = require('googleapis');
const pool = require('../db');
const googleAuth = require('./googleAuth');
const googleDrive = require('./googleDrive');
const photoImage = require('./photoImage');
const { findMember, walk } = require('./foreflightEmail');

// Photos of the Garmin Aux → Databases page. Uploaded on Maintenance → Databases, or emailed by a
// member to the shared Gmail account: an emailed photo is read by Claude, and the Active cycle and
// expiration of each database (and the Standby cycle loaded for the next effective date) are
// applied, with each change logged in the update history against the photo. A Standby cycle
// becomes the Active one on its effective date (activateStandby), as it does in the aircraft.

const UPLOADS_DIR = process.env.UPLOADS_DIR || '/data/uploads';
const PHOTO_DIR = path.join(UPLOADS_DIR, 'maintenance', 'databases');
const TZ = process.env.APP_TIMEZONE || 'America/New_York';
const IMAGE_RE = /^image\/(jpeg|png|gif|webp|hei[cf])$/i;
const IMAGE_EXT = /\.(jpe?g|png|gif|webp|hei[cf])$/i;
const QUERY = 'has:attachment {filename:heic filename:heif filename:jpg filename:jpeg filename:png filename:webp filename:gif}';

async function logUpdate(db, partnershipId, userId, row, previousCycle, updatedOn, photoId, source = 'manual') {
  await db.query(`
    INSERT INTO avionics_database_updates
      (partnership_id, database_id, database_name, previous_cycle, cycle, expires_date, updated_on, photo_id, recorded_by, source)
    VALUES ($1,$2,$3,$4,$5,$6,COALESCE($7::date, CURRENT_DATE),$8,$9,$10)`,
    [partnershipId, row.id, row.name, previousCycle || null, row.cycle, row.expires_date || null,
     updatedOn || null, photoId || null, userId || null, source]);
}

// Store a photo (HEIC converted to JPEG) and copy it to Drive, named by date.
async function storePhoto({ partnershipId, userId, buffer, filename, mime, takenDate = null, msgId = null }) {
  takenDate = takenDate || await photoImage.takenDate(buffer, photoImage.isHeic(mime, filename));
  const img = await photoImage.toBrowserImage(buffer, filename, mime);
  const ext = (path.extname(img.filename || '') || '.jpg').toLowerCase();
  const storedName = `${crypto.randomUUID()}${ext}`;
  fs.mkdirSync(PHOTO_DIR, { recursive: true });
  fs.writeFileSync(path.join(PHOTO_DIR, storedName), img.buffer);
  const { rows: [photo] } = await pool.query(`
    INSERT INTO avionics_database_photos (partnership_id, filename, file_key, mime_type, taken_date, uploaded_by, msg_id)
    VALUES ($1, $2, $3, $4, COALESCE($5::date, CURRENT_DATE), $6, $7)
    RETURNING id, to_char(taken_date, 'YYYY-MM-DD') AS taken_date`,
    [partnershipId, img.filename || storedName, path.join('maintenance', 'databases', storedName),
     img.mime, takenDate, userId, msgId]);
  googleAuth.isConnected().then(async (connected) => {
    if (!connected) return;
    await googleDrive.ensureFolderStructure();
    const driveFileId = await googleDrive.uploadFile('databases', { name: `Databases ${photo.taken_date}${ext}`, mimeType: img.mime, buffer: img.buffer });
    await pool.query('UPDATE avionics_database_photos SET drive_file_id = $1 WHERE id = $2', [driveFileId, photo.id]);
  }).catch(err => console.error(`Drive sync failed for database photo ${photo.id}:`, err.message));
  return { ...photo, buffer: img.buffer, mime: img.mime };
}

const PROMPT = (names) => `This is a photo a pilot sent in. If it shows a Garmin avionics "Databases" page (e.g. Aux – Databases
or System Databases, with Standby/Active columns), read every database row. The aircraft's databases are tracked
under these names: ${names.map(n => JSON.stringify(n)).join(', ')}. For each row, use the tracked name it corresponds
to (e.g. "ChartView" → a tracked "ChartView (Jeppesen)"), or the name as shown if none corresponds.
Dates like 24-DEC-26 become 2026-12-24. "N/A" or "None" → null.
Respond with ONLY a JSON object, no other text:
{"is_database_page": true|false,
 "databases": [{"name": "...", "active_cycle": "..." or null, "active_expires": "YYYY-MM-DD" or null,
                "standby_cycle": "..." or null, "standby_effective": "YYYY-MM-DD" or null}]}`;

async function readPhoto(buffer, mime, filename, names) {
  if (!process.env.ANTHROPIC_API_KEY) throw new Error('Photo reading is not configured');
  const msg = await new Anthropic().messages.create({
    model: 'claude-sonnet-5-5', max_tokens: 2048,
    messages: [{ role: 'user', content: [
      { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: (await photoImage.forReading(buffer, mime, filename)).toString('base64') } },
      { type: 'text', text: PROMPT(names) },
    ] }],
  });
  const raw = (msg.content.find(b => b.type === 'text')?.text ?? '').trim();
  const m = raw.match(/\{[\s\S]*\}/);
  return JSON.parse(m ? m[0] : raw);
}

const isoDate = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v || '') ? v : null;
const cycleOf = (v) => (v && !/^(none|n\/a)$/i.test(String(v).trim())) ? String(v).trim() : null;

// Apply what the photo shows. A changed Active cycle is logged in the history (dated the day the
// photo was taken); the expiration follows the photo. Databases not tracked here are ignored.
async function applyReading(partnershipId, userId, photo, reading) {
  const client = await pool.connect();
  const changes = [];
  try {
    await client.query('BEGIN');
    for (const r of reading.databases || []) {
      const name = String(r.name || '').trim();
      const active = cycleOf(r.active_cycle);
      if (!name || !active) continue;
      const expires = isoDate(r.active_expires);
      // Only a Standby cycle waiting to take over counts: the page also keeps old cycles in the
      // Standby column (an earlier date, or N/A), which must never be activated.
      let effective = isoDate(r.standby_effective);
      let standby = cycleOf(r.standby_cycle);
      if (!standby || standby === active || !effective || effective < photo.taken_date) { standby = null; effective = null; }
      const { rows: [cur] } = await client.query(
        `SELECT id, name, cycle, to_char(expires_date, 'YYYY-MM-DD') AS expires_date, standby_cycle,
                to_char(standby_effective, 'YYYY-MM-DD') AS standby_effective
           FROM avionics_databases WHERE partnership_id = $1 AND lower(name) = lower($2) FOR UPDATE`, [partnershipId, name]);
      // Only databases tracked here are updated (one removed on purpose, e.g. a dropped subscription, stays off).
      if (!cur) continue;
      if (cur.cycle !== active) {
        const { rows: [row] } = await client.query(
          `UPDATE avionics_databases SET cycle = $2, expires_date = $3, standby_cycle = $4, standby_effective = $5, updated_at = NOW()
            WHERE id = $1 RETURNING id, name, cycle, expires_date`, [cur.id, active, expires, standby, effective]);
        await logUpdate(client, partnershipId, userId, row, cur.cycle, photo.taken_date, photo.id, 'photo');
        changes.push(`${name} ${cur.cycle ?? '—'} → ${active}`);
      } else {
        // Same Active cycle: an expiration shown as N/A leaves the one on file alone.
        const exp = expires ?? cur.expires_date;
        if (exp !== cur.expires_date || standby !== cur.standby_cycle || effective !== cur.standby_effective) {
          await client.query(
            `UPDATE avionics_databases SET expires_date = $2, standby_cycle = $3, standby_effective = $4, updated_at = NOW() WHERE id = $1`,
            [cur.id, exp, standby, effective]);
        }
        if (exp !== cur.expires_date) changes.push(`${name} expires ${exp ?? 'never'}`);
      }
      if (standby && standby !== cur.standby_cycle) changes.push(`${name} standby ${standby}${effective ? ` (effective ${effective})` : ''}`);
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  await activateStandby(partnershipId);
  return changes;
}

// On its effective date a Standby cycle becomes the Active one; it expires cycle_days later
// (left blank if the cycle length isn't known — the next photo sets it).
async function activateStandby(partnershipId) {
  const { rows } = await pool.query(
    `UPDATE avionics_databases d
        SET cycle = d.standby_cycle,
            expires_date = CASE WHEN d.cycle_days IS NOT NULL THEN d.standby_effective + d.cycle_days END,
            standby_cycle = NULL, standby_effective = NULL, updated_at = NOW()
       FROM (SELECT id, cycle AS previous_cycle, standby_effective AS effective FROM avionics_databases
              WHERE partnership_id = $1 AND standby_cycle IS NOT NULL AND standby_effective IS NOT NULL
                AND standby_effective <= (NOW() AT TIME ZONE $2)::date FOR UPDATE) p
      WHERE d.id = p.id
      RETURNING d.id, d.name, d.cycle, d.expires_date, p.previous_cycle, to_char(p.effective, 'YYYY-MM-DD') AS effective`,
    [partnershipId, TZ]);
  for (const r of rows) await logUpdate(pool, partnershipId, null, r, r.previous_cycle, r.effective, null, 'standby');
  return rows.length;
}

async function logResult(msgId, userId, status, detail) {
  await pool.query(
    `INSERT INTO database_email_imports (msg_id, user_id, status, detail) VALUES ($1, $2, $3, $4)
     ON CONFLICT (msg_id) DO UPDATE SET user_id = EXCLUDED.user_id, status = EXCLUDED.status, detail = EXCLUDED.detail, created_at = NOW()`,
    [msgId, userId, status, detail]);
  console.log(`[database-email] ${msgId}: ${status}${detail ? ` — ${detail}` : ''}`);
}

// The email's date in local time, for a photo with no EXIF date.
const emailDate = (msg) => new Date(Number(msg.internalDate)).toLocaleDateString('en-CA', { timeZone: TZ });

// Member emails with a picture attached: each picture is read; one showing the Databases page is
// kept and applied. Everything else (fuel receipts, squawk photos…) is left alone.
async function pollEmails(days = 14) {
  if (!process.env.ANTHROPIC_API_KEY || !(await googleAuth.isConnected())) return { skipped: true };
  const { rows: [p] } = await pool.query('SELECT id FROM partnerships LIMIT 1');
  if (!p) return { skipped: true };
  const gmail = google.gmail({ version: 'v1', auth: await googleAuth.getAuthorizedOAuth2Client() });
  const { data } = await gmail.users.messages.list({ userId: 'me', q: `${QUERY} newer_than:${days}d`, maxResults: 50 });
  const ids = (data.messages || []).map(m => m.id);
  if (!ids.length) return { imported: 0 };
  const { rows: seen } = await pool.query(
    `SELECT msg_id FROM database_email_imports WHERE msg_id = ANY($1)
     UNION SELECT msg_id FROM fuel_receipts WHERE msg_id = ANY($1) AND status <> 'not_fuel'`, [ids]);
  const done = new Set(seen.map(r => r.msg_id));
  const { rows: tracked } = await pool.query('SELECT name FROM avionics_databases WHERE partnership_id = $1 ORDER BY sort_order', [p.id]);
  let imported = 0;
  for (const id of ids.filter(i => !done.has(i)).reverse()) {
    let member = null;
    try {
      const { data: msg } = await gmail.users.messages.get({ userId: 'me', id, format: 'full' });
      member = await findMember(p.id, msg.payload, '');
      if (!member) { await logResult(id, null, 'skipped', 'not from a member'); continue; }
      const parts = [];
      walk(msg.payload, part => {
        if (part.filename && (part.body?.attachmentId || part.body?.data) &&
            (IMAGE_RE.test(part.mimeType) || IMAGE_EXT.test(part.filename))) parts.push(part);
      });
      const results = [];
      for (const part of parts) {
        const raw = part.body.attachmentId
          ? Buffer.from((await gmail.users.messages.attachments.get({ userId: 'me', messageId: id, id: part.body.attachmentId })).data.data, 'base64url')
          : Buffer.from(part.body.data, 'base64url');
        const mime = photoImage.isHeic(part.mimeType, part.filename) ? 'image/heic' : part.mimeType.toLowerCase();
        const reading = await readPhoto(raw, mime, part.filename, tracked.map(t => t.name));
        if (!reading.is_database_page) continue;
        const photo = await storePhoto({
          partnershipId: p.id, userId: member.id, buffer: raw, filename: part.filename, mime,
          takenDate: (await photoImage.takenDate(raw, mime === 'image/heic')) || emailDate(msg), msgId: results.length ? null : id,
        });
        const changes = await applyReading(p.id, member.id, photo, reading);
        results.push(changes.length ? changes.join('; ') : 'no changes');
      }
      if (results.length) { imported++; await logResult(id, member.id, 'imported', results.join(' | ')); }
      else await logResult(id, member.id, 'not_database', `${parts.length} picture(s), none of the Databases page`);
    } catch (err) {
      console.error(`[database-email] ${id} failed:`, err.message);
      await logResult(id, member?.id ?? null, 'error', err.message.slice(0, 300)).catch(() => {});
    }
  }
  return { imported };
}

module.exports = { logUpdate, storePhoto, readPhoto, applyReading, activateStandby, pollEmails };
