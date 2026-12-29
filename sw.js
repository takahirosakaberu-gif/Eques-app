/* Eques service worker: keeps the app usable with no signal.
   tools/bump_version.py changes VERSION and PREV. The new version takes over the next
   time the app is opened; the previous one (index-prev.html, app-vPREV.js, style-vPREV.css)
   is saved too, so that a device can go back to it from the settings screen, even offline. */
const VERSION = 15;
const PREV = 14;
const CACHE = "eques-v" + VERSION;
const ASSETS = [
  "./",
  "./index.html",
  "./app-v" + VERSION + ".js",
  "./style-v" + VERSION + ".css",
  "./vendor/chess-0.10.3.js",
  "./manifest.webmanifest",
  "./icons/apple-touch-icon.png",
  "./icons/icon-192.png",
  "./icons/icon-512.png",
  "./icons/favicon-32.png",
].concat(PREV ? ["./index-prev.html", "./app-v" + PREV + ".js", "./style-v" + PREV + ".css"] : []);

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(ASSETS.map((u) => new Request(u, { cache: "reload" })))).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith("eques-") && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;            // GitHub API etc. go straight to the network

  if (req.mode === "navigate") {
    // the page itself: try the network first (to pick up new versions), fall back to the saved copy
    const page = url.pathname.endsWith("/index-prev.html") ? "./index-prev.html" : "./index.html";
    e.respondWith((async () => {
      const cache = await caches.open(CACHE);
      try {
        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), 4000);
        const res = await fetch(req, { signal: ctl.signal, cache: "no-store" });
        clearTimeout(timer);
        if (res.ok) cache.put(page, res.clone());
        return res;
      } catch (err) {
        return (await cache.match(page)) || (await cache.match("./index.html")) || (await cache.match("./")) || Response.error();
      }
    })());
    return;
  }

  // versioned files never change: saved copy first
  e.respondWith((async () => {
    const hit = await caches.match(req, { ignoreSearch: true });
    if (hit) return hit;
    const res = await fetch(req);
    if (res.ok && url.pathname.match(/\.(js|css|png|webmanifest)$/)) { const cache = await caches.open(CACHE); cache.put(req, res.clone()); }
    return res;
  })());
});
