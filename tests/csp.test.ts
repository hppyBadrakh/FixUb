// The Content-Security-Policy (src/lib/csp.ts) and the endpoint that logs what it blocks.
import { afterEach, describe, expect, it, vi } from "vitest";
import { POST as cspReport, cspReports } from "@/app/api/csp-report/route";
import { contentSecurityPolicy } from "@/lib/csp";

function directives(policy: string) {
  return new Map(policy.split("; ").map((d) => {
    const [name, ...values] = d.split(" ");
    return [name, values] as const;
  }));
}

describe("contentSecurityPolicy", () => {
  const prod = directives(contentSecurityPolicy({ dev: false, mapOrigin: "https://tiles.example" }));

  it("lets the map reach its tile server, and nothing else outside", () => {
    expect(prod.get("connect-src")).toEqual(["'self'", "https://tiles.example", "https://cloudflareinsights.com"]);
  });

  it("allows no eval in production, and only our own scripts plus Cloudflare's analytics", () => {
    expect(prod.get("script-src")).toEqual(["'self'", "'unsafe-inline'", "https://static.cloudflareinsights.com"]);
    const dev = directives(contentSecurityPolicy({ dev: true, mapOrigin: "https://tiles.example" }));
    expect(dev.get("script-src")).toContain("'unsafe-eval'");
  });

  it("blocks plugins, outside frames, <base> and forms posting elsewhere", () => {
    expect(prod.get("object-src")).toEqual(["'none'"]);
    expect(prod.get("frame-ancestors")).toEqual(["'none'"]);
    expect(prod.get("base-uri")).toEqual(["'self'"]);
    expect(prod.get("form-action")).toEqual(["'self'"]);
  });

  it("reports what it blocks", () => {
    expect(prod.get("report-uri")).toEqual(["/api/csp-report"]);
    expect(prod.get("report-to")).toEqual(["csp"]);
  });
});

describe("POST /api/csp-report", () => {
  afterEach(() => vi.restoreAllMocks());

  const violation = {
    "document-uri": "https://ubfix.site/",
    "effective-directive": "script-src-elem",
    "blocked-uri": "https://evil.example/x.js",
    "original-policy": "default-src 'self'; …",
  };

  it("reads both report formats", () => {
    expect(cspReports({ "csp-report": violation })).toEqual([violation]);
    expect(cspReports([{ type: "csp-violation", body: violation }, { type: "deprecation", body: {} }])).toEqual([violation]);
    expect(cspReports("nonsense")).toEqual([]);
  });

  it("logs a short line per report and answers 204", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const res = await cspReport(
      new Request("http://local.invalid/api/csp-report", { method: "POST", body: JSON.stringify({ "csp-report": violation }) }),
    );
    expect(res.status).toBe(204);
    expect(warn).toHaveBeenCalledTimes(1);
    const line = String(warn.mock.calls[0][1]);
    expect(line).toContain("evil.example");
    expect(line).not.toContain("original-policy");
  });

  it("ignores bodies that are not JSON or too large", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const post = (body: string) => cspReport(new Request("http://local.invalid/api/csp-report", { method: "POST", body }));
    expect((await post("not json")).status).toBe(204);
    expect((await post(JSON.stringify({ "csp-report": { ...violation, pad: "x".repeat(20_000) } }))).status).toBe(204);
    expect(warn).not.toHaveBeenCalled();
  });
});
