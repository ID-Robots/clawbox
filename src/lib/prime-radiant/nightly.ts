/**
 * The nightly pass ("dreaming"): the vault looks at itself while nobody is
 * using it, on a branch of its own, and lets onto `main` only what no person
 * must decide: a page that is not fit to land goes back, the rest merges.
 *
 *   1. branch    `dream/YYYY-MM-DD` from `main`, checked out in a git worktree
 *                beside the vault (`<root>/dream-worktree`), so the owner's
 *                daytime operations keep committing to `main` meanwhile;
 *   2. ingest    the folders the settings name, into the branch (new and
 *                changed documents only: the ingest's hash-first dedupe); a
 *                changed document behind a verified page rewrites that page
 *                on the branch keeping its verified claims — never on
 *                `main`: the gate (6) puts the page back and Review asks;
 *   3. contradictions  claims on every page changed since the last finished
 *                comparison — the branch's and what reached `main` by day —
 *                (every claim, the first night) against their 5 nearest
 *                neighbours, judged by Flash; findings become review items,
 *                they never hold the night;
 *   4. structure  monthly record hubs, domain hubs, the company's root
 *                page, entity enrichment and the decisions register
 *                (structure.ts), written on the branch — deterministic; the
 *                capped cheap-model fallback for record types only online;
 *   4b. summaries  every node's summary written from its connections and
 *                sources (node-summary.ts), entities first, on the branch —
 *                the cheap model within its page and dollar caps when online,
 *                the facts' own words otherwise; unchanged neighbourhoods
 *                are skipped, and a page whose summary the lint refuses is
 *                left as it was (a note names it), the rest still saved;
 *   5. lint      every page the branch changed (after every step that
 *                commits to it);
 *   6. gate      which verified pages the branch touched;
 *   6b. put back a page with a lint ERROR and a verified page the branch
 *                touched go back to what they were when the branch left `main`
 *                (a new one goes, with its index.md line), in one commit,
 *                worked out by linting again until nothing more has to go
 *                back. Each is ONE review item however many nights it takes —
 *                `lint` per page and rule, `verified-touch` per page (or
 *                changed verified claim) — that says what the night would have
 *                written: its documents count as read. An error `main` has on a
 *                page the night leaves as it was is an item too, and holds
 *                nothing;
 *   7. merge     `main` takes the branch (fast-forward, else one merge commit),
 *                the result is linted for the blocking rules once more (and
 *                the night is held, `main` as it was, if it fails them), the
 *                branch is deleted and the changed pages are handed to Memory
 *                Shard's reindex hook;
 *   7b. settle   after a merge, or a night with nothing to merge: the clear
 *                contradictions among the open ones, old ones too, settled on
 *                `main` with a proof from the sources' own words, within the
 *                settings' count and cost limits (auto-settle.ts); a claim or
 *                page a person verified is never touched, its item stays open;
 *                an item that is no contradiction at all is closed after them,
 *                when the model says so twice, and nothing is written;
 *   7c. assistant  a small batch of what is still open, the most important
 *                first, put to the box's own assistant in one turn
 *                (assistant-batch.ts); what a person verified is for people;
 *   8. golden    every night that did not fail, merged or not: the golden
 *                questions answered from `main` and judged by Flash, capped
 *                (golden-score.ts) — the score history and its % correct; a
 *                question right last time and wrong now is a `lint` review
 *                item that never holds a night.
 *
 * A night is held only when that merge does not go through. It keeps its
 * branch; once the owner has dealt with its review items, `mergeHeldNight`
 * merges it by hand.
 *
 * Offline-safe: with no ClawBox AI the remote steps are skipped (and said to
 * be), the lint and the gate still run. A spent ClawBox AI allowance (weekly
 * or burst) is neither: each model step it refuses stops at that one call
 * with what it did not reach left queued for the next night, and is recorded
 * as `allowance_spent` — in `summary.allowance` with the steps and when it
 * frees up, and in a note — while the night goes on to lint, gate and merge
 * what was written. `runNightly` NEVER throws: a failure is the run's status
 * and its note.
 *
 * SERVER ONLY.
 */

import fs from "fs/promises";
import { processStore } from "@/lib/process-store";
import { resolveFolderInsideBrowseRoot } from "@/lib/browse-folder";
import path from "@/lib/runtime-path";
import { claimTextKey } from "./claims";
import { collectClaims, fullComparisonDone, readComparedThrough, runContradictionPass, type ClaimEmbedder, type ContradictionPassResult } from "./contradictions";
import type { CostRates } from "./cost-rates";
import { ALLOWANCE_SPENT, allowanceSpentText, flashAvailable, flashUnavailableReason, type AllowanceStop, type FlashClient } from "./flash-client";
import { parsePage } from "./frontmatter";
import { factChanges, verifiedTouches, type VerifiedTouch } from "./gate";
import { changedPaths, commitPaths, git, showFileAt, VAULT_MAIN_BRANCH, withVaultLock } from "./git";
import { runGoldenScore, type GoldenScoreResult } from "./golden-score";
import type { GoldenHit } from "./golden";
import { reopenUndone } from "./history";
import { getIngestJob, ingestFinished, IngestBusyError, startIngest } from "./ingest";
import { isOwnOutput } from "./ingest-sources";
import { readFiles } from "./ingest-store";
import { lintVault, type LintFinding, type LintRule } from "./lint";
import { isKnowledgePage, vaultDir } from "./paths";
import { adoptPluginPages, repairPluginWritesOnce, restorePluginOnlyEdits } from "./plugin-repair";
import { notifyVaultChanged } from "./reindex-hook";
import { addReviewItem, closeRunContradictions, countWaitingForRuns, itemsForPeople, type NewReviewItem, type ReviewEvidence, type ReviewItem } from "./review-store";
import { insertRun, listRuns, newRunId, saveRun, settleOrphanRuns, type RunRecord, type RunStatus, type RunTrigger } from "./runs";
import { effectiveCostRates, readSettings, type PrimeRadiantSettings } from "./settings";
import type { Claim } from "./schema";
import { readRetiredLedger, stateDbExists, takeBackRetired } from "./state-db";
import { rejudgeOpenContradictions } from "./rejudge";
import { runStructure, type StructureNowResult } from "./structure-run";
import { runSummaries, type SummariesRunResult } from "./node-summary-run";
import { settleContradictions, type SettleResult } from "./auto-settle";
import { sendAssistantBatch, type AskAssistant, type BatchResult } from "./assistant-batch";
import { generatedSummary } from "./summary-meta";
import { INDEX_FILE, readVaultSnapshot, vaultInitialised, vaultOperation, type VaultPage } from "./vault";
import { removeFromIndex } from "./writer";

export const DREAM_BRANCH_PREFIX = "dream/";
export const WORKTREE_DIR = "dream-worktree";
const MAX_SUMMARY_PATHS = 200;

