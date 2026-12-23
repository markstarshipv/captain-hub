// Queen Bee service worker: Web Push notifications for the hub page.
// Served at /queenbee/sw.js, so its scope is /queenbee/.
self.addEventListener('push', (event) => {
  let data = {};
  if (event.data) {
    try { data = event.data.json(); }
    catch (e) { data = { body: event.data.text() }; }
  }
  const title = data.title || 'Queen Bee';
  const options = {
    body: data.body || '',
    tag: data.tag || 'queen-bee',
    data: { url: '/queenbee' },
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = (event.notification.data && event.notification.data.url) || '/queenbee';
  event.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
      for (const client of list) {
        if (client.url.includes('/queenbee') && 'focus' in client) return client.focus();
      }
      return clients.openWindow(url);
    })
  );
});
