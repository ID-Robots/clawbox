/**
 * Finish steps, the side-effecting half (src/lib/coding-finish-steps-run.ts):
 * the steps run in order in a sandbox, a tool the box does not have is a
 * skipped step and never a failure, the commit-identity check, and the
 * per-project store beside the project's other settings.
 *
 * The sandbox is a stand-in that runs the command directly (`env`), the way
 * coding-team-suite's tests substitute it: what is under test is what the box
 * makes of each outcome, not setpriv.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { saveEnv } from "@/tests/helpers/env";

// Real git and real commands under a loaded CI runner: both ceilings, like every test that starts a process.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const config = vi.hoisted(() => new Map<string, unknown>());
vi.mock("@/lib/config-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/config-store")>()),
  get: vi.fn(async (key: string) => config.get(key)),
  set: vi.fn(async (key: string, value: unknown) => { config.set(key, JSON.parse(JSON.stringify(value))); }),
}));

import type { DeliverableSandbox } from "@/lib/coding-deliverable-check";
import type { FinishStepPlan } from "@/lib/coding-finish-steps";
import {
  checkCommitIdentity,
  deleteProjectFinishSteps,
  namesAnyFile,
  FINISH_STEP_TIMEOUT_MS,
  FINISH_STEPS_CONFIG_KEY,
  projectFinishStepsPlan,
  readFinishStepsSwitch,
  readProjectFinishSteps,
  readStepOutcome,
  runFinishSteps,
  setFinishStepsSwitch,
  setProjectFinishSteps,
} from "@/lib/coding-finish-steps-run";

let dir: string;
let home: string;
let restore: () => void;

beforeEach(() => {
  config.clear();
  // A home of its own, and no identity from the shell the suite runs in: the
  // identity under test is the one these tests write.
  restore = saveEnv("HOME", "GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL");
  for (const key of ["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL"]) delete process.env[key];
  home = fs.mkdtempSync(path.join(os.tmpdir(), "finish-steps-home-"));
  process.env.HOME = home;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "finish-steps-run-"));
});

afterEach(() => {
  restore();
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(home, { recursive: true, force: true });
});

/** Runs the command as-is, with the test's PATH: a stand-in for the capability drop. */
const passThrough = (): DeliverableSandbox => ({ bin: "/usr/bin/env", args: [], env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: os.tmpdir() } });

const step = (o: Partial<FinishStepPlan> & Pick<FinishStepPlan, "id" | "command">): FinishStepPlan => ({
  name: o.id, phase: "test", source: "detected", tool: null, enabled: true, detectedCommand: null, ...o,
});

