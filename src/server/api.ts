import "server-only";
import { toErrorBody } from "./errors";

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
 * exception is `{ shared: true }`, for an answer that is the same for every visitor (it must not
 * read the session): a success may then be kept by shared caches for 30 s, and served stale for
 * another 60 s while a fresh copy is fetched. Errors are never cached.
 */
export const SHARED_CACHE = "public, s-maxage=30, stale-while-revalidate=60";

export async function api<T>(fn: () => Promise<T>, { shared = false }: { shared?: boolean } = {}): Promise<Response> {
  try {
    return Response.json({ data: await fn() }, { headers: { "Cache-Control": shared ? SHARED_CACHE : "no-store" } });
  } catch (err) {
    const { status, ...error } = toErrorBody(err);
    return Response.json({ error }, { status, headers: { "Cache-Control": "no-store" } });
  }
}
