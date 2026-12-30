/**
 * The Prime Radiant vault as a built-in Memory Shard source.
 *
 * Memory Shard stays the search engine: this module reuses its chunker
 * (`chunkText`), its embedding client (`embedMemoryTexts` — the same fence,
 * retries and normalised vectors), its embedder choice (`resolveMemoryEmbedder`)
 * and keeps a vector budget of its own (`vaultMaxChunks`, vectors cut to 1,024-d). What it adds is what the owner's
 * folders never had: every hit knows WHICH page or claim it came from (`path`,
 * `id`, `kind`, page `type`), and a page or claim a person verified ranks above
 * one nobody checked.
 *
 * WHY A STORE OF ITS OWN (`<prime-radiant root>/shard-index.sqlite`) rather
 * than rows in Shard's `data/memory-index/index.sqlite`: that store only exists
 * on the edition where ClawBox indexes the owner's folders (on OpenClaw they
 * are OpenClaw's), and its identity, rebuild and "nothing owed" rules are about
 * those folders. The vault is ClawBox's own on every edition, so its index is
 * too. It is derived data, beside the vault and never inside it.
 *
 * WHAT IS INDEXED IS `main`. Pages are read out of git (`ls-tree`, then the
 * blob), never the working tree, so a nightly pass working on a `dream/…`
 * branch cannot leak half-reviewed text into search, and the blob id is the
 * change key — an unchanged page is never embedded again.
 *
 * INCREMENTAL. {@link reindexPrimeRadiantPaths} re-embeds only the pages named
 * whose blob moved and drops the ones `main` no longer has.
 * `vaultOperation` calls it after every commit on `main` without waiting for
 * it; a merge from a `dream/` branch (the nightly pass) calls it with the
 * merged paths. Runs are serialised per vault and coalesce: paths queued while
 * one runs are taken together by the next. A run the embedder refused leaves a
 * `needs_full` mark, so the next run scans the whole tree instead of trusting
 * the paths it was told about.
 *
 * RATINGS FOLLOW THE WHOLE OF `main` ({@link rateStored}): a page that changed
 * can give another page's claim a second source, or take it, so a run that finds
 * `main` moved reads every page and rates every stored claim again. It also
 * takes the lift of a person's word from a claim no person verified, which an
 * index from before that rule still gives to the assistant's own answers.
 *
 * PAGE VECTORS FIRST. When the chunk budget is full, every page keeps its
 * page vectors and the claims share what is left ({@link planVaultChunks}):
 * the pages with the most claims give theirs up first, and a run makes room
 * for a new page's page vector by dropping claim vectors over the share.
 * Search and the connect pass's similar pages need the page vector; a page
 * without some of its claim vectors is still found. The budget is the owner's
 * (`searchIndexLimitMb`); lowered below what the page vectors alone take, the
 * pages with the most page chunks are capped first.
 *
 * 8-BIT VECTORS ({@link ./vector-q8}): a vector is stored as int8 codes and one
 * scale, ~1 KB at 1,024-d, and kept that way in memory for search. A store
 * written before (float32 rows) is converted in place by the next run, in
 * batches, before anything else — no re-embedding, same identity — and read
 * as it is until then: a row's format is told by its blob's length.
 *
 * ONLY WHILE MEMORY SHARD IS ON AND THE VAULT EXISTS ({@link
 * vaultIndexingAllowed}), checked by every run. Switching Memory Shard on
 * starts a whole-vault run, which catches up on whatever was committed while it
 * was off.
 *
 * TEXT IS REDACTED BEFORE IT IS EMBEDDED — the embedder may be the cloud one,
 * and an embedding request is a network call like any other (the same
 * `redactText` the writer uses). The snippet stored for a hit is the redacted
 * text too.
 *
 * SERVER ONLY: sqlite, git, and a call to this box's embedder.
 */

import crypto from "crypto";
import fs from "fs/promises";
import type { DatabaseSync } from "node:sqlite";
import path from "@/lib/runtime-path";
import { openSqlite } from "@/lib/openclaw-session-store";
import { processStore } from "@/lib/process-store";
import { createSerialLock, type SerialLock } from "@/lib/serial-lock";
import { resolveMemoryEmbedder, type ResolvedEmbedder } from "@/lib/memory-embedder";
import { getMemoryShardEnabled } from "@/lib/memory-shard";
import {
  MEMORY_EMBED_BATCH_INPUTS,
  chunkText,
  embedMemoryTexts,
  embedderIdentity,
} from "@/lib/memory-index-local";
import { stripRelatedBlock } from "./connect";
import { parsePage } from "./frontmatter";
import { currentBranch, git, VAULT_MAIN_BRANCH } from "./git";
import { isKnowledgePage, safePagePath, vaultDir } from "./paths";
import { rateClaim, ratingFacts, secondSources, SOURCE_STRENGTH, type RatingFacts } from "./rating";
import { readRecordFrontmatter } from "./records";
import { redactText } from "./redact";
import { searchIndexLimitBytes } from "./settings";
import { readInMemorySettings } from "./settings";
import { stripRecordBlock } from "./structure";
import { readVaultSnapshot, vaultInitialised, type VaultPage } from "./vault";
import { ownerVerified, type PageFrontmatter } from "./schema";
import { decodeVectorBlob, dequantizeQ8, dotQ8, encodeQ8Blob, float32FromBlob, q8BlobBytes, vectorBlobDims } from "./vector-q8";

/** Bumped when the tables or what goes into them change: the store is rebuilt. */
const VAULT_INDEX_SCHEMA = "2";

/**
 * The width a vault vector is kept at. The cloud embedder answers 3,072-d
 * Matryoshka vectors whose leading dimensions carry most of the meaning: cut
 * to {@link VAULT_INDEX_DIMS} and normalised again, a vector costs a third of
 * the memory, so the whole vault fits where only a quarter of it did. A
 * narrower embedder is kept as it is. Queries are cut the same way.
 */
export const VAULT_INDEX_DIMS = 1024;

/**
 * The vault's own vector budget when the owner has not set one (Shard's is
 * for the owner's folders; the owner's limit is the Prime Radiant setting
 * `searchIndexLimitMb`, read by every run): enough for ~160k chunks at
 * {@link VAULT_INDEX_DIMS} in 8-bit ({@link vaultChunkBytes}), a vault of tens
 * of thousands of pages. The vectors held in memory for search take about the
 * same as the budget, the same as the float32 index's ~40k chunks did.
 */
export const VAULT_INDEX_BUDGET_BYTES = 160 * 1024 * 1024;

let maxChunksOverride: number | null = null;

function indexWidth(dims: number): number {
  return Math.max(1, Math.min(VAULT_INDEX_DIMS, Number.isFinite(dims) && dims > 0 ? dims : VAULT_INDEX_DIMS));
}

/** What one chunk's vector costs, in the store and in memory: one byte a dimension plus its scale (vector-q8.ts). */
export function vaultChunkBytes(dims: number): number {
  return q8BlobBytes(indexWidth(dims));
}

/** The most chunks the vault index holds for vectors `dims` wide within `budgetBytes`. */
export function vaultMaxChunks(dims: number, budgetBytes: number = VAULT_INDEX_BUDGET_BYTES): number {
  if (maxChunksOverride !== null) return maxChunksOverride;
  const budget = Number.isFinite(budgetBytes) && budgetBytes > 0 ? budgetBytes : VAULT_INDEX_BUDGET_BYTES;
  return Math.max(1, Math.floor(budget / vaultChunkBytes(dims)));
}

/**
 * The owner's limit (`searchIndexLimitMb`, in the settings beside the vault),
 * read at every run; the default when the settings cannot be read.
 */
export function vaultIndexBudgetBytes(vault: string = vaultDir()): number {
  try {
    return searchIndexLimitBytes(path.dirname(path.resolve(vault)));
  } catch {
    return VAULT_INDEX_BUDGET_BYTES;
  }
}

/** For the tests: a chunk budget small enough to fill (null: the real one). */
export function _setVaultMaxChunksForTests(chunks: number | null): void {
  maxChunksOverride = chunks;
}

/** A vector cut to {@link VAULT_INDEX_DIMS} and normalised to unit length again (Matryoshka truncation). */
export function truncateVector(vec: Float32Array, dims = VAULT_INDEX_DIMS): Float32Array {
  if (vec.length <= dims) return vec;
  const out = vec.slice(0, dims);
  let sum = 0;
  for (let i = 0; i < out.length; i++) sum += out[i] * out[i];
  const norm = Math.sqrt(sum) || 1;
  for (let i = 0; i < out.length; i++) out[i] /= norm;
  return out;
}

export const VAULT_INDEX_FILE = "shard-index.sqlite";

/** A page bigger than this is not indexed (the vault's own read cap). */
const MAX_INDEXED_PAGE_BYTES = 1024 * 1024;

/**
 * How far a verified page or claim is lifted, added to its cosine similarity.
 *
 * Additive rather than a multiplier so the lift is the same at every
 * similarity: a verified answer beats an unverified one that is only a little
 * closer, and never one that is about something else entirely.
 *
 * The lifted score is CLAMPED to {@link MAX_SCORE}: Memory Shard merges these
 * hits with the owner's documents by score, and those are plain similarities
 * in 0..1 — a vault hit above 1 would outrank every document whatever it said.
 * The ORDER still follows the unclamped lift, so hits at the ceiling keep the
 * order the boost gave them.
 */
