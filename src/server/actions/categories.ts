"use server";

// REFERENCE EXAMPLE — a write. Copy this shape for every server action:
//
//   1. Zod        validate the input (shape, lengths, enums).
//   2. getActor() who is calling, then requireRole / requireOrgMember. Never trust the UI.
//      Then rateLimit(): every write is counted per user (limits in src/server/rate-limit.ts).
//   3. Rules      the pure functions in src/lib/domain, which the screens use too.
//   4. D1         read what the rules need, then queue every write in ONE atomically() batch
//                 (src/server/atomic.ts): all of them are saved, or none.
//
// Every action answers `{ ok: true, … }` or `{ ok: false, error }` with a code the screens
// have a text for (src/server/errors.ts).
import { and, eq, notInArray, sql } from "drizzle-orm";
import * as z from "zod";
import { auditEvents, categories, reports, subcategories } from "@/db/schema";
import { checkCategoryTree } from "@/lib/domain/rules";
import { ICON_KEYS } from "@/lib/api/schemas";
import { action } from "@/server/action";
import { getActor, requireRole } from "@/server/actor";
import { atomically } from "@/server/atomic";
import { AppError, constraintKind } from "@/server/errors";
import { rateLimit } from "@/server/rate-limit";
import { purgeShared } from "@/server/shared-cache";

/* 1. Zod: one schema per action. The limits match the CHECK constraints in src/db/schema.ts. */
const slug = z.string().regex(/^[a-z0-9_-]{1,60}$/);
const name = z.object({ mn: z.string().trim().min(1).max(120), en: z.string().trim().min(1).max(120) });
const saveCategoriesSchema = z.object({
  categories: z
    .array(
      z.object({
        id: slug,
        name,
        icon: z.enum(ICON_KEYS),
        subcategories: z.array(z.object({ id: slug, name })).min(1).max(40),
      }),
    )
    .min(1)
    .max(40),
});

/**
 * Admin-only: replace the category tree. Categories and subcategories that reports still use
 * can't be removed (`in_use`); renaming and reordering are always fine.
 */
export async function saveCategories(input: unknown) {
  return action(saveCategoriesSchema, input, async ({ db, input }) => {
    /* 2. Who is calling? Citizens and staff are refused here, whatever the UI showed them. */
    const admin = requireRole(await getActor(db), "admin");
    await rateLimit(db, admin, "console.write");

    /* 3. Rules from src/lib/domain: the same check the editor runs before sending. */
    const problem = checkCategoryTree(input.categories);
    if (problem) throw new AppError(problem);

    /* 4. One batch: either the whole tree is saved or nothing changes. */
    try {
      await atomically(db, async (w) => {
        // The tree is a shared answer (src/server/shared-cache.ts): the next read must be the new one.
        w.afterCommit(() => purgeShared("categories", "organizations"));
        // "Can't remove what reports use." The foreign keys enforce it too (caught below);
        // checking first gives the precise error without relying on a failed statement.
        const used = await db
          .selectDistinct({ category: categories.slug, subcategory: subcategories.slug })
          .from(reports)
          .innerJoin(subcategories, eq(subcategories.id, reports.subcategoryId))
          .innerJoin(categories, eq(categories.id, subcategories.categoryId));
        const kept = new Set(input.categories.flatMap((c) => c.subcategories.map((sc) => `${c.id}/${sc.id}`)));
        if (used.some((u) => !kept.has(`${u.category}/${u.subcategory}`))) throw new AppError("in_use");

        const keepSlugs = input.categories.map((c) => c.id);
        w.add(db.delete(categories).where(notInArray(categories.slug, keepSlugs))); // subcategories cascade

        for (const [i, c] of input.categories.entries()) {
          w.add(
            db
              .insert(categories)
              .values({ slug: c.id, nameMn: c.name.mn, nameEn: c.name.en, icon: c.icon, sortOrder: i })
              .onConflictDoUpdate({
                target: categories.slug,
                set: { nameMn: c.name.mn, nameEn: c.name.en, icon: c.icon, sortOrder: i },
              }),
          );
          // The category's id, new or old, as the statement above left it.
          const categoryId = sql`(SELECT ${categories.id} FROM ${categories} WHERE ${categories.slug} = ${c.id})`;

          const keepSubSlugs = c.subcategories.map((sc) => sc.id);
          w.add(db.delete(subcategories).where(and(eq(subcategories.categoryId, categoryId), notInArray(subcategories.slug, keepSubSlugs))));
          for (const [j, sc] of c.subcategories.entries()) {
            w.add(
              db
                .insert(subcategories)
                .values({ categoryId, slug: sc.id, nameMn: sc.name.mn, nameEn: sc.name.en, sortOrder: j })
                .onConflictDoUpdate({
                  target: [subcategories.categoryId, subcategories.slug],
                  set: { nameMn: sc.name.mn, nameEn: sc.name.en, sortOrder: j },
                }),
            );
          }
        }

        // Admin actions leave an audit trail, saved in the same batch.
        w.add(
          db.insert(auditEvents).values({
            actorId: admin.id,
            action: "categories.save",
            targetType: "categories",
            targetId: "tree",
            metadata: { categories: input.categories.length },
          }),
        );
      });
    } catch (err) {
      // A report filed between our check and the batch: the foreign key still stops it.
      if (constraintKind(err) === "foreign_key") throw new AppError("in_use");
      throw err;
    }

    // Return only what the screen needs. It then re-reads the tree with `mutate()` (see the screen).
    return {};
  });
}
