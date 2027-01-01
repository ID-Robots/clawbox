/**
 * The coding agent runner (src/lib/coding-agent.ts) against a FAKE claude-ds.
 *
 * The properties pinned here are the ones a reviewer cannot see from the
 * argv alone: that the switch and the readiness checks refuse before anything
 * is spawned, that the working-folder rules keep a run out of the OS checkout
 * and the credential folders, that the run inherits an explicit environment
 * (not the web server's, which carries the session secret), that the task
 * travels on stdin, that Claude Code's stream-json becomes a faithful run
 * record on disk, and that a run the previous server lost is settled as
 * failed instead of being reported as running forever.
 *
 * The fake wrapper is installed at $HOME/.local/bin/claude-ds — the path
 * install.sh uses — so the test also proves the runner looks where the
 * installer puts it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "child_process";
import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import { saveEnv } from "@/tests/helpers/env";
import { askOwnName } from "@/lib/coding-work-name";
import { decodeHarnessStdin, readFirstTurn } from "@/tests/helpers/fake-harness";
import { RUNNER_STEP } from "@/lib/coding-agent-progress";

// Starts real processes through @/lib/coding-agent rather than importing
// child_process itself, and CI has flaked on it both ways in one day — a
// timed-out case, and a whole run exiting 1 on a teardown error from this
// file with every test passing. See src/tests/unit/test-timeout-hygiene.test.ts.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const announce = vi.hoisted(() => vi.fn<(run: unknown) => Promise<undefined>>(async () => undefined));
const chatNotice = vi.hoisted(() => vi.fn<(run: { id: string; status: string }) => Promise<undefined>>(async () => undefined));
vi.mock("@/lib/coding-agent-notify", () => ({ announceCodingAgent: announce, announceCodingRunToChat: chatNotice }));
// A roomy box unless a test says otherwise: the team's spawn slot reads it.
const memAvailable = vi.hoisted(() => vi.fn(async (): Promise<number | null> => 8000));
vi.mock("@/lib/mem-available", () => ({ memAvailableMb: memAvailable }));
// Every run draws its project an icon, through an upstream ClawBox AI call.
// Nothing here asserts it, and left real each run reached for the network on
// its way to the "could not generate an icon (continuing)" line CI logs. The
// same stub the code-projects and webapp-registry suites use, for the same
// reason: a unit test must not depend on what the network answers.
vi.mock("@/lib/project-icon", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/project-icon")>()),
  ensureProjectIcon: vi.fn(async () => ({ icon: "skipped", favicon: false })),
}));

type Lib = typeof import("@/lib/coding-agent");

let lib: Lib;
let base: string;
let home: string;
let root: string;
let binDir: string;
let restore: () => void;

const argvFile = () => path.join(base, "argv.txt");
const envFile = () => path.join(base, "env.txt");
const stdinFile = () => path.join(base, "stdin.txt");
/** What the harness was TOLD, whichever shape the runner wrote it in — a
 *  streaming spawn sends one JSON line per user turn, a plain one the text. */
const stdinText = () => decodeHarnessStdin(fs.readFileSync(stdinFile(), "utf-8"));
/** One line per spawn — argv.txt is overwritten by each and cannot tell one from two. */
const spawnsFile = () => path.join(base, "spawns.txt");
const runsFile = () => path.join(root, "data", "coding-agent-runs.json");

function writeConfig(cfg: Record<string, unknown>): void {
  fs.mkdirSync(path.join(root, "data"), { recursive: true });
  fs.writeFileSync(path.join(root, "data", "config.json"), JSON.stringify(cfg), "utf-8");
}

/** A stand-in for Claude Code: only has to exist and be executable. */
function installFakeClaude(): void {
  fs.writeFileSync(path.join(binDir, "claude"), "#!/usr/bin/env bash\nexit 0\n", { mode: 0o755 });
}

/**
 * A stand-in for the wrapper. Records argv, env and stdin, then runs `body`
 * (bash) which prints whatever stream-json the test wants.
 */
function installFakeWrapper(body: string): void {
  fs.writeFileSync(
    path.join(binDir, "claude-ds"),
    [
      "#!/usr/bin/env bash",
      `printf '%s\\n' "$@" > "${argvFile()}"`,
      `env > "${envFile()}"`,
      readFirstTurn(stdinFile()),
      "echo 'claude-ds: ClawBox AI (deepseek-v4-flash) — state in /tmp/x' >&2",
      body,
    ].join("\n"),
    { mode: 0o755 },
  );
}

const INIT = '{"type":"system","subtype":"init","session_id":"sess-abc-123","model":"deepseek-v4-flash","permissionMode":"acceptEdits"}';
const ASSISTANT = JSON.stringify({
  type: "assistant",
  message: {
    content: [
      { type: "text", text: "Working on it" },
      { type: "tool_use", id: "t_edit", name: "Edit", input: { file_path: "index.html" } },
      { type: "tool_use", id: "t_write", name: "Write", input: { file_path: "__DIR__/style.css" } },
      { type: "tool_use", id: "t_bash", name: "Bash", input: { command: "npm test" } },
    ],
  },
});
const TOOL_RESULTS = JSON.stringify({
  type: "user",
  message: {
    content: [
      { type: "tool_result", tool_use_id: "t_edit", content: "ok" },
      { type: "tool_result", tool_use_id: "t_write", content: "ok" },
      { type: "tool_result", tool_use_id: "t_bash", content: "ok" },
    ],
  },
});
const RESULT = JSON.stringify({
  type: "result",
  subtype: "success",
  is_error: false,
  num_turns: 3,
  total_cost_usd: 0.12,
  result: "Changed index.html and style.css. Verify by opening index.html.",
  permission_denials: [{ tool_name: "Bash", tool_input: { command: "curl http://example" } }],
  session_id: "sess-abc-123",
});

const HAPPY_BODY = [
  `echo '${INIT}'`,
  `echo '${ASSISTANT}' | sed "s|__DIR__|$PWD|"`,
  // A write counts only once its result comes back clean, as it does here.
  `echo '${TOOL_RESULTS}'`,
  `echo '${RESULT}'`,
  "exit 0",
].join("\n");

/** HAPPY_BODY, counting the spawn first. */
const countingBody = () => [`echo spawned >> "${spawnsFile()}"`, HAPPY_BODY].join("\n");

/**
 * HAPPY_BODY with a real change on disk, distinct per spawn, so the commit
 * that follows EVERY run of it has something to record — and says so in the
 * progress, which is what a test waits on to know the attempt is over.
 */
const TOUCHING_BODY = ['date +%s%N > "$PWD/touched-$$.txt"', HAPPY_BODY].join("\n");

/** What recordRunWork writes when the commit attempt is over — either way. */
const COMMIT_LINE = /Committed as|Not committed/;

function makeProject(id: string): string {
  const dir = path.join(root, "data", "code-projects", id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "project.json"), JSON.stringify({ projectId: id, name: id }));
  fs.writeFileSync(path.join(dir, "index.html"), "<html></html>");
  return dir;
}

/** Every path under `dir`, sorted, each with what it IS — a folder, or a file
 *  and the hash of its bytes. A folder still being written to changes. The
 *  CONTENTS are in it because a late settle can rewrite a file that is already
 *  there (`project.json`, a `.git` index) without adding or removing a single
 *  entry name, and a list of names would call that tree unchanged.
 *  A walk that trips over a directory disappearing under it has answered the
 *  question too — as an assertion, not as a stack. */
function entriesUnder(dir: string): string[] {
  try {
    return fs.readdirSync(dir, { recursive: true, encoding: "utf-8" }).sort().map((rel) => {
      const stat = fs.lstatSync(path.join(dir, rel));
      if (!stat.isFile()) return `${rel} ${stat.isDirectory() ? "dir" : "other"}`;
      const hash = crypto.createHash("sha256").update(fs.readFileSync(path.join(dir, rel))).digest("hex");
      return `${rel} ${hash.slice(0, 16)}`;
    });
  } catch (err) {
    return [`changed under the walk: ${err instanceof Error ? err.message : String(err)}`];
  }
}

function readyDevice(): void {
  installFakeClaude();
  installFakeWrapper(HAPPY_BODY);
  writeConfig({ clawai_token: "claw_test_token", clawai_tier: "flash", coding_agent_enabled: true });
}

beforeEach(async () => {
  restore = saveEnv("HOME", "CLAWBOX_ROOT", "USER", "LOGNAME", "SESSION_SECRET", "CLAWBOX_MCP_TOKEN");
  base = fs.mkdtempSync(path.join(os.tmpdir(), "coding-agent-"));
  home = path.join(base, "home");
  // The checkout lives INSIDE the home, as it does on a real box
  // (/home/clawbox/clawbox). With the two as siblings, every path under the
  // checkout was refused by the "must be inside the home" rule and the
  // checkout guard below it was never reached — so its test passed without
  // ever running the code it names.
  root = path.join(home, "clawbox");
  binDir = path.join(home, ".local", "bin");
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(path.join(root, "data"), { recursive: true });
  process.env.HOME = home;
  process.env.CLAWBOX_ROOT = root;
  // What the web server's own environment carries and a run must not.
  process.env.SESSION_SECRET = "the-web-servers-secret";
  process.env.CLAWBOX_MCP_TOKEN = "the-mcp-bearer-token-value";
  writeConfig({});
  announce.mockClear();
  chatNotice.mockClear();
  vi.resetModules();
  lib = await import("@/lib/coding-agent");
});

