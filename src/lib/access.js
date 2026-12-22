// Cloudflare Access sign-in check for an app's Worker (private apps: Kennel, Paws, Park).
// Copied into each app as src/lib/access.js by the shared template's sync.sh (or by hand
// for apps not in apps.txt); don't edit an app's copy. Master copy:
// github.com/adriankylam/mini-apps-shared (kit/access.js).
//
//   import { verifyAccess, signinReason } from './lib/access.js';
//   const who = await verifyAccess(request, env);          // email, 'service' or null
//   if (!who) return error(401, 'signin', `Sign in first (${signinReason(request, env)})`);
//
// Multi-user apps (roles from Collar, see github.com/adriankylam/collar) use
// verifyAccessUser instead: it returns ANY email Access signed in (never 'service'), and the
// app then asks Collar whether that person is invited. ALLOWED_EMAIL is not needed there.
//   const email = await verifyAccessUser(request, env);    // email or null
//   if (!email) return error(401, 'signin', `Sign in first (${signinReason(request, env, { anyEmail: true })})`);
//
// Access puts a signed JWT in the Cf-Access-Jwt-Assertion header after the person signs
// in. We check its RS256 signature against the team's public keys, its audience (the
// Access application's AUD tag), issuer, expiry and email. Anything missing or wrong
// means no entry: the app fails closed.
//
// Settings (Worker secrets):
//   ACCESS_TEAM       the Zero Trust team: "adrianlam", "adrianlam.cloudflareaccess.com"
//                     or "https://adrianlam.cloudflareaccess.com/" all work
//   ACCESS_AUD        the Access application's AUD tag
//   ALLOWED_EMAIL     the one email allowed in (verifyAccess only)
//   SERVICE_TOKEN_ID  optional: an Access service token's client id. A token with that
//                     common_name (and no email) gets 'service'; the app decides what
//                     'service' may do (usually read-only GET /api/v1/*).
// No dependencies; runs in Workers and in Node 18+ (tests).

const keyCache = new Map(); // team -> { keys, fetched }
const KEY_TTL_MS = 60 * 60 * 1000;
// A token with an unknown key id forces a fresh fetch (keys rotate), but at most once a
// minute, so junk tokens can't make every request call the certs endpoint.
const FORCE_MIN_MS = 60 * 1000;

function b64urlToBytes(text) {
  const b64 = text.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(text.length / 4) * 4, '=');
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function b64urlJson(text) {
  return JSON.parse(new TextDecoder().decode(b64urlToBytes(text)));
}

async function teamKeys(team, fetchFn, force = false) {
  const cached = keyCache.get(team);
  const age = cached ? Date.now() - cached.fetched : Infinity;
  if (cached && (force ? age < FORCE_MIN_MS : age < KEY_TTL_MS)) return cached.keys;
  const res = await fetchFn(`https://${team}.cloudflareaccess.com/cdn-cgi/access/certs`);
  if (!res.ok) throw new Error(`Access certs: HTTP ${res.status}`);
  const { keys = [] } = await res.json();
  keyCache.set(team, { keys, fetched: Date.now() });
  return keys;
}

export function clearKeyCache() {
  keyCache.clear();
}

// ACCESS_TEAM is the team name ("adrianlam"); also accept the full team domain or URL.
export function accessTeam(value) {
  return String(value || '').trim().toLowerCase()
    .replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/\.cloudflareaccess\.com$/, '');
}

function settings(env) {
  return {
    team: accessTeam(env.ACCESS_TEAM),
    aud: String(env.ACCESS_AUD || '').trim(),
    allowed: String(env.ALLOWED_EMAIL || '').trim().toLowerCase(),
    service: String(env.SERVICE_TOKEN_ID || '').trim(),
  };
}

