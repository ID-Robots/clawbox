/**
 * The decision inbox's store: `coding-decisions.json` in the data folder.
 *
 * One entry for every point where a Coding Agent run or team waits on a person
 * (shapes and words: coding-decision-state.ts). Other modules call
 * `openDecision` at the moment they start waiting; a person — or the assistant
 * on the owner's word — answers through `answerDecision`, which closes the
 * entry and then does what the answer asks (coding-decision-effects.ts).
 *
 * THE FILE. Read, changed and written in one synchronous step — no await
 * between the read and the write — so two answers in this process can never
 * both see an entry open. Written beside itself and renamed in (a crash leaves
 * the old file or the new, never half of one), mode 0600: an entry can carry a
 * run's question and the owner's answer. Open entries are all kept; closed
 * ones, the newest MAX_CLOSED_DECISIONS.
 *
 * NEVER IN THE WAY. `openDecision` and `supersedeDecisions` are called from
 * the run engine's settle paths and never throw: an inbox that cannot be
 * written costs the inbox entry, never the run's ending.
 */
import { AsyncLocalStorage } from "async_hooks";
import crypto from "crypto";
import fs from "fs";
import path, { untraced } from "@/lib/runtime-path";
import { DATA_DIR } from "@/lib/config-store";
import { logSafe } from "@/lib/log-safe";
import {
  MAX_DECISION_ANSWER_CHARS,
  isDecisionChoiceId,
  normalizeOpenDecision,
  parseDecisionEntry,
  type DecisionAnswerBy,
  type DecisionAnswerVia,
  type DecisionChoiceId,
  type DecisionEntry,
  type DecisionStatus,
  type OpenDecisionInput,
} from "@/lib/coding-decision-state";
import { announceDecision, announceDecisionClosed, hashDecisionTapSecret, newDecisionTapSecret } from "@/lib/coding-decision-notify";

export const DECISIONS_FILE = "coding-decisions.json";
export const MAX_CLOSED_DECISIONS = 200;
export const DEFAULT_DECISION_LIST_LIMIT = 100;

export function decisionsPath(): string {
  return path.join(DATA_DIR, DECISIONS_FILE);
}

export type DecisionErrorCode = "not_found" | "not_a_choice" | "text_required" | "invalid_text";

/** A refusal of an answer, with a stable code the route maps to a status. */
export class DecisionError extends Error {
  constructor(public readonly code: DecisionErrorCode, message: string) {
    super(message);
    this.name = "DecisionError";
  }
}

/** Who answered, and through what. */
export interface DecisionAnswerer {
  by: DecisionAnswerBy;
  via: DecisionAnswerVia;
  name?: string | null;
}

/**
 * The file's entries. A READ (`listDecisions`, `getDecision`) is lenient: a
 * file that cannot be read or does not parse lists nothing. A CHANGE
 * (`strict`, through `mutate`) reads an absent file as empty and nothing
 * else: a read that failed, or a file that does not parse, throws — written
 * over, it would erase every other run's and team's entries.
 */
function readAll(strict = false): DecisionEntry[] {
  let raw: string;
  try {
    raw = fs.readFileSync(decisionsPath(), "utf-8");
  } catch (err) {
    if (!strict || (err as NodeJS.ErrnoException)?.code === "ENOENT") return [];
    throw err;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) throw new Error("the inbox file is not a list");
    return parsed.map(parseDecisionEntry).filter((e): e is DecisionEntry => e !== null);
  } catch (err) {
    if (strict) throw err;
    console.error("[coding-decisions] the inbox file does not parse; it is read as empty:", err instanceof Error ? err.message : err);
    return [];
  }
}

/**
 * An answer whose effect is still running (no outcome yet). A day bounds it: a
 * claim a restart left without an outcome is not running any more.
 */
const inFlight = (e: DecisionEntry) => e.status === "closed" && !!e.answer && !e.outcome && Date.now() - e.answer.at < 24 * 60 * 60_000;

/**
 * Keep every open entry, every claim whose effect has no outcome yet (answered,
 * or marked superseded while it runs), and the newest closed ones. A claim
 * pruned mid-effect would be put back by a failed effect as it was claimed —
 * `answered` — and re-opened, its wait over or not (answerDecision).
 */
function prune(list: DecisionEntry[]): DecisionEntry[] {
  const closed = list
    .filter((e) => e.status === "closed" && !inFlight(e))
    .sort((a, b) => (b.closedAt ?? 0) - (a.closedAt ?? 0))
    .slice(0, MAX_CLOSED_DECISIONS);
  const keep = new Set(closed.map((e) => e.id));
  return list.filter((e) => e.status === "open" || inFlight(e) || keep.has(e.id));
}

