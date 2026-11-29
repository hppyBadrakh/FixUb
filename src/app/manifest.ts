import type { MetadataRoute } from "next";

export default function manifest(): MetadataRoute.Manifest {
  return {
    name: "FixUB — Хотын асуудлыг хамтдаа шийдье",
    short_name: "FixUB",
    description:
      "Улаанбаатарын дэд бүтцийн асуудлыг мэдээлж, явцыг нь хянах платформ. Report and track public infrastructure problems in Ulaanbaatar.",
    lang: "mn",
    // A stable identity: the app stays the same app if start_url ever changes.
    id: "/",
    categories: ["government", "utilities"],
    start_url: "/",
    scope: "/",
    display: "standalone",
    // Splash screen and window frame: the header colour, so there is no blue flash before the page paints.
    // A manifest has one background, so dark-mode users still see this light one for a moment.
    background_color: "#fbfcfc",
    theme_color: "#fbfcfc",
    shortcuts: [
      {
        name: "Асуудал мэдээлэх",
        short_name: "Мэдээлэх",
        description: "Report a problem",
        url: "/reports/new",
        icons: [{ src: "/icon-192.png", sizes: "192x192", type: "image/png" }],
      },
      {
        name: "Миний мэдээлэл",
        short_name: "Миний",
        description: "My reports",
        url: "/my-reports",
        icons: [{ src: "/icon-192.png", sizes: "192x192", type: "image/png" }],
      },
    ],
    icons: [
      { src: "/icon-192.png", sizes: "192x192", type: "image/png" },
      { src: "/icon-512.png", sizes: "512x512", type: "image/png" },
      { src: "/icon-maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
    ],
  };
}
