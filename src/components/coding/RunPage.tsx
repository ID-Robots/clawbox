"use client";

import { useId, useState, type ReactNode } from "react";
import { MAX_EVIDENCE_CHARS } from "@/lib/coding-acceptance";
import { FIX_CAP_REASON_KEYS } from "@/lib/coding-fix-rounds";
import { pauseReasonText } from "@/lib/coding-pause-reason-copy";
import { CODING_PROVIDER_NAME_KEY } from "@/lib/coding-provider";
import { foldReviewChecks } from "@/lib/coding-review-state";
import { livePreviewCommand } from "@/lib/coding-run-preview";
import { estimateRunProgress } from "@/lib/coding-agent-progress";
import { isHeld, isLive, isSettled } from "@/lib/coding-agent-status";
import { formatBytes } from "@/lib/format-bytes";
import { useT } from "@/lib/i18n";
import { dispatchOpenApp, notifyCodingAgentChanged } from "@/lib/ui-events";
import { artifactUrl } from "@/lib/use-coding-agent-activity";
import AnimatedNumber from "../AnimatedNumber";
import { timeAgo } from "../clawkeep-ui";
import { turnsKnown } from "../CodingAgentDiagram";
import { RunAgentsDiagram } from "../CodingAgentLiveAgents";
import CodingRunAcceptance from "../CodingRunAcceptance";
import CodingRunCiCard from "../CodingRunCiCard";
import CodingRunDenials from "../CodingRunDenials";
import CodingRunFinishSteps from "../CodingRunFinishSteps";
import CodingRunProofPack from "../CodingRunProofPack";
import CodingRunSummary from "../CodingRunSummary";
import CodingRunTimeline, { describeStep } from "../CodingRunTimeline";
import CodingRunWorktreeCard, { worktreeCardApplies } from "../CodingRunWorktreeCard";
import CodingTaskDialog, { hasRunInputs } from "../CodingTaskDialog";
import { Button, ButtonLink, Buttons, CopyButton, Dialog, Field, Fold, Icon, Note, Section, Status, tabPanel, Tabs, Tag, type Tone } from "../kit";
import { Facts, Working } from "../kit/app";
import TerminalApp from "../TerminalApp";
import VNCApp from "../VNCApp";
import { runModelId } from "@/lib/coding-model-names";
import { aboutLeft, duration, missingProjectOf, runBelongsTo, runModels, tokens, type Run } from "./model";
import { ModelName, prWord, RunStatus, runTitle, type App } from "./parts";
import Tell from "./Tell";

/** How many of a run's pictures and files, and how many changed files, its page shows before "Show all". */
const PICTURES = 4, FILES = 6;

type Translate = (key: string, params?: Record<string, string | number>) => string;
type LiveTab = "timeline" | "terminal" | "browser";

/** "Team worker · t3": a run's place on the board it was sent out from. */
function teamRole(t: Translate, team: NonNullable<Run["team"]>): string {
  const task = team.taskId ?? "";
  return team.role === "planner" ? t("codingAgent.team.rolePlanner") : team.role === "reviewer" ? t("codingAgent.team.roleReviewer", { task }) : team.role === "lead" ? t("codingAgent.team.roleLead", { task }) : t("codingAgent.team.roleWorker", { task });
}

/** The loop over its pull request: which round, what GitHub's checks say, what is still open, and where it ended. */
function Review({ run, chip }: { run: Run; chip: (id: string, label: string, testId: string) => ReactNode }) {
  const { t } = useT();
  const review = run.review;
  if (!review) return null;
  const checks = foldReviewChecks(review.checks);
  const well = review.state === "merged" || review.state === "clean";
  const tone: Tone | undefined = review.state === "polling" || review.state === "working" ? "busy" : well ? "good" : review.state === "failed" ? "bad" : "warn";
  return (
    // The key is camelCase while the STATE is the API's own `needs_owner`: the catalogue's keys carry no underscore.
    <div data-testid="coding-agent-review" data-state={review.state}>
      <Section title={t("codingAgent.reviewTitle")} action={<Status tone={tone}>{t(`codingAgent.reviewState.${review.state === "needs_owner" ? "needsOwner" : review.state}`)}</Status>}>
        <div className="co-in co-fold">
          <p>
            <span data-testid="coding-agent-review-round">{t("codingAgent.reviewRound", { round: review.round, max: review.maxRounds })}</span>
            <span data-testid="coding-agent-review-checks"> · {checks.total === 0 ? t("codingAgent.reviewNoChecks") : t("codingAgent.reviewChecks", { passed: checks.passed, failed: checks.failed, pending: checks.pending })}</span>
            <span data-testid="coding-agent-review-threads"> · {t("codingAgent.reviewThreads", { n: review.unresolvedThreads })}</span>
            {review.reviewDecision === "CHANGES_REQUESTED" && <span className="co-warn" data-testid="coding-agent-review-changes"> · {t("codingAgent.reviewChangesRequested")}</span>}
          </p>
          {review.detail && <p className={well ? undefined : "co-warn"} data-testid="coding-agent-review-detail">{review.detail}</p>}
          {/* HOW the last round's fixes were got done: the run's own session resumed, or a fresh one on the same branch. */}
          {review.fixDetail && <p className="k-small" data-testid="coding-agent-review-fix-detail">{review.fixDetail}</p>}
          {review.fixRunId && chip(review.fixRunId, t("codingAgent.reviewFixRun", { id: review.fixRunId }), "coding-agent-review-fix-run")}
        </div>
      </Section>
    </div>
  );
}

