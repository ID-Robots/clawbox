/**
 * /setup-api/prime-radiant/settings — every Prime Radiant setting in one place.
 *
 * GET → `{ settings, defaults, limits, nightly: { nextRunAt }, rates, memory }`
 * (`memory`: what each `inMemory` switch holds right now, bytes, about): the
 * settings in force (the file's valid sections over the defaults — ingest
 * exclude list, parallelism and nightly folders; cost-rate overrides; the
 * nightly schedule; the contradiction pass; the search index's size limit;
 * domains and their owners; the golden questions' nightly check; the daily
 * questions — how many an owner gets, each owner's language, and whether a
 * page's owner may be asked one in chat; which model answers — `model.provider` `auto`
 * until the owner picks `anthropic` and one of `limits.claudeModels`), the
 * defaults and the cost rates they price with, and `anthropic.keySaved`
 * (whether an API key is among the coding agent's Anthropic accounts, never
 * the key). Never creates anything.
 *
 * PUT — a patch: only the sections and fields named change, each validated
 * strictly; a bad field refuses the whole patch (400 `invalid`) and writes
 * nothing; `null` puts a field (or a whole section) back to its default. Ingest
 * folders follow the folder picker's rule (404 `folder_not_found`, 400
 * `folder_refused`, with `index`). The nightly timer is re-armed after a save,
 * and a changed `search.indexLimitMb` queues a whole-vault index run that
 * fills or trims the index to it. An `inMemory` switch turned off frees its
 * memory before the answer; one turned on loads in the background.
 * The owner (cookie AND same origin), or the assistant through the MCP bearer
 * — whose tool asks for the owner's word first — except the cost rates, which
 * decide what the nightly spending caps measure, and `verification.outbound`, whether a page's owner may be asked in chat at
 * all (403 `owner_only` for the bearer; the chat switch is the box owner's
 * alone, so for any other ClawBox user too). Never another site.
 */
import { hasOwnerSession } from "@/lib/owner-session";
import { requireSession } from "@/lib/route-auth";
import { resolveFolderInsideBrowseRoot } from "@/lib/browse-folder";
import { DAILY_LANGUAGES, MAX_DAILY_PER_OWNER, MIN_DAILY_PER_OWNER } from "@/lib/prime-radiant/daily";
import { PRIME_RADIANT_CLAUDE_MODELS } from "@/lib/prime-radiant/cost-rates";
import { isOwnOutput } from "@/lib/prime-radiant/ingest-sources";
import { nextRunAtMs, refresh } from "@/lib/prime-radiant/nightly-scheduler";
import { fail, json, readJsonBody, writerGuard } from "@/lib/prime-radiant/route-helpers";
import {
  defaultSettings,
  effectiveCostRates,
  MAX_COMPANY_CHARS,
  MAX_DOMAINS,
  MAX_STRUCTURE_ENRICH_TOP,
  MAX_STRUCTURE_MODEL_FALLBACK,
  MAX_INGEST_FOLDERS,
  MAX_INGEST_PARALLEL,
  MAX_SEARCH_INDEX_LIMIT_MB,
  MAX_GOLDEN_MAX_QUESTIONS,
  MAX_OWNER_LANGUAGES,
  MIN_GOLDEN_MAX_QUESTIONS,
  MAX_SUMMARIES_CAP_USD,
  MAX_SUMMARIES_MAX_PAGES,
  MIN_INGEST_PARALLEL,
  MIN_SEARCH_INDEX_LIMIT_MB,
  readSettings,
  readSettingsPatch,
  SettingsError,
  writeSettings,
} from "@/lib/prime-radiant/settings";
import type { InMemorySettings } from "@/lib/prime-radiant/settings";
import { heldPageBytes, readVaultSnapshot, releaseHeldPages, vaultInitialised } from "@/lib/prime-radiant/vault";

export const dynamic = "force-dynamic";

const LIMITS = {
  ingestParallel: { min: MIN_INGEST_PARALLEL, max: MAX_INGEST_PARALLEL },
  ingestFolders: MAX_INGEST_FOLDERS,
  searchIndexLimitMb: { min: MIN_SEARCH_INDEX_LIMIT_MB, max: MAX_SEARCH_INDEX_LIMIT_MB },
  domains: MAX_DOMAINS,
  goldenMaxQuestions: { min: MIN_GOLDEN_MAX_QUESTIONS, max: MAX_GOLDEN_MAX_QUESTIONS },
  dailyPerOwner: { min: MIN_DAILY_PER_OWNER, max: MAX_DAILY_PER_OWNER },
  ownerLanguages: MAX_OWNER_LANGUAGES,
  languages: DAILY_LANGUAGES,
  structureCompany: MAX_COMPANY_CHARS,
  structureEnrichTop: { min: 0, max: MAX_STRUCTURE_ENRICH_TOP },
  structureModelFallback: { min: 0, max: MAX_STRUCTURE_MODEL_FALLBACK },
  summariesMaxPages: { min: 0, max: MAX_SUMMARIES_MAX_PAGES },
  summariesCapUsd: { min: 0, max: MAX_SUMMARIES_CAP_USD },
  claudeModels: PRIME_RADIANT_CLAUDE_MODELS,
};

