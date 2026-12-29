/**
 * What the `/setup-api/prime-radiant/*` routes answer from: status, the page
 * list, one page with its links, the lint report, and `initialise`. Routes
 * stay thin (auth, parameters, status codes); everything here is testable
 * without a request.
 *
 * The reads NEVER create anything: on a vault that does not exist yet, status
 * says `initialised: false`, the list and the lint are empty and a page is
 * absent. Only {@link initialise} (and a mutating `vaultOperation`) makes it.
 *
 * SERVER ONLY.
 */

import { processStore } from "@/lib/process-store";
import { buildLinkGraph, linkDensity, LINKS_PER_PAGE_TARGET, pathAliases, type LinkDensity } from "./links";
import { lintVault, type LintReport } from "./lint";
import { pageSummary } from "./frontmatter";
import { pageBlurb } from "./page-blurb";
import { generatedSummary } from "./summary-meta";
import { isPluginFormatFrontmatter } from "./plugin-files";
import { claimTextKey } from "./claims";
import { otherSources, rateClaim, ratingFacts, type ClaimRating } from "./rating";
import { hasVerification, ownerVerified, systemCheck, type PageFrontmatter, type SchemaError } from "./schema";
import { currentBranch, commitCount, headCommit, type CommitInfo } from "./git";
import { adoptPluginPages, repairPluginWritesOnce, type PluginRepairResult } from "./plugin-repair";
import { ensureMemoryWikiWiring, memoryWikiWiringStatus, type WiringPlan, type WiringResult } from "./plugin-wiring";
import { vaultDir, safePagePath, isKnowledgePage } from "./paths";
import { readSettings } from "./settings";
import { readRetiredLedger } from "./state-db";
import { readStaleClaims, type StaleClaimNote } from "./verify";
import { versionGroups, versionIndex, versionPages } from "./versions";
import { seedStarterPagesOnce, starterPagesDone } from "./starter-pages";
import {
  ensureVault,
  listEntry,
  readPage,
  readVaultSnapshot,
  vaultInitialised,
  type PageListEntry,
  type VaultSnapshot,
} from "./vault";

export interface PrimeRadiantStatus {
  /** False until `POST init` (or a first change) has made the vault. */
  initialised: boolean;
  vault: {
    path: string;
    pages: number;
    invalidPages: number;
    verifiedPages: number;
    claims: number;
    domains: string[];
    truncated: boolean;
  };
  git: { branch: string | null; head: CommitInfo | null; commits: number };
  plugin: WiringPlan;
  lint: { errors: number; warnings: number; ok: boolean };
  /** Meaningful links per content page (links.ts `linkDensity`): the median, and the target it should reach. */
  links: LinkDensity;
  /** Whether the one-time starter-pages decision was made (starter-pages.ts): the app asks init for it only while it was not. */
  starterPagesDone: boolean;
}

function ledger(vault: string): string[] {
  try {
    return readRetiredLedger(vault);
  } catch {
    return [];
  }
}

/** The configured domain names (settings `domains`): what `domain-mismatch` may suggest, as the summaries pass reads them. */
function configuredDomains(): string[] {
  return readSettings().domains.map((d) => d.name);
}

/** The stale notes owner-verified claims left (verify.ts); none when the state database cannot be read. */
function staleNotes(vault: string): StaleClaimNote[] {
  try {
    return readStaleClaims(vault);
  } catch {
    return [];
  }
}

/** Whether the starter-pages decision was made; false when the state database cannot be read. */
function starterDecided(vault: string): boolean {
  try {
    return starterPagesDone(vault);
  } catch {
    return false;
  }
}

/** The links metric per vault, with the vault fingerprint it was worked out for. */
const densityCache = processStore("prime-radiant:link-density", () => new Map<string, { key: string; value: LinkDensity }>());

/**
 * Status's links metric (links.ts `linkDensity`), kept until a page changes:
 * a status poll re-reads the snapshot, but builds the link graph again only
 * when the pages' count, paths, sizes or newest change time moved.
 */
