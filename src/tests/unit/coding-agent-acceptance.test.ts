/**
 * Acceptance checks as the runner actually drives them, against a fake harness
 * (the pattern coding-agent-durable-completion.test.ts established).
 *
 * The contract — readers, parsers, wording — is coding-acceptance.test.ts.
 * What only the engine can show is the bookkeeping around the verdict: that the
 * switch off is today's run byte for byte, that the builder is asked to draft
 * FIRST and its draft lands on the record, that the checker is a FRESH run on
 * the reviewer role with no editing tools and only runs for a given list or a
 * run at the owner's size, that a failed check goes back into the builder's
 * OWN session once and the checker looks again, that a run whose checks still
 * fail ends `gave_up` with no pull request and its copy kept, that the round
 * hook decides when it is set, that a given deliverable is one more check, and
 * that a checker with no answer decides nothing.
 *
 * The harness is ONE bash script standing in for `claude-ds`: it tells a
 * checker's turn from a builder's by the task the box wrote on its stdin, and
 * answers each with the stream lines the test put in place for that turn.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { saveEnv } from "@/tests/helpers/env";
import { setAcceptanceRoundHook } from "@/lib/coding-acceptance-check";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 40_000 });

const announceCodingAgent = vi.hoisted(() => vi.fn(async (run: { id: string; status: string }): Promise<boolean> => { void run; return false; }));
// The chat's ending line too (a paused run the owner stops): not this file's subject.
vi.mock("@/lib/coding-agent-notify", () => ({ announceCodingAgent, announceCodingRunToChat: vi.fn(async () => {}) }));
vi.mock("@/lib/mem-available", () => ({ memAvailableMb: vi.fn(async () => 8000) }));
vi.mock("@/lib/project-icon", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/project-icon")>()),
  ensureProjectIcon: vi.fn(async () => ({ icon: "skipped", favicon: false })),
}));
const commitRunWork = vi.hoisted(() => vi.fn<() => Promise<import("@/lib/coding-git").GitOutcome>>(
  async () => ({ committed: false, reason: "no_changes" }),
));
const newestCommitSince = vi.hoisted(() => vi.fn<() => Promise<string | null>>(async () => null));
// Called by a start between building its record and writing it: a test can act in that window.
const atHeadRead = vi.hoisted(() => ({ hook: null as null | ((dir: string) => void) }));
vi.mock("@/lib/coding-git", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/coding-git")>();
  return {
    ...actual,
    commitRunWork,
    newestCommitSince,
    headCommitShort: async (dir: string) => {
      atHeadRead.hook?.(dir);
      return actual.headCommitShort(dir);
    },
  };
});
// Called once while a run's launch is prepared, before its record is flipped to running.
const duringPreparation = vi.hoisted(() => ({ hook: null as null | (() => void) }));
vi.mock("@/lib/coding-git-identity", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/coding-git-identity")>();
  return {
    ...actual,
    resolveCodingGitIdentity: async (dir: string) => {
      const hook = duringPreparation.hook;
      duringPreparation.hook = null;
      hook?.();
      return actual.resolveCodingGitIdentity(dir);
    },
  };
});
const openPullRequest = vi.hoisted(() => vi.fn());
// The chain's look for a pull request on a run's branch it did not open: held
// once by `hook` when a case sets one, and answered "none" meanwhile.
const prLookup = vi.hoisted(() => ({ hook: null as null | (() => Promise<void>) }));
vi.mock("@/lib/coding-pr", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/coding-pr")>()),
  openPullRequest,
}));
vi.mock("@/lib/coding-review", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/coding-review")>();
  return {
    ...actual,
    findOpenPullRequestForBranch: async (...args: Parameters<typeof actual.findOpenPullRequestForBranch>) => {
      const hook = prLookup.hook;
      if (!hook) return actual.findOpenPullRequestForBranch(...args);
      prLookup.hook = null;
      await hook();
      return null;
    },
  };
});
// The finish steps (coding-finish-steps-run.ts) are the real module's, steered
// only where a test names a plan: every other test detects what it always did.
const finishPlan = vi.hoisted(() => ({ steps: null as import("@/lib/coding-finish-steps").FinishStepPlan[] | null }));
vi.mock("@/lib/coding-finish-steps-run", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/coding-finish-steps-run")>();
  return {
    ...actual,
    projectFinishStepsPlan: async (...args: Parameters<typeof actual.projectFinishStepsPlan>) => finishPlan.steps ?? actual.projectFinishStepsPlan(...args),
  };
});

// A harness start that fails AFTER the spawn call returned, once: the child
// emits its own start error (ENOENT), as a wrapper gone from the disk does.
const childStartFault = vi.hoisted(() => ({ once: false }));
vi.mock("child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("child_process")>();
  return {
    ...actual,
    spawn: ((cmd: string, args: readonly string[], opts: import("child_process").SpawnOptions) => {
      if (childStartFault.once && [cmd, ...(args ?? [])].join(" ").includes("claude-ds")) {
        childStartFault.once = false;
        return actual.spawn("/nonexistent/clawbox-harness-gone", [], opts);
      }
      return actual.spawn(cmd, args, opts);
    }) as typeof actual.spawn,
  };
});

// A spawn made to fail, once: the next spawn's notes block throws.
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

// A scope the test plays systemd for, when a case turns it on (useFakeScope):
// the run is spawned through a stand-in `systemd-run` that runs what follows
// its `--`, and the case answers `systemctl stop` and `is-active` for it — the
// same on a host with user scopes and on one without. Off: the host's own.
const fakeScope = vi.hoisted(() => ({
  path: null as string | null,
  stop: null as null | ((unit: string) => Promise<boolean>),
  gone: null as null | ((unit: string) => Promise<boolean | null>),
  /** `runScopesGone`, asked at recovery: on whenever set, a host scope or not. */
  scopesGone: null as null | ((runId: string) => Promise<boolean | null>),
}));
vi.mock("@/lib/coding-run-unit", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/coding-run-unit")>();
  return {
    ...actual,
    probeSystemdRun: async () => (fakeScope.path ? { available: true, path: fakeScope.path, detail: null } : actual.probeSystemdRun()),
    stopUnit: async (unit: string) => (fakeScope.path && fakeScope.stop ? fakeScope.stop(unit) : actual.stopUnit(unit)),
    unitGone: async (unit: string) => (fakeScope.path && fakeScope.gone ? fakeScope.gone(unit) : actual.unitGone(unit)),
    runScopesGone: async (runId: string) => (fakeScope.scopesGone ? fakeScope.scopesGone(runId) : actual.runScopesGone(runId)),
  };
});

// Told each time a checker's throwaway folder is about to be removed.
const atCheckoutRemoval = vi.hoisted(() => ({ hook: null as null | ((checkout: string) => void) }));
vi.mock("@/lib/coding-acceptance-check", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/coding-acceptance-check")>();
  return {
    ...actual,
    removeCheckCheckout: async (project: string, checkout: string) => {
      atCheckoutRemoval.hook?.(checkout);
      return actual.removeCheckCheckout(project, checkout);
    },
  };
});

type Lib = typeof import("@/lib/coding-agent");
type Run = NonNullable<ReturnType<Lib["getRun"]>>;

let lib: Lib;
let base: string;
let home: string;
let root: string;
let binDir: string;
let projectDir: string;
let restore: () => void;

const END = "<<<clawbox-entry-end>>>";

function log(name: string): string[] {
  const file = path.join(base, name);
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf-8").split(END).map((e) => e.trim()).filter(Boolean);
}

/** Every harness turn, in order: what it was told, its argv and where it stood. */
function turns(): { stdin: string; argv: string; cwd: string; checker: boolean }[] {
  const stdin = log("stdin.log");
  const argv = log("argv.log");
  const cwd = log("pwd.log");
  return stdin.map((s, i) => ({ stdin: s, argv: argv[i] ?? "", cwd: cwd[i] ?? "", checker: s.includes("Acceptance check of run-") }));
}

const builderTurns = () => turns().filter((t) => !t.checker);
const checkerTurns = () => turns().filter((t) => t.checker);

function stream(lines: unknown[]): string {
  return `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`;
}

const init = (session: string) => ({ type: "system", subtype: "init", session_id: session, model: "deepseek-v4-flash", permissionMode: "acceptEdits" });
const result = (text: string) => ({ type: "result", subtype: "success", is_error: false, result: text, num_turns: 1 });

/**
 * The one harness. A checker's turn is the one whose task the box opened with
 * "Acceptance check of run-"; it runs `checker-<n>.sh` if there is one and
 * answers `checker-<n>.jsonl` (else `checker.jsonl`). A builder's turn runs `builder-<n>.sh` if there is one and
 * answers `builder-<n>.jsonl` (else `builder.jsonl`).
 */
function installHarness(): void {
  fs.writeFileSync(path.join(binDir, "claude"), "#!/usr/bin/env bash\nexit 0\n", { mode: 0o755 });
  const b = JSON.stringify(base);
  fs.writeFileSync(path.join(binDir, "claude-ds"), [
    "#!/usr/bin/env bash",
    'STDIN="$(head -n 1)"',
    `B=${b}`,
    `printf '%s\\n%s\\n' "$STDIN" '${END}' >> "$B/stdin.log"`,
    `printf '%s\\n%s\\n' "$*" '${END}' >> "$B/argv.log"`,
    `printf '%s\\n%s\\n' "$PWD" '${END}' >> "$B/pwd.log"`,
    'if [[ "$STDIN" == *"Acceptance check of run-"* ]]; then',
    '  echo x >> "$B/checker.count"; N=$(wc -l < "$B/checker.count" | tr -d " ")',
    '  if [ -f "$B/checker-$N.sh" ]; then source "$B/checker-$N.sh"; fi',
    '  if [ -f "$B/checker-$N.jsonl" ]; then cat "$B/checker-$N.jsonl"; else cat "$B/checker.jsonl"; fi',
    "else",
    '  echo x >> "$B/builder.count"; N=$(wc -l < "$B/builder.count" | tr -d " ")',
    '  if [ -f "$B/builder-$N.sh" ]; then source "$B/builder-$N.sh"; fi',
    '  if [ -f "$B/builder-$N.jsonl" ]; then cat "$B/builder-$N.jsonl"; else cat "$B/builder.jsonl"; fi',
    "fi",
    "exit 0",
  ].join("\n"), { mode: 0o755 });
  fs.writeFileSync(path.join(base, "builder.jsonl"), stream([init("sess-builder"), result("Done.")]));
  fs.writeFileSync(path.join(base, "checker.jsonl"), stream([init("sess-checker"), result("I could not decide.")]));
}

/** The builder's turn `n` touches these files (Write tool calls the stream reports, and the files on disk), and closes with `summary`. */
function builderWrites(n: number, files: string[], dir = projectDir, summary = "Done."): void {
  const lines: unknown[] = [init("sess-builder")];
  files.forEach((f, i) => {
    lines.push({ type: "assistant", message: { content: [{ type: "tool_use", id: `w${n}-${i}`, name: "Write", input: { file_path: path.join(dir, f) } }] } });
    lines.push({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: `w${n}-${i}`, content: "ok" }] } });
  });
  lines.push(result(summary));
  fs.writeFileSync(path.join(base, `builder-${n}.jsonl`), stream(lines));
}

/** The builder's turn `n` runs this bash first (write a draft, create a file). */
function builderDoes(n: number, bash: string): void {
  fs.writeFileSync(path.join(base, `builder-${n}.sh`), bash);
}

/** The builder's turn `n` drafts this list into its evidence folder. */
function builderDrafts(n: number, checks: unknown): void {
  const draft = path.join(base, `draft-${n}.json`);
  fs.writeFileSync(draft, JSON.stringify(checks));
  builderDoes(n, `mkdir -p "$CLAWBOX_RUN_ARTIFACTS_DIR" && cp ${JSON.stringify(draft)} "$CLAWBOX_RUN_ARTIFACTS_DIR/acceptance.json"\n`);
}

/** The checker's turn `n` answers this (a verdict object, or prose). */
function checkerAnswers(n: number, answer: Record<string, "pass" | "fail" | "unverified"> | string): void {
  const text = typeof answer === "string"
    ? answer
    : `I ran the checks.\n${JSON.stringify({ checks: Object.entries(answer).map(([id, r]) => ({ id, result: r, evidence: `${id}: ${r === "fail" ? "expected 200, got 404" : "ran it, as expected"}` })) })}`;
  fs.writeFileSync(path.join(base, `checker-${n}.jsonl`), stream([init(`sess-checker-${n}`), result(text)]));
}

/**
 * The fix-round cap (TASK-3448) is OFF (0) unless a case sets it: the cases
 * written before the cap prove the box's own one round, which is what a cap of
 * 0 leaves; "the fix-round cap" below proves the rounds under a cap.
 */
/**
 * The checker's turn `n` waits — bounded, 30 s — until the test releases it
 * (`releaseChecker`), after running `before`: a handshake, never a sleep.
 * Every hold is released in afterEach, so a failing test leaves no child held.
 */
function holdChecker(n: number, before = ""): void {
  const gate = path.join(base, `release-${n}`);
  fs.writeFileSync(path.join(base, `checker-${n}.sh`), `${before}for i in $(seq 1 600); do [ -f ${JSON.stringify(gate)} ] && break; sleep 0.05; done\n`);
}
const releaseChecker = (n: number) => fs.writeFileSync(path.join(base, `release-${n}`), "");

function writeConfig(cfg: Record<string, unknown>): void {
  fs.mkdirSync(path.join(root, "data"), { recursive: true });
  fs.writeFileSync(path.join(root, "data", "config.json"), JSON.stringify({ clawai_token: "claw_test_token", coding_agent_enabled: true, coding_agent_review_rounds: 0, ...cfg }), "utf-8");
}

function initGitRepo(dir: string): void {
  for (const args of [["init", "-q", "-b", "main"], ["config", "user.email", "t@example.com"], ["config", "user.name", "T"]]) execFileSync("git", args, { cwd: dir });
  execFileSync("git", ["add", "-A"], { cwd: dir });
  execFileSync("git", ["commit", "-qm", "first"], { cwd: dir });
}

function makeProject(id: string): string {
  const dir = path.join(root, "data", "code-projects", id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "project.json"), JSON.stringify({ projectId: id, name: id }));
  fs.writeFileSync(path.join(dir, "index.html"), "<html></html>");
  return dir;
}

const GIVEN = [
  { text: "npm test passes", evidence: "test" },
  { text: "GET /health answers 200", evidence: "command" },
];
const DRAFT = [
  { text: "the unit tests pass", evidence: "test" },
  { text: "app.js exists and exports start()", evidence: "file" },
  { text: "node app.js prints ready", evidence: "command" },
];

/** The notices the ORIGIN got (a checker must never get one). */
const noticesOf = (id: string) => announceCodingAgent.mock.calls.map((c) => c[0]).filter((r) => r.id === id);

/**
 * Settled for good: the origin's notice has gone out (exactly once per ending,
 * the gate's own signal), no run is still working, and the settle chains of
 * the run and of its last checker are over.
 */
async function settledForGood(id: string): Promise<Run> {
  await vi.waitFor(() => {
    const run = lib.getRun(id);
    expect(run).not.toBeNull();
    expect(["running", "queued"].includes(run!.status)).toBe(false);
    expect(["checking", "fixing"].includes(run!.acceptance?.state ?? "")).toBe(false);
    expect(lib.listRuns().some((r) => r.status === "running")).toBe(false);
    expect(noticesOf(id).length).toBeGreaterThan(0);
  }, { timeout: 40_000, interval: 50 });
  const checker = lib.getRun(id)?.acceptance?.checkerRunId;
  // Both settles really over: a wait that ran out is a failure, never a record taken as settled.
  if (checker) expect(await lib.waitForRunSettled(checker, 20_000)).toBe(true);
  expect(await lib.waitForRunSettled(id, 20_000)).toBe(true);
  return lib.getRun(id)!;
}

beforeEach(async () => {
  restore = saveEnv("HOME", "CLAWBOX_ROOT", "USER", "LOGNAME", "SESSION_SECRET", "CLAWBOX_MCP_TOKEN");
  base = fs.mkdtempSync(path.join(os.tmpdir(), "coding-acceptance-"));
  home = path.join(base, "home");
  root = path.join(home, "clawbox");
  binDir = path.join(home, ".local", "bin");
  fs.mkdirSync(binDir, { recursive: true });
  process.env.HOME = home;
  process.env.CLAWBOX_ROOT = root;
  process.env.SESSION_SECRET = "the-web-servers-secret";
  process.env.CLAWBOX_MCP_TOKEN = "the-mcp-bearer-token-value";
  writeConfig({});
  commitRunWork.mockReset();
  commitRunWork.mockResolvedValue({ committed: false, reason: "no_changes" });
  newestCommitSince.mockReset();
  newestCommitSince.mockResolvedValue(null);
  openPullRequest.mockReset();
  openPullRequest.mockResolvedValue({ ok: false, detail: "no remote" });
  setAcceptanceRoundHook(null);
  finishPlan.steps = null;
  spawnFault.once = false;
  childStartFault.once = false;
  atHeadRead.hook = null;
  Object.assign(fakeScope, { path: null, stop: null, gone: null, scopesGone: null });
  atCheckoutRemoval.hook = null;
  prLookup.hook = null;
  vi.resetModules();
  lib = await import("@/lib/coding-agent");
  projectDir = makeProject("site");
  installHarness();
});

