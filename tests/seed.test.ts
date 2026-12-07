// The sample-data seed, against the local D1 that tests/setup.ts gives this file (already
// seeded once there), and the argument parsing of the db scripts.
import { eq } from "drizzle-orm";
import { getPlatformProxy } from "wrangler";
import { afterEach, beforeAll, describe, expect, test } from "vitest";
import { targetFromArgs } from "../scripts/db/env";
import type { Db } from "@/db/client";
import * as s from "@/db/schema";
import { isDatabaseEmpty, seedDatabase, seedIds } from "@/db/seed";
import { openDatabase, wranglerEnv } from "../scripts/db/env";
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

describe("CLOUDFLARE_ENV", () => {
  const saved = process.env.CLOUDFLARE_ENV;
  afterEach(() => {
    if (saved === undefined) delete process.env.CLOUDFLARE_ENV;
    else process.env.CLOUDFLARE_ENV = saved;
  });

  test("does not turn the local target into fixub-dev", async () => {
    process.env.CLOUDFLARE_ENV = "dev";
    // With the variable honoured this would be the remote dev database (and the write below a
    // remote write), so the marker is a counter row nothing else reads.
    const local = await openDatabase("local");
    const name = `env-test-${Date.now()}`;
    try {
      expect(local.label).toContain("local");
      expect(process.env.CLOUDFLARE_ENV).toBe("dev"); // restored after opening
      await local.db.insert(s.counters).values({ name, value: 7 });
    } finally {
      await local.dispose();
    }
    delete process.env.CLOUDFLARE_ENV;
    const proxy = await getPlatformProxy<{ DB: D1Database }>({ persist: true, remoteBindings: false });
    try {
      const row = await proxy.env.DB.prepare("SELECT value FROM counters WHERE name = ?").bind(name).first<{ value: number }>();
      expect(row?.value).toBe(7);
      await proxy.env.DB.prepare("DELETE FROM counters WHERE name = ?").bind(name).run();
    } finally {
      await proxy.dispose();
    }
  });

  test("wranglerEnv drops the variable except for dev", () => {
    process.env.CLOUDFLARE_ENV = "dev";
    expect(wranglerEnv("local").CLOUDFLARE_ENV).toBeUndefined();
    expect(wranglerEnv("production").CLOUDFLARE_ENV).toBeUndefined();
    expect(wranglerEnv("dev").CLOUDFLARE_ENV).toBe("dev");
  });
});
