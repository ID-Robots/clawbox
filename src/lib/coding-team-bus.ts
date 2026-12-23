/**
 * The Message Bus of a coding team: the ONE way anything changes the
 * blackboard, and the protocol every message must follow.
 *
 * The brief names three message kinds — Task, Status Update, Result — and
 * two rules: every message is timestamped and logged, and only the Planner
 * assigns while only Workers update status or submit results. This module
 * validates a message's SHAPE (the fields the brief lists, with their types
 * and sizes) and then applies it through `coding-team-board.ts`, which
 * enforces the ROLE. A message that fails either is refused with a reason
 * and is still logged as an alert, because a party sending what it may not
 * send is exactly what the audit trail exists to show.
 *
 * Subscribers hear every accepted message; the orchestrator is one, the UI
 * (through the board file) another. In-process on purpose: workers are
 * child processes with no path to this bus except through the orchestrator
 * that spawned them, which is the isolation the brief asks for.
 */

import {
  type Actor,
  type ReviewMode,
  type TeamBoard,
  type TeamPr,
  type TeamTask,
  type UndeliveredNote,
  BoardAccessError,
  REVIEW_MODES,
  assignTask,
  holdTask,
  postMessage,
  postNote,
  postTask,
  raiseAlert,
  recordFinalReview,
  recordTeamPr,
  reopenAfterMachineLoss,
  reopenAfterStop,
  reopenForCi,
  reopenForFinalReview,
  reofferRejected,
  retireTask,
  reviewTask,
  closeRejected,
  saveBoard,
  setRepoMap,
  setShape,
  setTaskAcceptance,
  submitResult,
  updateStatus,
} from "@/lib/coding-team-board";
import { MAX_TEAM_MESSAGE_CHARS, NOTED_REFUSALS, TEAM_MESSAGE_TARGETS, type TeamMessageRefusal, type TeamMessageTarget } from "@/lib/coding-team-messages";
import { parseRunAcceptance, type RunAcceptance } from "@/lib/coding-acceptance";

export type TeamMessage =
  /**
   * `machine`: the planner's pin (local, auto or a machine's name); one that is not a placement is dropped (postTask).
   * `acceptance`: the task's checks record, set only while the owner's acceptance switch is on (src/lib/coding-acceptance.ts).
   */
  | { type: "task"; task_description: string; depends_on?: string[]; files_hint?: string[]; origin?: "plan" | "lead"; note?: string; machine?: string; acceptance?: RunAcceptance | null }
  /** The planner sizes the team; `box_width` is how many runs the box allows at once, for the log line (setShape). */
  | { type: "shape"; parallelism: number; review: ReviewMode; rationale: string; box_width?: number }
  /** The planner's map of what the goal touches (setRepoMap): every worker and reviewer is handed it. */
  | { type: "repo_map"; files: string[]; entry_points: string[]; test_commands: string[]; gotchas: string[] }
  | { type: "assign"; task_id: string; worker_id: string }
  | { type: "status_update"; task_id: string; status: "in_progress" | "complete" | "failed"; worker_id: string }
  | { type: "result"; task_id: string; result: string; worker_id: string }
  /** `close`: the round hook's stop — the rejection closes the task in the same write, no further attempt. */
  | { type: "review"; task_id: string; verdict: "accepted" | "rejected"; notes: string; close?: boolean }
  | { type: "retire"; task_id: string; reason: string }
  /** The system sets back a task whose dependency was rejected or reopened after it started (holdTask). */
  | { type: "hold"; task_id: string; dependency: string; reason: string }
  /** The team's pull request came back red: the system re-offers a task its failure points at (reopenForCi). */
  | { type: "ci_reopen"; task_id: string; notes: string }
  /** The team's final review rejected the merged result: the system re-offers a task its findings point at (reopenForFinalReview). */
  | { type: "final_reopen"; task_id: string; notes: string }
  /** The team stopped a worker held past its budget: the system re-offers the task once (reopenAfterStop). */
  | { type: "budget_reopen"; task_id: string; notes: string }
  /** The coding machine a worker ran on was lost: the system re-offers the task, uncounted (reopenAfterMachineLoss). */
  | { type: "machine_reopen"; task_id: string; machine_id: string; branch: string | null; notes: string }
  /** The owner offers a task rejected after its tries once more (reofferRejected), an answer in the decision inbox. */
  | { type: "owner_reopen"; task_id: string; by?: string }
  /** The system records where the team's pull request stands (recordTeamPr). */
  | { type: "pr"; pr: TeamPr; note: string }
  /** The system replaces a task's acceptance record — a drafted list copied on, a reviewer's or checker's results (setTaskAcceptance). */
  | { type: "acceptance"; task_id: string; acceptance: RunAcceptance; note?: string }
  | { type: "final_review"; verdict: "accepted" | "rejected"; notes: string }
  /** `input_missing`: a worker's given file was not there (TASK-3483) — kept on the record, never counted toward MAX_ALERTS. */
  | { type: "alert"; reason: string; task_id?: string; input_missing?: boolean }
  /** A guardrail line that is not an alert (postNote): the system's only. */
  | { type: "note"; text: string; task_id?: string; read_only_refusals?: number }
  /**
   * A run of the team speaking (coding-team-messages.ts). `undelivered` is
   * set by the orchestrator for a message the box could not hand on — it is
   * still the run's message, logged as one, never as an alert.
   */
  | { type: "message"; from_run_id: string; to: TeamMessageTarget; to_run_id?: string; text: string; undelivered?: TeamMessageRefusal };

