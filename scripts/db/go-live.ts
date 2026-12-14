// npm run db:go-live                  shows what would be deleted, and deletes nothing
// npm run db:go-live -- --yes         deletes it
// Add --env dev or --remote (production) to pick the database; the default is the local one.
//
// Turns a database that was filled with `npm run db:seed` into an empty one for real use:
//
//   deleted   every report (with its photos, timeline, flags and "me too"), the audit log,
//             the sample users (…@demo.fixub.invalid) and the sample organizations ("… (demo)")
//   kept      the category tree, real accounts and their access, real organizations
//
// The reference numbers start again at FX-yy-00001. This can't be undone: take a backup first
// (`wrangler d1 export`). After it, turn the sample login off (DEMO_LOGIN) — see "Going live" in the README.
import { count, eq, like, or } from "drizzle-orm";
import * as s from "../../src/db/schema";
import { main, openDatabase, targetFromArgs } from "./env";

void main(async () => {
  const { db, dispose, label } = await openDatabase(targetFromArgs(process.argv));
  try {
    const sampleUsers = like(s.users.email, "%@demo.fixub.invalid");
    const sampleOrgs = or(like(s.organizations.nameEn, "%(demo)"), like(s.organizations.nameMn, "%(демо)"));
    const n = async (query: PromiseLike<{ n: number }[]>) => (await query)[0].n;
    const reports = await n(db.select({ n: count() }).from(s.reports));
    const photos = await n(db.select({ n: count() }).from(s.reportImages));
    const audit = await n(db.select({ n: count() }).from(s.auditEvents));
    const users = await n(db.select({ n: count() }).from(s.users).where(sampleUsers));
    const realUsers = (await n(db.select({ n: count() }).from(s.users))) - users;
    const orgs = await n(db.select({ n: count() }).from(s.organizations).where(sampleOrgs));
    const realOrgs = (await n(db.select({ n: count() }).from(s.organizations))) - orgs;
    console.log(`Database: ${label}`);
    console.log(`  to delete: ${reports} reports, ${photos} photos, ${audit} audit entries, ${users} sample users, ${orgs} sample organizations`);
    console.log(`  to keep:   ${realUsers} real accounts, ${realOrgs} real organizations, the category tree`);

    if (!process.argv.includes("--yes")) {
      console.log("\nNothing was deleted. To delete, run: npm run db:go-live -- --yes");
      return;
    }
    if (realUsers === 0) {
      throw new Error(
        "There is no real account yet, so nobody could sign in afterwards.\n" +
          "Set ADMIN_EMAILS, sign in with Google once, check that /admin/users opens, then run this again.",
      );
    }

    // One batch: D1 runs it as one transaction, so a failure leaves everything as it was.
    await db.batch([
      db.delete(s.reportImages),
      // Duplicates point at other reports: unlink them so the delete order doesn't matter.
      db.update(s.reports).set({ status: "reported", closureReason: null, duplicateOfId: null, resolvedAt: null }),
      db.delete(s.reports), // timeline, confirmations, verdicts and flags go with them
      db.delete(s.auditEvents),
      db.delete(s.rateLimitBuckets),
      db.delete(s.users).where(sampleUsers), // their sessions and memberships go with them
      db.delete(s.organizations).where(sampleOrgs), // their units go with them; categories lose their owner
      db.update(s.counters).set({ value: 0 }).where(eq(s.counters.name, "report_ref")),
    ]);
    console.log("\nDone. The database is empty and ready for real reports.");
    console.log("Photos stored in R2 (if the bucket is in use) are not touched: empty the bucket separately.");
  } finally {
    await dispose();
  }
});