afterEach(async () => {
  // Awaited, because the settle path a finished run starts — the commit, the
  // review decision, the pull request — outlives the test that made it and
  // was still spawning `git init` inside the tree removed below. Retrying the
  // removal (maxRetries, added for PRs #643 and #648) did not fix it: CI
  // failed the same way again on #639 with
  // `ENOTEMPTY: directory not empty, rmdir '.../code-projects/site/.git'`.
  await lib._resetCodingAgentStateForTests();
  restore();
  // The retries stay as the backstop for what the drain cannot promise: it is
  // bounded, and a run this teardown had to KILL settles from its child's own
  // handler, which the drain waits for but only up to its budget.
  fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

async function finished(id: string) {
  const run = await lib.waitForRun(id, 15_000);
  if (!run) throw new Error("run vanished");
  return run;
}

describe("readiness", () => {
  it("names each missing piece in the owner's words", async () => {
    const r = await lib.checkReadiness();
    expect(r.ready).toBe(false);
    expect(r.claudeInstalled).toBe(false);
    expect(r.wrapperInstalled).toBe(false);
    expect(r.clawaiConnected).toBe(false);
    expect(r.problems.join("\n")).toMatch(/Claude Code is not installed/);
    expect(r.problems.join("\n")).toMatch(/claude-ds wrapper is missing/);
    expect(r.problems.join("\n")).toMatch(/ClawBox AI is not connected/);
  });

  it("is ready once the installer's files and a ClawBox AI token are there", async () => {
    readyDevice();
    const r = await lib.checkReadiness();
    expect(r).toMatchObject({
      ready: true, claudeInstalled: true, wrapperInstalled: true, clawaiConnected: true,
      capabilityDropAvailable: true, problems: [],
    });
  });

  it("counts the capability stripper among the things a run needs", async () => {
    readyDevice();
    // setpriv is util-linux; if it ever is not here, a run must not start at
    // all rather than start holding the web server's network capabilities.
    expect(await lib.findExecutableOnPath(lib.CAPABILITY_DROP_COMMAND)).toMatch(/\/setpriv$/);
    expect(await lib.findExecutableOnPath("definitely-not-installed-xyz")).toBeNull();
    const r = await lib.checkReadiness();
    expect(r.capabilityDropAvailable).toBe(true);
  });

  it("looks for claude on a login shell's PATH, not the web server's", () => {
    expect(lib.runnerPath().split(":")).toContain(path.join(home, ".local", "bin"));
    expect(lib.wrapperPath()).toBe(path.join(home, ".local", "bin", "claude-ds"));
  });
});

describe("the owner's switch", () => {
  it("is off until the owner turns it on, and the run route's refusal is a 'disabled'", async () => {
    readyDevice();
    writeConfig({ clawai_token: "t", coding_agent_enabled: false });
    expect(await lib.isCodingAgentEnabled()).toBe(false);
    await expect(lib.startRun({ task: "do it", projectId: "p", source: "agent" }))
      .rejects.toMatchObject({ kind: "disabled" });
    await lib.setCodingAgentEnabled(true);
    expect(await lib.isCodingAgentEnabled()).toBe(true);
  });

  it("refuses every cloud run under the local-only AI lock, before anything of it is touched (TASK-2501)", async () => {
    readyDevice();
    writeConfig({ clawai_token: "claw_test_token", clawai_tier: "flash", coding_agent_enabled: true, ai_cloud_lock: true });
    await expect(lib.startRun({ task: "do it", projectId: "no-such-project", source: "agent", provider: "clawbox-ai" }))
      .rejects.toMatchObject({ kind: "not_ready", code: "cloud_ai_locked" });
    expect(fs.existsSync(argvFile())).toBe(false);
    // With no provider named the box's own engine answers under the lock
    // (PR-E), and this box has none set up: not ready, and nothing spawned.
    await expect(lib.startRun({ task: "do it", projectId: "no-such-project", source: "agent" }))
      .rejects.toMatchObject({ kind: "not_ready" });
    expect(fs.existsSync(argvFile())).toBe(false);
    const readiness = await lib.checkReadiness();
    expect(readiness.ready).toBe(false);
  });

  it("refuses before spawning when the harness is not ready", async () => {
    writeConfig({ coding_agent_enabled: true });
    installFakeWrapper(HAPPY_BODY);
    await expect(lib.startRun({ task: "do it", projectId: "p", source: "agent" }))
      .rejects.toMatchObject({ kind: "not_ready" });
    expect(fs.existsSync(argvFile())).toBe(false);
  });
});

describe("where a run may work", () => {
  beforeEach(() => readyDevice());

  it("takes a code project by id and records its real absolute folder", async () => {
    const dir = makeProject("notes");
    const run = await lib.startRun({ task: "add a title", projectId: "notes", source: "agent" });
    expect(run.projectId).toBe("notes");
    expect(run.directory).toBe(fs.realpathSync(dir));
    await finished(run.id);
  });

  it("refuses a project that does not exist, and a bad id", async () => {
    await expect(lib.startRun({ task: "x", projectId: "missing", source: "agent" })).rejects.toMatchObject({ kind: "not_found" });
    await expect(lib.startRun({ task: "x", projectId: "../etc", source: "agent" })).rejects.toMatchObject({ kind: "invalid" });
  });

  it("refuses the ClawBox OS checkout itself but allows a project folder under it", async () => {
    // The message matters as much as the refusal: it is what tells the agent
    // this folder is off limits by rule, not missing.
    await expect(lib.resolveWorkingDirectory({ directory: root }))
      .rejects.toThrow(/checkout itself is off limits/);
    fs.mkdirSync(path.join(root, "src"), { recursive: true });
    await expect(lib.resolveWorkingDirectory({ directory: path.join(root, "src") }))
      .rejects.toThrow(/checkout itself is off limits/);
    const dir = makeProject("p1");
    await expect(lib.resolveWorkingDirectory({ directory: dir })).resolves.toEqual({ directory: fs.realpathSync(dir), projectId: "p1" });
    // The projects folder itself is not a project.
    await expect(lib.resolveWorkingDirectory({ directory: path.dirname(dir) })).rejects.toMatchObject({ kind: "invalid" });
  });

  it("refuses credential folders, folders outside the home, and relative paths", async () => {
    fs.mkdirSync(path.join(home, ".ssh"), { recursive: true });
    fs.mkdirSync(path.join(home, ".openclaw", "workspace"), { recursive: true });
    await expect(lib.resolveWorkingDirectory({ directory: path.join(home, ".ssh") })).rejects.toMatchObject({ kind: "invalid" });
    await expect(lib.resolveWorkingDirectory({ directory: path.join(home, ".openclaw", "workspace") })).rejects.toMatchObject({ kind: "invalid" });
    await expect(lib.resolveWorkingDirectory({ directory: os.tmpdir() })).rejects.toMatchObject({ kind: "invalid" });
    await expect(lib.resolveWorkingDirectory({ directory: "projects/x" })).rejects.toMatchObject({ kind: "invalid" });
    await expect(lib.resolveWorkingDirectory({ directory: path.join(home, "nope") })).rejects.toMatchObject({ kind: "not_found" });
  });

  it("confines a run to a folder INSIDE the project folder once one is set", async () => {
    // The owner's rule: every run's folder is a project the owner can find
    // again, and the project folder is the shelf they all sit on.
    const projectsDir = path.join(home, "Projects");
    fs.mkdirSync(path.join(projectsDir, "shop"), { recursive: true });
    fs.mkdirSync(path.join(home, "elsewhere"), { recursive: true });
    writeConfig({ coding_agent_default_directory: projectsDir });
    await expect(lib.resolveWorkingDirectory({ directory: path.join(projectsDir, "shop") })).resolves.toMatchObject({ directory: fs.realpathSync(path.join(projectsDir, "shop")) });
    await expect(lib.resolveWorkingDirectory({ directory: "shop" })).resolves.toMatchObject({ directory: fs.realpathSync(path.join(projectsDir, "shop")) });
    await expect(lib.resolveWorkingDirectory({ directory: path.join(home, "elsewhere") })).rejects.toMatchObject({ kind: "invalid", message: expect.stringContaining("inside your project folder") });
    // The project folder itself is not a run's folder either.
    await expect(lib.resolveWorkingDirectory({ directory: projectsDir })).rejects.toMatchObject({ kind: "invalid" });
    // And nothing at all is not "the project folder": it asks for a folder in it.
    await expect(lib.resolveWorkingDirectory({})).rejects.toMatchObject({ kind: "invalid", message: expect.stringContaining(projectsDir) });
    // A code project stays fine wherever it lives.
    fs.mkdirSync(path.join(root, "data", "code-projects", "site"), { recursive: true });
    await expect(lib.resolveWorkingDirectory({ projectId: "site" })).resolves.toMatchObject({ projectId: "site" });
    // Moving the project folder itself is still allowed: the setting is
    // validated as a default, not as a run's folder.
    fs.mkdirSync(path.join(home, "Work"), { recursive: true });
    await expect(lib.setDefaultDirectory(path.join(home, "Work"))).resolves.toBe(fs.realpathSync(path.join(home, "Work")));
  });

  it("refuses the home directory itself — acceptEdits would auto-approve edits to ~/.bashrc", async () => {
    await expect(lib.resolveWorkingDirectory({ directory: home })).rejects.toMatchObject({ kind: "invalid" });
  });

  it("denies every data/ entry except the public subtrees, and never the working folder", () => {
    fs.mkdirSync(path.join(root, "data", "cloudflared"), { recursive: true });
    fs.mkdirSync(path.join(root, "data", "webapps"), { recursive: true });
    fs.writeFileSync(path.join(root, "data", "network.env"), "x");
    const rules = lib.fileDenyRules();
    expect(rules).toContain(`Read(/${path.join(root, "data", "cloudflared")}/**)`);
    expect(rules).toContain(`Edit(/${path.join(root, "data", "network.env")})`);
    expect(rules.some((r) => r.includes(`${path.join(root, "data", "webapps")}`))).toBe(false);
    expect(rules.some((r) => r.includes(`${path.join(root, "data", "code-projects")}`))).toBe(false);
    expect(lib.denyRulesCover(rules, path.join(root, "data", "code-projects", "site"))).toBe(false);
    expect(lib.denyRulesCover(rules, path.join(root, "data", "cloudflared", "cert.pem"))).toBe(true);
  });

  it("denies the email stores by name, whether or not they exist yet", () => {
    // All three are named rather than discovered: a run must not read who the
    // owner mailed, what a queued draft says, or the code that releases one —
    // and each of those files only appears once mail has been used, so a rule
    // built from what is on disk would leave a fresh box uncovered.
    const rules = lib.fileDenyRules();
    for (const name of ["email-pending.json", "email-outcomes.json", "email-approval-prompts.json"]) {
      expect(lib.denyRulesCover(rules, path.join(root, "data", name))).toBe(true);
    }
  });

  it("denies the checkout's own top-level entries — the brief's promise, made true", () => {
    // Everything directly under the checkout except data/, whose entries the
    // pass above already covers one by one: src/, mcp/, scripts/ and
    // package.json were open to Read while the brief told the run they were
    // refused.
    fs.mkdirSync(path.join(root, "src", "lib"), { recursive: true });
    fs.mkdirSync(path.join(root, "data", "code-projects"), { recursive: true });
    fs.writeFileSync(path.join(root, "package.json"), "{}");
    const rules = lib.fileDenyRules();
    expect(rules).toContain(`Read(/${path.join(root, "src")}/**)`);
    expect(rules).toContain(`Edit(/${path.join(root, "package.json")})`);
    expect(rules).toContain(`Write(/${path.join(root, ".env")})`);
    expect(lib.denyRulesCover(rules, path.join(root, "src", "lib", "auth.ts"))).toBe(true);
    // data/ itself is never denied as a tree — the working folder lives under it.
    expect(rules).not.toContain(`Read(/${path.join(root, "data")}/**)`);
    expect(lib.denyRulesCover(rules, path.join(root, "data", "code-projects", "site"))).toBe(false);
    // A folder outside the checkout is untouched.
    expect(lib.denyRulesCover(rules, path.join(home, "Projects", "my-app"))).toBe(false);
  });

  it("allows an ordinary folder in the home", async () => {
    const dir = path.join(home, "projects", "site");
    fs.mkdirSync(dir, { recursive: true });
    await expect(lib.resolveWorkingDirectory({ directory: dir })).resolves.toEqual({ directory: fs.realpathSync(dir), projectId: null });
  });

  it("needs a task", async () => {
    makeProject("p");
    await expect(lib.startRun({ task: "   ", projectId: "p", source: "agent" })).rejects.toMatchObject({ kind: "invalid" });
    await expect(lib.startRun({ task: "x".repeat(lib.MAX_TASK_CHARS + 1), projectId: "p", source: "agent" })).rejects.toMatchObject({ kind: "invalid" });
  });
});

describe("a run", () => {
  beforeEach(() => readyDevice());

  it("spawns the wrapper with the headless flags, the task on stdin and an explicit environment", async () => {
    makeProject("site");
    const run = await lib.startRun({ task: "Add a dark mode toggle", projectId: "site", source: "agent" });
    expect(run.status).toBe("running");
    await finished(run.id);

    // What the wrapper received: setpriv strips its own arguments at `--`, so
    // the wrapper still sees exactly the Claude Code flags. That it ran at all
    // is the evidence the setpriv chain is well-formed.
    const argv = fs.readFileSync(argvFile(), "utf-8").split("\n").filter(Boolean);
    const joined = argv.join(" ");
    expect(argv[0]).toBe("-p");
    expect(joined).toContain("--verbose");
    expect(joined).toContain("--output-format stream-json");
    expect(joined).toContain("--permission-mode acceptEdits");
    expect(joined).toContain("--setting-sources user");

    // No price ceiling: --max-budget-usd priced an unknown model name, so it
    // never meant anything here. Steps and (optionally) tokens bound a run now.
    expect(joined).not.toContain("--max-budget-usd");
    expect(joined).toContain(`--max-turns ${lib.DEFAULT_MAX_TURNS}`);
    // Full command access is permanent now, so the allow-list is Bash(*) and
    // the command deny-list is gone. The FILE rules below still ship.
    expect(joined).toContain(`--tools ${lib.toolsFor(true, run.effort)}`);
    expect(argv[argv.indexOf("--allowedTools") + 1]).toBe("Bash(*)");
    // The default effort is xhigh (TASK-1749): no standing workflow fan-out,
    // so neither the Workflow tool nor the ultracode brief rides along.
    expect(run.effort).toBe("xhigh");
    expect(argv[argv.indexOf("--tools") + 1].split(",")).not.toContain(lib.WORKFLOW_TOOL);
    expect(argv[argv.indexOf("--append-system-prompt") + 1]).not.toContain("Ultracode is on");
    // Chosen, ultracode's orchestration tool is listed AND pre-approved —
    // listed alone it is refused headlessly.
    const ultra = lib.buildRunArgs({ effort: lib.ULTRACODE_EFFORT });
    expect(ultra[ultra.indexOf("--tools") + 1].split(",")).toContain(lib.WORKFLOW_TOOL);
    expect(ultra[ultra.indexOf("--allowedTools") + 2]).toBe(lib.WORKFLOW_TOOL);
    expect(ultra[ultra.indexOf("--append-system-prompt") + 1]).toContain("Ultracode is on");
    for (const rule of lib.BASH_DENYLIST) expect(argv).not.toContain(rule);
    expect(argv).toContain("--disallowedTools");
    // The one command list that IS shipped: killing by name, and killing
    // everything, are denied even though every command is otherwise allowed.
    const denied = argv.slice(argv.indexOf("--disallowedTools") + 1);
    for (const rule of lib.BASH_KILL_DENYLIST) expect(denied).toContain(rule);
    // A run may read what it put in /tmp; the rule is the last of the allowed list.
    expect(argv.slice(argv.indexOf("--allowedTools") + 1, argv.indexOf("--disallowedTools"))).toContain(lib.TMP_READ_RULE);
    expect(argv).toContain("--agents");
    // The credential folders and this checkout's secrets are denied to
    // Read/Edit/Write — but never the run's own folder under data/, because a
    // deny rule outranks acceptEdits and the run could not edit anything.
    expect(argv).toContain(`Read(/${path.join(home, ".ssh")}/**)`);
    expect(argv).toContain(`Write(/${path.join(root, "data", "config.json")})`);
    expect(argv).toContain(`Read(/${path.join(root, "data", ".mcp-token")})`);
    // The Hermes plugin's reporter secret, denied by name before it is first minted.
    expect(argv).toContain(`Read(/${path.join(root, "data", ".hermes-approvals-token")})`);
    expect(argv).not.toContain(`Write(/${path.join(root, "data")}/**)`);
    const denyRules = argv.slice(argv.indexOf("--disallowedTools") + 1);
    expect(lib.denyRulesCover(denyRules, run.directory)).toBe(false);
    expect(lib.denyRulesCover(denyRules, path.join(root, "data", "config.json"))).toBe(true);
    expect(lib.denyRulesCover(denyRules, path.join(home, ".ssh", "id_ed25519"))).toBe(true);
    expect(argv).not.toContain("--resume");
    // No positional task: it went over stdin — with one line about what the
    // folder holds, so a named file is Read and not first Globbed for
    // (bench s-01, 2026-09-05: a discovery turn over a two-file folder), and
    // one clause about the files this run was handed, which for a run that was
    // handed none is what stops it hunting for a picture on the disk.
    expect(stdinText()).toBe(
      "Add a dark mode toggle\n\n[ClawBox harness: this folder contains: index.html, project.json"
      + ` no files were given to this run (${path.join(root, "data", "coding-agent-inputs", run.id)} is where any would be). ${askOwnName()}]`,
    );

    const env = Object.fromEntries(
      fs.readFileSync(envFile(), "utf-8").split("\n").filter((l) => l.includes("=")).map((l) => {
        const i = l.indexOf("=");
        return [l.slice(0, i), l.slice(i + 1)];
      }),
    );
    expect(env.HOME).toBe(home);
    expect(env.CLAWBOX_ROOT).toBe(root);
    expect(env.PATH.split(":")).toContain(binDir);
    expect(env.SESSION_SECRET).toBeUndefined();
    expect(env.CLAWBOX_MCP_TOKEN).toBeUndefined();
    expect(env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC).toBe("1");
    // Claude Code ends a turn by itself after 8 refused stops in a row; the keep-alive hook refuses up to 20 (TASK-4194).
    expect(env.CLAUDE_CODE_STOP_HOOK_BLOCK_CAP).toBe("20");
  });

  // TASK-1749: a NEW run gets the lean brief, the lean helper sentence and
  // the per-run visual decision, frozen on its record (a record from before
  // the decision reads as visual: routes/coding-agent/diet.test.ts).
  it("gives a new run the lean brief, lean helpers and the visual decision", async () => {
    const dir = makeProject("parser");
    fs.rmSync(path.join(dir, "index.html"));
    fs.writeFileSync(path.join(dir, "main.py"), "print('hi')\n");
    const plain = await finished((await lib.startRun({ task: "Fix the parser in main.py", projectId: "parser", source: "agent" })).id);
    expect(plain.visual).toBe(false);
    let argv = fs.readFileSync(argvFile(), "utf-8").split("\n").filter(Boolean);
    let prompt = argv[argv.indexOf("--append-system-prompt") + 1];
    expect(prompt).not.toContain("Delegate instead of doing everything in one thread");
    expect([lib.leanHelpersBrief(false), lib.leanHelpersBrief(true)].some((s) => prompt.includes(s))).toBe(true);
    expect(prompt).not.toContain(lib.LEAN_VISUAL_BRIEF);
    // Its server holds no browser family, only the run's assistant_message.
    expect(JSON.parse(argv[argv.indexOf("--mcp-config") + 1]).mcpServers.clawbox.env.CLAWBOX_RUN_BROWSER).toBe("0");

    makeProject("site");
    const visual = await finished((await lib.startRun({ task: "Fix the parser", projectId: "site", source: "agent" })).id);
    // The folder has an index.html: the run keeps the tools and the browser block.
    expect(visual.visual).toBe(true);
    argv = fs.readFileSync(argvFile(), "utf-8").split("\n").filter(Boolean);
    prompt = argv[argv.indexOf("--append-system-prompt") + 1];
    expect(prompt).toContain(lib.LEAN_VISUAL_BRIEF);
    expect(argv).toContain("--mcp-config");
  });

  // TASK-3482: a task that names a kit style builds an app though it says
  // neither "app" nor a visual word; backend work still hears nothing of it.
  it("gives the app styles brief to a task naming a kit style in an empty project, not to a backend task", async () => {
    const brief = () => {
      const argv = fs.readFileSync(argvFile(), "utf-8").split("\n").filter(Boolean);
      return argv[argv.indexOf("--append-system-prompt") + 1];
    };
    fs.rmSync(path.join(makeProject("timer"), "index.html"));
    const timer = await finished((await lib.startRun({ task: "Make a Swiss Grid pomodoro timer", projectId: "timer", source: "agent" })).id);
    expect(timer.visual).toBe(false);
    expect(brief()).toContain(lib.appStylesBrief());

    fs.rmSync(path.join(makeProject("backup"), "index.html"));
    await finished((await lib.startRun({ task: "Fix the backup script", projectId: "backup", source: "agent" })).id);
    expect(brief()).not.toContain("ClawBox app styles");
  });

  it("turns the stream-json into a faithful record and tells the owner", async () => {
    makeProject("site");
    const started = await lib.startRun({ task: "Add a dark mode toggle", projectId: "site", source: "owner" });
    const run = await finished(started.id);

    expect(run.status).toBe("completed");
    expect(run.source).toBe("owner");
    expect(run.sessionId).toBe("sess-abc-123");
    expect(run.model).toBe("deepseek-v4-flash");
    expect(run.summary).toMatch(/Changed index.html/);
    expect(run.numTurns).toBe(3);
    expect(run.permissionDenials).toBe(1);
    expect(run.commandsRun).toBe(1);
    expect(run.filesTouched).toEqual(["index.html", "style.css"]);
    expect(run.progress).toContain("$ npm test");
    expect(run.progress.at(-1)).toBe("Finished: completed");
    expect(run.completedAt).not.toBeNull();
    expect(run.exitCode).toBe(0);

    // With acceptance checks on (the default) the notice is the settle chain's
    // to send, once it is past the step that may ask the run for its list.
    await vi.waitFor(() => expect(announce).toHaveBeenCalledTimes(1), { timeout: 20_000 });
    expect(announce.mock.calls[0][0]).toMatchObject({ id: run.id, status: "completed" });
  });

  it("is kept on disk at 0600, newest first, and survives a fresh import", async () => {
    makeProject("site");
    const first = await lib.startRun({ task: "one", projectId: "site", source: "agent" });
    await finished(first.id);
    const second = await lib.startRun({ task: "two", projectId: "site", source: "agent" });
    await finished(second.id);

    expect(fs.statSync(runsFile()).mode & 0o777).toBe(0o600);
    expect(fs.existsSync(`${runsFile()}.tmp`)).toBe(false);
    expect(lib.listRuns().map((r) => r.id)).toEqual([second.id, first.id]);
    expect(first.id).toMatch(lib.RUN_ID_RE);

    await lib._resetCodingAgentStateForTests();
    vi.resetModules();
    const again = await import("@/lib/coding-agent");
    expect(again.getRun(first.id)?.summary).toMatch(/Changed/);
    await again._resetCodingAgentStateForTests();
  });

  it("has stopped writing in the project folder once a killed run's state is reset", async () => {
    // A run that is still going when the teardown arrives is SIGKILLed by the
    // reset — and settles from its own child's `close` handler, after it. So
    // the commit, the review decision and the pull request all begin once the
    // reset has returned, and the removal below runs into a `git init` that is
    // still creating .git. That is how CI failed on #639, #643 and #648 with
    //   ENOTEMPTY: directory not empty, rmdir '.../code-projects/site/.git'
    // (#665 has since moved a NATURALLY finished run's commit ahead of its
    // waiters, which closes the other half of the same defect; a killed run
    // has no waiter to be ahead of.)
    //
    // Pictures off: the icon draw has a budget of its own and is deliberately
    // left running (see commitProjectAssets), so it is not what this asserts.
    writeConfig({
      clawai_token: "claw_test_token",
      clawai_tier: "flash",
      coding_agent_enabled: true,
      coding_agent_generate_images: false,
    });
    // Changes something, then stays up: the settle path only commits a run
    // that touched a file, and the run has to be live at the reset.
    installFakeWrapper([
      `echo '${INIT}'`,
      `echo '${ASSISTANT}' | sed "s|__DIR__|$PWD|"`,
      `echo '${TOOL_RESULTS}'`,
      "sleep 30",
    ].join("\n"));
    const project = makeProject("site");
    const run = await lib.startRun({ task: "one", projectId: "site", source: "agent" });
    await vi.waitFor(() => {
      expect(lib.getRun(run.id)?.filesTouched.length).toBeGreaterThan(0);
    }, { timeout: 10_000 });

    await lib._resetCodingAgentStateForTests();

    const settled = entriesUnder(project);
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(entriesUnder(project)).toEqual(settled);
  });

  it("reads a corrupt runs file as empty rather than failing", async () => {
    fs.writeFileSync(runsFile(), "{ not json");
    expect(lib.listRuns()).toEqual([]);
    makeProject("site");
    const run = await lib.startRun({ task: "one", projectId: "site", source: "agent" });
    await finished(run.id);
    expect(JSON.parse(fs.readFileSync(runsFile(), "utf-8"))).toHaveLength(1);
  });

  it("allows one run at a time and can be stopped", async () => {
    installFakeWrapper(`echo '${INIT}'\nsleep 30\nexit 0`);
    makeProject("site");
    const run = await lib.startRun({ task: "slow", projectId: "site", source: "agent" });
    await expect(lib.startRun({ task: "another", projectId: "site", source: "agent" })).rejects.toMatchObject({ kind: "busy" });
    expect(lib.runningCount()).toBe(1);

    lib.stopRun(run.id);
    const done = await finished(run.id);
    expect(done.status).toBe("stopped");
    expect(lib.runningCount()).toBe(0);
    // Idempotent on a finished run.
    expect(lib.stopRun(run.id).status).toBe("stopped");
    expect(() => lib.stopRun("run-nope0000")).toThrow(/no coding run/);
  });

  it("reports a turn ceiling as a failure that can be resumed in the same folder", async () => {
    installFakeWrapper(`echo '${INIT}'\necho '{"type":"result","subtype":"error_max_turns","is_error":true,"num_turns":60,"session_id":"sess-abc-123"}'\nexit 0`);
    makeProject("site");
    const first = await finished((await lib.startRun({ task: "big", projectId: "site", source: "agent" })).id);
    expect(first.status).toBe("failed");
    // "step limit" in the owner's words, the turns taken against the run's
    // own ceiling, and the way on (the Continue action) named.
    expect(first.error).toMatch(/step limit \(60 of \d+\)/);
    expect(first.error).toMatch(/Continue/);
    expect(first.sessionId).toBe("sess-abc-123");

    installFakeWrapper(HAPPY_BODY);
    const resumed = await lib.startRun({ task: "finish the rest", resumeRunId: first.id, source: "agent" });
    expect(resumed.directory).toBe(first.directory);
    expect(resumed.projectId).toBe("site");
    await finished(resumed.id);
    const argv = fs.readFileSync(argvFile(), "utf-8").split("\n");
    expect(argv[argv.indexOf("--resume") + 1]).toBe("sess-abc-123");
  });

  it("does NOT replay a session poisoned by an auth failure — it starts fresh", async () => {
    // Observed on a real box: a transient upstream failure at 09:01 recorded
    // session a5ef1ff6; the run was resumed at 09:05 into that same session
    // and failed identically, because Claude Code persists the failure IN the
    // session. One cloud hiccup became a permanently broken project.
    installFakeWrapper(`echo '${INIT}'\necho '{"type":"result","subtype":"error_during_execution","is_error":true,"errors":["Failed to authenticate. API Error: Attention Required! | Cloudflare"],"session_id":"sess-abc-123"}'\nexit 0`);
    makeProject("site");
    const first = await finished((await lib.startRun({ task: "build it", projectId: "site", source: "agent" })).id);
    expect(first.status).toBe("failed");
    expect(first.error).toMatch(/authenticate/i);
    // The session exists, but resuming it cannot help.
    expect(first.sessionId).toBe("sess-abc-123");
    expect(first.resumable).toBe(false);

    installFakeWrapper(HAPPY_BODY);
    const second = await lib.startRun({ task: "carry on", resumeRunId: first.id, source: "agent" });
    await finished(second.id);
    const argv = fs.readFileSync(argvFile(), "utf-8").split("\n");
    expect(argv).not.toContain("--resume");
    expect(second.progress.join(" ")).toMatch(/Starting fresh/);
    // Same folder, so the work continues where it was.
    expect(second.directory).toBe(first.directory);
  });

  it("still resumes a run that merely ran out of room", async () => {
    installFakeWrapper(`echo '${INIT}'\necho '{"type":"result","subtype":"error_max_turns","is_error":true,"num_turns":60,"session_id":"sess-abc-123"}'\nexit 0`);
    makeProject("site");
    const first = await finished((await lib.startRun({ task: "big", projectId: "site", source: "agent" })).id);
    expect(first.resumable).toBe(true);

    installFakeWrapper(HAPPY_BODY);
    await finished((await lib.startRun({ task: "finish it", resumeRunId: first.id, source: "agent" })).id);
    const argv = fs.readFileSync(argvFile(), "utf-8").split("\n");
    expect(argv[argv.indexOf("--resume") + 1]).toBe("sess-abc-123");
  });

  it("holds only a TYPED task to the owner's limit — a follow-up the box wrote is clipped, never refused", async () => {
    // TASK-901: a review round quotes GitHub, and the typed limit refused it.
    makeProject("site");
    const first = await finished((await lib.startRun({ task: "build", projectId: "site", source: "agent" })).id);

    // A continuation someone TYPED is still refused past the limit.
    await expect(lib.startRun({ task: "x".repeat(lib.MAX_TASK_CHARS + 1), resumeRunId: first.id, source: "agent" }))
      .rejects.toMatchObject({ kind: "invalid" });

    // The box's own round starts even past ITS ceiling, clipped with a marker.
    const round = await lib.startRun({
      task: "y".repeat(lib.MAX_BOX_TASK_CHARS + 500),
      resumeRunId: first.id,
      source: "agent",
      reviewLoopOf: first.id,
      reviewRound: 1,
    });
    expect(round.task).toHaveLength(lib.MAX_BOX_TASK_CHARS);
    expect(round.task.endsWith("\n…(truncated)")).toBe(true);
    expect((await finished(round.id)).status).toBe("completed");

    // A coding team's run is the box's too: its worker text is built to
    // TEAM_TASK_CHARS, past the typed limit, and starts.
    announce.mockClear();
    const worker = await lib.startRun({ task: "w".repeat(lib.TEAM_TASK_CHARS), projectId: "site", source: "owner", team: { id: "team-abcdefgh", role: "worker", taskId: "t1" } });
    expect(worker.task).toHaveLength(lib.TEAM_TASK_CHARS);
    expect((await finished(worker.id)).status).toBe("completed");
    // And it sends no finish notice of its own: the owner hears once, when the TEAM settles.
    expect(announce).not.toHaveBeenCalled();
  });

  it("does not report a run finished on a result event alone — the process must exit", async () => {
    // A resumed session on a real box (run-qqj1io65) emitted a result-shaped
    // event and then kept working for three minutes; the record said
    // "completed" while files were still being written.
    const flag = path.join(base, "let-the-wrapper-exit");
    installFakeWrapper([
      `echo '${INIT}'`,
      `echo '${RESULT}'`,
      `while [ ! -f "${flag}" ]; do sleep 0.05; done`,
      "exit 0",
    ].join("\n"));
    makeProject("site");
    const started = await lib.startRun({ task: "t", projectId: "site", source: "agent" });
    // Wait until the result event has been parsed (its summary lands): the
    // process is still alive, so the run must still say running.
    await vi.waitFor(() => { expect(lib.getRun(started.id)?.summary).toMatch(/Changed/); }, { timeout: 5000 });
    expect(lib.getRun(started.id)?.status).toBe("running");
    fs.writeFileSync(flag, "");
    const run = await finished(started.id);
    expect(run.status).toBe("completed");
    expect(run.numTurns).toBe(3);
  });

  it("tells a resumed session its NEW evidence folder, on stdin with the task", async () => {
    installFakeWrapper(`echo '${INIT}'\necho '{"type":"result","subtype":"error_max_turns","is_error":true,"num_turns":60,"session_id":"sess-abc-123"}'\nexit 0`);
    makeProject("site");
    const first = await finished((await lib.startRun({ task: "big", projectId: "site", source: "agent" })).id);
    const firstStdin = stdinText();
    expect(firstStdin).not.toContain("evidence folder"); // a fresh run gets the bare task

    installFakeWrapper(HAPPY_BODY);
    const resumed = await finished((await lib.startRun({ task: "finish it", resumeRunId: first.id, source: "agent" })).id);
    const stdin = stdinText();
    expect(stdin).toContain("finish it");
    expect(stdin).toContain(resumed.id); // the NEW run's folder…
    expect(stdin).not.toContain(first.id); // …not the previous run's
  });

  it("resumes a COMPLETED run's session — a finished conversation is safe to continue", async () => {
    installFakeWrapper(HAPPY_BODY);
    makeProject("site");
    const first = await finished((await lib.startRun({ task: "build", projectId: "site", source: "agent" })).id);
    expect(first.status).toBe("completed");

    const followUp = await finished((await lib.startRun({ task: "polish it", resumeRunId: first.id, source: "agent" })).id);
    const argv = fs.readFileSync(argvFile(), "utf-8").split("\n");
    expect(argv[argv.indexOf("--resume") + 1]).toBe("sess-abc-123");
    expect(followUp.directory).toBe(first.directory);
  });

  describe("the automatic review pass", () => {
    const allRuns = () => JSON.parse(fs.readFileSync(runsFile(), "utf-8")) as { id: string; reviewOf: string | null }[];

    it("follows a completed run with ONE review pass in the same session — and never a second", async () => {
      installFakeClaude();
      installFakeWrapper(TOUCHING_BODY);
      writeConfig({ clawai_token: "claw_test_token", clawai_tier: "flash", coding_agent_enabled: true, coding_agent_review_pass: true });
      makeProject("site");
      const first = await finished((await lib.startRun({ task: "build", projectId: "site", source: "agent" })).id);
      expect(first.status).toBe("completed");

      // The pass starts only after the commit attempt has finished either way.
      await vi.waitFor(() => { expect(allRuns().length).toBe(2); }, { timeout: 10_000 });
      const review = await finished(allRuns()[0].id);
      expect(review.reviewOf).toBe(first.id);
      expect(review.status).toBe("completed");
      expect(review.progress.join("\n")).toContain(`Automatic review pass of ${first.id}`);
      const argv = fs.readFileSync(argvFile(), "utf-8").split("\n");
      expect(argv[argv.indexOf("--resume") + 1]).toBe("sess-abc-123");
      const task = stdinText();
      expect(task).toContain("Automatic review pass");
      // The pass runs the verification itself and claims only what it ran.
      expect(task).toMatch(/Start by running the project's own verification/);
      expect(task).toMatch(/a result from the earlier session is not yours to claim/);
      // The pass IS the review: it is told not to send the reviewer helper.
      expect(argv[argv.indexOf("--append-system-prompt") + 1]).toContain(lib.leanHelpersBrief(true));

      // The review pass itself completed and touched files — and must NOT
      // chain: once ITS commit attempt is over (the moment a follow-up would
      // start), there is still no third run.
      await vi.waitFor(() => { expect(lib.getRun(review.id)?.progress.join("\n")).toMatch(COMMIT_LINE); }, { timeout: 10_000 });
      expect(allRuns().length).toBe(2);
    });

    it("does not start after the owner pressed Stop, even when the run settles completed", async () => {
      // The final result event is applied ahead of the stop so a stop that
      // raced the finish keeps the work — but the owner's gesture still means
      // "no more of this": no automatic follow-up may start.
      installFakeClaude();
      const flag = path.join(base, "reviewed-stop-flag");
      installFakeWrapper([
        `echo '${INIT}'`,
        `echo '${ASSISTANT}' | sed "s|__DIR__|$PWD|"`,
        `echo '${TOOL_RESULTS}'`,
        `echo '${RESULT}'`,
        `while [ ! -f "${flag}" ]; do sleep 0.05; done`,
        "exit 0",
      ].join("\n"));
      writeConfig({ clawai_token: "claw_test_token", clawai_tier: "flash", coding_agent_enabled: true, coding_agent_review_pass: true });
      makeProject("site");
      const started = await lib.startRun({ task: "build", projectId: "site", source: "agent" });
      await vi.waitFor(() => { expect(lib.getRun(started.id)?.summary).toMatch(/Changed/); }, { timeout: 5000 });
      await lib.stopRun(started.id);
      const run = await finished(started.id);
      expect(run.status).toBe("completed"); // the raced stop keeps the work…
      // …but no review pass follows a Stop: once the commit attempt is over
      // (the moment a follow-up would start), the run is still alone.
      await vi.waitFor(() => { expect(lib.getRun(started.id)?.progress.join("\n")).toMatch(COMMIT_LINE); }, { timeout: 10_000 });
      expect(allRuns().length).toBe(1);
    });

    it("announces the run its paused review pass held back once the owner stops that pass", async () => {
      // The run had a deliverable, so its finish notice waits for the gate the
      // review pass ends in; a pass paused and then stopped never reached it,
      // and neither the desktop nor the chat that asked ever heard (TASK-2132).
      installFakeClaude();
      const flag = path.join(base, "review-pause-flag");
      installFakeWrapper([
        `if grep -q "Automatic review pass" "${stdinFile()}"; then`,
        `  echo '${INIT}'`,
        `  while [ ! -f "${flag}" ]; do sleep 0.05; done`,
        "  exit 0",
        "fi",
        'echo done > "$PWD/out.txt"',
        TOUCHING_BODY,
      ].join("\n"));
      writeConfig({ clawai_token: "claw_test_token", clawai_tier: "flash", coding_agent_enabled: true, coding_agent_review_pass: true });
      makeProject("site");
      const first = await finished((await lib.startRun({ task: "build", projectId: "site", source: "agent", deliverable: { kind: "paths", paths: ["out.txt"] } })).id);
      expect(first.status).toBe("completed");
      await vi.waitFor(() => { expect(allRuns().length).toBe(2); }, { timeout: 10_000 });
      const pass = allRuns().find((r) => r.reviewOf === first.id)!;
      await vi.waitFor(() => { expect(lib.getRun(pass.id)?.sessionId).toBe("sess-abc-123"); }, { timeout: 10_000 });
      lib.pauseRun(pass.id);
      expect((await finished(pass.id)).status).toBe("paused");
      // The owner stops it later, as on a box: the pause's own chain is over by then.
      expect(await lib.waitForRunSettled(pass.id, 10_000)).toBe(true);
      // Held: the gate has not looked at the run yet.
      expect(announce.mock.calls.map(([r]) => (r as { id: string }).id)).not.toContain(first.id);

      expect(lib.stopRun(pass.id).status).toBe("stopped");
      await vi.waitFor(() => {
        expect(announce.mock.calls.map(([r]) => (r as { id: string }).id)).toContain(first.id);
      }, { timeout: 10_000 });
      expect(lib.getRun(first.id)?.status).toBe("completed");
    });

    it("records a commit the run made ITSELF, so the pull request step and the row see it", async () => {
      // The angry-pigs run (2026-09-05) committed its own work through its
      // shell; the settle's `git add -A` then staged nothing, the record said
      // no commit, and "Nothing was committed" closed a pull request over a
      // branch two commits ahead of its base.
      readyDevice();
      const dir = makeProject("site");
      const g = (...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=T", "-c", "user.email=t@example.com", ...args], { encoding: "utf-8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", HOME: home } }).trim();
      g("init", "--quiet"); g("add", "-A"); g("commit", "--quiet", "-m", "before");
      installFakeWrapper([
        `echo '${INIT}'`,
        'echo "mine" > "$PWD/mine.txt"',
        'git -C "$PWD" -c user.name=Run -c user.email=run@example.com add -A && git -C "$PWD" -c user.name=Run -c user.email=run@example.com commit -q -m "the run commits"',
        `echo '${JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Write", input: { file_path: `${dir}/mine.txt` } }] } })}'`,
        `echo '{"type":"result","subtype":"success","num_turns":2,"result":"Committed it myself."}'`,
        "exit 0",
      ].join("\n"));
      const done = await finished((await lib.startRun({ task: "build", projectId: "site", source: "agent" })).id);
      await vi.waitFor(() => { expect(lib.getRun(done.id)?.commit).toBeTruthy(); }, { timeout: 10_000 });
      const run = lib.getRun(done.id)!;
      // The run works in a copy of the project now, so its own commit is the
      // tip of its own branch — and the settle merges that branch home, which
      // is how the project's history comes to hold it.
      expect(run.worktree?.branch).toBe(`clawbox/${run.id}`);
      expect(run.commit).toBe(g("rev-parse", "--short", run.worktree!.branch));
      expect(run.commitError).toBeNull();
      expect(run.progress.join("\n")).toMatch(/Committed by the run itself as /);
      // The merge lands first and the copy is taken away just after it, so
      // both are waited for rather than one being read off the other.
      await vi.waitFor(() => { expect(g("log", "--oneline")).toMatch(/the run commits/); }, { timeout: 10_000 });
      await vi.waitFor(() => { expect(lib.getRun(done.id)?.worktree?.removed).toBe(true); }, { timeout: 10_000 });
    });

    it("counts the files a run's own commit changed when no tool confirmed them — and reviews that run", async () => {
      // run-8lmn0l4c (Opus 5.5 at low effort, 2026-11-10) wrote twelve files
      // through `python3 - <<EOF` and committed them itself: no Edit or Write
      // call, so the record said it changed nothing and the automatic review
      // pass was skipped for a 578-line change.
      writeConfig({ clawai_token: "claw_test_token", clawai_tier: "flash", coding_agent_enabled: true, coding_agent_review_pass: true });
      const dir = makeProject("site");
      const g = (...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=T", "-c", "user.email=t@example.com", ...args], { encoding: "utf-8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", HOME: home } }).trim();
      g("init", "--quiet"); g("add", "-A"); g("commit", "--quiet", "-m", "before");
      installFakeWrapper([
        `echo '${INIT}'`,
        // Written through the shell: no tool_use event names either file.
        'if [ ! -f "$PWD/lib/calc.ts" ]; then mkdir -p "$PWD/lib" && echo "export const a = 1;" > "$PWD/lib/calc.ts" && echo "# docs" > "$PWD/NOTES.md"',
        '  git -C "$PWD" -c user.name=Run -c user.email=run@example.com add -A && git -C "$PWD" -c user.name=Run -c user.email=run@example.com commit -q -m "written through the shell"',
        "fi",
        `echo '{"type":"result","subtype":"success","num_turns":2,"result":"Done."}'`,
        "exit 0",
      ].join("\n"));
      const done = await finished((await lib.startRun({ task: "build", projectId: "site", source: "agent" })).id);
      expect(done.status).toBe("completed");
      await vi.waitFor(() => { expect([...(lib.getRun(done.id)?.filesTouched ?? [])].sort()).toEqual(["NOTES.md", "lib/calc.ts"]); }, { timeout: 10_000 });
      // A run that changed files is a run to review.
      await vi.waitFor(() => { expect(allRuns().some((r) => r.reviewOf === done.id)).toBe(true); }, { timeout: 10_000 });
      const pass = allRuns().find((r) => r.reviewOf === done.id)!;
      await finished(pass.id);
      expect(await lib.waitForRunSettled(pass.id, 10_000)).toBe(true);
    });

    it("does nothing while the owner's review switch is off", async () => {
      readyDevice();
      makeProject("site");
      const done = await finished((await lib.startRun({ task: "build", projectId: "site", source: "agent" })).id);
      await vi.waitFor(() => { expect(lib.getRun(done.id)?.progress.join("\n")).toMatch(COMMIT_LINE); }, { timeout: 10_000 });
      expect(allRuns().length).toBe(1);
    });
  });

  describe("pause, resume, and drafts", () => {
    it("pauses a live run, keeps its session, and resumes it in place", async () => {
      installFakeClaude();
      const flag = path.join(base, "pause-flag");
      installFakeWrapper([
        `echo '${INIT}'`,
        `echo '${ASSISTANT}' | sed "s|__DIR__|$PWD|"`,
        `echo '${TOOL_RESULTS}'`,
        `while [ ! -f "${flag}" ]; do sleep 0.05; done`,
        `echo '${RESULT}'`,
        "exit 0",
      ].join("\n"));
      writeConfig({ clawai_token: "claw_test_token", clawai_tier: "flash", coding_agent_enabled: true });
      makeProject("site");
      const started = await lib.startRun({ task: "build", projectId: "site", source: "agent" });
      await vi.waitFor(() => { expect(lib.getRun(started.id)?.commandsRun).toBeGreaterThan(0); }, { timeout: 5000 });
      lib.pauseRun(started.id);
      const paused = await finished(started.id);
      expect(paused.status).toBe("paused");
      expect(paused.resumable).toBe(true);
      expect(paused.error).toBeNull();
      expect(paused.progress.join("\n")).toContain("Paused — resume to continue");
      // A pause is the owner's own gesture, not a finish worth a notice.
      expect(announce).not.toHaveBeenCalled();

      installFakeWrapper(HAPPY_BODY);
      const resumed = await lib.resumeRun(started.id);
      expect(resumed.status).toBe("running");
      const done = await finished(started.id);
      expect(done.status).toBe("completed");
      const argv = fs.readFileSync(argvFile(), "utf-8").split("\n");
      expect(argv[argv.indexOf("--resume") + 1]).toBe("sess-abc-123");
      // The session already holds the task; the resume says what happened instead.
      expect(stdinText()).toContain("resumed in the same session");
    });

    it("resumes a paused run exactly once when two resumes arrive together", async () => {
      installFakeClaude();
      const flag = path.join(base, "pause-flag-parallel");
      installFakeWrapper([`echo '${INIT}'`, `while [ ! -f "${flag}" ]; do sleep 0.05; done`, "exit 0"].join("\n"));
      writeConfig({ clawai_token: "claw_test_token", clawai_tier: "flash", coding_agent_enabled: true });
      makeProject("site");
      const started = await lib.startRun({ task: "build", projectId: "site", source: "agent" });
      await vi.waitFor(() => { expect(lib.getRun(started.id)?.sessionId).toBe("sess-abc-123"); }, { timeout: 5000 });
      lib.pauseRun(started.id);
      expect((await finished(started.id)).status).toBe("paused");

      // Both saw "paused"; only one may spawn — the other rides on its transition.
      installFakeWrapper(countingBody());
      const [a, b] = await Promise.all([lib.resumeRun(started.id), lib.resumeRun(started.id)]);
      expect(a.status).toBe("running");
      expect(b.status).toBe("running");
      expect((await finished(started.id)).status).toBe("completed");
      expect(fs.readFileSync(spawnsFile(), "utf-8").trim().split("\n")).toHaveLength(1);
    });

    it("stopping a paused run closes it out without a process", async () => {
      installFakeClaude();
      const flag = path.join(base, "pause-flag-2");
      installFakeWrapper([`echo '${INIT}'`, `while [ ! -f "${flag}" ]; do sleep 0.05; done`, "exit 0"].join("\n"));
      writeConfig({ clawai_token: "claw_test_token", clawai_tier: "flash", coding_agent_enabled: true });
      makeProject("site");
      const started = await lib.startRun({ task: "build", projectId: "site", source: "agent" });
      await vi.waitFor(() => { expect(lib.getRun(started.id)?.sessionId).toBe("sess-abc-123"); }, { timeout: 5000 });
      lib.pauseRun(started.id);
      await finished(started.id);
      // The pause is no ending: the chat that asked for the run hears nothing yet.
      expect(chatNotice).not.toHaveBeenCalled();
      const stopped = lib.stopRun(started.id);
      expect(stopped.status).toBe("stopped");
      // The stop never reaches finishRun, so it tells the chat itself (TASK-2132).
      expect(chatNotice.mock.calls.map(([r]) => [r.id, r.status])).toEqual([[started.id, "stopped"]]);
      expect(announce).not.toHaveBeenCalled();
    });

    it("refuses to resume a run whose folder is gone, naming the folder instead of blaming the wrapper", async () => {
      // A team worker's worktree is removed when its task is decided, and the
      // run left behind is still "paused, resumable". Spawning into a cwd
      // that no longer exists makes Node report ENOENT against the EXECUTABLE
      // — "spawn /usr/bin/setpriv ENOENT" — so the run failed 15 ms after
      // "Resumed by the owner", blaming a binary that is present.
      installFakeClaude();
      const flag = path.join(base, "pause-flag-gone");
      installFakeWrapper([`echo '${INIT}'`, `while [ ! -f "${flag}" ]; do sleep 0.05; done`, "exit 0"].join("\n"));
      writeConfig({ clawai_token: "claw_test_token", clawai_tier: "flash", coding_agent_enabled: true });
      const dir = makeProject("site");
      const started = await lib.startRun({ task: "build", projectId: "site", source: "owner" });
      await vi.waitFor(() => { expect(lib.getRun(started.id)?.sessionId).toBe("sess-abc-123"); }, { timeout: 5000 });
      lib.pauseRun(started.id);
      expect((await finished(started.id)).status).toBe("paused");

      const recorded = lib.getRun(started.id)!.directory;
      fs.rmSync(dir, { recursive: true, force: true });
      await expect(lib.resumeRun(started.id)).rejects.toMatchObject({
        kind: "not_found",
        message: expect.stringContaining(recorded),
      });
      // Nothing was spawned and nothing was flipped: the record is still the
      // paused one the owner can read, not a failed run with a wrong reason.
      const after = lib.getRun(started.id)!;
      expect(after.status).toBe("paused");
      expect(after.error).toBeNull();
      expect(after.progress.filter((line) => line === "Resumed by the owner")).toHaveLength(0);
    });

    it("drafts a run, starts it later, and never auto-starts it", async () => {
      readyDevice();
      makeProject("site");
      const draft = await lib.createDraftRun({ task: "later please", projectId: "site", source: "owner" });
      expect(draft.status).toBe("draft");
      expect(lib.getRun(draft.id)?.status).toBe("draft");
      // Drafting spawned nothing: the wrapper never recorded an argv.
      expect(fs.existsSync(argvFile())).toBe(false);

      const started = await lib.startDraftRun(draft.id);
      expect(started.status).toBe("running");
      const done = await finished(draft.id);
      expect(done.status).toBe("completed");
      expect(done.progress.join("\n")).toContain("Started from a draft");
      expect(stdinText()).toContain("later please");
    });

    it("keeps a draft under the local-only AI lock, but refuses to start it with the lock's code (TASK-2501)", async () => {
      readyDevice();
      makeProject("site");
      writeConfig({ clawai_token: "claw_test_token", clawai_tier: "flash", coding_agent_enabled: true });
      const draft = await lib.createDraftRun({ task: "later please", projectId: "site", source: "owner", provider: "clawbox-ai" });
      expect(draft.status).toBe("draft");
      // The lock goes on after the draft was made on a cloud provider.
      writeConfig({ clawai_token: "claw_test_token", clawai_tier: "flash", coding_agent_enabled: true, ai_cloud_lock: true });
      await expect(lib.startDraftRun(draft.id)).rejects.toMatchObject({ kind: "not_ready", code: "cloud_ai_locked" });
      expect(lib.getRun(draft.id)?.status).toBe("draft");
      expect(fs.existsSync(argvFile())).toBe(false);
    });

    it("starts a draft exactly once when two starts arrive together", async () => {
      readyDevice();
      installFakeWrapper(countingBody());
      makeProject("site");
      const draft = await lib.createDraftRun({ task: "once only", projectId: "site", source: "owner" });
      const [a, b] = await Promise.all([lib.startDraftRun(draft.id), lib.startDraftRun(draft.id)]);
      expect(a.status).toBe("running");
      expect(b.status).toBe("running");
      expect((await finished(draft.id)).status).toBe("completed");
      expect(fs.readFileSync(spawnsFile(), "utf-8").trim().split("\n")).toHaveLength(1);
      expect(JSON.parse(fs.readFileSync(runsFile(), "utf-8"))).toHaveLength(1);
    });

    it("keeps paused runs and drafts across a restart — the validator knows every status it writes", async () => {
      readyDevice();
      makeProject("site");
      const draft = await lib.createDraftRun({ task: "survive restarts", projectId: "site", source: "owner" });
      const flag = path.join(base, "roundtrip-flag");
      installFakeWrapper([`echo '${INIT}'`, `while [ ! -f "${flag}" ]; do sleep 0.05; done`, "exit 0"].join("\n"));
      const started = await lib.startRun({ task: "t", projectId: "site", source: "agent" });
      await vi.waitFor(() => { expect(lib.getRun(started.id)?.sessionId).toBe("sess-abc-123"); }, { timeout: 5000 });
      lib.pauseRun(started.id);
      await finished(started.id);

      // A restart: forget memory, re-read the file. Both records must survive
      // (they vanished here once — RUN_STATUSES had not been widened).
      await lib._resetCodingAgentStateForTests();
      expect(lib.getRun(draft.id)?.status).toBe("draft");
      expect(lib.getRun(started.id)?.status).toBe("paused");
      expect(lib.getRun(started.id)?.resumable).toBe(true);
    });

    it("clear-history keeps paused runs and drafts", async () => {
      readyDevice();
      makeProject("site");
      const draft = await lib.createDraftRun({ task: "keep me", projectId: "site", source: "owner" });
      const done = await finished((await lib.startRun({ task: "t", projectId: "site", source: "agent" })).id);
      expect(lib.clearFinishedRuns()).toBe(1);
      expect(lib.getRun(draft.id)?.status).toBe("draft");
      expect(lib.getRun(done.id)).toBeNull();
    });

    it("clear-history drops a held run whose folder is gone, and keeps one whose folder is there", async () => {
      // A paused run or a draft in a folder the owner has since deleted can
      // neither be resumed nor started (both refuse with "start a new run
      // instead"), and kept it was immortal — invisible past the rail's
      // newest dozen and untouched by every sweep (2026-09-06).
      readyDevice();
      makeProject("site");
      const goneDir = makeProject("gone");
      const kept = await lib.createDraftRun({ task: "keep me", projectId: "site", source: "owner" });
      const orphan = await lib.createDraftRun({ task: "my folder goes", projectId: "gone", source: "owner" });
      const flag = path.join(base, "gone-flag");
      installFakeWrapper([`echo '${INIT}'`, `while [ ! -f "${flag}" ]; do sleep 0.05; done`, "exit 0"].join("\n"));
      const started = await lib.startRun({ task: "t", projectId: "gone", source: "agent" });
      await vi.waitFor(() => { expect(lib.getRun(started.id)?.sessionId).toBe("sess-abc-123"); }, { timeout: 5000 });
      lib.pauseRun(started.id);
      await finished(started.id);
      expect(lib.getRun(started.id)?.status).toBe("paused");

      // Both still held while the folder is there: nothing to clear.
      expect(lib.clearFinishedRuns()).toBe(0);

      fs.rmSync(goneDir, { recursive: true, force: true });
      expect(lib.clearFinishedRuns()).toBe(2);
      expect(lib.getRun(orphan.id)).toBeNull();
      expect(lib.getRun(started.id)).toBeNull();
      expect(lib.getRun(kept.id)?.status).toBe("draft");
    });

    it("clear-history keeps a held run whose folder it cannot LOOK at — only absence drops one", async () => {
      // An EACCES on the stat is not "the folder is gone": deleting the
      // record and its evidence over a passing error would be the worse
      // outcome, so such a run is kept and the next Clear asks again. The
      // refusal is staged on the stat itself rather than with a chmod, which
      // root — and so a root-run CI — is never refused by.
      readyDevice();
      const lockedDir = makeProject("locked");
      const draft = await lib.createDraftRun({ task: "behind a locked door", projectId: "locked", source: "owner" });
      const realStat = fs.statSync;
      const stat = vi.spyOn(fs, "statSync").mockImplementation(((target: fs.PathLike, ...rest: unknown[]) => {
        if (path.resolve(String(target)) === path.resolve(lockedDir)) {
          throw Object.assign(new Error(`EACCES: permission denied, stat '${lockedDir}'`), { code: "EACCES" });
        }
        return (realStat as (...args: unknown[]) => unknown)(target, ...rest);
      }) as typeof fs.statSync);
      try {
        expect(() => fs.statSync(lockedDir)).toThrow(/EACCES/);
        stat.mockClear();
        expect(lib.clearFinishedRuns()).toBe(0);
        // The decision went through the refused stat — not around it.
        expect(stat.mock.calls.some(([target]) => path.resolve(String(target)) === path.resolve(lockedDir))).toBe(true);
        expect(lib.getRun(draft.id)?.status).toBe("draft");
      } finally {
        stat.mockRestore();
      }
      // Restored: the folder is there, so the draft is still held — and gone
      // for real, it goes.
      expect(lib.clearFinishedRuns()).toBe(0);
      fs.rmSync(lockedDir, { recursive: true, force: true });
      expect(lib.clearFinishedRuns()).toBe(1);
      expect(lib.getRun(draft.id)).toBeNull();
    });

    it("deletes only drafts — finished runs are history", async () => {
      readyDevice();
      makeProject("site");
      const draft = await lib.createDraftRun({ task: "discard me", projectId: "site", source: "owner" });
      lib.deleteDraftRun(draft.id);
      expect(lib.getRun(draft.id)).toBeNull();

      const run = await finished((await lib.startRun({ task: "t", projectId: "site", source: "agent" })).id);
      expect(() => lib.deleteDraftRun(run.id)).toThrow(/Only a draft/);
    });
  });

  it("surfaces the wrapper's own refusal, minus its banner", async () => {
    installFakeWrapper("echo 'claude-ds: ClawBox AI is not connected yet. Open Settings -> AI Models first.' >&2\nexit 1");
    makeProject("site");
    const run = await finished((await lib.startRun({ task: "x", projectId: "site", source: "agent" })).id);
    expect(run.status).toBe("failed");
    expect(run.error).toMatch(/not connected yet/);
    expect(run.error).not.toMatch(/state in/);
    expect(run.exitCode).toBe(1);
  });

  it("fails cleanly when the wrapper is gone by the time it is spawned", async () => {
    makeProject("site");
    // Readiness passes, then the file disappears before spawn: simulate by
    // making the wrapper unexecutable garbage.
    fs.writeFileSync(path.join(binDir, "claude-ds"), "not a script", { mode: 0o755 });
    const run = await finished((await lib.startRun({ task: "x", projectId: "site", source: "agent" })).id);
    expect(run.status).toBe("failed");
    expect(run.error).toBeTruthy();
  });
});

describe("the capabilities a run starts with", () => {
  /**
   * clawbox-setup.service grants the web server CAP_NET_BIND_SERVICE,
   * CAP_NET_ADMIN and CAP_NET_RAW as AMBIENT capabilities, and ambient
   * capabilities are inherited across execve. Measured on a real box before
   * this guard existed: a run asked for `python3 -c "…/proc/self/status…"` —
   * an allow-listed interpreter, so no Claude Code tool policy applied — and
   * printed back CapAmb=0x3400, while the gateway that hosts the agent's own
   * shell tool holds none. This pins the prefix that closes that gap.
   */
  it("is spawned through setpriv, with the ambient and inheritable sets emptied", () => {
    const { bin, argv } = lib.buildSpawnArgv("/usr/bin/setpriv", ["-p", "--verbose"]);
    expect(bin).toBe("/usr/bin/setpriv");
    expect(argv.slice(0, 4)).toEqual(["--ambient-caps=-all", "--inh-caps=-all", "--no-new-privs", "--"]);
    // The wrapper comes after the separator, then its own arguments untouched.
    expect(argv[4]).toBe(lib.wrapperPath());
    expect(argv.slice(5)).toEqual(["-p", "--verbose"]);
  });

  it("puts every capability flag before the separator, or setpriv would pass them to the wrapper", () => {
    const { argv } = lib.buildSpawnArgv("/usr/bin/setpriv", []);
    const sep = argv.indexOf("--");
    expect(sep).toBeGreaterThan(0);
    expect(argv.slice(0, sep).every((a) => a.startsWith("--"))).toBe(true);
    expect(argv.indexOf(lib.wrapperPath())).toBe(sep + 1);
  });
});

describe("what a run can verify with", () => {
  beforeEach(() => readyDevice());

  it("wires the clawbox MCP server in its browser-only profile, with no secret in argv", async () => {
    makeProject("site");
    // Two bearers the runner could reach: the web server's own environment
    // (CLAWBOX_MCP_TOKEN, set in beforeEach) and the file the MCP server
    // reads for itself. Both are seeded so the assertion below has something
    // to catch.
    const onDisk = "the-mcp-bearer-token-on-disk";
    fs.writeFileSync(path.join(root, "data", ".mcp-token"), onDisk, { mode: 0o600 });
    expect(process.env.CLAWBOX_MCP_TOKEN).toBe("the-mcp-bearer-token-value");
    const run = await lib.startRun({ task: "Build it", projectId: "site", source: "agent" });
    await finished(run.id);

    const argv = fs.readFileSync(argvFile(), "utf-8").split("\n").filter(Boolean);
    expect(argv).toContain("--strict-mcp-config");
    const cfg = JSON.parse(argv[argv.indexOf("--mcp-config") + 1]);
    const server = cfg.mcpServers.clawbox;
    expect(server.args.at(-1)).toBe(path.join(root, "mcp", "clawbox-mcp.ts"));
    expect(server.env.CLAWBOX_MCP_PROFILE).toBe("browser");
    expect(server.env.CLAWBOX_RUN_DIR).toBe(run.directory);
    expect(server.env.CLAWBOX_RUN_ARTIFACTS_DIR).toBe(path.join(root, "data", "coding-agent-artifacts", run.id));
    // argv is world-readable in /proc: no bearer may ride in it, nor in the
    // server's env block inside --mcp-config. What the server is given is the
    // PATH of the run's own token (TASK-3780) — not the assistant's
    // data/.mcp-token — and that file is there to be read, 0600, and denied to
    // the run's own tools.
    const runTokenFile = path.join(root, "data", ".mcp-run-token");
    expect(server.env.CLAWBOX_MCP_TOKEN_FILE).toBe(runTokenFile);
    const runToken = fs.readFileSync(runTokenFile, "utf-8").trim();
    expect(runToken).toMatch(/^[0-9a-f]{64}$/);
    expect(fs.statSync(runTokenFile).mode & 0o777).toBe(0o600);
    for (const bearer of ["the-mcp-bearer-token-value", onDisk, runToken]) {
      expect(argv.join(" ")).not.toContain(bearer);
      expect(fs.readFileSync(envFile(), "utf-8")).not.toContain(bearer);
    }
    expect(server.env.CLAWBOX_MCP_TOKEN).toBeUndefined();
    expect(server.env.CLAWBOX_ROOT).toBe(root);
    expect(lib.denyRulesCover(argv.slice(argv.indexOf("--disallowedTools") + 1), runTokenFile)).toBe(true);

    // The browser family plus the media tools the owner's switches allow, and
    // nothing else MCP: both media switches default ON, so this run has both.
    for (const tool of lib.MCP_BROWSER_TOOLS) expect(argv).toContain(tool);
    expect(argv).toContain(lib.MCP_MEDIA_TOOLS.images);
    expect(argv).toContain(lib.MCP_MEDIA_TOOLS.audio);
    expect(argv.filter((a) => a.startsWith("mcp__"))).toHaveLength(lib.MCP_BROWSER_TOOLS.length + 3);
    // The run's own server is told which of the two it may register; the
    // variable carries no secret, like everything else in this block.
    expect(server.env.CLAWBOX_RUN_MEDIA).toBe("images,audio");

    // The run's own environment names the evidence folder, which exists, and
    // its PATH reaches the snap-installed Chromium.
    const env = Object.fromEntries(
      fs.readFileSync(envFile(), "utf-8").split("\n").filter((l) => l.includes("=")).map((l) => {
        const i = l.indexOf("=");
        return [l.slice(0, i), l.slice(i + 1)];
      }),
    );
    expect(env.CLAWBOX_RUN_ARTIFACTS_DIR).toBe(path.join(root, "data", "coding-agent-artifacts", run.id));
    expect(fs.existsSync(env.CLAWBOX_RUN_ARTIFACTS_DIR)).toBe(true);
    expect(env.PATH.split(":")).toContain("/snap/bin");

    // acceptEdits covers only the working folder; the evidence folder must be
    // an additional directory or the run's own Write into it is denied.
    expect(argv[argv.indexOf("--add-dir") + 1]).toBe(path.join(root, "data", "coding-agent-artifacts", run.id));
  });

  it("keeps the evidence folder writable under the file deny rules", async () => {
    makeProject("site");
    const run = await lib.startRun({ task: "Build it", projectId: "site", source: "agent" });
    await finished(run.id);
    const rules = lib.fileDenyRules();
    expect(lib.denyRulesCover(rules, path.join(root, "data", "coding-agent-artifacts", run.id, "shot-001.png"))).toBe(false);
    // The neighbours stay closed.
    expect(lib.denyRulesCover(rules, path.join(root, "data", "config.json"))).toBe(true);
  });

  it("removes a cleared run's evidence folder and keeps everything else", async () => {
    const artifactsLib = await import("@/lib/coding-agent-artifacts");
    makeProject("site");
    const run = await lib.startRun({ task: "Build it", projectId: "site", source: "agent" });
    await finished(run.id);
    const dir = artifactsLib.ensureArtifactsDir(run.id);
    fs.writeFileSync(path.join(dir, "shot-001.png"), "png");
    expect(lib.clearFinishedRuns()).toBe(1);
    expect(fs.existsSync(dir)).toBe(false);
  });
});

describe("retrying a transient upstream failure", () => {
  beforeEach(() => readyDevice());

  const CF = "Failed to authenticate. API Error: Attention Required! | Cloudflare";
  const counter = () => path.join(home, "attempts.txt");

  /** Fails the first time with the real Cloudflare text, succeeds the second. */
  function flakyWrapper(extra = ""): void {
    installFakeWrapper([
      `n=$(cat "${counter()}" 2>/dev/null || echo 0); n=$((n+1)); echo $n > "${counter()}"`,
      `echo '${INIT}'`,
      extra,
      'if [ "$n" = "1" ]; then',
      `  echo "${CF}" >&2`,
      "  exit 1",
      "fi",
      `echo '{"type":"result","subtype":"success","num_turns":2,"result":"SECOND-TRY-OK"}'`,
      "exit 0",
    ].join("\n"));
  }

  it("starts over once, in a FRESH session, and the run succeeds", async () => {
    flakyWrapper();
    makeProject("site");
    const run = await finished((await lib.startRun({ task: "t", projectId: "site", source: "agent" })).id);

    expect(run.status).toBe("completed");
    expect(run.summary).toBe("SECOND-TRY-OK");
    expect(run.retries).toBe(1);
    expect(fs.readFileSync(counter(), "utf-8").trim()).toBe("2");
    // The owner is told it happened rather than it being hidden.
    expect(run.progress.join("\n")).toContain("starting over in a fresh session");
    // A resume would have replayed the failure; the retry must not use one.
    expect(fs.readFileSync(argvFile(), "utf-8")).not.toContain("--resume");
  });

  it("does not start the retry once the local-only AI lock has gone on during the run (TASK-2501)", async () => {
    // The first attempt turns the lock on before it fails: the box's exit
    // handler must not start a second cloud process for it.
    const locked = JSON.stringify({ clawai_token: "claw_test_token", clawai_tier: "flash", coding_agent_enabled: true, ai_cloud_lock: true });
    flakyWrapper(`printf '%s' '${locked}' > "${path.join(root, "data", "config.json")}"`);
    makeProject("site");
    const run = await finished((await lib.startRun({ task: "t", projectId: "site", source: "agent" })).id);

    expect(run.status).toBe("failed");
    expect(run.retries).toBe(0);
    expect(fs.readFileSync(counter(), "utf-8").trim()).toBe("1");
  });

  it("retries at most once — a second failure is reported, not looped", async () => {
    installFakeWrapper([`echo '${INIT}'`, `echo "${CF}" >&2`, "exit 1"].join("\n"));
    makeProject("site");
    const run = await finished((await lib.startRun({ task: "t", projectId: "site", source: "agent" })).id);

    expect(run.status).toBe("failed");
    expect(run.retries).toBe(1);
    expect(run.error).toContain("Attention Required");
  });

  it("DOES retry a run that only looked around — a read-only ls is not work", async () => {
    // The exact shape seen on the box: the run did `ls -la`, then died on the
    // provider. The first guard counted that command as work and blocked the
    // retry, which is why it never fired when it was needed.
    const LOOKED = JSON.stringify({
      type: "assistant",
      message: { content: [{ type: "tool_use", id: "b1", name: "Bash", input: { command: "ls -la ." } }] },
    });
    flakyWrapper(`echo '${LOOKED}'`);
    makeProject("site");
    const run = await finished((await lib.startRun({ task: "t", projectId: "site", source: "agent" })).id);

    expect(run.status).toBe("completed");
    expect(run.retries).toBe(1);
    expect(run.commandsRun).toBeGreaterThan(0);
  });

  it("DOES retry a run that only ran convergent setup — the npm install failure seen on the box", async () => {
    // run-bfghfhyl: a transient proxy failure right after `npm install three
    // esbuild ws` killed the run, because the guard read the install as work
    // it must not repeat. An install converges; the retry is safe.
    const INSTALLED = JSON.stringify({
      type: "assistant",
      message: { content: [{ type: "tool_use", id: "b3", name: "Bash", input: { command: "npm install three esbuild ws" } }] },
    });
    flakyWrapper(`echo '${INSTALLED}'`);
    makeProject("site");
    const run = await finished((await lib.startRun({ task: "t", projectId: "site", source: "agent" })).id);

    expect(run.status).toBe("completed");
    expect(run.retries).toBe(1);
  });

  it("does NOT retry after a command that could have left something behind", async () => {
    const BUILT = JSON.stringify({
      type: "assistant",
      message: { content: [{ type: "tool_use", id: "b2", name: "Bash", input: { command: "npm run build" } }] },
    });
    flakyWrapper(`echo '${BUILT}'`);
    makeProject("site");
    const run = await finished((await lib.startRun({ task: "t", projectId: "site", source: "agent" })).id);

    expect(run.status).toBe("failed");
    expect(run.retries).toBe(0);
  });

  it("does NOT retry a run that already changed something", async () => {
    // The second attempt would start from the first one's leftovers.
    const WROTE = JSON.stringify({
      type: "assistant",
      message: { content: [{ type: "tool_use", id: "t1", name: "Write", input: { file_path: "out.txt" } }] },
    });
    flakyWrapper(`echo '${WROTE}'`);
    makeProject("site");
    const run = await finished((await lib.startRun({ task: "t", projectId: "site", source: "agent" })).id);

    expect(run.status).toBe("failed");
    expect(run.retries).toBe(0);
    // The write was never confirmed by a tool_result, so it is NOT reported as
    // a changed file — but it still blocks the retry, because the file may
    // have been written anyway and a second attempt would start from it.
    expect(run.filesTouched).toEqual([]);
    expect(run.progress.join("\n")).toContain("Write out.txt");
    expect(fs.readFileSync(counter(), "utf-8").trim()).toBe("1");
  });

  it("does retry after a read-only inspection command", async () => {
    const LS = JSON.stringify({
      type: "assistant",
      message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "ls -la" } }] },
    });
    flakyWrapper(`echo '${LS}'`);
    makeProject("site");
    const run = await finished((await lib.startRun({ task: "t", projectId: "site", source: "agent" })).id);

    expect(run.status).toBe("completed");
    expect(run.retries).toBe(1);
    expect(run.commandsRun).toBe(2);
  });

  it("does NOT retry after a command that may have side effects", async () => {
    const NPM = JSON.stringify({
      type: "assistant",
      message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "npm test" } }] },
    });
    flakyWrapper(`echo '${NPM}'`);
    makeProject("site");
    const run = await finished((await lib.startRun({ task: "t", projectId: "site", source: "agent" })).id);

    expect(run.status).toBe("failed");
    expect(run.retries).toBe(0);
    expect(fs.readFileSync(counter(), "utf-8").trim()).toBe("1");
  });

  it("does NOT retry a real refusal — a turn ceiling is an answer, not an accident", async () => {
    installFakeWrapper([
      `echo '${INIT}'`,
      `echo '{"type":"result","subtype":"error_max_turns","num_turns":60}'`,
      "exit 0",
    ].join("\n"));
    makeProject("site");
    const run = await finished((await lib.startRun({ task: "t", projectId: "site", source: "agent" })).id);

    expect(run.status).toBe("failed");
    expect(run.retries).toBe(0);
    expect(run.resumable).toBe(true);
  });

  it("does NOT retry a run the owner stopped", async () => {
    installFakeWrapper([`echo '${INIT}'`, "sleep 30", "exit 0"].join("\n"));
    makeProject("site");
    const started = await lib.startRun({ task: "t", projectId: "site", source: "owner" });
    lib.stopRun(started.id);
    const run = await finished(started.id);

    expect(run.status).toBe("stopped");
    expect(run.retries).toBe(0);
  });

  it("does NOT retry a run the reset itself killed", async () => {
    // The teardown's reset SIGKILLs whatever is still going, and finishRun
    // then reads that kill as the provider blinking: stderr says 503, the run
    // touched nothing, and the one-shot retry guard is
    // `state.endRequested === null` — still true, because the reset never
    // said it was the one ending the run. So a REPLACEMENT claude-ds is
    // spawned that the drain neither killed (`killed` was taken before it
    // existed) nor waits for (the retry branch returns above
    // `trackSettleWork`), and `settleWork` answers success with a fresh child
    // running inside the tree the teardown is about to remove — the ENOTEMPTY
    // shape this hook exists to stop, arriving through the one path it did
    // not model.
    // The 503 goes out BEFORE the spawn marker: the marker is what the test
    // waits on, and a child descheduled between the two would be killed with
    // a stderr holding only the wrapper's own banner — which stderrTail
    // filters out — so the RED would pass on unfixed code for the wrong
    // reason.
    installFakeWrapper([
      "echo 'API Error: 503 Service Unavailable' >&2",
      `echo spawned >> "${spawnsFile()}"`,
      `echo '${INIT}'`,
      "sleep 30",
    ].join("\n"));
    makeProject("site");
    const spawns = () => (fs.existsSync(spawnsFile())
      ? fs.readFileSync(spawnsFile(), "utf-8").trim().split("\n").length
      : 0);
    await lib.startRun({ task: "t", projectId: "site", source: "agent" });
    await vi.waitFor(() => { expect(spawns()).toBe(1); }, { timeout: 10_000 });

    await lib._resetCodingAgentStateForTests();

    expect(spawns()).toBe(1);
    // And none arrives after the drain has already answered, either.
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(spawns()).toBe(1);
  });
});

