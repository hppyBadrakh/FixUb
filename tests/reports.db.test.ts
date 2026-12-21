// The report loop on the server: what each action changes, and what each kind of viewer then sees.
import { afterAll, describe, expect, it } from "vitest";
import { GET as adminReports } from "@/app/api/v1/admin/reports/route";
import { GET as notificationsRoute } from "@/app/api/v1/notifications/route";
import { GET as servePhoto } from "@/app/api/v1/photos/[id]/route";
import { GET as listReports } from "@/app/api/v1/reports/route";
import { GET as signalsRoute } from "@/app/api/v1/me/signals/route";
import { GET as categoriesRoute } from "@/app/api/v1/categories/route";
import { GET as organizationsRoute } from "@/app/api/v1/organizations/route";
import { GET as statisticsRoute } from "@/app/api/v1/statistics/route";
import { GET as staffReports } from "@/app/api/v1/staff/reports/route";
import { and, eq } from "drizzle-orm";
import { GET as oneReport } from "@/app/api/v1/reports/[id]/route";
import { auditEvents, counters, notifications, organizations, reportImages, reports as reportsTable, reportStatusEvents, users } from "@/db/schema";
import { whereInBox } from "@/server/queries/reports";
import { CONSENT_VERSION } from "@/lib/meta";
import { notificationText } from "@/lib/notification-text";
import { withMySignals } from "@/lib/my-signals";
import type { AppNotification, MySignalsResponse, NotificationsResponse } from "@/lib/api/types";
import type { Report, StatusTimelineEvent } from "@/lib/types";
import { acceptTerms, markNotificationsRead } from "@/server/actions/account";
import { saveCategories } from "@/server/actions/categories";
import { saveOrganization } from "@/server/actions/organizations";
import { atomically, type Writes } from "@/server/atomic";
import { withDb } from "@/server/db";
import type { ActionResult } from "@/server/action";
import { moderateReport, undoModeration } from "@/server/actions/moderation";
import { assignReport, changeStatus, setPriority } from "@/server/actions/reports-admin";
import { createReport, flagReport, setVerdict, toggleMeToo } from "@/server/actions/reports-citizen";
import { notify, staffOf } from "@/server/notifications";
import { listCategories } from "@/server/queries/categories";
import { listOrganizations } from "@/server/queries/organizations";
import { beforeNextBatch } from "./helpers/batches";
import { as, PERSONAS, signOutEveryone, type Persona } from "./helpers/personas";
import { cleanUpPhotos, uploadedBy } from "./helpers/photos";
import { addAnswer, addFollowers, cleanUpReports, makeReport, newReportInput, PLACE, rememberReport } from "./helpers/reports";
import { cleanUpUsers, makeStaff } from "./helpers/users";

type Handler = (request: Request) => Promise<Response>;

/** The reports an endpoint gives this persona. */
async function read(persona: Persona, handler: Handler | (() => Promise<Response>), query = ""): Promise<Report[]> {
  const res = await as(persona, () => (handler as Handler)(new Request(`http://localhost:3000/api/v1/reports${query}`)));
  expect(res.status).toBe(200);
  return ((await res.json()) as { data: { reports: Report[] } }).data.reports;
}
const find = async (persona: Persona, handler: Parameters<typeof read>[1], id: string, query = "") =>
  (await read(persona, handler, query)).find((r) => r.id === id);

/** The persona's own "me too" and verdict answers (GET /api/v1/me/signals). */
async function signals(persona: Persona): Promise<MySignalsResponse> {
  const res = await as(persona, () => signalsRoute());
  expect(res.status).toBe(200);
  return ((await res.json()) as { data: MySignalsResponse }).data;
}

/** What the bell shows this persona about one report. */
async function bell(persona: Persona, reportId?: string): Promise<{ unread: number; about: AppNotification[] }> {
  const res = await as(persona, () => notificationsRoute());
  expect(res.status).toBe(200);
  const { notifications, unread } = ((await res.json()) as { data: NotificationsResponse }).data;
  return { unread, about: notifications.filter((n) => n.reportId === reportId) };
}

function ok<T extends object>(result: ActionResult<T>): T {
  expect(result, JSON.stringify(result)).toMatchObject({ ok: true });
  return result as T & { ok: true };
}

/** One row of the reports table, read directly. */
async function row(id: string) {
  const [report] = await withDb((db) => db.select().from(reportsTable).where(eq(reportsTable.id, id)));
  return report;
}

async function create(persona: Exclude<Persona, "signedOut">, change: object = {}) {
  const input = { ...(await newReportInput(persona)), ...change };
  const result = await as(persona, () => createReport(input));
  if (result.ok) rememberReport(result.report.id);
  return { input, result };
}

