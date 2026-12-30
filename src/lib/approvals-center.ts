/**
 * The Approvals app's other sources (TASK-3701): every action an agent waits
 * on that is not an entry of the Coding Agent's decision inbox — an OpenClaw
 * or Hermes exec approval, an e-mail to send, a draft to approve — listed as
 * rows (`ApprovalRow`, src/lib/coding-decision-state.ts) and answered through
 * the source's own decide path.
 *
 * SERVER ONLY. One adapter per source module; each keeps its own store and
 * rules, so an answer given elsewhere (a chat card, Telegram, the terminal)
 * is simply no longer listed, and an answer from here that comes too late is
 * `already: true` — nothing runs twice.
 *
 * WHO. Only the owner's signed-in session lists or answers: the decisions
 * route (src/app/setup-api/coding-agent/decisions/route.ts) checks that before
 * it calls in, and this module refuses any other identity as well.
 */
import {
  APPROVAL_ID_RE,
  APPROVAL_SOURCES,
  isApprovalChoice,
  isApprovalSource,
  parseApprovalRow,
  type ApprovalAnswer,
  type ApprovalChoice,
  type ApprovalRow,
  type ApprovalSource,
} from "@/lib/coding-decision-state";
import { answerEmailApproval, listDraftEmailApprovals, listQueuedEmailApprovals } from "@/lib/email-approval";
import { answerOpenclawExecApproval, listOpenclawExecApprovals } from "@/lib/gateway-approvals-server";
import { answerHermesExecApproval, listHermesExecApprovals } from "@/lib/hermes-approvals";
import type { SessionIdentity } from "@/lib/session-identity";

export interface ApprovalAdapter {
  /** The sources this adapter lists and answers; a row of any other source it returns is dropped. */
  sources: readonly ApprovalSource[];
  /** What waits now: [] when the source is not in use on this box; THROWS when it cannot be read. */
  list(identity: SessionIdentity): Promise<ApprovalRow[]>;
  /** Answer one through the source's own decide path. `signal`: the owner's request, for a source that can still stop before it sends. */
  answer(source: ApprovalSource, id: string, choice: ApprovalChoice, identity: SessionIdentity, signal?: AbortSignal): Promise<ApprovalAnswer>;
}

/**
 * The adapters the route asks, one per source module — the e-mail module's two
 * read apart, so a mailbox that fails or hangs never hides the box's own SMTP
 * queue. The exec sources list [] while their harness is not the box's active one.
 */
export const APPROVAL_ADAPTERS: ApprovalAdapter[] = [
  {
    sources: ["openclaw-exec"],
    list: () => listOpenclawExecApprovals(),
    answer: (_source, id, choice) => answerOpenclawExecApproval(id, choice),
  },
  { sources: ["email-send"], list: () => listQueuedEmailApprovals(), answer: answerEmailApproval },
  { sources: ["email-draft"], list: listDraftEmailApprovals, answer: answerEmailApproval },
  {
    sources: ["hermes-exec"],
    list: () => listHermesExecApprovals(),
    answer: (_source, id, choice) => answerHermesExecApproval(id, choice),
  },
];

/** How long one source's list may take before it is reported unreadable. */
export const APPROVAL_LIST_TIMEOUT_MS = 4_000;

export interface ApprovalList {
  /** Newest first. */
  approvals: ApprovalRow[];
  /** The sources that could not be read (threw, timed out, answered nonsense), in APPROVAL_SOURCES order. */
  failed: ApprovalSource[];
}

function withTimeout<T>(work: () => Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timed out")), ms);
    Promise.resolve()
      .then(work)
      .then(
        (value) => { clearTimeout(timer); resolve(value); },
        (err: unknown) => { clearTimeout(timer); reject(err); },
      );
  });
}

/**
 * Every row waiting, from every adapter at once. One adapter that throws, hangs
 * or answers something that is not a list costs its own sources only — they are
 * named in `failed`, and the rest are listed as usual.
 */
export async function listApprovals(
  identity: SessionIdentity,
  adapters: readonly ApprovalAdapter[] = APPROVAL_ADAPTERS,
  timeoutMs: number = APPROVAL_LIST_TIMEOUT_MS,
): Promise<ApprovalList> {
  if (!identity?.isOwner) return { approvals: [], failed: [] };
  const failed = new Set<ApprovalSource>();
  const seen = new Set<string>();
  const approvals: ApprovalRow[] = [];
  const results = await Promise.all(adapters.map(async (adapter) => {
    try {
      const rows = await withTimeout(() => adapter.list(identity), timeoutMs);
      if (!Array.isArray(rows)) throw new Error("not a list");
      return { adapter, rows: rows as unknown[] };
    } catch {
      return { adapter, rows: null };
    }
  }));
  for (const { adapter, rows } of results) {
    const own = new Set<string>(adapter.sources);
    if (rows === null) {
      for (const source of adapter.sources) if (isApprovalSource(source)) failed.add(source);
      continue;
    }
    for (const raw of rows) {
      const row = parseApprovalRow(raw);
      if (!row || !own.has(row.source)) continue;
      const key = `${row.source}\u0000${row.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      approvals.push(row);
    }
  }
  approvals.sort((a, b) => b.createdAt - a.createdAt);
  return { approvals, failed: APPROVAL_SOURCES.filter((s) => failed.has(s)) };
}

function refused(status: number, code: string, error: string): ApprovalAnswer {
  return { ok: false, status, code, error };
}

/**
 * Answer one row through the adapter that owns its source. Never throws: an
 * adapter that does, or that answers something that is not an ApprovalAnswer,
 * comes back as a 502.
 */
export async function answerApproval(
  source: unknown,
  id: unknown,
  choice: unknown,
  identity: SessionIdentity,
  adapters: readonly ApprovalAdapter[] = APPROVAL_ADAPTERS,
  signal?: AbortSignal,
): Promise<ApprovalAnswer> {
  if (!identity?.isOwner) return refused(403, "owner_only", "Only the box owner can do this.");
  if (!isApprovalSource(source)) return refused(400, "invalid", `source must be one of ${APPROVAL_SOURCES.join(", ")}.`);
  if (!isApprovalChoice(choice)) return refused(400, "invalid", "choice must be approve or reject.");
  if (typeof id !== "string" || !APPROVAL_ID_RE.test(id)) return refused(400, "invalid", "An approval id is required.");
  const adapter = adapters.find((a) => a.sources.includes(source));
  if (!adapter) return refused(404, "not_found", "Nothing on this ClawBox answers approvals of that kind.");
  let result: unknown;
  try {
    result = await adapter.answer(source, id, choice, identity, signal);
  } catch (err) {
    return refused(502, "source_failed", err instanceof Error && err.message ? err.message : "The answer could not be passed on.");
  }
  const r = result as Record<string, unknown> | null;
  if (r && r.ok === true) return { ok: true, already: r.already === true };
  if (r && r.ok === false && typeof r.status === "number" && Number.isInteger(r.status) && r.status >= 400 && r.status <= 599) {
    return refused(
      r.status,
      typeof r.code === "string" && r.code ? r.code : "refused",
      typeof r.error === "string" && r.error ? r.error : "The answer was refused.",
    );
  }
  return refused(502, "source_failed", "The answer could not be passed on.");
}
