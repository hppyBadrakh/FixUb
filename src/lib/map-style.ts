// The map style (a MapLibre style JSON URL). The default is OpenFreeMap's public server: real
// OpenStreetMap streets and no API key, but also no service guarantee. For real traffic set
// NEXT_PUBLIC_MAP_STYLE_URL at build time to a provider you have an agreement with.
export const MAP_STYLE_URL = process.env.NEXT_PUBLIC_MAP_STYLE_URL || "https://tiles.openfreemap.org/styles/positron";

/**
 * Where the style, the tiles and the fonts come from. Pages with a map preconnect to it
 * (`preconnectMap()`), so the first tiles don't wait for a new connection to be set up.
 */
export const MAP_ORIGIN = new URL(MAP_STYLE_URL).origin;
