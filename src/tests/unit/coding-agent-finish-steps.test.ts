/**
 * Finish steps as the runner drives them, against a fake harness: once a
 * single run's agent says it is done, the box runs the project's steps. They
 * are ADVISORY (TASK-3760): the record reads `finishing` while they run and
 * `completed` after, whatever they found — a failing step never sends the run
 * back to work, never gives it up, and never keeps its acceptance checker,
 * pull request or merge home from coming. Nothing detected — or the owner's
 * switch off — leaves the run exactly as it always settled.
 *
 * The harness is a bash script standing in for `claude-ds`, the pattern
 * `coding-agent-durable-completion.test.ts` uses. The steps are a project's
 * custom step (the plan is the one thing substituted); running them, the
 * sandbox and the notice are the real runner's.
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
const openPullRequest = vi.hoisted(() => vi.fn(async () => ({ ok: false, detail: "no remote" })));
vi.mock("@/lib/coding-pr", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/coding-pr")>()),
  openPullRequest,
}));
// Whether systemd confirmed a restart's cut-off finish-step scopes stopped: steered (resumeCutFinishing).
const stopFinishStepScopes = vi.hoisted(() => vi.fn<(id: string) => Promise<boolean>>(async () => true));
vi.mock("@/lib/coding-run-unit", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/coding-run-unit")>()),
  stopFinishStepScopes,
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
/** What an acceptance checker answers: every check passed. */
const CHECKER = [
  '{"type":"system","subtype":"init","session_id":"sess-checker-1","model":"deepseek-v4-flash","permissionMode":"acceptEdits"}',
  JSON.stringify({ type: "result", subtype: "success", is_error: false, result: `I ran the checks.\n${JSON.stringify({ checks: [{ id: "c1", result: "pass", evidence: "ran it, as expected" }] })}`, num_turns: 1 }),
].join("\n");
const STDIN_DELIMITER = "<<<clawbox-stdin-end>>>";

/** What the box said to the harness, one entry per invocation (its first line). */
function stdinLog(): string[] {
  const file = path.join(base, "stdin.log");
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf-8").split(STDIN_DELIMITER).map((e) => e.trim()).filter(Boolean);
}

