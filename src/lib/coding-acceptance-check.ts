/**
 * The side-effecting half of ./coding-acceptance: reading the list the builder
 * drafted, the checker's throwaway checkout of a run's branch, and the hook a
 * round-cap module answers. Server only — nothing in the browser bundle may
 * import it, for the reason ./coding-deliverable-check is split from
 * ./coding-deliverable.
 *
 * It does not import ./coding-agent (which imports it): the runner hands in
 * what it knows, as it does for the deliverable checker.
 */

import fs from "fs";
import path from "./runtime-path";
import { processStore } from "./process-store";
import { gitIn, removeWorktree, withDirLock, WORKTREES_DIR } from "./coding-team-worktree";
import { linkSharedNodeModules } from "./coding-run-worktree";
import {
  ACCEPTANCE_DRAFT_FILE,
  MAX_ACCEPTANCE_DRAFT_BYTES,
  checkCheckoutName,
  isCheckCheckoutPath,
  readAcceptanceInput,
  readRoundDecision,
  type AcceptanceInput,
  type AcceptanceRoundDecision,
  type AcceptanceRoundHook,
} from "./coding-acceptance";

/** Where the builder drafts its list: its own evidence folder. */
export function acceptanceDraftPath(evidenceDir: string): string {
  return path.join(evidenceDir, ACCEPTANCE_DRAFT_FILE);
}

/** What one look at the draft file found, and the file's identity so the same refusal is said once. */
export interface DraftLook {
  /** Null when there is no file; else the reader's verdict on it. */
  read: AcceptanceInput | null;
  /** `<mtime>:<size>` of the file looked at, or null when there is none. */
  signature: string | null;
}

/**
 * Read the builder's draft out of its evidence folder.
 *
 * The folder is the RUN's to write, so the file is untrusted: never followed
 * through a link (a link could point at a file the box guards, and the reader
 * would then quote it back in a refusal), a regular file only, bounded in
 * size, and parsed by the one reader every list goes through — held to the
 * 3-5 checks the builder was asked for. Never throws: a draft that cannot be
 * read is a refusal with a reason, and no file is null.
 */
export function readAcceptanceDraft(evidenceDir: string): DraftLook {
  const file = acceptanceDraftPath(evidenceDir);
  const notPlain = (signature: string): DraftLook => ({ read: { ok: false, code: "bad_list", error: `${ACCEPTANCE_DRAFT_FILE} is not a plain file.` }, signature });
  // ONE descriptor, opened without following a link: the file that is checked
  // is the file that is read, never a name looked at twice. Non-blocking, so a
  // pipe put there cannot hold the settle.
  let fd: number;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    // No file is no draft; a link (ELOOP) or a file that cannot be opened is refused.
    return code === "ENOENT" || code === "ENOTDIR" ? { read: null, signature: null } : notPlain(String(code ?? "unreadable"));
  }
  try {
    const stat = fs.fstatSync(fd);
    const signature = `${stat.mtimeMs}:${stat.size}`;
    if (!stat.isFile()) return notPlain(signature);
    if (stat.size > MAX_ACCEPTANCE_DRAFT_BYTES) {
      return { read: { ok: false, code: "bad_list", error: `${ACCEPTANCE_DRAFT_FILE} is larger than ${MAX_ACCEPTANCE_DRAFT_BYTES} bytes.` }, signature };
    }
    let raw: unknown;
    try {
      // Bounded by the size just read from the same descriptor.
      const buf = Buffer.alloc(stat.size);
      let read = 0;
      while (read < buf.length) {
        const n = fs.readSync(fd, buf, read, buf.length - read, read);
        if (n === 0) break;
        read += n;
      }
      raw = JSON.parse(buf.subarray(0, read).toString("utf-8"));
    } catch {
      return { read: { ok: false, code: "bad_list", error: `${ACCEPTANCE_DRAFT_FILE} is not valid JSON.` }, signature };
    }
    return {
      read: readAcceptanceInput(raw, "agent", { drafted: true }) ?? { ok: false, code: "bad_list", error: `${ACCEPTANCE_DRAFT_FILE} holds no checks.` },
      signature,
    };
  } finally {
    try { fs.closeSync(fd); } catch { /* already closed */ }
  }
}

/** Why a checker's checkout or copy was not made where `checkerRoot` refused. */
const CHECKER_ROOT_REFUSED = `${WORKTREES_DIR} is not a folder of the project's own: it, or a folder above it, is a link or not a folder, or could not be made`;

