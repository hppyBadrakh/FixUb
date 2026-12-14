// Throwaway accounts for the user-management and notification tests: never the seeded personas,
// whose sessions the other tests rely on.
import { and, eq, like } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { chunkRows } from "@/db/sql";
import { auditEvents, organizationMembers, organizations, sessions, users } from "@/db/schema";
import { withDb } from "@/server/db";
import { searchKey } from "@/server/queries/accounts";

const PREFIX = "test-user-";

/** Inserts an account that has "signed in" once (it has a session) and returns its id. */
export async function makeUser(name = "Тест Хэрэглэгч"): Promise<string> {
  const id = PREFIX + crypto.randomUUID().slice(0, 12);
  await withDb(async (db) => {
    await db.insert(users).values({ id, name, nameSearch: searchKey(name), email: `${id}@test.fixub.invalid`, emailVerified: true });
    await db.insert(sessions).values({ id: `s-${id}`, userId: id, token: `token-${id}`, expiresAt: new Date(Date.now() + 3_600_000) });
  });
  return id;
}

/** `count` throwaway accounts on the staff of an organization (by slug), written directly. Returns their ids. */
export async function makeStaff(organizationSlug: string, count: number): Promise<string[]> {
  return withDb(async (db) => {
    const [organization] = await db.select({ id: organizations.id }).from(organizations).where(eq(organizations.slug, organizationSlug));
    if (!organization) throw new Error(`No organization ${organizationSlug}. Run npm run db:seed.`);
    const ids = Array.from({ length: count }, () => PREFIX + crypto.randomUUID().slice(0, 12));
    const name = "Тест Ажилтан";
    const people = ids.map((id) => ({ id, name, nameSearch: searchKey(name), email: `${id}@test.fixub.invalid`, emailVerified: true }));
    const members = ids.map((userId) => ({ organizationId: organization.id, userId, role: "org_staff" as const }));
    // D1 binds at most 100 parameters per statement: users has 12 columns, organization_members 5.
    const inserts: BatchItem<"sqlite">[] = [
      ...chunkRows(people, 12).map((rows) => db.insert(users).values(rows)),
      ...chunkRows(members, 5).map((rows) => db.insert(organizationMembers).values(rows)),
    ];
    await db.batch(inserts as [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]]);
    return ids;
  });
}

/** Deletes every throwaway account (memberships and sessions go with it) and its audit trail. */
export async function cleanUpUsers(): Promise<void> {
  await withDb(async (db) => {
    await db.delete(auditEvents).where(and(eq(auditEvents.targetType, "user"), like(auditEvents.targetId, `${PREFIX}%`)));
    await db.delete(users).where(like(users.id, `${PREFIX}%`));
  });
}
