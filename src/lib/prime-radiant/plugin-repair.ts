/**
 * Taking memory-wiki's writes back out of the vault.
 *
 * {@link repairPluginWritesOnce} is the ONE-TIME repair of a vault the plugin
 * compiled into before the wiring switched its writers off: its managed
 * blocks ("## Related" on every page, "## Generated" in `index.md`) are taken
 * out of the pages, the files it generated (`<folder>/index.md`, the
 * `reports/` dashboards, `WIKI.md`, `inbox.md`) are deleted when they are
 * still exactly as it made them, its empty `_views/`, `_attachments/` and
 * `reports/` folders go, and `.gitignore` learns its file names. What HEAD
 * held of it is removed in ONE commit of its own ({@link REPAIR_COMMIT_MESSAGE});
 * what only the working tree held needs none. Owner content is never touched:
 * a page the owner edited by hand keeps the edit (only the block goes, and
 * the page is not committed), an `inbox.md` with a note in it stays. Done
 * once per vault (`pass_state`), from the first of `POST init`, an ingest of
 * the vault or the nightly pass. A run whose commit fails is not marked done,
 * and the next one commits what it had already deleted and written too.
 *
 * {@link adoptPluginPages} runs on every pass (`POST init`, each night): a
 * page the plugin wrote in its OWN format — its `create_synthesis` puts one
 * into `syntheses/` with `pageType`, `sourceIds`, `status: active` — is made
 * a Prime Radiant page (plugin-compat.ts `adoptPluginFrontmatter`) in one
 * commit of its own and listed in `index.md`. Until then the lint warns about
 * it (`plugin-format`) and nothing is held by it.
 *
 * {@link restorePluginOnlyEdits} is what the nightly merge and a revert ask
 * first: a tracked page whose only change is a managed block the plugin
 * wrote since is put back as committed, so the plugin cannot make the vault
 * "dirty" and hold a night.
 *
 * SERVER ONLY.
 */

import fs from "fs/promises";
import { constants as fsConstants } from "fs";
import path from "@/lib/runtime-path";
import { commitPaths, git, showFileAt, trackedAtHead, withVaultLock } from "./git";
import { isKnowledgePage, vaultDir } from "./paths";
import {
  isPristineInbox,
  isPristinePluginIndex,
  isPristinePluginReport,
  isPristineWikiOverview,
  MANAGED_MARKER_PREFIX,
  PLUGIN_INDEX_DIRS,
  stripManagedBlocks,
  withPluginGitignore,
} from "./plugin-files";
import { buildClaimIndex } from "./claims";
import { adoptPluginFrontmatter } from "./plugin-compat";
import { isPluginFormatFrontmatter } from "./plugin-files";
import { scanSecrets } from "./redact";
import { cleanInterruptedSeed, starterPages } from "./starter-pages";
import { validateFrontmatter } from "./schema";
import { readRetiredLedger, stateDbExists, withStateDb } from "./state-db";
import { INDEX_FILE, readVaultSnapshot, vaultInitialised, vaultOperation } from "./vault";
import { addToIndex, indexLine, removeFromIndex } from "./writer";

/** The `pass_state` key that says the repair has run on this vault. */
export const REPAIR_STATE_KEY = "memory_wiki_repair";
export const REPAIR_COMMIT_MESSAGE = "repair: take memory-wiki's generated blocks and files out of the vault";
/** Folders the plugin makes empty and fills only with what its writers (now off) generate. */
const EMPTY_PLUGIN_DIRS = ["reports", "_views", "_attachments"];

export interface PluginRepairResult {
  /** False when the repair had run before, or there is no vault yet. */
  ran: boolean;
  /** Pages (and `index.md`) a managed block was taken out of. */
  cleaned: string[];
  /** Plugin files, and folders (with a trailing `/`), deleted. */
  removed: string[];
  /** The commit that took what HEAD held of it out, or null when HEAD held none. */
  commit: string | null;
}

/** Whether the one-time repair has run on `vault`. Never creates the database. */
export function pluginRepairDone(vault: string = vaultDir()): boolean {
  if (!stateDbExists(vault)) return false;
  return withStateDb(vault, (db) => !!db.prepare("SELECT 1 AS one FROM pass_state WHERE key = ?").get(REPAIR_STATE_KEY));
}

