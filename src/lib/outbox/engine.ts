// The outbox: reports that couldn't be sent yet. Everything here is plain logic with its
// dependencies passed in (the storage, the two network calls, the clock), so tests can run it
// without a browser. The React side is src/lib/outbox/provider.tsx.
//
// How a report moves:
//
//   Submit → saved in the outbox first (so nothing is lost if the page closes) → one try right away
//   → sent, or kept and tried again later (when the connection is back and FixUB is open).
//
// Sending twice can't make two reports: the report's `clientRequestId` is the outbox entry's id, and
// the server answers a repeated id with the report it already made (src/server/actions/reports-citizen.ts).
// Photos can't be repeated like that, so an uploaded photo's id is saved in the entry at once and
// never uploaded again.
import type { CreateReportInput } from "@/lib/domain/rules";
import type { ErrorCode } from "@/server/errors";
import type { OutboxStore } from "./store";

/** Ids of photos that only exist on this phone so far. A server photo id never starts like this. */
export const LOCAL_PREFIX = "local:";
export const isLocalPhoto = (ref: string) => ref.startsWith(LOCAL_PREFIX);

/** Reports one person may have waiting at once (each holds up to LIMITS.photosMax photos). */
export const MAX_WAITING = 5;
/** Failed tries (the connection was there, the send still failed) before the entry stops retrying by itself. */
export const MAX_ATTEMPTS = 20;
/** A photo taken for a draft that never became a report is thrown away after this long. */
export const DRAFT_PHOTO_MAX_AGE_MS = 7 * 864e5;
/** A new entry isn't picked up by the background retry for this long: the first try is the interactive one. */
const FIRST_TRY_GRACE_MS = 60_000;

export type ReportPayload = Omit<CreateReportInput, "photoIds" | "clientRequestId">;

export interface QueuedPhoto {
  /** What the draft calls it: a server photo id, or `local:…` for a photo held on this phone. */
  ref: string;
  /** The server's id once a local photo has been uploaded. */
  uploadedId?: string;
}

export type QueueStatus = "waiting" | "needs_signin" | "failed";
export type QueueError = ErrorCode | "gave_up" | "photo_missing";

export interface QueuedReport {
  /** The report's `clientRequestId`. */
  id: string;
  /** Only this person's sign-in sends it. */
  userId: string;
  createdAt: number;
  payload: ReportPayload;
  photos: QueuedPhoto[];
  status: QueueStatus;
  /** Failed tries while online. */
  attempts: number;
  nextAttemptAt: number;
  error?: QueueError;
}

export interface SendDeps {
  /** Uploads a photo, returns the server's id. Throws an error with a `code` (ApiError) when it fails. */
  uploadPhoto(blob: Blob): Promise<string>;
  createReport(input: CreateReportInput): Promise<{ ok: true; report: { id: string; ref: string } } | { ok: false; error: ErrorCode }>;
  now(): number;
  online(): boolean;
}

/* ---------- Which failures are worth another try ---------- */

export type Verdict = "retry" | "retry_later" | "signin" | "permanent";

export function classify(code: ErrorCode): Verdict {
  switch (code) {
    // The server or the connection let us down (a network failure arrives as "internal" too).
    case "internal":
    case "not_configured":
      return "retry";
    case "rate_limited":
      return "retry_later";
    // The person has to sign in again; the report waits for that.
    case "signed_out":
      return "signin";
    // Nothing about asking again changes the answer: bad location, text, photo or category.
    default:
      return "permanent";
  }
}

/** The error code of whatever a network call threw (an ApiError has `code`); anything else is "internal". */
export function errorCodeOf(err: unknown): ErrorCode {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" ? (code as ErrorCode) : "internal";
}

/** 30 s, 1 min, 2 min … up to 15 min. A rate limit waits 10 min. */
export function backoffMs(attempts: number, rateLimited = false): number {
  if (rateLimited) return 10 * 60_000;
  return Math.min(15 * 60_000, 30_000 * 2 ** Math.max(0, attempts - 1));
}

/* ---------- Saving ---------- */

export type EnqueueResult = { ok: true; entry: QueuedReport } | { ok: false; reason: "too_many" };

/** Writes the report to the outbox before anything is sent. The same id again replaces the entry. */
export async function enqueue(
  store: OutboxStore,
  input: { id: string; userId: string; payload: ReportPayload; photoRefs: string[]; now: number },
): Promise<EnqueueResult> {
  const others = (await store.listReports()).filter((e) => e.userId === input.userId && e.id !== input.id);
  if (others.length >= MAX_WAITING) return { ok: false, reason: "too_many" };
  const entry: QueuedReport = {
    id: input.id,
    userId: input.userId,
    createdAt: input.now,
    payload: input.payload,
    photos: input.photoRefs.map((ref) => ({ ref })),
    status: "waiting",
    attempts: 0,
    nextAttemptAt: input.now + FIRST_TRY_GRACE_MS,
  };
  await store.putReport(entry);
  return { ok: true, entry };
}

/** Removes an entry and the photos that only lived on this phone for it. */
export async function discard(store: OutboxStore, entry: QueuedReport): Promise<void> {
  await store.deleteReport(entry.id);
  for (const p of entry.photos) if (isLocalPhoto(p.ref)) await store.deletePhoto(p.ref);
}