function writeAll(list: DecisionEntry[]): void {
  const file = decisionsPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = untraced(`${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`);
  try {
    fs.writeFileSync(tmp, JSON.stringify(prune(list), null, 1), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* nothing left to tidy */ }
    throw err;
  }
}

/**
 * The one way the file changes: read, change, write, with nothing awaited in
 * between. `fn` answers whether anything changed; nothing is written if not,
 * nor when it throws.
 */
function mutate<T>(fn: (list: DecisionEntry[]) => { changed: boolean; value: T }): T {
  const list = readAll(true);
  const { changed, value } = fn(list);
  if (changed) writeAll(list);
  return value;
}

const clone = (e: DecisionEntry): DecisionEntry => JSON.parse(JSON.stringify(e)) as DecisionEntry;

/** The entry whose answer's effect is running in this async context (`answerDecision`). */
const effectOf = new AsyncLocalStorage<string>();

const ID_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";
function newDecisionId(taken: ReadonlySet<string>): string {
  for (;;) {
    // randomInt draws each symbol uniformly; a byte modulo 36 favoured the first four.
    let id = "dec-";
    for (let i = 0; i < 8; i++) id += ID_ALPHABET[crypto.randomInt(ID_ALPHABET.length)];
    if (!taken.has(id)) return id;
  }
}

/**
 * Open an entry for a waiting point, or answer the one already open for it.
 *
 * ONE OPEN ENTRY PER KEY. The same key with the same reason is the same wait
 * — the open entry is answered back and nothing is announced again. The same
 * key with a DIFFERENT reason means the wait changed (a review loop that ended
 * green after it had stalled): the old entry is superseded and a new one
 * opened. A new entry is announced once (coding-decision-notify.ts).
 * `replace`: this one says more than the open one of the same wait, so it takes
 * its place, in one write: a write that fails leaves the open one as it was.
 *
 * Null when the input is not an entry or the store could not be written.
 * Never throws.
 */
export function openDecision(input: OpenDecisionInput, replace = false): DecisionEntry | null {
  try {
    const fields = normalizeOpenDecision(input);
    if (!fields) {
      console.error(`[coding-decisions] refused an entry that is not one (key ${typeof input?.key === "string" ? input.key : "?"})`);
      return null;
    }
    // The chat buttons' secret: only its hash is stored; the buttons carry it.
    const tapSecret = newDecisionTapSecret();
    const result = mutate((list) => {
      const open = list.find((e) => e.status === "open" && e.key === fields.key);
      if (open && open.reason === fields.reason && !replace) return { changed: false, value: { entry: clone(open), created: false, replaced: null as DecisionEntry | null } };
      const now = Date.now();
      let replaced: DecisionEntry | null = null;
      if (open) {
        open.status = "closed";
        open.closedAt = now;
        open.closedReason = "superseded";
        replaced = clone(open);
      }
      const entry: DecisionEntry = { ...fields, id: newDecisionId(new Set(list.map((e) => e.id))), createdAt: now, tapHash: hashDecisionTapSecret(tapSecret) };
      list.push(entry);
      return { changed: true, value: { entry: clone(entry), created: true, replaced } };
    });
    if (result.replaced) void announceDecisionClosed(result.replaced);
    if (result.created) void announceDecision(result.entry, tapSecret);
    return result.entry;
  } catch (err) {
    console.error("[coding-decisions] could not open an entry:", err instanceof Error ? err.message : err);
    return null;
  }
}

/**
 * The entries, newest first: `open` (the default), `closed`, or `all` — the
 * open ones first. Never throws; a store that cannot be read lists nothing.
 */
export function listDecisions(opts: { status?: DecisionStatus | "all"; limit?: number } = {}): DecisionEntry[] {
  const status = opts.status ?? "open";
  const limit = typeof opts.limit === "number" && Number.isFinite(opts.limit)
    ? Math.max(1, Math.min(1_000, Math.floor(opts.limit)))
    : DEFAULT_DECISION_LIST_LIMIT;
  const list = readAll();
  const open = list.filter((e) => e.status === "open").sort((a, b) => b.createdAt - a.createdAt);
  const closed = list.filter((e) => e.status === "closed").sort((a, b) => (b.closedAt ?? 0) - (a.closedAt ?? 0));
  const picked = status === "open" ? open : status === "closed" ? closed : [...open, ...closed];
  return picked.slice(0, limit);
}

