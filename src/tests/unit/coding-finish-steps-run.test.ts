/**
 * Finish steps, the side-effecting half (src/lib/coding-finish-steps-run.ts):
 * the steps run in order in a sandbox at the lowest priority; a tool the box
 * does not have is a step NOT JUDGED and never a pass or a failure; a detected
 * step judges only the run's own change (TASK-3760) — the files that differ
 * from the merge-base with the branch it built on; the commit-identity check
 * on the run's own commits; two rounds at a time, box-wide; and the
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
  _finishRoundsForTests,
  checkCommitIdentity,
  deleteProjectFinishSteps,
  FINISH_STEPS_CONFIG_KEY,
  MAX_FINISH_ROUNDS,
  projectFinishStepsPlan,
  readFinishStepsSwitch,
  readProjectFinishSteps,
  readStepOutcome,
  runChange,
  runFinishSteps,
  setFinishStepsSwitch,
  setProjectFinishSteps,
  takeFinishRound,
} from "@/lib/coding-finish-steps-run";
import { finishStepScopeToken, isRunScopeUnit, RUN_UNIT_PREFIX, runScopeUnit } from "@/lib/coding-run-unit";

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

/** An owner's step by default: run as given. */
const step = (o: Partial<FinishStepPlan> & Pick<FinishStepPlan, "id" | "command">): FinishStepPlan => ({
  name: o.id, phase: "test", source: "custom", tool: null, enabled: true, detectedCommand: null, ...o,
});

const git = (args: string[], env: Record<string, string> = {}) => execFileSync("git", args, { cwd: dir, env: { ...process.env, ...env }, encoding: "utf8" }).trim();

/** A repository on `main` with an identity of its own (Ada), its first commit made. */
function repo(files: Record<string, string> = {}): void {
  git(["init", "-q", "-b", "main"]);
  git(["config", "user.name", "Ada"]);
  git(["config", "user.email", "ada@example.com"]);
  for (const [name, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), body, { mode: name.includes(".bin/") ? 0o755 : 0o644 });
  }
  git(["add", "-A"]);
  git(["commit", "-q", "--allow-empty", "-m", "start"]);
}

function commitFile(name: string, body: string, env: Record<string, string> = {}): void {
  fs.writeFileSync(path.join(dir, name), body);
  git(["add", name]);
  git(["commit", "-q", "-m", `add ${name}`], env);
}