export interface NightlySummary {
  branch: string | null;
  base: string | null;
  merged: boolean;
  mergeCommit: string | null;
  commits: number;
  changed: string[];
  changedCount: number;
  /** `stopped: "allowance_spent"` with `queued`: a spent allowance stopped the import, and that many documents wait for the next night. */
  ingest: { jobId: string; status: string; pages: number; failed: number; stopped?: string; queued?: number } | { skipped: string };
  lint: { errors: number; warnings: number; checked: number };
  contradictions: Pick<ContradictionPassResult, "claims" | "queried" | "embedded" | "pairs" | "judged" | "calls" | "failedBatches" | "capped" | "deferredPairs" | "carried" | "deferredClaims" | "complete" | "usdEstimate" | "skipped" | "allowance"> & {
    findings: number;
  };
  structure:
    | (Pick<StructureNowResult, "leaves" | "leavesInHubs" | "recordHubs" | "counterpartyHubs" | "domainHubs" | "root" | "entitiesEnriched" | "claimsAdded" | "decisions" | "registerPages" | "skippedVerified" | "linksMedianBefore" | "linksMedianAfter" | "written" | "created"> & {
        model: StructureNowResult["model"];
      })
    | { skipped: string };
  summaries:
    | (Pick<SummariesRunResult, "planned" | "written" | "byModel" | "byFacts" | "waiting" | "unchanged" | "rejected" | "rejectedPages" | "refused" | "skippedVerified" | "keptPerson" | "model"> & {
        mergeSuggestions: number;
        domainMismatches: number;
      })
    | { skipped: string };
  gate: { touched: string[] };
  /**
   * The pages that went back to what they were on `main`, so that the rest
   * could merge: `verified` — a verified page the night changed; `lint` — a
   * page that broke `rule` (the first, when it broke several). One entry a page.
   */
  putBack: Array<{ path: string; reason: "lint" | "verified"; rule?: LintRule }>;
  /**
   * The contradictions the night settled by itself (auto-settle.ts), after the
   * merge: `open` is what is left of `checked`, `commits` the commits whose
   * undo opens them again. `skipped` says why it did not run.
   */
  settled: Pick<SettleResult, "checked" | "settled" | "byReason" | "open" | "costUsd" | "commits"> & { skipped?: string };
  /** The knowledge pages the night's merge changed; 0 for a night that merged nothing, or waits for the owner. */
  mergedPages: number;
  /** The open items the night put to the box's assistant (assistant-batch.ts); `skipped` says why none. */
  assistant: Omit<BatchResult, "skipped"> & { skipped?: string };
  /** The open items only people can answer, as the night left them; null when it stopped before it could count. */
  people: { waiting: number } | null;
  golden: Pick<GoldenScoreResult, "scoreId" | "tally" | "capped" | "calls" | "usdEstimate" | "regressions" | "allowance"> | { skipped: string };
  /**
   * The model steps a spent ClawBox AI allowance stopped tonight — each one
   * "allowance spent", neither done nor failed, its remaining work queued —
   * and the allowance with when it frees up (the latest any step was told).
   * Null when none was.
   */
  allowance: (AllowanceStop & { steps: string[] }) | null;
  reviewItems: { raised: number };
  held: string[];
  notes: string[];
}

export interface NightlyDeps {
  vault?: string;
  client?: FlashClient;
  embedder?: ClaimEmbedder;
  settings?: PrimeRadiantSettings;
  rates?: CostRates;
  now?: () => Date;
  /** Whether ClawBox AI can be asked (default: a credential is on the box). */
  online?: () => Promise<boolean>;
  /** The vault search the golden check answers with (default: Memory Shard's index of the vault, when it is there). */
  goldenSearch?: (question: string, signal?: AbortSignal) => Promise<readonly GoldenHit[]>;
  /** How the box's assistant is asked (assistant-ask.ts). Given by the scheduler and the Run now route; a pass without it asks nobody. */
  askAssistant?: AskAssistant;
}

export class NightlyBusyError extends Error {
  constructor(readonly runningId: string) {
    super("a nightly pass is already running");
    this.name = "NightlyBusyError";
  }
}

export class NightlyNotReadyError extends Error {
  constructor() {
    super("the vault has not been created yet");
    this.name = "NightlyNotReadyError";
  }
}

const store = processStore("prime-radiant:nightly", () => ({
  running: null as { id: string; done: Promise<RunRecord> } | null,
}));

export function runningNightlyId(): string | null {
  return store.running?.id ?? null;
}

/** Local `YYYY-MM-DD`: the night is the owner's night, not UTC's. */
export function localDate(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

async function branchExists(vault: string, branch: string): Promise<boolean> {
  return (await git(vault, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], { allowFail: true })).code === 0;
}

/** `dream/<date>`, or `dream/<date>-2`, … when a branch of that name is still there. */
export async function dreamBranchName(vault: string, now: Date): Promise<string> {
  const base = `${DREAM_BRANCH_PREFIX}${localDate(now)}`;
  if (!(await branchExists(vault, base))) return base;
  for (let n = 2; n < 100; n++) if (!(await branchExists(vault, `${base}-${n}`))) return `${base}-${n}`;
  throw new Error("too many nightly branches for one day");
}

/** A caller's branch name rebuilt: `dream/YYYY-MM-DD` with an optional `-N`. */
export function safeDreamBranch(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const m = /^dream\/(\d{4})-(\d{2})-(\d{2})(?:-(\d{1,2}))?$/.exec(input);
  if (!m) return null;
  return `dream/${m[1]}-${m[2]}-${m[3]}${m[4] ? `-${Number(m[4])}` : ""}`;
}

export function worktreePath(vault: string): string {
  return path.join(path.dirname(vault), WORKTREE_DIR);
}

async function removeWorktree(vault: string, wt: string): Promise<void> {
  await git(vault, ["worktree", "remove", "--force", wt], { allowFail: true });
  await fs.rm(wt, { recursive: true, force: true }).catch(() => undefined);
  await git(vault, ["worktree", "prune"], { allowFail: true });
}

function ledger(vault: string): string[] {
  try {
    return readRetiredLedger(vault);
  } catch {
    return [];
  }
}

async function resolveFolders(folders: readonly string[], notes: string[]): Promise<string[]> {
  const out: string[] = [];
  for (const f of folders) {
    const r = await resolveFolderInsideBrowseRoot(f);
    if (!r.ok || isOwnOutput(r.dir)) {
      notes.push("A folder in the nightly ingest list is missing or not allowed; it was skipped.");
      continue;
    }
    if (!out.includes(r.dir)) out.push(r.dir);
  }
  return out;
}

/** The knowledge pages `head` changed since it left `base`. */
async function changedPages(vault: string, base: string, head: string): Promise<string[]> {
  return (await changedPaths(vault, base, head)).filter((p) => isKnowledgePage(p)).sort();
}

/**
 * The contradiction pass's scope: every knowledge page changed since the
 * commit the last finished comparison compared, up to the branch's HEAD — the
 * night's own ingest, and what reached `main` by day (Add documents, an edit,
 * the assistant) since. Null — compare every claim — when no comparison is
 * recorded or its commit is gone.
 */
async function pagesSinceComparison(vault: string, wt: string): Promise<string[] | null> {
  let through: string | null;
  try {
    through = readComparedThrough(vault);
  } catch {
    return null;
  }
  if (!through) return null;
  if ((await git(wt, ["cat-file", "-e", `${through}^{commit}`], { allowFail: true })).code !== 0) return null;
  return changedPages(wt, through, "HEAD");
}

/** One page that goes back, and why. */
interface PutBackPage {
  path: string;
  /** The page as it was when the branch left `main`, and as the night wrote it; null: there was none. */
  was: VaultPage | null;
  night: VaultPage | null;
  /** The gate's reason, when it is one. */
  touch: VerifiedTouch | null;
  /** The error rules it broke, each with the lint's words. */
  rules: Map<LintRule, string[]>;
}

interface PutBackPlan {
  pages: PutBackPage[];
  /** Ids only put-back versions retired: on `main` those claims stand. */
  undone: string[];
  /** The errors `main` has now on pages the night leaves as they were. */
  left: LintFinding[];
  /** The vault as the branch will hold it. */
  result: VaultPage[];
  /** What the night wrote, before anything went back. */
  lint: NightlySummary["lint"];
}

/** The most rounds of "put back, lint again" one night takes. Past them the merge's own blocking lint decides. */
const MAX_PUT_BACK_ROUNDS = 20;

/** The pages of `open` (changed tonight, not put back yet) an error comes from: its own page, else the ones it names. */
function culprits(f: LintFinding, open: ReadonlySet<string>): string[] {
  if (open.has(f.path)) return [f.path];
  const named = [f.details?.pages, f.details?.retiredBy].flatMap((v) => (Array.isArray(v) ? (v as string[]) : []));
  return named.filter((p) => open.has(p));
}

