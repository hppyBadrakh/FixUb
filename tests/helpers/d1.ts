import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getPlatformProxy } from "wrangler";

const MIGRATIONS = join(process.cwd(), "drizzle");

/**
 * An empty local D1 (workerd's SQLite, in memory) with every migration in drizzle/ applied, so a
 * test runs against the same SQL as production. Call `dispose()` when done.
 */
export async function freshDatabase(): Promise<{ d1: D1Database; dispose(): Promise<void> }> {
  const proxy = await getPlatformProxy<{ DB: D1Database }>({ persist: false, remoteBindings: false });
  const d1 = proxy.env.DB;
  const files = readdirSync(MIGRATIONS)
    .filter((f) => f.endsWith(".sql"))
    .sort();
  for (const file of files) {
    const statements = readFileSync(join(MIGRATIONS, file), "utf8")
      .split("--> statement-breakpoint")
      .map((s) => s.trim())
      .filter(Boolean);
    if (statements.length) await d1.batch(statements.map((s) => d1.prepare(s)));
  }
  return { d1, dispose: () => proxy.dispose() };
}
