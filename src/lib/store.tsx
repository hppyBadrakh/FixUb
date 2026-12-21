"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { usePathname } from "next/navigation";
import { useSWRConfig } from "swr";
import { useConsoleApi, useConsoleChanges, withoutMovedAway } from "./api/console";
import { CONSOLE_REFRESH_MS, PUBLIC_REFRESH_MS, useApi, useLiveApi } from "./api/hooks";
import { covers, mapBoxFor, type Box } from "./map-box";
import type { ActivityResponse, CategoriesResponse, MeResponse, MySignalsResponse, OrganizationsResponse, ReportsResponse, SessionUser, StaffResponse } from "./api/types";
import { authClient } from "./auth-client";
import { withMySignals } from "./my-signals";
import { turnOffPushForSignOut } from "@/lib/push-device";
import { forgetPrivateData } from "./pwa";
import { makeCatalog, type Catalog } from "./catalog";
import { storeActions, type StoreActions } from "./store-actions";
import type { AppState, Report, User } from "./types";

/** What this deployment offers (from GET /api/v1/me). */
export interface ServerInfo {
  /** Google sign-in is available. */
  google: boolean;
  /**
   * This is a demonstration deployment (DEMO_LOGIN=true on the server): the login page offers
   * one-click sample users, and screens say that the data is sample data.
   */
  demoLogin: boolean;
  /** New reports are only public once an admin has reviewed them. */
  reviewBeforePublic: boolean;
  /** The sample users the login page offers there; empty everywhere else. */
  sampleUsers: User[];
  /** The server's public push key, or null when this server sends no push messages. */
  pushKey: string | null;
}

export type SignInResult = { ok: true } | { ok: false; message: string };

interface StoreValue {
  ready: boolean;
  /**
   * What the screens show, put together from `/api/v1`: what this user may see, with everyone's
   * changes within about 15 s. The server decides what is in it; the screens only filter and sort.
   */
  state: AppState;
  /** Everything a screen can change: `await act.setPriority(…)`. See src/lib/store-actions.ts. */
  act: StoreActions;
  /** The signed-in user (the server's session), or null. */
  user: User | null;
  /** The user has accepted the notice about what a report makes public (`act.acceptTerms()`). */
  consented: boolean;
  server: ServerInfo;
  /** Sign in as one of the sample users. Only works where the server has DEMO_LOGIN=true. */
  signInAsSample: (userId: string) => Promise<SignInResult>;
  /** Start Google sign-in; the browser leaves the page. `next` is where to land afterwards. */
  signInWithGoogle: (next?: string) => Promise<SignInResult>;
  signOut: () => Promise<void>;
  /** Reads everything from the server again. `act` does it itself after each write. */
  refresh: () => Promise<unknown>;
  /** Reports changed in the last ~1.6 s (by anyone) — for the highlight wash. */
  freshIds: ReadonlySet<string>;
  /** Category and subcategory lookups (the tree is editable by admins). */
  catalog: Catalog;
  /**
   * The home page's map reports its viewport here once the visitor moves it. The public list then
   * holds the reports of that area (see `mapBoxFor`) instead of the whole city, and follows the
   * map when it leaves that area.
   */
  setMapView: (view: readonly [number, number, number, number]) => void;
}

const StoreContext = createContext<StoreValue | null>(null);

/** The session's user in the screens' `User` shape: organization and unit by slug ("org-road"). */
function toUser(u: SessionUser): User {
  return { id: u.id, name: u.name, role: u.role, organizationId: u.organizationSlug ?? undefined, unitId: u.unitSlug ?? undefined };
}

function changedIds(prev: AppState, next: AppState): string[] {
  const before = new Map(prev.reports.map((r) => [r.id, r]));
  return next.reports
    .filter((r) => {
      const b = before.get(r.id);
      if (!b) return prev.reports.length > 0;
      if (b === r) return false;
      return (
        b.version !== r.version ||
        b.updatedAt !== r.updatedAt ||
        b.visibility !== r.visibility ||
        b.confirmations.length !== r.confirmations.length ||
        b.feedback.length !== r.feedback.length ||
        b.flags.length !== r.flags.length
      );
    })
    .map((r) => r.id);
}

/** Shown instead of the app when the server can't serve it at all. */
function Unavailable({ unreachable, onRetry }: { unreachable: boolean; onRetry: () => void }) {
  const offline = typeof navigator !== "undefined" && navigator.onLine === false;
  return (
    <main className="mx-auto max-w-lg px-4 py-24 text-center">
      <h1 className="text-title-2 font-[650]">
        {offline ? "Интернэт холболт алга" : unreachable ? "Сервертэй холбогдож чадсангүй" : "Сервер тохируулагдаагүй байна"}
      </h1>
      <p className="mt-2 text-body text-ink-muted">
        {offline
          ? "You're offline, and this page hasn't been opened on this phone before. Check your connection and try again."
          : unreachable
          ? "The server can't be reached. Check your connection and try again."
          : "This server has no database or sign-in secret configured (the D1 binding, BETTER_AUTH_SECRET). See the README."}
      </p>
      <button type="button" onClick={onRetry} className="mt-6 rounded-md border border-line-strong px-4 py-2 text-label font-[600]">
        Дахин оролдох / Try again
      </button>
    </main>
  );
}

