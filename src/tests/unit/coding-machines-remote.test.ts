/**
 * Remote execution (TASK-3655, src/lib/coding-machines-remote.ts): the
 * checkout sent to a machine and closed after its run, and the spawn seam in
 * src/lib/coding-agent.ts that runs a team's run placed on a machine through
 * ssh. child_process is mocked — no host is reached — except where a case
 * runs the remote bootstrap itself in a local `sh` to show what it does with
 * the env block.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "events";
import fs from "fs";
import os from "os";
import path from "path";
import { saveEnv } from "@/tests/helpers/env";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const spawnMock = vi.hoisted(() => vi.fn());
vi.mock("child_process", async (importOriginal) => ({ ...(await importOriginal<typeof import("child_process")>()), spawn: spawnMock }));

const MACHINE = { id: "m-build001", name: "build-pc" };
const TARGET = { machineId: MACHINE.id, name: MACHINE.name, host: "203.0.113.7", port: 22, user: "dev", hostKey: "203.0.113.7 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExampleOnly" };
const machines = vi.hoisted(() => ({
  acquireMachine: vi.fn(),
  releaseMachine: vi.fn(),
  getMachine: vi.fn(),
  sshCommand: vi.fn(),
  listMachines: vi.fn(async () => []),
}));
vi.mock("@/lib/coding-machines", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/coding-machines")>()), ...machines }));
/** Whether an EC2 instance keeps a workspace's work (an SSH host's never is one), and whether one is still held for it, as the box wrote it before a restart. */
const ec2 = vi.hoisted(() => ({
  ec2KeepWork: vi.fn<(machineId: string, holder: string, keep: boolean) => boolean>(() => false),
  ec2Holds: vi.fn<(machineId: string, holder: string) => boolean>(() => false),
}));
vi.mock("@/lib/coding-machines-ec2", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/coding-machines-ec2")>()), ...ec2 }));
const BOX = { name: "ClawBox Coding Agent", email: "coding-agent@example.com" };
vi.mock("@/lib/coding-git-identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/coding-git-identity")>()),
  resolveCodingGitIdentity: vi.fn(async () => ({ ok: true as const, identity: { ...BOX, source: "placeholder" as const } })),
}));
// The run's own copy, its HEAD and its icon are git or upstream calls through
// the mocked spawn: answered here, so the spawn under test is the only one.
vi.mock("@/lib/coding-run-worktree", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/coding-run-worktree")>()),
  addRunWorktree: vi.fn(async () => ({ ok: false as const, reason: "no_repository" as const, detail: "Not a git repository yet." })),
}));
vi.mock("@/lib/coding-git", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/coding-git")>()), headCommitShort: vi.fn(async () => null) }));
vi.mock("@/lib/project-icon", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/project-icon")>()), ensureProjectIcon: vi.fn(async () => ({ icon: "skipped", favicon: false })) }));
vi.mock("@/lib/coding-agent-notify", () => ({ announceCodingAgent: vi.fn(async () => undefined) }));

/** What one spawned process was, and what it was given on stdin. */
interface Spawned { bin: string; argv: string[]; env: Record<string, string>; stdin: string[]; stdinFile: string | null }
let spawned: Spawned[];
/** How each kind of process answers: an exit code, its stdout, bytes for a stdout FILE, stderr for a log fd. */
type Answer = { code: number | null; stdout?: string; toFile?: string; stderrToFd?: string; never?: boolean };
let answer: (s: Spawned) => Answer;

/** The ssh script a call ran, by the name its `sh -c` was given. */
const scriptOf = (s: Spawned) => /clawbox-(clone|run|harvest|wipe)/.exec(s.argv[s.argv.length - 1] ?? "")?.[1] ?? null;
const sshCalls = (kind?: string) => spawned.filter((s) => s.argv.includes("--") && s.argv.some((a) => a.includes("203.0.113.7")) && (!kind || scriptOf(s) === kind));
const gitCalls = () => spawned.filter((s) => path.basename(s.bin) === "git").map((s) => s.argv);

function fakeSpawn(bin: string, argv: string[], opts: { env?: Record<string, string>; stdio?: unknown[] }): EventEmitter {
  const stdio = opts.stdio ?? [];
  const s: Spawned = { bin, argv, env: { ...(opts.env ?? {}) }, stdin: [], stdinFile: null };
  // A file on stdin is read now: the caller closes its copy once spawn returns.
  if (typeof stdio[0] === "number") s.stdinFile = fs.readFileSync(stdio[0] as number, "utf8");
  spawned.push(s);
  const a = answer(s);
  if (a.toFile !== undefined && typeof stdio[1] === "number") fs.writeSync(stdio[1] as number, a.toFile);
  if (a.stderrToFd !== undefined && typeof stdio[2] === "number") fs.writeSync(stdio[2] as number, a.stderrToFd);
  const stream = () => Object.assign(new EventEmitter(), { setEncoding: () => {} });
  const child = Object.assign(new EventEmitter(), {
    stdout: stream(),
    stderr: stream(),
    stdin: Object.assign(new EventEmitter(), { write: (t: string) => { s.stdin.push(String(t)); return true; }, end: (t?: string) => { if (t) s.stdin.push(String(t)); } }),
    kill: () => true,
    pid: 2_000_000 + spawned.length,
  });
  if (!a.never) {
    setImmediate(() => {
      child.emit("spawn");
      if (a.stdout) child.stdout.emit("data", Buffer.from(a.stdout));
      child.emit("exit", a.code, null);
      child.emit("close", a.code, null);
    });
  }
  return child;
}

let base: string;
let restore: () => void;

beforeEach(() => {
  restore = saveEnv("HOME", "CLAWBOX_ROOT", "XDG_RUNTIME_DIR", "CLAWBOX_AI_PROXY_URL");
  base = fs.mkdtempSync(path.join(os.tmpdir(), "coding-remote-"));
  process.env.HOME = path.join(base, "home");
  process.env.CLAWBOX_ROOT = path.join(base, "home", "clawbox");
  // No user bus: the run spawns without a scope of its own, as on a box without one.
  process.env.XDG_RUNTIME_DIR = path.join(base, "no-runtime");
  delete process.env.CLAWBOX_AI_PROXY_URL;
  fs.mkdirSync(path.join(process.env.CLAWBOX_ROOT, "data"), { recursive: true });
  spawned = [];
  answer = () => ({ code: 0 });
  spawnMock.mockReset();
  spawnMock.mockImplementation(fakeSpawn);
  machines.acquireMachine.mockReset().mockResolvedValue({ ok: true, target: TARGET });
  machines.releaseMachine.mockReset().mockResolvedValue(true);
  ec2.ec2KeepWork.mockReset().mockReturnValue(false);
  ec2.ec2Holds.mockReset().mockReturnValue(false);
  machines.getMachine.mockReset().mockResolvedValue({ ...TARGET, id: MACHINE.id, kind: "ssh", createdAt: 1, fingerprint: `SHA256:${"a".repeat(43)}` });
  machines.sshCommand.mockReset().mockImplementation(async (_t: unknown, remoteArgv: string[]) => {
    const { shellQuote } = await vi.importActual<typeof import("@/lib/coding-machines")>("@/lib/coding-machines");
    return { bin: "ssh", argv: ["-F", "/dev/null", "-o", "BatchMode=yes", "-p", "22", "-l", "dev", "--", "203.0.113.7", remoteArgv.map(shellQuote).join(" ")], env: { PATH: "/usr/bin:/bin", HOME: "/home/clawbox", LC_ALL: "C" }, cleanup: vi.fn() };
  });
  // A fresh remote state per case (it lives in the process store, like the live runs).
  (globalThis as unknown as Record<symbol, Map<string, unknown> | undefined>)[Symbol.for("clawbox.process-store")]?.delete("coding-machines-remote");
  vi.resetModules();
});

afterEach(() => {
  restore();
  fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

/** A worker's worktree folder on disk, as the team makes it. */
function worktree(name = "t1-1"): { path: string; branch: string } {
  const dir = path.join(base, "project", ".clawbox", "worktrees", name);
  fs.mkdirSync(dir, { recursive: true });
  return { path: dir, branch: `clawbox/team-abcdefgh-${name}` };
}

describe("sending a checkout", () => {
  it("acquires the machine as its workspace's holder, bundles the branch, sends it on ssh's stdin and clones it there", async () => {
    const remote = await import("@/lib/coding-machines-remote");
    const wt = worktree();
    answer = (s) => {
      if (path.basename(s.bin) === "git") {
        const at = s.argv.indexOf("create");
        if (at > 0) fs.writeFileSync(s.argv[at + 1], "BUNDLE-OUT");
        return { code: 0 };
      }
      return { code: 0, stdout: "CBM:sent\n" };
    };
    const sent = await remote.sendCheckout({ machine: MACHINE, teamId: "team-abcdefgh", checkout: wt });
    expect(sent).toEqual({ ok: true, name: "team-abcdefgh-t1-1" });
    expect(machines.acquireMachine).toHaveBeenCalledWith(MACHINE.id, "coding-team:team-abcdefgh-t1-1");
    const bundle = gitCalls()[0];
    expect(bundle.slice(0, 4)).toEqual(["-C", wt.path, "bundle", "create"]);
    expect(bundle[5]).toBe("refs/heads/clawbox/team-abcdefgh-t1-1");
    const clone = sshCalls("clone");
    expect(clone).toHaveLength(1);
    expect(clone[0].stdinFile).toBe("BUNDLE-OUT");
    expect(clone[0].argv[clone[0].argv.length - 1]).toContain("team-abcdefgh-t1-1 clawbox/team-abcdefgh-t1-1");
    // Nothing left beside the worktree, and the machine stays held for the run.
    expect(fs.readdirSync(path.dirname(wt.path)).filter((f) => f.endsWith(".bundle"))).toEqual([]);
    expect(machines.releaseMachine).not.toHaveBeenCalled();
  });

  it("wipes and releases a machine that did not take the branch, and says why the run goes to the box", async () => {
    const remote = await import("@/lib/coding-machines-remote");
    answer = (s) => (path.basename(s.bin) === "git" ? (fs.writeFileSync(s.argv[s.argv.indexOf("create") + 1], "B"), { code: 0 }) : scriptOf(s) === "clone" ? { code: 255 } : { code: 0, stdout: "CBM:wiped\n" });
    const sent = await remote.sendCheckout({ machine: MACHINE, teamId: "team-abcdefgh", checkout: worktree() });
    expect(sent).toMatchObject({ ok: false, note: "machine_lost" });
    expect(sshCalls("wipe")).toHaveLength(1);
    expect(machines.releaseMachine).toHaveBeenCalledWith(MACHINE.id, "coding-team:team-abcdefgh-t1-1");
  });

  it("asks once more right before the branch leaves the box: no longer allowed, nothing is sent and the machine is released", async () => {
    const remote = await import("@/lib/coding-machines-remote");
    answer = (s) => (path.basename(s.bin) === "git" ? (fs.writeFileSync(s.argv[s.argv.indexOf("create") + 1], "B"), { code: 0 }) : { code: 0, stdout: "CBM:wiped\n" });
    const mayLeave = vi.fn(async () => {
      // After the acquire, which may have taken minutes.
      expect(machines.acquireMachine).toHaveBeenCalledTimes(1);
      return false;
    });
    expect(await remote.sendCheckout({ machine: MACHINE, teamId: "team-abcdefgh", checkout: worktree() }, mayLeave)).toMatchObject({ ok: false, note: "not_remote_capable" });
    expect(mayLeave).toHaveBeenCalledTimes(1);
    expect(sshCalls("clone")).toEqual([]);
    expect(machines.releaseMachine).toHaveBeenCalledWith(MACHINE.id, "coding-team:team-abcdefgh-t1-1");
  });

  it("sends nothing to a machine someone else holds", async () => {
    const remote = await import("@/lib/coding-machines-remote");
    machines.acquireMachine.mockResolvedValue({ ok: false, reason: "busy" });
    expect(await remote.sendCheckout({ machine: MACHINE, teamId: "team-abcdefgh", checkout: worktree() })).toMatchObject({ ok: false, note: "machine_busy" });
    expect(spawned).toEqual([]);
    expect(machines.releaseMachine).not.toHaveBeenCalled();
  });
});

describe("closing a checkout", () => {
  const BASE = "a".repeat(40);
  /** The machine and git as a worker that made commits finds them: harvest bundles them, fetch and fast-forward take them. */
  function cameBack(commits: number): void {
    answer = (s) => {
      if (path.basename(s.bin) === "git") {
        if (s.argv.includes("rev-parse")) return { code: 0, stdout: `${BASE}\n` };
        if (s.argv.includes("rev-list")) return { code: 0, stdout: `${commits}\n` };
        return { code: 0 };
      }
      if (scriptOf(s) === "harvest") return { code: 0, toFile: commits > 0 ? "BUNDLE-IN" : "" };
      return { code: 0, stdout: "CBM:wiped\n" };
    };
  }

  it("brings the worker's commits back — leftovers committed there as the box — fast-forwards its branch, then wipes and releases", async () => {
    const remote = await import("@/lib/coding-machines-remote");
    const wt = worktree();
    cameBack(2);
    const closed = await remote.closeCheckout({ machine: MACHINE, teamId: "team-abcdefgh", checkout: wt, bringBack: true, message: "Coding agent: run-abc" });
    expect(closed).toEqual({ reached: true, commits: 2, detail: null });
    const harvest = sshCalls("harvest")[0];
    // The script gets the workspace, the commit it started from and the message; the box's identity comes on stdin.
    expect(harvest.argv[harvest.argv.length - 1]).toContain(`team-abcdefgh-t1-1 ${BASE} 'Coding agent: run-abc'`);
    expect(harvest.stdin.join("")).toBe(`GIT_AUTHOR_NAME=${BOX.name}\nGIT_AUTHOR_EMAIL=${BOX.email}\nGIT_COMMITTER_NAME=${BOX.name}\nGIT_COMMITTER_EMAIL=${BOX.email}\n\n`);
    const git = gitCalls();
    const fetch = git.find((a) => a.includes("fetch"))!;
    expect(fetch.slice(0, 2)).toEqual(["-C", wt.path]);
    expect(fetch[fetch.length - 1]).toBe("HEAD");
    expect(git.some((a) => a.join(" ").includes("merge --ff-only -q FETCH_HEAD"))).toBe(true);
    // In that order: harvest, fetch, fast-forward, wipe.
    const order = spawned.map((s) => scriptOf(s) ?? s.argv.find((a) => ["rev-parse", "fetch", "rev-list", "merge"].includes(a)));
    expect(order).toEqual(["rev-parse", "harvest", "fetch", "rev-list", "merge", "wipe"]);
    expect(machines.releaseMachine).toHaveBeenCalledWith(MACHINE.id, "coding-team:team-abcdefgh-t1-1");
    expect(fs.readdirSync(path.dirname(wt.path)).filter((f) => f.endsWith(".bundle"))).toEqual([]);
  });

  it("keeps the workspace — never wipes it — when the work did not come back, still releases, and says it was not reached", async () => {
    const remote = await import("@/lib/coding-machines-remote");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    cameBack(1);
    const inner = answer;
    answer = (s) => (scriptOf(s) === "harvest" ? { code: 255 } : inner(s));
    const closed = await remote.closeCheckout({ machine: MACHINE, teamId: "team-abcdefgh", checkout: worktree(), bringBack: true });
    expect(closed).toMatchObject({ reached: false, commits: 0 });
    expect(gitCalls().some((a) => a.includes("fetch"))).toBe(false);
    // The commits may live only there: kept for the next harvest or close.
    expect(sshCalls("wipe")).toEqual([]);
    expect(warn.mock.calls.flat().join(" ")).toContain("is kept");
    expect(machines.releaseMachine).toHaveBeenCalledTimes(1);
    // A harvest that reached the machine and could not commit there keeps it too.
    answer = (s) => (scriptOf(s) === "harvest" ? { code: 1 } : inner(s));
    expect(await remote.closeCheckout({ machine: MACHINE, teamId: "team-abcdefgh", checkout: worktree(), bringBack: true }))
      .toMatchObject({ reached: true, detail: "the work on the machine could not be committed" });
    expect(sshCalls("wipe")).toEqual([]);
    // So does one whose run left a process there that would not end: nothing was committed under it.
    answer = (s) => (scriptOf(s) === "harvest" ? { code: 6 } : inner(s));
    expect(await remote.closeCheckout({ machine: MACHINE, teamId: "team-abcdefgh", checkout: worktree(), bringBack: true }))
      .toMatchObject({ reached: true, detail: "a process of the run on the machine would not end" });
    expect(sshCalls("wipe")).toEqual([]);
  });

  it("wipes and releases without bringing anything back for a reviewer or a stopped run, and forgets the run's connection", async () => {
    const remote = await import("@/lib/coding-machines-remote");
    cameBack(0);
    const wt = worktree("review-t1-1");
    await remote.prepareRemoteSpawn({ id: "run-rev00001", machine: MACHINE, team: { id: "team-abcdefgh" }, directory: wt.path, provider: "anthropic" });
    const prepared = await machines.sshCommand.mock.results[0].value as { cleanup: ReturnType<typeof vi.fn> };
    expect(remote.remoteSpawnOf("run-rev00001")).toMatchObject({ name: "team-abcdefgh-review-t1-1" });
    const closed = await remote.closeCheckout({ machine: MACHINE, teamId: "team-abcdefgh", checkout: { path: wt.path }, bringBack: false, runIds: ["run-rev00001"] });
    expect(closed).toEqual({ reached: true, commits: 0, detail: null });
    expect(sshCalls("harvest")).toEqual([]);
    expect(sshCalls("wipe")).toHaveLength(1);
    expect(remote.remoteSpawnOf("run-rev00001")).toBeNull();
    expect(prepared.cleanup).toHaveBeenCalled();
    expect(machines.releaseMachine).toHaveBeenCalledWith(MACHINE.id, "coding-team:team-abcdefgh-review-t1-1");
    // A later Resume of that run is never prepared into the wiped workspace (nor holds the machine again).
    const acquired = machines.acquireMachine.mock.calls.length;
    await remote.prepareRemoteSpawn({ id: "run-rev00001", machine: MACHINE, team: { id: "team-abcdefgh" }, directory: wt.path, provider: "anthropic" });
    expect(remote.remoteSpawnOf("run-rev00001")).toBeNull();
    expect(machines.acquireMachine.mock.calls.length).toBe(acquired);
  });

  it("waits for a spawn still being prepared before it closes: what that preparation takes of the machine is released, never left claimed", async () => {
    const remote = await import("@/lib/coding-machines-remote");
    const wt = worktree("t1-1");
    // The order the machine was taken and given back in, as each answer lands.
    const order: string[] = [];
    let answerLate!: () => void;
    machines.acquireMachine.mockImplementationOnce(() => new Promise((resolve) => {
      answerLate = () => {
        order.push("acquired");
        resolve({ ok: true, target: TARGET });
      };
    })).mockImplementation(async () => {
      order.push("acquired");
      return { ok: true, target: TARGET };
    });
    machines.releaseMachine.mockImplementation(async () => {
      order.push("released");
      return true;
    });
    // A resume's preparation asks for the machine; the run ends and its workspace is closed meanwhile.
    const prepared = remote.prepareRemoteSpawn({ id: "run-late0001", machine: MACHINE, team: { id: "team-abcdefgh" }, directory: wt.path, provider: "anthropic" });
    const closed = remote.closeCheckout({ machine: MACHINE, teamId: "team-abcdefgh", checkout: { path: wt.path }, bringBack: false, runIds: ["run-late0001"] });
    await new Promise((r) => setTimeout(r, 50));
    answerLate();
    await prepared;
    expect(await closed).toMatchObject({ reached: true });
    expect(order.at(-1)).toBe("released");
    expect(remote.remoteSpawnOf("run-late0001")).toBeNull();
  });

  it("prepares a Resume's spawn only once the pause's stop there has answered: the stop never ends the resumed harness", async () => {
    const remote = await import("@/lib/coding-machines-remote");
    const wt = worktree("t1-1");
    const run = { id: "run-pause001", machine: MACHINE, team: { id: "team-abcdefgh" }, directory: wt.path, provider: "anthropic" };
    // The stop on the machine is still ending the run's leftovers.
    let stopChild: (EventEmitter & { stdout: EventEmitter }) | null = null;
    answer = (s) => ((s.argv[s.argv.length - 1] ?? "").includes("clawbox-stop") ? { code: null, never: true } : { code: 0 });
    spawnMock.mockImplementation((bin: string, argv: string[], opts: { env?: Record<string, string>; stdio?: unknown[] }) => {
      const child = fakeSpawn(bin, argv, opts) as EventEmitter & { stdout: EventEmitter };
      if ((argv[argv.length - 1] ?? "").includes("clawbox-stop")) stopChild = child;
      return child;
    });
    const stopped = remote.stopRemoteRun(run);
    await vi.waitFor(() => expect(stopChild).not.toBeNull());
    const prepared = remote.prepareRemoteSpawn(run).then(() => "prepared");
    await new Promise((r) => setTimeout(r, 50));
    // Nothing of the Resume's connection while the stop is out.
    expect(remote.remoteSpawnOf(run.id)).toBeNull();
    stopChild!.stdout.emit("data", Buffer.from("CBM:stopped\n"));
    stopChild!.emit("close", 0, null);
    expect(await stopped).toBe(true);
    expect(await prepared).toBe("prepared");
    expect(remote.remoteSpawnOf(run.id)).not.toBeNull();
  });

  it("never sends the ClawBox AI token to a proxy that is not HTTPS — not even the loopback, which is the machine's own there", async () => {
    const remote = await import("@/lib/coding-machines-remote");
    fs.writeFileSync(path.join(process.env.CLAWBOX_ROOT!, "data", "config.json"), JSON.stringify({ clawai_token: "cbx-token-0123456789abcdef" }));
    const wt = worktree("t1-1");
    const prepare = () => remote.prepareRemoteSpawn({ id: "run-proxy001", machine: MACHINE, team: { id: "team-abcdefgh" }, directory: wt.path, provider: "clawbox-ai" });
    for (const url of ["http://proxy.example.com", "ftp://proxy.example.com", "http://127.0.0.1:8080", "http://127.0.0.1:x@proxy.example.com/", "not a url"]) {
      process.env.CLAWBOX_AI_PROXY_URL = url;
      await prepare();
      expect(remote.remoteSpawnOf("run-proxy001"), url).toBeNull();
    }
    for (const url of ["https://proxy.example.com"]) {
      process.env.CLAWBOX_AI_PROXY_URL = url;
      await prepare();
      expect(remote.remoteSpawnOf("run-proxy001"), url).toMatchObject({ proxy: { baseUrl: url } });
    }
  });

  it("never re-acquires an EC2 machine it no longer knows the way to: released, not reached", async () => {
    const remote = await import("@/lib/coding-machines-remote");
    machines.getMachine.mockResolvedValue({ id: MACHINE.id, name: MACHINE.name, kind: "ec2" });
    const closed = await remote.closeCheckout({ machine: MACHINE, teamId: "team-abcdefgh", checkout: worktree(), bringBack: true });
    expect(closed.reached).toBe(false);
    expect(machines.acquireMachine).not.toHaveBeenCalled();
    expect(spawned).toEqual([]);
    expect(machines.releaseMachine).toHaveBeenCalledTimes(1);
  });

  it("keeps an EC2 instance whose work did not come back, and the way to it: a later harvest acquires it again as the workspace's holder", async () => {
    const remote = await import("@/lib/coding-machines-remote");
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const holder = "coding-team:team-abcdefgh-t1-1";
    machines.getMachine.mockResolvedValue({ id: MACHINE.id, name: MACHINE.name, kind: "ec2" });
    ec2.ec2KeepWork.mockImplementation((_machineId, _holder, keep) => keep);
    const wt = worktree();
    answer = (s) => (path.basename(s.bin) === "git" ? (fs.writeFileSync(s.argv[s.argv.indexOf("create") + 1], "B"), { code: 0 }) : { code: 0, stdout: "CBM:sent\n" });
    expect(await remote.sendCheckout({ machine: MACHINE, teamId: "team-abcdefgh", checkout: wt })).toMatchObject({ ok: true });
    // The machine answers, and the work could not be committed there: kept, instance and all, and the owner is told.
    cameBack(1);
    const inner = answer;
    answer = (s) => (scriptOf(s) === "harvest" ? { code: 1 } : inner(s));
    expect(await remote.closeCheckout({ machine: MACHINE, teamId: "team-abcdefgh", checkout: wt, bringBack: true }))
      .toEqual({ reached: true, commits: 0, detail: "the work on the machine could not be committed; kept: work not brought back" });
    expect(ec2.ec2KeepWork).toHaveBeenLastCalledWith(MACHINE.id, holder, true);
    expect(sshCalls("wipe")).toEqual([]);
    expect(machines.releaseMachine).toHaveBeenCalledTimes(1);
    // A later harvest: that machine acquired again under the workspace's holder, the work brought home, the workspace wiped.
    answer = inner;
    expect(await remote.closeCheckout({ machine: MACHINE, teamId: "team-abcdefgh", checkout: wt, bringBack: true })).toEqual({ reached: true, commits: 1, detail: null });
    expect(machines.acquireMachine.mock.calls).toEqual([[MACHINE.id, holder], [MACHINE.id, holder, true]]);
    expect(sshCalls("harvest")).toHaveLength(2);
    expect(sshCalls("wipe")).toHaveLength(1);
    expect(ec2.ec2KeepWork).toHaveBeenLastCalledWith(MACHINE.id, holder, false);
    expect(machines.releaseMachine).toHaveBeenCalledTimes(2);
    // Home: the way to it goes with it, and it is never acquired again.
    expect(await remote.closeCheckout({ machine: MACHINE, teamId: "team-abcdefgh", checkout: wt, bringBack: true })).toMatchObject({ reached: false });
    expect(machines.acquireMachine).toHaveBeenCalledTimes(2);
  });

  it("after a restart, closes an EC2 workspace whose instance is still held for it: acquired again as its holder, the work brought home, the workspace wiped", async () => {
    const remote = await import("@/lib/coding-machines-remote");
    const holder = "coding-team:team-abcdefgh-t1-1";
    machines.getMachine.mockResolvedValue({ id: MACHINE.id, name: MACHINE.name, kind: "ec2" });
    // This server never sent the checkout: only the hold the box wrote before the restart says whose instance it is.
    ec2.ec2Holds.mockImplementation((machineId, who) => machineId === MACHINE.id && who === holder);
    cameBack(1);
    expect(await remote.closeCheckout({ machine: MACHINE, teamId: "team-abcdefgh", checkout: worktree(), bringBack: true })).toEqual({ reached: true, commits: 1, detail: null });
    expect(machines.acquireMachine.mock.calls).toEqual([[MACHINE.id, holder, true]]);
    expect(sshCalls("harvest")).toHaveLength(1);
    expect(sshCalls("wipe")).toHaveLength(1);
    expect(ec2.ec2KeepWork).toHaveBeenLastCalledWith(MACHINE.id, holder, false);
    expect(machines.releaseMachine).toHaveBeenCalledTimes(1);
  });

  it("after a restart, keeps the held EC2 instance when its work did not come back, and a pause reaches it too", async () => {
    const remote = await import("@/lib/coding-machines-remote");
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const holder = "coding-team:team-abcdefgh-t1-1";
    machines.getMachine.mockResolvedValue({ id: MACHINE.id, name: MACHINE.name, kind: "ec2" });
    ec2.ec2Holds.mockImplementation((machineId, who) => machineId === MACHINE.id && who === holder);
    ec2.ec2KeepWork.mockImplementation((_machineId, _holder, keep) => keep);
    const wt = worktree();
    // A pause: the run's processes are ended on that instance.
    answer = () => ({ code: 0, stdout: "CBM:stopped\n" });
    expect(await remote.stopRemoteRun({ id: "run-pause002", machine: MACHINE, team: { id: "team-abcdefgh" }, directory: wt.path, provider: "anthropic" })).toBe(true);
    expect(machines.acquireMachine.mock.calls).toEqual([[MACHINE.id, holder, true]]);
    expect(spawned.some((s) => (s.argv[s.argv.length - 1] ?? "").includes("clawbox-stop"))).toBe(true);
    // The close: the machine answers and the work could not be committed there — kept, instance and all.
    cameBack(1);
    const inner = answer;
    answer = (s) => (scriptOf(s) === "harvest" ? { code: 1 } : inner(s));
    expect(await remote.closeCheckout({ machine: MACHINE, teamId: "team-abcdefgh", checkout: wt, bringBack: true }))
      .toMatchObject({ reached: true, detail: "the work on the machine could not be committed; kept: work not brought back" });
    expect(ec2.ec2KeepWork).toHaveBeenLastCalledWith(MACHINE.id, holder, true);
    expect(sshCalls("wipe")).toEqual([]);
    expect(machines.acquireMachine).toHaveBeenCalledTimes(1);
  });

  it("after a restart, keeps the held EC2 instance of a worker whose machine could not be reached at its close, and nothing for a checkout with no work to bring back", async () => {
    const remote = await import("@/lib/coding-machines-remote");
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const holder = "coding-team:team-abcdefgh-t1-1";
    machines.getMachine.mockResolvedValue({ id: MACHINE.id, name: MACHINE.name, kind: "ec2" });
    ec2.ec2Holds.mockImplementation((machineId, who) => machineId === MACHINE.id && who === holder);
    ec2.ec2KeepWork.mockImplementation((_machineId, _holder, keep) => keep);
    machines.acquireMachine.mockResolvedValueOnce({ ok: false, reason: "budget_capped" }).mockResolvedValueOnce({ ok: false, reason: "ssh_timeout" });
    const wt = worktree();
    expect(await remote.closeCheckout({ machine: MACHINE, teamId: "team-abcdefgh", checkout: wt, bringBack: false })).toMatchObject({ reached: false });
    expect(ec2.ec2KeepWork).not.toHaveBeenCalled();
    expect(await remote.closeCheckout({ machine: MACHINE, teamId: "team-abcdefgh", checkout: wt, bringBack: true }))
      .toEqual({ reached: false, commits: 0, detail: `${MACHINE.name} could not be reached; kept: work not brought back` });
    expect(ec2.ec2KeepWork.mock.calls).toEqual([[MACHINE.id, holder, true]]);
    // A later harvest still reaches it.
    cameBack(1);
    expect(await remote.closeCheckout({ machine: MACHINE, teamId: "team-abcdefgh", checkout: wt, bringBack: true })).toEqual({ reached: true, commits: 1, detail: null });
  });

  it("reads a machine lost under a run off its record, and nothing else as one", async () => {
    const { remoteRunLost, REMOTE_NOT_READY } = await import("@/lib/coding-machines-remote");
    expect(remoteRunLost({ machine: MACHINE, status: "failed", exitCode: 255 })).toBe(true);
    expect(remoteRunLost({ machine: MACHINE, status: "failed", exitCode: null, error: `Could not start claude-ds: x, but ${REMOTE_NOT_READY}.` })).toBe(true);
    expect(remoteRunLost({ machine: MACHINE, status: "failed", exitCode: 1 })).toBe(false);
    expect(remoteRunLost({ machine: MACHINE, status: "stopped", exitCode: 255 })).toBe(false);
    expect(remoteRunLost({ machine: MACHINE, status: "completed", exitCode: 255 })).toBe(false);
    expect(remoteRunLost({ status: "failed", exitCode: 255 })).toBe(false);
  });
});

describe("the wipe on the machine", () => {
  it.skipIf(process.getuid?.() === 0)("says it wiped only when the workspace is gone", async () => {
    const remote = await import("@/lib/coding-machines-remote");
    const real = await vi.importActual<typeof import("child_process")>("child_process");
    const home = path.join(base, "wipe-home");
    const work = path.join(home, remote.REMOTE_WORK_DIR);
    const ws = path.join(work, "team-abcdefgh-t1-1");
    fs.mkdirSync(path.join(ws, "repo"), { recursive: true });
    const wipe = () => real.spawnSync("sh", ["-c", remote.WIPE_SCRIPT, "clawbox-wipe", "team-abcdefgh-t1-1"], { env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home } as unknown as NodeJS.ProcessEnv, encoding: "utf8" });
    // Its folder cannot be changed: rm fails, and no marker is said.
    fs.chmodSync(work, 0o500);
    try {
      const failed = wipe();
      expect(failed.stdout).not.toContain("CBM:wiped");
      expect(failed.status).not.toBe(0);
    } finally {
      fs.chmodSync(work, 0o700);
    }
    const done = wipe();
    expect(done.stdout).toContain("CBM:wiped");
    expect(fs.existsSync(ws)).toBe(false);
  });

  it.skipIf(!fs.existsSync("/proc/self"))("ends every process the run left after its harness exited, wherever it works now — and no process that is not the run's", async () => {
    const remote = await import("@/lib/coding-machines-remote");
    const real = await vi.importActual<typeof import("child_process")>("child_process");
    const home = path.join(base, "left-home");
    const ws = path.join(home, remote.REMOTE_WORK_DIR, "team-abcdefgh-t1-1");
    fs.mkdirSync(path.join(ws, "repo"), { recursive: true });
    fs.mkdirSync(path.join(home, ".local", "bin"), { recursive: true });
    // The harness starts a background writer that moves to / and goes on after the harness exits.
    const bgPid = path.join(home, "bg.pid");
    fs.writeFileSync(path.join(home, ".local", "bin", "claude"), `#!/bin/sh\ncd /\nsleep 60 </dev/null >/dev/null 2>&1 &\necho $! > '${bgPid}'\n`, { mode: 0o755 });
    const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home } as unknown as NodeJS.ProcessEnv;
    const block = remote.envBlock(remote.remoteRunEnv({ credential: { kind: "api_key", secret: "sk-ant-api03-EXAMPLE-ONLY-0123456789" }, model: "claude-sonnet-5-5" }));
    // Not the run's: a process working in the checkout without its marker, and another workspace's run.
    const inCheckout = real.spawn("sleep", ["60"], { cwd: path.join(ws, "repo"), detached: true, stdio: "ignore", env });
    const otherRun = real.spawn("sleep", ["60"], { cwd: home, detached: true, stdio: "ignore", env: { ...env, CBM_RUN: "team-abcdefgh-t2-1" } });
    const gone = (pid: number) => {
      try {
        return / Z /.test(fs.readFileSync(`/proc/${pid}/stat`, "utf8").replace(/^.*\)/, ")"));
      } catch {
        return true;
      }
    };
    let bg = 0;
    try {
      expect(real.spawnSync("sh", ["-c", remote.RUN_SCRIPT, "clawbox-run", "team-abcdefgh-t1-1", "claude", "-p"], { env, input: block, encoding: "utf8" }).status).toBe(0);
      bg = Number(fs.readFileSync(bgPid, "utf8").trim());
      expect(gone(bg)).toBe(false);
      expect(fs.readlinkSync(`/proc/${bg}/cwd`)).toBe("/");
      const out = real.spawnSync("sh", ["-c", remote.WIPE_SCRIPT, "clawbox-wipe", "team-abcdefgh-t1-1"], { env, encoding: "utf8" });
      expect(out.stdout).toContain("CBM:wiped");
      // A process of this user whose environment cannot be read is passed over without a word.
      expect(out.stderr).not.toMatch(/environ/);
      await vi.waitFor(() => expect(gone(bg)).toBe(true), { timeout: 5_000 });
      expect(fs.existsSync(ws)).toBe(false);
      expect(gone(inCheckout.pid!)).toBe(false);
      expect(gone(otherRun.pid!)).toBe(false);
    } finally {
      for (const pid of [bg, -inCheckout.pid!, -otherRun.pid!]) {
        try {
          if (pid) process.kill(pid, "SIGKILL");
        } catch {
          // already gone
        }
      }
    }
  });

  it.skipIf(!fs.existsSync("/proc/self"))("ends a writer the run starts while its processes are being ended", async () => {
    const remote = await import("@/lib/coding-machines-remote");
    const real = await vi.importActual<typeof import("child_process")>("child_process");
    const home = path.join(base, "late-home");
    const ws = path.join(home, remote.REMOTE_WORK_DIR, "team-abcdefgh-t1-1");
    fs.mkdirSync(path.join(ws, "repo"), { recursive: true });
    const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home } as unknown as NodeJS.ProcessEnv;
    // A process of the run that, told to end, starts one more writer first.
    const late = path.join(home, "late.pid");
    // It says when its trap is set: a TERM before that would end it with no writer started.
    const ready = path.join(home, "trap.ready");
    const parent = real.spawn("sh", ["-c", `trap 'sleep 60 </dev/null >/dev/null 2>&1 & echo $! > "${late}"; exit 0' TERM; : > "${ready}"; while :; do sleep 1; done`], { cwd: "/", detached: true, stdio: "ignore", env: { ...env, CBM_RUN: "team-abcdefgh-t1-1" } });
    const gone = (pid: number) => {
      try {
        return / Z /.test(fs.readFileSync(`/proc/${pid}/stat`, "utf8").replace(/^.*\)/, ")"));
      } catch {
        return true;
      }
    };
    let child = 0;
    try {
      await vi.waitFor(() => expect(fs.existsSync(ready)).toBe(true));
      const out = real.spawnSync("sh", ["-c", remote.WIPE_SCRIPT, "clawbox-wipe", "team-abcdefgh-t1-1"], { env, encoding: "utf8" });
      expect(out.stdout).toContain("CBM:wiped");
      child = Number(fs.readFileSync(late, "utf8").trim());
      expect(child).toBeGreaterThan(0);
      expect(gone(child)).toBe(true);
    } finally {
      for (const pid of [child, -parent.pid!]) {
        try {
          if (pid) process.kill(pid, "SIGKILL");
        } catch {
          // already gone
        }
      }
    }
  });

  it("never signals the saved PID on a host without /proc, where whose it is cannot be told: goes no further while it is there, and goes on once it is gone", async () => {
    const remote = await import("@/lib/coding-machines-remote");
    const real = await vi.importActual<typeof import("child_process")>("child_process");
    const home = path.join(base, "noproc-home");
    const ws = path.join(home, remote.REMOTE_WORK_DIR, "team-abcdefgh-t1-1");
    fs.mkdirSync(path.join(ws, "repo"), { recursive: true });
    fs.mkdirSync(path.join(home, ".local", "bin"), { recursive: true });
    fs.writeFileSync(path.join(home, ".local", "bin", "claude"), "#!/bin/sh\necho started\n", { mode: 0o755 });
    // The scripts as a host without /proc (a BSD or macOS machine) runs them.
    const noProc = (script: string) => script.replaceAll("/proc/", "/nonexistent-proc-3655/");
    // Another user process the PID file could name (its PID reused). This test's own child, so it is reaped once it ends, whatever PID 1 is.
    const child = real.spawn("sleep", ["60"], { stdio: "ignore" });
    const ended = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    const bystander = child.pid!;
    const alive = () => {
      try {
        process.kill(bystander, 0);
        return true;
      } catch {
        return false;
      }
    };
    try {
      fs.writeFileSync(path.join(ws, "pid"), `${bystander}\n`);
      const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home } as unknown as NodeJS.ProcessEnv;
      const sh = (script: string, ...args: string[]) => real.spawnSync("sh", ["-c", noProc(script), ...args], { env, input: "\n", encoding: "utf8" });
      const run = sh(remote.RUN_SCRIPT, "clawbox-run", "team-abcdefgh-t1-1", "claude", "-p");
      expect(alive()).toBe(true);
      expect(run.status).toBe(255);
      expect(run.stdout).not.toContain("started");
      expect(sh(remote.STOP_SCRIPT, "clawbox-stop", "team-abcdefgh-t1-1").status).toBe(6);
      expect(alive()).toBe(true);
      expect(fs.readFileSync(path.join(ws, "pid"), "utf8").trim()).toBe(String(bystander));
      // Gone: nothing is left to tell, and the run starts.
      child.kill("SIGKILL");
      await ended;
      const again = sh(remote.RUN_SCRIPT, "clawbox-run", "team-abcdefgh-t1-1", "claude", "-p");
      expect(again.status).toBe(0);
      expect(again.stdout).toContain("started");
    } finally {
      child.kill("SIGKILL");
    }
  });

  it.skipIf(!fs.existsSync("/proc/self"))("goes no further, and keeps the saved PID, while the saved process is there and /proc will not say whose it is", async () => {
    const remote = await import("@/lib/coding-machines-remote");
    const real = await vi.importActual<typeof import("child_process")>("child_process");
    const home = path.join(base, "blind-home");
    const ws = path.join(home, remote.REMOTE_WORK_DIR, "team-abcdefgh-t1-1");
    fs.mkdirSync(path.join(ws, "repo"), { recursive: true });
    fs.mkdirSync(path.join(home, ".local", "bin"), { recursive: true });
    fs.writeFileSync(path.join(home, ".local", "bin", "claude"), "#!/bin/sh\necho started\n", { mode: 0o755 });
    // A tr that cannot read /proc/<pid>/environ: the process cannot be inspected.
    const shims = path.join(base, "blind-shims");
    fs.mkdirSync(shims, { recursive: true });
    fs.writeFileSync(path.join(shims, "tr"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const earlier = real.spawn("sleep", ["60"], { cwd: path.join(ws, "repo"), detached: true, stdio: "ignore" });
    try {
      fs.writeFileSync(path.join(ws, "pid"), `${earlier.pid}\n`);
      const env = { PATH: `${shims}:${process.env.PATH ?? "/usr/bin:/bin"}`, HOME: home } as unknown as NodeJS.ProcessEnv;
      const sh = (script: string, ...args: string[]) => real.spawnSync("sh", ["-c", script, ...args], { env, input: "\n", encoding: "utf8" });
      const run = sh(remote.RUN_SCRIPT, "clawbox-run", "team-abcdefgh-t1-1", "claude", "-p");
      expect(run.status).toBe(255);
      expect(run.stdout).not.toContain("started");
      expect(sh(remote.HARVEST_SCRIPT, "clawbox-harvest", "team-abcdefgh-t1-1", "0123abcd", "msg").status).toBe(6);
      const wipe = sh(remote.WIPE_SCRIPT, "clawbox-wipe", "team-abcdefgh-t1-1");
      expect(wipe.status).toBe(6);
      expect(wipe.stdout).not.toContain("CBM:wiped");
      expect(fs.existsSync(path.join(ws, "repo"))).toBe(true);
      expect(fs.readFileSync(path.join(ws, "pid"), "utf8").trim()).toBe(String(earlier.pid));
      expect(() => process.kill(earlier.pid!, 0)).not.toThrow();
    } finally {
      try {
        process.kill(-earlier.pid!, "SIGKILL");
      } catch {
        // already gone
      }
    }
  });
});

