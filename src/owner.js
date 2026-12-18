// The owner's API, /api/v1/*: history, sending from the web, apps and tokens, devices,
// groups and settings. Reached two ways:
//   - howl.adrianlam.com in a browser, behind Cloudflare Access (src/worker.js checks it)
//   - Dogear's Alerts tab, over the HowlApp service binding (Dogear checks its own owner)
import { router, json, error } from './lib/http.js';
import { settings, setMeta, userKey, makeKey, sha256, people, forPerson, OWNER, DEFAULT_SETTINGS } from './db.js';
import { SOUNDS, isSound } from './sounds.js';
import { createMessage, readAttachment, acknowledge, deliver, wakePager, clearOnDevices, LIMITS } from './send.js';
import { cleanWatch } from './watch.js';
import { apnsReady, iconTag } from './apns.js';
import { vapidKeys, PUSH_HOSTS } from './webpush.js';

async function body(req) { try { return await req.json(); } catch { return null; } }
const ICON = /^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/;
const MAX_DEVICES = 20;

function cleanIcon(v) {
  if (v === undefined) return undefined;
  if (v === null || v === '') return null;
  const s = String(v);
  if (ICON.test(s) && s.length <= 80_000) return s;
  if ([...s].length <= 2 && s.length <= 16) return s; // an emoji
  return false;
}

function appOut(a) {
  const m = new Date().toISOString().slice(0, 7);
  return { id: a.id, name: a.name, icon: a.icon, sound: a.sound, monthly_limit: a.monthly_limit, sent_this_month: a.month === m ? a.sent : 0, muted_until: a.muted_until, created: a.created, last_used: a.last_used, token_tail: a.token_tail, token: a.system ? null : a.token || null, system: !!a.system };
}

function deviceOut(d) {
  return { id: d.id, person: d.person || OWNER, name: d.name, kind: d.kind, enabled: !!d.enabled, created: d.created, last_seen: d.last_seen, last_error: d.last_error, fails: d.fails, apns_env: d.apns_env };
}

export function messageOut(m) {
  return {
    id: m.id, app: m.app_id ? { id: m.app_id, name: m.app_name || 'Deleted app', icon: m.app_icon || null } : null,
    title: m.title, message: m.message, html: !!m.html, monospace: !!m.mono, priority: m.priority, sound: m.sound,
    url: m.url, url_title: m.url_title, ts: m.ts, created: m.created, expires_at: m.expires_at,
    devices: m.targets ? JSON.parse(m.targets) : null, delivered: m.delivered ? JSON.parse(m.delivered) : null,
    image: m.attachment || null, receipt: m.receipt, retry: m.retry, expire_at: m.expire_at,
    acked_at: m.acked_at, acked_by: m.acked_by, cancelled: !!m.cancelled, read: !!m.read, quiet: !!m.quiet,
    tags: m.tags ? m.tags.slice(1, -1).split(',') : [], to: m.people ? m.people.slice(1, -1).split(',') : [OWNER],
  };
}

// The person a request is for: ctx.person when Dogear names someone other than the owner,
// else the owner (who also manages everything).
const me = (ctx) => (ctx && ctx.person ? ctx.person : null);
const whoId = (ctx) => (me(ctx) ? me(ctx).id : OWNER);
function personOut(p, devices = []) {
  return { id: p.id, name: p.name, email: p.email, key: p.key, owner: p.id === OWNER, created: p.created, devices: devices.filter((d) => (d.person || OWNER) === p.id).length };
}
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/;
async function mine(env, ctx, id) {
  const m = await env.DB.prepare(`${SELECT_MSG} WHERE m.id = ?`).bind(Number(id)).first();
  if (!m) return null;
  if (!me(ctx)) return m;
  return (m.people || `,${OWNER},`).includes(`,${me(ctx).id},`) ? m : null;
}
async function myDevice(env, ctx, id) {
  const d = await env.DB.prepare('SELECT * FROM devices WHERE id = ?').bind(id).first();
  if (!d || (me(ctx) && d.person !== me(ctx).id)) return null;
  return d;
}

const SELECT_MSG = 'SELECT m.*, a.name AS app_name, a.icon AS app_icon FROM messages m LEFT JOIN apps a ON a.id = m.app_id';

// Makes (or finds) an app by name for senders inside Adrian's own Workers (Kennel), which
// send over a service binding and never see a token.
export async function systemApp(db, name, { icon = null } = {}) {
  const clean = String(name || 'Howl').slice(0, 60);
  const found = await db.prepare('SELECT * FROM apps WHERE name = ? AND system = 1').bind(clean).first();
  if (found) return found;
  const id = crypto.randomUUID().slice(0, 8);
  const token = makeKey('a');
  await db.prepare('INSERT INTO apps (id, name, token_hash, token_tail, icon, created, system) VALUES (?, ?, ?, ?, ?, ?, 1) ON CONFLICT DO NOTHING')
    .bind(id, clean, await sha256(token), token.slice(-4), icon, Date.now()).run();
  return db.prepare('SELECT * FROM apps WHERE name = ? AND system = 1').bind(clean).first();
}

