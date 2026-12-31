/**
 * Remote execution of a coding team's runs (TASK-3655, src/lib/coding-machines-remote.ts)
 * as the orchestrator (src/lib/coding-team.ts) drives it, against a mocked
 * runner and a mocked machine boundary: a worker placed on a machine gets its
 * worktree's branch sent there first and its workspace closed — commits
 * brought back, wiped, released — after it, whatever its end; a machine lost
 * under it re-offers the task WITHOUT counting it, on another machine and then
 * on the box, from the lost attempt's branch; a run whose credential cannot
 * travel stays on the box.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

let root: string;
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
}));
vi.mock("@/lib/coding-agent", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/coding-agent")>()), ...runner }));

const machineStore = vi.hoisted(() => ({ machineViews: vi.fn(), listMachines: vi.fn(), isMachineFree: vi.fn() }));
vi.mock("@/lib/coding-machines", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/coding-machines")>()), ...machineStore }));

/** The machine boundary: what was sent, what was closed, and what came back. */
const remote = vi.hoisted(() => ({ sendCheckout: vi.fn(), closeCheckout: vi.fn() }));
vi.mock("@/lib/coding-machines-remote", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/coding-machines-remote")>()), ...remote }));

vi.mock("@/lib/project-folders", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/project-folders")>()), listProjectFolders: vi.fn(async () => ({})) }));
vi.mock("@/lib/mem-available", () => ({ memAvailableMb: vi.fn(async () => 8000) }));
vi.mock("@/lib/coding-run-cpu", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/coding-run-cpu")>()), onBatteryPower: vi.fn(async () => false) }));
const plumbing = vi.hoisted(() => ({
  ensureTeamBranch: vi.fn(),
  addWorkerWorktree: vi.fn(),
  mergeWorkerBranch: vi.fn(),
  removeWorktree: vi.fn(),
  changedFiles: vi.fn(),
  harvestWorktree: vi.fn(),
  committableFiles: vi.fn(),
  gitIn: vi.fn(),
}));
vi.mock("@/lib/coding-team-worktree", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/coding-team-worktree")>()), ...plumbing }));
vi.mock("@/lib/coding-worktree-heal", () => ({ healWorktreePaths: vi.fn(async () => ({ ok: true, files: [], commit: null })) }));
vi.mock("@/lib/coding-agent-notify", () => ({ announceCodingAgent: vi.fn(async () => undefined), announceCodingTeam: vi.fn(async () => undefined), announceAnthropicLimit: vi.fn(async () => undefined) }));
vi.mock("@/lib/harness", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/harness")>()), getActiveHarness: vi.fn(async () => "openclaw" as const) }));
vi.mock("@/lib/openclaw-gateway-ws", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/openclaw-gateway-ws")>()), gatewayWsChatSendMain: vi.fn(async () => ({ sessionKey: "main" })) }));

type Team = typeof import("@/lib/coding-team");
let team: Team;

const PROJECT = "/home/clawbox/Projects/site";
const PLAN = JSON.stringify([
  { task_description: "Scaffold index.html", files_hint: ["index.html"] },
  { task_description: "Wire app.js", depends_on: ["t1"], files_hint: ["app.js"] },
]);
const BUILD = { id: "m-build001", name: "build-pc" };
const SPARE = { id: "m-spare001", name: "spare-pc" };
const view = (m: { id: string; name: string }) => ({
  ...m, kind: "ssh" as const, user: "dev", createdAt: 1, host: "203.0.113.7", port: 22, hostKey: "203.0.113.7 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAA",
  fingerprint: `SHA256:${"a".repeat(43)}`, hasKey: true, busy: false, healthy: true,
});

let runs: Map<string, Record<string, unknown>>;
let starts: Array<Record<string, unknown>>;
let seq: number;
let workerSeq: number;
/** How each worker or planner run ends, by start order; reviewers accept. */
let outcomes: Array<Record<string, unknown>>;
/** What each close brings back, by close order. */
let closes: Array<{ reached: boolean; commits: number; detail: string | null }>;
let settleGate: Promise<void> | null;
/** The worker run waiting at `settleGate`, once one is. */
let gated: Record<string, unknown> | null;

function fakeRun(input: Record<string, unknown>): Record<string, unknown> {
  seq += 1;
  const id = `run-${String(seq).padStart(8, "0")}`;
  const role = (input.team as { role?: string } | null)?.role;
  const run = {
    id, task: input.task, directory: String(input.directory ?? PROJECT), projectId: null, source: input.source,
    status: "running", startedAt: Date.now(), completedAt: null, summary: null, error: null, exitCode: null,
    filesTouched: [] as string[], permissionDenials: 0, deniedActions: [] as string[],
    team: input.team ?? null, readOnly: input.readOnly === true,
    // As startRun records it: only a team's run placed off the box.
    ...(input.machine ? { machine: input.machine } : {}),
    outcomeAt: role === "reviewer" ? -1 : workerSeq++,
  };
  runs.set(id, run);
  starts.push(input);
  return run;
}

async function finished(id: string) {
  for (let i = 0; i < 2000 && !["done", "failed", "stopped"].includes(team.getTeam(id)?.status ?? ""); i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  return team.getTeam(id)!;
}

const workers = () => starts.filter((s) => (s.team as { role?: string } | null)?.role === "worker");

type Delivered = { message: { type: string; task_id?: string } };
/** The live team's bus, as the orchestrator holds it: what the system sends meanwhile, and what it hears. */
function liveBus(boardId: string): { send(actor: unknown, m: unknown): void; subscribe(fn: (d: Delivered) => void): () => void } {
  type Live = Map<string, { bus: ReturnType<typeof liveBus> }>;
  const stores = (globalThis as unknown as Record<symbol, Map<string, { live?: Live }>>)[Symbol.for("clawbox.process-store")];
  return [...stores.values()].find((s) => s.live instanceof Map && s.live.has(boardId))!.live!.get(boardId)!.bus;
}
const CI_REOPEN = { type: "ci_reopen", task_id: "t1", notes: "The pull request's checks failed on index.html." };

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "coding-team-remote-"));
  runs = new Map();
  starts = [];
  seq = 0;
  workerSeq = 0;
  outcomes = [];
  closes = [];
  settleGate = null;
  gated = null;
  vi.resetModules();
  vi.clearAllMocks();
  plumbing.ensureTeamBranch.mockImplementation(async (_dir: string, teamId: string) => ({ ok: true, branch: `clawbox/${teamId}`, base: "master" }));
  plumbing.addWorkerWorktree.mockImplementation(async (dir: string, teamId: string, taskId: string, attempt: number) => ({ ok: true, path: `${dir}/.clawbox/worktrees/${taskId}-${attempt}`, branch: `clawbox/${teamId}-${taskId}-${attempt}` }));
  plumbing.mergeWorkerBranch.mockResolvedValue({ ok: true, merged: true });
  plumbing.removeWorktree.mockResolvedValue(undefined);
  // A branch holds work once commits came back onto it (or its run wrote files).
  plumbing.changedFiles.mockImplementation(async () => ["index.html"]);
  plumbing.harvestWorktree.mockResolvedValue({ ok: true, files: [] });
  plumbing.committableFiles.mockImplementation(async (_wt: string, files: string[]) => files);
  plumbing.gitIn.mockImplementation((await vi.importActual<typeof import("@/lib/coding-team-worktree")>("@/lib/coding-team-worktree")).gitIn);
  runner.isCodingAgentEnabled.mockResolvedValue(true);
  runner.getTeamDynamic.mockResolvedValue(false);
  runner.getFixRoundsFor.mockResolvedValue(2);
  runner.resolveWorkingDirectory.mockResolvedValue({ directory: PROJECT, projectId: null });
  runner.teamRoleModelMap.mockImplementation(async () => {
    const base = { provider: "clawbox-ai" as const, model: null, effort: "high" as const, auto: true, ready: true, problems: [], relativeCost: null };
    return { planner: base, worker: base, reviewer: base };
  });
  runner.getMaxParallelRuns.mockResolvedValue(16);
  runner.getTeamsAtOnce.mockResolvedValue(1);
  runner.getTeamsPerProject.mockResolvedValue("single");
  runner.getRolePlacement.mockResolvedValue({ worker: "auto", reviewer: "local" });
  runner.getMachinesEnabled.mockResolvedValue(true);
  runner.liveRunMachineIds.mockReturnValue(new Set());
  runner.remoteCapableRole.mockResolvedValue(true);
  machineStore.machineViews.mockResolvedValue([view(BUILD), view(SPARE)]);
  machineStore.listMachines.mockResolvedValue([view(BUILD), view(SPARE)]);
  machineStore.isMachineFree.mockReturnValue(true);
  remote.sendCheckout.mockImplementation(async () => ({ ok: true, name: "sent" }));
  remote.closeCheckout.mockImplementation(async () => closes.shift() ?? { reached: true, commits: 0, detail: null });
  runner.startRun.mockImplementation(async (input: Record<string, unknown>) => fakeRun(input));
  runner.waitForRun.mockImplementation(async (id: string) => {
    const run = runs.get(id);
    if (!run) return null;
    if (run.status === "running") {
      if (settleGate && (run.team as { role?: string } | null)?.role === "worker") {
        gated = run;
        await settleGate;
        // Stopped while it waited: it stays stopped.
        if (run.status !== "running") return run;
      }
      const at = Number(run.outcomeAt);
      const outcome = at === -1 ? { summary: JSON.stringify({ verdict: "accepted", notes: "" }) } : (outcomes[at] ?? { summary: "done", filesTouched: ["index.html"] });
      Object.assign(run, { status: "completed", completedAt: Date.now() }, outcome);
    }
    return run;
  });
  runner.getRun.mockImplementation((id: string) => runs.get(id) ?? null);
  runner.stopRun.mockImplementation((id: string) => {
    const run = runs.get(id);
    if (run) Object.assign(run, { status: "stopped", completedAt: Date.now() });
    return run;
  });
  const actualAgent = await vi.importActual<typeof import("@/lib/coding-agent")>("@/lib/coding-agent");
  runner.teamSpawnSlot.mockImplementation(actualAgent.teamSpawnSlot);
  runner.getDefaultDirectory.mockImplementation(actualAgent.getDefaultDirectory);
  runner.suiteSandbox.mockResolvedValue({ bin: "/usr/bin/env", args: [], env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: root } });
  team = await import("@/lib/coding-team");
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe("a worker on a coding machine", () => {
  it("gets its worktree's branch sent there, and its commits brought back onto it before the unchanged merge", async () => {
    outcomes = [{ summary: PLAN }, { summary: "index done" }, { summary: "app done" }];
    closes = [{ reached: true, commits: 1, detail: null }];
    // The first bring-back is held until the test lets it finish: nothing is merged before it has.
    let letClose!: () => void;
    const closeGate = new Promise<void>((resolve) => {
      letClose = resolve;
    });
    remote.closeCheckout.mockImplementationOnce(async () => {
      await closeGate;
      return { reached: true, commits: 2, detail: null };
    });
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "owner" });
    for (let i = 0; i < 500 && remote.closeCheckout.mock.calls.length === 0; i++) await new Promise((r) => setTimeout(r, 10));
    expect(remote.closeCheckout).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 10));
    expect(plumbing.mergeWorkerBranch).not.toHaveBeenCalled();
    letClose();
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    // Sent first, with the worktree the team made.
    expect(remote.sendCheckout).toHaveBeenCalledTimes(2);
    expect(remote.sendCheckout.mock.calls[0][0]).toEqual({ machine: BUILD, teamId: board.id, checkout: { path: `${PROJECT}/.clawbox/worktrees/t1-1`, branch: `clawbox/${board.id}-t1-1` } });
    expect(workers().map((s) => s.machine)).toEqual([BUILD, BUILD]);
    // Closed after it, bringing the work back, keyed on its run.
    const closed = remote.closeCheckout.mock.calls.map((c) => c[0] as Record<string, unknown>);
    expect(closed).toHaveLength(2);
    expect(closed[0]).toMatchObject({ machine: BUILD, teamId: board.id, checkout: { path: `${PROJECT}/.clawbox/worktrees/t1-1` }, bringBack: true, runIds: ["run-00000002"] });
    // …before the merge, which is the local one.
    expect(remote.closeCheckout.mock.invocationCallOrder[0]).toBeLessThan(plumbing.mergeWorkerBranch.mock.invocationCallOrder[0]);
    expect(plumbing.mergeWorkerBranch).toHaveBeenCalledWith(PROJECT, `clawbox/${board.id}-t1-1`, expect.any(String));
    expect(done.log.some((e) => e.type === "note" && /ran on build-pc: 2 commits came back/.test(e.message))).toBe(true);
    expect(done.runs.filter((r) => r.role === "worker").map((r) => r.machine)).toEqual(["build-pc", "build-pc"]);
  });

  it("is closed — wiped and released — when its run fails, and the failure counts as before", async () => {
    outcomes = [{ summary: PLAN }, { status: "failed", error: "tests are red", exitCode: 1 }, { status: "failed", error: "still red", exitCode: 1 }];
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "owner" });
    const done = await finished(board.id);
    // One close per worker run, each bringing its work back.
    expect(workers().length).toBeGreaterThan(0);
    expect(remote.closeCheckout).toHaveBeenCalledTimes(workers().length);
    expect(remote.closeCheckout.mock.calls.every((c) => (c[0] as { bringBack: boolean }).bringBack)).toBe(true);
    // Not a lost machine: no re-offer — the failure is the task's, as on the box.
    expect(done.tasks[0].machineLoss).toBeUndefined();
    expect(done.log.some((e) => e.type === "machine")).toBe(false);
    expect(done.status).toBe("failed");
  });

  it("is closed when the team is stopped under it", async () => {
    outcomes = [{ summary: PLAN }];
    let open: () => void = () => {};
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "owner" });
    // Hold the worker's settle until the stop is in.
    settleGate = new Promise<void>((resolve) => { open = resolve; });
    for (let i = 0; i < 500 && gated === null; i++) await new Promise((r) => setTimeout(r, 10));
    expect(workers()).toHaveLength(1);
    expect(gated).not.toBeNull();
    team.stopTeam(board.id);
    open();
    const done = await finished(board.id);
    expect(done.status).toBe("stopped");
    expect(gated!.status).toBe("stopped");
    // The worker settles after the stop, and its workspace is closed then.
    for (let i = 0; i < 500 && remote.closeCheckout.mock.calls.length === 0; i++) await new Promise((r) => setTimeout(r, 10));
    expect(remote.closeCheckout).toHaveBeenCalledTimes(1);
    expect(plumbing.mergeWorkerBranch).not.toHaveBeenCalled();
    expect(remote.closeCheckout.mock.calls[0][0]).toMatchObject({ machine: BUILD, bringBack: true });
  });
});

