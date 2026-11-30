// Go Pocket service worker: keeps the app itself on the device so it opens
// offline. (The large KataGo networks are stored separately by the app.)
const APP_CACHE = "go-pocket-app-v2";

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(APP_CACHE).then((c) =>
      c.addAll(["./", "manifest.webmanifest", "icons/icon-192.png", "models/katago-small.bin.gz"]).catch(() => undefined)),
  );
  self.skipWaiting();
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
  // Only this app's own files. Network downloads are handled by the app.
  if (url.origin !== self.location.origin) return;
  // The big networks are stored by the app itself; don't keep a second copy here.
  if (/\/models\/(human|strong)\.bin\.gz$/.test(url.pathname)) return;

  if (req.mode === "navigate") {
    // Page loads: try the network for updates, fall back to the saved copy offline.
    event.respondWith((async () => {
      try {
        const fresh = await fetch(req);
        const c = await caches.open(APP_CACHE);
        c.put("./", fresh.clone());
        return fresh;
      } catch {
        return (await caches.match("./")) || (await caches.match(req)) || Response.error();
      }
    })());
    return;
  }

  // Everything else (scripts, styles, engine, WebAssembly): use the saved copy,
  // refresh it in the background when online.
  event.respondWith((async () => {
    const c = await caches.open(APP_CACHE);
    const cached = await c.match(req);
    const network = fetch(req).then((res) => {
      if (res.ok && res.type === "basic") c.put(req, res.clone());
      return res;
    }).catch(() => null);
    if (cached) { event.waitUntil(network); return cached; }
    return (await network) || Response.error();
  })());
});
