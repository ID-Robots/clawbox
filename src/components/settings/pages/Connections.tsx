"use client";

import GoogleConnectPanel from "@/components/GoogleConnectPanel";
import ServiceConnectPanel from "@/components/ServiceConnectPanel";
import { PageHeader } from "@/components/kit";
import { useGoogleConnectShown } from "@/lib/use-google-connect-shown";
import type { PageProps } from "../SettingsPage";

/** The owner's accounts elsewhere that the assistant may use, each with how it is right now (TASK-3709). */
export default function Connections({ titleId, state }: PageProps) {
  const { t } = state;
  const google = useGoogleConnectShown(true);
  return (
    <>
      <PageHeader id={titleId} title={t("set.connections")} about={t("set.connections.about")} />
      {google && <div id="set-google" className="k-host empty:hidden"><GoogleConnectPanel /></div>}
      <ServiceConnectPanel service="microsoft" />
      <ServiceConnectPanel service="slack" />
    </>
  );
}
