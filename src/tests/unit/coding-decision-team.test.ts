/**
 * The decision inbox for coding TEAMS (src/lib/coding-team.ts with the real
 * store, src/lib/coding-decisions.ts): every point a settled team waits on the
 * owner at opens ONE entry, the recommended choice first, and answering it
 * resumes the team by itself — a rejected task is offered once more and
 * worked, a green pull request is merged, a red one gets another round, one
 * left open is watched again, a run's question gets its reply. A second
 * answer does nothing; a team the owner stopped opens nothing; a team that
 * waits on nothing behaves as before.
 *
 * The runner, the git plumbing and GitHub are faked the way coding-team.test.ts
 * fakes them; no process is started and no notice leaves the test.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const DIR = "/projects/site";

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
  getAutoPr: vi.fn(),
  teamSpawnSlot: vi.fn(),
  teamRoleModelMap: vi.fn(),
  getMaxParallelRuns: vi.fn(),
  getTeamsAtOnce: vi.fn(),
  getTeamsPerProject: vi.fn(),
  getDefaultDirectory: vi.fn(),
  queueRunMessage: vi.fn(),
  noteTeamMessageSent: vi.fn(),
  noteAssistantAsked: vi.fn(),
  getFixRoundsFor: vi.fn(),
}));
vi.mock("@/lib/coding-agent", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/coding-agent")>()), ...runner }));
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
/** How many commits the local team branch has that GitHub's does not, as `rev-list FETCH_HEAD..HEAD` answers. */
const remote = vi.hoisted(() => ({ ahead: 0 }));
// The project's suite (the gate before a team's pull request): none, unless a case sets one.
const suite = vi.hoisted(() => ({ runProjectSuite: vi.fn() }));
vi.mock("@/lib/coding-team-suite", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/coding-team-suite")>()), ...suite }));
vi.mock("@/lib/coding-team-worktree", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/coding-team-worktree")>()), ...plumbing }));
vi.mock("@/lib/coding-worktree-heal", () => ({ healWorktreePaths: vi.fn(async () => ({ ok: true, files: [], commit: null })) }));
const github = vi.hoisted(() => ({
  openPullRequest: vi.fn(),
  readPullRequest: vi.fn(),
  readPullRequestAtHead: vi.fn(),
  readAutoMergeFacts: vi.fn(),
  mergePullRequest: vi.fn(),
  markPullRequestReady: vi.fn(),
  pushBranch: vi.fn(),
  readReviewSnapshot: vi.fn(),
  readFailedCheckLogs: vi.fn(),
}));
vi.mock("@/lib/coding-pr", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/coding-pr")>();
  return { ...actual, openPullRequest: github.openPullRequest, readPullRequest: github.readPullRequest, readPullRequestAtHead: github.readPullRequestAtHead, readAutoMergeFacts: github.readAutoMergeFacts, mergePullRequest: github.mergePullRequest, markPullRequestReady: github.markPullRequestReady };
});
vi.mock("@/lib/coding-review", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/coding-review")>();
  return { ...actual, pushBranch: github.pushBranch, readReviewSnapshot: github.readReviewSnapshot, readFailedCheckLogs: github.readFailedCheckLogs };
});
const notify = vi.hoisted(() => ({
  announceCodingAgent: vi.fn(async () => undefined),
  announceCodingTeam: vi.fn(async () => undefined),
  announceAnthropicLimit: vi.fn(async () => undefined),
  // The assistant cannot be reached unless a case says so: the owner's card is what these tests are about.
  askAssistantInMainChat: vi.fn(async (_notice: { message: string; display: string }, _key: string) => false),
}));
vi.mock("@/lib/coding-agent-notify", () => notify);
// The desktop notice ring the inbox posts to: watched, never written.
const ring = vi.hoisted(() => ({ pushPendingAction: vi.fn(async () => undefined) }));
vi.mock("@/lib/pending-actions", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/pending-actions")>()), ...ring }));
const harness = vi.hoisted(() => ({ getActiveHarness: vi.fn(async () => "openclaw" as const) }));
vi.mock("@/lib/harness", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/harness")>()), ...harness }));
const gateway = vi.hoisted(() => ({ gatewayWsChatSendMain: vi.fn(async () => ({ sessionKey: "main" })) }));
vi.mock("@/lib/openclaw-gateway-ws", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/openclaw-gateway-ws")>()), ...gateway }));

type Team = typeof import("@/lib/coding-team");
type Inbox = typeof import("@/lib/coding-decisions");
let team: Team;
let inbox: Inbox;

const READY = { provider: "clawbox-ai" as const, model: "deepseek-v4-flash", effort: "high" as const, auto: true, ready: true, problems: [], relativeCost: 1 };

let runs: Map<string, Record<string, unknown>>;
let starts: Array<Record<string, unknown>>;
let seq: number;
let workerSeq: number;
/** Planner and worker runs take these in start order; past the end, "done". */
let outcomes: Array<Record<string, unknown>>;
/** Reviewer runs take these in order; past the end, accepted. */
let reviews: Array<Record<string, unknown>>;
/** Task ids whose worker stays running until the test moves it. */
let holdOpen: Set<string>;
let teams: string[];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function fakeRun(input: Record<string, unknown>): Record<string, unknown> {
  seq += 1;
  const id = `run-${String(seq).padStart(8, "0")}`;
  const role = (input.team as { role?: string } | null)?.role;
  const run = {
    id, task: input.task, directory: String(input.directory ?? DIR), projectId: null, source: input.source,
    status: "running", startedAt: Date.now(), completedAt: null, summary: null, error: null,
    filesTouched: [] as string[], permissionDenials: 0, deniedActions: [] as string[],
    team: input.team ?? null, outcomeAt: role === "reviewer" ? -1 : workerSeq++,
  };
  runs.set(id, run);
  starts.push(input);
  return run;
}

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "decision-team-"));
  runs = new Map();
  starts = [];
  seq = 0;
  workerSeq = 0;
  outcomes = [];
  reviews = [];
  holdOpen = new Set();
  teams = [];
  vi.resetModules();
  vi.clearAllMocks();
  plumbing.ensureTeamBranch.mockImplementation(async (_dir: string, teamId: string) => ({ ok: true, branch: `clawbox/${teamId}`, base: "master" }));
  plumbing.addWorkerWorktree.mockImplementation(async (dir: string, teamId: string, taskId: string, attempt: number) => ({ ok: true, path: `${dir}/.clawbox/worktrees/${taskId}-${attempt}`, branch: `clawbox/${teamId}-${taskId}-${attempt}` }));
  plumbing.mergeWorkerBranch.mockResolvedValue({ ok: true, merged: true });
  plumbing.removeWorktree.mockResolvedValue(undefined);
  // The runner committed what the task names on the worker's branch.
  plumbing.changedFiles.mockImplementation(async (_dir: string, branch: string) => {
    const m = /^clawbox\/(team-[a-z0-9]{8})-(t\d+)-\d+$/.exec(branch);
    return m ? team.getTeam(m[1])?.tasks.find((t) => t.task_id === m[2])?.files_hint ?? [] : [];
  });
  plumbing.harvestWorktree.mockResolvedValue({ ok: true, files: [] });
  plumbing.committableFiles.mockImplementation(async (_wt: string, files: string[]) => files);
  // A Check again's fetch of the pull request's branch, and what the team branch has beyond it; any other git as it is.
  remote.ahead = 0;
  const actualPlumbing = await vi.importActual<typeof import("@/lib/coding-team-worktree")>("@/lib/coding-team-worktree");
  const done = (stdout: string) => ({ code: 0, stdout, stderr: "", signal: null, timedOut: false });
  plumbing.gitIn.mockImplementation(async (dir: string, args: string[]) => {
    if (args[0] === "fetch") return done("");
    if (args[0] === "rev-list" && String(args[args.length - 1]).startsWith("refs/remotes/origin/")) return done(`${remote.ahead}\n`);
    return actualPlumbing.gitIn(dir, args);
  });
  suite.runProjectSuite.mockResolvedValue({ kind: "none" });
  runner.isCodingAgentEnabled.mockResolvedValue(true);
  runner.getTeamDynamic.mockResolvedValue(false);
  runner.getAutoPr.mockResolvedValue(false);
  runner.resolveWorkingDirectory.mockResolvedValue({ directory: DIR, projectId: null });
  runner.teamRoleModelMap.mockResolvedValue({ planner: READY, worker: READY, reviewer: READY });
  runner.getMaxParallelRuns.mockResolvedValue(16);
  runner.getTeamsAtOnce.mockResolvedValue(1);
  runner.getTeamsPerProject.mockResolvedValue("single");
  runner.queueRunMessage.mockReturnValue({ run: {}, delivered: true });
  // The owner's fix-round cap as the box ships it (DEFAULT_FIX_ROUNDS).
  runner.getFixRoundsFor.mockResolvedValue(2);
  runner.startRun.mockImplementation(async (input: Record<string, unknown>) => fakeRun(input));
  runner.waitForRun.mockImplementation(async (id: string) => {
    await sleep(2);
    const run = runs.get(id);
    if (!run) return null;
    const ref = run.team as { role?: string; taskId?: string } | null;
    if (run.status === "running" && !(ref?.role === "worker" && holdOpen.has(String(ref.taskId)))) {
      const at = Number(run.outcomeAt);
      const outcome = at === -1
        ? (reviews.shift() ?? { summary: JSON.stringify({ verdict: "accepted", notes: "" }) })
        : (outcomes[at] ?? { summary: "done" });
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
  github.openPullRequest.mockResolvedValue({ ok: true, number: 41, url: "https://github.com/o/r/pull/41" });
  github.mergePullRequest.mockResolvedValue({ ok: true });
  github.readAutoMergeFacts.mockResolvedValue(FACTS);
  // The checks with the commit they were read on: what the PR read says, at the facts' head unless it names one.
  github.readPullRequestAtHead.mockImplementation(async (...a: unknown[]) => {
    const read = await github.readPullRequest(...a);
    return read && "error" in read ? read : { headSha: HEAD_SHA, ...read };
  });
  github.pushBranch.mockResolvedValue({ ok: true });
  github.readReviewSnapshot.mockResolvedValue({ checks: [FAILING] });
  github.readFailedCheckLogs.mockResolvedValue([{ check: FAILING, log: LOG }]);
  team = await import("@/lib/coding-team");
  inbox = await import("@/lib/coding-decisions");
  team._setTeamPrTimingForTests(5, 60_000);
});

afterEach(async () => {
  for (const id of teams) {
    try { team.stopTeam(id); } catch { /* already settled */ }
  }
  await sleep(30);
  fs.rmSync(root, { recursive: true, force: true });
});

async function until(check: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 2000; i++) {
    if (check()) return;
    await sleep(10);
  }
  throw new Error(`timed out waiting for ${what}`);
}

async function start(goal: string): Promise<string> {
  const view = await team.startTeam({ goal, directory: "site", source: "owner" });
  teams.push(view.id);
  return view.id;
}

const settled = (id: string) => ["done", "failed", "stopped"].includes(team.getTeam(id)?.status ?? "");
const openEntries = () => inbox.listDecisions({ status: "open" });

/** Settled, and its ending's inbox side done: the settle hook runs once it leaves the live map. */
async function finished(id: string, entries = 0) {
  await until(() => settled(id) && openEntries().length >= entries, `team ${id} to settle`);
  await sleep(20);
  return team.getTeam(id)!;
}

const OWNER = { by: "owner" as const, via: "app" as const };
const workersOf = (taskId: string) => starts.filter((s) => (s.team as { role?: string; taskId?: string } | null)?.role === "worker" && (s.team as { taskId: string }).taskId === taskId);

const PLAN = JSON.stringify([
  { task_description: "Scaffold index.html", files_hint: ["index.html"] },
  { task_description: "Wire app.js", depends_on: ["t1"], files_hint: ["app.js"] },
]);
const REJECT = { summary: JSON.stringify({ verdict: "rejected", notes: "No <title>." }) };
const HEAD_SHA = "0123456789abcdef0123456789abcdef01234567";
const GREEN = { state: "OPEN", mergeable: "MERGEABLE", checks: { total: 2, passed: 2, failed: 0, pending: 0 }, noChecks: false, isDraft: false, labels: [] };
/** What the REST read says before an answer's merge: its base now and its head commit. */
const FACTS = { state: "OPEN", draft: false, base: "master", labels: [], mergeState: "CLEAN", enabled: false, headSha: HEAD_SHA };
const RED = { ...GREEN, checks: { total: 2, passed: 1, failed: 1, pending: 0 } };
const FAILING = { name: "test", state: "fail", url: "https://github.com/o/r/actions/runs/9/job/1" };
const LOG = "test\tRun\t2026-10-11T10:00:00.1Z  FAIL  app.test.js > the form > submits\ntest\tRun\t2026-10-11T10:00:00.2Z  ❯ app.js:3:1";

describe("tasks rejected after their two tries", () => {
  it("open one entry; trying again offers them once more, the team works them and finishes; a second answer does nothing", async () => {
    outcomes = [{ summary: PLAN }];
    reviews = [REJECT, REJECT];
    const id = await start("Build the site");
    const failed = await finished(id, 1);
    expect(failed.status).toBe("failed");
    expect(failed.tasks.map((t) => [t.task_id, t.status])).toEqual([["t1", "rejected"], ["t2", "pending"]]);

    const [entry] = openEntries();
    expect(openEntries()).toHaveLength(1);
    expect(entry).toMatchObject({ kind: "capped", reason: "teamTaskRejected", teamId: id, taskId: "t1", params: { taskIds: "t1", count: 1 }, effect: "team", askedBy: "box" });
    expect(entry.choices.map((c) => c.id)).toEqual(["tryAgain", "leave"]);
    expect(entry.choices[0].recommended).toBe(true);
    expect(ring.pushPendingAction).toHaveBeenCalledWith(expect.objectContaining({ phase: "opened", decisionId: entry.id, reason: "teamTaskRejected" }), `coding-decision:${entry.id}`);

    const answered = await inbox.answerDecision(entry.id, { choiceId: "tryAgain" }, OWNER);
    expect(answered.already).toBe(false);
    expect(answered.entry).toMatchObject({ status: "closed", closedReason: "answered", answer: { choiceId: "tryAgain", by: "owner" }, outcome: { ok: true } });

    const done = await finished(id);
    expect(done.status).toBe("done");
    expect(done.error).toBeNull();
    const t1 = done.tasks.find((t) => t.task_id === "t1")!;
    expect(t1).toMatchObject({ status: "complete", attempts: 3, ownerReoffers: 1, review: { verdict: "accepted" } });
    expect(workersOf("t1")).toHaveLength(3);
    expect(workersOf("t2")).toHaveLength(1);
    // The third worker read why it was rejected.
    expect(String(workersOf("t1")[2].task)).toContain("No <title>.");
    expect(done.log).toContainEqual(expect.objectContaining({ actor: { kind: "owner" }, task_id: "t1", message: "Task t1 offered once more by the owner after its tries" }));
    expect(openEntries()).toEqual([]);

    const again = await inbox.answerDecision(entry.id, { choiceId: "tryAgain" }, OWNER);
    expect(again.already).toBe(true);
    await sleep(50);
    expect(workersOf("t1")).toHaveLength(3);
    expect(team.getTeam(id)!.status).toBe("done");
  });

  it("the alerts it settled with stay behind the owner's answer across a restart: kept on the board, read back (TASK-3449)", async () => {
    outcomes = [{ summary: PLAN }];
    reviews = [REJECT, REJECT];
    const id = await start("Build the site");
    await finished(id, 1);
    const { loadBoard, saveBoard } = await import("@/lib/coding-team-board");
    // Settled at the alert ceiling, one of the three a missing input's.
    const settled = loadBoard(id)!;
    saveBoard({ ...settled, alerts: 3, inputMissingAlerts: 1 });
    const [entry] = openEntries();
    await inbox.answerDecision(entry.id, { choiceId: "tryAgain" }, OWNER);
    await finished(id);
    // The counted ones the answer was over: on the board, so a restarted team
    // (launchTeam reads it back) leaves them out of its ceiling too.
    expect(loadBoard(id)).toMatchObject({ forgivenAlerts: 2, inputMissingAlerts: 1 });
  });

  it("offers once more ONCE: rejected again, the task is rejected for good and the team waits on the owner again", async () => {
    outcomes = [{ summary: PLAN }];
    reviews = [REJECT, REJECT, REJECT];
    const id = await start("Build the site");
    await finished(id, 1);
    const [first] = openEntries();
    // By a user the owner picked: the board names them (TASK-3892).
    await inbox.answerDecision(first.id, { choiceId: "tryAgain" }, { by: "user", via: "app", name: "alice" });
    const failed = await finished(id, 1);
    expect(failed.log.map((l) => l.message)).toContain("Task t1 offered once more by alice after its tries");
    expect(failed.status).toBe("failed");
    expect(failed.tasks[0]).toMatchObject({ status: "rejected", attempts: 3, ownerReoffers: 1 });
    expect(workersOf("t1")).toHaveLength(3);
    const open = openEntries();
    expect(open).toHaveLength(1);
    expect(open[0].id).not.toBe(first.id);
    expect(open[0].reason).toBe("teamTaskRejected");
  });
});

describe("a team the fix-round cap stopped (TASK-3449)", () => {
  /** The owner's cap, frozen on the board when the team starts. */
  function capOf(rounds: number): void {
    runner.getFixRoundsFor.mockResolvedValue(rounds);
  }

  it("opens one capped entry from ids and counts; One more round offers that task once more and the team finishes", async () => {
    capOf(1);
    outcomes = [{ summary: PLAN }];
    reviews = [REJECT, REJECT];
    const id = await start("Build the site");
    const stopped = await finished(id, 1);
    expect(stopped.status).toBe("stopped");
    expect(stopped.tasks[0]).toMatchObject({ task_id: "t1", status: "rejected" });

    const [entry] = openEntries();
    expect(openEntries()).toHaveLength(1);
    expect(entry).toMatchObject({ kind: "capped", reason: "teamFixRoundsOut", teamId: id, taskId: "t1", params: { taskId: "t1", round: 1, maxRounds: 1 }, effect: "team", askedBy: "box" });
    expect(entry.choices.map((c) => c.id)).toEqual(["anotherRound", "leave"]);
    expect(entry.choices[0].recommended).toBe(true);
    // The reviewer's words stay on the board: never in what the owner is asked.
    expect(`${entry.ask} ${entry.unblocks}`).not.toContain("title");

    const answered = await inbox.answerDecision(entry.id, { choiceId: "anotherRound" }, OWNER);
    expect(answered.entry).toMatchObject({ status: "closed", outcome: { ok: true, detail: `Team ${id} is back at work: task t1 has one more fix round (2 in all).` } });
    const done = await finished(id);
    expect(done.status).toBe("done");
    expect(done.tasks.find((t) => t.task_id === "t1")).toMatchObject({ status: "complete", fixRoundCap: 2, ownerReoffers: 1 });
    // Only the capped task got the round.
    expect(done.tasks.find((t) => t.task_id === "t2")?.fixRoundCap).toBeUndefined();
    expect(workersOf("t1")).toHaveLength(3);
    expect(done.log.map((e) => e.message)).toContain("The owner gave task t1 one more fix round (2 in all).");
    expect(openEntries()).toEqual([]);
  });

  it("One more round is one write: a board that cannot be saved is left stopped at the cap, and the answer can be given again", async () => {
    capOf(1);
    outcomes = [{ summary: PLAN }];
    reviews = [REJECT, REJECT];
    const id = await start("Build the site");
    await finished(id, 1);
    const [entry] = openEntries();
    const { loadBoard } = await import("@/lib/coding-team-board");
    // The write that would put the team back to work fails; any write before it lands.
    const rename = fs.renameSync.bind(fs);
    const failing = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (String(to).endsWith(`${id}.json`) && JSON.parse(fs.readFileSync(from, "utf-8")).status === "working") throw new Error("EIO: the disk said no");
      rename(from, to);
    });
    let refused;
    try {
      refused = await inbox.answerDecision(entry.id, { choiceId: "anotherRound" }, OWNER);
    } finally {
      failing.mockRestore();
    }
    expect(refused.entry).toMatchObject({ status: "open", outcome: { ok: false } });
    // Nothing of the answer on disk: still stopped at the cap, the task still rejected, nobody launched.
    expect(loadBoard(id)).toMatchObject({ status: "stopped", fixCap: { taskId: "t1" } });
    expect(loadBoard(id)!.tasks[0]).toMatchObject({ status: "rejected" });
    expect(workersOf("t1")).toHaveLength(2);

    const again = await inbox.answerDecision(entry.id, { choiceId: "anotherRound" }, OWNER);
    expect(again.entry.outcome).toMatchObject({ ok: true });
    expect((await finished(id)).status).toBe("done");
  });

  it("One more round is exactly one: rejected again, the team stops again with a fresh entry", async () => {
    capOf(1);
    outcomes = [{ summary: PLAN }];
    reviews = [REJECT, REJECT, REJECT];
    const id = await start("Build the site");
    await finished(id, 1);
    const [first] = openEntries();
    await inbox.answerDecision(first.id, { choiceId: "anotherRound" }, OWNER);
    await until(() => workersOf("t1").length === 3, "the task offered once more");
    const again = await finished(id, 1);
    expect(again.status).toBe("stopped");
    expect(workersOf("t1")).toHaveLength(3);
    const open = openEntries();
    expect(open).toHaveLength(1);
    expect(open[0].id).not.toBe(first.id);
    expect(open[0]).toMatchObject({ reason: "teamFixRoundsOut", params: { taskId: "t1", round: 2, maxRounds: 2 } });
  });

  it("only its own answer reopens a cap-stopped board; a board the owner stopped stays stopped", async () => {
    capOf(1);
    outcomes = [{ summary: PLAN }];
    reviews = [REJECT, REJECT];
    const capped = await start("Build the site");
    await finished(capped, 1);
    await expect(team.reopenTeam(capped, "not the cap's answer")).rejects.toThrow(/fix-round cap/);
    expect(team.getTeam(capped)?.status).toBe("stopped");

    holdOpen.add("t1");
    outcomes = [{ summary: PLAN }];
    workerSeq = 0;
    const owners = await start("Build the other site");
    await until(() => workersOf("t1").length >= 3, "a worker going");
    team.stopTeam(owners);
    await finished(owners);
    await expect(team.reopenTeam(owners, "the owner stopped it", undefined, true)).rejects.toThrow(/stays stopped/);
    expect(team.getTeam(owners)?.status).toBe("stopped");
    expect(openEntries().map((e) => e.teamId)).toEqual([capped]);
  });

  it("is superseded when the assistant starts that work again on the user's word", async () => {
    capOf(1);
    outcomes = [{ summary: PLAN }];
    reviews = [REJECT, REJECT];
    const view = await team.startTeam({ goal: "Build the site", directory: "site", source: "agent" });
    teams.push(view.id);
    await finished(view.id, 1);
    const [entry] = openEntries();
    expect(entry.reason).toBe("teamFixRoundsOut");
    team.releaseOwnerStopHold({ directory: DIR, text: "Build the site" });
    expect(inbox.getDecision(entry.id)).toMatchObject({ status: "closed", closedReason: "superseded" });
    // The stop is over with it: no answer can bring that board back now.
    expect(team.getTeam(view.id)?.fixCap ?? null).toBeNull();
    await expect(team.reopenTeam(view.id, "too late", undefined, true)).rejects.toThrow(/stays stopped/);
  });
});

