// Ways in for third-party apps that can't use Howl's Pushover API, because their built-in
// Pushover option is locked to api.pushover.net. Most self-hosted apps (Uptime Kuma, the
// *arr apps, Home Assistant, Proxmox, Grafana, Watchtower, anything using Apprise or
// shoutrrr) can instead send to a Gotify or ntfy server, or to a webhook, at an address
// you type in. Howl speaks all three. The Howl app token is the sign-in in each case.
//
//   Gotify   server https://howl…/gotify       POST /gotify/message  (token: ?token=, X-Gotify-Key or Bearer)
//   ntfy     server https://howl…/ntfy         POST|PUT /ntfy/<topic>, or POST /ntfy with JSON {topic, …}
//            token: Bearer, Basic (token as the password), ?auth=, or the topic itself is the token
//   Webhook  https://howl…/hook/<token>       any JSON or text; Slack, Discord, Grafana,
//            Alertmanager, Uptime Kuma, GitHub and plain {title, message} are understood
//
// Every way takes ?user= (a user or group key; default you), ?device=, ?sound=, ?priority=
// (Howl's -2 to 2) and ?title= in the address, to override what the app sends.
import { json } from './lib/http.js';
import { safeFetch } from './lib/net.js';
import { appForToken, createMessage, sniffImage, LIMITS } from './send.js';
import { fromWebhook, fromJson, parseJsonText, tidyJsonFields } from './readable.js';

export { fromWebhook };

