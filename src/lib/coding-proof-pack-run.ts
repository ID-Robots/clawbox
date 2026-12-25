/**
 * The proof pack, the side-effecting half (./coding-proof-pack.ts is the pure
 * one): where a project's pack settings are stored, the builder that gathers a
 * run's pack — its diff from git, the project's proof command, its
 * screenshots — and the writer that puts it in the run's evidence folder.
 *
 * THE STORE is the box's config.json, beside the project's finish steps
 * (./coding-finish-steps-run.ts): `coding_agent_project_proof_pack` keyed by
 * the project's kind and name (ProofProject), holding only what differs from the defaults — a
 * project nobody touched has no row, and gets the safe summary on its pull
 * requests, screenshots on, and no proof command.
 *
 * THE FILES are the box's own copy, `<runId>.json` in proofPacksDir() beside
 * the run records — the one read back, shown and published, because no run
 * can write there — and `proof-pack.json` and `proof-pack.md` in the run's
 * evidence folder, exports a run could overwrite. Each is written to a dotfile
 * and renamed into place, so a reader sees the old pack or the new one and
 * never half of one, a restart included. The box's write replaces whatever a
 * run may have left under those names.
 *
 * Nothing here throws on a run's behalf: a pack the box could not complete
 * says what is missing and why, and the run it is about settles as it would
 * have without it.
 */

import { randomBytes } from "crypto";
import fs from "fs";
import fsp from "fs/promises";
import path from "@/lib/runtime-path";
import { runChild } from "@/lib/child-run";
import { getKnown as configGetKnown, set as configSet } from "@/lib/config-store";
import { ARTIFACT_RUN_ID_RE, artifactsDir, proofPacksDir } from "@/lib/coding-agent-artifacts";
import type { RunAcceptance } from "@/lib/coding-acceptance";
import { isSettled, type CodingRunStatus } from "@/lib/coding-agent-status";
import { runSandboxed, type DeliverableSandbox } from "@/lib/coding-deliverable-check";
import type { FinishStepsRecord } from "@/lib/coding-finish-steps";
import { boxHostNames, redactForGitHub } from "@/lib/coding-pr";
import {
  acceptanceProofFacts,
  applyProjectProofPackPatch,
  buildProofPack,
  MAX_PROOF_COMMITS,
  MAX_PROOF_FILE_BYTES,
  MAX_PROOF_FILES,
  parseProjectProofPack,
  parseProofPack,
  projectProofPackRow,
  PROOF_FILE_PREFIX,
  PROOF_OUTPUT_CHARS,
  PROOF_PACK_FILE,
  PROOF_PACK_MD_FILE,
  publicProofSection,
  renderProofPackMarkdown,
  type ProjectProofPack,
  type ProjectProofPackPatch,
  type ProofAbsent,
  type ProofCommit,
  type ProofDiffFile,
  type ProofPack,
  type ProofPackFacts,
  type ProofPackMissing,
  type ProofShot,
} from "@/lib/coding-proof-pack";
import { interfaceFiles } from "@/lib/coding-review-visual";
import { finishStepLauncher } from "@/lib/coding-run-unit";
import { processStore } from "@/lib/process-store";
import { isProjectScope } from "@/lib/project-mcp-servers";

/** Each project's pack settings: only what differs from the defaults. */
export const PROJECT_PROOF_PACK_KEY = "coding_agent_project_proof_pack";

/** How long a pack's screenshots may take, all of them. */
export const PROOF_SCREENS_DEADLINE_MS = 3 * 60_000;
/** How long one git look may take. */
const GIT_TIMEOUT_MS = 20_000;
/** A commit as git names it, and as the record holds the run's starting one. */
const COMMIT_RE = /^[0-9a-f]{7,64}$/;
/** A branch name this hands to git: no option, no range. */
const BRANCH_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;
/** The largest pack file the route reads back. A real one is tens of kilobytes. */
const MAX_PACK_BYTES = 2 * 1024 * 1024;

// ─── The store ───────────────────────────────────────────────────────────────