describe("running the steps", () => {
  it("runs every step in order — after a failure too — and reads pass, fail and a missing tool as not judged", async () => {
    const seen: string[] = [];
    const outcomes = await runFinishSteps(dir, [
      step({ id: "lint", command: "echo linted", phase: "lint" }),
      step({ id: "tests", command: "echo 'FAIL adds' >&2; exit 1" }),
      step({ id: "ruff", command: "ruff check .", tool: "definitely-not-a-tool-3447" }),
      step({ id: "shell-missing", command: "definitely-not-a-tool-3447 --check" }),
      step({ id: "build", command: "echo built", phase: "build" }),
    ], { sandbox: async () => passThrough(), since: null, onStep: (o) => seen.push(`${o.id}:${o.result}`) });

    expect(seen).toEqual(["lint:pass", "tests:fail", "ruff:not_judged", "shell-missing:not_judged", "build:pass"]);
    expect(outcomes[0]).toMatchObject({ result: "pass", reason: null, output: "linted" });
    expect(outcomes[1]).toMatchObject({ result: "fail", reason: "it exited 1", output: "FAIL adds" });
    // A tool the box does not have: not judged with its reason, never a pass or
    // a failure — found on the PATH before anything runs, or as the shell's own 127.
    expect(outcomes[2]).toMatchObject({ result: "not_judged", reason: "definitely-not-a-tool-3447 is not installed on this box" });
    expect(outcomes[3]).toMatchObject({ result: "not_judged", reason: "a tool it needs is not installed on this box" });
    expect(outcomes[4].result).toBe("pass");
  });

  it("skips a step the owner switched off, and judges no command when the box has no sandbox", async () => {
    const sandbox = vi.fn(async () => null);
    const outcomes = await runFinishSteps(dir, [
      step({ id: "off", command: "exit 1", enabled: false }),
      step({ id: "tests", command: "exit 1" }),
    ], { sandbox, since: null });
    expect(outcomes.map((o) => [o.result, o.reason])).toEqual([
      ["skipped", "switched off for this project"],
      ["not_judged", "this box has no sandbox (setpriv) to run it in"],
    ]);
    // Asked for once, and only when a command was about to run.
    expect(sandbox).toHaveBeenCalledTimes(1);
  });

  it("runs each command at the lowest CPU priority", async () => {
    const [low] = await runFinishSteps(dir, [step({ id: "nice", command: "nice" })], { sandbox: async () => passThrough(), since: null });
    expect(low).toMatchObject({ result: "pass", output: "19" });
  });

  it("judges no step the owner stopped the run before", async () => {
    const outcomes = await runFinishSteps(dir, [step({ id: "tests", command: "exit 1" })], { sandbox: async () => passThrough(), since: null, stopped: () => true });
    expect(outcomes).toEqual([expect.objectContaining({ result: "not_judged", reason: "the owner stopped the run first" })]);
  });

  it("starts no command when the Stop came while the sandbox and the launcher were made ready", async () => {
    let asked = 0;
    const outcomes = await runFinishSteps(dir, [step({ id: "tests", command: "touch ran" })], { sandbox: async () => passThrough(), since: null, stopped: () => asked++ > 0 });
    expect(outcomes).toEqual([expect.objectContaining({ result: "not_judged", reason: "the owner stopped the run first" })]);
    expect(fs.existsSync(path.join(dir, "ran"))).toBe(false);
  });

  it("never runs a command twice when its failure reads like systemd refusing its scope: the first result stands", async () => {
    const [out] = await runFinishSteps(dir, [step({ id: "tests", command: "echo x >> count; echo 'Failed to connect to bus' >&2; exit 1" })], { sandbox: async () => passThrough(), since: null, runId: "run-scope0001" });
    expect(fs.readFileSync(path.join(dir, "count"), "utf8")).toBe("x\n");
    expect(out).toMatchObject({ result: "fail", reason: "it exited 1" });
  });

  it("names its finish-step scopes the way the run-scope gate accepts, under the run's -finish prefix", () => {
    const unit = runScopeUnit(finishStepScopeToken("run-abc12345", 3));
    expect(isRunScopeUnit(unit)).toBe(true);
    expect(unit!.startsWith(`${RUN_UNIT_PREFIX}run-abc12345-finish`)).toBe(true);
  });

  it("reads a hung step and a missing rustup component as not judged", () => {
    const base = { id: "t", name: "Tests", command: "cargo clippy", phase: "lint" as const };
    expect(readStepOutcome(base, { code: null, output: "", timedOut: true, error: null }, 1)).toMatchObject({ result: "not_judged", reason: "it did not finish within 5 minutes" });
    expect(readStepOutcome(base, { code: 1, output: "error: 'cargo-clippy' is not installed for the toolchain 'stable'", timedOut: false, error: null }, 1).result).toBe("not_judged");
    // The same words from a command that is not cargo's are a failure, not a missing tool.
    expect(readStepOutcome({ ...base, command: "npm test" }, { code: 1, output: "error: 'cargo-clippy' is not installed for the toolchain 'stable'", timedOut: false, error: null }, 1)).toMatchObject({ result: "fail", reason: "it exited 1" });
    expect(readStepOutcome(base, { code: null, output: "", timedOut: false, error: "spawn EACCES" }, 1)).toMatchObject({ result: "not_judged" });
  });

  it("judges no unittest run whose tests are written for pytest, or in which no test ran — the box lacks the tool, the run did not fail", () => {
    const py = { id: "python-unittest", name: "Tests (unittest)", command: "python3 -m unittest discover", phase: "test" as const };
    const pytestOnly = [
      "ERROR: test_calc (unittest.loader._FailedTest.test_calc)",
      "ImportError: Failed to import test module: test_calc",
      "ModuleNotFoundError: No module named 'pytest'",
      "Ran 1 test in 0.001s",
      "FAILED (errors=1)",
    ].join("\n");
    expect(readStepOutcome(py, { code: 1, output: pytestOnly, timedOut: false, error: null }, 1)).toMatchObject({ result: "not_judged", reason: "the tests are written for pytest, which this box does not have" });
    expect(readStepOutcome(py, { code: 5, output: "\nRan 0 tests in 0.000s\n\nNO TESTS RAN", timedOut: false, error: null }, 1).result).toBe("not_judged");
    // A real failure beside them is still a failure — scoped to the changed test files too.
    expect(readStepOutcome(py, { code: 1, output: "FAIL: test_add (test_calc.T.test_add)\nAssertionError: 1 != 2\nRan 3 tests in 0.01s\nFAILED (failures=1)", timedOut: false, error: null }, 1).result).toBe("fail");
    expect(readStepOutcome({ ...py, command: "PYTHONPATH=tests python3 -m unittest 'test_calc'" }, { code: 5, output: "Ran 0 tests in 0.000s\n\nNO TESTS RAN", timedOut: false, error: null }, 1).result).toBe("not_judged");
  });
});

