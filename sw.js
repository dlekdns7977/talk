/* sw.js — 폰 알림만 받음 (화면 저장은 안 함 · 알림용 캐릭터 프사 사본만 이 기기 캐시에서 꺼내 씀)
   GitHub Actions 가 보낸 알림은 이 기기만 풀 수 있게 암호화돼 있고, 브라우저가 풀어서 여기로 넘겨 줌 */
self.addEventListener('install', function () { self.skipWaiting(); });
self.addEventListener('activate', function (e) { e.waitUntil(self.clients.claim()); });

// 앱이 이 기기에 만들어 둔 캐릭터 프사 (없으면 기본 아이콘)
function avatarIcon() {
    return caches.open('talk-notify').then(function (c) { return c.match('notify-avatar'); })
        .then(function (r) { return r ? r.text() : ''; }).catch(function () { return ''; });
}

self.addEventListener('push', function (e) {
    var d = {};
    try { d = e.data ? e.data.json() : {}; } catch (_) { d = { body: e.data && e.data.text() }; }
    e.waitUntil(Promise.all([
        avatarIcon().then(function (icon) { return self.registration.showNotification(d.title || 'talk', {
            body: d.body || '새 메시지가 왔어요',
            icon: icon || 'icon-192.png',
            badge: 'badge.png',
            tag: d.tag || 'talk',
            renotify: true,
            requireInteraction: d.tag === 'talk-call',          // 전화는 누를 때까지 남아 있게
            vibrate: d.tag === 'talk-call' ? [400, 200, 400, 200, 400, 200, 400] : [120],
            data: { url: './' }
        }); }),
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
