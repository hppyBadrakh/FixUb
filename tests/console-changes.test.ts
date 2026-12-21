// Which console lists the browser reads again after "has anything changed?" (src/lib/api/console.ts).
import { describe, expect, it } from "vitest";
import { isBehind, pagesBehind, withoutMovedAway } from "@/lib/api/console";

const at = (changes: number) => ({ data: { changes }, isValidating: false });

describe("a console list is read again", () => {
  it("when it was read at another change number", () => {
    for (const key of ["/api/v1/admin/reports", "/api/v1/admin/activity?limit=200", "/api/v1/admin/dashboard?days=7", "/api/v1/staff/reports", "/api/v1/staff/dashboard?days=30"]) {
      expect(isBehind(key, at(4), 5), key).toBe(true);
    }
  });

  it("when the number went back (the database was reset)", () => {
    expect(isBehind("/api/v1/admin/reports", at(9), 2)).toBe(true);
  });

  it("when it never arrived", () => {
    expect(isBehind("/api/v1/admin/reports", { data: undefined, isValidating: false }, 5)).toBe(true);
  });

  it("not when it is up to date", () => {
    expect(isBehind("/api/v1/admin/reports", at(5), 5)).toBe(false);
  });

  it("not while it is already on its way: starting over would never end on a slow connection", () => {
    expect(isBehind("/api/v1/admin/reports", { data: { changes: 4 }, isValidating: true }, 5)).toBe(false);
  });
});

describe("everything else is left alone", () => {
  it("lists that carry no number", () => {
    for (const key of ["/api/v1/reports", "/api/v1/reports?mine=1", "/api/v1/me", "/api/v1/organizations", "/api/v1/changes", "/api/v1/admin/users", "/api/v1/admin/accounts"]) {
      expect(isBehind(key, { data: { reports: [] }, isValidating: false }, 5), key).toBe(false);
    }
  });

  it("keys that aren't addresses", () => {
    expect(isBehind(["/api/v1/admin/reports", 1], at(4), 5)).toBe(false);
  });
});

describe("the public list behind a staff console, which may be minutes old", () => {
  const report = (id: string, organizationId?: string) => ({ id, organizationId });
  const city = [report("ours", "org-road"), report("moved-away", "org-road"), report("theirs", "org-light"), report("nobody's")];

  it("leaves out a report that still says it is theirs after it went to another organization", () => {
    expect(withoutMovedAway(city, [report("ours", "org-road")], "org-road").map((r) => r.id)).toEqual(["ours", "theirs", "nobody's"]);
  });

  it("is untouched before the queue has arrived, and for everyone who isn't staff", () => {
    expect(withoutMovedAway(city, undefined, "org-road")).toEqual(city);
    expect(withoutMovedAway(city, undefined, undefined)).toEqual(city);
  });
});

describe("a paged list (the admin's Reports and Moderation tables) is read again", () => {
  it("when any loaded page was read at another change number", () => {
    expect(pagesBehind([{ changes: 5 }, { changes: 4 }], 5)).toBe(true);
  });

  it("not when every page is up to date, or nothing has arrived yet", () => {
    expect(pagesBehind([{ changes: 5 }, { changes: 5 }], 5)).toBe(false);
    expect(pagesBehind(undefined, 5)).toBe(false);
  });
});
