// Offline: the shared engine caches the page shell (never /api/, /1/ or /i/).
self.MINI_SW = { name: 'howl', version: 'v2', pages: ['/'], files: ['/manifest.webmanifest'] };
importScripts('/shared/mini-sw.1.0.0.js');

// Alerts in this browser (Web Push from the Howl Worker).
self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch { d = { title: 'Howl', body: e.data && e.data.text() }; }
  const opts = {
    body: d.body || '', tag: d.receipt || `howl-${d.id || Date.now()}`, renotify: !!d.receipt,
    silent: !!d.silent, requireInteraction: d.priority >= 2,
    data: { url: d.url || '/', id: d.id, receipt: d.receipt },
    icon: '/icons/icon-192.v1.png', badge: '/icons/icon-192.v1.png',
  };
  if (d.image) opts.image = `/api/v1/i/${d.image.replace(/^\/i\//, '')}`;
  if (d.priority >= 2) opts.actions = [{ action: 'ack', title: 'Acknowledge' }];
  e.waitUntil(self.registration.showNotification(d.title || 'Howl', opts));
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const data = e.notification.data || {};
  if (e.action === 'ack' && data.id) {
    e.waitUntil(fetch(`/api/v1/messages/${data.id}/ack`, { method: 'POST', credentials: 'same-origin', headers: { 'x-howl': '1', 'content-type': 'application/json' }, body: '{"device":"web"}' }).catch(() => null));
    return;
  }
  const url = new URL(data.url || '/', self.location.origin).href;
  e.waitUntil((async () => {
    if (new URL(url).origin === self.location.origin) {
      const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      for (const w of wins) if (new URL(w.url).origin === self.location.origin) { await w.focus(); return null; }
    }
    return self.clients.openWindow(url);
  })());
});
