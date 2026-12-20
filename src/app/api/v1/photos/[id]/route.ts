// GET /api/v1/photos/{id}: the photo itself (image/jpeg), for <img src>. Who may see which
// photo is decided in findPhoto(). Errors are the usual JSON `{ error }`.
import { getActor } from "@/server/actor";
import { withDb } from "@/server/db";
import { toErrorBody } from "@/server/errors";
import { findPhoto, openPhoto } from "@/server/photos";

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const photo = await withDb((db) => findPhoto(db, () => getActor(db), id));
    // A photo never changes, so its id is its version. But a report can be hidden later: keep the
    // photo out of shared caches, let the browser reuse it for an hour, and then ask again. The
    // answer to that is usually 304, with no bytes and without opening R2.
    const etag = `"${id}"`;
    const caching = { "Cache-Control": "private, max-age=3600", ETag: etag };
    if (request.headers.get("If-None-Match")?.includes(etag)) return new Response(null, { status: 304, headers: caching });

    const { body, size } = await openPhoto(photo);
    return new Response(body, {
      headers: {
        ...caching,
        "Content-Type": photo.contentType,
        "Content-Length": String(size),
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch (err) {
    const { status, ...error } = toErrorBody(err);
    return Response.json({ error }, { status, headers: { "Cache-Control": "no-store" } });
  }
}
