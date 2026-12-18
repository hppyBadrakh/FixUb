"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import {
  BarChart3,
  ClipboardList,
  Building2,
  Flag,
  Globe,
  LayoutDashboard,
  LogIn,
  LogOut,
  Map as MapIcon,
  Menu,
  Moon,
  Plus,
  Sun,
  User as UserIcon,
  Inbox,
  Tags,
  Users,
  type LucideIcon,
} from "lucide-react";
import { Button, ButtonLink, IconButton } from "@/components/ui/button";
import { Sheet } from "@/components/ui/overlay";
import { NotificationBell } from "@/components/fixub/notifications";
import { InstallAppRow, PushSettingRow } from "@/components/fixub/pwa-ui";
import { Wordmark } from "@/components/fixub/status";
import { cn } from "@/lib/cn";
import { useT } from "@/lib/i18n";
import { ROLE_LABEL } from "@/lib/meta";
import { useOutbox } from "@/lib/outbox/provider";
import { useDashboard } from "@/lib/api/dashboard";
import { useStore } from "@/lib/store";
import { OPEN_STATUSES } from "@/lib/meta";
import type { Role } from "@/lib/types";

export function LangToggle({ className }: { className?: string }) {
  const { lang, setLang } = useT();
  return (
    <div role="group" aria-label="Хэл / Language" className={cn("inline-flex rounded-sm border border-line p-0.5", className)}>
      {(["mn", "en"] as const).map((l) => (
        <button
          key={l}
          type="button"
          aria-pressed={lang === l}
          lang={l}
          onClick={() => setLang(l)}
          className={cn(
            "h-8 min-w-9 rounded-[6px] px-2 text-caption font-[650] [@media(pointer:coarse)]:h-10",
            lang === l ? "bg-brand text-on-brand" : "text-ink-muted hover:text-ink",
          )}
        >
          {l === "mn" ? "МН" : "EN"}
        </button>
      ))}
    </div>
  );
}

export function ThemeToggle() {
  const { t } = useT();
  const [dark, setDark] = useState(false);
  useEffect(() => {
    const el = document.documentElement;
    const explicit = el.dataset.theme;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- read the theme resolved before hydration
    setDark(explicit ? explicit === "dark" : window.matchMedia("(prefers-color-scheme: dark)").matches);
  }, []);
  const toggle = () => {
    const next = !dark;
    setDark(next);
    document.documentElement.dataset.theme = next ? "dark" : "light";
    try {
      localStorage.setItem("fixub-theme", next ? "dark" : "light");
    } catch {}
  };
  return <IconButton icon={dark ? Sun : Moon} label={dark ? t("Цайвар горим", "Light mode") : t("Бараан горим", "Dark mode")} onClick={toggle} />;
}

function consoleHref(role: Role | undefined) {
  if (role === "admin") return "/admin";
  if (role === "org_staff" || role === "org_manager") return "/staff";
  return null;
}

const publicNav = [
  { href: "/", mn: "Газрын зураг", en: "Map", icon: MapIcon },
  { href: "/statistics", mn: "Статистик", en: "Statistics", icon: BarChart3 },
  { href: "/my-reports", mn: "Миний мэдээлэл", en: "My reports", icon: ClipboardList },
];

const isActive = (pathname: string, href: string, exact?: boolean) =>
  href === "/" || exact ? pathname === href : pathname === href || pathname.startsWith(`${href}/`);

/** A round badge with the first letter of the person's last name, as in the sample-user list. */
function Avatar({ name }: { name: string }) {
  return (
    <span aria-hidden className="grid size-10 shrink-0 place-items-center rounded-full bg-brand-soft text-label font-[700] text-brand">
      {name.trim().split(/\s+/).pop()?.[0]?.toUpperCase() ?? "?"}
    </span>
  );
}

