// The sample-data seed, against the local D1 that tests/setup.ts gives this file (already
// seeded once there), and the argument parsing of the db scripts.
import { eq } from "drizzle-orm";
import { beforeAll, describe, expect, test } from "vitest";
import { targetFromArgs } from "../scripts/db/env";
import type { Db } from "@/db/client";
import * as s from "@/db/schema";
import { isDatabaseEmpty, seedDatabase, seedIds } from "@/db/seed";
import { withDb } from "@/server/db";

let db: Db;
beforeAll(async () => {
  await withDb(async (d) => {
    db = d;
  });
});

const countOf = async (table: typeof s.reports | typeof s.users | typeof s.reportStatusEvents) =>
  (await db.select().from(table)).length;

describe("seed", () => {
  test("loads the 32 sample reports", async () => {
    expect((await seedDatabase(db)).reports).toBe(32);
    expect(await isDatabaseEmpty(db)).toBe(false);
  });

  test("twice gives the same ids and counts", async () => {
    const before = [await countOf(s.reports), await countOf(s.users), await countOf(s.reportStatusEvents)];
    await seedDatabase(db);
    const ids = await db.select({ id: s.reports.id }).from(s.reports).where(eq(s.reports.id, seedIds.report("seed-0")));
    expect(ids).toHaveLength(1);
    expect([await countOf(s.reports), await countOf(s.users), await countOf(s.reportStatusEvents)]).toEqual(before);
  });

  test("the counter matches the highest report ref", async () => {
    const refs = (await db.select({ ref: s.reports.ref }).from(s.reports)).map((r) => Number(r.ref.slice(6)));
    const [counter] = await db.select().from(s.counters).where(eq(s.counters.name, "report_ref"));
    expect(counter.value).toBe(Math.max(...refs));
  });

  test("seeded users have name_search", async () => {
    const users = await db.select({ name: s.users.name, nameSearch: s.users.nameSearch }).from(s.users);
    expect(users.length).toBeGreaterThan(0);
    for (const u of users) expect(u.nameSearch).toBe(u.name.toLowerCase());
  });
});

test("targetFromArgs", () => {
  expect(targetFromArgs([])).toBe("local");
  expect(targetFromArgs(["--env", "dev"])).toBe("dev");
  expect(targetFromArgs(["--remote"])).toBe("production");
});
