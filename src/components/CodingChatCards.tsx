"use client";

import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useT } from "@/lib/i18n";
import { useCodingAgentActivity, type CodingAgentActivity, type TeamActivity } from "@/lib/use-coding-agent-activity";
import { useCodingRunAutoHide } from "@/lib/use-coding-run-auto-hide";
import { useDismissedCodingRuns } from "@/lib/use-dismissed-coding-runs";
import {
  dispatchOpenApp,
  dispatchOpenCodingRun,
  dispatchOpenCodingTeam,
  NEW_APP_EVENT,
  onStandaloneAppPage,
  STANDALONE_CANVAS_PARAM,
  standaloneAppHref,
} from "@/lib/ui-events";
import type { CodingRunStatus } from "@/lib/coding-agent-status";
import { MAIN_CHAT_ORIGIN } from "@/lib/chat-tabs";
import { pauseReasonText } from "@/lib/coding-pause-reason-copy";
import { CLAWDLE_APP_ID, safeCanvasId } from "@/lib/clawdle/model";
import { useClawdleChatCards, type ClawdleChatCardsState } from "@/lib/clawdle/use-clawdle-chat-cards";
import ClawdleChatCard from "./ClawdleChatCard";
import CodingAgentActivityPill, { type CodingAgentCardLabels } from "./CodingAgentActivityPill";
import CodingTeamActivityCard, { type CodingTeamCardLabels } from "./CodingTeamActivityCard";
import NewAppWizardCard, { DEFAULT_MAX_TASK_CHARS } from "./NewAppWizardCard";
import PopoutWindow from "./PopoutWindow";

/**
 * The chat's coding cards — ONE host for the mascot popup (ChatPopup) and the
 * full-page chat (ChatApp, `/app/clawbox`, what a phone lands on).
 *
 * Three cards of one family live in the transcript's main tab after the tool
 * pills: the Create card ("A new app for your desktop", NewAppWizardCard,
 * unchanged), one card per coding TEAM (CodingTeamActivityCard, new) and one
 * per coding run of its own (CodingAgentActivityPill) — teams before runs,
 * oldest first within each. The full-page chat had none of them until the
 * 2026-10-30 redesign; the popup kept its own copy of the wiring. This file
 * is that wiring once:
 *
 * - `useCodingChatCards(active)` — the one poller (use-coding-agent-activity:
 *   runs and teams on one beat, 5 s live / 30 s idle, visibility-gated,
 *   slim), the owner's put-away set (use-dismissed-coding-runs, the kv list,
 *   a team keyed `team:<id>` in the same list) and the auto-hide of a card
 *   whose work finished cleanly (use-coding-run-auto-hide, a `done` team
 *   counted like a `completed` run), with the 🤖 chip's count. The poll is
 *   box-wide; `cardsForChat(cards, chatSession)` narrows what one chat
 *   shows to the runs and teams asked for FROM it (TASK-3059).
 * - `CodingChatCards` — the cards themselves, with Open handing the app a
 *   run id or a team id in a NORMAL window (never maximized;
 *   `chat-run-card-view.test.ts` pins the call) and × asking the host to
 *   put the card away.
 * - Clawdle's canvas cards (TASK-2881): a canvas the agent presented in the
 *   chat, live (ClawdleChatCard), after the coding cards; their list is
 *   `cards.clawdle` (use-clawdle-chat-cards), behind the same `active` gate,
 *   nudged by the chat on a `clawdle_*` tool event.
 * - `useNewAppCard` / `NewAppToggleButton` / `NewAppCardSlot` — the
 *   composer's `+`, its gate (`coding-agent/status` says the wizard is not
 *   done → the Coding Agent app opens instead; `chat-new-app-gate.test.tsx`),
 *   the `NEW_APP_EVENT` hand-off from the app's own buttons and from the
 *   assistant's `ui_open_card`, and the card over the composer.
 *
 * `openFromChat(open)` is the chat's own: on a phone the chat gets out of
 * the way of the window it opens; on a desktop it stays.
 */

