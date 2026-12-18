const CACHE_PREFIX = "agent-console-shell-";
const BUILD_VERSION = "__AC_SW_VERSION__";
const CACHE_VERSION = BUILD_VERSION.startsWith("__") ? "dev" : BUILD_VERSION;
const CACHE_NAME = `${CACHE_PREFIX}${CACHE_VERSION}`;
const SHELL_ASSETS = [
  "/",
  "/index.html",
  "/styles.css",
  "/app.js",
  "/ui-logic.js",
  "/credential-store.js",
  "/manifest.webmanifest",
  "/icons/icon-192.png",
  "/icons/icon-512.png",
];

function assetUrl(pathname) {
  return new URL(pathname, self.location.origin).href;
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    precacheShell().then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME)
            .map((key) => caches.delete(key)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "SKIP_WAITING") {
    void self.skipWaiting();
  }
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  let url;
  try {
    url = new URL(req.url);
  } catch {
    return;
  }
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/ws") || url.pathname === "/healthz") {
    return;
  }
  if (req.mode === "navigate") {
    event.respondWith(networkFirstNavigate(req));
    return;
  }
  event.respondWith(networkFirst(req));
});

async function precacheShell() {
  const cache = await caches.open(CACHE_NAME);
  await Promise.all(
    SHELL_ASSETS.map(async (asset) => {
      const url = assetUrl(asset);
      const res = await fetch(url, { cache: "no-store" });
      if (!res || !res.ok) throw new Error(`precache failed: ${asset}`);
      await cache.put(url, res);
    }),
  );
}

async function networkFirstNavigate(req) {
  try {
    const res = await fetch(req, { cache: "no-store" });
    if (res && res.ok) {
      const cache = await caches.open(CACHE_NAME);
      await cache.put(assetUrl("/index.html"), res.clone());
    }
    return res;
  } catch {
    const cached =
      (await caches.match(assetUrl("/index.html"))) ||
      (await caches.match(assetUrl("/")));
    return (
      cached ||
      new Response("离线，且没有可用缓存", {
        status: 503,
        headers: { "content-type": "text/plain; charset=utf-8" },
      })
    );
  }
}

async function networkFirst(req) {
  try {
    const res = await fetch(req, { cache: "no-store" });
    if (res && res.ok) {
      const cache = await caches.open(CACHE_NAME);
      await cache.put(req, res.clone());
    }
    return res;
  } catch (err) {
    const cached = await caches.match(req);
    if (cached) return cached;
    throw err;
  }
}
