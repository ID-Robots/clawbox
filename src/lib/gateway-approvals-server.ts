// ── OpenClaw operator approvals, for the Approvals view ─────────────────────
//
// SERVER ONLY. src/lib/gateway-approvals.ts is imported by the browser chat,
// so the socket lives here and only its pure readers are borrowed.
//
// THE HARNESS OWNS ALL OF IT, as it does for the chat card: nothing here keeps
// a queue, a copy or an expiry. Read off the pinned core (2026.12.6):
//
//   * `openclaw approvals pending` is three calls, made in parallel with
//     `operator.admin` — the scope its docs say complete enumeration needs:
//     `exec.approval.list`, `plugin.approval.list` and `openclaw.approval.list`.
//     Each answers a bare array of `{id, request, createdAtMs, expiresAtMs}`.
//   * `openclaw approvals resolve <id> <decision>` is `approval.get {id}`, then
//     `approval.resolve {id, kind, decision}` with the kind the record states.
//     The resolve is first-answer-wins and answers `{applied, approval}` — the
//     recorded outcome to every contender — and it DENIES a request whose kind
//     or decision does not match the record (`forceMalformedDeny`), which is why
//     the record is read and the decision checked against it first.
//
// THE SOCKET IS `gatewayWsCall`'s: the shared token, client `cli`/`cli`, no
// device identity. The core empties the granted scopes of a deviceless connect
// EXCEPT for a loopback `cli`/`cli` client on the shared secret with no browser
// Origin (`shouldPreserveLocalCliSharedAuthScopes`), which is this one — the
// same exemption the CLI itself rides — and `operator.admin` satisfies every
// method's scope.
//
// Rows are read live on every call, so an approval answered in the chat card,
// in Telegram or in the terminal is gone from the next list.
//
// No auth here: the route that calls these admits the owner's session only.

import crypto from "crypto";
import { APPROVAL_ID_RE, MAX_APPROVAL_ACTION_CHARS, MAX_APPROVAL_DETAIL_CHARS, shownWhole, type ApprovalAnswer, type ApprovalChoice, type ApprovalRow } from "@/lib/coding-decision-state";
import { readApproval, scopeFacts, type ApprovalDecision, type ApprovalKind } from "@/lib/gateway-approvals";
import { getActiveHarness } from "@/lib/harness";
import {
  GatewayRpcError,
  GatewayWsCallTimeoutError,
  GatewayWsUnavailableError,
  gatewayWsCall,
  gatewayWsCallPayload,
} from "@/lib/openclaw-gateway-ws";

/** What `openclaw approvals pending` asks, per kind. */
const LIST_METHODS: ReadonlyArray<readonly [ApprovalKind, string]> = [
  ["exec", "exec.approval.list"],
  ["plugin", "plugin.approval.list"],
  ["system-agent", "openclaw.approval.list"],
];

/**
 * The desktop polls the list. The gateway answers these from memory in
 * milliseconds; one that has not answered in this long is not going to answer
 * inside a poll either.
 */
