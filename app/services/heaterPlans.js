const pool = require('../db');
const push = require('./push');
const switcheon = require('./switcheon');

// Pre-flight heater reminders. The evening before a reservation, whoever has it gets a push
// notification asking whether to heat the engine; nothing is switched unless they say yes for
// that flight. Then, once a minute:
//   asked     → no answer by the reservation start: expired
//   scheduled → at on_at the heater is switched on (notified), off_at = reservation start + shutoff hours
//   on        → at off_at it's switched off again (the safety shutoff)
// A reservation that's deleted or moved cancels its plan (and a heater it turned on).

const TZ = process.env.APP_TIMEZONE || 'America/New_York';
const QUIET_FROM = '22:00', QUIET_TO = '07:00';   // no questions overnight
const DEFAULTS = { enabled: true, ask_time: '19:00', lead_hours: 4, below_temp: 50, shutoff_hours: 4, channel: null, manual_shutoff: true, max_on_hours: 8 };

function local(d = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(d).map(x => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hhmm: `${p.hour}:${p.minute}` };
}
// The instant of a local date + time in the app time zone.
function zoned(date, hhmm) {
  const guess = new Date(`${date}T${hhmm}:00Z`);
  const l = local(guess);
  return new Date(guess.getTime() - (Date.parse(`${l.date}T${l.hhmm}:00Z`) - guess.getTime()));
}
const dayBefore = (date) => new Date(Date.parse(`${date}T12:00:00Z`) - 86400000).toISOString().slice(0, 10);
const fmtTime = (d) => new Date(d).toLocaleTimeString('en-US', { timeZone: TZ, hour: 'numeric', minute: '2-digit' });
const fmtDay = (d) => new Date(d).toLocaleDateString('en-US', { timeZone: TZ, weekday: 'short', month: 'short', day: 'numeric' });
const round5 = (ms) => Math.ceil(ms / 300000) * 300000;

async function getSettings(partnershipId) {
  const { rows: [r] } = await pool.query('SELECT * FROM heater_settings WHERE partnership_id = $1', [partnershipId]);
  if (!r) return { ...DEFAULTS };
  return { enabled: r.enabled, ask_time: r.ask_time, lead_hours: r.lead_minutes / 60,
           below_temp: r.below_temp == null ? null : Number(r.below_temp), shutoff_hours: Number(r.shutoff_hours), channel: r.channel,
           manual_shutoff: r.manual_shutoff, max_on_hours: Number(r.max_on_hours) };
}

async function saveSettings(partnershipId, s) {
  const v = { ...(await getSettings(partnershipId)), ...s };
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(v.ask_time)) throw Object.assign(new Error('Ask time must be HH:MM'), { status: 400 });
  v.lead_hours = Number(v.lead_hours);
  v.shutoff_hours = Number(v.shutoff_hours);
  if (!(v.lead_hours >= 0.25 && v.lead_hours <= 12)) throw Object.assign(new Error('Heat must come on 0.25–12 hours before the flight'), { status: 400 });
  if (!(v.shutoff_hours >= 0 && v.shutoff_hours <= 12)) throw Object.assign(new Error('Shutoff must be 0–12 hours after the flight time'), { status: 400 });
  v.below_temp = v.below_temp === '' || v.below_temp == null ? null : Number(v.below_temp);
  v.max_on_hours = Number(v.max_on_hours);
  if (!(v.max_on_hours >= 1 && v.max_on_hours <= 48)) throw Object.assign(new Error('Maximum on-time must be 1–48 hours'), { status: 400 });
  await pool.query(
    `INSERT INTO heater_settings (partnership_id, enabled, ask_time, lead_minutes, below_temp, shutoff_hours, channel, manual_shutoff, max_on_hours)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (partnership_id) DO UPDATE SET enabled = $2, ask_time = $3, lead_minutes = $4, below_temp = $5, shutoff_hours = $6,
       channel = $7, manual_shutoff = $8, max_on_hours = $9`,
    [partnershipId, !!v.enabled, v.ask_time, Math.round(v.lead_hours * 60), v.below_temp, v.shutoff_hours, v.channel ?? null, !!v.manual_shutoff, v.max_on_hours]);
  return getSettings(partnershipId);
}

// The hangar box and the output to heat with (the setting, else the one named "Engine…").
async function heater(settings) {
  const st = await switcheon.status();
  const box = st.boxes[0];
  if (!st.configured || !box) return null;
  const ch = box.channels.find(c => c.channel === settings.channel)
          || box.channels.find(c => /engine/i.test(c.name || '')) || box.channels[0];
  return ch ? { box, ch } : null;
}

