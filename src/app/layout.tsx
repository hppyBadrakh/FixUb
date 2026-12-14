import type { Metadata, Viewport } from "next";
import { Golos_Text } from "next/font/google";
import { preload } from "react-dom";
import { LangProvider } from "@/lib/i18n";
import { FixubProvider } from "@/lib/store";
import { ToastProvider } from "@/components/ui/feedback";
import { PwaStatus } from "@/components/fixub/pwa-ui";
import { PushSync } from "@/lib/push";
import { PwaProvider } from "@/lib/pwa";
import { OutboxProvider } from "@/lib/outbox/provider";
import "./globals.css";

const golos = Golos_Text({
  variable: "--font-golos",
  // Mongolian Ө/Ү (U+04E8, U+04AE) live in cyrillic-ext, not cyrillic.
  subsets: ["latin", "cyrillic", "cyrillic-ext"],
  weight: ["400", "500", "600", "700", "800"],
});

export const metadata: Metadata = {
  title: { default: "FixUB — Хотын асуудлыг хамтдаа шийдье", template: "%s · FixUB" },
  description:
    "Улаанбаатарын дэд бүтцийн асуудлыг мэдээлж, явцыг нь олон нийтэд хянах платформ. Report and track public infrastructure problems in Ulaanbaatar.",
  applicationName: "FixUB",
  // iPhone home-screen label: "FixUB", not the long page title.
  appleWebApp: { capable: true, title: "FixUB" },
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  // The browser bar takes the colour of the sticky header (`--surface` in globals.css).
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#fbfcfc" },
    { media: "(prefers-color-scheme: dark)", color: "#141a23" },
  ],
};

// Applies the saved theme before paint so there is no flash.
const themeScript = `try{var t=localStorage.getItem("fixub-theme");if(t==="dark"||t==="light")document.documentElement.dataset.theme=t}catch(e){}`;

// What every page asks the server for first (src/lib/store.tsx). Without these the browser only
// asks once the JavaScript has loaded, and the lists only after /api/v1/me has answered: two trips
// in a row on a slow phone. Preloaded, all four start with the page. `crossOrigin: "anonymous"` is
// what makes the store's fetch() (credentials "same-origin") reuse the preloaded answer.
const FIRST_REQUESTS = ["/api/v1/me", "/api/v1/reports", "/api/v1/organizations", "/api/v1/categories"];

export default function RootLayout({ children }: { children: React.ReactNode }) {
  for (const href of FIRST_REQUESTS) preload(href, { as: "fetch", crossOrigin: "anonymous" });
  return (
    <html lang="mn" className={`${golos.variable} h-full antialiased`} suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: themeScript }} />
      </head>
      <body className="min-h-full bg-bg text-ink">
        <a
          href="#main"
          className="sr-only z-[70] rounded-sm bg-surface px-3 py-2 focus:not-sr-only focus:fixed focus:left-3 focus:top-3"
        >
          Үндсэн хэсэг рүү / Skip to content
        </a>
        <LangProvider>
          <PwaProvider>
            <FixubProvider>
              <ToastProvider>
                <OutboxProvider>{children}</OutboxProvider>
              </ToastProvider>
              <PwaStatus />
              <PushSync />
            </FixubProvider>
          </PwaProvider>
        </LangProvider>
      </body>
    </html>
  );
}