/**
 * Which project a pack's settings belong to. A code project's id and a folder
 * project's name can be the same word, so the kind is part of the row's key —
 * `code:<id>`, `folder:<name>` — or one project's proof command would run in
 * the other's folder (coding-agent.ts proofProjectFor says which a run is).
 */
export interface ProofProject {
  kind: "codeProject" | "folder";
  name: string;
  /**
   * A project of the other kind has this name too. A row under the bare name,
   * written before the kind was kept, is then neither's: both projects read
   * it, and nothing says which it was meant for.
   */
  shared: boolean;
  /** Which folder stands at the project's path (folderInstance): one made there after a removal is another project. */
  instance?: string;
  /** The run's project was removed since it started: no settings are its own. */
  removed?: true;
}

/** Which folder stands at `dir`: when it was made, or its inode where the filesystem keeps no such time. "" for none. A rename keeps it, a folder made anew at the path has its own. */
export async function folderInstance(dir: string): Promise<string> {
  const stat = await fsp.stat(/* turbopackIgnore: true */ dir).catch(() => null);
  return stat?.isDirectory() ? String(stat.birthtimeMs || stat.ino) : "";
}

/** A row's key: the kind before the name. A bare name is a row from before the kind was kept. */
function rowKey(project: ProofProject): string {
  return `${project.kind === "codeProject" ? "code" : "folder"}:${project.name}`;
}

/** Every key a project's row can be under. */
function rowKeys(project: ProofProject): string[] {
  return [rowKey(project), ...(project.shared ? [] : [project.name])];
}

/** Rows of removed projects not deleted yet, by key, with the folder each was removed with. Kept until the store takes the change: every read tries again. */
function owedRemovals(): Map<string, string> {
  return processStore(`coding-proof-pack:owed-removals:${proofPacksDir()}`, () => new Map<string, string>());
}

function storedMap(raw: unknown): Record<string, unknown> {
  const map = Object.create(null) as Record<string, unknown>;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) if (isProjectScope(k.replace(/^(code|folder):/, ""))) map[k] = v;
  }
  return map;
}

/** The folder a row's project was removed with (markProjectProofPackRemoved), if it was. */
function removedWith(row: unknown): unknown {
  return (row as { removed?: unknown } | null | undefined)?.removed;
}

/** A project's row: its own, else the bare name's while no project of the other kind has that name. Never one whose project was removed with another folder. */
function rowOf(map: Record<string, unknown>, project: ProofProject): unknown {
  const key = rowKeys(project).find((k) => k in map);
  if (key === undefined) return undefined;
  const removed = removedWith(map[key]) ?? owedRemovals().get(key);
  return removed === undefined || removed === (project.instance ?? "") ? map[key] : undefined;
}

/** Every project's row. Throws when the store could not be read: written back, what a failed read answers would take every project's row with it. */
async function readRows(): Promise<Record<string, unknown>> {
  const stored = await configGetKnown(PROJECT_PROOF_PACK_KEY);
  if (!stored.known) throw new Error("the project's proof pack settings could not be read");
  return storedMap(stored.value);
}

/** One project's settings; the defaults for a project nobody touched, or no project at all. Throws when the store could not be read, or the project was removed: that is not "nobody touched it". */
export async function readProjectProofPack(project: ProofProject | null): Promise<ProjectProofPack> {
  if (project?.removed) throw new Error("the project the run started in was removed, and its proof pack settings with it");
  if (!project || !isProjectScope(project.name)) return parseProjectProofPack(null);
  if (owedRemovals().size > 0) await deleteOwedRows().catch(() => undefined);
  return parseProjectProofPack(rowOf(await readRows(), project));
}

/** One write at a time: a read-modify-write across an await is not a write. */
let writing: Promise<unknown> = Promise.resolve();

/**
 * Apply a CHECKED patch (readProjectProofPackPatch) to one project's settings
 * and store the answer. `recheck` sees the settings as stored, inside this
 * write, and throws to refuse it: an owner's change queued before is honoured.
 */
