import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { FakeD1 } from './d1.js';
import { ensureSchema, resetSchemaCache, userKey, setMeta } from '../src/db.js';
import { parseMessage, isQuiet, runPager, resolveTargets } from '../src/send.js';
import { apnsPayload, clearTokenCache } from '../src/apns.js';
import { handle, HowlApp, HowlSend } from '../src/worker.js';
import { parseAddress, textFromEmail, htmlFromEmail, titleFor, pickAlias } from '../src/email.js';
import { emailSettings } from '../src/owner.js';
import { fromWebhook, gotifyPriority, ntfyPriority } from '../src/compat.js';

let env, pushes, calls;

async function p8() {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign']);
  const raw = new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey));
  return `-----BEGIN PRIVATE KEY-----\n${Buffer.from(raw).toString('base64')}\n-----END PRIVATE KEY-----`;
}

const realFetch = globalThis.fetch;
beforeEach(async () => {
  resetSchemaCache();
  clearTokenCache();
  pushes = []; calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.includes('push.apple.com')) {
      pushes.push({ url: u, headers: init.headers, body: JSON.parse(init.body) });
      if (u.includes('deadbeef')) return new Response(JSON.stringify({ reason: 'Unregistered' }), { status: 410 });
      return new Response('', { status: 200 });
    }
    calls.push({ url: u, body: String(init.body || '') });
    return new Response('ok');
  };
  env = {
    DB: new FakeD1(), APNS_KEY: await p8(), APNS_KEY_ID: 'KEY123', APNS_TEAM_ID: 'TEAM123', APNS_TOPIC: 'com.adrianlam.dogear',
    DEV_EMAIL: 'me@example.com', ASSETS: { fetch: () => new Response('page') },
    PAGER: { idFromName: () => 'p', get: () => ({ wake: async (at) => { env.wokeAt = at; } }) },
  };
  await ensureSchema(env.DB);
});
process.on('exit', () => { globalThis.fetch = realFetch; });

const ctx = { waitUntil: () => {} }; // run inline: tests pass no ctx to createMessage
const local = (path, init = {}) => new Request(`http://localhost${path}`, init);
async function owner(path, { method = 'GET', body } = {}) {
  const init = { method, headers: { 'x-howl': '1', origin: 'http://localhost' } };
  if (body !== undefined) { init.body = JSON.stringify(body); init.headers['content-type'] = 'application/json'; }
  const res = await handle(local(path, init), env, undefined);
  return { status: res.status, body: await res.json() };
}
async function form(path, fields) {
  const res = await handle(local(path, { method: 'POST', body: new URLSearchParams(fields) }), env, undefined);
  return { status: res.status, headers: res.headers, body: await res.json() };
}
async function setup() {
  await owner('/api/v1/devices/ios', { method: 'POST', body: { token: 'ab'.repeat(32), name: 'Adrians iPhone' } });
  const { body } = await owner('/api/v1/apps', { method: 'POST', body: { name: 'Backups', icon: '💾' } });
  return { token: body.token, app: body.app, user: await userKey(env.DB) };
}

test('parseMessage follows Pushover rules', () => {
  assert.deepEqual(parseMessage({}).errors, ['message cannot be blank']);
  assert.ok(parseMessage({ message: 'x', priority: 2 }).errors.includes('retry is required for emergency priority'));
  assert.ok(parseMessage({ message: 'x', priority: 2, retry: 10, expire: 60 }).errors[0].startsWith('retry must be at least 30'));
  assert.ok(parseMessage({ message: 'x', priority: 2, retry: 30, expire: 20000 }).errors[0].startsWith('expire must be'));
  assert.ok(parseMessage({ message: 'x', html: 1, monospace: 1 }).errors.includes('html and monospace cannot both be set'));
  assert.ok(parseMessage({ message: 'x', url: 'javascript:alert(1)' }).errors.includes('url is invalid'));
  assert.ok(parseMessage({ message: 'x', sound: 'pushover' }).errors.includes('sound is invalid'));
  assert.deepEqual(parseMessage({ message: 'x', priority: '1', sound: 'bark' }).errors, []);
});

test('quiet hours overnight in Melbourne', () => {
  const s = { tz: 'Australia/Melbourne', quiet: { on: true, start: '22:00', end: '07:00', days: [0, 1, 2, 3, 4, 5, 6] } };
  assert.equal(isQuiet(s, Date.parse('2026-12-13T12:30:00Z')), true); // 23:30 AEDT
  assert.equal(isQuiet(s, Date.parse('2026-12-13T19:30:00Z')), true); // 06:30
  assert.equal(isQuiet(s, Date.parse('2026-12-13T01:00:00Z')), false); // 12:00
  assert.equal(isQuiet({ ...s, quiet: { ...s.quiet, on: false } }, Date.parse('2026-12-13T12:30:00Z')), false);
});

test('APNs payload per priority', () => {
  const base = { id: 1, message: 'Hi', title: 'T', sound: 'bark', app_id: 'a', app_name: 'Kennel' };
  assert.equal(apnsPayload({ ...base, priority: 0 }).aps.sound, 'bark.wav');
  assert.equal(apnsPayload({ ...base, priority: 0 }, { quiet: true }).aps.sound, undefined);
  assert.equal(apnsPayload({ ...base, priority: -1 }).aps['interruption-level'], 'passive');
  assert.equal(apnsPayload({ ...base, priority: 1 }, { quiet: true }).aps['interruption-level'], 'time-sensitive');
  const e = apnsPayload({ ...base, priority: 2, receipt: 'r1' }, { critical: true });
  assert.deepEqual(e.aps.sound, { critical: 1, name: 'bark.wav', volume: 1 });
  assert.equal(e.aps.category, 'HOWL_EMERGENCY');
  assert.equal(apnsPayload({ ...base, priority: 2 }).aps['interruption-level'], 'time-sensitive');
  assert.equal(apnsPayload({ ...base, priority: 0, html: 1, message: '<b>A</b> &amp; B' }).aps.alert.body, 'A & B');
});

