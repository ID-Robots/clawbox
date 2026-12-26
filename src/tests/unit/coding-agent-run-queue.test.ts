/**
 * A run beyond the owner's `coding_agent_max_parallel_runs` is QUEUED, not
 * refused (owner's brief, 2026-10-11): persisted, started by the box itself in
 * the order asked when a slot frees — under the id the caller was given —
 * across a web-server restart, and taken out of the queue by the owner alone.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { saveEnv } from "@/tests/helpers/env";
import { readFirstTurn } from "@/tests/helpers/fake-harness";
import { listCodingStarts, resetCodingStartsForTests } from "@/lib/coding-run-starts";

vi.setConfig({ testTimeout: 40_000, hookTimeout: 40_000 });

// The chat that queued a run hears when it ends without ever starting (TASK-2132).
const chatNotice = vi.hoisted(() => vi.fn<(run: { id: string; status: string }) => Promise<undefined>>(async () => undefined));
vi.mock("@/lib/coding-agent-notify", () => ({ announceCodingAgent: vi.fn(async () => undefined), announceCodingRunToChat: chatNotice }));
vi.mock("@/lib/browser-sessions", () => ({ closeSessionsForRun: vi.fn(async () => 0) }));
vi.mock("@/lib/project-icon", () => ({ ensureProjectIcon: vi.fn(async () => ({ icon: "skipped", favicon: false })) }));
vi.mock("@/lib/mem-available", () => ({ memAvailableMb: vi.fn(async () => 8000) }));
// The box's own engine answers (TASK-2501 PR-E): under the lock it is the only
// provider, and a queued run on it is the one that must still start.
const cloudLocked = vi.hoisted(() => vi.fn(async () => false));
vi.mock("@/lib/ai-cloud-lock", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ai-cloud-lock")>()),
  isCloudAiLocked: cloudLocked,
}));
vi.mock("@/lib/feature-engine", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/feature-engine")>()),
  cloudAiLockOn: cloudLocked,
}));
const resolveLocalEngine = vi.hoisted(() => vi.fn());
vi.mock("@/lib/local-engine", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/local-engine")>()),
  resolveLocalEngine,
}));

type Lib = typeof import("@/lib/coding-agent");

let lib: Lib;
let base: string;
let home: string;
let root: string;
let binDir: string;
let projects: string;
let flag: string;
let restore: () => void;

const result = (text: string) => JSON.stringify({ type: "result", subtype: "success", is_error: false, num_turns: 1, result: text, session_id: "sess-1" });

function writeConfig(cfg: Record<string, unknown>): void {
  fs.mkdirSync(path.join(root, "data"), { recursive: true });
  fs.writeFileSync(path.join(root, "data", "config.json"), JSON.stringify(cfg), "utf-8");
}

/** Every run waits for the flag file, so the ones started are genuinely live until the test lets them go. */
function installWrapper(): void {
  fs.writeFileSync(path.join(binDir, "claude"), "#!/usr/bin/env bash\nexit 0\n", { mode: 0o755 });
  fs.writeFileSync(
    path.join(binDir, "claude-ds"),
    ["#!/usr/bin/env bash", readFirstTurn(), `while [ ! -f "${flag}" ]; do sleep 0.05; done`, `echo '${result("done")}'`, "exit 0"].join("\n"),
    { mode: 0o755 },
  );
}

function folder(name: string): string {
  const dir = path.join(projects, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "README.md"), `# ${name}\n`);
  return dir;
}

async function finished(id: string) {
  const run = await lib.waitForRun(id, 20_000);
  if (!run) throw new Error("run vanished");
  return run;
}

const onDisk = () => JSON.parse(fs.readFileSync(path.join(root, "data", "coding-agent-runs.json"), "utf-8")) as Array<{ id: string; status: string; queued?: { at: number; start?: { kind: string; task?: string } } | null }>;

/** Change a finished run's record on disk, and read the store again as a restart does. */
async function editRecord(id: string, fields: Record<string, unknown>): Promise<void> {
  expect(await lib.waitForRunSettled(id, 10_000)).toBe(true);
  const file = path.join(root, "data", "coding-agent-runs.json");
  const list = JSON.parse(fs.readFileSync(file, "utf-8")) as Array<Record<string, unknown>>;
  fs.writeFileSync(file, JSON.stringify(list.map((r) => (r.id === id ? { ...r, ...fields } : r))), "utf-8");
  await lib._resetCodingAgentStateForTests();
  vi.resetModules();
  lib = await import("@/lib/coding-agent");
}

