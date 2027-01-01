"use client";

import { useEffect, useState } from "react";
import { isSettled } from "@/lib/coding-agent-status";
import { useT } from "@/lib/i18n";
import { buildHarnessTestPrompt, dispatchChatMessage, onCodingAgentChanged } from "@/lib/ui-events";
import CodingAgentResetCard from "../CodingAgentResetCard";
import CodingAgentSettingsPanel from "../CodingAgentSettingsPanel";
import { Button, Dialog, Fold, PageHeader, Pad, Row } from "../kit";
import type { Project } from "./model";
import type { App } from "./parts";
import PerProject from "./settings/PerProject";
import TokenUse from "./settings/TokenUse";

/** The one gear: what is changed often, what the tasks used, and everything else under Advanced, each project's own last. */
export default function Settings({ app, onDelete }: { app: App; onDelete: (project: Project) => void }) {
  const { t } = useT();
  const { c, a, p } = app;
  const [asking, setAsking] = useState(false);
  // A history of pull requests is there to clear too, finished tasks or not, signed in to GitHub or not.
  const [prHistory, setPrHistory] = useState(false);
  useEffect(() => {
    let latest = 0;
    const look = async () => {
      const mine = ++latest;
      const bytes = await fetch("/setup-api/coding-agent/history", { cache: "no-store" })
        .then((res) => res.json())
        .then((is: { usage?: { pullRequests?: number } | null }) => is.usage?.pullRequests)
        .catch(() => undefined);
      // Not told is not "none": Clear is offered then too.
      if (mine === latest) setPrHistory(bytes !== 0);
    };
    void look();
    return onCodingAgentChanged(() => void look());
  }, []);
  const nothing = !c.runs.some((r) => isSettled(r.status)) && !prHistory;
  const more = (
    <>
      <div className="co-folds" data-testid="coding-agent-owner-tools">
        <Fold icon="science" title={t("codingAgent.app.check")} about={t("codingAgent.app.testTitle")} buttonTestId="coding-agent-settings-check">
          {/* A hand-off, not a run start: a run already in flight does not grey it (the chat queues). An agent that is off has nothing to hand over. */}
          <Row wrap label={t("codingAgent.app.testTitle")} help={t("codingAgent.app.testAbout")}>
            <Button small icon="chat" disabled={!c.status?.enabled} onClick={() => dispatchChatMessage(buildHarnessTestPrompt())} testId="coding-agent-harness-test">{t("codingAgent.harnessTest")}</Button>
          </Row>
        </Fold>
        <Fold icon="restart_alt" title={t("codingAgent.app.startOver")} about={t("codingAgent.app.startOverAbout")} buttonTestId="coding-agent-settings-reset">
          <Pad><div className="k-split"><span>{t("codingAgent.app.clearAbout")}</span><Button icon="delete_sweep" busy={c.busy === "clear"} disabled={nothing} onClick={() => setAsking(true)} testId="coding-agent-clear">{t("codingAgent.clearRuns")}</Button></div></Pad>
          {/* Start over lands on the front door, not on a settings page for what was just erased. */}
          <CodingAgentResetCard onReset={() => p.go("projects")} />
        </Fold>
      </div>
      <PerProject projects={c.projects} start={p.settingsFor?.project ?? null} onDelete={onDelete} />
    </>
  );
  return (
    <div className="co-page" data-testid="coding-agent-embedded-settings">
      <PageHeader title={t("codingAgent.openSettings")} about={t("codingAgent.app.settingsAbout")} />
      <CodingAgentSettingsPanel at={p.settingsFor?.at} tokens={<TokenUse projects={c.projects} onOpenRun={p.showRun} />} more={more} />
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
