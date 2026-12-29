"use client";

import { useT } from "@/lib/i18n";
import { CLAUDE_REPAIR_REASON_KEY } from "./settings-types";
import CodingAgentLiveAgents from "../CodingAgentLiveAgents";
import CodingDecisionInbox from "../CodingDecisionInbox";
import { Button, Note, PageHeader, Section } from "../kit";
import { runBelongsTo, teamBelongsTo, type AppStatus, type Run } from "./model";
import { isBoxOwn, RunDo, RunLine, runTitle, TeamDo, workName, type App } from "./parts";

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
          <Button small kind="quiet" onClick={() => p.go("settings")} testId="coding-agent-readiness-settings">{t("codingAgent.openSettings")}</Button>
        </>
      }
    >{is.problems.length > 0 && is.problems.join(" ")}</Note>
  );
}

/** Now: what waits for you, what works, what waits its turn. The page the app opens on. */
export default function Now({ app }: { app: App }) {
  const { t } = useT();
  const { c, a, p, ask, standalone } = app;
  const waits = c.decisions.some((d) => d.status === "open");
  const off = c.status !== null && !c.status.enabled;
  const all = [...c.runs, ...app.older.older];
  // Paused and drafted runs wait for a person, not for a turn: they neither work nor are finished.
  const inTeam = new Set(c.teams.flatMap((team) => (team.runs ?? []).map((r) => r.id)));
  const held = c.runs.filter((r) => (r.status === "paused" || r.status === "draft") && !r.team && !inTeam.has(r.id));
  // Before the first task the page says one thing, and its button is that thing's.
  const first = c.runs.length === 0 && c.teams.length === 0 && c.starts.length === 0;
  // An open question may be about one older than the lists reach: the inbox says its name.
  const told = (id: string) => c.decisionNames[id] ? c.decisionNames[id].title ?? t("codingAgent.untitled") : null;
  const nameOf = (id: string) => { const run = all.find((r) => r.id === id); return run ? runTitle(t, run, all, 80) : told(id); };
  return (
    <>
      <PageHeader
        title={t("codingAgent.app.now")} about={t("codingAgent.app.nowAbout")}
        action={ask && !first && <Button kind={waits || off ? "key" : "main"} icon="add" onClick={() => ask()} testId="coding-agent-new-task">{t("codingAgent.app.newTask")}</Button>}
      />
      {standalone && <Note live={false} testId="coding-agent-new-needs-desktop">{t("codingAgent.newNeedsDesktop")}</Note>}
      {/* Off is a choice and no fault, and yet nothing below can move until it is on. The switch itself is on the settings page alone, beside what turning it on means. */}
      {off && (
        <Note icon="power_settings_new" live={false} title={t("codingAgent.app.off")} testId="coding-agent-state" action={<Button small kind={waits ? "key" : "main"} onClick={() => p.go("settings")} testId="coding-agent-off-settings">{t("codingAgent.openSettings")}</Button>}>{t("codingAgent.app.offAbout")}</Note>
      )}
      {c.status && <Readiness status={c.status} app={app} />}
      <CodingDecisionInbox
        quiet decisions={c.decisions} readState={c.decisionsRead} canAnswer={c.canAnswer} onRefused={c.answerRefused} onRetry={() => { void c.readDecisions(); }} focusId={p.focusDecisionId}
        onAnswered={(entry) => c.setDecisions((prev) => prev.map((d) => (d.id === entry.id ? entry : d)))} onOpenRun={p.showRun} onOpenTeam={p.showTeam} onOpenProject={p.showProjectById}
        names={{ run: nameOf, team: (id) => { const team = c.teams.find((x) => x.id === id); return team ? workName(t, team, 80) : told(id); }, about: (e) => (all.find((r) => r.id === e.runId) ?? c.teams.find((x) => x.id === e.teamId) ?? c.decisionNames[e.runId ?? e.teamId ?? ""])?.subtitle, project: (id) => c.projects.find((x) => x.folder === id)?.name }}
      >
      <CodingAgentLiveAgents
        // What the box started itself about a finished run is work while it goes on, but never "the last thing that finished".
        runs={c.runs.filter((r) => r.status === "running" || r.status === "finishing" || r.status === "queued" || !isBoxOwn(r))}
        teams={c.teams} starts={c.starts} now={c.now} onOpenRun={p.showRun} onOpenTeam={(team) => p.showTeam(team.id)} onAsk={ask && (() => ask())} onChanged={() => { void c.load(); }} refreshKey={c.runs}
        runTitle={(run) => runTitle(t, run as Run, all)} whereRun={(run) => c.projects.find((x) => runBelongsTo(run as Run, x))?.name} whereTeam={(team) => c.projects.find((x) => teamBelongsTo(team, x))?.name}
        runDo={(run) => <RunDo run={run} a={a} busy={c.busy === run.id} />} teamDo={(team) => <TeamDo team={team} stop={(id) => void a.stopTeam(id)} busy={c.busy === `team-${team.id}`} />}
      />
      {held.length > 0 && (
        <Section title={t("codingAgent.app.held")} about={t("codingAgent.app.heldAbout")} testId="coding-agent-held">
          <ul className="co-jobs">{held.map((run) => <RunLine key={run.id} app={app} run={run} project />)}</ul>
        </Section>
      )}
      </CodingDecisionInbox>
    </>
  );
}
