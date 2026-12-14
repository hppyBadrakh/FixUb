// Server-side tests (`npm test`): permissions and rate limiting, run against a real D1 (a local
// one per test file, see tests/setup.ts). See "Tests" in README.md.
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const path = (p: string) => fileURLToPath(new URL(p, import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      "@": path("./src"),
      // Next.js resolves `server-only` itself; outside Next.js it is an empty module.
      "server-only": path("./tests/stubs/server-only.ts"),
    },
  },
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
    setupFiles: ["tests/setup.ts"],
    // Each file starts a workerd process for its own database: one file at a time keeps that to
    // one process at once.
    fileParallelism: false,
    // Generous: starting workerd and applying every migration before a file's first test can be slow
    // on a busy CI runner.
    testTimeout: 120_000,
    hookTimeout: 120_000,
  },
});
