// Watches: alerts Howl sends by itself, checked by the pager's alarm (no cron).
//   line  Transport Victoria disruptions on Adrian's lines (the lines on adrianlam.com's
//         Departures board), during the commute windows he picks. Read from adrianlam.com's
//         HomeDepartures.headsUp() over the HOMEPAGE service binding, so the key stays there.
//         Each disruption is sent once; "no service" and major delays come as high priority.
//   trips Leave-now alerts for Satchel trip bookings (today/tomorrow stops with a time and a
//         place): Satchel works out the leave-by time from Home (Google routes, cached) and
//         Howl sends "Leave by …" 15 minutes before it. Read from Satchel's ChowHome.trips()
//         over the SATCHEL service binding. Each stop is sent once.
//   rain  Rain starting within the hour at home (Open-Meteo 15-minute forecast, no key), at most
//         once every 3 hours, while it's dry now, between the hours he picks.
// Settings live in settings.watch (Settings › Watches). While a watch is on, the pager wakes every
// 10 minutes inside its hours and every 30 minutes outside them.
import { settings, getMeta, setMeta } from './db.js';
import { createMessage } from './send.js';

export const HOME = { name: 'Fairfield', lat: -37.7787, lon: 145.0168 };
export const WATCH_DEFAULTS = {
  line: { on: false, days: [1, 2, 3, 4, 5], from: '06:30', to: '09:30', from2: '16:00', to2: '19:00', planned: false },
  rain: { on: false, days: [0, 1, 2, 3, 4, 5, 6], from: '07:00', to: '21:00', chance: 60 },
  trips: { on: false, days: [0, 1, 2, 3, 4, 5, 6], from: '05:00', to: '23:00' },
};
const LEAD = 15 * 60e3;
const IN_WINDOW_EVERY = 10 * 60e3, OUT_OF_WINDOW_EVERY = 30 * 60e3;
const RAIN_GAP = 3 * 3600e3, SENT_KEEP = 3 * 86400e3;

const hm = (v, d) => (/^([01]\d|2[0-3]):[0-5]\d$/.test(String(v)) ? String(v) : d);
const days = (v, d) => (Array.isArray(v) ? [...new Set(v.map(Number).filter((x) => Number.isInteger(x) && x >= 0 && x <= 6))] : d);
export function cleanWatch(b, cur = WATCH_DEFAULTS) {
  const l = (b && b.line) || {}, r = (b && b.rain) || {}, t = (b && b.trips) || {};
  const cl = { ...WATCH_DEFAULTS.line, ...(cur.line || {}) }, cr = { ...WATCH_DEFAULTS.rain, ...(cur.rain || {}) }, ct = { ...WATCH_DEFAULTS.trips, ...(cur.trips || {}) };
  return {
    line: { on: 'on' in l ? !!l.on : cl.on, days: days(l.days, cl.days), from: hm(l.from, cl.from), to: hm(l.to, cl.to), from2: l.from2 === '' ? '' : hm(l.from2, cl.from2), to2: l.to2 === '' ? '' : hm(l.to2, cl.to2), planned: 'planned' in l ? !!l.planned : cl.planned },
    rain: { on: 'on' in r ? !!r.on : cr.on, days: days(r.days, cr.days), from: hm(r.from, cr.from), to: hm(r.to, cr.to), chance: Math.min(100, Math.max(10, Math.round(Number(r.chance) || cr.chance))) },
    trips: { on: 'on' in t ? !!t.on : ct.on, days: days(t.days, ct.days), from: hm(t.from, ct.from), to: hm(t.to, ct.to) },
  };
}

// Local weekday and minutes since midnight in tz.
function local(now, tz) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(now)).map((x) => [x.type, x.value]));
  return { day: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(p.weekday), mins: Number(p.hour) * 60 + Number(p.minute) };
}
const toMins = (s) => { const [h, m] = String(s).split(':').map(Number); return h * 60 + m; };
function within(mins, from, to) {
  if (!from || !to) return false;
  const a = toMins(from), b = toMins(to);
  return a <= b ? mins >= a && mins < b : mins >= a || mins < b;
}
export function inWindow(w, now, tz) {
  const { day, mins } = local(now, tz);
  if (!w.days.includes(day)) return false;
  return within(mins, w.from, w.to) || within(mins, w.from2, w.to2);
}

const clock = (ms, tz) => new Intl.DateTimeFormat('en-AU', { timeZone: tz, hour: 'numeric', minute: '2-digit' }).format(new Date(ms)).replace(/\s/g, ' ');

// Open-Meteo's 15-minute forecast -> the first wet slot within the hour, if it's dry now.
export function rainSoon(j, chance, now = Date.now()) {
  const m = j && j.minutely_15;
  if (!m || !Array.isArray(m.time)) return null;
  const off = (Number(j.utc_offset_seconds) || 0) * 1000;
  const slots = m.time.map((t, i) => ({ at: Date.parse(`${t}:00Z`) - off, mm: Number((m.precipitation || [])[i]) || 0, p: Number((m.precipitation_probability || [])[i]) || 0 }))
    .filter((s) => s.at + 15 * 60e3 > now && s.at <= now + 60 * 60e3);
  if (!slots.length) return null;
  const nowSlot = slots[0];
  if (nowSlot.mm >= 0.1) return null; // already raining
  const wet = slots.slice(1).find((s) => s.mm >= 0.2 || (s.p >= chance && s.mm > 0));
  return wet ? { at: wet.at, mm: Math.round(wet.mm * 10) / 10, p: wet.p || null } : null;
}