/** A harness that reports success every time and writes fixed.txt in its folder from invocation `fixOn` on (never, by default); `extra` is shell run after that. An acceptance checker passes every check. */
function installHarness(fixOn = Infinity, extra = "true"): void {
  const counter = path.join(base, "invocations");
  fs.writeFileSync(path.join(base, "checker.jsonl"), `${CHECKER}\n`);
  fs.writeFileSync(path.join(binDir, "claude"), "#!/usr/bin/env bash\nexit 0\n", { mode: 0o755 });
  fs.writeFileSync(path.join(binDir, "claude-ds"), [
    "#!/usr/bin/env bash",
    'STDIN="$(head -n 1)"',
    `printf '%s\\n%s\\n' "$STDIN" '${STDIN_DELIMITER}' >> "${path.join(base, "stdin.log")}"`,
    `if [[ "$STDIN" == *"Acceptance check of run-"* ]]; then cat "${path.join(base, "checker.jsonl")}"; exit 0; fi`,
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
    expect(run?.status === "running" || run?.status === "finishing").toBe(false);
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
  openPullRequest.mockClear();
  projectFinishStepsPlan.mockClear();
  stopFinishStepScopes.mockReset();
  stopFinishStepScopes.mockResolvedValue(true);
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

describe("a failing finish step is advisory (TASK-3760)", () => {
  it("leaves the run completed, not gave_up: nothing respawns it, no fix round is spent, its acceptance checker still starts", async () => {
    installHarness();
    const started = await lib.startRun({ task: "build it", projectId: "site", source: "owner", acceptance: [{ text: "npm test passes", evidence: "test" }] });
    const run = await settledForGood(started.id);

    expect(run.status).toBe("completed");
    expect(run.error).toBeNull();
    // The step's result is on the record, failed, with its reason and output.
    expect(run.finishSteps).toMatchObject({ verdict: "failed" });
    expect(run.finishSteps?.steps).toEqual([expect.objectContaining({ id: "custom-fixed", result: "fail", reason: "it exited 1", output: "fixed.txt is missing" })]);
    // No respawn: the builder's one turn, and its checker's — never a hand-back.
    const stdin = stdinLog();
    expect(stdin.filter((s) => !s.includes("Acceptance check of run-"))).toEqual([expect.stringContaining("build it")]);
    expect(stdin.join("\n")).not.toContain("finish steps");
    expect(run.fixRounds ?? null).toBeNull();
    // The acceptance checker started after the steps, and judged the work.
    const checkers = lib.listRuns().filter((r) => r.acceptanceOf === started.id);
    expect(checkers).toHaveLength(1);
    expect(run.acceptance).toMatchObject({ state: "passed", rounds: 1 });
    const progress = run.progress.join("\n");
    expect(progress).toContain("Finish step failed: Fixed file — it exited 1");
    expect(progress).toContain("Finish steps failed (advisory): Fixed file");
    expect(run.progress.findIndex((p) => p.startsWith("Finish steps failed (advisory)"))).toBeLessThan(run.progress.findIndex((p) => p.startsWith("Acceptance checks handed to the checker")));
    expect(progress).not.toMatch(/Handed back|owner is needed|Fix round/);
    // Told once, at the end, as completed.
    expect(announceCodingAgent).toHaveBeenCalledTimes(1);
    expect(announceCodingAgent.mock.calls[0][0]).toMatchObject({ status: "completed" });
  });

  it("a passing round says so", async () => {
    installHarness(1);
    const started = await lib.startRun({ task: "build it", projectId: "site", source: "owner" });
    const run = await settledForGood(started.id);
    expect(run.status).toBe("completed");
    expect(run.finishSteps).toMatchObject({ verdict: "passed", steps: [expect.objectContaining({ result: "pass" })] });
    expect(run.progress.join("\n")).toContain("The finish steps passed");
    expect(stdinLog()).toHaveLength(1);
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
    expect(run.progress.join("\n")).not.toContain("Finish step");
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

  it("is merged home although a step failed: the steps never hold the work back", async () => {
    installHarness(Infinity, "echo x >> \"$PWD/work.txt\"; git add -A && git commit -qm work");
    const started = await lib.startRun({ task: "build it", directory: "alpha", source: "owner" });
    const run = await settledForGood(started.id);
    expect(run.status).toBe("completed");
    expect(run.finishSteps).toMatchObject({ verdict: "failed" });
    await vi.waitFor(() => expect(lib.getRun(started.id)?.worktree?.result?.kind).toBe("merged"), { timeout: 20_000 });
    expect(git(gitProject, "show", "main:work.txt")).toBe("x");
    expect(stdinLog()).toHaveLength(1);
  });

  it("keeps its copy while the steps run, and the owner's Stop then leaves its branch unmerged", async () => {
    plan.steps = [{ ...FIXED, command: `sleep 2; ${FIXED.command}` }, { ...FIXED, id: "custom-after", name: "After" }];
    installHarness(Infinity, "echo x >> \"$PWD/work.txt\"; git add -A && git commit -qm work");
    const started = await lib.startRun({ task: "build it", directory: "alpha", source: "owner" });
    await vi.waitFor(() => expect(lib.finishStepsRunning(started.id)).toBe(true), { timeout: 20_000, interval: 20 });
    await expect(lib.removeRunWorktreeFor(started.id)).rejects.toMatchObject({ kind: "busy" });
    lib.stopRun(started.id);
    const run = await settledForGood(started.id);
    expect(run.status).toBe("completed");
    await vi.waitFor(() => expect(lib.getRun(started.id)?.worktree?.result).toMatchObject({ kind: "unmerged", reason: "stopped" }), { timeout: 20_000 });
    // Its work is on its branch, not in the project.
    expect(() => git(gitProject, "show", "main:work.txt")).toThrow();
    expect(git(gitProject, "show", `${run.worktree!.branch}:work.txt`)).toBe("x");
  });
});

describe("a copy two runs share (a continuation)", () => {
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" } }).trim();

  it("is in use while the continuation's finish steps run: the first run's Remove copy is busy", async () => {
    const projects = path.join(base, "home", "Projects");
    const gitProject = path.join(projects, "alpha");
    fs.mkdirSync(gitProject, { recursive: true });
    fs.writeFileSync(path.join(gitProject, "README.md"), "# alpha\n");
    git(gitProject, "init", "--quiet", "-b", "main");
    git(gitProject, "add", "-A");
    git(gitProject, "commit", "--quiet", "-m", "first");
    writeConfig({ coding_agent_default_directory: projects });
    // Work left uncommitted: the first run's copy is kept when it settles.
    installHarness(Infinity, "echo x >> \"$PWD/draft.txt\"");
    plan.steps = [];
    const first = await lib.startRun({ task: "build it", directory: "alpha", source: "owner" });
    await settledForGood(first.id);
    await vi.waitFor(() => expect(lib.getRun(first.id)?.progress.join("\n")).toContain("not committed"), { timeout: 20_000 });
    expect(lib.getRun(first.id)?.worktree?.removed).toBe(false);
    plan.steps = [{ ...FIXED, command: `sleep 2; ${FIXED.command}` }];
    const next = await lib.startRun({ task: "carry on", resumeRunId: first.id, source: "owner" });
    expect(next.directory).toBe(lib.getRun(first.id)?.directory);
    await vi.waitFor(() => expect(lib.finishStepsRunning(next.id)).toBe(true), { timeout: 20_000, interval: 20 });
    await expect(lib.removeRunWorktreeFor(first.id)).rejects.toMatchObject({ kind: "busy" });
    expect(fs.existsSync(next.directory)).toBe(true);
    await settledForGood(next.id);
  });
});

describe("a step that prints one of the run's secrets", () => {
  const TOKEN = "finish-step-secret-0123456789";

  it("leaves no trace of the value in the record, the progress lines or the runs file", async () => {
    writeConfig({ coding_agent_inject_secrets: true });
    const secrets = await import("@/lib/project-secrets");
    secrets._resetSecretKeyCacheForTests();
    await secrets.setSecret({ name: "DEPLOY_TOKEN", value: TOKEN, scope: "@box", inject: true });
    // The harness has the secret in its environment and leaves it in a file; the step prints that file.
    installHarness(Infinity, 'printf "%s\\n" "$DEPLOY_TOKEN" > "$PWD/token.txt"');
    plan.steps = [{ ...FIXED, command: "cat token.txt; exit 1" }];
    const started = await lib.startRun({ task: "build it", projectId: "site", source: "owner" });
    const run = await settledForGood(started.id);

    expect(run.status).toBe("completed");
    expect(fs.readFileSync(path.join(projectDir, "token.txt"), "utf-8")).toContain(TOKEN);
    expect(run.finishSteps?.steps[0].output).toBe("<secret:DEPLOY_TOKEN>");
    expect(JSON.stringify(run)).not.toContain(TOKEN);
    expect(run.progress.join("\n")).not.toContain(TOKEN);
    expect(stdinLog().join("\n")).not.toContain(TOKEN);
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

    expect(run.status).toBe("completed");
    expect(fs.readFileSync(path.join(projectDir, "token.txt"), "utf-8")).toContain(TOKEN);
    expect(run.finishSteps?.steps[0].output).toBe("<secret:DEPLOY_TOKEN>");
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

  it("reads finishing — each step not run yet until its result lands — and completed once they end", async () => {
    plan.steps = [SLOW];
    installHarness();
    const started = await lib.startRun({ task: "build it", projectId: "site", source: "owner" });
    await stepsRunning(started.id);
    expect(lib.getRun(started.id)).toMatchObject({ status: "finishing", finishSteps: { steps: [{ id: "custom-fixed", result: "not_judged", reason: "not run yet" }] } });
    // On disk too: what a restart would find.
    const onDisk = JSON.parse(fs.readFileSync(path.join(root, "data", "coding-agent-runs.json"), "utf-8")) as Array<{ id: string; status: string }>;
    expect(onDisk.find((r) => r.id === started.id)?.status).toBe("finishing");
    const run = await settledForGood(started.id);
    expect(run.status).toBe("completed");
    expect(run.finishSteps?.steps[0]).toMatchObject({ result: "fail" });
  });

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

  it("holds no run slot: with one run allowed, the next run and the team gate get theirs while the steps run", async () => {
    writeConfig({ coding_agent_max_parallel_runs: 1 });
    plan.steps = [SLOW];
    installHarness();
    const started = await lib.startRun({ task: "build it", projectId: "site", source: "owner" });
    await stepsRunning(started.id);
    const team = { id: "team-finish", role: "worker" as const, taskId: null };
    expect(await lib.teamSpawnSlot(team)).toEqual({ ok: true });
    const other = path.join(root, "data", "code-projects", "other");
    fs.mkdirSync(other, { recursive: true });
    fs.writeFileSync(path.join(other, "project.json"), JSON.stringify({ projectId: "other", name: "other" }));
    const next = await lib.startOrQueueRun({ task: "the next one", projectId: "other", source: "owner" });
    expect(next.queued).toBe(false);
    await settledForGood(started.id);
    await vi.waitFor(() => expect(lib.getRun(next.run.id)?.status).toBe("completed"), { timeout: 25_000 });
  });

  it("hands its slot to a run queued before its steps began, while the steps still run", async () => {
    writeConfig({ coding_agent_max_parallel_runs: 1 });
    plan.steps = [{ ...FIXED, command: `sleep 10; ${FIXED.command}` }];
    installHarness(Infinity, "sleep 1");
    const started = await lib.startRun({ task: "build it", projectId: "site", source: "owner" });
    const other = path.join(root, "data", "code-projects", "other");
    fs.mkdirSync(other, { recursive: true });
    fs.writeFileSync(path.join(other, "project.json"), JSON.stringify({ projectId: "other", name: "other" }));
    const next = await lib.startOrQueueRun({ task: "the next one", projectId: "other", source: "owner" });
    expect(next.queued).toBe(true);
    await stepsRunning(started.id);
    await vi.waitFor(() => expect(lib.getRun(next.run.id)?.status).not.toBe("queued"), { timeout: 5_000, interval: 20 });
    expect(lib.getRun(started.id)?.status).toBe("finishing");
    await settledForGood(started.id);
    await vi.waitFor(() => expect(lib.getRun(next.run.id)?.status).toBe("completed"), { timeout: 25_000 });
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

  it("remembers the owner's Stop: the steps' results are kept, the run completes, and it is told about once", async () => {
    plan.steps = [{ ...SLOW, command: `touch step-started; ${SLOW.command}` }, { ...FIXED, id: "custom-after", name: "After" }];
    installHarness();
    const started = await lib.startRun({ task: "build it", projectId: "site", source: "owner" });
    await stepsRunning(started.id);
    // Its command has started: a Stop before that starts none (runFinishSteps).
    await vi.waitFor(() => expect(fs.existsSync(path.join(projectDir, "step-started"))).toBe(true), { timeout: 20_000, interval: 20 });
    lib.stopRun(started.id);
    const run = await settledForGood(started.id);
    expect(stdinLog()).toHaveLength(1);
    expect(run.status).toBe("completed");
    // The step that was running ran out; the one after it never started.
    expect(run.finishSteps?.steps.map((s) => [s.id, s.result, s.reason])).toEqual([
      ["custom-fixed", "fail", "it exited 1"],
      ["custom-after", "not_judged", "the owner stopped the run first"],
    ]);
    expect(announceCodingAgent).toHaveBeenCalledTimes(1);
  });
});

describe("a record a restart left finishing", () => {
  it("reconciles to completed, its steps not run yet not judged", async () => {
    installHarness();
    const started = await lib.startRun({ task: "build it", projectId: "site", source: "owner" });
    await settledForGood(started.id);
    const runsFile = path.join(root, "data", "coding-agent-runs.json");
    await lib._resetCodingAgentStateForTests();
    const runs = JSON.parse(fs.readFileSync(runsFile, "utf-8")) as Array<Record<string, unknown>>;
    // What the server left when it went mid-round: the first step done, the second still to run.
    fs.writeFileSync(runsFile, JSON.stringify(runs.map((r) => (r.id === started.id ? {
      ...r,
      status: "finishing",
      finishSteps: { verdict: "failed", checkedAt: 1, steps: [
        { id: "custom-fixed", name: "Fixed file", command: FIXED.command, result: "fail", reason: "it exited 1", durationMs: 5, output: "" },
        { id: "custom-after", name: "After", command: "true", result: "not_judged", reason: "not run yet", durationMs: 0, output: "" },
      ] },
    } : r))));
    await lib._resetCodingAgentStateForTests();
    vi.resetModules();
    lib = await import("@/lib/coding-agent");
    await lib.reconcileAfterRestart();
    const run = lib.getRun(started.id)!;
    expect(run.status).toBe("completed");
    expect(run.finishSteps?.steps.map((s) => [s.result, s.reason])).toEqual([
      ["fail", "it exited 1"],
      ["not_judged", "not run: the web server restarted while the finish steps ran"],
    ]);
  });

  it("parks it: acceptance checks its checker never started are marked unchecked, and it is told about once", async () => {
    installHarness();
    const started = await lib.startRun({ task: "build it", projectId: "site", source: "owner", acceptance: [{ text: "npm test passes", evidence: "test" }] });
    await settledForGood(started.id);
    const runsFile = path.join(root, "data", "coding-agent-runs.json");
    await lib._resetCodingAgentStateForTests();
    const runs = JSON.parse(fs.readFileSync(runsFile, "utf-8")) as Array<Record<string, unknown>>;
    // Cut off in its finish steps: its checker never started, so its list still reads ready.
    fs.writeFileSync(runsFile, JSON.stringify(runs
      .filter((r) => r.acceptanceOf !== started.id)
      .map((r) => (r.id === started.id ? {
        ...r,
        status: "finishing",
        acceptance: { ...(r.acceptance as Record<string, unknown>), state: "ready", rounds: 0, checkerRunId: null, checkedAt: null, results: [] },
        finishSteps: { verdict: "passed", checkedAt: 1, steps: [{ id: "custom-fixed", name: "Fixed file", command: FIXED.command, result: "not_judged", reason: "not run yet", durationMs: 0, output: "" }] },
      } : r))));
    await lib._resetCodingAgentStateForTests();
    announceCodingAgent.mockClear();
    vi.resetModules();
    lib = await import("@/lib/coding-agent");
    await lib.reconcileAfterRestart();
    await vi.waitFor(() => {
      const run = lib.getRun(started.id)!;
      expect(run.status).toBe("completed");
      expect(run.acceptance).toMatchObject({ state: "unchecked", note: expect.stringContaining("restarted while its finish steps ran") });
      expect(announceCodingAgent).toHaveBeenCalledTimes(1);
    }, { timeout: 20_000, interval: 50 });
    // No checker was made for it after the restart: unchecked is the answer.
    expect(lib.listRuns().filter((r) => r.acceptanceOf === started.id)).toHaveLength(0);
  });

  it("keeps the owner's Stop from before the restart: nothing is opened, its checks read stopped first", async () => {
    installHarness();
    const started = await lib.startRun({ task: "build it", projectId: "site", source: "owner", acceptance: [{ text: "npm test passes", evidence: "test" }] });
    await settledForGood(started.id);
    const runsFile = path.join(root, "data", "coding-agent-runs.json");
    await lib._resetCodingAgentStateForTests();
    const runs = JSON.parse(fs.readFileSync(runsFile, "utf-8")) as Array<Record<string, unknown>>;
    fs.writeFileSync(runsFile, JSON.stringify(runs
      .filter((r) => r.acceptanceOf !== started.id)
      .map((r) => (r.id === started.id ? {
        ...r,
        status: "finishing",
        progress: [...(r.progress as string[]), "Stop requested"],
        acceptance: { ...(r.acceptance as Record<string, unknown>), state: "ready", rounds: 0, checkerRunId: null, checkedAt: null, results: [] },
        finishSteps: { verdict: "passed", checkedAt: 1, steps: [{ id: "custom-fixed", name: "Fixed file", command: FIXED.command, result: "not_judged", reason: "not run yet", durationMs: 0, output: "" }] },
      } : r))));
    await lib._resetCodingAgentStateForTests();
    openPullRequest.mockClear();
    vi.resetModules();
    lib = await import("@/lib/coding-agent");
    await lib.reconcileAfterRestart();
    await vi.waitFor(() => expect(lib.getRun(started.id)?.acceptance).toMatchObject({ state: "unchecked", note: expect.stringContaining("stopped first") }), { timeout: 20_000, interval: 50 });
    expect(lib.getRun(started.id)?.status).toBe("completed");
    expect(openPullRequest).not.toHaveBeenCalled();
  });
});

describe("a run in a copy of its own that a restart cut off in its finish steps", () => {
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
    // Pull requests on: an auto-opened one is `opening` while the steps run.
    writeConfig({ coding_agent_default_directory: projects, coding_agent_auto_pr: true });
  });

  /** What the server left when it went mid-round: the run's work committed on its branch, its copy there, a step not run yet, its pull request still opening. */
  async function cutInFinishing(): Promise<string> {
    installHarness();
    const started = await lib.startRun({ task: "build it", directory: "alpha", source: "owner" });
    await settledForGood(started.id);
    await vi.waitFor(() => expect(lib.getRun(started.id)?.worktree?.removed).toBe(true), { timeout: 20_000 });
    const wt = lib.getRun(started.id)!.worktree!;
    git(gitProject, "worktree", "add", "-q", "-B", wt.branch, wt.path, wt.base);
    fs.writeFileSync(path.join(wt.path, "work.txt"), "x\n");
    git(wt.path, "add", "-A");
    git(wt.path, "commit", "-qm", "work");
    const runsFile = path.join(root, "data", "coding-agent-runs.json");
    await lib._resetCodingAgentStateForTests();
    const runs = JSON.parse(fs.readFileSync(runsFile, "utf-8")) as Array<Record<string, unknown>>;
    fs.writeFileSync(runsFile, JSON.stringify(runs.map((r) => (r.id === started.id ? {
      ...r,
      status: "finishing",
      worktree: { ...(r.worktree as Record<string, unknown>), removed: false, branchRemoved: false, result: null },
      pr: { ...(r.pr as Record<string, unknown>), phase: "opening", detail: null, endedAt: null },
      finishSteps: { verdict: "passed", checkedAt: 1, steps: [{ id: "custom-fixed", name: "Fixed file", command: FIXED.command, result: "not_judged", reason: "not run yet", durationMs: 0, output: "" }] },
    } : r))));
    await lib._resetCodingAgentStateForTests();
    announceCodingAgent.mockClear();
    openPullRequest.mockClear();
    vi.resetModules();
    lib = await import("@/lib/coding-agent");
    return started.id;
  }

  it("leaves the branch unmerged and opens no pull request: parked like a Stop, with its own reason, told about once", async () => {
    const id = await cutInFinishing();
    await lib.reconcileAfterRestart();
    // Settled unopened at boot, before the startup pull-request watch could look.
    expect(lib.getRun(id)?.pr).toMatchObject({ phase: "failed", detail: expect.stringContaining("web server restarted while the finish steps ran, so no pull request was opened") });
    await vi.waitFor(() => expect(lib.getRun(id)?.worktree).toMatchObject({ removed: true, result: { kind: "unmerged", reason: "stopped", detail: expect.stringContaining("web server restarted while its finish steps ran") } }), { timeout: 20_000, interval: 50 });
    const run = lib.getRun(id)!;
    expect(run.status).toBe("completed");
    expect(run.finishSteps?.steps[0]).toMatchObject({ result: "not_judged", reason: "not run: the web server restarted while the finish steps ran" });
    expect(openPullRequest).not.toHaveBeenCalled();
    expect(() => git(gitProject, "show", "main:work.txt")).toThrow();
    expect(git(gitProject, "show", `${run.worktree!.branch}:work.txt`)).toBe("x");
    expect(announceCodingAgent).toHaveBeenCalledTimes(1);
  });

  it("holds its copy until the cut-off scopes are known stopped: Remove copy is busy, and a Stop meanwhile is remembered", async () => {
    let confirm: (ok: boolean) => void = () => {};
    stopFinishStepScopes.mockImplementation(() => new Promise<boolean>((resolve) => { confirm = resolve; }));
    const id = await cutInFinishing();
    await lib.reconcileAfterRestart();
    await vi.waitFor(() => expect(stopFinishStepScopes).toHaveBeenCalledWith(id));
    expect(lib.getRun(id)?.status).toBe("completed");
    await expect(lib.removeRunWorktreeFor(id)).rejects.toMatchObject({ kind: "busy" });
    lib.stopRun(id);
    expect(lib.getRun(id)?.progress).toContain("Stop requested");
    expect(fs.existsSync(lib.getRun(id)!.worktree!.path)).toBe(true);
    confirm(true);
    await vi.waitFor(() => expect(lib.getRun(id)?.worktree).toMatchObject({ removed: true, result: { kind: "unmerged", detail: expect.stringContaining("stopped before it finished") } }), { timeout: 20_000, interval: 50 });
    expect(openPullRequest).not.toHaveBeenCalled();
    expect(() => git(gitProject, "show", "main:work.txt")).toThrow();
  });

  it("keeps and holds its copy when systemd cannot confirm the scopes stopped", async () => {
    stopFinishStepScopes.mockResolvedValue(false);
    const id = await cutInFinishing();
    await lib.reconcileAfterRestart();
    await vi.waitFor(() => expect(lib.getRun(id)?.worktree?.result).toMatchObject({ kind: "unmerged", detail: expect.stringContaining("web server restarted") }), { timeout: 20_000, interval: 50 });
    await expect(lib.removeRunWorktreeFor(id)).rejects.toMatchObject({ kind: "busy" });
    expect(lib.getRun(id)?.worktree?.removed).toBe(false);
    expect(fs.existsSync(lib.getRun(id)!.worktree!.path)).toBe(true);
    expect(() => git(gitProject, "show", "main:work.txt")).toThrow();
    expect(announceCodingAgent).toHaveBeenCalledTimes(1);
  });
});
