"use server";

// What a resident does: file a report, say "me too", say whether a fix worked, flag a report.
import { and, count, desc, eq, ne, sql } from "drizzle-orm";
import type { Db } from "@/db/client";
import {
  auditEvents,
  categories,
  moderationFlags,
  reportConfirmations,
  reports,
  reportStatusEvents,
  resolutionFeedback,
  subcategories,
} from "@/db/schema";
import { makeRef } from "@/lib/domain/rules";
import { LIMITS, OPEN_STATUSES } from "@/lib/meta";
import { action } from "@/server/action";
import { getActor, requireActor } from "@/server/actor";
import { atomically } from "@/server/atomic";
import { recordChange } from "@/server/changes";
import { AppError, constraintKind } from "@/server/errors";
import { adminIds, notify, notifyConfirmed, staffOf } from "@/server/notifications";
import { attachReportPhotos } from "@/server/photos";
import { isPublic } from "@/server/queries/reports";
import { rateLimit } from "@/server/rate-limit";
import { expectUnchanged, nextReportSeq, readReport, requestUuid } from "@/server/report-rules";
import { createReportSchema, flagSchema, meTooSchema, verdictSchema } from "@/server/schemas";
import { purgeShared } from "@/server/shared-cache";

const findByRequest = async (db: Db, reporterId: string, requestId: string) =>
  (
    await db
      .select({ id: reports.id, ref: reports.ref })
      .from(reports)
      .where(and(eq(reports.reporterId, reporterId), eq(reports.clientRequestId, requestId)))
  )[0];

/** Whether this person said "me too" on this report, as SQL for a guard. */
const confirmedBy = (reportId: string, userId: string) =>
  sql`EXISTS (SELECT 1 FROM ${reportConfirmations} WHERE ${reportConfirmations.reportId} = ${reportId} AND ${reportConfirmations.userId} = ${userId})`;

/**
 * Files a report. The priority is never set here: it waits for an admin's review. Sending the
 * same `clientRequestId` again (a double tap, a retry on a bad connection) returns the report
 * that already exists instead of creating a second one.
 */
export async function createReport(input: unknown) {
  return action(createReportSchema, input, async ({ db, input }) => {
    const actor = requireActor(await getActor(db));
    // A report becomes public: the person must have been told so first.
    if (!actor.consented) throw new AppError("consent_required");
    const requestId = await requestUuid(input.clientRequestId);
    const existing = await findByRequest(db, actor.id, requestId);
    if (existing) return { report: existing };
    await rateLimit(db, actor, "report.create");

    const [sub] = await db
      .select({ id: subcategories.id, categoryId: subcategories.categoryId })
      .from(subcategories)
      .innerJoin(categories, eq(categories.id, subcategories.categoryId))
      .where(and(eq(categories.slug, input.category), eq(subcategories.slug, input.subcategory)));
    if (!sub) throw new AppError("invalid_category");

    // The number is taken first, like Postgres' nextval(): a report refused below leaves a gap
    // in the references, never a reference used twice.
    const report = { id: crypto.randomUUID(), ref: makeRef(await nextReportSeq(db), Date.now()) };
    try {
      await atomically(db, async (w) => {
        // The public list and the categories' report counts are shared answers (src/server/shared-cache.ts).
        w.afterCommit(() => purgeShared("reports", "categories"));
        recordChange(db, w);
        w.add(
          db.insert(reports).values({
            id: report.id,
            ref: report.ref,
            reporterId: actor.id,
            clientRequestId: requestId,
            categoryId: sub.categoryId,
            subcategoryId: sub.id,
            description: input.description,
            lng: input.lng,
            lat: input.lat,
            locationAccuracyM: input.accuracyM ?? null,
            addressHint: input.addressHint,
            district: input.district,
          }),
        );
        // The first line of the public timeline. It says "Citizen", never who.
        w.add(db.insert(reportStatusEvents).values({ reportId: report.id, fromStatus: null, toStatus: "reported", actorId: actor.id, actorKind: "citizen" }));
        await attachReportPhotos(db, w, actor, report.id, input.photoIds);
      });
      return { report };
    } catch (err) {
      // The same form submitted twice at the same moment: the second one loses, on the UNIQUE
      // request key or on the photos the first one just took, and gets the first one's report.
      if (constraintKind(err) === "unique" || (err instanceof AppError && err.code === "invalid_input")) {
        const winner = await findByRequest(db, actor.id, requestId);
        if (winner) return { report: winner };
      }
      throw err;
    }
  });
}

