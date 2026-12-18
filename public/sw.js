// FixUB service worker.
//
// Online, FixUB behaves exactly as without it: every page and every API answer comes from the
// network. The worker only keeps copies, and uses them when the network can't be reached:
//
//  1. Pages: the last copy of each page visited. Pages carry no personal data (everything personal
//     comes from the API in the browser), so one copy serves anyone. Never seen: /offline.html.
//  2. Static files under /_next/static/ (hashed names, never change): from the cache once seen.
//  3. API answers needed to read FixUB offline, network first:
//       public   the public report list, categories, organizations, statistics
//       private  who is signed in, their own reports, a report page, notifications, photos
//     A copy served from the cache carries `x-fixub-saved-at` (ms), so the app can say so.
//     Private copies are deleted when nobody is signed in any more, when a different person
//     signs in, and by the app on sign-out (src/lib/pwa.tsx), so a shared phone keeps no one's data.
//  4. Never stored: writes, sign-in (/api/auth), the consoles' lists (/api/v1/admin, /staff),
//     other sites (map tiles).
//
// Push messages (src/server/push.ts): shown as a notification; a tap opens its page in FixUB,
// in a window that is already open if there is one. Open windows are told, so the bell updates.
//
// Updates: a new version of this file installs in the background and waits. The app shows
// "new version, reload"; pressing it sends SKIP_WAITING. The very first install takes over at once.
// Bump VERSION only to throw away everything the old version stored.
const VERSION = "v2";
const CACHES = {
  offline: `fixub-offline-${VERSION}`,
  static: `fixub-static-${VERSION}`,
  pages: `fixub-pages-${VERSION}`,
  public: `fixub-data-${VERSION}`,
  private: `fixub-private-${VERSION}`,
  photos: `fixub-photos-${VERSION}`,
};
const PRIVATE_CACHES = [CACHES.private, CACHES.photos];
const OFFLINE_URL = "/offline.html";
const LIMITS = { [CACHES.static]: 200, [CACHES.pages]: 60, [CACHES.public]: 30, [CACHES.private]: 80, [CACHES.photos]: 150 };
const SAVED_AT = "x-fixub-saved-at";

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHES.offline);
      // `reload` skips the browser's HTTP cache, so a new version always stores a fresh copy.
      const response = await fetch(new Request(OFFLINE_URL, { cache: "reload" }));
      if (!response.ok) throw new Error(`${OFFLINE_URL} answered ${response.status}`);
      // The host may redirect /offline.html to /offline. A browser refuses a redirected response
      // as the answer to a page visit, so store the page itself, not the redirect.
      await cache.put(OFFLINE_URL, await plain(response));
      // Nothing to interrupt on a first install; an update waits until the app asks (see above).
      if (!self.registration.active) await self.skipWaiting();
    })(),
  );
});

self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "SKIP_WAITING") self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const current = Object.values(CACHES);
      for (const key of await caches.keys()) {
        if (key.startsWith("fixub-") && !current.includes(key)) await caches.delete(key);
      }
      await self.clients.claim();
      // The pages already open loaded before this worker was in charge, so nothing saved them:
      // save them now, or the very first page a person opens wouldn't work offline.
      for (const client of await self.clients.matchAll({ type: "window" })) {
        const url = new URL(client.url);
        if (url.origin !== self.location.origin) continue;
        try {
          const key = new Request(new URL(url.pathname, url.origin).href);
          const response = await fetch(key, { credentials: "same-origin" });
          if (response.ok && !response.redirected && (response.headers.get("content-type") || "").includes("text/html")) {
            await remember(CACHES.pages, key, response);
          }
        } catch {
          // Offline right now: it will be saved on the next visit.
        }
      }
    })(),
  );
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  if (request.mode === "navigate") {
    event.respondWith(page(request, url));
  } else if (url.pathname.startsWith("/_next/static/")) {
    event.respondWith(staticFile(request));
  } else if (url.pathname.startsWith("/api/v1/")) {
    const cache = apiCache(url);
    if (cache) event.respondWith(api(request, url, cache));
  }
});