export function statusLinkDensity(vault: string, snapshot: Pick<VaultSnapshot, "pages">): LinkDensity {
  let bytes = 0;
  let newest = 0;
  let paths = 0;
  for (const p of snapshot.pages) {
    bytes += p.bytes;
    if (p.mtimeMs > newest) newest = p.mtimeMs;
    for (let i = 0; i < p.path.length; i++) paths = (Math.imul(paths, 31) + p.path.charCodeAt(i)) | 0;
  }
  const key = `${snapshot.pages.length}|${bytes}|${newest}|${paths}`;
  const held = densityCache.get(vault);
  if (held && held.key === key) return held.value;
  const value = linkDensity(
    buildLinkGraph(
      snapshot.pages.flatMap((p) => (p.parsed.ok ? [{ path: p.path, title: p.parsed.frontmatter.title, aliases: pathAliases(p.parsed.frontmatter.aliases), body: p.parsed.body }] : [])),
      null,
    ),
  );
  densityCache.set(vault, { key, value });
  return value;
}

export async function getStatus(vault: string = vaultDir()): Promise<PrimeRadiantStatus> {
  if (!(await vaultInitialised(vault))) {
    return {
      initialised: false,
      vault: { path: vault, pages: 0, invalidPages: 0, verifiedPages: 0, claims: 0, domains: [], truncated: false },
      git: { branch: null, head: null, commits: 0 },
      plugin: await memoryWikiWiringStatus(vault),
      lint: { errors: 0, warnings: 0, ok: true },
      links: { pages: 0, median: 0, mean: 0, atTarget: 0, target: LINKS_PER_PAGE_TARGET },
      starterPagesDone: false,
    };
  }
  const snapshot = await readVaultSnapshot(vault);
  const valid = snapshot.pages.flatMap((p) => (p.parsed.ok ? [p.parsed.frontmatter] : []));
  const report = lintVault(snapshot, { ledgerRetired: ledger(vault), staleClaims: staleNotes(vault), domains: configuredDomains() });
  const [branch, head, commits, plugin] = await Promise.all([
    currentBranch(vault),
    headCommit(vault),
    commitCount(vault),
    memoryWikiWiringStatus(vault),
  ]);
  return {
    initialised: true,
    vault: {
      path: vault,
      pages: snapshot.pages.length,
      // A page memory-wiki wrote in its own format is converted on the next pass, not broken.
      invalidPages: snapshot.pages.filter((p) => !p.parsed.ok && !isPluginFormatFrontmatter(p.parsed.raw)).length,
      verifiedPages: valid.filter(hasVerification).length,
      claims: valid.reduce((n, fm) => n + fm.claims.length, 0),
      domains: [...new Set(valid.map((fm) => fm.domain))].sort(),
      truncated: snapshot.truncated,
    },
    git: { branch, head, commits },
    plugin,
    lint: { errors: report.errors, warnings: report.warnings, ok: report.ok },
    links: statusLinkDensity(vault, snapshot),
    starterPagesDone: starterDecided(vault),
  };
}

export interface PageFilter {
  type?: string;
  domain?: string;
  status?: string;
  /** Case-insensitive match on title or path. */
  q?: string;
  verified?: boolean;
  /** The page's owner, matched whole and case-insensitively. */
  owner?: string;
  offset?: number;
  limit?: number;
}

export const MAX_PAGE_LIST = 500;

export async function listPages(filter: PageFilter = {}, vault: string = vaultDir()): Promise<{ total: number; pages: PageListEntry[] }> {
  if (!(await vaultInitialised(vault))) return { total: 0, pages: [] };
  const snapshot = await readVaultSnapshot(vault);
  const q = filter.q?.trim().toLowerCase();
  const owner = filter.owner?.trim().toLowerCase();
  const all = snapshot.pages.map(listEntry).filter((e) => {
    if (filter.type && e.type !== filter.type) return false;
    if (filter.domain && e.domain !== filter.domain) return false;
    if (filter.status && e.status !== filter.status) return false;
    if (filter.verified !== undefined && e.verified !== filter.verified) return false;
    if (owner && (e.owner ?? "").toLowerCase() !== owner) return false;
    if (q && !e.path.toLowerCase().includes(q) && !(e.title ?? "").toLowerCase().includes(q)) return false;
    return true;
  });
  const offset = Math.max(0, filter.offset ?? 0);
  const limit = Math.min(MAX_PAGE_LIST, Math.max(1, filter.limit ?? 100));
  return { total: all.length, pages: all.slice(offset, offset + limit) };
}