describe("the team's pull request, after an answer (TASK-3449)", () => {
  it("One more round after a failing check stopped a task at its fix cap merges only the head its checks were read on", async () => {
    runner.getFixRoundsFor.mockResolvedValue(1);
    outcomes = [{ summary: PLAN }];
    // Red, t2's one fix round, red again: t2 is past its cap and the team stops for the owner. Green after the answer.
    github.readPullRequest.mockResolvedValueOnce(RED).mockResolvedValueOnce(RED).mockResolvedValue(GREEN);
    const id = await start("Build it, open a pull request and merge it when CI is green");
    const stopped = await finished(id, 1);
    expect(stopped.status).toBe("stopped");
    const [entry] = openEntries();
    expect(entry).toMatchObject({ reason: "teamFixRoundsOut" });
    expect(github.readPullRequestAtHead).not.toHaveBeenCalled();
    await inbox.answerDecision(entry.id, { choiceId: "anotherRound" }, OWNER);
    await until(() => team.getTeam(id)?.pr?.phase === "merged", "the merge");
    expect(github.readPullRequestAtHead).toHaveBeenCalled();
    expect(github.mergePullRequest).toHaveBeenCalledWith(DIR, 41, HEAD_SHA);
  });

  it("Check again brings GitHub's head into the team branch before it watches: a red result's repair builds on it, and its push is a fast-forward", async () => {
    outcomes = [{ summary: PLAN }];
    github.readPullRequest.mockResolvedValue({ ...GREEN, mergeable: "CONFLICTING" });
    const id = await start("Build it and open a PR");
    await finished(id, 1);
    const [entry] = openEntries();
    plumbing.mergeWorkerBranch.mockClear();
    github.readPullRequest.mockResolvedValueOnce(RED).mockResolvedValue(GREEN);
    await inbox.answerDecision(entry.id, { choiceId: "checkAgain" }, OWNER);
    await until(() => team.getTeam(id)?.pr?.phase === "green", "the repaired pull request green");
    expect(plumbing.gitIn).toHaveBeenCalledWith(DIR, ["fetch", "--quiet", "origin", `+refs/heads/clawbox/${id}:refs/remotes/origin/clawbox/${id}`]);
    // GitHub's head came in first (its own tracking ref, never FETCH_HEAD), the repair's branch after it.
    expect(plumbing.mergeWorkerBranch.mock.calls[0].slice(0, 2)).toEqual([DIR, `refs/remotes/origin/clawbox/${id}`]);
    expect(plumbing.mergeWorkerBranch.mock.calls.length).toBeGreaterThan(1);
    expect(workersOf("t2")).toHaveLength(2);
    expect(github.pushBranch).toHaveBeenCalledTimes(1);
  });

  it("Check again publishes what the suite gate re-offered before it watches: the head watched and merged holds the fix", async () => {
    outcomes = [{ summary: PLAN }];
    github.readPullRequest.mockResolvedValue({ ...GREEN, mergeable: "CONFLICTING" });
    const id = await start("Build it, open a pull request and merge it when CI is green");
    await finished(id, 1);
    const [entry] = openEntries();
    // The continuation's suite fails on app.js once: t2 goes back, and its fix lands on the local team branch only.
    suite.runProjectSuite
      .mockResolvedValueOnce({ kind: "fail", command: "npm test", summary: "1 failed", failing: ["submits"], files: ["app.js"], excerpt: "FAIL app.js" })
      .mockResolvedValue({ kind: "pass", command: "npm test", summary: "1 passed" });
    remote.ahead = 1;
    github.readPullRequest.mockResolvedValue(GREEN);
    await inbox.answerDecision(entry.id, { choiceId: "checkAgain" }, OWNER);
    await until(() => team.getTeam(id)?.pr?.phase === "merged", "the merge");
    expect(workersOf("t2")).toHaveLength(2);
    expect(github.pushBranch).toHaveBeenCalledTimes(1);
    // Pushed before the watch read the pull request that was merged.
    expect(github.pushBranch.mock.invocationCallOrder[0]).toBeLessThan(github.readPullRequestAtHead.mock.invocationCallOrder[0]);
    expect(github.mergePullRequest).toHaveBeenCalledWith(DIR, 41, HEAD_SHA);
    expect(team.getTeam(id)!.log.map((e) => e.message)).toContain("Pushed the team's work since to pull request #41; its checks run again.");
  });
});