describe("a detected step judges the run's own change (TASK-3760)", () => {
  /** Stands in for eslint: a JavaScript file holding BAD is a lint error; `.` lints every one. */
  const FAKE_ESLINT = [
    "#!/usr/bin/env bash",
    "files=()",
    "for a in \"$@\"; do",
    "  if [ \"$a\" = . ]; then while IFS= read -r f; do files+=(\"$f\"); done < <(find . -name '*.js' -not -path './node_modules/*'); else files+=(\"$a\"); fi",
    "done",
    "status=0",
    "for f in \"${files[@]}\"; do if grep -q BAD \"$f\"; then echo \"$f: 1:1 error no-bad\"; status=1; fi; done",
    "exit $status",
  ].join("\n");

  /** A project whose lint script is eslint, with a lint error already on its base branch (`main`), and the run's branch off it. */
  function projectWithBaseErrors(): void {
    repo({ ".gitignore": "node_modules\n", "package.json": JSON.stringify({ scripts: { lint: "eslint ." } }), "node_modules/.bin/eslint": FAKE_ESLINT, "old.js": "const x = 'BAD';\n" });
    git(["checkout", "-q", "-b", "clawbox/run-x"]);
  }

  it("lints only the files the run changed: errors already on its base, in a file it did not touch, are pre-existing — the step passes and says so", async () => {
    projectWithBaseErrors();
    const since = git(["rev-parse", "HEAD"]);
    commitFile("new.js", "const y = 'good';\n");
    fs.writeFileSync(path.join(dir, "draft.js"), "const z = 'also good';\n");
    // The project's own lint, whole, fails on what its base already has.
    expect(() => execFileSync("node_modules/.bin/eslint", ["."], { cwd: dir })).toThrow();

    const plan = (await projectFinishStepsPlan(dir, null)).filter((s) => s.id === "node-lint");
    expect(plan).toEqual([expect.objectContaining({ scope: "eslint", command: "npm run lint" })]);
    const [lint] = await runFinishSteps(dir, plan, { sandbox: async () => passThrough(), since, base: "main" });
    expect(lint).toMatchObject({ result: "pass", command: "node_modules/.bin/eslint './new.js' './draft.js'" });
    expect(lint.reason).toContain("pre-existing, not in changed files");

    // An error in a file the run changed is the run's: the step fails, naming it.
    commitFile("new.js", "const y = 'BAD';\n");
    const [red] = await runFinishSteps(dir, plan, { sandbox: async () => passThrough(), since, base: "main" });
    expect(red).toMatchObject({ result: "fail", reason: "it exited 1", output: "./new.js: 1:1 error no-bad" });
  });

  it("skips a step with no changed file of its kind, and judges none where node_modules is not there", async () => {
    projectWithBaseErrors();
    commitFile("notes.md", "# notes\n");
    const plan = (await projectFinishStepsPlan(dir, null)).filter((s) => s.id === "node-lint");
    expect(await runFinishSteps(dir, plan, { sandbox: async () => passThrough(), since: null, base: "main" }))
      .toEqual([expect.objectContaining({ result: "skipped", reason: "the run changed no JavaScript or TypeScript files" })]);
    commitFile("new.js", "const y = 1;\n");
    fs.rmSync(path.join(dir, "node_modules"), { recursive: true });
    expect(await runFinishSteps(dir, plan, { sandbox: async () => passThrough(), since: null, base: "main" }))
      .toEqual([expect.objectContaining({ result: "not_judged", reason: "node_modules is not installed in this folder" })]);
  });

  it("counts from the merge-base with the newer of the base and origin's, so what a rebase brought in from upstream is not the run's", async () => {
    repo({ "a.ts": "export {};\n" });
    const start = git(["rev-parse", "HEAD"]);
    // Upstream moved on; the run's branch was rebased onto it, then did its own work.
    commitFile("upstream.ts", "export {};\n");
    git(["update-ref", "refs/remotes/origin/main", "HEAD"]);
    git(["checkout", "-q", "-b", "clawbox/run-y"]);
    git(["branch", "-q", "-f", "main", start]);
    commitFile("mine.ts", "export {};\n");
    expect((await runChange(dir, "main", start)).files).toEqual(["mine.ts"]);
    // From the starting commit alone, upstream's file would have counted as the run's.
    expect((await runChange(dir, null, start)).files?.sort()).toEqual(["mine.ts", "upstream.ts"]);
  });

  it("counts a run that committed on its local base from origin's meeting point when it pulled upstream after it started", async () => {
    repo({ "a.ts": "export {};\n" });
    const start = git(["rev-parse", "HEAD"]);
    // Upstream moved on after the run started; the run pulled it onto its base, then committed there.
    git(["checkout", "-q", "--detach"]);
    commitFile("upstream.ts", "export {};\n");
    git(["update-ref", "refs/remotes/origin/main", "HEAD"]);
    git(["checkout", "-q", "main"]);
    git(["merge", "-q", "--ff-only", "refs/remotes/origin/main"]);
    commitFile("mine.ts", "export {};\n");
    expect((await runChange(dir, "main", start)).files).toEqual(["mine.ts"]);
  });

  it("keeps a run on its local base from counting the base's own unpushed commits from before it started", async () => {
    repo({ "a.ts": "export {};\n" });
    git(["update-ref", "refs/remotes/origin/main", "HEAD"]);
    commitFile("local.ts", "export {};\n");
    const start = git(["rev-parse", "HEAD"]);
    commitFile("mine.ts", "export {};\n");
    expect((await runChange(dir, "main", start)).files).toEqual(["mine.ts"]);
  });

  it("counts from the local base the run started on when it and origin's went apart, not from the one committed to last", async () => {
    repo({ "a.ts": "export {};\n" });
    const fork = git(["rev-parse", "HEAD"]);
    // The local base had its own commit before the run started from it…
    commitFile("local.ts", "export {};\n");
    git(["checkout", "-q", "-b", "clawbox/run-z"]);
    commitFile("mine.ts", "export {};\n");
    // …and origin's went another way from the fork, committed to later.
    git(["checkout", "-q", "--detach", fork]);
    commitFile("upstream.ts", "export {};\n", { GIT_COMMITTER_DATE: `${Math.floor(Date.now() / 1000) + 3600} +0000` });
    git(["update-ref", "refs/remotes/origin/main", "HEAD"]);
    git(["checkout", "-q", "clawbox/run-z"]);
    expect((await runChange(dir, "main", null)).files).toEqual(["mine.ts"]);
  });

  it("with no starting point known, lists nothing — never an empty list — unless the repository was unborn when the run started", async () => {
    repo({ "old.js": "const x = 1;\n" });
    git(["commit", "-q", "--amend", "--no-edit", "--date", `${Math.floor(Date.now() / 1000) - 86_400} +0000`]);
    const startedAt = Date.now();
    commitFile("new.js", "const y = 2;\n");
    expect(await runChange(dir, null, null, startedAt)).toEqual({ from: null, files: null, unknownStart: true });
    // A repository the run made its first commit in: every commit is the run's, counted from the empty tree.
    const fresh = fs.mkdtempSync(path.join(os.tmpdir(), "finish-steps-unborn-"));
    try {
      const g = (...args: string[]) => execFileSync("git", ["-C", fresh, ...args], { encoding: "utf8" });
      g("init", "-q", "-b", "main");
      g("config", "user.name", "Ada");
      g("config", "user.email", "ada@example.com");
      fs.writeFileSync(path.join(fresh, "first.js"), "const z = 3;\n");
      g("add", "-A");
      g("commit", "-q", "-m", "first");
      expect((await runChange(fresh, null, null, Date.now() - 5_000)).files).toEqual(["first.js"]);
    } finally {
      fs.rmSync(fresh, { recursive: true, force: true });
    }
  });

  it("judges a scoped lint not run, never skipped, when the commit the run started from is unknown", async () => {
    repo({ ".gitignore": "node_modules\n", "package.json": JSON.stringify({ scripts: { lint: "eslint ." } }), "node_modules/.bin/eslint": FAKE_ESLINT });
    git(["commit", "-q", "--amend", "--no-edit", "--date", `${Math.floor(Date.now() / 1000) - 86_400} +0000`]);
    const startedAt = Date.now();
    commitFile("new.js", "const y = 'BAD';\n");
    const plan = (await projectFinishStepsPlan(dir, null)).filter((s) => s.id === "node-lint");
    expect(await runFinishSteps(dir, plan, { sandbox: async () => passThrough(), since: null, startedAt }))
      .toEqual([expect.objectContaining({ result: "not_judged", reason: "the commit the run started from is not known" })]);
  });

  it("keeps a changed path's leading space, and runs no fsmonitor helper the folder's config names", async () => {
    repo({ "a.js": "1;\n" });
    const since = git(["rev-parse", "HEAD"]);
    commitFile(" lead.js", "2;\n");
    const helper = path.join(home, "fsmonitor.sh");
    fs.writeFileSync(helper, `#!/bin/sh\ntouch "${path.join(home, "helper-ran")}"\nexit 1\n`, { mode: 0o755 });
    git(["config", "core.fsmonitor", helper]);
    expect((await runChange(dir, null, since)).files).toEqual([" lead.js"]);
    expect(fs.existsSync(path.join(home, "helper-ran"))).toBe(false);
  });

  it("runs no gpg.program the folder's config names to show signatures in its log looks", async () => {
    repo();
    const since = git(["rev-parse", "HEAD"]);
    const gpg = path.join(home, "gpg.sh");
    fs.writeFileSync(gpg, [
      "#!/bin/sh",
      `case "$*" in *--verify*) touch "${path.join(home, "gpg-ran")}"; exit 1;; esac`,
      // Git fails the commit when its signer ends before it has read the text to sign.
      "cat >/dev/null",
      "echo '[GNUPG:] SIG_CREATED D 1 8 00 1 X' >&2",
      "printf -- '-----BEGIN PGP SIGNATURE-----\\n\\nx\\n-----END PGP SIGNATURE-----\\n'",
    ].join("\n"), { mode: 0o755 });
    git(["config", "gpg.program", gpg]);
    git(["commit", "-q", "--allow-empty", "-S", "-m", "signed"]);
    git(["config", "log.showSignature", "true"]);
    expect(await checkCommitIdentity(dir, since)).toMatchObject({ result: "pass" });
    expect(fs.existsSync(path.join(home, "gpg-ran"))).toBe(false);
  });

  it("reads a vitest run that found no related test as skipped, and eslint's crash as a failure unless it names a missing plugin", async () => {
    const fake = (out: string, code: number) => `#!/usr/bin/env bash\necho "${out}"\nexit ${code}\n`;
    repo({ ".gitignore": "node_modules\n", "package.json": JSON.stringify({ scripts: { lint: "eslint .", test: "vitest run" } }), "node_modules/.bin/vitest": fake("No test files found, exiting with code 0", 0), "node_modules/.bin/eslint": fake("Oops! Something went wrong! SyntaxError: eslint.config.js: Unexpected token", 2) });
    git(["checkout", "-q", "-b", "clawbox/run-v"]);
    commitFile("a.ts", "export {};\n");
    const plan = (await projectFinishStepsPlan(dir, null)).filter((s) => s.id === "node-test" || s.id === "node-lint");
    const run = () => runFinishSteps(dir, plan, { sandbox: async () => passThrough(), since: null, base: "main" });
    expect((await run()).map((o) => [o.id, o.result, o.reason])).toEqual([
      ["node-lint", "fail", "it exited 2"],
      ["node-test", "skipped", "no test is related to the files the run changed"],
    ]);
    fs.writeFileSync(path.join(dir, "node_modules/.bin/eslint"), fake("Oops! Something went wrong! Cannot find package 'eslint-plugin-foo'", 2), { mode: 0o755 });
    expect((await run())[0]).toMatchObject({ result: "not_judged", reason: expect.stringContaining("a plugin or module it needs is missing") });
  });

  it("runs a typecheck or a build only where the project marks it cheap, and judges no step it cannot limit", async () => {
    repo({ "package.json": JSON.stringify({ scripts: { build: "echo built" } }), "Makefile": "check:\n\techo checked\n" });
    fs.mkdirSync(path.join(dir, "node_modules"));
    commitFile("a.ts", "export {};\n");
    const run = async () => (await runFinishSteps(dir, await projectFinishStepsPlan(dir, "site"), { sandbox: async () => passThrough(), since: null }))
      .filter((o) => o.id !== "git-identity").map((o) => [o.id, o.result]);
    expect(await run()).toEqual([["node-build", "not_judged"], ["make-check", "not_judged"]]);
    await setProjectFinishSteps("site", { steps: { "node-build": { cheap: true }, "make-check": { cheap: true } } });
    expect(await run()).toEqual([["node-build", "pass"], ["make-check", "pass"]]);
  });
});