/**
 * The ids only put-back versions retired tonight. A retirement reaches the
 * ledger with the commit that makes it, on the branch too; once its page is
 * back, the claim stands on `main` and must not count as retired. `before` is
 * the ledger as the night found it (null when it could not be read: nothing
 * is taken back then).
 */
async function undoneRetirements(vault: string, back: Iterable<PutBackPage>, result: readonly VaultPage[], before: ReadonlySet<string> | null): Promise<string[]> {
  const retired = (p: VaultPage | null) => (p?.parsed.ok ? p.parsed.frontmatter.retiredClaimIds : []);
  const ids = new Set(before ? [...back].flatMap((p) => retired(p.night)).filter((id) => !before.has(id)) : []);
  if (ids.size === 0) return [];
  // A person who retired it by day, on `main`, still retired it.
  const still = new Set([...result, ...(await readVaultSnapshot(vault)).pages].flatMap(retired));
  const stands = new Set(result.flatMap((p) => (p.parsed.ok ? p.parsed.frontmatter.claims.map((c) => c.id) : [])));
  return [...ids].filter((id) => stands.has(id) && !still.has(id));
}

/**
 * What has to go back so that the rest can merge: every verified page the
 * branch changed and every page with a lint error, then the ones a put-back
 * itself breaks (a claim id the night had moved is on two pages again), until
 * a lint finds nothing more. Worked out in memory; writes nothing.
 */
async function planPutBack(
  vault: string,
  wt: string,
  base: string,
  changed: readonly string[],
  touches: readonly VerifiedTouch[],
  options: { ledgerBefore: ReadonlySet<string> | null; domains: string[]; now: Date },
): Promise<PutBackPlan> {
  const snapshot = await readVaultSnapshot(wt);
  const pages = new Map(snapshot.pages.map((p) => [p.path, p]));
  const back = new Map<string, PutBackPage>();
  const goBack = async (rel: string): Promise<PutBackPage> => {
    const known = back.get(rel);
    if (known) return known;
    const text = await showFileAt(vault, base, rel);
    const was = text === null ? null : { path: rel, text, bytes: Buffer.byteLength(text), mtimeMs: 0, parsed: parsePage(text) };
    const page: PutBackPage = { path: rel, was, night: pages.get(rel) ?? null, touch: null, rules: new Map() };
    back.set(rel, page);
    if (was) pages.set(rel, was);
    else pages.delete(rel);
    return page;
  };
  const plan: PutBackPlan = { pages: [], undone: [], left: [], result: [], lint: { errors: 0, warnings: 0, checked: 0 } };
  for (let round = 0; round < MAX_PUT_BACK_ROUNDS; round++) {
    const rules = { ledgerRetired: ledger(vault).filter((id) => !plan.undone.includes(id)), domains: options.domains, now: options.now };
    const { findings } = lintVault({ ...snapshot, pages: [...pages.values()] }, rules);
    const errors = findings.filter((f) => f.severity === "error");
    const open = new Set(changed.filter((p) => !back.has(p)));
    const before = back.size;
    if (round === 0) {
      const own = findings.filter((f) => open.has(f.path));
      const wrong = own.filter((f) => f.severity === "error").length;
      plan.lint = { errors: wrong, warnings: own.length - wrong, checked: snapshot.pages.filter((p) => open.has(p.path)).length };
      for (const t of touches) (await goBack(t.path)).touch = t;
    }
    for (const f of errors) {
      for (const rel of culprits(f, open)) {
        const { rules: broken } = await goBack(rel);
        broken.set(f.rule, [...(broken.get(f.rule) ?? []), rel === f.path ? f.message : `${f.path}: ${f.message}`]);
      }
    }
    if (back.size === before) {
      // Nothing to put back for these. Judged on `main` itself: by day a person may have put one right, or retired a claim the branch still has.
      const scope = [...new Set(errors.map((f) => f.path))];
      if (scope.length > 0) plan.left = lintVault(await readVaultSnapshot(vault), { ...rules, scope }).findings.filter((f) => f.severity === "error");
      break;
    }
    plan.undone = await undoneRetirements(vault, back.values(), [...pages.values()], options.ledgerBefore);
  }
  plan.pages = [...back.values()];
  plan.result = [...pages.values()];
  return plan;
}

/**
 * Put the planned pages back on the branch, byte for byte, in one commit. A
 * page `base` does not have goes, with its index.md line. Answers the commit:
 * its diff is all the night wrote on them.
 */
async function putPagesBack(wt: string, base: string, pages: readonly PutBackPage[]): Promise<string | null> {
  return withVaultLock(wt, async () => {
    const kept = pages.filter((p) => p.was).map((p) => p.path);
    const gone = pages.filter((p) => !p.was).map((p) => p.path);
    if (kept.length > 0) await git(wt, ["checkout", "--quiet", base, "--", ...kept]);
    for (const rel of gone) await fs.rm(path.join(wt, ...rel.split("/")), { force: true });
    const index = path.join(wt, INDEX_FILE);
    const listed = gone.length > 0 ? await fs.readFile(index, "utf8").catch(() => null) : null;
    if (listed !== null) {
      const next = gone.reduce(removeFromIndex, listed);
      // Nothing of the night's is left in it: exactly the file it was, its last blank lines too.
      if (next.trim() === (await showFileAt(wt, base, INDEX_FILE))?.trim()) await git(wt, ["checkout", "--quiet", base, "--", INDEX_FILE]);
      else if (next !== listed) await fs.writeFile(index, next);
    }
    return commitPaths(wt, `nightly: put back ${pages.length} page${pages.length === 1 ? "" : "s"}`, [...kept, ...gone, ...(listed === null ? [] : [INDEX_FILE])]);
  });
}

/** The facts an item lists, each way (what the night adds, what it drops): one full page of them. */
const MAX_TOLD_FACTS = 20;

/**
 * What the night would have written on a page that went back, as an item's
 * evidence. The documents count as read and no later night reads them again,
 * so what came from one carries its name as `source` — with the commit that
 * holds the whole text, its prose too — and an item keeps those lines from
 * night to night. The rest (a summary, facts worked out from other pages) is
 * written anew each night and only said as it is now.
 */
function nightWrote(p: PutBackPage, documents: readonly string[], commit: string): ReviewEvidence[] {
  const claims = (v: VaultPage | null) => (v?.parsed.ok ? v.parsed.frontmatter.claims : []);
  const facts = factChanges(claims(p.was), claims(p.night));
  const tell = (kind: string, list: readonly Claim[]): ReviewEvidence[] => {
    const lines = list.slice(0, MAX_TOLD_FACTS).map((c): ReviewEvidence => {
      const source = documents.find((d) => c.evidence.some((e) => e.path === d));
      return { kind, note: c.text, ...(source ? { source } : {}) };
    });
    const more = list.length - lines.length;
    if (more > 0) lines.push({ kind, note: `and ${more} more, in commit ${commit}`, ...(documents[0] ? { source: documents[0] } : {}) });
    return lines;
  };
  const summary = (v: VaultPage | null) => (v?.parsed.ok ? (generatedSummary(v.parsed.frontmatter)?.text ?? null) : null);
  const said = summary(p.night);
  return [
    ...documents.flatMap((label): ReviewEvidence[] => [
      ...(p.was ? [{ kind: "source-changed", note: `Its document ${label} changed.`, source: label }] : []),
      { kind: "source", note: `The whole text is in the wiki's history: commit ${commit} took it out again.`, source: label },
    ]),
    ...tell("nightly-proposal", facts.added),
    ...tell("nightly-removes", facts.removed),
    ...(said && said !== summary(p.was) ? [{ kind: "nightly-proposal", note: `Summary: ${said}` }] : []),
  ];
}

/** What every item of the night is raised with. */
interface AskContext {
  vault: string;
  /** Null for an item that is no business of this night: it never keeps a held one from being merged. */
  runId: string | null;
  at: string;
  /** The nights still held on a branch of their own: what an item says of one still holds. */
  held: ReadonlySet<string>;
}

