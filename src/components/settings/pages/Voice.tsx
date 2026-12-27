"use client";

import CallSettings from "@/components/CallSettings";
import VoiceOutputPanel from "@/components/VoiceOutputPanel";
import { PageHeader } from "@/components/kit";
import type { PageProps } from "../SettingsPage";

export default function Voice({ titleId, state: { t }, sessionUser }: PageProps) {
  return (
    <>
      <PageHeader id={titleId} title={t("set.voice")} about={t("set.voice.about")} />
      <VoiceOutputPanel active />
      {/* The owner's alone, like the Call button in the chat. */}
      {sessionUser?.isOwner === true && <CallSettings />}
    </>
  );
}
