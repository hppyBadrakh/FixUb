import { describe, expect, test } from "vitest";
import {
  TABLE_ORDER,
  counterValue,
  orderReports,
  sourceSelect,
  toD1Row,
  toSqlFile,
  type SqlValue,
  type TableName,
} from "../scripts/db/neon-transform";
import { freshDatabase } from "./helpers/d1";

const T = new Date("2026-11-22T10:15:30.123Z");

describe("toD1Row", () => {
  test("timestamps become milliseconds", () => {
    const row = toD1Row("sessions", {
      id: "s1", user_id: "u1", token: "t", expires_at: new Date("2026-11-22T10:15:30.123Z"),
    });
    expect(row.expires_at).toBe(Date.UTC(2026, 10, 22, 10, 15, 30, 123));
  });

  test("false stays 0, null stays NULL", () => {
    const row = toD1Row("users", { id: "u", name: "A", email: "a@b.c", email_verified: false, banned_at: null });
    expect(row.email_verified).toBe(0);
    expect(row.banned_at).toBeNull();
  });

  test("jsonb becomes JSON text", () => {
    expect(toD1Row("audit_events", { metadata: { a: 1 } }).metadata).toBe('{"a":1}');
  });

  test("bigint strings become numbers", () => {
    expect(toD1Row("audit_events", { id: "4187" }).id).toBe(4187);
  });

  test("users get name_search", () => {
    expect(toD1Row("users", { id: "u", name: "Батбаяр" }).name_search).toBe("батбаяр");
  });

  test("columns D1 does not have are dropped", () => {
    expect(Object.keys(toD1Row("reports", { id: "r", location: "0101000020E6100000" }))).toEqual(["id"]);
  });

  test("a report is read with its point as lng and lat", () => {
    expect(sourceSelect("reports")).toContain("ST_X(location) AS lng");
    expect(sourceSelect("reports")).toContain("ST_Y(location) AS lat");
  });
});

test("orderReports puts targets first", () => {
  const a = { id: "A", duplicate_of_id: null };
  const b = { id: "B", duplicate_of_id: "A" };
  const c = { id: "C", duplicate_of_id: "B" };
  expect(orderReports([c, a, b]).map((r) => r.id)).toEqual(["A", "B", "C"]);
});

test("counterValue follows nextval semantics", () => {
  expect(counterValue({ last_value: "4187", is_called: true })).toBe(4187);
  expect(counterValue({ last_value: "1", is_called: false })).toBe(0);
});

async function load(sqlText: string, d1: D1Database) {
  await d1.exec(sqlText);
}

test("a quote and a line break in text survive", async () => {
  const { d1, dispose } = await freshDatabase();
  try {
    const description = "it's a pothole\nand a second line\r\nthird";
    const rows = fixture();
    rows.reports!.find((r) => r.id === "r2")!.description = description;
    await load(toSqlFile(rows, 1, { replace: false }), d1);
    const got = await d1.prepare("SELECT description FROM reports WHERE id = 'r2'").first<{ description: string }>();
    expect(got?.description).toBe(description);
  } finally {
    await dispose();
  }
});

test("the generated file loads into a fresh D1", async () => {
  const { d1, dispose } = await freshDatabase();
  try {
    const rows = fixture();
    await load(toSqlFile(rows, 7, { replace: false }), d1);
    for (const table of TABLE_ORDER) {
      const n = await d1.prepare(`SELECT count(*) AS n FROM ${table}`).first<{ n: number }>();
      expect(n?.n, table).toBe(rows[table]?.length ?? 0);
    }
    const counter = await d1.prepare("SELECT value FROM counters WHERE name = 'report_ref'").first<{ value: number }>();
    expect(counter?.value).toBe(7);
    const broken = await d1.prepare("PRAGMA foreign_key_check").all();
    expect(broken.results).toEqual([]);

    // A second load with replace swaps the rows instead of failing on the unique keys.
    await load(toSqlFile(rows, 8, { replace: true }), d1);
    const users = await d1.prepare("SELECT count(*) AS n FROM users").first<{ n: number }>();
    expect(users?.n).toBe(1);
  } finally {
    await dispose();
  }
});