export interface PageDetail {
  path: string;
  valid: boolean;
  frontmatter: PageFrontmatter | null;
  errors: SchemaError[] | null;
  body: string;
  summary: string | null;
  /** The summary the summaries pass wrote from the page's connections and sources (node-summary.ts), for the page header; null when it has none of ours. */
  nodeSummary: { text: string; method: "model" | "facts"; at: string } | null;
  verified: boolean;
  /** How well each claim is backed, by claim id (rating.ts): worked out now, never stored. */
  ratings: Record<string, ClaimRating>;
  /** The claims the night settled by itself, by claim id, with its reason (auto-settle.ts). Never a claim a person verified. */
  systemChecks: Record<string, { at: string; why: string }>;
  /** Pages that link here. */
  backlinks: string[];
  /** Pages this one links to. */
  links: string[];
  inIndex: boolean;
  lint: LintReport;
}

export async function getPage(rel: string, vault: string = vaultDir()): Promise<PageDetail | null> {
  const safe = safePagePath(rel);
  if (!safe || !isKnowledgePage(safe)) return null;
  if (!(await vaultInitialised(vault))) return null;
  const snapshot = await readVaultSnapshot(vault);
  const page = snapshot.pages.find((p) => p.path === safe);
  if (!page) return null;
  return pageDetail(snapshot, page.path, vault);
}

/** A page in a few sentences, for the Map's card (page-blurb.ts). */
export interface PageBlurb {
  path: string;
  /** Null when the page has no summary and no prose. */
  summary: string | null;
}

/** The Map card's summary of one page: reads that page alone, whatever the vault's size. */
export async function getPageBlurb(rel: string, vault: string = vaultDir()): Promise<PageBlurb | null> {
  const safe = safePagePath(rel);
  if (!safe || !isKnowledgePage(safe)) return null;
  if (!(await vaultInitialised(vault))) return null;
  const page = await readPage(safe, vault);
  if (!page) return null;
  return { path: page.path, summary: pageBlurb(page.parsed.ok ? page.parsed.frontmatter : null, page.parsed.body) };
}

/** What the page view says beside each claim: its rating, and the night's own mark. */
function claimNotes(snapshot: VaultSnapshot, rel: string, fm: PageFrontmatter | null): Pick<PageDetail, "ratings" | "systemChecks"> {
  const ratings: PageDetail["ratings"] = {};
  const systemChecks: PageDetail["systemChecks"] = {};
  if (!fm || fm.claims.length === 0) return { ratings, systemChecks };
  const texts = new Set(fm.claims.map((c) => claimTextKey(c.text)));
  // Only the pages that say one of its facts too: which of them are versions of this one is asked of those alone.
  const saying = snapshot.pages.filter((p) => p.path === rel || (p.parsed.ok && p.parsed.frontmatter.claims.some((c) => texts.has(claimTextKey(c.text)))));
  const pages = saying.map((p) => ({ path: p.path, claims: p.parsed.ok ? p.parsed.frontmatter.claims : [] }));
  const others = otherSources({ path: rel, claims: fm.claims }, pages, versionIndex(versionGroups(versionPages({ pages: saying }))));
  const now = new Date();
  for (const c of fm.claims) {
    ratings[c.id] = rateClaim(ratingFacts(c, fm, others.get(c.id)), now);
    const check = ownerVerified(c, fm) ? null : systemCheck(c);
    if (check) systemChecks[c.id] = { at: check.at, why: check.why };
  }
  return { ratings, systemChecks };
}

