import type { Metadata } from "next";
import HolidayDemo from "@/components/holiday-demo/HolidayDemo";
import { requireHolidayDemo } from "./enabled";

// Read per request: the flag is the server's, not the build's.
export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "ClawBox demo", robots: { index: false } };

export default function HolidayDemoPage() {
  requireHolidayDemo();
  return <HolidayDemo />;
}
