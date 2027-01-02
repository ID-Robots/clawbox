import crypto from "crypto";
import fs from "fs";
import path from "@/lib/runtime-path";
import { MAX_APPROVAL_ACTION_CHARS, MAX_APPROVAL_DETAIL_CHARS, keptText, shownWhole, type ApprovalAnswer, type ApprovalChoice, type ApprovalRow } from "@/lib/coding-decision-state";
import { getActiveHarness } from "@/lib/harness";

/**
 * Hermes' pending tool approvals, for the Approvals view (TASK-3701).
 *
 * WHERE THEY ARE. A Hermes chat that needs a person's yes — a dangerous
 * terminal command, an `execute_code` run, a plugin's escalation — parks its
 * agent thread on ONE queue of the pinned Hermes (`approval/gateway_wait.py`
 * `_await_gateway_decision`, `approval.gate._gateway_queues`) until `/approve`,
 * `/deny` or a card button calls `resolve_gateway_approval`, or
 * `approvals.timeout` passes. The queue lives inside the Hermes process that
 * runs the turn (the messaging gateway, the dashboard), and Hermes lists and
 * answers it per session only, so nothing outside that process can read it.
 *
 * HOW IT GETS HERE. ClawBox's plugin inside every Hermes process
 * (scripts/hermes-plugins/clawbox_email_directives/exec_approvals.py) sends
 * that process's queue to POST /setup-api/hermes/exec-approvals whenever
 * Hermes raises or settles an approval, and every 2 s while one waits. The
 * reply carries the owner's answers back, and the plugin carries them out with
 * Hermes' own `resolve_gateway_approval(…, request_id=…)` — the call `/approve`
 * and `/deny` make.
 *
 * WHAT IS HELD HERE. A mirror and nothing else: each process's last report,
 * in memory (on `globalThis`, so every route bundle of this server reads the
 * same one). Hermes stays the truth: a report replaces the one before it, so an
 * approval answered in Telegram or the dashboard is gone with the next one; a
 * row past its deadline is dropped; a process that stopped reporting is
 * dropped after `HERMES_REPORT_STALE_MS`.
 *
 * WHO MAY REPORT. The plugin, and not every holder of the MCP bearer (the
 * assistant's MCP server, coding runs): the route also wants the reporter
 * secret, `data/.hermes-approvals-token` — minted here on first need, 0600,
 * never put in an environment, and read off disk only by the plugin. The
 * bearer still gets the request past src/proxy.ts; the secret is what lets it
 * write the mirror.
 */

/** The file the plugin reads the reporter secret from (exec_approvals.py `REPORTER_SECRET_FILE`). */
export const HERMES_REPORTER_SECRET_FILE = ".hermes-approvals-token";
/** The header the plugin sends it in. */
export const HERMES_REPORTER_HEADER = "x-clawbox-hermes-reporter";
const SECRET_RE = /^[a-f0-9]{64}$/;

function reporterSecretPath(): string {
  const root = process.env.CLAWBOX_ROOT || (process.env.NODE_ENV === "development" ? process.cwd() : "/home/clawbox/clawbox");
  return path.join(root, "data", HERMES_REPORTER_SECRET_FILE);
}

function readReporterSecret(file: string): string | null {
  try {
    const raw = fs.readFileSync(file, "utf-8").trim();
    return SECRET_RE.test(raw) ? raw : null;
  } catch {
    return null;
  }
}

/**
 * The reporter secret, minted when there is none yet. Read from disk on every
 * call — nothing to rotate, nothing cached. Null when it can be neither read
 * nor written: then no report is admitted, since the plugin could not hold it.
 */
export function hermesReporterSecret(): string | null {
  const file = reporterSecretPath();
  const held = readReporterSecret(file);
  if (held) return held;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, crypto.randomBytes(32).toString("hex"), { mode: 0o600 });
    // `mode` applies only to a new file: a malformed one rewritten here keeps its own.
    fs.chmodSync(file, 0o600);
  } catch {
    return null;
  }
  // What is on disk now, should two first reports have minted at once.
  return readReporterSecret(file);
}

