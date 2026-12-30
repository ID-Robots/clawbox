"use client";

import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { artifactUrl, type CodingAgentActivity, type CodingTodo } from "@/lib/use-coding-agent-activity";
import type { CodingRunStatus } from "@/lib/coding-agent-status";
import type { RunCardStartStep } from "@/lib/coding-start-phase";
import { describeProgressLine, estimateRunProgress, type ProgressDescription, type ProgressLabelKey } from "@/lib/coding-agent-progress";
import { useT } from "@/lib/i18n";
import { taskTitle, workTitle } from "@/lib/task-title";
import { runModelId } from "@/lib/coding-model-names";
import { notifyCodingRunStarted } from "@/lib/ui-events";
import { useCardClock } from "@/lib/use-card-clock";
import RunProgressBar from "./RunProgressBar";
import { ChatSpinner } from "./ChatStates";
import { RunModelChip } from "./CodingModelChip";

/**
 * One delegated coding run, as a card in the chat.
 *
 * Grown from a one-line pill into the same kind of card the Claude Code web
 * UI shows for a delegated workflow: a title line naming the work, a meta
 * line with the status, how the run is spending its effort and for how long,
 * and — when the run fans out — one dot per sub-agent, filled while that
 * helper is still out. The dots are the Coding Agent app's own vocabulary
 * (see CodingAgentApp), so the chat and the app read the same way.
 *
 * The card STAYS once the run ends, reporting the outcome. Runs measured on
 * the box take 9-15 seconds — a badge that vanished with the run was gone
 * before the owner had finished reading the message above it.
 *
 * It stays unless the OWNER puts it away. A run lasts many minutes and its
 * card is the last thing in the transcript, so it sat under every new message
 * for the whole of that time. The × in the header row hides the card FOR
 * GOOD — finished or still running, across a closed chat, a switched tab, a
 * reload and another window. The card does not own that state: ChatPopup
 * keeps the dismissed run ids in the owner's kv store
 * (src/lib/use-dismissed-coding-runs.ts) and simply does not render a
 * dismissed run's card. The chat's small round 🤖 chip at the bottom-right of
 * the transcript does NOT bring these back; it is only for cards that left on
 * their own after a clean finish (src/lib/use-coding-run-auto-hide.ts), and a
 * card it restores is the same card in the same position, not a copy appended
 * at the end.
 *
 * The elapsed time ticks while the run is in flight and freezes at the total
 * once it is not: a moving second is the cheapest proof a multi-minute run is
 * alive, and a frozen one is the record of how long it took.
 *
 * CLICK TO EXPAND
 *
 * The owner asked to "click on the Coding Agent pill to expand and see live
 * work". Collapsed, the card is what it always was, except the newest
 * progress line is drawn as a chip (icon + a word in the owner's language)
 * instead of the harness's own text — "Screenshot", never
 * "mcp__clawbox__browser_screenshot". Expanded, it adds a live-work panel:
 * the last few steps as chips, the counters, and thumbnails of the newest
 * screenshots, each of which opens in the chat's full-size preview. A
 * finished run stays expandable: its steps are the record of what it did.
 *
 * Whether a card is expanded is local state, on purpose. ChatPopup keys each
 * card by run id and the hook drops its runs when the chat closes, so a card
 * lives exactly as long as "this run, while the chat is open" — the lifetime
 * the expanded flag should have. A Set in ChatPopup would carry the same
 * information one level up and need clearing on close by hand.
 *
 * THE PLAN, AND THE SIGNS OF LIFE
 *
 * The owner's next ask: "add some animation to indicate Agent Working. In
 * live work show summaries of current tasks if possible." Two things came of
 * it. The run's own TodoWrite list is drawn as a checklist at the top of the
 * live-work panel — done, in progress, pending — and while the card is
 * collapsed the in-progress item's present-tense line is a "Now:" line above
 * the newest step chip. Above rather than instead: the chip is the freshest
 * TOOL call and the todo is the freshest INTENT, and choosing between them by
 * age would need a timestamp on each for the sake of one line the card has
 * room for anyway.
 *
 * And while the run is live, three things move: the 🤖 breathes, three dots
 * step beside the status word, and the in-progress item's dot pulses. The
 * keyframes live in globals.css (the "Coding agent card" block) rather than
 * a <style> the card owns, because every card in a chat would otherwise
 * carry its own copy of the same rules, and because the app's other motion —
 * claw-pulse, toast-in — is there too, under the one reduced-motion guard.
 * Opacity and transform only, so the Jetson's compositor animates them
 * without a repaint. Nothing animates once the run settles: the card drops
 * the classes, so a finished card is as still as its outcome.
 */

/**
 * The card's own tone per status: the chat's palette and its symbols. The app
 * keeps RUN_TONE (RunProgressBar.tsx), whose hues are drawn on the desktop's
 * dark ground only; the MEANING of each hue is the same on both.
 */
const CARD_TONE: Record<CodingRunStatus, { color: string; icon: string }> = {
  running: { color: "var(--chat-accent-ink)", icon: "smart_toy" },
  finishing: { color: "var(--chat-ok-ink)", icon: "fact_check" },
  completed: { color: "var(--chat-ok-ink)", icon: "check_circle" },
  failed: { color: "var(--chat-bad-ink)", icon: "error" },
  gave_up: { color: "var(--chat-wait-ink)", icon: "hourglass_disabled" },
  paused: { color: "var(--chat-info-ink)", icon: "pause_circle" },
  queued: { color: "var(--chat-ink-2)", icon: "schedule" },
  draft: { color: "var(--chat-ink-2)", icon: "edit_note" },
  stopped: { color: "var(--chat-ink-2)", icon: "stop_circle" },
};

