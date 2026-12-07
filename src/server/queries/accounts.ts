import "server-only";
import { asc, count, desc, eq, or, sql } from "drizzle-orm";
import type { Db } from "@/db/client";
import { organizationMembers, organizations, organizationUnits, users } from "@/db/schema";
import type { AccountsResponse } from "@/lib/api/types";
import { isBootstrapAdmin } from "@/server/actor";

/** How many accounts one answer holds; `total` says whether there are more. */
const MAX_ACCOUNTS = 200;

/**
 * What `users.name_search` holds and what a search is matched against. SQLite's lower() and LIKE
 * only fold ASCII, so Cyrillic names are lower-cased here (in JavaScript) and stored.
 */
export function searchKey(text: string): string {
  return text.toLowerCase();
}

/**
 * Accounts for the admin's Users page: admins first, then staff, then everyone else by newest.
 * `q` searches name and email. Each comes with the one organization the person works for, if any.
 */
export async function listAccounts(db: Db, q?: string): Promise<AccountsResponse> {
  // instr() rather than LIKE: it has no wildcards to escape (so "50%" means 50%) and D1 refuses
  // LIKE patterns over 50 bytes, which a Cyrillic query reaches in 25 letters. Emails are ASCII.
  const where = q
    ? or(sql`instr(${users.nameSearch}, ${searchKey(q)}) > 0`, sql`instr(lower(${users.email}), ${q.toLowerCase()}) > 0`)
    : undefined;
  const [rows, [{ total }]] = await Promise.all([
    db
      .select({
        id: users.id,
        name: users.name,
        email: users.email,
        emailVerified: users.emailVerified,
        platformRole: users.platformRole,
        bannedAt: users.bannedAt,
        createdAt: users.createdAt,
        memberRole: organizationMembers.role,
        organizationId: organizations.slug,
        unitId: organizationUnits.slug,
      })
      .from(users)
      .leftJoin(organizationMembers, eq(organizationMembers.userId, users.id))
      .leftJoin(organizations, eq(organizations.id, organizationMembers.organizationId))
      .leftJoin(organizationUnits, eq(organizationUnits.id, organizationMembers.unitId))
      .where(where)
      .orderBy(
        sql`case when ${users.platformRole} = 'admin' then 0 when ${organizationMembers.role} is not null then 1 else 2 end`,
        desc(users.createdAt),
        asc(users.id),
      )
      .limit(MAX_ACCOUNTS),
    db.select({ total: count() }).from(users).where(where),
  ]);

  // A user with two memberships would come back twice; the first one (as in getActor) counts.
  const seen = new Set<string>();
  const accounts = rows
    .filter((r) => !seen.has(r.id) && seen.add(r.id))
    .map((r) => {
      const fixedAdmin = isBootstrapAdmin(r);
      return {
        id: r.id,
        name: r.name,
        email: r.email,
        role: r.platformRole === "admin" || fixedAdmin ? ("admin" as const) : (r.memberRole ?? ("citizen" as const)),
        organizationId: r.organizationId ?? undefined,
        unitId: r.unitId ?? undefined,
        banned: r.bannedAt !== null,
        fixedAdmin,
        createdAt: r.createdAt.getTime(),
      };
    });
  return { accounts, total };
}