/**
 * Raise `item`, or bring the one already waiting for its page and reason up
 * to date (`old`: one raised under a key that named a night's branch, as they
 * all once were). One a person dismissed stays dismissed unless the night has
 * another answer, or a document brings something it did not say. One dismissed
 * under an old key did not list all a night wrote, so there the rule, or the
 * documents and answers it named, is the problem: it answers the first night,
 * takes what that one wrote, and is held to it from then on. True when a new
 * item was raised.
 */
function ask(ctx: AskContext, item: Omit<NewReviewItem, "runId" | "evidence"> & { evidence: ReviewEvidence[] }, old: (earlier: ReviewItem) => boolean): boolean {
  const reads = (a = "", b = "") => claimTextKey(a) === claimTextKey(b);
  const asOld = (w: ReviewItem) => w.pages.length === 1 && w.pages[0] === item.pages?.[0] && w.claimId === (item.claimId ?? null) && old(w);
  const answersIn = (d: ReviewItem) => (item.candidates ?? []).every((c) => d.candidates.some((x) => reads(x.text, c.text)));
  // Only the item about a whole verified page named its documents; the others named the rule, or the claim and its answers.
  const documentsIn = (d: ReviewItem) => item.kind === "lint" || !!item.claimId || item.evidence.every((e) => e.kind !== "source-changed" || d.evidence.some((x) => x.kind === e.kind && x.source === e.source));
  // A document it named, and each fact from it; which commit holds the text is another one every time.
  const saidIn = (d: ReviewItem) => (line: ReviewEvidence) =>
    !line.source || d.evidence.some((e) => e.kind === line.kind && e.source === line.source && (!line.kind.startsWith("nightly-") || reads(e.note, line.note)));
  return addReviewItem(
    ctx.vault,
    {
      ...item,
      runId: ctx.runId,
      waitingAs: asOld,
      carry: (line) => !!line.source && (line.kind === "lint" || line.kind === "gate" ? ctx.held.has(line.source) : true),
      keepDismissed: (d) => item.evidence.every(saidIn(d)) && answersIn(d),
      dismissedAs: (d) => asOld(d) && answersIn(d) && documentsIn(d),
    },
    ctx.at,
  ).created;
}

const ofABranch = (line: ReviewEvidence) => !!line.source?.startsWith(DREAM_BRANCH_PREFIX);

/** One item per page and rule, whichever night finds it. */
function lintItem(ctx: AskContext, page: string, rule: LintRule, note: string, wrote: ReviewEvidence[] = []): boolean {
  return ask(ctx, { kind: "lint", pages: [page], evidence: [{ kind: "lint", verdict: rule, note, page }, ...wrote], dedupeKey: `lint:${rule}:${page}` }, (w) =>
    w.evidence.some((e) => e.kind === "lint" && e.verdict === rule && ofABranch(e)),
  );
}

/**
 * The gate's question about one verified page: an item per verified claim the
 * night changed or removed — keeping the night's answer verifies it on the
 * page — else (and for a page it deleted) ONE about the page. Each says what
 * the night would have written.
 */
function touchItems(ctx: AskContext, page: string, t: VerifiedTouch, night: string, wrote: ReviewEvidence[]): number {
  const old = (w: ReviewItem) => w.evidence.some((e) => e.kind === "gate" && ofABranch(e));
  const gate = (did: string, take: string): ReviewEvidence[] => [
    { kind: "gate", note: `The night of ${night} would have ${did}. The page stays as it was verified; what the night would have written is listed here. ${take} Dismiss this to leave the page as it is.` },
    ...wrote,
  ];
  if (t.claims.length === 0 || t.deleted) {
    const evidence = gate(`${t.deleted ? "deleted" : "changed"} this verified page`, t.deleted ? "To take it, delete the page." : "To take it, edit the page, or add the new facts to it and verify them.");
    return ask(ctx, { kind: "verified-touch", pages: [page], evidence, dedupeKey: `touch:${page}` }, old) ? 1 : 0;
  }
  return t.claims.filter((c) =>
    ask(
      ctx,
      {
        kind: "verified-touch",
        claimId: c.claimId,
        pages: [page],
        candidates: [
          { text: c.before, page, claimId: c.claimId, evidence: [{ kind: "verified-claim", page }] },
          ...(c.after ? [{ text: c.after, page, evidence: [{ kind: "nightly-proposal" }] }] : []),
        ],
        // An item that waits takes tonight's answer as its last candidate while it has room, so it is said here too.
        evidence: [
          ...gate(`${c.after ? "changed" : "removed"} this verified fact`, c.after ? "To take it, keep the night's answer, or write it as your own when it is not among the answers." : "To take it, remove the fact from its page."),
          ...(c.after ? [{ kind: "nightly-proposal", note: c.after }] : []),
        ],
        dedupeKey: `touch:${c.claimId}`,
      },
      old,
    ),
  ).length;
}

/** The most items one night raises about errors `main` had before it; the Checks list them all. */
const MAX_OLD_ERROR_ITEMS = 20;

/** Raise what the put-back leaves to a person, and close what it makes void. `main` is every page main has now. Answers how many new items wait. */
function settlePutBack(ctx: AskContext & { runId: string }, plan: PutBackPlan, main: readonly VaultPage[], night: string, commit: string, documents: ReadonlyMap<string, string[]>, notes: string[]): number {
  let raised = 0;
  const { vault, runId, at } = ctx;
  const leftBy = new Map<string, LintFinding[]>();
  for (const f of plan.left) leftBy.set(`${f.rule}\n${f.path}`, [...(leftBy.get(`${f.rule}\n${f.path}`) ?? []), f]);
  const words = (messages: readonly string[]) => `${messages[0]}${messages.length > 1 ? ` (and ${messages.length - 1} more)` : ""}`.slice(0, 200);
  for (const p of plan.pages) {
    const wrote = nightWrote(p, documents.get(p.path) ?? [], commit);
    if (p.touch) {
      raised += touchItems(ctx, p.path, p.touch, night, [...wrote, ...[...p.rules].map(([rule, messages]) => ({ kind: "lint", verdict: rule, note: `It also broke this rule: ${words(messages)}.` }))]);
      continue;
    }
    for (const [rule, messages] of p.rules) {
      const already = leftBy.delete(`${rule}\n${p.path}`);
      const what = p.was
        ? `The page stays as it was; what the night would have written is listed here. To take it, edit the page${already ? "; it breaks the rule already, so no night can change it until it is put right" : " and keep to the rule"}.`
        : "The new page was left out; what it would have said is listed here. To take it, add the page yourself, or its facts to another one.";
      if (lintItem(ctx, p.path, rule, `What the night of ${night} wrote broke this rule: ${words(messages)}. ${what}`, wrote)) raised++;
    }
  }

  // Errors `main` had on pages the night leaves as they were: nothing to put back, and no reason to hold anything.
  let old = 0;
  for (const [f, ...more] of leftBy.values()) {
    if (old >= MAX_OLD_ERROR_ITEMS) break;
    if (lintItem({ ...ctx, runId: null }, f.path, f.rule, `The page breaks this rule as it stands: ${words([f, ...more].map((x) => x.message))}. It holds no night. To settle it, edit the page.`)) old++;
  }
  if (leftBy.size > 0) notes.push(`${new Set([...leftBy.values()].map(([f]) => f.path)).size} page(s) broke a rule before this night; that does not hold it. Review asks about them, at most ${MAX_OLD_ERROR_ITEMS} new ones a night, and the Checks list them all.`);
  raised += old;
  if (plan.pages.length === 0) return raised;

  const shown = plan.pages.slice(0, 5).map((p) => `${p.path} (${p.touch ? "verified" : [...p.rules.keys()].join(", ")})`).join(", ");
  notes.push(`${plan.pages.length} page(s) went back to what they were, so that the rest of the night can merge: ${shown}${plan.pages.length > 5 ? ` and ${plan.pages.length - 5} more` : ""}. Review says what the night would have written there, unless that was dismissed before.`);
  try {
    // A retirement and a contradiction only a put-back version stands for are not true of the wiki.
    takeBackRetired(vault, plan.undone, at);
    const key = (id: string, text: string) => `${id}\n${claimTextKey(text)}`;
    const wrote = collectClaims({ pages: plan.pages.flatMap((p) => (p.night ? [p.night] : [])) });
    const ids = new Set(wrote.map((c) => c.id));
    // Main may say it by now though the night's branch does not: what a person wrote while it ran is a question still.
    const stands = new Set(collectClaims({ pages: [...plan.result, ...main].filter((p) => p.parsed.ok && p.parsed.frontmatter.claims.some((c) => ids.has(c.id))) }).map((c) => key(c.id, c.text)));
    const gone = new Set(wrote.map((c) => key(c.id, c.text)).filter((k) => !stands.has(k)));
    raised -= closeRunContradictions(vault, runId, (side) => !!side.claimId && gone.has(key(side.claimId, side.text)), "auto: the page that said this went back to what it was before the night", at);
  } catch (err) {
    notes.push(`What the put-back pages left in the review queue and the ledger could not be cleared: ${err instanceof Error ? err.message.slice(0, 160) : "error"}.`);
  }
  return raised;
}

