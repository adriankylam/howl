// Email in (Pushover's email gateway): Cloudflare Email Routing hands mail for the Howl
// address to this Worker, and it becomes an alert. The subject is the title, the text is the
// message, and the first picture is attached.
//
// Addresses (the domain is whatever Email Routing sends here; Settings > Email shows it):
//   howl@…                        your main address (Settings > Email sets its defaults)
//   <user key>@…                  also your main address, like Pushover's <key>@pomail.net
//   <alias>@…  or  howl+<alias>@… an alias with its own app, priority, sound, devices and
//                                  formatting (Settings > Email > Aliases). <alias>@ needs its
//                                  own Email Routing rule (or a catch-all); the + form needs none.
// Options after a + override the alias for one email:
//   +p-2 … +p1     priority (email can't send emergencies: +p2 and an alias set to
//                  Emergency arrive as High, so a stray or forged email can't page all night)
//   +<sound>       sound, e.g. +siren
//   +<app name>    send as that app (when no alias has the name)
// Who may send: the alias's or main address's sender list; an empty list means the owner
// (ALLOWED_EMAIL) only, and * means anyone. The sender must also pass Cloudflare's own SPF
// or DKIM check for their domain (senderVerified), so a forged From is turned away.
import PostalMime from 'postal-mime';
import { settings, userKey } from './db.js';
import { createMessage, sniffImage, LIMITS } from './send.js';
import { isSound } from './sounds.js';
import { systemApp } from './owner.js';

const NAME = /^[a-z0-9][a-z0-9._-]{0,39}$/;

// Splits an address into its base name and + options. Alias names are matched later.
export function parseAddress(to) {
  const local = String(to || '').split('@')[0].toLowerCase();
  const [base, ...parts] = local.split('+');
  const out = { base, priority: null, sound: null, words: [] };
  for (const p of parts) {
    const m = /^p(-?[0-2])$/.exec(p);
    if (m) out.priority = Number(m[1]);
    else if (isSound(p)) out.sound = p;
    else if (NAME.test(p)) out.words.push(p);
  }
  return out;
}

// Finds the alias an address is for: its base name, or the first + word naming one.
export function pickAlias(addr, aliases, mainBase) {
  const on = (aliases || []).filter((a) => a.on !== false);
  if (addr.base !== mainBase) {
    const a = on.find((x) => x.name === addr.base);
    if (a) return { alias: a, rest: addr.words };
  }
  for (const w of addr.words) {
    const a = on.find((x) => x.name === w);
    if (a) return { alias: a, rest: addr.words.filter((x) => x !== w) };
  }
  return { alias: null, rest: addr.words };
}

const unescape = (t) => t.replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');

// Drops quoted replies ("On … wrote:" and > lines) and the signature ("-- ").
export function stripQuoted(t) {
  t = t.split(/\n-- ?\n/)[0];
  t = t.split(/\n(?:On .{4,200}wrote:|-----Original Message-----|From: .+\nSent: )/)[0];
  return t.split('\n').filter((l) => !/^\s*>/.test(l)).join('\n');
}

// Plain text from an email. opts.strip drops quotes and signatures (on unless turned off).
export function textFromEmail(mail, opts = {}) {
  let t = (mail.text || '').trim();
  if (!t && mail.html) t = unescape(mail.html.replace(/<(style|script|head)[\s\S]*?<\/\1>/gi, '').replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|tr|h\d|li)>/gi, '\n\n').replace(/<[^>]+>/g, ''));
  t = t.replace(/\r/g, '');
  if (opts.strip !== false) t = stripQuoted(t);
  t = t.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  return t.length > LIMITS.message ? t.slice(0, LIMITS.message - 1) + '…' : t;
}

