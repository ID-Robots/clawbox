/**
 * Work an EC2 instance keeps because it could not be brought back, fetched by
 * the box itself (TASK-3900, src/lib/coding-team.ts fetchKeptWork).
 *
 * The team, the remote runner, the EC2 driver, the ledger and git are the real
 * ones. Two things stand in: AWS is a small in-memory EC2 (nothing reaches
 * AWS), and "ssh" runs the box's own remote scripts in a local `sh` whose HOME
 * is the instance's disk.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { saveEnv } from "@/tests/helpers/env";

vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });

const BOX = "dev_0123456789abcdef";
const MACHINE = { id: "m-cloud001", name: "cloud" };
const MIN = 60_000;
const HOUR = 60 * MIN;

interface FakeInstance { InstanceId: string; InstanceType: string; State: { Name: string }; Tags: { Key: string; Value: string }[]; PublicIpAddress: string; LaunchTime: Date }
const aws = vi.hoisted(() => ({ instances: [] as FakeInstance[], calls: [] as string[], next: 0, offline: false, onStartDescribe: null as (() => Promise<unknown>) | null }));
vi.mock("@aws-sdk/client-ec2", () => {
  const command = (op: string) => class { readonly op = op; constructor(readonly input: Record<string, unknown>) {} };
  class EC2Client {
    async send({ op, input }: { op: string; input: { InstanceIds?: string[]; InstanceType?: string; TagSpecifications?: { Tags: FakeInstance["Tags"] }[] } }) {
      if (aws.offline) throw Object.assign(new Error("offline"), { code: "ENOTFOUND" });
      if (op !== "DescribeInstances") aws.calls.push(op);
      const named = aws.instances.filter((i) => !input.InstanceIds || input.InstanceIds.includes(i.InstanceId));
      // By name: the look right before a Start, Stop or Terminate. One shot, of a stopped one.
      if (op === "DescribeInstances" && input.InstanceIds && named[0]?.State.Name === "stopped") {
        const hook = aws.onStartDescribe;
        aws.onStartDescribe = null;
        await hook?.();
      }
      if (op === "DescribeInstances") return { Reservations: [{ Instances: named.map((i) => ({ ...i, State: { ...i.State } })) }] };
      if (op === "DescribeImages") return { Images: [{ RootDeviceName: "/dev/sda1" }] };
      if (op === "RunInstances") {
        const n = aws.next++;
        const made = { InstanceId: `i-0123456789abcd${(0xe00 + n).toString(16)}`, InstanceType: input.InstanceType!, State: { Name: "running" }, Tags: input.TagSpecifications![0].Tags, PublicIpAddress: `203.0.113.${10 + n}`, LaunchTime: new Date() };
        aws.instances.push(made);
        return { Instances: [made] };
      }
      for (const i of named) i.State.Name = { StartInstances: "running", StopInstances: "stopped", TerminateInstances: "terminated" }[op]!;
      return {};
    }
    destroy() {}
  }
  return {
    EC2Client,
    ...Object.fromEntries(["DescribeInstances", "RunInstances", "StartInstances", "StopInstances", "TerminateInstances", "DescribeImages", "DescribeLaunchTemplateVersions"].map((op) => [`${op}Command`, command(op)])),
  };
});

/** The way to the instance: which remote script runs (clone, harvest, wipe), what a script does instead of running, and what each one saw. */
const ssh = vi.hoisted(() => ({ home: "", ran: [] as string[], instead: null as ((script: string) => string | "hang" | null) | null, before: null as ((script: string) => void) | null }));
const owner = { machinesOn: true, announceKeptWork: vi.fn(async (_notice: Record<string, unknown>) => undefined) };

