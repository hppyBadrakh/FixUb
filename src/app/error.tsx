"use client";

// Shown when a page throws while it is drawn, instead of Next.js's bare "Application error".
// The error is reported to the Worker's logs (src/lib/client-errors.ts); a server error carries
// only its `digest`, which matches the server's own log line.
import { useEffect } from "react";
import { RotateCw, TriangleAlert } from "lucide-react";
import { Button, ButtonLink } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/feedback";
import { reportClientError } from "@/lib/client-errors";
import { useT } from "@/lib/i18n";

export default function PageError({ error, retry }: { error: unknown; retry: () => void }) {
  const { t } = useT();
  useEffect(() => reportClientError("boundary", error), [error]);
  return (
    <main id="main">
      <EmptyState
        headingLevel={1}
        className="py-24"
        icon={TriangleAlert}
        title={t("Алдаа гарлаа", "Something went wrong")}
        action={
          <div className="flex flex-wrap justify-center gap-3">
            <Button variant="primary" icon={RotateCw} onClick={() => retry()}>
              {t("Дахин оролдох", "Try again")}
            </Button>
            <ButtonLink href="/">{t("Газрын зураг руу буцах", "Back to the map")}</ButtonLink>
          </div>
        }
      >
        {t(
          "Энэ хуудсыг харуулж чадсангүй. Бид алдааг бүртгэсэн. Дахин оролдоно уу.",
          "This page couldn't be shown. The error has been logged. Please try again.",
        )}
      </EmptyState>
    </main>
  );
}
