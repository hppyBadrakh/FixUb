"use server";

// Admin only: decide what a person may do (citizen, organization staff or manager, admin), and
// block or unblock an account. People appear in the list once they have signed in.
import { and, eq, exists, isNull, sql } from "drizzle-orm";
import * as z from "zod";
import type { Db } from "@/db/client";
import { inList } from "@/db/sql";
import {
  auditEvents,
  organizationMembers,
  organizations,
  organizationUnits,
  reportConfirmations,
  reportImages,
  reports,
  sessions,
  users,
} from "@/db/schema";
import { action } from "@/server/action";
import { getActor, isBootstrapAdmin, requireRole } from "@/server/actor";
import { atomically, type Writes } from "@/server/atomic";
import { recordChange } from "@/server/changes";
import { AppError } from "@/server/errors";
import { deletePhotoObjects } from "@/server/photos";
import { rateLimit } from "@/server/rate-limit";

const userId = z.string().trim().min(1).max(64);
const slug = z.string().regex(/^[a-z0-9-]{2,60}$/);

const setAccessSchema = z.object({
  userId,
  access: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("citizen") }),
    z.object({ kind: z.literal("admin") }),
    z.object({
      kind: z.literal("staff"),
      /** Organization and unit by slug ("org-road", "unit-road-a"). */
      organizationId: slug,
      role: z.enum(["org_staff", "org_manager"]),
      unitId: slug.nullish(),
    }),
  ]),
});

const setBannedSchema = z.object({ userId, banned: z.boolean() });
const deleteUserSchema = z.object({ userId });

const notYourself = (what: string) => new AppError("forbidden", `You can't ${what} your own account. Ask another admin.`);
const ownersOnly = () => new AppError("forbidden", "Only an owner (ADMIN_EMAILS) decides who is an admin.");

/** Is this account an admin, in the database or through ADMIN_EMAILS? */
const isAdminAccount = (u: { platformRole: string; email: string; emailVerified: boolean }) => u.platformRole === "admin" || isBootstrapAdmin(u);
const adminFields = { id: users.id, platformRole: users.platformRole, email: users.email, emailVerified: users.emailVerified };
type Target = { id: string; platformRole: "citizen" | "admin"; email: string; emailVerified: boolean };

/** The account an action is about, with what the owner rule needs. Throws `not_found`. */
async function readTarget(db: Db, id: string): Promise<Target> {
  const [target] = await db.select(adminFields).from(users).where(eq(users.id, id));
  if (!target) throw new AppError("not_found");
  return target;
}

/**
 * The guard of a user action: the account still exists, and what makes it an admin (its role,
 * or a verified ADMIN_EMAILS address) is still what plan read. The owner rule was decided on it.
 */
function expectSameTarget(db: Db, w: Writes, target: Target): void {
  const same = and(
    eq(users.id, target.id),
    eq(users.platformRole, target.platformRole),
    eq(users.email, target.email),
    eq(users.emailVerified, target.emailVerified),
  );
  w.expect(exists(db.select({ one: sql`1` }).from(users).where(same)));
}

/**
 * Sets everything a person may do in one go: a citizen, an admin, or staff of one organization.
 * It replaces what they had before (a user works for at most one organization). Admins can't
 * change their own access, so there is always another admin left to undo a mistake. Only an
 * owner (ADMIN_EMAILS) may make someone an admin or change what an admin may do.
 */
export async function setUserAccess(input: unknown) {
  return action(setAccessSchema, input, async ({ db, input }) => {
    const admin = requireRole(await getActor(db), "admin");
    await rateLimit(db, admin, "console.write");
    if (input.userId === admin.id) throw notYourself("change the access of");
    const { access } = input;

    await atomically(db, async (w) => {
      recordChange(db, w); // someone moved to another organization gets its queue
      const target = await readTarget(db, input.userId);
      if ((access.kind === "admin" || isAdminAccount(target)) && !admin.owner) throw ownersOnly();

      let membership: typeof organizationMembers.$inferInsert | null = null;
      if (access.kind === "staff") {
        const [org] = await db.select({ id: organizations.id }).from(organizations).where(eq(organizations.slug, access.organizationId));
        if (!org) throw new AppError("not_found", "That organization does not exist.");
        let unitId: string | null = null;
        if (access.unitId) {
          const [unit] = await db
            .select({ id: organizationUnits.id })
            .from(organizationUnits)
            .where(and(eq(organizationUnits.organizationId, org.id), eq(organizationUnits.slug, access.unitId)));
          if (!unit) throw new AppError("invalid_input", "That unit does not belong to the organization.");
          unitId = unit.id;
        }
        membership = { organizationId: org.id, userId: target.id, role: access.role, unitId };
      }

      // The organization and the unit need no guard: the foreign keys refuse one that is gone.
      expectSameTarget(db, w, target);
      w.add(db.update(users).set({ platformRole: access.kind === "admin" ? "admin" : "citizen", updatedAt: new Date() }).where(eq(users.id, target.id)));
      w.add(db.delete(organizationMembers).where(eq(organizationMembers.userId, target.id)));
      if (membership) w.add(db.insert(organizationMembers).values(membership));
      w.add(db.insert(auditEvents).values({ actorId: admin.id, action: "user.access", targetType: "user", targetId: target.id, metadata: { ...access } }));
    });
    return {};
  });
}

