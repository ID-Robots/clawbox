/**
 * What an answer in the decision inbox DOES — dispatched on the entry's
 * `effect` (data, so it survives a restart) and the answer's choice.
 *
 * Called once per answer by `answerDecision` (coding-decisions.ts), after the
 * entry is claimed. Answers `{ ok, detail }`; `ok: false` re-opens the entry.
 * The run engine is imported lazily: it imports the store, and the store must
 * not pull the engine in with it.
 *
 * NOTHING HERE WIDENS WHAT A RUN MAY DO. The effects are the owner's own
 * buttons — merge, one more review round, look again, resume, tell the run —
 * pressed for them; no choice grants a tool, a folder or a permission. A
 * coding team's answers are its orchestrator's (coding-team.ts, lazily too).
 *
 * A module with entries of its own adds its effect to DECISION_EFFECTS
 * (coding-decision-state.ts) and its case here.
 */
import type { DecisionAnswer, DecisionEntry } from "@/lib/coding-decision-state";
import { holdsResumableSession, type CodingRunStatus as DecisionRunStatus } from "@/lib/coding-agent-status";

export interface DecisionEffectResult {
  ok: boolean;
  detail: string | null;
}

const failed = (detail: string): DecisionEffectResult => ({ ok: false, detail });

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Who gave an answer, as a run or a team's board is told: the owner, or the picked user by name — never called the owner. */
export function decisionAnswererName(answer: Pick<DecisionAnswer, "by" | "name"> | null): string {
  return answer?.by === "user" ? answer.name ?? "another user of this box" : "the owner";
}

/** What the run is told: the owner's words in the box's frame, or the label they chose. */
export function decisionMessageForRun(entry: DecisionEntry): string | null {
  const answer = entry.answer;
  if (!answer) return null;
  const from = answer.by === "assistant" ? "the owner, through the assistant"
    : answer.by === "user" ? `${decisionAnswererName(answer)}, whom the owner lets answer`
      : "the owner";
  if (answer.choiceId === "reply") {
    return answer.text ? `Answer to your question, from ${from}:\n\n${answer.text}` : null;
  }
  const label = entry.choices.find((c) => c.id === answer.choiceId)?.label ?? answer.choiceId;
  return answer.text ? `The answer from ${from}: ${label}.\n\n${answer.text}` : `The answer from ${from}: ${label}.`;
}

/**
 * The generic effect: tell a run, and get it listening again.
 *
 *  - a run that holds its session (running, paused, drafted, queued, gave up)
 *    gets the words as a message (`queueRunMessage`); a paused one, or one that
 *    gave up, is resumed so it reads them now;
 *  - a run that ended with a session it can resume gets a follow-up turn in
 *    that session, with the words as its task;
 *  - anything else cannot hear it, which is a failed effect.
 */
/** What an overtaken reply answers: closed, and said, not sent. */
export function overtakenReply(runId: string): DecisionEffectResult {
  return { ok: true, detail: `Not sent: run ${runId} was told something else after this answer was given, which closed its question.` };
}

/** An ended run whose session takes a follow-up turn (`tellRun`'s second way to carry words to a run). */
function takesFollowUpTurn(run: { status: DecisionRunStatus; resumable: boolean; sessionId: string | null }): boolean {
  return (run.resumable || run.status === "completed") && !!run.sessionId && run.status !== "running";
}

/** Whether `tellRun` can still carry words to the run: it holds its session, or an ended one takes a follow-up turn. */
export function runCanBeTold(run: { status: DecisionRunStatus; resumable: boolean; sessionId: string | null }): boolean {
  return holdsResumableSession(run.status) || takesFollowUpTurn(run);
}

export async function tellRun(runId: string, message: string, byAssistant = false, revision: number | null = null, answerer = "the owner"): Promise<DecisionEffectResult> {
  const lib = await import("@/lib/coding-agent");
  const run = lib.getRun(runId);
  if (!run) return failed(`There is no coding run ${runId} any more.`);
  // A message to the run after this answer was claimed overtook it: the run
  // has newer guidance, and this older reply is not sent after it.
  if (revision !== null && lib.runMessageRevision(runId) !== revision) return overtakenReply(runId);
  // The assistant's answer on a run it did not start only tells it: carrying
  // the owner's run on — a resume, a follow-up turn — is the owner's, as the
  // resume and run routes hold it (the bearer is a coding run's too).
  const tellOnly = byAssistant && run.source !== "agent";
  // The owner's stop, on the run as read HERE: `ownerStopHold` let a reply to a
  // run at work through as tell-only, and the run may have paused or ended since.
  const stopHold = async (): Promise<string | null> => (byAssistant
    ? (await import("@/lib/coding-team")).ownerStopRefusal({ directory: run.directory, text: run.task, runId: run.id })?.message ?? null
    : null);
  if (holdsResumableSession(run.status)) {
    // The answer to this entry alone: the run's other open questions stay open.
    lib.queueRunMessage(runId, message, { answersDecision: true, fromAssistant: byAssistant });
    if (run.status !== "paused" && run.status !== "gave_up") {
      return { ok: true, detail: run.status === "running" ? `Sent to run ${runId}.` : `Queued for run ${runId}; it reads it when it starts.` };
    }
    if (tellOnly) return { ok: true, detail: `Queued for run ${runId}; it reads it when the owner resumes it.` };
    const held = await stopHold();
    if (held) return { ok: true, detail: `Queued for run ${runId}, but it was not resumed: ${held}` };
    try {
      await lib.resumeRun(runId, { answerer });
      return { ok: true, detail: `Sent to run ${runId}, and the run was resumed.` };
    } catch (err) {
      // The words are on the run's record and go with its next start; answering
      // again would only queue them twice. Said, not re-opened.
      return { ok: true, detail: `Queued for run ${runId}, but it could not be resumed: ${errorText(err)}` };
    }
  }
  // A completed run is not `resumable`, yet its session takes a follow-up turn
  // (startOrQueueRun with resumeRunId continues it), as a resumable one's does.
  if (takesFollowUpTurn(run)) {
    if (tellOnly) return failed(`Run ${runId} has ended; only the owner can carry it on with a follow-up turn.`);
    const held = await stopHold();
    if (held) return failed(held);
    const { run: next, queued } = await lib.startOrQueueRun({
      task: message,
      resumeRunId: runId,
      projectId: run.projectId,
      source: run.source,
    });
    return { ok: true, detail: `${queued ? "Queued" : "Started"} a follow-up turn of run ${runId} as ${next.id}.` };
  }
  return failed(`Run ${runId} has ended and its session cannot be resumed, so it cannot be told. Start a new run instead.`);
}

