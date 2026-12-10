/* sw.js — 폰 알림만 받음 (화면 저장·캐시 없음)
   GitHub Actions 가 보낸 알림은 이 기기만 풀 수 있게 암호화돼 있고, 브라우저가 풀어서 여기로 넘겨 줌 */
self.addEventListener('install', function () { self.skipWaiting(); });
self.addEventListener('activate', function (e) { e.waitUntil(self.clients.claim()); });

self.addEventListener('push', function (e) {
    var d = {};
    try { d = e.data ? e.data.json() : {}; } catch (_) { d = { body: e.data && e.data.text() }; }
    e.waitUntil(Promise.all([
        self.registration.showNotification(d.title || 'talk', {
            body: d.body || '새 메시지가 왔어요',
            icon: 'icon-192.png',
            badge: 'icon-192.png',
            tag: d.tag || 'talk',
            renotify: true,
            requireInteraction: d.tag === 'talk-call',          // 전화는 누를 때까지 남아 있게
            vibrate: d.tag === 'talk-call' ? [400, 200, 400, 200, 400, 200, 400] : [120],
            data: { url: './' }
        }),
        self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (list) {
            list.forEach(function (c) { c.postMessage({ type: 'new' }); });      // 열려 있는 화면은 새로 읽기
        })
    ]));
});

self.addEventListener('notificationclick', function (e) {
    e.notification.close();
    e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (list) {
        for (var i = 0; i < list.length; i++) if ('focus' in list[i]) return list[i].focus();
        return self.clients.openWindow('./');
    }));
});
