/**
 * The owner's run-history setting through the runs store itself (TASK-1178):
 * what happens to the run that leaves the newest thirty in each of the two
 * modes, what standard does to runs "keep everything" kept, the disk guard,
 * the owner's Clear, the setting's own door, the one-time rewrite of a
 * retired mode (SCA2 C1), and Claude Code's transcript period.
 *
 * Runs are SEEDED into the runs file and the trim is driven by drafting a run
 * (createDraftRun → insertRun), which spawns nothing: the thirty-first record
 * is what matters here, not a harness. One test starts a real (fake) harness,
 * for the settle's part — the stream log goes in every mode.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { saveEnv } from "@/tests/helpers/env";
import { readFirstTurn } from "@/tests/helpers/fake-harness";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const announce = vi.hoisted(() => vi.fn<(run: unknown) => Promise<undefined>>(async () => undefined));
vi.mock("@/lib/coding-agent-notify", () => ({ announceCodingAgent: announce }));
const memAvailable = vi.hoisted(() => vi.fn(async (): Promise<number | null> => 8000));
vi.mock("@/lib/mem-available", () => ({ memAvailableMb: memAvailable }));
vi.mock("@/lib/project-icon", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/project-icon")>()),
  ensureProjectIcon: vi.fn(async () => ({ icon: "skipped", favicon: false })),
}));

type Lib = typeof import("@/lib/coding-agent");
type History = typeof import("@/lib/coding-run-history");

let lib: Lib;
let history: History;
let base: string;
let home: string;
let root: string;
let data: string;
let project: string;
let restore: () => void;

const runsFile = () => path.join(data, "coding-agent-runs.json");
const evidenceOf = (id: string) => path.join(data, "coding-agent-artifacts", id);
const inputsOf = (id: string) => path.join(data, "coding-agent-inputs", id);
const olderFile = (id: string) => path.join(data, "coding-agent-history", `${id}.json`);
const onDisk = (): { id: string; status: string }[] => JSON.parse(fs.readFileSync(runsFile(), "utf-8"));
const idOf = (n: number) => `run-${String(n).padStart(8, "0")}`;

function writeConfig(cfg: Record<string, unknown>): void {
  fs.writeFileSync(path.join(data, "config.json"), JSON.stringify(cfg));
}

function transcriptOf(n: number): string {
  return path.join(home, ".claude-ds", "projects", project.replace(/[^a-zA-Z0-9]/g, "-"), `sess-${n}.jsonl`);
}

/** A settled run as the runs file would hold it, with its evidence, inputs and transcript on disk. */
function runRecord(n: number, over: Record<string, unknown> = {}) {
  const id = idOf(n);
  fs.mkdirSync(evidenceOf(id), { recursive: true });
  fs.writeFileSync(path.join(evidenceOf(id), "shot.png"), `png ${n}`);
  fs.mkdirSync(inputsOf(id), { recursive: true });
  fs.writeFileSync(path.join(inputsOf(id), "in.txt"), `input ${n}`);
  fs.mkdirSync(path.dirname(transcriptOf(n)), { recursive: true });
  fs.writeFileSync(transcriptOf(n), `{"n":${n}}\n`);
  return {
    id,
    task: `Task number ${n}`,
    directory: project,
    status: "completed",
    // Higher n is OLDER: the runs file is newest first.
    startedAt: 10_000_000 - n * 1000,
    completedAt: 10_000_000 - n * 1000 + 500,
    sessionId: `sess-${n}`,
    provider: "clawbox-ai",
    ...over,
  };
}

/** Seed the runs file with runs `from`..`to` (inclusive), newest first. */
function seedLive(from: number, to: number, over: Record<string, unknown> = {}): string[] {
  const records = [];
  for (let n = from; n <= to; n += 1) records.push(runRecord(n, over));
  fs.writeFileSync(runsFile(), JSON.stringify(records));
  return records.map((r) => r.id);
}

/** Runs `from`..`to` already kept as older runs by an earlier mode. */
function seedOlder(from: number, to: number): string[] {
  const ids = [];
  for (let n = from; n <= to; n += 1) {
    expect(history.writeOlderRun(runRecord(n))).toBe(true);
    ids.push(idOf(n));
  }
  return ids;
}

function readyDevice(): void {
  const bin = path.join(home, ".local", "bin");
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, "claude"), "#!/usr/bin/env bash\nexit 0\n", { mode: 0o755 });
  const init = '{"type":"system","subtype":"init","session_id":"sess-live","model":"deepseek-v4-flash","permissionMode":"acceptEdits"}';
  const result = '{"type":"result","subtype":"success","is_error":false,"num_turns":1,"result":"done","session_id":"sess-live"}';
  fs.writeFileSync(path.join(bin, "claude-ds"), ["#!/usr/bin/env bash", readFirstTurn(), `echo '${init}'`, `echo '${result}'`, "exit 0"].join("\n"), { mode: 0o755 });
}

