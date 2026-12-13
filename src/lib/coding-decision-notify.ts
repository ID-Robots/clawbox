/**
 * Telling the owner about a decision-inbox entry: once when it opens, once
 * when it closes.
 *
 * The desktop leg is the owner-notice ring (src/lib/pending-actions.ts): a
 * `coding_decision` notice under the id `coding-decision:<id>`, so the closing
 * notice replaces the opening one in the ring and a desktop recognises both
 * across polls. A chat leg (the channel the owner connected) belongs beside it
 * in this module.
 *
 * Never throws, never rejects: a notice that could not be posted costs the
 * notice, never the entry — the inbox itself is the record.
 *
 * WORDS. An entry the AGENT asked carries the run's words in `ask`; the notice
 * never repeats them. Its `message` is a fixed sentence naming the run, and the
 * words are read in the inbox, where they are shown as the run's.
 */
import type { DecisionEntry } from "@/lib/coding-decision-state";
import { pushPendingAction } from "@/lib/pending-actions";

export const DECISION_NOTICE_TYPE = "coding_decision";

export function decisionNoticeId(id: string): string {
  return `coding-decision:${id}`;
}

/** The notice's one line, in the box's own words. */
export function decisionNoticeMessage(entry: DecisionEntry, phase: "opened" | "closed"): string {
  const who = entry.runId ? `run ${entry.runId}` : entry.teamId ? `team ${entry.teamId}` : "a coding run";
  if (phase === "closed") {
    if (entry.closedReason === "superseded") return `No longer waiting on you: the decision for ${who} was overtaken.`;
    const label = entry.choices.find((c) => c.id === entry.answer?.choiceId)?.label;
    return label ? `Answered for ${who}: ${label}.` : `The decision for ${who} is closed.`;
  }
  if (entry.askedBy === "agent") return `Coding ${who} asks you something. Read it and answer in the Coding Agent's inbox.`;
  return entry.ask;
}

function notice(entry: DecisionEntry, phase: "opened" | "closed"): Record<string, unknown> {
  return {
    type: DECISION_NOTICE_TYPE,
    phase,
    decisionId: entry.id,
    kind: entry.kind,
    reason: entry.reason,
    params: entry.params,
    runId: entry.runId,
    teamId: entry.teamId,
    projectId: entry.projectId,
    askedBy: entry.askedBy,
    choices: entry.choices,
    message: decisionNoticeMessage(entry, phase),
    ...(phase === "closed" ? { closedReason: entry.closedReason } : {}),
  };
}

async function post(entry: DecisionEntry, phase: "opened" | "closed"): Promise<void> {
  try {
    await pushPendingAction(notice(entry, phase), decisionNoticeId(entry.id));
  } catch (err) {
    console.error(`[coding-decisions] could not post the ${phase} notice for ${entry.id}:`, err instanceof Error ? err.message : err);
  }
}

/** A NEW entry (or one re-opened because its answer failed). */
export function announceDecision(entry: DecisionEntry): Promise<void> {
  return post(entry, "opened");
}

/** An entry answered or superseded. */
export function announceDecisionClosed(entry: DecisionEntry): Promise<void> {
  return post(entry, "closed");
}
