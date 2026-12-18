import "server-only";
import { and, asc, desc, eq, gte, inArray, isNull, or, sql, type SQL } from "drizzle-orm";
import type { SQLiteColumn } from "drizzle-orm/sqlite-core";
import type { Db } from "@/db/client";
import { moderationFlags, organizations, reports, subcategories } from "@/db/schema";
import { LIMITS, OPEN_STATUSES } from "@/lib/meta";
import type { Report } from "@/lib/types";
import { AppError } from "@/server/errors";
import type { Actor } from "@/server/actor";
import type { PriorityLevel, QueueFilters } from "@/server/schemas";
import { loadReports, whereCategory } from "./reports";

// Filters and sorting of the work queues (GET /api/v1/admin/reports and /staff/reports): the
// query string, already checked by `queueFiltersSchema`, turned into SQL. The rows themselves
// are loaded by `loadReports` (./reports.ts), which also decides how much of each one is shown.

// critical first, pending review (no priority yet) last.
const priorityRank = sql`CASE ${reports.priority} WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 WHEN 'low' THEN 3 ELSE 4 END`;

/**
 * Which reports a queue shows. `scope` is the caller's permission rule (a staff member's own
 * organization): it always applies, whatever the filters say, and the `organizationId` filter
 * is then ignored.
 */
export function queueWhere(f: QueueFilters, scope?: SQL): SQL | undefined {
  const conds: (SQL | undefined)[] = [scope];

  if (f.status?.length) conds.push(inArray(reports.status, f.status));

  if (f.priority?.length) {
    const named = f.priority.filter((p): p is PriorityLevel => p !== "pending");
    const parts: SQL[] = [];
    if (named.length) parts.push(inArray(reports.priority, named));
    if (f.priority.includes("pending")) parts.push(isNull(reports.priority));
    conds.push(or(...parts));
  }

  if (f.category) conds.push(whereCategory(f.category));
  if (f.subcategory) {
    conds.push(inArray(reports.subcategoryId, sql`(select ${subcategories.id} from ${subcategories} where ${subcategories.slug} = ${f.subcategory})`));
  }
  if (f.district) conds.push(sql`${reports.district} = ${f.district}`);
  if (f.visibility) conds.push(eq(reports.visibility, f.visibility));
  if (f.flags) {
    const open = sql`exists (select 1 from ${moderationFlags} where ${moderationFlags.reportId} = ${reports.id} and ${moderationFlags.status} = 'open')`;
    conds.push(f.flags === "open" ? open : sql`not ${open}`);
  }
  if (f.review) {
    conds.push(eq(reports.visibility, "visible"), inArray(reports.status, OPEN_STATUSES), or(isNull(reports.priority), isNull(reports.assignedOrganizationId)));
  }
  if (f.recent) {
    const since = new Date(Date.now() - LIMITS.publicHistoryDays * 864e5);
    conds.push(or(inArray(reports.status, OPEN_STATUSES), gte(reports.statusChangedAt, since)));
  }
  if (f.q) {
    // A literal search: `%`, `_` and the escape character itself mean themselves.
    const like = `%${f.q.toLowerCase().replace(/[\\%_]/g, "\\$&")}%`;
    const hay = (c: SQLiteColumn) => sql`lower(coalesce(${c}, '')) like ${like} escape '\\'`;
    conds.push(or(hay(reports.ref), hay(reports.description), hay(reports.descriptionEn), hay(reports.addressHint), hay(reports.addressHintEn), hay(reports.district)));
  }

  if (!scope) {
    if (f.organizationId === "none") conds.push(isNull(reports.assignedOrganizationId));
    else if (f.organizationId) {
      conds.push(
        inArray(reports.assignedOrganizationId, sql`(select ${organizations.id} from ${organizations} where ${organizations.slug} = ${f.organizationId})`),
      );
    }
  }
  return and(...conds);
}

