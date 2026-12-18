import { describe, expect, it } from "vitest";
import { covers, mapBoxFor } from "@/lib/map-box";

describe("the area read for a map viewport", () => {
  const view = [106.85, 47.88, 106.98, 47.96] as const;

  it("contains the viewport, with a margin, on a 0.02° grid", () => {
    const box = mapBoxFor(view);
    expect(covers(box, view)).toBe(true);
    expect(box[0]).toBeLessThan(view[0]);
    expect(box[3]).toBeGreaterThan(view[3]);
    for (const v of box) expect(Math.abs(v / 0.02 - Math.round(v / 0.02))).toBeLessThan(1e-6);
  });

  it("is the same area for a small pan, so the request does not change", () => {
    const box = mapBoxFor(view);
    const panned = [view[0] + 0.01, view[1] + 0.005, view[2] + 0.01, view[3] + 0.005] as const;
    expect(covers(box, panned)).toBe(true);
  });

  it("stays a valid bbox for the server at the edges of the world", () => {
    const [w, s, e, n] = mapBoxFor([-179.9, -89.9, 179.9, 89.9]);
    expect([w, s, e, n]).toEqual([-180, -90, 180, 90]);
  });
});
