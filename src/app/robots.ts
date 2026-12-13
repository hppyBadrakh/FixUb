// GET /robots.txt. Cloudflare adds its own "content signals" text in front of this (AI Crawl
// Control in the dashboard); this part keeps crawlers out of pages that are private or useless to them.
import type { MetadataRoute } from "next";
import { siteUrl } from "@/server/site-url";

export const dynamic = "force-dynamic";

export default function robots(): MetadataRoute.Robots {
  return {
    rules: { userAgent: "*", allow: "/", disallow: ["/api/", "/admin", "/staff", "/my-reports", "/reports/new", "/login"] },
    sitemap: `${siteUrl()}/sitemap.xml`,
  };
}