/** How each kind of step reads at a glance: tools blue, files green, commands mono. */
const CHIP_TONE: Record<ProgressDescription["kind"], React.CSSProperties> = {
  tool: { background: "var(--chat-fill-2)", color: "var(--chat-ink-2)" },
  file: { background: "var(--chat-fill-2)", color: "var(--chat-ink-2)" },
  command: { background: "var(--chat-well)", color: "var(--chat-ink-2)", fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace" },
  text: { background: "transparent", color: "var(--chat-ink-3)", paddingLeft: 0 },
};

/** One word per status — every status, so a new one cannot ship unlabelled. */
export interface CodingAgentCardLabels extends Record<Exclude<CodingRunStatus, "queued" | "finishing">, string> {
  /** A run waiting for a slot; a host from before it falls back to its draft word. */
  queued?: string;
  /** A run in its finish steps (TASK-3760); a host from before it falls back to its finished word. */
  finishing?: string;
  /** The owner-started variant of "running". */
  runningOwner: string;
  /** Follows "≈ 12 min" under the progress bar. */
  timeLeft: string;
  /** A "{n} agents" template. */
  agents?: string;
  /** Follows a count: "46k tokens". */
  tokensWord?: string;
  /** The expanded panel's heading. */
  liveWork?: string;
  /** The header's tooltip, by state. */
  showDetails?: string;
  hideDetails?: string;
  /** A "thinking · {n} tokens" template. */
  thinking?: string;
  /** Follow a count: "3 files touched", "12 turns". */
  filesTouched?: string;
  turns?: string;
  /** One word per describable step; a missing entry falls back to English. */
  steps?: Partial<Record<ProgressLabelKey, string>>;
  /** The plan's heading, the counted word after "3/7", the collapsed card's
   *  "Now" line, and the "+{n} more" of a long list. */
  plan?: string;
  done?: string;
  now?: string;
  more?: string;
  /** The three moving dots' accessible name — "working". */
  busy?: string;
  /** The header's × — "Hide this card". Falls back to English. */
  dismiss?: string;
  /** The chip on a run that waits on the owner — a refusal it cannot go on without. */
  needsYou?: string;
  /** A "{n} files" template for the settled card's meta line. */
  files?: string;
  /** A "PR #{n}" template for the settled card's chip. */
  pr?: string;
  /** The Pause / Resume control's name, its in-flight word, and the line shown when the route refuses. */
  pause?: string;
  resume?: string;
  pausing?: string;
  resuming?: string;
  pauseFailed?: string;
  resumeFailed?: string;
  /** The word for a run on its way to its first step, and for one the box refused to start. */
  starting?: string;
  startFailed?: string;
  /** One line per start step (src/lib/coding-start-phase.ts); a missing one falls back to English. */
  startSteps?: Partial<Record<RunCardStartStep, string>>;
}

/** The start steps in English, for a host from before the catalogue had them. */
const START_STEP_FALLBACK: Record<RunCardStartStep, string> = {
  checking: "Checking the box and the folder",
  worktree: "Preparing its own copy of the project",
  launching: "Launching the coding agent",
  agent: "Waiting for the coding agent's first step",
};

/**
 * THE SETTLED STATE (the 2026-10-30 redesign)
 *
 * A run that is over — done, failed, stopped, gave up — is drawn as a
 * RESULT, not as a stopped progress view: the status glyph and the title,
 * then the result's first sentence (`summaryLine`, worked out by the runs
 * route), a meta line of "2 files · 9 min" with a PR chip when the run
 * opened one, and Open. A failed run shows its error's first line in the
 * danger tone instead of a result. The expanded panel stays: the steps are
 * the record of what it did. A paused run waiting on the owner carries the
 * "Needs you" chip and the refused line as its body; Open lands on the run
 * page, where the refusal card and its Allow next time are.
 *
 * Open and × are 44 × 44 targets (the mockup's `.ccard .x`), drawn with
 * negative margins so the header row keeps the height of its text.
 *
 * PAUSE AND RESUME (the owner's ask of 2026-10-30: "also add pause resume in
 * chat coding agent section")
 *
 * A run that sat paused — "Coding agent paused · 56m 24s" — offered nothing
 * to resume it from the chat; the owner had to open the app. The header row
 * now carries ONE control before Open: Pause while the run works, Resume
 * while it is paused (or gave up — its session is intact, like the app's own
 * Resume). The card runs in the owner's signed-in page, so it calls the
 * routes the app calls (`POST coding-agent/pause` / `coding-agent/resume`
 * with the run id), disables itself while the request is out, and shows the
 * route's refusal as a line under the meta row. The status flips at once —
 * the pause route only ASKS the harness to stop, so the record says
 * "running" for a few more seconds — and the card holds that optimistic word
 * until the poller brings a different status, or for 30 s at most, so a pause
 * that never lands cannot leave the card lying. An icon with its name as the
 * tooltip and accessible name, 44 × 44, in Open's tokens: a 390-px phone has
 * no room in this row for another word.
 *
 * OWNER-ONLY: the control exists only when the host says the viewer may
 * control the run (`canControl`, which CodingChatCards passes for the owner's
 * own chat, `chatUser === null`). A signed-in person who is not the owner
 * sees the card as before, with Open and ×. The route refuses a run the
 * caller may not touch (403 `owner_only`) and the card shows that line too.
 *
 * A paused run also says WHY when the pause followed a spent allowance
 * (`pausedWhy`, the host's sentence from `pauseReasonText`): until the meter
 * is back, Resume only buys the same refusal, and the card should say so
 * rather than invite the click.
 */

/** Plan items drawn before the list folds into "+N more". */
const TODOS_SHOWN = 8;

/** How each state of a plan item is marked. */
const TODO_MARK: Record<CodingTodo["status"], { glyph: string; color: string }> = {
  completed: { glyph: "✓", color: "var(--chat-ok-ink)" },
  in_progress: { glyph: "●", color: "var(--chat-wait-ink)" },
  pending: { glyph: "○", color: "var(--chat-ink-4)" },
};

/**
 * Which plan items fit on the card. The list is read in order, and the item
 * the run is on is the one worth seeing — so a long list scrolls its window
 * to keep that item in view (with a little of what comes next), and whatever
 * falls outside is counted as "+N more". The heading's "3/7 done" already
 * accounts for the finished ones that scrolled off the top.
 */
function visibleTodos(todos: CodingTodo[]): { shown: CodingTodo[]; hidden: number } {
  if (todos.length <= TODOS_SHOWN) return { shown: todos, hidden: 0 };
  const active = todos.findIndex((t) => t.status === "in_progress");
  const start = active < 0 ? 0 : Math.max(0, Math.min(active - (TODOS_SHOWN - 3), todos.length - TODOS_SHOWN));
  return { shown: todos.slice(start, start + TODOS_SHOWN), hidden: todos.length - TODOS_SHOWN };
}

function elapsed(from: number, to: number): string {
  const s = Math.max(0, Math.round((to - from) / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return `${m}m ${s - m * 60}s`;
}

/** How long the run has been going, or took: ticking while it is live or queued, frozen once it ends. */
function RunClock({ from, to, ticking }: { from: number; to: number | null | undefined; ticking: boolean }) {
  const now = useCardClock(ticking);
  return <>{elapsed(from, ticking ? now : (to ?? now))}</>;
}

/** The live run's bar, off its own plan, with the time left on the same clock. */
function LiveRunProgressBar({ status, startedAt, todos, color, timeLeft }: {
  status: CodingRunStatus;
  startedAt: number;
  todos: CodingTodo[];
  color: string;
  timeLeft: string;
}) {
  const now = useCardClock(true);
  const est = estimateRunProgress({ status, startedAt, todos }, now);
  return <RunProgressBar estimate={est} color={color} timeLeft={timeLeft} testId="coding-agent-progressbar" />;
}

/** "46k" / "1.3M" — the Coding Agent app's own compaction. */
function tokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${Math.round(n / 1_000)}k`;
  return String(n);
}

function firstLine(text: string, max = 64): string {
  return taskTitle(text ?? "", max);
}

/**
 * One step of the run as a chip. A button when it leads somewhere (the
 * Screenshot chip opens the picture), a plain span otherwise. Either way a
 * click must not bubble to the card, which would toggle it.
 */
function StepChip({ step, label, detail, onClick, title }: {
  step: ProgressDescription;
  label: string;
  /** What follows the label — the file, the command, or a plan's translated counts. */
  detail?: string;
  onClick?: () => void;
  title?: string;
}) {
  const style: React.CSSProperties = {
    display: "inline-flex",
    alignItems: "center",
    gap: 4,
    maxWidth: "100%",
    padding: "1px 7px",
    borderRadius: 6,
    fontSize: 12,
    lineHeight: "16px",
    border: 0,
    font: "inherit",
    ...CHIP_TONE[step.kind],
  };
  const inner = (
    <>
      <span className="material-symbols-rounded" aria-hidden="true" style={{ fontSize: 13, flexShrink: 0 }}>{step.icon}</span>
      <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{label}</span>
      {detail ? (
        <span style={{ opacity: 0.75, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{detail}</span>
      ) : null}
    </>
  );
  if (onClick) {
    return (
      <button
        type="button"
        onClick={(e) => { e.stopPropagation(); onClick(); }}
        title={title}
        style={{ ...style, cursor: "zoom-in" }}
      >
        {inner}
      </button>
    );
  }
  return <span data-kind={step.kind} title={title} style={style}>{inner}</span>;
}

/** How long a Pause/Resume's optimistic status outlives a record that has not caught up. */
const PENDING_STATUS_MS = 30_000;

/** The route's `error` line, or the fallback — what the app's own controls show. */
async function readErrorLine(res: Response, fallback: string): Promise<string> {
  try {
    const data = (await res.json()) as { error?: unknown };
    return typeof data.error === "string" && data.error ? data.error : fallback;
  } catch {
    return fallback;
  }
}

function CodingAgentActivityPill(
  { run, labels, openLabel, onOpen, onPreview, onDismiss, autoHiding = false, canControl = false, onChanged, pausedWhy = null }: {
    run: CodingAgentActivity;
    /**
     * One per status, plus the owner-started variant of "running", plus the
     * counted words for the meta line and the live-work panel's copy.
     */
    labels: CodingAgentCardLabels;
    openLabel: string;
    onOpen?: () => void;
    /**
     * Open a screenshot full-size. The chat owns the one preview portal
     * (ChatPopup's `preview`), so the card asks for it rather than drawing a
     * second lightbox. `alt` is the picture's accessible name.
     */
    onPreview?: (src: string, alt: string) => void;
    /**
     * Put the card away for good. The chat owns the dismissed set (see the
     * note at the top), so the card only asks; with no handler there is no ×
     * at all.
     */
    onDismiss?: () => void;
    /**
     * The run just finished cleanly and the chat will put this card away on
     * its own (src/lib/use-coding-run-auto-hide.ts). The card only fades out
     * at the end of that countdown; the chat owns the clock and the removal.
     */
    autoHiding?: boolean;
    /**
     * The viewer may pause and resume this run — the owner's own chat. Off by
     * default: a card with no say shows no control (see the note at the top).
     */
    canControl?: boolean;
    /** The run's state just changed at the card's hand; the host re-reads. */
    onChanged?: () => void;
    /** Why a paused run is paused, when an allowance ran out; null otherwise. */
    pausedWhy?: string | null;
  },
) {
  const { t } = useT();
  // The status the card draws: the record's, or the word a Pause/Resume just
  // bought until the record catches up (or 30 s pass — see the note at the
  // top).
  const [pending, setPending] = useState<{ from: CodingRunStatus; to: CodingRunStatus; at: number } | null>(null);
  const [busy, setBusy] = useState<"pause" | "resume" | null>(null);
  const [controlError, setControlError] = useState<string | null>(null);
  // The record moved on (to what was asked, or to anything else): the
  // optimistic word has done its job and is dropped in the same render, so a
  // later pause cannot meet a stale "running" from an earlier Resume.
  if (pending !== null && run.status !== pending.from) setPending(null);
  const status: CodingRunStatus = pending !== null && run.status === pending.from ? pending.to : run.status;
  useEffect(() => {
    // And it goes on its own when its time is up, record or no record.
    if (!pending) return;
    const id = setTimeout(() => setPending(null), Math.max(0, PENDING_STATUS_MS - (Date.now() - pending.at)));
    return () => clearTimeout(id);
  }, [pending]);
  // What the one control does in this state, if anything.
  // A start that is only announced has no record yet: nothing on the box
  // answers to its id, so there is nothing to pause.
  const control: "pause" | "resume" | null = canControl && !run.announced
    ? status === "running" ? "pause" : status === "paused" || status === "gave_up" ? "resume" : null
    : null;
  // The control's name: what it does, or what it is doing while the request is out.
  const controlName = busy
    ? (busy === "pause" ? (labels.pausing ?? "Pausing…") : (labels.resuming ?? "Resuming…"))
    : control === "pause" ? (labels.pause ?? "Pause") : (labels.resume ?? "Resume");
  const act = async (action: "pause" | "resume") => {
    if (busy) return;
    const from = run.status;
    const fallback = action === "pause" ? (labels.pauseFailed ?? "The run could not be paused.") : (labels.resumeFailed ?? "The run could not be resumed.");
    setBusy(action);
    setControlError(null);
    try {
      const res = await fetch(`/setup-api/coding-agent/${action}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ runId: run.id }),
      });
      if (!res.ok) throw new Error(await readErrorLine(res, fallback));
      setPending({ from, to: action === "pause" ? "paused" : "running", at: Date.now() });
      // A run is on its way again: the desktop and the app's own card listen
      // for this, as they do when the app presses Resume. Either way the host
      // re-reads so the record replaces the optimistic word.
      if (action === "resume") notifyCodingRunStarted();
      onChanged?.();
    } catch (err) {
      setControlError(err instanceof Error && err.message ? err.message : fallback);
    } finally {
      setBusy(null);
    }
  };

  const live = status === "running";
  // Over, one way or another: the card reports a result rather than progress.
  const settled = status === "completed" || status === "failed" || status === "stopped" || status === "gave_up";
  const needsYou = run.needsYou === true && status === "paused";
  // On its way to its first step (src/lib/coding-start-phase.ts): the card
  // says which step, and the run's id, instead of a progress it has none of.
  const startStep = live ? (run.startStep ?? null) : null;
  const startFailed = status === "failed" && run.announced === true;
  // A queued run's clock runs too: it is time the owner is waiting. It is the
  // box's clock (src/lib/box-clock.ts), as the run's start is stamped on it.
  const ticking = live || status === "queued";
  const [expanded, setExpanded] = useState(false);
  const toggle = () => setExpanded((v) => !v);
  // The final state arrived: the card folds to its one line by itself, even
  // one the owner had opened while it ran (TASK-3060). Finished, failed and
  // refused cards used to keep their full height until somebody pressed ×,
  // and piled up in the transcript. Opening it again stays the owner's call.
  // Before the paint.
  const wasSettledRef = useRef(settled);
  useLayoutEffect(() => {
    const was = wasSettledRef.current;
    wasSettledRef.current = settled;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the record settled: fold before the paint
    if (settled && !was) setExpanded(false);
  }, [settled]);
  // What the end of a run or the fold takes away (Pause, the live step chip,
  // the details) hands the keyboard to the card's own toggle as it goes, when
  // it held it: a focused control that unmounts drops the focus out of the
  // chat. A ref's cleanup runs while the element is still in the document.
  const toggleRef = useRef<HTMLDivElement>(null);
  const handsFocusBack = useCallback((el: HTMLElement | null) => {
    if (!el) return;
    return () => {
      if (typeof document !== "undefined" && el.contains(document.activeElement)) toggleRef.current?.focus();
    };
  }, []);
  // The settled card, closed: ONE line — status, the run, the reason — with
  // Open and × still on it. The chevron brings the whole card back.
  const compact = settled && !expanded;

  const tone = CARD_TONE[status];
  // A run the OWNER started says so, so the assistant is not credited with
  // work the person at the desk kicked off.
  const label = startStep
    ? (labels.starting ?? "Starting…")
    : startFailed
      ? (labels.startFailed ?? "Could not start")
      : live && run.source === "owner"
        ? labels.runningOwner
        : status === "queued" ? (labels.queued ?? labels.draft)
          : status === "finishing" ? (labels.finishing ?? labels.completed) : labels[status];
  const startLine = startStep ? (labels.startSteps?.[startStep] ?? START_STEP_FALLBACK[startStep]) : null;
  const title = workTitle(run, 64) || (run.task.trim() ? t("codingAgent.untitled") : run.projectId || label);

  // Tolerate a record from before these fields existed (or a test's stub).
  const subTotal = run.subagentsTotal ?? 0;
  const subActive = live ? (run.subagentsActive ?? 0) : 0;
  const byType = run.subagentsByType ?? {};
  const used = run.tokensUsed ?? 0;
  const thinking = run.thinkingTokens ?? 0;
  const progress = run.progress ?? [];
  const screenshots = run.screenshots ?? [];
  const todos = run.todos ?? [];
  const todosDone = todos.filter((t) => t.status === "completed").length;
  const activeTodo = todos.find((t) => t.status === "in_progress") ?? null;
  // What the run says it is doing, in its own present tense.
  const nowLine = activeTodo ? (activeTodo.activeForm || activeTodo.content) : null;
  const { shown: todosShown, hidden: todosHidden } = visibleTodos(todos);
  const newestShot = screenshots.length > 0 ? screenshots[screenshots.length - 1] : null;
  const lastStep = progress.length > 0 ? describeProgressLine(progress[progress.length - 1]) : null;

  const stepLabel = (step: ProgressDescription) =>
    (step.labelKey && labels.steps?.[step.labelKey]) || step.label;
  // A plan chip's counts in the owner's language — "1/3 erledigt" — the same
  // shape as the checklist heading, so the two never disagree. Every other
  // chip's detail is a name or a command and is shown as it is.
  const stepDetail = (step: ProgressDescription) =>
    step.counts ? `${step.counts.done}/${step.counts.total} ${labels.done ?? "done"}` : step.detail;
  const preview = (name: string) => onPreview?.(artifactUrl(run.id, name), name);
  // The collapsed "Screenshot" chip opens the newest picture — the owner's
  // second ask. Only when there IS one: the chip can precede the file.
  const chipOpens = (step: ProgressDescription) =>
    step.labelKey === "screenshot" && newestShot && onPreview ? () => preview(newestShot) : undefined;

  const meta: React.ReactNode[] = [
    <span key="label" style={{ display: "inline-flex", alignItems: "center", gap: 5, color: tone.color }}>
      {label}
      {live ? (
        // Three dots stepping in turn: the sign of life that costs nothing.
        // An image with a name, so a screen reader hears "working" once and
        // is not read three empty spans.
        <span
          className="coding-agent-working"
          data-testid="coding-agent-activity-working"
          role="img"
          aria-label={labels.busy ?? "working"}
          title={labels.busy ?? "working"}
        >
          <span className="coding-agent-working-dot" />
          <span className="coding-agent-working-dot" style={{ animationDelay: "0.15s" }} />
          <span className="coding-agent-working-dot" style={{ animationDelay: "0.3s" }} />
        </span>
      ) : null}
    </span>,
  ];
  // The model it runs on ("Opus 5.5", "GPT 5.6 Sol" — the owner, 2026-11-01):
  // what answered, else what it was started with; nothing when neither is
  // known (an announced start, a record from before the fields).
  if (runModelId(run)) {
    meta.push(<RunModelChip key="model" run={run} testId="coding-agent-activity-model" style={{ maxWidth: 140 }} />);
  }
  if (run.projectId) meta.push(<span key="project">{run.projectId}</span>);
  if (settled && labels.files && (run.filesTouched ?? 0) > 0) {
    meta.push(<span key="files">{labels.files.replaceAll("{n}", String(run.filesTouched ?? 0))}</span>);
  }
  if (!settled && subTotal > 0 && labels.agents) {
    meta.push(<span key="agents">{labels.agents.replaceAll("{n}", String(subTotal))}</span>);
  }
  if (!settled && used > 0 && labels.tokensWord) {
    meta.push(<span key="tokens">{`${tokens(used)} ${labels.tokensWord}`}</span>);
  }
  // aria-hidden lives on the clock's own span below.
  meta.push(<span key="took" aria-hidden="true"><RunClock from={run.startedAt} to={run.completedAt} ticking={ticking} /></span>);
  if (settled && run.prNumber != null) {
    meta.push(
      <span
        key="pr"
        data-testid="coding-agent-activity-pr"
        style={{ display: "inline-flex", alignItems: "center", height: 18, padding: "0 7px", borderRadius: 9, fontSize: 12, background: "var(--chat-fill-2)", color: "var(--chat-ink-2)" }}
      >
        {(labels.pr ?? "PR #{n}").replaceAll("{n}", String(run.prNumber))}
      </span>,
    );
  }
  // The settled card's one line: the result's first sentence, or — for a
  // run that failed — its error's first line. A paused run that waits on the
  // owner shows the refused action instead.
  const resultLine = status === "failed"
    ? (run.errorLine ?? run.summaryLine ?? null)
    : settled ? (run.summaryLine ?? null) : null;
  const bodyLine = needsYou ? (run.refusedLine ?? null) : resultLine;
  const bodyTone = status === "failed" ? "var(--chat-bad-ink)" : needsYou ? "var(--chat-wait-ink)" : "var(--chat-ink-2)";

  // The expanded panel's counters. Turns only once there are any: the runner
  // learns the count from the final result event, so a live run has 0, and
  // "0 turns" beside a ticking clock reads as "stuck".
  const counters: string[] = [];
  if (used > 0 && labels.tokensWord) counters.push(`${tokens(used)} ${labels.tokensWord}`);
  if (thinking > 0 && labels.thinking) counters.push(labels.thinking.replaceAll("{n}", tokens(thinking)));
  if (labels.filesTouched) counters.push(`${run.filesTouched ?? 0} ${labels.filesTouched}`);
  if ((run.numTurns ?? 0) > 0 && labels.turns) counters.push(`${run.numTurns} ${labels.turns}`);

  return (
    <div
      data-testid="coding-agent-activity"
      data-run-id={run.id}
      data-status={status}
      data-expanded={expanded ? "true" : "false"}
      data-compact={compact ? "true" : undefined}
      className={autoHiding ? "coding-agent-autohide" : undefined}
      role="status"
      // The elapsed time re-renders every second. Inside a polite live region
      // that makes a screen reader announce the whole card on every tick for
      // as long as the run lasts. The status text is what is worth announcing;
      // the clock is marked aria-hidden above.
      aria-live={live ? "polite" : "off"}
      // The whole card is the control, as asked. Anything inside that does
      // its own thing (the open link, a chip, a thumbnail) stops the click
      // here so it does not also toggle — and so does the expanded panel as
      // a whole, which is for reading, not pressing.
      onClick={toggle}
      // The Create card's surface (NewAppWizardCard): one family of cards in
      // the transcript, the full width of it, the mockup's `.ccard`.
      style={{
        display: "flex",
        flexDirection: "column",
        gap: 7,
        padding: compact ? "7px 12px" : "10px 12px",
        borderRadius: 14,
        background: "var(--chat-raised)",
        border: "1px solid var(--chat-line)",
        color: "var(--chat-ink)",
        fontSize: 13,
        maxWidth: "100%",
        minWidth: 220,
        alignSelf: "stretch",
        cursor: "pointer",
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
        {/* role=button on a div rather than a <button>: a native button
            would turn Enter/Space into a second click on top of the
            keydown handler, and could not hold the open link beside it
            (a button inside a button is invalid). Its name is the title;
            aria-expanded carries the state and the tooltip says what a
            press does. Mouse clicks reach the card's own handler. */}
        <div
          ref={toggleRef}
          data-testid="coding-agent-activity-toggle"
          className="chat-run-head"
          role="button"
          tabIndex={0}
          aria-expanded={expanded}
          title={expanded ? labels.hideDetails : labels.showDetails}
          onKeyDown={(e) => {
            if (e.key !== "Enter" && e.key !== " ") return;
            e.preventDefault();
            toggle();
          }}
          style={{ display: "flex", alignItems: "center", gap: 8, flex: 1, minWidth: 0, outlineOffset: 2 }}
        >
          <span aria-hidden="true" data-testid="coding-agent-activity-glyph" style={{ color: tone.color, flexShrink: 0, display: "inline-flex" }}>
            {live ? <ChatSpinner size={16} /> : <span className="material-symbols-rounded" style={{ fontSize: 18 }}>{tone.icon}</span>}
          </span>
          <span className="chat-run-title" style={{
            fontWeight: 600,
            fontSize: 14,
            color: "var(--chat-ink)",
            overflow: "hidden",
            textOverflow: "ellipsis",
            whiteSpace: "nowrap",
            // Compact, the title shares the line with the outcome — and
            // gives way to it: the reason is what the line is for.
            flex: compact ? "0 1 auto" : 1,
            maxWidth: compact && resultLine ? "42%" : undefined,
          }}>
            {title}
          </span>
          {compact ? (
            <span
              data-testid="coding-agent-activity-summary"
              className="chat-run-outcome"
              style={{ display: "flex", alignItems: "center", gap: 6, flex: resultLine ? "1 1 0" : "1 0 auto", minWidth: 0, overflow: "hidden", fontSize: 12.5, color: "var(--chat-ink-3)", whiteSpace: "nowrap" }}
            >
              {/* The glyph and its colour already say how it ended; the words are
                  for whoever hears the card, and for a run with no result to show. */}
              <span className={resultLine ? "sr-only" : undefined} style={{ color: tone.color, flexShrink: 0 }}>{label}</span>
              {resultLine ? null : <span aria-hidden="true" style={{ flexShrink: 0 }}>·</span>}
              <span aria-hidden="true" style={{ flexShrink: 0 }}><RunClock from={run.startedAt} to={run.completedAt} ticking={false} /></span>
              {run.prNumber != null ? (
                <span
                  data-testid="coding-agent-activity-pr"
                  style={{ display: "inline-flex", alignItems: "center", height: 16, padding: "0 6px", borderRadius: 8, fontSize: 11.5, background: "var(--chat-fill-2)", color: "var(--chat-ink-2)", flexShrink: 0 }}
                >
                  {(labels.pr ?? "PR #{n}").replaceAll("{n}", String(run.prNumber))}
                </span>
              ) : null}
              {resultLine ? (
                <>
                  <span aria-hidden="true" style={{ flexShrink: 0 }}>·</span>
                  <span
                    data-testid="coding-agent-activity-result"
                    data-tone={status === "failed" ? "danger" : "result"}
                    title={resultLine}
                    style={{ overflow: "hidden", textOverflow: "ellipsis", minWidth: 0, color: bodyTone }}
                  >
                    {resultLine}
                  </span>
                </>
              ) : null}
            </span>
          ) : null}
          {needsYou ? (
            // The run waits on the owner: the one chip the card ever wears.
            <span
              data-testid="coding-agent-activity-needs-you"
              style={{ display: "inline-flex", alignItems: "center", height: 18, padding: "0 7px", borderRadius: 9, fontSize: 12, fontWeight: 600, background: "var(--chat-wait-tint)", color: "var(--chat-wait-ink)", flexShrink: 0 }}
            >
              {labels.needsYou ?? "Needs you"}
            </span>
          ) : null}
          <span
            className="material-symbols-rounded"
            aria-hidden="true"
            style={{ fontSize: 16, color: "var(--chat-ink-3)", flexShrink: 0 }}
          >
            {expanded ? "expand_less" : "expand_more"}
          </span>
        </div>
        {control && expanded ? (
          // Pause / Resume: the one control the owner's chat gets over the run
          // (see the note at the top), shown only on the EXPANDED card (the
          // owner: the collapsed row keeps Open and × alone). An icon in
          // Open's tokens, 32 × 32, its
          // name as the tooltip and the accessible name; disabled and named
          // for its in-flight word while the request is out. It stops the
          // click like Open does — pausing a run is not a request to expand
          // its card.
          <button
            ref={handsFocusBack}
            type="button"
            onClick={(e) => { e.stopPropagation(); void act(control); }}
            disabled={busy !== null}
            aria-busy={busy !== null || undefined}
            title={controlName}
            aria-label={controlName}
            data-testid={`coding-agent-activity-${control}`}
            style={{
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
              minHeight: 32,
              minWidth: 32,
              margin: "-6px 0",
              padding: 0,
              background: "transparent",
              border: "1px solid var(--chat-line-2)",
              borderRadius: 8,
              color: "var(--chat-ink)",
              cursor: busy ? "progress" : "pointer",
              opacity: busy ? 0.6 : 1,
              font: "inherit",
              flexShrink: 0,
            }}
          >
            <span className="material-symbols-rounded" aria-hidden="true" style={{ fontSize: 18 }}>
              {busy ? "hourglass_top" : control === "pause" ? "pause" : "play_arrow"}
            </span>
          </button>
        ) : null}
        {onOpen ? (
          // View: the run's own page in the Coding Agent app, full-screen.
          // (The pill used to carry an underlined "open" link and a "Live
          // view" that popped a floating terminal; both are this one button
          // now, and the live terminal lives on the run's page.)
          <button
            type="button"
            onClick={(e) => { e.stopPropagation(); onOpen(); }}
            title={openLabel}
            aria-label={openLabel}
            data-testid="coding-agent-activity-view"
            // A 32 px button (the owner found 44 too big in the chat row,
            // 2026-10-30); the row's own height kept by the margin.
            style={{
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
              minHeight: 32,
              minWidth: 32,
              margin: "-6px 0",
              background: "transparent",
              border: "1px solid var(--chat-line-2)",
              borderRadius: 8,
              color: "var(--chat-ink)",
              cursor: "pointer",
              font: "inherit",
              fontSize: 12,
              fontWeight: 600,
              padding: "0 10px",
              flexShrink: 0,
            }}
          >
            {openLabel}
          </button>
        ) : null}
        {onDismiss ? (
          // ×: hide the card. It stops the click like the Open button does —
          // putting a card away is not a request to expand it first. A 44 px
          // box with the glyph centred — a thumb target — drawn with negative
          // margins so the header row keeps the height of its text.
          <button
            type="button"
            onClick={(e) => { e.stopPropagation(); onDismiss(); }}
            title={labels.dismiss ?? "Hide this card"}
            aria-label={labels.dismiss ?? "Hide this card"}
            data-testid="coding-agent-activity-dismiss"
            style={{
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
              width: 44,
              height: 44,
              margin: "-12px -14px -12px 0",
              padding: 0,
              border: 0,
              borderRadius: 8,
              background: "transparent",
              color: "var(--chat-ink-3)",
              cursor: "pointer",
              font: "inherit",
              flexShrink: 0,
            }}
          >
            <span className="material-symbols-rounded" aria-hidden="true" style={{ fontSize: 18 }}>close</span>
          </button>
        ) : null}
      </div>
      {expanded && run.subtitle ? <div role="presentation" data-testid="coding-agent-activity-subtitle" onClick={(e) => e.stopPropagation()} style={{ color: "var(--chat-ink-2)", fontSize: 12.5, overflowWrap: "anywhere" }}>{run.subtitle}</div> : null}
      {live && !startStep && <LiveRunProgressBar status={status} startedAt={run.startedAt} todos={todos} color={tone.color} timeLeft={labels.timeLeft} />}
      {startLine ? (
        // Which step of the start it is on, and the id the run goes by —
        // the line the owner reads in the seconds before there is work to show.
        <div
          data-testid="coding-agent-activity-start"
          data-step={startStep ?? undefined}
          aria-live="off"
          title={startLine}
          style={{ display: "flex", alignItems: "baseline", gap: 6, minWidth: 0, fontSize: 12.5, color: "var(--chat-ink-2)" }}
        >
          <span aria-hidden="true" className="coding-agent-pulse" style={{ color: TODO_MARK.in_progress.color, flexShrink: 0 }}>
            {TODO_MARK.in_progress.glyph}
          </span>
          <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{startLine}</span>
          <span
            data-testid="coding-agent-activity-run-id"
            style={{ marginLeft: "auto", flexShrink: 0, color: "var(--chat-ink-3)", fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", fontSize: 11.5 }}
          >
            {run.id}
          </span>
        </div>
      ) : null}
      {compact ? null : <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", columnGap: 6, rowGap: 2, color: "var(--chat-ink-3)", fontSize: 12.5 }}>
        {meta.map((part, i) => (
          <span key={i} style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
            {i > 0 ? <span aria-hidden="true">·</span> : null}
            {part}
          </span>
        ))}
      </div>}
      {bodyLine && !compact ? (
        // The settled card's result, or a paused run's refused action — the
        // one sentence that answers "is it done, and what came of it".
        <div
          data-testid="coding-agent-activity-result"
          data-tone={status === "failed" ? "danger" : needsYou ? "attention" : "result"}
          title={bodyLine}
          style={{ fontSize: 12.5, lineHeight: 1.4, color: bodyTone, overflow: "hidden", display: "-webkit-box", WebkitLineClamp: 2, WebkitBoxOrient: "vertical" }}
        >
          {bodyLine}
        </div>
      ) : null}
      {status === "paused" && pausedWhy ? (
        // WHY it is paused, when the answer is not "somebody asked": the
        // allowance that ran out and when it is back. Resume buys the same
        // refusal until then, so the card says so beside the control.
        <div
          data-testid="coding-agent-activity-pause-reason"
          title={pausedWhy}
          style={{ display: "flex", alignItems: "flex-start", gap: 5, fontSize: 12.5, lineHeight: 1.4, color: "var(--chat-wait-ink)" }}
        >
          <span className="material-symbols-rounded" aria-hidden="true" style={{ fontSize: 14, flexShrink: 0, marginTop: 1 }}>hourglass_top</span>
          <span>{pausedWhy}</span>
        </div>
      ) : null}
      {controlError ? (
        // The route refused the Pause or Resume — the owner's gate, a run that
        // is gone, a harness that would not. Said here, under the row that
        // asked, until the next press clears it.
        <div
          data-testid="coding-agent-activity-error"
          role="alert"
          style={{ fontSize: 12.5, lineHeight: 1.4, color: "var(--chat-bad-ink)" }}
        >
          {controlError}
        </div>
      ) : null}
      {live && !expanded && nowLine ? (
        // The run's own words for what it is on — the in-progress item of its
        // plan. Only while live and collapsed: expanded, the checklist below
        // shows the same item in its place.
        <div
          data-testid="coding-agent-activity-now"
          aria-live="off"
          title={nowLine}
          style={{ display: "flex", alignItems: "baseline", gap: 6, minWidth: 0, fontSize: 12.5, color: "var(--chat-ink-2)" }}
        >
          <span aria-hidden="true" className="coding-agent-pulse" style={{ color: TODO_MARK.in_progress.color, flexShrink: 0 }}>
            {TODO_MARK.in_progress.glyph}
          </span>
          <span style={{ color: "var(--chat-ink-3)", flexShrink: 0 }}>{labels.now ?? "Now"}:</span>
          <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{nowLine}</span>
        </div>
      ) : null}
      {live && !expanded && lastStep ? (
        // What the run is doing RIGHT NOW, off the record's newest progress
        // line. Only while live: a finished card reports the outcome, not its
        // last step. aria-live=off, not aria-hidden — the chip can be a
        // button, and a focusable thing hidden from the tree is a trap — so a
        // line that changes every few seconds is not narrated each time.
        <div ref={handsFocusBack} data-testid="coding-agent-activity-progress" aria-live="off" style={{ display: "flex", minWidth: 0 }}>
          <StepChip
            step={lastStep}
            label={stepLabel(lastStep)}
            detail={stepDetail(lastStep)}
            onClick={chipOpens(lastStep)}
            title={lastStep.kind === "text" ? firstLine(lastStep.label, 200) : undefined}
          />
        </div>
      ) : null}
      {expanded ? (
        // The live-work panel. Its own (silent) live region for the same
        // reason as the chip above: the list moves every few seconds.
        //
        // Clicks stop here. The owner opened this panel to read it: a click
        // on a step to see it whole, on the counters, on the gap between two
        // thumbnails, or the mouse-up that ends selecting a command to copy
        // all landed on the card's handler and collapsed the panel under
        // them. The cursor below says the panel is not a control; this makes
        // that true.
        <div
          ref={handsFocusBack}
          data-testid="coding-agent-activity-details"
          aria-live="off"
          onClick={(e) => e.stopPropagation()}
          style={{
            display: "flex",
            flexDirection: "column",
            gap: 6,
            marginTop: 2,
            paddingTop: 6,
            borderTop: "1px solid var(--chat-line)",
            cursor: "default",
          }}
        >
          {labels.liveWork ? (
            <div style={{ fontSize: 11.5, color: "var(--chat-ink-3)" }}>
              {labels.liveWork}
            </div>
          ) : null}
          {todos.length > 0 ? (
            // The run's plan, ABOVE the steps: intent first, then the tool
            // calls that carry it out. Done items are muted, the one in
            // progress carries its present-tense line and pulses while the
            // run is live; a long list keeps the live item in view and folds
            // the rest into a count.
            <div data-testid="coding-agent-activity-plan" style={{ display: "flex", flexDirection: "column", gap: 3 }}>
              <div style={{ fontSize: 12, color: "var(--chat-ink-3)" }}>
                {`${labels.plan ?? "Plan"} · ${todosDone}/${todos.length} ${labels.done ?? "done"}`}
              </div>
              <ul
                data-testid="coding-agent-activity-todos"
                style={{ listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column", gap: 2 }}
              >
                {todosShown.map((t, i) => {
                  const mark = TODO_MARK[t.status];
                  const inProgress = t.status === "in_progress";
                  const text = inProgress ? (t.activeForm || t.content) : t.content;
                  return (
                    <li
                      key={`${i}:${t.content}`}
                      data-status={t.status}
                      // The glyph is aria-hidden, the colour and the
                      // strike-through are not voiced: without these a screen
                      // reader hears seven bare lines and no state at all.
                      // "current step" for the one in progress; the word
                      // "done" before each finished item; a pending item is
                      // the plain line, which is what it is.
                      aria-current={inProgress ? "step" : undefined}
                      title={text}
                      style={{
                        display: "flex",
                        alignItems: "baseline",
                        gap: 6,
                        minWidth: 0,
                        fontSize: 12.5,
                        color: t.status === "completed" ? "var(--chat-ink-3)" : inProgress ? "var(--chat-ink)" : "var(--chat-ink-2)",
                        textDecoration: t.status === "completed" ? "line-through" : "none",
                      }}
                    >
                      <span
                        aria-hidden="true"
                        className={live && inProgress ? "coding-agent-pulse" : undefined}
                        style={{ color: mark.color, flexShrink: 0, width: 10, textAlign: "center" }}
                      >
                        {mark.glyph}
                      </span>
                      {t.status === "completed" ? <span className="sr-only">{`${labels.done ?? "done"} `}</span> : null}
                      <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{text}</span>
                    </li>
                  );
                })}
              </ul>
              {todosHidden > 0 ? (
                <div data-testid="coding-agent-activity-todos-more" style={{ fontSize: 11.5, color: "var(--chat-ink-3)", paddingLeft: 16 }}>
                  {(labels.more ?? "+{n} more").replaceAll("{n}", String(todosHidden))}
                </div>
              ) : null}
            </div>
          ) : null}
          {progress.length > 0 ? (
            <ol
              data-testid="coding-agent-activity-steps"
              style={{ listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column", gap: 3 }}
            >
              {progress.map((line, i) => {
                const step = describeProgressLine(line);
                return (
                  <li key={`${i}:${line}`} style={{ display: "flex", minWidth: 0 }}>
                    <StepChip
                      step={step}
                      label={stepLabel(step)}
                      detail={stepDetail(step)}
                      onClick={chipOpens(step)}
                      title={step.kind === "text" ? firstLine(step.label, 200) : undefined}
                    />
                  </li>
                );
              })}
            </ol>
          ) : null}
          {counters.length > 0 ? (
            <div
              data-testid="coding-agent-activity-counters"
              style={{ display: "flex", flexWrap: "wrap", columnGap: 6, rowGap: 2, color: "var(--chat-ink-3)", fontSize: 12 }}
            >
              {counters.map((c, i) => (
                <span key={i} style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                  {i > 0 ? <span aria-hidden="true">·</span> : null}
                  {c}
                </span>
              ))}
            </div>
          ) : null}
          {screenshots.length > 0 ? (
            // The newest screenshots, oldest first so the last one — the
            // state of the page now — is on the right. Each opens full-size
            // in the chat's preview; the file name is the picture's name.
            <div data-testid="coding-agent-activity-screenshots" style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
              {screenshots.map((name) => (
                <button
                  key={name}
                  type="button"
                  onClick={(e) => { e.stopPropagation(); preview(name); }}
                  title={name}
                  style={{ padding: 0, border: 0, background: "none", cursor: "zoom-in", lineHeight: 0, borderRadius: 8 }}
                >
                  {/* Sized by the strip, not the file: a run's screenshots are
                      full pages, and the strip is a row of thumbnails. */}
                  {/* eslint-disable-next-line @next/next/no-img-element -- a device-served file behind cookie auth, not an optimizable asset */}
                  <img
                    src={artifactUrl(run.id, name)}
                    alt={name}
                    loading="lazy"
                    style={{ height: 64, width: 96, objectFit: "cover", objectPosition: "top", borderRadius: 8, display: "block", border: "1px solid var(--chat-line)" }}
                  />
                </button>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
      {subTotal > 0 && !settled ? (
        // One dot per sub-agent, capped so a fan-out cannot flood the card;
        // filled + pulsing while that helper is still out, hollow once it is
        // back. The per-type breakdown rides on `title` — same vocabulary as
        // the Coding Agent app's dots.
        <span
          data-testid="coding-agent-activity-subagents"
          style={{ display: "flex", alignItems: "center", gap: 4 }}
          title={Object.entries(byType).map(([k, n]) => `${n}× ${k}`).join(", ")}
        >
          {Array.from({ length: Math.min(subTotal, 12) }).map((_, i) => (
            <span
              key={i}
              className={i < subActive ? "animate-pulse" : undefined}
              style={{
                display: "inline-block",
                width: 7,
                height: 7,
                borderRadius: "50%",
                background: i < subActive ? "var(--chat-accent)" : "var(--chat-fill-3)",
              }}
            />
          ))}
          {subTotal > 12 ? <span style={{ fontSize: 11.5, color: "var(--chat-ink-3)" }}>+{subTotal - 12}</span> : null}
        </span>
      ) : null}
    </div>
  );
}

/**
 * Memoized (TASK-3060): a card is handed the same `run` object while its record
 * has not moved (the hook keeps it, `samePlainData`), and stable handlers from
 * the host, so a poll that changed another card, or a streamed chunk of the
 * chat, does not redraw this one.
 */
export default memo(CodingAgentActivityPill);
