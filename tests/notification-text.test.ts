// What a notification says (src/lib/notification-text.ts), for the kinds whose text depends on
// more than the type: the "me too" count, the staff note on a status change, whose report it is.
import { describe, expect, it } from "vitest";
import type { AppNotification } from "@/lib/api/types";
import { notificationText } from "@/lib/notification-text";

const base: Pick<AppNotification, "reportId" | "reportRef" | "ownReport"> = { reportId: "r1", reportRef: "FX-26-00001", ownReport: true };

describe("notification texts", () => {
  it("counts “me too” in both languages", () => {
    const one = { ...base, type: "report.confirmed" as const, data: { total: 1 } };
    const five = { ...one, data: { total: 5 } };
    expect(notificationText(one, "mn")).toBe("Таны FX-26-00001 мэдээлэл: өөр нэг иргэн мөн энэ асуудлыг харсан байна");
    expect(notificationText(five, "mn")).toBe("Таны FX-26-00001 мэдээлэл: өөр 5 иргэн мөн энэ асуудлыг харсан байна");
    expect(notificationText(five, "en")).toBe("Your report FX-26-00001: 5 other people saw this problem too");
  });

  it("quotes the start of a long staff note, and says when a photo came with it", () => {
    const note = "Нүхийг нөхлөө. ".repeat(20).trim();
    const text = notificationText({ ...base, type: "report.status", data: { to: "resolved", note, photo: true } }, "mn");
    const quoted = text.match(/“(.*)”/)![1];
    expect(quoted.length).toBeLessThanOrEqual(120);
    expect(quoted.endsWith("…")).toBe(true);
    expect(note.startsWith(quoted.slice(0, -1))).toBe(true);
    expect(text.endsWith(" · засварын зураг хавсаргасан")).toBe(true);
  });

  it("a status change without a note reads as before", () => {
    expect(notificationText({ ...base, type: "report.status", data: { to: "in_progress" } }, "en")).toBe("Your report FX-26-00001 is now: in progress");
  });

  it("a dispute says “your report” to the reporter and only the reference to staff", () => {
    const disputed = { ...base, type: "report.disputed" as const, data: {} };
    expect(notificationText(disputed, "en")).toBe("Your report FX-26-00001: citizens say it is still broken");
    expect(notificationText({ ...disputed, ownReport: false }, "en")).toBe("FX-26-00001: citizens say it is still broken");
  });
});