export const VERIFIED_BOOST = 0.1;

/**
 * How far a claim rated 1 is lifted (rating.ts), the others by their share of
 * it. Far under {@link VERIFIED_BOOST}, and only for a claim nobody verified:
 * at an equal match a verified claim always comes first. It is the rating the
 * page view shows, a second source included.
 */
export const RATING_BOOST = 0.03;

/** The lift of one claim by its rating; 0 for a page, a verified claim or one with no rating stored. */
export function ratingLift(c: { kind: VaultHitKind; verified: boolean; rating?: RatingFacts | null }, now: Date): number {
  return c.kind === "claim" && !c.verified && c.rating ? RATING_BOOST * rateClaim(c.rating, now).score : 0;
}

/**
 * How far a hub page (a `synthesis` page rolling up many leaves: a month of
 * shipments, of transfers, of daily reports) is lifted, so a query about the
 * kind of thing finds the hub before the hundred single parcels under it.
 */
export const HUB_BOOST = 0.08;

/** The page types ranked as hubs. */
export const HUB_TYPES: ReadonlySet<string> = new Set(["synthesis"]);

/** The ceiling of a hit's score, the same as a plain similarity's. */
export const MAX_SCORE = 1;

/** How much of a chunk a hit shows. */
const SNIPPET_CHARS = 400;

/** Vectors stay loaded this long after the last search (the Shard rule). */
const VECTOR_CACHE_IDLE_MS = 10 * 60 * 1000;

export type VaultHitKind = "page" | "claim";

/** One piece of a page that gets its own vector. Pure data, see {@link pageIndexUnits}. */
export interface VaultIndexUnit {
  /** The page id, or the claim's global id. */
  refId: string;
  kind: VaultHitKind;
  verified: boolean;
  /** Redacted text: what is embedded and what a hit shows. */
  text: string;
  /** What a claim's rating is worked out from (rating.ts); kept beside its vector, so it ages without a new index. */
  rating?: RatingFacts;
}

export interface VaultPageUnits {
  pageId: string;
  title: string;
  type: string;
  verified: boolean;
  /** The hub page that lists it, when the page is a record leaf (its `record.hub`): search never ranks it above that hub. */
  hub: string | null;
  units: VaultIndexUnit[];
}

/** A search hit from the vault. `path` is vault-relative, never absolute. */
export interface VaultSearchHit {
  source: "prime-radiant";
  path: string;
  /** Page id (`kind: "page"`) or global claim id (`kind: "claim"`). */
  id: string;
  kind: VaultHitKind;
  /** The page's type: entity, concept, howto, … */
  type: string;
  title: string;
  snippet: string;
  /** Ranking score: similarity plus {@link VERIFIED_BOOST} when verified, at most {@link MAX_SCORE}. */
  score: number;
  /** Cosine similarity, 0..1, before the boost. */
  similarity: number;
  verified: boolean;
}

export interface VaultIndexResult {
  /** `full` when the whole tree was looked at (first run, embedder change, recovery). */
  mode: "full" | "incremental";
  /** Pages embedded (new or changed) by this run. */
  indexed: number;
  /** Pages dropped because `main` no longer has them. */
  removed: number;
  /**
   * Pages whose vectors stayed as they were: their blob had not moved, or
   * what is embedded of them had not (a frontmatter metadata change), and
   * only their row followed the new blob.
   */
  unchanged: number;
  /** Pages not indexed because even their page vectors did not fit the chunk budget. */
  capped: number;
  /** Pages this run indexed with fewer claim vectors than claims: the budget went to every page's page vectors first. */
  partial: number;
  pages: number;
  chunks: number;
  /** Knowledge pages on `main` with no page vector in the index (capped, too big, unparseable, or no body). */
  withoutPageVector: number;
}

export interface VaultIndexStatus {
  exists: boolean;
  pages: number;
  chunks: number;
  /** `mismatched`: built with another embedder (or schema); search answers nothing until the next run rebuilds it. */
  identity: "valid" | "mismatched" | "missing";
  /** The last run did not finish, or rated the claims by older rules; the next run scans the whole tree. */
  needsFullScan: boolean;
  builtAt: number | null;
  /** Pages on `main` the last run left without a page vector; null before a run has counted them. */
  withoutPageVector: number | null;
  /** What the stored vectors take, bytes (the measure the limit is in; text and sqlite's own pages aside). */
  usedBytes: number;
  /** The owner's limit in force (`searchIndexLimitMb`), bytes. */
  limitBytes: number;
  /** The most chunks that limit holds at the index's width. */
  maxChunks: number;
  /** Pages the last run could not fit (not even their page vectors); null before a run has counted them. */
  cappedPages: number | null;
  /** Float32 rows from before the 8-bit index are still waiting for the next run to convert them. */
  migrationPending: boolean;
}

interface IndexOptions {
  vault?: string;
  signal?: AbortSignal;
}

// ─── pure halves ─────────────────────────────────────────────────────────────

function pageIdOf(rel: string, fm: PageFrontmatter): string {
  const own = typeof fm.id === "string" ? fm.id.trim() : "";
  if (own && own.length <= 256 && !/[\r\n]/.test(own)) return own;
  return rel.replace(/\.md$/, "");
}

function redacted(text: string): string {
  return redactText(text).text;
}

/**
 * What one page contributes to the index: its body in Shard-sized chunks
 * (each led by the title, so a chunk from the middle of a page still says what
 * it is about) and every claim on its own, so a hit can name the claim. Null
 * for a page whose frontmatter does not parse — lint keeps such pages out of
 * commits, and there is no type or id to report for one. `seconded`: the ids of
 * its claims that a second source says too (rating.ts `secondSources`), which
 * only the whole vault tells.
 */
export function pageIndexUnits(rel: string, text: string, seconded: ReadonlySet<string> = new Set()): VaultPageUnits | null {
  const parsed = parsePage(text);
  if (!parsed.ok) return null;
  const fm = parsed.frontmatter;
  const pageId = pageIdOf(rel, fm);
  const pageVerified = fm.verified != null;
  const title = fm.title.trim();
  const units: VaultIndexUnit[] = [];
  // The connect pass's link block and a leaf's link up to its hub are navigation, not content: never embedded.
  for (const chunk of chunkText(stripRecordBlock(stripRelatedBlock(parsed.body)))) {
    units.push({ refId: pageId, kind: "page", verified: pageVerified, text: redacted(`${title}\n\n${chunk}`) });
  }
  for (const claim of fm.claims) {
    const claimText = claim.text.trim();
    if (!claimText) continue;
    units.push({
      refId: claim.id,
      kind: "claim",
      verified: ownerVerified(claim, fm),
      text: redacted(`${title}: ${claimText}`),
      rating: ratingFacts(claim, fm, seconded.has(claim.id)),
    });
  }
  // A page with neither body nor claims is still findable by its title.
  if (units.length === 0 && title) units.push({ refId: pageId, kind: "page", verified: pageVerified, text: redacted(title) });
  const hub = readRecordFrontmatter(fm)?.hub ?? null;
  return { pageId, title, type: fm.type, verified: pageVerified, hub: hub && hub !== rel ? hub : null, units };
}

export interface RankCandidate {
  path: string;
  refId: string;
  kind: VaultHitKind;
  type: string;
  title: string;
  text: string;
  verified: boolean;
  similarity: number;
  /** What a claim's rating is worked out from; absent: no lift. */
  rating?: RatingFacts | null;
  /** The hub page of a record leaf (both its page and its claim hits): never ranked above that hub when the hub is a hit. */
  hub?: string | null;
}

/** How far under its hub a leaf is put when it would have outranked it. */
const BELOW_HUB = 1e-6;