describe("what a run reports as changed", () => {
  beforeEach(() => readyDevice());

  const WRITE = (id: string, file: string) => JSON.stringify({
    type: "assistant",
    message: { content: [{ type: "tool_use", id, name: "Write", input: { file_path: file } }] },
  });
  const RESULT = (id: string, isError: boolean) => JSON.stringify({
    type: "user",
    message: { content: [{ type: "tool_result", tool_use_id: id, is_error: isError, content: isError ? "denied" : "ok" }] },
  });

  it("does not claim a file it was REFUSED permission to write", async () => {
    // A real run listed /tmp/check_html.py among its changed files when the
    // write had been denied. The list was built from what it asked to do.
    installFakeWrapper([
      `echo '${INIT}'`,
      `echo '${WRITE("w1", "index.html")}'`,
      `echo '${RESULT("w1", false)}'`,
      `echo '${WRITE("w2", "/tmp/check_html.py")}'`,
      `echo '${RESULT("w2", true)}'`,
      `echo '{"type":"result","subtype":"success","num_turns":2,"result":"done"}'`,
      "exit 0",
    ].join("\n"));
    makeProject("site");
    const run = await finished((await lib.startRun({ task: "t", projectId: "site", source: "agent" })).id);

    expect(run.filesTouched).toEqual(["index.html"]);
    expect(run.filesTouched.join(" ")).not.toContain("check_html");
  });

  it("still shows the attempt in the progress feed", async () => {
    // The owner should see what it tried, even when it was refused — the
    // denial itself is reported separately.
    installFakeWrapper([
      `echo '${INIT}'`,
      `echo '${WRITE("w1", "/tmp/nope.py")}'`,
      `echo '${RESULT("w1", true)}'`,
      `echo '{"type":"result","subtype":"success","num_turns":1,"result":"done"}'`,
      "exit 0",
    ].join("\n"));
    makeProject("site");
    const run = await finished((await lib.startRun({ task: "t", projectId: "site", source: "agent" })).id);

    expect(run.filesTouched).toEqual([]);
    expect(run.progress.join("\n")).toContain("Write");
  });

  it("counts a write whose result never arrives as NOT done", async () => {
    // A run killed mid-write must not claim the file.
    installFakeWrapper([
      `echo '${INIT}'`,
      `echo '${WRITE("w1", "half.html")}'`,
      `echo '{"type":"result","subtype":"success","num_turns":1,"result":"done"}'`,
      "exit 0",
    ].join("\n"));
    makeProject("site");
    const run = await finished((await lib.startRun({ task: "t", projectId: "site", source: "agent" })).id);
    expect(run.filesTouched).toEqual([]);
  });

  /** A Write into the run's evidence folder — the path the wrapper is handed in its env. */
  const EVIDENCE_WRITE = (id: string) =>
    `echo '${WRITE(id, "__EVIDENCE__/report.md")}' | sed "s|__EVIDENCE__|$CLAWBOX_RUN_ARTIFACTS_DIR|"`;

  it("does not count a write into its own evidence folder as project work", async () => {
    // The brief asks every run to save report.md and its test output there.
    // A review pass that found nothing wrote only its report — and was shown
    // as "1 files changed", the wording used for real edits.
    installFakeWrapper([
      `echo '${INIT}'`,
      EVIDENCE_WRITE("w1"),
      `echo '${RESULT("w1", false)}'`,
      `echo '${WRITE("w2", "index.html")}'`,
      `echo '${RESULT("w2", false)}'`,
      `echo '{"type":"result","subtype":"success","num_turns":2,"result":"done"}'`,
      "exit 0",
    ].join("\n"));
    makeProject("site");
    const run = await finished((await lib.startRun({ task: "t", projectId: "site", source: "agent" })).id);

    expect(run.filesTouched).toEqual(["index.html"]);
    // The owner still sees the write happen in the feed.
    expect(run.progress.join("\n")).toContain(`Write ${path.join(root, "data", "coding-agent-artifacts", run.id, "report.md")}`);
  });

  it("does not arm the review pass over a report alone", async () => {
    writeConfig({ clawai_token: "claw_test_token", clawai_tier: "flash", coding_agent_enabled: true, coding_agent_review_pass: true });
    installFakeWrapper([
      `echo '${INIT}'`,
      EVIDENCE_WRITE("w1"),
      `echo '${RESULT("w1", false)}'`,
      `echo '{"type":"result","subtype":"success","num_turns":1,"result":"done"}'`,
      "exit 0",
    ].join("\n"));
    makeProject("site");
    const run = await finished((await lib.startRun({ task: "t", projectId: "site", source: "agent" })).id);
    expect(run.filesTouched).toEqual([]);
    // Nothing observable follows a run with no changed files — no commit line
    // and, the point here, no second run — so the follow-up decision is given
    // time to happen before the run is checked to still be alone.
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(JSON.parse(fs.readFileSync(runsFile(), "utf-8"))).toHaveLength(1);
  });
});

