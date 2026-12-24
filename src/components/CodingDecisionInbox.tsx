"use client";

import { useEffect, useRef, useState } from "react";
import { useT } from "@/lib/i18n";
import {
  DECISION_ID_RE,
  DECISION_REF_RE,
  MAX_DECISION_ANSWER_CHARS,
  cleanDecisionChoices,
  cleanDecisionParams,
  isApprovalSource,
  isDecisionReason,
  parseApprovalRow,
  parseDecisionEntry,
  type ApprovalChoice,
  type ApprovalRow,
  type ApprovalSource,
  type DecisionChoice,
  type DecisionChoiceId,
  type DecisionEntry,
  type DecisionKind,
  type DecisionParams,
} from "@/lib/coding-decision-state";
import { BTN_PRIMARY, BTN_SECONDARY, CARD_SURFACE, FIELD, INSET_SURFACE, SECTION_LABEL } from "./coding-agent-ui";
import { timeAgo } from "./clawkeep-ui";

/**
 * The decision inbox (src/lib/coding-decisions.ts) — everything a Coding
 * Agent run or team waits on a person for — as the Coding Agent app's face,
 * and the desktop's top-right card for one entry (`CodingDecisionNotice`).
 *
 * WORDS. An entry the box wrote is worded here, in the owner's language, from
 * its `reason` and `params` (codingAgent.decisions.reason.<reason>, the
 * choices by id); an entry another module opened with a reason or a choice
 * this catalogue has no sentence for shows its own English `ask` and labels.
 * An entry the AGENT asked shows `ask` as it is, marked as the run's own words.
 *
 * An answer is one POST of { id, choice, text, via } to the decisions route,
 * the buttons held while it is on its way; `already: true` is not an error —
 * the entry was answered before, and the answer on record is what is shown.
 *
 * APPROVALS (TASK-3701). The Approvals app hands the inbox the other agents'
 * waiting actions too — an exec, an e-mail (src/lib/approvals-center.ts) — as
 * rows above the entries: the source, the agent, what it wants to do (a
 * command whole, in monospace) and when, with Approve and Reject, one POST of
 * { source, id, choice } each. A row answered here goes; one answered
 * elsewhere first goes with a note saying so; a source that could not be read
 * is said, and then "nothing is waiting" is never claimed.
 */

type Translate = (key: string, params?: Record<string, string | number>) => string;

export const DECISIONS_ROUTE = "/setup-api/coding-agent/decisions";

/** What an entry is worded from: the inbox's entry and the desktop's notice both carry it. */
interface Wordable {
  reason: string;
  params: DecisionParams;
  runId: string | null;
  teamId: string | null;
  taskId?: string | null;
}

/** `t(key)` when the catalogue has the key and every slot in it was filled; else the entry's own English. */
function worded(t: Translate, key: string, params: Record<string, string | number>, fallback: string): string {
  const text = t(key, params);
  if (!text || text === key || /\{[A-Za-z0-9]+\}/.test(text)) return fallback;
  return text;
}

/** The slots a sentence may use: the entry's numbers and ids, and its run, team and task when it has them. */
function slots(e: Wordable): Record<string, string | number> {
  const out: Record<string, string | number> = { ...e.params };
  if (e.runId) out.run = e.runId;
  if (e.teamId) out.team = e.teamId;
  if (e.taskId) out.task = e.taskId;
  return out;
}

/** What a box-authored entry asks, in the owner's language. */
export function decisionAskText(t: Translate, e: Wordable, english: string): string {
  return isDecisionReason(e.reason) ? worded(t, `codingAgent.decisions.reason.${e.reason}`, slots(e), english) : english;
}

function unblocksText(t: Translate, e: DecisionEntry): string {
  return worded(t, `codingAgent.decisions.unblocks.${e.reason}`, slots(e), e.unblocks);
}

export function decisionChoiceLabel(t: Translate, choice: Pick<DecisionChoice, "id" | "label">): string {
  return worded(t, `codingAgent.decisions.choice.${choice.id}`, {}, choice.label);
}

export type DecisionAnswerResult =
  | { ok: true; decision: DecisionEntry | null; already: boolean }
  | { ok: false; code?: string };

/** Why an answer was refused, as the route said: only the owner answers, it is no longer there, or no reason given. */
type Refusal = "failed" | "ownerOnly" | "notOpen";
const refusalOf = (code?: string): Refusal => (code === "owner_only" ? "ownerOnly" : code === "not_found" ? "notOpen" : "failed");
const REFUSAL_TEXT: Record<Refusal, string> = {
  failed: "codingAgent.decisions.answerFailed",
  ownerOnly: "codingAgent.decisions.answerOwnerOnly",
  notOpen: "codingAgent.decisions.answerNotOpen",
};

/** One answer, to the decisions route. Never throws. */
export async function postDecisionAnswer(
  id: string,
  choice: DecisionChoiceId,
  text: string | null,
  via: "app" | "desktop",
): Promise<DecisionAnswerResult> {
  try {
    const res = await fetch(DECISIONS_ROUTE, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id, choice, text, via }),
    });
    const data = await res.json().catch(() => null) as { decision?: unknown; already?: unknown; code?: unknown } | null;
    if (!res.ok) return { ok: false, code: typeof data?.code === "string" ? data.code : undefined };
    return { ok: true, decision: parseDecisionEntry(data?.decision), already: data?.already === true };
  } catch {
    return { ok: false };
  }
}

