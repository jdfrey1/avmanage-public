const pool = require('../db');

// The aircraft's integrated avionics system: name, System ID and software version.

async function get(partnershipId) {
  const { rows: [r] } = await pool.query(
    `SELECT avionics_system AS system, avionics_system_id AS system_id, avionics_software_version AS software_version
       FROM partnerships WHERE id = $1`, [partnershipId]);
  return r || { system: null, system_id: null, software_version: null };
}

async function save(partnershipId, { system, system_id, software_version }) {
  const clean = (v) => (typeof v === 'string' && v.trim()) || null;
  await pool.query(
    `UPDATE partnerships SET avionics_system = $2, avionics_system_id = $3, avionics_software_version = $4 WHERE id = $1`,
    [partnershipId, clean(system), clean(system_id), clean(software_version)]);
  return get(partnershipId);
}

// A short reference block for the chats, or '' when nothing is recorded.
async function chatContext(partnershipId) {
  const s = await get(partnershipId);
  if (!s.system && !s.system_id && !s.software_version) return '';
  return 'AVIONICS SYSTEM (from Maintenance → Databases)\n' +
    `System: ${s.system || 'not recorded'}\n` +
    `System ID: ${s.system_id || 'not recorded'}\n` +
    `System software version: ${s.software_version || 'not recorded'}`;
}

module.exports = { get, save, chatContext };
