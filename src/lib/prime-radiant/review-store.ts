/**
 * The review queue: `review_items` in the state database.
 *
 * An item is one question only a person can settle — a disputed fact (two
 * claims the judge says cannot both be true), a nightly change that touched a
 * verified page, or a lint error a night was not let write (an `opus`
 * item is an older box's: see {@link REVIEW_KINDS}). It names the claim it is about (`claimId`, when there is one),
 * the pages involved, the candidate answers with their evidence, and why it
 * was raised. Resolving it is review.ts's business; this module only stores.
 *
 * The same question raised again (the same pair on the next night, the same
 * lint finding) is NOT a second item: `dedupe_key` names it, and an item still
 * open or put off ("later") under that key is answered instead of a new one.
 * A key past {@link MAX_DEDUPE_KEY} characters is stored as the SHA-256 of
 * the whole key ({@link storedDedupeKey}) — it was cut there once, which let
 * two questions whose keys began alike pass for one. A key a caller used
 * before (`legacyKeys`) still finds the item waiting under it. With
 * `keepDismissed`, a question a person or the assistant dismissed is not asked again while its
 * candidates read as they did then (or while the caller's own test says it is
 * the same one); `dismissedAs` finds one a person dismissed under an older key. With
 * `carry`, the item waiting is brought up to date.
 *
 * Reads never create the database (`stateDbExists` first).
 *
 * SERVER ONLY.
 */

import crypto from "crypto";
import type { DatabaseSync } from "node:sqlite";
import { claimTextKey, isClaimId } from "./claims";
import { safePagePath } from "./paths";
import { ASSISTANT_VERIFIER } from "./schema";
import { runInTransaction, stateDbExists, withStateDb } from "./state-db";

/**
 * Every kind an item may have. `opus` is only ever READ: the nightly Opus
 * tier (removed) raised such items, and one still waiting on a box must keep
 * rendering and stay resolvable and dismissable. Nothing raises one now —
 * new items take {@link RAISED_REVIEW_KINDS}.
 */
export const REVIEW_KINDS = ["contradiction", "verified-touch", "lint", "opus"] as const;
export type ReviewKind = (typeof REVIEW_KINDS)[number];

/** The kinds a new item may be raised as. */
export const RAISED_REVIEW_KINDS = ["contradiction", "verified-touch", "lint"] as const satisfies readonly ReviewKind[];
export type RaisedReviewKind = (typeof RAISED_REVIEW_KINDS)[number];

export const REVIEW_STATUSES = ["open", "resolved", "later"] as const;
export type ReviewStatus = (typeof REVIEW_STATUSES)[number];

export const MAX_CANDIDATES = 8;
export const MAX_CANDIDATE_TEXT = 1000;
export const MAX_REVIEW_PAGES = 20;
/** Room for one page's worth of facts each way (lint.ts `maxClaims`), what they came from, and why the item was raised. */
export const MAX_EVIDENCE_ITEMS = 60;
const MAX_EVIDENCE_TEXT = 500;

export interface ReviewCandidate {
  text: string;
  /** The page the candidate answer comes from (vault-relative), or null for a new answer. */
  page: string | null;
  /** The claim id the candidate is filed under on that page, when it is one. */
  claimId?: string;
  evidence: ReviewEvidence[];
}

/** A short, display-only fact about why: who raised it and on what grounds. Never page text beyond a claim or a page's summary. */
export interface ReviewEvidence {
  kind: string;
  note?: string;
  page?: string;
  source?: string;
  verdict?: string;
}

export interface ReviewResolution {
  action: "pick" | "new" | "dismiss" | "later";
  text?: string;
  candidate?: number;
  commit?: string | null;
  retired?: string[];
  by: string;
  /** `assistant` when the assistant settled it on the owner's word (`by: owner`). */
  via?: string;
  /** Why it was settled: a pass's reason, or the one the person (or the assistant) gave. */
  note?: string;
  /** What the assistant's own answer rests on, in its words (assistant-batch.ts). */
  source?: string;
  /** Claims removed from their page (deleted, or folded into a same-worded claim): the item asks about nothing now. */
  removed?: string[];
  /** Why the night settled it by itself, with the proof in the sources (auto-settle.ts); `commit` is the one that undoes it. */
  settled?: string;
}

/** The evidence line of an item whose settling a person undid: the night never settles it by itself again. */
export const SETTLE_UNDONE = "settle-undone";

/** The night's reason (`settled`) for closing an item that is no contradiction (auto-settle.ts): nothing was written, so it has no `commit` to undo. */
export const BOTH_HOLD = "both-hold";

/** What the assistant last did about an item of its own accord. */
export interface AssistantAnswer {
  /** `reopened`: it took its own dismissal back, and the item is open as it was before that. */
  answer: "settled" | "cannot" | "reopened";
  reason: string;
  /** Required for `settled`. */
  source?: string;
  at: string;
}