/** The route's list, read defensively: a damaged entry is dropped rather than drawn half. */
export function readDecisionList(raw: unknown): DecisionEntry[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((d) => parseDecisionEntry(d)).filter((d): d is DecisionEntry => d !== null);
}

/** The route's `approvals`, read defensively, newest first. */
export function readApprovalList(raw: unknown): ApprovalRow[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((r) => parseApprovalRow(r)).filter((r): r is ApprovalRow => r !== null).sort((a, b) => b.createdAt - a.createdAt);
}

/** The route's `approvalsFailed`: known sources, each once. */
export function readApprovalSources(raw: unknown): ApprovalSource[] {
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.filter(isApprovalSource))];
}

export type ApprovalAnswerResult =
  | { ok: true; already: boolean }
  | { ok: false; error: string | null; code: string | null };

/** One approval answer, to the decisions route — the owner's session alone may. Never throws. */
export async function postApprovalAnswer(source: ApprovalSource, id: string, choice: ApprovalChoice): Promise<ApprovalAnswerResult> {
  try {
    const res = await fetch(DECISIONS_ROUTE, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ source, id, choice }),
    });
    const data = await res.json().catch(() => null) as { answered?: unknown; already?: unknown; error?: unknown; code?: unknown } | null;
    if (!res.ok || data?.answered !== true) {
      return { ok: false, error: typeof data?.error === "string" ? data.error.slice(0, 300) : null, code: typeof data?.code === "string" ? data.code : null };
    }
    return { ok: true, already: data.already === true };
  } catch {
    return { ok: false, error: null, code: null };
  }
}

/**
 * The refusals that do not say the answer failed: it was handed on and its
 * result never came back (an exec's resolve not confirmed in time, an e-mail
 * the mail server may have taken, a mailbox draft whose send lost the mail
 * service's answer), so it may have been applied.
 */
const UNCONFIRMED_CODES = new Set(["unconfirmed", "send_unconfirmed", "send_uncertain"]);

/** The chip a row's source is shown with: product names as they are, e-mail in the owner's language. */
function approvalSourceLabel(t: Translate, source: ApprovalSource): string {
  if (source === "openclaw-exec") return "OpenClaw";
  if (source === "hermes-exec") return "Hermes";
  return t("codingAgent.approvals.source.email");
}

const APPROVAL_SOURCE_KEY: Record<ApprovalSource, string> = {
  "openclaw-exec": "openclawExec",
  "hermes-exec": "hermesExec",
  "email-send": "emailSend",
  "email-draft": "emailDraft",
};

const APPROVAL_GLYPH: Record<ApprovalSource, string> = {
  "openclaw-exec": "terminal",
  "hermes-exec": "terminal",
  "email-send": "outgoing_mail",
  "email-draft": "drafts",
};

const isExecSource = (source: ApprovalSource) => source === "openclaw-exec" || source === "hermes-exec";

/** Commands are shown in monospace; an e-mail's line, or an OpenClaw plugin's or system agent's request, is a sentence. */
const isCommandRow = (row: Pick<ApprovalRow, "source" | "kind">) => isExecSource(row.source) && (row.kind ?? "exec") === "exec";

const approvalKey = (row: Pick<ApprovalRow, "source" | "id">) => `${row.source}\u0000${row.id}`;

const KIND_GLYPH: Record<DecisionKind, string> = {
  merge: "merge",
  capped: "hourglass_bottom",
  question: "help",
  approval: "verified_user",
};

const APP_LOOK = {
  primary: BTN_PRIMARY,
  secondary: BTN_SECONDARY,
  badge: "ml-1 rounded-full bg-white/20 px-1.5 py-px text-[10px] font-semibold uppercase tracking-wider",
};

/** The choices as buttons, in the entry's order: the recommended one first, filled and marked. */
function ChoiceButtons({
  choices, busy, disabledIds, onChoose, testId, look = APP_LOOK,
}: {
  choices: DecisionChoice[];
  busy: boolean;
  disabledIds?: ReadonlySet<string>;
  onChoose: (choice: DecisionChoice) => void;
  testId: string;
  look?: { primary: string; secondary: string; badge: string };
}) {
  const { t } = useT();
  return (
    <>
      {choices.map((choice) => (
        <button
          key={choice.id}
          type="button"
          onClick={() => onChoose(choice)}
          disabled={busy || Boolean(disabledIds?.has(choice.id))}
          data-testid={`${testId}-${choice.id}`}
          data-recommended={choice.recommended ? "true" : undefined}
          className={choice.recommended ? look.primary : look.secondary}
        >
          {decisionChoiceLabel(t, choice)}
          {choice.recommended && (
            <span data-testid="coding-decision-recommended" className={look.badge}>
              {t("recommended")}
            </span>
          )}
        </button>
      ))}
    </>
  );
}

export interface CodingDecisionInboxProps {
  decisions: DecisionEntry[];
  /**
   * How the caller's last read of the inbox went (default "ok"): a read that
   * failed is said, with a Retry; "nothing is waiting" only after one that worked.
   */
  readState?: "pending" | "ok" | "failed";
  onRetry?: () => void;
  /** Whether the signed-in user may answer, as the route said (default: yes, for a route that does not say). */
  canAnswer?: boolean;
  /** The route refused this user's answer (`owner_only`): they may not answer any more. */
  onRefused?: () => void;
  /** The entry the desktop's card handed off: drawn marked and brought on screen. */
  focusId?: string | null;
  /** The entry as the route answered it, for the list the caller holds. */
  onAnswered?: (entry: DecisionEntry) => void;
  onOpenRun?: (runId: string) => void;
  onOpenTeam?: (teamId: string) => void;
  onOpenProject?: (projectId: string) => void;
  /** The Approvals app's rows (TASK-3701): what the other agents wait on, drawn above the entries. */
  approvals?: ApprovalRow[];
  /** Their sources that could not be read: said as such, and "nothing is waiting" is then never claimed. */
  approvalsFailed?: ApprovalSource[];
  /** When the read that brought `approvals` was issued (`readClock`). */
  approvalsReadAt?: number;
  /** A row was answered — here, or elsewhere first (`already`): the caller re-reads. */
  onApprovalAnswered?: (row: ApprovalRow, result: { choice: ApprovalChoice; already: boolean }) => void;
}

