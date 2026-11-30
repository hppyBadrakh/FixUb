// The outbox engine: reports that couldn't be sent yet (src/lib/outbox/engine.ts).
// Pure logic with fake storage and fake network calls; no browser and no database.
import { beforeEach, describe, expect, it } from "vitest";
import {
  MAX_ATTEMPTS,
  MAX_WAITING,
  attemptSend,
  backoffMs,
  classify,
  discard,
  enqueue,
  flushDue,
  purgeStalePhotos,
  retryNow,
  type ReportPayload,
  type SendDeps,
} from "@/lib/outbox/engine";
import { memoryStore, type OutboxStore } from "@/lib/outbox/store";
import type { CreateReportInput } from "@/lib/domain/rules";
import type { ErrorCode } from "@/server/errors";

const payload: ReportPayload = {
  category: "roads",
  subcategory: "pothole",
  description: "A pothole about a metre wide.",
  lng: 106.9,
  lat: 47.9,
  addressHint: "Peace Avenue",
  district: "sukhbaatar",
};
const jpeg = () => new Blob(["x"], { type: "image/jpeg" });
const apiError = (code: ErrorCode) => Object.assign(new Error(code), { code });

interface Fake extends SendDeps {
  clock: { t: number };
  uploads: number;
  created: CreateReportInput[];
  /** What the next calls do; the last one repeats. */
  uploadPlan: Array<"ok" | ErrorCode>;
  createPlan: Array<"ok" | ErrorCode>;
  isOnline: boolean;
}

function fake(): Fake {
  const f: Fake = {
    clock: { t: 1_000_000 },
    uploads: 0,
    created: [],
    uploadPlan: ["ok"],
    createPlan: ["ok"],
    isOnline: true,
    now: () => f.clock.t,
    online: () => f.isOnline,
    async uploadPhoto() {
      const step = f.uploadPlan.length > 1 ? f.uploadPlan.shift()! : f.uploadPlan[0];
      if (step !== "ok") throw apiError(step);
      return `srv-photo-${++f.uploads}`;
    },
    async createReport(input) {
      f.created.push(input);
      const step = f.createPlan.length > 1 ? f.createPlan.shift()! : f.createPlan[0];
      return step === "ok" ? { ok: true, report: { id: "r1", ref: "FX-26-00001" } } : { ok: false, error: step };
    },
  };
  return f;
}

let store: OutboxStore;
let deps: Fake;
const queue = (id = "req-aaaaaaaa", photoRefs: string[] = ["local:a"], userId = "u1") =>
  enqueue(store, { id, userId, payload, photoRefs, now: deps.now() });

beforeEach(async () => {
  store = memoryStore(() => deps.now());
  deps = fake();
  await store.putPhoto("local:a", jpeg());
  await store.putPhoto("local:b", jpeg());
});