/** One row of a phone menu: icon, label, optional count; marked when it is the current page. */
function MenuLink({
  href,
  icon: Icon,
  label,
  active,
  count,
  onNavigate,
}: {
  href: string;
  icon: LucideIcon;
  label: string;
  active: boolean;
  count?: number;
  onNavigate: () => void;
}) {
  return (
    <Link
      href={href}
      onClick={onNavigate}
      aria-current={active ? "page" : undefined}
      className={cn(
        "flex h-12 items-center gap-3 rounded-sm px-3 text-label font-[550]",
        active ? "bg-brand-soft text-brand" : "text-ink hover:bg-surface-sunken",
      )}
    >
      <Icon aria-hidden className={cn("size-5", active ? "text-brand" : "text-ink-muted")} strokeWidth={1.75} />
      <span className="flex-1">{label}</span>
      {!!count && <span className="rounded-full bg-surface-sunken px-2 py-0.5 text-caption font-[650] tnum text-ink-muted">{count}</span>}
    </Link>
  );
}

/** Language and theme, each with a visible label (in the menus the icon alone says too little). */
function MenuSettings() {
  const { t } = useT();
  return (
    <div className="space-y-1">
      <div className="flex h-12 items-center justify-between gap-3 px-3">
        <span className="text-label font-[550] text-ink-muted">{t("Хэл", "Language")}</span>
        <LangToggle />
      </div>
      <div className="flex h-12 items-center justify-between gap-3 px-3">
        <span className="text-label font-[550] text-ink-muted">{t("Өнгө", "Appearance")}</span>
        <ThemeToggle />
      </div>
      <PushSettingRow />
      <InstallAppRow />
    </div>
  );
}

/** Privacy and terms, at the foot of the menus. */
function MenuLegal({ onNavigate }: { onNavigate: () => void }) {
  const { t } = useT();
  return (
    <p className="px-3 text-small text-ink-subtle">
      <Link href="/privacy" onClick={onNavigate} className="underline-offset-2 hover:text-ink hover:underline">
        {t("Нууцлал", "Privacy")}
      </Link>
      <span aria-hidden className="mx-2">
        ·
      </span>
      <Link href="/terms" onClick={onNavigate} className="underline-offset-2 hover:text-ink hover:underline">
        {t("Үйлчилгээний нөхцөл", "Terms of use")}
      </Link>
    </p>
  );
}

