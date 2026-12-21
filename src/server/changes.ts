import "server-only";
import { eq, sql } from "drizzle-orm";
import type { Db } from "@/db/client";
import { counters } from "@/db/schema";
import type { Writes } from "./atomic";

// "Has anything changed?" The consoles must show everyone's changes within seconds, but reading
// their lists again and again costs thousands of database rows each time, nearly always for
// nothing. So every write that a console shows adds one to a counter, the consoles ask only for
// that number every 15 s (GET /api/v1/changes), and read a list again when its number is behind.
//
//   write:  recordChange(db, w)            in the batch of the action that changed something
//   read:   const [actor, changes] = await Promise.all([getActor(db), lastChange(db)]);
//           return { changes, reports: await loadReports(…) };
//
// Rules:
// - Every action that changes what a console shows calls `recordChange`. Comparing the newest
//   `updated_at` instead would miss what is taken away ("me too", an answer) and the flags.
//   tests/changes.db.test.ts runs every action and fails when one is forgotten.
// - A console answer reads the number BEFORE its rows. A change that lands in between then makes
//   the answer look older than it is, and it is read once more. The other way round it would
//   look up to date without showing the change.
// - It is one number for the whole city. It says that something changed, never what or where, so
//   staff of one organization learn nothing about another's reports from it.

const NAME = "changes";

/** Adds one to the change number, in the same batch as the change itself: both are saved or neither. */
export function recordChange(db: Db, w: Writes): void {
  w.add(
    db
      .insert(counters)
      .values({ name: NAME, value: 1 })
      .onConflictDoUpdate({ target: counters.name, set: { value: sql`${counters.value} + 1` } }),
  );
}

/** The number of the latest change. 0 on a database where nothing has changed yet. */
export async function lastChange(db: Db): Promise<number> {
  const [row] = await db.select({ value: counters.value }).from(counters).where(eq(counters.name, NAME));
  return row?.value ?? 0;
}
