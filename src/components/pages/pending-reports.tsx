"use client";

import { useState } from "react";
import { CloudOff } from "lucide-react";
import { Button, ButtonLink } from "@/components/ui/button";
import { DraftPhoto } from "@/components/fixub/draft-photo";
import { cn } from "@/lib/cn";
import { timeAgo } from "@/lib/format";
import { useT } from "@/lib/i18n";
import type { QueuedReport } from "@/lib/outbox/engine";
import { useOutbox } from "@/lib/outbox/provider";
import { useNow, useStore } from "@/lib/store";

/** Why a report that can't be sent will never be sent as it is. */
export function failureText(error: QueuedReport["error"], t: (mn: string, en: string) => string): string {
  switch (error) {
    case "gave_up":
      return t("Олон удаа оролдсон ч илгээж чадсангүй.", "Couldn't send it after many tries.");
    case "out_of_area":
      return t("Байршил Улаанбаатараас гадна байна.", "The location is outside Ulaanbaatar.");
    case "description_length":
      return t("Тайлбарын урт тохирохгүй байна.", "The description length isn't accepted.");
    case "photo_missing":
      return t("Зураг утаснаас олдсонгүй.", "A photo is no longer on this phone.");
    default:
      return t("Сервер хүлээж авсангүй. Устгаад дахин мэдээлнэ үү.", "The server didn't accept it. Delete it and report again.");
  }
}

/** Reports saved on this phone that haven't been sent yet. Shows nothing when there are none. */
export function PendingReports() {
  const { entries, sending, sendNow, remove } = useOutbox();
  const { t, lang } = useT();
  const { catalog } = useStore();
  const now = useNow();
  const [confirming, setConfirming] = useState<string | null>(null);
  if (!entries.length) return null;

  return (
    <section className="mt-8" aria-labelledby="pending-title">
      <h2 id="pending-title" className="flex items-center gap-2 text-title-3 font-[600]">
        <CloudOff aria-hidden className="size-5 text-ink-subtle" strokeWidth={1.75} />
        {t("Илгээгдэхийг хүлээж байна", "Waiting to send")}
        <span className="text-ink-subtle tnum">{entries.length}</span>
      </h2>
      <p className="mt-1 text-small text-ink-muted">
        {t(
          "Эдгээр нь зөвхөн таны утсанд хадгалагдсан. Интернэт холбогдоход FixUB нээлттэй байвал автоматаар илгээнэ.",
          "These are saved only on this phone. They send by themselves once you have a connection, as long as FixUB is open.",
        )}
      </p>
      <ul className="mt-3 space-y-2">
        {entries.map((e) => {
          const busy = sending.has(e.id);
          const failedForGood = e.status === "failed" && e.error !== "gave_up";
          const title = [catalog.subLabel(e.payload.category, e.payload.subcategory, lang), e.payload.addressHint].filter(Boolean).join(" · ");
          return (
            <li key={e.id} className="flex gap-3 rounded-md border border-line bg-surface p-3">
              {e.photos[0] && <DraftPhoto id={e.photos[0].ref} alt="" className="size-14 shrink-0 rounded-sm" />}
              <div className="min-w-0 flex-1">
                <p className="line-clamp-2 text-label font-[600]">{title}</p>
                <p className="text-caption text-ink-subtle">
                  {t("Хадгалсан", "Saved")} {timeAgo(e.createdAt, now, lang)}
                </p>
                <p className={cn("mt-1 text-small", e.status === "failed" ? "font-[550] text-danger" : "text-ink-muted")} aria-live="polite">
                  {busy
                    ? t("Илгээж байна…", "Sending…")
                    : e.status === "needs_signin"
                      ? t("Нэвтэрмэгц илгээнэ.", "Will send once you sign in.")
                      : e.status === "failed"
                        ? failureText(e.error, t)
                        : t("Интернэт холбогдоход илгээнэ.", "Will send when you're online.")}
                </p>
                <div className="mt-2 flex flex-wrap gap-2">
                  {e.status === "needs_signin" ? (
                    <ButtonLink href="/login?next=/my-reports" size="sm" variant="primary">
                      {t("Нэвтрэх", "Sign in")}
                    </ButtonLink>
                  ) : (
                    !failedForGood && (
                      <Button size="sm" disabled={busy} onClick={() => void sendNow(e.id)}>
                        {t("Одоо илгээх", "Send now")}
                      </Button>
                    )
                  )}
                  {confirming === e.id ? (
                    <>
                      <Button
                        size="sm"
                        variant="danger"
                        onClick={() => {
                          setConfirming(null);
                          void remove(e.id);
                        }}
                      >
                        {t("Тийм, устгах", "Yes, delete")}
                      </Button>
                      <Button size="sm" variant="quiet" onClick={() => setConfirming(null)}>
                        {t("Болих", "Cancel")}
                      </Button>
                    </>
                  ) : (
                    <Button size="sm" variant="quiet" disabled={busy} onClick={() => setConfirming(e.id)}>
                      {t("Устгах", "Delete")}
                    </Button>
                  )}
                </div>
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