afterEach(async () => {
  for (const n of [1, 2, 3]) {
    try { releaseChecker(n); } catch { /* the folder is already gone */ }
  }
  setAcceptanceRoundHook(null);
  await lib._resetCodingAgentStateForTests();
  restore();
  announceCodingAgent.mockClear();
  fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

describe("with the owner's switch off", () => {
  it("is today's run exactly: no list, no prompt text, no file read, no checker", async () => {
    writeConfig({ coding_agent_acceptance_checks: false });
    // A draft on disk anyway: off means it is never read.
    builderDrafts(1, { checks: DRAFT });
    builderWrites(1, ["a.js", "b.js", "c.js"]);
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner", acceptance: GIVEN });
    const run = await settledForGood(started.id);

    expect(run.status).toBe("completed");
    expect(run.acceptance).toBeNull();
    expect(turns()).toHaveLength(1);
    expect(turns()[0].argv).not.toContain("Acceptance checks");
    expect(run.progress.join("\n")).not.toContain("Acceptance");
    expect(noticesOf(run.id)).toHaveLength(1);
    expect((await lib.getCodingAgentStatus()).acceptanceChecks).toBe(false);
  });
});

describe("with the switch on (absent = on)", () => {
  it("asks a run that will NOT be checked for no list at all (TASK-3514): one turn, no draft instruction, settled as before", async () => {
    builderWrites(1, ["a.js"]);
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner" });
    const run = await settledForGood(started.id);

    expect(turns()).toHaveLength(1);
    expect(turns()[0].argv).not.toContain("before you change anything");
    expect(turns()[0].argv).not.toContain("acceptance.json");
    expect(turns()[0].argv).toContain("Acceptance checks: when you finish, if this run changed at least 3 files");
    expect(run.acceptance).toMatchObject({ state: "drafting", checks: [], given: false, minFiles: 3, drafts: 0 });
    const progress = run.progress.join("\n");
    expect(progress).toContain("Acceptance checks not run: the run changed 1 files, fewer than 3");
    expect(progress).not.toContain("Acceptance checks asked for");
    expect(checkerTurns()).toHaveLength(0);
    expect(run.status).toBe("completed");
    expect(noticesOf(run.id)).toHaveLength(1);
  });

  it("asks a run that WILL be checked for its list at the settle, in its own session, and then checks it (TASK-3514)", async () => {
    builderWrites(1, ["a.js", "b.js", "c.js"]);
    builderDrafts(2, { checks: DRAFT });
    checkerAnswers(1, { c1: "pass", c2: "pass", c3: "pass" });
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner" });
    const run = await settledForGood(started.id);

    const builders = builderTurns();
    expect(builders).toHaveLength(2);
    expect(builders[0].argv).not.toContain("before you change anything");
    expect(builders[1].argv).toContain("--resume sess-builder");
    expect(builders[1].stdin).toContain("Your work changed 3 files, so a separate checker will now verify it");
    expect(builders[1].stdin).toContain(path.join("coding-agent-artifacts", run.id, "acceptance.json"));
    expect(run.acceptance).toMatchObject({ state: "passed", drafts: 1, rounds: 1, fixRounds: 0 });
    expect(run.acceptance?.checks.map((c) => c.origin)).toEqual(["agent", "agent", "agent"]);
    const progress = run.progress.join("\n");
    expect(progress).toContain("Acceptance checks asked for: round 1 of 2");
    expect(progress).toContain("Acceptance checks drafted: 3");
    expect(checkerTurns()).toHaveLength(1);
    expect(run.status).toBe("completed");
    expect(noticesOf(run.id)).toHaveLength(1);
    expect(noticesOf(run.id)[0]).toMatchObject({ status: "completed" });
  });

  it("hands a refused list's reason back for ONE rewrite, and checks the list it rewrote (TASK-3513)", async () => {
    builderWrites(1, ["a.js", "b.js", "c.js"]);
    builderDrafts(2, { checks: [{ text: "x".repeat(301), evidence: "test" }, ...DRAFT.slice(1)] });
    builderDrafts(3, { checks: DRAFT });
    checkerAnswers(1, { c1: "pass", c2: "pass", c3: "pass" });
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner" });
    const run = await settledForGood(started.id);

    const builders = builderTurns();
    expect(builders).toHaveLength(3);
    expect(builders[2].argv).toContain("--resume sess-builder");
    expect(builders[2].stdin).toContain("Your acceptance checks were not taken: Each acceptance check is one line of at most 300 characters");
    expect(builders[2].stdin).toContain("Rewrite them.");
    expect(builders[2].stdin).toContain("This is the last go");
    expect(run.acceptance).toMatchObject({ state: "passed", drafts: 2, rounds: 1 });
    expect(run.progress.join("\n")).toContain("Acceptance checks asked for: round 2 of 2");
    expect(checkerTurns()).toHaveLength(1);
    expect(noticesOf(run.id)).toHaveLength(1);
  });

  it("marks the run NOT CHECKED — never passed — when the rewritten list is refused too (TASK-3513)", async () => {
    const tooLong = { checks: [{ text: "x".repeat(301), evidence: "test" }, ...DRAFT.slice(1)] };
    builderWrites(1, ["a.js", "b.js", "c.js"]);
    builderDrafts(2, tooLong);
    builderDrafts(3, tooLong);
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner" });
    const run = await settledForGood(started.id);

    expect(builderTurns()).toHaveLength(3);
    expect(checkerTurns()).toHaveLength(0);
    expect(run.status).toBe("completed");
    expect(run.acceptance).toMatchObject({ state: "unchecked", drafts: 2, checks: [], results: [] });
    expect(run.acceptance?.note).toMatch(/^its acceptance checks were refused again: Each acceptance check is one line of at most 300 characters/);
    const progress = run.progress.join("\n");
    expect(progress).toContain("Acceptance checks not taken from the draft: Each acceptance check is one line");
    expect(progress).toContain("Acceptance checks not checked: its acceptance checks were refused again");
    expect(progress).not.toContain("No acceptance check failed");
    // No third round.
    expect(progress).not.toContain("round 3 of 2");
    expect(noticesOf(run.id)).toHaveLength(1);
  });

  it("keeps a run whose draft round could not even be spawned completed, not checked, with its ONE notice (TASK-3514)", async () => {
    builderWrites(1, ["a.js", "b.js", "c.js"]);
    builderDoes(1, "sleep 1\n");
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner" });
    await vi.waitFor(() => expect(lib.getRun(started.id)?.status).toBe("running"), { timeout: 20_000, interval: 5 });
    // The next spawn is the draft round's.
    spawnFault.once = true;
    const run = await settledForGood(started.id);

    expect(builderTurns()).toHaveLength(1);
    expect(run.status).toBe("completed");
    expect(run.error).toBeNull();
    expect(run.acceptance).toMatchObject({ state: "unchecked", drafts: 1 });
    expect(run.acceptance?.note).toMatch(/^it could not be asked for its acceptance checks/);
    expect(noticesOf(run.id)).toHaveLength(1);
    expect(noticesOf(run.id)[0]).toMatchObject({ status: "completed" });
  });

  it("keeps a run whose draft round's harness failed to start AFTER its spawn completed, not checked, with its ONE notice (TASK-3514)", async () => {
    builderWrites(1, ["a.js", "b.js", "c.js"]);
    builderDoes(1, "sleep 1\n");
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner" });
    await vi.waitFor(() => expect(lib.getRun(started.id)?.status).toBe("running"), { timeout: 20_000, interval: 5 });
    // The next harness start is the draft round's: its child reports a start error.
    childStartFault.once = true;
    const run = await settledForGood(started.id);

    expect(builderTurns()).toHaveLength(1);
    expect(run.status).toBe("completed");
    expect(run.error).toBeNull();
    expect(run.acceptance).toMatchObject({ state: "unchecked", drafts: 1 });
    expect(run.acceptance?.note).toMatch(/^it could not be asked for its acceptance checks: Could not start/);
    expect(checkerTurns()).toHaveLength(0);
    expect(noticesOf(run.id)).toHaveLength(1);
    expect(noticesOf(run.id)[0]).toMatchObject({ status: "completed" });
  });

  it("keeps the work's own summary through its draft round: the draft round's reply is not the run's account (TASK-3514)", async () => {
    builderWrites(1, ["a.js", "b.js", "c.js"], projectDir, "Built a.js, b.js and c.js; open index.html to see them.");
    builderDrafts(2, { checks: DRAFT });
    fs.writeFileSync(path.join(base, "builder-2.jsonl"), stream([init("sess-builder"), result("Wrote the acceptance checks.")]));
    checkerAnswers(1, { c1: "pass", c2: "pass", c3: "pass" });
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner" });
    const run = await settledForGood(started.id);

    expect(builderTurns()).toHaveLength(2);
    expect(run.acceptance).toMatchObject({ state: "passed", drafts: 1 });
    expect(run.summary).toBe("Built a.js, b.js and c.js; open index.html to see them.");
    expect(run.status).toBe("completed");
  });

  it("keeps the work's own summary when its draft round is carried on past an outgrown context window (TASK-3514)", async () => {
    builderWrites(1, ["a.js", "b.js", "c.js"], projectDir, "Built a.js, b.js and c.js; open index.html to see them.");
    // Turn 2, the draft round, outgrows its window; turn 3 carries it on in its session and writes the list.
    const outgrown = "API Error: 400 This model's maximum context length is 1048576 tokens. However, you requested 1049351 tokens (1017351 in the messages, 32000 in the completion). Please reduce the length of the messages or completion.";
    fs.writeFileSync(path.join(base, "builder-2.jsonl"), stream([init("sess-builder"), { type: "result", subtype: "success", is_error: true, result: outgrown, num_turns: 1 }]));
    builderDrafts(3, { checks: DRAFT });
    fs.writeFileSync(path.join(base, "builder-3.jsonl"), stream([init("sess-builder"), result("Wrote the acceptance checks.")]));
    checkerAnswers(1, { c1: "pass", c2: "pass", c3: "pass" });
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner" });
    const run = await settledForGood(started.id);

    expect(builderTurns()).toHaveLength(3);
    expect(builderTurns()[2].argv).toContain("--resume sess-builder");
    expect(run.acceptance).toMatchObject({ state: "passed", drafts: 1 });
    expect(run.summary).toBe("Built a.js, b.js and c.js; open index.html to see them.");
    expect(run.status).toBe("completed");
  });

  it("carries a review pass that did not finish cleanly through the draft round: its pull request is not marked reviewed (TASK-3514)", async () => {
    initGitRepo(projectDir);
    writeConfig({ coding_agent_review_pass: true, coding_agent_auto_pr: true });
    newestCommitSince.mockResolvedValue("abc1234");
    openPullRequest.mockResolvedValue({ ok: true, number: 7, url: "https://github.com/o/r/pull/7" });
    // The work: three files, committed through its shell.
    builderDoes(1, [
      "printf 'x\\n' > a.js; printf 'x\\n' > b.js; printf 'x\\n' > c.js",
      "git add a.js b.js c.js && git -c user.email=t@example.com -c user.name=T commit -qm work",
      "",
    ].join("\n"));
    // Turn 2 is the review pass: it fails. Turn 3 is the draft round.
    fs.writeFileSync(path.join(base, "builder-2.jsonl"), stream([init("sess-builder"), { type: "result", subtype: "success", is_error: true, result: "The review stopped halfway.", num_turns: 1 }]));
    builderDrafts(3, { checks: DRAFT });
    checkerAnswers(1, { c1: "pass", c2: "pass", c3: "pass" });
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner" });
    const run = await settledForGood(started.id);

    expect(lib.listRuns().find((r) => r.reviewOf === run.id)?.status).toBe("failed");
    expect(run.acceptance).toMatchObject({ state: "passed", drafts: 1, rounds: 1 });
    expect(run.progress.join("\n")).toContain("Acceptance checks asked for: round 1 of 2");
    expect(openPullRequest).toHaveBeenCalledTimes(1);
    // What the review pass came to, not the draft round's settle: no clean review.
    expect(run.pr).toMatchObject({ number: 7, reviewOk: false });
  });

  it("leaves a paused draft round drafting, and the owner's Stop of it marks the run NOT CHECKED (TASK-3514)", async () => {
    writeConfig({ coding_agent_review_pass: true });
    builderWrites(1, ["a.js", "b.js", "c.js"]);
    // Builder turn 2 is the review pass, turn 3 the draft round: it takes its time.
    builderDoes(3, "sleep 5\n");
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner" });
    await vi.waitFor(() => {
      const r = lib.getRun(started.id);
      expect(r?.status).toBe("running");
      expect(r?.progress.join("\n")).toMatch(/Acceptance checks asked for: round 1 of \d/);
    }, { timeout: 30_000, interval: 10 });
    lib.pauseRun(started.id);
    await vi.waitFor(() => expect(lib.getRun(started.id)?.status).toBe("paused"), { timeout: 20_000, interval: 20 });
    await lib.waitForRunSettled(started.id, 20_000);
    // Paused, the draft round is still the draft round's: nothing marked yet.
    expect(lib.getRun(started.id)?.acceptance?.state).toBe("drafting");
    lib.stopRun(started.id);
    await lib.waitForRunSettled(started.id, 20_000);
    const run = lib.getRun(started.id)!;
    expect(run.status).toBe("stopped");
    expect(run.acceptance).toMatchObject({ state: "unchecked", note: "the run was stopped first" });
    expect(run.progress.join("\n")).toContain("Acceptance checks not checked: the run was stopped first");
  });

  /** Turn 1 commits three files through its shell: the work a review pass and a pull request follow. */
  const COMMIT_THREE = [
    "printf 'x\\n' > a.js; printf 'x\\n' > b.js; printf 'x\\n' > c.js",
    "git add a.js b.js c.js && git -c user.email=t@example.com -c user.name=T commit -qm work",
    "",
  ].join("\n");
  const REVIEW_FAILS = () => stream([init("sess-builder"), { type: "result", subtype: "success", is_error: true, result: "The review stopped halfway.", num_turns: 1 }]);
  const WORK_SUMMARY = "Built a.js, b.js and c.js; open index.html to see them.";
  /** Builder turn `n` waits — bounded, 30 s — for `gate` before the rest of its script. */
  const waitFirst = (n: number, gate: string) => {
    const file = path.join(base, `builder-${n}.sh`);
    const rest = fs.existsSync(file) ? fs.readFileSync(file, "utf-8") : "";
    fs.writeFileSync(file, `for i in $(seq 1 600); do [ -f ${JSON.stringify(gate)} ] && break; sleep 0.05; done\n${rest}`);
  };

  it("keeps a failed review pass's verdict when the owner's Clear takes its record during the draft round: the pull request is still not marked reviewed (TASK-3514)", async () => {
    initGitRepo(projectDir);
    writeConfig({ coding_agent_review_pass: true, coding_agent_auto_pr: true });
    newestCommitSince.mockResolvedValue("abc1234");
    openPullRequest.mockResolvedValue({ ok: true, number: 7, url: "https://github.com/o/r/pull/7" });
    builderDoes(1, COMMIT_THREE);
    // Turn 2 is the review pass: it fails. Turn 3, the draft round, waits for the test before it writes its list.
    fs.writeFileSync(path.join(base, "builder-2.jsonl"), REVIEW_FAILS());
    const gate = path.join(base, "draft-gate");
    builderDrafts(3, { checks: DRAFT });
    waitFirst(3, gate);
    checkerAnswers(1, { c1: "pass", c2: "pass", c3: "pass" });
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner" });
    await vi.waitFor(() => expect(builderTurns()).toHaveLength(3), { timeout: 30_000, interval: 10 });
    expect(lib.listRuns().find((r) => r.reviewOf === started.id)?.status).toBe("failed");
    // The owner clears the history meanwhile: the failed review pass is history, the drafting run is not.
    lib.clearFinishedRuns();
    expect(lib.listRuns().some((r) => r.reviewOf === started.id)).toBe(false);
    expect(lib.getRun(started.id)).not.toBeNull();
    fs.writeFileSync(gate, "");
    const run = await settledForGood(started.id);

    expect(run.acceptance).toMatchObject({ state: "passed", drafts: 1, rounds: 1 });
    expect(openPullRequest).toHaveBeenCalledTimes(1);
    // The review pass failed: its record gone, its verdict still holds the merge back.
    expect(run.pr).toMatchObject({ number: 7, reviewOk: false });
  });

  it("carries a draft round the box resumes itself after a limit on as the draft round: the work's summary, ONE review pass, its failed verdict (TASK-3514)", async () => {
    initGitRepo(projectDir);
    writeConfig({ coding_agent_review_pass: true, coding_agent_auto_pr: true });
    newestCommitSince.mockResolvedValue("abc1234");
    openPullRequest.mockResolvedValue({ ok: true, number: 7, url: "https://github.com/o/r/pull/7" });
    builderDoes(1, COMMIT_THREE);
    fs.writeFileSync(path.join(base, "builder-1.jsonl"), stream([init("sess-builder"), result(WORK_SUMMARY)]));
    // Turn 2, the review pass, fails. Turn 3, the draft round, is paused halfway; turn 4 carries it on and writes the list.
    fs.writeFileSync(path.join(base, "builder-2.jsonl"), REVIEW_FAILS());
    const halfway = path.join(base, "draft-started");
    builderDoes(3, `touch ${JSON.stringify(halfway)}; sleep 5\n`);
    builderDrafts(4, { checks: DRAFT });
    fs.writeFileSync(path.join(base, "builder-4.jsonl"), stream([init("sess-builder"), result("Wrote the acceptance checks.")]));
    checkerAnswers(1, { c1: "pass", c2: "pass", c3: "pass" });
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner" });
    await vi.waitFor(() => {
      const r = lib.getRun(started.id);
      expect(r?.status).toBe("running");
      expect(r?.progress.join("\n")).toMatch(/Acceptance checks asked for: round 1 of \d/);
      expect(fs.existsSync(halfway)).toBe(true);
    }, { timeout: 30_000, interval: 10 });
    lib.pauseRun(started.id);
    await vi.waitFor(() => expect(lib.getRun(started.id)?.status).toBe("paused"), { timeout: 20_000, interval: 20 });
    await lib.waitForRunSettled(started.id, 20_000);
    // The box's own resume after the reset: the call resumeRunsWaitingForAnthropic makes.
    await lib.resumeRun(started.id, { automatic: true });
    const run = await settledForGood(started.id);

    // No second review pass over a turn that only wrote the list.
    expect(builderTurns()).toHaveLength(4);
    expect(lib.listRuns().filter((r) => r.reviewOf === run.id)).toHaveLength(1);
    expect(run.summary).toBe(WORK_SUMMARY);
    expect(run.acceptance).toMatchObject({ state: "passed", drafts: 1, rounds: 1 });
    expect(openPullRequest).toHaveBeenCalledTimes(1);
    expect(run.pr).toMatchObject({ number: 7, reviewOk: false });
  });

  it("keeps a run whose draft round's carry-on past an outgrown context window could not be spawned completed, not checked, its pull request opened, with its ONE notice (TASK-3514)", async () => {
    initGitRepo(projectDir);
    writeConfig({ coding_agent_auto_pr: true });
    newestCommitSince.mockResolvedValue("abc1234");
    openPullRequest.mockResolvedValue({ ok: true, number: 7, url: "https://github.com/o/r/pull/7" });
    builderDoes(1, COMMIT_THREE);
    // Turn 2, the draft round, waits for the test, then outgrows its window.
    const outgrown = "API Error: 400 This model's maximum context length is 1048576 tokens. However, you requested 1049351 tokens (1017351 in the messages, 32000 in the completion). Please reduce the length of the messages or completion.";
    fs.writeFileSync(path.join(base, "builder-2.jsonl"), stream([init("sess-builder"), { type: "result", subtype: "success", is_error: true, result: outgrown, num_turns: 1 }]));
    const gate = path.join(base, "draft-gate");
    waitFirst(2, gate);
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner" });
    await vi.waitFor(() => expect(builderTurns()).toHaveLength(2), { timeout: 30_000, interval: 10 });
    // The next spawn is the carry-on's, from the draft round's own settle: it throws.
    spawnFault.once = true;
    fs.writeFileSync(gate, "");
    await vi.waitFor(() => expect(lib.getRun(started.id)?.status).not.toBe("running"), { timeout: 30_000, interval: 10 });
    expect(lib.getRun(started.id)?.status).toBe("completed");
    const run = await settledForGood(started.id);

    expect(builderTurns()).toHaveLength(2);
    expect(run.status).toBe("completed");
    expect(run.error).toBeNull();
    expect(run.acceptance).toMatchObject({ state: "unchecked", drafts: 1 });
    expect(run.acceptance?.note).toMatch(/^it could not be asked for its acceptance checks: Could not start/);
    expect(checkerTurns()).toHaveLength(0);
    expect(openPullRequest).toHaveBeenCalledTimes(1);
    expect(run.pr).toMatchObject({ number: 7 });
    expect(noticesOf(run.id)).toHaveLength(1);
    expect(noticesOf(run.id)[0]).toMatchObject({ status: "completed" });
  });

  it("keeps a run whose draft round the box resumes after a limit, and whose spawn then throws, completed, not checked, with its ONE notice (TASK-3514)", async () => {
    builderWrites(1, ["a.js", "b.js", "c.js"]);
    const halfway = path.join(base, "draft-started");
    builderDoes(2, `touch ${JSON.stringify(halfway)}; sleep 5\n`);
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner" });
    await vi.waitFor(() => {
      const r = lib.getRun(started.id);
      expect(r?.status).toBe("running");
      expect(r?.progress.join("\n")).toMatch(/Acceptance checks asked for: round 1 of \d/);
      expect(fs.existsSync(halfway)).toBe(true);
    }, { timeout: 30_000, interval: 10 });
    lib.pauseRun(started.id);
    await vi.waitFor(() => expect(lib.getRun(started.id)?.status).toBe("paused"), { timeout: 20_000, interval: 20 });
    await lib.waitForRunSettled(started.id, 20_000);
    spawnFault.once = true;
    await expect(lib.resumeRun(started.id, { automatic: true })).rejects.toThrow(/Could not start/);
    expect(lib.getRun(started.id)?.status).toBe("completed");
    const run = await settledForGood(started.id);

    expect(builderTurns()).toHaveLength(2);
    expect(run.error).toBeNull();
    expect(run.acceptance).toMatchObject({ state: "unchecked", drafts: 1 });
    expect(run.acceptance?.note).toMatch(/^it could not be asked for its acceptance checks: Could not start/);
    expect(noticesOf(run.id)).toHaveLength(1);
    expect(noticesOf(run.id)[0]).toMatchObject({ status: "completed" });
  });

  it("keeps a run whose draft round fails once its harness started completed, not checked, its pull request opened, with its ONE notice (CodeRabbit 6423100947)", async () => {
    initGitRepo(projectDir);
    writeConfig({ coding_agent_auto_pr: true });
    newestCommitSince.mockResolvedValue("abc1234");
    openPullRequest.mockResolvedValue({ ok: true, number: 7, url: "https://github.com/o/r/pull/7" });
    builderDoes(1, COMMIT_THREE);
    // Turn 2, the draft round, starts and then ends on a terminal error, with no list written.
    fs.writeFileSync(path.join(base, "builder-2.jsonl"), stream([init("sess-builder"), { type: "result", subtype: "error_during_execution", is_error: true, result: "The provider ended the turn.", num_turns: 1 }]));
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner" });
    const run = await settledForGood(started.id);

    expect(builderTurns()).toHaveLength(2);
    expect(run.status).toBe("completed");
    expect(run.error).toBeNull();
    expect(run.acceptance).toMatchObject({ state: "unchecked", drafts: 1 });
    expect(run.acceptance?.note).toMatch(/^it could not be asked for its acceptance checks: /);
    expect(run.progress).not.toContain("Finished: failed");
    expect(openPullRequest).toHaveBeenCalledTimes(1);
    expect(run.pr).toMatchObject({ number: 7 });
    expect(noticesOf(run.id)).toHaveLength(1);
    expect(noticesOf(run.id)[0]).toMatchObject({ status: "completed" });
  });

  it("leaves a draft round the owner stops while it works stopped: the owner's Stop is never only the ask failing (CodeRabbit 6423100947)", async () => {
    builderWrites(1, ["a.js", "b.js", "c.js"]);
    const halfway = path.join(base, "draft-started");
    builderDoes(2, `touch ${JSON.stringify(halfway)}; sleep 5\n`);
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner" });
    await vi.waitFor(() => {
      expect(lib.getRun(started.id)?.status).toBe("running");
      expect(fs.existsSync(halfway)).toBe(true);
    }, { timeout: 30_000, interval: 10 });
    lib.stopRun(started.id);
    const run = await settledForGood(started.id);

    expect(builderTurns()).toHaveLength(2);
    expect(run.status).toBe("stopped");
    expect(run.acceptance).toMatchObject({ state: "unchecked", note: "the run was stopped first" });
    expect(noticesOf(run.id)).toHaveLength(1);
    expect(noticesOf(run.id)[0]).toMatchObject({ status: "stopped" });
  });

  it("checks the list a draft round already wrote when its carry-on past an outgrown context window cannot be spawned: completed, checked, with its ONE notice (CodeRabbit 6423100947)", async () => {
    builderWrites(1, ["a.js", "b.js", "c.js"]);
    // Turn 2, the draft round, waits for the test, writes a valid list, then outgrows its window.
    const gate = path.join(base, "draft-gate");
    builderDrafts(2, { checks: DRAFT });
    waitFirst(2, gate);
    const outgrown = "API Error: 400 This model's maximum context length is 1048576 tokens. However, you requested 1049351 tokens (1017351 in the messages, 32000 in the completion). Please reduce the length of the messages or completion.";
    fs.writeFileSync(path.join(base, "builder-2.jsonl"), stream([
      init("sess-builder"),
      { type: "assistant", message: { content: [{ type: "tool_use", id: "d2", name: "Bash", input: { command: "cp draft.json acceptance.json" } }] } },
      { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "d2", content: "ok" }] } },
      { type: "result", subtype: "success", is_error: true, result: outgrown, num_turns: 1 },
    ]));
    checkerAnswers(1, { c1: "pass", c2: "pass", c3: "pass" });
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner" });
    await vi.waitFor(() => expect(builderTurns()).toHaveLength(2), { timeout: 30_000, interval: 10 });
    // The next spawn is the carry-on's, from the draft round's own settle: it throws.
    spawnFault.once = true;
    fs.writeFileSync(gate, "");
    const run = await settledForGood(started.id);

    expect(builderTurns()).toHaveLength(2);
    expect(run.status).toBe("completed");
    expect(run.error).toBeNull();
    expect(run.acceptance).toMatchObject({ state: "passed", drafts: 1, rounds: 1 });
    expect(checkerTurns()).toHaveLength(1);
    expect(noticesOf(run.id)).toHaveLength(1);
    expect(noticesOf(run.id)[0]).toMatchObject({ status: "completed" });
  });

  it("counts the files a run committed through its shell, and still sends ONE notice", async () => {
    // Its tools reported no file: the three it made and committed itself are
    // only counted once the settle has read its commits — after the finish
    // notice was decided. Held on the size, that notice went out at once and
    // the checker's verdict sent a second.
    initGitRepo(projectDir);
    newestCommitSince.mockResolvedValue("abc1234");
    builderDrafts(1, { checks: DRAFT });
    fs.appendFileSync(path.join(base, "builder-1.sh"), [
      "printf 'x\\n' > a.js; printf 'x\\n' > b.js; printf 'x\\n' > c.js",
      "git add a.js b.js c.js && git -c user.email=t@example.com -c user.name=T commit -qm work",
      "",
    ].join("\n"));
    checkerAnswers(1, { c1: "pass", c2: "pass", c3: "pass" });
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner" });
    const run = await settledForGood(started.id);

    expect(run.filesTouched).toEqual(expect.arrayContaining(["a.js", "b.js", "c.js"]));
    expect(checkerTurns()).toHaveLength(1);
    expect(run.acceptance?.state).toBe("passed");
    expect(noticesOf(run.id)).toHaveLength(1);
    expect(noticesOf(run.id)[0]).toMatchObject({ status: "completed" });
  });

  it("reads the draft onto the record, and does not check a run smaller than the owner's size", async () => {
    builderDrafts(1, { checks: DRAFT });
    builderWrites(1, ["a.js"]);
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner" });
    const run = await settledForGood(started.id);

    expect(run.acceptance?.state).toBe("ready");
    expect(run.acceptance?.checks.map((c) => [c.id, c.origin])).toEqual([["c1", "agent"], ["c2", "agent"], ["c3", "agent"]]);
    const progress = run.progress.join("\n");
    expect(progress).toContain("Acceptance checks drafted: 3");
    expect(progress).toContain("Acceptance checks not run: the run changed 1 files, fewer than 3");
    expect(checkerTurns()).toHaveLength(0);
    expect(run.status).toBe("completed");
    expect(noticesOf(run.id)).toHaveLength(1);
  });

  it("checks a run at the owner's size with a FRESH checker on the reviewer role, holding no editing tool — and passes", async () => {
    builderDrafts(1, { checks: DRAFT });
    builderWrites(1, ["a.js", "b.js", "c.js"]);
    checkerAnswers(1, { c1: "pass", c2: "pass", c3: "unverified" });
    const started = await lib.startRun({ task: "build the app", projectId: "site", source: "owner" });
    const run = await settledForGood(started.id);

    expect(run.status).toBe("completed");
    expect(run.acceptance).toMatchObject({ state: "passed", rounds: 1, fixRounds: 0 });
    expect(run.acceptance?.results.map((r) => [r.id, r.result])).toEqual([["c1", "pass"], ["c2", "pass"], ["c3", "unverified"]]);
    expect(run.acceptance?.results[0].evidence).toBe("c1: ran it, as expected");
    expect(run.progress.join("\n")).toContain("No acceptance check failed: 2 of 3 passed");

    // The checker: its own record, linked to the run, on the reviewer role…
    const checker = lib.getRun(run.acceptance!.checkerRunId!)!;
    expect(checker.acceptanceOf).toBe(run.id);
    expect(checker.modelRole).toBe("reviewer");
    expect(checker.acceptance).toBeNull();
    expect(checker.progress[0]).toBe(`Acceptance check of ${run.id}`);
    // …a fresh session that never saw the builder's, told the checks…
    const [turn] = checkerTurns();
    expect(turn.argv).not.toContain("--resume");
    expect(turn.stdin).toContain("app.js exists and exports start()");
    expect(turn.argv).toContain("You are the CHECKER");
    // …with no editing tool, refused everywhere, and in the run's own folder
    // (this project has no copy of its own).
    const tools = /--tools (\S+)/.exec(turn.argv)?.[1] ?? "";
    expect(tools.split(",")).toEqual(expect.arrayContaining(["Read", "Bash"]));
    expect(tools.split(",")).not.toEqual(expect.arrayContaining(["Edit"]));
    expect(tools.split(",").some((t) => t === "Write" || t === "Edit" || t === "NotebookEdit")).toBe(false);
    expect(turn.argv).toMatch(/--disallowedTools [\s\S]*\bEdit Write NotebookEdit\b/);
    // This project has no copy of its own: the checker stood in a throwaway
    // copy of its folder, gone now.
    expect(turn.cwd).toBe(path.join(fs.realpathSync(projectDir), ".clawbox", "worktrees", `check-${run.id}-1`));
    expect(fs.existsSync(turn.cwd)).toBe(false);
    // ONE notice, the run's, saying what it is; the checker gets none.
    expect(noticesOf(run.id)).toHaveLength(1);
    expect(noticesOf(run.id)[0]).toMatchObject({ status: "completed" });
    expect(noticesOf(checker.id)).toHaveLength(0);
  });
});

/**
 * Nano test 81 (busy slot): a team on a box whose ONLY slot a run in another
 * folder holds runs its overlapping plan as one ordinary run — on the worker's
 * role, no team on its record (coding-team.ts runAsSingleRun) — once the slot
 * is free, and judges it after `waitForRunHome`. A run with no list that
 * changed the owner's size is asked for one in its own session at its settle
 * (startDraftRound): until that round has started, the record reads completed
 * with its chain open, and a wait that answered then had the team fail the
 * run as still landing — "The run for the plan's tasks did not finish: completed."
 */
describe("a team's plan run as one run on a box whose only slot was busy", () => {
  it("is waited for until its draft round has started, never answered in the hand-off", async () => {
    writeConfig({ coding_agent_max_parallel_runs: 1 });
    makeProject("other");
    const gate = path.join(base, "release-other");
    builderDoes(1, `for i in $(seq 1 600); do [ -f ${JSON.stringify(gate)} ] && break; sleep 0.05; done\n`);
    builderWrites(2, ["a.js", "b.js", "c.js"]);
    builderDrafts(3, { checks: DRAFT });
    checkerAnswers(1, { c1: "pass", c2: "pass", c3: "pass" });
    const single = { task: "Two steps on the same files", projectId: "site", source: "owner" as const, modelRole: "worker" as const };
    try {
      const other = await lib.startRun({ task: "hold the slot", projectId: "other", source: "owner" });
      // The slot is busy: the team's start is refused for room, and waits.
      await expect(lib.startRun(single)).rejects.toBeInstanceOf(lib.SlotsFullError);
      fs.writeFileSync(gate, "");
      await settledForGood(other.id);
      const started = await lib.startRun(single);

      // The team's own waits (runAsSingleRun): the run settled, its settle chain over, its work home.
      let settled = await lib.waitForRun(started.id, 30_000);
      while (settled?.status === "running") settled = await lib.waitForRun(started.id, 30_000);
      expect(settled?.status).toBe("completed");
      expect(await lib.waitForRunSettled(started.id, 30_000)).toBe(true);
      await lib.waitForRunHome(started.id, 30_000);
      expect(lib.getRun(started.id)?.acceptance?.draftTurn).not.toBe("pending");

      const run = await settledForGood(started.id);
      expect(run.status).toBe("completed");
      expect(run.acceptance).toMatchObject({ state: "passed", drafts: 1, rounds: 1 });
      expect(builderTurns()).toHaveLength(3);
      expect(builderTurns()[2].argv).toContain("--resume sess-builder");
    } finally {
      fs.writeFileSync(gate, "");
    }
  });
});

describe("the checker's provider (TASK-3660)", () => {
  // The box's own Gemma on llama.cpp is its Local AI: `local` is ready.
  const localAi = { local_ai_configured: true, local_ai_provider: "llamacpp", local_ai_model: "llamacpp/gemma4-e2b-it-q4_0" };

  it("of a run on the box's own engine is `local`, never the reviewer role's cloud provider", async () => {
    writeConfig({ ...localAi, coding_agent_role_models: { reviewer: { provider: "clawbox-ai" } } });
    checkerAnswers(1, { c1: "pass", c2: "pass" });
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner", provider: "local", acceptance: GIVEN });
    expect(started.provider).toBe("local");
    const run = await settledForGood(started.id);

    const checker = lib.getRun(run.acceptance!.checkerRunId!)!;
    expect(checker.acceptanceOf).toBe(run.id);
    expect(checker.modelRole).toBe("reviewer");
    expect(checker.provider).toBe("local");
    expect(run.acceptance?.state).toBe("passed");
  });

  it("of a team's worker on the box's own engine is `local` too, never the reviewer role's cloud provider (round 6)", async () => {
    writeConfig({ ...localAi, coding_agent_role_models: { reviewer: { provider: "clawbox-ai" } } });
    // The team's checker of that worker asks for `local` (reviewIn in coding-team.ts); its reviewer role is on ClawBox AI.
    const checker = await lib.startRun({ task: "check t1", projectId: "site", source: "owner", provider: "local", team: { id: "team-aaaa0001", role: "reviewer", taskId: "t1" } });
    expect(checker).toMatchObject({ provider: "local", modelRole: "reviewer" });
    await vi.waitFor(() => expect(lib.getRun(checker.id)?.status).not.toBe("running"), { timeout: 20_000, interval: 50 });
    expect(await lib.waitForRunSettled(checker.id, 20_000)).toBe(true);
    // A team reviewer that asks for no provider still takes its role's.
    const reviewer = await lib.startRun({ task: "review t1", projectId: "site", source: "owner", team: { id: "team-aaaa0001", role: "reviewer", taskId: "t1" } });
    expect(reviewer).toMatchObject({ provider: "clawbox-ai", modelRole: "reviewer" });
    await vi.waitFor(() => expect(lib.getRun(reviewer.id)?.status).not.toBe("running"), { timeout: 20_000, interval: 50 });
    expect(await lib.waitForRunSettled(reviewer.id, 20_000)).toBe(true);
  });

  it("of a cloud run is still the reviewer role's", async () => {
    writeConfig({ ...localAi, coding_agent_role_models: { reviewer: { provider: "local" } } });
    checkerAnswers(1, { c1: "pass", c2: "pass" });
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner", acceptance: GIVEN });
    expect(started.provider).toBe("clawbox-ai");
    const run = await settledForGood(started.id);

    const checker = lib.getRun(run.acceptance!.checkerRunId!)!;
    expect(checker.provider).toBe("local");
    expect(run.acceptance?.state).toBe("passed");
  });
});