describe("the run's argv on the machine", () => {
  it("keeps every flag of a resumed run — --resume, --max-turns, --effort — and one that comes after the box's tool lists", async () => {
    const { buildRunArgs } = await import("@/lib/coding-agent");
    const { remoteClaudeArgs } = await import("@/lib/coding-machines-remote");
    const local = buildRunArgs({ resumeSessionId: "0123abcd-sess", maxTurns: 40, effort: "high" });
    const tail = { allowed: ["Bash(*)"], disallowed: ["Bash(rm -rf /*)"] };
    const flagsOf = (argv: readonly string[]) => argv.filter((a) => a.startsWith("--"));
    // Today's order: the box's lists last. Everything before them goes, the brief with the note, then the machine's lists.
    const remote = remoteClaudeArgs(local, tail, "THE NOTE");
    const cut = local.indexOf("--allowedTools");
    expect(remote.slice(0, cut)).toEqual(local.slice(0, cut).map((a, i) => (local[i - 1] === "--append-system-prompt" ? `${a}\n\nTHE NOTE` : a)));
    expect(remote.slice(cut)).toEqual(["--allowedTools", "Bash(*)", "--disallowedTools", "Bash(rm -rf /*)"]);
    for (const [flag, value] of [["--resume", "0123abcd-sess"], ["--max-turns", "40"], ["--effort", "high"]]) expect(remote[remote.indexOf(flag) + 1]).toBe(value);
    // A flag a later order puts after the lists is never dropped with them.
    const later = remoteClaudeArgs([...local, "--fallback-model", "claude-sonnet-5-6"], tail, "THE NOTE");
    expect(flagsOf(later)).toEqual([...flagsOf(remote).filter((f) => f !== "--allowedTools" && f !== "--disallowedTools"), "--fallback-model", "--allowedTools", "--disallowedTools"]);
    expect(later[later.indexOf("--fallback-model") + 1]).toBe("claude-sonnet-5-6");
  });
});

