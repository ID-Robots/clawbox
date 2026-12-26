/**
 * WHEN the automatic review pass starts (src/lib/coding-agent.ts,
 * maybeStartReviewPass — TASK-1182): only over work a pass can review, a file
 * in the run's own folder or a commit, and never twice over the same work.
 */
import { execFileSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { saveEnv } from "@/tests/helpers/env";
import { readFirstTurn } from "@/tests/helpers/fake-harness";

vi.setConfig({ testTimeout: 40_000, hookTimeout: 40_000 });

vi.mock("@/lib/coding-agent-notify", () => ({ announceCodingAgent: vi.fn(async () => undefined), announceCodingRunToChat: vi.fn(async () => undefined) }));
vi.mock("@/lib/browser-sessions", () => ({ closeSessionsForRun: vi.fn(async () => 0) }));
vi.mock("@/lib/mem-available", () => ({ memAvailableMb: vi.fn(async () => 8000) }));
const projectIcon = vi.hoisted(() => vi.fn());
vi.mock("@/lib/project-icon", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/project-icon")>()), ensureProjectIcon: projectIcon }));

type Lib = typeof import("@/lib/coding-agent");

let lib: Lib;
let base: string;
let site: string;
let restore: () => void;

const git = (...args: string[]) => execFileSync("git", ["-C", site, "-c", "user.name=T", "-c", "user.email=t@example.com", ...args], { encoding: "utf-8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" } }).trim();

/** What the next run does: `shell` in its folder, then a Write of each of `writes` reported as done. A review pass changes nothing. */
function nextRunDoes(shell: string, writes: string[]): void {
  const use = { type: "assistant", message: { content: writes.map((file, i) => ({ type: "tool_use", id: `w${i}`, name: "Write", input: { file_path: file } })) } };
  const done = { type: "user", message: { content: writes.map((_, i) => ({ type: "tool_result", tool_use_id: `w${i}`, content: "ok" })) } };
  const turn = path.join(base, "turn.txt");
  fs.writeFileSync(path.join(base, "home", ".local", "bin", "claude-ds"), [
    "#!/usr/bin/env bash",
    readFirstTurn(turn),
    `echo '{"type":"system","subtype":"init","session_id":"sess-1","model":"deepseek-v4-flash"}'`,
    `if ! grep -q "Automatic review pass" "${turn}"; then`,
    `  ${shell}`,
    `  echo '${JSON.stringify(use)}'`,
    `  echo '${JSON.stringify(done)}'`,
    "fi",
    `echo '{"type":"result","subtype":"success","is_error":false,"num_turns":1,"result":"done","session_id":"sess-1"}'`,
  ].join("\n"), { mode: 0o755 });
}

/** Start a run, let it and any pass of its own settle, and answer with both. */
async function runAndSettle(input: { resumeRunId?: string }) {
  const { id } = await lib.startRun({ task: "build it", projectId: input.resumeRunId ? null : "site", source: "agent", ...input });
  await lib.waitForRun(id, 20_000);
  expect(await lib.waitForRunSettled(id, 20_000)).toBe(true);
  const pass = lib.listRuns().find((r) => r.reviewOf === id);
  if (pass) {
    await lib.waitForRun(pass.id, 20_000);
    expect(await lib.waitForRunSettled(pass.id, 20_000)).toBe(true);
    expect(lib.getRun(pass.id)?.status).toBe("completed");
  }
  const run = lib.getRun(id)!;
  expect(run.status).toBe("completed");
  return { run, pass };
}

const OUTSIDE = () => path.join(base, "home", "report.md");

beforeEach(async () => {
  restore = saveEnv("HOME", "CLAWBOX_ROOT", "USER", "LOGNAME", "SESSION_SECRET", "CLAWBOX_MCP_TOKEN");
  base = fs.mkdtempSync(path.join(os.tmpdir(), "coding-review-gate-"));
  const home = path.join(base, "home");
  const root = path.join(home, "clawbox");
  site = path.join(root, "data", "code-projects", "site");
  fs.mkdirSync(path.join(home, ".local", "bin"), { recursive: true });
  fs.mkdirSync(site, { recursive: true });
  process.env.HOME = home;
  process.env.CLAWBOX_ROOT = root;
  fs.writeFileSync(path.join(home, ".local", "bin", "claude"), "#!/usr/bin/env bash\nexit 0\n", { mode: 0o755 });
  fs.writeFileSync(path.join(root, "data", "config.json"), JSON.stringify({ clawai_token: "claw_test_token", clawai_tier: "flash", coding_agent_enabled: true, coding_agent_review_pass: true }));
  fs.writeFileSync(path.join(site, "project.json"), JSON.stringify({ projectId: "site", name: "site" }));
  git("init", "--quiet"); git("add", "-A"); git("commit", "--quiet", "-m", "before");
  projectIcon.mockReset().mockResolvedValue({ icon: "skipped", favicon: false });
  vi.resetModules();
  lib = await import("@/lib/coding-agent");
});

afterEach(async () => {
  await lib._resetCodingAgentStateForTests();
  restore();
  fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

describe("the review pass starts only over work it can review", () => {
  it("is skipped when the run wrote only outside its folder, and the file stays on its list", async () => {
    nextRunDoes(":", [OUTSIDE()]);
    const { run, pass } = await runAndSettle({});
    expect(run.filesTouched).toEqual([OUTSIDE()]);
    expect(run.commit).toBeNull();
    expect(pass).toBeUndefined();
  });

  it("is skipped there too when the only commit is the icon the box drew", async () => {
    projectIcon.mockImplementation(async ({ directory }: { directory: string }) => {
      fs.writeFileSync(path.join(directory, "favicon.png"), "icon");
      return { icon: "drawn", favicon: true };
    });
    nextRunDoes(":", [OUTSIDE()]);
    const { run, pass } = await runAndSettle({});
    expect(run.commit).toBeTruthy();
    expect(pass).toBeUndefined();
  });

  it("is started when the favicon is the run's own work", async () => {
    nextRunDoes("echo mine > favicon.png", ["favicon.png"]);
    const { run, pass } = await runAndSettle({});
    expect(run.filesTouched).toEqual(["favicon.png"]);
    expect(pass).toBeDefined();
  });

  it("is started when the run committed in a folder that had no history to list its files from", async () => {
    fs.rmSync(path.join(site, ".git"), { recursive: true });
    nextRunDoes("git init -q && echo 1 > a.txt && git add a.txt && git -c user.name=Run -c user.email=run@example.com commit -q -m mine", [OUTSIDE()]);
    const { run, pass } = await runAndSettle({});
    expect(run.filesTouched).toEqual([OUTSIDE()]);
    expect(run.commit).toBeTruthy();
    expect(pass).toBeDefined();
  });

  it("is started when one of the files is in the run's folder", async () => {
    nextRunDoes("echo 1 > a.txt", [OUTSIDE(), "a.txt"]);
    const { run, pass } = await runAndSettle({});
    expect(run.filesTouched).toEqual([OUTSIDE(), "a.txt"]);
    expect(pass).toBeDefined();
  });
});

describe("a resume of a run whose review pass completed", () => {
  it("gets no second pass when it committed nothing new, and one when it did", async () => {
    nextRunDoes("echo 1 > a.txt", ["a.txt"]);
    const first = await runAndSettle({});
    expect(first.pass).toBeDefined();

    // It says it wrote the file, which is as it was: nothing to commit.
    nextRunDoes(":", ["a.txt"]);
    const idle = await runAndSettle({ resumeRunId: first.run.id });
    expect(idle.run).toMatchObject({ filesTouched: ["a.txt"], commit: null });
    expect(idle.pass).toBeUndefined();

    // Two resumes away from the run that was reviewed, with work of its own.
    nextRunDoes("echo 2 > b.txt", ["b.txt"]);
    const more = await runAndSettle({ resumeRunId: idle.run.id });
    expect(more.run.commit).toBeTruthy();
    expect(more.pass).toBeDefined();
  });
});