const clip = (s, n) => { s = String(s ?? '').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
// Messages are clipped after any JSON in them is made readable (in send), so long JSON isn't cut
// into something that no longer parses.
const clipMsg = (s) => (parseJsonText(s) ? String(s).trim() : clip(s, LIMITS.message));
const httpUrl = (u) => (typeof u === 'string' && /^https?:\/\/\S+$/i.test(u) && u.length <= LIMITS.url ? u : null);

// Gotify 0-10 and ntfy 1-5 (or names) to Howl's -2 to 2. Neither has an emergency that waits
// for an answer, so their top levels map to high.
export function gotifyPriority(p) {
  const n = Number(p);
  if (p === undefined || p === null || p === '' || Number.isNaN(n)) return 0;
  return n <= 0 ? -2 : n <= 3 ? -1 : n <= 7 ? 0 : 1;
}
const NTFY_NAMES = { min: 1, low: 2, default: 3, high: 4, max: 5, urgent: 5 };
export function ntfyPriority(p) {
  const n = NTFY_NAMES[String(p || '').toLowerCase()] ?? Number(p);
  if (!n || Number.isNaN(n)) return 0;
  return n <= 1 ? -2 : n === 2 ? -1 : n === 3 ? 0 : 1;
}

function tokenFrom(req, url, extra = []) {
  const auth = req.headers.get('authorization') || '';
  let m = /^Bearer\s+(\S+)$/i.exec(auth);
  if (m) return m[1];
  m = /^Basic\s+(\S+)$/i.exec(auth);
  if (m) { try { const [u, p] = atob(m[1]).split(':'); return p || u; } catch { /* fall through */ } }
  const q = url.searchParams.get('auth');
  if (q) {
    try {
      const raw = atob(q.replace(/-/g, '+').replace(/_/g, '/'));
      return tokenFrom(new Request('https://x', { headers: { authorization: raw } }), new URL('https://x'));
    } catch { /* not base64 */ }
  }
  for (const v of [url.searchParams.get('token'), req.headers.get('x-gotify-key'), ...extra]) if (v) return v;
  return '';
}

// Address overrides that work on every way in.
// (ntfy reads its own ?title= and ?priority=, on its 1-5 scale, so those two are skipped there.)
function overrides(url, fields, own = false) {
  const q = url.searchParams;
  const out = { ...fields };
  if (!own && q.get('title')) out.title = clip(q.get('title'), LIMITS.title);
  if (!own && q.get('priority') && /^-?[0-2]$/.test(q.get('priority'))) out.priority = Number(q.get('priority'));
  if (q.get('sound')) out.sound = q.get('sound');
  if (q.get('device')) out.device = q.get('device');
  if (out.priority === 2) { out.retry = out.retry || 60; out.expire = out.expire || 3600; }
  return out;
}

function send(env, ctx, app, url, fields, attachment, own = false) {
  const key = url.searchParams.get('user') || undefined;
  const f = tidyJsonFields(overrides(url, fields, own));
  if (f.message) f.message = clip(f.message, LIMITS.message);
  if (fields.message !== undefined) fields.message = f.message; // what Gotify and ntfy answer with
  return createMessage(env, ctx, { app, key, fields: f, attachment });
}

async function limited(env, app) {
  if (!env.PAPI_LIMIT) return false;
  const { success } = await env.PAPI_LIMIT.limit({ key: `app:${app.id}` });
  return !success;
}

// raw: the body is the message whatever its type says (ntfy; curl -d sends a form type).
async function readBody(req, raw = false) {
  const type = raw ? '' : req.headers.get('content-type') || '';
  if (/application\/json/i.test(type)) { try { return { json: await req.json() }; } catch { return { bad: true }; } }
  if (/multipart\/form-data|application\/x-www-form-urlencoded/i.test(type)) {
    try { const fd = await req.formData(); const o = {}; for (const [k, v] of fd.entries()) o[k] = v; return { form: o }; } catch { return { bad: true }; }
  }
  const bytes = new Uint8Array(await req.arrayBuffer());
  const text = new TextDecoder().decode(bytes);
  // Many apps post JSON without saying so.
  if (/^\s*[{[]/.test(text)) { try { return { json: JSON.parse(text), bytes, text }; } catch { /* plain text */ } }
  return { text, bytes };
}

// A picture from a link (ntfy's Attach), if it is one and small enough.
async function fetchPicture(link) {
  if (!httpUrl(link) || !/^https:/i.test(link)) return null;
  try {
    const { body: bytes } = await safeFetch(link, { raw: true, accept: 'image/*', userAgent: 'Howl/1.0', limits: { maxBytes: LIMITS.attachment, timeoutMs: 8000 } });
    const type = sniffImage(bytes);
    return type ? { bytes, type } : null;
  } catch { return null; }
}

// ---------------- Gotify ----------------
async function gotify(req, env, ctx, url, path) {
  if (path === '/gotify/version' || path === '/gotify/health') {
    return json(path.endsWith('version') ? { version: '2.6.0', commit: 'howl', buildDate: '' } : { health: 'green', database: 'green' });
  }
  if (path !== '/gotify/message' || req.method !== 'POST') return json({ error: 'Not Found', errorCode: 404, errorDescription: 'Howl only takes POST /message here' }, { status: 404 });
  const app = await appForToken(env.DB, tokenFrom(req, url));
  if (!app) return json({ error: 'Unauthorized', errorCode: 401, errorDescription: 'you need to provide a valid access token or user credentials to access this api' }, { status: 401 });
  if (await limited(env, app)) return json({ error: 'Too Many Requests', errorCode: 429, errorDescription: 'slow down' }, { status: 429 });
  const b = await readBody(req);
  const f = b.json || b.form || {};
  if (b.bad || !f.message) return json({ error: 'Bad Request', errorCode: 400, errorDescription: 'Field \'message\' is required' }, { status: 400 });
  const extras = f.extras && typeof f.extras === 'object' ? f.extras : {};
  const click = extras['client::notification']?.click?.url;
  const fields = {
    title: clip(f.title, LIMITS.title), message: clipMsg(f.message),
    priority: gotifyPriority(f.priority), url: httpUrl(click) || undefined,
  };
  const r = await send(env, ctx, app, url, fields);
  if (!r.status) return json({ error: 'Bad Request', errorCode: r.http || 400, errorDescription: r.errors.join('; ') }, { status: r.http || 400 });
  return json({ id: r.id || 0, appid: 0, message: fields.message, title: fields.title || app.name, priority: Number(f.priority ?? 0), date: new Date().toISOString() });
}

// ---------------- ntfy ----------------
const hdr = (req, url, ...names) => {
  for (const n of names) { const v = req.headers.get(n) ?? url.searchParams.get(n.replace(/^x-/, '')); if (v) return v; }
  return null;
};
// What ntfy clients ask the server before sending. Home Assistant's ntfy integration checks
// GET <server>/v1/account when you add it, and reads v1/version and v1/stats later. Howl
// answers as an open server (username "*"), so no ntfy sign-in is needed.
const NTFY_VERSION = { version: '2.11.0', commit: 'howl', date: '2026-12-13T00:00:00Z' };
const BIG = 1_000_000;
function ntfyAccount() {
  const stats = { messages: 0, messages_remaining: BIG, emails: 0, emails_remaining: 0, calls: 0, calls_remaining: 0, reservations: 0, reservations_remaining: 0, attachment_total_size: 0, attachment_total_size_remaining: 1_900_000 };
  const limits = { basis: 'ip', messages: BIG, messages_expiry_duration: 0, emails: 0, calls: 0, reservations: 0, attachment_total_size: 1_900_000, attachment_file_size: 1_900_000, attachment_expiry_duration: 0, attachment_bandwidth: BIG };
  return { username: '*', role: 'anonymous', subscriptions: [], reservations: [], tokens: [], limits, stats };
}

async function ntfy(req, env, ctx, url, path) {
  // The server address may carry the app token (https://howl…/ntfy/<token>), so every part of
  // the path is a token candidate; the last part is the topic.
  const parts = path.replace(/^\/ntfy\/?/, '').split('/').filter(Boolean).map((x) => { try { return decodeURIComponent(x); } catch { return x; } });
  const v1 = parts.indexOf('v1');
  if (v1 !== -1) {
    const what = parts.slice(v1 + 1).join('/');
    if (req.method === 'GET' && what === 'health') return json({ healthy: true });
    if (req.method === 'GET' && what === 'version') return json(NTFY_VERSION);
    if (req.method === 'GET' && what === 'stats') return json({ messages: 0, messages_rate: 0 });
    if (req.method === 'GET' && what === 'account') return json(ntfyAccount());
    return json({ code: 40401, http: 404, error: 'page not found' }, { status: 404 });
  }
  if (req.method === 'GET' && parts.length === 0) return json({ healthy: true });
  if (req.method !== 'POST' && req.method !== 'PUT') return json({ code: 40501, http: 405, error: 'Howl only takes POST or PUT here' }, { status: 405 });
  if (parts.length > 2) return json({ code: 40401, http: 404, error: 'page not found' }, { status: 404 });
  const b = await readBody(req, true);
  // JSON publishing: POST <server> with {topic, message, …}. Home Assistant does this, also
  // when the server address ends in the token.
  // Also without a JSON type, when the body has ntfy's own fields (topic plus message or title).
  const isJsonPublish = b.json && !Array.isArray(b.json) && typeof b.json === 'object' && 'topic' in b.json
    && (parts.length === 0 || /^application\/json\b/i.test(req.headers.get('content-type') || '')
      || typeof b.json.message === 'string' || typeof b.json.title === 'string');
  const j = parts.length === 0 || isJsonPublish ? (b.json && !Array.isArray(b.json) ? b.json : null) : null;
  const topic = j ? String(j.topic || '') : parts[parts.length - 1] || '';
  let app = null;
  const given = tokenFrom(req, url, []);
  for (const t of given ? [given] : [...parts, topic]) {
    if (t && (app = await appForToken(env.DB, t))) break;
  }
  if (!app) return json({ code: 40101, http: 401, error: 'unauthorized: add the Howl app token as the access token, or use it as the topic' }, { status: 401 });
  if (await limited(env, app)) return json({ code: 42901, http: 429, error: 'limit reached: too many requests' }, { status: 429 });

  let fields;
  let attachment = null;
  if (j) {
    fields = {
      title: clip(j.title, LIMITS.title), message: clipMsg(j.message), priority: ntfyPriority(j.priority),
      url: httpUrl(j.click) || undefined, tags: Array.isArray(j.tags) ? j.tags.slice(0, LIMITS.tags).join(',') : undefined,
    };
    if (j.attach) attachment = await fetchPicture(j.attach);
  } else {
    const file = hdr(req, url, 'x-filename', 'filename', 'x-file', 'f');
    const picture = b.bytes && (file || /^image\//i.test(req.headers.get('content-type') || '')) ? sniffImage(b.bytes) : null;
    if (picture && b.bytes.length <= LIMITS.attachment) attachment = { bytes: b.bytes, type: picture };
    // A JSON body posted to a topic (a webhook pointed at ntfy): its words, not the JSON.
    const got = !attachment && b.json ? fromJson(b.json, req.headers) : null;
    const body = attachment ? '' : got ? got.message : (b.text ?? '');
    const tags = hdr(req, url, 'x-tags', 'tags', 'tag', 'ta');
    fields = {
      title: clip(hdr(req, url, 'x-title', 'title', 't') || (got && got.title), LIMITS.title),
      message: clipMsg(hdr(req, url, 'x-message', 'message', 'm') || body || (attachment ? `Picture${file ? `: ${file}` : ''}` : '')),
      priority: ntfyPriority(hdr(req, url, 'x-priority', 'priority', 'prio', 'p')),
      url: httpUrl(hdr(req, url, 'x-click', 'click')) || httpUrl(got && got.url) || undefined,
      tags: tags ? tags.split(',').slice(0, LIMITS.tags).join(',') : undefined,
    };
    const link = hdr(req, url, 'x-attach', 'attach', 'a');
    if (!attachment && link) attachment = await fetchPicture(link);
  }
  if (!fields.message) fields.message = 'triggered';
  const r = await send(env, ctx, app, url, fields, attachment, true);
  if (!r.status) return json({ code: 40001, http: r.http || 400, error: r.errors.join('; ') }, { status: r.http || 400 });
  return json({ id: r.request.replace(/-/g, '').slice(0, 12), time: Math.floor(Date.now() / 1000), event: 'message', topic: app.name, title: fields.title || undefined, message: fields.message });
}

// ---------------- Webhook ----------------
async function hook(req, env, ctx, url, path) {
  const token = path.replace(/^\/hook\/?/, '');
  if (req.method !== 'POST' && req.method !== 'PUT') return json({ status: 0, errors: ['Use POST'] }, { status: 405 });
  const app = await appForToken(env.DB, token || tokenFrom(req, url));
  if (!app) return json({ status: 0, errors: ['application token is invalid'] }, { status: 401 });
  if (await limited(env, app)) return json({ status: 0, errors: ['too many requests; slow down'] }, { status: 429 });
  const b = await readBody(req);
  if (b.bad) return json({ status: 0, errors: ['could not read the body'] }, { status: 400 });
  const got = b.json ? fromJson(b.json, req.headers) : fromWebhook(b.form ?? b.text, req.headers);
  const fields = {
    title: clip(got.title, LIMITS.title), message: clip(got.message || got.title || 'Webhook', LIMITS.message),
    priority: got.priority ?? 0, url: httpUrl(got.url) || undefined,
  };
  const r = await send(env, ctx, app, url, fields);
  if (!r.status) return json({ status: 0, errors: r.errors, request: r.request }, { status: r.http || 400 });
  return json({ status: 1, request: r.request, ok: true });
}

export async function compatApi(req, env, ctx, url) {
  const path = url.pathname.replace(/\/+$/, '') || '/';
  if (path.startsWith('/gotify')) return gotify(req, env, ctx, url, path);
  if (path.startsWith('/ntfy')) return ntfy(req, env, ctx, url, path);
  return hook(req, env, ctx, url, path);
}