test('send through the Pushover API reaches the iPhone', async () => {
  const { token, user } = await setup();
  const r = await form('/1/messages.json', { token, user, message: 'Backup done', title: 'Weekly', priority: '1', url: 'https://kennel.adrianlam.com' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.status, 1);
  assert.equal(r.headers.get('x-limit-app-remaining'), '9999');
  assert.equal(pushes.length, 1);
  assert.match(pushes[0].url, /api\.push\.apple\.com\/3\/device\/abab/);
  assert.equal(pushes[0].headers['apns-topic'], 'com.adrianlam.dogear');
  assert.match(pushes[0].headers.authorization, /^bearer [\w-]+\.[\w-]+\.[\w-]+$/);
  assert.equal(pushes[0].body.aps.alert.title, 'Weekly');
  assert.equal(pushes[0].body.aps.alert.subtitle, 'Backups');
  assert.equal(pushes[0].body.howl.url, 'https://kennel.adrianlam.com');
  const list = await owner('/api/v1/messages');
  assert.equal(list.body.messages[0].message, 'Backup done');
  assert.equal(list.body.messages[0].app.icon, '💾');
  assert.deepEqual(list.body.messages[0].delivered, ['Adrians-iPhone']);
});

test('bad token, bad user, JSON body, device names', async () => {
  const { token, user } = await setup();
  assert.equal((await form('/1/messages.json', { token: 'a'.repeat(30), user, message: 'x' })).body.errors[0], 'application token is invalid');
  assert.equal((await form('/1/messages.json', { token, user: 'u'.repeat(30), message: 'x' })).body.errors[0], 'user identifier is invalid');
  assert.equal((await form('/1/messages.json', { token, user, message: 'x', device: 'nope' })).body.errors[0], 'device name is not valid for user');
  const res = await handle(local('/1/messages.json', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token, user, message: 'json', device: 'adrians-iphone' }) }), env);
  assert.equal((await res.json()).status, 1);
  const v = await form('/1/users/validate.json', { token, user });
  assert.deepEqual(v.body.devices, ['Adrians-iPhone']);
});

test('priority -2 is kept but not pushed; dead tokens are switched off', async () => {
  const { token, user } = await setup();
  await form('/1/messages.json', { token, user, message: 'history only', priority: '-2' });
  assert.equal(pushes.length, 0);
  await owner('/api/v1/devices/ios', { method: 'POST', body: { token: 'deadbeef'.repeat(8), name: 'Old' } });
  await form('/1/messages.json', { token, user, message: 'hi' });
  const o = await owner('/api/v1/overview');
  const old = o.body.devices.find((d) => d.name === 'Old');
  assert.equal(old.enabled, false);
});

test('emergency: receipt, repeats, ack with callback, cancel by tag', async () => {
  const { token, user } = await setup();
  const r = await form('/1/messages.json', { token, user, message: 'Site down', priority: '2', retry: '60', expire: '600', callback: 'https://example.com/cb', tags: 'site,down' });
  assert.match(r.body.receipt, /^r[a-z0-9]{29}$/);
  assert.equal(pushes.length, 1);
  assert.equal(pushes[0].body.aps.category, 'HOWL_EMERGENCY');
  assert.ok(env.wokeAt > Date.now());
  // The pager repeats once retry has passed.
  await runPager(env, { now: Date.now() + 61_000 });
  assert.equal(pushes.length, 2);
  let rec = await handle(local(`/1/receipts/${r.body.receipt}.json?token=${token}`), env);
  let rb = await rec.json();
  assert.equal(rb.acknowledged, 0);
  assert.equal(rb.expired, 0);
  const msgs = await owner('/api/v1/messages?pending=1');
  const id = msgs.body.messages[0].id;
  const ack = await owner(`/api/v1/messages/${id}/ack`, { method: 'POST', body: { device: 'Adrians-iPhone' } });
  assert.equal(ack.body.ok, true);
  assert.equal(calls.filter((c) => c.url === 'https://example.com/cb').length, 1);
  assert.match(calls.find((c) => c.url === 'https://example.com/cb').body, /acknowledged=1/);
  rec = await handle(local(`/1/receipts/${r.body.receipt}.json?token=${token}`), env);
  rb = await rec.json();
  assert.equal(rb.acknowledged, 1);
  assert.equal(rb.acknowledged_by_device, 'Adrians-iPhone');
  assert.equal(rb.called_back, 1);
  // Acked: no more repeats.
  const before = pushes.filter((p) => p.body.aps.alert).length;
  await runPager(env, { now: Date.now() + 200_000 });
  assert.equal(pushes.filter((p) => p.body.aps.alert).length, before);
  // Cancel by tag.
  const r2 = await form('/1/messages.json', { token, user, message: 'Disk', priority: '2', retry: '30', expire: '600', tags: 'disk' });
  const c = await form('/1/receipts/cancel_by_tag/disk.json', { token });
  assert.equal(c.body.canceled, 1);
  rec = await handle(local(`/1/receipts/${r2.body.receipt}.json?token=${token}`), env);
  assert.equal((await rec.json()).expired, 1);
});

test('monthly limit', async () => {
  const { token, user, app } = await setup();
  await owner(`/api/v1/apps/${app.id}`, { method: 'PATCH', body: { monthly_limit: 1 } });
  assert.equal((await form('/1/messages.json', { token, user, message: 'one' })).status, 200);
  const r = await form('/1/messages.json', { token, user, message: 'two' });
  assert.equal(r.status, 429);
  const lim = await handle(local(`/1/apps/limits.json?token=${token}`), env);
  assert.equal((await lim.json()).remaining, 0);
});

test('attachment: picture stored, link in payload, served by key', async () => {
  const { token, user } = await setup();
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da6364f8ffbf1e000502027f3d0d3a0e0000000049454e44ae426082', 'hex');
  const r = await form('/1/messages.json', { token, user, message: 'pic', attachment_base64: png.toString('base64'), attachment_type: 'image/png' });
  assert.equal(r.body.status, 1);
  const img = pushes[0].body.howl.image;
  assert.match(img, /^https:\/\/howl\.adrianlam\.com\/i\/[a-f0-9]{16}\.[a-f0-9]{32}$/);
  const res = await handle(local(new URL(img).pathname), env);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'image/png');
  const bad = await handle(local(new URL(img).pathname.replace(/.$/, '0') === new URL(img).pathname ? '/i/x' : new URL(img).pathname.replace(/.$/, '0')), env);
  assert.equal(bad.status, 404);
  const notPic = await form('/1/messages.json', { token, user, message: 'x', attachment_base64: btoa('hello world'), attachment_type: 'image/png' });
  assert.equal(notPic.status, 400);
});