export interface ReviewItem {
  id: string;
  kind: ReviewKind;
  claimId: string | null;
  pages: string[];
  candidates: ReviewCandidate[];
  evidence: ReviewEvidence[];
  status: ReviewStatus;
  createdAt: string;
  resolvedAt: string | null;
  resolution: ReviewResolution | null;
  runId: string | null;
  /** When the night put it to the box's assistant; null while it never did. */
  sentAt: string | null;
  /** What came back from the assistant. */
  assistant: AssistantAnswer | null;
  /** Since when only a person can answer it: a side a person verified, or the assistant's `cannot`. */
  peopleAt: string | null;
}

export interface NewReviewItem {
  kind: RaisedReviewKind;
  claimId?: string | null;
  pages?: readonly string[];
  candidates?: readonly ReviewCandidate[];
  evidence?: readonly ReviewEvidence[];
  dedupeKey?: string | null;
  /** Keys the same question was stored under before: an item waiting under one answers too. */
  legacyKeys?: readonly string[];
  /** An item of this kind waiting under some other key that asks this too: it answers like one under the key. */
  waitingAs?: (item: ReviewItem) => boolean;
  /**
   * Bring the item waiting up to date: its evidence becomes this one's, then
   * its own lines that pass. Its candidates keep their text and place, for an
   * answer picked by its number means what its reader saw; an answer of the
   * night's it does not have joins them at the end, while there is room.
   */
  carry?: (line: ReviewEvidence) => boolean;
  /** Answer, never re-raise, a question a person or the assistant dismissed under the key while its candidates read the same — or while this says it is the same. */
  keepDismissed?: boolean | ((dismissed: ReviewItem) => boolean);
  /**
   * A person's dismissal of this question under some other, older key. It
   * answers once, while nothing was ever stored under the key; it is the
   * key's from then on, with this item's evidence beside its own.
   */
  dismissedAs?: (dismissed: ReviewItem) => boolean;
  runId?: string | null;
}

const ID_ALPHABET = "0123456789abcdef";
const ID_HEX = 12;

export function newReviewId(): string {
  return `rev-${crypto.randomBytes(ID_HEX / 2).toString("hex")}`;
}

/** A caller's review id rebuilt from the id alphabet, or null. */
export function safeReviewId(input: unknown): string | null {
  if (typeof input !== "string" || !input.startsWith("rev-") || input.length !== 4 + ID_HEX) return null;
  let hex = "";
  for (const ch of input.slice(4)) {
    const at = ID_ALPHABET.indexOf(ch);
    if (at < 0) return null;
    hex += ID_ALPHABET[at];
  }
  return `rev-${hex}`;
}

function oneLine(text: string, max: number): string {
  return text.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, max);
}

function cleanEvidence(list: readonly unknown[] | undefined): ReviewEvidence[] {
  const out: ReviewEvidence[] = [];
  for (const raw of (list ?? []).slice(0, MAX_EVIDENCE_ITEMS)) {
    if (!raw || typeof raw !== "object") continue;
    const e = raw as Record<string, unknown>;
    const kind = typeof e.kind === "string" ? oneLine(e.kind, 40) : "";
    if (kind === "") continue;
    const item: ReviewEvidence = { kind };
    for (const key of ["note", "source", "verdict"] as const) {
      if (typeof e[key] === "string" && (e[key] as string).trim() !== "") item[key] = oneLine(e[key] as string, MAX_EVIDENCE_TEXT);
    }
    const page = safePagePath(e.page);
    if (page) item.page = page;
    out.push(item);
  }
  return out;
}

/** A candidate's text as an item keeps it: one line, cut at the most. */
const candidateText = (text: string) => oneLine(text, MAX_CANDIDATE_TEXT);

/** Candidates read strictly: text required, page rebuilt or null, claim id only when it is one. */
export function cleanCandidates(list: readonly unknown[] | undefined): ReviewCandidate[] {
  const out: ReviewCandidate[] = [];
  for (const raw of (list ?? []).slice(0, MAX_CANDIDATES)) {
    if (!raw || typeof raw !== "object") continue;
    const c = raw as Record<string, unknown>;
    const text = typeof c.text === "string" ? candidateText(c.text) : "";
    if (text === "") continue;
    const candidate: ReviewCandidate = {
      text,
      page: safePagePath(c.page),
      evidence: cleanEvidence(Array.isArray(c.evidence) ? c.evidence : []),
    };
    if (isClaimId(c.claimId)) candidate.claimId = c.claimId;
    out.push(candidate);
  }
  return out;
}