export function makeOwnerApi() {
  return router({
    'GET /api/v1/health': async (req, env) => {
      const since = Date.now() - 86400000;
      const row = await env.DB.prepare('SELECT COUNT(*) AS n FROM messages WHERE created > ?').bind(since).first();
      const { results } = await env.DB.prepare('SELECT name, enabled, last_error, fails FROM devices').all();
      return json({ ok: true, apns: apnsReady(env), last24h: row.n, devices: results.length, failing: results.filter((d) => d.fails > 0 || !d.enabled).map((d) => d.name) });
    },

    'GET /api/v1/overview': async (req, env, ctx) => {
      const db = env.DB;
      const p = me(ctx);
      if (p) {
        const f = forPerson(p.id, 'people');
        const [devices, unread, s] = await Promise.all([
          db.prepare('SELECT * FROM devices WHERE person = ? ORDER BY created').bind(p.id).all(),
          db.prepare(`SELECT COUNT(*) AS n FROM messages WHERE read = 0 AND ${f.sql}`).bind(f.arg).first(),
          settings(db),
        ]);
        return json({
          role: 'person', person: { id: p.id, name: p.name, email: p.email }, user_key: p.key,
          settings: { ...s, email: { ...DEFAULT_SETTINGS.email, on: false } }, sounds: SOUNDS, limits: LIMITS, apns: apnsReady(env), critical: env.HOWL_CRITICAL === '1',
          email: null, api: (env.PUBLIC_URL || 'https://howl.adrianlam.com').replace(/\/$/, ''),
          apps: [], devices: devices.results.map(deviceOut), groups: [], people: [], unread: unread.n,
        });
      }
      const key = await userKey(db);
      const f = forPerson(OWNER, 'people');
      const [apps, devices, groups, unread, s, everyone] = await Promise.all([
        db.prepare('SELECT * FROM apps ORDER BY system, name').all(),
        db.prepare('SELECT * FROM devices ORDER BY created').all(),
        db.prepare('SELECT * FROM groups ORDER BY name').all(),
        db.prepare(`SELECT COUNT(*) AS n FROM messages WHERE read = 0 AND ${f.sql}`).bind(f.arg).first(),
        settings(db), people(db),
      ]);
      return json({
        user_key: key, settings: s, sounds: SOUNDS, limits: LIMITS, apns: apnsReady(env), critical: env.HOWL_CRITICAL === '1',
        email: s.email.address || env.EMAIL_ADDRESS || null, api: (env.PUBLIC_URL || 'https://howl.adrianlam.com').replace(/\/$/, ''),
        apps: apps.results.map(appOut), devices: devices.results.map(deviceOut),
        groups: groups.results.map((g) => ({ key: g.key, name: g.name, devices: JSON.parse(g.devices || '[]'), people: JSON.parse(g.people || '[]') })),
        people: everyone.map((p) => personOut(p, devices.results)), role: 'owner', unread: unread.n,
      });
    },

    // History, newest first. ?before=<id> pages back, ?app=<id>, ?q=<words>, ?pending=1.
    'GET /api/v1/messages': async (req, env, ctx, p, url) => {
      const where = [];
      const args = [];
      const person = me(ctx) ? me(ctx).id : url.searchParams.get('person');
      if (person) { const f = forPerson(person); where.push(f.sql); args.push(f.arg); }
      const before = Number(url.searchParams.get('before') || 0);
      if (before) { where.push('m.id < ?'); args.push(before); }
      const app = url.searchParams.get('app');
      if (app === 'howl') where.push('m.app_id IS NULL');
      else if (app) { where.push('m.app_id = ?'); args.push(app); }
      const q = (url.searchParams.get('q') || '').trim();
      if (q) { where.push("(m.title LIKE ? ESCAPE '\\' OR m.message LIKE ? ESCAPE '\\')"); const like = `%${q.replace(/[\\%_]/g, (c) => '\\' + c)}%`; args.push(like, like); }
      if (url.searchParams.get('pending') === '1') { where.push('m.priority = 2 AND m.acked_at IS NULL AND m.cancelled = 0 AND m.expire_at > ?'); args.push(Date.now()); }
      const pr = url.searchParams.get('priority');
      if (pr !== null && pr !== '') { where.push('m.priority >= ?'); args.push(Number(pr)); }
      const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit') || 50)));
      const sql = `${SELECT_MSG}${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY m.id DESC LIMIT ${limit + 1}`;
      const { results } = await env.DB.prepare(sql).bind(...args).all();
      const more = results.length > limit;
      return json({ messages: results.slice(0, limit).map(messageOut), more, now: Date.now() });
    },

    'GET /api/v1/messages/:id': async (req, env, ctx, { id }) => {
      const m = await mine(env, ctx, id);
      return m ? json(messageOut(m)) : error(404, 'not_found', 'That alert is gone');
    },

    // Send from the web form (or Dogear). Same rules as the API; no token needed.
    'POST /api/v1/messages': async (req, env, ctx) => {
      const b = await body(req);
      if (!b) return error(400, 'bad_request', 'Send JSON');
      let app = null;
      if (b.app) {
        app = await env.DB.prepare('SELECT * FROM apps WHERE id = ?').bind(String(b.app)).first();
        if (!app) return error(400, 'bad_app', 'That app is gone');
      }
      const att = await readAttachment(b);
      if (att.error) return error(400, 'bad_attachment', att.error);
      const key = b.user || b.group ? String(b.user || b.group) : undefined;
      const r = await createMessage(env, ctx, { app, key, fields: b, attachment: att });
      if (!r.status) return error(r.http || 400, 'invalid', r.errors.join('; '), { extra: { errors: r.errors } });
      return json({ ok: true, id: r.id, receipt: r.receipt || null });
    },

    'POST /api/v1/messages/:id/ack': async (req, env, ctx, { id }) => {
      const b = await body(req) || {};
      if (!await mine(env, ctx, id)) return error(404, 'not_found', 'That alert is gone');
      const r = await acknowledge(env, ctx, { id: Number(id), by: b.device || 'web' });
      return r.ok ? json(r) : error(404, 'not_found', 'That alert is gone');
    },

    'POST /api/v1/messages/:id/cancel': async (req, env, ctx, { id }) => {
      const m = await env.DB.prepare('SELECT * FROM messages WHERE id = ?').bind(Number(id)).first();
      if (!m) return error(404, 'not_found', 'That alert is gone');
      await env.DB.prepare('UPDATE messages SET cancelled = 1 WHERE id = ? AND acked_at IS NULL').bind(m.id).run();
      const clear = clearOnDevices(env, m).catch(() => null);
      if (ctx && ctx.waitUntil) ctx.waitUntil(clear); else await clear;
      return json({ ok: true });
    },

    // Marks your own alerts read (the owner seeing someone else's leaves them unread for them).
    'POST /api/v1/messages/read': async (req, env, ctx) => {
      const b = await body(req) || {};
      const f = forPerson(whoId(ctx), 'people');
      if (Array.isArray(b.ids) && b.ids.length) {
        const ids = b.ids.slice(0, 200).map(Number).filter(Number.isInteger);
        await env.DB.prepare(`UPDATE messages SET read = 1 WHERE ${f.sql} AND id IN (${ids.map(() => '?').join(',')})`).bind(f.arg, ...ids).run();
      } else await env.DB.prepare(`UPDATE messages SET read = 1 WHERE read = 0 AND ${f.sql}`).bind(f.arg).run();
      return json({ ok: true });
    },

    'DELETE /api/v1/messages/:id': async (req, env, ctx, { id }) => {
      const m = await env.DB.prepare('SELECT attachment FROM messages WHERE id = ?').bind(Number(id)).first();
      if (!m) return json({ ok: true });
      const stmts = [env.DB.prepare('DELETE FROM messages WHERE id = ?').bind(Number(id))];
      if (m.attachment) stmts.push(env.DB.prepare('DELETE FROM attachments WHERE id = ?').bind(m.attachment.slice(0, 16)));
      await env.DB.batch(stmts);
      return json({ ok: true });
    },

    // Deletes the history (all, or one app's). Emergency alerts still waiting are kept.
    'POST /api/v1/messages/clear': async (req, env) => {
      const b = await body(req) || {};
      const keep = '(priority = 2 AND acked_at IS NULL AND cancelled = 0 AND expire_at > ?)';
      const now = Date.now();
      const appCond = b.app === 'howl' ? ' AND app_id IS NULL' : b.app ? ' AND app_id = ?' : '';
      const args = b.app && b.app !== 'howl' ? [now, String(b.app)] : [now];
      await env.DB.batch([
        env.DB.prepare(`DELETE FROM attachments WHERE id IN (SELECT substr(attachment, 1, 16) FROM messages WHERE attachment IS NOT NULL AND NOT ${keep}${appCond})`).bind(...args),
        env.DB.prepare(`DELETE FROM messages WHERE NOT ${keep}${appCond}`).bind(...args),
      ]);
      return json({ ok: true });
    },

    // A message's picture, for the history (owner only; the phone uses /i/<id>.<key>).
    // An app logo from the open Dashboard Icons set (Apache-2.0), found by name in
    // public/icon-index.json. Fetched here so the page's CSP can stay 'self'.
    'GET /api/v1/logo-index': async (req, env) => {
      const r = await env.ASSETS.fetch(new Request(new URL('/icon-index.json', req.url)));
      return new Response(r.body, { status: r.status, headers: { 'content-type': 'application/json', 'cache-control': 'private, max-age=86400' } });
    },
    'GET /api/v1/logo/:name': async (req, env, ctx, { name }) => {
      if (!/^[a-z0-9][a-z0-9.-]{0,79}$/.test(name)) return error(400, 'bad_name', 'Unknown icon');
      let r;
      try {
        r = await fetch(`https://raw.githubusercontent.com/homarr-labs/dashboard-icons/main/png/${name}.png`, { cf: { cacheTtl: 604800, cacheEverything: true } });
      } catch { return error(502, 'logo_failed', 'Could not reach the icon library'); }
      if (!r.ok) return error(404, 'not_found', 'No icon with that name');
      const buf = await r.arrayBuffer();
      if (buf.byteLength > 2_000_000) return error(413, 'too_big', 'That icon is too big');
      return new Response(buf, { headers: { 'content-type': 'image/png', 'cache-control': 'private, max-age=604800', 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'" } });
    },
    'GET /api/v1/i/:att': async (req, env, ctx, { att }) => {
      if (me(ctx)) {
        const f = forPerson(me(ctx).id, 'people');
        const ok = await env.DB.prepare(`SELECT 1 FROM messages WHERE attachment = ? AND ${f.sql}`).bind(String(att).replace(/\.(jpg|jpeg|png|gif|webp)$/, ''), f.arg).first();
        if (!ok) return error(404, 'not_found', 'That picture is gone');
      }
      return attachmentResponse(env, att);
    },

    'GET /api/v1/glances': async (req, env) => {
      const { results } = await env.DB.prepare('SELECT * FROM glances').all();
      return json({ glances: results });
    },

    // ---- Apps and tokens ----
    'POST /api/v1/apps': async (req, env) => {
      const b = await body(req) || {};
      const name = String(b.name || '').trim().slice(0, 60);
      if (!name) return error(400, 'bad_name', 'Give the app a name');
      const icon = cleanIcon(b.icon);
      if (icon === false) return error(400, 'bad_icon', 'The icon must be an emoji or a PNG, JPEG, WebP or GIF under 60 KB');
      if (b.sound && !isSound(b.sound)) return error(400, 'bad_sound', 'Unknown sound');
      const { n } = await env.DB.prepare('SELECT COUNT(*) AS n FROM apps').first();
      if (n >= 100) return error(409, 'too_many', 'Up to 100 apps');
      const id = crypto.randomUUID().slice(0, 8);
      const token = makeKey('a');
      // New apps are silent unless a sound is picked (Adrian, 13 Dec).
      const sound = b.sound === undefined ? 'none' : b.sound || null;
      await env.DB.prepare('INSERT INTO apps (id, name, token_hash, token_tail, token, icon, sound, monthly_limit, created) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .bind(id, name, await sha256(token), token.slice(-4), token, icon ?? null, sound, Math.min(100000, Math.max(1, Number(b.monthly_limit) || 10000)), Date.now()).run();
      const app = await env.DB.prepare('SELECT * FROM apps WHERE id = ?').bind(id).first();
      return json({ app: appOut(app), token });
    },

    'PATCH /api/v1/apps/:id': async (req, env, ctx, { id }) => {
      const b = await body(req) || {};
      const app = await env.DB.prepare('SELECT * FROM apps WHERE id = ?').bind(id).first();
      if (!app) return error(404, 'not_found', 'That app is gone');
      const icon = cleanIcon(b.icon);
      if (icon === false) return error(400, 'bad_icon', 'The icon must be an emoji or a PNG, JPEG, WebP or GIF under 60 KB');
      if (b.sound && !isSound(b.sound)) return error(400, 'bad_sound', 'Unknown sound');
      const next = {
        name: b.name !== undefined ? String(b.name).trim().slice(0, 60) || app.name : app.name,
        icon: icon !== undefined ? icon : app.icon,
        sound: b.sound !== undefined ? b.sound || null : app.sound,
        monthly_limit: b.monthly_limit !== undefined ? Math.min(100000, Math.max(1, Number(b.monthly_limit) || 10000)) : app.monthly_limit,
        muted_until: b.muted_until !== undefined ? (b.muted_until ? Number(b.muted_until) : null) : app.muted_until,
      };
      await env.DB.prepare('UPDATE apps SET name = ?, icon = ?, sound = ?, monthly_limit = ?, muted_until = ? WHERE id = ?')
        .bind(next.name, next.icon, next.sound, next.monthly_limit, next.muted_until, id).run();
      return json({ app: appOut({ ...app, ...next }) });
    },

    // A new token; the old one stops working at once.
    'POST /api/v1/apps/:id/token': async (req, env, ctx, { id }) => {
      const app = await env.DB.prepare('SELECT * FROM apps WHERE id = ?').bind(id).first();
      if (!app) return error(404, 'not_found', 'That app is gone');
      if (app.system) return error(400, 'system_app', `${app.name} sends from inside your own Workers and has no token`);
      const token = makeKey('a');
      await env.DB.prepare('UPDATE apps SET token_hash = ?, token_tail = ?, token = ? WHERE id = ?').bind(await sha256(token), token.slice(-4), token, id).run();
      return json({ token });
    },

    'DELETE /api/v1/apps/:id': async (req, env, ctx, { id }) => {
      await env.DB.prepare('DELETE FROM apps WHERE id = ?').bind(id).run();
      return json({ ok: true });
    },

    // ---- Devices ----
    // The Dogear app signs its iPhone up (and again whenever iOS gives it a new token).
    'POST /api/v1/devices/ios': async (req, env, ctx) => {
      const person = whoId(ctx);
      const b = await body(req) || {};
      const token = String(b.token || '');
      if (!/^[0-9a-f]{32,200}$/i.test(token)) return error(400, 'bad_token', 'That is not an APNs device token');
      const envName = b.env === 'sandbox' ? 'sandbox' : 'production';
      const now = Date.now();
      const existing = await env.DB.prepare("SELECT * FROM devices WHERE apns = ? OR (kind = 'ios' AND id = ?)").bind(token, String(b.id || '')).first();
      if (existing) {
        // The same phone signed in as someone else now gets their alerts instead.
        await env.DB.prepare('UPDATE devices SET apns = ?, apns_env = ?, last_seen = ?, enabled = 1, fails = 0, last_error = NULL, person = ? WHERE id = ?').bind(token, envName, now, person, existing.id).run();
        return json({ device: deviceOut({ ...existing, apns: token, apns_env: envName, enabled: 1, last_seen: now, fails: 0, last_error: null, person }) });
      }
      const fail = await roomFor(env);
      if (fail) return fail;
      const id = crypto.randomUUID().slice(0, 8);
      const name = await freeName(env, cleanName(b.name) || 'iPhone');
      await env.DB.prepare("INSERT INTO devices (id, name, kind, apns, apns_env, created, last_seen, person) VALUES (?, ?, 'ios', ?, ?, ?, ?, ?)").bind(id, name, token, envName, now, now, person).run();
      return json({ device: deviceOut({ id, name, kind: 'ios', enabled: 1, created: now, last_seen: now, fails: 0, apns_env: envName, person }) });
    },

    'GET /api/v1/push/key': async (req, env) => json({ key: (await vapidKeys(env.DB)).pub }),

    'POST /api/v1/devices/web': async (req, env) => {
      const b = await body(req) || {};
      const s = b.subscription;
      let host = '';
      try { host = new URL(s.endpoint).hostname; } catch { /* checked below */ }
      if (!s || !/^https:/.test(s.endpoint || '') || !PUSH_HOSTS.test(host) || !s.keys || !s.keys.p256dh || !s.keys.auth) {
        return error(400, 'bad_subscription', 'That is not a push subscription from a known browser');
      }
      const sub = JSON.stringify({ endpoint: s.endpoint, p256dh: String(s.keys.p256dh), auth: String(s.keys.auth) });
      const { results } = await env.DB.prepare("SELECT * FROM devices WHERE kind = 'web'").all();
      const existing = results.find((d) => JSON.parse(d.web_sub || '{}').endpoint === s.endpoint);
      const now = Date.now();
      if (existing) {
        await env.DB.prepare('UPDATE devices SET web_sub = ?, enabled = 1, last_seen = ?, fails = 0, last_error = NULL WHERE id = ?').bind(sub, now, existing.id).run();
        return json({ device: deviceOut({ ...existing, enabled: 1, last_seen: now }) });
      }
      const fail = await roomFor(env);
      if (fail) return fail;
      const id = crypto.randomUUID().slice(0, 8);
      const name = await freeName(env, cleanName(b.name) || 'Browser');
      await env.DB.prepare("INSERT INTO devices (id, name, kind, web_sub, created, last_seen) VALUES (?, ?, 'web', ?, ?, ?)").bind(id, name, sub, now, now).run();
      return json({ device: deviceOut({ id, name, kind: 'web', enabled: 1, created: now, last_seen: now, fails: 0 }) });
    },

    'PATCH /api/v1/devices/:id': async (req, env, ctx, { id }) => {
      const b = await body(req) || {};
      const d = await myDevice(env, ctx, id);
      if (!d) return error(404, 'not_found', 'That device is gone');
      let person = d.person;
      if (b.person !== undefined && !me(ctx)) {
        if (!await env.DB.prepare('SELECT 1 FROM people WHERE id = ?').bind(String(b.person)).first()) return error(400, 'bad_person', 'That person is gone');
        person = String(b.person);
      }
      let name = d.name;
      if (b.name !== undefined) {
        name = cleanName(b.name);
        if (!name) return error(400, 'bad_name', 'Device names are up to 25 letters, digits, - or _ (Pushover\'s rule)');
        const clash = await env.DB.prepare('SELECT id FROM devices WHERE name = ? AND id != ?').bind(name, id).first();
        if (clash) return error(409, 'name_taken', 'Another device has that name');
      }
      const enabled = b.enabled !== undefined ? (b.enabled ? 1 : 0) : d.enabled;
      await env.DB.prepare('UPDATE devices SET name = ?, enabled = ?, person = ? WHERE id = ?').bind(name, enabled, person, id).run();
      return json({ device: deviceOut({ ...d, name, enabled, person }) });
    },

    'DELETE /api/v1/devices/:id': async (req, env, ctx, { id }) => {
      if (!await myDevice(env, ctx, id)) return json({ ok: true });
      await env.DB.prepare('DELETE FROM devices WHERE id = ?').bind(id).run();
      return json({ ok: true });
    },

    'POST /api/v1/devices/:id/test': async (req, env, ctx, { id }) => {
      const d = await myDevice(env, ctx, id);
      if (!d) return error(404, 'not_found', 'That device is gone');
      const owner = await env.DB.prepare('SELECT key FROM people WHERE id = ?').bind(d.person || OWNER).first();
      const r = await createMessage(env, null, { key: owner ? owner.key : undefined, fields: { title: 'Howl', message: `Alerts work on ${d.name}.`, device: d.name } });
      if (!r.status) return error(400, 'invalid', r.errors.join('; '));
      const after = await env.DB.prepare('SELECT delivered FROM messages WHERE id = ?').bind(r.id).first();
      const fresh = await env.DB.prepare('SELECT * FROM devices WHERE id = ?').bind(id).first();
      const ok = JSON.parse(after.delivered || '[]').includes(d.name);
      return json({ ok, error: ok ? null : fresh.last_error });
    },

    // ---- Groups ----
    'POST /api/v1/groups': async (req, env) => {
      const b = await body(req) || {};
      const name = String(b.name || '').trim().slice(0, 60);
      if (!name) return error(400, 'bad_name', 'Give the group a name');
      const key = makeKey('g');
      const devices = await knownDevices(env, b.devices);
      const members = await knownPeople(env, b.people);
      await env.DB.prepare('INSERT INTO groups (key, name, devices, people, created) VALUES (?, ?, ?, ?, ?)').bind(key, name, JSON.stringify(devices), JSON.stringify(members), Date.now()).run();
      return json({ group: { key, name, devices, people: members } });
    },

    'PATCH /api/v1/groups/:key': async (req, env, ctx, { key }) => {
      const b = await body(req) || {};
      const g = await env.DB.prepare('SELECT * FROM groups WHERE key = ?').bind(key).first();
      if (!g) return error(404, 'not_found', 'That group is gone');
      const name = b.name !== undefined ? String(b.name).trim().slice(0, 60) || g.name : g.name;
      const devices = b.devices !== undefined ? await knownDevices(env, b.devices) : JSON.parse(g.devices);
      const members = b.people !== undefined ? await knownPeople(env, b.people) : JSON.parse(g.people || '[]');
      await env.DB.prepare('UPDATE groups SET name = ?, devices = ?, people = ? WHERE key = ?').bind(name, JSON.stringify(devices), JSON.stringify(members), key).run();
      return json({ group: { key, name, devices, people: members } });
    },

    'DELETE /api/v1/groups/:key': async (req, env, ctx, { key }) => {
      await env.DB.prepare('DELETE FROM groups WHERE key = ?').bind(key).run();
      return json({ ok: true });
    },

    // ---- Settings ----
    'PUT /api/v1/settings': async (req, env) => {
      const b = await body(req) || {};
      const cur = await settings(env.DB);
      const hm = (v, d) => (/^([01]\d|2[0-3]):[0-5]\d$/.test(String(v)) ? String(v) : d);
      const next = {
        tz: typeof b.tz === 'string' && b.tz.length < 60 && validTz(b.tz) ? b.tz : cur.tz,
        sound: b.sound && isSound(b.sound) ? b.sound : cur.sound,
        keep_days: b.keep_days ? Math.min(3650, Math.max(1, Number(b.keep_days) || 90)) : cur.keep_days,
        quiet: b.quiet ? {
          on: !!b.quiet.on, start: hm(b.quiet.start, cur.quiet.start), end: hm(b.quiet.end, cur.quiet.end),
          days: Array.isArray(b.quiet.days) ? [...new Set(b.quiet.days.map(Number).filter((d) => d >= 0 && d <= 6))] : cur.quiet.days,
        } : cur.quiet,
        email: b.email ? emailSettings(b.email, cur.email) : cur.email,
        watch: b.watch ? cleanWatch(b.watch, cur.watch) : cur.watch,
      };
      await setMeta(env.DB, 'settings', next);
      // A watch just turned on: wake the pager now so it starts checking.
      if (next.watch.line.on || next.watch.rain.on || (next.watch.trips && next.watch.trips.on)) await wakePager(env, Date.now() + 2000).catch(() => {});
      return json({ settings: next });
    },

    // A new user key for you (or, through Dogear, for the person signed in).
    'POST /api/v1/user-key': async (req, env, ctx) => {
      await userKey(env.DB);
      const key = makeKey('u');
      await env.DB.prepare('UPDATE people SET key = ? WHERE id = ?').bind(key, whoId(ctx)).run();
      if (!me(ctx)) await setMeta(env.DB, 'user_key', key);
      return json({ user_key: key });
    },

    // ---- People (owner only) ----
    'POST /api/v1/people': async (req, env) => {
      const b = await body(req) || {};
      const name = String(b.name || '').trim().slice(0, 60);
      const email = String(b.email || '').trim().toLowerCase();
      if (!name) return error(400, 'bad_name', 'Give them a name');
      if (email && !EMAIL.test(email)) return error(400, 'bad_email', 'That email address doesn\'t look right');
      const { n } = await env.DB.prepare('SELECT COUNT(*) AS n FROM people').first();
      if (n >= 50) return error(409, 'too_many', 'Up to 50 people');
      if (email && await env.DB.prepare('SELECT 1 FROM people WHERE email = ?').bind(email).first()) return error(409, 'email_taken', 'Someone already has that email');
      const id = `p${crypto.randomUUID().slice(0, 7)}`;
      const key = makeKey('u');
      await env.DB.prepare('INSERT INTO people (id, name, email, key, created) VALUES (?, ?, ?, ?, ?)').bind(id, name, email || null, key, Date.now()).run();
      return json({ person: personOut({ id, name, email: email || null, key, created: Date.now() }) });
    },

    'PATCH /api/v1/people/:id': async (req, env, ctx, { id }) => {
      const b = await body(req) || {};
      const p = await env.DB.prepare('SELECT * FROM people WHERE id = ?').bind(id).first();
      if (!p) return error(404, 'not_found', 'That person is gone');
      const name = b.name !== undefined ? String(b.name).trim().slice(0, 60) || p.name : p.name;
      let email = p.email;
      if (b.email !== undefined && id !== OWNER) {
        email = String(b.email || '').trim().toLowerCase() || null;
        if (email && !EMAIL.test(email)) return error(400, 'bad_email', 'That email address doesn\'t look right');
        if (email && await env.DB.prepare('SELECT 1 FROM people WHERE email = ? AND id != ?').bind(email, id).first()) return error(409, 'email_taken', 'Someone already has that email');
      }
      await env.DB.prepare('UPDATE people SET name = ?, email = ? WHERE id = ?').bind(name, email, id).run();
      return json({ person: personOut({ ...p, name, email }) });
    },

    'POST /api/v1/people/:id/key': async (req, env, ctx, { id }) => {
      if (!await env.DB.prepare('SELECT 1 FROM people WHERE id = ?').bind(id).first()) return error(404, 'not_found', 'That person is gone');
      const key = makeKey('u');
      await env.DB.prepare('UPDATE people SET key = ? WHERE id = ?').bind(key, id).run();
      if (id === OWNER) await setMeta(env.DB, 'user_key', key);
      return json({ key });
    },

    // Removes someone and their devices. Their past alerts stay in your history.
    'DELETE /api/v1/people/:id': async (req, env, ctx, { id }) => {
      if (id === OWNER) return error(400, 'owner', 'You can\'t remove yourself');
      await env.DB.batch([
        env.DB.prepare('DELETE FROM devices WHERE person = ?').bind(id),
        env.DB.prepare('DELETE FROM people WHERE id = ?').bind(id),
      ]);
      return json({ ok: true });
    },

    // Kennel's Needs-you check and the Home tab: what is waiting.
    // (Yours only: someone else's emergencies don't count here.)
    'GET /api/v1/pending': async (req, env, ctx) => {
      const f = forPerson(whoId(ctx));
      const { results } = await env.DB.prepare(`${SELECT_MSG} WHERE m.priority = 2 AND m.acked_at IS NULL AND m.cancelled = 0 AND m.expire_at > ? AND ${f.sql} ORDER BY m.id DESC LIMIT 20`).bind(Date.now(), f.arg).all();
      const g = forPerson(whoId(ctx), 'people');
      const unread = await env.DB.prepare(`SELECT COUNT(*) AS n FROM messages WHERE read = 0 AND ${g.sql}`).bind(g.arg).first();
      return json({ emergencies: results.map(messageOut), unread: unread.n });
    },
  });
}

function validTz(tz) { try { new Intl.DateTimeFormat('en', { timeZone: tz }); return true; } catch { return false; } }
const cleanName = (v) => { const s = String(v || '').trim().replace(/\s+/g, '-').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 25); return s; };

async function freeName(env, base) {
  const { results } = await env.DB.prepare('SELECT name FROM devices').all();
  const taken = new Set(results.map((r) => r.name.toLowerCase()));
  if (!taken.has(base.toLowerCase())) return base;
  for (let i = 2; i < 100; i++) { const n = `${base.slice(0, 22)}-${i}`; if (!taken.has(n.toLowerCase())) return n; }
  return `${base.slice(0, 16)}-${crypto.randomUUID().slice(0, 8)}`;
}

async function roomFor(env) {
  const { n } = await env.DB.prepare('SELECT COUNT(*) AS n FROM devices').first();
  return n >= MAX_DEVICES ? error(409, 'too_many', `Up to ${MAX_DEVICES} devices. Remove one first.`) : null;
}

async function knownPeople(env, ids) {
  const { results } = await env.DB.prepare('SELECT id FROM people').all();
  const all = new Set(results.map((r) => r.id));
  return [...new Set((Array.isArray(ids) ? ids : []).map(String))].filter((id) => all.has(id));
}

async function knownDevices(env, ids) {
  const { results } = await env.DB.prepare('SELECT id FROM devices').all();
  const all = new Set(results.map((r) => r.id));
  return [...new Set((Array.isArray(ids) ? ids : []).map(String))].filter((id) => all.has(id));
}

// Serves a picture by "<id>.<key>" (the key makes the link unguessable).
// An app's icon picture (apps.icon is a data: URL), for the iPhone's notification. Only
// with the right tag, which changes when the icon does.
export async function appIconResponse(env, rest) {
  const m = /^([A-Za-z0-9-]{1,40})\.([a-f0-9]{8})(?:\.png)?$/.exec(String(rest || ''));
  if (!m) return error(404, 'not_found', 'Not found');
  const app = await env.DB.prepare('SELECT icon FROM apps WHERE id = ?').bind(m[1]).first();
  const d = app && /^data:(image\/(?:png|jpeg|webp|gif));base64,(.+)$/.exec(app.icon || '');
  if (!d || iconTag(app.icon) !== m[2]) return error(404, 'not_found', 'Not found');
  const bytes = Uint8Array.from(atob(d[2]), (c) => c.charCodeAt(0));
  return new Response(bytes, { headers: { 'content-type': d[1], 'cache-control': 'public, max-age=31536000, immutable', 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'" } });
}

export async function attachmentResponse(env, att) {
  const m = /^([a-f0-9]{16})\.([a-f0-9]{32})$/.exec(String(att || '').replace(/\.(jpg|jpeg|png|gif|webp)$/, ''));
  if (!m) return error(404, 'not_found', 'Not found');
  const row = await env.DB.prepare('SELECT type, data, key FROM attachments WHERE id = ?').bind(m[1]).first();
  if (!row || row.key !== m[2]) return error(404, 'not_found', 'Not found');
  const data = row.data instanceof ArrayBuffer ? new Uint8Array(row.data) : Array.isArray(row.data) ? new Uint8Array(row.data) : row.data;
  return new Response(data, { headers: { 'content-type': row.type, 'cache-control': 'private, max-age=31536000, immutable', 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'" } });
}

export { DEFAULT_SETTINGS, deliver, wakePager };

// Email settings from the Settings page: the main address's options plus its aliases.
const EMAIL_TITLES = ['subject', 'sender', 'both'];
const cleanList = (v, max, fn) => (Array.isArray(v) ? v.map((x) => fn(String(x).trim())).filter(Boolean).slice(0, max) : null);
function emailOptions(b, cur) {
  const pick = (k, ok, fix = (x) => x) => (b[k] !== undefined && ok(b[k]) ? fix(b[k]) : cur[k]);
  return {
    app: b.app !== undefined ? (b.app ? String(b.app).slice(0, 40) : null) : cur.app ?? null,
    senders: cleanList(b.senders, 50, (x) => x.toLowerCase().slice(0, 200)) ?? cur.senders ?? [],
    priority: pick('priority', (v) => [-2, -1, 0, 1, 2].includes(Number(v)), Number) ?? 0,
    sound: b.sound !== undefined ? (b.sound && isSound(b.sound) ? b.sound : null) : cur.sound ?? null,
    devices: cleanList(b.devices, 20, (x) => x.slice(0, 40)) ?? cur.devices ?? [],
    title: pick('title', (v) => EMAIL_TITLES.includes(v)) ?? 'subject',
    html: b.html !== undefined ? !!b.html : !!cur.html,
    mono: b.mono !== undefined ? !!b.mono : !!cur.mono,
    strip: b.strip !== undefined ? !!b.strip : cur.strip !== false,
    attach: b.attach !== undefined ? !!b.attach : cur.attach !== false,
    url: b.url !== undefined ? !!b.url : !!cur.url,
    key: b.key !== undefined ? (/^[ug][a-z0-9]{29}$/.test(String(b.key || '')) ? String(b.key) : null) : cur.key ?? null,
  };
}
export function emailSettings(b, cur) {
  const out = { ...emailOptions(b, cur) };
  out.on = b.on !== undefined ? !!b.on : cur.on;
  out.address = b.address !== undefined ? (/^[^\s@]{1,64}@[a-z0-9.-]{3,190}$/i.test(String(b.address).trim()) ? String(b.address).trim().toLowerCase() : null) : cur.address ?? null;
  if (Array.isArray(b.aliases)) {
    const seen = new Set();
    out.aliases = b.aliases.slice(0, 50).map((a) => {
      const name = String(a.name || '').trim().toLowerCase();
      if (!/^[a-z0-9][a-z0-9._-]{0,39}$/.test(name) || seen.has(name) || /^p-?[0-2]$/.test(name) || isSound(name)) return null;
      seen.add(name);
      return { name, on: a.on !== false, ...emailOptions(a, {}) };
    }).filter(Boolean);
  } else out.aliases = cur.aliases || [];
  return out;
}