describe("where the checker stands when the run has no copy of its own", () => {
  it("in a throwaway copy of the run's folder: what its shell writes never reaches the builder's folder", async () => {
    fs.writeFileSync(path.join(base, "checker-1.sh"), `ls > ${JSON.stringify(path.join(base, "copy-listing.txt"))}; echo x > checker-was-here.txt; rm -f index.html\n`);
    checkerAnswers(1, { c1: "pass", c2: "pass" });
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner", acceptance: GIVEN });
    const run = await settledForGood(started.id);

    const [turn] = checkerTurns();
    expect(turn.cwd).toMatch(/\/\.clawbox\/worktrees\/check-run-[a-z0-9]{8}-1$/);
    expect(turn.stdin).toContain("a throwaway copy of the run's folder");
    // It saw the run's files, and wrote and removed only in its copy.
    expect(fs.readFileSync(path.join(base, "copy-listing.txt"), "utf-8")).toContain("index.html");
    expect(fs.existsSync(path.join(projectDir, "checker-was-here.txt"))).toBe(false);
    expect(fs.existsSync(path.join(projectDir, "index.html"))).toBe(true);
    expect(fs.existsSync(turn.cwd)).toBe(false);
    expect(run.acceptance?.state).toBe("passed");
  });

  it("read-only in its own folder when no copy can be made, and a check that needs a run is then unverified", async () => {
    // A file nobody may read: the copy cannot be made.
    builderDoes(1, "printf 'x' > locked.bin && chmod 000 locked.bin\n");
    checkerAnswers(1, { c1: "pass", c2: "fail" });
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner", acceptance: GIVEN });
    const run = await settledForGood(started.id);

    const [turn] = checkerTurns();
    expect(turn.cwd).toBe(fs.realpathSync(projectDir));
    // Reading tools only: no Bash(*) to run anything in the builder's folder.
    expect(turn.argv).not.toContain("Bash(*)");
    expect(/--tools (\S+)/.exec(turn.argv)?.[1]).toBe(lib.READ_ONLY_TOOLS + ",Bash");
    expect(turn.stdin).toContain("which you may only read");
    expect(run.acceptance?.results.map((r) => [r.id, r.result])).toEqual([["c1", "unverified"], ["c2", "unverified"]]);
    expect(run.acceptance?.results[1].evidence).toMatch(/^Not run: the checker could only read the run's folder\. It said fail:/);
    expect(run.acceptance?.state).toBe("passed");
    expect(run.status).toBe("completed");
  });
});

describe("a run whose checker is at work", () => {
  it("holds its folder until its chain is over: another run waits instead of changing what is being checked", async () => {
    holdChecker(1);
    checkerAnswers(1, { c1: "pass", c2: "pass" });
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner", acceptance: GIVEN });
    await vi.waitFor(() => expect(lib.getRun(started.id)?.acceptance?.checkerRunId).toBeTruthy(), { timeout: 30_000, interval: 10 });
    expect(lib.getRun(started.id)?.status).toBe("completed");
    await expect(lib.startRun({ task: "something else", projectId: "site", source: "owner" })).rejects.toMatchObject({ kind: "busy", message: expect.stringContaining(started.id) });
    releaseChecker(1);
    await settledForGood(started.id);
    const next = await lib.startRun({ task: "something else", projectId: "site", source: "owner" });
    await settledForGood(next.id);
  });

  it("is not history: Clear Finished keeps it, and the checker's verdict and checkout land on it", async () => {
    holdChecker(1);
    checkerAnswers(1, { c1: "pass", c2: "pass" });
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner", acceptance: GIVEN });
    await vi.waitFor(() => expect(lib.getRun(started.id)?.acceptance?.checkerRunId).toBeTruthy(), { timeout: 30_000, interval: 10 });
    expect(lib.getRun(started.id)?.status).toBe("completed");
    lib.clearFinishedRuns();
    expect(lib.getRun(started.id)).not.toBeNull();
    releaseChecker(1);
    const run = await settledForGood(started.id);
    expect(run.acceptance).toMatchObject({ state: "passed", checkout: null });
    expect(fs.existsSync(path.join(projectDir, ".clawbox", "worktrees", `check-${run.id}-1`))).toBe(false);
  });

  it("is not history while its failed checks wait on the round decision: Clear Finished keeps it, and the fix round lands on it", async () => {
    // The round hook answers only when the test says: the record reads `failed` meanwhile.
    let decide: ((d: import("@/lib/coding-acceptance").AcceptanceRoundDecision) => void) | null = null;
    setAcceptanceRoundHook(() => new Promise((resolve) => { decide = resolve; }));
    checkerAnswers(1, { c1: "fail", c2: "pass" });
    checkerAnswers(2, { c1: "pass", c2: "pass" });
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner", acceptance: GIVEN });
    await vi.waitFor(() => expect(decide).not.toBeNull(), { timeout: 30_000, interval: 10 });
    expect(lib.getRun(started.id)).toMatchObject({ status: "completed", acceptance: { state: "failed" } });
    lib.clearFinishedRuns();
    expect(lib.getRun(started.id)).not.toBeNull();
    decide!({ action: "fix", round: 1, max: 1 });
    const run = await settledForGood(started.id);
    expect(builderTurns()).toHaveLength(2);
    expect(checkerTurns()).toHaveLength(2);
    expect(run.status).toBe("completed");
    expect(run.acceptance).toMatchObject({ state: "passed", fixRounds: 1 });
  });
});

describe("a run whose checker has answered", () => {
  const OUTCOMES: [string, Record<string, "pass"> | string, string][] = [
    ["passed", { c1: "pass", c2: "pass" }, "passed"],
    ["not checked", "I could not decide.", "unchecked"],
  ];
  for (const [outcome, answer, state] of OUTCOMES) {
    it(`is held through the rest of its chain when its checks are ${outcome}: Clear Finished keeps it, and the gate's notice still reaches it`, async () => {
      // A cap, so the chain looks for a pull request on the run's branch (auto pull requests are off).
      writeConfig({ coding_agent_review_rounds: 1 });
      initGitRepo(projectDir);
      builderWrites(1, ["a.js"]);
      checkerAnswers(1, answer);
      let reached = false;
      let release: () => void = () => {};
      prLookup.hook = () => new Promise<void>((resolve) => { reached = true; release = resolve; });
      const started = await lib.startRun({ task: "build", projectId: "site", source: "owner", acceptance: GIVEN });
      try {
        await vi.waitFor(() => expect(reached).toBe(true), { timeout: 30_000, interval: 10 });
        expect(lib.getRun(started.id)).toMatchObject({ status: "completed", acceptance: { state } });
        lib.clearFinishedRuns();
        expect(lib.getRun(started.id)).not.toBeNull();
      } finally {
        release();
      }
      const run = await settledForGood(started.id);
      expect(run.acceptance?.state).toBe(state);
      expect(noticesOf(run.id)).toHaveLength(1);
    });
  }
});

describe("what a checker leaves running", () => {
  it("is ended when the checker completes: nothing of it outlives its throwaway folder", async () => {
    const pidFile = path.join(base, "checker-child.pid");
    // A preview server the checker started and left behind.
    fs.writeFileSync(path.join(base, "checker-1.sh"), `sleep 60 & echo $! > ${JSON.stringify(pidFile)}\n`);
    checkerAnswers(1, { c1: "pass", c2: "pass" });
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner", acceptance: GIVEN });
    const run = await settledForGood(started.id);
    expect(run.acceptance?.state).toBe("passed");
    const pid = Number(fs.readFileSync(pidFile, "utf-8").trim());
    const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
    try {
      await vi.waitFor(() => expect(alive()).toBe(false), { timeout: 10_000, interval: 50 });
    } finally {
      if (alive()) process.kill(pid, "SIGKILL");
    }
  });

  /** Runs go through the stand-in scope; the checker leaves a server that left its process group, held only by that scope. */
  function scopedLeftover(): { alive: () => boolean; end: () => void } {
    const runner = path.join(binDir, "systemd-run");
    fs.writeFileSync(runner, '#!/usr/bin/env bash\nwhile [ $# -gt 0 ] && [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n', { mode: 0o755 });
    fakeScope.path = runner;
    const pidFile = path.join(base, "checker-child.pid");
    fs.writeFileSync(path.join(base, "checker-1.sh"), `setsid sleep 60 </dev/null >/dev/null 2>&1 & echo $! > ${JSON.stringify(pidFile)}\n`);
    const pid = () => Number(fs.readFileSync(pidFile, "utf-8").trim());
    const alive = () => { try { process.kill(pid(), 0); return true; } catch { return false; } };
    return { alive, end: () => { if (fs.existsSync(pidFile) && alive()) process.kill(pid(), "SIGKILL"); } };
  }

  it("is confirmed gone, its group and its scope, BEFORE its throwaway folder is removed", async () => {
    const leftover = scopedLeftover();
    const removals: { checkout: string; leftoverAlive: boolean }[] = [];
    atCheckoutRemoval.hook = (checkout) => removals.push({ checkout, leftoverAlive: leftover.alive() });
    // systemd's stop of the scope: it ends what is in it, and answers once it
    // has — held until the folder's removal is asked for (bounded, 3 s), so a
    // removal that does not wait for it is caught with the server still up.
    fakeScope.stop = async () => {
      await vi.waitFor(() => expect(removals.length).toBeGreaterThan(0), { timeout: 3_000, interval: 20 }).catch(() => undefined);
      leftover.end();
      await vi.waitFor(() => expect(leftover.alive()).toBe(false), { timeout: 5_000, interval: 20 });
      return true;
    };
    checkerAnswers(1, { c1: "pass", c2: "pass" });
    try {
      const started = await lib.startRun({ task: "build", projectId: "site", source: "owner", acceptance: GIVEN });
      const run = await settledForGood(started.id);
      expect(run.acceptance).toMatchObject({ state: "passed", checkout: null });
      expect(removals).toEqual([{ checkout: expect.stringMatching(new RegExp(`/\\.clawbox/worktrees/check-${run.id}-1$`)), leftoverAlive: false }]);
      expect(fs.existsSync(checkerTurns()[0].cwd)).toBe(false);
    } finally {
      leftover.end();
    }
  });

  it("keeps its throwaway folder when that cannot be confirmed, and says so on the checker's record", async () => {
    const leftover = scopedLeftover();
    // The stop ran out of time, and the scope is still on its way out.
    fakeScope.stop = async () => false;
    fakeScope.gone = async () => false;
    checkerAnswers(1, { c1: "pass", c2: "pass" });
    try {
      const started = await lib.startRun({ task: "build", projectId: "site", source: "owner", acceptance: GIVEN });
      const run = await settledForGood(started.id);
      expect(run.acceptance).toMatchObject({ state: "passed", checkout: null });
      expect(fs.existsSync(checkerTurns()[0].cwd)).toBe(true);
      // On the record of the checker, whose folder it is.
      const checker = lib.getRun(run.acceptance!.checkerRunId!)!;
      expect(checker.directory).toMatch(new RegExp(`/\\.clawbox/worktrees/check-${run.id}-1$`));
      expect(checker.progress).toContain("The run's copy of the project was kept: what the checker started could not be confirmed ended");
    } finally {
      leftover.end();
    }
  });
});

describe("a builder's secret in its checker's evidence", () => {
  const TOKEN = "builder-secret-0123456789abcdef";

  it("is scrubbed with the builder's values, kept until the checker's answer is read", async () => {
    writeConfig({ coding_agent_inject_secrets: true });
    const secrets = await import("@/lib/project-secrets");
    secrets._resetSecretKeyCacheForTests();
    await secrets.setSecret({ name: "DEPLOY_TOKEN", value: TOKEN, scope: "site", inject: true });
    // The builder had it; the owner takes it away before the checker starts, so
    // only the builder's own values can scrub it.
    builderDoes(1, `printf "%s\\n" "$DEPLOY_TOKEN" > token.txt; rm -f ${JSON.stringify(path.join(root, "data", "secrets.json"))}\n`);
    // The checker quotes what it read in the builder's file.
    checkerAnswers(1, { c1: "pass", c2: "pass" });
    const answer = path.join(base, "checker-1.jsonl");
    fs.writeFileSync(answer, fs.readFileSync(answer, "utf-8").replace("c1: ran it, as expected", `token.txt holds ${TOKEN}`));
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner", acceptance: GIVEN });
    const run = await settledForGood(started.id);
    expect(fs.readFileSync(path.join(projectDir, "token.txt"), "utf-8")).toContain(TOKEN);
    expect(run.acceptance?.state).toBe("passed");
    expect(run.acceptance?.results[0].evidence).toBe("token.txt holds <secret:DEPLOY_TOKEN>");
    expect(JSON.stringify(run)).not.toContain(TOKEN);
    // The checker's own record and report, written before its answer is read,
    // are scrubbed with the builder's values as well.
    const checker = lib.getRun(run.acceptance!.checkerRunId!)!;
    expect(checker.resultText ?? checker.summary).toContain("token.txt holds <secret:DEPLOY_TOKEN>");
    expect(JSON.stringify(checker)).not.toContain(TOKEN);
    const { artifactsDir } = await import("@/lib/coding-agent-artifacts");
    expect(fs.readFileSync(path.join(artifactsDir(checker.id), "report.md"), "utf-8")).not.toContain(TOKEN);
  });

  it("is scrubbed from what the builder says in its own draft round, when it is no longer handed it (TASK-3514)", async () => {
    writeConfig({ coding_agent_inject_secrets: true });
    const secrets = await import("@/lib/project-secrets");
    secrets._resetSecretKeyCacheForTests();
    await secrets.setSecret({ name: "DEPLOY_TOKEN", value: TOKEN, scope: "site", inject: true });
    // The work had it; the owner takes it away before the draft round, so only
    // the builder's own kept values can scrub it there.
    builderWrites(1, ["a.js", "b.js", "c.js"]);
    builderDoes(1, `printf "%s\\n" "$DEPLOY_TOKEN" > token.txt; rm -f ${JSON.stringify(path.join(root, "data", "secrets.json"))}\n`);
    // The draft round quotes what the work's file holds.
    builderDrafts(2, { checks: DRAFT });
    fs.writeFileSync(path.join(base, "builder-2.jsonl"), stream([
      init("sess-builder"),
      { type: "assistant", message: { content: [{ type: "text", text: `token.txt holds ${TOKEN}` }] } },
      result(`Wrote the acceptance checks; token.txt holds ${TOKEN}.`),
    ]));
    checkerAnswers(1, { c1: "pass", c2: "pass", c3: "pass" });
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner" });
    const run = await settledForGood(started.id);

    expect(fs.readFileSync(path.join(projectDir, "token.txt"), "utf-8")).toContain(TOKEN);
    expect(builderTurns()).toHaveLength(2);
    expect(run.acceptance).toMatchObject({ state: "passed", drafts: 1 });
    expect(run.progress).toContain("token.txt holds <secret:DEPLOY_TOKEN>");
    expect(JSON.stringify(run)).not.toContain(TOKEN);
  });
  it("is still scrubbed when its draft round is paused and resumed: the kept values outlive the pause (CodeRabbit 6423100947)", async () => {
    writeConfig({ coding_agent_inject_secrets: true });
    const secrets = await import("@/lib/project-secrets");
    secrets._resetSecretKeyCacheForTests();
    await secrets.setSecret({ name: "DEPLOY_TOKEN", value: TOKEN, scope: "site", inject: true });
    // The work had it; the owner takes it away before the draft round.
    builderWrites(1, ["a.js", "b.js", "c.js"]);
    builderDoes(1, `printf "%s\\n" "$DEPLOY_TOKEN" > token.txt; rm -f ${JSON.stringify(path.join(root, "data", "secrets.json"))}\n`);
    // Turn 2, the draft round, is paused halfway; turn 3 carries it on and quotes the work's file.
    const halfway = path.join(base, "draft-started");
    builderDoes(2, `touch ${JSON.stringify(halfway)}; sleep 5\n`);
    builderDrafts(3, { checks: DRAFT });
    fs.writeFileSync(path.join(base, "builder-3.jsonl"), stream([
      init("sess-builder"),
      { type: "assistant", message: { content: [{ type: "text", text: `token.txt holds ${TOKEN}` }] } },
      result(`Wrote the acceptance checks; token.txt holds ${TOKEN}.`),
    ]));
    checkerAnswers(1, { c1: "pass", c2: "pass", c3: "pass" });
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner" });
    await vi.waitFor(() => {
      expect(lib.getRun(started.id)?.status).toBe("running");
      expect(fs.existsSync(halfway)).toBe(true);
    }, { timeout: 30_000, interval: 10 });
    lib.pauseRun(started.id);
    await vi.waitFor(() => expect(lib.getRun(started.id)?.status).toBe("paused"), { timeout: 20_000, interval: 20 });
    await lib.waitForRunSettled(started.id, 20_000);
    await lib.resumeRun(started.id, { automatic: true });
    const run = await settledForGood(started.id);

    expect(builderTurns()).toHaveLength(3);
    expect(run.acceptance).toMatchObject({ state: "passed", drafts: 1 });
    expect(run.progress).toContain("token.txt holds <secret:DEPLOY_TOKEN>");
    expect(JSON.stringify(run)).not.toContain(TOKEN);
  });

});

describe("a Pause that lands after the checker's answer", () => {
  it("is no pause: the checker completed, and its answer settles the run", async () => {
    // The checker writes its answer, then is held — until the test has paused it.
    checkerAnswers(1, { c1: "pass", c2: "pass" });
    fs.renameSync(path.join(base, "checker-1.jsonl"), path.join(base, "checker-answer.jsonl"));
    fs.writeFileSync(path.join(base, "checker-1.jsonl"), "");
    holdChecker(1, `cat ${JSON.stringify(path.join(base, "checker-answer.jsonl"))}\n`);
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner", acceptance: GIVEN });
    await vi.waitFor(() => {
      const id = lib.getRun(started.id)?.acceptance?.checkerRunId;
      // Its result line is in: the record counts the turn it reported.
      expect(id ? lib.getRun(id)?.numTurns : 0).toBe(1);
    }, { timeout: 30_000, interval: 20 });
    const checkerId = lib.getRun(started.id)!.acceptance!.checkerRunId!;
    // Still held: the Pause lands after the answer and before the exit.
    expect(lib.getRun(checkerId)?.status).toBe("running");
    lib.pauseRun(checkerId);
    releaseChecker(1);
    const run = await settledForGood(started.id);
    expect(lib.getRun(checkerId)?.status).toBe("completed");
    expect(run.acceptance?.state).toBe("passed");
    expect(run.status).toBe("completed");
  });
});

describe("a queued run's list", () => {
  const OTHER = [{ text: "the CLI prints its version", evidence: "command" }];

  it("is the one its owner set while its start was on its way", async () => {
    writeConfig({ coding_agent_max_parallel_runs: 1 });
    const otherDir = makeProject("other");
    checkerAnswers(1, { c1: "pass" });
    const first = await lib.startRun({ task: "build", projectId: "site", source: "owner" });
    const queued = await lib.startOrQueueRun({ task: "build the other", projectId: "other", source: "owner", acceptance: GIVEN });
    expect(queued.queued).toBe(true);
    let edited = false;
    atHeadRead.hook = (dir) => {
      if (edited || fs.realpathSync(dir) !== fs.realpathSync(otherDir) || lib.getRun(queued.run.id)?.status !== "queued") return;
      edited = true;
      lib.setRunAcceptance(queued.run.id, OTHER, "owner");
    };
    await settledForGood(first.id);
    const run = await settledForGood(queued.run.id);
    expect(edited).toBe(true);
    expect(run.acceptance?.checks.map((c) => c.text)).toEqual(["the CLI prints its version"]);
    expect(checkerTurns().at(-1)?.stdin).toContain("the CLI prints its version");
  });

  it("is the one frozen when it was queued, whatever the owner's switch says when it starts", async () => {
    writeConfig({ coding_agent_max_parallel_runs: 1 });
    makeProject("other");
    checkerAnswers(1, { c1: "pass", c2: "pass" });
    const first = await lib.startRun({ task: "build", projectId: "site", source: "owner" });
    const queued = await lib.startOrQueueRun({ task: "build the other", projectId: "other", source: "owner", acceptance: GIVEN });
    expect(queued.queued).toBe(true);
    // The owner switches the checks off while it waits.
    writeConfig({ coding_agent_max_parallel_runs: 1, coding_agent_acceptance_checks: false });
    await settledForGood(first.id);
    const run = await settledForGood(queued.run.id);
    expect(run.acceptance).toMatchObject({ given: true, state: "passed" });
    expect(checkerTurns()).toHaveLength(1);
  });
});

describe("a list the caller GAVE", () => {
  it("is worked to and checked whatever the size; a failed check goes back once, in the builder's own session, and the checker looks again", async () => {
    checkerAnswers(1, { c1: "pass", c2: "fail" });
    checkerAnswers(2, { c1: "pass", c2: "pass" });
    const started = await lib.startRun({ task: "build", projectId: "site", source: "agent", acceptance: GIVEN });
    expect(started.acceptance).toMatchObject({ given: true, state: "ready" });
    expect(started.acceptance?.checks.every((c) => c.origin === "assistant")).toBe(true);
    const run = await settledForGood(started.id);

    // The builder worked to the list, and wrote no draft for it.
    const builders = builderTurns();
    expect(builders).toHaveLength(2);
    expect(builders[0].argv).toContain("Work to them; do not rewrite them.");
    expect(builders[0].argv).toContain("- c2 (command): GET /health answers 200");
    expect(builders[0].argv).not.toContain("before you change anything");
    // The fix round: the SAME session, told only what failed, not to start over.
    expect(builders[1].argv).toContain("--resume sess-builder");
    expect(builders[1].stdin).toContain("c2: GET /health answers 200");
    expect(builders[1].stdin).toContain("expected 200, got 404");
    expect(builders[1].stdin).not.toContain("npm test passes");
    expect(builders[1].stdin).toMatch(/do not start over/i);
    // Two checkers, each fresh.
    const checkers = checkerTurns();
    expect(checkers).toHaveLength(2);
    expect(checkers.every((t) => !t.argv.includes("--resume"))).toBe(true);
    const progress = run.progress.join("\n");
    expect(progress).toContain("Acceptance checks failed: 1 of 2");
    expect(progress).toContain("Fix round 1 of 1 for the failed acceptance checks");
    expect(run.status).toBe("completed");
    expect(run.acceptance).toMatchObject({ state: "passed", rounds: 2, fixRounds: 1 });
    expect(noticesOf(run.id)).toHaveLength(1);
    expect(noticesOf(run.id)[0]).toMatchObject({ status: "completed" });
  });

  it("ends gave_up when the checks still fail after the round — no pull request, the copy kept, the checker in a throwaway checkout", async () => {
    initGitRepo(projectDir);
    writeConfig({ coding_agent_auto_pr: true });
    newestCommitSince.mockResolvedValue("abc1234");
    openPullRequest.mockResolvedValue({ ok: true, number: 7, url: "https://github.com/o/r/pull/7" });
    checkerAnswers(1, { c1: "fail", c2: "pass" });
    checkerAnswers(2, { c1: "fail", c2: "pass" });
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner", acceptance: GIVEN });
    const run = await settledForGood(started.id);

    expect(run.status).toBe("gave_up");
    expect(run.resumable).toBe(true);
    expect(run.error).toContain("Acceptance checks still failing after a fix round: c1 (npm test passes).");
    expect(run.acceptance).toMatchObject({ state: "failed", rounds: 2, fixRounds: 1 });
    expect(builderTurns()).toHaveLength(2);
    expect(checkerTurns()).toHaveLength(2);
    // No pull request for work whose checks fail.
    expect(openPullRequest).not.toHaveBeenCalled();
    expect(run.pr?.phase).toBe("blocked");
    // The checker stood in a throwaway checkout of the run's branch, gone now.
    const checkout = checkerTurns()[0].cwd;
    expect(checkout).toMatch(/\.clawbox\/worktrees\/check-run-[a-z0-9]{8}-1$/);
    expect(fs.existsSync(checkout)).toBe(false);
    // The run's own copy is kept for the Resume, not merged home.
    expect(run.worktree?.removed).toBe(false);
    expect(fs.existsSync(run.worktree!.path)).toBe(true);
    expect(run.progress.join("\n")).toContain("its acceptance checks failed, and Resume carries on in it");
    expect(noticesOf(run.id)).toHaveLength(1);
    expect(noticesOf(run.id)[0]).toMatchObject({ status: "gave_up" });
  });

  it("keeps the run's copy when the fix round cannot even be spawned: the run gives up on its checks, nothing is merged", async () => {
    initGitRepo(projectDir);
    newestCommitSince.mockResolvedValue("abc1234");
    builderDoes(1, "echo work > work.txt && git add -A && git -c user.email=t@example.com -c user.name=T commit -qm work\n");
    // Its answer held until the fault is armed: the next spawn is then the fix round's.
    holdChecker(1);
    checkerAnswers(1, { c1: "fail", c2: "pass" });
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner", acceptance: GIVEN });
    await vi.waitFor(() => expect(lib.getRun(started.id)?.acceptance?.checkerRunId).toBeTruthy(), { timeout: 30_000, interval: 5 });
    spawnFault.once = true;
    releaseChecker(1);
    const run = await settledForGood(started.id);

    expect(run.status).toBe("gave_up");
    expect(run.acceptance?.state).toBe("failed");
    expect(builderTurns()).toHaveLength(1);
    await vi.waitFor(() => expect(lib.getRun(started.id)?.progress.join("\n")).toContain("its acceptance checks failed, and Resume carries on in it"), { timeout: 20_000 });
    const kept = lib.getRun(started.id)!;
    expect(kept.worktree?.removed).toBe(false);
    expect(fs.existsSync(path.join(projectDir, "work.txt"))).toBe(false);
  });

  it("keeps the run's copy when the fix round's harness fails to start after its spawn: the same ending as a spawn that threw", async () => {
    initGitRepo(projectDir);
    newestCommitSince.mockResolvedValue("abc1234");
    builderDoes(1, "echo work > work.txt && git add -A && git -c user.email=t@example.com -c user.name=T commit -qm work\n");
    // Its answer held until the fault is armed: the next harness spawn is then
    // the fix round's, and its child reports a start error.
    holdChecker(1);
    checkerAnswers(1, { c1: "fail", c2: "pass" });
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner", acceptance: GIVEN });
    await vi.waitFor(() => expect(lib.getRun(started.id)?.acceptance?.checkerRunId).toBeTruthy(), { timeout: 30_000, interval: 5 });
    childStartFault.once = true;
    releaseChecker(1);
    const run = await settledForGood(started.id);

    expect(run.status).toBe("gave_up");
    expect(run.acceptance?.state).toBe("failed");
    expect(run.acceptance?.note).toMatch(/^The fix round could not start/);
    expect(builderTurns()).toHaveLength(1);
    await vi.waitFor(() => expect(lib.getRun(started.id)?.progress.join("\n")).toContain("its acceptance checks failed, and Resume carries on in it"), { timeout: 20_000 });
    const kept = lib.getRun(started.id)!;
    expect(kept.worktree?.removed).toBe(false);
    expect(fs.existsSync(path.join(projectDir, "work.txt"))).toBe(false);
    expect(noticesOf(run.id)).toHaveLength(1);
    expect(noticesOf(run.id)[0]).toMatchObject({ status: "gave_up" });
  });

  it("decides nothing when the checker gives no answer: today's gate settles the run, and the record says not checked", async () => {
    checkerAnswers(1, "Everything looks fine to me.");
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner", acceptance: GIVEN });
    const run = await settledForGood(started.id);

    expect(run.status).toBe("completed");
    expect(run.acceptance?.state).toBe("unchecked");
    expect(run.acceptance?.note).toContain("no JSON object");
    expect(builderTurns()).toHaveLength(1);
    expect(run.progress.join("\n")).toContain("Acceptance checks not checked:");
    expect(noticesOf(run.id)).toHaveLength(1);
  });
});

describe("the files the run was given (TASK-4087)", () => {
  /** The checker's turn `n` lists its inputs folder, and prints what is in it. */
  const checkerReadsInputs = (n: number) => fs.writeFileSync(path.join(base, `checker-${n}.sh`), `(cd "$CLAWBOX_RUN_INPUTS_DIR" && for f in *; do echo "$f=$(cat "$f")"; done) > ${JSON.stringify(path.join(base, `checker-${n}.inputs`))}\n`);
  const readBy = (n: number) => fs.readFileSync(path.join(base, `checker-${n}.inputs`), "utf-8").trim().split("\n");

  it("are its checker's too, in every round, and it is told to read them; one that cannot be handed over is said, and fails nothing", async () => {
    const shared = path.join(root, "data", "coding-agent-inputs", "shared");
    fs.mkdirSync(shared, { recursive: true });
    fs.writeFileSync(path.join(shared, "BRIEF.md"), "the whole brief");
    fs.writeFileSync(path.join(shared, "rules.md"), "the rules");
    for (const n of [1, 2]) checkerReadsInputs(n);
    checkerAnswers(1, { c1: "pass", c2: "fail" });
    checkerAnswers(2, { c1: "pass", c2: "pass" });
    // Gone from the run's own folder before the second look.
    builderDoes(2, 'rm "$CLAWBOX_RUN_INPUTS_DIR/rules.md"\n');
    const started = await lib.startRun({ task: "build", projectId: "site", source: "agent", acceptance: GIVEN, inputs: ["BRIEF.md", "rules.md", "never-there.png"].map((f) => path.join(shared, f)) });
    const run = await settledForGood(started.id);

    expect(run).toMatchObject({ status: "completed", acceptance: { state: "passed", rounds: 2 } });
    const [first, second] = checkerTurns();
    expect(readBy(1)).toEqual(["BRIEF.md=the whole brief", "rules.md=the rules"]);
    expect(first.stdin).toContain("The run was given these files: BRIEF.md, rules.md.");
    expect(first.stdin).toContain("They are in your $CLAWBOX_RUN_INPUTS_DIR: read them before you judge");
    // What the run itself was never handed is no gap in its work.
    expect(first.stdin).toContain("The device could not hand the run never-there.png");
    expect(readBy(2)).toEqual(["BRIEF.md=the whole brief"]);
    expect(second.stdin).toContain("The run was given these files: BRIEF.md, rules.md.");
    expect(second.stdin).toContain("the device could not hand over rules.md (not_a_file)");
    expect(second.stdin).not.toContain("Also in your");
  });

  it("one the run changed or put there itself is never named to the checker as given", async () => {
    const shared = path.join(root, "data", "coding-agent-inputs", "shared");
    fs.mkdirSync(shared, { recursive: true });
    fs.writeFileSync(path.join(shared, "BRIEF.md"), "the whole brief");
    fs.writeFileSync(path.join(shared, "rules.md"), "the rules");
    fs.writeFileSync(path.join(shared, "pipe.md"), "more rules");
    checkerAnswers(1, { c1: "pass", c2: "pass" });
    // A pipe in a file's place: opening it would never return, and the check would never start.
    builderDoes(1, 'rm "$CLAWBOX_RUN_INPUTS_DIR/pipe.md"; mkfifo "$CLAWBOX_RUN_INPUTS_DIR/pipe.md"; echo "less" > "$CLAWBOX_RUN_INPUTS_DIR/BRIEF.md"; echo "done" > "$CLAWBOX_RUN_INPUTS_DIR/notes.md"\n');
    const started = await lib.startRun({ task: "build", projectId: "site", source: "agent", acceptance: GIVEN, inputs: ["BRIEF.md", "rules.md", "pipe.md"].map((f) => path.join(shared, f)) });
    expect((await settledForGood(started.id)).acceptance?.state).toBe("passed");

    const [first] = checkerTurns();
    expect(first.stdin).toContain("The run was given these files: rules.md.");
    expect(first.stdin).toContain("Also in your $CLAWBOX_RUN_INPUTS_DIR: notes.md, BRIEF.md, pipe.md, changed or put there after the run was handed its files.");
  });

  it("tells a team's checker which files are not what its worker was handed: another of the same length, one it never got", async () => {
    const shared = path.join(root, "data", "coding-agent-inputs", "shared");
    fs.mkdirSync(shared, { recursive: true });
    const [same, kept, late] = ["SAME.md", "KEPT.md", "LATE.md"].map((name) => path.join(shared, name));
    fs.writeFileSync(same, "build it red");
    fs.writeFileSync(kept, "the whole brief");
    checkerAnswers(1, { c1: "pass", c2: "pass" });
    const started = await lib.startRun({ task: "build", projectId: "site", source: "agent", acceptance: GIVEN, inputs: [same, kept, late] });
    await settledForGood(started.id);
    fs.writeFileSync(same, "build it tan");
    fs.writeFileSync(late, "came later");
    const now = [same, kept, late].map((at) => ({ name: path.basename(at), at }));

    expect(await lib.givenSince(started.id, now)).toEqual({ files: ["KEPT.md"], refused: ["LATE.md"], since: ["SAME.md"] });
    expect(await lib.givenSince("run-gone0000", now)).toEqual({ files: ["SAME.md", "KEPT.md", "LATE.md"], refused: [], since: [] });
    // The digest itself is on no answer.
    expect(JSON.stringify(lib.getRun(started.id)?.inputs)).not.toContain("sha256");
  });

  it("more files than a run may be given, left there by the run, do not keep its checker from starting", async () => {
    const shared = path.join(root, "data", "coding-agent-inputs", "shared");
    fs.mkdirSync(shared, { recursive: true });
    fs.writeFileSync(path.join(shared, "BRIEF.md"), "the whole brief");
    checkerReadsInputs(1);
    checkerAnswers(1, { c1: "pass", c2: "pass" });
    builderDoes(1, 'for i in $(seq 30); do echo x > "$CLAWBOX_RUN_INPUTS_DIR/extra-$i.txt"; done\n');
    const started = await lib.startRun({ task: "build", projectId: "site", source: "agent", acceptance: GIVEN, inputs: [path.join(shared, "BRIEF.md")] });

    expect((await settledForGood(started.id)).acceptance?.state).toBe("passed");
    expect(readBy(1)).toContain("BRIEF.md=the whole brief");
    expect(checkerTurns()[0].stdin).toContain("The run was given these files: BRIEF.md.");
  });
});

describe("a later look at the same work (TASK-4087)", () => {
  it("is given the failures of the look before, never an older one's or the box's own deliverable check, over a Resume too", async () => {
    checkerAnswers(1, { c1: "pass", c2: "fail" });
    checkerAnswers(2, { c1: "fail", c2: "pass" });
    checkerAnswers(3, { c1: "pass", c2: "pass" });
    // The deliverable is there from the third turn on: failed in the two looks before.
    builderDoes(3, "echo done > app.js\n");
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner", acceptance: GIVEN, deliverable: { kind: "paths", paths: ["app.js"] } });
    expect(await settledForGood(started.id)).toMatchObject({ status: "gave_up", acceptance: { state: "failed" } });
    announceCodingAgent.mockClear();
    await lib.resumeRun(started.id);
    expect(await settledForGood(started.id)).toMatchObject({ status: "completed", acceptance: { state: "passed", rounds: 3 } });

    const [first, second, third] = checkerTurns().map((t) => t.stdin);
    expect(first).not.toContain("This is not the first look.");
    expect(second).toContain("- c2: GET /health answers 200 — it said: c2: expected 200, got 404");
    expect(second).not.toContain("- c1: npm test passes — it said:");
    expect(third).toContain("- c1: npm test passes — it said: c1: expected 200, got 404");
    expect(third).not.toContain("- c2: GET /health answers 200 — it said:");
    // Judged by the box, not by the checker: an answer that named it would be no answer.
    for (const task of [second, third]) expect(task).not.toContain("deliverable");
  });
});

describe("a failure the run did not cause (TASK-4084)", () => {
  it("the checker is told the commit the run started from, to show it on, though the run left no diff", async () => {
    initGitRepo(projectDir);
    const base = execFileSync("git", ["rev-parse", "HEAD"], { cwd: projectDir, encoding: "utf-8" }).trim();
    checkerAnswers(1, { c1: "unverified", c2: "pass" });
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner", acceptance: GIVEN });
    const run = await settledForGood(started.id);
    expect(base.startsWith(run.headAtStart!)).toBe(true);
    expect(checkerTurns()[0].stdin).toContain(`on the commit the run started from, ${run.headAtStart} (git checkout --detach ${run.headAtStart} in your folder`);
    // Unverified with its proof fails nothing: no fix round, no giving up.
    expect(run).toMatchObject({ status: "completed", acceptance: { state: "passed", fixRounds: 0 } });
    expect(builderTurns()).toHaveLength(1);
  });
});

describe("the review pass's changes (TASK-3515)", () => {
  it("are in what the checker is shown — the final diff, its files marked — and a change it finds outside the list is flagged on the record", async () => {
    initGitRepo(projectDir);
    writeConfig({ coding_agent_review_pass: true });
    newestCommitSince.mockResolvedValue("abc1234");
    const commit = (file: string, body: string, msg: string) =>
      `printf '%s\\n' ${JSON.stringify(body)} > ${file} && git add -A && git -c user.email=t@example.com -c user.name=T commit -qm ${msg}\n`;
    // The box's own favicon in the same commit: not the run's change, never flagged.
    builderDoes(1, `printf 'png' > favicon.png\n${commit("health.js", "export const health = () => 200;", "work")}`);
    // The review pass (the next builder-side turn) adds something no check is about.
    builderDoes(2, commit("retry.js", "export const retries = 3;", "review"));
    fs.writeFileSync(path.join(base, "checker-1.jsonl"), stream([init("sess-checker-1"), result(`I ran them.\n${JSON.stringify({
      checks: [{ id: "c1", result: "pass", evidence: "npm test: ok" }, { id: "c2", result: "pass", evidence: "200" }],
      outside: [{ file: "retry.js", change: "adds a retry count, written by the review pass" }],
    })}`)]));
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner", acceptance: GIVEN });
    const run = await settledForGood(started.id);

    expect(lib.listRuns().some((r) => r.reviewOf === run.id)).toBe(true);
    const [turn] = checkerTurns();
    expect(turn.stdin).toContain("retry.js (changed by its review pass)");
    expect(turn.stdin).toContain("The run's final diff, its review pass's changes included (git diff ");
    expect(turn.stdin).toContain("+export const health = () => 200;");
    expect(turn.stdin).toContain("+export const retries = 3;");
    expect(turn.stdin).toContain("none of the checks covers");
    // Neither among the files the checker is told about, nor in the diff.
    expect(turn.stdin).toContain("- health.js");
    expect(turn.stdin).not.toContain("- favicon.png");
    expect(turn.stdin).not.toContain("a/favicon.png");
    // A flag beside the verdict, not a failure.
    expect(run.acceptance).toMatchObject({
      state: "passed",
      outside: [{ file: "retry.js", change: "adds a retry count, written by the review pass" }],
    });
    expect(run.status).toBe("completed");
    expect(noticesOf(run.id)).toHaveLength(1);
  });
});

describe("the round hook", () => {
  it("`off` leaves the box's own one round", async () => {
    const hook = vi.fn(async () => ({ action: "off" as const }));
    setAcceptanceRoundHook(hook);
    checkerAnswers(1, { c1: "fail", c2: "pass" });
    checkerAnswers(2, { c1: "pass", c2: "pass" });
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner", acceptance: GIVEN });
    const run = await settledForGood(started.id);

    expect(hook).toHaveBeenCalledWith(run.id, { source: "checker", openPoint: "c1: npm test passes" });
    expect(builderTurns()).toHaveLength(2);
    expect(run.status).toBe("completed");
  });

  it("`fix` hands the checks back as often as it says, with its round and max", async () => {
    const hook = vi.fn()
      .mockResolvedValueOnce({ action: "fix", round: 1, max: 2 })
      .mockResolvedValueOnce({ action: "fix", round: 2, max: 2 });
    setAcceptanceRoundHook(hook);
    checkerAnswers(1, { c1: "fail", c2: "pass" });
    checkerAnswers(2, { c1: "fail", c2: "pass" });
    checkerAnswers(3, { c1: "pass", c2: "pass" });
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner", acceptance: GIVEN });
    const run = await settledForGood(started.id);

    expect(hook).toHaveBeenCalledTimes(2);
    expect(builderTurns()).toHaveLength(3);
    expect(checkerTurns()).toHaveLength(3);
    expect(builderTurns()[2].stdin).toContain("fix round 2 of 2");
    expect(run.progress.join("\n")).toContain("Fix round 2 of 2 for the failed acceptance checks");
    expect(run.status).toBe("completed");
    expect(run.acceptance).toMatchObject({ state: "passed", fixRounds: 2 });
  });

  it("`stop` hands nothing back: gave_up at once, with its detail", async () => {
    setAcceptanceRoundHook(async () => ({ action: "stop", rounds: 3, max: 3, detail: "The round cap is spent." }));
    checkerAnswers(1, { c1: "pass", c2: "fail" });
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner", acceptance: GIVEN });
    const run = await settledForGood(started.id);

    expect(builderTurns()).toHaveLength(1);
    expect(run.status).toBe("gave_up");
    expect(run.error).toContain("c2 (GET /health answers 200)");
    expect(run.error).toContain("The round cap is spent.");
    expect(run.acceptance).toMatchObject({ state: "failed", fixRounds: 0, note: "The round cap is spent." });
  });

  it("a hook that throws is no answer: the box's own rule decides", async () => {
    setAcceptanceRoundHook(async () => {
      throw new Error("the cap module is down");
    });
    checkerAnswers(1, { c1: "fail", c2: "pass" });
    checkerAnswers(2, { c1: "pass", c2: "pass" });
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner", acceptance: GIVEN });
    const run = await settledForGood(started.id);
    expect(builderTurns()).toHaveLength(2);
    expect(run.status).toBe("completed");
  });
});

describe("a given deliverable, with a list", () => {
  it("runs a command deliverable once per settle: the checker's verdict on it is the gate's too", async () => {
    checkerAnswers(1, { c1: "pass" });
    // Passes the first time it runs, and never again.
    const started = await lib.startRun({
      task: "build",
      projectId: "site",
      source: "owner",
      deliverable: { kind: "command", command: "mkdir .judged-once" },
      acceptance: [GIVEN[0]],
    });
    const run = await settledForGood(started.id);
    expect(run.acceptance?.results.map((r) => [r.id, r.result])).toEqual([["c1", "pass"], ["deliverable", "pass"]]);
    expect(run.status).toBe("completed");
    expect(run.deliverableCheck).toMatchObject({ ok: true });
  });

  it("is one more check: a missing file is a failed check with its fix round, not an immediate gave_up", async () => {
    checkerAnswers(1, { c1: "pass" });
    checkerAnswers(2, { c1: "pass" });
    // The file only on the fix round.
    builderDoes(2, `printf 'content\\n' > ${JSON.stringify(path.join(projectDir, "app.js"))}\n`);
    const started = await lib.startRun({
      task: "build",
      projectId: "site",
      source: "owner",
      deliverable: { kind: "paths", paths: ["app.js"] },
      acceptance: [GIVEN[0]],
    });
    const run = await settledForGood(started.id);

    expect(builderTurns()).toHaveLength(2);
    expect(builderTurns()[1].stdin).toContain("deliverable: the file app.js");
    expect(builderTurns()[1].stdin).toContain("app.js was not created.");
    expect(run.status).toBe("completed");
    expect(run.acceptance?.results.map((r) => [r.id, r.result])).toEqual([["c1", "pass"], ["deliverable", "pass"]]);
    expect(run.deliverableCheck).toMatchObject({ ok: true });
    // One attempt per harness turn at the deliverable: the first with what was missing.
    expect(run.attempts.map((a) => a.reason)).toEqual(["app.js was not created.", null]);
    expect(noticesOf(run.id)).toHaveLength(1);
  });

  it("still missing after the round: gave_up with the decision inbox's \"try again?\", as giveUp asks it (TASK-3449)", async () => {
    checkerAnswers(1, { c1: "pass" });
    checkerAnswers(2, { c1: "pass" });
    const started = await lib.startRun({
      task: "build",
      projectId: "site",
      source: "owner",
      deliverable: { kind: "paths", paths: ["app.js"] },
      acceptance: [GIVEN[0]],
    });
    const run = await settledForGood(started.id);

    expect(run.status).toBe("gave_up");
    expect(run.acceptance?.results.map((r) => [r.id, r.result])).toEqual([["c1", "pass"], ["deliverable", "fail"]]);
    const { listDecisions } = await import("@/lib/coding-decisions");
    expect(listDecisions({ status: "open" }).filter((d) => d.runId === run.id)).toEqual([
      expect.objectContaining({ key: `deliverable:${run.id}`, reason: "deliverableMissing", effect: "resumeRun", params: { attempts: 2 } }),
    ]);
  });
});

describe("the settings", () => {
  it("default ON at size 3, refuse a size out of range, and go back with a reset", async () => {
    expect(await lib.getAcceptanceChecks()).toBe(true);
    expect(await lib.getAcceptanceMinFiles()).toBe(3);
    await expect(lib.setAcceptanceMinFiles(0)).rejects.toThrow(/between 1 and 100/);
    await expect(lib.setAcceptanceMinFiles(2.5)).rejects.toThrow(/whole number/);
    await expect(lib.setAcceptanceChecks("yes")).rejects.toThrow(/true or false/);
    expect(await lib.setAcceptanceMinFiles(5)).toBe(5);
    expect(await lib.setAcceptanceChecks(false)).toBe(false);
    const status = await lib.getCodingAgentStatus();
    expect(status).toMatchObject({ acceptanceChecks: false, acceptanceMinFiles: 5 });
    expect(lib.CODING_AGENT_RESET_KEYS).toEqual(expect.arrayContaining([lib.CODING_AGENT_ACCEPTANCE_CONFIG_KEY, lib.CODING_AGENT_ACCEPTANCE_MIN_FILES_CONFIG_KEY]));
  });

  it("freezes the switch and the size on the run when it is made", async () => {
    await lib.setAcceptanceMinFiles(1);
    builderDrafts(1, { checks: DRAFT });
    builderWrites(1, ["a.js"]);
    checkerAnswers(1, { c1: "pass", c2: "pass", c3: "pass" });
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner" });
    expect(started.acceptance?.minFiles).toBe(1);
    // Changed while it works: the run keeps what it started with.
    await lib.setAcceptanceMinFiles(50);
    await lib.setAcceptanceChecks(false);
    const run = await settledForGood(started.id);
    expect(checkerTurns()).toHaveLength(1);
    expect(run.acceptance?.state).toBe("passed");
  });
});

describe("setRunAcceptance — the edit", () => {
  it("replaces a draft's list as the given one, and refuses once the run is past it", async () => {
    const draft = await lib.createDraftRun({ task: "build", projectId: "site", source: "owner" });
    expect(draft.acceptance).toMatchObject({ state: "drafting", given: false });
    const edited = lib.setRunAcceptance(draft.id, [{ text: "the page loads", evidence: "screenshot" }], "owner");
    expect(edited.acceptance).toMatchObject({ given: true, state: "ready", checks: [{ id: "c1", text: "the page loads", evidence: "screenshot", origin: "owner" }] });
    expect(edited.progress.join("\n")).toContain("Acceptance checks set by the owner: 1");
    expect(() => lib.setRunAcceptance(draft.id, [], "owner")).toThrow(expect.objectContaining({ code: "too_few", kind: "invalid" }));

    checkerAnswers(1, { c1: "pass" });
    await lib.startDraftRun(draft.id);
    const run = await settledForGood(draft.id);
    // Worked to the owner's list, checked whatever the size.
    expect(builderTurns()[0].argv).toContain("- c1 (screenshot): the page loads");
    expect(checkerTurns()).toHaveLength(1);
    expect(run.acceptance?.state).toBe("passed");
    expect(() => lib.setRunAcceptance(run.id, [GIVEN[0]], "owner")).toThrow(expect.objectContaining({ code: "not_editable", kind: "busy" }));
  });

  it("refuses with `off` on a run made with the switch off", async () => {
    writeConfig({ coding_agent_acceptance_checks: false });
    const draft = await lib.createDraftRun({ task: "build", projectId: "site", source: "owner" });
    expect(() => lib.setRunAcceptance(draft.id, [GIVEN[0]], "owner")).toThrow(expect.objectContaining({ code: "off", kind: "busy" }));
  });

  it("refuses a malformed list at the start rather than dropping it", async () => {
    await expect(lib.startRun({ task: "build", projectId: "site", source: "owner", acceptance: [{ text: "x\ny", evidence: "test" }] }))
      .rejects.toThrow(expect.objectContaining({ code: "bad_text" }));
    expect(lib.listRuns()).toHaveLength(0);
  });
});

describe("after the run gave up on its checks", () => {
  it("the owner's Resume carries the failed checks into the same session, and the checker looks again", async () => {
    checkerAnswers(1, { c1: "fail", c2: "pass" });
    checkerAnswers(2, { c1: "fail", c2: "pass" });
    checkerAnswers(3, { c1: "pass", c2: "pass" });
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner", acceptance: GIVEN });
    const gaveUp = await settledForGood(started.id);
    expect(gaveUp.status).toBe("gave_up");
    announceCodingAgent.mockClear();

    await lib.resumeRun(started.id);
    const run = await settledForGood(started.id);
    const third = builderTurns()[2];
    expect(third.argv).toContain("--resume sess-builder");
    expect(third.stdin).toContain("c1: npm test passes");
    expect(third.stdin).toContain("The owner resumed this run themselves.");
    expect(third.stdin).toMatch(/do not start over/i);
    expect(checkerTurns()).toHaveLength(3);
    expect(run.status).toBe("completed");
    expect(run.acceptance?.state).toBe("passed");
    expect(noticesOf(run.id)).toHaveLength(1);
  });
});

describe("accepting a run that gave up on its checks, as it is (TASK-4087)", () => {
  /** A run whose two looks both failed c2: `gave_up`, its settle over. */
  async function gaveUp(source: "agent" | "owner" = "owner"): Promise<Run> {
    checkerAnswers(1, { c1: "pass", c2: "fail" });
    checkerAnswers(2, { c1: "pass", c2: "fail" });
    const started = await lib.startRun({ task: "build", projectId: "site", source, acceptance: GIVEN });
    const run = await settledForGood(started.id);
    expect(run).toMatchObject({ status: "gave_up", acceptance: { state: "failed" } });
    announceCodingAgent.mockClear();
    return run;
  }
  const refusal = (id: string, by: "owner" | "assistant" = "owner", reason?: unknown) => {
    try { lib.acceptRun(id, by, reason); } catch (err) { return err as { code?: string; kind?: string; message: string }; }
    throw new Error("it was accepted");
  };

  it("ends it completed, with who, why and when, and its failed checks kept — and does nothing else, over a restart too", async () => {
    initGitRepo(projectDir);
    writeConfig({ coding_agent_auto_pr: true, coding_agent_review_rounds: 1 });
    newestCommitSince.mockResolvedValue("abc1234");
    builderDoes(1, "echo work > work.txt && git add -A && git -c user.email=t@example.com -c user.name=T commit -qm work\n");
    const run = await gaveUp();
    expect(run.fixRounds?.stop).toBeTruthy();
    const before = { results: run.acceptance!.results, worktree: run.worktree, pr: run.pr, completedAt: run.completedAt, turns: turns().length };
    const at = Date.now();

    const accepted = lib.acceptRun(run.id, "owner", "  The 404 is\nthe proxy's.  ");
    expect(accepted).toMatchObject({ status: "completed", error: null, resumable: false, completedAt: before.completedAt, worktree: before.worktree, pr: before.pr });
    expect(accepted.acceptance).toMatchObject({ state: "accepted", results: before.results, accepted: { by: "owner", reason: "The 404 is the proxy's." } });
    expect(accepted.acceptance!.accepted!.at).toBeGreaterThanOrEqual(at);
    expect(accepted.progress.at(-1)).toBe("Accepted as it is by the owner");
    // Answered: the stop at the cap has nothing left to ask.
    expect(accepted.fixRounds).toMatchObject({ used: 1, max: 1, stop: null });

    // The same after a restart, whose sweep replays a failed verdict and nothing of this.
    await lib._resetCodingAgentStateForTests();
    vi.resetModules();
    lib = await import("@/lib/coding-agent");
    await lib.reconcileAfterRestart();
    await new Promise((r) => setTimeout(r, 200));
    const after = lib.getRun(run.id)!;
    expect(after).toMatchObject({ status: "completed", acceptance: { state: "accepted", results: before.results, accepted: accepted.acceptance!.accepted } });
    // Nothing started, merged, pushed or announced; the branch and the copy as the give-up left them.
    expect(turns()).toHaveLength(before.turns);
    expect(openPullRequest).not.toHaveBeenCalled();
    expect(noticesOf(run.id)).toEqual([]);
    expect(after.worktree?.removed).toBe(false);
    expect(fs.existsSync(path.join(after.worktree!.path, "work.txt"))).toBe(true);
    expect(fs.existsSync(path.join(projectDir, "work.txt"))).toBe(false);
    // Final: over like any finished run, for a Resume and for a second accept.
    await expect(lib.resumeRun(run.id)).rejects.toThrow(/Only a paused run, or one that gave up/);
    expect(refusal(run.id)).toMatchObject({ code: "not_acceptable", kind: "busy" });
  });

  it("the assistant's word needs a reason, kept without a secret in it; the owner is not asked after it", async () => {
    writeConfig({ coding_agent_review_rounds: 1 });
    // Its wake never comes to an end: still on its way when the assistant acts on it.
    let end: (told: boolean) => void = () => {};
    announceCodingAgent.mockImplementationOnce(() => new Promise<boolean>((r) => { end = r; }));
    const { id } = await gaveUp("agent");
    expect(lib.getRun(id)?.capWake).toMatchObject({ told: false });
    for (const none of [undefined, null, "", "  \n ", 7]) expect(refusal(id, "assistant", none)).toMatchObject({ code: "reason_required", kind: "invalid" });
    expect(lib.getRun(id)?.status).toBe("gave_up");
    const accepted = lib.acceptRun(id, "assistant", `I called /health: 200, with sk-live-abcdefghijkl. ${"x".repeat(2_000)}`);
    expect(accepted.acceptance?.accepted?.reason).toMatch(/^I called \/health: 200, with .+ x+…$/);
    expect(JSON.stringify(lib.getRun(id))).not.toContain("sk-live-abcdefghijkl");
    expect(accepted.acceptance?.accepted?.reason?.length).toBeLessThanOrEqual(600);
    expect(accepted.acceptance?.accepted?.by).toBe("assistant");
    expect(accepted.progress.at(-1)).toBe("Accepted as it is by the assistant");
    end(false);
    await new Promise((r) => setTimeout(r, 50));
    expect((await import("@/lib/coding-decisions")).listDecisions({ status: "all" })).toEqual([]);
  });

  it("is refused while the run is live, being checked or in its fix round, and for a run with nothing failed", async () => {
    expect(refusal("run-zzzzzzzz")).toMatchObject({ kind: "not_found" });
    const gate = path.join(base, "release-1");
    const hold = `for i in $(seq 1 600); do [ -f ${JSON.stringify(gate)}-$N ] && break; sleep 0.05; done\n`;
    for (const n of [1, 2]) builderDoes(n, hold);
    holdChecker(2);
    holdChecker(1);
    checkerAnswers(1, { c1: "pass", c2: "fail" });
    checkerAnswers(2, { c1: "pass", c2: "pass" });
    const { id } = await lib.startRun({ task: "build", projectId: "site", source: "owner", acceptance: GIVEN });
    const busy = () => expect(refusal(id)).toMatchObject({ code: "not_settled", kind: "busy" });
    const reads = (state: string) => vi.waitFor(() => expect(lib.getRun(id)?.acceptance?.state).toBe(state), { timeout: 20_000, interval: 10 });
    expect(lib.getRun(id)?.status).toBe("running");
    busy();
    fs.writeFileSync(`${gate}-1`, "");
    await reads("checking");
    busy();
    releaseChecker(1);
    await reads("fixing");
    busy();
    fs.writeFileSync(`${gate}-2`, "");
    await reads("checking");
    busy();
    releaseChecker(2);
    expect(await settledForGood(id)).toMatchObject({ status: "completed", acceptance: { state: "passed" } });
    expect(refusal(id)).toMatchObject({ code: "not_acceptable" });
    expect(lib.getRun(id)?.acceptance?.accepted ?? null).toBeNull();
  });
});

describe("the inbox entries of a run that is good after all (TASK-4087)", () => {
  /** What the run asked, what its pull request waits for, and another run's question. */
  async function ask(id: string): Promise<void> {
    const { openDecision } = await import("@/lib/coding-decisions");
    const { reviewDecision, runQuestionDecision } = await import("@/lib/coding-decision-state");
    openDecision(runQuestionDecision({ runId: id, projectId: "site", text: "Is a 404 right here?" }));
    openDecision(runQuestionDecision({ runId: "run-other001", projectId: "site", text: "Blue or green?" }));
    openDecision(reviewDecision({ runId: id, projectId: "site", reason: "reviewHeld", prNumber: 7, base: "main", round: 1, maxRounds: 2 }));
  }
  /** Every entry, as `<whose>:<reason>:<how it stands>`. */
  const inbox = async (id: string) => (await import("@/lib/coding-decisions")).listDecisions({ status: "all" })
    .map((e) => `${e.runId === id ? "its" : "other"}:${e.reason}:${e.status === "open" ? "open" : e.closedReason}`).sort();

  it("close when its checks pass — its question, nobody else's, and never the merge that is still to decide", async () => {
    holdChecker(1);
    checkerAnswers(1, { c1: "pass", c2: "pass" });
    const { id } = await lib.startRun({ task: "build", projectId: "site", source: "owner", acceptance: GIVEN });
    await vi.waitFor(() => expect(lib.getRun(id)?.acceptance?.checkerRunId).toBeTruthy(), { timeout: 20_000, interval: 10 });
    await ask(id);
    releaseChecker(1);
    expect(await settledForGood(id)).toMatchObject({ status: "completed", acceptance: { state: "passed" } });
    expect(await inbox(id)).toEqual(["its:reviewHeld:open", "its:runQuestion:superseded", "other:runQuestion:open"]);
  });

  it("stay when its checks fail, and close when it is accepted: its question and its \"try again?\", never the merge", async () => {
    checkerAnswers(1, { c1: "pass", c2: "pass" });
    checkerAnswers(2, { c1: "pass", c2: "pass" });
    const { id } = await lib.startRun({ task: "build", projectId: "site", source: "owner", acceptance: GIVEN, deliverable: { kind: "paths", paths: ["app.js"] } });
    expect(await settledForGood(id)).toMatchObject({ status: "gave_up" });
    await ask(id);
    expect(await inbox(id)).toEqual(["its:deliverableMissing:open", "its:reviewHeld:open", "its:runQuestion:open", "other:runQuestion:open"]);
    lib.acceptRun(id, "owner", null);
    expect(await inbox(id)).toEqual(["its:deliverableMissing:superseded", "its:reviewHeld:open", "its:runQuestion:superseded", "other:runQuestion:open"]);
  });

  it("the stop at the fix-round cap closes when the run is accepted", async () => {
    writeConfig({ coding_agent_review_rounds: 1 });
    checkerAnswers(1, { c1: "pass", c2: "fail" });
    checkerAnswers(2, { c1: "pass", c2: "fail" });
    const { id } = await lib.startRun({ task: "build", projectId: "site", source: "owner", acceptance: GIVEN });
    await settledForGood(id);
    expect(await inbox(id)).toEqual(["its:fixRoundsOut:open"]);
    lib.acceptRun(id, "owner", null);
    expect(await inbox(id)).toEqual(["its:fixRoundsOut:superseded"]);
  });
});

describe("with the project's finish steps (coding-finish-steps.ts)", () => {
  // Passes once the run has written fixed.txt in its folder.
  const FIXED = { id: "custom-fixed", name: "Fixed file", command: "test -f fixed.txt || { echo 'fixed.txt is missing' >&2; exit 1; }", phase: "build" as const, source: "custom" as const, tool: null, enabled: true, detectedCommand: null };
  const at = (run: Run, prefix: string, from = 0) => run.progress.findIndex((p, i) => i >= from && p.startsWith(prefix));
  const checkersOf = (id: string) => lib.listRuns().filter((r) => r.acceptanceOf === id);

  beforeEach(() => {
    finishPlan.steps = [FIXED];
  });

  it("runs the steps first and the checker after, whatever they found; a fix round goes through the steps again before the checker looks again, and a checker runs none", async () => {
    builderWrites(1, ["a.js"]);
    // The step fails on turn 1 — advisory: the checker still looks, fails c2;
    // the fix round (turn 2) fixes the step and the work, the steps run again, then the checker.
    builderDoes(2, "printf 'ok\\n' > fixed.txt\nprintf 'v2\\n' > a.js\n");
    checkerAnswers(1, { c1: "pass", c2: "fail" });
    checkerAnswers(2, { c1: "pass", c2: "pass" });
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner", acceptance: GIVEN });
    const run = await settledForGood(started.id);

    expect(run.status).toBe("completed");
    const builders = builderTurns();
    expect(builders).toHaveLength(2);
    expect(builders[1].stdin).toContain("c2: GET /health answers 200");
    expect(builders[1].stdin).not.toContain("finish steps");
    expect(checkerTurns()).toHaveLength(2);
    expect(run.finishSteps).toMatchObject({ verdict: "passed" });
    expect(run.acceptance).toMatchObject({ state: "passed", rounds: 2, fixRounds: 1 });

    // The order on the timeline: the step failing (advisory), the first
    // checker; then the fix round, the step passing, the second checker.
    const failed = at(run, "Finish steps failed (advisory): Fixed file");
    const firstCheck = at(run, "Acceptance checks handed to the checker");
    expect(failed).toBeGreaterThan(-1);
    expect(failed).toBeLessThan(firstCheck);
    const fixRound = at(run, "Fix round 1 of 1 for the failed acceptance checks");
    const secondCheck = at(run, "Acceptance checks handed to the checker", fixRound);
    expect(fixRound).toBeGreaterThan(firstCheck);
    expect(at(run, "Finish step passed: Fixed file", fixRound)).toBeGreaterThan(fixRound);
    expect(at(run, "Finish step passed: Fixed file", fixRound)).toBeLessThan(secondCheck);

    // A checker has no finish steps run on it, and is never announced.
    const checkers = checkersOf(run.id);
    expect(checkers).toHaveLength(2);
    for (const checker of checkers) {
      expect(checker.finishSteps).toBeNull();
      expect(checker.progress.some((p) => /finish step/i.test(p))).toBe(false);
      expect(noticesOf(checker.id)).toHaveLength(0);
    }
    expect(noticesOf(run.id)).toHaveLength(1);
    expect(noticesOf(run.id)[0]).toMatchObject({ status: "completed" });
  });

  it("a fix round that breaks a step is still judged by the checker: the steps never give the run up (TASK-3760)", async () => {
    builderWrites(1, ["a.js"]);
    fs.appendFileSync(path.join(base, "builder-1.sh"), "printf 'ok\\n' > fixed.txt\n");
    builderDoes(2, "rm -f fixed.txt\n");
    checkerAnswers(1, { c1: "pass", c2: "fail" });
    checkerAnswers(2, { c1: "pass", c2: "pass" });
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner", acceptance: GIVEN });
    const run = await settledForGood(started.id);

    expect(run.status).toBe("completed");
    expect(builderTurns()).toHaveLength(2);
    expect(checkerTurns()).toHaveLength(2);
    expect(run.finishSteps).toMatchObject({ verdict: "failed" });
    expect(run.acceptance).toMatchObject({ state: "passed", rounds: 2, fixRounds: 1 });
    expect(noticesOf(run.id)).toHaveLength(1);
    expect(noticesOf(run.id)[0]).toMatchObject({ status: "completed" });
  });

  it("an owner's Resume of a run that gave up on its checks is for the checks, whatever its steps found", async () => {
    // The step fails on every turn; the checks fail twice: gave_up on the checks alone.
    builderWrites(1, ["a.js"]);
    checkerAnswers(1, { c1: "pass", c2: "fail" });
    checkerAnswers(2, { c1: "pass", c2: "fail" });
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner", acceptance: GIVEN });
    const first = await settledForGood(started.id);
    expect(first.status).toBe("gave_up");
    expect(first.acceptance?.state).toBe("failed");
    expect(first.finishSteps?.verdict).toBe("failed");

    announceCodingAgent.mockClear();
    checkerAnswers(3, { c1: "pass", c2: "pass" });
    await lib.resumeRun(started.id);
    const done = await settledForGood(started.id);
    const third = builderTurns()[2];
    expect(third.stdin).toContain("c2: GET /health answers 200");
    expect(third.stdin).not.toContain("finish steps");
    expect(done.status).toBe("completed");
    expect(done.acceptance?.state).toBe("passed");
    expect(checkerTurns()).toHaveLength(3);
    expect(noticesOf(started.id)).toHaveLength(1);
  });
});

describe("the fix-round cap (TASK-3448) over the checker's fix round", () => {
  // Passes once the run has written fixed.txt in its folder.
  const FIXED = { id: "custom-fixed", name: "Fixed file", command: "test -f fixed.txt || { echo 'fixed.txt is missing' >&2; exit 1; }", phase: "build" as const, source: "custom" as const, tool: null, enabled: true, detectedCommand: null };

  beforeEach(() => {
    finishPlan.steps = [FIXED];
  });

  it("cap 1: a failing finish step spends no round — the checker's fix round is round 1 of 1 (TASK-3760)", async () => {
    writeConfig({ coding_agent_review_rounds: 1 });
    builderWrites(1, ["a.js"]);
    checkerAnswers(1, { c1: "pass", c2: "fail" });
    checkerAnswers(2, { c1: "pass", c2: "pass" });
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner", acceptance: GIVEN });
    const run = await settledForGood(started.id);

    expect(run.status).toBe("completed");
    expect(builderTurns()).toHaveLength(2);
    expect(builderTurns()[1].stdin).toContain("(fix round 1 of 1)");
    const progress = run.progress.join("\n");
    expect(progress).toContain("Finish steps failed (advisory): Fixed file");
    expect(progress).not.toContain("(finish step)");
    expect(run.fixRounds).toMatchObject({ used: 1, max: 1, bySource: { checker: 1 }, stop: null });
    expect(run.acceptance).toMatchObject({ state: "passed", rounds: 2, fixRounds: 1 });
    expect(noticesOf(run.id)).toHaveLength(1);
  });

  it("cap 0: today's one fix round of the box's own, and nothing counted", async () => {
    writeConfig({ coding_agent_review_rounds: 0 });
    builderWrites(1, ["a.js"]);
    fs.appendFileSync(path.join(base, "builder-1.sh"), "printf 'ok\\n' > fixed.txt\n");
    checkerAnswers(1, { c1: "pass", c2: "fail" });
    checkerAnswers(2, { c1: "pass", c2: "fail" });
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner", acceptance: GIVEN });
    const run = await settledForGood(started.id);

    expect(run.status).toBe("gave_up");
    expect(builderTurns()).toHaveLength(2);
    expect(checkerTurns()).toHaveLength(2);
    expect(run.progress.join("\n")).toContain("Fix round 1 of 1 for the failed acceptance checks");
    expect(run.progress.some((p) => /^Fix round \d+ of \d+ \(/.test(p))).toBe(false);
    expect(run.fixRounds ?? null).toBeNull();
    expect(run.acceptance).toMatchObject({ state: "failed", fixRounds: 1 });
  });

  it("gives the round back when the fix round cannot start", async () => {
    writeConfig({ coding_agent_review_rounds: 3 });
    builderWrites(1, ["a.js"]);
    fs.appendFileSync(path.join(base, "builder-1.sh"), "printf 'ok\\n' > fixed.txt\n");
    checkerAnswers(1, { c1: "pass", c2: "fail" });
    // The second checker's turn takes the run's folder away: that resume is refused.
    fs.writeFileSync(path.join(base, "checker-2.sh"), `rm -rf ${JSON.stringify(projectDir)}\n`);
    checkerAnswers(2, { c1: "pass", c2: "fail" });
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner", acceptance: GIVEN });
    const run = await settledForGood(started.id);

    expect(run.status).toBe("gave_up");
    expect(builderTurns()).toHaveLength(2);
    expect(checkerTurns()).toHaveLength(2);
    expect(run.acceptance?.note).toContain("The fix round could not start");
    // Round 1 went and stays counted; round 2 was charged, could not go, and was given back.
    expect(run.fixRounds).toMatchObject({ used: 1, max: 3, bySource: { checker: 1 }, stop: null });
    const progress = run.progress.join("\n");
    expect(progress).toContain("Fix round 1 of 3 (checker)");
    expect(progress).not.toContain("Fix round 2 of 3 (checker)");
  });
});

/**
 * The box is full when a run's round is to start (TASK-4084): the run's own
 * slot went to a queued run while its checker looked. The round waits in the
 * queue, ahead of every new run, instead of ending the run gave_up.
 */
describe("a round no slot is free for (TASK-4084)", () => {
  const gate = () => path.join(base, "release-other");
  const open = () => fs.writeFileSync(gate(), "");
  /** Any turn of the run on "other" holds its slot until `open`. */
  const HOLD = () => `if [[ "$PWD" == *"/other"* ]]; then for i in $(seq 1 600); do [ -f ${JSON.stringify(gate())} ] && break; sleep 0.05; done; fi\n`;
  const other = (task: string) => ({ task, projectId: "other", source: "owner" as const });

  afterEach(() => { try { open(); } catch { /* the folder is already gone */ } });

  /**
   * A box with ONE slot: the run on "site" works, a second run queues behind
   * it and has the slot by the time the checker answers `verdict` — so the
   * fix round is refused. Answers once the round waits.
   */
  async function waitingRound(cap = 2, config: Record<string, unknown> = {}): Promise<{ run: Run; holder: Run }> {
    writeConfig({ coding_agent_max_parallel_runs: 1, coding_agent_review_rounds: cap, ...config });
    makeProject("other");
    builderWrites(1, ["a.js"]);
    builderDoes(2, HOLD());
    holdChecker(1);
    checkerAnswers(1, { c1: "pass", c2: "fail" });
    checkerAnswers(2, { c1: "pass", c2: "pass" });
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner", acceptance: GIVEN });
    const holder = (await lib.startOrQueueRun(other("hold the slot"))).run;
    expect(holder.status).toBe("queued");
    await vi.waitFor(() => expect(builderTurns()).toHaveLength(2), { timeout: 20_000, interval: 20 });
    expect(lib.getRun(holder.id)?.status).toBe("running");
    await vi.waitFor(() => expect(lib.getRun(started.id)?.acceptance?.state).toBe("checking"), { timeout: 20_000, interval: 20 });
    releaseChecker(1);
    await vi.waitFor(() => expect(["queued", "gave_up"]).toContain(lib.getRun(started.id)?.status), { timeout: 20_000, interval: 20 });
    // The decision applied to the end: the checker's settle is over.
    expect(await lib.waitForRunSettled(lib.getRun(started.id)!.acceptance!.checkerRunId!, 20_000)).toBe(true);
    return { run: lib.getRun(started.id)!, holder };
  }

  /** The web server restarts while run `id` waits; the run that held the slot is gone with it. Then the boot sweep. */
  async function restartWaiting(id: string): Promise<void> {
    const runsFile = path.join(root, "data", "coding-agent-runs.json");
    const left = JSON.parse(fs.readFileSync(runsFile, "utf-8")) as { id: string; acceptanceOf?: string | null }[];
    open();
    await lib._resetCodingAgentStateForTests();
    // What was on disk while it waited is what the next server finds.
    fs.writeFileSync(runsFile, JSON.stringify(left.filter((r) => r.id === id || r.acceptanceOf === id)));
    await lib._resetCodingAgentStateForTests();
    vi.resetModules();
    lib = await import("@/lib/coding-agent");
    announceCodingAgent.mockClear();
    await lib.reconcileAfterRestart();
  }

  it("waits, saying so, and starts when a slot frees, ahead of a queued new run — counted once", async () => {
    const { run, holder } = await waitingRound();
    // Neither an ending nor a notice: it waits for a slot, first in line.
    expect(run).toMatchObject({ status: "queued", error: null, queued: { position: 1, round: true }, acceptance: { state: "failed", fixRounds: 0, note: null } });
    expect(run.progress.at(-1)).toBe("Queued — number 1 in line for a slot");
    expect(noticesOf(run.id)).toHaveLength(0);
    // It holds its folder, and is no history.
    expect(lib.runChainOpen(run.id)).toBe(true);
    await expect(lib.startRun({ task: "in the same folder", projectId: "site", source: "owner" })).rejects.toThrow();
    lib.clearFinishedRuns();
    expect(lib.getRun(run.id)?.status).toBe("queued");
    // A run asked for since stands behind it.
    const later = (await lib.startOrQueueRun(other("a new run"))).run;
    expect(lib.queuePosition(run.id)).toBe(1);
    expect(lib.queuePosition(later.id)).toBe(2);
    // The box is still full: another look changes nothing, however often.
    await lib.pumpRunQueue();
    await lib.pumpRunQueue();
    expect(lib.getRun(run.id)?.progress.filter((p) => p.startsWith("Queued"))).toHaveLength(1);

    open();
    await vi.waitFor(() => expect(lib.getRun(run.id)?.acceptance?.state).toBe("passed"), { timeout: 30_000, interval: 20 });
    const done = await settledForGood(run.id);
    await vi.waitFor(() => expect(lib.getRun(later.id)?.status).toBe("completed"), { timeout: 20_000, interval: 50 });
    expect(done.status).toBe("completed");
    expect(done.queued).toBeNull();
    expect(done.fixRounds).toMatchObject({ used: 1, max: 2, bySource: { checker: 1 }, stop: null });
    expect(done.progress.filter((p) => p === "Fix round 1 of 2 (checker)")).toHaveLength(1);
    expect(noticesOf(done.id)).toHaveLength(1);
    // The builder, the run that held the slot, the fix round in the builder's session, and only then the new run.
    const order = builderTurns();
    expect(order).toHaveLength(4);
    expect(order[2].argv).toContain("--resume sess-builder");
    expect(order[2].stdin).toContain("(fix round 1 of 2)");
    expect(order[2].stdin).toContain("c2");
    expect(order[3].cwd).toContain("other");
    expect(lib.getRun(holder.id)?.status).toBe("completed");
  });

  it("a restart during the wait carries on with it: started once, not counted again", async () => {
    const { run } = await waitingRound();
    const turnsBefore = turns().length;
    await restartWaiting(run.id);
    // Still waiting: the boot sweep neither decides it again nor drops it.
    expect(lib.getRun(run.id)).toMatchObject({ status: "queued", queued: { position: 1 }, fixRounds: { used: 1 } });
    await lib.pumpRunQueue();
    await vi.waitFor(() => expect(lib.getRun(run.id)?.acceptance?.state).toBe("passed"), { timeout: 30_000, interval: 20 });
    const done = await settledForGood(run.id);
    expect(done).toMatchObject({ status: "completed", fixRounds: { used: 1, max: 2, bySource: { checker: 1 }, stop: null }, acceptance: { fixRounds: 1 } });
    expect(turns().slice(turnsBefore).map((t) => t.checker)).toEqual([false, true]);
    expect(turns()[turnsBefore].stdin).toContain("(fix round 1 of 2)");
    expect(noticesOf(done.id)).toHaveLength(1);
  });

  it("cannot be accepted while it waits: its round is still to come (TASK-4087)", async () => {
    const { run } = await waitingRound();
    expect(run.status).toBe("queued");
    expect(() => lib.acceptRun(run.id, "owner", null)).toThrow(expect.objectContaining({ code: "not_settled" }));
    expect(lib.getRun(run.id)).toMatchObject({ status: "queued", acceptance: { state: "failed" } });
    // Nor a run that has not had its turn at all.
    const later = (await lib.startOrQueueRun(other("later"))).run;
    expect(later.status).toBe("queued");
    expect(() => lib.acceptRun(later.id, "owner", null)).toThrow(expect.objectContaining({ code: "not_settled" }));
  });

  it("the owner's Stop ends the wait: stopped, and no round starts when the slot frees", async () => {
    const { run, holder } = await waitingRound();
    const stopped = await lib.cancelQueuedRun(run.id);
    expect(stopped).toMatchObject({ id: run.id, status: "stopped", queued: null, error: "Stopped." });
    expect(lib.queuePosition(run.id)).toBeNull();
    open();
    await vi.waitFor(() => expect(lib.getRun(holder.id)?.status).toBe("completed"), { timeout: 20_000, interval: 20 });
    await lib.pumpRunQueue();
    expect(await lib.waitForRunSettled(run.id, 20_000)).toBe(true);
    expect(lib.runChainOpen(run.id)).toBe(false);
    expect(lib.getRun(run.id)?.status).toBe("stopped");
    // The builder's turn and the holder's: no fix round.
    expect(builderTurns()).toHaveLength(2);
  });

  it("a round refused for something else at its turn ends as before: gave_up, given back", async () => {
    const { run } = await waitingRound();
    fs.rmSync(projectDir, { recursive: true, force: true });
    open();
    await vi.waitFor(() => expect(lib.getRun(run.id)?.status).toBe("gave_up"), { timeout: 20_000, interval: 20 });
    const done = await settledForGood(run.id);
    expect(done.acceptance?.note).toContain("The fix round could not start");
    expect(done.queued).toBeNull();
    expect(done.fixRounds ?? null).toBeNull();
    expect(done.progress).not.toContain("Fix round 1 of 2 (checker)");
    expect(noticesOf(done.id)).toHaveLength(1);
  });

  it("\"Leave it to me\" said while the assistant's help waits for a slot stays said when that round cannot start (TASK-4088)", async () => {
    const { run } = await waitingRound();
    const runsFile = path.join(root, "data", "coding-agent-runs.json");
    // The same wait, of a run the assistant is helping past its cap.
    const before = { used: 1, max: 2, bySource: { checker: 1 }, stop: null };
    fs.writeFileSync(runsFile, JSON.stringify((JSON.parse(fs.readFileSync(runsFile, "utf-8")) as Run[]).map((r) => (r.id !== run.id ? r : {
      ...r,
      fixRounds: { used: 2, max: 2, bySource: { checker: 2 }, stop: null },
      helpRounds: [{ at: 5, open: "c2", guidance: "Mount /health.", outcome: "working" }],
      queued: { ...r.queued, start: { kind: "round", round: { round: 2, max: 2 }, roundsBefore: before } },
    }))));
    await restartWaiting(run.id);
    lib.leaveCapToOwner(run.id);
    expect(lib.getRun(run.id)?.fixRounds?.ownerLeft).toBe(true);
    fs.rmSync(projectDir, { recursive: true, force: true });
    await lib.pumpRunQueue();
    const done = await settledForGood(run.id);
    expect(done).toMatchObject({ status: "gave_up", fixRounds: { ...before, ownerLeft: true } });
  });

  it("a team waits a waiting round out: the run is home only once it is over", async () => {
    const { run } = await waitingRound();
    let home: Run | null = null;
    const waiting = lib.waitForRunHome(run.id, 60_000).then((r) => { home = r; });
    await new Promise((r) => setTimeout(r, 300));
    expect(home).toBeNull();
    open();
    await waiting;
    expect(home).toMatchObject({ status: "completed", acceptance: { state: "passed" } });
  });

  it("keeps the copy a waiting round will work in, and its list as it was checked", async () => {
    fs.writeFileSync(path.join(projectDir, "keep.txt"), "x\n");
    initGitRepo(projectDir);
    const { run } = await waitingRound();
    expect(run.worktree?.removed).toBe(false);
    await expect(lib.removeRunWorktreeFor(run.id)).rejects.toThrow(/still working/);
    expect(fs.existsSync(run.worktree!.path)).toBe(true);
    expect(() => lib.setRunAcceptance(run.id, GIVEN, "owner")).toThrow(/can no longer be changed/);
    open();
    expect((await settledForGood(run.id)).status).toBe("completed");
  });

  it("a draft round waits the same way, across a restart, and the list it then writes is checked", async () => {
    writeConfig({ coding_agent_max_parallel_runs: 1 });
    makeProject("other");
    // The builder's settle asks for the list; the queued run has the slot by then.
    builderWrites(1, ["a.js", "b.js", "c.js"]);
    builderDoes(2, HOLD());
    builderDrafts(3, { checks: DRAFT });
    checkerAnswers(1, { c1: "pass", c2: "pass", c3: "pass" });
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner" });
    await lib.startOrQueueRun(other("hold the slot"));
    await vi.waitFor(() => {
      const run = lib.getRun(started.id);
      expect(run?.status === "queued" || run?.acceptance?.state === "unchecked").toBe(true);
    }, { timeout: 20_000, interval: 20 });
    await vi.waitFor(() => expect(builderTurns()).toHaveLength(2), { timeout: 20_000, interval: 20 });
    const waiting = lib.getRun(started.id)!;
    expect(waiting).toMatchObject({ status: "queued", queued: { position: 1 }, acceptance: { state: "drafting", drafts: 0, draftTurn: "pending" } });
    expect(noticesOf(waiting.id)).toHaveLength(0);
    expect(() => lib.setRunAcceptance(waiting.id, GIVEN, "owner")).toThrow(/can no longer be changed/);

    await restartWaiting(started.id);
    expect(lib.getRun(started.id)).toMatchObject({ status: "queued", acceptance: { state: "drafting", draftTurn: "pending" } });
    await lib.pumpRunQueue();
    const run = await settledForGood(started.id);
    expect(run).toMatchObject({ status: "completed", acceptance: { state: "passed", drafts: 1, rounds: 1 } });
    expect(noticesOf(run.id)).toHaveLength(1);
  });

  /** A fix round that waits, of a run whose work holds a secret the owner took away since. */
  async function waitingWithSecret(token: string): Promise<Run> {
    const secrets = await import("@/lib/project-secrets");
    secrets._resetSecretKeyCacheForTests();
    await secrets.setSecret({ name: "DEPLOY_TOKEN", value: token, scope: "site", inject: true });
    builderDoes(1, `printf "%s\\n" "$DEPLOY_TOKEN" > token.txt; rm -f ${JSON.stringify(path.join(root, "data", "secrets.json"))}\n`);
    // The fix round quotes what the work's file holds.
    fs.writeFileSync(path.join(base, "builder-3.jsonl"), stream([init("sess-builder"), result(`token.txt holds ${token}.`)]));
    const { run } = await waitingRound(2, { coding_agent_inject_secrets: true });
    expect(run.status).toBe("queued");
    expect(fs.readFileSync(path.join(projectDir, "token.txt"), "utf-8")).toContain(token);
    return run;
  }

  it("a fix round that waited still masks a secret the owner took away meanwhile", async () => {
    const TOKEN = "builder-secret-0123456789abcdef";
    const { id } = await waitingWithSecret(TOKEN);
    open();
    await vi.waitFor(() => expect(lib.getRun(id)?.acceptance?.state).toBe("passed"), { timeout: 30_000, interval: 20 });
    const run = await settledForGood(id);
    expect(run.status).toBe("completed");
    expect(JSON.stringify(run)).toContain("token.txt holds <secret:DEPLOY_TOKEN>");
    expect(JSON.stringify(run)).not.toContain(TOKEN);
  });

  it("a fix round that waited across a restart never prints a secret the box can no longer mask: not started, gave_up", async () => {
    const TOKEN = "builder-secret-0123456789abcdef";
    const { id } = await waitingWithSecret(TOKEN);
    const before = builderTurns().length;
    await restartWaiting(id);
    await lib.pumpRunQueue();
    const run = await settledForGood(id);
    expect(run.status).toBe("gave_up");
    expect(run.acceptance?.note).toContain("DEPLOY_TOKEN");
    expect(builderTurns()).toHaveLength(before);
    expect(JSON.stringify(run)).not.toContain(TOKEN);
  });

  it("a draft round that waited across a restart never prints a secret the box can no longer mask: not asked, not checked", async () => {
    const TOKEN = "builder-secret-0123456789abcdef";
    writeConfig({ coding_agent_max_parallel_runs: 1, coding_agent_inject_secrets: true });
    makeProject("other");
    const secrets = await import("@/lib/project-secrets");
    secrets._resetSecretKeyCacheForTests();
    await secrets.setSecret({ name: "DEPLOY_TOKEN", value: TOKEN, scope: "site", inject: true });
    // The work had it, and the owner took it away since: only the last server's memory could mask it.
    builderWrites(1, ["a.js", "b.js", "c.js"]);
    builderDoes(1, `printf "%s\\n" "$DEPLOY_TOKEN" > token.txt; rm -f ${JSON.stringify(path.join(root, "data", "secrets.json"))}\n`);
    builderDoes(2, HOLD());
    fs.writeFileSync(path.join(base, "builder-3.jsonl"), stream([init("sess-builder"), result(`token.txt holds ${TOKEN}.`)]));
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner" });
    await lib.startOrQueueRun(other("hold the slot"));
    await vi.waitFor(() => expect(lib.getRun(started.id)?.status).toBe("queued"), { timeout: 20_000, interval: 20 });
    await vi.waitFor(() => expect(builderTurns()).toHaveLength(2), { timeout: 20_000, interval: 20 });
    expect(fs.readFileSync(path.join(projectDir, "token.txt"), "utf-8")).toContain(TOKEN);
    await restartWaiting(started.id);
    await lib.pumpRunQueue();
    const run = await settledForGood(started.id);
    expect(run).toMatchObject({ status: "completed", acceptance: { state: "unchecked", drafts: 0 } });
    expect(run.acceptance?.note).toContain("DEPLOY_TOKEN");
    expect(builderTurns()).toHaveLength(2);
    expect(JSON.stringify(run)).not.toContain(TOKEN);
  });

  it("the owner's Stop of a waiting draft round leaves the run stopped, not checked", async () => {
    writeConfig({ coding_agent_max_parallel_runs: 1 });
    makeProject("other");
    builderWrites(1, ["a.js", "b.js", "c.js"]);
    builderDoes(2, HOLD());
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner" });
    await lib.startOrQueueRun(other("hold the slot"));
    await vi.waitFor(() => expect(lib.getRun(started.id)?.status).toBe("queued"), { timeout: 20_000, interval: 20 });
    expect(await lib.cancelQueuedRun(started.id)).toMatchObject({ status: "stopped" });
    expect(lib.getRun(started.id)?.acceptance?.state).toBe("unchecked");
    open();
    expect(await lib.waitForRunSettled(started.id, 20_000)).toBe(true);
    expect(lib.runChainOpen(started.id)).toBe(false);
  });
});

describe("a cap stop goes to who started the run (TASK-3924)", () => {
  /** A run stopped at a cap of one round by its checker: two failed verdicts. */
  async function capped(source: "agent" | "owner", said?: string): Promise<Run> {
    writeConfig({ coding_agent_review_rounds: 1 });
    checkerAnswers(1, { c1: "pass", c2: "fail" });
    checkerAnswers(2, { c1: "pass", c2: "fail" });
    if (said) fs.writeFileSync(path.join(base, "builder-2.jsonl"), stream([init("sess-builder"), result(said)]));
    const started = await lib.startRun({ task: "build", projectId: "site", source, acceptance: GIVEN });
    const run = await settledForGood(started.id);
    expect(run).toMatchObject({ status: "gave_up", fixRounds: { used: 1, max: 1, stop: { source: "checker" } } });
    return run;
  }
  const entries = async () => (await import("@/lib/coding-decisions")).listDecisions({ status: "all" });

  it("the assistant's run: no decision, and its wake says what the checker saw and asks for help", async () => {
    announceCodingAgent.mockResolvedValueOnce(true);
    const { id } = await capped("agent");
    await vi.waitFor(() => expect(lib.getRun(id)?.capWake?.told).toBe(true));
    expect(await entries()).toEqual([]);
    const { buildChatNotice } = await vi.importActual<typeof import("@/lib/coding-agent-notify")>("@/lib/coding-agent-notify");
    const { message } = buildChatNotice(noticesOf(id)[0] as Run, "openclaw");
    expect(message).toContain("stopped at the fix-round limit");
    expect(message).toContain("You are asked first: the owner was not.");
    expect(message).toMatch(/- c2: GET \/health answers 200 — checker: \S/);
    expect(message).toContain(`call coding_agent_resume (run_id "${id}"`);
    expect(message).toContain("ask_owner true");
    // …and the way to take it as it is, its own run being good (TASK-4087).
    expect(message).toContain("with accept true, and what you checked as message");
  });

  /** The notice as the box sends it, into a gateway that takes every turn: what the main conversation was sent. */
  async function realNotice(): Promise<ReturnType<typeof vi.fn>> {
    const mainSend = vi.fn(async () => ({ sessionKey: "agent:main:main" }));
    vi.doMock("@/lib/openclaw-gateway-ws", () => ({ GatewayWsUnavailableError: class extends Error {}, gatewayWsChatSendMain: mainSend, gatewayWsCall: vi.fn(async () => ({})) }));
    vi.doMock("@/lib/harness", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/harness")>()), getActiveHarness: async () => "openclaw" }));
    const actual = await vi.importActual<typeof import("@/lib/coding-agent-notify")>("@/lib/coding-agent-notify");
    announceCodingAgent.mockImplementation(async (run) => (await actual.announceCodingAgent(run as Run)) === true);
    return mainSend;
  }

  it("the assistant's run with no chat on record: the owner's main conversation is asked, and no owner decision opens (TASK-4088)", async () => {
    const mainSend = await realNotice();
    const { id } = await capped("agent");
    await vi.waitFor(() => expect(lib.getRun(id)?.capWake?.told).toBe(true), { timeout: 5_000 });
    expect(mainSend).toHaveBeenCalledTimes(1);
    expect(String((mainSend.mock.calls as unknown[][])[0][0])).toContain(id);
    expect(await entries()).toEqual([]);
    // Nor the owner's finish card.
    expect((await import("@/lib/kv-store")).kvGet("ui:pending-actions") ?? "").not.toContain(id);
  });

  it("the owner's run: the assistant is asked first too, and may send it back to work (TASK-4088)", async () => {
    announceCodingAgent.mockResolvedValue(true);
    const { id } = await capped("owner");
    await vi.waitFor(() => expect(lib.getRun(id)?.capWake?.told).toBe(true));
    expect(await entries()).toEqual([]);
    checkerAnswers(3, { c1: "pass", c2: "pass" });
    expect((await help(id, { message: "Mount the route." })).status).toBe(202);
    await reaches(id, { status: "completed", source: "owner", helpRounds: [{ outcome: "cleared" }] });
  });

  /** The run where its next ending leaves it: it settles once per round, so an earlier one is not this. */
  async function reaches(id: string, shape: Record<string, unknown>): Promise<Run> {
    await vi.waitFor(() => expect(lib.getRun(id)).toMatchObject(shape), { timeout: 40_000, interval: 50 });
    expect(await lib.waitForRunSettled(id, 20_000)).toBe(true);
    return lib.getRun(id)!;
  }

  /** coding_agent_resume: the resume route with the assistant's bearer (or another caller's). */
  async function help(runId: string, body: Record<string, unknown> = {}, bearer = process.env.CLAWBOX_MCP_TOKEN): Promise<Response> {
    const { POST } = await import("@/app/setup-api/coding-agent/resume/route");
    return POST(new Request("http://127.0.0.1/setup-api/coding-agent/resume", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${bearer}` },
      body: JSON.stringify({ runId, ...body }),
    }));
  }

  it("the assistant's help gives fresh fix rounds up to the setting; after 3 that did not clear it exactly one alert opens, and it may help on (TASK-4088)", async () => {
    announceCodingAgent.mockResolvedValue(true);
    const { id } = await capped("agent");
    for (let n = 3; n <= 14; n++) checkerAnswers(n, { c1: "pass", c2: "fail" });
    // The setting now: two rounds, so each help is two builder turns and two looks at them.
    writeConfig({ coding_agent_review_rounds: 2 });
    for (let round = 1; round <= 3; round++) {
      await vi.waitFor(() => expect(lib.getRun(id)?.capWake?.told).toBe(true));
      expect(await entries()).toEqual([]);
      const before = builderTurns().length;
      const res = await help(id, { message: `Try ${round}: mount /health.` });
      expect(res.status).toBe(202);
      expect((await res.json()).run.fixRounds).toMatchObject({ used: 1, max: 2, stop: null });
      const again = await reaches(id, { status: "gave_up", fixRounds: { used: 2, max: 2, stop: { source: "checker" } } });
      expect(builderTurns().length - before).toBe(2);
      expect(again.messages?.at(-1)).toMatchObject({ text: `Try ${round}: mount /health.`, deliveredAt: expect.any(Number) });
    }
    await vi.waitFor(async () => expect(await entries()).toHaveLength(1));
    const [alert] = await entries();
    expect(alert).toMatchObject({ status: "open", reason: "fixRoundsOut", runId: id, params: { help: 3 }, tried: [1, 2, 3].map((n) => `Try ${n}: mount /health.`) });
    expect(alert.stillOpen).toContain("GET /health answers 200");
    // The record every round leaves, as the run's status answers it.
    expect(lib.getRun(id)?.helpRounds).toEqual([1, 2, 3].map((n) => ({ at: expect.any(Number), open: expect.stringContaining("GET /health"), guidance: `Try ${n}: mount /health.`, outcome: n === 3 ? "owner" : "open" })));

    // Only an alert: the run is not stopped or held by it, and the assistant's next help clears it.
    checkerAnswers(checkerTurns().length + 1, { c1: "pass", c2: "pass" });
    const res = await help(id, { message: "The port is wrong." });
    expect(res.status).toBe(202);
    expect((await res.json()).run.status).toBe("running");
    expect((await entries()).map((e) => [e.id, e.status])).toEqual([[alert.id, "open"]]);
    await reaches(id, { status: "completed", acceptance: { state: "passed" } });
    await vi.waitFor(() => expect(lib.getRun(id)?.helpRounds?.at(-1)).toMatchObject({ guidance: "The port is wrong.", outcome: "cleared" }));
    await vi.waitFor(async () => expect((await entries()).map((e) => [e.id, e.status])).toEqual([[alert.id, "closed"]]));
  }, 60_000);

  it("the assistant hands a point over when only the owner can decide: one card with its question, and the run is not held (TASK-4088)", async () => {
    announceCodingAgent.mockResolvedValue(true);
    const { id } = await capped("agent");
    await vi.waitFor(() => expect(lib.getRun(id)?.capWake?.told).toBe(true));
    const res = await help(id, { askOwner: true, message: "Is /health still wanted?" });
    expect(await res.json()).toMatchObject({ handedOver: true });
    expect(await entries()).toEqual([expect.objectContaining({ status: "open", params: expect.objectContaining({ handed: 1 }), tried: ["Is /health still wanted?"] })]);
    expect(lib.getRun(id)).toMatchObject({ status: "gave_up", helpRounds: [{ outcome: "owner" }] });
    checkerAnswers(3, { c1: "pass", c2: "pass" });
    expect((await help(id, { message: "Found it myself." })).status).toBe(202);
    await reaches(id, { status: "completed", acceptance: { state: "passed" } });
    expect((await entries()).map((e) => e.status)).toEqual(["closed"]);
  });

  it("a hand-over after help that did not clear it says what was tried too, and one that cannot be written leaves the card before it open (TASK-4088)", async () => {
    announceCodingAgent.mockResolvedValue(true);
    const { id } = await capped("agent");
    checkerAnswers(3, { c1: "pass", c2: "fail" });
    await vi.waitFor(() => expect(lib.getRun(id)?.capWake?.told).toBe(true));
    expect((await help(id, { message: "Mount /health." })).status).toBe(202);
    await reaches(id, { status: "gave_up", fixRounds: { stop: { source: "checker" } } });
    await vi.waitFor(() => expect(lib.getRun(id)?.capWake?.told).toBe(true));
    expect((await help(id, { askOwner: true, message: "Is /health still wanted?" })).status).toBe(200);
    const [card] = await entries();
    expect(card).toMatchObject({ status: "open", params: { handed: 1 }, tried: ["Mount /health.", "Is /health still wanted?"] });

    // Only the write of a new card fails; closing the old one alone would have gone through.
    const rename = fs.renameSync;
    const spy = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (String(to).endsWith("coding-decisions.json") && (JSON.parse(fs.readFileSync(from, "utf-8")) as { status: string }[]).some((e) => e.status === "open")) throw new Error("ENOSPC: no space left on device");
      rename(from, to);
    });
    try {
      expect((await help(id, { askOwner: true, message: "Or shall it answer 204?" })).ok).toBe(false);
    } finally {
      spy.mockRestore();
    }
    expect((await entries()).map((e) => [e.id, e.status])).toEqual([[card.id, "open"]]);
    expect(lib.getRun(id)?.helpRounds?.at(-1)?.guidance).toBe("Is /health still wanted?");
    // Written, it takes that card's place: still one open.
    expect((await help(id, { askOwner: true, message: "Or shall it answer 204?" })).status).toBe(200);
    expect((await entries()).filter((e) => e.status === "open")).toEqual([expect.objectContaining({ tried: ["Or shall it answer 204?"] })]);
  });

  it("at the cap the assistant's own question goes to the owner, not one the run asked before, which stays its to answer (TASK-4088)", async () => {
    announceCodingAgent.mockResolvedValue(true);
    const { id } = await capped("agent");
    await vi.waitFor(() => expect(lib.getRun(id)?.capWake?.told).toBe(true));
    lib.noteAssistantAsked(id, "Which colour?", true);
    expect((await help(id, { askOwner: true, message: "Is /health still wanted?" })).status).toBe(200);
    expect(await entries()).toEqual([expect.objectContaining({ reason: "fixRoundsOut", status: "open", tried: ["Is /health still wanted?"] })]);
    expect(lib.getRun(id)).toMatchObject({ helpRounds: [{ guidance: "Is /health still wanted?", outcome: "owner" }], asks: [{ text: "Which colour?" }] });
    // Stopped, it waits for no answer any more.
    lib.stopRun(id);
    expect(lib.getRun(id)?.asks ?? []).toEqual([]);
  });

  it("a run's question handed to the owner carries what the assistant says to it, and none of the questions a run may send is dropped (TASK-4088)", async () => {
    announceCodingAgent.mockResolvedValue(true);
    const { id } = await lib.startRun({ task: "build", projectId: "site", source: "agent" });
    await settledForGood(id);
    const { MAX_TEAM_MESSAGES_PER_RUN } = await import("@/lib/coding-team-messages");
    const all = Array.from({ length: MAX_TEAM_MESSAGES_PER_RUN }, (_, n) => `Question ${n + 1}?`);
    for (const text of all) lib.noteAssistantAsked(id, text, true);
    expect(lib.getRun(id)?.asks?.map((a) => a.text)).toEqual(all);
    expect((await help(id, { askOwner: true, message: "The logo is blue; shall the page be too?" })).status).toBe(200);
    const cards = await entries();
    expect(cards.map((e) => e.ask).sort()).toEqual([...all].sort());
    for (const card of cards) expect(card).toMatchObject({ reason: "runQuestion", tried: ["The logo is blue; shall the page be too?"] });
    expect(lib.getRun(id)?.asks ?? []).toEqual([]);
  });

  it("a question whose turn did not arrive goes to the owner unless it was answered meanwhile, and one that cannot be written stays on the run (TASK-4088)", async () => {
    announceCodingAgent.mockResolvedValue(true);
    const { id } = await capped("agent");
    await vi.waitFor(() => expect(lib.getRun(id)?.capWake?.told).toBe(true));
    // Answered: nothing left to ask, and the cap stop is not asked in its place.
    lib.askOwnerUndelivered(id, "Which colour?");
    expect(await entries()).toEqual([]);
    lib.noteAssistantAsked(id, "Which colour?", false);
    const file = path.join(root, "data", "coding-decisions.json");
    fs.mkdirSync(file, { recursive: true });
    lib.askOwnerUndelivered(id, "Which colour?");
    expect(lib.getRun(id)?.asks).toMatchObject([{ text: "Which colour?" }]);
    fs.rmSync(file, { recursive: true });
    // Another one the assistant did get stays its to answer.
    lib.noteAssistantAsked(id, "Which font?", true);
    lib.askOwnerUndelivered(id, "Which colour?");
    expect(await entries()).toEqual([expect.objectContaining({ reason: "runQuestion", ask: "Which colour?" })]);
    expect(lib.getRun(id)?.asks).toMatchObject([{ text: "Which font?", told: true }]);
  });

  it("the assistant's answer reaches a run that ended its turn while it waited, once; the owner's run is not its to carry on (TASK-4088)", async () => {
    const { POST } = await import("@/app/setup-api/coding-agent/message/route");
    const { ensureMcpRunTokenFile } = await import("@/lib/mcp-token");
    const answer = (runId: string, bearer = process.env.CLAWBOX_MCP_TOKEN, text = "Blue.") => POST(new Request("http://127.0.0.1/setup-api/coding-agent/message", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${bearer}` },
      body: JSON.stringify({ runId, text }),
    }));
    const asked = async (source: "agent" | "owner") => {
      const { id } = await lib.startRun({ task: "build", projectId: "site", source });
      expect((await settledForGood(id)).status).toBe("completed");
      lib.noteAssistantAsked(id, "Which colour?", true);
      return id;
    };
    const id = await asked("agent");
    // A coding run's own token carries nothing on.
    expect((await answer(id, fs.readFileSync(ensureMcpRunTokenFile(), "utf-8").trim())).status).toBe(409);
    const [first, second] = await Promise.all([answer(id), answer(id)]);
    expect([first.status, second.status]).toEqual([200, 409]);
    expect(await first.json()).toMatchObject({ queued: true, delivery: "follow_up" });
    expect(lib.getRun(id)?.asks ?? []).toEqual([]);
    const next = lib.listRuns().filter((r) => r.resumedFrom === id);
    expect(next).toEqual([expect.objectContaining({ source: "agent", task: expect.stringContaining("Answer to your question, from the assistant:\n\nBlue.") })]);
    await settledForGood(next[0].id);

    // As long as a message may be, it still goes; a start that fails for now is not "not yours to carry on".
    const long = await asked("agent");
    const switched = fs.readFileSync(path.join(root, "data", "config.json"), "utf-8");
    writeConfig({ coding_agent_enabled: false });
    const failed = await answer(long);
    expect(failed.ok).toBe(false);
    expect((await failed.json()).code).not.toBe("answer_refused");
    expect(lib.getRun(long)?.asks).toMatchObject([{ text: "Which colour?" }]);
    fs.writeFileSync(path.join(root, "data", "config.json"), switched);
    const most = "b".repeat(4_000);
    expect((await answer(long, undefined, most)).status).toBe(200);
    const [follow] = lib.listRuns().filter((r) => r.resumedFrom === long);
    expect(follow.task).toBe(most);
    await settledForGood(follow.id);

    const owners = await asked("owner");
    const refused = await answer(owners);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ code: "answer_refused", error: expect.stringContaining("only the owner can carry it on") });
    // Still there to hand over, and the owner's card takes it.
    expect(lib.getRun(owners)?.asks).toMatchObject([{ text: "Which colour?" }]);
    expect((await help(owners, { askOwner: true })).status).toBe(200);
    expect(await entries()).toEqual([expect.objectContaining({ reason: "runQuestion", runId: owners, status: "open" })]);
  });

  it.each([
    ["said there is nothing to fix", "The checker reads the wrong file; there is nothing to fix.", "assistant"],
    ["said a check cannot be met", "c2 cannot be met: this box has no network.", "assistant"],
    ["said it is done", "All fixed.", "anotherRound"],
  ])("the owner's card of a run that %s recommends the right way on (TASK-4088)", async (_what, said, recommended) => {
    const { id } = await capped("agent", said);
    await vi.waitFor(async () => expect(await entries()).toHaveLength(1));
    const [card] = await entries();
    expect(card).toMatchObject({ runId: id, status: "open" });
    expect(card.choices.filter((c) => c.recommended).map((c) => c.id)).toEqual([recommended]);
    if (recommended === "assistant") {
      expect(card.params.nothingToFix).toBe(1);
      expect(card.unblocks).toBe("The run itself says there is nothing to fix or that a check cannot be met, so another try would not help.");
      // Left to the assistant, reachable now: asked again, with nothing more for the owner.
      announceCodingAgent.mockResolvedValue(true);
      const { answerDecision } = await import("@/lib/coding-decisions");
      await answerDecision(card.id, { choiceId: "assistant" }, { by: "owner", via: "app" });
      await vi.waitFor(() => expect(lib.getRun(id)?.capWake?.told).toBe(true));
      expect((await entries()).map((e) => e.status)).toEqual(["closed"]);
    }
  });

  it.each(["owner", "agent"] as const)("what stays the owner's: a coding run's own token helps nothing, and an owner's Stop ends the assistant's part (the %s's run, TASK-4088)", async (source) => {
    announceCodingAgent.mockResolvedValue(true);
    const { id } = await capped(source);
    await vi.waitFor(() => expect(lib.getRun(id)?.capWake?.told).toBe(true));
    const { ensureMcpRunTokenFile } = await import("@/lib/mcp-token");
    const runToken = fs.readFileSync(ensureMcpRunTokenFile(), "utf-8").trim();
    for (const body of [{}, { message: "go" }, { message: "What now?", askOwner: true }]) expect((await help(id, body, runToken)).status).toBe(403);
    lib.stopRun(id);
    expect(lib.getRun(id)?.capWake ?? null).toBeNull();
    const refused = await help(id, { message: "go" });
    expect(refused.status).toBe(source === "owner" ? 403 : 409);
    if (source === "agent") expect(await refused.json()).toMatchObject({ code: "owner_stopped" });
    expect((await help(id)).status).toBe(refused.status);
    expect(builderTurns()).toHaveLength(2);
    expect(await entries()).toEqual([]);
    // Its own run, once the user asks for it again: helped as before.
    if (source === "owner") return;
    expect((await help(id, { message: "go", userAskedAgain: true })).status).toBe(202);
    await settledForGood(id);
    expect(builderTurns()).toHaveLength(3);
  });

  it("the owner's \"Leave it to me\" keeps the assistant's own run from it too (TASK-4088)", async () => {
    const { id } = await capped("agent");
    await vi.waitFor(async () => expect(await entries()).toHaveLength(1));
    const { answerDecision } = await import("@/lib/coding-decisions");
    await answerDecision((await entries())[0].id, { choiceId: "leave" }, { by: "owner", via: "app" });
    expect((await help(id, { message: "go" })).status).toBe(409);
    expect((await help(id, { message: "What now?", askOwner: true })).status).toBe(400);
    expect(builderTurns()).toHaveLength(2);
    expect((await entries()).map((e) => e.status)).toEqual(["closed"]);
  });

  it("\"Leave it to me\" on the alert while the assistant's next help is at work: that round ends, and the stop after it is the owner's (TASK-4088)", async () => {
    announceCodingAgent.mockResolvedValue(true);
    const { id } = await capped("agent");
    for (let n = 3; n <= 6; n++) checkerAnswers(n, { c1: "pass", c2: "fail" });
    for (let round = 1; round <= 3; round++) {
      await vi.waitFor(() => expect(lib.getRun(id)?.capWake?.told).toBe(true));
      expect((await help(id, { message: `Try ${round}.` })).status).toBe(202);
      await reaches(id, { status: "gave_up", fixRounds: { stop: { source: "checker" } } });
    }
    await vi.waitFor(async () => expect(await entries()).toHaveLength(1));
    expect((await help(id, { message: "Try 4." })).status).toBe(202);
    const { answerDecision } = await import("@/lib/coding-decisions");
    await answerDecision((await entries())[0].id, { choiceId: "leave" }, { by: "owner", via: "app" });
    expect(lib.getRun(id)).toMatchObject({ status: "running", fixRounds: { ownerLeft: true, stop: null } });
    const asked = announceCodingAgent.mock.calls.length;
    const run = await reaches(id, { status: "gave_up", fixRounds: { stop: { ownerLeft: true } } });
    expect(run.capWake ?? null).toBeNull();
    expect((await entries()).filter((e) => e.status === "open")).toEqual([expect.objectContaining({ reason: "fixRoundsOut", runId: id, tried: ["Try 4."] })]);
    // Its ending is told as the owner's, not as an ask to help.
    const { buildChatNotice } = await vi.importActual<typeof import("@/lib/coding-agent-notify")>("@/lib/coding-agent-notify");
    expect(announceCodingAgent.mock.calls.length).toBeGreaterThan(asked);
    expect(buildChatNotice(announceCodingAgent.mock.calls.at(-1)![0] as Run, "openclaw").message).not.toContain("coding_agent_resume");
    expect((await help(id, { message: "Try 5." })).status).toBe(409);
  }, 60_000);

  it("a Hermes question that arrived is not taken for cut off by a restart (TASK-4088)", async () => {
    announceCodingAgent.mockResolvedValue(true);
    const { id } = await capped("agent");
    await vi.waitFor(() => expect(lib.getRun(id)?.capWake?.told).toBe(true));
    lib.noteAssistantAsked(id, "Which colour?", false);
    lib.noteAssistantTold(id, "Another question");
    expect(lib.getRun(id)?.asks).toMatchObject([{ told: false }]);
    lib.noteAssistantTold(id, "Which colour?");
    expect(lib.getRun(id)?.asks).toMatchObject([{ text: "Which colour?", told: true }]);
    // The restart cut this one's turn off: only it goes to the owner.
    lib.noteAssistantAsked(id, "Which font?", false);
    await lib._resetCodingAgentStateForTests();
    lib.watchStaleDecisions();
    expect((await entries()).filter((e) => e.reason === "runQuestion").map((e) => e.ask)).toEqual(["Which font?"]);
    expect(lib.getRun(id)?.asks).toMatchObject([{ text: "Which colour?", told: true }]);
  });

  it("two helps at once are one round: the second is refused and leaves nothing on the run (TASK-4088)", async () => {
    announceCodingAgent.mockResolvedValue(true);
    const { id } = await capped("agent");
    await vi.waitFor(() => expect(lib.getRun(id)?.capWake?.told).toBe(true));
    checkerAnswers(3, { c1: "pass", c2: "fail" });
    const answers = await Promise.all([help(id, { message: "Mount the route." }), help(id, { message: "Mount the route, please." })]);
    expect(answers.map((r) => r.status).sort()).toEqual([202, 409]);
    const run = await reaches(id, { status: "gave_up", fixRounds: { stop: { source: "checker" } } });
    expect(run.helpRounds).toHaveLength(1);
    expect(run.messages).toHaveLength(1);
    expect(builderTurns()).toHaveLength(3);
  });

  it.each(["agent", "owner"] as const)("the owner's Stop while the assistant's help is being prepared holds: nothing starts, and no round is left behind (the %s's run, TASK-4088)", async (source) => {
    announceCodingAgent.mockResolvedValue(true);
    const { id } = await capped(source);
    await vi.waitFor(() => expect(lib.getRun(id)?.capWake?.told).toBe(true));
    const { fixRounds } = lib.getRun(id)!;
    duringPreparation.hook = () => { lib.stopRun(id); };
    expect((await help(id, { message: "Mount the route." })).status).toBe(409);
    expect(duringPreparation.hook).toBeNull();
    const run = lib.getRun(id)!;
    expect(run).toMatchObject({ status: "gave_up", fixRounds: { ...fixRounds, stop: { ...fixRounds!.stop, ownerLeft: true } }, messages: [] });
    expect(run.capWake ?? null).toBeNull();
    expect(run.helpRounds ?? []).toEqual([]);
    expect(builderTurns()).toHaveLength(2);
    expect((await help(id, { message: "Go on." })).status).toBe(source === "owner" ? 403 : 409);
  });

  /** The acceptance route's "take it as it is", with the assistant's bearer. */
  async function accept(runId: string, body: Record<string, unknown> = {}): Promise<Response> {
    const { POST } = await import("@/app/setup-api/coding-agent/acceptance/route");
    return POST(new Request("http://127.0.0.1/setup-api/coding-agent/acceptance", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${process.env.CLAWBOX_MCP_TOKEN}` },
      body: JSON.stringify({ runId, accept: true, reason: "I called /health: 200.", ...body }),
    }));
  }

  it.each(["stop", "leave"] as const)("a run the owner kept (%s) is not the assistant's to accept either, until the user asks again; accepted, its card and what it asked are over (TASK-4087, TASK-4088)", async (how) => {
    if (how === "stop") announceCodingAgent.mockResolvedValue(true);
    const { id } = await capped("agent");
    if (how === "stop") {
      await vi.waitFor(() => expect(lib.getRun(id)?.capWake?.told).toBe(true));
      lib.stopRun(id);
    } else {
      await vi.waitFor(async () => expect(await entries()).toHaveLength(1));
      const { answerDecision } = await import("@/lib/coding-decisions");
      await answerDecision((await entries())[0].id, { choiceId: "leave" }, { by: "owner", via: "app" });
    }
    const refused = await accept(id);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ code: "owner_stopped" });
    expect(lib.getRun(id)).toMatchObject({ status: "gave_up", acceptance: { state: "failed" } });
    lib.noteAssistantAsked(id, "Which colour?", true);
    expect((await accept(id, { userAskedAgain: true })).status).toBe(200);
    expect(lib.getRun(id)).toMatchObject({ status: "completed", acceptance: { state: "accepted", accepted: { by: "assistant" } }, asks: [] });
    expect((await entries()).filter((e) => e.status === "open")).toEqual([]);
  });

  it("the owner's run the assistant may help is not its to accept, nor does the ask name it (TASK-4087, TASK-4088)", async () => {
    announceCodingAgent.mockResolvedValue(true);
    const { buildChatNotice } = await vi.importActual<typeof import("@/lib/coding-agent-notify")>("@/lib/coding-agent-notify");
    const owners = (await capped("owner")).id;
    await vi.waitFor(() => expect(lib.getRun(owners)?.capWake?.told).toBe(true));
    expect(buildChatNotice(noticesOf(owners)[0] as Run, "openclaw").message).not.toContain("accept true");
    expect((await accept(owners)).status).toBe(403);
    expect(lib.getRun(owners)?.status).toBe("gave_up");
  });

  it("the one run a team's plan became says so on its record, over a restart too: the ask does not name accepting it, and the route refuses (TASK-4087)", async () => {
    announceCodingAgent.mockResolvedValue(true);
    writeConfig({ coding_agent_review_rounds: 1 });
    checkerAnswers(1, { c1: "pass", c2: "fail" });
    checkerAnswers(2, { c1: "pass", c2: "fail" });
    const { id } = await lib.startRun({ task: "build", projectId: "site", source: "agent", acceptance: GIVEN, teamPlan: true });
    await settledForGood(id);
    await vi.waitFor(() => expect(noticesOf(id)).toHaveLength(1));
    const { buildChatNotice } = await vi.importActual<typeof import("@/lib/coding-agent-notify")>("@/lib/coding-agent-notify");
    const { message } = buildChatNotice(noticesOf(id)[0] as Run, "openclaw");
    expect(message).toContain("You are asked first");
    expect(message).not.toContain("accept true");
    await lib._resetCodingAgentStateForTests();
    expect(lib.getRun(id)).toMatchObject({ status: "gave_up", teamPlan: true });
    expect((await accept(id)).status).toBe(403);
  });

  it("is not accepted while the assistant's help is starting: the run goes on, with its round (TASK-4087, TASK-4088)", async () => {
    announceCodingAgent.mockResolvedValue(true);
    const { id } = await capped("agent");
    await vi.waitFor(() => expect(lib.getRun(id)?.capWake?.told).toBe(true));
    checkerAnswers(3, { c1: "pass", c2: "pass" });
    // Before the help has read the setting, so before the resume itself holds the run.
    const helping = lib.helpCappedRun(id, "Mount the route.");
    expect(() => lib.acceptRun(id, "assistant", "I called /health: 200.")).toThrow(expect.objectContaining({ code: "not_settled" }));
    await helping;
    await reaches(id, { status: "completed", acceptance: { state: "passed" }, helpRounds: [{ outcome: "cleared" }] });
  });

  it("after help that did not clear it the checker is told both what failed before and what the assistant said (TASK-4087, TASK-4088)", async () => {
    announceCodingAgent.mockResolvedValue(true);
    const { id } = await capped("agent");
    await vi.waitFor(() => expect(lib.getRun(id)?.capWake?.told).toBe(true));
    checkerAnswers(3, { c1: "pass", c2: "pass" });
    expect((await help(id, { message: "Mount the route." })).status).toBe(202);
    await reaches(id, { status: "completed", acceptance: { state: "passed" } });
    const last = lib.listRuns().filter((r) => r.acceptanceOf === id).sort((a, b) => b.startedAt - a.startedAt)[0];
    expect(last.task).toContain("This is not the first look.");
    expect(last.task).toContain("Before this round the assistant said of the open checks — a claim to test, never a result:\nMount the route.");
  });

  it("on Hermes the assistant helps within the turn that asked it: the alert still opens after 3 rounds, once, and a hand-over stays noted (TASK-4088)", async () => {
    // The ask's own promise ends with the assistant's whole turn, so after its help.
    let endTurn = (): void => undefined;
    announceCodingAgent.mockImplementation(() => new Promise<boolean>((resolve) => { endTurn = () => resolve(true); }));
    const { id } = await capped("agent");
    for (let n = 3; n <= 6; n++) checkerAnswers(n, { c1: "pass", c2: "fail" });
    for (let round = 1; round <= 3; round++) {
      await vi.waitFor(() => expect(noticesOf(id)).toHaveLength(round));
      expect(await entries()).toEqual([]);
      const over = endTurn;
      expect((await help(id, { message: `Try ${round}.` })).status).toBe(202);
      over();
      await reaches(id, { status: "gave_up", capWake: { told: false }, fixRounds: { stop: { source: "checker" } } });
    }
    await vi.waitFor(() => expect(noticesOf(id)).toHaveLength(4));
    const [alert] = await entries();
    expect(alert).toMatchObject({ status: "open", reason: "fixRoundsOut", runId: id, params: { help: 3 }, tried: ["Try 1.", "Try 2.", "Try 3."] });
    expect(lib.getRun(id)?.capWake).toMatchObject({ told: false, owner: true });
    const { buildChatNotice } = await vi.importActual<typeof import("@/lib/coding-agent-notify")>("@/lib/coding-agent-notify");
    expect(buildChatNotice(noticesOf(id)[3] as Run, "hermes").message).toContain("Your last 3 rounds of help did not clear it, so the owner is told too.");

    // Helped on within that turn: still the one alert.
    const fourth = endTurn;
    expect((await help(id, { message: "Try 4." })).status).toBe(202);
    fourth();
    await reaches(id, { status: "gave_up", capWake: { told: false } });
    expect((await entries()).map((e) => [e.id, e.status])).toEqual([[alert.id, "open"]]);

    // Handed over within the turn: its end does not forget that the owner has the card.
    expect((await help(id, { askOwner: true, message: "Is /health still wanted?" })).status).toBeLessThan(300);
    endTurn();
    await vi.waitFor(() => expect(lib.getRun(id)?.capWake).toMatchObject({ told: true, owner: true }));
    expect((await entries()).filter((e) => e.status === "open")).toHaveLength(1);
  }, 60_000);

  it("the owner's alert that could not be written at the third round is tried again by the next sweep, not after an hour (TASK-4088)", async () => {
    announceCodingAgent.mockResolvedValue(true);
    const { id } = await capped("agent");
    for (let n = 3; n <= 5; n++) checkerAnswers(n, { c1: "pass", c2: "fail" });
    const file = path.join(root, "data", "coding-decisions.json");
    for (let round = 1; round <= 3; round++) {
      await vi.waitFor(() => expect(lib.getRun(id)?.capWake?.told).toBe(true));
      expect(await entries()).toEqual([]);
      const dbg = await help(id, { message: `Try ${round}.` });
      expect([round, dbg.status, await dbg.text()]).toEqual([round, 202, expect.anything()]);
      if (round === 3) fs.mkdirSync(file, { recursive: true });
      await reaches(id, { status: "gave_up", fixRounds: { stop: { source: "checker" } } });
    }
    await vi.waitFor(() => expect(lib.getRun(id)?.capWake?.told).toBe(true));
    expect(lib.getRun(id)?.capWake?.owner).toBeUndefined();
    fs.rmSync(file, { recursive: true });
    lib.watchStaleDecisions();
    expect(await entries()).toEqual([expect.objectContaining({ status: "open", reason: "fixRoundsOut", runId: id, params: expect.objectContaining({ help: 3 }) })]);
    expect(lib.getRun(id)?.capWake).toMatchObject({ told: true, owner: true });
  }, 60_000);

  it("only the question the assistant left for an hour goes to the owner, not one just asked (TASK-4088)", async () => {
    announceCodingAgent.mockResolvedValue(true);
    const { id } = await capped("agent");
    await vi.waitFor(() => expect(lib.getRun(id)?.capWake?.told).toBe(true));
    const start = Date.now();
    lib.noteAssistantAsked(id, "Stripe or PayPal?", true);
    const now = vi.spyOn(Date, "now").mockReturnValue(start + 50 * 60_000);
    try {
      lib.noteAssistantAsked(id, "Which colour?", true);
      now.mockReturnValue(start + 61 * 60_000);
      lib.watchStaleDecisions();
      expect((await entries()).filter((e) => e.reason === "runQuestion").map((e) => e.ask)).toEqual(["Stripe or PayPal?"]);
    } finally {
      now.mockRestore();
    }
    expect(lib.getRun(id)?.asks?.map((a) => a.text)).toEqual(["Which colour?"]);
  });

  it("a question left to the assistant by a run that then passed its checks stays its to answer, and never becomes the owner's (TASK-4087, TASK-4088)", async () => {
    announceCodingAgent.mockResolvedValue(true);
    holdChecker(1);
    checkerAnswers(1, { c1: "pass", c2: "pass" });
    const { id } = await lib.startRun({ task: "build", projectId: "site", source: "agent", acceptance: GIVEN });
    await vi.waitFor(() => expect(lib.getRun(id)?.acceptance?.checkerRunId).toBeTruthy(), { timeout: 20_000, interval: 10 });
    lib.noteAssistantAsked(id, "Which colour?", false);
    releaseChecker(1);
    expect(await settledForGood(id)).toMatchObject({ status: "completed", acceptance: { state: "passed" } });
    // Its turn did not arrive at first, then it did.
    lib.askOwnerUndelivered(id, "Which colour?");
    lib.noteAssistantTold(id, "Which colour?");
    expect(lib.getRun(id)?.asks).toMatchObject([{ text: "Which colour?" }]);
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 61 * 60_000);
    try {
      lib.watchStaleDecisions();
    } finally {
      now.mockRestore();
    }
    expect(await entries()).toEqual([]);
    expect(lib.getRun(id)?.asks ?? []).toEqual([]);
  });

  it("a question written down after its run was accepted as it is never becomes the owner's (TASK-4087)", async () => {
    announceCodingAgent.mockResolvedValue(true);
    const { id } = await capped("agent");
    await vi.waitFor(() => expect(lib.getRun(id)?.capWake?.told).toBe(true));
    lib.acceptRun(id, "assistant", "I called /health: 200.");
    // The turn that carried it was still on its way when the run was accepted, and did not arrive.
    lib.noteAssistantAsked(id, "Which colour?", false);
    lib.askOwnerUndelivered(id, "Which colour?");
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 61 * 60_000);
    try {
      lib.watchStaleDecisions();
    } finally {
      now.mockRestore();
    }
    expect((await entries()).filter((e) => e.status === "open")).toEqual([]);
    expect(lib.getRun(id)?.asks ?? []).toEqual([]);
  });

  it("an ask not acted on within the hour goes to the owner too, once (TASK-4088)", async () => {
    announceCodingAgent.mockResolvedValue(true);
    const { id } = await capped("agent");
    await vi.waitFor(() => expect(lib.getRun(id)?.capWake?.told).toBe(true));
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 61 * 60_000);
    try {
      lib.watchStaleDecisions();
      lib.watchStaleDecisions();
      expect(await entries()).toEqual([expect.objectContaining({ reason: "fixRoundsOut", runId: id, status: "open" })]);
    } finally {
      now.mockRestore();
    }
    expect(lib.getRun(id)?.capWake).toMatchObject({ told: true, owner: true });
  });

  it.each(["passes", "fails again"] as const)("the assistant's resume starts one more round in the same session, and the checker judges it: %s", async (how) => {
    announceCodingAgent.mockResolvedValue(true);
    const { id } = await capped("agent");
    checkerAnswers(3, { c1: "pass", c2: how === "passes" ? "pass" : "fail" });
    announceCodingAgent.mockClear();
    // What coding_agent_resume does: the resume route, with the assistant's bearer.
    const { POST } = await import("@/app/setup-api/coding-agent/resume/route");
    const res = await POST(new Request("http://127.0.0.1/setup-api/coding-agent/resume", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${process.env.CLAWBOX_MCP_TOKEN}` },
      body: JSON.stringify({ runId: id }),
    }));
    expect(res.status).toBe(202);
    const run = await settledForGood(id);
    // One builder turn more, told what failed, and one look at it.
    expect(builderTurns()).toHaveLength(3);
    expect(builderTurns()[2].argv).toContain("--resume sess-builder");
    expect(builderTurns()[2].stdin).toContain("c2: GET /health answers 200");
    // Named as who it was, in the run's history and to the run: the owner did nothing.
    expect(builderTurns()[2].stdin).toContain("the assistant resumed this run themselves.");
    expect(JSON.stringify(run.progress)).toContain("Resumed by the assistant");
    expect(JSON.stringify(run.progress)).not.toContain("Resumed by the owner");
    expect(checkerTurns()).toHaveLength(3);
    if (how === "passes") expect(run).toMatchObject({ status: "completed", acceptance: { state: "passed" }, fixRounds: { stop: null } });
    else expect(run).toMatchObject({ status: "gave_up", fixRounds: { stop: { source: "checker" } } });
    expect(noticesOf(id)).toHaveLength(1);
    expect(await entries()).toEqual([]);
  });

  it("the assistant's run no chat could be told of: the owner is asked after all", async () => {
    const { id } = await capped("agent");
    await vi.waitFor(async () => expect(await entries()).toEqual([expect.objectContaining({ reason: "fixRoundsOut", runId: id, status: "open" })]));
    expect(lib.getRun(id)?.capWake ?? null).toBeNull();
  });

  it("a restart before the assistant's chat had the wake: the next boot asks the owner", async () => {
    announceCodingAgent.mockImplementationOnce(() => new Promise<boolean>(() => {}));
    const { id } = await capped("agent");
    expect(await entries()).toEqual([]);
    await lib._resetCodingAgentStateForTests();
    lib.watchStaleDecisions();
    expect(await entries()).toEqual([expect.objectContaining({ reason: "fixRoundsOut", runId: id, status: "open" })]);
    expect(lib.getRun(id)?.capWake ?? null).toBeNull();
  });

  it("the boot's look asks the owner about a team whose ask the restart cut off too (TASK-4088)", async () => {
    const { createBoard, saveBoard, loadBoard } = await import("@/lib/coding-team-board");
    const board = createBoard({ goal: "Build the site", projectId: "p", directory: projectDir, source: "agent" }, { kind: "owner" });
    saveBoard({ ...board, status: "stopped", finishedAt: Date.now(), fixCap: { taskId: null, rounds: 1, max: 1, openPoint: "the page is empty", source: "checker", at: Date.now() }, capWake: { at: Date.now(), told: false } });
    lib.watchStaleDecisions();
    await vi.waitFor(async () => expect(await entries()).toEqual([expect.objectContaining({ teamId: board.id, status: "open" })]));
    expect(loadBoard(board.id)?.capWake ?? null).toBeNull();
  });

  it("the ending and the wake's marker reach the disk in one write", async () => {
    const runsFile = path.join(root, "data", "coding-agent-runs.json");
    const rename = fs.renameSync;
    const seen: unknown[] = [];
    const spy = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      rename(from, to);
      if (String(to) !== runsFile) return;
      const run = (JSON.parse(fs.readFileSync(runsFile, "utf-8")) as Run[]).find((r) => r.status === "gave_up");
      if (run) seen.push(run.capWake ?? null);
    });
    announceCodingAgent.mockResolvedValueOnce(true);
    try { await capped("agent"); } finally { spy.mockRestore(); }
    expect(seen[0]).toEqual({ at: expect.any(Number), told: false });
  });

  it("a wake this boot sent itself is left to its own announce by the boot sweep", async () => {
    let told: (value: boolean) => void = () => {};
    announceCodingAgent.mockImplementationOnce(() => new Promise<boolean>((resolve) => { told = resolve; }));
    const { id } = await capped("agent");
    // The boot hook runs its own copy of the module (process-store.ts).
    vi.resetModules();
    const boot = await import("@/lib/coding-agent");
    expect(boot).not.toBe(lib);
    boot.watchStaleDecisions();
    expect(await entries()).toEqual([]);
    told(true);
    await vi.waitFor(() => expect(lib.getRun(id)?.capWake?.told).toBe(true));
    expect(await entries()).toEqual([]);
  });

  it.each(["boot", "sweep"] as const)("an owner's entry that could not be written is asked again by the next %s", async (by) => {
    const decisionsFile = path.join(root, "data", "coding-decisions.json");
    fs.mkdirSync(decisionsFile, { recursive: true });
    const { id } = await capped("agent");
    await vi.waitFor(() => expect(noticesOf(id)).toHaveLength(1));
    expect(lib.getRun(id)?.capWake).toMatchObject({ told: false });
    fs.rmSync(decisionsFile, { recursive: true });
    if (by === "boot") await lib._resetCodingAgentStateForTests();
    lib.watchStaleDecisions();
    expect(await entries()).toEqual([expect.objectContaining({ reason: "fixRoundsOut", runId: id, status: "open" })]);
  });

  it.each(["throws", "never starts"] as const)("the assistant's resume whose launch never starts keeps the unverified copy unmerged and the run as it waited (launch %s)", async (fault) => {
    initGitRepo(projectDir);
    newestCommitSince.mockResolvedValue("abc1234");
    builderDoes(1, "echo work > work.txt && git add -A && git -c user.email=t@example.com -c user.name=T commit -qm work\n");
    announceCodingAgent.mockResolvedValue(true);
    const { id } = await capped("agent");
    await vi.waitFor(() => expect(lib.getRun(id)?.capWake?.told).toBe(true));
    const run = lib.getRun(id)!;
    if (fault === "throws") spawnFault.once = true;
    else childStartFault.once = true;
    // It waits a while: a resume moves the start by that gap, and gives it back.
    await new Promise((resolve) => setTimeout(resolve, 20));
    await expect(lib.resumeRun(id)).rejects.toMatchObject({ kind: "not_ready" });
    expect(await lib.waitForRunSettled(id, 20_000)).toBe(true);
    const kept = lib.getRun(id)!;
    expect(kept).toMatchObject({ status: "gave_up", resumable: true, startedAt: run.startedAt, fixRounds: run.fixRounds, capWake: run.capWake });
    expect(kept.attempts).toEqual(run.attempts);
    expect(kept.worktree?.removed).toBe(false);
    expect(fs.existsSync(kept.worktree!.path)).toBe(true);
    expect(fs.existsSync(path.join(projectDir, "work.txt"))).toBe(false);
  });

  it.each(["during", "after"] as const)("a wake that fails %s a launch that never starts: the owner is asked", async (when) => {
    let told: (value: boolean) => void = () => {};
    announceCodingAgent.mockImplementationOnce(() => new Promise<boolean>((resolve) => { told = resolve; }));
    const { id } = await capped("agent");
    const runsFile = path.join(root, "data", "coding-agent-runs.json");
    const rename = fs.renameSync;
    let launching = false;
    const spy = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      rename(from, to);
      if (when !== "during" || launching || String(to) !== runsFile || lib.getRun(id)?.status !== "running") return;
      launching = true;
      told(false);
    });
    spawnFault.once = true;
    try { await expect(lib.resumeRun(id)).rejects.toMatchObject({ kind: "not_ready" }); } finally { spy.mockRestore(); }
    expect(launching).toBe(when === "during");
    if (when === "after") {
      expect(lib.getRun(id)?.capWake).toMatchObject({ told: false });
      expect(await entries()).toEqual([]);
      told(false);
    }
    await vi.waitFor(async () => expect(await entries()).toEqual([expect.objectContaining({ reason: "fixRoundsOut", runId: id, status: "open" })]));
    expect(lib.getRun(id)?.capWake ?? null).toBeNull();
  });

  it.each([["the assistant", "open"], ["the owner", "superseded"]] as const)("a message to the capped run from %s: the run's own question is %s", async (from, status) => {
    announceCodingAgent.mockResolvedValueOnce(true);
    const { id } = await capped("agent");
    const { openDecision } = await import("@/lib/coding-decisions");
    const { runQuestionDecision } = await import("@/lib/coding-decision-state");
    openDecision(runQuestionDecision({ runId: id, projectId: "site", text: "Which colour?" }));
    const revision = lib.runMessageRevision(id);
    lib.queueRunMessage(id, "Make GET /health answer 200.", { fromAssistant: from === "the assistant" });
    expect(await entries()).toEqual([expect.objectContaining({ reason: "runQuestion", runId: id, ...(status === "open" ? { status } : { closedReason: status }) })]);
    expect(lib.runMessageRevision(id)).toBe(from === "the assistant" ? revision : revision + 1);
  });

  it("the assistant's message leaves the run's own question open after the owner was asked instead", async () => {
    const { id } = await capped("agent");
    await vi.waitFor(async () => expect(await entries()).toHaveLength(1));
    expect(lib.getRun(id)?.capWake ?? null).toBeNull();
    const { openDecision } = await import("@/lib/coding-decisions");
    const { runQuestionDecision } = await import("@/lib/coding-decision-state");
    openDecision(runQuestionDecision({ runId: id, projectId: "site", text: "Which colour?" }));
    lib.queueRunMessage(id, "Make GET /health answer 200.", { fromAssistant: true });
    expect(await entries()).toContainEqual(expect.objectContaining({ reason: "runQuestion", runId: id, status: "open" }));
  });
});