function lowDisk() {
  return vi.spyOn(fs, "statfsSync").mockImplementation((() => ({
    type: 0, bsize: 4096, blocks: 1_000_000, bfree: 10, bavail: 10, files: 0, ffree: 0,
  })) as unknown as typeof fs.statfsSync);
}

const draft = () => lib.createDraftRun({ task: "a new run", projectId: "site", source: "owner" });

beforeEach(async () => {
  restore = saveEnv("HOME", "CLAWBOX_ROOT", "USER", "LOGNAME", "SESSION_SECRET", "CLAWBOX_MCP_TOKEN", "CLAUDE_DS_CONFIG_DIR");
  base = fs.mkdtempSync(path.join(os.tmpdir(), "history-retention-"));
  home = path.join(base, "home");
  root = path.join(home, "clawbox");
  data = path.join(root, "data");
  fs.mkdirSync(data, { recursive: true });
  process.env.HOME = home;
  process.env.CLAWBOX_ROOT = root;
  process.env.SESSION_SECRET = "the-web-servers-secret";
  process.env.CLAWBOX_MCP_TOKEN = "the-mcp-bearer-token-value";
  delete process.env.CLAUDE_DS_CONFIG_DIR;
  project = path.join(data, "code-projects", "site");
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(project, "project.json"), JSON.stringify({ projectId: "site", name: "site" }));
  writeConfig({});
  vi.resetModules();
  lib = await import("@/lib/coding-agent");
  history = await import("@/lib/coding-run-history");
  history.invalidateUsage();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await lib._resetCodingAgentStateForTests();
  restore();
  fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

describe("standard — the default", () => {
  it("trims a box that never touched the setting exactly as before, without asking the disk", async () => {
    const ids = seedLive(0, 29);
    const statfs = vi.spyOn(fs, "statfsSync");
    const made = await draft();
    const list = onDisk();
    expect(list).toHaveLength(30);
    expect(list[0].id).toBe(made.id);
    expect(list.map((r) => r.id)).not.toContain(ids[29]);
    expect(fs.existsSync(evidenceOf(ids[29]))).toBe(false);
    expect(fs.existsSync(inputsOf(ids[29]))).toBe(false);
    expect(fs.existsSync(evidenceOf(ids[28]))).toBe(true);
    // Nothing new on the flash: no older runs, and the transcript is Claude
    // Code's to expire, as it always was.
    expect(fs.existsSync(path.join(data, "coding-agent-history"))).toBe(false);
    expect(fs.existsSync(path.join(data, "coding-agent-archive"))).toBe(false);
    expect(fs.existsSync(transcriptOf(29))).toBe(true);
    expect(statfs).not.toHaveBeenCalled();
    expect(lib.getRun(ids[29])).toBeNull();
    expect((await lib.getCodingAgentStatus()).historyRetention).toBe("standard");
  });

  it("trims a gave-up run whose folder is gone, and keeps one whose folder is there", async () => {
    // Clear already made this exception; the trim did not, and 22 of the 40
    // gave_up records on the owner's box named folders that no longer existed —
    // nothing could resume them, and the runs file never trimmed.
    const records = [];
    for (let n = 0; n <= 29; n += 1) {
      records.push(runRecord(n, n >= 28 ? { status: "gave_up", directory: n === 29 ? path.join(data, "gone") : project } : {}));
    }
    fs.writeFileSync(runsFile(), JSON.stringify(records));
    const made = await draft();
    const list = onDisk();
    expect(list).toHaveLength(30);
    expect(list[0].id).toBe(made.id);
    expect(list.map((r) => r.id)).not.toContain(idOf(29));
    expect(list.map((r) => r.id)).toContain(idOf(28));
    expect(fs.existsSync(evidenceOf(idOf(29)))).toBe(false);
    expect(fs.existsSync(evidenceOf(idOf(28)))).toBe(true);
    // Compact: the file is rewritten every few seconds while a run streams.
    expect(fs.readFileSync(runsFile(), "utf-8")).not.toContain("\n");
  });

  it("never drops a held run, in any mode", async () => {
    for (const mode of ["standard", "everything"]) {
      writeConfig({ coding_agent_history_retention: mode });
      const ids = seedLive(0, 29, { status: "paused" });
      await lib._resetCodingAgentStateForTests();
      await draft();
      expect(onDisk()).toHaveLength(31);
      expect(fs.existsSync(evidenceOf(ids[29]))).toBe(true);
      expect(fs.existsSync(olderFile(ids[29]))).toBe(false);
    }
  });
});

describe("keep everything", () => {
  it("keeps the run leaving the live thirty as an older run, evidence and inputs in place", async () => {
    writeConfig({ coding_agent_history_retention: "everything" });
    const ids = seedLive(0, 30);
    await draft();
    // The runs file is still thirty settled records, beside the draft: the older run is in a file of its own.
    expect(onDisk()).toHaveLength(31);
    expect(onDisk().map((r) => r.id)).not.toContain(ids[30]);
    expect(fs.existsSync(olderFile(ids[30]))).toBe(true);
    expect(fs.statSync(olderFile(ids[30])).mode & 0o777).toBe(0o600);
    expect(fs.existsSync(evidenceOf(ids[30]))).toBe(true);
    expect(fs.existsSync(inputsOf(ids[30]))).toBe(true);
    // It opens like any other run.
    expect(lib.getRun(ids[30])).toMatchObject({ id: ids[30], status: "completed", task: "Task number 30" });
    expect(lib.listOlderRuns()).toMatchObject({ total: 1, runs: [{ id: ids[30] }] });
  });

  it("never deletes a run", async () => {
    writeConfig({ coding_agent_history_retention: "everything" });
    seedLive(0, 30);
    seedOlder(31, 200);
    await draft();
    expect(history.olderRunIndex()).toHaveLength(171);
    expect(fs.existsSync(evidenceOf(idOf(200)))).toBe(true);
  });

  it("pages the older runs newest first and narrows them to a project", async () => {
    writeConfig({ coding_agent_history_retention: "everything" });
    seedLive(0, 29);
    seedOlder(30, 44);
    const other = path.join(base, "elsewhere");
    history.writeOlderRun(runRecord(45, { directory: path.join(other, ".clawbox", "worktrees", "run-x"), worktree: { path: path.join(other, ".clawbox", "worktrees", "run-x"), branch: "b", base: "main", project: other } }));
    const page = lib.listOlderRuns({ offset: 5, limit: 5 });
    expect(page.total).toBe(16);
    expect(page.runs.map((r) => r.id)).toEqual([35, 36, 37, 38, 39].map(idOf));
    expect(lib.listOlderRuns({ project: other })).toMatchObject({ total: 1, runs: [{ id: idOf(45) }] });
    expect(lib.listOlderRuns({ project })).toMatchObject({ total: 15 });
  });
});

describe("the runs the app asks for (TASK-4111)", () => {
  it("hold every one that is still being checked, however old, and the one a held checker looks at; the queue pushes none out", () => {
    const pr = { phase: "waiting", startedAt: 1, number: 7, url: "https://github.com/acme/site/pull/7", branch: "b", base: "main", detail: null, checks: { passed: 0, failed: 0, pending: 1 } };
    const acceptance = { state: "checking", minFiles: 3, given: true, checks: [{ id: "c1", text: "It works", evidence: "test", origin: "owner" }], results: [], rounds: 1, fixRounds: 0, drafts: 0, outside: [], checkerRunId: null, checkedAt: null, note: null, chain: null, checkout: null };
    const queued = { status: "queued", completedAt: null, queued: { at: 1, start: { kind: "run", task: "x" } } };
    // Newest first: two in the queue, the newest two that ended, and what is older than these.
    const more: Record<number, Record<string, unknown>> = { 0: queued, 1: queued, 5: { acceptance }, 6: { pr }, 7: { status: "paused", reviewLoopOf: idOf(8) } };
    fs.writeFileSync(runsFile(), JSON.stringify([0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => runRecord(n, more[n]))));
    expect(lib.listRuns(2).map((r) => r.id)).toEqual([0, 1, 2, 3, 5, 6, 7, 8].map(idOf));
  });
});

/**
 * A run that gave up holds a session its card can resume, so the trim kept
 * every one of them and they filled the live list (TASK-4084). Where a leaving
 * run is MOVED, not deleted, it leaves like any finished run, and a resume
 * takes it back.
 */
describe("runs that gave up (TASK-4084)", () => {
  const everything = { coding_agent_history_retention: "everything" };
  const ready = { clawai_token: "claw_test_token", clawai_tier: "flash", coding_agent_enabled: true };
  const copyOf = (n: number) => path.join(project, ".clawbox", "worktrees", idOf(n));
  /** Runs that gave up, each in a copy of its own with unfinished work in it. */
  function seedGaveUp(from: number, to: number, over: (n: number) => Record<string, unknown> = () => ({})): string[] {
    const records = [];
    for (let n = from; n <= to; n += 1) {
      fs.mkdirSync(copyOf(n), { recursive: true });
      fs.writeFileSync(path.join(copyOf(n), "work.txt"), `work ${n}`);
      records.push(runRecord(n, {
        status: "gave_up", resumable: true, error: "gave up", directory: copyOf(n),
        worktree: { path: copyOf(n), branch: `clawbox/${idOf(n)}`, base: "main", project },
        ...over(n),
      }));
    }
    fs.writeFileSync(runsFile(), JSON.stringify(records));
    return records.map((r) => r.id);
  }
  const listed = () => onDisk().map((r) => r.id);

  it("move to the older history past the newest thirty settled runs, whatever these ended as, nothing of theirs deleted", async () => {
    writeConfig(everything);
    const ids = seedGaveUp(0, 34, (n) => (n % 3 === 0 ? { status: "completed", error: null } : {}));
    const made = await draft();
    // The newest thirty settled runs, and the draft beside them.
    expect(listed()).toEqual([made.id, ...ids.slice(0, 30)]);
    for (let n = 30; n <= 34; n += 1) {
      const id = ids[n];
      expect(fs.existsSync(olderFile(id)), id).toBe(true);
      expect(lib.getRun(id)).toMatchObject({ id, task: `Task number ${n}`, status: n % 3 === 0 ? "completed" : "gave_up", sessionId: `sess-${n}`, worktree: { path: copyOf(n), branch: `clawbox/${id}` } });
      expect(fs.readFileSync(path.join(evidenceOf(id), "shot.png"), "utf-8")).toBe(`png ${n}`);
      expect(fs.readFileSync(path.join(inputsOf(id), "in.txt"), "utf-8")).toBe(`input ${n}`);
      expect(fs.readFileSync(path.join(copyOf(n), "work.txt"), "utf-8")).toBe(`work ${n}`);
      expect(fs.existsSync(transcriptOf(n))).toBe(true);
    }
    expect(lib.listOlderRuns().runs.map((r) => r.id)).toEqual(ids.slice(30));
  });

  it("a list hundreds had filled is thirty again at the next run, its index written once", async () => {
    writeConfig(everything);
    const ids = seedGaveUp(0, 281);
    const renames = vi.spyOn(fs, "renameSync");
    const made = await draft();
    const indexWrites = renames.mock.calls.filter(([, to]) => path.basename(String(to)) === "index.json").length;
    renames.mockRestore();
    expect(listed()).toEqual([made.id, ...ids.slice(0, 30)]);
    expect(history.olderRunIndex().map((e) => e.id)).toEqual(ids.slice(30));
    expect(indexWrites).toBe(1);
    for (const id of ids) expect(fs.existsSync(evidenceOf(id)), id).toBe(true);
  });

  it("stay listed while something still waits on them: a pull request, a question to the owner, a notice to the assistant, a process left running", async () => {
    writeConfig(everything);
    const ids = seedGaveUp(0, 39, (n) => (
      n === 39 ? { pr: { phase: "waiting", startedAt: 1, number: 7, url: "https://github.com/acme/site/pull/7", branch: "b", base: "main", detail: null, checks: { passed: 0, failed: 0, pending: 1 } } }
        : n === 38 ? { capWake: { at: 5, told: false } }
          : n === 37 ? { leftover: true }
            : {}));
    const { openDecision } = await import("@/lib/coding-decisions");
    expect(openDecision({ key: `deliverable:${ids[36]}`, kind: "capped", reason: "deliverableMissing", runId: ids[36], ask: "Try again?", unblocks: "the run", choices: [{ id: "tryAgain", label: "Try again" }], effect: "resumeRun" } as Parameters<typeof openDecision>[0])).toMatchObject({ runId: ids[36], status: "open" });
    const made = await draft();
    expect(listed()).toEqual([made.id, ...ids.slice(0, 30), ...ids.slice(36)]);
    expect(history.olderRunIndex().map((e) => e.id)).toEqual(ids.slice(30, 36));
  });

  it("stay listed while they wait on the assistant alone, so the owner is still asked when nothing comes (TASK-4088)", async () => {
    writeConfig(everything);
    const at = Date.now();
    const fixRounds = { used: 1, max: 1, bySource: { checker: 1 }, stop: { source: "checker", rounds: 1, max: 1, openPoint: "c1", taskId: null, at } };
    const ids = seedGaveUp(0, 34, (n) => (
      n === 34 ? { capWake: { at, told: true }, fixRounds }
        : n === 33 ? { asks: [{ text: "Which branch?", at, told: true }] }
          // The owner has their card already: nothing waits on the assistant alone.
          : n === 32 ? { capWake: { at, told: true, owner: true }, fixRounds }
            // Its folder is gone: there is nothing left to help with.
            : n === 31 ? { capWake: { at, told: true }, fixRounds, directory: path.join(base, "gone"), worktree: null }
              : {}));
    const made = await draft();
    expect(listed()).toEqual([made.id, ...ids.slice(0, 30), ids[33], ids[34]]);
    expect(history.olderRunIndex().map((e) => e.id)).toEqual(ids.slice(30, 33));
  });

  it.each(["everything", "standard"])("a completed one that waits on the assistant stays listed too: at its review loop's cap, or with a question (%s, TASK-4088)", async (mode) => {
    if (mode === "everything") writeConfig(everything);
    const at = Date.now();
    const atLoopCap = {
      review: { state: "needs_owner", round: 2, maxRounds: 2, prNumber: 7, base: "main", checks: [] },
      fixRounds: { used: 2, max: 2, bySource: { review_loop: 2 }, stop: { source: "review_loop", rounds: 2, max: 2, openPoint: "the build is red", taskId: null, at } },
      capWake: { at, told: true },
    };
    const ids = seedGaveUp(0, 34, (n) => ({
      status: "completed", error: null,
      ...(n === 34 ? atLoopCap : n === 33 ? { asks: [{ text: "Which branch?", at, told: true }] } : n === 32 ? { ...atLoopCap, capWake: { at, told: true, owner: true } } : {}),
    }));
    const made = await draft();
    const now = listed();
    expect(now[0]).toBe(made.id);
    expect(now).toEqual(expect.arrayContaining([ids[33], ids[34]]));
    expect(now).not.toContain(ids[32]);
    expect(lib.getRun(ids[34])).toMatchObject({ capWake: { told: true }, review: { state: "needs_owner" } });
  });

  it("the assistant's help reaches a moved one that stopped at its cap: fresh fix rounds, as on the live list (TASK-4088)", async () => {
    readyDevice();
    writeConfig({ ...ready, ...everything, coding_agent_review_rounds: 2 });
    const stop = { source: "checker", rounds: 2, max: 2, openPoint: "GET /health answers 200", at: 5 };
    const ids = seedLive(0, 34, { status: "gave_up", resumable: true, fixRounds: { used: 2, max: 2, bySource: { checker: 2 }, stop } });
    await draft();
    expect(fs.existsSync(olderFile(ids[34]))).toBe(true);
    const helped = await lib.helpCappedRun(ids[34], "Mount /health.");
    expect(helped).toMatchObject({ id: ids[34], status: "running", fixRounds: { used: 1, max: 2, stop: null } });
    expect(helped.helpRounds).toMatchObject([{ guidance: "Mount /health.", open: "GET /health answers 200." }]);
    await lib.waitForRun(ids[34], 15_000);
  });

  it("one that could not be written to the older history stays listed, with everything it has", async () => {
    writeConfig(everything);
    const ids = seedGaveUp(0, 31);
    fs.mkdirSync(`${olderFile(ids[31])}.tmp`, { recursive: true });
    vi.spyOn(console, "error").mockImplementation(() => {});
    const made = await draft();
    expect(listed()).toEqual([made.id, ...ids.slice(0, 30), ids[31]]);
    expect(fs.existsSync(evidenceOf(ids[31]))).toBe(true);
    expect(fs.existsSync(olderFile(ids[30]))).toBe(true);
  });

  it("Resume carries a moved one on in place: the same run, back on the live list with its evidence", async () => {
    readyDevice();
    writeConfig({ ...ready, ...everything });
    const ids = seedLive(0, 34, { status: "gave_up", resumable: true });
    await draft();
    expect(fs.existsSync(olderFile(ids[34]))).toBe(true);
    const resumed = await lib.resumeRun(ids[34]);
    expect(resumed).toMatchObject({ id: ids[34], status: "running", sessionId: "sess-34" });
    // On the live list alone, never in both.
    expect(listed().filter((id) => id === ids[34])).toHaveLength(1);
    expect(fs.existsSync(olderFile(ids[34]))).toBe(false);
    expect(lib.listOlderRuns().runs.map((r) => r.id)).not.toContain(ids[34]);
    expect((await lib.waitForRun(ids[34], 15_000))?.status).toBe("completed");
    expect(fs.existsSync(path.join(evidenceOf(ids[34]), "shot.png"))).toBe(true);
  });

  it("accepting a moved one as it is ends it completed, back on the live list; one that cannot be accepted stays where it was (TASK-4087)", async () => {
    writeConfig(everything);
    const acceptance = {
      minFiles: 3, given: true, checks: [{ id: "c1", text: "npm test passes", evidence: "test", origin: "owner" }], state: "failed",
      results: [{ id: "c1", result: "fail", evidence: "1 failing", checkedAt: 5 }], rounds: 2, fixRounds: 1, drafts: 0, outside: [], checkerRunId: null, checkedAt: 5, note: null, chain: null, checkout: null,
    };
    const ids = seedGaveUp(0, 34, (n) => (n === 33 ? {} : { acceptance }));
    await draft();
    const [none, id] = [ids[33], ids[34]];
    expect(fs.existsSync(olderFile(id))).toBe(true);
    // It gave up on something else than its checks: nothing to accept.
    expect(() => lib.acceptRun(none, "owner", null)).toThrow(expect.objectContaining({ code: "not_acceptable" }));
    expect(fs.existsSync(olderFile(none))).toBe(true);
    expect(listed()).not.toContain(none);

    expect(lib.acceptRun(id, "owner", null)).toMatchObject({ id, status: "completed", acceptance: { state: "accepted", accepted: { by: "owner", reason: null } } });
    expect(onDisk().find((r) => r.id === id)).toMatchObject({ status: "completed", acceptance: { state: "accepted", results: acceptance.results } });
    expect(fs.existsSync(olderFile(id))).toBe(false);
    expect(fs.readFileSync(path.join(copyOf(34), "work.txt"), "utf-8")).toBe("work 34");
    expect(announce).not.toHaveBeenCalled();
    // History like any finished run from here: moved again at the next run, as accepted.
    await draft();
    expect(lib.getRun(id)).toMatchObject({ status: "completed", acceptance: { state: "accepted", accepted: { by: "owner" } } });
  });

  it("a new run can still continue a moved one (resumeRunId), started or queued", async () => {
    readyDevice();
    // The harness holds its turn until the test lets it end.
    const gate = path.join(base, "go");
    const harness = path.join(home, ".local", "bin", "claude-ds");
    fs.writeFileSync(harness, fs.readFileSync(harness, "utf-8").replace(`echo '{"type":"result"`, `for i in $(seq 1 600); do [ -f '${gate}' ] && break; sleep 0.05; done\n$&`));
    writeConfig({ ...ready, ...everything, coding_agent_max_parallel_runs: 1 });
    const ids = seedLive(0, 34, { status: "gave_up", resumable: true, originSessionKey: "main" });
    await draft();
    try {
      const first = await lib.startOrQueueRun({ task: "carry on", resumeRunId: ids[34], source: "agent" });
      expect(first).toMatchObject({ queued: false, run: { resumedFrom: ids[34], directory: project, originSessionKey: "main" } });
      const second = await lib.startOrQueueRun({ task: "carry on too", resumeRunId: ids[33], source: "agent" });
      expect(second).toMatchObject({ queued: true, run: { resumedFrom: ids[33], originSessionKey: "main" } });
      expect(listed()).toEqual(expect.arrayContaining([ids[33], ids[34]]));
      fs.writeFileSync(gate, "");
      expect((await lib.waitForRun(first.run.id, 15_000))?.status).toBe("completed");
      await vi.waitFor(() => expect(lib.getRun(second.run.id)?.status).toBe("completed"), { timeout: 15_000, interval: 50 });
      for (const n of [33, 34]) {
        expect(lib.getRun(ids[n])).toMatchObject({ status: "gave_up", sessionId: `sess-${n}` });
        expect(fs.existsSync(evidenceOf(ids[n]))).toBe(true);
      }
    } finally {
      fs.writeFileSync(gate, "");
    }
  });

  it("a moved one can still be told something before it is resumed, and its copy removed", async () => {
    writeConfig(everything);
    const ids = seedGaveUp(0, 34);
    // Its folder is gone already; the owner's button records it.
    fs.rmSync(copyOf(33), { recursive: true });
    await draft();
    expect(fs.existsSync(olderFile(ids[33]))).toBe(true);
    expect(lib.queueRunMessage(ids[34], "mind the header").delivery).toBe("next_start");
    expect(lib.getRun(ids[34])?.messages.map((m) => m.text)).toEqual(["mind the header"]);
    expect(listed()).toContain(ids[34]);
    const after = await lib.removeRunWorktreeFor(ids[33]);
    expect(after.worktree?.removed).toBe(true);
    expect(lib.getRun(ids[33])?.worktree?.removed).toBe(true);
  });

  it("only one that gave up is taken back: an older run that is over still cannot be resumed", async () => {
    writeConfig(everything);
    seedLive(0, 29);
    const [over] = seedOlder(30, 30);
    await expect(lib.resumeRun(over)).rejects.toThrow(/no coding run with that id/);
    expect(fs.existsSync(olderFile(over))).toBe(true);
  });

  it("are kept in the live list as before under standard, and while the disk is low: leaving means deletion there", async () => {
    for (const low of [false, true]) {
      writeConfig(low ? everything : {});
      await lib._resetCodingAgentStateForTests();
      const ids = seedGaveUp(0, 39);
      const spy = low ? lowDisk() : null;
      await draft();
      spy?.mockRestore();
      expect(listed(), String(low)).toHaveLength(41);
      for (const id of ids) {
        expect(fs.existsSync(evidenceOf(id)), id).toBe(true);
        expect(fs.existsSync(olderFile(id)), id).toBe(false);
      }
    }
  });

  it("a moved one outlives a change to standard and the owner's Clear while its folder is there, as a listed one does", async () => {
    writeConfig(everything);
    const ids = seedGaveUp(0, 34, (n) => (n === 32 ? { directory: path.join(data, "gone"), worktree: null } : {}));
    const finished = seedOlder(35, 36);
    await draft();
    await lib.setHistoryRetention("standard");
    await draft();
    // Standard takes what is over, and the one nothing can resume.
    for (const id of [...finished, ids[32]]) expect(fs.existsSync(evidenceOf(id)), id).toBe(false);
    const kept = [30, 31, 33, 34].map((n) => ids[n]);
    expect(history.olderRunIndex().map((e) => e.id)).toEqual(kept);
    for (const id of kept) expect(fs.existsSync(evidenceOf(id)), id).toBe(true);
    // The Clear leaves the listed ones alone, and these with them.
    expect(lib.clearFinishedRuns()).toBe(0);
    expect(history.olderRunIndex().map((e) => e.id)).toEqual(kept);
  });
});

describe("a retired mode (SCA2 C1)", () => {
  const config = () => JSON.parse(fs.readFileSync(path.join(data, "config.json"), "utf-8"));

  it("reads extended and archive as everything, and rewrites the setting once, the retired N with it", async () => {
    for (const retired of ["extended", "archive"]) {
      writeConfig({ coding_agent_history_retention: retired, coding_agent_history_limit: 300 });
      await lib._resetCodingAgentStateForTests();
      expect((await lib.getHistoryPolicy()).mode, retired).toBe("everything");
      expect(config(), retired).toEqual({ coding_agent_history_retention: "everything" });
      // And behaves as everything: the leaving run is kept, not deleted.
      const ids = seedLive(0, 30);
      await draft();
      expect(fs.existsSync(olderFile(ids[30])), retired).toBe(true);
    }
  });

  it("reads a value it does not know as standard, and clears it", async () => {
    writeConfig({ coding_agent_history_retention: "forever" });
    expect((await lib.getHistoryPolicy()).mode).toBe("standard");
    expect(config()).toEqual({});
    // Nothing to rewrite for a current value, or an absent one.
    writeConfig({ coding_agent_history_retention: "everything", other: 1 });
    expect((await lib.getHistoryPolicy()).mode).toBe("everything");
    expect(config()).toEqual({ coding_agent_history_retention: "everything", other: 1 });
  });

  it("the status reads a retired mode the same way", async () => {
    writeConfig({ coding_agent_history_retention: "archive" });
    const status = await lib.getCodingAgentStatus();
    expect(status.historyRetention).toBe("everything");
    expect((status as unknown as Record<string, unknown>).historyLimit).toBeUndefined();
  });
});

describe("leaving a mode that kept more", () => {
  it("standard deletes the older runs at the next run — not when the setting is saved", async () => {
    writeConfig({ coding_agent_history_retention: "everything" });
    seedLive(0, 29);
    const older = seedOlder(30, 39);
    await lib.setHistoryRetention("standard");
    // Saved, and nothing deleted yet: a mis-tap can still be taken back.
    expect(history.olderRunIndex()).toHaveLength(10);
    await draft();
    expect(history.olderRunIndex()).toHaveLength(0);
    for (const id of older) expect(fs.existsSync(evidenceOf(id))).toBe(false);
    expect(fs.existsSync(path.join(data, "coding-agent-archive"))).toBe(false);
  });
});

describe("the disk guard", () => {
  it("deletes the leaving run as standard would, instead of keeping it", async () => {
    writeConfig({ coding_agent_history_retention: "everything" });
    const ids = seedLive(0, 29);
    const spy = lowDisk();
    await draft();
    spy.mockRestore();
    expect(fs.existsSync(olderFile(ids[29]))).toBe(false);
    expect(fs.existsSync(evidenceOf(ids[29]))).toBe(false);
  });

  it("stops the history growing without purging what is already kept", async () => {
    writeConfig({ coding_agent_history_retention: "everything" });
    seedLive(0, 29);
    const older = seedOlder(30, 34);
    lowDisk();
    await draft();
    // Older runs already kept are not deleted while the disk is low: purging
    // them is not what the guard is for.
    expect(history.olderRunIndex().map((e) => e.id)).toEqual(older);
    expect((await lib.runHistorySummary()).disk.low).toBe(true);
  });
});

describe("the owner's Clear", () => {
  it("shows what it freed at once, not after the usage cache expires", async () => {
    seedLive(0, 2);
    const before = await lib.runHistorySummary();
    expect(before.usage!.evidence).toBeGreaterThan(0);
    expect(lib.clearFinishedRuns()).toBe(3);
    const after = await lib.runHistorySummary();
    expect(after.usage!.evidence).toBe(0);
    expect(after.counts.live).toBe(0);
  });

  it("deletes the finished runs, older runs included, and keeps what is held", async () => {
    writeConfig({ coding_agent_history_retention: "everything" });
    const live = seedLive(0, 3);
    const records = onDisk();
    records[0].status = "paused";
    fs.writeFileSync(runsFile(), JSON.stringify(records));
    const older = seedOlder(4, 5);
    expect(lib.clearFinishedRuns()).toBe(5);
    expect(onDisk().map((r) => r.id)).toEqual([live[0]]);
    expect(history.olderRunIndex()).toEqual([]);
    for (const id of [...live.slice(1), ...older]) expect(fs.existsSync(evidenceOf(id))).toBe(false);
    expect(fs.existsSync(evidenceOf(live[0]))).toBe(true);
  });
});

describe("the setting's door", () => {
  const ds = () => path.join(home, ".claude-ds", "settings.json");
  const own = () => path.join(home, ".claude", "settings.json");
  // A `local` run's own Claude Code state (TASK-2501 PR-E): its transcripts follow the mode too.
  const local = () => path.join(home, ".claude-ds-local", "settings.json");
  const readJson = (file: string) => JSON.parse(fs.readFileSync(file, "utf-8"));

  it("refuses what the box does not offer — the retired modes included — before saving anything", async () => {
    for (const bad of ["forever", "extended", "archive", 3, undefined]) {
      await expect(lib.setHistoryRetention(bad)).rejects.toThrow(/one of: standard, everything/);
    }
    expect(JSON.parse(fs.readFileSync(path.join(data, "config.json"), "utf-8"))).toEqual({});
  });

  it("tells Claude Code to keep transcripts under keep everything, and hands the period back after", async () => {
    fs.mkdirSync(path.dirname(ds()), { recursive: true });
    fs.writeFileSync(ds(), JSON.stringify({ model: "deepseek-v4-flash" }));
    const change = await lib.setHistoryRetention("everything");
    expect(change.policy.mode).toBe("everything");
    expect(change.transcripts.map((t) => t.state)).toEqual(["kept", "kept", "kept"]);
    expect(readJson(ds())).toEqual({ model: "deepseek-v4-flash", cleanupPeriodDays: 36_500 });
    expect(readJson(own())).toEqual({ cleanupPeriodDays: 36_500 });
    expect(readJson(local())).toEqual({ cleanupPeriodDays: 36_500 });
    const status = await lib.getCodingAgentStatus();
    expect(status).toMatchObject({ historyRetention: "everything", historyLiveKept: 30 });
    // The extended N went with its mode (SCA2 C1), its choices before it (SCA C3).
    expect((status as { historyLimit?: unknown }).historyLimit).toBeUndefined();
    expect((status as { historyLimits?: unknown }).historyLimits).toBeUndefined();

    const back = await lib.setHistoryRetention("standard");
    expect(back.policy).toEqual({ mode: "standard" });
    expect(readJson(ds())).toEqual({ model: "deepseek-v4-flash" });
    expect(readJson(own())).toEqual({});
    expect(readJson(local())).toEqual({});
  });

  it("start over puts the setting back and hands Claude Code its period back", async () => {
    await lib.setHistoryRetention("everything");
    await lib.resetCodingAgentSetup();
    expect((await lib.getHistoryPolicy()).mode).toBe("standard");
    expect(readJson(ds())).toEqual({});
  });
});

describe("the settle", () => {
  it("removes a settled run's stream log in every mode — the archive that kept it is gone", async () => {
    for (const mode of ["everything", "standard"]) {
      readyDevice();
      writeConfig({ clawai_token: "claw_test_token", clawai_tier: "flash", coding_agent_enabled: true, coding_agent_history_retention: mode });
      const started = await lib.startRun({ task: `settle under ${mode}`, projectId: "site", source: "agent" });
      const done = await lib.waitForRun(started.id, 15_000);
      expect(done?.status, mode).toBe("completed");
      await lib._resetCodingAgentStateForTests();
      expect(fs.existsSync(path.join(data, "coding-agent-streams", `${started.id}.jsonl`)), mode).toBe(false);
    }
  });
});