/** Registered again at every start of the server: a mocked module is then built anew, like the rest of it. */
function mockModules() {
  vi.doMock("@/lib/coding-machines", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@/lib/coding-machines")>()),
    sshReachable: async () => null,
    sshCommand: async (_target: unknown, argv: string[]) => {
      const script = argv[3].replace("clawbox-", "");
      ssh.ran.push(script);
      ssh.before?.(script);
      const instead = ssh.instead?.(script) ?? null;
      if (instead === "hang") await new Promise(() => {});
      const [bin, ...rest] = instead ? ["sh", "-c", instead] : argv;
      return { bin, argv: rest, env: { PATH: process.env.PATH, HOME: ssh.home }, cleanup: () => {} };
    },
  }));
  vi.doMock("@/lib/project-secrets", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@/lib/project-secrets")>()),
    readDeviceSecret: async ({ name }: { name: string }) => (name.includes("_AWS_") ? { found: true, value: "EXAMPLE" } : { found: false, reason: "missing" }),
    setDeviceSecret: async () => undefined,
  }));
  vi.doMock("@/lib/portal-heartbeat", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/portal-heartbeat")>()), getOrCreateDeviceId: async () => BOX }));
  vi.doMock("@/lib/coding-agent", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/coding-agent")>()), getMachinesEnabled: async () => owner.machinesOn, liveRunMachineIds: () => new Set<string>() }));
  vi.doMock("@/lib/coding-agent-notify", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/coding-agent-notify")>()), announceKeptWork: owner.announceKeptWork, announceCloudBudget: async () => true }));
}

let root: string;
let project: string;
let restore: () => void;
let clock: number;
let teamId: string;
/** What the worker's folder name got added, where a folder kept by an earlier team has the usual one. */
let own: string;
let team: typeof import("@/lib/coding-team");
let ec2: typeof import("@/lib/coding-machines-ec2");
let budget: typeof import("@/lib/coding-machines-budget");

const git = (dir: string, ...args: string[]) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();
const branch = (suffix = "") => `clawbox/${teamId}-t1-1${suffix}`;
/** A branch's commit subjects, newest first; null when there is no such branch. */
const subjects = (name: string) => {
  try {
    return git(project, "log", "--format=%s", name, "--").split("\n");
  } catch {
    return null;
  }
};
const workspace = () => path.join(ssh.home, "clawbox-work", `${teamId}-t1-1${own}`);
const kept = () => JSON.parse(fs.readFileSync(path.join(root, "data", "coding-machines-kept.json"), "utf8")).kept as Record<string, unknown>[];
const held = () => JSON.parse(fs.readFileSync(path.join(root, "data", "coding-machines-holds.json"), "utf8")).holds as Record<string, unknown>[];
const notes = () => team.getTeam(teamId)!.log.filter((e) => e.type === "note").map((e) => e.message);
const started = () => aws.calls.filter((op) => op === "StartInstances").length;

async function load() {
  vi.resetModules();
  mockModules();
  budget = await import("@/lib/coding-machines-budget");
  ec2 = await import("@/lib/coding-machines-ec2");
  ec2._setEc2TimingForTests({ pollMs: 1, bootWaitMs: 200, sshWaitMs: 200, stoppingWaitMs: 200 });
  team = await import("@/lib/coding-team");
}

/** The web server restarts: every map in memory is gone; the files, the repository and AWS are not. */
async function restart() {
  (globalThis as unknown as Record<symbol, Map<string, unknown> | undefined>)[Symbol.for("clawbox.process-store")]?.clear();
  await load();
}

/** What the timer does (src/instrumentation.ts), `later` after the last time. */
async function pass(later = 0) {
  clock += later;
  await ec2.sweepEc2Machines();
  await team.fetchKeptWork();
}

/**
 * A worker of a team, now closed, made a commit and left a file uncommitted on
 * the instance, whose connection was gone when the work was to come home: the
 * instance keeps it, and the worktree is removed as after any run.
 */
beforeEach(async ({ task }) => {
  restore = saveEnv("CLAWBOX_ROOT");
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "clawbox-kept-")));
  process.env.CLAWBOX_ROOT = root;
  project = path.join(root, "site");
  ssh.home = path.join(root, "instance");
  for (const dir of [path.join(root, "data"), project, ssh.home]) fs.mkdirSync(dir, { recursive: true });
  Object.assign(aws, { instances: [], calls: [], next: 0, offline: false, onStartDescribe: null });
  Object.assign(ssh, { ran: [], instead: null, before: null });
  owner.machinesOn = true;
  owner.announceKeptWork.mockClear();
  clock = 0;
  const real = Date.now;
  vi.spyOn(Date, "now").mockImplementation(() => real() + clock);
  for (const level of ["info", "warn"] as const) vi.spyOn(console, level).mockImplementation(() => {});
  fs.writeFileSync(path.join(root, "data", "coding-machines.json"), JSON.stringify({
    version: 1,
    machines: [{ ...MACHINE, kind: "ec2", user: "ubuntu", createdAt: 1, region: "eu-central-1", instanceTypes: ["t3.large"], ami: "ami-0123456789abcdef0", volumeGb: 30, idleMinutes: 20, ttlHours: 8 }],
  }));
  git(project, "init", "-q", "-b", "main");
  git(project, "config", "user.name", "Example");
  git(project, "config", "user.email", "dev@example.com");
  git(project, "commit", "-q", "--allow-empty", "-m", "first");
  await restart();

  const boards = await import("@/lib/coding-team-board");
  const trees = await import("@/lib/coding-team-worktree");
  const remote = await import("@/lib/coding-machines-remote");
  const board = boards.createBoard({ goal: "Build it", projectId: null, directory: project, source: "owner" }, { kind: "owner" });
  teamId = board.id;
  board.branch = `clawbox/${teamId}`;
  git(project, "branch", board.branch);
  boards.postTask(board, { kind: "planner" }, { task_description: "Write the page" });
  Object.assign(board.tasks[0], { attempts: 1, branch: branch() });
  board.status = "failed";
  boards.saveBoard(board);
  own = task.name.includes("the folder's name was taken") ? teamId.replace("team", "") : "";
  if (own) fs.mkdirSync(path.join(project, ".clawbox", "worktrees", "t1-1"), { recursive: true });
  const made = await trees.addWorkerWorktree(project, teamId, "t1", 1);
  if (!made.ok) throw new Error(made.detail);
  expect(await remote.sendCheckout({ machine: MACHINE, teamId, checkout: made })).toMatchObject({ ok: true });
  const there = path.join(workspace(), "repo");
  fs.writeFileSync(path.join(there, "index.html"), "<h1>page</h1>");
  git(there, "add", "-A");
  git(there, "-c", "user.name=Example", "-c", "user.email=dev@example.com", "commit", "-q", "-m", "the page");
  fs.writeFileSync(path.join(there, "left.txt"), "not committed");
  ssh.instead = () => "exit 255";
  expect(await remote.closeCheckout({ machine: MACHINE, teamId, checkout: made, bringBack: true, message: "leftovers" })).toMatchObject({ reached: false, detail: expect.stringContaining("kept: work not brought back") });
  await trees.removeWorktree(project, made.path);
  ssh.instead = null;
  ssh.ran = [];
  aws.calls = [];
});