/** The documents tonight's import wrote each page from, by page. Empty when it did not run or its rows cannot be read. */
function ingestDocuments(vault: string, ingest: NightlySummary["ingest"]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  if (!("jobId" in ingest)) return out;
  try {
    for (const row of readFiles(vault, ingest.jobId)) {
      if (row.status !== "done") continue;
      for (const page of row.pages) out.set(page, [...(out.get(page) ?? []), row.label]);
    }
  } catch {
    // The item still names the page; the documents are a courtesy.
  }
  return out;
}

/**
 * Merge `branch` into `main` under the vault's lock: fast-forward when
 * possible, else one merge commit; refused (and put back) on a conflict or a
 * blocking lint finding in the result. Answers the merge commit and the pages
 * it changed, or a reason it did not.
 */
async function mergeIntoMain(
  vault: string,
  branch: string,
): Promise<{ ok: true; commit: string; changed: string[] } | { ok: false; reason: string }> {
  return withVaultLock(vault, async () => {
    // A "## Related" block memory-wiki wrote into a page is not a change of the owner's to protect.
    await restorePluginOnlyEdits(vault);
    const status = await git(vault, ["status", "--porcelain", "--untracked-files=no"]);
    if (status.stdout.trim() !== "") return { ok: false, reason: "the vault had uncommitted changes" };
    const before = (await git(vault, ["rev-parse", "HEAD"])).stdout.trim();
    const merged = await git(vault, ["merge", "--no-edit", "-m", `nightly: merge ${branch}`, branch], { allowFail: true, timeoutMs: 120_000 });
    if (merged.code !== 0) {
      await git(vault, ["merge", "--abort"], { allowFail: true });
      await git(vault, ["reset", "--quiet", "--hard", before], { allowFail: true });
      return { ok: false, reason: "the branch no longer merges cleanly with main" };
    }
    const after = (await git(vault, ["rev-parse", "HEAD"])).stdout.trim();
    const changed = await changedPaths(vault, before, after);
    const scope = changed.filter(isKnowledgePage);
    const report = lintVault(await readVaultSnapshot(vault), { scope, ledgerRetired: ledger(vault) });
    const blocking = report.findings.filter((f) => f.blocksCommit);
    if (blocking.length > 0) {
      await git(vault, ["reset", "--quiet", "--hard", before]);
      return { ok: false, reason: `the merged result breaks a rule (${blocking.map((f) => f.rule).join(", ")})` };
    }
    await git(vault, ["branch", "-D", branch], { allowFail: true });
    return { ok: true, commit: after, changed };
  });
}

function emptySummary(): NightlySummary {
  return {
    branch: null,
    base: null,
    merged: false,
    mergeCommit: null,
    commits: 0,
    changed: [],
    changedCount: 0,
    ingest: { skipped: "not_run" },
    lint: { errors: 0, warnings: 0, checked: 0 },
    contradictions: {
      claims: 0,
      queried: 0,
      embedded: 0,
      pairs: 0,
      judged: 0,
      calls: 0,
      failedBatches: 0,
      capped: 0,
      deferredPairs: 0,
      carried: 0,
      deferredClaims: 0,
      complete: false,
      usdEstimate: 0,
      skipped: "not_run",
      allowance: null,
      findings: 0,
    },
    structure: { skipped: "not_run" },
    summaries: { skipped: "not_run" },
    gate: { touched: [] },
    putBack: [],
    settled: { checked: 0, settled: 0, byReason: {}, open: 0, costUsd: 0, commits: [], skipped: "not_run" },
    mergedPages: 0,
    assistant: { sent: 0, skipped: "not_run" },
    people: null,
    golden: { skipped: "not_run" },
    allowance: null,
    reviewItems: { raised: 0 },
    held: [],
    notes: [],
  };
}

/**
 * Record that a spent ClawBox AI allowance stopped `step`: the step joins
 * `summary.allowance`, and — unless `waits` is null because the step wrote
 * its own — a note says "ClawBox AI allowance spent, frees up at …" and what
 * waits.
 */
function allowanceSpent(summary: NightlySummary, step: string, stop: AllowanceStop, now: Date, waits: string | null): void {
  const prior = summary.allowance;
  const later = !prior || (stop.resetAt !== null && (prior.resetAt === null || Date.parse(stop.resetAt) > Date.parse(prior.resetAt)));
  summary.allowance = {
    kind: later ? stop.kind : prior.kind,
    resetAt: later ? stop.resetAt : prior.resetAt,
    steps: [...(prior?.steps ?? []), step],
  };
  if (waits !== null) summary.notes.push(`The ${step} step stopped: ${allowanceSpentText(stop, { now: now.getTime() })}. ${waits}`);
}