describe("the team's pull request", () => {
  it("green, the goal asked no merge: one entry; Merge now merges it and records it merged; a second answer does nothing", async () => {
    outcomes = [{ summary: PLAN }];
    github.readPullRequest.mockResolvedValue(GREEN);
    const id = await start("Build it and open a PR");
    const done = await finished(id, 1);
    expect(done.status).toBe("done");
    expect(done.pr).toMatchObject({ phase: "green", merge: false });
    expect(github.mergePullRequest).not.toHaveBeenCalled();

    expect(openEntries()).toHaveLength(1);
    const [entry] = openEntries();
    expect(entry).toMatchObject({ kind: "merge", reason: "teamPrGreen", teamId: id, params: { prNumber: 41, base: "master" }, effect: "team" });
    expect(entry.choices.map((c) => c.id)).toEqual(["mergeNow", "leave"]);
    expect(entry.choices[0].recommended).toBe(true);

    const answered = await inbox.answerDecision(entry.id, { choiceId: "mergeNow" }, OWNER);
    expect(answered.entry).toMatchObject({ status: "closed", outcome: { ok: true, detail: "Pull request #41 is merged." } });
    expect(github.mergePullRequest).toHaveBeenCalledTimes(1);
    // Bound to the head commit the answer's read checked.
    expect(github.mergePullRequest).toHaveBeenCalledWith(DIR, 41, HEAD_SHA);
    const after = team.getTeam(id)!;
    expect(after.pr).toMatchObject({ phase: "merged" });
    expect(after.log.at(-1)).toMatchObject({ actor: { kind: "system" }, type: "pr", message: "Merged pull request #41 on the owner's answer: every check green." });

    expect((await inbox.answerDecision(entry.id, { choiceId: "mergeNow" }, OWNER)).already).toBe(true);
    expect(github.mergePullRequest).toHaveBeenCalledTimes(1);
  });

  it("green: a merge answered by a user the owner picked is recorded under their name, not the owner's (TASK-3892)", async () => {
    outcomes = [{ summary: PLAN }];
    github.readPullRequest.mockResolvedValue(GREEN);
    const id = await start("Build it and open a PR");
    await finished(id, 1);
    await inbox.answerDecision(openEntries()[0].id, { choiceId: "mergeNow" }, { by: "user", via: "app", name: "alice" });
    expect(team.getTeam(id)!.log.at(-1)?.message).toBe("Merged pull request #41 on alice's answer: every check green.");
  });

  it("green, but merged on GitHub before the answer: the board says so, and credits nobody with the merge (TASK-3892)", async () => {
    outcomes = [{ summary: PLAN }];
    github.readPullRequest.mockResolvedValue(GREEN);
    const id = await start("Build it and open a PR");
    await finished(id, 1);
    github.readPullRequest.mockResolvedValue({ ...GREEN, state: "MERGED" });
    await inbox.answerDecision(openEntries()[0].id, { choiceId: "mergeNow" }, { by: "user", via: "app", name: "alice" });
    expect(github.mergePullRequest).not.toHaveBeenCalled();
    expect(team.getTeam(id)!.log.at(-1)?.message).toBe("Pull request #41 was already merged on GitHub.");
  });

  it("green: stays open while its board still shows the wait; closes when the board shows the pull request merged by hand, or the team is gone (TASK-3886)", async () => {
    outcomes = [{ summary: PLAN }];
    github.readPullRequest.mockResolvedValue(GREEN);
    const id = await start("Build it and open a PR");
    await finished(id, 1);
    const [entry] = openEntries();
    expect(entry.reason).toBe("teamPrGreen");
    expect(team.teamDecisionGone(entry)).toBe(false);
    // An unreadable board says nothing.
    const { loadBoard, saveBoard } = await import("@/lib/coding-team-board");
    const file = path.join(root, "data", "coding-team", `${id}.json`);
    const raw = fs.readFileSync(file, "utf8");
    fs.writeFileSync(file, "{ not json");
    expect(team.teamDecisionGone(entry)).toBe(false);
    fs.writeFileSync(file, raw);
    // Merged by hand: the board's own record of the pull request moved on.
    const board = loadBoard(id)!;
    saveBoard({ ...board, pr: { ...board.pr!, phase: "merged" } });
    expect(team.teamDecisionGone(entry)).toBe(true);
    // The board gone altogether.
    fs.rmSync(file);
    expect(team.teamDecisionGone(entry)).toBe(true);
  });

  it("a team at work whose board file is away keeps its entries: a question to its run can still be answered (TASK-3886)", async () => {
    outcomes = [{ summary: PLAN }];
    holdOpen.add("t1");
    const id = await start("Build the site");
    await until(() => workersOf("t1").length === 1, "a worker going");
    fs.rmSync(path.join(root, "data", "coding-team", `${id}.json`));
    expect(team.teamDecisionGone({ teamId: id, runId: "run-00000001", reason: "teamQuestion", params: {} } as never)).toBe(false);
    team.stopTeam(id);
  });

  it.each(["MERGED", "CLOSED"])("green, then %s by hand on GitHub: the slow check closes that team's entry and no other team's (TASK-3886)", async (state) => {
    outcomes = [{ summary: PLAN }];
    github.readPullRequest.mockResolvedValue(GREEN);
    const id = await start("Build it and open a PR");
    await finished(id, 1);
    const { loadBoard, saveBoard } = await import("@/lib/coding-team-board");
    const board = loadBoard(id)!;
    // A second team waits the same way on another pull request.
    const other = `team-${state.toLowerCase().padEnd(8, "0")}`;
    saveBoard({ ...board, id: other, pr: { ...board.pr!, number: 42, url: "https://github.com/o/r/pull/42" } });
    const [entry] = openEntries();
    const second = inbox.openDecision({ ...entry, key: `${entry.key}:other`, teamId: other })!;
    github.readPullRequest.mockClear();
    github.readPullRequest.mockImplementation(async (_dir: string, number: number) => (number === 41 ? { ...GREEN, state } : GREEN));
    const { checkDecisionPullRequests } = await import("@/lib/coding-agent");
    await checkDecisionPullRequests();
    expect(github.readPullRequest.mock.calls.map((c) => c[1]).sort()).toEqual([41, 42]);
    expect(loadBoard(id)!.pr!.phase).toBe("green");
    expect(inbox.getDecision(entry.id)).toMatchObject({ status: "closed", closedReason: "superseded" });
    expect(inbox.getDecision(second.id)!.status).toBe("open");
  });

  it("green but now carrying a hold label: the merge the box refuses stays refused, and the entry is open again", async () => {
    outcomes = [{ summary: PLAN }];
    github.readPullRequest.mockResolvedValue(GREEN);
    const id = await start("Build it and open a PR");
    await finished(id, 1);
    const [entry] = openEntries();
    github.readPullRequest.mockResolvedValue({ ...GREEN, labels: ["hold"] });
    const answered = await inbox.answerDecision(entry.id, { choiceId: "mergeNow" }, OWNER);
    expect(answered.entry).toMatchObject({ status: "open", outcome: { ok: false, detail: "The pull request carries a hold label, so ClawBox leaves the merge to you." } });
    expect(github.mergePullRequest).not.toHaveBeenCalled();
    expect(team.getTeam(id)!.pr).toMatchObject({ phase: "green" });
  });

  it("green, but retargeted onto a protected base since: the base GitHub says NOW refuses the merge", async () => {
    outcomes = [{ summary: PLAN }];
    github.readPullRequest.mockResolvedValue(GREEN);
    const id = await start("Build it and open a PR");
    await finished(id, 1);
    const [entry] = openEntries();
    github.readAutoMergeFacts.mockResolvedValue({ ...FACTS, base: "main" });
    const answered = await inbox.answerDecision(entry.id, { choiceId: "mergeNow" }, OWNER);
    expect(answered.entry).toMatchObject({ status: "open", outcome: { ok: false, detail: "ClawBox never merges into main. Merge it yourself on GitHub." } });
    // …and with no head commit read, nothing is merged unbound.
    const { headSha: _head, ...noHead } = FACTS;
    github.readAutoMergeFacts.mockResolvedValue(noHead);
    const again = await inbox.answerDecision(entry.id, { choiceId: "mergeNow" }, OWNER);
    expect(again.entry.outcome).toMatchObject({ ok: false, detail: expect.stringContaining("which commit") });
    expect(github.mergePullRequest).not.toHaveBeenCalled();
  });

  it("Merge now merges only the commit its checks were read on, into the base the latest read names", async () => {
    outcomes = [{ summary: PLAN }];
    github.readPullRequest.mockResolvedValue(GREEN);
    const id = await start("Build it and open a PR");
    await finished(id, 1);
    const [entry] = openEntries();
    // The checks' own response names another commit than the head read before them.
    github.readPullRequest.mockResolvedValueOnce({ ...GREEN, headSha: "fedcba9876543210fedcba9876543210fedcba98" });
    const moved = await inbox.answerDecision(entry.id, { choiceId: "mergeNow" }, OWNER);
    expect(moved.entry.outcome).toMatchObject({ ok: false, detail: "Pull request #41 moved while it was being checked, so it was not merged. Answer again." });
    // The checks read names a protected base the first read did not.
    github.readAutoMergeFacts.mockResolvedValue(FACTS);
    github.readPullRequest.mockResolvedValue({ ...GREEN, base: "main" });
    const retargeted = await inbox.answerDecision(entry.id, { choiceId: "mergeNow" }, OWNER);
    expect(retargeted.entry.outcome).toMatchObject({ ok: false, detail: "ClawBox never merges into main. Merge it yourself on GitHub." });
    expect(github.mergePullRequest).not.toHaveBeenCalled();
  });

  it("the team's own merge reads the base NOW: a pull request retargeted onto a protected base is left open, never merged", async () => {
    outcomes = [{ summary: PLAN }];
    github.readPullRequest.mockResolvedValue({ ...GREEN, base: "main" });
    const id = await start("Build it, open a pull request and merge it when CI is green");
    const done = await finished(id, 1);
    expect(done.pr).toMatchObject({ phase: "left_open", merge: true, detail: "ClawBox never merges into main." });
    expect(github.mergePullRequest).not.toHaveBeenCalled();
  });

  it("green into a protected base: no merge is offered", async () => {
    plumbing.ensureTeamBranch.mockImplementation(async (_dir: string, teamId: string) => ({ ok: true, branch: `clawbox/${teamId}`, base: "main" }));
    outcomes = [{ summary: PLAN }];
    github.readPullRequest.mockResolvedValue(GREEN);
    const id = await start("Build it and open a PR");
    await finished(id, 1);
    const [entry] = openEntries();
    expect(entry).toMatchObject({ reason: "teamPrGreen", params: { prNumber: 41, base: "main", heldBy: "base" } });
    expect(entry.choices.map((c) => c.id)).toEqual(["leave"]);
  });

  it("left open: one entry; Check again brings the team back to watch it, and its next ending waits on the owner again", async () => {
    outcomes = [{ summary: PLAN }];
    github.readPullRequest.mockResolvedValue({ ...GREEN, mergeable: "CONFLICTING" });
    const id = await start("Build it and open a PR");
    const done = await finished(id, 1);
    expect(done.pr).toMatchObject({ phase: "left_open", detail: "The pull request conflicts with its base branch." });
    const [entry] = openEntries();
    expect(openEntries()).toHaveLength(1);
    expect(entry).toMatchObject({ kind: "merge", reason: "teamPrLeftOpen", teamId: id, params: { prNumber: 41 } });
    expect(entry.choices.map((c) => c.id)).toEqual(["checkAgain", "leave"]);

    github.readPullRequest.mockResolvedValue(GREEN);
    const answered = await inbox.answerDecision(entry.id, { choiceId: "checkAgain" }, OWNER);
    expect(answered.entry.outcome).toMatchObject({ ok: true });
    await until(() => team.getTeam(id)?.pr?.phase === "green", "the pull request read again");
    const again = await finished(id, 1);
    expect(again.status).toBe("done");
    // Watch only: the pull request as it is on GitHub — the local branch is not pushed over it.
    expect(github.pushBranch).not.toHaveBeenCalled();
    expect(again.log).toContainEqual(expect.objectContaining({ type: "pr", message: "Watching pull request #41 again, as it is on GitHub." }));
    // No task was worked again: the watch alone.
    expect(workersOf("t1")).toHaveLength(1);
    const open = openEntries();
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ reason: "teamPrGreen" });
    expect((await inbox.answerDecision(entry.id, { choiceId: "checkAgain" }, OWNER)).already).toBe(true);
  });

  it("Check again stays watch-only for the whole watch — a restart mid-watch would watch, not push — and its ending drops it", async () => {
    outcomes = [{ summary: PLAN }];
    github.readPullRequest.mockResolvedValue({ ...GREEN, mergeable: "CONFLICTING" });
    const id = await start("Build it and open a PR");
    await finished(id, 1);
    const [entry] = openEntries();
    let release: (v: unknown) => void = () => {};
    // Set by the mocked read once `release` is its own: before that, releasing would release nothing.
    let reading = false;
    github.readPullRequest.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; reading = true; }));
    await inbox.answerDecision(entry.id, { choiceId: "checkAgain" }, OWNER);
    const { loadBoard } = await import("@/lib/coding-team-board");
    await until(() => reading, "the watch's read under way");
    expect(loadBoard(id)!.pr).toMatchObject({ phase: "checks", watchOnly: true });
    release(GREEN);
    const done = await finished(id, 1);
    expect(done.pr?.phase).toBe("green");
    expect(loadBoard(id)!.pr?.watchOnly).toBeUndefined();
    expect(github.pushBranch).not.toHaveBeenCalled();
  });

  it("a green pull request is recorded with the base it targets now, so the owner's choices follow a retarget", async () => {
    outcomes = [{ summary: PLAN }];
    github.readPullRequest.mockResolvedValue({ ...GREEN, base: "release" });
    const id = await start("Build it and open a PR");
    const done = await finished(id, 1);
    expect(done.pr).toMatchObject({ phase: "green", base: "release" });
    expect(openEntries()[0]).toMatchObject({ reason: "teamPrGreen", params: { base: "release" } });
  });

  it("a watch Check again brought back merges, when the goal asks it to, only the head its checks were read on", async () => {
    outcomes = [{ summary: PLAN }];
    github.readPullRequest.mockResolvedValue({ ...GREEN, mergeable: "CONFLICTING" });
    const id = await start("Build it, open a pull request and merge it when CI is green");
    const left = await finished(id, 1);
    expect(left.pr).toMatchObject({ phase: "left_open", merge: true });
    const [entry] = openEntries();
    github.readPullRequest.mockResolvedValue(GREEN);
    await inbox.answerDecision(entry.id, { choiceId: "checkAgain" }, OWNER);
    await until(() => team.getTeam(id)?.pr?.phase === "merged", "the merge");
    expect(github.readPullRequestAtHead).toHaveBeenCalled();
    expect(github.mergePullRequest).toHaveBeenCalledWith(DIR, 41, HEAD_SHA);
  });

  it("still red after its rounds: one entry; One more round re-offers the failing task, and the fixed pull request is merged", async () => {
    outcomes = [{ summary: PLAN }];
    // Opened red, red after both rounds (MAX_TEAM_CI_ROUNDS), red once more
    // when the owner's round starts; green after that round's fix.
    github.readPullRequest
      .mockResolvedValueOnce(RED).mockResolvedValueOnce(RED).mockResolvedValueOnce(RED).mockResolvedValueOnce(RED)
      .mockResolvedValue(GREEN);
    const id = await start("Build it, open a PR and merge it");
    const failed = await finished(id, 1);
    expect(failed.status).toBe("failed");
    expect(failed.pr).toMatchObject({ phase: "failed", ciRounds: 2 });
    expect(openEntries()).toHaveLength(1);
    const [entry] = openEntries();
    expect(entry).toMatchObject({ kind: "capped", reason: "teamCiRoundsOut", teamId: id, params: { prNumber: 41, round: 2, maxRounds: 2 } });
    expect(entry.choices.map((c) => c.id)).toEqual(["anotherRound", "leave"]);

    const answered = await inbox.answerDecision(entry.id, { choiceId: "anotherRound" }, OWNER);
    expect(answered.entry.outcome).toMatchObject({ ok: true });
    await until(() => team.getTeam(id)?.pr?.phase === "merged", "the merge");
    const done = await finished(id);
    expect(done.status).toBe("done");
    expect(done.pr).toMatchObject({ phase: "merged", ciRounds: 3, maxCiRounds: 3 });
    // t2 (app.js, where the failure points) went back a third time.
    expect(workersOf("t2")).toHaveLength(4);
    expect(github.mergePullRequest).toHaveBeenCalledTimes(1);
    expect(done.log.map((e) => e.message)).toContain("The owner gave pull request #41 one more round of fixes (3 in all).");
    expect(openEntries()).toEqual([]);
  });
});