describe("creating a report", () => {
  afterAll(cleanUpReports);
  afterAll(cleanUpPhotos);
  afterAll(signOutEveryone);

  it("a double submit creates one report", async () => {
    const { input, result } = await create("citizen");
    const first = ok(result).report;
    expect(first.ref).toMatch(/^FX-\d{2}-\d{5,}$/);
    const again = ok(await as("citizen", () => createReport(input))).report;
    expect(again).toEqual(first);
    // Two taps at the very same moment, with the demo form's non-UUID key.
    const twins = await create("citizen", { clientRequestId: "req" + Date.now().toString(36) });
    const [a, b] = await Promise.all([1, 2].map(() => as("citizen", () => createReport(twins.input))));
    expect(ok(a).report.id).toBe(ok(b).report.id);
  });

  it("starts as reported, without a priority, and never says who reported it", async () => {
    const { result } = await create("citizen");
    const id = ok(result).report.id;

    const asVisitor = await find("signedOut", listReports, id);
    expect(asVisitor).toMatchObject({ status: "reported", priority: null, reporterId: null, visibility: "visible", version: 1, ...PLACE });
    expect(asVisitor!.photoIds).toHaveLength(1);
    expect(asVisitor!.timeline).toMatchObject([{ type: "status", from: null, to: "reported", actorKind: "citizen" }]);
    expect(JSON.stringify(asVisitor)).not.toContain(PERSONAS.citizen);

    // The public list is the same for everyone, signed in or not; the reporter's own list knows who they are.
    expect((await find("citizen", listReports, id))!.reporterId).toBeNull();
    expect((await find("citizen", listReports, id, "?mine=1"))!.reporterId).toBe(PERSONAS.citizen);
    expect(await find("otherCitizen", listReports, id, "?mine=1")).toBeUndefined();
  });

  it("asks for the notice to be accepted once, before a first report", async () => {
    await withDb((db) => db.update(users).set({ consentedAt: null, consentVersion: null }).where(eq(users.id, PERSONAS.otherCitizen)));
    try {
      expect((await create("otherCitizen")).result).toMatchObject({ ok: false, error: "consent_required" });
      expect(await as("otherCitizen", () => acceptTerms({ version: "an-old-text" }))).toMatchObject({ ok: false, error: "invalid_input" });
      expect(await as("otherCitizen", () => acceptTerms({ version: CONSENT_VERSION }))).toMatchObject({ ok: true });
      ok((await create("otherCitizen")).result);
    } finally {
      await withDb((db) => db.update(users).set({ consentedAt: new Date(), consentVersion: CONSENT_VERSION }).where(eq(users.id, PERSONAS.otherCitizen)));
    }
  });

  it("refuses a point outside the service area and a description that is too short", async () => {
    expect((await create("citizen", { lng: 2.35, lat: 48.85 })).result).toMatchObject({ ok: false, error: "invalid_input", fieldErrors: { lng: ["out_of_area"] } });
    expect((await create("citizen", { description: "богино" })).result).toMatchObject({ ok: false, error: "invalid_input" });
    expect((await create("citizen", { photoIds: [] })).result).toMatchObject({ ok: false, fieldErrors: { photoIds: ["photo_required"] } });
  });

  it("createReport after import continues the counter", async () => {
    // The import sets the counter to where Neon's sequence was (dev-a: 4187).
    await withDb((db) => db.update(counters).set({ value: 4187 }).where(eq(counters.name, "report_ref")));
    expect(ok((await create("citizen")).result).report.ref).toMatch(/^FX-\d{2}-04188$/);
  });

  it("a photo someone else uploaded is refused and nothing is saved", async () => {
    const theirs = await uploadedBy("otherCitizen");
    const { input, result } = await create("citizen", { photoIds: [theirs] });
    expect(result).toMatchObject({ ok: false, error: "invalid_input" });
    // The counter may have moved on (like a Postgres sequence), but there is no report and the photo is still loose.
    const saved = await withDb((db) =>
      db
        .select({ id: reportsTable.id })
        .from(reportsTable)
        .where(and(eq(reportsTable.reporterId, PERSONAS.citizen), eq(reportsTable.clientRequestId, input.clientRequestId))),
    );
    expect(saved).toEqual([]);
    const [photo] = await withDb((db) => db.select({ reportId: reportImages.reportId }).from(reportImages).where(eq(reportImages.id, theirs)));
    expect(photo.reportId).toBeNull();
  });

  it("is found by the map viewport it lies in, and not by another one", async () => {
    const id = await makeReport();
    const near = `?bbox=${PLACE.lng - 0.001},${PLACE.lat - 0.001},${PLACE.lng + 0.001},${PLACE.lat + 0.001}`;
    expect(await find("signedOut", listReports, id, near)).toBeDefined();
    expect(await find("signedOut", listReports, id, "?bbox=106.70,47.80,106.75,47.85")).toBeUndefined();
    expect(await find("signedOut", listReports, id, `${near}&status=resolved`)).toBeUndefined();
    expect(await find("signedOut", listReports, id, `${near}&status=reported&category=roads`)).toBeDefined();
  });
});

describe("the public list stays a bounded size", () => {
  afterAll(cleanUpReports);
  afterAll(signOutEveryone);

  const longAgo = new Date(Date.now() - 120 * 864e5);
  const age = (id: string) => withDb((db) => db.update(reportsTable).set({ createdAt: longAgo, statusChangedAt: longAgo }).where(eq(reportsTable.id, id)));

  it("holds every open report however old, and resolved ones for 90 days", async () => {
    const oldOpen = await makeReport();
    const oldResolved = await makeReport({ status: "resolved" });
    const freshResolved = await makeReport({ status: "resolved" });
    await age(oldOpen);
    await age(oldResolved);

    const list = await read("signedOut", listReports);
    expect(list.some((r) => r.id === oldOpen)).toBe(true);
    expect(list.some((r) => r.id === freshResolved)).toBe(true);
    expect(list.some((r) => r.id === oldResolved)).toBe(false);

    // Still reachable: by its own address, and by its reference (the "track a report" box).
    const res = await oneReport(new Request("http://localhost:3000/"), { params: Promise.resolve({ id: oldResolved }) });
    expect(res.status).toBe(200);
    const { ref } = ((await res.json()) as { data: { report: Report } }).data.report;
    expect((await read("signedOut", listReports, `?ref=${ref.toLowerCase()}`)).map((r) => r.id)).toEqual([oldResolved]);
    expect(await read("signedOut", listReports, "?ref=FX-00-00000")).toEqual([]);
  });

  it("refuses a reference that isn't one", async () => {
    const res = await listReports(new Request("http://localhost:3000/api/v1/reports?ref=1%27%20or%201=1"));
    expect(res.status).toBe(400);
  });
});