// The token's claims once its signature, audience, issuer and times check out, else null.
async function verifiedClaims(request, env, { fetchFn = fetch, now = Date.now() } = {}) {
  const { team, aud } = settings(env);
  if (!team || !aud) return null; // not set up yet: closed
  if (!/^[a-z0-9-]+$/.test(team)) return null;

  const token = request.headers.get('Cf-Access-Jwt-Assertion');
  if (!token) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;

  let header, claims;
  try {
    header = b64urlJson(parts[0]);
    claims = b64urlJson(parts[1]);
  } catch {
    return null;
  }
  if (header.alg !== 'RS256' || !header.kid) return null;

  try {
    let keys = await teamKeys(team, fetchFn);
    let jwk = keys.find((k) => k.kid === header.kid);
    if (!jwk) {
      keys = await teamKeys(team, fetchFn, true); // keys rotate
      jwk = keys.find((k) => k.kid === header.kid);
    }
    if (!jwk) return null;
    const key = await crypto.subtle.importKey(
      'jwk', { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: 'RS256', ext: true },
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify'],
    );
    const ok = await crypto.subtle.verify(
      'RSASSA-PKCS1-v1_5', key, b64urlToBytes(parts[2]),
      new TextEncoder().encode(`${parts[0]}.${parts[1]}`),
    );
    if (!ok) return null;
  } catch {
    return null;
  }

  const secs = Math.floor(now / 1000);
  const auds = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!auds.includes(aud)) return null;
  if (claims.iss !== `https://${team}.cloudflareaccess.com`) return null;
  if (typeof claims.exp !== 'number' || claims.exp < secs - 30) return null;
  if (typeof claims.nbf === 'number' && claims.nbf > secs + 30) return null;
  return claims;
}

// Returns the signed-in email, 'service' for the allowed service token, or null.
// Never throws for a bad token.
export async function verifyAccess(request, env, opts = {}) {
  const { allowed, service } = settings(env);
  if (!allowed) return null; // not set up yet: closed
  const claims = await verifiedClaims(request, env, opts);
  if (!claims) return null;
  const email = String(claims.email || '').toLowerCase();
  if (email && email === allowed) return email;
  // A service token has no email; its client id is the JWT's common_name.
  if (!email && service && claims.common_name === service) return 'service';
  return null;
}

// Multi-user apps: any email Access signed in, or null (service tokens are refused here).
// Who may do what is the app's (Collar's) job; this only proves who the person is.
export async function verifyAccessUser(request, env, opts = {}) {
  const claims = await verifiedClaims(request, env, opts);
  if (!claims) return null;
  const email = String(claims.email || '').trim().toLowerCase();
  return email && email.includes('@') ? email : null;
}

// Why a sign-in was refused, as "code: message", so a setup mistake is obvious on the page.
// Codes: not_set_up, team_invalid, no_email, no_token, token_unreadable, team_mismatch, aud_mismatch,
// email_mismatch, token_rejected (signature, expiry or keys). Reads the token's claims
// without trusting them (call it only after verifyAccess refused); never echoes secrets.
// Pass { anyEmail: true } for apps that use verifyAccessUser (no ALLOWED_EMAIL check).
export function signinReason(request, env, { anyEmail = false } = {}) {
  const { team, aud, allowed, service } = settings(env);
  if (anyEmail ? (!team || !aud) : (!team || !aud || !allowed)) {
    return anyEmail ? 'not_set_up: ACCESS_TEAM and ACCESS_AUD must both be set' : 'not_set_up: ACCESS_TEAM, ACCESS_AUD and ALLOWED_EMAIL must all be set';
  }
  if (!/^[a-z0-9-]+$/.test(team)) return 'team_invalid: ACCESS_TEAM should be just the team name';
  const token = request.headers.get('Cf-Access-Jwt-Assertion');
  if (!token) return 'no_token: this path is not behind Access';
  let claims;
  try {
    claims = b64urlJson(token.split('.')[1]);
  } catch {
    return 'token_unreadable';
  }
  const auds = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (claims.iss !== `https://${team}.cloudflareaccess.com`) return 'team_mismatch: ACCESS_TEAM is not the team that signed you in';
  if (!auds.includes(aud)) return 'aud_mismatch: ACCESS_AUD is not this Access app\'s AUD tag';
  const email = String(claims.email || '').toLowerCase();
  if (anyEmail) {
    if (!email) return 'no_email: service tokens cannot sign in here';
  } else if (!email && claims.common_name) {
    if (!service || claims.common_name !== service) return 'service_mismatch: SERVICE_TOKEN_ID is not this service token\'s client id';
  } else if (email !== allowed) return 'email_mismatch: ALLOWED_EMAIL is not the email you signed in with';
  return 'token_rejected';
}

// The code part of signinReason ("aud_mismatch"), for apps that map codes to messages.
export const reasonCode = (reason) => String(reason).split(':')[0];