function cleanPages(list: readonly unknown[] | undefined): string[] {
  const out: string[] = [];
  for (const p of list ?? []) {
    const safe = safePagePath(p);
    if (safe && !out.includes(safe)) out.push(safe);
    if (out.length >= MAX_REVIEW_PAGES) break;
  }
  return out;
}

interface Row {
  id: string;
  kind: string;
  claim_id: string | null;
  pages: string;
  candidates: string;
  evidence: string;
  status: string;
  created_at: string;
  resolved_at: string | null;
  resolution: string | null;
  run_id: string | null;
  sent_at: string | null;
  came_back: string | null;
  people_at: string | null;
}

function parseJson<T>(text: string | null, fallback: T): T {
  if (text === null) return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

function fromRow(r: Row): ReviewItem {
  return {
    id: r.id,
    kind: (REVIEW_KINDS as readonly string[]).includes(r.kind) ? (r.kind as ReviewKind) : "lint",
    claimId: r.claim_id,
    pages: parseJson<string[]>(r.pages, []),
    candidates: parseJson<ReviewCandidate[]>(r.candidates, []),
    evidence: parseJson<ReviewEvidence[]>(r.evidence, []),
    status: (REVIEW_STATUSES as readonly string[]).includes(r.status) ? (r.status as ReviewStatus) : "open",
    createdAt: r.created_at,
    resolvedAt: r.resolved_at,
    resolution: parseJson<ReviewResolution | null>(r.resolution, null),
    runId: r.run_id,
    sentAt: r.sent_at,
    assistant: parseJson<AssistantAnswer | null>(r.came_back, null),
    peopleAt: r.people_at,
  };
}

const COLUMNS = "id, kind, claim_id, pages, candidates, evidence, status, created_at, resolved_at, resolution, run_id, sent_at, came_back, people_at";

/** The longest dedupe key stored as it is. */
export const MAX_DEDUPE_KEY = 200;

/** A dedupe key as the table holds it: itself up to {@link MAX_DEDUPE_KEY} characters, else the SHA-256 of all of it. */
export function storedDedupeKey(key: string): string {
  return key.length <= MAX_DEDUPE_KEY ? key : `sha256:${crypto.createHash("sha256").update(key).digest("hex")}`;
}

function findOpenByKey(db: DatabaseSync, keys: readonly string[]): ReviewItem | null {
  const stmt = db.prepare(`SELECT ${COLUMNS} FROM review_items WHERE dedupe_key = ? AND status IN ('open', 'later') ORDER BY created_at LIMIT 1`);
  for (const key of keys) {
    const row = stmt.get(key) as Row | undefined;
    if (row) return fromRow(row);
  }
  return null;
}

function findWaiting(db: DatabaseSync, kind: ReviewKind, same: (item: ReviewItem) => boolean): ReviewItem | null {
  const rows = db.prepare(`SELECT ${COLUMNS} FROM review_items WHERE kind = ? AND status IN ('open', 'later') ORDER BY created_at, id`).all(kind) as unknown as Row[];
  return rows.map(fromRow).find(same) ?? null;
}

/** `fresh`, then the lines of `old` it does not say already; one that does not fit is counted, never dropped unsaid. */
function joinEvidence(fresh: readonly ReviewEvidence[], old: readonly ReviewEvidence[]): ReviewEvidence[] {
  const said = new Set(fresh.map((e) => JSON.stringify([e.kind, e.note, e.source, e.verdict])));
  const all = [...fresh, ...old.filter((e) => !said.has(JSON.stringify([e.kind, e.note, e.source, e.verdict])))];
  if (all.length <= MAX_EVIDENCE_ITEMS) return all;
  const left = all.length - (MAX_EVIDENCE_ITEMS - 1);
  return [...all.slice(0, MAX_EVIDENCE_ITEMS - 1), { kind: "lint", note: `${left} older lines are not listed here; the wiki's history has what each night wrote.` }];
}

const candidateTexts = (list: readonly ReviewCandidate[]) => JSON.stringify(list.map((c) => claimTextKey(c.text)).sort());

/**
 * Whether it was dismissed by a person or the assistant: not by a pass
 * (`auto`), nor because a claim was retired or removed — the claims of such a
 * question are gone, a new one is new.
 */
function wasDismissed({ resolution: r }: ReviewItem): boolean {
  return !!r && r.action === "dismiss" && r.by !== "auto" && !r.retired?.length && !r.removed?.length;
}

/** Whether the ASSISTANT dismissed it, on its own answer. */
export const assistantDismissed = (item: ReviewItem): boolean => item.status === "resolved" && wasDismissed(item) && item.resolution?.by === ASSISTANT_VERIFIER;

/** Whether a PERSON dismissed it: the assistant's own answer is no person's. */
const personDismissed = (item: ReviewItem): boolean => wasDismissed(item) && item.resolution?.by !== ASSISTANT_VERIFIER;

/** Settled by the night with proof (auto-settle.ts): while its two texts read the same it is no new question either. */
const systemSettled = ({ resolution: r }: ReviewItem): boolean => r?.by === "auto" && !!r.settled;

/** A dismissal of the same question (`same`; by default one with the same candidate texts), or the night's own settling of it. */
function findDismissed(db: DatabaseSync, keys: readonly string[], same: (dismissed: ReviewItem) => boolean): ReviewItem | null {
  const stmt = db.prepare(`SELECT ${COLUMNS} FROM review_items WHERE dedupe_key = ? AND status = 'resolved' ORDER BY resolved_at DESC`);
  for (const key of keys) {
    const found = (stmt.all(key) as unknown as Row[]).map(fromRow).find((item) => (wasDismissed(item) || systemSettled(item)) && same(item));
    if (found) return found;
  }
  return null;
}

/** {@link NewReviewItem.dismissedAs}: the newest such dismissal by a person, unless the key has an item of its own already. */
function findDismissedAs(db: DatabaseSync, key: string, kind: ReviewKind, same: (dismissed: ReviewItem) => boolean): ReviewItem | null {
  if (db.prepare("SELECT 1 FROM review_items WHERE dedupe_key = ? LIMIT 1").get(key)) return null;
  const rows = db.prepare(`SELECT ${COLUMNS} FROM review_items WHERE kind = ? AND status = 'resolved' ORDER BY resolved_at DESC, id`).all(kind) as unknown as Row[];
  return rows.map(fromRow).find((item) => personDismissed(item) && same(item)) ?? null;
}

/**
 * Add an item, or answer the one already waiting under the same dedupe key
 * (`created: false`), or — with `keepDismissed` or `dismissedAs` — the
 * dismissal that already answered it (`dismissed: true`). With `carry` the
 * item waiting is brought up to date first. Everything is cleaned here, so
 * every caller (the nightly pass, the POST route) stores the same shape.
 */
export function addReviewItem(
  vault: string,
  input: NewReviewItem,
  at: string = new Date().toISOString(),
): { item: ReviewItem; created: boolean; dismissed?: boolean } {
  return withStateDb(vault, (db) => {
    const key = input.dedupeKey ? storedDedupeKey(input.dedupeKey) : null;
    if (key) {
      // An old key was stored as it was only when it fitted; one that was cut is no key to look for.
      const keys = [key, ...(input.legacyKeys ?? []).filter((k) => k.length <= MAX_DEDUPE_KEY && k !== key)];
      const existing = findOpenByKey(db, keys) ?? (input.waitingAs ? findWaiting(db, input.kind, input.waitingAs) : null);
      if (existing && input.carry) {
        existing.evidence = joinEvidence(cleanEvidence(input.evidence), existing.evidence.filter(input.carry));
        const has = new Set(existing.candidates.map((c) => c.text));
        const more = cleanCandidates(input.candidates).filter((c) => c.evidence.some((e) => e.kind === "nightly-proposal") && !has.has(c.text));
        existing.candidates = [...existing.candidates, ...more].slice(0, Math.max(MAX_CANDIDATES, existing.candidates.length));
        // Under this key from now on: what made it match (an older night's line) may be gone from it.
        db.prepare("UPDATE review_items SET candidates = ?, evidence = ?, dedupe_key = ? WHERE id = ?").run(JSON.stringify(existing.candidates), JSON.stringify(existing.evidence), key, existing.id);
      }
      if (existing) return { item: existing, created: false };
      if (input.keepDismissed) {
        const texts = candidateTexts(cleanCandidates(input.candidates));
        const same = typeof input.keepDismissed === "function" ? input.keepDismissed : (d: ReviewItem) => candidateTexts(d.candidates) === texts;
        const dismissed = findDismissed(db, keys, same);
        if (dismissed) return { item: dismissed, created: false, dismissed: true };
      }
      const earlier = input.dismissedAs ? findDismissedAs(db, key, input.kind, input.dismissedAs) : null;
      if (earlier) {
        earlier.evidence = joinEvidence(cleanEvidence(input.evidence), earlier.evidence);
        db.prepare("UPDATE review_items SET evidence = ?, dedupe_key = ? WHERE id = ?").run(JSON.stringify(earlier.evidence), key, earlier.id);
        return { item: earlier, created: false, dismissed: true };
      }
    }
    const item: ReviewItem = {
      id: newReviewId(),
      kind: input.kind,
      claimId: isClaimId(input.claimId) ? input.claimId : null,
      pages: cleanPages(input.pages),
      candidates: cleanCandidates(input.candidates),
      evidence: cleanEvidence(input.evidence),
      status: "open",
      createdAt: at,
      resolvedAt: null,
      resolution: null,
      runId: input.runId ?? null,
      sentAt: null,
      assistant: null,
      peopleAt: null,
    };
    db.prepare(
      `INSERT INTO review_items (id, kind, claim_id, pages, candidates, evidence, status, created_at, dedupe_key, run_id)
       VALUES (?, ?, ?, ?, ?, ?, 'open', ?, ?, ?)`,
    ).run(
      item.id,
      item.kind,
      item.claimId,
      JSON.stringify(item.pages),
      JSON.stringify(item.candidates),
      JSON.stringify(item.evidence),
      at,
      key,
      item.runId,
    );
    return { item, created: true };
  });
}

export function getReviewItem(vault: string, id: string): ReviewItem | null {
  if (!stateDbExists(vault)) return null;
  return withStateDb(vault, (db) => {
    const row = db.prepare(`SELECT ${COLUMNS} FROM review_items WHERE id = ?`).get(id) as Row | undefined;
    return row ? fromRow(row) : null;
  });
}

export interface ReviewListFilter {
  /** One status, or `all`. Default `open`. */
  status?: ReviewStatus | "all";
  kind?: ReviewKind;
  claimId?: string;
  /** Only these items. */
  ids?: readonly string[];
  offset?: number;
  limit?: number;
}

export const MAX_REVIEW_LIST = 200;

export interface ReviewList {
  total: number;
  counts: Record<ReviewStatus, number>;
  items: ReviewItem[];
}

export function listReviewItems(vault: string, filter: ReviewListFilter = {}): ReviewList {
  const empty: ReviewList = { total: 0, counts: { open: 0, resolved: 0, later: 0 }, items: [] };
  if (!stateDbExists(vault)) return empty;
  return withStateDb(vault, (db) => {
    const where: string[] = [];
    const params: string[] = [];
    const status = filter.status ?? "open";
    if (status !== "all") {
      where.push("status = ?");
      params.push(status);
    }
    if (filter.kind) {
      where.push("kind = ?");
      params.push(filter.kind);
    }
    if (filter.claimId) {
      where.push("claim_id = ?");
      params.push(filter.claimId);
    }
    if (filter.ids) {
      where.push(`id IN (${filter.ids.map(() => "?").join(", ")})`);
      params.push(...filter.ids);
    }
    const clause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const total = Number((db.prepare(`SELECT COUNT(*) AS n FROM review_items ${clause}`).get(...params) as { n: number }).n);
    const limit = Math.max(1, Math.min(filter.limit ?? 50, MAX_REVIEW_LIST));
    const offset = Math.max(0, filter.offset ?? 0);
    const rows = db
      .prepare(`SELECT ${COLUMNS} FROM review_items ${clause} ORDER BY created_at DESC, id LIMIT ? OFFSET ?`)
      .all(...params, limit, offset) as unknown as Row[];
    const counts = { ...empty.counts };
    for (const r of db.prepare("SELECT status, COUNT(*) AS n FROM review_items GROUP BY status").all() as Array<{ status: string; n: number }>) {
      if ((REVIEW_STATUSES as readonly string[]).includes(r.status)) counts[r.status as ReviewStatus] = Number(r.n);
    }
    return { total, counts, items: rows.map(fromRow) };
  });
}

/** Every open item, the oldest first. */
export function openReviewItems(vault: string): ReviewItem[] {
  if (!stateDbExists(vault)) return [];
  return withStateDb(vault, (db) => (db.prepare(`SELECT ${COLUMNS} FROM review_items WHERE status = 'open' ORDER BY created_at, id`).all() as unknown as Row[]).map(fromRow));
}

/** Put to the assistant at `at`. Marked before the turn: its answers may arrive while the turn still runs. */
export function markSentToAssistant(vault: string, ids: readonly string[], at: string): void {
  withStateDb(vault, (db) => {
    const stmt = db.prepare("UPDATE review_items SET sent_at = ? WHERE id = ? AND sent_at IS NULL");
    runInTransaction(db, () => ids.forEach((id) => stmt.run(at, id)));
  });
}

/** The turn at `at` never reached the assistant: what it did not answer was not sent. Answers how many stay sent. */
export function unmarkSentToAssistant(vault: string, ids: readonly string[], at: string): number {
  return withStateDb(vault, (db) => {
    const stmt = db.prepare("UPDATE review_items SET sent_at = NULL WHERE id = ? AND sent_at = ? AND came_back IS NULL");
    return runInTransaction(db, () => ids.reduce((kept, id) => kept - Number(stmt.run(id, at).changes), ids.length));
  });
}

/** When an item last went to the assistant, null when none ever did. */
export function lastSentToAssistant(vault: string): string | null {
  if (!stateDbExists(vault)) return null;
  return withStateDb(vault, (db) => (db.prepare("SELECT MAX(sent_at) AS at FROM review_items").get() as { at: string | null }).at);
}

/** Keep what the assistant answered; its `cannot` leaves the item open, for people. */
export function noteAssistantAnswer(vault: string, id: string, answer: AssistantAnswer): void {
  withStateDb(vault, (db) => db.prepare("UPDATE review_items SET came_back = ? WHERE id = ?").run(JSON.stringify(answer), id));
  if (answer.answer === "cannot") markForPeople(vault, [id], answer.at);
}

/** These are for people from `at` on (one already marked keeps its day). */
export function markForPeople(vault: string, ids: readonly string[], at: string): void {
  if (ids.length === 0) return;
  withStateDb(vault, (db) => {
    const stmt = db.prepare("UPDATE review_items SET people_at = ? WHERE id = ? AND people_at IS NULL");
    runInTransaction(db, () => ids.forEach((id) => stmt.run(at, id)));
  });
}

/** An item the assistant had this long without settling it is for people. */
export const PEOPLE_AFTER_MS = 2 * 86_400_000;

/** The open items only people can answer now, the oldest first: marked for them, or sent {@link PEOPLE_AFTER_MS} ago. */
export function itemsForPeople(vault: string, now: Date): ReviewItem[] {
  if (!stateDbExists(vault)) return [];
  const before = new Date(now.getTime() - PEOPLE_AFTER_MS).toISOString();
  return withStateDb(vault, (db) =>
    (db.prepare(`SELECT ${COLUMNS} FROM review_items WHERE status = 'open' AND (people_at IS NOT NULL OR sent_at <= ?) ORDER BY created_at, id`).all(before) as unknown as Row[]).map(fromRow),
  );
}

/**
 * Settle an item: `resolved` (with what was done) or `later` (put off; it
 * stays in the queue). Only an item that is not already resolved moves —
 * answers whether this call was the one that moved it.
 */
export function settleReviewItem(
  vault: string,
  id: string,
  status: "resolved" | "later",
  resolution: ReviewResolution,
  at: string = new Date().toISOString(),
): boolean {
  return withStateDb(vault, (db) => {
    const r = db
      .prepare("UPDATE review_items SET status = ?, resolved_at = ?, resolution = ? WHERE id = ? AND status != 'resolved'")
      .run(status, status === "resolved" ? at : null, JSON.stringify(resolution), id);
    return Number(r.changes) > 0;
  });
}

/** Close these items as the assistant's own dismissals, with its answer on each, in one transaction. Answers which were still open and so are closed. */
export function dismissAsAssistant(vault: string, closing: ReadonlyArray<{ id: string; reason: string; source: string }>, at: string): Set<string> {
  const closed = new Set<string>();
  if (closing.length === 0) return closed;
  withStateDb(vault, (db) => {
    const stmt = db.prepare("UPDATE review_items SET status = 'resolved', resolved_at = ?, resolution = ?, came_back = ? WHERE id = ? AND status = 'open'");
    runInTransaction(db, () => {
      for (const { id, reason, source } of closing) {
        const resolution: ReviewResolution = { action: "dismiss", by: ASSISTANT_VERIFIER, note: reason, source };
        const r = stmt.run(at, JSON.stringify(resolution), JSON.stringify({ answer: "settled", at, reason, source } satisfies AssistantAnswer), id);
        if (Number(r.changes) > 0) closed.add(id);
      }
    });
  });
  return closed;
}

const SETTLED_ROWS = "FROM review_items WHERE kind = 'contradiction' AND status = 'resolved' AND resolution LIKE '%\"settled\"%'";

/** The commits of the items the night settled and nobody opened again: what {@link reopenSettled} can still open. */
export function settledCommits(vault: string): string[] {
  if (!stateDbExists(vault)) return [];
  const rows = withStateDb(vault, (db) => db.prepare(`SELECT ${COLUMNS} ${SETTLED_ROWS}`).all() as unknown as Row[]);
  return [...new Set(rows.map(fromRow).flatMap((item) => (systemSettled(item) && item.resolution?.commit ? [item.resolution.commit] : [])))];
}

/**
 * Open again the items the night settled in `commit`, which a person undid
 * (with `page`: only those with a side on it). Each keeps a
 * {@link SETTLE_UNDONE} line and carries the person's answer, so no pass
 * closes it by itself again. Answers how many opened.
 */
export function reopenSettled(vault: string, commit: string, page: string | null, by: string, at: string = new Date().toISOString()): number {
  if (!stateDbExists(vault)) return 0;
  return withStateDb(vault, (db) => {
    const rows = db.prepare(`SELECT ${COLUMNS} ${SETTLED_ROWS}`).all() as unknown as Row[];
    const update = db.prepare("UPDATE review_items SET status = 'open', resolved_at = NULL, resolution = ?, evidence = ? WHERE id = ?");
    return runInTransaction(db, () => {
      let opened = 0;
      for (const item of rows.map(fromRow)) {
        if (!item.resolution?.commit || !commit.startsWith(item.resolution.commit) || !systemSettled(item)) continue;
        if (page && !item.candidates.some((c) => c.page === page)) continue;
        const line: ReviewEvidence = { kind: SETTLE_UNDONE, note: item.resolution.settled, source: commit.slice(0, 12) };
        const resolution: ReviewResolution = { action: "later", by, note: `undone ${at.slice(0, 10)}: the system's own answer was taken back` };
        update.run(JSON.stringify(resolution), JSON.stringify([line, ...item.evidence].slice(0, MAX_EVIDENCE_ITEMS)), item.id);
        opened += 1;
      }
      return opened;
    });
  });
}

/**
 * A person opens again one item the night closed as {@link BOTH_HOLD}, or one
 * the assistant dismissed, as {@link reopenSettled} does for those with a
 * commit to undo: it is that person's from now on. So is one the assistant
 * took back a moment before that person did. Answers whether it is now.
 */
export function reopenDismissed(vault: string, id: string, resolution: Pick<ReviewResolution, "by" | "via">, at: string = new Date().toISOString()): boolean {
  return withStateDb(vault, (db) => {
    const row = db.prepare(`SELECT ${COLUMNS} FROM review_items WHERE id = ?`).get(id) as Row | undefined;
    const item = row ? fromRow(row) : null;
    const assistants = !!item && (assistantDismissed(item) || (item.status === "open" && item.assistant?.answer === "reopened"));
    if (!item || (!assistants && (!systemSettled(item) || item.resolution?.settled !== BOTH_HOLD))) return false;
    const why = [item.resolution?.note ?? item.assistant?.reason, item.resolution?.source && `source: ${item.resolution.source}`].filter(Boolean).join("; ");
    const whose = assistants ? `the assistant's own answer was taken back${why && ` (${why})`}` : "the system's own answer was taken back";
    const evidence = [{ kind: SETTLE_UNDONE }, ...item.evidence].slice(0, MAX_EVIDENCE_ITEMS);
    const r = db
      .prepare("UPDATE review_items SET status = 'open', resolved_at = NULL, resolution = ?, evidence = ?, came_back = NULL WHERE id = ?")
      .run(JSON.stringify({ action: "later", ...resolution, note: `opened again ${at.slice(0, 10)}: ${whose}` } satisfies ReviewResolution), JSON.stringify(evidence), id);
    return Number(r.changes) > 0;
  });
}

/** The assistant takes its own dismissal back: the item is open as it was, and nobody's yet. Only the reason is new, kept as its answer. */
export function takeBackDismissal(vault: string, id: string, reason: string, at: string): void {
  withStateDb(vault, (db) =>
    db
      .prepare("UPDATE review_items SET status = 'open', resolved_at = NULL, resolution = NULL, came_back = ? WHERE id = ? AND status = 'resolved'")
      .run(JSON.stringify({ answer: "reopened", reason, at } satisfies AssistantAnswer), id),
  );
}

/**
 * Close every still-waiting item about claims that no longer exist (retired
 * by a verification), so the queue never asks about a fact that is gone.
 */
export function closeItemsForRetired(vault: string, retired: readonly string[], by: string, at: string = new Date().toISOString()): number {
  if (retired.length === 0 || !stateDbExists(vault)) return 0;
  return withStateDb(vault, (db) => {
    const stmt = db.prepare(
      "UPDATE review_items SET status = 'resolved', resolved_at = ?, resolution = ? WHERE claim_id = ? AND status IN ('open', 'later')",
    );
    let n = 0;
    for (const id of retired) {
      n += Number(stmt.run(at, JSON.stringify({ action: "dismiss", by, retired: [id] } satisfies ReviewResolution), id).changes);
    }
    return n;
  });
}

/**
 * Close every still-waiting item about claims removed from their page (a
 * delete, or a fold into a same-worded claim — `note` says which, or answers
 * it for each removed claim id): the one about the claim, and a contradiction
 * one of its sides. Not a dismissal a person made, so the same question about
 * a claim that comes back is asked again.
 */
export function closeItemsForRemoved(
  vault: string,
  removed: readonly string[],
  by: string,
  note: string | ((removedId: string) => string),
  at: string = new Date().toISOString(),
): number {
  if (removed.length === 0 || !stateDbExists(vault)) return 0;
  const ids = new Set(removed);
  return withStateDb(vault, (db) => {
    const rows = db.prepare(`SELECT ${COLUMNS} FROM review_items WHERE status IN ('open', 'later')`).all() as unknown as Row[];
    const close = db.prepare("UPDATE review_items SET status = 'resolved', resolved_at = ?, resolution = ? WHERE id = ? AND status IN ('open', 'later')");
    let n = 0;
    for (const item of rows.map(fromRow)) {
      const hit = [item.claimId, ...(item.kind === "contradiction" ? item.candidates.map((c) => c.claimId) : [])].filter((id): id is string => !!id && ids.has(id));
      if (hit.length === 0) continue;
      const removedIds = [...new Set(hit)];
      const noteText = typeof note === "string" ? note : [...new Set(removedIds.map((id) => note(id)))].join("; ");
      n += Number(close.run(at, JSON.stringify({ action: "dismiss", by, note: noteText, removed: removedIds } satisfies ReviewResolution), item.id).changes);
    }
    return n;
  });
}

/**
 * Close the waiting contradictions run `runId` raised with a side that is
 * `gone` — a claim of a page the night put back, which no page says. Not a
 * dismissal a person made: the pair is asked again if the claim comes back.
 */
export function closeRunContradictions(vault: string, runId: string, gone: (side: ReviewCandidate) => boolean, note: string, at: string = new Date().toISOString()): number {
  if (!stateDbExists(vault)) return 0;
  return withStateDb(vault, (db) => {
    const rows = db.prepare(`SELECT ${COLUMNS} FROM review_items WHERE run_id = ? AND kind = 'contradiction' AND status IN ('open', 'later')`).all(runId) as unknown as Row[];
    const close = db.prepare("UPDATE review_items SET status = 'resolved', resolved_at = ?, resolution = ? WHERE id = ? AND status IN ('open', 'later')");
    let n = 0;
    for (const item of rows.map(fromRow)) {
      const removed = item.candidates.filter(gone).flatMap((c) => (c.claimId ? [c.claimId] : []));
      if (removed.length > 0) n += Number(close.run(at, JSON.stringify({ action: "dismiss", by: "auto", note, removed } satisfies ReviewResolution), item.id).changes);
    }
    return n;
  });
}

/**
 * Let the still-waiting items about `claimIds` follow those claims to the page
 * they moved to (a page merge: `moved` maps each old page to its new one).
 * The page names change, in `pages` and in the candidates; the claim ids,
 * the status and everything else stay — nothing is resolved. With `renamed`
 * the pages are the same ones under a new name, so an item that names a page
 * and no fact follows it too, and so does a question a person was asked about
 * one of them (`person_questions`). Answers how many items changed (with
 * `dryRun`, would change).
 */
export function followMovedClaims(
  vault: string,
  claimIds: readonly string[],
  moved: ReadonlyMap<string, string>,
  options: { dryRun?: boolean; renamed?: boolean } = {},
): number {
  if ((claimIds.length === 0 && !options.renamed) || moved.size === 0 || !stateDbExists(vault)) return 0;
  const ids = new Set(claimIds);
  return withStateDb(vault, (db) => {
    const rows = db.prepare(`SELECT ${COLUMNS} FROM review_items WHERE status IN ('open', 'later')`).all() as unknown as Row[];
    const update = db.prepare("UPDATE review_items SET pages = ?, candidates = ? WHERE id = ? AND status IN ('open', 'later')");
    if (options.renamed && !options.dryRun) {
      const follow = db.prepare("UPDATE person_questions SET page = ? WHERE person = ? AND day = ?");
      for (const q of db.prepare("SELECT person, day, page FROM person_questions WHERE page IS NOT NULL").all() as Array<{ person: string; day: string; page: string }>) {
        const to = moved.get(q.page);
        if (to) follow.run(to, q.person, q.day);
      }
    }
    let n = 0;
    for (const item of rows.map(fromRow)) {
      const named = [item.claimId, ...item.candidates.map((c) => c.claimId)].filter((id): id is string => !!id);
      if (named.length > 0 ? !named.some((id) => ids.has(id)) : !options.renamed) continue;
      const pages = [...new Set(item.pages.map((p) => moved.get(p) ?? p))];
      const candidates = item.candidates.map((c) => (c.page && moved.has(c.page) ? { ...c, page: moved.get(c.page) ?? c.page } : c));
      if (JSON.stringify(pages) === JSON.stringify(item.pages) && JSON.stringify(candidates) === JSON.stringify(item.candidates)) continue;
      n++;
      if (!options.dryRun) update.run(JSON.stringify(pages), JSON.stringify(candidates), item.id);
    }
    return n;
  });
}

/** How many items raised by these runs still wait (open or later). */
export function countWaitingForRuns(vault: string, runIds: readonly string[]): number {
  if (runIds.length === 0 || !stateDbExists(vault)) return 0;
  return withStateDb(vault, (db) => {
    const stmt = db.prepare("SELECT COUNT(*) AS n FROM review_items WHERE run_id = ? AND status IN ('open', 'later')");
    return runIds.reduce((n, id) => n + Number((stmt.get(id) as { n: number }).n), 0);
  });
}
