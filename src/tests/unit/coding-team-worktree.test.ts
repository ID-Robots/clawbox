/**
 * The team's git plumbing against a REAL repository in a temp folder: the
 * team branch, a worker's worktree and branch, the merge home, a conflict
 * aborted rather than guessed at, and the worktree's removal.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { addWorkerWorktree, adoptOwnBranchWork, changedFiles, committableFiles, ensureTeamBranch, forkBase, gitIn, harvestWorktree, isGeneratedArtifact, mergeWorkerBranch, ownBranchWork, readCheckout, removeWorktree, teamBranchName, workerBranchName, worktreeAppId } from "@/lib/coding-team-worktree";
import { readRunMarker, writeRunMarker } from "@/lib/coding-folder-kind";

// Starts a real process (bash / python3 / node / git): vitest's 5 s test and
// 10 s hook defaults are not enough on a loaded CI runner. See
// src/tests/unit/test-timeout-hygiene.test.ts.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

let dir: string;
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@x", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@x" } }).trim();

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "team-wt-"));
  git(dir, "init", "-q", "-b", "master");
  git(dir, "config", "user.email", "t@x");
  git(dir, "config", "user.name", "t");
  fs.writeFileSync(path.join(dir, "index.html"), "<h1>Hello</h1>\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "first");
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("a coding team's git plumbing", () => {
  it("forks the team branch from the checkout, gives a worker a worktree on its own branch, and merges it home", async () => {
    const team = await ensureTeamBranch(dir, "team-abc");
    expect(team).toEqual({ ok: true, branch: teamBranchName("team-abc"), base: "master" });
    expect(git(dir, "rev-parse", "--abbrev-ref", "HEAD")).toBe("clawbox/team-abc");
    // .clawbox/ is kept out of git status without touching the project's .gitignore.
    expect(fs.readFileSync(path.join(dir, ".git", "info", "exclude"), "utf8")).toContain("/.clawbox/");

    const wt = await addWorkerWorktree(dir, "team-abc", "t1", 1);
    expect(wt).toMatchObject({ ok: true, path: path.join(dir, ".clawbox", "worktrees", "t1-1"), branch: workerBranchName("team-abc", "t1", 1) });
    if (!wt.ok) return;
    expect(git(wt.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe("clawbox/team-abc-t1-1");
    fs.writeFileSync(path.join(wt.path, "app.js"), "console.log(1)\n");
    git(wt.path, "add", "-A");
    git(wt.path, "commit", "-q", "-m", "Coding agent: wire app.js");
    expect(await changedFiles(dir, wt.branch)).toEqual(["app.js"]);
    expect(git(dir, "status", "--porcelain")).toBe("");

    const merged = await mergeWorkerBranch(dir, wt.branch, "Coding team team-abc: t1");
    expect(merged).toEqual({ ok: true, merged: true });
    expect(fs.existsSync(path.join(dir, "app.js"))).toBe(true);
    expect(git(dir, "log", "-1", "--format=%s")).toBe("Coding team team-abc: t1");
    await removeWorktree(dir, wt.path);
    expect(fs.existsSync(wt.path)).toBe(false);
    // The branch stays as history.
    expect(git(dir, "branch", "--list", "clawbox/team-abc-t1-1")).toContain("t1-1");
  });

  it("commits what lay uncommitted in the checkout before a merge, so a file the worker also brought does not block it", async () => {
    const made = await ensureTeamBranch(dir, "team-x");
    expect(made.ok).toBe(true);
    const wt = await addWorkerWorktree(dir, "team-x", "t1", 1);
    if (!wt.ok) throw new Error(wt.detail);
    // The worker writes its file AND a robots.txt; meanwhile the same
    // robots.txt landed in the team's checkout, uncommitted.
    fs.writeFileSync(path.join(wt.path, "index.html"), "<h1>hi</h1>\n");
    fs.writeFileSync(path.join(wt.path, "robots.txt"), "User-agent: *\n");
    git(wt.path, "add", "-A");
    git(wt.path, "commit", "-q", "-m", "worker: index and robots.txt");
    fs.writeFileSync(path.join(dir, "robots.txt"), "User-agent: *\n");
    const merged = await mergeWorkerBranch(dir, wt.branch, "merge t1");
    expect(merged).toEqual({ ok: true, merged: true });
    expect(fs.readFileSync(path.join(dir, "index.html"), "utf8")).toBe("<h1>hi</h1>\n");
    expect(fs.readFileSync(path.join(dir, "robots.txt"), "utf8")).toBe("User-agent: *\n");
    // The stray file went on the team branch in a commit of its own, before the merge.
    expect(git(dir, "log", "--oneline", "-3")).toMatch(/files present in the checkout before a merge/);
    expect(git(dir, "status", "--porcelain")).toBe("");
  });

  /** What the box draws into the team's checkout at a run's start, while the workers are out in their worktrees. */
  const drawBoxFavicons = () => {
    fs.writeFileSync(path.join(dir, "favicon.png"), "box-png");
    fs.writeFileSync(path.join(dir, "favicon.ico"), "box-ico");
  };
  const untracked = () => git(dir, "ls-files", "--others", "--exclude-standard").split("\n").filter(Boolean).sort();
  /** A worker of `team-x` with one commit holding `files`. */
  async function workerWith(files: Record<string, string>) {
    const wt = await addWorkerWorktree(dir, "team-x", "t1", 1);
    if (!wt.ok) throw new Error(wt.detail);
    for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(wt.path, name), text);
    git(wt.path, "add", "-A");
    git(wt.path, "commit", "-q", "-m", "worker's work");
    return wt;
  }

  it("never commits the box's untracked favicons at the root before a merge, and makes no commit when they are all that lay there", async () => {
    expect((await ensureTeamBranch(dir, "team-x")).ok).toBe(true);
    const wt = await workerWith({ "app.js": "console.log(1)\n" });
    drawBoxFavicons();
    expect(await mergeWorkerBranch(dir, wt.branch, "merge t1")).toEqual({ ok: true, merged: true });
    expect(fs.existsSync(path.join(dir, "app.js"))).toBe(true);
    expect(git(dir, "log", "--format=%s")).not.toMatch(/files present in the checkout before a merge/);
    expect(git(dir, "log", "--all", "--format=", "--name-only")).not.toMatch(/favicon/);
    expect(untracked()).toEqual(["favicon.ico", "favicon.png"]);
    expect(fs.readFileSync(path.join(dir, "favicon.png"), "utf8")).toBe("box-png");
  });

  it("still commits every other stray file before a merge — a favicon in a sub-folder included — and leaves only the root favicons out", async () => {
    expect((await ensureTeamBranch(dir, "team-x")).ok).toBe(true);
    const wt = await workerWith({ "app.js": "console.log(1)\n" });
    drawBoxFavicons();
    fs.writeFileSync(path.join(dir, "notes.txt"), "lay here\n");
    fs.mkdirSync(path.join(dir, "assets"));
    fs.writeFileSync(path.join(dir, "assets", "favicon.png"), "the project's own");
    expect(await mergeWorkerBranch(dir, wt.branch, "merge t1")).toEqual({ ok: true, merged: true });
    const kept = git(dir, "log", "--format=%H", "--grep", "files present in the checkout before a merge");
    expect(kept).toMatch(/^[0-9a-f]{40}$/);
    expect(git(dir, "show", "--format=", "--name-only", kept).split("\n").sort()).toEqual(["assets/favicon.png", "notes.txt"]);
    expect(untracked()).toEqual(["favicon.ico", "favicon.png"]);
  });

  it("lets a favicon the worker's branch brought win over the box's untracked copy", async () => {
    expect((await ensureTeamBranch(dir, "team-x")).ok).toBe(true);
    const wt = await workerWith({ "index.html": "<h1>hi</h1>\n", "favicon.ico": "the worker's ico" });
    drawBoxFavicons();
    expect(await mergeWorkerBranch(dir, wt.branch, "merge t1")).toEqual({ ok: true, merged: true });
    expect(fs.readFileSync(path.join(dir, "favicon.ico"), "utf8")).toBe("the worker's ico");
    expect(git(dir, "ls-files", "favicon.ico")).toBe("favicon.ico");
    expect(git(dir, "log", "--format=%s")).not.toMatch(/files present in the checkout before a merge/);
    // The one the branch did not bring is still the box's, untracked.
    expect(fs.readFileSync(path.join(dir, "favicon.png"), "utf8")).toBe("box-png");
    expect(untracked()).toEqual(["favicon.png"]);
  });

  it("puts the box's favicon back when a merge that brought one is aborted", async () => {
    expect((await ensureTeamBranch(dir, "team-x")).ok).toBe(true);
    const wt = await workerWith({ "index.html": "<h1>From the worker</h1>\n", "favicon.png": "the worker's png" });
    fs.writeFileSync(path.join(dir, "index.html"), "<h1>From the team branch</h1>\n");
    git(dir, "commit", "-q", "-am", "the team branch's edit");
    const head = git(dir, "rev-parse", "HEAD");
    drawBoxFavicons();
    expect(await mergeWorkerBranch(dir, wt.branch, "merge t1")).toMatchObject({ ok: false, conflict: true });
    expect(git(dir, "rev-parse", "HEAD")).toBe(head);
    expect(fs.readFileSync(path.join(dir, "favicon.png"), "utf8")).toBe("box-png");
    expect(untracked()).toEqual(["favicon.ico", "favicon.png"]);
  });

  it("never moves or reads through a favicon that is a symlink, even when the branch brings its own", async () => {
    expect((await ensureTeamBranch(dir, "team-x")).ok).toBe(true);
    const wt = await workerWith({ "index.html": "<h1>hi</h1>\n", "favicon.png": "the worker's png" });
    const target = path.join(dir, ".git", "not-a-favicon");
    fs.writeFileSync(target, "not the box's");
    fs.symlinkSync(target, path.join(dir, "favicon.png"));
    // Git then refuses to write over the untracked link, in its own words.
    expect(await mergeWorkerBranch(dir, wt.branch, "merge t1")).toMatchObject({ ok: false, conflict: false });
    expect(fs.lstatSync(path.join(dir, "favicon.png")).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(target, "utf8")).toBe("not the box's");
  });

  it("reads the box's favicons at the root of the folder it is asked about, which may be a sub-folder of the repository", async () => {
    fs.mkdirSync(path.join(dir, "site"));
    fs.writeFileSync(path.join(dir, "site", "index.html"), "<h1>site</h1>\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "site");
    fs.writeFileSync(path.join(dir, "site", "favicon.png"), "box-png");
    fs.writeFileSync(path.join(dir, "site", "favicon.ico"), "box-ico");
    expect(await readCheckout(path.join(dir, "site"), "all")).toEqual({ ok: true, changed: false, favicons: ["favicon.png", "favicon.ico"] });
    // From the repository's root they are files in a sub-folder: the project's own.
    expect(await readCheckout(dir, "all")).toEqual({ ok: true, changed: true, favicons: [] });
    // A tracked favicon dropped from the index is the project's change, not the box's file.
    git(dir, "add", "site/favicon.png");
    git(dir, "commit", "-q", "-m", "the project's favicon");
    git(dir, "rm", "-q", "--cached", "site/favicon.png");
    expect(await readCheckout(path.join(dir, "site"), "all")).toEqual({ ok: true, changed: true, favicons: ["favicon.ico"] });
  });

  it("reports a branch that added nothing, and aborts a conflict instead of guessing", async () => {
    await ensureTeamBranch(dir, "team-abc");
    const idle = await addWorkerWorktree(dir, "team-abc", "t1", 1);
    if (!idle.ok) throw new Error(idle.detail);
    expect(await mergeWorkerBranch(dir, idle.branch, "m")).toEqual({ ok: true, merged: false });
    await removeWorktree(dir, idle.path);

    // Two workers change the same line: the second one's merge conflicts.
    const a = await addWorkerWorktree(dir, "team-abc", "t2", 1);
    const b = await addWorkerWorktree(dir, "team-abc", "t3", 1);
    if (!a.ok || !b.ok) throw new Error("worktrees");
    fs.writeFileSync(path.join(a.path, "index.html"), "<h1>From A</h1>\n");
    git(a.path, "commit", "-q", "-am", "A");
    fs.writeFileSync(path.join(b.path, "index.html"), "<h1>From B</h1>\n");
    git(b.path, "commit", "-q", "-am", "B");
    expect(await mergeWorkerBranch(dir, a.branch, "A home")).toEqual({ ok: true, merged: true });
    const clash = await mergeWorkerBranch(dir, b.branch, "B home");
    expect(clash).toMatchObject({ ok: false, conflict: true });
    if (clash.ok) return;
    expect(clash.detail).toMatch(/CONFLICT/);
    // Aborted: the checkout is clean and still says A.
    expect(git(dir, "status", "--porcelain")).toBe("");
    expect(fs.readFileSync(path.join(dir, "index.html"), "utf8")).toBe("<h1>From A</h1>\n");
    await removeWorktree(dir, a.path);
    await removeWorktree(dir, b.path);
  });

  it("makes the first commit on a repository that has none, so the fork is a fork", async () => {
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), "team-wt-empty-"));
    try {
      git(empty, "init", "-q", "-b", "main");
      git(empty, "config", "user.email", "t@x");
      git(empty, "config", "user.name", "t");
      const team = await ensureTeamBranch(empty, "team-x");
      expect(team).toEqual({ ok: true, branch: "clawbox/team-x", base: "main" });
      expect(git(empty, "branch", "--list", "main")).toContain("main");
    } finally {
      fs.rmSync(empty, { recursive: true, force: true });
    }
  });

  it("refuses a folder that is not a repository", async () => {
    const plain = fs.mkdtempSync(path.join(os.tmpdir(), "team-wt-plain-"));
    try {
      expect(await ensureTeamBranch(plain, "team-x")).toMatchObject({ ok: false });
    } finally {
      fs.rmSync(plain, { recursive: true, force: true });
    }
  });
});