export interface Delivered {
  ts: number;
  actor: Actor;
  message: TeamMessage;
  task: TeamTask | null;
}

export type Subscriber = (delivered: Delivered, board: TeamBoard) => void;

const TASK_ID = /^t[1-9][0-9]{0,2}$/;
const RUN_ID = /^run-[a-z0-9]{8}$/;

/** The shape check: a plain-English reason, or null when the message is well formed. */
export function validateMessage(m: unknown): string | null {
  if (!m || typeof m !== "object") return "A message must be an object.";
  const msg = m as Record<string, unknown>;
  switch (msg.type) {
    case "task":
      if (typeof msg.task_description !== "string" || !msg.task_description.trim()) return "A task message needs task_description.";
      if (msg.depends_on !== undefined && (!Array.isArray(msg.depends_on) || !msg.depends_on.every((d) => typeof d === "string" && TASK_ID.test(d)))) return "depends_on must be a list of task ids.";
      if (msg.files_hint !== undefined && (!Array.isArray(msg.files_hint) || !msg.files_hint.every((f) => typeof f === "string"))) return "files_hint must be a list of paths.";
      if (msg.origin !== undefined && msg.origin !== "plan" && msg.origin !== "lead") return "A task's origin is plan or lead.";
      if (msg.note !== undefined && typeof msg.note !== "string") return "A task's note must be text.";
      if (msg.machine !== undefined && typeof msg.machine !== "string") return "A task's machine must be text.";
      if (msg.acceptance !== undefined && msg.acceptance !== null && parseRunAcceptance(msg.acceptance) === null) return "A task's acceptance is not an acceptance record.";
      return null;
    case "acceptance":
      if (typeof msg.task_id !== "string" || !TASK_ID.test(msg.task_id)) return "An acceptance record needs a task_id.";
      if (parseRunAcceptance(msg.acceptance) === null) return "An acceptance record must be one the box writes.";
      if (msg.note !== undefined && typeof msg.note !== "string") return "An acceptance record's note must be text.";
      return null;
    case "shape":
      if (typeof msg.parallelism !== "number" || !Number.isInteger(msg.parallelism) || msg.parallelism < 1) return "A shape's parallelism is a whole number of at least 1.";
      if (!(REVIEW_MODES as readonly unknown[]).includes(msg.review)) return `A shape's review is ${REVIEW_MODES.join(", ")}.`;
      if (typeof msg.rationale !== "string") return "A shape needs its rationale (may be empty).";
      if (msg.box_width !== undefined && (typeof msg.box_width !== "number" || !Number.isInteger(msg.box_width) || msg.box_width < 1)) return "A shape's box_width is a whole number of at least 1.";
      return null;
    case "repo_map":
      for (const field of ["files", "entry_points", "test_commands", "gotchas"]) {
        const list = msg[field];
        if (!Array.isArray(list) || !list.every((x) => typeof x === "string")) return `A repo map's ${field} is a list of text.`;
      }
      return null;
    case "retire":
      if (typeof msg.task_id !== "string" || !TASK_ID.test(msg.task_id)) return "A retirement needs a task_id.";
      if (typeof msg.reason !== "string") return "A retirement needs its reason (may be empty).";
      return null;
    case "ci_reopen":
      if (typeof msg.task_id !== "string" || !TASK_ID.test(msg.task_id)) return "A CI re-offer needs a task_id.";
      if (typeof msg.notes !== "string" || !msg.notes.trim()) return "A CI re-offer needs the failure as its notes.";
      return null;
    case "final_reopen":
      if (typeof msg.task_id !== "string" || !TASK_ID.test(msg.task_id)) return "A re-offer after the final review needs a task_id.";
      if (typeof msg.notes !== "string" || !msg.notes.trim()) return "A re-offer after the final review needs the findings as its notes.";
      return null;
    case "budget_reopen":
      if (typeof msg.task_id !== "string" || !TASK_ID.test(msg.task_id)) return "A re-offer after a stop needs a task_id.";
      if (typeof msg.notes !== "string" || !msg.notes.trim()) return "A re-offer after a stop needs the why as its notes.";
      return null;
    case "machine_reopen":
      if (typeof msg.task_id !== "string" || !TASK_ID.test(msg.task_id)) return "A re-offer after a machine loss needs a task_id.";
      if (typeof msg.machine_id !== "string") return "A re-offer after a machine loss names the machine.";
      if (msg.branch !== null && typeof msg.branch !== "string") return "A re-offer after a machine loss names the lost attempt's branch, or null.";
      if (typeof msg.notes !== "string" || !msg.notes.trim()) return "A re-offer after a machine loss needs the why as its notes.";
      return null;
    case "owner_reopen":
      if (typeof msg.task_id !== "string" || !TASK_ID.test(msg.task_id)) return "The owner's re-offer needs a task_id.";
      return null;
    case "pr": {
      const pr = msg.pr as Record<string, unknown> | undefined;
      if (!pr || typeof pr !== "object" || typeof pr.number !== "number" || !Number.isInteger(pr.number) || pr.number <= 0) return "A pull request record needs its number.";
      if (typeof pr.url !== "string" || typeof pr.branch !== "string" || typeof pr.base !== "string" || typeof pr.phase !== "string") return "A pull request record needs its url, branch, base and phase.";
      if (typeof msg.note !== "string" || !msg.note.trim()) return "A pull request record needs its note.";
      return null;
    }
    case "hold":
      if (typeof msg.task_id !== "string" || !TASK_ID.test(msg.task_id)) return "A hold needs a task_id.";
      if (typeof msg.dependency !== "string" || !TASK_ID.test(msg.dependency)) return "A hold names the dependency that was reopened.";
      if (typeof msg.reason !== "string") return "A hold needs its reason (may be empty).";
      return null;
    case "final_review":
      if (msg.verdict !== "accepted" && msg.verdict !== "rejected") return "A final review's verdict is accepted or rejected.";
      if (typeof msg.notes !== "string") return "A final review needs notes (may be empty).";
      return null;
    case "assign":
      if (typeof msg.task_id !== "string" || !TASK_ID.test(msg.task_id)) return "assign needs a task_id.";
      if (typeof msg.worker_id !== "string" || !RUN_ID.test(msg.worker_id)) return "assign needs a worker_id (a run id).";
      return null;
    case "status_update":
      if (typeof msg.task_id !== "string" || !TASK_ID.test(msg.task_id)) return "A status update needs a task_id.";
      if (msg.status !== "in_progress" && msg.status !== "complete" && msg.status !== "failed") return "A status update's status is in_progress, complete or failed.";
      if (typeof msg.worker_id !== "string" || !RUN_ID.test(msg.worker_id)) return "A status update needs the worker_id.";
      return null;
    case "result":
      if (typeof msg.task_id !== "string" || !TASK_ID.test(msg.task_id)) return "A result needs a task_id.";
      if (typeof msg.result !== "string") return "A result needs its result text.";
      if (typeof msg.worker_id !== "string" || !RUN_ID.test(msg.worker_id)) return "A result needs the worker_id.";
      return null;
    case "review":
      if (typeof msg.task_id !== "string" || !TASK_ID.test(msg.task_id)) return "A review needs a task_id.";
      if (msg.verdict !== "accepted" && msg.verdict !== "rejected") return "A review's verdict is accepted or rejected.";
      if (typeof msg.notes !== "string") return "A review needs notes (may be empty).";
      if (msg.close !== undefined && typeof msg.close !== "boolean") return "A review's close is true or false.";
      return null;
    case "alert":
      if (typeof msg.reason !== "string" || !msg.reason.trim()) return "An alert needs a reason.";
      if (msg.input_missing !== undefined && typeof msg.input_missing !== "boolean") return "input_missing is true or false.";
      return null;
    case "note":
      if (typeof msg.text !== "string" || !msg.text.trim()) return "A note needs its text.";
      if (msg.read_only_refusals !== undefined && (typeof msg.read_only_refusals !== "number" || !Number.isInteger(msg.read_only_refusals) || msg.read_only_refusals < 0)) return "read_only_refusals is a whole number.";
      return null;
    case "message":
      if (typeof msg.from_run_id !== "string" || !RUN_ID.test(msg.from_run_id)) return "A team message needs from_run_id (a run id).";
      if (typeof msg.to !== "string" || !(TEAM_MESSAGE_TARGETS as readonly string[]).includes(msg.to)) return `A team message goes to ${TEAM_MESSAGE_TARGETS.join(", ")}.`;
      if (msg.to === "sibling" && (typeof msg.to_run_id !== "string" || !RUN_ID.test(msg.to_run_id))) return "A message to a sibling needs to_run_id (a run id).";
      if (typeof msg.text !== "string" || !msg.text.trim()) return "A team message needs text.";
      if (msg.text.length > MAX_TEAM_MESSAGE_CHARS) return `A team message is at most ${MAX_TEAM_MESSAGE_CHARS} characters.`;
      return null;
    default:
      return `Unknown message type ${String(msg.type)}.`;
  }
}