export function setProjectProofPack(project: ProofProject, patch: ProjectProofPackPatch, recheck?: (stored: ProjectProofPack) => void): Promise<ProjectProofPack> {
  const mine = writing.then(async () => {
    if (!isProjectScope(project.name)) throw new TypeError("That is not a project name.");
    const map = await readRows();
    const stored = parseProjectProofPack(rowOf(map, project));
    recheck?.(stored);
    const next = applyProjectProofPackPatch(stored, patch);
    // Only what differs from the defaults is a row: a project put back as it was has none.
    // Under its own key from now on: the bare name's row, if it was this project's, is in `next`.
    const row = projectProofPackRow(next);
    delete map[project.name];
    if (row) map[rowKey(project)] = row;
    else delete map[rowKey(project)];
    await configSet(PROJECT_PROOF_PACK_KEY, { ...map });
    // A removed project's row under these keys is gone with this write, and the one there now is not its.
    for (const k of [rowKey(project), project.name]) owedRemovals().delete(k);
    return next;
  });
  writing = mine.catch(() => undefined);
  return mine;
}

/**
 * Before a project's folder goes: its row says which folder it was for, so
 * that a new project of the name never reads it, whatever becomes of the
 * removal after that. The same folder still there (the move failed) keeps it.
 */
export function markProjectProofPackRemoved(project: ProofProject): Promise<void> {
  const mine = writing.then(async () => {
    const map = await readRows();
    // A row marked before stays with the folder it names: it is not this project's either.
    const keys = rowKeys(project).filter((k) => k in map && removedWith(map[k]) === undefined);
    if (keys.length === 0) return;
    for (const k of keys) map[k] = { ...(map[k] as object), removed: project.instance ?? "" };
    await configSet(PROJECT_PROOF_PACK_KEY, { ...map });
  });
  writing = mine.catch(() => undefined);
  return mine;
}

/** A removed project's row goes with it. Where that fails, no project reads the row, and the next read of the settings tries again. */
export function deleteProjectProofPack(project: ProofProject): Promise<void> {
  for (const k of rowKeys(project)) owedRemovals().set(k, project.instance ?? "");
  return deleteOwedRows();
}

/** Delete the rows removed projects still have. */
function deleteOwedRows(): Promise<void> {
  const mine = writing.then(async () => {
    const owed = owedRemovals();
    const keys = [...owed.keys()];
    if (keys.length === 0) return;
    const map = await readRows();
    const rows = keys.filter((k) => k in map);
    for (const k of rows) delete map[k];
    if (rows.length > 0) await configSet(PROJECT_PROOF_PACK_KEY, { ...map });
    for (const k of keys) owed.delete(k);
  });
  writing = mine.catch(() => undefined);
  return mine;
}

// ─── Reading and writing a run's pack ────────────────────────────────────────

/**
 * A run's pack as the box wrote it — its own copy, never the evidence
 * folder's export a run can overwrite — or null when it has none (or none
 * that reads). Never throws.
 */
