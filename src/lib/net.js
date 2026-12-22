// Outbound fetches to addresses that people or other sites supply, with abuse and SSRF limits
// (kit file: src/lib/net.js): http(s) only, ports 80/443, no IP addresses or local names, at
// most 3 redirects (each one checked again), a timeout, and a size cap. Give the Worker the
// global_fetch_strictly_public flag too, so fetches can't reach Cloudflare-internal hosts.
//
//   const page = await safeFetch(url, { accept: 'text/html', userAgent: UA });   // page.text, page.url
//   const pic = await safeFetch(url, { raw: true, limits: { maxBytes: 5e6 } });  // pic.body (bytes), pic.contentType
//   Throws FetchError with a code: bad_url, timeout, network, http (status), too_large, redirects.

export const LIMITS = {
  timeoutMs: 10000,
  maxBytes: 2 * 1024 * 1024,
  maxRedirects: 3,
};
export const USER_AGENT = 'Mozilla/5.0 (compatible; adrianlam.com apps/1.0)';

export class FetchError extends Error {
  constructor(code, message, { status = 0, retryAfter = 0 } = {}) {
    super(message);
    this.code = code;
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

// checkUrl(text) -> normalised URL string, or throws FetchError('bad_url').
export function checkUrl(text) {
  let u;
  try { u = new URL(String(text || '').trim()); } catch { throw new FetchError('bad_url', 'That is not a web address'); }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new FetchError('bad_url', 'Only http and https addresses work');
  if (u.username || u.password) throw new FetchError('bad_url', 'Addresses with a user name or password are not allowed');
  if (u.port && u.port !== '80' && u.port !== '443') throw new FetchError('bad_url', 'Only the standard ports (80, 443) are allowed');
  const host = u.hostname.toLowerCase().replace(/\.$/, '');
  if (!host.includes('.') || /^\[|^[\d.]+$|^0x/i.test(host) || /:/.test(host)) throw new FetchError('bad_url', 'Use a domain name, not an IP address or local name');
  if (/(^|\.)(localhost|local|internal|intranet|lan|home|corp|localdomain|home\.arpa|in-addr\.arpa|ip6\.arpa)$/.test(host)) throw new FetchError('bad_url', 'Local network addresses are not allowed');
  u.hash = '';
  return u.href;
}

function charsetOf(contentType, head) {
  const fromHeader = /charset\s*=\s*["']?([\w.:-]+)/i.exec(contentType || '');
  if (fromHeader) return fromHeader[1];
  const xml = /^<\?xml[^>]*encoding\s*=\s*["']([\w.:-]+)/i.exec(head);
  if (xml) return xml[1];
  const meta = /<meta[^>]+charset\s*=\s*["']?([\w.:-]+)/i.exec(head);
  return meta ? meta[1] : 'utf-8';
}

export function decodeBody(bytes, contentType) {
  const head = new TextDecoder('latin1').decode(bytes.subarray(0, 1024));
  let label = charsetOf(contentType, head).toLowerCase();
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) label = 'utf-8';
  try { return new TextDecoder(label).decode(bytes); } catch { return new TextDecoder('utf-8').decode(bytes); }
}

async function readCapped(res, maxBytes) {
  const len = +res.headers.get('content-length');
  if (len && len > maxBytes) throw new FetchError('too_large', `The response is larger than ${Math.round(maxBytes / 1048576)} MB`);
  if (!res.body) return new Uint8Array(0);
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) { try { await reader.cancel(); } catch { /* ignore */ } throw new FetchError('too_large', `The response is larger than ${Math.round(maxBytes / 1048576)} MB`); }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.byteLength; }
  return out;
}

function retryAfterSecs(res) {
  const v = res.headers.get('retry-after');
  if (!v) return 0;
  if (/^\d+$/.test(v)) return Math.min(+v, 86400);
  const t = Date.parse(v);
  return Number.isFinite(t) ? Math.max(0, Math.min((t - Date.now()) / 1000, 86400)) : 0;
}

// safeFetch(url, { accept, userAgent, headers, etag, lastModified, raw, limits, cf, fetchFn }) ->
//   { status, url, notModified, text, etag, lastModified, permanentUrl, contentType }
// permanentUrl is set when every redirect was permanent (301/308), so the caller can move the feed.
/**
 * @param {string | URL} url
 * @param {{ etag?: string | null, lastModified?: string | null, accept?: string, userAgent?: string, headers?: Record<string, string>,
 *   cf?: object, fetchFn?: Function, limits?: { timeoutMs?: number, maxBytes?: number, maxRedirects?: number }, raw?: boolean }} [options]
 */
export async function safeFetch(url, { etag, lastModified, accept, userAgent = USER_AGENT, headers: extra = {}, cf, fetchFn = fetch, limits: own = {}, raw = false } = {}) {
  const limits = { ...LIMITS, ...own };
  let current = checkUrl(url);
  let permanent = true;
  let redirected = false;
  for (let hop = 0; hop <= limits.maxRedirects; hop++) {
    const headers = { ...extra, 'user-agent': userAgent, accept: accept || '*/*' };
    if (!redirected && etag) headers['if-none-match'] = etag;
    if (!redirected && lastModified) headers['if-modified-since'] = lastModified;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), limits.timeoutMs);
    let res;
    try {
      res = await fetchFn(current, { headers, redirect: 'manual', signal: ctrl.signal, ...(cf ? { cf } : {}) });
    } catch (err) {
      clearTimeout(timer);
      if (err && err.name === 'AbortError') throw new FetchError('timeout', `No answer within ${limits.timeoutMs / 1000} seconds`);
      throw new FetchError('network', 'Could not connect to the site');
    }
    try {
      if (res.status >= 300 && res.status < 400 && res.status !== 304) {
        const loc = res.headers.get('location');
        if (!loc) throw new FetchError('http', `HTTP ${res.status} without a new address`, { status: res.status });
        if (res.status !== 301 && res.status !== 308) permanent = false;
        current = checkUrl(new URL(loc, current).href);
        redirected = true;
        try { await res.body?.cancel(); } catch { /* ignore */ }
        continue;
      }
      if (res.status === 304) return { status: 304, url: current, notModified: true, text: '', permanentUrl: redirected && permanent ? current : null };
      if (!res.ok) {
        try { await res.body?.cancel(); } catch { /* ignore */ }
        throw new FetchError('http', `The site answered HTTP ${res.status}`, { status: res.status, retryAfter: retryAfterSecs(res) });
      }
      const contentType = res.headers.get('content-type') || '';
      const bytes = await readCapped(res, limits.maxBytes);
      return {
        status: res.status,
        url: current,
        notModified: false,
        text: raw ? '' : decodeBody(bytes, contentType),
        body: raw ? bytes : undefined,
        bytes: bytes.byteLength,
        contentType,
        etag: res.headers.get('etag') || null,
        lastModified: res.headers.get('last-modified') || null,
        permanentUrl: redirected && permanent ? current : null,
      };
    } finally {
      clearTimeout(timer);
    }
  }
  throw new FetchError('redirects', `More than ${limits.maxRedirects} redirects`);
}

export async function sha256(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