beforeEach(async () => {
  restore = saveEnv("HOME", "CLAWBOX_ROOT", "USER", "LOGNAME", "SESSION_SECRET", "CLAWBOX_MCP_TOKEN");
  base = fs.mkdtempSync(path.join(os.tmpdir(), "coding-queue-"));
  home = path.join(base, "home");
  root = path.join(home, "clawbox");
  binDir = path.join(home, ".local", "bin");
  projects = path.join(home, "Projects");
  flag = path.join(base, "go");
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(projects, { recursive: true });
  process.env.HOME = home;
  process.env.CLAWBOX_ROOT = root;
  // One run at a time: the second ask is the queue's.
  writeConfig({ clawai_token: "claw_test_token", coding_agent_enabled: true, coding_agent_default_directory: projects, coding_agent_max_parallel_runs: 1 });
  installWrapper();
  for (const name of ["alpha", "beta", "gamma", "delta"]) folder(name);
  chatNotice.mockClear();
  cloudLocked.mockReset().mockResolvedValue(false);
  resolveLocalEngine.mockReset().mockResolvedValue({
    kind: "clawext",
    model: "dsv41-flash",
    modelRef: "clawext/dsv41-flash",
    chatUrl: "http://192.0.2.9:8899/v1/chat/completions",
    authorization: "Bearer engine-secret-key",
    contextTokens: 1_000_000,
    maxOutputTokens: 32_000,
    parallel: 1,
    imageInput: false,
  });
  resetCodingStartsForTests();
  vi.resetModules();
  lib = await import("@/lib/coding-agent");
});