/** Adds or removes the caller's "me too". Not on your own report, and only added while it is open. */
export async function toggleMeToo(input: unknown) {
  return action(meTooSchema, input, async ({ db, input }) => {
    const actor = requireActor(await getActor(db));
    await rateLimit(db, actor, "report.me_too");
    return atomically(db, async (w) => {
      w.afterCommit(() => purgeShared("reports"));
      recordChange(db, w);
      const report = await readReport(db, input.reportId);
      if (!isPublic(report)) throw new AppError("not_found");
      if (report.reporterId === actor.id) throw new AppError("own_report");

      const mine = and(eq(reportConfirmations.reportId, report.id), eq(reportConfirmations.userId, actor.id));
      const [already] = await db.select({ userId: reportConfirmations.userId }).from(reportConfirmations).where(mine);
      if (!already && !OPEN_STATUSES.includes(report.status)) throw new AppError("not_open");

      expectUnchanged(db, w, report);
      // A double tap: the second toggle waits for the first and undoes it, as with a row lock.
      w.expect(already ? confirmedBy(report.id, actor.id) : sql`NOT ${confirmedBy(report.id, actor.id)}`);
      w.add(already ? db.delete(reportConfirmations).where(mine) : db.insert(reportConfirmations).values({ reportId: report.id, userId: actor.id }));
      // The count on the report is counted again in the same batch as the row it counts.
      w.add(
        db
          .update(reports)
          .set({ confirmationCount: sql`(SELECT count(*) FROM ${reportConfirmations} WHERE ${reportConfirmations.reportId} = ${report.id})` })
          .where(eq(reports.id, report.id)),
      );
      // The reporter hears that someone else sees it too; taking a "me too" back is not news.
      if (!already) await notifyConfirmed(db, w, report.reporterId, report.id, actor.id);
      return { confirmed: !already };
    });
  });
}

/**
 * "Fixed" or "still broken" on a resolved report; `null` takes the answer back. Only the people
 * the report concerns may answer: its reporter and those who said "me too". It never changes
 * the official status, but when "still broken" overtakes "fixed" the report is marked disputed
 * and the reporter, the organization's managers and the admins are told.
 */
