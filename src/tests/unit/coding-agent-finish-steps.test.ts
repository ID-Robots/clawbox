/**
 * Finish steps as the runner drives them, against a fake harness: once a
 * single run's agent says it is done, the box runs the project's steps; a
 * failing one goes back to the SAME record and session once; a second failure
 * settles the run as needing the owner; nothing detected — or the owner's
 * switch off — leaves the run exactly as it always settled.
 *
 * The harness is a bash script standing in for `claude-ds`, the pattern
 * `coding-agent-durable-completion.test.ts` uses. The steps are a project's
 * custom step (the plan is the one thing substituted); running them, the
 * sandbox, the hand-back and the notice are the real runner's.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { saveEnv } from "@/tests/helpers/env";
import type { FinishStepPlan } from "@/lib/coding-finish-steps";

vi.setConfig({ testTimeout: 40_000, hookTimeout: 40_000 });

const announceCodingAgent = vi.hoisted(() => vi.fn(async (run: { status: string }) => { void run; }));
vi.mock("@/lib/coding-agent-notify", () => ({ announceCodingAgent }));
vi.mock("@/lib/mem-available", () => ({ memAvailableMb: vi.fn(async () => 8000) }));
vi.mock("@/lib/project-icon", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/project-icon")>()),
  ensureProjectIcon: vi.fn(async () => ({ icon: "skipped", favicon: false })),
}));
const newestCommitSince = vi.hoisted(() => vi.fn<() => Promise<string | null>>(async () => null));
vi.mock("@/lib/coding-git", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/coding-git")>()),
  commitRunWork: vi.fn(async () => ({ committed: false, reason: "no_changes" })),
  newestCommitSince,
}));
// The hand-back's spawn made to fail, once: the next spawn's notes block throws.
const spawnFault = vi.hoisted(() => ({ once: false }));
vi.mock("@/lib/coding-run-notes", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/coding-run-notes")>();
  return {
    ...actual,
    runNotesBlock: (...args: Parameters<typeof actual.runNotesBlock>) => {
      if (spawnFault.once) {
        spawnFault.once = false;
        throw new Error("the spawn could not be prepared");
      }
      return actual.runNotesBlock(...args);
    },
  };
});
const openPullRequest = vi.hoisted(() => vi.fn(async () => ({ ok: false, detail: "no remote" })));
vi.mock("@/lib/coding-pr", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/coding-pr")>()),
  openPullRequest,
}));
const plan = vi.hoisted(() => ({ steps: [] as FinishStepPlan[], on: true }));
const projectFinishStepsPlan = vi.hoisted(() => vi.fn(async () => plan.steps));
// The plan and the owner's switch are steered; running the steps is the real
// module's. (A mock's factory outlives `vi.resetModules`, so the switch is not
// read through it from a config file a later test wrote; the store itself is
// coding-finish-steps-run.test.ts's subject.)
vi.mock("@/lib/coding-finish-steps-run", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/coding-finish-steps-run")>()),
  projectFinishStepsPlan,
  readFinishStepsSwitch: vi.fn(async () => plan.on),
}));

type Lib = typeof import("@/lib/coding-agent");

let lib: Lib;
let base: string;
let root: string;
let binDir: string;
let projectDir: string;
let restore: () => void;

const INIT = '{"type":"system","subtype":"init","session_id":"sess-finish-1","model":"deepseek-v4-flash","permissionMode":"acceptEdits"}';
const RESULT = JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "Done.", num_turns: 1 });
const STDIN_DELIMITER = "<<<clawbox-stdin-end>>>";

/** What the box said to the harness, one entry per invocation (its first line). */
function stdinLog(): string[] {
  const file = path.join(base, "stdin.log");
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf-8").split(STDIN_DELIMITER).map((e) => e.trim()).filter(Boolean);
}

/** A harness that reports success every time and writes fixed.txt in its folder from invocation `fixOn` on (never, by default); `extra` is shell run after that. */
function installHarness(fixOn = Infinity, extra = "true"): void {
  const counter = path.join(base, "invocations");
  fs.writeFileSync(path.join(binDir, "claude"), "#!/usr/bin/env bash\nexit 0\n", { mode: 0o755 });
  fs.writeFileSync(path.join(binDir, "claude-ds"), [
    "#!/usr/bin/env bash",
    'STDIN="$(head -n 1)"',
    `printf '%s\\n%s\\n' "$STDIN" '${STDIN_DELIMITER}' >> "${path.join(base, "stdin.log")}"`,
    `echo x >> "${counter}"`,
    `COUNT=$(wc -l < "${counter}")`,
    Number.isFinite(fixOn) ? `if [ "$COUNT" -ge ${fixOn} ]; then printf 'ok\\n' > "$PWD/fixed.txt"; fi` : "true",
    extra,
    `printf '%s\\n' '${INIT}' '${RESULT}'`,
    "exit 0",
  ].join("\n"), { mode: 0o755 });
}

