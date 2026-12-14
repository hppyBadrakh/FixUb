import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    // Build output and copied vendor files (present locally after `npm run build`):
    ".open-next/**",
    ".wrangler/**",
    "public/vendor/**",
    // Playwright output, with the traces of a failed run.
    "test-results/**",
    "test-results-pwa/**",
    "playwright-report/**",
    "playwright-report-pwa/**",
  ]),
  {
    // D1 rejects BEGIN/COMMIT, so a `db.transaction()` would fail at run time, not at build time.
    // (src/lib/outbox/store.ts uses IndexedDB's transaction() and is outside these folders.)
    files: ["src/server/**", "src/db/**", "scripts/**"],
    rules: {
      "no-restricted-syntax": [
        "error",
        {
          selector: "CallExpression[callee.property.name='transaction']",
          message: "D1 has no transactions: use atomically() from src/server/atomic.ts",
        },
      ],
    },
  },
]);

export default eslintConfig;
