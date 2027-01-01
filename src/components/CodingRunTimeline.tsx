"use client";

/**
 * A run's steps as a timeline — the chat card's "Live work" list, on the
 * run's own page above the summary. Each progress line the runner recorded
 * becomes a chip of the same kind the chat draws: a tool the run called, a
 * file it wrote or read, a command it ran, or a line of its own words. The
 * words for a step come from the same `codingAgent.chat*` strings the chat
 * uses, so the two surfaces never disagree about what "Screenshot" is
 * called.
 *
 * Lives beside the chat card rather than inside it: the card is inline
 * styles for a floating panel, this is a card in the app's own vocabulary.
 */

import { useEffect, useRef } from "react";
import { useState, useSyncExternalStore } from "react";
import { describeProgressLine, type ProgressDescription, type ProgressLabelKey } from "@/lib/coding-agent-progress";
import { useT } from "@/lib/i18n";
import { CODING_PROVIDER_NAME_KEY, isCodingProvider, type CodingProvider } from "@/lib/coding-provider";
import { MODEL_ROLES, type ModelRole } from "@/lib/coding-role-models";
import { codingModelName } from "@/lib/coding-model-names";
import { Fold, Icon, Section } from "./kit";

/**
 * The owner's word for each kind of step — one key per ProgressLabelKey.
 *
 * The tool chips (the first nine) share the chat card's `codingAgent.chat*`
 * strings so the two surfaces cannot disagree about what "Screenshot" is
 * called. The rest are the runner's OWN sentences (RUNNER_STEP in
 * coding-agent-progress.ts), which used to reach this list as the English the
 * runner wrote: a German run page read "Started with deepseek-v4-flash[1m]" and
 * "Automatic review pass of run-xyz" between properly translated chips.
 */
