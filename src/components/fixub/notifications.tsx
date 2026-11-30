"use client";

// The bell: what happened to the reports this person cares about. Opening it marks everything
// as read. Texts come from src/lib/notification-text.ts (shared with push messages) and never
// name a person.
import Link from "next/link";
import { useState } from "react";
import { Bell } from "lucide-react";
import { PushPrompt } from "@/components/fixub/pwa-ui";
import { IconButton } from "@/components/ui/button";
import { Sheet } from "@/components/ui/overlay";
import { useApi } from "@/lib/api/hooks";
import type { AppNotification, NotificationsResponse } from "@/lib/api/types";
import { cn } from "@/lib/cn";
import { formatDateTime } from "@/lib/format";
import { useT } from "@/lib/i18n";
import { notificationHref, notificationText } from "@/lib/notification-text";
import { useStore } from "@/lib/store";
import { markNotificationsRead } from "@/server/actions/account";

export function NotificationBell({ className }: { className?: string }) {
  const { user, state } = useStore();
  const { lang, t } = useT();
  const [open, setOpen] = useState(false);
  // Once a minute is enough for a bell; it is also re-read whenever the tab gets focus.
  const { data, mutate } = useApi<NotificationsResponse>(user ? "/api/v1/notifications" : null, { refreshInterval: 60_000 });
  if (!user) return null;

  const unread = data?.unread ?? 0;
  const label = unread ? t(`Мэдэгдэл: ${unread} шинэ`, `Notifications: ${unread} new`) : t("Мэдэгдэл", "Notifications");

  const hrefFor = (n: AppNotification) => notificationHref(n, user.role);
  const textOf = (n: AppNotification) => notificationText(n, lang, (slug) => state.organizations.find((o) => o.id === slug)?.name);

  const show = () => {
    setOpen(true);
    if (unread) void markNotificationsRead({}).then(() => mutate());
  };

  return (
    <>
      <span className={cn("relative inline-flex", className)}>
        <IconButton icon={Bell} label={label} onClick={show} />
        {unread > 0 && (
          <span aria-hidden className="pointer-events-none absolute right-0.5 top-0.5 grid min-w-4 place-items-center rounded-full bg-danger px-1 text-[11px] font-[700] leading-4 text-white">
            {unread > 9 ? "9+" : unread}
          </span>
        )}
      </span>
      <Sheet open={open} title={t("Мэдэгдэл", "Notifications")} onClose={() => setOpen(false)}>
        <PushPrompt />
        {!data || data.notifications.length === 0 ? (
          <p className="py-8 text-center text-small text-ink-muted">{t("Одоогоор мэдэгдэл алга.", "Nothing yet.")}</p>
        ) : (
          <ul className="divide-y divide-line">
            {data.notifications.map((n) => {
              const href = hrefFor(n);
              const body = (
                <>
                  <span className={cn("block text-label", n.read ? "font-[500] text-ink-muted" : "font-[650] text-ink")}>{textOf(n)}</span>
                  <span className="block text-caption text-ink-subtle">{formatDateTime(n.createdAt, lang)}</span>
                </>
              );
              return (
                <li key={n.id}>
                  {href ? (
                    <Link href={href} onClick={() => setOpen(false)} className="block rounded-sm px-1 py-3 hover:bg-surface-sunken">
                      {body}
                    </Link>
                  ) : (
                    <span className="block px-1 py-3">{body}</span>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </Sheet>
    </>
  );
}