export function readProofPack(runId: string): ProofPack | null {
  if (!ARTIFACT_RUN_ID_RE.test(runId)) return null;
  let fd: number | null = null;
  try {
    const file = path.join(proofPacksDir(), `${runId}.json`);
    // One descriptor, opened without following a link: the file checked is the file read.
    fd = fs.openSync(/* turbopackIgnore: true */ file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(/* turbopackIgnore: true */ fd);
    if (!stat.isFile() || stat.size > MAX_PACK_BYTES) return null;
    const pack = parseProofPack(JSON.parse(fs.readFileSync(/* turbopackIgnore: true */ fd, "utf-8")));
    return pack && pack.runId === runId ? pack : null;
  } catch {
    return null;
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

/** What a settled run with no pack reads as. */
export const NO_PROOF_PACK_REASON = "the box wrote no proof pack for this run (it settled before proof packs existed, or its pack could not be written)";

/**
 * A run's pack as the runs route answers it: the parsed file for a settled
 * run, `{ complete: false, reason }` for a settled run that has none, and
 * null while the run is still live, paused, queued or finishing.
 */
export function proofPackView(run: { id: string; status: CodingRunStatus }): ProofPack | ProofPackMissing | null {
  if (!isSettled(run.status)) return null;
  return readProofPack(run.id) ?? { complete: false, reason: NO_PROOF_PACK_REASON };
}

/**
 * A tmp name nobody can guess (a run writes in this folder too), created with
 * 'wx' — O_EXCL, so never through a link or over a file somebody left there.
 */
function writeAtomic(dir: string, name: string, body: string): void {
  const tmp = path.join(dir, `.${name}.${process.pid}-${randomBytes(8).toString("hex")}.tmp`);
  let created = false;
  try {
    // Opened first: a write that fails after the open (disk full) still leaves a file of ours to remove.
    const fd = fs.openSync(tmp, "wx", 0o644);
    created = true;
    try {
      fs.writeFileSync(fd, body);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, path.join(dir, name));
  } catch (err) {
    // Only our own file goes: a 'wx' that failed created nothing.
    if (created) try { fs.unlinkSync(tmp); } catch { /* already gone */ }
    throw err;
  }
}

/**
 * Write a run's pack — the box's own copy first, then the exports
 * `proof-pack.md` and `proof-pack.json`, each renamed into place over whatever
 * was there (a run's own file of that name included). Answers whether all
 * three landed. Never throws.
 */
export function writeProofPack(pack: ProofPack): boolean {
  if (!ARTIFACT_RUN_ID_RE.test(pack.runId)) return false;
  try {
    const own = proofPacksDir();
    const dir = artifactsDir(pack.runId);
    fs.mkdirSync(own, { recursive: true, mode: 0o700 });
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const json = `${JSON.stringify(pack, null, 2)}\n`;
    writeAtomic(own, `${pack.runId}.json`, json);
    writeAtomic(dir, PROOF_PACK_MD_FILE, renderProofPackMarkdown(pack));
    writeAtomic(dir, PROOF_PACK_FILE, json);
    return true;
  } catch (err) {
    console.warn(`[coding-agent] could not save the proof pack of ${pack.runId}:`, err instanceof Error ? err.message : err);
    return false;
  }
}

// ─── The diff ────────────────────────────────────────────────────────────────

/**
 * A git look in `directory`, with no prompt, no system config, no colour, no
 * fsmonitor helper and no signature check (and the diff with no external diff
 * or textconv driver): the run can write its folder's
 * .git/config, and a helper named there would run as the web server.
 */
function gitLook(directory: string, args: string[], raw = false) {
  return runChild("git", ["-C", directory, "-c", "core.fsmonitor=false", "-c", "log.showSignature=false", "-c", "core.quotePath=false", ...args], {
    timeoutMs: GIT_TIMEOUT_MS,
    rawStdout: raw,
    env: {
      PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
      HOME: process.env.HOME ?? "/tmp",
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_NOSYSTEM: "1",
      NO_COLOR: "1",
      LANG: "C",
    },
  });
}

/** Where a run's change can be read: the folder it worked in, or — once that is gone — its branch in the project. */
export interface ProofDiffSource {
  /** The commit the folder stood at when the run began (CodingRun.headAtStart). */
  base: string | null;
  directory: string;
  /** Its copy's project and branch, read when the copy is gone. */
  worktree?: { project: string; branch: string; branchRemoved?: boolean } | null;
  multiFolder?: boolean;
}

/** Every changed file with its line counts, and the commits, from the run's start to its branch tip; or why not. */
export async function proofDiff(source: ProofDiffSource): Promise<Exclude<ProofPackFacts["diff"], ProofAbsent> | ProofAbsent> {
  if (source.multiFolder) return { status: "missing", reason: "a multi-folder run's changes are per repository: see each repository's branch" };
  if (!source.base || !COMMIT_RE.test(source.base)) return { status: "missing", reason: "the commit the run started from is not known (no git repository, or no commit yet, when it began)" };
  let where: { dir: string; tip: string } | null = null;
  if (fs.existsSync(source.directory)) where = { dir: source.directory, tip: "HEAD" };
  else if (source.worktree && !source.worktree.branchRemoved && BRANCH_RE.test(source.worktree.branch) && !source.worktree.branch.includes("..") && fs.existsSync(source.worktree.project)) {
    where = { dir: source.worktree.project, tip: source.worktree.branch };
  }
  if (!where) return { status: "missing", reason: "the run's folder and its branch are gone" };
  try {
    // The tip read ONCE: the three looks below describe the same commit even if the branch moves meanwhile.
    const tipAt = await gitLook(where.dir, ["rev-parse", "--verify", "--quiet", `${where.tip}^{commit}`]);
    const tip = tipAt.stdout.trim();
    if (tipAt.code !== 0 || !COMMIT_RE.test(tip)) return { status: "missing", reason: tipAt.startFailed ? "git is not available on this box" : "git could not read the tip of the run's work" };
    const range = `${source.base}..${tip}`;
    const [numstat, log, counted] = await Promise.all([
      gitLook(where.dir, ["diff", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", "--numstat", "--relative", "-z", range], true),
      gitLook(where.dir, ["log", "--no-color", "--format=%h%x09%s", `-n${MAX_PROOF_COMMITS}`, range]),
      gitLook(where.dir, ["rev-list", "--count", range]),
    ]);
    if (numstat.code !== 0) return { status: "missing", reason: numstat.startFailed ? "git is not available on this box" : "git could not compare the run's work with where it started" };
    const files: ProofDiffFile[] = [];
    for (const entry of numstat.stdout.split("\0")) {
      const m = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(entry.replace(/^\n+/, ""));
      if (!m) continue;
      files.push({ path: m[3], added: m[1] === "-" ? 0 : Number(m[1]), removed: m[2] === "-" ? 0 : Number(m[2]) });
    }
    const commits: ProofCommit[] = log.code !== 0 ? [] : log.stdout.split("\n").map((l) => l.split("\t")).filter((p) => /^[0-9a-f]{4,64}$/.test(p[0])).map(([sha, ...rest]) => ({ sha, subject: rest.join("\t").slice(0, 300) }));
    // A count git could not give is the listed commits only where the list is whole; else the pack says so.
    const listed = log.code === 0;
    const exact = counted.code === 0 && /^\d+$/.test(counted.stdout.trim());
    const commitCount = exact ? Number(counted.stdout.trim()) : commits.length;
    let reason: string | null = null;
    if (!listed) reason = exact ? "git could not list the run's commits (they are counted)" : "git could not list or count the run's commits";
    else if (!exact && commits.length >= MAX_PROOF_COMMITS) reason = `git could not count the run's commits: at least ${commits.length}`;
    return { files, commits, commitCount, reason };
  } catch {
    return { status: "missing", reason: "git could not compare the run's work with where it started" };
  }
}

// ─── The project's proof command ─────────────────────────────────────────────

export interface ProofCommandOptions {
  runId: string;
  /** The finish steps' sandbox (setpriv), asked for only once the command is about to run. */
  sandbox: () => Promise<DeliverableSandbox | null>;
  timeoutSec: number;
  /** Takes the run's secrets out of what is kept. */
  scrub: (text: string) => string;
}

/** A file name as a kept proof file: letters, digits, dot, dash and underscore, and short enough to list. */
function proofFileName(name: string, taken: ReadonlySet<string>): string {
  const safe = name.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[.-]+/, "").slice(0, 80) || "file";
  let out = `${PROOF_FILE_PREFIX}${safe}`;
  for (let n = 2; taken.has(out); n += 1) out = `${PROOF_FILE_PREFIX}${n}-${safe}`;
  return out;
}

/**
 * Move what the command left in its folder to the evidence folder's top level
 * as `proof-file-<name>`: regular files only (no link, no folder), at most
 * MAX_PROOF_FILES of at most MAX_PROOF_FILE_BYTES each. A previous pack's
 * proof files go first. Answers the kept names and how many were left out.
 */
async function keepProofFiles(from: string, evidence: string): Promise<{ kept: string[]; dropped: number }> {
  for (const old of await fsp.readdir(evidence).catch(() => [] as string[])) {
    if (old.startsWith(PROOF_FILE_PREFIX)) await fsp.rm(path.join(evidence, old), { force: true, recursive: true }).catch(() => {});
  }
  const kept: string[] = [];
  let dropped = 0;
  const names = (await fsp.readdir(from).catch(() => [] as string[])).sort();
  for (const name of names) {
    const src = path.join(from, name);
    const stat = await fsp.lstat(src).catch(() => null);
    if (!stat || !stat.isFile() || stat.size > MAX_PROOF_FILE_BYTES || kept.length >= MAX_PROOF_FILES) {
      dropped += 1;
      continue;
    }
    const target = proofFileName(name, new Set(kept));
    const dest = path.join(evidence, target);
    try {
      await fsp.rename(src, dest);
      // Looked at again where it landed: a process of the command's could have swapped it in between.
      const landed = await fsp.lstat(dest);
      if (!landed.isFile() || landed.size > MAX_PROOF_FILE_BYTES) {
        await fsp.rm(dest, { force: true, recursive: true });
        dropped += 1;
        continue;
      }
      kept.push(target);
    } catch {
      dropped += 1;
    }
  }
  return { kept, dropped };
}

/**
 * Run the project's proof command ONCE in `directory`, in the finish steps'
 * sandbox at low priority, within its time box. `CLAWBOX_PROOF_DIR` names a
 * fresh dot-folder in the evidence folder for files to attach; what it leaves
 * there is kept (keepProofFiles) and the folder removed. The output's tail is
 * scrubbed of the run's secrets. Never throws, and never fails the run: a
 * command that could not run is a missing section with its reason.
 */
export async function runProofCommand(directory: string, command: string, opts: ProofCommandOptions): Promise<Exclude<ProofPackFacts["custom"], ProofAbsent> | ProofAbsent> {
  if (!fs.existsSync(directory)) return { status: "missing", reason: "the run's folder is gone" };
  const box = await opts.sandbox().catch(() => null);
  if (!box) return { status: "missing", reason: "this box has no sandbox (setpriv) to run the proof command in" };
  let evidence: string;
  let drop: string;
  try {
    evidence = artifactsDir(opts.runId);
    await fsp.mkdir(evidence, { recursive: true, mode: 0o700 });
    drop = await fsp.mkdtemp(path.join(evidence, ".proof-files-"));
  } catch (err) {
    return { status: "missing", reason: `the evidence folder could not take its files: ${opts.scrub(err instanceof Error ? err.message : String(err))}` };
  }
  const started = Date.now();
  try {
    const launch = await finishStepLauncher(null).catch(() => ({ prefix: [] as string[], unit: null }));
    let ran;
    try {
      ran = await runSandboxed(directory, command, { ...box, env: { ...box.env, CLAWBOX_PROOF_DIR: drop } }, {
        timeoutMs: opts.timeoutSec * 1000,
        keepChars: PROOF_OUTPUT_CHARS * 2,
        prefix: launch.prefix,
      });
    } catch (err) {
      ran = { code: null, output: "", timedOut: false, error: err instanceof Error ? err.message : String(err) };
    }
    const durationMs = Date.now() - started;
    if (ran.error !== null) return { status: "missing", reason: `the proof command could not be started: ${opts.scrub(ran.error)}` };
    const files = await keepProofFiles(drop, evidence);
    const reasons = [
      ran.timedOut ? `it did not finish within ${opts.timeoutSec} s` : ran.code !== 0 ? `it exited ${ran.code ?? "without a code"}` : null,
      files.dropped > 0 ? `${files.dropped} of its files were not kept (at most ${MAX_PROOF_FILES} regular files of ${MAX_PROOF_FILE_BYTES / (1024 * 1024)} MB each)` : null,
    ].filter(Boolean);
    return {
      command,
      exitCode: ran.code,
      timedOut: ran.timedOut,
      durationMs,
      output: opts.scrub(ran.output).trim().slice(-PROOF_OUTPUT_CHARS),
      files: files.kept,
      reason: reasons.length ? reasons.join("; ") : null,
    };
  } finally {
    await fsp.rm(drop, { recursive: true, force: true }).catch(() => {});
  }
}

// ─── Screenshots ─────────────────────────────────────────────────────────────

/** What the box's screenshot taker is asked for: the run's pages a change to the interface touched. */
export interface ProofScreensRequest {
  runId: string;
  directory: string;
  /** Every file the run changed, relative to its folder. */
  changedFiles: string[];
  /** scripts/clawbox-preview.mjs: the bounded preview server a run's pages are served with. */
  previewScript: string;
  sandbox: DeliverableSandbox;
  /** A launcher to run its commands under (low priority). */
  prefix?: readonly string[];
  deadlineMs?: number;
  /** Told of each shot as it is saved, so the pack keeps them if it stops waiting. */
  onShot?: (shot: ProofShot) => void;
}

/** The screenshot taker: the shots it saved in the evidence folder, or none and why. */
export type CaptureScreens = (request: ProofScreensRequest) => Promise<{ shots: ProofShot[]; reason: string | null }>;

// ─── The builder ─────────────────────────────────────────────────────────────

/** What the builder reads off a run record. */
export interface ProofPackRun {
  id: string;
  directory: string;
  headAtStart: string | null;
  multiFolder?: unknown;
  worktree: { project: string; branch: string; branchRemoved?: boolean } | null;
  pr: { number: number | null; url: string | null } | null;
  finishSteps: FinishStepsRecord | null;
  acceptance: RunAcceptance | null;
}

/** What the heavy parts — the proof command and the screenshots — run with. */
export interface ProofPackHeavy {
  sandbox: () => Promise<DeliverableSandbox | null>;
  scrub: (text: string) => string;
  previewScript: string;
  /** The box's screenshot taker; absent where it has none. */
  captureScreens?: CaptureScreens | null;
}

export interface CollectProofPackOptions {
  /** The box is done with this pack (see ProofPack.complete); else `reason` says why not. */
  complete: boolean;
  reason?: string | null;
  /** The project its settings are read under (coding-agent.ts proofProjectFor). */
  project: ProofProject | null;
  /** Decided by the runner where a section does not apply to this run; absent: read from the record. */
  finishSteps?: ProofAbsent | null;
  acceptance?: ProofAbsent | null;
  diff?: ProofAbsent | null;
  /** How to take the heavy parts, or why they are not taken this time. */
  heavy: ProofPackHeavy | ProofAbsent;
  now?: number;
}

function heavyAbsent(heavy: ProofPackHeavy | ProofAbsent): heavy is ProofAbsent {
  return "status" in heavy;
}

/** A promise that gives up after `ms`, answering `late` instead. */
async function within<T>(work: Promise<T>, ms: number, late: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<T>((resolve) => { timer = setTimeout(() => resolve(late), ms); timer.unref?.(); })]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Gather a run's pack: the finish steps and acceptance checks off its record,
 * its diff from git, then — where the project has them and this write takes
 * them — its proof command and its screenshots. Every section ends present,
 * missing or not applicable with its reason. Never throws.
 */
export async function collectProofPack(run: ProofPackRun, opts: CollectProofPackOptions): Promise<ProofPack> {
  let why = "";
  const read = await readProjectProofPack(opts.project).catch((err: unknown) => {
    why = err instanceof Error ? err.message : String(err);
    return null;
  });
  const settings = read ?? parseProjectProofPack(null);
  // A project's settings that could not be read: nothing the owner may have switched off (screenshots are on by default) is run or taken.
  const unread: ProofAbsent | null = read ? null : { status: "missing", reason: `not taken: ${why}` };
  const diff =opts.diff ?? await proofDiff({ base: run.headAtStart, directory: run.directory, worktree: run.worktree, multiFolder: !!run.multiFolder }).catch(() => ({ status: "missing" as const, reason: "git could not compare the run's work with where it started" }));
  const finishSteps: ProofPackFacts["finishSteps"] = opts.finishSteps ?? run.finishSteps ?? { status: "missing", reason: "no finish-step results are on the run's record" };
  const acceptance = opts.acceptance ?? acceptanceProofFacts(run.acceptance);

  let custom: ProofPackFacts["custom"];
  if (unread) custom = unread;
  else if (!settings.command) custom = { status: "not_applicable", reason: "the project set no proof command" };
  else if (heavyAbsent(opts.heavy)) custom = opts.heavy;
  else {
    const heavy = opts.heavy;
    custom = await runProofCommand(run.directory, settings.command, { runId: run.id, sandbox: heavy.sandbox, timeoutSec: settings.timeoutSec, scrub: heavy.scrub })
      .catch((err: unknown) => ({ status: "missing" as const, reason: `the proof command could not be run: ${heavy.scrub(err instanceof Error ? err.message : String(err))}` }));
  }

  let screens: ProofPackFacts["screens"];
  const changed = "status" in diff ? null : diff.files.map((f) => f.path);
  if (unread) screens = unread;
  else if (!settings.screens) screens = { status: "not_applicable", reason: "screenshots are switched off for this project" };
  else if (!changed) screens = { status: "missing", reason: "the files the run changed are not known, so the pages to look at are not either" };
  else if (changed.length === 0) screens = { status: "not_applicable", reason: "the run changed no files" };
  else if (interfaceFiles(changed).length === 0) screens = { status: "not_applicable", reason: "no file the run changed shows on a screen" };
  else if (heavyAbsent(opts.heavy)) screens = opts.heavy;
  else if (!opts.heavy.captureScreens) screens = { status: "missing", reason: "this box does not take screenshots for proof packs" };
  else if (!fs.existsSync(run.directory)) screens = { status: "missing", reason: "the run's folder is gone" };
  else {
    const heavy = opts.heavy;
    const capture = heavy.captureScreens!;
    screens = await (async (): Promise<ProofPackFacts["screens"]> => {
      const box = await heavy.sandbox().catch(() => null);
      if (!box) return { status: "missing", reason: "this box has no sandbox (setpriv) to serve the run's pages in" };
      const launch = await finishStepLauncher(null).catch(() => ({ prefix: [] as string[], unit: null }));
      // The shots saved so far: what the pack keeps when the camera's cleanup outlasts the wait below.
      const saved: ProofShot[] = [];
      const late = { shots: saved, reason: `the screenshots were not finished within ${Math.round(PROOF_SCREENS_DEADLINE_MS / 60_000)} minutes` };
      const taken = await within(
        capture({ runId: run.id, directory: run.directory, changedFiles: changed, previewScript: heavy.previewScript, sandbox: box, prefix: launch.prefix, deadlineMs: PROOF_SCREENS_DEADLINE_MS, onShot: (shot) => saved.push(shot) }),
        PROOF_SCREENS_DEADLINE_MS + 15_000,
        late,
      );
      return { shots: Array.isArray(taken?.shots) ? [...taken.shots] : [], reason: taken?.reason ? heavy.scrub(taken.reason) : null };
    })().catch((err: unknown) => ({ status: "missing" as const, reason: `the screenshots could not be taken: ${heavy.scrub(err instanceof Error ? err.message : String(err))}` }));
  }

  return buildProofPack({
    runId: run.id,
    writtenAt: opts.now ?? Date.now(),
    complete: opts.complete,
    reason: opts.reason ?? null,
    finishSteps,
    acceptance,
    diff,
    screens,
    custom,
    pr: run.pr,
  });
}

// ─── The public part ─────────────────────────────────────────────────────────

/**
 * The public part of each run's pack as the project publishes it, ready for
 * GitHub (redactForGitHub, quoted values too): one section per run that has a
 * pack, none under `none`. Never throws.
 */
export async function publicProofSections(runIds: readonly string[], project: ProofProject | null): Promise<string[]> {
  try {
    const { publish } = await readProjectProofPack(project);
    if (publish === "none") return [];
    const hostNames = boxHostNames();
    const out: string[] = [];
    for (const id of runIds) {
      const pack = readProofPack(id);
      const section = pack ? publicProofSection(pack, publish, { hostNames }) : null;
      if (section) out.push(redactForGitHub(section, { quotedValues: true }));
    }
    return out;
  } catch (err) {
    console.warn("[coding-agent] could not read the proof packs for a pull request:", err instanceof Error ? err.message : err);
    return [];
  }
}
