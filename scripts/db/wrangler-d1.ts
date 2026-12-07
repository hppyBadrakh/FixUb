// Runs `wrangler d1 execute` for db:import-neon, kept apart from that script so a test can
// check what it spawns and what it prints on failure without running wrangler.
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { WRANGLER_FLAGS, wranglerEnv, type Target } from "./env";

export type Spawn = (command: string, args: string[], options: { encoding: "utf8"; maxBuffer: number; env: NodeJS.ProcessEnv }) => {
  status: number | null;
  stdout: string;
  stderr: string;
};

/**
 * What a failed wrangler run may show: the exit code and the start of its first stderr line,
 * without quoted text (SQL, values) and cut short. wrangler's own output can hold real rows and
 * session tokens, so it is never echoed whole; the SQL file under .wrangler/import/ is there to read.
 */
export function failureSummary(status: number | null, stderr: string): string {
  const first = (stderr ?? "").split(/\r?\n/).find((l) => l.trim()) ?? "";
  const safe = first.replace(/(["'`]).*?\1/g, "<text>").replace(/\s+/g, " ").trim();
  const short = safe.length > 100 ? `${safe.slice(0, 100)}...` : safe;
  return `wrangler failed (exit code ${status ?? "none"})${short ? `: ${short}` : ""}`;
}

/** `wrangler d1 execute DB <target flags> ...args`; stdout. The child gets `wranglerEnv(target)`. */
export function executeD1(target: Target, args: string[], spawn: Spawn = spawnSync as Spawn): string {
  const bin = join(process.cwd(), "node_modules", "wrangler", "bin", "wrangler.js");
  const run = spawn(process.execPath, [bin, "d1", "execute", "DB", ...WRANGLER_FLAGS[target], ...args], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    env: wranglerEnv(target),
  });
  if (run.status !== 0) throw new Error(failureSummary(run.status, run.stderr));
  return run.stdout;
}