describe("sending", () => {
  it("uploads local photos, files the report with the entry id as its request key, and cleans up", async () => {
    await queue("req-1", ["local:a", "local:b", "server-photo"]);
    const res = await attemptSend(store, deps, "req-1", "interactive");
    expect(res).toEqual({ kind: "sent", report: { id: "r1", ref: "FX-26-00001" } });
    expect(deps.created).toHaveLength(1);
    expect(deps.created[0].clientRequestId).toBe("req-1");
    // Server ids only, in the draft's order: the two uploads, then the photo that was already on the server.
    expect(deps.created[0].photoIds).toEqual(["srv-photo-1", "srv-photo-2", "server-photo"]);
    expect(await store.listReports()).toEqual([]);
    expect(await store.listPhotos()).toEqual([]);
  });

  it("does nothing, and counts nothing, while offline", async () => {
    await queue();
    deps.isOnline = false;
    const res = await attemptSend(store, deps, "req-aaaaaaaa", "interactive");
    expect(res.kind).toBe("queued");
    expect(deps.uploads).toBe(0);
    expect(deps.created).toHaveLength(0);
    expect((await store.getReport("req-aaaaaaaa"))!.attempts).toBe(0);
  });

  it("sends as soon as the connection is back, without waiting out the first-try grace period", async () => {
    await queue();
    deps.isOnline = false;
    await attemptSend(store, deps, "req-aaaaaaaa", "interactive");
    deps.isOnline = true;
    deps.clock.t += 5_000; // far less than the 60 s a fresh entry normally waits
    expect((await flushDue(store, deps, "u1")).map((r) => r.kind)).toEqual(["sent"]);
  });

  it("keeps the report when the connection fails, and waits longer each time", async () => {
    await queue();
    deps.createPlan = ["internal"];
    const first = await attemptSend(store, deps, "req-aaaaaaaa", "interactive");
    expect(first.kind).toBe("queued");
    const a = (await store.getReport("req-aaaaaaaa"))!;
    expect(a.attempts).toBe(1);
    expect(a.nextAttemptAt).toBe(deps.now() + backoffMs(1));
    await attemptSend(store, deps, "req-aaaaaaaa", "background");
    expect((await store.getReport("req-aaaaaaaa"))!.nextAttemptAt).toBe(deps.now() + backoffMs(2));
  });

  it("never uploads the same photo twice, even across failed tries", async () => {
    await queue("req-1", ["local:a", "local:b"]);
    deps.createPlan = ["internal", "ok"];
    await attemptSend(store, deps, "req-1", "interactive");
    expect(deps.uploads).toBe(2);
    await attemptSend(store, deps, "req-1", "background");
    expect(deps.uploads).toBe(2);
    expect(deps.created[1].photoIds).toEqual(["srv-photo-1", "srv-photo-2"]);
    expect(deps.created[1].clientRequestId).toBe(deps.created[0].clientRequestId);
  });

  it("remembers the first photo when the second upload fails", async () => {
    await queue("req-1", ["local:a", "local:b"]);
    deps.uploadPlan = ["ok", "internal", "ok"];
    const first = await attemptSend(store, deps, "req-1", "interactive");
    expect(first.kind).toBe("queued");
    expect(deps.created).toHaveLength(0);
    expect((await store.getReport("req-1"))!.photos.map((p) => p.uploadedId)).toEqual(["srv-photo-1", undefined]);
    await attemptSend(store, deps, "req-1", "background");
    expect(deps.uploads).toBe(2); // one more, for the second photo only
    expect(deps.created[0].photoIds).toEqual(["srv-photo-1", "srv-photo-2"]);
  });

  it("reports a photo that has disappeared from this phone as a permanent failure", async () => {
    await queue("req-1", ["local:gone"]);
    const res = await attemptSend(store, deps, "req-1", "background");
    expect(res.kind).toBe("failed");
    expect((await store.getReport("req-1"))!.error).toBe("photo_missing");
  });

  it("returns 'missing' for an entry that no longer exists", async () => {
    expect(await attemptSend(store, deps, "nope", "background")).toEqual({ kind: "missing" });
  });
});

describe("refusals", () => {
  it.each<ErrorCode>(["out_of_area", "description_length", "invalid_category", "photo_required", "invalid_input"])(
    "%s with the person watching: the entry is removed and the draft's photos come back",
    async (error) => {
      await queue("req-1", ["local:a", "local:b"]);
      deps.createPlan = [error];
      const res = await attemptSend(store, deps, "req-1", "interactive");
      expect(res).toEqual({ kind: "rejected", error, photoIds: ["srv-photo-1", "srv-photo-2"] });
      expect(await store.listReports()).toEqual([]);
      // The local copies of uploaded photos are gone: the draft now points at the server's.
      expect(await store.listPhotos()).toEqual([]);
    },
  );

  it("a permanent refusal in the background keeps the entry, marked failed, and stops trying", async () => {
    await queue();
    deps.createPlan = ["out_of_area"];
    const res = await attemptSend(store, deps, "req-aaaaaaaa", "background");
    expect(res.kind).toBe("failed");
    const e = (await store.getReport("req-aaaaaaaa"))!;
    expect([e.status, e.error]).toEqual(["failed", "out_of_area"]);
    deps.clock.t += 24 * 3600_000;
    expect(await flushDue(store, deps, "u1")).toEqual([]);
  });

  it("a rate limit shows at once with the person watching, and waits 10 minutes in the background", async () => {
    await queue("req-1", ["local:a"]);
    deps.createPlan = ["rate_limited"];
    expect((await attemptSend(store, deps, "req-1", "interactive")).kind).toBe("rejected");

    await queue("req-2", ["local:b"]);
    const bg = await attemptSend(store, deps, "req-2", "background");
    expect(bg.kind).toBe("queued");
    expect((await store.getReport("req-2"))!.nextAttemptAt).toBe(deps.now() + 10 * 60_000);
  });

  it("stops retrying by itself after MAX_ATTEMPTS failed tries", async () => {
    await queue();
    deps.createPlan = ["internal"];
    let last;
    for (let i = 0; i < MAX_ATTEMPTS; i++) last = await attemptSend(store, deps, "req-aaaaaaaa", "background");
    expect(last!.kind).toBe("failed");
    expect((await store.getReport("req-aaaaaaaa"))!.error).toBe("gave_up");
  });
});