describe("showing that a quiet run is alive", () => {
  beforeEach(() => readyDevice());

  /** The event Claude Code emits while reasoning, before it has any output. */
  const THINK = (n: number) => JSON.stringify({
    type: "system", subtype: "thinking_tokens", estimated_tokens: n, estimated_tokens_delta: 2,
  });

  it("records reasoning progress, so silence is not mistaken for a hang", async () => {
    // A real run on this box spent 295s on its first turn at effort "max" with
    // nothing in the feed. The assistant read that as stuck and stopped it.
    installFakeWrapper([
      `echo '${INIT}'`,
      `echo '${THINK(43)}'`,
      `echo '${THINK(120)}'`,
      `echo '${THINK(870)}'`,
      `echo '{"type":"result","subtype":"success","num_turns":1,"result":"done"}'`,
      "exit 0",
    ].join("\n"));
    makeProject("site");
    const run = await finished((await lib.startRun({ task: "big one", projectId: "site", source: "agent" })).id);

    expect(run.status).toBe("completed");
    expect(run.thinkingTokens).toBe(870);
    // Said ONCE, not once per event — these arrive continuously.
    const said = run.progress.filter((p) => p === "Thinking…");
    expect(said).toHaveLength(1);
  });

  it("adds the reasoning blocks up — a figure below the last one is a new block, not a step back", async () => {
    // The CLI's estimated_tokens counts the CURRENT block and starts over
    // with the next; keeping the largest figure (bench cycle 1, 2026-09-05)
    // recorded one block's peak for a run that thought many times.
    installFakeWrapper([
      `echo '${INIT}'`,
      `echo '${THINK(500)}'`,
      `echo '${THINK(12)}'`,
      `echo '${THINK(40)}'`,
      `echo '{"type":"result","subtype":"success","num_turns":1,"result":"done"}'`,
      "exit 0",
    ].join("\n"));
    makeProject("site");
    const run = await finished((await lib.startRun({ task: "t", projectId: "site", source: "agent" })).id);
    expect(run.thinkingTokens).toBe(540);
  });

  it("stamps a last-sign-of-life the status can answer 'is it stuck?' with", async () => {
    makeProject("site");
    const before = Date.now();
    const run = await finished((await lib.startRun({ task: "t", projectId: "site", source: "agent" })).id);
    expect(run.lastActivityAt).toBeGreaterThanOrEqual(before);
  });
});