/**
 * Whether a request carries the reporter secret. Constant-time. Mints the
 * secret first, so the plugin's first report (sent before there was one to
 * read) leaves it on disk for the retry that follows the refusal.
 */
export function verifyHermesReporter(presented: string | null): boolean {
  const expected = hermesReporterSecret();
  if (!expected || !presented) return false;
  const a = Buffer.from(presented.trim());
  const b = Buffer.from(expected);
  return a.byteLength === b.byteLength && crypto.timingSafeEqual(a, b);
}

/** The plugin reports every 2 s while anything waits; a report this old comes from a process that is gone. */
export const HERMES_REPORT_STALE_MS = 30_000;

/** How long an answer waits for the plugin to carry it out (it asks every 2 s). */
export const HERMES_ANSWER_TIMEOUT_MS = 10_000;

const MAX_ROWS = 50;
const MAX_TEXT = 4_000;
/**
 * The longest command shown — and so approvable — here: the view's room for an
 * action (`MAX_APPROVAL_ACTION_CHARS` in coding-decision-state.ts), and
 * `MAX_COMMAND` in exec_approvals.py. A longer one is cut, and may only be
 * rejected from here: Hermes' own rule for a card that cannot show the whole
 * command (`card_deny_only`, approval/gateway_wait.py).
 */
const MAX_COMMAND = 8_000;
const ORIGIN_RE = /^[a-f0-9]{16,64}$/;
const REQUEST_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
/** The attempt id minted for each answer handed out: 8 random bytes, hex. */
const ATTEMPT_RE = /^[a-f0-9]{16}$/;
const PLATFORM_RE = /^[a-z0-9_.-]{1,40}$/;

/**
 * What Hermes is told. `once` covers the one call it was asked about and
 * nothing after it. Never `session` or `always`: those widen what later calls
 * may do, and the plugin refuses them too.
 */
const HERMES_CHOICE: Record<ApprovalChoice, "once" | "deny"> = { approve: "once", reject: "deny" };

interface ReportedRow {
  id: string;
  platform: string;
  profile: string;
  command: string;
  /** False when this view cannot show the command (or its reason) whole: it may only be rejected here. */
  complete: boolean;
  description: string;
  createdAt: number;
  expiresAt: number | null;
}

interface Report {
  rows: ReportedRow[];
  at: number;
}

interface PendingAnswer {
  /** The process that holds the request; "" for one the chat shows and no report has named yet. */
  origin: string;
  choice: "once" | "deny";
  /**
   * Minted for this answer and handed out with it; the plugin echoes it, with
   * the choice, in what it says Hermes did. Only a result carrying both
   * confirms this answer: a late result of an earlier answer to the same
   * request never does.
   */
  attempt: string;
  taken: boolean;
  /**
   * Hermes' resolve said whether it found the request; null: the answer timed
   * out; "conflict": an earlier answer to the request, not this one, resolved it;
   * "incomplete": its row came, and may only be rejected.
   */
  done: Promise<Settled>;
  finish: (resolved: Settled) => void;
}

type Settled = boolean | null | "conflict" | "incomplete";

interface MirrorState {
  reports: Map<string, Report>;
  answers: Map<string, PendingAnswer>;
  /** The requests a chat turn is showing right now (`announceHermesExecApproval`), and whether each may be approved. */
  announced: Map<string, boolean>;
}

const STATE_KEY = Symbol.for("clawbox.hermes-exec-approvals");

function state(): MirrorState {
  const holder = globalThis as unknown as Record<symbol, MirrorState | undefined>;
  let current = holder[STATE_KEY];
  if (!current) {
    current = { reports: new Map(), answers: new Map(), announced: new Map() };
    holder[STATE_KEY] = current;
  }
  return current;
}

/** Tests only: forget every report and answer. */
export function resetHermesApprovalMirrorForTests(): void {
  const s = state();
  s.reports.clear();
  s.answers.clear();
  s.announced.clear();
}

function text(value: unknown, max = MAX_TEXT): string {
  return typeof value === "string" ? value.slice(0, max) : "";
}