function recordRepairDone(vault: string, at: string): void {
  withStateDb(vault, (db) => {
    db.prepare(`INSERT INTO pass_state (key, value, at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, at = excluded.at`).run(
      REPAIR_STATE_KEY,
      at,
      at,
    );
  });
}

/**
 * Two texts of one file alike but for surrounding whitespace — what
 * `showFileAt` gives back is trimmed (the child runner trims its output).
 */
function sameText(a: string, b: string): boolean {
  return a.trim() === b.trim();
}

function abs(vault: string, rel: string): string {
  return path.join(vault, ...rel.split("/"));
}

/** A regular file's text, never through a symlink; null when it is not one. */
async function readPlain(file: string): Promise<string | null> {
  let handle;
  try {
    handle = await fs.open(file, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  } catch {
    return null;
  }
  try {
    const st = await handle.stat();
    return st.isFile() ? await handle.readFile("utf8") : null;
  } finally {
    await handle.close();
  }
}

async function writeText(file: string, text: string): Promise<void> {
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  await fs.writeFile(tmp, text, { encoding: "utf8", mode: 0o600 });
  await fs.rename(tmp, file);
}

/** Tracked files HEAD has a managed block in. */
async function headFilesWithBlocks(vault: string): Promise<Set<string>> {
  const r = await git(vault, ["grep", "-l", "-z", "-F", "-e", MANAGED_MARKER_PREFIX, "HEAD", "--"], { allowFail: true });
  const out = new Set<string>();
  if (r.code !== 0) return out;
  for (const entry of r.stdout.split("\0")) {
    const rel = entry.startsWith("HEAD:") ? entry.slice(5) : entry;
    if (rel !== "") out.add(rel);
  }
  return out;
}

/** The files HEAD holds directly in the folder `dir`, as vault-relative paths. */
async function headFilesIn(vault: string, dir: string): Promise<string[]> {
  const r = await git(vault, ["ls-tree", "-z", "HEAD", "--", `${dir}/`], { allowFail: true });
  if (r.code !== 0) return [];
  const out: string[] = [];
  for (const entry of r.stdout.split("\0")) {
    // `<mode> <type> <object>\t<path>`
    const tab = entry.indexOf("\t");
    if (tab > 0 && entry.slice(0, tab).split(" ")[1] === "blob") out.push(entry.slice(tab + 1));
  }
  return out;
}

/** Whether nothing at all — no file, folder or symlink — is at `file`. */
async function absent(file: string): Promise<boolean> {
  return fs.lstat(file).then(
    () => false,
    (err: NodeJS.ErrnoException) => err.code === "ENOENT" || err.code === "ENOTDIR",
  );
}

/** Delete `rel` when it is a folder holding nothing but empty folders. Answers whether it went. */
async function removeIfEmpty(vault: string, rel: string): Promise<boolean> {
  const dir = abs(vault, rel);
  let entries;
  try {
    const st = await fs.lstat(dir);
    if (!st.isDirectory()) return false;
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const e of entries) {
    if (!e.isDirectory() || !(await removeIfEmpty(vault, `${rel}/${e.name}`))) return false;
  }
  await fs.rmdir(dir).catch(() => undefined);
  return true;
}

/**
 * Run the repair on `vault` unless it has run there before. Never throws for
 * a vault that is not there yet (that has nothing to repair, and is not
 * marked, so the vault it becomes is still repaired once).
 */
export async function repairPluginWritesOnce(vault: string = vaultDir(), now: () => Date = () => new Date()): Promise<PluginRepairResult> {
  const nothing: PluginRepairResult = { ran: false, cleaned: [], removed: [], commit: null };
  if (!(await vaultInitialised(vault)) || pluginRepairDone(vault)) return nothing;
  return withVaultLock(vault, async () => {
    if (pluginRepairDone(vault)) return nothing;
    const result: PluginRepairResult = { ran: true, cleaned: [], removed: [], commit: null };
    const commit: string[] = [];
    const inHead = await headFilesWithBlocks(vault);

    // 1. Managed blocks out of every page and index.md.
    const snapshot = await readVaultSnapshot(vault);
    const candidates = [...snapshot.pages.map((p) => ({ rel: p.path, text: p.text })), { rel: INDEX_FILE, text: await readPlain(abs(vault, INDEX_FILE)) }];
    for (const { rel, text } of candidates) {
      if (text === null) continue;
      const working = stripManagedBlocks(text);
      if (working.blocks > 0) {
        await writeText(abs(vault, rel), working.text);
        result.cleaned.push(rel);
      }
      if (!inHead.has(rel)) continue;
      // HEAD holds a block: committed when the block is the page's only
      // difference from HEAD — never with an edit of the owner's riding along.
      const head = await showFileAt(vault, "HEAD", rel);
      if (head !== null && sameText(stripManagedBlocks(head).text, working.text)) {
        commit.push(rel);
        if (!result.cleaned.includes(rel)) result.cleaned.push(rel);
      }
    }

    // 2. The files the plugin generated, while they are still only its own.
    const generated: Array<{ rel: string; pristine: (text: string) => boolean }> = [
      ...PLUGIN_INDEX_DIRS.map((d) => ({ rel: `${d}/index.md`, pristine: isPristinePluginIndex })),
      { rel: "WIKI.md", pristine: isPristineWikiOverview },
      { rel: "inbox.md", pristine: isPristineInbox },
    ];
    const reports = new Set<string>();
    try {
      for (const e of await fs.readdir(abs(vault, "reports"), { withFileTypes: true })) {
        if (e.isFile() && e.name.endsWith(".md")) reports.add(`reports/${e.name}`);
      }
    } catch {
      // no reports folder
    }
    // A run whose commit failed deleted its reports (and the folder) already: HEAD still names them.
    for (const rel of await headFilesIn(vault, "reports")) {
      if (rel.endsWith(".md")) reports.add(rel);
    }
    for (const rel of reports) generated.push({ rel, pristine: isPristinePluginReport });
    for (const { rel, pristine } of generated) {
      const text = await readPlain(abs(vault, rel));
      if (text === null) {
        // Gone, and HEAD holds it as the plugin made it: a run before this one
        // deleted it and then failed to commit. The deletion is committed now,
        // or it would be left over in the working tree for good.
        if (!(await absent(abs(vault, rel)))) continue;
        const head = await showFileAt(vault, "HEAD", rel);
        if (head !== null && pristine(head)) {
          commit.push(rel);
          result.removed.push(rel);
        }
        continue;
      }
      if (!pristine(text)) continue;
      await fs.rm(abs(vault, rel), { force: true });
      result.removed.push(rel);
      if (await trackedAtHead(vault, rel)) commit.push(rel);
    }
    for (const dir of EMPTY_PLUGIN_DIRS) {
      if (await removeIfEmpty(vault, dir)) result.removed.push(`${dir}/`);
    }

    // 3. Their names in .gitignore, so a plugin that re-creates them changes nothing git sees.
    const currentIgnore = await readPlain(abs(vault, ".gitignore"));
    const ignore = withPluginGitignore(currentIgnore);
    if (ignore !== null) {
      await writeText(abs(vault, ".gitignore"), ignore);
      commit.push(".gitignore");
    } else if (currentIgnore !== null) {
      // Written by a run whose commit failed: HEAD's copy still lacks the names.
      const head = await showFileAt(vault, "HEAD", ".gitignore");
      if (head === null || withPluginGitignore(head) !== null) commit.push(".gitignore");
    }

    if (commit.length > 0) result.commit = await commitPaths(vault, REPAIR_COMMIT_MESSAGE, commit);
    recordRepairDone(vault, now().toISOString());
    return result;
  });
}

/**
 * Put back every tracked page whose only change since HEAD is a managed block
 * the plugin wrote (its working copy, stripped, reads as HEAD stripped).
 * Anything else that changed is left for the caller's own dirty check.
 * Callers hold the vault's lock. Answers the paths put back.
 */
export async function restorePluginOnlyEdits(vault: string): Promise<string[]> {
  const diff = await git(vault, ["diff", "--name-only", "-z"], { allowFail: true });
  if (diff.code !== 0) return [];
  const restored: string[] = [];
  for (const rel of diff.stdout.split("\0")) {
    if (rel === "" || (rel !== INDEX_FILE && !isKnowledgePage(rel))) continue;
    const working = await readPlain(abs(vault, rel));
    if (working === null || !working.includes(MANAGED_MARKER_PREFIX)) continue;
    const head = await showFileAt(vault, "HEAD", rel);
    if (head === null || !sameText(stripManagedBlocks(working).text, stripManagedBlocks(head).text)) continue;
    restored.push(rel);
  }
  if (restored.length > 0) await git(vault, ["checkout", "--", ...restored]);
  return restored;
}

export const ADOPT_COMMIT_PREFIX = "adopt: memory-wiki's own pages";

export interface PluginAdoptResult {
  /** Pages made Prime Radiant pages. */
  adopted: string[];
  commit: string | null;
}

/**
 * Make every page memory-wiki wrote in its own format a Prime Radiant page, in
 * ONE commit: the plugin's fields kept, the page contract added, its claims
 * given ids in the vault's namespace, the page listed in `index.md`. A page
 * the commit would be refused for — one holding a secret, one whose own
 * fields break the contract even converted — is left as it is (still a
 * warning, its own error said by the lint), so it never holds the others
 * back. Nothing to do is no commit. Throws what the vault operation throws.
 */
export async function adoptPluginPages(vault: string = vaultDir(), now: () => Date = () => new Date()): Promise<PluginAdoptResult> {
  if (!(await vaultInitialised(vault))) return { adopted: [], commit: null };
  const before = await readVaultSnapshot(vault);
  const count = before.pages.filter((p) => !p.parsed.ok && isPluginFormatFrontmatter(p.parsed.raw)).length;
  if (count === 0) return { adopted: [], commit: null };
  let ledger: string[] = [];
  try {
    ledger = readRetiredLedger(vault);
  } catch {
    ledger = [];
  }
  const op = await vaultOperation(
    (paths: string[]) => `${ADOPT_COMMIT_PREFIX} (${paths.length})`,
    async (tx) => {
      // An interrupted starter seed's files go first: its links never ride along in this commit's index.md.
      await cleanInterruptedSeed(vault);
      // Read under the lock: what the commit changes is what is on disk now.
      const snapshot = await tx.snapshot();
      // A list line linking a starter page an interrupted seed left (never committed, not on disk: still known on a
      // later pass, after the first cleanup took the seed's record) goes only when it is the line the seed wrote.
      // One the owner wrote on defers the adoption to a later pass: nothing written, no note lost, no link dangling.
      // A page HEAD's index.md links already is the owner's (the seed never adds a second line for it).
      let index = snapshot.indexBody;
      if (index !== null) {
        const headIndex = (await showFileAt(vault, "HEAD", INDEX_FILE)) ?? "";
        for (const p of starterPages(now())) {
          const link = `[[${p.path.replace(/\.md$/, "")}]]`;
          const lines = index.split("\n").filter((line) => /^\s*[-*]\s/.test(line) && line.includes(link));
          if (lines.length === 0 || headIndex.includes(link) || !(await absent(abs(vault, p.path)))) continue;
          if ((await git(vault, ["log", "-1", "--format=%H", "--", p.path], { allowFail: true })).stdout.trim() !== "") continue;
          if (lines.some((line) => line.replace(/\r$/, "") !== indexLine(p.path, p.frontmatter.title))) return [];
          index = removeFromIndex(index, p.path);
        }
      }
      const valid = snapshot.pages.flatMap((p) => (p.parsed.ok ? [{ path: p.path, frontmatter: p.parsed.frontmatter }] : []));
      const claimIndex = buildClaimIndex(valid, ledger);
      const adopted: Array<{ path: string; title: string }> = [];
      for (const page of snapshot.pages) {
        if (page.parsed.ok || !isPluginFormatFrontmatter(page.parsed.raw)) continue;
        // A page the commit would be refused for stays as it is and never holds the others back: one
        // holding a secret (its secret-pattern error says why), or one whose own fields still break
        // the page contract once converted.
        if (scanSecrets(page.text).length > 0) continue;
        const { frontmatter } = adoptPluginFrontmatter(page.path, page.parsed.raw as Record<string, unknown>, page.parsed.body, { claimIndex, now: now() });
        if (!validateFrontmatter(frontmatter).ok) continue;
        await tx.writePage(page.path, frontmatter, page.parsed.body);
        adopted.push({ path: page.path, title: frontmatter.title });
      }
      if (adopted.length > 0) {
        const next = addToIndex(index, adopted);
        if (next !== snapshot.indexBody) await tx.write(INDEX_FILE, next);
      }
      return adopted.map((a) => a.path);
    },
    { vault, now: now() },
  );
  return { adopted: op.result, commit: op.commit };
}
