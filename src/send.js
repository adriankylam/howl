// Sending: check a message (Pushover's rules and limits), keep it in the history, push it to
// each device, and repeat emergency alerts until someone acknowledges them.
import { settings, userKey, sha256, OWNER } from './db.js';
import { apnsReady, apnsPayload, sendApns } from './apns.js';
import { sendWebPush } from './webpush.js';
import { isSound } from './sounds.js';

export const LIMITS = {
  message: 1024, title: 250, url: 512, url_title: 100,
  attachment: 1_900_000, // D1 keeps a row up to 2 MB (Pushover allows 5 MB)
  retryMin: 30, expireMax: 10800, monthly: 10000, tags: 10,
};

const int = (v) => (v === undefined || v === null || v === '' ? null : Number.isInteger(Number(v)) ? Number(v) : NaN);
const bool = (v) => v === true || v === 1 || v === '1' || v === 'true';
const str = (v) => (v === undefined || v === null ? '' : String(v));
const month = (now) => new Date(now).toISOString().slice(0, 7);

// Turns Pushover's parameters (form or JSON) into a message, or a list of errors worded
// like Pushover's ("message cannot be blank").
export function parseMessage(f, { defaultSound = 'howl' } = {}) {
  const errors = [];
  const msg = {
    title: str(f.title).trim(),
    message: str(f.message),
    html: bool(f.html) ? 1 : 0,
    mono: bool(f.monospace) ? 1 : 0,
    priority: int(f.priority) ?? 0,
    sound: str(f.sound).trim() || null,
    url: str(f.url).trim() || null,
    url_title: str(f.url_title).trim() || null,
    ts: int(f.timestamp),
    ttl: int(f.ttl),
    retry: int(f.retry),
    expire: int(f.expire),
    callback: str(f.callback).trim() || null,
    tags: str(f.tags).split(',').map((t) => t.trim()).filter(Boolean),
    device: str(f.device).split(',').map((t) => t.trim()).filter(Boolean),
  };
  if (!msg.message.trim()) errors.push('message cannot be blank');
  if (msg.message.length > LIMITS.message) errors.push(`message is too long (${LIMITS.message} characters at most)`);
  if (msg.title.length > LIMITS.title) errors.push(`title is too long (${LIMITS.title} characters at most)`);
  if (msg.url && msg.url.length > LIMITS.url) errors.push(`url is too long (${LIMITS.url} characters at most)`);
  if (msg.url && !/^[a-z][a-z0-9+.-]*:/i.test(msg.url)) errors.push('url is invalid');
  if (msg.url && /^(javascript|data|vbscript):/i.test(msg.url)) errors.push('url is invalid');
  if (msg.url_title && msg.url_title.length > LIMITS.url_title) errors.push(`url_title is too long (${LIMITS.url_title} characters at most)`);
  if (msg.html && msg.mono) errors.push('html and monospace cannot both be set');
  if (!Number.isInteger(msg.priority) || msg.priority < -2 || msg.priority > 2) errors.push('priority is invalid (use -2, -1, 0, 1 or 2)');
  if (msg.sound && !isSound(msg.sound)) errors.push('sound is invalid');
  if (Number.isNaN(msg.ts) || (msg.ts !== null && msg.ts < 0)) errors.push('timestamp is invalid');
  if (Number.isNaN(msg.ttl) || (msg.ttl !== null && msg.ttl <= 0)) errors.push('ttl is invalid');
  if (msg.priority === 2) {
    if (msg.retry === null) errors.push('retry is required for emergency priority');
    else if (Number.isNaN(msg.retry) || msg.retry < LIMITS.retryMin) errors.push(`retry must be at least ${LIMITS.retryMin} seconds`);
    if (msg.expire === null) errors.push('expire is required for emergency priority');
    else if (Number.isNaN(msg.expire) || msg.expire < 1 || msg.expire > LIMITS.expireMax) errors.push(`expire must be between 1 and ${LIMITS.expireMax} seconds`);
    if (msg.callback && !/^https:\/\//i.test(msg.callback)) errors.push('callback must be an https URL');
    if (msg.tags.length > LIMITS.tags) errors.push(`tags: ${LIMITS.tags} at most`);
    msg.ttl = null; // Pushover ignores ttl for emergency alerts
  }
  if (!msg.sound) msg.sound = null; // the app's sound, then the default, at send time
  msg.defaultSound = defaultSound;
  return { msg, errors };
}

// Decodes Pushover's attachment_base64 + attachment_type, or a multipart File.
export async function readAttachment(f) {
  let bytes = null;
  let type = '';
  if (f.attachment && typeof f.attachment === 'object' && typeof f.attachment.arrayBuffer === 'function') {
    bytes = new Uint8Array(await f.attachment.arrayBuffer());
    type = f.attachment.type || '';
  } else if (f.attachment_base64) {
    try { bytes = Uint8Array.from(atob(String(f.attachment_base64).replace(/\s+/g, '')), (c) => c.charCodeAt(0)); } catch { return { error: 'attachment_base64 is not valid base64' }; }
    type = str(f.attachment_type);
  } else return {};
  if (!bytes.length) return {};
  if (bytes.length > LIMITS.attachment) return { error: `attachment is too large (${Math.floor(LIMITS.attachment / 1000)} KB at most)` };
  const sniffed = sniffImage(bytes);
  if (!sniffed) return { error: 'attachment must be a JPEG, PNG, GIF or WebP picture' };
  return { bytes, type: sniffed || type };
}

export function sniffImage(b) {
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return 'image/gif';
  if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45) return 'image/webp';
  return null;
}