/**
 * `<root>/.clawbox/worktrees` — made where it is missing when `create` — as
 * REAL folders: each ancestor of a checker's checkout or copy below the root
 * is a folder of its own, never a link, so it resolves inside the root. The
 * root may be a run's folder, the builder's to write: a `.clawbox` it made a
 * link would carry the server's create, copy and remove wherever the link
 * points. Null: refused.
 */
function checkerRoot(root: string, create: boolean): string | null {
  const base = path.resolve(root);
  let at = base;
  for (const part of WORKTREES_DIR.split(path.sep)) {
    at = path.join(at, part);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(at);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT" || !create) return null;
      try {
        fs.mkdirSync(at);
        stat = fs.lstatSync(at);
      } catch {
        return null;
      }
    }
    if (!stat.isDirectory()) return null;
  }
  try {
    return fs.realpathSync(at) === path.join(fs.realpathSync(base), WORKTREES_DIR) ? at : null;
  } catch {
    return null;
  }
}

/**
 * A throwaway checkout of a run's branch for its checker, the way a coding
 * team's shell reviewer gets one: `<project>/.clawbox/worktrees/check-<runId>-<n>`,
 * DETACHED at the branch's tip — the run's own copy has the branch checked out,
 * and nothing the checker commits must land on it — with the project's
 * node_modules linked in, so the project's checks run without an install.
 */
export async function addCheckCheckout(project: string, branch: string, runId: string, round: number): Promise<{ ok: true; path: string } | { ok: false; detail: string }> {
  const target = path.join(path.resolve(project), WORKTREES_DIR, checkCheckoutName(runId, round));
  return withDirLock(project, async () => {
    if (!checkerRoot(project, true)) return { ok: false as const, detail: CHECKER_ROOT_REFUSED };
    // One left by a checker whose settle never came (the box went down under
    // it): it is the checker's own, and nothing in it is kept.
    if (fs.existsSync(target)) {
      await gitIn(project, ["worktree", "remove", "--force", target]);
      await gitIn(project, ["worktree", "prune"]);
    }
    const added = await gitIn(project, ["worktree", "add", "--detach", target, branch]);
    if (added.code !== 0) {
      return { ok: false as const, detail: (added.stderr || added.stdout || "git worktree add failed").trim().split("\n")[0].slice(0, 200) };
    }
    linkSharedNodeModules(project, target);
    return { ok: true as const, path: target };
  });
}

/** The most a throwaway copy of a run's folder may hold, and how long making it may take. */
export const MAX_CHECK_COPY_ENTRIES = 20_000;
export const MAX_CHECK_COPY_BYTES = 256 * 1024 * 1024;
export const MAX_CHECK_COPY_MS = 60_000;

/**
 * A throwaway COPY of a run's folder for its checker, where no checkout of a
 * branch can be made (a plain folder, a run whose commit failed, a
 * multi-folder run): at `<folder>/.clawbox/worktrees/check-<runId>-<n>`, the
 * same name a checkout gets, so the checker's shell writes only there.
 * Left out: `.clawbox`, the root's node_modules (linked in instead, as a
 * checkout's is), every `.git` (a gitfile would point back at the run's own
 * repository) and anything that is not a file, a folder or a link. A link is
 * kept only when it is relative and resolves inside the copy; one that does
 * not makes the copy fail, so the checker reads in place instead. Bounded in entries, bytes and
 * time; past any bound nothing is left behind and the answer says why.
 */