/** Deletes photos from drafts that never became a report (and aren't part of any entry). */
export async function purgeStalePhotos(store: OutboxStore, now: number): Promise<void> {
  const used = new Set((await store.listReports()).flatMap((e) => e.photos.map((p) => p.ref)));
  for (const p of await store.listPhotos()) {
    if (!used.has(p.id) && now - p.createdAt > DRAFT_PHOTO_MAX_AGE_MS) await store.deletePhoto(p.id);
  }
}

/* ---------- Sending ---------- */

export type SendMode = "interactive" | "background";

export type SendResult =
  | { kind: "sent"; report: { id: string; ref: string } }
  /** Not sent; it will be tried again. */
  | { kind: "queued"; entry: QueuedReport }
  | { kind: "needs_signin"; entry: QueuedReport }
  /** Background only: it can't be sent as it is (kept for the person to see and delete). */
  | { kind: "failed"; entry: QueuedReport }
  /** Interactive only: the server refused it for good. The entry is gone; `photoIds` are the draft's photos, with uploaded ones as server ids. */
  | { kind: "rejected"; error: QueueError; photoIds: string[] }
  | { kind: "missing" };

const serverIds = (entry: QueuedReport) => entry.photos.flatMap((p) => (p.uploadedId ? [p.uploadedId] : isLocalPhoto(p.ref) ? [] : [p.ref]));

/**
 * One try at sending an entry: upload the photos that are still only on this phone (remembering
 * each upload), then file the report. `interactive` is the person watching the Submit button;
 * `background` is a retry nobody is waiting for.
 */
export async function attemptSend(store: OutboxStore, deps: SendDeps, id: string, mode: SendMode): Promise<SendResult> {
  const entry = await store.getReport(id);
  if (!entry) return { kind: "missing" };
  // No connection: don't try, and don't count it as a failure. When the connection is back,
  // this goes first, without waiting out a backoff that was set before it dropped.
  if (!deps.online()) {
    if (entry.nextAttemptAt > 0) {
      entry.nextAttemptAt = 0;
      await store.putReport(entry);
    }
    return { kind: "queued", entry };
  }

  let failure: QueueError | null = null;

  for (const photo of entry.photos) {
    if (photo.uploadedId || !isLocalPhoto(photo.ref)) continue;
    const blob = await store.getPhoto(photo.ref);
    if (!blob) {
      failure = "photo_missing";
      break;
    }
    try {
      photo.uploadedId = await deps.uploadPhoto(blob);
      await store.putReport(entry);
    } catch (err) {
      failure = errorCodeOf(err);
      break;
    }
  }

  if (!failure) {
    let res: Awaited<ReturnType<SendDeps["createReport"]>>;
    try {
      res = await deps.createReport({ ...entry.payload, photoIds: serverIds(entry), clientRequestId: entry.id });
    } catch {
      res = { ok: false, error: "internal" };
    }
    if (res.ok) {
      await discard(store, entry);
      return { kind: "sent", report: res.report };
    }
    failure = res.error;
  }

  const verdict = failure === "photo_missing" ? "permanent" : classify(failure);

  if (verdict === "signin") {
    entry.status = "needs_signin";
    entry.error = failure;
    await store.putReport(entry);
    return { kind: "needs_signin", entry };
  }

  // Refused for good, or (with the person watching) rate limited: they should see the reason now.
  if (verdict === "permanent" || (verdict === "retry_later" && mode === "interactive")) {
    if (mode === "interactive") {
      const photoIds = entry.photos.map((p) => p.uploadedId ?? p.ref);
      await store.deleteReport(entry.id);
      // Photos already on the server are referenced by their server id now; the local copies can go.
      for (const p of entry.photos) if (p.uploadedId && isLocalPhoto(p.ref)) await store.deletePhoto(p.ref);
      return { kind: "rejected", error: failure, photoIds };
    }
    entry.status = "failed";
    entry.error = failure;
    await store.putReport(entry);
    return { kind: "failed", entry };
  }

  entry.attempts += 1;
  entry.error = failure;
  if (entry.attempts >= MAX_ATTEMPTS) {
    entry.status = "failed";
    entry.error = "gave_up";
    await store.putReport(entry);
    return { kind: "failed", entry };
  }
  entry.status = "waiting";
  entry.nextAttemptAt = deps.now() + backoffMs(entry.attempts, verdict === "retry_later");
  await store.putReport(entry);
  return { kind: "queued", entry };
}

/** Tries every entry of this person whose time has come. A person who signed in again gets their "needs sign-in" entries retried. */
export async function flushDue(store: OutboxStore, deps: SendDeps, userId: string, skip: ReadonlySet<string> = new Set()): Promise<SendResult[]> {
  const results: SendResult[] = [];
  const mine = (await store.listReports()).filter((e) => e.userId === userId).sort((a, b) => a.createdAt - b.createdAt);
  for (const found of mine) {
    if (skip.has(found.id)) continue;
    if (found.status === "needs_signin") {
      await store.putReport({ ...found, status: "waiting", error: undefined, nextAttemptAt: 0 });
    } else if (found.status !== "waiting" || found.nextAttemptAt > deps.now()) {
      continue;
    }
    results.push(await attemptSend(store, deps, found.id, "background"));
  }
  return results;
}

/** "Send now": clears the waiting time and the failed-tries count, then tries once. */
export async function retryNow(store: OutboxStore, deps: SendDeps, id: string): Promise<SendResult> {
  const entry = await store.getReport(id);
  if (!entry) return { kind: "missing" };
  await store.putReport({ ...entry, status: "waiting", attempts: 0, error: undefined, nextAttemptAt: 0 });
  return attemptSend(store, deps, id, "background");
}
