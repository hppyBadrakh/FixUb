// GET /api/v1/admin/migrations: which database migrations the live D1 has applied, read from the
// `d1_migrations` table that `wrangler d1 migrations apply` keeps, and whether the phase 1 indexes
// (drizzle/0002_phase1_indexes.sql) really exist. Lets an admin check production after a deploy
// without access to the Cloudflare account.
//
//   { applied: ["0000_daily_redwing.sql", ...] | null, missingIndexes: [] }
//
// Admin only: 401 when signed out, 403 for everyone else. Read-only; no schema changes.
import { sql } from "drizzle-orm";
import { getActor, requireRole } from "@/server/actor";
import { api } from "@/server/api";
import { withDb } from "@/server/db";

/** Indexes that migration 0002 creates. */
const PHASE1_INDEXES = ["report_images_report_idx", "report_status_events_to_status_idx", "reports_public_status_idx"];

export async function GET() {
  return api(() =>
    withDb(async (db) => {
      const actor = await getActor(db);
      requireRole(actor, "admin");
      // null when the table is missing: the database was not migrated with wrangler.
      const applied = await db
        .all<{ name: string }>(sql`select name from d1_migrations order by id`)
        .then((rows) => rows.map((r) => r.name))
        .catch(() => null);
      const present = new Set(
        (await db.all<{ name: string }>(sql`select name from sqlite_master where type = 'index'`)).map((r) => r.name),
      );
      return { applied, missingIndexes: PHASE1_INDEXES.filter((n) => !present.has(n)) };
    }),
  );
}
