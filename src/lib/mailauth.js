// Email Workers: is a message really from the domain it says? (Kit file: src/lib/mailauth.js.)
// Cloudflare Email Routing checks SPF, DKIM and DMARC and records the results in an
// Authentication-Results or ARC-Authentication-Results header at the TOP of the message. Only
// that first header counts: one lower down could have been written by the sender, and
// headers.get() would join them all.
//
//   const results = topAuthResults(rawMessage);
//   if (!senderVerified(results, message.from)) message.setReject('...');

// The first such header's value, unfolded, or ''. Takes the raw message as text or bytes.
export function topAuthResults(raw) {
  const text = typeof raw === 'string' ? raw : new TextDecoder().decode(raw.slice(0, 65536));
  const i = text.search(/\r?\n\r?\n/);
  const head = (i < 0 ? text : text.slice(0, i)).replace(/\r?\n[ \t]+/g, ' ');
  const line = head.split(/\r?\n/).find((l) => /^(arc-)?authentication-results:/i.test(l));
  return line ? line.replace(/^(arc-)?authentication-results:\s*/i, '') : '';
}

// SPF passed for the sender's domain, or DKIM passed with it, or DMARC passed for it.
export function senderVerified(results, from) {
  const domain = String(from || '').split('@')[1]?.toLowerCase();
  if (!domain || !results) return false;
  const r = String(results).toLowerCase();
  const dkim = [...r.matchAll(/dkim=pass[^;]*?header\.(?:d|i)=@?([a-z0-9.-]+)/g)].map((x) => x[1]);
  if (dkim.some((d) => d === domain || domain.endsWith(`.${d}`))) return true;
  const spf = /spf=pass[^;]*?smtp\.mailfrom=(?:[^@;\s]*@)?([a-z0-9.-]+)/.exec(r);
  if (spf && (spf[1] === domain || spf[1].endsWith(`.${domain}`))) return true;
  const dmarc = /dmarc=pass[^;]*?header\.from=([a-z0-9.-]+)/.exec(r);
  return !!dmarc && dmarc[1] === domain;
}

// The strict form, for mail whose sender may be anyone: DMARC passed.
export const dmarcPassed = (results) => /\bdmarc=pass\b/i.test(String(results || ''));