describe("the full loop: report → priority → assign → resolve → confirm", () => {
  afterAll(cleanUpReports);
  afterAll(cleanUpPhotos);
  afterAll(signOutEveryone);

  let id: string;

  it("citizen reports; admin sets the priority and assigns it", async () => {
    id = ok((await create("citizen")).result).report.id;
    expect(await find("roadStaff", staffReports, id)).toBeUndefined();
    ok(await as("otherCitizen", () => toggleMeToo({ reportId: id }))); // someone else sees the same problem

    ok(await as("admin", () => setPriority({ reportId: id, priority: "high", note: "Сургуулийн ойролцоо" })));
    ok(await as("admin", () => assignReport({ reportId: id, organizationId: "org-road", unitId: "unit-road-a" })));

    const forAdmin = await find("admin", adminReports, id);
    expect(forAdmin).toMatchObject({ priority: "high", organizationId: "org-road", unitId: "unit-road-a", version: 2 });
    expect(forAdmin!.priorityDecision).toMatchObject({ by: "Х. Бадрах", note: "Сургуулийн ойролцоо" });
    expect(forAdmin!.timeline.at(-1)).toMatchObject({ type: "assigned", organizationId: "org-road", unitId: "unit-road-a" });
  });

  it("the priority is public, the note is only for the admin and the assigned staff", async () => {
    const forVisitor = await find("signedOut", listReports, id);
    expect(forVisitor).toMatchObject({ priority: "high", organizationId: "org-road" });
    expect(forVisitor!.priorityDecision).toBeUndefined();
    expect(JSON.stringify(forVisitor)).not.toContain("Сургуулийн ойролцоо");

    expect((await find("roadStaff", staffReports, id))!.priorityDecision?.note).toBe("Сургуулийн ойролцоо");
    expect(await find("lightStaff", staffReports, id)).toBeUndefined();
  });

  it("gets a response target from its priority, shown to staff and admins only", async () => {
    const forStaff = (await find("roadStaff", staffReports, id))!;
    // High priority: 7 days after the decision.
    expect(forStaff.dueAt).toBe(forStaff.priorityDecision!.at + 7 * 864e5);
    expect((await find("admin", adminReports, id))!.dueAt).toBe(forStaff.dueAt);
    expect((await find("citizen", listReports, id))!.dueAt).toBeUndefined();
  });

  it("staff work on it and resolve it with a completion photo", async () => {
    ok(await as("roadStaff", () => changeStatus({ reportId: id, to: "in_progress", version: 2, note: "Баг гарлаа" })));
    const photoId = await uploadedBy("roadStaff");
    ok(await as("roadStaff", () => changeStatus({ reportId: id, to: "resolved", version: 3, note: "Нүхийг нөхлөө", photoId })));

    const report = (await find("signedOut", listReports, id))!;
    expect(report).toMatchObject({ status: "resolved", version: 4 });
    const last = report.timeline.at(-1) as StatusTimelineEvent;
    // The public timeline names the organization, never the person.
    expect(last).toMatchObject({ from: "in_progress", to: "resolved", note: "Нүхийг нөхлөө", photoId, actorKind: "org_staff" });
    expect(last.actorLabel.en).toBe("Road Maintenance (demo)");
    expect(JSON.stringify(report)).not.toContain("Бат-Эрдэнэ");

    // The reporter and the "me too" people are told what was done, with the note and the photo.
    for (const persona of ["citizen", "otherCitizen"] as const) {
      const [told] = (await bell(persona, id)).about.filter((n) => n.data.to === "resolved");
      expect(told.data).toEqual({ to: "resolved", note: "Нүхийг нөхлөө", photo: true });
    }
    const [toReporter] = (await bell("citizen", id)).about;
    expect(notificationText(toReporter, "en")).toBe(`Your report ${report.ref} is now: resolved — “Нүхийг нөхлөө” · with a photo of the repair`);
  });

  it("two people saving at once: the second one gets a conflict", async () => {
    const other = await makeReport({ org: "org-road" });
    const [a, b] = await Promise.all([
      as("roadStaff", () => changeStatus({ reportId: other, to: "investigating", version: 1 })),
      as("roadStaff", () => changeStatus({ reportId: other, to: "in_progress", version: 1 })),
    ]);
    expect([a.ok, b.ok].sort()).toEqual([false, true]);
    expect(a.ok ? b : a).toMatchObject({ error: "conflict" });
  });

  it("the citizen confirms it is fixed; others see the count but not who", async () => {
    ok(await as("citizen", () => setVerdict({ reportId: id, verdict: "fixed" })));
    ok(await as("otherCitizen", () => setVerdict({ reportId: id, verdict: "not_fixed" })));
    ok(await as("otherCitizen", () => setVerdict({ reportId: id, verdict: "fixed" }))); // changed their mind

    // Nobody is named in the public list, whoever asks; the viewer's own answer is in their signals.
    expect((await find("citizen", listReports, id))!.feedback).toEqual([{ userId: "", verdict: "fixed" }, { userId: "", verdict: "fixed" }]);
    expect((await find("signedOut", listReports, id))!.feedback).toEqual([{ userId: "", verdict: "fixed" }, { userId: "", verdict: "fixed" }]);
    expect((await signals("citizen")).verdicts[id]).toBe("fixed");
    expect((await signals("otherCitizen")).verdicts[id]).toBe("fixed");
    expect((await signals("admin")).verdicts[id]).toBeUndefined();
    const mine = withMySignals((await find("citizen", listReports, id))!, PERSONAS.citizen, await signals("citizen"));
    expect(mine.feedback).toEqual(expect.arrayContaining([{ userId: PERSONAS.citizen, verdict: "fixed" }, { userId: "", verdict: "fixed" }]));

    ok(await as("otherCitizen", () => setVerdict({ reportId: id, verdict: null })));
    expect((await find("signedOut", listReports, id))!.feedback).toHaveLength(1);
  });

  it("only the people a report concerns may answer", async () => {
    expect(await as("roadStaff", () => setVerdict({ reportId: id, verdict: "fixed" }))).toMatchObject({ ok: false, error: "forbidden" });
    expect((await find("signedOut", listReports, id))!.feedback).toHaveLength(1);
  });

  it("when “still broken” overtakes “fixed”, the report is disputed and the manager and admin are told", async () => {
    expect((await find("signedOut", listReports, id))!.disputedAt).toBeUndefined();
    ok(await as("citizen", () => setVerdict({ reportId: id, verdict: "not_fixed" })));

    const report = (await find("signedOut", listReports, id))!;
    expect(report.status).toBe("resolved"); // the official status is the staff's to change
    expect(report.disputedAt).toBeTypeOf("number");
    expect((await bell("roadManager", id)).about.map((n) => n.type)).toContain("report.disputed");
    expect((await bell("admin", id)).about.map((n) => n.type)).toContain("report.disputed");
    expect((await bell("lightStaff", id)).about).toEqual([]);

    // Told once per resolution, not on every further answer.
    ok(await as("otherCitizen", () => setVerdict({ reportId: id, verdict: "not_fixed" })));
    expect((await bell("roadManager", id)).about.filter((n) => n.type === "report.disputed")).toHaveLength(1);
  });

  it("reopening needs the manager and a note, and starts a fresh round of answers", async () => {
    // Staff see the report but can't make the manager's move: the lifecycle answers as if it wasn't theirs.
    expect(await as("roadStaff", () => changeStatus({ reportId: id, to: "investigating", version: 4, note: "Дахин шалгая" }))).toMatchObject({ ok: false });
    ok(await as("roadManager", () => changeStatus({ reportId: id, to: "investigating", version: 4, note: "Дахин эвдэрсэн" })));
    ok(await as("roadStaff", () => changeStatus({ reportId: id, to: "resolved", version: 5 })));
    const again = (await find("citizen", listReports, id))!;
    expect(again.feedback).toEqual([]);
    expect(again.disputedAt).toBeUndefined();
  });

  it("everyone involved was told what happened, and nobody about their own actions", async () => {
    const reporter = await bell("citizen", id);
    expect(reporter.about.every((n) => n.ownReport)).toBe(true);
    expect(reporter.about.map((n) => `${n.type}${n.data.to ? `:${n.data.to as string}` : ""}`).reverse()).toEqual([
      "report.confirmed",
      "report.reviewed",
      "report.assigned",
      "report.status:in_progress",
      "report.status:resolved",
      "report.status:investigating",
      "report.status:resolved",
    ]);
    expect(JSON.stringify(reporter.about)).not.toMatch(/Бадрах|Бат-Эрдэнэ|Оюунчимэг/);

    // Staff: the assignment. Their own status changes are not news to them.
    const staff = await bell("roadStaff", id);
    expect(staff.about.map((n) => n.type)).toEqual(["report.assigned"]);
    expect(staff.about[0].ownReport).toBe(false);
    // "Me too": asked each time it is resolved.
    expect((await bell("otherCitizen", id)).about.map((n) => `${n.type}:${n.data.to as string}`)).toEqual(["report.status:resolved", "report.status:resolved"]);
    expect((await bell("admin", id)).about.map((n) => n.type)).toEqual(["report.disputed"]);

    expect(reporter.unread).toBeGreaterThanOrEqual(7);
    ok(await as("citizen", () => markNotificationsRead({})));
    expect((await bell("citizen", id)).unread).toBe(0);
    expect((await bell("otherCitizen", id)).unread).toBeGreaterThan(0);
  });
});

