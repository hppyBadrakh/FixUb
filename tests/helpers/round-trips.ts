// How many times a request waits for D1. From Ulaanbaatar one round trip costs about 90 ms, far
// more than the SQL in it, so this number is most of an endpoint's response time.

let trips: number | null = null;
let inFlight = 0;
/** Every statement since counting began, with the number of the trip it went on (the first is 1). */
let log: { trip: number; sql: string }[] = [];

/** Queries that run at the same time share one wait; so does everything in one `db.batch()`. */
async function wait<T>(statements: (string | undefined)[], query: () => Promise<T>): Promise<T> {
  if (trips !== null && inFlight === 0) trips++;
  for (const sql of statements) if (trips !== null && sql) log.push({ trip: trips, sql });
  inFlight++;
  try {
    return await query();
  } finally {
    inFlight--;
  }
}

/** Wrapped statement → the real one, which is what `batch()` needs. */
const originals = new WeakMap<object, { statement: D1PreparedStatement; sql: string }>();

function counted(statement: D1PreparedStatement, sql: string): D1PreparedStatement {
  const wrapped = {
    bind: (...values: unknown[]) => counted(statement.bind(...values), sql),
    all: () => wait([sql], () => statement.all()),
    run: () => wait([sql], () => statement.run()),
    first: () => wait([sql], () => statement.first()),
    raw: () => wait([sql], () => statement.raw()),
  } as unknown as D1PreparedStatement;
  originals.set(wrapped, { statement, sql });
  return wrapped;
}

/** The database as the server code gets it (tests/setup.ts): the real one, unless a test is counting. */
export function observed(d1: D1Database | undefined): D1Database | undefined {
  if (!d1 || trips === null) return d1;
  return {
    prepare: (query: string) => counted(d1.prepare(query), query),
    batch: (statements: D1PreparedStatement[]) =>
      wait(
        statements.map((s) => originals.get(s)?.sql),
        () => d1.batch(statements.map((s) => originals.get(s)?.statement ?? s)),
      ),
  } as unknown as D1Database;
}

/** Runs `fn` and counts the round trips to D1 it made one after another. `log` says what each one asked. */
export async function countRoundTrips<T>(fn: () => Promise<T>): Promise<{ result: T; trips: number; log: { trip: number; sql: string }[] }> {
  trips = 0;
  log = [];
  try {
    const result = await fn();
    return { result, trips, log };
  } finally {
    trips = null;
  }
}
