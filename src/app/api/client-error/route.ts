// POST /api/client-error: an error in a visitor's browser (src/lib/client-errors.ts). Each one
// becomes a `[client]` line in the Worker's logs (Cloudflare dashboard → Workers → fixub →
// Observability), next to the server's `[server]` errors.
//
// Anyone can call it, so it reads little, logs only the known fields, cut short, and always
// answers 204. The browser caps itself at 5 reports a page.

const MAX_BYTES = 8_192;

function text(value: unknown, max: number): string | undefined {
  return typeof value === "string" && value ? value.slice(0, max) : undefined;
}

export function clientErrorLine(body: unknown): Record<string, unknown> | null {
  if (!body || typeof body !== "object") return null;
  const r = body as Record<string, unknown>;
  const kind = r.kind === "error" || r.kind === "unhandledrejection" || r.kind === "boundary" ? r.kind : null;
  const message = text(r.message, 500);
  if (!kind || !message) return null;
  return {
    kind,
    message,
    page: text(r.page, 200),
    source: text(r.source, 300),
    line: typeof r.line === "number" ? r.line : undefined,
    digest: text(r.digest, 64),
    stack: text(r.stack, 2_000),
  };
}

export async function POST(request: Request) {
  const length = Number(request.headers.get("content-length") ?? 0);
  if (length <= MAX_BYTES) {
    try {
      const body = await request.text();
      const line = body.length <= MAX_BYTES ? clientErrorLine(JSON.parse(body)) : null;
      if (line) console.error("[client]", JSON.stringify(line));
    } catch {
      // Not JSON: nothing to log.
    }
  }
  return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
}