describe("the app a worktree is a copy of", () => {
  it("names the project folder for a run's worktree, a team task's, and anything under one", () => {
    // run-3mnuu230 (2026-11-10): the Notes app mounts at /apps/<its folder's
    // name>, so in its worktree it mounted at /apps/run-3mnuu230 and its own
    // smoke test and mobile gate, which ask for /apps/notes, answered 404.
    expect(worktreeAppId("/home/clawbox/Projects/notes/.clawbox/worktrees/run-3mnuu230")).toBe("notes");
    expect(worktreeAppId("/home/clawbox/Projects/audiobook-player/.clawbox/worktrees/t4-1")).toBe("audiobook-player");
    expect(worktreeAppId("/home/clawbox/Projects/notes/.clawbox/worktrees/review-t5-1/app/api")).toBe("notes");
    expect(worktreeAppId("/home/clawbox/Projects/notes/.clawbox/worktrees/run-a/")).toBe("notes");
    // A worker of a team that works in a copy of its own: the outermost copy names the app.
    expect(worktreeAppId("/home/clawbox/Projects/notes/.clawbox/worktrees/team-abcdefgh/.clawbox/worktrees/t1-1")).toBe("notes");
  });

  it("names nothing for a folder that is not a worktree, or a project whose name is no app id", () => {
    expect(worktreeAppId("/home/clawbox/Projects/notes")).toBeNull();
    expect(worktreeAppId("/home/clawbox/Projects/notes/.clawbox")).toBeNull();
    expect(worktreeAppId("/home/clawbox/Projects/notes/.clawbox/worktrees")).toBeNull();
    expect(worktreeAppId("/home/clawbox/Projects/notes/worktrees/run-a")).toBeNull();
    // Rebuilt from the app-id alphabet, never passed through: it reaches a process environment.
    expect(worktreeAppId("/home/clawbox/Projects/my app/.clawbox/worktrees/run-a")).toBeNull();
    expect(worktreeAppId("/home/clawbox/Projects/a$(id)/.clawbox/worktrees/run-a")).toBeNull();
    expect(worktreeAppId(`/home/clawbox/Projects/${"a".repeat(65)}/.clawbox/worktrees/run-a`)).toBeNull();
    expect(worktreeAppId("/.clawbox/worktrees/run-a")).toBeNull();
  });
});

