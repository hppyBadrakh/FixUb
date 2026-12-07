// Copies a Neon (Postgres) branch into a Cloudflare D1 database, through a SQL file you can read
// before it runs.
//
//   npm run db:import-neon -- --from DEV_A_DATABASE_URL --to local|dev|production [--replace]
//
// --from names an environment variable that holds the Neon URL (.env.neon-branches is loaded if
// it exists). --to picks the wrangler target: local (the simulated database in .wrangler/),
// dev (`--env dev --remote`, fixub-dev) or production (`--remote`, fixub).
//
// The file goes to .wrangler/import/ and holds real user data, including session tokens: it is
// git-ignored and must not be shared. D1 runs the file as one transaction, so a failure leaves
// the target as it was. Afterwards the row counts of both sides are compared and the script
// exits 1 on any difference. Neon is only ever read.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Pool } from "@neondatabase/serverless";
import {
  TABLE_ORDER,
  counterValue,
  orderReports,
  sourceSelect,
  toD1Row,
  toSqlFile,
  type SqlValue,
  type TableName,
} from "./neon-transform";

const TARGETS = {
  local: ["--local"],
  dev: ["--env", "dev", "--remote"],
  production: ["--remote"],
} as const;
type Target = keyof typeof TARGETS;

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? undefined : process.argv[i + 1];
}

function wrangler(args: string[]): string {
  const bin = join(process.cwd(), "node_modules", "wrangler", "bin", "wrangler.js");
  const run = spawnSync(process.execPath, [bin, "d1", "execute", "DB", ...args], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (run.status !== 0) throw new Error(`wrangler failed:\n${run.stdout}\n${run.stderr}`);
  return run.stdout;
}

/** One SELECT against D1 through wrangler; the result rows. */
function d1Query(target: Target, sql: string): Record<string, number>[] {
  const out = wrangler([...TARGETS[target], "--json", "--command", sql]);
  const parsed = JSON.parse(out.slice(out.indexOf("["))) as { results: Record<string, number>[] }[];
  return parsed[0].results;
}

function d1Counts(target: Target): { tables: Record<string, number>; counter: number } {
  // Scalar subqueries in one row: D1 allows only a few terms in a UNION.
  const sql =
    "SELECT " +
    TABLE_ORDER.map((t) => `(SELECT count(*) FROM ${t}) AS ${t}`).join(", ") +
    ", (SELECT value FROM counters WHERE name = 'report_ref') AS counter";
  const row = d1Query(target, sql)[0];
  const { counter, ...tables } = row;
  return { tables, counter };
}

async function main() {
  const from = arg("from");
  const to = arg("to") as Target | undefined;
  const replace = process.argv.includes("--replace");
  if (!from || !to || !(to in TARGETS)) {
    console.error("Usage: npm run db:import-neon -- --from <ENV_NAME> --to local|dev|production [--replace]");
    process.exit(2);
  }
  if (existsSync(".env.neon-branches")) process.loadEnvFile(".env.neon-branches");
  const url = process.env[from];
  if (!url) throw new Error(`${from} is not set (looked in the environment and .env.neon-branches)`);
  const u = new URL(url);
  console.log(`From ${decodeURIComponent(u.username)}@${u.host}${u.pathname} to ${to}${replace ? " (replacing)" : ""}`);

  const pool = new Pool({ connectionString: url });
  const rows: Partial<Record<TableName, Record<string, SqlValue>[]>> = {};
  const neonCounts: Record<string, number> = {};
  let counter: number;
  // Every read goes through one client in one REPEATABLE READ transaction, so the tables, the
  // photo check and the counts they are verified against are the same snapshot. Without it a
  // report created mid-copy could appear in one table and not in another.
  const client = await pool.connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const present = new Set(
      (await client.query(`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'`)).rows.map(
        (r) => r.table_name as string,
      ),
    );
    if (present.has("photo_blobs")) {
      const blobs = await client.query(`SELECT count(*)::int AS n FROM photo_blobs`);
      if (blobs.rows[0].n > 0) {
        throw new Error(`photo_blobs has ${blobs.rows[0].n} rows: photos in the database are not copied, they belong in R2.`);
      }
    }
    for (const table of TABLE_ORDER) {
      if (!present.has(table)) {
        console.log(`Note: ${table} does not exist in Neon; treated as empty.`);
        rows[table] = [];
      } else {
        const result = await client.query(sourceSelect(table));
        const converted = result.rows.map((r) => toD1Row(table, r));
        rows[table] = table === "reports" ? orderReports(converted as never[]) : converted;
      }
      // Counted from the rows just read, i.e. from the snapshot, never from a second query.
      neonCounts[table] = rows[table]!.length;
    }
    // A sequence is not transactional: this is its value now, which can be newer than the
    // snapshot (reports created after it began) but never older. The counter may therefore
    // skip a number, and is never below the highest copied reference, so no reference is reused.
    const seq = await client.query(`SELECT last_value, is_called FROM report_ref_seq`);
    counter = counterValue(seq.rows[0]);
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
    await pool.end();
  }

  const before = d1Counts(to);
  const filled = Object.entries(before.tables).filter(([, n]) => n > 0);
  if (filled.length && !replace) {
    throw new Error(
      `The ${to} database is not empty (${filled.map(([t, n]) => `${t}: ${n}`).join(", ")}). Use --replace to overwrite it.`,
    );
  }

  mkdirSync(join(".wrangler", "import"), { recursive: true });
  const file = join(".wrangler", "import", `${to}-${new Date().toISOString().replace(/[:.]/g, "-")}.sql`);
  writeFileSync(file, toSqlFile(rows, counter, { replace }));
  console.log(`Wrote ${file}; loading it...`);
  wrangler([...TARGETS[to], "--file", file, "--yes"]);

  const after = d1Counts(to);
  const lines = [["table", "neon", "d1", "ok"]];
  let failed = false;
  for (const table of TABLE_ORDER) {
    const ok = neonCounts[table] === after.tables[table];
    failed ||= !ok;
    lines.push([table, String(neonCounts[table]), String(after.tables[table]), ok ? "yes" : "NO"]);
  }
  const counterOk = counter === after.counter;
  failed ||= !counterOk;
  lines.push(["counter report_ref", String(counter), String(after.counter), counterOk ? "yes" : "NO"]);
  const width = lines[0].map((_, i) => Math.max(...lines.map((l) => l[i].length)));
  for (const l of lines) console.log(l.map((c, i) => c.padEnd(width[i])).join("  "));
  if (failed) {
    console.error("\nCounts differ.");
    process.exit(1);
  }
  console.log("\nAll counts match.");
}

main().catch((err) => {
  console.error(`\nFailed: ${(err as Error).message}`);
  process.exit(1);
});