afterEach(() => {
  vi.restoreAllMocks();
  restore();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

describe("work kept on an EC2 instance", () => {
  it("is fetched by the box itself: the same instance started again, its commits brought home, and only then wiped and let go", async () => {
    // Before its first pause is over, nothing.
    await pass();
    expect(aws.calls).toEqual([]);
    // What is true at the moment the workspace there goes.
    const atWipe: unknown[] = [];
    ssh.before = (script) => {
      if (script === "wipe") atWipe.push({ home: subjects(branch()), held: held().length, calls: [...aws.calls] });
    };
    // Idle by then: stopped by the sweep, and started again for the fetch.
    await pass(25 * MIN);
    // The run's own commit and its leftovers, on top of what was sent.
    const home = ["Coding agent: work left uncommitted on a coding machine", "the page", "first"];
    expect(atWipe).toEqual([{ home, held: 1, calls: ["StopInstances", "StartInstances"] }]);
    expect(git(project, "show", `${branch()}:left.txt`)).toBe("not committed");
    expect(fs.existsSync(workspace())).toBe(false);
    expect(kept()).toEqual([]);
    expect(held()).toEqual([]);
    expect(notes().at(-1)).toContain(`2 commits on ${branch()}`);
    expect(owner.announceKeptWork).not.toHaveBeenCalled();
    // Let go: the usual rules end it now, and nothing goes back to it.
    await pass(9 * HOUR);
    expect(aws.calls).toEqual(["StopInstances", "StartInstances", "TerminateInstances"]);
    expect(ssh.ran).toEqual(["harvest", "wipe"]);
  });

  it("comes home the same when the folder's name was taken by an earlier team's kept one", async () => {
    await pass(25 * MIN);
    expect(git(project, "show", `${branch()}:left.txt`)).toBe("not committed");
    expect(fs.existsSync(workspace())).toBe(false);
    expect(kept()).toEqual([]);
  });

  it("of a team closed long ago is found again by a restarted server, also from a list written before tries were counted", async () => {
    const file = path.join(root, "data", "coding-machines-kept.json");
    const [{ holder, machineId, instanceId }] = kept();
    fs.writeFileSync(file, JSON.stringify({ version: 1, kept: [{ holder, machineId, instanceId }] }));
    // It worked in a copy of the project, gone since.
    const board = path.join(root, "data", "coding-team", `${teamId}.json`);
    fs.writeFileSync(board, JSON.stringify({ ...JSON.parse(fs.readFileSync(board, "utf8")), directory: path.join(project, ".clawbox", "worktrees", teamId), copyOf: project }));
    await restart();
    // Past its lifetime: stopped, never terminated, while it keeps the work.
    clock += 3 * 24 * HOUR;
    await pass();
    expect(aws.calls).toEqual(["StopInstances", "StartInstances"]);
    expect(subjects(branch())?.[1]).toBe("the page");
    expect(kept()).toEqual([]);
    expect(team.getTeam(teamId)?.status).toBe("failed");
  });

  it("is found again by a server that restarts in the middle of a fetch: the try is counted, and the next one brings the work home", async () => {
    ssh.instead = (script) => (script === "harvest" ? "hang" : null);
    clock += 25 * MIN;
    await ec2.sweepEc2Machines();
    void team.fetchKeptWork();
    await vi.waitFor(() => expect(ssh.ran).toEqual(["harvest"]), { timeout: 30_000 });
    expect(kept()).toEqual([expect.objectContaining({ tries: 1 })]);
    ssh.instead = null;
    await restart();
    // Not at once: its next try has its own pause.
    await pass();
    expect(ssh.ran).toEqual(["harvest"]);
    await pass(30 * MIN);
    expect(subjects(branch())?.[1]).toBe("the page");
    expect(kept()).toEqual([]);
    expect(aws.calls).not.toContain("TerminateInstances");
    expect(aws.instances).toHaveLength(1);
  });

  it("whose commits are on the box already is let go without a second copy, on whatever branch they are", async () => {
    // They came home in a fetch the server died in, before the list said so.
    git(project, "fetch", "-q", path.join(workspace(), "repo"), `HEAD:refs/heads/${branch()}`);
    fs.rmSync(path.join(workspace(), "repo", "left.txt"));
    // The owner went on from there.
    const tree = git(project, "rev-parse", `${branch()}^{tree}`);
    git(project, "branch", "-f", branch(), git(project, "commit-tree", tree, "-p", branch(), "-m", "the owner's"));
    await pass(25 * MIN);
    expect(subjects(branch())).toEqual(["the owner's", "the page", "first"]);
    expect(subjects(branch("-kept"))).toBeNull();
    expect(fs.existsSync(workspace())).toBe(false);
    expect(kept()).toEqual([]);
    expect(notes().at(-1)).toContain("has all of its commits already");
  });

  it("goes beside a branch that went another way since: neither side is lost", async () => {
    const tree = git(project, "rev-parse", `${branch()}^{tree}`);
    git(project, "branch", "-f", branch(), git(project, "commit-tree", tree, "-p", branch(), "-m", "the owner's"));
    await pass(25 * MIN);
    expect(subjects(branch())).toEqual(["the owner's", "first"]);
    expect(subjects(branch("-kept"))?.slice(1)).toEqual(["the page", "first"]);
    expect(kept()).toEqual([]);
    expect(notes().at(-1)).toContain(`2 commits on ${branch("-kept")}`);
  });

  it("comes home also when the owner went on from the attempt's branch and merged that into the team's: a commit the instance never had", async () => {
    const tree = git(project, "rev-parse", `${branch()}^{tree}`);
    git(project, "branch", "-f", branch(), git(project, "commit-tree", tree, "-p", branch(), "-m", "the owner's"));
    git(project, "branch", "-f", `clawbox/${teamId}`, branch());
    await pass(25 * MIN);
    expect(subjects(branch())).toEqual(["the owner's", "first"]);
    expect(subjects(branch("-kept"))?.slice(1)).toEqual(["the page", "first"]);
    expect(kept()).toEqual([]);
    expect(notes().at(-1)).toContain(`2 commits on ${branch("-kept")}`);
  });

  it("is not given up while the box is offline: that is no try, however long it lasts", async () => {
    aws.offline = true;
    for (let i = 0; i < 12; i++) await pass(9 * HOUR);
    expect(kept()[0]).not.toHaveProperty("tries");
    expect(kept()[0]).not.toHaveProperty("told");
    // Not at every pass: its pause holds.
    expect(kept()[0].nextAt).toBeGreaterThan(Date.now() + 3 * MIN);
    expect(owner.announceKeptWork).not.toHaveBeenCalled();
    aws.offline = false;
    await pass(9 * HOUR);
    expect(subjects(branch())?.[1]).toBe("the page");
    expect(kept()).toEqual([]);
  });

  it("that cannot be fetched is tried a bounded number of times, with growing pauses; then the owner is told once and all of it stays", async () => {
    ssh.instead = (script) => (script === "harvest" ? "exit 4" : null);
    const at: number[] = [];
    ssh.before = () => at.push(clock);
    // Three days, a pass an hour, through a restart.
    for (let i = 0; i < 72; i++) {
      await pass(HOUR);
      if (i === 10) await restart();
    }
    expect(ssh.ran).toEqual(Array(5).fill("harvest"));
    const pauses = at.slice(1).map((t, i) => t - at[i]);
    expect(pauses).toEqual([...pauses].sort((a, b) => a - b));
    expect(new Set(pauses).size).toBe(4);
    expect(owner.announceKeptWork.mock.calls).toEqual([[{ kind: "failed", teamId, taskId: "t1", machine: "cloud" }]]);
    expect(notes().filter((n) => n.includes("could not be fetched"))).toHaveLength(1);
    // As it was: stopped, its work on it, and no other holder's.
    expect(aws.calls).not.toContain("TerminateInstances");
    expect(aws.calls).not.toContain("RunInstances");
    expect(aws.instances.map((i) => i.State.Name)).toEqual(["stopped"]);
    expect(fs.existsSync(path.join(workspace(), "repo", "left.txt"))).toBe(true);
    expect(kept()).toEqual([expect.objectContaining({ tries: 5, told: "failed" })]);
    // Still only the owner's to discard.
    expect(ec2.ec2KeepsWork(MACHINE.id)).toBe(true);
  });

  it("waits while the cloud budget is spent: nothing is started, that is said once and is no try; it comes home once there is budget again", async () => {
    await budget.setCloudBudgetConfig({ capEur: 0 });
    for (let i = 0; i < 4; i++) {
      await pass(9 * HOUR);
      if (i === 1) await restart();
    }
    expect(started()).toBe(0);
    expect(ssh.ran).toEqual([]);
    expect(owner.announceKeptWork.mock.calls).toEqual([[{ kind: "budget", tasks: 1 }]]);
    expect(notes().filter((n) => n.includes("no cloud budget left"))).toHaveLength(1);
    expect(aws.instances.map((i) => i.State.Name)).toEqual(["stopped"]);
    expect(kept()[0]).not.toHaveProperty("tries");
    expect(fs.existsSync(path.join(workspace(), "repo", "left.txt"))).toBe(true);
    await budget.setCloudBudgetConfig({ capEur: 200 });
    await pass(3 * MIN);
    expect(started()).toBe(1);
    expect(subjects(branch())?.[1]).toBe("the page");
    expect(kept()).toEqual([]);
    expect(owner.announceKeptWork).toHaveBeenCalledTimes(1);
  });

  it("is not started, and it is no try, when the budget runs out or the switch goes off after the pass looked", async () => {
    aws.onStartDescribe = async () => (owner.machinesOn = false);
    await pass(25 * MIN);
    expect(owner.machinesOn).toBe(false);
    expect(started()).toBe(0);
    expect(kept()[0]).not.toHaveProperty("tries");
    owner.machinesOn = true;
    aws.onStartDescribe = () => budget.setCloudBudgetConfig({ capEur: 0 });
    await pass(3 * MIN);
    expect(aws.onStartDescribe).toBeNull();
    expect(started()).toBe(0);
    expect(kept()[0]).not.toHaveProperty("tries");
    expect(owner.announceKeptWork).not.toHaveBeenCalled();
    // The next pass says so.
    await pass(3 * MIN);
    expect(owner.announceKeptWork.mock.calls).toEqual([[{ kind: "budget", tasks: 1 }]]);
  });

  it("waits while Remote machines are off: nothing is started and nothing is said; it comes home once they are on", async () => {
    owner.machinesOn = false;
    for (let i = 0; i < 4; i++) await pass(9 * HOUR);
    expect(started()).toBe(0);
    expect(ssh.ran).toEqual([]);
    expect(owner.announceKeptWork).not.toHaveBeenCalled();
    expect(aws.instances.map((i) => i.State.Name)).toEqual(["stopped"]);
    expect(kept()[0]).not.toHaveProperty("tries");
    owner.machinesOn = true;
    await pass(3 * MIN);
    expect(subjects(branch())?.[1]).toBe("the page");
  });

  it("starts nothing for a project that is no longer on the box, and leaves a machine in use to its run", async () => {
    // Another run has the machine: not a try.
    const machines = await import("@/lib/coding-machines");
    expect(await machines.acquireMachine(MACHINE.id, "run-b")).toMatchObject({ ok: true });
    aws.calls = [];
    await pass(25 * MIN);
    expect(kept()[0]).not.toHaveProperty("tries");
    await machines.releaseMachine(MACHINE.id, "run-b");
    fs.rmSync(project, { recursive: true });
    for (let i = 0; i < 10; i++) await pass(9 * HOUR);
    expect(ssh.ran).toEqual([]);
    expect(started()).toBe(0);
    expect(owner.announceKeptWork).toHaveBeenCalledTimes(1);
    expect(kept()).toHaveLength(1);
  });
});