describe("status changes at the same moment", () => {
  afterAll(cleanUpReports);
  afterAll(signOutEveryone);

  const statusEvents = (reportId: string) =>
    withDb((db) => db.select({ to: reportStatusEvents.toStatus }).from(reportStatusEvents).where(eq(reportStatusEvents.reportId, reportId)));

  it("parallel changeStatus with one version: one ok, one conflict", async () => {
    const id = await makeReport({ org: "org-road" });
    // Both read version 1: the other one's change lands between this call's reads and its save.
    let other: ActionResult | undefined;
    const batches = beforeNextBatch(async () => {
      other = await as("roadStaff", () => changeStatus({ reportId: id, to: "investigating", version: 1 }));
    });
    let mine: ActionResult;
    try {
      mine = await as("roadStaff", () => changeStatus({ reportId: id, to: "investigating", version: 1 }));
      // The other call's batch and this call's first one. Its second run stopped at the version.
      expect(batches.writes).toBe(2);
    } finally {
      batches.mockRestore();
    }
    expect([other, mine].map((r) => (r?.ok ? "ok" : r?.error))).toEqual(["ok", "conflict"]);
    expect(await statusEvents(id)).toEqual([{ to: "reported" }, { to: "investigating" }]);
    expect(await row(id)).toMatchObject({ status: "investigating", version: 2 });
  });

  it("a me too during a status change doesn't conflict", async () => {
    const id = await makeReport({ org: "org-road" });
    const batches = beforeNextBatch(() => as("citizen", () => toggleMeToo({ reportId: id })).then(ok));
    try {
      ok(await as("roadStaff", () => changeStatus({ reportId: id, to: "investigating", version: 1 })));
      // The me too's batch and the status change's, saved at the first try.
      expect(batches.writes).toBe(2);
    } finally {
      batches.mockRestore();
    }
    expect(await row(id)).toMatchObject({ status: "investigating", version: 2, confirmationCount: 1 });
  });

  it("closing as a duplicate of a report that gets closed meanwhile is refused", async () => {
    const [copy, original, another] = [await makeReport({ org: "org-road" }), await makeReport({ org: "org-road" }), await makeReport({ org: "org-road" })];
    const closeAsDuplicateOf = (duplicateOfId: string) =>
      as("roadManager", () => changeStatus({ reportId: copy, to: "closed", version: 1, closureReason: "duplicate", duplicateOfId }));

    // The original is closed after changeStatus checked it and before its save.
    const batches = beforeNextBatch(() =>
      withDb((db) => db.update(reportsTable).set({ status: "closed", closureReason: "invalid" }).where(eq(reportsTable.id, original))),
    );
    try {
      expect(await closeAsDuplicateOf(original)).toMatchObject({ ok: false, error: "duplicate_required" });
    } finally {
      batches.mockRestore();
    }
    expect(await row(copy)).toMatchObject({ status: "reported", duplicateOfId: null, version: 1 });

    ok(await closeAsDuplicateOf(another));
    expect(await row(copy)).toMatchObject({ status: "closed", closureReason: "duplicate", duplicateOfId: another, version: 2 });
  });
});

