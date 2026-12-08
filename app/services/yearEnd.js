const pool = require('../db');
const reports = require('./reports');

// Year-end summary (Ledger → Year-End): one page for the partnership covering a calendar year —
// hours flown, aircraft costs by category and per hour, monthly lease payments, fuel, and the
// maintenance done (invoices, inspections, squawks, logbook entries). No per-pilot cost split.

async function availableYears(partnershipId) {
  const { rows } = await pool.query(`
    SELECT DISTINCT y FROM (
      SELECT EXTRACT(YEAR FROM flight_date)::int AS y FROM flights WHERE partnership_id = $1
      UNION SELECT EXTRACT(YEAR FROM effective_date)::int FROM financial_ledger WHERE partnership_id = $1
    ) t WHERE y IS NOT NULL ORDER BY y DESC`, [partnershipId]);
  const years = rows.map(r => r.y);
  const now = new Date().getFullYear();
  if (!years.includes(now)) years.unshift(now);
  return years;
}

async function getYearEnd(partnershipId, year) {
  const start = `${year}-01-01`, end = `${year}-12-31`;
  const q = (sql, params = [partnershipId, start, end]) => pool.query(sql, params).then(r => r.rows);
  const [costs, hoursBy, [flightTotals], lease, [fuel], invoices, inspections, [squawks], logbook, years] = await Promise.all([
    reports.getCostAnalysis(partnershipId, start, end),
    // Hours by member (whose allotment they count against), with flights another pilot flew noted.
    q(`SELECT u.name, COUNT(*)::int AS flights, COALESCE(SUM(f.flight_time), 0)::float AS hours,
              COALESCE(SUM(f.flight_time) FILTER (WHERE f.pilot_name IS NOT NULL), 0)::float AS other_pilot_hours
         FROM flights f JOIN users u ON u.id = f.pilot_id
        WHERE f.partnership_id = $1 AND f.flight_date BETWEEN $2 AND $3
        GROUP BY u.name ORDER BY hours DESC`),
    q(`SELECT COUNT(*)::int AS flights, COALESCE(SUM(flight_time), 0)::float AS hours, COALESCE(SUM(tach_time), 0)::float AS hobbs,
              MIN(hobbs_start)::float AS hours_start, MAX(hobbs_end)::float AS hours_end,
              COALESCE(SUM(oil_added_quarts), 0)::float AS oil_qt, COALESCE(SUM(tks_gallons), 0)::float AS tks_gal
         FROM flights WHERE partnership_id = $1 AND flight_date BETWEEN $2 AND $3`),
    q(`SELECT u.name,
              COALESCE(SUM(l.amount) FILTER (WHERE l.direction = 'debit'), 0)::float AS charged,
              COALESCE(SUM(l.amount) FILTER (WHERE l.direction = 'credit'), 0)::float AS paid
         FROM financial_ledger l JOIN users u ON u.id = l.lessee_id
        WHERE l.partnership_id = $1 AND l.entry_type = 'monthly_lease' AND l.effective_date BETWEEN $2 AND $3
        GROUP BY u.name ORDER BY u.name`),
    q(`SELECT COALESCE(SUM(fuel_added_gallons), 0)::float AS gallons,
              COALESCE(SUM(fuel_cost), 0)::float AS cost,
              COALESCE(SUM(fuel_added_gallons) FILTER (WHERE fuel_cost IS NOT NULL), 0)::float AS priced_gallons,
              COUNT(*) FILTER (WHERE fuel_cost IS NOT NULL)::int AS priced_fills,
              COUNT(*) FILTER (WHERE fuel_added_gallons > 0)::int AS fills
         FROM flights WHERE partnership_id = $1 AND flight_date BETWEEN $2 AND $3`),
    q(`SELECT id, vendor, invoice_number, TO_CHAR(invoice_date, 'YYYY-MM-DD') AS invoice_date, summary, total::float
         FROM invoices WHERE partnership_id = $1 AND invoice_date BETWEEN $2 AND $3 ORDER BY invoice_date`),
    q(`SELECT title, TO_CHAR(last_done_date, 'YYYY-MM-DD') AS done
         FROM inspection_items WHERE partnership_id = $1 AND active AND last_done_date BETWEEN $2 AND $3 ORDER BY last_done_date, title`),
    q(`SELECT COUNT(*) FILTER (WHERE reported_at::date BETWEEN $2 AND $3)::int AS reported,
              COUNT(*) FILTER (WHERE resolved_at::date BETWEEN $2 AND $3)::int AS resolved,
              COUNT(*) FILTER (WHERE status <> 'resolved')::int AS open_now
         FROM squawks WHERE partnership_id = $1`),
    q(`SELECT category, COUNT(*)::int AS n FROM logbook_entries
        WHERE partnership_id = $1 AND entry_date BETWEEN $2 AND $3 GROUP BY category ORDER BY n DESC`),
    availableYears(partnershipId),
  ]);
  return {
    year, years, start, end,
    flights: flightTotals, hours_by_member: hoursBy,
    costs,
    lease,
    fuel: { ...fuel, avg_price: fuel.priced_gallons > 0 ? fuel.cost / fuel.priced_gallons : null },
    maintenance: {
      invoices, invoice_total: invoices.reduce((s, i) => s + i.total, 0),
      inspections, squawks, logbook,
    },
  };
}

module.exports = { getYearEnd };