describe("the env block on the machine", () => {
  it("is exported by the bootstrap and never written to a file there; claude reads the task after it", async () => {
    const remote = await import("@/lib/coding-machines-remote");
    const real = await vi.importActual<typeof import("child_process")>("child_process");
    const home = path.join(base, "remote-home");
    const ws = path.join(home, remote.REMOTE_WORK_DIR, "team-abcdefgh-t1-1");
    fs.mkdirSync(path.join(ws, "repo"), { recursive: true });
    fs.mkdirSync(path.join(home, ".local", "bin"), { recursive: true });
    // A stand-in for claude: what it was given, as a run would see it — each
    // argument in <>, read from "$@" itself (no /proc needed to see its argv).
    fs.writeFileSync(path.join(home, ".local", "bin", "claude"), "#!/bin/sh\nprintf 'key=%s args=' \"$ANTHROPIC_API_KEY\"\nfor a in \"$@\"; do printf '<%s>' \"$a\"; done\nprintf ' task='\ncat\n", { mode: 0o755 });
    const secret = "sk-ant-api03-EXAMPLE-ONLY-0123456789";
    const block = remote.envBlock(remote.remoteRunEnv({ credential: { kind: "api_key", secret }, model: "claude-sonnet-5-5" }));
    const out = real.spawnSync("sh", ["-c", remote.RUN_SCRIPT, "clawbox-run", "team-abcdefgh-t1-1", "claude", "-p"], { env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home } as unknown as NodeJS.ProcessEnv, input: `${block}the task\n`, encoding: "utf8" });
    expect(out.status).toBe(0);
    // Its argv is exactly the run's arguments — the key is not among them…
    expect(out.stdout).toBe(`key=${secret} args=<-p> task=the task\n`);
    // …and in no file under the SSH user's home: only the PID beside the workspace.
    const files: string[] = [];
    const walk = (dir: string) => { for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const p = path.join(dir, e.name); if (e.isDirectory()) walk(p); else files.push(p); } };
    walk(home);
    expect(files.filter((f) => fs.readFileSync(f, "utf8").includes(secret))).toEqual([]);
    expect(fs.readFileSync(path.join(ws, "pid"), "utf8").trim()).toMatch(/^\d+$/);
  });

  it("hands the run a secret with line ends whole — a PEM key, a CR, a backslash, the closing newline — never in argv or a file there", async () => {
    const remote = await import("@/lib/coding-machines-remote");
    const real = await vi.importActual<typeof import("child_process")>("child_process");
    const home = path.join(base, "pem-home");
    const ws = path.join(home, remote.REMOTE_WORK_DIR, "team-abcdefgh-t1-1");
    fs.mkdirSync(path.join(ws, "repo"), { recursive: true });
    fs.mkdirSync(path.join(home, ".local", "bin"), { recursive: true });
    fs.writeFileSync(path.join(home, ".local", "bin", "claude"), "#!/bin/sh\nprintf '[%s][%s]' \"$DEPLOY_KEY\" \"$PLAIN\"\n", { mode: 0o755 });
    const pem = "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA\\nEXAMPLE\r\nONLY-not-a-key\n-----END OPENSSH PRIVATE KEY-----\n"; // public-hygiene: allow a made-up PEM shape with line ends, not a key
    const block = remote.envBlock(remote.remoteRunEnv({ credential: { kind: "api_key", secret: "sk-ant-api03-EXAMPLE-ONLY-0123456789" }, model: "claude-sonnet-5-5", pass: { DEPLOY_KEY: pem, PLAIN: "a\\nb c" } }));
    // A single-line value goes as it always did.
    expect(block).toContain("PLAIN=a\\nb c\n");
    const out = real.spawnSync("sh", ["-c", remote.RUN_SCRIPT, "clawbox-run", "team-abcdefgh-t1-1", "claude", "-p"], { env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home } as unknown as NodeJS.ProcessEnv, input: block, encoding: "utf8" });
    expect(out.status).toBe(0);
    expect(out.stdout).toBe(`[${pem}][a\\nb c]`);
    const files: string[] = [];
    const walk = (dir: string) => { for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const p = path.join(dir, e.name); if (e.isDirectory()) walk(p); else files.push(p); } };
    walk(home);
    expect(files.filter((f) => fs.readFileSync(f, "utf8").includes("EXAMPLE"))).toEqual([]);
  });

  it.skipIf(!fs.existsSync("/proc/self"))("ends an earlier run's process still working in the workspace before it starts — and only that one", async () => {
    const remote = await import("@/lib/coding-machines-remote");
    const real = await vi.importActual<typeof import("child_process")>("child_process");
    const home = path.join(base, "resume-home");
    const ws = path.join(home, remote.REMOTE_WORK_DIR, "team-abcdefgh-t1-1");
    fs.mkdirSync(path.join(ws, "repo"), { recursive: true });
    fs.mkdirSync(path.join(home, ".local", "bin"), { recursive: true });
    // The new harness says whether the earlier one was still there when it started.
    fs.writeFileSync(path.join(home, ".local", "bin", "claude"), "#!/bin/sh\nif kill -0 \"$OLD\" 2>/dev/null && ! grep -q ') Z ' \"/proc/$OLD/stat\" 2>/dev/null; then echo old-alive; else echo old-gone; fi\n", { mode: 0o755 });
    // A harness of the paused run, with the run's marker: its ssh client ended, it went on working in the workspace.
    const earlier = real.spawn("sleep", ["60"], { cwd: path.join(ws, "repo"), detached: true, stdio: "ignore", env: { PATH: process.env.PATH ?? "/usr/bin:/bin", CBM_RUN: "team-abcdefgh-t1-1" } as unknown as NodeJS.ProcessEnv });
    // Another process the PID file could name (its PID reused), working in the checkout without the run's marker: never touched.
    const bystander = real.spawn("sleep", ["60"], { cwd: path.join(ws, "repo"), detached: true, stdio: "ignore" });
    const exited = (child: typeof earlier) => new Promise<void>((resolve) => child.once("exit", () => resolve()));
    try {
      fs.writeFileSync(path.join(ws, "pid"), `${earlier.pid}\n`);
      const block = remote.envBlock(remote.remoteRunEnv({ credential: { kind: "api_key", secret: "sk-ant-api03-EXAMPLE-ONLY-0123456789" }, model: "claude-sonnet-5-5" }));
      const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, OLD: String(earlier.pid) } as unknown as NodeJS.ProcessEnv;
      const out = real.spawnSync("sh", ["-c", remote.RUN_SCRIPT, "clawbox-run", "team-abcdefgh-t1-1", "claude", "-p"], { env, input: block, encoding: "utf8" });
      expect(out.status).toBe(0);
      expect(out.stdout.trim()).toBe("old-gone");
      await exited(earlier);
      const newPid = fs.readFileSync(path.join(ws, "pid"), "utf8").trim();
      expect(newPid).toMatch(/^\d+$/);
      expect(newPid).not.toBe(String(earlier.pid));

      fs.writeFileSync(path.join(ws, "pid"), `${bystander.pid}\n`);
      const again = real.spawnSync("sh", ["-c", remote.RUN_SCRIPT, "clawbox-run", "team-abcdefgh-t1-1", "claude", "-p"], { env: { ...env, OLD: String(bystander.pid) }, input: block, encoding: "utf8" });
      expect(again.status).toBe(0);
      expect(again.stdout.trim()).toBe("old-alive");
      expect(() => process.kill(bystander.pid!, 0)).not.toThrow();
    } finally {
      for (const child of [earlier, bystander]) {
        try {
          process.kill(-child.pid!, "SIGKILL");
        } catch {
          // already gone
        }
      }
    }
  });
});

