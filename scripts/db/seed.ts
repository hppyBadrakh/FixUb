// npm run db:seed                       load the sample data into an EMPTY local database
// npm run db:seed -- --force            replace whatever is there with the sample data
// npm run db:seed -- --env dev [--force]  the same on fixub-dev
//
// Never on production: the sample data would replace the real reports.
import { isDatabaseEmpty, seedDatabase } from "../../src/db/seed";
import { main, openDatabase, targetFromArgs } from "./env";

void main(async () => {
  const force = process.argv.includes("--force");
  const target = targetFromArgs(process.argv);
  if (target === "production") throw new Error("db:seed does not run on production: it would delete the real data.");
  const { db, dispose, label } = await openDatabase(target);
  try {
    if (!force && !(await isDatabaseEmpty(db))) {
      throw new Error(
        `${label} already has data. Seeding deletes everything in it.\n` +
          "Run `npm run db:seed -- --force` to replace the data, or `npm run db:reset` to rebuild the database.",
      );
    }
    console.log(`Seeding ${label} …`);
    const n = await seedDatabase(db);
    console.log(
      `Seeded ${n.reports} reports, ${n.organizations} organizations (${n.units} units), ` +
        `${n.categories} categories (${n.subcategories} subcategories), ${n.users} users, ` +
        `${n.statusEvents} status events, ${n.confirmations} confirmations, ${n.feedback} verdicts, ${n.flags} flags.`,
    );
  } finally {
    await dispose();
  }
});