function writeConfig(cfg: Record<string, unknown>): void {
  fs.writeFileSync(path.join(root, "data", "config.json"), JSON.stringify({ clawai_token: "claw_test_token", coding_agent_enabled: true, ...cfg }), "utf-8");
}

/** Settled for good: not running, and told about — the notice is sent once, at the very end. */
async function settledForGood(id: string): Promise<NonNullable<ReturnType<Lib["getRun"]>>> {
  await vi.waitFor(() => {
    const run = lib.getRun(id);
    expect(run?.status === "running").toBe(false);
    expect(announceCodingAgent.mock.calls.length).toBeGreaterThan(0);
  }, { timeout: 30_000, interval: 50 });
  return lib.getRun(id)!;
}

const FIXED: FinishStepPlan = { id: "custom-fixed", name: "Fixed file", command: "test -f fixed.txt || { echo 'fixed.txt is missing' >&2; exit 1; }", phase: "build", source: "custom", tool: null, enabled: true, detectedCommand: null };

beforeEach(async () => {
  restore = saveEnv("HOME", "CLAWBOX_ROOT", "USER", "LOGNAME", "SESSION_SECRET", "CLAWBOX_MCP_TOKEN");
  base = fs.mkdtempSync(path.join(os.tmpdir(), "coding-finish-"));
  const home = path.join(base, "home");
  root = path.join(home, "clawbox");
  binDir = path.join(home, ".local", "bin");
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(path.join(root, "data"), { recursive: true });
  process.env.HOME = home;
  process.env.CLAWBOX_ROOT = root;
  process.env.SESSION_SECRET = "the-web-servers-secret";
  process.env.CLAWBOX_MCP_TOKEN = "the-mcp-bearer-token-value";
  writeConfig({});
  // The run committed through its own shell: there is work to check.
  newestCommitSince.mockReset();
  newestCommitSince.mockResolvedValue("abc1234def5678");
  plan.steps = [FIXED];
  plan.on = true;
  spawnFault.once = false;
  openPullRequest.mockClear();
  projectFinishStepsPlan.mockClear();
  vi.resetModules();
  lib = await import("@/lib/coding-agent");
  projectDir = path.join(root, "data", "code-projects", "site");
  fs.mkdirSync(projectDir, { recursive: true });
  fs.writeFileSync(path.join(projectDir, "project.json"), JSON.stringify({ projectId: "site", name: "site" }));
});