async function tail(partnershipId) {
  const { rows: [p] } = await pool.query('SELECT aircraft_tail FROM partnerships WHERE id = $1', [partnershipId]);
  return p?.aircraft_tail || 'Aircraft';
}

const setStatus = (id, status, extra = {}) => {
  const keys = Object.keys(extra);
  return pool.query(
    `UPDATE heater_plans SET status = $2, updated_at = now()${keys.map((k, i) => `, ${k} = $${i + 3}`).join('')} WHERE id = $1`,
    [id, status, ...keys.map(k => extra[k])]);
};

// ── The night-before question ───────────────────────────────────────────────────────────────
async function ask(now) {
  const nowL = local(now);
  if (nowL.hhmm >= QUIET_FROM || nowL.hhmm < QUIET_TO) return;
  const { rows } = await pool.query(
    `SELECT s.id, s.partnership_id, s.title, s.start_dt, COALESCE(s.pilot_id, s.created_by) AS user_id
     FROM schedule_blocks s
     WHERE s.block_type = 'reservation' AND NOT s.is_all_day
       AND s.start_dt > now() + interval '45 minutes' AND s.start_dt < now() + interval '40 hours'
       AND NOT EXISTS (SELECT 1 FROM heater_plans h WHERE h.reservation_id = s.id AND h.reservation_start = s.start_dt)
       AND EXISTS (SELECT 1 FROM push_subscriptions p WHERE p.user_id = COALESCE(s.pilot_id, s.created_by))
     ORDER BY s.start_dt`);
  for (const r of rows) {
    const settings = await getSettings(r.partnership_id);
    if (!settings.enabled) continue;
    if (now < zoned(dayBefore(local(r.start_dt).date), settings.ask_time)) continue;   // not yet the evening before
    const h = await heater(settings);
    if (!h) continue;
    if (settings.below_temp != null && h.box.temp != null && h.box.temp >= settings.below_temp) continue; // warm enough (re-checked later)
    const suggested = new Date(Math.max(round5(r.start_dt.getTime() - settings.lead_hours * 3600000), round5(now.getTime() + 15 * 60000)));
    const { rows: [plan] } = await pool.query(
      `INSERT INTO heater_plans (partnership_id, reservation_id, reservation_start, user_id, suggested_at)
       VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING RETURNING id`,
      [r.partnership_id, r.id, r.start_dt, r.user_id, suggested]);
    if (!plan) continue;
    const temp = h.box.temp != null ? ` Hangar is ${Math.round(h.box.temp)}°${h.box.unit}.` : '';
    const sameDay = local(r.start_dt).date === nowL.date;
    await push.notify(r.user_id, {
      title: `${await tail(r.partnership_id)}: heat the engine?`,
      body: `Your flight ${sameDay ? 'today' : 'tomorrow'} at ${fmtTime(r.start_dt)}.${temp} Tap to turn the ${h.ch.name || 'heater'} on at ${fmtTime(suggested)} — or pick another time or say no.`,
      url: `/heater/${plan.id}`, tag: `heater-${plan.id}`,
    });
    console.log(`[heater] asked about ${r.title} (${fmtDay(r.start_dt)} ${fmtTime(r.start_dt)})`);
  }
}

// ── Keep plans in step with the schedule, and switch at the planned times ───────────────────
async function advance(now) {
  const { rows } = await pool.query(
    `SELECT h.*, s.start_dt AS current_start, s.title FROM heater_plans h
     LEFT JOIN schedule_blocks s ON s.id = h.reservation_id
     WHERE h.status IN ('asked', 'scheduled', 'on')`);
  for (const p of rows) {
    const gone = !p.test_title && (!p.current_start || p.current_start.getTime() !== p.reservation_start.getTime());
    const settings = await getSettings(p.partnership_id);
    const name = async () => (await heater(settings))?.ch.name || 'heater';
    try {
      if (p.status === 'asked') {
        if (gone) await setStatus(p.id, 'cancelled', { note: 'reservation changed' });
        else if (now >= p.reservation_start) await setStatus(p.id, 'expired');
      } else if (p.status === 'scheduled') {
        if (gone) {
          await setStatus(p.id, 'cancelled', { note: 'reservation changed' });
          await push.notify(p.user_id, { title: `${await tail(p.partnership_id)}: heat cancelled`,
            body: `Your reservation was ${p.current_start ? 'moved' : 'removed'}, so the ${await name()} won't come on at ${fmtTime(p.on_at)}.`, url: '/', tag: `heater-${p.id}` });
        } else if (now >= p.on_at) await turnOn(p, settings);
      } else if (p.status === 'on') {
        // Moved while already heating: leave it to the shutoff. Removed: turn it off now.
        if (!p.current_start && !p.test_title) await turnOff(p, settings, 'the reservation was removed');
        else if (now >= p.off_at) await turnOff(p, settings, null);
      }
    } catch (err) { console.error('[heater] plan', p.id, err.message); }
  }
}