describe("a machine lost under a worker", () => {
  it.each([
    ["committed", { ok: true, files: ["index.html"] }, true],
    ["not committable: its worktree is kept", { ok: false, detail: "fatal: Unable to create index.lock" }, false],
  ])("starts the next attempt afresh when the lost worker's output was also passed over unread — what it left is %s", async (_case, harvested, removed) => {
    outcomes = [
      { summary: PLAN },
      { status: "failed", error: "Connection to 203.0.113.7 closed by remote host.", exitCode: 255, outputUnread: true },
      { summary: "index done", filesTouched: ["index.html"] },
      { summary: "app done", filesTouched: ["app.js"] },
    ];
    closes = [{ reached: true, commits: 1, detail: null }];
    plumbing.harvestWorktree.mockResolvedValueOnce(harvested as never);
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    expect(done.tasks[0].machineLoss?.machines).toEqual([BUILD.id]);
    // Brought home first, then secured; never the base of the next attempt, never merged.
    expect(remote.closeCheckout.mock.invocationCallOrder[0]).toBeLessThan(plumbing.harvestWorktree.mock.invocationCallOrder[0]);
    expect(plumbing.addWorkerWorktree.mock.calls.filter((c) => c[2] === "t1").map((c) => c.slice(3))).toEqual([[1], [2]]);
    expect(plumbing.mergeWorkerBranch.mock.calls.map((c) => c[1])).not.toContain(`clawbox/${board.id}-t1-1`);
    expect(plumbing.removeWorktree.mock.calls.some((c) => c[1] === `${PROJECT}/.clawbox/worktrees/t1-1`)).toBe(removed);
  });

  it("re-offers the task on another machine, then on the box — never against its two tries, every commit kept", async () => {
    outcomes = [
      { summary: PLAN },
      { status: "failed", error: "Connection to 203.0.113.7 closed by remote host.", exitCode: 255 },
      { status: "failed", error: "Connection to 203.0.113.8 timed out", exitCode: 255 },
      { summary: "index done", filesTouched: ["index.html"] },
      { summary: "app done", filesTouched: ["app.js"] },
    ];
    // The first attempt's commit came back; the second's machine could not be reached at all.
    closes = [{ reached: true, commits: 1, detail: null }, { reached: false, commits: 0, detail: "spare-pc could not be reached" }];
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    // build-pc, then the other machine, then the box; t2 lost nothing and goes to the free machine.
    expect(workers().map((s) => s.machine ?? null)).toEqual([BUILD, SPARE, null, BUILD]);
    const refs = done.runs.filter((r) => r.role === "worker");
    expect(refs.map((r) => r.machine ?? null)).toEqual(["build-pc", "spare-pc", null, "build-pc"]);
    expect(refs[2].placementNote).toBe("machine_lost");
    // Each attempt starts from the lost one's branch: its commits are never left behind.
    expect(plumbing.addWorkerWorktree.mock.calls.filter((c) => c[2] === "t1").map((c) => c.slice(3))).toEqual([[1], [2, `clawbox/${board.id}-t1-1`], [3, `clawbox/${board.id}-t1-2`]]);
    // Three attempts, two of them lost machines: one counted try, accepted.
    const t1 = done.tasks[0];
    expect(t1.attempts).toBe(3);
    expect(t1.machineLoss).toEqual({ machines: [BUILD.id, SPARE.id], branch: null, notedAt: expect.any(Number) });
    const { countedAttempts } = await import("@/lib/coding-team-board");
    expect(countedAttempts(t1)).toBe(1);
    expect(t1.review?.verdict).toBe("accepted");
    // Nothing of a lost attempt was merged on its own; only the attempt that finished, which carries them.
    expect(plumbing.mergeWorkerBranch.mock.calls.map((c) => c[1])).toEqual([`clawbox/${board.id}-t1-3`, `clawbox/${board.id}-t2-1`]);
    expect(done.log.filter((e) => e.type === "machine").map((e) => e.message)).toHaveLength(2);
    expect(done.log.some((e) => e.type === "alert")).toBe(false);
    // Every workspace was closed, the lost ones included.
    expect(remote.closeCheckout).toHaveBeenCalledTimes(3);
    expect(done.tasks[1].machineLoss).toBeUndefined();
  });

  it.each([
    ["commits on the lost branch", { code: 0, stdout: "2\n" }, true],
    ["no commit on it", { code: 0, stdout: "0\n" }, false],
    ["a probe git could not answer", { code: 128, stdout: "" }, true],
  ])("starts the next attempt from the lost branch only when it may hold work: %s", async (_case, probe, fromLost) => {
    outcomes = [{ summary: PLAN }, { status: "failed", error: "Connection to 203.0.113.7 closed by remote host.", exitCode: 255 }];
    closes = [{ reached: true, commits: 1, detail: null }];
    const actualGit = plumbing.gitIn.getMockImplementation()!;
    plumbing.gitIn.mockImplementation(async (dir: string, args: string[]) => (args[0] === "rev-list" ? { ...probe, stderr: "", signal: null, timedOut: false } : actualGit(dir, args)));
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    expect(plumbing.addWorkerWorktree.mock.calls.filter((c) => c[2] === "t1").map((c) => c.slice(3))).toEqual([[1], fromLost ? [2, `clawbox/${board.id}-t1-1`] : [2]]);
  });

  it("starts afresh, not from the lost branch, once the dependency that branch was built on is reopened", async () => {
    outcomes = [{ summary: PLAN }, { summary: "index done", filesTouched: ["index.html"] }, { status: "failed", error: "Connection to 203.0.113.7 closed by remote host.", exitCode: 255 }];
    let boardId = "";
    let reopened = false;
    remote.closeCheckout.mockImplementation(async (input: { checkout: { path: string } }) => {
      if (input.checkout.path.endsWith("/t2-1")) {
        // t1 is reopened right after t2 was re-offered to go on from its lost branch.
        liveBus(boardId).subscribe(({ message }) => {
          if (reopened || message.type !== "machine_reopen") return;
          reopened = true;
          liveBus(boardId).send({ kind: "system" }, CI_REOPEN);
        });
        return { reached: true, commits: 1, detail: null };
      }
      return { reached: true, commits: 0, detail: null };
    });
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "owner" });
    boardId = board.id;
    const done = await finished(board.id);
    expect(reopened).toBe(true);
    expect(done.status).toBe("done");
    expect(plumbing.addWorkerWorktree.mock.calls.filter((c) => c[2] === "t1").map((c) => c.slice(3))).toEqual([[1], [2]]);
    // t2-1 was built on the t1 that was reopened: t2-2 starts from the team branch, and is told so.
    expect(plumbing.addWorkerWorktree.mock.calls.filter((c) => c[2] === "t2").map((c) => c.slice(3))).toEqual([[1], [2]]);
    const t2Task = String(workers().filter((s) => (s.team as { taskId: string }).taskId === "t2")[1].task);
    expect(t2Task).toContain("Start the task afresh");
    expect(t2Task).not.toContain("already on your branch");
  });

  it("makes the checkout anew when its dependency was reopened and done again while it was being sent", async () => {
    // t3 works beside them: its end is what lets the team take the reopened t1 up again while t2's checkout still travels.
    outcomes = [{ summary: JSON.stringify([
      { task_description: "Scaffold index.html", files_hint: ["index.html"] },
      { task_description: "Wire app.js", depends_on: ["t1"], files_hint: ["app.js"] },
      { task_description: "Write docs.md", files_hint: ["docs.md"] },
    ]) }];
    let endT3!: () => void;
    const t3Over = new Promise<void>((resolve) => { endT3 = resolve; });
    const settle = runner.waitForRun.getMockImplementation()!;
    runner.waitForRun.mockImplementation(async (id: string) => {
      const of = runs.get(id)?.team as { role?: string; taskId?: string } | null | undefined;
      if (of?.role === "worker" && of.taskId === "t3") await t3Over;
      return settle(id);
    });
    let boardId = "";
    let doneAgain: unknown = null;
    remote.sendCheckout.mockImplementation(async (input: { checkout: { path: string } }) => {
      if (doneAgain === null && input.checkout.path.endsWith("/t2-1")) {
        liveBus(boardId).send({ kind: "system" }, CI_REOPEN);
        endT3();
        const t1 = () => team.getTeam(boardId)!.tasks[0];
        for (let i = 0; i < 1000 && !(t1().attempts === 2 && t1().review?.verdict === "accepted"); i++) await new Promise((r) => setTimeout(r, 5));
        doneAgain = { attempts: t1().attempts, status: t1().status, verdict: t1().review?.verdict };
      }
      return { ok: true, name: "sent" };
    });
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "owner" });
    boardId = board.id;
    const done = await finished(board.id);
    expect(doneAgain).toEqual({ attempts: 2, status: "complete", verdict: "accepted" });
    expect(done.status).toBe("done");
    // The first checkout has nothing of the second t1: given back, nothing started in it, and made again.
    expect(plumbing.addWorkerWorktree.mock.calls.filter((c) => c[2] === "t2")).toHaveLength(2);
    expect(workers().filter((s) => (s.team as { taskId: string }).taskId === "t2")).toHaveLength(1);
    expect(plumbing.removeWorktree).toHaveBeenCalledWith(PROJECT, `${PROJECT}/.clawbox/worktrees/t2-1`, { dropBranch: `clawbox/${board.id}-t2-1` });
  });

  it("holds the attempt its dependency was reopened under while its machine loss was handled, and re-offers nothing", async () => {
    outcomes = [{ summary: PLAN }, { summary: "index done", filesTouched: ["index.html"] }, { status: "failed", error: "Connection to 203.0.113.7 closed by remote host.", exitCode: 255 }];
    let boardId = "";
    let reopened = false;
    plumbing.removeWorktree.mockImplementation(async (_dir: string, wt: string) => {
      if (reopened || !wt.endsWith("/t2-1")) return;
      reopened = true;
      liveBus(boardId).send({ kind: "system" }, CI_REOPEN);
    });
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "owner" });
    boardId = board.id;
    const done = await finished(board.id);
    expect(reopened).toBe(true);
    expect(done.status).toBe("done");
    // The hold went to t2-1, the attempt built on the reopened t1 — never a re-offer, never left for t2-2.
    expect(done.log.filter((e) => e.type === "machine")).toEqual([]);
    expect(done.log.filter((e) => e.type === "hold" && e.task_id === "t2")).toHaveLength(1);
    expect(done.tasks[1]).toMatchObject({ holds: 1, attempts: 2 });
    expect(done.tasks[1].machineLoss).toBeUndefined();
    expect(plumbing.mergeWorkerBranch.mock.calls.map((c) => c[1])).toContain(`clawbox/${board.id}-t2-2`);
  });

  it("re-offers nothing once the team was stopped while its machine loss was handled", async () => {
    outcomes = [{ summary: PLAN }, { summary: "index done", filesTouched: ["index.html"] }, { status: "failed", error: "Connection to 203.0.113.7 closed by remote host.", exitCode: 255 }];
    let boardId = "";
    let stopped = false;
    plumbing.removeWorktree.mockImplementation(async (_dir: string, wt: string) => {
      if (stopped || !wt.endsWith("/t2-1")) return;
      stopped = true;
      team.stopTeam(boardId);
    });
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "owner" });
    boardId = board.id;
    const done = await finished(board.id);
    expect(stopped).toBe(true);
    expect(done.status).toBe("stopped");
    expect(done.log.some((e) => e.type === "machine")).toBe(false);
    expect(done.tasks[1].machineLoss).toBeUndefined();
    expect(workers()).toHaveLength(2);
  });

  it("re-offers a task whose machine answered but whose work could not be brought home, never accepting it as if it had", async () => {
    outcomes = [{ summary: PLAN }];
    closes = [{ reached: true, commits: 0, detail: "the work on the machine could not be committed" }];
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    const t1 = done.tasks[0];
    expect(t1.attempts).toBe(2);
    expect(t1.machineLoss?.machines).toEqual([BUILD.id]);
    // The attempt whose work did not come back was never merged.
    expect(plumbing.mergeWorkerBranch.mock.calls.map((c) => c[1])).not.toContain(`clawbox/${board.id}-t1-1`);
  });

  it("puts a task whose start could not reach its machine on the box at once", async () => {
    outcomes = [{ summary: PLAN }, { summary: "index done", filesTouched: ["index.html"] }, { summary: "app done", filesTouched: ["app.js"] }];
    const { CodingAgentError, REMOTE_NOT_READY } = { ...(await import("@/lib/coding-agent")), ...(await import("@/lib/coding-machines-remote")) };
    runner.startRun.mockImplementation(async (input: Record<string, unknown>) => {
      if (input.machine) throw new CodingAgentError("not_ready", `Could not start claude-ds: The run was placed on build-pc, but ${REMOTE_NOT_READY}.`);
      return fakeRun(input);
    });
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    expect(remote.closeCheckout).toHaveBeenCalledWith(expect.objectContaining({ machine: BUILD, bringBack: false }));
    for (const ref of done.runs.filter((r) => r.role === "worker")) {
      expect(ref.machine).toBeUndefined();
      expect(ref.placementNote).toBe("machine_lost");
    }
    expect(done.tasks.map((t) => t.attempts)).toEqual([1, 1]);
  });
});

