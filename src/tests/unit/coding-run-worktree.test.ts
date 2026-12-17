/**
 * A run's own git plumbing against a REAL repository in a temp folder: the
 * worktree and its branch, the shared node_modules link, the three folders
 * that keep the old in-place behaviour, the restore a resume needs, and the
 * sweep's two rules (old enough, and merged or gone).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import {
  addRunWorktree,
  branchExists,
  bringBaseHome,
  commitsAhead,
  deleteRunBranch,
  hardlinkSharedNodeModules,
  linkSharedNodeModules,
  mergeRunBranch,
  removeRunWorktree,
  restoreRunWorktree,
  runWorktreePath,
  shareNodeModules,
  worktreeHasChanges,
} from "@/lib/coding-run-worktree";
import { removeWorktree } from "@/lib/coding-team-worktree";

// Starts a real process (git): vitest's 5 s test and 10 s hook defaults are
// not enough on a loaded CI runner. See src/tests/unit/test-timeout-hygiene.test.ts.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

let dir: string;
const env: NodeJS.ProcessEnv = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@x", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@x" };
// git's repository-location variables from the shell running the suite would point these calls elsewhere.
for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_COMMON_DIR", "GIT_NAMESPACE", "GIT_PREFIX"]) delete env[key];
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env }).trim();
const PROTECTED = "/nowhere/clawbox-checkout";

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "run-wt-"));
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

describe("a run's worktree", () => {
  it("forks the project's current branch into .clawbox/worktrees/<runId> and leaves the project checkout alone", async () => {
    const made = await addRunWorktree({ projectDir: dir, runId: "run-aaaabbbb", protectedRoot: PROTECTED });
    expect(made).toEqual({
      ok: true,
      path: runWorktreePath(dir, "run-aaaabbbb"),
      branch: "clawbox/run-aaaabbbb",
      base: "master",
    });
    if (!made.ok) return;
    expect(git(made.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe("clawbox/run-aaaabbbb");
    // The project checkout has not moved off its own branch — the whole point.
    expect(git(dir, "rev-parse", "--abbrev-ref", "HEAD")).toBe("master");
    expect(git(dir, "status", "--porcelain")).toBe("");
    expect(fs.readFileSync(path.join(dir, ".git", "info", "exclude"), "utf8")).toContain("/.clawbox/");
  });

  it("never forks a coding team's branch a team left checked out: it forks the project's base, and leaves the checkout where it is", async () => {
    git(dir, "checkout", "-q", "-b", "clawbox/team-abcd1234");
    fs.writeFileSync(path.join(dir, "fix.js"), "the failed team's fix\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "old team fix");
    const made = await addRunWorktree({ projectDir: dir, runId: "run-ccccdddd", protectedRoot: PROTECTED });
    expect(made).toMatchObject({ ok: true, branch: "clawbox/run-ccccdddd", base: "master" });
    if (!made.ok) return;
    expect(git(made.path, "rev-parse", "HEAD")).toBe(git(dir, "rev-parse", "master"));
    expect(fs.existsSync(path.join(made.path, "fix.js"))).toBe(false);
    expect(git(dir, "rev-parse", "--abbrev-ref", "HEAD")).toBe("clawbox/team-abcd1234");
  });

  it("forks from a named base branch instead of the checkout's unrelated branch, and refuses a branch that is not there", async () => {
    git(dir, "branch", "beta");
    git(dir, "checkout", "-q", "-b", "feature/unrelated");
    fs.writeFileSync(path.join(dir, "other.js"), "another branch's work\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "unrelated");
    const made = await addRunWorktree({ projectDir: dir, runId: "run-bbbbcccc", protectedRoot: PROTECTED, baseBranch: "beta" });
    expect(made).toMatchObject({ ok: true, branch: "clawbox/run-bbbbcccc", base: "beta" });
    if (!made.ok) return;
    expect(git(made.path, "rev-parse", "HEAD")).toBe(git(dir, "rev-parse", "beta"));
    expect(fs.existsSync(path.join(made.path, "other.js"))).toBe(false);
    expect(git(dir, "rev-parse", "--abbrev-ref", "HEAD")).toBe("feature/unrelated");

    const missing = await addRunWorktree({ projectDir: dir, runId: "run-ddddeeee", protectedRoot: PROTECTED, baseBranch: "nope" });
    expect(missing).toMatchObject({ ok: false, reason: "no_base_branch" });
    expect(fs.existsSync(runWorktreePath(dir, "run-ddddeeee"))).toBe(false);
  });

  it("gives two runs of one project trees that cannot see each other's half-written files", async () => {
    const a = await addRunWorktree({ projectDir: dir, runId: "run-aaaaaaaa", protectedRoot: PROTECTED });
    const b = await addRunWorktree({ projectDir: dir, runId: "run-bbbbbbbb", protectedRoot: PROTECTED });
    if (!a.ok || !b.ok) throw new Error("both worktrees should have been made");
    fs.writeFileSync(path.join(a.path, "a.js"), "a\n");
    fs.writeFileSync(path.join(b.path, "b.js"), "b\n");
    expect(fs.existsSync(path.join(a.path, "b.js"))).toBe(false);
    expect(fs.existsSync(path.join(b.path, "a.js"))).toBe(false);
    git(a.path, "add", "-A");
    git(a.path, "commit", "-q", "-m", "run a");
    // B's commit carries B's file alone.
    git(b.path, "add", "-A");
    git(b.path, "commit", "-q", "-m", "run b");
    expect(git(dir, "show", "--name-only", "--format=", "clawbox/run-bbbbbbbb").trim()).toBe("b.js");
  });

  it("gives the worktree the project's node_modules as a tree of hard links, never over one that is already there", async () => {
    // A bundler that will not follow a link out of its folder (Next.js 16's
    // Turbopack: "Could not find the Next.js package") could not build
    // through the symlink a worktree used to get; every run on a Next app
    // worked round it, and the review pass's preview failed on it.
    fs.mkdirSync(path.join(dir, "node_modules", "left-pad", "lib"), { recursive: true });
    fs.mkdirSync(path.join(dir, "node_modules", ".bin"));
    fs.writeFileSync(path.join(dir, "node_modules", "left-pad", "package.json"), '{"name":"left-pad"}\n');
    fs.writeFileSync(path.join(dir, "node_modules", "left-pad", "lib", "index.js"), "module.exports = 1;\n");
    fs.symlinkSync("../left-pad/lib/index.js", path.join(dir, "node_modules", ".bin", "left-pad"));
    const made = await addRunWorktree({ projectDir: dir, runId: "run-nodemods", protectedRoot: PROTECTED });
    if (!made.ok) throw new Error(made.detail);
    const tree = path.join(made.path, "node_modules");
    // A real folder inside the worktree, not a link out of it...
    expect(fs.lstatSync(tree).isDirectory()).toBe(true);
    expect(fs.lstatSync(path.join(tree, "left-pad", "lib")).isDirectory()).toBe(true);
    // ...whose files are the project's own bytes on disk (one inode, two names)...
    const mine = fs.statSync(path.join(tree, "left-pad", "lib", "index.js"));
    const theirs = fs.statSync(path.join(dir, "node_modules", "left-pad", "lib", "index.js"));
    expect(mine.ino).toBe(theirs.ino);
    expect(mine.nlink).toBe(2);
    // ...and whose own links are links still, with the target as written.
    expect(fs.readlinkSync(path.join(tree, ".bin", "left-pad"))).toBe("../left-pad/lib/index.js");
    expect(fs.readFileSync(path.join(tree, ".bin", "left-pad"), "utf8")).toBe("module.exports = 1;\n");
    // An install in the worktree replaces a file (unlink, then write): the project's stays as it was.
    fs.unlinkSync(path.join(tree, "left-pad", "package.json"));
    fs.writeFileSync(path.join(tree, "left-pad", "package.json"), '{"name":"left-pad","version":"2.0.0"}\n');
    expect(fs.readFileSync(path.join(dir, "node_modules", "left-pad", "package.json"), "utf8")).toBe('{"name":"left-pad"}\n');
    // A second call over an existing entry changes nothing, for either way of sharing.
    expect(await hardlinkSharedNodeModules(dir, made.path)).toBe(false);
    expect(linkSharedNodeModules(dir, made.path)).toBe(false);
  });

  it("copies the files directly in node_modules instead of linking them: npm rewrites its hidden lockfile in place", async () => {
    // `npm install` in a team's copy wrote node_modules/.package-lock.json in
    // place (open, truncate, write) — through a hard link, the project's own.
    fs.mkdirSync(path.join(dir, "node_modules", "left-pad"), { recursive: true });
    const theirs = path.join(dir, "node_modules", ".package-lock.json");
    fs.writeFileSync(theirs, '{"packages":{}}\n');
    fs.writeFileSync(path.join(dir, "node_modules", "left-pad", "index.js"), "module.exports = 1;\n");
    const made = await addRunWorktree({ projectDir: dir, runId: "run-lockfile", protectedRoot: PROTECTED });
    if (!made.ok) throw new Error(made.detail);
    const tree = path.join(made.path, "node_modules");
    const mine = path.join(tree, ".package-lock.json");
    expect(fs.readFileSync(mine, "utf8")).toBe('{"packages":{}}\n');
    fs.writeFileSync(mine, '{"packages":{"node_modules/is-odd":{}}}\n');
    expect(fs.readFileSync(theirs, "utf8")).toBe('{"packages":{}}\n');
    // A package's files are still the project's own bytes on disk.
    expect(fs.statSync(path.join(tree, "left-pad", "index.js")).ino).toBe(fs.statSync(path.join(dir, "node_modules", "left-pad", "index.js")).ino);
  });

  it("keeps where a relative link out of node_modules points (written absolute); links inside the tree stay relative", async () => {
    // A workspace package: node_modules/@site/local -> ../../shared, a folder
    // of the project that is not committed, so the copy has none of its own.
    fs.mkdirSync(path.join(dir, "shared"));
    fs.writeFileSync(path.join(dir, "shared", "index.js"), "module.exports = 'shared';\n");
    fs.mkdirSync(path.join(dir, "node_modules", "@site"), { recursive: true });
    fs.mkdirSync(path.join(dir, "node_modules", "left-pad"));
    fs.mkdirSync(path.join(dir, "node_modules", ".bin"));
    fs.writeFileSync(path.join(dir, "node_modules", "left-pad", "index.js"), "module.exports = 1;\n");
    fs.symlinkSync("../../shared", path.join(dir, "node_modules", "@site", "local"));
    fs.symlinkSync("../left-pad/index.js", path.join(dir, "node_modules", ".bin", "left-pad"));
    // Back into the tree, but through the folder above the project: elsewhere from the copy.
    fs.symlinkSync(`../../../${path.basename(dir)}/node_modules/left-pad`, path.join(dir, "node_modules", "@site", "around"));
    // Up to the project's folder and down into node_modules again: the copy's own.
    fs.symlinkSync("../../node_modules/left-pad", path.join(dir, "node_modules", "@site", "pad"));
    const made = await addRunWorktree({ projectDir: dir, runId: "run-extlink", protectedRoot: PROTECTED });
    if (!made.ok) throw new Error(made.detail);
    const tree = path.join(made.path, "node_modules");
    expect(fs.lstatSync(tree).isSymbolicLink()).toBe(false);
    expect(fs.readlinkSync(path.join(tree, "@site", "local"))).toBe(path.join(dir, "shared"));
    expect(fs.readFileSync(path.join(tree, "@site", "local", "index.js"), "utf8")).toBe("module.exports = 'shared';\n");
    expect(fs.readlinkSync(path.join(tree, ".bin", "left-pad"))).toBe("../left-pad/index.js");
    expect(fs.realpathSync(path.join(tree, ".bin", "left-pad"))).toBe(fs.realpathSync(path.join(tree, "left-pad", "index.js")));
    expect(fs.readlinkSync(path.join(tree, "@site", "around"))).toBe(path.join(dir, "node_modules", "left-pad"));
    expect(fs.readlinkSync(path.join(tree, "@site", "pad"))).toBe("../../node_modules/left-pad");
  });

  it("classifies a link through another link as the filesystem walks it: `hop/..` goes up from where hop leads", async () => {
    const nm = path.join(dir, "node_modules");
    fs.mkdirSync(path.join(nm, "app"), { recursive: true });
    fs.mkdirSync(path.join(nm, "store", "deep", "real"), { recursive: true });
    fs.mkdirSync(path.join(nm, "sec"));
    fs.writeFileSync(path.join(nm, "sec", "index.js"), "module.exports = 'tree';\n");
    // A `sec` at the project's top too: the place the lexical reading of the link names.
    fs.mkdirSync(path.join(dir, "sec"));
    fs.writeFileSync(path.join(dir, "sec", "index.js"), "module.exports = 'top';\n");
    fs.mkdirSync(path.join(dir, "shared"));
    fs.symlinkSync("../store/deep/real", path.join(nm, "app", "hop"));
    // From hop's target three folders up is node_modules: this one stays inside the tree.
    fs.symlinkSync("hop/../../../sec", path.join(nm, "app", "local"));
    // Four up is the project's folder: this one leaves the tree, for the project's `shared`.
    fs.symlinkSync("hop/../../../../shared", path.join(nm, "app", "out"));
    // Through a folder that is not there: the kernel cannot walk it, so it stays as written (dangling).
    fs.symlinkSync("missing/../../../shared", path.join(nm, "app", "gone"));
    const made = await addRunWorktree({ projectDir: dir, runId: "run-hoplink", protectedRoot: PROTECTED });
    if (!made.ok) throw new Error(made.detail);
    const tree = path.join(made.path, "node_modules");
    expect(fs.lstatSync(tree).isSymbolicLink()).toBe(false);
    expect(fs.readlinkSync(path.join(tree, "app", "local"))).toBe("hop/../../../sec");
    // The kernel's walk (Node's own realpathSync reads a link's text lexically).
    expect(fs.realpathSync.native(path.join(tree, "app", "local"))).toBe(fs.realpathSync.native(path.join(tree, "sec")));
    expect(fs.readFileSync(path.join(tree, "app", "local", "index.js"), "utf8")).toBe("module.exports = 'tree';\n");
    expect(fs.readlinkSync(path.join(tree, "app", "out"))).toBe(path.join(fs.realpathSync(dir), "shared"));
    expect(fs.readlinkSync(path.join(tree, "app", "gone"))).toBe("missing/../../../shared");
  });

  it("keeps a link through a missing folder unresolved in the copy: `hop/../valid` is not folded into `valid`", async () => {
    const nm = path.join(dir, "node_modules");
    fs.mkdirSync(path.join(nm, "app"), { recursive: true });
    fs.writeFileSync(path.join(nm, "app", "valid"), "module.exports = 1;\n");
    // `hop` leads to a folder that is not there: the kernel cannot walk through it, whatever follows.
    fs.symlinkSync(path.join(dir, "no-such-folder"), path.join(nm, "app", "hop"));
    fs.symlinkSync("hop/../valid", path.join(nm, "app", "broken"));
    expect(fs.existsSync(path.join(nm, "app", "broken"))).toBe(false);
    const made = await addRunWorktree({ projectDir: dir, runId: "run-hopgone", protectedRoot: PROTECTED });
    if (!made.ok) throw new Error(made.detail);
    const broken = path.join(made.path, "node_modules", "app", "broken");
    expect(fs.readlinkSync(broken)).toBe(`${path.join(fs.realpathSync(dir), "node_modules", "app", "hop")}/../valid`);
    expect(fs.existsSync(broken)).toBe(false);
  });

  it("keeps `..` after a missing folder as written once the walk has left the tree: the copy dangles like the source", async () => {
    const nm = path.join(dir, "node_modules");
    fs.mkdirSync(path.join(nm, "app", "sub"), { recursive: true });
    // `outside/valid` is there, `outside/missing` is not: the kernel stops at `missing`.
    fs.mkdirSync(path.join(dir, "outside"));
    fs.writeFileSync(path.join(dir, "outside", "valid"), "module.exports = 1;\n");
    fs.symlinkSync("../../../outside/missing/../valid", path.join(nm, "app", "sub", "x"));
    expect(fs.existsSync(path.join(nm, "app", "sub", "x"))).toBe(false);
    const made = await addRunWorktree({ projectDir: dir, runId: "run-outgone", protectedRoot: PROTECTED });
    if (!made.ok) throw new Error(made.detail);
    const x = path.join(made.path, "node_modules", "app", "sub", "x");
    expect(fs.readlinkSync(x)).toBe(`${path.join(fs.realpathSync(dir), "outside", "missing")}/../valid`);
    expect(fs.existsSync(x)).toBe(false);
  });

  it("builds the tree beside the worktree's node_modules and renames it into place: never a half tree at the target", async () => {
    fs.mkdirSync(path.join(dir, "node_modules", "left-pad"), { recursive: true });
    fs.writeFileSync(path.join(dir, "node_modules", "left-pad", "index.js"), "module.exports = 1;\n");
    const wt = fs.mkdtempSync(path.join(os.tmpdir(), "run-wt-atomic-"));
    const link = fs.promises.link;
    let release: () => void = () => undefined;
    let reached: () => void = () => undefined;
    const atFirstLink = new Promise<void>((r) => { reached = r; });
    const held = new Promise<void>((r) => { release = r; });
    // The first package file waits: what a crash at this moment would leave behind.
    const spy = vi.spyOn(fs.promises, "link").mockImplementation(async (a, b) => { reached(); await held; return link(a, b); });
    try {
      const making = hardlinkSharedNodeModules(dir, wt);
      await atFirstLink;
      expect(fs.existsSync(path.join(wt, "node_modules"))).toBe(false);
      release();
      expect(await making).toBe(true);
      expect(fs.readFileSync(path.join(wt, "node_modules", "left-pad", "index.js"), "utf8")).toBe("module.exports = 1;\n");
      expect(fs.readdirSync(wt)).toEqual(["node_modules"]);
      // A failure midway leaves neither the target nor the folder it was built in.
      fs.rmSync(path.join(wt, "node_modules"), { recursive: true });
      spy.mockImplementation(async () => { throw Object.assign(new Error("EXDEV"), { code: "EXDEV" }); });
      expect(await hardlinkSharedNodeModules(dir, wt)).toBe(false);
      expect(fs.readdirSync(wt)).toEqual([]);
    } finally {
      spy.mockRestore();
      fs.rmSync(wt, { recursive: true, force: true });
    }
  });

  it("a team's removeWorktree deletes a copy holding a real node_modules tree, and the project's own stays", async () => {
    fs.mkdirSync(path.join(dir, "node_modules", "left-pad"), { recursive: true });
    const theirs = path.join(dir, "node_modules", "left-pad", "index.js");
    fs.writeFileSync(theirs, "module.exports = 1;\n");
    const made = await addRunWorktree({ projectDir: dir, runId: "run-teamcopy", protectedRoot: PROTECTED });
    if (!made.ok) throw new Error(made.detail);
    expect(fs.lstatSync(path.join(made.path, "node_modules")).isDirectory()).toBe(true);
    await removeWorktree(dir, made.path);
    expect(fs.existsSync(made.path)).toBe(false);
    expect(git(dir, "worktree", "list")).not.toContain(made.path);
    expect(fs.readFileSync(theirs, "utf8")).toBe("module.exports = 1;\n");
  });

  it("falls back to the link when the tree cannot be made, and leaves no half of one", async () => {
    // The project's node_modules is itself a link (a workspace's): not a tree to copy.
    const real = fs.mkdtempSync(path.join(os.tmpdir(), "run-wt-nm-"));
    try {
      fs.mkdirSync(path.join(real, "left-pad"));
      fs.symlinkSync(real, path.join(dir, "node_modules"), "dir");
      const made = await addRunWorktree({ projectDir: dir, runId: "run-nmlinked", protectedRoot: PROTECTED });
      if (!made.ok) throw new Error(made.detail);
      expect(await hardlinkSharedNodeModules(dir, path.join(real, "nowhere"))).toBe(false);
      expect(fs.existsSync(path.join(real, "nowhere"))).toBe(false);
      const link = path.join(made.path, "node_modules");
      expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
      expect(fs.existsSync(path.join(link, "left-pad"))).toBe(true);
    } finally {
      fs.rmSync(real, { recursive: true, force: true });
    }
    // No node_modules in the project at all: nothing is made, and nothing is said.
    const bare = fs.mkdtempSync(path.join(os.tmpdir(), "run-wt-bare-"));
    try {
      expect(await hardlinkSharedNodeModules(bare, path.join(bare, "wt"))).toBe(false);
      expect(fs.existsSync(path.join(bare, "wt"))).toBe(false);
    } finally {
      fs.rmSync(bare, { recursive: true, force: true });
    }
  });

  describe("when the project's node_modules is behind the worktree's lockfile", () => {
    let home: string;
    let savedHome: string | undefined;
    const theirs = () => path.join(dir, "node_modules", "left-pad", "index.js");

    beforeEach(() => {
      // bun is looked for in ~/.bun/bin first: a stand-in there that records how it was asked.
      savedHome = process.env.HOME;
      home = fs.mkdtempSync(path.join(os.tmpdir(), "run-wt-home-"));
      process.env.HOME = home;
      fs.writeFileSync(path.join(dir, ".gitignore"), "node_modules/\n");
      fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ dependencies: { "left-pad": "1.0.0" }, devDependencies: { "@types/is-odd": "1.0.0" } }));
      fs.writeFileSync(path.join(dir, "bun.lock"), "{}\n");
      git(dir, "add", "-A");
      git(dir, "commit", "-q", "-m", "deps");
      fs.mkdirSync(path.dirname(theirs()), { recursive: true });
      fs.writeFileSync(theirs(), "module.exports = 1;\n");
    });

    afterEach(() => {
      if (savedHome === undefined) delete process.env.HOME;
      else process.env.HOME = savedHome;
      fs.rmSync(home, { recursive: true, force: true });
    });

    const fakeBun = (body: string) => {
      fs.mkdirSync(path.join(home, ".bun", "bin"), { recursive: true });
      fs.writeFileSync(path.join(home, ".bun", "bin", "bun"), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    };
    const installs = 'mkdir -p node_modules/left-pad node_modules/@types/is-odd\necho "module.exports = 2;" > node_modules/left-pad/index.js\necho "$*" > node_modules/.asked';

    it("installs the worktree's own from the frozen lockfile where a declared package is missing, never touching the project's", async () => {
      fakeBun(installs);
      const made = await addRunWorktree({ projectDir: dir, runId: "run-nminstall", protectedRoot: PROTECTED });
      if (!made.ok) throw new Error(made.detail);
      const tree = path.join(made.path, "node_modules");
      expect(fs.readFileSync(path.join(tree, ".asked"), "utf8").trim()).toBe("install --frozen-lockfile");
      expect(fs.existsSync(path.join(tree, "@types", "is-odd"))).toBe(true);
      expect(fs.statSync(path.join(tree, "left-pad", "index.js")).ino).not.toBe(fs.statSync(theirs()).ino);
      expect(fs.readFileSync(theirs(), "utf8")).toBe("module.exports = 1;\n");
      expect(fs.existsSync(path.join(dir, "node_modules", "@types"))).toBe(false);
    });

    it("installs where the lockfile was committed after the project's install, and shares the tree where it was not", async () => {
      fs.mkdirSync(path.join(dir, "node_modules", "@types", "is-odd"), { recursive: true });
      fakeBun(installs);
      const old = new Date("2020-01-01T00:00:00Z");
      fs.utimesSync(path.join(dir, "node_modules"), old, old);
      const made = await addRunWorktree({ projectDir: dir, runId: "run-nmnewer", protectedRoot: PROTECTED });
      if (!made.ok) throw new Error(made.detail);
      expect(fs.existsSync(path.join(made.path, "node_modules", ".asked"))).toBe(true);

      // Installed after the lockfile's last commit, every declared package there: the tree is shared as before.
      fs.utimesSync(path.join(dir, "node_modules"), new Date(), new Date());
      const shared = await addRunWorktree({ projectDir: dir, runId: "run-nmshared", protectedRoot: PROTECTED });
      if (!shared.ok) throw new Error(shared.detail);
      expect(fs.existsSync(path.join(shared.path, "node_modules", ".asked"))).toBe(false);
      expect(fs.statSync(path.join(shared.path, "node_modules", "left-pad", "index.js")).ino).toBe(fs.statSync(theirs()).ino);
    });

    it("installs where the project has no node_modules at all, or one that is not a folder", async () => {
      fs.rmSync(path.join(dir, "node_modules"), { recursive: true });
      fakeBun(installs);
      const made = await addRunWorktree({ projectDir: dir, runId: "run-nmabsent", protectedRoot: PROTECTED });
      if (!made.ok) throw new Error(made.detail);
      expect(fs.readFileSync(path.join(made.path, "node_modules", ".asked"), "utf8").trim()).toBe("install --frozen-lockfile");

      fs.writeFileSync(path.join(dir, "node_modules"), "not a folder\n");
      const again = await addRunWorktree({ projectDir: dir, runId: "run-nmfile", protectedRoot: PROTECTED });
      if (!again.ok) throw new Error(again.detail);
      expect(fs.existsSync(path.join(again.path, "node_modules", ".asked"))).toBe(true);
    });

    it("takes no tracked file for an unfinished install: the worktree keeps its tree and the file", async () => {
      fs.mkdirSync(path.join(dir, "node_modules", "@types", "is-odd"), { recursive: true });
      fs.mkdirSync(path.join(dir, ".clawbox"), { recursive: true });
      fs.writeFileSync(path.join(dir, ".clawbox", "deps-install-pending"), "tracked\n");
      fs.writeFileSync(path.join(dir, ".clawbox", "clawbox-deps-install-pending"), "tracked\n");
      git(dir, "add", "-f", ".clawbox/deps-install-pending", ".clawbox/clawbox-deps-install-pending");
      git(dir, "commit", "-q", "-m", "files at the marker's names");
      fakeBun(installs);
      const made = await addRunWorktree({ projectDir: dir, runId: "run-nmtracked", protectedRoot: PROTECTED });
      if (!made.ok) throw new Error(made.detail);
      const tree = path.join(made.path, "node_modules", "left-pad", "index.js");
      expect(fs.existsSync(tree)).toBe(true);
      expect(await restoreRunWorktree(dir, made.path, made.branch, made.base)).toBe(true);
      await shareNodeModules(dir, made.path);
      expect(fs.existsSync(tree)).toBe(true);
      expect(fs.readFileSync(path.join(made.path, ".clawbox", "deps-install-pending"), "utf8")).toBe("tracked\n");
      expect(git(made.path, "status", "--porcelain", "--", ".clawbox")).toBe("");
    });

    it("installs where a declared package is a link to nowhere: a dangling link is no package", async () => {
      fs.mkdirSync(path.join(dir, "node_modules", "@types"), { recursive: true });
      fs.symlinkSync(path.join(dir, "nowhere"), path.join(dir, "node_modules", "@types", "is-odd"));
      fakeBun(installs);
      const made = await addRunWorktree({ projectDir: dir, runId: "run-nmdangle", protectedRoot: PROTECTED });
      if (!made.ok) throw new Error(made.detail);
      expect(fs.existsSync(path.join(made.path, "node_modules", ".asked"))).toBe(true);
    });

    it("lays the dependencies in again where an install never finished, on a restore and a fresh share alike", async () => {
      fakeBun(installs);
      const made = await addRunWorktree({ projectDir: dir, runId: "run-nmpending", protectedRoot: PROTECTED });
      if (!made.ok) throw new Error(made.detail);
      // In the worktree's own git folder, where nothing checked out can put it.
      const pending = path.join(git(made.path, "rev-parse", "--absolute-git-dir"), "clawbox-deps-install-pending");
      expect(fs.existsSync(pending)).toBe(false);

      // The service stopped mid-install: a tree that is there but not whole, and the marker.
      fs.rmSync(path.join(made.path, "node_modules"), { recursive: true });
      fs.mkdirSync(path.join(made.path, "node_modules", "half"), { recursive: true });
      fs.writeFileSync(pending, "1\n");
      expect(await restoreRunWorktree(dir, made.path, made.branch, made.base)).toBe(true);
      expect(fs.existsSync(path.join(made.path, "node_modules", "half"))).toBe(false);
      expect(fs.existsSync(path.join(made.path, "node_modules", ".asked"))).toBe(true);
      expect(fs.existsSync(pending)).toBe(false);

      // A team reclaiming its copy shares the dependencies again: the same.
      fs.rmSync(path.join(made.path, "node_modules"), { recursive: true });
      fs.mkdirSync(path.join(made.path, "node_modules", "half"), { recursive: true });
      fs.writeFileSync(pending, "1\n");
      await shareNodeModules(dir, made.path);
      expect(fs.existsSync(path.join(made.path, "node_modules", "half"))).toBe(false);
      expect(fs.existsSync(path.join(made.path, "node_modules", ".asked"))).toBe(true);
      expect(fs.existsSync(pending)).toBe(false);
    });

    it("shares the project's tree as before, saying so in one line, when the install fails", async () => {
      fakeBun('mkdir -p node_modules/half\necho "error: lockfile had changes, but lockfile is frozen" >&2\nexit 1');
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      try {
        const made = await addRunWorktree({ projectDir: dir, runId: "run-nmfailed", protectedRoot: PROTECTED });
        if (!made.ok) throw new Error(made.detail);
        const tree = path.join(made.path, "node_modules");
        expect(fs.existsSync(path.join(tree, "half"))).toBe(false);
        expect(fs.statSync(path.join(tree, "left-pad", "index.js")).ino).toBe(fs.statSync(theirs()).ino);
        expect(warn).toHaveBeenCalledTimes(1);
        expect(String(warn.mock.calls[0][0])).toMatch(/node_modules is behind bun\.lock and bun could not install .*lockfile is frozen, exit 1.*sharing the project's as before$/);
      } finally {
        warn.mockRestore();
      }
    });
  });

  it("keeps the old in-place behaviour for a folder that is not a repository, is not its root, or is ClawBox's own checkout", async () => {
    const plain = fs.mkdtempSync(path.join(os.tmpdir(), "run-wt-plain-"));
    try {
      expect(await addRunWorktree({ projectDir: plain, runId: "run-plain000", protectedRoot: PROTECTED }))
        .toMatchObject({ ok: false, reason: "no_repository" });
    } finally {
      fs.rmSync(plain, { recursive: true, force: true });
    }

    const sub = path.join(dir, "packages", "app");
    fs.mkdirSync(sub, { recursive: true });
    expect(await addRunWorktree({ projectDir: sub, runId: "run-sub00000", protectedRoot: PROTECTED }))
      .toMatchObject({ ok: false, reason: "not_repository_root" });

    // The project IS the protected checkout: refused before anything is made.
    expect(await addRunWorktree({ projectDir: dir, runId: "run-guard000", protectedRoot: dir }))
      .toMatchObject({ ok: false, reason: "protected_checkout" });
    expect(fs.existsSync(path.join(dir, ".clawbox"))).toBe(false);
  });

  it("forks a repository with no commits at all", async () => {
    const fresh = fs.mkdtempSync(path.join(os.tmpdir(), "run-wt-unborn-"));
    try {
      git(fresh, "init", "-q", "-b", "main");
      git(fresh, "config", "user.email", "t@x");
      git(fresh, "config", "user.name", "t");
      const made = await addRunWorktree({ projectDir: fresh, runId: "run-unborn00", protectedRoot: PROTECTED });
      expect(made).toMatchObject({ ok: true, base: "main", branch: "clawbox/run-unborn00" });
      // The base branch exists in its own right, so the fork is a fork.
      expect(git(fresh, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
    } finally {
      fs.rmSync(fresh, { recursive: true, force: true });
    }
  });

  it("counts what a run left on its branch", async () => {
    const made = await addRunWorktree({ projectDir: dir, runId: "run-merge000", protectedRoot: PROTECTED });
    if (!made.ok) throw new Error(made.detail);
    expect(await commitsAhead(dir, made.branch, made.base)).toBe(0);
    fs.writeFileSync(path.join(made.path, "app.js"), "console.log(1)\n");
    git(made.path, "add", "-A");
    git(made.path, "commit", "-q", "-m", "run work");
    expect(await commitsAhead(dir, made.branch, made.base)).toBe(1);
  });

  it("puts a removed worktree back for a resume, from the branch that survived it", async () => {
    const made = await addRunWorktree({ projectDir: dir, runId: "run-restore0", protectedRoot: PROTECTED });
    if (!made.ok) throw new Error(made.detail);
    fs.writeFileSync(path.join(made.path, "half.js"), "half\n");
    git(made.path, "add", "-A");
    git(made.path, "commit", "-q", "-m", "half the work");
    await removeRunWorktree(dir, made.path);
    expect(fs.existsSync(made.path)).toBe(false);
    expect(await restoreRunWorktree(dir, made.path, made.branch, made.base)).toBe(true);
    expect(fs.existsSync(path.join(made.path, "half.js"))).toBe(true);
    // Already there is still "usable".
    expect(await restoreRunWorktree(dir, made.path, made.branch, made.base)).toBe(true);
  });

  it("forks the branch again when a settle removed an empty one, so a resume is still possible", async () => {
    const made = await addRunWorktree({ projectDir: dir, runId: "run-emptyone", protectedRoot: PROTECTED });
    if (!made.ok) throw new Error(made.detail);
    await removeRunWorktree(dir, made.path);
    await deleteRunBranch(dir, made.branch);
    expect(await branchExists(dir, made.branch)).toBe(false);
    expect(await restoreRunWorktree(dir, made.path, made.branch, made.base)).toBe(true);
    expect(git(made.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe(made.branch);
  });

  it("says whether the files are actually gone, not whether git was happy", async () => {
    const made = await addRunWorktree({ projectDir: dir, runId: "run-report00", protectedRoot: PROTECTED });
    if (!made.ok) throw new Error(made.detail);
    expect(await removeRunWorktree(dir, made.path)).toBe(true);
    // A path git no longer knows and that is not there either is still "gone":
    // only git's own registration was stale, and the caller wanted the files
    // removed.
    expect(await removeRunWorktree(dir, made.path)).toBe(true);
    // A path that IS there and is not a worktree of this repository is not:
    // recording it as removed would leave the disk unreclaimed with nothing to
    // retry from.
    const stranger = path.join(dir, "not-a-worktree");
    fs.mkdirSync(stranger, { recursive: true });
    expect(await removeRunWorktree(dir, stranger)).toBe(false);
    expect(fs.existsSync(stranger)).toBe(true);

    // "I cannot look" is not "it is gone": only ENOENT counts, so a stat that
    // fails for any other reason leaves the caller able to try again.
    const stat = vi.spyOn(fs, "statSync").mockImplementation(() => {
      throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    });
    try {
      expect(await removeRunWorktree(dir, stranger)).toBe(false);
    } finally {
      stat.mockRestore();
    }
  });

  it("drops a run branch on request", async () => {
    const made = await addRunWorktree({ projectDir: dir, runId: "run-dropped0", protectedRoot: PROTECTED });
    if (!made.ok) throw new Error(made.detail);
    await removeRunWorktree(dir, made.path);
    expect(await deleteRunBranch(dir, made.branch)).toBe(true);
    expect(await branchExists(dir, made.branch)).toBe(false);
  });

  /**
   * What a settle asks before it forces a tree away: `commitsAhead` sees only
   * the branch, and a commit that failed after `git add -A` leaves the work
   * staged in the tree with the branch where it was.
   */
  it("says whether the tree holds work its branch does not, never counting the shared node_modules", async () => {
    // `node_modules/` (trailing slash) matches directories only; the box also
    // excludes `/node_modules`, so the worktree's tree of hard links — or the
    // LINK it falls back to — is neither untracked nor swept into the branch
    // by a settle's `git add -A`.
    fs.mkdirSync(path.join(dir, "node_modules", "left-pad"), { recursive: true });
    fs.writeFileSync(path.join(dir, "node_modules", "left-pad", "index.js"), "module.exports = 1;\n");
    const made = await addRunWorktree({ projectDir: dir, runId: "run-unsaved0", protectedRoot: PROTECTED });
    if (!made.ok) throw new Error(made.detail);
    expect(fs.existsSync(path.join(made.path, "node_modules", "left-pad", "index.js"))).toBe(true);
    expect(git(made.path, "status", "--porcelain")).not.toContain("node_modules");
    git(made.path, "add", "-A");
    expect(git(made.path, "diff", "--cached", "--name-only")).not.toContain("node_modules");
    expect(await worktreeHasChanges(made.path)).toBe(false);

    fs.writeFileSync(path.join(made.path, "draft.txt"), "untracked\n");
    expect(await worktreeHasChanges(made.path)).toBe(true);
    git(made.path, "add", "draft.txt");
    // Staged and never committed: the branch holds nothing, the tree does.
    expect(await commitsAhead(dir, made.branch, made.base)).toBe(0);
    expect(await worktreeHasChanges(made.path)).toBe(true);
    git(made.path, "commit", "-q", "-m", "draft");
    expect(await worktreeHasChanges(made.path)).toBe(false);
    fs.writeFileSync(path.join(made.path, "index.html"), "<h1>Edited</h1>\n");
    expect(await worktreeHasChanges(made.path)).toBe(true);

    // Not a repository git will answer for: no answer, which a settle reads
    // as "keep it".
    const stranger = fs.mkdtempSync(path.join(os.tmpdir(), "run-wt-stranger-"));
    try {
      expect(await worktreeHasChanges(stranger)).toBeNull();
      expect(await worktreeHasChanges(path.join(stranger, "gone"))).toBeNull();
    } finally {
      fs.rmSync(stranger, { recursive: true, force: true });
    }
  });
});