type Note = "already" | Refusal;

let ticks = 0;
/** The order a read's issue and an answer's return are compared in: counted, as two times off a coarse clock can be equal. */
export const readClock = () => ++ticks;

/** A row answered from this inbox: it leaves the list, and this line stands in for it. */
interface ApprovalDone {
  key: string;
  row: ApprovalRow;
  choice: ApprovalChoice;
  already: boolean;
  /** When the answer came back (`readClock`). */
  at: number;
  /** A read issued since, which reached its source, came without the row: one that lists it again means it is waiting again. */
  left: boolean;
}

export default function CodingDecisionInbox({ decisions, readState = "ok", canAnswer = true, onRefused, onRetry, focusId = null, onAnswered, onOpenRun, onOpenTeam, onOpenProject, approvals, approvalsFailed, approvalsReadAt = 0, onApprovalAnswered }: CodingDecisionInboxProps) {
  const { t } = useT();
  const [approvalBusy, setApprovalBusy] = useState<Record<string, ApprovalChoice>>({});
  const [approvalFailed, setApprovalFailed] = useState<Record<string, { error: string | null; code: string | null }>>({});
  const [approvalDone, setApprovalDone] = useState<ApprovalDone[]>([]);
  // E-mails out of the queue for good though not known to be sent (no answer, or refused after the account changed):
  // they stay on screen, to read and copy only, until the view closes. Their text may have no other copy.
  const [approvalKept, setApprovalKept] = useState<ApprovalRow[]>([]);
  const approvalInFlight = useRef(new Set<string>());
  const doneKeys = new Set(approvalDone.map((d) => d.key));
  // A row answered here is not drawn again by a read that left before the answer.
  const liveApprovals = (approvals ?? []).filter((row) => !doneKeys.has(approvalKey(row))).sort((a, b) => b.createdAt - a.createdAt);
  // Back in its queue (an e-mail another view approved, refused by the mail server): drawn again, its line goes.
  // It may be back before any read missed it: then a read issued after the answer says so. For a queued e-mail
  // only, the one source that puts a row back (OpenClaw's list may join a read that began before the answer).
  useEffect(() => {
    const listed = new Set((approvals ?? []).map(approvalKey));
    const back = (d: ApprovalDone) => listed.has(d.key) && (d.left || (d.row.source === "email-send" && approvalsReadAt >= d.at));
    // Gone from its queue only by a read issued after the answer that did reach the row's source.
    const missed = (d: ApprovalDone) => !d.left && !listed.has(d.key) && approvalsReadAt >= d.at && !approvalsFailed?.includes(d.row.source);
    if (!approvalDone.some((d) => back(d) || missed(d))) return;
    setApprovalDone((ds) => ds.filter((d) => !back(d)).map((d) => (missed(d) ? { ...d, left: true } : d)));
  }, [approvals, approvalsFailed, approvalDone, approvalsReadAt]);
  const failedSources = approvalsFailed ?? [];
  const keptKeys = new Set(approvalKept.map(approvalKey));

  const answerApproval = async (row: ApprovalRow, choice: ApprovalChoice) => {
    const key = approvalKey(row);
    // One POST per row at a time, whatever arrives before the buttons are redrawn held.
    if (approvalInFlight.current.has(key)) return;
    approvalInFlight.current.add(key);
    setApprovalBusy((b) => ({ ...b, [key]: choice }));
    setApprovalFailed((f) => { const next = { ...f }; delete next[key]; return next; });
    const result = await postApprovalAnswer(row.source, row.id, choice);
    approvalInFlight.current.delete(key);
    setApprovalBusy((b) => { const next = { ...b }; delete next[key]; return next; });
    if (!result.ok) {
      setApprovalFailed((f) => ({ ...f, [key]: { error: result.error, code: result.code } }));
      if (result.code === "send_unconfirmed" || result.code === "send_not_kept") setApprovalKept((k) => [row, ...k.filter((r) => approvalKey(r) !== key)]);
      return;
    }
    // Taken here, not in the updater: React runs that later, after the re-read below was issued.
    const at = readClock();
    setApprovalDone((d) => [{ key, row, choice, already: result.already, at, left: false }, ...d.filter((x) => x.key !== key)]);
    onApprovalAnswered?.(row, { choice, already: result.already });
  };
  // An answer's reply, while the list the caller holds may still be a read
  // that left before it: an entry closed HERE is not drawn open again by it.
  const [answeredHere, setAnsweredHere] = useState<Record<string, DecisionEntry>>({});
  const [busy, setBusy] = useState<Record<string, boolean>>({});
  const [notes, setNotes] = useState<Record<string, Note>>({});
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const inFlight = useRef(new Set<string>());

  const shown = decisions.map((d) => {
    const mine = answeredHere[d.id];
    // Only an OLDER read: an entry re-opened after this answer carries the
    // failed outcome recorded after it, and is drawn open so it can be answered again.
    const answeredAt = mine?.closedAt ?? mine?.answer?.at ?? 0;
    const reopenedSince = (d.outcome?.at ?? 0) > answeredAt;
    return mine && mine.status === "closed" && d.status === "open" && !reopenedSince ? mine : d;
  });
  const open = shown.filter((d) => d.status === "open").sort((a, b) => b.createdAt - a.createdAt);
  const closed = shown.filter((d) => d.status === "closed").sort((a, b) => (b.closedAt ?? 0) - (a.closedAt ?? 0));

  const focusRef = useRef<HTMLDivElement | null>(null);
  // Also once the entry arrives: a handoff can land before the read that brings it.
  const focusLoaded = focusId !== null && shown.some((d) => d.id === focusId);
  useEffect(() => {
    focusRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [focusId, focusLoaded]);

  const answer = async (entry: DecisionEntry, choice: DecisionChoice) => {
    // One POST per click, whatever arrives before the buttons are redrawn held.
    if (inFlight.current.has(entry.id)) return;
    const text = entry.freeText && choice.id === "reply" ? (drafts[entry.id] ?? "").trim() || null : null;
    inFlight.current.add(entry.id);
    setBusy((b) => ({ ...b, [entry.id]: true }));
    setNotes((n) => { const next = { ...n }; delete next[entry.id]; return next; });
    const result = await postDecisionAnswer(entry.id, choice.id, text, "app");
    inFlight.current.delete(entry.id);
    setBusy((b) => { const next = { ...b }; delete next[entry.id]; return next; });
    if (!result.ok || !result.decision) {
      setNotes((n) => ({ ...n, [entry.id]: result.ok ? "failed" : refusalOf(result.code) }));
      if (!result.ok && result.code === "owner_only") onRefused?.();
      return;
    }
    const decision = result.decision;
    setAnsweredHere((m) => ({ ...m, [decision.id]: decision }));
    // Closed by the box (nobody can act on it any more), not answered by a person: said as that.
    if (result.already) setNotes((n) => ({ ...n, [decision.id]: decision.closedReason === "superseded" ? "notOpen" : "already" }));
    if (decision.status === "closed") setDrafts((d) => { const next = { ...d }; delete next[decision.id]; return next; });
    onAnswered?.(decision);
  };

  const refs = (entry: DecisionEntry) => (
    (entry.runId || entry.teamId || entry.projectId) ? (
      <div className="mt-2 flex flex-wrap items-center gap-1.5 text-[11px]">
        {entry.runId && (
          <button type="button" onClick={() => onOpenRun?.(entry.runId!)} data-testid="coding-decision-open-run" className="rounded-md bg-white/[0.06] px-2 py-0.5 font-mono text-[var(--text-secondary)] hover:bg-white/10 hover:text-white cursor-pointer">
            {t("codingAgent.decisions.openRun", { id: entry.runId })}
          </button>
        )}
        {entry.teamId && (
          <button type="button" onClick={() => onOpenTeam?.(entry.teamId!)} data-testid="coding-decision-open-team" className="rounded-md bg-white/[0.06] px-2 py-0.5 font-mono text-[var(--text-secondary)] hover:bg-white/10 hover:text-white cursor-pointer">
            {t("codingAgent.decisions.openTeam", { id: entry.teamId })}
          </button>
        )}
        {entry.projectId && (
          <button type="button" onClick={() => onOpenProject?.(entry.projectId!)} data-testid="coding-decision-open-project" className="rounded-md bg-white/[0.06] px-2 py-0.5 font-mono text-[var(--text-secondary)] hover:bg-white/10 hover:text-white cursor-pointer">
            {t("codingAgent.decisions.openProject", { id: entry.projectId })}
          </button>
        )}
      </div>
    ) : null
  );

  /** What is asked: the box's sentence, or the run's own words marked as such. */
  const asked = (entry: DecisionEntry) => entry.askedBy === "agent" ? (
    <div>
      <div className="text-sm font-semibold text-[var(--text-primary)]">
        {entry.runId ? t("codingAgent.decisions.agentAsksRun", { run: entry.runId }) : t("codingAgent.decisions.agentAsks")}
      </div>
      <div className={`${INSET_SURFACE} mt-1.5 px-3 py-2`} data-testid="coding-decision-agent-words">
        <div className="text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">{t("codingAgent.decisions.agentWords")}</div>
        <div className="mt-1 whitespace-pre-wrap break-words text-sm text-[var(--text-secondary)]">{entry.ask}</div>
      </div>
    </div>
  ) : (
    <div className="text-sm font-semibold text-[var(--text-primary)]" data-testid="coding-decision-ask">
      {decisionAskText(t, entry, entry.ask)}
    </div>
  );

  const whoAnswered = (entry: DecisionEntry) => {
    const a = entry.answer;
    if (!a) return null;
    const who = a.by === "assistant" ? t("codingAgent.decisions.byAssistant") : (a.name || t("codingAgent.decisions.byOwner"));
    const parts = [who];
    if (a.via !== "assistant" || a.by !== "assistant") parts.push(t(`codingAgent.decisions.via.${a.via}`));
    return t("codingAgent.decisions.answeredBy", { who: parts.join(" · "), when: timeAgo(a.at, t) });
  };

  const openCard = (entry: DecisionEntry) => {
    const isBusy = Boolean(busy[entry.id]);
    const draft = drafts[entry.id] ?? "";
    const needsWords = new Set<string>(entry.freeText && !draft.trim() ? ["reply"] : []);
    return (
      <div
        key={entry.id}
        ref={entry.id === focusId ? focusRef : undefined}
        data-testid="coding-decision-entry"
        data-decision-id={entry.id}
        data-status="open"
        data-focused={entry.id === focusId ? "true" : undefined}
        className={`${CARD_SURFACE} p-4 ${entry.id === focusId ? "ring-1 ring-[var(--coral-bright)]" : ""}`}
      >
        <div className="flex items-start gap-3">
          <span className="material-symbols-rounded shrink-0 text-[var(--coral-bright)]" style={{ fontSize: 20 }} aria-hidden="true">{KIND_GLYPH[entry.kind]}</span>
          <div className="min-w-0 flex-1">
            {asked(entry)}
            {entry.unblocks && <div className="mt-1 text-xs text-[var(--text-muted)]" data-testid="coding-decision-unblocks">{unblocksText(t, entry)}</div>}
            {refs(entry)}
            <div className="mt-1 text-[11px] text-[var(--text-muted)]">{t("codingAgent.decisions.askedAgo", { when: timeAgo(entry.createdAt, t) })}</div>
          </div>
        </div>
        {entry.outcome && !entry.outcome.ok && (
          <div className="mt-3 text-xs text-amber-300" data-testid="coding-decision-outcome-failed">
            {t("codingAgent.decisions.outcomeFailed")}
            {entry.outcome.detail && <span className="block text-[var(--text-muted)]">{entry.outcome.detail}</span>}
          </div>
        )}
        {canAnswer && entry.freeText && (
          <label className="mt-3 block">
            <span className="text-[11px] text-[var(--text-muted)]">{t("codingAgent.decisions.replyLabel")}</span>
            <textarea
              value={draft}
              onChange={(e) => setDrafts((d) => ({ ...d, [entry.id]: e.target.value }))}
              maxLength={MAX_DECISION_ANSWER_CHARS}
              rows={3}
              disabled={isBusy}
              placeholder={t("codingAgent.decisions.replyPlaceholder")}
              data-testid="coding-decision-reply"
              className={`${FIELD} mt-1 w-full resize-y`}
            />
          </label>
        )}
        {canAnswer ? (
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <ChoiceButtons choices={entry.choices} busy={isBusy} disabledIds={needsWords} onChoose={(c) => void answer(entry, c)} testId="coding-decision-choice" />
          </div>
        ) : (
          <div className="mt-3 text-xs text-[var(--text-muted)]" data-testid="coding-decision-owner-answers">{t("codingAgent.decisions.ownerAnswers")}</div>
        )}
        {notes[entry.id] && notes[entry.id] !== "already" && (
          <div className="mt-2 text-xs text-red-300" role="alert" data-testid="coding-decision-failed">{t(REFUSAL_TEXT[notes[entry.id] as Refusal])}</div>
        )}
      </div>
    );
  };

  const closedCard = (entry: DecisionEntry) => {
    const chosen = entry.answer ? entry.choices.find((c) => c.id === entry.answer!.choiceId) : undefined;
    const by = whoAnswered(entry);
    return (
      <div
        key={entry.id}
        ref={entry.id === focusId ? focusRef : undefined}
        data-testid="coding-decision-entry"
        data-decision-id={entry.id}
        data-status="closed"
        data-focused={entry.id === focusId ? "true" : undefined}
        className={`${CARD_SURFACE} p-4 opacity-90 ${entry.id === focusId ? "ring-1 ring-[var(--coral-bright)]" : ""}`}
      >
        <div className="flex items-start gap-3">
          <span className="material-symbols-rounded shrink-0 text-[var(--text-muted)]" style={{ fontSize: 20 }} aria-hidden="true">{KIND_GLYPH[entry.kind]}</span>
          <div className="min-w-0 flex-1">
            {asked(entry)}
            {refs(entry)}
            {notes[entry.id] === "already" && (
              <div className="mt-2 text-xs text-[var(--text-secondary)]" data-testid="coding-decision-already">{t("codingAgent.decisions.already")}</div>
            )}
            {notes[entry.id] === "notOpen" && (
              <div className="mt-2 text-xs text-[var(--text-secondary)]" data-testid="coding-decision-not-open">{t(REFUSAL_TEXT.notOpen)}</div>
            )}
            {entry.closedReason === "superseded" ? (
              <div className="mt-2 text-xs text-[var(--text-muted)]" data-testid="coding-decision-superseded">
                {t("codingAgent.decisions.superseded", { when: timeAgo(entry.closedAt ?? entry.createdAt, t) })}
              </div>
            ) : (
              <div className="mt-2 text-xs" data-testid="coding-decision-answer">
                {chosen && <div className="font-semibold text-[var(--text-primary)]">{t("codingAgent.decisions.chose", { choice: decisionChoiceLabel(t, chosen) })}</div>}
                {entry.answer?.text && (
                  <div className={`${INSET_SURFACE} mt-1 px-3 py-2 whitespace-pre-wrap break-words text-[var(--text-secondary)]`}>{entry.answer.text}</div>
                )}
                {by && <div className="mt-1 text-[var(--text-muted)]" data-testid="coding-decision-answered-by">{by}</div>}
              </div>
            )}
            {entry.outcome && !entry.outcome.ok && (
              <div className="mt-1 text-xs text-amber-300">
                {t("codingAgent.decisions.outcomeNotDone")}
                {entry.outcome.detail && <span className="block text-[var(--text-muted)]">{entry.outcome.detail}</span>}
              </div>
            )}
          </div>
        </div>
      </div>
    );
  };

  const approvalCard = (row: ApprovalRow) => {
    const key = approvalKey(row);
    const kept = keptKeys.has(key);
    const busyChoice = approvalBusy[key];
    const exec = isCommandRow(row);
    const failed = key in approvalFailed;
    const failedDetail = approvalFailed[key]?.error;
    const unconfirmed = UNCONFIRMED_CODES.has(approvalFailed[key]?.code ?? "");
    return (
      <div key={key} data-testid="approval-row" data-source={row.source} data-approval-id={row.id} className={`${CARD_SURFACE} p-4`}>
        <div className="flex items-start gap-3">
          <span className="material-symbols-rounded shrink-0 text-[var(--coral-bright)]" style={{ fontSize: 20 }} aria-hidden="true">{exec || !isExecSource(row.source) ? APPROVAL_GLYPH[row.source] : KIND_GLYPH.approval}</span>
          {/* Selectable, as the desktop around its windows is not: a kept e-mail is there to be copied. */}
          <div className="min-w-0 flex-1 select-text">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-[var(--text-muted)]">
              <span data-testid="approval-source" className="rounded-full bg-white/[0.08] px-2 py-px font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
                {approvalSourceLabel(t, row.source)}
              </span>
              {row.agent && <span data-testid="approval-agent" className="font-semibold text-[var(--text-primary)] break-all">{row.agent}</span>}
              <span data-testid="approval-when">{t("codingAgent.decisions.askedAgo", { when: timeAgo(row.createdAt, t) })}</span>
            </div>
            <div className="mt-1.5 text-xs text-[var(--text-muted)]">
              {t(exec
                ? "codingAgent.approvals.wants.exec"
                : isExecSource(row.source)
                  ? "codingAgent.approvals.wants.request"
                  : row.source === "email-draft" ? "codingAgent.approvals.wants.emailDraft" : "codingAgent.approvals.wants.emailSend")}
            </div>
            {exec ? (
              <pre data-testid="approval-action" className={`${INSET_SURFACE} mt-1 px-3 py-2 m-0 whitespace-pre-wrap break-words font-mono text-[13px] leading-relaxed text-[var(--text-primary)]`}>{row.action}</pre>
            ) : (
              <div data-testid="approval-action" className="mt-1 whitespace-pre-wrap break-words text-sm font-semibold text-[var(--text-primary)]">{row.action}</div>
            )}
            {row.detail && (
              <details data-testid="approval-detail" open={kept || row.detailOpen === true} className="mt-2 text-xs">
                <summary className="cursor-pointer select-none text-[var(--text-muted)] hover:text-[var(--text-secondary)]">{t("codingAgent.approvals.detail")}</summary>
                <div className={`${INSET_SURFACE} mt-1 px-3 py-2 whitespace-pre-wrap break-words text-[var(--text-secondary)]`}>{row.detail}</div>
              </details>
            )}
          </div>
        </div>
        {!kept && <div className="mt-3 flex flex-wrap items-center gap-2">
          {/* Not offered for what the owner could not be shown whole: its detail says why. */}
          {row.approvable !== false && (
            <button
              type="button"
              onClick={() => void answerApproval(row, "approve")}
              disabled={Boolean(busyChoice)}
              data-testid="approval-approve"
              className={`${BTN_PRIMARY} flex-1 @md:flex-none disabled:opacity-50 disabled:cursor-wait`}
            >
              {busyChoice === "approve" ? t("codingAgent.approvals.approving") : t("codingAgent.approvals.approve")}
            </button>
          )}
          <button
            type="button"
            onClick={() => void answerApproval(row, "reject")}
            disabled={Boolean(busyChoice)}
            data-testid="approval-reject"
            className={`${BTN_SECONDARY} flex-1 @md:flex-none disabled:opacity-50 disabled:cursor-wait`}
          >
            {busyChoice === "reject" ? t("codingAgent.approvals.rejecting") : t("codingAgent.approvals.reject")}
          </button>
        </div>}
        {failed && (
          <div className={`mt-2 text-xs ${unconfirmed ? "text-amber-300" : "text-red-300"}`} role="alert" data-testid="approval-failed" data-unconfirmed={unconfirmed ? "true" : undefined}>
            {t(unconfirmed ? "codingAgent.approvals.answerUnconfirmed" : "codingAgent.approvals.answerFailed")}
            {failedDetail && <span className="block text-[var(--text-muted)]">{failedDetail}</span>}
          </div>
        )}
      </div>
    );
  };

  const doneLine = (done: ApprovalDone) => (
    <div
      key={done.key}
      data-testid={done.already ? "approval-already" : "approval-done"}
      data-source={done.row.source}
      className={`${CARD_SURFACE} flex items-start gap-2 px-4 py-2.5 text-xs text-[var(--text-secondary)] opacity-90`}
      role="status"
    >
      <span className="material-symbols-rounded shrink-0 text-[var(--text-muted)]" style={{ fontSize: 16 }} aria-hidden="true">
        {done.already ? "info" : done.choice === "approve" ? "check_circle" : "block"}
      </span>
      <div className="min-w-0 flex-1">
        <div className="font-semibold text-[var(--text-primary)]">
          {done.already
            ? t("codingAgent.approvals.answeredElsewhere")
            : t(done.choice === "approve" ? "codingAgent.approvals.approved" : "codingAgent.approvals.rejected")}
        </div>
        <div className={`mt-0.5 truncate text-[var(--text-muted)] ${isCommandRow(done.row) ? "font-mono" : ""}`}>
          {approvalSourceLabel(t, done.row.source)}{done.row.agent ? ` · ${done.row.agent}` : ""} · {done.row.action.split("\n")[0]}
        </div>
      </div>
    </div>
  );

  // "Nothing is waiting" only when every read worked and nothing is left.
  const nothingWaiting = open.length === 0 && liveApprovals.length === 0 && readState === "ok" && failedSources.length === 0;

  return (
    <div className="mt-1 flex flex-col gap-6 pb-6" data-testid="coding-decision-inbox">
      <section className="flex flex-col gap-3" data-testid="coding-decision-open">
        <h2 className={SECTION_LABEL}>{t("codingAgent.decisions.openHeading")}</h2>
        {failedSources.length > 0 && (
          <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-200" role="alert" data-testid="approvals-read-failed">
            {t("codingAgent.approvals.sourcesFailed", {
              sources: failedSources.map((s) => t(`codingAgent.approvals.sourceName.${APPROVAL_SOURCE_KEY[s]}`)).join(", "),
            })}
          </div>
        )}
        {[...approvalKept, ...liveApprovals.filter((row) => !keptKeys.has(approvalKey(row)))].sort((a, b) => b.createdAt - a.createdAt).map(approvalCard)}
        {approvalDone.map(doneLine)}
        {readState === "failed" && (
          <div className="flex items-center gap-3 text-sm text-red-300" role="alert" data-testid="coding-decision-read-failed">
            <span>{t("codingAgent.decisions.readFailed")}</span>
            <button type="button" onClick={() => onRetry?.()} data-testid="coding-decision-retry" className="rounded-md bg-white/[0.06] px-2 py-0.5 text-xs text-[var(--text-secondary)] hover:bg-white/10 hover:text-white cursor-pointer">
              {t("codingAgent.decisions.retry")}
            </button>
          </div>
        )}
        {nothingWaiting
          ? <p className="text-sm text-[var(--text-muted)]" data-testid="coding-decision-none">{t(approvals ? "codingAgent.approvals.noneOpen" : "codingAgent.decisions.noneOpen")}</p>
          : open.map(openCard)}
        {readState === "pending" && shown.length === 0 && liveApprovals.length === 0 && (
          <p className="text-sm text-[var(--text-muted)]" role="status" data-testid="coding-decision-loading">{t("loading")}</p>
        )}
      </section>
      {closed.length > 0 && (
        <section className="flex flex-col gap-3" data-testid="coding-decision-closed">
          <h2 className={SECTION_LABEL}>{t("codingAgent.decisions.closedHeading")}</h2>
          {closed.map(closedCard)}
        </section>
      )}
    </div>
  );
}

// ── The desktop's card ──────────────────────────────────────────────────────

/** A `coding_decision` notice off the owner-notice ring (src/lib/coding-decision-notify.ts), as the card draws it. */
export interface DecisionNoticeView {
  decisionId: string;
  reason: string;
  params: DecisionParams;
  runId: string | null;
  teamId: string | null;
  projectId: string | null;
  askedBy: "box" | "agent";
  choices: DecisionChoice[];
  /** The box's own English line, for a reason this catalogue cannot word. */
  message: string;
}

/** The ring's notice read defensively — the ring is a file on disk in between — or null when it names no entry. */
export function readDecisionNotice(action: Record<string, unknown>): DecisionNoticeView | null {
  const id = action.decisionId;
  if (typeof id !== "string" || !DECISION_ID_RE.test(id)) return null;
  const ref = (v: unknown) => (typeof v === "string" && DECISION_REF_RE.test(v) ? v : null);
  return {
    decisionId: id,
    reason: isDecisionReason(action.reason) ? action.reason : "",
    params: cleanDecisionParams(action.params),
    runId: ref(action.runId),
    teamId: ref(action.teamId),
    projectId: ref(action.projectId),
    askedBy: action.askedBy === "agent" ? "agent" : "box",
    choices: cleanDecisionChoices(action.choices),
    message: typeof action.message === "string" ? action.message.slice(0, 600) : "",
  };
}

/** The desktop column's own button sizes (the other top-right cards'), not the app's touch-sized ones. */
const NOTICE_LOOK = {
  primary: "px-2.5 py-1.5 rounded-md bg-orange-500 hover:bg-orange-600 disabled:opacity-50 disabled:cursor-not-allowed text-white text-xs font-semibold transition-colors cursor-pointer border-none inline-flex items-center justify-center gap-1",
  secondary: "px-2.5 py-1.5 rounded-md bg-white/5 hover:bg-white/10 disabled:opacity-50 disabled:cursor-not-allowed text-white/70 text-xs font-medium transition-colors cursor-pointer border-none inline-flex items-center justify-center gap-1",
  // Sentence case and no tracking: the card is 320 px, and the choices should fit one row.
  badge: "rounded-full bg-white/20 px-1.5 py-px text-[10px] font-semibold",
};

export interface CodingDecisionNoticeProps {
  notice: DecisionNoticeView;
  /** The entry was answered (here, or before — `already`): the card goes. */
  onAnswered: (decisionId: string) => void;
  /** Open: the app's inbox, at this entry. */
  onOpen: (decisionId: string) => void;
  onDismiss: (decisionId: string) => void;
  /**
   * Whether the signed-in user may answer, as the route said (default: yes);
   * anyone else is told the owner does. `null`: not known yet, so neither.
   */
  canAnswer?: boolean | null;
  /** The route refused this user's answer (`owner_only`): they may not answer any more. */
  onRefused?: () => void;
}

/**
 * One entry as a top-right card on the desktop: what is asked and its choices
 * (the same POST as the inbox, `via: "desktop"`), and Open. An entry the
 * AGENT asked carries no words of the run's here — the fixed line and Open,
 * and the words are read in the inbox. A reply needs a box to type in, which
 * the inbox has: `reply` is never a button on the card.
 */
export function CodingDecisionNotice({ notice, onAnswered, onOpen, onDismiss, canAnswer = true, onRefused }: CodingDecisionNoticeProps) {
  const { t } = useT();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<Refusal | "outcome" | null>(null);
  const inFlight = useRef(false);
  const agent = notice.askedBy === "agent";
  const choices = agent || !canAnswer ? [] : notice.choices.filter((c) => c.id !== "reply");
  const line = agent
    ? (notice.runId ? t("codingAgent.decisions.noticeAgentRun", { run: notice.runId }) : t("codingAgent.decisions.noticeAgent"))
    : decisionAskText(t, notice, notice.message);

  const choose = async (choice: DecisionChoice) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setFailed(null);
    const result = await postDecisionAnswer(notice.decisionId, choice.id, null, "desktop");
    inFlight.current = false;
    setBusy(false);
    if (!result.ok || !result.decision) {
      setFailed(result.ok ? "failed" : refusalOf(result.code));
      if (!result.ok && result.code === "owner_only") onRefused?.();
      return;
    }
    const decision = result.decision;
    if (decision.status === "open") { setFailed("outcome"); return; }
    if (result.already && decision.closedReason === "superseded") {
      window.dispatchEvent(new CustomEvent("clawbox:toast", { detail: { message: t(REFUSAL_TEXT.notOpen) } }));
      onAnswered(notice.decisionId);
      return;
    }
    const recorded = decision.answer ? decision.choices.find((c) => c.id === decision.answer!.choiceId) : undefined;
    if (recorded) {
      const label = decisionChoiceLabel(t, recorded);
      window.dispatchEvent(new CustomEvent("clawbox:toast", {
        detail: { message: result.already ? t("codingAgent.decisions.noticeAlready", { choice: label }) : t("codingAgent.decisions.noticeAnswered", { choice: label }), type: "success" },
      }));
    }
    onAnswered(notice.decisionId);
  };

  return (
    <div
      className="pointer-events-auto rounded-xl bg-[var(--bg-elevated)] border border-white/10 shadow-2xl overflow-hidden animate-in slide-in-from-top-2 fade-in duration-300"
      role="status"
      aria-live="polite"
      data-testid="coding-decision-notice"
      data-decision-id={notice.decisionId}
    >
      <div className="flex items-start gap-3 px-4 py-3">
        <div className="w-9 h-9 rounded-full flex items-center justify-center shrink-0 bg-orange-500/15 border border-orange-500/30">
          <span className="material-symbols-rounded text-orange-400" style={{ fontSize: 20 }} aria-hidden="true">{agent ? "help" : "how_to_vote"}</span>
        </div>
        <div className="flex-1 min-w-0">
          <div className="text-sm font-semibold text-white">{t("codingAgent.decisions.noticeTitle")}</div>
          <div className="text-xs text-white/70 mt-0.5 break-words" data-testid="coding-decision-notice-line">{line}</div>
          {(notice.runId || notice.teamId) && (
            <div className="text-[11px] text-white/40 font-mono mt-0.5 truncate">{notice.runId ?? notice.teamId}</div>
          )}
        </div>
        <button
          type="button"
          onClick={() => onDismiss(notice.decisionId)}
          className="pointer-events-auto w-7 h-7 flex items-center justify-center rounded-md text-white/40 hover:text-white hover:bg-white/10 transition-colors shrink-0 bg-transparent border-none cursor-pointer"
          aria-label={t("codingAgent.noticeDismiss")}
        >
          <span className="material-symbols-rounded" style={{ fontSize: 18 }}>close</span>
        </button>
      </div>
      {failed && (
        <div className="px-4 pb-2 text-[11px] text-red-300" role="alert" data-testid="coding-decision-notice-failed">
          {failed === "outcome" ? t("codingAgent.decisions.outcomeFailed") : t(REFUSAL_TEXT[failed])}
        </div>
      )}
      {canAnswer === false && (
        <div className="px-4 pb-2 text-[11px] text-white/50" data-testid="coding-decision-notice-owner-answers">{t("codingAgent.decisions.ownerAnswers")}</div>
      )}
      {choices.length > 0 && (
        <div className="pointer-events-auto flex flex-wrap items-center gap-1.5 px-4 pb-2">
          <ChoiceButtons choices={choices} busy={busy} onChoose={(c) => void choose(c)} testId="coding-decision-notice-choice" look={NOTICE_LOOK} />
        </div>
      )}
      <div className="pointer-events-auto flex items-center px-4 pb-3">
        <button
          type="button"
          onClick={() => onOpen(notice.decisionId)}
          data-testid="coding-decision-notice-open"
          className="flex-1 px-3 py-1.5 rounded-md bg-white/10 hover:bg-white/15 text-white text-xs font-semibold transition-colors cursor-pointer border-none inline-flex items-center justify-center gap-1.5"
        >
          <span className="material-symbols-rounded" style={{ fontSize: 14 }} aria-hidden="true">smart_toy</span>
          {t("codingAgent.decisions.noticeOpen")}
        </button>
      </div>
    </div>
  );
}
