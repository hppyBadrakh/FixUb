"use client";

// FixUB as an installed app: the service worker (public/sw.js), updates, installing, and being
// offline. Screens read it with `usePwa()`.
//
// - Registers /sw.js in production builds only: in development it would serve stale files.
// - `updateReady` / `applyUpdate()`: a new version waits until the person chooses to reload.
// - `install`: "chrome" when the browser offers its install prompt (Android, desktop Chrome and
//   Edge), "ios" on an iPhone or iPad not yet on the home screen (it has no prompt: the person
//   uses Share → Add to Home Screen), null when installed or not possible.
// - `offline`, `savedAt`: no connection, and the time the data on screen was saved, when it came
//   from the service worker's copy (fetchApi reports that, see src/lib/api/hooks.ts).
// - `forgetPrivateData()`: deletes what the service worker kept for the signed-in person.
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { mutate } from "swr";

export const SAVED_DATA_EVENT = "fixub:saved-data";
export const LIVE_DATA_EVENT = "fixub:live-data";
/** Same names as in public/sw.js. */
const PRIVATE_CACHE_PREFIXES = ["fixub-private-", "fixub-photos-"];

/** The event Chrome fires when it would let the site be installed. Not in TypeScript's DOM types. */
interface InstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
}

interface PwaValue {
  updateReady: boolean;
  applyUpdate(): void;
  install: "chrome" | "ios" | null;
  /** Shows Chrome's install prompt. Resolves to whether the person accepted. */
  promptInstall(): Promise<boolean>;
  offline: boolean;
  savedAt: number | null;
  forgetPrivateData(): Promise<void>;
}

const PwaContext = createContext<PwaValue | null>(null);

/**
 * Deletes what the service worker kept for the signed-in person (their reports, notifications,
 * photos). Called on sign-out; the worker also does it when it sees nobody, or someone else, signed in.
 */
export async function forgetPrivateData(): Promise<void> {
  if (typeof caches === "undefined") return;
  for (const key of await caches.keys()) {
    if (PRIVATE_CACHE_PREFIXES.some((p) => key.startsWith(p))) await caches.delete(key);
  }
}

const standalone = () =>
  window.matchMedia("(display-mode: standalone)").matches || (navigator as Navigator & { standalone?: boolean }).standalone === true;

const isIos = () =>
  /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);

export function PwaProvider({ children }: { children: React.ReactNode }) {
  const [waiting, setWaiting] = useState<ServiceWorker | null>(null);
  const [prompt, setPrompt] = useState<InstallPromptEvent | null>(null);
  const [iosCanAdd, setIosCanAdd] = useState(false);
  const [offline, setOffline] = useState(false);
  const [savedAt, setSavedAt] = useState<number | null>(null);
  const reloading = useRef(false);

  // The service worker and updates.
  useEffect(() => {
    if (process.env.NODE_ENV !== "production" || !("serviceWorker" in navigator)) return;
    let registration: ServiceWorkerRegistration | undefined;
    const watch = (reg: ServiceWorkerRegistration) => {
      // A waiting worker while another one controls the page is an update.
      if (reg.waiting && navigator.serviceWorker.controller) setWaiting(reg.waiting);
      reg.addEventListener("updatefound", () => {
        const next = reg.installing;
        next?.addEventListener("statechange", () => {
          if (next.state === "installed" && navigator.serviceWorker.controller) setWaiting(next);
        });
      });
    };
    const hadController = !!navigator.serviceWorker.controller;
    const onControllerChange = () => {
      // The new version took over because the person pressed Reload (or in another tab): load it.
      if (reloading.current) return window.location.reload();
      // The first install took over this page: what is on screen was loaded without it, so read
      // it again through the worker, which saves it for offline use.
      if (!hadController) void mutate((key) => typeof key === "string" && key.startsWith("/api/v1/"));
    };
    navigator.serviceWorker.addEventListener("controllerchange", onControllerChange);
    const register = () => {
      // `updateViaCache: "none"`: always check the network for a new sw.js, never the HTTP cache.
      navigator.serviceWorker
        .register("/sw.js", { scope: "/", updateViaCache: "none" })
        .then((reg) => {
          registration = reg;
          watch(reg);
        })
        .catch(() => {});
    };
    if (document.readyState === "complete") register();
    else window.addEventListener("load", register, { once: true });
    // An app left open for days still hears about new versions.
    const check = () => {
      if (document.visibilityState === "visible") registration?.update().catch(() => {});
    };
    document.addEventListener("visibilitychange", check);
    const hourly = setInterval(check, 60 * 60_000);
    return () => {
      navigator.serviceWorker.removeEventListener("controllerchange", onControllerChange);
      document.removeEventListener("visibilitychange", check);
      clearInterval(hourly);
    };
  }, []);

  // Installing.
  useEffect(() => {
    const onPrompt = (e: Event) => {
      // Keep the browser's mini-infobar quiet: FixUB offers it from its menu instead.
      e.preventDefault();
      setPrompt(e as InstallPromptEvent);
    };
    const onInstalled = () => {
      setPrompt(null);
      setIosCanAdd(false);
    };
    window.addEventListener("beforeinstallprompt", onPrompt);
    window.addEventListener("appinstalled", onInstalled);
    // eslint-disable-next-line react-hooks/set-state-in-effect -- read the device on the client only
    setIosCanAdd(isIos() && !standalone());
    return () => {
      window.removeEventListener("beforeinstallprompt", onPrompt);
      window.removeEventListener("appinstalled", onInstalled);
    };
  }, []);

  // Connection, and whether the data on screen is a saved copy.
  useEffect(() => {
    const update = () => setOffline(navigator.onLine === false);
    const onSaved = (e: Event) => {
      const at = (e as CustomEvent<number>).detail;
      // The oldest copy on screen is the honest time to show.
      setSavedAt((current) => (current === null ? at : Math.min(current, at)));
    };
    const onLive = () => setSavedAt(null);
    update();
    window.addEventListener("online", update);
    window.addEventListener("offline", update);
    window.addEventListener(SAVED_DATA_EVENT, onSaved);
    window.addEventListener(LIVE_DATA_EVENT, onLive);
    return () => {
      window.removeEventListener("online", update);
      window.removeEventListener("offline", update);
      window.removeEventListener(SAVED_DATA_EVENT, onSaved);
      window.removeEventListener(LIVE_DATA_EVENT, onLive);
    };
  }, []);

  const applyUpdate = useCallback(() => {
    if (!waiting) return;
    reloading.current = true;
    waiting.postMessage({ type: "SKIP_WAITING" });
  }, [waiting]);

  const promptInstall = useCallback(async () => {
    if (!prompt) return false;
    await prompt.prompt();
    const { outcome } = await prompt.userChoice;
    // A prompt can only be shown once; Chrome fires a new event if it may be offered again.
    setPrompt(null);
    return outcome === "accepted";
  }, [prompt]);

  const value = useMemo<PwaValue>(
    () => ({
      updateReady: !!waiting,
      applyUpdate,
      install: prompt ? "chrome" : iosCanAdd ? "ios" : null,
      promptInstall,
      offline,
      savedAt,
      forgetPrivateData,
    }),
    [waiting, applyUpdate, prompt, iosCanAdd, promptInstall, offline, savedAt],
  );
  return <PwaContext.Provider value={value}>{children}</PwaContext.Provider>;
}

export function usePwa(): PwaValue {
  const v = useContext(PwaContext);
  if (!v) throw new Error("usePwa must be used inside PwaProvider");
  return v;
}
