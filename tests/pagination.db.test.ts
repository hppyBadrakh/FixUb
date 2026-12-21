// Keyset pagination of the admin and staff queues: where a page ends and the next begins.
import { eq } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import { GET as adminReports } from "@/app/api/v1/admin/reports/route";
import { GET as staffReports } from "@/app/api/v1/staff/reports/route";
import { moderationFlags, reports as reportsTable } from "@/db/schema";
import type { Report } from "@/lib/types";
import { withDb } from "@/server/db";
import { as, signOutEveryone, type Persona } from "./helpers/personas";
import { cleanUpReports, makeReport } from "./helpers/reports";

type Handler = (request: Request) => Promise<Response>;
interface Page {
  reports: Report[];
  nextCursor: string | null;
}

async function page(persona: Persona, handler: Handler, query: string): Promise<{ status: number; page: Page }> {
  const res = await as(persona, () => handler(new Request(`http://localhost:3000/api/v1/admin/reports?${query}`)));
  const body = (await res.json()) as { data?: Page };
  return { status: res.status, page: body.data as Page };
}

/** Follows `nextCursor` until the last page; returns the pages, so their sizes can be checked. */
async function walk(persona: Persona, handler: Handler, query: string): Promise<Report[][]> {
  const pages: Report[][] = [];
  let cursor: string | null = null;
  do {
    const { status, page: p } = await page(persona, handler, cursor ? `${query}&cursor=${cursor}` : query);
    expect(status).toBe(200);
    pages.push(p.reports);
    cursor = p.nextCursor;
    expect(pages.length).toBeLessThan(50); // a cursor that never ends fails here, not by timing out
  } while (cursor);
  return pages;
}

const ids = (list: Report[]) => list.map((r) => r.id);
const token = () => `pg${Math.random().toString(36).slice(2, 10)}`;

/** Gives fixtures a word of their own, so a search finds exactly them among the seeded reports. */
const tag = (id: string, word: string, fields: Partial<typeof reportsTable.$inferInsert> = {}) =>
  withDb((db) => db.update(reportsTable).set({ description: `Тест ${word} хуудаслалт`, ...fields }).where(eq(reportsTable.id, id)));

const prioritized = (priority: "low" | "medium" | "high" | "critical" | null) =>
  priority ? { priority, prioritySetAt: new Date() } : { priority: null, prioritySetAt: null };