const STEP_KEY: Record<ProgressLabelKey, string> = {
  screenshot: "codingAgent.chatScreenshot",
  lookingAtPage: "codingAgent.chatLookingAtPage",
  openingPage: "codingAgent.chatOpeningPage",
  drivingPage: "codingAgent.chatDrivingPage",
  closingPage: "codingAgent.chatClosingPage",
  write: "codingAgent.chatWrite",
  edit: "codingAgent.chatEdit",
  read: "codingAgent.chatRead",
  plan: "codingAgent.chatPlan",
  started: "codingAgent.stepStarted",
  startedWith: "codingAgent.stepStartedWith",
  continuing: "codingAgent.stepContinuing",
  thinking: "codingAgent.stepThinking",
  subagentStarted: "codingAgent.stepSubagentStarted",
  subagentFinished: "codingAgent.stepSubagentFinished",
  subagentRefused: "codingAgent.stepSubagentRefused",
  workflowStarted: "codingAgent.stepWorkflowStarted",
  workflowFinished: "codingAgent.stepWorkflowFinished",
  workflowRefused: "codingAgent.stepWorkflowRefused",
  // The run page, the sidebar and the breadcrumb already name a review pass
  // with this key; a second string for the same sentence would drift.
  reviewPass: "codingAgent.reviewPassTitle",
  reviewLoopTurn: "codingAgent.stepReviewLoopTurn",
  reviewLoopRound: "codingAgent.stepReviewLoopRound",
  reviewRound: "codingAgent.stepReviewRound",
  resuming: "codingAgent.stepResuming",
  reattached: "codingAgent.stepReattached",
  outputUnread: "codingAgent.stepOutputUnread",
  startingFresh: "codingAgent.stepStartingFresh",
  startingFreshSecrets: "codingAgent.stepStartingFreshSecrets",
  noRepository: "codingAgent.stepNoRepository",
  notRepositoryRoot: "codingAgent.stepNotRepositoryRoot",
  worktree: "codingAgent.stepWorktree",
  worktreeMerged: "codingAgent.stepWorktreeMerged",
  worktreeRemoved: "codingAgent.stepWorktreeRemoved",
  worktreeKept: "codingAgent.stepWorktreeKept",
  worktreeParked: "codingAgent.stepWorktreeParked",
  evidencePruned: "codingAgent.stepEvidencePruned",
  workingOnBranch: "codingAgent.stepWorkingOnBranch",
  noPullRequest: "codingAgent.stepNoPullRequest",
  committed: "codingAgent.stepCommitted",
  committedNewRepository: "codingAgent.stepCommittedNewRepository",
  committedByRun: "codingAgent.stepCommittedByRun",
  notCommitted: "codingAgent.stepNotCommitted",
  faviconCommitted: "codingAgent.stepFaviconCommitted",
  pullRequestOpened: "codingAgent.stepPullRequestOpened",
  pullRequestAdopted: "codingAgent.stepPullRequestAdopted",
  merged: "codingAgent.stepMerged",
  notMerged: "codingAgent.stepNotMerged",
  autoMergeOn: "codingAgent.stepAutoMergeOn",
  autoMergeOff: "codingAgent.stepAutoMergeOff",
  onDesktop: "codingAgent.stepOnDesktop",
  notOnDesktop: "codingAgent.stepNotOnDesktop",
  providerSilent: "codingAgent.stepProviderSilent",
  paused: "codingAgent.stepPaused",
  finished: "codingAgent.stepFinished",
  stopRequested: "codingAgent.stepStopRequested",
  pauseRequested: "codingAgent.stepPauseRequested",
  resumedByOwner: "codingAgent.stepResumedByOwner",
  drafted: "codingAgent.stepDrafted",
  queued: "codingAgent.stepQueued",
  startedFromQueue: "codingAgent.stepStartedFromQueue",
  queueCanceled: "codingAgent.stepQueueCanceled",
  ciFailed: "codingAgent.stepCiFailed",
  ciFix: "codingAgent.stepCiFix",
  startedFromDraft: "codingAgent.stepStartedFromDraft",
  leftoverRunning: "codingAgent.stepLeftoverRunning",
  endedLeftovers: "codingAgent.stepEndedLeftovers",
  ownerEndedLeftovers: "codingAgent.stepOwnerEndedLeftovers",
  deliverableMet: "codingAgent.stepDeliverableMet",
  deliverableMissing: "codingAgent.stepDeliverableMissing",
  acceptanceDrafted: "codingAgent.stepAcceptanceDrafted",
  acceptanceDraftRefused: "codingAgent.stepAcceptanceDraftRefused",
  acceptanceSetByOwner: "codingAgent.stepAcceptanceSetByOwner",
  acceptanceSetByAssistant: "codingAgent.stepAcceptanceSetByAssistant",
  acceptanceChecking: "codingAgent.stepAcceptanceChecking",
  acceptanceCheckerOf: "codingAgent.stepAcceptanceCheckerOf",
  acceptancePassed: "codingAgent.stepAcceptancePassed",
  acceptanceFailed: "codingAgent.stepAcceptanceFailed",
  acceptanceFixRound: "codingAgent.stepAcceptanceFixRound",
  acceptanceUnchecked: "codingAgent.stepAcceptanceUnchecked",
  acceptanceBelowSize: "codingAgent.stepAcceptanceBelowSize",
  acceptanceDraftRound: "codingAgent.stepAcceptanceDraftRound",
  acceptedByOwner: "codingAgent.stepAcceptedByOwner",
  acceptedByAssistant: "codingAgent.stepAcceptedByAssistant",
  finishStepsWaiting: "codingAgent.stepFinishStepsWaiting",
  finishStepsStarted: "codingAgent.stepFinishStepsStarted",
  finishStepPassed: "codingAgent.stepFinishStepPassed",
  finishStepFailed: "codingAgent.stepFinishStepFailed",
  finishStepNotJudged: "codingAgent.stepFinishStepNotJudged",
  finishStepSkipped: "codingAgent.stepFinishStepSkipped",
  finishStepsPassed: "codingAgent.stepFinishStepsPassed",
  finishStepsFailed: "codingAgent.stepFinishStepsFailed",
  droppedSteps: "codingAgent.stepDropped",
  secretsInjected: "codingAgent.stepSecretsInjected",
  secretsUnreadable: "codingAgent.stepSecretsUnreadable",
  mcpServers: "codingAgent.stepMcpServers",
  mcpServersMissing: "codingAgent.stepMcpServersMissing",
  anthropicAccount: "codingAgent.stepAnthropicAccount",
  accountSwitched: "codingAgent.stepAccountSwitched",
  accountRefused: "codingAgent.stepAccountRefused",
  accountMoved: "codingAgent.stepAccountMoved",
  accountsWaiting: "codingAgent.stepAccountsWaiting",
  resumedAfterLimit: "codingAgent.stepResumedAfterLimit",
  usageLimitContinuing: "codingAgent.stepUsageLimitContinuing",
  usageLimitGrace: "codingAgent.stepUsageLimitGrace",
  contextCompacted: "codingAgent.stepContextCompacted",
  contextCompactedUnsized: "codingAgent.stepContextCompactedUnsized",
  teamMessageToRun: "codingAgent.stepTeamMessageToRun",
  teamMessageToLead: "codingAgent.stepTeamMessageToLead",
  messageMidTurn: "codingAgent.stepMessageMidTurn",
  messageToRun: "codingAgent.stepMessageToRun",
  teamMessageToAssistant: "codingAgent.stepTeamMessageToAssistant",
  runMessageToAssistant: "codingAgent.stepRunMessageToAssistant",
};