export function getDecision(id: string): DecisionEntry | null {
  if (typeof id !== "string") return null;
  return readAll().find((e) => e.id === id) ?? null;
}

/** A typed answer: plain text, bounded; empty is none. */
function answerText(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") throw new DecisionError("invalid_text", "An answer's text must be a string.");
  const text = raw.replace(/\r\n?/g, "\n").trim();
  if (!text) return null;
  if (text.length > MAX_DECISION_ANSWER_CHARS) {
    throw new DecisionError("invalid_text", `That answer is too long: at most ${MAX_DECISION_ANSWER_CHARS} characters.`);
  }
  if (/[\u0000-\u0008\u000b-\u001f\u007f]/.test(text)) throw new DecisionError("invalid_text", "An answer must be plain text.");
  return text;
}

/** The run's message count for a reply about to be claimed, or null (not a reply, no run, not readable). */
async function messageRevisionAtClaim(id: string, choiceId: unknown): Promise<number | null> {
  if (choiceId !== "reply") return null;
  const runId = getDecision(id)?.runId;
  if (!runId) return null;
  try {
    return (await import("@/lib/coding-agent")).runMessageRevision(runId);
  } catch {
    return null;
  }
}

/**
 * Answer an entry: CLAIM it, then do what the answer asks, once.
 *
 * The claim closes the entry with who answered and when, in one
 * read-modify-write — so of two answers arriving together exactly one claims
 * it, and the other gets `already: true` and runs nothing. Then the effect
 * runs (coding-decision-effects.ts) and its outcome is written on the entry.
 * An effect that FAILED re-opens the entry, outcome and all, so it can be
 * answered again — unless a newer entry for the same waiting point has opened
 * meanwhile, which then carries the wait.
 *
 * Throws DecisionError: `not_found`, `not_a_choice` (not one of this entry's
 * choices), `text_required` (a `reply` with nothing typed), `invalid_text`.
 */
export async function answerDecision(
  id: string,
  input: { choiceId: unknown; text?: unknown },
  who: DecisionAnswerer,
): Promise<{ entry: DecisionEntry; already: boolean }> {
  const text = answerText(input.text);
  // A reply's run, how many messages it had been sent as the claim is made:
  // a message to it after the claim overtakes this reply (tellRun drops it).
  const revision = await messageRevisionAtClaim(id, input.choiceId);
  const claimed = mutate((list) => {
    const entry = list.find((e) => e.id === id);
    if (!entry) throw new DecisionError("not_found", "There is no such decision in the inbox.");
    if (entry.status !== "open") return { changed: false, value: { entry: clone(entry), already: true } };
    const choice = isDecisionChoiceId(input.choiceId) ? entry.choices.find((c) => c.id === input.choiceId) : undefined;
    if (!choice) throw new DecisionError("not_a_choice", `That is not one of this decision's choices (${entry.choices.map((c) => c.id).join(", ")}).`);
    if (choice.id === "reply" && !text) throw new DecisionError("text_required", "A reply needs the words to send.");
    const now = Date.now();
    entry.status = "closed";
    entry.closedAt = now;
    entry.closedReason = "answered";
    entry.answer = {
      choiceId: choice.id as DecisionChoiceId,
      text,
      by: who.by,
      via: who.via,
      name: typeof who.name === "string" && who.name ? who.name.slice(0, 80) : null,
      at: now,
    };
    entry.outcome = null;
    return { changed: true, value: { entry: clone(entry), already: false } };
  });
  if (claimed.already) return claimed;

  let outcome: { ok: boolean; detail: string | null };
  try {
    const { runDecisionEffect } = await import("@/lib/coding-decision-effects");
    outcome = await effectOf.run(claimed.entry.id, () => runDecisionEffect(claimed.entry, { revision }));
  } catch (err) {
    outcome = { ok: false, detail: err instanceof Error ? err.message : String(err) };
  }

  let reopened = false;
  const final = (() => {
    try {
      return mutate((list) => {
        let entry = list.find((e) => e.id === id);
        if (!entry) {
          // Gone (pruned while its effect ran, or the file was cleared): the
          // claim is the record — and a failed effect puts it back to be
          // re-opened below, unless an entry for the same wait is there now.
          if (outcome.ok || list.some((e) => e.key === claimed.entry.key)) {
            return { changed: false, value: { ...claimed.entry, outcome: { ...outcome, at: Date.now() } } };
          }
          entry = clone(claimed.entry);
          list.push(entry);
        }
        entry.outcome = { ok: outcome.ok, detail: outcome.detail ? outcome.detail.slice(0, 1_000) : null, at: Date.now() };
        // Marked superseded while it ran (supersedeDecisions), but carried out: it was answered.
        if (outcome.ok && entry.closedReason === "superseded" && entry.answer) entry.closedReason = "answered";
        // Any later entry for the same wait, open or already answered, carries it now.
        // (Entries are kept in the order they were opened: later is further on.)
        const at = list.indexOf(entry);
        const newer = list.some((e, i) => i > at && e.key === entry.key);
        if (!outcome.ok && entry.status === "closed" && entry.closedReason === "answered" && !newer) {
          entry.status = "open";
          entry.closedAt = null;
          entry.closedReason = null;
          reopened = true;
        }
        return { changed: true, value: clone(entry) };
      });
    } catch (err) {
      console.error("[coding-decisions] could not record the outcome of %s:", logSafe(claimed.entry.id), err instanceof Error ? err.message : err);
      return { ...claimed.entry, outcome: { ...outcome, at: Date.now() } };
    }
  })();
  if (reopened) void announceDecision(final);
  else void announceDecisionClosed(final);
  return { entry: final, already: false };
}