export async function addCheckCopy(folder: string, runId: string, round: number): Promise<{ ok: true; path: string } | { ok: false; detail: string }> {
  const root = path.resolve(folder);
  const target = path.join(root, WORKTREES_DIR, checkCheckoutName(runId, round));
  const deadline = Date.now() + MAX_CHECK_COPY_MS;
  let entries = 0;
  let bytes = 0;
  const walk = async (from: string, to: string): Promise<void> => {
    for (const e of await fs.promises.readdir(from, { withFileTypes: true })) {
      if (e.name === ".git" || (from === root && (e.name === ".clawbox" || e.name === "node_modules"))) continue;
      if (++entries > MAX_CHECK_COPY_ENTRIES) throw new Error(`the folder holds more than ${MAX_CHECK_COPY_ENTRIES} entries`);
      if (Date.now() > deadline) throw new Error(`copying the folder took longer than ${MAX_CHECK_COPY_MS / 1000} s`);
      const src = path.join(from, e.name);
      const dst = path.join(to, e.name);
      if (e.isDirectory()) {
        await fs.promises.mkdir(dst);
        await walk(src, dst);
      } else if (e.isFile()) {
        bytes += (await fs.promises.lstat(src)).size;
        if (bytes > MAX_CHECK_COPY_BYTES) throw new Error(`the folder holds more than ${MAX_CHECK_COPY_BYTES / (1024 * 1024)} MB`);
        await fs.promises.copyFile(src, dst);
      } else if (e.isSymbolicLink()) {
        // Kept, as the same relative link, only when it resolves to something
        // the copy holds too; any other link is no copy at all — never an
        // incomplete project reported as one (the read-only fallback then).
        const target = await fs.promises.readlink(src);
        const rel = path.relative(root, path.resolve(path.dirname(src), target));
        const parts = rel.split(path.sep);
        if (path.isAbsolute(target) || rel === "" || parts[0] === ".." || parts[0] === ".clawbox" || parts.includes(".git")) {
          throw new Error(`${path.relative(root, src)} links to something the copy does not hold`);
        }
        await fs.promises.symlink(target, dst);
      }
    }
  };
  // Nothing is made, copied or removed until the folder it goes in is the run's own.
  if (!checkerRoot(root, true)) return { ok: false, detail: CHECKER_ROOT_REFUSED };
  try {
    // One left by a checker whose settle never came: it is the checker's own.
    fs.rmSync(target, { recursive: true, force: true });
    fs.mkdirSync(target, { recursive: true });
    await walk(root, target);
    linkSharedNodeModules(root, target);
    return { ok: true, path: target };
  } catch (err) {
    try { fs.rmSync(target, { recursive: true, force: true }); } catch { /* best effort */ }
    return { ok: false, detail: (err instanceof Error ? err.message : String(err)).split("\n")[0].slice(0, 200) };
  }
}

/**
 * The checker's checkout or copy gone, its files and git's record of it. Only
 * where it was made — in the project's own worktrees folder, reached through
 * no link (`checkerRoot`) — else it is left. Never throws.
 */
export async function removeCheckCheckout(project: string, checkout: string): Promise<void> {
  if (path.dirname(path.resolve(checkout)) !== path.join(path.resolve(project), WORKTREES_DIR) || !checkerRoot(project, false)) {
    console.error(`[coding-agent] ${checkout} is not removed: it is not in ${project}'s own ${WORKTREES_DIR} folder`);
    return;
  }
  try {
    await removeWorktree(project, checkout);
  } catch {
    // Left for the folder janitor: an idle detached worktree with no work in it.
  }
  // A copy is no worktree git knows: its files go here. Only a checker's own folder.
  try {
    if (isCheckCheckoutPath(checkout) && fs.existsSync(checkout)) fs.rmSync(checkout, { recursive: true, force: true });
  } catch {
    // Left for the folder janitor.
  }
}

// ── The round hook ───────────────────────────────────────────────────────────

/**
 * Per PROCESS, not per module copy: the module that sets the hook and the
 * route that settles a run may load different copies of this file
 * (process-store.ts).
 */
const roundHook = processStore("coding-acceptance:round-hook", () => ({ hook: null as AcceptanceRoundHook | null }));

/**
 * Hand the box a round-cap hook, or take it back with null.
 *
 * Asked each time a checker failed checks, BEFORE anything is handed back to
 * the builder, with the run's id and `{ source: "checker", openPoint }` — the
 * failed checks on one line. It answers `{ action: "off" }` (the box's own
 * one-round rule decides), `{ action: "fix", round, max }` (hand them back,
 * this is round `round` of `max`) or `{ action: "stop", rounds, max, detail }`
 * (hand nothing back: the run ends `gave_up` with `detail` in its reason).
 */
export function setAcceptanceRoundHook(hook: AcceptanceRoundHook | null): void {
  roundHook.hook = hook;
}

/**
 * The hook's decision, or null when there is no hook, it threw, or it answered
 * something that is not one of its three shapes — the box's own rule then
 * decides. A hook can never make a run fail: it can only say how many rounds.
 */
export async function askAcceptanceRound(runId: string, openPoint: string): Promise<AcceptanceRoundDecision | null> {
  const hook = roundHook.hook;
  if (!hook) return null;
  try {
    return readRoundDecision(await hook(runId, { source: "checker", openPoint }));
  } catch (err) {
    console.error(`[coding-agent] ${runId}: the acceptance round hook failed:`, err instanceof Error ? err.message : err);
    return null;
  }
}