/** `priority` (the default): most urgent first, then the oldest first. */
export function queueOrder(sort: QueueFilters["sort"]): SQL[] {
  if (sort === "newest") return [desc(reports.createdAt), desc(reports.id)];
  if (sort === "oldest") return [asc(reports.createdAt), asc(reports.id)];
  return [priorityRank, asc(reports.createdAt), asc(reports.id)];
}

/* ------------------------------------------------------------------ */
/* Keyset pagination                                                   */
/* ------------------------------------------------------------------ */

// A page ends at a row; the next page starts after it. The position is the row's sort key, so
// a report created or changed while someone pages can't shift, repeat or skip the rows after it
// (an offset would). The sort key always ends in (createdAt, id), which is unique.
//
//   priority  → (rank, createdAt, id), all ascending
//   oldest    → (createdAt, id), ascending
//   newest    → (createdAt, id), descending
//
// The cursor is that key as base64url JSON. It is opaque to clients and only valid for the
// filters and sort of the request that produced it.

type Key = [rank: number, createdAt: number, id: string] | [createdAt: number, id: string];

const RANK = { critical: 0, high: 1, medium: 2, low: 3 } as const;
/** The same order as `priorityRank` in SQL: no priority yet comes last. */
const rankOf = (priority: Report["priority"]) => (priority ? RANK[priority] : 4);

const toBase64Url = (s: string) => btoa(String.fromCharCode(...new TextEncoder().encode(s))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const fromBase64Url = (s: string) => new TextDecoder().decode(Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0)));

export function encodeCursor(sort: QueueFilters["sort"], r: Pick<Report, "priority" | "createdAt" | "id">): string {
  const key: Key = sort === "priority" ? [rankOf(r.priority), r.createdAt, r.id] : [r.createdAt, r.id];
  return toBase64Url(JSON.stringify(key));
}

/** The key a cursor stands for; a malformed or foreign cursor is the caller's mistake (400). */
export function decodeCursor(sort: QueueFilters["sort"], cursor: string): Key {
  const bad = () => new AppError("invalid_input", undefined, { cursor: ["Not a cursor of this list."] });
  let key: unknown;
  try {
    key = JSON.parse(fromBase64Url(cursor));
  } catch {
    throw bad();
  }
  const ok =
    Array.isArray(key) &&
    (sort === "priority"
      ? key.length === 3 && Number.isInteger(key[0]) && key[0] >= 0 && key[0] <= 4 && Number.isFinite(key[1]) && typeof key[2] === "string"
      : key.length === 2 && Number.isFinite(key[0]) && typeof key[1] === "string");
  if (!ok) throw bad();
  return key as Key;
}

/** Only the rows after the cursor, in the order of `queueOrder(sort)`. */
export function afterCursor(sort: QueueFilters["sort"], cursor: string): SQL {
  const key = decodeCursor(sort, cursor);
  if (sort === "priority") return sql`(${priorityRank}, ${reports.createdAt}, ${reports.id}) > (${key[0]}, ${key[1]}, ${key[2]})`;
  const op = sort === "newest" ? sql`<` : sql`>`;
  return sql`(${reports.createdAt}, ${reports.id}) ${op} (${key[0]}, ${key[1]})`;
}

export interface QueuePage {
  reports: Report[];
  /** Pass as `?cursor=` for the next page; null on the last one. */
  nextCursor: string | null;
}

/** One page of a queue: `filters.limit` reports after `filters.cursor`, plus where the next page starts. */
export async function loadQueuePage(db: Db, viewer: Actor, filters: QueueFilters, scope?: SQL): Promise<QueuePage> {
  const where = and(queueWhere(filters, scope), filters.cursor ? afterCursor(filters.sort, filters.cursor) : undefined);
  // One more than asked for: whether it exists tells if there is a next page.
  const rows = await loadReports(db, viewer, where, { orderBy: queueOrder(filters.sort), limit: filters.limit + 1 });
  const page = rows.slice(0, filters.limit);
  const last = page[page.length - 1];
  return { reports: page, nextCursor: rows.length > filters.limit && last ? encodeCursor(filters.sort, last) : null };
}