function time(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : null;
}

function parseRow(value: unknown): ReportedRow | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  const id = typeof row.id === "string" ? row.id : "";
  const createdAt = time(row.createdAt);
  const full = typeof row.command === "string" ? row.command : "";
  const command = full.slice(0, MAX_COMMAND);
  if (!REQUEST_ID_RE.test(id) || createdAt === null || !command.trim()) return null;
  const platform = text(row.platform, 40).toLowerCase();
  const reason = typeof row.description === "string" ? row.description : "";
  const description = text(reason).trim();
  return {
    id,
    platform: PLATFORM_RE.test(platform) ? platform : "",
    profile: text(row.profile, 64).trim(),
    command,
    // Measured as the view draws it: hidden characters are spelled out there, and take more room.
    complete: row.complete !== false && full.length <= MAX_COMMAND && reason.length <= MAX_TEXT
      && shownWhole(full, MAX_APPROVAL_ACTION_CHARS)
      && shownWhole(`Reason: ${description}\n\n${full}`, MAX_APPROVAL_DETAIL_CHARS),
    description,
    createdAt,
    expiresAt: time(row.expiresAt),
  };
}

/**
 * A chat turn shows this approval (TASK-4302). The plugin's first report of it
 * comes about a second later, and until then an answer given on the card waits
 * for that report: an id this mirror does not know would otherwise read as one
 * already answered. Returns what the card shows: the words as the Approvals app
 * draws them, and whether they are whole, so that it may be approved.
 */
export function announceHermesExecApproval(
  asked: { requestId: string; command: string; reason: string; approvable?: false },
): { requestId: string; command: string; reason: string; approvable: boolean } {
  const { requestId, command, reason } = asked;
  const row = parseRow({ id: requestId, command, description: reason, createdAt: Date.now() });
  const approvable = row?.complete === true && asked.approvable !== false;
  state().announced.set(requestId, approvable);
  return {
    requestId,
    command: keptText(command, MAX_COMMAND),
    reason: keptText(reason, MAX_APPROVAL_DETAIL_CHARS),
    approvable,
  };
}

/** The chat turn no longer shows it: an answer no report has claimed yet has nothing left to answer. */
export function withdrawHermesExecApproval(id: string): void {
  const s = state();
  s.announced.delete(id);
  const pending = s.answers.get(id);
  if (pending?.origin !== "") return;
  s.answers.delete(id);
  pending.finish(false);
}

/**
 * The plugin's report for one Hermes process: replace its rows, settle the
 * answers it carried out, and hand it the owner's answers still waiting for it.
 * Null when the body is not a report. The route checks the bearer; this does no auth.
 */
