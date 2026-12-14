import "server-only";
import { and, eq, exists, sql } from "drizzle-orm";
import type { SQLiteColumn } from "drizzle-orm/sqlite-core";
import type { Db } from "@/db/client";
import { counters, reports } from "@/db/schema";
import type { Priority, ReportStatus as Status } from "@/lib/types";
import type { Writes } from "./atomic";
import { AppError } from "./errors";

// Small pieces the report actions share (citizen and operations side).

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** What the rules of a report action need to know about the report. */
export interface ReportSnapshot {
  id: string;
  reporterId: string | null;
  status: Status;
  visibility: "visible" | "hidden";
  priority: Priority | null;
  disputedAt: Date | null;
  version: number;
  organizationId: string | null;
}

const snapshot = {
  id: reports.id,
  reporterId: reports.reporterId,
  status: reports.status,
  visibility: reports.visibility,
  priority: reports.priority,
  disputedAt: reports.disputedAt,
  version: reports.version,
  organizationId: reports.assignedOrganizationId,
} satisfies Record<keyof ReportSnapshot, SQLiteColumn>;

/**
 * Reads one report for an action's `atomically()` plan and returns what the rules need. Throws
 * `not_found` for an id that doesn't exist or isn't an id at all. Nothing is locked: the plan
 * calls `expectUnchanged` with what this returned, so its writes are saved only if nobody
 * changed the report in between (otherwise the plan runs again with the new state).
 */
export async function readReport(db: Db, id: string): Promise<ReportSnapshot> {
  if (!UUID.test(id)) throw new AppError("not_found");
  const [report] = await db.select(snapshot).from(reports).where(eq(reports.id, id));
  if (!report) throw new AppError("not_found");
  return report;
}

/**
 * The guard of a report action: the batch fails, and the plan runs again, unless every field of
 * the snapshot is still what `readReport` read. `IS` compares NULL with NULL as equal. Queue it
 * before the writes that change the report. The "me too" count isn't in the snapshot, so a
 * "me too" never makes a status change conflict.
 */
export function expectUnchanged(db: Db, w: Writes, report: ReportSnapshot): void {
  const unchanged = (Object.keys(snapshot) as (keyof ReportSnapshot)[]).map(
    (field) => sql`${snapshot[field]} IS ${sql.param(report[field], snapshot[field])}`,
  );
  w.expect(exists(db.select({ one: sql`1` }).from(reports).where(and(...unchanged))));
}

/**
 * The number behind the next public reference (FX-26-04188), from the `report_ref` counter.
 * Like a Postgres sequence: it is taken before the report is saved, so a refused report leaves
 * a gap, and a number is never handed out twice.
 */
export async function nextReportSeq(db: Db): Promise<number> {
  const [counter] = await db
    .update(counters)
    .set({ value: sql`${counters.value} + 1` })
    .where(eq(counters.name, "report_ref"))
    .returning({ value: counters.value });
  if (!counter) throw new Error("The counter report_ref is missing: drizzle/0001_counters.sql adds it.");
  return counter.value;
}

/**
 * The form's idempotency key as a UUID (the column's type). The form sends a short random
 * string, so anything that isn't a UUID already is hashed into one: the same key always gives
 * the same UUID, which is all a double submit needs.
 */
export async function requestUuid(clientRequestId: string): Promise<string> {
  if (UUID.test(clientRequestId)) return clientRequestId.toLowerCase();
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`fixub-request:${clientRequestId}`)));
  hash[6] = (hash[6] & 0x0f) | 0x40;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  const hex = [...hash.subarray(0, 16)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
