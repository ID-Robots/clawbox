import type { Metadata } from "next";
import FramedDesktop from "@/components/holiday-demo/FramedDesktop";
import { requireHolidayDemo } from "../enabled";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "ClawBox demo: desktop", robots: { index: false } };

export default function HolidayDemoDesktopPage() {
  requireHolidayDemo();
  return <FramedDesktop />;
}