describe("One more round on a checker's cap stop whose launch never starts (TASK-3449)", () => {
  it.each(["throws", "never starts"] as const)("keeps the unverified copy unmerged, the run as it waited and the entry open to answer again (launch %s)", async (fault) => {
    initGitRepo(projectDir);
    writeConfig({ coding_agent_review_rounds: 1 });
    newestCommitSince.mockResolvedValue("abc1234");
    builderDoes(1, "echo work > work.txt && git add -A && git -c user.email=t@example.com -c user.name=T commit -qm work\n");
    checkerAnswers(1, { c1: "pass", c2: "fail" });
    checkerAnswers(2, { c1: "pass", c2: "fail" });
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner", acceptance: GIVEN });
    const run = await settledForGood(started.id);
    expect(run.status).toBe("gave_up");
    expect(run.acceptance?.state).toBe("failed");
    expect(run.fixRounds?.stop).toMatchObject({ source: "checker" });
    const { listDecisions, answerDecision } = await import("@/lib/coding-decisions");
    const entry = listDecisions().find((e) => e.reason === "fixRoundsOut");
    expect(entry).toBeTruthy();

    if (fault === "throws") spawnFault.once = true;
    else childStartFault.once = true;
    const { entry: answered } = await answerDecision(entry!.id, { choiceId: "anotherRound" }, { by: "owner", via: "app" });
    expect(answered).toMatchObject({ status: "open", outcome: { ok: false } });
    expect(await lib.waitForRunSettled(started.id, 20_000)).toBe(true);
    const kept = lib.getRun(started.id)!;
    expect(kept).toMatchObject({ status: "gave_up", resumable: true, fixRounds: { stop: expect.objectContaining({ source: "checker" }) } });
    // As it waited: no attempt added by the launch that never ran, its pull-request step as it was.
    expect(kept.attempts).toEqual(run.attempts);
    expect(kept.pr ?? null).toEqual(run.pr ?? null);
    // Nothing unverified went home: the copy is still there, the project folder without its work.
    expect(kept.worktree?.removed).toBe(false);
    expect(fs.existsSync(kept.worktree!.path)).toBe(true);
    expect(fs.existsSync(path.join(projectDir, "work.txt"))).toBe(false);
  });
});