describe("shared caching", () => {
  afterAll(signOutEveryone);

  const cacheOf = async (persona: Persona, handler: () => Promise<Response> | Response) => (await as(persona, async () => handler())).headers.get("Cache-Control");
  const SHARED = "public, s-maxage=30";

  it("lets a shared cache keep the lists that are the same for everyone", async () => {
    for (const persona of ["signedOut", "citizen", "admin"] as const) {
      expect(await cacheOf(persona, () => listReports(new Request("http://localhost:3000/api/v1/reports")))).toBe(SHARED);
    }
    expect(await cacheOf("signedOut", () => listReports(new Request("http://localhost:3000/api/v1/reports?ref=FX-26-00001")))).toBe(SHARED);
    expect(await cacheOf("signedOut", () => statisticsRoute(new Request("http://localhost:3000/api/v1/statistics")))).toBe(SHARED);
    expect(await cacheOf("signedOut", () => organizationsRoute(new Request("http://localhost:3000/api/v1/organizations")))).toBe(SHARED);
    expect(await cacheOf("signedOut", () => categoriesRoute(new Request("http://localhost:3000/api/v1/categories")))).toBe(SHARED);
  });

  it("answers a signed-in reader and a visitor with the same public list", async () => {
    const id = await makeReport();
    const asVisitor = await read("signedOut", listReports);
    const asCitizen = await read("citizen", listReports);
    const asAdmin = await read("admin", listReports);
    expect(asCitizen).toEqual(asVisitor);
    expect(asAdmin).toEqual(asVisitor);
    expect(asVisitor.some((r) => r.id === id)).toBe(true);
  });

  it("never lets a shared cache keep one person's list, an error, or their signals", async () => {
    expect(await cacheOf("citizen", () => listReports(new Request("http://localhost:3000/api/v1/reports?mine=1")))).toBe("no-store");
    expect(await cacheOf("signedOut", () => listReports(new Request("http://localhost:3000/api/v1/reports?mine=1")))).toBe("no-store");
    expect(await cacheOf("signedOut", () => listReports(new Request("http://localhost:3000/api/v1/reports?bbox=nonsense")))).toBe("no-store");
    expect(await cacheOf("citizen", () => signalsRoute())).toBe("no-store");
    expect((await as("signedOut", () => signalsRoute())).status).toBe(401);
  });
});

describe("me too", () => {
  afterAll(cleanUpReports);
  afterAll(signOutEveryone);

  it("counts one per person and can be taken back", async () => {
    const id = await makeReport();
    expect(ok(await as("citizen", () => toggleMeToo({ reportId: id })))).toMatchObject({ confirmed: true });
    ok(await as("roadStaff", () => toggleMeToo({ reportId: id })));

    // The public list holds only the count; who confirmed what is the viewer's own signals.
    expect((await find("citizen", listReports, id))!.confirmations).toEqual(["", ""]);
    expect((await find("signedOut", listReports, id))!.confirmations).toEqual(["", ""]);
    expect((await signals("citizen")).confirmed).toContain(id);
    expect((await signals("otherCitizen")).confirmed).not.toContain(id);
    const mine = withMySignals((await find("citizen", listReports, id))!, PERSONAS.citizen, await signals("citizen"));
    expect(mine.confirmations).toEqual([PERSONAS.citizen, ""]);

    expect(ok(await as("citizen", () => toggleMeToo({ reportId: id })))).toMatchObject({ confirmed: false });
    expect((await find("citizen", listReports, id))!.confirmations).toEqual([""]);
    expect((await signals("citizen")).confirmed).not.toContain(id);
  });

  it("parallel me too from two people counts 2", async () => {
    const id = await makeReport({ reporter: "roadStaff" });
    const results = await Promise.all((["citizen", "otherCitizen"] as const).map((p) => as(p, () => toggleMeToo({ reportId: id }))));
    for (const result of results) expect(ok(result)).toMatchObject({ confirmed: true });
    expect((await row(id)).confirmationCount).toBe(2);
  });
});

describe("the reporter hears about “me too”", () => {
  afterAll(cleanUpReports);
  afterAll(signOutEveryone);

  const told = async (reportId: string) =>
    (await bell("citizen", reportId)).about.map((n) => ({ type: n.type, total: n.data.total, read: n.read, own: n.ownReport }));

  it("one line per report that counts up until it is read, then a new one", async () => {
    const id = await makeReport({ reporter: "citizen" });
    ok(await as("otherCitizen", () => toggleMeToo({ reportId: id })));
    expect(await told(id)).toEqual([{ type: "report.confirmed", total: 1, read: false, own: true }]);
    const [first] = (await bell("citizen", id)).about;
    expect(notificationText(first, "en")).toBe(`Your report ${first.reportRef}: someone else saw this problem too`);
    expect(first.data).toEqual({ total: 1 }); // a count, never who

    ok(await as("roadStaff", () => toggleMeToo({ reportId: id })));
    expect(await told(id)).toEqual([{ type: "report.confirmed", total: 2, read: false, own: true }]);
    expect(notificationText((await bell("citizen", id)).about[0], "en")).toBe(`Your report ${first.reportRef}: 2 other people saw this problem too`);

    // Taking a "me too" back is not news.
    ok(await as("roadStaff", () => toggleMeToo({ reportId: id })));
    expect(await told(id)).toEqual([{ type: "report.confirmed", total: 2, read: false, own: true }]);

    // Once read, the next one starts a new line.
    ok(await as("citizen", () => markNotificationsRead({})));
    ok(await as("lightStaff", () => toggleMeToo({ reportId: id })));
    expect(await told(id)).toEqual([
      { type: "report.confirmed", total: 2, read: false, own: true },
      { type: "report.confirmed", total: 2, read: true, own: true },
    ]);
    // Only the reporter is told.
    expect((await bell("otherCitizen", id)).about).toEqual([]);
  });

  it("two at the same moment make one line that counts both", async () => {
    const id = await makeReport({ reporter: "citizen" });
    const results = await Promise.all((["otherCitizen", "lightStaff"] as const).map((p) => as(p, () => toggleMeToo({ reportId: id }))));
    results.forEach((result) => ok(result));
    expect(await told(id)).toEqual([{ type: "report.confirmed", total: 2, read: false, own: true }]);
  });
});

