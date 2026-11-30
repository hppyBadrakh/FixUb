"use server";

// What a signed-in person does to their own account.
import { eq } from "drizzle-orm";
import * as z from "zod";
import { users } from "@/db/schema";
import { CONSENT_VERSION } from "@/lib/meta";
import { action } from "@/server/action";
import { getActor, requireActor } from "@/server/actor";
import { markAllRead } from "@/server/notifications";
import { removeSubscription, saveSubscription } from "@/server/push";
import { rateLimit } from "@/server/rate-limit";

const acceptTermsSchema = z.object({
  /** The version of the notice the person was shown. An old page can't accept a newer text. */
  version: z.literal(CONSENT_VERSION),
});

/**
 * Records that the person read and accepted what happens to a report (it is public, with its
 * photos and location; their name is not). Asked once, before their first report, and again
 * when CONSENT_VERSION changes.
 */
export async function acceptTerms(input: unknown) {
  return action(acceptTermsSchema, input, async ({ db, input }) => {
    const actor = requireActor(await getActor(db));
    await db.update(users).set({ consentedAt: new Date(), consentVersion: input.version }).where(eq(users.id, actor.id));
    return {};
  });
}

/** Marks all of the caller's notifications as read (they opened the bell). */
export async function markNotificationsRead(input: unknown) {
  return action(z.object({}), input, async ({ db }) => {
    const actor = requireActor(await getActor(db));
    await markAllRead(db, actor.id);
    return {};
  });
}

/** A push service's address for one device. Only https: a browser never gives anything else. */
const endpoint = z.url({ protocol: /^https$/ }).max(1000);
const base64url = z.string().regex(/^[A-Za-z0-9_-]+$/);

const subscribePushSchema = z.object({
  endpoint,
  /** The browser's P-256 key (65 bytes) and auth secret (16 bytes), base64url. */
  p256dh: base64url.length(87),
  auth: base64url.length(22),
  lang: z.enum(["mn", "en"]),
});

/**
 * Turns push messages on for this device: the caller's notifications also arrive on it.
 * Sent again on every app start while push is on, so the language follows the app's.
 */
export async function subscribePush(input: unknown) {
  return action(subscribePushSchema, input, async ({ db, input }) => {
    const actor = requireActor(await getActor(db));
    await rateLimit(db, actor, "push.subscribe");
    await saveSubscription(db, actor.id, input);
    return {};
  });
}

/** Turns push messages off for this device (a switch in the menu, and before signing out). */
export async function unsubscribePush(input: unknown) {
  return action(z.object({ endpoint }), input, async ({ db, input }) => {
    const actor = requireActor(await getActor(db));
    await removeSubscription(db, actor.id, input.endpoint);
    return {};
  });
}
