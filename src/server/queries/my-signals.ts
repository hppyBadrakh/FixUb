import "server-only";
import { and, desc, eq, sql } from "drizzle-orm";
import type { Db } from "@/db/client";
import { reportConfirmations, reports, reportStatusEvents, resolutionFeedback } from "@/db/schema";
import type { MySignalsResponse } from "@/lib/api/types";

/** Capped like the report lists, so one request can't read a whole table. */
const MAX_SIGNALS = 1000;

/**
 * What this user said about reports: the ones they confirmed ("me too") and the verdict they gave
 * on the latest resolution of a report that is resolved right now. The public report list is the
 * same for everyone (so it can be cached) and the screens put these on top of it.
 */
export async function loadMySignals(db: Db, userId: string): Promise<MySignalsResponse> {
  const [confirmed, verdicts] = await db.batch([
    db
      .select({ reportId: reportConfirmations.reportId })
      .from(reportConfirmations)
      .where(eq(reportConfirmations.userId, userId))
      .limit(MAX_SIGNALS),
    db
      .select({ reportId: reports.id, verdict: resolutionFeedback.verdict })
      .from(resolutionFeedback)
      .innerJoin(reportStatusEvents, eq(reportStatusEvents.id, resolutionFeedback.resolutionEventId))
      .innerJoin(reports, eq(reports.id, reportStatusEvents.reportId))
      .where(
        and(
          eq(resolutionFeedback.userId, userId),
          eq(reports.status, "resolved"),
          // The latest resolution: the one the public tally counts.
          sql`${reportStatusEvents.id} = (select max(e.id) from report_status_events e where e.report_id = ${reports.id} and e.to_status = 'resolved')`,
        ),
      )
      .orderBy(desc(resolutionFeedback.createdAt))
      .limit(MAX_SIGNALS),
  ]);
  return { confirmed: confirmed.map((c) => c.reportId), verdicts: Object.fromEntries(verdicts.map((v) => [v.reportId, v.verdict])) };
}
