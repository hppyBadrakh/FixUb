import { Suspense } from "react";
import { PageSkeleton } from "@/components/ui/feedback";
import { ReportDetail } from "@/components/pages/report-detail";
import { preconnectMap } from "@/lib/map-preconnect";

export default function ReportPage() {
  preconnectMap();
  return (
    <Suspense fallback={<PageSkeleton />}>
      <ReportDetail />
    </Suspense>
  );
}