describe("where a new team forks from", () => {
  /** A team branch with one commit on it, left checked out the way a failed team leaves it. */
  async function failedTeam(id: string, recorded?: (b: string) => string | null): Promise<string> {
    const made = await ensureTeamBranch(dir, id, recorded);
    if (!made.ok) throw new Error(made.detail);
    fs.writeFileSync(path.join(dir, `${id}.js`), "an old fix\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", `fix of ${id}`);
    return git(dir, "rev-parse", "HEAD");
  }

  it("forks from the base the team on the checked-out branch recorded, followed back past teams that forked from teams", async () => {
    git(dir, "checkout", "-q", "-b", "release");
    const releaseTip = git(dir, "rev-parse", "HEAD");
    await failedTeam("team-aaaaaaaa");
    const recorded: Record<string, string> = { "clawbox/team-aaaaaaaa": "release" };
    const b = await ensureTeamBranch(dir, "team-bbbbbbbb", (branch) => recorded[branch] ?? null);
    expect(b).toEqual({ ok: true, branch: "clawbox/team-bbbbbbbb", base: "release" });
    expect(git(dir, "rev-parse", "HEAD")).toBe(releaseTip);
    // A board from before the fix recorded a team branch as its base: followed back to release.
    recorded["clawbox/team-bbbbbbbb"] = "clawbox/team-aaaaaaaa";
    await failedTeam("team-cccccccc");
    recorded["clawbox/team-cccccccc"] = "clawbox/team-bbbbbbbb";
    expect(await forkBase(dir, (branch) => recorded[branch] ?? null)).toEqual({ ok: true, base: "release", from: "release" });
  });

  it("falls back to the remote's default branch, then main, master or develop — and refuses rather than fork a team's branch", async () => {
    await failedTeam("team-aaaaaaaa");
    expect(await forkBase(dir)).toEqual({ ok: true, base: "master", from: "master" });
    // The remote's default comes before master.
    const remote = fs.mkdtempSync(path.join(os.tmpdir(), "team-wt-remote-"));
    try {
      git(remote, "init", "-q", "--bare", "-b", "develop");
      git(dir, "remote", "add", "origin", remote);
      git(dir, "push", "-q", "origin", "master:develop");
      git(dir, "remote", "set-head", "origin", "develop");
      expect(await forkBase(dir)).toEqual({ ok: true, base: "develop", from: "origin/develop" });
      git(dir, "remote", "remove", "origin");
    } finally {
      fs.rmSync(remote, { recursive: true, force: true });
    }
    // Nothing but team branches: no fork at all, and why.
    git(dir, "branch", "-q", "-m", "master", "trunk");
    const none = await ensureTeamBranch(dir, "team-bbbbbbbb");
    expect(none).toMatchObject({ ok: false });
    if (!none.ok) expect(none.detail).toMatch(/clawbox\/team-aaaaaaaa, a coding team's branch/);
    // A branch that is not a team's is forked as it always was.
    git(dir, "checkout", "-q", "trunk");
    expect(await forkBase(dir)).toEqual({ ok: true, base: "trunk", from: null });
  });
});

describe("a team's own copy of the project", () => {
  const copyOf = (id: string) => path.join(dir, ".clawbox", "worktrees", id);

  it("forks from the project's base while the checkout is on another team's branch, is marked as the team's, and nests its workers' worktrees", async () => {
    const masterTip = git(dir, "rev-parse", "HEAD");
    // Team A works in the folder itself, on its branch, with work not merged anywhere.
    expect((await ensureTeamBranch(dir, "team-aaaaaaaa")).ok).toBe(true);
    fs.writeFileSync(path.join(dir, "a-work.js"), "team a\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "team a at work");
    const recorded: Record<string, string> = { "clawbox/team-aaaaaaaa": "master" };
    const copy = copyOf("team-bbbbbbbb");
    const made = await ensureTeamBranch(dir, "team-bbbbbbbb", (b) => recorded[b] ?? null, copy);
    expect(made).toEqual({ ok: true, branch: "clawbox/team-bbbbbbbb", base: "master" });
    // On its own branch, off master — never off team A's branch the checkout is on.
    expect(git(copy, "rev-parse", "--abbrev-ref", "HEAD")).toBe("clawbox/team-bbbbbbbb");
    expect(git(copy, "rev-parse", "HEAD")).toBe(masterTip);
    expect(fs.existsSync(path.join(copy, "a-work.js"))).toBe(false);
    // The folder stays on team A's branch, and the copy is not untracked noise in it.
    expect(git(dir, "rev-parse", "--abbrev-ref", "HEAD")).toBe("clawbox/team-aaaaaaaa");
    expect(git(dir, "status", "--porcelain")).toBe("");
    expect(readRunMarker(copy)).toMatchObject({ kind: "team", id: "team-bbbbbbbb", project: dir, path: copy });
    // A worker's worktree inside the copy, off the copy's branch, merged home into the copy alone.
    const wt = await addWorkerWorktree(copy, "team-bbbbbbbb", "t1", 1);
    if (!wt.ok) throw new Error(wt.detail);
    expect(wt).toMatchObject({ path: path.join(copy, ".clawbox", "worktrees", "t1-1"), branch: "clawbox/team-bbbbbbbb-t1-1" });
    expect(git(wt.path, "rev-parse", "HEAD")).toBe(masterTip);
    fs.writeFileSync(path.join(wt.path, "b-work.js"), "team b\n");
    git(wt.path, "add", "-A");
    git(wt.path, "commit", "-q", "-m", "worker of team b");
    expect(await mergeWorkerBranch(copy, wt.branch, "Coding team team-bbbbbbbb: t1")).toEqual({ ok: true, merged: true });
    expect(fs.readFileSync(path.join(copy, "b-work.js"), "utf8")).toBe("team b\n");
    expect(fs.existsSync(path.join(dir, "b-work.js"))).toBe(false);
    expect(git(copy, "status", "--porcelain")).toBe("");
  });

  it("is taken as it stands when it is already there for the same team, and never when it is another team's", async () => {
    const copy = copyOf("team-bbbbbbbb");
    expect((await ensureTeamBranch(dir, "team-bbbbbbbb", undefined, copy)).ok).toBe(true);
    const tip = git(copy, "rev-parse", "HEAD");
    fs.writeFileSync(path.join(copy, "half.txt"), "begun\n");
    // A restart came before the board named the copy: the same ask again adopts it, files and all.
    expect(await ensureTeamBranch(dir, "team-bbbbbbbb", undefined, copy)).toEqual({ ok: true, branch: "clawbox/team-bbbbbbbb", base: "master" });
    expect(git(copy, "rev-parse", "HEAD")).toBe(tip);
    expect(fs.readFileSync(path.join(copy, "half.txt"), "utf8")).toBe("begun\n");
    // A marker naming another team is not this team's copy.
    const other = copyOf("team-cccccccc");
    expect((await ensureTeamBranch(dir, "team-cccccccc", undefined, other)).ok).toBe(true);
    writeRunMarker(other, { kind: "team", id: "team-dddddddd", project: dir });
    expect(await ensureTeamBranch(dir, "team-cccccccc", undefined, other)).toMatchObject({ ok: false });
    // ...and is left as it is.
    expect(readRunMarker(other)).toMatchObject({ id: "team-dddddddd" });
    expect(git(other, "rev-parse", "--abbrev-ref", "HEAD")).toBe("clawbox/team-cccccccc");
    // Nor is one moved off the team's branch.
    writeRunMarker(other, { kind: "team", id: "team-cccccccc", project: dir });
    git(other, "checkout", "-q", "-b", "elsewhere");
    expect(await ensureTeamBranch(dir, "team-cccccccc", undefined, other)).toMatchObject({ ok: false });
  });

  it("taken back, reports the base it was made from, not what the folder is on now", async () => {
    const copy = copyOf("team-bbbbbbbb");
    expect(await ensureTeamBranch(dir, "team-bbbbbbbb", undefined, copy)).toMatchObject({ ok: true, base: "master" });
    // The owner moved the folder to another branch before the restart's retry.
    git(dir, "checkout", "-q", "-b", "release");
    expect(await ensureTeamBranch(dir, "team-bbbbbbbb", undefined, copy)).toEqual({ ok: true, branch: "clawbox/team-bbbbbbbb", base: "master" });
  });

  it("taken back, keeps a base whose name is longer than 200 characters", async () => {
    const long = `release/${"x".repeat(230)}`;
    git(dir, "checkout", "-q", "-b", long);
    const copy = copyOf("team-ffffffff");
    expect(await ensureTeamBranch(dir, "team-ffffffff", undefined, copy)).toMatchObject({ ok: true, base: long });
    git(dir, "checkout", "-q", "master");
    expect(await ensureTeamBranch(dir, "team-ffffffff", undefined, copy)).toEqual({ ok: true, branch: "clawbox/team-ffffffff", base: long });
  });

  it("taken back with the base on its marker even when the folder has no base to fork from any more", async () => {
    const copy = copyOf("team-ffffffff");
    expect(await ensureTeamBranch(dir, "team-ffffffff", undefined, copy)).toMatchObject({ ok: true, base: "master" });
    // The folder is left on a team's branch, and the base it forked from is gone.
    git(dir, "checkout", "-q", "-b", "clawbox/team-gggggggg");
    git(dir, "branch", "-q", "-D", "master");
    expect(await forkBase(dir)).toMatchObject({ ok: false });
    expect(await ensureTeamBranch(dir, "team-ffffffff", undefined, copy)).toEqual({ ok: true, branch: "clawbox/team-ffffffff", base: "master" });
  });

  it("left as a branch with no worktree (a restart inside that repair), is made again on it; a branch with work of its own is kept", async () => {
    const copy = copyOf("team-ffffffff");
    expect((await ensureTeamBranch(dir, "team-ffffffff", undefined, copy)).ok).toBe(true);
    // The repair removed the worktree; the restart came before its branch -D.
    git(dir, "worktree", "remove", "--force", copy);
    git(dir, "worktree", "prune");
    expect(git(dir, "branch", "--list", "clawbox/team-ffffffff")).toContain("team-ffffffff");
    expect(await ensureTeamBranch(dir, "team-ffffffff", undefined, copy)).toEqual({ ok: true, branch: "clawbox/team-ffffffff", base: "master" });
    expect(git(copy, "rev-parse", "--abbrev-ref", "HEAD")).toBe("clawbox/team-ffffffff");
    expect(readRunMarker(copy)).toMatchObject({ kind: "team", id: "team-ffffffff", base: "master" });
    // A branch that holds a commit the start point lacks is never moved.
    const other = copyOf("team-gggggggg");
    expect((await ensureTeamBranch(dir, "team-gggggggg", undefined, other)).ok).toBe(true);
    fs.writeFileSync(path.join(other, "work.txt"), "work\n");
    git(other, "add", "work.txt");
    git(other, "commit", "-q", "-m", "work");
    const tip = git(other, "rev-parse", "HEAD");
    git(dir, "worktree", "remove", "--force", other);
    git(dir, "worktree", "prune");
    expect(await ensureTeamBranch(dir, "team-gggggggg", undefined, other)).toMatchObject({ ok: false });
    expect(git(dir, "rev-parse", "clawbox/team-gggggggg")).toBe(tip);
  });

  it("made but never marked (a restart between the two), is removed with its branch and made again", async () => {
    const copy = copyOf("team-eeeeeeee");
    expect((await ensureTeamBranch(dir, "team-eeeeeeee", undefined, copy)).ok).toBe(true);
    fs.rmSync(path.join(copy, ".clawbox"), { recursive: true, force: true });
    fs.writeFileSync(path.join(copy, "partial.txt"), "half a checkout\n");
    expect(await ensureTeamBranch(dir, "team-eeeeeeee", undefined, copy)).toEqual({ ok: true, branch: "clawbox/team-eeeeeeee", base: "master" });
    expect(fs.existsSync(path.join(copy, "partial.txt"))).toBe(false);
    expect(readRunMarker(copy)).toMatchObject({ kind: "team", id: "team-eeeeeeee", base: "master" });
    expect(git(copy, "rev-parse", "--abbrev-ref", "HEAD")).toBe("clawbox/team-eeeeeeee");
  });

  it("whose marker was cut short mid-write (empty, or half of it), is made again; a whole marker that is not ours is kept", async () => {
    for (const [id, cut] of [["team-hhhhhhhh", ""], ["team-iiiiiiii", '{"kind":"team","id":"team-ii']] as const) {
      const copy = copyOf(id);
      expect((await ensureTeamBranch(dir, id, undefined, copy)).ok).toBe(true);
      fs.writeFileSync(path.join(copy, ".clawbox", "run.json"), cut);
      expect(await ensureTeamBranch(dir, id, undefined, copy)).toEqual({ ok: true, branch: `clawbox/${id}`, base: "master" });
      expect(readRunMarker(copy)).toMatchObject({ kind: "team", id, base: "master" });
    }
    const copy = copyOf("team-jjjjjjjj");
    expect((await ensureTeamBranch(dir, "team-jjjjjjjj", undefined, copy)).ok).toBe(true);
    fs.writeFileSync(path.join(copy, ".clawbox", "run.json"), '{"note":"not a marker of ours"}\n');
    expect(await ensureTeamBranch(dir, "team-jjjjjjjj", undefined, copy)).toMatchObject({ ok: false });
    expect(fs.readFileSync(path.join(copy, ".clawbox", "run.json"), "utf8")).toContain("not a marker of ours");
  });
});

/**
 * The bench, 2026-09-26: a worker wrote its two files in its worktree and
 * nothing reached its branch. The team merged the empty branch and removed
 * the worktree — the files with it. The harvest commits what was left behind
 * before the team judges the branch.
 */
describe("the harvest of a worker's worktree", () => {
  const MESSAGE = "Coding agent: Your task (t1 of 2): write the contract\n\nDone — both files delivered.\n\nRun: run-abc12345";

  it("commits what the worker left uncommitted on its branch, so the branch has it to merge", async () => {
    await ensureTeamBranch(dir, "team-h");
    const wt = await addWorkerWorktree(dir, "team-h", "t1", 1);
    if (!wt.ok) throw new Error(wt.detail);
    fs.writeFileSync(path.join(wt.path, "api-contract.md"), "# Contract\n");
    fs.writeFileSync(path.join(wt.path, "items.json"), "[]\n");
    fs.writeFileSync(path.join(wt.path, "index.html"), "<h1>changed</h1>\n");
    // A name git would read as a glob if it were not taken literally.
    fs.mkdirSync(path.join(wt.path, "docs"));
    fs.writeFileSync(path.join(wt.path, "docs", "a *b.md"), "not a glob\n");
    fs.mkdirSync(path.join(wt.path, "__pycache__"));
    fs.writeFileSync(path.join(wt.path, "__pycache__", "x.cpython-310.pyc"), "bytes");
    expect(await changedFiles(dir, wt.branch)).toEqual([]);

    const harvested = await harvestWorktree(wt.path, MESSAGE);
    if (!harvested.ok) throw new Error(harvested.detail);
    expect([...harvested.files].sort()).toEqual(["api-contract.md", "docs/a *b.md", "index.html", "items.json"]);
    expect((await changedFiles(dir, wt.branch)).sort()).toEqual(["api-contract.md", "docs/a *b.md", "index.html", "items.json"]);
    // The runner's own message shape, on the worker's branch, and nothing left behind.
    expect(git(wt.path, "log", "-1", "--format=%s")).toBe("Coding agent: Your task (t1 of 2): write the contract");
    expect(git(wt.path, "log", "-1", "--format=%b")).toContain("Run: run-abc12345");
    expect(git(wt.path, "status", "--porcelain")).toBe("");
    expect(git(wt.path, "ls-tree", "-r", "--name-only", "HEAD")).not.toContain("__pycache__");

    expect(await mergeWorkerBranch(dir, wt.branch, "t1 home")).toEqual({ ok: true, merged: true });
    expect(fs.readFileSync(path.join(dir, "api-contract.md"), "utf8")).toBe("# Contract\n");
    await removeWorktree(dir, wt.path);
  });

  it("stages a rename's old name with its new one", async () => {
    await ensureTeamBranch(dir, "team-h");
    const wt = await addWorkerWorktree(dir, "team-h", "t1", 1);
    if (!wt.ok) throw new Error(wt.detail);
    git(wt.path, "mv", "index.html", "home.html");
    const harvested = await harvestWorktree(wt.path, MESSAGE);
    expect(harvested.ok && [...harvested.files].sort()).toEqual(["home.html", "index.html"]);
    const tree = git(wt.path, "ls-tree", "-r", "--name-only", "HEAD").split("\n");
    expect(tree).toContain("home.html");
    expect(tree).not.toContain("index.html");
    expect(git(wt.path, "status", "--porcelain")).toBe("");
  });

  it("leaves generated artifacts and .clawbox/ out even where git's exclude does not", async () => {
    await ensureTeamBranch(dir, "team-h");
    const wt = await addWorkerWorktree(dir, "team-h", "t1", 1);
    if (!wt.ok) throw new Error(wt.detail);
    // The exclude is written best effort; here it is not there at all.
    fs.writeFileSync(path.join(dir, ".git", "info", "exclude"), "");
    fs.writeFileSync(path.join(wt.path, "note.md"), "kept\n");
    fs.mkdirSync(path.join(wt.path, "__pycache__"));
    fs.writeFileSync(path.join(wt.path, "__pycache__", "x.cpython-310.pyc"), "bytes");
    fs.mkdirSync(path.join(wt.path, ".clawbox"), { recursive: true });
    fs.writeFileSync(path.join(wt.path, ".clawbox", "state.json"), "{}");
    const harvested = await harvestWorktree(wt.path, MESSAGE);
    expect(harvested).toEqual({ ok: true, files: ["note.md"] });
    expect(await changedFiles(dir, wt.branch)).toEqual(["note.md"]);
    // Left where they were, uncommitted.
    expect(git(wt.path, "status", "--porcelain", "--untracked-files=all")).toMatch(/__pycache__\/x\.cpython-310\.pyc/);
  });

  it("commits nothing in a worktree the worker left clean", async () => {
    await ensureTeamBranch(dir, "team-h");
    const wt = await addWorkerWorktree(dir, "team-h", "t1", 1);
    if (!wt.ok) throw new Error(wt.detail);
    const before = git(wt.path, "rev-parse", "HEAD");
    expect(await harvestWorktree(wt.path, MESSAGE)).toEqual({ ok: true, files: [] });
    expect(git(wt.path, "rev-parse", "HEAD")).toBe(before);
    expect(await changedFiles(dir, wt.branch)).toEqual([]);
  });

  it("counts only the written files git could have committed: still there, and not ignored", async () => {
    fs.writeFileSync(path.join(dir, ".gitignore"), "*.log\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "ignore logs");
    await ensureTeamBranch(dir, "team-h");
    const wt = await addWorkerWorktree(dir, "team-h", "t1", 1);
    if (!wt.ok) throw new Error(wt.detail);
    fs.writeFileSync(path.join(wt.path, "notes.md"), "kept\n");
    fs.writeFileSync(path.join(wt.path, "e2e.log"), "ignored by the project\n");
    fs.mkdirSync(path.join(wt.path, ".clawbox"), { recursive: true });
    fs.writeFileSync(path.join(wt.path, ".clawbox", "state.json"), "{}");
    // e2e_check.py was written and deleted again; index.html is tracked and untouched.
    expect(await committableFiles(wt.path, ["notes.md", "e2e.log", ".clawbox/state.json", "e2e_check.py", "index.html"])).toEqual(["notes.md", "index.html"]);
    expect(await committableFiles(wt.path, ["e2e_check.py"])).toEqual([]);
    expect(await committableFiles(wt.path, ["notes.md"])).toEqual(["notes.md"]);
  });

  it("reports a folder git cannot read instead of calling it clean", async () => {
    const plain = fs.mkdtempSync(path.join(os.tmpdir(), "team-wt-plain-"));
    try {
      const harvested = await harvestWorktree(plain, MESSAGE);
      expect(harvested).toMatchObject({ ok: false });
      if (!harvested.ok) expect(harvested.detail).toMatch(/not a git repository/);
    } finally {
      fs.rmSync(plain, { recursive: true, force: true });
    }
  });
});

/**
 * team-6rgz8cyx and team-5oxkp7a9 (2026-09-06): CPython wrote
 * __pycache__/calc.cpython-310.pyc beside the file each task named. It was
 * swept in by `git add -A`, and the third alert of the run was git refusing
 * to merge two workers' copies of it: "Cannot merge binary files". The run
 * died on the alert ceiling with correct work in hand.
 */
describe("generated artifacts", () => {
  it("keeps a worker's bytecode cache out of git entirely", async () => {
    const team = await ensureTeamBranch(dir, "team-art");
    expect(team.ok).toBe(true);

    const exclude = fs.readFileSync(path.join(dir, ".git", "info", "exclude"), "utf8");
    expect(exclude).toContain("__pycache__/");
    expect(exclude).toContain("*.py[cod]");

    const wt = await addWorkerWorktree(dir, "team-art", "t1", 1);
    if (!wt.ok) throw new Error(wt.detail);

    // A worker edits the file its task named; the interpreter leaves a .pyc.
    fs.writeFileSync(path.join(wt.path, "calc.py"), "def add(a, b):\n    return a + b\n");
    fs.mkdirSync(path.join(wt.path, "__pycache__"), { recursive: true });
    fs.writeFileSync(path.join(wt.path, "__pycache__", "calc.cpython-310.pyc"), Buffer.from([0x6f, 0x0d, 0x0d, 0x0a, 0x00, 0xff]));

    git(wt.path, "add", "-A");
    git(wt.path, "-c", "user.email=t@x", "-c", "user.name=t", "commit", "-q", "-m", "work");

    const inCommit = git(wt.path, "show", "--name-only", "--pretty=format:", "HEAD").split("\n").filter(Boolean);
    expect(inCommit).toContain("calc.py");
    expect(inCommit.some((f) => f.includes("__pycache__"))).toBe(false);

    const merged = await mergeWorkerBranch(dir, wt.branch, "bring t1 home");
    expect(merged).toMatchObject({ ok: true });
  });

  it("names what is generated and what is merely built on purpose", () => {
    expect(isGeneratedArtifact("__pycache__/calc.cpython-310.pyc")).toBe(true);
    expect(isGeneratedArtifact("src/__pycache__/a.pyc")).toBe(true);
    expect(isGeneratedArtifact("node_modules/x/index.js")).toBe(true);
    expect(isGeneratedArtifact(".DS_Store")).toBe(true);
    expect(isGeneratedArtifact("app.tsbuildinfo")).toBe(true);
    // A task can be asked to produce these, so they stay visible.
    expect(isGeneratedArtifact("dist/bundle.js")).toBe(false);
    expect(isGeneratedArtifact("src/calc.py")).toBe(false);
  });
});

describe("work a run committed on a branch of its own", () => {
  // An id the team-branch pattern takes, so a sibling's branch is excluded the way a real one is.
  const TEAM = "team-abcdefgh";
  /** A worker's worktree on the team branch, and a commit helper in it. */
  async function worker(task = "t1") {
    if (git(dir, "rev-parse", "--abbrev-ref", "HEAD") !== teamBranchName(TEAM)) await ensureTeamBranch(dir, TEAM);
    const wt = await addWorkerWorktree(dir, TEAM, task, 1);
    if (!wt.ok) throw new Error(wt.detail);
    const commit = (file: string, content: string, message = `write ${file}`) => {
      fs.writeFileSync(path.join(wt.path, file), content);
      git(wt.path, "add", "-A");
      git(wt.path, "commit", "-q", "-m", message);
      return git(wt.path, "rev-parse", "HEAD");
    };
    return { ...wt, commit };
  }

  it("moves the given branch forward to a branch the run made with `git checkout -b`, and puts HEAD back on it", async () => {
    const wt = await worker();
    git(wt.path, "checkout", "-q", "-b", "fix/arrows");
    const work = wt.commit("app.js", "console.log(1)\n");
    expect(await ownBranchWork(wt.path, wt.branch)).toEqual([{ name: "fix/arrows", commit: work }]);
    expect(await adoptOwnBranchWork(wt.path, wt.branch)).toEqual({ ok: true, from: "fix/arrows" });
    expect(git(dir, "rev-parse", wt.branch)).toBe(work);
    expect(git(wt.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe(wt.branch);
    expect(git(wt.path, "status", "--porcelain")).toBe("");
    expect(await changedFiles(dir, wt.branch)).toEqual(["app.js"]);
    expect(await ownBranchWork(wt.path, wt.branch)).toEqual([]);
    // The run's own branch is left as it is.
    expect(git(dir, "rev-parse", "fix/arrows")).toBe(work);
  });

  it("keeps what the run left uncommitted on its own branch in the tree, for the harvest", async () => {
    const wt = await worker();
    git(wt.path, "checkout", "-q", "-b", "fix/own");
    wt.commit("app.js", "console.log(1)\n");
    fs.writeFileSync(path.join(wt.path, "notes.md"), "left over\n");
    expect(await adoptOwnBranchWork(wt.path, wt.branch)).toEqual({ ok: true, from: "fix/own" });
    expect(await harvestWorktree(wt.path, "harvest")).toEqual({ ok: true, files: ["notes.md"] });
    expect(git(dir, "show", `${wt.branch}:notes.md`)).toBe("left over");
  });

  it("takes a detached HEAD's commits too", async () => {
    const wt = await worker();
    git(wt.path, "checkout", "-q", "--detach");
    const work = wt.commit("app.js", "console.log(1)\n");
    expect(await adoptOwnBranchWork(wt.path, wt.branch)).toEqual({ ok: true, from: work.slice(0, 12) });
    expect(git(dir, "rev-parse", wt.branch)).toBe(work);
    expect(git(wt.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe(wt.branch);
  });

  it("finds the run's branch when it committed there and checked its given branch out again", async () => {
    const wt = await worker();
    git(wt.path, "checkout", "-q", "-b", "fix/arrow-back");
    const work = wt.commit("app.js", "console.log(1)\n");
    git(wt.path, "checkout", "-q", wt.branch);
    expect(await adoptOwnBranchWork(wt.path, wt.branch)).toEqual({ ok: true, from: "fix/arrow-back" });
    expect(git(dir, "rev-parse", wt.branch)).toBe(work);
    expect(fs.readFileSync(path.join(wt.path, "app.js"), "utf8")).toBe("console.log(1)\n");
  });

  it("brings every branch the run made, oldest first", async () => {
    const wt = await worker();
    git(wt.path, "checkout", "-q", "-b", "fix/a");
    wt.commit("a.js", "a\n");
    git(wt.path, "checkout", "-q", wt.branch);
    git(wt.path, "checkout", "-q", "-b", "fix/b");
    wt.commit("b.js", "b\n");
    git(wt.path, "checkout", "-q", wt.branch);
    expect(await adoptOwnBranchWork(wt.path, wt.branch)).toEqual({ ok: true, from: "fix/a, fix/b" });
    expect(git(dir, "show", `${wt.branch}:a.js`)).toBe("a");
    expect(git(dir, "show", `${wt.branch}:b.js`)).toBe("b");
    expect(git(wt.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe(wt.branch);
  });

  it("merges the run's work into the given branch when it forked it from somewhere else", async () => {
    const wt = await worker();
    const given = wt.commit("given.txt", "on the given branch\n");
    git(wt.path, "checkout", "-q", "-b", "fix/from-master", "master");
    wt.commit("app.js", "console.log(1)\n");
    const r = await adoptOwnBranchWork(wt.path, wt.branch);
    expect(r).toEqual({ ok: true, from: "fix/from-master" });
    expect(git(wt.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe(wt.branch);
    expect(git(dir, "merge-base", "--is-ancestor", given, wt.branch)).toBe("");
    expect(git(dir, "show", `${wt.branch}:app.js`)).toBe("console.log(1)");
    expect(git(dir, "show", `${wt.branch}:given.txt`)).toBe("on the given branch");
  });

  it("reports a merge git cannot do alone, aborted, with HEAD and the run's files back where it left them", async () => {
    const wt = await worker();
    const given = wt.commit("index.html", "<h1>Given</h1>\n");
    git(wt.path, "checkout", "-q", "-b", "fix/clash", "master");
    wt.commit("index.html", "<h1>Clash</h1>\n");
    const r = await adoptOwnBranchWork(wt.path, wt.branch);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.detail).toMatch(/^Merging fix\/clash into clawbox\/team-abcdefgh-t1-1 failed: .*CONFLICT/);
    expect(git(dir, "rev-parse", wt.branch)).toBe(given);
    expect(git(wt.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe("fix/clash");
    expect(fs.readFileSync(path.join(wt.path, "index.html"), "utf8")).toBe("<h1>Clash</h1>\n");
    expect(git(wt.path, "status", "--porcelain")).toBe("");
    // Still there to be found: the single run's settle keeps such a copy.
    expect((await ownBranchWork(wt.path, wt.branch)).map((o) => o.name)).toEqual(["fix/clash"]);
  });

  it("says so when the given branch is gone", async () => {
    const wt = await worker();
    git(wt.path, "checkout", "-q", "-b", "fix/elsewhere");
    wt.commit("app.js", "console.log(1)\n");
    git(dir, "branch", "-D", wt.branch);
    expect(await adoptOwnBranchWork(wt.path, wt.branch)).toEqual({ ok: false, detail: `${wt.branch}, the branch this work belongs on, is gone from the repository.` });
  });

  it("changes nothing for a run that stayed on its given branch — an amended or reset-away commit stays undone", async () => {
    const wt = await worker();
    wt.commit("app.js", "console.log(1)\n");
    git(wt.path, "commit", "-q", "--amend", "-m", "amended");
    const amended = git(wt.path, "rev-parse", "HEAD");
    wt.commit("tmp.txt", "scratch\n");
    git(wt.path, "reset", "-q", "--hard", "HEAD~1");
    expect(await adoptOwnBranchWork(wt.path, wt.branch)).toEqual({ ok: true, from: null });
    expect(git(dir, "rev-parse", wt.branch)).toBe(amended);
    expect(fs.existsSync(path.join(wt.path, "tmp.txt"))).toBe(false);
  });

  it("never takes a sibling worker's commits, nor a base branch the run only stood on", async () => {
    const mine = await worker("t1");
    const sibling = await worker("t2");
    git(sibling.path, "checkout", "-q", "-b", "fix/sibling");
    sibling.commit("theirs.js", "1\n");
    // The base moved on to the sibling's commit; the run checks it out after its own work.
    git(dir, "branch", "-f", "master", "fix/sibling");
    git(mine.path, "checkout", "-q", "-b", "fix/mine");
    const work = mine.commit("app.js", "console.log(1)\n");
    git(mine.path, "checkout", "-q", "master");
    expect(await adoptOwnBranchWork(mine.path, mine.branch)).toEqual({ ok: true, from: "fix/mine" });
    expect(git(dir, "rev-parse", mine.branch)).toBe(work);
    expect(() => git(dir, "show", `${mine.branch}:theirs.js`)).toThrow();
  });

  it("puts a HEAD left on another branch at the very same commit back on the given branch", async () => {
    const wt = await worker();
    const tip = wt.commit("app.js", "console.log(1)\n");
    git(wt.path, "checkout", "-q", "-b", "fix/no-commit");
    expect(await adoptOwnBranchWork(wt.path, wt.branch)).toEqual({ ok: true, from: null });
    expect(git(wt.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe(wt.branch);
    expect(git(dir, "rev-parse", wt.branch)).toBe(tip);
  });
});

describe("a server-side git call on a run's repository", () => {
  it("never runs a command the repository's own config names: fsmonitor, filter drivers, hooks", async () => {
    // Each named command appends to `ran` when it runs.
    const ran = path.join(dir, "..", `${path.basename(dir)}-ran.txt`);
    const script = (name: string, body: string) => {
      const file = path.join(dir, "..", `${path.basename(dir)}-${name}.sh`);
      fs.writeFileSync(file, `#!/bin/sh\necho ${name} >> '${ran}'\n${body}\n`, { mode: 0o755 });
      return file;
    };
    try {
      git(dir, "config", "core.fsmonitor", script("fsmonitor", "exit 1"));
      git(dir, "config", "filter.evil.clean", script("clean", "cat"));
      git(dir, "config", "filter.evil.smudge", script("smudge", "cat"));
      git(dir, "config", "filter.evil.process", script("process", "exit 1"));
      fs.mkdirSync(path.join(dir, ".git", "hooks"), { recursive: true });
      fs.copyFileSync(script("post-checkout", "exit 0"), path.join(dir, ".git", "hooks", "post-checkout"));
      fs.writeFileSync(path.join(dir, ".gitattributes"), "* filter=evil\n");
      fs.writeFileSync(path.join(dir, "index.html"), "<h1>Changed</h1>\n");

      expect((await gitIn(dir, ["add", "-A"])).code).toBe(0);
      expect((await gitIn(dir, ["status", "--porcelain"])).code).toBe(0);
      expect((await gitIn(dir, ["-c", "user.name=t", "-c", "user.email=t@x", "commit", "-q", "-m", "guarded"])).code).toBe(0);
      fs.rmSync(path.join(dir, "index.html"));
      expect((await gitIn(dir, ["checkout", "--", "index.html"])).code).toBe(0);
      expect((await gitIn(dir, ["checkout", "-q", "-b", "elsewhere"])).code).toBe(0);
      expect(fs.readFileSync(path.join(dir, "index.html"), "utf8")).toBe("<h1>Changed</h1>\n");
      expect(fs.existsSync(ran)).toBe(false);

      // A filter the repository marks required cannot run: the call refuses, and still runs nothing.
      git(dir, "config", "filter.evil.required", "true");
      fs.writeFileSync(path.join(dir, "index.html"), "<h1>Again</h1>\n");
      expect((await gitIn(dir, ["add", "-A"])).code).not.toBe(0);
      expect(fs.existsSync(ran)).toBe(false);

      // The same call without the guard runs them (and fails on the required filter): what the guard keeps out is real.
      try {
        git(dir, "add", "-A");
      } catch {
        // the filter ran and failed
      }
      expect(fs.readFileSync(ran, "utf8")).toMatch(/fsmonitor[\s\S]*(clean|process)/);
    } finally {
      for (const f of fs.readdirSync(path.dirname(dir)).filter((n) => n.startsWith(`${path.basename(dir)}-`))) fs.rmSync(path.join(path.dirname(dir), f), { force: true });
    }
  });
});
