"use client";

import dynamic from "next/dynamic";
import SettingsApp, { type UISettings } from "@/components/SettingsApp";
import { useDesktopStylePack } from "@/lib/desktop-style";

const SettingsToday = dynamic(() => import("./today/SettingsToday"), { ssr: false });

/** Settings in the demo: the new one in the new look, today's beside it when the bar says Current. */
export default function DemoSettings({ ui }: { ui: UISettings }) {
  const pack = useDesktopStylePack();
  return <div className="h-full overflow-y-auto">{pack ? <SettingsApp ui={ui} /> : <SettingsToday ui={ui} />}</div>;
}
