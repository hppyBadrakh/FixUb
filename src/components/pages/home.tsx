"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { MapPinOff, Search, X } from "lucide-react";
import { Button, IconButton } from "@/components/ui/button";
import { EmptyState, SampleDataPill, Skeleton, useToast } from "@/components/ui/feedback";
import { ReportRow } from "@/components/fixub/report-parts";
import { ReportMap } from "@/components/fixub/report-map";
import { Photo } from "@/components/fixub/photo";
import { BottomSheet, type SheetSnap } from "@/components/ui/bottom-sheet";
import { useMediaQuery } from "@/lib/use-media-query";
import { cn } from "@/lib/cn";
import { reportTitle, resolvedAt, summarize } from "@/lib/domain/metrics";
import { formatHours } from "@/lib/format";
import { useT } from "@/lib/i18n";
import type { Catalog } from "@/lib/catalog";
import { DISTRICT_META, ICONS, OPEN_STATUSES } from "@/lib/meta";
import { fetchApi, useApi } from "@/lib/api/hooks";
import type { ReportResponse, ReportsResponse, StatisticsResponse } from "@/lib/api/types";
import { useNow, useStore } from "@/lib/store";
import type { CategorySlug, Report, ReportStatus, StatusTimelineEvent } from "@/lib/types";

/** What the phone shows first: open problems, the fixed ones, or both. */
type Tab = "open" | "fixed" | "all";
const TAB_STATUSES: Record<Tab, ReportStatus[]> = {
  open: OPEN_STATUSES,
  fixed: ["resolved"],
  all: [...OPEN_STATUSES, "resolved"],
};
/** Height of the collapsed list sheet on a phone: grab bar plus the count. */
const SHEET_PEEK = 72;
const REF_LIKE = /^FX-?\d{2}-?\d{4,}$/i;
const hideScrollbar = "[scrollbar-width:none] [&::-webkit-scrollbar]:hidden";

export function matchesQuery(r: Report, q: string, catalog: Catalog) {
  if (!q) return true;
  const cat = catalog.get(r.category);
  const sub = catalog.sub(r.category, r.subcategory);
  const hay = [
    r.ref,
    r.addressHint,
    r.addressHintEn,
    r.description,
    r.descriptionEn,
    cat?.name.mn,
    cat?.name.en,
    sub?.name.mn,
    sub?.name.en,
    DISTRICT_META[r.district].label.mn,
    DISTRICT_META[r.district].label.en,
  ]
    .join(" ")
    .toLowerCase();
  return q
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .every((w) => hay.includes(w));
}

