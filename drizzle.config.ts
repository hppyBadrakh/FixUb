import { defineConfig } from "drizzle-kit";

// Used by `npm run db:generate` only, which compares src/db/schema.ts with the snapshots in
// drizzle/meta and needs no database. Migrations are applied by `wrangler d1 migrations apply`.
export default defineConfig({
  dialect: "sqlite",
  schema: "./src/db/schema.ts",
  out: "./drizzle",
  strict: true,
  verbose: true,
});
