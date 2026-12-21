"use client";

// The overview's numbers, counted on the server in SQL (GET /api/v1/admin/dashboard and
// /staff/dashboard), read again after every change (./console.ts).
//
//   const dashboard = useDashboard("admin", days);
//   const s = dashboard?.summary ?? summarize(visible, now, days);
//
// It is `undefined` while the first answer is on its way: the screen then counts the same
// numbers itself from the loaded reports with src/lib/domain/metrics.ts, which the SQL is
// tested against, so nothing jumps when the answer arrives.
import { useStore } from "@/lib/store";
import { useConsoleApi } from "./console";
import type { DashboardResponse } from "./types";

export function useDashboard(area: "admin" | "staff", days: 1 | 7 | 30 = 7): DashboardResponse | undefined {
  const { user } = useStore();
  const mayRead = area === "admin" ? user?.role === "admin" : user?.role === "org_staff" || user?.role === "org_manager";
  // "The last 7 days" moves on by itself: a tab left open overnight counts again when it gets focus.
  return useConsoleApi<DashboardResponse>(mayRead ? `/api/v1/${area}/dashboard?days=${days}` : null, { revalidateOnFocus: true }).data;
}
