"use client";

import { useEffect, useState } from "react";
import { ImageOff } from "lucide-react";
import { Photo } from "@/components/fixub/photo";
import { cn } from "@/lib/cn";
import { useT } from "@/lib/i18n";
import { isLocalPhoto } from "@/lib/outbox/engine";
import { useOutbox } from "@/lib/outbox/provider";
import type { CategorySlug } from "@/lib/types";

/** A photo of a report that isn't sent yet: from the server, or still only on this phone (`local:…`). */
export function DraftPhoto({ id, alt, className, category }: { id: string; alt: string; className?: string; category?: CategorySlug }) {
  if (!isLocalPhoto(id)) return <Photo id={id} alt={alt} className={className} category={category} />;
  return <LocalPhoto id={id} alt={alt} className={className} />;
}

function LocalPhoto({ id, alt, className }: { id: string; alt: string; className?: string }) {
  const { getPhotoBlob } = useOutbox();
  const { t } = useT();
  const [shown, setShown] = useState<{ id: string; url: string | null } | null>(null);

  useEffect(() => {
    let alive = true;
    let url: string | undefined;
    void getPhotoBlob(id).then((blob) => {
      if (!alive || blob === null) return; // null: the storage isn't open yet; this runs again when it is
      url = blob ? URL.createObjectURL(blob) : undefined;
      setShown({ id, url: url ?? null });
    });
    return () => {
      alive = false;
      if (url) URL.revokeObjectURL(url);
    };
  }, [id, getPhotoBlob]);

  const current = shown?.id === id ? shown : null;
  if (!current) return <div aria-hidden className={cn("fx-skeleton bg-surface-sunken", className)} />;
  if (!current.url) {
    return (
      <div className={cn("flex flex-col items-center justify-center gap-1 bg-surface-sunken text-ink-subtle", className)}>
        <ImageOff aria-hidden className="size-6" strokeWidth={1.5} />
        <span className="text-[12px] leading-4">{t("Зураг алга", "Photo missing")}</span>
      </div>
    );
  }
  // eslint-disable-next-line @next/next/no-img-element -- a blob: URL of a photo held on this phone
  return <img src={current.url} alt={alt} className={cn("object-cover", className)} />;
}