describe("Remote machines off (the owner's switch)", () => {
  it("puts every run on the box with no note, before the placement, a machine or the budget is read", async () => {
    runner.getMachinesEnabled.mockResolvedValue(false);
    outcomes = [{ summary: PLAN }, { summary: "index done", filesTouched: ["index.html"] }, { summary: "app done", filesTouched: ["app.js"] }];
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    expect(runner.getMachinesEnabled).toHaveBeenCalled();
    expect(runner.getRolePlacement).not.toHaveBeenCalled();
    expect(machineStore.machineViews).not.toHaveBeenCalled();
    expect(machineStore.listMachines).not.toHaveBeenCalled();
    expect(remote.sendCheckout).not.toHaveBeenCalled();
    expect(workers().every((s) => !("machine" in s))).toBe(true);
    for (const ref of done.runs) {
      expect(ref).not.toHaveProperty("machine");
      expect(ref).not.toHaveProperty("placementNote");
    }
  });
});

describe("Remote machines switched off while a checkout travels", () => {
  it("starts the run on the box with no note, and gives the checkout there back", async () => {
    outcomes = [{ summary: PLAN }, { summary: "index done", filesTouched: ["index.html"] }, { summary: "app done", filesTouched: ["app.js"] }];
    remote.sendCheckout.mockImplementation(async () => {
      // The owner's switch goes off while the branch is on its way.
      runner.getMachinesEnabled.mockResolvedValue(false);
      return { ok: true, name: "sent" };
    });
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    expect(remote.sendCheckout).toHaveBeenCalledTimes(1);
    expect(remote.closeCheckout).toHaveBeenCalledWith(expect.objectContaining({ machine: BUILD, bringBack: false, checkout: expect.objectContaining({ path: `${PROJECT}/.clawbox/worktrees/t1-1` }) }));
    expect(workers().every((s) => !("machine" in s))).toBe(true);
    for (const ref of done.runs.filter((r) => r.role === "worker")) {
      expect(ref).not.toHaveProperty("machine");
      expect(ref).not.toHaveProperty("placementNote");
    }
  });

  it("starts the run on the box with no note when the switch went off just before the spawn refused the machine", async () => {
    outcomes = [{ summary: PLAN }, { summary: "index done", filesTouched: ["index.html"] }, { summary: "app done", filesTouched: ["app.js"] }];
    const { CodingAgentError, REMOTE_NOT_READY } = { ...(await import("@/lib/coding-agent")), ...(await import("@/lib/coding-machines-remote")) };
    runner.startRun.mockImplementation(async (input: Record<string, unknown>) => {
      if (input.machine) {
        // The owner's switch went off while the run's start was being prepared: its spawn refuses the machine.
        runner.getMachinesEnabled.mockResolvedValue(false);
        throw new CodingAgentError("not_ready", `Could not start claude-ds: Remote machines were switched off before the run started on build-pc: handled as if ${REMOTE_NOT_READY}.`);
      }
      return fakeRun(input);
    });
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    expect(remote.closeCheckout).toHaveBeenCalledWith(expect.objectContaining({ machine: BUILD, bringBack: false }));
    for (const ref of done.runs.filter((r) => r.role === "worker")) {
      expect(ref).not.toHaveProperty("machine");
      expect(ref).not.toHaveProperty("placementNote");
    }
  });
});