describe("the assistant helps a team its cap stopped (TASK-4088)", () => {
  beforeEach(() => {
    notify.askAssistantInMainChat.mockResolvedValue(true);
  });
  afterEach(() => {
    notify.askAssistantInMainChat.mockResolvedValue(false);
  });
  const asks = () => notify.askAssistantInMainChat.mock.calls.length;
  /** Stopped again, and the assistant asked about it for the nth time. */
  async function askedAgain(id: string, n: number) {
    await until(() => settled(id) && asks() >= n && !!team.getTeam(id)?.capWake?.told, `ask ${n} about ${id}`);
    return team.getTeam(id)!;
  }

  it.each([
    { cap: 1, goal: "Build the site", reason: "teamFixRoundsOut" },
    { cap: 0, goal: "Build the other site", reason: "teamTaskRejected" },
  ])("$reason: the assistant is asked, no owner card or notice opens, and its help gives fresh rounds with its guidance", async ({ cap, goal }) => {
    runner.getFixRoundsFor.mockResolvedValue(cap);
    outcomes = [{ summary: PLAN }];
    reviews = [REJECT, REJECT];
    const id = await start(goal);
    await askedAgain(id, 1);
    const { message } = notify.askAssistantInMainChat.mock.calls[0][0];
    expect(message).toContain("t1: No <title>.");
    expect(message).toContain(`coding_agent_resume (team_id "${id}"`);
    expect(message).toContain("You are asked first: the owner was not.");
    expect(openEntries()).toEqual([]);
    expect(notify.announceCodingTeam).not.toHaveBeenCalled();
    expect(gateway.gatewayWsChatSendMain).not.toHaveBeenCalled();

    // The owner's setting now: as many fresh rounds as it says, not one.
    runner.getFixRoundsFor.mockResolvedValue(3);
    reviews = [REJECT, REJECT];
    const before = workersOf("t1").length;
    // Longer than the record keeps: the worker still reads all of it.
    const more = `${"Look at the head again. ".repeat(60)}Then stop.`;
    const helped = await team.helpTeam(id, `Put a <title> in the head. ${more}`, false);
    expect(helped.capWake ?? null).toBeNull();
    const done = await finished(id);
    expect(done.status).toBe("done");
    expect(workersOf("t1")).toHaveLength(before + 3);
    expect(String(workersOf("t1")[before].task)).toContain(`The assistant's guidance for this round: Put a <title> in the head. ${more}`);
    expect(done.helpRounds).toEqual([{ at: expect.any(Number), open: "t1: No <title>.", guidance: expect.stringMatching(/^Put a <title> in the head\. .*…$/), outcome: "cleared" }]);
    // On disk too: no later worker is handed it.
    const { loadBoard } = await import("@/lib/coding-team-board");
    expect(loadBoard(id)!.helpRounds?.map((r) => r.outcome)).toEqual(["cleared"]);
    expect(openEntries()).toEqual([]);
  });

  it("after 3 help rounds that did not clear it exactly one alert opens, the assistant still helps, and it closes when the work clears", async () => {
    runner.getFixRoundsFor.mockResolvedValue(1);
    outcomes = [{ summary: PLAN }];
    reviews = Array.from({ length: 5 }, () => REJECT);
    const id = await start("Build the site");
    for (let round = 1; round <= 3; round++) {
      await askedAgain(id, round);
      expect(openEntries()).toEqual([]);
      await team.helpTeam(id, `Try ${round}.`, false);
    }
    await askedAgain(id, 4);
    await until(() => openEntries().length > 0, "the owner's alert");
    const [alert] = openEntries();
    expect(alert).toMatchObject({ reason: "teamFixRoundsOut", params: { help: 3 }, tried: ["Try 1.", "Try 2.", "Try 3."], stillOpen: "t1: No <title>." });
    expect(alert.ask).toContain("only so you know");
    expect(team.getTeam(id)!.helpRounds?.map((r) => r.outcome)).toEqual(["open", "open", "owner"]);

    // Only an alert: the assistant sends the team back to work and it stays open meanwhile.
    holdOpen.add("t1");
    const helped = await team.helpTeam(id, "Try 4.", false);
    expect(helped.status).toBe("working");
    await until(() => workersOf("t1").length === 6, "the worker of the fourth help");
    expect(openEntries().map((e) => e.id)).toEqual([alert.id]);
    holdOpen.clear();
    expect((await finished(id)).status).toBe("done");
    await until(() => openEntries().length === 0, "the alert to close");
    expect(inbox.getDecision(alert.id)).toMatchObject({ status: "closed", closedReason: "superseded" });
  });

  it("on Hermes the assistant helps within the turn that asked it: the alert still opens after 3 rounds, and a hand-over stays noted", async () => {
    // The ask's own promise ends with the assistant's whole turn, so after its help.
    let endTurn = (): void => undefined;
    notify.askAssistantInMainChat.mockImplementation(() => new Promise<boolean>((resolve) => { endTurn = () => resolve(true); }));
    runner.getFixRoundsFor.mockResolvedValue(1);
    outcomes = [{ summary: PLAN }];
    reviews = Array.from({ length: 5 }, () => REJECT);
    const id = await start("Build the site");
    const waits = (n: number) => until(() => settled(id) && asks() >= n && !!team.getTeam(id)?.capWake, `ask ${n} about ${id}`);
    for (let round = 1; round <= 3; round++) {
      await waits(round);
      expect(openEntries()).toEqual([]);
      const over = endTurn;
      await team.helpTeam(id, `Try ${round}.`, false);
      over();
    }
    await waits(4);
    expect(openEntries()).toEqual([expect.objectContaining({ reason: "teamFixRoundsOut", params: expect.objectContaining({ help: 3 }), tried: ["Try 1.", "Try 2.", "Try 3."] })]);
    expect(team.getTeam(id)!.capWake).toMatchObject({ told: false, owner: true });
    expect(notify.askAssistantInMainChat.mock.calls[3][0].message).toContain("Your last 3 rounds of help did not clear it, so the owner is told too.");

    await team.helpTeam(id, "Do you want a <title> at all?", true);
    endTurn();
    await until(() => team.getTeam(id)?.capWake?.told === true, "the turn's end");
    expect(team.getTeam(id)!.capWake).toMatchObject({ told: true, owner: true });
    expect(openEntries()).toHaveLength(1);
  });

  it("\"Leave it to me\" that cannot be kept is not lost: its entry opens again with why", async () => {
    runner.getFixRoundsFor.mockResolvedValue(1);
    outcomes = [{ summary: PLAN }];
    reviews = [REJECT, REJECT];
    const id = await start("Build the site");
    await askedAgain(id, 1);
    await team.helpTeam(id, "Do you want a <title> at all?", true);
    const [card] = openEntries();
    const boards = await import("@/lib/coding-team-board");
    const full = vi.spyOn(boards, "saveBoard").mockImplementation(() => { throw new Error("no space left on device"); });
    await inbox.answerDecision(card.id, { choiceId: "leave" }, OWNER);
    full.mockRestore();
    expect(inbox.getDecision(card.id)).toMatchObject({ status: "open", outcome: { ok: false, detail: expect.stringContaining("no space left") } });
  });

  it("\"Leave it to me\" while the assistant's help is at work: the team's next stop is the owner's", async () => {
    runner.getFixRoundsFor.mockResolvedValue(1);
    outcomes = [{ summary: PLAN }];
    reviews = Array.from({ length: 5 }, () => REJECT);
    const id = await start("Build the site");
    for (let round = 1; round <= 3; round++) {
      await askedAgain(id, round);
      await team.helpTeam(id, `Try ${round}.`, false);
    }
    await askedAgain(id, 4);
    await until(() => openEntries().length > 0, "the owner's alert");
    const [alert] = openEntries();
    reviews = [REJECT, REJECT];
    holdOpen.add("t1");
    await team.helpTeam(id, "Try 4.", false);
    await until(() => workersOf("t1").length === 6, "the worker of the fourth help");
    await inbox.answerDecision(alert.id, { choiceId: "leave" }, OWNER);
    holdOpen.clear();
    await finished(id);
    expect(asks()).toBe(4);
    expect(team.getTeam(id)!.capWake ?? null).toBeNull();
    expect(openEntries()).toEqual([expect.objectContaining({ reason: "teamFixRoundsOut", status: "open" })]);
    await expect(team.helpTeam(id, "Try 5.", false)).rejects.toThrow(/waits on no help/);
  });

  it("hands the point to the owner at once when only they can decide, and may help on", async () => {
    runner.getFixRoundsFor.mockResolvedValue(1);
    outcomes = [{ summary: PLAN }];
    reviews = [REJECT, REJECT];
    const id = await start("Build the site");
    await askedAgain(id, 1);
    await team.helpTeam(id, "Do you want a <title> at all?", true);
    expect(settled(id)).toBe(true);
    expect(openEntries()).toHaveLength(1);
    expect(openEntries()[0]).toMatchObject({ params: { handed: 1 }, tried: ["Do you want a <title> at all?"] });
    await team.helpTeam(id, "Never mind, use the goal's words.", false);
    expect((await finished(id)).status).toBe("done");
    expect(openEntries()).toEqual([]);
  });

  it("a hand-over after a help that did not clear it says what was tried too, and one that cannot be written leaves the card before it open", async () => {
    runner.getFixRoundsFor.mockResolvedValue(1);
    outcomes = [{ summary: PLAN }];
    reviews = Array.from({ length: 5 }, () => REJECT);
    const id = await start("Build the site");
    await askedAgain(id, 1);
    await team.helpTeam(id, "Put a <title> in the head.", false);
    await askedAgain(id, 2);
    await team.helpTeam(id, "Do you want a <title> at all?", true);
    const [card] = openEntries();
    expect(card).toMatchObject({ params: { handed: 1 }, tried: ["Put a <title> in the head.", "Do you want a <title> at all?"] });
    const rename = fs.renameSync;
    const spy = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (String(to).endsWith("coding-decisions.json") && (JSON.parse(fs.readFileSync(from, "utf8")) as { status: string }[]).some((e) => e.status === "open")) throw new Error("ENOSPC: no space left on device");
      rename(from, to);
    });
    try {
      await expect(team.helpTeam(id, "Or an <h1>?", true)).rejects.toMatchObject({ kind: "not_ready" });
    } finally {
      spy.mockRestore();
    }
    expect(openEntries().map((e) => e.id)).toEqual([card.id]);
    await team.helpTeam(id, "Or an <h1>?", true);
    expect(openEntries()).toEqual([expect.objectContaining({ tried: ["Or an <h1>?"] })]);
  });

  it("the card recommends the assistant, not another round, when the task said there is nothing to fix", async () => {
    notify.askAssistantInMainChat.mockResolvedValue(false);
    runner.getFixRoundsFor.mockResolvedValue(1);
    outcomes = [{ summary: PLAN }, { summary: "done" }, { summary: "Nothing to fix: the title is there." }];
    reviews = [REJECT, REJECT];
    const id = await start("Build the site");
    await finished(id, 1);
    const [entry] = openEntries();
    expect(entry.choices.map((c) => [c.id, !!c.recommended])).toEqual([["assistant", true], ["anotherRound", false], ["leave", false]]);
    expect(entry.unblocks).toContain("nothing to fix");
    // The owner leaves it to the assistant: asked again, now reachable.
    notify.askAssistantInMainChat.mockResolvedValue(true);
    const asked = asks();
    await inbox.answerDecision(entry.id, { choiceId: "assistant" }, OWNER);
    await askedAgain(id, asked + 1);
    expect(openEntries()).toEqual([]);
  });

  it("helping never merges: a red pull request helped to green, or handed over, is left for the owner", async () => {
    outcomes = [{ summary: PLAN }];
    for (let n = 0; n < 4; n++) github.readPullRequest.mockResolvedValueOnce(RED);
    github.readPullRequest.mockResolvedValue(GREEN);
    const id = await start("Build it and open a PR");
    expect((await askedAgain(id, 1)).pr).toMatchObject({ phase: "failed", merge: false });
    await team.helpTeam(id, "Is the old browser still needed?", true);
    await team.helpTeam(id, "The import is wrong.", false);
    await until(() => settled(id) && team.getTeam(id)?.pr?.phase === "green", "the green pull request");
    expect(github.mergePullRequest).not.toHaveBeenCalled();
    expect(openEntries()).toEqual([expect.objectContaining({ kind: "merge", reason: "teamPrGreen" })]);
  });

  it("never helps a team the owner stopped or took back", async () => {
    runner.getFixRoundsFor.mockResolvedValue(1);
    holdOpen.add("t1");
    outcomes = [{ summary: PLAN }];
    const stopped = await start("Build the site");
    await until(() => workersOf("t1").length === 1, "a worker going");
    team.stopTeam(stopped);
    await finished(stopped);
    await expect(team.helpTeam(stopped, "Go on.", false)).rejects.toThrow(/waits on no help/);
    expect(asks()).toBe(0);

    holdOpen.clear();
    workerSeq = 0;
    reviews = [REJECT, REJECT];
    const capped = await start("Build the other site");
    await askedAgain(capped, 1);
    team.stopTeam(capped);
    await expect(team.helpTeam(capped, "Go on.", false)).rejects.toThrow(/waits on no help/);
    expect(team.getTeam(capped)!.status).toBe("stopped");
  });

  it.each(["stopTeam", "leaveTeamToOwner"] as const)("the owner's %s while a help is being prepared holds: the team stays stopped, no round is kept", async (act) => {
    runner.getFixRoundsFor.mockResolvedValue(1);
    outcomes = [{ summary: PLAN }];
    reviews = [REJECT, REJECT];
    const id = await start("Build the site");
    await askedAgain(id, 1);
    const workers = workersOf("t1").length;
    let go!: (rounds: number) => void;
    runner.getFixRoundsFor.mockReturnValueOnce(new Promise<number>((resolve) => { go = resolve; }));
    const helping = team.helpTeam(id, "Go on.", false);
    team[act](id);
    go(1);
    await expect(helping).rejects.toMatchObject({ kind: "busy", message: expect.stringContaining("The owner kept team") });
    expect(team.getTeam(id)!.status).toBe("stopped");
    expect(team.getTeam(id)!.helpRounds ?? []).toEqual([]);
    expect(workersOf("t1")).toHaveLength(workers);
  });

  it("an ask a restart cut off, or one not acted on within the hour, goes to the owner", async () => {
    runner.getFixRoundsFor.mockResolvedValue(1);
    outcomes = [{ summary: PLAN }];
    reviews = [REJECT, REJECT];
    const id = await start("Build the site");
    await askedAgain(id, 1);
    team.askOwnerAboutTeams(true);
    expect(openEntries()).toEqual([]);
    const { loadBoard, saveBoard } = await import("@/lib/coding-team-board");
    // Asked an hour ago, and nothing came of it: the card opens once, and the assistant may still help.
    saveBoard({ ...loadBoard(id)!, capWake: { at: Date.now() - 61 * 60_000, told: true } });
    team.askOwnerAboutTeams();
    team.askOwnerAboutTeams();
    expect(openEntries()).toHaveLength(1);
    expect(loadBoard(id)!.capWake).toMatchObject({ told: true, owner: true });
    // Its turn cut off by a restart: nobody was told, so the owner is.
    inbox.supersedeDecisions({ teamId: id });
    saveBoard({ ...loadBoard(id)!, capWake: { at: Date.now() - 1_000, told: false } });
    team.askOwnerAboutTeams(true);
    expect(openEntries()).toHaveLength(1);
    expect(loadBoard(id)!.capWake ?? null).toBeNull();
  });

  it("the assistant was told, but the board could not keep it: the next sweep does, and the owner's hour still runs", async () => {
    runner.getFixRoundsFor.mockResolvedValue(1);
    outcomes = [{ summary: PLAN }];
    reviews = [REJECT, REJECT];
    const rename = fs.renameSync;
    let refused = 0;
    const spy = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (/coding-team\/team-\w+\.json$/.test(String(to)) && JSON.parse(fs.readFileSync(from, "utf8")).capWake?.told) {
        refused++;
        throw new Error("ENOSPC: no space left on device");
      }
      rename(from, to);
    });
    const id = await start("Build the site");
    try {
      await until(() => refused > 0, "the refused write");
    } finally {
      spy.mockRestore();
    }
    const { loadBoard } = await import("@/lib/coding-team-board");
    expect(loadBoard(id)!.capWake).toMatchObject({ told: false });
    // Told, so no card yet: only the board is put right.
    team.askOwnerAboutTeams();
    expect(loadBoard(id)!.capWake).toMatchObject({ told: true });
    expect(openEntries()).toEqual([]);
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 61 * 60_000);
    try { team.askOwnerAboutTeams(); } finally { now.mockRestore(); }
    expect(openEntries()).toEqual([expect.objectContaining({ reason: "teamFixRoundsOut", teamId: id })]);
  });

  it("a card that could not be written is asked again by the next sweep, not only by a restart", async () => {
    runner.getFixRoundsFor.mockResolvedValue(1);
    outcomes = [{ summary: PLAN }];
    reviews = [REJECT, REJECT];
    notify.askAssistantInMainChat.mockResolvedValue(false);
    const file = path.join(root, "data", "coding-decisions.json");
    fs.mkdirSync(file, { recursive: true });
    const id = await start("Build the site");
    await until(() => settled(id) && asks() >= 1, "the ask");
    team.askOwnerAboutTeams();
    expect(team.getTeam(id)!.capWake).toMatchObject({ told: false });
    fs.rmSync(file, { recursive: true });
    team.askOwnerAboutTeams();
    expect(openEntries()).toHaveLength(1);
    expect(team.getTeam(id)!.capWake ?? null).toBeNull();
  });

  it("the owner's alert that could not be written at the third round is tried again by the next sweep, not after an hour", async () => {
    runner.getFixRoundsFor.mockResolvedValue(1);
    outcomes = [{ summary: PLAN }];
    reviews = Array.from({ length: 5 }, () => REJECT);
    const file = path.join(root, "data", "coding-decisions.json");
    const id = await start("Build the site");
    for (let round = 1; round <= 3; round++) {
      await askedAgain(id, round);
      team.askOwnerAboutTeams();
      expect(openEntries()).toEqual([]);
      if (round === 3) fs.mkdirSync(file, { recursive: true });
      await team.helpTeam(id, `Try ${round}.`, false);
    }
    expect((await askedAgain(id, 4)).capWake?.owner).toBeUndefined();
    fs.rmSync(file, { recursive: true });
    team.askOwnerAboutTeams();
    team.askOwnerAboutTeams();
    expect(openEntries()).toEqual([expect.objectContaining({ reason: "teamFixRoundsOut", params: expect.objectContaining({ help: 3 }) })]);
    expect(team.getTeam(id)!.capWake).toMatchObject({ told: true, owner: true });
  });

  it("an ask the board could not keep goes to the owner, and the assistant is not told: its help would be refused", async () => {
    runner.getFixRoundsFor.mockResolvedValue(1);
    outcomes = [{ summary: PLAN }];
    reviews = [REJECT, REJECT];
    // The board's file takes every write but the one that says the assistant is asked.
    const rename = fs.renameSync;
    const spy = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (/coding-team\/team-\w+\.json$/.test(String(to)) && JSON.parse(fs.readFileSync(from, "utf8")).capWake) throw new Error("ENOSPC: no space left on device");
      rename(from, to);
    });
    const id = await start("Build the site");
    try {
      await until(() => openEntries().length > 0, "the owner's card");
    } finally {
      spy.mockRestore();
    }
    expect(openEntries()).toEqual([expect.objectContaining({ reason: "teamFixRoundsOut", teamId: id })]);
    expect(notify.announceCodingTeam).toHaveBeenCalledTimes(1);
    expect(asks()).toBe(0);
  });

  it("a question of a team's run stays with the assistant: kept on the run, no owner card", async () => {
    holdOpen.add("t1");
    outcomes = [{ summary: PLAN }];
    const id = await start("Build the site");
    await until(() => workersOf("t1").length === 1, "the worker");
    const workerId = team.getTeam(id)!.runs.find((r) => r.role === "worker")!.id;
    expect(await team.sendTeamMessage({ teamId: id, fromRunId: workerId, role: "worker", to: "owner_agent", text: "Stripe or PayPal?" })).toMatchObject({ delivered: true });
    expect(gateway.gatewayWsChatSendMain).toHaveBeenCalledTimes(1);
    expect(runner.noteAssistantAsked).toHaveBeenCalledWith(workerId, "Stripe or PayPal?", true);
    expect(openEntries()).toEqual([]);
  });
});

