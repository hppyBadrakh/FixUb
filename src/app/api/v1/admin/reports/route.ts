// GET /api/v1/admin/reports: the admin's view of every report, hidden ones included, with what
// only admins see: the flags and the internal note on the priority.
//
//   ?status=reported,in_progress   comma-separated statuses
//   ?priority=critical,pending     comma-separated; "pending" = no priority yet
//   ?category=roads                category slug
//   ?organizationId=org-road|none  organization slug; "none" = not assigned to anyone
//   ?sort=priority|oldest|newest   default priority (critical first, then oldest first)
//   ?subcategory=pothole&district=sukhbaatar&visibility=visible|hidden
//   ?flags=open|none               only reports with, or without, an open flag
//   ?review=1                      open, visible reports with no priority or no organization yet
//   ?recent=1                      open reports and those whose status changed in the last 90 days
//   ?q=text                        reference, place, description or district contains the text
//   ?limit=100                     1 to 1000 (default 1000)
//   ?cursor=...                    the previous answer's `nextCursor`: the page after it
//
// The answer is `{ changes, reports, nextCursor }`; `nextCursor` is null on the last page. Pages follow a
// keyset (the sort key, then created_at and id), so reports created meanwhile never shift them.
//
// Admin only: 401 when signed out, 403 for everyone else.
import type { ConsoleAnswer, ReportsResponse } from "@/lib/api/types";
import { getActor, requireRole } from "@/server/actor";
import { api } from "@/server/api";
import { lastChange } from "@/server/changes";
import { withDb } from "@/server/db";
import { parseSearchParams } from "@/server/parse";
import { loadQueuePage } from "@/server/queries/queues";
import { queueFiltersSchema } from "@/server/schemas";

export async function GET(request: Request) {
  return api<ConsoleAnswer<ReportsResponse>>(() =>
    withDb(async (db) => {
      const [actor, changes] = await Promise.all([getActor(db), lastChange(db)]);
      const admin = requireRole(actor, "admin");
      const filters = parseSearchParams(queueFiltersSchema, request);
      return { changes, ...(await loadQueuePage(db, admin, filters)) };
    }),
  );
}