/** What it had to leave behind, and whether it did. A run nobody held to anything has none. */
function Deliverable({ run }: { run: Run }) {
  const { t } = useT();
  const is = run.deliverable, check = run.deliverableCheck;
  if (!is) return null;
  const what = is.kind === "pr" ? t("codingAgent.deliverablePr") : is.kind === "paths" ? t("codingAgent.deliverablePaths", { files: is.paths.join(", ") }) : t("codingAgent.deliverableCommand", { command: is.command });
  if (check?.ok) {
    return (
      <p className="co-ok" data-testid="coding-agent-deliverable" data-state="met">
        <Icon name="check_circle" /><span data-testid="coding-agent-deliverable-verdict">{t("codingAgent.deliverableMet")}</span> <span className="k-small" data-testid="coding-agent-deliverable-what">{what}</span>
      </p>
    );
  }
  return (
    <div data-testid="coding-agent-deliverable" data-state={check ? "missing" : "pending"}>
      <Section title={t("codingAgent.deliverableTitle")}>
        <div className="co-in co-fold">
          <p data-testid="coding-agent-deliverable-what">{what}</p>
          <p className={check ? "co-warn" : "k-small"} data-testid="coding-agent-deliverable-verdict">{check ? t("codingAgent.deliverableMissing", { reason: check.missing ?? "" }) : t("codingAgent.deliverablePending")}</p>
        </div>
      </Section>
    </div>
  );
}

/** Pictures it took, sound it made, and the files it left as proof: the first few of WHATEVER kind, and the rest on request. */
function Evidence({ run }: { run: Run }) {
  const { t } = useT();
  const [all, setAll] = useState(false);
  const every = run.artifacts ?? [];
  if (every.length === 0) return null;
  const folded = every.length > PICTURES && !all, shown = folded ? every.slice(0, PICTURES) : every;
  const of = (kind: string) => shown.filter((a) => a.kind === kind);
  const files = shown.filter((a) => a.kind !== "image" && a.kind !== "audio");
  return (
    <div data-testid="coding-agent-artifacts" data-folded={folded || undefined}>
      <Section
        title={t("codingAgent.artifactsTitle")} about={t("codingAgent.app.proofAbout")}
        action={every.length > PICTURES && <Button small kind="quiet" onClick={() => setAll(folded)} aria-expanded={!folded} testId="coding-agent-artifacts-toggle">{folded ? t("codingAgent.artifactsShowAll", { n: every.length }) : t("codingAgent.artifactsShowFewer")}</Button>}
      >
        {of("image").length > 0 && (
          <div className="co-pics" data-testid="coding-agent-artifact-images">
            {of("image").map((a) => (
              <a key={a.name} href={artifactUrl(run.id, a.name)} target="_blank" rel="noreferrer" title={[a.name, formatBytes(a.bytes)].filter(Boolean).join(" · ")}>
                {/* eslint-disable-next-line @next/next/no-img-element -- device-served bytes, no next/image loader on the box */}
                <img src={artifactUrl(run.id, a.name)} alt={a.name} loading="lazy" />
                {/* The picture's alt is the link's name; the caption repeats it for the eye only. */}
                <span aria-hidden="true" className="co-cut">{a.name}</span>
              </a>
            ))}
          </div>
        )}
        {of("audio").length > 0 && (
          <ul className="co-plain co-in" data-testid="coding-agent-artifact-audio">
            {/* No track: the clip is speech the run made from words in its own report. The file name IS its label. */}
            {of("audio").map((a) => <li key={a.name} className="co-clip"><span className="co-cut">{a.name} <span className="k-small">{formatBytes(a.bytes)}</span></span><audio controls preload="none" aria-label={a.name} src={artifactUrl(run.id, a.name)} /></li>)}
          </ul>
        )}
        {files.length > 0 && (
          <ul className="co-plain co-in">
            {files.map((a) => <li key={a.name}><Icon name="description" /><a className="k-link co-cut" href={artifactUrl(run.id, a.name)} target="_blank" rel="noreferrer">{a.name}</a> <span className="k-small">{formatBytes(a.bytes)}</span></li>)}
          </ul>
        )}
      </Section>
    </div>
  );
}

