import "server-only";
import { serverEnv } from "./env";

/** The site's public origin, no trailing slash (BETTER_AUTH_URL), for links that must be absolute. */
export function siteUrl(): string {
  return serverEnv().authUrl ?? "https://ubfix.site";
}
