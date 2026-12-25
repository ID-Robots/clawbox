/**
 * Coding Agent skills (TASK-3465) reaching a run's argv, against a FAKE
 * claude-ds — the harness coding-agent-mcp-servers.test.ts uses.
 *
 * With the experiment off, or on with no skill switched on, a run starts
 * exactly as before. With one switched on, the run holds the Skill tool and a
 * skills source of its own: nothing of the box user's is in it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { saveEnv } from "@/tests/helpers/env";
import { readFirstTurn } from "@/tests/helpers/fake-harness";

// Starts real processes through @/lib/coding-agent — see test-timeout-hygiene.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

vi.mock("@/lib/coding-agent-notify", () => ({ announceCodingAgent: vi.fn(async () => undefined) }));
vi.mock("@/lib/mem-available", () => ({ memAvailableMb: vi.fn(async () => 8000) }));
vi.mock("@/lib/project-icon", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/project-icon")>()),
  ensureProjectIcon: vi.fn(async () => ({ icon: "skipped", favicon: false })),
}));

type Lib = typeof import("@/lib/coding-agent");

let lib: Lib;
let base: string;
let home: string;
let root: string;
let restore: () => void;

const argvFile = () => path.join(base, "argv.txt");
const streams = () => path.join(root, "data", "coding-agent-streams");

/** A claude-ds that records its argv, NUL-separated (an argument may be empty), and copies what the run was given before the settle deletes it. */
function installFakeHarness(): void {
  const binDir = path.join(home, ".local", "bin");
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, "claude"), "#!/usr/bin/env bash\nexit 0\n", { mode: 0o755 });
  fs.writeFileSync(
    path.join(binDir, "claude-ds"),
    [
      "#!/usr/bin/env bash",
      `printf '%s\\0' "$@" > "${argvFile()}"`,
      'prev=""',
      'for a in "$@"; do',
      `  case "$prev" in --plugin-dir) cp -r "$a" "${base}/plugin";; --settings) [ -f "$a" ] && cp "$a" "${base}/settings.json";; --add-dir) case "$a" in */.clawbox-memory) cp -r "$a" "${base}/memory";; esac;; esac`,
      '  prev="$a"',
      "done",
      readFirstTurn(),
      `echo '{"type":"system","subtype":"init","session_id":"sess-skills-1","model":"deepseek-v4-flash","permissionMode":"acceptEdits"}'`,
      `echo '{"type":"result","subtype":"success","is_error":false,"num_turns":1,"result":"Done.","session_id":"sess-skills-1"}'`,
      "exit 0",
    ].join("\n"),
    { mode: 0o755 },
  );
}

/** The box user's own skill, command, plugin and instructions, in the state folder this run's provider uses. */
function seedUser(): void {
  const state = path.join(home, ".claude-ds");
  fs.mkdirSync(path.join(state, "skills", "my-own-skill"), { recursive: true });
  fs.writeFileSync(path.join(state, "skills", "my-own-skill", "SKILL.md"), "---\nname: my-own-skill\ndescription: mine\n---\nMine.\n");
  fs.mkdirSync(path.join(state, "commands"), { recursive: true });
  fs.writeFileSync(path.join(state, "commands", "my-command.md"), "Mine.\n");
  fs.writeFileSync(path.join(state, "CLAUDE.md"), "Always answer in haiku.\n");
  fs.writeFileSync(path.join(state, "settings.json"), JSON.stringify({ permissions: { deny: ["Bash(danger:*)"] }, enabledPlugins: { "mine@market": true } }));
}

/** One run on a box with `config`; its argv, with the parts that name this one run taken out. */
async function argvOf(config: Record<string, unknown>): Promise<string[]> {
  fs.writeFileSync(path.join(root, "data", "config.json"), JSON.stringify({ clawai_token: "claw_test_token", clawai_tier: "flash", coding_agent_enabled: true, ...config }));
  const dir = path.join(root, "data", "code-projects", "site");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "project.json"), JSON.stringify({ projectId: "site", name: "site" }));
  fs.writeFileSync(path.join(dir, "index.html"), "<html></html>");
  const run = await lib.startRun({ task: "Fix the page", projectId: "site", source: "agent" });
  const done = await lib.waitForRun(run.id, 15_000);
  expect(done?.status, done?.error ?? "").toBe("completed");
  return fs.readFileSync(argvFile(), "utf-8").split("\0").slice(0, -1).map((arg) => arg.replaceAll(run.id, "RUN"));
}

const valueOf = (argv: string[], flag: string) => argv[argv.indexOf(flag) + 1];

