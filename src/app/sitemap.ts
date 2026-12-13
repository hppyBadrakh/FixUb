// GET /sitemap.xml: the public pages, for search engines. Reports are left out: most are short-lived,
// and the map on the home page links to every visible one.
import type { MetadataRoute } from "next";
import { siteUrl } from "@/server/site-url";

// Read at request time: the address comes from BETTER_AUTH_URL, which only exists on the Worker.
export const dynamic = "force-dynamic";

const PAGES: { path: string; changeFrequency: "daily" | "weekly" | "monthly" | "yearly"; priority: number }[] = [
  { path: "/", changeFrequency: "daily", priority: 1 },
  { path: "/statistics", changeFrequency: "daily", priority: 0.8 },
  { path: "/privacy", changeFrequency: "yearly", priority: 0.3 },
  { path: "/terms", changeFrequency: "yearly", priority: 0.3 },
];

export default function sitemap(): MetadataRoute.Sitemap {
  const base = siteUrl();
  return PAGES.map((p) => ({ url: `${base}${p.path === "/" ? "" : p.path}`, changeFrequency: p.changeFrequency, priority: p.priority }));
}
