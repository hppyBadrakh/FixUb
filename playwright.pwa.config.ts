// The installed-app tests (`npm run e2e:pwa`): a production build, because the service worker
// only registers in one (src/lib/pwa.tsx). Same needs as `npm run e2e`: the migrated and seeded local D1 database
// (`npm run db:migrate && npm run db:seed`), DEMO_LOGIN=true, CLOUDFLARE_ENV unset.
import { generateKeyPairSync } from "node:crypto";
import { defineConfig, devices } from "@playwright/test";

/** A throwaway VAPID key pair, so the server offers push (e2e/pwa/push.spec.ts). */
function testVapidKeys() {
  const jwk = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ format: "jwk" });
  const publicKey = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x!, "base64url"), Buffer.from(jwk.y!, "base64url")]).toString("base64url");
  return { VAPID_PUBLIC_KEY: publicKey, VAPID_PRIVATE_KEY: jwk.d! };
}

const baseURL = "http://localhost:3000";

export default defineConfig({
  testDir: "e2e/pwa",
  fullyParallel: false,
  workers: 1,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["github"], ["html", { open: "never", outputFolder: "playwright-report-pwa" }]] : "list",
  outputDir: "test-results-pwa",
  timeout: 120_000,
  expect: { timeout: 30_000 },
  use: { baseURL, trace: "retain-on-failure", screenshot: "only-on-failure", serviceWorkers: "allow" },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: {
    command: "npm run build:next && npx next start -p 3000",
    url: `${baseURL}/login`,
    // Always a fresh production build: a running `npm run dev` has no service worker.
    reuseExistingServer: false,
    timeout: 600_000,
    env: testVapidKeys(),
  },
});
