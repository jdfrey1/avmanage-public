const pool = require('../db');
const push = require('./push');
const switcheon = require('./switcheon');

// Safety shutoff for heat turned on by hand — from the SwitcheOn phone app, Home Assistant or the
// Dashboard switch — rather than by an accepted pre-flight reminder. Run once a minute:
//  - an output seen going from off to on starts a watch: it turns off a set time after that day's
//    reservation (the reminder shutoff setting), else after max_on_hours; members are told;
//  - 30 minutes before, they're warned and can keep it on;
//  - turned off by someone else → the watch ends quietly.
// The last state of each output is kept in heater_state, so this works across restarts. Heat that
// was already on when this started is left alone (there's no "off" before it).

const TZ = process.env.APP_TIMEZONE || 'America/New_York';
const WARN_MS = 30 * 60000;
const fmtTime = (d) => new Date(d).toLocaleTimeString('en-US', { timeZone: TZ, hour: 'numeric', minute: '2-digit' });
const localDate = (d) => new Date(d).toLocaleDateString('en-CA', { timeZone: TZ });

const plans = () => require('./heaterPlans');   // (lazy: heaterPlans runs this from its tick)

async function partnershipId() {
  const { rows: [p] } = await pool.query('SELECT id, aircraft_tail FROM partnerships ORDER BY created_at LIMIT 1');
  return p;
}

// The output a pre-flight plan heats with (it manages that one itself while a plan is on).
const planChannel = (settings, box) =>
  (box.channels.find(c => c.channel === settings.channel) || box.channels.find(c => /engine/i.test(c.name || '')) || box.channels[0])?.channel;

// Members to tell about a watch: its pilot, else everyone with notifications on.
async function tell(w, msg) {
  if (w.user_id) return push.notify(w.user_id, msg);
  const { rows } = await pool.query(
    `SELECT DISTINCT pm.user_id FROM partnership_members pm JOIN push_subscriptions s ON s.user_id = pm.user_id
     WHERE pm.partnership_id = $1`, [w.partnership_id]);
  let n = 0;
  for (const r of rows) n += await push.notify(r.user_id, msg);
  return n;
}

// When a newly-on output should go off: settings.shutoff_hours after today's reservation start
// (if that's still ahead), else max_on_hours from now.
// When a watched output should go off. With a (not cancelled) reservation today: shutoff_hours
// after its start — the next one still ahead, else the day's last one. Without: max_on_hours after
// the heat came on. Never sooner than 30 minutes after the watch began (so there's a warning).
const GRACE_MS = 30 * 60000;
async function offTime(pid, settings, now, startedAt = now, watchedSince = now) {
  const { rows } = await pool.query(
    `SELECT id, title, start_dt, COALESCE(pilot_id, created_by) AS user_id FROM schedule_blocks
     WHERE partnership_id = $1 AND block_type = 'reservation' AND NOT is_all_day
       AND start_dt > now() - interval '1 day' AND start_dt < now() + interval '1 day'
     ORDER BY start_dt`, [pid]);
  const today = rows.filter(x => localDate(x.start_dt) === localDate(now));
  const after = (r) => r.start_dt.getTime() + settings.shutoff_hours * 3600000;
  const r = today.find(x => after(x) > now.getTime()) ?? today[today.length - 1];
  const floor = watchedSince.getTime() + GRACE_MS;
  if (r) {
    const off = new Date(Math.max(after(r), floor));
    const passed = after(r) < floor ? ' (that time had passed, so 30 minutes after the shutoff was set)' : '';
    return { off, reservation: r, reason: `${settings.shutoff_hours} hours after the ${fmtTime(r.start_dt)} reservation${passed}` };
  }
  return { off: new Date(Math.max(startedAt.getTime() + settings.max_on_hours * 3600000, floor)), reservation: null,
           reason: `${settings.max_on_hours} hours after it came on (no reservation today)` };
}

