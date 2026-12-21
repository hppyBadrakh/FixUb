import "server-only";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { Db } from "@/db/client";
import { inList } from "@/db/sql";
import { reportImages, reports, reportStatusEvents } from "@/db/schema";
import type { UploadedPhoto } from "@/lib/api/types";
import { LIMITS } from "@/lib/meta";
import type { Writes } from "./atomic";
import { AppError } from "./errors";
import { isPublic } from "./queries/reports";

// Photos: the bytes live in Cloudflare R2 (binding `PHOTOS`), one row per photo in
// `report_images`. There is no other place for them: a D1 row holds at most 2 MB and a photo
// may be 4 MB, so a Worker without the binding refuses photos (`not_configured`).
//
// A photo is uploaded before the thing it belongs to exists:
//
//   1. the browser sends the JPEG        POST /api/v1/photos        → storePhoto()  → { id }
//   2. the server action attaches it     createReport / changeStatus → attachReportPhotos() /
//                                                                      attachCompletionPhoto()
//   3. anyone who may see the report     GET /api/v1/photos/{id}     → findPhoto()
//
// Until step 2 only the person who uploaded a photo can see it or attach it.

export const PHOTO_MAX_BYTES = 4 * 1024 * 1024;

/** The part of Cloudflare's R2Bucket this file uses. */
export interface PhotoBucket {
  put(key: string, value: Uint8Array, options?: { httpMetadata?: { contentType?: string } }): Promise<unknown>;
  get(key: string): Promise<{ body: ReadableStream; size: number } | null>;
  delete(key: string): Promise<void>;
}

/** The R2 bucket, or null where this Worker has no `PHOTOS` binding. */
async function r2Bucket(): Promise<PhotoBucket | null> {
  try {
    const { env } = await getCloudflareContext({ async: true });
    return (env as unknown as { PHOTOS?: PhotoBucket }).PHOTOS ?? null;
  } catch {
    return null; // not running on Workers and no local simulation
  }
}

/** Where photo bytes live: the R2 bucket. Throws `not_configured` where this Worker has none. */
export async function photoBucket(): Promise<PhotoBucket> {
  const bucket = await r2Bucket();
  if (!bucket) throw new AppError("not_configured", "This Worker has no R2 binding PHOTOS.");
  return bucket;
}

/**
 * Removes photo bytes from R2. Call it after the rows are deleted; a failure here only leaves an
 * object nothing points at, so it never fails the action. Without a binding nothing was stored.
 */
export async function deletePhotoObjects(keys: readonly string[]): Promise<void> {
  const bucket = await r2Bucket();
  if (!bucket) return;
  await Promise.all(keys.map((key) => bucket.delete(key).catch(() => {})));
}

/**
 * Width and height of a JPEG, or null when the bytes are not one. This is the file-type check:
 * the magic bytes (FF D8 FF) and a frame header must be there, whatever the request claims.
 */
export function readJpegSize(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) return null;
  let i = 2;
  while (i + 3 < bytes.length) {
    if (bytes[i] !== 0xff) return null;
    const marker = bytes[i + 1];
    if (marker === 0xff) {
      i += 1; // padding before a marker
      continue;
    }
    // Markers without a length: TEM, RSTn.
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      i += 2;
      continue;
    }
    // Image data or the end before any frame header: not a usable picture.
    if (marker === 0xda || marker === 0xd9) return null;
    const length = (bytes[i + 2] << 8) | bytes[i + 3];
    if (length < 2) return null;
    // SOF0–SOF15 hold the size; C4, C8 and CC share the range but are other segments.
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (i + 8 >= bytes.length) return null;
      const height = (bytes[i + 5] << 8) | bytes[i + 6];
      const width = (bytes[i + 7] << 8) | bytes[i + 8];
      return width > 0 && height > 0 ? { width, height } : null;
    }
    i += 2 + length;
  }
  return null;
}

export const photoUrl = (id: string) => `/api/v1/photos/${id}`;
const storageKey = (id: string) => `photos/${id}.jpg`;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Checks the bytes, stores them in R2 and records the photo as uploaded by `actor`. */
export async function storePhoto(db: Db, actor: { id: string }, bytes: Uint8Array): Promise<UploadedPhoto> {
  if (bytes.length === 0) throw new AppError("photo_required", "The request has no photo in it.");
  if (bytes.length > PHOTO_MAX_BYTES) throw new AppError("invalid_input", "The photo is larger than 4 MB.");
  const size = readJpegSize(bytes);
  if (!size) throw new AppError("invalid_input", "The file is not a JPEG photo.");

  const bucket = await photoBucket();
  const id = crypto.randomUUID();
  await bucket.put(storageKey(id), bytes, { httpMetadata: { contentType: "image/jpeg" } });
  try {
    await db.insert(reportImages).values({
      id,
      uploadedBy: actor.id,
      storageKey: storageKey(id),
      contentType: "image/jpeg",
      width: size.width,
      height: size.height,
      bytes: bytes.length,
    });
  } catch (err) {
    // No row, so nothing would ever point at the object: don't leave it behind.
    await bucket.delete(storageKey(id)).catch(() => {});
    throw err;
  }
  return { id, url: photoUrl(id), width: size.width, height: size.height, bytes: bytes.length };
}

