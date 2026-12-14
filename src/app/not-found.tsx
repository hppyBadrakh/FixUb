// The 404 page for any address the app doesn't have. Next.js sends this file with every page,
// so it stays a Server Component with plain links, and speaks both languages instead of reading
// the language setting.
import type { Metadata } from "next";
import Link from "next/link";
import { MapPinOff } from "lucide-react";

export const metadata: Metadata = { title: "Хуудас олдсонгүй · Page not found" };

export default function NotFound() {
  return (
    <main id="main" className="flex min-h-dvh flex-col items-center px-6 py-24 text-center">
      <Link href="/" className="text-[22px] font-[750] leading-none tracking-tight text-ink">
        Fix<span className="text-brand">UB</span>
      </Link>
      <span className="mt-12 grid size-12 place-items-center rounded-full bg-surface-sunken text-ink-muted">
        <MapPinOff aria-hidden className="size-6" strokeWidth={1.5} />
      </span>
      <h1 className="mt-4 text-title-3 font-[600]">Хуудас олдсонгүй</h1>
      <p className="mt-1 text-body text-ink-muted" lang="en">
        Page not found
      </p>
      <p className="mt-3 max-w-[46ch] text-body text-ink-muted">
        Энэ хаяг буруу эсвэл хуудас устсан байна. · This address is wrong, or the page no longer exists.
      </p>
      <Link
        href="/"
        className="mt-6 inline-flex h-10 items-center rounded-sm bg-brand px-4 text-label font-[550] text-on-brand hover:bg-brand-hover [@media(pointer:coarse)]:min-h-11"
      >
        Газрын зураг руу · Back to the map
      </Link>
    </main>
  );
}
