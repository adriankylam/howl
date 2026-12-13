// Howl's D1 tables. ensureSchema() runs the migrations once per Worker instance (cheap: one
// read of meta.schema when nothing changed).
//
//   apps         senders: one token each (kept as a SHA-256 hash), icon, default sound,
//                monthly limit, mute
//   devices      where alerts go: iPhones (APNs token, through the Dogear app) and browsers
//                (Web Push subscription on howl.adrianlam.com)
//   groups       a key that sends to a set of devices (Pushover's delivery groups)
//   messages     the history, plus emergency receipts (receipt, retry, expire, ack, callback)
//   attachments  one picture per message, served at /i/<id>.<key>
//   glances      the latest glance data (title, text, subtext, count, percent) for widgets
//   meta         schema version, user key, settings, VAPID keys

const MIGRATIONS = [
  `CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS apps (
     id TEXT PRIMARY KEY, name TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, token_tail TEXT NOT NULL,
     icon TEXT, sound TEXT, monthly_limit INTEGER NOT NULL DEFAULT 10000, month TEXT, sent INTEGER NOT NULL DEFAULT 0,
     muted_until INTEGER, created INTEGER NOT NULL, last_used INTEGER, system INTEGER NOT NULL DEFAULT 0);
   CREATE TABLE IF NOT EXISTS devices (
     id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, apns TEXT UNIQUE, apns_env TEXT,
     web_sub TEXT, enabled INTEGER NOT NULL DEFAULT 1, created INTEGER NOT NULL, last_seen INTEGER,
     last_error TEXT, fails INTEGER NOT NULL DEFAULT 0);
   CREATE TABLE IF NOT EXISTS groups (
     key TEXT PRIMARY KEY, name TEXT NOT NULL, devices TEXT NOT NULL DEFAULT '[]', created INTEGER NOT NULL);
   CREATE TABLE IF NOT EXISTS messages (
     id INTEGER PRIMARY KEY AUTOINCREMENT, request TEXT NOT NULL, app_id TEXT, title TEXT, message TEXT NOT NULL,
     html INTEGER NOT NULL DEFAULT 0, mono INTEGER NOT NULL DEFAULT 0, priority INTEGER NOT NULL DEFAULT 0,
     sound TEXT, url TEXT, url_title TEXT, ts INTEGER NOT NULL, created INTEGER NOT NULL, expires_at INTEGER,
     targets TEXT, attachment TEXT, tags TEXT, receipt TEXT UNIQUE, retry INTEGER, expire_at INTEGER,
     callback TEXT, last_sent INTEGER, acked_at INTEGER, acked_by TEXT, called_back_at INTEGER,
     cancelled INTEGER NOT NULL DEFAULT 0, read INTEGER NOT NULL DEFAULT 0, quiet INTEGER NOT NULL DEFAULT 0,
     delivered TEXT);
   CREATE INDEX IF NOT EXISTS messages_created ON messages (created);
   CREATE INDEX IF NOT EXISTS messages_app ON messages (app_id, created);
   CREATE INDEX IF NOT EXISTS messages_pending ON messages (priority, acked_at, cancelled) WHERE receipt IS NOT NULL;
   CREATE TABLE IF NOT EXISTS attachments (
     id TEXT PRIMARY KEY, key TEXT NOT NULL, type TEXT NOT NULL, data BLOB NOT NULL, created INTEGER NOT NULL);
   CREATE TABLE IF NOT EXISTS glances (
     device TEXT PRIMARY KEY, title TEXT, text TEXT, subtext TEXT, count INTEGER, percent INTEGER, updated INTEGER NOT NULL);`,
];

let ready = null;

export async function ensureSchema(db) {
  if (ready === db) return;
  let version = 0;
  try {
    const row = await db.prepare("SELECT value FROM meta WHERE key = 'schema'").first();
    version = row ? Number(row.value) : 0;
  } catch { version = 0; }
  for (let i = version; i < MIGRATIONS.length; i++) {
    const parts = MIGRATIONS[i].split(/;\s*\n/).map((s) => s.trim()).filter(Boolean);
    await db.batch(parts.map((sql) => db.prepare(sql)));
    await db.prepare("INSERT INTO meta (key, value) VALUES ('schema', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(String(i + 1)).run();
  }
  ready = db;
}

export function resetSchemaCache() { ready = null; }

export async function getMeta(db, key, fallback = null) {
  const row = await db.prepare('SELECT value FROM meta WHERE key = ?').bind(key).first();
  return row ? JSON.parse(row.value) : fallback;
}

export async function setMeta(db, key, value) {
  await db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .bind(key, JSON.stringify(value)).run();
}

// Keys and tokens look like Pushover's: 30 letters and digits, so scripts that check the
// format still accept them. The first letter says what it is (a app, u user, g group).
const ALPHA = 'abcdefghijkmnopqrstuvwxyz23456789';
export function makeKey(prefix) {
  const bytes = crypto.getRandomValues(new Uint8Array(29));
  return prefix + Array.from(bytes, (b) => ALPHA[b % ALPHA.length]).join('');
}

export async function sha256(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
}

// The one user key (made on first use). Kept in plain text like Pushover's: on its own it
// can't send anything; sending needs an app token too.
export async function userKey(db) {
  let key = await getMeta(db, 'user_key');
  if (!key) {
    key = makeKey('u');
    await db.prepare("INSERT INTO meta (key, value) VALUES ('user_key', ?) ON CONFLICT(key) DO NOTHING").bind(JSON.stringify(key)).run();
    key = await getMeta(db, 'user_key');
  }
  return key;
}

export const DEFAULT_SETTINGS = {
  tz: 'Australia/Melbourne',
  quiet: { on: false, start: '22:00', end: '07:00', days: [0, 1, 2, 3, 4, 5, 6] },
  sound: 'howl',
  keep_days: 90,
  // Email in. address: shown in Settings (defaults to the EMAIL_ADDRESS variable). The rest are
  // the main address's defaults; aliases each override them (see src/email.js).
  email: {
    on: true, address: null, app: null, senders: [], priority: 0, sound: null, devices: [],
    title: 'subject', html: false, mono: false, strip: true, attach: true, url: false, aliases: [],
  },
};

export async function settings(db) {
  const s = await getMeta(db, 'settings', {});
  return { ...DEFAULT_SETTINGS, ...s, quiet: { ...DEFAULT_SETTINGS.quiet, ...(s.quiet || {}) }, email: { ...DEFAULT_SETTINGS.email, ...(s.email || {}) } };
}