describe("runChainOpen — the runs route's chainOpen", () => {
  it("is true while the checker is at work on a completed run, and false once the chain is over", async () => {
    // The checker is held until the window has been looked at.
    holdChecker(1);
    checkerAnswers(1, { c1: "pass", c2: "pass" });
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner", acceptance: GIVEN });
    // However short the list asked for, it is on it from its end to its checker's answer (TASK-4111).
    const listed = () => lib.listRuns(0).some((r) => r.id === started.id), missed: string[] = [];
    await vi.waitFor(() => {
      if (!listed()) missed.push(lib.getRun(started.id)!.status);
      expect(lib.getRun(started.id)?.acceptance?.checkerRunId).toBeTruthy();
    }, { timeout: 30_000, interval: 5 });
    expect(missed).toEqual([]);
    expect(lib.getRun(started.id)?.status).toBe("completed");
    expect(lib.runChainOpen(started.id)).toBe(true);
    expect(listed()).toBe(true);
    releaseChecker(1);
    const run = await settledForGood(started.id);
    expect(run.acceptance?.state).toBe("passed");
    expect(lib.runChainOpen(started.id)).toBe(false);
    expect(listed()).toBe(false);
  });

  it("stays true while the checker is paused, and is false once the owner stopped it", async () => {
    // Held before its answer, so the Pause lands while it has not answered.
    holdChecker(1);
    checkerAnswers(1, { c1: "pass", c2: "pass" });
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner", acceptance: GIVEN });
    await vi.waitFor(() => expect(lib.getRun(started.id)?.acceptance?.checkerRunId).toBeTruthy(), { timeout: 30_000, interval: 10 });
    const checkerId = lib.getRun(started.id)!.acceptance!.checkerRunId!;
    lib.pauseRun(checkerId);
    await vi.waitFor(() => expect(lib.getRun(checkerId)?.status).toBe("paused"), { timeout: 20_000, interval: 20 });
    await lib.waitForRunSettled(checkerId, 20_000);
    expect(lib.runChainOpen(started.id)).toBe(true);
    lib.stopRun(checkerId);
    const run = await settledForGood(started.id);
    expect(run.acceptance?.state).toBe("unchecked");
    expect(lib.runChainOpen(started.id)).toBe(false);
  });

  it("stays true while the run's automatic review pass is paused before the checker starts, and is false once the owner stopped it", async () => {
    writeConfig({ coding_agent_review_pass: true });
    builderWrites(1, ["a.js"]);
    // The review pass (the next builder-side turn) takes its time.
    builderDoes(2, "sleep 5\n");
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner", acceptance: GIVEN });
    await vi.waitFor(() => expect(lib.listRuns().find((r) => r.reviewOf === started.id)?.status).toBe("running"), { timeout: 30_000, interval: 10 });
    const reviewId = lib.listRuns().find((r) => r.reviewOf === started.id)!.id;
    lib.pauseRun(reviewId);
    await vi.waitFor(() => expect(lib.getRun(reviewId)?.status).toBe("paused"), { timeout: 20_000, interval: 20 });
    await lib.waitForRunSettled(reviewId, 20_000);
    expect(lib.getRun(started.id)?.acceptance?.state).toBe("ready");
    expect(lib.runChainOpen(started.id)).toBe(true);
    lib.stopRun(reviewId);
    await lib.waitForRunSettled(reviewId, 20_000);
    await vi.waitFor(() => expect(lib.runChainOpen(started.id)).toBe(false), { timeout: 20_000, interval: 20 });
  });

  it("a paused review pass resumes in its run's folder: the run's own hold is not against it, another run's start still is", async () => {
    writeConfig({ coding_agent_review_pass: true });
    builderWrites(1, ["a.js"]);
    builderDoes(2, "sleep 5\n");
    checkerAnswers(1, { c1: "pass", c2: "pass" });
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner", acceptance: GIVEN });
    await vi.waitFor(() => expect(lib.listRuns().find((r) => r.reviewOf === started.id)?.status).toBe("running"), { timeout: 30_000, interval: 10 });
    const reviewId = lib.listRuns().find((r) => r.reviewOf === started.id)!.id;
    lib.pauseRun(reviewId);
    await vi.waitFor(() => expect(lib.getRun(reviewId)?.status).toBe("paused"), { timeout: 20_000, interval: 20 });
    await lib.waitForRunSettled(reviewId, 20_000);
    await expect(lib.startRun({ task: "something else", projectId: "site", source: "owner" })).rejects.toMatchObject({ kind: "busy", message: expect.stringContaining(started.id) });
    await lib.resumeRun(reviewId);
    const run = await settledForGood(started.id);
    expect(run.acceptance?.state).toBe("passed");
  });

  it("holds the folder of a run still to be asked for its list while its review pass is paused: another run's start is refused (TASK-3514)", async () => {
    writeConfig({ coding_agent_review_pass: true });
    builderWrites(1, ["a.js", "b.js", "c.js"]);
    builderDoes(2, "sleep 5\n");
    // The draft round is the builder turn after the resumed review pass.
    builderDrafts(3, { checks: DRAFT });
    builderDrafts(4, { checks: DRAFT });
    checkerAnswers(1, { c1: "pass", c2: "pass", c3: "pass" });
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner" });
    await vi.waitFor(() => expect(lib.listRuns().find((r) => r.reviewOf === started.id)?.status).toBe("running"), { timeout: 30_000, interval: 10 });
    const reviewId = lib.listRuns().find((r) => r.reviewOf === started.id)!.id;
    lib.pauseRun(reviewId);
    await vi.waitFor(() => expect(lib.getRun(reviewId)?.status).toBe("paused"), { timeout: 20_000, interval: 20 });
    await lib.waitForRunSettled(reviewId, 20_000);
    // No list yet: it is asked for one once the review pass is over.
    expect(lib.getRun(started.id)?.acceptance).toMatchObject({ state: "drafting", checks: [], drafts: 0 });
    await expect(lib.startRun({ task: "something else", projectId: "site", source: "owner" })).rejects.toMatchObject({ kind: "busy", message: expect.stringContaining(started.id) });
    await lib.resumeRun(reviewId);
    const run = await settledForGood(started.id);
    expect(run.acceptance).toMatchObject({ state: "passed", drafts: 1 });
  });

  it("is false for a drafted list below the size: no checker will come", async () => {
    builderDrafts(1, { checks: DRAFT });
    builderWrites(1, ["a.js"]);
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner" });
    const run = await settledForGood(started.id);
    expect(run.acceptance?.state).toBe("ready");
    expect(lib.runChainOpen(started.id)).toBe(false);
  });
});