export async function setVerdict(input: unknown) {
  return action(verdictSchema, input, async ({ db, input }) => {
    const actor = requireActor(await getActor(db));
    await rateLimit(db, actor, "report.verdict");
    return atomically(db, async (w) => {
      w.afterCommit(() => purgeShared("reports"));
      recordChange(db, w);
      const report = await readReport(db, input.reportId);
      if (!isPublic(report) && report.reporterId !== actor.id) throw new AppError("not_found");
      if (report.status !== "resolved") throw new AppError("not_resolved");
      const isReporter = report.reporterId === actor.id;
      if (!isReporter) {
        const [confirmed] = await db
          .select({ userId: reportConfirmations.userId })
          .from(reportConfirmations)
          .where(and(eq(reportConfirmations.reportId, report.id), eq(reportConfirmations.userId, actor.id)));
        if (!confirmed) throw new AppError("forbidden", "Only the reporter and people who said “me too” can answer whether it is fixed.");
      }

      // Answers belong to the latest resolution: resolving again starts a fresh round.
      const latestResolution = sql`(SELECT max(${reportStatusEvents.id}) FROM ${reportStatusEvents} WHERE ${reportStatusEvents.reportId} = ${report.id} AND ${reportStatusEvents.toStatus} = 'resolved')`;
      const [resolution] = await db
        .select({ id: reportStatusEvents.id })
        .from(reportStatusEvents)
        .where(and(eq(reportStatusEvents.reportId, report.id), eq(reportStatusEvents.toStatus, "resolved")))
        .orderBy(desc(reportStatusEvents.id))
        .limit(1);
      if (!resolution) throw new AppError("not_resolved");

      // Everyone else's answers; with the caller's new one they decide whether it is disputed.
      const othersAnswers = and(eq(resolutionFeedback.resolutionEventId, resolution.id), ne(resolutionFeedback.userId, actor.id));
      const answers = await db
        .select({ verdict: resolutionFeedback.verdict, n: count() })
        .from(resolutionFeedback)
        .where(othersAnswers)
        .groupBy(resolutionFeedback.verdict);
      const others = (verdict: "fixed" | "not_fixed") => answers.find((a) => a.verdict === verdict)?.n ?? 0;
      const othersSay = (verdict: "fixed" | "not_fixed") =>
        sql`(SELECT count(*) FROM ${resolutionFeedback} WHERE ${othersAnswers} AND ${resolutionFeedback.verdict} = ${verdict}) = ${others(verdict)}`;

      expectUnchanged(db, w, report);
      if (!isReporter) w.expect(confirmedBy(report.id, actor.id));
      w.expect(sql`${latestResolution} = ${resolution.id}`);
      w.expect(othersSay("fixed"));
      w.expect(othersSay("not_fixed"));

      const mine = and(eq(resolutionFeedback.resolutionEventId, resolution.id), eq(resolutionFeedback.userId, actor.id));
      if (input.verdict === null) {
        w.add(db.delete(resolutionFeedback).where(mine));
      } else {
        w.add(
          db
            .insert(resolutionFeedback)
            .values({ resolutionEventId: resolution.id, userId: actor.id, verdict: input.verdict })
            .onConflictDoUpdate({ target: [resolutionFeedback.resolutionEventId, resolutionFeedback.userId], set: { verdict: input.verdict } }),
        );
      }

      // More "still broken" than "fixed": tell the reporter and the people who can act, once per resolution.
      const fixed = others("fixed") + (input.verdict === "fixed" ? 1 : 0);
      const notFixed = others("not_fixed") + (input.verdict === "not_fixed" ? 1 : 0);
      if (!report.disputedAt && notFixed > fixed) {
        w.add(db.update(reports).set({ disputedAt: new Date() }).where(eq(reports.id, report.id)));
        w.add(db.insert(auditEvents).values({ actorId: null, action: "report.disputed", targetType: "report", targetId: report.id, metadata: { fixed, notFixed } }));
        const managers = await staffOf(db, report.organizationId, "managers");
        notify(db, w, [report.reporterId, ...managers, ...(await adminIds(db))], "report.disputed", report.id, {}, actor.id);
      }
      return {};
    });
  });
}

/**
 * Reports a problem with a report to the moderators, once per person. The third open flag hides
 * the report until an admin has looked at it (`autoHidden: true`).
 */
export async function flagReport(input: unknown) {
  return action(flagSchema, input, async ({ db, input }) => {
    const actor = requireActor(await getActor(db));
    await rateLimit(db, actor, "report.flag");
    try {
      return await atomically(db, async (w) => {
        // The consoles show every flag; the public only sees a report disappear on the third.
        recordChange(db, w);
        const report = await readReport(db, input.reportId);
        // A hidden report can't be flagged by people who can't see it.
        if (!isPublic(report) && actor.role !== "admin" && report.reporterId !== actor.id) throw new AppError("not_found");

        const openFlags = and(eq(moderationFlags.reportId, report.id), eq(moderationFlags.status, "open"));
        const [{ open }] = await db.select({ open: count() }).from(moderationFlags).where(openFlags);
        // This flag is open too.
        const autoHidden = report.visibility === "visible" && open + 1 >= LIMITS.autoHideFlags;

        expectUnchanged(db, w, report);
        w.expect(sql`(SELECT count(*) FROM ${moderationFlags} WHERE ${openFlags}) = ${open}`);
        // A second flag from the same person breaks the UNIQUE (report, flagger): already_flagged.
        w.add(db.insert(moderationFlags).values({ reportId: report.id, flaggerId: actor.id, reason: input.reason, details: input.details || null }));
        if (autoHidden) {
          w.afterCommit(() => purgeShared("reports"));
          w.add(db.update(reports).set({ visibility: "hidden", updatedAt: new Date() }).where(eq(reports.id, report.id)));
          w.add(
            db.insert(auditEvents).values({ actorId: null, action: "report.hide", targetType: "report", targetId: report.id, metadata: { automatic: true, openFlags: open + 1 } }),
          );
          notify(db, w, [report.reporterId], "report.hidden", report.id, { automatic: true }, actor.id);
        }
        return { autoHidden };
      });
    } catch (err) {
      if (constraintKind(err) === "unique") throw new AppError("already_flagged");
      throw err;
    }
  });
}