// The app a token belongs to (tokens are kept as hashes).
export async function appForToken(db, token) {
  if (!token || !/^[A-Za-z0-9]{30}$/.test(token)) return null;
  return db.prepare('SELECT * FROM apps WHERE token_hash = ?').bind(await sha256(token)).first();
}

// Which devices a user or group key reaches (optionally only the named ones), and which
// people the message is for. A user key is one person's devices; a group key is the devices
// and people in it.
export async function resolveTargets(db, key, names = []) {
  await userKey(db); // makes the owner's row on first use
  const { results: devices } = await db.prepare('SELECT * FROM devices WHERE enabled = 1 ORDER BY created').all();
  let pool = null;
  let who = [];
  const person = /^u[a-z0-9]{29}$/.test(key || '') ? await db.prepare('SELECT id FROM people WHERE key = ?').bind(key).first() : null;
  if (person) { pool = devices.filter((d) => d.person === person.id); who = [person.id]; }
  else if (/^g[a-z0-9]{29}$/.test(key || '')) {
    const g = await db.prepare('SELECT devices, people FROM groups WHERE key = ?').bind(key).first();
    if (g) {
      const ids = new Set(JSON.parse(g.devices || '[]'));
      const members = new Set(JSON.parse(g.people || '[]'));
      pool = devices.filter((d) => ids.has(d.id) || members.has(d.person));
      who = [...new Set([...members, ...pool.map((d) => d.person)])];
    }
  }
  if (!pool) return { error: 'user identifier is invalid' };
  if (names.length) {
    const want = new Set(names.map((n) => n.toLowerCase()));
    const picked = pool.filter((d) => want.has(d.name.toLowerCase()));
    if (!picked.length) return { error: 'device name is not valid for user' };
    return { devices: picked, names: picked.map((d) => d.name), people: who };
  }
  return { devices: pool, names: null, people: who };
}

// The devices a stored message goes to again (emergency repeats).
async function devicesFor(db, m) {
  const ids = m.people ? m.people.slice(1, -1).split(',') : [OWNER];
  const { results } = await db.prepare(`SELECT * FROM devices WHERE enabled = 1 AND person IN (${ids.map(() => '?').join(',')}) ORDER BY created`).bind(...ids).all();
  const names = m.targets ? new Set(JSON.parse(m.targets).map((n) => n.toLowerCase())) : null;
  return names ? results.filter((d) => names.has(d.name.toLowerCase())) : results;
}

// Quiet hours in the owner's time zone. start > end means overnight (22:00 to 07:00).
export function isQuiet(s, now = Date.now()) {
  const q = s.quiet || {};
  if (!q.on) return false;
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: s.tz || 'Australia/Melbourne', hour: '2-digit', minute: '2-digit', weekday: 'short', hourCycle: 'h23' }).formatToParts(new Date(now));
  const get = (t) => (parts.find((p) => p.type === t) || {}).value;
  const mins = Number(get('hour')) * 60 + Number(get('minute'));
  const day = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(get('weekday'));
  const toMin = (hm) => { const [h, m] = String(hm).split(':').map(Number); return h * 60 + (m || 0); };
  const a = toMin(q.start), b = toMin(q.end);
  const days = Array.isArray(q.days) ? q.days : [0, 1, 2, 3, 4, 5, 6];
  if (a === b) return days.includes(day);
  if (a < b) return days.includes(day) && mins >= a && mins < b;
  // Overnight: the evening part counts for today, the morning part for the day it started.
  if (mins >= a) return days.includes(day);
  if (mins < b) return days.includes((day + 6) % 7);
  return false;
}

