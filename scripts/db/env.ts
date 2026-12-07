// Shared setup for the db:* scripts: which D1 database to work on, and how to open it.
//
//   (no flag)    local     the simulated database in .wrangler/state, the one `next dev` uses
//   --env dev    dev       fixub-dev, the remote development database
//   --remote     production  fixub, the live database
//
// The target names match the wrangler flags the package scripts use for migrations, so one
// command line picks the same database for `db:migrate*`, `db:seed`, `db:reset` and `db:go-live`.
import { readFileSync, rmSync, writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getPlatformProxy } from "wrangler";
import { createDb, type Db } from "../../src/db/client";

export type Target = "local" | "dev" | "production";

/** The wrangler flags that select a target, for `wrangler d1 …` commands. */
export const WRANGLER_FLAGS: Record<Target, string[]> = {
  local: ["--local"],
  dev: ["--env", "dev", "--remote"],
  production: ["--remote"],
};

export function targetFromArgs(argv: string[]): Target {
  const envName = argv.indexOf("--env");
  if (envName !== -1 && argv[envName + 1] === "dev") return "dev";
  if (argv.includes("--remote")) return "production";
  return "local";
}

export interface OpenDatabase {
  db: Db;
  label: string;
  dispose(): Promise<void>;
}

/** wrangler.jsonc has comments; the file has no `//` inside a string, so whole-line comments are all there are. */
function productionBinding(): { database_name: string; database_id: string } {
  const text = readFileSync("wrangler.jsonc", "utf8").replace(/^\s*\/\/.*$/gm, "");
  return (JSON.parse(text) as { d1_databases: { database_name: string; database_id: string }[] }).d1_databases[0];
}

/**
 * wrangler reads CLOUDFLARE_ENV when it is given no environment, so a shell that exports
 * `CLOUDFLARE_ENV=dev` would turn "local" or "production" into the remote fixub-dev. The target
 * is only what the command line said (`targetFromArgs`): for local and production the variable
 * is ignored, by removing it while wrangler reads the config. `--env dev` passes the name
 * explicitly, which wins over the variable. Scripts that start wrangler use `wranglerEnv()`.
 */
export function wranglerEnv(target: Target): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.CLOUDFLARE_ENV;
  return target === "dev" ? { ...env, CLOUDFLARE_ENV: "dev" } : env;
}

async function withoutCloudflareEnv<T>(target: Target, open: () => Promise<T>): Promise<T> {
  const saved = process.env.CLOUDFLARE_ENV;
  if (target !== "dev") delete process.env.CLOUDFLARE_ENV;
  try {
    return await open();
  } finally {
    if (saved === undefined) delete process.env.CLOUDFLARE_ENV;
    else process.env.CLOUDFLARE_ENV = saved;
  }
}

export async function openDatabase(target: Target): Promise<OpenDatabase> {
  if (target === "local") {
    const proxy = await withoutCloudflareEnv(target, () =>
      getPlatformProxy<{ DB: D1Database }>({ persist: true, remoteBindings: false }),
    );
    return {
      db: createDb(proxy.env.DB),
      label: "local D1 (.wrangler/state)",
      dispose: () => proxy.dispose(),
    };
  }
  if (target === "dev") {
    // wrangler.jsonc marks the dev binding `remote`, so this talks to the real fixub-dev.
    const proxy = await getPlatformProxy<{ DB: D1Database }>({ environment: "dev" });
    return { db: createDb(proxy.env.DB), label: "fixub-dev (remote D1)", dispose: () => proxy.dispose() };
  }
  // The top-level binding is local on purpose (so `wrangler dev` never touches production by
  // accident). A scratch config with only the DB binding, marked remote, is how a script reaches it.
  const binding = productionBinding();
  const dir = mkdtempSync(join(tmpdir(), "fixub-prod-"));
  const configPath = join(dir, "wrangler.json");
  writeFileSync(
    configPath,
    JSON.stringify({
      name: "fixub-db-script",
      compatibility_date: "2026-11-01",
      d1_databases: [{ binding: "DB", ...binding, remote: true }],
    }),
  );
  const proxy = await withoutCloudflareEnv(target, () =>
    getPlatformProxy<{ DB: D1Database }>({ configPath, remoteBindings: true }),
  );
  return {
    db: createDb(proxy.env.DB),
    label: `${binding.database_name} (PRODUCTION, remote D1)`,
    dispose: async () => {
      await proxy.dispose();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** Runs a script body and exits non-zero with a readable message on failure. */
export async function main(fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (err) {
    const e = err as { message?: string; cause?: { message?: string } };
    console.error(`\nFailed: ${e.message ?? String(err)}`);
    if (e.cause?.message) console.error(`Cause: ${e.cause.message}`);
    process.exitCode = 1;
  }
}