// One row per table, a duplicate report listed before its target, and a completion photo.
function fixture(): Partial<Record<TableName, Record<string, SqlValue>[]>> {
  const pg = (table: TableName, row: Record<string, unknown>) => toD1Row(table, row);
  const report = (id: string, ref: string, extra: Record<string, unknown> = {}) => ({
    id, ref, reporter_id: "u1", client_request_id: id, category_id: 1, subcategory_id: 1,
    description: "A pothole on the road", lng: 106.9, lat: 47.9, district: "sukhbaatar",
    status: "reported", visibility: "visible", confirmation_count: 1, version: 1,
    created_at: T, updated_at: T, status_changed_at: T, ...extra,
  });
  return {
    users: [pg("users", { id: "u1", name: "Батбаяр", email: "u1@example.com", email_verified: true, platform_role: "citizen", created_at: T, updated_at: T })],
    organizations: [pg("organizations", { id: "o1", slug: "ub-roads", name_mn: "Зам", name_en: "Roads", is_active: true, created_at: T })],
    organization_units: [pg("organization_units", { id: "ou1", organization_id: "o1", slug: "crew-a", name_mn: "Баг", name_en: "Crew A", is_active: true, sort_order: 0, created_at: T })],
    organization_members: [pg("organization_members", { organization_id: "o1", user_id: "u1", role: "org_staff", unit_id: "ou1", created_at: T })],
    categories: [pg("categories", { id: 1, slug: "roads", name_mn: "Зам", name_en: "Roads", icon: "road", default_organization_id: "o1", is_active: true, sort_order: 0 })],
    subcategories: [pg("subcategories", { id: 1, category_id: 1, slug: "pothole", name_mn: "Нүх", name_en: "Pothole", is_active: true, sort_order: 0 })],
    reports: orderReports([
      pg("reports", report("r1", "FX-26-00002", { status: "closed", closure_reason: "duplicate", duplicate_of_id: "r2" })),
      pg("reports", report("r2", "FX-26-00001")),
    ] as (Record<string, SqlValue> & { id: string; duplicate_of_id: string | null })[]),
    report_status_events: [
      pg("report_status_events", { id: "1", report_id: "r2", from_status: null, to_status: "reported", actor_kind: "citizen", created_at: T }),
    ],
    report_images: [
      pg("report_images", { id: "i1", report_id: "r2", uploaded_by: "u1", status_event_id: "1", storage_key: "photos/i1.jpg", content_type: "image/jpeg", width: 10, height: 10, bytes: 100, position: 0, created_at: T }),
    ],
    report_confirmations: [pg("report_confirmations", { report_id: "r2", user_id: "u1", created_at: T })],
    resolution_feedback: [pg("resolution_feedback", { resolution_event_id: "1", user_id: "u1", verdict: "fixed", created_at: T })],
    moderation_flags: [pg("moderation_flags", { id: "m1", report_id: "r2", flagger_id: "u1", reason: "spam", status: "open", created_at: T })],
    audit_events: [pg("audit_events", { id: "1", actor_id: "u1", action: "report.hide", target_type: "report", target_id: "r2", metadata: { a: 1 }, created_at: T })],
    notifications: [pg("notifications", { id: "1", user_id: "u1", type: "report.status", report_id: "r2", data: { to: "resolved" }, read_at: null, created_at: T })],
    push_subscriptions: [pg("push_subscriptions", { id: "1", user_id: "u1", endpoint: "https://push.example/1", p256dh: "k", auth: "a", lang: "mn", created_at: T, updated_at: T })],
    rate_limit_buckets: [pg("rate_limit_buckets", { key: "report.create:user:u1", window_start: T, count: 1 })],
    sessions: [pg("sessions", { id: "s1", user_id: "u1", token: "tok", expires_at: T, created_at: T, updated_at: T })],
    accounts: [pg("accounts", { id: "a1", user_id: "u1", account_id: "u1", provider_id: "credential", created_at: T, updated_at: T })],
    verifications: [pg("verifications", { id: "v1", identifier: "u1@example.com", value: "x", expires_at: T, created_at: T, updated_at: T })],
  };
}