/** Blocks an account (it is signed out everywhere and can't sign in) or lets it back in. */
export async function setUserBanned(input: unknown) {
  return action(setBannedSchema, input, async ({ db, input }) => {
    const admin = requireRole(await getActor(db), "admin");
    await rateLimit(db, admin, "console.write");
    if (input.userId === admin.id) throw notYourself("block");

    await atomically(db, async (w) => {
      const target = await readTarget(db, input.userId);
      if (isAdminAccount(target) && !admin.owner) throw ownersOnly();
      expectSameTarget(db, w, target);
      w.add(db.update(users).set({ bannedAt: input.banned ? new Date() : null, updatedAt: new Date() }).where(eq(users.id, target.id)));
      // getActor() already refuses a banned account; ending its sessions makes that visible at once.
      if (input.banned) w.add(db.delete(sessions).where(eq(sessions.userId, target.id)));
      w.add(
        db.insert(auditEvents).values({
          actorId: admin.id,
          action: input.banned ? "user.ban" : "user.unban",
          targetType: "user",
          targetId: target.id,
          metadata: {},
        }),
      );
    });
    return {};
  });
}

/**
 * Deletes an account for good, as a person may ask under the privacy policy. Gone: their name,
 * email, sign-in, sessions, access, "me too", answers, flags' link to them, notifications, and
 * photos they uploaded but never attached. Kept: the reports they filed, which stay a public
 * record with no link to anyone (`reporter_id` becomes NULL). It can't be undone.
 */
export async function deleteUser(input: unknown) {
  return action(deleteUserSchema, input, async ({ db, input }) => {
    const admin = requireRole(await getActor(db), "admin");
    await rateLimit(db, admin, "console.write");
    if (input.userId === admin.id) throw notYourself("delete");

    let orphans: string[] = [];
    await atomically(db, async (w) => {
      recordChange(db, w); // their "me too", answers and flags disappear from the reports
      const target = await readTarget(db, input.userId);
      if (isAdminAccount(target) && !admin.owner) throw ownersOnly();

      // The "me too" count on each report is kept by hand: remember which ones lose a vote.
      const theirs = eq(reportConfirmations.userId, target.id);
      const reportIds = (await db.select({ reportId: reportConfirmations.reportId }).from(reportConfirmations).where(theirs)).map((c) => c.reportId);

      expectSameTarget(db, w, target);
      // The recount below covers the reports they had said "me too" on when plan read them.
      w.expect(sql`(SELECT count(*) FROM ${reportConfirmations} WHERE ${theirs}) = ${reportIds.length}`);
      // Photos uploaded and never attached to anything belong to nobody afterwards.
      const loose = w.add(
        db
          .delete(reportImages)
          .where(and(eq(reportImages.uploadedBy, target.id), isNull(reportImages.reportId)))
          .returning({ key: reportImages.storageKey }),
      );
      w.add(db.delete(users).where(eq(users.id, target.id))); // the database drops or unlinks everything that points at them
      if (reportIds.length) {
        w.add(
          db
            .update(reports)
            .set({ confirmationCount: sql`(SELECT count(*) FROM ${reportConfirmations} WHERE ${reportConfirmations.reportId} = ${reports.id})` })
            .where(inList(reports.id, reportIds)),
        );
      }
      // The trail says that an account was deleted and by whom, not whose it was.
      w.add(db.insert(auditEvents).values({ actorId: admin.id, action: "user.delete", targetType: "user", targetId: target.id, metadata: {} }));
      w.afterCommit((results) => {
        orphans = (results[loose] as { key: string }[]).map((p) => p.key);
      });
    });
    // R2 can't be part of the batch: its objects go once the rows that point at them are gone.
    await deletePhotoObjects(orphans);
    return {};
  });
}