const NO_RUNS: CodingAgentActivity[] = [];
const NO_TEAMS: TeamActivity[] = [];

/** The dismissed-set key of a team's card, beside the runs' plain ids. */
export function teamCardKey(teamId: string): string {
  return `team:${teamId}`;
}

/** A team as the auto-hide clock reads it: `done` is the clean finish, like a run's `completed`. */
function teamAsRunState(team: TeamActivity): { id: string; status: CodingRunStatus } {
  const status: CodingRunStatus = team.status === "done" ? "completed"
    : team.status === "failed" ? "failed"
      : team.status === "stopped" ? "stopped"
        : "running";
  return { id: teamCardKey(team.id), status };
}

export interface CodingChatCardsState {
  /** Every run the poller holds (its own runs; members hide behind their team). */
  runs: CodingAgentActivity[];
  teams: TeamActivity[];
  /** Something may be STARTING (a coding run or team tool went by): re-read now, on the quick beat for a while. */
  nudge: () => void;
  /** Something changed (a status tool, Pause/Resume): re-read now, on the usual beat. */
  refresh: () => void;
  /** Cards the owner put away with ×, by run id or `team:<id>`. */
  dismissed: ReadonlySet<string>;
  /** Put a card away for good, by run id or team key. */
  dismiss: (key: string) => void;
  /** Cards counting down to leaving on their own; keys as above. */
  finishing: ReadonlySet<string>;
  /** Cards that left on their own. */
  hidden: ReadonlySet<string>;
  /** Bring back every card that left on its own. */
  restore: () => void;
  /** What is on screen: not put away, not gone on its own. */
  shownRuns: CodingAgentActivity[];
  shownTeams: TeamActivity[];
  /** How many cards the 🤖 chip would bring back. */
  autoHiddenCount: number;
  /** The Clawdle canvases presented in the chat; its `nudge` is for a `clawdle_*` tool event. */
  clawdle: ClawdleChatCardsState;
}

/**
 * The cards' state for one chat. `onAutoHide(key)` fires as a card's clock
 * runs out, while it is still in the document (ChatPopup moves the keyboard
 * focus off it).
 */
export function useCodingChatCards(
  active: boolean,
  onAutoHide?: (key: string) => void,
  /**
   * `idlePoll`: re-ask on a slow beat while nothing is live — for a page with
   * no ring of desktop notices (ChatApp). `runs: false`: a chat that draws no
   * run card (a ClawBox user's) asks the box for none; its Clawdle canvases
   * still come (they stay on `active`).
   */
  options?: { idlePoll?: boolean; runs?: boolean },
): CodingChatCardsState {
  const runsActive = active && options?.runs !== false;
  const activity = useCodingAgentActivity(runsActive, options);
  // A host test may stub the hook with the old `{ runs, nudge }` shape; the
  // fallbacks are module constants so the memos below see one identity.
  const runs = activity.runs ?? NO_RUNS;
  const teams = activity.teams ?? NO_TEAMS;
  const { dismissed, dismiss } = useDismissedCodingRuns(runsActive);
  const outcomes = useMemo(() => [...teams.map(teamAsRunState), ...runs], [teams, runs]);
  // The auto-hide hook reads `onAutoHide` through its own ref, so a fresh
  // function each render restarts no clock.
  const { finishing, hidden, restore } = useCodingRunAutoHide(outcomes, onAutoHide);
  const shownRuns = useMemo(() => runs.filter((run) => !dismissed.has(run.id) && !hidden.has(run.id)), [runs, dismissed, hidden]);
  const shownTeams = useMemo(() => teams.filter((team) => !dismissed.has(teamCardKey(team.id)) && !hidden.has(teamCardKey(team.id))), [teams, dismissed, hidden]);
  const autoHiddenCount = runs.filter((run) => hidden.has(run.id) && !dismissed.has(run.id)).length
    + teams.filter((team) => hidden.has(teamCardKey(team.id)) && !dismissed.has(teamCardKey(team.id))).length;
  const clawdleState = useClawdleChatCards(active);
  const { cards: clawdleCards, shown: clawdleShown, nudge: clawdleNudge, dismiss: clawdleDismiss } = clawdleState;
  const clawdle = useMemo<ClawdleChatCardsState>(
    () => ({ cards: clawdleCards, shown: clawdleShown, nudge: clawdleNudge, dismiss: clawdleDismiss }),
    [clawdleCards, clawdleShown, clawdleNudge, clawdleDismiss],
  );
  const nudge = activity.nudge;
  // A host test may stub the poller with the old `{ runs, nudge }` shape.
  const refresh = activity.refresh ?? activity.nudge;
  // ONE object while nothing in it moved (TASK-3060): the chat re-renders on
  // every streamed chunk, and a fresh object here made `cardsForChat` and
  // every card below it redraw with it.
  return useMemo(
    () => ({ runs, teams, nudge, refresh, dismissed, dismiss, finishing, hidden, restore, shownRuns, shownTeams, autoHiddenCount, clawdle }),
    [runs, teams, nudge, refresh, dismissed, dismiss, finishing, hidden, restore, shownRuns, shownTeams, autoHiddenCount, clawdle],
  );
}