describe("running the steps", () => {
  it("runs every step in order — after a failure too — and reads pass, fail and a missing tool", async () => {
    const seen: string[] = [];
    const outcomes = await runFinishSteps(dir, [
      step({ id: "lint", command: "echo linted", phase: "lint" }),
      step({ id: "tests", command: "echo 'FAIL adds' >&2; exit 1" }),
      step({ id: "ruff", command: "ruff check .", tool: "definitely-not-a-tool-3447" }),
      step({ id: "shell-missing", command: "definitely-not-a-tool-3447 --check" }),
      step({ id: "build", command: "echo built", phase: "build" }),
    ], { sandbox: async () => passThrough(), since: null, onStep: (o) => seen.push(`${o.id}:${o.result}`) });

    expect(seen).toEqual(["lint:pass", "tests:fail", "ruff:skipped", "shell-missing:skipped", "build:pass"]);
    expect(outcomes[0]).toMatchObject({ result: "pass", reason: null, output: "linted" });
    expect(outcomes[1]).toMatchObject({ result: "fail", reason: "it exited 1", output: "FAIL adds" });
    // A tool the box does not have: skipped with its reason, never a failure —
    // found on the PATH before anything runs, or as the shell's own 127.
    expect(outcomes[2]).toMatchObject({ result: "skipped", reason: "definitely-not-a-tool-3447 is not installed on this box" });
    expect(outcomes[3]).toMatchObject({ result: "skipped", reason: "a tool it needs is not installed on this box" });
    expect(outcomes[4].result).toBe("pass");
  });

  it("skips a step the owner switched off, and every command when the box has no sandbox", async () => {
    const sandbox = vi.fn(async () => null);
    const outcomes = await runFinishSteps(dir, [
      step({ id: "off", command: "exit 1", enabled: false }),
      step({ id: "tests", command: "exit 1" }),
    ], { sandbox, since: null });
    expect(outcomes.map((o) => [o.result, o.reason])).toEqual([
      ["skipped", "switched off for this project"],
      ["skipped", "this box has no sandbox (setpriv) to run it in"],
    ]);
    // Asked for once, and only when a command was about to run.
    expect(sandbox).toHaveBeenCalledTimes(1);
  });

  it("reads a hung step as a failure and a missing rustup component as skipped", () => {
    const base = { id: "t", name: "Tests", command: "cargo clippy", phase: "lint" as const };
    expect(readStepOutcome(base, { code: null, output: "", timedOut: true, error: null }, 1).reason).toBe("it did not finish within 5 minutes");
    expect(readStepOutcome(base, { code: 1, output: "error: 'cargo-clippy' is not installed for the toolchain 'stable'", timedOut: false, error: null }, 1).result).toBe("skipped");
    // The same words from a command that is not cargo's are a failure, not a missing tool.
    expect(readStepOutcome({ ...base, command: "npm test" }, { code: 1, output: "error: 'cargo-clippy' is not installed for the toolchain 'stable'", timedOut: false, error: null }, 1)).toMatchObject({ result: "fail", reason: "it exited 1" });
    expect(readStepOutcome(base, { code: null, output: "", timedOut: false, error: "spawn EACCES" }, 1)).toMatchObject({ result: "skipped" });
  });

  it("skips a unittest run whose tests are written for pytest, or in which no test ran — the box lacks the tool, the run did not fail", () => {
    const py = { id: "python-unittest", name: "Tests (unittest)", command: "python3 -m unittest discover", phase: "test" as const };
    const pytestOnly = [
      "ERROR: test_calc (unittest.loader._FailedTest.test_calc)",
      "ImportError: Failed to import test module: test_calc",
      "ModuleNotFoundError: No module named 'pytest'",
      "Ran 1 test in 0.001s",
      "FAILED (errors=1)",
    ].join("\n");
    expect(readStepOutcome(py, { code: 1, output: pytestOnly, timedOut: false, error: null }, 1)).toMatchObject({ result: "skipped", reason: "the tests are written for pytest, which this box does not have" });
    expect(readStepOutcome(py, { code: 5, output: "\nRan 0 tests in 0.000s\n\nNO TESTS RAN", timedOut: false, error: null }, 1).result).toBe("skipped");
    // A real failure beside them is still a failure.
    expect(readStepOutcome(py, { code: 1, output: "FAIL: test_add (test_calc.T.test_add)\nAssertionError: 1 != 2\nRan 3 tests in 0.01s\nFAILED (failures=1)", timedOut: false, error: null }, 1).result).toBe("fail");
  });
});