/**
 * "Finished: completed" — the status word is the runner's, and the run's own
 * chip already says it in the owner's language. The same statuses as
 * RUN_STATUSES; anything else is shown as the runner wrote it.
 */
const STATUS_KEY: Record<string, string> = {
  running: "codingAgent.statusRunning",
  completed: "codingAgent.statusCompleted",
  failed: "codingAgent.statusFailed",
  stopped: "codingAgent.statusStopped",
  paused: "codingAgent.statusPaused",
  draft: "codingAgent.statusDraft",
  queued: "codingAgent.statusQueued",
  finishing: "codingAgent.statusFinishing",
  // The wire format's own snake_case; the catalogue key is camelCase, the way
  // `reviewState.needsOwner` is — translations.test.ts forbids an underscore.
  gave_up: "codingAgent.statusGaveUp",
};

type Translate = (key: string, params?: Record<string, string | number>) => string;

/**
 * A translated string with an English floor.
 *
 * `t` answers the KEY itself for a string the pack has not got, and these
 * keys reach a box whose locale file may predate them (an older pack, or a
 * translations chunk that failed to load while the box was offline). A raw
 * "codingAgent.stepCommitted" on the timeline would be worse than the
 * English the runner wrote, so a missing key falls back to `step.label` —
 * the same sentence, already filled in.
 */
function word(t: Translate, key: string, english: string, params?: Record<string, string | number>): string {
  const said = t(key, params);
  return said === key ? english : said;
}

/**
 * What the run was started ON, from its record rather than its feed: the
 * account that paid and, on a team, the role its model was chosen for. The
 * runner's "Started with <model>" line names the model alone, and it is frozen
 * (runs on disk carry it), so the rest comes from the record beside it.
 */
export interface StartedOn {
  provider?: CodingProvider | null;
  modelRole?: ModelRole | null;
}

/**
 * The first step as "Started with Sonnet 5 on Anthropic (Reviewer)" — or
 * null where the record cannot say more than the line does (no provider on a
 * record from before the field), and the plain step label stands.
 */
function startedOnLabel(t: Translate, step: ProgressDescription, on: StartedOn | undefined): string | null {
  if (step.labelKey !== "startedWith" && step.labelKey !== "started") return null;
  if (!on?.provider || !isCodingProvider(on.provider)) return null;
  const provider = t(CODING_PROVIDER_NAME_KEY[on.provider]);
  const role = on.modelRole && (MODEL_ROLES as readonly string[]).includes(on.modelRole) ? t(`codingAgent.modelRole.${on.modelRole}`) : null;
  if (step.labelKey === "started") {
    return role
      ? word(t, "codingAgent.stepStartedOnRole", step.label, { provider, role })
      : word(t, "codingAgent.stepStartedOn", step.label, { provider });
  }
  const model = codingModelName(String(step.params?.model ?? ""));
  return role
    ? word(t, "codingAgent.stepStartedWithRole", step.label, { model, provider, role })
    : word(t, "codingAgent.stepStartedWithOn", step.label, { model, provider });
}

