import { preconnect } from "react-dom";
import { MAP_ORIGIN } from "./map-style";

/**
 * Call from a page that shows a map: the browser opens the connection to the map server while
 * the page's JavaScript loads. MapLibre fetches tiles in CORS mode without credentials, hence
 * crossOrigin "anonymous" (a connection opened otherwise would not be reused).
 */
export function preconnectMap() {
  preconnect(MAP_ORIGIN, { crossOrigin: "anonymous" });
}
