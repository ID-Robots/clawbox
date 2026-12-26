"use client";

/**
 * The Coding Agent's settings: everything the owner DECIDES about work that is handed over (src/lib/coding-agent.ts), in one place.
 *
 * First whether it is on, in a place of its own, with what stops it. Then what is changed often: the model and the effort, how many at
 * once, the second look, the pull request. Then what the tasks used. Everything else is under Advanced, in folds that ask the box for
 * nothing until they are opened: accounts, the folder, teams and their roles, how a task is done, pull requests, what a task may open, its
 * secrets, finished tasks and old folders, and what the app adds (`more`).
 *
 * The switch is the CONSENT for a feature that edits files unattended, which is why the route behind it refuses the agent's own credential
 * — see src/app/setup-api/coding-agent/enable/route.ts. No switch here is optimistic: each shows the state the route answers with.
 *
 * The state is coding/use-settings.ts, the wire shapes coding/settings-types.ts.
 */
import { useEffect, useRef, type ReactNode } from "react";
import { useT } from "@/lib/i18n";
import { enableBlockedBy } from "@/lib/paid-plan-gate";
import CodingAgentJanitorSection from "./CodingAgentJanitorSection";
import CodingAgentRulesCard from "./CodingAgentRulesCard";
import CodingAgentSecretsCard from "./CodingAgentSecretsCard";
import CodingRunHistoryCard from "./CodingRunHistoryCard";
import { Button, Fold, Loading, Note, Pad, Row, Section, Switch } from "./kit";
import { PaidPlanNotice } from "./PaidFeatureGate";
import { Accounts, Folder, GitHub } from "./coding/settings/Needs";
import { Refused } from "./coding/settings/parts";
import { Common, HowItWorks, PullRequests, Teams, Unread } from "./coding/settings/Rest";
import { useSettings } from "./coding/use-settings";
import "./coding/coding.css";

export { devicePollSeconds } from "./coding/use-settings";
export { CLAUDE_REPAIR_REASON_KEY } from "./coding/settings-types";
export type { AgentStatus, CodingProviderId, Effort, GitHubState, Readiness, RoleModelMapEntry, RoleModelsViewEntry } from "./coding/settings-types";

export default function CodingAgentSettingsPanel({ tokens, more, at }: { /** What the tasks used. */ tokens?: ReactNode; /** The app's own, last under Advanced. */ more?: ReactNode; /** The setting it was opened for. */ at?: "accounts" | "folder" }) {
  const { t } = useT();
  const s = useSettings();
  const wanted = useRef<HTMLDivElement>(null);
  useEffect(() => { if (at && !s.loading) wanted.current?.scrollIntoView?.({ block: "nearest" }); }, [at, s.loading]);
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
      <Common s={s} />
      {tokens}
      {(status || s.unread) && (
        <Fold bare icon="tune" title={t("codingAgent.app.advanced")} about={t("codingAgent.app.advancedAbout")} open={at !== undefined} testId="coding-agent-settings-advanced" buttonTestId="coding-agent-settings-advanced-open">
          <div className="co-folds" ref={wanted}>
            {(status?.providers?.length || s.github?.installed) && (
              <Fold bare icon="account_balance_wallet" title={t("codingAgent.app.accounts")} about={t("codingAgent.app.accountsAbout")} open={at === "accounts"} buttonTestId="coding-agent-settings-accounts">
                <div className="co-page"><Accounts s={s} /><GitHub s={s} /></div>
              </Fold>
            )}
            {status && <>
            <Folder s={s} open={at === "folder"} />
            <Teams s={s} />
            <HowItWorks s={s} />
            <PullRequests s={s} />
            </>}
            {/* Their own routes and their own writes: a list with its own add and remove does not belong in this page's write chain,
                and is there when the rest of the page could not be read. */}
            <Fold icon="folder_shared" title={t("codingAgent.rulesTitle")} about={t("codingAgent.app.rulesAbout")} buttonTestId="coding-agent-settings-rules"><CodingAgentRulesCard /></Fold>
            <Fold icon="key" title={t("codingAgent.secretsTitle")} about={t("codingAgent.app.secretsAbout")} buttonTestId="coding-agent-settings-secrets"><CodingAgentSecretsCard /></Fold>
            {status && <>
            <Fold icon="history" title={t("codingAgent.app.kept")} about={t("codingAgent.app.keptAbout")} buttonTestId="coding-agent-settings-kept">
              {/* The setting goes through this page's write chain like every other; the figures are the card's own read. */}
              {status.historyRetention && (
                <CodingRunHistoryCard mode={status.historyRetention} liveKept={status.historyLiveKept ?? 30} saving={s.saving} onSave={(patch) => s.saveSetting(patch, "history", t("codingAgent.history.saveFailed"))} error={<Refused s={s} place="history" />} />
              )}
              <CodingAgentJanitorSection />
            </Fold>
            </>}
            {more}
          </div>
        </Fold>
      )}
    </div>
  );
}
