// GET /api/health: what the uptime monitor reads.
import * as cloudflare from "@opennextjs/cloudflare";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GET as health } from "@/app/api/health/route";

describe("health check", () => {
  afterEach(() => vi.restoreAllMocks());

  it("says ok when the database answers", async () => {
    const res = await health();
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, database: "ok" });
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("answers 503 without a database binding, and gives nothing away", async () => {
    vi.spyOn(await import("@opennextjs/cloudflare"), "getCloudflareContext").mockResolvedValue({ env: {} } as never);
    const res = await health();
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ ok: false, database: "not configured" });
  });

  it("answers 503 when the database can't be reached, without the reason", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const broken = { prepare: () => { throw new Error("D1_ERROR: secret detail"); } };
    vi.spyOn(await import("@opennextjs/cloudflare"), "getCloudflareContext").mockResolvedValue({ env: { DB: broken } } as never);
    const res = await health();
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ ok: false, database: "unreachable" });
  });
});
