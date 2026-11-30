// FixUB service worker. Deliberately small, with three jobs:
//
//  1. When the network is down, a page visit shows /offline.html instead of the browser's error page.
//  2. Static files under /_next/static/ (hashed names, never change) are served from a cache once seen.
//  3. Nothing else is cached. Pages, /api/* (sign-in, photos, live reports) always go to the network:
//     they differ per person and per minute, and a stale copy of a report is worse than none.
//
// Changing this file makes browsers install the new version by themselves. Bump VERSION only to
// throw away what the old version cached.
const VERSION = "v1";
const OFFLINE_CACHE = `fixub-offline-${VERSION}`;
const STATIC_CACHE = `fixub-static-${VERSION}`;
const OFFLINE_URL = "/offline.html";
const PRECACHE = [OFFLINE_URL];
const MAX_STATIC_ENTRIES = 200;

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(OFFLINE_CACHE);
      for (const url of PRECACHE) {
        // `reload` skips the browser's HTTP cache, so a new version always stores a fresh copy.
        const response = await fetch(url, { cache: "reload" });
        if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
        // On Cloudflare, /offline.html redirects to /offline. A worker may not answer a page visit with
        // a redirected response (the browser shows an error instead), so store a plain copy of it.
        const plain = new Response(await response.blob(), {
          status: response.status,
          statusText: response.statusText,
          headers: response.headers,
        });
        await cache.put(url, plain);
      }
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      for (const key of await caches.keys()) {
        if (key.startsWith("fixub-") && key !== OFFLINE_CACHE && key !== STATIC_CACHE) await caches.delete(key);
      }
      await self.clients.claim();
    })(),
  );
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return; // map tiles and other sites: not ours
  if (url.pathname.startsWith("/api/")) return;

  if (request.mode === "navigate") {
    event.respondWith(pageOrOffline(request));
  } else if (url.pathname.startsWith("/_next/static/")) {
    event.respondWith(staticFile(request));
  }
});

// Network first. Only a failed request (no connection) falls back to the offline page: a server
// error is shown as it is.
async function pageOrOffline(request) {
  try {
    return await fetch(request);
  } catch {
    const cache = await caches.open(OFFLINE_CACHE);
    return (await cache.match(OFFLINE_URL)) || Response.error();
  }
}

async function staticFile(request) {
  const cache = await caches.open(STATIC_CACHE);
  const hit = await cache.match(request);
  if (hit) return hit;
  const response = await fetch(request);
  if (response.ok) {
    await cache.put(request, response.clone());
    // Old deploys leave old files behind: keep the newest MAX_STATIC_ENTRIES.
    const keys = await cache.keys();
    for (const key of keys.slice(0, Math.max(0, keys.length - MAX_STATIC_ENTRIES))) await cache.delete(key);
  }
  return response;
}