describe("a question a team's run asks, the assistant out of reach", () => {
  beforeEach(() => {
    gateway.gatewayWsChatSendMain.mockRejectedValue(new Error("the chat did not take it"));
  });
  afterEach(() => {
    gateway.gatewayWsChatSendMain.mockResolvedValue({ sessionKey: "main" });
  });

  it("a team that stopped while the chat was being reached opens no entry: nobody is left to answer (TASK-3449)", async () => {
    holdOpen.add("t1");
    outcomes = [{ summary: PLAN }];
    const id = await start("Build the site");
    await until(() => (team.getTeam(id)?.runs.filter((r) => r.role === "worker").length ?? 0) === 1, "the worker");
    const workerId = team.getTeam(id)!.runs.find((r) => r.role === "worker")!.id;
    gateway.gatewayWsChatSendMain.mockImplementationOnce(async () => {
      team.stopTeam(id);
      throw new Error("the chat did not take it");
    });
    await team.sendTeamMessage({ teamId: id, fromRunId: workerId, role: "worker", to: "owner_agent", text: "Stripe or PayPal?" }).catch(() => undefined);
    expect(gateway.gatewayWsChatSendMain).toHaveBeenCalledTimes(1);
    expect(openEntries().filter((e) => e.reason === "teamQuestion")).toEqual([]);
  });

  it("opens one entry in the run's own words; the reply reaches the asking run; a second answer does nothing", async () => {
    holdOpen.add("t1");
    outcomes = [{ summary: PLAN }];
    const id = await start("Build the site");
    await until(() => (team.getTeam(id)?.runs.filter((r) => r.role === "worker").length ?? 0) === 1, "the worker");
    const workerId = team.getTeam(id)!.runs.find((r) => r.role === "worker")!.id;

    await team.sendTeamMessage({ teamId: id, fromRunId: workerId, role: "worker", to: "owner_agent", text: "Stripe or PayPal?" });
    expect(gateway.gatewayWsChatSendMain).toHaveBeenCalledTimes(1);
    expect(openEntries()).toHaveLength(1);
    const [entry] = openEntries();
    expect(entry).toMatchObject({ kind: "question", reason: "teamQuestion", askedBy: "agent", freeText: true, teamId: id, runId: workerId, taskId: "t1", ask: "Stripe or PayPal?", effect: "team" });
    expect(entry.choices.map((c) => c.id)).toEqual(["reply", "leave"]);

    const answered = await inbox.answerDecision(entry.id, { choiceId: "reply", text: "Stripe." }, OWNER);
    expect(answered.entry).toMatchObject({ status: "closed", outcome: { ok: true, detail: `Sent to run ${workerId}.` } });
    expect(runner.queueRunMessage).toHaveBeenCalledTimes(1);
    expect(runner.queueRunMessage).toHaveBeenCalledWith(workerId, "Answer to your question, from the owner:\n\nStripe.", { answersDecision: true, fromAssistant: false });
    expect((await inbox.answerDecision(entry.id, { choiceId: "reply", text: "Stripe." }, OWNER)).already).toBe(true);
    expect(runner.queueRunMessage).toHaveBeenCalledTimes(1);
  });

  it("is superseded when the asking run ends", async () => {
    holdOpen.add("t1");
    outcomes = [{ summary: PLAN }];
    const id = await start("Build the site");
    await until(() => (team.getTeam(id)?.runs.filter((r) => r.role === "worker").length ?? 0) === 1, "the worker");
    const workerId = team.getTeam(id)!.runs.find((r) => r.role === "worker")!.id;
    await team.sendTeamMessage({ teamId: id, fromRunId: workerId, role: "worker", to: "owner_agent", text: "Which colour?" });
    const [entry] = openEntries();
    expect(entry.reason).toBe("teamQuestion");
    holdOpen.clear();
    await until(() => inbox.getDecision(entry.id)?.status === "closed", "the question to close");
    expect(inbox.getDecision(entry.id)).toMatchObject({ closedReason: "superseded" });
  });

  it("is superseded when its run is sent a message through the runner's own queue, and nothing else is", async () => {
    // Two workers at once, each with a question open; and a lone run's elsewhere.
    holdOpen.add("t1");
    holdOpen.add("t2");
    outcomes = [{ summary: JSON.stringify([{ task_description: "Scaffold index.html", files_hint: ["index.html"] }, { task_description: "Write styles.css", files_hint: ["styles.css"] }]) }];
    const id = await start("Build the site");
    await until(() => (team.getTeam(id)?.runs.filter((r) => r.role === "worker").length ?? 0) === 2, "both workers");
    const [asker, other] = team.getTeam(id)!.runs.filter((r) => r.role === "worker").map((r) => r.id);
    await team.sendTeamMessage({ teamId: id, fromRunId: asker, role: "worker", to: "owner_agent", text: "Stripe or PayPal?" });
    await team.sendTeamMessage({ teamId: id, fromRunId: other, role: "worker", to: "owner_agent", text: "Dark or light?" });
    const { runQuestionDecision } = await import("@/lib/coding-decision-state");
    const lone = inbox.openDecision(runQuestionDecision({ runId: "run-lone0001", projectId: null, text: "Which port?" }))!;
    const question = openEntries().find((e) => e.runId === asker)!;
    const otherQuestion = openEntries().find((e) => e.runId === other)!;
    expect([question.reason, otherQuestion.reason]).toEqual(["teamQuestion", "teamQuestion"]);

    // The message goes through coding-agent.ts itself, as the app's and the
    // assistant's do: the runner reads the two workers' records off its file.
    const agent = await vi.importActual<typeof import("@/lib/coding-agent")>("@/lib/coding-agent");
    fs.writeFileSync(path.join(root, "data", "coding-agent-runs.json"), JSON.stringify([asker, other].map((r) => runs.get(r))));
    await agent._resetCodingAgentStateForTests();
    expect(agent.queueRunMessage(asker, "Use Stripe.").delivery).toBe("next_start");

    expect(inbox.getDecision(question.id)).toMatchObject({ status: "closed", closedReason: "superseded" });
    expect(openEntries().map((e) => e.id).sort()).toEqual([otherQuestion.id, lone.id].sort());
    expect(team.getTeam(id)!.status).toBe("working");
  });

  it("stays open when a teammate messages the asking run: a sibling does not answer the owner's question", async () => {
    holdOpen.add("t1");
    holdOpen.add("t2");
    outcomes = [{ summary: JSON.stringify([{ task_description: "Scaffold index.html", files_hint: ["index.html"] }, { task_description: "Write styles.css", files_hint: ["styles.css"] }]) }];
    const id = await start("Build the site");
    await until(() => (team.getTeam(id)?.runs.filter((r) => r.role === "worker").length ?? 0) === 2, "both workers");
    const [asker, other] = team.getTeam(id)!.runs.filter((r) => r.role === "worker").map((r) => r.id);
    await team.sendTeamMessage({ teamId: id, fromRunId: asker, role: "worker", to: "owner_agent", text: "Stripe or PayPal?" });
    const [question] = openEntries();
    expect(question).toMatchObject({ reason: "teamQuestion", runId: asker });

    // The sibling's words go through the runner's own queue, as on a box.
    const agent = await vi.importActual<typeof import("@/lib/coding-agent")>("@/lib/coding-agent");
    fs.writeFileSync(path.join(root, "data", "coding-agent-runs.json"), JSON.stringify([asker, other].map((r) => runs.get(r))));
    await agent._resetCodingAgentStateForTests();
    runner.queueRunMessage.mockImplementation((...args: Parameters<typeof agent.queueRunMessage>) => agent.queueRunMessage(...args));
    const sent = await team.sendTeamMessage({ teamId: id, fromRunId: other, role: "worker", to: "sibling", toRunId: asker, text: "Checkout already uses Stripe." });
    expect(sent).toMatchObject({ to: "sibling", toRunId: asker });
    expect(agent.getRun(asker)?.messages?.map((m) => m.text)).toEqual([`[from worker ${other}] Checkout already uses Stripe.`]);

    expect(inbox.getDecision(question.id)).toMatchObject({ status: "open", closedReason: null });
    expect(ring.pushPendingAction.mock.calls.filter((c) => String((c as unknown[])[1]).includes(question.id))).toHaveLength(1);
  });
});