/** A task as two attempts at it are compared: case and spacing aside. */
function taskKey(task: string): string {
  return task.trim().replace(/\s+/g, " ").toLowerCase();
}

/** The outcomes a relaunch makes old news: the run gave up or did not finish (a refused start included). */
const RELAUNCHED_STATUSES: ReadonlySet<string> = new Set(["failed", "gave_up"]);

/**
 * The failed runs of one chat that a NEWER run took over (TASK-3060): a run
 * that continues it (`resumedFrom`: Continue, a resume, Fix CI); another try
 * at the same parent (two continuations of one run — their box-written task
 * text says nothing, so only the parent counts); or, for a fresh run, the
 * same task asked for again in the same project — a start refused for a
 * missing folder, then asked for once more (a refused start may name no
 * project at all). Their failure is old news while the task runs again, so
 * the card goes; the Coding Agent app keeps the record. Ties on the start
 * time go to the id, so two attempts never take each other's card.
 */
export function relaunchedFailures(runs: readonly CodingAgentActivity[]): ReadonlySet<string> {
  const out = new Set<string>();
  for (const old of runs) {
    if (!RELAUNCHED_STATUSES.has(old.status)) continue;
    const key = taskKey(old.task ?? "");
    for (const next of runs) {
      if (next === old) continue;
      const newer = next.startedAt > old.startedAt || (next.startedAt === old.startedAt && next.id > old.id);
      if (!newer) continue;
      const sameAttempt = old.resumedFrom !== undefined || next.resumedFrom !== undefined
        ? next.resumedFrom !== undefined && next.resumedFrom === old.resumedFrom
        : key !== "" && taskKey(next.task ?? "") === key
          && (old.projectId === null || next.projectId === null || old.projectId === next.projectId);
      if (next.resumedFrom === old.id || sameAttempt) {
        out.add(old.id);
        break;
      }
    }
  }
  return out;
}

/**
 * The cards ONE chat shows: the runs and teams whose record names this chat
 * as the one that asked for them (`originSessionKey`, the run and team routes'
 * `findChatOrigin`; `chatSession` is the chat's `chatOriginKey`, null for a
 * chat no record can name — a ClawBox user's — which shows none). Work another
 * chat asked for, the owner's own click from the Coding Agent app, and a
 * record from before the field show in the Coding Agent app alone — a card
 * here claimed the work belonged to whichever chat happened to be open.
 * Clawdle's canvases are no coding work and stay where they were: in the main
 * conversation alone (`mainTab`). The poll, the put-away set and the auto-hide clocks stay
 * box-wide; only what is drawn, and the 🤖 chip's count, are narrowed.
 */
