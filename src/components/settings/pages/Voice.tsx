"use client";

import VoiceOutputPanel from "@/components/VoiceOutputPanel";
import { PageHeader } from "@/components/kit";
import type { PageProps } from "../SettingsPage";

export default function Voice({ titleId, state: { t } }: PageProps) {
  return (
    <>
      <PageHeader id={titleId} title={t("set.voice")} about={t("set.voice.about")} />
      <div className="k-host"><VoiceOutputPanel active /></div>
    </>
  );
}
