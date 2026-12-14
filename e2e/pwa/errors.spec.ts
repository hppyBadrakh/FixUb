// What a visitor sees when something goes wrong, on a production build: the site's own 404
// page, and browser errors reported to the server's logs (src/lib/client-errors.ts).
import { expect, test } from "@playwright/test";

test("an unknown address gets the site's 404 page, with a 404 status", async ({ page }) => {
  const res = await page.goto("/no-such-page");
  expect(res?.status()).toBe(404);
  await expect(page.getByRole("heading", { level: 1, name: "Хуудас олдсонгүй" })).toBeVisible();
  await page.getByRole("link", { name: /Back to the map/ }).click();
  await expect(page).toHaveURL("/");
});

test("an error nothing caught is reported once to /api/client-error", async ({ page }) => {
  // Playwright can't read a beacon's body, so keep a copy of what the page sends (and still send it).
  await page.addInitScript(() => {
    const sent: string[] = ((window as unknown as { __beacons: string[] }).__beacons = []);
    const original = navigator.sendBeacon.bind(navigator);
    navigator.sendBeacon = (url, data) => {
      if (String(url).endsWith("/api/client-error") && data instanceof Blob) void data.text().then((t) => sent.push(t));
      return original(url, data);
    };
  });
  const delivered: number[] = [];
  page.on("requestfinished", (r) => {
    if (r.url().endsWith("/api/client-error")) void r.response().then((res) => delivered.push(res?.status() ?? 0));
  });
  await page.goto("/statistics");
  await page.evaluate(() => {
    // The same error twice: reported once.
    for (let i = 0; i < 2; i++) setTimeout(() => { throw new Error("e2e: thrown on purpose"); });
  });
  const sent = () => page.evaluate(() => (window as unknown as { __beacons: string[] }).__beacons);
  await expect.poll(async () => (await sent()).length).toBe(1);
  expect(JSON.parse((await sent())[0])).toMatchObject({ kind: "error", message: "Error: e2e: thrown on purpose", page: "/statistics" });
  await expect.poll(() => delivered).toEqual([204]);
  await page.waitForTimeout(500);
  expect(await sent()).toHaveLength(1);
});