export function cardsForChat(cards: CodingChatCardsState, chatSession: string | null, mainTab = chatSession === MAIN_CHAT_ORIGIN): CodingChatCardsState {
  // The same answer for the same cards and chat (TASK-3060): the host calls
  // this on every render, and fresh arrays here redrew every card below.
  const cacheKey = `${chatSession ?? ""}\u0000${mainTab ? 1 : 0}`;
  let perCards = forChatCache.get(cards);
  const hit = perCards?.get(cacheKey);
  if (hit) return hit;
  const own = (item: { originSessionKey?: string }) => chatSession !== null && item.originSessionKey === chatSession;
  const relaunched = relaunchedFailures(cards.runs.filter(own));
  const shownRun = (run: CodingAgentActivity) => own(run) && !relaunched.has(run.id);
  const out: CodingChatCardsState = {
    ...cards,
    shownRuns: cards.shownRuns.filter(shownRun),
    shownTeams: cards.shownTeams.filter(own),
    autoHiddenCount: cards.runs.filter((run) => shownRun(run) && cards.hidden.has(run.id) && !cards.dismissed.has(run.id)).length
      + cards.teams.filter((team) => own(team) && cards.hidden.has(teamCardKey(team.id)) && !cards.dismissed.has(teamCardKey(team.id))).length,
    clawdle: mainTab || !cards.clawdle ? cards.clawdle : { ...cards.clawdle, shown: [] },
  };
  if (!perCards) {
    perCards = new Map();
    forChatCache.set(cards, perCards);
  }
  perCards.set(cacheKey, out);
  return out;
}

/** `cardsForChat`'s answers, per cards state and chat; a state that is gone takes its answers with it. */
const forChatCache = new WeakMap<CodingChatCardsState, Map<string, CodingChatCardsState>>();

type T = ReturnType<typeof useT>["t"];

/** The run card's words, from the catalogue. */
export function runCardLabels(t: T): CodingAgentCardLabels {
  return {
    running: t("codingAgent.chatWorking"),
    runningOwner: t("codingAgent.chatWorkingOwner"),
    completed: t("codingAgent.chatFinished"),
    failed: t("codingAgent.chatFailed"),
    stopped: t("codingAgent.chatStopped"),
    paused: t("codingAgent.chatPaused"),
    draft: t("codingAgent.chatDraft"),
    // Waiting for a slot: the box runs as many at once as the owner allows.
    queued: t("codingAgent.chatQueued"),
    // Its work done, the box running the project's finish steps on it.
    finishing: t("codingAgent.chatFinishing"),
    // A run that worked and did not leave the deliverable behind: its own
    // word, because "did not finish" would read as a fault and the one
    // thing that helps here is opening it and resuming.
    gave_up: t("codingAgent.chatGaveUp"),
    timeLeft: t("codingAgent.timeLeft"),
    // A template, not a sentence: the card fills in the count.
    agents: t("codingAgent.chatAgents"),
    tokensWord: t("codingAgent.tokensWord"),
    liveWork: t("codingAgent.chatLiveWork"),
    showDetails: t("codingAgent.showDetails"),
    hideDetails: t("codingAgent.hideDetails"),
    thinking: t("codingAgent.thinking"),
    filesTouched: t("codingAgent.chatFilesTouched"),
    turns: t("codingAgent.chatTurns"),
    plan: t("codingAgent.chatPlan"),
    done: t("codingAgent.chatDone"),
    now: t("codingAgent.chatNow"),
    more: t("codingAgent.chatMore"),
    busy: t("codingAgent.chatBusy"),
    dismiss: t("codingAgent.chatDismiss"),
    needsYou: t("codingAgent.chatNeedsYou"),
    files: t("codingAgent.chatFiles"),
    pr: t("codingAgent.chatPr"),
    // The Pause / Resume control: the app's own words for the same routes.
    pause: t("codingAgent.pause"),
    resume: t("codingAgent.resume"),
    pausing: t("codingAgent.chatPausing"),
    resuming: t("codingAgent.chatResuming"),
    pauseFailed: t("codingAgent.pauseFailed"),
    resumeFailed: t("codingAgent.resumeFailed"),
    // On its way to its first step, and refused (src/lib/coding-start-phase.ts).
    starting: t("codingAgent.start.starting"),
    startFailed: t("codingAgent.start.failed"),
    startSteps: {
      checking: t("codingAgent.start.step.checking"),
      worktree: t("codingAgent.start.step.worktree"),
      launching: t("codingAgent.start.step.launching"),
      agent: t("codingAgent.start.step.agent"),
    },
    // One word per kind of step the card can draw as a chip — the owner's
    // language for what the harness names by tool.
    steps: {
      screenshot: t("codingAgent.chatScreenshot"),
      lookingAtPage: t("codingAgent.chatLookingAtPage"),
      openingPage: t("codingAgent.chatOpeningPage"),
      drivingPage: t("codingAgent.chatDrivingPage"),
      closingPage: t("codingAgent.chatClosingPage"),
      write: t("codingAgent.chatWrite"),
      edit: t("codingAgent.chatEdit"),
      read: t("codingAgent.chatRead"),
      plan: t("codingAgent.chatPlan"),
    },
  };
}