test('glances and groups', async () => {
  const { token, user } = await setup();
  const g = await form('/1/glances.json', { token, user, title: 'Uptime', count: '12', percent: '99' });
  assert.equal(g.body.status, 1);
  assert.equal(pushes.at(-1).headers['apns-push-type'], 'background');
  const list = await owner('/api/v1/glances');
  assert.equal(list.body.glances[0].count, 12);
  const o = await owner('/api/v1/overview');
  const grp = await owner('/api/v1/groups', { method: 'POST', body: { name: 'Phones', devices: [o.body.devices[0].id] } });
  const sent = await form('/1/messages.json', { token, user: grp.body.group.key, message: 'to group' });
  assert.equal(sent.body.status, 1);
  const info = await handle(local(`/1/groups/${grp.body.group.key}.json?token=${token}`), env);
  assert.equal((await info.json()).users[0].device, 'Adrians-iPhone');
});

test('owner page needs Access; writes need the header', async () => {
  delete env.DEV_EMAIL;
  const res = await handle(local('/api/v1/overview'), env);
  assert.equal(res.status, 401);
  env.DEV_EMAIL = 'me@example.com';
  const bad = await handle(local('/api/v1/apps', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }), env);
  assert.equal(bad.status, 403);
});

test('web send form, quiet hours, settings', async () => {
  await setup();
  await owner('/api/v1/settings', { method: 'PUT', body: { quiet: { on: true, start: '00:00', end: '00:00' } } });
  const r = await owner('/api/v1/messages', { method: 'POST', body: { message: 'From the web', title: 'Hi', sound: 'chime' } });
  assert.equal(r.body.ok, true);
  assert.equal(pushes[0].body.aps.sound, undefined); // quiet hours: no sound
  await owner('/api/v1/messages', { method: 'POST', body: { message: 'Loud', priority: 1 } });
  assert.equal(pushes[1].body.aps.sound, 'howl.wav'); // high priority gets through
  const list = await owner('/api/v1/messages?app=howl');
  assert.equal(list.body.messages.length, 2);
  await owner('/api/v1/messages/clear', { method: 'POST', body: {} });
  assert.equal((await owner('/api/v1/messages')).body.messages.length, 0);
});

test('HowlSend (Kennel) and HowlApp (Dogear) entrypoints', async () => {
  await setup();
  const sender = new HowlSend(ctx, env);
  const r = await sender.send({ app: 'Kennel', title: 'Site down', message: 'kibble is down', priority: 1 });
  assert.equal(r.status, 1);
  const r2 = await sender.send({ app: 'Kennel', message: 'again' });
  assert.equal(r2.status, 1);
  const appEp = new HowlApp(ctx, env);
  const res = await appEp.fetch(new Request('https://howl/api/v1/overview', { headers: { 'x-howl-owner': '1' } }));
  const o = await res.json();
  assert.equal(o.apps.filter((a) => a.name === 'Kennel').length, 1);
  assert.equal(o.apps.find((a) => a.name === 'Kennel').system, true);
  const tok = await appEp.fetch(new Request(`https://howl/api/v1/apps/${o.apps.find((a) => a.name === 'Kennel').id}/token`, { method: 'POST', headers: { 'x-howl-owner': '1' } }));
  assert.equal(tok.status, 400);
  // Nobody named: refused, not treated as the owner.
  assert.equal((await appEp.fetch(new Request('https://howl/api/v1/overview'))).status, 403);
});

test('email address options and text', () => {
  assert.deepEqual(parseAddress('howl+p2+siren@adrianlam.com'), { base: 'howl', priority: 2, sound: 'siren', words: [] });
  assert.deepEqual(parseAddress('howl+kennel+p-1@x'), { base: 'howl', priority: -1, sound: null, words: ['kennel'] });
  assert.equal(textFromEmail({ html: '<p>Hello</p><p>World &amp; more</p>' }), 'Hello\n\nWorld & more');
  assert.equal(textFromEmail({ text: 'Body\n-- \nsig' }), 'Body');
  assert.equal(textFromEmail({ text: 'Done\n\nOn Mon, 1 Dec 2026, Bob wrote:\n> old' }), 'Done');
  assert.equal(textFromEmail({ text: 'Keep\n> quoted' }, { strip: false }), 'Keep\n> quoted');
  assert.equal(htmlFromEmail({ html: '<div><strong>Disk</strong> full <a href="https://x.test/a" style="c">see</a><img src=x></div>' }), '<b>Disk</b> full <a href="https://x.test/a">see</a>');
  assert.equal(titleFor({ subject: 'Hi', from: { name: 'Bob' } }, 'b@x', 'both'), 'Bob: Hi');
  assert.equal(titleFor({ subject: '' }, 'b@x', 'subject'), 'Email from b@x');
});

test('email aliases', () => {
  const aliases = [{ name: 'backups', on: true }, { name: 'off', on: false }];
  assert.equal(pickAlias(parseAddress('backups@x'), aliases, 'howl').alias.name, 'backups');
  const r = pickAlias(parseAddress('howl+backups+kennel@x'), aliases, 'howl');
  assert.equal(r.alias.name, 'backups');
  assert.deepEqual(r.rest, ['kennel']);
  assert.equal(pickAlias(parseAddress('off@x'), aliases, 'howl').alias, null);
  assert.equal(pickAlias(parseAddress('howl+kennel@x'), aliases, 'howl').alias, null);
  const s = emailSettings({ aliases: [{ name: 'Backups', priority: 1, title: 'nope' }, { name: 'backups' }, { name: 'p1' }, { name: 'siren' }, { name: 'bad name' }] }, { on: true });
  assert.deepEqual(s.aliases.map((a) => [a.name, a.priority, a.title]), [['backups', 1, 'subject']]);
  assert.equal(emailSettings({ address: 'Howl@Lamaservers.com' }, {}).address, 'howl@lamaservers.com');
  assert.equal(emailSettings({ address: 'nope' }, {}).address, null);
});

