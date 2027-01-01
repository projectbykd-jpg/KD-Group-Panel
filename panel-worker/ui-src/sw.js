/* Service worker KD-Agent: HANYA untuk notifikasi di luar browser. Sengaja tanpa 'fetch'/cache supaya tidak pernah menahan versi panel lama. */
self.addEventListener('install', function () { self.skipWaiting(); });
self.addEventListener('activate', function (e) { e.waitUntil(self.clients.claim()); });
function windows() { return self.clients.matchAll({ type: 'window', includeUncontrolled: true }); }
/* Suara notifikasi OS tidak bisa diganti oleh web. Karena itu panel yang masih terbuka diminta memutar suara pilihan user; bila bisa,
   notifikasinya dibuat senyap. Tidak ada panel / tidak sanggup -> bunyi bawaan Windows/HP. */
function ask(list, kind) {
  return new Promise(function (ok) {
    if (!list.length) return ok(false); setTimeout(function () { ok(false); }, 800);
    list.forEach(function (c) { var ch = new MessageChannel(); ch.port1.onmessage = function (e) { if (e.data) ok(true); }; c.postMessage({ kdSound: kind }, [ch.port2]); });
  });
}
function muted() {
  return new Promise(function (ok) {
    setTimeout(function () { ok(false); }, 500);
    var r = indexedDB.open('kd-sound', 1); r.onupgradeneeded = function () { r.result.createObjectStore('f'); }; r.onerror = function () { ok(false); };
    r.onsuccess = function () { var d = r.result, q = d.transaction('f').objectStore('f').get('mute'); q.onsuccess = function () { ok(!!q.result); d.close(); }; q.onerror = function () { ok(false); d.close(); }; };
  });
}
self.addEventListener('push', function (e) {
  var d = {}; try { d = e.data.json(); } catch (x) {}
  e.waitUntil(windows().then(function (list) {
    // Panel sedang dipakai: kartu di dalam panel sudah cukup.
    if (!d.force && list.some(function (c) { return c.focused; })) return;
    var tag = d.tag || 'kd';
    return Promise.all([self.registration.getNotifications({ tag: tag }), ask(list, tag.indexOf('bc') === 0 ? 'bc' : 'chat').then(function (y) { return y || muted(); })]).then(function (r) {
      var old = r[0];
      var n = (old[0] && old[0].data && old[0].data.n || 0) + 1;
      return self.registration.showNotification((d.title || 'KD-Agent') + (n > 1 && !d.force ? ' (' + n + ' pesan)' : ''), {
        body: d.body || 'Ada pesan baru.', icon: /^\/chat\/av\?v=[0-9a-f]{32}$/.test(d.icon || '') ? d.icon : '/app-192.png', badge: '/badge-96.png', tag: tag, renotify: true, silent: r[1], lang: 'id', data: { open: d.open || '', n: n }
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