async function lineWatch(env, w, s, now) {
  if (!env.HOMEPAGE || typeof env.HOMEPAGE.headsUp !== 'function') return 0;
  const heads = await env.HOMEPAGE.headsUp();
  const items = ((heads && heads.items) || []).filter((i) => i.kind === 'line' && (w.planned || !i.when));
  const sent = await getMeta(env.DB, 'watch:sent', {});
  let n = 0;
  for (const i of items) {
    if (sent[i.id]) continue;
    sent[i.id] = now;
    const lines = (i.lines || []).join(', ') || 'Transport';
    await createMessage(env, null, {
      fields: {
        title: `${lines}: ${i.effect || 'disruption'}`,
        message: [i.title, i.when ? `From ${clock(Date.parse(i.when), s.tz)}` : null, i.text].filter(Boolean).join('\n'),
        priority: i.major ? '1' : '0', url: i.url || '', url_title: i.url ? 'Details' : '',
      },
      now,
    });
    n++;
  }
  for (const [k, t] of Object.entries(sent)) if (now - t > SENT_KEEP) delete sent[k];
  await setMeta(env.DB, 'watch:sent', sent);
  return n;
}

async function rainWatch(env, w, s, now, fetchFn) {
  const last = Number(await getMeta(env.DB, 'watch:rain', 0)) || 0;
  if (now - last < RAIN_GAP) return 0;
  const res = await fetchFn(`https://api.open-meteo.com/v1/forecast?latitude=${HOME.lat}&longitude=${HOME.lon}&minutely_15=precipitation,precipitation_probability&forecast_minutely_15=8&past_minutely_15=1&timezone=${encodeURIComponent(s.tz)}`);
  if (!res.ok) return 0;
  const soon = rainSoon(await res.json(), w.chance, now);
  if (!soon) return 0;
  await setMeta(env.DB, 'watch:rain', now);
  const mins = Math.max(5, Math.round((soon.at - now) / 60e3 / 5) * 5);
  const bits = [soon.p ? `${soon.p}% chance` : null, soon.mm ? `${soon.mm} mm in 15 min` : null].filter(Boolean).join(', ');
  await createMessage(env, null, {
    fields: { title: `Rain in about ${mins} min`, message: `Rain is likely in ${HOME.name} from about ${clock(soon.at, s.tz)}${bits ? ` (${bits})` : ''}.`, priority: '0' },
    now,
  });
  return 1;
}

// Leave-now for trip bookings. -> how many alerts went out.
export async function tripsWatch(env, w, s, now) {
  if (!env.SATCHEL || typeof env.SATCHEL.trips !== 'function') return 0;
  const r = await env.SATCHEL.trips();
  if (!r || !r.ok) return 0;
  const sent = await getMeta(env.DB, 'watch:trips', {});
  let n = 0;
  for (const x of r.soon || []) {
    const by = Date.parse(x.leaveBy || '');
    if (!by || sent[x.id] || now < by - LEAD || now > Date.parse(x.at)) continue;
    sent[x.id] = now;
    const how = x.by === 'drive' ? 'driving' : 'by public transport';
    await createMessage(env, null, {
      fields: {
        title: `Leave by ${clock(by, s.tz)}: ${x.title}`,
        message: [`${x.minutes} min ${how} from home${x.place ? ` to ${x.place}` : ''}, for ${clock(Date.parse(x.at), s.tz)}.`, x.tripName ? `Trip: ${x.tripName}` : null].filter(Boolean).join('\n'),
        priority: '1', url: x.url || '', url_title: x.url ? 'Open in Satchel' : '',
      },
      now,
    });
    n++;
  }
  for (const [k, t] of Object.entries(sent)) if (now - t > SENT_KEEP) delete sent[k];
  await setMeta(env.DB, 'watch:trips', sent);
  return n;
}

// Runs the watches that are due; returns when the pager should wake next (Infinity: no watch on).
export async function runWatches(env, { now = Date.now(), fetchFn = fetch } = {}) {
  const s = await settings(env.DB);
  const w = cleanWatch(s.watch || {});
  let next = Infinity;
  for (const [kind, run] of [['line', lineWatch], ['rain', rainWatch], ['trips', tripsWatch]]) {
    const cfg = w[kind];
    if (!cfg.on) continue;
    const open = inWindow(cfg, now, s.tz);
    next = Math.min(next, now + (open ? IN_WINDOW_EVERY : OUT_OF_WINDOW_EVERY));
    if (!open) continue;
    try { await run(env, cfg, s, now, fetchFn); } catch (err) { console.error(`watch ${kind}`, err && err.message); }
  }
  return next;
}
