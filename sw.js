// v3: старый кэш (где могли лежать ответы api.github.com) полностью удаляется на activate
const CACHE_NAME = 'water-balance-v3';
const CACHE = CACHE_NAME;
const ASSETS = [
    './',
    './index.html',
    './manifest.json',
    './sound.mp3',
    './icon-192.png',
    './icon-512.png',
    // Локальный Firebase SDK: приложение стартует офлайн, без CDN
    './vendor/firebase-app.js',
    './vendor/firebase-auth.js',
    './vendor/firebase-firestore.js',
    './vendor/google.svg'
];

// Эти адреса не перехватываем, иначе ломается вход через Google / Firebase Auth
// и «залипают» старые данные релизов GitHub (проверка обновлений должна идти строго в сеть)
function isBypassed(request) {
    const url = new URL(request.url);
    if (url.pathname.indexOf('/__/auth/') === 0 || url.pathname.indexOf('/__/firebase/') === 0) return true;
    const host = url.hostname;
    // api.github.com, github.com, objects.githubusercontent.com — никогда не кэшируем и не перехватываем
    if (host.indexOf('github') !== -1) return true;
    return host === 'accounts.google.com' || host === 'googleapis.com' || /\.googleapis\.com$/.test(host);
}

// Погода (Open-Meteo) не кэшируется никогда: иначе температура «залипает» на старом значении
function isWeatherRequest(request) {
    const host = new URL(request.url).hostname;
    return /(^|\.)open-meteo\.com$/.test(host);
}

self.addEventListener('install', (e) => {
    self.skipWaiting();
    // Кэшируем по одному файлу: отсутствие любого ассета не срывает весь precache
    e.waitUntil(caches.open(CACHE).then(c =>
        Promise.all(ASSETS.map(url => c.add(url).catch(() => { })))
    ));
});

self.addEventListener('activate', (e) => {
    e.waitUntil(
        caches.keys().then(keys => Promise.all(
            keys.filter(k => k !== CACHE).map(k => caches.delete(k))
        )).then(() => caches.open(CACHE)).then(c => c.keys ? c.keys().then(reqs => Promise.all(
            // Вычищаем ранее закэшированную погоду — источник «залипшей» температуры
            reqs.filter(r => isWeatherRequest(r)).map(r => c.delete(r).catch(() => { }))
        )) : null).then(() => self.clients.claim())
    );
});

self.addEventListener('fetch', (e) => {
    const req = e.request;

    // Ранний выход: не-GET и запросы авторизации не трогаем вообще
    if (req.method !== 'GET') return;
    if (isBypassed(req)) return;

    // Ранний выход без respondWith: погода всегда идёт напрямую в сеть (никакого кэша)
    if (isWeatherRequest(req)) return;

    // Навигация — network-first, офлайн-фолбэк на /index.html
    if (req.mode === 'navigate') {
        e.respondWith(
            fetch(req).then(resp => {
                if (resp && resp.ok) {
                    const copy = resp.clone();
                    caches.open(CACHE).then(c => c.put('/index.html', copy)).catch(() => { });
                }
                return resp;
            }).catch(() => caches.match('/index.html').then(r => r || caches.match('./index.html')))
        );
        return;
    }

    // Остальные GET — отдаём из кэша, успешные ответы кэшируем
    e.respondWith(
        caches.match(req).then(cached => {
            if (cached) return cached;
            return fetch(req).then(resp => {
                if (resp && resp.ok) {
                    const copy = resp.clone();
                    caches.open(CACHE).then(c => c.put(req, copy)).catch(() => { });
                }
                return resp;
            }).catch(() => cached);
        })
    );
});

// Клик по уведомлению — фокус приложения или быстрый «+300 мл»
self.addEventListener('notificationclick', (e) => {
    e.notification.close();
    const action = e.action;
    e.waitUntil((async () => {
        const list = await clients.matchAll({ type: 'window', includeUncontrolled: true });
        if (action === 'add-300') {
            for (const c of list) {
                if ('focus' in c) {
                    c.postMessage({ type: 'add-water', action: 'add-300', amount: 300 });
                    return c.focus();
                }
            }
            if (clients.openWindow) return clients.openWindow('/?add=300');
            return;
        }
        for (const c of list) if ('focus' in c) return c.focus();
        if (clients.openWindow) return clients.openWindow('/');
    })());
});

// ===== Периодическая синхронизация (экспериментально) =====
self.addEventListener('periodicsync', (e) => {
    if (e.tag === 'water-reminder') {
        e.waitUntil(self.registration.showNotification('Водный баланс', {
            body: '💧 Пора выпить стакан воды!',
            icon: 'icon-192.png',
            tag: 'water-reminder'
        }));
    }
});