/** What it changed: the files, where the work is, and the ways to it. Nothing changed: nothing drawn. */
function Changed({ app, run }: { app: App; run: Run }) {
  const { t } = useT();
  const { c, a, p } = app;
  const [all, setAll] = useState(false);
  const project = c.projects.find((x) => runBelongsTo(run, x)) ?? null;
  const prOpen = Boolean(run.pr && run.pr.phase !== "failed");
  const copy = run.worktree && isSettled(run.status) && worktreeCardApplies(run.worktree, prOpen) ? run.worktree : null;
  const opens = Boolean(project && (project.onDesktop || project.app?.port));
  // A multi-folder run has a commit per repository (its steps name each), none of them the project folder's own.
  const commit = run.multiFolder ? null : run.commit ?? null;
  const files = run.filesTouched;
  if (files.length === 0 && !run.commit && !run.pr?.url && !copy && !opens) return null;
  return (
    <div data-testid="coding-agent-run-changed">
      <Section title={<>{t("codingAgent.whatChanged")}{files.length > 0 && ` (${files.length})`}</>}>
        {files.length > 0 && (
          <div className="co-in">
            <ul className="co-names" data-testid="coding-agent-run-changed-files">{(all ? files : files.slice(0, FILES)).map((f) => <li key={f} className="k-mono">{f}</li>)}</ul>
            {files.length > FILES && <div className="co-refs"><Button small kind="quiet" onClick={() => setAll((v) => !v)} aria-expanded={all} testId="coding-agent-run-changed-more">{all ? t("codingAgent.artifactsShowFewer") : t("codingAgent.allFiles", { n: files.length })}</Button></div>}
          </div>
        )}
        {/* Where its work is: merged home, open as a pull request, or on its branch and why it is not in the project. */}
        {copy && <CodingRunWorktreeCard runId={run.id} worktree={copy} pullRequestOpen={prOpen} busy={c.busy === run.id} onRemove={() => void a.removeCopy(run.id)} />}
        {(commit || run.pr?.url || opens) && (
          <div className="co-in">
            <Buttons>
              {opens && project && <Button small icon="open_in_new" onClick={() => void a.openOrAdd(project)} testId="coding-agent-project-open-app">{t(project.onDesktop ? "codingAgent.open" : "launcher.addToDesktop")}</Button>}
              {commit && project && <Button small icon="difference" onClick={() => p.showDiff(project.directory, commit)} testId="coding-agent-run-see-diff">{t("codingAgent.seeDiff")}</Button>}
              {run.pr?.url && <ButtonLink small icon="merge" href={run.pr.url} testId="coding-agent-run-pr-open">{run.pr.number ? t("codingAgent.viewPr", { n: run.pr.number }) : t("codingAgent.prOpening")}</ButtonLink>}
              {commit && <span className="k-small" title={commit} data-testid="coding-agent-run-commit">{t("codingAgent.statCommit").toLowerCase()} <span className="k-mono">{commit.slice(0, 7)}</span></span>}
            </Buttons>
          </div>
        )}
      </Section>
    </div>
  );
}