export function AppHeader() {
  const pathname = usePathname();
  const { t, pick } = useT();
  const { user, server, signOut } = useStore();
  const { entries: waiting } = useOutbox();
  const [menu, setMenu] = useState(false);
  const router = useRouter();
  if (pathname === "/reports/new") return null;
  const consoleLink = consoleHref(user?.role);
  const close = () => setMenu(false);
  const signInHref = pathname === "/" || pathname === "/login" ? "/login" : `/login?next=${encodeURIComponent(pathname)}`;
  return (
    <header className="sticky top-0 z-20 border-b border-line bg-surface/95 backdrop-blur supports-[backdrop-filter]:bg-surface/85">
      <div className="mx-auto flex h-14 max-w-[1200px] items-center gap-2 px-4 md:h-16 md:px-6">
        <Link href="/" className="mr-2 shrink-0 rounded-sm" aria-label="FixUB — home">
          <Wordmark />
        </Link>
        <nav aria-label={t("Үндсэн цэс", "Main")} className="hidden items-center gap-1 lg:flex">
          {publicNav.map((n) => {
            const active = isActive(pathname, n.href);
            return (
              <Link
                key={n.href}
                href={n.href}
                aria-current={active ? "page" : undefined}
                className={cn(
                  "rounded-sm px-3 py-2 text-label font-[550]",
                  active ? "bg-brand-soft text-brand" : "text-ink-muted hover:text-ink",
                )}
              >
                {t(n.mn, n.en)}
                {n.href === "/my-reports" && waiting.length > 0 && <WaitingCount n={waiting.length} />}
              </Link>
            );
          })}
          {consoleLink && (
            <Link href={consoleLink} className="rounded-sm px-3 py-2 text-label font-[550] text-ink-muted hover:text-ink">
              {t("Удирдлагын хэсэг", "Console")}
            </Link>
          )}
        </nav>
        <div className="ml-auto flex items-center gap-1.5">
          {/* On a phone the menu carries language and theme, which leaves room for the bell. */}
          <span className="hidden sm:inline-flex">
            <LangToggle />
          </span>
          <span className="hidden sm:inline-flex">
            <ThemeToggle />
          </span>
          {user ? (
            <Link
              href="/login"
              className="hidden items-center gap-1.5 rounded-sm px-2.5 py-2 text-label font-[550] text-ink hover:bg-surface-sunken lg:inline-flex"
              title={server.demoLogin ? t("Дүр солих", "Switch role") : t("Бүртгэл", "Account")}
            >
              <UserIcon aria-hidden className="size-5" strokeWidth={1.75} />
              <span className="max-w-[10rem] truncate">{user.name}</span>
              <span className="text-caption text-ink-subtle">· {pick(ROLE_LABEL[user.role])}</span>
            </Link>
          ) : (
            <span className="hidden lg:inline-flex">
              <ButtonLink href="/login" variant="quiet">
                {t("Нэвтрэх", "Sign in")}
              </ButtonLink>
            </span>
          )}
          <NotificationBell />
          {/* Below 768 px the tab bar carries Report; from there on the header does. */}
          <span className="hidden md:inline-flex">
            <ButtonLink href="/reports/new" variant="primary" icon={Plus}>
              {t("Мэдээлэх", "Report")}
            </ButtonLink>
          </span>
          <span className="inline-flex lg:hidden">
            <IconButton icon={Menu} label={t("Цэс", "Menu")} aria-expanded={menu} aria-haspopup="dialog" onClick={() => setMenu(true)} />
          </span>
        </div>
      </div>
      <Sheet
        open={menu}
        title={t("Цэс", "Menu")}
        onClose={close}
        footer={
          user ? (
            <div className="flex flex-wrap gap-2">
              {server.demoLogin && (
                <ButtonLink href="/login" className="flex-1" onClick={close}>
                  {t("Дүр солих", "Switch role")}
                </ButtonLink>
              )}
              <Button
                variant="quiet"
                icon={LogOut}
                className="flex-1"
                onClick={async () => {
                  close();
                  await signOut();
                  router.push("/");
                }}
              >
                {t("Гарах", "Sign out")}
              </Button>
            </div>
          ) : undefined
        }
      >
        {user ? (
          <div className="mb-3 flex items-center gap-3 rounded-md bg-surface-sunken px-3 py-3">
            <Avatar name={user.name} />
            <div className="min-w-0">
              <p className="truncate text-label font-[650]">{user.name}</p>
              <p className="truncate text-small text-ink-subtle">{pick(ROLE_LABEL[user.role])}</p>
            </div>
          </div>
        ) : (
          <div className="mb-3 rounded-md bg-surface-sunken p-3">
            <p className="text-small text-ink-muted">
              {t("Мэдээлэх, явцаа хянахын тулд нэвтэрнэ үү.", "Sign in to report problems and follow your reports.")}
            </p>
            <ButtonLink href={signInHref} variant="primary" icon={LogIn} fullWidth className="mt-3" onClick={close}>
              {t("Нэвтрэх", "Sign in")}
            </ButtonLink>
          </div>
        )}
        <nav className="flex flex-col gap-0.5" aria-label={t("Үндсэн цэс", "Main")}>
          {publicNav.map((n) => (
            <MenuLink key={n.href} href={n.href} icon={n.icon} label={t(n.mn, n.en)} active={isActive(pathname, n.href)} onNavigate={close} />
          ))}
          {consoleLink && (
            <MenuLink href={consoleLink} icon={LayoutDashboard} label={t("Удирдлагын хэсэг", "Console")} active={false} onNavigate={close} />
          )}
        </nav>
        <div className="mt-3 border-t border-line pt-3">
          <MenuSettings />
        </div>
        <div className="mt-3 border-t border-line pt-4">
          <MenuLegal onNavigate={close} />
        </div>
      </Sheet>
    </header>
  );
}

