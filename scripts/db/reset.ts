// npm run db:reset                     local database: drop everything, re-apply all migrations, re-seed
// npm run db:reset -- --env dev --yes  the same on fixub-dev
// npm run db:reset -- --remote --yes   the same on production (you almost certainly do not want this)
//
// Destroys all data in the chosen database. Only the local one needs no --yes.
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import type { Db } from "../../src/db/client";
import { seedDatabase } from "../../src/db/seed";
import { WRANGLER_FLAGS, main, openDatabase, targetFromArgs, wranglerEnv, type Target } from "./env";

/** Drops every table, including d1_migrations, so the migrations run again from 0000. */
async function dropEverything(db: Db): Promise<void> {
  // sqlite_* and _cf_* belong to SQLite and Cloudflare.
  const rows = await db.all<{ name: string; parent: string | null }>(
    sql`SELECT m.name AS name, f."table" AS parent FROM sqlite_master m
        LEFT JOIN pragma_foreign_key_list(m.name) f
        WHERE m.type = 'table' AND substr(m.name, 1, 7) <> 'sqlite_' AND substr(m.name, 1, 4) <> '_cf_'`,
  );
  const remaining = new Map<string, Set<string>>();
  for (const { name, parent } of rows) {
    const parents = remaining.get(name) ?? new Set<string>();
    if (parent && parent !== name) parents.add(parent);
    remaining.set(name, parents);
  }
  // A table can only be dropped once no other table references it: children go first.
  while (remaining.size > 0) {
    const referenced = new Set([...remaining.values()].flatMap((parents) => [...parents]));
    const leaves = [...remaining.keys()].filter((name) => !referenced.has(name));
    if (leaves.length === 0) throw new Error(`Foreign keys form a cycle among: ${[...remaining.keys()].join(", ")}`);
    for (const name of leaves) {
      await db.run(sql.raw(`DROP TABLE IF EXISTS "${name}"`));
      remaining.delete(name);
    }
  }
}

function applyMigrations(target: Target): void {
  const bin = join(process.cwd(), "node_modules", "wrangler", "bin", "wrangler.js");
  const run = spawnSync(process.execPath, [bin, "d1", "migrations", "apply", "DB", ...WRANGLER_FLAGS[target]], {
    stdio: "inherit",
    env: wranglerEnv(target),
  });
  if (run.status !== 0) throw new Error("wrangler d1 migrations apply failed");
}

void main(async () => {
  const target = targetFromArgs(process.argv);
  if (target !== "local" && !process.argv.includes("--yes")) {
    throw new Error(
      `The ${target} database is not the local one, and db:reset deletes ALL of its data.\n` +
        "If that is what you want, add --yes.",
    );
  }
  // wrangler writes to the same files as the local proxy, so the proxy is closed while it runs.
  const first = await openDatabase(target);
  console.log(`Resetting ${first.label} …`);
  try {
    await dropEverything(first.db);
  } finally {
    await first.dispose();
  }
  applyMigrations(target);
  const second = await openDatabase(target);
  try {
    const n = await seedDatabase(second.db);
    console.log(`Done: migrations applied, ${n.reports} reports seeded.`);
  } finally {
    await second.dispose();
  }
});
