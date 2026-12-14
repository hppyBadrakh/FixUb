import { Suspense } from "react";
import { HomeExplorer, HomeLoading, HomeShell } from "@/components/pages/home";
import { preconnectMap } from "@/lib/map-preconnect";

export default function HomePage() {
  preconnectMap();
  // HomeExplorer reads the URL (filters), so the server sends HomeLoading in its place. The heading
  // is in HomeShell, outside the Suspense boundary: it is drawn once and kept (see HomeShell).
  return (
    <HomeShell>
      <Suspense fallback={<HomeLoading />}>
        <HomeExplorer />
      </Suspense>
    </HomeShell>
  );
}
