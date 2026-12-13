// howl.adrianlam.com: the Howl screens (alerts.js) over /api/v1, behind Cloudflare Access.
import { mountAlerts } from './alerts.js';

class ApiError extends Error {
  constructor(status, data) { super((data && data.error) || `HTTP ${status}`); this.status = status; this.code = data && data.code; }
}

async function request(method, path, body) {
  const init = { method, headers: { 'x-howl': '1' }, credentials: 'same-origin', redirect: 'manual' };
  if (body !== undefined) { init.body = JSON.stringify(body); init.headers['content-type'] = 'application/json'; }
  const res = await fetch(`/api/v1${path}`, init);
  if (res.type === 'opaqueredirect' || res.status === 0 || res.status === 401) {
    document.getElementById('signin').hidden = false;
    throw new ApiError(401, { error: 'Sign in again' });
  }
  let data = null;
  try { data = await res.json(); } catch { data = null; }
  if (!res.ok) throw new ApiError(res.status, data);
  return data;
}

function b64uToBytes(s) {
  const b = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4));
  return Uint8Array.from(b, (c) => c.charCodeAt(0));
}

// "Get alerts in this browser": a Web Push subscription for this browser.
const webPush = ('serviceWorker' in navigator && 'PushManager' in window) ? {
  async subscribe(save) {
    if (Notification.permission === 'denied') throw new Error('Notifications are blocked for this site in your browser settings');
    if (await Notification.requestPermission() !== 'granted') throw new Error('Allow notifications to get alerts here');
    const reg = await navigator.serviceWorker.register('/sw.js');
    await navigator.serviceWorker.ready;
    const { key } = await request('GET', '/push/key');
    let sub = await reg.pushManager.getSubscription();
    if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64uToBytes(key) });
    const ua = navigator.userAgent;
    const name = `${/Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'Browser'}-${/Mac OS X/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows' : /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iPhone' : 'Linux'}`;
    await save(sub.toJSON(), name);
  },
} : null;

const TABS = ['alerts', 'send', 'apps', 'devices', 'settings'];
const start = TABS.includes(location.hash.slice(2)) ? location.hash.slice(2) : 'alerts';
const view = mountAlerts(document.getElementById('howl'), {
  request,
  image: (att) => `/api/v1/i/${att}`,
  logo: (name) => `/api/v1/logo/${name}`,
  sound: (name) => `/sounds/${name}.wav`,
  webPush,
  tab: start,
  onTab: (t) => history.replaceState(null, '', t === 'alerts' ? '#/' : `#/${t}`),
  onUnread: (n) => { document.title = n ? `(${n}) Howl` : 'Howl'; },
});
window.addEventListener('hashchange', () => { const t = location.hash.slice(2); if (TABS.includes(t)) view.show(t); });
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') view.refresh(); });
document.addEventListener('keydown', (e) => {
  const typing = e.target.closest('input, textarea, select, [contenteditable]');
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && e.target.closest('.hw-send')) { e.preventDefault(); e.target.closest('form').requestSubmit(); return; }
  if (typing || e.ctrlKey || e.metaKey || e.altKey) return;
  if (/^[1-5]$/.test(e.key)) { view.show(TABS[Number(e.key) - 1]); e.preventDefault(); }
  if (e.key === '/') { view.show('alerts'); setTimeout(() => document.querySelector('.hw-search input')?.focus(), 50); e.preventDefault(); }
});
document.querySelector('[data-act=signin]').addEventListener('click', () => location.reload());
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
