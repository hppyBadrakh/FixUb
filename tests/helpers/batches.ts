// Races on purpose. An action's atomically() plan reads, then sends its writes as one
// `db.batch()`; this puts someone else's change in between, every time, where two parallel
// calls may just as well run one after the other.
import { DrizzleD1Database } from "drizzle-orm/d1";
import { vi } from "vitest";

const sendBatch = DrizzleD1Database.prototype.batch;

/** A batch that only reads (getActor's, for one) is not the write a race is about. */
const readsOnly = (statements: unknown) =>
  Array.isArray(statements) && statements.every((s) => typeof s?.toSQL === "function" && /^\s*select\b/i.test(s.toSQL().sql));

/**
 * Runs `write` right before the next batch of writes is sent. `writes` counts the batches of
 * writes until `mockRestore()`, the ones `write` sends included: a plan that had to run again
 * shows as one more. Read-only batches pass through, uncounted.
 */
export function beforeNextBatch(write: () => Promise<unknown>) {
  let writes = 0;
  let pending = true;
  const spy = vi.spyOn(DrizzleD1Database.prototype, "batch").mockImplementation(async function (this: unknown, statements) {
    if (!readsOnly(statements)) {
      writes++;
      if (pending) {
        pending = false;
        await write();
      }
    }
    return sendBatch.call(this, statements) as never;
  });
  return {
    get writes() {
      return writes;
    },
    mockRestore: () => spy.mockRestore(),
  };
}