/** The team card's words, from the catalogue. */
export function teamCardLabels(t: T): CodingTeamCardLabels {
  return {
    queued: t("codingAgent.chatTeam.queued"),
    planning: t("codingAgent.chatTeam.planning"),
    working: t("codingAgent.chatTeam.working"),
    reviewing: t("codingAgent.chatTeam.reviewing"),
    done: t("codingAgent.chatTeam.done"),
    failed: t("codingAgent.chatTeam.failed"),
    stopped: t("codingAgent.chatTeam.stopped"),
    tasks: t("codingAgent.chatTeam.tasks"),
    pr: t("codingAgent.chatPr"),
    agents: t("codingAgent.chatAgents"),
    tokensWord: t("codingAgent.tokensWord"),
    more: t("codingAgent.chatMore"),
    showDetails: t("codingAgent.showDetails"),
    hideDetails: t("codingAgent.hideDetails"),
    dismiss: t("codingAgent.chatDismiss"),
    reason: t("codingAgent.chatTeam.reason"),
    busy: t("codingAgent.chatBusy"),
    taskState: {
      pending: t("codingAgent.chatTeam.taskPending"),
      in_progress: t("codingAgent.chatTeam.taskWorking"),
      complete: t("codingAgent.chatTeam.taskDone"),
      accepted: t("codingAgent.chatTeam.taskAccepted"),
      rejected: t("codingAgent.chatTeam.taskRejected"),
      failed: t("codingAgent.chatTeam.taskFailed"),
    },
    startFailed: t("codingAgent.start.failed"),
    startSteps: {
      planner_starting: t("codingAgent.start.team.plannerStarting"),
      planning: t("codingAgent.start.team.planning"),
      plan_ready: t("codingAgent.start.team.planReady"),
      worker_starting: t("codingAgent.start.team.workerStarting"),
    },
  };
}

/**
 * The cards, teams before runs. `onDismissRun` lets a host wrap the put-away
 * with its own focus management (ChatPopup moves the keyboard to the
 * neighbouring card); without it the card asks the state directly.
 *
 * `canControl` is the host's word that the viewer is the OWNER (`chatUser ===
 * null`): only then does a run's card carry Pause / Resume, which call the
 * run routes with the owner's session. Off by default — a card with no say
 * shows no control — so a host that forgets it hides the control rather than
 * showing one that 403s.
 */
