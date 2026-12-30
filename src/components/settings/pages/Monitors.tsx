"use client";

import MonitorsPanel, { ViewedMonitors } from "@/components/MonitorsPanel";
import { PageHeader } from "@/components/kit";
import { useViewerMonitors } from "@/lib/use-monitor-layout";
import type { PageProps } from "../SettingsPage";

export default function MonitorsPage({ titleId, state: { t } }: PageProps) {
  // Shown on another box's kiosk (its Linked ClawBoxes monitors switch is on):
  // this box's own monitors are not this screen's, so they are only reported.
  const viewer = useViewerMonitors();
  return (
    <>
      <PageHeader id={titleId} title={t("set.monitors")} about={t("set.monitors.about")} />
      <div className="k-host">{viewer === undefined ? <MonitorsPanel /> : <ViewedMonitors status={viewer} />}</div>
    </>
  );
}
