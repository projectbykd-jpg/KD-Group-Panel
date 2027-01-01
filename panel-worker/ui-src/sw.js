/* Service worker KD-Agent: HANYA untuk notifikasi di luar browser. Sengaja tanpa 'fetch'/cache supaya tidak pernah menahan versi panel lama. */
self.addEventListener('install', function () { self.skipWaiting(); });
self.addEventListener('activate', function (e) { e.waitUntil(self.clients.claim()); });
function windows() { return self.clients.matchAll({ type: 'window', includeUncontrolled: true }); }
self.addEventListener('push', function (e) {
  var d = {}; try { d = e.data.json(); } catch (x) {}
  e.waitUntil(windows().then(function (list) {
    // Panel sedang dipakai: kartu di dalam panel sudah cukup.
    if (!d.force && list.some(function (c) { return c.focused; })) return;
    var tag = d.tag || 'kd';
    return self.registration.getNotifications({ tag: tag }).then(function (old) {
      var n = (old[0] && old[0].data && old[0].data.n || 0) + 1;
      return self.registration.showNotification((d.title || 'KD-Agent') + (n > 1 && !d.force ? ' (' + n + ' pesan)' : ''), {
        body: d.body || 'Ada pesan baru.', icon: '/app-192.png', badge: '/badge-96.png', tag: tag, renotify: true, lang: 'id', data: { open: d.open || '', n: n }
      });
    });
  }));
});
self.addEventListener('notificationclick', function (e) {
  var open = (e.notification.data || {}).open || ''; e.notification.close();
  e.waitUntil(windows().then(function (list) {
    var c = list.filter(function (x) { return x.visibilityState === 'visible'; })[0] || list[0];
    if (!c) return self.clients.openWindow('/' + (open ? '?kdopen=' + encodeURIComponent(open) : ''));
    c.postMessage({ kdOpen: open }); return c.focus();
  }));
});