function receiptKey() {
  const bytes = crypto.getRandomValues(new Uint8Array(29));
  const A = 'abcdefghijkmnopqrstuvwxyz23456789';
  return 'r' + Array.from(bytes, (b) => A[b % A.length]).join('');
}

// Keeps a message and pushes it. app: the apps row (or null for the web form / Howl itself).
// Returns { status: 1, request, receipt? } or { status: 0, errors, http }.
export async function createMessage(env, ctx, { app, key, fields, attachment, now = Date.now(), fetchFn = fetch }) {
  const db = env.DB;
  const s = await settings(db);
  const { msg, errors } = parseMessage(fields, { defaultSound: s.sound });
  const request = crypto.randomUUID();
  if (errors.length) return { status: 0, errors, request, http: 400 };
  const targets = await resolveTargets(db, key || await userKey(db), msg.device);
  if (targets.error) return { status: 0, errors: [targets.error], request, http: 400 };
  if (app) {
    const m = month(now);
    const used = app.month === m ? app.sent : 0;
    if (used >= app.monthly_limit) return { status: 0, errors: [`application has reached its monthly limit of ${app.monthly_limit} messages`], request, http: 429 };
    await db.prepare('UPDATE apps SET month = ?, sent = ?, last_used = ? WHERE id = ?').bind(m, used + 1, now, app.id).run();
  }
  let attachmentId = null;
  if (attachment && attachment.bytes) {
    const id = crypto.randomUUID().replace(/-/g, '').slice(0, 16);
    const k = crypto.randomUUID().replace(/-/g, '');
    await db.prepare('INSERT INTO attachments (id, key, type, data, created) VALUES (?, ?, ?, ?, ?)').bind(id, k, attachment.type, attachment.bytes, now).run();
    attachmentId = `${id}.${k}`;
  }
  const muted = app && app.muted_until && app.muted_until > now;
  const quiet = isQuiet(s, now) || muted;
  const row = {
    request, app_id: app ? app.id : null, title: msg.title || null, message: msg.message, html: msg.html, mono: msg.mono,
    priority: msg.priority, sound: msg.sound || (app && app.sound) || s.sound || 'howl', url: msg.url, url_title: msg.url_title,
    ts: msg.ts ? msg.ts * 1000 : now, created: now, expires_at: msg.ttl ? now + msg.ttl * 1000 : null,
    targets: targets.names ? JSON.stringify(targets.names) : null, attachment: attachmentId,
    tags: msg.tags.length ? `,${msg.tags.join(',')},` : null,
    receipt: msg.priority === 2 ? receiptKey() : null, retry: msg.priority === 2 ? msg.retry : null,
    expire_at: msg.priority === 2 ? now + msg.expire * 1000 : null, callback: msg.priority === 2 ? msg.callback : null,
    quiet: quiet ? 1 : 0, people: targets.people.length ? `,${targets.people.join(',')},` : null,
  };
  const cols = Object.keys(row);
  const saved = await db.prepare(`INSERT INTO messages (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')}) RETURNING id`).bind(...cols.map((c) => row[c])).first();
  const full = { ...row, id: saved.id, app_name: app ? app.name : null, app_icon: app ? app.icon : null };
  const work = (async () => {
    if (msg.priority > -2) await deliver(env, full, targets.devices, { quiet: quiet && msg.priority <= 0, now, fetchFn });
    if (msg.priority === 2) await wakePager(env, now + msg.retry * 1000);
  })().catch((err) => console.error('deliver failed', err && err.stack || err));
  if (ctx && ctx.waitUntil) ctx.waitUntil(work); else await work;
  const out = { status: 1, request, id: saved.id };
  if (row.receipt) out.receipt = row.receipt;
  return out;
}

export function baseUrl(env) { return (env.PUBLIC_URL || 'https://howl.adrianlam.com').replace(/\/$/, ''); }

