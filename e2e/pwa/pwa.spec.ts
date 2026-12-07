// FixUB as an installed app: installable, readable offline, and nothing personal left behind.
import { expect, test, type Page } from "@playwright/test";
import { signInAs } from "../helpers";

/** Loads a page and waits until the service worker controls it (the first visit installs it). */
async function underServiceWorker(page: Page, path: string) {
  await page.goto(path);
  await page.evaluate(() => navigator.serviceWorker.ready);
  if (!(await page.evaluate(() => !!navigator.serviceWorker.controller))) await page.reload();
  await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);
}

/** Waits until the service worker has saved an answer whose address contains `part`. */
async function saved(page: Page, part: string) {
  await expect
    .poll(
      () =>
        page.evaluate(async (p) => {
          for (const key of await caches.keys()) {
            for (const req of await (await caches.open(key)).keys()) if (req.url.includes(p)) return true;
          }
          return false;
        }, part),
      { message: `saved: ${part}` },
    )
    .toBe(true);
}

test.beforeEach(async ({ context }) => {
  await context.addInitScript(() => window.localStorage.setItem("fixub-lang", "en"));
});

test("Chrome sees nothing in the way of installing it", async ({ page, context }) => {
  await underServiceWorker(page, "/");
  const cdp = await context.newCDPSession(page);
  const { installabilityErrors } = (await cdp.send("Page.getInstallabilityErrors")) as { installabilityErrors: { errorId: string }[] };
  expect(installabilityErrors.map((e) => e.errorId)).toEqual([]);

  const manifest = await (await page.request.get("/manifest.webmanifest")).json();
  expect(manifest.screenshots?.length).toBeGreaterThanOrEqual(2);
  for (const shot of manifest.screenshots) expect((await page.request.get(shot.src)).status(), shot.src).toBe(200);
});

test("offline: a visited page still shows its data, marked as saved; an unvisited one shows the offline page", async ({ page, context }) => {
  await underServiceWorker(page, "/statistics");
  await expect(page.getByText("Open reports", { exact: true })).toBeVisible();
  // The very first page: saved when the worker took over, and its data read again through it.
  await saved(page, "/statistics");
  await saved(page, "/api/v1/statistics");

  await context.setOffline(true);
  await page.reload();
  await expect(page.getByRole("heading", { name: "Statistics", level: 1 })).toBeVisible();
  await expect(page.getByText("You're offline")).toBeVisible();
  await expect(page.getByText(/Showing what this phone saved at/)).toBeVisible();

  await page.goto("/terms");
  await expect(page.getByRole("heading", { name: "You're offline" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Try again" })).toBeVisible();
  await context.setOffline(false);
});

test("signed in: your own reports are readable offline, and signing out deletes them from the phone", async ({ page, context }) => {
  await signInAs(page, "citizen");
  await underServiceWorker(page, "/my-reports");
  const firstOfMine = () => page.getByRole("region", { name: "All my reports" }).getByRole("listitem").first();
  await expect(firstOfMine()).toBeVisible();
  const card = (await firstOfMine().textContent())!.trim();
  await saved(page, "/my-reports");
  await saved(page, "/api/v1/reports?mine=1");
  await saved(page, "/api/v1/me");

  await context.setOffline(true);
  await page.reload();
  await expect(firstOfMine()).toHaveText(card);
  await expect(page.getByText("You're offline")).toBeVisible();
  await context.setOffline(false);

  /** What the private caches hold: addresses, and who /api/v1/me says is signed in. */
  const kept = () =>
    page.evaluate(async () => {
      const urls: string[] = [];
      let user: unknown = "none";
      for (const key of await caches.keys()) {
        if (!key.startsWith("fixub-private-") && !key.startsWith("fixub-photos-")) continue;
        const cache = await caches.open(key);
        for (const req of await cache.keys()) {
          const url = new URL(req.url);
          urls.push(url.pathname + url.search);
          if (url.pathname === "/api/v1/me") user = ((await (await cache.match(req))!.json()) as { data: { user: unknown } }).data.user;
        }
      }
      return { urls, user };
    });
  expect((await kept()).urls).toContain("/api/v1/reports?mine=1");

  await page.goto("/login");
  await page.getByRole("button", { name: "Sign out" }).click();
  // Nothing of theirs is left; at most the "nobody is signed in" answer the app needs to start offline.
  await expect.poll(async () => (await kept()).urls.filter((u) => u !== "/api/v1/me")).toEqual([]);
  expect([null, "none"]).toContain((await kept()).user);

  // Offline again: the page no longer has anyone's reports to show.
  await context.setOffline(true);
  await page.goto("/my-reports");
  await expect(page.getByRole("region", { name: "All my reports" })).toHaveCount(0);
  await context.setOffline(false);
});

test("the service worker stores nothing for the consoles, sign-in or writes", async ({ page }) => {
  await signInAs(page, "admin");
  await underServiceWorker(page, "/admin");
  await expect(page.getByRole("heading", { name: "Operations overview" })).toBeVisible();
  const stored = await page.evaluate(async () => {
    const urls: string[] = [];
    for (const key of await caches.keys()) {
      if (!key.startsWith("fixub-private-") && !key.startsWith("fixub-data-")) continue;
      for (const req of await (await caches.open(key)).keys()) urls.push(new URL(req.url).pathname);
    }
    return urls;
  });
  expect(stored.filter((u) => u.startsWith("/api/v1/admin") || u.startsWith("/api/v1/staff") || u.startsWith("/api/auth"))).toEqual([]);
});

test("a new version waits for the person, and the notice reloads into it", async ({ page }) => {
  await underServiceWorker(page, "/statistics");

  // Pretend a deploy happened. The browser's own check for a new sw.js can't be intercepted, so
  // register the same file under a new address, which the browser also treats as a new version.
  await page.evaluate(() => navigator.serviceWorker.register("/sw.js?deploy=2", { scope: "/" }));

  // It waits: the page is still run by the old version, and says a new one is ready.
  await expect(page.getByText("A new version of FixUB is ready.")).toBeVisible();
  expect(await page.evaluate(() => navigator.serviceWorker.controller!.scriptURL)).not.toContain("deploy=2");

  await page.getByRole("button", { name: "Reload" }).click();
  await page.waitForEvent("load");
  await expect.poll(() => page.evaluate(() => navigator.serviceWorker.controller?.scriptURL ?? "")).toContain("deploy=2");
});

test("on an iPhone, the menu explains how to add FixUB to the Home Screen", async ({ browser }) => {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    userAgent:
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
  });
  await context.addInitScript(() => window.localStorage.setItem("fixub-lang", "en"));
  const page = await context.newPage();
  await page.goto("/statistics");
  await page.getByRole("button", { name: "Menu" }).click();
  await page.getByRole("button", { name: "Install the app" }).click();
  const help = page.getByRole("dialog", { name: "Add to Home Screen" });
  await expect(help).toBeVisible();
  await expect(help.getByText("Tap the Share button at the bottom.")).toBeVisible();
  await context.close();
});
