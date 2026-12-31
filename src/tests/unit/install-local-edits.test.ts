import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawnSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { testEnv } from "@/tests/helpers/env";
import {
  accountOnlyHome, handOverOrder, recursiveChownRecorder, shellFunctionIfPresent,
} from "../helpers/account-only-home";

/**
 * Local edits survive an update (TASK-1316).
 *
 * A customer's box showed "The code on disk has uncommitted changes" beside a
 * failed update. Once that update does run, every road through it hard-resets
 * the checkout — install.sh's bootstrap block, sync_repo_to_update_target (step
 * 1 and `--step git_pull`), then src/lib/updater.ts's own reset and clean — and
 * the owner's edits used to go with no trace and no word.
 *
 * Everything here runs the SHIPPED shell — scripts/preserve-local-edits.sh and
 * functions sliced out of install.sh — against throwaway git fixtures: a dirty
 * tree, untracked files, a detached HEAD, no `.update-branch`. Only what needs
 * root or the network is stubbed.
 */

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const REPO = path.resolve(__dirname, "../../..");
const INSTALL_SH = fs.readFileSync(path.join(REPO, "install.sh"), "utf-8");
const PRESERVE = path.join(REPO, "scripts", "preserve-local-edits.sh");

const CAN_RUN =
  process.platform !== "win32"
  && spawnSync("bash", ["-c", "true"], { stdio: "ignore" }).status === 0
  && spawnSync("git", ["--version"], { stdio: "ignore" }).status === 0;
const d = CAN_RUN ? describe : describe.skip;

function fn(name: string): string {
  const start = INSTALL_SH.indexOf(`\n${name}() {`);
  if (start < 0) throw new Error(`${name} not found in install.sh`);
  const end = INSTALL_SH.indexOf("\n}", start + 1);
  return INSTALL_SH.slice(start + 1, end + 2);
}

let tmp: string;
let origin: string;
let checkout: string;
let saves: string;
let home: string;
let shims: string;

/** git in a fixture, with an identity and no global config leaking in. */
function git(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], {
    cwd,
    encoding: "utf-8",
    env: testEnv({ PATH: process.env.PATH ?? "", HOME: home, GIT_CONFIG_NOSYSTEM: "1" }),
  });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout.trim();
}

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

beforeEach(() => {
  // realpath: the bootstrap block compares `pwd -P` against a literal path.
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "clawbox-local-edits-")));
  home = path.join(tmp, "home");
  shims = path.join(tmp, "shims");
  fs.mkdirSync(home);
  fs.mkdirSync(shims);
  origin = path.join(tmp, "origin");
  checkout = path.join(tmp, "clawbox");
  saves = path.join(tmp, "clawbox-local-edits");
  if (!CAN_RUN) return;

  // The "release repository": main and beta, the shape of the real one.
  fs.mkdirSync(origin);
  git(origin, "init", "-q", "-b", "main");
  write(path.join(origin, ".gitignore"), "node_modules/\ndata/\n.update-branch\n");
  write(path.join(origin, "install.sh"), "#!/usr/bin/env bash\necho re-executed\n");
  write(path.join(origin, "scripts", "a.sh"), "echo a\n");
  write(path.join(origin, "config", "c.conf"), "one\n");
  write(path.join(origin, "src", "app.ts"), "export const v = 1;\n");
  git(origin, "add", "-A");
  git(origin, "commit", "-q", "-m", "release 1");
  git(origin, "checkout", "-q", "-b", "beta");
  write(path.join(origin, "src", "app.ts"), "export const v = 2;\n");
  git(origin, "commit", "-q", "-am", "beta 2");
  git(origin, "checkout", "-q", "main");

  git(tmp, "clone", "-q", "--branch", "beta", origin, checkout);
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** What reads and checks the update source, on this fixture's release repository. */
function updateSource(): string[] {
  return [
    `REPO_URL=${JSON.stringify(`file://${origin}`)}`,
    fn("read_update_source"),
    fn("point_checkout_at_source"),
    fn("check_update_source").split("/etc/clawbox/").join(`${path.join(tmp, "etc")}/`),
  ];
}

/** Give the checkout the edits an owner makes: tracked, staged, untracked, ignored. */
function dirty(): void {
  write(path.join(checkout, "src", "app.ts"), "export const v = 2; // tuned on the box\n");
  git(checkout, "rm", "-q", "--cached", "config/c.conf");
  fs.rmSync(path.join(checkout, "config", "c.conf"));
  write(path.join(checkout, "notes.md"), "my notes\n");
  write(path.join(checkout, "tools", "helper.sh"), "echo mine\n");
  // Ignored state the update must neither copy nor remove.
  write(path.join(checkout, "data", "config.json"), "{}\n");
  write(path.join(checkout, "node_modules", "x", "index.js"), "module.exports = 1;\n");
}

/** Advance origin/beta, so the update has somewhere to go. */
function release(): string {
  git(origin, "checkout", "-q", "beta");
  write(path.join(origin, "src", "app.ts"), "export const v = 3;\n");
  git(origin, "commit", "-q", "-am", "beta 3");
  git(origin, "checkout", "-q", "main");
  return git(origin, "rev-parse", "beta");
}

/** `git` that refuses `stash`, and an `id` that answers 0 — for the refusals. */
function shim(name: "git-no-stash" | "id-root"): void {
  if (name === "git-no-stash") {
    const real = spawnSync("bash", ["-c", "command -v git"], { encoding: "utf-8" }).stdout.trim();
    write(path.join(shims, "git"), `#!/usr/bin/env bash\nfor a in "$@"; do [ "$a" = stash ] && { echo "stash refused" >&2; exit 1; }; done\nexec ${real} "$@"\n`);
    fs.chmodSync(path.join(shims, "git"), 0o755);
  } else {
    const real = spawnSync("bash", ["-c", "command -v id"], { encoding: "utf-8" }).stdout.trim();
    write(path.join(shims, "id"), `#!/usr/bin/env bash\nif [ "$#" = 1 ] && [ "$1" = -u ]; then echo 0; exit 0; fi\nexec ${real} "$@"\n`);
    fs.chmodSync(path.join(shims, "id"), 0o755);
  }
}