// Pushes one message to each device. Dead iPhone tokens and browser subscriptions are turned
// off (they come back when the app or page signs up again).
export async function deliver(env, msg, devices, { quiet = false, now = Date.now(), fetchFn = fetch } = {}) {
  const db = env.DB;
  const delivered = [];
  const base = baseUrl(env);
  const critical = env.HOWL_CRITICAL === '1' || env.HOWL_CRITICAL === 1 || env.HOWL_CRITICAL === true;
  for (const d of devices) {
    let ok = false, err = null, gone = false;
    try {
      if (d.kind === 'ios') {
        if (!apnsReady(env)) { err = 'apns_not_set_up'; }
        else {
          const payload = apnsPayload(msg, { quiet, critical, base });
          const opts = { priority: msg.priority >= 0 ? 10 : 5, expiration: msg.expires_at ? Math.floor(msg.expires_at / 1000) : 0, collapse: msg.receipt || undefined, fetchFn };
          let r = await sendApns(env, d, payload, opts);
          // A TestFlight/App Store build uses production, an Xcode build the sandbox: if the
          // token belongs to the other one, try there once and remember it.
          if (!r.ok && r.reason === 'BadDeviceToken') {
            const other = { ...d, apns_env: d.apns_env === 'sandbox' ? 'production' : 'sandbox' };
            const r2 = await sendApns(env, other, payload, opts);
            if (r2.ok) { r = r2; await db.prepare('UPDATE devices SET apns_env = ? WHERE id = ?').bind(other.apns_env, d.id).run(); }
          }
          ok = r.ok; gone = r.gone && !r.ok; if (!ok) err = r.reason || `HTTP ${r.status}`;
        }
      } else if (d.kind === 'web' && d.web_sub) {
        const body = {
          id: msg.id, title: msg.title || msg.app_name || 'Howl', body: plainText(msg), url: msg.url || null,
          priority: msg.priority, receipt: msg.receipt || null, image: msg.attachment ? `/i/${msg.attachment}` : null,
          silent: quiet || msg.priority <= -1 || msg.sound === 'none', app: msg.app_id || null,
        };
        const r = await sendWebPush(db, JSON.parse(d.web_sub), body, { fetchFn, urgency: msg.priority >= 1 ? 'high' : msg.priority <= -1 ? 'low' : 'normal', ttl: msg.expires_at ? Math.max(60, Math.floor((msg.expires_at - now) / 1000)) : 86400 });
        ok = r === 'ok'; gone = r === 'gone'; if (!ok) err = r;
      }
    } catch (e) { err = String(e && e.message || e).slice(0, 200); }
    if (ok) {
      delivered.push(d.name);
      if (d.fails || d.last_error) await db.prepare('UPDATE devices SET fails = 0, last_error = NULL WHERE id = ?').bind(d.id).run();
    } else {
      await db.prepare('UPDATE devices SET fails = fails + 1, last_error = ?, enabled = CASE WHEN ? THEN 0 ELSE enabled END WHERE id = ?').bind(err, gone ? 1 : 0, d.id).run();
    }
  }
  await db.prepare('UPDATE messages SET last_sent = ?, delivered = ? WHERE id = ?').bind(now, JSON.stringify(delivered), msg.id).run();
  return delivered;
}

function plainText(msg) {
  let t = String(msg.message || '');
  if (msg.html) t = t.replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
  return t.length > 500 ? t.slice(0, 499) + '…' : t;
}

export async function wakePager(env, at) {
  if (!env.PAGER) return;
  const stub = env.PAGER.get(env.PAGER.idFromName('pager'));
  await stub.wake(at);
}

// Acknowledges an emergency alert (by message id or receipt). Calls the sender's callback.
export async function acknowledge(env, ctx, { id, receipt, by = 'web', now = Date.now(), fetchFn = fetch }) {
  const db = env.DB;
  const msg = receipt
    ? await db.prepare('SELECT * FROM messages WHERE receipt = ?').bind(receipt).first()
    : await db.prepare('SELECT * FROM messages WHERE id = ?').bind(id).first();
  if (!msg) return { ok: false, code: 'not_found' };
  if (msg.priority !== 2 || !msg.receipt) {
    await db.prepare('UPDATE messages SET read = 1 WHERE id = ?').bind(msg.id).run();
    return { ok: true, read: true };
  }
  if (msg.acked_at) return { ok: true, already: true, acked_at: msg.acked_at };
  await db.prepare('UPDATE messages SET acked_at = ?, acked_by = ?, read = 1 WHERE id = ? AND acked_at IS NULL').bind(now, String(by).slice(0, 60), msg.id).run();
  if (msg.callback) {
    const user = await userKey(db);
    const body = new URLSearchParams({
      receipt: msg.receipt, acknowledged: '1', acknowledged_at: String(Math.floor(now / 1000)),
      acknowledged_by: user, acknowledged_by_device: String(by).slice(0, 60),
    });
    const call = fetchFn(msg.callback, { method: 'POST', body, headers: { 'content-type': 'application/x-www-form-urlencoded', 'user-agent': 'Howl' }, redirect: 'manual' })
      .then((r) => (r.ok ? db.prepare('UPDATE messages SET called_back_at = ? WHERE id = ?').bind(Date.now(), msg.id).run() : null))
      .catch(() => null);
    if (ctx && ctx.waitUntil) ctx.waitUntil(call); else await call;
  }
  // Clear the alert from the other phones: a silent push tells the app to remove it.
  const clear = clearOnDevices(env, msg, { fetchFn }).catch(() => null);
  if (ctx && ctx.waitUntil) ctx.waitUntil(clear); else await clear;
  return { ok: true, acked_at: now };
}

