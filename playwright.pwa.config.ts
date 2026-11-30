// The installed-app tests (`npm run e2e:pwa`): a production build, because the service worker
// only registers in one (src/lib/pwa.tsx). Same needs as `npm run e2e`: database, DEMO_LOGIN=true, seed.
import { defineConfig, devices } from "@playwright/test";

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
  },
});
