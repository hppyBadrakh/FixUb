// The area the home page reads reports for, derived from the map's viewport (see FixubProvider).

export type Box = readonly [west: number, south: number, east: number, north: number];

/**
 * The area to read for a map viewport: the viewport plus a margin of a quarter on each side, on
 * a 0.02° grid. Small pans then stay inside the area already loaded, and the request URL (so the
 * cache entry) stays the same for them.
 */
export function mapBoxFor([west, south, east, north]: Box): Box {
  const padX = (east - west) / 4;
  const padY = (north - south) / 4;
  const down = (v: number) => Math.floor(v / 0.02) * 0.02;
  const up = (v: number) => Math.ceil(v / 0.02) * 0.02;
  const r = (v: number) => Math.round(v * 1000) / 1000;
  return [
    r(Math.max(-180, down(west - padX))),
    r(Math.max(-90, down(south - padY))),
    r(Math.min(180, up(east + padX))),
    r(Math.min(90, up(north + padY))),
  ];
}

export const covers = (outer: Box, inner: Box) => outer[0] <= inner[0] && outer[1] <= inner[1] && outer[2] >= inner[2] && outer[3] >= inner[3];
