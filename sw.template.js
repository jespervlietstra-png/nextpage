// Service worker: keeps the app itself available offline, so local books can be
// played without a connection. The version and file list below are filled in at build time.
const CACHE = 'audiobooks-__VERSION__'
const FILES = __FILES__

self.addEventListener('install', event => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then(cache => cache.addAll(FILES))
      .then(() => self.skipWaiting()),
  )
})

self.addEventListener('activate', event => {
  event.waitUntil(
    caches
      .keys()
      .then(keys => Promise.all(keys.filter(k => k.startsWith('audiobooks-') && k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim()),
  )
})

self.addEventListener('fetch', event => {
  const url = new URL(event.request.url)
  // Only the app's own files; sync requests go straight to the network.
  if (event.request.method !== 'GET' || url.origin !== self.location.origin) return
  event.respondWith(
    // ignoreVary: the page asks for its script with different headers than the precache did.
    // Only this version's cache, so a leftover older cache can never serve stale files.
    caches
      .open(CACHE)
      .then(cache => cache.match(event.request, { ignoreSearch: true, ignoreVary: true }))
      .then(hit => hit || fetch(event.request)),
  )
})