export function HomeExplorer() {
  const { ready, state, freshIds, catalog, setMapView } = useStore();
  const { lang, t, pick } = useT();
  const router = useRouter();
  const params = useSearchParams();
  const toast = useToast();
  const now = useNow();

  // Filters live in the URL so views can be shared (FR-002).
  const tab: Tab = params.get("tab") === "fixed" ? "fixed" : params.get("tab") === "all" ? "all" : "open";
  const category = (params.get("cat") ?? "all") as CategorySlug | "all";
  const [q, setQ] = useState(params.get("q") ?? "");
  const deferredQ = useDeferredValue(q);
  const [selectedId, setSelectedId] = useState<string | null>(params.get("sel"));
  const [trackError, setTrackError] = useState("");
  const wide = useMediaQuery("(min-width: 768px)");
  const [snap, setSnap] = useState<SheetSnap>(0);
  const listRefs = useRef(new Map<string, HTMLButtonElement>());

  const setParam = (patch: Record<string, string | null>) => {
    const next = new URLSearchParams(params.toString());
    for (const [k, v] of Object.entries(patch)) {
      if (v === null || v === "") next.delete(k);
      else next.set(k, v);
    }
    const s = next.toString();
    router.replace(s ? `/?${s}` : "/", { scroll: false });
  };

  useEffect(() => {
    const id = setTimeout(() => {
      if ((params.get("q") ?? "") !== deferredQ) setParam({ q: deferredQ || null });
    }, 300);
    return () => clearTimeout(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deferredQ]);

  // The list holds the map's area (see setMapView). A report picked by a link (?sel=) may lie
  // outside it: it is read on its own and added.
  const listedSelected = selectedId ? state.reports.some((r) => r.id === selectedId) : true;
  const selectedOnly = useApi<ReportResponse>(ready && selectedId && !listedSelected ? `/api/v1/reports/${selectedId}` : null).data?.report;
  const publicReports = useMemo(
    () => [...state.reports, ...(selectedOnly ? [selectedOnly] : [])].filter((r) => r.visibility === "visible"),
    [state.reports, selectedOnly],
  );
  const base = useMemo(
    () =>
      publicReports.filter(
        (r) => (category === "all" || r.category === category) && matchesQuery(r, deferredQ.trim(), catalog),
      ),
    [publicReports, category, deferredQ, catalog],
  );
  const statuses = TAB_STATUSES[tab];
  const shown = useMemo(
    () => base.filter((r) => statuses.includes(r.status)).sort((a, b) => b.createdAt - a.createdAt),
    [base, statuses],
  );
  const counts = useMemo(() => {
    const n = (list: ReportStatus[]) => base.filter((r) => list.includes(r.status)).length;
    return { open: n(TAB_STATUSES.open), fixed: n(TAB_STATUSES.fixed), all: n(TAB_STATUSES.all) };
  }, [base]);
  // The headline numbers cover every report, not the map's area: counted in SQL, like the statistics page.
  const serverStats = useApi<StatisticsResponse>("/api/v1/statistics?days=30", { refreshInterval: 60_000 }).data;
  const stats = useMemo(() => serverStats?.summary ?? summarize(publicReports, now, 30), [serverStats, publicReports, now]);
  const recentlyFixed = useMemo(
    () =>
      publicReports
        .filter((r) => r.status === "resolved")
        .map((r) => ({ r, at: Math.max(0, ...resolvedAt(r)) }))
        .filter((x) => x.at > 0)
        .sort((a, b) => b.at - a.at)
        .slice(0, 4),
    [publicReports],
  );

  // Keep the selected row in view inside the desktop list. On a phone the page itself scrolls, so leave it be.
  useEffect(() => {
    if (selectedId && window.matchMedia("(min-width: 768px)").matches) {
      listRefs.current.get(selectedId)?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    }
  }, [selectedId]);

  // Nothing found: open the sheet so the "no reports match" message and its button are in view.
  const sheetSnap: SheetSnap = shown.length === 0 && snap === 0 ? 1 : snap;

  if (!ready) return <HomeLoading />;

  // One field for both jobs: a reference number opens that report, anything else narrows the map and list.
  const onSearch = async (e: React.FormEvent) => {
    e.preventDefault();
    const ref = q.trim().toUpperCase().replace(/\s/g, "");
    if (!REF_LIKE.test(ref)) return;
    let hit = state.reports.find((r) => r.ref === ref || (r.ref.endsWith(ref.replace(/^FX-?/, "")) && ref.length >= 4));
    // Not among the recent ones on this page: ask the server for that exact reference.
    if (!hit && /^FX-\d{2}-\d{5,}$/.test(ref)) {
      hit = (await fetchApi<ReportsResponse>(`/api/v1/reports?ref=${ref}`).catch(() => null))?.reports[0];
    }
    if (hit && hit.visibility === "visible") router.push(`/reports/${hit.id}`);
    else setTrackError(t("Ийм дугаартай мэдээлэл олдсонгүй. Жишээ: FX-26-04101", "No report with that number. Example: FX-26-04101"));
  };

  const clearAll = () => {
    setQ("");
    router.replace("/", { scroll: false });
  };

  const map = (
    <ReportMap
      className="h-full w-full"
      ariaLabel={t("Улаанбаатарын мэдээллийн газрын зураг", "Map of reports in Ulaanbaatar")}
      reports={shown}
      selectedId={selectedId}
      onSelect={(id) => {
        setSelectedId(id);
        if (id) setSnap(0); // make room for the selected report's panel
      }}
      detailHref={(id) => `/reports/${id}`}
      legendStatuses={statuses}
      onLocateError={(m) => toast({ tone: "info", title: m })}
      compact
      // The map's work waits for the visitor's first touch: see ReportMap's loadOn.
      loadOn="interaction"
      onViewport={setMapView}
    />
  );
  const countLine = (
    <>
      <b className="font-[600] text-ink tnum">{shown.length}</b> {t("мэдээлэл", shown.length === 1 ? "report" : "reports")}
    </>
  );
  const listBody =
    shown.length === 0 ? (
      <EmptyState
        icon={MapPinOff}
        title={t("Тохирох мэдээлэл алга", "No reports match")}
        action={<Button onClick={clearAll}>{t("Шүүлтүүрийг цэвэрлэх", "Clear filters")}</Button>}
      >
        {t("Асуудал харвал анхных нь болж мэдээлээрэй.", "If you see a problem, you can be the first to report it.")}
      </EmptyState>
    ) : (
      <ul className="divide-y divide-line" aria-label={t("Мэдээллийн жагсаалт", "Report list")}>
        {shown.map((r) => (
          <li key={r.id}>
            <ReportRow
              ref={(el) => {
                if (el) listRefs.current.set(r.id, el);
                else listRefs.current.delete(r.id);
              }}
              report={r}
              now={now}
              selected={r.id === selectedId}
              fresh={freshIds.has(r.id)}
              onOpen={(id) => router.push(`/reports/${id}`)}
            />
          </li>
        ))}
      </ul>
    );

  const mapCredit = (className: string) => (
    <p className={cn("text-caption text-ink-subtle", className)}>
      {t("Газрын зураг: © OpenStreetMap-ийн хувь нэмэр оруулагчид, OpenFreeMap.", "Map: © OpenStreetMap contributors, OpenFreeMap.")}
    </p>
  );
  const fixedRail = (className: string) =>
    recentlyFixed.length > 0 && (
      <section className={className} aria-labelledby="fixed-title">
        <h2 id="fixed-title" className="text-title-3 font-[700]">
          {t("Сүүлд засагдсан", "Recently fixed")}
        </h2>
        <ul className={cn("-mx-4 mt-2.5 flex snap-x snap-mandatory gap-3 overflow-x-auto px-4 pb-2 md:mx-0 md:px-0", hideScrollbar)}>
          {recentlyFixed.map(({ r, at }) => (
            <li key={r.id} className="w-[78%] max-w-[300px] shrink-0 snap-start">
              <FixedCard report={r} fixedAt={at} catalog={catalog} />
            </li>
          ))}
        </ul>
      </section>
    );

  const tabs: { id: Tab; label: string }[] = [
    { id: "open", label: t("Нээлттэй", "Open") },
    { id: "fixed", label: t("Засагдсан", "Fixed") },
    { id: "all", label: t("Бүгд", "All") },
  ];

  return (
    // Laid out by HomeShell's grid, under its heading.
    <>
      <HomeSummary
        counts={
          <>
            <span className="text-brand tnum">{stats.open}</span> {t("нээлттэй", "open")} ·{" "}
            <span className="text-[var(--status-resolved-text)] tnum">{stats.resolved}</span> {t("засагдсан", "fixed")}
          </>
        }
        details={
          <>
            <span>
              {t("Сүүлийн 30 хоног", "Last 30 days")}
              {stats.medianResponse !== null && ` · ${t("анхны хариу", "first reply in")} ${formatHours(stats.medianResponse, lang)}`}
            </span>
            <SampleDataPill />
          </>
        }
      />
      <form onSubmit={onSearch} className={SEARCH_CELL} noValidate role="search">
        <label htmlFor="home-search" className="sr-only">
          {t("Гудамж, дүүрэг эсвэл мэдээллийн дугаараар хайх", "Search by street, district or report number")}
        </label>
        <div className="relative">
          <Search aria-hidden className="pointer-events-none absolute left-3.5 top-1/2 size-5 -translate-y-1/2 text-ink-subtle" />
          <input
            id="home-search"
            type="search"
            enterKeyHint="search"
            autoComplete="off"
            value={q}
            onChange={(e) => {
              setQ(e.target.value);
              setTrackError("");
            }}
            placeholder={t("Гудамж, дүүрэг эсвэл дугаар", "Street, district or report number")}
            aria-invalid={!!trackError || undefined}
            aria-describedby={trackError ? "search-err" : undefined}
            className="h-[52px] w-full rounded-md border border-line-strong bg-surface pl-11 pr-11 text-body placeholder:text-ink-subtle [&::-webkit-search-cancel-button]:hidden"
          />
          {q && (
            // IconButton is `position: relative` itself, so it can't be absolutely placed directly.
            <span className="absolute right-1 top-1/2 -translate-y-1/2">
              <IconButton
                icon={X}
                label={t("Цэвэрлэх", "Clear")}
                onClick={() => {
                  setQ("");
                  setTrackError("");
                }}
              />
            </span>
          )}
        </div>
        {trackError && (
          <p id="search-err" role="alert" className="mt-1.5 text-small font-[550] text-danger">
            {trackError}
          </p>
        )}
      </form>

      <section className={cn("mt-3 md:col-span-2", !wide && "flex min-h-0 flex-1 flex-col")} aria-label={t("Улаанбаатар дахь мэдээллүүд", "Reports in Ulaanbaatar")}>
        <div role="group" aria-label={t("Төлвөөр шүүх", "Filter by status")} className="grid grid-cols-3 gap-1 rounded-md bg-surface-sunken p-1">
          {tabs.map((x) => (
            <button
              key={x.id}
              type="button"
              aria-pressed={tab === x.id}
              onClick={() => setParam({ tab: x.id === "open" ? null : x.id })}
              className={cn(
                "flex min-h-12 items-center justify-center gap-1.5 rounded-sm text-label font-[600] transition-colors duration-[140ms]",
                tab === x.id ? "bg-surface text-ink shadow-xs" : "text-ink-muted hover:text-ink",
              )}
            >
              {x.label}
              <span className="font-[500] text-ink-subtle tnum">{counts[x.id]}</span>
            </button>
          ))}
        </div>

        <div role="group" aria-label={t("Ангилалаар шүүх", "Filter by category")} className={cn("mt-2.5 flex gap-2 overflow-x-auto pb-1.5 md:flex-wrap md:overflow-visible", hideScrollbar)}>
          {[{ id: "all", label: t("Бүх ангилал", "All types"), Icon: ICONS.ellipsis }, ...catalog.list.map((c) => ({ id: c.id, label: pick(c.name), Icon: ICONS[c.icon] ?? ICONS.ellipsis }))].map(
            ({ id, label, Icon }) => {
              const on = category === id;
              return (
                <button
                  key={id}
                  type="button"
                  aria-pressed={on}
                  onClick={() => setParam({ cat: id === "all" ? null : id })}
                  className={cn(
                    "inline-flex h-11 shrink-0 items-center gap-2 rounded-full border px-3.5 text-body font-[500] whitespace-nowrap transition-colors duration-[140ms]",
                    on ? "border-transparent bg-brand-soft font-[600] text-brand" : "border-line bg-surface text-ink-muted hover:text-ink",
                  )}
                >
                  <Icon aria-hidden className="size-[18px]" strokeWidth={1.75} />
                  {label}
                </button>
              );
            },
          )}
        </div>

        {wide ? (
          <div className="mt-2 grid h-[640px] grid-cols-[1fr_380px] overflow-hidden rounded-lg border border-line bg-surface shadow-xs">
            <div className="relative h-full">{map}</div>
            <div className="flex h-full min-h-0 flex-col border-l border-line">
              <p className="px-4 py-3 text-small text-ink-subtle" aria-live="polite">
                {countLine}
              </p>
              <div className="min-h-0 flex-1 overflow-y-auto border-t border-line">{listBody}</div>
            </div>
          </div>
        ) : (
          // Phone: the map takes whatever the screen has left; the list, the fixed rail and the credit live in a sheet over it.
          <div
            className="relative mb-3 mt-2 min-h-0 flex-1 overflow-hidden rounded-lg border border-line bg-surface shadow-xs"
            style={{ "--sheet": `${SHEET_PEEK}px` } as React.CSSProperties}
          >
            {map}
            <BottomSheet
              snap={sheetSnap}
              onSnapChange={setSnap}
              peek={SHEET_PEEK}
              resetScrollKey={`${tab}|${category}|${deferredQ}`}
              label={t("Мэдээллийн жагсаалт", "Report list")}
              expandLabel={sheetSnap === 2 ? t("Жагсаалтыг хураах", "Collapse the list") : t("Жагсаалтыг дэлгэх", "Expand the list")}
              header={<span aria-live="polite">{countLine}</span>}
            >
              {listBody}
              {fixedRail("px-4 pb-2 pt-6")}
              {mapCredit("px-4 pb-4 pt-2")}
            </BottomSheet>
          </div>
        )}
        {wide && mapCredit("mt-2")}
      </section>

      {wide && fixedRail("mb-10 mt-8 md:col-span-2")}
    </>
  );
}

/** Where the search field sits: under the numbers on a phone, beside them on a wider screen. */
const SEARCH_CELL = "mt-3.5 md:col-start-2 md:row-span-3 md:row-start-1 md:mt-0 md:self-end";

/**
 * The page's frame and its heading, drawn once and never replaced. The heading is plain text, so
 * it is in the HTML the server sends and is the first large thing on screen: the page's Largest
 * Contentful Paint. Everything that needs the reports or the URL (HomeExplorer, or HomeLoading
 * until then) fills the same grid below it. Keeping the heading out of the Suspense boundary
 * matters: a heading redrawn later, in the web font, would count as a new, later LCP.
 *
 * Keep the heading short enough for one line on a 360 px phone, and larger on screen than the
 * lines under it: if it wraps, the map loses height; if a later line is larger, that line becomes
 * the LCP and is drawn only once the reports arrive.
 *
 * On a phone the page is exactly one screen (between the header and the tab bar): a finger on the
 * map pans the map, so nothing the visitor needs may sit below it.
 */
export function HomeShell({ children }: { children: React.ReactNode }) {
  const { t } = useT();
  return (
    <div className="mx-auto max-w-[1120px] px-4 pt-5 max-md:flex max-md:h-[max(520px,calc(100dvh-124px-env(safe-area-inset-bottom)))] max-md:flex-col md:grid md:grid-cols-[1.2fr_1fr] md:gap-x-10 md:px-6 md:pt-9">
      <h1 id="home-title" className="text-[28px] font-[700] leading-[34px] tracking-tight md:col-start-1 md:row-start-1 md:text-display">
        {t("Хотоо хамтдаа засъя", "Let's fix our city")}
      </h1>
      {children}
    </div>
  );
}

/** The numbers under the heading: open and fixed, then the last 30 days. Placeholders keep their height. */
function HomeSummary({ counts, details }: { counts?: React.ReactNode; details?: React.ReactNode }) {
  return (
    <>
      <p className="mt-1 text-label font-[600] text-ink-muted md:col-start-1">{counts ?? <LineSkeleton className="h-4 w-44" />}</p>
      <p className="mt-0.5 flex min-h-5 flex-wrap items-center gap-x-2 gap-y-1 text-small text-ink-subtle md:col-start-1">
        {details ?? <LineSkeleton className="h-4 w-40" />}
      </p>
    </>
  );
}

/** A placeholder that may sit inside a <p> (Skeleton is a <div>, which a <p> can't hold). */
function LineSkeleton({ className }: { className: string }) {
  return <span aria-hidden className={cn("inline-block rounded-xs align-middle fx-skeleton", className)} />;
}

/** Inside HomeShell before the reports have arrived: also the page's Suspense fallback. */
export function HomeLoading() {
  return (
    <>
      <HomeSummary />
      <Skeleton className={cn(SEARCH_CELL, "h-[52px]")} />
      <div className="mb-3 mt-3 flex min-h-0 flex-1 flex-col gap-2.5 md:col-span-2" aria-busy="true">
        <Skeleton className="h-14 shrink-0" />
        <Skeleton className="h-11 shrink-0" />
        <Skeleton className="min-h-[200px] flex-1 md:h-[640px] md:flex-none" />
      </div>
    </>
  );
}

/** Before and after side by side, the title and how long the fix took. */
function FixedCard({ report, fixedAt, catalog }: { report: Report; fixedAt: number; catalog: Catalog }) {
  const { lang, t } = useT();
  const after = (report.timeline.filter((e): e is StatusTimelineEvent => e.type === "status" && e.to === "resolved" && !!e.photoId).pop())?.photoId;
  const before = report.photoIds[0];
  const days = Math.max(1, Math.round((fixedAt - report.createdAt) / 864e5));
  const tile = "aspect-[4/3] w-full";
  return (
    <Link href={`/reports/${report.id}`} className="block overflow-hidden rounded-lg border border-line bg-surface shadow-xs">
      <div className="grid grid-cols-2 gap-0.5">
        {before ? <Photo id={before} alt={t("Өмнө", "Before")} category={report.category} className={tile} /> : <div className={cn(tile, "bg-surface-sunken")} />}
        {after ? <Photo id={after} alt={t("Дараа", "After")} category={report.category} className={tile} /> : <div className={cn(tile, "bg-surface-sunken")} />}
      </div>
      <div className="px-3.5 pb-3.5 pt-3">
        <p className="line-clamp-2 text-label font-[600] leading-snug">{reportTitle(report, lang, catalog)}</p>
        <p className="mt-0.5 text-small font-[500] text-[var(--status-resolved-text)]">
          {t(`${days} хоногт засагдсан`, `Fixed in ${days} ${days === 1 ? "day" : "days"}`)}
        </p>
      </div>
    </Link>
  );
}