export function reportHermesExecApprovals(
  body: unknown,
  now = Date.now(),
): { answers: Array<{ id: string; choice: "once" | "deny"; attempt: string }> } | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const { origin, rows, results } = body as Record<string, unknown>;
  if (typeof origin !== "string" || !ORIGIN_RE.test(origin) || !Array.isArray(rows)) return null;
  const s = state();

  // What the answers it took did — before the rows, which no longer hold them.
  for (const result of Array.isArray(results) ? results.slice(0, MAX_ROWS) : []) {
    if (!result || typeof result !== "object") continue;
    const { id, resolved, attempt, choice } = result as Record<string, unknown>;
    const pending = typeof id === "string" ? s.answers.get(id) : undefined;
    if (!pending || pending.origin !== origin) continue;
    if (attempt !== pending.attempt || choice !== pending.choice) {
      // What an earlier answer to this request did (one this server stopped
      // waiting for, resent by the plugin): never this answer's confirmation.
      // Had it resolved the request, Hermes holds that answer, not this one.
      // A result naming no well-formed answer (an older plugin's {id, resolved})
      // says nothing about which one it was: ignored, so this one times out.
      const named = typeof attempt === "string" && ATTEMPT_RE.test(attempt) && (choice === "once" || choice === "deny");
      if (resolved === true && named) {
        s.answers.delete(id as string);
        pending.finish("conflict");
      }
      continue;
    }
    s.answers.delete(id as string);
    pending.finish(resolved === true);
  }

  const parsed: ReportedRow[] = [];
  const seen = new Set<string>();
  for (const value of rows.slice(0, MAX_ROWS)) {
    const row = parseRow(value);
    if (!row || seen.has(row.id)) continue;
    seen.add(row.id);
    parsed.push(row);
  }
  if (parsed.length) s.reports.set(origin, { rows: parsed, at: now });
  else s.reports.delete(origin);

  // An answer given on a chat card before any process had reported its row: this one holds it.
  for (const row of parsed) {
    const pending = s.answers.get(row.id);
    if (pending?.origin !== "") continue;
    if (pending.choice === "once" && !row.complete) {
      s.answers.delete(row.id);
      pending.finish("incomplete");
    } else {
      pending.origin = origin;
    }
  }

  // An answer whose approval left Hermes' queue before the plugin took it was
  // answered elsewhere (Telegram, the dashboard) or ran out of time: nothing to do.
  // Not from a full report, which may be cut (the plugin sends its oldest
  // MAX_ROWS): then the plugin gets the answer and asks Hermes for that request.
  for (const [id, pending] of s.answers) {
    if (pending.origin === origin && !pending.taken && !seen.has(id) && rows.length < MAX_ROWS) {
      s.answers.delete(id);
      pending.finish(false);
    }
  }

  const answers: Array<{ id: string; choice: "once" | "deny"; attempt: string }> = [];
  for (const [id, pending] of s.answers) {
    if (pending.origin !== origin || pending.taken) continue;
    pending.taken = true;
    answers.push({ id, choice: pending.choice, attempt: pending.attempt });
  }
  return { answers };
}

/** Every reported row still pending, with the process that holds it; drops what is stale or past its deadline. */
function liveRows(now: number): Array<ReportedRow & { origin: string }> {
  const s = state();
  const out: Array<ReportedRow & { origin: string }> = [];
  for (const [origin, report] of s.reports) {
    if (now - report.at > HERMES_REPORT_STALE_MS) {
      s.reports.delete(origin);
      continue;
    }
    for (const row of report.rows) {
      if (row.expiresAt !== null && row.expiresAt <= now) continue;
      out.push({ ...row, origin });
    }
  }
  return out.sort((a, b) => a.createdAt - b.createdAt);
}

function agentLabel(row: ReportedRow): string {
  const platform = row.platform ? ` · ${row.platform.charAt(0).toUpperCase()}${row.platform.slice(1)}` : "";
  const profile = row.profile && row.profile !== "default" ? ` (${row.profile})` : "";
  return `Hermes${platform}${profile}`;
}

/** Said in the row of a command cut to fit (see `MAX_COMMAND`). */
const INCOMPLETE_NOTE = "This command, or its reason, is too long to show here in full, so it can only be rejected here.";

/**
 * `action` is the command exactly as it will run, line breaks and all — the
 * view shows it whole — with a visible cut when it is longer than that. `detail`
 * is Hermes' reason for asking, then the command again.
 */
function toApprovalRow(row: ReportedRow): ApprovalRow {
  const action = row.complete ? row.command : `${row.command.slice(0, MAX_COMMAND - 1)}…`;
  const lines = [row.description ? `Reason: ${row.description}` : "", row.complete ? "" : INCOMPLETE_NOTE, action];
  return {
    source: "hermes-exec",
    id: row.id,
    agent: agentLabel(row),
    action,
    detail: lines.filter(Boolean).join("\n\n"),
    // Drawn unfolded: why Hermes asks, and why there is no Approve, are not left behind a click.
    ...(row.description || !row.complete ? { detailOpen: true as const } : {}),
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
    // The cut is this module's, to the view's own length: say it, so no Approve is drawn.
    ...(row.complete ? {} : { approvable: false as const }),
  };
}

/** Hermes' pending tool approvals, oldest first; [] when Hermes is not the box's harness. */
export async function listHermesExecApprovals(): Promise<ApprovalRow[]> {
  if ((await getActiveHarness()) !== "hermes") return [];
  return liveRows(Date.now()).map(toApprovalRow);
}

