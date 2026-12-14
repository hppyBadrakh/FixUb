import type { NextConfig } from "next";
import { initOpenNextCloudflareForDev } from "@opennextjs/cloudflare";
import { contentSecurityPolicy, REPORTING_ENDPOINTS } from "./src/lib/csp";
import { MAP_ORIGIN } from "./src/lib/map-style";

// Sent with every page and API answer.
const securityHeaders = [
  // Which origins pages may load from: our own, the map's tile server and Cloudflare's analytics
  // (src/lib/csp.ts). Anything it blocks is reported to /api/csp-report.
  {
    key: "Content-Security-Policy",
    value: contentSecurityPolicy({ dev: process.env.NODE_ENV === "development", mapOrigin: MAP_ORIGIN }),
  },
  { key: "Reporting-Endpoints", value: REPORTING_ENDPOINTS },
  // Browsers must not guess a file's type (an upload served as a script, for example).
  { key: "X-Content-Type-Options", value: "nosniff" },
  // The site can't be put inside a frame on another site (clickjacking).
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  // The camera and location are used by our own pages only; nothing else is.
  { key: "Permissions-Policy", value: "camera=(self), geolocation=(self), microphone=(), payment=(), usb=()" },
  { key: "Strict-Transport-Security", value: "max-age=31536000; includeSubDomains" },
];

const nextConfig: NextConfig = {
  // No `X-Powered-By: Next.js`: it tells scanners what to try and helps no one else.
  poweredByHeader: false,
  // cacheComponents and partialPrefetching stay off: they hang on the Cloudflare Workers runtime
  // (every request returns 500), and FixUB gains nothing from them: its pages show live data.
  reactCompiler: true,
  turbopack: {
    // Keeps the map library out of the server bundle (see src/lib/map-library.ts).
    resolveAlias: {
      "@/lib/map-library": { browser: "maplibre-gl" },
    },
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
  async headers() {
    return [{ source: "/:path*", headers: securityHeaders }];
  },
};

// `next dev` runs in Node, not on Workers: this gives it the bindings of wrangler.jsonc (D1 `DB`,
// R2 `PHOTOS`) through getCloudflareContext(). With no CLOUDFLARE_ENV they are local, simulated in
// .wrangler/state; `CLOUDFLARE_ENV=dev npm run dev` uses the dev environment (the remote fixub-dev).
// Development only: `next build` and the deployed Worker get their bindings from Cloudflare.
if (process.env.NODE_ENV === "development") {
  void initOpenNextCloudflareForDev({ environment: process.env.CLOUDFLARE_ENV });
}

export default nextConfig;
