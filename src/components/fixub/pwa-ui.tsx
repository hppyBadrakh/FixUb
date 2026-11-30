"use client";

// What the installed app shows about itself: a new version waiting, being offline, installing,
// and push notifications (see src/lib/pwa.tsx and src/lib/push.tsx for where these come from).
import { usePathname } from "next/navigation";
import { useId, useState } from "react";
import { Bell, BellRing, CloudOff, Download, RefreshCw, Share, SquarePlus, X } from "lucide-react";
import { Button, IconButton } from "@/components/ui/button";
import { Sheet } from "@/components/ui/overlay";
import { cn } from "@/lib/cn";
import { formatDateTime } from "@/lib/format";
import { useT } from "@/lib/i18n";
import { usePush } from "@/lib/push";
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

/** The menu switch: notifications on this device as push messages. Nothing where push can't work. */
export function PushSettingRow() {
  const push = usePush();
  const { t } = useT();
  const labelId = useId();
  if (push.state === "unavailable") return null;
  const on = push.state === "on";
  const label = t("Энэ төхөөрөмжид мэдэгдэл авах", "Notifications on this device");

  return (
    <div className="flex min-h-12 items-center gap-3 px-3 py-2">
      <Bell aria-hidden className="size-5 shrink-0 text-ink-muted" strokeWidth={1.75} />
      <span className="flex-1">
        <span id={labelId} className="block text-label font-[550] text-ink">
          {label}
        </span>
        {push.state === "denied" && (
          <span className="block text-small text-ink-muted">
            {t("Хөтөч дээр хаасан байна. Сайтын тохиргооноос мэдэгдлийг зөвшөөрнө үү.", "Blocked in the browser. Allow notifications in the site settings.")}
          </span>
        )}
        {push.state === "install-first" && (
          <span className="block text-small text-ink-muted">
            {t("iPhone дээр эхлээд FixUB-г нүүр дэлгэцэд нэмнэ үү.", "On an iPhone, add FixUB to the Home Screen first.")}
          </span>
        )}
      </span>
      {(push.state === "on" || push.state === "off") && (
        <button
          type="button"
          role="switch"
          aria-checked={on}
          aria-labelledby={labelId}
          disabled={push.busy}
          onClick={() => void (on ? push.disable() : push.enable())}
          className={cn(
            "relative h-7 w-12 shrink-0 rounded-full transition-colors disabled:opacity-60",
            on ? "bg-brand" : "bg-line-strong",
          )}
        >
          <span aria-hidden className={cn("absolute top-1 size-5 rounded-full bg-white shadow-sm transition-[left]", on ? "left-6" : "left-1")} />
        </button>
      )}
    </div>
  );
}

/** At the top of the bell: an offer to get these notifications on the phone too. */
export function PushPrompt() {
  const push = usePush();
  const { t } = useT();
  if (push.state !== "off" && push.state !== "install-first") return null;

  return (
    <div className="mb-3 flex items-center gap-3 rounded-md bg-surface-sunken p-3">
      <BellRing aria-hidden className="size-5 shrink-0 text-brand" strokeWidth={1.75} />
      <p className="flex-1 text-small text-ink">
        {push.state === "off"
          ? t("Мэдээллийн тань явц өөрчлөгдөхөд утсандаа мэдэгдэл аваарай.", "Get a notification on your phone when your report moves on.")
          : t("iPhone дээр мэдэгдэл авахын тулд FixUB-г нүүр дэлгэцэд нэмнэ үү (цэс → Апп болгон суулгах).", "To get notifications on an iPhone, add FixUB to the Home Screen (menu → Install the app).")}
      </p>
      {push.state === "off" && (
        <Button size="sm" variant="primary" disabled={push.busy} onClick={() => void push.enable()}>
          {t("Асаах", "Turn on")}
        </Button>
      )}
    </div>
  );
}
