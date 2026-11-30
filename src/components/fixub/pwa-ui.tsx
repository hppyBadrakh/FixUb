"use client";

// What the installed app shows about itself: a new version waiting, being offline, and
// installing (see src/lib/pwa.tsx for where these come from).
import { usePathname } from "next/navigation";
import { useState } from "react";
import { CloudOff, Download, RefreshCw, Share, SquarePlus, X } from "lucide-react";
import { Button, IconButton } from "@/components/ui/button";
import { Sheet } from "@/components/ui/overlay";
import { cn } from "@/lib/cn";
import { formatDateTime } from "@/lib/format";
import { useT } from "@/lib/i18n";
import { usePwa } from "@/lib/pwa";

/** Pages that show the bottom tab bar on a phone (see MobileTabBar in shell.tsx). */
const hasTabBar = (pathname: string) => !pathname.startsWith("/admin") && !pathname.startsWith("/staff") && pathname !== "/reports/new";

/** The two notices, stacked at the bottom of the screen, above the tab bar. */
export function PwaStatus() {
  const { updateReady, applyUpdate, offline, savedAt } = usePwa();
  const { lang, t } = useT();
  const pathname = usePathname();
  // Closing the offline notice hides it until something changes (back online, or older data).
  const [closed, setClosed] = useState<string | null>(null);
  const offlineKey = `${offline}:${savedAt ?? ""}`;
  const showOffline = (offline || savedAt !== null) && closed !== offlineKey;
  if (!updateReady && !showOffline) return null;

  return (
    <div
      className={cn(
        "pointer-events-none fixed inset-x-3 z-40 flex flex-col gap-2 md:left-6 md:right-auto md:w-96",
        hasTabBar(pathname) ? "bottom-[calc(80px+env(safe-area-inset-bottom))] md:bottom-6" : "bottom-[calc(12px+env(safe-area-inset-bottom))] md:bottom-6",
      )}
    >
      {showOffline && (
        <div role="status" className="pointer-events-auto flex items-start gap-3 rounded-md border border-line bg-surface-overlay py-3 pl-4 pr-1.5 shadow-md">
          <CloudOff aria-hidden className="mt-0.5 size-5 shrink-0 text-warning" strokeWidth={1.75} />
          <p className="flex-1 text-small">
            <b className="font-[650]">{offline ? t("Интернэт холболтгүй байна", "You're offline") : t("Хадгалсан мэдээлэл", "Saved data")}</b>
            <span className="block text-ink-muted">
              {savedAt
                ? t(`Энэ утсанд ${formatDateTime(savedAt, lang)}-д хадгалсныг харуулж байна; хуучирсан байж болно.`, `Showing what this phone saved at ${formatDateTime(savedAt, lang)}; it may be out of date.`)
                : t("Өмнө нь нээсэн хуудсууд харагдана. Мэдээлэл илгээвэл энэ утсанд хадгалж, холбогдоход илгээнэ.", "Pages you opened before still work. A report you send is kept on this phone and sent once you're back online.")}
            </span>
          </p>
          <IconButton icon={X} size="sm" label={t("Хаах", "Close")} onClick={() => setClosed(offlineKey)} />
        </div>
      )}
      {updateReady && (
        <div role="status" className="pointer-events-auto flex items-center gap-3 rounded-md border border-line bg-surface-overlay px-4 py-3 shadow-md">
          <RefreshCw aria-hidden className="size-5 shrink-0 text-brand" strokeWidth={1.75} />
          <p className="flex-1 text-small font-[600]">{t("FixUB-ийн шинэ хувилбар бэлэн боллоо.", "A new version of FixUB is ready.")}</p>
          <Button size="sm" variant="primary" onClick={applyUpdate}>
            {t("Шинэчлэх", "Reload")}
          </Button>
        </div>
      )}
    </div>
  );
}

/**
 * "Install app" for the menus: Chrome's own prompt where the browser offers one, and step-by-step
 * instructions on an iPhone or iPad. Nothing when FixUB is already installed or can't be.
 */
export function InstallAppRow() {
  const { install, promptInstall } = usePwa();
  const { t } = useT();
  const [iosHelp, setIosHelp] = useState(false);
  if (!install) return null;

  return (
    <>
      <button
        type="button"
        onClick={() => (install === "chrome" ? void promptInstall() : setIosHelp(true))}
        className="flex h-12 w-full items-center gap-3 rounded-sm px-3 text-left text-label font-[550] text-ink hover:bg-surface-sunken"
      >
        <Download aria-hidden className="size-5 text-ink-muted" strokeWidth={1.75} />
        <span className="flex-1">{t("Апп болгон суулгах", "Install the app")}</span>
      </button>
      <Sheet open={iosHelp} title={t("Нүүр дэлгэцэд нэмэх", "Add to Home Screen")} onClose={() => setIosHelp(false)}>
        <p className="text-body text-ink-muted">
          {t("FixUB-г апп шиг нээхийн тулд Safari-д:", "To open FixUB like an app, in Safari:")}
        </p>
        <ol className="mt-4 space-y-4">
          <li className="flex items-center gap-3">
            <span className="grid size-9 shrink-0 place-items-center rounded-sm bg-surface-sunken">
              <Share aria-hidden className="size-5 text-brand" strokeWidth={1.75} />
            </span>
            <span className="text-body">{t("Доод хэсгийн “Хуваалцах” товчийг дарна.", "Tap the Share button at the bottom.")}</span>
          </li>
          <li className="flex items-center gap-3">
            <span className="grid size-9 shrink-0 place-items-center rounded-sm bg-surface-sunken">
              <SquarePlus aria-hidden className="size-5 text-brand" strokeWidth={1.75} />
            </span>
            <span className="text-body">{t("“Нүүр дэлгэцэд нэмэх”-г сонгоод “Нэмэх” дарна.", "Choose “Add to Home Screen”, then “Add”.")}</span>
          </li>
        </ol>
        <p className="mt-5 text-small text-ink-subtle">
          {t("Дараа нь FixUB нүүр дэлгэцнээс бүтэн дэлгэцээр нээгдэнэ.", "FixUB then opens full screen from your Home Screen.")}
        </p>
      </Sheet>
    </>
  );
}