describe("answers on a resolved report", () => {
  afterAll(cleanUpReports);
  afterAll(signOutEveryone);

  it("two parallel not_fixed votes dispute the report once", async () => {
    // One "fixed" so far: either "still broken" alone only ties it, the two together overtake it.
    const id = await makeReport({ status: "resolved", reporter: "otherCitizen" });
    await addFollowers(id, "citizen", "lightStaff");
    await addAnswer(id, "otherCitizen", "fixed");

    const results = await Promise.all((["citizen", "lightStaff"] as const).map((p) => as(p, () => setVerdict({ reportId: id, verdict: "not_fixed" }))));
    results.forEach((result) => ok(result));

    const report = await row(id);
    expect(report.status).toBe("resolved");
    expect(report.disputedAt).toBeInstanceOf(Date);
    const disputes = await withDb((db) =>
      db
        .select({ metadata: auditEvents.metadata })
        .from(auditEvents)
        .where(and(eq(auditEvents.targetId, id), eq(auditEvents.action, "report.disputed"))),
    );
    expect(disputes).toEqual([{ metadata: { fixed: 1, notFixed: 2 } }]);

    // The reporter is told too, once, as their own report.
    const toReporter = (await bell("otherCitizen", id)).about.filter((n) => n.type === "report.disputed");
    expect(toReporter).toHaveLength(1);
    expect(notificationText(toReporter[0], "en")).toBe(`Your report ${toReporter[0].reportRef}: citizens say it is still broken`);
  });
});

describe("flags and moderation", () => {
  afterAll(cleanUpReports);
  afterAll(signOutEveryone);

  it("three flags at the same moment hide the report once", async () => {
    const id = await makeReport({ reporter: "otherCitizen" });
    const results = await Promise.all(
      (["citizen", "roadStaff", "lightStaff"] as const).map((p) => as(p, () => flagReport({ reportId: id, reason: "spam", details: "" }))),
    );
    expect(results.map((result) => ok(result).autoHidden).sort()).toEqual([false, false, true]);
    expect((await row(id)).visibility).toBe("hidden");
    const hides = await withDb((db) =>
      db
        .select({ actorId: auditEvents.actorId, metadata: auditEvents.metadata })
        .from(auditEvents)
        .where(and(eq(auditEvents.targetId, id), eq(auditEvents.action, "report.hide"))),
    );
    expect(hides).toEqual([{ actorId: null, metadata: { automatic: true, openFlags: 3 } }]);
    expect((await bell("otherCitizen", id)).about.map((n) => n.type)).toEqual(["report.hidden"]);
  });

  it("the third flag hides the report; an admin restores it and can undo that", async () => {
    const id = await makeReport();
    const flag = (persona: Persona) => as(persona, () => flagReport({ reportId: id, reason: "spam", details: "Зар сурталчилгаа" }));
    expect(ok(await flag("citizen"))).toEqual({ ok: true, autoHidden: false });
    expect(ok(await flag("roadStaff")).autoHidden).toBe(false);
    expect(await find("signedOut", listReports, id)).toBeDefined();
    expect(ok(await flag("lightStaff")).autoHidden).toBe(true);

    // Gone for the public, still there for its reporter and the admin, who alone sees the flags.
    expect(await find("signedOut", listReports, id)).toBeUndefined();
    expect(await find("otherCitizen", listReports, id, "?mine=1")).toMatchObject({ visibility: "hidden", flags: [] });
    const flagged = (await find("admin", adminReports, id))!;
    expect(flagged.flags.map((f) => f.status)).toEqual(["open", "open", "open"]);
    expect(flagged.flags[0]).toMatchObject({ reason: "spam", details: "Зар сурталчилгаа", userId: "" });

    const restored = ok(await as("admin", () => moderateReport({ reportId: id, action: "restore" })));
    expect(restored.undo).toMatchObject({ visibility: "hidden" });
    expect(restored.undo.flagIds).toHaveLength(3);
    expect(await find("signedOut", listReports, id)).toBeDefined();
    expect((await find("admin", adminReports, id))!.flags.map((f) => f.status)).toEqual(["dismissed", "dismissed", "dismissed"]);

    ok(await as("admin", () => undoModeration(restored.undo)));
    expect(await find("signedOut", listReports, id)).toBeUndefined();
    expect((await find("admin", adminReports, id))!.flags.map((f) => f.status)).toEqual(["open", "open", "open"]);
  });

  it("a flag that arrives while an admin moderates is closed too, and Undo opens it again", async () => {
    const id = await makeReport();
    ok(await as("citizen", () => flagReport({ reportId: id, reason: "spam", details: "" })));
    // The second flag comes in after moderateReport read the open flags, before its save.
    const batches = beforeNextBatch(() => as("roadStaff", () => flagReport({ reportId: id, reason: "other", details: "" })).then(ok));
    let result: Awaited<ReturnType<typeof moderateReport>>;
    try {
      result = await as("admin", () => moderateReport({ reportId: id, action: "dismiss" }));
    } finally {
      batches.mockRestore();
    }
    const { undo } = ok(result);
    expect(undo.flagIds).toHaveLength(2);
    expect((await find("admin", adminReports, id))!.flags.map((f) => f.status)).toEqual(["dismissed", "dismissed"]);

    ok(await as("admin", () => undoModeration(undo)));
    expect((await find("admin", adminReports, id))!.flags.map((f) => f.status)).toEqual(["open", "open"]);
  });
});