async function runSteps(run: RunRecord, summary: NightlySummary, deps: NightlyDeps, vault: string): Promise<RunStatus> {
  const now = deps.now ?? (() => new Date());
  const settings = deps.settings ?? readSettings();
  const rates = deps.rates ?? effectiveCostRates();
  const notes = summary.notes;
  const online = await (deps.online ?? flashAvailable)().catch(() => false);
  if (!online) {
    notes.push(
      (await flashUnavailableReason().catch(() => null)) === "no_anthropic_key"
        ? "Prime Radiant is set to write with an Anthropic API key and none is saved on this box; the ingest and the contradiction judge were skipped."
        : "No model can write from this box (ClawBox AI or a model of its own); the ingest and the contradiction judge were skipped.",
    );
  }

  // Once per vault, before the branch is cut: what memory-wiki wrote into main goes first.
  try {
    const repair = await repairPluginWritesOnce(vault, now);
    if (repair.cleaned.length + repair.removed.length > 0) {
      notes.push(`memory-wiki's generated blocks and files were taken out of the vault (${repair.cleaned.length} page(s), ${repair.removed.length} file(s)).`);
    }
  } catch (err) {
    notes.push(`memory-wiki's generated files could not be taken out of the vault: ${err instanceof Error ? err.message.slice(0, 160) : "error"}.`);
  }
  // Every night, before the branch is cut: a page memory-wiki wrote in its own format becomes a Prime Radiant page.
  try {
    const adopt = await adoptPluginPages(vault, now);
    if (adopt.adopted.length > 0) notes.push(`${adopt.adopted.length} page(s) memory-wiki wrote in its own format were made Prime Radiant pages.`);
  } catch (err) {
    notes.push(`The pages memory-wiki wrote in its own format could not be converted: ${err instanceof Error ? err.message.slice(0, 160) : "error"}.`);
  }

  // An undo whose questions did not open again then.
  try {
    const opened = await reopenUndone(vault);
    if (opened > 0) notes.push(`${opened} contradiction(s) of a change that was undone opened again.`);
  } catch (err) {
    notes.push(`The contradictions of an undone change could not be opened again: ${err instanceof Error ? err.message.slice(0, 160) : "error"}.`);
  }

  let ledgerBefore: ReadonlySet<string> | null = null;
  try {
    ledgerBefore = new Set(readRetiredLedger(vault));
  } catch {
    // Unread: no retirement of tonight's is taken back.
  }
  const branch = await dreamBranchName(vault, now());
  const wt = worktreePath(vault);
  const base = await withVaultLock(vault, async () => {
    await removeWorktree(vault, wt);
    const head = (await git(vault, ["rev-parse", VAULT_MAIN_BRANCH])).stdout.trim();
    await git(vault, ["branch", branch, head]);
    await git(vault, ["worktree", "add", "--quiet", wt, branch]);
    return head;
  });
  summary.branch = branch;
  summary.base = base;
  run.branch = branch;
  saveRun(vault, run);

  try {
    // 2. ingest into the branch
    if (!online) summary.ingest = { skipped: "offline" };
    else if (settings.ingest.folders.length === 0) summary.ingest = { skipped: "no_folders" };
    else {
      const folders = await resolveFolders(settings.ingest.folders, notes);
      if (folders.length === 0) summary.ingest = { skipped: "no_folders" };
      else {
        try {
          // A verified page whose document changed is written on the branch, its verifications kept: the gate (6) puts it back and asks.
          const job = await startIngest({ kind: "folders", folders }, { vault: wt, client: deps.client, costRates: rates, verifiedPages: "update" });
          await ingestFinished(job.id);
          const done = getIngestJob(job.id, vault) ?? job;
          summary.ingest = { jobId: done.id, status: done.status, pages: done.pages, failed: done.failed };
          if (done.allowance) {
            summary.ingest = { ...summary.ingest, stopped: ALLOWANCE_SPENT, queued: done.queued };
            allowanceSpent(summary, "ingest", done.allowance, now(), `${done.queued} document(s) wait for the next night.`);
          }
        } catch (err) {
          summary.ingest = { skipped: err instanceof IngestBusyError ? "busy" : "failed" };
          if (!(err instanceof IngestBusyError)) notes.push(`The nightly ingest failed: ${err instanceof Error ? err.message.slice(0, 160) : "error"}.`);
        }
      }
    }

    // What the branch changed so far (tonight's ingest): pages the contradiction pass compares anyway.
    let changed = await changedPages(wt, VAULT_MAIN_BRANCH, "HEAD");
    const compared = (await git(wt, ["rev-parse", "HEAD"])).stdout.trim();
    const snapshot = await readVaultSnapshot(wt);

    // 3. contradictions
    if (!settings.contradictions.enabled) summary.contradictions.skipped = "disabled";
    else if (!online) summary.contradictions.skipped = "offline";
    else {
      // Every claim until one pass has compared them all and judged every pair:
      // a night that merely finished (offline, a judge that failed) does not count.
      // After that, every page changed since the last finished comparison — not
      // only the branch's: a page added by day went straight to main.
      // Claims an earlier pass left unjudged are added to a scoped pass by the pass itself.
      const firstNight = !fullComparisonDone(vault);
      const scope = firstNight ? null : await pagesSinceComparison(vault, wt);
      const byDay = scope ? scope.filter((p) => !changed.includes(p)).length : 0;
      if (byDay > 0) notes.push(`${byDay} page(s) changed since the last comparison outside this night's branch were compared too.`);
      const pass = await runContradictionPass(snapshot, {
        stateVault: vault,
        scope,
        comparedThrough: compared,
        runId: run.id,
        client: deps.client,
        embedder: deps.embedder,
        rates,
        now,
        parallel: settings.ingest.parallel,
      });
      summary.contradictions = {
        claims: pass.claims,
        queried: pass.queried,
        embedded: pass.embedded,
        pairs: pass.pairs,
        judged: pass.judged,
        calls: pass.calls,
        failedBatches: pass.failedBatches,
        capped: pass.capped,
        deferredPairs: pass.deferredPairs,
        carried: pass.carried,
        deferredClaims: pass.deferredClaims,
        complete: pass.complete,
        usdEstimate: pass.usdEstimate,
        skipped: pass.skipped,
        allowance: pass.allowance,
        findings: pass.findings.length,
      };
      summary.reviewItems.raised += pass.reviewItems.length;
      notes.push(...pass.notes);
      // The pass's own note says it, with what waits.
      if (pass.allowance) allowanceSpent(summary, "contradictions", pass.allowance, now(), null);
      run.usdEstimate += pass.usdEstimate;
    }

    // 3b. open contradiction items about two different things are closed, each with a reason; one with an owner-verified
    // side stays a person's question. One document said twice, or an old value: the settle step's (7b), with its proof.
    try {
      const re = rejudgeOpenContradictions(vault, snapshot, { now, apartOnly: true });
      if (re.closed > 0) {
        const why = Object.entries(re.byFamily)
          .map(([family, n]) => `${family} ${n}`)
          .join(", ");
        notes.push(`${re.closed} open contradiction item(s) were closed: ${why}.`);
      }
    } catch (err) {
      notes.push(`The open contradiction items could not be re-checked: ${err instanceof Error ? err.message.slice(0, 160) : "error"}.`);
    }

    // 4. structure: hubs, the root, enrichment and the register, on the branch
    if (!settings.structure.enabled) summary.structure = { skipped: "disabled" };
    else {
      try {
        const s = await runStructure(
          await readVaultSnapshot(wt),
          async (message, fn) => ({ commit: (await vaultOperation(message, fn, { vault: wt, now: now() })).commit }),
          { stateVault: vault, settings, rates, client: deps.client, online, runId: run.id, now },
        );
        summary.structure = {
          leaves: s.leaves,
          leavesInHubs: s.leavesInHubs,
          recordHubs: s.recordHubs,
          counterpartyHubs: s.counterpartyHubs,
          domainHubs: s.domainHubs,
          root: s.root,
          entitiesEnriched: s.entitiesEnriched,
          claimsAdded: s.claimsAdded,
          decisions: s.decisions,
          registerPages: s.registerPages,
          skippedVerified: s.skippedVerified,
          linksMedianBefore: s.linksMedianBefore,
          linksMedianAfter: s.linksMedianAfter,
          written: s.written,
          created: s.created,
          model: s.model,
        };
        run.usdEstimate += s.model.usdEstimate;
        if (s.model.allowance) allowanceSpent(summary, "structure", s.model.allowance, now(), "The record types it did not ask wait for the next night; the rest of the pass was written.");
        if (s.written > 0) notes.push(`The structure pass wrote ${s.written} page(s): ${s.recordHubs} record hub(s), ${s.domainHubs} domain hub(s), ${s.entitiesEnriched} enriched entit${s.entitiesEnriched === 1 ? "y" : "ies"}.`);
      } catch (err) {
        summary.structure = { skipped: "failed" };
        notes.push(`The structure pass could not be saved: ${err instanceof Error ? err.message.slice(0, 160) : "error"}.`);
      }
    }
    // 4b. summaries: every node's summary from its connections and sources, on the branch (after the structure pass, whose hubs and enrichment it reads);
    // a page whose summary the lint refuses is left out (`refused`), only a failed commit fails the step
    if (!settings.summaries.enabled) summary.summaries = { skipped: "disabled" };
    else {
      try {
        const s = await runSummaries(
          await readVaultSnapshot(wt),
          async (message, fn) => ({ commit: (await vaultOperation(message, fn, { vault: wt, now: now() })).commit }),
          { stateVault: vault, settings, rates, client: deps.client, online, runId: run.id, now },
        );
        summary.summaries = {
          planned: s.planned,
          written: s.written,
          byModel: s.byModel,
          byFacts: s.byFacts,
          waiting: s.waiting,
          unchanged: s.unchanged,
          rejected: s.rejected,
          rejectedPages: s.rejectedPages,
          refused: s.refused.slice(0, MAX_SUMMARY_PATHS),
          skippedVerified: s.skippedVerified,
          keptPerson: s.keptPerson,
          model: s.model,
          mergeSuggestions: s.mergeGroups,
          domainMismatches: s.domainMismatches.length,
        };
        run.usdEstimate += s.model.usdEstimate;
        if (s.model.allowance) allowanceSpent(summary, "summaries", s.model.allowance, now(), "The pages it did not reach got their facts' summary or kept theirs, and wait for the model the next night.");
        if (s.written > 0) notes.push(`The summaries pass wrote ${s.written} summar${s.written === 1 ? "y" : "ies"} (${s.byModel} by the model, ${s.byFacts} from facts).`);
        if (s.refused.length > 0) {
          const shown = s.refused.slice(0, 5).map((r) => `${r.path} (${r.reason})`).join(", ");
          const more = s.refused.length > 5 ? ` and ${s.refused.length - 5} more` : "";
          notes.push(`The lint refused the new summary of ${s.refused.length} page${s.refused.length === 1 ? "" : "s"}, each left as it was: ${shown}${more}.`);
        }
        if (s.mergeGroups > 0) notes.push(`${s.mergeGroups} duplicate entit${s.mergeGroups === 1 ? "y looks" : "ies look"} worth merging (the Checks tab lists them as duplicate-entity warnings, each naming the page to merge into).`);
      } catch (err) {
        summary.summaries = { skipped: "failed" };
        notes.push(`The summaries pass could not be saved: ${err instanceof Error ? err.message.slice(0, 160) : "error"}.`);
      }
    }
    if (summary.ingest && "jobId" in summary.ingest) {
      const job = getIngestJob(summary.ingest.jobId, vault);
      if (job) run.usdEstimate += job.usdEstimate;
    }

    // 5. lint everything the branch changed — after every step that commits to it; 6. the gate; 6b. what may not land goes back
    const finalChanged = await changedPages(wt, VAULT_MAIN_BRANCH, "HEAD");
    const touches = await verifiedTouches(vault, VAULT_MAIN_BRANCH, branch);
    summary.gate.touched = touches.map((t) => t.path);
    const plan = await planPutBack(vault, wt, base, finalChanged, touches, { ledgerBefore, domains: settings.domains.map((d) => d.name), now: now() });
    summary.lint = plan.lint;
    summary.putBack = plan.pages.map((p) => (p.touch ? { path: p.path, reason: "verified" } : { path: p.path, reason: "lint", rule: [...p.rules.keys()][0] }));
    const commit = plan.pages.length > 0 ? ((await putPagesBack(wt, base, plan.pages)) ?? "").slice(0, 12) : "";
    const nights = (await git(vault, ["for-each-ref", "--format=%(refname:short)", `refs/heads/${DREAM_BRANCH_PREFIX}`])).stdout.split("\n");
    const ctx = { vault, runId: run.id, at: now().toISOString(), held: new Set(nights.filter((name) => name !== "" && name !== branch)) };
    const documents = plan.pages.length > 0 ? ingestDocuments(vault, summary.ingest) : new Map<string, string[]>();
    const main = plan.pages.length > 0 ? (await readVaultSnapshot(vault)).pages : [];
    summary.reviewItems.raised += settlePutBack(ctx, plan, main, localDate(now()), commit, documents, notes);

    changed = await changedPaths(vault, VAULT_MAIN_BRANCH, branch);
    summary.changedCount = changed.length;
    summary.changed = changed.slice(0, MAX_SUMMARY_PATHS);
    summary.commits = Number((await git(vault, ["rev-list", "--count", `${VAULT_MAIN_BRANCH}..${branch}`])).stdout.trim()) || 0;
    if (summary.commits === 0) {
      await removeWorktree(vault, wt);
      await git(vault, ["branch", "-D", branch], { allowFail: true });
      summary.branch = null;
      run.branch = null;
      return "nothing";
    }

    // 7. merge
    await removeWorktree(vault, wt);
    const merged = await mergeIntoMain(vault, branch);
    if (!merged.ok) {
      summary.held.push("merge");
      notes.push(`The night was not merged: ${merged.reason}.`);
      return "held";
    }
    summary.merged = true;
    summary.mergeCommit = merged.commit;
    summary.mergedPages = merged.changed.filter(isKnowledgePage).length;
    await notifyVaultChanged(merged.changed);
    return "merged";
  } finally {
    await removeWorktree(vault, wt).catch(() => undefined);
  }
}

