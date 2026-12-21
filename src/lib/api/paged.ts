"use client";

// A list the server pages through (GET /api/v1/admin/reports and /staff/reports): the first page
// is read at once, `loadMore()` reads the page after the last one. Like the other console lists
// (./console.ts), every loaded page is read again once a change has been made, by anyone, so rows
// another person changed update in place; otherwise every 30 minutes.
//
//   const list = usePagedReports("/api/v1/admin/reports", { q: "pothole", sort: "oldest" }, 50);
//   list.reports, list.hasMore, list.loadMore(), list.isLoadingMore
//
// A change of filters starts again from the first page (the key holds the filters), and the
// previous rows stay on screen until the new first page arrives.
import { useEffect, useRef } from "react";
import useSWRInfinite from "swr/infinite";
import { onChangeNumber, pagesBehind } from "./console";
import { CONSOLE_REFRESH_MS, fetchApi, type ApiError } from "./hooks";
import type { ConsoleAnswer, ReportsResponse } from "./types";
import type { Report } from "@/lib/types";

export type QueueQuery = Record<string, string | undefined>;

export function queueUrl(path: string, query: QueueQuery, limit: number, cursor?: string | null): string {
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) if (v) params.set(k, v);
  params.set("limit", String(limit));
  if (cursor) params.set("cursor", cursor);
  return `${path}?${params}`;
}

export function usePagedReports(path: string | null, query: QueueQuery, limit = 50) {
  const { data, error, size, setSize, isLoading, isValidating, mutate } = useSWRInfinite<ConsoleAnswer<ReportsResponse>, ApiError>(
    (index, previous) => {
      if (!path) return null;
      if (index > 0 && !previous?.nextCursor) return null; // the last page is already loaded
      return queueUrl(path, query, limit, index > 0 ? previous?.nextCursor : null);
    },
    fetchApi,
    { refreshInterval: CONSOLE_REFRESH_MS, revalidateOnFocus: false, keepPreviousData: true, revalidateFirstPage: true },
  );

  // After every "has anything changed?": if a loaded page is behind, read them all again
  // (`mutate()` with no arguments re-reads every page). Not while they are already on their way.
  const pages = useRef(data);
  const busy = useRef(isValidating);
  useEffect(() => {
    pages.current = data;
    busy.current = isValidating;
  });
  useEffect(() => onChangeNumber((latest) => void (!busy.current && pagesBehind(pages.current, latest) && mutate())), [mutate]);

  // A row can move between pages while the pages are re-read: show each report once.
  const seen = new Set<string>();
  const reports: Report[] = [];
  for (const p of data ?? []) {
    for (const r of p.reports) {
      if (!seen.has(r.id)) {
        seen.add(r.id);
        reports.push(r);
      }
    }
  }
  const last = data?.[data.length - 1];
  return {
    reports,
    /** The first page has not arrived yet. */
    isLoading: isLoading && !data,
    error,
    hasMore: !!last?.nextCursor,
    isLoadingMore: size > (data?.length ?? 0) && isValidating,
    loadMore: () => setSize(size + 1),
    mutate,
  };
}