async function run(now = new Date()) {
  const st = await switcheon.status();
  const box = st.boxes[0];
  if (!st.configured || !box || !box.last_checkin) return;      // only act on live check-ins
  const p = await partnershipId();
  if (!p) return;
  const settings = await plans().getSettings(p.id);
  const { rows: prev } = await pool.query('SELECT channel, is_on FROM heater_state WHERE box_id = $1', [box.id]);
  const was = new Map(prev.map(r => [r.channel, r.is_on]));
  const { rows: active } = await pool.query(`SELECT * FROM heater_watches WHERE status = 'active' AND box_id = $1`, [box.id]);
  const { rows: [planOn] } = await pool.query(`SELECT id FROM heater_plans WHERE status = 'on' AND partnership_id = $1 LIMIT 1`, [p.id]);
  const planCh = planOn ? planChannel(settings, box) : null;

  for (const c of box.channels) {
    const on = c.on, w = active.find(a => a.channel === c.channel);
    const name = c.name || `Output ${c.channel}`;
    await pool.query(
      `INSERT INTO heater_state (box_id, channel, is_on, seen_at) VALUES ($1, $2, $3, now())
       ON CONFLICT (box_id, channel) DO UPDATE SET is_on = $3, seen_at = now()`, [box.id, c.channel, on]);

    if (w) {
      if (!on) { await end(w, 'ended', 'turned off'); continue; }
      if (c.channel === planCh) { await end(w, 'handed', 'a pre-flight heat plan took over'); continue; }
      if (w.keep_on) continue;
      // Follow the reservation: cancelled, moved or newly added changes the auto-off (unless
      // someone set the time by hand).
      if (!w.adjusted) {
        const t = await offTime(p.id, settings, now, w.started_at, w.watched_since);
        if (Math.abs(t.off.getTime() - w.off_at.getTime()) > 60000 || (t.reservation?.id ?? null) !== w.reservation_id) {
          const cancelled = w.reservation_id && !t.reservation;
          await pool.query(`UPDATE heater_watches SET off_at = $2, reason = $3, reservation_id = $4, user_id = $5, warned_at = NULL WHERE id = $1`,
            [w.id, t.off, t.reason, t.reservation?.id ?? null, t.reservation?.user_id ?? null]);
          Object.assign(w, { off_at: t.off, reason: t.reason, warned_at: null });
          await tell(w, { title: `${p.aircraft_tail}: ${name} auto-off now ${fmtTime(t.off)}`,
            body: `${cancelled ? 'The reservation was cancelled, so it' : 'It'} will turn off at ${fmtTime(t.off)} — ${t.reason}.`,
            url: `/heater/watch/${w.id}`, tag: `watch-${w.id}` });
        }
      }
      if (now >= w.off_at) { await shutOff(w, box, name, p.aircraft_tail); continue; }
      if (!w.warned_at && now >= new Date(w.off_at.getTime() - WARN_MS)) {
        await pool.query('UPDATE heater_watches SET warned_at = now() WHERE id = $1', [w.id]);
        await tell(w, { title: `${p.aircraft_tail}: ${name} turns off at ${fmtTime(w.off_at)}`,
          body: `Safety shutoff in 30 minutes. Tap to keep it on longer.`, url: `/heater/watch/${w.id}`, tag: `watch-${w.id}` });
      }
      continue;
    }

    // Off → on, not by a pre-flight plan: start watching.
    if (on && was.get(c.channel) === false && c.channel !== planCh && settings.manual_shutoff) {
      const t = await offTime(p.id, settings, now);
      const { rows: [nw] } = await pool.query(
        `INSERT INTO heater_watches (partnership_id, box_id, channel, channel_name, off_at, reason, reservation_id, user_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
        [p.id, box.id, c.channel, c.name, t.off, t.reason, t.reservation?.id ?? null, t.reservation?.user_id ?? null]);
      console.log(`[heater] ${name} turned on by hand; safety shutoff at ${fmtTime(t.off)}`);
      await tell(nw, { title: `${p.aircraft_tail}: ${name} is on`,
        body: `It will turn off by itself at ${fmtTime(t.off)} — ${t.reason}. Tap to change.`,
        url: `/heater/watch/${nw.id}`, tag: `watch-${nw.id}` });
    }
  }
}

async function end(w, status, note) {
  await pool.query(`UPDATE heater_watches SET status = $2, ended_at = now(), note = $3 WHERE id = $1`, [w.id, status, note]);
}

async function shutOff(w, box, name, tail) {
  try {
    await switcheon.setChannel(box.id, w.channel, false);
    await end(w, 'off', 'safety shutoff');
    console.log(`[heater] ${name} safety shutoff`);
    await tell(w, { title: `${tail}: ${name} turned off`, body: `Safety shutoff — ${w.reason}.`, url: '/', tag: `watch-${w.id}` });
  } catch (err) {
    console.error('[heater] safety shutoff failed:', err.message);
    await tell(w, { title: `${tail}: ${name} did NOT turn off`, body: `${err.message}. Turn it off from the Dashboard.`, url: '/', tag: `watch-${w.id}` });
    await pool.query(`UPDATE heater_watches SET off_at = now() + interval '10 minutes' WHERE id = $1`, [w.id]); // try again shortly
  }
}

// ── What members see and do ─────────────────────────────────────────────────────────────────
async function get(id) {
  const { rows: [w] } = await pool.query(
    `SELECT w.*, s.title AS reservation_title, s.start_dt AS reservation_start FROM heater_watches w
     LEFT JOIN schedule_blocks s ON s.id = w.reservation_id WHERE w.id = $1`, [id]);
  return w || null;
}

async function active(pid) {
  const { rows } = await pool.query(
    `SELECT id, channel, channel_name, status, started_at, off_at, keep_on, reason FROM heater_watches
     WHERE partnership_id = $1 AND status = 'active' ORDER BY channel`, [pid]);
  return rows;
}

// action: 'extend' (on for 2 hours from now) | 'at' (off at offAt) | 'keep' (until someone turns it off) | 'off' (now)
async function act(id, pid, action, offAt) {
  const w = await get(id);
  if (!w || w.partnership_id !== pid) throw Object.assign(new Error('Not found'), { status: 404 });
  if (w.status !== 'active') throw Object.assign(new Error('The heater is no longer being watched'), { status: 409 });
  if (action === 'extend') {
    await pool.query(`UPDATE heater_watches SET off_at = now() + interval '2 hours', warned_at = NULL, keep_on = false, adjusted = true, reason = 'kept on for 2 hours from the app' WHERE id = $1`, [id]);
  } else if (action === 'at') {
    const t = new Date(offAt);
    if (isNaN(t) || t.getTime() < Date.now() + 60000 || t.getTime() > Date.now() + 48 * 3600000)
      throw Object.assign(new Error('Pick a time within the next 48 hours'), { status: 400 });
    await pool.query(`UPDATE heater_watches SET off_at = $2, warned_at = NULL, keep_on = false, adjusted = true, reason = $3 WHERE id = $1`,
      [id, t, `set to turn off at ${fmtTime(t)} from the app`]);
  } else if (action === 'keep') {
    await pool.query(`UPDATE heater_watches SET keep_on = true WHERE id = $1`, [id]);
  } else if (action === 'auto') {
    await pool.query(`UPDATE heater_watches SET keep_on = false, adjusted = false, warned_at = NULL, watched_since = now(), off_at = GREATEST(off_at, now() + interval '30 minutes') WHERE id = $1`, [id]);
  } else if (action === 'off') {
    await switcheon.setChannel(w.box_id, w.channel, false);
    await end(w, 'off', 'turned off from the app');
  } else throw Object.assign(new Error('Unknown action'), { status: 400 });
  return get(id);
}

// Start the safety shutoff for an output that's already on (e.g. it was on before the shutoff
// existed, or someone chose "keep on" and wants it back). Returns the new watch.
async function startFor(pid, channel) {
  const st = await switcheon.status();
  const box = st.boxes[0];
  const c = box?.channels.find(x => x.channel === Number(channel));
  if (!c) throw Object.assign(new Error('No such heater'), { status: 404 });
  if (!(c.pending ?? c.on)) throw Object.assign(new Error(`The ${c.name || 'heater'} is off`), { status: 409 });
  const { rows: [existing] } = await pool.query(`SELECT id FROM heater_watches WHERE status = 'active' AND box_id = $1 AND channel = $2`, [box.id, c.channel]);
  if (existing) return get(existing.id);
  const settings = await plans().getSettings(pid);
  const now = new Date();
  const t = await offTime(pid, settings, now, now, now);
  const { rows: [w] } = await pool.query(
    `INSERT INTO heater_watches (partnership_id, box_id, channel, channel_name, off_at, reason, reservation_id, user_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
    [pid, box.id, c.channel, c.name, t.off, t.reason.replace('after it came on', 'after the shutoff was set'), t.reservation?.id ?? null, t.reservation?.user_id ?? null]);
  console.log(`[heater] safety shutoff set for ${c.name} at ${fmtTime(t.off)}`);
  return get(w.id);
}

module.exports = { run, get, active, act, startFor };
