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
import { CARD_SURFACE, SECTION_LABEL } from "./coding-agent-ui";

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

/** The chat card's chip tones, as the app's classes. */
const TONE: Record<ProgressDescription["kind"], string> = {
  tool: "bg-sky-400/[0.14] text-sky-200",
  file: "bg-emerald-400/[0.12] text-emerald-200",
  command: "bg-black/40 text-white/75 font-mono",
  text: "bg-transparent text-[var(--text-muted)] !px-0",
};

interface Props {
  /** The runner's progress lines, oldest first. */
  lines: string[];
  /** When each line happened, one for one with `lines`; empty when the record predates the times. */
  times?: number[];
  /** When the run started — the "+3m 12s" a step's clock time carries in its title. */
  startedAt?: number;
  /** The run is still going: the newest step is the one happening now. */
  live: boolean;
  /** While live: the chat card's "Coding agent working" line — the dots alone; the figures are the rail's. */
  working?: { label: string; busy: string };
  /** Inside another card (the live card's Timeline tab): no card of its own. */
  embedded?: boolean;
  /** A settled run's log: a card folded to its heading, opened on a click. */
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

export default function CodingRunTimeline({ lines, times = [], startedAt, live, working, embedded = false, folded = false, provider, modelRole, testId = "coding-agent-run-activity" }: Props) {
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
  if (lines.length === 0 && !working) return null;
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
  // Folded, the card is a <details> and its heading the <summary>: one
  // heading either way, and the steps stay in the DOM for a reader that
  // wants them (a closed <details> keeps its children mounted).
  const Card = folded ? "details" : "div";
  const Heading = folded ? "summary" : "p";
  return (
    <Card className={embedded ? "" : `mt-3 ${CARD_SURFACE} px-4 py-3`} data-testid={testId} data-live={live || undefined} data-folded={folded || undefined}>
      <Heading className={`${SECTION_LABEL}${folded ? " cursor-pointer list-none" : ""}`}>
        {t("codingAgent.timelineTitle")}
        <span className="rounded-full bg-white/[0.06] px-1.5 py-0.5 text-[10px] font-semibold leading-none text-[var(--text-secondary)]">{lines.length}</span>
        {live && working && (
          // The chat card's own sign of life. No figures beside it: the
          // rail's tiles are the one home of the tokens and the clock.
          <span className="ml-auto normal-case tracking-normal font-normal text-[11px] text-amber-300 inline-flex items-center gap-2" data-testid="coding-agent-run-working">
            <span className="inline-flex items-center gap-1.5">
              {working.label}
              <span className="coding-agent-working" role="img" aria-label={working.busy} title={working.busy}>
                <span className="coding-agent-working-dot" />
                <span className="coding-agent-working-dot" style={{ animationDelay: "0.15s" }} />
                <span className="coding-agent-working-dot" style={{ animationDelay: "0.3s" }} />
              </span>
            </span>
          </span>
        )}
        {live && !working && <span className="w-1.5 h-1.5 rounded-full bg-amber-400 animate-pulse" aria-hidden="true" />}
      </Heading>
      {/* Oldest first, the newest at the bottom where a live run adds to it;
          capped in height so a long run stays a card, and scrolled to its end
          so the step happening now is the one on screen. */}
      <ol ref={list} className="mt-2 flex flex-col gap-1 max-h-80 overflow-y-auto" data-testid={`${testId}-steps`}>
        {lines.map((line, i) => {
          const step = describeProgressLine(line);
          const current = live && i === lines.length - 1;
          const key = `${i}:${line}`;
          const expanded = open.has(key);
          // Drawn in full — the whole line, wrapped — when it is the step
          // happening now or the owner opened it; otherwise a chip on one line.
          const full = current || expanded;
          return (
            <li
              key={key}
              className="flex flex-col min-w-0"
              data-kind={step.kind}
              data-at={timed ? times[i] : undefined}
              data-expanded={expanded || undefined}
              aria-current={current ? "step" : undefined}
            >
              <button
                type="button"
                onClick={() => toggle(key)}
                aria-expanded={expanded}
                title={when(i) ?? undefined}
                className="flex items-center gap-2 min-w-0 w-full text-left rounded-md hover:bg-white/[0.04]"
                data-testid={`${testId}-step`}
              >
                <span
                  className={`inline-flex ${full ? "items-start" : "items-center"} gap-1 max-w-full rounded-md px-1.5 py-px text-[11px] leading-4 ${TONE[step.kind]} ${current ? "ring-1 ring-amber-400/40" : ""}`}
                >
                  <span className="material-symbols-rounded shrink-0" style={{ fontSize: 13 }} aria-hidden="true">{step.icon}</span>
                  {/* Opened or happening now, a plain message is drawn whole —
                      but a KEYED line is the runner's own sentence, and its
                      raw English is exactly what this card exists to stop
                      showing. The whole line is in the detail panel below. */}
                  <span className={full ? "whitespace-normal break-words" : "truncate"}>{full && step.kind === "text" && !step.labelKey ? line : label(step)}</span>
                  {detail(step) && <span className={`opacity-75 ${full ? "whitespace-normal break-all" : "truncate"}`}>{detail(step)}</span>}
                </span>
                {timed && (
                  // The wall clock, the way a log reads: "when did this
                  // happen" is a time of day, not a distance from a start the
                  // owner has to hold in their head. How far into the run it
                  // was is still there — as the cell's own title, and spelled
                  // out beside the clock when the step is opened.
                  <time
                    dateTime={new Date(times[i]).toISOString()}
                    title={startedAt !== undefined ? sinceStart(times[i], startedAt) : undefined}
                    className="ml-auto shrink-0 font-mono text-[10px] text-[var(--text-muted)] pr-1"
                    data-testid={`${testId}-time`}
                  >
                    {clockOf(i) ?? CLOCK_PENDING}
                  </time>
                )}
              </button>
              {expanded && (
                <dl className="mt-1 mb-1 ml-6 grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-[11px] text-[var(--text-secondary)]" data-testid={`${testId}-detail`}>
                  {timed && (
                    <>
                      <dt className="text-[var(--text-muted)]">{t("codingAgent.stepWhen")}</dt>
                      <dd className="font-mono">{when(i)}</dd>
                    </>
                  )}
                  <dt className="text-[var(--text-muted)]">{t("codingAgent.stepKind")}</dt>
                  <dd>{t(`codingAgent.stepKind.${step.kind}`)}</dd>
                  <dt className="text-[var(--text-muted)]">{t("codingAgent.stepLine")}</dt>
                  <dd className="font-mono whitespace-pre-wrap break-all">{line}</dd>
                </dl>
              )}
            </li>
          );
        })}
      </ol>
    </Card>
  );
}