export function FixubProvider({ children }: { children: React.ReactNode }) {
  // Who is signed in, and what the server offers. Re-checked when the tab regains focus, so
  // signing in or out in another tab shows up here too.
  const me = useApi<MeResponse>("/api/v1/me", { shouldRetryOnError: false });
  const [freshIds, setFreshIds] = useState<ReadonlySet<string>>(new Set());
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());

  const flash = useCallback((ids: string[]) => {
    if (!ids.length) return;
    setFreshIds((s) => new Set([...s, ...ids]));
    for (const id of ids) {
      clearTimeout(timers.current.get(id));
      timers.current.set(
        id,
        setTimeout(() => {
          setFreshIds((s) => {
            const n = new Set(s);
            n.delete(id);
            return n;
          });
        }, 1600),
      );
    }
  }, []);

  const on = !!me.data?.configured;
  const server = useMemo<ServerInfo>(
    () => ({
      google: !!me.data?.google,
      demoLogin: !!me.data?.demoLogin,
      reviewBeforePublic: !!me.data?.reviewBeforePublic,
      sampleUsers: me.data?.sampleUsers ?? [],
      pushKey: me.data?.pushKey ?? null,
    }),
    [me.data],
  );
  const sessionUser = me.data?.user ?? null;
  const user = useMemo<User | null>(() => (sessionUser ? toUser(sessionUser) : null), [sessionUser]);

  /* ---- The lists come from /api/v1. A citizen's own reports are re-read every 15 s, what can
     wait once a minute. The consoles' lists are large, so a console asks every 15 s whether
     anything changed and reads them again only then (./api/console.ts). Every poll costs a Worker
     request and the rows it reads, and the free plan has a daily limit on both. ---- */
  const role = user?.role;
  const isStaff = role === "org_staff" || role === "org_manager";
  const isAdmin = role === "admin";
  // The admin list is built for the admin as the viewer, so it already has their own reports and
  // answers in it; everyone else asks for those separately.
  const ownLists = !!role && !isAdmin;
  const calm = { refreshInterval: PUBLIC_REFRESH_MS };
  useConsoleChanges(isAdmin || isStaff);
  // On the home page the public list is the map's area; everywhere else it is the whole city.
  const pathname = usePathname();
  // Until the visitor moves the map the list is the plain one the page preloaded (and the service
  // worker keeps for offline use); from the first move on it follows the map.
  const [mapBox, setMapBox] = useState<Box | null>(null);
  const setMapView = useCallback((view: Box) => setMapBox((current) => (current && covers(current, view) ? current : mapBoxFor(view))), []);
  const publicPath = pathname === "/" && mapBox ? `/api/v1/reports?bbox=${mapBox.join(",")}` : "/api/v1/reports";
  // A console works on its own list, which replaces the public entries. An admin's holds every
  // report the public list does (open ones and the last 90 days, hidden ones too), so the public
  // list adds nothing to it; for staff it is the rest of the city's map.
  const rarely = { refreshInterval: 10 * PUBLIC_REFRESH_MS };
  const hardlyEver = { refreshInterval: CONSOLE_REFRESH_MS, revalidateOnFocus: false };
  const publicReports = useLiveApi<ReportsResponse>(on ? publicPath : null, isAdmin ? hardlyEver : isStaff ? rarely : calm);
  // Staff wait for their organization's queue, not for what they reported themselves.
  const myReports = useLiveApi<ReportsResponse>(ownLists ? "/api/v1/reports?mine=1" : null, isStaff ? calm : undefined);
  // The public list is the same for everyone (so a cache can keep it); this is the signed-in
  // user's own "me too" and "is it fixed?" answers, put back on top of it below. Only their own
  // actions change them, and those re-read everything (`refresh`).
  const mySignals = useLiveApi<MySignalsResponse>(ownLists ? "/api/v1/me/signals" : null, isStaff ? rarely : calm);
  const staffReports = useConsoleApi<ReportsResponse>(isStaff ? "/api/v1/staff/reports" : null);
  // Open reports and those changed in the last 90 days, like the public list: what the overview,
  // the map and the detail pages work with. The full history is read page by page where it is
  // listed (usePagedReports), so older reports are never cut off by this list's cap.
  const adminReports = useConsoleApi<ReportsResponse>(isAdmin ? "/api/v1/admin/reports?recent=1" : null);
  const organizations = useLiveApi<OrganizationsResponse>(on ? "/api/v1/organizations" : null, calm);
  // Not polled: the categories editor reads the same data and must not change under the admin's hands.
  const categories = useApi<CategoriesResponse>(on ? "/api/v1/categories" : null);
  const staff = useApi<StaffResponse>(isAdmin ? "/api/v1/admin/users" : null);
  // The activity feed exists only in the consoles: everything for admins, their own organization for staff.
  const activity = useConsoleApi<ActivityResponse>(isAdmin ? "/api/v1/admin/activity?limit=200" : isStaff ? "/api/v1/staff/activity?limit=200" : null);

  const state = useMemo<AppState>(() => {
    // Each list is what its endpoint lets this user see. A later list knows more about a report
    // (the reporter's own, the assigned staff's, the admin's), so it replaces the earlier entry.
    const byId = new Map<string, Report>();
    const city = withoutMovedAway(publicReports.data?.reports ?? [], staffReports.data?.reports, user?.organizationId);
    for (const list of [city, myReports.data?.reports, staffReports.data?.reports, adminReports.data?.reports]) {
      for (const r of list ?? []) byId.set(r.id, r);
    }
    const reports = [...byId.values()].map((r) => (user ? withMySignals(r, user.id, mySignals.data) : r)).sort((a, b) => b.createdAt - a.createdAt);
    return {
      reports,
      organizations: organizations.data?.organizations ?? [],
      categories: categories.data?.categories ?? [],
      users: staff.data?.users ?? [],
      activity: activity.data?.events ?? [],
    };
  }, [publicReports.data, myReports.data, staffReports.data, adminReports.data, mySignals.data, user, organizations.data, categories.data, staff.data, activity.data]);

  // Rows that changed since the server's last answer are highlighted for a moment.
  const lastState = useRef<AppState | null>(null);
  useEffect(() => {
    const prev = lastState.current;
    lastState.current = state;
    if (prev) flash(changedIds(prev, state));
  }, [state, flash]);

  // Wait for the server's answers before rendering: otherwise consoles flash "sign in", or an
  // empty list, on every load.
  const answered = (list: { data?: unknown; error?: unknown }, needed = true) => !needed || list.data !== undefined || list.error !== undefined;
  const ready =
    on &&
    answered(publicReports) &&
    answered(organizations) &&
    answered(categories) &&
    answered(myReports, ownLists) &&
    answered(mySignals, ownLists) &&
    answered(staffReports, isStaff) &&
    answered(adminReports, isAdmin);

  // Reads everything from the server again: after a write, and when the signed-in user changes.
  const { mutate: mutateCache } = useSWRConfig();
  // SWR leaves paged lists (src/lib/api/paged.ts) out of a mutate like this one. They follow the
  // change number instead, which is re-read here too, so they catch up as soon as it answers.
  const refresh = useCallback(() => mutateCache((key) => typeof key === "string" && key.startsWith("/api/v1/")), [mutateCache]);
  const act = useMemo(() => storeActions(refresh), [refresh]);

  const signInAsSample = useCallback(
    async (id: string): Promise<SignInResult> => {
      const res = await authClient.$fetch("/demo/sign-in", { method: "POST", body: { userId: id } });
      if (res.error) return { ok: false, message: res.error.message ?? "Sign-in failed." };
      await refresh();
      return { ok: true };
    },
    [refresh],
  );
  const signInWithGoogle = useCallback(async (next = "/"): Promise<SignInResult> => {
    const res = await authClient.signIn.social({ provider: "google", callbackURL: next, errorCallbackURL: "/login" });
    return res.error ? { ok: false, message: res.error.message ?? "Google sign-in failed." } : { ok: true };
  }, []);
  const signOut = useCallback(async () => {
    // First, while the session still exists: this phone stops getting this person's notifications.
    await turnOffPushForSignOut().catch(() => {});
    await authClient.signOut().catch(() => {});
    // A shared phone must not keep this person's reports for whoever comes next.
    await forgetPrivateData().catch(() => {});
    await refresh();
  }, [refresh]);

  const catalog = useMemo(() => makeCatalog(state.categories), [state.categories]);

  const value = useMemo<StoreValue>(
    () => ({ catalog, ready, state, act, user, consented: !!sessionUser?.consented, server, signInAsSample, signInWithGoogle, signOut, refresh, freshIds, setMapView }),
    [ready, state, act, user, sessionUser, server, signInAsSample, signInWithGoogle, signOut, refresh, freshIds, catalog, setMapView],
  );

  // No answer at all, or a server without a database: there is nothing to show.
  const unavailable = !me.isLoading && !on;
  return (
    <StoreContext.Provider value={value}>
      {unavailable ? <Unavailable unreachable={!me.data} onRetry={() => void me.mutate()} /> : children}
    </StoreContext.Provider>
  );
}

export function useStore(): StoreValue {
  const v = useContext(StoreContext);
  if (!v) throw new Error("useStore must be used inside FixubProvider");
  return v;
}

/** A clock that ticks so relative times ("5 min ago") stay current. */
export function useNow(intervalMs = 30_000): number {
  // Starts at 0 on the server; pages only render data after the store has its answers on the client.
  const [now, setNow] = useState(0);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- read the clock on the client only
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(t);
  }, [intervalMs]);
  return now;
}
