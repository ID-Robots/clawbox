/**
 * A delegated coding run's (or team's) finish ticks its step on the chat's
 * progress card — the box does it, without an assistant turn (TASK-3662 c,
 * TASK-3512).
 *
 * Only the assistant's `progress_card` tool used to write the card, in its own
 * turns. A run the assistant delegated a step to finished, and the card went
 * on saying "0 of 4 steps done" with a spinner on that step until the
 * assistant's own check came round minutes later, or never: event turns in
 * between left it alone (17.12: an 11 h old plan over three finished PRs).
 *
 * OpenClaw only: the card is the gateway's (`progressCard.get` / `.put`,
 * docs/tools/progress-card.md); Hermes keeps none. No core change: `put` with a
 * `plan` is an operator write the box's gateway link already has. It REPLACES
 * the card and takes no expected revision (that is for clears only), so the
 * box writes back the card it has just read with one step's status changed,
 * note and all; an agent write landing between the two requests would be
 * overwritten — a window of one local round trip, and the gateway's
 * `progressCard.changed` sends every chat to read the result.
 *
 * WHICH STEP — never a guess about the work, always one of two links:
 *
 *   1. A step that names the run or team (`run-k3x9q2ab`, `team-…`, or the run
 *      a resume continues): the agent was told to put the id in the step it
 *      delegates (Clawbox.md). Exact; every such unfinished step is ticked.
 *   2. Else the step that was IN PROGRESS on that chat's card when the work was
 *      delegated, as the box saw it just after the delegating turn
 *      ({@link noteDelegatedStep}) — only when the card had been written around
 *      the delegation, so an old plan's first step (17.12) is never taken for
 *      the run's — and only while that step still reads the same and is not
 *      done. Work that finishes before that note is due reads the card at the
 *      finish by the same rule, if nobody has written it since. Text alone is
 *      no proof of ownership, so this link ticks nothing when it is ambiguous:
 *      two unfinished steps read the same, or other work of the same chat that
 *      is still running noted the same step.
 *
 * Only a run that really completed ticks: not one that failed, was stopped or
 * gave up, nor one whose declared deliverable is missing or that left work
 * running. Ticks of one chat's card are made one after another, so two runs
 * ending together cannot write back each other's older copy.
 * The rest of the card stays the assistant's: its own check after the finish
 * notice updates it as before.
 */

import { getActiveHarness } from "@/lib/harness";
import { MAIN_CHAT_ORIGIN, isChatOriginKey } from "@/lib/chat-tabs";
import { kvGet, kvGetAll, kvUpdateStrict } from "@/lib/kv-store";

export type CardStepStatus = "pending" | "in_progress" | "completed";
export interface CardStep {
  step: string;
  status: CardStepStatus;
}

/** Delegated work as the card tick needs it: the ids a step may name, and the chat that delegated it. */
export interface DelegatedWork {
  /** The run's or team's id first; then any id a step may know it by (the run a resume continues). */
  ids: string[];
  /** When the work was started (CodingRun.startedAt, TeamBoard.createdAt), for a finish that came before the note. */
  startedAt?: number;
  /** CodingRun/TeamBoard `originSessionKey`: `main` or the owner's tab. Absent: no chat delegated it. */
  originSessionKey?: string | null;
}

/** Where the step in progress at delegation is kept, per run or team. */
export const DELEGATED_STEP_KEY_PREFIX = "coding-card-step:";
const MAX_DELEGATED_STEP_RECORDS = 200;
/** How long after the start the delegating turn has had to write its card. */
export const DELEGATED_STEP_SNAPSHOT_DELAY_MS = 45_000;
/** A card last written longer than this before the delegation is an older plan, not the delegating turn's. */
export const DELEGATION_WINDOW_MS = 15 * 60_000;
const GATEWAY_TIMEOUT_MS = 10_000;