describe("counting sub-agents", () => {
  beforeEach(() => readyDevice());

  /** A run that spawns two sub-agents and gets one of them back. */
  const TASK_A = JSON.stringify({
    type: "assistant",
    message: { content: [
      { type: "tool_use", id: "toolu_a", name: "Task", input: { description: "search the tests" } },
      { type: "tool_use", id: "toolu_b", name: "Task", input: { description: "search the docs" } },
    ] },
  });
  const RESULT_A = JSON.stringify({
    type: "user",
    message: { content: [{ type: "tool_result", tool_use_id: "toolu_a", content: "done" }] },
  });

  it("counts them out and back, and never leaves one counted after the run ends", async () => {
    installFakeWrapper([
      `echo '${INIT}'`,
      `echo '${TASK_A}'`,
      `echo '${RESULT_A}'`,
      `echo '{"type":"result","subtype":"success","num_turns":3,"result":"done"}'`,
      "exit 0",
    ].join("\n"));
    makeProject("site");

    const started = await lib.startRun({ task: "wide sweep", projectId: "site", source: "agent" });
    const run = await finished(started.id);

    expect(run.status).toBe("completed");
    expect(run.subagentsTotal).toBe(2);
    // One never reported back, but the process tree is gone — nothing it
    // spawned can still be working, so a settled run shows none active.
    expect(run.subagentsActive).toBe(0);
    expect(run.progress.join(" ")).toContain("Sub-agent started: search the tests");
    expect(run.progress.join(" ")).toContain("Sub-agent finished");
    // Every line carries the moment it was recorded, in step and in order.
    expect(run.progressAt).toHaveLength(run.progress.length);
    expect(run.progressAt.every((at, i) => i === 0 || at >= run.progressAt[i - 1])).toBe(true);
    expect(run.progressAt.every((at) => at >= run.startedAt)).toBe(true);
  });

  it("does not double-count a repeated tool_result", async () => {
    installFakeWrapper([
      `echo '${INIT}'`,
      `echo '${TASK_A}'`,
      `echo '${RESULT_A}'`,
      `echo '${RESULT_A}'`,
      `echo '{"type":"result","subtype":"success","num_turns":3,"result":"done"}'`,
      "exit 0",
    ].join("\n"));
    makeProject("site");
    const run = await finished((await lib.startRun({ task: "sweep", projectId: "site", source: "agent" })).id);
    // Two "started", exactly one "finished" — the duplicate id is ignored.
    const progress = run.progress.join("\n");
    expect(progress.match(/Sub-agent finished/g) ?? []).toHaveLength(1);
    expect(run.subagentsTotal).toBe(2);
  });

  it("records the effort the run started with", async () => {
    writeConfig({
      clawai_token: "claw_test_token",
      clawai_tier: "flash",
      coding_agent_enabled: true,
      coding_agent_effort: "low",
    });
    makeProject("site");
    const run = await finished((await lib.startRun({ task: "quick one", projectId: "site", source: "agent" })).id);
    expect(run.effort).toBe("low");
    // And it actually reached the wrapper's environment.
    expect(fs.readFileSync(envFile(), "utf-8")).toContain("CLAUDE_DS_EFFORT=low");
    // A fixed level is no opt-in to orchestration: no Workflow tool, no
    // pre-approval for it, none of the ultracode brief.
    const argv = fs.readFileSync(argvFile(), "utf-8").split("\n").filter(Boolean);
    expect(argv[argv.indexOf("--tools") + 1].split(",")).not.toContain(lib.WORKFLOW_TOOL);
    expect(argv).not.toContain(lib.WORKFLOW_TOOL);
    expect(argv[argv.indexOf("--append-system-prompt") + 1]).not.toContain("Ultracode is on");
  });

  it("keeps a background helper out until its task_notification, and bills a workflow from it", async () => {
    // Claude Code ≥ 2.1 answers the Agent call with a launch receipt and the
    // helper keeps working; the same for a Workflow. Read as completions, the
    // receipts had every helper "finished" the moment it started.
    const AGENT = JSON.stringify({
      type: "assistant",
      message: { content: [{ type: "tool_use", id: "call_a", name: "Agent", input: { subagent_type: "explorer", description: "map the router" } }] },
    });
    const AGENT_RECEIPT = JSON.stringify({
      type: "user",
      message: { content: [{ type: "tool_result", tool_use_id: "call_a", content: [{ type: "text", text: "Async agent launched successfully. (This tool result is internal metadata)\nagentId: abc" }] }] },
    });
    const WORKFLOW = JSON.stringify({
      type: "assistant",
      message: { content: [{ type: "tool_use", id: "call_w", name: "Workflow", input: { script: "export const meta = { name: \"sweep\", description: \"review every page\" }\nreturn 1" } }] },
    });
    const WORKFLOW_RECEIPT = JSON.stringify({
      type: "user",
      message: { content: [{ type: "tool_result", tool_use_id: "call_w", content: "Workflow launched in background. Task ID: t1\nSummary: review every page" }] },
    });
    const AGENT_DONE = JSON.stringify({ type: "system", subtype: "task_notification", task_id: "t0", tool_use_id: "call_a", status: "completed", usage: { total_tokens: 500 } });
    const WORKFLOW_DONE = JSON.stringify({ type: "system", subtype: "task_notification", task_id: "t1", tool_use_id: "call_w", status: "completed", usage: { total_tokens: 2368 } });
    installFakeWrapper([
      `echo '${INIT}'`,
      `echo '${AGENT}'`,
      `echo '${AGENT_RECEIPT}'`,
      `echo '${WORKFLOW}'`,
      `echo '${WORKFLOW_RECEIPT}'`,
      "sleep 20",
      "exit 0",
    ].join("\n"));
    makeProject("site");
    const started = await lib.startRun({ task: "wide job", projectId: "site", source: "agent" });
    let live = lib.getRun(started.id)!;
    for (let i = 0; i < 60 && live.subagentsTotal < 2; i++) {
      await new Promise((r) => setTimeout(r, 200));
      live = lib.getRun(started.id)!;
    }
    // Both receipts arrived; both helpers are still out.
    expect(live.subagentsTotal).toBe(2);
    expect(live.subagentsByType).toEqual({ explorer: 1, workflow: 1 });
    expect(live.activeSubagents.map((a) => a.type)).toEqual(["explorer", "workflow"]);
    expect(live.activeSubagents[1].description).toBe("review every page");
    expect(live.progress.join("\n")).toContain("Workflow started: review every page");
    expect(live.progress.join("\n")).not.toContain("finished");
    lib.stopRun(started.id);
    await finished(started.id);

    // And the notifications close them — the workflow's spend counted once,
    // the explorer's not (its own turns are on the stream and billed there).
    installFakeWrapper([
      `echo '${INIT}'`,
      `echo '${AGENT}'`,
      `echo '${AGENT_RECEIPT}'`,
      `echo '${WORKFLOW}'`,
      `echo '${WORKFLOW_RECEIPT}'`,
      `echo '${WORKFLOW_DONE}'`,
      `echo '${AGENT_DONE}'`,
      `echo '${WORKFLOW_DONE}'`,
      `echo '{"type":"result","subtype":"success","num_turns":4,"result":"done"}'`,
      "exit 0",
    ].join("\n"));
    const run = await finished((await lib.startRun({ task: "wide job", projectId: "site", source: "agent" })).id);
    expect(run.status).toBe("completed");
    expect(run.subagentsTotal).toBe(2);
    expect(run.subagentsActive).toBe(0);
    expect(run.tokensUsed).toBe(2368);
    const progress = run.progress.join("\n");
    expect(progress.match(/Workflow finished/g) ?? []).toHaveLength(1);
    expect(progress.match(/Sub-agent finished \(explorer\)/g) ?? []).toHaveLength(1);
  });

  it("bills a workflow as it runs, from its task_progress totals, by the delta each time", async () => {
    // The CLI reports a workflow's cumulative spend on every task_progress
    // (0 → 2368 → 2368 in the probe); the record's spend must be current
    // while the fan-out runs, not after it.
    writeConfig({ clawai_token: "claw_test_token", clawai_tier: "flash", coding_agent_enabled: true });
    const WORKFLOW = JSON.stringify({
      type: "assistant",
      message: { content: [{ type: "tool_use", id: "call_w", name: "Workflow", input: { script: "export const meta = { name: \"sweep\", description: \"check\" }" } }] },
    });
    const RECEIPT = JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "call_w", content: "Workflow launched in background. Task ID: t1" }] } });
    const progressAt = (n: number) => JSON.stringify({ type: "system", subtype: "task_progress", task_id: "t1", tool_use_id: "call_w", usage: { total_tokens: n } });
    installFakeWrapper([
      `echo '${INIT}'`,
      `echo '${WORKFLOW}'`,
      `echo '${RECEIPT}'`,
      `echo '${progressAt(0)}'`,
      `echo '${progressAt(4_000)}'`,
      `echo '${progressAt(4_000)}'`,
      `echo '${progressAt(12_000)}'`,
      `echo '{"type":"result","subtype":"success","num_turns":1,"result":"done"}'`,
      "exit 0",
    ].join("\n"));
    makeProject("site");
    const run = await finished((await lib.startRun({ task: "sweep", projectId: "site", source: "agent" })).id);
    expect(run.status).toBe("completed");
    // Deltas, never the running total twice: 0 + 4000 + 0 + 8000.
    expect(run.tokensUsed).toBe(12_000);
  });

  it("takes a refused launch back out of the counts", async () => {
    // Listed without approval, the Workflow tool answers an is_error result
    // ("Review dynamic workflow before running"): a helper that never ran.
    const WORKFLOW = JSON.stringify({
      type: "assistant",
      message: { content: [{ type: "tool_use", id: "call_w", name: "Workflow", input: { script: "export const meta = { name: \"x\", description: \"probe\" }" } }] },
    });
    const REFUSED = JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "call_w", is_error: true, content: "Review dynamic workflow before running" }] } });
    const AGENT = JSON.stringify({
      type: "assistant",
      message: { content: [{ type: "tool_use", id: "call_a", name: "Agent", input: { subagent_type: "explorer", description: "map it" } }] },
    });
    const AGENT_DONE_SYNC = JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "call_a", content: "found it in a.js" }] } });
    installFakeWrapper([
      `echo '${INIT}'`,
      `echo '${WORKFLOW}'`,
      `echo '${REFUSED}'`,
      `echo '${AGENT}'`,
      `echo '${AGENT_DONE_SYNC}'`,
      `echo '{"type":"result","subtype":"success","num_turns":3,"result":"done"}'`,
      "exit 0",
    ].join("\n"));
    makeProject("site");
    const run = await finished((await lib.startRun({ task: "probe", projectId: "site", source: "agent" })).id);
    expect(run.subagentsTotal).toBe(1);
    expect(run.subagentsByType).toEqual({ explorer: 1 });
    const progress = run.progress.join("\n");
    expect(progress).toContain("Workflow refused");
    expect(progress).not.toContain("Workflow finished");
    // An older CLI's synchronous answer still closes the helper as finished.
    expect(progress).toContain("Sub-agent finished (explorer)");
  });

  it("adds up the CLI's continuations: two results, one run", async () => {
    // A -p run restarted by a background helper emits a second init and a
    // second result whose num_turns and permission_denials are per segment
    // (the probe: 4 turns then 1; two denials then none).
    const DENIED = JSON.stringify({
      type: "result", subtype: "success", num_turns: 4, result: "waiting on the helper",
      permission_denials: [{ tool_name: "Workflow", tool_input: { script: "x" } }, { tool_name: "Workflow", tool_input: { script: "y" } }],
    });
    installFakeWrapper([
      `echo '${INIT}'`,
      `echo '${DENIED}'`,
      `echo '${INIT}'`,
      `echo '{"type":"result","subtype":"success","num_turns":1,"result":"all done","permission_denials":[]}'`,
      "exit 0",
    ].join("\n"));
    makeProject("site");
    const run = await finished((await lib.startRun({ task: "two segments", projectId: "site", source: "agent" })).id);
    expect(run.status).toBe("completed");
    expect(run.numTurns).toBe(5);
    expect(run.permissionDenials).toBe(2);
    expect(run.deniedActions).toHaveLength(2);
    expect(run.summary).toBe("all done");
    const progress = run.progress.join("\n");
    expect(progress.match(/Started with/g) ?? []).toHaveLength(1);
    expect(progress).toContain("Continuing after a background helper finished");
  });

  it("bills an API message once, however many content blocks the CLI streams it as", async () => {
    // 2.1.259 sends one assistant event per content block, each with the
    // message's whole usage: thinking, then tool_use. Billed per event a turn
    // cost double and the owner's ceiling tripped at half its number.
    const usage = { input_tokens: 1_000, output_tokens: 100, cache_read_input_tokens: 5_000 };
    const THINK = JSON.stringify({ type: "assistant", message: { id: "msg_1", usage, content: [{ type: "thinking", thinking: "…" }] } });
    const ACT = JSON.stringify({ type: "assistant", message: { id: "msg_1", usage, content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } }] } });
    const NEXT = JSON.stringify({ type: "assistant", message: { id: "msg_2", usage, content: [{ type: "text", text: "done" }] } });
    // A helper's own turn: billed, but not the run's command.
    const HELPER = JSON.stringify({ type: "assistant", parent_tool_use_id: "call_a", message: { id: "msg_h", usage, content: [{ type: "tool_use", id: "h1", name: "Bash", input: { command: "npm test" } }, { type: "text", text: "helper says hi" }] } });
    installFakeWrapper([
      `echo '${INIT}'`,
      `echo '${THINK}'`,
      `echo '${ACT}'`,
      `echo '${NEXT}'`,
      `echo '${HELPER}'`,
      `echo '{"type":"result","subtype":"success","num_turns":2,"result":"done"}'`,
      "exit 0",
    ].join("\n"));
    makeProject("site");
    const run = await finished((await lib.startRun({ task: "count", projectId: "site", source: "agent" })).id);
    expect(run.tokensUsed).toBe(3 * 6_100);
    // The same bill by category: cache reads are most of it (TASK-1749).
    expect(run.tokenBreakdown).toEqual({ input: 3_000, output: 300, cacheCreation: 0, cacheRead: 15_000 });
    expect(run.spawnTokens).toEqual([3 * 6_100]);
    expect(run.commandsRun).toBe(1);
    expect(run.progress.join("\n")).not.toContain("helper says hi");
    expect(run.progress.join("\n")).not.toContain("npm test");
  });

  it("dedupes interleaved helpers' messages, and bills the segment's output from the result", async () => {
    // Two helpers at once interleave their events (A-thinking, B-thinking,
    // A-text, B-text); and through the proxy every assistant event says
    // output_tokens 0 — the segment's result carries the real number.
    const ev = (id: string, parent: string, block: Record<string, unknown>) => JSON.stringify({
      type: "assistant", parent_tool_use_id: parent,
      message: { id, usage: { input_tokens: 5_000, output_tokens: 0 }, content: [block] },
    });
    installFakeWrapper([
      `echo '${INIT}'`,
      `echo '${ev("msg_a", "call_a", { type: "thinking", thinking: "…" })}'`,
      `echo '${ev("msg_b", "call_b", { type: "thinking", thinking: "…" })}'`,
      `echo '${ev("msg_a", "call_a", { type: "text", text: "a" })}'`,
      `echo '${ev("msg_b", "call_b", { type: "text", text: "b" })}'`,
      `echo '{"type":"result","subtype":"success","num_turns":1,"result":"waiting","usage":{"input_tokens":10000,"output_tokens":700}}'`,
      `echo '${INIT}'`,
      `echo '{"type":"result","subtype":"success","num_turns":1,"result":"done","usage":{"input_tokens":10000,"output_tokens":9}}'`,
      "exit 0",
    ].join("\n"));
    makeProject("site");
    const run = await finished((await lib.startRun({ task: "count", projectId: "site", source: "agent" })).id);
    // 5,000 twice (one message each), then 700 + 9 of output the events never carried.
    expect(run.tokensUsed).toBe(10_000 + 700 + 9);
    expect(run.tokenBreakdown).toEqual({ input: 10_000, output: 709, cacheCreation: 0, cacheRead: 0 });
  });

  it("raises the bill to the CLI's own modelUsage total at the end, never lowers it", async () => {
    // A workflow's task_progress totals leave out its agents' cache reads;
    // the result event's modelUsage is the whole process's bill.
    const A = JSON.stringify({ type: "assistant", message: { id: "m1", usage: { input_tokens: 1_000, output_tokens: 0 }, content: [{ type: "text", text: "hi" }] } });
    const RESULT_HIGH = JSON.stringify({
      type: "result", subtype: "success", num_turns: 1, result: "done",
      modelUsage: { "deepseek-v4-flash[1m]": { inputTokens: 1_000, outputTokens: 50, cacheReadInputTokens: 20_000 }, "deepseek-v4-flash": { inputTokens: 3_000, outputTokens: 200, cacheReadInputTokens: 9_000 } },
    });
    installFakeWrapper([`echo '${INIT}'`, `echo '${A}'`, `echo '${RESULT_HIGH}'`, "exit 0"].join("\n"));
    makeProject("site");
    let run = await finished((await lib.startRun({ task: "bill", projectId: "site", source: "agent" })).id);
    expect(run.tokensUsed).toBe(33_250);
    // Raised by category to the process's modelUsage, every model summed.
    expect(run.tokenBreakdown).toEqual({ input: 4_000, output: 250, cacheCreation: 0, cacheRead: 29_000 });
    expect(run.modelsUsed).toEqual(["deepseek-v4-flash", "deepseek-v4-flash[1m]"]);

    const RESULT_LOW = JSON.stringify({ type: "result", subtype: "success", num_turns: 1, result: "done", modelUsage: { "deepseek-v4-flash[1m]": { inputTokens: 10 } } });
    installFakeWrapper([`echo '${INIT}'`, `echo '${A}'`, `echo '${RESULT_LOW}'`, "exit 0"].join("\n"));
    run = await finished((await lib.startRun({ task: "bill", projectId: "site", source: "agent" })).id);
    expect(run.tokensUsed).toBe(1_000);
    expect(run.tokenBreakdown).toEqual({ input: 1_000, output: 0, cacheCreation: 0, cacheRead: 0 });
  });
});