describe("a step that already fails on the commit the run started from (TASK-3751)", () => {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" }, encoding: "utf8" }).trim();
  // An eslint-like lint: each *.txt holding BAD, as an absolute path and a problem line under it.
  // Its tool lives in node_modules, which is not in the repository: without it, it exits 2.
  const LINT_SH = [
    '[ -d node_modules ] || { echo "Cannot find module eslint"; exit 2; }',
    'files=$(grep -rl --include="*.txt" "${PATTERN:-BAD}" . | sort)',
    '[ -z "$files" ] && exit 0',
    'for f in $files; do echo "$PWD/${f#./}"; echo "  1:1  error  BAD is not allowed  no-bad"; done',
    "exit 1",
  ].join("\n");
  const LINT = step({ id: "node-lint", name: "Lint", command: "sh lint.sh", phase: "lint" });
  let since: string;

  beforeEach(() => {
    fs.writeFileSync(path.join(dir, "lint.sh"), LINT_SH);
    fs.writeFileSync(path.join(dir, ".gitignore"), "node_modules\n.env\n");
    fs.writeFileSync(path.join(dir, "legacy.txt"), "BAD\n");
    fs.writeFileSync(path.join(dir, "work.txt"), "fine\n");
    fs.mkdirSync(path.join(dir, "node_modules", "eslint"), { recursive: true });
    git("init", "-q");
    git("add", "-A");
    git("commit", "-q", "-m", "start");
    since = git("rev-parse", "--short", "HEAD");
  });

  const run = (plan: FinishStepPlan[], from: string | null = since) => runFinishSteps(dir, plan, { sandbox: async () => passThrough(), since: from });

  it("a lint failing there too, in none of the run's files, is skipped with that said — and the checkout is gone afterwards", async () => {
    fs.writeFileSync(path.join(dir, "work.txt"), "still fine\n");
    git("commit", "-qam", "the run's change");
    const [lint] = await run([LINT]);
    expect(lint).toMatchObject({ result: "skipped", reason: "pre-existing: also fails on the starting commit, none in the run's files" });
    expect(lint.output).toContain("legacy.txt");
    // The temporary checkout is removed, and the tools it was lent are still the project's.
    expect(git("worktree", "list", "--porcelain").split("\n").filter((l) => l.startsWith("worktree "))).toHaveLength(1);
    expect(fs.existsSync(path.join(dir, "node_modules", "eslint"))).toBe(true);
  });

  it("a lint problem in a file the run changed — committed or not — still fails exactly as before", async () => {
    fs.writeFileSync(path.join(dir, "work.txt"), "BAD\n");
    git("commit", "-qam", "the run's change");
    expect((await run([LINT]))[0]).toMatchObject({ result: "fail", reason: "it exited 1" });
    git("reset", "-q", "--hard", since);
    fs.writeFileSync(path.join(dir, "new.txt"), "BAD\n");
    expect((await run([LINT]))[0]).toMatchObject({ result: "fail", reason: "it exited 1" });
  });

  it("a failure the starting commit does not have, or has differently, is the run's", async () => {
    // A project whose lint passes where the run starts…
    git("rm", "-q", "legacy.txt");
    git("commit", "-q", "-m", "clean");
    since = git("rev-parse", "--short", "HEAD");
    // …and a run that made the lint stricter: it now fails on work.txt, which the run did not change.
    fs.writeFileSync(path.join(dir, "lint.sh"), LINT_SH.replace("${PATTERN:-BAD}", "BAD\\|fine"));
    git("commit", "-qam", "the run's change");
    expect((await run([LINT]))[0]).toMatchObject({ result: "fail", reason: "it exited 1" });
    // Tests failing there with another exit code: not the same failure.
    const tests = step({ id: "node-test", command: "[ -f lint.sh ] && grep -q fine lint.sh && exit 1; exit 3" });
    expect((await run([tests]))[0]).toMatchObject({ result: "fail", reason: "it exited 1; on the starting commit it fails differently: it exited 3" });
  });

  it("failing there with the same exit but not the same failure — another test, a tool missing there — is the run's", async () => {
    fs.writeFileSync(path.join(dir, "work.txt"), "still fine\n");
    git("commit", "-qam", "the run's change");
    // The run's change breaks a test in a file it did not touch; the starting commit fails only an older one. Both exit 1.
    const tests = step({ id: "node-test", command: "grep -q still work.txt && echo 'FAIL new behavior'; echo 'FAIL legacy case'; exit 1" });
    expect((await run([tests]))[0]).toMatchObject({ result: "fail", reason: 'it exited 1; on the starting commit it fails differently: it does not print "FAIL new behavior" there' });
    // A build there, lent no tools, exits 1 for want of them: not the failure the run's change made here.
    const build = step({ id: "node-build", phase: "build", command: "[ -d node_modules ] || { echo 'Cannot find module next'; exit 1; }; echo 'Type error: string is not assignable to number'; exit 1" });
    expect((await run([build]))[0]).toMatchObject({ result: "fail", reason: 'it exited 1; on the starting commit it fails differently: it does not print "Type error: string is not assignable to number" there' });
    // Nothing printed: nothing tells the two failures apart, so it stays the run's.
    expect((await run([step({ id: "node-test", command: "exit 1" })]))[0]).toMatchObject({ result: "fail", reason: "it exited 1; it prints nothing here to compare with the starting commit's failure" });
    // The same failure, printed with another duration, clock time and folder, is still the project's.
    const same = step({ id: "node-test", command: 'echo "$PWD/legacy.test FAIL legacy case"; echo "Duration $(date +%N)ms"; echo "Start at $(date +%T)"; exit 1' });
    expect((await run([same]))[0]).toMatchObject({ result: "skipped", reason: "pre-existing: also fails on the starting commit, none in the run's files" });
  });

  it("a step cut off by its time box here is never run on the starting commit: a time-out tells no failure apart", async () => {
    fs.writeFileSync(path.join(dir, "work.txt"), "still fine\n");
    git("commit", "-qam", "the run's change");
    const ranIn = path.join(home, "ran-in");
    const timeouts = FINISH_STEP_TIMEOUT_MS as Record<FinishStepPlan["phase"], number>;
    const testTimeout = timeouts.test;
    timeouts.test = 2_000;
    try {
      const [hung] = await run([step({ id: "node-test", command: `pwd -P >> '${ranIn}'; echo 'RUN legacy case'; sleep 5` })]);
      // Run once, in the run's folder; never in a checkout of the starting commit.
      expect(fs.readFileSync(ranIn, "utf8").trim().split("\n")).toEqual([fs.realpathSync(dir)]);
      expect(hung).toMatchObject({ result: "fail", reason: "it did not finish within 1 minute; the starting commit was not checked: a time-out does not tell whether it is the same failure" });
    } finally {
      timeouts.test = testTimeout;
    }
  });

  it("a starting commit whose folder leads out of its checkout copies nothing there and is not run", async () => {
    // The run works in pkg/, a folder; at the starting commit pkg was a link to a folder outside the repository.
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "finish-steps-outside-"));
    try {
      fs.symlinkSync(outside, path.join(dir, "pkg"));
      git("add", "pkg");
      git("commit", "-q", "-m", "pkg is a link");
      const start = git("rev-parse", "--short", "HEAD");
      git("rm", "-q", "pkg");
      fs.mkdirSync(path.join(dir, "pkg"));
      fs.writeFileSync(path.join(dir, "pkg", "a.txt"), "fine\n");
      git("add", "pkg");
      git("commit", "-q", "-m", "the run's change");
      // The folder's ignored .env, copied to a checkout of the starting commit.
      fs.writeFileSync(path.join(dir, "pkg", ".env"), "DATABASE_URL=sqlite://test\n");
      const tests = step({ id: "node-test", command: "echo 'FAIL legacy case'; exit 1" });
      const [outcome] = await runFinishSteps(path.join(dir, "pkg"), [tests], { sandbox: async () => passThrough(), since: start });
      expect(fs.readdirSync(outside)).toEqual([]);
      expect(outcome).toMatchObject({ result: "fail", reason: "it exited 1; the starting commit could not be checked: the project's folder there leads out of the checkout" });
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it("an output cut to its tail on the starting commit is too long to read whole, even once printing the run's folder for the checkout's shortens it", async () => {
    fs.writeFileSync(path.join(dir, "work.txt"), "still fine\n");
    git("commit", "-qam", "the run's change");
    // There it prints the checkout's longer folder past the kept tail, then the failure it prints here.
    const tests = step({ id: "node-test", command: `grep -q still work.txt || awk -v d="$PWD" 'BEGIN { for (i = 0; i < 40000; i++) print d }'; echo 'FAIL legacy case'; exit 1` });
    expect((await run([tests]))[0]).toMatchObject({ result: "fail", reason: "it exited 1; the starting commit was not checked: its output there is too long to read whole" });
  });

  it("tests and builds failing there too are skipped with the note; the owner's own steps and commands and an unknown start stay as they were", async () => {
    // The folder's ignored .env is copied to the starting commit's checkout: without it the tests there would exit 3.
    fs.writeFileSync(path.join(dir, ".env"), "DATABASE_URL=sqlite://test\n");
    fs.writeFileSync(path.join(dir, "work.txt"), "still fine\n");
    git("commit", "-qam", "the run's change");
    const failing = "[ -f .env ] || exit 3; echo 'FAIL legacy.test' >&2; exit 1";
    const plan = [
      step({ id: "node-test", command: failing }),
      step({ id: "node-build", command: failing, phase: "build" }),
      step({ id: "custom-smoke", command: failing, phase: "build", source: "custom" }),
      step({ id: "node-typecheck", command: failing, phase: "build", detectedCommand: "npm run typecheck" }),
    ];
    expect((await run(plan)).map((o) => [o.id, o.result, o.reason])).toEqual([
      ["node-test", "skipped", "pre-existing: also fails on the starting commit, none in the run's files"],
      ["node-build", "skipped", "pre-existing: also fails on the starting commit, none in the run's files"],
      ["custom-smoke", "fail", "it exited 1"],
      ["node-typecheck", "fail", "it exited 1"],
    ]);
    // A failure that names a file the run changed is the run's, a test's or a build's too.
    expect((await run([step({ id: "node-test", command: "echo 'FAIL work.txt' >&2; exit 1" })]))[0]).toMatchObject({ result: "fail", reason: "it exited 1" });
    // A build is lent none of the folder's tools: it could write the starting commit into them.
    const build = step({ id: "node-build", command: "[ -d node_modules ] && exit 1; exit 2", phase: "build" });
    expect((await run([build]))[0]).toMatchObject({ result: "fail", reason: "it exited 1; on the starting commit it fails differently: it exited 2" });
    // No starting commit: every step exactly as before.
    expect((await run([LINT, ...plan], null)).map((o) => [o.result, o.reason])).toEqual([
      ["fail", "it exited 1"], ["fail", "it exited 1"], ["fail", "it exited 1"], ["fail", "it exited 1"], ["fail", "it exited 1"],
    ]);
  });

  it("reads the files a step names absolute, relative, as a tail of the run's path, or inside a longer path", () => {
    const roots = ["/w/proj"];
    expect(namesAnyFile("/w/proj/src/a.ts\n  1:1  error  x", ["src/a.ts"], roots)).toBe(true);
    expect(namesAnyFile("src/a.py:3:1: F401 unused", ["src/a.py"], roots)).toBe(true);
    expect(namesAnyFile("./src/a.py:3:1: E1", ["src/a.py"], roots)).toBe(true);
    // A workspace member's lint printing from the repository's root, a package's from its own.
    expect(namesAnyFile("  --> crates/foo/src/lib.rs:3:5", ["src/lib.rs"], roots)).toBe(true);
    expect(namesAnyFile("src/a.ts(3,5): error TS2322", ["apps/web/src/a.ts"], roots)).toBe(true);
    // A changed submodule, and a name with a space.
    expect(namesAnyFile("libs/sub/src/a.ts:1:1 bad", ["libs/sub"], roots)).toBe(true);
    expect(namesAnyFile("'my file.js' 1:1 error", ["my file.js"], roots)).toBe(true);
    // Another file of the same name elsewhere is not the run's.
    expect(namesAnyFile("/w/proj/packages/x/index.ts\n  1:1  error  x", ["src/index.ts"], roots)).toBe(false);
    expect(namesAnyFile("legacy.py:1:1: F401", ["src/a.py"], roots)).toBe(false);
  });
});

describe("the commit-identity step", () => {
  const git = (args: string[], env: Record<string, string> = {}) => execFileSync("git", args, { cwd: dir, env: { ...process.env, ...env }, encoding: "utf8" }).trim();

  beforeEach(() => {
    git(["init", "-q"]);
    git(["config", "user.name", "Ada"]);
    git(["config", "user.email", "ada@example.com"]);
    git(["commit", "-q", "--allow-empty", "-m", "start"]);
  });

  it("passes when every commit since the run started carries the identity, and names the ones that do not", async () => {
    const since = git(["rev-parse", "HEAD"]);
    expect(await checkCommitIdentity(dir, since)).toMatchObject({ result: "skipped", reason: "the run made no commits" });
    git(["commit", "-q", "--allow-empty", "-m", "mine"]);
    expect(await checkCommitIdentity(dir, since)).toMatchObject({ result: "pass" });
    git(["commit", "-q", "--allow-empty", "-m", "theirs"], { GIT_AUTHOR_NAME: "Claude Code", GIT_AUTHOR_EMAIL: "bot@example.com" });
    const red = await checkCommitIdentity(dir, since);
    expect(red.result).toBe("fail");
    expect(red.reason).toBe("1 of the run's 2 commits are not authored as Ada <ada@example.com>");
    expect(red.output).toContain("Claude Code <bot@example.com>");
    expect(red.output).toContain("--reset-author");
  });

  it("judges only the run's own commits: another author's, made before the run started, is not the run's (TASK-3751)", async () => {
    const since = git(["rev-parse", "HEAD"]);
    // A pull request's branch, committed by someone else before the run started…
    const old = { GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z" };
    const other = { GIT_AUTHOR_NAME: "Other Author", GIT_AUTHOR_EMAIL: "other@example.com", GIT_COMMITTER_NAME: "Other Author", GIT_COMMITTER_EMAIL: "other@example.com", ...old };
    git(["checkout", "-q", "-b", "their-pr"]);
    git(["commit", "-q", "--allow-empty", "-m", "theirs"], other);
    git(["checkout", "-q", "-"]);
    // …which the run fast-forwards to, then commits on as the box.
    const startedAt = Date.now();
    git(["merge", "-q", "--ff-only", "their-pr"]);
    git(["commit", "-q", "--allow-empty", "-m", "mine"]);
    expect(await checkCommitIdentity(dir, since, startedAt)).toMatchObject({ result: "pass" });
    // Without the run's start every commit since counts, as before.
    expect((await checkCommitIdentity(dir, since)).reason).toBe("1 of the run's 2 commits are not authored as Ada <ada@example.com>");
    // A wrong-author commit the run made itself still fails.
    git(["commit", "-q", "--allow-empty", "-m", "mine, wrong"], { GIT_AUTHOR_NAME: "Claude Code", GIT_AUTHOR_EMAIL: "bot@example.com" });
    const red = await checkCommitIdentity(dir, since, startedAt);
    expect(red).toMatchObject({ result: "fail", reason: "1 of the run's 2 commits are not authored as Ada <ada@example.com>" });
    expect(red.output).toContain("Claude Code <bot@example.com>");
    expect(red.output).not.toContain("Other Author");
    expect(red.output).toContain("the 1 commit from before the run started is not the run's");
    // Only commits from before the run: it made none of its own.
    git(["reset", "-q", "--hard", "their-pr"]);
    expect(await checkCommitIdentity(dir, since, startedAt)).toMatchObject({ result: "skipped", reason: "the run made no commits" });
    // Rebased or cherry-picked by the run, their commit gets a new committer's time but keeps its author's: still not the run's.
    git(["reset", "-q", "--hard", since]);
    git(["cherry-pick", "--allow-empty", "--keep-redundant-commits", "their-pr"]);
    const [author, authoredAt, committedAt] = git(["log", "-1", "--format=%an%x09%at%x09%ct"]).split("\t");
    expect([author, authoredAt]).toEqual(["Other Author", "1767225600"]);
    expect(Number(committedAt) * 1000).toBeGreaterThanOrEqual(startedAt - 60_000);
    git(["commit", "-q", "--allow-empty", "-m", "mine"]);
    expect(await checkCommitIdentity(dir, since, startedAt)).toMatchObject({ result: "pass" });
  });

  it("is skipped where the starting commit is unknown", async () => {
    expect(await checkCommitIdentity(dir, null)).toMatchObject({ result: "skipped" });
  });

  it("is in the plan only where an identity is set", async () => {
    expect((await projectFinishStepsPlan(dir, "site")).map((s) => s.id)).toEqual(["git-identity"]);
    const bare = fs.mkdtempSync(path.join(os.tmpdir(), "finish-steps-bare-"));
    try {
      // No repository, no owner setting: the box's placeholder is no identity to hold anyone to.
      expect(await projectFinishStepsPlan(bare, "site")).toEqual([]);
    } finally {
      fs.rmSync(bare, { recursive: true, force: true });
    }
  });
});

describe("the store", () => {
  it("keeps the owner's switch on unless it is switched off", async () => {
    expect(await readFinishStepsSwitch()).toBe(true);
    await setFinishStepsSwitch(false);
    expect(config.get(FINISH_STEPS_CONFIG_KEY)).toBe(false);
    expect(await readFinishStepsSwitch()).toBe(false);
    await expect(setFinishStepsSwitch("off")).rejects.toThrow(/true or false/);
  });

  it("keeps only what the owner changed, per project, and drops a project put back as it was", async () => {
    await setProjectFinishSteps("site", { steps: { "node-build": { off: true } }, custom: [{ name: "Smoke", command: "./smoke.sh" }] });
    await setProjectFinishSteps("blog", { steps: { "node-test": { command: "npm run test:ci" } } });
    expect(await readProjectFinishSteps("site")).toEqual({ steps: { "node-build": { off: true } }, custom: [{ id: "custom-smoke", name: "Smoke", command: "./smoke.sh" }] });
    expect(await readProjectFinishSteps("nobody")).toEqual({ steps: {}, custom: [] });

    await setProjectFinishSteps("blog", { steps: { "node-test": { command: null } } });
    expect(Object.keys(config.get("coding_agent_project_finish_steps") as object)).toEqual(["site"]);
    await deleteProjectFinishSteps("site");
    expect(config.get("coding_agent_project_finish_steps")).toEqual({});
  });

  it("merges the stored changes into what the folder answers to", async () => {
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ scripts: { test: "vitest run", build: "vite build" } }));
    await setProjectFinishSteps("site", { steps: { "node-build": { off: true }, "node-test": { command: "npm run test:ci" } } });
    const plan = await projectFinishStepsPlan(dir, "site");
    expect(plan.map((s) => [s.id, s.command, s.enabled])).toEqual([["node-test", "npm run test:ci", true], ["node-build", "npm run build", false]]);
  });
});