/**
 * Close the open entries a waiting point no longer has — the pull request
 * merged, the run deleted, the run told something since. At least one of
 * `runId`, `teamId`, `key`; `reasons` narrows further. Answers what it
 * closed. Never throws.
 */
export function supersedeDecisions(match: { runId?: string; teamId?: string; key?: string; reasons?: readonly string[]; keepAlert?: boolean }): DecisionEntry[] {
  if (!match || (!match.runId && !match.teamId && !match.key)) return [];
  try {
    const closed = mutate((list) => {
      const now = Date.now();
      const hit: DecisionEntry[] = [];
      const running = effectOf.getStore();
      let marked = false;
      for (const e of list) {
        // A claim whose effect is still running elsewhere: still closed (not a
        // second answer's to take), but its wait is over too, so a failure is
        // not re-opened (answerDecision re-opens only an `answered` claim).
        // Its own effect ending the wait it answers (a resume) is not this.
        const inFlight = e.status === "closed" && e.closedReason === "answered" && !e.outcome && e.id !== running;
        if (e.status !== "open" && !inFlight) continue;
        if (match.runId && e.runId !== match.runId) continue;
        if (match.teamId && e.teamId !== match.teamId) continue;
        if (match.key && e.key !== match.key) continue;
        if (match.reasons && !match.reasons.includes(e.reason)) continue;
        // The alert after several rounds of the assistant's help, while it helps on (coding-decision-state.ts withHelp).
        if (match.keepAlert && e.params.help) continue;
        if (inFlight) {
          e.closedReason = "superseded";
          marked = true;
          continue;
        }
        e.status = "closed";
        e.closedAt = now;
        e.closedReason = "superseded";
        hit.push(clone(e));
      }
      return { changed: hit.length > 0 || marked, value: hit };
    });
    for (const e of closed) void announceDecisionClosed(e);
    return closed;
  } catch (err) {
    console.error("[coding-decisions] could not supersede entries:", err instanceof Error ? err.message : err);
    return [];
  }
}

/**
 * Close the open entries whose answer can no longer be carried out — `gone`
 * says so, and only when it is certain: false, or a throw, leaves the entry
 * open. Read, judged and written in the one synchronous step an answer's claim
 * is made in, so an answer is never claimed on an entry this closes, nor
 * closed under one. An entry whose run or wait has an answer being carried
 * out right now is left alone. Answers what it closed. Never throws.
 */
export function supersedeUnactionable(gone: (entry: DecisionEntry) => boolean): DecisionEntry[] {
  try {
    const closed = mutate((list) => {
      const now = Date.now();
      const claimed = list.filter(inFlight);
      const hit: DecisionEntry[] = [];
      for (const e of list) {
        if (e.status !== "open") continue;
        if (claimed.some((c) => c.key === e.key || (!!c.runId && c.runId === e.runId) || (!!c.teamId && c.teamId === e.teamId))) continue;
        let dead = false;
        try { dead = gone(clone(e)); } catch { /* unknown: it stays open */ }
        if (!dead) continue;
        e.status = "closed";
        e.closedAt = now;
        e.closedReason = "superseded";
        hit.push(clone(e));
      }
      return { changed: hit.length > 0, value: hit };
    });
    for (const e of closed) void announceDecisionClosed(e);
    return closed;
  } catch (err) {
    console.error("[coding-decisions] could not close the entries nobody can act on:", err instanceof Error ? err.message : err);
    return [];
  }
}