export const CodingChatCards = memo(function CodingChatCards({ cards, openFromChat, onPreview, onDismissRun, canControl = false }: {
  cards: CodingChatCardsState;
  /** Open something outside the chat — and, on a phone, close the chat around it. */
  openFromChat: (open: () => void) => void;
  /** The chat's one full-size image preview, for a run's screenshots. */
  onPreview?: (src: string, alt: string) => void;
  onDismissRun?: (id: string) => void;
  /** The viewer may pause and resume the runs: the owner's own chat. */
  canControl?: boolean;
}) {
  const { t } = useT();
  const runLabels = useMemo(() => runCardLabels(t), [t]);
  const teamLabels = useMemo(() => teamCardLabels(t), [t]);
  const openLabel = t("codingAgent.liveView");
  const dismissRun = onDismissRun ?? cards.dismiss;
  return (
    <>
      {cards.shownTeams.map((team) => (
        <TeamCardSlot
          key={teamCardKey(team.id)}
          team={team}
          labels={teamLabels}
          openLabel={openLabel}
          openFromChat={openFromChat}
          dismiss={cards.dismiss}
          autoHiding={cards.finishing.has(teamCardKey(team.id))}
        />
      ))}
      {cards.shownRuns.map((run) => (
        <RunCardSlot
          key={run.id}
          run={run}
          labels={runLabels}
          openLabel={openLabel}
          openFromChat={openFromChat}
          onPreview={onPreview}
          dismiss={dismissRun}
          autoHiding={cards.finishing.has(run.id)}
          canControl={canControl}
          onChanged={cards.refresh}
        />
      ))}
      {cards.clawdle?.shown.map((card) => (
        <ClawdleChatCard
          key={`clawdle:${card.id}`}
          card={card}
          // Open: the Clawdle window on this canvas, a normal window like the run's —
          // on a page with no desktop (`/app/…`), Clawdle's own page on it.
          onOpen={() => openFromChat(() => {
            if (onStandaloneAppPage()) {
              window.location.assign(standaloneAppHref(CLAWDLE_APP_ID, { [STANDALONE_CANVAS_PARAM]: card.id }));
            } else {
              dispatchOpenApp(CLAWDLE_APP_ID, { meta: { canvasId: card.id } });
            }
          })}
          onDismiss={() => cards.clawdle.dismiss(card)}
        />
      ))}
    </>
  );
});

/**
 * One team's card with its handlers made HERE, per team, from the host's
 * stable ones — so the card (memoized) is handed the same props while the
 * team has not moved, and a poll that changed another card or a streamed
 * chunk of the chat leaves it alone (TASK-3060).
 */
const TeamCardSlot = memo(function TeamCardSlot({ team, labels, openLabel, openFromChat, dismiss, autoHiding }: {
  team: TeamActivity;
  labels: CodingTeamCardLabels;
  openLabel: string;
  openFromChat: (open: () => void) => void;
  dismiss: (key: string) => void;
  autoHiding: boolean;
}) {
  const id = team.id;
  // Open: the Coding Agent app on the team's own page (CodingTeamPage; the
  // app takes the id from the hand-off slot or the event). A normal window,
  // like the run's.
  const onOpen = useCallback(() => openFromChat(() => dispatchOpenCodingTeam(id)), [openFromChat, id]);
  const onDismiss = useCallback(() => dismiss(teamCardKey(id)), [dismiss, id]);
  return (
    <CodingTeamActivityCard
      team={team}
      labels={labels}
      openLabel={openLabel}
      // A team the box refused to start has no page to open.
      onOpen={team.announced ? undefined : onOpen}
      onDismiss={onDismiss}
      autoHiding={autoHiding}
    />
  );
});

/** One run's card, its handlers made per run from the host's stable ones (see TeamCardSlot). */
const RunCardSlot = memo(function RunCardSlot({ run, labels, openLabel, openFromChat, onPreview, dismiss, autoHiding, canControl, onChanged }: {
  run: CodingAgentActivity;
  labels: CodingAgentCardLabels;
  openLabel: string;
  openFromChat: (open: () => void) => void;
  onPreview?: (src: string, alt: string) => void;
  dismiss: (id: string) => void;
  autoHiding: boolean;
  canControl: boolean;
  onChanged: () => void;
}) {
  const { t, locale } = useT();
  const { id, announced } = run;
  // Open: the run's own page in the Coding Agent app — the live terminal is
  // embedded there while it runs. In a NORMAL window: the button asked for a
  // maximize once, which threw a window the owner had sized and placed to
  // full screen on every press. A start with no record yet has no page
  // either: the app's Now section shows it, and the run's page is there once
  // it lands.
  const onOpen = useCallback(
    () => openFromChat(announced ? () => dispatchOpenApp("coding") : () => dispatchOpenCodingRun(id)),
    [openFromChat, announced, id],
  );
  const onDismiss = useCallback(() => dismiss(id), [dismiss, id]);
  return (
    <CodingAgentActivityPill
      run={run}
      labels={labels}
      openLabel={openLabel}
      onOpen={onOpen}
      onPreview={onPreview}
      onDismiss={onDismiss}
      autoHiding={autoHiding}
      // Pause / Resume for the owner, and a re-read once one went through so
      // the record replaces the card's optimistic word.
      canControl={canControl}
      onChanged={onChanged}
      // Why a paused run is paused, when an allowance ran out — the same
      // sentence the run page shows (coding-pause-reason-copy.ts).
      pausedWhy={run.status === "paused" ? pauseReasonText(run.pauseReason, t, locale) : null}
    />
  );
});

