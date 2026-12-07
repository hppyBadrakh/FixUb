// Races on purpose. An action's atomically() plan reads, then sends its writes as one
// `db.batch()`; this puts someone else's change in between, every time, where two parallel
// calls may just as well run one after the other.
import { DrizzleD1Database } from "drizzle-orm/d1";
import { vi } from "vitest";

const sendBatch = DrizzleD1Database.prototype.batch;

/**
 * Runs `write` right before the next `db.batch()` is sent. The returned spy counts every batch
 * until `mockRestore()`, the ones `write` sends included: a plan that had to run again shows as
 * one batch more.
 */
export function beforeNextBatch(write: () => Promise<unknown>) {
  return vi.spyOn(DrizzleD1Database.prototype, "batch").mockImplementationOnce(async function (this: unknown, statements) {
    await write();
    return sendBatch.call(this, statements) as never;
  });
}
