// How many times a request waits for D1. From Ulaanbaatar one round trip costs about 90 ms, far
// more than the SQL in it, so this number is most of an endpoint's response time.

let trips: number | null = null;
let inFlight = 0;

/** Queries that run at the same time share one wait; so does everything in one `db.batch()`. */
async function wait<T>(query: () => Promise<T>): Promise<T> {
  if (trips !== null && inFlight === 0) trips++;
  inFlight++;
  try {
    return await query();
  } finally {
    inFlight--;
  }
}

/** Wrapped statement → the real one, which is what `batch()` needs. */
const originals = new WeakMap<object, D1PreparedStatement>();

function counted(statement: D1PreparedStatement): D1PreparedStatement {
  const wrapped = {
    bind: (...values: unknown[]) => counted(statement.bind(...values)),
    all: () => wait(() => statement.all()),
    run: () => wait(() => statement.run()),
    first: () => wait(() => statement.first()),
    raw: () => wait(() => statement.raw()),
  } as unknown as D1PreparedStatement;
  originals.set(wrapped, statement);
  return wrapped;
}

/** The database as the server code gets it (tests/setup.ts): the real one, unless a test is counting. */
export function observed(d1: D1Database | undefined): D1Database | undefined {
  if (!d1 || trips === null) return d1;
  return {
    prepare: (query: string) => counted(d1.prepare(query)),
    batch: (statements: D1PreparedStatement[]) => wait(() => d1.batch(statements.map((s) => originals.get(s) ?? s))),
  } as unknown as D1Database;
}

/** Runs `fn` and counts the round trips to D1 it made one after another. */
export async function countRoundTrips<T>(fn: () => Promise<T>): Promise<{ result: T; trips: number }> {
  trips = 0;
  try {
    const result = await fn();
    return { result, trips };
  } finally {
    trips = null;
  }
}