describe("a check a restart cut in two", () => {
  const runsFile = () => path.join(root, "data", "coding-agent-runs.json");
  /** What the server left on disk when it went, edited by `edit`; then the boot sweep. */
  async function restartWith(edit: (runs: Record<string, unknown>[]) => Record<string, unknown>[]): Promise<void> {
    await lib._resetCodingAgentStateForTests();
    const runs = JSON.parse(fs.readFileSync(runsFile(), "utf-8")) as Record<string, unknown>[];
    fs.writeFileSync(runsFile(), JSON.stringify(edit(runs)));
    // Forgotten again: the drain above may have read the file back in.
    await lib._resetCodingAgentStateForTests();
    vi.resetModules();
    lib = await import("@/lib/coding-agent");
    await lib.reconcileAfterRestart();
  }

  it("replays the settle of a checker that ended while its verdict never reached the run", async () => {
    checkerAnswers(1, { c1: "pass", c2: "pass" });
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner", acceptance: GIVEN });
    const done = await settledForGood(started.id);
    const checkerId = done.acceptance!.checkerRunId!;
    // The checker's record is terminal; the run still says checking, its verdict lost.
    await restartWith((runs) => runs.map((r) => (r.id === started.id ? { ...r, acceptance: { ...(r.acceptance as object), state: "checking", results: [], checkedAt: null, checkerRunId: checkerId } } : r)));
    await vi.waitFor(() => expect(lib.getRun(started.id)?.acceptance?.state).toBe("passed"), { timeout: 20_000, interval: 20 });
    await vi.waitFor(() => expect(lib.runChainOpen(started.id)).toBe(false), { timeout: 20_000, interval: 20 });
  });

  it("keeps nothing a checker printed after the restart when the builder's secret can no longer be had: no value on its record or report", async () => {
    const TOKEN = "builder-secret-0123456789abcdef";
    writeConfig({ coding_agent_inject_secrets: true });
    const secrets = await import("@/lib/project-secrets");
    secrets._resetSecretKeyCacheForTests();
    await secrets.setSecret({ name: "DEPLOY_TOKEN", value: TOKEN, scope: "site", inject: true });
    // The builder had it, put it in a file, and the owner took it away: no resolve gives it back.
    builderDoes(1, `printf "%s\\n" "$DEPLOY_TOKEN" > token.txt; rm -f ${JSON.stringify(path.join(root, "data", "secrets.json"))}\n`);
    checkerAnswers(1, { c1: "pass", c2: "pass" });
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner", acceptance: GIVEN });
    const done = await settledForGood(started.id);
    const checkerId = done.acceptance!.checkerRunId!;
    const streams = path.join(root, "data", "coding-agent-streams");
    const { artifactsDir } = await import("@/lib/coding-agent-artifacts");
    const report = path.join(artifactsDir(checkerId), "report.md");
    // The server went while the checker was live: its last answer, quoting the
    // builder's file, is in its log unread (from offset 0 of the log as the
    // settle above left none), and nothing of it was settled.
    await restartWith((runs) => {
      fs.writeFileSync(path.join(streams, `${checkerId}.jsonl`), stream([result(`I ran the checks.\n${JSON.stringify({ checks: [{ id: "c1", result: "pass", evidence: `token.txt holds ${TOKEN}` }, { id: "c2", result: "pass", evidence: "ok" }] })}`)]));
      fs.rmSync(report, { force: true });
      return runs.map((r) => (r.id === started.id
        ? { ...r, acceptance: { ...(r.acceptance as object), state: "checking", results: [], checkedAt: null, checkerRunId: checkerId } }
        : r.id === checkerId ? { ...r, status: "running", completedAt: null, pgid: null, unit: null, resultText: null, summary: null, streamOffset: 0 } : r));
    });
    await vi.waitFor(() => expect(lib.runChainOpen(started.id)).toBe(false), { timeout: 20_000, interval: 20 });
    expect(await lib.waitForRunSettled(checkerId, 20_000)).toBe(true);
    const checker = lib.getRun(checkerId)!;
    expect(checker.status).not.toBe("running");
    expect(JSON.stringify(checker)).not.toContain(TOKEN);
    expect(fs.existsSync(report) ? fs.readFileSync(report, "utf-8") : "").not.toContain(TOKEN);
    expect(JSON.stringify(lib.getRun(started.id))).not.toContain(TOKEN);
    // Its answer is not read: the chain went on as for a checker lost to the restart.
    expect(lib.getRun(started.id)?.acceptance?.state).toBe("unchecked");
  });

  /**
   * A finished run whose checker's throwaway folder is back on disk and named
   * on its record again, as a settle the restart cut short left it; the
   * record then edited by `edit` (the run's and the checker's), and the boot sweep.
   */
  async function restartWithCheckout(edit: (r: Record<string, unknown>, ids: { run: string; checker: string; checkout: string }) => Record<string, unknown>): Promise<{ run: string; checker: string; checkout: string }> {
    checkerAnswers(1, { c1: "pass", c2: "pass" });
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner", acceptance: GIVEN });
    const done = await settledForGood(started.id);
    const ids = { run: started.id, checker: done.acceptance!.checkerRunId!, checkout: path.join(projectDir, ".clawbox", "worktrees", `check-${started.id}-1`) };
    fs.mkdirSync(ids.checkout, { recursive: true });
    fs.writeFileSync(path.join(ids.checkout, "left.txt"), "left by the checker");
    await restartWith((runs) => runs.map((r) => edit(r.id === ids.run ? { ...r, acceptance: { ...(r.acceptance as object), state: "checking", results: [], checkedAt: null, checkerRunId: ids.checker, checkout: { path: ids.checkout, project: projectDir } } } : r, ids)));
    return ids;
  }
  const KEPT_LINE = "The run's copy of the project was kept: what the checker started could not be confirmed ended";

  it("replays a checker's settle with its throwaway folder KEPT while systemd cannot confirm nothing of it is left", async () => {
    const asked: string[] = [];
    // A scope of the checker's still on its way out.
    fakeScope.scopesGone = async (runId) => { asked.push(runId); return false; };
    const ids = await restartWithCheckout((r) => r);
    await vi.waitFor(() => expect(lib.getRun(ids.run)?.acceptance?.state).toBe("passed"), { timeout: 20_000, interval: 20 });
    await vi.waitFor(() => expect(lib.runChainOpen(ids.run)).toBe(false), { timeout: 20_000, interval: 20 });
    expect(asked).toEqual([ids.checker]);
    expect(fs.existsSync(path.join(ids.checkout, "left.txt"))).toBe(true);
    expect(lib.getRun(ids.run)?.acceptance?.checkout).toBeNull();
    expect(lib.getRun(ids.checker)?.progress).toContain(KEPT_LINE);
  });

  it("replays a checker's settle and removes its throwaway folder once systemd confirms every scope of it stopped and empty", async () => {
    fakeScope.scopesGone = async () => true;
    const ids = await restartWithCheckout((r) => r);
    await vi.waitFor(() => expect(lib.getRun(ids.run)?.acceptance?.state).toBe("passed"), { timeout: 20_000, interval: 20 });
    await vi.waitFor(() => expect(lib.runChainOpen(ids.run)).toBe(false), { timeout: 20_000, interval: 20 });
    expect(fs.existsSync(ids.checkout)).toBe(false);
    expect(lib.getRun(ids.checker)?.progress).not.toContain(KEPT_LINE);
  });

  it("keeps the throwaway folder of a checker settled lost to the restart while systemd cannot confirm nothing of it is left", async () => {
    const asked: string[] = [];
    fakeScope.scopesGone = async (runId) => { asked.push(runId); return null; };
    // The checker was still running when the server went.
    const ids = await restartWithCheckout((r, own) => (r.id === own.checker ? { ...r, status: "running", completedAt: null, pgid: null, unit: null } : r));
    await vi.waitFor(() => expect(lib.getRun(ids.run)?.acceptance?.state).toBe("unchecked"), { timeout: 20_000, interval: 20 });
    await vi.waitFor(() => expect(lib.runChainOpen(ids.run)).toBe(false), { timeout: 20_000, interval: 20 });
    expect(asked).toContain(ids.checker);
    expect(fs.existsSync(path.join(ids.checkout, "left.txt"))).toBe(true);
    expect(lib.getRun(ids.checker)?.progress).toContain(KEPT_LINE);
  });

  /**
   * A run whose checker answered, taken back to the moment its settle wrote a
   * FAILED verdict (c2) on it and went to ask for the round decision: the run
   * `completed`, its checks `failed` after its ending, nothing decided yet —
   * further edited by `edit`; then the boot sweep. The fix-round cap is `cap`.
   */
  async function restartAtFailedVerdict(cap: number, edit: (r: Record<string, unknown>) => Record<string, unknown> = (r) => r): Promise<string> {
    writeConfig({ coding_agent_review_rounds: cap });
    checkerAnswers(1, { c1: "pass", c2: "pass" });
    checkerAnswers(2, { c1: "pass", c2: "pass" });
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner", acceptance: GIVEN });
    await settledForGood(started.id);
    await restartWith((runs) => runs.map((r) => {
      if (r.id !== started.id) return r;
      const a = r.acceptance as { results: { id: string; result: string; evidence: string }[] };
      const at = (r.completedAt as number) + 1_000;
      return edit({
        ...r,
        acceptance: { ...a, state: "failed", checkedAt: at, results: a.results.map((x) => (x.id === "c2" ? { ...x, result: "fail", evidence: "c2: expected 200, got 404" } : x)) },
        progress: [...(r.progress as string[]), "Acceptance checks failed: 1 of 2"],
        progressAt: [...(r.progressAt as number[]), at],
      });
    }));
    return started.id;
  }

  it("applies the round decision a restart cut off: the fix round, counted once, and the checker looks again", async () => {
    const id = await restartAtFailedVerdict(2);
    // Held while it is decided: not history.
    lib.clearFinishedRuns();
    expect(lib.getRun(id)).not.toBeNull();
    await vi.waitFor(() => expect(lib.getRun(id)?.acceptance?.state).toBe("passed"), { timeout: 30_000, interval: 20 });
    const run = await settledForGood(id);
    expect(run.status).toBe("completed");
    expect(builderTurns()).toHaveLength(2);
    expect(builderTurns()[1].stdin).toContain("(fix round 1 of 2)");
    expect(checkerTurns()).toHaveLength(2);
    expect(run.fixRounds).toMatchObject({ used: 1, max: 2, bySource: { checker: 1 }, stop: null });
    expect(run.acceptance).toMatchObject({ state: "passed", fixRounds: 1 });
    expect(run.progress.filter((p) => /^Fix round \d+ of 2 \(checker\)$/.test(p))).toEqual(["Fix round 1 of 2 (checker)"]);
  });

  it("hands the run's given files to the checker that looks again after the restart (TASK-4087)", async () => {
    const id = await restartAtFailedVerdict(2, (r) => {
      const dir = path.join(root, "data", "coding-agent-inputs", r.id as string);
      fs.writeFileSync(path.join(dir, "BRIEF.md"), "the whole brief");
      return { ...r, inputs: { ...(r.inputs as object), files: [{ name: "BRIEF.md", bytes: 15 }] } };
    });
    await vi.waitFor(() => expect(lib.getRun(id)?.acceptance?.state).toBe("passed"), { timeout: 30_000, interval: 20 });
    const run = await settledForGood(id);
    expect(lib.getRun(run.acceptance!.checkerRunId!)?.inputs?.files).toEqual([{ name: "BRIEF.md", bytes: 15 }]);
    expect(checkerTurns()[1].stdin).toContain("The run was given these files: BRIEF.md.");
  });

  it("never counts a round twice: one the cap counted before the restart is the round handed back", async () => {
    const id = await restartAtFailedVerdict(2, (r) => ({
      ...r,
      fixRounds: { used: 1, max: 2, bySource: { checker: 1 }, stop: null },
      progress: [...(r.progress as string[]), "Fix round 1 of 2 (checker)"],
      progressAt: [...(r.progressAt as number[]), (r.completedAt as number) + 1_001],
    }));
    await vi.waitFor(() => expect(lib.getRun(id)?.acceptance?.state).toBe("passed"), { timeout: 30_000, interval: 20 });
    const run = await settledForGood(id);
    expect(builderTurns()).toHaveLength(2);
    expect(builderTurns()[1].stdin).toContain("(fix round 1 of 2)");
    expect(run.fixRounds).toMatchObject({ used: 1, max: 2, bySource: { checker: 1 }, stop: null });
    expect(run.progress.filter((p) => /^Fix round \d+ of 2 \(checker\)$/.test(p))).toEqual(["Fix round 1 of 2 (checker)"]);
  });

  it("ends the run gave_up when the shared cap is spent: nothing handed back", async () => {
    const id = await restartAtFailedVerdict(1, (r) => ({ ...r, fixRounds: { used: 1, max: 1, bySource: { finish_step: 1 }, stop: null } }));
    await vi.waitFor(() => expect(lib.getRun(id)?.status).toBe("gave_up"), { timeout: 30_000, interval: 20 });
    const run = await settledForGood(id);
    expect(builderTurns()).toHaveLength(1);
    expect(checkerTurns()).toHaveLength(1);
    expect(run.resumable).toBe(true);
    expect(run.fixRounds).toMatchObject({ used: 1, max: 1, bySource: { finish_step: 1 }, stop: { source: "checker", rounds: 1, max: 1 } });
    expect(run.acceptance).toMatchObject({ state: "failed", fixRounds: 0 });
    expect(run.error).toContain("c2 (GET /health answers 200)");
  });

  it("leaves alone a failed verdict older than the run's ending: that decision was made", async () => {
    // An owner's Resume of a run that gave up on its checks, which then completed with nothing checking it again.
    const id = await restartAtFailedVerdict(2, (r) => ({ ...r, acceptance: { ...(r.acceptance as object), checkedAt: (r.completedAt as number) - 1_000 } }));
    expect(lib.getRun(id)).toMatchObject({ status: "completed", acceptance: { state: "failed" } });
    // Nothing holds it: it is history, and the Clear takes it.
    lib.clearFinishedRuns();
    expect(lib.getRun(id)).toBeNull();
    expect(builderTurns()).toHaveLength(1);
  });

  it("closes the chain of a run whose checker was never made: not checked, and the run's chain goes on", async () => {
    checkerAnswers(1, { c1: "pass", c2: "pass" });
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner", acceptance: GIVEN });
    await settledForGood(started.id);
    // The restart came between "checking" on the record and the checker's own record.
    await restartWith((runs) => runs
      .filter((r) => r.acceptanceOf !== started.id)
      .map((r) => (r.id === started.id ? { ...r, acceptance: { ...(r.acceptance as object), state: "checking", results: [], checkedAt: null, checkerRunId: null } } : r)));
    await vi.waitFor(() => expect(lib.getRun(started.id)?.acceptance).toMatchObject({ state: "unchecked", note: "the box restarted before its checker started" }), { timeout: 20_000, interval: 20 });
    await vi.waitFor(() => expect(lib.runChainOpen(started.id)).toBe(false), { timeout: 20_000, interval: 20 });
  });
  /**
   * A run asked for its list at its settle (TASK-3514), its pull request still
   * to be opened, taken back to the moment the server went during that draft
   * round: `turn` "pending" — asked, its resume not started yet; "running" —
   * the builder's draft turn under way. The draft turn's process is gone with
   * the server, and its stream says only what `replay` adds to it (with its
   * list in the evidence folder when it adds anything). Then the
   * boot sweep and the pull-request watches, as the boot hook runs them.
   */
  const WORK = "Built a.js, b.js and c.js; open index.html to see them.";
  async function restartMidDraft(turn: "pending" | "running", replay: unknown[] = []): Promise<string> {
    initGitRepo(projectDir);
    writeConfig({ coding_agent_auto_pr: true });
    newestCommitSince.mockResolvedValue("abc1234");
    openPullRequest.mockResolvedValue({ ok: true, number: 7, url: "https://github.com/o/r/pull/7" });
    builderDoes(1, "printf 'x\\n' > a.js; printf 'x\\n' > b.js; printf 'x\\n' > c.js\ngit add a.js b.js c.js && git -c user.email=t@example.com -c user.name=T commit -qm work\n");
    fs.writeFileSync(path.join(base, "builder-1.jsonl"), stream([init("sess-builder"), result(WORK)]));
    builderDrafts(2, { checks: DRAFT });
    checkerAnswers(1, { c1: "pass", c2: "pass", c3: "pass" });
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner" });
    await settledForGood(started.id);
    const { artifactsDir } = await import("@/lib/coding-agent-artifacts");
    // The list the draft turn wrote before the server went: only when its stream closed.
    fs.rmSync(path.join(artifactsDir(started.id), "acceptance.json"), { force: true });
    if (replay.length > 0) fs.writeFileSync(path.join(artifactsDir(started.id), "acceptance.json"), JSON.stringify({ checks: DRAFT }));
    const streamFile = path.join(root, "data", "coding-agent-streams", `${started.id}.jsonl`);
    const offset = fs.existsSync(streamFile) ? fs.statSync(streamFile).size : 0;
    if (replay.length > 0) fs.appendFileSync(streamFile, stream(replay));
    openPullRequest.mockClear();
    announceCodingAgent.mockClear();
    await restartWith((runs) => runs
      .filter((r) => r.acceptanceOf !== started.id)
      .map((r) => (r.id !== started.id ? r : {
        ...r,
        ...(turn === "running" ? { status: "running", completedAt: null, exitCode: null, pgid: null, unit: null, streamOffset: offset } : {}),
        summary: WORK,
        review: null,
        // Its copy went with the first life's ending: it works in the project itself here.
        directory: projectDir,
        worktree: null,
        pr: { ...(r.pr as object), phase: "opening", number: null, url: null, detail: null, endedAt: null },
        acceptance: { ...(r.acceptance as object), given: false, checks: [], state: "drafting", results: [], outside: [], rounds: 0, drafts: 1, checkerRunId: null, checkedAt: null, note: null, chain: { runId: started.id, review: "skipped" }, checkout: null, draftTurn: turn },
      })));
    lib.resumePullRequestWatches();
    return started.id;
  }

  it("carries on a draft round's ask a restart cut off before its resume started: not checked, its pull request opened, its ONE notice (CodeRabbit 6423100947)", async () => {
    const id = await restartMidDraft("pending");
    const run = await settledForGood(id);

    expect(run.status).toBe("completed");
    expect(run.acceptance).toMatchObject({ state: "unchecked", note: "the box restarted before it was asked for its acceptance checks" });
    expect(openPullRequest).toHaveBeenCalledTimes(1);
    expect(run.pr).toMatchObject({ number: 7 });
    expect(noticesOf(id)).toHaveLength(1);
    expect(noticesOf(id)[0]).toMatchObject({ status: "completed" });
  });

  it("keeps a run whose draft round a restart cut off mid-turn, with no closing result, completed: not checked, its pull request opened, its ONE notice (CodeRabbit 6423100947)", async () => {
    const id = await restartMidDraft("running");
    const run = await settledForGood(id);

    expect(run.status).toBe("completed");
    expect(run.error).toBeNull();
    expect(run.summary).toBe(WORK);
    expect(run.acceptance).toMatchObject({ state: "unchecked" });
    expect(run.acceptance?.note).toMatch(/^it could not be asked for its acceptance checks: /);
    expect(openPullRequest).toHaveBeenCalledTimes(1);
    expect(run.pr).toMatchObject({ number: 7 });
    expect(noticesOf(id)).toHaveLength(1);
    expect(noticesOf(id)[0]).toMatchObject({ status: "completed" });
  });

  it("settles a draft round a restart cut off mid-turn, whose closing result is in its stream, as the draft round: the work's summary, its list checked, its pull request opened (CodeRabbit 6423100947)", async () => {
    checkerAnswers(2, { c1: "pass", c2: "pass", c3: "pass" });
    const id = await restartMidDraft("running", [
      init("sess-builder"),
      { type: "assistant", message: { content: [{ type: "text", text: "Writing the list." }] } },
      result("Wrote the acceptance checks."),
    ]);
    const run = await settledForGood(id);

    expect(run.status).toBe("completed");
    expect(run.summary).toBe(WORK);
    expect(run.acceptance).toMatchObject({ state: "passed", drafts: 1, rounds: 1 });
    expect(openPullRequest).toHaveBeenCalledTimes(1);
    expect(run.pr).toMatchObject({ number: 7 });
    expect(noticesOf(id)).toHaveLength(1);
    expect(noticesOf(id)[0]).toMatchObject({ status: "completed" });
  });

});

