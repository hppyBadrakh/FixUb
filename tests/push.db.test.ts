// Push messages (src/server/push.ts): who gets one, what it says, where a tap leads, and which
// devices are forgotten. The push service is faked: requests to push.example.test are caught
// here and decrypted with the "phone's" key, as a real phone would.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { eq, like } from "drizzle-orm";
import { notifications, pushSubscriptions, reports } from "@/db/schema";
import { withDb } from "@/server/db";
import { deliverPush, MAX_DEVICES, removeSubscription, saveSubscription } from "@/server/push";
import { generateVapidKeys, type Vapid } from "@/server/web-push";
import { PERSONAS } from "./helpers/personas";
import { browserSide, decrypt } from "./helpers/push";
import { cleanUpReports, makeReport } from "./helpers/reports";

const run = Math.random().toString(36).slice(2, 8);
const endpointOf = (name: string) => `https://push.example.test/${run}/${name}`;

let vapid: Vapid;
/** What the fake push service answers, per endpoint (default 201). */
const answers = new Map<string, number>();
const received: { endpoint: string; body: Uint8Array<ArrayBuffer>; headers: Headers }[] = [];

beforeAll(async () => {
  vapid = { ...(await generateVapidKeys()), subject: "https://ubfix.site" };
  const realFetch = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.startsWith("https://push.example.test/")) return realFetch(input, init);
    received.push({ endpoint: url, body: new Uint8Array(init!.body as Uint8Array), headers: new Headers(init!.headers) });
    return new Response(null, { status: answers.get(url) ?? 201 });
  });
});

afterEach(() => {
  received.length = 0;
  answers.clear();
});

afterAll(async () => {
  vi.unstubAllGlobals();
  await withDb((db) => db.delete(pushSubscriptions).where(like(pushSubscriptions.endpoint, `https://push.example.test/${run}/%`)));
  await cleanUpReports();
});

/** A notification row, as `notify` writes it. */
async function notification(userId: string, reportId: string, type: string, data: Record<string, unknown>): Promise<number> {
  const [row] = await withDb((db) => db.insert(notifications).values({ userId, type, reportId, data }).returning({ id: notifications.id }));
  return row.id;
}

async function devicesOf(userId: string) {
  return withDb((db) => db.select().from(pushSubscriptions).where(eq(pushSubscriptions.userId, userId)));
}

describe("push messages", () => {
  it("reaches the person's device, in its language, and opens the right page", async () => {
    const reportId = await makeReport({ reporter: "citizen" });
    const [report] = await withDb((db) => db.select({ ref: reports.ref }).from(reports).where(eq(reports.id, reportId)));
    const citizenPhone = await browserSide(endpointOf("citizen"));
    const adminLaptop = await browserSide(endpointOf("admin"));
    await withDb(async (db) => {
      await saveSubscription(db, PERSONAS.citizen, { ...citizenPhone.target, lang: "en" });
      await saveSubscription(db, PERSONAS.admin, { ...adminLaptop.target, lang: "mn" });
    });

    const ids = [
      await notification(PERSONAS.citizen, reportId, "report.status", { to: "resolved" }),
      await notification(PERSONAS.admin, reportId, "report.disputed", {}),
    ];
    const sent = await withDb((db) => deliverPush(db, ids, vapid));
    expect(sent).toBe(2);

    const toCitizen = received.find((r) => r.endpoint === citizenPhone.target.endpoint)!;
    expect(toCitizen.headers.get("Content-Encoding")).toBe("aes128gcm");
    expect(toCitizen.headers.get("Authorization")).toMatch(/^vapid t=[\w-]+\.[\w-]+\.[\w-]+, k=/);
    expect(JSON.parse((await decrypt(toCitizen.body, citizenPhone)).text)).toEqual({
      title: "FixUB",
      body: `Your report ${report.ref} is now: resolved`,
      url: `/reports/${reportId}`,
      tag: `report-${reportId}`,
    });

    // Someone else's report, for an admin: the console page, in Mongolian.
    const toAdmin = received.find((r) => r.endpoint === adminLaptop.target.endpoint)!;
    const message = JSON.parse((await decrypt(toAdmin.body, adminLaptop)).text);
    expect(message.url).toBe(`/admin/reports/${reportId}`);
    expect(message.body).toBe(`${report.ref}: иргэд засаагүй хэвээр гэж хариулж байна`);
  });

  it("sends nothing for a notification that was never saved (a rolled-back action)", async () => {
    expect(await withDb((db) => deliverPush(db, [2_000_000_000], vapid))).toBe(0);
    expect(received).toHaveLength(0);
  });

  it("forgets a device the push service says is gone", async () => {
    const reportId = await makeReport({ reporter: "otherCitizen" });
    const phone = await browserSide(endpointOf("gone"));
    await withDb((db) => saveSubscription(db, PERSONAS.otherCitizen, { ...phone.target, lang: "mn" }));
    answers.set(phone.target.endpoint, 410);

    const id = await notification(PERSONAS.otherCitizen, reportId, "report.restored", {});
    expect(await withDb((db) => deliverPush(db, [id], vapid))).toBe(0);
    expect((await devicesOf(PERSONAS.otherCitizen)).map((d) => d.endpoint)).not.toContain(phone.target.endpoint);
  });

  it("moves a device to whoever signs in on it, and only its owner can turn it off", async () => {
    const phone = await browserSide(endpointOf("shared"));
    await withDb((db) => saveSubscription(db, PERSONAS.citizen, { ...phone.target, lang: "mn" }));
    await withDb((db) => saveSubscription(db, PERSONAS.otherCitizen, { ...phone.target, lang: "en" }));

    const rows = await withDb((db) => db.select().from(pushSubscriptions).where(eq(pushSubscriptions.endpoint, phone.target.endpoint)));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ userId: PERSONAS.otherCitizen, lang: "en" });

    await withDb((db) => removeSubscription(db, PERSONAS.citizen, phone.target.endpoint));
    expect((await devicesOf(PERSONAS.otherCitizen)).map((d) => d.endpoint)).toContain(phone.target.endpoint);
    await withDb((db) => removeSubscription(db, PERSONAS.otherCitizen, phone.target.endpoint));
    expect((await devicesOf(PERSONAS.otherCitizen)).map((d) => d.endpoint)).not.toContain(phone.target.endpoint);
  });

  it("keeps a person's newest devices, at most MAX_DEVICES", async () => {
    const endpoints = Array.from({ length: MAX_DEVICES + 2 }, (_, i) => endpointOf(`device-${i}`));
    for (const endpoint of endpoints) {
      const device = await browserSide(endpoint);
      await withDb((db) => saveSubscription(db, PERSONAS.roadManager, { ...device.target, lang: "mn" }));
    }
    expect((await devicesOf(PERSONAS.roadManager)).map((d) => d.endpoint).sort()).toEqual(endpoints.slice(2).sort());
  });

  it("sends nothing without VAPID keys", async () => {
    const ids = await withDb(async (db) => (await db.select({ id: notifications.id }).from(notifications).limit(1)).map((r) => r.id));
    expect(await withDb((db) => deliverPush(db, ids, null))).toBe(0);
    expect(received).toHaveLength(0);
  });
});
