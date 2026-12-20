import "server-only";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { siteUrl } from "./site-url";

// The shared cache: answers that are the same for every visitor (the public report list, the
// categories, the organizations, the statistics) are kept for 30 s in the Cloudflare data center
// that served them, so a busy map costs one database read per half minute, not one per visitor.
//
// Cloudflare does not cache what a Worker answers by itself, whatever Cache-Control says: the
// Worker has to store it. `api(fn, { shared: request })` (src/server/api.ts) does, through here.
//
//   read:   readShared(request)            → the stored answer, or null
//   store:  storeShared(request, response) → the same answer, stored on the way out
//   write:  w.afterCommit(() => purgeShared("reports"))   in the action that changed the data
//
// Rules:
// - Only for answers that never read the session. One person's list must not go through here.
// - An action that changes what a shared answer shows purges its topic, so the person who made
//   the change sees it at once. Other data centers show it within 30 s.
// - Where there is no `caches.default` (`npm run dev`, the tests, `next start`) all of this does
//   nothing and every request reaches the database, as before.

/** How long a shared answer is kept. The Cache API takes the time from this header. */
export const SHARED_CACHE = "public, s-maxage=30";
/** `HIT` or `MISS` on a shared answer, to check the cache from outside (curl -I). */
export const SHARED_CACHE_HEADER = "X-Fixub-Cache";

/** What an action changed → the stored answers that show it. Filtered lists just expire. */
const TOPICS = {
  reports: ["/api/v1/reports", "/api/v1/statistics", "/api/v1/statistics?days=7", "/api/v1/statistics?days=30", "/api/v1/statistics?days=90"],
  categories: ["/api/v1/categories"],
  organizations: ["/api/v1/organizations"],
} as const;
export type SharedTopic = keyof typeof TOPICS;

/** The part of Cloudflare's `caches.default` this file uses. */
interface EdgeCache {
  match(key: Request): Promise<Response | undefined>;
  put(key: Request, response: Response): Promise<void>;
  delete(key: Request): Promise<boolean>;
}

function edgeCache(): EdgeCache | null {
  return (globalThis as { caches?: { default?: EdgeCache } }).caches?.default ?? null;
}

/**
 * One key per path and query, whatever the order of the parameters and whichever host the
 * request came in on, so that an action can name the entry it must purge.
 */
function keyOf(pathAndQuery: string): Request {
  const url = new URL(pathAndQuery, siteUrl());
  url.searchParams.sort();
  url.hash = "";
  return new Request(url.href);
}
const keyOfRequest = (request: Request) => {
  const url = new URL(request.url);
  return keyOf(url.pathname + url.search);
};

/** Keeps `work` running after the response has been sent. Outside a request it just runs. */
async function inBackground(work: Promise<unknown>): Promise<void> {
  const quiet = work.catch((err: unknown) => console.error("[server] shared cache:", err));
  try {
    const { ctx } = await getCloudflareContext({ async: true });
    if (ctx?.waitUntil) return ctx.waitUntil(quiet);
  } catch {
    // No Cloudflare context (a script): wait for it here.
  }
  await quiet;
}

/** The stored answer to this request, marked `HIT`, or null. A failing cache is a miss. */
export async function readShared(request: Request): Promise<Response | null> {
  const cache = edgeCache();
  if (!cache || request.method !== "GET") return null;
  try {
    const hit = await cache.match(keyOfRequest(request));
    if (!hit) return null;
    const response = new Response(hit.body, hit);
    response.headers.set(SHARED_CACHE_HEADER, "HIT");
    return response;
  } catch (err) {
    console.error("[server] shared cache:", err);
    return null;
  }
}

/** Stores a successful answer for the next visitors and returns it, marked `MISS`. */
export async function storeShared(request: Request, response: Response): Promise<Response> {
  const cache = edgeCache();
  if (!cache || request.method !== "GET" || response.status !== 200) return response;
  response.headers.set(SHARED_CACHE_HEADER, "MISS");
  await inBackground(cache.put(keyOfRequest(request), response.clone()));
  return response;
}

/**
 * Forgets the stored answers about these topics. Call it once the change is saved:
 *
 *   await atomically(db, async (w) => {
 *     w.afterCommit(() => purgeShared("reports"));
 *     …
 *   });
 */
export function purgeShared(...topics: SharedTopic[]): void {
  const cache = edgeCache();
  if (!cache) return;
  const paths = new Set(topics.flatMap((topic) => TOPICS[topic]));
  void inBackground(Promise.all([...paths].map((path) => cache.delete(keyOf(path)))));
}