describe("a team picked back up after a restart", () => {
  it("goes back to work with nothing of it left in the inbox: its run's open question is superseded, another team's is not", async () => {
    const { createBoard, postTask, saveBoard } = await import("@/lib/coding-team-board");
    const { teamQuestionDecision } = await import("@/lib/coding-decision-state");
    // As the last web server left it: t1's worker (run-00000002) still at work
    // in its own scope, its question to the assistant open in the inbox.
    const board = createBoard({ goal: "Build the site", projectId: null, directory: DIR, source: "owner" }, { kind: "owner" });
    const t1 = postTask(board, { kind: "planner" }, { task_description: "Scaffold index.html", files_hint: ["index.html"] });
    board.status = "working";
    board.branch = `clawbox/${board.id}`;
    board.base = "master";
    Object.assign(t1, { status: "in_progress", attempts: 1, assigned_to: "run-00000002", worktree: `${DIR}/.clawbox/worktrees/t1-1`, branch: `clawbox/${board.id}-t1-1` });
    board.plannerRunId = "run-00000001";
    board.runs.push({ id: "run-00000001", role: "planner", taskId: null }, { id: "run-00000002", role: "worker", taskId: "t1" });
    saveBoard(board);
    teams.push(board.id);
    seq = 2;
    runs.set("run-00000001", { id: "run-00000001", status: "completed", summary: "[]", directory: DIR, team: { id: board.id, role: "planner" }, outcomeAt: 0 });
    runs.set("run-00000002", { id: "run-00000002", task: "Scaffold index.html", status: "running", summary: null, error: null, directory: t1.worktree, filesTouched: [], permissionDenials: 0, deniedActions: [], team: { id: board.id, role: "worker", taskId: "t1" }, outcomeAt: 1 });
    holdOpen.add("t1");
    const asked = inbox.openDecision(teamQuestionDecision({ teamId: board.id, projectId: null, runId: "run-00000002", taskId: "t1", text: "Stripe or PayPal?" }))!;
    const elsewhere = inbox.openDecision(teamQuestionDecision({ teamId: "team-zz99zz99", projectId: null, runId: "run-zz99zz99", taskId: "t1", text: "Dark or light?" }))!;

    expect(team.claimOrphanedTeams()).toEqual([board.id]);
    expect(await team.resumeOrphanedTeams()).toBe(1);
    // At once, while the team is still at work.
    expect(inbox.getDecision(asked.id)).toMatchObject({ status: "closed", closedReason: "superseded" });
    expect(team.getTeam(board.id)!.status).toBe("working");

    holdOpen.clear();
    const done = await finished(board.id);
    expect(done.status).toBe("done");
    // Its worker was taken back, never started again.
    expect(workersOf("t1")).toEqual([]);
    expect(openEntries().map((e) => e.id)).toEqual([elsewhere.id]);
  });
});

