// Apple Push Notification service: token-based (.p8 key) sends to the Dogear iPhone app.
// A plain fetch from a Worker reaches api.push.apple.com (Cloudflare speaks HTTP/2 to it).
//
// Secrets (Cloudflare dashboard): APNS_KEY (the .p8 file's text), APNS_KEY_ID, APNS_TEAM_ID.
// Var: APNS_TOPIC (the app's bundle id, com.adrianlam.dogear).
// Without them, iPhone sends are skipped and the message says so ("apns_not_set_up").

const enc = new TextEncoder();
let jwtCache = null; // { token, made, kid }

function b64u(bytes) {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function pemToBytes(pem) {
  const body = String(pem).replace(/-----[^-]+-----/g, '').replace(/\\n/g, '').replace(/\s+/g, '');
  return Uint8Array.from(atob(body), (c) => c.charCodeAt(0));
}

export function apnsReady(env) {
  return !!(env.APNS_KEY && env.APNS_KEY_ID && env.APNS_TEAM_ID);
}

// Apple wants a new token at most every 20 minutes and at least every hour.
export async function providerToken(env, now = Date.now()) {
  if (jwtCache && jwtCache.kid === env.APNS_KEY_ID && now - jwtCache.made < 45 * 60 * 1000) return jwtCache.token;
  const key = await crypto.subtle.importKey('pkcs8', pemToBytes(env.APNS_KEY), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const head = b64u(enc.encode(JSON.stringify({ alg: 'ES256', kid: env.APNS_KEY_ID })));
  const body = b64u(enc.encode(JSON.stringify({ iss: env.APNS_TEAM_ID, iat: Math.floor(now / 1000) })));
  const sig = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(`${head}.${body}`)));
  const token = `${head}.${body}.${b64u(sig)}`;
  jwtCache = { token, made: now, kid: env.APNS_KEY_ID };
  return token;
}

export function clearTokenCache() { jwtCache = null; }

// A short fingerprint of an app's icon, so its link changes when the icon does.
export function iconTag(icon) {
  let h = 0x811c9dc5;
  for (let i = 0; i < icon.length; i++) { h ^= icon.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h.toString(16).padStart(8, '0');
}

// Builds the APNs payload for one message. Priority follows Pushover:
//   -1  quiet: shown, no sound (passive)       0  normal (silent during quiet hours)
//    1  high: Time Sensitive, gets past Focus   2  emergency: critical alert if Apple has
//                                                  granted it (HOWL_CRITICAL=1), else Time
//                                                  Sensitive; repeats until acknowledged
export function apnsPayload(msg, { quiet = false, critical = false, base = '' } = {}) {
  const p = msg.priority;
  const alert = { body: plain(msg) };
  if (msg.title) alert.title = msg.title;
  else if (msg.app_name) alert.title = msg.app_name;
  if (msg.title && msg.app_name) alert.subtitle = msg.app_name;
  const aps = { alert, 'thread-id': msg.app_id || 'howl', 'mutable-content': 1 };
  const silent = p <= -1 || msg.sound === 'none' || (quiet && p <= 0);
  const soundFile = `${msg.sound || 'howl'}.wav`;
  if (p >= 2 && critical) aps.sound = { critical: 1, name: soundFile, volume: 1.0 };
  else if (!silent) aps.sound = soundFile;
  aps['interruption-level'] = p >= 2 ? (critical ? 'critical' : 'time-sensitive') : p === 1 ? 'time-sensitive' : silent ? 'passive' : 'active';
  aps['relevance-score'] = p >= 2 ? 1 : p === 1 ? 0.8 : p === 0 ? 0.5 : 0.2;
  if (p >= 2) aps.category = 'HOWL_EMERGENCY';
  else if (msg.url) aps.category = 'HOWL_LINK';
  const howl = { id: msg.id, priority: p };
  if (msg.url) howl.url = msg.url;
  if (msg.url_title) howl.url_title = msg.url_title;
  if (msg.receipt) howl.receipt = msg.receipt;
  if (msg.attachment && base) howl.image = `${base}/i/${msg.attachment}`;
  // The sending app, so the iPhone can show its icon as the big picture with Dogear's icon
  // small in the corner (a communication notification, like Pushover's).
  if (msg.app_id && msg.app_name) {
    howl.app = { id: msg.app_id, name: msg.app_name };
    const icon = msg.app_icon || '';
    if (icon.startsWith('data:image/') && base) howl.app.icon = `${base}/i/app/${msg.app_id}.${iconTag(icon)}.png`;
    else if (icon && !icon.startsWith('data:')) howl.app.emoji = icon;
  }
  return { aps, howl };
}

// What shows on the lock screen: HTML tags dropped (links keep their text).
export function plain(msg) {
  let t = String(msg.message || '');
  if (msg.html) t = t.replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
  return t.length > 1000 ? t.slice(0, 999) + '…' : t;
}

// Sends one push. Returns { ok, status, reason, gone } (gone: the token is dead; stop using it).
export async function sendApns(env, device, payload, { priority = 10, expiration = 0, collapse, pushType = 'alert', fetchFn = fetch } = {}) {
  const host = device.apns_env === 'sandbox' ? 'api.sandbox.push.apple.com' : 'api.push.apple.com';
  const headers = {
    authorization: `bearer ${await providerToken(env)}`,
    'apns-topic': env.APNS_TOPIC || 'com.adrianlam.dogear',
    'apns-push-type': pushType,
    'apns-priority': String(pushType === 'background' ? 5 : priority),
    'apns-expiration': String(expiration),
    'content-type': 'application/json',
  };
  if (collapse) headers['apns-collapse-id'] = String(collapse).slice(0, 64);
  const res = await fetchFn(`https://${host}/3/device/${encodeURIComponent(device.apns)}`, { method: 'POST', headers, body: JSON.stringify(payload) });
  if (res.status === 200) return { ok: true, status: 200 };
  let reason = '';
  try { reason = (await res.json()).reason || ''; } catch { /* no body */ }
  if (reason === 'ExpiredProviderToken' || reason === 'InvalidProviderToken') jwtCache = null;
  const gone = res.status === 410 || reason === 'BadDeviceToken' || reason === 'Unregistered';
  return { ok: false, status: res.status, reason, gone };
}
