'use strict';
/* 앱 파일을 기기에 저장해 두는 서비스 워커(웹 설치용). 지도 타일 등 다른 서버 요청은 건드리지 않는다.
 * 파일을 고쳐 올릴 때는 아래 CACHE 이름의 버전을 올린다(옛 저장분이 지워진다). */
const CACHE = 'myfootprint-v1.24-2';
const SHELL = ['./', 'index.html', 'device-gate.js', 'ios-ui.js', 'app.js', 'core.js', 'geo-data.js', 'mp4-muxer.js', 'geo.js', 'flags.woff2', 'license.js', 'autobackup.js', 'sample-data.js', 'sample-routes.js', 'icon.svg', 'logo.svg', 'manifest.webmanifest', 'privacy.html'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const r = e.request, u = new URL(r.url);
  if (r.method !== 'GET' || u.origin !== location.origin) return;
  const isImg = /\.(png|svg|webp|jpg)$/i.test(u.pathname);
  if (isImg) { // 그림은 저장분 먼저(자주 안 바뀜)
    e.respondWith(caches.match(r).then(hit => hit || fetch(r).then(res => { if (res.ok) { const cp = res.clone(); caches.open(CACHE).then(c => c.put(r, cp)); } return res; })));
    return;
  }
  // 화면·코드는 인터넷이 되면 최신본, 안 되면 저장분
  e.respondWith(fetch(r, { cache: 'no-cache' }).then(res => { if (res.ok) { const cp = res.clone(); caches.open(CACHE).then(c => c.put(r, cp)); } return res; }).catch(() => caches.match(r).then(hit => hit || caches.match('index.html'))));
});
