// Akashic_Recorder 서비스 워커: 앱 파일을 기기에 저장해 오프라인에서도 열리게 한다.
// 배포할 때마다 VERSION을 올린다. 올려야 기기들이 새 파일을 받는다.
// 새 JS·CSS·글꼴·아이콘 파일을 만들면 SHELL에도 넣는다.
const VERSION = 'v3'
const CACHE = `akashic-${VERSION}`
const SHELL = [
  './',
  './index.html',
  './app.js',
  './drive.js',
  './vendor.js',
  './manifest.webmanifest',
  './fonts/PretendardVariable.woff2',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
  './icons/apple-touch-icon.png',
  './icons/favicon-32.png'
]

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()))
})

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k.startsWith('akashic-') && k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  )
})

self.addEventListener('fetch', e => {
  const req = e.request
  if (req.method !== 'GET') return
  const url = new URL(req.url)
  if (url.origin !== location.origin) return
  // 화면(HTML)은 새 버전을 먼저 시도하고, 인터넷이 없으면 저장본을 연다
  if (req.mode === 'navigate') {
    e.respondWith(
      fetch(req)
        .then(res => { const copy = res.clone(); caches.open(CACHE).then(c => c.put('./index.html', copy)); return res })
        .catch(() => caches.match('./index.html'))
    )
    return
  }
  // 나머지 앱 파일은 저장본을 바로 쓰고, 없을 때만 받아 온다
  e.respondWith(caches.match(req).then(hit => hit || fetch(req)))
})
