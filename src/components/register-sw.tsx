"use client";

import { useEffect } from "react";

/**
 * Registers /sw.js (see public/sw.js) once the page has loaded. Only in production: in development
 * a service worker would serve stale files and hide changes.
 */
export function RegisterServiceWorker() {
  useEffect(() => {
    if (process.env.NODE_ENV !== "production" || !("serviceWorker" in navigator)) return;
    const register = () => {
      // `updateViaCache: "none"`: always check the network for a new sw.js, never the HTTP cache.
      navigator.serviceWorker.register("/sw.js", { scope: "/", updateViaCache: "none" }).catch(() => {});
    };
    if (document.readyState === "complete") register();
    else window.addEventListener("load", register, { once: true });
  }, []);
  return null;
}