/** Run the effect of the answer the entry was just claimed with. */
/**
 * The owner's stop on work of the assistant's own (coding-team.ts
 * `ownerStopRefusal`), for an answer BY THE ASSISTANT that would set that work
 * going again — a run resumed or carried on, a team reopened, a fix round
 * started — or null. The resume route holds the bearer to the same line; the
 * owner's own answer is not held, as the owner's own resume is not.
 */
async function ownerStopHold(entry: DecisionEntry, choice: string): Promise<string | null> {
  if (entry.answer?.by !== "assistant") return null;
  const startsWork =
    (entry.effect === "resumeRun" && choice !== "leave")
    || (entry.effect === "reviewLoop" && (choice === "anotherRound" || choice === "checkAgain"))
    || (entry.effect === "tellRun" && choice === "reply")
    || (entry.effect === "team" && (choice === "tryAgain" || choice === "anotherRound" || choice === "checkAgain"));
  if (!startsWork) return null;
  let work: { directory: string; text: string; runId: string | null } | null = null;
  if (entry.effect === "team") {
    const board = entry.teamId ? (await import("@/lib/coding-team-board")).loadBoard(entry.teamId) : null;
    if (board) work = { directory: board.directory, text: board.goal, runId: null };
  } else {
    const run = entry.runId ? (await import("@/lib/coding-agent")).getRun(entry.runId) : null;
    // Words to a run at work only tell it, and so does the assistant's reply
    // to a run it did not start (tellRun's tell-only): nothing is set going again.
    const tellsOnly = entry.effect === "tellRun" && (run?.status === "running" || run?.source !== "agent");
    if (run && !tellsOnly) work = { directory: run.directory, text: run.task, runId: run.id };
  }
  if (!work) return null;
  return (await import("@/lib/coding-team")).ownerStopRefusal(work)?.message ?? null;
}

export async function runDecisionEffect(entry: DecisionEntry, ctx: { revision?: number | null } = {}): Promise<DecisionEffectResult> {
  const choice = entry.answer?.choiceId;
  if (!choice) return failed("The decision has no answer to act on.");
  if (choice === "leave") {
    // A capped change the owner keeps: the assistant is no longer asked about it (TASK-4088).
    if ((entry.reason === "fixRoundsOut" || entry.reason === "reviewRoundsOut") && entry.runId) (await import("@/lib/coding-agent")).leaveCapToOwner(entry.runId);
    if (entry.kind === "capped" && entry.teamId) (await import("@/lib/coding-team")).leaveTeamToOwner(entry.teamId);
    return { ok: true, detail: "Left as it is." };
  }
  try {
    if (choice === "assistant") {
      if (entry.teamId) return (await import("@/lib/coding-team")).leaveTeamToAssistant(entry.teamId);
      return entry.runId ? (await import("@/lib/coding-agent")).leaveCapToAssistant(entry.runId) : failed("The decision names no run.");
    }
    const held = await ownerStopHold(entry, choice);
    if (held) return failed(held);
    switch (entry.effect) {
      case "none":
        return { ok: true, detail: null };
      case "reviewLoop": {
        if (!entry.runId) return failed("The decision names no run.");
        const lib = await import("@/lib/coding-agent");
        return await lib.answerReviewDecision(entry.runId, choice, decisionAnswererName(entry.answer));
      }
      case "resumeRun": {
        if (!entry.runId) return failed("The decision names no run.");
        if (choice === "anotherRound") {
          const lib = await import("@/lib/coding-agent");
          return await lib.answerFixCapDecision(entry.runId, decisionAnswererName(entry.answer));
        }
        if (choice !== "tryAgain") return failed(`"${choice}" does nothing for this decision.`);
        const lib = await import("@/lib/coding-agent");
        const run = await lib.resumeRun(entry.runId, { answerer: decisionAnswererName(entry.answer) });
        return { ok: true, detail: `Run ${run.id} was resumed.` };
      }
      case "tellRun": {
        if (!entry.runId) return failed("The decision names no run.");
        const message = decisionMessageForRun(entry);
        if (!message) return failed("There is nothing to tell the run.");
        return await tellRun(entry.runId, message, entry.answer?.by === "assistant", ctx.revision ?? null, decisionAnswererName(entry.answer));
      }
      case "team": {
        if (!entry.teamId) return failed("The decision names no coding team.");
        const team = await import("@/lib/coding-team");
        return await team.answerTeamDecision(entry, ctx.revision ?? null);
      }
      default:
        return failed("This decision's answer is not something this box knows how to carry out.");
    }
  } catch (err) {
    return failed(errorText(err));
  }
}