const WORK_ID_RE = /^(?:run|team)-[a-z0-9]{1,32}$/;
/** A run's or team's id as the box makes them: 8 base36 characters (newRunId, coding-team-board.ts). */
const ANY_WORK_ID_RE = /\b(?:run|team)-[a-z0-9]{8}\b/i;
/** The chat's "Waiting for you: <what>" (chat-progress-card.ts): a step blocked on the owner, never ticked. */
const WAITING_RE = /^waiting (?:for|on) you\s*[:—–-]\s*\S/i;

function escapeRe(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function namesId(step: string, id: string): boolean {
  return new RegExp(`(?:^|[^a-z0-9-])${escapeRe(id)}(?![a-z0-9])`, "i").test(step);
}

/** The card's plan as the gateway answered it, or null when it has none the box can safely write back. */
export function readCardSteps(card: unknown): CardStep[] | null {
  if (!card || typeof card !== "object") return null;
  const raw = (card as { steps?: unknown }).steps;
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const steps: CardStep[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") return null;
    const { step, status } = entry as { step?: unknown; status?: unknown };
    if (typeof step !== "string" || (status !== "pending" && status !== "in_progress" && status !== "completed")) return null;
    steps.push({ step, status });
  }
  return steps;
}

/**
 * The plan with the delegated work's step(s) ticked, or null when nothing
 * changes. `delegatedStep` is the text of the step in progress at delegation
 * ({@link noteDelegatedStep}); it is used only when no step names the work.
 */
export function tickDelegatedSteps(steps: readonly CardStep[], ids: readonly string[], delegatedStep: string | null): CardStep[] | null {
  const wanted = ids.filter((id) => WORK_ID_RE.test(id));
  const named = steps.map((s) => wanted.some((id) => namesId(s.step, id)));
  let targets = named.some(Boolean) ? named : steps.map(() => false);
  if (!named.some(Boolean) && delegatedStep !== null) {
    // Only when the text names ONE unfinished step: with two, which one this work did is not known.
    const matches = steps.map((s) => s.step === delegatedStep && s.status !== "completed");
    if (matches.filter(Boolean).length === 1) targets = matches;
  }
  let changed = false;
  const out = steps.map((s, i) => {
    if (!targets[i] || s.status === "completed" || WAITING_RE.test(s.step.trim())) return s;
    changed = true;
    return { step: s.step, status: "completed" as const };
  });
  return changed ? out : null;
}

/**
 * The step a delegation takes from a card read just after it: the one in
 * progress, when the card was written around the delegation (not an old plan
 * left on screen), is not waiting for the owner and does not name some other
 * run or team. Null otherwise.
 */
export function delegatedStepOf(card: unknown, startedAt: number, ids: readonly string[], notAfter: number = Infinity): string | null {
  const steps = readCardSteps(card);
  if (!steps) return null;
  const updatedAt = (card as { updatedAt?: unknown }).updatedAt;
  if (typeof updatedAt !== "number" || !Number.isFinite(updatedAt) || updatedAt < startedAt - DELEGATION_WINDOW_MS || updatedAt > notAfter) return null;
  const active = steps.find((s) => s.status === "in_progress");
  if (!active || WAITING_RE.test(active.step.trim())) return null;
  const other = ANY_WORK_ID_RE.exec(active.step)?.[0]?.toLowerCase();
  if (other && !ids.includes(other)) return null;
  return active.step;
}

/** The gateway session a chat origin names: null for the main conversation (the hello's key), the tab's key otherwise. */
function sessionOf(origin: string): string | null {
  return origin === MAIN_CHAT_ORIGIN ? null : origin;
}

async function readCard(origin: string): Promise<unknown> {
  const { gatewayWsSessionCall } = await import("@/lib/openclaw-gateway-ws");
  const answer = await gatewayWsSessionCall("progressCard.get", sessionOf(origin), {}, { timeoutMs: GATEWAY_TIMEOUT_MS });
  return answer.card ?? null;
}

/**
 * Just after a run or team is delegated from a chat, remember the step in
 * progress on that chat's card — once the delegating turn has had time to
 * write it. Fire and forget: never throws, and a box restarted in between
 * simply has only the run-id link at the finish.
 */
export function noteDelegatedStep(
  work: DelegatedWork & { startedAt: number },
  delayMs: number = DELEGATED_STEP_SNAPSHOT_DELAY_MS,
): void {
  const origin = work.originSessionKey;
  const id = work.ids[0];
  if (!origin || !isChatOriginKey(origin) || !id || !WORK_ID_RE.test(id)) return;
  const timer = setTimeout(() => {
    void snapshot(id, origin, work).catch((err: unknown) => {
      console.warn("[coding-agent] could not read the card %s was delegated from: %s", id, err instanceof Error ? err.message : String(err));
    });
  }, delayMs);
  (timer as { unref?: () => void }).unref?.();
}

async function snapshot(id: string, origin: string, work: DelegatedWork & { startedAt: number }): Promise<void> {
  if (finished.has(id) || (await getActiveHarness()) !== "openclaw") return;
  const step = delegatedStepOf(await readCard(origin), work.startedAt, work.ids);
  // Read again after the card: the work may have finished while it was read.
  if (step === null || finished.has(id)) return;
  // Strict: kv.json is shared, and a store that cannot be read must not be written back as this note alone.
  try {
    kvUpdateStrict((data) => {
      const names = Object.keys(data).filter((name) => name.startsWith(DELEGATED_STEP_KEY_PREFIX));
      // Oldest first past the cap: a completed run's record goes at its finish; a failed one's waits for its resume.
      for (const name of names.slice(0, Math.max(0, names.length - MAX_DELEGATED_STEP_RECORDS + 1))) delete data[name];
      // Checked again at the write: CodeQL does not follow noteDelegatedStep's check across the timer.
      if (WORK_ID_RE.test(id)) data[`${DELEGATED_STEP_KEY_PREFIX}${id}`] = JSON.stringify({ origin, step });
    });
  } catch (err) {
    console.warn("[coding-agent] could not note the step %s was delegated from: %s", id, err instanceof Error ? err.message : String(err));
  }
}

/** The step noted for the work — under its own id, else under the run a resume continues — from the same chat. */
function delegatedStepFor(ids: readonly string[], origin: string): string | null {
  for (const id of ids) {
    if (!WORK_ID_RE.test(id)) continue;
    try {
      const raw = kvGet(`${DELEGATED_STEP_KEY_PREFIX}${id}`);
      const record = raw ? (JSON.parse(raw) as { origin?: unknown; step?: unknown }) : null;
      if (record && record.origin === origin && typeof record.step === "string") return record.step;
    } catch {
      /* an unreadable record is no link */
    }
  }
  return null;
}

/**
 * Whether other work of the same chat that has not ended noted the same step:
 * then the step's text does not tell which of them it belongs to.
 */
function noteHeldByOtherWork(ids: readonly string[], origin: string, step: string): boolean {
  for (const [name, raw] of Object.entries(kvGetAll(DELEGATED_STEP_KEY_PREFIX))) {
    if (ids.includes(name.slice(DELEGATED_STEP_KEY_PREFIX.length))) continue;
    try {
      const record = JSON.parse(raw) as { origin?: unknown; step?: unknown; ended?: unknown };
      if (record.origin === origin && record.step === step && record.ended !== true) return true;
    } catch {
      /* an unreadable record holds nothing */
    }
  }
  return false;
}

/** Work that ended without completing keeps its note for a resume, marked as no longer running. */
function markNotesEnded(ids: readonly string[]): void {
  try {
    // A plain look first, so work that noted nothing writes nothing; then one strict write.
    const notes = ids.filter((id) => WORK_ID_RE.test(id)).map((id) => `${DELEGATED_STEP_KEY_PREFIX}${id}`).filter((name) => kvGet(name) !== null);
    if (notes.length === 0) return;
    kvUpdateStrict((data) => {
      for (const name of notes) {
        try {
          if (Object.hasOwn(data, name)) data[name] = JSON.stringify({ ...JSON.parse(data[name]), ended: true });
        } catch {
          /* the record ages out past the cap */
        }
      }
    });
  } catch (err) {
    console.warn("[coding-agent] could not mark the step note of %s ended: %s", ids[0], err instanceof Error ? err.message : String(err));
  }
}

/** Work whose finish has been handled: a snapshot timer still pending for it writes nothing. */
const finished = new Set<string>();
/** The tick in flight per chat, so that chat's ticks run one after another. */
const ticking = new Map<string, Promise<unknown>>();

/**
 * The finish: tick the work's step on the card of the chat that delegated it.
 * `completed` says the work really is done (see the header). Answers what it
 * did, for the log and the tests; never throws.
 */
export async function tickDelegatedStepOnCard(
  work: DelegatedWork & { completed: boolean },
): Promise<"ticked" | "unchanged" | "skipped" | "failed"> {
  const origin = work.originSessionKey;
  const id = work.ids[0];
  if (!origin || !isChatOriginKey(origin) || !id || !WORK_ID_RE.test(id)) return "skipped";
  // Every ending, completed or not: a note still due for this work must not be taken after it ended.
  finished.add(id);
  if (finished.size > 500) finished.delete(finished.values().next().value as string);
  if (!work.completed) {
    markNotesEnded(work.ids);
    return "skipped";
  }
  const previous = ticking.get(origin) ?? Promise.resolve();
  const mine = previous.catch(() => undefined).then(() => tick(origin, id, work.ids, work.startedAt));
  ticking.set(origin, mine);
  try {
    return await mine;
  } finally {
    if (ticking.get(origin) === mine) ticking.delete(origin);
  }
}

async function tick(origin: string, id: string, ids: readonly string[], startedAt?: number): Promise<"ticked" | "unchanged" | "skipped" | "failed"> {
  try {
    if ((await getActiveHarness()) !== "openclaw") return "skipped";
    const card = await readCard(origin);
    const steps = readCardSteps(card);
    // No note yet — a run done before the note was due (DELEGATED_STEP_SNAPSHOT_DELAY_MS):
    // the card itself, if it is still as the delegating turn left it.
    const delegated = delegatedStepFor(ids, origin)
      ?? (startedAt !== undefined ? delegatedStepOf(card, startedAt, ids, startedAt + DELEGATED_STEP_SNAPSHOT_DELAY_MS) : null);
    // A step that names this work is ticked whatever; the text link only when no other running work holds it too.
    const shared = delegated !== null && noteHeldByOtherWork(ids, origin, delegated);
    const next = steps ? tickDelegatedSteps(steps, ids, shared ? null : delegated) : null;
    if (!next) return "unchanged";
    const markdown = typeof (card as { markdown?: unknown }).markdown === "string" ? (card as { markdown: string }).markdown : "";
    const { gatewayWsSessionCall } = await import("@/lib/openclaw-gateway-ws");
    await gatewayWsSessionCall(
      "progressCard.put",
      sessionOf(origin),
      { plan: next, ...(markdown.trim() ? { markdown } : {}) },
      { timeoutMs: GATEWAY_TIMEOUT_MS },
    );
    console.info("[coding-agent] %s finished: its step on the chat's progress card is ticked", id);
    return "ticked";
  } catch (err) {
    console.warn("[coding-agent] could not tick the step of %s on the chat's progress card: %s", id, err instanceof Error ? err.message : String(err));
    return "failed";
  } finally {
    // Done work needs its notes no more — its own and the run it continued — in one strict write.
    try {
      const notes = ids.filter((done) => WORK_ID_RE.test(done)).map((done) => `${DELEGATED_STEP_KEY_PREFIX}${done}`).filter((name) => kvGet(name) !== null);
      if (notes.length > 0) {
        kvUpdateStrict((data) => {
          for (const name of notes) delete data[name];
        });
      }
    } catch (err) {
      console.warn("[coding-agent] could not drop the step notes of %s: %s", id, err instanceof Error ? err.message : String(err));
    }
  }
}
