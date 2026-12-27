"use client";

import { useState } from "react";
import { isSettled } from "@/lib/coding-agent-status";
import { useT } from "@/lib/i18n";
import { buildHarnessTestPrompt, dispatchChatMessage } from "@/lib/ui-events";
import CodingAgentResetCard from "../CodingAgentResetCard";
import CodingAgentSettingsPanel from "../CodingAgentSettingsPanel";
import { Button, DangerZone, Dialog, PageHeader, Pad, Row, Section } from "../kit";
import type { App } from "./parts";

/** The app's settings: what the box needs to code at all, then the rest folded, then what cannot be taken back. */
export default function Settings({ app }: { app: App }) {
  const { t } = useT();
  const { c, a, p } = app;
  const [asking, setAsking] = useState(false);
  const nothing = !c.runs.some((r) => isSettled(r.status));
  return (
    <div className="co-page" data-testid="coding-agent-embedded-settings">
      <PageHeader title={t("codingAgent.openSettings")} about={t("codingAgent.app.settingsAbout")} />
      <CodingAgentSettingsPanel />
      <div className="co-page" data-testid="coding-agent-owner-tools">
        <Section title={t("codingAgent.app.check")}>
          {/* A hand-off, not a run start: a run already in flight does not grey it (the chat queues). An agent that is off has nothing to hand over. */}
          <Row icon="science" wrap label={t("codingAgent.app.testTitle")} help={t("codingAgent.app.testAbout")}>
            <Button small icon="chat" disabled={!c.status?.enabled} onClick={() => dispatchChatMessage(buildHarnessTestPrompt())} testId="coding-agent-harness-test">{t("codingAgent.harnessTest")}</Button>
          </Row>
        </Section>
        <DangerZone title={t("codingAgent.app.startOver")}>
          <Pad><div className="k-split"><span>{t("codingAgent.app.clearAbout")}</span><Button icon="delete_sweep" busy={c.busy === "clear"} disabled={nothing} onClick={() => setAsking(true)} testId="coding-agent-clear">{t("codingAgent.clearRuns")}</Button></div></Pad>
          {/* Start over lands on the front door, not on a settings page for what was just erased. */}
          <CodingAgentResetCard onReset={() => p.go("now")} />
        </DangerZone>
      </div>
      <Dialog
        open={asking} alert title={t("codingAgent.app.clearAsk")} onClose={() => setAsking(false)} testId="coding-agent-clear-ask"
        actions={
          <>
            <Button onClick={() => setAsking(false)}>{t("cancel")}</Button>
            <Button kind="danger" onClick={() => { setAsking(false); void a.clearRuns(); }} testId="coding-agent-clear-yes">{t("codingAgent.clearRuns")}</Button>
          </>
        }
      >{t("codingAgent.clearRunsHint")}</Dialog>
    </div>
  );
}
