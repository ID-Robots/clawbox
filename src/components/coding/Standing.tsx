"use client";

import { useT } from "@/lib/i18n";
import { CLAUDE_REPAIR_REASON_KEY } from "./settings-types";
import { Button, Note } from "../kit";
import type { AppStatus } from "./model";
import type { App } from "./parts";

/** What stands between the box and a run, when something does: one line, and the one thing to do about it. */
function Readiness({ status, app }: { status: AppStatus; app: App }) {
  const { t } = useT();
  const { c, a, p } = app;
  const is = status.readiness;
  if (!is || is.ready) return null;
  // The "setting up ClawBox AI" line only where ClawBox AI's token is all that
  // stands in the DEFAULT provider's way: an Anthropic default with no key of
  // its own keeps its ordinary line, as the token will not connect Anthropic.
  const own = is.providers?.find((x) => x.id === "clawbox-ai")?.problems;
  if (is.clawaiPending === true && (!own || is.problems.every((m) => own.includes(m)))) {
    return <Note icon="hourglass_top" title={t("ai.settingUp", { provider: t("codingAgent.clawai") })} testId="coding-agent-readiness-pending" />;
  }
  // `claude` went missing and the box is installing it again by itself (TASK-3412). Whatever else is missing is named once it is done.
  if (c.claudeInstalling) return <Note icon="download" title={t("codingAgent.claudeInstalling")} testId="coding-agent-claude-installing" />;
  // Only what is missing is ever named. A missing `claude` the box failed to install again says why, in place of a bare "missing".
  const failed = is.claudeRepair?.state === "failed" ? is.claudeRepair : null;
  const missing = !is.claudeInstalled ? [t("codingAgent.claudeCode"), failed ? t("codingAgent.claudeInstallFailed", { reason: t(CLAUDE_REPAIR_REASON_KEY[failed.reason] ?? CLAUDE_REPAIR_REASON_KEY.installer) }) : t("codingAgent.missing")]
    : !is.wrapperInstalled ? [t("codingAgent.wrapper"), t("codingAgent.missing")]
      : !is.clawaiConnected ? [t("codingAgent.clawai"), t("codingAgent.notConnected")]
        // The one entry the owner can be looking at while everything above it is well. `!== false`: a server that predates the field never draws a failure it never sent.
        : is.harnessHealthy === false ? [t("codingAgent.harness"), t("codingAgent.harnessNotReady")] : null;
  return (
    <Note
      tone="bad" testId="coding-agent-readiness"
      title={<span data-testid="coding-agent-readiness-line">{t("codingAgent.notReady", { what: missing ? missing.join(" · ") : is.problems[0] ?? "" })}</span>}
      action={
        <>
          {/* Only for what the owner can clear from here: a button that re-read the same disk would just say no again. */}
          {is.harnessHealthy === false && <Button small busy={c.busy === "harness-fault"} onClick={() => void a.retryHarness()} testId="coding-agent-harness-retry">{t("codingAgent.harnessRetry")}</Button>}
          {failed && <Button small busy={c.busy === "claude-install"} onClick={() => void a.retryClaudeInstall()} testId="coding-agent-claude-retry">{t("codingAgent.claudeInstallRetry")}</Button>}
          <Button small kind="quiet" onClick={() => p.showSettings(null)} testId="coding-agent-readiness-settings">{t("codingAgent.openSettings")}</Button>
        </>
      }
    >{is.problems.length > 0 && is.problems.join(" ")}</Note>
  );
}

/** Why nothing can start here right now, when nothing can: over the projects, and over a project's conversation. */
export default function Standing({ app }: { app: App }) {
  const { t } = useT();
  const { status } = app.c;
  if (!status) return null;
  return (
    <>
      {/* Off is a choice and no fault, and yet nothing can start until it is on. The switch itself is on the settings page alone, beside what turning it on means. */}
      {!status.enabled && (
        <Note icon="power_settings_new" live={false} title={t("codingAgent.app.off")} testId="coding-agent-state" action={<Button small onClick={() => app.p.showSettings(null)} testId="coding-agent-off-settings">{t("codingAgent.openSettings")}</Button>}>{t("codingAgent.app.offAbout")}</Note>
      )}
      <Readiness status={status} app={app} />
    </>
  );
}
