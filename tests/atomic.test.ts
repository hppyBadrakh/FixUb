// atomically(), inList(), chunkRows() and constraintKind(), against the local D1 that
// tests/setup.ts gives each test file, on throwaway tables of their own.
import { asc, eq, sql } from "drizzle-orm";
import { check, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import type { Db } from "@/db/client";
import { guards } from "@/db/schema";
import { chunkRows, inList } from "@/db/sql";
import { atomically, type Writes } from "@/server/atomic";
import { withDb } from "@/server/db";
import { AppError, constraintKind } from "@/server/errors";

const items = sqliteTable("atomic_items", {
  id: integer("id").primaryKey(),
  name: text("name").notNull().unique(),
  v: integer("v").notNull().default(1),
});

const children = sqliteTable(
  "atomic_children",
  {
    id: integer("id").primaryKey(),
    itemId: integer("item_id")
      .notNull()
      .references(() => items.id),
    qty: integer("qty").notNull(),
  },
  (t) => [check("atomic_children_qty_check", sql`${t.qty} > 0`)],
);

let db: Db;

beforeAll(async () => {
  // D1 has nothing to close, so the handle may outlive the callback here.
  db = await withDb(async (d) => d);
  await db.run(sql`CREATE TABLE atomic_items (id integer PRIMARY KEY, name text NOT NULL UNIQUE, v integer NOT NULL DEFAULT 1)`);
  await db.run(
    sql`CREATE TABLE atomic_children (id integer PRIMARY KEY, item_id integer NOT NULL REFERENCES atomic_items (id), qty integer NOT NULL, CONSTRAINT atomic_children_qty_check CHECK (qty > 0))`,
  );
});

beforeEach(async () => {
  await db.delete(children);
  await db.delete(items);
});

const names = async () => (await db.select({ name: items.name }).from(items).orderBy(asc(items.name))).map((r) => r.name);
const failure = (p: Promise<unknown>) => p.then(() => expect.unreachable("should have failed"), (err: unknown) => err);

describe("atomically", () => {
  test("all writes commit together", async () => {
    const afterCommit = vi.fn();
    let first: number | undefined;
    await atomically(db, async (w) => {
      first = w.add(db.insert(items).values({ name: "a1" }), db.insert(items).values({ name: "a2" }));
      w.afterCommit(afterCommit);
    });
    expect(first).toBe(0);
    expect(await names()).toEqual(["a1", "a2"]);
    expect(afterCommit).toHaveBeenCalledTimes(1);
    expect(afterCommit.mock.calls[0][0]).toHaveLength(2);
  });

  test("a failing statement rolls back the earlier ones", async () => {
    const plan = vi.fn(async (w: Writes) => {
      w.add(db.insert(items).values({ name: "dup" }), db.insert(items).values({ name: "dup" }));
    });
    const err = await failure(atomically(db, plan));
    expect(err).not.toBeInstanceOf(AppError);
    expect(constraintKind(err)).toBe("unique");
    expect(plan).toHaveBeenCalledTimes(1);
    expect(await names()).toEqual([]);
  });

  test("a failed guard reruns plan, which sees the new state", async () => {
    await db.insert(items).values({ name: "row", v: 1 });
    const seen: number[] = [];
    const afterCommit = vi.fn();
    const plan = vi.fn(async (w: Writes) => {
      const [row] = await db.select({ v: items.v }).from(items).where(eq(items.name, "row"));
      seen.push(row.v);
      // Someone else changes the row between this read and the batch.
      if (seen.length === 1) await db.update(items).set({ v: 2 }).where(eq(items.name, "row"));
      w.add(db.insert(items).values({ name: `attempt-${seen.length}` }));
      w.expect(sql`(SELECT v FROM atomic_items WHERE name = 'row') = ${row.v}`);
      w.add(db.update(items).set({ v: row.v + 10 }).where(eq(items.name, "row")));
      w.afterCommit(afterCommit);
      return row.v;
    });

    expect(await atomically(db, plan)).toBe(2);
    expect(plan).toHaveBeenCalledTimes(2);
    expect(seen).toEqual([1, 2]);
    const [row] = await db.select({ v: items.v }).from(items).where(eq(items.name, "row"));
    expect(row.v).toBe(12);
    // The first attempt's insert, queued before its failed guard, was rolled back.
    expect(await names()).toEqual(["attempt-2", "row"]);
    expect(afterCommit).toHaveBeenCalledTimes(1);
  });

  test("a guard that keeps failing ends in conflict", async () => {
    const afterCommit = vi.fn();
    const plan = vi.fn(async (w: Writes) => {
      w.add(db.insert(items).values({ name: "never" }));
      w.expect(sql`0`);
      w.afterCommit(afterCommit);
    });
    const err = await failure(atomically(db, plan));
    expect(err).toBeInstanceOf(AppError);
    expect((err as AppError).code).toBe("conflict");
    expect(plan).toHaveBeenCalledTimes(3);
    expect(afterCommit).not.toHaveBeenCalled();
    expect(await names()).toEqual([]);
  });

  test("NULL in a guard counts as false", async () => {
    const plan = vi.fn(async (w: Writes) => w.expect(sql`NULL`));
    const err = await failure(atomically(db, plan, { attempts: 1 }));
    expect((err as AppError).code).toBe("conflict");
    expect(plan).toHaveBeenCalledTimes(1);
  });

  test("an AppError from plan is not retried", async () => {
    const plan = vi.fn(async () => {
      throw new AppError("not_found");
    });
    const err = await failure(atomically(db, plan));
    expect((err as AppError).code).toBe("not_found");
    expect(plan).toHaveBeenCalledTimes(1);
  });

  test("no statements: no batch, but afterCommit still runs", async () => {
    const afterCommit = vi.fn();
    expect(await atomically(db, async (w) => (w.afterCommit(afterCommit), "done"))).toBe("done");
    expect(afterCommit).toHaveBeenCalledWith([]);
  });
});

describe("constraintKind", () => {
  test("reads D1 errors with and without drizzle's wrapping", async () => {
    const [{ id }] = await db.insert(items).values({ name: "parent" }).returning({ id: items.id });
    // A single statement: drizzle wraps the D1 error (DrizzleQueryError, D1 error in `cause`).
    expect(constraintKind(await failure(db.insert(items).values({ name: "parent" })))).toBe("unique");
    expect(constraintKind(await failure(db.insert(children).values({ itemId: id + 1000, qty: 1 })))).toBe("foreign_key");
    expect(constraintKind(await failure(db.insert(children).values({ itemId: id, qty: 0 })))).toBe("check");
    expect(constraintKind(await failure(db.insert(guards).values({ ok: 0 })))).toBe("guard");
    // A batch: the D1 error itself.
    expect(constraintKind(await failure(db.batch([db.insert(children).values({ itemId: id, qty: 0 })])))).toBe("check");
    expect(constraintKind(new Error("D1_ERROR: no such table: nothing"))).toBeUndefined();
    expect(constraintKind(undefined)).toBeUndefined();
  });

  test("ignores constraint words that are only in the query's parameters", async () => {
    const err = await failure(db.run(sql`SELECT * FROM no_such_table WHERE note = ${"UNIQUE constraint failed: x.y"}`));
    expect(String((err as Error).message)).toContain("UNIQUE constraint failed");
    expect(constraintKind(err)).toBeUndefined();
  });
});

describe("inList and chunkRows", () => {
  test("inList binds 1000 values as one parameter", async () => {
    await db.run(
      sql`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1000) INSERT INTO atomic_items (id, name) SELECT i, 'n' || i FROM n`,
    );
    const ids = Array.from({ length: 1000 }, (_, i) => i + 1);
    const query = db.select({ id: items.id }).from(items).where(inList(items.id, ids));
    expect(query.toSQL().params).toEqual([JSON.stringify(ids)]);
    expect(await query).toHaveLength(1000);

    const byName = await db.select({ id: items.id }).from(items).where(inList(items.name, ["n7", "n9", "missing"])).orderBy(asc(items.id));
    expect(byName).toEqual([{ id: 7 }, { id: 9 }]);
    expect(await db.select({ id: items.id }).from(items).where(inList(items.id, []))).toEqual([]);
  });

  test("chunkRows keeps every chunk at or under 100 parameters", () => {
    const rows = Array.from({ length: 229 }, (_, i) => i);
    const chunks = chunkRows(rows, 3);
    expect(chunks.map((c) => c.length)).toEqual([33, 33, 33, 33, 33, 33, 31]);
    expect(chunks.flat()).toEqual(rows);
  });
});