describe("a resumed session's bill", () => {
  beforeEach(() => readyDevice());

  it("is its own assistant events, never the CLI's modelUsage — which carries the session's history", async () => {
    // Measured 2026-10-18: a review pass resumes the run's session and its
    // CLI reports modelUsage for the whole session, so raising the record to
    // it billed the run's own tokens a second time.
    const A = JSON.stringify({ type: "assistant", message: { id: "m1", usage: { input_tokens: 1_000, output_tokens: 0 }, content: [{ type: "text", text: "hi" }] } });
    const FIRST = JSON.stringify({ type: "result", subtype: "error_max_turns", is_error: true, num_turns: 1, session_id: "sess-abc-123", modelUsage: { m: { inputTokens: 30_000 } } });
    installFakeWrapper([`echo '${INIT}'`, `echo '${A}'`, `echo '${FIRST}'`, "exit 0"].join("\n"));
    makeProject("site");
    const first = await finished((await lib.startRun({ task: "big", projectId: "site", source: "agent" })).id);
    expect(first.tokensUsed).toBe(30_000);

    const B = JSON.stringify({ type: "assistant", message: { id: "m2", usage: { input_tokens: 2_000, output_tokens: 0 }, content: [{ type: "text", text: "more" }] } });
    // The resumed process's modelUsage: the first spawn's 30,000 + this one's 2,000.
    const SECOND = JSON.stringify({ type: "result", subtype: "success", num_turns: 1, result: "done", modelUsage: { m: { inputTokens: 32_000 } } });
    installFakeWrapper([`echo '${INIT}'`, `echo '${B}'`, `echo '${SECOND}'`, "exit 0"].join("\n"));
    const resumed = await finished((await lib.startRun({ task: "finish", resumeRunId: first.id, source: "agent" })).id);
    // A resume is a record of its own: its bill is its own 2,000, not 32,000.
    expect(resumed.tokensUsed).toBe(2_000);
  });
});

describe("clearing the history", () => {
  beforeEach(() => readyDevice());

  it("forgets the finished runs", async () => {
    makeProject("site");
    await finished((await lib.startRun({ task: "one", projectId: "site", source: "agent" })).id);
    await finished((await lib.startRun({ task: "two", projectId: "site", source: "agent" })).id);
    expect(lib.listRuns()).toHaveLength(2);

    expect(lib.clearFinishedRuns()).toBe(2);
    expect(lib.listRuns()).toEqual([]);
    // On disk too, not just in memory.
    expect(JSON.parse(fs.readFileSync(runsFile(), "utf-8"))).toEqual([]);
    // Nothing left to clear says so honestly.
    expect(lib.clearFinishedRuns()).toBe(0);
  });

  it("keeps a run that is still in flight — it is the only handle on the process", async () => {
    installFakeWrapper(`echo '${INIT}'\nsleep 30\nexit 0`);
    makeProject("site");
    const live = await lib.startRun({ task: "slow one", projectId: "site", source: "agent" });
    expect(lib.runningCount()).toBe(1);

    expect(lib.clearFinishedRuns()).toBe(0);
    expect(lib.listRuns().map((r) => r.id)).toEqual([live.id]);
    // Still stoppable, which is the point of keeping it.
    lib.stopRun(live.id);
    const done = await finished(live.id);
    expect(done.status).toBe("stopped");

    // Once settled it is history like any other.
    expect(lib.clearFinishedRuns()).toBe(1);
    expect(lib.listRuns()).toEqual([]);
  });
});

describe("after a restart", () => {
  it("settles a run the previous server left running", async () => {
    fs.writeFileSync(runsFile(), JSON.stringify([{
      id: "run-lostrun1",
      task: "was running",
      directory: home,
      projectId: null,
      source: "agent",
      status: "running",
      startedAt: Date.now() - 60_000,
      completedAt: null,
      sessionId: "sess-old",
      model: null,
      summary: null,
      error: null,
      numTurns: 2,
      filesTouched: [],
      commandsRun: 0,
      permissionDenials: 0,
      progress: [],
      exitCode: null,
    }]));
    vi.resetModules();
    lib = await import("@/lib/coding-agent");
    // The count is the operator's only signal that a restart killed work.
    expect(await lib.reconcileAfterRestart()).toBe(1);
    // Idempotent: the second sweep finds nothing left to settle.
    expect(await lib.reconcileAfterRestart()).toBe(0);
    const run = lib.getRun("run-lostrun1");
    expect(run?.status).toBe("failed");
    expect(run?.error).toMatch(/restarted/);
    expect(JSON.parse(fs.readFileSync(runsFile(), "utf-8"))[0].status).toBe("failed");
  });

  it("forgets the process group a settled run left behind, because the restart took it", async () => {
    // The recorded number belonged to the cgroup this restart replaced, and
    // Linux may already have given it to something else — an offer to end a
    // process nobody can still identify is worse than no offer at all.
    fs.writeFileSync(runsFile(), JSON.stringify([{
      id: "run-leftover1",
      task: "left a server listening",
      directory: home,
      projectId: null,
      source: "owner",
      status: "completed",
      startedAt: Date.now() - 60_000,
      completedAt: Date.now() - 30_000,
      sessionId: "sess-left",
      model: null,
      summary: null,
      error: null,
      numTurns: 2,
      filesTouched: [],
      commandsRun: 0,
      permissionDenials: 0,
      progress: [],
      exitCode: 0,
      pgid: 4242,
      leftover: true,
    }]));
    vi.resetModules();
    lib = await import("@/lib/coding-agent");
    // Nothing was settled, so the operator's count stays at zero.
    expect(await lib.reconcileAfterRestart()).toBe(0);
    const run = lib.getRun("run-leftover1");
    expect(run?.pgid).toBeNull();
    expect(run?.leftover).toBe(false);
    const onDisk = JSON.parse(fs.readFileSync(runsFile(), "utf-8"))[0];
    expect(onDisk.pgid).toBeNull();
    expect(onDisk.leftover).toBe(false);
  });
});