/** While it works: its steps, its terminal, and the browser it drives (a picture only, with the way to the real thing). One at a time. */
function Live({ run, command }: { run: Run; command: string | null }) {
  const { t } = useT();
  const [tab, setTab] = useState<LiveTab>("timeline");
  // Mounted once picked and kept, hidden, from then on: the terminal types its command once.
  const [terminal, setTerminal] = useState(false);
  // An id of its own: a second window of the app has the same tabs.
  const base = `coding-agent-live-${useId()}`;
  return (
    <div className="co-page" data-testid="coding-agent-live-card" data-tab={tab}>
      <Section
        title={t("codingAgent.app.watch")}
        action={tab === "browser" && <Button small kind="quiet" icon="open_in_new" onClick={() => dispatchOpenApp("vnc")} testId="coding-agent-open-vnc">{t("codingAgent.openVnc")}</Button>}
      >
        <div className="co-live">
          <div className="co-in">
            <Tabs
              label={t("codingAgent.app.watch")} base={base} value={tab} onPick={(id) => { setTab(id); if (id === "terminal") setTerminal(true); }}
              tabs={[
                { id: "timeline", label: t("codingAgent.timelineTitle"), testId: "coding-agent-live-tab-timeline" },
                ...(command ? [{ id: "terminal" as const, label: t("codingAgent.livePreviewTitle"), testId: "coding-agent-live-tab-terminal" }] : []),
                { id: "browser", label: t("codingAgent.browserPreviewTitle"), testId: "coding-agent-live-tab-browser" },
              ]}
            />
          </div>
          <div {...tabPanel(base, "timeline")} hidden={tab !== "timeline"}>
            {run.progress.length > 0
              ? <CodingRunTimeline lines={run.progress} times={run.progressAt?.length === run.progress.length ? run.progressAt : []} startedAt={run.startedAt} live embedded provider={run.provider} modelRole={run.modelRole} />
              : <p className="co-in k-small">{t("codingAgent.diagram.nothingYet")}</p>}
          </div>
          {command && terminal && <div {...tabPanel(base, "terminal")} hidden={tab !== "terminal"} className="co-live-pane" data-testid="coding-agent-run-terminal"><TerminalApp key={run.id} initialCommand={command} /></div>}
          {tab === "browser" && <div {...tabPanel(base, "browser")} className="co-live-pane" data-testid="coding-agent-browser-preview" data-open="true"><VNCApp viewOnly pasteButton="hidden" /></div>}
        </div>
      </Section>
    </div>
  );
}

