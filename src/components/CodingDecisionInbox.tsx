"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { useT } from "@/lib/i18n";
import {
  DECISION_ID_RE,
  DECISION_REF_RE,
  MAX_DECISION_ANSWER_CHARS,
  cleanDecisionChoices,
  cleanDecisionParams,
  decisionAbout,
  decisionWordKeys,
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
import { timeAgo } from "./clawkeep-ui";
import { Button, Buttons, Fold, Icon, Note, Section, Tag } from "./kit";
import { readWorkName, type WorkName } from "@/lib/task-title";

/**
 * The decision inbox (src/lib/coding-decisions.ts) — everything a Coding
 * Agent run or team waits on a person for — as the first group of a project's
 * overview, and the desktop's top-right card for one entry (`CodingDecisionNotice`).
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
  // The entry's own values last: a run or a team the app knows by name is called by it, not by its id.
  const all = { ...(e.runId ? { run: e.runId } : {}), ...(e.teamId ? { team: e.teamId } : {}), ...(e.taskId ? { task: e.taskId } : {}), ...e.params } as Record<string, string | number>;
  return { what: all.team ?? all.run ?? "", ...all };
}

/** What a box-authored entry asks, in the owner's language. */
export function decisionAskText(t: Translate, e: Wordable, english: string): string {
  return isDecisionReason(e.reason) ? worded(t, `codingAgent.decisions.${decisionWordKeys(e).ask}`, slots(e), english) : english;
}

function unblocksText(t: Translate, e: DecisionEntry): string {
  return worded(t, `codingAgent.decisions.${decisionWordKeys(e).unblocks}`, slots(e), e.unblocks);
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

/** What the route says each entry's run and team are called, by id; one with no word of its own has no title. */
export const readDecisionNames = (raw: unknown): Record<string, WorkName | undefined> =>
  Object.fromEntries(Object.entries(raw ?? {}).map(([id, name]) => [id, readWorkName(name)]));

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

/** The choices as the desktop card's buttons, in the entry's order: the recommended one first, filled and marked. */
function ChoiceButtons({
  choices, busy, disabledIds, onChoose, testId, look,
}: {
  choices: DecisionChoice[];
  busy: boolean;
  disabledIds?: ReadonlySet<string>;
  onChoose: (choice: DecisionChoice) => void;
  testId: string;
  look: { primary: string; secondary: string; badge: string };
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
  /** What a run, a team and a project are called, where the app still has them: a person is asked about a name, not an id. */
  names?: { run?: (id: string) => string | null | undefined; team?: (id: string) => string | null | undefined; project?: (id: string) => string | null | undefined; /** The subtitle of the run or team an entry is about. */ about?: (id: string) => string | undefined };
  /** On a page of its own things: nothing is drawn while nothing waits and nothing was asked. */
  quiet?: boolean;
  /** The open questions' heading, where the page has a name of its own for them. */
  title?: ReactNode;
  /** What stands between the open questions and the ones already answered. */
  children?: ReactNode;
}

type Said = "already" | Refusal;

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

export default function CodingDecisionInbox({ decisions, readState = "ok", canAnswer = true, onRefused, onRetry, focusId = null, onAnswered, onOpenRun, onOpenTeam, onOpenProject, approvals, approvalsFailed, approvalsReadAt = 0, onApprovalAnswered, names, quiet, title, children }: CodingDecisionInboxProps) {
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
  const [notes, setNotes] = useState<Record<string, Said>>({});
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

  const focusRef = useRef<HTMLLIElement | null>(null);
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

  /** The entry with its run and team called by what they are doing, in quotes, where the app knows. */
  const named = (entry: DecisionEntry): DecisionEntry => {
    const run = entry.runId && names?.run?.(entry.runId), team = entry.teamId && names?.team?.(entry.teamId);
    return !run && !team ? entry : { ...entry, params: { ...entry.params, ...(run ? { run: t("codingAgent.app.quoted", { name: run }) } : {}), ...(team ? { team: t("codingAgent.app.quoted", { name: team }) } : {}) } };
  };
  /** What it is about: the run's, the team's and the project's own pages, but for the one this stands on. */
  const refs = (entry: DecisionEntry) => {
    const go = [
      entry.runId && onOpenRun && { id: "run", icon: "smart_toy", to: () => onOpenRun(entry.runId!), says: names?.run?.(entry.runId) ? t("codingAgent.app.openTask") : t("codingAgent.decisions.openRun", { id: entry.runId }) },
      entry.teamId && onOpenTeam && { id: "team", icon: "groups", to: () => onOpenTeam(entry.teamId!), says: names?.team?.(entry.teamId) ? t("codingAgent.app.openTeam") : t("codingAgent.decisions.openTeam", { id: entry.teamId }) },
      entry.projectId && onOpenProject && { id: "project", icon: "folder", to: () => onOpenProject(entry.projectId!), says: names?.project?.(entry.projectId) ?? t("codingAgent.decisions.openProject", { id: entry.projectId }) },
    ].filter((x) => !!x);
    return go.length > 0 && <div className="co-refs">{go.map((x) => <Button key={x.id} kind="quiet" small icon={x.icon} onClick={x.to} testId={`coding-decision-open-${x.id}`}>{x.says}</Button>)}</div>;
  };

  /** What is asked: the box's sentence, or the run's own words marked as such. */
  const about = (entry: DecisionEntry) => { const id = decisionAbout(entry)?.id, says = id && names?.about?.(id); return says && <span className="co-about co-gist" data-testid="coding-decision-about">{says}</span>; };
  const asks = (entry: DecisionEntry) => {
    const of = decisionAbout(entry), name = of && names?.[of.kind]?.(of.id);
    return name ? t("codingAgent.app.taskAsks", { task: t("codingAgent.app.quoted", { name }) }) : of ? t("codingAgent.decisions.agentAsksRun", { run: of.id }) : t("codingAgent.decisions.agentAsks");
  };
  const asked = (entry: DecisionEntry) => entry.askedBy === "agent" ? (
    <>
      <strong>{asks(entry)}</strong>
      {about(entry)}
      <blockquote className="co-words" data-testid="coding-decision-agent-words">
        <span className="k-small">{t("codingAgent.decisions.agentWords")}</span>
        <span>{entry.ask}</span>
      </blockquote>
    </>
  ) : <><strong data-testid="coding-decision-ask">{decisionAskText(t, named(entry), entry.ask)}</strong>{about(entry)}</>;

  const whoAnswered = (entry: DecisionEntry) => {
    const a = entry.answer;
    if (!a) return null;
    const who = a.by === "assistant" ? t("codingAgent.decisions.byAssistant") : (a.name || t("codingAgent.decisions.byOwner"));
    const parts = [who];
    if (a.via !== "assistant" || a.by !== "assistant") parts.push(t(`codingAgent.decisions.via.${a.via}`));
    return t("codingAgent.decisions.answeredBy", { who: parts.join(" · "), when: timeAgo(a.at, t) });
  };
  const card = (entry: DecisionEntry, inside: ReactNode) => (
    <li
      key={entry.id} ref={entry.id === focusId ? focusRef : undefined} className="co-ask" data-testid="coding-decision-entry"
      data-decision-id={entry.id} data-item={[entry.teamId, entry.runId].filter(Boolean).join(" ") || undefined} data-status={entry.status} data-focused={entry.id === focusId ? "true" : undefined}
    >
      <Icon name={KIND_GLYPH[entry.kind]} />
      <div>{inside}</div>
    </li>
  );
  const undone = (entry: DecisionEntry, says: string, testId?: string) => entry.outcome && !entry.outcome.ok && (
    <Note tone="warn" live={false} title={says} testId={testId}>{entry.outcome.detail && <span className="k-small">{entry.outcome.detail}</span>}</Note>
  );

  const openCard = (entry: DecisionEntry, i: number) => {
    const isBusy = Boolean(busy[entry.id]);
    const draft = drafts[entry.id] ?? "";
    return card(entry, (
      <>
        {asked(entry)}
        {/* The assistant's help so far, and what is open: a model's words, quoted. */}
        {(entry.tried?.length || entry.stillOpen) && (
          <blockquote className="co-words" data-testid="coding-decision-help">
            {!!entry.tried?.length && <span className="k-small">{t("codingAgent.decisions.assistantTried")}</span>}
            {entry.tried?.map((said, n) => <span key={n}>{said}</span>)}
            {entry.stillOpen && <span className="k-small">{t("codingAgent.decisions.stillOpen")}</span>}
            {entry.stillOpen && <span>{entry.stillOpen}</span>}
          </blockquote>
        )}
        {entry.unblocks && <p className="k-help" data-testid="coding-decision-unblocks">{unblocksText(t, named(entry))}</p>}
        <p className="k-small">{t("codingAgent.decisions.askedAgo", { when: timeAgo(entry.createdAt, t) })}</p>
        {refs(entry)}
        {undone(entry, t("codingAgent.decisions.outcomeFailed"), "coding-decision-outcome-failed")}
        {canAnswer && entry.freeText && (
          <label className="k-field">
            <span className="k-field-label">{t("codingAgent.decisions.replyLabel")}</span>
            <span className="k-box"><textarea
              value={draft} rows={3} maxLength={MAX_DECISION_ANSWER_CHARS} disabled={isBusy} placeholder={t("codingAgent.decisions.replyPlaceholder")}
              onChange={(e) => setDrafts((d) => ({ ...d, [entry.id]: e.target.value }))} data-testid="coding-decision-reply"
            /></span>
          </label>
        )}
        {!canAnswer ? <p className="k-help" data-testid="coding-decision-owner-answers">{t("codingAgent.decisions.ownerAnswers")}</p> : <Buttons>
          {/* One orange button on the page: the recommended answer of the question asked last. */}
          {entry.choices.map((choice) => (
            <Button
              key={choice.id} kind={choice.recommended ? (i === 0 ? "main" : "key") : choice.id === "reply" ? "key" : "quiet"} disabled={isBusy || (choice.id === "reply" && Boolean(entry.freeText) && !draft.trim())}
              onClick={() => void answer(entry, choice)} testId={`coding-decision-choice-${choice.id}`} data-recommended={choice.recommended ? "true" : undefined}
            >
              {decisionChoiceLabel(t, choice)}{choice.recommended && <span className="co-best" data-testid="coding-decision-recommended">{t("recommended")}</span>}
            </Button>
          ))}
        </Buttons>}
        {notes[entry.id] && notes[entry.id] !== "already" && <Note tone="bad" title={t(REFUSAL_TEXT[notes[entry.id] as Refusal])} testId="coding-decision-failed" />}
      </>
    ));
  };

  const closedCard = (entry: DecisionEntry) => {
    const chosen = entry.answer ? entry.choices.find((c) => c.id === entry.answer!.choiceId) : undefined;
    const by = whoAnswered(entry);
    return card(entry, (
      <>
        {asked(entry)}
        {notes[entry.id] === "already" && <Note live title={t("codingAgent.decisions.already")} testId="coding-decision-already" />}
        {notes[entry.id] === "notOpen" && <Note live title={t(REFUSAL_TEXT.notOpen)} testId="coding-decision-not-open" />}
        {entry.closedReason === "superseded"
          ? <p className="k-help" data-testid="coding-decision-superseded">{t("codingAgent.decisions.superseded", { when: timeAgo(entry.closedAt ?? entry.createdAt, t) })}</p>
          : (
            <div className="co-answer" data-testid="coding-decision-answer">
              {chosen && <Tag tone="good">{t("codingAgent.decisions.chose", { choice: decisionChoiceLabel(t, chosen) })}</Tag>}
              {entry.answer?.text && <blockquote className="co-words"><span>{entry.answer.text}</span></blockquote>}
              {by && <span className="k-small" data-testid="coding-decision-answered-by">{by}</span>}
            </div>
          )}
        {undone(entry, t("codingAgent.decisions.outcomeNotDone"))}
        {refs(entry)}
      </>
    ));
  };

  /** What another agent waits on: who, what it wants to do, whole, and the two answers. */
  const approvalCard = (row: ApprovalRow) => {
    const key = approvalKey(row);
    const kept = keptKeys.has(key);
    const busyChoice = approvalBusy[key];
    const exec = isCommandRow(row);
    const unconfirmed = UNCONFIRMED_CODES.has(approvalFailed[key]?.code ?? "");
    const failedDetail = approvalFailed[key]?.error;
    return (
      <li key={key} className="co-ask" data-testid="approval-row" data-source={row.source} data-approval-id={row.id}>
        <Icon name={exec || !isExecSource(row.source) ? APPROVAL_GLYPH[row.source] : KIND_GLYPH.approval} />
        {/* Selectable, as the desktop around its windows is not: a kept e-mail is there to be copied. */}
        <div className="select-text">
          <span className="co-from">
            <span data-testid="approval-source"><Tag>{approvalSourceLabel(t, row.source)}</Tag></span>
            {row.agent && <strong data-testid="approval-agent">{row.agent}</strong>}
            <span className="k-small" data-testid="approval-when">{t("codingAgent.decisions.askedAgo", { when: timeAgo(row.createdAt, t) })}</span>
          </span>
          <p className="k-help">
            {t(exec
              ? "codingAgent.approvals.wants.exec"
              : isExecSource(row.source)
                ? "codingAgent.approvals.wants.request"
                : row.source === "email-draft" ? "codingAgent.approvals.wants.emailDraft" : "codingAgent.approvals.wants.emailSend")}
          </p>
          {exec ? <pre className="co-out co-whole" data-testid="approval-action">{row.action}</pre> : <strong className="co-lines-kept" data-testid="approval-action">{row.action}</strong>}
          {row.detail && (
            <details className="co-detail" data-testid="approval-detail" open={kept || row.detailOpen === true}>
              <summary>{t("codingAgent.approvals.detail")}</summary>
              <div className="co-words">{row.detail}</div>
            </details>
          )}
          {!kept && <Buttons>
            {/* Not offered for what the owner could not be shown whole: its detail says why. */}
            {row.approvable !== false && <Button onClick={() => void answerApproval(row, "approve")} disabled={Boolean(busyChoice)} testId="approval-approve">{busyChoice === "approve" ? t("codingAgent.approvals.approving") : t("codingAgent.approvals.approve")}</Button>}
            <Button kind="quiet" onClick={() => void answerApproval(row, "reject")} disabled={Boolean(busyChoice)} testId="approval-reject">{busyChoice === "reject" ? t("codingAgent.approvals.rejecting") : t("codingAgent.approvals.reject")}</Button>
          </Buttons>}
          {key in approvalFailed && (
            <div className="co-wide" role="alert" data-testid="approval-failed" data-unconfirmed={unconfirmed ? "true" : undefined}>
              <Note live={false} tone={unconfirmed ? "warn" : "bad"} title={t(unconfirmed ? "codingAgent.approvals.answerUnconfirmed" : "codingAgent.approvals.answerFailed")}>{failedDetail || undefined}</Note>
            </div>
          )}
        </div>
      </li>
    );
  };
  const doneLine = (done: ApprovalDone) => (
    <li key={done.key} className="co-ask" role="status" data-testid={done.already ? "approval-already" : "approval-done"} data-source={done.row.source}>
      <Icon name={done.already ? "info" : done.choice === "approve" ? "check_circle" : "block"} />
      <div>
        <strong>{done.already
          ? t("codingAgent.approvals.answeredElsewhere")
          : t(done.choice === "approve" ? "codingAgent.approvals.approved" : "codingAgent.approvals.rejected")}</strong>
        <p className={isCommandRow(done.row) ? "k-small k-mono" : "k-small"}>{approvalSourceLabel(t, done.row.source)}{done.row.agent ? ` · ${done.row.agent}` : ""} · {done.row.action.split("\n")[0]}</p>
      </div>
    </li>
  );
  const waiting = [...approvalKept, ...liveApprovals.filter((row) => !keptKeys.has(approvalKey(row)))].sort((a, b) => b.createdAt - a.createdAt);
  // "Nothing is waiting" only when every read worked and nothing is left.
  const nothingWaiting = open.length === 0 && liveApprovals.length === 0 && readState === "ok" && failedSources.length === 0;

  const something = open.length > 0 || waiting.length > 0 || approvalDone.length > 0 || failedSources.length > 0 || readState === "failed";
  if (quiet && !children && !something && closed.length === 0) return null;
  // Which entry the answered fold opens for: the one pointed at, and the last one answered here.
  const opensFor = [closed.find((d) => d.id === focusId)?.id, closed.find((d) => answeredHere[d.id])?.id].filter(Boolean).join(" ");
  return (
    <div className="co-stack" data-testid="coding-decision-inbox">
      {(!quiet || something) && (
        <Section title={title ?? t("codingAgent.decisions.openHeading")} testId="coding-decision-open">
          {readState === "failed" && (
            <div className="co-in"><Note tone="bad" title={t("codingAgent.decisions.readFailed")} testId="coding-decision-read-failed" action={<Button small onClick={() => onRetry?.()} testId="coding-decision-retry">{t("codingAgent.decisions.retry")}</Button>} /></div>
          )}
          {failedSources.length > 0 && (
            <div className="co-in" role="alert" data-testid="approvals-read-failed"><Note live={false} tone="warn" title={t("codingAgent.approvals.sourcesFailed", {
              sources: failedSources.map((s) => t(`codingAgent.approvals.sourceName.${APPROVAL_SOURCE_KEY[s]}`)).join(", "),
            })} /></div>
          )}
          {(waiting.length > 0 || approvalDone.length > 0 || open.length > 0) && <ul className="co-jobs">{waiting.map(approvalCard)}{approvalDone.map(doneLine)}{open.map(openCard)}</ul>}
          {nothingWaiting && <p className="co-in k-help" data-testid="coding-decision-none">{t(approvals ? "codingAgent.approvals.noneOpen" : "codingAgent.decisions.noneOpen")}</p>}
          {readState === "pending" && shown.length === 0 && liveApprovals.length === 0 && <p className="co-in k-help" role="status" data-testid="coding-decision-loading">{t("loading")}</p>}
        </Section>
      )}
      {children}
      {closed.length > 0 && (
        // Opens by itself for the one just answered here, and for the one a card pointed at.
        <Fold key={opensFor} keep open={opensFor !== ""} icon="inbox" title={t("codingAgent.decisions.closedHeading")} about={t("codingAgent.app.answered", { n: closed.length })} testId="coding-decision-closed">
          <ul className="co-jobs">{closed.map(closedCard)}</ul>
        </Fold>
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
  /** The run's or team's own title, where it has one. */
  title?: string;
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
    title: readWorkName(action).title,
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
  // Called by its title, in quotes, where it has one; its id stays under the line.
  const about = decisionAbout(notice), name = notice.title && t("codingAgent.app.quoted", { name: notice.title });
  const line = agent
    ? (about ? t("codingAgent.decisions.noticeAgentRun", { run: name || about.id }) : t("codingAgent.decisions.noticeAgent"))
    : decisionAskText(t, name ? { ...notice, params: { ...notice.params, [about?.kind ?? "run"]: name } } : notice, notice.message);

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
          {about && (
            <div className="text-[11px] text-white/40 font-mono mt-0.5 truncate">{about?.id}</div>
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
