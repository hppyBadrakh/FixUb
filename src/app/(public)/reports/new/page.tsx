import type { Metadata } from "next";
import { ReportFlow } from "@/components/pages/report-flow";
import { preconnectMap } from "@/lib/map-preconnect";

export const metadata: Metadata = { title: "Асуудал мэдээлэх / Report a problem" };

export default function NewReportPage() {
  preconnectMap();
  return <ReportFlow />;
}
