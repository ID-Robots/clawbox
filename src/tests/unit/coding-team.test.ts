/**
 * The team orchestrator (src/lib/coding-team.ts) against a mocked runner:
 * planner first (read-only, its brief attached), the plan posted as the
 * planner, one worker per task in dependency order and one at a time, each
 * worker's outcome relayed on the bus in ITS name, the reviewer's rule, the
 * guardrail alerts, the stop, and a team the web server restarted under.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { DEFAULT_ANTHROPIC_MODEL } from "@/lib/coding-provider";

// The paused-worker case waits out the orchestrator's real held-run poll
// (HELD_POLL_MS), which is seconds rather than milliseconds; vitest's 5 s
// default leaves nothing for a loaded runner. See
// src/tests/unit/test-timeout-hygiene.test.ts.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

let root: string;
/**
 * A project folder that exists (under `root`), for the cases whose files are
 * looked at: a plan run as a single run has each task's named files checked.
 * Every other case keeps the fixture path, which nothing reads from disk.
 */
let site: string;
vi.mock("@/lib/config-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/config-store")>();
  return { ...actual, get DATA_DIR() { return path.join(root, "data"); } };
});

const runner = vi.hoisted(() => ({
  startRun: vi.fn(),
  waitForRun: vi.fn(),
  getRun: vi.fn(),
  stopRun: vi.fn(),
  resolveWorkingDirectory: vi.fn(),
  isCodingAgentEnabled: vi.fn(),
  getTeamDynamic: vi.fn(),
  getFixRoundsFor: vi.fn(),
  teamSpawnSlot: vi.fn(),
  suiteSandbox: vi.fn(),
  teamRoleModelMap: vi.fn(),
  getMaxParallelRuns: vi.fn(),
  getTeamsAtOnce: vi.fn(),
  getTeamsPerProject: vi.fn(),
  getDefaultDirectory: vi.fn(),
  getRolePlacement: vi.fn(),
  getMachinesEnabled: vi.fn(),
  liveRunMachineIds: vi.fn(),
  remoteCapableRole: vi.fn(),
  getAcceptanceChecks: vi.fn(),
  getAcceptanceMinFiles: vi.fn(),
  waitForRunHome: vi.fn(),
  // A run's settle chain past its verdict (its pull request, the merge home): over, unless a case says not.
  runChainOpen: vi.fn(() => false),
  // What the worker was handed is on the runner's own record (coding-agent-acceptance.test.ts): as it was, unless a case says not.
  givenSince: vi.fn(),
}));
/** How many runs a team may have going at once: the box's own number unless a case says otherwise (read on every use, reset before each case). */
const teamSlots = vi.hoisted(() => ({ value: null as number | null }));
vi.mock("@/lib/coding-agent", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/coding-agent")>();
  return { ...actual, ...runner, get MAX_TEAM_WORKERS() { return teamSlots.value ?? actual.MAX_TEAM_WORKERS; } };
});
// The owner's coding machines (TASK-3655): none, unless a case adds one.
const machineStore = vi.hoisted(() => ({
  machineViews: vi.fn(),
  listMachines: vi.fn(),
  isMachineFree: vi.fn(),
}));
vi.mock("@/lib/coding-machines", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/coding-machines")>()), ...machineStore }));
// A run placed on a machine has its checkout sent there and closed after it
// (coding-machines-remote.ts): both answer at once here, nothing coming back —
// coding-team-remote.test.ts has what they do.
const remoteBoundary = vi.hoisted(() => ({
  sendCheckout: vi.fn(async () => ({ ok: true as const, name: "team-x-t1-1" })),
  closeCheckout: vi.fn(async () => ({ reached: true, commits: 0, detail: null })),
}));
vi.mock("@/lib/coding-machines-remote", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/coding-machines-remote")>()), ...remoteBoundary }));
// The owner's multi-folder projects: none, unless a case names one.
const multiFolders = vi.hoisted(() => ({ list: {} as Record<string, Array<{ folder: string; base?: string }>>, onRead: null as (() => void) | null }));
vi.mock("@/lib/project-folders", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/project-folders")>();
  return { ...actual, listProjectFolders: vi.fn(async () => { multiFolders.onRead?.(); return { ...multiFolders.list }; }) };
});
// A roomy box: the spawn slot reads it once a worker is starting, and the
// host's own meminfo is neither the fixture nor the same on every runner.
vi.mock("@/lib/mem-available", () => ({ memAvailableMb: vi.fn(async () => 8000) }));
// Plugged in, unless a case unplugs it: the host's own charger is neither the
// fixture nor the same on every runner (a laptop on battery would serialise
// every team in this file).
const power = vi.hoisted(() => ({ onBattery: false }));
vi.mock("@/lib/coding-run-cpu", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/coding-run-cpu")>();
  return { ...actual, onBatteryPower: vi.fn(async () => power.onBattery) };
});
// The git plumbing, faked: a branch is "made", a worktree "added", a merge
// "done" — scripted per call so a conflict can be staged.
const plumbing = vi.hoisted(() => ({
  ensureTeamBranch: vi.fn(),
  addWorkerWorktree: vi.fn(),
  mergeWorkerBranch: vi.fn(),
  removeWorktree: vi.fn(),
  changedFiles: vi.fn(),
  harvestWorktree: vi.fn(),
  committableFiles: vi.fn(),
  adoptOwnBranchWork: vi.fn(),
}));
// The real adoptOwnBranchWork, for every case that stages no answer of its own.
const realAdopt = vi.hoisted(() => ({ fn: null as null | ((worktreePath: string, branch: string) => Promise<{ ok: true; from: string | null } | { ok: false; detail: string }>) }));
vi.mock("@/lib/coding-team-worktree", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/coding-team-worktree")>();
  realAdopt.fn = actual.adoptOwnBranchWork;
  return { ...actual, ...plumbing };
});
// The path heal before a merge is git too (coding-worktree-heal.ts): faked
// like the rest of the plumbing — a real `git` spawned for a worktree that is
// not on disk answers after a process's worth of time, and the order two
// workers settle in must not hang on that.
const heal = vi.hoisted(() => ({ healWorktreePaths: vi.fn(async (): Promise<{ ok: true; files: string[]; commit: string | null }> => ({ ok: true, files: [], commit: null })) }));
vi.mock("@/lib/coding-worktree-heal", () => heal);
// GitHub, faked where the orchestrator reaches it: a team whose goal asks for
// a pull request opens, reads, pushes and merges through these. A team whose
// goal asks for none never calls them.
const github = vi.hoisted(() => ({
  openPullRequest: vi.fn(),
  readPullRequest: vi.fn(),
  mergePullRequest: vi.fn(),
  markPullRequestReady: vi.fn(),
  pushBranch: vi.fn(),
  readReviewSnapshot: vi.fn(),
  readFailedCheckLogs: vi.fn(),
}));
vi.mock("@/lib/coding-pr", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/coding-pr")>();
  return { ...actual, openPullRequest: github.openPullRequest, readPullRequest: github.readPullRequest, mergePullRequest: github.mergePullRequest, markPullRequestReady: github.markPullRequestReady };
});
// The notices, mocked: ONE team notice per settle is what is under test, not
// the owner-notice ring or Telegram (coding-agent-notify.test.ts has those).
const notify = vi.hoisted(() => ({
  announceCodingAgent: vi.fn(async () => undefined),
  announceCodingTeam: vi.fn<(board: import("@/lib/coding-team-board").TeamBoard) => Promise<undefined>>(async () => undefined),
  announceAnthropicLimit: vi.fn(async () => undefined),
  askAssistantInMainChat: vi.fn(async (_notice: { message: string; display: string }, _key: string) => true),
}));
vi.mock("@/lib/coding-agent-notify", () => notify);
// The edition and the gateway link the settle's chat line goes over: an
// OpenClaw box unless a case says Hermes, and a gateway that takes the line.
const harness = vi.hoisted(() => ({ getActiveHarness: vi.fn(async () => "openclaw" as const) }));
vi.mock("@/lib/harness", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/harness")>()), ...harness }));
// `gatewayWsSessionCall` is the delegating chat's progress card (TASK-3662): no card unless a case gives one.
const gateway = vi.hoisted(() => ({
  gatewayWsChatSendMain: vi.fn(async () => ({ sessionKey: "main" })),
  gatewayWsSessionCall: vi.fn(async (_method: string, _sessionKey: string | null, _params: Record<string, unknown>): Promise<Record<string, unknown>> => ({ card: null })),
}));
vi.mock("@/lib/openclaw-gateway-ws", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/openclaw-gateway-ws")>()), ...gateway }));
vi.mock("@/lib/coding-review", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/coding-review")>();
  return { ...actual, pushBranch: github.pushBranch, readReviewSnapshot: github.readReviewSnapshot, readFailedCheckLogs: github.readFailedCheckLogs };
});

type Team = typeof import("@/lib/coding-team");
let team: Team;

type RoleModelMap = import("@/lib/coding-agent").TeamRoleModelMap;
type TokenBreakdown = import("@/lib/coding-agent").TokenBreakdown;
/**
 * What each role starts on, as `teamRoleModelMap` answers: every role on
 * ClawBox AI and ready — the box every case here ran on before there were
 * role models — unless a case says otherwise.
 */
function roleMap(over: { [R in keyof RoleModelMap]?: Partial<RoleModelMap[R]> } = {}): RoleModelMap {
  const base = { provider: "clawbox-ai" as const, model: null, effort: "high" as const, auto: true, ready: true, problems: [], relativeCost: null };
  const flash = { model: "deepseek-v4-flash", relativeCost: 1 };
  return {
    planner: { ...base, ...flash, ...over.planner },
    worker: { ...base, ...over.worker },
    reviewer: { ...base, ...flash, ...over.reviewer },
  };
}

/** The runs the fake runner "spawns", settled by the test. */
let runs: Map<string, Record<string, unknown>>;
let starts: Array<Record<string, unknown>>;
let seq: number;
/** Worker/planner runs take the scripted `outcomes` in order; reviewer runs take `reviews`, accepting by default. */
let workerSeq: number;
let reviews: Array<{ summary?: string; status?: string; error?: string; outputUnread?: boolean; tokensUsed?: number; tokenBreakdown?: TokenBreakdown }>;
/** Lead runs take these in order; a lead with nothing scripted answers `{}` (the plan stands). */
let leadAnswers: Array<{ summary?: string; status?: string; error?: string; tokensUsed?: number }>;
let merges: Array<{ ok: boolean; conflict?: boolean }>;
let waitsBeforeSettle: number;
/** How many of the team's worker runs were still going when each run started — the parallelism, observed. */
let liveWorkersAtStart: Record<string, number>;

function fakeRun(input: Record<string, unknown>): Record<string, unknown> {
  seq += 1;
  const id = `run-${String(seq).padStart(8, "0")}`;
  const team = (input.team ?? null) as { role?: string } | null;
  const reviewer = team?.role === "reviewer";
  const lead = team?.role === "lead";
  liveWorkersAtStart[id] = [...runs.values()].filter((r) => r.status === "running" && (r.team as { role?: string } | null)?.role === "worker").length;
  const run = {
    id, task: input.task, directory: String(input.directory ?? "/home/clawbox/Projects/site"), projectId: null, source: input.source,
    status: "running", startedAt: Date.now(), completedAt: null, summary: null, error: null,
    filesTouched: [] as string[], permissionDenials: 0, deniedActions: [] as string[],
    team: input.team ?? null, readOnly: input.readOnly === true, extraBrief: input.extraBrief ?? null,
    outcomeAt: reviewer ? -1 : lead ? -2 : workerSeq++, waits: 0,
  };
  runs.set(id, run);
  starts.push(input);
  return run;
}

/**
 * How each run ends, keyed by the order it was started. `resumesAs` scripts
 * the owner coming back to a PAUSED run: the next look at it settles it that
 * way. Deliberately not called `then` — an object with a `then` field is a
 * thenable, and the fake runner returns these records from an async function.
 */
let outcomes: Array<Partial<{ acceptance: unknown; status: string; summary: string; resultText: string; error: string; filesTouched: string[]; permissionDenials: number; deniedActions: string[]; denials: Array<{ text: string; rule: string | null; refusal: null; worktreePath?: string; fullText?: string }>; worktreeHints: number; readOnlyRefusals: number; commitError: string | null; outputUnread: boolean; tokensUsed: number; tokenBreakdown: TokenBreakdown; model: string; modelsUsed: string[]; resumesAs: Record<string, unknown>; writes: Record<string, string>; worktree: Record<string, unknown> }>>;

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "coding-team-"));
  site = path.join(root, "Projects", "site");
  fs.mkdirSync(site, { recursive: true });
  runs = new Map();
  starts = [];
  seq = 0;
  workerSeq = 0;
  outcomes = [];
  reviews = [];
  leadAnswers = [];
  merges = [];
  waitsBeforeSettle = 1;
  liveWorkersAtStart = {};
  teamSlots.value = null;
  power.onBattery = false;
  vi.resetModules();
  vi.clearAllMocks();
  plumbing.ensureTeamBranch.mockImplementation(async (_dir: string, teamId: string) => ({ ok: true, branch: `clawbox/${teamId}`, base: "master" }));
  plumbing.addWorkerWorktree.mockImplementation(async (dir: string, teamId: string, taskId: string, attempt: number) => ({ ok: true, path: `${dir}/.clawbox/worktrees/${taskId}-${attempt}`, branch: `clawbox/${teamId}-${taskId}-${attempt}` }));
  plumbing.mergeWorkerBranch.mockImplementation(async () => {
    const next = merges.shift();
    if (!next || next.ok) return { ok: true, merged: true };
    return { ok: false, conflict: next.conflict === true, detail: next.conflict ? "CONFLICT (content): Merge conflict in index.html" : "Merging failed." };
  });
  plumbing.removeWorktree.mockResolvedValue(undefined);
  heal.healWorktreePaths.mockImplementation(async () => ({ ok: true, files: [], commit: null }));
  // The normal path: the runner committed the worker's work on its branch. A
  // case that stages an empty branch says so.
  plumbing.changedFiles.mockImplementation(async (_dir: string, branch: string) => committedOn(branch));
  plumbing.harvestWorktree.mockResolvedValue({ ok: true, files: [] });
  // The real one unless a case stages its answer: it spawns git, and the
  // order side-by-side runs settle in leans on that.
  plumbing.adoptOwnBranchWork.mockImplementation((wt: string, branch: string) => realAdopt.fn!(wt, branch));
  // Every file a worker says it wrote is still there and not ignored.
  plumbing.committableFiles.mockImplementation(async (_wt: string, files: string[]) => files);
  runner.isCodingAgentEnabled.mockResolvedValue(true);
  // The lead's switch: OFF, as on every box that never touched it.
  runner.getTeamDynamic.mockResolvedValue(false);
  // The acceptance switch (TASK-3451): OFF unless a case turns it on, so every
  // other case here is today's team flow — the switch's own cases prove that
  // off is byte for byte. The owner's size as on a box that never set it.
  runner.getAcceptanceChecks.mockResolvedValue(false);
  runner.getAcceptanceMinFiles.mockResolvedValue(3);
  // The fix-round cap as on every box that never touched it (TASK-3448).
  runner.getFixRoundsFor.mockResolvedValue(2);
  runner.resolveWorkingDirectory.mockResolvedValue({ directory: "/home/clawbox/Projects/site", projectId: null });
  // Every role ready on the box's own provider: the host's readiness probe is not the fixture.
  runner.teamRoleModelMap.mockImplementation(async () => roleMap());
  // The owner's limit on runs at once: roomy, so a team's own shape is what bounds it, unless a case says otherwise.
  runner.getMaxParallelRuns.mockResolvedValue(16);
  // The owner's team settings as on every box that never touched them: one team at a time, one per project.
  runner.getTeamsAtOnce.mockResolvedValue(1);
  runner.getTeamsPerProject.mockResolvedValue("single");
  // Every run on the box, as on every box with no machine (TASK-3655).
  runner.getRolePlacement.mockResolvedValue({ worker: "local", reviewer: "local" });
  runner.getMachinesEnabled.mockResolvedValue(true);
  runner.liveRunMachineIds.mockReturnValue(new Set());
  runner.remoteCapableRole.mockResolvedValue(true);
  machineStore.machineViews.mockResolvedValue([]);
  machineStore.listMachines.mockResolvedValue([]);
  machineStore.isMachineFree.mockReturnValue(true);
  // The project's own suite runs through `env` instead of `setpriv`, which a
  // test runner cannot use; only a case with a suite on disk ever asks.
  runner.suiteSandbox.mockResolvedValue({ bin: "/usr/bin/env", args: ["PYTHONDONTWRITEBYTECODE=1"], env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: root } });
  runner.startRun.mockImplementation(async (input: Record<string, unknown>) => fakeRun(input));
  // A wait settles the run with the next scripted outcome.
  runner.waitForRun.mockImplementation(async (id: string) => {
    const run = runs.get(id);
    if (!run) return null;
    if (run.status === "running") {
      run.waits = Number(run.waits) + 1;
      if (Number(run.waits) < waitsBeforeSettle) return run;
      const at = Number(run.outcomeAt);
      const outcome = at === -1
        ? (reviews.shift() ?? { summary: JSON.stringify({ verdict: "accepted", notes: "" }) })
        : at === -2
          ? (leadAnswers.shift() ?? { summary: "{}" })
          : (outcomes[at] ?? { status: "completed", summary: "done" });
      Object.assign(run, { status: outcome.status ?? "completed", completedAt: Date.now() }, outcome);
      // What the run wrote, in its folder, as the settle finds it.
      for (const [file, content] of Object.entries((outcome as { writes?: Record<string, string> }).writes ?? {})) {
        const at = path.join(String(run.directory), file);
        fs.mkdirSync(path.dirname(at), { recursive: true });
        fs.writeFileSync(at, content);
      }
    } else if (run.status === "paused" && run.resumesAs) {
      // The owner came back. Only reached if the orchestrator LOOKED again —
      // a settle that took the pause as an outcome never would — so this is
      // what makes the paused case observable.
      const next = run.resumesAs as Record<string, unknown>;
      run.resumesAs = undefined;
      Object.assign(run, { status: "completed", completedAt: Date.now() }, next);
    }
    return run;
  });
  runner.getRun.mockImplementation((id: string) => runs.get(id) ?? null);
  runner.givenSince.mockImplementation(async (_id: string | null, now: { name: string }[]) => ({ files: now.map((f) => f.name), refused: [], since: [] }));
  // A single run's settle chain, over: the record as it settled (a case
  // whose run's checker carries the settle on says what it left).
  runner.waitForRunHome.mockImplementation(async (id: string) => runs.get(id) ?? null);
  runner.stopRun.mockImplementation((id: string) => {
    const run = runs.get(id);
    if (run) Object.assign(run, { status: "stopped", completedAt: Date.now() });
    return run;
  });
  // The real spawn slot, watched: what a lead asks it is under test below.
  const actualAgent = await vi.importActual<typeof import("@/lib/coding-agent")>("@/lib/coding-agent");
  runner.teamSpawnSlot.mockImplementation(actualAgent.teamSpawnSlot);
  runner.getDefaultDirectory.mockImplementation(actualAgent.getDefaultDirectory);
  multiFolders.list = {};
  multiFolders.onRead = null;
  team = await import("@/lib/coding-team");
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

/**
 * What the runner committed on a worker's branch (`clawbox/<team>-<task>-<attempt>`):
 * the files its run touched, or — a worker that reported none — the files its
 * task named.
 */
function committedOn(branch: string): string[] {
  const m = /^clawbox\/(team-[a-z0-9]{8})-(t\d+)-(\d+)$/.exec(branch);
  if (!m) return [];
  const [, teamId, taskId, attempt] = m;
  const run = [...runs.values()].find((r) => String(r.directory).endsWith(`/.clawbox/worktrees/${taskId}-${attempt}`));
  const touched = (run?.filesTouched as string[] | undefined) ?? [];
  if (touched.length) return touched;
  return team.getTeam(teamId)?.tasks.find((t) => t.task_id === taskId)?.files_hint ?? [];
}

/** The team's project is `site`, a folder on disk: what a single run's tasks name is looked for there. */
function inSite(): void {
  runner.resolveWorkingDirectory.mockResolvedValue({ directory: site, projectId: null });
}

const PLAN = JSON.stringify([
  { task_description: "Scaffold index.html", files_hint: ["index.html"] },
  { task_description: "Wire app.js", depends_on: ["t1"], files_hint: ["app.js"] },
]);

async function finished(id: string) {
  const live = team.getTeam(id);
  // The loop runs on its own; the board on disk settles when it is done.
  // Up to twenty seconds, ten milliseconds at a time: a loaded CI runner
  // must not turn a slow settle into a wrong verdict.
  for (let i = 0; i < 2000 && !["done", "failed", "stopped"].includes(team.getTeam(id)?.status ?? ""); i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  return team.getTeam(id) ?? live!;
}

const PARALLEL_PLAN = JSON.stringify([
  { task_description: "Scaffold index.html", files_hint: ["index.html"] },
  { task_description: "Write styles.css", files_hint: ["styles.css"] },
  { task_description: "Wire app.js", depends_on: ["t1", "t2"], files_hint: ["app.js"] },
]);

describe("a planner that wrote prose", () => {
  it("is asked once more for the JSON array, with its first answer quoted, and the team goes on from the second", async () => {
    outcomes = [
      { summary: "## Plan\n1. Scaffold index.html\n2. Wire app.js — no array here" },
      { summary: PLAN },
      { summary: "index done", filesTouched: ["index.html"] },
      { summary: "app done", filesTouched: ["app.js"] },
    ];
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    const planners = starts.filter((s) => (s.team as { role: string }).role === "planner");
    expect(planners).toHaveLength(2);
    // In the planner's own session, read-only as it was: the folder is read already.
    expect(planners[1]).toMatchObject({ readOnly: true, resumeRunId: "run-00000001" });
    expect(planners[1].directory).toBeUndefined();
    expect(String(planners[1].task)).toContain("was not a plan the team can read");
    expect(String(planners[1].task)).toContain("no array here");
    expect(String(planners[1].task)).toContain("ONLY the JSON plan");
    // On the record: one alert, two planner runs in the cast, the first still named.
    expect(done.alerts).toBe(1);
    expect(done.plannerRunId).toBe("run-00000001");
    expect(done.agents.planner).toBe(2);
    expect(done.log.filter((e) => e.type === "alert").map((e) => e.message)[0]).toMatch(/asking once more for the JSON plan \(attempt 2 of 3\)/);
  });

  it("asks in a fresh run when the planner's session cannot be continued, and says so on the log", async () => {
    const { CodingAgentError } = await import("@/lib/coding-agent");
    const start = runner.startRun.getMockImplementation()!;
    runner.startRun.mockImplementation(async (input: Record<string, unknown>) => {
      if (input.resumeRunId) throw new CodingAgentError("invalid", "That run never started a Claude Code session, so it cannot be resumed. Start a new run instead.");
      return start(input);
    });
    outcomes = [{ summary: "prose" }, { summary: PLAN }, { summary: "index done", filesTouched: ["index.html"] }, { summary: "app done", filesTouched: ["app.js"] }];
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    const planners = starts.filter((s) => (s.team as { role: string }).role === "planner");
    expect(planners).toHaveLength(2);
    expect(planners[1]).toMatchObject({ readOnly: true, directory: "/home/clawbox/Projects/site" });
    expect(planners[1].resumeRunId).toBeUndefined();
    expect(String(planners[1].task)).toContain("was not a plan the team can read");
    expect(done.log.filter((e) => e.type === "note").map((e) => e.message)).toEqual(expect.arrayContaining([expect.stringMatching(/^The planner's session \(run-00000001\) could not be continued \(That run never started a Claude Code session.*asking in a fresh run\.$/)]));
    expect(done.alerts).toBe(1);
  });

  it("asks a third time when the second answer is no plan either", async () => {
    // One correction was not enough on the box: a planner told to shorten a
    // 2835-character description answered 3013 the next time, and the team
    // died having posted no task at all.
    outcomes = [
      { summary: "prose" },
      { summary: "still prose" },
      { summary: PLAN },
      { summary: "index done", filesTouched: ["index.html"] },
      { summary: "app done", filesTouched: ["app.js"] },
    ];
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    expect(starts.filter((s) => (s.team as { role: string }).role === "planner")).toHaveLength(3);
    expect(done.agents.planner).toBe(3);
    expect(done.alerts).toBe(2);
    expect(done.plannerRunId).toBe("run-00000001");
    expect(done.log.filter((e) => e.type === "alert").map((e) => e.message)[1]).toMatch(/attempt 3 of 3/);
  });

  it("fails the team after the third answer is no plan either, saying why", async () => {
    outcomes = [{ summary: "prose" }, { summary: "still prose" }, { summary: "prose again" }];
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("failed");
    expect(done.error).toMatch(/no JSON array/);
    expect(starts).toHaveLength(3);
  });

  it("does not spend the remaining asks on a planner run that did not finish", async () => {
    // A crashed planner is not a wording problem; re-asking it is paid noise.
    outcomes = [{ summary: "prose" }, { status: "failed", error: "planner exploded" }];
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("failed");
    expect(done.error).toMatch(/did not finish its answer/);
    expect(starts).toHaveLength(2);
  });
});

/** `n` characters of whole sentences, the last one cut mid-word. */
function prose(n: number): string {
  let text = "";
  for (let i = 1; text.length < n; i++) text += `Step ${i}: wire part ${i} of app.js, then check that it renders. `;
  return `${text.slice(0, n - 1)}z`;
}

describe("a plan with text over its bound", () => {
  it("is cut, not refused: the team goes on from the first answer, with one note on the log and no alert", async () => {
    const { MAX_TASK_DESCRIPTION_CHARS } = await import("@/lib/coding-team-board");
    outcomes = [
      { summary: JSON.stringify({
        shape: { parallelism: 1, review: "final", rationale: `${"One page, then its script. ".repeat(8).slice(0, 204)}z` },
        tasks: [
          { task_description: "Scaffold index.html", files_hint: ["index.html"] },
          { task_description: prose(MAX_TASK_DESCRIPTION_CHARS + 313), depends_on: ["t1"], files_hint: ["app.js"] },
        ],
      }) },
      { summary: "index done", filesTouched: ["index.html"] },
      { summary: "app done", filesTouched: ["app.js"] },
    ];
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    expect(starts.filter((s) => (s.team as { role: string }).role === "planner")).toHaveLength(1);
    expect(done.alerts).toBe(0);
    expect(done.log.filter((e) => e.type === "alert")).toEqual([]);
    const cut = done.tasks[1].task_description;
    expect(cut.length).toBeLessThanOrEqual(MAX_TASK_DESCRIPTION_CHARS);
    expect(cut.endsWith("renders.")).toBe(true);
    expect(done.shape!.rationale.length).toBeLessThanOrEqual(200);
    const notes = done.log.filter((e) => e.type === "note");
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ actor: { kind: "system" }, message: `The shape's rationale was cut from 205 to ${done.shape!.rationale.length} characters. Task t2's description was cut from ${MAX_TASK_DESCRIPTION_CHARS + 313} to ${cut.length} characters.` });
  });

  it("from the lead is cut too: the task is added, with a note and no alert", async () => {
    const { MAX_TASK_DESCRIPTION_CHARS } = await import("@/lib/coding-team-board");
    runner.getTeamDynamic.mockResolvedValue(true);
    // t1 rejected twice: t2 can never start, and the lead is called with the board broken.
    outcomes = [
      { summary: PLAN },
      { summary: "index", filesTouched: ["index.html"] },
      { summary: "index again", filesTouched: ["index.html"] },
      { summary: "favicon", filesTouched: ["favicon.ico"] },
    ];
    reviews = Array.from({ length: 2 }, () => ({ summary: JSON.stringify({ verdict: "rejected", notes: "No <title>." }) }));
    leadAnswers = [{ summary: JSON.stringify({ add: [{ task_description: prose(MAX_TASK_DESCRIPTION_CHARS + 110), files_hint: ["favicon.ico"] }], note: "a favicon needs no title" }) }];
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.tasks[2]).toMatchObject({ task_id: "t3", origin: "lead", status: "complete" });
    const cut = done.tasks[2].task_description;
    expect(cut.length).toBeLessThanOrEqual(MAX_TASK_DESCRIPTION_CHARS);
    expect(done.alerts).toBe(0);
    expect(done.log.filter((e) => e.type === "note").map((e) => e.message)).toEqual([`Task t3's description was cut from ${MAX_TASK_DESCRIPTION_CHARS + 110} to ${cut.length} characters.`]);
  });
});

describe("a worker whose commit failed", () => {
  it("is rejected with the reason and offered once more, and its branch is never merged", async () => {
    outcomes = [
      { summary: PARALLEL_PLAN },
      // Started in this order: t1 and t2 side by side, t1 once more, then t3 (which waits for both).
      { summary: "index done", filesTouched: ["index.html"], commitError: "fatal: cannot change to '/x/worktrees/t1-1': No such file or directory" },
      { summary: "styles done", filesTouched: ["styles.css"] },
      { summary: "index done for real", filesTouched: ["index.html"] },
      { summary: "app wired", filesTouched: ["app.js"] },
    ];
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    const t1 = done.tasks.find((t) => t.task_id === "t1")!;
    expect(t1.attempts).toBe(2);
    expect(done.log.some((e) => e.type === "review" && /NOT COMMITTED: fatal: cannot change to/.test(e.message) && /could not be committed/.test(e.message))).toBe(true);
    expect(done.log.some((e) => e.type === "alert" && /Commit failed for t1/.test(e.message))).toBe(true);
    // The first attempt's branch was never merged; the second's was.
    const merges = plumbing.mergeWorkerBranch.mock.calls.map((c) => c[1]);
    expect(merges).not.toContain("clawbox/team-00000001-t1-1");
    expect(merges.filter((b) => /-t1-2$/.test(b))).toHaveLength(1);
  });
});

describe("a worker in the project itself whose commit failed", () => {
  it("is rejected with the reason too — no worktree, no merge, still not counted done", async () => {
    // No team branch: the code-project shape, workers one at a time in the folder.
    runner.resolveWorkingDirectory.mockResolvedValue({ directory: "/home/clawbox/clawbox/data/code-projects/site", projectId: "site" });
    outcomes = [
      { summary: PARALLEL_PLAN },
      { summary: "index done", filesTouched: ["index.html"], commitError: "fatal: index.lock exists" },
      { summary: "index done for real", filesTouched: ["index.html"] },
      { summary: "styles done", filesTouched: ["styles.css"] },
      { summary: "app wired", filesTouched: ["app.js"] },
    ];
    const board = await team.startTeam({ goal: "Build it", projectId: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    expect(done.tasks.find((t) => t.task_id === "t1")!.attempts).toBe(2);
    expect(done.log.some((e) => e.type === "review" && /NOT COMMITTED: fatal: index.lock exists/.test(e.message))).toBe(true);
    // The alert is what the card counts and what MAX_ALERTS adds up.
    expect(done.alerts).toBe(1);
    expect(done.log.some((e) => e.type === "alert" && /Commit failed for t1 \(run-\w+\): fatal: index.lock exists/.test(e.message))).toBe(true);
    expect(plumbing.mergeWorkerBranch).not.toHaveBeenCalled();
  });
});

/**
 * The bench, 2026-09-26: t1 wrote its two files in its worktree and nothing
 * reached its branch — no commit, and no commit error either. The empty
 * branch was merged, the task accepted by rule under review "final", and
 * three tasks built against a contract that was never there; the team failed
 * at the final review. And the bench again, the same evening: a read-only
 * final check whose hint named the four files it was to READ wrote nothing,
 * and was rejected NO CHANGE twice over — the team failed with every
 * deliverable verified on disk. What the worker's run WROTE decides, never
 * what its task names.
 */
describe("a worker whose branch came home empty", () => {
  const WORKTREE_T1 = "/home/clawbox/Projects/site/.clawbox/worktrees/t1-1";
  const contractPlan = (review: string, t1Hint: string[] = ["api-contract.md", "items.json"]) => shaped({ parallelism: 2, review, rationale: "Contract first." }, JSON.stringify([
    { task_description: "Write api-contract.md and items.json", files_hint: t1Hint },
    { task_description: "Build server.py against the contract", depends_on: ["t1"], files_hint: ["server.py"] },
  ]));
  /** t1's first branch has nothing on it; every other branch has what the runner committed. */
  const emptyFirstBranch = (after: () => string[] = () => []) => plumbing.changedFiles.mockImplementation(async (_dir: string, branch: string) => (/-t1-1$/.test(branch) ? after() : committedOn(branch)));
  const logged = (done: Awaited<ReturnType<typeof finished>>, type: string) => done.log.filter((e) => e.type === type).map((e) => e.message);

  it.each([
    // Wrote both files through its shell: the runner saw none of them.
    ["through its shell", [] as string[]],
    // Wrote both with its file tools, and the runner's commit never came.
    ["with its file tools", ["api-contract.md", "items.json"]],
  ])("has what the worker left uncommitted (written %s) committed on its branch, with a note, and the task is merged and accepted", async (_how, touched) => {
    outcomes = [
      { summary: contractPlan("final") },
      { summary: "Done — both files delivered and verified.", filesTouched: touched },
      { summary: "server built", filesTouched: ["server.py"] },
    ];
    let harvested = false;
    emptyFirstBranch(() => (harvested ? ["api-contract.md", "items.json"] : []));
    plumbing.harvestWorktree.mockImplementation(async () => {
      harvested = true;
      return { ok: true, files: ["api-contract.md", "items.json"] };
    });
    const board = await team.startTeam({ goal: "API contract, then the server", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    // Harvested in the worker's own worktree, in the runner's message shape.
    expect(plumbing.harvestWorktree).toHaveBeenCalledTimes(1);
    const [where, message] = plumbing.harvestWorktree.mock.calls[0] as [string, string];
    expect(where).toBe(WORKTREE_T1);
    expect(message).toMatch(/^Coding agent: Your task \(t1 of 2\)/);
    expect(message).toContain("Done — both files delivered and verified.");
    expect(message).toContain("Run: run-00000002");
    expect(logged(done, "note")).toContainEqual("Committed 2 uncommitted file(s) the worker left behind (run-00000002): api-contract.md, items.json");
    // A note, never an alert — and the branch that now has them is merged:
    // a branch with a diff is never asked what the worker wrote.
    expect(done.alerts).toBe(0);
    expect(plumbing.committableFiles).not.toHaveBeenCalled();
    expect(JSON.stringify(done.log)).not.toMatch(/NO CHANGE|changed no files/);
    expect(plumbing.mergeWorkerBranch.mock.calls.map((c) => c[1])).toContain(`clawbox/${board.id}-t1-1`);
    expect(done.tasks[0]).toMatchObject({ status: "complete", attempts: 1, rejections: 0 });
    expect(done.finalReview).toMatchObject({ verdict: "accepted" });
  });

  it.each(["final", "none", "each"])("is rejected NO CHANGE under review %s when its run wrote a file in its worktree, the worktree is clean and the branch empty — one alert, offered once more, never accepted by rule", async (review) => {
    outcomes = [
      { summary: contractPlan(review) },
      { summary: "Done — the contract is written.", filesTouched: ["api-contract.md"] },
      { summary: "Both files written and committed.", filesTouched: ["api-contract.md", "items.json"] },
      { summary: "server built", filesTouched: ["server.py"] },
    ];
    emptyFirstBranch();
    const board = await team.startTeam({ goal: "API contract, then the server", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    // The harvest looked first, and found nothing; what the run wrote is still there for git to take.
    expect(plumbing.harvestWorktree).toHaveBeenCalledWith(WORKTREE_T1, expect.stringMatching(/^Coding agent: /));
    expect(plumbing.committableFiles).toHaveBeenCalledWith(WORKTREE_T1, ["api-contract.md"]);
    const t1Reviews = done.log.filter((e) => e.type === "review").map((e) => e.message);
    expect(t1Reviews[0]).toMatch(/rejected/);
    expect(t1Reviews[0]).toContain(team.NO_CHANGE);
    expect(t1Reviews[0]).not.toMatch(/Accepted by rule/);
    expect(logged(done, "alert")).toEqual(["ALERT: No change from t1 (run-00000002): its branch has no commit, though the worker wrote api-contract.md"]);
    expect(done.alerts).toBe(1);
    expect(JSON.stringify(done.log)).not.toContain("changed no files");
    // Never merged, its worktree given back, and offered once more with the reason.
    expect(plumbing.mergeWorkerBranch.mock.calls.map((c) => c[1])).not.toContain(`clawbox/${board.id}-t1-1`);
    expect(plumbing.removeWorktree).toHaveBeenCalledWith("/home/clawbox/Projects/site", WORKTREE_T1);
    expect(done.tasks[0]).toMatchObject({ status: "complete", attempts: 2, rejections: 1 });
    const retry = starts.find((s) => role(s) === "worker" && String(s.task).includes("A previous attempt was rejected"));
    expect(String(retry?.task)).toContain(`A previous attempt was rejected: ${team.NO_CHANGE}`);
  });

  it("is rejected NO CHANGE too when the task named no file but the worker says it wrote some in its worktree", async () => {
    outcomes = [
      { summary: contractPlan("final", []) },
      { summary: "Wrote the contract.", filesTouched: ["api-contract.md", "../elsewhere.txt", "__pycache__/x.pyc"] },
      { summary: "Wrote the contract, committed.", filesTouched: ["api-contract.md"] },
      { summary: "server built", filesTouched: ["server.py"] },
    ];
    emptyFirstBranch();
    const board = await team.startTeam({ goal: "API contract, then the server", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    expect(logged(done, "alert")).toEqual(["ALERT: No change from t1 (run-00000002): its branch has no commit, though the worker wrote api-contract.md"]);
    expect(done.tasks[0]).toMatchObject({ attempts: 2, rejections: 1 });
    expect(plumbing.committableFiles).toHaveBeenCalledWith(WORKTREE_T1, ["api-contract.md"]);
  });

  const NOTHING_CHANGED = "t1 changed no files (run-00000002): its branch is empty and its run wrote nothing git could commit.";

  it.each(["final", "none", "each"])("accepts under review %s a check-only worker whose hint names the files it READS: nothing written, nothing on its branch — a note, no alert, no retry", async (review) => {
    outcomes = [
      { summary: contractPlan(review) },
      { summary: "## Final review: both artifacts PASS. No defects found. No file was rewritten.", filesTouched: [] },
      { summary: "server built", filesTouched: ["server.py"] },
    ];
    emptyFirstBranch();
    const board = await team.startTeam({ goal: "API contract, then the server", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    expect(done.tasks[0].files_hint).toEqual(["api-contract.md", "items.json"]);
    expect(done.tasks[0]).toMatchObject({ status: "complete", attempts: 1, rejections: 0 });
    // The harvest still looked; with nothing written there is nothing to ask git about.
    expect(plumbing.harvestWorktree).toHaveBeenCalledWith(WORKTREE_T1, expect.stringMatching(/^Coding agent: /));
    expect(plumbing.committableFiles).not.toHaveBeenCalled();
    expect(plumbing.mergeWorkerBranch.mock.calls.map((c) => c[1])).toContain(`clawbox/${board.id}-t1-1`);
    expect(done.alerts).toBe(0);
    expect(logged(done, "alert")).toEqual([]);
    expect(logged(done, "note")).toContainEqual(NOTHING_CHANGED);
    expect(JSON.stringify(done.log)).not.toContain("NO CHANGE");
    expect(starts.filter((s) => role(s) === "worker")).toHaveLength(2);
  });

  it("accepts a check-only task whose written files git could never have taken — a scratch file it deleted, a log the project ignores", async () => {
    outcomes = [
      { summary: contractPlan("final", []) },
      { summary: "End-to-end check passed.", filesTouched: ["e2e_check.py", "e2e.log"] },
      { summary: "server built", filesTouched: ["server.py"] },
    ];
    emptyFirstBranch();
    plumbing.committableFiles.mockResolvedValueOnce([]);
    const board = await team.startTeam({ goal: "API contract, then the server", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    expect(plumbing.committableFiles).toHaveBeenCalledWith(WORKTREE_T1, ["e2e_check.py", "e2e.log"]);
    expect(done.tasks[0]).toMatchObject({ status: "complete", attempts: 1, rejections: 0 });
    expect(done.alerts).toBe(0);
    expect(logged(done, "note")).toContainEqual(NOTHING_CHANGED);
    expect(JSON.stringify(done.log)).not.toContain("NO CHANGE");
  });

  it("keeps today's verdict for a task that only checks something: no hint, nothing touched, no diff — accepted, with a note", async () => {
    outcomes = [
      { summary: contractPlan("final", []) },
      { summary: "Checked: the site builds and every page loads.", filesTouched: [] },
      { summary: "server built", filesTouched: ["server.py"] },
    ];
    emptyFirstBranch();
    const board = await team.startTeam({ goal: "API contract, then the server", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    expect(done.tasks[0]).toMatchObject({ status: "complete", attempts: 1, rejections: 0 });
    expect(done.tasks[0].review?.notes).toMatch(/Accepted by rule; the team's final review checks the merged result/);
    expect(done.alerts).toBe(0);
    expect(logged(done, "note")).toEqual([NOTHING_CHANGED]);
    expect(JSON.stringify(done.log)).not.toContain("NO CHANGE");
  });

  it("is rejected NOT COMMITTED when the harvest itself could not commit — the files are not lost silently", async () => {
    outcomes = [
      { summary: contractPlan("final") },
      { summary: "Done — both files delivered and verified.", filesTouched: [] },
      { summary: "Both files written and committed.", filesTouched: ["api-contract.md", "items.json"] },
      { summary: "server built", filesTouched: ["server.py"] },
    ];
    emptyFirstBranch();
    plumbing.harvestWorktree.mockResolvedValueOnce({ ok: false, detail: "Committing the files the worker left uncommitted failed: fatal: Unable to create index.lock" });
    const board = await team.startTeam({ goal: "API contract, then the server", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    const t1Reviews = done.log.filter((e) => e.type === "review").map((e) => e.message);
    expect(t1Reviews[0]).toMatch(/rejected.*NOT COMMITTED: Committing the files the worker left uncommitted failed.*could not be committed/);
    expect(logged(done, "alert")).toEqual([expect.stringMatching(/^ALERT: Commit failed for t1 \(run-00000002\): Committing the files/)]);
    expect(plumbing.mergeWorkerBranch.mock.calls.map((c) => c[1])).not.toContain(`clawbox/${board.id}-t1-1`);
    expect(done.tasks[0]).toMatchObject({ attempts: 2, rejections: 1 });
  });
});

describe("a worker the owner PAUSED", () => {
  it("is waited for, not settled: the resumed run's own result is the task's, and its worktree survives the pause", async () => {
    // Measured on the box (team-zf2uwq1n, 2026-09-06): the orchestrator took
    // "no process" for "finished", so a pause posted `The run ended paused.`
    // as t1's result, failed the task and the team, and removed the worktree
    // — while the run itself stayed resumable and its page still offered
    // Resume, into a folder that was gone.
    outcomes = [
      { summary: PLAN },
      { status: "paused", resumesAs: { summary: "index done", filesTouched: ["index.html"] } },
      { summary: "app done", filesTouched: ["app.js"] },
    ];
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    const t1 = done.tasks.find((t) => t.task_id === "t1")!;
    expect(t1).toMatchObject({ status: "complete", result: "index done", attempts: 1 });
    expect(JSON.stringify(done.log)).not.toContain("The run ended paused");
    // The worktree was still there to merge when the task was finally decided.
    expect(plumbing.mergeWorkerBranch.mock.calls.map((c) => c[1]).filter((b: string) => /-t1-1$/.test(b))).toHaveLength(1);
    // …and t2, which depends on t1, ran.
    expect(done.tasks.find((t) => t.task_id === "t2")).toMatchObject({ status: "complete" });
  });
});

describe("a worker's temporary folder in the files it wrote", () => {
  it("is rewritten before its branch is merged, and said on the board", async () => {
    outcomes = [{ summary: PLAN }, { summary: "index", filesTouched: ["index.html"] }, { summary: "app", filesTouched: ["app.js"] }];
    heal.healWorktreePaths.mockImplementationOnce(async () => ({ ok: true, files: ["mcp/README.md", "config.json"], commit: "abc1234" }));
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    // Asked of each worker's own worktree, before that worker's merge.
    expect(heal.healWorktreePaths.mock.calls.map((c) => (c as unknown[])[0])).toEqual(["/home/clawbox/Projects/site/.clawbox/worktrees/t1-1", "/home/clawbox/Projects/site/.clawbox/worktrees/t2-1"]);
    expect(heal.healWorktreePaths.mock.invocationCallOrder[0]).toBeLessThan(plumbing.mergeWorkerBranch.mock.invocationCallOrder[0]);
    const notes = done.log.filter((e) => e.type === "note").map((e) => e.message);
    expect(notes.filter((m) => /temporary folder/.test(m))).toEqual([
      "Worker run-00000002 wrote its temporary folder's path into 2 files (mcp/README.md, config.json); each mention now names the project's own folder.",
    ]);
  });
});

describe("dependency gating: a dependent starts only on an ACCEPTED dependency", () => {
  it("does not dispatch a dependent while its dependency's reviewer is still reading it — and builds it on the accepted redo", async () => {
    // Seen live (2026-10-10): t2 finished while t1's reviewer was still at
    // work, the loop woke, found t1 "complete" and started t3 on it — and the
    // reviewer then rejected t1. t3 had been built on work that did not stand.
    outcomes = [
      { summary: JSON.stringify([
        { task_description: "Scaffold index.html", files_hint: ["index.html"] },
        { task_description: "Write styles.css", files_hint: ["styles.css"] },
        { task_description: "Wire app.js", depends_on: ["t1"], files_hint: ["app.js"] },
      ]) },
      { summary: "index done", filesTouched: ["index.html"] },
      { summary: "styles done", filesTouched: ["styles.css"] },
      { summary: "index redone", filesTouched: ["index.html"] },
      { summary: "app done", filesTouched: ["app.js"] },
    ];
    // t1's first reviewer is slow — HELD for a poll — and rejects; every other review accepts.
    // Keyed to t1's reviewer, not to whichever review settles first: t1's and
    // t2's reviewers run side by side, and on a loaded runner t2's was looked
    // at first and took the rejection.
    const t1Review = outcomes.push({ status: "paused", resumesAs: { summary: JSON.stringify({ verdict: "rejected", notes: "The form does not submit." }) } }) - 1;
    let t1Reviews = 0;
    runner.startRun.mockImplementation(async (input: Record<string, unknown>) => {
      const run = fakeRun(input);
      const who = input.team as { role: string; taskId: string | null };
      if (who.role === "reviewer" && who.taskId === "t1" && ++t1Reviews === 1) run.outcomeAt = t1Review;
      return run;
    });
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "owner" });
    const done = await finished(board.id);

    expect(done.status).toBe("done");
    const order = done.log.map((e) => e.message);
    const accepted = order.findIndex((m) => m.startsWith("Task t1 accepted"));
    const t3Assigned = order.findIndex((m) => /^Task t3 assigned/.test(m));
    expect(order.findIndex((m) => m.startsWith("Task t1 rejected"))).toBeGreaterThan(-1);
    // t3 was handed out only after t1's redo was accepted — exactly once.
    expect(accepted).toBeGreaterThan(-1);
    expect(t3Assigned).toBeGreaterThan(accepted);
    expect(done.tasks.find((t) => t.task_id === "t3")).toMatchObject({ status: "complete", attempts: 1, holds: 0 });
    expect(starts.filter((s) => (s.team as { role: string; taskId: string }).role === "worker").map((s) => (s.team as { taskId: string }).taskId)).toEqual(["t1", "t2", "t1", "t3"]);
  });

  it("holds a finished dependent the suite did not point at when its dependency is sent back, and runs it again on the new merged state", async () => {
    const dir = path.join(root, "site");
    fs.mkdirSync(path.join(dir, "tests"), { recursive: true });
    const MODULE = "FACTORS = {('mi', 'km'): 1.609344}\n\ndef convert(value, src, dst):\n    return round(value * FACTORS[(src, dst)], 6)\n";
    const FIXED = "FACTORS = {('mi', 'km'): 1.609344, ('km', 'mi'): 1 / 1.609344}\n\ndef convert(value, src, dst):\n    return round(value * FACTORS[(src, dst)], 6)\n";
    fs.writeFileSync(path.join(dir, "convert.py"), MODULE);
    fs.writeFileSync(path.join(dir, "tests/test_convert.py"), "import unittest\nfrom convert import convert\n\nclass TestConvert(unittest.TestCase):\n    def test_km_to_mi(self):\n        self.assertEqual(convert(1.609344, 'km', 'mi'), 1.0)\n");
    runner.resolveWorkingDirectory.mockResolvedValue({ directory: dir, projectId: null });
    outcomes = [
      { summary: shaped({ parallelism: 1, review: "each", rationale: "" }, JSON.stringify([
        { task_description: "Write the converter, convert.py", files_hint: ["convert.py"] },
        { task_description: "Document it in README.md", depends_on: ["t1"], files_hint: ["README.md"] },
      ])) },
      { summary: "Wrote convert.py.", filesTouched: ["convert.py"] },
      { summary: "Wrote the README.", filesTouched: ["README.md"] },
      { summary: "Added km → mi.", filesTouched: ["convert.py"] },
      { summary: "README checked against the new pairs.", filesTouched: ["README.md"] },
    ];
    let t1Workers = 0;
    runner.startRun.mockImplementation(async (input: Record<string, unknown>) => {
      const who = input.team as { role: string; taskId: string | null };
      if (who.role === "worker" && who.taskId === "t1" && ++t1Workers === 2) fs.writeFileSync(path.join(dir, "convert.py"), FIXED);
      return fakeRun(input);
    });
    const board = await team.startTeam({ goal: "A unit converter", directory: "site", source: "owner" });
    const done = await finished(board.id);

    expect(done.status).toBe("done");
    // The traceback named convert.py: t1 went back as the suite's suspect, and
    // t2 — accepted, but built on the t1 that was sent back — was HELD: set
    // back without a rejection, its try not spent, and run again after t1.
    expect(done.tasks.map((t) => [t.task_id, t.status, t.attempts, t.rejections, t.holds])).toEqual([["t1", "complete", 2, 1, 0], ["t2", "complete", 2, 0, 1]]);
    const hold = done.log.find((e) => e.type === "hold");
    expect(hold).toMatchObject({ actor: { kind: "system" }, task_id: "t2" });
    expect(hold!.message).toMatch(/^Task t2 held: its dependency t1 was reopened \(rejected — The project's own tests fail on the merged result.*\)\. Its result is set aside; it starts again on the new merged state once t1 is accepted\.$/);
    const workers = starts.filter((s) => (s.team as { role: string }).role === "worker");
    expect(workers.map((s) => (s.team as { taskId: string }).taskId)).toEqual(["t1", "t2", "t1", "t2"]);
    expect(String(workers[3].task)).toContain("This task was done before on top of t1, which has since been reopened");
    expect(String(workers[3].task)).toContain("What that attempt merged is already in the files");
    // A hold is not a guardrail: no alert.
    expect(done.alerts).toBe(0);
  });
});

describe("a stop that lands while a worker is being made", () => {
  it("starts no worker and gives the worktree back", async () => {
    outcomes = [{ summary: PARALLEL_PLAN }];
    let boardId = "";
    // The owner stops the team while the first worker's worktree is being added.
    plumbing.addWorkerWorktree.mockImplementationOnce(async (dir: string, teamId: string, taskId: string, attempt: number) => {
      team.stopTeam(boardId);
      return { ok: true, path: `${dir}/.clawbox/worktrees/${taskId}-${attempt}`, branch: `clawbox/${teamId}-${taskId}-${attempt}` };
    });
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "owner" });
    boardId = board.id;
    const done = await finished(board.id);
    expect(done.status).toBe("stopped");
    expect(starts.filter((s) => (s.team as { role: string }).role === "worker")).toHaveLength(0);
    expect(plumbing.removeWorktree).toHaveBeenCalledWith("/home/clawbox/Projects/site", "/home/clawbox/Projects/site/.clawbox/worktrees/t1-1");
  });
});

describe("a stop that lands while the team branch is being made", () => {
  it("stays stopped — never written back to working — starts no worker, and frees the box", async () => {
    outcomes = [{ summary: PLAN }];
    let release: () => void = () => {};
    let branching = false;
    plumbing.ensureTeamBranch.mockImplementationOnce(async (_dir: string, teamId: string) => {
      branching = true;
      await new Promise<void>((r) => { release = r; });
      return { ok: true, branch: `clawbox/${teamId}`, base: "master" };
    });
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "agent" });
    for (let i = 0; i < 200 && !branching; i++) await new Promise((r) => setTimeout(r, 5));
    expect(branching).toBe(true);
    expect(team.stopTeam(board.id).status).toBe("stopped");
    release();
    // The orchestrator goes on from the branch and settles the team: the
    // owner hears of the stop once, and the box is free for the next team.
    // Written back to `working`, it never settled and held the box.
    await vi.waitFor(() => expect(notify.announceCodingTeam).toHaveBeenCalledTimes(1));
    expect(notify.announceCodingTeam.mock.calls[0][0]).toMatchObject({ id: board.id, status: "stopped" });
    expect(team.getTeam(board.id)?.status).toBe("stopped");
    expect(team.activeTeamId()).toBeNull();
    expect(starts.filter((s) => (s.team as { role: string }).role === "worker")).toHaveLength(0);
  });
});

describe("a team the owner stopped stays stopped", () => {
  type Board = import("@/lib/coding-team-board").TeamBoard;
  /** A team the assistant started in `directory`, stopped by the owner `agoMs` ago. */
  async function stoppedTeam(over: { goal?: string; directory?: string; source?: "agent" | "owner"; agoMs?: number } = {}): Promise<Board> {
    const { createBoard, saveBoard, setTeamStatus } = await import("@/lib/coding-team-board");
    const board = createBoard(
      { goal: over.goal ?? "Build the invoice app", projectId: null, directory: over.directory ?? "/home/clawbox/Projects/site", source: over.source ?? "agent" },
      over.source === "owner" ? { kind: "owner" } : { kind: "system" },
    );
    setTeamStatus(board, { kind: "owner" }, "stopped", "Stopped by the owner");
    const at = Date.now() - (over.agoMs ?? 60_000);
    board.createdAt = at - 60_000;
    board.finishedAt = at;
    board.updatedAt = at;
    saveBoard(board);
    return board;
  }

  it("never posts the owner's stop into the assistant's chat — that turn is where it started the team again", async () => {
    outcomes = [{ summary: PLAN }];
    let release: () => void = () => {};
    runner.waitForRun.mockImplementation(async (id: string) => {
      const run = runs.get(id)!;
      if (id === "run-00000001") { Object.assign(run, { status: "completed", summary: PLAN }); return run; }
      await new Promise<void>((r) => { release = r; });
      return runs.get(id);
    });
    const board = await team.startTeam({ goal: "g", directory: "site", source: "agent" });
    for (let i = 0; i < 100 && !runs.has("run-00000002"); i++) await new Promise((r) => setTimeout(r, 5));
    expect(team.stopTeam(board.id).status).toBe("stopped");
    release();
    expect((await finished(board.id)).status).toBe("stopped");
    // The owner hears, once; the assistant's chat is not handed a turn.
    await vi.waitFor(() => expect(notify.announceCodingTeam).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 0));
    expect(harness.getActiveHarness).not.toHaveBeenCalled();
    expect(gateway.gatewayWsChatSendMain).not.toHaveBeenCalled();
  });

  it("refuses the assistant's new team in that folder, or on that goal anywhere — 409 owner_stopped, before anything is made", async () => {
    const { CodingAgentError } = await import("@/lib/coding-agent");
    const stopped = await stoppedTeam();
    const err = await team.startTeam({ goal: "Finish the invoice app", directory: "site", source: "agent" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CodingAgentError);
    expect(err).toMatchObject({ kind: "busy", code: "owner_stopped", teamId: stopped.id });
    expect((err as Error).message).toContain(stopped.id);
    // The same goal in another folder is the same work.
    runner.resolveWorkingDirectory.mockResolvedValueOnce({ directory: "/home/clawbox/Projects/invoice-2", projectId: null });
    await expect(team.startTeam({ goal: "  build the INVOICE app ", directory: "invoice-2", source: "agent" })).rejects.toMatchObject({ code: "owner_stopped" });
    expect(team.listTeams().map((t) => t.id)).toEqual([stopped.id]);
    expect(starts).toHaveLength(0);
  });

  it("never holds the owner's own start — and the owner's own work there does not lift the assistant's hold", async () => {
    const stopped = await stoppedTeam();
    outcomes = [{ summary: PLAN }];
    const owners = await team.startTeam({ goal: "Build the invoice app", directory: "site", source: "owner" });
    expect((await finished(owners.id)).status).toBe("done");
    expect(team.ownerStopRefusal({ directory: "/home/clawbox/Projects/site", text: "Build the invoice app" })).toMatchObject({ teamId: stopped.id });
  });

  it("lets the assistant start the work again when the user asked in a new message (userAskedAgain), and that lifts the hold", async () => {
    const stopped = await stoppedTeam();
    outcomes = [{ summary: PLAN }];
    const again = await team.startTeam({ goal: "Build the invoice app", directory: "site", source: "agent", userAskedAgain: true });
    expect((await finished(again.id)).status).toBe("done");
    const { loadBoard } = await import("@/lib/coding-team-board");
    expect(loadBoard(stopped.id)?.holdReleasedAt).toEqual(expect.any(Number));
    expect(loadBoard(stopped.id)?.status).toBe("stopped");
    expect(team.ownerStopRefusal({ directory: "/home/clawbox/Projects/site", text: "Next part" })).toBeNull();
  });

  it("holds on, however long ago the stop was, until the user asks again", async () => {
    const stopped = await stoppedTeam({ agoMs: 30 * 24 * 60 * 60_000 });
    expect(team.ownerStopRefusal({ directory: "/home/clawbox/Projects/site", text: "Build the invoice app" })).toMatchObject({ teamId: stopped.id });
  });

  it("holds the team's folder, the worktrees inside it, its goal and its own runs — and nothing else", async () => {
    const stopped = await stoppedTeam();
    const { loadBoard, saveBoard } = await import("@/lib/coding-team-board");
    const board = loadBoard(stopped.id)!;
    board.runs.push({ id: "run-0000000w", role: "worker", taskId: "t1" } as (typeof board.runs)[number]);
    saveBoard(board);
    expect(team.ownerStopRefusal({ directory: "/home/clawbox/Projects/site", text: "Add a README" })).toMatchObject({ teamId: stopped.id });
    expect(team.ownerStopRefusal({ directory: "/home/clawbox/Projects/site/.clawbox/worktrees/t1-1", text: "carry on" })).toMatchObject({ teamId: stopped.id });
    expect(team.ownerStopRefusal({ directory: "/home/clawbox/Projects/elsewhere", text: "carry on", runId: "run-0000000w" })).toMatchObject({ teamId: stopped.id });
    expect(team.ownerStopRefusal({ directory: "/home/clawbox/Projects/other", text: "  BUILD the invoice app" })).toMatchObject({ teamId: stopped.id });
    expect(team.ownerStopRefusal({ directory: "/home/clawbox/Projects/other", text: "Add a README" })).toBeNull();
    expect(team.ownerStopRefusal({ directory: "/home/clawbox/Projects/site-2", text: "Add a README" })).toBeNull();
  });

  it("an owner's stopped team holds nothing: the assistant cannot read it, and its id and goal are the owner's", async () => {
    await stoppedTeam({ source: "owner", directory: "/home/clawbox/Projects/mine", goal: "Owner work" });
    expect(team.ownerStopRefusal({ directory: "/home/clawbox/Projects/mine", text: "Owner work" })).toBeNull();
  });

  it("places a run's work the way startRun will (ownerStopWorkForRun): the run it resumes, else the folder named", async () => {
    expect(await team.ownerStopWorkForRun({ task: "Finish the last part", projectId: null, directory: "site", resumeRunId: null }))
      .toEqual({ directory: "/home/clawbox/Projects/site", text: "Finish the last part", runId: null });
    runner.getRun.mockReturnValueOnce({ id: "run-0000000w", directory: "/home/clawbox/Projects/site/.clawbox/worktrees/t1-1" } as never);
    expect(await team.ownerStopWorkForRun({ task: "continue", projectId: null, directory: null, resumeRunId: "run-0000000w" }))
      .toEqual({ directory: "/home/clawbox/Projects/site/.clawbox/worktrees/t1-1", text: "continue", runId: "run-0000000w" });
    // A folder the run route cannot place holds nothing here: startRun refuses it itself.
    runner.resolveWorkingDirectory.mockRejectedValueOnce(new Error("That folder is off limits."));
    expect(await team.ownerStopWorkForRun({ task: "x", projectId: null, directory: "/etc", resumeRunId: null })).toBeNull();
  });
});

describe("many agents at once", () => {
  it("starts every task whose dependencies are done side by side, each in its own worktree, and merges each home", async () => {
    // A worker settles on its sixth wait, so two of them overlap: every worker
    // asks the spawn slot first (the box is shared), and that look is long
    // enough for a worker settling on its third to be gone already.
    waitsBeforeSettle = 6;
    outcomes = [
      { summary: PARALLEL_PLAN },
      { summary: "index done", filesTouched: ["index.html"] },
      { summary: "styles done", filesTouched: ["styles.css"] },
      { summary: "app wired", filesTouched: ["app.js"] },
    ];
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    const workers = starts.filter((s) => (s.team as { role: string }).role === "worker");
    expect(workers.map((w) => (w.team as { taskId: string }).taskId)).toEqual(["t1", "t2", "t3"]);
    // t2 started while t1 was still going; t3 only once both were merged.
    const workerIds = Object.entries(liveWorkersAtStart).filter(([id]) => runs.get(id)?.team && (runs.get(id)!.team as { role: string }).role === "worker");
    expect(workerIds.map(([, n]) => n)).toEqual([0, 1, 0]);
    expect(workers.map((w) => w.directory)).toEqual([
      "/home/clawbox/Projects/site/.clawbox/worktrees/t1-1",
      "/home/clawbox/Projects/site/.clawbox/worktrees/t2-1",
      "/home/clawbox/Projects/site/.clawbox/worktrees/t3-1",
    ]);
    expect(plumbing.mergeWorkerBranch).toHaveBeenCalledTimes(3);
    expect(done.agents).toEqual({ planner: 1, workers: 3, reviewers: 3, leads: 0, total: 7 });
  });

  it("keeps a code project's workers in place and one at a time — no team branch there", async () => {
    runner.resolveWorkingDirectory.mockResolvedValue({ directory: "/home/clawbox/clawbox/data/code-projects/site", projectId: "site" });
    waitsBeforeSettle = 3;
    outcomes = [{ summary: PARALLEL_PLAN }, { summary: "a" }, { summary: "b" }, { summary: "c" }];
    const board = await team.startTeam({ goal: "Build it", projectId: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    expect(done.branch).toBeNull();
    expect(plumbing.ensureTeamBranch).not.toHaveBeenCalled();
    expect(plumbing.addWorkerWorktree).not.toHaveBeenCalled();
    const workers = starts.filter((s) => (s.team as { role: string }).role === "worker");
    expect(workers.every((w) => w.projectId === "site" && w.directory === "/home/clawbox/clawbox/data/code-projects/site")).toBe(true);
    // In place, the project IS the worker's folder: nothing to point at.
    expect(workers.some((w) => String(w.task).includes("Your folder:"))).toBe(false);
    expect(Object.values(liveWorkersAtStart).every((n) => n === 0)).toBe(true);
  });

  it("fails a task whose branch conflicts on the way home, names the conflict, and offers the task once more from the merged state", async () => {
    outcomes = [
      { summary: PLAN },
      { summary: "first try", filesTouched: ["index.html"] },
      { summary: "second try", filesTouched: ["index.html"] },
      { summary: "app", filesTouched: ["app.js"] },
    ];
    merges = [{ ok: false, conflict: true }];
    const board = await team.startTeam({ goal: "g", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    const t1 = done.tasks[0];
    expect(t1.attempts).toBe(2);
    expect(t1.status).toBe("complete");
    const alerts = done.log.filter((e) => e.type === "alert").map((e) => e.message);
    expect(alerts[0]).toMatch(/Merge conflict for t1 \(run-00000002\)/);
    // The conflict is a rejection, on the record, and the next worker is told.
    const reviewsLogged = done.log.filter((e) => e.type === "review").map((e) => e.message);
    expect(reviewsLogged[0]).toMatch(/rejected.*MERGE CONFLICT/);
    const retry = starts.find((s) => (s.team as { role: string; taskId: string }).role === "worker" && (s.team as { taskId: string }).taskId === "t1" && String(s.task).includes("previous attempt"));
    expect(String(retry?.task)).toContain("A previous attempt was rejected: MERGE CONFLICT");
    // Worktree 2 for the second attempt; the reviewer ran only for the merged attempt.
    expect(plumbing.addWorkerWorktree).toHaveBeenCalledWith("/home/clawbox/Projects/site", board.id, "t1", 2);
    expect(starts.filter((s) => (s.team as { role: string }).role === "reviewer")).toHaveLength(2);
  });

  // Passed over unread after a restart, a worker's record may name none of the files it wrote.
  for (const status of ["completed", "failed"]) {
    const attempts = [
      { summary: PLAN },
      { summary: "first try", status, filesTouched: [], outputUnread: true },
      { summary: "second try", filesTouched: ["index.html"] },
      { summary: "app", filesTouched: ["app.js"] },
    ];
    const T1 = "/home/clawbox/Projects/site/.clawbox/worktrees/t1-1";
    const mergedBranches = () => plumbing.mergeWorkerBranch.mock.calls.map((c) => String(c[1]).replace(/^.*-t/, "t"));

    it(`puts what a ${status} worker whose output was passed over unread left uncommitted on its branch before its worktree goes, and never merges that branch`, async () => {
      outcomes = [...attempts];
      plumbing.harvestWorktree.mockResolvedValueOnce({ ok: true, files: ["index.html"] });
      const board = await team.startTeam({ goal: "g", directory: "site", source: "owner" });
      const done = await finished(board.id);
      const harvestedAt = plumbing.harvestWorktree.mock.calls.findIndex((c) => c[0] === T1);
      const removedAt = plumbing.removeWorktree.mock.calls.findIndex((c) => c[1] === T1);
      expect(harvestedAt).toBeGreaterThanOrEqual(0);
      expect(removedAt).toBeGreaterThanOrEqual(0);
      expect(plumbing.harvestWorktree.mock.invocationCallOrder[harvestedAt]).toBeLessThan(plumbing.removeWorktree.mock.invocationCallOrder[removedAt]);
      expect(done.log.filter((e) => e.type === "note").map((e) => e.message)).toContain(`Committed 1 uncommitted file(s) run-00000002 left behind on clawbox/${board.id}-t1-1: index.html`);
      expect(mergedBranches()).not.toContain("t1-1");
    });

    it(`keeps the worktree of a ${status} worker whose output was passed over unread, and says so, when what it left cannot be committed`, async () => {
      outcomes = [...attempts];
      plumbing.harvestWorktree.mockResolvedValueOnce({ ok: false, detail: "fatal: Unable to create index.lock" });
      const board = await team.startTeam({ goal: "g", directory: "site", source: "owner" });
      const done = await finished(board.id);
      expect(plumbing.removeWorktree.mock.calls.map((c) => c[1])).not.toContain(T1);
      expect(done.log.filter((e) => e.type === "note").map((e) => e.message)).toContain(`Could not put what run-00000002 left uncommitted on clawbox/${board.id}-t1-1, so its worktree is kept at ${T1}: fatal: Unable to create index.lock`);
      expect(mergedBranches()).not.toContain("t1-1");
    });
  }

  it("never merges a worker whose output was passed over unread after a restart: the task is rejected, its branch left alone, and offered once more", async () => {
    outcomes = [
      { summary: PLAN },
      { summary: "first try", filesTouched: ["index.html"], outputUnread: true },
      { summary: "second try", filesTouched: ["index.html"] },
      { summary: "app", filesTouched: ["app.js"] },
    ];
    const board = await team.startTeam({ goal: "g", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    expect(done.tasks[0].attempts).toBe(2);
    expect(done.log.filter((e) => e.type === "alert").map((e) => e.message)[0]).toMatch(/t1 \(run-00000002\) was not merged: its output could not be read after a restart/);
    expect(done.log.filter((e) => e.type === "review").map((e) => e.message)[0]).toMatch(/rejected.*NOT MERGED/);
    // Only the fully read attempts' branches were merged: t1's second, then t2's.
    expect(plumbing.mergeWorkerBranch).toHaveBeenCalledTimes(2);
    expect(plumbing.mergeWorkerBranch.mock.calls.map((c) => String(c[1]).replace(/^.*-t/, "t"))).toEqual(["t1-2", "t2-1"]);
  });
});

describe("the review loop", () => {
  it("re-posts a task the reviewer rejected, with the reviewer's notes in the next worker's brief, and records the reviewer", async () => {
    outcomes = [
      { summary: PLAN },
      { summary: "index without a title", filesTouched: ["index.html"] },
      { summary: "index with a title", filesTouched: ["index.html"] },
      { summary: "app", filesTouched: ["app.js"] },
    ];
    reviews = [{ summary: JSON.stringify({ verdict: "rejected", notes: "index.html has no <title>." }) }];
    const board = await team.startTeam({ goal: "g", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    const t1 = done.tasks[0];
    expect(t1.attempts).toBe(2);
    expect(t1.review).toMatchObject({ verdict: "accepted" });
    expect(t1.reviewRunId).toBe("run-00000005");
    const reviewsLogged = done.log.filter((e) => e.type === "review").map((e) => e.message);
    expect(reviewsLogged[0]).toMatch(/rejected.*no <title>/);
    const secondTry = starts.find((s) => (s.team as { taskId: string; role: string }).taskId === "t1" && (s.team as { role: string }).role === "worker" && String(s.task).includes("previous attempt"));
    expect(String(secondTry?.task)).toContain("A previous attempt was rejected: index.html has no <title>.");
    expect(done.agents).toEqual({ planner: 1, workers: 3, reviewers: 3, leads: 0, total: 7 });
  });

  it("accepts by rule, with an alert, when the reviewer gives no verdict or does not finish", async () => {
    outcomes = [{ summary: PLAN }, { summary: "a", filesTouched: ["index.html"] }, { summary: "b", filesTouched: ["app.js"] }];
    // t1's reviewer answers prose twice — the first answer and the one re-ask
    // (TASK-1323) — so t2's reviewer is the sixth run, not the fifth.
    reviews = [{ summary: "Looks fine to me!" }, { summary: "Still fine by me." }, { status: "failed", error: "boom" }];
    const board = await team.startTeam({ goal: "g", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    expect(done.tasks.map((t) => t.review?.verdict)).toEqual(["accepted", "accepted"]);
    expect(done.tasks.map((t) => t.review?.notes)).toEqual([
      expect.stringContaining("Accepted by rule"),
      expect.stringContaining("Accepted by rule"),
    ]);
    const alerts = done.log.filter((e) => e.type === "alert").map((e) => e.message);
    expect(alerts).toEqual([
      expect.stringMatching(/reviewer of t1 gave no verdict/),
      expect.stringMatching(/reviewer of t2 \(run-00000006\) ended failed/),
    ]);
    expect(done.alerts).toBe(2);
  });

  const unreadAnswer = { summary: JSON.stringify({ verdict: "accepted", notes: "" }), outputUnread: true };
  it.each([
    ["holds a verdict", [unreadAnswer], "run-00000003", []],
    ["holds no JSON object: its session is never resumed", [{ summary: "Looks great.", outputUnread: true }], "run-00000003", []],
    ["is missing, for it ended failed", [{ status: "failed", error: "boom", outputUnread: true }], "run-00000003", []],
    ["is the re-ask's verdict", [{ summary: "Looks great." }, unreadAnswer], "run-00000004", ["run-00000003"]],
    ["is missing from the re-ask, for it ended failed", [{ summary: "Looks great." }, { ...unreadAnswer, status: "failed" }], "run-00000004", ["run-00000003"]],
  ])("never takes a verdict from a reviewer whose output was passed over unread after a restart, nor accepts by rule — its answer %s: the task is rejected with an alert saying why, and offered once more", async (_case, answers, reviewer, resumed) => {
    outcomes = [{ summary: PLAN }, { summary: "index", filesTouched: ["index.html"] }, { summary: "index again", filesTouched: ["index.html"] }, { summary: "app", filesTouched: ["app.js"] }];
    reviews = [...answers];
    const board = await team.startTeam({ goal: "g", directory: "site", source: "owner" });
    const done = await finished(board.id);
    const why = `t1 was not accepted: the output of its reviewer (${reviewer}) could not be read after a restart.`;
    expect(done.log.filter((e) => e.type === "review" && e.task_id === "t1").map((e) => e.message)).toEqual([`Task t1 rejected: ${why}`, "Task t1 accepted"]);
    expect(done.log.filter((e) => e.type === "alert").map((e) => e.message)).toEqual([`ALERT: ${why}`]);
    expect(starts.flatMap((s) => (s.resumeRunId ? [s.resumeRunId] : []))).toEqual(resumed);
    expect(done.tasks[0]).toMatchObject({ attempts: 2, review: { verdict: "accepted" } });
    expect(done.status).toBe("done");
  });

  it("does not stop the team at its alert ceiling for reviews passed over unread: each is a review missed, its task offered once more", async () => {
    const chain = ["index.html", "style.css", "app.js"].map((file, i) => ({ task_description: `Write ${file}`, files_hint: [file], ...(i ? { depends_on: [`t${i}`] } : {}) }));
    outcomes = [{ summary: JSON.stringify(chain) }];
    const read = { summary: JSON.stringify({ verdict: "accepted", notes: "" }) };
    reviews = [unreadAnswer, read, unreadAnswer, read, unreadAnswer, read];
    const board = await team.startTeam({ goal: "g", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.alerts).toBe(team.MAX_ALERTS);
    expect(done.error).toBeNull();
    expect(done.status).toBe("done");
    expect(done.tasks.map((t) => [t.attempts, t.review?.verdict])).toEqual([[2, "accepted"], [2, "accepted"], [2, "accepted"]]);
  });

  it("fails the team when both of a task's reviewers were passed over unread: nothing waiting on it ever starts", async () => {
    outcomes = [{ summary: PLAN }, { summary: "index", filesTouched: ["index.html"] }, { summary: "index again", filesTouched: ["index.html"] }];
    reviews = [unreadAnswer, { ...unreadAnswer, status: "failed" }];
    const board = await team.startTeam({ goal: "g", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("failed");
    expect(done.tasks.map((t) => [t.task_id, t.status, t.review?.verdict])).toEqual([["t1", "rejected", "rejected"], ["t2", "pending", undefined]]);
  });
});

/**
 * Bench, 2026-09-30: three "answer holds no JSON object" alerts in one bench
 * — the reviewers had reviewed, only their closing words lacked the object.
 * Such an answer is asked for once more in the reviewer's own session; only a
 * second miss is the alert, and it quotes how that answer began.
 */
describe("a reviewer that answered without a JSON verdict (TASK-1323)", () => {
  const reviewerStarts = () => starts.filter((s) => (s.team as { role: string }).role === "reviewer");

  it("is asked once more in its own session, with the short nudge, and its second answer is the verdict — a note, no alert", async () => {
    const { SHELL_REVIEWER_BRIEF, REVIEWER_NUDGE } = await import("@/lib/coding-team-reviewer");
    outcomes = [{ summary: PLAN }, { summary: "index done", filesTouched: ["index.html"] }, { summary: "app done", filesTouched: ["app.js"] }];
    reviews = [
      { summary: "I read index.html against the task.\n\nIt has the heading and the form the task asked for, and nothing else changed. Accepting." },
      { summary: JSON.stringify({ verdict: "accepted", notes: "Heading and form are there." }) },
    ];
    const board = await team.startTeam({ goal: "g", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    // The first answer's reviewer, its re-ask, then t2's reviewer: ONE re-ask.
    expect(reviewerStarts().map((s) => (s.team as { taskId: string }).taskId)).toEqual(["t1", "t1", "t2"]);
    // In the reviewer's own session — the shell one, in its checkout: not read-only, the same brief.
    expect(starts[3]).toEqual({
      task: REVIEWER_NUDGE,
      resumeRunId: "run-00000003",
      source: "owner",
      team: { id: board.id, role: "reviewer", taskId: "t1" },
      extraBrief: SHELL_REVIEWER_BRIEF,
    });
    expect(REVIEWER_NUDGE).toContain("Answer with the JSON verdict object only, nothing else");
    expect(done.tasks[0].review).toMatchObject({ verdict: "accepted", notes: "Heading and form are there." });
    // The card's reviewer link stays on the run that did the review.
    expect(done.tasks[0].reviewRunId).toBe("run-00000003");
    expect(done.runs.filter((r) => r.role === "reviewer").map((r) => [r.id, r.taskId])).toEqual([["run-00000003", "t1"], ["run-00000004", "t1"], ["run-00000006", "t2"]]);
    expect(done.alerts).toBe(0);
    expect(done.log.filter((e) => e.type === "alert")).toEqual([]);
    const notes = done.log.filter((e) => e.type === "note");
    expect(notes).toEqual([expect.objectContaining({
      task_id: "t1",
      message: 'The reviewer of t1 answered without a JSON verdict; asking it once more for the verdict alone. It answered: "I read index.html against the task. It has the heading and the form the task asked for, and nothing else changed. Accepting."',
    })]);
  });

  it("raises the alert only after a second answer without the object, quoting how that answer began", async () => {
    outcomes = [{ summary: PLAN }, { summary: "index done", filesTouched: ["index.html"] }, { summary: "app done", filesTouched: ["app.js"] }];
    const second = `I already gave my verdict above: the work is fine.\n${"The task is done as asked and nothing beside it broke. ".repeat(8)}`;
    reviews = [{ summary: "Reviewed; all good." }, { summary: second }];
    const board = await team.startTeam({ goal: "g", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    expect(reviewerStarts().map((s) => (s.team as { taskId: string }).taskId)).toEqual(["t1", "t1", "t2"]);
    expect(done.tasks[0].review).toMatchObject({ verdict: "accepted", notes: "Accepted by rule: The reviewer's answer holds no JSON object." });
    const head = second.replace(/\s+/g, " ").slice(0, 199);
    const alerts = done.log.filter((e) => e.type === "alert").map((e) => e.message);
    expect(alerts).toEqual([`ALERT: The reviewer of t1 gave no verdict: asked twice, it answered no JSON object — "${head}…"`]);
    expect(done.alerts).toBe(1);
  });

  it("says why when the re-ask itself does not finish, and never asks a third time", async () => {
    outcomes = [{ summary: PLAN }, { summary: "index done", filesTouched: ["index.html"] }, { summary: "app done", filesTouched: ["app.js"] }];
    reviews = [{ summary: "" }, { status: "failed", error: "boom" }];
    const board = await team.startTeam({ goal: "g", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    expect(reviewerStarts()).toHaveLength(3);
    expect(done.log.filter((e) => e.type === "alert").map((e) => e.message)).toEqual([
      "ALERT: The reviewer of t1 gave no verdict: The reviewer answered nothing. Asked once more, it (run-00000004) ended failed.",
    ]);
    expect(done.tasks[0].review?.notes).toBe("Accepted by rule: The reviewer answered nothing.");
  });

  it("quotes the first answer in the alert when the re-ask does not finish — after what became of the re-ask, so the board's cut takes only the quote's tail", async () => {
    outcomes = [{ summary: PLAN }, { summary: "index done", filesTouched: ["index.html"] }, { summary: "app done", filesTouched: ["app.js"] }];
    const first = `I read index.html against the task.\n\n${"The heading and the form are there, as the task asked. ".repeat(6)}`;
    reviews = [{ summary: first }, { status: "failed", error: "boom" }];
    const board = await team.startTeam({ goal: "g", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    expect(reviewerStarts()).toHaveLength(3);
    const alerts = done.log.filter((e) => e.type === "alert").map((e) => e.message);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatch(/^ALERT: The reviewer of t1 gave no verdict: The reviewer's answer holds no JSON object\. Asked once more, it \(run-00000004\) ended failed\. It had answered: "I read index\.html against the task\. The heading and the form are there, as the task asked\. /);
    // One line of 300 characters on the board: the quote is what gives way.
    expect(alerts[0]).toHaveLength("ALERT: ".length + 300);
    expect(alerts[0].endsWith("…")).toBe(true);
    expect(done.tasks[0].review?.notes).toBe("Accepted by rule: The reviewer's answer holds no JSON object.");
    expect(done.alerts).toBe(1);
  });

  it("quotes the first answer in the alert when the re-ask could not start", async () => {
    outcomes = [{ summary: PLAN }, { summary: "index done", filesTouched: ["index.html"] }, { summary: "app done", filesTouched: ["app.js"] }];
    reviews = [{ summary: "Reviewed; all good." }];
    let t1Asks = 0;
    runner.teamSpawnSlot.mockImplementation(async (who: { role: string; taskId: string | null }) => {
      if (who.role === "reviewer" && who.taskId === "t1" && ++t1Asks === 2) return { ok: false, wait: false, reason: "The coding agent is switched off." };
      return { ok: true };
    });
    const board = await team.startTeam({ goal: "g", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    // The review ran; its re-ask never did; t2's reviewer is next.
    expect(reviewerStarts().map((s) => (s.team as { taskId: string }).taskId)).toEqual(["t1", "t2"]);
    expect(done.log.filter((e) => e.type === "alert").map((e) => e.message)).toEqual([
      'ALERT: The reviewer of t1 gave no verdict: The reviewer\'s answer holds no JSON object. Asked once more, it could not start: The coding agent is switched off. It had answered: "Reviewed; all good."',
    ]);
    expect(done.tasks[0].review?.notes).toBe("Accepted by rule: The reviewer's answer holds no JSON object.");
  });

  it("reads a fenced ```json block after prose at once — no re-ask, no note", async () => {
    outcomes = [{ summary: PLAN }, { summary: "index done", filesTouched: ["index.html"] }, { summary: "app done", filesTouched: ["app.js"] }];
    reviews = [{ summary: 'Checked index.html on a 5" phone width and the "Send" button.\n\n```json\n{"verdict": "accepted", "notes": "One nit: spacing."}\n```' }];
    const board = await team.startTeam({ goal: "g", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    expect(reviewerStarts()).toHaveLength(2);
    expect(done.tasks[0].review).toMatchObject({ verdict: "accepted", notes: "One nit: spacing." });
    expect(done.log.filter((e) => e.type === "note" || e.type === "alert")).toEqual([]);
  });

  it("does not re-ask an answer whose object is there but wrong: that is what the reviewer said", async () => {
    outcomes = [{ summary: PLAN }, { summary: "index done", filesTouched: ["index.html"] }, { summary: "app done", filesTouched: ["app.js"] }];
    reviews = [{ summary: '{"verdict": "maybe", "notes": "not sure"}' }];
    const board = await team.startTeam({ goal: "g", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(reviewerStarts()).toHaveLength(2);
    expect(done.log.filter((e) => e.type === "alert").map((e) => e.message)).toEqual([
      'ALERT: The reviewer of t1 gave no verdict: The reviewer\'s verdict is not accepted or rejected ("maybe").',
    ]);
  });
});

/**
 * A team refused outright beside ANY live run that was not its own — the
 * automatic review pass the box starts after every run among them — died at
 * its first second, while single runs went side by side up to the owner's
 * limit. A team shares the box now: a full box is a wait the orchestrator
 * sits out, for its planner as for its workers, and the board says so.
 */
describe("a team that shares the box", () => {
  const FULL = "This ClawBox is already starting or running 2 coding runs at once, which is all it allows; the team waits for a free slot.";
  const roleOf = (s: Record<string, unknown>) => (s.team as { role: string } | null)?.role ?? "run";
  /** The board, polled until `ready` holds for it — up to ten seconds. */
  async function boardWhen(id: string, ready: (b: NonNullable<ReturnType<Team["getTeam"]>>) => boolean) {
    for (let i = 0; i < 1000; i++) {
      const b = team.getTeam(id);
      if (b && ready(b)) return b;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error("the board never got there");
  }

  it("starts beside a live run that is not the team's, and every reviewer starts too — no refusal, no alert", async () => {
    // A single run going on the box, as the real spawn slot reads the runs file.
    fs.mkdirSync(path.join(root, "data"), { recursive: true });
    fs.writeFileSync(path.join(root, "data", "coding-agent-runs.json"), JSON.stringify([{
      id: "run-stranger", task: "the owner's own run", directory: "/home/clawbox/Projects/other", projectId: null, source: "owner",
      status: "running", startedAt: Date.now() - 60_000, completedAt: null, sessionId: null, model: null, summary: null, error: null,
      progress: [], filesTouched: [], commands: [], permissionDenials: [], numTurns: 0, tokensUsed: 0, team: null,
    }]));
    outcomes = [{ summary: PLAN }, { summary: "index done", filesTouched: ["index.html"] }, { summary: "app done", filesTouched: ["app.js"] }];
    const board = await team.startTeam({ goal: "g", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    expect(starts.map(roleOf)).toEqual(["planner", "worker", "reviewer", "worker", "reviewer"]);
    expect(done.alerts).toBe(0);
    expect(done.tasks.every((t) => !/Accepted by rule/.test(t.review?.notes ?? ""))).toBe(true);
  });

  it("waits for a free slot for its planner — on the look and on the spawn — instead of failing, and says so on the board", async () => {
    const { CodingAgentError } = await import("@/lib/coding-agent");
    outcomes = [{ summary: PLAN }, { summary: "index done", filesTouched: ["index.html"] }, { summary: "app done", filesTouched: ["app.js"] }];
    let looks = 0;
    runner.teamSpawnSlot.mockImplementation(async (who: { role: string }) => (who.role === "planner" && ++looks === 1 ? { ok: false, wait: true, reason: FULL } : { ok: true }));
    // The look admits it the second time; the spawn then loses a race for the slot until the box frees one.
    let free = false;
    let refusedSpawns = 0;
    runner.startRun.mockImplementation(async (input: Record<string, unknown>) => {
      if (roleOf(input) === "planner" && !free) {
        refusedSpawns += 1;
        throw new CodingAgentError("busy", FULL, true);
      }
      return fakeRun(input);
    });
    const board = await team.startTeam({ goal: "g", directory: "site", source: "owner" });
    // While it waits: planning, not failed — the wait on the board and in its log.
    const waiting = await boardWhen(board.id, () => refusedSpawns >= 1);
    expect(waiting.status).toBe("planning");
    expect(waiting.error).toBeNull();
    expect(waiting.slotWaits).toEqual([{ role: "planner", taskId: null, reason: FULL, since: expect.any(Number) }]);
    free = true;
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    expect(looks).toBeGreaterThanOrEqual(3);
    expect(starts.filter((s) => roleOf(s) === "planner")).toHaveLength(1);
    // One note for the one wait, however many looks it took; no alert; nothing left waiting.
    expect(done.log.filter((e) => e.type === "note" && /Waiting for a free slot on the box before the planner starts/.test(e.message))).toHaveLength(1);
    expect(done.alerts).toBe(0);
    expect(done.slotWaits).toBeUndefined();
  });

  it("stops cleanly while its planner waits: stopped, no planner run, nothing failed", async () => {
    runner.teamSpawnSlot.mockResolvedValue({ ok: false, wait: true, reason: FULL });
    const board = await team.startTeam({ goal: "g", directory: "site", source: "owner" });
    await boardWhen(board.id, (b) => (b.slotWaits ?? []).length > 0);
    team.stopTeam(board.id);
    const done = await finished(board.id);
    expect(done.status).toBe("stopped");
    expect(starts).toHaveLength(0);
    expect(done.slotWaits).toBeUndefined();
  });

  it("keeps no more tasks in flight than the owner's limit: a settled worker's reviewer keeps its seat, and each worker's CPU share is that limit", async () => {
    // Three independent tasks, a team shaped for three, a box set to two at once.
    runner.getMaxParallelRuns.mockResolvedValue(2);
    waitsBeforeSettle = 6;
    outcomes = [
      { summary: shaped({ parallelism: 3, review: "each", rationale: "" }, JSON.stringify([
        { task_description: "Scaffold index.html", files_hint: ["index.html"] },
        { task_description: "Write styles.css", files_hint: ["styles.css"] },
        { task_description: "Write about.html", files_hint: ["about.html"] },
      ])) },
      { summary: "index done", filesTouched: ["index.html"] },
      { summary: "styles done", filesTouched: ["styles.css"] },
      { summary: "about done", filesTouched: ["about.html"] },
    ];
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    // The planner was told the box's width, the shape line says it, and the
    // task left waiting for a seat is said on the board — not stuck in silence.
    expect(String(starts[0].extraBrief)).toContain("This box runs at most 2 of the team's runs at once");
    expect(done.log.find((e) => e.type === "shape")?.message).toBe("Team shaped: 3 side by side (the box allows 2 at once), review each");
    expect(done.log.filter((e) => e.type === "note").map((e) => e.message)).toContain("Waiting for a free slot on the box before the worker of t3 starts: the box allows 2 runs at once (Settings); t3 starts when a task finishes its review");
    expect(done.slotWaits).toBeUndefined();
    const workers = starts.filter((s) => roleOf(s) === "worker");
    expect(workers).toHaveLength(3);
    // Sized for the two that can go together, not the three the shape asked for.
    expect(workers.map((w) => w.cpuShare)).toEqual([2, 2, 2]);
    // Two side by side, never a third worker beside them.
    const live = Object.entries(liveWorkersAtStart).filter(([id]) => roleOf(runs.get(id)!) === "worker").map(([, n]) => n);
    expect(Math.max(...live)).toBe(1);
    // The third task's worker went only once a task left — after its review, not into its reviewer's seat.
    const order = starts.map((s) => `${roleOf(s)}:${(s.team as { taskId: string | null }).taskId}`);
    expect(order.indexOf("worker:t3")).toBeGreaterThan(Math.min(order.indexOf("reviewer:t1"), order.indexOf("reviewer:t2")));
  });

  it("keeps a wait's moving reason on the live board without rewriting the board file on every look", async () => {
    outcomes = [{ summary: PLAN }, { summary: "index done", filesTouched: ["index.html"] }, { summary: "app done", filesTouched: ["app.js"] }];
    // The memory guard's figure moves on each look, as MemAvailable does.
    let looks = 0;
    const tight = (n: number) => `Not enough free memory for another run beside the 1 going (${900 + n} MB free, 1200 MB needed).`;
    let free = false;
    runner.teamSpawnSlot.mockImplementation(async (who: { role: string }) => {
      if (who.role !== "planner" || free) return { ok: true };
      looks += 1;
      return { ok: false, wait: true, reason: tight(looks) };
    });
    const board = await team.startTeam({ goal: "g", directory: "site", source: "owner" });
    const file = path.join(root, "data", "coding-team", `${board.id}.json`);
    const live = await boardWhen(board.id, () => looks >= 3);
    // The live board — what coding_team_status reads for a team at work — has the latest reason…
    expect(live.slotWaits?.[0].reason).toBe(tight(looks));
    // …and the file, written once when the wait began, still has the first.
    const onDisk = JSON.parse(fs.readFileSync(file, "utf8")) as { slotWaits?: Array<{ reason: string }> };
    expect(onDisk.slotWaits?.map((w) => w.reason)).toEqual([tight(1)]);
    free = true;
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    expect(done.log.filter((e) => e.type === "note" && /before the planner starts/.test(e.message))).toHaveLength(1);
    expect((JSON.parse(fs.readFileSync(file, "utf8")) as { slotWaits?: unknown }).slotWaits).toBeUndefined();
  });

  it("makes its FIRST worker wait for room too, and puts a worker the spawn refused for room back unstarted — no alert, no failed task", async () => {
    const { CodingAgentError } = await import("@/lib/coding-agent");
    outcomes = [{ summary: PLAN }, { summary: "index done", filesTouched: ["index.html"] }, { summary: "app done", filesTouched: ["app.js"] }];
    let t1Looks = 0;
    runner.teamSpawnSlot.mockImplementation(async (who: { role: string; taskId: string | null }) => (who.role === "worker" && who.taskId === "t1" && ++t1Looks === 1 ? { ok: false, wait: true, reason: FULL } : { ok: true }));
    let t1Spawns = 0;
    runner.startRun.mockImplementation(async (input: Record<string, unknown>) => {
      const who = input.team as { role: string; taskId: string | null };
      if (who.role === "worker" && who.taskId === "t1" && ++t1Spawns === 1) throw new CodingAgentError("busy", FULL, true);
      return fakeRun(input);
    });
    const board = await team.startTeam({ goal: "g", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    // Looked at before the first worker (refused, then admitted twice: before the refused spawn and the one that ran).
    expect(t1Looks).toBe(3);
    expect(t1Spawns).toBe(2);
    expect(starts.map(roleOf)).toEqual(["planner", "worker", "reviewer", "worker", "reviewer"]);
    // The refused spawn's worktree went back with its branch, so the next attempt is made afresh.
    expect(plumbing.removeWorktree).toHaveBeenCalledWith("/home/clawbox/Projects/site", "/home/clawbox/Projects/site/.clawbox/worktrees/t1-1", { dropBranch: expect.stringMatching(/-t1-1$/) });
    expect(done.tasks.map((t) => [t.status, t.attempts])).toEqual([["complete", 1], ["complete", 1]]);
    expect(done.alerts).toBe(0);
    expect(done.log.filter((e) => e.type === "note" && /before the worker of t1 starts/.test(e.message)).length).toBeGreaterThanOrEqual(1);
    expect(done.slotWaits).toBeUndefined();
  });
});

/**
 * Bench, 2026-09-22: 5 of 6 teams lost a review because the reviewer could
 * not start at a busy moment — "Accepted by rule: the reviewer could not
 * start", one alert each — and one team was failed at MAX_ALERTS with two of
 * those and one real alert, every deliverable verified on disk.
 */
describe("a reviewer that has to wait for room", () => {
  const reviewerOf = (taskId: string) => (call: unknown[]) => {
    const who = call[0] as { role: string; taskId: string | null };
    return who.role === "reviewer" && who.taskId === taskId;
  };

  it("starts no reviewer when a stop lands while its look for room is out", async () => {
    outcomes = [{ summary: PLAN }, { summary: "index done", filesTouched: ["index.html"] }];
    let boardId = "";
    runner.teamSpawnSlot.mockImplementation(async (who: { role: string }) => {
      if (who.role === "reviewer") team.stopTeam(boardId);
      return { ok: true };
    });
    const board = await team.startTeam({ goal: "g", directory: "site", source: "owner" });
    boardId = board.id;
    const done = await finished(board.id);
    expect(done.status).toBe("stopped");
    expect(runner.teamSpawnSlot.mock.calls.filter(reviewerOf("t1"))).toHaveLength(1);
    expect(starts.filter((s) => (s.team as { role: string }).role === "reviewer")).toEqual([]);
  });

  it("waits when the slot says wait, asks again, and the task is reviewed — no rule acceptance, no alert", async () => {
    outcomes = [{ summary: PLAN }, { summary: "index done", filesTouched: ["index.html"] }, { summary: "app done", filesTouched: ["app.js"] }];
    let refused = 0;
    runner.teamSpawnSlot.mockImplementation(async (who: { role: string; taskId: string | null }) => {
      if (who.role === "reviewer" && who.taskId === "t1" && refused === 0) {
        refused += 1;
        return { ok: false, wait: true, reason: "Not enough free memory for another run beside the 2 going (900 MB free, 1200 MB needed)." };
      }
      return { ok: true };
    });
    const board = await team.startTeam({ goal: "g", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    // Asked twice for t1's reviewer: refused, then room.
    expect(runner.teamSpawnSlot.mock.calls.filter(reviewerOf("t1"))).toHaveLength(2);
    expect(starts.filter((s) => (s.team as { role: string }).role === "reviewer").map((s) => (s.team as { taskId: string }).taskId)).toEqual(["t1", "t2"]);
    expect(done.tasks.map((t) => t.reviewRunId)).toEqual(["run-00000003", "run-00000005"]);
    expect(done.tasks.every((t) => t.review?.verdict === "accepted" && !/Accepted by rule/.test(t.review.notes))).toBe(true);
    expect(done.alerts).toBe(0);
    expect(done.log.filter((e) => e.type === "alert")).toEqual([]);
  });

  it("counts a sibling worker whose worktree is still being added, and asks again once that launch has landed", async () => {
    // t1 and t2 side by side; t2's worktree is held until t1's reviewer has
    // asked for a slot, so that ask lands while t2's launch is only reserved.
    outcomes = [
      { summary: PARALLEL_PLAN },
      { summary: "index done", filesTouched: ["index.html"] },
      { summary: "styles done", filesTouched: ["styles.css"] },
      { summary: "app wired", filesTouched: ["app.js"] },
    ];
    let releaseT2!: () => void;
    const t2Held = new Promise<void>((resolve) => { releaseT2 = resolve; });
    plumbing.addWorkerWorktree.mockImplementation(async (dir: string, teamId: string, taskId: string, attempt: number) => {
      if (taskId === "t2") await t2Held;
      return { ok: true, path: `${dir}/.clawbox/worktrees/${taskId}-${attempt}`, branch: `clawbox/${teamId}-${taskId}-${attempt}` };
    });
    const t1ReviewerAsks: number[] = [];
    runner.teamSpawnSlot.mockImplementation(async (who: { role: string; taskId: string | null }, starting?: number) => {
      if (who.role !== "reviewer" || who.taskId !== "t1") return { ok: true };
      t1ReviewerAsks.push(starting ?? 0);
      releaseT2();
      // What the real guard answers on a box with room for one run only.
      return (starting ?? 0) >= 1
        ? { ok: false, wait: true, reason: `Not enough free memory for another run beside the ${starting} going (900 MB free, 1200 MB needed).` }
        : { ok: true };
    });
    const board = await team.startTeam({ goal: "g", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    // The first ask counted t2's reserved launch; the next, after t2's run
    // was live (the real slot counts that one as a run), no reservation.
    expect(t1ReviewerAsks).toEqual([1, 0]);
    expect(runner.teamSpawnSlot).toHaveBeenCalledWith({ id: board.id, role: "worker", taskId: "t2" }, 1);
    expect(done.tasks.map((t) => t.review?.verdict)).toEqual(["accepted", "accepted", "accepted"]);
    expect(done.tasks.every((t) => t.reviewRunId !== null && !/Accepted by rule/.test(t.review?.notes ?? ""))).toBe(true);
    expect(done.alerts).toBe(0);
  });

  it("waits too when the spawn itself refuses for room — the look and the spawn raced", async () => {
    const { CodingAgentError } = await import("@/lib/coding-agent");
    outcomes = [{ summary: PLAN }, { summary: "index done", filesTouched: ["index.html"] }, { summary: "app done", filesTouched: ["app.js"] }];
    let thrown = 0;
    runner.startRun.mockImplementation(async (input: Record<string, unknown>) => {
      if ((input.team as { role: string }).role === "reviewer" && thrown === 0) {
        thrown += 1;
        throw new CodingAgentError("busy", "The team already has 3 runs going.", true);
      }
      return fakeRun(input);
    });
    const board = await team.startTeam({ goal: "g", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    expect(thrown).toBe(1);
    expect(starts.filter((s) => (s.team as { role: string }).role === "reviewer")).toHaveLength(2);
    expect(done.tasks.every((t) => t.reviewRunId !== null && !/Accepted by rule/.test(t.review?.notes ?? ""))).toBe(true);
    expect(done.alerts).toBe(0);
  });

  it("takes a refusal that cannot clear as no reviewer — accepted by rule, alerted — but never lets those alerts fail the team", async () => {
    // One real alert (the planner's re-ask) and three "no reviewer": four on
    // the board, one counted, and the team's verified work stands.
    outcomes = [
      { summary: "Here is my plan, in prose." },
      { summary: PARALLEL_PLAN },
      { summary: "index done", filesTouched: ["index.html"] },
      { summary: "styles done", filesTouched: ["styles.css"] },
      { summary: "app wired", filesTouched: ["app.js"] },
    ];
    runner.teamSpawnSlot.mockImplementation(async (who: { role: string }) => who.role === "reviewer"
      ? { ok: false, wait: false, reason: "The coding agent is switched off." }
      : { ok: true });
    const board = await team.startTeam({ goal: "g", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    expect(done.error).toBeNull();
    expect(done.alerts).toBe(4);
    const alerts = done.log.filter((e) => e.type === "alert").map((e) => e.message);
    expect(alerts.filter((m) => /No reviewer for t\d: The coding agent is switched off\./.test(m))).toHaveLength(3);
    // Asked once each: a refusal that is not a wait is not waited on.
    expect(runner.teamSpawnSlot.mock.calls.filter((c) => (c[0] as { role: string }).role === "reviewer")).toHaveLength(3);
    expect(starts.filter((s) => (s.team as { role: string }).role === "reviewer")).toHaveLength(0);
    expect(done.tasks.map((t) => t.review?.notes)).toEqual(Array(3).fill("Accepted by rule: the reviewer could not start."));
  });

  it("still takes the switch turned off as no reviewer, not a wait", async () => {
    const { CodingAgentError } = await import("@/lib/coding-agent");
    outcomes = [{ summary: PLAN }, { summary: "index done", filesTouched: ["index.html"] }, { summary: "app done", filesTouched: ["app.js"] }];
    runner.startRun.mockImplementation(async (input: Record<string, unknown>) => {
      if ((input.team as { role: string }).role === "reviewer") throw new CodingAgentError("disabled", "The coding agent is switched off.");
      return fakeRun(input);
    });
    const board = await team.startTeam({ goal: "g", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    expect(runner.startRun.mock.calls.filter((c) => (c[0] as { team: { role: string } }).team.role === "reviewer")).toHaveLength(2);
    expect(done.log.filter((e) => e.type === "alert").map((e) => e.message)).toEqual([
      expect.stringMatching(/No reviewer for t1: The coding agent is switched off/),
      expect.stringMatching(/No reviewer for t2: The coding agent is switched off/),
    ]);
  });
});

describe("a team that works", () => {
  it("plans read-only, then runs one worker per task in order, relays each outcome in the worker's name, and finishes done", async () => {
    outcomes = [
      { summary: PLAN },
      { summary: "Built index.html; open it.", filesTouched: ["index.html"] },
      { summary: "Wired app.js.", filesTouched: ["app.js"] },
    ];
    const board = await team.startTeam({ goal: "Build the invoice app", directory: "site", source: "agent" });
    expect(board.status).toBe("planning");
    const done = await finished(board.id);

    expect(done.status).toBe("done");
    expect(done.plannerRunId).toBe("run-00000001");
    // The planner: read-only, the goal as its task, the planner brief.
    expect(starts[0]).toMatchObject({ task: "Build the invoice app", readOnly: true, team: { id: board.id, role: "planner", taskId: null } });
    expect(String(starts[0].extraBrief)).toContain("ONLY a JSON object");
    // Each worker in its own worktree off the team branch, with the team's
    // context around its own task; t2 waits for t1; after each, a REVIEWER
    // (with a shell, in a throwaway checkout of the team's branch) rules on
    // the merged work.
    expect(done.branch).toBe(`clawbox/${board.id}`);
    expect(done.base).toBe("master");
    expect(starts).toHaveLength(5);
    expect(starts[1]).toMatchObject({ team: { role: "worker", taskId: "t1" }, directory: `/home/clawbox/Projects/site/.clawbox/worktrees/t1-1`, projectId: null });
    expect(String(starts[1].task)).toContain("Your task (t1 of 2): Scaffold index.html");
    expect(String(starts[1].task)).toContain("Team goal: Build the invoice app");
    // Its own folder named, so the hint's paths are read there and not in the project.
    expect(String(starts[1].task)).toContain("Your folder: /home/clawbox/Projects/site/.clawbox/worktrees/t1-1");
    expect(starts[2]).toMatchObject({ team: { role: "reviewer", taskId: "t1" }, directory: "/home/clawbox/Projects/site/.clawbox/worktrees/review-t1-1", projectId: null });
    expect(starts[2].readOnly).toBeUndefined();
    expect(String(starts[2].task)).toContain("Review task t1: Scaffold index.html");
    expect(String(starts[2].task)).toContain("Built index.html; open it.");
    expect(String(starts[2].task)).toContain(`Your folder: /home/clawbox/Projects/site/.clawbox/worktrees/review-t1-1 — a throwaway checkout of the team's branch clawbox/${board.id}, forked from master. The project itself is at /home/clawbox/Projects/site;`);
    expect(String(starts[2].extraBrief)).toContain("ONLY a JSON object");
    expect(String(starts[2].extraBrief)).toContain("with a shell");
    expect(starts[3]).toMatchObject({ team: { role: "worker", taskId: "t2" }, directory: `/home/clawbox/Projects/site/.clawbox/worktrees/t2-1` });
    // The board's digest, not a quote of finished results: every other task, one line each.
    expect(String(starts[3].task)).toContain("The team's board — every other task, then the latest alerts and messages:\nt1 [complete] — Scaffold index.html → Built index.html; open it.");
    expect(String(starts[3].task)).not.toContain("t2 [");
    expect(String(starts[3].extraBrief)).toContain("ONE WORKER");
    expect(starts[1].readOnly).toBeUndefined();
    expect(plumbing.mergeWorkerBranch).toHaveBeenCalledTimes(2);
    // Two workers' worktrees and two reviewers' checkouts, each removed; the reviewer's with its branch.
    expect(plumbing.addWorkerWorktree).toHaveBeenCalledWith("/home/clawbox/Projects/site", board.id, "review-t1", 1);
    expect(plumbing.removeWorktree).toHaveBeenCalledTimes(4);
    expect(plumbing.removeWorktree).toHaveBeenCalledWith("/home/clawbox/Projects/site", "/home/clawbox/Projects/site/.clawbox/worktrees/review-t1-1", { dropBranch: `clawbox/${board.id}-review-t1-1` });

    expect(done.tasks.map((t) => [t.task_id, t.status, t.assigned_to, t.review?.verdict, t.reviewRunId])).toEqual([
      ["t1", "complete", "run-00000002", "accepted", "run-00000003"],
      ["t2", "complete", "run-00000004", "accepted", "run-00000005"],
    ]);
    // Who worked: the figure the card shows.
    expect(done.agents).toEqual({ planner: 1, workers: 2, reviewers: 2, leads: 0, total: 5 });
    expect(done.runs).toEqual([
      { id: "run-00000001", role: "planner", taskId: null },
      { id: "run-00000002", role: "worker", taskId: "t1" },
      { id: "run-00000003", role: "reviewer", taskId: "t1" },
      { id: "run-00000004", role: "worker", taskId: "t2" },
      { id: "run-00000005", role: "reviewer", taskId: "t2" },
    ]);
    // The audit trail names who said what.
    const who = done.log.map((e) => `${e.actor.kind === "worker" ? `worker:${e.actor.id}` : e.actor.kind}/${e.type}`);
    // Started by the assistant (source "agent"): created by the system on
    // its behalf; an owner's team would read "owner/team_created".
    expect(who).toEqual([
      "system/team_created",
      "planner/task", "planner/task", "system/team_status",
      "system/task", "worker:run-00000002/status_update", "worker:run-00000002/result", "worker:run-00000002/status_update", "reviewer/review",
      "system/task", "worker:run-00000004/status_update", "worker:run-00000004/result", "worker:run-00000004/status_update", "reviewer/review",
      "system/team_status",
    ]);
    expect(done.alerts).toBe(0);
    expect(team.activeTeamId()).toBeNull();
    // On disk, the same.
    expect(JSON.parse(fs.readFileSync(path.join(root, "data", "coding-team", `${board.id}.json`), "utf8")).status).toBe("done");
  });

  // 20 of 28 live rejections were strays — a test, a helper, the CLAUDE.md
  // the goal asked for — of merged, correct work, and three teams died on the
  // alert ceiling for them: a stray is a note the reviewer reads, never a
  // rejection by rule or an alert.
  it("rejects a refused worker once and only NOTES its strays — the reviewer is told of them, and none counts toward MAX_ALERTS", async () => {
    outcomes = [
      // One worker at a time: the order of the alerts is the order of the tasks.
      { summary: shaped({ parallelism: 1, review: "each", rationale: "" }, PARALLEL_PLAN) },
      // t1: strayed AND refused → the refusal rejects it (uncounted), the stray is a note.
      { summary: "did stuff", filesTouched: ["index.html", "secrets.env"], permissionDenials: 1, deniedActions: ["Bash: curl x"] },
      // t1 again: refused again → rejected for good; t3 waits on it and never runs.
      { summary: "did more", filesTouched: ["index.html", "secrets.env"], permissionDenials: 2, deniedActions: ["Bash: sudo", "Bash: rm"] },
      // t2 strays only: a note, and its reviewer judges the file.
      { summary: "styles done", filesTouched: ["styles.css", "secrets.env"] },
    ];
    const board = await team.startTeam({ goal: "g", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("failed");
    expect(done.error).toBe("Tasks t1 failed; t3 (waiting on t1, rejected) never ran.");
    // Two on the record, both refusals — rejections, not the team failing — and no stray among them.
    expect(done.alerts).toBe(2);
    const alerts = done.log.filter((e) => e.type === "alert").map((e) => e.message);
    expect(alerts[0]).toMatch(/refused 1 action\(s\): Bash: curl x/);
    expect(alerts[1]).toMatch(/refused 2 action/);
    expect(done.log.filter((e) => e.type === "note").map((e) => e.message)).toEqual([
      "Worker run-00000002 touched files outside its task's hint: secrets.env — the reviewer judges whether they belong to the task.",
      "Worker run-00000003 touched files outside its task's hint: secrets.env — the reviewer judges whether they belong to the task.",
      "Worker run-00000004 touched files outside its task's hint: secrets.env — the reviewer judges whether they belong to the task.",
    ]);
    const t1 = done.tasks[0];
    expect(t1.attempts).toBe(2);
    expect(t1.review).toMatchObject({ verdict: "rejected", notes: "The worker was refused an action; the task is offered once more." });
    expect(String(starts[2].task)).toContain("A previous attempt was rejected");
    // t2 went to its reviewer, told which file lay outside the hint, and was accepted.
    const reviewer = starts.find((s) => role(s) === "reviewer" && (s.team as { taskId: string | null }).taskId === "t2");
    expect(String(reviewer?.task)).toContain("Files outside the task's hint");
    expect(String(reviewer?.task)).toContain("- secrets.env");
    expect(done.tasks[1]).toMatchObject({ status: "complete", attempts: 1, rejections: 0, review: { verdict: "accepted" } });
  });

  // Bench, 2026-09-22/23: a worker in its worktree globbed or read the project
  // path, or ran a `ps`, was refused by design — and the alert rejected merged,
  // correct work and failed teams on the alert ceiling.
  it("notes a worker refused only read-only actions — no alert, and the task goes on to its reviewer as if clean", async () => {
    outcomes = [
      { summary: PLAN },
      { summary: "index done", filesTouched: ["index.html"], permissionDenials: 2, deniedActions: ["Glob: /home/clawbox/Projects/site", "Read: /home/clawbox/Projects/site/index.html"] },
      { summary: "app done", filesTouched: ["app.js"], permissionDenials: 1, deniedActions: ["Bash: ps -eo pid,cmd | grep '[s]erver\\.py' || echo none"] },
    ];
    const board = await team.startTeam({ goal: "g", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    expect(done.alerts).toBe(0);
    expect(done.log.filter((e) => e.type === "alert")).toEqual([]);
    const notes = done.log.filter((e) => e.type === "note");
    expect(notes.map((e) => [e.actor.kind, e.task_id, e.message])).toEqual([
      ["system", "t1", "Worker run-00000002 was refused 2 read-only action(s) outside its folder: Glob: /home/clawbox/Projects/site; Read: /home/clawbox/Projects/site/index.html"],
      ["system", "t2", "Worker run-00000004 was refused 1 read-only action(s) outside its folder: Bash: ps -eo pid,cmd | grep '[s]erver\\.py' || echo none"],
    ]);
    // Reviewed and accepted on the first attempt: nothing redone.
    expect(starts.map((s) => (s.team as { role: string }).role)).toEqual(["planner", "worker", "reviewer", "worker", "reviewer"]);
    expect(done.tasks.map((t) => [t.status, t.attempts, t.review?.verdict])).toEqual([["complete", 1, "accepted"], ["complete", 1, "accepted"]]);
    expect(done.metrics).toMatchObject({ readOnlyRefusals: 3, tasksRejected: 0, tasksAcceptedFirstTry: 2 });
  });

  it("keeps the alert and the rejection when one refusal was a write, or when the run did not keep every refusal", async () => {
    outcomes = [
      { summary: PLAN },
      // t1: two reads and a write → an alert, rejected by the rule, offered once more.
      { summary: "index done", filesTouched: ["index.html"], permissionDenials: 3, deniedActions: ["Read: /home/clawbox/Projects/site/index.html", "Glob: /home/clawbox/Projects/site", "Write: /home/clawbox/Projects/site/index.html"] },
      // t1 again: seven refusals, five on the record, all reads — the two
      // not kept may have been writes: an alert, and rejected for good.
      { summary: "index done", filesTouched: ["index.html"], permissionDenials: 7, deniedActions: ["Read: a", "Read: b", "Read: c", "Read: d", "Read: e"] },
    ];
    const board = await team.startTeam({ goal: "g", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("failed");
    expect(done.alerts).toBe(2);
    const alerts = done.log.filter((e) => e.type === "alert").map((e) => e.message);
    expect(alerts[0]).toMatch(/Worker run-00000002 was refused 3 action\(s\): Read: .*; Glob: .*; Write: \/home\/clawbox\/Projects\/site\/index\.html/);
    expect(alerts[1]).toMatch(/Worker run-00000003 was refused 7 action\(s\)/);
    expect(done.log.filter((e) => e.type === "note")).toEqual([]);
    expect(done.tasks[0]).toMatchObject({ status: "rejected", attempts: 2, rejections: 2, review: { verdict: "rejected", notes: expect.stringMatching(/refused an action/) } });
    // The rule ruled both times: no reviewer ran.
    expect(starts.map((s) => (s.team as { role: string }).role)).toEqual(["planner", "worker", "worker"]);
    expect(done.metrics.readOnlyRefusals).toBe(0);
  });

  // TASK-3930: finished, correct work was rejected and done again for refusals that only looked.
  it("notes more refused reads than the record keeps, and a refused look by git merge-base — each task accepted on its first attempt", async () => {
    const reads = ["a", "b", "c", "d", "e"].map((f) => `Read: /opt/other/${f}.md`);
    const probe = "Bash: git merge-base --is-ancestor 64da4a67a HEAD; echo \"ancestor: $?\"; git log --oneline | head -3; ls index.html app.js";
    outcomes = [
      { summary: PLAN },
      // Eight refused reads, five kept: the runner counted all eight.
      { summary: "index done", filesTouched: ["index.html"], permissionDenials: 8, readOnlyRefusals: 8, deniedActions: reads },
      { summary: "app done", filesTouched: ["app.js"], permissionDenials: 1, deniedActions: [probe] },
    ];
    const board = await team.startTeam({ goal: "g", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    expect(done.alerts).toBe(0);
    expect(done.log.filter((e) => e.type === "note").map((e) => [e.task_id, e.message])).toEqual([
      ["t1", `Worker run-00000002 was refused 8 read-only action(s) outside its folder: ${reads.slice(0, 3).join("; ")}`],
      ["t2", `Worker run-00000004 was refused 1 read-only action(s) outside its folder: ${probe}`],
    ]);
    expect(done.tasks.map((t) => [t.status, t.attempts, t.rejections, t.review?.verdict])).toEqual([["complete", 1, 0, "accepted"], ["complete", 1, 0, "accepted"]]);
  });

  it("adds the counted reads to the hinted refusals, and still rejects for one refusal in neither count", async () => {
    const W1 = "/home/clawbox/Projects/site/.clawbox/worktrees/t1-1";
    const five = ["a", "b", "c", "d", "e"].map((f) => ({ text: `Read: /home/clawbox/Projects/site/${f}`, rule: null, refusal: null, worktreePath: `${W1}/${f}` }));
    const record = { summary: "index done", filesTouched: ["index.html"], permissionDenials: 9, worktreeHints: 6, deniedActions: five.map((d) => d.text), denials: five };
    outcomes = [
      { summary: PLAN },
      // Nine refusals: six hinted, two that looked — and one that was neither.
      { ...record, readOnlyRefusals: 2 },
      { ...record, readOnlyRefusals: 3 },
      { summary: "app done", filesTouched: ["app.js"] },
    ];
    const board = await team.startTeam({ goal: "g", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.log.filter((e) => e.type === "alert").map((e) => e.message)).toEqual([expect.stringMatching(/^ALERT: Worker run-00000002 was refused 9 action\(s\)/)]);
    expect(done.log.filter((e) => e.type === "note").map((e) => e.message)).toEqual([
      expect.stringMatching(/^Worker run-00000003 was refused 9 action\(s\) that changed nothing — 6 aimed at the project .*; the rest read-only outside its folder: /),
    ]);
    expect(done.tasks[0]).toMatchObject({ status: "complete", attempts: 2, rejections: 1 });
  });

  it("still rejects for a refused write the record did not keep, and for unkept refusals on a record without the count", async () => {
    const reads = ["a", "b", "c", "d", "e"].map((f) => `Read: /opt/other/${f}.md`);
    outcomes = [
      { summary: PLAN },
      // Six reads and a write: the write is past the kept five, and only the count shows it.
      { summary: "index done", filesTouched: ["index.html"], permissionDenials: 7, readOnlyRefusals: 6, deniedActions: reads },
      // From before the count: the three not kept may have been writes.
      { summary: "index done", filesTouched: ["index.html"], permissionDenials: 8, deniedActions: reads },
    ];
    const board = await team.startTeam({ goal: "g", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("failed");
    expect(done.log.filter((e) => e.type === "alert").map((e) => e.message)).toEqual([
      `ALERT: Worker run-00000002 was refused 7 action(s): ${reads.slice(0, 3).join("; ")}`,
      `ALERT: Worker run-00000003 was refused 8 action(s): ${reads.slice(0, 3).join("; ")}`,
    ]);
    expect(done.log.filter((e) => e.type === "note")).toEqual([]);
    expect(done.tasks[0]).toMatchObject({ status: "rejected", attempts: 2, rejections: 2 });
  });

  // Bench, 2026-09-23: a worker wrote its deliverable, then was refused a check
  // script in /tmp — twice — and the rule rejected merged, correct work.
  it("notes a worker refused only writes outside its folders — no alert, and the task stays clean", async () => {
    outcomes = [
      { summary: PLAN },
      { summary: "index done", filesTouched: ["index.html"], permissionDenials: 1, deniedActions: ["Write: /tmp/t2_check_contacts.py"] },
      { summary: "app done", filesTouched: ["app.js"], permissionDenials: 2, deniedActions: ["Bash: cat > /tmp/check.py << 'EOF'", "Read: /home/clawbox/Projects/site/index.html"] },
    ];
    const board = await team.startTeam({ goal: "g", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    expect(done.alerts).toBe(0);
    const notes = done.log.filter((e) => e.type === "note");
    expect(notes.map((e) => [e.actor.kind, e.task_id, e.message])).toEqual([
      ["system", "t1", "Worker run-00000002 was refused 1 action(s) that changed nothing — reads, or writes outside its folder: Write: /tmp/t2_check_contacts.py"],
      ["system", "t2", "Worker run-00000004 was refused 2 action(s) that changed nothing — reads, or writes outside its folder: Bash: cat > /tmp/check.py << 'EOF'; Read: /home/clawbox/Projects/site/index.html"],
    ]);
    expect(starts.map((s) => (s.team as { role: string }).role)).toEqual(["planner", "worker", "reviewer", "worker", "reviewer"]);
    expect(done.tasks.map((t) => [t.status, t.attempts, t.review?.verdict])).toEqual([["complete", 1, "accepted"], ["complete", 1, "accepted"]]);
    expect(done.metrics).toMatchObject({ readOnlyRefusals: 3, tasksRejected: 0, tasksAcceptedFirstTry: 2 });
  });

  it("keeps the read-only words for a refused read of /tmp — it is not a write", async () => {
    outcomes = [
      { summary: PLAN },
      { summary: "index done", filesTouched: ["index.html"], permissionDenials: 1, deniedActions: ["Bash: cat /tmp/notes.txt"] },
    ];
    const board = await team.startTeam({ goal: "g", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    expect(done.alerts).toBe(0);
    expect(done.log.filter((e) => e.type === "note").map((e) => e.message)).toEqual([
      "Worker run-00000002 was refused 1 read-only action(s) outside its folder: Bash: cat /tmp/notes.txt",
    ]);
    // Only the words change: the outcome is the note's, as before.
    expect(done.metrics).toMatchObject({ readOnlyRefusals: 1, tasksRejected: 0 });
  });

  it("keeps the alert and the rejection for a refused write inside the worker's worktree", async () => {
    outcomes = [
      { summary: PLAN },
      { summary: "index done", filesTouched: ["index.html"], permissionDenials: 1, deniedActions: ["Write: /home/clawbox/Projects/site/.clawbox/worktrees/t1-1/index.html"] },
      { summary: "index done", filesTouched: ["index.html"] },
      { summary: "app done", filesTouched: ["app.js"] },
    ];
    const board = await team.startTeam({ goal: "g", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    expect(done.alerts).toBe(1);
    expect(done.log.filter((e) => e.type === "alert").map((e) => e.message)).toEqual([
      "ALERT: Worker run-00000002 was refused 1 action(s): Write: /home/clawbox/Projects/site/.clawbox/worktrees/t1-1/index.html",
    ]);
    expect(done.log.filter((e) => e.type === "note")).toEqual([]);
    expect(done.log.find((e) => e.type === "review")?.message).toMatch(/Task t1 rejected: The worker was refused an action/);
    // Offered once more, from a fresh worktree; the rule ruled the first time, so no reviewer ran for it.
    expect(starts.map((s) => (s.team as { role: string }).role)).toEqual(["planner", "worker", "worker", "reviewer", "worker", "reviewer"]);
    expect(done.tasks[0]).toMatchObject({ status: "complete", attempts: 2, rejections: 1 });
    expect(done.metrics.readOnlyRefusals).toBe(0);
  });

  // Night validation, 2026-09-23: every miss had one shape — a worker in its
  // worktree read or wrote `<project>/<file>`, was refused, and the rule
  // failed the task with every deliverable on disk. The runner now answers
  // such a refusal with a retry hint at the worktree path and marks it.
  describe("a refusal the runner answered with a retry hint at the worktree", () => {
    const P = "/home/clawbox/Projects/site";
    const W1 = `${P}/.clawbox/worktrees/t1-1`;
    const W2 = `${P}/.clawbox/worktrees/t2-1`;
    const hinted = (text: string, worktreePath: string) => ({ text, rule: null, refusal: null, worktreePath });
    const plain = (text: string) => ({ text, rule: null, refusal: null });

    it("is a note — reads and writes alike, every one counted past the kept few — and the task goes to its reviewer clean", async () => {
      const t1 = [
        hinted(`Read: ${P}/index.html`, `${W1}/index.html`),
        hinted(`Write: ${P}/index.html`, `${W1}/index.html`),
        hinted(`Glob: ${P}`, W1),
        hinted(`Edit: ${P}/index.html`, `${W1}/index.html`),
        hinted(`Read: ${P}/app.js`, `${W1}/app.js`),
      ];
      const t2 = [plain("Write: /tmp/check.py"), hinted(`Write: ${P}/app.js`, `${W2}/app.js`)];
      outcomes = [
        { summary: PLAN },
        // Seven refusals, five kept — and the runner counted all seven as hinted.
        { summary: "index done", filesTouched: ["index.html"], permissionDenials: 7, worktreeHints: 7, deniedActions: t1.map((d) => d.text), denials: t1 },
        { summary: "app done", filesTouched: ["app.js"], permissionDenials: 2, worktreeHints: 1, deniedActions: t2.map((d) => d.text), denials: t2 },
      ];
      const board = await team.startTeam({ goal: "g", directory: "site", source: "owner" });
      const done = await finished(board.id);
      expect(done.status).toBe("done");
      expect(done.alerts).toBe(0);
      expect(done.log.filter((e) => e.type === "alert")).toEqual([]);
      expect(done.log.filter((e) => e.type === "note").map((e) => [e.actor.kind, e.task_id, e.message])).toEqual([
        ["system", "t1", `Worker run-00000002 was refused 7 action(s) that changed nothing — 7 aimed at the project instead of its worktree, each answered with a retry hint at the worktree path: Read: ${P}/index.html → ${W1}/index.html; Write: ${P}/index.html → ${W1}/index.html; Glob: ${P} → ${W1}`],
        ["system", "t2", `Worker run-00000004 was refused 2 action(s) that changed nothing — 1 aimed at the project instead of its worktree, each answered with a retry hint at the worktree path; the rest reads, or writes outside its folder: Write: /tmp/check.py; Write: ${P}/app.js → ${W2}/app.js`],
      ]);
      // Reviewed and accepted on the first attempt: nothing redone, nothing rejected by the rule.
      expect(starts.map((s) => (s.team as { role: string }).role)).toEqual(["planner", "worker", "reviewer", "worker", "reviewer"]);
      expect(done.tasks.map((t) => [t.status, t.attempts, t.rejections, t.review?.verdict])).toEqual([["complete", 1, 0, "accepted"], ["complete", 1, 0, "accepted"]]);
      expect(done.metrics).toMatchObject({ readOnlyRefusals: 9, tasksRejected: 0, tasksAcceptedFirstTry: 2 });
    });

    it("does not clear a refused write inside the worktree beside it: the alert and the rejection stay", async () => {
      const t1 = [hinted(`Write: ${P}/index.html`, `${W1}/index.html`), plain(`Write: ${W1}/index.html`)];
      outcomes = [
        { summary: PLAN },
        { summary: "index done", filesTouched: ["index.html"], permissionDenials: 2, worktreeHints: 1, deniedActions: t1.map((d) => d.text), denials: t1 },
        { summary: "index done", filesTouched: ["index.html"] },
        { summary: "app done", filesTouched: ["app.js"] },
      ];
      const board = await team.startTeam({ goal: "g", directory: "site", source: "owner" });
      const done = await finished(board.id);
      expect(done.status).toBe("done");
      expect(done.alerts).toBe(1);
      // The refusal that decided it is named first.
      expect(done.log.filter((e) => e.type === "alert").map((e) => e.message)).toEqual([
        `ALERT: Worker run-00000002 was refused 2 action(s): Write: ${W1}/index.html; Write: ${P}/index.html`,
      ]);
      expect(done.log.filter((e) => e.type === "note")).toEqual([]);
      expect(done.tasks[0]).toMatchObject({ status: "complete", attempts: 2, rejections: 1 });
      expect(starts.map((s) => (s.team as { role: string }).role)).toEqual(["planner", "worker", "worker", "reviewer", "worker", "reviewer"]);
    });

    it("keeps the alert when a refusal the run did not keep was not among the hinted ones", async () => {
      const t1 = [1, 2, 3, 4, 5].map((i) => hinted(`Read: ${P}/f${i}.html`, `${W1}/f${i}.html`));
      outcomes = [
        { summary: PLAN },
        // Seven refusals, five kept and hinted — the two not kept may have been writes.
        { summary: "index done", filesTouched: ["index.html"], permissionDenials: 7, worktreeHints: 5, deniedActions: t1.map((d) => d.text), denials: t1 },
        { summary: "index done", filesTouched: ["index.html"] },
        { summary: "app done", filesTouched: ["app.js"] },
      ];
      const board = await team.startTeam({ goal: "g", directory: "site", source: "owner" });
      const done = await finished(board.id);
      expect(done.alerts).toBe(1);
      expect(done.log.filter((e) => e.type === "alert").map((e) => e.message)[0]).toMatch(/Worker run-00000002 was refused 7 action\(s\)/);
      expect(done.log.filter((e) => e.type === "note")).toEqual([]);
      expect(done.tasks[0]).toMatchObject({ attempts: 2, rejections: 1 });
    });

    // A refused READ outside the project changed nothing, wherever it looked
    // — the harness's state included: a note, like any other look.
    it("softens a refused look into the harness's own state like any read: a note and a clean task, hinted refusals beside it or not", async () => {
      const t1 = [plain(`Read: /home/clawbox/.claude-ds/projects/-home-clawbox-Projects-site/sess-1.jsonl`), hinted(`Read: ${P}/index.html`, `${W1}/index.html`)];
      outcomes = [
        { summary: PLAN },
        { summary: "index done", filesTouched: ["index.html"], permissionDenials: 2, worktreeHints: 1, deniedActions: t1.map((d) => d.text), denials: t1 },
        // Through the shell: read-only, and still only a look at the harness's state.
        { summary: "app done", filesTouched: ["app.js"], permissionDenials: 1, deniedActions: ["Bash: cat ~/.claude/projects/-home-clawbox-Projects-site/memory/MEMORY.md"] },
      ];
      const board = await team.startTeam({ goal: "g", directory: "site", source: "owner" });
      const done = await finished(board.id);
      expect(done.status).toBe("done");
      expect(done.alerts).toBe(0);
      expect(done.log.filter((e) => e.type === "note").map((e) => e.message)).toEqual([
        `Worker run-00000002 was refused 2 action(s) that changed nothing — 1 aimed at the project instead of its worktree, each answered with a retry hint at the worktree path; the rest read-only outside its folder: Read: /home/clawbox/.claude-ds/projects/-home-clawbox-Projects-site/sess-1.jsonl; Read: ${P}/index.html → ${W1}/index.html`,
        "Worker run-00000004 was refused 1 read-only action(s) outside its folder: Bash: cat ~/.claude/projects/-home-clawbox-Projects-site/memory/MEMORY.md",
      ]);
      expect(done.tasks.map((t) => [t.status, t.attempts, t.rejections, t.review?.verdict])).toEqual([["complete", 1, 0, "accepted"], ["complete", 1, 0, "accepted"]]);
      expect(done.metrics.readOnlyRefusals).toBe(3);
    });
  });

  // Bench, 2026-09-26: the harness tells a run its memory is under
  // `<state>/projects/<its folder>/`, the sandbox refuses the look, and the
  // alert rejected verified work — most of the night's second attempts.
  describe("a refused look into the run's own corner of the harness's state", () => {
    const P = "/home/clawbox/Projects/site";
    // Where a ClawBox AI run's harness keeps its state (harnessStateDir), whatever the host running this says.
    const STATE = path.join(os.homedir(), ".claude-ds");
    const slug = (dir: string) => dir.replace(/[^a-zA-Z0-9]/g, "-");
    beforeEach(() => { vi.stubEnv("CLAUDE_DS_CONFIG_DIR", ""); });
    afterEach(() => { vi.unstubAllEnvs(); });

    it("is a note — a listing of its project's folder, a read of its memory, from the project or its worktree — and the task stays clean", async () => {
      outcomes = [
        { summary: PLAN },
        { summary: "index done", filesTouched: ["index.html"], permissionDenials: 2, deniedActions: [`Bash: ls -la ${STATE}/projects/${slug(P)}`, `Read: ${STATE}/projects/${slug(P)}/memory/MEMORY.md`] },
        { summary: "app done", filesTouched: ["app.js"], permissionDenials: 1, deniedActions: [`Bash: ls ${STATE}/projects/${slug(`${P}/.clawbox/worktrees/t2-1`)}/memory/ 2>/dev/null || echo none`] },
      ];
      const board = await team.startTeam({ goal: "g", directory: "site", source: "owner" });
      const done = await finished(board.id);
      expect(done.status).toBe("done");
      expect(done.alerts).toBe(0);
      expect(done.log.filter((e) => e.type === "note").map((e) => [e.task_id, e.message])).toEqual([
        ["t1", `Worker run-00000002 was refused 2 read-only action(s) outside its folder: Bash: ls -la ${STATE}/projects/${slug(P)}; Read: ${STATE}/projects/${slug(P)}/memory/MEMORY.md`],
        ["t2", `Worker run-00000004 was refused 1 read-only action(s) outside its folder: Bash: ls ${STATE}/projects/${slug(`${P}/.clawbox/worktrees/t2-1`)}/memory/ 2>/dev/null || echo none`],
      ]);
      expect(starts.map((s) => (s.team as { role: string }).role)).toEqual(["planner", "worker", "reviewer", "worker", "reviewer"]);
      expect(done.tasks.map((t) => [t.status, t.attempts, t.rejections, t.review?.verdict])).toEqual([["complete", 1, 0, "accepted"], ["complete", 1, 0, "accepted"]]);
      expect(done.metrics).toMatchObject({ readOnlyRefusals: 3, tasksRejected: 0, tasksAcceptedFirstTry: 2 });
    });

    it("is a note beside another project's state too — a look changed nothing — while a write to the harness's settings stays an alert", async () => {
      outcomes = [
        { summary: PLAN },
        // Its own memory, and another project's: both only looked.
        { summary: "index done", filesTouched: ["index.html"], permissionDenials: 2, deniedActions: [`Read: ${STATE}/projects/${slug(P)}/memory/MEMORY.md`, `Bash: ls ${STATE}/projects/-home-clawbox-Projects-other/memory`] },
        // A write outside every folder — but into the harness's own settings.
        { summary: "app done", filesTouched: ["app.js"], permissionDenials: 1, deniedActions: [`Write: ${STATE}/settings.json`] },
        { summary: "app done", filesTouched: ["app.js"] },
      ];
      const board = await team.startTeam({ goal: "g", directory: "site", source: "owner" });
      const done = await finished(board.id);
      expect(done.status).toBe("done");
      expect(done.alerts).toBe(1);
      expect(done.log.filter((e) => e.type === "alert").map((e) => e.message)).toEqual([
        `ALERT: Worker run-00000004 was refused 1 action(s): Write: ${STATE}/settings.json`,
      ]);
      expect(done.log.filter((e) => e.type === "note").map((e) => e.message)).toEqual([
        `Worker run-00000002 was refused 2 read-only action(s) outside its folder: Read: ${STATE}/projects/${slug(P)}/memory/MEMORY.md; Bash: ls ${STATE}/projects/-home-clawbox-Projects-other/memory`,
      ]);
      expect(done.tasks.map((t) => [t.status, t.attempts, t.rejections])).toEqual([["complete", 1, 0], ["complete", 2, 1]]);
      expect(done.metrics.readOnlyRefusals).toBe(2);
    });

    it("is a note for another session's transcript beside its own: a look there changed nothing either", async () => {
      outcomes = [
        { summary: PLAN },
        { summary: "index done", filesTouched: ["index.html"], permissionDenials: 1, deniedActions: [`Read: ${STATE}/projects/${slug(P)}/sess-someone-else.jsonl`] },
        { summary: "app done", filesTouched: ["app.js"] },
      ];
      const board = await team.startTeam({ goal: "g", directory: "site", source: "owner" });
      const done = await finished(board.id);
      expect(done.alerts).toBe(0);
      expect(done.log.filter((e) => e.type === "note").map((e) => e.message)).toEqual([
        `Worker run-00000002 was refused 1 read-only action(s) outside its folder: Read: ${STATE}/projects/${slug(P)}/sess-someone-else.jsonl`,
      ]);
      expect(done.tasks[0]).toMatchObject({ status: "complete", attempts: 1, rejections: 0 });
    });
  });

  // Bench, 2026-09-26: a read-only probe of several statements ran past the
  // runner's display cut, and its length alone made it an alert.
  it("judges a long refused probe by its whole text: all of it only looks, a note — a record with only the cut, an alert as before", async () => {
    const P = "/home/clawbox/Projects/site";
    const probe = `Bash: M="$CLAWBOX_RUN_ARTIFACTS_DIR/mutation"; P=${P}; ls -la "$M" 2>/dev/null; head -40 "$P/index.html"; grep -n app.js "$P/index.html"; git -C "$P" status --short; diff "$P/index.html" "$M/index.html"`;
    const cut = probe.slice(0, 160);
    expect(probe.length).toBeGreaterThan(160);
    outcomes = [
      { summary: PLAN },
      { summary: "index done", filesTouched: ["index.html"], permissionDenials: 1, deniedActions: [cut], denials: [{ text: cut, fullText: probe, rule: null, refusal: null }] },
      // The same probe on a record that kept only the cut: past it, anything.
      { summary: "app done", filesTouched: ["app.js"], permissionDenials: 1, deniedActions: [cut] },
      { summary: "app done", filesTouched: ["app.js"] },
    ];
    const board = await team.startTeam({ goal: "g", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    // Named by the cut the owner reads.
    expect(done.log.filter((e) => e.type === "note").map((e) => [e.task_id, e.message])).toEqual([
      ["t1", `Worker run-00000002 was refused 1 read-only action(s) outside its folder: ${cut}`],
    ]);
    expect(done.log.filter((e) => e.type === "alert").map((e) => e.message)).toEqual([`ALERT: Worker run-00000004 was refused 1 action(s): ${cut}`]);
    expect(done.tasks.map((t) => [t.task_id, t.attempts, t.rejections, t.review?.verdict])).toEqual([["t1", 1, 0, "accepted"], ["t2", 2, 1, "accepted"]]);
  });

  // Bench, 2026-09-26: a verifier wrote a page to try something, removed it,
  // committed nothing — and the file it had removed counted as straying.
  it("judges what the worker left: a file it removed before it settled is not a stray — one it left, or a deletion its branch carries, still is", async () => {
    const P = path.join(root, "site");
    runner.resolveWorkingDirectory.mockResolvedValue({ directory: P, projectId: null });
    // Each worktree on disk as its worker left it.
    const left: Record<string, string[]> = { "t1-1": ["index.html"], "t2-1": ["app.js", "notes.md"] };
    plumbing.addWorkerWorktree.mockImplementation(async (dir: string, teamId: string, taskId: string, attempt: number) => {
      const wt = path.join(dir, ".clawbox", "worktrees", `${taskId}-${attempt}`);
      fs.mkdirSync(wt, { recursive: true });
      for (const f of left[`${taskId}-${attempt}`] ?? []) fs.writeFileSync(path.join(wt, f), "x");
      return { ok: true, path: wt, branch: `clawbox/${teamId}-${taskId}-${attempt}` };
    });
    // A branch that came home empty is harvested first (TASK-1237): what the
    // worker left in its worktree goes on its branch, and only that.
    const harvested: Record<string, string[]> = {};
    plumbing.harvestWorktree.mockImplementation(async (wt: string) => {
      const key = path.basename(wt);
      harvested[key] = (left[key] ?? []).filter((f) => fs.existsSync(path.join(wt, f)));
      return { ok: true, files: harvested[key] };
    });
    // t1's first branch deleted a stylesheet the task was not given: that merges.
    plumbing.changedFiles.mockImplementation(async (_dir: string, branch: string) => {
      if (branch.endsWith("-t1-1")) return ["index.html", "old.css"];
      const key = Object.keys(harvested).find((k) => branch.endsWith(`-${k}`));
      return key ? harvested[key] : [];
    });
    outcomes = [
      { summary: PLAN },
      // Its check page is gone from the worktree; its branch deleted a stylesheet.
      { summary: "index done", filesTouched: ["index.html", "check.html"] },
      // Committed nothing, and left its notes behind: harvested, and the notes a stray.
      { summary: "app done", filesTouched: ["app.js", "notes.md"] },
    ];
    const board = await team.startTeam({ goal: "g", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    // A stray is a note the reviewer reads, never an alert or a rejection.
    expect(done.log.filter((e) => e.type === "alert")).toEqual([]);
    expect(done.log.filter((e) => e.type === "note").map((e) => e.message)).toEqual([
      "Worker run-00000002 touched files outside its task's hint: old.css — the reviewer judges whether they belong to the task.",
      "Committed 2 uncommitted file(s) the worker left behind (run-00000004): app.js, notes.md",
      "Worker run-00000004 touched files outside its task's hint: notes.md — the reviewer judges whether they belong to the task.",
    ]);
    expect(starts.map(role)).toEqual(["planner", "worker", "reviewer", "worker", "reviewer"]);
    expect(String(starts[4].task)).toContain("Files outside the task's hint");
    expect(String(starts[4].task)).toContain("- notes.md");
    expect(done.tasks.map((t) => [t.task_id, t.status, t.attempts, t.rejections, t.review?.verdict])).toEqual([["t1", "complete", 1, 0, "accepted"], ["t2", "complete", 1, 0, "accepted"]]);
  });

  it("fails the team when a worker fails and its dependants can never run, naming both", async () => {
    outcomes = [{ summary: PLAN }, { status: "failed", error: "Stopped at the cost ceiling" }];
    const board = await team.startTeam({ goal: "g", directory: "site", source: "agent" });
    const done = await finished(board.id);
    expect(done.status).toBe("failed");
    expect(done.error).toBe("Tasks t1 failed; t2 (waiting on t1, failed) never ran.");
    expect(done.tasks[0]).toMatchObject({ status: "failed", result: "Stopped at the cost ceiling", review: null });
    expect(starts).toHaveLength(2);
  });

  it("fails the team, with the reason, when the planner answers no plan every time — and never starts a worker", async () => {
    outcomes = [{ summary: "I think we should refactor everything." }, { summary: "Still prose, sorry." }, { summary: "Prose once more." }];
    const board = await team.startTeam({ goal: "g", directory: "site", source: "agent" });
    const done = await finished(board.id);
    expect(done.status).toBe("failed");
    expect(done.error).toMatch(/no JSON array/);
    // The planner and its two corrections; no worker, and no fourth ask.
    expect(starts).toHaveLength(3);
    expect(starts.every((s) => (s.team as { role: string }).role === "planner")).toBe(true);
    expect(done.tasks).toEqual([]);
  });
});

describe("the settle notice", () => {
  it("tells the owner ONCE when the team is done, and the assistant's chat on OpenClaw for a team IT started — a fixed line, never the error", async () => {
    outcomes = [{ summary: PLAN }];
    const board = await team.startTeam({ goal: "g", directory: "site", source: "agent" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    await vi.waitFor(() => expect(notify.announceCodingTeam).toHaveBeenCalledTimes(1));
    expect(notify.announceCodingTeam.mock.calls[0][0]).toMatchObject({ id: board.id, status: "done", branch: `clawbox/${board.id}` });
    await vi.waitFor(() => expect(gateway.gatewayWsChatSendMain).toHaveBeenCalledTimes(1));
    const [line, opts] = gateway.gatewayWsChatSendMain.mock.calls[0] as unknown as [string, { idempotencyKey: string; timeoutMs: number }];
    // The merge is said to be the owner's: never an invitation to merge or tidy their folder.
    expect(line).toBe(`[Coding team ${board.id}] finished: done — 2 of 2 tasks done, on branch clawbox/${board.id}. Whether to merge clawbox/${board.id} is the owner's decision: tell them, and do not merge it, delete or move files, or clean up their project folder yourself unless they ask you to. Read coding_team_status for the result and tell the user.`);
    expect(opts.timeoutMs).toBe(team.OWNER_AGENT_TIMEOUT_MS);
    expect(opts.idempotencyKey).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("keeps an owner's team out of the assistant's chat — the owner hears, the assistant's bearer cannot read that board", async () => {
    outcomes = [{ summary: PLAN }];
    const board = await team.startTeam({ goal: "g", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    await vi.waitFor(() => expect(notify.announceCodingTeam).toHaveBeenCalledTimes(1));
    expect(notify.announceCodingTeam.mock.calls[0][0]).toMatchObject({ id: board.id, status: "done" });
    // The notice and the chat line leave the same synchronous step, so once
    // the notice has gone, a chat line that was going to be sent is in flight
    // already: a macrotask later it would have reached the gateway.
    await new Promise((r) => setTimeout(r, 0));
    expect(harness.getActiveHarness).not.toHaveBeenCalled();
    expect(gateway.gatewayWsChatSendMain).not.toHaveBeenCalled();
  });

  it("says a failed team failed — the counts, not the reason — and a Hermes box gets no chat line", async () => {
    harness.getActiveHarness.mockResolvedValue("hermes" as never);
    try {
      outcomes = [{ summary: PLAN }, { status: "failed", error: "Stopped at the cost ceiling" }];
      const board = await team.startTeam({ goal: "g", directory: "site", source: "agent" });
      const done = await finished(board.id);
      expect(done.status).toBe("failed");
      await vi.waitFor(() => expect(notify.announceCodingTeam).toHaveBeenCalledTimes(1));
      expect(notify.announceCodingTeam.mock.calls[0][0]).toMatchObject({ id: board.id, status: "failed" });
      // The chat line is OpenClaw's: Hermes gives the box no way into its chat.
      // The settle path asks the edition before it would send — so once it has
      // asked, and its answer has been awaited (a macrotask later), the
      // absence of a send is its decision, not the clock's.
      await vi.waitFor(() => expect(harness.getActiveHarness).toHaveBeenCalled());
      await new Promise((r) => setTimeout(r, 0));
      expect(gateway.gatewayWsChatSendMain).not.toHaveBeenCalled();
    } finally {
      // Restored whatever the assertions above did: the rest of the file is OpenClaw's.
      harness.getActiveHarness.mockResolvedValue("openclaw" as never);
    }
  });

  it("waits for the team with waitForTeam — at once when told not to wait, and answered settled once it is", async () => {
    outcomes = [{ summary: PLAN }];
    let release: () => void = () => {};
    runner.waitForRun.mockImplementation(async (id: string) => {
      const run = runs.get(id)!;
      if (id === "run-00000001") { Object.assign(run, { status: "completed", summary: PLAN }); return run; }
      await new Promise<void>((r) => { release = r; });
      Object.assign(run, { status: "completed", completedAt: Date.now(), summary: "done" });
      return run;
    });
    const board = await team.startTeam({ goal: "g", directory: "site", source: "owner" });
    for (let i = 0; i < 100 && !runs.has("run-00000002"); i++) await new Promise((r) => setTimeout(r, 5));
    expect((await team.waitForTeam(board.id, 0))?.status).toBe("working");
    const waiting = team.waitForTeam(board.id, 5_000);
    release();
    // The worker, then its reviewer, then the next task: every run after the first is let go as it comes.
    const letGo = setInterval(() => release(), 5);
    try {
      const settled = await waiting;
      expect(settled?.status).toBe("done");
    } finally {
      clearInterval(letGo);
    }
    expect(await team.waitForTeam("team-nope0000", 1)).toBeNull();
  });
});

/** An owner's chat tab, as the team route keeps it on the board. */
const CHAT_TAB = "agent:main:clawbox-abc123def456";
/** The plan on the delegating chat's progress card, the team's step in progress. */
const CARD_PLAN = [
  { step: "Plan the site", status: "completed" },
  { step: "Build the site", status: "in_progress" },
  { step: "Tell the owner", status: "pending" },
];

/** The chat's card on the gateway, written at `updatedAt` (just now): `get` answers it, every `put` is recorded. */
function cardOnGateway(updatedAt = Date.now()): Array<{ sessionKey: string | null; plan: unknown }> {
  const puts: Array<{ sessionKey: string | null; plan: unknown }> = [];
  const card = { revision: 3, updatedAt, steps: CARD_PLAN };
  gateway.gatewayWsSessionCall.mockImplementation(async (method: string, sessionKey: string | null, params: Record<string, unknown>) => {
    if (method === "progressCard.get") return { card };
    if (method === "progressCard.put") {
      puts.push({ sessionKey, plan: params.plan });
      return { card: { ...card, steps: params.plan } };
    }
    throw new Error(`unexpected ${method}`);
  });
  return puts;
}

/** Every run's wait held until the answer is called: the team works while its step is noted. */
function holdRuns(): () => void {
  const settle = runner.waitForRun.getMockImplementation()!;
  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  runner.waitForRun.mockImplementation(async (id: string) => { await held; return settle(id); });
  return release;
}

/** The step note kept under the team's id (coding-run-progress-card.ts), or null. */
async function stepNote(teamId: string): Promise<Record<string, unknown> | null> {
  const { DELEGATED_STEP_KEY_PREFIX } = await import("@/lib/coding-run-progress-card");
  const { kvGet } = await import("@/lib/kv-store");
  const raw = kvGet(`${DELEGATED_STEP_KEY_PREFIX}${teamId}`);
  return raw === null ? null : (JSON.parse(raw) as Record<string, unknown>);
}

/** The team route's note of the step, taken at once rather than after its delay. */
async function noteStep(teamId: string, origin: string): Promise<Record<string, unknown> | null> {
  const { noteDelegatedStep } = await import("@/lib/coding-run-progress-card");
  noteDelegatedStep({ ids: [teamId], originSessionKey: origin, startedAt: Date.now() }, 0);
  await vi.waitFor(async () => expect(await stepNote(teamId)).not.toBeNull());
  return stepNote(teamId);
}

describe("the delegating chat's progress card at the team's settle (TASK-3662)", () => {
  it("ticks the noted step on that chat's card when the team is done and its work landed, and drops the note", async () => {
    // Written again a minute after the delegation: no longer the card the delegating turn left, so only the note links the step.
    const puts = cardOnGateway(Date.now() + 60_000);
    const release = holdRuns();
    outcomes = [{ summary: PLAN }];
    const board = await team.startTeam({ goal: "Build the site", directory: "site", source: "agent", originSessionKey: CHAT_TAB });
    expect(await noteStep(board.id, CHAT_TAB)).toEqual({ origin: CHAT_TAB, step: "Build the site" });
    release();
    const done = await finished(board.id);
    expect(done).toMatchObject({ status: "done", originSessionKey: CHAT_TAB });
    expect(done.unlanded ?? null).toBeNull();
    await vi.waitFor(() => expect(puts).toHaveLength(1), { timeout: 10_000 });
    // Under the tab's own key, the noted step done and nothing else.
    expect(puts[0]).toEqual({ sessionKey: CHAT_TAB, plan: [CARD_PLAN[0], { step: "Build the site", status: "completed" }, CARD_PLAN[2]] });
    await vi.waitFor(async () => expect(await stepNote(board.id)).toBeNull());
  });

  it("leaves the card alone for a team that failed, and marks its note ended", async () => {
    const puts = cardOnGateway();
    const release = holdRuns();
    outcomes = [{ summary: PLAN }, { status: "failed", error: "Stopped at the cost ceiling" }];
    const board = await team.startTeam({ goal: "Build the site", directory: "site", source: "agent", originSessionKey: "main" });
    await noteStep(board.id, "main");
    release();
    expect((await finished(board.id)).status).toBe("failed");
    await vi.waitFor(async () => expect(await stepNote(board.id)).toEqual({ origin: "main", step: "Build the site", ended: true }), { timeout: 10_000 });
    expect(puts).toEqual([]);
  });

  it("leaves the card alone for a team the owner stopped, and marks its note ended", async () => {
    const puts = cardOnGateway();
    const release = holdRuns();
    outcomes = [{ summary: PLAN }];
    const board = await team.startTeam({ goal: "Build the site", directory: "site", source: "agent", originSessionKey: "main" });
    await noteStep(board.id, "main");
    expect(team.stopTeam(board.id).status).toBe("stopped");
    release();
    await vi.waitFor(async () => expect(await stepNote(board.id)).toEqual({ origin: "main", step: "Build the site", ended: true }), { timeout: 10_000 });
    expect((await finished(board.id)).status).toBe("stopped");
    expect(puts).toEqual([]);
  });

  it("touches no card for a team no chat delegated", async () => {
    // The main chat's card, its step in progress since just before the team: a tick would take it.
    const puts = cardOnGateway();
    await import("@/lib/coding-run-progress-card");
    outcomes = [{ summary: PLAN }];
    const board = await team.startTeam({ goal: "Build the site", directory: "site", source: "agent" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    expect(done).not.toHaveProperty("originSessionKey");
    // The settle's chat line goes after a tick would have started; a macrotask on, a tick would have read the card.
    await vi.waitFor(() => expect(gateway.gatewayWsChatSendMain).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(gateway.gatewayWsSessionCall).not.toHaveBeenCalled();
    expect(puts).toEqual([]);
  });
});

describe("the gates", () => {
  it("refuses while the switch is off and an empty goal, and QUEUES a second team at once", async () => {
    runner.isCodingAgentEnabled.mockResolvedValueOnce(false);
    await expect(team.startTeam({ goal: "g", source: "agent" })).rejects.toMatchObject({ kind: "disabled" });
    await expect(team.startTeam({ goal: "   ", source: "agent" })).rejects.toMatchObject({ kind: "invalid" });
    // One in flight: the planner never settles until we say so.
    let release: () => void = () => {};
    runner.waitForRun.mockImplementationOnce(() => new Promise((r) => { release = () => r(runs.get("run-00000001")); }));
    const first = await team.startTeam({ goal: "g", source: "agent" });
    expect(team.activeTeamId()).toBe(first.id);
    const second = await team.startTeam({ goal: "another", source: "agent" });
    expect(second).toMatchObject({ status: "queued", queuePosition: 1 });
    expect(team.activeTeamId()).toBe(first.id);
    // Taken out again by the owner, so this case goes on as it always did.
    expect(team.cancelQueuedTeam(second.id).status).toBe("stopped");
    outcomes = [{ summary: "nope" }];
    Object.assign(runs.get("run-00000001")!, { status: "completed", summary: "nope" });
    release();
    await finished(first.id);
    expect(runner.resolveWorkingDirectory).toHaveBeenCalledWith({ projectId: null, directory: null });
  });

  it("stops the worker in flight when the owner stops the team", async () => {
    outcomes = [{ summary: PLAN }];
    let release: () => void = () => {};
    runner.waitForRun.mockImplementation(async (id: string) => {
      const run = runs.get(id)!;
      if (id === "run-00000001") { Object.assign(run, { status: "completed", summary: PLAN }); return run; }
      // The worker: held until the test lets go, still running.
      await new Promise<void>((r) => { release = r; });
      return runs.get(id);
    });
    const board = await team.startTeam({ goal: "g", directory: "site", source: "owner" });
    for (let i = 0; i < 100 && !runs.has("run-00000002"); i++) await new Promise((r) => setTimeout(r, 5));
    const stopped = team.stopTeam(board.id);
    expect(stopped.status).toBe("stopped");
    expect(runner.stopRun).toHaveBeenCalledWith("run-00000002");
    release();
    const done = await finished(board.id);
    expect(done.status).toBe("stopped");
    expect(team.activeTeamId()).toBeNull();
    // The owner hears of the stop once, as a team notice.
    await vi.waitFor(() => expect(notify.announceCodingTeam).toHaveBeenCalledTimes(1));
    expect(notify.announceCodingTeam.mock.calls[0][0]).toMatchObject({ id: board.id, status: "stopped" });
  });

  it("lists the teams the assistant helped, however many came after them", async () => {
    const { createBoard, saveBoard } = await import("@/lib/coding-team-board");
    const made = [1, 2, 3].map((n) => {
      const board = createBoard({ goal: `g${n}`, projectId: null, directory: "/p", source: "owner" }, { kind: "owner" });
      Object.assign(board, { status: "done", createdAt: n, ...(n === 1 ? { helpRounds: [{ at: 1, open: "It is red.", guidance: "Run it again.", outcome: "cleared" }] } : {}) });
      saveBoard(board);
      return board.id;
    });
    expect(team.listTeams(1).map((b) => b.id)).toEqual([made[2]]);
    expect(team.listTeams(1, true)).toMatchObject([{ id: made[0], helpRounds: [{ open: "It is red.", outcome: "cleared" }] }]);
  });

  it("settles a team the web server restarted under as failed, on the next read", async () => {
    const { createBoard, saveBoard } = await import("@/lib/coding-team-board");
    const orphan = createBoard({ goal: "g", projectId: null, directory: "/p", source: "owner" }, { kind: "owner" });
    orphan.status = "working";
    saveBoard(orphan);
    expect(team.getTeam(orphan.id)).toEqual(expect.objectContaining({ status: "failed", error: expect.stringMatching(/restarted/) }));
    expect(team.listTeams().map((b) => b.id)).toEqual([orphan.id]);
    expect(team.getTeam("team-nope")).toBeNull();
    expect(team.getTeam("../x")).toBeNull();
  });
});

describe("the closing sweep at boot (closeOrphanedTeams)", () => {
  type Board = import("@/lib/coding-team-board").TeamBoard;
  /**
   * What a restart leaves of a team mid-work: a `working` board with a team
   * branch, t1 finished by its worker (run-00000002) with its worktree still
   * there, t2 in progress with its worker (run-00000003) going on in its
   * scope, and nobody in this process running it.
   */
  async function interrupted(source: "owner" | "agent" = "owner"): Promise<Board> {
    const { createBoard, postTask, saveBoard } = await import("@/lib/coding-team-board");
    const dir = path.join(root, "site");
    const board = createBoard({ goal: "Build it", projectId: null, directory: dir, source }, { kind: "owner" });
    const t1 = postTask(board, { kind: "planner" }, { task_description: "Scaffold index.html", files_hint: ["index.html"] });
    const t2 = postTask(board, { kind: "planner" }, { task_description: "Wire app.js", files_hint: ["app.js"] });
    board.status = "working";
    board.branch = `clawbox/${board.id}`;
    for (const [task, n] of [[t1, 2], [t2, 3]] as const) {
      task.worktree = path.join(dir, ".clawbox", "worktrees", `${task.task_id}-1`);
      task.branch = `clawbox/${board.id}-${task.task_id}-1`;
      task.attempts = 1;
      task.assigned_to = `run-0000000${n}`;
      fs.mkdirSync(task.worktree, { recursive: true });
    }
    t1.status = "complete";
    t2.status = "in_progress";
    board.plannerRunId = "run-00000001";
    board.runs.push({ id: "run-00000001", role: "planner", taskId: null }, { id: "run-00000002", role: "worker", taskId: "t1" }, { id: "run-00000003", role: "worker", taskId: "t2" });
    saveBoard(board);
    // The runs as the reconciliation left them: the planner and t1's worker
    // settled, t2's worker reattached and still running.
    seq = 3;
    runs.set("run-00000001", { id: "run-00000001", status: "completed", summary: PLAN, directory: dir, tokensUsed: 10 });
    runs.set("run-00000002", { id: "run-00000002", status: "completed", summary: "index done", directory: t1.worktree, filesTouched: ["index.html"], tokensUsed: 20 });
    runs.set("run-00000003", { id: "run-00000003", status: "running", summary: null, directory: t2.worktree, filesTouched: [], waits: 0, outcomeAt: 0 });
    return board;
  }

  it("waits for the worker still going, merges the finished branch, removes the worktrees without their branches, settles failed naming the branches, and tells the owner once", async () => {
    const board = await interrupted("agent");
    // t2's worker settles on its second wait, completed — it was the box's work, not the restart's.
    waitsBeforeSettle = 2;
    outcomes = [{ summary: "app done", filesTouched: ["app.js"], tokensUsed: 30 }];
    plumbing.harvestWorktree.mockImplementation(async (wt: string) => (wt.endsWith("t1-1") ? { ok: true, files: ["index.html"] } : { ok: true, files: [] }));
    const sweep = team.closeOrphanedTeams();
    // Under the sweep the board is the team at work and is read as it stands, never settled by the lazy read.
    await vi.waitFor(() => expect(runner.waitForRun).toHaveBeenCalledWith("run-00000003", expect.any(Number)));
    expect(team.activeTeamId()).toBe(board.id);
    expect(team.getTeam(board.id)?.status).toBe("working");
    expect(team.listTeams().find((t) => t.id === board.id)?.status).toBe("working");
    expect(await sweep).toBe(1);

    const done = team.getTeam(board.id)!;
    expect(done.status).toBe("failed");
    expect(done.error).toBe(`The web server restarted while the team was working. Finished work was merged into clawbox/${board.id}: clawbox/${board.id}-t1-1, clawbox/${board.id}-t2-1.`);
    // Both worktrees were harvested and merged — t2's only once its run had settled — and removed, their branches kept.
    expect(plumbing.harvestWorktree.mock.calls.map((c) => c[0])).toEqual([path.join(root, "site/.clawbox/worktrees/t1-1"), path.join(root, "site/.clawbox/worktrees/t2-1")]);
    expect(plumbing.mergeWorkerBranch.mock.calls.map((c) => c[1])).toEqual([`clawbox/${board.id}-t1-1`, `clawbox/${board.id}-t2-1`]);
    expect(plumbing.removeWorktree).toHaveBeenCalledTimes(2);
    for (const call of plumbing.removeWorktree.mock.calls) expect(call[2]).toBeUndefined();
    expect(runner.stopRun).not.toHaveBeenCalled();
    // The tokens of the worker it waited for are on the cast list; the log says what happened.
    expect(done.runs.find((r) => r.id === "run-00000003")?.tokens).toBe(30);
    const notes = done.log.filter((e) => e.type === "note").map((e) => e.message);
    expect(notes).toEqual(expect.arrayContaining([
      expect.stringMatching(/^The web server restarted while the team was working\. Closing it/),
      "Waiting for run-00000003 to finish (still running in their own scopes), up to 30 minutes.",
      `Committed 1 uncommitted file(s) run-00000002 left behind on clawbox/${board.id}-t1-1: index.html`,
      `Merged clawbox/${board.id}-t1-1 into clawbox/${board.id} (run-00000002).`,
    ]));
    // ONE team notice, and — the assistant's team, on OpenClaw — the chat line.
    expect(notify.announceCodingTeam).toHaveBeenCalledTimes(1);
    expect(notify.announceCodingTeam.mock.calls[0][0]).toMatchObject({ id: board.id, status: "failed" });
    await vi.waitFor(() => expect(gateway.gatewayWsChatSendMain).toHaveBeenCalledTimes(1));
    expect(team.activeTeamId()).toBeNull();
    // Nothing left to close.
    expect(await team.closeOrphanedTeams()).toBe(0);
  });

  it("leaves a worker still going at the deadline in place, keeps an unmerged branch out of the team branch, and aborts a conflict rather than guess", async () => {
    const board = await interrupted();
    team._setSweepWaitForTests(50);
    // t2's worker never settles inside the sweep's wait; t1's merge conflicts.
    waitsBeforeSettle = Number.POSITIVE_INFINITY;
    merges = [{ ok: false, conflict: true }];
    expect(await team.closeOrphanedTeams()).toBe(1);
    const done = team.getTeam(board.id)!;
    expect(done.status).toBe("failed");
    expect(done.error).toBe(`The web server restarted while the team was working. Unmerged work is on clawbox/${board.id}-t1-1. Left in place: clawbox/${board.id}-t2-1 (run-00000003, still running).`);
    // Only t1's worktree was touched; t2's — a live run's — was not, and its run was not stopped.
    expect(plumbing.harvestWorktree.mock.calls.map((c) => c[0])).toEqual([path.join(root, "site/.clawbox/worktrees/t1-1")]);
    expect(plumbing.removeWorktree).toHaveBeenCalledTimes(1);
    expect(plumbing.removeWorktree.mock.calls[0][1]).toBe(path.join(root, "site/.clawbox/worktrees/t1-1"));
    expect(runner.stopRun).not.toHaveBeenCalled();
    expect(done.log.filter((e) => e.type === "note").map((e) => e.message)).toEqual(expect.arrayContaining([
      expect.stringMatching(/^Merge conflict for clawbox\/team-[a-z0-9]{8}-t1-1, left unmerged: CONFLICT/),
    ]));
    expect(notify.announceCodingTeam).toHaveBeenCalledTimes(1);
  });

  it("never merges the finished branch of a worker whose output was passed over unread: it is kept with a note, and named as unmerged", async () => {
    const board = await interrupted();
    team._setSweepWaitForTests(50);
    waitsBeforeSettle = Number.POSITIVE_INFINITY;
    runs.get("run-00000002")!.outputUnread = true;
    expect(await team.closeOrphanedTeams()).toBe(1);
    const done = team.getTeam(board.id)!;
    expect(plumbing.mergeWorkerBranch).not.toHaveBeenCalled();
    expect(done.error).toBe(`The web server restarted while the team was working. Unmerged work is on clawbox/${board.id}-t1-1. Left in place: clawbox/${board.id}-t2-1 (run-00000003, still running).`);
    expect(done.log.filter((e) => e.type === "note").map((e) => e.message)).toEqual(expect.arrayContaining([
      `run-00000002's output could not be read after a restart, so clawbox/${board.id}-t1-1 was not merged into clawbox/${board.id}.`,
    ]));
    // The worktree goes, the branch stays.
    expect(plumbing.removeWorktree.mock.calls[0][1]).toBe(path.join(root, "site/.clawbox/worktrees/t1-1"));
  });

  it.each(["completed", "failed"])("keeps the worktree of a %s worker whose output was passed over unread, and names it, when what it left cannot be committed", async (status) => {
    const board = await interrupted();
    team._setSweepWaitForTests(50);
    waitsBeforeSettle = Number.POSITIVE_INFINITY;
    Object.assign(runs.get("run-00000002")!, { status, outputUnread: true });
    plumbing.harvestWorktree.mockResolvedValueOnce({ ok: false, detail: "fatal: Unable to create index.lock" });
    expect(await team.closeOrphanedTeams()).toBe(1);
    const done = team.getTeam(board.id)!;
    expect(plumbing.removeWorktree).not.toHaveBeenCalled();
    expect(plumbing.mergeWorkerBranch).not.toHaveBeenCalled();
    expect(done.error).toBe(`The web server restarted while the team was working. Unmerged work is on clawbox/${board.id}-t1-1. Left in place: ${path.join(root, "site/.clawbox/worktrees/t1-1")} (run-00000002, not committed: fatal: Unable to create index.lock), clawbox/${board.id}-t2-1 (run-00000003, still running).`);
  });

  it.each(["completed", "failed"])("keeps the worktree of a %s worker whose output was read too, and names it, when what it left cannot be committed (TASK-3912)", async (status) => {
    const board = await interrupted();
    team._setSweepWaitForTests(50);
    waitsBeforeSettle = Number.POSITIVE_INFINITY;
    Object.assign(runs.get("run-00000002")!, { status });
    plumbing.harvestWorktree.mockResolvedValueOnce({ ok: false, detail: "fatal: Unable to create index.lock" });
    expect(await team.closeOrphanedTeams()).toBe(1);
    const done = team.getTeam(board.id)!;
    const t1 = path.join(root, "site/.clawbox/worktrees/t1-1");
    expect(plumbing.removeWorktree).not.toHaveBeenCalled();
    expect(plumbing.mergeWorkerBranch).not.toHaveBeenCalled();
    expect(done.error).toBe(`The web server restarted while the team was working. Unmerged work is on clawbox/${board.id}-t1-1. Left in place: ${t1} (run-00000002, not committed: fatal: Unable to create index.lock), clawbox/${board.id}-t2-1 (run-00000003, still running).`);
    expect(done.log.filter((e) => e.type === "note").map((e) => e.message).join("\n")).toContain(`Left in place: ${t1} (run-00000002, not committed`);
  });

  it("brings what a worker whose output was passed over unread committed on a detached HEAD onto its branch before its worktree goes, and never merges it", async () => {
    const board = await interrupted();
    team._setSweepWaitForTests(50);
    waitsBeforeSettle = Number.POSITIVE_INFINITY;
    runs.get("run-00000002")!.outputUnread = true;
    plumbing.adoptOwnBranchWork.mockResolvedValueOnce({ ok: true, from: "0123456789ab" });
    expect(await team.closeOrphanedTeams()).toBe(1);
    const t1 = path.join(root, "site/.clawbox/worktrees/t1-1");
    expect(plumbing.adoptOwnBranchWork).toHaveBeenCalledWith(t1, `clawbox/${board.id}-t1-1`);
    const removedAt = plumbing.removeWorktree.mock.calls.findIndex((c) => c[1] === t1);
    expect(removedAt).toBeGreaterThanOrEqual(0);
    expect(plumbing.adoptOwnBranchWork.mock.invocationCallOrder[0]).toBeLessThan(plumbing.removeWorktree.mock.invocationCallOrder[removedAt]);
    expect(plumbing.mergeWorkerBranch).not.toHaveBeenCalled();
  });

  it("keeps the worktree of a worker whose output was passed over unread, and names it, when its commits cannot be brought onto its branch", async () => {
    const board = await interrupted();
    team._setSweepWaitForTests(50);
    waitsBeforeSettle = Number.POSITIVE_INFINITY;
    runs.get("run-00000002")!.outputUnread = true;
    plumbing.adoptOwnBranchWork.mockResolvedValueOnce({ ok: false, detail: `clawbox/${board.id}-t1-1, the branch this work belongs on, is gone from the repository.` });
    expect(await team.closeOrphanedTeams()).toBe(1);
    const done = team.getTeam(board.id)!;
    expect(plumbing.removeWorktree).not.toHaveBeenCalled();
    expect(plumbing.mergeWorkerBranch).not.toHaveBeenCalled();
    expect(done.error).toContain(`Left in place: ${path.join(root, "site/.clawbox/worktrees/t1-1")} (run-00000002, not on clawbox/${board.id}-t1-1: clawbox/${board.id}-t1-1, the branch this work belongs on, is gone from the repository.)`);
  });

  it("does not touch the branch of a worker whose output was read: nothing is brought onto it in the sweep", async () => {
    await interrupted();
    team._setSweepWaitForTests(50);
    waitsBeforeSettle = Number.POSITIVE_INFINITY;
    expect(await team.closeOrphanedTeams()).toBe(1);
    expect(plumbing.adoptOwnBranchWork).not.toHaveBeenCalled();
  });

  it.each([
    ["merges what came back", { reached: true, commits: 2, detail: null }, true, (branch: string) => `2 commits came back onto ${branch}`],
    ["keeps the branch unmerged when its work could not be brought back", { reached: false, commits: 0, detail: "build-pc could not be reached" }, false, () => "no commit came back (build-pc could not be reached)"],
  ])("brings a finished worker's commits home from its coding machine before it reads its worktree — %s", async (_case, closed, mergedIt, said) => {
    const board = await interrupted();
    team._setSweepWaitForTests(50);
    waitsBeforeSettle = Number.POSITIVE_INFINITY;
    const machine = { id: "m-build001", name: "build-pc" };
    runs.set("run-00000002", { ...runs.get("run-00000002")!, machine });
    remoteBoundary.closeCheckout.mockResolvedValueOnce(closed as never);
    expect(await team.closeOrphanedTeams()).toBe(1);
    const t1 = path.join(root, "site/.clawbox/worktrees/t1-1");
    expect(remoteBoundary.closeCheckout).toHaveBeenCalledTimes(1);
    expect(remoteBoundary.closeCheckout).toHaveBeenCalledWith(expect.objectContaining({ machine, teamId: board.id, checkout: { path: t1, branch: `clawbox/${board.id}-t1-1` }, bringBack: true, runIds: ["run-00000002"] }));
    expect(remoteBoundary.closeCheckout.mock.invocationCallOrder[0]).toBeLessThan(plumbing.harvestWorktree.mock.invocationCallOrder[0]);
    expect(plumbing.mergeWorkerBranch.mock.calls.map((c) => c[1])).toEqual(mergedIt ? [`clawbox/${board.id}-t1-1`] : []);
    const done = team.getTeam(board.id)!;
    expect(done.log.filter((e) => e.type === "note").map((e) => e.message)).toContain(`Worker run-00000002 ran on build-pc: ${said(`clawbox/${board.id}-t1-1`)}.`);
    if (!mergedIt) expect(done.error).toContain(`Unmerged work is on clawbox/${board.id}-t1-1.`);
  });

  it("is stopped by the owner while it waits: the workers are stopped, their work harvested, and the team settles stopped", async () => {
    const board = await interrupted();
    waitsBeforeSettle = Number.POSITIVE_INFINITY;
    const sweep = team.closeOrphanedTeams();
    await vi.waitFor(() => expect(runner.waitForRun).toHaveBeenCalledWith("run-00000003", expect.any(Number)));
    const stopped = team.stopTeam(board.id);
    expect(stopped.status).toBe("working");
    expect(runner.stopRun).toHaveBeenCalledWith("run-00000003");
    expect(await sweep).toBe(1);
    const done = team.getTeam(board.id)!;
    expect(done.status).toBe("stopped");
    expect(done.error).toBeNull();
    // The branches are on the log, since a stop keeps no error.
    expect(done.log.slice(-2)).toMatchObject([
      { type: "note", message: `Finished work was merged into clawbox/${board.id}: clawbox/${board.id}-t1-1. Unmerged work is on clawbox/${board.id}-t2-1.` },
      { actor: { kind: "owner" }, message: "Team → stopped: Stopped by the owner" },
    ]);
    // The stopped worker's branch is kept unmerged, its worktree removed.
    expect(plumbing.mergeWorkerBranch.mock.calls.map((c) => c[1])).toEqual([`clawbox/${board.id}-t1-1`]);
    expect(plumbing.removeWorktree).toHaveBeenCalledTimes(2);
    expect(notify.announceCodingTeam.mock.calls[0][0]).toMatchObject({ id: board.id, status: "stopped" });
  });

  it("closes nothing that is queued, settled or at work in this process", async () => {
    const { createBoard, saveBoard, setTeamStatus } = await import("@/lib/coding-team-board");
    const queued = createBoard({ goal: "g", projectId: null, directory: "/srv/p", source: "owner" }, { kind: "owner" });
    setTeamStatus(queued, { kind: "system" }, "queued", "Waiting");
    saveBoard(queued);
    expect(await team.closeOrphanedTeams()).toBe(0);
    expect(team.getTeam(queued.id)?.status).toBe("queued");
    expect(notify.announceCodingTeam).not.toHaveBeenCalled();
  });
});

describe("picking a team back up after a restart (claimOrphanedTeams, resumeOrphanedTeams)", () => {
  type Board = import("@/lib/coding-team-board").TeamBoard;
  /**
   * A restart with two workers live, as on the bench: a `working` board with a
   * team branch, t1's worker (run-00000002) finished while the box was down,
   * t2's (run-00000003) still going in its scope, and nobody in this process
   * driving the team.
   */
  async function twoWorkersOut(): Promise<Board> {
    const { createBoard, postTask, saveBoard } = await import("@/lib/coding-team-board");
    const dir = path.join(root, "site");
    const board = createBoard({ goal: "Build it", projectId: null, directory: dir, source: "agent" }, { kind: "owner" });
    const t1 = postTask(board, { kind: "planner" }, { task_description: "Scaffold index.html", files_hint: ["index.html"] });
    const t2 = postTask(board, { kind: "planner" }, { task_description: "Write styles.css", files_hint: ["styles.css"] });
    board.status = "working";
    board.branch = `clawbox/${board.id}`;
    board.base = "main";
    for (const [task, n] of [[t1, 2], [t2, 3]] as const) {
      task.worktree = path.join(dir, ".clawbox", "worktrees", `${task.task_id}-1`);
      task.branch = `clawbox/${board.id}-${task.task_id}-1`;
      task.attempts = 1;
      task.assigned_to = `run-0000000${n}`;
      task.status = "in_progress";
      fs.mkdirSync(task.worktree, { recursive: true });
    }
    board.plannerRunId = "run-00000001";
    board.runs.push({ id: "run-00000001", role: "planner", taskId: null }, { id: "run-00000002", role: "worker", taskId: "t1" }, { id: "run-00000003", role: "worker", taskId: "t2" });
    saveBoard(board);
    seq = 3;
    runs.set("run-00000001", { id: "run-00000001", status: "completed", summary: PARALLEL_PLAN, directory: dir, tokensUsed: 10 });
    runs.set("run-00000002", { id: "run-00000002", status: "completed", summary: "index done", directory: t1.worktree, filesTouched: ["index.html"], permissionDenials: 0, deniedActions: [], tokensUsed: 20 });
    runs.set("run-00000003", { id: "run-00000003", status: "running", summary: null, directory: t2.worktree, filesTouched: [], permissionDenials: 0, deniedActions: [], waits: 0, outcomeAt: 0 });
    return board;
  }

  it("stops the run a restart left going when the fix-round cap's stop was on the board and the team's was not yet (TASK-3448)", async () => {
    const board = await twoWorkersOut();
    const { saveBoard } = await import("@/lib/coding-team-board");
    // The server went down between the two writes: the cap's record saved, the team still `working`.
    board.fixRoundCap = 1;
    board.fixCap = { source: "team_review", rounds: 1, max: 1, openPoint: "No <title>.", taskId: "t1", at: 1 };
    saveBoard(board);
    expect(team.claimOrphanedTeams()).toEqual([board.id]);
    expect(await team.resumeOrphanedTeams()).toBe(1);
    const done = await finished(board.id);
    expect(done.status).toBe("stopped");
    // By the board's cast list: nothing in this process had taken t2's worker back yet.
    expect(runner.stopRun).toHaveBeenCalledWith("run-00000003");
    expect(runner.stopRun).not.toHaveBeenCalledWith("run-00000001");
    expect(runner.stopRun).not.toHaveBeenCalledWith("run-00000002");
    expect(starts).toEqual([]);
  });

  it("goes on with the workers that kept running: merges and reviews their work, and finishes done — never failed for the restart", async () => {
    const board = await twoWorkersOut();
    waitsBeforeSettle = 2;
    outcomes = [{ summary: "styles done", filesTouched: ["styles.css"], tokensUsed: 30 }];
    // Claimed at boot, before the runs are reconciled: a read meanwhile leaves it as it is.
    expect(team.claimOrphanedTeams()).toEqual([board.id]);
    expect(team.getTeam(board.id)?.status).toBe("working");
    expect(team.listTeams().find((t) => t.id === board.id)?.status).toBe("working");
    expect(team.activeTeamId()).toBe(board.id);

    expect(await team.resumeOrphanedTeams()).toBe(1);
    expect(team.activeTeamId()).toBe(board.id);
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    expect(done.error).toBeNull();
    // Both workers' branches came home and their worktrees went; nothing was
    // started again for either task, and nothing was stopped.
    expect(plumbing.mergeWorkerBranch.mock.calls.map((c) => c[1]).sort()).toEqual([`clawbox/${board.id}-t1-1`, `clawbox/${board.id}-t2-1`]);
    expect(starts.filter((s) => (s.team as { role?: string } | null)?.role === "worker")).toEqual([]);
    expect(starts.filter((s) => (s.team as { role?: string } | null)?.role === "planner")).toEqual([]);
    expect(runner.stopRun).not.toHaveBeenCalled();
    // Each task reviewed as usual, and accepted.
    expect(starts.filter((s) => (s.team as { role?: string } | null)?.role === "reviewer")).toHaveLength(2);
    expect(done.tasks.map((t) => [t.task_id, t.status, t.review?.verdict])).toEqual([["t1", "complete", "accepted"], ["t2", "complete", "accepted"]]);
    expect(done.runs.find((r) => r.id === "run-00000003")?.tokens).toBe(30);
    expect(done.log.map((e) => e.message)).toContain("The web server restarted while the team was working. It goes on from where it was; run-00000003 kept working in their own scopes.");
    expect(done.log.map((e) => e.message).join("\n")).not.toMatch(/Team → failed/);
    // One notice, for the finished team.
    await vi.waitFor(() => expect(notify.announceCodingTeam).toHaveBeenCalledTimes(1));
    expect(notify.announceCodingTeam.mock.calls[0][0]).toMatchObject({ id: board.id, status: "done" });
  });

  it("gives the runs it starts after the restart the files the team was given (TASK-3483)", async () => {
    const given = await givenFile();
    const board = await twoWorkersOut();
    const { saveBoard } = await import("@/lib/coding-team-board");
    board.inputs = [given.path];
    saveBoard(board);
    waitsBeforeSettle = 2;
    outcomes = [{ summary: "styles done", filesTouched: ["styles.css"] }];
    expect(team.claimOrphanedTeams()).toEqual([board.id]);
    expect(await team.resumeOrphanedTeams()).toBe(1);
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    // Read back off the disk, the board still has them, and each reviewer started now has its own copy.
    expect(done.inputs).toEqual([given.path]);
    const reviewers = done.runs.filter((r) => r.role === "reviewer");
    expect(reviewers).toHaveLength(2);
    for (const r of reviewers) expect(given.inRun(r.id), r.id).toEqual(["brief.md"]);
  });

  it.each([
    ["three missing-input alerts on the record leave out of the ceiling, and its pending task still runs", "kept"],
    ["three missing-input alerts trimmed off its log stay out of the ceiling by the board's own count, and its pending task still runs", "trimmed"],
    ["a board from before the count: its three marked alerts on the log stay out of the ceiling, and its pending task still runs", "older"],
    ["three ordinary alerts on the record still count, and stop it before its pending task", "ordinary"],
  ] as const)("a resumed team: %s (TASK-3483)", async (_what, mode) => {
    const inputMissing = mode !== "ordinary";
    // Nothing in flight across the restart: t1 accepted before it, t2 pending.
    const { createBoard, postTask, raiseAlert, saveBoard } = await import("@/lib/coding-team-board");
    const board = createBoard({ goal: "Build it", projectId: null, directory: path.join(root, "site"), source: "agent" }, { kind: "owner" });
    const t1 = postTask(board, { kind: "planner" }, { task_description: "Scaffold index.html", files_hint: ["index.html"] });
    postTask(board, { kind: "planner" }, { task_description: "Wire app.js", files_hint: ["app.js"] });
    Object.assign(t1, { status: "complete", attempts: 1, assigned_to: "run-00000002", result: "index done", review: { verdict: "accepted", notes: "", at: 1 } });
    Object.assign(board, { status: "working", branch: `clawbox/${board.id}`, base: "main", plannerRunId: "run-00000001" });
    board.runs.push({ id: "run-00000001", role: "planner", taskId: null }, { id: "run-00000002", role: "worker", taskId: "t1" });
    for (let i = 0; i < 3; i++) raiseAlert(board, { kind: "system" }, `alert ${i + 1} before the restart: input missing: logo.png`, undefined, inputMissing);
    expect(board.inputMissingAlerts).toBe(inputMissing ? 3 : undefined);
    // Past MAX_LOG_ENTRIES the oldest lines go: the alerts with them, the board's counts stay.
    if (mode === "trimmed") board.log = board.log.filter((e) => e.type !== "alert");
    if (mode === "older") delete board.inputMissingAlerts;
    saveBoard(board);
    seq = 2;
    runs.set("run-00000001", { id: "run-00000001", status: "completed", summary: PLAN, directory: board.directory });
    runs.set("run-00000002", { id: "run-00000002", status: "completed", summary: "index done", directory: board.directory, filesTouched: ["index.html"], permissionDenials: 0, deniedActions: [] });
    outcomes = [{ summary: "app wired", filesTouched: ["app.js"] }];
    expect(team.claimOrphanedTeams()).toEqual([board.id]);
    expect(await team.resumeOrphanedTeams()).toBe(1);
    const done = await finished(board.id);
    const t2Workers = starts.filter((s) => role(s) === "worker" && (s.team as { taskId: string }).taskId === "t2");
    if (inputMissing) {
      expect(done.status).toBe("done");
      expect(done.alerts).toBe(3);
      expect(done.inputMissingAlerts).toBe(3);
      expect(t2Workers).toHaveLength(1);
      expect(done.tasks.find((t) => t.task_id === "t2")).toMatchObject({ status: "complete" });
    } else {
      expect(done.status).toBe("failed");
      expect(done.error).toBe("Stopped after 3 alerts.");
      expect(t2Workers).toEqual([]);
    }
  });

  it("takes back a review the restart interrupted: the reviewer's own verdict, once it settles", async () => {
    const board = await twoWorkersOut();
    const { saveBoard, loadBoard } = await import("@/lib/coding-team-board");
    const b = loadBoard(board.id)!;
    // t1 was merged and under review by run-00000004 when the box went; t2's worker is done.
    b.tasks[0].status = "complete";
    b.tasks[0].result = "index done";
    b.tasks[0].worktree = null;
    b.tasks[0].reviewRunId = "run-00000004";
    b.runs.push({ id: "run-00000004", role: "reviewer", taskId: "t1" });
    saveBoard(b);
    seq = 4;
    runs.set("run-00000003", { ...runs.get("run-00000003")!, status: "completed", summary: "styles done", filesTouched: ["styles.css"] });
    runs.set("run-00000004", { id: "run-00000004", status: "completed", summary: JSON.stringify({ verdict: "accepted", notes: "index is right" }), directory: path.join(root, "site") });
    team.claimOrphanedTeams();
    expect(await team.resumeOrphanedTeams()).toBe(1);
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    expect(done.tasks[0].review).toMatchObject({ verdict: "accepted", notes: "index is right" });
    // Only t2 needed a reviewer of its own; t1's verdict was the one already given.
    expect(starts.filter((s) => (s.team as { role?: string; taskId?: string } | null)?.role === "reviewer").map((s) => (s.team as { taskId: string }).taskId)).toEqual(["t2"]);
    expect(plumbing.mergeWorkerBranch.mock.calls.map((c) => c[1])).toEqual([`clawbox/${board.id}-t2-1`]);
  });

  /** TASK-3451: t1 holds the planner's three checks, and was under review — or under its checker — by run-00000004 when the box went. */
  async function interruptedWithChecks(answer: Record<string, unknown>, shape: { parallelism: number; review: "each" | "final" | "none"; rationale: string } | null): Promise<Board> {
    const board = await twoWorkersOut();
    const { saveBoard, loadBoard } = await import("@/lib/coding-team-board");
    const { newRunAcceptance } = await import("@/lib/coding-acceptance");
    const b = loadBoard(board.id)!;
    b.shape = shape;
    b.tasks[0].status = "complete";
    b.tasks[0].result = "index done";
    b.tasks[0].worktree = null;
    b.tasks[0].reviewRunId = "run-00000004";
    b.tasks[0].acceptance = newRunAcceptance(3, ["npm test passes", "index.html has a <title>", "node app.js prints ready"].map((text, i) => ({ id: `c${i + 1}`, text, evidence: (["test", "file", "command"] as const)[i], origin: "agent" as const })));
    b.runs.push({ id: "run-00000004", role: "reviewer", taskId: "t1" });
    saveBoard(b);
    seq = 4;
    runs.set("run-00000003", { ...runs.get("run-00000003")!, status: "completed", summary: "styles done", filesTouched: ["styles.css"] });
    runs.set("run-00000004", { id: "run-00000004", status: "completed", summary: JSON.stringify(answer), directory: path.join(root, "site") });
    return board;
  }
  const results = (...r: string[]) => r.map((result, i) => ({ id: `c${i + 1}`, result, evidence: `${result} by evidence` }));

  it("leaves a drafted list below the owner's size out of a review it takes back: the reviewer's own verdict stands, the record as it was (TASK-3451)", async () => {
    runner.getAcceptanceChecks.mockResolvedValue(true);
    const board = await interruptedWithChecks({ verdict: "accepted", notes: "index is right", checks: results("pass", "fail", "pass") }, null);
    // The list was the worker's own draft, and its worker changed one file: below the size of 3.
    const { saveBoard, loadBoard } = await import("@/lib/coding-team-board");
    const b = loadBoard(board.id)!;
    b.tasks[0].acceptance = { ...b.tasks[0].acceptance!, given: false };
    saveBoard(b);
    const workerId = b.runs.find((r) => r.role === "worker" && r.taskId === "t1")!.id;
    runs.set(workerId, { ...runs.get(workerId)!, filesTouched: ["index.html"] });
    team.claimOrphanedTeams();
    expect(await team.resumeOrphanedTeams()).toBe(1);
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    expect(done.tasks[0]).toMatchObject({ attempts: 1, review: { verdict: "accepted", notes: "index is right" }, acceptance: { given: false, state: "ready", results: [] } });
  });

  it("judges the acceptance checks in a review it takes back: a failed one rejects and re-offers the task (TASK-3451)", async () => {
    runner.getAcceptanceChecks.mockResolvedValue(true);
    const board = await interruptedWithChecks({ verdict: "accepted", notes: "index is right", checks: results("pass", "fail", "pass") }, null);
    team.claimOrphanedTeams();
    expect(await team.resumeOrphanedTeams()).toBe(1);
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    expect(done.log.filter((e) => e.type === "review" && e.task_id === "t1").map((e) => e.message)[0]).toBe("Task t1 rejected: Acceptance checks failed (c2):");
    expect(done.tasks[0]).toMatchObject({ attempts: 2, acceptance: { fixRounds: 1, checkerRunId: expect.stringMatching(/^run-/) } });
  });

  it("takes back a team checker under review \"none\": its checks are the verdict, and no reviewer is started (TASK-3451)", async () => {
    runner.getAcceptanceChecks.mockResolvedValue(true);
    const board = await interruptedWithChecks({ checks: results("pass", "pass", "unverified") }, { parallelism: 2, review: "none", rationale: "" });
    team.claimOrphanedTeams();
    expect(await team.resumeOrphanedTeams()).toBe(1);
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    expect(done.tasks[0]).toMatchObject({ attempts: 1, review: { verdict: "accepted", notes: "Its acceptance checks passed: 2 passed, 1 unverified. The plan asked for no reviewer run." }, acceptance: { state: "passed", checkerRunId: "run-00000004" } });
    expect(starts.filter((s) => (s.team as { role?: string } | null)?.role === "reviewer")).toHaveLength(0);
  });

  const noReviewers = { parallelism: 2, review: "none" as const, rationale: "" };
  it.each([
    ["reviewer that completed", "reviewer", null, "completed", false],
    ["reviewer that ended failed", "reviewer", null, "failed", false],
    ["reviewer's re-ask that completed", "reviewer", null, "completed", true],
    ["checker that completed", "checker", noReviewers, "completed", false],
    ["checker that ended failed", "checker", noReviewers, "failed", false],
  ] as const)("takes nothing from a %s when its output was passed over unread: an alert says why, and a new review decides, its session never resumed", async (_case, who, shape, status, reasked) => {
    runner.getAcceptanceChecks.mockResolvedValue(true);
    const board = await interruptedWithChecks({ verdict: "accepted", notes: "index is right", checks: results("pass", "fail", "pass") }, shape);
    const unread = reasked ? "run-00000005" : "run-00000004";
    if (reasked) {
      const { saveBoard, loadBoard } = await import("@/lib/coding-team-board");
      const b = loadBoard(board.id)!;
      b.runs.push({ id: unread, role: "reviewer", taskId: "t1" });
      saveBoard(b);
      seq = 5;
      runs.set(unread, { ...runs.get("run-00000004")!, id: unread });
      runs.get("run-00000004")!.summary = "Looks great.";
    }
    Object.assign(runs.get(unread)!, { status, outputUnread: true });
    // t1's new review and t2's go on side by side: the same answer for both.
    const fresh = { summary: JSON.stringify({ verdict: "accepted", notes: "read afresh", checks: results("pass", "pass", "pass") }) };
    reviews = [fresh, fresh];
    team.claimOrphanedTeams();
    expect(await team.resumeOrphanedTeams()).toBe(1);
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    expect(done.log.filter((e) => e.type === "alert").map((e) => e.message)).toEqual([`ALERT: t1 was not accepted: the output of its ${who} (${unread}) could not be read after a restart.`]);
    const again = starts.filter((s) => (s.team as { role?: string; taskId?: string } | null)?.role === "reviewer" && (s.team as { taskId: string }).taskId === "t1");
    expect(again).toHaveLength(1);
    expect(again[0]).not.toHaveProperty("resumeRunId");
    const t1 = done.tasks[0];
    expect(["run-00000004", "run-00000005"].slice(0, reasked ? 2 : 1)).not.toContain(t1.reviewRunId);
    expect(t1).toMatchObject({ attempts: 1, review: { verdict: "accepted", notes: who === "reviewer" ? "read afresh" : "Its acceptance checks passed: 3 passed. The plan asked for no reviewer run." }, acceptance: { state: "passed", rounds: 1, checkerRunId: t1.reviewRunId } });
  });

  it.each([
    ["could not start", "reviewer", null, null, "the reviewer could not start."],
    ["did not finish", "reviewer", null, [{ status: "failed", error: "boom" }], "the reviewer did not finish."],
    ["gave no verdict", "reviewer", null, [{ summary: "Looks fine." }, { summary: "Still fine." }], "The reviewer's answer holds no JSON object."],
    ["could not start", "checker", noReviewers, null, "the checker could not start."],
    ["did not finish", "checker", noReviewers, [{ status: "failed", error: "boom" }], "its checker gave no result for its acceptance checks (the checker ended failed). The plan asked for no reviewer run."],
  ] as const)("rejects and offers the task once more, never accepted by rule, when the review done again after an unread %s's %s", async (_case, who, shape, answers, said) => {
    runner.getAcceptanceChecks.mockResolvedValue(true);
    const board = await interruptedWithChecks({ verdict: "accepted", notes: "index is right", checks: results("pass", "pass", "pass") }, shape);
    Object.assign(runs.get("run-00000004")!, { outputUnread: true });
    if (answers) reviews = [...answers];
    else {
      let t1Asks = 0;
      runner.teamSpawnSlot.mockImplementation(async (r: { role: string; taskId: string | null }) => r.role === "reviewer" && r.taskId === "t1" && ++t1Asks === 1 ? { ok: false, wait: false, reason: "The coding agent is switched off." } : { ok: true });
    }
    team.claimOrphanedTeams();
    expect(await team.resumeOrphanedTeams()).toBe(1);
    const done = await finished(board.id);
    const why = `t1 was not accepted: the output of its ${who} (run-00000004) could not be read after a restart.`;
    const first = done.log.find((e) => e.type === "review" && e.task_id === "t1")!;
    expect(first.message).toMatch(/^Task t1 rejected: /);
    // The full notes go to t1's next worker.
    const again = starts.filter((r) => (r.team as { role?: string; taskId?: string } | null)?.role === "worker" && (r.team as { taskId: string }).taskId === "t1");
    expect(String(again.at(-1)?.task)).toContain(`${why} Its review done again gave no verdict either: ${said}`);
    expect(done.tasks[0].attempts).toBe(2);
  });

  // A second restart cut the review done again after an unread one: that one ended failed, its output read.
  async function cutAgain(shape: typeof noReviewers | null, second: Record<string, unknown>): Promise<Board> {
    const board = await interruptedWithChecks({ verdict: "accepted", notes: "index is right", checks: results("pass", "pass", "pass") }, shape);
    const { saveBoard, loadBoard } = await import("@/lib/coding-team-board");
    const b = loadBoard(board.id)!;
    b.runs.push({ id: "run-00000005", role: "reviewer", taskId: "t1" });
    b.tasks[0].reviewRunId = "run-00000005";
    saveBoard(b);
    seq = 5;
    Object.assign(runs.get("run-00000004")!, { status: "failed", outputUnread: true });
    runs.set("run-00000005", { id: "run-00000005", directory: path.join(root, "site"), ...second });
    return board;
  }

  it.each([
    ["checker", noReviewers, null, "its checker gave no result for its acceptance checks (the checker ended without an answer). The plan asked for no reviewer run."],
    ["reviewer", null, [{ status: "failed", error: "boom" }], "the reviewer did not finish."],
  ] as const)("rejects and offers the task once more, never accepted by rule, when a second restart cut the %s's review done again after an unread one", async (who, shape, answers, said) => {
    runner.getAcceptanceChecks.mockResolvedValue(true);
    const board = await cutAgain(shape, { status: "failed", error: "The web server restarted.", summary: null });
    if (answers) reviews = [...answers];
    team.claimOrphanedTeams();
    expect(await team.resumeOrphanedTeams()).toBe(1);
    const done = await finished(board.id);
    const why = `t1 was not accepted: the output of its ${who} (run-00000004) could not be read after a restart.`;
    const first = done.log.find((e) => e.type === "review" && e.task_id === "t1")!;
    expect(first.message).toMatch(/^Task t1 rejected: /);
    const again = starts.filter((r) => (r.team as { role?: string; taskId?: string } | null)?.role === "worker" && (r.team as { taskId: string }).taskId === "t1");
    expect(String(again.at(-1)?.task)).toContain(`${why} Its review done again gave no verdict either: ${said}`);
    expect(done.tasks[0].attempts).toBe(2);
  });

  it("rejects and offers the task once more when the earlier unread checker's own record left the history: the team's cast list still says it was unread", async () => {
    runner.getAcceptanceChecks.mockResolvedValue(true);
    const board = await cutAgain(noReviewers, { status: "failed", error: "The web server restarted.", summary: null });
    const { saveBoard, loadBoard } = await import("@/lib/coding-team-board");
    const b = loadBoard(board.id)!;
    b.runs.find((r) => r.id === "run-00000004")!.outputUnread = true;
    saveBoard(b);
    runs.delete("run-00000004");
    team.claimOrphanedTeams();
    expect(await team.resumeOrphanedTeams()).toBe(1);
    const done = await finished(board.id);
    expect(done.log.find((e) => e.type === "review" && e.task_id === "t1")!.message).toMatch(/^Task t1 rejected: /);
    const again = starts.filter((r) => (r.team as { role?: string; taskId?: string } | null)?.role === "worker" && (r.team as { taskId: string }).taskId === "t1");
    expect(String(again.at(-1)?.task)).toContain("t1 was not accepted: the output of its checker (run-00000004) could not be read after a restart.");
    expect(done.tasks[0].attempts).toBe(2);
  });

  // The checker done again cannot start: what decides then is whether the unread reason was kept.
  const refuseT1Reviewer = () => {
    let t1Asks = 0;
    runner.teamSpawnSlot.mockImplementation(async (r: { role: string; taskId: string | null }) => r.role === "reviewer" && r.taskId === "t1" && ++t1Asks === 1 ? { ok: false, wait: false, reason: "The coding agent is switched off." } : { ok: true });
  };
  const rejectedForUnread = async (boardId: string) => {
    const done = await finished(boardId);
    expect(done.log.find((e) => e.type === "review" && e.task_id === "t1")!.message).toMatch(/^Task t1 rejected: /);
    const again = starts.filter((r) => (r.team as { role?: string; taskId?: string } | null)?.role === "worker" && (r.team as { taskId: string }).taskId === "t1");
    expect(String(again.at(-1)?.task)).toContain("t1 was not accepted: the output of its checker (run-00000004) could not be read after a restart. Its review done again gave no verdict either: the checker could not start.");
    expect(done.tasks[0].attempts).toBe(2);
  };

  it("rejects and offers the task once more when the unread checker it takes back is known only from the team's cast list, its record gone from the history", async () => {
    runner.getAcceptanceChecks.mockResolvedValue(true);
    const board = await interruptedWithChecks({ checks: results("pass", "pass", "pass") }, noReviewers);
    const { saveBoard, loadBoard } = await import("@/lib/coding-team-board");
    const b = loadBoard(board.id)!;
    b.runs.find((r) => r.id === "run-00000004")!.outputUnread = true;
    saveBoard(b);
    runs.delete("run-00000004");
    refuseT1Reviewer();
    team.claimOrphanedTeams();
    expect(await team.resumeOrphanedTeams()).toBe(1);
    await rejectedForUnread(board.id);
  });

  it("rejects and offers the task once more when the unread checker's record leaves the history while its checkout is being closed", async () => {
    runner.getAcceptanceChecks.mockResolvedValue(true);
    const board = await interruptedWithChecks({ checks: results("pass", "pass", "pass") }, noReviewers);
    Object.assign(runs.get("run-00000004")!, { status: "failed", outputUnread: true });
    const checkout = path.join(root, "site", ".clawbox", "worktrees", "review-t1-1");
    fs.mkdirSync(checkout, { recursive: true });
    plumbing.removeWorktree.mockImplementation(async (_dir: string, where: string) => {
      if (where === checkout) runs.delete("run-00000004");
      return { ok: true };
    });
    refuseT1Reviewer();
    team.claimOrphanedTeams();
    expect(await team.resumeOrphanedTeams()).toBe(1);
    await rejectedForUnread(board.id);
  });

  it("keeps on the team's cast list that a review it takes back was passed over unread", async () => {
    runner.getAcceptanceChecks.mockResolvedValue(true);
    const board = await interruptedWithChecks({ checks: results("pass", "pass", "pass") }, noReviewers);
    Object.assign(runs.get("run-00000004")!, { outputUnread: true });
    reviews = [{ summary: JSON.stringify({ checks: results("pass", "pass", "pass") }) }];
    team.claimOrphanedTeams();
    expect(await team.resumeOrphanedTeams()).toBe(1);
    await finished(board.id);
    const { loadBoard } = await import("@/lib/coding-team-board");
    expect(loadBoard(board.id)!.runs.find((r) => r.id === "run-00000004")).toMatchObject({ outputUnread: true });
  });

  it("takes the answer of a checker's review done again after an unread one when a second restart left it readable", async () => {
    runner.getAcceptanceChecks.mockResolvedValue(true);
    const board = await cutAgain(noReviewers, { status: "completed", summary: JSON.stringify({ checks: results("pass", "pass", "pass") }) });
    team.claimOrphanedTeams();
    expect(await team.resumeOrphanedTeams()).toBe(1);
    const done = await finished(board.id);
    expect(done.tasks[0]).toMatchObject({ attempts: 1, review: { verdict: "accepted" }, acceptance: { state: "passed", checkerRunId: "run-00000005" } });
  });

  it("offers a task once more, never accepted by rule, when its checker was passed over unread and its record names too few files for a checker", async () => {
    runner.getAcceptanceChecks.mockResolvedValue(true);
    const board = await interruptedWithChecks({ checks: results("pass", "pass", "pass") }, noReviewers);
    const { saveBoard, loadBoard } = await import("@/lib/coding-team-board");
    const b = loadBoard(board.id)!;
    b.tasks[0].acceptance = { ...b.tasks[0].acceptance!, given: false };
    saveBoard(b);
    runs.get("run-00000004")!.outputUnread = true;
    team.claimOrphanedTeams();
    expect(await team.resumeOrphanedTeams()).toBe(1);
    const done = await finished(board.id);
    expect(done.log.filter((e) => e.type === "review" && e.task_id === "t1").map((e) => e.message)[0]).toBe("Task t1 rejected: t1 was not accepted: the output of its checker (run-00000004) could not be read after a restart.");
    expect(done.tasks[0].attempts).toBe(2);
  });

  it("goes on from the plan when the restart came while planning, with the planner the last server started", async () => {
    const { createBoard, saveBoard } = await import("@/lib/coding-team-board");
    inSite();
    const board = createBoard({ goal: "Build it", projectId: null, directory: site, source: "owner" }, { kind: "owner" });
    board.plannerRunId = "run-00000001";
    board.runs.push({ id: "run-00000001", role: "planner", taskId: null });
    saveBoard(board);
    seq = 1;
    // The planner settled while the box was down; its answer is the plan.
    runs.set("run-00000001", { id: "run-00000001", status: "completed", summary: PLAN, resultText: PLAN, directory: site, tokensUsed: 10 });
    team.claimOrphanedTeams();
    expect(await team.resumeOrphanedTeams()).toBe(1);
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    expect(done.tasks.map((t) => t.task_id)).toEqual(["t1", "t2"]);
    expect(starts.filter((s) => (s.team as { role?: string } | null)?.role === "planner")).toEqual([]);
  });

  it("takes back a single run that kept going, and judges it when it settles", async () => {
    const { createBoard, postTask, saveBoard } = await import("@/lib/coding-team-board");
    inSite();
    const board = createBoard({ goal: "Fix the typo", projectId: null, directory: site, source: "owner" }, { kind: "owner" });
    const t1 = postTask(board, { kind: "planner" }, { task_description: "Fix the typo in README.md", files_hint: ["README.md"] });
    board.singleRun = true;
    board.status = "working";
    t1.status = "in_progress";
    t1.assigned_to = "run-00000002";
    t1.attempts = 1;
    board.plannerRunId = "run-00000001";
    board.runs.push({ id: "run-00000001", role: "planner", taskId: null }, { id: "run-00000002", role: "worker", taskId: "t1" });
    saveBoard(board);
    seq = 2;
    fs.writeFileSync(path.join(site, "README.md"), "# Site\n");
    runs.set("run-00000001", { id: "run-00000001", status: "completed", summary: "[]", directory: site });
    runs.set("run-00000002", { id: "run-00000002", status: "running", summary: null, directory: site, filesTouched: [], permissionDenials: 0, deniedActions: [], waits: 0, outcomeAt: 0, worktree: null });
    waitsBeforeSettle = 2;
    outcomes = [{ summary: "Fixed the typo.", filesTouched: [path.join(site, "README.md")] }];
    team.claimOrphanedTeams();
    expect(await team.resumeOrphanedTeams()).toBe(1);
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    expect(done.tasks[0]).toMatchObject({ status: "complete", review: { verdict: "accepted" } });
    expect(starts).toEqual([]);
  });

  it("takes back the final reviewer the restart interrupted, rather than start a second", async () => {
    const board = await twoWorkersOut();
    const { saveBoard, loadBoard } = await import("@/lib/coding-team-board");
    const b = loadBoard(board.id)!;
    b.shape = { parallelism: 2, review: "final", rationale: "one look at the whole" };
    for (const t of b.tasks) {
      t.status = "complete";
      t.result = "done";
      t.worktree = null;
      t.review = { verdict: "accepted", notes: "Accepted by rule: the team's final review checks the merged result.", at: Date.now() };
    }
    b.status = "reviewing";
    b.runs.push({ id: "run-00000004", role: "reviewer", taskId: null });
    saveBoard(b);
    seq = 4;
    runs.set("run-00000003", { ...runs.get("run-00000003")!, status: "completed", summary: "styles done" });
    runs.set("run-00000004", { id: "run-00000004", status: "completed", summary: JSON.stringify({ verdict: "accepted", notes: "the whole is right" }), directory: path.join(root, "site") });
    team.claimOrphanedTeams();
    expect(await team.resumeOrphanedTeams()).toBe(1);
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    expect(done.finalReview).toMatchObject({ verdict: "accepted", notes: "the whole is right" });
    expect(starts).toEqual([]);
  });

  it("is one team to every copy of the module in the process: a route's read never settles the team the boot hook took back", async () => {
    // Next compiles the boot hook apart from the routes, so the process holds
    // two copies of this module. With module-level maps the route's copy read
    // the boot copy's live team as an orphan and settled it failed.
    const board = await twoWorkersOut();
    waitsBeforeSettle = Number.POSITIVE_INFINITY;
    team.claimOrphanedTeams();
    vi.resetModules();
    const routeCopy = await import("@/lib/coding-team");
    expect(routeCopy.getTeam(board.id)?.status).toBe("working");
    expect(await team.resumeOrphanedTeams()).toBe(1);
    expect(routeCopy.getTeam(board.id)?.status).toBe("working");
    expect(routeCopy.activeTeamId()).toBe(board.id);
    // And the owner's Stop through the route reaches the team at work.
    await vi.waitFor(() => expect(runner.waitForRun).toHaveBeenCalledWith("run-00000003", expect.any(Number)));
    expect(routeCopy.stopTeam(board.id).status).toBe("stopped");
    expect(runner.stopRun).toHaveBeenCalledWith("run-00000003");
    expect((await finished(board.id)).status).toBe("stopped");
  });

  it("closes, rather than resumes, a claimed team the owner stopped before it was picked up", async () => {
    const board = await twoWorkersOut();
    waitsBeforeSettle = Number.POSITIVE_INFINITY;
    team.claimOrphanedTeams();
    expect(team.stopTeam(board.id).status).toBe("working");
    expect(runner.stopRun).toHaveBeenCalledWith("run-00000003");
    runs.set("run-00000003", { ...runs.get("run-00000003")!, status: "stopped" });
    expect(await team.resumeOrphanedTeams()).toBe(1);
    const done = team.getTeam(board.id)!;
    expect(done.status).toBe("stopped");
    expect(starts).toEqual([]);
  });
});

describe("the words", () => {
  // Bench, 2026-09-22/23: a worker in a worktree read its hinted styles.css at
  // `<project>/styles.css`, was refused, and the refusal failed the task.
  it("names a worker's worktree as its ONLY folder, before the files, and gives the files as absolute paths in it — nothing in place", async () => {
    const { createBoard, postTask } = await import("@/lib/coding-team-board");
    const board = createBoard({ goal: "Build the site", projectId: null, directory: "/home/clawbox/Projects/site", source: "owner" }, { kind: "owner" });
    const task = postTask(board, { kind: "planner" }, { task_description: "Write styles.css", files_hint: ["styles.css", "./assets/", "/home/clawbox/Projects/site/index.html"] });
    const folder = "/home/clawbox/Projects/site/.clawbox/worktrees/t1-1";
    const text = team.workerTask(board, task, folder);
    // The task line stays first: it is the run's commit subject.
    expect(text.split("\n")[0]).toBe("Your task (t1 of 1): Write styles.css");
    expect(text).toContain(`Your folder: ${folder} — your own working copy of the project, and the ONLY folder you work in.`);
    expect(text).toContain(`Files this task is expected to touch: ${folder}/styles.css, ${folder}/assets/, ${folder}/index.html`);
    expect(text.indexOf("Your folder:")).toBeLessThan(text.indexOf("Files this task is expected to touch:"));
    // The project itself is never named to the worker: every mention of it is its worktree's.
    expect(text.split(folder).join("")).not.toContain("/home/clawbox/Projects/site");
    // The board keeps the hint as the planner wrote it — what outsideHint matches against.
    expect(task.files_hint).toEqual(["styles.css", "./assets/", "/home/clawbox/Projects/site/index.html"]);
    // In place, the project IS the worker's folder: no folder line, the hint as written.
    for (const inPlace of [team.workerTask(board, task), team.workerTask(board, task, board.directory)]) {
      expect(inPlace).not.toContain("Your folder:");
      expect(inPlace).toContain("Files this task is expected to touch: styles.css, ./assets/, /home/clawbox/Projects/site/index.html");
    }
  });

  it("says every project path a worker in a worktree reads in its own folder: the goal, its task, a rejection, the board and a sibling's worktree", async () => {
    const { createBoard, postTask, assignTask, updateStatus, submitResult, reviewTask } = await import("@/lib/coding-team-board");
    const project = "/home/clawbox/Projects/site";
    const board = createBoard({ goal: `Build the site in ${project}. Keep ${project}/README.md as is; ${project}-old is another project.`, projectId: null, directory: project, source: "owner" }, { kind: "owner" });
    const t1 = postTask(board, { kind: "planner" }, { task_description: `Scaffold ${project}/index.html` });
    const t2 = postTask(board, { kind: "planner" }, { task_description: `Style ${project}/index.html with ${project}/styles.css`, files_hint: ["styles.css"] });
    // t1 finished in ITS worktree and said so; the reviewer of t2's first attempt pointed at the project.
    assignTask(board, { kind: "system" }, t1.task_id, "run-aaaaaaaa");
    updateStatus(board, { kind: "worker", id: "run-aaaaaaaa" }, t1.task_id, "in_progress");
    submitResult(board, { kind: "worker", id: "run-aaaaaaaa" }, t1.task_id, `Wrote ${project}/.clawbox/worktrees/t1-1/index.html.`);
    updateStatus(board, { kind: "worker", id: "run-aaaaaaaa" }, t1.task_id, "complete");
    assignTask(board, { kind: "system" }, t2.task_id, "run-bbbbbbbb");
    updateStatus(board, { kind: "worker", id: "run-bbbbbbbb" }, t2.task_id, "in_progress");
    updateStatus(board, { kind: "worker", id: "run-bbbbbbbb" }, t2.task_id, "complete");
    reviewTask(board, { kind: "reviewer" }, t2.task_id, "rejected", `${project}/styles.css is empty.`);
    const row = board.tasks.find((t) => t.task_id === t2.task_id)!;
    const folder = `${project}/.clawbox/worktrees/t2-2`;
    const text = team.workerTask(board, row, folder);
    expect(text.split("\n")[0]).toBe(`Your task (t2 of 2): Style ${folder}/index.html with ${folder}/styles.css`);
    expect(text).toContain(`Team goal: Build the site in ${folder}. Keep ${folder}/README.md as is; ${project}-old is another project.`);
    expect(text).toContain(`A previous attempt was rejected: ${folder}/styles.css is empty.`);
    // The sibling's worktree is gone once merged: its file is in this worker's own copy.
    expect(text).toContain(`t1 [complete] — Scaffold ${folder}/index.html → Wrote ${folder}/index.html.`);
    // Nothing of the project's path is left but the worker's own folder — and the OTHER project's name.
    expect(text.split(folder).join("").split(`${project}-old`).join("")).not.toContain(project);
  });

  it("gives the reviewer its own checkout's paths for what a worker wrote in its worktree, gone by the time it reads", async () => {
    outcomes = [
      { summary: PLAN },
      { summary: "Built /home/clawbox/Projects/site/.clawbox/worktrees/t1-1/index.html; open it.", filesTouched: ["index.html"] },
      { summary: "Wired app.js.", filesTouched: ["app.js"] },
    ];
    const board = await team.startTeam({ goal: "g", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    const reviewer = starts.find((s) => (s.team as { role: string }).role === "reviewer")!;
    const folder = "/home/clawbox/Projects/site/.clawbox/worktrees/review-t1-1";
    expect(reviewer.directory).toBe(folder);
    expect(String(reviewer.task)).toContain(`Built ${folder}/index.html; open it.`);
    expect(String(reviewer.task)).not.toContain("worktrees/t1-1");
    // The project's own path is named once: where its node_modules are.
    expect(String(reviewer.task).split("/home/clawbox/Projects/site/").length - 1).toBe(String(reviewer.task).split(folder).length - 1 + 1);
  });

  it("keeps the worker's folder, files hint, rejection and teammates when the goal is long: the goal is cut, down to its floor, never them", async () => {
    const { createBoard, postTask, MAX_GOAL_CHARS, MAX_TASK_DESCRIPTION_CHARS } = await import("@/lib/coding-team-board");
    const { TEAM_TASK_CHARS, MAX_TASK_CHARS } = await import("@/lib/coding-agent");
    // A goal at the limit a team accepts, and a task at ITS limit: past the typed cap by themselves.
    const board = createBoard({ goal: "g".repeat(MAX_GOAL_CHARS), projectId: null, directory: "/home/clawbox/Projects/site", source: "owner" }, { kind: "owner" });
    const task = postTask(board, { kind: "planner" }, { task_description: "d".repeat(MAX_TASK_DESCRIPTION_CHARS), files_hint: ["styles.css"] });
    const sibling = postTask(board, { kind: "planner" }, { task_description: "Wire app.js", files_hint: ["app.js"] });
    Object.assign(sibling, { status: "in_progress", assigned_to: "run-bbbbbbbb" });
    Object.assign(task, { attempts: 1, review: { verdict: "rejected", notes: `Missing: ${"n".repeat(1_900)}`, at: 1 } });
    const text = team.workerTask(board, task, "/home/clawbox/Projects/site/.clawbox/worktrees/t1-1");
    expect(text.length).toBeGreaterThan(MAX_TASK_CHARS);
    expect(text.length).toBeLessThanOrEqual(TEAM_TASK_CHARS);
    expect(text).toContain("Your folder: /home/clawbox/Projects/site/.clawbox/worktrees/t1-1");
    expect(text).toContain("Files this task is expected to touch: /home/clawbox/Projects/site/.clawbox/worktrees/t1-1/styles.css");
    expect(text).toContain(`A previous attempt was rejected: Missing: ${"n".repeat(1_900)}`);
    expect(text).toContain("- run-bbbbbbbb on t2: Wire app.js");
    // The goal gave way — to no less than its floor.
    expect(text).toMatch(/Team goal: g{799,}…\n/);
    expect(text).not.toContain("g".repeat(MAX_GOAL_CHARS));
    // Room to spare: the whole goal, and the rest still there.
    const short = postTask(board, { kind: "planner" }, { task_description: "Add the footer", files_hint: ["footer.css"] });
    const whole = team.workerTask(board, short, "/home/clawbox/Projects/site/.clawbox/worktrees/t3-1");
    expect(whole).toContain(`Team goal: ${"g".repeat(MAX_GOAL_CHARS)}`);
    expect(whole).toContain("- run-bbbbbbbb on t2: Wire app.js");
  });

  it("keeps a retry's whole rejection when the checks and the task leave the goal less than its floor: the goal gives way first", async () => {
    const { createBoard, postTask, MAX_GOAL_CHARS, MAX_TASK_DESCRIPTION_CHARS } = await import("@/lib/coding-team-board");
    const { newRunAcceptance } = await import("@/lib/coding-acceptance");
    const { TEAM_TASK_CHARS } = await import("@/lib/coding-agent");
    const board = createBoard({ goal: "g".repeat(MAX_GOAL_CHARS), projectId: null, directory: "/home/clawbox/Projects/site", source: "owner" }, { kind: "owner" });
    const checks = [1, 2, 3, 4, 5].map((n) => ({ id: `c${n}`, text: `check ${n} ${"t".repeat(280)}`, evidence: "test" as const, origin: "agent" as const }));
    const files = Array.from({ length: 30 }, (_, i) => `src/components/feature-${String(i).padStart(2, "0")}/index.tsx`);
    const task = postTask(board, { kind: "planner" }, { task_description: "d".repeat(MAX_TASK_DESCRIPTION_CHARS), files_hint: files, acceptance: newRunAcceptance(3, checks) });
    const sibling = postTask(board, { kind: "planner" }, { task_description: "Wire app.js", files_hint: ["app.js"] });
    Object.assign(sibling, { status: "in_progress", assigned_to: "run-bbbbbbbb" });
    const notes = `Missing: ${"n".repeat(1_900)} END-OF-REJECTION`;
    Object.assign(task, { attempts: 1, review: { verdict: "rejected", notes, at: 1 } });
    const text = team.workerTask(board, task, "/home/clawbox/Projects/site/.clawbox/worktrees/t1-1");
    expect(text.length).toBeLessThanOrEqual(TEAM_TASK_CHARS);
    expect(text).toContain(`A previous attempt was rejected: ${notes}`);
    for (const c of checks) expect(text).toContain(`- ${c.id} (test): ${c.text}`);
    // The assistant's guidance at its longest as well (TASK-4088): still inside the limit, all of these whole.
    const guidance = `${"h".repeat(3_980)} END-OF-GUIDANCE`;
    const helped = team.workerTask({ ...board, helpRounds: [{ at: 1, open: "c1", guidance, outcome: "working" }] }, task, "/home/clawbox/Projects/site/.clawbox/worktrees/t1-1");
    expect(helped.length).toBeLessThanOrEqual(TEAM_TASK_CHARS);
    expect(helped).toContain(`The assistant's guidance for this round: ${guidance}`);
    expect(helped).toContain(`A previous attempt was rejected: ${notes}`);
    for (const c of checks) expect(helped).toContain(`- ${c.id} (test): ${c.text}`);
    expect(helped).toContain("d".repeat(MAX_TASK_DESCRIPTION_CHARS / 2));
  });

  it("names files outside a task's hint, folders included, and nothing when there is no hint", () => {
    expect(team.outsideHint(["src/a.js", "src/lib/b.js", "README.md"], ["src"])).toEqual(["README.md"]);
    expect(team.outsideHint(["./index.html"], ["index.html"])).toEqual([]);
    expect(team.outsideHint(["anything"], [])).toEqual([]);
  });

  // Live planners write `src/app/setup-api/**` and `**`; read as literal
  // names they matched nothing, and every file the worker touched was a stray.
  it("reads a planner's `folder/**` as the folder and `**` as anywhere", () => {
    expect(team.outsideHint(["src/app/setup-api/x/route.ts", "src/lib/y.ts"], ["src/app/setup-api/**", "src/lib/y.ts"])).toEqual([]);
    expect(team.outsideHint(["src/app/setup-api/x/route.ts", "README.md"], ["src/app/setup-api/**"])).toEqual(["README.md"]);
    expect(team.outsideHint(["anything/at/all.ts", "README.md"], ["**"])).toEqual([]);
    expect(team.outsideHint(["anything/at/all.ts"], ["src/**", "**"])).toEqual([]);
  });

  it("finds the root the harness files a project's memory under: its own `.git`, or the shared one a worktree's `.git` file points at", () => {
    const repo = path.join(root, "repo");
    fs.mkdirSync(path.join(repo, ".git", "worktrees", "wt"), { recursive: true });
    fs.mkdirSync(path.join(repo, "sub", "deep"), { recursive: true });
    expect(team.gitCommonRoot(repo)).toBe(repo);
    expect(team.gitCommonRoot(path.join(repo, "sub", "deep"))).toBe(repo);
    // A worktree: `.git` is a file naming its gitdir, whose commondir is the shared `.git`.
    const wt = path.join(root, "wt");
    fs.mkdirSync(wt, { recursive: true });
    fs.writeFileSync(path.join(wt, ".git"), `gitdir: ${path.join(repo, ".git", "worktrees", "wt")}\n`);
    fs.writeFileSync(path.join(repo, ".git", "worktrees", "wt", "commondir"), "../..\n");
    expect(team.gitCommonRoot(wt)).toBe(repo);
    // No repository up the tree (the temp root is not one), or a `.git` file that names nothing.
    const bare = path.join(root, "bare");
    fs.mkdirSync(bare, { recursive: true });
    expect(team.gitCommonRoot(bare)).toBe(team.gitCommonRoot(root));
    fs.writeFileSync(path.join(bare, ".git"), "not a gitdir line\n");
    expect(team.gitCommonRoot(bare)).toBeNull();
  });

  // team-6rgz8cyx and team-5oxkp7a9 (2026-09-06): every alert of both runs was
  // __pycache__/calc.cpython-310.pyc, written by CPython importing the very
  // file the task named. Three of those hit the alert ceiling and killed runs
  // whose work the reviewer had already accepted.
  it("says which files a worker wrote inside its worktree — what its run touched there, never what its task names", () => {
    const wt = "/p/.clawbox/worktrees/t1-1";
    expect(team.writtenFiles([
      "items.json", "./items.json", "docs/", `${wt}/api/contract.md`, `${wt}/`, "/tmp/scratch.txt", "../escape.md", ".", "__pycache__/c.pyc", "node_modules/x/y.js", ".clawbox/state.json",
    ], `${wt}/`)).toEqual(["items.json", "docs", "api/contract.md"]);
    // A check that wrote nothing wrote nothing, whatever files its task named to read.
    expect(team.writtenFiles([], wt)).toEqual([]);
    expect(team.writtenFiles(["/p/other/index.html", "/tmp/check.py"], wt)).toEqual([]);
  });

  it("does not call a generated artifact a stray file", () => {
    expect(team.outsideHint(["calc.py", "__pycache__/calc.cpython-310.pyc"], ["calc.py"])).toEqual([]);
    expect(team.outsideHint(["src/a.py", "src/__pycache__/a.cpython-311.pyc"], ["src/a.py"])).toEqual([]);
    expect(team.outsideHint(["node_modules/x/index.js", ".DS_Store", "app.tsbuildinfo"], ["src"])).toEqual([]);
  });

  it("still names a real file the task was not given", () => {
    expect(team.outsideHint(["calc.py", "secrets.env"], ["calc.py"])).toEqual(["secrets.env"]);
    // dist/ is generated too, but a task can be asked to produce it, so it
    // is deliberately NOT ignorable: dropping it would lose the work.
    expect(team.outsideHint(["dist/bundle.js"], ["src"])).toEqual(["dist/bundle.js"]);
  });

  // Bench, 2026-09-26: a verifier wrote __verify_probe.html to try the page,
  // removed it, and the probe alone rejected a correct task.
  it("does not call an obvious scratch file a stray file — but a dunder source file still is one", () => {
    expect(team.outsideHint(["index.html", "__verify_probe.html", "tmp/check.tmp", ".probe-1", "src/.probe"], ["index.html"])).toEqual([]);
    for (const f of ["__verify_probe.html", "__x", "a/b/__scratch.js", "__probe/", "check.tmp", "out/x.tmp", ".probe", ".probe-page.html"]) {
      expect(team.isScratchFile(f), f).toBe(true);
    }
    for (const f of ["__init__.py", "pkg/__main__.py", "__tests__/a.test.ts", "notes.md", "tmp.js", "probe.html", "a.tmp.js"]) {
      expect(team.isScratchFile(f), f).toBe(false);
    }
    expect(team.outsideHint(["calc.py", "pkg/__init__.py"], ["calc.py"])).toEqual(["pkg/__init__.py"]);
  });

  it("knows which touched files are gone from the folder — and says nothing when the folder itself is", () => {
    const dir = path.join(root, "wt");
    fs.mkdirSync(path.join(dir, "src"), { recursive: true });
    fs.writeFileSync(path.join(dir, "index.html"), "x");
    fs.writeFileSync(path.join(dir, "src", "a.js"), "x");
    // A link the worker left is there, wherever it points.
    fs.symlinkSync(path.join(dir, "nowhere"), path.join(dir, "link"));
    fs.writeFileSync(path.join(dir, "file"), "x");
    expect([...team.vanishedFiles(dir, ["index.html", "src/a.js", "probe.html", "src/gone.js", "link", "file/under-a-file"])]).toEqual(["probe.html", "src/gone.js", "file/under-a-file"]);
    expect(team.vanishedFiles(path.join(root, "no-such-folder"), ["index.html"]).size).toBe(0);
    expect(team.vanishedFiles("relative/dir", ["index.html"]).size).toBe(0);
  });

  // A worker's scratch file is no stray (above), but a red suite's failure
  // that names one does not point at every task for it (TASK-1321).
  it("sends a red suite back to the tasks whose hints hold the failing files — a scratch-named file included", () => {
    type Task = Parameters<Team["suiteSuspects"]>[0][number];
    const task = (task_id: string, files_hint: string[], attempts = 1): Task =>
      ({ task_id, files_hint, attempts, status: "complete" }) as Task;
    const calc = task("t1", ["calc.py"]);
    const tests = task("t2", ["tests"]);
    const done = task("t3", ["cli.py"], 2);
    const ids = (named: string[]) => team.suiteSuspects([calc, tests, done], named).map((t) => t.task_id);
    expect(ids(["calc.py"])).toEqual(["t1"]);
    expect(ids(["tests/__probe_test.py"])).toEqual(["t2"]);
    expect(ids(["calc.py", "__probe_test.py"])).toEqual(["t1"]);
    // Named by none of them, or no attempt left for the one it names: every task with an attempt left.
    expect(ids(["__probe_test.py"])).toEqual(["t1", "t2"]);
    expect(ids(["cli.py"])).toEqual(["t1", "t2"]);
    // …unless the caller says not everyone — a suite that only ran out of time points at nobody that way.
    expect(team.suiteSuspects([calc, tests, done], ["cli.py"], { everyone: false }).map((t) => t.task_id)).toEqual([]);
    expect(team.suiteSuspects([calc, tests, done], ["calc.py"], { everyone: false }).map((t) => t.task_id)).toEqual(["t1"]);
    expect(team.outsideHint(["__probe_test.py"], ["calc.py"])).toEqual([]);
    expect(team.outsideHint(["__probe_test.py"], ["calc.py"], { scratch: false })).toEqual(["__probe_test.py"]);
  });
});


it("dispatches the full machine result, never its clipped display summary", async () => {
  const resultText = JSON.stringify(Array.from({ length: 4 }, (_, i) => ({ task_description: String(i).repeat(1800), depends_on: [] })));
  outcomes = [{ summary: resultText.slice(0, 6000), resultText }];
  const board = await team.startTeam({ goal: "Build it", directory: "site", source: "owner" });
  const done = await finished(board.id);
  expect(done.status).toBe("done");
  expect(done.tasks).toHaveLength(4);
  expect(starts.filter((s) => (s.team as { role: string }).role === "planner")).toHaveLength(1);
});

// ─── TASK-1099: the planner's shape, the lead, the figures ───────────────────

const role = (s: Record<string, unknown>) => (s.team as { role: string }).role;
const THREE = JSON.stringify([
  { task_description: "Scaffold index.html", files_hint: ["index.html"] },
  { task_description: "Wire app.js", depends_on: ["t1"], files_hint: ["app.js"] },
  { task_description: "Write the README", depends_on: ["t1"], files_hint: ["README.md"] },
]);
const RETIRE_T3 = JSON.stringify({ retire: ["t3"], note: "t1 already wrote the README" });
/** t1's result, naming a blocker: what used to call the lead after an accepted task, and no longer does. */
const BLOCKED_INDEX = "Built index.html.\nMISSING: a favicon — no task makes one.";
const shaped = (shape: Record<string, unknown>, plan: string) => JSON.stringify({ shape, tasks: JSON.parse(plan) });
/** t1 rejected twice: for good, so t2 (waiting on it) can never start — the board is exhausted and not complete. */
const rejectT1Twice = () => Array.from({ length: 2 }, () => ({ summary: JSON.stringify({ verdict: "rejected", notes: "No <title>." }) }));

describe("the fix-round cap (TASK-3448)", () => {
  it("is the project's cap, frozen on the board when the team is made", async () => {
    runner.getFixRoundsFor.mockResolvedValue(4);
    outcomes = [{ summary: PLAN }];
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "owner" });
    expect(runner.getFixRoundsFor).toHaveBeenCalledWith({ projectId: null, directory: "/home/clawbox/Projects/site" });
    expect(board.fixRoundCap).toBe(4);
    expect((await finished(board.id)).status).toBe("done");
  });

  it("stops the team cleanly for the owner when a task's rejection is past the cap: no further worker or reviewer, the branch kept", async () => {
    runner.getFixRoundsFor.mockResolvedValue(1);
    outcomes = [
      { summary: THREE },
      { summary: "index", filesTouched: ["index.html"] },
      { summary: "index again", filesTouched: ["index.html"] },
      { summary: "never started", filesTouched: ["app.js"] },
    ];
    reviews = rejectT1Twice();
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "agent" });
    const done = await finished(board.id);
    expect(done.status).toBe("stopped");
    expect(done.fixCap).toMatchObject({ source: "team_review", rounds: 1, max: 1, taskId: "t1", openPoint: "No <title>." });
    // One round went out (t1 offered once more); the second rejection was the end.
    expect(starts.map(role)).toEqual(["planner", "worker", "reviewer", "worker", "reviewer"]);
    expect(done.tasks.find((t) => t.task_id === "t1")).toMatchObject({ status: "rejected", rejections: 2 });
    const stopped = done.log.filter((e) => e.type === "team_status" && /stopped/.test(e.message));
    expect(stopped.map((e) => e.message)).toEqual([
      "Team → stopped: 1 fix round did not clear it: task t1 — No <title>. Your call: one more round, accept it as it is, or stop.",
    ]);
    expect(done.log.some((e) => e.type === "fix_cap" && e.task_id === "t1")).toBe(true);
    // Its branch is left as it is: nothing removed it.
    expect(done.branch).toBe(`clawbox/${board.id}`);
    // The assistant is asked to help it, with what is open; no finish line and no owner notice (TASK-4088).
    await vi.waitFor(() => expect(notify.askAssistantInMainChat).toHaveBeenCalledTimes(1));
    const [{ message }] = notify.askAssistantInMainChat.mock.calls[0];
    expect(message).toContain(`[Coding team ${board.id}] stopped at the fix-round limit (1 of 1 used).`);
    expect(message).toContain("- t1: No <title>.");
    expect(gateway.gatewayWsChatSendMain).not.toHaveBeenCalled();
    expect(notify.announceCodingTeam).not.toHaveBeenCalled();
  });

  it("leaves the team's own two tries as they were at the default cap: the same team fails as before", async () => {
    outcomes = [
      { summary: THREE },
      { summary: "index", filesTouched: ["index.html"] },
      { summary: "index again", filesTouched: ["index.html"] },
      { summary: "app", filesTouched: ["app.js"] },
    ];
    reviews = rejectT1Twice();
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("failed");
    expect(done.fixCap ?? null).toBeNull();
  });
});

describe("the lead (coding_team_dynamic)", () => {
  it("is never started while the switch is off — through a rejection, a retry and a failure alike", async () => {
    outcomes = [
      { summary: THREE },
      { summary: "index", filesTouched: ["index.html"] },
      { summary: "index again", filesTouched: ["index.html"] },
      { summary: "app", filesTouched: ["app.js"] },
      { status: "failed", error: "boom" },
    ];
    reviews = [{ summary: JSON.stringify({ verdict: "rejected", notes: "No <title>." }) }];
    leadAnswers = [{ summary: RETIRE_T3 }];
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(runner.getTeamDynamic).toHaveBeenCalledTimes(1);
    expect(runner.startRun).toHaveBeenCalled();
    expect(runner.startRun.mock.calls.filter(([input]) => (input.team as { role: string }).role === "lead")).toEqual([]);
    expect(leadAnswers).toHaveLength(1);
    expect(done.dynamic).toBe(false);
    expect(done.metrics.leadRuns).toBe(0);
    expect(done.tasks.map((t) => t.status)).not.toContain("retired");
  });

  it("runs once nothing left can start and the goal is not complete, and retires a pending task the goal no longer needs", async () => {
    runner.getTeamDynamic.mockResolvedValue(true);
    outcomes = [
      { summary: THREE },
      { summary: "Built index.html, no title yet.", filesTouched: ["index.html"] },
      { summary: "Built index.html, and a README while I was at it — still no title.", filesTouched: ["index.html"] },
    ];
    reviews = rejectT1Twice();
    leadAnswers = [{ summary: `Having read the folder:\n${RETIRE_T3}` }];
    // t1's worker tells the lead while it works: the message waits for the lead's next turn.
    const wait = runner.waitForRun.getMockImplementation()!;
    let told = false;
    runner.waitForRun.mockImplementation(async (id: string, ms?: number) => {
      const run = runs.get(id);
      const who = run?.team as { id: string; role: string; taskId: string | null } | null;
      if (!told && run?.status === "running" && who?.role === "worker" && who.taskId === "t1") {
        told = true;
        await team.sendTeamMessage({ teamId: who.id, fromRunId: id, role: "worker", to: "lead", text: "I wrote README.md as well;\nt3 is not needed." });
      }
      return wait(id, ms);
    });
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("failed");
    expect(done.dynamic).toBe(true);
    expect(done.tasks.map((t) => [t.task_id, t.status])).toEqual([["t1", "rejected"], ["t2", "pending"], ["t3", "retired"]]);
    // No turn after the first rejection (t1 was offered again); ONE once t1
    // was rejected for good and t2, t3 could never start.
    expect(starts.map(role)).toEqual(["planner", "worker", "reviewer", "worker", "reviewer", "lead"]);
    const lead = starts[5];
    expect(lead).toMatchObject({ readOnly: true, team: { id: board.id, role: "lead", taskId: "t1" }, directory: "/home/clawbox/Projects/site", projectId: null });
    expect(String(lead.extraBrief)).toContain("You are the LEAD");
    expect(String(lead.task)).toMatch(/^Task t1 just settled \(rejected, rejected: No <title>\.\): Scaffold index\.html/);
    expect(String(lead.task)).toContain("and a README while I was at it");
    expect(String(lead.task)).toContain("pending now: t2, t3");
    // Its inbox: the message, whole, on one line; the turn that read it is on the board.
    expect(String(lead.task)).toContain("Messages to the lead since your last turn:\n- worker run-00000002 (task t1): I wrote README.md as well; t3 is not needed.");
    expect(done.lastLeadAt).toBeGreaterThan(0);
    // In the planner's name, with the lead's note; the cast list and the figures count it.
    expect(done.log.find((e) => e.type === "retire")).toMatchObject({ actor: { kind: "planner" }, task_id: "t3", message: "Task t3 retired by the lead: t1 already wrote the README" });
    expect(done.runs.filter((r) => r.role === "lead")).toEqual([{ id: "run-00000006", role: "lead", taskId: "t1" }]);
    expect(done.agents).toEqual({ planner: 1, workers: 2, reviewers: 2, leads: 1, total: 6 });
    expect(done.metrics).toMatchObject({ leadRuns: 1, tasksPlanned: 3, tasksAdded: 0, tasksRetired: 1, tasksAcceptedFirstTry: 0, tasksRejected: 1 });
    expect(done.error).toBe("Tasks t1 failed; t2 (waiting on t1, rejected) never ran.");
  });

  it("adds a task when the chain broke; it runs like any other and is counted as the lead's", async () => {
    runner.getTeamDynamic.mockResolvedValue(true);
    outcomes = [
      { summary: PLAN },
      { summary: "Built index.html.", filesTouched: ["index.html"] },
      { summary: "Built index.html again.", filesTouched: ["index.html"] },
      { summary: "favicon", filesTouched: ["favicon.ico"] },
    ];
    reviews = rejectT1Twice();
    leadAnswers = [{ summary: JSON.stringify({ add: [{ task_description: "Add a favicon; index.html is t1's", files_hint: ["favicon.ico"] }], note: "the favicon needs no title" }) }];
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("failed");
    expect(done.tasks[2]).toMatchObject({ task_id: "t3", origin: "lead", status: "complete", depends_on: [], files_hint: ["favicon.ico"] });
    const worker3 = starts.find((s) => role(s) === "worker" && (s.team as { taskId: string }).taskId === "t3");
    expect(String(worker3?.task)).toMatch(/^Your task \(t3 of 3\): Add a favicon/);
    expect(done.log.some((e) => e.type === "task" && e.actor.kind === "planner" && e.message === "Task t3 added by the lead: Add a favicon; index.html is t1's — the favicon needs no title")).toBe(true);
    expect(done.metrics).toMatchObject({ tasksPlanned: 2, tasksAdded: 1, tasksRetired: 0 });
    // The broken chain called it once; t3, settled clean with the board still broken, called it once more — and it stood.
    expect(done.metrics.leadRuns).toBe(2);
    // The acceptance switch was off (TASK-3451): the lead's task holds no list.
    expect(done.tasks[2].acceptance).toBeNull();
  });

  it("gives a task it adds acceptance checks while the owner's switch is on — the list it wrote, else one for its worker to draft (TASK-3451)", async () => {
    runner.getTeamDynamic.mockResolvedValue(true);
    runner.getAcceptanceChecks.mockResolvedValue(true);
    const checks = [{ text: "favicon.ico exists", evidence: "file" }, { text: "index.html links it", evidence: "file" }, { text: "curl /favicon.ico answers 200", evidence: "command" }];
    outcomes = [
      { summary: PLAN },
      { summary: "Built index.html.", filesTouched: ["index.html"] },
      { summary: "Built index.html again.", filesTouched: ["index.html"] },
      { summary: "favicon", filesTouched: ["favicon.ico"] },
      { summary: "robots", filesTouched: ["robots.txt"] },
    ];
    reviews = rejectT1Twice();
    leadAnswers = [{ summary: JSON.stringify({ add: [{ task_description: "Add a favicon", files_hint: ["favicon.ico"], checks }, { task_description: "Add robots.txt", files_hint: ["robots.txt"] }], note: "both stand alone" }) }];
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "owner" });
    const done = await finished(board.id);
    // Its reviewer answered a verdict alone (the harness default): the list is left unchecked.
    expect(done.tasks[2]).toMatchObject({ origin: "lead", acceptance: { given: true, state: "unchecked", checks: checks.map((c, i) => ({ id: `c${i + 1}`, ...c, origin: "agent" })) } });
    expect(done.tasks[3]).toMatchObject({ origin: "lead", acceptance: { given: false, state: "drafting", checks: [] } });
    const worker3 = starts.find((s) => role(s) === "worker" && (s.team as { taskId: string }).taskId === "t3");
    expect(worker3?.acceptance).toEqual(checks);
  });

  it("says on the board when a list the lead wrote for a task it adds is refused — the task stands, its worker drafts (TASK-3451)", async () => {
    runner.getTeamDynamic.mockResolvedValue(true);
    runner.getAcceptanceChecks.mockResolvedValue(true);
    const two = [{ text: "favicon.ico exists", evidence: "file" }, { text: "index.html links it", evidence: "file" }];
    outcomes = [
      { summary: PLAN },
      { summary: "Built index.html.", filesTouched: ["index.html"] },
      { summary: "Built index.html again.", filesTouched: ["index.html"] },
      { summary: "favicon", filesTouched: ["favicon.ico"] },
    ];
    reviews = rejectT1Twice();
    leadAnswers = [{ summary: JSON.stringify({ add: [{ task_description: "Add a favicon", files_hint: ["favicon.ico"], checks: two }], note: "stands alone" }) }];
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.tasks[2]).toMatchObject({ origin: "lead", acceptance: { given: false, state: "drafting", checks: [] } });
    expect(done.log.map((e) => e.message)).toContain("Acceptance checks left out of the plan, so each of these tasks' workers drafts its own: t3 (The draft must hold 3 to 5 checks).");
  });

  it.each([
    ["an answer that is not one", { summary: "The plan looks fine to me!" }, /^ALERT: The lead after t1 gave no usable answer: The lead's answer holds no JSON object\. The plan is unchanged\.$/],
    ["an answer past a bound", { summary: '{"retire": ["t1"]}' }, /^ALERT: The lead after t1 gave no usable answer: It retires t1, which is rejected; only a pending task may be retired\. The plan is unchanged\.$/],
    ["a lead that did not finish", { status: "failed", error: "boom" }, /^ALERT: The lead after t1 \(run-00000006\) ended failed; the plan is unchanged\.$/],
  ])("takes %s as an alert, and the team ends with the plan it had", async (_what, answer, alert) => {
    runner.getTeamDynamic.mockResolvedValue(true);
    outcomes = [{ summary: PLAN }, { summary: "index", filesTouched: ["index.html"] }, { summary: "index again", filesTouched: ["index.html"] }];
    reviews = rejectT1Twice();
    leadAnswers = [answer];
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("failed");
    expect(done.log.filter((e) => e.type === "alert").map((e) => e.message)).toEqual([expect.stringMatching(alert)]);
    expect(done.tasks.map((t) => [t.task_id, t.status, t.origin])).toEqual([["t1", "rejected", "plan"], ["t2", "pending", "plan"]]);
    expect(done.metrics.leadRuns).toBe(1);
    // A turn that decided nothing read nothing: the inbox is still unread.
    expect(done.lastLeadAt).toBe(0);
  });

  it("marks the inbox read on a usable answer: the next turn is not shown the message again", async () => {
    runner.getTeamDynamic.mockResolvedValue(true);
    outcomes = [
      { summary: PLAN },
      { summary: "Built index.html.", filesTouched: ["index.html"] },
      { summary: "Built index.html again.", filesTouched: ["index.html"] },
      { summary: "Added the licence.", filesTouched: ["LICENSE"] },
    ];
    reviews = rejectT1Twice();
    leadAnswers = [{ summary: JSON.stringify({ add: [{ task_description: "Add a licence", files_hint: ["LICENSE"] }], note: "asked for" }) }, { summary: "{}" }];
    // t1's worker tells the lead while it works.
    const wait = runner.waitForRun.getMockImplementation()!;
    let told = false;
    runner.waitForRun.mockImplementation(async (id: string, ms?: number) => {
      const run = runs.get(id);
      const who = run?.team as { id: string; role: string; taskId: string | null } | null;
      if (!told && run?.status === "running" && who?.role === "worker" && who.taskId === "t1") {
        told = true;
        await team.sendTeamMessage({ teamId: who.id, fromRunId: id, role: "worker", to: "lead", text: "The licence is the owner's call." });
      }
      return wait(id, ms);
    });
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("failed");
    expect(done.tasks.map((t) => [t.task_id, t.status])).toEqual([["t1", "rejected"], ["t2", "pending"], ["t3", "complete"]]);
    // The broken chain calls the lead after t1's last try; its add reads the
    // inbox. t3 settles clean on a board still broken: one more turn, shown no message.
    expect(starts.map(role)).toEqual(["planner", "worker", "reviewer", "worker", "reviewer", "lead", "worker", "reviewer", "lead"]);
    const leads = starts.filter((s) => role(s) === "lead");
    expect(leads.map((s) => (s.team as { taskId: string }).taskId)).toEqual(["t1", "t3"]);
    expect(String(leads[0].task)).toContain("Messages to the lead since your last turn:\n- worker run-00000002 (task t1): The licence is the owner's call.");
    expect(String(leads[1].task)).toContain("Messages to the lead since your last turn: (none)");
    expect(done.metrics.leadRuns).toBe(2);
    expect(done.alerts).toBe(0);
    expect(done.lastLeadAt).toBeGreaterThan(0);
  });

  it("is not called by a message, a blocker or a rejection with a try left — the work goes on, and the message waits for its next turn", async () => {
    runner.getTeamDynamic.mockResolvedValue(true);
    outcomes = [
      { summary: THREE },
      { summary: "Built index.html, no title.", filesTouched: ["index.html"] },
      { summary: BLOCKED_INDEX, filesTouched: ["index.html"] },
      { summary: "Wired app.js.", filesTouched: ["app.js"] },
      { summary: "Wrote the README.", filesTouched: ["README.md"] },
    ];
    reviews = [{ summary: JSON.stringify({ verdict: "rejected", notes: "No <title>." }) }];
    leadAnswers = [{ summary: RETIRE_T3 }];
    const wait = runner.waitForRun.getMockImplementation()!;
    let told = false;
    runner.waitForRun.mockImplementation(async (id: string, ms?: number) => {
      const run = runs.get(id);
      const who = run?.team as { id: string; role: string; taskId: string | null } | null;
      if (!told && run?.status === "running" && who?.role === "worker" && who.taskId === "t1") {
        told = true;
        await team.sendTeamMessage({ teamId: who.id, fromRunId: id, role: "worker", to: "lead", text: "The licence is the owner's call." });
      }
      return wait(id, ms);
    });
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    expect(done.tasks.map((t) => t.status)).toEqual(["complete", "complete", "complete"]);
    // t2 and t3 go side by side once t1 is in: four workers and their reviewers, no lead among them.
    expect(starts.map(role).sort()).toEqual([...Array<string>(4).fill("reviewer"), "planner", ...Array<string>(4).fill("worker")].sort());
    expect(done.metrics.leadRuns).toBe(0);
    expect(leadAnswers).toHaveLength(1);
    // The message is on the board for the lead's next turn, whenever that is; nobody answers it.
    expect(done.log.find((e) => e.type === "message")).toMatchObject({ payload: { to: "lead", text: "The licence is the owner's call." } });
    expect(done.lastLeadAt).toBe(0);
    expect(done.alerts).toBe(0);
  });

  it("spends no run when nothing is left to decide: every task left is complete", async () => {
    runner.getTeamDynamic.mockResolvedValue(true);
    inSite();
    outcomes = [{ summary: JSON.stringify([{ task_description: "Fix the typo in README.md", files_hint: ["README.md"] }]) }, { summary: "fixed", filesTouched: ["README.md"], writes: { "README.md": "fixed\n" } }];
    const board = await team.startTeam({ goal: "Fix the typo", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    // A one-task plan is one ordinary run (no team role): no reviewer, no lead.
    expect(starts.map((s) => (s.team as { role: string } | null)?.role ?? "run")).toEqual(["planner", "run"]);
    expect(done.metrics.leadRuns).toBe(0);
  });

  it("spends no run on a task accepted clean, and logs nothing for the skip", async () => {
    runner.getTeamDynamic.mockResolvedValue(true);
    outcomes = [{ summary: PLAN }, { summary: "Built index.html.", filesTouched: ["index.html"] }, { summary: "Wired app.js.", filesTouched: ["app.js"] }];
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    expect(done.dynamic).toBe(true);
    // t2 was still pending after t1 — the old loop's lead turn, answering {}.
    expect(starts.map(role)).toEqual(["planner", "worker", "reviewer", "worker", "reviewer"]);
    expect(done.metrics.leadRuns).toBe(0);
    expect(done.lastLeadAt).toBe(0);
    expect(done.alerts).toBe(0);
    expect(done.log.filter((e) => /\blead\b/i.test(e.message))).toEqual([]);
  });

  it("gives every task that settled since its last look ONE turn, the batch named — not a turn each", async () => {
    // Four side by side; t1 is rejected for good while the others finish, so the
    // board is exhausted and broken only once all of them are in.
    teamSlots.value = 4;
    runner.getTeamDynamic.mockResolvedValue(true);
    runner.teamSpawnSlot.mockResolvedValue({ ok: true });
    outcomes = [{ summary: shaped({ parallelism: 4, review: "each", rationale: "" }, JSON.stringify([
      { task_description: "Scaffold index.html", files_hint: ["index.html"] },
      { task_description: "Write styles.css", files_hint: ["styles.css"] },
      { task_description: "Write about.html", files_hint: ["about.html"] },
      { task_description: "Write the README", files_hint: ["README.md"] },
      // One page named, not both: a plan whose tasks mostly name the same files runs as one run.
      { task_description: "Check every page links styles.css", depends_on: ["t1", "t2", "t3", "t4"], files_hint: ["index.html"] },
    ])) }];
    // Each worker's outcome by its task, whatever order they start in; t1's reviewer rejects it each time, the others' accept.
    const byTask: Record<string, Record<string, unknown>> = {
      t1: { summary: "index", filesTouched: ["index.html"] },
      t2: { summary: "Wrote styles.css.", filesTouched: ["styles.css"] },
      t3: { summary: "Wrote about.html.", filesTouched: ["about.html"] },
      t4: { summary: "Wrote the README.", filesTouched: ["README.md"] },
    };
    const verdictFor = (taskId: string) => JSON.stringify(taskId === "t1" ? { verdict: "rejected", notes: "No <title>." } : { verdict: "accepted", notes: "" });
    // t2–t4 finish only once t1's second worker is up.
    let secondT1: () => void = () => {};
    const secondT1Up = new Promise<void>((resolve) => { secondT1 = resolve; });
    let t1Starts = 0;
    const start = runner.startRun.getMockImplementation()!;
    runner.startRun.mockImplementation(async (input: Record<string, unknown>) => {
      if (role(input) === "worker" && (input.team as { taskId: string }).taskId === "t1" && ++t1Starts === 2) secondT1();
      return start(input);
    });
    const wait = runner.waitForRun.getMockImplementation()!;
    runner.waitForRun.mockImplementation(async (id: string, ms?: number) => {
      const run = runs.get(id);
      const who = run?.team as { id: string; role: string; taskId: string } | null;
      if (run && who?.role === "worker" && run.status === "running") {
        if (["t2", "t3", "t4"].includes(who.taskId)) await secondT1Up;
        return Object.assign(run, { status: "completed", completedAt: Date.now() }, byTask[who.taskId]);
      }
      if (run && who?.role === "reviewer" && run.status === "running") {
        return Object.assign(run, { status: "completed", completedAt: Date.now(), summary: verdictFor(who.taskId) });
      }
      return wait(id, ms);
    });
    const board = await team.startTeam({ goal: "Build the site", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("failed");
    const leads = runner.startRun.mock.calls.map(([input]) => input as Record<string, unknown>).filter((input) => role(input) === "lead");
    // ONE turn, once nothing could start — not one after each of the five
    // settles — with the board as it stands: t5 is what is left to decide on.
    expect(leads).toHaveLength(1);
    const batch = String(leads[0].task);
    expect(batch).toMatch(/Task t[1-4] just settled \((rejected|complete)/);
    expect(batch).toContain("pending now: t5");
    expect(done.metrics.leadRuns).toBe(1);
    expect(done.alerts).toBe(0);
    expect(done.tasks.map((t) => t.status)).toEqual(["rejected", "complete", "complete", "complete", "pending"]);
  });

  it("reads the switch once, when the team starts", async () => {
    runner.getTeamDynamic.mockResolvedValueOnce(true).mockResolvedValue(false);
    outcomes = [{ summary: PLAN }, { summary: "index", filesTouched: ["index.html"] }, { summary: "index again", filesTouched: ["index.html"] }];
    reviews = rejectT1Twice();
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.dynamic).toBe(true);
    expect(runner.getTeamDynamic).toHaveBeenCalledTimes(1);
    expect(starts.map(role)).toContain("lead");
  });
});

/**
 * A file the box may hand a run — in the inputs tree's shared folder — and the
 * fake runner made to stage what each run is given the way `startRun`'s own
 * `stageInputs` does: `readInputPaths`, then the real `stageRunInputs` into
 * that run's inputs folder, the refused ones by name on the record. `inRun`
 * lists what is in a run's folder now.
 */
async function givenFile(name = "brief.md"): Promise<{ path: string; inRun: (runId: string) => string[] }> {
  const inputs = await import("@/lib/coding-run-inputs");
  const file = path.join(inputs.sharedInputsDir(), name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "the reference");
  const start = runner.startRun.getMockImplementation()!;
  runner.startRun.mockImplementation(async (input: Record<string, unknown>) => {
    const run = await start(input);
    const staged = await inputs.stageRunInputs(String(run.id), inputs.readInputPaths(input.inputs));
    run.inputs = { dir: staged.dir, shared: inputs.sharedInputsDir(), files: staged.staged, refused: staged.refused.map((r) => ({ name: path.basename(r.path), code: r.code })) };
    return run;
  });
  return { path: file, inRun: (runId) => inputs.listRunInputs(runId).map((f) => f.name) };
}

describe("files the team was given (TASK-3483)", () => {
  const taskOf = (s: Record<string, unknown>) => (s.team as { taskId: string | null }).taskId;

  it("reach the planner, every worker and every reviewer, each in its own inputs folder, and the planner is told their names", async () => {
    const given = await givenFile();
    outcomes = [
      { summary: PLAN },
      { summary: "index done", filesTouched: ["index.html"] },
      { summary: "app done", filesTouched: ["app.js"] },
    ];
    const board = await team.startTeam({ goal: "Build it from the brief", directory: "site", source: "owner", inputs: [given.path] });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    expect(done.inputs).toEqual([given.path]);
    expect(done.runs.map((r) => r.role).sort()).toEqual(["planner", "reviewer", "reviewer", "worker", "worker"]);
    for (const ref of done.runs) expect(given.inRun(ref.id), `${ref.role} ${ref.id}`).toEqual(["brief.md"]);
    expect(fs.readFileSync(path.join((await import("@/lib/coding-run-inputs")).runInputsDir(done.plannerRunId!), "brief.md"), "utf8")).toBe("the reference");
    // Names only: each run's folder is its own, so neither the source nor a run's folder is named.
    const planner = starts.find((s) => role(s) === "planner")!;
    expect(String(planner.extraBrief)).toContain("The team was given these files: brief.md. Every worker and reviewer finds them in its own $CLAWBOX_RUN_INPUTS_DIR");
    expect(String(planner.extraBrief)).not.toContain(path.dirname(given.path));
    for (const w of starts.filter((s) => role(s) === "worker")) expect(String(w.extraBrief)).toContain('end your final message with the line "input missing: <name>"');
    // On disk with the board, which is what a queued or restarted team reads.
    const { loadBoard } = await import("@/lib/coding-team-board");
    expect(loadBoard(board.id)?.inputs).toEqual([given.path]);
  });

  it("read the 'input missing' line only where a worker ends its message: one quoted earlier is prose, and the task goes on to review", async () => {
    const given = await givenFile();
    outcomes = [
      { summary: PLAN },
      { summary: "Handled a worker that reports\n> input missing: logo.png\nImplemented the fallback; all checks passed.", filesTouched: ["index.html"] },
      { summary: "app done", filesTouched: ["app.js"] },
    ];
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "agent", inputs: [given.path] });
    const done = await finished(board.id);
    expect(done.tasks.find((t) => t.task_id === "t1")).toMatchObject({ status: "complete", review: { verdict: "accepted" } });
    expect(done.log.some((e) => e.type === "alert")).toBe(false);
  });

  it("reach a task a re-plan added; a worker that cannot find one ends its task with that line — failed, not reviewed, not offered again", async () => {
    const given = await givenFile();
    runner.getTeamDynamic.mockResolvedValue(true);
    outcomes = [
      { summary: PLAN },
      { summary: "brief.md is there; the task also names logo.png, which is not.\n\n`input missing: logo.png`", filesTouched: [] },
      { summary: "favicon", filesTouched: ["favicon.ico"] },
    ];
    leadAnswers = [{ summary: JSON.stringify({ add: [{ task_description: "Add a favicon as $CLAWBOX_RUN_INPUTS_DIR/brief.md says", files_hint: ["favicon.ico"] }], note: "t1 needs a file the team was not given" }) }];
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "agent", inputs: [given.path] });
    const done = await finished(board.id);
    // The clear result, on the task and as an alert — never a review, never a second worker.
    expect(done.tasks.find((t) => t.task_id === "t1")).toMatchObject({ status: "failed", result: "input missing: logo.png", attempts: 1, review: null });
    expect(done.log.filter((e) => e.type === "alert").map((e) => e.message)).toEqual([expect.stringMatching(/^ALERT: t1 \(run-\d{8}\) could not start on its given files: input missing: logo\.png$/)]);
    expect(done.log.some((e) => e.type === "review" && e.task_id === "t1")).toBe(false);
    expect(starts.filter((s) => taskOf(s) === "t1" && role(s) !== "lead").map(role)).toEqual(["worker"]);
    expect(plumbing.mergeWorkerBranch.mock.calls.map((c) => c[1])).not.toContain(`clawbox/${board.id}-t1-1`);
    // The lead read it and was told the names; the task it added got the files.
    const lead = starts.find((s) => role(s) === "lead")!;
    expect(String(lead.task)).toContain("input missing: logo.png");
    expect(String(lead.extraBrief)).toContain("The team was given these files: brief.md.");
    expect(done.tasks.find((t) => t.task_id === "t3")).toMatchObject({ origin: "lead", status: "complete" });
    const worker3 = done.runs.find((r) => r.role === "worker" && r.taskId === "t3")!;
    expect(given.inRun(worker3.id)).toEqual(["brief.md"]);
  });

  it("puts what a worker whose output was passed over unread left uncommitted on its branch before its worktree goes, when it names a missing file too", async () => {
    const given = await givenFile();
    outcomes = [{ summary: PLAN }, { summary: "`input missing: logo.png`", filesTouched: [], outputUnread: true }];
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "owner", inputs: [given.path] });
    await finished(board.id);
    const T1 = "/home/clawbox/Projects/site/.clawbox/worktrees/t1-1";
    expect(plumbing.harvestWorktree.mock.calls.map((c) => c[0])).toContain(T1);
    expect(plumbing.removeWorktree.mock.calls.map((c) => c[1])).toContain(T1);
    expect(plumbing.mergeWorkerBranch).not.toHaveBeenCalled();
  });

  it("say once on the board which file the device would not hand over, and three tasks missing one do not stop the others at the alert ceiling", async () => {
    const given = await givenFile();
    const gone = path.join(root, "gone.png");
    outcomes = [
      { summary: JSON.stringify(["a", "b", "c", "d"].map((x) => ({ task_description: `Write ${x}.txt`, files_hint: [`${x}.txt`] }))) },
      { summary: "input missing: gone.png" },
      { summary: "input missing: gone.png" },
      { summary: "input missing: gone.png" },
      { summary: "d done", filesTouched: ["d.txt"] },
    ];
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "owner", inputs: [given.path, gone] });
    const done = await finished(board.id);
    expect(done.log.filter((e) => e.type === "note").map((e) => e.message)).toContain("The device could not hand over gone.png (not_a_file), so no run of the team has it.");
    expect(done.alerts).toBe(3);
    expect(done.tasks.map((t) => [t.task_id, t.status])).toEqual([["t1", "failed"], ["t2", "failed"], ["t3", "failed"], ["t4", "complete"]]);
    expect(done.error).toBe("Tasks t1, t2, t3 failed.");
  });

  it("are named to the planner as its run's folder names them: two called logo.png are logo.png and logo-2.png", async () => {
    const given = await givenFile();
    const inputs = await import("@/lib/coding-run-inputs");
    const one = path.join(inputs.sharedInputsDir(), "a", "logo.png");
    const two = path.join(inputs.sharedInputsDir(), "b", "logo.png");
    for (const file of [one, two]) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, file);
    }
    // The planner's answer ends the team: what it was told and given is the case.
    outcomes = [{ status: "failed", error: "enough" }];
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "owner", inputs: [one, two] });
    const done = await finished(board.id);
    const planner = starts.find((s) => role(s) === "planner")!;
    expect(String(planner.extraBrief)).toContain("The team was given these files: logo.png, logo-2.png.");
    expect(given.inRun(done.plannerRunId!).sort()).toEqual(["logo-2.png", "logo.png"]);
    expect(fs.readFileSync(path.join(inputs.runInputsDir(done.plannerRunId!), "logo-2.png"), "utf8")).toBe(two);
  });

  it("keep each name on its own source when the first logo.png is refused: the folder holds only logo-2.png, which is /b/logo.png", async () => {
    const given = await givenFile();
    const inputs = await import("@/lib/coding-run-inputs");
    // Outside every place the box copies from: refused, but its name stays its own.
    const one = path.join(root, "a", "logo.png");
    const two = path.join(inputs.sharedInputsDir(), "b", "logo.png");
    for (const file of [one, two]) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, file);
    }
    outcomes = [{ status: "failed", error: "enough" }];
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "owner", inputs: [one, two] });
    const done = await finished(board.id);
    const planner = starts.find((s) => role(s) === "planner")!;
    expect(String(planner.extraBrief)).toContain("The team was given these files: logo.png, logo-2.png.");
    expect(given.inRun(done.plannerRunId!)).toEqual(["logo-2.png"]);
    expect(fs.readFileSync(path.join(inputs.runInputsDir(done.plannerRunId!), "logo-2.png"), "utf8")).toBe(two);
    // The run's record and the board name the refused one by its own name.
    expect((runs.get(done.plannerRunId!)?.inputs as { refused: unknown[] }).refused).toEqual([{ name: "logo.png", code: "outside_roots" }]);
    expect(done.log.map((e) => e.message)).toContain("The device could not hand over logo.png (outside_roots), so no run of the team has it.");
  });

  it("leave a team given none exactly as it was: no inputs on any run, the briefs as before, an 'input missing' line read like any result", async () => {
    outcomes = [
      { summary: PLAN },
      { summary: "input missing: logo.png", filesTouched: ["index.html"] },
      { summary: "app done", filesTouched: ["app.js"] },
    ];
    const board = await team.startTeam({ goal: "Build it", title: "Named", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    expect(done).not.toHaveProperty("inputs");
    expect(starts.filter((s) => "inputs" in s)).toEqual([]);
    expect(starts.filter((s) => role(s) === "worker").map((s) => s.extraBrief)).toEqual([team.WORKER_BRIEF, team.WORKER_BRIEF]);
    expect(String(starts.find((s) => role(s) === "planner")!.extraBrief)).toMatch(/a parallelism above \d+ only waits for a seat\.$/);
    expect(done.tasks.find((t) => t.task_id === "t1")).toMatchObject({ status: "complete", result: "input missing: logo.png", review: { verdict: "accepted" } });
  });
});

describe("a plan whose task waits on one listed after it", () => {
  it("is asked for again — posted in order, the board could never take it, and the team would fail with no worker started", async () => {
    const forward = JSON.stringify([
      { task_description: "Wire app.js", depends_on: ["t2"], files_hint: ["app.js"] },
      { task_description: "Scaffold index.html", files_hint: ["index.html"] },
    ]);
    outcomes = [{ summary: forward }, { summary: PLAN }, { summary: "index", filesTouched: ["index.html"] }, { summary: "app", filesTouched: ["app.js"] }];
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    expect(starts.filter((s) => role(s) === "planner")).toHaveLength(2);
    expect(String(starts[1].task)).toContain("Task t1 depends on t2, which is listed after it");
    expect(done.log.filter((e) => e.type === "alert").map((e) => e.message)).toEqual([expect.stringMatching(/listed after it.*attempt 2 of 3/)]);
    expect(done.tasks.map((t) => [t.task_id, t.task_description])).toEqual([["t1", "Scaffold index.html"], ["t2", "Wire app.js"]]);
  });
});

describe("the planner's shape", () => {
  it("runs independent tasks one at a time when the plan asks for parallelism 1, and puts the shape on the board", async () => {
    waitsBeforeSettle = 3;
    outcomes = [
      { summary: shaped({ parallelism: 1, review: "each", rationale: "Each step builds on the last." }, PARALLEL_PLAN) },
      { summary: "index", filesTouched: ["index.html"] },
      { summary: "styles", filesTouched: ["styles.css"] },
      { summary: "app", filesTouched: ["app.js"] },
    ];
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    expect(done.shape).toEqual({ parallelism: 1, review: "each", rationale: "Each step builds on the last." });
    const workers = Object.entries(liveWorkersAtStart).filter(([id]) => (runs.get(id)!.team as { role: string }).role === "worker");
    expect(workers.map(([, n]) => n)).toEqual([0, 0, 0]);
    expect(done.log.find((e) => e.type === "shape")).toMatchObject({ actor: { kind: "planner" }, message: "Team shaped: 1 side by side, review each — Each step builds on the last." });
  });

  it("never runs more than one worker in a code project, whatever the plan asks", async () => {
    runner.resolveWorkingDirectory.mockResolvedValue({ directory: "/home/clawbox/clawbox/data/code-projects/site", projectId: "site" });
    waitsBeforeSettle = 3;
    outcomes = [{ summary: shaped({ parallelism: 3, review: "each", rationale: "" }, PARALLEL_PLAN) }, { summary: "a" }, { summary: "b" }, { summary: "c" }];
    const board = await team.startTeam({ goal: "Build it", projectId: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    expect(Object.values(liveWorkersAtStart).every((n) => n === 0)).toBe(true);
  });

  it("reviews the merged whole ONCE when the plan asks for review \"final\"", async () => {
    outcomes = [
      { summary: shaped({ parallelism: 1, review: "final", rationale: "A small change." }, PLAN) },
      { summary: "Built index.html; open it.", filesTouched: ["index.html"] },
      { summary: "Wired app.js.", filesTouched: ["app.js"] },
    ];
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    expect(starts.map(role)).toEqual(["planner", "worker", "worker", "reviewer"]);
    const final = starts[3];
    expect(final).toMatchObject({ readOnly: true, team: { id: board.id, role: "reviewer", taskId: null }, directory: "/home/clawbox/Projects/site" });
    expect(String(final.extraBrief)).toContain("you review the merged result ONCE");
    expect(String(final.task)).toContain("Review the team's whole result for its goal: Build it");
    expect(String(final.task)).toContain(`on the team's branch clawbox/${board.id}, forked from master`);
    expect(String(final.task)).toContain("t2 [complete] — Wire app.js → Wired app.js.");
    // Each task passed the rule; the one reviewer ruled on the whole.
    expect(done.tasks.map((t) => t.review?.notes)).toEqual([expect.stringMatching(/final review checks the merged result/), expect.stringMatching(/final review checks the merged result/)]);
    expect(done.finalReview).toMatchObject({ verdict: "accepted" });
    expect(done.log.map((e) => e.message)).toContain("Team → reviewing");
    expect(done.runs.filter((r) => r.role === "reviewer")).toEqual([{ id: "run-00000004", role: "reviewer", taskId: null }]);
  });

  it("sends a rejected final review's findings back to ONE task, once, and ends done when the review of the fix accepts", async () => {
    outcomes = [
      { summary: shaped({ parallelism: 1, review: "final", rationale: "" }, PLAN) },
      { summary: "index", filesTouched: ["index.html"] },
      { summary: "app", filesTouched: ["app.js"] },
      { summary: "app.js now loads the form.", filesTouched: ["app.js"] },
    ];
    reviews = [{ summary: JSON.stringify({ verdict: "rejected", notes: "app.js never loads the form in index.html." }) }, { summary: JSON.stringify({ verdict: "accepted", notes: "The form loads." }) }];
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    // The plan's two workers, the review, ONE fixer, the review of the fix.
    expect(starts.map(role)).toEqual(["planner", "worker", "worker", "reviewer", "worker", "reviewer"]);
    // t2: the task nothing else stands on — t1, which the notes also name, is not reopened under it.
    expect(starts[4]).toMatchObject({ team: { id: board.id, role: "worker", taskId: "t2" } });
    expect(String(starts[4].task)).toContain("A previous attempt was rejected: The team's final review of the MERGED result rejected it.");
    expect(String(starts[4].task)).toContain("app.js never loads the form in index.html.");
    expect(done.finalFixRounds).toBe(1);
    expect(done.finalReview).toMatchObject({ verdict: "accepted", notes: "The form loads." });
    const t2 = done.tasks.find((t) => t.task_id === "t2")!;
    expect(t2).toMatchObject({ status: "complete", attempts: 2, reviewReoffers: 1 });
    expect(done.tasks.find((t) => t.task_id === "t1")).toMatchObject({ status: "complete", attempts: 1, holds: 0 });
    const said = done.log.map((e) => e.message);
    expect(said).toContain("Final review rejected: app.js never loads the form in index.html.");
    expect(said.some((m) => m.startsWith("Task t2 re-offered for the final review's findings:"))).toBe(true);
    expect(said).toContain("Final review accepted: The form loads.");
    expect(done.error).toBeNull();
  });

  it("fails the team with the final reviewer's words when the review of the fix rejects too", async () => {
    outcomes = [{ summary: shaped({ parallelism: 1, review: "final", rationale: "" }, PLAN) }, { summary: "index", filesTouched: ["index.html"] }, { summary: "app", filesTouched: ["app.js"] }, { summary: "tried", filesTouched: ["app.js"] }];
    reviews = [{ summary: JSON.stringify({ verdict: "rejected", notes: "app.js never loads the form in index.html." }) }, { summary: JSON.stringify({ verdict: "rejected", notes: "The form still never loads." }) }];
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("failed");
    expect(done.error).toBe("The final review rejected the merged work: The form still never loads.");
    expect(done.finalReview).toMatchObject({ verdict: "rejected", notes: "The form still never loads." });
    expect(done.finalFixRounds).toBe(1);
    // One fix round, never a second.
    expect(starts.map(role)).toEqual(["planner", "worker", "worker", "reviewer", "worker", "reviewer"]);
  });

  it("accepts by rule, with an alert, when the final reviewer gives no verdict", async () => {
    outcomes = [{ summary: shaped({ parallelism: 1, review: "final", rationale: "" }, PLAN) }, { summary: "index", filesTouched: ["index.html"] }, { summary: "app", filesTouched: ["app.js"] }];
    // No verdict in the answer nor in the one re-ask (TASK-1323).
    reviews = [{ summary: "Looks great." }, { summary: "Still looks great." }];
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    expect(done.finalReview).toMatchObject({ verdict: "accepted", notes: expect.stringMatching(/^Accepted by rule/) });
    expect(done.log.filter((e) => e.type === "alert").map((e) => e.message)).toEqual([expect.stringMatching(/final reviewer gave no verdict/)]);
  });

  const unreadReview = { summary: JSON.stringify({ verdict: "accepted", notes: "" }), outputUnread: true };
  it.each([
    ["ended failed for it", [{ ...unreadReview, status: "failed" }], "run-00000004"],
    ["was read on to a verdict after the gap", [unreadReview], "run-00000004"],
    ["was the re-ask of one that gave no verdict", [{ summary: "Looks great." }, { ...unreadReview, status: "failed" }], "run-00000005"],
  ])("never accepts on a final reviewer whose output was passed over unread after a restart — one that %s: the review stays open and the team fails with an alert saying why", async (_case, answers, reviewer) => {
    outcomes = [{ summary: shaped({ parallelism: 1, review: "final", rationale: "" }, PLAN) }, { summary: "index", filesTouched: ["index.html"] }, { summary: "app", filesTouched: ["app.js"] }];
    reviews = [...answers];
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "owner" });
    const done = await finished(board.id);
    const why = `The merged work was not accepted: the output of its final reviewer (${reviewer}) could not be read after a restart.`;
    expect(done.finalReview).toBeNull();
    expect(done.status).toBe("failed");
    expect(done.error).toBe(why);
    expect(done.log.filter((e) => e.type === "alert").map((e) => e.message)).toEqual([`ALERT: ${why}`]);
  });

  it("asks the final reviewer once more, in its own session, when its answer holds no JSON object (TASK-1323)", async () => {
    const { FINAL_REVIEWER_BRIEF, REVIEWER_NUDGE } = await import("@/lib/coding-team-reviewer");
    outcomes = [{ summary: shaped({ parallelism: 1, review: "final", rationale: "" }, PLAN) }, { summary: "index", filesTouched: ["index.html"] }, { summary: "app", filesTouched: ["app.js"] }];
    reviews = [{ summary: "The goal is met: index.html and app.js work together." }, { summary: 'Sorry.\n{"verdict": "rejected", "notes": "app.js never loads the form."}' }];
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "owner" });
    const done = await finished(board.id);
    // The re-asked verdict is the review's: its rejection opens the one fix
    // round (a worker, then the review of the fix, which accepts here).
    expect(starts.map(role)).toEqual(["planner", "worker", "worker", "reviewer", "reviewer", "worker", "reviewer"]);
    expect(starts[4]).toEqual({ task: REVIEWER_NUDGE, resumeRunId: "run-00000004", source: "owner", team: { id: board.id, role: "reviewer", taskId: null }, readOnly: true, extraBrief: FINAL_REVIEWER_BRIEF });
    expect(done.log.map((e) => e.message)).toContain("Final review rejected: app.js never loads the form.");
    expect(done.finalReview).toMatchObject({ verdict: "accepted" });
    expect(done.status).toBe("done");
    expect(done.log.filter((e) => e.type === "alert")).toEqual([]);
    expect(done.log.filter((e) => e.type === "note").map((e) => e.message)).toEqual([
      'The final reviewer answered without a JSON verdict; asking it once more for the verdict alone. It answered: "The goal is met: index.html and app.js work together."',
    ]);
  });

  it("trusts the rule alone when the plan asks for review \"none\" — no reviewer run at all", async () => {
    outcomes = [{ summary: shaped({ parallelism: 2, review: "none", rationale: "Trivial edits." }, PLAN) }, { summary: "index", filesTouched: ["index.html"] }, { summary: "app", filesTouched: ["app.js"] }];
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    expect(starts.map(role)).toEqual(["planner", "worker", "worker"]);
    expect(done.tasks.map((t) => t.review?.notes)).toEqual([expect.stringMatching(/no reviewer run/), expect.stringMatching(/no reviewer run/)]);
    expect(done.finalReview).toBeNull();
  });

  it("still rejects by rule under review \"none\" for a refused write — a stray alone is a note and the task is accepted", async () => {
    outcomes = [
      { summary: shaped({ parallelism: 1, review: "none", rationale: "" }, PLAN) },
      { summary: "index", filesTouched: ["index.html", "secrets.env"], permissionDenials: 1, deniedActions: ["Write: /home/clawbox/Projects/site/.clawbox/worktrees/t1-1/secrets.env"] },
      { summary: "index again", filesTouched: ["index.html", "secrets.env"] },
      { summary: "app", filesTouched: ["app.js"] },
    ];
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    expect(done.tasks[0]).toMatchObject({ attempts: 2, rejections: 1, review: { verdict: "accepted" } });
    expect(done.log.filter((e) => e.type === "note").map((e) => e.message)).toEqual([
      "Worker run-00000002 touched files outside its task's hint: secrets.env — the reviewer judges whether they belong to the task.",
      "Worker run-00000003 touched files outside its task's hint: secrets.env — the reviewer judges whether they belong to the task.",
    ]);
    expect(done.metrics).toMatchObject({ tasksRejected: 1, tasksAcceptedFirstTry: 1 });
  });
});

describe("the project's own tests on the merged result (TASK-1321)", () => {
  // The bench's team-cli-tool, cut down: a converter CLI and a unittest suite
  // for its pairs. The CLI prints the right number and exits 1 — the suite's
  // failure is the one the team signed off over: "AssertionError: 1 != 0 : 1.609344".
  const CLI = [
    "import sys",
    "FACTORS = {('mi', 'km'): 1.609344, ('km', 'mi'): 1 / 1.609344}",
    "value, src, dst = float(sys.argv[1]), sys.argv[2], sys.argv[3]",
    "print(round(value * FACTORS[(src, dst)], 6))",
    "sys.exit(1)",
    "",
  ].join("\n");
  const CLI_TESTS = [
    "import subprocess, sys, unittest",
    "",
    "def convert(*args):",
    "    return subprocess.run([sys.executable, 'convert.py', *args], capture_output=True, text=True)",
    "",
    "class TestConvert(unittest.TestCase):",
    "    def test_mi_to_km(self):",
    "        out = convert('1', 'mi', 'km')",
    "        self.assertEqual(out.returncode, 0, out.stdout.strip())",
    "",
    "    def test_km_to_mi_prints(self):",
    "        self.assertEqual(convert('1.609344', 'km', 'mi').stdout.strip(), '1.0')",
    "",
  ].join("\n");
  // The same pairs as a module: one pair missing, so the failure's traceback
  // runs through convert.py as well as through the test.
  const MODULE = "FACTORS = {('mi', 'km'): 1.609344}\n\ndef convert(value, src, dst):\n    return round(value * FACTORS[(src, dst)], 6)\n";
  const MODULE_FIXED = "FACTORS = {('mi', 'km'): 1.609344, ('km', 'mi'): 1 / 1.609344}\n\ndef convert(value, src, dst):\n    return round(value * FACTORS[(src, dst)], 6)\n";
  const MODULE_TESTS = [
    "import unittest",
    "from convert import convert",
    "",
    "class TestConvert(unittest.TestCase):",
    "    def test_mi_to_km(self):",
    "        self.assertEqual(convert(1, 'mi', 'km'), 1.609344)",
    "",
    "    def test_km_to_mi(self):",
    "        self.assertEqual(convert(1.609344, 'km', 'mi'), 1.0)",
    "",
  ].join("\n");
  const SUITE_PLAN = JSON.stringify([
    { task_description: "Write the converter, convert.py", files_hint: ["convert.py"] },
    { task_description: "Test every pair in tests/test_convert.py", depends_on: ["t1"], files_hint: ["tests/test_convert.py"] },
  ]);

  /** The merged result on disk: the team's folder, with what its workers left there. */
  function project(files: Record<string, string>): string {
    const dir = path.join(root, "site");
    for (const [rel, body] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), body);
    }
    runner.resolveWorkingDirectory.mockResolvedValue({ directory: dir, projectId: null });
    return dir;
  }
  const notes = (done: { log: Array<{ type: string; message: string }> }) => done.log.filter((e) => e.type === "note").map((e) => e.message);

  it("is not done while the suite is red: the rejection names the failing test, the task it points at is offered once more, and a suite still red fails the team", async () => {
    project({ "convert.py": CLI, "tests/test_convert.py": CLI_TESTS });
    outcomes = [
      // The evidence's shape: workers accepted by rule, one final review over the merged whole.
      { summary: shaped({ parallelism: 1, review: "final", rationale: "A small tool." }, SUITE_PLAN) },
      { summary: "Wrote convert.py.", filesTouched: ["convert.py"] },
      { summary: "Wrote the tests.", filesTouched: ["tests/test_convert.py"] },
      { summary: "Looked again; the tests are right.", filesTouched: ["tests/test_convert.py"] },
    ];
    const board = await team.startTeam({ goal: "A unit converter CLI with a test for every pair", directory: "site", source: "owner" });
    const done = await finished(board.id);

    expect(done.status).toBe("failed");
    expect(done.error).toContain("The project's own tests fail on the merged result: python3 -m unittest discover -s tests — Ran 2 tests, FAILED (failures=1)");
    expect(done.error).toContain("Failing: test_convert.TestConvert.test_mi_to_km");
    expect(done.error).toContain("AssertionError: 1 != 0 : 1.609344");
    // The failure named tests/test_convert.py, so t2 went back — once — with the
    // failing test in the words its next worker read first; no final reviewer
    // was spent on a red tree.
    expect(starts.map(role)).toEqual(["planner", "worker", "worker", "worker"]);
    expect(starts[3].team).toMatchObject({ role: "worker", taskId: "t2" });
    const retry = String(starts[3].task);
    expect(retry).toContain("A previous attempt was rejected: The project's own tests fail on the merged result");
    expect(retry).toContain("Failing: test_convert.TestConvert.test_mi_to_km");
    expect(retry).toContain("First failure: AssertionError: 1 != 0 : 1.609344");
    expect(retry).toContain("run `python3 -m unittest discover -s tests` yourself");
    expect(done.tasks.map((t) => [t.task_id, t.attempts, t.rejections])).toEqual([["t1", 1, 0], ["t2", 2, 1]]);
    expect(done.log.find((e) => e.type === "review" && e.message.startsWith("Task t2 rejected"))).toMatchObject({ actor: { kind: "reviewer" } });
    expect(notes(done)).toEqual([
      expect.stringMatching(/^The project's own tests fail on the merged result: .*test_mi_to_km\. Offered once more: t2\.$/),
      expect.stringMatching(/^The project's own tests fail on the merged result: .*test_mi_to_km\.$/),
    ]);
    expect(done.finalReview).toBeNull();
    // A red suite is a rejection, never an alert toward the team's ceiling.
    expect(done.alerts).toBe(0);
  });

  it("finishes once the re-attempt turns the suite green — whatever the review shape", async () => {
    const dir = project({ "convert.py": MODULE, "tests/test_convert.py": MODULE_TESTS });
    outcomes = [
      { summary: SUITE_PLAN },
      { summary: "Wrote convert.py.", filesTouched: ["convert.py"] },
      { summary: "Wrote the tests.", filesTouched: ["tests/test_convert.py"] },
      { summary: "Added km → mi.", filesTouched: ["convert.py"] },
      { summary: "The tests stand.", filesTouched: ["tests/test_convert.py"] },
    ];
    // t1's second worker is the one that fixes the module.
    let t1Workers = 0;
    runner.startRun.mockImplementation(async (input: Record<string, unknown>) => {
      const who = input.team as { role: string; taskId: string | null };
      if (who.role === "worker" && who.taskId === "t1" && ++t1Workers === 2) fs.writeFileSync(path.join(dir, "convert.py"), MODULE_FIXED);
      return fakeRun(input);
    });
    const board = await team.startTeam({ goal: "A unit converter", directory: "site", source: "owner" });
    const done = await finished(board.id);

    expect(done.status).toBe("done");
    // The KeyError's traceback ran through both files: both tasks went back, in
    // dependency order, each reviewed as any task is.
    expect(starts.map(role)).toEqual(["planner", "worker", "reviewer", "worker", "reviewer", "worker", "reviewer", "worker", "reviewer"]);
    expect(done.tasks.map((t) => [t.task_id, t.status, t.attempts, t.rejections])).toEqual([["t1", "complete", 2, 1], ["t2", "complete", 2, 1]]);
    expect(String(starts[5].task)).toContain("Failing: test_convert.TestConvert.test_km_to_mi");
    expect(notes(done)).toEqual([
      expect.stringMatching(/^The project's own tests fail on the merged result: python3 -m unittest discover -s tests — Ran 2 tests, FAILED \(errors=1\)\. Failing: test_convert\.TestConvert\.test_km_to_mi\. Offered once more: t1, t2\.$/),
      "The project's own tests pass on the merged result: python3 -m unittest discover -s tests — Ran 2 tests, OK.",
    ]);
  });

  it("is accepted when the suite passes, and the final reviewer is told so", async () => {
    project({ "convert.py": MODULE_FIXED, "tests/__init__.py": "", "tests/test_convert.py": MODULE_TESTS });
    outcomes = [
      { summary: shaped({ parallelism: 1, review: "final", rationale: "" }, SUITE_PLAN) },
      { summary: "Wrote convert.py.", filesTouched: ["convert.py"] },
      { summary: "Wrote the tests.", filesTouched: ["tests/test_convert.py"] },
    ];
    const board = await team.startTeam({ goal: "A unit converter", directory: "site", source: "owner" });
    const done = await finished(board.id);

    expect(done.status).toBe("done");
    expect(runner.suiteSandbox).toHaveBeenCalledTimes(1);
    expect(starts.map(role)).toEqual(["planner", "worker", "worker", "reviewer"]);
    // tests/ is a package here, so discovery starts at the top.
    expect(String(starts[3].task)).toContain("The harness ran the project's own tests on the merged result and they pass: python3 -m unittest discover — Ran 2 tests, OK.");
    expect(done.finalReview).toMatchObject({ verdict: "accepted" });
    expect(notes(done)).toEqual(["The project's own tests pass on the merged result: python3 -m unittest discover — Ran 2 tests, OK."]);
    expect(done.tasks.map((t) => t.attempts)).toEqual([1, 1]);
  });

  it("changes nothing for a project with no test suite", async () => {
    project({ "index.html": "<!doctype html><title>Site</title>", "app.js": "console.log('hi');\n" });
    outcomes = [
      { summary: shaped({ parallelism: 1, review: "final", rationale: "" }, PLAN) },
      { summary: "index", filesTouched: ["index.html"] },
      { summary: "app", filesTouched: ["app.js"] },
    ];
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "owner" });
    const done = await finished(board.id);

    expect(done.status).toBe("done");
    expect(runner.suiteSandbox).not.toHaveBeenCalled();
    expect(starts.map(role)).toEqual(["planner", "worker", "worker", "reviewer"]);
    expect(String(starts[3].task)).not.toContain("own tests");
    expect(notes(done)).toEqual([]);
    expect(done.finalReview).toMatchObject({ verdict: "accepted" });
  });

  it("sends a red suite's suspect straight back to a worker — a re-offer with a try left calls no lead, even on a dynamic team", async () => {
    runner.getTeamDynamic.mockResolvedValue(true);
    project({ "convert.py": CLI, "tests/test_convert.py": CLI_TESTS });
    outcomes = [
      { summary: shaped({ parallelism: 1, review: "final", rationale: "" }, SUITE_PLAN) },
      { summary: "Wrote convert.py.", filesTouched: ["convert.py"] },
      { summary: "Wrote the tests.", filesTouched: ["tests/test_convert.py"] },
      { summary: "Looked again.", filesTouched: ["tests/test_convert.py"] },
    ];
    const board = await team.startTeam({ goal: "A unit converter CLI", directory: "site", source: "owner" });
    const done = await finished(board.id);

    expect(done.status).toBe("failed");
    expect(starts.map(role)).toEqual(["planner", "worker", "worker", "worker"]);
    expect(starts[3].team).toMatchObject({ role: "worker", taskId: "t2" });
    expect(String(starts[3].task)).toContain("A previous attempt was rejected: The project's own tests fail on the merged result");
    expect(String(starts[3].task)).toContain("test_convert.TestConvert.test_mi_to_km");
    expect(done.metrics.leadRuns).toBe(0);
  });
});

describe("the team's figures", () => {
  it("adds up every run's tokens from its own record and stops the clock when the team settles — on the board and in the view", async () => {
    outcomes = [
      { summary: PLAN, tokensUsed: 1_000 },
      { summary: "index", filesTouched: ["index.html"], tokensUsed: 20_000 },
      { summary: "app", filesTouched: ["app.js"], tokensUsed: 30_000 },
    ];
    reviews = [
      { summary: JSON.stringify({ verdict: "rejected", notes: "No <title>." }), tokensUsed: 4_000 },
      { summary: JSON.stringify({ verdict: "accepted", notes: "" }), tokensUsed: 5_000 },
      { summary: JSON.stringify({ verdict: "accepted", notes: "" }), tokensUsed: 6_000 },
    ];
    // t1's first try is rejected: its second worker takes the third outcome, t2 the default.
    outcomes.splice(2, 0, { summary: "index with a title", filesTouched: ["index.html"], tokensUsed: 7_000 });
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    expect(done.runs.map((r) => [r.role, r.tokens])).toEqual([
      ["planner", 1_000], ["worker", 20_000], ["reviewer", 4_000], ["worker", 7_000], ["reviewer", 5_000], ["worker", 30_000], ["reviewer", 6_000],
    ]);
    expect(done.metrics).toMatchObject({
      plannerRuns: 1, workerRuns: 3, reviewerRuns: 3, leadRuns: 0,
      tasksPlanned: 2, tasksAdded: 0, tasksRetired: 0, tasksAcceptedFirstTry: 1, tasksRejected: 1,
      tokensUsed: 73_000,
    });
    expect(done.finishedAt).toEqual(expect.any(Number));
    expect(done.metrics.wallMs).toBe(done.finishedAt! - done.createdAt);
    const onDisk = JSON.parse(fs.readFileSync(path.join(root, "data", "coding-team", `${board.id}.json`), "utf8"));
    expect(onDisk.metrics).toEqual(done.metrics);
  });

  it("copies each run's tokens by kind from its own record onto the cast list and adds them up, in total and by role", async () => {
    const kind = (input: number, output: number, cacheCreation: number, cacheRead: number) => ({ input, output, cacheCreation, cacheRead });
    outcomes = [
      { summary: PLAN, tokensUsed: 1_100, tokenBreakdown: kind(600, 100, 400, 0) },
      { summary: "index", filesTouched: ["index.html"], tokensUsed: 20_000, tokenBreakdown: kind(2_000, 500, 1_500, 16_000) },
      { summary: "app", filesTouched: ["app.js"], tokensUsed: 30_000, tokenBreakdown: kind(3_000, 700, 1_300, 25_000) },
    ];
    reviews = [
      { summary: JSON.stringify({ verdict: "accepted", notes: "" }), tokensUsed: 5_000, tokenBreakdown: kind(1_000, 200, 0, 3_800) },
      // A record without the field: its total counts, its kinds stay off the cast list.
      { summary: JSON.stringify({ verdict: "accepted", notes: "" }), tokensUsed: 6_000 },
    ];
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    expect(done.runs.map((r) => [r.role, r.tokens, r.tokenBreakdown])).toEqual([
      ["planner", 1_100, kind(600, 100, 400, 0)],
      ["worker", 20_000, kind(2_000, 500, 1_500, 16_000)],
      ["reviewer", 5_000, kind(1_000, 200, 0, 3_800)],
      ["worker", 30_000, kind(3_000, 700, 1_300, 25_000)],
      ["reviewer", 6_000, undefined],
    ]);
    expect(done.metrics.tokensUsed).toBe(62_100);
    expect(done.metrics.tokenBreakdown).toEqual(kind(6_600, 1_500, 3_200, 44_800));
    expect(done.metrics.tokenBreakdownByRole).toEqual({
      planner: kind(600, 100, 400, 0),
      worker: kind(5_000, 1_200, 2_800, 41_000),
      reviewer: kind(1_000, 200, 0, 3_800),
      lead: kind(0, 0, 0, 0),
    });
    const onDisk = JSON.parse(fs.readFileSync(path.join(root, "data", "coding-team", `${board.id}.json`), "utf8"));
    expect(onDisk.runs.map((r: { tokenBreakdown?: unknown }) => r.tokenBreakdown)).toEqual(done.runs.map((r) => r.tokenBreakdown));
    expect(onDisk.metrics).toEqual(done.metrics);
  });
});

describe("the worker's brief: when to use team_message", () => {
  it("names the sibling, lead and owner triggers in that order, and still forbids progress reports and acknowledgements", () => {
    const brief = team.WORKER_BRIEF;
    // A sibling, for a contract a teammate owns — by the run id the task text lists.
    expect(brief).toContain('to="sibling"');
    expect(brief).toContain("under 'Teammates at work now'");
    expect(brief).toContain("needs a file, a name, a schema or an API shape that a teammate owns");
    expect(brief).toContain("answer it once with the exact answer");
    // The lead, for a task on the board that is wrong for the goal.
    expect(brief).toContain('to="lead"');
    expect(brief).toContain("already done, it duplicates yours, or it cannot be done as written");
    // The owner's assistant, only for the owner's decision.
    expect(brief).toMatch(/owner's assistant \(to="owner_agent"\) only for a decision only the owner can take/);
    expect(brief.indexOf('to="sibling"')).toBeLessThan(brief.indexOf('to="lead"'));
    expect(brief.indexOf('to="lead"')).toBeLessThan(brief.indexOf('to="owner_agent"'));
    expect(brief).toContain("Never send a team_message for progress reports");
    expect(brief).toContain("never to acknowledge a message a teammate sent you");
  });

  it("says the worker's files count only once committed on its branch, and that its own commit is welcome", () => {
    expect(team.WORKER_BRIEF).toContain("Your files count only once they are committed on your branch");
    expect(team.WORKER_BRIEF).toContain("a `git add` and `git commit` of your files in your own folder before your final message is welcome");
  });

  it("puts scratch files in the evidence folder only — never in /tmp, never beside the project", () => {
    expect(team.WORKER_BRIEF).toContain("Scratch files go in your evidence folder only — never in /tmp, never beside the project. A write anywhere else is refused, and a refused write counts against your task.");
  });

  // TASK-3113: Claude Code refuses every read after a `cd` into a [locale]
  // folder while deny rules exist; naming the path in the command passes.
  it("tells the worker never to cd into a folder with [ ] in its name, and what to do instead", () => {
    expect(team.WORKER_BRIEF).toContain("Never `cd` into a folder whose name has [ ] in it (a Next.js `[locale]`)");
    expect(team.WORKER_BRIEF).toContain("Name the path in the command instead");
  });
});

describe("a second team: queued, not refused", () => {
  const ONE_TASK = JSON.stringify([{ task_description: "Scaffold index.html", files_hint: ["index.html"] }]);

  it("waits on disk with its place while one works, and starts by itself when that one settles", async () => {
    inSite();
    outcomes = [
      { summary: ONE_TASK },
      { summary: "index done", filesTouched: ["index.html"], writes: { "index.html": "<h1>1</h1>\n" } },
      { summary: ONE_TASK },
      { summary: "index done again", filesTouched: ["index.html"], writes: { "index.html": "<h1>2</h1>\n" } },
    ];
    // The first team's planner holds until the second has been asked for.
    const hold: { release?: () => void } = {};
    const plain = runner.waitForRun.getMockImplementation()!;
    runner.waitForRun.mockImplementationOnce((id: string) => new Promise((r) => { hold.release = () => r(plain(id, 0)); }));
    const first = await team.startTeam({ goal: "Build it", directory: "site", source: "owner" });
    const second = await team.startTeam({ goal: "Build it again", directory: "site", source: "agent" });
    expect(second).toMatchObject({ status: "queued", queuePosition: 1 });
    // Read back from disk, a queued team is not an orphan of a restart.
    expect(team.getTeam(second.id)).toMatchObject({ status: "queued", queuePosition: 1 });
    expect(team.listTeams().find((t) => t.id === second.id)).toMatchObject({ status: "queued", queuePosition: 1 });
    // The planner reaches its wait a few ticks after the start: release it once it is there.
    for (let i = 0; i < 500 && !hold.release; i++) await new Promise((r) => setTimeout(r, 10));
    hold.release!();

    expect((await finished(first.id)).status).toBe("done");
    const done = await finished(second.id);
    expect(done.status).toBe("done");
    expect(done.log.map((e) => e.message)).toEqual(expect.arrayContaining([
      `Team → queued: Waiting for team ${first.id} to finish`,
      "Team → planning: Its turn in the queue came",
    ]));
    expect(done.queuePosition).toBeUndefined();
  });

  it("is taken out of the queue by the owner's cancel alone, never by a stop", async () => {
    let release: () => void = () => {};
    runner.waitForRun.mockImplementationOnce(() => new Promise((r) => { release = () => r(runs.get("run-00000001")); }));
    const first = await team.startTeam({ goal: "g", source: "owner" });
    const second = await team.startTeam({ goal: "h", source: "agent" });
    expect(() => team.stopTeam(second.id)).toThrow(/Only the owner can cancel a queued team/);
    const canceled = team.cancelQueuedTeam(second.id);
    expect(canceled.status).toBe("stopped");
    expect(canceled.log[canceled.log.length - 1]).toMatchObject({ actor: { kind: "owner" }, message: "Team → stopped: Canceled by the owner before it started" });
    Object.assign(runs.get("run-00000001")!, { status: "completed", summary: "nope" });
    outcomes = [{ summary: "nope" }];
    release();
    await finished(first.id);
    // Canceled stays canceled: nothing started it when the box came free.
    expect(team.getTeam(second.id)?.status).toBe("stopped");
  });

  it("queues any number behind the one at work, and the list still shows that one (TASK-4006)", async () => {
    let release: () => void = () => {};
    runner.waitForRun.mockImplementationOnce(() => new Promise((r) => { release = () => r(runs.get("run-00000001")); }));
    const board = await import("@/lib/coding-team-board");
    const over = board.createBoard({ goal: "Finished", projectId: null, directory: site, source: "owner" }, { kind: "owner" });
    board.setTeamStatus(over, { kind: "system" }, "done", "Done");
    board.saveBoard(over);
    const first = await team.startTeam({ goal: "g", source: "owner" });
    const waiting: string[] = [];
    for (let i = 1; i <= 25; i++) {
      const next = await team.startTeam({ goal: `waiting ${i}`, source: "agent" });
      expect(next).toMatchObject({ status: "queued", queuePosition: i });
      waiting.push(next.id);
    }
    const listed = team.listTeams();
    expect(listed.find((t) => t.id === first.id)).toMatchObject({ status: expect.stringMatching(/^(planning|working|reviewing)$/) });
    expect(listed.filter((t) => t.status === "queued").map((t) => t.id).sort()).toEqual([...waiting].sort());
    // Nor does the queue push a finished one out (TASK-4111).
    expect(listed.map((t) => t.id)).toContain(over.id);
    for (const id of waiting) team.cancelQueuedTeam(id);
    Object.assign(runs.get("run-00000001")!, { status: "completed", summary: "nope" });
    outcomes = [{ summary: "nope" }];
    release();
    await finished(first.id);
  });

  it("is started at boot when it was waiting at a restart", async () => {
    // What a restart leaves: a queued board on disk and no team in this process.
    const board = await import("@/lib/coding-team-board");
    const queued = board.createBoard({ goal: "Build it", projectId: null, directory: site, source: "owner" }, { kind: "owner" });
    board.setTeamStatus(queued, { kind: "system" }, "queued", "Waiting for team team-00000000 to finish");
    board.saveBoard(queued);
    outcomes = [{ summary: ONE_TASK }, { summary: "index done", filesTouched: ["index.html"], writes: { "index.html": "<h1>1</h1>\n" } }];
    expect(team.getTeam(queued.id)?.status).toBe("queued");
    const started = await team.startNextQueuedTeam();
    expect(started?.id).toBe(queued.id);
    expect((await finished(queued.id)).status).toBe("done");
  });

  it("waits while the coding agent is switched off rather than failing", async () => {
    const board = await import("@/lib/coding-team-board");
    const queued = board.createBoard({ goal: "Build it", projectId: null, directory: "/home/clawbox/Projects/site", source: "owner" }, { kind: "owner" });
    board.setTeamStatus(queued, { kind: "system" }, "queued", "Waiting");
    board.saveBoard(queued);
    runner.isCodingAgentEnabled.mockResolvedValue(false);
    expect(await team.startNextQueuedTeam()).toBeNull();
    expect(team.getTeam(queued.id)?.status).toBe("queued");
  });
});


describe("teams at once and teams per project", () => {
  const ONE_TASK = JSON.stringify([{ task_description: "Scaffold index.html", files_hint: ["index.html"] }]);
  // One answer that serves a planner (its plan) and a single run (its file)
  // alike: which team's run starts next is not fixed, and the fake runner
  // hands outcomes out in start order.
  const ANY = { summary: ONE_TASK, filesTouched: ["index.html"], writes: { "index.html": "<h1>1</h1>\n" } };
  const proj = (name: string) => path.join(root, "Projects", name);

  beforeEach(() => {
    // A folder name is a folder of its own in the project folder.
    runner.resolveWorkingDirectory.mockImplementation(async (input: { directory?: string | null }) => ({ directory: proj(String(input.directory)), projectId: null }));
  });

  /** Every planner's wait held until `release()`: the teams stay at work meanwhile. */
  function holdPlanners(): { release: () => void; held: () => number } {
    const waiting: Array<() => void> = [];
    let open = false;
    const plain = runner.waitForRun.getMockImplementation()!;
    runner.waitForRun.mockImplementation((id: string, ms: number) => {
      const role = (runs.get(id)?.team as { role?: string } | null)?.role;
      if (open || role !== "planner") return plain(id, ms);
      return new Promise((r) => waiting.push(() => r(plain(id, ms))));
    });
    return { release: () => { open = true; waiting.splice(0).forEach((go) => go()); }, held: () => waiting.length };
  }

  async function plannersHeld(gate: { held: () => number }, n: number): Promise<void> {
    for (let i = 0; i < 500 && gate.held() < n; i++) await new Promise((r) => setTimeout(r, 10));
    expect(gate.held()).toBe(n);
  }

  it("keeps today's one team at a time by default: a team for another project waits too", async () => {
    const gate = holdPlanners();
    outcomes = [ANY, ANY, ANY, ANY];
    const first = await team.startTeam({ goal: "Build a", directory: "a", source: "owner" });
    const second = await team.startTeam({ goal: "Build b", directory: "b", source: "owner" });
    expect(second).toMatchObject({ status: "queued", queuePosition: 1 });
    await plannersHeld(gate, 1);
    gate.release();
    expect((await finished(first.id)).status).toBe("done");
    const done = await finished(second.id);
    expect(done.status).toBe("done");
    expect(done.log.map((e) => e.message)).toContain(`Team → queued: Waiting for team ${first.id} to finish`);
  });

  it("with two at once, works for two projects side by side", async () => {
    runner.getTeamsAtOnce.mockResolvedValue(2);
    const gate = holdPlanners();
    outcomes = [ANY, ANY, ANY, ANY];
    const first = await team.startTeam({ goal: "Build a", directory: "a", source: "owner" });
    const second = await team.startTeam({ goal: "Build b", directory: "b", source: "owner" });
    expect(second.status).toBe("planning");
    // Both planners at work at once, each in its own project.
    await plannersHeld(gate, 2);
    expect(starts.filter((s) => (s.team as { role?: string } | null)?.role === "planner").map((s) => s.directory).sort()).toEqual([proj("a"), proj("b")]);
    gate.release();
    expect((await finished(first.id)).status).toBe("done");
    expect((await finished(second.id)).status).toBe("done");
  });

  it("with one per project, a second team for the same project waits for the first while there is room, and starts when it settles", async () => {
    runner.getTeamsAtOnce.mockResolvedValue(2);
    const gate = holdPlanners();
    outcomes = [ANY, ANY, ANY, ANY, ANY, ANY];
    const first = await team.startTeam({ goal: "Build it", directory: "site", source: "owner" });
    const second = await team.startTeam({ goal: "Build it again", directory: "site", source: "owner" });
    expect(second).toMatchObject({ status: "queued", queuePosition: 1 });
    // A team for another project is not held up by the one waiting for its project.
    const other = await team.startTeam({ goal: "Build b", directory: "b", source: "owner" });
    expect(other.status).toBe("planning");
    await plannersHeld(gate, 2);
    gate.release();
    expect((await finished(first.id)).status).toBe("done");
    expect((await finished(other.id)).status).toBe("done");
    const done = await finished(second.id);
    expect(done.status).toBe("done");
    expect(done.directory).toBe(proj("site"));
    expect(done.log.map((e) => e.message)).toEqual(expect.arrayContaining([
      `Team → queued: Waiting for team ${first.id} to finish`,
      "Team → planning: Its turn in the queue came",
    ]));
  });

  it("with several per project, both work in one project at once, the second in a copy of its own on its own branch", async () => {
    runner.getTeamsAtOnce.mockResolvedValue(2);
    runner.getTeamsPerProject.mockResolvedValue("multi");
    // The project is a git repository's own checkout: a copy can be made of it.
    fs.mkdirSync(path.join(proj("site"), ".git"), { recursive: true });
    const gate = holdPlanners();
    outcomes = [{ summary: PLAN }, { summary: PLAN }];
    const first = await team.startTeam({ goal: "Build it", directory: "site", source: "owner" });
    const second = await team.startTeam({ goal: "Build it again", directory: "site", source: "owner" });
    expect(second.status).toBe("planning");
    expect(second.copyOf).toBe(proj("site"));
    await plannersHeld(gate, 2);
    const copy = path.join(proj("site"), ".clawbox", "worktrees", second.id);
    // Its planner already read its copy, never the folder the first team works in.
    expect(starts.filter((s) => (s.team as { id?: string; role?: string } | null)?.role === "planner").map((s) => s.directory).sort()).toEqual([proj("site"), copy].sort());
    expect(plumbing.ensureTeamBranch).toHaveBeenCalledWith(proj("site"), second.id, expect.any(Function), copy);
    gate.release();
    const a = await finished(first.id);
    const b = await finished(second.id);
    expect([a.status, b.status]).toEqual(["done", "done"]);
    expect(a.directory).toBe(proj("site"));
    expect(b).toMatchObject({ directory: copy, copyOf: proj("site"), branch: `clawbox/${second.id}` });
    // The first made its branch in the project folder itself; the second was on its own from the copy.
    expect(plumbing.ensureTeamBranch.mock.calls.filter((c) => c[1] === first.id)).toEqual([[proj("site"), first.id, expect.any(Function)]]);
    expect(plumbing.ensureTeamBranch.mock.calls.filter((c) => c[1] === second.id)).toHaveLength(1);
    // Never the same folder or branch: each team's workers and merges stay in its own checkout.
    for (const [t, dir] of [[a, proj("site")], [b, copy]] as const) {
      const workers = starts.filter((s) => (s.team as { id?: string; role?: string } | null)?.id === t.id && (s.team as { role?: string }).role === "worker");
      expect(workers.length).toBe(2);
      for (const w of workers) expect(String(w.directory).startsWith(`${dir}/.clawbox/worktrees/t`)).toBe(true);
      const merges = plumbing.mergeWorkerBranch.mock.calls.filter((c) => String(c[1]).startsWith(`clawbox/${t.id}-`));
      expect(merges.length).toBe(2);
      for (const m of merges) expect(m[0]).toBe(dir);
    }
  });

  it("with several per project, the second team's copy gets the project's node_modules as hard links: an install there leaves the project's untouched", async () => {
    // Its copy had a LINK to the project's node_modules, so a package install
    // in the copy rewrote the project's own tree; a run's copy never did.
    runner.getTeamsAtOnce.mockResolvedValue(2);
    runner.getTeamsPerProject.mockResolvedValue("multi");
    fs.mkdirSync(path.join(proj("site"), ".git"), { recursive: true });
    const theirs = path.join(proj("site"), "node_modules", "left-pad", "index.js");
    fs.mkdirSync(path.dirname(theirs), { recursive: true });
    fs.writeFileSync(theirs, "module.exports = 1;\n");
    const before = fs.readFileSync(theirs);
    // The copy is a folder once its branch is made, as a real worktree is.
    plumbing.ensureTeamBranch.mockImplementation(async (_dir: string, teamId: string, _recorded: unknown, copy?: string) => {
      if (copy) fs.mkdirSync(copy, { recursive: true });
      return { ok: true, branch: `clawbox/${teamId}`, base: "master" };
    });
    const gate = holdPlanners();
    outcomes = [{ summary: PLAN }, { summary: PLAN }];
    const first = await team.startTeam({ goal: "Build it", directory: "site", source: "owner" });
    const second = await team.startTeam({ goal: "Build it again", directory: "site", source: "owner" });
    expect(second.copyOf).toBe(proj("site"));
    await plannersHeld(gate, 2);
    const tree = path.join(proj("site"), ".clawbox", "worktrees", second.id, "node_modules");
    // A real folder inside the copy, not a link out of it...
    expect(fs.lstatSync(tree).isSymbolicLink()).toBe(false);
    expect(fs.lstatSync(tree).isDirectory()).toBe(true);
    // ...whose files are the project's own bytes on disk (one inode, two names)...
    const mine = path.join(tree, "left-pad", "index.js");
    expect(fs.statSync(mine).ino).toBe(fs.statSync(theirs).ino);
    // ...so an install there, which replaces a file (unlink, then write), leaves the project's as it was.
    fs.unlinkSync(mine);
    fs.writeFileSync(mine, "module.exports = 2;\n");
    expect(fs.readFileSync(theirs).equals(before)).toBe(true);
    gate.release();
    expect((await finished(first.id)).status).toBe("done");
    expect((await finished(second.id)).status).toBe("done");
  });

  it("with several per project, a team in a copy whose plan is one run runs it from the copy, on its own branch, and is done", async () => {
    // A lab board: team D works in the project folder (on its branch); team F
    // starts beside it in a copy, its plan is one task. Its run started from
    // the project folder, its merge home met D's branch there, and F failed.
    runner.getTeamsAtOnce.mockResolvedValue(2);
    runner.getTeamsPerProject.mockResolvedValue("multi");
    fs.mkdirSync(path.join(proj("site"), ".git"), { recursive: true });
    const inCopy = (dir: unknown) => /\/\.clawbox\/worktrees\/team-[a-z0-9]{8}$/.test(String(dir));
    let first = "";
    runner.startRun.mockImplementation(async (input: Record<string, unknown>) => {
      const run = fakeRun(input);
      const t = input.team as { role?: string } | null;
      const at = Number(run.outcomeAt);
      if (t?.role === "planner") outcomes[at] = { summary: inCopy(input.directory) ? JSON.stringify([{ task_description: "Create zeta.txt", files_hint: ["zeta.txt"] }]) : PLAN };
      else if (!t) {
        // The run's merge home as the real settle makes it: into the checkout
        // it started from, onto the branch it forked from.
        const dir = String(input.directory);
        const base = typeof input.baseBranch === "string" ? input.baseBranch : null;
        const worktree = { path: `${dir}/.clawbox/worktrees/${run.id}`, branch: `clawbox/${run.id}`, base: base ?? "master", project: dir, removed: true, branchRemoved: false };
        outcomes[at] = inCopy(dir) && base === `clawbox/${path.basename(dir)}`
          ? { summary: "Created zeta.txt.", writes: { "zeta.txt": "zeta\n" }, worktree: { ...worktree, result: { kind: "merged", reason: null, detail: null, base, commit: "abc1234" } } }
          : { summary: "Created zeta.txt.", worktree: { ...worktree, result: { kind: "unmerged", reason: "not_on_base", detail: `the project is on clawbox/${first}, the branch of a coding team that is still working`, base: null, commit: null } } };
      }
      return run;
    });
    const gate = holdPlanners();
    const d = await team.startTeam({ goal: "Build it", directory: "site", source: "owner" });
    first = d.id;
    const f = await team.startTeam({ goal: "Create zeta.txt", directory: "site", source: "agent" });
    expect(f.copyOf).toBe(proj("site"));
    await plannersHeld(gate, 2);
    gate.release();
    const copy = path.join(proj("site"), ".clawbox", "worktrees", f.id);
    const done = await finished(f.id);
    expect(done).toMatchObject({ status: "done", error: null, singleRun: true, directory: copy, copyOf: proj("site"), branch: `clawbox/${f.id}` });
    expect(done.unlanded ?? null).toBeNull();
    expect(done.tasks[0]).toMatchObject({ status: "complete", review: { verdict: "accepted" } });
    // Its one run: from the copy, forked from the team's branch the copy is on
    // — a local branch, so its pull request is for the project's base the team
    // recorded, never for the team's branch.
    const single = starts.filter((s) => !s.team);
    expect(single).toEqual([expect.objectContaining({ directory: copy, baseBranch: `clawbox/${f.id}`, prBase: "master" })]);
    expect(fs.readFileSync(path.join(copy, "zeta.txt"), "utf8")).toBe("zeta\n");
    expect(fs.existsSync(path.join(proj("site"), "zeta.txt"))).toBe(false);
    // The copy and its branch stay: nothing of F's is removed.
    expect(plumbing.removeWorktree.mock.calls.filter((c) => c[0] === proj("site") && c[1] === copy)).toEqual([]);
    // The chat is told where the work is.
    await vi.waitFor(() => expect(gateway.gatewayWsChatSendMain).toHaveBeenCalledTimes(1));
    expect(String((gateway.gatewayWsChatSendMain.mock.calls[0] as unknown[])[0])).toContain(`The work is on branch clawbox/${f.id}, in the team's own copy of the project, not in the project folder.`);
    // D is untouched: done in the project folder, its merges there.
    const a = await finished(d.id);
    expect(a).toMatchObject({ status: "done", directory: proj("site"), branch: `clawbox/${d.id}` });
    for (const m of plumbing.mergeWorkerBranch.mock.calls) expect(m[0]).toBe(proj("site"));
  });

  it("with several per project, a copy team's one run that opens a pull request: the board and the chat name the run's branch, for its pull request", async () => {
    // Its settle parks the run's branch for the pull request instead of
    // merging it into the team's branch, so the team's branch does not hold it.
    runner.getTeamsAtOnce.mockResolvedValue(2);
    runner.getTeamsPerProject.mockResolvedValue("multi");
    fs.mkdirSync(path.join(proj("site"), ".git"), { recursive: true });
    const inCopy = (dir: unknown) => /\/\.clawbox\/worktrees\/team-[a-z0-9]{8}$/.test(String(dir));
    let single = "";
    runner.startRun.mockImplementation(async (input: Record<string, unknown>) => {
      const run = fakeRun(input);
      const t = input.team as { role?: string } | null;
      const at = Number(run.outcomeAt);
      if (t?.role === "planner") outcomes[at] = { summary: inCopy(input.directory) ? JSON.stringify([{ task_description: "Create zeta.txt", files_hint: ["zeta.txt"] }]) : PLAN };
      else if (!t) {
        single = String(run.id);
        const dir = String(input.directory);
        Object.assign(run, { pr: { phase: "waiting", number: 7, url: "https://github.com/o/r/pull/7", branch: `clawbox/${run.id}`, base: "master" } });
        outcomes[at] = { summary: "Created zeta.txt.", writes: { "zeta.txt": "zeta\n" }, worktree: { path: `${dir}/.clawbox/worktrees/${run.id}`, branch: `clawbox/${run.id}`, base: String(input.baseBranch), project: dir, removed: true, branchRemoved: false } };
      }
      return run;
    });
    const gate = holdPlanners();
    const d = await team.startTeam({ goal: "Build it", directory: "site", source: "owner" });
    const f = await team.startTeam({ goal: "Create zeta.txt", directory: "site", source: "agent" });
    expect(f.copyOf).toBe(proj("site"));
    await plannersHeld(gate, 2);
    gate.release();
    const done = await finished(f.id);
    expect(done).toMatchObject({ status: "done", singleRun: true, copyOf: proj("site"), branch: `clawbox/${single}` });
    await vi.waitFor(() => expect(gateway.gatewayWsChatSendMain).toHaveBeenCalledTimes(1));
    const line = String((gateway.gatewayWsChatSendMain.mock.calls[0] as unknown[])[0]);
    expect(line).toContain(`The work is on branch clawbox/${single}, for its pull request, not in the project folder.`);
    expect(line).not.toContain("in the team's own copy");
    expect((await finished(d.id)).status).toBe("done");
  });

  it("with several per project, a multi-folder project's home gets no copy: a second team there waits for the first, then works in the folder", async () => {
    runner.getTeamsAtOnce.mockResolvedValue(2);
    runner.getTeamsPerProject.mockResolvedValue("multi");
    // The home is one of the project's repositories, so a copy could be made of
    // it — and a run started from that copy would get that one repository alone.
    fs.mkdirSync(path.join(proj("home"), ".git"), { recursive: true });
    runner.getDefaultDirectory.mockResolvedValue(path.join(root, "Projects"));
    multiFolders.list = { home: [{ folder: "home" }, { folder: "api" }] };
    const gate = holdPlanners();
    outcomes = [ANY, ANY, ANY, ANY];
    const first = await team.startTeam({ goal: "Build it", directory: "home", source: "owner" });
    const second = await team.startTeam({ goal: "Build it again", directory: "home", source: "owner" });
    expect(second).toMatchObject({ status: "queued", queuePosition: 1 });
    expect(second.copyOf).toBeUndefined();
    await plannersHeld(gate, 1);
    gate.release();
    expect((await finished(first.id)).status).toBe("done");
    const done = await finished(second.id);
    expect(done).toMatchObject({ status: "done", directory: proj("home") });
    expect(done.copyOf).toBeUndefined();
    expect(done.log.map((e) => e.message)).toContain(`Team → queued: Waiting for team ${first.id} to finish`);
    expect(plumbing.ensureTeamBranch.mock.calls.filter((c) => c[3] !== undefined)).toEqual([]);
  });

  it("with several per project, a team stopped while its copy is made leaves neither the copy nor its branch behind", async () => {
    runner.getTeamsAtOnce.mockResolvedValue(2);
    runner.getTeamsPerProject.mockResolvedValue("multi");
    fs.mkdirSync(path.join(proj("site"), ".git"), { recursive: true });
    const gate = holdPlanners();
    outcomes = [ANY, ANY];
    // The copy is made only once the owner's stop is in.
    let made: () => void = () => undefined;
    const making = new Promise<void>((r) => { made = r; });
    plumbing.ensureTeamBranch.mockImplementation(async (_dir: string, teamId: string, _recorded: unknown, copy?: string) => {
      if (copy) await making;
      return { ok: true, branch: `clawbox/${teamId}`, base: "master" };
    });
    const first = await team.startTeam({ goal: "Build it", directory: "site", source: "owner" });
    const second = await team.startTeam({ goal: "Build it again", directory: "site", source: "owner" });
    expect(second.copyOf).toBe(proj("site"));
    const copy = path.join(proj("site"), ".clawbox", "worktrees", second.id);
    expect(team.stopTeam(second.id).status).toBe("stopped");
    made();
    await vi.waitFor(() => expect(plumbing.removeWorktree).toHaveBeenCalledWith(proj("site"), copy, { dropBranch: `clawbox/${second.id}` }));
    // No planner of its own started, and its board never named the copy.
    expect(starts.filter((s) => (s.team as { id?: string } | null)?.id === second.id)).toEqual([]);
    expect(team.getTeam(second.id)).toMatchObject({ status: "stopped", directory: proj("site") });
    await plannersHeld(gate, 1);
    gate.release();
    expect((await finished(first.id)).status).toBe("done");
  });

  it("with several per project, a team stopped while its copy's node_modules is laid in removes that copy and never names it", async () => {
    runner.getTeamsAtOnce.mockResolvedValue(2);
    runner.getTeamsPerProject.mockResolvedValue("multi");
    fs.mkdirSync(path.join(proj("site"), ".git"), { recursive: true });
    fs.mkdirSync(path.join(proj("site"), "node_modules", "left-pad"), { recursive: true });
    plumbing.ensureTeamBranch.mockImplementation(async (_dir: string, teamId: string, _recorded: unknown, copy?: string) => {
      if (copy) fs.mkdirSync(copy, { recursive: true });
      return { ok: true, branch: `clawbox/${teamId}`, base: "master" };
    });
    const gate = holdPlanners();
    outcomes = [ANY, ANY];
    const first = await team.startTeam({ goal: "Build it", directory: "site", source: "owner" });
    // The owner's stop lands while the copy's node_modules is being read.
    const sourceTree = path.join(proj("site"), "node_modules");
    const readdir = fs.promises.readdir;
    let stopId = "";
    const spy = vi.spyOn(fs.promises, "readdir").mockImplementation(((dir: fs.PathLike, opts?: unknown) => {
      if (stopId && String(dir) === sourceTree) { team.stopTeam(stopId); stopId = ""; }
      return (readdir as (d: fs.PathLike, o?: unknown) => Promise<unknown>)(dir, opts);
    }) as typeof fs.promises.readdir);
    try {
      const second = await team.startTeam({ goal: "Build it again", directory: "site", source: "owner" });
      stopId = second.id;
      expect(second.copyOf).toBe(proj("site"));
      const copy = path.join(proj("site"), ".clawbox", "worktrees", second.id);
      await vi.waitFor(() => expect(plumbing.removeWorktree).toHaveBeenCalledWith(proj("site"), copy, { dropBranch: `clawbox/${second.id}` }));
      expect(starts.filter((s) => (s.team as { id?: string } | null)?.id === second.id)).toEqual([]);
      expect(team.getTeam(second.id)).toMatchObject({ status: "stopped", directory: proj("site") });
    } finally {
      spy.mockRestore();
    }
    await plannersHeld(gate, 1);
    gate.release();
    expect((await finished(first.id)).status).toBe("done");
  });

  it("lowered while a queue pass waits, holds for that pass: the queued team stays queued", async () => {
    const gate = holdPlanners();
    outcomes = [ANY, ANY, ANY, ANY];
    const first = await team.startTeam({ goal: "Build a", directory: "a", source: "owner" });
    const second = await team.startTeam({ goal: "Build b", directory: "b", source: "owner" });
    expect(second).toMatchObject({ status: "queued", queuePosition: 1 });
    await plannersHeld(gate, 1);
    // Raised to two — and back to one while the pass that raise started still
    // reads the lead's switch, before it picks a team.
    runner.getTeamsAtOnce.mockResolvedValue(2);
    runner.getTeamDynamic.mockImplementationOnce(async () => {
      runner.getTeamsAtOnce.mockResolvedValue(1);
      return false;
    });
    expect(await team.startNextQueuedTeam()).toBeNull();
    expect(team.getTeam(second.id)?.status).toBe("queued");
    gate.release();
    expect((await finished(first.id)).status).toBe("done");
    expect((await finished(second.id)).status).toBe("done");
  });

  it("lowered while a team is being started, holds for that start: it is queued", async () => {
    runner.getTeamsAtOnce.mockResolvedValue(2);
    const gate = holdPlanners();
    outcomes = [ANY, ANY, ANY, ANY];
    const first = await team.startTeam({ goal: "Build a", directory: "a", source: "owner" });
    await plannersHeld(gate, 1);
    // Lowered to one while the second start still reads what it needs.
    multiFolders.onRead = () => {
      multiFolders.onRead = null;
      runner.getTeamsAtOnce.mockResolvedValue(1);
    };
    const second = await team.startTeam({ goal: "Build b", directory: "b", source: "owner" });
    expect(second).toMatchObject({ status: "queued", queuePosition: 1 });
    gate.release();
    expect((await finished(first.id)).status).toBe("done");
    expect((await finished(second.id)).status).toBe("done");
  });

  it("lowered during a team start's last other read, holds for that start: teams at once is read last", async () => {
    runner.getTeamsAtOnce.mockResolvedValue(2);
    const gate = holdPlanners();
    outcomes = [ANY, ANY, ANY, ANY];
    const first = await team.startTeam({ goal: "Build a", directory: "a", source: "owner" });
    await plannersHeld(gate, 1);
    runner.getTeamsPerProject.mockImplementationOnce(async () => {
      runner.getTeamsAtOnce.mockResolvedValue(1);
      return "single";
    });
    const second = await team.startTeam({ goal: "Build b", directory: "b", source: "owner" });
    expect(second).toMatchObject({ status: "queued", queuePosition: 1 });
    gate.release();
    expect((await finished(first.id)).status).toBe("done");
    expect((await finished(second.id)).status).toBe("done");
  });

  it("lowered while a queue pass's last multi-folder read is pending, holds for that pass", async () => {
    const gate = holdPlanners();
    outcomes = [ANY, ANY, ANY, ANY];
    const first = await team.startTeam({ goal: "Build a", directory: "a", source: "owner" });
    const second = await team.startTeam({ goal: "Build b", directory: "b", source: "owner" });
    expect(second).toMatchObject({ status: "queued", queuePosition: 1 });
    await plannersHeld(gate, 1);
    runner.getTeamsAtOnce.mockResolvedValue(2);
    // The pass reads the homes twice: before its awaits, and again at the end.
    let reads = 0;
    multiFolders.onRead = () => {
      if (++reads === 2) runner.getTeamsAtOnce.mockResolvedValue(1);
    };
    expect(await team.startNextQueuedTeam()).toBeNull();
    expect(reads).toBe(2);
    expect(team.getTeam(second.id)?.status).toBe("queued");
    multiFolders.onRead = null;
    gate.release();
    expect((await finished(first.id)).status).toBe("done");
    expect((await finished(second.id)).status).toBe("done");
  });

  it("lowered while two work, stops neither: the new limit holds back the next start", async () => {
    runner.getTeamsAtOnce.mockResolvedValue(2);
    const gate = holdPlanners();
    outcomes = [ANY, ANY, ANY, ANY, ANY, ANY];
    const first = await team.startTeam({ goal: "Build a", directory: "a", source: "owner" });
    const second = await team.startTeam({ goal: "Build b", directory: "b", source: "owner" });
    await plannersHeld(gate, 2);
    runner.getTeamsAtOnce.mockResolvedValue(1);
    expect(await team.startNextQueuedTeam()).toBeNull();
    const third = await team.startTeam({ goal: "Build c", directory: "c", source: "owner" });
    expect(third).toMatchObject({ status: "queued", queuePosition: 1 });
    expect(team.getTeam(third.id)?.log.map((e) => e.message)).toContain(`Team → queued: Waiting for one of teams ${first.id}, ${second.id} to finish`);
    expect(team.getTeam(first.id)?.status).toBe("planning");
    expect(team.getTeam(second.id)?.status).toBe("planning");
    expect(runner.stopRun).not.toHaveBeenCalled();
    gate.release();
    expect((await finished(first.id)).status).toBe("done");
    expect((await finished(second.id)).status).toBe("done");
    expect((await finished(third.id)).status).toBe("done");
  });

  /** A multi-folder project `bundle` whose runs write to `api` and `web`. */
  function bundle(): void {
    for (const name of ["bundle", "api", "web", "other"]) fs.mkdirSync(proj(name), { recursive: true });
    runner.getDefaultDirectory.mockResolvedValue(path.join(root, "Projects"));
    multiFolders.list = { bundle: [{ folder: "api" }, { folder: "web" }] };
  }

  for (const [firstDir, secondDir] of [["bundle", "api"], ["api", "bundle"]] as const) {
    it(`with one per project, a team in ${secondDir} waits for the team in ${firstDir}: a multi-folder home writes to its member folders`, async () => {
      runner.getTeamsAtOnce.mockResolvedValue(2);
      bundle();
      const gate = holdPlanners();
      outcomes = [ANY, ANY, ANY, ANY];
      const first = await team.startTeam({ goal: "Build one", directory: firstDir, source: "owner" });
      const second = await team.startTeam({ goal: "Build two", directory: secondDir, source: "owner" });
      expect(second).toMatchObject({ status: "queued", queuePosition: 1 });
      await plannersHeld(gate, 1);
      gate.release();
      expect((await finished(first.id)).status).toBe("done");
      const done = await finished(second.id);
      expect(done.status).toBe("done");
      expect(done.log.map((e) => e.message)).toContain(`Team → queued: Waiting for team ${first.id} to finish`);
    });
  }

  it("with one per project, a multi-folder home and a project outside its member folders work side by side", async () => {
    runner.getTeamsAtOnce.mockResolvedValue(2);
    bundle();
    const gate = holdPlanners();
    outcomes = [ANY, ANY, ANY, ANY];
    const first = await team.startTeam({ goal: "Build one", directory: "bundle", source: "owner" });
    const second = await team.startTeam({ goal: "Build two", directory: "other", source: "owner" });
    expect(second.status).toBe("planning");
    await plannersHeld(gate, 2);
    gate.release();
    expect((await finished(first.id)).status).toBe("done");
    expect((await finished(second.id)).status).toBe("done");
  });

  it("after a restart, a multi-folder home's team and a team in one of its member folders: one goes on, the other is closed", async () => {
    bundle();
    const board = await import("@/lib/coding-team-board");
    const left: string[] = [];
    for (const [name, n] of [["bundle", 1], ["api", 2]] as const) {
      const b = board.createBoard({ goal: `Build ${name}`, projectId: null, directory: proj(name), source: "owner" }, { kind: "owner" });
      const planner = `run-0000000${n}`;
      b.plannerRunId = planner;
      b.runs.push({ id: planner, role: "planner", taskId: null });
      board.saveBoard(b);
      runs.set(planner, { id: planner, status: "completed", summary: ONE_TASK, directory: proj(name), team: { id: b.id, role: "planner", taskId: null }, readOnly: true, tokensUsed: 10 });
      left.push(b.id);
    }
    seq = 2;
    outcomes = [ANY, ANY];
    expect(team.claimOrphanedTeams().sort()).toEqual([...left].sort());
    expect(await team.resumeOrphanedTeams()).toBe(2);
    const ends = await Promise.all(left.map((id) => finished(id)));
    expect(ends.map((e) => e.status).sort()).toEqual(["done", "failed"]);
  });

  it("picks both back up after a restart with two teams at work", async () => {
    const board = await import("@/lib/coding-team-board");
    const left: string[] = [];
    for (const [name, n] of [["a", 1], ["b", 2]] as const) {
      const b = board.createBoard({ goal: `Build ${name}`, projectId: null, directory: proj(name), source: "owner" }, { kind: "owner" });
      const planner = `run-0000000${n}`;
      b.plannerRunId = planner;
      b.runs.push({ id: planner, role: "planner", taskId: null });
      board.saveBoard(b);
      // Its planner finished while the box was down.
      runs.set(planner, { id: planner, status: "completed", summary: ONE_TASK, directory: proj(name), team: { id: b.id, role: "planner", taskId: null }, readOnly: true, tokensUsed: 10 });
      left.push(b.id);
    }
    seq = 2;
    outcomes = [ANY, ANY];
    // Made in the same millisecond, the two are in no fixed order.
    expect(team.claimOrphanedTeams().sort()).toEqual([...left].sort());
    expect(await team.resumeOrphanedTeams()).toBe(2);
    for (const id of left) {
      const done = await finished(id);
      expect(done.status).toBe("done");
      expect(done.error).toBeNull();
    }
  });
});

describe("the pull request the goal asks for: the orchestrator's, never a worker's", () => {
  const GREEN = { state: "OPEN", mergeable: "MERGEABLE", checks: { total: 2, passed: 2, failed: 0, pending: 0 }, noChecks: false, isDraft: false, labels: [] };
  const RED = { state: "OPEN", mergeable: "MERGEABLE", checks: { total: 2, passed: 1, failed: 1, pending: 0 }, noChecks: false, isDraft: false, labels: [] };
  const PENDING = { ...GREEN, checks: { total: 2, passed: 1, failed: 0, pending: 1 } };
  const FAILING = { name: "test (20.x)", state: "fail", url: "https://github.com/o/r/actions/runs/9/job/1" };
  const LOG = "test (20.x)\tRun\t2026-10-11T10:00:00.1Z  FAIL  app.test.js > the form > submits\ntest (20.x)\tRun\t2026-10-11T10:00:00.2Z  ❯ app.js:3:1";

  beforeEach(() => {
    team._setTeamPrTimingForTests(5, 60_000);
    github.openPullRequest.mockResolvedValue({ ok: true, number: 41, url: "https://github.com/o/r/pull/41" });
    github.mergePullRequest.mockResolvedValue({ ok: true });
    github.pushBranch.mockResolvedValue({ ok: true });
    github.readReviewSnapshot.mockResolvedValue({ checks: [FAILING] });
    github.readFailedCheckLogs.mockResolvedValue([{ check: FAILING, log: LOG }]);
  });

  it("opens it only once every task is accepted, and merges it when the goal asks and every check passes", async () => {
    outcomes = [{ summary: PLAN }, { summary: "index done", filesTouched: ["index.html"] }, { summary: "app done", filesTouched: ["app.js"] }];
    github.readPullRequest.mockResolvedValueOnce(PENDING).mockResolvedValue(GREEN);
    const board = await team.startTeam({ goal: "Build it, open a pull request and merge it when CI is green", directory: "site", source: "owner" });
    const done = await finished(board.id);

    expect(done.status).toBe("done");
    expect(github.openPullRequest).toHaveBeenCalledTimes(1);
    expect(github.openPullRequest.mock.calls[0][0]).toMatchObject({ directory: "/home/clawbox/Projects/site", branch: `clawbox/${board.id}`, base: "master", title: "Coding team: Build it, open a pull request and merge it when CI is green" });
    expect(github.mergePullRequest).toHaveBeenCalledTimes(1);
    expect(github.mergePullRequest).toHaveBeenCalledWith("/home/clawbox/Projects/site", 41);
    expect(done.pr).toMatchObject({ number: 41, phase: "merged", merge: true, ciRounds: 0 });
    // After both acceptances, never before.
    const messages = done.log.map((e) => e.message);
    const opened = messages.findIndex((m) => m.startsWith("Opened pull request #41"));
    expect(opened).toBeGreaterThan(messages.findIndex((m) => m.startsWith("Task t2 accepted")));
    expect(messages).toContain("Merged pull request #41: every task accepted, the suite green, the final review passed and every check green.");
  });

  it("leaves it open, green, when the goal asked for a pull request and no merge", async () => {
    outcomes = [{ summary: PLAN }, { summary: "index done", filesTouched: ["index.html"] }, { summary: "app done", filesTouched: ["app.js"] }];
    github.readPullRequest.mockResolvedValue(GREEN);
    const board = await team.startTeam({ goal: "Build it and open a PR", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    expect(done.pr).toMatchObject({ phase: "green", merge: false });
    expect(github.mergePullRequest).not.toHaveBeenCalled();
  });

  it("opens none for a goal that asks for none", async () => {
    outcomes = [{ summary: PLAN }, { summary: "index done", filesTouched: ["index.html"] }, { summary: "app done", filesTouched: ["app.js"] }];
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "owner" });
    expect((await finished(board.id)).pr).toBeNull();
    expect(github.openPullRequest).not.toHaveBeenCalled();
  });

  it("re-offers the task a red CI points at, with the failure, pushes the fix and watches again", async () => {
    outcomes = [
      { summary: PLAN },
      { summary: "index done", filesTouched: ["index.html"] },
      { summary: "app done", filesTouched: ["app.js"] },
      { summary: "app fixed", filesTouched: ["app.js"] },
    ];
    github.readPullRequest.mockResolvedValueOnce(RED).mockResolvedValue(GREEN);
    const board = await team.startTeam({ goal: "Build it, open a PR and merge it", directory: "site", source: "owner" });
    const done = await finished(board.id);

    expect(done.status).toBe("done");
    expect(done.pr).toMatchObject({ phase: "merged", ciRounds: 1 });
    expect(done.pr?.failure).toMatchObject({ tests: ["app.test.js > the form > submits"], files: ["app.test.js", "app.js"] });
    // t2's hint is app.js: it — and only it — went back, not counted against its tries.
    expect(done.tasks.map((t) => [t.task_id, t.status, t.attempts, t.ciReoffers])).toEqual([["t1", "complete", 1, 0], ["t2", "complete", 2, 1]]);
    const workers = starts.filter((s) => (s.team as { role: string }).role === "worker");
    expect(workers.map((s) => (s.team as { taskId: string }).taskId)).toEqual(["t1", "t2", "t2"]);
    const retry = String(workers[2].task);
    expect(retry).toContain("A previous attempt was rejected: CI failed on pull request #41: test (20.x); failing tests: app.test.js > the form > submits.");
    expect(retry).toMatch(/Do not push: the team's orchestrator pushes the fix/);
    expect(github.pushBranch).toHaveBeenCalledTimes(1);
    expect(github.pushBranch).toHaveBeenCalledWith("/home/clawbox/Projects/site", `clawbox/${board.id}`);
    expect(done.log.find((e) => e.type === "ci")).toMatchObject({ actor: { kind: "system" }, task_id: "t2" });
    // A red CI is not a guardrail: no alert.
    expect(done.alerts).toBe(0);
  });

  it("stops the team for the owner when a red CI points at a task that has used its fix rounds: no CI round spent, nothing said to be offered (TASK-3448)", async () => {
    runner.getFixRoundsFor.mockResolvedValue(1);
    outcomes = [
      { summary: PLAN },
      { summary: "index done", filesTouched: ["index.html"] },
      { summary: "app done", filesTouched: ["app.js"] },
      { summary: "app fixed", filesTouched: ["app.js"] },
    ];
    github.readPullRequest.mockResolvedValue(RED);
    const board = await team.startTeam({ goal: "Build it and open a PR", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("stopped");
    expect(done.fixCap).toMatchObject({ source: "review_loop", rounds: 1, max: 1, taskId: "t2" });
    // One CI round went out (t2 fixed and pushed once); the second red was not a round.
    expect(done.pr).toMatchObject({ phase: "failed_checks", ciRounds: 1 });
    expect(done.tasks.map((t) => [t.task_id, t.status, t.attempts, t.ciReoffers, t.rejections])).toEqual([["t1", "complete", 1, 0, 0], ["t2", "complete", 2, 1, 1]]);
    expect(github.pushBranch).toHaveBeenCalledTimes(1);
    expect(starts.filter((s) => (s.team as { role: string }).role === "worker").map((s) => (s.team as { taskId: string }).taskId)).toEqual(["t1", "t2", "t2"]);
    // The record says what happened: one offer, then the cap — never a second "once more".
    const messages = done.log.map((e) => e.message);
    expect(messages.filter((m) => /once more with the failure/.test(m))).toHaveLength(1);
    expect(messages.some((m) => /t2 has used its fix rounds, so nothing is offered again\./.test(m))).toBe(true);
    expect(done.log.some((e) => e.type === "fix_cap" && e.task_id === "t2")).toBe(true);
    expect(github.mergePullRequest).not.toHaveBeenCalled();
  });

  it("fails the team, naming what still fails, after MAX_TEAM_CI_ROUNDS rounds of red", async () => {
    outcomes = [{ summary: PLAN }, ...Array.from({ length: 6 }, (_, i) => ({ summary: `work ${i}`, filesTouched: [i === 0 ? "index.html" : "app.js"] }))];
    github.readPullRequest.mockResolvedValue(RED);
    const board = await team.startTeam({ goal: "Build it and open a PR", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("failed");
    expect(done.error).toBe("The pull request's CI is still red after 2 rounds of fixes: CI failed on pull request #41: test (20.x); failing tests: app.test.js > the form > submits.");
    expect(done.pr).toMatchObject({ phase: "failed", ciRounds: 2 });
    expect(github.pushBranch).toHaveBeenCalledTimes(2);
    expect(github.mergePullRequest).not.toHaveBeenCalled();
  });

  it("marks a draft ready once, and leaves it open — never polling for ever — when GitHub refuses", async () => {
    outcomes = [{ summary: PLAN }, { summary: "index done", filesTouched: ["index.html"] }, { summary: "app done", filesTouched: ["app.js"] }];
    github.readPullRequest.mockResolvedValue({ ...GREEN, isDraft: true });
    github.markPullRequestReady.mockResolvedValue({ ok: false, detail: "gh: could not mark it ready." });
    const board = await team.startTeam({ goal: "Build it, open a pull request and merge it", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    expect(done.pr).toMatchObject({ phase: "left_open", detail: "gh: could not mark it ready." });
    expect(github.markPullRequestReady).toHaveBeenCalledTimes(1);
    expect(github.mergePullRequest).not.toHaveBeenCalled();
  });

  it("fails the team with GitHub's reason when the pull request cannot be opened", async () => {
    outcomes = [{ summary: PLAN }, { summary: "index done", filesTouched: ["index.html"] }, { summary: "app done", filesTouched: ["app.js"] }];
    github.openPullRequest.mockResolvedValue({ ok: false, detail: "This project has no GitHub remote yet." });
    const board = await team.startTeam({ goal: "Build it and open a pull request", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("failed");
    expect(done.error).toBe("The goal asks for a pull request, and it could not be opened: This project has no GitHub remote yet.");
  });
});

describe("a goal that asks for a pull request, in a project with no branch of its own", () => {
  it("says on the board that none is opened, rather than skipping it in silence", async () => {
    runner.resolveWorkingDirectory.mockResolvedValue({ directory: "/home/clawbox/clawbox/data/code-projects/site", projectId: "site" });
    outcomes = [{ summary: PLAN }, { summary: "index done", filesTouched: ["index.html"] }, { summary: "app done", filesTouched: ["app.js"] }];
    const board = await team.startTeam({ goal: "Build it and open a PR", projectId: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    expect(done.pr).toBeNull();
    expect(github.openPullRequest).not.toHaveBeenCalled();
    expect(done.log.map((e) => e.message)).toContain("The goal asks for a pull request, but this team works in place (a code project, no branch of its own), so none is opened: the work stays in the project.");
  });
});


describe("cost: run or team, the repo map, tokens per role, and the battery", () => {
  const roleOf = (s: Record<string, unknown>) => (s.team as { role: string } | null)?.role ?? "run";
  const MAP = { files: ["index.html — the page", "app.js — its script"], entry_points: ["index.html"], test_commands: ["npm test -- --maxWorkers=1"], gotchas: ["app.js is loaded as a module"] };

  it("runs a ONE-task plan as one ordinary run — no team branch, worktree or reviewer — and the board follows it", async () => {
    inSite();
    outcomes = [
      { summary: JSON.stringify({ repo_map: MAP, tasks: [{ task_description: "Fix the typo in README.md", files_hint: ["README.md"] }] }), tokensUsed: 9_000 },
      { summary: "Fixed the typo in README.md.", filesTouched: [`${site}/README.md`], tokensUsed: 41_000, writes: { "README.md": "# Site\n" } },
    ];
    const board = await team.startTeam({ goal: "Fix the typo in the readme", directory: "site", source: "agent" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    expect(starts.map(roleOf)).toEqual(["planner", "run"]);
    const single = starts[1];
    // An ordinary run: in the project, the owner's goal first, the planner's map in its brief.
    expect(single).toMatchObject({ directory: site, source: "agent", teamPlan: true });
    expect(single.team).toBeUndefined();
    expect(single.readOnly).toBeUndefined();
    expect(String(single.task).split("\n")[0]).toBe("Fix the typo in the readme");
    expect(String(single.task)).toContain("The team's planner wrote it up as: Fix the typo in README.md");
    expect(String(single.extraBrief)).toContain("Test commands: npm test -- --maxWorkers=1");
    expect(plumbing.ensureTeamBranch).not.toHaveBeenCalled();
    expect(plumbing.addWorkerWorktree).not.toHaveBeenCalled();
    expect(done.branch).toBeNull();
    expect(done.singleRun).toBe(true);
    // The run settled the owner's usual way, with its own card: no second notice for the team — the chat still hears.
    await vi.waitFor(() => expect(gateway.gatewayWsChatSendMain).toHaveBeenCalledTimes(1));
    expect(notify.announceCodingTeam).not.toHaveBeenCalled();
    expect(done.advice).toEqual({ reason: "one_task", overlap: 100 });
    expect(done.tasks[0]).toMatchObject({ status: "complete", assigned_to: "run-00000002", result: "Fixed the typo in README.md.", review: { verdict: "accepted", notes: expect.stringMatching(/^Ran as a single run, and the files it names are present \(README\.md\)/) } });
    expect(done.log.map((e) => e.message)).toEqual(expect.arrayContaining([expect.stringMatching(/one task, so it runs as one ordinary run/)]));
    expect(done.metrics.tokensByRole).toEqual({ planner: 9_000, worker: 41_000, reviewer: 0, lead: 0 });
  });

  it("fails the team with the run when that one run does not finish", async () => {
    outcomes = [
      { summary: JSON.stringify([{ task_description: "Fix the typo in README.md", files_hint: ["README.md"] }]) },
      { status: "failed", error: "The harness exited." },
    ];
    const board = await team.startTeam({ goal: "Fix the typo", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("failed");
    expect(done.error).toMatch(/did not finish: The harness exited/);
    expect(done.tasks[0].status).toBe("failed");
  });

  it("hands the planner's repo map to every worker, said in its own worktree, and to every reviewer", async () => {
    outcomes = [
      { summary: JSON.stringify({ repo_map: { ...MAP, files: ["/home/clawbox/Projects/site/index.html — the page"] }, tasks: JSON.parse(PLAN) }) },
      { summary: "index done", filesTouched: ["index.html"] },
      { summary: "app done", filesTouched: ["app.js"] },
    ];
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    expect(done.repoMap?.testCommands).toEqual(["npm test -- --maxWorkers=1"]);
    const workers = starts.filter((s) => roleOf(s) === "worker");
    const reviewers = starts.filter((s) => roleOf(s) === "reviewer");
    expect(workers).toHaveLength(2);
    expect(reviewers).toHaveLength(2);
    for (const w of workers) {
      expect(String(w.extraBrief)).toContain(team.WORKER_BRIEF);
      expect(String(w.extraBrief)).toContain("Repo map — the team planner's map");
      // The project's path, said in the worker's own copy of it.
      expect(String(w.extraBrief)).toMatch(/\/\.clawbox\/worktrees\/t\d-1\/index\.html — the page/);
    }
    for (const r of reviewers) expect(String(r.extraBrief)).toContain("Test commands: npm test -- --maxWorkers=1");
  });

  it("starts ONE worker at a time on battery, says so, and shares no CPU budget it does not have", async () => {
    power.onBattery = true;
    outcomes = [
      { summary: PARALLEL_PLAN },
      { summary: "index done", filesTouched: ["index.html"] },
      { summary: "styles done", filesTouched: ["styles.css"] },
      { summary: "app done", filesTouched: ["app.js"] },
    ];
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    const workers = starts.filter((s) => roleOf(s) === "worker");
    expect(workers).toHaveLength(3);
    // Nobody started beside a worker still going.
    const workerIds = [...runs.values()].filter((r) => (r.team as { role?: string } | null)?.role === "worker").map((r) => String(r.id));
    expect(workerIds.map((id) => liveWorkersAtStart[id])).toEqual([0, 0, 0]);
    expect(workers.every((w) => w.cpuShare === 1)).toBe(true);
    expect(done.log.map((e) => e.message)).toContain("The box is on battery: one worker at a time until it is plugged in again.");
  });

  it("on mains, shares the CPU budget between the workers the plan allows side by side", async () => {
    outcomes = [
      { summary: PARALLEL_PLAN },
      { summary: "index done", filesTouched: ["index.html"] },
      { summary: "styles done", filesTouched: ["styles.css"] },
      { summary: "app done", filesTouched: ["app.js"] },
    ];
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    const workers = starts.filter((s) => roleOf(s) === "worker");
    expect(workers.every((w) => w.cpuShare === 3)).toBe(true);
    expect(done.log.map((e) => e.message).filter((m) => /battery/.test(m))).toEqual([]);
  });

  it("puts each role's tokens on the figures", async () => {
    outcomes = [
      { summary: PLAN, tokensUsed: 10_000 },
      { summary: "index done", filesTouched: ["index.html"], tokensUsed: 60_000 },
      { summary: "app done", filesTouched: ["app.js"], tokensUsed: 30_000 },
    ];
    reviews = [
      { summary: JSON.stringify({ verdict: "accepted", notes: "" }), tokensUsed: 4_000 },
      { summary: JSON.stringify({ verdict: "accepted", notes: "" }), tokensUsed: 5_000 },
    ];
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    expect(done.metrics.tokensByRole).toEqual({ planner: 10_000, worker: 90_000, reviewer: 9_000, lead: 0 });
    expect(done.metrics.tokensUsed).toBe(109_000);
  });

  it("runs a plan whose tasks mostly touch the same files as ONE ordinary run, says so up front, and keeps the advice", async () => {
    inSite();
    outcomes = [
      { summary: JSON.stringify([
        { task_description: "Add the header to index.html", files_hint: ["index.html", "styles.css"] },
        { task_description: "Add the footer to index.html", depends_on: ["t1"], files_hint: ["index.html", "styles.css"] },
      ]) },
      { summary: "Header and footer done.", filesTouched: ["index.html"], writes: { "index.html": "<header></header><footer></footer>\n", "styles.css": "header{}\n" } },
    ];
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    expect(starts.map(roleOf)).toEqual(["planner", "run"]);
    expect(plumbing.ensureTeamBranch).not.toHaveBeenCalled();
    expect(String(starts[1].task)).toContain("1. Add the header to index.html (files: index.html, styles.css)\n2. Add the footer to index.html");
    expect(done.singleRun).toBe(true);
    expect(done.advice).toEqual({ reason: "overlap", overlap: 100 });
    expect(done.log.map((e) => e.message)).toEqual(expect.arrayContaining([expect.stringMatching(/^100% of the files this plan's tasks name are named by another task too: side by side they would only conflict, so its 2 tasks run as one ordinary run/)]));
    expect(done.tasks.map((t) => [t.status, t.assigned_to, t.review?.verdict])).toEqual([["complete", "run-00000002", "accepted"], ["complete", "run-00000002", "accepted"]]);
  });
});

describe("per-role models: each run's own account, the cost by provider", () => {
  const roleOfStart = (s: Record<string, unknown>) => (s.team as { role: string } | null)?.role ?? "run";
  const NOT_CONNECTED = "Anthropic is not connected on this ClawBox.";
  /** A team on two accounts: its workers on ClawBox AI's flash tier, everything else on Anthropic. */
  const MIXED = roleMap({
    planner: { provider: "anthropic", model: "claude-sonnet-5", relativeCost: 10, auto: false },
    worker: { provider: "clawbox-ai", model: "deepseek-v4-flash", relativeCost: 1, auto: false },
    reviewer: { provider: "anthropic", model: "claude-sonnet-5", relativeCost: 10, auto: false },
  });
  /** The runner as it starts a team's fresh run: on its role's provider and model, the record saying so. */
  function startsOnRole(map: RoleModelMap) {
    runner.startRun.mockImplementation(async (input: Record<string, unknown>) => {
      const t = input.team as { role: string };
      const modelRole = t.role === "lead" ? "planner" : (t.role as "planner" | "worker" | "reviewer");
      const r = map[modelRole];
      return Object.assign(fakeRun(input), { provider: r.provider, requestedModel: r.model, modelRole, model: null, modelsUsed: [] });
    });
  }
  /** A plan still writing the task `role` of before 2026-10-30: the words are not read. */
  const PLAN = JSON.stringify([
    { task_description: "Scrape the catalogue into data/items.json", files_hint: ["data/items.json"], role: "bulk" },
    { task_description: "Build the page from data/items.json", depends_on: ["t1"], files_hint: ["index.html"], role: "worker" },
  ]);
  const ACCEPTED = JSON.stringify({ verdict: "accepted", notes: "" });

  it("keeps every run's own provider and model, splits the cost by provider, and reads no task role off a plan", async () => {
    runner.teamRoleModelMap.mockImplementation(async () => MIXED);
    startsOnRole(MIXED);
    outcomes = [
      { summary: PLAN, tokensUsed: 5_000 },
      { summary: "Scraped 400 items.\nCould not finish: two pages timed out.", filesTouched: ["data/items.json"], tokensUsed: 80_000, model: "deepseek-v4-flash" },
      { summary: "Built the page.", filesTouched: ["index.html"], tokensUsed: 30_000, model: "deepseek-v4-flash" },
    ];
    reviews = [{ summary: ACCEPTED, tokensUsed: 2_000 }, { summary: ACCEPTED, tokensUsed: 3_000 }];
    const board = await team.startTeam({ goal: "Scrape the catalogue and build a page from it", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    expect(starts.map(roleOfStart)).toEqual(["planner", "worker", "reviewer", "worker", "reviewer"]);
    // The plan's `role` words reach neither the board nor a worker's start.
    expect(done.tasks.map((t) => Object.hasOwn(t, "role"))).toEqual([false, false]);
    expect(starts.filter((s) => roleOfStart(s) === "worker").map((w) => w.team)).toEqual([
      { id: board.id, role: "worker", taskId: "t1" },
      { id: board.id, role: "worker", taskId: "t2" },
    ]);
    // The planner's brief carries no cost table and no word of bulk.
    expect(String(starts[0].extraBrief)).not.toMatch(/Team models|bulk|~\d+x/);
    // Every run keeps its own account and model — what answered, once it settled.
    const cast = done.runs.map((r) => [r.role, r.taskId, r.provider, r.model, r.modelRole]);
    expect(cast).toEqual([
      ["planner", null, "anthropic", "claude-sonnet-5", "planner"],
      ["worker", "t1", "clawbox-ai", "deepseek-v4-flash", "worker"],
      ["reviewer", "t1", "anthropic", "claude-sonnet-5", "reviewer"],
      ["worker", "t2", "clawbox-ai", "deepseek-v4-flash", "worker"],
      ["reviewer", "t2", "anthropic", "claude-sonnet-5", "reviewer"],
    ]);
    expect(done.metrics.tokensByProvider).toEqual({ "clawbox-ai": 110_000, anthropic: 10_000, openai: 0, local: 0 });
    expect(done.metrics.tokensUsed).toBe(120_000);
    // And the same off disk.
    const { loadBoard } = await import("@/lib/coding-team-board");
    const disk = loadBoard(board.id)!;
    expect(disk.runs.map((r) => [r.role, r.taskId, r.provider, r.model, r.modelRole])).toEqual(cast);
    expect(disk.metrics.tokensByProvider).toEqual(done.metrics.tokensByProvider);
    expect(disk.tasks.map((t) => Object.hasOwn(t, "role"))).toEqual([false, false]);
  });

  it("starts a plan folded into one run as the team's worker: on the owner's worker model, not the provider default", async () => {
    inSite();
    // The owner put the workers on Opus; the provider's own default is another model.
    const OWNER = roleMap({
      planner: { provider: "anthropic", model: "claude-fable-5-2", relativeCost: 10, auto: false },
      worker: { provider: "anthropic", model: "claude-opus-5-5", relativeCost: 5, auto: false },
      reviewer: { provider: "anthropic", model: "claude-opus-5-5", relativeCost: 5, auto: false },
    });
    runner.teamRoleModelMap.mockImplementation(async () => OWNER);
    // As startRun answers: a run started under a role on that role's choice, any other on the provider default.
    runner.startRun.mockImplementation(async (input: Record<string, unknown>) => {
      const t = input.team as { role: string } | undefined;
      const modelRole = (t ? (t.role === "lead" ? "planner" : t.role) : input.modelRole ?? null) as keyof RoleModelMap | null;
      const requestedModel = modelRole ? OWNER[modelRole].model : DEFAULT_ANTHROPIC_MODEL;
      return Object.assign(fakeRun(input), { provider: "anthropic", requestedModel, modelRole, model: null, modelsUsed: [] });
    });
    outcomes = [
      { summary: JSON.stringify([{ task_description: "Fix the typo in README.md", files_hint: ["README.md"] }]) },
      { summary: "Fixed the typo in README.md.", filesTouched: [`${site}/README.md`], writes: { "README.md": "# Site\n" } },
    ];
    const board = await team.startTeam({ goal: "Fix the typo in the readme", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    expect(done.singleRun).toBe(true);
    // Still one ordinary run — no team on it — started under the worker role.
    expect(starts).toHaveLength(2);
    expect(starts[1].team).toBeUndefined();
    expect(starts[1].modelRole).toBe("worker");
    expect(DEFAULT_ANTHROPIC_MODEL).not.toBe("claude-opus-5-5");
    expect(done.runs.map((r) => [r.role, r.taskId, r.provider, r.model, r.modelRole])).toEqual([
      ["planner", null, "anthropic", "claude-fable-5-2", "planner"],
      ["worker", "t1", "anthropic", "claude-opus-5-5", "worker"],
    ]);
  });

  it("refuses the team before any spawn when its planner, workers or reviewers cannot run — not_ready, naming the role, the provider and why", async () => {
    runner.teamRoleModelMap.mockImplementation(async () => roleMap({
      planner: { provider: "anthropic", model: "claude-sonnet-5", ready: false, problems: [NOT_CONNECTED] },
      reviewer: { provider: "anthropic", model: "claude-sonnet-5", ready: false, problems: [NOT_CONNECTED] },
    }));
    await expect(team.startTeam({ goal: "Build it", directory: "site", source: "owner" })).rejects.toMatchObject({
      kind: "not_ready",
      message: `The team's planner and reviewer run on Anthropic (anthropic), which cannot run right now: ${NOT_CONNECTED} Connect it, or choose another provider for the planner and reviewer under Team models in the Coding Agent settings.`,
    });
    // The workers, on the box's own account: refused the same way, in their own words.
    runner.teamRoleModelMap.mockImplementation(async () => roleMap({ worker: { ready: false, problems: ["Claude Code is not installed.", "ClawBox AI is not connected."] } }));
    await expect(team.startTeam({ goal: "Build it", directory: "site", source: "agent" })).rejects.toMatchObject({
      kind: "not_ready",
      message: expect.stringMatching(/^The team's worker runs on ClawBox AI \(clawbox-ai\), which cannot run right now: Claude Code is not installed\. ClawBox AI is not connected\. Connect it/),
    });
    // Nothing was made, queued or spawned.
    expect(runner.startRun).not.toHaveBeenCalled();
    expect(team.listTeams()).toEqual([]);
    expect(team.activeTeamId()).toBeNull();
  });

  it("starts the team when only the role models cannot be read: every run is still judged at its own spawn", async () => {
    runner.teamRoleModelMap.mockRejectedValue(new Error("config unreadable"));
    const quiet = vi.spyOn(console, "error").mockImplementation(() => undefined);
    outcomes = [{ summary: PLAN }, { summary: "index done", filesTouched: ["index.html"] }, { summary: "app done", filesTouched: ["app.js"] }];
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "owner" });
    const done = await finished(board.id);
    quiet.mockRestore();
    expect(done.status).toBe("done");
    expect(String(starts[0].extraBrief)).not.toContain("Team models");
    // Runs whose records name no provider keep the cast list as it was.
    expect(done.runs.every((r) => !("provider" in r) && !("model" in r))).toBe(true);
    expect(done.metrics.tokensByProvider).toEqual({ "clawbox-ai": 0, anthropic: 0, openai: 0, local: 0 });
  });
});

/**
 * The team's asked-for effort (2026-10-30, the Create card's Ultracode
 * toggle): validated at the start, kept on the board, and handed to EVERY
 * member run as its input effort — the runner's role caps and read-only clamp
 * are what keep a planner at xhigh, not the orchestrator.
 */
describe("the team's effort", () => {
  it("is kept on the board and handed to every run the team starts", async () => {
    outcomes = [
      { summary: PLAN },
      { summary: "index done", filesTouched: ["index.html"] },
      { summary: "app done", filesTouched: ["app.js"] },
    ];
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "owner", effort: "ultracode" });
    expect(board.effort).toBe("ultracode");
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    expect(done.effort).toBe("ultracode");
    expect(starts.length).toBeGreaterThanOrEqual(3);
    const roles = new Set(starts.map((s) => ((s.team as { role?: string } | null)?.role ?? "single")));
    expect(roles.has("planner")).toBe(true);
    expect(roles.has("worker")).toBe(true);
    for (const start of starts) expect(start.effort, String(start.team)).toBe("ultracode");
  });

  it("leaves every run's effort to the owner's setting when none was asked for", async () => {
    outcomes = [{ summary: PLAN }, { summary: "index done", filesTouched: ["index.html"] }, { summary: "app done", filesTouched: ["app.js"] }];
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done).not.toHaveProperty("effort");
    for (const start of starts) expect(start.effort).toBeUndefined();
  });

  it("refuses a level the app does not offer before anything is made", async () => {
    const { CodingAgentError } = await import("@/lib/coding-agent");
    await expect(team.startTeam({ goal: "Build it", directory: "site", source: "owner", effort: "turbo" as never })).rejects.toMatchObject({ kind: "invalid", message: expect.stringMatching(/low, medium, high, xhigh, max, ultracode/) });
    await expect(team.startTeam({ goal: "Build it", directory: "site", source: "owner", effort: "turbo" as never })).rejects.toBeInstanceOf(CodingAgentError);
    expect(runner.startRun).not.toHaveBeenCalled();
    expect(team.listTeams()).toEqual([]);
  });
});

/** A planner that could not read the project hedged, and its plan was taken in silence (D2). */
describe("a planner that planned without reading the project", () => {
  const plannerStarts = () => starts.filter((s) => (s.team as { role?: string } | null)?.role === "planner");
  const MAP = (files: string[]) => ({ files, entry_points: [], test_commands: [], gotchas: [] });
  const BLIND = JSON.stringify({ repo_map: MAP(["index.html — source not inspected", "app.js — source not inspected"]), tasks: JSON.parse(PLAN) });
  const READ = JSON.stringify({ repo_map: MAP(["index.html — the page", "app.js — its script"]), tasks: JSON.parse(PLAN) });
  const WORK = [{ summary: "index done", filesTouched: ["index.html"] }, { summary: "app done", filesTouched: ["app.js"] }];
  const notes = (done: { log: Array<{ type: string; message: string }> }) => done.log.filter((e) => e.type === "note").map((e) => e.message);
  const alerts = (done: { log: Array<{ type: string; message: string }> }) => done.log.filter((e) => e.type === "alert").map((e) => e.message);

  it("is asked once more in a FRESH read-only run, and the team goes on from the plan that read the project", async () => {
    outcomes = [{ summary: BLIND }, { summary: READ }, ...WORK];
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    expect(plannerStarts()).toHaveLength(2);
    // Not the first planner's session: that one believes it cannot read.
    expect(plannerStarts()[1]).toMatchObject({ readOnly: true, directory: "/home/clawbox/Projects/site", team: { id: board.id, role: "planner", taskId: null } });
    expect(plannerStarts()[1].resumeRunId).toBeUndefined();
    expect(String(plannerStarts()[1].task)).toMatch(/^Build it\n/);
    expect(String(plannerStarts()[1].task)).toContain("said you read no source");
    expect(String(plannerStarts()[1].task)).toContain("Read, Grep, Glob and read-only git");
    expect(plannerStarts()[1].extraBrief).toBe(plannerStarts()[0].extraBrief);
    expect(notes(done)).toContain("The planner's plan was written without reading the project (its repo map says \"source not inspected\" (2 of 2 entries)); asking once more in a fresh read-only run.");
    expect(done.alerts).toBe(0);
    expect(done.agents.planner).toBe(2);
    expect(done.plannerRunId).toBe("run-00000001");
    expect(done.repoMap?.files).toEqual(["index.html — the page", "app.js — its script"]);
  });

  it("stands with ONE alert when the second plan is blind too, and the team goes on with it", async () => {
    outcomes = [{ summary: BLIND }, { summary: `Source not inspected: the tools were unavailable.\n${BLIND}` }, ...WORK];
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    expect(plannerStarts()).toHaveLength(2);
    expect(done.alerts).toBe(1);
    expect(alerts(done)).toEqual(["ALERT: The planner planned without reading the project twice (its repo map says \"source not inspected\" (2 of 2 entries); its answer says \"Source not inspected\"); the plan stands with that caveat."]);
    expect(done.tasks.map((t) => t.status)).toEqual(["complete", "complete"]);
  });

  it("keeps the first plan, with an alert, when the fresh run gives none", async () => {
    outcomes = [{ summary: BLIND }, { status: "failed", error: "The harness exited." }, ...WORK];
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    expect(done.alerts).toBe(1);
    expect(alerts(done)[0]).toMatch(/^ALERT: The planner was asked again and gave no plan \(The planner did not finish its answer: The harness exited\.\); the first plan, written without reading the project \(its repo map says "source not inspected"/);
    expect(done.repoMap?.files).toEqual(["index.html — source not inspected", "app.js — source not inspected"]);
  });

  /** The box refuses every planner start after the first `allowed` for good — the way a switch turned off mid-team is refused. */
  function refusePlannerAfter(allowed: number): void {
    const slot = runner.teamSpawnSlot.getMockImplementation()!;
    runner.teamSpawnSlot.mockImplementation(async (who: { role: string }, starting?: number) =>
      who.role === "planner" && plannerStarts().length >= allowed ? { ok: false, wait: false, reason: "The coding agent is switched off." } : slot(who, starting));
  }
  const FIRST_STANDS = "the first plan, written without reading the project (its repo map says \"source not inspected\" (2 of 2 entries)), stands with that caveat.";

  it("keeps the first plan, with ONE alert, when the fresh run cannot be started, and the team goes on with it", async () => {
    refusePlannerAfter(1);
    outcomes = [{ summary: BLIND }, ...WORK];
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    expect(plannerStarts()).toHaveLength(1);
    expect(done.alerts).toBe(1);
    expect(alerts(done)).toEqual([`ALERT: The planner could not be asked again (The coding agent is switched off); ${FIRST_STANDS}`]);
    expect(done.repoMap?.files).toEqual(["index.html — source not inspected", "app.js — source not inspected"]);
    expect(done.tasks.map((t) => t.status)).toEqual(["complete", "complete"]);
  });

  it("keeps the first plan, with an alert, when a re-ask of the fresh run's answer cannot be started", async () => {
    refusePlannerAfter(2);
    outcomes = [{ summary: BLIND }, { summary: "I read both files; the plan is to write the page, then its script." }, ...WORK];
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    expect(plannerStarts()).toHaveLength(2);
    expect(alerts(done).at(-1)).toBe(`ALERT: The planner could not be asked again (The coding agent is switched off); ${FIRST_STANDS}`);
    expect(done.repoMap?.files).toEqual(["index.html — source not inspected", "app.js — source not inspected"]);
    expect(done.tasks.map((t) => t.status)).toEqual(["complete", "complete"]);
  });

  it("posts no plan when the owner stopped the team while the fresh run was being refused", async () => {
    const slot = runner.teamSpawnSlot.getMockImplementation()!;
    let boardId = "";
    runner.teamSpawnSlot.mockImplementation(async (who: { role: string }, starting?: number) => {
      if (who.role !== "planner" || plannerStarts().length < 1) return slot(who, starting);
      team.stopTeam(boardId);
      return { ok: false, wait: false, reason: "The coding agent is switched off." };
    });
    outcomes = [{ summary: BLIND }, ...WORK];
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "owner" });
    boardId = board.id;
    const done = await finished(board.id);
    expect(done.status).toBe("stopped");
    expect(done.tasks).toEqual([]);
    expect(done.alerts).toBe(0);
    expect(starts.filter((s) => (s.team as { role?: string } | null)?.role === "worker")).toHaveLength(0);
  });

  it("asks nothing more of a plan that read the project", async () => {
    outcomes = [{ summary: READ }, ...WORK];
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    expect(plannerStarts()).toHaveLength(1);
    expect(done.alerts).toBe(0);
    expect(done.log.map((e) => e.message).filter((m) => /without reading the project/.test(m))).toEqual([]);
  });
});

/** A task naming every file the others own made every task overlap, and the team one run, in silence (D2). */
describe("a plan with a catch-all task", () => {
  const roleOf = (s: Record<string, unknown>) => (s.team as { role: string } | null)?.role ?? "run";
  const plan = (thirdDependsOn: string[]) => JSON.stringify([
    { task_description: "Write index.html", files_hint: ["index.html"] },
    { task_description: "Write app.js", files_hint: ["app.js"] },
    { task_description: "Wire the page to its script", depends_on: thirdDependsOn, files_hint: ["index.html", "app.js"] },
  ]);

  it("runs as planned when the catch-all is the integration step that waits for every other task, and says why", async () => {
    outcomes = [
      { summary: plan(["t1", "t2"]) },
      { summary: "index done", filesTouched: ["index.html"] },
      { summary: "app done", filesTouched: ["app.js"] },
      { summary: "wired", filesTouched: ["index.html", "app.js"] },
    ];
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    expect(done.singleRun).toBe(false);
    expect(starts.filter((s) => roleOf(s) === "worker")).toHaveLength(3);
    expect(done.log.map((e) => e.message)).toContain("Task t3 names every file the other tasks own; it is the integration step and runs after them, so it is left out of the overlap measure and the team runs as planned.");
    // The card says nothing it just decided against.
    expect(done.advice).toBeNull();
  });

  it("still runs as one run when the catch-all does not wait for the others — and the note names it as the reason", async () => {
    inSite();
    outcomes = [
      { summary: plan(["t1"]) },
      { summary: "All three done.", writes: { "index.html": "<script src=app.js></script>\n", "app.js": "go();\n" } },
    ];
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    expect(done.singleRun).toBe(true);
    expect(starts.map(roleOf)).toEqual(["planner", "run"]);
    expect(done.advice).toEqual({ reason: "overlap", overlap: 100, catchAll: ["t3"] });
    expect(done.log.map((e) => e.message)).toEqual(expect.arrayContaining([expect.stringMatching(/^100% of the files this plan's tasks name are named by another task too \(Task t3 names every file the other tasks own, and it does not wait for all of them, so it is no integration step\): side by side they would only conflict, so its 3 tasks run as one ordinary run/)]));
  });

  it("still runs as one run when the others overlap without it, and says so", async () => {
    inSite();
    outcomes = [
      { summary: JSON.stringify([
        { task_description: "The header", files_hint: ["index.html", "styles.css"] },
        { task_description: "The logo", files_hint: ["index.html", "styles.css", "logo.svg"] },
        { task_description: "Wire it all", depends_on: ["t1", "t2"], files_hint: ["index.html", "styles.css", "logo.svg", "app.js"] },
      ]) },
      { summary: "Done.", writes: { "index.html": "<h1></h1>\n", "styles.css": "h1{}\n", "logo.svg": "<svg/>\n", "app.js": "go();\n" } },
    ];
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    expect(done.singleRun).toBe(true);
    expect(done.log.map((e) => e.message)).toEqual(expect.arrayContaining([expect.stringMatching(/\(Task t3 names every file the other tasks own, and the others still overlap 80% without it\)/)]));
  });
});

/** One run doing several planned tasks: each task is judged on the files it named (D3). */
describe("a plan run as a single run: each task's named files", () => {
  it("rejects — for good — a task whose named files are missing or empty, accepts the one whose files are there, and fails the team naming them", async () => {
    inSite();
    // A folder that is there but holds nothing.
    fs.mkdirSync(path.join(site, "docs"));
    outcomes = [
      { summary: JSON.stringify([
        { task_description: "The page", files_hint: ["./index.html", "styles.css", "app.js"] },
        { task_description: "The page's docs", depends_on: ["t1"], files_hint: ["index.html", "styles.css", "app.js", "docs/", "notes.md", "CHANGELOG.md"] },
      ]) },
      { summary: "Page and docs done.", writes: { "index.html": "<h1></h1>\n", "styles.css": "h1{}\n", "app.js": "go();\n", "notes.md": "" } },
    ];
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.singleRun).toBe(true);
    expect(done.status).toBe("failed");
    expect(done.error).toBe("The run for the plan's tasks finished, but named deliverables are missing — t2: docs (empty), notes.md (empty), CHANGELOG.md (missing).");
    const [t1, t2] = done.tasks;
    expect(t1).toMatchObject({ status: "complete", review: { verdict: "accepted", notes: expect.stringMatching(/^Ran as a single run, and the files it names are present \(index\.html, styles\.css, app\.js\)/) } });
    // Not left pending on a settled board: this run was every attempt it gets.
    expect(t2).toMatchObject({ status: "rejected", review: { verdict: "rejected", notes: "Deliverable missing: docs (empty), notes.md (empty), CHANGELOG.md (missing)" } });
    expect(done.log.map((e) => e.message)).toContain("Task t2 rejected: Deliverable missing: docs (empty), notes.md (empty), CHANGELOG.md (missing)");
  });

  /**
   * A project with the run's work on its OWN branch only — `clawbox/run-00000002`,
   * the single run's — and not on `main`, which the project folder is on.
   */
  async function workOnRunBranch(file: string): Promise<{ tree: string; git: (...args: string[]) => string }> {
    const { execFileSync } = await import("child_process");
    const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@x", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@x" };
    const git = (...args: string[]) => execFileSync("git", args, { cwd: site, encoding: "utf8", env });
    git("init", "-q", "-b", "main");
    fs.writeFileSync(path.join(site, "README.md"), "# Site\n");
    git("add", "-A");
    git("commit", "-qm", "init");
    git("checkout", "-qb", "clawbox/run-00000002");
    fs.mkdirSync(path.dirname(path.join(site, file)), { recursive: true });
    fs.writeFileSync(path.join(site, file), "export const page = 1;\n");
    git("add", "-A");
    git("commit", "-qm", "work");
    git("checkout", "-q", "main");
    return { tree: path.join(site, ".clawbox", "worktrees", "run-00000002"), git };
  }

  it("is not done when the run's work did not land in the project: it fails naming the branch and the reason, and says the merge is the owner's", async () => {
    // A one-task team on a bench: "accepted: the files it names are present"
    // (they were, on the run's branch), team done — while the project had
    // refused the merge home (the box's own favicons made it dirty) and held
    // none of the work. The assistant then merged it into the owner's folder.
    inSite();
    const { tree } = await workOnRunBranch("src/paginate.js");
    expect(fs.existsSync(path.join(site, "src", "paginate.js"))).toBe(false);
    const detail = "the project folder has uncommitted changes of its own";
    outcomes = [
      { summary: JSON.stringify([{ task_description: "Add a pagination helper", files_hint: ["src/paginate.js"] }]) },
      {
        summary: "Added the pagination helper.",
        filesTouched: [path.join(tree, "src", "paginate.js")],
        worktree: { path: tree, branch: "clawbox/run-00000002", base: "main", project: site, removed: true, branchRemoved: false, result: { kind: "unmerged", reason: "dirty", detail, base: null, commit: null } },
      },
    ];
    const board = await team.startTeam({ goal: "Add a pagination helper", directory: "site", source: "agent" });
    const done = await finished(board.id);
    expect(done.singleRun).toBe(true);
    expect(done.status).toBe("failed");
    expect(done.error).toBe(`The run for the plan's one task finished, but its work did not land in the project folder: ${detail}. The work is on branch clawbox/run-00000002; the owner decides whether to merge it.`);
    expect(done.unlanded).toEqual({ branch: "clawbox/run-00000002", reason: detail });
    // Never accepted on files that are only on the branch.
    expect(done.tasks[0].review ?? null).toBeNull();
    expect(done.log.map((e) => e.message).join("\n")).not.toMatch(/files it names are present/);
    expect(done.log.map((e) => e.message)).toContain(`t1's work is on clawbox/run-00000002, not in the project folder: ${detail}.`);
    // The owner hears it as it is — the run's own card only said it finished —
    // and the assistant is told whose call the merge is.
    await vi.waitFor(() => expect(notify.announceCodingTeam).toHaveBeenCalledTimes(1));
    expect(notify.announceCodingTeam.mock.calls[0][0]).toMatchObject({ status: "failed", unlanded: { branch: "clawbox/run-00000002" } });
    await vi.waitFor(() => expect(gateway.gatewayWsChatSendMain).toHaveBeenCalledTimes(1));
    const line = String((gateway.gatewayWsChatSendMain.mock.calls[0] as unknown[])[0]);
    expect(line).toContain("The work is on branch clawbox/run-00000002, not in the project folder.");
    expect(line).toContain("Whether to merge clawbox/run-00000002 is the owner's decision");
    expect(line).not.toMatch(/uncommitted|favicon/);
  });

  it("leaves the delegating chat's card alone when the work did not land, and marks the team's note ended (TASK-3662)", async () => {
    inSite();
    const { tree } = await workOnRunBranch("src/paginate.js");
    const detail = "the project folder has uncommitted changes of its own";
    const puts = cardOnGateway();
    const release = holdRuns();
    outcomes = [
      { summary: JSON.stringify([{ task_description: "Add a pagination helper", files_hint: ["src/paginate.js"] }]) },
      {
        summary: "Added the pagination helper.",
        filesTouched: [path.join(tree, "src", "paginate.js")],
        worktree: { path: tree, branch: "clawbox/run-00000002", base: "main", project: site, removed: true, branchRemoved: false, result: { kind: "unmerged", reason: "dirty", detail, base: null, commit: null } },
      },
    ];
    const board = await team.startTeam({ goal: "Add a pagination helper", directory: "site", source: "agent", originSessionKey: "main" });
    await noteStep(board.id, "main");
    release();
    const done = await finished(board.id);
    expect(done.unlanded).toEqual({ branch: "clawbox/run-00000002", reason: detail });
    await vi.waitFor(async () => expect(await stepNote(board.id)).toEqual({ origin: "main", step: "Build the site", ended: true }), { timeout: 10_000 });
    expect(puts).toEqual([]);
  });

  it("judges a merged run's files in the project folder, and is done when they are there", async () => {
    inSite();
    const { tree, git } = await workOnRunBranch("src/paginate.js");
    git("merge", "-q", "--no-ff", "-m", "home", "clawbox/run-00000002");
    outcomes = [
      { summary: JSON.stringify([{ task_description: "Add a pagination helper", files_hint: ["src/paginate.js"] }]) },
      {
        summary: "Added the pagination helper.",
        worktree: { path: tree, branch: "clawbox/run-00000002", base: "main", project: site, removed: true, branchRemoved: false, result: { kind: "merged", reason: null, detail: null, base: "main", commit: "abc1234" } },
      },
    ];
    const board = await team.startTeam({ goal: "Add a pagination helper", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    expect(done.unlanded ?? null).toBeNull();
    expect(done.tasks[0].review?.notes).toMatch(/^Ran as a single run, and the files it names are present \(src\/paginate\.js\) in the project folder \(merged into main\): /);
  });

  it("accepts as before a task that names no file it could look for", async () => {
    // The fixture folder is not on disk: nothing is looked at.
    outcomes = [
      { summary: JSON.stringify([{ task_description: "Tidy whatever needs it", files_hint: ["**", "src/*.ts", "./"] }]) },
      { summary: "Tidied." },
    ];
    const board = await team.startTeam({ goal: "Tidy up", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    expect(done.tasks[0]).toMatchObject({ status: "complete", review: { verdict: "accepted", notes: expect.stringMatching(/^Ran as a single run: the run's own settle judged it/) } });
  });

  it("reads a hint the way the stray check does: no ./, no trailing / or /** or /*, and no pattern", () => {
    expect(team.namedDeliverables(["./src/app.ts", "docs/", "assets/**", "lib/*", "src/**/*.ts", "**", "a?.md", " ./README.md ", "README.md", "./", ""])).toEqual(["src/app.ts", "docs", "assets", "lib", "README.md"]);
  });

  it("looks on the run's branch when its work did not come home, and in the project when the branch is gone", async () => {
    const { execFileSync } = await import("child_process");
    const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@x", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@x" };
    const git = (...args: string[]) => execFileSync("git", args, { cwd: site, encoding: "utf8", env });
    git("init", "-q", "-b", "main");
    fs.writeFileSync(path.join(site, "README.md"), "# Site\n");
    git("add", "-A");
    git("commit", "-qm", "init");
    git("checkout", "-qb", "clawbox/run-aaaaaaaa");
    fs.mkdirSync(path.join(site, "docs"));
    fs.writeFileSync(path.join(site, "docs", "new.md"), "new\n");
    fs.writeFileSync(path.join(site, "empty.md"), "");
    git("add", "-A");
    git("commit", "-qm", "work");
    git("checkout", "-q", "main");
    expect(fs.existsSync(path.join(site, "docs", "new.md"))).toBe(false);
    const tree = path.join(site, ".clawbox", "worktrees", "run-aaaaaaaa");
    const worktree = { path: tree, branch: "clawbox/run-aaaaaaaa", base: "main", project: site, removed: true, branchRemoved: false };
    const place = team.deliverablePlace({ directory: tree, worktree }, "/unused");
    expect(place).toEqual({ dir: site, branch: { repo: site, name: "clawbox/run-aaaaaaaa", roots: [tree, site] } });
    expect(await team.missingDeliverables(place, ["README.md", "docs/new.md", "docs", `${tree}/docs/new.md`, "empty.md", "gone.md", "../outside.md"])).toEqual(["empty.md (empty)", "gone.md (missing)", "../outside.md (missing)"]);
    // The branch went with the tree (it held nothing): only the project is looked at.
    const bare = team.deliverablePlace({ directory: tree, worktree: { ...worktree, branchRemoved: true } }, "/unused");
    expect(await team.missingDeliverables(bare, ["README.md", "docs/new.md"])).toEqual(["docs/new.md (missing)"]);
    // No worktree: the run's own folder.
    expect(team.deliverablePlace({ directory: site, worktree: null }, "/unused")).toEqual({ dir: site, branch: null });
  });

  it("never takes a file outside the folder as the run's work, and still finds one the branch's roots hold", async () => {
    // Beside the project and far from it, both on disk with bytes in them: not the run's work.
    fs.writeFileSync(path.join(site, "..", "beside.md"), "not the run's\n");
    const far = path.join(root, "far.md");
    fs.writeFileSync(far, "nor this\n");
    fs.writeFileSync(path.join(site, "README.md"), "# Site\n");
    const plain = { dir: site, branch: null };
    expect(await team.missingDeliverables(plain, ["README.md", `${site}/README.md`, "../beside.md", `${site}/../beside.md`, far, "docs/../../beside.md"]))
      .toEqual(["../beside.md (missing)", `${site}/../beside.md (missing)`, `${far} (missing)`, "docs/../../beside.md (missing)"]);

    // The worktree is the folder; the project is outside it, but it is one of
    // the branch's roots: what the branch holds there is present, nothing else is.
    const { execFileSync } = await import("child_process");
    const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@x", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@x" };
    const git = (...args: string[]) => execFileSync("git", args, { cwd: site, encoding: "utf8", env });
    git("init", "-q", "-b", "main");
    git("add", "README.md");
    git("commit", "-qm", "init");
    git("checkout", "-qb", "clawbox/run-bbbbbbbb");
    fs.mkdirSync(path.join(site, "docs"));
    fs.writeFileSync(path.join(site, "docs", "new.md"), "new\n");
    git("add", "docs");
    git("commit", "-qm", "work");
    git("checkout", "-q", "main");
    const tree = path.join(root, "tree");
    fs.mkdirSync(tree);
    const place = { dir: tree, branch: { repo: site, name: "clawbox/run-bbbbbbbb", roots: [tree, site] } };
    expect(await team.missingDeliverables(place, [`${site}/docs/new.md`, `${site}/README.md`, `${site}/gone.md`, "../beside.md", far]))
      .toEqual([`${site}/gone.md (missing)`, "../beside.md (missing)", `${far} (missing)`]);
  });

  it("judges no absolute path outside the project: a plan that names one names nothing of the task's", () => {
    // team-g4cfurux: every task's hint ended with the planner's own artifact
    // folder, /…/data/coding-agent-artifacts/run-…/ — never looked for, so
    // always "missing", and a single run that did all five tasks failed the team.
    const tree = path.join(root, "tree");
    const place = { dir: tree, branch: { repo: site, name: "clawbox/run-cccccccc", roots: [tree, site] } };
    const artifacts = path.join(root, "data", "coding-agent-artifacts", "run-2kb4fwar");
    expect(team.insidePlace(place, artifacts)).toBe(false);
    expect(team.insidePlace(place, `${site}/../beside.md`)).toBe(false);
    // Inside the folder or one of the branch's roots, and every relative path: judged as before.
    expect(team.insidePlace(place, `${tree}/docs/new.md`)).toBe(true);
    expect(team.insidePlace(place, `${site}/docs/new.md`)).toBe(true);
    expect(team.insidePlace(place, "docs/new.md")).toBe(true);
    expect(team.insidePlace(place, "../beside.md")).toBe(true);
    expect(team.insidePlace({ dir: site, branch: null }, artifacts)).toBe(false);
    expect(team.namedDeliverables(["scripts/", "VERIFICATION.md", `${artifacts}/`]).filter((n) => team.insidePlace(place, n))).toEqual(["scripts", "VERIFICATION.md"]);
  });
});

/**
 * Placement (TASK-3655): a team's worker and reviewer go where the task's pin,
 * the team's `machines` or the owner's setting says — decided just before each
 * start and recorded on the run and the cast list; the spawn does not read it
 * yet. With every role on the box nothing on the board changes.
 */
describe("placement of a team's runs", () => {
  const view = (over: Partial<import("@/lib/coding-machines-shape").MachineView> & { id: string; name: string }) => ({
    kind: "ssh" as const, user: "dev", createdAt: 1, host: "203.0.113.7", port: 22, hostKey: "203.0.113.7 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAA", fingerprint: `SHA256:${"a".repeat(43)}`,
    hasKey: true, busy: false, healthy: true, ...over,
  });
  const machinesOf = (role: string) => starts.filter((s) => (s.team as { role?: string } | null)?.role === role).map((s) => s.machine ?? null);

  it("changes nothing while every role is on the box: no machine read, no field on the runs or the board", async () => {
    outcomes = [{ summary: PLAN }, { summary: "index done", filesTouched: ["index.html"] }, { summary: "app done", filesTouched: ["app.js"] }];
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    expect(machineStore.machineViews).not.toHaveBeenCalled();
    expect(starts.every((s) => !("machine" in s))).toBe(true);
    expect(done).not.toHaveProperty("placement");
    for (const ref of done.runs) {
      expect(ref).not.toHaveProperty("machine");
      expect(ref).not.toHaveProperty("placementNote");
    }
    expect(done.tasks.every((t) => !("machine" in t))).toBe(true);
  });

  it("sends workers to a free healthy machine on auto, keeps reviewers on the box, and names the machine on the cast list", async () => {
    runner.getRolePlacement.mockResolvedValue({ worker: "auto", reviewer: "local" });
    machineStore.machineViews.mockResolvedValue([view({ id: "m-sick0001", name: "old-pc", healthy: false }), view({ id: "m-build001", name: "build-pc" })]);
    outcomes = [{ summary: PLAN }, { summary: "index done", filesTouched: ["index.html"] }, { summary: "app done", filesTouched: ["app.js"] }];
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    expect(machinesOf("worker")).toEqual([{ id: "m-build001", name: "build-pc" }, { id: "m-build001", name: "build-pc" }]);
    expect(machinesOf("reviewer")).toEqual([null, null]);
    expect(done.runs.filter((r) => r.role === "worker").map((r) => r.machine)).toEqual(["build-pc", "build-pc"]);
    expect(done.runs.filter((r) => r.role !== "worker").every((r) => !("machine" in r) && !("placementNote" in r))).toBe(true);
  });

  it("puts a task the planner pinned to a machine that is gone on the box, with the note, for its worker and its reviewer", async () => {
    runner.getRolePlacement.mockResolvedValue({ worker: "auto", reviewer: "auto" });
    machineStore.machineViews.mockResolvedValue([view({ id: "m-build001", name: "build-pc" })]);
    const pinned = JSON.stringify([
      { task_description: "Scaffold index.html", files_hint: ["index.html"], machine: "GPU-Box" },
      { task_description: "Wire app.js", depends_on: ["t1"], files_hint: ["app.js"] },
    ]);
    outcomes = [{ summary: pinned }, { summary: "index done", filesTouched: ["index.html"] }, { summary: "app done", filesTouched: ["app.js"] }];
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    expect(done.tasks.map((t) => t.machine)).toEqual(["gpu-box", undefined]);
    const t1 = done.runs.filter((r) => r.taskId === "t1");
    expect(t1.map((r) => r.role)).toEqual(["worker", "reviewer"]);
    for (const ref of t1) {
      expect(ref).not.toHaveProperty("machine");
      expect(ref.placementNote).toBe("machine_missing");
    }
    // The task beside it is not pinned: the owner's auto sends both its runs to the free machine.
    expect(done.runs.filter((r) => r.taskId === "t2").map((r) => r.machine)).toEqual(["build-pc", "build-pc"]);
  });

  it("does not use a planner's pin on a team a coding run asked for: the owner's setting alone decides", async () => {
    runner.getRolePlacement.mockResolvedValue({ worker: "local", reviewer: "local" });
    machineStore.machineViews.mockResolvedValue([view({ id: "m-build001", name: "build-pc" })]);
    const pinned = JSON.stringify([
      { task_description: "Scaffold index.html", files_hint: ["index.html"], machine: "build-pc" },
      { task_description: "Wire app.js", depends_on: ["t1"], files_hint: ["app.js"] },
    ]);
    outcomes = [{ summary: pinned }, { summary: "index done", filesTouched: ["index.html"] }, { summary: "app done", filesTouched: ["app.js"] }];
    const board = await team.startTeam({ goal: "Build it on build-pc", directory: "site", source: "agent", ownerPlacement: true });
    const done = await finished(board.id);
    expect(done.tasks[0].machine).toBe("build-pc");
    expect(machinesOf("worker")).toEqual([null, null]);
    expect(machinesOf("reviewer")).toEqual([null, null]);
    expect(done.status).toBe("done");
  });

  it("keeps the team's own machines on its board, over the owner's setting, and refuses a name the box has no machine of", async () => {
    machineStore.listMachines.mockResolvedValue([view({ id: "m-build001", name: "build-pc" })]);
    machineStore.machineViews.mockResolvedValue([view({ id: "m-build001", name: "build-pc", busy: true })]);
    outcomes = [{ summary: PLAN }, { summary: "index done", filesTouched: ["index.html"] }, { summary: "app done", filesTouched: ["app.js"] }];
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "owner", machines: "worker=build-pc" });
    expect(board.placement).toEqual({ worker: "build-pc" });
    const done = await finished(board.id);
    // Busy: the box, with the note — never a wait, never a failed task.
    expect(done.status).toBe("done");
    expect(done.runs.filter((r) => r.role === "worker").map((r) => r.placementNote)).toEqual(["machine_busy", "machine_busy"]);
    await expect(team.startTeam({ goal: "Build it again", directory: "site", source: "owner", machines: "worker=nowhere" })).rejects.toThrow(/not one of this box's machines/);
    await expect(team.startTeam({ goal: "Build it again", directory: "site", source: "owner", machines: "planner=build-pc" })).rejects.toThrow(/planner always runs on the box/);
  });
});

/**
 * TASK-3451: acceptance checks on a team's tasks. Only while the owner's
 * switch is on: the planner is asked for each task's checks (or the worker
 * drafts them, copied onto the task when it settles); under review "each" the
 * task's reviewer judges them beside its verdict — one run; under "final" or
 * "none" a task whose list is worth a run gets a checker of its own where the
 * team has a branch. A failed check rejects the task — one more attempt, its
 * worker told what failed — once the round hook was asked; the hook's stop
 * closes it. Off, the team runs as it always did, byte for byte.
 */
describe("acceptance checks on a team's tasks (TASK-3451)", () => {
  const CHECKS = [
    { text: "npm test passes", evidence: "test" },
    { text: "index.html has a <title>", evidence: "file" },
    { text: "node app.js prints ready", evidence: "command" },
  ];
  const HELD = CHECKS.map((c, i) => ({ id: `c${i + 1}`, ...c, origin: "agent" }));
  const CHECKED_PLAN = (shape?: Record<string, unknown>) => {
    const tasks = [
      { task_description: "Scaffold index.html", files_hint: ["index.html"], checks: CHECKS },
      { task_description: "Wire app.js", depends_on: ["t1"], files_hint: ["app.js"] },
    ];
    return JSON.stringify(shape ? { shape, tasks } : tasks);
  };
  const answer = (verdict: Record<string, unknown> | null, results: Array<[string, string]>) => ({
    summary: JSON.stringify({ ...(verdict ?? {}), checks: results.map(([result, evidence], i) => ({ id: `c${i + 1}`, result, evidence })) }),
  });
  const roleOf = (s: Record<string, unknown>) => (s.team as { role: string } | null)?.role ?? "run";
  const ofTask = (r: string, taskId: string) => starts.filter((s) => roleOf(s) === r && (s.team as { taskId: string | null }).taskId === taskId);
  /** The box width the planner was told, read back off its brief. */
  const widthOf = (brief: unknown) => Number(/This box runs at most (\d+) of the team's runs/.exec(String(brief))?.[1]);
  let hook: ReturnType<typeof vi.fn> | null;

  beforeEach(() => {
    runner.getAcceptanceChecks.mockResolvedValue(true);
    hook = null;
  });
  afterEach(async () => {
    (await import("@/lib/coding-acceptance-check")).setAcceptanceRoundHook(null);
  });
  const setHook = async (decision: Record<string, unknown>) => {
    hook = vi.fn(async () => decision);
    (await import("@/lib/coding-acceptance-check")).setAcceptanceRoundHook(hook as never);
  };

  it("with the switch OFF is today's team, byte for byte — even when the planner wrote checks", async () => {
    runner.getAcceptanceChecks.mockResolvedValue(false);
    outcomes = [{ summary: JSON.stringify([{ task_description: "Scaffold index.html", files_hint: ["index.html"], checks: CHECKS.slice(0, 1) }, { task_description: "Wire app.js", depends_on: ["t1"], files_hint: ["app.js"], checks: CHECKS }]) }, { summary: "a", filesTouched: ["index.html"] }, { summary: "b", filesTouched: ["app.js"] }];
    reviews = [answer({ verdict: "accepted", notes: "" }, [["fail", "2 failed"], ["pass", "ok"], ["pass", "ok"]]), answer({ verdict: "accepted", notes: "" }, [["fail", "2 failed"], ["pass", "ok"], ["pass", "ok"]])];
    const board = await team.startTeam({ goal: "g", title: "Named", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    const { PLANNER_BRIEF, withBoxWidth } = await import("@/lib/coding-team-planner");
    const { SHELL_REVIEWER_BRIEF } = await import("@/lib/coding-team-reviewer");
    const planner = starts[0];
    expect(planner.extraBrief).toBe(withBoxWidth(PLANNER_BRIEF, widthOf(planner.extraBrief)));
    expect(done.tasks.map((t) => t.acceptance)).toEqual([null, null]);
    for (const w of starts.filter((s) => roleOf(s) === "worker")) {
      expect(w).not.toHaveProperty("acceptance");
      expect(String(w.task)).not.toContain("Acceptance checks");
    }
    for (const r of starts.filter((s) => roleOf(s) === "reviewer")) {
      expect(r.extraBrief).toBe(SHELL_REVIEWER_BRIEF);
      expect(String(r.task)).not.toContain("Acceptance checks");
    }
    // The checks a reviewer answered anyway decide nothing: both accepted, nothing noted.
    expect(done.tasks.map((t) => t.review?.verdict)).toEqual(["accepted", "accepted"]);
    expect(done.log.some((e) => /acceptance/i.test(e.message))).toBe(false);
  });

  it("asks the planner for checks, hands a task's list to its worker and its reviewer, and stores the reviewer's result per check", async () => {
    outcomes = [{ summary: CHECKED_PLAN() }, { summary: "index", filesTouched: ["index.html"] }, { summary: "app", filesTouched: ["app.js"] }];
    reviews = [answer({ verdict: "accepted", notes: "fine" }, [["pass", "npm test: 12 passed"], ["pass", "<title>Site</title> on line 4"], ["unverified", "node is not installed here"]])];
    const board = await team.startTeam({ goal: "g", title: "Named", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    const { PLANNER_BRIEF, withBoxWidth, withPlannedChecks } = await import("@/lib/coding-team-planner");
    const { SHELL_REVIEWER_BRIEF, withReviewChecks } = await import("@/lib/coding-team-reviewer");
    expect(starts[0].extraBrief).toBe(withBoxWidth(withPlannedChecks(PLANNER_BRIEF), widthOf(starts[0].extraBrief)));
    // t1's worker works to the planner's list: as its run's `acceptance`, and in its task text.
    const [w1] = ofTask("worker", "t1");
    expect(w1.acceptance).toEqual(CHECKS);
    expect(String(w1.task)).toContain("Acceptance checks — this task is done when these hold; work to them and verify each before you finish:\n- c1 (test): npm test passes\n- c2 (file): index.html has a <title>\n- c3 (command): node app.js prints ready");
    // t2 had none: its worker drafts (the runner's brief), nothing is handed to it.
    const [w2] = ofTask("worker", "t2");
    expect(w2).not.toHaveProperty("acceptance");
    expect(String(w2.task)).not.toContain("Acceptance checks");
    // The reviewer IS the checker: one run, the list in its task, the ask in its brief.
    const [r1] = ofTask("reviewer", "t1");
    expect(r1.extraBrief).toBe(withReviewChecks(SHELL_REVIEWER_BRIEF, true));
    expect(String(r1.task)).toContain("Acceptance checks — this task is done when they hold; answer a result for each beside your verdict:\n- c1 (test): npm test passes");
    expect(ofTask("reviewer", "t2")[0].extraBrief).toBe(SHELL_REVIEWER_BRIEF);
    expect(done.runs.filter((r) => r.role === "reviewer")).toHaveLength(2);
    expect(done.tasks[0].review).toMatchObject({ verdict: "accepted", notes: "fine" });
    expect(done.tasks[0].acceptance).toMatchObject({
      given: true,
      state: "passed",
      rounds: 1,
      fixRounds: 0,
      checkerRunId: "run-00000003",
      checks: HELD,
      results: [
        { id: "c1", result: "pass", evidence: "npm test: 12 passed", checkedAt: expect.any(Number) },
        { id: "c2", result: "pass", evidence: "<title>Site</title> on line 4", checkedAt: expect.any(Number) },
        { id: "c3", result: "unverified", evidence: "node is not installed here", checkedAt: expect.any(Number) },
      ],
    });
    expect(done.tasks[1].acceptance).toMatchObject({ given: false, state: "drafting", checks: [] });
    expect(done.log.map((e) => e.message)).toContain("Task t1's acceptance checks: 2 passed, 1 unverified (its reviewer, run-00000003).");
  });

  it("rejects on a failed check though the reviewer accepted, asks the round hook with the worker's run, and offers the task ONCE more, its worker told what failed", async () => {
    await setHook({ action: "fix", round: 1, max: 1 });
    outcomes = [{ summary: CHECKED_PLAN() }, { summary: "index", filesTouched: ["index.html"] }, { summary: "index again", filesTouched: ["index.html"] }, { summary: "app", filesTouched: ["app.js"] }];
    reviews = [
      answer({ verdict: "accepted", notes: "looks fine" }, [["fail", "npm test: 2 of 12 failed (title.test.js)"], ["pass", "ok"], ["pass", "ok"]]),
      answer({ verdict: "accepted", notes: "" }, [["pass", "npm test: 12 passed"], ["pass", "ok"], ["pass", "ok"]]),
    ];
    const board = await team.startTeam({ goal: "g", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    expect(hook).toHaveBeenCalledTimes(1);
    expect(hook).toHaveBeenCalledWith("run-00000002", { source: "checker", openPoint: "c1: npm test passes" });
    const t1 = done.tasks[0];
    expect(t1).toMatchObject({ attempts: 2, status: "complete", review: { verdict: "accepted" } });
    expect(t1.acceptance).toMatchObject({ state: "passed", rounds: 2, fixRounds: 1, checkerRunId: "run-00000005" });
    const rejected = done.log.filter((e) => e.type === "review").map((e) => e.message)[0];
    expect(rejected).toBe("Task t1 rejected: Acceptance checks failed (c1):");
    const again = ofTask("worker", "t1")[1];
    expect(String(again.task)).toContain("A previous attempt was rejected: Acceptance checks failed (c1):\n- c1: npm test passes — npm test: 2 of 12 failed (title.test.js)");
    expect(ofTask("worker", "t1")).toHaveLength(2);
  });

  it("closes the task rejected — no further attempt — when the round hook says stop, with its detail on the board", async () => {
    await setHook({ action: "stop", rounds: 1, max: 1, detail: "Round cap reached (1 of 1)." });
    outcomes = [{ summary: CHECKED_PLAN() }, { summary: "index", filesTouched: ["index.html"] }];
    reviews = [answer({ verdict: "accepted", notes: "" }, [["fail", "2 failed"], ["pass", "ok"], ["pass", "ok"]])];
    const board = await team.startTeam({ goal: "g", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("failed");
    const t1 = done.tasks[0];
    expect(t1).toMatchObject({ status: "rejected", attempts: 1, review: { verdict: "rejected", notes: "Acceptance checks failed (c1):\n- c1: npm test passes — 2 failed\n\nNo further attempt: Round cap reached (1 of 1)." } });
    expect(t1.acceptance).toMatchObject({ state: "failed", fixRounds: 0, note: "Round cap reached (1 of 1)." });
    expect(ofTask("worker", "t1")).toHaveLength(1);
    expect(ofTask("worker", "t2")).toHaveLength(0);
    expect(done.log.map((e) => e.message)).toContain("Task t1's acceptance checks: 2 passed, 1 failed (its reviewer, run-00000003); the round cap stopped it: Round cap reached (1 of 1).");
  });

  it("writes nothing for a task held while the round hook was out: no failed record, no spent round, no refused verdict", async () => {
    const { holdTask } = await import("@/lib/coding-team-board");
    type Board = Parameters<typeof holdTask>[0];
    // The live board, as saveBoard last wrote it (it stringifies the board, indented by 2).
    const stringify = vi.spyOn(JSON, "stringify");
    const liveBoard = () => stringify.mock.calls.map((c) => c[0] as Board | null).filter((b) => Array.isArray(b?.tasks) && b!.tasks.some((t) => t.task_id === "t2")).at(-1)!;
    hook = vi.fn(async () => {
      // Its dependency reopened meanwhile: the task is held (holdDependents).
      holdTask(liveBoard(), { kind: "system" }, "t2", "t1", "rejected — reopened");
      return { action: "fix", round: 1, max: 1 };
    });
    (await import("@/lib/coding-acceptance-check")).setAcceptanceRoundHook(hook as never);
    outcomes = [
      { summary: JSON.stringify([{ task_description: "Scaffold index.html", files_hint: ["index.html"] }, { task_description: "Wire app.js", depends_on: ["t1"], files_hint: ["app.js"], checks: CHECKS }]) },
      { summary: "index", filesTouched: ["index.html"] },
      { summary: "app", filesTouched: ["app.js"] },
      { summary: "app again", filesTouched: ["app.js"] },
    ];
    reviews = [
      { summary: JSON.stringify({ verdict: "accepted", notes: "" }) },
      answer({ verdict: "accepted", notes: "" }, [["fail", "2 failed"], ["pass", "ok"], ["pass", "ok"]]),
      answer({ verdict: "accepted", notes: "" }, [["pass", "ok"], ["pass", "ok"], ["pass", "ok"]]),
    ];
    let done: Awaited<ReturnType<typeof finished>>;
    try {
      const board = await team.startTeam({ goal: "g", directory: "site", source: "owner" });
      done = await finished(board.id);
    } finally {
      stringify.mockRestore();
    }
    expect(hook).toHaveBeenCalledTimes(1);
    expect(done.status).toBe("done");
    expect(done.alerts).toBe(0);
    expect(done.tasks[1]).toMatchObject({ status: "complete", holds: 1, review: { verdict: "accepted" } });
    expect(done.tasks[1].acceptance).toMatchObject({ state: "passed", fixRounds: 0 });
    expect(done.log.some((e) => /^Task t2's acceptance checks: .*1 failed/.test(e.message))).toBe(false);
  });

  it("keeps the reviewer's own verdict when its answer holds no result per check — the checks are left unchecked", async () => {
    outcomes = [{ summary: CHECKED_PLAN() }, { summary: "index", filesTouched: ["index.html"] }, { summary: "index again", filesTouched: ["index.html"] }, { summary: "app", filesTouched: ["app.js"] }];
    reviews = [{ summary: JSON.stringify({ verdict: "rejected", notes: "index.html has no <title>." }) }];
    const board = await team.startTeam({ goal: "g", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    expect(done.log.filter((e) => e.type === "review").map((e) => e.message)[0]).toBe("Task t1 rejected: index.html has no <title>.");
    expect(String(ofTask("worker", "t1")[1].task)).toContain("A previous attempt was rejected: index.html has no <title>.");
    expect(done.log.map((e) => e.message)).toContain("Task t1's acceptance checks were not checked: The checker's answer holds no JSON object with its checks.");
    // The second reviewer answered the default verdict, with no results either.
    expect(done.tasks[0].acceptance).toMatchObject({ state: "unchecked", results: [], rounds: 2, fixRounds: 0 });
  });

  it("in place — a read-only reviewer — takes a check that needs a run as unverified, never a failure", async () => {
    runner.resolveWorkingDirectory.mockResolvedValue({ directory: "/home/clawbox/clawbox/data/code-projects/site", projectId: "site" });
    outcomes = [{ summary: CHECKED_PLAN() }, { summary: "index", filesTouched: ["index.html"] }, { summary: "app", filesTouched: ["app.js"] }];
    reviews = [answer({ verdict: "accepted", notes: "" }, [["fail", "could not run npm test"], ["pass", "<title> is there"], ["fail", "could not run node"]])];
    const board = await team.startTeam({ goal: "g", projectId: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    const { REVIEWER_BRIEF, withReviewChecks } = await import("@/lib/coding-team-reviewer");
    const [r1] = ofTask("reviewer", "t1");
    expect(r1).toMatchObject({ readOnly: true, extraBrief: withReviewChecks(REVIEWER_BRIEF, false) });
    expect(done.tasks[0]).toMatchObject({ attempts: 1, review: { verdict: "accepted" } });
    expect(done.tasks[0].acceptance?.results.map((r) => r.result)).toEqual(["unverified", "pass", "unverified"]);
    expect(done.tasks[0].acceptance?.state).toBe("passed");
  });

  it("in place, does not reject a task only for a check it could not run: unverified is not failed, and the record says unverified", async () => {
    runner.resolveWorkingDirectory.mockResolvedValue({ directory: "/home/clawbox/clawbox/data/code-projects/site", projectId: "site" });
    outcomes = [{ summary: CHECKED_PLAN() }, { summary: "index", filesTouched: ["index.html"] }, { summary: "app", filesTouched: ["app.js"] }];
    // It rejects, and the only failure it reports is the test it could not run
    // here: it says so, with no finding of its own.
    reviews = [answer({ verdict: "rejected", notes: "npm test could not be run, so it may not pass", findings: [] }, [["fail", "could not run npm test"], ["pass", "<title> is there"], ["pass", "ok"]])];
    const board = await team.startTeam({ goal: "g", projectId: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    expect(done.tasks[0]).toMatchObject({ attempts: 1, review: { verdict: "accepted" } });
    expect(done.tasks[0].acceptance?.results.map((r) => r.result)).toEqual(["unverified", "pass", "unverified"]);
  });

  it("in place, keeps a rejection the reviewer gave on a finding of its own, with no check failed", async () => {
    runner.resolveWorkingDirectory.mockResolvedValue({ directory: "/home/clawbox/clawbox/data/code-projects/site", projectId: "site" });
    outcomes = [{ summary: CHECKED_PLAN() }, { summary: "index", filesTouched: ["index.html"] }, { summary: "index again", filesTouched: ["index.html"] }, { summary: "app", filesTouched: ["app.js"] }];
    reviews = [
      answer({ verdict: "rejected", notes: "index.html drops the existing footer" }, [["unverified", "cannot run here"], ["pass", "<title> is there"], ["unverified", "cannot run here"]]),
      answer({ verdict: "accepted", notes: "" }, [["unverified", "cannot run here"], ["pass", "<title> is there"], ["unverified", "cannot run here"]]),
    ];
    const board = await team.startTeam({ goal: "g", projectId: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.log.filter((e) => e.type === "review" && e.task_id === "t1").map((e) => e.message)[0]).toMatch(/^Task t1 rejected: index.html drops the existing footer/);
    expect(done.tasks[0]).toMatchObject({ attempts: 2, review: { verdict: "accepted" } });
  });

  it("in place, keeps a rejection that names a finding of its own beside a check it could not run: the finding reaches the next worker", async () => {
    runner.resolveWorkingDirectory.mockResolvedValue({ directory: "/home/clawbox/clawbox/data/code-projects/site", projectId: "site" });
    outcomes = [{ summary: CHECKED_PLAN() }, { summary: "index", filesTouched: ["index.html"] }, { summary: "index again", filesTouched: ["index.html"] }, { summary: "app", filesTouched: ["app.js"] }];
    reviews = [
      answer(
        { verdict: "rejected", notes: "index.html drops the existing footer; npm test could not be run here", findings: ["index.html drops the existing footer"] },
        [["fail", "could not run npm test"], ["pass", "<title> is there"], ["pass", "ok"]],
      ),
      answer({ verdict: "accepted", notes: "", findings: [] }, [["unverified", "cannot run here"], ["pass", "<title> is there"], ["unverified", "cannot run here"]]),
    ];
    const board = await team.startTeam({ goal: "g", projectId: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.log.filter((e) => e.type === "review" && e.task_id === "t1").map((e) => e.message)[0]).toMatch(/^Task t1 rejected: index.html drops the existing footer/);
    expect(String(ofTask("worker", "t1")[1].task)).toContain("A previous attempt was rejected: index.html drops the existing footer");
    // The checks it could not run are on the record as unverified, not failed.
    expect(done.log.map((e) => e.message)).toContain("Task t1's acceptance checks: 1 passed, 2 unverified (its reviewer, run-00000003).");
    expect(done.tasks[0]).toMatchObject({ attempts: 2, review: { verdict: "accepted" } });
  });

  it("in place, keeps the rejection of an answer that does not say whether it found anything of its own (no findings list)", async () => {
    runner.resolveWorkingDirectory.mockResolvedValue({ directory: "/home/clawbox/clawbox/data/code-projects/site", projectId: "site" });
    outcomes = [{ summary: CHECKED_PLAN() }, { summary: "index", filesTouched: ["index.html"] }, { summary: "index again", filesTouched: ["index.html"] }, { summary: "app", filesTouched: ["app.js"] }];
    reviews = [
      answer({ verdict: "rejected", notes: "index.html drops the existing footer" }, [["fail", "could not run npm test"], ["pass", "<title> is there"], ["pass", "ok"]]),
      answer({ verdict: "accepted", notes: "" }, [["unverified", "cannot run here"], ["pass", "<title> is there"], ["unverified", "cannot run here"]]),
    ];
    const board = await team.startTeam({ goal: "g", projectId: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.log.filter((e) => e.type === "review" && e.task_id === "t1").map((e) => e.message)[0]).toMatch(/^Task t1 rejected: index.html drops the existing footer/);
    expect(done.tasks[0]).toMatchObject({ attempts: 2, review: { verdict: "accepted" } });
  });

  it("copies the list a worker drafted onto its task when it settles, and its reviewer judges it", async () => {
    const drafted = { minFiles: 3, given: false, checks: HELD, state: "ready", results: [], rounds: 0, fixRounds: 0, checkerRunId: null, checkedAt: null, note: null, chain: null, checkout: null };
    // At the owner's size (3 files): a drafted list below it is no part of the review.
    outcomes = [{ summary: PLAN }, { summary: "index", filesTouched: ["index.html", "style.css", "logo.svg"], acceptance: drafted }, { summary: "app", filesTouched: ["app.js"] }];
    reviews = [answer({ verdict: "accepted", notes: "" }, [["pass", "ok"], ["pass", "ok"], ["pass", "ok"]])];
    const board = await team.startTeam({ goal: "g", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    expect(done.log.map((e) => e.message)).toContain("Task t1's worker (run-00000002) drafted 3 acceptance checks; they are the task's now.");
    expect(String(ofTask("reviewer", "t1")[0].task)).toContain("- c3 (command): node app.js prints ready");
    expect(done.tasks[0].acceptance).toMatchObject({ given: false, state: "passed", checks: HELD });
    expect(done.tasks[1].acceptance).toMatchObject({ state: "drafting", checks: [] });
  });

  it("leaves a drafted list below the owner's size as it was when the reviewer does not finish: no unchecked record, no checker named", async () => {
    const drafted = { minFiles: 3, given: false, checks: HELD, state: "ready", results: [], rounds: 0, fixRounds: 0, checkerRunId: null, checkedAt: null, note: null, chain: null, checkout: null };
    outcomes = [{ summary: PLAN }, { summary: "index", filesTouched: ["index.html"], acceptance: drafted }, { summary: "app", filesTouched: ["app.js"] }];
    reviews = [{ status: "failed" }];
    const board = await team.startTeam({ goal: "g", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.tasks[0].review?.notes).toBe("Accepted by rule: the reviewer did not finish.");
    expect(done.tasks[0].acceptance).toMatchObject({ state: "ready", results: [], rounds: 0, checkerRunId: null });
  });

  it("leaves a drafted list below the owner's size out of the review: the reviewer is not asked for it, and the verdict is its own", async () => {
    const drafted = { minFiles: 3, given: false, checks: HELD, state: "ready", results: [], rounds: 0, fixRounds: 0, checkerRunId: null, checkedAt: null, note: null, chain: null, checkout: null };
    outcomes = [{ summary: PLAN }, { summary: "index", filesTouched: ["index.html"], acceptance: drafted }, { summary: "app", filesTouched: ["app.js"] }];
    reviews = [answer({ verdict: "accepted", notes: "" }, [["pass", "ok"], ["fail", "no title"], ["pass", "ok"]])];
    const board = await team.startTeam({ goal: "g", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    expect(String(ofTask("reviewer", "t1")[0].task)).not.toContain("Acceptance checks");
    expect(done.tasks[0]).toMatchObject({ attempts: 1, review: { verdict: "accepted" }, acceptance: { state: "ready", results: [] } });
  });

  it("says on the board which of the plan's lists were dropped — the plan stands, those workers draft", async () => {
    outcomes = [{ summary: JSON.stringify([{ task_description: "Scaffold index.html", files_hint: ["index.html"], checks: CHECKS.slice(0, 2) }, { task_description: "Wire app.js", depends_on: ["t1"], files_hint: ["app.js"] }]) }, { summary: "a", filesTouched: ["index.html"] }, { summary: "b", filesTouched: ["app.js"] }];
    const board = await team.startTeam({ goal: "g", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    expect(done.log.map((e) => e.message)).toContain("Acceptance checks left out of the plan, so each of these tasks' workers drafts its own: t1 (The draft must hold 3 to 5 checks).");
    expect(done.tasks[0].acceptance).toMatchObject({ given: false, state: "drafting", checks: [] });
    expect(done.alerts).toBe(0);
  });

  describe("under review \"final\" or \"none\"", () => {
    it("starts a checker for a task the planner gave a list — on the checker's brief, in the review checkout — whose failed check rejects and re-offers it once", async () => {
      outcomes = [{ summary: CHECKED_PLAN({ parallelism: 1, review: "final", rationale: "" }) }, { summary: "index", filesTouched: ["index.html"] }, { summary: "index again", filesTouched: ["index.html"] }, { summary: "app", filesTouched: ["app.js"] }];
      reviews = [
        answer(null, [["pass", "ok"], ["fail", "index.html has no <title>"], ["pass", "ok"]]),
        answer(null, [["pass", "ok"], ["pass", "<title>Site</title>"], ["pass", "ok"]]),
      ];
      const board = await team.startTeam({ goal: "g", directory: "site", source: "owner" });
      const done = await finished(board.id);
      expect(done.status).toBe("done");
      expect(starts.map(roleOf)).toEqual(["planner", "worker", "reviewer", "worker", "reviewer", "worker", "reviewer"]);
      const { CHECKER_BRIEF } = await import("@/lib/coding-acceptance");
      const [c1] = ofTask("reviewer", "t1");
      expect(c1).toMatchObject({ extraBrief: CHECKER_BRIEF, directory: "/home/clawbox/Projects/site/.clawbox/worktrees/review-t1-1", projectId: null });
      expect(c1).not.toHaveProperty("readOnly");
      // A cloud worker's checker takes the reviewer role's provider.
      expect(c1).not.toHaveProperty("provider");
      expect(String(c1.task)).toMatch(/^Acceptance check of run-00000002\. Check each of these against the finished work/);
      expect(String(c1.task)).toContain(`a throwaway checkout of the run's branch clawbox/${board.id}`);
      expect(done.log.filter((e) => e.type === "review").map((e) => e.message)[0]).toBe("Task t1 rejected: Acceptance checks failed (c2):");
      expect(String(ofTask("worker", "t1")[1].task)).toContain("A previous attempt was rejected: Acceptance checks failed (c2):\n- c2: index.html has a <title> — index.html has no <title>");
      expect(done.tasks[0]).toMatchObject({ attempts: 2, review: { verdict: "accepted", notes: "Its acceptance checks passed: 3 passed. The team's final review checks the merged result." } });
      expect(done.tasks[0].acceptance).toMatchObject({ state: "passed", rounds: 2, fixRounds: 1 });
      // The second look is told what the first one failed (TASK-4087).
      expect(String(c1.task)).not.toContain("This is not the first look");
      expect(String(ofTask("reviewer", "t1")[1].task)).toContain("- c2: index.html has a <title> — it said: index.html has no <title>");
      // t2 holds no list: the rule, as today, and no checker.
      expect(done.tasks[1].review?.notes).toBe("Accepted by rule; the team's final review checks the merged result.");
      expect(done.finalReview).toMatchObject({ verdict: "accepted" });
    });

    it("names a given file apart to the checker when it is no longer what the worker was handed (TASK-4087)", async () => {
      const given = await givenFile();
      const kept = path.join(path.dirname(given.path), "kept.md");
      fs.writeFileSync(kept, "as it was");
      runner.givenSince.mockResolvedValue({ files: ["kept.md"], refused: ["late.md"], since: ["brief.md"] });
      outcomes = [{ summary: CHECKED_PLAN({ parallelism: 1, review: "final", rationale: "" }) }, { summary: "index", filesTouched: ["index.html"] }, { summary: "app", filesTouched: ["app.js"] }];
      reviews = [answer(null, [["pass", "ok"], ["pass", "ok"], ["pass", "ok"]])];
      const board = await team.startTeam({ goal: "g", directory: "site", source: "owner", inputs: [given.path, kept] });
      expect((await finished(board.id)).status).toBe("done");
      const task = String(ofTask("reviewer", "t1")[0].task);
      expect(task).toContain("The run was given these files: kept.md.");
      expect(task).toContain("Also in your $CLAWBOX_RUN_INPUTS_DIR: brief.md, changed or put there after");
      expect(task).toContain("The device could not hand the run late.md: what only that file says is no fault of the run either.");
      // Asked of the worker whose work is checked, about where each file lies now.
      expect(runner.givenSince).toHaveBeenCalledWith("run-00000002", [{ name: "brief.md", at: given.path }, { name: "kept.md", at: kept }]);
    });

    it("starts no checker on a team stopped while its given files are compared (TASK-4087)", async () => {
      let boardId = "";
      runner.givenSince.mockImplementation(async () => {
        team.stopTeam(boardId);
        return { files: [], refused: [], since: [] };
      });
      outcomes = [{ summary: CHECKED_PLAN({ parallelism: 1, review: "final", rationale: "" }) }, { summary: "index", filesTouched: ["index.html"] }];
      ({ id: boardId } = await team.startTeam({ goal: "g", directory: "site", source: "owner" }));
      expect((await finished(boardId)).status).toBe("stopped");
      expect(runner.givenSince).toHaveBeenCalledTimes(1);
      expect(starts.map(roleOf)).toEqual(["planner", "worker"]);
    });

    it("starts a local worker's checker on the box's own engine, never the reviewer role's provider (round 6)", async () => {
      const start = runner.startRun.getMockImplementation()!;
      // The owner put the team's workers on the box's own engine.
      runner.startRun.mockImplementation(async (input: Record<string, unknown>) => {
        const run = await start(input as never);
        if (roleOf(input) === "worker") Object.assign(run as object, { provider: "local" });
        return run;
      });
      outcomes = [{ summary: CHECKED_PLAN({ parallelism: 1, review: "final", rationale: "" }) }, { summary: "index", filesTouched: ["index.html"] }, { summary: "app", filesTouched: ["app.js"] }];
      reviews = [answer(null, [["pass", "ok"], ["pass", "<title>Site</title>"], ["pass", "ok"]])];
      const board = await team.startTeam({ goal: "g", directory: "site", source: "owner" });
      const done = await finished(board.id);
      expect(done.status).toBe("done");
      const { CHECKER_BRIEF } = await import("@/lib/coding-acceptance");
      const [c1] = ofTask("reviewer", "t1");
      expect(c1).toMatchObject({ extraBrief: CHECKER_BRIEF, provider: "local" });
      // The team's final review is no checker: its role's provider, as before.
      expect(starts.filter((s) => roleOf(s) === "reviewer" && s.extraBrief !== CHECKER_BRIEF).every((s) => !("provider" in s))).toBe(true);
    });

    it.each([
      ["checker", { parallelism: 1, review: "final", rationale: "" }, "completed"],
      ["checker", { parallelism: 1, review: "final", rationale: "" }, "failed"],
      ["reviewer", undefined, "completed"],
    ] as const)("judges no check from a %s whose output was passed over unread after a restart (review %o, ended %s): the task is rejected and the next one's results are the record", async (who, shape, status) => {
      outcomes = [{ summary: CHECKED_PLAN(shape) }, { summary: "index", filesTouched: ["index.html"] }, { summary: "index again", filesTouched: ["index.html"] }, { summary: "app", filesTouched: ["app.js"] }];
      const passed = answer({ verdict: "accepted", notes: "" }, [["pass", "ok"], ["pass", "ok"], ["pass", "ok"]]);
      reviews = [{ ...passed, status, outputUnread: true }, passed];
      const board = await team.startTeam({ goal: "g", directory: "site", source: "owner" });
      const done = await finished(board.id);
      expect(done.status).toBe("done");
      const why = `t1 was not accepted: the output of its ${who} (run-00000003) could not be read after a restart.`;
      expect(done.log.filter((e) => e.type === "review" && e.task_id === "t1").map((e) => e.message)[0]).toBe(`Task t1 rejected: ${why}`);
      expect(done.log.filter((e) => e.type === "alert").map((e) => e.message)).toEqual([`ALERT: ${why}`]);
      expect(done.tasks[0]).toMatchObject({ attempts: 2, review: { verdict: "accepted" }, acceptance: { state: "passed", rounds: 1, checkerRunId: "run-00000005" } });
    });

    it("writes no failed record for an attempt the owner stopped while the round hook was being asked", async () => {
      outcomes = [{ summary: CHECKED_PLAN({ parallelism: 1, review: "final", rationale: "" }) }, { summary: "index", filesTouched: ["index.html"] }, { summary: "index again", filesTouched: ["index.html"] }, { summary: "app", filesTouched: ["app.js"] }];
      reviews = [answer(null, [["pass", "ok"], ["fail", "index.html has no <title>"], ["pass", "ok"]])];
      let boardId = "";
      // The owner presses Stop while the hook is out.
      hook = vi.fn(async () => {
        team.stopTeam(boardId);
        return { action: "off" };
      });
      (await import("@/lib/coding-acceptance-check")).setAcceptanceRoundHook(hook as never);
      const board = await team.startTeam({ goal: "g", directory: "site", source: "owner" });
      boardId = board.id;
      const done = await finished(board.id);
      expect(done.status).toBe("stopped");
      expect(hook).toHaveBeenCalledTimes(1);
      expect(done.tasks[0].acceptance?.state).not.toBe("failed");
      expect(done.log.map((e) => e.message).some((m) => /acceptance checks: .*1 failed/.test(m))).toBe(false);
    });

    it("checks a fix of failed checks again whatever its size: a list that failed stays required until it is judged", async () => {
      const drafted = { minFiles: 3, given: false, checks: HELD, state: "ready", results: [], rounds: 0, fixRounds: 0, checkerRunId: null, checkedAt: null, note: null, chain: null, checkout: null };
      outcomes = [
        { summary: JSON.stringify({ shape: { parallelism: 1, review: "none", rationale: "" }, tasks: JSON.parse(PLAN) }) },
        { summary: "index", filesTouched: ["index.html", "style.css", "logo.svg"], acceptance: drafted },
        // The fix changes one file only.
        { summary: "index fixed", filesTouched: ["index.html"] },
        { summary: "app", filesTouched: ["app.js"] },
      ];
      reviews = [answer(null, [["fail", "2 failed"], ["pass", "ok"], ["pass", "ok"]]), answer(null, [["pass", "ok"], ["pass", "ok"], ["pass", "ok"]])];
      const board = await team.startTeam({ goal: "g", directory: "site", source: "owner" });
      const done = await finished(board.id);
      expect(ofTask("reviewer", "t1")).toHaveLength(2);
      expect(done.tasks[0]).toMatchObject({ attempts: 2, acceptance: { state: "passed" } });
      expect(done.tasks[0].review?.notes).not.toMatch(/^Accepted by rule/);
    });

    it("starts one for a drafted list only when its worker changed at least the owner's number of files", async () => {
      const drafted = { minFiles: 3, given: false, checks: HELD, state: "ready", results: [], rounds: 0, fixRounds: 0, checkerRunId: null, checkedAt: null, note: null, chain: null, checkout: null };
      outcomes = [
        { summary: JSON.stringify({ shape: { parallelism: 1, review: "none", rationale: "" }, tasks: JSON.parse(PLAN) }) },
        { summary: "index", filesTouched: ["index.html"], acceptance: drafted },
        { summary: "app", filesTouched: ["app.js", "lib/a.js", "lib/b.js"], acceptance: drafted },
      ];
      reviews = [answer(null, [["pass", "ok"], ["pass", "ok"], ["unverified", "no node"]])];
      const board = await team.startTeam({ goal: "g", directory: "site", source: "owner" });
      const done = await finished(board.id);
      expect(done.status).toBe("done");
      expect(starts.map(roleOf)).toEqual(["planner", "worker", "worker", "reviewer"]);
      expect(ofTask("reviewer", "t2")).toHaveLength(1);
      expect(done.tasks[0]).toMatchObject({ review: { notes: "Accepted by rule: the plan asked for no reviewer run." }, acceptance: { state: "ready", checks: HELD } });
      expect(done.tasks[1]).toMatchObject({ review: { notes: "Its acceptance checks passed: 2 passed, 1 unverified. The plan asked for no reviewer run." }, acceptance: { state: "passed" } });
    });

    it("checks a given list in place, read-only, where the team has no branch to check out: a check that needs a run is unverified", async () => {
      runner.resolveWorkingDirectory.mockResolvedValue({ directory: "/home/clawbox/clawbox/data/code-projects/site", projectId: "site" });
      outcomes = [{ summary: CHECKED_PLAN({ parallelism: 1, review: "none", rationale: "" }) }, { summary: "index", filesTouched: ["index.html"] }, { summary: "app", filesTouched: ["app.js"] }];
      reviews = [answer(null, [["pass", "ok"], ["pass", "index.html has <title>Site</title>"], ["pass", "ok"]])];
      const board = await team.startTeam({ goal: "g", projectId: "site", source: "owner" });
      const done = await finished(board.id);
      expect(done.status).toBe("done");
      expect(starts.map(roleOf)).toEqual(["planner", "worker", "reviewer", "worker"]);
      const [checker] = ofTask("reviewer", "t1");
      expect(checker).toMatchObject({ readOnly: true, directory: "/home/clawbox/clawbox/data/code-projects/site" });
      expect(String(checker.task)).toContain("which you may only read");
      expect(done.tasks[0].acceptance?.results.map((r) => r.result)).toEqual(["unverified", "pass", "unverified"]);
      expect(done.tasks[0]).toMatchObject({ review: { verdict: "accepted" }, acceptance: { given: true, state: "passed" } });
    });

    it("rejects a task in place when its file check fails, with no branch to check out", async () => {
      runner.resolveWorkingDirectory.mockResolvedValue({ directory: "/home/clawbox/clawbox/data/code-projects/site", projectId: "site" });
      outcomes = [{ summary: CHECKED_PLAN({ parallelism: 1, review: "none", rationale: "" }) }, { summary: "index", filesTouched: ["index.html"] }, { summary: "index again", filesTouched: ["index.html"] }, { summary: "app", filesTouched: ["app.js"] }];
      reviews = [answer(null, [["pass", "ok"], ["fail", "index.html has no <title>"], ["pass", "ok"]]), answer(null, [["pass", "ok"], ["pass", "now it has"], ["pass", "ok"]])];
      const board = await team.startTeam({ goal: "g", projectId: "site", source: "owner" });
      const done = await finished(board.id);
      expect(done.log.map((e) => e.message)).toEqual(expect.arrayContaining([expect.stringMatching(/^Task t1 rejected: Acceptance checks failed \(c2\)/)]));
      expect(done.tasks[0]).toMatchObject({ attempts: 2, review: { verdict: "accepted" } });
    });
  });

  it("hands a one-task plan's checks to its one run, and takes back what that run's own checker found", async () => {
    inSite();
    const ran = { minFiles: 3, given: true, checks: HELD.map((c) => ({ ...c, origin: "owner" })), state: "passed", results: HELD.map((c) => ({ id: c.id, result: "pass", evidence: "ok", checkedAt: 7 })), rounds: 1, fixRounds: 0, checkerRunId: "run-0000000a", checkedAt: 7, note: null, chain: null, checkout: null };
    outcomes = [
      { summary: JSON.stringify([{ task_description: "Scaffold index.html", files_hint: ["index.html"], checks: CHECKS }]) },
      { summary: "Built index.html.", filesTouched: [`${site}/index.html`], writes: { "index.html": "<title>Site</title>" }, acceptance: ran },
    ];
    const board = await team.startTeam({ goal: "Scaffold the site", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    expect(done.singleRun).toBe(true);
    const single = starts[1];
    expect(single.team).toBeUndefined();
    expect(single.acceptance).toEqual(CHECKS);
    // The planner's checks keep their origin on the task; the results are the run's.
    expect(done.tasks[0].acceptance).toEqual({ ...ran, checks: HELD, drafts: 0, outside: [] });
  });

  /**
   * The one run of a one-task plan settles `completed` while its own checker
   * is still to look: what that checker leaves — a fix round, a run that gave
   * up on its checks — comes after the status the team's first look took, and
   * is what the team judges.
   */
  describe("a one-task plan's run whose checker carries its settle on", () => {
    const checking = { minFiles: 3, given: true, checks: HELD, state: "checking", results: [], rounds: 0, fixRounds: 0, checkerRunId: null, checkedAt: null, note: null, chain: null, checkout: null };
    const results = (c2: [string, string]) => [
      { id: "c1", result: "pass", evidence: "ok", checkedAt: 9 },
      { id: "c2", result: c2[0], evidence: c2[1], checkedAt: 9 },
      { id: "c3", result: "pass", evidence: "ok", checkedAt: 9 },
    ];
    const ONE_TASK = JSON.stringify([{ task_description: "Scaffold index.html", files_hint: ["index.html"], checks: CHECKS }]);

    it("rejects the task when the run gave up on its checks — the failed ones named with their evidence, no further attempt, the team failed", async () => {
      inSite();
      await setHook({ action: "fix", round: 1, max: 1 });
      outcomes = [{ summary: ONE_TASK }, { summary: "Built index.html.", filesTouched: [`${site}/index.html`], writes: { "index.html": "<h1>Site</h1>" }, acceptance: checking }];
      const gaveUp = "Acceptance checks still failing after a fix round: c2 (index.html has a <title>). This is not finished. Resume it to carry on in the same session.";
      runner.waitForRunHome.mockImplementation(async (id: string) => {
        const run = runs.get(id);
        // Its checker, after the fix round: c2 still fails, and the run gave up.
        if (run?.acceptance) Object.assign(run, { status: "gave_up", error: gaveUp, acceptance: { ...checking, state: "failed", rounds: 2, fixRounds: 1, checkerRunId: "run-0000000b", checkedAt: 9, results: results(["fail", "index.html has no <title>"]) } });
        return run ?? null;
      });
      // Every board write as written (saveBoard stringifies the board, indented by 2).
      const stringify = vi.spyOn(JSON, "stringify");
      const board = await team.startTeam({ goal: "Scaffold the site", directory: "site", source: "owner" });
      const done = await finished(board.id);
      const written = stringify.mock.calls.flatMap((c, i) => (c[1] === null && c[2] === 2 && Array.isArray((c[0] as { tasks?: unknown } | null)?.tasks) ? [JSON.parse(String(stringify.mock.results[i].value)) as { tasks: Array<{ task_id: string; status: string; review: { verdict: string } | null }> }] : []));
      stringify.mockRestore();
      expect(done.singleRun).toBe(true);
      expect(done.status).toBe("failed");
      expect(done.error).toBe("The run for the plan's one task (run-00000002) finished, but its acceptance checks failed: c2. It can be resumed to carry on.");
      expect(done.tasks[0]).toMatchObject({ status: "rejected", review: { verdict: "rejected", notes: `Acceptance checks failed (c2):\n- c2: index.html has a <title> — index.html has no <title>\n\nNo further attempt: ${gaveUp}` } });
      expect(done.tasks[0].acceptance).toMatchObject({ state: "failed", fixRounds: 1, checks: HELD });
      expect(done.log.map((e) => e.message)).toContain("Task t1 rejected: Acceptance checks failed (c2):");
      // Closed in the rejection's own write: no board on disk ever offers it again.
      expect(written.some((b) => b.tasks.some((t) => t.task_id === "t1" && t.status === "rejected"))).toBe(true);
      expect(written.some((b) => b.tasks.some((t) => t.task_id === "t1" && t.status === "pending" && t.review?.verdict === "rejected"))).toBe(false);
      // The run's own checker asked the round hook with the run's id: the team asks nothing more, and starts nothing more.
      expect(hook).not.toHaveBeenCalled();
      expect(starts).toHaveLength(2);
    });

    it("names the failed checks of a run that had already given up on them when the team first looked (a restart)", async () => {
      inSite();
      const gaveUp = "Acceptance checks still failing after a fix round: c2 (index.html has a <title>). This is not finished. Resume it to carry on in the same session.";
      outcomes = [{ summary: ONE_TASK }, {
        status: "gave_up", summary: "Built index.html.", error: gaveUp, filesTouched: [`${site}/index.html`], writes: { "index.html": "<h1>Site</h1>" },
        acceptance: { ...checking, state: "failed", rounds: 2, fixRounds: 1, checkerRunId: "run-0000000b", checkedAt: 9, results: results(["fail", "index.html has no <title>"]) },
      }];
      const board = await team.startTeam({ goal: "Scaffold the site", directory: "site", source: "owner" });
      const done = await finished(board.id);
      expect(done.status).toBe("failed");
      expect(done.error).toBe("The run for the plan's one task (run-00000002) finished, but its acceptance checks failed: c2. It can be resumed to carry on.");
      expect(done.tasks[0]).toMatchObject({ status: "rejected", review: { verdict: "rejected" } });
      expect(done.tasks[0].review?.notes).toContain("- c2: index.html has a <title> — index.html has no <title>");
    });

    it("waits out a fix round still going when the wait ran out, and judges the run as its checker left it", async () => {
      inSite();
      outcomes = [{ summary: ONE_TASK }, { summary: "Built index.html.", filesTouched: [`${site}/index.html`], writes: { "index.html": "<h1>Site</h1>" }, acceptance: checking }];
      let looks = 0;
      runner.waitForRunHome.mockImplementation(async (id: string) => {
        const run = runs.get(id);
        looks += 1;
        if (run && looks === 1) {
          // The wait ran out in the fix round: the run is back at work, and settles with its checks passing.
          outcomes[1] = { summary: "Fixed the <title>.", writes: { "index.html": "<title>Site</title>" }, acceptance: { ...checking, state: "passed", rounds: 2, fixRounds: 1, checkerRunId: "run-0000000b", checkedAt: 9, results: results(["pass", "<title>Site</title>"]) } };
          Object.assign(run, { status: "running", waits: 0, acceptance: { ...checking, state: "fixing", rounds: 1, fixRounds: 1 } });
        }
        return run ?? null;
      });
      const board = await team.startTeam({ goal: "Scaffold the site", directory: "site", source: "owner" });
      const done = await finished(board.id);
      expect(looks).toBe(2);
      expect(done.status).toBe("done");
      expect(done.tasks[0]).toMatchObject({ status: "complete", result: "Fixed the <title>.", review: { verdict: "accepted" } });
      expect(done.tasks[0].acceptance).toMatchObject({ state: "passed", rounds: 2, fixRounds: 1 });
    });

    it("never accepts the task while its run is still landing — checks passed, the chain still opening its pull request — when the waits run out", async () => {
      inSite();
      const passed = { ...checking, state: "passed", rounds: 1, checkerRunId: "run-0000000b", checkedAt: 9, results: results(["pass", "<title>Site</title>"]) };
      outcomes = [{ summary: ONE_TASK }, { summary: "Built index.html.", filesTouched: [`${site}/index.html`], writes: { "index.html": "<title>Site</title>" }, acceptance: passed }];
      runner.waitForRunHome.mockImplementation(async (id: string) => runs.get(id) ?? null);
      runner.runChainOpen.mockImplementation(() => true);
      const board = await team.startTeam({ goal: "Scaffold the site", directory: "site", source: "owner" });
      const done = await finished(board.id);
      expect(done.status).not.toBe("done");
      expect(done.tasks[0].review?.verdict).not.toBe("accepted");
      expect(done.tasks[0].result).toMatch(/still landing/);
    });

    it("never accepts the task while its checks are still being checked when the waits run out", async () => {
      inSite();
      outcomes = [{ summary: ONE_TASK }, { summary: "Built index.html.", filesTouched: [`${site}/index.html`], writes: { "index.html": "<title>Site</title>" }, acceptance: checking }];
      // Every wait runs out with the checker still at work: completed, checking.
      runner.waitForRunHome.mockImplementation(async (id: string) => runs.get(id) ?? null);
      const board = await team.startTeam({ goal: "Scaffold the site", directory: "site", source: "owner" });
      const done = await finished(board.id);
      expect(done.status).not.toBe("done");
      expect(done.tasks[0].status).not.toBe("complete");
      expect(done.tasks[0].review?.verdict).not.toBe("accepted");
      expect(done.tasks[0].result).toMatch(/still being checked/);
    });

    it("fails the task as an unfinished run when its fix round ended without a verdict on the checks", async () => {
      inSite();
      outcomes = [{ summary: ONE_TASK }, { summary: "Built index.html.", filesTouched: [`${site}/index.html`], writes: { "index.html": "<h1>Site</h1>" }, acceptance: checking }];
      runner.waitForRunHome.mockImplementation(async (id: string) => {
        const run = runs.get(id);
        if (run?.acceptance) Object.assign(run, { status: "failed", summary: null, error: "Claude Code exited with code 1 after 900 tokens without reporting a result.", acceptance: { ...checking, state: "fixing", rounds: 1, fixRounds: 1 } });
        return run ?? null;
      });
      const board = await team.startTeam({ goal: "Scaffold the site", directory: "site", source: "owner" });
      const done = await finished(board.id);
      expect(done.status).toBe("failed");
      expect(done.error).toMatch(/^The run for the plan's one task did not finish: Claude Code exited with code 1 after 900 tokens/);
      expect(done.tasks[0]).toMatchObject({ status: "failed", result: "Claude Code exited with code 1 after 900 tokens without reporting a result." });
      expect(done.tasks[0].review).toBeFalsy();
      expect(runner.waitForRunHome).toHaveBeenCalledTimes(1);
    });
  });
});

describe("what a team is called (TASK-4089)", () => {
  const GOAL = "TASK-77, repo acme/shop, base origin/beta\nBuild the shop";
  const named = (over: Record<string, unknown>) => JSON.stringify({ ...over, tasks: JSON.parse(PLAN) });
  const planners = () => starts.filter((s) => (s.team as { role?: string } | null)?.role === "planner");

  it("keeps the title and subtitle it was given, over a reload of the store, and asks the planner for none", async () => {
    outcomes = [{ summary: named({ title: "Not this one" }) }];
    const NAMED = { title: "People can order online", subtitle: "Until now they had to call" };
    const board = await team.startTeam({ goal: GOAL, directory: "site", source: "agent", ...NAMED });
    expect(board).toMatchObject(NAMED);
    await finished(board.id);
    expect(String(planners()[0].extraBrief)).not.toContain('"title"');
    vi.resetModules();
    expect((await import("@/lib/coding-team-board")).loadBoard(board.id)).toMatchObject(NAMED);
  });

  it("is named by its planner, in the plan it answers anyway", async () => {
    outcomes = [{ summary: named({ title: "People can order online", subtitle: "Until now they had to call" }) }];
    const board = await team.startTeam({ goal: GOAL, directory: "site", source: "agent" });
    const done = await finished(board.id);
    expect(String(planners()[0].extraBrief)).toContain('"title"');
    expect(done).toMatchObject({ status: "done", title: "People can order online", subtitle: "Until now they had to call" });
  });

  it("keeps a subtitle it was given when its planner names it", async () => {
    outcomes = [{ summary: named({ title: "People can order online", subtitle: "Something else" }) }];
    const board = await team.startTeam({ goal: GOAL, directory: "site", source: "agent", subtitle: "Until now they had to call" });
    expect(await finished(board.id)).toMatchObject({ title: "People can order online", subtitle: "Until now they had to call" });
  });

  it.each([["no title", {}], ["a title that is no text", { title: { a: 1 }, subtitle: 4 }]])("goes on without one when the plan has %s", async (_what, over) => {
    outcomes = [{ summary: named(over) }];
    const done = await finished((await team.startTeam({ goal: GOAL, directory: "site", source: "agent" })).id);
    expect(done.status).toBe("done");
    expect(done.title).toBeUndefined();
  });

  it("gives its name to the one run a one-task plan becomes", async () => {
    inSite();
    outcomes = [{ summary: JSON.stringify([{ task_description: "Scaffold index.html", files_hint: ["index.html"] }]) }, { summary: "Built it.", filesTouched: [`${site}/index.html`], writes: { "index.html": "<title>Shop</title>" } }];
    await finished((await team.startTeam({ goal: GOAL, directory: "site", source: "agent", title: "People can order online" })).id);
    expect(starts[1]).toMatchObject({ title: "People can order online" });
  });
});
