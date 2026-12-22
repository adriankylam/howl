// Shared HTTP helpers for an app's Worker (tier B apps: static files plus /api/*).
// Copied into each app as src/lib/http.js by the shared template's sync.sh; don't
// edit an app's copy. Master copy: github.com/adriankylam/mini-apps-shared (kit/http.js).
//
//   import { router, json, error, cached } from './lib/http.js';
//   const api = router({
//     'GET /api/v1/rates': async (req, env, ctx) => cached(req, ctx, 6 * 3600, () => json(await buildRates())),
//     'GET /api/v1/holidays/:country/:year': async (req, env, ctx, { country, year }) => ...,
//   });
//   export default { fetch: (req, env, ctx) => api(req, env, ctx) };
//
// Conventions (see the kit section of the template README):
//   - JSON bodies; errors are { "error": "Readable message", "code": "slug" }.
//   - Every response says how it may be cached (Cache-Control is always set).
//   - Paths a second client reads (the dashboard) are versioned: /api/v1/...
// No dependencies; runs in Workers and in Node 18+ (tests).

const JSON_TYPE = 'application/json; charset=utf-8';

// json(data, { status, cache, headers }): cache is a Cache-Control value or a number of
// seconds (public, max-age=N). Default: no-store.
export function json(data, { status = 200, cache = 'no-store', headers = {} } = {}) {
  const h = new Headers(headers);
  h.set('content-type', JSON_TYPE);
  if (!h.has('cache-control')) h.set('cache-control', typeof cache === 'number' ? `public, max-age=${cache}` : cache);
  return new Response(JSON.stringify(data), { status, headers: h });
}

// error(status, code, message, { headers, extra }): extra fields are merged into the body.
export function error(status, code, message, { headers = {}, extra = {} } = {}) {
  return json({ ...extra, error: message, code }, { status, headers });
}

// router(routes, { prefix }): routes are keyed "METHOD /path", where a segment may be :name.
// Returns async (request, env, ctx) => Response. Paths under prefix (default /api/) that match
// nothing get a JSON 404; a known path with another method gets a 405 with Allow; a handler that
// throws gets a JSON 500 (the error is logged, not shown). HEAD is answered by GET routes.
export function router(routes, { prefix = '/api/' } = {}) {
  const table = Object.entries(routes).map(([key, handler]) => {
    const [method, path] = key.trim().split(/\s+/);
    const names = [];
    const re = new RegExp('^' + path.split('/').map((seg) => {
      if (seg.startsWith(':')) { names.push(seg.slice(1)); return '([^/]+)'; }
      return seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }).join('/') + '/?$');
    return { method: method.toUpperCase(), re, names, handler };
  });
  return async (request, env, ctx) => {
    const url = new URL(request.url);
    const method = request.method === 'HEAD' ? 'GET' : request.method;
    const allow = new Set();
    for (const r of table) {
      const m = r.re.exec(url.pathname);
      if (!m) continue;
      if (r.method !== method) { allow.add(r.method); continue; }
      const params = {};
      r.names.forEach((n, i) => { params[n] = decodeURIComponent(m[i + 1]); });
      try {
        return await r.handler(request, env, ctx, params, url);
      } catch (err) {
        console.error(`${request.method} ${url.pathname}:`, err && err.stack || err);
        return error(500, 'internal', 'Something went wrong');
      }
    }
    if (allow.size) {
      const list = [...allow, ...(allow.has('GET') ? ['HEAD'] : [])].join(', ');
      return error(405, 'method_not_allowed', `Use ${list}`, { headers: { allow: list } });
    }
    if (url.pathname === prefix.replace(/\/$/, '') || url.pathname.startsWith(prefix)) return error(404, 'not_found', 'Not found');
    return null; // not an API path: the caller serves static files (env.ASSETS.fetch)
  };
}

// cached(request, ctx, ttl, build, { cache, key }): serve a GET from the edge cache, or call
// build() (returns a Response), store a copy for ttl seconds if it is a 200, and return it.
// The key is the URL without its query string unless you pass one.
/**
 * @param {Request} request
 * @param {{ waitUntil?: Function } | undefined} ctx
 * @param {number} ttl seconds
 * @param {() => Promise<Response> | Response} build
 * @param {{ cache?: Cache, key?: string }} [options]
 */
export async function cached(request, ctx, ttl, build, { cache = globalThis.caches && globalThis.caches.default, key } = {}) {
  const url = new URL(request.url);
  const cacheKey = new Request(key || url.origin + url.pathname, { method: 'GET' });
  if (cache) {
    const hit = await cache.match(cacheKey);
    if (hit) return hit;
  }
  const res = await build();
  if (cache && res.status === 200) {
    const copy = new Response(res.clone().body, res);
    copy.headers.set('cache-control', `public, max-age=${ttl}`);
    const put = cache.put(cacheKey, copy);
    if (ctx && ctx.waitUntil) ctx.waitUntil(put); else await put;
  }
  return res;
}

// cors(request, response, origins): when the request's Origin is in the list, return the response
// with Access-Control-Allow-Origin set (and Vary: Origin). preflight(request, origins, methods)
// answers an OPTIONS request, or returns null. Same-origin pages and server-side clients (Home
// Assistant) need neither; use them only for a web page on another domain.
export function cors(request, response, origins = []) {
  const origin = request.headers.get('origin');
  if (!origin || !origins.includes(origin)) return response;
  const res = new Response(response.body, response);
  res.headers.set('access-control-allow-origin', origin);
  res.headers.append('vary', 'Origin');
  return res;
}

export function preflight(request, origins = [], methods = ['GET']) {
  if (request.method !== 'OPTIONS') return null;
  const origin = request.headers.get('origin');
  if (!origin || !origins.includes(origin)) return new Response(null, { status: 403, headers: { 'cache-control': 'no-store' } });
  return new Response(null, {
    status: 204,
    headers: {
      'access-control-allow-origin': origin,
      'access-control-allow-methods': methods.join(', '),
      'access-control-allow-headers': 'content-type, authorization',
      'access-control-max-age': '86400',
      vary: 'Origin',
      'cache-control': 'no-store',
    },
  });
}
