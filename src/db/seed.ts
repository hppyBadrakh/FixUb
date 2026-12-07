// Loads the demo's sample data into D1: the same 32 reports, organizations, units,
// categories and users that `buildSeedState()` gives the localStorage demo.
//
// It converts the demo state instead of keeping a second copy of the data, so the two can't
// drift apart. Run it with `npm run db:seed` (scripts/db/seed.ts). Node only: uses node:crypto.
import { createHash } from "node:crypto";
import { count, getTableColumns, sql } from "drizzle-orm";
import type { SQLiteTable } from "drizzle-orm/sqlite-core";
import { buildSeedState } from "../lib/data/seed";
import { CONSENT_VERSION } from "../lib/meta";
import type { DemoState, StatusTimelineEvent } from "../lib/types";
import type { BatchItem } from "drizzle-orm/batch";
import type { Db } from "./client";
import * as s from "./schema";
import { chunkRows } from "./sql";

/** Stable UUID for a seeded row, so ids survive `db:reset` and links keep working. */
export function seedUuid(name: string): string {
  const h = createHash("sha1").update(`fixub-seed:${name}`).digest();
  h[6] = (h[6] & 0x0f) | 0x50; // version 5
  h[8] = (h[8] & 0x3f) | 0x80; // RFC 4122 variant
  const x = h.subarray(0, 16).toString("hex");
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}

/** Demo ids ("seed-0", "org-road", "unit-road-a") → database ids. */
export const seedIds = {
  report: (demoId: string) => seedUuid(`report:${demoId}`),
  organization: (demoId: string) => seedUuid(`org:${demoId}`),
  unit: (demoId: string) => seedUuid(`unit:${demoId}`),
};

/** Seeded accounts never receive mail: `.invalid` is reserved and can't be registered. */
export const seedEmail = (userId: string) => `${userId}@demo.fixub.invalid`;

export interface SeedSummary {
  users: number;
  organizations: number;
  units: number;
  categories: number;
  subcategories: number;
  reports: number;
  statusEvents: number;
  confirmations: number;
  feedback: number;
  flags: number;
}

export async function isDatabaseEmpty(db: Db): Promise<boolean> {
  const [users] = await db.select({ n: count() }).from(s.users);
  const [reports] = await db.select({ n: count() }).from(s.reports);
  return users.n + reports.n === 0;
}

/** The highest report number among the sample refs ("FX-26-04133" → 4133). */
function highestSequence(refs: string[]): number {
  return Math.max(0, ...refs.map((ref) => Number(ref.slice(6))));
}

/**
 * Replaces ALL data with the sample data, in one batch (D1 runs a batch as one transaction).
 * `now` anchors the reports' ages ("5 days ago"), exactly as in the demo.
 *
 * A batch can't use the id a previous insert generated, so rows that other rows point at
 * (categories, subcategories, status events) get their ids here instead of from the database.
 */