function env(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return testEnv({
    PATH: `${shims}:${process.env.PATH ?? ""}`,
    HOME: home,
    GIT_CONFIG_NOSYSTEM: "1",
    CLAWBOX_LOCAL_EDITS_DIR: saves,
    CLAWBOX_GIT_RETRIES: "1",
    ...extra,
  });
}

function savedDirs(): string[] {
  return fs.existsSync(saves) ? fs.readdirSync(saves).sort() : [];
}

/** step_bootstrap_updater as the in-app update's step 1 runs it, root and network stubbed. */
function runStep1(extra: Record<string, string> = {}, srcDir: string = REPO): { status: number; out: string } {
  const script = [
    "set -euo pipefail",
    `PROJECT_DIR=${JSON.stringify(checkout)}`,
    // install.sh reads scripts/ out of $SRC_DIR — the root-owned mirror on a box.
    `SRC_DIR=${JSON.stringify(srcDir)}`,
    "CLAWBOX_USER=clawbox",
    // What sync_repo_to_update_target hands the (stubbed) downgrade guard.
    `CLAWBOX_HOME=${JSON.stringify(tmp)}`,
    "CLAWBOX_EDITION=openclaw",
    "ROOT_EXEC_TREE_RESYNCED=0",
    "chown() { :; }",
    "step_fix_git_perms() { :; }",
    // The harness-downgrade guard has its own suite (install-harness-downgrade-guard.test.ts).
    "harness_downgrade_guard() { :; }",
    "handover_legacy_updater() { :; }",
    "refresh_root_exec_manifest() { echo manifest-refreshed; }",
    'record_provision_failure() { echo "recorded $1"; }',
    fn("git_retryable_failure"),
    fn("git_with_retry"),
    ...updateSource(),
    fn("use_tree_owner_for_git"),
    fn("preserve_local_edits"),
    fn("is_safe_git_ref"),
    fn("recover_detached_branch"),
    fn("resolve_update_branch"),
    fn("refuse_unresolved_update_target"),
    // A trial box is one with this file: the fixture's own, never the host's.
    fn("sync_repo_to_update_target").split("/etc/clawbox/trial.env").join(path.join(tmp, "trial.env")),
    fn("step_bootstrap_updater"),
    "step_bootstrap_updater",
  ].join("\n");
  const r = spawnSync("bash", ["-c", script], { encoding: "utf-8", env: env(extra) });
  return { status: r.status ?? -1, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

d("sync_repo_to_update_target on a trial box (TASK-3179)", () => {
  it("refuses, with the tree untouched, a fetched target that has no trial support", () => {
    write(path.join(tmp, "trial.env"), "");
    const before = git(checkout, "rev-parse", "HEAD");
    release();

    const r = runStep1();
    expect(r.status).not.toBe(0);
    expect(r.out).toContain("this version is not available for trial ClawBoxes yet");
    expect(git(checkout, "rev-parse", "HEAD")).toBe(before);
    expect(r.out).not.toContain("manifest-refreshed");
  });

  it("updates onto a fetched target with trial support, and asks no box that is not a trial", () => {
    write(path.join(tmp, "trial.env"), "");
    git(origin, "checkout", "-q", "beta");
    write(path.join(origin, "scripts", "trial", "pool-agent.mjs"), "// pool agent\n");
    git(origin, "add", "-A");
    git(origin, "commit", "-q", "-m", "beta with trial support");
    git(origin, "checkout", "-q", "main");
    const target = git(origin, "rev-parse", "beta");
    const r = runStep1();
    expect(r.status, r.out).toBe(0);
    expect(git(checkout, "rev-parse", "HEAD")).toBe(target);

    // Not a trial: a target without trial support is installed as before.
    fs.rmSync(path.join(tmp, "trial.env"));
    git(origin, "checkout", "-q", "beta");
    git(origin, "rm", "-q", "-r", "scripts/trial");
    git(origin, "commit", "-q", "-m", "beta without trial support");
    git(origin, "checkout", "-q", "main");
    const plain = git(origin, "rev-parse", "beta");
    const p = runStep1();
    expect(p.status, p.out).toBe(0);
    expect(git(checkout, "rev-parse", "HEAD")).toBe(plain);
  });

  /**
   * Origin/beta gains trial support; returns [the commit without it, the one with it].
   * The git shim logs every argv, refuses a plain `checkout <branch>` (so the
   * branch is made with `-b`), and, with MOVE_TO set, moves origin/beta there
   * the moment the trial-support check has passed: a version check's fetch
   * landing between the check and the reset.
   */
  function trialRelease(): [string, string] {
    const without = git(origin, "rev-parse", "beta");
    git(origin, "checkout", "-q", "beta");
    write(path.join(origin, "scripts", "trial", "pool-agent.mjs"), "// pool agent\n");
    git(origin, "add", "-A");
    git(origin, "commit", "-q", "-m", "beta with trial support");
    git(origin, "checkout", "-q", "main");
    const real = spawnSync("bash", ["-c", "command -v git"], { encoding: "utf-8" }).stdout.trim();
    write(path.join(shims, "git"), [
      "#!/usr/bin/env bash",
      `printf '%s\\n' "$*" >> ${JSON.stringify(path.join(tmp, "git.log"))}`,
      'if [ "${3:-}" = -C ] && [ "${5:-}" = checkout ] && [ "$#" = 6 ]; then exit 1; fi',
      'if [ "${3:-}" = -C ] && [ "${5:-}" = cat-file ]; then',
      `  ${real} "$@" || exit $?`,
      `  [ -z "\${MOVE_TO:-}" ] || ${real} -C "$4" update-ref refs/remotes/origin/beta "$MOVE_TO"`,
      "  exit 0",
      "fi",
      `exec ${real} "$@"`,
      "",
    ].join("\n"));
    fs.chmodSync(path.join(shims, "git"), 0o755);
    // No local beta: the sync has to create it.
    git(checkout, "checkout", "-q", "--detach");
    git(checkout, "branch", "-q", "-D", "beta");
    return [without, git(origin, "rev-parse", "beta")];
  }
  const gitLog = (sub: string) => fs.readFileSync(path.join(tmp, "git.log"), "utf-8").split("\n")
    .filter((l) => l.split(" ").includes(sub));

  it("checks, checks out and resets to one resolved commit", () => {
    write(path.join(tmp, "trial.env"), "");
    const [, target] = trialRelease();

    const r = runStep1({ CLAWBOX_BRANCH: "beta" });
    expect(r.status, r.out).toBe(0);
    expect(git(checkout, "rev-parse", "HEAD")).toBe(target);
    expect(gitLog("cat-file").map((l) => l.split(" ").pop())).toEqual([`${target}:scripts/trial/pool-agent.mjs`]);
    expect(gitLog("checkout").filter((l) => l.includes(" -b ")).map((l) => l.split(" ").slice(-2).join(" "))).toEqual([`beta ${target}`]);
    expect(gitLog("reset").map((l) => l.split(" ").slice(-2).join(" "))).toEqual(["--hard HEAD", `--hard ${target}`]);
  });

  it("installs the commit it checked, not one origin/beta moved to after the check", () => {
    write(path.join(tmp, "trial.env"), "");
    const [without, target] = trialRelease();

    const r = runStep1({ CLAWBOX_BRANCH: "beta", MOVE_TO: without });
    expect(r.status, r.out).toBe(0);
    // The ref did move: the reset still took the commit the check read.
    expect(git(checkout, "rev-parse", "origin/beta")).toBe(without);
    expect(git(checkout, "rev-parse", "HEAD")).toBe(target);
    expect(fs.existsSync(path.join(checkout, "scripts", "trial", "pool-agent.mjs"))).toBe(true);
  });
});

d("sync_repo_to_update_target saves the owner's edits, then updates a clean tree", () => {
  it("updates a DETACHED HEAD with no .update-branch, and keeps every edit outside the tree", () => {
    git(checkout, "checkout", "-q", "--detach");
    expect(fs.existsSync(path.join(checkout, ".update-branch"))).toBe(false);
    const base = git(checkout, "rev-parse", "HEAD");
    dirty();
    const target = release();

    const r = runStep1();
    expect(r.status, r.out).toBe(0);
    // No pin, no branch: the target still resolves — to the branch this
    // checkout came from, never to main — and the update runs.
    expect(r.out).toContain("Refreshing updater files on branch 'beta'");
    expect(git(checkout, "rev-parse", "HEAD")).toBe(target);
    // ...on a clean tree: tracked edits reset, untracked files cleaned.
    expect(git(checkout, "status", "--porcelain")).toBe("");
    expect(fs.existsSync(path.join(checkout, "notes.md"))).toBe(false);
    // Ignored state is neither copied nor removed.
    expect(fs.readFileSync(path.join(checkout, "data", "config.json"), "utf-8")).toBe("{}\n");
    expect(fs.existsSync(path.join(checkout, "node_modules", "x", "index.js"))).toBe(true);

    // One dated save, outside the tree, and the owner is told where.
    const dirs = savedDirs();
    expect(dirs).toHaveLength(1);
    expect(dirs[0]).toMatch(/^\d{8}T\d{6}Z$/);
    const saved = path.join(saves, dirs[0]);
    expect(r.out).toMatch(/^CLAWBOX-WARN\[local-edits-saved\]: .*2 changed files, 2 new files/m);
    expect(r.out).toContain(saved);
    expect(fs.readFileSync(path.join(saved, "BASE"), "utf-8")).toContain(base);
    expect(fs.readFileSync(path.join(saved, "untracked", "notes.md"), "utf-8")).toBe("my notes\n");
    expect(fs.readFileSync(path.join(saved, "untracked", "tools", "helper.sh"), "utf-8")).toBe("echo mine\n");
    expect(fs.existsSync(path.join(saved, "untracked", "data"))).toBe(false);
    expect(fs.existsSync(path.join(saved, "untracked", "node_modules"))).toBe(false);
    expect(fs.readFileSync(path.join(saved, "README.txt"), "utf-8")).toContain("git apply --3way");
    // Private to the owner: an edit can be anything, a pasted key included.
    expect(fs.statSync(saved).mode & 0o077).toBe(0);

    // The patch is the edit: applied to the commit it was made on, it gives
    // the owner's tree back.
    git(checkout, "checkout", "-q", "--detach", base);
    git(checkout, "apply", path.join(saved, "tracked.patch"));
    expect(fs.readFileSync(path.join(checkout, "src", "app.ts"), "utf-8")).toBe("export const v = 2; // tuned on the box\n");
    expect(fs.existsSync(path.join(checkout, "config", "c.conf"))).toBe(false);
  });

  it("updates a named branch with no .update-branch", () => {
    dirty();
    const target = release();
    const r = runStep1();
    expect(r.status, r.out).toBe(0);
    expect(git(checkout, "rev-parse", "HEAD")).toBe(target);
    expect(git(checkout, "status", "--porcelain")).toBe("");
    expect(savedDirs()).toHaveLength(1);
  });

  it("saves nothing, and says nothing, over a clean tree", () => {
    const target = release();
    const r = runStep1();
    expect(r.status, r.out).toBe(0);
    expect(git(checkout, "rev-parse", "HEAD")).toBe(target);
    expect(r.out).not.toContain("CLAWBOX-WARN");
    expect(fs.existsSync(saves)).toBe(false);
  });

  it("falls back to the checkout's git stash when the copy cannot be written, and still updates", () => {
    dirty();
    const target = release();
    // A FILE where the save directory should go: mkdir fails, as on a full disk.
    fs.writeFileSync(saves, "not a directory");
    const r = runStep1();
    expect(r.status, r.out).toBe(0);
    expect(r.out).toMatch(/^CLAWBOX-WARN\[local-edits-saved\]: .*git stash/m);
    expect(git(checkout, "rev-parse", "HEAD")).toBe(target);
    const stash = git(checkout, "stash", "list");
    expect(stash).toContain("clawbox-update");
    // The stash holds the untracked files too.
    expect(git(checkout, "show", "--name-only", "--format=", "stash@{0}^3")).toContain("notes.md");
  });

  it("refuses to reset edits it could not save anywhere, and leaves the tree exactly as it was", () => {
    dirty();
    release();
    const before = git(checkout, "rev-parse", "HEAD");
    fs.writeFileSync(saves, "not a directory");
    shim("git-no-stash");
    const r = runStep1();
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/^Error: this ClawBox has local changes to its code that could not be saved/m);
    expect(git(checkout, "rev-parse", "HEAD")).toBe(before);
    expect(fs.readFileSync(path.join(checkout, "src", "app.ts"), "utf-8")).toContain("tuned on the box");
    expect(fs.readFileSync(path.join(checkout, "notes.md"), "utf-8")).toBe("my notes\n");
  });

  it("leaves the first-boot installer's marker alone: not an owner edit, not a stray to clean", () => {
    // E2E Install's harness drops .needs-install in the checkout and waits for
    // it to go as the sign install.sh FINISHED. Untracked, the save counted it
    // as an owner edit and the clean deleted it at the start of the install,
    // and the suite ran against a box still installing. The rules are the
    // repository's own .gitignore, applied without committing it.
    fs.copyFileSync(path.join(REPO, ".gitignore"), path.join(checkout, ".git", "info", "exclude"));
    write(path.join(checkout, ".needs-install"), "");
    const target = release();
    const r = runStep1();
    expect(r.status, r.out).toBe(0);
    expect(git(checkout, "rev-parse", "HEAD")).toBe(target);
    expect(fs.existsSync(path.join(checkout, ".needs-install"))).toBe(true);
    expect(r.out).not.toContain("CLAWBOX-WARN");
    expect(fs.existsSync(saves)).toBe(false);
  });

  it("with no helper beside install.sh, keeps the edits in the checkout's stash and still updates", () => {
    // `bash <(curl …)` has no scripts/ beside it. A missing helper must never
    // stop an update; the edits go where the helper's own fallback puts them.
    dirty();
    const target = release();
    const bare = path.join(tmp, "no-scripts");
    fs.mkdirSync(bare);
    const r = runStep1({}, bare);
    expect(r.status, r.out).toBe(0);
    expect(r.out).toMatch(/^CLAWBOX-WARN\[local-edits-saved\]: .*git stash \("clawbox-update \d{8}T\d{6}Z"\)/m);
    expect(git(checkout, "rev-parse", "HEAD")).toBe(target);
    expect(git(checkout, "status", "--porcelain")).toBe("");
    expect(git(checkout, "stash", "list")).toContain("clawbox-update");
    expect(git(checkout, "show", "--name-only", "--format=", "stash@{0}^3")).toContain("notes.md");
    expect(fs.existsSync(saves)).toBe(false);
  });

  it("with no helper, updates a clean tree without a word, and refuses only edits the stash cannot take", () => {
    const bare = path.join(tmp, "no-scripts");
    fs.mkdirSync(bare);
    const target = release();
    const clean = runStep1({}, bare);
    expect(clean.status, clean.out).toBe(0);
    expect(clean.out).not.toContain("CLAWBOX-WARN");
    expect(git(checkout, "rev-parse", "HEAD")).toBe(target);

    dirty();
    const before = git(checkout, "rev-parse", "HEAD");
    shim("git-no-stash");
    const r = runStep1({}, bare);
    expect(r.status).toBe(1);
    expect(r.out).toContain("git stash could not take them");
    expect(git(checkout, "rev-parse", "HEAD")).toBe(before);
    expect(fs.readFileSync(path.join(checkout, "notes.md"), "utf-8")).toBe("my notes\n");
  });

  it("saves before EVERY reset in the function, and cleans only after the reset to upstream", () => {
    const body = fn("sync_repo_to_update_target");
    const saveAt = body.indexOf("preserve_local_edits");
    expect(saveAt).toBeGreaterThan(-1);
    const resets = [...body.matchAll(/reset --hard/g)].map((m) => m.index ?? -1);
    expect(resets.length).toBeGreaterThanOrEqual(2);
    for (const at of resets) expect(saveAt).toBeLessThan(at);
    expect(body.indexOf("clean -fd")).toBeGreaterThan(Math.max(...resets));
    // step_git_pull (the full install) reaches the same function.
    expect(fn("step_git_pull")).toContain("sync_repo_to_update_target");
  });
});

d("the bootstrap block saves before ITS reset, the first one an update performs", () => {
  /**
   * The block at the top of install.sh, run for real: it fetches, resets the
   * checkout to origin/<branch> and re-execs. Retargeted onto the fixture by
   * replacing the two literal paths it names, exactly as
   * install-bootstrap-manifest.test.ts does; $_self is a stand-in "mirror"
   * holding scripts/preserve-local-edits.sh, as the root-owned one does.
   */
  function runBootstrap(extra: Record<string, string> = {}): { status: number; out: string } {
    const start = INSTALL_SH.indexOf('_self="$(cd "$(dirname "${BASH_SOURCE[0]}")"');
    const end = INSTALL_SH.indexOf("# ── Constants");
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const mirror = path.join(tmp, "mirror");
    fs.mkdirSync(path.join(mirror, "scripts"), { recursive: true });
    fs.copyFileSync(PRESERVE, path.join(mirror, "scripts", "preserve-local-edits.sh"));
    const block = INSTALL_SH.slice(start, end)
      .split("/var/lib/clawbox/root-exec-mirror").join(mirror)
      .split("/home/clawbox/clawbox").join(checkout)
      // Never the box's real manifest helper: this runner may BE a ClawBox.
      .split("/usr/local/libexec/clawbox/clawbox-root-manifest.sh").join(path.join(tmp, "no-such-helper"))
      // A trial box is one with this file: the fixture's own, never the host's.
      .split("/etc/clawbox/trial.env").join(path.join(tmp, "trial.env"))
      .split("/etc/clawbox/root-exec").join(path.join(tmp, "etc", "root-exec"));
    const script = [
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      fn("git_retryable_failure"),
      fn("git_with_retry"),
      ...updateSource(),
      fn("use_tree_owner_for_git"),
      fn("preserve_local_edits"),
      fn("_clawbox_may_self_update"),
      // Asked before this reset too; it has its own suite (install-harness-downgrade-guard.test.ts).
      "harness_downgrade_guard() { :; }",
      block,
      'echo "after-bootstrap bootstrapped=${CLAWBOX_INSTALL_BOOTSTRAPPED:-no}"',
    ].join("\n");
    fs.writeFileSync(path.join(mirror, "install.sh"), script);
    const r = spawnSync("bash", [path.join(mirror, "install.sh")], { encoding: "utf-8", env: env(extra) });
    return { status: r.status ?? -1, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
  }

  it("saves the edits, then resets and re-execs", () => {
    dirty();
    const target = release();
    const r = runBootstrap();
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain("CLAWBOX-WARN[local-edits-saved]");
    expect(r.out).toContain("after-bootstrap bootstrapped=1");
    expect(git(checkout, "rev-parse", "HEAD")).toBe(target);
    expect(savedDirs()).toHaveLength(1);
    const saved = path.join(saves, savedDirs()[0]);
    expect(fs.readFileSync(path.join(saved, "untracked", "notes.md"), "utf-8")).toBe("my notes\n");
  });

  it("one update, one save: the sync after the bootstrap names the bootstrap's save", () => {
    // Measured on a lab board: one update wrote …T162140Z (tracked.patch +
    // untracked/) and …T162142Z (untracked/ only). The bootstrap's reset takes
    // the tracked changes and leaves the untracked files, and the sync two
    // seconds later found them and saved them again — so every update ate two
    // of the newest five.
    dirty();
    const target = release();
    const boot = runBootstrap();
    expect(boot.status, boot.out).toBe(0);
    // What the bootstrap leaves for the sync: the new files, and nothing else.
    expect(fs.existsSync(path.join(checkout, "notes.md"))).toBe(true);
    expect(git(checkout, "diff", "--name-only", "HEAD")).toBe("");

    const step1 = runStep1();
    expect(step1.status, step1.out).toBe(0);
    expect(git(checkout, "rev-parse", "HEAD")).toBe(target);
    expect(git(checkout, "status", "--porcelain")).toBe("");

    const dirs = savedDirs();
    expect(dirs).toHaveLength(1);
    const saved = path.join(saves, dirs[0]);
    expect(fs.existsSync(path.join(saved, "tracked.patch"))).toBe(true);
    expect(fs.readFileSync(path.join(saved, "untracked", "notes.md"), "utf-8")).toBe("my notes\n");
    expect(fs.readFileSync(path.join(saved, "untracked", "tools", "helper.sh"), "utf-8")).toBe("echo mine\n");
    // ...and the sync still tells the owner where their files went.
    expect(step1.out).toContain(`CLAWBOX-LOCAL-EDITS: ${saved}`);
    expect(step1.out).toContain("already saved in");
  });

  it("does not reset at all when the edits cannot be saved", () => {
    dirty();
    release();
    const before = git(checkout, "rev-parse", "HEAD");
    fs.writeFileSync(saves, "not a directory");
    shim("git-no-stash");
    const r = runBootstrap();
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain("local changes that could not be saved; not resetting it");
    expect(r.out).toContain("after-bootstrap bootstrapped=no");
    expect(git(checkout, "rev-parse", "HEAD")).toBe(before);
    expect(fs.readFileSync(path.join(checkout, "src", "app.ts"), "utf-8")).toContain("tuned on the box");
  });

  /** Origin/beta gains trial support; returns [the commit without it, the one with it]. */
  function trialBeta(): [string, string] {
    const without = release();
    git(origin, "checkout", "-q", "beta");
    write(path.join(origin, "scripts", "trial", "pool-agent.mjs"), "// pool agent\n");
    git(origin, "add", "-A");
    git(origin, "commit", "-q", "-m", "beta with trial support");
    git(origin, "checkout", "-q", "main");
    return [without, git(origin, "rev-parse", "beta")];
  }

  it("on a trial box, refuses a target without trial support before anything moves", () => {
    write(path.join(tmp, "trial.env"), "");
    dirty();
    release();
    const before = git(checkout, "rev-parse", "HEAD");
    const r = runBootstrap();
    expect(r.status).not.toBe(0);
    expect(r.out).toContain("Error: this version is not available for trial ClawBoxes yet; the trial keeps running as it is");
    expect(r.out).not.toContain("after-bootstrap");
    expect(git(checkout, "rev-parse", "HEAD")).toBe(before);
    expect(fs.readFileSync(path.join(checkout, "src", "app.ts"), "utf-8")).toContain("tuned on the box");
    expect(savedDirs()).toEqual([]);
    expect(git(checkout, "stash", "list")).toBe("");
  });

  it("on a trial box, resets to a target with trial support and re-execs", () => {
    write(path.join(tmp, "trial.env"), "");
    const [, target] = trialBeta();
    const r = runBootstrap();
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain("after-bootstrap bootstrapped=1");
    expect(git(checkout, "rev-parse", "HEAD")).toBe(target);
  });

  it("on a trial box, resets to the commit it checked, not one origin/beta moved to after the check", () => {
    write(path.join(tmp, "trial.env"), "");
    const [without, target] = trialBeta();
    // A fetch landing between the check and the reset: origin/beta moves back
    // to the commit without trial support the moment the check has passed.
    const real = spawnSync("bash", ["-c", "command -v git"], { encoding: "utf-8" }).stdout.trim();
    write(path.join(shims, "git"), [
      "#!/usr/bin/env bash",
      `printf '%s\\n' "$*" >> ${JSON.stringify(path.join(tmp, "git.log"))}`,
      'for a in "$@"; do [ "$a" = cat-file ] || continue',
      `  ${real} "$@" || exit $?`,
      `  ${real} -C ${JSON.stringify(checkout)} update-ref refs/remotes/origin/beta ${without}`,
      "  exit 0",
      "done",
      `exec ${real} "$@"`,
      "",
    ].join("\n"));
    fs.chmodSync(path.join(shims, "git"), 0o755);

    const r = runBootstrap();
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain("after-bootstrap bootstrapped=1");
    const log = fs.readFileSync(path.join(tmp, "git.log"), "utf-8").split("\n");
    expect(log.filter((l) => l.split(" ").includes("cat-file")).map((l) => l.split(" ").pop()))
      .toEqual([`${target}:scripts/trial/pool-agent.mjs`]);
    // The ref did move: the reset still took the commit the check read.
    expect(git(checkout, "rev-parse", "origin/beta")).toBe(without);
    expect(git(checkout, "rev-parse", "HEAD")).toBe(target);
  });
});

d("scripts/preserve-local-edits.sh", () => {
  function preserve(extra: Record<string, string> = {}): { status: number; out: string } {
    const r = spawnSync("bash", [PRESERVE, checkout], { encoding: "utf-8", env: env(extra) });
    return { status: r.status ?? -1, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
  }

  // TASK-3179: install.sh makes scripts/*.sh executable and some are 100644 in
  // git, so on a checkout whose git counts the bit (a fresh clone: a cloud VM)
  // every update said the box "had local changes (19 changed files…)".
  it("does not count an executable bit as a local edit, nor save one", () => {
    git(checkout, "config", "core.fileMode", "true");
    fs.chmodSync(path.join(checkout, "scripts", "a.sh"), 0o755);
    const clean = preserve();
    expect(clean.status, clean.out).toBe(0);
    expect(clean.out).toBe("");
    expect(savedDirs()).toEqual([]);

    write(path.join(checkout, "src", "app.ts"), "export const v = 2; // tuned on the box\n");
    const edited = preserve();
    expect(edited.status, edited.out).toBe(0);
    expect(edited.out).toContain("(1 changed file, 0 new files)");
    const [saved] = savedDirs();
    const patch = fs.readFileSync(path.join(saves, saved, "tracked.patch"), "utf-8");
    expect(patch).toContain("tuned on the box");
    expect(patch).not.toMatch(/^(?:old|new) mode/m);
  });

  it("keeps only the newest saves, and touches nothing it did not write", () => {
    fs.mkdirSync(saves, { recursive: true });
    const old = ["20260101T000000Z", "20260102T000000Z", "20260103T000000Z", "20260104T000000Z", "20260105T000000Z-2"];
    for (const name of old) fs.mkdirSync(path.join(saves, name));
    fs.mkdirSync(path.join(saves, "keep-me"));
    fs.writeFileSync(path.join(saves, "20260100T000000Z"), "a file, not a save");
    dirty();
    const r = preserve({ CLAWBOX_LOCAL_EDITS_KEEP: "3" });
    expect(r.status, r.out).toBe(0);
    const left = savedDirs();
    expect(left).toContain("keep-me");
    expect(left).toContain("20260100T000000Z");
    const dated = left.filter((n) => /^\d{8}T\d{6}Z(-\d+)?$/.test(n) && fs.statSync(path.join(saves, n)).isDirectory());
    expect(dated).toHaveLength(3);
    expect(dated).toContain("20260104T000000Z");
    expect(dated).toContain("20260105T000000Z-2");
    expect(dated.some((n) => n.startsWith("2026010") === false)).toBe(true);
  });

  it("as root over another account's tree, writes no copy — and neither blocks a clean tree nor drops edits", () => {
    // install.sh leaves git running as root when the tree's owning uid has no
    // account (use_tree_owner_for_git). Refusing there failed EVERY update,
    // clean tree included, with "could not be saved (is the disk full?)".
    shim("id-root");
    const clean = preserve();
    expect(clean.status, clean.out).toBe(0);
    expect(clean.out).not.toContain("CLAWBOX-WARN");

    dirty();
    const r = preserve();
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain("not writing a copy as root");
    expect(r.out).toMatch(/^CLAWBOX-WARN\[local-edits-saved\]: .*git stash/m);
    expect(r.out).toContain("CLAWBOX-LOCAL-EDITS: git-stash");
    // Root wrote nothing into the directory beside the tree...
    expect(fs.existsSync(saves)).toBe(false);
    // ...and the edits are in the checkout's stash, untracked files included.
    expect(git(checkout, "stash", "list")).toContain("clawbox-update");
    expect(git(checkout, "show", "--name-only", "--format=", "stash@{0}^3")).toContain("notes.md");
  });

  it("names the save that already holds every edit instead of writing another", () => {
    dirty();
    const first = preserve();
    expect(first.status, first.out).toBe(0);
    const [dir] = savedDirs();
    git(checkout, "reset", "-q", "--hard", "HEAD");
    const again = preserve();
    expect(again.status, again.out).toBe(0);
    expect(savedDirs()).toEqual([dir]);
    expect(again.out).toMatch(/^CLAWBOX-WARN\[local-edits-saved\]: .*0 changed files, 2 new files/m);
    expect(again.out).toContain(`CLAWBOX-LOCAL-EDITS: ${path.join(saves, dir)}`);
  });

  it("saves again whatever the newest save does not hold byte for byte", () => {
    dirty();
    expect(preserve().status).toBe(0);
    git(checkout, "reset", "-q", "--hard", "HEAD");

    // A new file changed since the save: a second save, holding the new bytes.
    write(path.join(checkout, "notes.md"), "my notes, edited again\n");
    const changed = preserve();
    expect(changed.status, changed.out).toBe(0);
    expect(savedDirs()).toHaveLength(2);
    const second = path.join(saves, savedDirs()[1]);
    expect(changed.out).toContain(`CLAWBOX-LOCAL-EDITS: ${second}`);
    expect(fs.readFileSync(path.join(second, "untracked", "notes.md"), "utf-8")).toBe("my notes, edited again\n");

    // A tracked change the newest save has no patch for: a third.
    write(path.join(checkout, "src", "app.ts"), "export const v = 9;\n");
    expect(preserve().status).toBe(0);
    expect(savedDirs()).toHaveLength(3);

    // The same edits once more: named, not copied.
    const same = preserve();
    expect(same.out).toContain("already saved in");
    expect(savedDirs()).toHaveLength(3);
  });

  it("does not take a save that was cut short for one that holds the edits", () => {
    dirty();
    expect(preserve().status).toBe(0);
    const [dir] = savedDirs();
    // README.txt is the last file a save writes.
    fs.rmSync(path.join(saves, dir, "README.txt"));
    const again = preserve();
    expect(again.status, again.out).toBe(0);
    expect(again.out).not.toContain("already saved in");
    expect(savedDirs()).toHaveLength(2);
  });

  it("copies a symlink as a symlink rather than following it out of the tree", () => {
    fs.symlinkSync("/etc/hostname", path.join(checkout, "link"));
    const r = preserve();
    expect(r.status, r.out).toBe(0);
    const copy = path.join(saves, savedDirs()[0], "untracked", "link");
    expect(fs.lstatSync(copy).isSymbolicLink()).toBe(true);
    expect(fs.readlinkSync(copy)).toBe("/etc/hostname");
  });
});

d("the checkout's .git is handed over with the checkout whole, never by its name", () => {
  // The checkout is the service account's, so a recursive chown of a path
  // THROUGH it (`<checkout>/.git`) changes whatever a link at the checkout's
  // name points at. Handed over whole, the link itself is the operand, and
  // chown -R follows no link given as its operand. The recorder changes
  // nothing and logs where each recursive chown would land.
  const chownLog = () => path.join(tmp, "chown-targets");
  const landed = () => (fs.existsSync(chownLog()) ? fs.readFileSync(chownLog(), "utf-8").split("\n").filter(Boolean) : []);
  /** The checkout under a name that is a link to it: the redirected case. */
  const linkToCheckout = () => {
    const link = path.join(tmp, "clawbox-link");
    fs.symlinkSync(checkout, link);
    return link;
  };
  // Root's find reports one entry under .git the owner does not own.
  const STRAY_IN_GIT = 'find() { case "$1" in */.git) echo "$1/FETCH_HEAD"; return 0 ;; esac; command find "$@"; }';

  function runOwnerForGit(dir: string, prelude = ""): { status: number; out: string } {
    shim("id-root");
    const script = [
      "set -euo pipefail",
      recursiveChownRecorder(chownLog()),
      prelude,
      fn("use_tree_owner_for_git"),
      `use_tree_owner_for_git ${JSON.stringify(dir)}`,
      "printf 'runner=%s\\n' \"${GIT_RUNNER[*]}\"",
    ].join("\n");
    const r = spawnSync("bash", ["-c", script], { encoding: "utf-8", env: env() });
    return { status: r.status ?? -1, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
  }

  // The two cases below need a checkout owned by someone other than root:
  // under uid 0 the fixture is root's, and the function keeps root's git.
  it.skipIf(process.getuid?.() === 0)("use_tree_owner_for_git changes no owner when nothing under .git is someone else's", () => {
    const r = runOwnerForGit(checkout);
    expect(r.status, r.out).toBe(0);
    expect(landed()).toEqual([]);
    // git still runs as the account that owns the checkout.
    expect(r.out).toContain(`runner=runuser -u ${os.userInfo().username} -- env GIT_TERMINAL_PROMPT=0`);
  });

  it("use_tree_owner_for_git never changes anything behind a link at the checkout's name", () => {
    const r = runOwnerForGit(linkToCheckout());
    expect(r.status, r.out).toBe(0);
    expect(landed().filter((t) => t.startsWith(`${checkout}/`))).toEqual([]);
    expect(landed()).toEqual([]);
  });

  it.skipIf(process.getuid?.() === 0)("use_tree_owner_for_git hands a stray under .git back with the checkout itself as the operand", () => {
    const r = runOwnerForGit(checkout, STRAY_IN_GIT);
    expect(r.status, r.out).toBe(0);
    expect(landed()).toEqual([checkout]);

    fs.writeFileSync(chownLog(), "");
    const link = linkToCheckout();
    const viaLink = runOwnerForGit(link, STRAY_IN_GIT);
    expect(viaLink.status, viaLink.out).toBe(0);
    // The link is changed itself; nothing below its target is named.
    expect(landed()).toEqual([link]);
  });

  it.skipIf(process.getuid?.() === 0)("use_tree_owner_for_git still runs git as the owner when the hand-over's chown fails, under errexit", () => {
    // Best-effort: git says what it could not open, and the caller goes on.
    const r = runOwnerForGit(checkout, `${STRAY_IN_GIT}\nchown() { echo "chown refused: $*"; return 1; }`);
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain(`chown refused: -R `);
    expect(r.out).toContain(`runner=runuser -u ${os.userInfo().username} -- env GIT_TERMINAL_PROMPT=0`);
  });

  function runFixGitPerms(projectDir: string): { status: number; out: string; sequence: string[] } {
    const aux = path.join(tmp, "aux");
    fs.mkdirSync(aux, { recursive: true });
    const account = accountOnlyHome(checkout, aux, { lock: false });
    const script = [
      "set -euo pipefail",
      `PROJECT_DIR=${JSON.stringify(projectDir)}`,
      'IFACE_ENV="$PROJECT_DIR/data/network.env"',
      // Someone other than the suite's user, so a hand-over fires.
      "CLAWBOX_USER=clawbox",
      account.shell,
      recursiveChownRecorder(chownLog()),
      shellFunctionIfPresent(INSTALL_SH, "hand_over_checkout"),
      account.recordHandOvers,
      fn("step_fix_git_perms"),
      "step_fix_git_perms",
    ].join("\n");
    const r = spawnSync("bash", ["-c", script], { encoding: "utf-8", env: env() });
    return { status: r.status ?? -1, out: `${r.stdout ?? ""}${r.stderr ?? ""}`, sequence: account.sequence() };
  }

  it("step_fix_git_perms hands the checkout back whole, through the merged hand-over, and says so as before", () => {
    const r = runFixGitPerms(checkout);
    expect(r.status, r.out).toBe(0);
    expect(r.out).toBe("  Fixed .git ownership\n");
    expect(landed()).toEqual([checkout]);
    expect(handOverOrder(r.sequence, "hand_over_checkout .git").handOver, r.sequence.join(" | ")).toBeGreaterThanOrEqual(0);
  });

  it("step_fix_git_perms changes nothing behind a link at the checkout's name", () => {
    const r = runFixGitPerms(linkToCheckout());
    expect(r.status, r.out).toBe(0);
    expect(r.out).toBe("  Fixed .git ownership\n");
    expect(landed()).toEqual([]);
  });
});

d("an update from a middleware build leaves no middleware file beside the proxy (TASK-2517)", () => {
  // Next 16 refuses a build that has both `middleware.ts` and `proxy.ts`
  // ("Both middleware file … and proxy file … are detected"), and a refused
  // build keeps the box on its old version. Step 1's sync is what takes the
  // old file away: the reset deletes it as a tracked file the target dropped,
  // an owner's edit to it is saved first, and `clean -fd` removes a stray
  // untracked copy (at the root, where Next would also look).
  function moveToProxy(): string {
    git(origin, "checkout", "-q", "beta");
    git(origin, "mv", "src/middleware.ts", "src/proxy.ts");
    write(path.join(origin, "src", "proxy.ts"), "export async function proxy() {}\n");
    git(origin, "add", "-A");
    git(origin, "commit", "-q", "-m", "middleware -> proxy");
    git(origin, "checkout", "-q", "main");
    return git(origin, "rev-parse", "beta");
  }

  beforeEach(() => {
    if (!CAN_RUN) return;
    // The box's version: the request gate is still src/middleware.ts.
    git(origin, "checkout", "-q", "beta");
    write(path.join(origin, "src", "middleware.ts"), "export async function middleware() {}\n");
    git(origin, "add", "-A");
    git(origin, "commit", "-q", "-m", "the middleware build");
    git(origin, "checkout", "-q", "main");
    git(checkout, "pull", "-q", "--ff-only");
  });

  it("removes src/middleware.ts as the target's proxy.ts arrives", () => {
    const target = moveToProxy();
    const r = runStep1();
    expect(r.status, r.out).toBe(0);
    expect(git(checkout, "rev-parse", "HEAD")).toBe(target);
    expect(fs.existsSync(path.join(checkout, "src", "middleware.ts"))).toBe(false);
    expect(fs.readFileSync(path.join(checkout, "src", "proxy.ts"), "utf-8")).toContain("export async function proxy");
  });

  it("saves an owner's edit to the old middleware, then removes it all the same", () => {
    write(path.join(checkout, "src", "middleware.ts"), "export async function middleware() { /* tuned */ }\n");
    moveToProxy();
    const r = runStep1();
    expect(r.status, r.out).toBe(0);
    expect(fs.existsSync(path.join(checkout, "src", "middleware.ts"))).toBe(false);
    const dirs = savedDirs();
    expect(dirs).toHaveLength(1);
    expect(fs.readFileSync(path.join(saves, dirs[0], "tracked.patch"), "utf-8")).toContain("tuned");
  });

  it("cleans a stray untracked middleware.ts at the project root", () => {
    write(path.join(checkout, "middleware.ts"), "export function middleware() {}\n");
    moveToProxy();
    const r = runStep1();
    expect(r.status, r.out).toBe(0);
    expect(fs.existsSync(path.join(checkout, "middleware.ts"))).toBe(false);
    expect(fs.existsSync(path.join(checkout, "src", "middleware.ts"))).toBe(false);
    expect(git(checkout, "status", "--porcelain")).toBe("");
  });
});
