"use client";

/**
 * The Coding Agent's settings: everything the owner DECIDES about work that is handed over (src/lib/coding-agent.ts), in one place.
 *
 * In the open: whether it is on, where the work goes, who pays, and GitHub — what a box is set up with. Everything else is one press away,
 * in folds that ask the box for nothing until they are opened: how one task is done, pull requests, several at once and teams, finished
 * tasks and old folders, what a task may open, its secrets.
 *
 * The switch is the CONSENT for a feature that edits files unattended, which is why the route behind it refuses the agent's own credential
 * — see src/app/setup-api/coding-agent/enable/route.ts. No switch here is optimistic: each shows the state the route answers with.
 *
 * The state is coding/use-settings.ts, the wire shapes coding/settings-types.ts.
 */
import { useT } from "@/lib/i18n";
import { enableBlockedBy } from "@/lib/paid-plan-gate";
import CodingAgentMachinesCard from "./CodingAgentMachinesCard";
import CodingAgentJanitorSection from "./CodingAgentJanitorSection";
import CodingAgentRulesCard from "./CodingAgentRulesCard";
import CodingAgentSecretsCard from "./CodingAgentSecretsCard";
import CodingDecisionAnswerersCard from "./CodingDecisionAnswerersCard";
import CodingRunHistoryCard from "./CodingRunHistoryCard";
import { Button, Fold, Loading, Note, Pad, Row, Section, Switch } from "./kit";
import { PaidPlanNotice } from "./PaidFeatureGate";
import { Accounts, Folder, GitHub } from "./coding/settings/Needs";
import { Refused, useRefusedFold } from "./coding/settings/parts";
import { HowItWorks, ManyAtOnce, PullRequests, Skills, Unread } from "./coding/settings/Rest";
import { useSettings } from "./coding/use-settings";
import "./coding/coding.css";

export { devicePollSeconds } from "./coding/use-settings";
export { CLAUDE_REPAIR_REASON_KEY } from "./coding/settings-types";
export type { AgentStatus, CodingProviderId, Effort, GitHubState, Readiness, RoleModelMapEntry, RoleModelsViewEntry } from "./coding/settings-types";

export default function CodingAgentSettingsPanel() {
  const { t } = useT();
  const s = useSettings();
  const kept = useRefusedFold(s, "history");
  const machines = useRefusedFold(s, "machines");
  const { status } = s;
  if (s.loading) return <div data-testid="coding-agent-settings-panel"><div data-testid="coding-agent-settings-loading"><Loading label={t("codingAgent.app.reading")} rows={4} /></div></div>;
  const readiness = status?.readiness;
  // On, over a coding tool that cannot run: the one state worth a sentence here.
  const stuck = status?.enabled && readiness && !readiness.ready;
  return (
    <div className="co-page" data-testid="coding-agent-settings-panel">
      <Section>
        {/* A switch that posts a request the box will answer 402 is not a switch. Only the OFF-to-ON move is held: an already-enabled box
            whose plan lapsed must still be switchable off. */}
        <Row icon="smart_toy" label={t("codingAgent.switchLabel")} help={t("settings.codingAgentHint")}>
          <Switch on={status?.enabled ?? false} busy={s.busy === "switch"} disabled={!status || s.saving || enableBlockedBy(status.planGate, status.enabled)} label={t("codingAgent.switchLabel")} onChange={(next) => void s.toggle(next)} testId="coding-agent-switch" />
        </Row>
        <PaidPlanNotice gate={status?.planGate} pad />
        <Refused s={s} place="top" />
        {!status && s.unread && <Unread s={s} />}
        {/* A later read that failed: what stands here may be old, and is said to be. */}
        {status && s.unread && <Pad><Note tone="warn" testId="coding-agent-settings-stale" action={<Button small icon="refresh" onClick={() => void s.refreshStatus()}>{t("codingAgent.app.again")}</Button>}>{t("codingAgent.app.stale")}</Note></Pad>}
      </Section>
      {/* While the box puts its missing coding tool back by itself: one calm line; after a failed attempt the sentence with a Retry. */}
      {stuck && s.claudeInstalling && <Note icon="progress_activity" testId="coding-agent-settings-claude-installing">{t("codingAgent.claudeInstalling")}</Note>}
      {stuck && !s.claudeInstalling && (readiness.problems.length > 0 || readiness.claudeRepair?.state === "failed") && (
        <Note
          tone="warn" title={t("codingAgent.app.cannotRun")} testId="coding-agent-settings-problems"
          action={readiness.claudeRepair?.state === "failed" ? <Button small icon="refresh" busy={s.busy === "claude-install"} onClick={() => void s.retryClaudeInstall()} testId="coding-agent-settings-claude-retry">{s.busy === "claude-install" ? t("codingAgent.claudeInstallRetrying") : t("codingAgent.claudeInstallRetry")}</Button> : undefined}
        >{readiness.problems.join(" ")}</Note>
      )}
      {status && (
        <>
          <Folder s={s} />
          <Accounts s={s} />
        </>
      )}
      <GitHub s={s} />
      {(status || s.unread) && (
        <Section title={t("codingAgent.app.more")} testId="coding-agent-settings-advanced" bare>
          <div className="co-folds">
            {status && <>
            <HowItWorks s={s} />
            <Skills s={s} />
            <PullRequests s={s} />
            <ManyAtOnce s={s} />
            <Fold {...kept} icon="history" title={t("codingAgent.app.kept")} about={t("codingAgent.app.keptAbout")} buttonTestId="coding-agent-settings-kept">
              {/* The setting goes through this page's write chain like every other; the figures are the card's own read. */}
              {status.historyRetention && (
                <CodingRunHistoryCard mode={status.historyRetention} liveKept={status.historyLiveKept ?? 30} saving={s.saving} onSave={(patch) => s.saveSetting(patch, "history", t("codingAgent.history.saveFailed"))} error={<Refused s={s} place="history" />} />
              )}
              <CodingAgentJanitorSection />
            </Fold>
            </>}
            {/* Who else may answer the decision inbox. The owner's alone, on a box with other users: nothing is drawn otherwise. */}
            <CodingDecisionAnswerersCard />
            {/* Where a team's workers and reviewers may run besides this box, and the monthly cloud budget (TASK-3655). It hands the machines'
                names up for the placement selects of the roles; its switch (off by default) is saved through this page's chain. */}
            <CodingAgentMachinesCard fold={machines}
              onMachines={s.setMachineNames} enabled={status?.machinesEnabled === true}
              toggle={<Switch on={status?.machinesEnabled === true} busy={s.busy === "machinesEnabled"} disabled={!status || s.saving} label={t("codingAgent.machines.title")} testId="coding-agent-machines-enabled" onChange={(next) => void s.saveSetting({ machinesEnabled: next }, "machinesEnabled", t("codingAgent.machines.switchFailed"))} />}
              refused={<Refused s={s} place="machines" />}
            />
            {/* Their own routes and their own writes: a list with its own add and remove does not belong in this page's write chain,
                and is there when the rest of the page could not be read. */}
            <Fold icon="folder_shared" title={t("codingAgent.rulesTitle")} about={t("codingAgent.app.rulesAbout")} buttonTestId="coding-agent-settings-rules"><CodingAgentRulesCard /></Fold>
            <Fold icon="key" title={t("codingAgent.secretsTitle")} about={t("codingAgent.app.secretsAbout")} buttonTestId="coding-agent-settings-secrets"><CodingAgentSecretsCard /></Fold>
          </div>
        </Section>
      )}
    </div>
  );
}