export async function seedDatabase(db: Db, now: number = Date.now()): Promise<SeedSummary> {
  const state: DemoState = buildSeedState(now);
  const adminId = state.users.find((u) => u.role === "admin")!.id;
  const statements: BatchItem<"sqlite">[] = [];
  // drizzle binds every column of the table, so its column count sizes the chunks.
  const insert = <T extends SQLiteTable>(table: T, rows: T["$inferInsert"][]) => {
    for (const chunk of chunkRows(rows, Object.keys(getTableColumns(table)).length)) {
      statements.push(db.insert(table).values(chunk));
    }
  };

  // Everything else references these tables, so deleting them (children first where a foreign key
  // has no cascade) empties the whole schema.
  statements.push(
    db.delete(s.reports),
    db.delete(s.auditEvents),
    db.delete(s.rateLimitBuckets),
    db.delete(s.verifications),
    db.delete(s.users),
    db.delete(s.categories),
    db.delete(s.organizations),
  );

  /* ---- users: the 8 demo personas, plus the anonymous citizens behind the sample activity ---- */
  const backgroundIds = new Set<string>();
  for (const r of state.reports) {
    if (r.reporterId) backgroundIds.add(r.reporterId);
    for (const id of r.confirmations) backgroundIds.add(id);
    for (const f of r.feedback) backgroundIds.add(f.userId);
    for (const f of r.flags) backgroundIds.add(f.userId);
  }
  for (const u of state.users) backgroundIds.delete(u.id);
  const createdAt = new Date(now - 60 * 864e5);
  const userRows: (typeof s.users.$inferInsert)[] = [
    ...state.users.map((u) => ({
      id: u.id,
      name: u.name,
      nameSearch: u.name.toLowerCase(),
      email: seedEmail(u.id),
      emailVerified: true,
      platformRole: u.role === "admin" ? ("admin" as const) : ("citizen" as const),
      consentedAt: createdAt,
      consentVersion: CONSENT_VERSION,
      createdAt,
      updatedAt: createdAt,
    })),
    ...[...backgroundIds].sort().map((id) => ({
      id,
      name: "Иргэн",
      nameSearch: "иргэн",
      email: seedEmail(id),
      emailVerified: true,
      createdAt,
      updatedAt: createdAt,
    })),
  ];
  insert(s.users, userRows);

  /* ---- organizations, units, members ---- */
  insert(
    s.organizations,
    state.organizations.map((o) => ({
      id: seedIds.organization(o.id),
      slug: o.id,
      nameMn: o.name.mn,
      nameEn: o.name.en,
      isActive: o.isActive,
      createdAt,
    })),
  );
  const unitRows = state.organizations.flatMap((o) =>
    o.units.map((u, i) => ({
      id: seedIds.unit(u.id),
      organizationId: seedIds.organization(o.id),
      slug: u.id,
      nameMn: u.name.mn,
      nameEn: u.name.en,
      sortOrder: i,
      createdAt,
    })),
  );
  insert(s.organizationUnits, unitRows);
  insert(
    s.organizationMembers,
    state.users
      .filter((u) => u.organizationId && (u.role === "org_staff" || u.role === "org_manager"))
      .map((u) => ({
        organizationId: seedIds.organization(u.organizationId!),
        userId: u.id,
        role: u.role as "org_staff" | "org_manager",
        unitId: u.unitId ? seedIds.unit(u.unitId) : null,
        createdAt,
      })),
  );

  /* ---- categories → subcategories ---- */
  const categoryId = new Map(state.categories.map((c, i) => [c.id, i + 1]));
  insert(
    s.categories,
    state.categories.map((c, i) => {
      const owner = state.organizations.find((o) => o.categories.includes(c.id));
      return {
        id: categoryId.get(c.id)!,
        slug: c.id,
        nameMn: c.name.mn,
        nameEn: c.name.en,
        icon: c.icon,
        defaultOrganizationId: owner ? seedIds.organization(owner.id) : null,
        sortOrder: i,
      };
    }),
  );
  const subcategoryId = new Map<string, number>();
  const subcategoryRows = state.categories.flatMap((c) =>
    c.subcategories.map((sc, i) => {
      const id = subcategoryId.size + 1;
      subcategoryId.set(`${c.id}/${sc.id}`, id);
      return {
        id,
        categoryId: categoryId.get(c.id)!,
        slug: sc.id,
        nameMn: sc.name.mn,
        nameEn: sc.name.en,
        sortOrder: i,
      };
    }),
  );
  insert(s.subcategories, subcategoryRows);

  /* ---- reports ---- */
  insert(
    s.reports,
    state.reports.map((r) => ({
      id: seedIds.report(r.id),
      ref: r.ref,
      reporterId: r.reporterId,
      clientRequestId: seedUuid(`request:${r.id}`),
      categoryId: categoryId.get(r.category)!,
      subcategoryId: subcategoryId.get(`${r.category}/${r.subcategory}`)!,
      priority: r.priority,
      prioritySetBy: r.priorityDecision ? adminId : null,
      prioritySetAt: r.priorityDecision ? new Date(r.priorityDecision.at) : null,
      priorityNote: r.priorityDecision?.note ?? null,
      description: r.description,
      descriptionEn: r.descriptionEn ?? null,
      lng: r.lng,
      lat: r.lat,
      locationAccuracyM: r.accuracyM ?? null,
      addressHint: r.addressHint,
      addressHintEn: r.addressHintEn ?? null,
      district: r.district,
      status: r.status,
      closureReason: r.closureReason ?? null,
      duplicateOfId: r.duplicateOfId ? seedIds.report(r.duplicateOfId) : null,
      visibility: r.visibility,
      assignedOrganizationId: r.organizationId ? seedIds.organization(r.organizationId) : null,
      assignedUnitId: r.unitId ? seedIds.unit(r.unitId) : null,
      confirmationCount: r.confirmations.length,
      version: r.version,
      createdAt: new Date(r.createdAt),
      updatedAt: new Date(r.updatedAt),
      statusChangedAt: new Date(r.statusChangedAt),
      resolvedAt: r.status === "resolved" ? new Date(r.statusChangedAt) : null,
    })),
  );

  /* ---- timeline: status changes → report_status_events, assignments → audit_events ---- */
  let nextEventId = 1;
  const statusEvents = state.reports.flatMap((r) =>
    r.timeline
      .filter((e): e is StatusTimelineEvent => e.type === "status")
      .map((e) => ({
        id: nextEventId++,
        reportId: seedIds.report(r.id),
        fromStatus: e.from,
        toStatus: e.to,
        closureReason: e.reason ?? null,
        // The creation event is the reporter's; staff steps are shown under the organization's name.
        actorId: e.from === null ? r.reporterId : null,
        actorKind: e.actorKind,
        actorOrganizationId: e.from !== null && r.organizationId ? seedIds.organization(r.organizationId) : null,
        publicNote: e.note ?? null,
        createdAt: new Date(e.at),
      })),
  );
  insert(s.reportStatusEvents, statusEvents);
  // Citizen verdicts belong to the latest resolution of their report.
  const resolutionEventId = new Map<string, number>();
  for (const e of statusEvents) if (e.toStatus === "resolved") resolutionEventId.set(e.reportId, e.id);

  insert(
    s.auditEvents,
    state.reports.flatMap((r) =>
      r.timeline
        .filter((e) => e.type === "assigned")
        .map((e) => ({
          actorId: adminId,
          action: "report.assign",
          targetType: "report",
          targetId: seedIds.report(r.id),
          metadata: {
            organizationId: seedIds.organization(e.organizationId),
            unitId: e.unitId ? seedIds.unit(e.unitId) : null,
          },
          createdAt: new Date(e.at),
        })),
    ),
  );

  /* ---- citizen signals ---- */
  const confirmations = state.reports.flatMap((r) =>
    r.confirmations.map((userId, k) => ({
      reportId: seedIds.report(r.id),
      userId,
      // Spread between creation and now, so "me too" doesn't all land at the same instant.
      createdAt: new Date(r.createdAt + ((now - r.createdAt) * (k + 1)) / (r.confirmations.length + 1)),
    })),
  );
  insert(s.reportConfirmations, confirmations);

  const feedback = state.reports.flatMap((r) =>
    r.feedback.map((f) => ({
      resolutionEventId: resolutionEventId.get(seedIds.report(r.id))!,
      userId: f.userId,
      verdict: f.verdict,
      createdAt: new Date(Math.min(r.statusChangedAt + 36e5, now)),
    })),
  );
  insert(s.resolutionFeedback, feedback);

  const flags = state.reports.flatMap((r) =>
    r.flags.map((f) => ({
      reportId: seedIds.report(r.id),
      flaggerId: f.userId,
      reason: f.reason,
      details: f.details ?? null,
      status: f.status,
      createdAt: new Date(Math.min(f.at, now)),
    })),
  );
  insert(s.moderationFlags, flags);

  // The next new report continues the reference numbers: FX-26-04133.
  const seq = highestSequence(state.reports.map((r) => r.ref));
  statements.push(
    db
      .insert(s.counters)
      .values({ name: "report_ref", value: seq })
      .onConflictDoUpdate({ target: s.counters.name, set: { value: seq } }),
  );

  await db.batch(statements as [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]]);

  return {
    users: userRows.length,
    organizations: state.organizations.length,
    units: unitRows.length,
    categories: state.categories.length,
    subcategories: subcategoryRows.length,
    reports: state.reports.length,
    statusEvents: statusEvents.length,
    confirmations: confirmations.length,
    feedback: feedback.length,
    flags: flags.length,
  };
}
