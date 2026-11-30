"use client";

// The React side of the outbox (the logic is in ./engine.ts): keeps the storage open, retries
// waiting reports in the background, and gives screens `useOutbox()`.
//
// Retries run only while FixUB is open (a server action can't be called from a service worker):
// on start, when the connection comes back, when the tab is shown again, and every 30 s.
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { useToast } from "@/components/ui/feedback";
import { uid } from "@/lib/domain/rules";
import { useT } from "@/lib/i18n";
import { useStore } from "@/lib/store";
import {
  LOCAL_PREFIX,
  attemptSend,
  discard,
  enqueue,
  flushDue,
  purgeStalePhotos,
  retryNow,
  type QueuedReport,
  type ReportPayload,
  type SendDeps,
  type SendResult,
} from "./engine";
import { openIndexedDbStore, type OutboxStore } from "./store";

export type SubmitResult = SendResult | { kind: "unavailable" } | { kind: "too_many" };

interface OutboxValue {
  /** The browser can keep reports and photos on this phone. */
  available: boolean;
  /** This person's waiting and failed reports, newest first. */
  entries: QueuedReport[];
  /** Ids being sent right now. */
  sending: ReadonlySet<string>;
  /** Keeps a photo on this phone; returns its `local:…` id, or null when that isn't possible. */
  saveDraftPhoto(blob: Blob): Promise<string | null>;
  /** `null`: the storage isn't open yet. `undefined`: the photo is gone. */
  getPhotoBlob(ref: string): Promise<Blob | undefined | null>;
  discardDraftPhoto(ref: string): Promise<void>;
  /** Saves the report on this phone, then tries to send it once. */
  submit(payload: ReportPayload, photoRefs: string[], requestId: string): Promise<SubmitResult>;
  sendNow(id: string): Promise<void>;
  remove(id: string): Promise<void>;
}

const OutboxContext = createContext<OutboxValue | null>(null);

const RETRY_EVERY_MS = 30_000;
const CHANNEL = "fixub-outbox";

