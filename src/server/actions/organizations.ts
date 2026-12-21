"use server";

// Admin only: create or change an organization, its repair units and the categories it is the
// suggested owner of. Takes the `Organization` object the organizations page edits.
import { and, eq, inArray, notInArray, sql } from "drizzle-orm";
import * as z from "zod";
import { auditEvents, categories, organizations, organizationUnits } from "@/db/schema";
import { action } from "@/server/action";
import { getActor, requireRole } from "@/server/actor";
import { atomically } from "@/server/atomic";
import { recordChange } from "@/server/changes";
import { AppError, constraintKind } from "@/server/errors";
import { rateLimit } from "@/server/rate-limit";
import { purgeShared } from "@/server/shared-cache";

// Ids are slugs. The limits match the CHECK constraints in src/db/schema.ts.
const slug = z.string().regex(/^[a-z0-9-]{2,60}$/);
const name = (min: number) => z.object({ mn: z.string().trim().min(min).max(120), en: z.string().trim().min(min).max(120) });
const saveOrganizationSchema = z.object({
  organization: z.object({
    id: slug,
    name: name(2),
    units: z.array(z.object({ id: slug, name: name(1) })).max(50),
    /** Category slugs this organization is the suggested owner of. */
    categories: z.array(z.string().regex(/^[a-z0-9_-]{1,60}$/)).max(40),
    isActive: z.boolean(),
  }),
});

/**
 * Saves one organization. A category has exactly one suggested owner, so claiming one takes it
 * from whoever had it. A unit that reports or staff still belong to can't be removed (`in_use`).
 */
export async function saveOrganization(input: unknown) {
  return action(saveOrganizationSchema, input, async ({ db, input }) => {
    const admin = requireRole(await getActor(db), "admin");
    await rateLimit(db, admin, "console.write");
    const org = input.organization;
    const unitSlugs = org.units.map((u) => u.id);
    if (new Set(unitSlugs).size !== unitSlugs.length) throw new AppError("invalid_input", "Two units have the same id.");

    try {
      // Nothing to read first, so nothing to guard: the batch writes the organization as given.
      await atomically(db, async (w) => {
        w.afterCommit(() => purgeShared("organizations", "categories"));
        recordChange(db, w); // timelines and the activity feed name the organization
        // The id is used only if the slug is new: an existing organization keeps its own.
        w.add(
          db
            .insert(organizations)
            .values({ id: crypto.randomUUID(), slug: org.id, nameMn: org.name.mn, nameEn: org.name.en, isActive: org.isActive })
            .onConflictDoUpdate({ target: organizations.slug, set: { nameMn: org.name.mn, nameEn: org.name.en, isActive: org.isActive } }),
        );
        // Its id, new or old, as the statement above left it.
        const orgId = sql`(SELECT ${organizations.id} FROM ${organizations} WHERE ${organizations.slug} = ${org.id})`;

        const mine = eq(organizationUnits.organizationId, orgId);
        w.add(db.delete(organizationUnits).where(unitSlugs.length ? and(mine, notInArray(organizationUnits.slug, unitSlugs)) : mine));
        for (const [i, unit] of org.units.entries()) {
          w.add(
            db
              .insert(organizationUnits)
              .values({ organizationId: orgId, slug: unit.id, nameMn: unit.name.mn, nameEn: unit.name.en, sortOrder: i })
              .onConflictDoUpdate({
                target: [organizationUnits.organizationId, organizationUnits.slug],
                set: { nameMn: unit.name.mn, nameEn: unit.name.en, sortOrder: i },
              }),
          );
        }

        // Give up the categories that are no longer listed, then claim the listed ones.
        const owned = eq(categories.defaultOrganizationId, orgId);
        w.add(
          db
            .update(categories)
            .set({ defaultOrganizationId: null })
            .where(org.categories.length ? and(owned, notInArray(categories.slug, org.categories)) : owned),
        );
        if (org.categories.length) {
          w.add(db.update(categories).set({ defaultOrganizationId: orgId }).where(inArray(categories.slug, org.categories)));
        }

        w.add(
          db.insert(auditEvents).values({
            actorId: admin.id,
            action: "organization.save",
            targetType: "organization",
            targetId: orgId,
            metadata: { slug: org.id, units: org.units.length, categories: org.categories.length },
          }),
        );
      });
    } catch (err) {
      // A removed unit still has reports assigned to it, or staff who belong to it.
      if (constraintKind(err) === "foreign_key") throw new AppError("in_use");
      throw err;
    }
    return {};
  });
}