/**
 * The two counters the media routes spend, and the one property that is not
 * visible from either route: the slot is taken BEFORE the money is, so two
 * calls that overlap cannot both pass a cap with room for one.
 */
describe("the media a run generates", () => {
  const ID = "run-med00001";

  /** A record as the runner keeps it while a run is in flight. */
  async function writeRun(over: Record<string, unknown> = {}): Promise<void> {
    fs.writeFileSync(runsFile(), JSON.stringify([{
      id: ID,
      task: "draw something",
      directory: home,
      projectId: null,
      source: "owner",
      status: "running",
      startedAt: Date.now(),
      completedAt: null,
      sessionId: "sess-media",
      model: null,
      summary: null,
      error: null,
      numTurns: 0,
      filesTouched: [],
      commandsRun: 0,
      permissionDenials: 0,
      progress: [],
      exitCode: null,
      mediaGenerated: { images: 0, audio: 0 },
      ...over,
    }]));
    vi.resetModules();
    lib = await import("@/lib/coding-agent");
  }

  it("lets only one of two callers take the last slot", async () => {
    await writeRun({ mediaGenerated: { images: lib.MAX_IMAGES_PER_RUN - 1, audio: 0 } });
    const first = lib.reserveRunMedia(ID, "images");
    const second = lib.reserveRunMedia(ID, "images");
    expect(first).toMatchObject({ ok: true, used: lib.MAX_IMAGES_PER_RUN });
    expect(second).toMatchObject({ ok: false, reason: "cap", used: lib.MAX_IMAGES_PER_RUN });
  });

  it("gives a slot back, so a refused generator costs the run nothing", async () => {
    await writeRun();
    expect(lib.reserveRunMedia(ID, "audio")).toMatchObject({ ok: true, used: 1 });
    lib.releaseRunMedia(ID, "audio");
    expect(lib.reserveRunMedia(ID, "audio")).toMatchObject({ ok: true, used: 1 });
  });

  it("spends nothing on a record that is no longer live", async () => {
    // The bearer a run holds outlives the run, and the audio route can be
    // waiting in the speech queue when it settles.
    await writeRun({ status: "completed", completedAt: Date.now() });
    expect(lib.reserveRunMedia(ID, "images")).toMatchObject({ ok: false, reason: "no_run" });
    expect(lib.getRun(ID)?.mediaGenerated.images).toBe(0);
  });

  it("records the file against the live run and nothing against a settled one", async () => {
    await writeRun();
    lib.noteRunMedia(ID, path.join(home, "hero.png"));
    expect(lib.getRun(ID)?.filesTouched).toEqual(["hero.png"]);
    await writeRun({ status: "stopped", completedAt: Date.now() });
    lib.noteRunMedia(ID, path.join(home, "late.png"));
    expect(lib.getRun(ID)?.filesTouched).toEqual([]);
  });
});

describe("the pull request on disk", () => {
  /** A finished record, as an older server wrote it, carrying the `pr` blob under test. */
  function writeRunWithPr(pr: Record<string, unknown>): void {
    fs.writeFileSync(runsFile(), JSON.stringify([{
      id: "run-prblob01",
      task: "opened a pull request",
      directory: home,
      projectId: null,
      source: "owner",
      status: "completed",
      startedAt: Date.now() - 60_000,
      completedAt: Date.now() - 30_000,
      sessionId: "sess-old",
      model: null,
      summary: null,
      error: null,
      numTurns: 2,
      filesTouched: [],
      commandsRun: 0,
      permissionDenials: 0,
      progress: [],
      exitCode: 0,
      pr,
    }]));
  }

  it("repairs a wrong field to its default rather than trusting it", () => {
    // A number that is a string reached `gh pr view` as an argument, and a
    // count that was not a count reached the owner as "undefined of undefined
    // checks". A verdict the record does not carry is not a pass.
    writeRunWithPr({ phase: "waiting", startedAt: 1, number: "7", checks: { total: "x" } });
    const pr = lib.listRuns()[0]?.pr;
    expect(pr).not.toBeNull();
    expect(pr?.phase).toBe("waiting");
    expect(pr?.number).toBeNull();
    expect(pr?.checks).toEqual({ total: 0, passed: 0, failed: 0, pending: 0 });
    expect(pr?.reviewOk).toBe(false);
    // The fields the blob never had are filled in too, so no reader sees undefined.
    expect(pr).toMatchObject({ url: null, branch: null, base: null, detail: null, endedAt: null });
  });

  it("keeps every field of a well-formed blob", () => {
    writeRunWithPr({
      phase: "merged", number: 7, url: "https://github.com/o/r/pull/7", branch: "clawbox/run-prblob01", base: "main",
      checks: { total: 3, passed: 2, failed: 0, pending: 1 }, detail: null, startedAt: 1, endedAt: 2, reviewOk: true,
      foundBy: "adopted", readyAt: 3, autoMergeAt: 1_500, autoMergeFailedAt: 1_200,
    });
    expect(lib.listRuns()[0]?.pr).toEqual({
      phase: "merged", number: 7, url: "https://github.com/o/r/pull/7", branch: "clawbox/run-prblob01", base: "main",
      checks: { total: 3, passed: 2, failed: 0, pending: 1 }, detail: null, startedAt: 1, endedAt: 2, reviewOk: true,
      foundBy: "adopted", readyAt: 3, autoMergeAt: 1_500, autoMergeFailedAt: 1_200,
    });
  });

  it("reads a record from before readyAt as a pull request the box never readied", () => {
    // The watcher leaves a draft that the box already readied to its owner, so
    // anything but a number the box wrote must read as "never readied".
    writeRunWithPr({ phase: "waiting", startedAt: 1, number: 7 });
    expect(lib.listRuns()[0]?.pr?.readyAt).toBeNull();
    writeRunWithPr({ phase: "waiting", startedAt: 1, number: 7, readyAt: "soon" });
    expect(lib.listRuns()[0]?.pr?.readyAt).toBeNull();
  });

  it("says the box never turned auto-merge on for a record that predates the field, or garbles it", () => {
    // Null, never a guess: `autoMergeAt` is what lets the box take back only
    // what it turned on itself, so a value it did not write must not count.
    writeRunWithPr({ phase: "waiting", startedAt: 1, number: 7 });
    expect(lib.listRuns()[0]?.pr?.autoMergeAt).toBeNull();
    expect(lib.listRuns()[0]?.pr?.autoMergeFailedAt).toBeNull();
    writeRunWithPr({ phase: "waiting", startedAt: 1, number: 7, autoMergeAt: "yesterday", autoMergeFailedAt: Number.NaN });
    expect(lib.listRuns()[0]?.pr?.autoMergeAt).toBeNull();
    expect(lib.listRuns()[0]?.pr?.autoMergeFailedAt).toBeNull();
  });

  it("says NOTHING about who opened a pull request a record predates the question", () => {
    // Null rather than "opened": a record written before the field carries no
    // evidence either way, and claiming the box opened it would make the one
    // thing PrFoundBy exists to tell apart unreadable on exactly the records
    // that motivated it.
    writeRunWithPr({
      phase: "merged", number: 7, url: "https://github.com/o/r/pull/7", branch: "clawbox/run-prblob01", base: "main",
      checks: { total: 3, passed: 2, failed: 0, pending: 1 }, detail: null, startedAt: 1, endedAt: 2, reviewOk: true,
    });
    expect(lib.listRuns()[0]?.pr?.foundBy).toBeNull();
    // And a value nothing here could have written is no answer either.
    writeRunWithPr({ phase: "merged", startedAt: 1, number: 7, foundBy: "guessed" });
    expect(lib.listRuns()[0]?.pr?.foundBy).toBeNull();
  });

  it("drops a blob whose phase is not one of ours — that is not a pull request", () => {
    writeRunWithPr({ phase: "open", startedAt: 1, number: 7, checks: { total: 1, passed: 1, failed: 0, pending: 0 } });
    const run = lib.listRuns()[0];
    expect(run?.id).toBe("run-prblob01");
    expect(run?.pr).toBeNull();
  });

  it("drops a blob without a start, and one that is not an object", async () => {
    writeRunWithPr({ phase: "waiting", number: 7 });
    expect(lib.listRuns()[0]?.pr).toBeNull();
    await lib._resetCodingAgentStateForTests();
    writeRunWithPr("waiting" as unknown as Record<string, unknown>);
    expect(lib.listRuns()[0]?.pr).toBeNull();
  });
});

describe("naming the sub-agents that are out", () => {
  beforeEach(() => readyDevice());

  const TASK = (id: string, kind: string, what: string) => JSON.stringify({
    type: "assistant",
    message: { content: [{ type: "tool_use", id, name: "Task", input: { subagent_type: kind, description: what } }] },
  });
  const DONE = (id: string) => JSON.stringify({
    type: "user",
    message: { content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] },
  });

  it("reports which helper is working, not just how many", async () => {
    installFakeWrapper([
      `echo '${INIT}'`,
      `echo '${TASK("s1", "explorer", "find where the router is wired")}'`,
      `echo '${TASK("s2", "tester", "run the unit tests")}'`,
      `echo '${DONE("s1")}'`,
      "sleep 20",
      "exit 0",
    ].join("\n"));
    makeProject("site");
    const started = await lib.startRun({ task: "wide job", projectId: "site", source: "agent" });

    // While it works: one finished, one still out — and we can say which.
    // Poll rather than guess a delay: spawning through setpriv on a Jetson is
    // not instant, and a fixed sleep makes this test flaky by construction.
    let live = lib.getRun(started.id)!;
    for (let i = 0; i < 60 && live.subagentsTotal < 2; i++) {
      await new Promise((r) => setTimeout(r, 200));
      live = lib.getRun(started.id)!;
    }
    expect(live.subagentsTotal).toBe(2);
    expect(live.activeSubagents.map((a) => a.type)).toEqual(["tester"]);
    expect(live.activeSubagents[0].description).toBe("run the unit tests");
    expect(live.progress.join("\n")).toContain("Sub-agent started (explorer): find where the router is wired");

    lib.stopRun(started.id);
    const done = await finished(started.id);
    // Nothing it spawned can outlive it.
    expect(done.activeSubagents).toEqual([]);
    expect(done.subagentsActive).toBe(0);
  });
});