// ── The Create card and its `+` ──────────────────────────────────────────────

/** What the last opener asked the Create card for; `canvas` is a Clawdle canvas to attach, numbered per hand-off. */
export interface NewAppCardOptionsState {
  project?: string;
  team?: boolean;
  canvas?: { id: string; seq: number };
}

export interface NewAppCardState {
  show: boolean;
  options: NewAppCardOptionsState;
  maxChars: number | null;
  /** Open the card as asked, no questions — the app's own hand-off. */
  open: () => void;
  close: () => void;
  /** The `+`: gated on the Coding Agent's status. */
  toggle: () => void;
}

/**
 * The Create card's state: whether it is up, what the last opener asked it
 * to open on (a project, the team switch), the task ceiling read once from
 * `coding-agent/status`, and the `+` button's gate.
 *
 * The gate: the card composes a message that asks the assistant to DELEGATE
 * the build, and until the owner has been through the Coding Agent's wizard
 * (or while its switch is off) the delegation is refused — so the press used
 * to open a form whose only outcome was a refusal. It lands on the Coding
 * Agent app instead, in a plain window, where the wizard (or the switch) is
 * the first thing on screen. Asked on EVERY press, because the answer
 * changes in the other window. A status the box cannot read opens the card
 * — never a dead button — and so does one that predates the field, since
 * only an explicit `false` is a refusal. The app's own hand-off
 * (`NEW_APP_EVENT`, also what the assistant's `ui_open_card` becomes) is
 * NOT gated: that app already sits behind its wizard.
 */
export function useNewAppCard(openFromChat: (open: () => void) => void, handOffs = true): NewAppCardState {
  const [show, setShow] = useState(false);
  const [options, setOptions] = useState<NewAppCardOptionsState>({});
  const canvasSeq = useRef(0);
  const [maxChars, setMaxChars] = useState<number | null>(null);
  const readStatus = useCallback(async (): Promise<Record<string, unknown> | null> => {
    try {
      const res = await fetch("/setup-api/coding-agent/status", { cache: "no-store" });
      if (!res.ok) return null;
      const data: unknown = await res.json();
      if (!data || typeof data !== "object") return null;
      const n = (data as { maxTaskChars?: unknown }).maxTaskChars;
      if (typeof n === "number" && Number.isFinite(n) && n > 0) setMaxChars(n);
      return data as Record<string, unknown>;
    } catch {
      return null; // the card keeps the default ceiling
    }
  }, []);
  const open = useCallback(() => {
    // The fetch sits BESIDE the setter, not inside the updater: React may run
    // an updater more than once per call, and one click must cost one request.
    if (maxChars === null) void readStatus();
    setShow(true);
  }, [maxChars, readStatus]);
  // Closing forgets what the last opener asked for: the next `+` must open a
  // fresh card, not the previous project's team form.
  const close = useCallback(() => { setShow(false); setOptions({}); }, []);
  // A second press while the status is in flight costs no second request and
  // must not toggle the card back shut the moment the first press opens it.
  const gateRef = useRef(false);
  const toggle = useCallback(() => {
    if (show) { close(); return; }
    if (gateRef.current) return;
    gateRef.current = true;
    void readStatus().then((status) => {
      gateRef.current = false;
      if (status && (status.setupComplete === false || status.enabled === false)) {
        openFromChat(() => dispatchOpenApp("coding"));
        return;
      }
      setShow(true);
    });
  }, [show, close, readStatus, openFromChat]);
  useEffect(() => {
    // One chat takes the desktop's Create hand-off: a tab's own window leaves it to the main chat.
    if (!handOffs) return;
    const onNewApp = (e: Event) => {
      const detail = (e as CustomEvent<{ project?: unknown; team?: unknown; canvasId?: unknown } | undefined>).detail;
      // A Clawdle canvas to attach (its Use as app idea): numbered, so the same
      // canvas handed over twice is attached twice, to the planner already up.
      const canvasId = safeCanvasId(detail?.canvasId);
      if (canvasId) canvasSeq.current += 1;
      setOptions({
        project: typeof detail?.project === "string" ? detail.project : undefined,
        team: detail?.team === true,
        ...(canvasId ? { canvas: { id: canvasId, seq: canvasSeq.current } } : {}),
      });
      open();
    };
    window.addEventListener(NEW_APP_EVENT, onNewApp);
    return () => window.removeEventListener(NEW_APP_EVENT, onNewApp);
  }, [open, handOffs]);
  return { show, options, maxChars, open, close, toggle };
}

