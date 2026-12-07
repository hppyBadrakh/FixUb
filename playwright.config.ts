// End-to-end tests: a real browser against the real app and database (`npm run e2e`).
// They need what `npm test` needs: DEMO_LOGIN=true and the seed in the local D1 database
// (`npm run db:migrate && npm run db:seed`). `npm run dev` serves that same local database, and
// the teardown cleans it, so leave CLOUDFLARE_ENV unset: `dev` would point at the remote fixub-dev.
import { defineConfig, devices } from "@playwright/test";

// Sign-in only accepts requests from BETTER_AUTH_URL, which is http://localhost:3000 locally and in CI.
const baseURL = "http://localhost:3000";

export default defineConfig({
  testDir: "e2e",
  // The installed-app tests need a production build: playwright.pwa.config.ts.
  testIgnore: ["pwa/**"],
  // One database, shared by every test: run them one after another.
  fullyParallel: false,
  workers: 1,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["github"], ["html", { open: "never" }]] : "list",
  timeout: 120_000,
  // `next dev` compiles a page or a server action the first time it is used, which takes a
  // while on a cold CI machine: give every expectation room for that.
  expect: { timeout: 30_000 },
  globalTeardown: "./e2e/teardown.ts",
  use: { baseURL, trace: "retain-on-failure", screenshot: "only-on-failure" },
  projects: [
    {
      name: "chromium",
      use: {
        ...devices["Desktop Chrome"],
        // A fake camera that needs no permission prompt: reports are camera-only.
        launchOptions: { args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"] },
      },
    },
  ],
  webServer: {
    command: "npm run dev",
    url: `${baseURL}/login`,
    // Locally, a dev server you already have running is used as it is.
    reuseExistingServer: !process.env.CI,
    timeout: 180_000,
  },
});