export class TeamBus {
  private readonly subscribers = new Set<Subscriber>();

  /**
   * `persist: false` — the messages change the board in memory only, and the
   * caller writes it once (coding-team.ts `reopenTeam`: an answer's changes
   * and the team's return to work are one write, or none).
   */
  constructor(private readonly board: TeamBoard, private readonly opts: { persist?: boolean } = {}) {}

  subscribe(fn: Subscriber): () => void {
    this.subscribers.add(fn);
    return () => { this.subscribers.delete(fn); };
  }

  /**
   * Validate, apply, persist, deliver. Returns the delivered record, or
   * throws — after logging an alert on the board — when the message is
   * malformed or the actor may not send it. A worker's message must carry
   * its own id: a worker speaking for another is the deviation the brief's
   * guardrails are about.
   */
  send(actor: Actor, message: TeamMessage): Delivered {
    const shape = validateMessage(message);
    if (shape) return this.refuse(actor, message, shape);
    if (actor.kind === "worker" && "worker_id" in message && message.worker_id !== actor.id) {
      return this.refuse(actor, message, `worker ${actor.id} sent a message as ${message.worker_id}`);
    }
    if (actor.kind === "worker" && message.type === "message" && message.from_run_id !== actor.id) {
      return this.refuse(actor, message, `worker ${actor.id} sent a team message as ${message.from_run_id}`);
    }
    let task: TeamTask | null = null;
    try {
      switch (message.type) {
        case "task": task = postTask(this.board, actor, message); break;
        case "shape": setShape(this.board, actor, { parallelism: message.parallelism, review: message.review, rationale: message.rationale }, message.box_width); break;
        case "repo_map": setRepoMap(this.board, actor, { files: message.files, entry_points: message.entry_points, test_commands: message.test_commands, gotchas: message.gotchas }); break;
        case "assign": task = assignTask(this.board, actor, message.task_id, message.worker_id); break;
        case "status_update": task = updateStatus(this.board, actor, message.task_id, message.status); break;
        case "result": task = submitResult(this.board, actor, message.task_id, message.result); break;
        case "review":
          task = reviewTask(this.board, actor, message.task_id, message.verdict, message.notes);
          // Closed in this same transition and write: a crash, or a subscriber,
          // never sees the task offered again between the two.
          if (message.close === true && task.review?.verdict === "rejected" && (task.status === "pending" || task.status === "rejected")) {
            task = closeRejected(this.board, { kind: "system" }, message.task_id);
          }
          break;
        case "retire": task = retireTask(this.board, actor, message.task_id, message.reason); break;
        case "hold": task = holdTask(this.board, actor, message.task_id, message.dependency, message.reason); break;
        case "ci_reopen": task = reopenForCi(this.board, actor, message.task_id, message.notes); break;
        case "final_reopen": task = reopenForFinalReview(this.board, actor, message.task_id, message.notes); break;
        case "budget_reopen": task = reopenAfterStop(this.board, actor, message.task_id, message.notes); break;
        case "machine_reopen": task = reopenAfterMachineLoss(this.board, actor, message.task_id, message.machine_id, message.branch, message.notes); break;
        case "owner_reopen": task = reofferRejected(this.board, actor, message.task_id, message.by); break;
        case "pr": recordTeamPr(this.board, actor, message.pr, message.note); break;
        case "acceptance": task = setTaskAcceptance(this.board, actor, message.task_id, message.acceptance, message.note); break;
        case "final_review": recordFinalReview(this.board, actor, message.verdict, message.notes); break;
        case "alert": raiseAlert(this.board, actor, message.reason, message.task_id, message.input_missing === true); break;
        case "note": postNote(this.board, actor, message.text, message.task_id, message.read_only_refusals); break;
        case "message": postMessage(this.board, actor, message); break;
      }
    } catch (err) {
      // A role refusal and a rule refusal ("t1 cannot go from complete to
      // failed", "no such task") are both messages the board would not
      // take: each is logged as an alert and refused the same way, so no
      // caller learns of one only from a thrown Error the log never saw.
      if (err instanceof Error) return this.refuse(actor, message, err.message);
      throw err;
    }
    if (this.opts.persist !== false) saveBoard(this.board);
    const delivered: Delivered = { ts: Date.now(), actor, message, task };
    for (const fn of this.subscribers) {
      try { fn(delivered, this.board); } catch { /* a subscriber's failure is its own */ }
    }
    return delivered;
  }

