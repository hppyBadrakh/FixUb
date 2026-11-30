// A report made with no connection is kept on the phone (photo included) and sent by itself when
// the connection returns (src/lib/outbox). Playwright's offline switch stops all network from the
// browser, like airplane mode; Chromium runs with a fake camera (see playwright.config.ts).
//
// The service worker is off in `npm run dev`, so this tests the outbox and not the offline page.
import { expect, test } from "@playwright/test";
import { signInAs } from "./helpers";

const DESCRIPTION = `E2E: an offline pothole, kept on the phone and sent later (${Date.now().toString(36)}).`;

test("a report made offline is kept on the phone and sent when the connection returns", async ({ browser }) => {
  test.setTimeout(180_000);
  const context = await browser.newContext({ permissions: ["camera"] });
  await context.addInitScript(() => window.localStorage.setItem("fixub-lang", "en"));
  const page = await context.newPage();
  await signInAs(page, "citizen");
  await page.goto("/reports/new");

  // The page is open and the camera running; then the connection goes.
  await expect.poll(() => page.locator("video").evaluate((v) => (v as HTMLVideoElement).videoWidth), { timeout: 20_000 }).toBeGreaterThan(0);
  await context.setOffline(true);

  // 1. The photo can't be uploaded: it stays on the phone, and shows from there.
  await page.getByRole("button", { name: "Take photo", exact: true }).click();
  await expect(page.getByText("Photo saved on your phone")).toBeVisible();
  await expect(page.locator('img[src^="blob:"]').first()).toBeVisible();
  await page.getByRole("button", { name: "Continue" }).click();

  // 2. Category. 3. Location through the place search (the map can't load offline).
  await page.locator('input[name="category"][value="roads"]').check({ force: true });
  await page.locator('input[name="subcategory"]').first().check({ force: true });
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByLabel("Search a street or place").fill("Zaisan");
  await page.getByRole("button", { name: "Zaisan" }).click();
  await page.getByRole("button", { name: "Continue" }).click();
  if (await page.getByRole("heading", { name: "Is it one of these?" }).isVisible()) {
    await page.getByRole("button", { name: "Continue" }).click();
  }

  // 4. Description. 5. Submit: nothing can be sent, so it is saved on the phone.
  await page.getByLabel("What's wrong?").fill(DESCRIPTION);
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByRole("button", { name: "Submit report" }).click();
  await expect(page.getByRole("heading", { name: "Saved on your phone" })).toBeVisible();

  // The connection returns: the photo is uploaded, the report is filed, and the person is told.
  await context.setOffline(false);
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect(page.getByText("Your waiting report was sent")).toBeVisible({ timeout: 60_000 });

  // It is a real, public report now, and nothing is left waiting.
  await expect
    .poll(async () => JSON.stringify(((await (await page.request.get("/api/v1/reports")).json()) as { data: unknown }).data), { timeout: 30_000 })
    .toContain(DESCRIPTION);
  await page.goto("/my-reports");
  await expect(page.getByRole("heading", { name: "My reports", level: 1 })).toBeVisible();
  await expect(page.getByRole("heading", { name: /Waiting to send/ })).toHaveCount(0);
  await context.close();
});