/**
 * The clear contradictions, settled on `main` as the night left it
 * (auto-settle.ts). Only after a night that merged or had nothing to merge.
 * Never throws.
 */
async function settleStep(run: RunRecord, summary: NightlySummary, deps: NightlyDeps, vault: string): Promise<void> {
  const settings = (deps.settings ?? readSettings()).settle;
  if (!settings.enabled) {
    summary.settled.skipped = "disabled";
    return;
  }
  const now = deps.now ?? (() => new Date());
  try {
    const online = await (deps.online ?? flashAvailable)().catch(() => false);
    const s = await settleContradictions(vault, await readVaultSnapshot(vault), { settings, rates: deps.rates ?? effectiveCostRates(), client: deps.client, online, runId: run.id, now });
    summary.settled = { checked: s.checked, settled: s.settled, byReason: s.byReason, open: s.open, costUsd: s.costUsd, commits: s.commits };
    summary.notes.push(...s.notes);
    if (s.allowance) allowanceSpent(summary, "settle", s.allowance, now(), `${s.waiting} contradiction(s) wait for the next night.`);
    run.usdEstimate += s.costUsd;
  } catch (err) {
    summary.settled.skipped = "failed";
    summary.notes.push(`The contradictions could not be settled: ${err instanceof Error ? err.message.slice(0, 160) : "error"}.`);
  }
}

/**
 * What is still open goes to the box's assistant, a small batch once a night,
 * and what only people can answer is counted (assistant-batch.ts). Under the
 * settle step's switch, after it, on `main` as it left it. Never throws.
 */
async function assistantStep(run: RunRecord, summary: NightlySummary, deps: NightlyDeps, vault: string): Promise<void> {
  const settings = (deps.settings ?? readSettings()).settle;
  const now = (deps.now ?? (() => new Date()))();
  if (!settings.enabled) {
    summary.assistant.skipped = "disabled";
    return;
  }
  try {
    summary.assistant = await sendAssistantBatch(vault, await readVaultSnapshot(vault), {
      limit: settings.assistantItems,
      ask: deps.askAssistant,
      runId: run.id,
      now,
      sameDay: (a, b) => localDate(a) === localDate(b),
    });
    if (summary.assistant.skipped === "unreachable") summary.notes.push("The assistant could not be reached: no question was put to it, and the next night tries again.");
  } catch (err) {
    summary.assistant.skipped = "failed";
    summary.notes.push(`The open questions could not be put to the assistant: ${err instanceof Error ? err.message.slice(0, 160) : "error"}.`);
  }
}

/** The longest the golden step may take; past it the questions not judged yet wait for the next night. */
const GOLDEN_STEP_MS = 20 * 60_000;

/**
 * Memory Shard's index of the vault, when it is there; else no hits (the claims' words alone answer).
 * Strict: an index that is there but cannot be searched (the embedder is down) throws, so the question is recorded as search-failed.
 */
async function shardSearch(vault: string, question: string, signal?: AbortSignal): Promise<readonly GoldenHit[]> {
  const { searchPrimeRadiant, vaultIndexingAllowed } = await import("./shard-index");
  if (!(await vaultIndexingAllowed(vault))) return [];
  return searchPrimeRadiant(question, 8, signal, vault, { strict: true });
}

