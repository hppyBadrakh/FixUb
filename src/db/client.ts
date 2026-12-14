// Database client factory. No Next.js imports here, so the CLI scripts (migrate, seed, reset)
// and the tests wrap a D1 binding exactly the way the app does.
//
// In the app, use `withDb()` from `src/server/db.ts`, which takes the binding from the
// Cloudflare context of the current request.
import { drizzle, type DrizzleD1Database } from "drizzle-orm/d1";
import * as schema from "./schema";

export type Db = DrizzleD1Database<typeof schema>;

/**
 * Wraps a D1 binding. There is no connection to open or close: every query is a request to D1.
 * D1 has no interactive transactions (it rejects BEGIN), so writes that must happen together go
 * through `atomically()` in src/server/atomic.ts, never `db.transaction()`.
 */
export function createDb(d1: D1Database): Db {
  return drizzle(d1, { schema });
}
