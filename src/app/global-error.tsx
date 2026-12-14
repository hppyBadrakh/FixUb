"use client";

// The last resort: the root layout itself failed, so this page draws its own document, without
// the app's providers (no language setting): it speaks both languages. The error is reported to
// the Worker's logs (src/lib/client-errors.ts).
import { useEffect } from "react";
import { reportClientError } from "@/lib/client-errors";
import "./globals.css";

export default function GlobalError({ error, retry }: { error: unknown; retry: () => void }) {
  useEffect(() => reportClientError("boundary", error), [error]);
  return (
    <html lang="mn">
      <body className="grid min-h-dvh place-items-center bg-bg p-6 text-center text-ink">
        <title>FixUB</title>
        <main>
          <h1 className="text-title-3 font-[600]">Алдаа гарлаа · Something went wrong</h1>
          <p className="mt-2 max-w-[46ch] text-body text-ink-muted">
            Хуудсыг харуулж чадсангүй. Дахин оролдоно уу. · The page couldn&apos;t be shown. Please try again.
          </p>
          <div className="mt-5 flex flex-wrap justify-center gap-3">
            <button
              type="button"
              onClick={() => retry()}
              className="h-10 rounded-sm bg-brand px-4 text-label font-[550] text-on-brand hover:bg-brand-hover"
            >
              Дахин оролдох · Try again
            </button>
            {/* A full page load on purpose: the app's own navigation is what failed. */}
            {/* eslint-disable-next-line @next/next/no-html-link-for-pages */}
            <a href="/" className="inline-flex h-10 items-center rounded-sm border border-line-strong bg-surface px-4 text-label font-[550]">
              Нүүр хуудас · Home
            </a>
          </div>
        </main>
      </body>
    </html>
  );
}
