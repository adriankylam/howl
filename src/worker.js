// Howl Worker: Pushover-style alerts for Adrian's apps and scripts.
//   /1/*        the Pushover-compatible API (app token is the sign-in; Access bypassed)
//   /i/<att>    a message's picture for the iPhone's notification (unguessable link; bypassed)
//   /i/app/<app id>.<tag>.png   an app's icon picture, for the iPhone's notification (bypassed)
//   /api/v1/*   the owner's API (Cloudflare Access), used by the web page
//   anything else: static files from public/ (the web page, behind Access)
// Hosts other than PUBLIC_URL's (howl.lamaservers.com) answer only the send paths and /i/.
// Also:
//   email()     Email Routing: mail to the Howl address becomes an alert (src/email.js)
//   HowlApp     service binding entrypoint for Dogear: the owner's API without Access
//   HowlSend    service binding entrypoint for Kennel and other Workers: send(alert)
//   Pager       Durable Object: emergency repeats and the daily clean-up
import { WorkerEntrypoint } from 'cloudflare:workers';
import { error } from './lib/http.js';
import { compatApi } from './compat.js';
import { verifyAccess, signinReason, reasonCode } from './lib/access.js';
import { ensureSchema } from './db.js';
import { publicApi } from './papi.js';
import { makeOwnerApi, attachmentResponse, appIconResponse, systemApp } from './owner.js';
import { createMessage, readAttachment } from './send.js';
import { handleEmail } from './email.js';

const owner = makeOwnerApi();

function isLocal(url) { return url.hostname === 'localhost' || url.hostname === '127.0.0.1'; }

async function schemaOr503(env) {
  try { await ensureSchema(env.DB); return null; } catch (err) {
    console.error('schema', err && err.stack || err);
    return error(503, 'db_unavailable', 'Howl\'s database is not ready');
  }
}

// Writes from the web page: same origin, a custom header, JSON.
function writeGuard(request, url) {
  const origin = request.headers.get('origin');
  const site = request.headers.get('sec-fetch-site');
  if (origin && origin !== url.origin) return false;
  if (!origin && site && site !== 'same-origin') return false;
  if (request.headers.get('x-howl') !== '1') return false;
  const type = request.headers.get('content-type');
  return !type || /^application\/json\b/i.test(type);
}

// Other addresses for the same Worker (howl.lamaservers.com, for senders that Cloudflare's Bot
// Fight Mode on adrianlam.com would challenge, such as GitHub Actions) only take alerts: the
// token-checked send paths and pictures. The web page and owner API live on PUBLIC_URL alone.
const SEND_PATH = /^\/1\/|^\/(gotify|ntfy)(\/|$)|^\/hook\/|^\/i\//;
function sendOnlyHost(url, env) {
  if (isLocal(url)) return false;
  let home = 'howl.adrianlam.com';
  try { home = new URL(env.PUBLIC_URL || 'https://howl.adrianlam.com').hostname; } catch { /* keep default */ }
  return url.hostname !== home;
}

export async function handle(request, env, ctx) {
  const url = new URL(request.url);
  const path = url.pathname;
  if (sendOnlyHost(url, env) && !SEND_PATH.test(path)) return error(404, 'not_found', 'This address only takes alerts');

  if (path.startsWith('/1/')) {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: { allow: 'GET, POST, OPTIONS' } });
    const fail = await schemaOr503(env);
    if (fail) return fail;
    return publicApi(request, env, ctx, url);
  }

  // Gotify, ntfy and webhook ways in for third-party apps (src/compat.js).
  if (/^\/(gotify|ntfy)(\/|$)|^\/hook\//.test(path)) {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: { allow: 'GET, POST, PUT, OPTIONS' } });
    const fail = await schemaOr503(env);
    if (fail) return fail;
    return compatApi(request, env, ctx, url);
  }

  if (path.startsWith('/i/')) {
    if (request.method !== 'GET' && request.method !== 'HEAD') return error(405, 'method_not_allowed', 'Use GET');
    const fail = await schemaOr503(env);
    if (fail) return fail;
    if (path.startsWith('/i/app/')) return appIconResponse(env, path.slice(7));
    return attachmentResponse(env, path.slice(3));
  }

  if (!path.startsWith('/api/')) return env.ASSETS.fetch(request);

  let who = await verifyAccess(request, env);
  if (!who && env.DEV_EMAIL && isLocal(url)) who = env.DEV_EMAIL; // wrangler dev only
  if (!who) {
    const why = signinReason(request, env);
    const code = reasonCode(why);
    if (code === 'not_set_up') return error(401, 'not_set_up', 'The howl Worker is missing ACCESS_TEAM, ACCESS_AUD or ALLOWED_EMAIL');
    if (code === 'no_token') return error(401, 'signin', 'Sign in through Cloudflare Access first');
    return error(401, 'token_rejected', `Access signed you in, but the token was refused (${why})`);
  }
  const write = !['GET', 'HEAD'].includes(request.method);
  if (who === 'service' && (write || !/^\/api\/v1\/(health|pending)$/.test(path))) return error(403, 'read_only', 'This token can only read health');
  if (write && !writeGuard(request, url)) return error(403, 'cross_site', 'Changes must come from the Howl page');
  if (env.API_LIMIT) {
    const { success } = await env.API_LIMIT.limit({ key: `web:${who}` });
    if (!success) return error(429, 'rate_limited', 'Too many requests. Slow down a little.', { headers: { 'retry-after': '60' } });
  }
  const fail = await schemaOr503(env);
  if (fail) return fail;
  return (await owner(request, env, ctx)) || error(404, 'not_found', 'Not found');
}