test('pager deletes old history', async () => {
  const { token, user } = await setup();
  await form('/1/messages.json', { token, user, message: 'old' });
  await setMeta(env.DB, 'settings', { keep_days: 1 });
  await runPager(env, { now: Date.now() + 2 * 86400000 });
  assert.equal((await owner('/api/v1/messages')).body.messages.length, 0);
  const t = await resolveTargets(env.DB, user);
  assert.equal(t.devices.length, 1);
});

test('email to an alias uses its settings', async () => {
  const { app } = await setup();
  const dev = (await owner('/api/v1/overview')).body.devices[0].name;
  await owner('/api/v1/settings', { method: 'PUT', body: { email: { address: 'howl@example.com', senders: ['@example.com'], aliases: [{ name: 'backups', app: app.id, priority: 1, sound: 'siren', title: 'both', url: true, devices: [dev] }] } } });
  const mail = (to, from = 'bob@example.com', auth = `mx.cloudflare.net; dkim=pass header.d=${from.split('@')[1]}; spf=pass smtp.mailfrom=${from}`) => {
    const raw = `${auth ? `Authentication-Results: ${auth}\r\n` : ''}From: Bob <${from}>\r\nTo: ${to}\r\nSubject: Disk full\r\nContent-Type: text/plain\r\n\r\nSee https://x.test/disk\r\n\r\nOn Mon, Bob wrote:\r\n> old\r\n`;
    const m = { from, to, raw: new Blob([raw]).stream(), rawSize: raw.length, rejected: null, setReject(r) { this.rejected = r; } };
    return m;
  };
  const { handleEmail } = await import('../src/email.js');
  const m1 = mail('howl+backups@example.com');
  const r = await handleEmail(m1, env, ctx);
  assert.equal(m1.rejected, null);
  assert.equal(r.status, 1);
  const msg = (await owner('/api/v1/messages')).body.messages[0];
  assert.equal(msg.title, 'Bob: Disk full');
  assert.equal(msg.priority, 1);
  assert.equal(msg.sound, 'siren');
  assert.equal(msg.url, 'https://x.test/disk');
  assert.equal(msg.message, 'See https://x.test/disk');
  const m2 = mail('nobody@example.com');
  await handleEmail(m2, env, ctx);
  assert.equal(m2.rejected, 'No such Howl address');
  const m3 = mail('backups+p-1@example.com');
  await handleEmail(m3, env, ctx);
  assert.equal(m3.rejected, null);
  assert.equal((await owner('/api/v1/messages')).body.messages[0].priority, -1);
  // Email can't send an emergency: +p2 arrives as High.
  const m4 = mail('howl+p2@example.com');
  await handleEmail(m4, env, ctx);
  assert.equal(m4.rejected, null);
  assert.equal((await owner('/api/v1/messages')).body.messages[0].priority, 1);
  // A sender that isn't listed, and a listed sender whose domain didn't pass SPF or DKIM.
  const m5 = mail('howl@example.com', 'eve@evil.test');
  await handleEmail(m5, env, ctx);
  assert.equal(m5.rejected, 'This sender is not allowed to send Howl alerts');
  const m6 = mail('howl@example.com', 'bob@example.com', 'mx.cloudflare.net; dkim=fail header.d=example.com; spf=softfail smtp.mailfrom=bob@example.com');
  await handleEmail(m6, env, ctx);
  assert.equal(m6.rejected, 'Howl could not check who sent this email');
  // A forged pass lower down doesn't count: only Cloudflare's header at the top does.
  const m7 = mail('howl@example.com', 'bob@example.com', 'mx.cloudflare.net; spf=fail smtp.mailfrom=bob@example.com\r\nAuthentication-Results: fake; dkim=pass header.d=example.com');
  await handleEmail(m7, env, ctx);
  assert.equal(m7.rejected, 'Howl could not check who sent this email');
});

test('email: Cloudflare ARC-Authentication-Results at the top counts (SES-sent NAS mail)', async () => {
  const { topAuthResults, senderVerified } = await import('../src/lib/mailauth.js');
  const head = 'ARC-Seal: i=1; a=rsa-sha256; d=cloudflare-email.net; cv=none; b=x\r\n'
    + 'ARC-Authentication-Results: i=1; mx.cloudflare.net;\r\n\tdkim=pass header.d=adrianlam.net header.s=abc header.b=x;\r\n\tdkim=pass header.d=amazonses.com header.s=def header.b=y;\r\n\tdmarc=pass header.from=adrianlam.net policy.dmarc=quarantine;\r\n\tspf=pass (mx.cloudflare.net: domain of x@ap-southeast-2.amazonses.com designates 1.2.3.4 as permitted sender) smtp.mailfrom=0108@ap-southeast-2.amazonses.com\r\n'
    + 'Authentication-Results: fake; dkim=pass header.d=evil.test\r\n'
    + 'From: adrian@adrianlam.net\r\n\r\nbody';
  const r = topAuthResults(head);
  assert.match(r, /^i=1; mx\.cloudflare\.net/);
  assert.equal(senderVerified(r, 'adrian@adrianlam.net'), true);
  assert.equal(senderVerified(r, 'eve@evil.test'), false);
  // SES without Easy DKIM on the From domain: only amazonses.com passes, so it is still refused.
  const noDkim = 'ARC-Authentication-Results: i=1; mx.cloudflare.net; dkim=pass header.d=amazonses.com; dmarc=fail header.from=adrianlam.net; spf=pass smtp.mailfrom=0108@ap-southeast-2.amazonses.com\r\n\r\n';
  assert.equal(senderVerified(topAuthResults(noDkim), 'adrian@adrianlam.net'), false);
});

test('email senders: empty list = owner only, * = anyone', async () => {
  const { allowed } = await import('../src/email.js');
  const { senderVerified } = await import('../src/lib/mailauth.js');
  assert.equal(allowed([], 'me@x.test', 'Me@x.test'), true);
  assert.equal(allowed([], 'eve@x.test', 'me@x.test'), false);
  assert.equal(allowed([], 'eve@x.test', ''), false);
  assert.equal(allowed(['*'], 'eve@x.test', 'me@x.test'), true);
  assert.equal(allowed(['@x.test'], 'bob@x.test'), true);
  assert.equal(senderVerified('mx; dmarc=pass header.from=x.test.evil', 'a@x.test'), false);
  assert.equal(senderVerified('mx; dmarc=pass header.from=x.test', 'a@x.test'), true);
});