/** One run, on its own page: how it stands, what to do about it, what came of it, and the rest folded. */
export default function RunPage({ app, run }: { app: App; run: Run }) {
  const { t, locale } = useT();
  const { c, a, p, older, ask } = app;
  const [task, setTask] = useState(false);
  /** The reason typed so far while the page asks whether to take the run as it is; null while it does not. */
  const [accept, setAccept] = useState<string | null>(null);
  const acceptSays = useId();
  const all = [...c.runs, ...older.older];
  const project = c.projects.find((x) => runBelongsTo(run, x)) ?? null;
  // Its project folder has been removed. The record is kept, so the page has to say so rather than draw a run that belongs nowhere.
  const gone = missingProjectOf(run, c.projects, c.projectsDir);
  const working = isLive(run.status) || run.status === "queued", live = isLive(run.status), settled = isSettled(run.status);
  // A queued run whose next round waits for a free slot worked already.
  const started = run.status !== "draft" && (run.status !== "queued" || run.queued?.round === true);
  // The box goes on only from a run it still lists: over an older one nothing here says it would (Tell.tsx offers a new task).
  const listed = c.runs.some((r) => r.id === run.id);
  // A run that did not finish on its own: the reason goes first. A finished run's refusals fold away.
  const badly = !working && run.status !== "completed" && run.status !== "draft";
  const title = runTitle(t, run, all, 160), own = run.reviewOf || run.acceptanceOf || run.reviewLoopOf;
  const more = !own && run.task.trim() !== title;
  // The rest of a long task, and the files the run was given. A one-line task that was handed nothing opens nothing.
  const whole = more || (hasRunInputs(run.inputs) && !own) ? run.task : null;
  const step = run.progress.length > 0 ? describeStep(t, run.progress[run.progress.length - 1]) : null;
  const far = live ? estimateRunProgress(run, c.now) : null;
  const command = live && run.transcriptPath ? livePreviewCommand({ transcriptPath: run.transcriptPath, sessionId: run.sessionId ?? null, directory: run.worktree?.removed ? null : run.directory, live: true }) : null;
  const report = (run.artifacts ?? []).find((x) => x.kind === "markdown" && x.name === "report.md") ?? (run.artifacts ?? []).find((x) => x.kind === "markdown");
  const models = runModels(run);
  const todos = run.todos ?? [], done = todos.filter((x) => x.status === "completed").length;
  const pr = prWord(t, run), files = run.filesTouched.length, busy = c.busy === run.id, none = t("codingAgent.statNone");
  const reviewedBy = c.runs.find((r) => r.reviewOf === run.id), model = runModelId(run);

  /** The way to another run: a button when it is still on the box, its words alone when it was cleared. */
  const chip = (id: string, label: string, testId: string) => (all.some((r) => r.id === id)
    ? <Button key={testId} small kind="quiet" icon="arrow_forward" onClick={() => p.showRun(id)} testId={testId}>{label}</Button>
    : <span key={testId} className="k-small" data-testid={testId}>{label}</span>);
  const denials = <CodingRunDenials runId={run.id} inputs={run.inputs} denials={run.denials} deniedActions={run.deniedActions} resumable={listed && run.status === "paused"} onAllowed={notifyCodingAgentChanged} onResume={() => void a.resume(run.id)} />;
  const refused = run.permissionDenials > 0 || (run.denials?.length ?? 0) > 0 || (run.deniedActions?.length ?? 0) > 0;
  const stopped = (
    <>
      {run.error && (
        // The device's verdict FIRST, in the reader's language, and only where the record says so; what the tool itself printed stays, one step behind.
        <div data-testid="coding-agent-run-error">
          <Note tone="bad" live={false} title={t("codingAgent.errorTitle")}>
            <div className="co-fold">
              {run.failureKind === "harness_not_ready" && <p data-testid="coding-agent-run-harness-not-ready">{t("codingAgent.harnessNotReadyDetail")}</p>}
              <pre className="co-out">{run.error}</pre>
            </div>
          </Note>
        </div>
      )}
      {/* WHY it is paused, when the answer is not "somebody asked": the allowance does come back, and this says when. */}
      {run.status === "paused" && run.pauseReason?.kind === "allowance" && <Note tone="warn" live={false} icon="hourglass_top" testId="coding-agent-pause-reason">{pauseReasonText(run.pauseReason, t, locale)}</Note>}
      {denials}
    </>
  );
  const summary = (
    <Section title={t("codingAgent.app.result")}><div className="co-in"><CodingRunSummary key={run.id} runId={run.id} report={report?.name ?? null} summary={run.summary} live={live} /></div></Section>
  );
  /** What was checked after it, by the box, by its checker and by GitHub. */
  const verdicts = (
    <>
      <Deliverable run={run} />
      {run.acceptance && (
        <CodingRunAcceptance
          // One editor per run: an unsaved edit of one run's list never reaches another's.
          key={run.id} run={run} checker={all.find((r) => r.id === run.acceptance?.checkerRunId) ?? null} runChip={chip} onSaved={() => { void c.load(); }}
        />
      )}
      {run.finishSteps && <CodingRunFinishSteps record={run.finishSteps} />}
      {/* The box's proof pack: every section, and why one is missing. */}
      {settled && <CodingRunProofPack key={`proof-${run.id}`} runId={run.id} pack={run.proofPack} />}
      <Review run={run} chip={chip} />
      {run.fixRounds?.stop && (
        // Where the cap on fix rounds stopped it (TASK-3448): how many it used, why it stopped, and the three choices.
        <div data-testid="coding-agent-fix-cap" data-source={run.fixRounds.stop.source}>
          <Note tone="warn" live={false} title={t("codingAgent.fixCap.title")}>
            <div className="co-fold">
              <p data-testid="coding-agent-fix-cap-reason">{t(FIX_CAP_REASON_KEYS[run.fixRounds.stop.source], { task: run.fixRounds.stop.taskId ?? "" })}</p>
              <p data-testid="coding-agent-fix-cap-count">{t("codingAgent.fixCap.count", { count: run.fixRounds.stop.rounds, max: run.fixRounds.stop.max })}</p>
              <p data-testid="coding-agent-fix-cap-choices">{t("codingAgent.fixCap.choices")}</p>
            </div>
          </Note>
        </div>
      )}
      {run.ci && <CodingRunCiCard runId={run.id} ci={run.ci} settled={settled && listed} onStarted={a.continued} runChip={(id) => chip(id, id, `coding-agent-ci-fix-chip-${id}`)} />}
    </>
  );

  // One orange button: the way on for a run that is held, else more of the same in the chat.
  const on = !listed ? null : run.status === "paused" || run.status === "gave_up" ? { id: "resume", says: t("codingAgent.resume"), go: () => a.resume(run.id) }
    : run.status === "draft" ? { id: "start", says: t("codingAgent.startDraft"), go: () => a.start(run.id) }
      // For a failure the session can take, a ceiling; any other failed run offers nothing here.
      : run.status === "failed" && run.resumable === true ? { id: "continue", says: t("codingAgent.continueRun"), go: () => a.continueRun(run.id) } : null;
  const controls = (
    <div data-testid="coding-agent-run-actions">
      <Buttons>
        {on && <Button kind="main" icon="play_arrow" busy={busy} onClick={() => void on.go()} testId={`coding-agent-${on.id}-${run.id}`}>{on.says}</Button>}
        {run.status === "gave_up" && run.acceptance?.state === "failed" && <Button icon="task_alt" busy={busy} onClick={() => setAccept("")} testId={`coding-agent-accept-${run.id}`}>{t("codingAgent.accept")}</Button>}
        {!working && ask && project && <Button kind={on ? "key" : "main"} icon="chat" onClick={() => ask({ project: project.directory })} testId="coding-agent-run-continue-chat">{t("codingAgent.continueInChat")}</Button>}
        {run.status === "running" && <Button icon="pause" busy={busy} onClick={() => void a.pause(run.id)} testId={`coding-agent-pause-${run.id}`}>{t("codingAgent.pause")}</Button>}
        {run.status === "queued" && <Button icon="close" busy={busy} onClick={() => void a.cancel(run.id)} testId={`coding-agent-cancel-queued-${run.id}`} aria-label={t("codingAgent.app.cancelNamed", { task: title })}>{t("codingAgent.cancelQueued")}</Button>}
        {/* Stop belongs to a run that can still change: a live one it ends, a paused one it closes the book on; a draft offers Discard. */}
        {listed && isHeld(run.status) && run.status !== "gave_up" && run.status !== "queued" && (run.status === "draft"
          ? <Button icon="delete" busy={busy} onClick={() => void a.discard(run.id)} testId={`coding-agent-discard-${run.id}`}>{t("codingAgent.discardDraft")}</Button>
          : <Button icon="stop_circle" busy={busy} onClick={() => void a.stop(run.id)} testId={`coding-agent-stop-${run.id}`}>{t("codingAgent.stop")}</Button>)}
        {c.github?.connected && run.commit && <Button kind="quiet" icon="cloud_upload" busy={c.busy === `backup-${run.id}`} onClick={() => void a.backup({ projectId: run.projectId, directory: run.directory }, run.id)} testId={`coding-agent-backup-${run.id}`}>{t(c.busy === `backup-${run.id}` ? "codingAgent.backupBusy" : "codingAgent.backup")}</Button>}
        {/* The exact session of a run that has STOPPED; a live one is on this page already. */}
        {command && <Button kind="quiet" icon="terminal" onClick={() => a.openInTerminal(run)} testId="coding-agent-run-terminal-open">{t("codingAgent.livePreviewOpenApp")}</Button>}
        {!command && Boolean(run.sessionId) && run.status !== "running" && <Button kind="quiet" icon="terminal" onClick={() => a.openInTerminal(run)} testId={`coding-agent-terminal-${run.id}`}>{t("codingAgent.openResume")}</Button>}
      </Buttons>
      <Dialog
        open={accept !== null} title={t("codingAgent.accept")} describedBy={acceptSays} onClose={() => setAccept(null)} testId="coding-agent-accept-dialog"
        actions={<><Button onClick={() => setAccept(null)}>{t("cancel")}</Button><Button kind="main" onClick={() => { setAccept(null); void a.accept(run.id, accept ?? ""); }} testId="coding-agent-accept-confirm">{t("codingAgent.accept")}</Button></>}
      >
        <p id={acceptSays}>{t("codingAgent.acceptAbout")}</p>
        <Field label={t("codingAgent.acceptReason")} value={accept ?? ""} maxLength={MAX_EVIDENCE_CHARS} onChange={(e) => setAccept(e.target.value)} testId="coding-agent-accept-reason" />
      </Dialog>
    </div>
  );
  const relations = [
    run.team && <Button key="team" small kind="quiet" icon="groups" onClick={() => p.showTeam(run.team!.id)} title={run.team.id} testId="coding-agent-run-team" data-team-id={run.team.id}>{teamRole(t, run.team)}</Button>,
    run.reviewOf && chip(run.reviewOf, t("codingAgent.app.openAbout"), "coding-agent-review-of"),
    run.acceptanceOf && chip(run.acceptanceOf, t("codingAgent.app.openAbout"), "coding-agent-acceptance-of"),
    run.reviewLoopOf && chip(run.reviewLoopOf, run.reviewRound ? t("codingAgent.app.openAboutRound", { round: run.reviewRound }) : t("codingAgent.app.openAbout"), "coding-agent-review-loop-of"),
    reviewedBy && chip(reviewedBy.id, t("codingAgent.app.openLook"), "coding-agent-reviewed-by"),
  ].filter(Boolean);

  return (
    <div className="co-page" data-testid="coding-agent-run-page" data-run-id={run.id} data-live={working ? "true" : "false"}>
      <header className="co-run-head" data-testid="coding-agent-run-head">
        <div className="co-tags">
          <RunStatus run={run} testId="coding-agent-run-status" />
          {pr && (run.pr?.url
            ? <a className="k-link" href={run.pr.url} target="_blank" rel="noreferrer" title={run.pr.detail ?? undefined} data-testid={`coding-agent-pr-${run.id}`}><Tag tone={pr.tone}>{pr.says}</Tag></a>
            : <span data-testid={`coding-agent-pr-${run.id}`}><Tag tone={pr.tone}>{pr.says}</Tag></span>)}
        </div>
        <h2 className="k-title co-clamp" data-testid="coding-agent-run-title">{title}</h2>
        {run.subtitle && !own && <p className="co-about" data-testid="coding-agent-run-subtitle">{run.subtitle}</p>}
        <p className="k-small">
          {project && <><button type="button" className="k-link co-plainlink" onClick={() => p.showProject(project.directory)} data-testid="coding-agent-crumb-project">{project.name}</button> · </>}
          {t(run.source === "owner" ? "codingAgent.startedByOwner" : "codingAgent.startedByAgent")} · {timeAgo(run.startedAt, t)}
          {started && (model || run.effort) && <> · <ModelName ids={model ? [model] : []} run={run} testId="coding-agent-run-model" /></>}
        </p>
        {(whole || relations.length > 0) && (
          <div className="co-refs">
            {whole && <Button small kind="quiet" icon="open_in_full" onClick={() => setTask(true)} testId="coding-agent-run-task-open">{t("codingAgent.fullTask")}</Button>}
            {relations}
          </div>
        )}
      </header>
      {whole && task && <CodingTaskDialog title={title} task={whole} runId={run.id} inputs={run.inputs} onClose={() => setTask(false)} />}
      {!project && gone && <Note live={false} icon="folder_off" testId="coding-agent-run-project-gone">{t("codingAgent.delete.projectGone", { folder: gone })}</Note>}
      {/* Why its pull request waits for the owner, in the record's own words, where it has no page to read it on. */}
      {run.pr && run.pr.phase !== "failed" && !run.pr.url && run.pr.detail && <Note tone="warn" live={false} testId={`coding-agent-pr-detail-${run.id}`}>{run.pr.detail}</Note>}

      {badly && stopped}
      {working && (
        <Section>
          <div className="co-now" data-testid="coding-agent-run-now">
            <p><strong>{t("codingAgent.diagram.now")}:</strong> <span data-testid="coding-agent-run-now-step">{step ? <>{step.label}{step.detail && <span className="co-dim"> · {step.detail}</span>}</> : t(run.status === "queued" ? "codingAgent.statusQueued" : "codingAgent.diagram.nothingYet")}</span></p>
            {live && <div data-testid={`coding-agent-progress-${run.id}`}><Working percent={far?.fraction == null ? null : far.fraction * 100} label={t("codingAgent.chatWorking")} /></div>}
            {far?.etaMs != null && <p className="k-small">{t("codingAgent.app.left", { time: aboutLeft(far.etaMs, locale) })}</p>}
          </div>
        </Section>
      )}
      {controls}
      <Tell app={app} run={run} />
      {working && stopped}
      {/* Whatever it started that still runs: an app that serves itself is meant to stay up, so the box says so, and the owner ends it.
          Only once the run is OVER: a paused one carries on against what it left. */}
      {run.leftover && settled && <Note live={false} icon="bolt" testId="coding-agent-run-leftover" action={<Button small busy={busy} onClick={() => void a.kill(run.id)} testId={`coding-agent-kill-${run.id}`}>{t("codingAgent.killLeftover")}</Button>}>{t("codingAgent.leftoverRunning")}</Note>}
      {/* Who works on it, who looks at it after, and why so: before it starts, while it works, and after. */}
      <RunAgentsDiagram run={run} runs={all} listed={c.runs} onOpenRun={p.showRun} onChanged={() => { void c.load(); }} refreshKey={c.runs} />
      {!working && summary}
      {!working && verdicts}
      {!working && <Changed app={app} run={run} />}
      {live && <Live run={run} command={command} />}
      {/* A live run that already carries a closing message: one resumed over a settled session. */}
      {working && (run.summary || report) && summary}
      {todos.length > 0 && (
        <Fold icon="checklist" open={working} key={working ? "plan-open" : "plan"} keep title={t("codingAgent.planTitle")} about={t("codingAgent.app.parts", { done, total: todos.length })} testId="coding-agent-run-plan">
          <ul className="co-plan">
            {todos.map((item, i) => (
              <li key={i} data-is={item.status}>
                <Icon name={item.status === "completed" ? "check_circle" : item.status === "in_progress" ? "radio_button_checked" : "radio_button_unchecked"} />
                <span>{item.status === "in_progress" && item.activeForm ? item.activeForm : (item.content ?? "")}</span>
              </li>
            ))}
          </ul>
        </Fold>
      )}
      {working && verdicts}
      <Evidence key={run.id} run={run} />
      {!working && <CodingRunTimeline lines={run.progress} times={run.progressAt?.length === run.progress.length ? run.progressAt : []} startedAt={run.startedAt} live={false} folded provider={run.provider} modelRole={run.modelRole} />}
      {/* What is looked up once rather than watched, and what a finished run was refused on its way. */}
      <Fold keep icon="tune" title={t("codingAgent.app.technical")} about={t("codingAgent.app.technicalAbout")} testId="coding-agent-run-more">
        <div className="co-page">
          <div data-testid="coding-agent-run-figures">
            <Facts facts={[
              // The CLI reports its turns with its final result: a live run's 0 is no count yet, not a count.
              { id: "steps", name: t("codingAgent.statSteps"), says: <span data-testid="coding-agent-stat-steps">{started && turnsKnown(run) ? (run.maxTurns ? `${run.numTurns} / ${run.maxTurns}` : run.numTurns) : none}</span> },
              { id: "files", name: t("codingAgent.statFiles"), says: <span data-testid="coding-agent-stat-files">{files > 0 ? files : none}</span> },
              { id: "time", name: t("codingAgent.statDuration"), says: started ? duration(run, locale) : none },
              { id: "tokens", name: t("codingAgent.statTokens"), says: (run.tokensUsed ?? 0) > 0 ? <AnimatedNumber value={run.tokensUsed ?? 0} format={tokens} testId="coding-agent-stat-tokens" /> : none },
            ]} />
          </div>
          <dl className="co-facts">
            {/* What it ASKED for beside what answered, only when they differ: on ClawBox AI the plan picks the model. */}
            <dt>{t("codingAgent.statModels")}</dt>
            <dd data-testid="coding-agent-stat-models">
              <span className="k-mono">{models?.main ?? none}</span>
              {models && models.others.length > 0 && <span className="k-small co-line2" data-testid="coding-agent-stat-other-models">{(run.subagentsTotal ?? 0) > 0 ? `${t("codingAgent.statHelpers")}: ` : "+ "}{models.others.join(" + ")}</span>}
              {run.requestedModel && run.modelsUsed?.length && !run.modelsUsed.includes(run.requestedModel) ? <span className="k-small"> ({run.requestedModel})</span> : null}
              {run.provider && <span className="k-small co-line2" data-testid="coding-agent-run-provider">{run.modelRole ? t("codingAgent.runModelViaRole", { provider: t(CODING_PROVIDER_NAME_KEY[run.provider]), role: t(`codingAgent.modelRole.${run.modelRole}`) }) : t("codingAgent.runProvider", { provider: t(CODING_PROVIDER_NAME_KEY[run.provider]) })}</span>}
            </dd>
            {started && run.effort && <><dt>{t("codingAgent.effortLabel")}</dt><dd>{t(`codingAgent.effort.${run.effort}`)}</dd></>}
            {(run.thinkingTokens ?? 0) > 0 && <><dt>{t("codingAgent.app.thinking")}</dt><dd>{t("codingAgent.thinking", { n: run.thinkingTokens ?? 0 })}</dd></>}
            <dt>{t("codingAgent.statCommit")}</dt><dd className="k-mono" data-testid="coding-agent-stat-commit">{run.commit ?? none}</dd>
            {/* Only when something WAS refused: a zero is a figure nobody has ever acted on. */}
            {run.permissionDenials > 0 && <><dt>{t("codingAgent.deniedTitle")}</dt><dd data-testid="coding-agent-stat-denied">{run.permissionDenials}</dd></>}
            <dt>{t("codingAgent.runIdLabel")}</dt>
            <dd className="co-id"><span className="k-mono" data-testid="coding-agent-run-id">{run.id}</span> <CopyButton text={run.id} label={t("codingAgent.copyId")} done={t("codingAgent.copied")} /></dd>
          </dl>
        </div>
      </Fold>
      {!badly && !working && refused && denials}
    </div>
  );
}
