/**
 * The proof pack as the runner writes it, against a fake harness: every
 * finished run — a single run and a team's worker — leaves proof-pack.json
 * and proof-pack.md in its evidence folder, written by the box, with every
 * section present, missing or not applicable and a reason for each one that
 * is not present. A run a restart cut short gets its pack from its record.
 *
 * The harness is a bash script standing in for `claude-ds`, the pattern
 * coding-agent-finish-steps.test.ts uses; the finish-step plan is the one
 * thing substituted.
 */
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { execFileSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { saveEnv } from "@/tests/helpers/env";
import type { FinishStepPlan } from "@/lib/coding-finish-steps";
import type { ProofPack } from "@/lib/coding-proof-pack";

vi.setConfig({ testTimeout: 40_000, hookTimeout: 40_000 });

const announceCodingAgent = vi.hoisted(() => vi.fn(async (run: { status: string }) => { void run; }));
vi.mock("@/lib/coding-agent-notify", () => ({ announceCodingAgent, announceCodingRunToChat: vi.fn(async () => undefined), announceAnthropicLimit: vi.fn(async () => undefined) }));
vi.mock("@/lib/mem-available", () => ({ memAvailableMb: vi.fn(async () => 8000) }));
vi.mock("@/lib/project-icon", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/project-icon")>()),
  ensureProjectIcon: vi.fn(async () => ({ icon: "skipped", favicon: false })),
}));
// The run committed through its own shell: there is work for the finish steps to check.
// Its settle looks that commit up after the run reads settled: a test that needs the settle held there says so.
const commitLookup = vi.hoisted(() => ({ held: Promise.resolve() as Promise<unknown> }));
// Where the folder stands as a run begins, one of a start's last looks before its record is on the list: held the same way.
const startLookup = vi.hoisted(() => ({ held: Promise.resolve() as Promise<unknown>, looks: 0 }));
vi.mock("@/lib/coding-git", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/coding-git")>()),
  headCommitShort: vi.fn(async (directory: string) => {
    startLookup.looks += 1;
    await startLookup.held;
    return (await importOriginal<typeof import("@/lib/coding-git")>()).headCommitShort(directory);
  }),
  commitRunWork: vi.fn(async () => ({ committed: false, reason: "no_changes" })),
  newestCommitSince: vi.fn(async () => {
    await commitLookup.held;
    return "abc1234def5678";
  }),
}));
const openPullRequest = vi.hoisted(() => vi.fn(async () => ({ ok: false, detail: "no remote" })));
// A pull request body as GitHub holds it: what the box rewrites, per number.
const prBodies = vi.hoisted(() => new Map<number, string>());
const updatePullRequestBody = vi.hoisted(() => vi.fn(async (input: { directory: string; number: number; repo?: string; rewrite: (body: string) => string }) => {
  prBodies.set(input.number, input.rewrite(prBodies.get(input.number) ?? "Body."));
  return { ok: true as const };
}));
vi.mock("@/lib/coding-pr", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/coding-pr")>()),
  openPullRequest,
  updatePullRequestBody,
}));
vi.mock("@/lib/coding-run-unit", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/coding-run-unit")>()),
  stopFinishStepScopes: vi.fn(async () => true),
}));
const plan = vi.hoisted(() => ({ steps: [] as FinishStepPlan[] }));
vi.mock("@/lib/coding-finish-steps-run", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/coding-finish-steps-run")>()),
  projectFinishStepsPlan: vi.fn(async () => plan.steps),
  readFinishStepsSwitch: vi.fn(async () => true),
}));
// The public part as the pull request gets it: a test that needs its read to fail says so.
const publicRead = vi.hoisted(() => ({ reads: 0 }));
// The box's camera (src/lib/coding-proof-screens.ts): no browser here, only what it was asked.
// The run's copy is looked for while the camera is at work: the box removes it once the run is over.
const folderAtCapture = vi.hoisted(() => ({ there: false }));
const captureProofScreens = vi.hoisted(() => vi.fn(async (input: { runId: string; directory?: string }) => {
  folderAtCapture.there = fs.existsSync(input.directory ?? "");
  return { shots: [{ name: "proof-screen-1-desktop.png", page: "/", viewport: "desktop" as const }], reason: null };
}));
vi.mock("@/lib/coding-proof-screens", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/coding-proof-screens")>()),
  captureProofScreens,
}));

type Lib = typeof import("@/lib/coding-agent");

let lib: Lib;
let base: string;
let root: string;
let binDir: string;
let restore: () => void;

const INIT = '{"type":"system","subtype":"init","session_id":"sess-proof-1","model":"deepseek-v4-flash","permissionMode":"acceptEdits"}';
const RESULT = JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "Done.", num_turns: 1 });
const STEP: FinishStepPlan = { id: "custom-ok", name: "Ok", command: "echo fine", phase: "build", source: "custom", tool: null, enabled: true, detectedCommand: null };
/** The project's proof command: says something, and leaves one file to attach. */
const PROOF_COMMAND = 'echo proved here; echo data > "$CLAWBOX_PROOF_DIR/result.txt"';

/** A harness that reports success; `extra` is shell run in the run's folder first. */
function installHarness(extra = "true"): void {
  fs.writeFileSync(path.join(binDir, "claude"), "#!/usr/bin/env bash\nexit 0\n", { mode: 0o755 });
  fs.writeFileSync(path.join(binDir, "claude-ds"), [
    "#!/usr/bin/env bash",
    "head -n 1 > /dev/null",
    extra,
    `printf '%s\\n' '${INIT}' '${RESULT}'`,
    "exit 0",
  ].join("\n"), { mode: 0o755 });
}

function writeConfig(cfg: Record<string, unknown>): void {
  fs.writeFileSync(path.join(root, "data", "config.json"), JSON.stringify({ clawai_token: "claw_test_token", coding_agent_enabled: true, ...cfg }), "utf-8");
}

function evidenceDir(runId: string): string {
  return path.join(root, "data", "coding-agent-artifacts", runId);
}

/** The box's own copy of a run's pack, beside the run records: the one it reads back. */
function boxPackFile(runId: string): string {
  return path.join(root, "data", "coding-agent-proof-packs", `${runId}.json`);
}

function readPack(runId: string): ProofPack | null {
  try {
    return JSON.parse(fs.readFileSync(path.join(evidenceDir(runId), "proof-pack.json"), "utf-8")) as ProofPack;
  } catch {
    return null;
  }
}

/** The run's complete pack, once the box has written it. */
async function completePack(runId: string): Promise<ProofPack> {
  await vi.waitFor(() => expect(readPack(runId)?.complete).toBe(true), { timeout: 30_000, interval: 50 });
  return readPack(runId)!;
}

/** Every section is present, missing or not applicable — and says why when it is not present. */
function expectEverySectionAccountedFor(pack: ProofPack): void {
  for (const key of ["finishSteps", "acceptance", "diff", "screens", "custom"] as const) {
    const section = pack[key];
    expect(["present", "missing", "not_applicable"]).toContain(section.status);
    if (section.status !== "present") expect(section.reason, `${key} says why it is ${section.status}`).toMatch(/\S/);
  }
}

beforeEach(async () => {
  restore = saveEnv("HOME", "CLAWBOX_ROOT", "USER", "LOGNAME", "PATH", "SESSION_SECRET", "CLAWBOX_MCP_TOKEN", "OPENCLAW_HOME");
  base = fs.mkdtempSync(path.join(os.tmpdir(), "coding-proof-"));
  const home = path.join(base, "home");
  root = path.join(home, "clawbox");
  binDir = path.join(home, ".local", "bin");
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(path.join(root, "data"), { recursive: true });
  process.env.HOME = home;
  process.env.CLAWBOX_ROOT = root;
  process.env.SESSION_SECRET = "the-web-servers-secret";
  process.env.CLAWBOX_MCP_TOKEN = "the-mcp-bearer-token-value";
  writeConfig({ coding_agent_project_proof_pack: { site: { command: PROOF_COMMAND } } });
  plan.steps = [STEP];
  openPullRequest.mockClear();
  updatePullRequestBody.mockClear();
  prBodies.clear();
  publicRead.reads = 0;
  captureProofScreens.mockClear();
  commitLookup.held = Promise.resolve();
  startLookup.held = Promise.resolve();
  startLookup.looks = 0;
  vi.resetModules();
  lib = await import("@/lib/coding-agent");
  const projectDir = path.join(root, "data", "code-projects", "site");
  fs.mkdirSync(projectDir, { recursive: true });
  fs.writeFileSync(path.join(projectDir, "project.json"), JSON.stringify({ projectId: "site", name: "site" }));
});