describe("a run that cannot be sent", () => {
  it("hands the send a last question that says no once the role's engine is the box's own (the local-only AI lock) or Remote machines are off", async () => {
    outcomes = [{ summary: PLAN }, { summary: "index done", filesTouched: ["index.html"] }, { summary: "app done", filesTouched: ["app.js"] }];
    const answers: boolean[] = [];
    remote.sendCheckout.mockImplementation(async (_input: unknown, mayLeave: () => Promise<boolean>) => {
      answers.push(await mayLeave());
      runner.remoteCapableRole.mockResolvedValue(false);
      answers.push(await mayLeave());
      runner.remoteCapableRole.mockResolvedValue(true);
      runner.getMachinesEnabled.mockResolvedValueOnce(false);
      answers.push(await mayLeave());
      return { ok: false, note: "not_remote_capable", detail: "" };
    });
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    expect(answers.slice(0, 3)).toEqual([true, false, false]);
    expect(remote.closeCheckout).not.toHaveBeenCalled();
    expect(workers().every((s) => !("machine" in s))).toBe(true);
    expect(done.runs.filter((r) => r.role === "worker").map((r) => r.placementNote)).toEqual(["not_remote_capable", "not_remote_capable"]);
  });

  it("stays on the box as not_remote_capable when its credential cannot travel — nothing is acquired or sent", async () => {
    runner.remoteCapableRole.mockResolvedValue(false);
    outcomes = [{ summary: PLAN }, { summary: "index done", filesTouched: ["index.html"] }, { summary: "app done", filesTouched: ["app.js"] }];
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    expect(runner.remoteCapableRole).toHaveBeenCalledWith("worker");
    expect(remote.sendCheckout).not.toHaveBeenCalled();
    expect(remote.closeCheckout).not.toHaveBeenCalled();
    expect(workers().every((s) => !("machine" in s))).toBe(true);
    expect(done.runs.filter((r) => r.role === "worker").map((r) => r.placementNote)).toEqual(["not_remote_capable", "not_remote_capable"]);
  });

  it("stays on the box as not_remote_capable for a team given files: they are in each run's inputs folder on the box only", async () => {
    runner.getRolePlacement.mockResolvedValue({ worker: "auto", reviewer: "auto" });
    outcomes = [{ summary: PLAN }, { summary: "index done", filesTouched: ["index.html"] }, { summary: "app done", filesTouched: ["app.js"] }];
    const board = await team.startTeam({ goal: "Build it from the brief", directory: "site", source: "owner", inputs: [path.join(root, "brief.pdf")] });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    expect(remote.sendCheckout).not.toHaveBeenCalled();
    expect(starts.every((s) => !("machine" in s))).toBe(true);
    expect(done.runs.filter((r) => r.role === "worker" || r.role === "reviewer").map((r) => r.placementNote)).toEqual(Array(4).fill("not_remote_capable"));
  });

  it("stays on the box with why when the machine does not take the checkout", async () => {
    remote.sendCheckout.mockResolvedValue({ ok: false, note: "machine_busy", detail: "busy" });
    outcomes = [{ summary: PLAN }, { summary: "index done", filesTouched: ["index.html"] }, { summary: "app done", filesTouched: ["app.js"] }];
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    expect(workers().every((s) => !("machine" in s))).toBe(true);
    expect(done.runs.filter((r) => r.role === "worker").map((r) => r.placementNote)).toEqual(["machine_busy", "machine_busy"]);
    expect(remote.closeCheckout).not.toHaveBeenCalled();
  });
});

