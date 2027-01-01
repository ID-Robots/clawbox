/**
 * What a run leaves behind when it settles.
 *
 * A run is not just a process: it holds a tab in the desktop's Chromium, a
 * couple of timers, and whatever its Bash started. Before this, none of it was
 * released — the tab sat on the last file:// it rendered until a ten-minute
 * sweep closed it (and the sweep could not tell the run's tab from the
 * owner's), and a background server outlived every run that ever started one.
 *
 * The one decision here that is not obvious is the process group, and it goes
 * BOTH ways:
 *
 *   - a run that finished on its own keeps it. The orientation guide tells a
 *     run to leave its app's server listening so the desktop can reach it, and
 *     a settle that killed the group would break the one pattern the device
 *     documents. What survived is RECORDED, and the owner ends it.
 *   - a run that was stopped, failed or timed out does not: nothing it left is
 *     wanted, and "the run is over" has to mean the machine is quiet again.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawn } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { saveEnv } from "@/tests/helpers/env";
import { readFirstTurn } from "@/tests/helpers/fake-harness";
import { ENDED_WITH_LIVE_WORK } from "@/lib/coding-agent-progress";

// Starts a real process (bash / python3 / node / git): vitest's 5 s test and
// 10 s hook defaults are not enough on a loaded CI runner. See
// src/tests/unit/test-timeout-hygiene.test.ts.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const announce = vi.hoisted(() => vi.fn<(run: unknown) => Promise<undefined>>(async () => undefined));
vi.mock("@/lib/coding-agent-notify", () => ({ announceCodingAgent: announce, announceCodingRunToChat: vi.fn(async () => undefined) }));

const closeSessionsForRun = vi.hoisted(() => vi.fn(async () => 0));
vi.mock("@/lib/browser-sessions", () => ({ closeSessionsForRun }));

// Drawing the project's icon is a fire-and-forget of its own; it has its own
// test, and a real generation attempt here would only be a network call that
// cannot happen.
const ensureProjectIcon = vi.hoisted(() => vi.fn(async () => ({ icon: "skipped", favicon: false })));
vi.mock("@/lib/project-icon", () => ({ ensureProjectIcon }));

type Lib = typeof import("@/lib/coding-agent");

let lib: Lib;
let base: string;
let home: string;
let root: string;
let binDir: string;
let restore: () => void;

const runsFile = () => path.join(root, "data", "coding-agent-runs.json");

function writeConfig(cfg: Record<string, unknown>): void {
  fs.mkdirSync(path.join(root, "data"), { recursive: true });
  fs.writeFileSync(path.join(root, "data", "config.json"), JSON.stringify(cfg), "utf-8");
}

/**
 * A wrapper that leaves a grandchild behind, the way `npm run dev &` does —
 * the shape the whole process-group decision is about. It prints a result and
 * exits; the sleeper carries on holding the group open.
 */
function installWrapper(body: string): void {
  fs.writeFileSync(path.join(binDir, "claude"), "#!/usr/bin/env bash\nexit 0\n", { mode: 0o755 });
  fs.writeFileSync(
    path.join(binDir, "claude-ds"),
    ["#!/usr/bin/env bash", readFirstTurn(), body].join("\n"),
    { mode: 0o755 },
  );
}

const RESULT = JSON.stringify({
  type: "result",
  subtype: "success",
  is_error: false,
  num_turns: 1,
  result: "Serving the app on port 5173.",
  session_id: "sess-abc-123",
});

/** Start a server that outlives the wrapper, then finish cleanly. */
const LEAVES_A_SERVER = [
  "sleep 60 &",
  `echo '${RESULT}'`,
  "exit 0",
].join("\n");

function makeProject(id: string): string {
  const dir = path.join(root, "data", "code-projects", id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "project.json"), JSON.stringify({ projectId: id, name: id }));
  return dir;
}

function readyDevice(body: string): void {
  installWrapper(body);
  writeConfig({ clawai_token: "claw_test_token", coding_agent_enabled: true });
}

