import "server-only";
import { toErrorBody } from "./errors";
import { readShared, SHARED_CACHE, storeShared } from "./shared-cache";

export { SHARED_CACHE } from "./shared-cache";

/**
 * Wraps the body of a `GET /api/v1/...` route handler.
 *
 *   export async function GET() {
 *     return api(() => withDb(async (db) => ({ categories: await listCategories(db) })));
 *   }
 *
 * Success → 200 `{ data: <what the callback returned> }`.
 * AppError → its status with `{ error: { code, message } }`. Anything else → 500, logged.
 * Responses are not cached: they depend on the database and often on who is asking. The
 * exception is `{ shared: request }`, for an answer that is the same for every visitor (it must
 * not read the session): a success is then kept for 30 s and given to the next visitors without
 * running the callback (src/server/shared-cache.ts). An action that changes what such an answer
 * shows must call `purgeShared()`. Errors are never cached.
 */
export async function api<T>(fn: () => Promise<T>, { shared }: { shared?: Request | false } = {}): Promise<Response> {
  if (shared) {
    const stored = await readShared(shared);
    if (stored) return stored;
  }
  try {
    const response = Response.json({ data: await fn() }, { headers: { "Cache-Control": shared ? SHARED_CACHE : "no-store" } });
    return shared ? await storeShared(shared, response) : response;
  } catch (err) {
    const { status, ...error } = toErrorBody(err);
    return Response.json({ error }, { status, headers: { "Cache-Control": "no-store" } });
  }
}