// Dogear's Alerts tab: Dogear has already checked that the caller is its owner (on the web
// through Access, on the iPhone with a device token), so this entrypoint trusts it.
export class HowlApp extends WorkerEntrypoint {
  async fetch(request) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/api/v1/')) return error(404, 'not_found', 'Not found');
    const fail = await schemaOr503(this.env);
    if (fail) return fail;
    // Someone other than the owner, signed in to Dogear: Dogear names them by email. They
    // reach only their own alerts, devices and key.
    const email = (request.headers.get('x-howl-person') || '').trim().toLowerCase();
    if (!email) return (await owner(request, this.env, this.ctx)) || error(404, 'not_found', 'Not found');
    const person = await this.env.DB.prepare('SELECT * FROM people WHERE email = ?').bind(email).first();
    if (!person) return error(403, 'not_added', `Howl alerts aren't set up for ${email} yet. Ask Adrian to add you under Devices > People.`);
    if (!PERSON_PATHS.some(([m, re]) => m === request.method && re.test(url.pathname))) return error(403, 'owner_only', 'Only Adrian can change that');
    const ctx = this.ctx;
    return (await owner(request, this.env, { waitUntil: (p) => ctx.waitUntil(p), person })) || error(404, 'not_found', 'Not found');
  }
}

// What a person (not the owner) may use through Dogear. Each handler keeps them to their own.
const PERSON_PATHS = [
  ['GET', /^\/api\/v1\/(overview|messages|pending|push\/key)$/],
  ['GET', /^\/api\/v1\/messages\/\d+$/],
  ['GET', /^\/api\/v1\/i\/[a-f0-9.]+$/],
  ['POST', /^\/api\/v1\/messages\/(\d+\/ack|read)$/],
  ['POST', /^\/api\/v1\/(devices\/ios|user-key)$/],
  ['POST', /^\/api\/v1\/devices\/[\w-]+\/test$/],
  ['PATCH', /^\/api\/v1\/devices\/[\w-]+$/],
  ['DELETE', /^\/api\/v1\/devices\/[\w-]+$/],
];

// Other Workers (Kennel's uptime, cost guard and backup alerts): send without a token. The
// sender's name becomes an app in the history.
//   await env.HOWL.send({ app: 'Kennel', title, message, priority, sound, url, url_title,
//                         retry, expire, tags, html, ttl })
//   -> { status: 1, request, id, receipt? } or { status: 0, errors }
export class HowlSend extends WorkerEntrypoint {
  async send(alert = {}) {
    await ensureSchema(this.env.DB);
    const app = await systemApp(this.env.DB, alert.app || 'Howl', { icon: alert.icon || null });
    const fields = { ...alert };
    delete fields.app; delete fields.icon;
    if (fields.priority === 2 || fields.priority === '2') { fields.retry ??= 60; fields.expire ??= 3600; }
    const att = await readAttachment(fields);
    if (att.error) return { status: 0, errors: [att.error] };
    const r = await createMessage(this.env, this.ctx, { app, fields, attachment: att });
    const out = { ...r };
    delete out.http;
    return out;
  }

  async fetch() { return error(404, 'not_found', 'Use send() over RPC'); }
}

export { Pager } from './pager.js';

export default {
  fetch: (request, env, ctx) => handle(request, env, ctx),
  async email(message, env, ctx) {
    await ensureSchema(env.DB);
    await handleEmail(message, env, ctx);
  },
};
