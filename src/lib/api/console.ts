"use client";

// How the admin and staff consoles stay live without reading their lists every 15 s.
//
//   const reports = useConsoleApi<ReportsResponse>("/api/v1/admin/reports");   // a console list
//   useConsoleChanges(isAdmin || isStaff);                                     // once, in the store
//
// `useConsoleChanges` asks the server every 15 s for one number that goes up with every change
// (GET /api/v1/changes, src/server/changes.ts). Every console answer carries the number it was
// read at, so a list whose number differs is behind, and only then is it read again. Because the
// lists themselves are compared, not "did the number move since last time", a reload that failed
// or a change that landed while a list was loading is noticed at the next check.
//
// Paged lists (./paged.ts) are out of reach of SWR's mutate-by-filter, so they hear the number
// through `onChangeNumber` and compare their pages with `pagesBehind`.
import { useSWRConfig } from "swr";
import { ApiError, CONSOLE_REFRESH_MS, useApi, useLiveApi } from "./hooks";
import type { ChangesResponse, ConsoleAnswer } from "./types";
import type { SWRConfiguration } from "swr";

/** The endpoints whose answers carry a change number. */
const CONSOLE_LIST = /^\/api\/v1\/(admin|staff)\/(reports|activity|dashboard)(\?|$)/;

/** What SWR's cache holds for one address. */
interface Cached {
  data?: unknown;
  isValidating?: boolean;
}

/** Is this a console list that doesn't show change number `latest` yet, and isn't being read right now? */
export function isBehind(key: unknown, cached: Cached | undefined, latest: number): boolean {
  if (typeof key !== "string" || !CONSOLE_LIST.test(key)) return false;
  // Already on its way. If it left too early to show the change, the next check notices.
  if (cached?.isValidating) return false;
  return (cached?.data as Partial<ChangesResponse> | undefined)?.changes !== latest;
}

/** Is any loaded page of a paged list from before change number `latest`? */
export function pagesBehind(pages: readonly Partial<ChangesResponse>[] | undefined, latest: number): boolean {
  return !!pages?.some((page) => page.changes !== latest);
}

const listeners = new Set<(latest: number) => void>();

/** Calls `listener` with the change number after every check. Returns the function that stops it. */
export function onChangeNumber(listener: (latest: number) => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/** Asks every 15 s whether anything changed, and reads the console lists on screen that are behind again. */
export function useConsoleChanges(on: boolean): void {
  const { cache, mutate } = useSWRConfig();
  useLiveApi<ChangesResponse>(on ? "/api/v1/changes" : null, {
    onSuccess: ({ changes }) => {
      void mutate((key) => isBehind(key, typeof key === "string" ? cache.get(key) : undefined, changes));
      for (const listener of listeners) listener(changes);
    },
  });
}

/**
 * A list of the consoles. `useConsoleChanges` says when to read it again, also when the tab gets
 * focus. The slow refresh is for what changes without a write: the passing of time, or a script.
 */
export function useConsoleApi<T>(path: string | null, config?: SWRConfiguration<ConsoleAnswer<T>, ApiError>) {
  return useApi<ConsoleAnswer<T>>(path, { refreshInterval: CONSOLE_REFRESH_MS, revalidateOnFocus: false, keepPreviousData: true, ...config });
}

/**
 * The public list as a staff console may show it. The console reads that list rarely, but its own
 * `queue` has every report of `organizationId`: a public copy that claims to be theirs and isn't
 * in the queue is from before the report went to another organization.
 */
export function withoutMovedAway<T extends { id: string; organizationId?: string }>(
  city: readonly T[],
  queue: readonly T[] | undefined,
  organizationId: string | undefined,
): readonly T[] {
  if (!queue || !organizationId) return city;
  const ours = new Set(queue.map((r) => r.id));
  return city.filter((r) => r.organizationId !== organizationId || ours.has(r.id));
}
