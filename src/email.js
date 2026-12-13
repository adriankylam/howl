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
//   +p-2 … +p2     priority
//   +<sound>       sound, e.g. +siren
//   +<app name>    send as that app (when no alias has the name)
// Emergencies (p2) repeat every 60 s for an hour unless the alias says otherwise.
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

const allowed = (list, from) => !list.length || list.some((x) => from === x || (x.startsWith('@') && from.endsWith(x)));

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
  if (!allowed(senders, from)) { message.setReject('This sender is not allowed to send Howl alerts'); return { ok: false }; }
  if (message.rawSize > 5_000_000) { message.setReject('Too large'); return { ok: false }; }
  const mail = await PostalMime.parse(message.raw);

  let app = null;
  for (const w of rest) {
    app = await env.DB.prepare('SELECT * FROM apps WHERE lower(name) = ?').bind(w).first();
    if (app) break;
  }
  if (!app && cfg.app) app = await env.DB.prepare('SELECT * FROM apps WHERE id = ?').bind(cfg.app).first();
  if (!app) app = await systemApp(env.DB, 'Email');

  const priority = addr.priority ?? (Number.isInteger(cfg.priority) ? cfg.priority : 0);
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
  if (priority === 2) { fields.retry = cfg.retry || 60; fields.expire = cfg.expire || 3600; }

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