export function OutboxProvider({ children }: { children: React.ReactNode }) {
  const { user, act } = useStore();
  const { t } = useT();
  const toast = useToast();
  const [store, setStore] = useState<OutboxStore | null>(null);
  const [available, setAvailable] = useState(true);
  const [all, setAll] = useState<QueuedReport[]>([]);
  const [sending, setSending] = useState<ReadonlySet<string>>(new Set());
  const inFlight = useRef(new Set<string>());
  const channel = useRef<BroadcastChannel | null>(null);
  const deps = useRef<SendDeps | null>(null);
  const userId = user ? user.id : null;

  useEffect(() => {
    deps.current = {
      uploadPhoto: (blob) => act.savePhoto(blob),
      createReport: (input) => act.createReport(input),
      now: () => Date.now(),
      online: () => navigator.onLine !== false,
    };
  });

  useEffect(() => {
    let alive = true;
    openIndexedDbStore().then(
      (s) => {
        if (!alive) return;
        setStore(s);
        void purgeStalePhotos(s, Date.now()).catch(() => {});
        // The first read of what is waiting.
        void s.listReports().then((list) => alive && setAll(list), () => {});
      },
      () => alive && setAvailable(false),
    );
    return () => {
      alive = false;
    };
  }, []);

  const reload = useCallback(async () => {
    if (!store) return;
    try {
      setAll(await store.listReports());
    } catch {}
  }, [store]);

  // Other tabs change the same storage: tell each other.
  useEffect(() => {
    if (typeof BroadcastChannel === "undefined") return;
    const ch = new BroadcastChannel(CHANNEL);
    channel.current = ch;
    ch.onmessage = () => void reload();
    return () => {
      ch.close();
      channel.current = null;
    };
  }, [reload]);

  const changed = useCallback(async () => {
    await reload();
    channel.current?.postMessage(1);
  }, [reload]);

  const track = useCallback(async <T,>(id: string, work: () => Promise<T>): Promise<T> => {
    inFlight.current.add(id);
    setSending(new Set(inFlight.current));
    try {
      return await work();
    } finally {
      inFlight.current.delete(id);
      setSending(new Set(inFlight.current));
    }
  }, []);

  const announce = useCallback(
    (results: SendResult[]) => {
      for (const r of results) {
        if (r.kind === "sent") {
          toast({
            tone: "success",
            title: t("Хүлээж байсан мэдээлэл илгээгдлээ", "Your waiting report was sent"),
            body: r.report.ref,
          });
        }
      }
    },
    [toast, t],
  );

  const flush = useCallback(async () => {
    if (!store || !userId || !deps.current) return;
    const run = async () => announce(await flushDue(store, deps.current!, userId, inFlight.current));
    try {
      // One tab at a time; a second tab that finds the lock taken just skips this round.
      if (typeof navigator !== "undefined" && navigator.locks) {
        await navigator.locks.request("fixub-outbox", { ifAvailable: true }, async (lock) => {
          if (lock) await run();
        });
      } else {
        await run();
      }
    } catch {}
    await changed();
  }, [store, userId, announce, changed]);

  useEffect(() => {
    if (!store || !userId) return;
    const run = () => void flush();
    const onVisible = () => document.visibilityState === "visible" && run();
    run();
    window.addEventListener("online", run);
    document.addEventListener("visibilitychange", onVisible);
    const timer = setInterval(run, RETRY_EVERY_MS);
    return () => {
      window.removeEventListener("online", run);
      document.removeEventListener("visibilitychange", onVisible);
      clearInterval(timer);
    };
  }, [store, userId, flush]);

  const saveDraftPhoto = useCallback(
    async (blob: Blob) => {
      if (!store) return null;
      const id = LOCAL_PREFIX + uid("photo-");
      try {
        await store.putPhoto(id, blob);
        return id;
      } catch {
        return null;
      }
    },
    [store],
  );

  const getPhotoBlob = useCallback(async (ref: string) => (store ? store.getPhoto(ref).catch(() => undefined) : null), [store]);

  const discardDraftPhoto = useCallback(
    async (ref: string) => {
      if (store) await store.deletePhoto(ref).catch(() => {});
    },
    [store],
  );

  const submit = useCallback(
    async (payload: ReportPayload, photoRefs: string[], requestId: string): Promise<SubmitResult> => {
      if (!store || !userId || !deps.current) return { kind: "unavailable" };
      let saved;
      try {
        saved = await enqueue(store, { id: requestId, userId, payload, photoRefs, now: Date.now() });
      } catch {
        return { kind: "unavailable" }; // the phone's storage is full or refused
      }
      if (!saved.ok) return { kind: "too_many" };
      await changed();
      const res = await track(requestId, () => attemptSend(store, deps.current!, requestId, "interactive"));
      await changed();
      return res;
    },
    [store, userId, changed, track],
  );

  const sendNow = useCallback(
    async (id: string) => {
      if (!store || !deps.current) return;
      announce([await track(id, () => retryNow(store, deps.current!, id))]);
      await changed();
    },
    [store, announce, changed, track],
  );

  const remove = useCallback(
    async (id: string) => {
      if (!store) return;
      const entry = await store.getReport(id);
      if (entry) await discard(store, entry);
      await changed();
    },
    [store, changed],
  );

  const entries = useMemo(
    () => (userId ? all.filter((e) => e.userId === userId).sort((a, b) => b.createdAt - a.createdAt) : []),
    [all, userId],
  );

  const value = useMemo<OutboxValue>(
    () => ({ available, entries, sending, saveDraftPhoto, getPhotoBlob, discardDraftPhoto, submit, sendNow, remove }),
    [available, entries, sending, saveDraftPhoto, getPhotoBlob, discardDraftPhoto, submit, sendNow, remove],
  );
  return <OutboxContext.Provider value={value}>{children}</OutboxContext.Provider>;
}

export function useOutbox(): OutboxValue {
  const v = useContext(OutboxContext);
  if (!v) throw new Error("useOutbox must be used inside OutboxProvider");
  return v;
}