async function turnOn(p, settings) {
  const h = await heater(settings);
  const t = await tail(p.partnership_id);
  try {
    if (!h) throw new Error('SwitcheOn is not connected');
    const wasOn = !!(h.ch.pending ?? h.ch.on);
    if (!p.simulate) await switcheon.setChannel(h.box.id, h.ch.channel, true);
    // Off a set time after the reservation's start (at least 30 minutes from now); a test, 5 minutes after on.
    const off = p.test_title ? new Date(Date.now() + 5 * 60000)
      : new Date(Math.max(p.reservation_start.getTime() + settings.shutoff_hours * 3600000, Date.now() + 30 * 60000));
    // A test leaves a heater that was already on as it found it.
    await setStatus(p.id, 'on', { turned_on_at: new Date(), off_at: off, ...(p.test_title && wasOn ? { note: 'already on before the test' } : {}) });
    await push.notify(p.user_id, {
      title: `${testTag(p)}${t}: ${h.ch.name || 'heater'} on`,
      body: (p.simulate ? 'This is where the heater would be switched on (test — it was not). ' : '') + (h.box.online ? `Sent to the hangar box; it takes effect at its next check-in (a few minutes).`
                          : `The hangar box is offline — it will switch on when it reconnects.`)
            + ` It turns off by itself at ${fmtTime(off)}.`,
      url: `/heater/${p.id}`, tag: `heater-${p.id}`,
    });
    console.log(`[heater] ${h.ch.name} on for plan ${p.id}`);
  } catch (err) {
    await setStatus(p.id, 'failed', { note: err.message });
    await push.notify(p.user_id, { title: `${t}: heater did NOT turn on`, body: `${err.message}. Turn it on from the Dashboard if you still need it.`, url: '/', tag: `heater-${p.id}` });
  }
}

async function turnOff(p, settings, why) {
  const h = await heater(settings);
  if (!h) throw new Error('SwitcheOn is not connected');
  const leaveOn = p.test_title && p.note === 'already on before the test';
  if (!p.simulate && !leaveOn) await switcheon.setChannel(h.box.id, h.ch.channel, false);
  await setStatus(p.id, 'done', { turned_off_at: new Date(), ...(why ? { note: why } : {}) });
  await push.notify(p.user_id, {
    title: `${testTag(p)}${await tail(p.partnership_id)}: ${leaveOn ? 'test finished' : `${h.ch.name || 'heater'} off`}`,
    body: (why ? `Turned off because ${why}.` : p.test_title ? 'Turned off automatically (a real flight: the set hours after the flight time).'
          : `Turned off automatically ${settings.shutoff_hours} hours after the scheduled flight time.`)
          + (p.simulate ? ' Test — the heater was not switched.' : leaveOn ? ' Test — it was already on before the test, so it was left on.' : ''),
    url: '/', tag: `heater-${p.id}`,
  });
  console.log(`[heater] ${h.ch.name} off for plan ${p.id}${why ? ` (${why})` : ''}`);
}

const testTag = (p) => (p.test_title ? 'TEST · ' : '');

// A test run for one member: a pretend flight 30 minutes from now, with heat suggested in
// 3 minutes and off 5 minutes after it comes on. simulate = never switch the heater.
async function startTest(userId, partnershipId, simulate) {
  const settings = await getSettings(partnershipId);
  const h = await heater(settings);
  if (!h) throw Object.assign(new Error('SwitcheOn is not connected'), { status: 409 });
  const start = new Date(Math.ceil((Date.now() + 30 * 60000) / 60000) * 60000);
  const suggested = new Date(Math.ceil((Date.now() + 3 * 60000) / 60000) * 60000);
  const { rows: [plan] } = await pool.query(
    `INSERT INTO heater_plans (partnership_id, reservation_id, reservation_start, user_id, suggested_at, test_title, simulate)
     VALUES ($1, gen_random_uuid(), $2, $3, $4, 'Test flight', $5) RETURNING id`,
    [partnershipId, start, userId, suggested, !!simulate]);
  const temp = h.box.temp != null ? ` Hangar is ${Math.round(h.box.temp)}°${h.box.unit}.` : '';
  const sent = await push.notify(userId, {
    title: `TEST · ${await tail(partnershipId)}: heat the engine?`,
    body: `Your flight today at ${fmtTime(start)}.${temp} Tap to turn the ${h.ch.name || 'heater'} on at ${fmtTime(suggested)} — or pick another time or say no.`,
    url: `/heater/${plan.id}`, tag: `heater-${plan.id}`,
  });
  if (!sent) throw Object.assign(new Error('No device has notifications turned on'), { status: 409 });
  console.log(`[heater] test run started (${simulate ? 'simulated' : 'real switching'})`);
  return plan.id;
}