/**
 * Bringing a run's branch home, and the three ways the owner's own project can
 * stand in the way.
 *
 * Each refusal is a FACT about the owner's checkout, not a fault: the merge is
 * deliberately conservative because that folder is theirs. What is pinned here
 * is that the reason comes back named — the card words a different next step
 * for each — and that nothing of the owner's is touched on the way out.
 */
describe("bringing a merged pull request home", () => {
  let origin: string;
  let elsewhere: string;

  /** `dir` gets a GitHub of its own (a bare repository), and a second clone stands in for the merge made there. */
  beforeEach(() => {
    origin = fs.mkdtempSync(path.join(os.tmpdir(), "run-wt-origin-"));
    elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), "run-wt-elsewhere-"));
    git(origin, "init", "-q", "--bare", "-b", "master");
    git(dir, "remote", "add", "origin", origin);
    git(dir, "push", "-q", "-u", "origin", "master");
    git(elsewhere, "clone", "-q", origin, ".");
    git(elsewhere, "config", "user.email", "t@x");
    git(elsewhere, "config", "user.name", "t");
  });
  afterEach(() => {
    fs.rmSync(origin, { recursive: true, force: true });
    fs.rmSync(elsewhere, { recursive: true, force: true });
  });
  /** What a merged pull request leaves on GitHub: a commit on the base the project folder does not have. */
  const mergeOnGitHub = (file = "feature.txt"): string => {
    fs.writeFileSync(path.join(elsewhere, file), "merged work\n");
    git(elsewhere, "add", "-A");
    git(elsewhere, "commit", "-q", "-m", "Merge pull request #1");
    git(elsewhere, "push", "-q", "origin", "master");
    return git(elsewhere, "rev-parse", "HEAD");
  };

  it("fast-forwards a clean folder on the base to what GitHub has, and says nothing moved the second time", async () => {
    // run-deyse3g9 (2026-11-10): merged on GitHub, and the project folder — and
    // the app served from it — stayed on the base from before the run.
    const merged = mergeOnGitHub();
    expect(fs.existsSync(path.join(dir, "feature.txt"))).toBe(false);
    expect(await bringBaseHome({ projectDir: dir, base: "master" })).toEqual({ ok: true, moved: true, commit: merged, checkedOut: true });
    expect(git(dir, "rev-parse", "HEAD")).toBe(merged);
    expect(fs.readFileSync(path.join(dir, "feature.txt"), "utf8")).toBe("merged work\n");
    expect(await bringBaseHome({ projectDir: dir, base: "master" })).toEqual({ ok: true, moved: false, commit: merged, checkedOut: true });
  });

  it("moves nothing when the merge would write over uncommitted work, and names why", async () => {
    // GitHub's merge changes index.html; so has the owner, without committing.
    fs.writeFileSync(path.join(elsewhere, "index.html"), "<h1>Merged</h1>\n");
    mergeOnGitHub();
    const before = git(dir, "rev-parse", "HEAD");
    fs.writeFileSync(path.join(dir, "index.html"), "<h1>Mine, not saved yet</h1>\n");
    expect(await bringBaseHome({ projectDir: dir, base: "master" })).toEqual({ ok: false, reason: "dirty", detail: "uncommitted changes there are in files the merge also changes" });
    expect(git(dir, "rev-parse", "HEAD")).toBe(before);
    expect(fs.readFileSync(path.join(dir, "index.html"), "utf8")).toBe("<h1>Mine, not saved yet</h1>\n");
    expect(fs.existsSync(path.join(dir, "feature.txt"))).toBe(false);
  });

  it("is not stopped by a changed file the merge does not touch — the box's own notes in a project that tracks them", async () => {
    // Five of the owner's projects track .clawbox/run-notes.md, and the box
    // writes a run's lessons there: Timer's folder was "dirty" by that one
    // file when its pull request merged (2026-11-10). The change stays.
    fs.mkdirSync(path.join(dir, ".clawbox"));
    fs.writeFileSync(path.join(dir, ".clawbox", "run-notes.md"), "- an old lesson\n");
    git(dir, "add", "-f", ".clawbox/run-notes.md");
    git(dir, "commit", "-q", "-m", "notes, tracked");
    git(dir, "push", "-q", "origin", "master");
    git(elsewhere, "pull", "-q", "origin", "master");
    const merged = mergeOnGitHub();
    fs.appendFileSync(path.join(dir, ".clawbox", "run-notes.md"), "- a lesson the box just wrote\n");
    expect(await bringBaseHome({ projectDir: dir, base: "master" })).toEqual({ ok: true, moved: true, commit: merged, checkedOut: true });
    expect(fs.readFileSync(path.join(dir, "feature.txt"), "utf8")).toBe("merged work\n");
    expect(fs.readFileSync(path.join(dir, ".clawbox", "run-notes.md"), "utf8")).toBe("- an old lesson\n- a lesson the box just wrote\n");
  });

  it("moves only the base's ref when the folder is on another branch, and never touches the tree", async () => {
    const merged = mergeOnGitHub();
    git(dir, "checkout", "-q", "-b", "clawbox/team-abcd1234");
    fs.writeFileSync(path.join(dir, "notes.txt"), "the team's, uncommitted\n");
    expect(await bringBaseHome({ projectDir: dir, base: "master" })).toEqual({ ok: true, moved: true, commit: merged, checkedOut: false });
    expect(git(dir, "rev-parse", "master")).toBe(merged);
    expect(git(dir, "rev-parse", "--abbrev-ref", "HEAD")).toBe("clawbox/team-abcd1234");
    expect(fs.existsSync(path.join(dir, "feature.txt"))).toBe(false);
    expect(fs.readFileSync(path.join(dir, "notes.txt"), "utf8")).toBe("the team's, uncommitted\n");
  });

  it("refuses a base that went its own way: never a merge, never a rebase", async () => {
    mergeOnGitHub();
    fs.writeFileSync(path.join(dir, "local.txt"), "committed here only\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "local work");
    const before = git(dir, "rev-parse", "HEAD");
    const home = await bringBaseHome({ projectDir: dir, base: "master" });
    expect(home).toMatchObject({ ok: false, reason: "diverged" });
    expect(git(dir, "rev-parse", "HEAD")).toBe(before);
    expect(git(dir, "log", "--oneline", "--merges")).toBe("");
  });

  it("says a fetch that failed, and moves nothing", async () => {
    const before = git(dir, "rev-parse", "HEAD");
    git(dir, "remote", "set-url", "origin", path.join(origin, "gone"));
    const home = await bringBaseHome({ projectDir: dir, base: "master" });
    expect(home).toMatchObject({ ok: false, reason: "fetch" });
    expect(git(dir, "rev-parse", "HEAD")).toBe(before);
    // And a project with no remote at all.
    git(dir, "remote", "remove", "origin");
    expect(await bringBaseHome({ projectDir: dir, base: "master" })).toMatchObject({ ok: false, reason: "fetch" });
  });

  it("takes the box's own untracked favicon out of the way of one the merge brings", async () => {
    const merged = mergeOnGitHub("favicon.ico");
    fs.writeFileSync(path.join(dir, "favicon.ico"), "drawn by the box\n");
    expect(await bringBaseHome({ projectDir: dir, base: "master" })).toEqual({ ok: true, moved: true, commit: merged, checkedOut: true });
    expect(fs.readFileSync(path.join(dir, "favicon.ico"), "utf8")).toBe("merged work\n");
  });
});

