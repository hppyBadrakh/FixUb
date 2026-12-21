// Runs before every test file: gives the file a local D1 of its own, with every
// migration applied and the sample data loaded, and replaces the things the server code takes from outside: `headers()` of
// the live Next.js request, and the Cloudflare bindings (the database `DB` and the R2 bucket
// `PHOTOS`).
import { existsSync } from "node:fs";
import { afterAll, beforeAll, vi } from "vitest";
import { createDb } from "../src/db/client";
import { seedDatabase } from "../src/db/seed";
import { freshDatabase } from "./helpers/d1";
import { requestHeaders } from "./helpers/request";
import { observed } from "./helpers/round-trips";

// Variables that are already set (CI) win over the file.
if (existsSync(".env.local")) process.loadEnvFile(".env.local");

// What the sign-in tests need, for when neither CI nor .env.local sets it.
const defaults = {
  BETTER_AUTH_SECRET: "test-only-secret-not-used-anywhere-else-0123456789",
  BETTER_AUTH_URL: "http://localhost:3000",
  DEMO_LOGIN: "true",
};
for (const [name, value] of Object.entries(defaults)) process.env[name] ||= value;

// Filled in beforeAll; the mock below reads it when the server code asks for the bindings.
const database = vi.hoisted(() => ({ d1: undefined as D1Database | undefined }));

let dispose: (() => Promise<void>) | undefined;
beforeAll(async () => {
  const fresh = await freshDatabase();
  database.d1 = fresh.d1;
  await seedDatabase(createDb(fresh.d1));
  dispose = fresh.dispose;
});
afterAll(() => dispose?.());

vi.mock("next/headers", () => ({ headers: async () => requestHeaders() }));

// The bucket is an in-memory stand-in, so photo tests need no Cloudflare account. It is looked
// up per call: importing it while this mock is being made would load src/server/photos.ts
// halfway through, and that module would get the real (throwing) getCloudflareContext.
vi.mock("@opennextjs/cloudflare", () => ({
  getCloudflareContext: async () => {
    const { fakeBucket, r2 } = await import("./helpers/photos");
    return { env: { DB: observed(database.d1), ...(r2.bound ? { PHOTOS: fakeBucket } : {}) } };
  },
}));