/** How many reports are saved on this phone and not sent yet. */
function WaitingCount({ n, className }: { n: number; className?: string }) {
  const { t } = useT();
  return (
    <span
      className={cn("ml-1.5 inline-grid min-w-5 place-items-center rounded-full bg-brand px-1.5 text-[11px] font-[700] leading-5 text-on-brand tnum", className)}
      title={t("Илгээгдэхийг хүлээж буй мэдээлэл", "Reports waiting to send")}
    >
      <span aria-hidden>{n}</span>
      <span className="sr-only">{t(`${n} мэдээлэл илгээгдэхийг хүлээж байна`, `${n} waiting to send`)}</span>
    </span>
  );
}

export function MobileTabBar() {
  const pathname = usePathname();
  const { t } = useT();
  const { entries: waiting } = useOutbox();
  if (pathname === "/reports/new") return null;
  const tabs: { href: string; mn: string; en: string; icon: LucideIcon; match: (p: string) => boolean; primary?: boolean }[] = [
    { href: "/", mn: "Зураг", en: "Map", icon: MapIcon, match: (p) => p === "/" },
    { href: "/reports/new", mn: "Мэдээлэх", en: "Report", icon: Plus, match: () => false, primary: true },
    { href: "/my-reports", mn: "Миний", en: "Mine", icon: UserIcon, match: (p) => p.startsWith("/my-reports") },
  ];
  return (
    <>
    <div aria-hidden className="h-[calc(68px+env(safe-area-inset-bottom))] md:hidden" />
    <nav
      aria-label={t("Доод цэс", "Tab bar")}
      className="fixed inset-x-0 bottom-0 z-20 border-t border-line bg-surface pb-[env(safe-area-inset-bottom)] md:hidden"
    >
      <ul className="grid h-[68px] grid-cols-[1fr_1.4fr_1fr] items-center">
        {tabs.map((tab) => {
          const active = tab.match(pathname);
          return (
            <li key={tab.href}>
              <Link
                href={tab.href}
                aria-current={active ? "page" : undefined}
                className={cn(
                  "flex items-center justify-center font-[550]",
                  tab.primary
                    ? "mx-1.5 h-[52px] gap-2 rounded-md bg-brand text-label text-on-brand"
                    : cn("h-[68px] flex-col gap-0.5 text-[12.5px]", active ? "text-brand" : "text-ink-subtle"),
                )}
              >
                <span className="relative">
                  <tab.icon aria-hidden className="size-5" strokeWidth={tab.primary ? 2 : 1.75} />
                  {tab.href === "/my-reports" && waiting.length > 0 && <WaitingCount n={waiting.length} className="absolute -right-4 -top-2 ml-0" />}
                </span>
                {t(tab.mn, tab.en)}
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
    </>
  );
}

/* ---------- Console (admin + staff) ---------- */

export function ConsoleShell({ area, children }: { area: "admin" | "staff"; children: React.ReactNode }) {
  const pathname = usePathname();
  const { t, pick } = useT();
  const { ready, user, server, state, signOut } = useStore();
  const router = useRouter();
  const [menu, setMenu] = useState(false);

  const allowed =
    !!user && (area === "admin" ? user.role === "admin" : user.role === "org_staff" || user.role === "org_manager");
  const org = state.organizations.find((o) => o.id === user?.organizationId);
  // Counted in SQL over every report; the loaded window stands in until the answer arrives.
  const dashboard = useDashboard(area, 7);

  const items: { href: string; mn: string; en: string; icon: LucideIcon; count?: number; exact?: boolean }[] =
    area === "admin"
      ? [
          { href: "/admin", mn: "Тойм", en: "Overview", icon: LayoutDashboard, exact: true },
          {
            href: "/admin/reports",
            mn: "Мэдээллүүд",
            en: "Reports",
            icon: Inbox,
            count: dashboard?.summary.unassigned ?? state.reports.filter((r) => !r.organizationId && OPEN_STATUSES.includes(r.status) && r.visibility === "visible").length,
          },
          { href: "/admin/organizations", mn: "Байгууллагууд", en: "Organizations", icon: Building2 },
          { href: "/admin/categories", mn: "Ангилал", en: "Categories", icon: Tags },
          { href: "/admin/users", mn: "Хэрэглэгчид", en: "Users", icon: Users },
          {
            href: "/admin/moderation",
            mn: "Хяналт",
            en: "Moderation",
            icon: Flag,
            count: dashboard?.flagged ?? state.reports.filter((r) => r.flags.some((f) => f.status === "open")).length,
          },
        ]
      : [
          {
            href: "/staff",
            mn: "Ажлын дараалал",
            en: "Work queue",
            icon: Inbox,
            exact: true,
            count: state.reports.filter((r) => r.organizationId === user?.organizationId && OPEN_STATUSES.includes(r.status) && r.visibility === "visible").length,
          },
        ];

  const nav = (
    <nav aria-label={t("Удирдлагын цэс", "Console")} className="flex flex-col gap-0.5">
      <p className="px-3 pb-1 pt-2 text-eyebrow font-[650] uppercase tracking-wide text-ink-subtle">{t("Ажил", "Work")}</p>
      {items.map((n) => {
        const active = n.exact ? pathname === n.href : pathname.startsWith(n.href);
        return (
          <Link
            key={n.href}
            href={n.href}
            onClick={() => setMenu(false)}
            aria-current={active ? "page" : undefined}
            className={cn(
              "flex h-10 items-center gap-3 rounded-sm px-3 text-label font-[550] [@media(pointer:coarse)]:h-11",
              active ? "bg-brand-soft text-brand" : "text-ink-muted hover:bg-surface-sunken hover:text-ink",
            )}
          >
            <n.icon aria-hidden className="size-5" strokeWidth={1.75} />
            <span className="flex-1">{t(n.mn, n.en)}</span>
            {!!n.count && <span className="text-caption font-[650] tnum">{n.count}</span>}
          </Link>
        );
      })}
      <p className="px-3 pb-1 pt-4 text-eyebrow font-[650] uppercase tracking-wide text-ink-subtle">{t("Олон нийт", "Public")}</p>
      <Link href="/" onClick={() => setMenu(false)} className="flex h-10 items-center gap-3 rounded-sm px-3 text-label font-[550] text-ink-muted hover:bg-surface-sunken hover:text-ink">
        <Globe aria-hidden className="size-5" strokeWidth={1.75} />
        {t("Олон нийтийн газрын зураг", "Public map")}
      </Link>
    </nav>
  );

  const signOutAndLeave = async () => {
    setMenu(false);
    await signOut();
    router.push("/");
  };

  /** Desktop sidebar footer: settings, who is signed in, and the account actions. */
  const footer = (
    <div className="space-y-3 border-t border-line pt-4">
      <div className="flex items-center justify-between">
        <LangToggle />
        <span className="inline-flex items-center gap-1">
          <NotificationBell />
          <ThemeToggle />
        </span>
      </div>
      {user && (
        <div>
          <p className="truncate text-label font-[600]">{user.name}</p>
          <p className="text-caption text-ink-subtle">{pick(ROLE_LABEL[user.role])}</p>
        </div>
      )}
      <div className="flex flex-wrap gap-1">
        {server.demoLogin && (
          <ButtonLink href="/login" size="sm" variant="quiet">
            {t("Дүр солих", "Switch role")}
          </ButtonLink>
        )}
        <Button size="sm" variant="quiet" icon={LogOut} onClick={signOutAndLeave}>
          {t("Гарах", "Sign out")}
        </Button>
      </div>
    </div>
  );

  /** Phone menu: who is signed in, the pages, then settings; the account actions are pinned below. */
  const close = () => setMenu(false);
  const phoneMenu = (
    <>
      {user && (
        <div className="mb-3 flex items-center gap-3 rounded-md bg-surface-sunken px-3 py-3">
          <Avatar name={user.name} />
          <div className="min-w-0">
            <p className="truncate text-label font-[650]">{user.name}</p>
            <p className="truncate text-small text-ink-subtle">
              {pick(ROLE_LABEL[user.role])}
              {area === "staff" && org ? ` · ${pick(org.name)}` : ""}
            </p>
          </div>
        </div>
      )}
      <nav aria-label={t("Удирдлагын цэс", "Console")} className="flex flex-col gap-0.5">
        {items.map((n) => (
          <MenuLink
            key={n.href}
            href={n.href}
            icon={n.icon}
            label={t(n.mn, n.en)}
            count={n.count}
            active={isActive(pathname, n.href, n.exact)}
            onNavigate={close}
          />
        ))}
        <div className="my-2 border-t border-line" />
        <MenuLink href="/" icon={Globe} label={t("Олон нийтийн газрын зураг", "Public map")} active={false} onNavigate={close} />
      </nav>
      <div className="mt-3 border-t border-line pt-3">
        <MenuSettings />
      </div>
      <div className="mt-3 border-t border-line pt-4">
        <MenuLegal onNavigate={close} />
      </div>
    </>
  );
  const phoneMenuFooter = (
    <div className="flex flex-wrap gap-2">
      {server.demoLogin && (
        <ButtonLink href="/login" className="flex-1" onClick={close}>
          {t("Дүр солих", "Switch role")}
        </ButtonLink>
      )}
      <Button variant="quiet" icon={LogOut} className="flex-1" onClick={signOutAndLeave}>
        {t("Гарах", "Sign out")}
      </Button>
    </div>
  );

  const header = (
    <div>
      <Link href={area === "admin" ? "/admin" : "/staff"} className="inline-block rounded-sm px-3">
        <Wordmark />
      </Link>
      <p className="mt-2 px-3 text-small text-ink-muted">
        {area === "admin" ? t("FixUB баг", "FixUB team") : org ? pick(org.name) : "—"}
      </p>
    </div>
  );

  return (
    <div className="min-h-dvh lg:grid lg:grid-cols-[248px_1fr]">
      <aside className="sticky top-0 hidden h-dvh flex-col gap-4 overflow-y-auto border-r border-line bg-surface p-3 lg:flex">
        {header}
        <div className="flex-1">{nav}</div>
        {footer}
      </aside>
      <div className="sticky top-0 z-20 flex h-14 items-center gap-2 border-b border-line bg-surface px-4 lg:hidden">
        <Link href={area === "admin" ? "/admin" : "/staff"}>
          <Wordmark />
        </Link>
        <span className="min-w-0 truncate text-small text-ink-muted">
          · {area === "admin" ? t("Админ", "Admin") : org ? pick(org.name) : ""}
        </span>
        <span className="ml-auto inline-flex shrink-0 items-center gap-1">
          <NotificationBell />
          <IconButton icon={Menu} label={t("Цэс", "Menu")} aria-expanded={menu} aria-haspopup="dialog" onClick={() => setMenu(true)} />
        </span>
      </div>
      <Sheet open={menu} title={t("Цэс", "Menu")} onClose={close} footer={user ? phoneMenuFooter : undefined}>
        {phoneMenu}
      </Sheet>
      <main id="main" className="min-w-0">
        {!ready ? null : allowed ? (
          children
        ) : (
          <div className="mx-auto max-w-lg px-4 py-16 text-center">
            <p className="text-title-2 font-[600]">
              {area === "admin" ? t("Админаар нэвтэрнэ үү", "Sign in as an admin") : t("Байгууллагын ажилтнаар нэвтэрнэ үү", "Sign in as organization staff")}
            </p>
            <p className="mt-2 text-body text-ink-muted">
              {t(
                "Энэ хэсэг зөвхөн эрх бүхий хэрэглэгчдэд зориулагдсан.",
                "This area is only for authorized users.",
              )}
            </p>
            <ButtonLink href={`/login?next=${encodeURIComponent(pathname)}`} variant="primary" icon={LogIn} className="mt-6">
              {t("Нэвтрэх", "Sign in")}
            </ButtonLink>
          </div>
        )}
      </main>
    </div>
  );
}