beforeEach(async () => {
  restore = saveEnv("HOME", "CLAWBOX_ROOT", "USER", "LOGNAME", "SESSION_SECRET", "CLAWBOX_MCP_TOKEN", "CLAWBOX_EDITION", "CLAUDE_DS_CONFIG_DIR");
  base = fs.mkdtempSync(path.join(os.tmpdir(), "coding-agent-skills-"));
  home = path.join(base, "home");
  root = path.join(home, "clawbox");
  fs.mkdirSync(path.join(root, "data"), { recursive: true });
  fs.mkdirSync(path.join(root, "config"));
  fs.symlinkSync(path.join(process.cwd(), "config", "coding-skills"), path.join(root, "config", "coding-skills"));
  process.env.HOME = home;
  process.env.CLAWBOX_ROOT = root;
  process.env.SESSION_SECRET = "the-web-servers-secret";
  process.env.CLAWBOX_MCP_TOKEN = "the-mcp-bearer-token-value";
  process.env.CLAWBOX_EDITION = "openclaw";
  delete process.env.CLAUDE_DS_CONFIG_DIR;
  installFakeHarness();
  seedUser();
  vi.resetModules();
  lib = await import("@/lib/coding-agent");
});

afterEach(async () => {
  await lib._resetCodingAgentStateForTests();
  restore();
  fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

describe("a run with no skill to give", () => {
  it("starts with today's command line, the experiment off or on with nothing switched on", async () => {
    // The first run on a box also makes data/coding-agent-streams, which its deny rules then name twice.
    await argvOf({});
    const off = await argvOf({});
    expect(valueOf(off, "--setting-sources")).toBe("user");
    expect(valueOf(off, "--tools")).toBe("Read,Write,Edit,Glob,Grep,Bash,NotebookEdit,Agent");
    expect(off).not.toContain("--plugin-dir");
    expect(off.join("\n")).not.toMatch(/\bSkill\b/);

    expect(await argvOf({ "pref:ui_coding_skills": true })).toEqual(off);
    expect(await argvOf({ "pref:ui_coding_skills": true, coding_agent_skills: ["my-own-skill", "../../etc"] })).toEqual(off);
    expect(await argvOf({ coding_agent_skills: [...(await import("@/lib/coding-skills")).CODING_SKILLS] })).toEqual(off);
  });
});

describe("a run's own skills folder", () => {
  function make(hooks: string | null = null) {
    const bundled = path.join(base, "bundled");
    for (const id of ["one", "two"]) {
      fs.mkdirSync(path.join(bundled, id), { recursive: true });
      fs.writeFileSync(path.join(bundled, id, "SKILL.md"), `---\nname: ${id}\ndescription: ${id}\n---\n${id}\n`);
    }
    const dir = path.join(base, "made");
    const evidence = path.join(base, "evidence");
    return import("@/lib/coding-run-skills").then(({ writeRunSkills }) => ({ dir, skills: writeRunSkills(dir, evidence, ["one"], path.join(home, ".claude-ds"), hooks, bundled) }));
  }

  it("holds the skills named and no other, bundled or the user's", async () => {
    const { skills } = await make();
    expect(fs.readdirSync(path.join(skills.pluginDir, "skills"))).toEqual(["one"]);
    expect(skills.allowedTools).toEqual(["Skill(clawbox:one)"]);
  });

  it("carries the user's settings and instructions without their plugins, and adds the run's hooks to theirs", async () => {
    const state = path.join(home, ".claude-ds");
    const own = JSON.parse(fs.readFileSync(path.join(state, "settings.json"), "utf-8"));
    fs.writeFileSync(path.join(state, "settings.json"), JSON.stringify({ ...own, env: { MINE: "1" }, hooks: { Stop: [{ hooks: ["mine"] }] } }));
    const { skills } = await make(JSON.stringify({ hooks: { Stop: [{ hooks: ["run"] }], PostToolUse: [{ hooks: ["run"] }] } }));
    const settings = JSON.parse(fs.readFileSync(skills.settingsFile, "utf-8"));
    expect(settings.permissions).toEqual({ deny: ["Bash(danger:*)"] });
    expect(settings.env.MINE).toBe("1");
    expect(settings.hooks).toEqual({ Stop: [{ hooks: ["mine"] }, { hooks: ["run"] }], PostToolUse: [{ hooks: ["run"] }] });
    expect(settings).not.toHaveProperty("enabledPlugins");
    expect(settings.disableBundledSkills).toBe(true);
    expect(fs.statSync(skills.settingsFile).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(path.join(skills.memoryDir!, "CLAUDE.md"), "utf-8")).toBe("Always answer in haiku.\n");
  });

  it("is refused when the user's settings or hooks cannot be read: their rules are never dropped", async () => {
    fs.writeFileSync(path.join(home, ".claude-ds", "settings.json"), "{ not json");
    await expect(make()).rejects.toThrow();
    for (const hooks of [["mine"], { Stop: { hooks: ["mine"] } }]) {
      fs.writeFileSync(path.join(home, ".claude-ds", "settings.json"), JSON.stringify({ hooks }));
      await expect(make()).rejects.toThrow("hooks");
    }
  });
});