/** A step's chip text in the owner's language. */
function stepLabel(t: Translate, step: ProgressDescription, on?: StartedOn): string {
  if (!step.labelKey) return step.label;
  const started = startedOnLabel(t, step, on);
  if (started !== null) return started;
  const params = step.params && step.params.status !== undefined
    // The status word is a run status, and the app already has all six.
    ? { ...step.params, status: word(t, STATUS_KEY[String(step.params.status)] ?? "", String(step.params.status)) }
    : step.params;
  return word(t, STEP_KEY[step.labelKey], step.label, params);
}

function stepDetail(t: Translate, step: ProgressDescription): string | undefined {
  return step.counts ? `${step.counts.done}/${step.counts.total} ${t("codingAgent.chatDone")}` : step.detail;
}

/**
 * One progress line as the timeline words it — its glyph, its kind, the chip's
 * text and the detail beside it — for a surface that shows a single step
 * outside the timeline (the agent diagram's "Now"), so the two never disagree.
 */
export function describeStep(t: Translate, line: string): { icon: string; kind: ProgressDescription["kind"]; label: string; detail: string | null } {
  const step = describeProgressLine(line);
  return { icon: step.icon, kind: step.kind, label: stepLabel(t, step), detail: stepDetail(t, step) ?? null };
}

interface Props {
  /** The runner's progress lines, oldest first. */
  lines: string[];
  /** When each line happened, one for one with `lines`; empty when the record predates the times. */
  times?: number[];
  /** When the run started — the "+3m 12s" a step's clock time carries in its title. */
  startedAt?: number;
  /** The run is still going: the newest step is the one happening now. */
  live: boolean;
  /** Inside a card that has its own heading (the live card's tab): the steps alone. */
  embedded?: boolean;
  /** A settled run's log: folded to its heading, opened on a click. */
  folded?: boolean;
  /** The account the run is on — its first step says so beside the model. Absent on a record from before the field. */
  provider?: CodingProvider | null;
  /** On a team run: the role its model was chosen for (coding-role-models.ts). Null for a solo run. */
  modelRole?: ModelRole | null;
  testId?: string;
}

/** A store that never changes: the one `useSyncExternalStore` needs to tell "hydrated" from "server". */
const subscribeNever = () => () => {};

/**
 * The clock, before the browser has said which zone it is in.
 *
 * A log's column never moves, so the un-hydrated pass reserves the same eight
 * monospace characters the real time will take rather than collapsing the row
 * and jumping it a frame later.
 */
const CLOCK_PENDING = "--:--:--";

/**
 * A step's wall clock, the way a log prints one: 24-hour HH:MM:SS in the
 * browser's own zone, never the 12-hour form some locales default to — these
 * rows are read as a column, and "8:04:11 PM" beside "11:59:02 AM" does not
 * line up or sort by eye.
 */