/**
 * Answer one: approve is Hermes' `once`, reject its `deny`, carried out by the
 * plugin with Hermes' own resolve. `already: true` when it is no longer pending
 * in Hermes — answered elsewhere, out of time, or never known here. One a chat
 * shows and the plugin has not reported yet is none of those: the answer waits
 * for its row. A command too long to show here in full may only be rejected (409).
 */
export async function answerHermesExecApproval(id: string, choice: ApprovalChoice): Promise<ApprovalAnswer> {
  const hermesChoice = Object.prototype.hasOwnProperty.call(HERMES_CHOICE, choice) ? HERMES_CHOICE[choice] : null;
  if (!hermesChoice) {
    return { ok: false, status: 400, code: "invalid_choice", error: "The choice must be approve or reject." };
  }
  if ((await getActiveHarness()) !== "hermes") return { ok: true, already: true };
  const row = liveRows(Date.now()).find((r) => r.id === id);
  const s = state();
  if (!row && !s.announced.has(id)) return { ok: true, already: true };
  if (hermesChoice === "once" && (row?.complete === false || s.announced.get(id) === false)) return INCOMPLETE();

  const earlier = s.answers.get(id);
  if (earlier) {
    // Someone answered it a moment ago: theirs is the answer, this one changes
    // nothing — unless theirs never reached Hermes, which is no answer at all.
    const settled = await withTimeout(earlier.done, HERMES_ANSWER_TIMEOUT_MS);
    if (settled === "conflict") return CONFLICT();
    if (settled === "incomplete") return INCOMPLETE();
    return settled === null ? timedOut(earlier) : { ok: true, already: true };
  }

  let finish: (resolved: Settled) => void = () => {};
  const done = new Promise<Settled>((resolve) => {
    finish = resolve;
  });
  const attempt = crypto.randomBytes(8).toString("hex");
  const pending: PendingAnswer = { origin: row?.origin ?? "", choice: hermesChoice, attempt, taken: false, done, finish };
  s.answers.set(id, pending);

  const resolved = await withTimeout(done, HERMES_ANSWER_TIMEOUT_MS);
  if (resolved === null) {
    if (s.answers.get(id) === pending) s.answers.delete(id);
    // Null, not false: false is "answered elsewhere", and a waiter told that would say already:true.
    pending.finish(null);
    return timedOut(pending);
  }
  if (resolved === "conflict") return CONFLICT();
  if (resolved === "incomplete") return INCOMPLETE();
  if (resolved) {
    // Gone from Hermes' queue: off the list now, not at the plugin's next report.
    const report = s.reports.get(pending.origin);
    if (report) report.rows = report.rows.filter((r) => r.id !== id);
  }
  return { ok: true, already: !resolved };
}

/**
 * The wait ran out. Taken: the plugin has the answer and may well have carried
 * it out, so "try again" would be a guess; the next report says. Not taken: it
 * never reached Hermes, which is no answer at all.
 */
function timedOut(pending: PendingAnswer): ApprovalAnswer {
  return pending.taken ? UNCONFIRMED() : NO_ANSWER();
}

function INCOMPLETE(): ApprovalAnswer {
  return { ok: false, status: 409, code: "hermes_command_incomplete", error: INCOMPLETE_NOTE };
}

function UNCONFIRMED(): ApprovalAnswer {
  return { ok: false, status: 504, code: "unconfirmed", error: "Hermes did not confirm the answer in time. Check the list again." };
}

function NO_ANSWER(): ApprovalAnswer {
  return {
    ok: false,
    status: 504,
    code: "hermes_no_answer",
    error: "Hermes did not take the answer in time. Try again, or answer it in the chat that asked.",
  };
}

/** An earlier answer to the request reached Hermes, not this one: whichever it was, this one did not decide it. */
function CONFLICT(): ApprovalAnswer {
  return {
    ok: false,
    status: 409,
    code: "hermes_answer_conflict",
    error: "An earlier answer to this approval reached Hermes first, so this one was not carried out. Check the list again.",
  };
}

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
