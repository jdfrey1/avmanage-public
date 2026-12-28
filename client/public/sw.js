// avManage service worker: shows push notifications and opens the app where each one points.
// It doesn't cache anything (the app always loads fresh from the server).
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('push', (e) => {
  let msg = {};
  try { msg = e.data ? e.data.json() : {}; } catch { msg = { body: e.data && e.data.text() }; }
  e.waitUntil(self.registration.showNotification(msg.title || 'avManage', {
    body: msg.body || '',
    tag: msg.tag,
    icon: '/icon-192.png',
    badge: '/icon-192.png',
    data: { url: msg.url || '/' },
  }));
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = new URL(e.notification.data?.url || '/', self.location.origin).href;
  e.waitUntil((async () => {
    // Remember where it points: iOS may open the app at its start page, so the app looks here
    // when it opens or comes to the front.
    try { const c = await caches.open('avm-pending'); await c.put('/__pending-open', new Response(url)); } catch { /* ignore */ }
    // An open app is told which page to show (iOS won't navigate it from here reliably);
    // otherwise the app is opened at that page.
    const all = (await self.clients.matchAll({ type: 'window', includeUncontrolled: true }))
      .filter(c => new URL(c.url).origin === self.location.origin);
    if (!all.length) return self.clients.openWindow(url);
    for (const c of all) c.postMessage({ type: 'open', url });
    try { await all[0].focus(); } catch { /* not allowed on every platform */ }
  })());
});
