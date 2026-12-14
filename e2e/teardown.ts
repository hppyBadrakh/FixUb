// Runs once after all tests: removes what they left in the local D1 database (.wrangler/state),
// the one `npm run dev` served. Photos live in R2 and are left behind: they are unreferenced files.
import { and, eq, inArray, isNull, like } from "drizzle-orm";
import { openDatabase } from "../scripts/db/env";
import { auditEvents, rateLimitBuckets, reportImages, reports } from "../src/db/schema";
import { TEST_PHOTO } from "./helpers";

export default async function teardown(): Promise<void> {
  const { db, dispose } = await openDatabase("local");
  try {
    // Reports the tests filed (their descriptions start with "E2E:"), with their audit trail.
    const filed = (await db.select({ id: reports.id }).from(reports).where(like(reports.description, "E2E:%"))).map((r) => r.id);
    if (filed.length) {
      await db.delete(auditEvents).where(and(eq(auditEvents.targetType, "report"), inArray(auditEvents.targetId, filed)));
      await db.delete(reports).where(inArray(reports.id, filed));
    }
    await db
      .delete(reportImages)
      .where(and(isNull(reportImages.reportId), eq(reportImages.width, TEST_PHOTO.width), eq(reportImages.height, TEST_PHOTO.height)));
    await db.delete(rateLimitBuckets).where(like(rateLimitBuckets.key, "%:user:u-%"));
  } finally {
    await dispose();
  }
}