/** One hit per page or claim: the identity both the search and the ranking dedupe on. */
function hitKey(c: Pick<RankCandidate, "kind" | "refId" | "path">): string {
  return `${c.kind}\u0000${c.refId}\u0000${c.path}`;
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

/**
 * Boost, deduplicate and order candidate chunks: one hit per page or claim
 * (its best chunk), verified ones lifted by {@link VERIFIED_BOOST}, a claim
 * nobody verified by its rating ({@link RATING_BOOST}), up to
 * {@link MAX_SCORE}, ties broken by similarity and then by id so the order is
 * stable. A record leaf (`hub` set) whose hub page is among the hits never
 * outranks it: it is put just under the hub, its score no higher than the
 * hub's (searchPrimeRadiant brings a leaf's hub in when it was not found).
 */
export function rankVaultHits(candidates: readonly RankCandidate[], limit: number, now: Date = new Date()): VaultSearchHit[] {
  // Ordered by the UNCLAMPED lift, so a verified hit at the ceiling still
  // ranks above an unverified one that reached it on similarity alone; only
  // the score handed out is clamped.
  const best = new Map<string, { hit: VaultSearchHit; rank: number; hub: string | null }>();
  for (const c of candidates) {
    const similarity = Math.max(0, Math.min(1, c.similarity));
    const rank = similarity + (c.verified ? VERIFIED_BOOST : 0) + (c.kind === "page" && HUB_TYPES.has(c.type) ? HUB_BOOST : 0) + ratingLift(c, now);
    const key = hitKey(c);
    const held = best.get(key);
    if (held && held.rank >= rank) continue;
    best.set(key, {
      rank,
      hub: c.hub && c.hub !== c.path ? c.hub : null,
      hit: {
        source: "prime-radiant",
        path: c.path,
        id: c.refId,
        kind: c.kind,
        type: c.type,
        title: c.title,
        snippet: c.text.slice(0, SNIPPET_CHARS),
        score: Math.min(MAX_SCORE, rank),
        similarity,
        verified: c.verified,
      },
    });
  }
  const hubRank = new Map<string, { rank: number; score: number }>();
  for (const v of best.values()) {
    if (v.hit.kind !== "page") continue;
    const at = hubRank.get(v.hit.path);
    if (!at || v.rank > at.rank) hubRank.set(v.hit.path, { rank: v.rank, score: v.hit.score });
  }
  for (const v of best.values()) {
    const hub = v.hub ? hubRank.get(v.hub) : undefined;
    if (!hub || v.rank < hub.rank) continue;
    v.rank = hub.rank - BELOW_HUB;
    v.hit = { ...v.hit, score: Math.min(v.hit.score, hub.score) };
  }
  return [...best.values()]
    .sort((a, b) => b.rank - a.rank || b.hit.similarity - a.hit.similarity || a.hit.id.localeCompare(b.hit.id))
    .slice(0, Math.max(0, limit))
    .map(({ hit }) => ({ ...hit, score: round3(hit.score), similarity: round3(hit.similarity) }));
}

/** One page in {@link planVaultChunks}. */
export interface ChunkBudgetPage {
  /** Page chunks it needs (holds, for a page the run leaves alone). */
  pageChunks: number;
  /** Claim chunks it would take with room for all. */
  claimChunks: number;
  /** Chunks it holds now: free again once it is re-embedded. */
  held: number;
  /** A page the run does not re-embed: its page chunks stay, whatever the budget. */
  fixed?: boolean;
}

/**
 * Share the chunk budget between pages, PAGE VECTORS FIRST: a page without
 * its page vector is missing from search and from the connect pass's
 * similar pages, while a page without some claim vectors is still found.
 *
 * `free` is the budget not in use; each page's `held` chunks count as free
 * too. Fixed pages keep their page chunks; then each other page takes its
 * page chunks if they fit, else it is capped (null) and keeps what it holds —
 * first the pages that need no more page chunks than they hold (they always
 * fit, and free the rest), then the others in order, so a page that grows is
 * never capped for room a page later in the list was about to free. The run
 * embeds in the same spirit (shrinking pages first). What is left goes to claims: all of them when they fit, else every
 * page keeps claims up to one level — so the pages with the most claims give
 * theirs up first — and the remainder goes one each to the first pages above
 * it. Answers how many claim chunks each page keeps.
 *
 * A budget lowered below what the fixed pages' page chunks alone take (the
 * owner's limit went down) caps fixed pages too, the ones with the most page
 * chunks first (a later path first among equals), until the rest fit: the
 * fewest pages leave search for the room the budget lost.
 */
export function planVaultChunks(pages: readonly ChunkBudgetPage[], free: number): Array<number | null> {
  const out: Array<number | null> = pages.map(() => 0);
  let room = free;
  pages.forEach((p) => {
    if (p.fixed) room += p.held - p.pageChunks;
  });
  // What the pages being re-embedded hold is free once they are; only the fixed pages' page chunks are certain.
  const releasable = pages.reduce((s, p) => s + (p.fixed ? 0 : p.held), 0);
  if (room + releasable < 0) {
    const largest = pages
      .flatMap((p, i) => (p.fixed && p.pageChunks > 0 ? [i] : []))
      .sort((a, b) => pages[b].pageChunks - pages[a].pageChunks || b - a);
    for (const i of largest) {
      if (room + releasable >= 0) break;
      room += pages[i].pageChunks;
      out[i] = null;
    }
  }
  const others = pages.flatMap((p, i) => (p.fixed ? [] : [i]));
  for (const i of [...others.filter((i) => pages[i].pageChunks <= pages[i].held), ...others.filter((i) => pages[i].pageChunks > pages[i].held)]) {
    const p = pages[i];
    room += p.held;
    if (p.pageChunks <= room) room -= p.pageChunks;
    else {
      room -= p.held;
      out[i] = null;
    }
  }
  room = Math.max(0, room);
  const wants = pages.map((p, i) => (out[i] === null ? 0 : Math.max(0, p.claimChunks)));
  const kept = (level: number) => wants.reduce((s, c) => s + Math.min(c, level), 0);
  let level = wants.reduce((m, c) => Math.max(m, c), 0);
  if (kept(level) > room) {
    let lo = 0;
    let hi = level;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (kept(mid) <= room) lo = mid;
      else hi = mid - 1;
    }
    level = lo;
  }
  let spare = room - kept(level);
  wants.forEach((c, i) => {
    if (out[i] === null) return;
    out[i] = Math.min(c, level);
    if (c > level && spare > 0) {
      out[i] = level + 1;
      spare -= 1;
    }
  });
  return out;
}

/**
 * The units of a page that fit when it keeps `claims` claim chunks: every
 * page chunk, then its claims verified first, then in page order — returned
 * in the page's own order.
 */
function unitsWithin(units: readonly VaultIndexUnit[], claims: number): VaultIndexUnit[] {
  const claimAt = units.flatMap((u, i) => (u.kind === "claim" ? [i] : []));
  if (claimAt.length <= claims) return [...units];
  const keep = new Set([...claimAt].sort((a, b) => Number(units[b].verified) - Number(units[a].verified) || a - b).slice(0, claims));
  return units.filter((u, i) => u.kind !== "claim" || keep.has(i));
}

// ─── the store ───────────────────────────────────────────────────────────────

export function vaultIndexPathFor(vault: string): string {
  return path.join(path.dirname(path.resolve(vault)), VAULT_INDEX_FILE);
}

// `pages.chunks` is how many units the page has; it holds fewer chunks when
// the budget took some of its claims ({@link planVaultChunks}).
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS pages (
    path TEXT PRIMARY KEY,
    blob TEXT NOT NULL,
    page_id TEXT NOT NULL,
    title TEXT NOT NULL,
    type TEXT NOT NULL,
    verified INTEGER NOT NULL,
    chunks INTEGER NOT NULL,
    indexed_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS chunks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    path TEXT NOT NULL,
    ref_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    verified INTEGER NOT NULL,
    text TEXT NOT NULL,
    vec BLOB NOT NULL
  );
  CREATE INDEX IF NOT EXISTS chunks_by_path ON chunks(path);
