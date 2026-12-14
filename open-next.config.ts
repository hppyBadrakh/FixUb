import { defineCloudflareConfig } from "@opennextjs/cloudflare";
import staticAssetsIncrementalCache from "@opennextjs/cloudflare/overrides/incremental-cache/static-assets-incremental-cache";

const config = {
  ...defineCloudflareConfig({
    // Pages that Next.js prerenders at build time (/, /login, /statistics, the console shells…)
    // are served from the build's own copy instead of being rendered again on every request. Their
    // data comes from /api/v1 in the browser, so the prerendered page never goes stale, and no
    // R2 or KV cache is needed. The copy lives in the Worker's static assets, under
    // cdn-cgi/_next_cache (only the Worker can read it); `npm run build` puts it there.
    incrementalCache: staticAssetsIncrementalCache,
    // Answers those pages before Next.js itself is started: far less CPU per request.
    enableCacheInterception: true,
  }),
  // `npm run build` runs OpenNext, so OpenNext must call Next.js directly to avoid a loop.
  buildCommand: "npm run build:next",
};

export default config;
