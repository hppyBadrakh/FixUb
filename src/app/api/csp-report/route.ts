// POST /api/csp-report: browsers send a report here when the Content-Security-Policy
// (src/lib/csp.ts) blocks something on a page. Each report becomes one `[csp]` line in the
// Worker's logs (Cloudflare dashboard → Workers → fixub → Observability), so a policy that breaks
// a page for real visitors shows up there.
//
// Two formats arrive: `report-uri` sends { "csp-report": {...} } (application/csp-report), the
// Reporting API sends [{ type: "csp-violation", body: {...} }] (application/reports+json).
// Public by nature (no cookies are sent with reports), so it reads little, logs only the fields
// below, and always answers 204.

const MAX_BYTES = 16_384;
const MAX_REPORTS = 10;

type Fields = Record<string, unknown>;

/** Only these fields are logged: enough to find the cause, no page content. */
function summary(r: Fields) {
  const pick = (...keys: string[]) => {
    for (const k of keys) if (typeof r[k] === "string" || typeof r[k] === "number") return String(r[k]).slice(0, 300);
    return undefined;
  };
  return {
    page: pick("document-uri", "documentURL"),
    directive: pick("effective-directive", "effectiveDirective", "violated-directive"),
    blocked: pick("blocked-uri", "blockedURL"),
    source: pick("source-file", "sourceFile"),
    line: pick("line-number", "lineNumber"),
    disposition: pick("disposition"),
  };
}

export function cspReports(body: unknown): Fields[] {
  if (Array.isArray(body)) {
    return body
      .filter((r): r is { type: string; body: Fields } => !!r && typeof r === "object" && r.type === "csp-violation" && !!r.body && typeof r.body === "object")
      .slice(0, MAX_REPORTS)
      .map((r) => r.body);
  }
  if (body && typeof body === "object" && "csp-report" in body) {
    const r = (body as { "csp-report": unknown })["csp-report"];
    return r && typeof r === "object" ? [r as Fields] : [];
  }
  return [];
}

export async function POST(request: Request) {
  const length = Number(request.headers.get("content-length") ?? 0);
  if (length <= MAX_BYTES) {
    try {
      const text = await request.text();
      if (text.length <= MAX_BYTES) {
        for (const report of cspReports(JSON.parse(text))) console.warn("[csp] blocked:", JSON.stringify(summary(report)));
      }
    } catch {
      // Not JSON: nothing to log.
    }
  }
  return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
}