describe("waitForRunHome", () => {
  it("joins the checker's own settle when the verdict is already in: the pull request step is over when it returns", async () => {
    initGitRepo(projectDir);
    writeConfig({ coding_agent_auto_pr: true });
    newestCommitSince.mockResolvedValue("abc1234");
    // The pull request step held open on a deferred promise until the test lets it go.
    let entered = false;
    let release: () => void = () => {};
    const held = new Promise<void>((r) => { release = r; });
    openPullRequest.mockImplementation(async () => {
      entered = true;
      await held;
      return { ok: true, number: 7, url: "https://github.com/o/r/pull/7" };
    });
    checkerAnswers(1, { c1: "pass", c2: "pass" });
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner", acceptance: GIVEN });
    // The verdict is on the record; the checker's settle is inside the pull request step.
    await vi.waitFor(() => expect(entered).toBe(true), { timeout: 30_000, interval: 10 });
    expect(lib.getRun(started.id)?.acceptance?.state).toBe("passed");
    let returned = false;
    const waiting = lib.waitForRunHome(started.id, 30_000).then((home) => { returned = true; return home; });
    await new Promise((r) => setTimeout(r, 200));
    expect(returned).toBe(false);
    release();
    const home = await waiting;
    expect(home?.pr).toMatchObject({ number: 7 });
    expect(openPullRequest).toHaveBeenCalledTimes(1);
    await settledForGood(started.id);
  });

  it("follows the chain through the checker, which carries it on in its own settle", async () => {
    checkerAnswers(1, { c1: "pass", c2: "pass" });
    const started = await lib.startRun({ task: "build", projectId: "site", source: "owner", acceptance: GIVEN });
    await lib.waitForRun(started.id, 20_000);
    const home = await lib.waitForRunHome(started.id, 30_000);
    expect(home?.id).toBe(started.id);
    expect(home?.acceptance?.state).toBe("passed");
    await settledForGood(started.id);
  });
});

