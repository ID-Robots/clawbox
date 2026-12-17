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
import net from "net";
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
/** The suite's environment for the tests' own git calls, less git's repository-location variables: they mean the temp repository. */
const gitEnv = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
  for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_COMMON_DIR", "GIT_NAMESPACE", "GIT_PREFIX"]) delete env[key];
  return env;
};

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

describe("the commit-identity step", () => {
  const git = (args: string[], env: Record<string, string> = {}) => execFileSync("git", args, { cwd: dir, env: gitEnv(env), encoding: "utf8" }).trim();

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

  it("is skipped where the starting commit is unknown", async () => {
    expect(await checkCommitIdentity(dir, null)).toMatchObject({ result: "skipped" });
  });

  const other = { GIT_AUTHOR_NAME: "Grace", GIT_AUTHOR_EMAIL: "grace@example.com", GIT_COMMITTER_NAME: "Grace", GIT_COMMITTER_EMAIL: "grace@example.com" };
  /** A commit of someone else's on a base branch beside the run's, as a fetch brings it: HEAD never moves. */
  const theirs = (message: string) => {
    let parent: string;
    try {
      parent = git(["rev-parse", "--verify", "-q", "beta"]);
    } catch {
      parent = git(["rev-parse", "HEAD"]);
    }
    git(["update-ref", "refs/heads/beta", git(["commit-tree", `${parent}^{tree}`, "-p", parent, "-m", message], other)]);
  };
  const theirBase = () => {
    theirs("theirs 1");
    theirs("theirs 2");
  };

  it("counts the run's own merge and its commits, never what the merge brought in", async () => {
    const since = git(["rev-parse", "HEAD"]);
    theirBase();
    git(["commit", "-q", "--allow-empty", "-m", "mine"]);
    git(["merge", "-q", "--no-ff", "-m", "Merge beta", "beta"]);
    git(["commit", "-q", "--allow-empty", "-m", "mine after"]);
    expect(await checkCommitIdentity(dir, since)).toMatchObject({ result: "pass" });

    // The merge commit is the run's own: a wrong author on it counts, and no rebase is
    // offered — one from the start would rewrite the commits the merge brought in.
    git(["commit", "-q", "--allow-empty", "-m", "another"]);
    theirs("theirs 3");
    git(["merge", "-q", "--no-ff", "-m", "Merge beta again", "beta"], { GIT_AUTHOR_NAME: "Claude Code", GIT_AUTHOR_EMAIL: "bot@example.com" });
    const red = await checkCommitIdentity(dir, since);
    expect(red.reason).toBe("1 of the run's 5 commits are not authored as Ada <ada@example.com>");
    expect(red.output).toMatch(/^[0-9a-f]+ Claude Code <bot@example.com>$/);
    expect(red.output).not.toContain("rebase");
  });

  it("leaves out what a fast-forward or a rebase moved the run onto, and offers the rebase from there", async () => {
    const since = git(["rev-parse", "HEAD"]);
    theirBase();
    git(["merge", "-q", "--ff-only", "beta"]);
    expect(await checkCommitIdentity(dir, since)).toMatchObject({ result: "skipped", reason: "the run made no commits" });
    git(["commit", "-q", "--allow-empty", "-m", "mine"], { GIT_AUTHOR_NAME: "Claude Code", GIT_AUTHOR_EMAIL: "bot@example.com" });
    const red = await checkCommitIdentity(dir, since);
    expect(red.reason).toBe("1 of the run's 1 commits are not authored as Ada <ada@example.com>");
    expect(red.output).toContain(`git rebase ${git(["rev-parse", "beta"]).slice(0, 12)} --exec`);

    // A rebase onto their newer base: their commits are not the run's either.
    git(["reset", "-q", "--hard", since]);
    fs.writeFileSync(path.join(dir, "mine.txt"), "mine\n");
    git(["add", "mine.txt"]);
    git(["commit", "-q", "-m", "mine again"]);
    theirs("theirs 3");
    git(["rebase", "-q", "beta"]);
    expect(await checkCommitIdentity(dir, since)).toMatchObject({ result: "pass" });

    // A reset onto their newer work: theirs too.
    theirs("theirs 4");
    git(["reset", "-q", "--hard", "beta"]);
    expect(await checkCommitIdentity(dir, since)).toMatchObject({ result: "skipped", reason: "the run made no commits" });
  });

  it("still counts a commit the run made when a later fast-forward builds on it, and offers no rebase over theirs", async () => {
    const since = git(["rev-parse", "HEAD"]);
    git(["commit", "-q", "--allow-empty", "-m", "mine"], { GIT_AUTHOR_NAME: "Claude Code", GIT_AUTHOR_EMAIL: "bot@example.com" });
    theirs("theirs on mine");
    git(["merge", "-q", "--ff-only", "beta"]);
    const red = await checkCommitIdentity(dir, since);
    expect(red.result).toBe("fail");
    expect(red.reason).toBe("1 of the run's 1 commits are not authored as Ada <ada@example.com>");
    // Only the run's commit is named, and a rebase from below it would rewrite theirs on top.
    expect(red.output).toMatch(/^[0-9a-f]+ Claude Code <bot@example.com>$/);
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

describe("a failure that was there before the run", () => {
  const git = (args: string[]) => execFileSync("git", args, { cwd: dir, env: gitEnv(), encoding: "utf8" }).trim();
  const commitCheck = (script: string, message: string) => {
    fs.writeFileSync(path.join(dir, "check.sh"), script);
    git(["add", "check.sh"]);
    git(["commit", "-q", "-m", message]);
    return git(["rev-parse", "HEAD"]);
  };

  beforeEach(() => {
    git(["init", "-q"]);
    git(["config", "user.name", "Ada"]);
    git(["config", "user.email", "ada@example.com"]);
    fs.writeFileSync(path.join(dir, ".gitignore"), "node_modules/\n.clawbox/\ngen/\n");
    git(["add", ".gitignore"]);
  });

  /** An ignored file the run's tree has and a checkout does not: what an install script or an earlier build wrote. */
  const generate = () => {
    fs.mkdirSync(path.join(dir, "gen"), { recursive: true });
    fs.writeFileSync(path.join(dir, "gen", "out.txt"), "generated\n");
  };

  /** The run's step, its re-check on the starting commit, and what is left of that afterwards. */
  const runCheck = async (since: string | null, phase: FinishStepPlan["phase"] = "test") => {
    const [outcome] = await runFinishSteps(dir, [step({ id: "check", command: "sh check.sh", phase })], { sandbox: async () => passThrough(), since });
    expect(git(["worktree", "list"]).split("\n")).toHaveLength(1);
    expect(fs.readdirSync(path.join(dir, ".clawbox", "worktrees"))).toEqual([]);
    return outcome;
  };

  it("is pre-existing when the starting commit fails the same way — with the run's node_modules and ignored files laid in as the run had them", async () => {
    // Exits 3 only where the run's dependencies and generated files are: without them 9 or 8, not the same way.
    const since = commitCheck("test -f node_modules/dep/index.js || exit 9\ntest -f gen/out.txt || exit 8\necho 'broken before'; exit 3\n", "start");
    fs.mkdirSync(path.join(dir, "node_modules", "dep"), { recursive: true });
    fs.writeFileSync(path.join(dir, "node_modules", "dep", "index.js"), "module.exports = 1;\n");
    generate();
    fs.writeFileSync(path.join(dir, "mine.txt"), "the run's change\n");
    git(["add", "mine.txt"]);
    git(["commit", "-q", "-m", "mine"]);

    const outcome = await runCheck(since);
    expect(outcome).toMatchObject({ result: "preexisting", output: "broken before" });
    expect(outcome.reason).toBe(`it exited 3, the same as on the commit the run started from (${since.slice(0, 7)}): the failure was there before the run`);
  });

  it("stays the run's failure when the start would lack an input the run's step had, or it cannot be given one", async () => {
    // Fails for want of the generated file alone, with the run's exit code: given it, the start passes.
    const since = commitCheck("test -f gen/out.txt || exit 1\nexit 0\n", "start");
    commitCheck("test -f gen/out.txt || exit 1\necho regressed; exit 1\n", "the run broke it");
    generate();
    expect(await runCheck(since)).toMatchObject({ result: "fail", reason: "it exited 1" });

    // An ignored file that cannot be copied (a socket): no baseline, the failure stands.
    const same = commitCheck("exit 3\n", "fails already");
    commitCheck("echo still; exit 3\n", "still fails");
    const server = net.createServer();
    await new Promise<void>((resolve) => server.listen(path.join(dir, "gen", "app.sock"), resolve));
    try {
      expect(await runCheck(same)).toMatchObject({ result: "fail", reason: "it exited 3" });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("copies nothing through a link the start's tree holds on the way: no baseline, nothing written outside", async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "finish-steps-outside-"));
    try {
      fs.appendFileSync(path.join(dir, ".gitignore"), "a/gen/\n");
      git(["add", ".gitignore"]);
      fs.symlinkSync(outside, path.join(dir, "a"));
      git(["add", "a"]);
      const since = commitCheck("exit 3\n", "start: a is a link to a folder elsewhere");
      // The run made `a` a folder of its own, with an ignored file in it.
      git(["rm", "-q", "a"]);
      fs.mkdirSync(path.join(dir, "a", "gen"), { recursive: true });
      fs.writeFileSync(path.join(dir, "a", "keep.txt"), "tracked\n");
      fs.writeFileSync(path.join(dir, "a", "gen", "out.txt"), "generated\n");
      git(["add", "a/keep.txt"]);
      commitCheck("echo still; exit 3\n", "the run's a");
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      try {
        expect(await runCheck(since)).toMatchObject({ result: "fail", reason: "it exited 3" });
        expect(warn).toHaveBeenCalledTimes(1);
      } finally {
        warn.mockRestore();
      }
      expect(fs.readdirSync(outside)).toEqual([]);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it("gives the start an ignored input whose name begins with a space, not an unignored file of the trimmed name", async () => {
    fs.appendFileSync(path.join(dir, ".gitignore"), " generated.txt\n");
    git(["add", ".gitignore"]);
    const since = commitCheck("test -f ' generated.txt' || exit 1\nexit 0\n", "start");
    commitCheck("test -f ' generated.txt' || exit 1\necho regressed; exit 1\n", "the run broke it");
    fs.writeFileSync(path.join(dir, " generated.txt"), "ignored input\n");
    fs.writeFileSync(path.join(dir, "generated.txt"), "the run's own untracked file\n");
    expect(git(["status", "--porcelain", "--ignored"])).toContain('!! " generated.txt"');
    expect(await runCheck(since)).toMatchObject({ result: "fail", reason: "it exited 1" });
  });

  it("stays the run's failure when the starting commit passes, fails another way, or cannot be checked", async () => {
    const since = commitCheck("exit 0\n", "start");
    commitCheck("exit 3\n", "the run broke it");
    expect(await runCheck(since)).toMatchObject({ result: "fail", reason: "it exited 3" });

    const other = commitCheck("exit 1\n", "fails one way");
    commitCheck("exit 3\n", "and another");
    expect(await runCheck(other)).toMatchObject({ result: "fail", reason: "it exited 3" });

    // The run changed its dependencies: the start's tree would get them too, so it is not checked there.
    const already = commitCheck("echo broken; exit 3\n", "fails already");
    fs.writeFileSync(path.join(dir, "package.json"), "{}\n");
    git(["add", "package.json"]);
    git(["commit", "-q", "-m", "a dependency change"]);
    expect(await runCheck(already)).toMatchObject({ result: "fail", reason: "it exited 3" });

    // A start that is not a commit here, or none at all: the failure stands as before.
    expect((await runCheck("0123456789abcdef0123456789abcdef01234567")).result).toBe("fail");
    expect((await runFinishSteps(dir, [step({ id: "check", command: "sh check.sh" })], { sandbox: async () => passThrough(), since: null }))[0].result).toBe("fail");
  });

  it("is pre-existing when the step runs out of its time box on the starting commit too", async () => {
    const box = FINISH_STEP_TIMEOUT_MS as Record<FinishStepPlan["phase"], number>;
    const lint = box.lint;
    box.lint = 300;
    try {
      const since = commitCheck("sleep 5\n", "start");
      commitCheck("sleep 6\n", "mine");
      expect(await runCheck(since, "lint")).toMatchObject({ result: "preexisting" });
      // Ran out of time here, failed quickly there: not the same way.
      const quick = commitCheck("exit 1\n", "quick");
      commitCheck("sleep 5\n", "slow");
      expect(await runCheck(quick, "lint")).toMatchObject({ result: "fail" });
    } finally {
      box.lint = lint;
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
