/**
 * HELP ROUNDS — the assistant helping a change its fix-round cap stopped
 * (TASK-4088), the pure half: the record a run or a team keeps of each time,
 * and when the owner is told.
 *
 * At the cap the assistant is asked first, whoever started the work. Each time
 * it sends the work back is one help round, kept with what was open, what it
 * said and how it ended. After HELP_ROUNDS_BEFORE_OWNER that did not clear it
 * the owner gets one card — an alert, never a stop: the assistant is still
 * asked at every stop after it.
 */
import { oneSentence } from "./coding-fix-rounds";
import { MAX_RUN_MESSAGE_CHARS } from "./coding-run-messages";
import { redactCredentialShapes } from "./incident-sanitize";

/** Rounds of the assistant's help that did not clear a change before the owner is told once. */
export const HELP_ROUNDS_BEFORE_OWNER = 3;
/** Help rounds one change keeps, the newest. */
const MAX_HELP_ROUNDS_KEPT = 30;
/** The assistant's guidance as the record keeps it once its round is over; the round at work keeps it whole, for the workers and fix runs that read it there. */
const MAX_HELP_GUIDANCE_CHARS = 1_000;
/** One open point as the ask carries it. */
const MAX_HELP_POINT_CHARS = 400;

/** How a help round ended: its work still going, the change cleared, still open, or handed to the owner. */
export const HELP_ROUND_OUTCOMES = ["working", "cleared", "open", "owner"] as const;
export type HelpRoundOutcome = (typeof HELP_ROUND_OUTCOMES)[number];

/** One time the assistant helped a change the cap stopped, as its run or team keeps it. */
export interface HelpRound {
  at: number;
  /** What was open, in one sentence. */
  open: string;
  /** What the assistant told the run as it resumed it, redacted and bounded; "" when it said nothing. */
  guidance: string;
  outcome: HelpRoundOutcome;
}

/** The assistant asked about a stop: when, and whether its chat was told. */
export interface AssistantWake {
  at: number;
  told: boolean;
  /** The owner has been asked too, so nobody asks them again about this stop. */
  owner?: boolean;
}

/** The rounds with the one at work ended as `outcome`; the same list when none is. */
export function endHelpRound(rounds: readonly HelpRound[] | null | undefined, outcome: HelpRoundOutcome): HelpRound[] {
  return (rounds ?? []).map((r) => (r.outcome === "working" ? { ...r, guidance: keptGuidance(r.guidance, outcome), outcome } : r));
}