afterEach(async () => {
  await lib._resetCodingAgentStateForTests();
  restore();
  announceCodingAgent.mockClear();
  fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

describe("a single run", () => {
  it("leaves proof-pack.json and proof-pack.md in its evidence folder, complete once its chain is over", async () => {
    installHarness("echo hi > \"$PWD/page.html\"");
    const started = await lib.startRun({ task: "build it", projectId: "site", source: "owner" });
    const pack = await completePack(started.id);

    expect(pack).toMatchObject({ version: 1, runId: started.id, complete: true, reason: null, pr: null });
    expectEverySectionAccountedFor(pack);
    // The evidence folder's is an export: the box's own copy is beside the run records.
    expect(JSON.parse(fs.readFileSync(boxPackFile(started.id), "utf-8"))).toEqual(pack);
    // The finish steps the box ran, off the run's record.
    expect(pack.finishSteps).toMatchObject({ status: "present", verdict: "passed", steps: [expect.objectContaining({ id: "custom-ok", result: "pass", output: "fine" })] });
    // A code project is no git repository: the diff says so.
    expect(pack.diff).toMatchObject({ status: "missing", reason: expect.stringContaining("not known") });
    // The project's proof command ran once, in the run's folder, and its file is attached.
    expect(pack.custom).toMatchObject({ status: "present", command: PROOF_COMMAND, exitCode: 0, output: "proved here", files: ["proof-file-result.txt"] });
    expect(fs.readFileSync(path.join(evidenceDir(started.id), "proof-file-result.txt"), "utf-8")).toBe("data\n");
    const md = fs.readFileSync(path.join(evidenceDir(started.id), "proof-pack.md"), "utf-8");
    expect(md).toContain(`# Proof pack — ${started.id}`);
    expect(md).toContain("## Custom proof — present");
    // Listed with the run's other evidence.
    const { listArtifacts } = await import("@/lib/coding-agent-artifacts");
    expect(listArtifacts(started.id).map((a) => a.name)).toEqual(expect.arrayContaining(["proof-pack.json", "proof-pack.md", "proof-file-result.txt"]));
  });

  it("keeps the box's own copies from every run by name, before the first pack makes their folder (CodeRabbit 4990274480)", () => {
    const folder = path.dirname(boxPackFile("run-00000000"));
    expect(fs.existsSync(folder)).toBe(false);
    expect(lib.denyRulesCover(lib.fileDenyRules(), folder)).toBe(true);
  });

  it("in a git project, names the files and commits it made from where it started", async () => {
    const projects = path.join(base, "home", "Projects");
    const repo = path.join(projects, "alpha");
    fs.mkdirSync(repo, { recursive: true });
    fs.writeFileSync(path.join(repo, "README.md"), "# alpha\n");
    const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" } });
    git("init", "--quiet", "-b", "main");
    git("add", "-A");
    git("commit", "--quiet", "-m", "first");
    writeConfig({ coding_agent_default_directory: projects });
    installHarness("printf 'a\\nb\\n' > \"$PWD/work.txt\"; git add -A && git -c user.name=t -c user.email=t@example.com commit -qm 'add work'");
    const started = await lib.startRun({ task: "build it", directory: "alpha", source: "owner" });
    const pack = await completePack(started.id);
    expectEverySectionAccountedFor(pack);
    expect(pack.diff).toMatchObject({ status: "present", files: [{ path: "work.txt", added: 2, removed: 0 }], totals: { files: 1, added: 2, removed: 0, commits: 1 }, commits: [expect.objectContaining({ subject: "add work" })] });
    // Not a file anyone looks at on a screen: no screenshots to take.
    expect(pack.screens).toMatchObject({ status: "not_applicable", reason: "no file the run changed shows on a screen" });
    expect(pack.custom).toMatchObject({ status: "not_applicable", reason: "the project set no proof command" });
  });
});

describe("the proof command's output", () => {
  it("is scrubbed of every value the run held, its MCP servers' credentials too, after its settle dropped them (CodeRabbit 4992854880)", async () => {
    const BOARD_TOKEN = "fixture-board-token-0123456789";
    // The box's OpenClaw config with the project's server in it, read where this module finds it.
    process.env.OPENCLAW_HOME = path.join(base, "home", ".openclaw");
    fs.mkdirSync(process.env.OPENCLAW_HOME, { recursive: true });
    fs.writeFileSync(path.join(process.env.OPENCLAW_HOME, "openclaw.json"), JSON.stringify({ mcp: { servers: { board: { command: "node", args: ["board.js"], env: { BOARD_TOKEN } } } } }), { mode: 0o600 });
    vi.resetModules();
    lib = await import("@/lib/coding-agent");
    // The project's own file holds the value; its proof command prints it.
    fs.writeFileSync(path.join(root, "data", "code-projects", "site", "board.env"), `${BOARD_TOKEN}\n`);
    writeConfig({ coding_agent_mcp_servers: { site: ["board"] }, coding_agent_project_proof_pack: { site: { command: "cat board.env" } } });
    installHarness();
    const started = await lib.startRun({ task: "build it", projectId: "site", source: "owner" });
    const pack = await completePack(started.id);
    expect(pack.custom).toMatchObject({ status: "present", exitCode: 0, output: "<secret:board.BOARD_TOKEN>" });
    expect(fs.readFileSync(boxPackFile(started.id), "utf-8")).not.toContain(BOARD_TOKEN);
    expect(fs.readFileSync(path.join(evidenceDir(started.id), "proof-pack.md"), "utf-8")).not.toContain(BOARD_TOKEN);
  });
});

describe("a run carried on in place (CodeRabbit 5011668350)", () => {
  const sq = (text: string) => `'${text.replace(/'/g, "'\\''")}'`;

  /** A harness whose first spawn runs `first` and ends failed with `lines`; every later spawn succeeds. */
  function installTwoStretches(first: string, lines: readonly string[]): void {
    fs.writeFileSync(path.join(binDir, "claude"), "#!/usr/bin/env bash\nexit 0\n", { mode: 0o755 });
    fs.writeFileSync(path.join(binDir, "claude-ds"), [
      "#!/usr/bin/env bash",
      "head -n 1 > /dev/null",
      `counter=${sq(path.join(base, "counter"))}`,
      'n=$(cat "$counter" 2>/dev/null || echo 0); n=$((n+1)); echo "$n" > "$counter"',
      'if [ -n "${CLAUDE_DS_ANTHROPIC_CREDENTIAL_FILE:-}" ]; then rm -f "$CLAUDE_DS_ANTHROPIC_CREDENTIAL_FILE"; fi',
      `if [ "$n" = 1 ]; then ${first}; printf '%s\\n' ${lines.map(sq).join(" ")}; exit 1; fi`,
      `printf '%s\\n' ${sq(INIT)} ${sq(RESULT)}`,
      "exit 0",
    ].join("\n"), { mode: 0o755 });
  }

  it("after an account switch, scrubs the first account's token from its proof command's output", async () => {
    const KEY_A = "sk-ant-api03-account-A-work-000000000000";
    const KEY_B = "sk-ant-api03-account-B-personal-111111111";
    const LIMIT_LINE = "You've hit your session limit · resets 10:50pm";
    fs.writeFileSync(path.join(root, "data", ".session-secret"), "9d".repeat(32), { mode: 0o600 });
    writeConfig({ clawai_tier: "pro", coding_agent_provider: "anthropic", coding_agent_project_proof_pack: { site: { command: "cat key.txt" } } });
    const pool = await import("@/lib/anthropic-accounts");
    await pool.addApiKeyAccount({ label: "Work", key: KEY_A });
    await pool.addApiKeyAccount({ label: "Personal", key: KEY_B });
    // The first stretch leaves the token it was handed in the project, then its account is at its limit.
    installTwoStretches(`printf '%s\\n' ${sq(KEY_A)} > "$PWD/key.txt"`, [
      INIT,
      JSON.stringify({ type: "assistant", error: "rate_limit", message: { model: "<synthetic>", content: [{ type: "text", text: LIMIT_LINE }] } }),
      JSON.stringify({ type: "result", subtype: "success", is_error: true, result: LIMIT_LINE, num_turns: 1 }),
    ]);
    try {
      const started = await lib.startRun({ task: "build it", projectId: "site", source: "owner", provider: "anthropic" });
      const pack = await completePack(started.id);
      expect(lib.getRun(started.id)?.accountSwitches).toHaveLength(1);
      expect(pack.custom).toMatchObject({ status: "present", exitCode: 0, output: "<secret:ANTHROPIC_ACCOUNT>" });
      expect(fs.readFileSync(boxPackFile(started.id), "utf-8")).not.toContain(KEY_A);
    } finally {
      pool._resetAnthropicAccountsForTests();
      (await import("@/lib/anthropic-swap"))._resetAnthropicSwapForTests();
    }
  });

  it("after a carry-on past the context window, scrubs a dated value whose day ended before it", async () => {
    const TOKEN = "dated-deploy-token-0123456789";
    const FIELD_400 = "API Error: 400 This model's maximum context length is 1048576 tokens. However, you requested 1049351 tokens (1017351 in the messages, 32000 in the completion). Please reduce the length of the messages or completion.";
    writeConfig({ coding_agent_inject_secrets: true, coding_agent_project_proof_pack: { site: { command: "cat token.txt" } } });
    const secrets = await import("@/lib/project-secrets");
    secrets._resetSecretKeyCacheForTests();
    await secrets.importSecret({ name: "DEPLOY_TOKEN", value: TOKEN, scope: "@box", source: "hermes", expiresAt: new Date(Date.now() + 6_000).toISOString() });
    await secrets.setSecretInject({ name: "DEPLOY_TOKEN", scope: "@box", inject: true });
    // The first stretch leaves the value in the project and outlives its date; the carry-on is not handed it.
    installTwoStretches('printf "%s\\n" "$DEPLOY_TOKEN" > "$PWD/token.txt"; sleep 7', [INIT, JSON.stringify({ type: "result", subtype: "success", is_error: true, result: FIELD_400, num_turns: 3 })]);
    const started = await lib.startRun({ task: "build it", projectId: "site", source: "owner" });
    const pack = await completePack(started.id);
    expect(lib.getRun(started.id)?.contextRecoveries).toBe(1);
    expect(fs.readFileSync(path.join(root, "data", "code-projects", "site", "token.txt"), "utf-8")).toContain(TOKEN);
    expect(pack.custom).toMatchObject({ status: "present", exitCode: 0, output: "<secret:DEPLOY_TOKEN>" });
    expect(fs.readFileSync(boxPackFile(started.id), "utf-8")).not.toContain(TOKEN);
  });
});

describe("screenshots", () => {
  /** A git project `alpha` in the owner's project folder, with one commit. */
  function gitProject(cfg: Record<string, unknown> = {}): void {
    const projects = path.join(base, "home", "Projects");
    const repo = path.join(projects, "alpha");
    fs.mkdirSync(repo, { recursive: true });
    fs.writeFileSync(path.join(repo, "README.md"), "# alpha\n");
    const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" } });
    git("init", "--quiet", "-b", "main");
    git("add", "-A");
    git("commit", "--quiet", "-m", "first");
    writeConfig({ coding_agent_default_directory: projects, ...cfg });
  }
  const COMMIT_PAGE = "echo '<h1>hi</h1>' > \"$PWD/index.html\"; git add -A && git -c user.name=t -c user.email=t@example.com commit -qm 'add page'";

  it("asks the box's camera for the pages a change to the interface touched, in the finish steps' sandbox at low priority", async () => {
    gitProject();
    installHarness(COMMIT_PAGE);
    const started = await lib.startRun({ task: "build it", directory: "alpha", source: "owner" });
    const pack = await completePack(started.id);
    expectEverySectionAccountedFor(pack);
    // Once, at the end of the run's chain — not at its settle as well.
    expect(captureProofScreens).toHaveBeenCalledTimes(1);
    const input = captureProofScreens.mock.calls[0][0] as unknown as Record<string, unknown>;
    expect(input).toMatchObject({
      runId: started.id,
      changedFiles: ["index.html"],
      previewScript: lib.previewScriptPath(),
      sandbox: { bin: expect.any(String), args: expect.any(Array), env: expect.objectContaining({ CI: "1" }) },
      prefix: expect.any(Array),
      deadlineMs: expect.any(Number),
    });
    expect(input.previewScript).toMatch(/scripts[\\/]clawbox-preview\.mjs$/);
    expect(folderAtCapture.there).toBe(true);
    // Bounded: the camera's own deadline is the pack's.
    expect(input.deadlineMs).toBeLessThanOrEqual(3 * 60_000);
    expect(pack.screens).toMatchObject({ status: "present", reason: null, shots: [{ name: "proof-screen-1-desktop.png", page: "/", viewport: "desktop" }] });
  });

  it("are not taken where the project switched them off, and the pack says so", async () => {
    gitProject({ coding_agent_project_proof_pack: { alpha: { screens: false } } });
    installHarness(COMMIT_PAGE);
    const started = await lib.startRun({ task: "build it", directory: "alpha", source: "owner" });
    const pack = await completePack(started.id);
    expectEverySectionAccountedFor(pack);
    expect(captureProofScreens).not.toHaveBeenCalled();
    expect(pack.screens).toMatchObject({ status: "not_applicable", reason: "screenshots are switched off for this project", shots: [] });
  });

  it("are not taken for a change no screen shows, and the pack says so", async () => {
    gitProject();
    installHarness("printf 'a\\n' > \"$PWD/work.txt\"; git add -A && git -c user.name=t -c user.email=t@example.com commit -qm 'add work'");
    const started = await lib.startRun({ task: "build it", directory: "alpha", source: "owner" });
    const pack = await completePack(started.id);
    expect(captureProofScreens).not.toHaveBeenCalled();
    expect(pack.screens).toMatchObject({ status: "not_applicable", reason: "no file the run changed shows on a screen" });
  });
});

describe("a team's worker", () => {
  it("leaves its complete pack at its settle, before its team is woken: no finish steps of its own", async () => {
    installHarness("echo hi > \"$PWD/part.txt\"");
    const started = await lib.startRun({ task: "do t1", projectId: "site", source: "owner", team: { id: "team-abc12345", role: "worker", taskId: "t1" } });
    const settled = await lib.waitForRun(started.id, 30_000);
    expect(settled?.status).toBe("completed");
    // Written before the wake: there the moment a waiter hears the run finished.
    const pack = readPack(started.id)!;
    expect(pack).toMatchObject({ runId: started.id, complete: true });
    expectEverySectionAccountedFor(pack);
    expect(pack.finishSteps).toMatchObject({ status: "not_applicable", reason: expect.stringContaining("team") });
    expect(pack.custom).toMatchObject({ status: "present", exitCode: 0, output: "proved here", files: ["proof-file-result.txt"] });
    expect(fs.existsSync(path.join(evidenceDir(started.id), "proof-pack.md"))).toBe(true);
  });
});

describe("the owner's Clear", () => {
  it("keeps a run whose pack is being written, and takes it — evidence and the box's copy — once written (CodeRabbit 4990274469)", async () => {
    const projectDir = path.join(root, "data", "code-projects", "site");
    // The proof command waits for the test: the chain's pack is being written meanwhile.
    writeConfig({ coding_agent_project_proof_pack: { site: { command: "touch .proof-started; while [ ! -e .proof-go ]; do sleep 0.05; done; echo proved here" } } });
    installHarness();
    const started = await lib.startRun({ task: "build it", projectId: "site", source: "owner" });
    try {
      await vi.waitFor(() => expect(fs.existsSync(path.join(projectDir, ".proof-started"))).toBe(true), { timeout: 30_000, interval: 50 });
      expect(lib.getRun(started.id)?.status).toBe("completed");
      expect(lib.clearFinishedRuns()).toBe(0);
      expect(lib.getRun(started.id)).not.toBeNull();
      expect(fs.existsSync(evidenceDir(started.id))).toBe(true);
    } finally {
      fs.writeFileSync(path.join(projectDir, ".proof-go"), "");
    }
    expect((await completePack(started.id)).custom).toMatchObject({ status: "present", output: "proved here" });
    // Written: the next Clear takes it, and nothing makes its folder again.
    await vi.waitFor(() => expect(lib.clearFinishedRuns()).toBe(1), { timeout: 10_000, interval: 50 });
    expect(fs.existsSync(evidenceDir(started.id))).toBe(false);
    expect(fs.existsSync(boxPackFile(started.id))).toBe(false);
  });

  it("keeps a run that reads settled while its settle has still to write its pack (CodeRabbit 4990274469)", async () => {
    let release = (): void => undefined;
    commitLookup.held = new Promise<void>((resolve) => { release = resolve; });
    installHarness();
    const started = await lib.startRun({ task: "build it", projectId: "site", source: "owner" });
    try {
      await vi.waitFor(() => expect(lib.getRun(started.id)?.status).toBe("completed"), { timeout: 30_000, interval: 50 });
      expect(lib.clearFinishedRuns()).toBe(0);
      expect(lib.getRun(started.id)).not.toBeNull();
    } finally {
      release();
    }
    await completePack(started.id);
    await vi.waitFor(() => expect(lib.clearFinishedRuns()).toBe(1), { timeout: 10_000, interval: 50 });
    expect(fs.existsSync(evidenceDir(started.id))).toBe(false);
    expect(fs.existsSync(boxPackFile(started.id))).toBe(false);
  });

  it("keeps a run whose pack the boot hook's copy of this module is writing from a Clear in a route's copy (CodeRabbit 4990274469)", async () => {
    installHarness();
    const started = await lib.startRun({ task: "build it", projectId: "site", source: "owner" });
    const done = await completePack(started.id);
    await lib._resetCodingAgentStateForTests();
    // What the box had written when it went: the settle's pack, the chain not over.
    fs.writeFileSync(boxPackFile(started.id), JSON.stringify({ ...done, complete: false, reason: "the run's chain is still going" }));
    fs.rmSync(path.join(evidenceDir(started.id), "proof-pack.json"));
    await lib._resetCodingAgentStateForTests();
    // The boot hook and the routes load separate copies of this module in one
    // process (process-store.ts): the boot hook's copy, whose pack write waits for the test…
    let gathering = false;
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => { release = resolve; });
    vi.resetModules();
    vi.doMock("@/lib/coding-proof-pack-run", async (importOriginal) => {
      const real = await importOriginal<typeof import("@/lib/coding-proof-pack-run")>();
      return {
        ...real,
        collectProofPack: async (...args: Parameters<typeof real.collectProofPack>) => {
          gathering = true;
          await held;
          return real.collectProofPack(...args);
        },
      };
    });
    let boot: Lib;
    try {
      boot = await import("@/lib/coding-agent");
    } finally {
      vi.doUnmock("@/lib/coding-proof-pack-run");
    }
    // …and a route's.
    vi.resetModules();
    lib = await import("@/lib/coding-agent");
    expect(lib).not.toBe(boot);
    try {
      await boot.reconcileAfterRestart();
      await vi.waitFor(() => expect(gathering).toBe(true), { timeout: 10_000, interval: 50 });
      expect(lib.clearFinishedRuns()).toBe(0);
      expect(lib.getRun(started.id)).not.toBeNull();
    } finally {
      release();
    }
    await completePack(started.id);
    // Written: the route's next Clear takes it, and nothing makes its folder again.
    await vi.waitFor(() => expect(lib.clearFinishedRuns()).toBe(1), { timeout: 10_000, interval: 50 });
    expect(fs.existsSync(evidenceDir(started.id))).toBe(false);
    expect(fs.existsSync(boxPackFile(started.id))).toBe(false);
  });
});

describe("the folder a run's proof is being taken in (TASK-3883)", () => {
  /** The run `build it` in the project's own folder, its proof command waiting there for `letGo`. */
  async function runTakingProof(): Promise<{ id: string; projectDir: string; letGo: () => void }> {
    const projectDir = path.join(root, "data", "code-projects", "site");
    writeConfig({ coding_agent_project_proof_pack: { site: { command: "touch .proof-started; while [ ! -e .proof-go ]; do sleep 0.05; done; echo proved here" } } });
    installHarness();
    const { id } = await lib.startRun({ task: "build it", projectId: "site", source: "owner" });
    return { id, projectDir, letGo: () => fs.writeFileSync(path.join(projectDir, ".proof-go"), "") };
  }
  const proofStarted = (projectDir: string) => vi.waitFor(() => expect(fs.existsSync(path.join(projectDir, ".proof-started"))).toBe(true), { timeout: 30_000, interval: 50 });

  it("takes no other run, a review round of the same run included, and is not removed until the proof is taken", async () => {
    const { id, projectDir, letGo } = await runTakingProof();
    const { liveRunsInProject } = await import("@/lib/coding-project-delete");
    const inUse = () => liveRunsInProject({ folder: "site", kind: "codeProject", directory: projectDir, real: projectDir }).map((r) => r.id);
    try {
      await proofStarted(projectDir);
      expect(lib.getRun(id)?.status).toBe("completed");
      const busy = { kind: "busy", message: expect.stringContaining(`still collecting the proof of coding run ${id}`) };
      await expect(lib.startRun({ task: "something else", projectId: "site", source: "owner" })).rejects.toMatchObject(busy);
      await expect(lib.startRun({ task: "fix the review", resumeRunId: id, reviewLoopOf: id, reviewRound: 1, source: "owner" })).rejects.toMatchObject(busy);
      expect(inUse()).toEqual([id]);
    } finally {
      letGo();
    }
    expect((await completePack(id)).custom).toMatchObject({ status: "present", output: "proved here" });
    await vi.waitFor(() => expect(inUse()).toEqual([]), { timeout: 10_000, interval: 50 });
    expect((await lib.startRun({ task: "something else", projectId: "site", source: "owner" })).status).toBe("running");
  });

  it("takes no continuation of the run once the wait for its settle runs out", async () => {
    const { id, projectDir, letGo } = await runTakingProof();
    try {
      await proofStarted(projectDir);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const asked = [
        lib.startRun({ task: "carry on", resumeRunId: id, source: "owner" }),
        lib.resumeRun(id),
      ].map((start) => start.then((run) => run.status, (err: { kind?: string }) => err.kind));
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      vi.useRealTimers();
      expect(await Promise.all(asked)).toEqual(["busy", "busy"]);
      expect(lib.listRuns().map((r) => r.id)).toEqual([id]);
    } finally {
      vi.useRealTimers();
      letGo();
    }
    await completePack(id);
  });

  it("takes no run whose start looked at the folder before the proof began", async () => {
    let settle = (): void => undefined;
    commitLookup.held = new Promise<void>((resolve) => { settle = resolve; });
    let start = (): void => undefined;
    const { id, projectDir, letGo } = await runTakingProof();
    try {
      await vi.waitFor(() => expect(lib.getRun(id)?.status).toBe("completed"), { timeout: 30_000, interval: 50 });
      // The folder is free: the next start passes its check, and is held short of its record…
      startLookup.held = new Promise<void>((resolve) => { start = resolve; });
      const looks = startLookup.looks;
      const other = lib.startRun({ task: "something else", projectId: "site", source: "owner" }).then((run) => run.status, (err: { kind?: string }) => err.kind);
      await vi.waitFor(() => expect(startLookup.looks).toBe(looks + 1), { timeout: 10_000, interval: 50 });
      // …while the first run's chain goes on to its proof command.
      settle();
      await proofStarted(projectDir);
      start();
      expect(await other).toBe("busy");
      expect(lib.listRuns().map((r) => r.id)).toEqual([id]);
    } finally {
      settle();
      start();
      letGo();
    }
    await completePack(id);
  });
});

describe("a paused run the owner stops", () => {
  it("gets its complete pack at the Stop, without the proof command or screenshots", async () => {
    installHarness();
    const started = await lib.startRun({ task: "build it", projectId: "site", source: "owner" });
    await completePack(started.id);
    await lib._resetCodingAgentStateForTests();
    const runsFile = path.join(root, "data", "coding-agent-runs.json");
    const runs = JSON.parse(fs.readFileSync(runsFile, "utf-8")) as Array<Record<string, unknown>>;
    // What a pause leaves: no pack (finishRun skips it for a pause).
    fs.writeFileSync(runsFile, JSON.stringify(runs.map((r) => (r.id === started.id ? { ...r, status: "paused", pauseReason: "paused by the owner" } : r))));
    fs.rmSync(path.join(evidenceDir(started.id), "proof-pack.json"));
    fs.rmSync(path.join(evidenceDir(started.id), "proof-pack.md"));
    for (const name of fs.readdirSync(evidenceDir(started.id))) if (name.startsWith("proof-file-")) fs.rmSync(path.join(evidenceDir(started.id), name));
    await lib._resetCodingAgentStateForTests();
    vi.resetModules();
    lib = await import("@/lib/coding-agent");
    expect(lib.stopRun(started.id).status).toBe("stopped");
    const pack = await completePack(started.id);
    expectEverySectionAccountedFor(pack);
    expect(pack.custom).toMatchObject({ status: "not_applicable", reason: "the owner stopped the run" });
    expect(fs.readdirSync(evidenceDir(started.id)).filter((n) => n.startsWith("proof-file-"))).toEqual([]);
  });
});

describe("a paused run the owner resumes, whose project server's credential no longer resolves", () => {
  const BOARD_TOKEN = "fixture-board-token-0123456789";
  const PRINT_IT = { coding_agent_project_proof_pack: { site: { command: "cat board.env; echo proved here" } } };

  beforeEach(async () => {
    // The box's OpenClaw config with the project's server in it, read where this module finds it; a project file holds its value.
    process.env.OPENCLAW_HOME = path.join(base, "home", ".openclaw");
    fs.mkdirSync(process.env.OPENCLAW_HOME, { recursive: true });
    fs.writeFileSync(path.join(process.env.OPENCLAW_HOME, "openclaw.json"), JSON.stringify({ mcp: { servers: { board: { command: "node", args: ["board.js"], env: { BOARD_TOKEN } } } } }), { mode: 0o600 });
    fs.writeFileSync(path.join(root, "data", "code-projects", "site", "board.env"), `${BOARD_TOKEN}\n`);
    vi.resetModules();
    lib = await import("@/lib/coding-agent");
  });

  /** How many spawns the run named `name` has had. */
  const spawnsOf = (name: string): number => Number(fs.readFileSync(path.join(base, `${name}-spawns`), "utf-8").trim() || 0);

  /** Pause the run once its spawn `n` is working. */
  async function pauseAt(id: string, name: string, n: number): Promise<void> {
    await vi.waitFor(() => expect(spawnsOf(name)).toBe(n), { timeout: 15_000, interval: 50 });
    lib.pauseRun(id);
    await vi.waitFor(() => expect(lib.getRun(id)?.status).toBe("paused"), { timeout: 15_000, interval: 50 });
    await vi.waitFor(() => expect(lib.runChainOpen(id)).toBe(false), { timeout: 15_000, interval: 50 });
  }

  /** A run paused in its first spawn (`server`: handed the project server's credential); its spawns up to `working` work until paused, the next one finishes. */
  async function pausedRun(name: string, server: boolean, working = 1): Promise<string> {
    writeConfig({ ...(server ? { coding_agent_mcp_servers: { site: ["board"] } } : {}), ...PRINT_IT });
    const spawns = JSON.stringify(path.join(base, `${name}-spawns`));
    installHarness(`n=$(( $(cat ${spawns} 2>/dev/null || echo 0) + 1 )); echo $n > ${spawns}; if [ $n -le ${working} ]; then printf '%s\\n' '${INIT}'; sleep 30; fi`);
    const started = await lib.startRun({ task: "build it", projectId: "site", source: "owner" });
    await pauseAt(started.id, name, 1);
    return started.id;
  }

  it("in the same process, scrubs the value it was handed before the Pause from its proof command's output (CodeRabbit review 6451400010, outside the diff)", async () => {
    const id = await pausedRun("one", true);
    writeConfig(PRINT_IT);
    await lib.resumeRun(id);
    const pack = await completePack(id);
    expect(pack.custom).toMatchObject({ status: "present", exitCode: 0, output: "<secret:board.BOARD_TOKEN>\nproved here" });
    for (const file of [boxPackFile(id), path.join(evidenceDir(id), "proof-pack.md")]) expect(fs.readFileSync(file, "utf-8")).not.toContain(BOARD_TOKEN);
  });

  it("after a restart, runs no proof command when it held secret values before the Pause, and one that held none takes its proof (CodeRabbit 5010298807)", async () => {
    const plainId = await pausedRun("plain", false);
    const heldId = await pausedRun("held", true);
    await lib._resetCodingAgentStateForTests();
    vi.resetModules();
    lib = await import("@/lib/coding-agent");
    await lib.reconcileAfterRestart();
    writeConfig(PRINT_IT);
    await lib.resumeRun(heldId);
    const held = await completePack(heldId);
    expectEverySectionAccountedFor(held);
    expect(held.custom).toMatchObject({ status: "missing", reason: "not taken: the web server restarted while the run was working" });
    for (const file of [boxPackFile(heldId), path.join(evidenceDir(heldId), "proof-pack.md")]) expect(fs.readFileSync(file, "utf-8")).not.toContain(BOARD_TOKEN);
    expect(fs.readdirSync(evidenceDir(heldId)).filter((n) => n.startsWith("proof-file-"))).toEqual([]);
    await lib.resumeRun(plainId);
    expect((await completePack(plainId)).custom).toMatchObject({ status: "present", exitCode: 0, output: expect.stringContaining("proved here") });
  });

  it("after a restart, runs no proof command when an earlier Pause held secret values and the last one held none", async () => {
    const id = await pausedRun("twice", true, 2);
    // Off the project from here: the next stretch holds no secret value at its Pause.
    writeConfig(PRINT_IT);
    await lib.resumeRun(id);
    await pauseAt(id, "twice", 2);
    await lib._resetCodingAgentStateForTests();
    vi.resetModules();
    lib = await import("@/lib/coding-agent");
    await lib.reconcileAfterRestart();
    await lib.resumeRun(id);
    const pack = await completePack(id);
    expect(pack.custom).toMatchObject({ status: "missing", reason: "not taken: the web server restarted while the run was working" });
    for (const file of [boxPackFile(id), path.join(evidenceDir(id), "proof-pack.md")]) expect(fs.readFileSync(file, "utf-8")).not.toContain(BOARD_TOKEN);
  });
});

describe("a run the owner pauses as it finishes", () => {
  it("gets its complete pack once its chain is over, without the proof command or screenshots (CodeRabbit 4992854879)", async () => {
    // The harness's result is in, and its process is still going when the Pause comes.
    installHarness();
    fs.writeFileSync(path.join(binDir, "claude-ds"), ["#!/usr/bin/env bash", "head -n 1 > /dev/null", "echo hi > \"$PWD/page.html\"", `printf '%s\\n' '${INIT}' '${RESULT}'`, "sleep 30", "exit 0"].join("\n"), { mode: 0o755 });
    const started = await lib.startRun({ task: "build it", projectId: "site", source: "owner" });
    await vi.waitFor(() => expect(lib.getRun(started.id)?.summary).toBe("Done."), { timeout: 15_000, interval: 50 });
    lib.pauseRun(started.id);
    await vi.waitFor(() => expect(lib.getRun(started.id)?.status).toBe("completed"), { timeout: 15_000, interval: 50 });
    await vi.waitFor(() => expect(lib.runChainOpen(started.id)).toBe(false), { timeout: 30_000, interval: 50 });
    const pack = readPack(started.id)!;
    expect(pack).toMatchObject({ complete: true, reason: null });
    expectEverySectionAccountedFor(pack);
    expect(pack.custom).toMatchObject({ status: "not_applicable", reason: "the owner pressed Pause as the run finished" });
    expect(pack.finishSteps).toMatchObject({ status: "not_applicable", reason: "the owner pressed Pause as the run finished" });
    expect(captureProofScreens).not.toHaveBeenCalled();
    expect(fs.readdirSync(evidenceDir(started.id)).filter((n) => n.startsWith("proof-file-"))).toEqual([]);
    expect(JSON.parse(fs.readFileSync(boxPackFile(started.id), "utf-8"))).toEqual(pack);
  });

  it("keeps its own reason when the result was a failure: the Pause raced no finish", async () => {
    const failed = JSON.stringify({ type: "result", subtype: "success", is_error: true, result: "It did not work.", num_turns: 1 });
    installHarness();
    fs.writeFileSync(path.join(binDir, "claude-ds"), ["#!/usr/bin/env bash", "head -n 1 > /dev/null", `printf '%s\\n' '${INIT}' '${failed}'`, "sleep 30", "exit 0"].join("\n"), { mode: 0o755 });
    const started = await lib.startRun({ task: "build it", projectId: "site", source: "owner" });
    await vi.waitFor(() => expect(lib.getRun(started.id)?.summary).toBe("It did not work."), { timeout: 15_000, interval: 50 });
    lib.pauseRun(started.id);
    await vi.waitFor(() => expect(lib.getRun(started.id)?.status).toBe("failed"), { timeout: 15_000, interval: 50 });
    await vi.waitFor(() => expect(lib.runChainOpen(started.id)).toBe(false), { timeout: 30_000, interval: 50 });
    const pack = readPack(started.id)!;
    expect(pack).toMatchObject({ complete: true, reason: null });
    expect(pack.custom).toMatchObject({ status: "not_applicable", reason: "taken only for a run that completed; this one ended failed" });
    expect(pack.finishSteps).toMatchObject({ status: "not_applicable", reason: "finish steps run only for a run that completed; this one ended failed" });
  });
});

describe("a run a restart cut short in its finish steps", () => {
  it("gets its pack from its record: the proof command is not run, and says why", async () => {
    installHarness();
    const started = await lib.startRun({ task: "build it", projectId: "site", source: "owner" });
    await completePack(started.id);
    const runsFile = path.join(root, "data", "coding-agent-runs.json");
    await lib._resetCodingAgentStateForTests();
    const runs = JSON.parse(fs.readFileSync(runsFile, "utf-8")) as Array<Record<string, unknown>>;
    fs.writeFileSync(runsFile, JSON.stringify(runs.map((r) => (r.id === started.id ? {
      ...r,
      status: "finishing",
      finishSteps: { verdict: "passed", checkedAt: 1, steps: [{ ...STEP, result: "not_judged", reason: "not run yet", durationMs: 0, output: "" }] },
    } : r))));
    fs.rmSync(path.join(evidenceDir(started.id), "proof-pack.json"));
    await lib._resetCodingAgentStateForTests();
    vi.resetModules();
    lib = await import("@/lib/coding-agent");
    await lib.reconcileAfterRestart();
    const pack = await completePack(started.id);
    expectEverySectionAccountedFor(pack);
    expect(pack.finishSteps.steps).toEqual([expect.objectContaining({ result: "not_judged", reason: "not run: the web server restarted while the finish steps ran" })]);
    expect(pack.custom).toMatchObject({ status: "missing", reason: expect.stringContaining("web server restarted") });
  });

  it("completes a pack a restart left not complete", async () => {
    installHarness();
    const started = await lib.startRun({ task: "build it", projectId: "site", source: "owner" });
    const done = await completePack(started.id);
    await lib._resetCodingAgentStateForTests();
    // What the box had written when it went: the settle's pack, the chain not over.
    // Its own copy says so, whatever became of the export.
    fs.writeFileSync(boxPackFile(started.id), JSON.stringify({ ...done, complete: false, reason: "the run's chain is still going" }));
    fs.rmSync(path.join(evidenceDir(started.id), "proof-pack.json"));
    await lib._resetCodingAgentStateForTests();
    vi.resetModules();
    lib = await import("@/lib/coding-agent");
    await lib.reconcileAfterRestart();
    const pack = await completePack(started.id);
    expectEverySectionAccountedFor(pack);
    expect(pack.custom).toMatchObject({ status: "missing", reason: expect.stringContaining("before the run's chain was over") });
  });

  /** A run whose draft round was asked for when the server went, then the restart: its boot sweep carries the chain on from the record. */
  async function restartWithDraftAsked(opts: { packKept: boolean }): Promise<{ id: string; done: ProofPack }> {
    installHarness();
    const started = await lib.startRun({ task: "build it", projectId: "site", source: "owner" });
    const done = await completePack(started.id);
    await lib._resetCodingAgentStateForTests();
    const runsFile = path.join(root, "data", "coding-agent-runs.json");
    const runs = JSON.parse(fs.readFileSync(runsFile, "utf-8")) as Array<Record<string, unknown>>;
    fs.writeFileSync(runsFile, JSON.stringify(runs.map((r) => (r.id === started.id ? {
      ...r,
      acceptance: { minFiles: 1, given: false, checks: [], state: "drafting", results: [], rounds: 0, fixRounds: 0, drafts: 1, outside: [], checkerRunId: null, checkedAt: null, note: null, chain: { runId: started.id, review: "skipped" }, checkout: null, draftTurn: "pending" },
    } : r))));
    if (!opts.packKept) {
      fs.rmSync(boxPackFile(started.id), { force: true });
      fs.rmSync(path.join(evidenceDir(started.id), "proof-pack.json"));
    }
    await lib._resetCodingAgentStateForTests();
    vi.resetModules();
    lib = await import("@/lib/coding-agent");
    await lib.reconcileAfterRestart();
    return { id: started.id, done };
  }

  it("runs no proof command for a chain that goes on after a restart: the secrets its output was scrubbed with went with it (CodeRabbit 4990274474)", async () => {
    const { id } = await restartWithDraftAsked({ packKept: false });
    const pack = await completePack(id);
    expectEverySectionAccountedFor(pack);
    expect(pack.custom).toMatchObject({ status: "missing", reason: "not taken: the web server restarted before the run's chain was over" });
  });

  it("leaves a chain's complete pack as it stands when a later end of that chain finds its secrets gone (CodeRabbit 4990274474)", async () => {
    const { id, done } = await restartWithDraftAsked({ packKept: true });
    await vi.waitFor(() => expect(lib.getRun(id)?.acceptance?.state).toBe("unchecked"), { timeout: 10_000, interval: 50 });
    await vi.waitFor(() => expect(lib.runChainOpen(id)).toBe(false), { timeout: 30_000, interval: 50 });
    expect(JSON.parse(fs.readFileSync(boxPackFile(id), "utf-8"))).toEqual(done);
    expect(done.custom).toMatchObject({ status: "present", output: "proved here" });
  });

  /** A run with a pull request and a multi-folder run's two, its pack left not complete by a restart; then the restart. */
  async function restartWithPullRequests(cfg: Record<string, unknown> = {}, opts: { publicReadFails?: boolean; ownUrl?: string | null } = {}): Promise<string> {
    installHarness();
    const started = await lib.startRun({ task: "build it", projectId: "site", source: "owner" });
    const done = await completePack(started.id);
    await lib._resetCodingAgentStateForTests();
    const runsFile = path.join(root, "data", "coding-agent-runs.json");
    const runs = JSON.parse(fs.readFileSync(runsFile, "utf-8")) as Array<Record<string, unknown>>;
    const gone = path.join(base, "gone");
    const folder = (name: string, number: number) => ({ name, path: path.join(gone, name), branch: `clawbox/${name}`, base: "main", project: path.join(base, name), removed: true, pr: { number, url: `https://github.com/o/${name}/pull/${number}` } });
    fs.writeFileSync(runsFile, JSON.stringify(runs.map((r) => (r.id === started.id ? {
      ...r,
      pr: { phase: "merged", number: 7, url: opts.ownUrl === undefined ? "https://github.com/o/site/pull/7" : opts.ownUrl, branch: "clawbox/site", base: "main", startedAt: 1, endedAt: 2 },
      multiFolder: { project: path.join(base, "home"), folders: [folder("api", 11), folder("web", 12)] },
    } : r))));
    fs.writeFileSync(boxPackFile(started.id), JSON.stringify({ ...done, complete: false, reason: "the run's chain is still going" }));
    fs.rmSync(path.join(evidenceDir(started.id), "proof-pack.json"));
    for (const n of [7, 11, 12]) prBodies.set(n, `Body.\n\n<!-- clawbox:proof-pack -->\nstill being completed\n<!-- /clawbox:proof-pack -->`);
    writeConfig(cfg);
    await lib._resetCodingAgentStateForTests();
    vi.resetModules();
    if (opts.publicReadFails) {
      vi.doMock("@/lib/coding-proof-pack-run", async (importOriginal) => ({
        ...(await importOriginal<typeof import("@/lib/coding-proof-pack-run")>()),
        publicProofSections: async () => {
          publicRead.reads += 1;
          return [];
        },
      }));
    }
    try {
      lib = await import("@/lib/coding-agent");
    } finally {
      vi.doUnmock("@/lib/coding-proof-pack-run");
    }
    await lib.reconcileAfterRestart();
    await completePack(started.id);
    return started.id;
  }

  it("puts the pack it completes on the run's pull request, and on each repository's of a multi-folder run", async () => {
    const id = await restartWithPullRequests();
    await vi.waitFor(() => expect(updatePullRequestBody.mock.calls.map((c) => c[0].number).sort()).toEqual([11, 12, 7]), { timeout: 10_000, interval: 50 });
    for (const n of [7, 11, 12]) {
      expect(prBodies.get(n), `PR #${n}`).toContain(`Proof pack** of coding run \`${id}\`, written by the box`);
      expect(prBodies.get(n)).not.toContain("still being completed");
    }
  });

  it("edits each pull request in the repository and under the number its record's URL names, and none whose record has no URL (CodeRabbit review 6453025852)", async () => {
    await restartWithPullRequests();
    await vi.waitFor(() => expect(updatePullRequestBody).toHaveBeenCalledTimes(3), { timeout: 10_000, interval: 50 });
    expect(updatePullRequestBody.mock.calls.map((c) => [c[0].number, c[0].repo]).sort()).toEqual([[11, "github.com/o/api"], [12, "github.com/o/web"], [7, "github.com/o/site"]]);
    await lib._resetCodingAgentStateForTests();
    updatePullRequestBody.mockClear();
    await restartWithPullRequests({}, { ownUrl: null });
    await vi.waitFor(() => expect(updatePullRequestBody).toHaveBeenCalledTimes(2), { timeout: 10_000, interval: 50 });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(updatePullRequestBody.mock.calls.map((c) => c[0].number).sort()).toEqual([11, 12]);
    expect(prBodies.get(7)).toContain("still being completed");
  });

  it("takes the block out only under none: a public part that could not be read leaves the one the pull requests have", async () => {
    await restartWithPullRequests({}, { publicReadFails: true });
    // The sweep's refresh read the public part (and got nothing); it must not touch the bodies.
    await vi.waitFor(() => expect(publicRead.reads).toBeGreaterThan(0), { timeout: 10_000, interval: 50 });
    await new Promise((resolve) => setTimeout(resolve, 200));
    for (const n of [7, 11, 12]) expect(prBodies.get(n), `PR #${n}`).toContain("still being completed");
    await lib._resetCodingAgentStateForTests();
    updatePullRequestBody.mockClear();
    await restartWithPullRequests({ coding_agent_project_proof_pack: { site: { publish: "none" } } });
    await vi.waitFor(() => expect(updatePullRequestBody).toHaveBeenCalledTimes(3), { timeout: 10_000, interval: 50 });
    for (const n of [7, 11, 12]) expect(prBodies.get(n), `PR #${n}`).toBe("Body.");
  });
});

describe("a run the server restarted under after it settled, before its first pack was written", () => {
  it("gets its pack after the restart, while a settled run from before proof packs gains none, nor a pull request edit (CodeRabbit 5008677427)", async () => {
    const runsFile = path.join(root, "data", "coding-agent-runs.json");
    let release = (): void => undefined;
    commitLookup.held = new Promise<void>((resolve) => { release = resolve; });
    installHarness();
    const started = await lib.startRun({ task: "build it", projectId: "site", source: "owner" });
    // What the disk holds when the server goes: the run settled, its settle still to write its pack.
    let left: Array<Record<string, unknown>> = [];
    try {
      await vi.waitFor(() => {
        left = JSON.parse(fs.readFileSync(runsFile, "utf-8")) as Array<Record<string, unknown>>;
        expect(left.find((r) => r.id === started.id)?.status).toBe("completed");
      }, { timeout: 30_000, interval: 50 });
      expect(fs.existsSync(boxPackFile(started.id))).toBe(false);
    } finally {
      release();
    }
    await completePack(started.id);
    await lib._resetCodingAgentStateForTests();
    // The restart came first: none of what this process wrote after it is there.
    fs.rmSync(boxPackFile(started.id));
    for (const file of ["proof-pack.json", "proof-pack.md"]) fs.rmSync(path.join(evidenceDir(started.id), file));
    // Beside it, a run that settled before proof packs existed, with a pull request.
    const { proofPending: _mark, ...settled } = left.find((r) => r.id === started.id)!;
    const older = { ...settled, id: "run-older001", pr: { phase: "merged", number: 9, url: "https://github.com/o/site/pull/9", branch: "clawbox/older", base: "main", startedAt: 1, endedAt: 2 } };
    fs.writeFileSync(runsFile, JSON.stringify([older, ...left]));
    prBodies.set(9, "Body.");
    vi.resetModules();
    lib = await import("@/lib/coding-agent");
    await lib.reconcileAfterRestart();
    const pack = await completePack(started.id);
    expectEverySectionAccountedFor(pack);
    expect(pack.custom).toMatchObject({ status: "missing", reason: "not taken: the web server restarted before the run's chain was over" });
    expect(lib.getRun(started.id)?.proofPending).toBeUndefined();
    // The sweep passed the older run first: no pack, no edit.
    expect(readPack(older.id)).toBeNull();
    expect(fs.existsSync(boxPackFile(older.id))).toBe(false);
    expect(updatePullRequestBody.mock.calls.filter(([input]) => input.number === 9)).toEqual([]);
    expect(prBodies.get(9)).toBe("Body.");
  });
});

describe("a run the server restarted under after its pack's box copy was written, before its exports", () => {
  const exportFile = (runId: string, name: string): string => path.join(evidenceDir(runId), name);

  it("gets its exports from that copy, its proof kept, while an unmarked run with a complete box copy is left as it is (CodeRabbit 5008677427)", async () => {
    installHarness("echo hi > \"$PWD/part.txt\"");
    const started = await lib.startRun({ task: "do t1", projectId: "site", source: "owner", team: { id: "team-abc12345", role: "worker", taskId: "t1" } });
    const done = await completePack(started.id);
    await lib._resetCodingAgentStateForTests();
    const runsFile = path.join(root, "data", "coding-agent-runs.json");
    const left = JSON.parse(fs.readFileSync(runsFile, "utf-8")) as Array<Record<string, unknown>>;
    const box = JSON.parse(fs.readFileSync(boxPackFile(started.id), "utf-8")) as ProofPack;
    // What the disk holds when the server goes: the box copy complete, the mark still set, no export.
    for (const file of ["proof-pack.json", "proof-pack.md"]) fs.rmSync(exportFile(started.id, file));
    const { proofPending: _mark, ...settled } = left.find((r) => r.id === started.id)!;
    // Beside it, an unmarked run whose box copy is complete and whose exports are gone, with a pull request.
    const unmarked = { ...settled, id: "run-unmark01", pr: { phase: "merged", number: 9, url: "https://github.com/o/site/pull/9", branch: "clawbox/unmarked", base: "main", startedAt: 1, endedAt: 2 } };
    const unmarkedBox = JSON.stringify({ ...done, runId: unmarked.id });
    fs.writeFileSync(boxPackFile(unmarked.id), unmarkedBox);
    fs.writeFileSync(runsFile, JSON.stringify([unmarked, ...left.map((r) => (r.id === started.id ? { ...settled, proofPending: true } : r))]));
    prBodies.set(9, "Body.");
    vi.resetModules();
    lib = await import("@/lib/coding-agent");
    await lib.reconcileAfterRestart();
    const pack = await completePack(started.id);
    expect(pack).toEqual(box);
    expect(fs.readFileSync(exportFile(started.id, "proof-pack.md"), "utf-8")).toContain(started.id);
    expect(pack.custom).toMatchObject({ status: "present", output: "proved here" });
    expect(JSON.parse(fs.readFileSync(boxPackFile(started.id), "utf-8"))).toEqual(box);
    expect(lib.getRun(started.id)?.proofPending).toBeUndefined();
    // The sweep passed the unmarked run first: no export, its box copy as it was, no edit.
    for (const file of ["proof-pack.json", "proof-pack.md"]) expect(fs.existsSync(exportFile(unmarked.id, file))).toBe(false);
    expect(fs.readFileSync(boxPackFile(unmarked.id), "utf-8")).toBe(unmarkedBox);
    expect(updatePullRequestBody.mock.calls.filter(([input]) => input.number === 9)).toEqual([]);
    expect(prBodies.get(9)).toBe("Body.");
  });

  it("is marked again for a single run's complete pack, whose settle's not-complete pack cleared the mark (CodeRabbit 5008677427)", async () => {
    // The proof command outlasts the runs file's flush: the clear is on disk before the complete pack is written.
    writeConfig({ coding_agent_project_proof_pack: { site: { command: `sleep 2; ${PROOF_COMMAND}` } } });
    installHarness();
    await lib._resetCodingAgentStateForTests();
    vi.resetModules();
    vi.doMock("@/lib/coding-proof-pack-run", async (importOriginal) => {
      const real = await importOriginal<typeof import("@/lib/coding-proof-pack-run")>();
      return {
        ...real,
        // The server goes after the complete pack's box copy, before its exports.
        writeProofPack: (pack: ProofPack) => {
          const written = real.writeProofPack(pack);
          if (!pack.complete) return written;
          for (const file of ["proof-pack.json", "proof-pack.md"]) fs.rmSync(exportFile(pack.runId, file), { force: true });
          return false;
        },
      };
    });
    try {
      lib = await import("@/lib/coding-agent");
    } finally {
      vi.doUnmock("@/lib/coding-proof-pack-run");
    }
    const started = await lib.startRun({ task: "build it", projectId: "site", source: "owner" });
    await vi.waitFor(() => expect(JSON.parse(fs.readFileSync(boxPackFile(started.id), "utf-8")).complete).toBe(true), { timeout: 30_000, interval: 50 });
    await vi.waitFor(() => expect(lib.runChainOpen(started.id)).toBe(false), { timeout: 10_000, interval: 50 });
    const box = JSON.parse(fs.readFileSync(boxPackFile(started.id), "utf-8")) as ProofPack;
    await lib._resetCodingAgentStateForTests();
    expect(readPack(started.id)).toBeNull();
    vi.resetModules();
    lib = await import("@/lib/coding-agent");
    await lib.reconcileAfterRestart();
    const pack = await completePack(started.id);
    expect(pack).toEqual(box);
    expect(pack.custom).toMatchObject({ status: "present", output: "proved here" });
    expect(lib.getRun(started.id)?.proofPending).toBeUndefined();
  });
});

describe("a run the server restarted under before its pull request's proof refresh", () => {
  it("keeps its mark until that refresh was tried, and the sweep after the restart refreshes the pull request (CodeRabbit 5010298812)", async () => {
    const projectDir = path.join(root, "data", "code-projects", "site");
    fs.writeFileSync(path.join(projectDir, "index.html"), "<p>hi</p>\n");
    for (const args of [["init", "-q", "-b", "main"], ["config", "user.email", "t@example.com"], ["config", "user.name", "T"], ["add", "-A"], ["commit", "-qm", "first"]]) execFileSync("git", args, { cwd: projectDir });
    writeConfig({ coding_agent_auto_pr: true, coding_agent_project_proof_pack: { site: { command: PROOF_COMMAND } } });
    openPullRequest.mockResolvedValueOnce({ ok: true, number: 7, url: "https://github.com/o/site/pull/7" } as never);
    const runsFile = path.join(root, "data", "coding-agent-runs.json");
    // What the disk holds as the complete pack's refresh starts: the server may go right then.
    let atRefresh: string | null = null;
    const plain = updatePullRequestBody.getMockImplementation()!;
    updatePullRequestBody.mockImplementation(async (input) => {
      const body = input.rewrite(prBodies.get(input.number) ?? "Body.");
      if (body.includes("Proof pack**") && !body.includes("still being completed")) atRefresh ??= fs.readFileSync(runsFile, "utf-8");
      prBodies.set(input.number, body);
      return { ok: true as const };
    });
    installHarness("echo hi > \"$PWD/page.html\"; git add -A && git -c user.name=t -c user.email=t@example.com commit -qm work");
    const started = await lib.startRun({ task: "build it", projectId: "site", source: "owner" });
    try {
      expect((await completePack(started.id)).custom).toMatchObject({ status: "present", output: "proved here" });
      await vi.waitFor(() => expect(atRefresh).not.toBeNull(), { timeout: 30_000, interval: 50 });
      await vi.waitFor(() => expect(lib.runChainOpen(started.id)).toBe(false), { timeout: 30_000, interval: 50 });
    } finally {
      updatePullRequestBody.mockImplementation(plain);
    }
    expect((JSON.parse(atRefresh!) as Array<Record<string, unknown>>).find((r) => r.id === started.id)).toMatchObject({ proofPending: true, pr: expect.objectContaining({ number: 7 }) });
    // Tried: the mark is gone.
    expect(lib.getRun(started.id)?.proofPending).toBeUndefined();
    // The restart came then: the pull request still has the part marked not complete.
    await lib._resetCodingAgentStateForTests();
    fs.writeFileSync(runsFile, atRefresh!);
    prBodies.set(7, "Body.\n\n<!-- clawbox:proof-pack -->\nstill being completed\n<!-- /clawbox:proof-pack -->");
    updatePullRequestBody.mockClear();
    await lib._resetCodingAgentStateForTests();
    vi.resetModules();
    lib = await import("@/lib/coding-agent");
    expect(lib.getRun(started.id)?.proofPending).toBe(true);
    await lib.reconcileAfterRestart();
    await vi.waitFor(() => expect(lib.getRun(started.id)?.proofPending).toBeUndefined(), { timeout: 10_000, interval: 50 });
    expect(updatePullRequestBody.mock.calls.map(([input]) => input.number)).toEqual([7]);
    expect(prBodies.get(7)).toContain(`Proof pack** of coding run \`${started.id}\`, written by the box`);
    expect(prBodies.get(7)).not.toContain("still being completed");
  });
});

describe("a folder project and a code project of the same name", () => {
  it("never runs the code project's proof command in the folder project's runs (CodeRabbit 5008677408)", async () => {
    installHarness("echo hi > \"$PWD/page.html\"");
    // The code project's command was saved while it was the only "site" (beforeEach)…
    fs.mkdirSync(path.join(base, "home", "Projects", "site"), { recursive: true });
    // …and a folder project has the name too: that row is neither's now.
    const inFolder = await lib.startRun({ task: "build it", directory: "site", source: "owner" });
    expect((await completePack(inFolder.id)).custom).toMatchObject({ status: "not_applicable", reason: "the project set no proof command" });
    // Saved for the code project, the command is the code project's alone.
    const store = await import("@/lib/coding-proof-pack-run");
    await store.setProjectProofPack({ kind: "codeProject", name: "site", shared: true }, { command: PROOF_COMMAND });
    const inCode = await lib.startRun({ task: "build it", projectId: "site", source: "owner" });
    expect((await completePack(inCode.id)).custom).toMatchObject({ status: "present", output: "proved here" });
    const again = await lib.startRun({ task: "build it", directory: "site", source: "owner" });
    expect((await completePack(again.id)).custom).toMatchObject({ status: "not_applicable", reason: "the project set no proof command" });
  });
});

describe("a folder run's proof pack settings, bound to the project it started in (CodeRabbit review 6455603284)", () => {
  /** What the project that holds the project folder has set, once the folder is moved up to its parent: not this run's choice. */
  const OTHER_COMMAND = 'echo the other project; echo x > "$CLAWBOX_PROOF_DIR/other.txt"';
  const PR_BLOCK = "Body.\n\n<!-- clawbox:proof-pack -->\nstill being completed\n<!-- /clawbox:proof-pack -->";
  /** What the detailed publish setting adds: a line per finish step. */
  const DETAILED_LINE = "  - Ok: passed";
  let projects: string;
  let home: string;
  let logged: MockInstance<typeof console.error>;

  /** The owner's settings: the project folder, the row of `alpha` (in it) and the row of `Projects` (the folder that holds it), each with a proof command and the detailed publish setting. */
  const settings = (folder: string): Record<string, unknown> => ({
    coding_agent_default_directory: folder,
    coding_agent_project_proof_pack: {
      "folder:alpha": { command: PROOF_COMMAND, publish: "detailed" },
      "folder:Projects": { command: OTHER_COMMAND, publish: "detailed" },
    },
  });

  beforeEach(() => {
    home = path.join(base, "home");
    projects = path.join(home, "Projects");
    fs.mkdirSync(path.join(projects, "alpha"), { recursive: true });
    logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    logged.mockRestore();
  });

  /** A run in `alpha` (or `directory`) that stays alive until `release()`: the owner can move the project folder meanwhile. */
  async function liveRun(opts: { resume?: string; directory?: string } = {}): Promise<{ id: string; release: () => void }> {
    const gate = path.join(base, `gate-${opts.resume ?? opts.directory ?? "first"}`);
    installHarness(`while [ ! -f "${gate}" ]; do sleep 0.05; done`);
    const started = opts.resume
      ? await lib.startRun({ task: "again", resumeRunId: opts.resume, source: "owner" })
      : await lib.startRun({ task: "build it", directory: opts.directory ?? "alpha", source: "owner" });
    return { id: started.id, release: () => fs.writeFileSync(gate, "go") };
  }

  /** The text the box logged about a run's proof pack. */
  const loggedLines = (): string[] => logged.mock.calls.map((c) => c.map(String).join(" ")).filter((line) => line.includes("proof pack uses the default settings"));

  /** A finished run in `alpha`, on a pull request, its pack left not complete by a restart; then the restart, whose sweep refreshes the pull request's block. */
  async function restartedOnPullRequest(opts: { moveRoot?: boolean; forget?: boolean }): Promise<string> {
    writeConfig(settings(projects));
    const { id, release } = await liveRun();
    release();
    const done = await completePack(id);
    await lib._resetCodingAgentStateForTests();
    const runsFile = path.join(root, "data", "coding-agent-runs.json");
    const runs = JSON.parse(fs.readFileSync(runsFile, "utf-8")) as Array<Record<string, unknown>>;
    fs.writeFileSync(runsFile, JSON.stringify(runs.map((r) => {
      if (r.id !== id) return r;
      // A record from before the project was kept has no folderProject.
      const { folderProject: _kept, ...older } = r;
      return { ...(opts.forget ? older : r), pr: { phase: "merged", number: 7, url: "https://github.com/o/alpha/pull/7", branch: "clawbox/alpha", base: "main", startedAt: 1, endedAt: 2 } };
    })));
    fs.writeFileSync(boxPackFile(id), JSON.stringify({ ...done, complete: false, reason: "the run's chain is still going" }));
    fs.rmSync(path.join(evidenceDir(id), "proof-pack.json"));
    prBodies.set(7, PR_BLOCK);
    if (opts.moveRoot) writeConfig(settings(home));
    await lib._resetCodingAgentStateForTests();
    vi.resetModules();
    lib = await import("@/lib/coding-agent");
    await lib.reconcileAfterRestart();
    await completePack(id);
    await vi.waitFor(() => expect(prBodies.get(7)).not.toContain("still being completed"), { timeout: 10_000, interval: 50 });
    return id;
  }

  it("runs its own project's command and publishes as its own project says while the project folder is where it started", async () => {
    writeConfig(settings(projects));
    const { id, release } = await liveRun();
    expect(lib.getRun(id)?.folderProject).toBe(fs.realpathSync(path.join(projects, "alpha")));
    release();
    expect((await completePack(id)).custom).toMatchObject({ status: "present", command: PROOF_COMMAND, output: "proved here" });
    expect(fs.existsSync(path.join(evidenceDir(id), "proof-file-other.txt"))).toBe(false);
    expect(await lib.proofProjectFor(lib.getRun(id)!)).toMatchObject({ kind: "folder", name: "alpha" });
    expect(loggedLines()).toEqual([]);
    // Its pull request's block, after a restart, is the detailed one its project set.
    await restartedOnPullRequest({});
    expect(prBodies.get(7)).toContain(DETAILED_LINE);
  });

  it("uses neither the command nor the publish setting of another project when the owner moves the project folder to an ancestor while it works", async () => {
    writeConfig(settings(projects));
    const { id, release } = await liveRun();
    // The ancestor holds `Projects`, a project of that name with a command and a broad publish setting of its own.
    writeConfig(settings(home));
    release();
    const pack = await completePack(id);
    expect(pack.custom).toMatchObject({ status: "not_applicable", reason: "the project set no proof command" });
    expect(fs.existsSync(path.join(evidenceDir(id), "proof-file-other.txt"))).toBe(false);
    expect(JSON.stringify(pack)).not.toContain("the other project");
    // Not the project it started in either: that one no longer holds its folder. Defaults, and the log says why.
    expect(await lib.proofProjectFor(lib.getRun(id)!)).toBeNull();
    expect(loggedLines().some((line) => line.includes(id) && line.includes('its project "alpha" no longer leads to the folder it started in'))).toBe(true);
  });

  it("publishes its pull request's block as the default summary, not as another project says, after the project folder moved", async () => {
    await restartedOnPullRequest({ moveRoot: true });
    expect(prBodies.get(7)).toContain("Proof pack** of coding run");
    expect(prBodies.get(7)).not.toContain(DETAILED_LINE);
  });

  it("keeps the project of the run it continues, not the one its folder sits in under a project folder moved since", async () => {
    writeConfig(settings(projects));
    const first = await liveRun();
    first.release();
    await completePack(first.id);
    await vi.waitFor(() => expect(lib.runChainOpen(first.id)).toBe(false), { timeout: 30_000, interval: 50 });
    // The owner moves the project folder up, and continues the run: `Projects` is the first folder on its path now.
    writeConfig(settings(home));
    const again = await liveRun({ resume: first.id });
    expect(lib.getRun(again.id)?.folderProject).toBe(fs.realpathSync(path.join(projects, "alpha")));
    again.release();
    const pack = await completePack(again.id);
    expect(pack.custom).toMatchObject({ status: "not_applicable", reason: "the project set no proof command" });
    expect(fs.existsSync(path.join(evidenceDir(again.id), "proof-file-other.txt"))).toBe(false);
  });

  it("is not another project of the same name that the moved project folder leads to: a project called like the folder that holds it", async () => {
    // `Projects` is a project of the project folder `Projects`; with the folder moved up to its parent, that name leads to the old project folder.
    fs.mkdirSync(path.join(projects, "Projects"), { recursive: true });
    const rows = { "folder:Projects": { command: OTHER_COMMAND, publish: "detailed" } };
    writeConfig({ coding_agent_default_directory: projects, coding_agent_project_proof_pack: rows });
    const first = await liveRun({ directory: "Projects" });
    writeConfig({ coding_agent_default_directory: home, coding_agent_project_proof_pack: rows });
    first.release();
    const pack = await completePack(first.id);
    expect(pack.custom).toMatchObject({ status: "not_applicable", reason: "the project set no proof command" });
    expect(fs.existsSync(path.join(evidenceDir(first.id), "proof-file-other.txt"))).toBe(false);
    expect(await lib.proofProjectFor(lib.getRun(first.id)!)).toBeNull();
    // Where it started, the same project's own command runs.
    writeConfig({ coding_agent_default_directory: projects, coding_agent_project_proof_pack: rows });
    const own = await liveRun({ directory: "Projects" });
    own.release();
    expect((await completePack(own.id)).custom).toMatchObject({ status: "present", output: "the other project" });
  });

  /** The owner removes the project at `dir`, and perhaps makes a new one there, whose settings are `rows`. */
  function removeProject(dir: string, again: boolean, rows: Record<string, unknown>): void {
    fs.renameSync(dir, `${dir}-removed`);
    if (again) fs.mkdirSync(dir);
    writeConfig({ coding_agent_default_directory: projects, coding_agent_project_proof_pack: rows });
  }

  it.each([
    { what: "a folder project made again at its path", at: { directory: "alpha" }, key: "folder:alpha", chosen: "summary", again: true, body: PR_BLOCK },
    { what: "a code project made again under its id", at: { projectId: "site" }, key: "code:site", chosen: "summary", again: true, body: PR_BLOCK },
    { what: "a project that is gone, and published nothing", at: { directory: "alpha" }, key: "folder:alpha", chosen: "none", again: false, body: "Body." },
  ])("an owed refresh leaves the pull request as it is once the run's project was removed: $what (TASK-3883)", async ({ at, key, chosen, again, body }) => {
    writeConfig({ coding_agent_default_directory: projects, coding_agent_project_proof_pack: { [key]: { publish: chosen } } });
    installHarness("true");
    const { id, directory } = await lib.startRun({ task: "build it", ...at, source: "owner" });
    const done = await completePack(id);
    // The box went down before the run's pull request had its complete pack.
    await lib._resetCodingAgentStateForTests();
    const runsFile = path.join(root, "data", "coding-agent-runs.json");
    const runs = JSON.parse(fs.readFileSync(runsFile, "utf-8")) as Array<Record<string, unknown>>;
    fs.writeFileSync(runsFile, JSON.stringify(runs.map((r) => (r.id === id ? { ...r, proofPending: true, pr: { phase: "merged", number: 7, url: "https://github.com/o/alpha/pull/7", branch: "clawbox/alpha", base: "main", startedAt: 1, endedAt: 2 } } : r))));
    fs.writeFileSync(boxPackFile(id), JSON.stringify({ ...done, complete: false, reason: "the run's chain is still going" }));
    prBodies.set(7, body);
    removeProject(directory, again, again ? { [key]: { command: OTHER_COMMAND, publish: "detailed" } } : {});
    await lib._resetCodingAgentStateForTests();
    vi.resetModules();
    lib = await import("@/lib/coding-agent");
    expect(lib.getRun(id)?.proofPending).toBe(true);
    await lib.reconcileAfterRestart();
    await vi.waitFor(() => expect(lib.getRun(id)?.proofPending).toBeUndefined(), { timeout: 10_000, interval: 50 });
    expect(prBodies.get(7)).toBe(body);
    expect(logged.mock.calls.map((c) => c.map(String).join(" ")).some((line) => line.includes(id) && line.includes("was removed since it started"))).toBe(true);
  });

  it("a run continued after its project was removed and made again runs no command of the new one, whose own runs do (TASK-3883)", async () => {
    writeConfig(settings(projects));
    installHarness("true");
    const first = await lib.startRun({ task: "build it", directory: "alpha", source: "owner" });
    expect((await completePack(first.id)).custom).toMatchObject({ status: "present", output: "proved here" });
    await vi.waitFor(() => expect(lib.runChainOpen(first.id)).toBe(false), { timeout: 30_000, interval: 50 });
    const drafted = await lib.createDraftRun({ task: "later", directory: "alpha", source: "owner" });
    removeProject(first.directory, true, { "folder:alpha": { command: OTHER_COMMAND } });
    const again = await lib.startRun({ task: "again", resumeRunId: first.id, source: "owner" });
    expect((await completePack(again.id)).custom).toMatchObject({ status: "missing", reason: "not taken: the project the run started in was removed, and its proof pack settings with it" });
    expect(fs.existsSync(path.join(evidenceDir(again.id), "proof-file-other.txt"))).toBe(false);
    await vi.waitFor(() => expect(lib.runChainOpen(again.id)).toBe(false), { timeout: 30_000, interval: 50 });
    // A draft works in the project that stands there when it starts.
    await lib.startDraftRun(drafted.id);
    expect((await completePack(drafted.id)).custom).toMatchObject({ status: "present", output: "the other project" });
  });

  it("gives a record from before the project was kept the default settings, and says why", async () => {
    const id = await restartedOnPullRequest({ forget: true });
    expect(lib.getRun(id)?.folderProject).toBeUndefined();
    expect(await lib.proofProjectFor(lib.getRun(id)!)).toBeNull();
    expect(prBodies.get(7)).toContain("Proof pack** of coding run");
    expect(prBodies.get(7)).not.toContain(DETAILED_LINE);
    expect(loggedLines().some((line) => line.includes(id) && line.includes("no project was recorded when it started"))).toBe(true);
  });
});

describe("a run reattached after a restart", () => {
  it("runs no proof command when it settles: the empty secret list it settles with is the one the restart lost (CodeRabbit 4990274474)", async () => {
    installHarness();
    const started = await lib.startRun({ task: "build it", projectId: "site", source: "owner" });
    expect((await completePack(started.id)).custom).toMatchObject({ status: "present", output: "proved here" });
    await lib._resetCodingAgentStateForTests();
    // What the last server left: the run live in its scope, its log not read yet, no pack.
    const unit = `clawbox-run-${started.id}-reattached.scope`;
    const runsFile = path.join(root, "data", "coding-agent-runs.json");
    const runs = JSON.parse(fs.readFileSync(runsFile, "utf-8")) as Array<Record<string, unknown>>;
    fs.writeFileSync(runsFile, JSON.stringify(runs.map((r) => (r.id === started.id ? { ...r, status: "running", completedAt: null, unit, pgid: null, streamOffset: 0 } : r))));
    const streams = path.join(root, "data", "coding-agent-streams");
    fs.mkdirSync(streams, { recursive: true });
    fs.writeFileSync(path.join(streams, `${started.id}.jsonl`), `${INIT}\n${RESULT}\n`);
    fs.rmSync(boxPackFile(started.id));
    for (const name of fs.readdirSync(evidenceDir(started.id))) if (name.startsWith("proof-")) fs.rmSync(path.join(evidenceDir(started.id), name));
    // systemd as the new server finds it: the scope is up at boot, and gone once the harness has finished.
    const shimDir = path.join(base, "shim");
    const scopeState = path.join(base, "is-active");
    fs.mkdirSync(shimDir, { recursive: true });
    fs.writeFileSync(scopeState, "active");
    fs.writeFileSync(path.join(shimDir, "systemctl"), `#!/usr/bin/env bash\nfor a in "$@"; do if [ "$a" = "is-active" ]; then cat ${JSON.stringify(scopeState)}; exit 0; fi; done\nexit 0\n`, { mode: 0o755 });
    process.env.PATH = `${shimDir}:${process.env.PATH ?? ""}`;
    await lib._resetCodingAgentStateForTests();
    vi.resetModules();
    lib = await import("@/lib/coding-agent");
    expect(await lib.reconcileAfterRestart()).toBe(0);
    expect(lib.getRun(started.id)?.status).toBe("running");
    fs.writeFileSync(scopeState, "inactive");
    const pack = await completePack(started.id);
    expect(lib.getRun(started.id)?.status).toBe("completed");
    expectEverySectionAccountedFor(pack);
    expect(pack.custom).toMatchObject({ status: "missing", reason: "not taken: the web server restarted while the run was working" });
    expect(fs.readdirSync(evidenceDir(started.id)).filter((n) => n.startsWith("proof-file-"))).toEqual([]);
  });

  it("runs no proof command when a route's copy of this module resumes it after the boot hook's copy reattached it (CodeRabbit 4992854877)", async () => {
    installHarness();
    const started = await lib.startRun({ task: "build it", projectId: "site", source: "owner" });
    expect((await completePack(started.id)).custom).toMatchObject({ status: "present", output: "proved here" });
    await lib._resetCodingAgentStateForTests();
    // What the last server left: the run live in its scope and still working (no result yet), no pack.
    const unit = `clawbox-run-${started.id}-reattached.scope`;
    const runsFile = path.join(root, "data", "coding-agent-runs.json");
    const runs = JSON.parse(fs.readFileSync(runsFile, "utf-8")) as Array<Record<string, unknown>>;
    fs.writeFileSync(runsFile, JSON.stringify(runs.map((r) => (r.id === started.id ? { ...r, status: "running", completedAt: null, unit, pgid: null, streamOffset: 0 } : r))));
    const streams = path.join(root, "data", "coding-agent-streams");
    fs.mkdirSync(streams, { recursive: true });
    fs.writeFileSync(path.join(streams, `${started.id}.jsonl`), `${INIT}\n`);
    fs.rmSync(boxPackFile(started.id));
    for (const name of fs.readdirSync(evidenceDir(started.id))) if (name.startsWith("proof-")) fs.rmSync(path.join(evidenceDir(started.id), name));
    const shimDir = path.join(base, "shim");
    const scopeState = path.join(base, "is-active");
    fs.mkdirSync(shimDir, { recursive: true });
    fs.writeFileSync(scopeState, "active");
    fs.writeFileSync(path.join(shimDir, "systemctl"), `#!/usr/bin/env bash\nfor a in "$@"; do if [ "$a" = "is-active" ]; then cat ${JSON.stringify(scopeState)}; exit 0; fi; done\nexit 0\n`, { mode: 0o755 });
    const pathBefore = process.env.PATH ?? "";
    process.env.PATH = `${shimDir}:${pathBefore}`;
    await lib._resetCodingAgentStateForTests();
    // The boot hook's copy of this module reattaches it (process-store.ts)…
    vi.resetModules();
    const boot = await import("@/lib/coding-agent");
    // …and the routes' copy takes the owner's Pause and Resume.
    vi.resetModules();
    lib = await import("@/lib/coding-agent");
    expect(lib).not.toBe(boot);
    expect(await boot.reconcileAfterRestart()).toBe(0);
    expect(lib.getRun(started.id)?.status).toBe("running");
    lib.pauseRun(started.id);
    fs.writeFileSync(scopeState, "inactive");
    await vi.waitFor(() => expect(lib.getRun(started.id)?.status).toBe("paused"), { timeout: 15_000, interval: 50 });
    process.env.PATH = pathBefore;
    await lib.resumeRun(started.id);
    const pack = await completePack(started.id);
    expect(lib.getRun(started.id)?.status).toBe("completed");
    expect(pack.custom).toMatchObject({ status: "missing", reason: "not taken: the web server restarted while the run was working" });
    expect(fs.readdirSync(evidenceDir(started.id)).filter((n) => n.startsWith("proof-file-"))).toEqual([]);
  });
});

describe("a fix round for failed acceptance checks", () => {
  const CHECKS = [{ text: "the page says hi", evidence: "file" as const }];
  /** installHarness's builder (`extra` is shell it runs in the run's folder first), and a checker: its turn `n` fails the check when `n` is in `fails`, else passes it. */
  function installCheckingHarness(fails: number[], extra = "true"): void {
    installHarness();
    const b = JSON.stringify(base);
    fs.writeFileSync(path.join(binDir, "claude-ds"), [
      "#!/usr/bin/env bash",
      'STDIN="$(head -n 1)"',
      `B=${b}`,
      'if [[ "$STDIN" == *"Acceptance check of run-"* ]]; then',
      '  echo x >> "$B/checker.count"; N=$(wc -l < "$B/checker.count" | tr -d " ")',
      '  if [ -f "$B/checker-$N.jsonl" ]; then cat "$B/checker-$N.jsonl"; else cat "$B/checker.jsonl"; fi',
      "  exit 0",
      "fi",
      extra,
      `printf '%s\\n' '${INIT}' '${RESULT}'`,
      "exit 0",
    ].join("\n"), { mode: 0o755 });
    const answer = (result: "pass" | "fail") => `${INIT}\n${JSON.stringify({ type: "result", subtype: "success", is_error: false, num_turns: 1, result: `I ran the checks.\n${JSON.stringify({ checks: [{ id: "c1", result, evidence: `c1: ${result}` }] })}` })}\n`;
    fs.writeFileSync(path.join(base, "checker.jsonl"), answer("pass"));
    for (const n of fails) fs.writeFileSync(path.join(base, `checker-${n}.jsonl`), answer("fail"));
  }

  it("started in the same process from the checker's settle, takes the proof command at the end of its chain", async () => {
    installCheckingHarness([1]);
    const started = await lib.startRun({ task: "build it", projectId: "site", source: "owner", acceptance: CHECKS });
    const pack = await completePack(started.id);
    expect(lib.getRun(started.id)?.acceptance).toMatchObject({ state: "passed", fixRounds: 1 });
    expect(pack.custom).toMatchObject({ status: "present", output: "proved here", files: ["proof-file-result.txt"] });
  });

  it("started by the boot sweep's round decision, runs no proof command: the secret values its settle carried went with the restart (CodeRabbit 4990274474)", async () => {
    installCheckingHarness([]);
    const started = await lib.startRun({ task: "build it", projectId: "site", source: "owner", acceptance: CHECKS });
    expect((await completePack(started.id)).custom).toMatchObject({ status: "present", output: "proved here" });
    await lib._resetCodingAgentStateForTests();
    // What the last server left: the builder completed, its checker's FAILED verdict on it, no round decided, no complete pack.
    const runsFile = path.join(root, "data", "coding-agent-runs.json");
    const runs = JSON.parse(fs.readFileSync(runsFile, "utf-8")) as Array<Record<string, unknown>>;
    fs.writeFileSync(runsFile, JSON.stringify(runs.map((r) => {
      if (r.id !== started.id) return r;
      const a = r.acceptance as { results: Array<Record<string, unknown>> };
      return { ...r, acceptance: { ...a, state: "failed", fixRounds: 0, checkedAt: (r.completedAt as number) + 1_000, results: a.results.map((x) => ({ ...x, result: "fail", evidence: "c1: fail" })) } };
    })));
    fs.rmSync(boxPackFile(started.id));
    for (const name of fs.readdirSync(evidenceDir(started.id))) if (name.startsWith("proof-")) fs.rmSync(path.join(evidenceDir(started.id), name));
    await lib._resetCodingAgentStateForTests();
    vi.resetModules();
    lib = await import("@/lib/coding-agent");
    await lib.reconcileAfterRestart();
    const pack = await completePack(started.id);
    // The fix round ran, and its checker passed it.
    expect(lib.getRun(started.id)?.acceptance).toMatchObject({ state: "passed", fixRounds: 1 });
    expectEverySectionAccountedFor(pack);
    expect(pack.custom).toMatchObject({ status: "missing", reason: "not taken: the web server restarted while the run was working" });
    expect(fs.readdirSync(evidenceDir(started.id)).filter((n) => n.startsWith("proof-file-"))).toEqual([]);
  });

  /**
   * What the last server left when it went down before its checker's verdict
   * reached the builder: the checker completed with a FAILED answer, the
   * builder still `checking`, no complete pack. Then the box boots again.
   */
  async function restartBeforeTheVerdictArrived(runId: string): Promise<void> {
    await lib._resetCodingAgentStateForTests();
    const runsFile = path.join(root, "data", "coding-agent-runs.json");
    const runs = JSON.parse(fs.readFileSync(runsFile, "utf-8")) as Array<Record<string, unknown>>;
    const checker = runs.find((r) => r.acceptanceOf === runId);
    expect(checker).toMatchObject({ status: "completed" });
    fs.writeFileSync(runsFile, JSON.stringify(runs.map((r) => {
      if (r === checker) return { ...r, resultText: `I ran the checks.\n${JSON.stringify({ checks: [{ id: "c1", result: "fail", evidence: "c1: fail" }] })}` };
      if (r.id !== runId) return r;
      const a = r.acceptance as Record<string, unknown>;
      return { ...r, acceptance: { ...a, state: "checking", checkerRunId: checker!.id, results: [], checkedAt: null, fixRounds: 0, chain: { runId, review: "skipped" }, checkout: null } };
    })));
    fs.rmSync(boxPackFile(runId));
    for (const name of fs.readdirSync(evidenceDir(runId))) if (name.startsWith("proof-")) fs.rmSync(path.join(evidenceDir(runId), name));
    await lib._resetCodingAgentStateForTests();
    vi.resetModules();
    lib = await import("@/lib/coding-agent");
    await lib.reconcileAfterRestart();
  }

  it("started by the boot sweep's replay of a checker whose verdict never reached the builder, runs no proof command (CodeRabbit 4990957151)", async () => {
    installCheckingHarness([]);
    const started = await lib.startRun({ task: "build it", projectId: "site", source: "owner", acceptance: CHECKS });
    expect((await completePack(started.id)).custom).toMatchObject({ status: "present", output: "proved here" });
    await restartBeforeTheVerdictArrived(started.id);
    const pack = await completePack(started.id);
    // The replayed verdict failed the check, the fix round ran, and its checker passed it.
    expect(lib.getRun(started.id)?.acceptance).toMatchObject({ state: "passed", fixRounds: 1 });
    expectEverySectionAccountedFor(pack);
    expect(pack.custom).toMatchObject({ status: "missing", reason: "not taken: the web server restarted while the run was working" });
    expect(fs.readdirSync(evidenceDir(started.id)).filter((n) => n.startsWith("proof-file-"))).toEqual([]);
  });

  it("started by the boot sweep's replay of a checker whose verdict never reached the builder, takes no screenshots at the end of its chain (CodeRabbit 4990957151)", async () => {
    const projects = path.join(base, "home", "Projects");
    const repo = path.join(projects, "alpha");
    fs.mkdirSync(repo, { recursive: true });
    fs.writeFileSync(path.join(repo, "README.md"), "# alpha\n");
    const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" } });
    git("init", "--quiet", "-b", "main");
    git("add", "-A");
    git("commit", "--quiet", "-m", "first");
    writeConfig({ coding_agent_default_directory: projects });
    installCheckingHarness([], "echo \"<h1>hi $RANDOM</h1>\" > \"$PWD/index.html\"; git add -A && git -c user.name=t -c user.email=t@example.com commit -qm 'add page'");
    const started = await lib.startRun({ task: "build it", directory: "alpha", source: "owner", acceptance: CHECKS });
    expect((await completePack(started.id)).screens).toMatchObject({ status: "present" });
    expect(captureProofScreens).toHaveBeenCalledTimes(1);
    await restartBeforeTheVerdictArrived(started.id);
    const pack = await completePack(started.id);
    expect(lib.getRun(started.id)?.acceptance).toMatchObject({ state: "passed", fixRounds: 1 });
    expectEverySectionAccountedFor(pack);
    expect(captureProofScreens).toHaveBeenCalledTimes(1);
    expect(pack.screens).toMatchObject({ status: "missing", reason: "not taken: the web server restarted while the run was working" });
  });
});
