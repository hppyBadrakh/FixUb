// The shared cache (src/server/shared-cache.ts) with a stand-in for Cloudflare's `caches.default`,
// and the number of round trips to D1 behind the lists every visitor reads.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as adminReports } from "@/app/api/v1/admin/reports/route";
import { GET as categoriesRoute } from "@/app/api/v1/categories/route";
import { GET as organizationsRoute } from "@/app/api/v1/organizations/route";
import { GET as listReports } from "@/app/api/v1/reports/route";
import { GET as statisticsRoute } from "@/app/api/v1/statistics/route";
import { getActor } from "@/server/actor";
import { saveCategories } from "@/server/actions/categories";
import { moderateReport } from "@/server/actions/moderation";
import { saveOrganization } from "@/server/actions/organizations";
import { toggleMeToo } from "@/server/actions/reports-citizen";
import { withDb } from "@/server/db";
import { listCategories } from "@/server/queries/categories";
import { listOrganizations } from "@/server/queries/organizations";
import { as, cookieOf, signOutEveryone, type Persona } from "./helpers/personas";
import { cleanUpReports, makeReport } from "./helpers/reports";
import { countRoundTrips } from "./helpers/round-trips";

type Handler = (request: Request) => Promise<Response>;

// Bytes and headers, as the real one keeps them: cloning one stored Response again and again fails
// now and then in Node ("Body has already been consumed").
const stored = new Map<string, { body: ArrayBuffer; headers: [string, string][] }>();
const edge = {
  match: async (key: Request) => {
    const entry = stored.get(key.url);
    return entry && new Response(entry.body.slice(0), { headers: entry.headers });
  },
  put: async (key: Request, response: Response) => void stored.set(key.url, { body: await response.arrayBuffer(), headers: [...response.headers] }),
  delete: async (key: Request) => stored.delete(key.url),
};

async function read(handler: Handler, path: string, persona: Persona = "signedOut") {
  await cookieOf(persona); // so that signing in is not counted
  const { result: res, trips } = await countRoundTrips(() => as(persona, () => handler(new Request(`http://localhost:3000${path}`))));
  return { status: res.status, cache: res.headers.get("X-Fixub-Cache"), trips, body: (await res.json()) as { data?: unknown } };
}

describe("the shared cache", () => {
  beforeEach(() => {
    stored.clear();
    vi.stubGlobal("caches", { default: edge });
  });
  afterEach(() => vi.unstubAllGlobals());
  afterAll(cleanUpReports);
  afterAll(signOutEveryone);

  const SHARED: [string, Handler][] = [
    ["/api/v1/reports", listReports],
    ["/api/v1/categories", categoriesRoute],
    ["/api/v1/organizations", organizationsRoute],
    ["/api/v1/statistics?days=30", statisticsRoute],
  ];
  for (const [path, handler] of SHARED) {
    it(`${path}: the second reader gets the same answer without a query`, async () => {
      const first = await read(handler, path);
      expect(first).toMatchObject({ status: 200, cache: "MISS" });
      const second = await read(handler, path, "citizen");
      expect(second).toMatchObject({ status: 200, cache: "HIT", trips: 0 });
      expect(second.body).toEqual(first.body);
    });
  }

  it("keeps different queries apart and ignores the order of the parameters", async () => {
    expect((await read(listReports, "/api/v1/reports?ref=FX-26-00001&bbox=106,47,107,48")).cache).toBe("MISS");
    expect((await read(listReports, "/api/v1/reports?bbox=106,47,107,48&ref=FX-26-00001")).cache).toBe("HIT");
    expect((await read(listReports, "/api/v1/reports?ref=FX-26-00002")).cache).toBe("MISS");
  });

  it("never stores one person's list or a refusal", async () => {
    for (const query of ["?mine=1", "?mine=true", "?mine"]) {
      expect((await read(listReports, `/api/v1/reports${query}`, "citizen")).cache, query).toBeNull();
    }
    expect(await read(listReports, "/api/v1/reports?mine=1")).toMatchObject({ status: 401, cache: null });
    expect(await read(listReports, "/api/v1/reports?bbox=nonsense")).toMatchObject({ status: 400, cache: null });
    expect(stored.size).toBe(0);
  });

  it("still answers when the cache fails", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const down = () => Promise.reject(new Error("cache down"));
    vi.stubGlobal("caches", { default: { match: down, put: down, delete: down } });
    try {
      expect((await read(listReports, "/api/v1/reports")).status).toBe(200);
    } finally {
      log.mockRestore();
    }
  });

  /** Fills every shared answer, runs `write`, and returns the paths that have to be read again. */
  async function forgottenBy(write: () => Promise<{ ok: boolean }>): Promise<string[]> {
    for (const [path, handler] of SHARED) await read(handler, path);
    expect(await write()).toMatchObject({ ok: true });
    const again: string[] = [];
    for (const [path, handler] of SHARED) if ((await read(handler, path)).cache === "MISS") again.push(path);
    return again;
  }

  it("a hidden report is gone from the public list at once", async () => {
    const id = await makeReport();
    const listed = async () => JSON.stringify((await read(listReports, "/api/v1/reports")).body).includes(id);
    expect(await listed()).toBe(true);
    expect(await as("admin", () => moderateReport({ reportId: id, action: "hide", note: "test" }))).toMatchObject({ ok: true });
    expect(await listed()).toBe(false);
  });

  it("each write forgets what it changed, and nothing else", async () => {
    const id = await makeReport();
    expect(await forgottenBy(() => as("citizen", () => toggleMeToo({ reportId: id })))).toEqual(["/api/v1/reports", "/api/v1/statistics?days=30"]);

    const categories = await withDb(listCategories);
    expect(await forgottenBy(() => as("admin", () => saveCategories({ categories })))).toEqual(["/api/v1/categories", "/api/v1/organizations"]);

    const organization = (await withDb(listOrganizations)).find((o) => o.id === "org-road")!;
    expect(await forgottenBy(() => as("admin", () => saveOrganization({ organization })))).toEqual(["/api/v1/categories", "/api/v1/organizations"]);
  });
});

describe("round trips to D1", () => {
  afterAll(signOutEveryone);

  it("the public list, resolved reports with verdicts included, takes two", async () => {
    const { trips, body } = await read(listReports, "/api/v1/reports");
    expect((body as { data: { reports: { feedback: unknown[] }[] } }).data.reports.some((r) => r.feedback.length > 0)).toBe(true);
    expect(trips).toBe(2);
  });

  it("finding out who is asking takes at most three, and the admin list two more", async () => {
    await cookieOf("admin");
    const actor = await countRoundTrips(() => as("admin", () => withDb(getActor)));
    expect(actor.result?.role).toBe("admin");
    expect(actor.trips).toBeLessThanOrEqual(3);
    expect((await read(adminReports, "/api/v1/admin/reports", "admin")).trips).toBe(actor.trips + 2);
  });
});
