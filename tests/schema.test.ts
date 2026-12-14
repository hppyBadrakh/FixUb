import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { freshDatabase } from "./helpers/d1";

let d1: D1Database;
let dispose: () => Promise<void>;

beforeAll(async () => {
  ({ d1, dispose } = await freshDatabase());
});
afterAll(() => dispose());

const run = (sql: string, ...binds: unknown[]) => d1.prepare(sql).bind(...binds).run();

let n = 0;
const uid = () => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`;

const addOrg = (slug: string) => {
  const id = uid();
  return run("INSERT INTO organizations (id, slug, name_mn, name_en) VALUES (?, ?, 'Байгууллага', 'Org')", id, slug).then(
    () => id,
  );
};

const addUser = async () => {
  const id = `user-${++n}`;
  await run("INSERT INTO users (id, name, email) VALUES (?, 'Test', ?)", id, `${id}@example.com`);
  return id;
};

async function addCategory() {
  const c = await d1.prepare("INSERT INTO categories (slug, name_mn, name_en) VALUES (?, 'Зам', 'Roads') RETURNING id").bind(`c${++n}`).first<{ id: number }>();
  const s = await d1
    .prepare("INSERT INTO subcategories (category_id, slug, name_mn, name_en) VALUES (?, 'pothole', 'Нүх', 'Pothole') RETURNING id")
    .bind(c!.id)
    .first<{ id: number }>();
  return { categoryId: c!.id, subcategoryId: s!.id };
}

async function addReport(over: { ref?: string; lng?: number; lat?: number; reporterId?: string | null; closureReason?: string | null; duplicateOfId?: string | null; status?: string } = {}) {
  const { categoryId, subcategoryId } = await addCategory();
  const id = uid();
  await run(
    `INSERT INTO reports (id, ref, reporter_id, client_request_id, category_id, subcategory_id, description, lng, lat, district, status, closure_reason, duplicate_of_id)
     VALUES (?, ?, ?, ?, ?, ?, 'a description long enough', ?, ?, 'sukhbaatar', ?, ?, ?)`,
    id,
    over.ref ?? `FX-26-${String(++n).padStart(5, "0")}`,
    over.reporterId ?? null,
    uid(),
    categoryId,
    subcategoryId,
    over.lng ?? 106.9,
    over.lat ?? 47.9,
    over.status ?? "reported",
    over.closureReason ?? null,
    over.duplicateOfId ?? null,
  );
  return id;
}

const failsWith = (p: Promise<unknown>, text: string) => expect(p).rejects.toThrow(text);

describe("schema", () => {
  test("slug checks match the old regexes", async () => {
    await addOrg("org-road");
    for (const bad of ["Org", "a", "x y", "a".repeat(61)]) {
      await failsWith(addOrg(bad), "CHECK constraint failed");
    }
  });

  test("report ref check", async () => {
    await addReport({ ref: "FX-26-00001" });
    await addReport({ ref: "FX-26-123456" });
    for (const bad of ["FX-26-0001", "FX-2-00001", "FX-26-0000a"]) {
      await failsWith(addReport({ ref: bad }), "CHECK constraint failed");
    }
  });

  test("duplicate link uses IS", async () => {
    const original = await addReport();
    await failsWith(addReport({ status: "closed", closureReason: "duplicate", duplicateOfId: null }), "CHECK constraint failed");
    await addReport({ status: "closed", closureReason: "duplicate", duplicateOfId: original });
    await addReport({ closureReason: null, duplicateOfId: null });
  });

  test("location range", async () => {
    await failsWith(addReport({ lng: 181 }), "CHECK constraint failed");
    await failsWith(addReport({ lat: -91 }), "CHECK constraint failed");
  });

  test("deleting a user cascades and unlinks", async () => {
    const userId = await addUser();
    await run("INSERT INTO sessions (id, user_id, token, expires_at) VALUES (?, ?, ?, 1)", uid(), userId, `t${++n}`);
    const reportId = await addReport({ reporterId: userId });
    await run(
      "INSERT INTO report_status_events (report_id, to_status, actor_id, actor_kind) VALUES (?, 'reported', ?, 'citizen')",
      reportId,
      userId,
    );
    await run("DELETE FROM users WHERE id = ?", userId);
    expect((await d1.prepare("SELECT count(*) AS c FROM sessions WHERE user_id = ?").bind(userId).first<{ c: number }>())!.c).toBe(0);
    const report = await d1.prepare("SELECT reporter_id FROM reports WHERE id = ?").bind(reportId).first<{ reporter_id: string | null }>();
    expect(report!.reporter_id).toBeNull();
    const event = await d1.prepare("SELECT actor_id FROM report_status_events WHERE report_id = ?").bind(reportId).first<{ actor_id: string | null }>();
    expect(event!.actor_id).toBeNull();
  });

  test("composite unit FK", async () => {
    const orgA = await addOrg("org-a");
    const orgB = await addOrg("org-b");
    const unitId = uid();
    await run("INSERT INTO organization_units (id, organization_id, slug, name_mn, name_en) VALUES (?, ?, 'crew-1', 'Баг', 'Crew')", unitId, orgA);
    const userId = await addUser();
    await failsWith(
      run("INSERT INTO organization_members (organization_id, user_id, role, unit_id) VALUES (?, ?, 'org_staff', ?)", orgB, userId, unitId),
      "FOREIGN KEY constraint failed",
    );
    await run("INSERT INTO organization_members (organization_id, user_id, role, unit_id) VALUES (?, ?, 'org_staff', ?)", orgA, userId, unitId);
  });

  test("counter row exists", async () => {
    const row = await d1.prepare("SELECT value FROM counters WHERE name = 'report_ref'").first<{ value: number }>();
    expect(row!.value).toBe(0);
  });

  test("guards reject", async () => {
    await failsWith(run("INSERT INTO guards (ok) VALUES (0)"), "guard_failed");
  });
});
