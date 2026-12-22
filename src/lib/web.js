// Request checks every private app shares (kit file: src/lib/web.js).
import { error } from './http.js';

export const isLocal = (url) => url.hostname === 'localhost' || url.hostname === '127.0.0.1';

// Changes must come from the app's own page: same origin, the app's custom header (another
// site can't send it), and JSON. anyType: true for uploads, which send the file's own type.
//   if (!ownPage(request, url, 'x-dogear')) return error(403, 'cross_site', '...');
export function ownPage(request, url, header, { anyType = false } = {}) {
  const origin = request.headers.get('origin');
  const site = request.headers.get('sec-fetch-site');
  if (origin && origin !== url.origin) return false;
  if (!origin && site && site !== 'same-origin') return false;
  if (request.headers.get(header) !== '1') return false;
  const type = request.headers.get('content-type');
  return anyType || !type || /^application\/json\b/i.test(type);
}

// null when allowed, else the 429 to send. limiter: a rate limit binding (missing = allowed).
export async function limited(limiter, key, message = 'Too many requests. Slow down a little.') {
  if (!limiter) return null;
  const { success } = await limiter.limit({ key });
  return success ? null : error(429, 'rate_limited', message, { headers: { 'retry-after': '60' } });
}

// Routes where a token is the sign-in (Access is bypassed): count tries by address BEFORE
// looking the token up, so made-up tokens can't use the database allowance every app shares.
//   const slow = await limitedByAddress(env.API_LIMIT, request); if (slow) return slow;
export const limitedByAddress = (limiter, request, message) => limited(limiter, `ip:${request.headers.get('cf-connecting-ip') || 'unknown'}`, message);
