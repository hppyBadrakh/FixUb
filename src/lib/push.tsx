"use client";

// Push notifications in the browser: the switch that turns them on for this device, keeping the
// server's copy of the subscription right, and turning them off on sign-out.
//
//   const push = usePush();   // push.state: "on" | "off" | "denied" | "install-first" | "unavailable"
//   await push.enable();      // asks for permission, subscribes, tells the server
//
// The messages themselves are written by the server (src/server/push.ts) and shown by the
// service worker (public/sw.js). Push needs the service worker, so it only exists in production
// builds. On an iPhone or iPad it only works once FixUB is on the Home Screen ("install-first").
import { useCallback, useEffect, useState } from "react";
import { mutate } from "swr";
import { useT } from "@/lib/i18n";
import { useStore } from "@/lib/store";
import { subscribePush } from "@/server/actions/account";
import { isIos, keyBytes, registration, sameKey, supported, toServer, turnOffPushForSignOut } from "./push-device";

export { turnOffPushForSignOut } from "./push-device";

export type PushState = "on" | "off" | "denied" | "install-first" | "unavailable";

export function usePush() {
  const { user, server, ready } = useStore();
  const { lang } = useT();
  const [state, setState] = useState<PushState>("unavailable");
  const [busy, setBusy] = useState(false);

  const read = useCallback(async (): Promise<PushState> => {
    if (!user || !server.pushKey) return "unavailable";
    if (!supported()) return isIos() ? "install-first" : "unavailable";
    const reg = await registration();
    if (!reg) return "unavailable";
    if (Notification.permission === "denied") return "denied";
    return (await reg.pushManager.getSubscription()) ? "on" : "off";
  }, [user, server.pushKey]);
  const check = useCallback(async () => setState(await read()), [read]);

  useEffect(() => {
    if (!ready) return;
    let live = true;
    void read().then((s) => live && setState(s));
    return () => {
      live = false;
    };
  }, [ready, read]);

  /** Asks for permission (the browser's own dialog) and subscribes. Returns false if it didn't happen. */
  const enable = useCallback(async (): Promise<boolean> => {
    const reg = await registration();
    if (!reg || !server.pushKey) return false;
    setBusy(true);
    try {
      if ((await Notification.requestPermission()) !== "granted") {
        await check();
        return false;
      }
      const key = keyBytes(server.pushKey);
      let sub = await reg.pushManager.getSubscription();
      // Made with an older server key: those messages could never arrive.
      if (sub && !sameKey(sub.options.applicationServerKey, key)) {
        await sub.unsubscribe();
        sub = null;
      }
      sub ??= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
      const res = await subscribePush(toServer(sub, lang));
      if (!res.ok) {
        await sub.unsubscribe().catch(() => undefined);
        await check();
        return false;
      }
      setState("on");
      return true;
    } catch {
      await check();
      return false;
    } finally {
      setBusy(false);
    }
  }, [server.pushKey, lang, check]);

  const disable = useCallback(async () => {
    setBusy(true);
    try {
      await turnOffPushForSignOut();
    } finally {
      setBusy(false);
      await check();
    }
  }, [check]);

  return { state, busy, enable, disable };
}

/**
 * Keeps this device's subscription right while the app runs: sent again on start (so the server
 * has the current language, keys and person), dropped when nobody is signed in, and the bell
 * re-read when a push message arrives. Rendered once, in the layout.
 */
export function PushSync() {
  const { user, server, ready } = useStore();
  const { lang } = useT();
  const userId = user?.id ?? null;

  useEffect(() => {
    if (!ready || !server.pushKey) return;
    void (async () => {
      const reg = await registration();
      const sub = await reg?.pushManager.getSubscription();
      if (!sub) return;
      if (!userId) {
        // Signed out somewhere else, or the session ended: stop receiving this person's messages.
        await sub.unsubscribe().catch(() => undefined);
        return;
      }
      if (!sameKey(sub.options.applicationServerKey, keyBytes(server.pushKey!))) {
        await sub.unsubscribe().catch(() => undefined);
        return;
      }
      await subscribePush(toServer(sub, lang)).catch(() => undefined);
    })();
  }, [ready, userId, server.pushKey, lang]);

  useEffect(() => {
    if (!supported()) return;
    const onMessage = (e: MessageEvent) => {
      if (e.data?.type === "PUSH") void mutate("/api/v1/notifications");
    };
    navigator.serviceWorker.addEventListener("message", onMessage);
    return () => navigator.serviceWorker.removeEventListener("message", onMessage);
  }, []);

  return null;
}