describe("signing in", () => {
  it("waits for sign-in, then sends once the same person is signed in again", async () => {
    await queue();
    deps.createPlan = ["signed_out", "ok"];
    const first = await attemptSend(store, deps, "req-aaaaaaaa", "interactive");
    expect(first.kind).toBe("needs_signin");
    expect((await store.getReport("req-aaaaaaaa"))!.attempts).toBe(0);
    const results = await flushDue(store, deps, "u1");
    expect(results.map((r) => r.kind)).toEqual(["sent"]);
  });

  it("never sends someone else's report", async () => {
    await queue("req-1", ["local:a"], "u1");
    deps.clock.t += 5 * 60_000;
    expect(await flushDue(store, deps, "u2")).toEqual([]);
    expect(deps.created).toHaveLength(0);
    expect(await store.getReport("req-1")).toBeDefined();
  });
});

describe("the background retry", () => {
  it("leaves a fresh entry to the interactive try, then picks it up", async () => {
    await queue();
    expect(await flushDue(store, deps, "u1")).toEqual([]);
    deps.clock.t += 61_000;
    expect((await flushDue(store, deps, "u1")).map((r) => r.kind)).toEqual(["sent"]);
  });

  it("waits for each entry's own time", async () => {
    await queue();
    deps.createPlan = ["internal", "ok"];
    await attemptSend(store, deps, "req-aaaaaaaa", "interactive");
    deps.clock.t += 10_000;
    expect(await flushDue(store, deps, "u1")).toEqual([]);
    deps.clock.t += backoffMs(1);
    expect((await flushDue(store, deps, "u1")).map((r) => r.kind)).toEqual(["sent"]);
  });

  it("skips entries that are being sent right now", async () => {
    await queue();
    deps.clock.t += 61_000;
    expect(await flushDue(store, deps, "u1", new Set(["req-aaaaaaaa"]))).toEqual([]);
  });

  it("'Send now' clears the waiting time and the failed-tries count", async () => {
    await queue();
    deps.createPlan = ["internal"];
    for (let i = 0; i < MAX_ATTEMPTS; i++) await attemptSend(store, deps, "req-aaaaaaaa", "background");
    expect((await store.getReport("req-aaaaaaaa"))!.status).toBe("failed");
    deps.createPlan = ["ok"];
    expect((await retryNow(store, deps, "req-aaaaaaaa")).kind).toBe("sent");
  });
});

describe("saving", () => {
  it("allows only MAX_WAITING reports per person, but not for another person or the same id again", async () => {
    for (let i = 0; i < MAX_WAITING; i++) expect((await queue(`req-${i}000000`, [])).ok).toBe(true);
    expect(await queue("req-extra000", [])).toEqual({ ok: false, reason: "too_many" });
    expect((await queue("req-0000000", [])).ok).toBe(true); // the same report again
    expect((await queue("req-other00", [], "u2")).ok).toBe(true);
  });

  it("discard removes the entry and its photos from this phone", async () => {
    const { entry } = (await queue("req-1", ["local:a", "server-photo"])) as { ok: true; entry: Parameters<typeof discard>[1] };
    await discard(store, entry);
    expect(await store.listReports()).toEqual([]);
    expect((await store.listPhotos()).map((p) => p.id)).toEqual(["local:b"]);
  });

  it("purges only old photos that no report uses", async () => {
    await queue("req-1", ["local:a"]);
    deps.clock.t += 8 * 864e5;
    await store.putPhoto("local:fresh", jpeg()); // taken just now
    await purgeStalePhotos(store, deps.now());
    expect((await store.listPhotos()).map((p) => p.id).sort()).toEqual(["local:a", "local:fresh"]);
  });
});

describe("classify and backoff", () => {
  it("sorts error codes", () => {
    expect(classify("internal")).toBe("retry");
    expect(classify("rate_limited")).toBe("retry_later");
    expect(classify("signed_out")).toBe("signin");
    expect(classify("out_of_area")).toBe("permanent");
    expect(classify("consent_required")).toBe("permanent");
  });

  it("doubles from 30 s up to 15 minutes", () => {
    expect([1, 2, 3, 4, 5, 6, 7, 20].map((n) => backoffMs(n) / 1000)).toEqual([30, 60, 120, 240, 480, 900, 900, 900]);
  });
});