/** 8. the golden questions, against `main` as the night left it. Never throws. */
async function goldenStep(run: RunRecord, summary: NightlySummary, deps: NightlyDeps, vault: string): Promise<void> {
  const settings = deps.settings ?? readSettings();
  if (!settings.golden.enabled) {
    summary.golden = { skipped: "disabled" };
    return;
  }
  try {
    const online = await (deps.online ?? flashAvailable)().catch(() => false);
    const g = await runGoldenScore({
      vault,
      runId: run.id,
      client: deps.client,
      rates: deps.rates ?? effectiveCostRates(),
      now: deps.now,
      maxQuestions: settings.golden.maxQuestions,
      online,
      search: deps.goldenSearch ?? ((q, signal) => shardSearch(vault, q, signal)),
      // A model that hangs must not keep the night (and the busy flag every manual run waits on) for hours.
      signal: AbortSignal.timeout(GOLDEN_STEP_MS),
    });
    summary.golden = g.skipped
      ? { skipped: g.skipped }
      : { scoreId: g.scoreId, tally: g.tally, capped: g.capped, calls: g.calls, usdEstimate: g.usdEstimate, regressions: g.regressions, allowance: g.allowance };
    summary.reviewItems.raised += g.reviewItems.length;
    summary.notes.push(...g.notes);
    // The check's own note says it, with what waits.
    if (g.allowance) allowanceSpent(summary, "golden", g.allowance, (deps.now ?? (() => new Date()))(), null);
    if (g.capped > 0) summary.notes.push(`${g.capped} golden question(s) were left for the next nights (the cap is ${settings.golden.maxQuestions} a night).`);
    run.usdEstimate += g.usdEstimate;
  } catch (err) {
    summary.golden = { skipped: "failed" };
    summary.notes.push(`The golden questions could not be checked: ${err instanceof Error ? err.message.slice(0, 160) : "error"}.`);
  }
}

async function execute(run: RunRecord, deps: NightlyDeps, vault: string): Promise<RunRecord> {
  const now = deps.now ?? (() => new Date());
  const summary = emptySummary();
  try {
    run.status = await runSteps(run, summary, deps, vault);
  } catch (err) {
    run.status = "failed";
    summary.notes.push(`The pass stopped: ${err instanceof Error ? err.message.slice(0, 200) : "error"}.`);
    console.warn("[prime-radiant] nightly pass failed:", err instanceof Error ? err.message : err);
  }
  if (run.status === "merged" || run.status === "nothing") {
    await settleStep(run, summary, deps, vault);
    await assistantStep(run, summary, deps, vault);
  }
  try {
    if (run.status !== "failed") summary.people = { waiting: itemsForPeople(vault, now()).length };
  } catch {
    /* the card says nothing of it */
  }
  if (run.status !== "failed") await goldenStep(run, summary, deps, vault);
  run.finishedAt = now().toISOString();
  run.usdEstimate = Math.round(run.usdEstimate * 1e6) / 1e6;
  run.summary = summary as unknown as Record<string, unknown>;
  try {
    saveRun(vault, run);
  } catch (err) {
    console.warn("[prime-radiant] nightly run could not be saved:", err instanceof Error ? err.message : err);
  }
  return run;
}

/**
 * Start a nightly pass and answer its record at once; the work runs on.
 * Throws {@link NightlyBusyError} while one runs, {@link NightlyNotReadyError}
 * when the vault does not exist yet.
 */
export async function startNightly(trigger: RunTrigger, deps: NightlyDeps = {}): Promise<{ run: RunRecord; done: Promise<RunRecord> }> {
  if (store.running) throw new NightlyBusyError(store.running.id);
  const vault = deps.vault ?? vaultDir();
  const now = deps.now ?? (() => new Date());
  const run: RunRecord = {
    id: newRunId(),
    kind: "nightly",
    branch: null,
    status: "running",
    trigger,
    startedAt: now().toISOString(),
    finishedAt: null,
    usdEstimate: 0,
    summary: null,
  };
  // Claimed before the first await, so two starts that arrive together cannot both pass.
  let release!: (r: RunRecord) => void;
  const claim = { id: run.id, done: new Promise<RunRecord>((resolve) => (release = resolve)) };
  store.running = claim;
  if (!(await vaultInitialised(vault).catch(() => false))) {
    store.running = null;
    release({ ...run, status: "skipped" });
    throw new NightlyNotReadyError();
  }
  const done = (async () => {
    settleOrphanRuns(vault, new Set([run.id]), run.startedAt);
    insertRun(vault, run);
    return execute(run, deps, vault);
  })()
    .catch((err) => {
      console.warn("[prime-radiant] nightly pass could not start:", err instanceof Error ? err.message : err);
      return { ...run, status: "failed" as RunStatus, finishedAt: now().toISOString() };
    })
    .then((finished) => {
      release(finished);
      return finished;
    })
    .finally(() => {
      if (store.running === claim) store.running = null;
    });
  return { run: { ...run }, done };
}

/**
 * The scheduler's entry: run one pass to its end. Never throws; a vault that
 * does not exist yet, or a pass already running, is a skip.
 */
export async function runNightly(trigger: RunTrigger, deps: NightlyDeps = {}): Promise<RunRecord | null> {
  try {
    const { done } = await startNightly(trigger, deps);
    return await done;
  } catch (err) {
    if (err instanceof NightlyNotReadyError || err instanceof NightlyBusyError) return null;
    console.warn("[prime-radiant] nightly pass failed:", err instanceof Error ? err.message : err);
    return null;
  }
}

/** Recent passes, newest first (a pass a dead server left `running` reads `interrupted`). Never creates the database. */
export function listNightlyRuns(vault: string = vaultDir(), limit = 20): RunRecord[] {
  if (!stateDbExists(vault)) return [];
  try {
    settleOrphanRuns(vault, new Set(store.running ? [store.running.id] : []), new Date().toISOString());
    return listRuns(vault, limit);
  } catch {
    return [];
  }
}

export class HeldNightError extends Error {
  constructor(
    readonly code: "not_found" | "open_items" | "not_merged",
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "HeldNightError";
  }
}

/**
 * The owner merges a held night by hand, once every review item its pass
 * raised has been resolved (a resolved item IS the owner's answer, so the
 * gate's question has been asked and answered). The merge itself is the same
 * guarded merge the pass uses.
 */
export async function mergeHeldNight(branchInput: unknown, vault: string = vaultDir()): Promise<{ branch: string; commit: string; changed: string[] }> {
  const branch = safeDreamBranch(branchInput);
  if (!branch || !(await vaultInitialised(vault)) || !(await branchExists(vault, branch))) {
    throw new HeldNightError("not_found", "There is no such nightly branch.", 404);
  }
  if (store.running) throw new HeldNightError("not_merged", "A nightly pass is running; try again when it ends.", 409);
  const runs = listNightlyRuns(vault, 200).filter((r) => r.branch === branch);
  if (countWaitingForRuns(vault, runs.map((r) => r.id)) > 0) throw new HeldNightError("open_items", "Resolve this night's review items first.", 409);
  const merged = await mergeIntoMain(vault, branch);
  if (!merged.ok) throw new HeldNightError("not_merged", `The night was not merged: ${merged.reason}.`, 409);
  // An earlier night of the same day had the same branch name: what it merged stays its own.
  for (const r of runs.filter((x) => x.status !== "merged")) {
    r.summary = { ...(r.summary ?? {}), merged: true, mergeCommit: merged.commit, mergedByOwner: true, mergedPages: merged.changed.filter(isKnowledgePage).length };
    r.status = "merged";
    try {
      saveRun(vault, r);
    } catch {
      /* the merge itself is what counts */
    }
  }
  await notifyVaultChanged(merged.changed);
  return { branch, commit: merged.commit, changed: merged.changed };
}
