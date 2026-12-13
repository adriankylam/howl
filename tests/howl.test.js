import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { FakeD1 } from './d1.js';
import { ensureSchema, resetSchemaCache, userKey, setMeta } from '../src/db.js';
import { parseMessage, isQuiet, runPager, resolveTargets } from '../src/send.js';
import { apnsPayload, clearTokenCache } from '../src/apns.js';
import { handle, HowlApp, HowlSend } from '../src/worker.js';
import { parseAddress, textFromEmail, htmlFromEmail, titleFor, pickAlias } from '../src/email.js';
import { emailSettings } from '../src/owner.js';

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
  const res = await appEp.fetch(new Request('https://howl/api/v1/overview'));
  const o = await res.json();
  assert.equal(o.apps.filter((a) => a.name === 'Kennel').length, 1);
  assert.equal(o.apps.find((a) => a.name === 'Kennel').system, true);
  const tok = await appEp.fetch(new Request(`https://howl/api/v1/apps/${o.apps.find((a) => a.name === 'Kennel').id}/token`, { method: 'POST' }));
  assert.equal(tok.status, 400);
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
  await owner('/api/v1/settings', { method: 'PUT', body: { email: { address: 'howl@example.com', aliases: [{ name: 'backups', app: app.id, priority: 1, sound: 'siren', title: 'both', url: true, devices: [dev] }] } } });
  const mail = (to, from = 'bob@example.com') => {
    const raw = `From: Bob <${from}>\r\nTo: ${to}\r\nSubject: Disk full\r\nContent-Type: text/plain\r\n\r\nSee https://x.test/disk\r\n\r\nOn Mon, Bob wrote:\r\n> old\r\n`;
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
});
