import "server-only";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { createDb, type Db } from "@/db/client";
import { AppError } from "./errors";

export type { Db } from "@/db/client";

/**
 * Runs `fn` with the database of this request: the D1 binding `DB` (wrangler.jsonc).
 *
 *   const rows = await withDb((db) => db.select().from(reports));
 *
 * The binding only exists while a request is being handled, so it is read here, at call time.
 * Call `withDb` once per route handler / server action and pass `db` down. There is nothing to
 * close afterwards.
 */
export async function withDb<T>(fn: (db: Db) => Promise<T>): Promise<T> {
  const { env } = await getCloudflareContext({ async: true });
  // Typed as always present, but a Worker deployed without the binding has none.
  const d1 = (env as Partial<CloudflareEnv>).DB;
  if (!d1) throw new AppError("not_configured", "This Worker has no D1 binding DB. See wrangler.jsonc.");
  return fn(createDb(d1));
}
