"use server";

// Admin moderation: hide a report, restore it, or dismiss its flags; and Undo for each.
import { and, eq, sql } from "drizzle-orm";
import * as z from "zod";
import { inList } from "@/db/sql";
import { auditEvents, moderationFlags, reports } from "@/db/schema";
import { action } from "@/server/action";
import { getActor, requireRole } from "@/server/actor";
import { atomically } from "@/server/atomic";
import { recordChange } from "@/server/changes";
import { notify } from "@/server/notifications";
import { rateLimit } from "@/server/rate-limit";
import { expectUnchanged, readReport } from "@/server/report-rules";
import { purgeShared } from "@/server/shared-cache";
import { idSchema } from "@/server/schemas";

const moderateSchema = z.object({
  reportId: idSchema,
  /** `hide` acts on the open flags; `restore` and `dismiss` dismiss them. */
  action: z.enum(["hide", "restore", "dismiss"]),
});

const undoSchema = z.object({
  reportId: idSchema,
  /** What moderateReport returned as `undo`. */
  visibility: z.enum(["visible", "hidden"]),
  flagIds: z.array(z.uuid()).max(100),
});

/**
 * Hides or shows a report and closes its open flags. Returns `undo`: pass it to
 * `undoModeration` to put the report and those flags back exactly as they were.
 */
export async function moderateReport(input: unknown) {
  return action(moderateSchema, input, async ({ db, input }) => {
    const admin = requireRole(await getActor(db), "admin");
    await rateLimit(db, admin, "console.write");
    return atomically(db, async (w) => {
      w.afterCommit(() => purgeShared("reports"));
      recordChange(db, w);
      const report = await readReport(db, input.reportId);
      const openFlags = and(eq(moderationFlags.reportId, report.id), eq(moderationFlags.status, "open"));
      const flagIds = (await db.select({ id: moderationFlags.id }).from(moderationFlags).where(openFlags)).map((f) => f.id);
      const now = new Date();
      const visibility = input.action === "hide" ? "hidden" : "visible";

      expectUnchanged(db, w, report);
      // The flags closed, counted and returned for Undo are the ones read: a flag that arrives in
      // between fails the batch, and the next run of plan reads it too.
      w.expect(sql`(SELECT count(*) FROM ${moderationFlags} WHERE ${openFlags}) = ${flagIds.length}`);
      w.add(db.update(reports).set({ visibility, updatedAt: now }).where(eq(reports.id, report.id)));
      if (flagIds.length) {
        w.add(
          db
            .update(moderationFlags)
            .set({ status: input.action === "hide" ? "actioned" : "dismissed", handledBy: admin.id, handledAt: now })
            .where(and(eq(moderationFlags.reportId, report.id), inList(moderationFlags.id, flagIds))),
        );
      }
      w.add(
        db.insert(auditEvents).values({
          actorId: admin.id,
          action: `report.${input.action}`,
          targetType: "report",
          targetId: report.id,
          metadata: { flags: flagIds.length },
        }),
      );
      if (visibility !== report.visibility) {
        notify(db, w, [report.reporterId], visibility === "hidden" ? "report.hidden" : "report.restored", report.id, {}, admin.id);
      }
      return { undo: { reportId: report.id, visibility: report.visibility, flagIds } };
    });
  });
}

/** Takes back a moderation decision: the old visibility returns and its flags are open again. */
export async function undoModeration(input: unknown) {
  return action(undoSchema, input, async ({ db, input }) => {
    const admin = requireRole(await getActor(db), "admin");
    await rateLimit(db, admin, "console.write");
    await atomically(db, async (w) => {
      w.afterCommit(() => purgeShared("reports"));
      recordChange(db, w);
      const report = await readReport(db, input.reportId);
      expectUnchanged(db, w, report);
      w.add(db.update(reports).set({ visibility: input.visibility, updatedAt: new Date() }).where(eq(reports.id, report.id)));
      if (input.flagIds.length) {
        w.add(
          db
            .update(moderationFlags)
            .set({ status: "open", handledBy: null, handledAt: null })
            .where(and(eq(moderationFlags.reportId, report.id), inList(moderationFlags.id, input.flagIds))),
        );
      }
      w.add(
        db.insert(auditEvents).values({
          actorId: admin.id,
          action: "report.moderation_undo",
          targetType: "report",
          targetId: report.id,
          metadata: { visibility: input.visibility, flags: input.flagIds.length },
        }),
      );
    });
    return {};
  });
}