function pageDetail(snapshot: VaultSnapshot, rel: string, vault: string): PageDetail {
  const page = snapshot.pages.find((p) => p.path === rel)!;
  const graph = buildLinkGraph(
    snapshot.pages.map((p) => ({ path: p.path, title: p.parsed.ok ? p.parsed.frontmatter.title : undefined, aliases: p.parsed.ok ? pathAliases(p.parsed.frontmatter.aliases) : undefined, body: p.parsed.body })),
    snapshot.indexBody,
  );
  const fm = page.parsed.ok ? page.parsed.frontmatter : null;
  return {
    path: page.path,
    valid: page.parsed.ok,
    frontmatter: fm,
    errors: page.parsed.ok ? null : page.parsed.errors,
    body: page.parsed.body,
    summary: pageSummary(page.parsed.body),
    nodeSummary: fm ? generatedSummary(fm) : null,
    verified: fm ? hasVerification(fm) : false,
    ...claimNotes(snapshot, page.path, fm),
    backlinks: [...(graph.inbound.get(rel) ?? [])].sort(),
    links: [...(graph.outbound.get(rel) ?? [])].sort(),
    inIndex: graph.indexed.has(rel),
    lint: lintVault(snapshot, { scope: [rel], ledgerRetired: ledger(vault), staleClaims: staleNotes(vault), domains: configuredDomains() }),
  };
}

/**
 * The lint report for `paths` (vault-relative; unsafe ones are dropped), or
 * for the whole vault when none are given.
 */
export async function getLint(paths: readonly string[] | null, vault: string = vaultDir(), now?: Date): Promise<LintReport> {
  const snapshot: VaultSnapshot = (await vaultInitialised(vault))
    ? await readVaultSnapshot(vault)
    : { vault, pages: [], indexBody: null, truncated: false };
  const scope =
    paths && paths.length > 0
      ? paths.map((p) => safePagePath(p)).filter((p): p is string => p !== null && isKnowledgePage(p))
      : undefined;
  return lintVault(snapshot, { scope, ledgerRetired: ledger(vault), staleClaims: staleNotes(vault), domains: configuredDomains(), now });
}

export interface InitialiseResult {
  /** True when this call made the vault; false when it was already there. */
  created: boolean;
  /** The memory-wiki wiring after this call, and whether it wrote the config. */
  plugin: WiringResult;
  /**
   * The one-time repair of what memory-wiki had written into the vault, when
   * this call ran it (`ran: false` once it has run; null when it failed —
   * the nightly pass tries again).
   */
  repair: PluginRepairResult | null;
  /** The starter pages this call wrote (starter-pages.ts): only into a vault with no page, once per vault. */
  starter: string[];
}

/**
 * Make the vault and point memory-wiki at it; a vault with no page gets the
 * starter pages, once (starter-pages.ts). Idempotent: a second call makes
 * nothing and writes no config. The wiring never overwrites an owner's own
 * memory-wiki setting (that is reported as a `conflict`). Also called on an
 * initialised vault whose wiring still needs a write (the keys a newer
 * ClawBox added) — the wiring and the repair are each done once.
 */
export async function initialise(vault: string = vaultDir()): Promise<InitialiseResult> {
  const { created } = await ensureVault(vault);
  let plugin: WiringResult;
  try {
    plugin = await ensureMemoryWikiWiring({ vault });
  } catch (err) {
    throw new WiringWriteError(err);
  }
  let repair: PluginRepairResult | null;
  try {
    repair = await repairPluginWritesOnce(vault);
  } catch (err) {
    console.warn(`[prime-radiant] memory-wiki repair failed: ${err instanceof Error ? err.message : String(err)}`);
    repair = null;
  }
  try {
    await adoptPluginPages(vault);
  } catch (err) {
    console.warn(`[prime-radiant] memory-wiki's own pages could not be converted: ${err instanceof Error ? err.message : String(err)}`);
  }
  // Last, so memory-wiki's adopted pages count as pages: only a vault with none gets the starter pages, once.
  let starter: string[] = [];
  try {
    starter = (await seedStarterPagesOnce(vault)).seeded;
  } catch (err) {
    console.warn(`[prime-radiant] starter pages could not be written: ${err instanceof Error ? err.message : String(err)}`);
  }
  return { created, plugin, repair, starter };
}

/** The vault is there; the memory-wiki config write is what failed. */
export class WiringWriteError extends Error {
  constructor(readonly cause: unknown) {
    super(`memory-wiki wiring could not be written: ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = "WiringWriteError";
  }
}