  /**
   * Refuse a message: log it as an alert, persist, throw. Public for the one
   * caller that has to refuse on grounds the board cannot see — the team's
   * message route (coding-team.ts), which knows whether a run is still live
   * and whether a sibling can still be told anything — so that refusal reads
   * on the board exactly like the ones the board makes itself.
   *
   * That caller passes its refusal's `code` too. A team message refused only
   * because its receiver had already finished (`NOTED_REFUSALS`) is a race,
   * not the sender's fault: the same line goes on the board as a NOTE with
   * who, to whom and why (`UndeliveredNote`, counted as undelivered), and the
   * team's alert count is not touched. It is refused all the same, and it is
   * on the sender's caps (`TeamRunRef.sentAt`) the way an undelivered message
   * is: no longer bounded by MAX_ALERTS, a run retrying there would otherwise
   * write notes without end and push the log's oldest entries out.
   */
  refuse(actor: Actor, message: TeamMessage, reason: string, code?: TeamMessageRefusal): never {
    const line = `Refused ${message.type} from ${actor.kind === "worker" ? `worker ${actor.id}` : actor.kind}: ${reason}`;
    const unreached = unreachedNote(actor, message, code);
    if (unreached) {
      const from = this.board.runs.find((r) => r.id === unreached.from);
      if (from) from.sentAt = [...(from.sentAt ?? []), Date.now()];
      postNote(this.board, { kind: "system" }, line, undefined, undefined, unreached);
    } else {
      raiseAlert(this.board, { kind: "system" }, line, "task_id" in message ? message.task_id : undefined);
    }
    if (this.opts.persist !== false) saveBoard(this.board);
    throw new BoardAccessError(actor, message.type, reason);
  }
}

/**
 * The note a refusal leaves instead of an alert, or null when it is an alert:
 * only a well-formed team message, from a run of the team speaking as itself,
 * refused for a `NOTED_REFUSALS` code. Anything else — a malformed message, a
 * worker speaking as another run — is the alert it always was.
 */
function unreachedNote(actor: Actor, message: TeamMessage, code: TeamMessageRefusal | undefined): UndeliveredNote | null {
  if (!code || !NOTED_REFUSALS.includes(code) || message.type !== "message" || validateMessage(message) !== null) return null;
  if (actor.kind === "owner" || actor.kind === "system" || (actor.kind === "worker" && actor.id !== message.from_run_id)) return null;
  return { code, from: message.from_run_id, role: actor.kind, to: message.to, ...(message.to_run_id ? { toRunId: message.to_run_id } : {}) };
}