describe("a team picked back up after a restart, over alerts the owner's answer forgave", () => {
  it("starts its pending task's worker: the forgiven alerts stay out of its ceiling (TASK-3449)", async () => {
    const { createBoard, postTask, saveBoard } = await import("@/lib/coding-team-board");
    // As the last web server left it, after the owner's answer: back at work with
    // three counted alerts, all three forgiven, and t1 still to start.
    const board = createBoard({ goal: "Build the site", projectId: null, directory: DIR, source: "owner" }, { kind: "owner" });
    postTask(board, { kind: "planner" }, { task_description: "Scaffold index.html", files_hint: ["index.html"] });
    board.status = "working";
    board.branch = `clawbox/${board.id}`;
    board.base = "master";
    board.alerts = 3;
    board.forgivenAlerts = 3;
    board.plannerRunId = "run-00000001";
    board.runs.push({ id: "run-00000001", role: "planner", taskId: null });
    saveBoard(board);
    teams.push(board.id);
    seq = 1;
    runs.set("run-00000001", { id: "run-00000001", status: "completed", summary: "[]", directory: DIR, team: { id: board.id, role: "planner" }, outcomeAt: 0 });

    expect(team.claimOrphanedTeams()).toEqual([board.id]);
    expect(await team.resumeOrphanedTeams()).toBe(1);
    const done = await finished(board.id);
    expect(workersOf("t1")).toHaveLength(1);
    expect(done.status).toBe("done");
    expect(done.tasks[0]).toMatchObject({ task_id: "t1", status: "complete" });
  });
});