describe("the spawn of a team's run placed on a machine", () => {
  const TOKEN = "cbx-token-0123456789abcdef";
  let lib: typeof import("@/lib/coding-agent");

  async function readyBox(machinesOn = true): Promise<void> {
    const home = process.env.HOME!;
    const root = process.env.CLAWBOX_ROOT!;
    fs.mkdirSync(path.join(home, ".local", "bin"), { recursive: true });
    for (const bin of ["claude", "claude-ds"]) fs.writeFileSync(path.join(home, ".local", "bin", bin), "#!/usr/bin/env bash\nexit 0\n", { mode: 0o755 });
    fs.writeFileSync(path.join(root, "data", "config.json"), JSON.stringify({ clawai_token: TOKEN, coding_agent_enabled: true, coding_agent_machines_enabled: machinesOn }));
    const project = path.join(root, "data", "code-projects", "site");
    fs.mkdirSync(project, { recursive: true });
    fs.writeFileSync(path.join(project, "project.json"), JSON.stringify({ projectId: "site", name: "site" }));
    lib = await import("@/lib/coding-agent");
  }

  afterEach(async () => {
    await lib?._resetCodingAgentStateForTests();
  });

  const team = { id: "team-abcdefgh", role: "worker" as const, taskId: "t1" };
  /** The harness's own spawn: the run's, not a git call. */
  const harness = () => spawned.filter((s) => s.argv.some((a) => a.endsWith("claude-ds")) || s.argv.includes("ssh"));

  it("runs ssh with the run's own argv as it makes sense there — the env block first on stdin, never in argv or the process env", async () => {
    await readyBox();
    answer = () => ({ code: 0, never: true });
    const run = await lib.startRun({ task: "Scaffold index.html", projectId: "site", source: "owner", team, machine: MACHINE });
    expect(run.machine).toEqual(MACHINE);
    const [s] = harness();
    expect(s).toBeDefined();
    // setpriv's capability drop, then ssh to the machine — never the wrapper.
    expect(s.argv).toContain("ssh");
    expect(s.argv.some((a) => a.endsWith("claude-ds"))).toBe(false);
    const word = s.argv[s.argv.length - 1];
    expect(word.startsWith("sh -c ")).toBe(true);
    expect(word).toContain("clawbox-run team-abcdefgh-site claude -p --verbose --output-format stream-json --permission-mode acceptEdits");
    expect(word).toContain("THIS RUN IS ON A CODING MACHINE");
    for (const boxOnly of ["--mcp-config", "--add-dir", "--settings ", process.env.CLAWBOX_ROOT!]) expect(word).not.toContain(boxOnly);
    expect(word).toContain("--allowedTools 'Bash(*)'");
    // The effort is the flag, never the pin, which would beat the reviewer's own.
    expect(word).toContain("--effort xhigh");
    expect(s.stdin[0]).not.toContain("CLAUDE_CODE_EFFORT_LEVEL");
    // The credential: on stdin only.
    expect(s.argv.join(" ")).not.toContain(TOKEN);
    expect(JSON.stringify(s.env)).not.toContain(TOKEN);
    expect(Object.keys(s.env).filter((k) => /^(ANTHROPIC|CLAUDE|CLAWBOX)_/.test(k))).toEqual([]);
    expect(s.env.PATH).toBe("/usr/bin:/bin");
    const block = s.stdin[0];
    expect(block).toContain(`ANTHROPIC_AUTH_TOKEN=${TOKEN}\n`);
    expect(block).toContain("ANTHROPIC_BASE_URL=https://clawbox.com/api/ai/anthropic\n");
    expect(block).toContain("ANTHROPIC_MODEL=deepseek-v4-flash\n");
    expect(block).toContain("GIT_AUTHOR_NAME=ClawBox Coding Agent\n");
    expect(block.endsWith("\n\n")).toBe(true);
    // Then the task, as the run's first turn.
    expect(s.stdin[1]).toContain("Scaffold index.html");
    // And the token is scrubbed from anything the run says.
    const { redactForRun } = await import("@/lib/secret-redact");
    expect(redactForRun(run.id, `echoed ${TOKEN}`)).not.toContain(TOKEN);
  });

  it("says the box's paths of the project and of its worktree relative to its start folder there, in its task and its brief", async () => {
    await readyBox();
    answer = () => ({ code: 0, never: true });
    const project = path.join(process.env.CLAWBOX_ROOT!, "data", "code-projects", "site");
    const own = path.join(project, ".clawbox", "worktrees", "t1-1");
    fs.mkdirSync(own, { recursive: true });
    await lib.startRun({
      task: `Your folder: ${own} — the ONLY folder you work in. Edit ${own}/index.html and ${project}/src/app.js.`,
      projectId: null,
      directory: own,
      source: "owner",
      team,
      machine: MACHINE,
      extraBrief: `Repo map:\n- ${project}/src/app.js: the app\n- ${path.join(project, ".clawbox", "worktrees", "t2-1")}/styles.css: the styles`,
      acceptance: [{ text: `${own}/index.html links ${own}/src/app.js`, evidence: "file" }],
    });
    const [s] = harness();
    const word = s.argv[s.argv.length - 1];
    const turn = s.stdin[1];
    for (const text of [word, turn]) expect(text).not.toContain(project);
    expect(turn).toContain("Your folder: ./ — the ONLY folder you work in. Edit ./index.html and ./src/app.js.");
    expect(word).toContain("./src/app.js: the app");
    expect(word).toContain("./styles.css: the styles");
    // The task's acceptance checks, in the brief.
    expect(word).toContain("./index.html links ./src/app.js");
  });

  it("is not retried by the run's transient retry when its machine dropped it, and records no harness fault for the box", async () => {
    await readyBox();
    answer = (s) => (s.argv.includes("ssh") ? { code: 255, stderrToFd: "client_loop: send disconnect: Connection reset by peer (ECONNRESET)\n" } : { code: 0 });
    const run = await lib.startRun({ task: "Scaffold index.html", projectId: "site", source: "owner", team, machine: MACHINE });
    for (let i = 0; i < 500 && lib.getRun(run.id)?.status === "running"; i++) await new Promise((r) => setTimeout(r, 10));
    const settled = lib.getRun(run.id)!;
    expect(settled.status).toBe("failed");
    expect(settled.exitCode).toBe(255);
    expect(settled.retries).toBe(0);
    expect(settled.failureKind ?? null).toBeNull();
    expect(harness()).toHaveLength(1);
    const { remoteRunLost } = await import("@/lib/coding-machines-remote");
    expect(remoteRunLost(settled)).toBe(true);
  });

  it.each([
    ["ended there", 0, false, false],
    ["one that would not end there", 6, true, false],
    ["its connection gone with a restart of the web server", 0, false, true],
  ])("ends a paused run's processes on its machine before its ssh on the box — %s", async (_case, stopCode, warned, restarted) => {
    await readyBox();
    const order: string[] = [];
    answer = (s) => {
      if ((s.argv[s.argv.length - 1] ?? "").includes("clawbox-stop")) {
        order.push("stop on the machine");
        return { code: stopCode, stdout: stopCode === 0 ? "CBM:stopped\n" : "" };
      }
      return { code: 0, never: true };
    };
    spawnMock.mockImplementation((bin: string, argv: string[], opts: { env?: Record<string, string>; stdio?: unknown[] }) => {
      const child = fakeSpawn(bin, argv, opts) as EventEmitter & { kill: (signal?: string) => boolean };
      // The run's ssh on the box: it ends when it is signalled.
      if (argv.includes("ssh")) {
        child.kill = (signal?: string) => {
          order.push(`ssh ${signal}`);
          setImmediate(() => {
            child.emit("exit", null, signal);
            child.emit("close", null, signal);
          });
          return true;
        };
      }
      return child;
    });
    const run = await lib.startRun({ task: "Scaffold index.html", projectId: "site", source: "owner", team, machine: MACHINE });
    // The run's prepared connection lives in memory: a restart takes it, the run's record names its machine still.
    if (restarted) (await import("@/lib/coding-machines-remote")).forgetRemoteSpawn(run.id);
    lib.pauseRun(run.id);
    for (let i = 0; i < 500 && lib.getRun(run.id)?.status === "running"; i++) await new Promise((r) => setTimeout(r, 10));
    const paused = lib.getRun(run.id)!;
    expect(paused.status).toBe("paused");
    expect(order.slice(0, 2)).toEqual(["stop on the machine", "ssh SIGTERM"]);
    const stop = sshCalls().find((s) => (s.argv[s.argv.length - 1] ?? "").includes("clawbox-stop"))!;
    expect(stop.argv[stop.argv.length - 1]).toContain("team-abcdefgh-site");
    expect(JSON.stringify(paused).includes(`Its processes on ${MACHINE.name} could not be stopped there`)).toBe(warned);
  });

  it("says a paused run's processes on its machine are not confirmed stopped when its ssh ends on its own while the stop there is pending", async () => {
    await readyBox();
    let stopChild: (EventEmitter & { stdout: EventEmitter }) | null = null;
    let runChild: EventEmitter | null = null;
    answer = () => ({ code: 0, never: true });
    spawnMock.mockImplementation((bin: string, argv: string[], opts: { env?: Record<string, string>; stdio?: unknown[] }) => {
      const child = fakeSpawn(bin, argv, opts) as EventEmitter & { stdout: EventEmitter };
      if ((argv[argv.length - 1] ?? "").includes("clawbox-stop")) stopChild = child;
      else if (argv.includes("ssh")) runChild = child;
      return child;
    });
    const run = await lib.startRun({ task: "Scaffold index.html", projectId: "site", source: "owner", team, machine: MACHINE });
    lib.pauseRun(run.id);
    for (let i = 0; i < 500 && !stopChild; i++) await new Promise((r) => setTimeout(r, 10));
    expect(stopChild).not.toBeNull();
    // The harness there was ended by the stop: the run's ssh exits on its own, the stop has not answered yet.
    runChild!.emit("exit", 143, null);
    runChild!.emit("close", 143, null);
    for (let i = 0; i < 500 && lib.getRun(run.id)?.status === "running"; i++) await new Promise((r) => setTimeout(r, 10));
    const paused = lib.getRun(run.id)!;
    expect(paused.status).toBe("paused");
    expect(paused.progress.at(-1)).toBe(`Paused, but its processes on ${MACHINE.name} are not confirmed stopped yet: they may still be working there until the stop answers.`);
    // Then the stop answers: the feed says how it ended.
    stopChild!.stdout.emit("data", Buffer.from("CBM:stopped\n"));
    stopChild!.emit("exit", 0, null);
    stopChild!.emit("close", 0, null);
    for (let i = 0; i < 500 && lib.getRun(run.id)!.progress.at(-1)?.startsWith("Paused, but"); i++) await new Promise((r) => setTimeout(r, 10));
    expect(lib.getRun(run.id)!.progress.at(-1)).toBe(`Its processes on ${MACHINE.name} are stopped there now.`);
  });

  it("never starts on the box when its machine cannot be reached", async () => {
    await readyBox();
    machines.acquireMachine.mockResolvedValue({ ok: false, reason: "unreachable" });
    await expect(lib.startRun({ task: "Scaffold index.html", projectId: "site", source: "owner", team, machine: MACHINE })).rejects.toThrow(/could not be reached/);
    expect(harness()).toEqual([]);
  });

  it("never starts on its machine once the owner switched Remote machines off after the placement: it is refused as a machine not ready", async () => {
    await readyBox(false);
    await expect(lib.startRun({ task: "Scaffold index.html", projectId: "site", source: "owner", team, machine: MACHINE })).rejects.toThrow(/switched off.*could not be reached/);
    expect(harness()).toEqual([]);
  });

  it("changes nothing for a run with no machine: the wrapper, its env, the task first on stdin, no ssh prepared", async () => {
    await readyBox();
    // The box's hook script, where a real box has it: a run on the box gets its hooks.
    fs.mkdirSync(path.join(process.env.CLAWBOX_ROOT!, "scripts"), { recursive: true });
    fs.writeFileSync(path.join(process.env.CLAWBOX_ROOT!, "scripts", "coding-run-hook.mjs"), "");
    answer = () => ({ code: 0, never: true });
    const run = await lib.startRun({ task: "Scaffold index.html", projectId: "site", source: "owner", team });
    expect(run).not.toHaveProperty("machine");
    const [s] = harness();
    expect(s.argv.some((a) => a.endsWith("claude-ds"))).toBe(true);
    expect(s.argv).not.toContain("ssh");
    expect(s.argv).toContain("--add-dir");
    // Its hooks as before — the keep-alive Stop hook (the stop guard) among them.
    expect(s.argv).toContain("--settings");
    const settings = s.argv[s.argv.indexOf("--settings") + 1];
    expect(JSON.parse(settings).hooks?.Stop).toBeDefined();
    expect(settings).toContain("keepalive");
    expect(s.env.CLAUDE_DS_PROVIDER).toBe("clawbox-ai");
    expect(s.env.HOME).toBe(process.env.HOME);
    expect(s.stdin[0]).toContain("Scaffold index.html");
    expect(s.stdin.join("")).not.toContain(TOKEN);
    expect(machines.sshCommand).not.toHaveBeenCalled();
    expect(machines.acquireMachine).not.toHaveBeenCalled();
  });
});