describe("a reviewer on a coding machine", () => {
  it("gets the review checkout's branch there, and its workspace closed — nothing brought back — once the verdict is in", async () => {
    runner.getRolePlacement.mockResolvedValue({ worker: "local", reviewer: "auto" });
    outcomes = [{ summary: PLAN }, { summary: "index done", filesTouched: ["index.html"] }, { summary: "app done", filesTouched: ["app.js"] }];
    plumbing.addWorkerWorktree.mockImplementation(async (dir: string, teamId: string, taskId: string, attempt: number) => ({ ok: true, path: `${dir}/.clawbox/worktrees/${taskId}-${attempt}`, branch: `clawbox/${teamId}-${taskId}-${attempt}` }));
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "owner" });
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    expect(remote.sendCheckout).toHaveBeenCalledTimes(2);
    expect(remote.sendCheckout.mock.calls[0][0]).toEqual({ machine: BUILD, teamId: board.id, checkout: { path: `${PROJECT}/.clawbox/worktrees/review-t1-1`, branch: `clawbox/${board.id}-review-t1-1` } });
    const reviewer = starts.find((s) => (s.team as { role?: string }).role === "reviewer");
    expect(reviewer?.machine).toEqual(BUILD);
    expect(remote.closeCheckout).toHaveBeenCalledTimes(2);
    expect(remote.closeCheckout.mock.calls[0][0]).toMatchObject({ machine: BUILD, checkout: { path: `${PROJECT}/.clawbox/worktrees/review-t1-1` }, bringBack: false });
    // Closed once its verdict was in, before the next task's worker started.
    expect(remote.closeCheckout.mock.invocationCallOrder[0]).toBeLessThan(runner.startRun.mock.invocationCallOrder[3]);
    expect(done.tasks.map((t) => t.review?.verdict)).toEqual(["accepted", "accepted"]);
  });

  it("keeps the review's workspace there until the reviewer has answered", async () => {
    runner.getRolePlacement.mockResolvedValue({ worker: "local", reviewer: "auto" });
    outcomes = [{ summary: PLAN }, { summary: "index done", filesTouched: ["index.html"] }, { summary: "app done", filesTouched: ["app.js"] }];
    // The first review's answer is held until the test lets it settle.
    let answer!: () => void;
    const answered = new Promise<void>((resolve) => {
      answer = resolve;
    });
    let waiting = false;
    const settle = runner.waitForRun.getMockImplementation()!;
    runner.waitForRun.mockImplementation(async (id: string) => {
      const run = runs.get(id);
      const role = run?.team as { role?: string; taskId?: string } | null | undefined;
      if (run?.status === "running" && role?.role === "reviewer" && role.taskId === "t1") {
        waiting = true;
        await answered;
      }
      return settle(id);
    });
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "owner" });
    for (let i = 0; i < 500 && !waiting; i++) await new Promise((r) => setTimeout(r, 10));
    expect(waiting).toBe(true);
    for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 10));
    const reviewCloses = () => remote.closeCheckout.mock.calls.filter((c) => (c[0] as { checkout: { path: string } }).checkout.path.endsWith("/review-t1-1"));
    expect(reviewCloses()).toEqual([]);
    answer();
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    expect(reviewCloses()).toHaveLength(1);
  });

  it.each([["its own name", ""], ["the longer name it has where an earlier team's folder was in the way", "own"]])("does a review the restart interrupted again on the box when its machine was lost: its folder has %s", async (_name, taken) => {
    runner.getRolePlacement.mockResolvedValue({ worker: "local", reviewer: "auto" });
    const { createBoard, postTask, saveBoard } = await import("@/lib/coding-team-board");
    const dir = path.join(root, "site");
    fs.mkdirSync(dir, { recursive: true });
    const b = createBoard({ goal: "Build it", projectId: null, directory: dir, source: "owner" }, { kind: "owner" });
    const t1 = postTask(b, { kind: "planner" }, { task_description: "Scaffold index.html", files_hint: ["index.html"] });
    b.status = "working";
    b.branch = `clawbox/${b.id}`;
    b.base = "main";
    const plain = path.join(dir, ".clawbox/worktrees/review-t1-1");
    const folder = taken ? plain + b.id.replace(/^team/, "") : plain;
    for (const f of [plain, folder]) fs.mkdirSync(f, { recursive: true });
    // t1 was merged and under review on build-pc by run-00000003 when the box went; that run lost its machine.
    Object.assign(t1, { status: "complete", result: "index done", attempts: 1, worktree: null, branch: null, assigned_to: "run-00000002", reviewRunId: "run-00000003" });
    b.plannerRunId = "run-00000001";
    b.runs.push({ id: "run-00000001", role: "planner", taskId: null }, { id: "run-00000002", role: "worker", taskId: "t1" }, { id: "run-00000003", role: "reviewer", taskId: "t1", machine: BUILD.name });
    saveBoard(b);
    seq = 3;
    runs.set("run-00000001", { id: "run-00000001", status: "completed", summary: PLAN, directory: dir });
    runs.set("run-00000002", { id: "run-00000002", status: "completed", summary: "index done", directory: dir, filesTouched: ["index.html"], permissionDenials: 0, deniedActions: [] });
    runs.set("run-00000003", { id: "run-00000003", status: "failed", exitCode: 255, error: "Connection to 203.0.113.7 closed by remote host.", machine: BUILD, directory: dir });
    team.claimOrphanedTeams();
    expect(await team.resumeOrphanedTeams()).toBe(1);
    const done = await finished(b.id);
    expect(done.status).toBe("done");
    expect(remote.closeCheckout).toHaveBeenCalledWith(expect.objectContaining({ machine: BUILD, bringBack: false, checkout: { path: folder }, runIds: ["run-00000003"] }));
    // The interrupted review's folder first; the one done again has its own.
    expect(plumbing.removeWorktree.mock.calls[0]).toEqual([dir, folder, { dropBranch: `clawbox/${b.id}-review-t1-1` }]);
    // Done again once, on the box, as on the live path — never on build-pc again.
    const reviewers = starts.filter((s) => (s.team as { role?: string }).role === "reviewer");
    expect(reviewers).toHaveLength(1);
    expect(reviewers[0]).not.toHaveProperty("machine");
    expect(remote.sendCheckout).not.toHaveBeenCalled();
    expect(done.runs.find((r) => r.role === "reviewer" && r.id !== "run-00000003")?.placementNote).toBe("machine_lost");
    expect(done.tasks[0].review?.verdict).toBe("accepted");
  });

  it.each([["its own name", ""], ["the longer name it has where an earlier team's folder was in the way", "own"]])("closes a review's workspace on its machine too when the restart closes the team: its folder has %s", async (_name, taken) => {
    const { createBoard, postTask, saveBoard } = await import("@/lib/coding-team-board");
    const dir = path.join(root, "site");
    fs.mkdirSync(path.join(dir, ".clawbox/worktrees/review-t1-1"), { recursive: true });
    const b = createBoard({ goal: "Build it", projectId: null, directory: dir, source: "owner" }, { kind: "owner" });
    const t1 = postTask(b, { kind: "planner" }, { task_description: "Scaffold index.html", files_hint: ["index.html"] });
    b.status = "working";
    b.branch = `clawbox/${b.id}`;
    b.base = "main";
    const plain = path.join(dir, ".clawbox/worktrees/review-t1-1");
    const folder = taken ? plain + b.id.replace(/^team/, "") : plain;
    fs.mkdirSync(folder, { recursive: true });
    Object.assign(t1, { status: "complete", result: "index done", attempts: 1, worktree: null, branch: null, assigned_to: "run-00000002", reviewRunId: "run-00000003" });
    b.runs.push({ id: "run-00000002", role: "worker", taskId: "t1" }, { id: "run-00000003", role: "reviewer", taskId: "t1", machine: BUILD.name }, { id: "run-00000004", role: "reviewer", taskId: "t1", machine: BUILD.name });
    saveBoard(b);
    runs.set("run-00000002", { id: "run-00000002", status: "completed", summary: "index done", directory: dir });
    // The reviewer and its re-ask, in the one workspace there.
    for (const id of ["run-00000003", "run-00000004"]) runs.set(id, { id, status: "completed", summary: "looks fine", machine: BUILD, directory: dir });
    team.claimOrphanedTeams();
    expect(await team.closeOrphanedTeams()).toBe(1);
    expect(remote.closeCheckout.mock.calls.map((c) => c[0])).toEqual([expect.objectContaining({ machine: BUILD, checkout: { path: folder }, bringBack: false, runIds: ["run-00000003", "run-00000004"] })]);
    expect(plumbing.removeWorktree).toHaveBeenCalledWith(dir, folder);
    if (taken) expect(plumbing.removeWorktree).not.toHaveBeenCalledWith(dir, plain);
  });

  it("checks a task again on the box when the restart interrupted its checker and the checker's machine was lost", async () => {
    runner.getRolePlacement.mockResolvedValue({ worker: "local", reviewer: "auto" });
    const { createBoard, postTask, saveBoard } = await import("@/lib/coding-team-board");
    const { newRunAcceptance } = await import("@/lib/coding-acceptance");
    const dir = path.join(root, "site");
    fs.mkdirSync(dir, { recursive: true });
    const b = createBoard({ goal: "Build it", projectId: null, directory: dir, source: "owner" }, { kind: "owner" });
    // No reviewer per task: a task with checks gets a CHECKER.
    b.shape = { parallelism: 1, review: "none", rationale: "" };
    const t1 = postTask(b, { kind: "planner" }, { task_description: "Scaffold index.html", files_hint: ["index.html"] });
    b.status = "working";
    b.branch = `clawbox/${b.id}`;
    b.base = "main";
    Object.assign(t1, {
      status: "complete", result: "index done", attempts: 1, worktree: null, branch: null, assigned_to: "run-00000002", reviewRunId: "run-00000003",
      acceptance: newRunAcceptance(3, [{ id: "c1", text: "index.html has a <title>", evidence: "file", origin: "agent" }]),
    });
    b.plannerRunId = "run-00000001";
    b.runs.push({ id: "run-00000001", role: "planner", taskId: null }, { id: "run-00000002", role: "worker", taskId: "t1" }, { id: "run-00000003", role: "reviewer", taskId: "t1", machine: BUILD.name });
    saveBoard(b);
    seq = 3;
    runs.set("run-00000001", { id: "run-00000001", status: "completed", summary: PLAN, directory: dir });
    runs.set("run-00000002", { id: "run-00000002", status: "completed", summary: "index done", directory: dir, filesTouched: ["index.html"], permissionDenials: 0, deniedActions: [] });
    runs.set("run-00000003", { id: "run-00000003", status: "failed", exitCode: 255, error: "Connection to 203.0.113.7 closed by remote host.", machine: BUILD, directory: dir });
    team.claimOrphanedTeams();
    expect(await team.resumeOrphanedTeams()).toBe(1);
    await finished(b.id);
    expect(remote.closeCheckout).toHaveBeenCalledWith(expect.objectContaining({ machine: BUILD, bringBack: false, runIds: ["run-00000003"] }));
    // A fresh checker on the box — the lost one's silence is never taken for "nothing to check".
    const checkers = starts.filter((s) => (s.team as { role?: string }).role === "reviewer");
    expect(checkers).toHaveLength(1);
    expect(checkers[0]).not.toHaveProperty("machine");
    expect(remote.sendCheckout).not.toHaveBeenCalled();
  });

  it("never sends a local worker's checker to a machine: it checks on the box, on the box's own engine", async () => {
    runner.getRolePlacement.mockResolvedValue({ worker: "local", reviewer: "auto" });
    const { createBoard, postTask, saveBoard } = await import("@/lib/coding-team-board");
    const { newRunAcceptance } = await import("@/lib/coding-acceptance");
    const dir = path.join(root, "site");
    fs.mkdirSync(dir, { recursive: true });
    const b = createBoard({ goal: "Build it", projectId: null, directory: dir, source: "owner" }, { kind: "owner" });
    // No reviewer per task: a task with checks gets a CHECKER.
    b.shape = { parallelism: 1, review: "none", rationale: "" };
    const t1 = postTask(b, { kind: "planner" }, { task_description: "Scaffold index.html", files_hint: ["index.html"] });
    b.status = "working";
    b.branch = `clawbox/${b.id}`;
    b.base = "main";
    // t1 was merged, its checker not started yet, when the box went; its worker ran on the box's own engine.
    Object.assign(t1, {
      status: "complete", result: "index done", attempts: 1, worktree: null, branch: null, assigned_to: "run-00000002", reviewRunId: null,
      acceptance: newRunAcceptance(3, [{ id: "c1", text: "index.html has a <title>", evidence: "file", origin: "agent" }]),
    });
    b.plannerRunId = "run-00000001";
    b.runs.push({ id: "run-00000001", role: "planner", taskId: null }, { id: "run-00000002", role: "worker", taskId: "t1" });
    saveBoard(b);
    seq = 2;
    runs.set("run-00000001", { id: "run-00000001", status: "completed", summary: PLAN, directory: dir });
    runs.set("run-00000002", { id: "run-00000002", status: "completed", summary: "index done", directory: dir, filesTouched: ["index.html"], permissionDenials: 0, deniedActions: [], provider: "local" });
    team.claimOrphanedTeams();
    expect(await team.resumeOrphanedTeams()).toBe(1);
    await finished(b.id);
    const checkers = starts.filter((s) => (s.team as { role?: string }).role === "reviewer");
    expect(checkers.length).toBeGreaterThan(0);
    for (const checker of checkers) {
      expect(checker).not.toHaveProperty("machine");
      expect(checker).toMatchObject({ provider: "local" });
    }
    expect(remote.sendCheckout).not.toHaveBeenCalled();
  });

  it("never starts for a task held while its checkout was being sent, and gives the checkout back", async () => {
    runner.getRolePlacement.mockResolvedValue({ worker: "local", reviewer: "auto" });
    outcomes = [{ summary: PLAN }, { summary: "index done", filesTouched: ["index.html"] }, { summary: "app done", filesTouched: ["app.js"] }];
    let boardId = "";
    let held = false;
    remote.sendCheckout.mockImplementation(async (input: { checkout: { path: string } }) => {
      if (!held && input.checkout.path.endsWith("/review-t2-1")) {
        held = true;
        // Its dependency reopened meanwhile: the system holds t2, as `holdDependents` does, with no reviewer run to stop yet.
        type Live = Map<string, { bus: { send(actor: unknown, m: unknown): void } }>;
        const stores = (globalThis as unknown as Record<symbol, Map<string, { live?: Live }>>)[Symbol.for("clawbox.process-store")];
        const live = [...stores.values()].find((s) => s.live instanceof Map && s.live.has(boardId))!.live!;
        live.get(boardId)!.bus.send({ kind: "system" }, { type: "hold", task_id: "t2", dependency: "t1", reason: "reopened while its review was being set up" });
      }
      return { ok: true, name: "sent" };
    });
    const board = await team.startTeam({ goal: "Build it", directory: "site", source: "owner" });
    boardId = board.id;
    const done = await finished(board.id);
    expect(held).toBe(true);
    expect(done.status).toBe("done");
    expect(done.log.some((e) => e.type === "hold" && e.task_id === "t2")).toBe(true);
    // The held review never started; the checkout went back, nothing brought home. t2 ran again, and that one was reviewed.
    expect(starts.filter((s) => (s.team as { role: string; taskId: string | null }).role === "reviewer" && (s.team as { taskId: string }).taskId === "t2")).toHaveLength(1);
    expect(remote.closeCheckout.mock.calls.map((c) => c[0] as { checkout: { path: string }; bringBack: boolean })
      .filter((c) => c.checkout.path.endsWith("/review-t2-1"))).toEqual([expect.objectContaining({ bringBack: false })]);
  });
});