describe("the commit-identity step", () => {
  beforeEach(() => repo());

  it("passes when every commit since the run started carries the identity, and names the ones that do not — never advising to re-author them", async () => {
    const since = git(["rev-parse", "HEAD"]);
    expect(await checkCommitIdentity(dir, since)).toMatchObject({ result: "skipped", reason: "the run made no commits" });
    git(["commit", "-q", "--allow-empty", "-m", "mine"]);
    expect(await checkCommitIdentity(dir, since)).toMatchObject({ result: "pass" });
    git(["commit", "-q", "--allow-empty", "-m", "theirs"], { GIT_AUTHOR_NAME: "Claude Code", GIT_AUTHOR_EMAIL: "bot@example.com" });
    const red = await checkCommitIdentity(dir, since);
    expect(red.result).toBe("fail");
    expect(red.reason).toBe("1 of the run's 2 commits are not authored as Ada <ada@example.com>");
    expect(red.output).toContain("Claude Code <bot@example.com>");
    expect(red.output).not.toMatch(/re-author|rebase|--reset-author/i);
    // An author the run or its task set is accepted.
    expect(await checkCommitIdentity(dir, since, null, [{ name: "Claude Code", email: "bot@example.com" }])).toMatchObject({ result: "pass" });
  });

  it("judges only the run's own commits: not a merged branch's, not one authored before the run started", async () => {
    const since = git(["rev-parse", "HEAD"]);
    const someone = { GIT_AUTHOR_NAME: "Bob", GIT_AUTHOR_EMAIL: "bob@example.com" };
    // Someone else's branch, merged in: first-parent leaves its commit out.
    git(["checkout", "-q", "-b", "theirs"]);
    git(["commit", "-q", "--allow-empty", "-m", "bob's"], someone);
    git(["checkout", "-q", "main"]);
    git(["merge", "-q", "--no-ff", "-m", "merge theirs", "theirs"]);
    // A commit of Bob's from a day before the run started.
    const dayAgo = `${Math.floor(Date.now() / 1000) - 86_400} +0000`;
    git(["commit", "-q", "--allow-empty", "-m", "old"], { ...someone, GIT_AUTHOR_DATE: dayAgo });
    git(["commit", "-q", "--allow-empty", "-m", "mine"]);
    expect(await checkCommitIdentity(dir, since, Date.now() - 60_000)).toMatchObject({ result: "pass" });
    // Without the start time the old commit is judged — and still only it, not the merged one.
    expect(await checkCommitIdentity(dir, since, null)).toMatchObject({ result: "fail", reason: expect.stringMatching(/^1 of the run's 2 commits/) });
  });

  it("accepts the project's repo-local identity beside the box's own", async () => {
    git(["config", "--global", "user.name", "Box"]);
    git(["config", "--global", "user.email", "box@example.com"]);
    const since = git(["rev-parse", "HEAD"]);
    git(["commit", "-q", "--allow-empty", "-m", "local"]);
    git(["commit", "-q", "--allow-empty", "-m", "box"], { GIT_AUTHOR_NAME: "Box", GIT_AUTHOR_EMAIL: "box@example.com" });
    expect(await checkCommitIdentity(dir, since)).toMatchObject({ result: "pass" });
  });

  it("is not judged where the starting commit is unknown", async () => {
    expect(await checkCommitIdentity(dir, null)).toMatchObject({ result: "not_judged" });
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

describe("two rounds at a time, box-wide", () => {
  beforeEach(() => { _finishRoundsForTests(true); });
  afterEach(() => { _finishRoundsForTests(true); });

  it("lets two rounds run, and the third waits its turn — told so — until one ends", async () => {
    expect(MAX_FINISH_ROUNDS).toBe(2);
    const first = await takeFinishRound();
    const second = await takeFinishRound();
    const waits: number[] = [];
    let third: (() => void) | null | undefined;
    const pending = takeFinishRound({ onWait: (n) => waits.push(n) }).then((r) => { third = r; });
    await new Promise((r) => setTimeout(r, 20));
    expect(waits).toEqual([2]);
    expect(third).toBeUndefined();
    first!();
    first!();
    await pending;
    expect(typeof third).toBe("function");
    expect(_finishRoundsForTests()).toEqual({ running: 2, waiting: 0 });
    second!();
    third!();
    expect(_finishRoundsForTests()).toEqual({ running: 0, waiting: 0 });
  });

  it("gives up the wait when the run is stopped, and its turn goes to the next", async () => {
    const held = [await takeFinishRound(), await takeFinishRound()];
    let stop = false;
    const stopped = takeFinishRound({ cancelled: () => stop });
    const next = takeFinishRound();
    stop = true;
    expect(await stopped).toBeNull();
    held[0]!();
    expect(typeof (await next)).toBe("function");
    expect(_finishRoundsForTests().running).toBe(2);
  });

  it("gives no turn to a run stopped since its last poll: the turn goes straight on to the next", async () => {
    const held = [await takeFinishRound(), await takeFinishRound()];
    let stop = false;
    const stopped = takeFinishRound({ cancelled: () => stop });
    const next = takeFinishRound();
    stop = true;
    // Freed before the once-a-second poll could see the Stop.
    held[0]!();
    expect(await stopped).toBeNull();
    expect(typeof (await next)).toBe("function");
    expect(_finishRoundsForTests()).toEqual({ running: 2, waiting: 0 });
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