function keptGuidance(text: string, outcome: HelpRoundOutcome): string {
  const max = outcome === "working" ? MAX_RUN_MESSAGE_CHARS : MAX_HELP_GUIDANCE_CHARS;
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** The rounds with one more on them. Credentials by shape are taken out here; what the run was handed, by the caller. */
export function addHelpRound(rounds: readonly HelpRound[] | null | undefined, round: { at: number; open: string; guidance: string; outcome: HelpRoundOutcome }): HelpRound[] {
  return [...endHelpRound(rounds, "open"), {
    at: round.at,
    open: oneSentence(redactCredentialShapes(round.open)),
    guidance: keptGuidance(redactCredentialShapes(round.guidance).trim(), round.outcome),
    outcome: round.outcome,
  }].slice(-MAX_HELP_ROUNDS_KEPT);
}

/** The rounds that left the change open since the owner was last told of it. */
export function openHelpRounds(rounds: readonly HelpRound[] | null | undefined): HelpRound[] {
  const all = rounds ?? [];
  return all.slice(all.findLastIndex((r) => r.outcome === "owner" || r.outcome === "cleared") + 1).filter((r) => r.outcome === "open");
}

/** The rounds with the last one marked as the one the owner was told after. */
export function handHelpToOwner(rounds: readonly HelpRound[] | null | undefined): HelpRound[] {
  return (rounds ?? []).map((r, i, all) => (i === all.length - 1 ? { ...r, outcome: "owner" as const } : r));
}

/** Stored help rounds, every bad one dropped. */
export function parseHelpRounds(raw: unknown): HelpRound[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((r): HelpRound[] => {
    const v = r as Partial<HelpRound> | null;
    if (!v || typeof v.at !== "number" || !Number.isFinite(v.at) || !(HELP_ROUND_OUTCOMES as readonly unknown[]).includes(v.outcome)) return [];
    return [{ at: v.at, open: typeof v.open === "string" ? v.open.slice(0, 300) : "", guidance: typeof v.guidance === "string" ? keptGuidance(v.guidance, v.outcome!) : "", outcome: v.outcome! }];
  }).slice(-MAX_HELP_ROUNDS_KEPT);
}

/** A stored wake, or null. */
export function parseAssistantWake(raw: unknown): AssistantWake | null {
  const w = raw as { at?: unknown; told?: unknown } | null | undefined;
  return w && typeof w === "object" && typeof w.at === "number" ? { at: w.at, told: w.told === true, ...((w as AssistantWake).owner === true ? { owner: true } : {}) } : null;
}

/** What a builder is asked to say, and `saysNothingToFix` reads, when another round cannot help. */
export const NOTHING_TO_FIX_ASK = 'If there is nothing to fix, or a check cannot be met as it is written, change nothing for it and say so in your last line: "Nothing to fix: <why>" or "Cannot be met: <which check, and why>".';

/** Whether a run's own closing words — its last line — say another round would not help: nothing to fix, or a check that cannot be met. */
export function saysNothingToFix(text: string | null | undefined): boolean {
  const last = (text ?? "").trimEnd().split("\n").at(-1)!;
  return /\bnothing (?:left |more |else )?to fix\b|\bno (?:code )?(?:fix|change)(?:es|s)? (?:is |are |was |were )?(?:needed|required|possible)\b|\b(?:can ?not|can['’]t|could not) (?:possibly )?be (?:met|satisfied|passed)\b/i.test(last);
}

// ── The words of the ask, for a run's and a team's ──

/** Whether the owner knows: once the assistant's help did not clear it often enough, or a round before was handed to them and nothing has cleared since. */
export function ownerToldWords(rounds: readonly HelpRound[] | null | undefined): string {
  const open = openHelpRounds(rounds).length;
  if (open >= HELP_ROUNDS_BEFORE_OWNER) return `Your last ${open} rounds of help did not clear it, so the owner is told too. Nothing is on hold: keep helping.`;
  return rounds?.findLast((r) => r.outcome === "owner" || r.outcome === "cleared")?.outcome === "owner"
    ? "The owner was already told of it. Nothing is on hold: keep helping."
    : "You are asked first: the owner was not.";
}

/** The points a stop left open, one per line, cleaned and bounded. */
export function helpPoints(points: readonly string[]): string {
  return points.map((p) => `- ${redactCredentialShapes(p).replace(/\s+/g, " ").trim().slice(0, MAX_HELP_POINT_CHARS)}`).join("\n");
}

/** The other way on from the cap, for a run the assistant started itself whose checks failed (TASK-4087): the owner's run is only theirs to accept. */
export const ACCEPT_WORDS = "When you checked the work yourself and it is good as it is, accept it instead: coding_agent_resume with accept true, and what you checked as message.";

/** Whether the assistant may take a run as it is, for the words that name it: one it started that gave up on its checks, no team's (one run for a whole plan included), and not one the owner kept. The acceptance route decides. */
export function assistantMayAccept(run: { source: string; status: string; team?: unknown; teamPlan?: boolean; acceptance?: { state: string } | null; fixRounds?: { stop: { ownerLeft?: boolean } | null } | null }): boolean {
  return run.source === "agent" && run.status === "gave_up" && run.acceptance?.state === "failed" && !run.team && !run.teamPlan && !run.fixRounds?.stop?.ownerLeft;
}

/** What stays the owner's, and how a point is handed to them. */
export const HAND_OVER_WORDS = "Merging, approvals and what the owner wants stay the owner's: for a point only they can decide, call coding_agent_resume with ask_owner true and the question as message, which gives them a card instead of a round.";