async function finished(id: string) {
  const run = await lib.waitForRun(id, 15_000);
  if (!run) throw new Error("run vanished");
  return run;
}

/** Is anything still alive in that group? Signal 0 asks without delivering. */
function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
}

beforeEach(async () => {
  restore = saveEnv("HOME", "CLAWBOX_ROOT", "USER", "LOGNAME", "SESSION_SECRET", "CLAWBOX_MCP_TOKEN");
  base = fs.mkdtempSync(path.join(os.tmpdir(), "coding-cleanup-"));
  home = path.join(base, "home");
  root = path.join(home, "clawbox");
  binDir = path.join(home, ".local", "bin");
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(path.join(root, "data"), { recursive: true });
  process.env.HOME = home;
  process.env.CLAWBOX_ROOT = root;
  writeConfig({});
  announce.mockClear();
  closeSessionsForRun.mockClear();
  ensureProjectIcon.mockClear();
  vi.resetModules();
  lib = await import("@/lib/coding-agent");
});

afterEach(async () => {
  // Awaited: the settle path a finished run starts outlives the test that
  // made it, and the removal below raced the `git` it was still spawning.
  await lib._resetCodingAgentStateForTests();
  restore();
  // maxRetries, as the backstop for what the drain cannot promise: it is
  // bounded, and a run this teardown had to KILL settles from its child's
  // own handler. Node retries exactly this family (EBUSY/ENOTEMPTY/EPERM)
  // and by default does not retry at all.
  fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

describe("the browser tab a run opened", () => {
  it("is closed when the run settles, by run id", async () => {
    readyDevice(`echo '${RESULT}'\nexit 0`);
    makeProject("site");
    const run = await lib.startRun({ task: "Build it", projectId: "site", source: "agent" });
    await finished(run.id);
    expect(closeSessionsForRun).toHaveBeenCalledWith(run.id);
  });

  it("is closed when the owner stops a run the server no longer holds", () => {
    // A record left "running" by a previous web server: nothing settles it
    // through finishRun, so the stop path has to release what it can.
    fs.writeFileSync(runsFile(), JSON.stringify([{
      id: "run-abc12345", task: "t", directory: path.join(home, "Projects", "site"), projectId: null,
      source: "owner", status: "running", startedAt: Date.now(), completedAt: null, sessionId: null,
      model: null, summary: null, error: null, numTurns: 0, filesTouched: [], commandsRun: 0,
      permissionDenials: 0, deniedActions: [], effort: "max", subagentsActive: 0, activeSubagents: [], subagents: [],
      subagentsTotal: 0, subagentsByType: {}, modelsUsed: [], commit: null, maxTurns: 150, tokensUsed: 0,
      thinkingTokens: 0, lastActivityAt: Date.now(), retries: 0, resumable: false,
      reviewOf: null, pr: null, progress: [], progressAt: [], todos: [], exitCode: null,
    }]));
    const stopped = lib.stopRun("run-abc12345");
    expect(stopped.status).toBe("stopped");
    expect(closeSessionsForRun).toHaveBeenCalledWith("run-abc12345");
  });
});

describe("what a run left running", () => {
  it("is kept — and recorded — when the run finished on its own", async () => {
    readyDevice(LEAVES_A_SERVER);
    makeProject("site");
    const run = await lib.startRun({ task: "Serve it", projectId: "site", source: "agent" });
    const settled = await finished(run.id);
    expect(settled.status).toBe("completed");
    // The sleeper is still there: an app that serves itself on a port is
    // meant to stay up, and the desktop reaches it at that port.
    expect(settled.pgid).toBeTruthy();
    expect(settled.leftover).toBe(true);
    expect(groupAlive(settled.pgid as number)).toBe(true);
    expect(settled.progress.join(" ")).toMatch(/still running/i);

    // ...until the owner asks. That is the whole point of recording it.
    const killed = lib.killRunLeftovers(run.id);
    expect(killed.leftover).toBe(false);
    await vi.waitFor(() => expect(groupAlive(settled.pgid as number)).toBe(false), { timeout: 8_000 });
  });

  it("keeps the settle's prune out of the evidence folder while it is still running", async () => {
    // The prune reads the folder, then removes by path. Something of the run's
    // still running could swap a directory it read for a link out of the
    // folder in between, and the removal would reach through it.
    readyDevice([
      'mkdir -p "$CLAWBOX_RUN_ARTIFACTS_DIR/venv/bin"',
      'ln -s /nonexistent/python3 "$CLAWBOX_RUN_ARTIFACTS_DIR/venv/bin/python"',
      LEAVES_A_SERVER,
    ].join("\n"));
    makeProject("site");
    const run = await lib.startRun({ task: "Serve it", projectId: "site", source: "agent" });
    const settled = await finished(run.id);
    expect(settled.leftover).toBe(true);

    const evidence = path.join(root, "data", "coding-agent-artifacts", run.id);
    expect(fs.lstatSync(path.join(evidence, "venv", "bin", "python")).isSymbolicLink()).toBe(true);
    expect(settled.progress.some((l) => l.startsWith("Removed from the evidence folder"))).toBe(false);

    lib.killRunLeftovers(run.id);
    await vi.waitFor(() => expect(groupAlive(settled.pgid as number)).toBe(false), { timeout: 8_000 });
  });

  it("keeps the settle's prune waiting until a stopped run's group is really gone", async () => {
    // Stopping a run signals its group and escalates to SIGKILL only after a
    // grace period. Something that shrugs off SIGTERM is still there in
    // between, just as able to swap a directory the prune has read.
    readyDevice([
      'mkdir -p "$CLAWBOX_RUN_ARTIFACTS_DIR/venv/bin"',
      'ln -s /nonexistent/python3 "$CLAWBOX_RUN_ARTIFACTS_DIR/venv/bin/python"',
      '(trap "" TERM; exec sleep 20) &',
      "sleep 30",
      "exit 0",
    ].join("\n"));
    makeProject("site");
    const run = await lib.startRun({ task: "Serve it", projectId: "site", source: "agent" });
    await new Promise((r) => setTimeout(r, 400));
    const pgid = lib.getRun(run.id)?.pgid;
    expect(pgid).toBeTruthy();
    lib.stopRun(run.id);
    const settled = await finished(run.id);

    expect(settled.status).toBe("stopped");
    // By the time the run is reported finished — after the prune — nothing of
    // its group is left, and the prune has still done its work.
    expect(groupAlive(pgid as number)).toBe(false);
    expect(fs.existsSync(path.join(root, "data", "coding-agent-artifacts", run.id, "venv"))).toBe(false);
    expect(settled.progress.some((l) => l.startsWith("Removed from the evidence folder"))).toBe(true);
  });

  it("is ended when the owner stops the run, because nothing it left is wanted", async () => {
    readyDevice(["sleep 60 &", "sleep 30", "exit 0"].join("\n"));
    makeProject("site");
    const run = await lib.startRun({ task: "Serve it", projectId: "site", source: "agent" });
    // Give the wrapper a moment to reach its `sleep 60 &`.
    await new Promise((r) => setTimeout(r, 400));
    const pgid = lib.getRun(run.id)?.pgid;
    expect(pgid).toBeTruthy();
    lib.stopRun(run.id);
    const settled = await finished(run.id);
    expect(settled.status).toBe("stopped");
    expect(settled.leftover).toBe(false);
    // And the number goes with it: Linux is free to hand that pid to anything
    // once the group is gone, and a record that kept it would leave the Kill
    // button aimed at a stranger's process group in this run's name.
    expect(settled.pgid).toBeNull();
    await vi.waitFor(() => expect(groupAlive(pgid as number)).toBe(false), { timeout: 8_000 });
  }, 20_000);

  it("is forgotten when the run finished having left nothing behind", async () => {
    readyDevice(`echo '${RESULT}'\nexit 0`);
    makeProject("site");
    const run = await lib.startRun({ task: "Build it", projectId: "site", source: "agent" });
    const settled = await finished(run.id);
    expect(settled.status).toBe("completed");
    expect(settled.leftover).toBe(false);
    // Same reason as above, on the path where there was nothing to kill: the
    // pid was observed gone, and from that moment it names nothing of ours.
    expect(settled.pgid).toBeNull();
  });

  it("refuses the Kill gesture on a run that is still going — that is Stop's job", async () => {
    readyDevice(["sleep 30", "exit 0"].join("\n"));
    makeProject("site");
    const run = await lib.startRun({ task: "Work", projectId: "site", source: "agent" });
    expect(() => lib.killRunLeftovers(run.id)).toThrow(lib.CodingAgentError);
    lib.stopRun(run.id);
    await finished(run.id);
  }, 20_000);

  it("refuses the Kill gesture on a paused run — what it left listening is what a resume carries on against", async () => {
    readyDevice(["sleep 30", "exit 0"].join("\n"));
    makeProject("site");
    const run = await lib.startRun({ task: "Work", projectId: "site", source: "agent" });
    await lib.pauseRun(run.id);
    expect(() => lib.killRunLeftovers(run.id)).toThrow(lib.CodingAgentError);
    lib.stopRun(run.id);
  }, 20_000);

  it("answers rather than throws for a run whose group is long gone", async () => {
    readyDevice(`echo '${RESULT}'\nexit 0`);
    makeProject("site");
    const run = await lib.startRun({ task: "Build it", projectId: "site", source: "agent" });
    await finished(run.id);
    // Idempotent: "nothing is running" is the state the caller wanted either way.
    expect(lib.killRunLeftovers(run.id).leftover).toBe(false);
    expect(lib.killRunLeftovers(run.id).leftover).toBe(false);
  });
});

describe("the group check itself", () => {
  it("sees a live group and stops seeing it once the group is gone", async () => {
    const child = spawn("/bin/sh", ["-c", "sleep 30"], { detached: true, stdio: "ignore" });
    child.unref();
    const pgid = child.pid as number;
    expect(groupAlive(pgid)).toBe(true);
    expect(lib.killRunGroup(pgid)).toBe(true);
    await vi.waitFor(() => expect(groupAlive(pgid)).toBe(false), { timeout: 8_000 });
    // Nothing there any more: the answer is "no", not an error.
    expect(lib.killRunGroup(pgid)).toBe(false);
    expect(lib.killRunGroup(null)).toBe(false);
  });
});

/**
 * The keep-alive hook's rule, at the settle (scripts/coding-run-hook.mjs
 * `leftovers`): a leftover is what the RUN started — what started after its
 * spawn's first command. Whatever launched the harness shares its group and
 * its scope from before that (a launcher's watcher stays until the session
 * ends), and is not something "this run started" for the owner to end.
 */
describe("what a run left running, by its command clock", () => {
  const HOOK = path.resolve(__dirname, "../../../scripts/coding-run-hook.mjs");
  /** The harness's first tool call: the PreToolUse guard from its --settings, run as Claude Code runs it. */
  const FIRST_COMMAND = [
    `guard=$(${JSON.stringify(process.execPath)} -e 'const a=process.argv;const i=a.indexOf("--settings");const pre=i<0?[]:(JSON.parse(a[i+1]).hooks.PreToolUse||[]);const m=pre.find((x)=>x.matcher==="*");process.stdout.write(m?m.hooks[0].command:"")' -- "$@")`,
    '[ -n "$guard" ] && sh -c "$guard" </dev/null',
  ].join("\n");
  /** The end of the harness's turn: its Stop hook from its --settings, run as Claude Code runs it. */
  const STOP_HOOK = [
    `stop=$(${JSON.stringify(process.execPath)} -e 'const a=process.argv;const i=a.indexOf("--settings");const st=i<0?[]:(JSON.parse(a[i+1]).hooks.Stop||[]);process.stdout.write(st.length?st[0].hooks[0].command:"")' -- "$@")`,
    `[ -n "$stop" ] && echo '{"hook_event_name":"Stop"}' | sh -c "$stop" >/dev/null`,
  ].join("\n");
  let pidFile: string;
  beforeEach(() => {
    // The hook script where this checkout's runs find it.
    fs.mkdirSync(path.join(root, "scripts"), { recursive: true });
    fs.copyFileSync(HOOK, path.join(root, "scripts", "coding-run-hook.mjs"));
    pidFile = path.join(base, "sleeper.pid");
  });
  afterEach(() => {
    const pid = fs.existsSync(pidFile) ? Number(fs.readFileSync(pidFile, "utf8")) : 0;
    try {
      if (pid > 1) process.kill(pid, "SIGKILL");
    } catch {
      // already gone
    }
  });

  it("is not what was in the run's group before its first command — a launcher's process", async () => {
    readyDevice([
      `sleep 60 & echo $! > ${JSON.stringify(pidFile)}`,
      "sleep 0.3",
      FIRST_COMMAND,
      'mkdir -p "$CLAWBOX_RUN_ARTIFACTS_DIR/venv/bin"',
      'ln -s /nonexistent/python3 "$CLAWBOX_RUN_ARTIFACTS_DIR/venv/bin/python"',
      `echo '${RESULT}'`,
      "exit 0",
    ].join("\n"));
    makeProject("site");
    const run = await lib.startRun({ task: "Build it", projectId: "site", source: "agent" });
    const settled = await finished(run.id);
    expect(settled.status).toBe("completed");
    // Nothing of the run's is left to change the evidence folder, so its prune
    // ran, after the verdict and without waiting on the launcher's process.
    expect(settled.progress.some((l) => l.startsWith("Removed from the evidence folder"))).toBe(true);
    // The launcher's process outlived the harness, in the harness's group...
    const sleeper = Number(fs.readFileSync(pidFile, "utf8"));
    expect(() => process.kill(sleeper, 0)).not.toThrow();
    // ...and is not the run's leftover: nothing offered to end, no handle kept on it.
    await vi.waitFor(() => expect(lib.getRun(run.id)?.pgid).toBeNull(), { timeout: 10_000 });
    const after = lib.getRun(run.id);
    expect(after?.leftover).toBe(false);
    expect(after?.progress.join(" ")).not.toMatch(/still running/i);
  });

  it("is not the launcher's process either when the run called no tool at all", async () => {
    // Its own Stop hook ran with the clock still empty: no command ran, so
    // nothing in its group can be the run's.
    readyDevice([
      `sleep 60 & echo $! > ${JSON.stringify(pidFile)}`,
      "sleep 0.3",
      STOP_HOOK,
      `echo '${RESULT}'`,
      "exit 0",
    ].join("\n"));
    makeProject("site");
    const run = await lib.startRun({ task: "Answer it", projectId: "site", source: "agent" });
    expect((await finished(run.id)).status).toBe("completed");
    expect(() => process.kill(Number(fs.readFileSync(pidFile, "utf8")), 0)).not.toThrow();
    await vi.waitFor(() => expect(lib.getRun(run.id)?.pgid).toBeNull(), { timeout: 10_000 });
    expect(lib.getRun(run.id)?.leftover).toBe(false);
  });

  it("is what a command started after it, though the harness's going reparented it", async () => {
    readyDevice([
      FIRST_COMMAND,
      "sleep 0.05",
      `sleep 60 & echo $! > ${JSON.stringify(pidFile)}`,
      `echo '${RESULT}'`,
      "exit 0",
    ].join("\n"));
    makeProject("site");
    const run = await lib.startRun({ task: "Serve it", projectId: "site", source: "agent" });
    expect((await finished(run.id)).status).toBe("completed");
    await vi.waitFor(() => expect(lib.getRun(run.id)?.progress.join(" ")).toMatch(/still running/i), { timeout: 10_000 });
    const after = lib.getRun(run.id);
    expect(after?.leftover).toBe(true);
    expect(after?.pgid).toBeTruthy();
    // ...kept for the owner's Kill, which still ends it.
    expect(lib.killRunLeftovers(run.id).leftover).toBe(false);
    await vi.waitFor(() => expect(groupAlive(after?.pgid as number)).toBe(false), { timeout: 8_000 });
  });

  /**
   * A job still running when the assistant ends its turn (TASK-4194). The
   * stand-in does what Claude Code does with the run's Stop hook: runs it
   * within the timeout from the settings, hands each refusal to the model
   * (`onRefusal`, $refused is which one, $job the job's pid) and ends the turn
   * over the hook once there are more refusals in a row than
   * CLAUDE_CODE_STOP_HOOK_BLOCK_CAP, 8 when it is not set.
   */
  describe("with a job of its own when the assistant ends its turn", () => {
    const assistant = (job: string, onRefusal = ":", hold?: string) => [
      FIRST_COMMAND,
      "sleep 0.05",
      `sh -c ${JSON.stringify(job)} >/dev/null 2>&1 & job=$!; echo $job > ${JSON.stringify(pidFile)}`,
      `stop=$(${JSON.stringify(process.execPath)} -e 'const a=process.argv;const h=JSON.parse(a[a.indexOf("--settings")+1]).hooks.Stop[0].hooks[0];process.stdout.write("timeout "+h.timeout+" "+h.command)' -- "$@")`,
      ...(hold ? [`stop=$(printf '%s' "$stop" | sed 's/--hold=[0-9]*/--hold=${hold}/')`] : []),
      "sleep 0.3",
      "refused=0",
      // Not in a $(…): that is a fork of this stand-in, which the hook would take for the harness.
      `while sh -c "$stop" <<<'{"hook_event_name":"Stop"}' >${JSON.stringify(path.join(base, "refusal"))}; [ -s ${JSON.stringify(path.join(base, "refusal"))} ]; do`,
      "  refused=$((refused + 1))",
      '  [ "$refused" -gt "${CLAUDE_CODE_STOP_HOOK_BLOCK_CAP:-8}" ] && break',
      `  ${onRefusal}`,
      "done",
      `echo '${RESULT}'`,
      "exit 0",
    ].join("\n");
    const runWith = async (body: string, config: Record<string, unknown> = {}) => {
      installWrapper(body);
      writeConfig({ clawai_token: "claw_test_token", coding_agent_enabled: true, ...config });
      const dir = makeProject("site");
      const run = await lib.startRun({ task: "Start the job", projectId: "site", source: "agent" });
      const settled = await finished(run.id);
      expect(settled.status).toBe("completed");
      return { dir, settled, page: settled.progress.join("\n") };
    };

    it("stays running until the job is done, though the assistant only ever says it has started", async () => {
      const { dir, page } = await runWith(assistant("sleep 6; echo done > late.txt"));
      expect(fs.readFileSync(path.join(dir, "late.txt"), "utf8")).toBe("done\n");
      expect(page).toMatch(/The stop guard kept the run working 2 times/);
      expect(page).not.toMatch(/cut off/);
    });

    it("says a job was cut off when the harness ends the turn over the guard", async () => {
      const { dir, settled, page } = await runWith(assistant("sleep 60; echo done > late.txt", "break"));
      expect(fs.existsSync(path.join(dir, "late.txt"))).toBe(false);
      expect(page).toMatch(/The stop guard kept the run working once/);
      const note = settled.progress.find((l) => l.startsWith(ENDED_WITH_LIVE_WORK));
      expect(note).toMatch(/a job was cut off and work may be missing: pid \d+: sh$/m);
      // The notice to whoever started the run says it too: the line is there before it is sent.
      await vi.waitFor(() => expect(announce).toHaveBeenCalledTimes(1), { timeout: 10_000 });
      expect((announce.mock.calls[0][0] as { progress: string[] }).progress).toContain(note);
      lib.killRunLeftovers(settled.id);
    });

    it("says a job was cut off when the assistant kills it instead of waiting", async () => {
      const kill = JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "kill PID" } }] } });
      const { page } = await runWith(assistant("sleep 60; echo done > late.txt", `echo '${kill}' | sed "s/PID/$job/"; kill $(cat /proc/$job/task/$job/children) $job; sleep 0.5`));
      expect(page).toMatch(/Told a job it had started to stop\. If that job was not done yet, it was cut off and work may be missing: pid \d+: sh$/m);
      expect(page).not.toContain(ENDED_WITH_LIVE_WORK);
    });

    it("still says so when the kill is long and its step is no longer on the page, and names the job without its arguments, which can hold a secret", async () => {
      const TOKEN = "tok-9f8e7d6c5b4a39281706";
      const secrets = await import("@/lib/project-secrets");
      secrets._resetSecretKeyCacheForTests();
      await secrets.setSecret({ name: "DEPLOY_TOKEN", value: TOKEN, scope: "@box", inject: true });
      const step = (command: string) => JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command } }] } });
      const steps = (n: number) => `for i in $(seq ${n}); do echo '${step("true")}'; done`;
      const { page } = await runWith(assistant(
        `sleep 60; : ${TOKEN}`,
        `${steps(25)}; echo '${step(`: ${"x".repeat(200)}; kill PID`)}' | sed "s/PID/$job/"; ${steps(45)}; kill $(cat /proc/$job/task/$job/children) $job; sleep 0.5`,
      ), { coding_agent_inject_secrets: true });
      expect(page).toContain("DEPLOY_TOKEN");
      expect(page).not.toMatch(/; kill \d+/);
      expect(page).toMatch(/Told a job it had started to stop\.[^\n]*pid \d+: sh$/m);
      expect(page).not.toContain(TOKEN);
    });

    it("says it once when the run is paused and then stopped", async () => {
      const kill = JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "kill PID" } }] } });
      installWrapper(assistant("sleep 60; echo done > late.txt", `echo '${kill}' | sed "s/PID/$job/"; kill $(cat /proc/$job/task/$job/children) $job; sleep 60`));
      writeConfig({ clawai_token: "claw_test_token", coding_agent_enabled: true });
      makeProject("site");
      const run = await lib.startRun({ task: "Start the job", projectId: "site", source: "agent" });
      await vi.waitFor(() => expect(lib.getRun(run.id)?.progress.join("\n")).toMatch(/\$ kill \d+/), { timeout: 10_000 });
      lib.pauseRun(run.id);
      const told = () => lib.getRun(run.id)?.progress.filter((l) => l.startsWith("Told a job it had started to stop")).length;
      await vi.waitFor(() => expect([lib.getRun(run.id)?.status, told()]).toEqual(["paused", 1]), { timeout: 15_000 });
      expect(lib.stopRun(run.id).status).toBe("stopped");
      expect(told()).toBe(1);
    });

    it("names only the program of a process whose name starts with a bracket", async () => {
      const { settled, page } = await runWith(assistant(`bash -c 'exec -a "(worker)" sleep 60 &'`, "break"));
      expect(page).toMatch(/work may be missing: pid \d+: \(worker\)$/m);
      lib.killRunLeftovers(settled.id);
    });

    it("says nothing of the kind when the job was done before the assistant stopped it", async () => {
      const kill = JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "kill PID" } }] } });
      // The guard held the second stop until the job was over; only then does the assistant clean up.
      const { dir, page } = await runWith(assistant("sleep 3; echo done > late.txt", `[ "$refused" = 1 ] || echo '${kill}' | sed "s/PID/$job/"`));
      expect(fs.readFileSync(path.join(dir, "late.txt"), "utf8")).toBe("done\n");
      expect(page).toMatch(/\$ kill \d+/);
      expect(page).not.toMatch(/cut off/);
    });

    it("says nothing of the kind when the kill was refused", async () => {
      const command = "pkill -f late.txt";
      const kill = JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command } }] } });
      const result = JSON.stringify({ ...JSON.parse(RESULT), permission_denials: [{ tool_name: "Bash", tool_use_id: "t1", tool_input: { command } }] });
      const { dir, page } = await runWith(assistant("sleep 2; echo done > late.txt", `echo '${kill}'; wait $job`).replace(RESULT, () => result));
      expect(fs.readFileSync(path.join(dir, "late.txt"), "utf8")).toBe("done\n");
      expect(page).toContain(`$ ${command}`);
      expect(page).not.toMatch(/cut off/);
    });

    it.each([
      "while kill -0 PID; do sleep 1; done",
      "while kill -s 0 PID; do sleep 1; done",
      "kill -CONT PID",
      "while pkill -0 -f late.txt; do sleep 1; done",
      "while pkill -f --signal 0 late.txt; do sleep 1; done",
      'echo "to end it: kill PID"',
      "kill -PID 1",
    ])("says nothing of the kind when the assistant waits for it, and its command ends nothing: %s", async (command) => {
      const look = JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command } }] } });
      const { dir, page } = await runWith(assistant("sleep 2; echo done > late.txt", `echo '${look}' | sed "s/PID/$job/"; wait $job`));
      expect(fs.readFileSync(path.join(dir, "late.txt"), "utf8")).toBe("done\n");
      expect(page).toMatch(/The stop guard kept the run working once/);
      expect(page).not.toMatch(/cut off/);
    });

    it("still ends over a job that never does, out of refusals, and says so", async () => {
      const { settled, page } = await runWith(assistant("sleep 60; :", ":", "0.05"));
      expect(page).toMatch(/The stop guard kept the run working 20 times/);
      expect(page).toMatch(new RegExp(`${ENDED_WITH_LIVE_WORK}, so a job was cut off and work may be missing: pid \\d+: sh$`, "m"));
      lib.killRunLeftovers(settled.id);
    });

    it("ends at once over a server it left listening, which is no job", async () => {
      fs.writeFileSync(path.join(base, "serve.cjs"), 'require("http").createServer().listen(0, "127.0.0.1", () => require("fs").writeFileSync(__dirname + "/ready", ""))');
      const ready = `for i in $(seq 200); do [ -e ${JSON.stringify(path.join(base, "ready"))} ] && break; sleep 0.05; done`;
      const { settled, page } = await runWith(assistant(`${process.execPath} ${path.join(base, "serve.cjs")}; :`).replace("sleep 0.3", ready));
      expect(page).not.toMatch(/stop guard|cut off/);
      expect(fs.existsSync(path.join(root, "data", "coding-agent-artifacts", settled.id, ".run-jobs", "stop-blocks.json"))).toBe(false);
      await vi.waitFor(() => expect(lib.getRun(settled.id)?.progress.join(" ")).toMatch(/still running/i), { timeout: 10_000 });
      expect(lib.killRunLeftovers(settled.id).leftover).toBe(false);
    });
  });
});


it("ends successful Team worker test processes without keeping a worktree server alive", async () => {
  readyDevice(LEAVES_A_SERVER);
  makeProject("site");
  const run = await lib.startRun({ task: "Test it", projectId: "site", source: "agent", team: { id: "team-abc12345", role: "worker", taskId: "t1" } });
  const pgid = lib.getRun(run.id)?.pgid;
  const done = await finished(run.id);
  expect(done.status).toBe("completed");
  expect(done.leftover).toBe(false);
  expect(done.pgid).toBeNull();
  await vi.waitFor(() => expect(groupAlive(pgid as number)).toBe(false), { timeout: 8000 });
});