/** Whether an Anthropic API key is among the coding agent's accounts — never the key itself. */
async function anthropicKeySaved(): Promise<boolean> {
  try {
    return await (await import("@/lib/coding-anthropic")).hasAnthropicKey();
  } catch {
    return false;
  }
}

async function answer() {
  return {
    settings: readSettings(),
    defaults: defaultSettings(),
    limits: LIMITS,
    nightly: { nextRunAt: nextRunAtMs() },
    rates: effectiveCostRates(),
    anthropic: { keySaved: await anthropicKeySaved() },
    memory: await heldMemory(),
  };
}

/**
 * What each `inMemory` switch holds right now, in bytes (about). The vectors
 * count only while their switch is on (off, what a search loaded is search's
 * own ten-minute cache), and only then is the search index's module loaded.
 */
async function heldMemory(): Promise<{ pages: number; pageBodies: number; searchVectors: number }> {
  const vectors = readSettings().inMemory.searchVectors
    ? await import("@/lib/prime-radiant/shard-index").then((m) => m.heldVectorBytes()).catch(() => 0)
    : 0;
  return { ...heldPageBytes(), searchVectors: vectors };
}

/** A switch turned off frees its memory before the answer; one turned on fills it in the background, so the next read is already quick. */
async function followInMemory(before: InMemorySettings, after: InMemorySettings): Promise<void> {
  releaseHeldPages(after);
  if (before.searchVectors && !after.searchVectors) await import("@/lib/prime-radiant/shard-index").then((m) => m.releaseVaultVectors());
  const warn = (err: unknown) => console.warn(`[prime-radiant] could not load into memory yet: ${err instanceof Error ? err.message : String(err)}`);
  if ((after.pages && !before.pages) || (after.pageBodies && !before.pageBodies)) {
    void vaultInitialised().then((ready) => (ready ? readVaultSnapshot() : null)).catch(warn);
  }
  if (after.searchVectors && !before.searchVectors) void import("@/lib/prime-radiant/shard-index").then((m) => m.loadVaultVectors()).catch(warn);
}

export async function GET(req: Request) {
  const denied = await requireSession(req);
  if (denied) return denied;
  return json(await answer());
}

export async function PUT(req: Request) {
  const gate = await writerGuard(req, "Changing Prime Radiant's settings");
  if (!gate.ok) return gate.response;
  const read = await readJsonBody(req);
  if (!read.ok) return read.response;
  let patch;
  try {
    patch = readSettingsPatch(read.body);
  } catch (err) {
    return fail("invalid", err instanceof SettingsError ? err.message : "The settings could not be read.", 400);
  }
  // What the nightly dollar caps (summaries, golden check) are MEASURED in stays the
  // owner's: a rate of 0 prices every call at nothing and a cap never trips.
  if (!gate.writer.person && patch.costRates !== undefined) {
    return fail("owner_only", "Only the owner can change the cost rates: they are what the spending caps measure.", 403);
  }
  // Whether people are asked in chat is the box owner's to say: not the assistant's, and not another user's.
  if ((patch.verification === null || (patch.verification && patch.verification.outbound !== undefined)) && !(await hasOwnerSession(req))) {
    return fail("owner_only", "Only the owner can let people be asked in chat.", 403);
  }
  const folders = patch.ingest?.folders;
  if (Array.isArray(folders)) {
    if (folders.length > MAX_INGEST_FOLDERS) return fail("invalid", `Choose at most ${MAX_INGEST_FOLDERS} folders.`, 400);
    const resolved: string[] = [];
    for (const [index, asked] of folders.entries()) {
      const r = await resolveFolderInsideBrowseRoot(asked);
      if (!r.ok) return json({ error: r.status === 400 ? "That is not a folder." : "Folder not found.", code: "folder_not_found", index }, r.status);
      if (isOwnOutput(r.dir)) return json({ error: "That folder holds ClawBox's own files.", code: "folder_refused", index }, 400);
      if (!resolved.includes(r.dir)) resolved.push(r.dir);
    }
    patch = { ...patch, ingest: { ...patch.ingest, folders: resolved } };
  }
  const limitBefore = readSettings().search.indexLimitMb;
  const inMemoryBefore = readSettings().inMemory;
  let saved;
  try {
    saved = writeSettings(patch);
  } catch (err) {
    if (err instanceof SettingsError) return fail("invalid", err.message, 400);
    console.error("[prime-radiant] settings:", err instanceof Error ? err.message : err);
    return fail("write_failed", "The settings could not be saved.", 500);
  }
  await refresh().catch(() => undefined);
  // A new index size limit: the index re-plans to it in the background (filled up when raised, trimmed when lowered).
  if (saved.search.indexLimitMb !== limitBefore) {
    void import("@/lib/prime-radiant/shard-index").then((m) => m.vaultIndexLimitChanged()).catch((err) => {
      console.warn(`[prime-radiant] the search index did not follow its new size limit yet: ${err instanceof Error ? err.message : String(err)}`);
    });
  }
  await followInMemory(inMemoryBefore, saved.inMemory).catch(() => undefined);
  return json(await answer());
}