afterEach(async () => {
  await lib._resetCodingAgentStateForTests();
  restore();
  announceCodingAgent.mockClear();
  fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

describe("a failing finish step", () => {
  it("goes back to the SAME run once, and the run completes when the steps pass", async () => {
    installHarness(2);
    const started = await lib.startRun({ task: "build it", projectId: "site", source: "owner" });
    const run = await settledForGood(started.id);

    expect(run.status).toBe("completed");
    expect(run.sessionId).toBe("sess-finish-1");
    // One record, two harness turns: the task, then the failing step handed back.
    expect(lib.listRuns().filter((r) => r.id !== started.id)).toEqual([]);
    const stdin = stdinLog();
    expect(stdin).toHaveLength(2);
    expect(stdin[0]).toContain("build it");
    expect(stdin[1]).toContain("You said you were done, so the box ran the project's finish steps");
    expect(run.finishSteps).toMatchObject({ round: 2, handedBack: true, verdict: "passed" });
    expect(run.finishSteps?.steps).toEqual([expect.objectContaining({ id: "custom-fixed", result: "pass" })]);
    const progress = run.progress.join("\n");
    expect(progress).toContain("Finish step failed: Fixed file — it exited 1");
    expect(progress).toContain("Handed back to the run to fix: Fixed file");
    expect(progress).toContain("Finish step passed: Fixed file");
    expect(progress).toContain("The finish steps passed");
    // Told once, at the end — never "finished" over a run about to go back to work.
    expect(announceCodingAgent).toHaveBeenCalledTimes(1);
    expect(announceCodingAgent.mock.calls[0][0]).toMatchObject({ status: "completed" });
  });

  it("still failing after that one hand-back settles the run as needing the owner, naming the step and its output", async () => {
    installHarness();
    const started = await lib.startRun({ task: "build it", projectId: "site", source: "owner" });
    const run = await settledForGood(started.id);

    expect(run.status).toBe("gave_up");
    expect(run.resumable).toBe(true);
    expect(run.error).toContain('Finish step "Fixed file"');
    expect(run.error).toContain("still fails after the run had one go at it");
    // The step, its command and why — the command's own output stays on the step (the card's Output fold).
    expect(run.error).toBe(`Finish step "Fixed file" (\`${FIXED.command}\`) still fails after the run had one go at it: it exited 1.`);
    // Exactly one hand-back: two harness turns, never a third.
    expect(stdinLog()).toHaveLength(2);
    expect(run.finishSteps).toMatchObject({ round: 2, handedBack: true, verdict: "needs_owner" });
    expect(run.finishSteps?.steps[0]).toMatchObject({ result: "fail", output: "fixed.txt is missing" });
    expect(run.progress.join("\n")).toContain("Finish steps still fail, so the owner is needed: Fixed file");
    expect(announceCodingAgent).toHaveBeenCalledTimes(1);
    expect(announceCodingAgent.mock.calls[0][0]).toMatchObject({ status: "gave_up" });
  });

  it("counts as a fix round of the change, and past the cap stops it for the owner instead of going back (TASK-3448)", async () => {
    writeConfig({ coding_agent_review_rounds: 1 });
    // The first turn waits until the test has spent the change's one round with a checker.
    const go = path.join(base, "go");
    installHarness(Infinity, `if [ "$COUNT" -eq 1 ]; then while [ ! -f "${go}" ]; do sleep 0.05; done; fi`);
    const started = await lib.startRun({ task: "build it", projectId: "site", source: "owner" });
    try {
      expect(await lib.recordFixRound(started.id, { source: "checker", openPoint: "Lint failed." })).toEqual({ action: "fix", round: 1, max: 1 });
    } finally {
      fs.writeFileSync(go, "");
    }
    const run = await settledForGood(started.id);

    expect(run.status).toBe("gave_up");
    expect(run.resumable).toBe(true);
    // Not handed back: one harness turn, never a second.
    expect(stdinLog()).toHaveLength(1);
    expect(run.fixRounds).toMatchObject({ used: 1, max: 1, stop: { source: "finish_step", rounds: 1, max: 1 } });
    expect(run.error).toBe("1 fix round did not clear it: finish steps failed: Fixed file. Your call: one more round, accept it as it is, or stop.");
    expect(run.finishSteps).toMatchObject({ handedBack: false, verdict: "needs_owner" });
    expect(run.progress.join("\n")).toContain("Stopped at the fix-round cap (1 of 1): waiting for the owner");
    expect(announceCodingAgent).toHaveBeenCalledTimes(1);
  });
});

describe("beside acceptance checks", () => {
  it("a hand-back that could not start ends the run with its checks unchecked, not left waiting for a checker", async () => {
    plan.steps = [{ ...FIXED, command: `sleep 2; ${FIXED.command}` }];
    installHarness();
    const started = await lib.startRun({ task: "build it", projectId: "site", source: "owner", acceptance: [{ text: "npm test passes", evidence: "test" }] });
    expect(started.acceptance).toMatchObject({ given: true, state: "ready" });
    await vi.waitFor(() => expect(lib.finishStepsRunning(started.id)).toBe(true), { timeout: 20_000, interval: 20 });
    spawnFault.once = true;
    await vi.waitFor(() => expect(lib.getRun(started.id)?.status).toBe("failed"), { timeout: 20_000 });
    await vi.waitFor(() => expect(lib.getRun(started.id)?.acceptance).toMatchObject({ state: "unchecked", note: "the run ended failed first" }), { timeout: 20_000 });
    expect(stdinLog()).toHaveLength(1);
    expect(announceCodingAgent).toHaveBeenCalledTimes(1);
  });
});

describe("no finish steps", () => {
  it("nothing detected leaves the run exactly as it settled before", async () => {
    plan.steps = [];
    installHarness();
    const started = await lib.startRun({ task: "build it", projectId: "site", source: "owner" });
    const run = await settledForGood(started.id);
    expect(run.status).toBe("completed");
    expect(run.finishSteps).toBeNull();
    expect(stdinLog()).toHaveLength(1);
    expect(run.progress.join("\n")).not.toContain("finish step");
    expect(announceCodingAgent).toHaveBeenCalledTimes(1);
  });

  it("the owner's switch off runs none, whatever the project has", async () => {
    plan.on = false;
    installHarness();
    const started = await lib.startRun({ task: "build it", projectId: "site", source: "owner" });
    const run = await settledForGood(started.id);
    expect(run.status).toBe("completed");
    expect(projectFinishStepsPlan).not.toHaveBeenCalled();
    expect(run.finishSteps).toBeNull();
    expect(stdinLog()).toHaveLength(1);
  });
});

describe("a run in a copy of its own (a git project)", () => {
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" } }).trim();
  let gitProject: string;

  beforeEach(() => {
    const projects = path.join(base, "home", "Projects");
    gitProject = path.join(projects, "alpha");
    fs.mkdirSync(gitProject, { recursive: true });
    fs.writeFileSync(path.join(gitProject, "README.md"), "# alpha\n");
    git(gitProject, "init", "--quiet", "-b", "main");
    git(gitProject, "add", "-A");
    git(gitProject, "commit", "--quiet", "-m", "first");
    writeConfig({ coding_agent_default_directory: projects });
  });

  it("is not merged while its finish steps still fail, and is merged once a Resume makes them pass", async () => {
    // Every turn commits what it wrote on the run's branch; the third (the owner's Resume) writes fixed.txt.
    installHarness(3, "echo x >> \"$PWD/work.txt\"; git add -A && git commit -qm work");
    const started = await lib.startRun({ task: "build it", directory: "alpha", source: "owner" });
    const gaveUp = await settledForGood(started.id);
    expect(gaveUp.status).toBe("gave_up");
    await vi.waitFor(() => expect(lib.getRun(started.id)?.progress.join("\n")).toContain("The run's copy of the project was kept: its finish steps still fail, and Resume carries on in it"), { timeout: 20_000 });
    const kept = lib.getRun(started.id)!;
    expect(kept.worktree?.removed).toBe(false);
    expect(kept.worktree?.result ?? null).toBeNull();
    // Nothing of the failing work is in the project's base.
    expect(fs.existsSync(path.join(gitProject, "work.txt"))).toBe(false);
    expect(git(gitProject, "log", "--format=%s", "main")).toBe("first");

    announceCodingAgent.mockClear();
    await lib.resumeRun(started.id);
    const done = await settledForGood(started.id);
    expect(done.status).toBe("completed");
    // A Resume moves startedAt past the pause; when the work began is kept for the identity step.
    expect(done.firstStartedAt).toBe(gaveUp.startedAt);
    expect(done.finishSteps).toMatchObject({ verdict: "passed" });
    await vi.waitFor(() => expect(lib.getRun(started.id)?.worktree?.result?.kind).toBe("merged"), { timeout: 20_000 });
    expect(git(gitProject, "show", "main:fixed.txt")).toBe("ok");
  });

  it("is not merged when the hand-back could not start: the failed run keeps its copy", async () => {
    plan.steps = [{ ...FIXED, command: `sleep 2; ${FIXED.command}` }];
    installHarness(Infinity, "echo x >> \"$PWD/work.txt\"; git add -A && git commit -qm work");
    const started = await lib.startRun({ task: "build it", directory: "alpha", source: "owner" });
    await vi.waitFor(() => expect(lib.finishStepsRunning(started.id)).toBe(true), { timeout: 20_000, interval: 20 });
    spawnFault.once = true;
    await vi.waitFor(() => expect(lib.getRun(started.id)?.status).toBe("failed"), { timeout: 20_000 });
    await vi.waitFor(() => expect(lib.getRun(started.id)?.progress.join("\n")).toContain("The run's copy of the project was kept: its finish steps failed, and continuing the run carries on in it"), { timeout: 20_000 });
    const kept = lib.getRun(started.id)!;
    expect(kept.finishSteps).toMatchObject({ verdict: "handed_back" });
    expect(kept.worktree?.removed).toBe(false);
    expect(kept.worktree?.result ?? null).toBeNull();
    expect(fs.existsSync(path.join(gitProject, "work.txt"))).toBe(false);
    expect(git(gitProject, "log", "--format=%s", "main")).toBe("first");
  });

  it("continuing that failed run without a change runs the steps again before anything is merged", async () => {
    plan.steps = [{ ...FIXED, command: `sleep 2; ${FIXED.command}` }];
    // Only the first turn writes and commits; a later one changes nothing.
    installHarness(Infinity, "[ -f \"$PWD/work.txt\" ] || { echo x >> \"$PWD/work.txt\"; git add -A && git commit -qm work; }");
    const started = await lib.startRun({ task: "build it", directory: "alpha", source: "owner" });
    await vi.waitFor(() => expect(lib.finishStepsRunning(started.id)).toBe(true), { timeout: 20_000, interval: 20 });
    spawnFault.once = true;
    await vi.waitFor(() => expect(lib.getRun(started.id)?.status).toBe("failed"), { timeout: 20_000 });
    await vi.waitFor(() => expect(lib.getRun(started.id)?.progress.join("\n")).toContain("The run's copy of the project was kept"), { timeout: 20_000 });

    // The continuation is a new record in the same copy, and it makes no commit of its own.
    newestCommitSince.mockResolvedValue(null);
    plan.steps = [FIXED];
    announceCodingAgent.mockClear();
    const next = await lib.startRun({ task: "carry on", resumeRunId: started.id, source: "owner" });
    expect(next.id).not.toBe(started.id);
    const run = await settledForGood(next.id);
    expect(run.status).toBe("gave_up");
    expect(run.commit).toBeNull();
    expect(run.finishSteps).toMatchObject({ verdict: "needs_owner" });
    await vi.waitFor(() => expect(lib.getRun(next.id)?.progress.join("\n")).toContain("its finish steps still fail"), { timeout: 20_000 });
    expect(fs.existsSync(path.join(gitProject, "work.txt"))).toBe(false);
    expect(git(gitProject, "log", "--format=%s", "main")).toBe("first");
  });

  describe("whose lint already fails where the run started (TASK-3751)", () => {
    // An eslint-like lint: each *.txt holding BAD, as an absolute path and a problem line under it.
    const LINT: FinishStepPlan = {
      id: "node-lint", name: "Lint", command: "sh lint.sh", phase: "lint", source: "detected", tool: null, enabled: true, detectedCommand: null,
    };

    beforeEach(() => {
      fs.writeFileSync(path.join(gitProject, "lint.sh"), 'files=$(grep -rl --include="*.txt" BAD . | sort); [ -z "$files" ] && exit 0; for f in $files; do echo "$PWD/${f#./}"; echo "  1:1  error  BAD is not allowed  no-bad"; done; exit 1\n');
      fs.writeFileSync(path.join(gitProject, "legacy.txt"), "BAD\n");
      git(gitProject, "add", "-A");
      git(gitProject, "commit", "--quiet", "-m", "legacy");
      plan.steps = [LINT];
    });

    it("is not held against a run that changed other files cleanly: completed, no fix round, and said", async () => {
      installHarness(Infinity, "echo fine >> \"$PWD/work.txt\"; git add -A && git commit -qm work");
      const started = await lib.startRun({ task: "build it", directory: "alpha", source: "owner" });
      const run = await settledForGood(started.id);
      expect(run.status).toBe("completed");
      expect(stdinLog()).toHaveLength(1);
      expect(run.fixRounds ?? null).toBeNull();
      expect(run.finishSteps).toMatchObject({ round: 1, handedBack: false, verdict: "passed" });
      expect(run.finishSteps?.steps[0]).toMatchObject({ result: "skipped", reason: "pre-existing: also fails on the starting commit, none in the run's files" });
      expect(run.finishSteps?.steps[0].output).toContain("legacy.txt");
      expect(run.summary).toBe("Done.\n\nFinish step \"Lint\" (`sh lint.sh`) was not held against this run — pre-existing: also fails on the starting commit, none in the run's files.");
      expect(run.progress.join("\n")).toContain("Finish step skipped: Lint — pre-existing: also fails on the starting commit, none in the run's files");
    });

    it("still fails a run that put a problem in its own file: handed back once, then the owner", async () => {
      installHarness(Infinity, "echo BAD >> \"$PWD/work.txt\"; git add -A && git commit -qm work");
      const started = await lib.startRun({ task: "build it", directory: "alpha", source: "owner" });
      const run = await settledForGood(started.id);
      expect(run.status).toBe("gave_up");
      expect(stdinLog()).toHaveLength(2);
      expect(stdinLog()[1]).toContain("work.txt");
      expect(run.finishSteps).toMatchObject({ round: 2, handedBack: true, verdict: "needs_owner" });
      expect(run.finishSteps?.steps[0]).toMatchObject({ result: "fail", reason: "it exited 1" });
      expect(run.summary).not.toContain("pre-existing");
    });
  });

  it("holds a draft's run to the box's identity from when it started, not from when it was drafted (TASK-3751)", async () => {
    // No identity from the shell the suite runs in: the harness commits as the project's own, Ada.
    const restoreGitEnv = saveEnv("GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL");
    for (const key of ["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL"]) delete process.env[key];
    try {
      git(gitProject, "config", "user.name", "Ada");
      git(gitProject, "config", "user.email", "ada@example.com");
      plan.steps = [{ id: "git-identity", name: "Commit identity", command: "commits authored as Ada <ada@example.com>", phase: "build", source: "builtin", tool: null, enabled: true, detectedCommand: null }];
      // Drafted two hours ago…
      const now = Date.now();
      vi.useFakeTimers({ toFake: ["Date"], now: now - 2 * 3_600_000 });
      const draft = await lib.createDraftRun({ task: "build it", directory: "alpha", source: "owner" });
      vi.useRealTimers();
      // …a pull request's branch, committed by someone else an hour ago while it waited…
      const hourAgo = new Date(now - 3_600_000).toISOString();
      execFileSync("git", ["-C", gitProject, "commit", "--quiet", "--allow-empty", "-m", "theirs"], { env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "Other Author", GIT_AUTHOR_EMAIL: "other@example.com", GIT_COMMITTER_NAME: "Other Author", GIT_COMMITTER_EMAIL: "other@example.com", GIT_AUTHOR_DATE: hourAgo, GIT_COMMITTER_DATE: hourAgo } });
      git(gitProject, "branch", "their-pr");
      git(gitProject, "reset", "--quiet", "--hard", "HEAD~1");
      // …which the run, started now, fast-forwards to before it commits its own work as Ada.
      installHarness(Infinity, "git merge -q --ff-only their-pr; echo fine >> \"$PWD/work.txt\"; git add -A && git commit -qm work");
      await lib.startDraftRun(draft.id);
      const run = await settledForGood(draft.id);
      expect(run.progressAt[0]).toBeLessThan(now - 3_600_000);
      expect(run.status).toBe("completed");
      expect(stdinLog()).toHaveLength(1);
      expect(run.finishSteps?.steps[0]).toMatchObject({ id: "git-identity", result: "pass" });
    } finally {
      vi.useRealTimers();
      restoreGitEnv();
    }
  });

  it("with pull requests on, a run whose steps still fail opens none and is told about once", async () => {
    writeConfig({ coding_agent_default_directory: path.dirname(gitProject), coding_agent_auto_pr: true });
    installHarness(Infinity, "echo x >> \"$PWD/work.txt\"; git add -A && git commit -qm work");
    const started = await lib.startRun({ task: "build it", directory: "alpha", source: "owner" });
    const run = await settledForGood(started.id);
    expect(run.status).toBe("gave_up");
    // The rest of the settle has run: the pull request step and the copy's.
    await vi.waitFor(() => expect(lib.getRun(started.id)?.progress.join("\n")).toContain("its finish steps still fail"), { timeout: 20_000 });
    expect(openPullRequest).not.toHaveBeenCalled();
    expect(lib.getRun(started.id)?.pr?.number ?? null).toBeNull();
    expect(announceCodingAgent).toHaveBeenCalledTimes(1);
  });
});

describe("a step that prints one of the run's secrets", () => {
  const TOKEN = "finish-step-secret-0123456789";

  it("leaves no trace of the value in the record, the progress lines, the error or the run's next stdin", async () => {
    writeConfig({ coding_agent_inject_secrets: true });
    const secrets = await import("@/lib/project-secrets");
    secrets._resetSecretKeyCacheForTests();
    await secrets.setSecret({ name: "DEPLOY_TOKEN", value: TOKEN, scope: "@box", inject: true });
    // The harness has the secret in its environment and leaves it in a file; the step prints that file.
    installHarness(Infinity, 'printf "%s\\n" "$DEPLOY_TOKEN" > "$PWD/token.txt"');
    plan.steps = [{ ...FIXED, command: "cat token.txt; exit 1" }];
    const started = await lib.startRun({ task: "build it", projectId: "site", source: "owner" });
    const run = await settledForGood(started.id);

    expect(run.status).toBe("gave_up");
    expect(fs.readFileSync(path.join(projectDir, "token.txt"), "utf-8")).toContain(TOKEN);
    expect(run.finishSteps?.steps[0].output).toBe("<secret:DEPLOY_TOKEN>");
    expect(JSON.stringify(run)).not.toContain(TOKEN);
    expect(run.progress.join("\n")).not.toContain(TOKEN);
    expect(run.error ?? "").not.toContain(TOKEN);
    const stdin = stdinLog();
    expect(stdin).toHaveLength(2);
    expect(stdin[1]).toContain("<secret:DEPLOY_TOKEN>");
    expect(stdin.join("\n")).not.toContain(TOKEN);
    // The runs file on disk, too.
    await vi.waitFor(() => expect(fs.readFileSync(path.join(root, "data", "coding-agent-runs.json"), "utf-8")).toContain("<secret:DEPLOY_TOKEN>"));
    expect(fs.readFileSync(path.join(root, "data", "coding-agent-runs.json"), "utf-8")).not.toContain(TOKEN);
  });

  it("scrubs a copy that went past its date while the run worked, too", async () => {
    writeConfig({ coding_agent_inject_secrets: true });
    const secrets = await import("@/lib/project-secrets");
    secrets._resetSecretKeyCacheForTests();
    // A dated copy: the run starts with it, and it is past its date before the first turn ends.
    await secrets.importSecret({ name: "DEPLOY_TOKEN", value: TOKEN, scope: "@box", source: "hermes", expiresAt: new Date(Date.now() + 6_000).toISOString() });
    await secrets.setSecretInject({ name: "DEPLOY_TOKEN", scope: "@box", inject: true });
    installHarness(Infinity, '[ -f "$PWD/token.txt" ] || { printf "%s\\n" "$DEPLOY_TOKEN" > "$PWD/token.txt"; sleep 7; }');
    plan.steps = [{ ...FIXED, command: "cat token.txt; exit 1" }];
    const started = await lib.startRun({ task: "build it", projectId: "site", source: "owner" });
    const run = await settledForGood(started.id);

    expect(run.status).toBe("gave_up");
    expect(fs.readFileSync(path.join(projectDir, "token.txt"), "utf-8")).toContain(TOKEN);
    expect(run.finishSteps?.steps[0].output).toBe("<secret:DEPLOY_TOKEN>");
    const stdin = stdinLog();
    expect(stdin).toHaveLength(2);
    expect(stdin[1]).toContain("<secret:DEPLOY_TOKEN>");
    expect(stdin.join("\n")).not.toContain(TOKEN);
    expect(JSON.stringify(run)).not.toContain(TOKEN);
    expect(fs.readFileSync(path.join(root, "data", "coding-agent-runs.json"), "utf-8")).not.toContain(TOKEN);
  });
});

describe("while a run's finish steps are running", () => {
  // Slow enough to act while it runs; fails unless fixed.txt is there.
  const SLOW: FinishStepPlan = { ...FIXED, command: `sleep 2; ${FIXED.command}` };

  async function stepsRunning(id: string): Promise<void> {
    await vi.waitFor(() => {
      expect(lib.getRun(id)?.progress.join("\n")).toMatch(/Running \d+ finish steps?/);
      expect(lib.finishStepsRunning(id)).toBe(true);
    }, { timeout: 20_000, interval: 20 });
  }

  it("keeps the record through the owner's Clear", async () => {
    plan.steps = [SLOW];
    installHarness(2);
    const started = await lib.startRun({ task: "build it", projectId: "site", source: "owner" });
    await stepsRunning(started.id);
    lib.clearFinishedRuns();
    expect(lib.getRun(started.id)).not.toBeNull();
    const run = await settledForGood(started.id);
    expect(run.status).toBe("completed");
    expect(lib.getRun(started.id)).not.toBeNull();
  });

  it("respawns nothing when the run's folder went while they ran: it settles once, needing the owner", async () => {
    plan.steps = [{ ...FIXED, command: `sleep 1; rm -rf ${JSON.stringify(projectDir)}; exit 1` }];
    installHarness();
    const started = await lib.startRun({ task: "build it", projectId: "site", source: "owner" });
    const run = await settledForGood(started.id);
    expect(run.status).toBe("gave_up");
    expect(run.finishSteps).toMatchObject({ verdict: "needs_owner", handedBack: false });
    expect(stdinLog()).toHaveLength(1);
    expect(lib.finishStepsRunning(started.id)).toBe(false);
    expect(announceCodingAgent).toHaveBeenCalledTimes(1);
  });

  it("holds the run's slot in the team gate too (one run at a time)", async () => {
    writeConfig({ coding_agent_max_parallel_runs: 1 });
    plan.steps = [SLOW];
    installHarness(2);
    const started = await lib.startRun({ task: "build it", projectId: "site", source: "owner" });
    await stepsRunning(started.id);
    const team = { id: "team-finish", role: "worker" as const, taskId: null };
    expect(await lib.teamSpawnSlot(team)).toMatchObject({ ok: false, wait: true, reason: expect.stringContaining("1 coding runs at once") });
    await settledForGood(started.id);
    await vi.waitFor(() => expect(lib.finishStepsRunning(started.id)).toBe(false));
    expect(await lib.teamSpawnSlot(team)).toEqual({ ok: true });
  });

  it("refuses a second run in the same folder, as busy", async () => {
    writeConfig({ coding_agent_max_parallel_runs: 3 });
    plan.steps = [SLOW];
    installHarness(2);
    const started = await lib.startRun({ task: "build it", projectId: "site", source: "owner" });
    await stepsRunning(started.id);
    await expect(lib.startRun({ task: "another task", projectId: "site", source: "owner" })).rejects.toMatchObject({ kind: "busy", message: expect.stringContaining(`${started.id}) is already working in that folder`) });
    await settledForGood(started.id);
  });

  it("refuses a new record that would continue the same session, as busy", async () => {
    plan.steps = [SLOW];
    installHarness(2);
    const started = await lib.startRun({ task: "build it", projectId: "site", source: "owner" });
    await stepsRunning(started.id);
    await expect(lib.startRun({ task: "review it", resumeRunId: started.id, source: "owner", reviewOf: started.id })).rejects.toMatchObject({ kind: "busy" });
    await settledForGood(started.id);
  });

  it("remembers the owner's Stop: no hand-back, the results are kept, and the run is told about once", async () => {
    plan.steps = [SLOW];
    installHarness(2);
    const started = await lib.startRun({ task: "build it", projectId: "site", source: "owner" });
    await stepsRunning(started.id);
    lib.stopRun(started.id);
    const run = await settledForGood(started.id);
    expect(stdinLog()).toHaveLength(1);
    expect(run.status).toBe("gave_up");
    expect(run.finishSteps).toMatchObject({ verdict: "needs_owner", handedBack: false });
    expect(run.finishSteps?.steps[0]).toMatchObject({ result: "fail" });
    expect(run.progress.join("\n")).not.toContain("Handed back to the run");
    expect(announceCodingAgent).toHaveBeenCalledTimes(1);
  });
});

describe("the hand-back's other ways out", () => {
  const SLOW: FinishStepPlan = { ...FIXED, command: `sleep 2; ${FIXED.command}` };
  async function stepsRunning(id: string): Promise<void> {
    await vi.waitFor(() => expect(lib.finishStepsRunning(id)).toBe(true), { timeout: 20_000, interval: 20 });
  }

  it("refused for want of a session: needs the owner with the hand-back unspent, and a later Resume still earns it", async () => {
    // The first turn opens no session; the owner's Resume does, and the turn after the hand-back fixes it.
    installHarness(3, `if [ "$COUNT" -eq 1 ]; then printf '%s\\n' '${RESULT}'; exit 0; fi`);
    const started = await lib.startRun({ task: "build it", projectId: "site", source: "owner" });
    const first = await settledForGood(started.id);
    expect(first.status).toBe("gave_up");
    expect(first.sessionId).toBeNull();
    expect(first.finishSteps).toMatchObject({ verdict: "needs_owner", handedBack: false });
    expect(first.error).toContain("could not be handed back to the run");
    expect(stdinLog()).toHaveLength(1);

    announceCodingAgent.mockClear();
    await lib.resumeRun(started.id);
    const run = await settledForGood(started.id);
    expect(run.status).toBe("completed");
    const stdin = stdinLog();
    expect(stdin).toHaveLength(3);
    expect(stdin[2]).toContain("You said you were done, so the box ran the project's finish steps");
    expect(run.finishSteps).toMatchObject({ verdict: "passed", handedBack: true });
  });

  it("refused under the local-only lock for a cloud run: needs the owner with the hand-back unspent", async () => {
    plan.steps = [SLOW];
    installHarness();
    const started = await lib.startRun({ task: "build it", projectId: "site", source: "owner" });
    await stepsRunning(started.id);
    writeConfig({ ai_cloud_lock: true });
    const run = await settledForGood(started.id);
    writeConfig({});
    expect(run.status).toBe("gave_up");
    expect(run.finishSteps).toMatchObject({ verdict: "needs_owner", handedBack: false });
    expect(stdinLog()).toHaveLength(1);
    expect(announceCodingAgent).toHaveBeenCalledTimes(1);
  });

  it("a hand-back whose spawn fails settles once, is told about once and lets the queued run start — which waited while the steps held the slot", async () => {
    writeConfig({ coding_agent_max_parallel_runs: 1 });
    plan.steps = [SLOW];
    installHarness();
    const started = await lib.startRun({ task: "build it", projectId: "site", source: "owner" });
    await stepsRunning(started.id);
    // The steps hold the run's slot: the next start is queued, not run beside them.
    const queued = await lib.startOrQueueRun({ task: "the next one", projectId: "site", source: "owner" });
    expect(queued.queued).toBe(true);
    plan.steps = [];
    spawnFault.once = true;
    await vi.waitFor(() => expect(lib.getRun(started.id)?.status).toBe("failed"), { timeout: 20_000 });
    const run = lib.getRun(started.id)!;
    expect(run.error).toContain("the spawn could not be prepared");
    expect(run.progress.join("\n")).toContain("Finished: failed");
    // The queue's next run starts once the slot is free, and settles on its own.
    await vi.waitFor(() => expect(lib.getRun(queued.run.id)?.status).toBe("completed"), { timeout: 25_000 });
    const told = announceCodingAgent.mock.calls.map((c) => (c[0] as { id?: string }).id);
    expect(told.filter((id) => id === started.id)).toHaveLength(1);
    expect(stdinLog()).toHaveLength(2);
  });

  it("gives the fix round back when the hand-back's launch fails: no fix ran, so none of the cap is spent (TASK-3448)", async () => {
    plan.steps = [SLOW];
    installHarness();
    const started = await lib.startRun({ task: "build it", projectId: "site", source: "owner" });
    await stepsRunning(started.id);
    spawnFault.once = true;
    await vi.waitFor(() => expect(lib.getRun(started.id)?.status).toBe("failed"), { timeout: 20_000 });
    const run = lib.getRun(started.id)!;
    expect(run.fixRounds ?? null).toBeNull();
    expect(run.progress.join("\n")).not.toContain("Fix round");
  });

  it("an owner's Resume of a run that needs them carries the failing steps' output to it", async () => {
    installHarness(3);
    const started = await lib.startRun({ task: "build it", projectId: "site", source: "owner" });
    expect((await settledForGood(started.id)).status).toBe("gave_up");
    announceCodingAgent.mockClear();
    await lib.resumeRun(started.id);
    const run = await settledForGood(started.id);
    expect(run.status).toBe("completed");
    const stdin = stdinLog();
    expect(stdin).toHaveLength(3);
    expect(stdin[2]).toContain("The owner resumed this run. When it last finished, the box ran the project's finish steps and these still failed:");
    expect(stdin[2]).toContain("fixed.txt is missing");
  });
});