describe("merging a run's branch home", () => {
  /** A run's worktree with one commit on its branch. */
  async function withWork(runId: string) {
    const made = await addRunWorktree({ projectDir: dir, runId, protectedRoot: PROTECTED });
    if (!made.ok) throw new Error(made.detail);
    fs.writeFileSync(path.join(made.path, "feature.js"), "export const feature = 1;\n");
    git(made.path, "add", "-A");
    git(made.path, "commit", "-q", "-m", "the run's work");
    return made;
  }

  const merge = (branch: string, base: string) =>
    mergeRunBranch({ projectDir: dir, branch, base, message: "Coding agent: bring it home" });

  it("merges the branch into the project's base branch and names the merge commit", async () => {
    const made = await withWork("run-merge0001");
    const out = await merge(made.branch, made.base);
    expect(out).toMatchObject({ ok: true, merged: true });
    if (!out.ok) return;
    expect(out.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(git(dir, "rev-parse", "HEAD")).toBe(out.commit);
    expect(fs.existsSync(path.join(dir, "feature.js"))).toBe(true);
  });

  it("answers merged: false with no commit when the branch holds nothing", async () => {
    const made = await addRunWorktree({ projectDir: dir, runId: "run-empty0001", protectedRoot: PROTECTED });
    if (!made.ok) throw new Error(made.detail);
    expect(await merge(made.branch, made.base)).toEqual({ ok: true, merged: false, commit: null });
  });

  it("refuses `dirty` over the owner's own uncommitted work, and leaves every byte of it alone", async () => {
    const made = await withWork("run-dirty0001");
    fs.writeFileSync(path.join(dir, "index.html"), "<h1>mine, not committed</h1>\n");
    fs.writeFileSync(path.join(dir, "scratch.txt"), "untracked\n");
    const head = git(dir, "rev-parse", "HEAD");
    expect(await merge(made.branch, made.base)).toMatchObject({ ok: false, reason: "dirty" });
    // Not stashed, not discarded, not committed for them: exactly as it was.
    expect(fs.readFileSync(path.join(dir, "index.html"), "utf8")).toContain("mine, not committed");
    expect(fs.readFileSync(path.join(dir, "scratch.txt"), "utf8")).toBe("untracked\n");
    expect(git(dir, "rev-parse", "HEAD")).toBe(head);
  });

  /** What the box draws into the project folder at a run's start, while the run is out in its worktree. */
  const drawBoxFavicons = () => {
    fs.writeFileSync(path.join(dir, "favicon.png"), "box-png");
    fs.writeFileSync(path.join(dir, "favicon.ico"), "box-ico");
  };
  const untracked = () => git(dir, "ls-files", "--others", "--exclude-standard").split("\n").filter(Boolean).sort();

  it("does not count the box's own untracked favicons at the root as the owner's changes, and never commits them", async () => {
    const made = await withWork("run-icons0001");
    drawBoxFavicons();
    const out = await merge(made.branch, made.base);
    expect(out).toMatchObject({ ok: true, merged: true });
    expect(fs.existsSync(path.join(dir, "feature.js"))).toBe(true);
    // Still there, still untracked, still the box's bytes: in nobody's history.
    expect(untracked()).toEqual(["favicon.ico", "favicon.png"]);
    expect(fs.readFileSync(path.join(dir, "favicon.png"), "utf8")).toBe("box-png");
    expect(git(dir, "log", "--all", "--format=", "--name-only")).not.toMatch(/favicon/);
  });

  it("still refuses `dirty` over any other untracked file beside the favicons, one in a sub-folder, and a favicon the project tracks", async () => {
    const made = await withWork("run-icons0002");
    const head = git(dir, "rev-parse", "HEAD");
    drawBoxFavicons();
    fs.writeFileSync(path.join(dir, "notes.txt"), "the owner's\n");
    expect(await merge(made.branch, made.base)).toMatchObject({ ok: false, reason: "dirty" });
    expect(fs.readFileSync(path.join(dir, "notes.txt"), "utf8")).toBe("the owner's\n");
    fs.rmSync(path.join(dir, "notes.txt"));

    // The root only: a favicon in a sub-folder is the project's own.
    fs.mkdirSync(path.join(dir, "assets"));
    fs.writeFileSync(path.join(dir, "assets", "favicon.png"), "the owner's");
    expect(await merge(made.branch, made.base)).toMatchObject({ ok: false, reason: "dirty" });
    fs.rmSync(path.join(dir, "assets"), { recursive: true });

    // Untracked only: a favicon the project committed and then changed is the owner's change.
    fs.rmSync(path.join(dir, "favicon.png"));
    fs.writeFileSync(path.join(dir, "favicon.png"), "committed");
    git(dir, "add", "favicon.png");
    git(dir, "commit", "-q", "-m", "the owner's favicon");
    fs.writeFileSync(path.join(dir, "favicon.png"), "changed, not committed");
    expect(await merge(made.branch, made.base)).toMatchObject({ ok: false, reason: "dirty" });
    expect(fs.readFileSync(path.join(dir, "favicon.png"), "utf8")).toBe("changed, not committed");
    expect(git(dir, "log", "-1", "--format=%s")).toBe("the owner's favicon");
    expect(git(dir, "rev-list", "--count", `${head}..HEAD`)).toBe("1");
  });

  it("lets a favicon the branch brought win over the box's untracked copy, and leaves the one it did not bring alone", async () => {
    const made = await withWork("run-icons0003");
    fs.writeFileSync(path.join(made.path, "favicon.png"), "the run's png");
    git(made.path, "add", "favicon.png");
    git(made.path, "commit", "-q", "-m", "the run's favicon");
    drawBoxFavicons();
    const out = await merge(made.branch, made.base);
    expect(out).toMatchObject({ ok: true, merged: true });
    expect(fs.readFileSync(path.join(dir, "favicon.png"), "utf8")).toBe("the run's png");
    expect(git(dir, "ls-files", "favicon.png")).toBe("favicon.png");
    expect(fs.readFileSync(path.join(dir, "favicon.ico"), "utf8")).toBe("box-ico");
    expect(untracked()).toEqual(["favicon.ico"]);
  });

  it("puts the box's favicon back when a merge that brought one does not land", async () => {
    const made = await addRunWorktree({ projectDir: dir, runId: "run-icons0004", protectedRoot: PROTECTED });
    if (!made.ok) throw new Error(made.detail);
    fs.writeFileSync(path.join(made.path, "index.html"), "<h1>the run's line</h1>\n");
    fs.writeFileSync(path.join(made.path, "favicon.png"), "the run's png");
    git(made.path, "add", "-A");
    git(made.path, "commit", "-q", "-m", "the run's edit and favicon");
    fs.writeFileSync(path.join(dir, "index.html"), "<h1>the owner's line</h1>\n");
    git(dir, "commit", "-q", "-am", "the owner's edit");
    const head = git(dir, "rev-parse", "HEAD");
    drawBoxFavicons();
    expect(await merge(made.branch, made.base)).toMatchObject({ ok: false, reason: "conflict" });
    expect(git(dir, "rev-parse", "HEAD")).toBe(head);
    expect(fs.readFileSync(path.join(dir, "favicon.png"), "utf8")).toBe("box-png");
    expect(untracked()).toEqual(["favicon.ico", "favicon.png"]);
  });

  it("refuses `not_on_base` when the project has moved to another branch, and never moves it back", async () => {
    const made = await withWork("run-moved0001");
    git(dir, "checkout", "-q", "-b", "release");
    const out = await merge(made.branch, made.base);
    expect(out).toMatchObject({ ok: false, reason: "not_on_base" });
    if (out.ok) return;
    expect(out.detail).toContain("release");
    expect(git(dir, "rev-parse", "--abbrev-ref", "HEAD")).toBe("release");
  });

  it("never moves the checkout of a team that is STILL working: its workers merge into whatever the checkout is on", async () => {
    // A single run can settle while a team's worker is out in its own
    // worktree. Put back on the base, the checkout would take that worker's
    // merge on the base — past the team's review and its pull request.
    git(dir, "checkout", "-q", "-b", "clawbox/team-live0001");
    const made = await withWork("run-teamlive01");
    const asked: string[] = [];
    const out = await mergeRunBranch({ projectDir: dir, branch: made.branch, base: made.base, message: "Coding agent: test", teamLive: async (branch) => { asked.push(branch); return true; } });
    expect(asked).toEqual(["clawbox/team-live0001"]);
    expect(out).toMatchObject({ ok: false, reason: "not_on_base" });
    if (out.ok) return;
    expect(out.detail).toBe("the project is on clawbox/team-live0001, the branch of a coding team that is still working");
    expect(git(dir, "rev-parse", "--abbrev-ref", "HEAD")).toBe("clawbox/team-live0001");
    // The same folder once that team has settled: put back, as for any finished team's.
    const later = await mergeRunBranch({ projectDir: dir, branch: made.branch, base: made.base, message: "Coding agent: test", teamLive: async () => false });
    expect(later).toMatchObject({ ok: true, merged: true, returnedFrom: "clawbox/team-live0001" });
  });

  it("puts a CLEAN checkout a coding team left on its branch back on the base, and lands the run's work there", async () => {
    // A team leaves the checkout on its branch; a run started there forks from
    // the base (forkBase), so its merge home was refused before it began.
    git(dir, "checkout", "-q", "-b", "clawbox/team-abcd1234");
    fs.writeFileSync(path.join(dir, "team.txt"), "the team's unmerged work\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "the team's work");
    const made = await withWork("run-teamhome01");
    expect(made.base).not.toBe("clawbox/team-abcd1234");
    const out = await merge(made.branch, made.base);
    expect(out).toMatchObject({ ok: true, merged: true, returnedFrom: "clawbox/team-abcd1234" });
    expect(git(dir, "rev-parse", "--abbrev-ref", "HEAD")).toBe(made.base);
    // The team's branch keeps everything on it; the base holds the run's work and not the team's.
    expect(git(dir, "log", "-1", "--format=%s", "clawbox/team-abcd1234")).toBe("the team's work");
    expect(fs.existsSync(path.join(dir, "team.txt"))).toBe(false);
    expect(git(dir, "status", "--porcelain")).toBe("");
  });

  it("leaves a team's branch checked out when the folder holds uncommitted work, and when the run has nothing to land", async () => {
    git(dir, "checkout", "-q", "-b", "clawbox/team-abcd1234");
    const empty = await addRunWorktree({ projectDir: dir, runId: "run-teamhome02", protectedRoot: PROTECTED });
    if (!empty.ok) throw new Error(empty.detail);
    expect(await merge(empty.branch, empty.base)).toMatchObject({ ok: false, reason: "not_on_base" });
    expect(git(dir, "rev-parse", "--abbrev-ref", "HEAD")).toBe("clawbox/team-abcd1234");

    const made = await withWork("run-teamhome03");
    fs.writeFileSync(path.join(dir, "index.html"), "<h1>the owner's unsaved line</h1>\n");
    const out = await merge(made.branch, made.base);
    expect(out).toMatchObject({ ok: false, reason: "not_on_base" });
    if (out.ok) return;
    expect(out.detail).toContain("clawbox/team-abcd1234");
    expect(git(dir, "rev-parse", "--abbrev-ref", "HEAD")).toBe("clawbox/team-abcd1234");
    expect(fs.readFileSync(path.join(dir, "index.html"), "utf8")).toBe("<h1>the owner's unsaved line</h1>\n");
  });

  it("refuses `conflict` and aborts rather than guessing, leaving the project on its own commit", async () => {
    const made = await addRunWorktree({ projectDir: dir, runId: "run-clash0001", protectedRoot: PROTECTED });
    if (!made.ok) throw new Error(made.detail);
    fs.writeFileSync(path.join(made.path, "index.html"), "<h1>the run's line</h1>\n");
    git(made.path, "add", "-A");
    git(made.path, "commit", "-q", "-m", "the run's edit");
    // The project edits the same line and COMMITS it, so the tree is clean and
    // the merge gets far enough to conflict.
    fs.writeFileSync(path.join(dir, "index.html"), "<h1>the owner's line</h1>\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "the owner's edit");
    const head = git(dir, "rev-parse", "HEAD");
    expect(await merge(made.branch, made.base)).toMatchObject({ ok: false, reason: "conflict" });
    expect(git(dir, "rev-parse", "HEAD")).toBe(head);
    expect(git(dir, "status", "--porcelain")).toBe("");
    expect(fs.readFileSync(path.join(dir, "index.html"), "utf8")).toContain("the owner's line");
  });
});
