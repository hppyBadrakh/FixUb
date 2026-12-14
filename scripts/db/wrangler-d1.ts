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
 * What a failed wrangler run may show: the exit code, the error codes found in stderr (an
 * allowlist: SQLITE_*, D1_*, wrangler's `[code: N]`), and the first stderr line with everything
 * that could be data masked (quoted text, emails, hex runs, digits), cut short. wrangler's own
 * output can hold real rows and session tokens, so it is never echoed; the SQL file under
 * .wrangler/import/ is there to read.
 */
export function failureSummary(status: number | null, stderr: string): string {
  const text = stderr ?? "";
  const codes = [...new Set(text.match(/\b(?:SQLITE|D1)_[A-Z_]+\b|\[code: \d+\]/g) ?? [])];
  const first = text.split(/\r?\n/).find((l) => l.trim()) ?? "";
  const safe = first
    .replace(/(["'`]).*?\1/g, "<text>")
    .replace(/\S+@\S+/g, "<email>")
    .replace(/\b[0-9a-fA-F]{8,}\b/g, "<hex>")
    .replace(/[A-Za-z0-9_-]{20,}/g, "<long>")
    .replace(/\d+/g, "#")
    .replace(/\s+/g, " ")
    .trim();
  const short = safe.length > 100 ? `${safe.slice(0, 100)}...` : safe;
  return `wrangler failed (exit code ${status ?? "none"})${codes.length ? ` ${codes.join(" ")}` : ""}${short ? `: ${short}` : ""}`;
}

/** The rows of `wrangler d1 execute --json`; on anything else an error that quotes none of the output. */
export function parseD1Rows<T>(stdout: string): T[] {
  try {
    const parsed = JSON.parse(stdout.slice(stdout.indexOf("["))) as { results: T[] }[];
    return parsed[0].results;
  } catch {
    throw new Error(`wrangler returned output that is not the expected JSON (${stdout.length} bytes)`);
  }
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