describe("queue filters and sorting", () => {
  afterAll(cleanUpReports);
  afterAll(signOutEveryone);

  it("filters the admin queue by priority, organization and status", async () => {
    const pending = await makeReport();
    const assigned = await makeReport({ org: "org-road", status: "in_progress" });

    const waiting = await read("admin", adminReports, "?priority=pending&organizationId=none");
    expect(waiting.some((r) => r.id === pending)).toBe(true);
    expect(waiting.some((r) => r.id === assigned)).toBe(false);
    expect(waiting.every((r) => r.priority === null && !r.organizationId)).toBe(true);

    const road = await read("admin", adminReports, "?organizationId=org-road&status=in_progress");
    expect(road.some((r) => r.id === assigned)).toBe(true);
    expect(road.every((r) => r.organizationId === "org-road" && r.status === "in_progress")).toBe(true);

    expect(await read("admin", adminReports, "?category=roads&limit=2")).toHaveLength(2);
  });

  it("sorts by priority by default: critical first, pending review last, oldest first within one", async () => {
    const urgent = await makeReport();
    ok(await as("admin", () => setPriority({ reportId: urgent, priority: "critical", note: "" })));
    const pending = await makeReport();

    const queue = await read("admin", adminReports);
    const rank = { critical: 0, high: 1, medium: 2, low: 3 } as const;
    const ranks = queue.map((r) => (r.priority ? rank[r.priority] : 4));
    expect(ranks).toEqual([...ranks].sort((a, b) => a - b));
    expect(queue.findIndex((r) => r.id === urgent)).toBeLessThan(queue.findIndex((r) => r.id === pending));

    const newest = await read("admin", adminReports, "?sort=newest");
    expect(newest[0].createdAt).toBeGreaterThanOrEqual(newest.at(-1)!.createdAt);
  });

  it("a staff queue stays inside its own organization, whatever the filter says", async () => {
    const theirs = await makeReport({ org: "org-light" });
    const ours = await makeReport({ org: "org-road" });
    const queue = await read("roadStaff", staffReports, "?organizationId=org-light");
    expect(queue.some((r) => r.id === ours)).toBe(true);
    expect(queue.some((r) => r.id === theirs)).toBe(false);
    expect(queue.every((r) => r.organizationId === "org-road")).toBe(true);
  });
});

describe("REVIEW_BEFORE_PUBLIC: a report is public only after an admin reviewed it", () => {
  const before = process.env.REVIEW_BEFORE_PUBLIC;
  afterAll(() => {
    if (before === undefined) delete process.env.REVIEW_BEFORE_PUBLIC;
    else process.env.REVIEW_BEFORE_PUBLIC = before;
  });
  afterAll(cleanUpReports);
  afterAll(cleanUpPhotos);
  afterAll(signOutEveryone);

  it("is seen only by its reporter and the admins until it has a priority", async () => {
    process.env.REVIEW_BEFORE_PUBLIC = "true";
    const { input, result } = await create("citizen");
    const id = ok(result).report.id;
    const photo = (persona: Persona) =>
      as(persona, () => servePhoto(new Request("http://localhost:3000/"), { params: Promise.resolve({ id: input.photoIds[0] }) })).then((r) => r.status);

    expect(await find("signedOut", listReports, id)).toBeUndefined();
    expect(await find("otherCitizen", listReports, id)).toBeUndefined();
    expect(await photo("signedOut")).toBe(404);
    expect(await as("otherCitizen", () => toggleMeToo({ reportId: id }))).toMatchObject({ ok: false, error: "not_found" });
    expect(await as("otherCitizen", () => flagReport({ reportId: id, reason: "spam", details: "" }))).toMatchObject({ ok: false, error: "not_found" });

    expect(await find("citizen", listReports, id, "?mine=1")).toMatchObject({ priority: null, visibility: "visible" });
    expect(await photo("citizen")).toBe(200);
    expect(await find("admin", adminReports, id)).toBeDefined();

    ok(await as("admin", () => setPriority({ reportId: id, priority: "low", note: "" })));
    expect(await find("signedOut", listReports, id)).toMatchObject({ priority: "low" });
    expect(await photo("signedOut")).toBe(200);
    expect((await bell("citizen", id)).about.map((n) => n.type)).toEqual(["report.reviewed"]);
  });

  it("without the switch a new report is public at once", async () => {
    delete process.env.REVIEW_BEFORE_PUBLIC;
    const id = ok((await create("citizen")).result).report.id;
    expect(await find("signedOut", listReports, id)).toMatchObject({ priority: null });
  });
});

describe("reading reports from D1", () => {
  afterAll(cleanUpReports);

  it("loadReports reads 150 reports with their timelines", async () => {
    // More than the 100 parameters D1 allows in one statement.
    const ids: string[] = [];
    for (let i = 0; i < 150; i++) ids.push(await makeReport({ status: "investigating" }));
    const list = await read("signedOut", listReports);
    expect(list.length).toBeGreaterThan(150); // plus the seeded reports
    const mine = new Set(ids);
    const made = list.filter((r) => mine.has(r.id));
    expect(made).toHaveLength(150);
    expect(list.every((r) => r.timeline.length >= 1)).toBe(true);
    expect(made.every((r) => r.timeline.filter((e) => e.type === "status").length === 2)).toBe(true);
  }, 120_000);

  it("the map box filter", async () => {
    const id = await makeReport();
    await withDb((db) => db.update(reportsTable).set({ lng: 106.9, lat: 47.9 }).where(eq(reportsTable.id, id)));
    const inBox = async (box: [number, number, number, number]) =>
      (await withDb((db) => db.select({ id: reportsTable.id }).from(reportsTable).where(and(eq(reportsTable.id, id), whereInBox(box))))).length;
    expect(await inBox([106.8, 47.8, 107, 48])).toBe(1);
    expect(await inBox([107, 47.8, 107.2, 48])).toBe(0);
    expect((await read("signedOut", listReports, "?bbox=106.8,47.8,107,48")).some((r) => r.id === id)).toBe(true);
    expect((await read("signedOut", listReports, "?bbox=107,47.8,107.2,48")).some((r) => r.id === id)).toBe(false);
  });
});