// The email's HTML cut down to what alerts can show (bold, italic, underline, links).
export function htmlFromEmail(mail, opts = {}) {
  if (!mail.html) return null;
  let h = mail.html.replace(/<(style|script|head|title)[\s\S]*?<\/\1>/gi, '').replace(/<!--[\s\S]*?-->/g, '');
  h = h.replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|tr|h\d|li|blockquote)>/gi, '\n\n');
  if (opts.strip !== false) h = h.replace(/<blockquote[\s\S]*?<\/blockquote>/gi, '');
  h = h.replace(/<(\/?)(strong|b)\b[^>]*>/gi, '<$1b>').replace(/<(\/?)(em|i)\b[^>]*>/gi, '<$1i>').replace(/<(\/?)u\b[^>]*>/gi, '<$1u>');
  h = h.replace(/<a\b[^>]*?href\s*=\s*"(https?:[^"]+)"[^>]*>/gi, (_, u) => `<a href="${u}">`).replace(/<\/a\s*>/gi, '</a>');
  h = h.replace(/<(?!\/?(b|i|u)>|a href="|\/a>)[^>]*>/gi, '');
  h = h.replace(/\r/g, '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  if (opts.strip !== false) h = stripQuoted(h).trim();
  return h.length > LIMITS.message ? null : h;
}

export function titleFor(mail, from, how) {
  const sender = (mail.from && (mail.from.name || mail.from.address)) || from;
  const subject = (mail.subject || '').trim();
  let t = how === 'sender' ? sender : how === 'both' ? (subject ? `${sender}: ${subject}` : sender) : subject || `Email from ${sender}`;
  return t.slice(0, LIMITS.title);
}

// Empty list = the owner only; '*' = anyone; '@example.com' = a whole domain.
export function allowed(list, from, ownerEmail = '') {
  const l = (list || []).map((x) => String(x).toLowerCase());
  if (!l.length) return !!ownerEmail && from === String(ownerEmail).trim().toLowerCase();
  return l.some((x) => x === '*' || from === x || (x.startsWith('@') && from.endsWith(x)));
}

// The first Authentication-Results or ARC-Authentication-Results header in the raw message.
// Cloudflare Email Routing records its SPF/DKIM/DMARC checks at the TOP of the message, and
// it can do so in an ARC-Authentication-Results header ("i=1; mx.cloudflare.net; ...") rather
// than a plain one, so both count; one lower down could have been written by the sender (same
// rule as Paws parcels mail).
export function topAuthResults(rawText) {
  const i = rawText.search(/\r?\n\r?\n/);
  const head = (i < 0 ? rawText : rawText.slice(0, i)).replace(/\r?\n[ \t]+/g, ' ');
  const line = head.split(/\r?\n/).find((l) => /^(arc-)?authentication-results:/i.test(l));
  return line ? line.replace(/^(arc-)?authentication-results:\s*/i, '') : '';
}

// Accept the sender when SPF passed for their domain, or DKIM passed with their domain, or
// DMARC passed for it.
export function senderVerified(results, from) {
  const domain = String(from || '').split('@')[1]?.toLowerCase();
  if (!domain || !results) return false;
  const r = String(results).toLowerCase();
  const ok = (d) => d === domain || domain.endsWith(`.${d}`);
  if ([...r.matchAll(/dkim=pass[^;]*?header\.(?:d|i)=@?([a-z0-9.-]+)/g)].some((x) => ok(x[1]))) return true;
  const spf = /spf=pass[^;]*?smtp\.mailfrom=(?:[^@;\s]*@)?([a-z0-9.-]+)/.exec(r);
  if (spf && (spf[1] === domain || spf[1].endsWith(`.${domain}`))) return true;
  const dmarc = /dmarc=pass[^;]*?header\.from=([a-z0-9.-]+)/.exec(r);
  return !!dmarc && dmarc[1] === domain;
}

export async function handleEmail(message, env, ctx) {
  const s = await settings(env.DB);
  const e = s.email;
  if (!e.on) { message.setReject('Howl email is turned off'); return { ok: false }; }
  const from = String(message.from || '').toLowerCase();
  const addr = parseAddress(message.to);
  const main = String(e.address || env.EMAIL_ADDRESS || 'howl@').split('@')[0].toLowerCase().split('+')[0];
  const key = (await userKey(env.DB)).toLowerCase();
  const { alias, rest } = pickAlias(addr, e.aliases, addr.base === key ? addr.base : main);
  // An address that is neither the main one, the user key nor an alias is turned away.
  if (!alias && addr.base !== main && addr.base !== key) { message.setReject('No such Howl address'); return { ok: false }; }
  const cfg = { ...e, ...(alias || {}) };
  const senders = alias && alias.senders && alias.senders.length ? alias.senders : e.senders;
  if (!allowed(senders, from, env.ALLOWED_EMAIL)) { message.setReject('This sender is not allowed to send Howl alerts'); return { ok: false }; }
  if (message.rawSize > 5_000_000) { message.setReject('Too large'); return { ok: false }; }
  const raw = await new Response(message.raw).arrayBuffer();
  const head = new TextDecoder().decode(raw.slice(0, 65536));
  if (!senderVerified(topAuthResults(head), from)) { message.setReject('Howl could not check who sent this email'); return { ok: false }; }
  const mail = await PostalMime.parse(raw);

  let app = null;
  for (const w of rest) {
    app = await env.DB.prepare('SELECT * FROM apps WHERE lower(name) = ?').bind(w).first();
    if (app) break;
  }
  if (!app && cfg.app) app = await env.DB.prepare('SELECT * FROM apps WHERE id = ?').bind(cfg.app).first();
  if (!app) app = await systemApp(env.DB, 'Email');

  const priority = Math.min(1, addr.priority ?? (Number.isInteger(cfg.priority) ? cfg.priority : 0));
  const html = cfg.html ? htmlFromEmail(mail, cfg) : null;
  const fields = {
    title: titleFor(mail, from, cfg.title),
    message: html || textFromEmail(mail, cfg) || '(no text)',
    priority,
  };
  if (html) fields.html = 1;
  else if (cfg.mono) fields.monospace = 1;
  const snd = addr.sound || cfg.sound;
  if (snd) fields.sound = snd;
  if (cfg.devices && cfg.devices.length) fields.device = cfg.devices.join(',');
  if (cfg.url) {
    const m = /https?:\/\/[^\s<>"')\]]+/.exec(mail.text || mail.html || '');
    if (m && m[0].length <= LIMITS.url) fields.url = m[0];
  }
  if (cfg.ttl) fields.ttl = cfg.ttl;

  let attachment = null;
  if (cfg.attach !== false) {
    for (const a of mail.attachments || []) {
      const bytes = a.content instanceof ArrayBuffer ? new Uint8Array(a.content) : typeof a.content === 'string' ? new TextEncoder().encode(a.content) : new Uint8Array(a.content);
      const type = sniffImage(bytes);
      if (type && bytes.length <= LIMITS.attachment) { attachment = { bytes, type }; break; }
    }
  }
  const r = await createMessage(env, ctx, { app, key: cfg.key || undefined, fields, attachment });
  if (!r.status) message.setReject(`Howl could not use this email: ${r.errors.join('; ')}`);
  return r;
}