async function raw(path, init = {}) {
  const res = await handle(local(path, init), env, ctx);
  return { status: res.status, body: await res.json() };
}
const latest = async () => (await owner('/api/v1/messages')).body.messages[0];

test('Gotify-style sending', async () => {
  const { token } = await setup();
  assert.equal((await raw('/gotify/message', { method: 'POST', body: JSON.stringify({ message: 'x' }), headers: { 'content-type': 'application/json' } })).status, 401);
  const r = await raw(`/gotify/message?token=${token}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: 'Sonarr', message: 'Episode grabbed', priority: 8, extras: { 'client::notification': { click: { url: 'https://x.test/e' } } } }) });
  assert.equal(r.status, 200);
  assert.equal(r.body.message, 'Episode grabbed');
  const m = await latest();
  assert.deepEqual([m.title, m.priority, m.url, m.app.name], ['Sonarr', 1, 'https://x.test/e', 'Backups']);
  const f = await raw('/gotify/message', { method: 'POST', headers: { 'x-gotify-key': token }, body: new URLSearchParams({ message: 'form' }) });
  assert.equal(f.status, 200);
  assert.equal((await raw('/gotify/message', { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: '{}' })).status, 400);
  assert.deepEqual([0, 2, 5, 9, 10].map(gotifyPriority), [-2, -1, 0, 1, 1]);
});

test('ntfy-style sending', async () => {
  const { token } = await setup();
  let r = await raw('/ntfy/backups', { method: 'POST', body: 'Disk full', headers: { authorization: `Bearer ${token}`, title: 'NAS', priority: 'high', tags: 'warning,disk', click: 'https://nas.test' } });
  assert.equal(r.status, 200);
  assert.equal(r.body.event, 'message');
  let m = await latest();
  assert.deepEqual([m.title, m.message, m.priority, m.url], ['NAS', 'Disk full', 1, 'https://nas.test']);
  // The token as the topic, options in the address.
  r = await raw(`/ntfy/${token}?title=Hi&priority=2`, { method: 'PUT', body: 'quiet one' });
  m = await latest();
  assert.deepEqual([r.status, m.title, m.priority], [200, 'Hi', -1]);
  // Basic auth with the token as the password, and JSON to the root.
  r = await raw('/ntfy', { method: 'POST', headers: { authorization: `Basic ${btoa(':' + token)}`, 'content-type': 'application/json' }, body: JSON.stringify({ topic: 'x', message: 'json', title: 'J', priority: 1 }) });
  m = await latest();
  assert.deepEqual([r.status, m.title, m.priority], [200, 'J', -2]);
  // ?auth= is the Authorization header, base64.
  r = await raw(`/ntfy/x?auth=${btoa(`Bearer ${token}`).replace(/=+$/, '')}`, { method: 'POST', body: 'a' });
  assert.equal(r.status, 200);
  assert.equal((await raw('/ntfy/x', { method: 'POST', body: 'a' })).status, 401);
  // curl -d sends a form type; ntfy still treats the body as the message.
  await raw(`/ntfy/${token}`, { method: 'POST', body: 'curl body', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  assert.equal((await latest()).message, 'curl body');
  // A picture as the body.
  const png = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='), (c) => c.charCodeAt(0));
  r = await raw(`/ntfy/${token}`, { method: 'PUT', body: png, headers: { filename: 'cam.png' } });
  m = await latest();
  assert.equal(r.status, 200);
  assert.ok(m.image);
  assert.equal(m.message, 'Picture: cam.png');
  assert.deepEqual(['min', 'low', '3', 'high', 'urgent'].map(ntfyPriority), [-2, -1, 0, 1, 1]);
});

test('webhooks understand common shapes', async () => {
  const { token } = await setup();
  const post = (body, headers = {}) => raw(`/hook/${token}`, { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body), headers: { 'content-type': 'application/json', ...headers } });
  assert.equal((await post({ text: 'Slack says hi' })).status, 200);
  assert.equal((await latest()).message, 'Slack says hi');
  await post({ content: 'Discord', embeds: [{ title: 'Build', description: 'passed' }] });
  assert.deepEqual([(await latest()).title, (await latest()).message], ['Build', 'Discord\npassed']);
  await post({ heartbeat: { status: 0, msg: 'timeout' }, monitor: { name: 'Plex', url: 'https://plex.test' }, msg: '[Plex] [🔴 Down] timeout' });
  let m = await latest();
  assert.deepEqual([m.title, m.priority, m.url], ['Plex', 1, 'https://plex.test']);
  await post({ status: 'firing', commonLabels: { alertname: 'DiskFull', severity: 'critical' }, alerts: [{ status: 'firing', annotations: { summary: 'Disk at 95%' } }], externalURL: 'https://am.test' });
  m = await latest();
  assert.deepEqual([m.title, m.message, m.priority], ['[FIRING] DiskFull', '• Disk at 95%', 1]);
  await post({ action: 'opened', pull_request: { title: 'Fix it', html_url: 'https://gh.test/pr/1' }, repository: { full_name: 'a/b' }, sender: { login: 'bob' } }, { 'x-github-event': 'pull_request' });
  m = await latest();
  assert.deepEqual([m.title, m.message, m.url], ['a/b: pull request opened', 'Fix it\nby bob', 'https://gh.test/pr/1']);
  await raw(`/hook/${token}?title=Cron&priority=-1`, { method: 'POST', body: 'backup done' });
  m = await latest();
  assert.deepEqual([m.title, m.message, m.priority], ['Cron', 'backup done', -1]);
  assert.equal((await raw('/hook/nope', { method: 'POST', body: 'x' })).status, 401);
  assert.deepEqual(fromWebhook({ title: 'T', message: 'M', priority: 1 }).priority, 1);
});

test('SABnzbd through Apprise (jsons://howl/hook/<token>)', async () => {
  const { token } = await setup();
  const apprise = (type, title, message, q = '') => raw(`/hook/${token}${q}`, { method: 'POST', body: JSON.stringify({ version: '1.0', title, message, attachments: [], type }), headers: { 'content-type': 'application/json', 'user-agent': 'SABnzbd' } });
  let r = await apprise('success', 'Download Completed', 'Ubuntu.24.04.iso');
  assert.equal(r.status, 200);
  let m = await latest();
  assert.deepEqual([m.title, m.message, m.priority], ['Download Completed', 'Ubuntu.24.04.iso', 0]);
  await apprise('failure', 'Download Failed', 'Broken.nzb - Unpacking failed');
  m = await latest();
  assert.deepEqual([m.title, m.message, m.priority], ['Download Failed', 'Broken.nzb - Unpacking failed', 1]);
  // Apprise's -name=value options arrive as ?name=value and win.
  await apprise('failure', 'Warning', 'Disk nearly full', '?priority=-1&sound=none');
  m = await latest();
  assert.equal(m.priority, -1);
  // Apprise's form:// service.
  await raw(`/hook/${token}`, { method: 'POST', body: new URLSearchParams({ version: '1.0', title: 'Error', message: 'Server down', type: 'failure' }) });
  m = await latest();
  assert.deepEqual([m.title, m.message, m.priority], ['Error', 'Server down', 1]);
  // A plain body that happens to have a type field isn't treated as Apprise.
  assert.equal(fromWebhook({ title: 'T', message: 'M', type: 'failure' }).priority, undefined);
});

test('people: own keys, devices and alerts', async () => {
  const { token, user } = await setup();
  const add = await owner('/api/v1/people', { method: 'POST', body: { name: 'Kai', email: 'Kai@Example.com' } });
  assert.equal(add.status, 200);
  const kai = add.body.person;
  assert.match(kai.key, /^u[a-z0-9]{29}$/);
  assert.equal((await owner('/api/v1/people', { method: 'POST', body: { name: 'Dup', email: 'kai@example.com' } })).status, 409);

  // Kai's phone signs up through Dogear (HowlApp with x-howl-person).
  const app = new HowlApp(ctx, env);
  const as = (path, init = {}) => app.fetch(new Request(`https://howl.internal${path}`, { ...init, headers: { 'x-howl-person': 'kai@example.com', 'content-type': 'application/json', ...(init.headers || {}) } }));
  const dev = await (await as('/api/v1/devices/ios', { method: 'POST', body: JSON.stringify({ token: 'cd'.repeat(32), name: 'Kai iPhone' }) })).json();
  assert.equal(dev.device.person, kai.id);
  assert.equal((await app.fetch(new Request('https://howl.internal/api/v1/overview', { headers: { 'x-howl-person': 'nobody@example.com' } }))).status, 403);
  assert.equal((await as('/api/v1/apps', { method: 'POST', body: '{}' })).status, 403);
  assert.equal((await as('/api/v1/people', { method: 'POST', body: '{}' })).status, 403);

  // Kai's key reaches only Kai's phone; the owner's key only the owner's.
  pushes = [];
  assert.equal((await form('/1/messages.json', { token, user: kai.key, message: 'for Kai' })).status, 200);
  assert.deepEqual(pushes.map((p) => p.url.split('/').pop()), ['cd'.repeat(32)]);
  pushes = [];
  await form('/1/messages.json', { token, user, message: 'for Adrian' });
  assert.deepEqual(pushes.map((p) => p.url.split('/').pop()), ['ab'.repeat(32)]);

  // Kai sees only their alert; the owner sees both, each marked with who it was for.
  const kaiList = await (await as('/api/v1/messages')).json();
  assert.deepEqual(kaiList.messages.map((m) => m.message), ['for Kai']);
  const all = (await owner('/api/v1/messages')).body.messages;
  assert.deepEqual(all.map((m) => [m.message, m.to]), [['for Adrian', ['owner']], ['for Kai', [kai.id]]]);
  const adriansOnly = (await owner('/api/v1/messages?person=owner')).body.messages;
  assert.deepEqual(adriansOnly.map((m) => m.message), ['for Adrian']);
  // Kai can't open or acknowledge Adrian's alert.
  const adriansId = all[0].id;
  assert.equal((await as(`/api/v1/messages/${adriansId}`)).status, 404);
  assert.equal((await as(`/api/v1/messages/${adriansId}/ack`, { method: 'POST', body: '{}' })).status, 404);
  // Unread counts are each person's own, and reading yours leaves theirs.
  assert.equal((await (await as('/api/v1/pending')).json()).unread, 1);
  await owner('/api/v1/messages/read', { method: 'POST', body: {} });
  assert.equal((await (await as('/api/v1/pending')).json()).unread, 1);
  assert.equal((await owner('/api/v1/pending')).body.unread, 0);

  // A group with Kai in it reaches Kai's phone plus a named device.
  const ov = (await owner('/api/v1/overview')).body;
  assert.equal(ov.people.length, 2);
  assert.equal(ov.people.find((p) => p.id === kai.id).devices, 1);
  const adrianPhone = ov.devices.find((d) => d.person === 'owner').id;
  const g = (await owner('/api/v1/groups', { method: 'POST', body: { name: 'Family', people: [kai.id], devices: [adrianPhone] } })).body.group;
  pushes = [];
  await form('/1/messages.json', { token, user: g.key, message: 'dinner' });
  assert.equal(pushes.length, 2);
  assert.equal((await (await as('/api/v1/messages')).json()).messages[0].message, 'dinner');

  // Kai can make a new key for themselves; removing Kai removes their phone.
  const nk = await (await as('/api/v1/user-key', { method: 'POST', body: '{}' })).json();
  assert.notEqual(nk.user_key, kai.key);
  assert.equal(await userKey(env.DB), user);
  await owner(`/api/v1/people/${kai.id}`, { method: 'DELETE' });
  assert.equal((await owner('/api/v1/overview')).body.devices.length, 1);
  assert.equal((await owner(`/api/v1/people/owner`, { method: 'DELETE' })).status, 400);
});

test('the user key from before people is kept', async () => {
  await setMeta(env.DB, 'user_key', 'uoldkey2345678923456789234567x');
  assert.equal(await userKey(env.DB), 'uoldkey2345678923456789234567x');
});

test('apps: silent by default, token kept and shown, logo lookup guarded', async () => {
  const made = await owner('/api/v1/apps', { method: 'POST', body: { name: 'Sonarr' } });
  assert.equal(made.body.app.sound, 'none');
  assert.equal(made.body.app.token, made.body.token);
  const picked = await owner('/api/v1/apps', { method: 'POST', body: { name: 'Radarr', sound: 'bark' } });
  assert.equal(picked.body.app.sound, 'bark');
  const again = await owner(`/api/v1/apps/${made.body.app.id}/token`, { method: 'POST', body: {} });
  const ov = await owner('/api/v1/overview');
  assert.equal(ov.body.apps.find((a) => a.id === made.body.app.id).token, again.body.token);
  assert.notEqual(again.body.token, made.body.token);
  assert.equal((await owner('/api/v1/logo/..%2Fsecret')).status, 400);
});

test('ntfy: what Home Assistant asks for', async () => {
  const { token } = await setup();
  for (const base of ['/ntfy', `/ntfy/${token}`]) {
    const acc = await raw(`${base}/v1/account`, { method: 'GET' });
    assert.equal(acc.status, 200);
    assert.equal(acc.body.username, '*');
    assert.ok(acc.body.stats && acc.body.limits);
    assert.equal((await raw(`${base}/v1/version`, { method: 'GET' })).body.commit, 'howl');
  }
  // Token in the server address, any topic, JSON publish to the server address.
  let r = await raw(`/ntfy/${token}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ topic: 'homeassistant', message: 'Door open', title: 'Front', priority: 4 }) });
  let m = await latest();
  assert.deepEqual([r.status, m.title, m.message, m.priority], [200, 'Front', 'Door open', 1]);
  // Token as the topic, plain server address.
  r = await raw('/ntfy', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ topic: token, message: 'Hi' }) });
  assert.equal(r.status, 200);
  // Attachment upload: PUT <server>/<topic> with the token in the server address.
  r = await raw(`/ntfy/${token}/homeassistant`, { method: 'PUT', body: 'text', headers: { title: 'Up' } });
  assert.equal(r.status, 200);
});

test('iPhone payload carries the app icon for Pushover-style banners', async () => {
  const icon = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const p = apnsPayload({ id: 1, priority: 0, message: 'Hi', app_id: 'a1', app_name: 'Home Assistant', app_icon: icon }, { base: 'https://howl.test' });
  assert.equal(p.howl.app.name, 'Home Assistant');
  assert.match(p.howl.app.icon, /^https:\/\/howl\.test\/i\/app\/a1\.[a-f0-9]{8}\.png$/);
  const e = apnsPayload({ id: 2, priority: 0, message: 'Hi', app_id: 'a2', app_name: 'Backups', app_icon: '💾' }, { base: 'https://howl.test' });
  assert.equal(e.howl.app.emoji, '💾');
  assert.equal(apnsPayload({ id: 3, priority: 0, message: 'Hi' }).howl.app, undefined);
  // The icon link serves the picture, without sign-in.
  const made = await owner('/api/v1/apps', { method: 'POST', body: { name: 'HA', icon } });
  const url = apnsPayload({ id: 4, priority: 0, message: 'x', app_id: made.body.app.id, app_name: 'HA', app_icon: icon }, { base: '' }).howl.app;
  const tag = apnsPayload({ id: 4, priority: 0, message: 'x', app_id: made.body.app.id, app_name: 'HA', app_icon: icon }, { base: 'http://localhost' }).howl.app.icon.split('/i/')[1];
  assert.ok(url);
  const res = await handle(local(`/i/${tag}`), env, undefined);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'image/png');
  assert.equal((await handle(local(`/i/app/${made.body.app.id}.00000000.png`), env, undefined)).status, 404);
});

test('JSON messages read as words, not JSON', async () => {
  const { token, user } = await setup();
  // A webhook body Howl doesn't know: Key: value lines.
  await raw(`/hook/${token}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ entity_id: 'binary_sensor.door', state: 'on', attributes: { friendly_name: 'Front door', battery: 80 }, flags: ['a', 'b'], ok: true, gone: null }) });
  let m = await latest();
  assert.equal(m.message, 'Entity id: binary_sensor.door\nState: on\nAttributes › Friendly name: Front door\nAttributes › Battery: 80\nFlags: a, b\nOk: yes');
  // JSON posted to an ntfy topic (no JSON type) uses its title and message.
  await raw(`/ntfy/${token}`, { method: 'POST', body: JSON.stringify({ title: 'Washer', message: 'Done', click: 'https://w.test' }) });
  m = await latest();
  assert.deepEqual([m.title, m.message, m.url], ['Washer', 'Done', 'https://w.test']);
  // ntfy's own JSON publish sent to the token address without a JSON type.
  await raw(`/ntfy/${token}`, { method: 'POST', body: JSON.stringify({ topic: 'homeassistant', message: 'Door open', title: 'Front' }) });
  m = await latest();
  assert.deepEqual([m.title, m.message], ['Front', 'Door open']);
  // A Pushover-API message that is itself JSON (a template that dumps data).
  const r = await form('/1/messages.json', { token, user, message: '{"title":"Backup","message":"3 files failed","url":"https://b.test"}' });
  assert.equal(r.status, 200);
  m = await latest();
  assert.deepEqual([m.title, m.message, m.url], ['Backup', '3 files failed', 'https://b.test']);
  // Monospace keeps JSON exactly as sent.
  await form('/1/messages.json', { token, user, message: '{"a":1}', monospace: '1' });
  assert.equal((await latest()).message, '{"a":1}');
  // Long JSON isn't cut into broken JSON first.
  const big = { items: Array.from({ length: 80 }, (_, i) => ({ name: `item ${i}`, size: i })) };
  await raw(`/gotify/message?token=${token}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: 'Big', message: JSON.stringify(big) }) });
  m = await latest();
  assert.ok(!m.message.includes('{'), m.message);
  assert.match(m.message, /^Items 1 › Name: item 0\n/);
  // Plain text is untouched.
  await raw(`/hook/${token}`, { method: 'POST', body: 'plain words' });
  assert.equal((await latest()).message, 'plain words');
});

test('readableJson and tidyJsonFields', async () => {
  const { readableJson, tidyJsonFields } = await import('../src/readable.js');
  assert.equal(readableJson([1, 2]), '1, 2');
  assert.equal(tidyJsonFields({ message: '{"a":1}', monospace: '1' }).message, '{"a":1}');
  assert.equal(tidyJsonFields({ message: '{"a":1}', title: 'Mine' }).message, 'A: 1');
  assert.equal(tidyJsonFields({ message: '{not json}' }).message, '{not json}');
  assert.equal(tidyJsonFields({ message: '42' }).message, '42');
});

test('watches: line disruptions once each, in the commute window; rain soon once', async () => {
  const { runWatches, rainSoon, inWindow, cleanWatch } = await import('../src/watch.js');
  await setup();
  // Thursday 18 Dec 2026, 8:00 am in Melbourne.
  const NOW = Date.parse('2026-12-17T21:00:00Z');
  let r = await owner('/api/v1/settings', { method: 'PUT', body: { watch: { line: { on: true }, rain: { on: true, chance: 50 } } } });
  assert.equal(r.body.settings.watch.line.on, true);
  assert.deepEqual(r.body.settings.watch.line.days, [1, 2, 3, 4, 5]);
  assert.ok(env.wokeAt, 'turning a watch on wakes the pager');
  let heads = { items: [
    { id: 'train:a1', kind: 'line', major: true, effect: 'No service', title: 'Buses replace trains Clifton Hill to Eltham', lines: ['Hurstbridge'], url: 'https://www.ptv.vic.gov.au/d/1', when: null },
    { id: 'train:a2', kind: 'line', major: false, title: 'Works tonight', lines: ['Hurstbridge'], when: '2026-12-18T21:00:00+11:00' },
    { id: 'fire:x', kind: 'fire', major: true, title: 'Total Fire Ban' },
  ] };
  env.HOMEPAGE = { headsUp: async () => heads };
  const dry = { time: ['2026-12-18T08:00', '2026-12-18T08:15', '2026-12-18T08:30', '2026-12-18T08:45', '2026-12-18T09:00'], precipitation: [0, 0, 0.6, 1, 0], precipitation_probability: [10, 20, 70, 80, 30] };
  const fetchFn = async () => new Response(JSON.stringify({ utc_offset_seconds: 39600, minutely_15: dry }));
  const next = await runWatches(env, { now: NOW, fetchFn });
  assert.equal(next, NOW + 10 * 60e3);
  let msgs = (await owner('/api/v1/messages')).body.messages;
  assert.deepEqual(msgs.map((m) => [m.title, m.priority]).sort(), [['Hurstbridge: No service', 1], ['Rain in about 30 min', 0]]);
  await runWatches(env, { now: NOW + 10 * 60e3, fetchFn });
  msgs = (await owner('/api/v1/messages')).body.messages;
  assert.equal(msgs.length, 2, 'nothing sent twice');
  // Outside the window (Saturday): nothing, and the pager wakes in 30 minutes.
  heads = { items: [{ id: 'train:a3', kind: 'line', title: 'New', lines: ['Hurstbridge'] }] };
  const sat = Date.parse('2026-12-19T21:00:00Z');
  await owner('/api/v1/settings', { method: 'PUT', body: { watch: { rain: { on: false } } } });
  assert.equal(await runWatches(env, { now: sat, fetchFn }), sat + 30 * 60e3);
  assert.equal((await owner('/api/v1/messages')).body.messages.length, 2);
  // Helpers.
  assert.equal(rainSoon({ utc_offset_seconds: 39600, minutely_15: { ...dry, precipitation: [0.5, 0, 0, 0, 0] } }, 50, NOW), null, 'already raining');
  assert.equal(inWindow(cleanWatch({}).line, Date.parse('2026-12-18T06:00:00Z'), 'Australia/Melbourne'), true, '5 pm Friday');
  assert.equal(inWindow(cleanWatch({ line: { from2: '' } }).line, Date.parse('2026-12-18T06:00:00Z'), 'Australia/Melbourne'), false);
});

test('watches: leave now for Satchel trip bookings, once each', async () => {
  const { runWatches } = await import('../src/watch.js');
  await setup();
  const NOW = Date.parse('2026-12-18T06:50:00Z'); // 5:50 pm Melbourne
  await owner('/api/v1/settings', { method: 'PUT', body: { watch: { trips: { on: true } } } });
  env.SATCHEL = { trips: async () => ({ ok: true, soon: [
    { id: 's1', title: 'Dinner at Chin Chin', tripName: 'Weekend', place: 'Chin Chin', at: '2026-12-18T07:30:00Z', leaveBy: '2026-12-18T07:00:00Z', minutes: 25, by: 'transit', url: 'https://satchel.adrianlam.com/#/trips/t/plan' },
    { id: 's2', title: 'Later thing', at: '2026-12-18T11:00:00Z', leaveBy: '2026-12-18T10:30:00Z', minutes: 20, by: 'transit' },
  ] }) };
  await runWatches(env, { now: NOW });
  let msgs = (await owner('/api/v1/messages')).body.messages;
  assert.deepEqual(msgs.map((m) => m.title), ['Leave by 6:00 pm: Dinner at Chin Chin']);
  assert.equal(msgs[0].priority, 1);
  await runWatches(env, { now: NOW + 5 * 60e3 });
  assert.equal((await owner('/api/v1/messages')).body.messages.length, 1, 'once');
  delete env.SATCHEL;
});

test('a second address only takes alerts', async () => {
  const { token } = await setup();
  const page = await handle(new Request('https://howl.lamaservers.com/'), env);
  assert.equal(page.status, 404);
  const api = await handle(new Request('https://howl.lamaservers.com/api/v1/settings'), env);
  assert.equal(api.status, 404);
  const hook = await handle(new Request('https://howl.lamaservers.com/hook/nope', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"title":"x"}' }), env);
  assert.equal(hook.status, 401);
  const ok = await handle(new Request(`https://howl.lamaservers.com/hook/${token}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"title":"Dogear build 1 is ready in TestFlight","message":"x"}' }), env, ctx);
  assert.equal(ok.status, 200, await ok.clone().text());
  const home = await handle(new Request('https://howl.adrianlam.com/'), env);
  assert.equal(await home.text(), 'page');
});