describe("what opens nothing", () => {
  it("a team the owner stopped: its open entries are superseded, and its ending opens none — rejected task and all", async () => {
    // t1 is rejected for good while t2's worker is still going; then the owner stops the team.
    holdOpen.add("t2");
    outcomes = [{ summary: JSON.stringify([{ task_description: "Scaffold index.html", files_hint: ["index.html"] }, { task_description: "Write styles.css", files_hint: ["styles.css"] }]) }];
    reviews = [REJECT, REJECT];
    const id = await start("Build the site");
    await until(() => team.getTeam(id)?.tasks.find((t) => t.task_id === "t1")?.status === "rejected", "t1 rejected for good");
    const t2Worker = team.getTeam(id)!.runs.find((r) => r.role === "worker" && r.taskId === "t2")!.id;
    gateway.gatewayWsChatSendMain.mockRejectedValueOnce(new Error("the chat did not take it"));
    await team.sendTeamMessage({ teamId: id, fromRunId: t2Worker, role: "worker", to: "owner_agent", text: "Dark or light?" });
    const [question] = openEntries();
    expect(question.reason).toBe("teamQuestion");

    team.stopTeam(id);
    expect(inbox.getDecision(question.id)).toMatchObject({ status: "closed", closedReason: "superseded" });
    const stopped = await finished(id);
    expect(stopped.status).toBe("stopped");
    expect(stopped.tasks[0].status).toBe("rejected");
    await sleep(50);
    expect(openEntries()).toEqual([]);
  });

  it("a team that waits on nothing: no entry, and the one team notice as before", async () => {
    outcomes = [{ summary: PLAN }];
    const id = await start("Build the site");
    const done = await finished(id);
    expect(done.status).toBe("done");
    expect(done.pr).toBeNull();
    await vi.waitFor(() => expect(notify.announceCodingTeam).toHaveBeenCalledTimes(1));
    expect(inbox.listDecisions({ status: "all" })).toEqual([]);
    expect(ring.pushPendingAction).not.toHaveBeenCalled();
    expect(done.tasks.every((t) => t.ownerReoffers === undefined)).toBe(true);
  });
});

describe("a plan run as one ordinary run", () => {
  const unlanded = () => [
    { summary: JSON.stringify([{ task_description: "Add a pagination helper", files_hint: ["src/paginate.js"] }]) },
    {
      summary: "Added the pagination helper.",
      worktree: { path: `${DIR}/.clawbox/worktrees/run-00000002`, branch: "clawbox/run-00000002", base: "main", project: DIR, removed: true, branchRemoved: false, result: { kind: "unmerged", reason: "dirty", detail: "the project folder has uncommitted changes of its own", base: null, commit: null } },
    },
  ];

  it("whose work did not land: one entry that says where the work is, with nothing to press but leave", async () => {
    outcomes = unlanded();
    const id = await start("Add a pagination helper");
    const done = await finished(id, 1);
    expect(done).toMatchObject({ singleRun: true, status: "failed", unlanded: { branch: "clawbox/run-00000002" } });
    expect(openEntries()).toHaveLength(1);
    const [entry] = openEntries();
    expect(entry).toMatchObject({ kind: "merge", reason: "teamUnlanded", teamId: id, runId: "run-00000002", params: { branch: "clawbox/run-00000002" } });
    expect(entry.ask).toContain("branch clawbox/run-00000002");
    expect(entry.choices.map((c) => c.id)).toEqual(["leave"]);
  });

  it("whose run already waits in the inbox: no second entry for the same wait", async () => {
    const { deliverableDecision } = await import("@/lib/coding-decision-state");
    const own = inbox.openDecision(deliverableDecision({ runId: "run-00000002", projectId: null, attempts: 2 }))!;
    outcomes = unlanded();
    const id = await start("Add a pagination helper");
    const done = await finished(id);
    expect(done.unlanded).toMatchObject({ branch: "clawbox/run-00000002" });
    await sleep(50);
    expect(openEntries().map((e) => e.id)).toEqual([own.id]);
  });
});
