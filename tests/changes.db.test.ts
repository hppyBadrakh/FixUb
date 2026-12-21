/// <reference types="vite/client" />
// "Has anything changed?" (GET /api/v1/changes, src/server/changes.ts). The consoles read their
// lists again only when this number differs from the one their lists carry, so a write that a
// console shows and that doesn't move the number would stay invisible there for minutes.
import { afterAll, describe, expect, it } from "vitest";
import { GET as adminActivity } from "@/app/api/v1/admin/activity/route";
import { GET as adminDashboard } from "@/app/api/v1/admin/dashboard/route";
import { GET as adminReports } from "@/app/api/v1/admin/reports/route";
import { GET as changesRoute } from "@/app/api/v1/changes/route";
import { GET as staffActivity } from "@/app/api/v1/staff/activity/route";
import { GET as staffDashboard } from "@/app/api/v1/staff/dashboard/route";
import { GET as staffReports } from "@/app/api/v1/staff/reports/route";
import type { ActionResult } from "@/server/action";
import { getActor } from "@/server/actor";
import { setPriority } from "@/server/actions/reports-admin";
import { withDb } from "@/server/db";
import { as, cookieOf, EVERYONE, ROLE_PERSONA, signOutEveryone, type Persona } from "./helpers/personas";
import { cleanUpPhotos } from "./helpers/photos";
import { cleanUpReports, makeReport } from "./helpers/reports";
import { countRoundTrips } from "./helpers/round-trips";
import { cleanUpUsers } from "./helpers/users";
import { ACTIONS } from "./permission-matrix";

type Handler = (request: Request) => Promise<Response>;
type Body = { data: { changes: number; reports?: unknown; events?: unknown } };

/**
 * The actions that change nothing a console list shows. Everything else must move the number: a new
 * action calls `recordChange()` (src/server/changes.ts) in its batch, or gets a line here.
 */
const SILENT: Record<string, string> = {
  "account/acceptTerms": "the person's own consent",
  "account/markNotificationsRead": "the person's own notifications",
  "account/subscribePush": "the person's own phone",
  "account/unsubscribePush": "the person's own phone",
  "categories/saveCategories": "the lists name a category by its slug, and one that is in use can't be removed",
  "users/setUserBanned": "only the Users page shows it, and that page reads its own list",
};

const modules = import.meta.glob<Record<string, unknown>>("../src/server/actions/*.ts", { eager: true });
const actionOf = (key: string) => {
  const [file, name] = key.split("/");
  return modules[`../src/server/actions/${file}.ts`][name] as (input: unknown) => Promise<ActionResult>;
};

async function read(handler: Handler, path: string, persona: Persona) {
  const res = await as(persona, () => handler(new Request(`http://localhost:3000${path}`)));
  expect(res.status).toBe(200);
  return ((await res.json()) as Body).data;
}
const changes = async () => (await read(changesRoute, "/api/v1/changes", "admin")).changes;
/** What an admin's console shows, without the number. */
const shown = async () => [(await read(adminReports, "/api/v1/admin/reports", "admin")).reports, (await read(adminActivity, "/api/v1/admin/activity", "admin")).events];

const CONSOLE: [string, Persona, Handler][] = [
  ["/api/v1/admin/reports", "admin", adminReports],
  ["/api/v1/admin/activity", "admin", adminActivity],
  ["/api/v1/admin/dashboard", "admin", adminDashboard],
  ["/api/v1/staff/reports", "roadStaff", staffReports],
  ["/api/v1/staff/activity", "roadStaff", staffActivity],
  ["/api/v1/staff/dashboard", "roadStaff", staffDashboard],
];

afterAll(signOutEveryone);
afterAll(cleanUpUsers);
afterAll(cleanUpPhotos);
afterAll(cleanUpReports);

describe("the change number moves with every write a console shows", () => {
  for (const [key, rule] of Object.entries(ACTIONS)) {
    const persona = EVERYONE.find((p) => rule.allowed.some((role) => ROLE_PERSONA[role] === p))!;
    const run = async () => {
      const input = await rule.input(persona);
      const before = await changes();
      const result = await as(persona, () => actionOf(key)(input));
      expect(result, JSON.stringify(result)).toMatchObject({ ok: true });
      rule.created?.(result);
      return { before, after: await changes() };
    };

    if (key in SILENT) {
      it(`${key} doesn't: ${SILENT[key]}`, async () => {
        const was = await shown();
        const { before, after } = await run();
        expect(after).toBe(before);
        expect(await shown()).toEqual(was);
      });
    } else {
      it(key, async () => {
        const { before, after } = await run();
        expect(after, "Call recordChange(db, w) in this action's batch (src/server/changes.ts)").toBeGreaterThan(before);
      });
    }
  }

  it("a refused write doesn't move it", async () => {
    const reportId = await makeReport();
    const before = await changes();
    expect(await as("citizen", () => setPriority({ reportId, priority: "high" }))).toMatchObject({ ok: false });
    expect(await changes()).toBe(before);
  });
});

describe("every console answer says which change it was read at", () => {
  for (const [path, persona, handler] of CONSOLE) {
    it(path, async () => {
      const answer = await read(handler, path, persona);
      expect(answer.changes).toBe(await changes());
    });

    it(`${path}: the number is read before the rows, so a change in between is never missed`, async () => {
      await cookieOf(persona); // so that signing in is not in the log
      const { log } = await countRoundTrips(() => read(handler, path, persona));
      const trip = (table: string) => log.filter((q) => q.sql.includes(`from "${table}"`)).map((q) => q.trip);
      expect(trip("counters")).toHaveLength(1);
      expect(Math.min(...trip("reports"))).toBeGreaterThan(trip("counters")[0]);
    });
  }

  it("asking costs no more waiting than finding out who is asking", async () => {
    await cookieOf("admin");
    const actor = await countRoundTrips(() => as("admin", () => withDb(getActor)));
    const check = await countRoundTrips(changes);
    expect(check.trips).toBe(actor.trips);
  });
});