self.addEventListener("push", (event) => {
  let message = {};
  try {
    message = event.data ? event.data.json() : {};
  } catch {
    // Not JSON: show what FixUB can say without it.
  }
  event.waitUntil(
    (async () => {
      await self.registration.showNotification(message.title || "FixUB", {
        body: message.body || "",
        icon: "/icon-192.png",
        badge: "/badge-96.png",
        // One notification per report on the phone: a newer one replaces it, and still buzzes.
        tag: message.tag || "fixub",
        renotify: true,
        data: { url: typeof message.url === "string" && message.url.startsWith("/") ? message.url : "/" },
      });
      for (const client of await self.clients.matchAll({ type: "window" })) client.postMessage({ type: "PUSH" });
    })(),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = new URL((event.notification.data && event.notification.data.url) || "/", self.location.origin).href;
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      const open = windows.find((c) => new URL(c.url).origin === self.location.origin);
      if (open) {
        await open.focus();
        if (open.url !== url) await open.navigate(url).catch(() => self.clients.openWindow(url));
        return;
      }
      await self.clients.openWindow(url);
    })(),
  );
});

/** Which cache keeps this API answer, or null for "never". */
function apiCache(url) {
  const path = url.pathname;
  const q = url.searchParams;
  if (path === "/api/v1/categories" || path === "/api/v1/organizations" || path === "/api/v1/statistics") return CACHES.public;
  if (path === "/api/v1/reports") {
    if (q.get("mine") === "1") return CACHES.private;
    // The public list; filtered variants (a map box, a reference) aren't worth keeping.
    return [...q.keys()].length === 0 ? CACHES.public : null;
  }
  if (path === "/api/v1/me" || path === "/api/v1/me/signals" || path === "/api/v1/notifications" || /^\/api\/v1\/reports\/[^/]+$/.test(path)) return CACHES.private;
  if (/^\/api\/v1\/photos\/[^/]+$/.test(path)) return CACHES.photos;
  return null;
}

/** A copy of a response that isn't marked as redirected, optionally with extra headers. */
async function plain(response, extraHeaders) {
  const headers = new Headers(response.headers);
  for (const [k, v] of Object.entries(extraHeaders || {})) headers.set(k, v);
  return new Response(await response.blob(), { status: response.status, statusText: response.statusText, headers });
}

async function remember(cacheName, key, response) {
  const cache = await caches.open(cacheName);
  await cache.put(key, await plain(response, { [SAVED_AT]: String(Date.now()) }));
  const max = LIMITS[cacheName];
  if (max) {
    const keys = await cache.keys();
    for (const old of keys.slice(0, Math.max(0, keys.length - max))) await cache.delete(old);
  }
}

async function forgetPrivate() {
  for (const name of PRIVATE_CACHES) await caches.delete(name);
}

/** Network first. Only a failed request (no connection) falls back; a server error is shown as it is. */
async function page(request, url) {
  // One copy per page: "/?view=list" is the same page as "/", drawn from its address in the browser.
  const key = new Request(new URL(url.pathname, url.origin).href);
  try {
    const response = await fetch(request);
    if (response.ok && !response.redirected && (response.headers.get("content-type") || "").includes("text/html")) {
      await remember(CACHES.pages, key, response.clone());
    }
    return response;
  } catch {
    const saved = await caches.match(key, { cacheName: CACHES.pages });
    if (saved) return saved;
    return (await caches.match(OFFLINE_URL, { cacheName: CACHES.offline })) || Response.error();
  }
}

async function staticFile(request) {
  const cache = await caches.open(CACHES.static);
  const hit = await cache.match(request);
  if (hit) return hit;
  const response = await fetch(request);
  if (response.ok) await remember(CACHES.static, request, response.clone());
  return response;
}

async function api(request, url, cacheName) {
  let response;
  try {
    response = await fetch(request);
  } catch {
    const saved = await caches.match(request, { cacheName });
    if (saved) return saved;
    throw new TypeError("offline, and nothing saved");
  }
  if (!response.ok) return response;

  if (url.pathname === "/api/v1/me") {
    // Who is signed in decides what the private caches may hold.
    const me = await response.clone().json().catch(() => null);
    const userId = me && me.data && me.data.user ? me.data.user.id : null;
    const previous = await caches.match(request, { cacheName: CACHES.private });
    const previousId = previous ? await previous.json().then((b) => (b && b.data && b.data.user ? b.data.user.id : null), () => null) : null;
    if (!userId || userId !== previousId) await forgetPrivate();
    // Kept even for a visitor ("nobody signed in"): without it the app can't start offline.
  }
  await remember(cacheName, request, response.clone());
  return response;
}