afterEach(async () => {
  vi.doUnmock("@/lib/config-store");
  fs.writeFileSync(flag, "go");
  await lib._resetCodingAgentStateForTests();
  restore();
  fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

describe("a run beyond the limit", () => {
  it("is queued rather than refused, on disk, with its place — and starts under the same id when the slot frees", async () => {
    const a = await lib.startOrQueueRun({ task: "one", directory: "alpha", source: "owner" });
    expect(a.queued).toBe(false);
    const b = await lib.startOrQueueRun({ task: "two", directory: "beta", source: "agent" });
    expect(b.queued).toBe(true);
    expect(b.run).toMatchObject({ status: "queued", source: "agent", task: "two", queued: { position: 1 } });
    expect(b.run.progress).toContain("Queued — number 1 in line for a slot");
    // Persisted with the request it is started with.
    expect(onDisk().find((r) => r.id === b.run.id)).toMatchObject({ status: "queued", queued: { start: { kind: "new", task: "two" } } });
    // Not live: nothing spawned for it, no slot taken.
    expect(lib.runningCount()).toBe(1);

    fs.writeFileSync(flag, "go");
    await finished(a.run.id);
    await vi.waitFor(() => { expect(lib.getRun(b.run.id)?.status).not.toBe("queued"); }, { timeout: 15_000 });
    const done = await finished(b.run.id);
    expect(done.status).toBe("completed");
    expect(done.progress).toEqual(expect.arrayContaining(["Queued — number 1 in line for a slot", "Started from the queue"]));
    expect(done.queued ?? null).toBeNull();
    // One record, never a second row beside it.
    expect(lib.listRuns().filter((r) => r.id === b.run.id)).toHaveLength(1);
  });

  it("starts the queue in the order asked, and a new ask goes behind it even as a slot frees", async () => {
    const a = await lib.startOrQueueRun({ task: "one", directory: "alpha", source: "owner" });
    const q1 = await lib.startOrQueueRun({ task: "two", directory: "beta", source: "owner" });
    const q2 = await lib.startOrQueueRun({ task: "three", directory: "gamma", source: "owner" });
    expect([q1.run.queued?.position, q2.run.queued?.position]).toEqual([1, 2]);
    expect(lib.queuePosition(q2.run.id)).toBe(2);
    fs.writeFileSync(flag, "go");
    await finished(a.run.id);
    const q3 = await lib.startOrQueueRun({ task: "four", directory: "delta", source: "owner" });
    const runs = [q1, q2, q3].map((x) => x.run.id);
    for (const id of runs) {
      await vi.waitFor(() => { expect(lib.getRun(id)?.status).toBe("completed"); }, { timeout: 20_000 });
    }
    const started = runs.map((id) => lib.getRun(id)!.startedAt);
    expect([...started].sort((x, y) => x - y)).toEqual(started);
  });

  it("is never stopped by a caller — only the owner's cancel takes it out of the queue", async () => {
    await lib.startOrQueueRun({ task: "one", directory: "alpha", source: "owner" });
    const q = await lib.startOrQueueRun({ task: "two", directory: "beta", source: "agent" });
    expect(() => lib.stopRun(q.run.id)).toThrow(/only the owner can cancel a queued run/i);
    const canceled = await lib.cancelQueuedRun(q.run.id);
    expect(canceled).toMatchObject({ status: "stopped", error: "Canceled by the owner before it started.", queued: null });
    expect(canceled.progress).toContain("Canceled by the owner before it started");
    // The chat that was told "queued" hears it was stopped — once, as it ends.
    expect(chatNotice.mock.calls.map(([r]) => [r.id, r.status])).toEqual([[q.run.id, "stopped"]]);
    fs.writeFileSync(flag, "go");
    await lib.pumpRunQueue();
    expect(lib.getRun(q.run.id)?.status).toBe("stopped");
    await lib.cancelQueuedRun(q.run.id);
    expect(chatNotice).toHaveBeenCalledTimes(1);
  });

  it("is started by the boot's pump when it was still waiting at the restart", async () => {
    const a = await lib.startOrQueueRun({ task: "one", directory: "alpha", source: "owner" });
    const q = await lib.startOrQueueRun({ task: "two", directory: "beta", source: "owner" });
    // Gone with the old server before its slot freed: a's record is settled at
    // boot, and the queued one waits on disk for the pump.
    await lib._resetCodingAgentStateForTests();
    vi.resetModules();
    lib = await import("@/lib/coding-agent");
    // The boot, in its order (src/instrumentation.ts): settle what the old
    // server held, then pump the queue.
    await lib.reconcileAfterRestart();
    expect(lib.getRun(q.run.id)).toMatchObject({ status: "queued", queued: { position: 1 } });
    expect(lib.getRun(a.run.id)?.status).not.toBe("running");
    fs.writeFileSync(flag, "go");
    expect(await lib.pumpRunQueue()).toEqual([q.run.id]);
    expect((await finished(q.run.id)).status).toBe("completed");
  });

  it("hands what it was told while it waited to the run when it starts", async () => {
    const a = await lib.startOrQueueRun({ task: "one", directory: "alpha", source: "owner" });
    const q = await lib.startOrQueueRun({ task: "two", directory: "beta", source: "owner" });
    const told = lib.queueRunMessage(q.run.id, "use tabs");
    expect(told.delivery).toBe("next_start");
    fs.writeFileSync(flag, "go");
    await finished(a.run.id);
    await vi.waitFor(() => { expect(lib.getRun(q.run.id)?.status).toBe("completed"); }, { timeout: 15_000 });
    const done = lib.getRun(q.run.id)!;
    expect(done.messages[0]).toMatchObject({ text: "use tabs" });
    expect(typeof done.messages[0].deliveredAt).toBe("number");
  });

  it("settles a queued run whose folder went away when its turn came, and starts the next one", async () => {
    const a = await lib.startOrQueueRun({ task: "one", directory: "alpha", source: "owner" });
    const gone = await lib.startOrQueueRun({ task: "two", directory: "beta", source: "owner" });
    const next = await lib.startOrQueueRun({ task: "three", directory: "gamma", source: "owner" });
    fs.rmSync(path.join(projects, "beta"), { recursive: true, force: true });
    fs.writeFileSync(flag, "go");
    await finished(a.run.id);
    await vi.waitFor(() => { expect(lib.getRun(next.run.id)?.status).toBe("completed"); }, { timeout: 20_000 });
    const failed = lib.getRun(gone.run.id)!;
    expect(failed.status).toBe("failed");
    expect(failed.error).toMatch(/^Its turn in the queue came, and it could not start: /);
    // Its chat hears it failed; the two that ran end through finishRun's notice instead.
    expect(chatNotice.mock.calls.map(([r]) => [r.id, r.status])).toEqual([[gone.run.id, "failed"]]);
  });

  it("does not hold a run on the box's own engine behind a queued cloud run the lock refuses", async () => {
    // The owner queued a cloud run and then turned the local-only AI lock on
    // (TASK-2501 PR-E). The cloud entry's turn comes with the lock on, and it
    // cannot start — but the run they asked for afterwards, on the box's own
    // engine, can. Its place in the queue is behind an entry that will never
    // move, so the pass has to go past that entry rather than retry it.
    const busy = await lib.startOrQueueRun({ task: "one", directory: "alpha", source: "owner" });
    const cloud = await lib.startOrQueueRun({ task: "two", directory: "beta", source: "owner", provider: "clawbox-ai" });
    expect(cloud.run).toMatchObject({ status: "queued", provider: "clawbox-ai" });
    // The lock goes on `ai_cloud_lock` and every reader follows it.
    cloudLocked.mockResolvedValue(true);
    const local = await lib.startOrQueueRun({ task: "three", directory: "gamma", source: "owner", provider: "local" });
    expect(local.run).toMatchObject({ status: "queued", provider: "local" });
    expect([lib.queuePosition(cloud.run.id), lib.queuePosition(local.run.id)]).toEqual([1, 2]);

    fs.writeFileSync(flag, "go");
    await finished(busy.run.id);
    await vi.waitFor(() => { expect(lib.getRun(local.run.id)?.status).toBe("completed"); }, { timeout: 20_000 });
    // The cloud run kept its place, waiting for the lock rather than being
    // settled failed by a turn it could never have taken.
    expect(lib.getRun(cloud.run.id)).toMatchObject({ status: "queued", error: null });
    expect(lib.queuePosition(cloud.run.id)).toBe(1);
  });

  it("does not hold a run on another provider behind a queued OpenAI run whose shared ChatGPT sign-in has expired (TASK-3850)", async () => {
    writeConfig({
      clawai_token: "claw_test_token", coding_agent_enabled: true, coding_agent_default_directory: projects, coding_agent_max_parallel_runs: 1,
      anthropic_api_key: "sk-ant-api03-test-key-000000000000000000", coding_agent_openai_shared_signin: true,
    });
    fs.writeFileSync(path.join(binDir, "codex"), [
      "#!/usr/bin/env bash",
      "cat > /dev/null",
      `echo '{"type":"thread.started","thread_id":"01a1827d-0000-7000-8000-00000000c0de"}'`,
      `echo '{"type":"item.completed","item":{"id":"item_0","type":"agent_message","text":"Done."}}'`,
      `echo '{"type":"turn.completed","usage":{"input_tokens":10,"cached_input_tokens":0,"output_tokens":5}}'`,
    ].join("\n"), { mode: 0o755 });
    // The gateway's copy: a made-up access token that runs out `seconds` from now.
    const codexHome = path.join(root, "data", "coding-agent-codex");
    const shareToken = (seconds: number) => {
      const token = `hdr.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + seconds })).toString("base64url")}.sig`;
      fs.mkdirSync(codexHome, { recursive: true });
      fs.writeFileSync(path.join(codexHome, "auth.json"), JSON.stringify({ auth_mode: "chatgptAuthTokens", OPENAI_API_KEY: null, tokens: { id_token: token, access_token: token, refresh_token: "", account_id: "acct-fixture" } }), { mode: 0o600 });
    };
    shareToken(3600);
    const timers = vi.spyOn(globalThis, "setTimeout");
    try {
      const busy = await lib.startOrQueueRun({ task: "one", directory: "alpha", source: "owner" });
      const openai = await lib.startOrQueueRun({ task: "two", directory: "beta", source: "owner", provider: "openai" });
      const anthropic = await lib.startOrQueueRun({ task: "three", directory: "gamma", source: "owner", provider: "anthropic" });
      expect([openai.run, anthropic.run]).toMatchObject([{ status: "queued", provider: "openai" }, { status: "queued", provider: "anthropic" }]);
      // It runs out while the run waits: OpenClaw does not renew it while idle.
      shareToken(-60);
      timers.mockClear();

      fs.writeFileSync(flag, "go");
      await finished(busy.run.id);
      await vi.waitFor(() => { expect(lib.getRun(anthropic.run.id)?.status).toBe("completed"); }, { timeout: 15_000 });
      await lib.pumpRunQueue();
      // Not failed, and still first in line.
      expect(lib.getRun(openai.run.id)).toMatchObject({ status: "queued", error: null, queued: { position: 1 } });

      // The gateway renewed the token: the retry the pass armed starts the run.
      const retries = timers.mock.calls.flatMap(([retry, ms], i) => (ms === lib.QUEUE_RETRY_MS ? [{ retry: retry as () => void, timer: timers.mock.results[i].value as NodeJS.Timeout }] : []));
      expect(retries).not.toHaveLength(0);
      shareToken(3600);
      for (const { retry, timer } of retries) {
        clearTimeout(timer);
        retry();
      }
      await vi.waitFor(() => { expect(lib.getRun(openai.run.id)?.status).toBe("completed"); }, { timeout: 15_000 });
      expect(lib.getRun(openai.run.id)!.progress).toContain("Started from the queue");
    } finally {
      timers.mockRestore();
    }
  });

  describe("while the shared ChatGPT sign-in has expired for good (TASK-3883)", () => {
    let copy: string;
    let busy: string;
    const queueOpenAI = async (n: number) => {
      for (let i = 1; i <= n; i++) await lib.startOrQueueRun({ task: `openai ${i}`, directory: "beta", source: "owner", provider: "openai" });
    };
    /** Each waiting run as [provider, place, error]. */
    const waiting = () => lib.listRuns().filter((r) => r.status === "queued").map((r) => [r.provider, r.queued?.position, r.error]).sort((a, b) => Number(a[1]) - Number(b[1]));

    beforeEach(async () => {
      writeConfig({
        clawai_token: "claw_test_token", coding_agent_enabled: true, coding_agent_default_directory: projects, coding_agent_max_parallel_runs: 1,
        anthropic_api_key: "sk-ant-api03-test-key-000000000000000000", coding_agent_openai_shared_signin: true,
      });
      fs.writeFileSync(path.join(binDir, "codex"), "#!/usr/bin/env bash\nexit 0\n", { mode: 0o755 });
      copy = path.join(root, "data", "coding-agent-codex", "auth.json");
      fs.mkdirSync(path.dirname(copy), { recursive: true });
      fs.writeFileSync(copy, JSON.stringify({ auth_mode: "chatgptAuthTokens", OPENAI_API_KEY: null, tokens: { id_token: "", access_token: "made-up", refresh_token: "", account_id: "acct-fixture" } }), { mode: 0o600 });
      busy = (await lib.startOrQueueRun({ task: "busy", directory: "alpha", source: "owner" })).run.id;
    });

    // The gateway could not renew it: scripts/codex-auth-mirror.js takes the copy away.
    const signInIsGone = () => fs.rmSync(copy);

    it("starts a queued run on another provider past the OpenAI runs waiting for it", async () => {
      await queueOpenAI(1);
      const anthropic = await lib.startOrQueueRun({ task: "three", directory: "gamma", source: "owner", provider: "anthropic" });
      expect(waiting()).toEqual([["openai", 1, null], ["anthropic", 2, null]]);
      signInIsGone();
      fs.writeFileSync(flag, "go");
      await finished(busy);
      await vi.waitFor(() => { expect(lib.getRun(anthropic.run.id)?.status).toBe("completed"); }, { timeout: 15_000 });
      await lib.pumpRunQueue();
      // Not failed, and still first in line.
      expect(waiting()).toEqual([["openai", 1, null]]);
    });

    it("takes a new run on another provider however many of them wait, and tells a new OpenAI one why it cannot start", async () => {
      await queueOpenAI(12);
      signInIsGone();
      fs.writeFileSync(flag, "go");
      await finished(busy);
      await lib.pumpRunQueue();
      const anthropic = await lib.startOrQueueRun({ task: "three", directory: "gamma", source: "owner", provider: "anthropic" });
      expect((await finished(anthropic.run.id)).status).toBe("completed");
      await expect(lib.startOrQueueRun({ task: "four", directory: "delta", source: "owner", provider: "openai" })).rejects.toMatchObject({ kind: "not_ready", message: expect.stringContaining("OpenAI account is not connected") });
      expect(waiting()).toHaveLength(12);
    });
  });

  it("refuses what a start would refuse, at once, rather than queueing it", async () => {
    await lib.startOrQueueRun({ task: "one", directory: "alpha", source: "owner" });
    await expect(lib.startOrQueueRun({ task: "two", directory: "/etc", source: "owner" })).rejects.toMatchObject({ kind: "invalid" });
    await expect(lib.startOrQueueRun({ task: "   ", directory: "beta", source: "owner" })).rejects.toBeTruthy();
    expect(lib.listRuns().filter((r) => r.status === "queued")).toHaveLength(0);
  });

  it("queues every run asked for on a full box, and the list still shows the one at work", async () => {
    const a = await lib.startOrQueueRun({ task: "one", directory: "alpha", source: "owner" });
    for (let i = 1; i <= 35; i++) {
      const asked = await lib.startOrQueueRun({ task: `waiting ${i}`, directory: "beta", source: "agent" });
      expect(asked).toMatchObject({ queued: true, run: { queued: { position: i } } });
    }
    expect(lib.listRuns(30).find((r) => r.id === a.run.id)?.status).toBe("running");
    expect(lib.listRuns(30).filter((r) => r.status === "queued")).toHaveLength(35);
  });

  it("keeps the run a queued continuation resumes, however many wait behind it, and starts it in its turn", async () => {
    fs.writeFileSync(flag, "go");
    const p = await lib.startOrQueueRun({ task: "build it", directory: "alpha", source: "owner" });
    expect((await finished(p.run.id)).status).toBe("completed");
    fs.rmSync(flag, { force: true });
    const a = await lib.startOrQueueRun({ task: "busy", directory: "beta", source: "owner" });
    const more = await lib.startOrQueueRun({ task: "Go on with it.", resumeRunId: p.run.id, source: "owner" });
    expect(more.queued).toBe(true);
    const behind: string[] = [];
    for (let i = 1; i <= 32; i++) behind.push((await lib.startOrQueueRun({ task: `waiting ${i}`, directory: "gamma", source: "agent" })).run.id);
    // Past the runs file's 30, every other record is held: the original is the one a trim would take.
    expect(lib.getRun(p.run.id)?.status).toBe("completed");
    // …and the list still shows it, past its newest 30.
    expect(lib.listRuns(30).some((r) => r.id === p.run.id)).toBe(true);
    for (const id of behind) await lib.cancelQueuedRun(id);
    fs.writeFileSync(flag, "go");
    await finished(a.run.id);
    await vi.waitFor(() => { expect(lib.getRun(more.run.id)?.status).toBe("completed"); }, { timeout: 20_000 });
  });

  it("keeps the last finished run however many runs wait behind the one at work", async () => {
    fs.writeFileSync(flag, "go");
    const p = await lib.startOrQueueRun({ task: "build it", directory: "alpha", source: "owner" });
    expect((await finished(p.run.id)).status).toBe("completed");
    fs.rmSync(flag, { force: true });
    await lib.startOrQueueRun({ task: "busy", directory: "beta", source: "owner" });
    // 1 finished + 1 working + 31 waiting: past the runs file's 30, but only one record is history.
    for (let i = 1; i <= 31; i++) await lib.startOrQueueRun({ task: `waiting ${i}`, directory: "gamma", source: "agent" });
    expect(lib.getRun(p.run.id)?.status).toBe("completed");
  }, 30_000);

  it("keeps the run a queued continuation resumes when the owner clears the finished runs", async () => {
    fs.writeFileSync(flag, "go");
    const p = await lib.startOrQueueRun({ task: "build it", directory: "alpha", source: "owner" });
    expect((await finished(p.run.id)).status).toBe("completed");
    const done = await lib.startOrQueueRun({ task: "other", directory: "gamma", source: "owner" });
    expect((await finished(done.run.id)).status).toBe("completed");
    fs.rmSync(flag, { force: true });
    const a = await lib.startOrQueueRun({ task: "busy", directory: "beta", source: "owner" });
    const more = await lib.startOrQueueRun({ task: "Go on with it.", resumeRunId: p.run.id, source: "owner" });
    expect(more.queued).toBe(true);
    expect(lib.clearFinishedRuns()).toBe(1);
    expect(lib.getRun(done.run.id)).toBeNull();
    expect(lib.getRun(p.run.id)?.status).toBe("completed");
    fs.writeFileSync(flag, "go");
    await finished(a.run.id);
    await vi.waitFor(() => { expect(lib.getRun(more.run.id)?.status).toBe("completed"); }, { timeout: 20_000 });
  }, 30_000);

  it("keeps a queued run whose folder went away through the owner's Clear, and settles it in its turn", async () => {
    fs.writeFileSync(flag, "go");
    const done = await lib.startOrQueueRun({ task: "other", directory: "gamma", source: "owner" });
    expect((await finished(done.run.id)).status).toBe("completed");
    fs.rmSync(flag, { force: true });
    const a = await lib.startOrQueueRun({ task: "busy", directory: "alpha", source: "owner" });
    const gone = await lib.startOrQueueRun({ task: "two", directory: "beta", source: "owner" });
    fs.rmSync(path.join(projects, "beta"), { recursive: true, force: true });
    expect(lib.clearFinishedRuns()).toBe(1);
    expect(lib.getRun(gone.run.id)?.status).toBe("queued");
    fs.writeFileSync(flag, "go");
    await finished(a.run.id);
    await vi.waitFor(() => { expect(lib.getRun(gone.run.id)?.status).toBe("failed"); }, { timeout: 20_000 });
    expect(lib.getRun(gone.run.id)?.error).toMatch(/^Its turn in the queue came, and it could not start: /);
  }, 30_000);

  it("does not count the runs queued continuations resume against the runs file's limit", async () => {
    fs.writeFileSync(flag, "go");
    const other = await lib.startOrQueueRun({ task: "other", directory: "gamma", source: "owner" });
    expect((await finished(other.run.id)).status).toBe("completed");
    const originals: string[] = [];
    for (let i = 1; i <= 28; i++) {
      const p = await lib.startOrQueueRun({ task: `build ${i}`, directory: "alpha", source: "owner" });
      expect((await finished(p.run.id)).status).toBe("completed");
      originals.push(p.run.id);
    }
    fs.rmSync(flag, { force: true });
    await lib.startOrQueueRun({ task: "busy", directory: "beta", source: "owner" });
    for (const id of originals) expect((await lib.startOrQueueRun({ task: "Go on with it.", resumeRunId: id, source: "owner" })).queued).toBe(true);
    // 1 finished + 28 held originals + 1 working + 1 draft: past 30, but only one record is history.
    await lib.createDraftRun({ task: "later", directory: "delta", source: "owner" });
    expect(lib.getRun(other.run.id)?.status).toBe("completed");
  }, 60_000);

  it("refuses a continuation whose run the owner cleared while it was being queued", async () => {
    // A hook on the history setting's read, the last wait of a queued start:
    // the owner clears the finished runs in that moment.
    let onHistoryRead: null | (() => void) = null;
    await lib._resetCodingAgentStateForTests();
    vi.resetModules();
    vi.doMock("@/lib/config-store", async (importOriginal) => {
      const real = await importOriginal<typeof import("@/lib/config-store")>();
      const get: typeof real.get = async (key) => {
        const value = await real.get(key);
        if (key === "coding_agent_history_retention" && onHistoryRead) { const fn = onHistoryRead; onHistoryRead = null; fn(); }
        return value;
      };
      return { ...real, get };
    });
    lib = await import("@/lib/coding-agent");
    fs.writeFileSync(flag, "go");
    const p = await lib.startOrQueueRun({ task: "build it", directory: "alpha", source: "owner" });
    expect((await finished(p.run.id)).status).toBe("completed");
    fs.rmSync(flag, { force: true });
    await lib.startOrQueueRun({ task: "busy", directory: "beta", source: "owner" });
    // The original was read; the owner clears the finished runs before the record is written.
    onHistoryRead = () => { expect(lib.clearFinishedRuns()).toBe(1); };
    await expect(lib.startOrQueueRun({ task: "Go on with it.", resumeRunId: p.run.id, source: "owner" })).rejects.toMatchObject({ kind: "not_found" });
    expect(onHistoryRead).toBeNull();
    expect(lib.listRuns().filter((r) => r.status === "queued")).toHaveLength(0);
  }, 30_000);

  it("numbers every queued run in a listing by the order it was asked for", async () => {
    await lib.startOrQueueRun({ task: "busy", directory: "alpha", source: "owner" });
    const ids: string[] = [];
    for (let i = 1; i <= 5; i++) ids.push((await lib.startOrQueueRun({ task: `waiting ${i}`, directory: "beta", source: "agent" })).run.id);
    await lib.cancelQueuedRun(ids[1]);
    const listed = new Map(lib.listRuns(2).map((r) => [r.id, r.queued?.position]));
    expect([ids[0], ids[2], ids[3], ids[4]].map((id) => listed.get(id))).toEqual([1, 2, 3, 4]);
    expect(lib.getRun(ids[3])?.queued?.position).toBe(3);
  });

  it("starts a queued run with the effort it was asked for, and with the owner's setting when none was", async () => {
    await lib.setEffort("max");
    const a = await lib.startOrQueueRun({ task: "one", directory: "alpha", source: "owner" });
    const named = await lib.startOrQueueRun({ task: "two", directory: "beta", source: "agent", effort: "low" });
    const plain = await lib.startOrQueueRun({ task: "three", directory: "gamma", source: "agent" });
    expect(named.run.effort).toBe("low");
    await expect(lib.startOrQueueRun({ task: "four", directory: "delta", source: "agent", effort: "huge" })).rejects.toMatchObject({ kind: "invalid" });
    // The request is on disk, so a restart of the web server keeps it.
    expect(onDisk().find((r) => r.id === named.run.id)?.queued?.start).toMatchObject({ effort: "low" });
    expect(onDisk().find((r) => r.id === plain.run.id)?.queued?.start).not.toHaveProperty("effort");
    // The owner's setting is read when the run starts, not when it was queued.
    await lib.setEffort("high");
    fs.writeFileSync(flag, "go");
    await finished(a.run.id);
    for (const [id, effort] of [[named.run.id, "low"], [plain.run.id, "high"]] as const) {
      await vi.waitFor(() => { expect(lib.getRun(id)?.status).toBe("completed"); }, { timeout: 20_000 });
      expect(lib.getRun(id)?.effort).toBe(effort);
    }
  });
});

describe("a queued run's effort across a restart (TASK-3909)", () => {
  it("is still the one it was asked for after the web server restarted, and an old or unknown one falls back to the owner's", async () => {
    await lib.setEffort("max");
    const a = await lib.startOrQueueRun({ task: "one", directory: "alpha", source: "owner" });
    const named = await lib.startOrQueueRun({ task: "two", directory: "beta", source: "agent", effort: "low" });
    const odd = await lib.startOrQueueRun({ task: "three", directory: "gamma", source: "agent", effort: "medium" });
    // A record written by an older build, or edited by hand: a level no longer offered.
    const file = path.join(root, "data", "coding-agent-runs.json");
    const list = JSON.parse(fs.readFileSync(file, "utf8")) as Array<{ id: string; queued?: { start?: Record<string, unknown> } }>;
    list.find((r) => r.id === odd.run.id)!.queued!.start!.effort = "huge";
    fs.writeFileSync(file, JSON.stringify(list));
    await lib._resetCodingAgentStateForTests();
    vi.resetModules();
    lib = await import("@/lib/coding-agent");
    await lib.reconcileAfterRestart();
    expect(lib.getRun(named.run.id)).toMatchObject({ status: "queued", queued: { position: 1 } });
    expect(lib.getRun(a.run.id)?.status).not.toBe("running");
    // The fallback is the owner's setting when it starts, not when it was queued.
    await lib.setEffort("high");
    fs.writeFileSync(flag, "go");
    await lib.pumpRunQueue();
    for (const [id, effort] of [[named.run.id, "low"], [odd.run.id, "high"]] as const) {
      await vi.waitFor(() => { expect(lib.getRun(id)?.status).toBe("completed"); }, { timeout: 20_000 });
      expect(lib.getRun(id)?.effort).toBe(effort);
    }
  });
});

describe("a start that asks for what a run already does (TASK-1189)", () => {
  const busy = (id: string, status: string) => ({
    kind: "busy",
    message: `Coding run ${id} is already doing this task (${status}). Wait for it, or stop it first.`,
  });
  const ask = (task: string, directory: string) => lib.startOrQueueRun({ task, directory, source: "agent" });

  it("is refused while the first one runs, in its own copy of the project or in the folder itself", async () => {
    const git = (...args: string[]) => execFileSync("git", ["-C", path.join(projects, "alpha"), "-c", "user.name=T", "-c", "user.email=t@example.com", ...args], { env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" } });
    git("init", "--quiet"); git("add", "-A"); git("commit", "--quiet", "-m", "before");
    writeConfig({ clawai_token: "claw_test_token", coding_agent_enabled: true, coding_agent_default_directory: projects, coding_agent_max_parallel_runs: 3 });
    const copy = await ask("build it", "alpha");
    const inPlace = await ask("build it", "beta");
    expect(copy.run.worktree?.project).toBe(fs.realpathSync(path.join(projects, "alpha")));
    expect(inPlace.run.worktree ?? null).toBeNull();
    await expect(ask("  build it\n", "alpha")).rejects.toMatchObject(busy(copy.run.id, "running"));
    await expect(ask("build it", path.join(projects, "beta"))).rejects.toMatchObject(busy(inPlace.run.id, "running"));
    // Refused before it was announced: no card, no record.
    expect(listCodingStarts()).toEqual([]);
    expect(lib.listRuns()).toHaveLength(2);
    // Another task there is another run.
    expect((await ask("test it", "alpha")).run.id).not.toBe(copy.run.id);
  });

  it("is refused while the first one waits in the queue, and taken for another task or another project", async () => {
    await ask("one", "alpha");
    const waiting = await ask("two", "beta");
    expect(waiting.queued).toBe(true);
    await expect(ask("two", "beta")).rejects.toMatchObject(busy(waiting.run.id, "queued"));
    expect((await ask("three", "beta")).queued).toBe(true);
    expect((await ask("two", "gamma")).queued).toBe(true);
  });

  it("is refused while the first one is still starting and has no record yet", async () => {
    const first = ask("one", "alpha");
    await expect(ask("one", "alpha")).rejects.toMatchObject({ kind: "busy", message: expect.stringMatching(/^Coding run run-[0-9a-z]{8} is already doing this task \((starting|running)\)\./) });
    await first;
    expect(lib.listRuns()).toHaveLength(1);
    // Two at once elsewhere, while that task runs here: still one of them.
    const both = await Promise.allSettled([ask("one", "beta"), ask("one", "beta")]);
    expect(both.map((r) => r.status)).toEqual(["fulfilled", "rejected"]);
    expect(lib.listRuns()).toHaveLength(2);
  });

  it.each(["completed", "failed", "paused"])("is taken once the first one is %s", async (status) => {
    fs.writeFileSync(flag, "go");
    const first = await ask("one", "alpha");
    await finished(first.run.id);
    await editRecord(first.run.id, { status });
    fs.rmSync(flag, { force: true });
    expect(lib.getRun(first.run.id)?.status).toBe(status);
    const second = await ask("one", "alpha");
    expect(second.run.id).not.toBe(first.run.id);
  });

  it("is refused as a second resume of a run another one is already resuming", async () => {
    fs.writeFileSync(flag, "go");
    const seed = await ask("one", "alpha");
    await finished(seed.run.id);
    expect(await lib.waitForRunSettled(seed.run.id, 10_000)).toBe(true);
    fs.rmSync(flag, { force: true });
    await ask("busy", "beta");
    const resume = (task: string) => lib.startOrQueueRun({ task, resumeRunId: seed.run.id, source: "agent" });
    const first = await resume("carry on");
    expect(first.queued).toBe(true);
    await expect(resume("carry on, please")).rejects.toMatchObject(busy(first.run.id, "queued"));
    // Out of the queue, it resumes nothing: the run can be resumed again.
    await lib.cancelQueuedRun(first.run.id);
    expect((await resume("carry on, please")).queued).toBe(true);
  });
});

describe("a draft the owner starts while every slot is taken", () => {
  it("waits in the queue as itself and starts in its turn", async () => {
    const a = await lib.startOrQueueRun({ task: "one", directory: "alpha", source: "owner" });
    const draft = await lib.createDraftRun({ task: "drafted", directory: "beta", source: "owner" });
    const asked = await lib.startDraftRun(draft.id);
    expect(asked).toMatchObject({ id: draft.id, status: "queued", queued: { position: 1 } });
    fs.writeFileSync(flag, "go");
    await finished(a.run.id);
    await vi.waitFor(() => { expect(lib.getRun(draft.id)?.status).toBe("completed"); }, { timeout: 15_000 });
    expect(lib.getRun(draft.id)!.progress).toEqual(expect.arrayContaining(["Started from the queue"]));
  });
});

describe("a Fix CI continuation that waits in the queue", () => {
  it("gives the failure back when the owner cancels it, so Fix CI can be offered again", async () => {
    // A finished run whose pull request's CI failed.
    fs.writeFileSync(flag, "go");
    const p = await lib.startOrQueueRun({ task: "build it", directory: "alpha", source: "owner" });
    await finished(p.run.id);
    const file = path.join(root, "data", "coding-agent-runs.json");
    const list = JSON.parse(fs.readFileSync(file, "utf-8")) as Array<Record<string, unknown>>;
    for (const r of list) if (r.id === p.run.id) r.ci = { prNumber: 7, at: 1, checks: ["test"], tests: [], files: [], excerpt: "", unread: [], attempt: 0, fixRunId: null };
    fs.writeFileSync(file, JSON.stringify(list), "utf-8");
    await lib._resetCodingAgentStateForTests();
    vi.resetModules();
    lib = await import("@/lib/coding-agent");
    fs.rmSync(flag, { force: true });

    // The box is full, so the Fix CI waits — and claims the failure while it does.
    await lib.startOrQueueRun({ task: "busy", directory: "beta", source: "owner" });
    const fix = await lib.startOrQueueRun({ task: "Fix the CI.", resumeRunId: p.run.id, source: "owner", fixCi: true });
    expect(fix.queued).toBe(true);
    expect(lib.getRun(p.run.id)?.ci?.fixRunId).toBe(fix.run.id);

    await lib.cancelQueuedRun(fix.run.id);
    // Never started: the failure is free again, and a new Fix CI is not refused.
    expect(lib.getRun(p.run.id)?.ci?.fixRunId).toBeNull();
    expect(lib.ciFixAttempt(lib.getRun(p.run.id)!, null)).toBe(1);
  });
});
