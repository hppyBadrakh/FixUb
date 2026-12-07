import "server-only";
import { sql, type SQL } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import type { Db } from "@/db/client";
import { guards } from "@/db/schema";
import { AppError, constraintKind } from "./errors";

export interface Writes {
  /** Queues statements for the batch, in order; returns the index of the first (to read its result in afterCommit). */
  add(...statements: BatchItem<"sqlite">[]): number;
  /** Fails the whole batch, and runs plan again, unless `condition` is true at this point of the batch. NULL counts as false. */
  expect(condition: SQL): void;
  /** Runs after the batch committed, with every statement's result. */
  afterCommit(fn: (results: readonly unknown[]) => void): void;
}

/**
 * Does what `db.transaction()` did, on a database that has no transactions. D1 rejects BEGIN,
 * but it runs a batch as one transaction: every statement or none.
 *
 *   await atomically(db, async (w) => {
 *     const report = await readReport(db, id);            // read with db, decide as before
 *     if (report.status !== "reported") throw new AppError("invalid_transition");
 *     w.expect(sql`(SELECT version FROM reports WHERE id = ${id}) = ${report.version}`);
 *     w.add(db.update(reports).set({ status: "in_progress" }).where(eq(reports.id, id)));
 *   });
 *
 * `plan` reads and decides, then queues its writes with `w.add`, and the writes run as one
 * `db.batch()`. Between plan's reads and the batch, someone else may change the same rows. The
 * rule every plan must follow, or that change is silently overwritten:
 *
 *   **Expect every fact plan read that its writes depend on.** If a write is only right because
 *   a status, a version, a count or a row's existence was what plan read, `w.expect()` exactly
 *   that, so the batch fails if it no longer holds.
 *
 * A failed guard rolls the whole batch back and runs plan again, which then reads the new state.
 * After `attempts` runs (3) whose guards all failed, it throws `conflict`. Anything plan throws
 * (an AppError from a rule, for one) ends it at once, with nothing written. Any other error of
 * the batch, such as a UNIQUE violation, is thrown unchanged: map it with `constraintKind()`.
 *
 * Also:
 * - A guard is a statement of the batch, so it sees the statements queued before it. Queue the
 *   guards before the writes that change what they check.
 * - The guard runs as `SELECT … WHERE <condition>` with no table, so the condition must stand on
 *   its own: a scalar subquery compared with a value, or `EXISTS (…)`.
 * - plan may run more than once, so it must not write with `db` itself or have other effects.
 *   Work that must happen only once the writes are saved (R2 deletes, push) goes in `afterCommit`.
 * - drizzle 0.45 can't put raw `db.run(sql…)` with parameters in a batch (it throws a TypeError):
 *   write such statements with a query builder, e.g. `db.insert(table).select(sql…)`.
 */
export async function atomically<T>(db: Db, plan: (w: Writes) => Promise<T>, options: { attempts?: number } = {}): Promise<T> {
  const attempts = options.attempts ?? 3;
  for (let attempt = 1; ; attempt++) {
    const statements: BatchItem<"sqlite">[] = [];
    const hooks: ((results: readonly unknown[]) => void)[] = [];
    const w: Writes = {
      add(...items) {
        const first = statements.length;
        statements.push(...items);
        return first;
      },
      expect(condition) {
        // Inserting ok = 0 breaks the guard_failed CHECK on `guards`, which aborts the batch.
        // coalesce makes a NULL condition (a row that is gone) fail too.
        statements.push(db.insert(guards).select(sql`SELECT 0 WHERE coalesce((${condition}), 0) = 0`));
      },
      afterCommit(fn) {
        hooks.push(fn);
      },
    };

    const value = await plan(w);
    let results: readonly unknown[] = [];
    if (statements.length > 0) {
      try {
        results = await db.batch(statements as [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]]);
      } catch (err) {
        if (constraintKind(err) !== "guard") throw err;
        if (attempt >= attempts) throw new AppError("conflict");
        continue;
      }
    }
    for (const hook of hooks) hook(results);
    return value;
  }
}