describe("the report", () => {
  beforeEach(() => readyDevice());

  const reportOf = (id: string) => path.join(root, "data", "coding-agent-artifacts", id, "report.md");

  it("files the closing message as report.md beside the run's evidence", async () => {
    makeProject("site");
    const run = await lib.startRun({ task: "Build it", projectId: "site", source: "agent" });
    const done = await finished(run.id);
    expect(done.status).toBe("completed");
    expect(fs.readFileSync(reportOf(run.id), "utf-8")).toBe(`${done.summary}\n`);
    // Renamed into place: nothing half-written is left beside it.
    // The report, beside the box's stop for package installs (ensureArtifactsDir) and the box's proof pack, and nothing else.
    expect(fs.readdirSync(path.dirname(reportOf(run.id))).sort()).toEqual(["package.json", "proof-pack.json", "proof-pack.md", "report.md"]);
    // The listing the app reads carries it as markdown, which is what opens
    // it rendered rather than as plain text.
    const artifactsLib = await import("@/lib/coding-agent-artifacts");
    expect(artifactsLib.listArtifacts(run.id).find((a) => a.name === "report.md")).toMatchObject({ name: "report.md", kind: "markdown" });
  });

  it("files the closing message of a run that did not finish, too", async () => {
    // A partial account is what the owner reads before deciding whether to
    // resume, so a failure with words still gets its report.
    const failed = JSON.stringify({
      type: "result", subtype: "success", is_error: true, num_turns: 1,
      result: "## Blocked\nThe build needs node 22.",
    });
    installFakeWrapper([`echo '${INIT}'`, `printf '%s\\n' '${failed}'`, "exit 1"].join("\n"));
    makeProject("site");
    const run = await lib.startRun({ task: "Build it", projectId: "site", source: "agent" });
    const done = await finished(run.id);
    expect(done.status).toBe("failed");
    expect(fs.readFileSync(reportOf(run.id), "utf-8")).toBe("## Blocked\nThe build needs node 22.\n");
  });

  it("never files the first attempt's words when the retry dies without any", async () => {
    // A 503 arrives as a RESULT event, so its text lands in the summary
    // before the retry decision. The second attempt exits with no result at
    // all; the report must be empty, not the first attempt's error text
    // filed as though it were this run's account of itself.
    const counter = path.join(home, "attempts.txt");
    const first = JSON.stringify({
      type: "result", subtype: "success", is_error: true, num_turns: 1,
      result: "API Error: 503 Service Unavailable",
    });
    installFakeWrapper([
      `n=$(cat "${counter}" 2>/dev/null || echo 0); n=$((n+1)); echo $n > "${counter}"`,
      `echo '${INIT}'`,
      'if [ "$n" = "1" ]; then',
      `  printf '%s\\n' '${first}'`,
      "  exit 0",
      "fi",
      "exit 1",
    ].join("\n"));
    makeProject("site");
    const run = await lib.startRun({ task: "Build it", projectId: "site", source: "agent" });
    const done = await finished(run.id);
    expect(done.retries).toBe(1);
    expect(done.status).toBe("failed");
    expect(done.summary).toBeNull();
    expect(done.error).not.toContain("503");
    expect(fs.existsSync(reportOf(run.id))).toBe(false);
  });

  it("leaves a report the run wrote itself alone", async () => {
    // The brief invites a run to write its own report.md; that file knows
    // more about the work than the closing message does, so it wins.
    installFakeWrapper([
      `echo '${INIT}'`,
      `printf '# Mine\\n' > "$CLAWBOX_RUN_ARTIFACTS_DIR/report.md"`,
      `echo '${RESULT}'`,
      "exit 0",
    ].join("\n"));
    makeProject("site");
    const run = await lib.startRun({ task: "Build it", projectId: "site", source: "agent" });
    const done = await finished(run.id);
    expect(done.status).toBe("completed");
    expect(done.summary).toContain("Changed index.html");
    expect(fs.readFileSync(reportOf(run.id), "utf-8")).toBe("# Mine\n");
  });

  it("keeps the run's outcome when the report cannot be written", async () => {
    // The run replaces its own evidence folder with a plain file, so the
    // write fails in a way no permission bit could rescue — and the record
    // must still say what the run did.
    installFakeWrapper([
      `echo '${INIT}'`,
      // rm -rf, not rmdir: the folder holds the box's stop for package installs (ensureArtifactsDir).
      `rm -rf "$CLAWBOX_RUN_ARTIFACTS_DIR" && touch "$CLAWBOX_RUN_ARTIFACTS_DIR"`,
      `echo '${RESULT}'`,
      "exit 0",
    ].join("\n"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      makeProject("site");
      const run = await lib.startRun({ task: "Build it", projectId: "site", source: "agent" });
      const done = await finished(run.id);
      expect(done.status).toBe("completed");
      expect(done.summary).toContain("Changed index.html");
      expect(done.error).toBeNull();
      expect(fs.statSync(path.dirname(reportOf(run.id))).isFile()).toBe(true);
      expect(warn.mock.calls.filter((c) => String(c[0]).includes("report.md"))).toHaveLength(1);
    } finally {
      warn.mockRestore();
    }
  });
});

/**
 * A settled run's evidence folder keeps files, not environments: a Python
 * environment a run built there left a `venv/bin/python` pointing out of the
 * box's data/, and the box's own `next build` refused it — every update failed
 * until someone deleted it by hand.
 */
describe("the evidence folder at settle", () => {
  beforeEach(() => readyDevice());

  const evidenceOf = (id: string) => path.join(root, "data", "coding-agent-artifacts", id);

  it("drops an environment and a dangling link the run left there, and says so in the run's progress", async () => {
    installFakeWrapper([
      `echo '${INIT}'`,
      'mkdir -p "$CLAWBOX_RUN_ARTIFACTS_DIR/venv-attempt/venv/bin"',
      'ln -s /nonexistent/python3.12 "$CLAWBOX_RUN_ARTIFACTS_DIR/venv-attempt/venv/bin/python"',
      'ln -s /nonexistent/worktree/out.txt "$CLAWBOX_RUN_ARTIFACTS_DIR/latest.txt"',
      'printf "1 passed\\n" > "$CLAWBOX_RUN_ARTIFACTS_DIR/tests.txt"',
      `echo '${RESULT}'`,
      "exit 0",
    ].join("\n"));
    makeProject("site");
    const run = await lib.startRun({ task: "Build it", projectId: "site", source: "agent" });
    const done = await finished(run.id);

    expect(done.status).toBe("completed");
    const dir = evidenceOf(run.id);
    // …beside the box's own stop for package installs (ensureArtifactsDir), which is not the run's and stays, and its proof pack.
    expect(fs.readdirSync(dir).sort()).toEqual(["package.json", "proof-pack.json", "proof-pack.md", "report.md", "tests.txt", "venv-attempt"]);
    expect(fs.readdirSync(path.join(dir, "venv-attempt"))).toEqual([]);
    const line = done.progress.find((l) => l.startsWith("Removed from the evidence folder"));
    expect(line).toBe(RUNNER_STEP.evidencePruned("latest.txt, venv-attempt/venv/"));
    // Said before the run is reported finished, beside the run that did it.
    expect(done.progress.indexOf(line!)).toBeLessThan(done.progress.findIndex((l) => l.startsWith("Finished")));
  });

  it("says nothing when there was nothing to drop", async () => {
    makeProject("site");
    const run = await lib.startRun({ task: "Build it", projectId: "site", source: "agent" });
    const done = await finished(run.id);

    expect(done.progress.some((l) => l.startsWith("Removed from the evidence folder"))).toBe(false);
  });
});

/**
 * The run's own plan. Claude Code's TodoWrite tool sends the WHOLE list each
 * time; the record keeps the latest one so the chat card can show what the
 * run is on in its own words — the owner's "show summaries of current tasks".
 */
describe("the run's plan", () => {
  beforeEach(() => readyDevice());

  const TODO = (todos: unknown) => JSON.stringify({
    type: "assistant",
    message: { content: [{ type: "tool_use", id: "t_todo", name: "TodoWrite", input: { todos } }] },
  });
  const DONE = '{"type":"result","subtype":"success","num_turns":2,"result":"done"}';

  it("keeps the latest list, and notes each rewrite as one line in the feed", async () => {
    installFakeWrapper([
      `echo '${INIT}'`,
      `echo '${TODO([
        { content: "Scaffold the page", status: "completed", activeForm: "Scaffolding the page" },
        { content: "Wire the game loop", status: "in_progress", activeForm: "Wiring the game loop" },
        { content: "Add tests", status: "pending" },
      ])}'`,
      `echo '${TODO([
        { content: "Scaffold the page", status: "completed" },
        { content: "Wire the game loop", status: "completed" },
        { content: "Add tests", status: "in_progress", activeForm: "Adding tests" },
      ])}'`,
      `echo '${DONE}'`,
      "exit 0",
    ].join("\n"));
    makeProject("site");
    const run = await finished((await lib.startRun({ task: "t", projectId: "site", source: "agent" })).id);

    expect(run.todos).toEqual([
      { content: "Scaffold the page", status: "completed" },
      { content: "Wire the game loop", status: "completed" },
      { content: "Add tests", status: "in_progress", activeForm: "Adding tests" },
    ]);
    // One summary line per rewrite — never the list itself in the feed.
    expect(run.progress.filter((p) => p.startsWith("Plan:"))).toEqual(["Plan: 3 tasks, 1 done", "Plan: 3 tasks, 2 done"]);
    expect(run.progress.join("\n")).not.toContain("Wire the game loop");
  });

  it("caps the list, cuts each line, and reads an unknown status as pending", async () => {
    const long = "x".repeat(400);
    const todos = Array.from({ length: 25 }, (_, i) => ({ content: `task ${i} ${long}`, status: i === 0 ? "done" : "pending" }));
    installFakeWrapper([`echo '${INIT}'`, `echo '${TODO(todos)}'`, `echo '${DONE}'`, "exit 0"].join("\n"));
    makeProject("site");
    const run = await finished((await lib.startRun({ task: "t", projectId: "site", source: "agent" })).id);

    expect(run.todos).toHaveLength(20);
    expect(run.todos[0].content.length).toBe(160);
    expect(run.todos[0].content.endsWith("…")).toBe(true);
    expect(run.todos[0].status).toBe("pending"); // "done" is not a status the tool defines
    expect(run.progress).toContain("Plan: 20 tasks, 0 done");
  });

  it("ignores a payload that is not a list, and skips items without words", async () => {
    installFakeWrapper([
      `echo '${INIT}'`,
      `echo '${TODO([{ content: "Real", status: "in_progress" }])}'`,
      `echo '${TODO("not a list")}'`,
      `echo '${TODO([null, 7, { status: "completed" }, { content: "   " }, { content: "Also real" }])}'`,
      `echo '${DONE}'`,
      "exit 0",
    ].join("\n"));
    makeProject("site");
    const run = await finished((await lib.startRun({ task: "t", projectId: "site", source: "agent" })).id);

    // The string payload left the good list alone; the mixed list kept its one readable item.
    expect(run.todos).toEqual([{ content: "Also real", status: "pending" }]);
    expect(run.progress.filter((p) => p.startsWith("Plan:"))).toEqual(["Plan: 1 tasks, 0 done", "Plan: 1 tasks, 0 done"]);
    // The unparseable call still shows in the feed as the tool it was.
    expect(run.progress).toContain("TodoWrite");
  });

  it("is on the record on disk and survives a fresh import", async () => {
    installFakeWrapper([
      `echo '${INIT}'`,
      `echo '${TODO([{ content: "Wire it", status: "in_progress", activeForm: "Wiring it" }])}'`,
      `echo '${DONE}'`,
      "exit 0",
    ].join("\n"));
    makeProject("site");
    const id = (await lib.startRun({ task: "t", projectId: "site", source: "agent" })).id;
    await finished(id);

    const onDisk = JSON.parse(fs.readFileSync(runsFile(), "utf-8")) as { id: string; todos: unknown }[];
    expect(onDisk.find((r) => r.id === id)?.todos).toEqual([{ content: "Wire it", status: "in_progress", activeForm: "Wiring it" }]);

    vi.resetModules();
    const fresh: Lib = await import("@/lib/coding-agent");
    expect(fresh.getRun(id)?.todos).toEqual([{ content: "Wire it", status: "in_progress", activeForm: "Wiring it" }]);
    // A record from before the field existed reads as "never planned".
    expect(fresh.parseTodosForTests(undefined)).toBeNull();
  });
});

describe("a team run reloaded from disk", () => {
  it("keeps its team, whichever role it had — a reviewer included", async () => {
    const base = { task: "t", directory: home, projectId: null, source: "agent", status: "completed", startedAt: 1, completedAt: 2, sessionId: null, model: null, summary: null, error: null, progress: [], filesTouched: [], commands: [], permissionDenials: [], numTurns: 0, tokensUsed: 0 };
    fs.writeFileSync(runsFile(), JSON.stringify([
      { ...base, id: "run-teamplan1", team: { id: "team-1", role: "planner", taskId: null } },
      { ...base, id: "run-teamwork1", team: { id: "team-1", role: "worker", taskId: "t1" } },
      { ...base, id: "run-teamrevw1", team: { id: "team-1", role: "reviewer", taskId: "t1" } },
      { ...base, id: "run-teamnone1", team: { id: "team-1", role: "auditor", taskId: "t1" } },
    ]));
    vi.resetModules();
    lib = await import("@/lib/coding-agent");
    expect(lib.getRun("run-teamplan1")?.team).toEqual({ id: "team-1", role: "planner", taskId: null });
    expect(lib.getRun("run-teamwork1")?.team).toEqual({ id: "team-1", role: "worker", taskId: "t1" });
    expect(lib.getRun("run-teamrevw1")?.team).toEqual({ id: "team-1", role: "reviewer", taskId: "t1" });
    // A role the team does not have is not a team.
    expect(lib.getRun("run-teamnone1")?.team).toBeNull();
  });
});

describe("a team run's message tool", () => {
  const team = { id: "team-k3x9q2ab", role: "worker" as const, taskId: "t2" };

  it("names the run and its team to the run's own MCP server — all four, only for a team run", () => {
    const env = JSON.parse(lib.buildRunMcpConfig({ id: "run-ab12cd34", directory: home, team })).mcpServers.clawbox.env;
    expect(env).toMatchObject({ CLAWBOX_RUN_ID: "run-ab12cd34", CLAWBOX_TEAM_ID: "team-k3x9q2ab", CLAWBOX_TEAM_ROLE: "worker", CLAWBOX_TEAM_TASK: "t2" });
    const planner = JSON.parse(lib.buildRunMcpConfig({ id: "run-ab12cd34", directory: home, team: { id: "team-k3x9q2ab", role: "planner", taskId: null } })).mcpServers.clawbox.env;
    expect(planner.CLAWBOX_TEAM_TASK).toBe("none");
    for (const solo of [lib.buildRunMcpConfig({ id: "run-ab12cd34", directory: home }), lib.buildRunMcpConfig({ id: "run-ab12cd34", directory: home, team: null })]) {
      const soloEnv = JSON.parse(solo).mcpServers.clawbox.env;
      // A single writing run is named (its assistant_message), never as a team member.
      expect(soloEnv.CLAWBOX_RUN_ID).toBe("run-ab12cd34");
      for (const key of ["CLAWBOX_TEAM_ID", "CLAWBOX_TEAM_ROLE", "CLAWBOX_TEAM_TASK"]) expect(soloEnv[key]).toBeUndefined();
    }
    // A read-only single run has no assistant_message, so it is not named.
    expect(JSON.parse(lib.buildRunMcpConfig({ id: "run-ab12cd34", directory: home, readOnly: true })).mcpServers.clawbox.env.CLAWBOX_RUN_ID).toBeUndefined();
  });

  it("approves team_message for every team run, the read-only planner and reviewer included, and for no other run", () => {
    const allowed = (argv: string[]) => argv.slice(argv.indexOf("--allowedTools") + 1, argv.indexOf("--disallowedTools"));
    const readOnly = allowed(lib.buildRunArgs({ readOnly: true, run: { id: "run-ab12cd34", directory: home, team: { ...team, role: "reviewer" } } }));
    expect(readOnly).toContain(lib.MCP_TEAM_TOOL);
    // Still nothing else MCP for a read-only run: no browser, no media.
    expect(readOnly.filter((a) => a.startsWith("mcp__"))).toEqual([lib.MCP_TEAM_TOOL]);
    const worker = allowed(lib.buildRunArgs({ run: { id: "run-ab12cd34", directory: home, team } }));
    expect(worker).toContain(lib.MCP_TEAM_TOOL);
    for (const tool of lib.MCP_BROWSER_TOOLS) expect(worker).toContain(tool);
    expect(allowed(lib.buildRunArgs({ run: { id: "run-ab12cd34", directory: home } }))).not.toContain(lib.MCP_TEAM_TOOL);
    expect(allowed(lib.buildRunArgs({ run: { id: "run-ab12cd34", directory: home, team: null } }))).not.toContain(lib.MCP_TEAM_TOOL);
    expect(lib.MCP_TEAM_TOOL).toBe("mcp__clawbox__team_message");
  });

  it("puts a message the run sent on its own feed, and ignores a run that is gone", async () => {
    const base = { task: "t", directory: home, projectId: null, source: "agent", status: "running", startedAt: 1, completedAt: null, sessionId: null, model: null, summary: null, error: null, progress: [], filesTouched: [], commands: [], permissionDenials: [], numTurns: 0, tokensUsed: 0 };
    fs.writeFileSync(runsFile(), JSON.stringify([{ ...base, id: "run-teamwork2", team: { id: "team-1", role: "worker", taskId: "t1" } }]));
    vi.resetModules();
    lib = await import("@/lib/coding-agent");
    lib.noteTeamMessageSent("run-teamwork2", "Team message to the lead: the task names src/ and there is none");
    expect(lib.getRun("run-teamwork2")?.progress.at(-1)).toBe("Team message to the lead: the task names src/ and there is none");
    expect(() => lib.noteTeamMessageSent("run-nosuchrn", "Team message to the lead: hi")).not.toThrow();
  });
});

describe("a run's commit", () => {
  it("records why the work could not be committed, on the record, and clears it when it is", async () => {
    writeConfig({ clawai_token: "claw_test_token", clawai_tier: "flash", coding_agent_enabled: true });
    installFakeClaude();
    installFakeWrapper(HAPPY_BODY);
    // A folder git cannot work in: a FILE named .git.
    const dir = path.join(home, "Projects", "broken-git");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, ".git"), "not a gitdir\n");
    const run = await lib.startRun({ task: "edit", directory: dir, source: "agent" });
    const settled = await finished(run.id);
    expect(settled.status).toBe("completed");
    expect(settled.commit).toBeNull();
    expect(settled.commitError).toMatch(/git|repository/i);
    expect(settled.progress.some((p) => p.startsWith("Not committed:"))).toBe(true);
  });
});

describe("the team's spawn slot", () => {
  const liveWorker = (teamId: string) => ({
    id: "run-teamwork", task: "a task", directory: home, projectId: null, source: "agent", status: "running",
    startedAt: Date.now() - 60_000, completedAt: null, sessionId: null, model: null, summary: null, error: null,
    progress: [], filesChanged: [], commands: [], permissionDenials: [], numTurns: 0, tokensUsed: 0,
    team: { id: teamId, role: "worker", taskId: "t1" },
  });

  it("admits a second worker of the same team only while the box has room, and treats no reading as no room", async () => {
    fs.writeFileSync(runsFile(), JSON.stringify([liveWorker("team-1")]));
    vi.resetModules();
    lib = await import("@/lib/coding-agent");
    memAvailable.mockResolvedValueOnce(8000);
    expect(await lib.teamSpawnSlot({ id: "team-1", role: "worker", taskId: "t2" })).toEqual({ ok: true });
    memAvailable.mockResolvedValueOnce(300);
    const tight = await lib.teamSpawnSlot({ id: "team-1", role: "worker", taskId: "t2" });
    expect(tight).toMatchObject({ ok: false, wait: true });
    expect((tight as { reason: string }).reason).toContain("300 MB free");
    memAvailable.mockResolvedValueOnce(null);
    const unknown = await lib.teamSpawnSlot({ id: "team-1", role: "worker", taskId: "t2" });
    expect(unknown).toMatchObject({ ok: false, wait: true });
    expect((unknown as { reason: string }).reason).toContain("Cannot read");
  });

  it("counts the workers the orchestrator has dispatched but not yet spawned", async () => {
    fs.writeFileSync(runsFile(), JSON.stringify([]));
    vi.resetModules();
    lib = await import("@/lib/coding-agent");
    // Nothing persisted, one worker starting: the memory guard is consulted,
    // and its reading is what the wait is about.
    memAvailable.mockClear();
    memAvailable.mockResolvedValueOnce(300);
    const lowMemory = await lib.teamSpawnSlot({ id: "team-1", role: "worker", taskId: "t2" }, 1);
    expect(lowMemory).toMatchObject({ ok: false, wait: true });
    expect(memAvailable).toHaveBeenCalledTimes(1);
    expect((lowMemory as { reason: string }).reason).toContain("300 MB free");
    // Nothing persisted, the cap's worth starting: a wait for a slot.
    const full = await lib.teamSpawnSlot({ id: "team-1", role: "worker", taskId: "t2" }, lib.MAX_TEAM_WORKERS);
    expect(full).toMatchObject({ ok: false, wait: true });
    expect((full as { reason: string }).reason).toContain(`${lib.MAX_TEAM_WORKERS} runs going`);
    // Nothing persisted, nothing starting: admitted without a memory read.
    memAvailable.mockClear();
    expect(await lib.teamSpawnSlot({ id: "team-1", role: "worker", taskId: "t2" }, 0)).toEqual({ ok: true });
    expect(memAvailable).not.toHaveBeenCalled();
  });

  /** A live run of no team, of a review pass, or of another team: what a team now shares the box with. */
  const liveRun = (id: string, extra: Record<string, unknown> = {}) => ({ ...liveWorker("team-x"), id, team: null, ...extra });
  const planner = { id: "team-1", role: "planner" as const, taskId: null };

  it("admits a team's run beside runs that are not the team's — a single run, its review pass, another team's — within the owner's limit", async () => {
    // Before: any live run of no team refused the planner outright (wait: false),
    // and the automatic review pass the box starts after every run was one.
    writeConfig({ coding_agent_max_parallel_runs: 4 });
    fs.writeFileSync(runsFile(), JSON.stringify([
      liveRun("run-single01"),
      liveRun("run-review01", { reviewOf: "run-single00" }),
      liveRun("run-otherteam", { team: { id: "team-2", role: "worker", taskId: "t1" } }),
    ]));
    vi.resetModules();
    lib = await import("@/lib/coding-agent");
    memAvailable.mockClear();
    expect(await lib.teamSpawnSlot(planner)).toEqual({ ok: true });
    // Not the team's first run on the box: the memory guard was asked.
    expect(memAvailable).toHaveBeenCalledTimes(1);
  });

  // The runs file is read once per test (the store is kept per file path), so
  // each case below writes the box it is about once.

  it("makes a team WAIT, never fail, while the box is at the owner's limit — strangers counted the way the ordinary gate counts them", async () => {
    writeConfig({ coding_agent_max_parallel_runs: 3 });
    fs.writeFileSync(runsFile(), JSON.stringify([
      liveRun("run-single01"),
      liveRun("run-single02"),
      // A review pass has its own pool, as it has for the ordinary gate: no slot of the owner's.
      liveRun("run-review01", { reviewOf: "run-single01" }),
    ]));
    vi.resetModules();
    lib = await import("@/lib/coding-agent");
    memAvailable.mockClear();
    // Two single runs and one of the team's own workers being started: the third of three.
    const full = await lib.teamSpawnSlot({ id: "team-1", role: "worker", taskId: "t2" }, 1);
    expect(full).toMatchObject({ ok: false, wait: true });
    expect((full as { reason: string }).reason).toContain("3 coding runs at once");
    // A count refusal needs no memory reading.
    expect(memAvailable).not.toHaveBeenCalled();
    // Nothing of the team's starting: the third slot is the planner's.
    expect(await lib.teamSpawnSlot(planner)).toEqual({ ok: true });
  });

  it("makes a team wait when memory is tight beside runs that are not its own, a review pass's included", async () => {
    writeConfig({ coding_agent_max_parallel_runs: 4 });
    fs.writeFileSync(runsFile(), JSON.stringify([liveRun("run-single01"), liveRun("run-review01", { reviewOf: "run-single00" })]));
    vi.resetModules();
    lib = await import("@/lib/coding-agent");
    memAvailable.mockResolvedValueOnce(500);
    const tight = await lib.teamSpawnSlot(planner);
    expect(tight).toMatchObject({ ok: false, wait: true });
    expect((tight as { reason: string }).reason).toContain("beside the 2 going (500 MB free");
    memAvailable.mockResolvedValueOnce(null);
    expect(await lib.teamSpawnSlot(planner)).toMatchObject({ ok: false, wait: true, reason: expect.stringContaining("Cannot read") });
  });

  it("lets two teams work side by side: each its own ceiling, the owner's limit shared", async () => {
    writeConfig({ coding_agent_max_parallel_runs: 4 });
    const ofTeam = (id: string, teamId: string, taskId: string) => liveRun(id, { team: { id: teamId, role: "worker", taskId } });
    fs.writeFileSync(runsFile(), JSON.stringify([ofTeam("run-a0000001", "team-a", "t1"), ofTeam("run-a0000002", "team-a", "t2"), ofTeam("run-b0000001", "team-b", "t1")]));
    vi.resetModules();
    lib = await import("@/lib/coding-agent");
    // Team A's third beside team B's first: A's own ceiling's last, the limit's fourth.
    expect(await lib.teamSpawnSlot({ id: "team-a", role: "worker", taskId: "t3" })).toEqual({ ok: true });
    // A team's ceiling is its own: A at three with one being started waits on it…
    const own = await lib.teamSpawnSlot({ id: "team-a", role: "reviewer", taskId: "t1" }, 1);
    expect(own).toMatchObject({ ok: false, wait: true });
    expect((own as { reason: string }).reason).toContain(`${lib.MAX_TEAM_WORKERS} runs going`);
    // …and the limit is shared: B, at one of its own, waits once its next would be the fifth.
    const shared = await lib.teamSpawnSlot({ id: "team-b", role: "worker", taskId: "t2" }, 1);
    expect(shared).toMatchObject({ ok: false, wait: true });
    expect((shared as { reason: string }).reason).toContain("4 coding runs at once");
  });
});


it("encodes dotted, spaced and underscored worktree transcript directories like the CLI", () => {
  const directory = path.join(home, "Projects", "my_app", ".clawbox", "worktrees", "t1 1");
  const actual = lib.transcriptPath({ sessionId: "sess-123", directory, provider: "clawbox-ai" });
  expect(actual).toBe(path.join(home, ".claude-ds", "projects", directory.replace(/[^a-zA-Z0-9]/g, "-"), "sess-123.jsonl"));
});

it("preserves a final result beyond the display summary for machine consumers and reports", async () => {
  readyDevice();
  makeProject("site");
  const full = "A".repeat(9000);
  installFakeWrapper(`echo '${INIT}'\necho '${JSON.stringify({ type: "result", subtype: "success", result: full, num_turns: 1 })}'\nexit 0`);
  const run = await lib.startRun({ task: "Plan it", projectId: "site", source: "agent" });
  const done = await finished(run.id);
  expect(done.summary).toHaveLength(6000);
  expect(done.resultText).toBe(full);
});

it("keeps no second copy of a result the summary already holds whole", async () => {
  readyDevice();
  makeProject("site");
  installFakeWrapper(`echo '${INIT}'\necho '${JSON.stringify({ type: "result", subtype: "success", result: "Done: two files.", num_turns: 1 })}'\nexit 0`);
  const run = await lib.startRun({ task: "Plan it", projectId: "site", source: "agent" });
  const done = await finished(run.id);
  expect(done.summary).toBe("Done: two files.");
  // Readers take `resultText ?? summary`; a copy was a fifth of every flush.
  expect(done.resultText).toBeNull();
});