describe("keyset pagination of the admin queue", () => {
  afterAll(cleanUpReports);
  afterAll(signOutEveryone);

  const T0 = Date.UTC(2026, 0, 1);

  /** Five fixtures sharing one word. Two pairs have the same created_at to the millisecond: only the id tells them apart. */
  async function fixtures() {
    const word = token();
    const made: { id: string; createdAt: number; priority: Parameters<typeof prioritized>[0] }[] = [];
    const specs: [number, Parameters<typeof prioritized>[0]][] = [
      [0, "critical"],
      [0, "low"], // same ms as the first
      [1000, null],
      [2000, "critical"],
      [2000, "medium"], // same ms as the previous
    ];
    for (const [offset, priority] of specs) {
      const id = await makeReport();
      const createdAt = T0 + offset;
      await tag(id, word, { createdAt: new Date(createdAt), ...prioritized(priority) });
      made.push({ id, createdAt, priority });
    }
    return { word, made };
  }

  it.each(["priority", "oldest", "newest"] as const)("walks the %s order page by page without repeating or skipping a report", async (sort) => {
    const { word, made } = await fixtures();
    const q = `q=${word}&sort=${sort}`;
    const all = await page("admin", adminReports, `${q}&limit=1000`);
    expect(all.page.reports).toHaveLength(5);
    expect(all.page.nextCursor).toBeNull();
    expect(ids(all.page.reports).sort()).toEqual(made.map((m) => m.id).sort());

    for (const size of [1, 2, 3, 4]) {
      const pages = await walk("admin", adminReports, `${q}&limit=${size}`);
      expect(ids(pages.flat()), `limit=${size}`).toEqual(ids(all.page.reports));
      // Every page but the last is full: nothing is returned short while more exists.
      expect(pages.slice(0, -1).every((p) => p.length === size)).toBe(true);
      expect(pages.at(-1)!.length).toBeGreaterThan(0);
    }
  });

  it("puts reports without a priority last and keeps a page boundary between ranks exact", async () => {
    const { word } = await fixtures();
    const pages = await walk("admin", adminReports, `q=${word}&sort=priority&limit=2`);
    const order = pages.flat().map((r) => r.priority);
    expect(order).toEqual(["critical", "critical", "medium", "low", null]);
    // Within a priority the oldest comes first, and equal ages fall back to the id.
    const critical = pages.flat().filter((r) => r.priority === "critical");
    expect(critical[0].createdAt).toBeLessThan(critical[1].createdAt);
  });

  it("ends exactly when the rows do: no next page when the limit equals, or exceeds, the rows left", async () => {
    const { word } = await fixtures();
    expect((await page("admin", adminReports, `q=${word}&limit=5`)).page.nextCursor).toBeNull();
    expect((await page("admin", adminReports, `q=${word}&limit=6`)).page.nextCursor).toBeNull();

    const four = await page("admin", adminReports, `q=${word}&limit=4`);
    expect(four.page.reports).toHaveLength(4);
    expect(four.page.nextCursor).not.toBeNull();
    const last = await page("admin", adminReports, `q=${word}&limit=4&cursor=${four.page.nextCursor}`);
    expect(last.page.reports).toHaveLength(1);
    expect(last.page.nextCursor).toBeNull();
  });

  it("answers an empty page, with no cursor, when nothing matches", async () => {
    const { page: p, status } = await page("admin", adminReports, `q=${token()}&limit=5`);
    expect(status).toBe(200);
    expect(p).toEqual({ changes: expect.any(Number), reports: [], nextCursor: null });
  });

  it("is not shifted by reports that arrive between two pages", async () => {
    const { word } = await fixtures();
    for (const sort of ["newest", "oldest"] as const) {
      const first = await page("admin", adminReports, `q=${word}&sort=${sort}&limit=2`);
      // A report newer than all the others, and one older than all of them, appear meanwhile.
      const newer = await makeReport();
      await tag(newer, word, { createdAt: new Date(T0 + 5000) });
      const older = await makeReport();
      await tag(older, word, { createdAt: new Date(T0 - 5000) });

      const rest = await walk("admin", adminReports, `q=${word}&sort=${sort}&limit=2&cursor=${first.page.nextCursor}`.replace("&cursor=", "&cursor="));
      const seen = [...ids(first.page.reports), ...ids(rest.flat())];
      expect(new Set(seen).size, `${sort}: no report twice`).toBe(seen.length);
      // The old five all show up; the new arrival that sorts before the cursor is not wedged in.
      const arrivalBefore = sort === "newest" ? newer : older;
      const arrivalAfter = sort === "newest" ? older : newer;
      expect(seen).not.toContain(arrivalBefore);
      expect(seen).toContain(arrivalAfter);
      await withDb((db) => db.delete(reportsTable).where(eq(reportsTable.id, newer)));
      await withDb((db) => db.delete(reportsTable).where(eq(reportsTable.id, older)));
    }
  });

  it("refuses a cursor that is not one, or that belongs to another sort", async () => {
    const { word } = await fixtures();
    for (const cursor of ["x", "e30", "WzEsMl0", encodeURIComponent(btoa('"nope"'))]) {
      expect((await page("admin", adminReports, `q=${word}&limit=2&cursor=${cursor}`)).status, cursor).toBe(400);
    }
    const byPriority = await page("admin", adminReports, `q=${word}&sort=priority&limit=2`);
    expect((await page("admin", adminReports, `q=${word}&sort=newest&limit=2&cursor=${byPriority.page.nextCursor}`)).status).toBe(400);
  });

  it("filters on the server: visibility, open flags, review, district and a literal search", async () => {
    const word = token();
    const visible = await makeReport();
    const hiddenFlagged = await makeReport({ hidden: true });
    const needsReview = await makeReport();
    const reviewed = await makeReport({ org: "org-road" });
    const resolved = await makeReport({ status: "resolved" });
    await tag(visible, word);
    await tag(hiddenFlagged, word);
    await tag(needsReview, word, { district: "bayangol" });
    await tag(reviewed, word, prioritized("high"));
    await tag(resolved, word);
    await withDb((db) => db.insert(moderationFlags).values({ reportId: hiddenFlagged, reason: "spam" }));

    const get = async (extra: string) => ids((await page("admin", adminReports, `q=${word}&${extra}`)).page.reports).sort();
    expect(await get("visibility=hidden")).toEqual([hiddenFlagged]);
    expect(await get("flags=open")).toEqual([hiddenFlagged]);
    expect(await get("visibility=visible&flags=open")).toEqual([]);
    expect(await get("review=1")).toEqual([visible, needsReview].sort());
    expect(await get("district=bayangol")).toEqual([needsReview]);
    expect(await get("status=resolved")).toEqual([resolved]);

    // `%` and `_` are characters, not wildcards.
    expect((await page("admin", adminReports, "q=%25&limit=5")).page.reports.every((r) => `${r.description} ${r.addressHint}`.includes("%"))).toBe(true);
    expect((await page("admin", adminReports, "q=_&limit=5")).page.reports.every((r) => `${r.description}${r.descriptionEn ?? ""}${r.addressHint}${r.ref}${r.district}`.includes("_"))).toBe(true);
  });

  it("keeps a staff member's pages inside their organization", async () => {
    const word = token();
    const mine = [await makeReport({ org: "org-road" }), await makeReport({ org: "org-road" }), await makeReport({ org: "org-road" })];
    const theirs = await makeReport({ org: "org-light" });
    for (const id of [...mine, theirs]) await tag(id, word);

    // The organization filter is ignored for staff: asking for another one changes nothing.
    const pages = await walk("roadStaff", staffReports, `q=${word}&limit=2&organizationId=org-light`);
    expect(pages.map((p) => p.length)).toEqual([2, 1]);
    expect(ids(pages.flat()).sort()).toEqual([...mine].sort());
    expect(ids(pages.flat())).not.toContain(theirs);
  });

  it("still refuses everyone else", async () => {
    expect((await page("citizen", adminReports, "limit=1")).status).toBe(403);
    expect((await page("signedOut", adminReports, "limit=1")).status).toBe(401);
    expect((await page("admin", adminReports, "limit=0")).status).toBe(400);
    expect((await page("admin", adminReports, "limit=1001")).status).toBe(400);
  });
});