const CLOCK_FORMAT: Intl.DateTimeFormatOptions = { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" };

/** "+3m 12s" — a step's distance from the run's start. */
function sinceStart(at: number, startedAt: number): string {
  const sec = Math.max(0, Math.round((at - startedAt) / 1000));
  if (sec < 60) return `+${sec}s`;
  const m = Math.floor(sec / 60);
  return `+${m}m ${sec - m * 60}s`;
}

export default function CodingRunTimeline({ lines, times = [], startedAt, live, embedded = false, folded = false, provider, modelRole, testId = "coding-agent-run-activity" }: Props) {
  const { t } = useT();
  const list = useRef<HTMLOListElement>(null);
  // Hydrated or not — every hook before the early return below.
  const hydrated = useSyncExternalStore(subscribeNever, () => true, () => false);
  // Steps the owner opened: the whole line, its clock time and its kind,
  // where the row shows a chip. Keyed by index and line so a re-render
  // with new lines keeps the ones already open.
  const [open, setOpen] = useState<Set<string>>(() => new Set());
  const toggle = (key: string) => setOpen((prev) => {
    const next = new Set(prev);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    return next;
  });
  // A live run adds to the bottom: keep the newest step on screen.
  useEffect(() => {
    if (live && list.current) list.current.scrollTop = list.current.scrollHeight;
  }, [live, lines.length]);
  if (lines.length === 0) return null;
  const timed = times.length === lines.length;
  // The clock time is the BROWSER's — its zone — so it is formatted only once
  // hydrated; the server, which may pre-render this, would say a different
  // time and the markup would not match. The "+3m 12s" the row carries in its
  // title is arithmetic and stable on both.
  const clockOf = (i: number) => (timed && hydrated ? new Date(times[i]).toLocaleTimeString([], CLOCK_FORMAT) : null);
  const when = (i: number) => {
    if (!timed) return null;
    const clock = clockOf(i);
    const since = startedAt !== undefined ? sinceStart(times[i], startedAt) : null;
    return [clock, since].filter(Boolean).join(" · ") || null;
  };
  const label = (step: ProgressDescription) => stepLabel(t, step, { provider, modelRole });
  const detail = (step: ProgressDescription) => stepDetail(t, step);
  // Oldest first, the newest at the bottom where a live run adds to it; capped
  // in height so a long run stays a card, and scrolled to its end so the step
  // happening now is the one on screen.
  const steps = (
    <ol ref={list} className="co-steps-list" data-testid={`${testId}-steps`}>
      {lines.map((line, i) => {
        const step = describeProgressLine(line);
        const current = live && i === lines.length - 1;
        const key = `${i}:${line}`;
        const expanded = open.has(key);
        // Drawn in full, wrapped, when it is the step happening now or the owner opened it; otherwise one line.
        const full = current || expanded;
        return (
          <li key={key} data-kind={step.kind} data-at={timed ? times[i] : undefined} data-expanded={expanded || undefined} data-full={full || undefined} aria-current={current ? "step" : undefined}>
            <button type="button" className="co-step" onClick={() => toggle(key)} aria-expanded={expanded} title={when(i) ?? undefined} data-testid={`${testId}-step`}>
              <Icon name={step.icon} />
              {/* Opened or happening now, a plain message is drawn whole, but a KEYED line is the runner's own sentence, and its raw
                  English is exactly what this list exists to stop showing. The whole line is in the detail below. */}
              <span className="co-step-says">{full && step.kind === "text" && !step.labelKey ? line : label(step)}{detail(step) && <span className={step.kind === "text" ? "co-dim" : "co-dim k-mono"}> {detail(step)}</span>}</span>
              {timed && (
                // The wall clock, the way a log reads: "when did this happen" is a time of day. How far into the run it was is its title,
                // and spelled out beside the clock when the step is opened.
                <time dateTime={new Date(times[i]).toISOString()} title={startedAt !== undefined ? sinceStart(times[i], startedAt) : undefined} data-testid={`${testId}-time`}>{clockOf(i) ?? CLOCK_PENDING}</time>
              )}
            </button>
            {expanded && (
              <dl className="co-step-more" data-testid={`${testId}-detail`}>
                {timed && <><dt>{t("codingAgent.stepWhen")}</dt><dd>{when(i)}</dd></>}
                <dt>{t("codingAgent.stepKind")}</dt><dd>{t(`codingAgent.stepKind.${step.kind}`)}</dd>
                <dt>{t("codingAgent.stepLine")}</dt><dd className="k-mono">{line}</dd>
              </dl>
            )}
          </li>
        );
      })}
    </ol>
  );
  return (
    <div data-testid={testId} data-live={live || undefined} data-folded={folded || undefined}>
      {embedded ? steps
        // The steps stay in the DOM of a folded log, for a reader that wants them.
        : folded ? <Fold keep icon="timeline" title={t("codingAgent.timelineTitle")} about={t("codingAgent.app.steps", { n: lines.length })} buttonTestId={`${testId}-open`}>{steps}</Fold>
          : <Section title={t("codingAgent.timelineTitle")}>{steps}</Section>}
    </div>
  );
}