describe("the checker's session, as both runners are handed it", () => {
  const run = { id: "run-aaaaaaaa", directory: "/p" };
  const flagValue = (args: string[], name: string) => args[args.indexOf(name) + 1];

  it("holds no editing tool on Claude Code, refused everywhere, its helpers included", () => {
    const writer = lib.buildRunArgs({ run });
    const checker = lib.buildRunArgs({ run, noEdits: true });
    expect(flagValue(writer, "--tools").split(",")).toEqual(expect.arrayContaining(["Edit", "Write", "NotebookEdit"]));
    expect(flagValue(checker, "--tools").split(",").filter((t) => lib.EDIT_TOOLS.includes(t))).toEqual([]);
    expect(flagValue(checker, "--tools").split(",")).toEqual(expect.arrayContaining(["Read", "Bash"]));
    expect(checker.slice(checker.indexOf("--disallowedTools"))).toEqual(expect.arrayContaining(["Edit", "Write", "NotebookEdit"]));
    expect(writer.slice(writer.indexOf("--disallowedTools"))).not.toContain("Edit");
  });

  it("runs Codex in its read-only sandbox in the run's own folder, and with a shell in a throwaway checkout", () => {
    const inPlace = lib.buildCodexRunArgs({ run, noEdits: true, model: "gpt-5.6-luna" }).join("\n");
    const inCheckout = lib.buildCodexRunArgs({ run: { ...run, directory: "/p/.clawbox/worktrees/check-run-aaaaaaaa-1" }, noEdits: true, model: "gpt-5.6-luna" }).join("\n");
    const writer = lib.buildCodexRunArgs({ run, model: "gpt-5.6-luna" }).join("\n");
    expect(inPlace).toContain('sandbox_mode="read-only"');
    expect(inCheckout).toContain('sandbox_mode="danger-full-access"');
    expect(writer).toContain('sandbox_mode="danger-full-access"');
  });

  it("leaves a run's argv byte for byte as it was when it carries no acceptance brief", () => {
    const before = lib.buildRunArgs({ run, maxTurns: 10 });
    expect(lib.buildRunArgs({ run, maxTurns: 10, acceptance: null })).toEqual(before);
    const withBrief = lib.buildRunArgs({ run, maxTurns: 10, acceptance: "Acceptance checks: be done." });
    expect(flagValue(withBrief, "--append-system-prompt")).toBe(`${flagValue(before, "--append-system-prompt")} Acceptance checks: be done.`);
  });
});

describe("the builder's brief", () => {
  it("tells a run held to checks, with pull requests on, not to open one itself: the device opens it once the checks pass", () => {
    const run = { id: "run-aaaaaaaa", directory: "/home/clawbox/Projects/site" };
    const promptOf = (acceptance: string | null) => {
      const args = lib.buildRunArgs({ effort: lib.DEFAULT_EFFORT, provider: "clawbox-ai", run, reviewedSeparately: false, draftPullRequests: true, acceptance });
      return args[args.indexOf("--append-system-prompt") + 1];
    };
    const held = promptOf("Acceptance checks: this run is done when these checks hold.");
    expect(held).toContain(lib.PR_AFTER_CHECKS_BRIEF);
    expect(held).not.toContain("gh pr create --draft");
    // A run with no list keeps the draft instruction, as before.
    const plain = promptOf(null);
    expect(plain).toContain(lib.PR_DRAFT_BRIEF);
    expect(plain).not.toContain(lib.PR_AFTER_CHECKS_BRIEF);
  });


  it("keeps an ordinary writing run's system prompt inside the token diet's budget with the feature on", async () => {
    // The budget coding-agent-token-diet.test.ts holds an ordinary run to.
    const { acceptanceBrief } = await import("@/lib/coding-acceptance");
    const run = { id: "run-aaaaaaaa", directory: "/home/clawbox/Projects/site" };
    const args = lib.buildRunArgs({
      effort: lib.DEFAULT_EFFORT,
      provider: "clawbox-ai",
      run,
      cpuBudget: 2,
      lessonChannel: true,
      reviewedSeparately: false,
      acceptance: acceptanceBrief({ checks: [], minFiles: 3 }),
    });
    const prompt = args[args.indexOf("--append-system-prompt") + 1];
    expect(prompt).toContain("Acceptance checks: when you finish, if this run changed at least 3 files");
    expect(prompt.length).toBeLessThanOrEqual(10_000);
  });
});
