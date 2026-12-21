// GET /api/v1/admin/migrations: admin-only view of the applied migrations.
import { sql } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import { GET as migrations } from "@/app/api/v1/admin/migrations/route";
import { withDb } from "@/server/db";
import { as, signOutEveryone } from "./helpers/personas";

describe("admin migrations", () => {
  afterAll(() => signOutEveryone());

  it("lists the applied migrations and no missing phase 1 index for an admin", async () => {
    // The test database is built without wrangler, so stand in for the table it keeps.
    await withDb(async (db) => {
      await db.run(sql`create table if not exists d1_migrations (id integer primary key, name text)`);
      await db.run(sql`insert into d1_migrations (name) values ('0002_phase1_indexes.sql')`);
    });
    const res = await as("admin", () => migrations());
    expect(res.status).toBe(200);
    const { data } = (await res.json()) as { data: { applied: string[]; missingIndexes: string[] } };
    expect(data.applied).toContain("0002_phase1_indexes.sql");
    expect(data.missingIndexes).toEqual([]);
  });

  it("says null when the migrations table is missing", async () => {
    await withDb((db) => db.run(sql`drop table if exists d1_migrations`));
    const res = await as("admin", () => migrations());
    expect(((await res.json()) as { data: { applied: null } }).data.applied).toBeNull();
  });

  it("is closed to everyone but admins", async () => {
    expect((await as("citizen", () => migrations())).status).toBe(403);
  });
});