export function receiptStatus(msg, user, now = Date.now()) {
  const sec = (ms) => (ms ? Math.floor(ms / 1000) : 0);
  const expired = !msg.acked_at && (msg.cancelled || msg.expire_at <= now);
  return {
    status: 1,
    acknowledged: msg.acked_at ? 1 : 0, acknowledged_at: sec(msg.acked_at),
    acknowledged_by: msg.acked_at ? user : '', acknowledged_by_device: msg.acked_at ? msg.acked_by || '' : '',
    last_delivered_at: sec(msg.last_sent), expired: expired ? 1 : 0, expires_at: sec(msg.expire_at),
    called_back: msg.called_back_at ? 1 : 0, called_back_at: sec(msg.called_back_at),
  };
}

// The pager's job (Durable Object alarm): send due emergency repeats, then once a day delete
// history past keep_days. Returns when to run next.
export async function runPager(env, { now = Date.now(), fetchFn = fetch } = {}) {
  const db = env.DB;
  const { results } = await db.prepare(`SELECT m.*, a.name AS app_name, a.icon AS app_icon FROM messages m LEFT JOIN apps a ON a.id = m.app_id
    WHERE m.receipt IS NOT NULL AND m.priority = 2 AND m.acked_at IS NULL AND m.cancelled = 0 AND m.expire_at > ? LIMIT 50`).bind(now).all();
  let next = Infinity;
  for (const m of results) {
    const due = (m.last_sent || m.created) + m.retry * 1000;
    if (due <= now + 1000) {
      await deliver(env, m, await devicesFor(db, m), { now, fetchFn });
      const again = now + m.retry * 1000;
      if (again < m.expire_at) next = Math.min(next, again);
    } else next = Math.min(next, due);
  }
  const s = await settings(db);
  const lastPurge = Number((await db.prepare("SELECT value FROM meta WHERE key = 'purged'").first() || {}).value || 0);
  if (now - lastPurge > 20 * 3600 * 1000) {
    const cut = now - Math.max(1, Number(s.keep_days) || 90) * 86400000;
    await db.batch([
      db.prepare('DELETE FROM attachments WHERE id IN (SELECT substr(attachment, 1, 16) FROM messages WHERE attachment IS NOT NULL AND (created < ? OR (expires_at IS NOT NULL AND expires_at < ?)))').bind(cut, now),
      db.prepare('DELETE FROM messages WHERE created < ? OR (expires_at IS NOT NULL AND expires_at < ?)').bind(cut, now),
      db.prepare("INSERT INTO meta (key, value) VALUES ('purged', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(String(now)),
    ]);
  }
  return Math.min(next, now + 24 * 3600 * 1000);
}

// Background push so the Dogear app reloads its Howl widget (glances). iOS decides when to
// wake the app, so a widget can lag by a few minutes; the widget also refreshes itself.
export async function pokeGlances(env, devices, { fetchFn = fetch } = {}) {
  if (!apnsReady(env)) return 0;
  let n = 0;
  for (const d of devices.filter((x) => x.kind === 'ios')) {
    const r = await sendApns(env, d, { aps: { 'content-available': 1 }, howl: { glance: 1 } }, { pushType: 'background', collapse: 'glance', fetchFn }).catch(() => ({ ok: false }));
    if (r.ok) n++;
  }
  return n;
}

// Silent push that removes an acknowledged or cancelled emergency alert from the other phones.
export async function clearOnDevices(env, msg, { fetchFn = fetch } = {}) {
  if (!apnsReady(env)) return 0;
  const { results } = await env.DB.prepare("SELECT * FROM devices WHERE enabled = 1 AND kind = 'ios'").all();
  for (const d of results) {
    await sendApns(env, d, { aps: { 'content-available': 1 }, howl: { clear: msg.id } }, { pushType: 'background', fetchFn }).catch(() => null);
  }
  return results.length;
}