`;

function hasColumn(db: DatabaseSync, table: "pages" | "chunks", column: string): boolean {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: unknown }>).some((c) => c.name === column);
}
/** Whether the store's `pages` rows say which hub a leaf is under (a store older than record hubs does not). */
const hasHubColumn = (db: DatabaseSync) => hasColumn(db, "pages", "hub");
/** Whether its claims carry what their rating is worked out from (a store older than ratings does not). */
const hasRatingColumn = (db: DatabaseSync) => hasColumn(db, "chunks", "rating");

const ratingCell = (rating: RatingFacts | undefined): string | null => (rating ? JSON.stringify(rating) : null);

function readRatingCell(cell: unknown): RatingFacts | null {
  if (typeof cell !== "string" || cell === "") return null;
  try {
    const r = JSON.parse(cell) as RatingFacts;
    return r && typeof r === "object" && Object.hasOwn(SOURCE_STRENGTH, r.source) ? r : null;
  } catch {
    return null;
  }
}

/** The rules a store's claims were rated and marked verified by, before the `main` it was for: another one has every store gone over once more. */
const RATED_BY = "3:";

/**
 * The stored claims' ratings follow `main` whenever it moved, on every page: one
 * page that comes, changes or goes can give another page's claim its second
 * source, or take it. `tree` names that `main`; a store from before ratings has
 * none and gets them all. A claim stored as verified that no person verified
 * (`pageIndexUnits`' rule) stops being so. No vector moves. The event loop is
 * let through every few pages (a large vault takes seconds). Answers whether a
 * row moved.
 */
async function rateStored(db: DatabaseSync, main: MainPages, tree: string, signal?: AbortSignal): Promise<boolean> {
  const facts = new Map<string, { cell: string | null; verified: boolean; text: string }>();
  for (const [i, { path: rel, parsed }] of main.pages.entries()) {
    if (i % 20 === 19) await new Promise<void>((resolve) => setImmediate(resolve));
    if (signal?.aborted) throw signal.reason ?? new Error("aborted");
    if (!parsed.ok) continue;
    const seconded = main.seconded(rel);
    const fm = parsed.frontmatter;
    for (const c of fm.claims) facts.set(`${rel}\n${c.id}`, { cell: ratingCell(ratingFacts(c, fm, seconded.has(c.id))), verified: ownerVerified(c, fm), text: `${fm.title.trim()}: ${c.text.trim()}` });
  }
  const moved: Array<[id: number, cell: string | null, verified: 0 | 1]> = [];
  for (const raw of db.prepare("SELECT id, path, ref_id, rating, verified, text FROM chunks WHERE kind = 'claim'").iterate()) {
    const row = raw as { id?: unknown; path?: unknown; ref_id?: unknown; rating?: unknown; verified?: unknown; text?: unknown };
    const fact = facts.get(`${row.path}\n${row.ref_id}`);
    if (!fact?.cell) continue;
    // Only ever taken away here: a claim a person has just verified is embedded again with its page.
    const lifted = Number(row.verified) === 1 && fact.verified;
    // Another text's rating is not this row's: it comes with that text, once its page is embedded.
    const cell = fact.cell !== row.rating && redacted(fact.text) !== row.text ? ((row.rating as string | null) ?? null) : fact.cell;
    if (cell !== row.rating || Number(row.verified) !== (lifted ? 1 : 0)) moved.push([Number(row.id), cell, lifted ? 1 : 0]);
  }
  const rate = db.prepare("UPDATE chunks SET rating = ?, verified = ? WHERE id = ?");
  db.exec("BEGIN");
  try {
    for (const [id, cell, verified] of moved) rate.run(cell, verified, id);
    if (moved.length > 0) nextGeneration(db);
    metaSet(db, "ratings", tree);
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
  return moved.length > 0;
}

async function openForWrite(file: string): Promise<DatabaseSync> {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const db = openSqlite(file, false);
  try {
    try {
      db.exec("PRAGMA journal_mode = WAL");
      db.exec("PRAGMA synchronous = NORMAL");
    } catch {
      /* a speed-up, not a rule */
    }
    db.exec(SCHEMA);
    // A store from before record hubs: the column is added in place (no rebuild; a row fills it when its page moves).
    if (!hasHubColumn(db)) db.exec("ALTER TABLE pages ADD COLUMN hub TEXT");
    // And one from before ratings; rateStored gives its rows theirs.
    if (!hasRatingColumn(db)) db.exec("ALTER TABLE chunks ADD COLUMN rating TEXT");
  } catch (err) {
    try { db.close(); } catch { /* nothing more to do */ }
    throw err;
  }
  return db;
}

/** Open an existing store, or null. Never creates one (a search must not leave a file behind). */
async function openForRead(file: string): Promise<DatabaseSync | null> {
  try {
    if (!(await fs.stat(file)).isFile()) return null;
  } catch {
    return null;
  }
  try {
    return openSqlite(file, false);
  } catch (err) {
    console.warn(`[prime-radiant] could not open the vault index: ${errorText(err)}`);
    return null;
  }
}

function metaGet(db: DatabaseSync, key: string): string | null {
  try {
    const row = db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as { value?: unknown } | undefined;
    return typeof row?.value === "string" ? row.value : null;
  } catch {
    return null;
  }
}

function metaSet(db: DatabaseSync, key: string, value: string): void {
  db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
}

/** What the store holds moved: readers with the old rows load again. Every row is 8-bit by then: {@link migrateVaultVectors} ran first, and a run writes no other kind. */
function nextGeneration(db: DatabaseSync): void {
  const generation = String(Number(metaGet(db, "generation") ?? 0) + 1);
  metaSet(db, "generation", generation);
  metaSet(db, "vec_q8", generation);
}

function countOf(db: DatabaseSync, sql: string): number {
  try {
    const n = Number((db.prepare(sql).get() as { n?: unknown } | undefined)?.n ?? 0);
    return Number.isFinite(n) && n >= 0 ? n : 0;
  } catch {
    return 0;
  }
}

/** What this store must have been built for: the embedder, the vault, the schema. */
function storeIdentity(embedder: ResolvedEmbedder, vault: string): string {
  return crypto
    .createHash("sha256")
    .update(`${embedderIdentity(embedder)}|${path.resolve(vault)}|v${VAULT_INDEX_SCHEMA}|d${VAULT_INDEX_DIMS}`)
    .digest("hex")
    .slice(0, 16);
}

/** A vector as the store keeps it: 8-bit codes and a scale (vector-q8.ts). */
function toBlob(vec: Float32Array): Uint8Array {
  return encodeQ8Blob(vec);
}

// ─── float32 rows → 8-bit ────────────────────────────────────────────────────

/** Rows converted per transaction: bounded memory (~4 MB of float32 at 1,024-d), and a crash loses one batch at most. */
export const VECTOR_MIGRATION_BATCH = 1024;

/**
 * `vec_q8` holds the generation at which every row was known to be 8-bit.
 * Each run that writes moves the generation and this mark with it (it only
 * writes 8-bit rows), so the mark stops matching only when something else
 * wrote float32 rows — a build from before the 8-bit index — and the next run
 * looks again. Checking is a meta read, not a table scan.
 */
function vectorsAllQ8(db: DatabaseSync): boolean {
  return metaGet(db, "vec_q8") === (metaGet(db, "generation") ?? "0");
}

/**
 * Convert the store's float32 rows to 8-bit in place, {@link
 * VECTOR_MIGRATION_BATCH} at a time, each batch its own transaction. A row's
 * format is its blob's length (a float32 blob is a multiple of 4 bytes, an
 * 8-bit one never is), so the work is idempotent and a run cut short — a
 * crash, an abort — is picked up where it stopped. Nothing is re-embedded, the
 * store's identity is left as it is, and no row is dropped. The event loop is
 * let through between batches (a large store is tens of batches). Answers how
 * many rows it converted.
 */
export async function migrateVaultVectors(db: DatabaseSync, signal?: AbortSignal, batch: number = VECTOR_MIGRATION_BATCH): Promise<number> {
  if (vectorsAllQ8(db)) return 0;
  const pick = db.prepare("SELECT id, vec FROM chunks WHERE id > ? AND length(vec) % 4 = 0 ORDER BY id LIMIT ?");
  const put = db.prepare("UPDATE chunks SET vec = ? WHERE id = ? AND length(vec) % 4 = 0");
  let after = 0;
  let converted = 0;
  for (;;) {
    if (signal?.aborted) throw signal.reason ?? new Error("aborted");
    const rows = pick.all(after, Math.max(1, batch)) as { id?: unknown; vec?: unknown }[];
    if (rows.length === 0) break;
    db.exec("BEGIN");
    try {
      for (const row of rows) {
        const id = Number(row.id);
        if (row.vec instanceof Uint8Array && row.vec.byteLength > 0) put.run(toBlob(float32FromBlob(row.vec)), id);
        after = Math.max(after, id);
      }
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
    converted += rows.length;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  db.exec("BEGIN");
  try {
    // The vectors moved (if only by rounding): readers holding the old ones reload.
    const generation = converted > 0 ? String(Number(metaGet(db, "generation") ?? 0) + 1) : (metaGet(db, "generation") ?? "0");
    if (converted > 0) metaSet(db, "generation", generation);
    metaSet(db, "vec_q8", generation);
    const dim = db.prepare("SELECT vec FROM chunks LIMIT 1").get() as { vec?: Uint8Array } | undefined;
    if (dim?.vec) metaSet(db, "dim", String(vectorBlobDims(dim.vec)));
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
  return converted;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// ─── reading `main` ──────────────────────────────────────────────────────────

const BLOB_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

interface TreeEntry {
  blob: string;
  size: number;
}

/**
 * Every knowledge page on `main` with its blob id, or null when there is no
 * `main` to read (no vault, an empty repository). `ls-tree -l` gives the size
 * too, so an oversized page is skipped without being read.
 */
async function mainTree(vault: string): Promise<Map<string, TreeEntry> | null> {
  const r = await git(vault, ["ls-tree", "-r", "-l", "-z", `refs/heads/${VAULT_MAIN_BRANCH}`], { allowFail: true });
  if (r.code !== 0) return null;
  const tree = new Map<string, TreeEntry>();
  for (const record of r.stdout.split("\0")) {
    const tab = record.indexOf("\t");
    if (tab < 0) continue;
    const [mode, type, object, size] = record.slice(0, tab).trim().split(/\s+/);
    const rel = safePagePath(record.slice(tab + 1));
    if (type !== "blob" || (mode !== "100644" && mode !== "100755") || !rel || rel !== record.slice(tab + 1) || !isKnowledgePage(rel)) continue;
    // The id is taken out of the match rather than passed through.
    const blob = BLOB_RE.exec(object ?? "")?.[0];
    if (!blob) continue;
    tree.set(rel, { blob, size: Number(size) || 0 });
  }
  return tree;
}

async function readBlob(vault: string, blob: string): Promise<string | null> {
  const id = BLOB_RE.exec(blob)?.[0];
  if (!id) return null;
  const r = await git(vault, ["cat-file", "blob", id], { allowFail: true });
  return r.code === 0 ? r.stdout : null;
}

/** Every page of `main`, read whole. */
interface MainPages {
  pages: VaultPage[];
  /** The claims of a page that a second source says too. */
  seconded: (rel: string) => ReadonlySet<string>;
}

/** The pages `tree` lists: the vault's files where they are what it names, else out of git, for a file may be ahead of `main`. */
async function readMain(vault: string, tree: ReadonlyMap<string, TreeEntry>): Promise<MainPages> {
  const files = new Map((await readVaultSnapshot(vault)).pages.map((p) => [p.path, p]));
  const pages: VaultPage[] = [];
  for (const [rel, { blob, size }] of tree) {
    const file = files.get(rel);
    if (file && blobOf(file.text, blob.length) === blob) pages.push(file);
    else if (size <= MAX_INDEXED_PAGE_BYTES) {
      const text = await readBlob(vault, blob);
      if (text !== null) pages.push({ path: rel, text, bytes: size, mtimeMs: 0, parsed: parsePage(text) });
    }
  }
  return { pages, seconded: secondSources({ pages }) };
}

/** The id git gives a file's text, `digits` long (SHA-1 or SHA-256). */
function blobOf(text: string, digits: number): string {
  const bytes = Buffer.from(text, "utf8");
  return crypto.createHash(digits === 40 ? "sha1" : "sha256").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
}

/** Is `vault` a repository of its own (not a folder inside someone else's)? Read-only. */
async function isVaultRepo(vault: string): Promise<boolean> {
  try {
    if (!(await fs.stat(vault)).isDirectory()) return false;
  } catch {
    return false;
  }
  const top = await git(vault, ["rev-parse", "--show-toplevel"], { allowFail: true });
  return top.code === 0 && path.resolve(top.stdout.trim()) === path.resolve(vault);
}

// ─── one run ─────────────────────────────────────────────────────────────────

/** Whether a page's stored chunks are exactly `units`, in order: the same ids, kinds, verification and text. */
function sameUnits(rows: unknown[], units: readonly VaultIndexUnit[]): boolean {
  if (rows.length !== units.length) return false;
  return rows.every((row, i) => {
    const r = row as { ref_id?: unknown; kind?: unknown; verified?: unknown; text?: unknown };
    const u = units[i];
    return r.ref_id === u.refId && r.kind === u.kind && Number(r.verified) === (u.verified ? 1 : 0) && r.text === u.text;
  });
}

const PROBE_TEXT = "prime radiant vault index readiness check";

/**
 * Bring the index in step with `main` — for `paths`, or the whole tree when
 * `paths` is null (or the store asks for it). Not serialised: callers go
 * through {@link reindexPrimeRadiantPaths} / {@link reindexPrimeRadiantVault}.
 */
async function syncOnce(vault: string, paths: ReadonlySet<string> | null, signal?: AbortSignal): Promise<VaultIndexResult | null> {
  // Never git -C into a folder that is not the vault's own repository: under
  // the box's data dir that would read whatever repository encloses it.
  if (!(await isVaultRepo(vault))) return null;
  const tree = await mainTree(vault);
  if (!tree) return null;

  const embedder = await resolveMemoryEmbedder();
  const identity = storeIdentity(embedder, vault);
  const ceiling = vaultMaxChunks(embedder.dimensions, vaultIndexBudgetBytes(vault));
  const db = await openForWrite(vaultIndexPathFor(vault));
  try {
    const disowned = metaGet(db, "identity") !== identity;
    const full = paths === null || disowned || metaGet(db, "needs_full") === "1";
    // Marked before any work and cleared only by a run that finished, so a run
    // the embedder (or a crash) cut short is followed by a whole-tree scan.
    metaSet(db, "needs_full", "1");

    if (disowned && countOf(db, "SELECT COUNT(*) AS n FROM chunks") > 0) {
      // The vectors on disk answer to another model (or another vault). The
      // embedder answers ONE request before they are thrown away, so a run
      // that cannot embed leaves the old index in place.
      await embedMemoryTexts([PROBE_TEXT], "document", signal, embedder);
      db.exec("DELETE FROM chunks; DELETE FROM pages;");
      db.prepare("DELETE FROM meta WHERE key = 'identity'").run();
    }

    // A store from before the 8-bit index: its float32 rows are converted
    // first, so the budget below counts what the rows really take.
    if ((await migrateVaultVectors(db, signal)) > 0) dropVectorCache(vaultIndexPathFor(vault));

    // Before anything is embedded, so a run the embedder refuses leaves no claim a second source it lost.
    let main: Promise<MainPages> | undefined;
    const onMain = () => (main ??= readMain(vault, tree));
    const treeId = RATED_BY + crypto.createHash("sha256").update([...tree].map(([rel, { blob }]) => `${blob} ${rel}\n`).join("")).digest("hex");
    const rated = metaGet(db, "ratings") !== treeId && (await rateStored(db, await onMain(), treeId, signal));
    if (rated) dropVectorCache(vaultIndexPathFor(vault));
    const unitsOf = async (rel: string, text: string | null) => (text === null ? null : pageIndexUnits(rel, text, (await onMain()).seconded(rel)));

    const stored = new Map<string, string>();
    for (const row of db.prepare("SELECT path, blob FROM pages").all() as { path?: unknown; blob?: unknown }[]) {
      if (typeof row.path === "string" && typeof row.blob === "string") stored.set(row.path, row.blob);
    }
    const targets = new Set<string>();
    if (full) {
      for (const rel of tree.keys()) targets.add(rel);
      for (const rel of stored.keys()) targets.add(rel);
    } else {
      for (const rel of paths!) targets.add(rel);
    }

    const sql = {
      dropChunks: db.prepare("DELETE FROM chunks WHERE path = ?"),
      dropPage: db.prepare("DELETE FROM pages WHERE path = ?"),
      chunksFor: db.prepare("SELECT COUNT(*) AS n FROM chunks WHERE path = ?"),
      chunksOf: db.prepare("SELECT ref_id, kind, verified, text FROM chunks WHERE path = ? ORDER BY id"),
      insertChunk: db.prepare("INSERT INTO chunks (path, ref_id, kind, verified, text, vec, rating) VALUES (?, ?, ?, ?, ?, ?, ?)"),
      upsertPage: db.prepare(
        `INSERT INTO pages (path, blob, page_id, title, type, verified, chunks, indexed_at, hub)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(path) DO UPDATE SET blob = excluded.blob, page_id = excluded.page_id, title = excluded.title,
           type = excluded.type, verified = excluded.verified, chunks = excluded.chunks, indexed_at = excluded.indexed_at,
           hub = excluded.hub`,
      ),
    };
    const tx = (fn: () => void) => {
      db.exec("BEGIN");
      try {
        fn();
        db.exec("COMMIT");
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
    };

    let chunkCount = countOf(db, "SELECT COUNT(*) AS n FROM chunks");
    let indexed = 0;
    let removed = 0;
    let unchanged = 0;
    let capped = 0;
    let partial = 0;
    let wrote = rated;

    // 1. The targets: a page `main` no longer has is dropped, one whose
    // embedded text did not move keeps its vectors; the rest is embedded in 3.
    const work: Array<{ rel: string; blob: string; page: VaultPageUnits | null; units: VaultIndexUnit[] }> = [];
    for (const rel of [...targets].sort()) {
      if (signal?.aborted) throw signal.reason ?? new Error("aborted");
      const entry = tree.get(rel);
      if (!entry || entry.size > MAX_INDEXED_PAGE_BYTES) {
        if (stored.has(rel)) {
          tx(() => {
            sql.dropChunks.run(rel);
            sql.dropPage.run(rel);
          });
          chunkCount = countOf(db, "SELECT COUNT(*) AS n FROM chunks");
          removed += 1;
          wrote = true;
        }
        continue;
      }
      if (stored.get(rel) === entry.blob) {
        unchanged += 1;
        continue;
      }
      const text = await readBlob(vault, entry.blob);
      const page = await unitsOf(rel, text);
      const units = page?.units ?? [];
      const existing = Number((sql.chunksFor.get(rel) as { n?: unknown } | undefined)?.n ?? 0) || 0;
      // What is embedded of the page did not move (its domain, owner, privacy
      // or status changed, say): its vectors stay, only its row follows the
      // new blob, and the embedder is not asked again.
      if (page && existing > 0 && existing === units.length && sameUnits(sql.chunksOf.all(rel), units)) {
        sql.upsertPage.run(rel, entry.blob, page.pageId, page.title, page.type, page.verified ? 1 : 0, units.length, Date.now(), page.hub);
        unchanged += 1;
        wrote = true;
        continue;
      }
      work.push({ rel, blob: entry.blob, page, units });
    }

    // 2. The budget, page vectors first (planVaultChunks), over every page the
    // store holds and every page this run embeds, in path order.
    const held = new Map<string, { units: number; page: number; claim: number }>();
    for (const raw of db
      .prepare(
        `SELECT p.path AS path, p.chunks AS units,
                COALESCE(SUM(CASE WHEN c.kind = 'page' THEN 1 ELSE 0 END), 0) AS page,
                COALESCE(SUM(CASE WHEN c.kind = 'claim' THEN 1 ELSE 0 END), 0) AS claim
           FROM pages p LEFT JOIN chunks c ON c.path = p.path GROUP BY p.path`,
      )
      .iterate()) {
      const row = raw as { path?: unknown; units?: unknown; page?: unknown; claim?: unknown };
      if (typeof row.path === "string") held.set(row.path, { units: Number(row.units) || 0, page: Number(row.page) || 0, claim: Number(row.claim) || 0 });
    }
    const working = new Map(work.map((w) => [w.rel, w]));
    const planned = [...new Set([...held.keys(), ...working.keys()])].sort();
    const claimsOf = (units: readonly VaultIndexUnit[]) => units.filter((u) => u.kind === "claim").length;
    const allowed = planVaultChunks(
      planned.map((rel) => {
        const h = held.get(rel);
        const w = working.get(rel);
        // Only a whole-tree run reads a page it was not given and gives back
        // claims the budget took (`grow` below): in an incremental run such a
        // page asks for no more than it holds, or its share would sit unused.
        if (!w) return { pageChunks: h!.page, claimChunks: full ? Math.max(h!.claim, h!.units - h!.page) : h!.claim, held: h!.page + h!.claim, fixed: true };
        const claims = claimsOf(w.units);
        return { pageChunks: w.units.length - claims, claimChunks: claims, held: h ? h.page + h.claim : 0 };
      }),
      ceiling - chunkCount,
    );
    const claimsFor = new Map<string, number | null>();
    const shrink: Array<[string, number]> = [];
    const grow: string[] = [];
    const drop: string[] = [];
    planned.forEach((rel, i) => {
      claimsFor.set(rel, allowed[i]);
      const h = held.get(rel);
      if (working.has(rel) || !h) return;
      // The owner lowered the limit below what the page vectors alone take:
      // this page goes whole, unrecorded, so a whole-tree run with room takes
      // it back.
      if (allowed[i] === null) {
        drop.push(rel);
        return;
      }
      const keep = allowed[i] ?? h.claim;
      if (h.claim > keep) shrink.push([rel, keep]);
      // A page the budget took claims from earlier gets them back on a
      // whole-tree run once there is room (an incremental run never reads it).
      else if (full && h.claim < keep && tree.get(rel)?.blob === stored.get(rel)) grow.push(rel);
    });
    if (drop.length > 0) {
      tx(() => {
        for (const rel of drop) {
          sql.dropChunks.run(rel);
          sql.dropPage.run(rel);
        }
      });
      capped += drop.length;
      unchanged -= drop.filter((rel) => targets.has(rel)).length;
      chunkCount = countOf(db, "SELECT COUNT(*) AS n FROM chunks");
      wrote = true;
    }
    // Claims over a page's share go, a verified claim last.
    if (shrink.length > 0) {
      const evict = db.prepare(
        "DELETE FROM chunks WHERE id IN (SELECT id FROM chunks WHERE path = ? AND kind = 'claim' ORDER BY verified DESC, id LIMIT -1 OFFSET ?)",
      );
      tx(() => {
        for (const [rel, keep] of shrink) evict.run(rel, keep);
      });
      chunkCount = countOf(db, "SELECT COUNT(*) AS n FROM chunks");
      wrote = true;
    }
    for (const rel of grow) {
      if (signal?.aborted) throw signal.reason ?? new Error("aborted");
      const entry = tree.get(rel)!;
      const text = await readBlob(vault, entry.blob);
      const page = await unitsOf(rel, text);
      if (!page) continue;
      work.push({ rel, blob: entry.blob, page, units: page.units });
      unchanged -= 1;
    }
    // Every unit has its rating: the vault's pages are not held while the embedder works.
    main = undefined;

    // 3. Embed: each page its page chunks and the claims its share holds. The
    // plan counted every re-embedded page's old chunks as free at once: the
    // pages that end up no bigger than they are go first (their old chunks
    // make that room), then the ones that grow; path order within each.
    const heldBy = (rel: string) => {
      const h = held.get(rel);
      return h ? h.page + h.claim : 0;
    };
    const sizeAfter = (w: (typeof work)[number]) => {
      const share = claimsFor.get(w.rel);
      const claims = claimsOf(w.units);
      return share === null || share === undefined ? 0 : w.units.length - claims + Math.min(share, claims);
    };
    const grows = new Set(work.filter((w) => sizeAfter(w) > heldBy(w.rel)).map((w) => w.rel));
    work.sort((a, b) => Number(grows.has(a.rel)) - Number(grows.has(b.rel)) || (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
    for (const { rel, blob, page, units: all } of work) {
      if (signal?.aborted) throw signal.reason ?? new Error("aborted");
      const existing = Number((sql.chunksFor.get(rel) as { n?: unknown } | undefined)?.n ?? 0) || 0;
      const pageChunks = all.length - claimsOf(all);
      // The plan, checked against the count itself: the budget is never overrun.
      const room = ceiling - (chunkCount - existing);
      const share = claimsFor.get(rel);
      if (share === null || share === undefined || pageChunks > room) {
        capped += 1;
        continue;
      }
      const units = unitsWithin(all, Math.min(share, room - pageChunks));
      const vectors: Float32Array[] = [];
      for (let at = 0; at < units.length; at += MEMORY_EMBED_BATCH_INPUTS) {
        const batch = units.slice(at, at + MEMORY_EMBED_BATCH_INPUTS).map((u) => u.text);
        vectors.push(...(await embedMemoryTexts(batch, "document", signal, embedder)).map((v) => truncateVector(v)));
      }
      tx(() => {
        sql.dropChunks.run(rel);
        units.forEach((u, i) => {
          sql.insertChunk.run(rel, u.refId, u.kind, u.verified ? 1 : 0, u.text, toBlob(vectors[i]), ratingCell(u.rating));
        });
        // An unparseable page is recorded too (with no chunks), so its blob is
        // not read again until it changes.
        sql.upsertPage.run(
          rel, blob, page?.pageId ?? rel.replace(/\.md$/, ""), page?.title ?? "", page?.type ?? "",
          page?.verified ? 1 : 0, all.length, Date.now(), page?.hub ?? null,
        );
      });
      chunkCount = chunkCount - existing + units.length;
      if (units.length < all.length) partial += 1;
      indexed += 1;
      wrote = true;
    }

    // What search and the connect pass's similar pages miss: pages on `main` with no page vector.
    const withVector = new Set<string>();
    for (const raw of db.prepare("SELECT DISTINCT path FROM chunks WHERE kind = 'page'").iterate()) {
      const row = raw as { path?: unknown };
      if (typeof row.path === "string") withVector.add(row.path);
    }
    let withoutPageVector = 0;
    for (const rel of tree.keys()) if (!withVector.has(rel)) withoutPageVector += 1;

    const dim = db.prepare("SELECT vec FROM chunks LIMIT 1").get() as { vec?: Uint8Array } | undefined;
    tx(() => {
      metaSet(db, "identity", identity);
      metaSet(db, "built_at", String(Date.now()));
      metaSet(db, "capped", capped > 0 ? "1" : "");
      metaSet(db, "capped_pages", String(capped));
      metaSet(db, "without_page_vector", String(withoutPageVector));
      // A capped page was never recorded; only a whole-tree run can pick it up.
      metaSet(db, "needs_full", capped > 0 ? "1" : "");
      if (dim?.vec) metaSet(db, "dim", String(vectorBlobDims(dim.vec)));
      if (wrote) nextGeneration(db);
    });
    if (wrote) dropVectorCache(vaultIndexPathFor(vault));
    // inMemory.searchVectors: the new vectors loaded again now, not by the next search.
    if (wrote && vectorsKeptLoaded()) void loadVaultVectors(vault).catch(() => undefined);
    return {
      mode: full ? "full" : "incremental",
      indexed,
      removed,
      unchanged,
      capped,
      partial,
      pages: countOf(db, "SELECT COUNT(*) AS n FROM pages"),
      chunks: countOf(db, "SELECT COUNT(*) AS n FROM chunks"),
      withoutPageVector,
    };
  } finally {
    db.close();
  }
}

// ─── the queue ───────────────────────────────────────────────────────────────

interface VaultQueue {
  lock: SerialLock;
  pending: Set<string>;
  full: boolean;
}

/** Per vault, per PROCESS (this module is compiled more than once — see process-store.ts). */
function queueFor(vault: string): VaultQueue {
  const queues = processStore("prime-radiant:shard-index-queues", () => new Map<string, VaultQueue>());
  const key = path.resolve(vault);
  let q = queues.get(key);
  if (!q) {
    q = { lock: createSerialLock(), pending: new Set(), full: false };
    queues.set(key, q);
  }
  return q;
}

/**
 * May the vault be indexed at all? Only while the owner has Memory Shard
 * switched on — the vault is one of its sources, and "off" means nothing is
 * embedded, on this box or in the cloud — and only once the vault exists (a
 * repository with a first commit). Read at every run, never cached: the switch
 * can change between a commit and the run it queued.
 */
export async function vaultIndexingAllowed(vault: string = vaultDir()): Promise<boolean> {
  try {
    return (await getMemoryShardEnabled()) && (await vaultInitialised(vault));
  } catch (err) {
    console.warn(`[prime-radiant] could not tell whether the vault may be indexed: ${errorText(err)}`);
    return false;
  }
}

function enqueue(vault: string, paths: readonly string[] | null, signal?: AbortSignal): Promise<VaultIndexResult | null> {
  const q = queueFor(vault);
  if (paths === null) q.full = true;
  else for (const p of paths) q.pending.add(p);
  return q.lock(async () => {
    // Everything queued up to now goes in this run; a caller whose paths an
    // earlier run already took answers null.
    if (!q.full && q.pending.size === 0) return null;
    const full = q.full;
    const taken = new Set(q.pending);
    q.full = false;
    q.pending.clear();
    // Paths dropped here are not lost: switching Memory Shard on starts a
    // whole-vault run, which compares every page's blob with the store.
    if (!(await vaultIndexingAllowed(vault))) return null;
    return syncOnce(vault, full ? null : taken, signal);
  });
}

/**
 * The incremental reindex hook: re-embed the named vault pages that changed on
 * `main` and drop the ones it no longer has. Paths that are not knowledge pages
 * (index.md, `.openclaw-wiki/`, …) are ignored. Answers null when there was
 * nothing to do (no vault, nothing queued); throws when the embedder refused —
 * the store is then marked for a whole-tree scan on the next run.
 */
export function reindexPrimeRadiantPaths(paths: readonly string[], options: IndexOptions = {}): Promise<VaultIndexResult | null> {
  const pages = paths
    .map((p) => safePagePath(p))
    .filter((p): p is string => p !== null && isKnowledgePage(p));
  if (pages.length === 0) return Promise.resolve(null);
  return enqueue(options.vault ?? vaultDir(), pages, options.signal);
}

/** A whole-tree run: first build, recovery, or after the embedder changed. */
export function reindexPrimeRadiantVault(options: IndexOptions = {}): Promise<VaultIndexResult | null> {
  return enqueue(options.vault ?? vaultDir(), null, options.signal);
}

/**
 * What `vaultOperation` calls after a commit: fire and forget. Only a commit on
 * `main` is indexed — a `dream/` branch is merged first, and the merge calls
 * {@link reindexPrimeRadiantPaths} itself. Never throws, never blocks.
 */
export function scheduleReindexAfterCommit(vault: string, changed: readonly string[]): void {
  if (!changed.some((p) => isKnowledgePage(p))) return;
  void (async () => {
    if ((await currentBranch(vault)) !== VAULT_MAIN_BRANCH) return;
    await reindexPrimeRadiantPaths(changed, { vault });
  })().catch((err) => {
    console.warn(`[prime-radiant] vault reindex after commit did not finish: ${errorText(err)}`);
  });
}

// ─── status and search ───────────────────────────────────────────────────────

export async function vaultIndexStatus(vault: string = vaultDir()): Promise<VaultIndexStatus> {
  const limitBytes = vaultIndexBudgetBytes(vault);
  const db = await openForRead(vaultIndexPathFor(vault));
  if (!db) {
    return {
      exists: false, pages: 0, chunks: 0, identity: "missing", needsFullScan: false, builtAt: null, withoutPageVector: null,
      usedBytes: 0, limitBytes, maxChunks: vaultMaxChunks(VAULT_INDEX_DIMS, limitBytes), cappedPages: null, migrationPending: false,
    };
  }
  try {
    const embedder = await resolveMemoryEmbedder();
    const stored = metaGet(db, "identity");
    const now = storeIdentity(embedder, vault);
    const built = Number(metaGet(db, "built_at"));
    const without = Number(metaGet(db, "without_page_vector") ?? NaN);
    // Cleared ("") by a limit change until the next run counts again.
    const capped = Number(metaGet(db, "capped_pages") || NaN);
    const chunks = countOf(db, "SELECT COUNT(*) AS n FROM chunks");
    let dim = Number(metaGet(db, "dim"));
    if (!(Number.isInteger(dim) && dim > 0) && chunks > 0) {
      const one = db.prepare("SELECT vec FROM chunks LIMIT 1").get() as { vec?: unknown } | undefined;
      dim = one?.vec instanceof Uint8Array ? vectorBlobDims(one.vec) : 0;
    }
    const migrationPending = chunks > 0 && !vectorsAllQ8(db);
    // Counted from the width rather than summed row by row (a table scan on every status
    // read); a store still waiting for its migration is counted at float32 width.
    const perChunk = dim > 0 ? (migrationPending ? dim * Float32Array.BYTES_PER_ELEMENT : q8BlobBytes(dim)) : 0;
    return {
      exists: true,
      pages: countOf(db, "SELECT COUNT(*) AS n FROM pages"),
      chunks,
      identity: stored === null ? "missing" : stored === now ? "valid" : "mismatched",
      needsFullScan: metaGet(db, "needs_full") === "1" || (chunks > 0 && !metaGet(db, "ratings")?.startsWith(RATED_BY)),
      builtAt: Number.isFinite(built) && built > 0 ? built : null,
      withoutPageVector: Number.isInteger(without) && without >= 0 ? without : null,
      usedBytes: chunks * perChunk,
      limitBytes,
      maxChunks: vaultMaxChunks(dim > 0 ? dim : embedder.dimensions, limitBytes),
      cappedPages: Number.isInteger(capped) && capped >= 0 ? capped : null,
      migrationPending,
    };
  } finally {
    db.close();
  }
}

/**
 * The owner changed the index's size limit: the marks the last run left
 * under the old one are cleared — `capped` (it was full at a limit no longer
 * in force) — and the store is marked for a whole-tree run, which a run is
 * queued for now: raised, it fills up to the new limit (capped pages are
 * picked up, claims the budget took come back); lowered, it trims, claims
 * first and page vectors last ({@link planVaultChunks}). With Memory Shard off
 * nothing is embedded; the mark stays for the run switching it on starts.
 * Never creates a store.
 */
export async function vaultIndexLimitChanged(options: IndexOptions = {}): Promise<VaultIndexResult | null> {
  const vault = options.vault ?? vaultDir();
  await queueFor(vault).lock(async () => {
    const db = await openForRead(vaultIndexPathFor(vault));
    if (!db) return;
    try {
      db.exec("BEGIN");
      try {
        metaSet(db, "capped", "");
        metaSet(db, "capped_pages", "");
        metaSet(db, "needs_full", "1");
        db.exec("COMMIT");
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
    } finally {
      db.close();
    }
  });
  return enqueue(vault, null, options.signal);
}

/**
 * In memory, as on disk, a vector is its 8-bit codes and one scale: about one
 * byte a dimension. A float32 row (a store the migration has not reached yet)
 * is quantised as it is loaded, the same way the migration will.
 */
interface VectorCache {
  stamp: string;
  dim: number;
  /** Row-major, `dim` codes a row. */
  codes: Int8Array;
  /** Each row's 1/‖codes‖: `codes · query × scale` is the cosine. */
  scales: Float32Array;
  ids: number[];
  verified: Uint8Array;
  /** What each row is lifted by: verified, hub page, a claim's rating. */
  lift: Float32Array;
  /** Chunk id → row, built the first time a search brings a leaf's hub in. */
  rowOf?: Map<number, number>;
}

interface CacheSlot {
  cache: VectorCache | null;
  timer: ReturnType<typeof setTimeout> | null;
}

function cacheSlot(file: string): CacheSlot {
  const slots = processStore("prime-radiant:shard-index-vectors", () => new Map<string, CacheSlot>());
  let slot = slots.get(file);
  if (!slot) {
    slot = { cache: null, timer: null };
    slots.set(file, slot);
  }
  return slot;
}

function dropVectorCache(file: string): void {
  const slot = cacheSlot(file);
  slot.cache = null;
  if (slot.timer) clearTimeout(slot.timer);
  slot.timer = null;
}

/** For the tests, which build several stores in one process. */
export function _resetVaultIndexCacheForTests(): void {
  const slots = processStore("prime-radiant:shard-index-vectors", () => new Map<string, CacheSlot>());
  for (const file of slots.keys()) dropVectorCache(file);
}

function loadVectors(db: DatabaseSync, file: string): VectorCache | null {
  const slot = cacheSlot(file);
  const stamp = metaGet(db, "generation") ?? "0";
  const arm = () => {
    if (slot.timer) clearTimeout(slot.timer);
    // inMemory.searchVectors: kept loaded while it is on, never dropped when search is idle.
    slot.timer = setTimeout(() => (vectorsKeptLoaded() ? arm() : dropVectorCache(file)), VECTOR_CACHE_IDLE_MS);
    slot.timer.unref?.();
  };
  if (slot.cache?.stamp === stamp) {
    arm();
    return slot.cache;
  }
  const total = countOf(db, "SELECT COUNT(*) AS n FROM chunks");
  if (total === 0) return null;
  let codes: Int8Array | null = null;
  let dim = 0;
  const ids: number[] = [];
  const scales = new Float32Array(total);
  const verified = new Uint8Array(total);
  const lift = new Float32Array(total);
  const now = new Date();
  for (const raw of db
    .prepare(`SELECT c.id AS id, c.verified AS verified, c.vec AS vec, c.kind AS kind, p.type AS type${hasRatingColumn(db) ? ", c.rating AS rating" : ""} FROM chunks c LEFT JOIN pages p ON p.path = c.path ORDER BY c.id`)
    .iterate()) {
    const row = raw as { id?: unknown; verified?: unknown; vec?: unknown; kind?: unknown; type?: unknown; rating?: unknown };
    if (!(row.vec instanceof Uint8Array)) continue;
    if (!codes) {
      dim = vectorBlobDims(row.vec);
      if (dim === 0) return null;
      codes = new Int8Array(total * dim);
    }
    if (vectorBlobDims(row.vec) !== dim || ids.length >= total) continue;
    const q = decodeVectorBlob(row.vec);
    if (!q) continue;
    codes.set(q.codes, ids.length * dim);
    scales[ids.length] = q.scale;
    verified[ids.length] = Number(row.verified) ? 1 : 0;
    lift[ids.length] =
      (Number(row.verified) ? VERIFIED_BOOST : 0) +
      (row.kind === "page" && typeof row.type === "string" && HUB_TYPES.has(row.type) ? HUB_BOOST : 0) +
      ratingLift({ kind: row.kind === "claim" ? "claim" : "page", verified: !!Number(row.verified), rating: readRatingCell(row.rating) }, now);
    ids.push(Number(row.id));
  }
  if (!codes || ids.length === 0) return null;
  slot.cache = {
    stamp,
    dim,
    codes: codes.subarray(0, ids.length * dim),
    scales: scales.subarray(0, ids.length),
    ids,
    verified: verified.subarray(0, ids.length),
    lift: lift.subarray(0, ids.length),
  };
  arm();
  return slot.cache;
}

// ── inMemory.searchVectors ──────────────────────────────────────────────────

function vectorsKeptLoaded(): boolean {
  try {
    return readInMemorySettings().searchVectors;
  } catch {
    return false;
  }
}

/** What the loaded search vectors take right now, in bytes: every buffer a loaded store holds, and its row ids. */
export function heldVectorBytes(): number {
  const slots = processStore("prime-radiant:shard-index-vectors", () => new Map<string, CacheSlot>());
  let bytes = 0;
  for (const { cache } of slots.values()) {
    if (!cache) continue;
    for (const a of [cache.codes, cache.scales, cache.verified, cache.lift]) bytes += a.buffer.byteLength;
    bytes += 8 * cache.ids.length + 40 * (cache.rowOf?.size ?? 0);
  }
  return bytes;
}

/** The switch went off: the loaded vectors are dropped at once (the next search loads them again, and drops them when idle as before). */
export function releaseVaultVectors(): void {
  const slots = processStore("prime-radiant:shard-index-vectors", () => new Map<string, CacheSlot>());
  for (const file of slots.keys()) dropVectorCache(file);
}

/** The switch went on (or an index run wrote): load the vault's vectors now, so a search does not wait for them. Nothing when search is off or there is no usable index. */
export async function loadVaultVectors(vault: string = vaultDir()): Promise<void> {
  if (!(await vaultIndexingAllowed(vault))) return;
  const file = vaultIndexPathFor(vault);
  const db = await openForRead(file);
  if (!db) return;
  try {
    if (metaGet(db, "identity") !== storeIdentity(await resolveMemoryEmbedder(), vault)) return;
    loadVectors(db, file);
  } finally {
    db.close();
  }
}

/**
 * Search the vault. Answers [] when there is no index yet, or when it was
 * built with another embedder (the next run rebuilds it); throws
 * `EmbeddingUnavailableError` when the query cannot be embedded.
 *
 * `strict` (the nightly golden check): an index that is there but cannot
 * answer — built for another embedder than the one resolved now (the embedder
 * is down and the source flipped), holding no vectors, or of another width —
 * throws too, so the caller can tell "the vector search could not run" from
 * "it ran and found nothing". No index file at all stays [].
 */
export async function searchPrimeRadiant(
  query: string,
  limit: number,
  signal?: AbortSignal,
  vault: string = vaultDir(),
  options: { strict?: boolean } = {},
): Promise<VaultSearchHit[]> {
  const text = query.trim();
  if (!text) return [];
  const want = Math.max(1, Math.min(50, Math.trunc(limit) || 1));
  const file = vaultIndexPathFor(vault);
  const db = await openForRead(file);
  const cannot = (why: string): VaultSearchHit[] => {
    if (options.strict) throw new Error(`The vault index cannot be searched: ${why}.`);
    return [];
  };
  // Only a confirmed missing file is "nothing to search"; one that is there (or cannot be inspected) and cannot be opened is an index that cannot answer.
  if (!db) {
    const missing = await fs.stat(file).then(() => false, (err: NodeJS.ErrnoException) => err?.code === "ENOENT" || err?.code === "ENOTDIR");
    return missing ? [] : cannot("it could not be opened");
  }
  try {
    const embedder = await resolveMemoryEmbedder();
    if (metaGet(db, "identity") !== storeIdentity(embedder, vault)) return cannot("it was built for another embedder");
    // The query text leaves the box too when the embedder is the cloud one.
    const embedding = embedMemoryTexts([redacted(text)], "query", signal, embedder);
    embedding.catch(() => {});
    const cache = loadVectors(db, file);
    if (!cache) return cannot("it holds no vectors");
    const [raw] = await embedding;
    const q = raw ? truncateVector(raw) : raw;
    if (!q || q.length !== cache.dim) return cannot("the query has no vector of its width");

    // Every row scored, then read best first until `want` distinct pages and
    // claims are held: a page can fill more chunks than any fixed pool, and a
    // pool cut before the dedupe could hand back one hit for a request of ten.
    // Boosted order is rank order (the clamp is monotonic), so the first chunk
    // seen for an identity is the one `rankVaultHits` would keep.
    const boostedAt = new Float64Array(cache.ids.length);
    for (let row = 0; row < cache.ids.length; row += 1) {
      boostedAt[row] = dotQ8(q, cache.codes, row, cache.dim, cache.scales[row]) + cache.lift[row];
    }
    const order = Array.from(cache.ids.keys()).sort((a, b) => boostedAt[b] - boostedAt[a] || a - b);

    const withHub = hasHubColumn(db);
    const withRating = hasRatingColumn(db);
    const detail = db.prepare(
      `SELECT c.path AS path, c.ref_id AS ref_id, c.kind AS kind, c.verified AS verified, c.text AS text,
              p.title AS title, p.type AS type${withHub ? ", p.hub AS hub" : ""}${withRating ? ", c.rating AS rating" : ""}
         FROM chunks c JOIN pages p ON p.path = c.path WHERE c.id = ?`,
    );
    const candidateAt = (at: number): RankCandidate | null => {
      const row = detail.get(cache.ids[at]) as Record<string, unknown> | undefined;
      if (!row || typeof row.path !== "string" || typeof row.text !== "string") return null;
      return {
        path: row.path,
        refId: typeof row.ref_id === "string" ? row.ref_id : row.path,
        kind: row.kind === "claim" ? "claim" : "page",
        type: typeof row.type === "string" ? row.type : "",
        title: typeof row.title === "string" ? row.title : "",
        text: row.text,
        verified: Number(row.verified) === 1,
        similarity: boostedAt[at] - cache.lift[at],
        rating: readRatingCell(row.rating),
        hub: typeof row.hub === "string" && row.hub !== "" ? row.hub : null,
      };
    };
    const candidates: RankCandidate[] = [];
    const held = new Set<string>();
    for (const at of order) {
      if (held.size >= want) break;
      const candidate = candidateAt(at);
      if (!candidate) continue;
      const key = hitKey(candidate);
      if (held.has(key)) continue;
      held.add(key);
      candidates.push(candidate);
    }
    // A record leaf found without its hub brings the hub in at its own best page chunk, so the leaf never outranks it.
    const pagesHeld = new Set(candidates.filter((c) => c.kind === "page").map((c) => c.path));
    const wanted = [...new Set(candidates.map((c) => c.hub).filter((h): h is string => !!h && !pagesHeld.has(h)))];
    if (wanted.length > 0) {
      const rowOf = cache.rowOf ?? (cache.rowOf = new Map(cache.ids.map((id, row) => [id, row])));
      const hubChunks = db.prepare("SELECT id FROM chunks WHERE path = ? AND kind = 'page'");
      for (const hub of wanted) {
        let bestAt = -1;
        for (const r of hubChunks.all(hub) as Array<{ id?: unknown }>) {
          const at = rowOf.get(Number(r.id));
          if (at !== undefined && (bestAt < 0 || boostedAt[at] > boostedAt[bestAt])) bestAt = at;
        }
        const candidate = bestAt >= 0 ? candidateAt(bestAt) : null;
        if (candidate) candidates.push(candidate);
      }
    }
    return rankVaultHits(candidates, want);
  } finally {
    db.close();
  }
}

/**
 * One vector per indexed page — the mean of its page chunks, unit length —
 * for the connect pass's related-page links. Empty when there is no index
 * (or it answers to another embedder). Read-only.
 *
 * `dims` keeps only the leading dimensions (Matryoshka; the mean of the cut
 * chunks is the cut of the mean): the connect pass compares 256 of them, and
 * a vault of 160k pages in full float32 width would be 650 MB.
 */
export async function readPageVectors(vault: string = vaultDir(), options: { dims?: number } = {}): Promise<Map<string, Float32Array>> {
  const out = new Map<string, Float32Array>();
  const db = await openForRead(vaultIndexPathFor(vault));
  if (!db) return out;
  const keep = options.dims !== undefined && Number.isInteger(options.dims) && options.dims > 0 ? options.dims : Infinity;
  try {
    if (metaGet(db, "identity") !== storeIdentity(await resolveMemoryEmbedder(), vault)) return out;
    const sums = new Map<string, Float32Array>();
    for (const raw of db.prepare("SELECT path, vec FROM chunks WHERE kind = 'page'").iterate()) {
      const row = raw as { path?: unknown; vec?: unknown };
      if (typeof row.path !== "string" || !(row.vec instanceof Uint8Array)) continue;
      const q = decodeVectorBlob(row.vec);
      if (!q) continue;
      const width = Math.min(keep, q.codes.length);
      let sum = sums.get(row.path);
      if (!sum) {
        sum = new Float32Array(width);
        sums.set(row.path, sum);
      }
      if (sum.length === width) dequantizeQ8({ codes: q.codes.subarray(0, width), scale: q.scale }, sum);
    }
    for (const [p, v] of sums) {
      let n = 0;
      for (let i = 0; i < v.length; i++) n += v[i] * v[i];
      const norm = Math.sqrt(n) || 1;
      for (let i = 0; i < v.length; i++) v[i] /= norm;
      out.set(p, v);
    }
    return out;
  } finally {
    db.close();
  }
}
