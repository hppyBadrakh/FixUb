// Errors in visitors' browsers, sent to POST /api/client-error so they appear in the Worker's
// logs as `[client]` lines (Cloudflare dashboard → Workers → fixub → Observability) next to the
// server's own errors. No outside error-tracking service: nothing leaves Cloudflare.
//
// Sent by src/instrumentation-client.ts (errors nothing caught) and by the error pages
// (src/app/error.tsx, src/app/global-error.tsx: errors React caught while drawing a page).

export const CLIENT_ERROR_PATH = "/api/client-error";

/** At most this many reports per page load: a loop that throws must not flood the logs. */
const MAX_PER_PAGE = 5;

export interface ClientErrorReport {
  kind: "error" | "unhandledrejection" | "boundary";
  message: string;
  stack?: string;
  source?: string;
  line?: number;
  digest?: string;
  page: string;
}

let sent = 0;
const seen = new Set<string>();

function describe(error: unknown): { message: string; stack?: string; digest?: string } {
  if (error instanceof Error) {
    const digest = (error as Error & { digest?: unknown }).digest;
    return { message: `${error.name}: ${error.message}`, stack: error.stack, digest: typeof digest === "string" ? digest : undefined };
  }
  return { message: typeof error === "string" ? error : "Non-error value thrown" };
}

export function reportClientError(
  kind: ClientErrorReport["kind"],
  error: unknown,
  where: { source?: string; line?: number } = {},
): void {
  try {
    if (typeof window === "undefined" || sent >= MAX_PER_PAGE) return;
    const report: ClientErrorReport = {
      kind,
      ...describe(error),
      ...where,
      // The path only: a query string may hold something personal.
      page: window.location.pathname,
    };
    const key = `${report.kind}|${report.message}|${report.page}`;
    if (seen.has(key)) return;
    seen.add(key);
    sent++;
    const body = JSON.stringify(report).slice(0, 8_000);
    // sendBeacon survives the page being closed; fetch is the fallback (keepalive: same idea).
    if (!navigator.sendBeacon?.(CLIENT_ERROR_PATH, new Blob([body], { type: "application/json" }))) {
      void fetch(CLIENT_ERROR_PATH, { method: "POST", body, keepalive: true, headers: { "Content-Type": "application/json" } }).catch(() => {});
    }
  } catch {
    // Reporting an error must never cause one.
  }
}
