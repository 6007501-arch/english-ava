const CACHE_NAME = 'ai-lang-v19';
const SHELL = [
  './english_ava.html',
  './index.html',
  './manifest.json',
  './icon-192.png',
  './icon-512.png',
  './ava_avatar.jpg'
];

self.addEventListener('install', function (event) {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then(function (cache) {
        return cache.addAll(SHELL.map(function (u) { return new Request(u, { cache: 'reload' }); }));
      })
      .then(function () { return self.skipWaiting(); })
  );
});

self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(keys.filter(function (key) {
        return key !== CACHE_NAME;
      }).map(function (key) {
        return caches.delete(key);
      }));
    }).then(function () {
      return self.clients.claim();
    })
  );
});

self.addEventListener('fetch', function (event) {
  var request = event.request;
  if (request.method !== 'GET') {
    return;
  }
  var url = new URL(request.url);
  if (url.origin !== self.location.origin) {
    return;
  }
  // API и страницу входа не кэшируем и не перехватываем
  if (url.pathname.indexOf('/api/') === 0 || /\/(login|register|admin)\.html$/.test(url.pathname)) {
    return;
  }
  // HTML-навигация: сначала сеть, при ошибке сети — кэш
  var isHtml = request.mode === 'navigate' ||
    (request.headers.get('accept') || '').indexOf('text/html') !== -1;
  if (isHtml) {
    event.respondWith(
      fetch(request).then(function (res) {
        if (res && res.ok) {
          var copy = res.clone();
          caches.open(CACHE_NAME).then(function (c) { c.put(request, copy); });
        }
        return res;
      }).catch(function () {
        return caches.match(request).then(function (cached) {
          return cached || caches.match('./english_ava.html');
        });
      })
    );
    return;
  }
  event.respondWith(
    caches.match(request).then(function (cached) {
      return cached || fetch(request);
    })
  );
});