const LIST_TIMEOUT_MS = 3_000;
const ANSWER_TIMEOUT_MS = 10_000;
const MAX_ID_CHARS = 512;

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** Context text cut with a visible mark: never what an approve covers. */
function bounded(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

function finite(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * The row id for an approval id, and back — the CLI's own display token.
 *
 * The core takes any well-formed Unicode as an approval id, and a row id is one
 * token of printable characters. An id that is not plainly safe travels as
 * `id64_<base64url of its UTF-16>`, as `openclaw approvals pending` prints it.
 * The safe set includes `_`, so a raw id that itself starts `id64_` is encoded
 * on purpose, and a token can never be mistaken for one.
 *
 * A row id is at most 200 characters (`APPROVAL_ID_RE`), and the token of a
 * long id is longer: that id travels as `idsha_<SHA-256 of its UTF-16>`, and an
 * answer finds it again among the pending entries (`pendingIdOf`). A raw id
 * starting `idsha_` is encoded like one starting `id64_`.
 */
const SAFE_ID_RE = /^[A-Za-z0-9._:][A-Za-z0-9._:-]{0,127}$/;
const ID_TOKEN_PREFIX = "id64_";
const DIGEST_PREFIX = "idsha_";
const DIGEST_ID_RE = /^idsha_[A-Za-z0-9_-]{43}$/;

function rowIdOf(id: string): string {
  if (SAFE_ID_RE.test(id) && !id.startsWith(ID_TOKEN_PREFIX) && !id.startsWith(DIGEST_PREFIX)) return id;
  const raw = Buffer.from(id, "utf16le");
  const token = `${ID_TOKEN_PREFIX}${raw.toString("base64url")}`;
  return APPROVAL_ID_RE.test(token) ? token : `${DIGEST_PREFIX}${crypto.createHash("sha256").update(raw).digest("base64url")}`;
}

function approvalIdOf(rowId: string): string | null {
  if (rowId.startsWith(DIGEST_PREFIX)) return null;
  if (!rowId.startsWith(ID_TOKEN_PREFIX)) return SAFE_ID_RE.test(rowId) ? rowId : null;
  const token = rowId.slice(ID_TOKEN_PREFIX.length);
  if (!/^[A-Za-z0-9_-]+$/.test(token)) return null;
  const id = Buffer.from(token, "base64url").toString("utf16le");
  // Only a token this module could have made: it re-encodes to itself.
  return id && Buffer.from(id, "utf16le").toString("base64url") === token ? id : null;
}

/**
 * What an approve covers besides the command or the description: the request's
 * scope (a payment's amount, a message's recipients, …) and a plugin's extra
 * detail, as the native card shows them. The pinned core keeps both on the
 * request the list hands over (`plugin.approval.request`, `exec.approval.request`)
 * and builds `approval.get`'s presentation from that same request, so the row
 * and the record read alike. Null: a scope this build cannot word.
 */
function coveredFacts(kind: ApprovalKind, from: Record<string, unknown>): string[] | null {
  const scope = asRecord(from.scope);
  const facts = scopeFacts(scope).filter(Boolean);
  if (scope && facts.length === 0) return null;
  const detail = kind === "plugin" ? text(from.detail) : "";
  return [...facts.map((fact) => `Scope: ${fact}`), ...(detail ? [`Details: ${detail}`] : [])];
}

/**
 * One pending entry as a row, or null for one with no usable id or time — the
 * entries the CLI's own reader skips.
 *
 * `action` is what the CLI's table summarises — the command for an exec
 * request, the title and description otherwise — kept exactly as it will run,
 * line breaks and all: the view shows it whole. `detail` is the command again
 * with the facts the request carries, those an approve covers first.
 */
function rowOf(kind: ApprovalKind, raw: unknown): ApprovalRow | null {
  const entry = asRecord(raw);
  if (!entry) return null;
  // Not trimmed: it is handed back to the gateway exactly as it came.
  const id = typeof entry.id === "string" ? entry.id : "";
  const createdAt = finite(entry.createdAtMs);
  if (!id || createdAt === null) return null;
  const request = asRecord(entry.request) ?? {};
  const plan = asRecord(request.systemRunPlan);
  const command = text(request.command) || text(plan?.commandText);
  const title = text(request.title);
  const description = text(request.description);
  const headline = title && description ? `${title}: ${description}` : title || description;

  // What the approve covers (an exec's command, another kind's headline) goes
  // in whole; the context around it is bounded, so a detail holding a whole
  // approvable action is never cut by the view — the view would then offer
  // Reject only for a request the answer path still lets through.
  const lines: string[] = [];
  if (kind === "exec") {
    if (command) lines.push(command);
    if (text(request.warningText)) lines.push(`Warning: ${bounded(text(request.warningText), 4_000)}`);
  } else {
    if (headline) lines.push(headline);
    if (command) lines.push(`Command: ${bounded(command, 4_000)}`);
  }
  const covered = coveredFacts(kind, request);
  lines.push(...(covered ?? []));
  const facts: Array<[string, unknown]> = [
    ["Folder", request.cwd ?? plan?.cwd],
    ["Host", request.host],
    ["Node", request.nodeId],
    ["Plugin", request.pluginId],
    ["Tool", request.toolName],
    ["Session", request.sessionKey ?? plan?.sessionKey],
  ];
  for (const [label, value] of facts) if (text(value)) lines.push(`${label}: ${bounded(text(value), 500)}`);

  const what = kind === "exec" ? command || headline : headline || (command ? `Command: ${command}` : "");
  // Longer than the view shows: it may only be rejected here (see `TOO_LONG_NOTE`).
  const whole = shownWhole(what, MAX_APPROVAL_ACTION_CHARS)
    && (!covered?.length || shownWhole(lines.join("\n"), MAX_APPROVAL_DETAIL_CHARS));
  if (!whole) lines.unshift(TOO_LONG_NOTE);
  if (!covered) lines.unshift(NOT_SHOWN_NOTE);
  return {
    source: "openclaw-exec",
    id: rowIdOf(id),
    agent: text(request.agentId) || text(plan?.agentId) || "assistant",
    action: what || `OpenClaw ${kind} approval`,
    detail: lines.length ? lines.join("\n") : null,
    createdAt,
    expiresAt: finite(entry.expiresAtMs),
    // Only an exec runs a command; the view shows the others as the request they are.
    kind,
    // Drawn unfolded: what an approve covers, the gateway's warning about the
    // command, and why there is no Approve are not left behind a click.
    ...(covered?.length === 0 && whole && !(kind === "exec" && text(request.warningText)) ? {} : { detailOpen: true as const }),
    ...(whole && covered ? {} : { approvable: false as const }),
  };
}

/**
 * Said in the row of a request too long for the view, and when one is approved
 * anyway: the view cuts it, and an approve must never cover a part the owner
 * did not see. The chat card and Terminal show it whole.
 */
const TOO_LONG_NOTE = "This request is too long to show here in full: approve it in the chat or in Terminal, or reject it here.";

/** Said in the row of a request whose scope this view cannot show, and when one is approved anyway. */
const NOT_SHOWN_NOTE = "This request has details that cannot be shown here: answer it in the chat or in Terminal, or reject it here.";

async function readPending(): Promise<ApprovalRow[]> {
  if ((await getActiveHarness()) !== "openclaw") return [];
  const lists = await Promise.all(
    LIST_METHODS.map(async ([kind, method]) => {
      const payload = await gatewayWsCallPayload(method, {}, { timeoutMs: LIST_TIMEOUT_MS });
      // A list the gateway did not answer with is a box this could not ask —
      // never reported as a box with nothing waiting.
      if (!Array.isArray(payload)) throw new Error(`${method} did not answer with a list`);
      return payload.map((entry) => rowOf(kind, entry)).filter((row): row is ApprovalRow => row !== null);
    }),
  );
  return lists.flat().sort((a, b) => b.createdAt - a.createdAt);
}

/** The pending approval id a digest row id was made from, or null when none pending has it. Throws when the gateway cannot be asked. */
async function pendingIdOf(rowId: string): Promise<string | null> {
  const lists = await Promise.all(LIST_METHODS.map(([, method]) => gatewayWsCallPayload(method, {}, { timeoutMs: LIST_TIMEOUT_MS })));
  for (const list of lists) {
    if (!Array.isArray(list)) throw new Error("an approval list did not answer with a list");
    for (const entry of list) {
      const id = asRecord(entry)?.id;
      if (typeof id === "string" && id && rowIdOf(id) === rowId) return id;
    }
  }
  return null;
}

/** Whether the pending entry's row shows exactly these facts, none of them cut. Throws when the gateway cannot be asked. */
async function rowShows(kind: ApprovalKind, id: string, native: string[]): Promise<boolean> {
  const method = LIST_METHODS.find(([k]) => k === kind)![1];
  const list = await gatewayWsCallPayload(method, {}, { timeoutMs: LIST_TIMEOUT_MS });
  if (!Array.isArray(list)) throw new Error(`${method} did not answer with a list`);
  const entry = asRecord(list.find((e) => asRecord(e)?.id === id));
  const row = rowOf(kind, entry);
  return row !== null && row.approvable !== false
    && coveredFacts(kind, asRecord(entry?.request) ?? {})?.join("\n") === native.join("\n");
}

/** The read in flight, shared by every caller that asks while it runs. */
let inFlight: Promise<ApprovalRow[]> | null = null;

/**
 * The box-wide pending set — exec, plugin and system-agent approvals, the set
 * `openclaw approvals pending` shows — newest first. Empty when OpenClaw is not
 * the active harness; throws when the gateway cannot be asked.
 */
export function listOpenclawExecApprovals(): Promise<ApprovalRow[]> {
  if (!inFlight) {
    inFlight = readPending().finally(() => {
      inFlight = null;
    });
  }
  return inFlight;
}

function refused(status: number, code: string, error: string): ApprovalAnswer {
  return { ok: false, status, code, error };
}

const ALREADY = (): ApprovalAnswer => ({ ok: true, already: true });

/** The core's words for an id it holds no visible record of. */
function isNotFound(err: unknown): boolean {
  return err instanceof GatewayRpcError && /approval not found/i.test(err.message);
}

function gatewayRefusal(err: unknown, afterResolve: boolean): ApprovalAnswer {
  const lineLost = err instanceof GatewayWsUnavailableError && err.requestSent;
  if (err instanceof GatewayWsUnavailableError && !(afterResolve && lineLost)) {
    return refused(503, "gateway_unavailable", "The OpenClaw gateway is not answering right now. Nothing was decided.");
  }
  if (afterResolve && (lineLost || err instanceof GatewayWsCallTimeoutError)) {
    // The resolve was sent; whether it landed is the gateway's to say, and the
    // next list will.
    return refused(504, "unconfirmed", "The OpenClaw gateway did not confirm the answer. Check the list again.");
  }
  if (err instanceof GatewayRpcError) return refused(502, "gateway_refused", err.message);
  return refused(502, "gateway_failed", err instanceof Error ? err.message : "The OpenClaw gateway could not be asked.");
}

/**
 * Answer one approval: approve → `allow-once` (never `allow-always`: a lasting
 * grant is the chat card's or the terminal's to give), reject → `deny`.
 *
 * Refused, with nothing sent to the resolver, when the request does not offer
 * `allow-once` — the core would otherwise record a deny for a malformed
 * decision. Resolved, expired or unknown — answered somewhere else first —
 * is `{ ok: true, already: true }`.
 */
export async function answerOpenclawExecApproval(rowId: string, choice: ApprovalChoice): Promise<ApprovalAnswer> {
  const decision: ApprovalDecision | null = choice === "approve" ? "allow-once" : choice === "reject" ? "deny" : null;
  if (!decision) return refused(400, "invalid_choice", "The answer must be approve or reject.");
  const digest = typeof rowId === "string" && DIGEST_ID_RE.test(rowId);
  let id = typeof rowId === "string" && rowId.length <= MAX_ID_CHARS ? approvalIdOf(rowId) : null;
  if (!id && !digest) return refused(400, "invalid_id", "That is not an OpenClaw approval id.");
  if ((await getActiveHarness()) !== "openclaw") {
    return refused(409, "harness_inactive", "OpenClaw is not the active agent on this ClawBox, so it holds no approvals to answer.");
  }
  if (digest) {
    try {
      id = await pendingIdOf(rowId);
    } catch (err) {
      return gatewayRefusal(err, false);
    }
  }
  // A digest no pending entry has: answered elsewhere, or gone.
  if (!id) return ALREADY();

  let record: Record<string, unknown> | null;
  try {
    const got = await gatewayWsCall("approval.get", { id }, { timeoutMs: ANSWER_TIMEOUT_MS });
    record = asRecord(got.approval);
  } catch (err) {
    if (isNotFound(err)) return ALREADY();
    return gatewayRefusal(err, false);
  }
  // `cancelled` is a terminal state the chat's reader does not name; any state
  // but pending is an answer already given.
  if (record && typeof record.status === "string" && record.status !== "pending") return ALREADY();
  const card = readApproval(record);
  if (!card) {
    return refused(409, "unreadable", "ClawBox cannot read this approval request. Answer it in the chat or in Terminal.");
  }
  if (card.expiresAtMs <= Date.now()) return ALREADY();
  // `deny` is accepted for every request; anything else only when offered.
  if (decision !== "deny" && !card.decisions.includes(decision)) {
    return refused(409, "decision_not_offered", "This request cannot be approved once from here. Answer it in the chat or in Terminal.");
  }
  // What the row showed as its action, read off the record the resolve acts on:
  // a request the view had to cut is never approved from it.
  const shown = card.kind === "exec" ? card.detail : card.headline && card.detail ? `${card.headline}: ${card.detail}` : card.headline || card.detail;
  if (decision !== "deny" && !shownWhole(shown, MAX_APPROVAL_ACTION_CHARS)) {
    return refused(409, "too_long_to_show", TOO_LONG_NOTE);
  }
  // The record's scope and extra detail, which the native card shows: approved
  // from here only when the row showed the same, whole.
  const native = coveredFacts(card.kind, asRecord(record?.presentation) ?? {});
  if (decision !== "deny" && native?.length !== 0) {
    try {
      if (!native || !(await rowShows(card.kind, id, native))) return refused(409, "details_not_shown", NOT_SHOWN_NOTE);
    } catch (err) {
      return gatewayRefusal(err, false);
    }
  }

  let result: Record<string, unknown>;
  try {
    result = await gatewayWsCall("approval.resolve", { id, kind: card.kind, decision }, { timeoutMs: ANSWER_TIMEOUT_MS });
  } catch (err) {
    if (isNotFound(err)) return ALREADY();
    return gatewayRefusal(err, true);
  }
  // First answer wins, and every contender is told the recorded outcome.
  if (result.applied === true) return { ok: true, already: false };
  const recorded = asRecord(result.approval);
  if (result.applied === false && recorded && typeof recorded.status === "string" && recorded.status !== "pending") {
    return ALREADY();
  }
  return refused(502, "no_decision_recorded", "The OpenClaw gateway did not record a decision. Check the list again.");
}
