"use client";

import GoogleConnectPanel from "@/components/GoogleConnectPanel";
import ServiceConnectPanel from "@/components/ServiceConnectPanel";
import { PageHeader } from "@/components/kit";
import type { PageProps } from "../SettingsPage";

/** The owner's accounts elsewhere that the assistant may use, each with how it is right now (TASK-3709). */
export default function Connections({ titleId, state }: PageProps) {
  const { t } = state;
  return (
    <>
      <PageHeader id={titleId} title={t("set.connections")} about={t("set.connections.about")} />
      <div id="set-google" className="k-host"><GoogleConnectPanel /></div>
      <ServiceConnectPanel service="microsoft" />
      <ServiceConnectPanel service="slack" />
    </>
  );
}
