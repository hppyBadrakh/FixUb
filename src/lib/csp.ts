// The Content-Security-Policy sent with every answer (next.config.ts): which origins a page may
// load scripts, styles, images and data from, and who may frame it.
//
// Without nonces, on purpose: a nonce must be new for every request, so every page would have to
// be rendered on each visit, and the prerendered pages served from the build's own copy
// (open-next.config.ts) would be lost. So inline scripts are allowed ('unsafe-inline': Next.js
// puts the page's data in inline scripts, and the theme script runs before the first paint), but
// scripts from any other origin are not, and neither are plugins, <base> tags, outside forms or
// frames.

/** Where browsers send a report when the policy blocks something (src/app/api/csp-report). */
export const CSP_REPORT_PATH = "/api/csp-report";

/** Cloudflare Web Analytics: its script, and where it sends the measurements. */
const CLOUDFLARE_ANALYTICS_SCRIPT = "https://static.cloudflareinsights.com";
const CLOUDFLARE_ANALYTICS_DATA = "https://cloudflareinsights.com";

export function contentSecurityPolicy({ dev, mapOrigin }: { dev: boolean; mapOrigin: string }): string {
  const directives: Record<string, string[]> = {
    "default-src": ["'self'"],
    // React needs eval in development only (it rebuilds server error stacks in the browser).
    "script-src": ["'self'", "'unsafe-inline'", CLOUDFLARE_ANALYTICS_SCRIPT, ...(dev ? ["'unsafe-eval'"] : [])],
    // React writes style="" attributes and MapLibre positions its markers with inline styles.
    "style-src": ["'self'", "'unsafe-inline'"],
    // blob: photos still on the phone (the outbox); data: small inline images.
    "img-src": ["'self'", "blob:", "data:"],
    "font-src": ["'self'"],
    // The API, the map's style, tiles, fonts and sprites, and the analytics beacon.
    "connect-src": ["'self'", mapOrigin, CLOUDFLARE_ANALYTICS_DATA],
    // MapLibre's web worker (public/vendor) and the service worker (public/sw.js).
    "worker-src": ["'self'", "blob:"],
    "media-src": ["'self'", "blob:"],
    "manifest-src": ["'self'"],
    "object-src": ["'none'"],
    "base-uri": ["'self'"],
    "form-action": ["'self'"],
    "frame-ancestors": ["'none'"],
    "report-uri": [CSP_REPORT_PATH],
    "report-to": ["csp"],
  };
  return Object.entries(directives)
    .map(([name, values]) => `${name} ${values.join(" ")}`)
    .join("; ");
}

/** Names the `csp` reporting group used by `report-to` (browsers that use the Reporting API). */
export const REPORTING_ENDPOINTS = `csp="${CSP_REPORT_PATH}"`;
