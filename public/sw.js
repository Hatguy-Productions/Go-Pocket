// Go Pocket service worker: keeps the whole app on the device so it starts
// offline. (The large KataGo networks are stored separately by the app.)
//
// The build fills in the file list and version below (tools/precache.mjs).
self.__PRECACHE__ = [];
self.__VERSION__ = "dev";
const APP_CACHE = `go-pocket-app-${self.__VERSION__}`;

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    const c = await caches.open(APP_CACHE);
    // All or nothing: if any file can't be saved, this version doesn't take over,
    // and the previous working version stays in place until the next try.
    await c.addAll(self.__PRECACHE__.length ? self.__PRECACHE__ : ["./"]);
    await self.skipWaiting();
  })());
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) {
      if (key.startsWith("go-pocket-app-") && key !== APP_CACHE) await caches.delete(key);
    }
    await self.clients.claim();
  })());
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  // The big networks are stored by the app itself; don't keep a second copy here.
  if (/\/models\/(human|strong)\.bin\.gz$/.test(url.pathname)) return;

  if (req.mode === "navigate") {
    // Opening the app: use the network when it's there (to get updates quickly),
    // otherwise the saved copy.
    event.respondWith((async () => {
      const c = await caches.open(APP_CACHE);
      try {
        const fresh = await fetch(req);
        if (fresh.ok) c.put("./", fresh.clone());
        return fresh;
      } catch {
        return (await c.match("./")) || (await c.match(req)) || Response.error();
      }
    })());
    return;
  }

  // App files: the saved copy first (works offline, and it's faster).
  event.respondWith((async () => {
    const c = await caches.open(APP_CACHE);
    const cached = await c.match(req, { ignoreSearch: true });
    if (cached) return cached;
    try {
      const res = await fetch(req);
      if (res.ok && res.type === "basic") c.put(req, res.clone());
      return res;
    } catch {
      return Response.error();
    }
  })());
});