// ── What the pilot sees and does ────────────────────────────────────────────────────────────
async function getPlan(id) {
  const { rows: [p] } = await pool.query(
    `SELECT h.*, s.title, s.start_dt AS current_start, s.end_dt FROM heater_plans h
     LEFT JOIN schedule_blocks s ON s.id = h.reservation_id WHERE h.id = $1`, [id]);
  if (!p) return null;
  const settings = await getSettings(p.partnership_id);
  const h = await heater(settings).catch(() => null);
  return {
    id: p.id, status: p.status, title: p.test_title || p.title, user_id: p.user_id, test: !!p.test_title, simulate: p.simulate,
    reservation_start: p.reservation_start, reservation_changed: !p.test_title && (!p.current_start || p.current_start.getTime() !== p.reservation_start.getTime()),
    suggested_at: p.suggested_at, on_at: p.on_at, off_at: p.off_at, turned_on_at: p.turned_on_at, turned_off_at: p.turned_off_at, note: p.note,
    heater: h ? h.ch.name || `Output ${h.ch.channel}` : null, temp: h?.box.temp ?? null, unit: h?.box.unit ?? 'F', online: h?.box.online ?? false,
    shutoff_hours: settings.shutoff_hours,
    planned_off_at: p.test_title ? new Date((p.on_at || p.suggested_at).getTime() + 5 * 60000) : new Date(p.reservation_start.getTime() + settings.shutoff_hours * 3600000),
  };
}

async function act(id, userId, isAdmin, { action, on_at }) {
  const { rows: [p] } = await pool.query('SELECT * FROM heater_plans WHERE id = $1', [id]);
  if (!p) throw Object.assign(new Error('Not found'), { status: 404 });
  if (p.user_id !== userId && !isAdmin) throw Object.assign(new Error('This is another member’s flight'), { status: 403 });
  const settings = await getSettings(p.partnership_id);
  if (action === 'schedule') {
    if (!['asked', 'scheduled', 'declined', 'cancelled'].includes(p.status)) throw Object.assign(new Error(`The heater plan is already ${p.status}`), { status: 409 });
    const at = new Date(on_at);
    if (isNaN(at)) throw Object.assign(new Error('Pick a time'), { status: 400 });
    if (at.getTime() > p.reservation_start.getTime()) throw Object.assign(new Error('Pick a time before the reservation starts'), { status: 400 });
    const when = new Date(Math.max(at.getTime(), Date.now()));
    await setStatus(id, 'scheduled', { on_at: when, note: null });
  } else if (action === 'decline') {
    await setStatus(id, 'declined');
  } else if (action === 'cancel') {
    if (p.status === 'on') await turnOff(p, settings, 'you turned it off');
    else await setStatus(id, 'cancelled', { note: 'cancelled by the pilot' });
  } else throw Object.assign(new Error('Unknown action'), { status: 400 });
  return getPlan(id);
}

// Active plans (for the Dashboard card), plus upcoming flights the pilot said no to or
// cancelled heat for — so they can change their mind.
async function upcoming(partnershipId) {
  const { rows } = await pool.query(
    `SELECT h.id, h.status, h.on_at, h.off_at, h.suggested_at, h.reservation_start, h.user_id, u.name
     FROM heater_plans h JOIN users u ON u.id = h.user_id
     WHERE h.partnership_id = $1
       AND (h.status IN ('asked', 'scheduled', 'on')
            OR (h.reservation_start > now()
                AND (h.status = 'declined' OR (h.status = 'cancelled' AND h.note = 'cancelled by the pilot'))))
     ORDER BY h.reservation_start`, [partnershipId]);
  return rows;
}

let running = false;
async function tick() {
  if (running) return;
  running = true;
  try { const now = new Date(); await advance(now); await ask(now); }
  catch (err) { console.error('[heater] tick failed:', err.message); }
  try { await require('./heaterWatch').run(new Date()); }
  catch (err) { console.error('[heater] manual-heat check failed:', err.message); }
  finally { running = false; }
}
function start() { setInterval(tick, 60000); setTimeout(tick, 20000); }

module.exports = { start, tick, getSettings, saveSettings, getPlan, act, upcoming, startTest, _ask: ask, _advance: advance };
