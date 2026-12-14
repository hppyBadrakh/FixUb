import "server-only";
import { after } from "next/server";
import { and, desc, eq, notInArray } from "drizzle-orm";
import { inList } from "@/db/sql";
import type { Db } from "@/db/client";
import { notifications, organizationMembers, organizations, pushSubscriptions, reports, users } from "@/db/schema";
import type { NotificationType } from "@/lib/api/types";
import { notificationHref, notificationText } from "@/lib/notification-text";
import type { Bi, Lang, Role } from "@/lib/types";
import { withDb } from "./db";
import { serverEnv } from "./env";
import { sendWebPush, type Vapid } from "./web-push";

// Push messages: every notification of the bell (src/server/notifications.ts) also goes to the
// phones and browsers where its person turned push on.
//
// `notify` queues notifications in an action's `atomically()` batch and, once the batch is
// saved, hands their ids to `pushLater`. The messages go out after the response (Next.js
// `after`), each read back from the database first: nothing is sent for a change that wasn't
// saved, and a slow push service never slows the action down.

/** At most this many devices per person; the oldest is dropped when another is added. */
export const MAX_DEVICES = 10;

/** Sends these notifications as push messages once the current request has answered. */
export function pushLater(notificationIds: number[]): void {
  if (notificationIds.length === 0 || !serverEnv().vapid) return;
  try {
    after(() => withDb((db) => deliverPush(db, notificationIds)).catch((err: unknown) => console.error("[push] failed:", err)));
  } catch {
    // Outside a request (a script, a test): there is nobody to send for.
  }
}

export interface PushMessage {
  title: string;
  body: string;
  /** The page a tap opens. */
  url: string;
  /** One notification on the phone per report: a newer one replaces it. */
  tag: string;
}

/** The message one person's device receives for one notification. */
export function pushMessage(
  n: { type: NotificationType; reportId: string | null; reportRef: string | null; ownReport: boolean; data: Record<string, unknown> },
  lang: Lang,
  role: Role,
  organizationName: (slug: string) => Bi | undefined,
): PushMessage {
  return {
    title: "FixUB",
    body: notificationText(n, lang, organizationName),
    url: notificationHref(n, role) ?? "/",
    tag: n.reportId ? `report-${n.reportId}` : "fixub",
  };
}

/**
 * Sends these notifications to every device of their people. Devices the push service says are
 * gone (404, 410) are forgotten. Returns how many messages were accepted, for the tests.
 */
export async function deliverPush(db: Db, notificationIds: number[], vapid: Vapid | null = serverEnv().vapid): Promise<number> {
  if (!vapid || notificationIds.length === 0) return 0;
  const rows = await db
    .select({
      userId: notifications.userId,
      type: notifications.type,
      reportId: notifications.reportId,
      reportRef: reports.ref,
      reporterId: reports.reporterId,
      data: notifications.data,
    })
    .from(notifications)
    .leftJoin(reports, eq(reports.id, notifications.reportId))
    .where(inList(notifications.id, notificationIds));
  if (rows.length === 0) return 0;

  const userIds = [...new Set(rows.map((r) => r.userId))];
  const [devices, people, memberships, orgs] = await Promise.all([
    db.select().from(pushSubscriptions).where(inList(pushSubscriptions.userId, userIds)),
    db.select({ id: users.id, platformRole: users.platformRole }).from(users).where(inList(users.id, userIds)),
    db.select({ userId: organizationMembers.userId, role: organizationMembers.role }).from(organizationMembers).where(inList(organizationMembers.userId, userIds)),
    rows.some((r) => r.type === "report.assigned") ? db.select({ slug: organizations.slug, mn: organizations.nameMn, en: organizations.nameEn }).from(organizations) : [],
  ]);
  if (devices.length === 0) return 0;

  // The same rule as getActor: admin first, then a manager or staff membership.
  const roleOf = (userId: string): Role => {
    if (people.find((p) => p.id === userId)?.platformRole === "admin") return "admin";
    const roles = memberships.filter((m) => m.userId === userId).map((m) => m.role);
    return roles.includes("org_manager") ? "org_manager" : roles.includes("org_staff") ? "org_staff" : "citizen";
  };
  const organizationName = (slug: string) => {
    const o = orgs.find((x) => x.slug === slug);
    return o ? { mn: o.mn, en: o.en } : undefined;
  };

  const gone: number[] = [];
  let sent = 0;
  await Promise.all(
    rows.flatMap((n) =>
      devices
        .filter((d) => d.userId === n.userId)
        .map(async (d) => {
          const message = pushMessage(
            { type: n.type as NotificationType, reportId: n.reportId, reportRef: n.reportRef, ownReport: n.reporterId === n.userId, data: n.data },
            d.lang === "en" ? "en" : "mn",
            roleOf(n.userId),
            organizationName,
          );
          try {
            const status = await sendWebPush(d, JSON.stringify(message), vapid, { urgency: "normal" });
            if (status === 404 || status === 410) gone.push(d.id);
            else if (status >= 200 && status < 300) sent++;
            else console.warn(`[push] ${new URL(d.endpoint).host} answered ${status}`);
          } catch (err) {
            console.warn("[push] send failed:", err);
          }
        }),
    ),
  );
  if (gone.length) await db.delete(pushSubscriptions).where(inList(pushSubscriptions.id, gone));
  return sent;
}

/**
 * Turns push on for this device and this person (a device someone else had moves to them), and
 * forgets this person's oldest devices beyond MAX_DEVICES. One batch: both or neither.
 */
export async function saveSubscription(db: Db, userId: string, s: { endpoint: string; p256dh: string; auth: string; lang: Lang }): Promise<void> {
  const newest = db
    .select({ id: pushSubscriptions.id })
    .from(pushSubscriptions)
    .where(eq(pushSubscriptions.userId, userId))
    .orderBy(desc(pushSubscriptions.updatedAt), desc(pushSubscriptions.id))
    .limit(MAX_DEVICES);
  await db.batch([
    db
      .insert(pushSubscriptions)
      .values({ userId, ...s })
      .onConflictDoUpdate({ target: pushSubscriptions.endpoint, set: { userId, p256dh: s.p256dh, auth: s.auth, lang: s.lang, updatedAt: new Date() } }),
    db.delete(pushSubscriptions).where(and(eq(pushSubscriptions.userId, userId), notInArray(pushSubscriptions.id, newest))),
  ]);
}

/** Turns push off for this device, if it belongs to this person. */
export async function removeSubscription(db: Db, userId: string, endpoint: string): Promise<void> {
  await db.delete(pushSubscriptions).where(and(eq(pushSubscriptions.userId, userId), eq(pushSubscriptions.endpoint, endpoint)));
}
