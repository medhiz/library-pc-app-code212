/* Service worker: shows phone notifications ("Your PC is ready") even when the page is closed. */
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('push', (event) => {
  let d = {};
  try { d = event.data ? event.data.json() : {}; } catch { d = { body: event.data && event.data.text() }; }
  event.waitUntil(self.registration.showNotification(d.title || 'Library Computers', {
    body: d.body || '',
    tag: d.tag || 'library',
    renotify: true,
    requireInteraction: d.tag === 'pc-ready',
    vibrate: [300, 120, 300, 120, 300],
    icon: '/assets/icon.svg',
    badge: '/assets/icon.svg',
    data: { url: d.url || '/r' },
  }));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = (event.notification.data && event.notification.data.url) || '/r';
  event.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
    for (const c of list) {
      if (new URL(c.url).pathname === url && 'focus' in c) return c.focus();
    }
    return self.clients.openWindow(url);
  }));
});