/** The composer's `+`: the Create card's toggle, beside the attach and microphone buttons. */
export function NewAppToggleButton({ card }: { card: NewAppCardState }) {
  const { t } = useT();
  const on = card.show;
  return (
    <button
      type="button"
      onClick={card.toggle}
      title={t("codingAgent.createNewProject")}
      aria-label={t("codingAgent.createNewProject")}
      aria-pressed={on}
      data-testid="chat-new-app-toggle"
      style={{
        width: 36, height: 36, borderRadius: 10, border: "none",
        background: on ? "rgba(249,115,22,0.2)" : "rgba(255,255,255,0.06)",
        color: on ? "#f97316" : "rgba(255,255,255,0.4)",
        cursor: "pointer",
        display: "flex", alignItems: "center", justifyContent: "center",
        flexShrink: 0, transition: "all 0.15s",
      }}
      onMouseEnter={(e) => { e.currentTarget.style.background = "rgba(249,115,22,0.15)"; e.currentTarget.style.color = "#f97316"; }}
      onMouseLeave={(e) => { e.currentTarget.style.background = on ? "rgba(249,115,22,0.2)" : "rgba(255,255,255,0.06)"; e.currentTarget.style.color = on ? "#f97316" : "rgba(255,255,255,0.4)"; }}
    >
      <span className="material-symbols-rounded" style={{ fontSize: 22 }}>add</span>
    </button>
  );
}

/**
 * The Create PLANNER, in a window of its own (PopoutWindow — dragged,
 * resized, snapped and maximized like any desktop window) rather than the card
 * that used to sit over the composer: a plan with sections, lists and
 * pictures needs the room (2026-11-01). Mounted by the chat because the chat
 * owns its state, the `+` gate and the hand-off it ends in. Escape is the
 * planner's own (NewAppWizardCard), so it closes the planner and never the
 * conversation behind it. Nothing while it is closed.
 */
export function NewAppCardSlot({ card }: { card: NewAppCardState }) {
  const { t } = useT();
  if (!card.show) return null;
  return (
    <PopoutWindow
      title={t("codingAgent.planner.windowTitle")}
      appId="coding-planner"
      defaultWidth={1040}
      defaultHeight={720}
      onClose={card.close}
    >
      <div data-testid="chat-new-app" className="h-full">
        <NewAppWizardCard
          key={`${card.options.project ?? ""}|${card.options.team ? "team" : ""}`}
          initialProject={card.options.project}
          initialTeam={card.options.team}
          attachCanvas={card.options.canvas}
          maxTaskChars={card.maxChars ?? DEFAULT_MAX_TASK_CHARS}
          onClose={card.close}
        />
      </div>
    </PopoutWindow>
  );
}
