// Push notifications in the browser: the switch subscribes this browser and the server saves the
// device, a push message becomes a notification, and signing out turns it off again.
//
// Two things a test browser can't do, so they are stood in for:
// - Subscribing: Chromium without Google's keys has no push service, and Playwright's contexts are
//   incognito, where Chrome has no Push API. `fakePushService` replaces subscribe/getSubscription
//   with a subscription that has real keys and a push.example.test address.
// - Receiving: the message is handed to the service worker through Chrome's DevTools protocol, as
//   the push service would. Sending and encryption are tested in tests/push.db.test.ts; the real
//   trip through Google or Apple can only be tried on the deployed site with a phone.
import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { signInAs } from "../helpers";

// The full Chromium: the headless shell reports notification permission as denied even when granted.
test.use({ channel: "chromium" });

async function fakePushService(context: BrowserContext) {
  await context.addInitScript(() => {
    const KEY = "fake-push-subscription";
    type Saved = {
      endpoint: string;
      p256dh: string;
      auth: string;
      serverKey: number[];
    };
    const b64url = (bytes: Uint8Array) =>
      btoa(String.fromCharCode(...bytes))
        .replace(/\+/g, "-")
        .replace(/\//g, "_")
        .replace(/=+$/, "");
    const make = (s: Saved) => ({
      endpoint: s.endpoint,
      options: {
        userVisibleOnly: true,
        applicationServerKey: new Uint8Array(s.serverKey).buffer,
      },
      toJSON: () => ({
        endpoint: s.endpoint,
        keys: { p256dh: s.p256dh, auth: s.auth },
      }),
      unsubscribe: async () => (localStorage.removeItem(KEY), true),
    });
    PushManager.prototype.getSubscription = async function () {
      const s = localStorage.getItem(KEY);
      return (s ? make(JSON.parse(s)) : null) as unknown as PushSubscription;
    };
    PushManager.prototype.subscribe = async function (
      options?: PushSubscriptionOptionsInit,
    ) {
      const pair = (await crypto.subtle.generateKey(
        { name: "ECDH", namedCurve: "P-256" },
        true,
        ["deriveBits"],
      )) as CryptoKeyPair;
      const saved: Saved = {
        endpoint: `https://push.example.test/e2e/${crypto.randomUUID()}`,
        p256dh: b64url(
          new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)),
        ),
        auth: b64url(crypto.getRandomValues(new Uint8Array(16))),
        serverKey: [
          ...new Uint8Array(options!.applicationServerKey as ArrayBuffer),
        ],
      };
      localStorage.setItem(KEY, JSON.stringify(saved));
      return make(saved) as unknown as PushSubscription;
    };
  });
}

async function underServiceWorker(page: Page, path: string) {
  await page.goto(path);
  await page.evaluate(() => navigator.serviceWorker.ready);
  if (!(await page.evaluate(() => !!navigator.serviceWorker.controller)))
    await page.reload();
  await expect
    .poll(() => page.evaluate(() => !!navigator.serviceWorker.controller))
    .toBe(true);
}

const subscription = (page: Page) =>
  page.evaluate(
    async () =>
      (
        await (
          await navigator.serviceWorker.ready
        ).pushManager.getSubscription()
      )?.endpoint ?? null,
  );

test.beforeEach(async ({ context }) => {
  await context.addInitScript(() =>
    window.localStorage.setItem("fixub-lang", "en"),
  );
  await context.grantPermissions(["notifications"]);
  await fakePushService(context);
});

test("push: the switch turns it on, a message shows as a notification, and signing out turns it off", async ({
  page,
  context,
}) => {
  await signInAs(page, "citizen");
  await underServiceWorker(page, "/login");

  // A wide screen has no menu sheet: the account page carries the switch.
  const toggle = page.getByRole("switch", {
    name: "Notifications on this device",
  });
  await expect(toggle).toHaveAttribute("aria-checked", "false");
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-checked", "true");
  expect(await subscription(page)).toMatch(/^https:\/\/push\.example\.test\//);

  // A push message, as the push service would deliver it.
  const cdp = await context.newCDPSession(page);
  const registrationId = new Promise<string>((resolve) =>
    cdp.on(
      "ServiceWorker.workerRegistrationUpdated",
      ({
        registrations,
      }: {
        registrations: { registrationId: string; isDeleted: boolean }[];
      }) => {
        const live = registrations.find((r) => !r.isDeleted);
        if (live) resolve(live.registrationId);
      },
    ),
  );
  await cdp.send("ServiceWorker.enable");
  const message = {
    title: "FixUB",
    body: "Your report FX-TEST is now: resolved",
    url: "/reports/abc",
    tag: "report-abc",
  };
  const origin = new URL(page.url()).origin;
  const id = await registrationId;
  // Deliver again until the notification shows: a message sent while the worker is still starting
  // is dropped by Chromium. The tag makes a repeat replace the notification, so one is left.
  await expect
    .poll(
      async () => {
        await cdp
          .send("ServiceWorker.deliverPushMessage", {
            origin,
            registrationId: id,
            data: JSON.stringify(message),
          })
          .catch(() => undefined);
        return page.evaluate(async () =>
          (await (await navigator.serviceWorker.ready).getNotifications()).map(
            (n) => ({
              title: n.title,
              body: n.body,
              tag: n.tag,
              url: n.data?.url,
            }),
          ),
        );
      },
      { timeout: 30_000, intervals: [500, 1000, 2000] },
    )
    .toEqual([
      {
        title: "FixUB",
        body: message.body,
        tag: message.tag,
        url: message.url,
      },
    ]);

  // Signing out: this browser stops getting this person's notifications.
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect.poll(() => subscription(page)).toBeNull();
  await expect(toggle).toHaveCount(0);
});

test("push: the bell offers to turn it on, and the phone menu has the switch", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signInAs(page, "citizen");
  await underServiceWorker(page, "/statistics");

  await page.getByRole("button", { name: /^Notifications/ }).click();
  const bell = page.getByRole("dialog", { name: "Notifications" });
  await bell.getByRole("button", { name: "Turn on" }).click();
  await expect(bell.getByRole("button", { name: "Turn on" })).toHaveCount(0);
  expect(await subscription(page)).toMatch(/^https:\/\//);
  await bell.getByRole("button", { name: "Close" }).click();

  await page.getByRole("button", { name: "Menu" }).click();
  const toggle = page
    .getByRole("dialog", { name: "Menu" })
    .getByRole("switch", { name: "Notifications on this device" });
  await expect(toggle).toHaveAttribute("aria-checked", "true");
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-checked", "false");
  expect(await subscription(page)).toBeNull();
});