const notYours = () =>
  new AppError("invalid_input", "A photo in the request was not uploaded by you, or is already used.");

/** Photos this person uploaded and hasn't attached to anything yet: the only ones they may attach. */
const looseUploadOf = (actor: { id: string }) => and(eq(reportImages.uploadedBy, actor.id), isNull(reportImages.reportId));

/**
 * Attaches the photos a citizen uploaded to their new report, in the order given. Call it in the
 * `atomically()` plan that creates the report, so a refusal saves nothing:
 *
 *   await atomically(db, async (w) => {
 *     w.add(db.insert(reports).values({ id: reportId, … }));
 *     await attachReportPhotos(db, w, actor, reportId, input.photoIds);
 *   });
 *
 * Refuses (`invalid_input`) a photo that someone else uploaded or that is already attached.
 */
export async function attachReportPhotos(
  db: Db,
  w: Writes,
  actor: { id: string },
  reportId: string,
  photoIds: readonly string[],
): Promise<void> {
  if (photoIds.length > LIMITS.photosMax) throw new AppError("too_many_photos");
  if (new Set(photoIds).size !== photoIds.length || !photoIds.every((id) => UUID.test(id))) throw notYours();
  if (photoIds.length === 0) return;
  const free = await db
    .select({ id: reportImages.id })
    .from(reportImages)
    .where(and(inList(reportImages.id, photoIds), looseUploadOf(actor)));
  if (free.length !== photoIds.length) throw notYours();

  for (const [position, id] of photoIds.entries()) {
    w.add(db.update(reportImages).set({ reportId, position }).where(and(eq(reportImages.id, id), looseUploadOf(actor))));
  }
  // After the updates: a photo someone attached elsewhere since the check was not updated, and
  // this fails the batch (the plan then runs again and refuses it).
  w.expect(sql`(SELECT count(*) FROM ${reportImages} WHERE ${inList(reportImages.id, photoIds)} AND ${reportImages.reportId} = ${reportId}) = ${photoIds.length}`);
}

/**
 * Attaches the completion photo staff uploaded to the status change that resolves a report: the
 * report's newest status event. Queue it after that event's insert, in the same `atomically()`
 * plan. Same refusals as attachReportPhotos.
 */
export async function attachCompletionPhoto(db: Db, w: Writes, actor: { id: string }, reportId: string, photoId: string): Promise<void> {
  if (!UUID.test(photoId)) throw notYours();
  const [free] = await db
    .select({ id: reportImages.id })
    .from(reportImages)
    .where(and(eq(reportImages.id, photoId), looseUploadOf(actor)));
  if (!free) throw notYours();

  const newestEvent = sql`(SELECT max(${reportStatusEvents.id}) FROM ${reportStatusEvents} WHERE ${reportStatusEvents.reportId} = ${reportId})`;
  w.add(
    db
      .update(reportImages)
      .set({ reportId, statusEventId: newestEvent, position: 0 })
      .where(and(eq(reportImages.id, photoId), looseUploadOf(actor))),
  );
  w.expect(
    sql`EXISTS (SELECT 1 FROM ${reportImages} WHERE ${reportImages.id} = ${photoId} AND ${reportImages.reportId} = ${reportId} AND ${reportImages.statusEventId} = ${newestEvent})`,
  );
}

/**
 * The stored photo, if the person asking may see it:
 * - attached to a public report: everyone, signed in or not;
 * - not attached yet, or on a report that isn't public (hidden, or not reviewed yet where
 *   REVIEW_BEFORE_PUBLIC is on): the uploader and admins.
 * Everything else is `not_found` (404), so a hidden photo can't be told from a missing one.
 *
 * `whoAsks` is a function because it costs two or three round trips to D1 and nearly every photo
 * is public: it is called only for the ones that are not.
 */
export async function findPhoto(
  db: Db,
  whoAsks: () => Promise<{ id: string; role: string } | null>,
  id: string,
): Promise<{ storageKey: string; contentType: string }> {
  if (!UUID.test(id)) throw new AppError("not_found");
  const [photo] = await db
    .select({
      storageKey: reportImages.storageKey,
      contentType: reportImages.contentType,
      uploadedBy: reportImages.uploadedBy,
      visibility: reports.visibility,
      priority: reports.priority,
    })
    .from(reportImages)
    .leftJoin(reports, eq(reports.id, reportImages.reportId))
    .where(eq(reportImages.id, id));
  if (!photo) throw new AppError("not_found");

  const shown = photo.visibility !== null && isPublic({ visibility: photo.visibility, priority: photo.priority });
  if (!shown) {
    const actor = await whoAsks();
    const isInsider = !!actor && (actor.role === "admin" || actor.id === photo.uploadedBy);
    if (!isInsider) throw new AppError("not_found");
  }
  return { storageKey: photo.storageKey, contentType: photo.contentType };
}

/** The bytes of a photo from findPhoto(), as a stream: the browser gets the first ones at once. */
export async function openPhoto(photo: { storageKey: string }): Promise<{ body: ReadableStream; size: number }> {
  const object = await (await photoBucket()).get(photo.storageKey);
  if (!object) throw new AppError("not_found");
  return object;
}
