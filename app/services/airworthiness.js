const pool = require('../db');
const reports = require('./reports');
const { getAdItems } = require('./adCompliance');

// "Is the aircraft legal and ready?" in one place (Dashboard → Airworthiness). Pulls together
// what's tracked elsewhere: major squawks, the required inspections (annual, ELT, transponder /
// pitot-static), registration, insurance, recurring ADs, hour-based items, the Navigation
// database, and everything else on the Tracking list.
//
// Each row: { key, label, state: 'ok' | 'caution' | 'grounded', detail, link }.
// 'grounded' means not airworthy (a major squawk, an overdue required inspection or AD, expired
// registration or insurance). 'caution' is due soon, or overdue but not a legal requirement
// (e.g. an oil change, the Navigation database for IFR).

const REQUIRED = [
  { key: 'annual', label: 'Annual', re: /\bannual\b/i },
  { key: 'elt', label: 'ELT inspection', re: /\bELT\b.*inspection|91\.207/i },
  { key: 'transponder', label: 'Transponder / static', re: /transponder|91\.41[13]/i },
];

const daysText = (d) => d === 0 ? 'today' : d < 0 ? `${-d}d overdue` : `${d}d left`;
const fmt = (ymd) => new Date(ymd + 'T12:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });

function inspectionRow(key, label, item, { required }) {
  if (!item) return { key, label, state: 'caution', detail: 'Not tracked — add it on the Tracking tab', link: '/maintenance?tab=tracking' };
  if (!item.due_date) return { key, label, state: 'caution', detail: 'No due date set', link: '/maintenance?tab=tracking' };
  const state = item.status === 'overdue' ? (required ? 'grounded' : 'caution') : item.status === 'due_soon' ? 'caution' : 'ok';
  return { key, label, state, detail: `${daysText(item.days_until)} · ${fmt(item.due_date)}`, link: '/maintenance?tab=tracking' };
}

async function getAirworthiness(partnershipId) {
  const [{ rows: squawks }, inspections, hours, ads, { rows: [p] }] = await Promise.all([
    pool.query(`SELECT severity, description FROM squawks WHERE partnership_id = $1 AND status <> 'resolved'`, [partnershipId]),
    reports.getInspections(partnershipId),
    reports.getHourIntervals(partnershipId),
    getAdItems(partnershipId),
    pool.query(`SELECT TO_CHAR(insurance_expires_date, 'YYYY-MM-DD') AS d, (insurance_expires_date - CURRENT_DATE) AS days
                  FROM partnerships WHERE id = $1`, [partnershipId]),
  ]);
  const rows = [];
  const used = new Set();

  // Squawks: any open major squawk grounds the aircraft.
  const major = squawks.filter(s => s.severity === 'major');
  const minor = squawks.length - major.length;
  rows.push({
    key: 'squawks', label: 'Squawks', link: '/maintenance',
    state: major.length ? 'grounded' : 'ok',
    detail: major.length ? `${major.length} major open · ${major[0].description}`
      : minor ? `No major · ${minor} minor open` : 'None open',
  });

  for (const r of REQUIRED) {
    const item = inspections.find(i => i.source !== 'database' && r.re.test(i.title));
    if (item) used.add(item.id);
    rows.push(inspectionRow(r.key, r.label, item, { required: true }));
  }

  // Registration (3-year, now 7-year): expired registration grounds the aircraft.
  const reg = inspections.find(i => /registration/i.test(i.title));
  if (reg) used.add(reg.id);
  rows.push(reg?.due_date ? inspectionRow('registration', 'Registration', reg, { required: true })
    : { key: 'registration', label: 'Registration', state: 'caution', detail: 'No expiration date set', link: '/maintenance?tab=tracking' });

  // Insurance: the partnership's policy end date (Settings), not a legal requirement but the
  // lease and the partners' agreement need it.
  const ins = inspections.find(i => /insurance/i.test(i.title));
  if (ins) used.add(ins.id);
  rows.push(p?.d
    ? { key: 'insurance', label: 'Insurance', link: '/settings?open=aircraft',
        state: p.days < 0 ? 'grounded' : p.days <= (ins?.warn_days ?? 30) ? 'caution' : 'ok',
        detail: p.days < 0 ? `Expired ${-p.days}d ago · ${fmt(p.d)}` : `${daysText(p.days)} · ${fmt(p.d)}` }
    : { key: 'insurance', label: 'Insurance', state: 'caution', detail: 'No end date set', link: '/settings?open=aircraft' });

  // Recurring ADs complied with and coming due again (by hours or date). Overdue = grounded.
  const current = hours.current_hours;
  const adDue = ads.items.filter(a => a.status === 'complied' && (a.next_due_hours != null || a.next_due_date))
    .map(a => {
      const hrsLeft = a.next_due_hours != null && current != null ? +(a.next_due_hours - current).toFixed(1) : null;
      const daysLeft = a.next_due_date ? Math.round((new Date(a.next_due_date + 'T12:00:00') - Date.now()) / 86400000) : null;
      return { ...a, hrsLeft, daysLeft };
    });
  const adOverdue = adDue.filter(a => (a.hrsLeft != null && a.hrsLeft < 0) || (a.daysLeft != null && a.daysLeft < 0));
  const adNext = [...adDue].sort((a, b) => (a.hrsLeft ?? Infinity) - (b.hrsLeft ?? Infinity))[0];
  rows.push({
    key: 'ads', label: 'Recurring ADs', link: '/maintenance?tab=logbook&lb=ad_sb_compliance',
    state: adOverdue.length ? 'grounded' : adDue.some(a => (a.hrsLeft != null && a.hrsLeft <= 25) || (a.daysLeft != null && a.daysLeft <= 30)) ? 'caution' : 'ok',
    detail: adOverdue.length ? `Overdue: AD ${adOverdue.map(a => a.number).join(', ')}`
      : adNext ? `Next: AD ${adNext.number}${adNext.hrsLeft != null ? ` · ${adNext.hrsLeft} hrs left` : ''}${adNext.daysLeft != null ? ` · ${daysText(adNext.daysLeft)}` : ''}`
      : 'None recurring',
  });

  // Hour-based items (oil change, magnetos, overhauls): the one due soonest.
  const hourItems = hours.items.filter(i => i.hours_remaining != null);
  const nextHour = hourItems[0];
  const hourOver = hourItems.filter(i => i.status === 'overdue');
  rows.push(nextHour ? {
    key: 'hours', label: 'Hour items', link: '/maintenance?tab=tracking',
    state: hourOver.length ? 'caution' : nextHour.status === 'due_soon' ? 'caution' : 'ok',
    detail: hourOver.length ? `Overdue: ${hourOver.map(i => i.title.split(' — ')[0]).join(', ')}`
      : `Next: ${nextHour.title.split(' — ')[0]} · ${nextHour.hours_remaining} hrs left`,
  } : { key: 'hours', label: 'Hour items', state: 'ok', detail: 'None tracked', link: '/maintenance?tab=tracking' });

  // Navigation database: needed current for IFR GPS navigation.
  const nav = inspections.find(i => i.source === 'database');
  if (nav) rows.push({
    key: 'navdb', label: 'Nav database', link: '/maintenance?tab=databases',
    state: nav.status === 'ok' || nav.status === 'no_date' ? 'ok' : 'caution',
    detail: nav.standby_cycle ? `${daysText(nav.days_until)} · cycle ${nav.standby_cycle} loaded for ${fmt(nav.standby_effective)}`
      : nav.due_date
      ? nav.status === 'overdue' ? `Expired · not legal for IFR GPS · ${fmt(nav.due_date)}` : `${daysText(nav.days_until)} · ${fmt(nav.due_date)}`
      : 'No expiration set',
  });

  // Jeppesen ChartView charts: not an airworthiness item, but shown here so its expiration is
  // seen. Colored like the others; it doesn't change the overall status (informational).
  const { rows: [cv] } = await pool.query(`
    SELECT cycle, TO_CHAR(expires_date, 'YYYY-MM-DD') AS due_date, (expires_date - CURRENT_DATE) AS days_until, warn_days,
           CASE WHEN standby_cycle IS NOT NULL AND standby_effective <= expires_date THEN standby_cycle END AS standby_cycle,
           TO_CHAR(standby_effective, 'YYYY-MM-DD') AS standby_effective
      FROM avionics_databases WHERE partnership_id = $1 AND name ILIKE '%chartview%'
     ORDER BY sort_order LIMIT 1`, [partnershipId]);
  if (cv) rows.push({
    key: 'charts', label: 'ChartView', link: '/maintenance?tab=databases', informational: true,
    state: !cv.due_date || cv.standby_cycle || cv.days_until > cv.warn_days ? 'ok' : 'caution',
    detail: !cv.due_date ? `Cycle ${cv.cycle ?? '—'} · no expiration set`
      : cv.standby_cycle ? `${daysText(cv.days_until)} · cycle ${cv.standby_cycle} loaded for ${fmt(cv.standby_effective)}`
      : cv.days_until < 0 ? `Expired · ${fmt(cv.due_date)}` : `${daysText(cv.days_until)} · ${fmt(cv.due_date)}`,
  });

  // Everything else on the Tracking list (CAPS, batteries, fire extinguisher…).
  const others = inspections.filter(i => i.source !== 'database' && !used.has(i.id) && i.due_date);
  const otherOver = others.filter(i => i.status === 'overdue');
  const otherSoon = others.filter(i => i.status === 'due_soon');
  rows.push({
    key: 'other', label: 'Other items', link: '/maintenance?tab=tracking',
    state: otherOver.length || otherSoon.length ? 'caution' : 'ok',
    detail: otherOver.length ? `Overdue: ${otherOver.map(i => i.title).join(', ')}`
      : otherSoon.length ? `Due soon: ${otherSoon.map(i => `${i.title} (${daysText(i.days_until)})`).join(', ')}`
      : `${others.length} tracked · all current`,
  });

  const counted = rows.filter(r => !r.informational);
  const overall = counted.some(r => r.state === 'grounded') ? 'grounded' : counted.some(r => r.state === 'caution') ? 'caution' : 'ok';
  return { overall, current_hours: current, rows };
}

module.exports = { getAirworthiness };
