// The Content-Security-Policy (src/lib/csp.ts) on a production build: every kind of page loads
// with nothing blocked, the map included (its worker, style, tiles and fonts).
import { expect, test, type Page } from "@playwright/test";
import { signInAs, type DemoUser } from "../helpers";

/** What the policy blocked on this page, from the browser's own violation events. */
async function watchViolations(page: Page) {
  const blocked: string[] = [];
  await page.exposeBinding("__cspBlocked", (_source, what: string) => void blocked.push(what));
  await page.addInitScript(() => {
    document.addEventListener("securitypolicyviolation", (e) => {
      (window as unknown as { __cspBlocked: (s: string) => void }).__cspBlocked(
        `${e.effectiveDirective} blocked ${e.blockedURI || "(inline)"} on ${location.pathname}`,
      );
    });
  });
  page.on("console", (m) => {
    if (m.type() === "error" && m.text().includes("Content Security Policy")) blocked.push(m.text());
  });
  return blocked;
}

async function visit(page: Page, path: string) {
  const res = await page.goto(path);
  expect(res?.status(), path).toBeLessThan(400);
  expect(res?.headers()["content-security-policy"], path).toContain("object-src 'none'");
  await page.waitForLoadState("networkidle");
}

test("the home page and its map load with nothing blocked", async ({ page }) => {
  const blocked = await watchViolations(page);
  await visit(page, "/");
  // The map waits for the first interaction (ReportMap loadOn): a mouse move starts it.
  await page.mouse.move(200, 200);
  await page.mouse.move(220, 240);
  await expect(page.locator(".maplibregl-canvas").first()).toBeVisible();
  await page.waitForLoadState("networkidle");
  await expect(page.locator(".maplibregl-marker").first()).toBeVisible();
  expect(blocked).toEqual([]);
});

test("a script from another origin is blocked, and seen by these tests", async ({ page }) => {
  const blocked = await watchViolations(page);
  await visit(page, "/login");
  await page.evaluate(() => {
    const s = document.createElement("script");
    s.src = "https://evil.example/steal.js";
    document.head.appendChild(s);
  });
  await expect.poll(() => blocked.join("\n")).toContain("evil.example");
});

test("public pages and a report's page load with nothing blocked", async ({ page }) => {
  const blocked = await watchViolations(page);
  const list = (await (await page.request.get("/api/v1/reports")).json()) as { data: { reports: { id: string }[] } };
  for (const path of ["/statistics", "/login", "/privacy", "/terms", `/reports/${list.data.reports[0].id}`]) {
    await visit(page, path);
  }
  expect(blocked).toEqual([]);
});

const signedIn: [DemoUser, string[]][] = [
  ["citizen", ["/my-reports", "/reports/new"]],
  ["roadStaff", ["/staff"]],
  ["admin", ["/admin", "/admin/reports", "/admin/users", "/admin/organizations", "/admin/categories", "/admin/moderation"]],
];

for (const [user, paths] of signedIn) {
  test(`${user}: their pages load with nothing blocked`, async ({ page }) => {
    const blocked = await watchViolations(page);
    await signInAs(page, user);
    for (const path of paths) await visit(page, path);
    if (user === "roadStaff") {
      // A report in the staff console, with its map (loaded as soon as the browser is idle).
      const href = await page.locator('main a[href^="/staff/reports/"]').first().getAttribute("href");
      await visit(page, href!);
      await expect(page.locator(".maplibregl-canvas").first()).toBeVisible();
      await page.waitForLoadState("networkidle");
    }
    expect(blocked).toEqual([]);
  });
}