describe("categories and units that reports use", () => {
  afterAll(cleanUpReports);
  afterAll(signOutEveryone);

  type Subcategory = { id: string; name: { mn: string; en: string } };
  const tree = () => withDb(listCategories);
  /** The tree as saveCategories takes it, with `change` applied to the roads category. */
  const roadsChanged = async (change: (subcategories: Subcategory[]) => Subcategory[]) => ({
    categories: (await tree()).map((c) => {
      const subcategories = c.subcategories.map((sc) => ({ id: sc.id, name: sc.name }));
      return { id: c.id, name: c.name, icon: c.icon, subcategories: c.id === "roads" ? change(subcategories) : subcategories };
    }),
  });

  it("saveCategories refuses removing a used subcategory", async () => {
    await makeReport(); // roads › pothole
    const before = await tree();
    const withoutPothole = await roadsChanged((subs) => subs.filter((sc) => sc.id !== "pothole"));
    expect(await as("admin", () => saveCategories(withoutPothole))).toMatchObject({ ok: false, error: "in_use" });
    expect(await tree()).toEqual(before);
  });

  it("a report filed while the tree is saved still stops the removal", async () => {
    const original = await roadsChanged((subs) => subs);
    const withSinkhole = await roadsChanged((subs) => [...subs, { id: "test-sinkhole", name: { mn: "Суулт", en: "Sinkhole" } }]);
    ok(await as("admin", () => saveCategories(withSinkhole)));
    const roads = async () => (await tree()).find((c) => c.id === "roads")!.subcategories.map((sc) => sc.id);
    expect((await roads()).at(-1)).toBe("test-sinkhole");

    // Nothing uses it when saveCategories checks; a report does by the time the tree is saved.
    const batches = beforeNextBatch(() => makeReport({ subcategory: "test-sinkhole" }));
    try {
      expect(await as("admin", () => saveCategories(original))).toMatchObject({ ok: false, error: "in_use" });
    } finally {
      batches.mockRestore();
    }
    expect(await roads()).toContain("test-sinkhole");

    // Once nothing uses it any more, it can go.
    await cleanUpReports();
    ok(await as("admin", () => saveCategories(original)));
    expect(await roads()).not.toContain("test-sinkhole");
  });

  it("saveOrganization refuses removing a unit that staff and reports belong to", async () => {
    const before = await withDb(listOrganizations);
    const road = before.find((o) => o.id === "org-road")!;
    // The seeded road staff and several seeded reports belong to unit-road-a.
    const withoutUnit = { ...road, units: road.units.filter((u) => u.id !== "unit-road-a") };
    expect(await as("admin", () => saveOrganization({ organization: withoutUnit }))).toMatchObject({ ok: false, error: "in_use" });
    expect(await withDb(listOrganizations)).toEqual(before);
  });

  it("saveOrganization creates a new organization with its units", async () => {
    const organization = {
      id: "org-test",
      name: { mn: "Тест байгууллага", en: "Test organization" },
      units: [{ id: "unit-test-1", name: { mn: "Баг 1", en: "Crew 1" } }],
      categories: [],
      isActive: true,
    };
    ok(await as("admin", () => saveOrganization({ organization })));
    expect((await withDb(listOrganizations)).find((o) => o.id === "org-test")).toEqual(organization);
    // The audit trail names it by its id, which the database only knew once it was saved.
    const saved = await withDb((db) =>
      db
        .select({ action: auditEvents.action })
        .from(auditEvents)
        .innerJoin(organizations, eq(organizations.id, auditEvents.targetId))
        .where(eq(organizations.slug, "org-test")),
    );
    expect(saved).toEqual([{ action: "organization.save" }]);
  });
});

describe("notifications", () => {
  afterAll(cleanUpReports);
  afterAll(cleanUpUsers);

  it("notify reaches 120 recipients in one statement", async () => {
    const reportId = await makeReport({ org: "org-road" });
    const added = await makeStaff("org-road", 120);
    await withDb(async (db) => {
      const staff = await staffOf(db, (await row(reportId)).assignedOrganizationId);
      expect(staff).toEqual(expect.arrayContaining(added));

      let returned: unknown;
      await atomically(db, async (w) => {
        const statements: number[] = [];
        const counting: Writes = { ...w, add: (...items) => (statements.push(items.length), w.add(...items)) };
        notify(db, counting, staff, "report.assigned", reportId, { organizationId: "org-road" });
        expect(statements).toEqual([1]);
        // What notify's own afterCommit hands to pushLater: the new rows' ids.
        w.afterCommit((results) => (returned = results[0]));
      });

      const told = await db
        .select({ id: notifications.id, userId: notifications.userId, data: notifications.data })
        .from(notifications)
        .where(eq(notifications.reportId, reportId));
      expect(told.map((n) => n.userId).sort()).toEqual([...staff].sort());
      expect(told.every((n) => n.data.organizationId === "org-road")).toBe(true);
      expect(returned).toEqual(expect.arrayContaining(told.map((n) => ({ id: n.id }))));
      expect(returned).toHaveLength(told.length);
    });
  });
});
