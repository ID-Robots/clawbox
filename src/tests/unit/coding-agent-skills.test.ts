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
async function argvOf(config: Record<string, unknown>, input: Partial<Parameters<Lib["startRun"]>[0]> = {}): Promise<string[]> {
  fs.writeFileSync(path.join(root, "data", "config.json"), JSON.stringify({ clawai_token: "claw_test_token", clawai_tier: "flash", coding_agent_enabled: true, ...config }));
  const dir = path.join(root, "data", "code-projects", "site");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "project.json"), JSON.stringify({ projectId: "site", name: "site" }));
  fs.writeFileSync(path.join(dir, "index.html"), "<html></html>");
  const run = await lib.startRun({ task: "Fix the page", projectId: "site", source: "agent", ...input });
  const done = await lib.waitForRun(run.id, 15_000);
  expect(done?.status, done?.error ?? "").toBe("completed");
  // Its folder is still held while the box collects the run's proof: the next run there would be refused as busy.
  expect(await lib.waitForRunSettled(run.id, 20_000)).toBe(true);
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

describe("a run with one bundled skill switched on", () => {
  const ID = "verification-before-completion";

  it("holds the Skill tool and a skills source with that skill alone, none of the user's", async () => {
    const argv = await argvOf({ "pref:ui_coding_skills": true, coding_agent_skills: [ID] });
    expect(valueOf(argv, "--tools").split(",")).toContain("Skill");
    // The user's own skills, commands and plugins come with the `user` source and with nothing else on the line.
    expect(valueOf(argv, "--setting-sources")).toBe("");
    expect(argv.filter((arg) => arg === "--plugin-dir")).toHaveLength(1);
    expect(fs.readdirSync(path.join(base, "plugin", "skills"))).toEqual([ID]);
    expect(argv).toContain(`Skill(clawbox:${ID})`);
    expect(valueOf(argv, "--append-system-prompt")).toContain(`part of the task: clawbox:${ID}. Load each one with the Skill tool`);
    const given = fs.readdirSync(base, { recursive: true, encoding: "utf-8" }).filter((f) => /^(plugin|memory|settings)/.test(f));
    expect(given.join("\n")).not.toMatch(/my-own-skill|my-command/);
    const settings = JSON.parse(fs.readFileSync(path.join(base, "settings.json"), "utf-8"));
    expect(settings).not.toHaveProperty("enabledPlugins");
    // What the source also gave the run still reaches it.
    expect(settings.permissions).toEqual({ deny: ["Bash(danger:*)"] });
    expect(fs.readFileSync(path.join(base, "memory", "CLAUDE.md"), "utf-8")).toBe("Always answer in haiku.\n");
    // Nothing of it outlives the run.
    expect(fs.readdirSync(streams()).filter((f) => f.includes(".skills-"))).toEqual([]);
    const artifacts = path.join(root, "data", "coding-agent-artifacts");
    const runs = fs.readdirSync(artifacts);
    expect(runs).toHaveLength(1);
    expect(fs.existsSync(path.join(artifacts, runs[0], ".clawbox-memory"))).toBe(false);
  });

  it("starts as before with the experiment switched off again", async () => {
    await argvOf({});
    const off = await argvOf({});
    expect(await argvOf({ "pref:ui_coding_skills": false, coding_agent_skills: [ID] })).toEqual(off);
  });

  it("goes to no run that only reads or judges, a team's checker included", async () => {
    const { CHECKER_BRIEF } = await import("@/lib/coding-acceptance");
    // A team's checker in a throwaway checkout: it may write there, so nothing but its brief says it judges.
    const teamChecker = { extraBrief: CHECKER_BRIEF, team: { id: "team-abcd1234", role: "reviewer" as const, taskId: null } };
    for (const input of [{ readOnly: true }, { acceptanceOf: "run-abcd1234" }, teamChecker]) {
      await argvOf({}, input);
      const off = await argvOf({}, input);
      expect(off.join("\n")).not.toMatch(/\bSkill\b/);
      expect(await argvOf({ "pref:ui_coding_skills": true, coding_agent_skills: [ID] }, input)).toEqual(off);
    }
  });

  it("stays off when it is switched off while another change is being saved", async () => {
    await lib.setCodingSkills({ [ID]: true });
    await Promise.all([lib.setCodingSkills({ [ID]: false }), lib.setCodingSkills({})]);
    expect(JSON.parse(fs.readFileSync(path.join(root, "data", "config.json"), "utf-8")).coding_agent_skills).toEqual([]);
  });

  it("is left out, and the run starts as before, when the user's settings cannot be read", async () => {
    fs.writeFileSync(path.join(home, ".claude-ds", "settings.json"), "{ not json");
    await argvOf({});
    const off = await argvOf({});
    expect(valueOf(off, "--setting-sources")).toBe("user");
    expect(await argvOf({ "pref:ui_coding_skills": true, coding_agent_skills: [ID] })).toEqual(off);
  });

  it("leaves nothing of a skills folder that could not be finished where the run can read it", async () => {
    // Made last, after the user's CLAUDE.md has been copied: a rule nobody can read, root included.
    const rules = path.join(home, ".claude-ds", "rules");
    fs.mkdirSync(rules);
    fs.symlinkSync("loop.md", path.join(rules, "loop.md"));
    const seen = path.join(base, "seen.txt");
    const harness = path.join(home, ".local", "bin", "claude-ds");
    fs.writeFileSync(harness, fs.readFileSync(harness, "utf-8").replace("\n", `\nfind "${root}/data" -name .clawbox-memory -o -name '*.skills-*' > "${seen}"\n`));
    const argv = await argvOf({ "pref:ui_coding_skills": true, coding_agent_skills: [ID] });
    expect(valueOf(argv, "--setting-sources")).toBe("user");
    expect(fs.readFileSync(seen, "utf-8")).toBe("");
  });

  it("is shipped with its MIT notice and source commit, and names no other Superpowers skill", () => {
    const dir = path.join(process.cwd(), "config", "coding-skills", ID);
    const skill = fs.readFileSync(path.join(dir, "SKILL.md"), "utf-8");
    expect(skill).toMatch(new RegExp(`^---\\nname: ${ID}\\ndescription: .+\\n---\\n`));
    expect(skill).not.toMatch(/superpowers/i);
    expect(skill).toContain("once ONE verification pass (the build or tests you have) passes, report and stop");
    const notice = fs.readFileSync(path.join(dir, "NOTICE"), "utf-8");
    expect(notice).toMatch(/github\.com\/obra\/superpowers\nCommit: {2}[0-9a-f]{40}\n/);
    expect(notice).toContain("MIT License");
    expect(notice).toContain("Permission is hereby granted, free of charge");
  });
});

/** The skills added to the first one: the folder's name, the project it was adapted from, that project's licence there. */
const BUNDLED: [id: string, source: string, licence: string][] = [
  ["frontend-design", "anthropics/skills", "Apache License"],
  ["webapp-testing", "anthropics/skills", "Apache License"],
  ["mcp-builder", "anthropics/skills", "Apache License"],
  ["web-artifacts-builder", "anthropics/skills", "Apache License"],
  ["skill-creator", "anthropics/skills", "Apache License"],
  ["theme-factory", "anthropics/skills", "Apache License"],
  ["systematic-debugging", "obra/superpowers", "MIT License"],
  ["test-driven-development", "obra/superpowers", "MIT License"],
  ["writing-plans", "obra/superpowers", "MIT License"],
  ["requesting-code-review", "obra/superpowers", "MIT License"],
]; // BUNDLED

describe.each(BUNDLED)("the bundled skill %s", (id, source, licence) => {
  it("is listed, off until it is switched on, and then reaches a run alone", async () => {
    expect((await lib.getCodingAgentStatus()).skills[id]).toBe(false);
    const argv = await argvOf({ "pref:ui_coding_skills": true, coding_agent_skills: [id] });
    expect(fs.readdirSync(path.join(base, "plugin", "skills"))).toEqual([id]);
    expect(argv.filter((arg) => arg.startsWith("Skill("))).toEqual([`Skill(clawbox:${id})`]);
    expect(valueOf(argv, "--append-system-prompt")).toContain(`part of the task: clawbox:${id}. Load`);
  });

  it("is one file a run can load, with its licence and source commit beside it", () => {
    const dir = path.join(process.cwd(), "config", "coding-skills", id);
    // A run is refused every read in its skills folder: what is not in SKILL.md never reaches it.
    expect(fs.readdirSync(dir).sort()).toEqual(["NOTICE", "SKILL.md"]);
    const skill = fs.readFileSync(path.join(dir, "SKILL.md"), "utf-8");
    expect(skill).toMatch(new RegExp(`^---\\nname: ${id}\\ndescription: .{40,1024}\\n---\\n`));
    expect(skill).not.toMatch(/superpowers|sub-skill|human partner|\]\(\.?\/?[\w/-]+\.md/i);
    const notice = fs.readFileSync(path.join(dir, "NOTICE"), "utf-8");
    expect(notice).toMatch(new RegExp(`Source: {2}https://github\\.com/${source}\\nCommit: {2}[0-9a-f]{40}\\n`));
    expect(notice).toContain(licence);
    expect(notice).toContain("Changed for ClawBox coding runs:");
  });
});

describe("the bundled set", () => {
  it("has a folder for every listed skill and no other", async () => {
    const { CODING_SKILLS } = await import("@/lib/coding-skills");
    expect(fs.readdirSync(path.join(process.cwd(), "config", "coding-skills")).sort()).toEqual([...CODING_SKILLS].sort());
    expect(["verification-before-completion", ...BUNDLED.map(([id]) => id)]).toEqual(CODING_SKILLS);
  });

  it("gives a run exactly the two skills that are switched on", async () => {
    const { CODING_SKILLS } = await import("@/lib/coding-skills");
    const two = [CODING_SKILLS[0], CODING_SKILLS[CODING_SKILLS.length - 1]];
    const argv = await argvOf({ "pref:ui_coding_skills": true, coding_agent_skills: two });
    expect(fs.readdirSync(path.join(base, "plugin", "skills")).sort()).toEqual([...two].sort());
    expect(argv.filter((arg) => arg.startsWith("Skill("))).toEqual(two.map((id) => `Skill(clawbox:${id})`));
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

  it("takes no instructions from the evidence folder, which an earlier attempt of the run could write", async () => {
    const { skills } = await make();
    const evidence = path.join(base, "evidence");
    // Claude Code loads a CLAUDE.md, .claude/CLAUDE.md and .claude/rules from every --add-dir once the copy's is on.
    expect(JSON.parse(fs.readFileSync(skills.settingsFile, "utf-8")).claudeMdExcludes).toEqual([path.join(evidence, "CLAUDE.md"), path.join(evidence, ".claude", "**")]);
    expect(path.relative(evidence, skills.memoryDir!)).toBe(".clawbox-memory");
  });

  it("keeps the user's relative sandbox paths about the folder they are about", async () => {
    const state = path.join(home, ".claude-ds");
    const file = path.join(state, "settings.json");
    const sandbox = {
      enabled: true,
      filesystem: { denyRead: ["./secrets", "keys/**", "../up", "~/.aws", "/etc/x", "//etc/y"], allowRead: ["."], ask: ["a", { path: "./b", reason: "why" }], disabled: false },
      credentials: { files: [{ path: "token", mode: "deny" }, { path: "~/.netrc", mode: "deny" }], envVars: [{ name: "KEY", mode: "deny" }] },
    };
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf-8")), sandbox }));
    const { skills } = await make();
    expect(JSON.parse(fs.readFileSync(skills.settingsFile, "utf-8")).sandbox).toEqual({
      enabled: true,
      filesystem: {
        denyRead: [`${state}/secrets`, `${state}/keys/**`, `${home}/up`, "~/.aws", "/etc/x", "//etc/y"],
        allowRead: [state],
        ask: [`${state}/a`, { path: `${state}/b`, reason: "why" }],
        disabled: false,
      },
      credentials: { files: [{ path: `${state}/token`, mode: "deny" }, { path: "~/.netrc", mode: "deny" }], envVars: [{ name: "KEY", mode: "deny" }] },
    });
  });

  it("keeps what the user's CLAUDE.md and rules @-import: Claude Code drops an import from the copy itself", async () => {
    const state = path.join(home, ".claude-ds");
    fs.mkdirSync(path.join(state, "rules", "sub"), { recursive: true });
    fs.mkdirSync(path.join(state, "docs"));
    fs.writeFileSync(path.join(state, "CLAUDE.md"), "Mine.\n```inline``` code\n@conventions.md and @~/home.md\n`@span.md` <!-- @comment.md -->\n```\n@fence.md\n```\n@missing.md @docs\n");
    fs.writeFileSync(path.join(state, "conventions.md"), "CONVENTIONS\n@docs/deep.md @CLAUDE.md\n");
    fs.writeFileSync(path.join(state, "docs", "deep.md"), "DEEP\n@../conventions.md\n");
    fs.writeFileSync(path.join(home, "home.md"), "HOME\n");
    for (const id of ["span", "comment", "fence"]) fs.writeFileSync(path.join(state, `${id}.md`), `NOT-${id}\n`);
    // Read-only, as a file from a dotfiles store is.
    fs.writeFileSync(path.join(state, "rules", "sub", "style.md"), "STYLE\n@../../docs/deep.md\n", { mode: 0o444 });
    fs.writeFileSync(path.join(state, "rules", "plain.md"), "PLAIN\n");
    const { skills } = await make();
    const copy = (...file: string[]) => fs.readFileSync(path.join(skills.memoryDir!, ...file), "utf-8");
    expect(copy("CLAUDE.md").match(/^[A-Z][A-Za-z.]+$/gm)).toEqual(["Mine.", "CONVENTIONS", "DEEP", "HOME"]);
    expect(copy("CLAUDE.md")).not.toContain("NOT-");
    expect(copy(".claude", "rules", "sub", "style.md")).toMatch(/^STYLE\n[^]*\nDEEP\n[^]*\nCONVENTIONS\n/);
    expect(copy(".claude", "rules", "plain.md")).toBe("PLAIN\n");
  });

  it("reads imports past comment marks in code, Windows line ends and a read-only rules folder", async () => {
    const state = path.join(home, ".claude-ds");
    const rules = path.join(state, "rules");
    fs.mkdirSync(rules);
    for (const id of ["one", "two words", "fence"]) fs.writeFileSync(path.join(state, `${id}.md`), `IS-${id}\n`);
    fs.writeFileSync(path.join(state, "CLAUDE.md"), "Open with `<!--`.\n@one.md#part\nClose with `-->`.\n");
    fs.writeFileSync(path.join(rules, "crlf.md"), "```\r\n\r\n@../fence.md\r\n```\r\n@../two\\ words.md\r\n");
    fs.chmodSync(rules, 0o555);
    try {
      const { skills } = await make();
      expect(fs.readFileSync(path.join(skills.memoryDir!, "CLAUDE.md"), "utf-8")).toContain("IS-one");
      const rule = fs.readFileSync(path.join(skills.memoryDir!, ".claude", "rules", "crlf.md"), "utf-8");
      expect(rule).toContain("IS-two words");
      expect(rule).not.toContain("IS-fence");
      // And the copy can be deleted when the run ends.
      fs.rmSync(skills.memoryDir!, { recursive: true });
    } finally {
      fs.chmodSync(rules, 0o755);
    }
  });

  it("can be deleted whatever modes its sources have, and holds the memory files alone", async () => {
    const state = path.join(home, ".claude-ds");
    const deep = path.join(state, "rules", "sub", "deep");
    const bundled = path.join(base, "bundled", "one", "refs", "more");
    fs.mkdirSync(deep, { recursive: true });
    fs.mkdirSync(path.join(state, "rules", "none", "inner"), { recursive: true });
    fs.mkdirSync(bundled, { recursive: true });
    fs.writeFileSync(path.join(deep, "x.md"), "DEEP\n", { mode: 0o444 });
    fs.writeFileSync(path.join(state, "rules", "none", "inner", "notes.txt"), "Not a rule.\n");
    fs.writeFileSync(path.join(bundled, "check.sh"), "#!/bin/sh\n", { mode: 0o555 });
    const readOnly = [deep, path.dirname(deep), path.join(state, "rules", "none", "inner"), path.join(state, "rules", "none"), path.join(state, "rules"), bundled, path.dirname(bundled)];
    for (const dir of readOnly) fs.chmodSync(dir, 0o555);
    try {
      const { dir, skills } = await make();
      const modes = (top: string) => fs.readdirSync(top, { recursive: true, withFileTypes: true }).map((e) => [e.name, e.isDirectory(), fs.statSync(path.join(e.parentPath, e.name)).mode & 0o777] as const);
      const memory = modes(skills.memoryDir!);
      expect(memory.filter(([, isDir]) => !isDir).map(([name, , mode]) => [name, mode]).sort()).toEqual([["CLAUDE.md", 0o600], ["x.md", 0o600]]);
      expect(memory.filter(([, isDir, mode]) => isDir && mode !== 0o700)).toEqual([]);
      expect(modes(dir).filter(([, isDir, mode]) => isDir && !(mode & 0o200))).toEqual([]);
      expect(fs.statSync(path.join(skills.pluginDir, "skills", "one", "refs", "more", "check.sh")).mode & 0o100).toBe(0o100);
      fs.rmSync(skills.memoryDir!, { recursive: true });
      fs.rmSync(dir, { recursive: true });
    } finally {
      for (const dir of readOnly.reverse()) fs.chmodSync(dir, 0o755);
    }
  });

  it("imports the kinds of file Claude Code imports, by the name written, and no other", async () => {
    const state = path.join(home, ".claude-ds");
    for (const name of ["server.pem", "id.key", "shot.png", "data.unknown", "notes.txt", "UPPER.MD", "plain", ".env"]) fs.writeFileSync(path.join(state, name), `IS-${name}\n`);
    fs.writeFileSync(path.join(state, "titled.md"), "\uFEFF---\ntitle: IS-front\n---\nIS-titled\n");
    fs.symlinkSync("titled.md", path.join(state, "link.pem"));
    fs.writeFileSync(path.join(state, "CLAUDE.md"), "@server.pem @id.key @shot.png @data.unknown @link.pem\n@notes.txt @UPPER.MD @plain @.env\n");
    let { skills } = await make();
    const copy = () => fs.readFileSync(path.join(skills.memoryDir!, "CLAUDE.md"), "utf-8").match(/IS-\S+/g);
    expect(copy()).toEqual(["IS-notes.txt", "IS-UPPER.MD", "IS-plain", "IS-.env"]);
    fs.rmSync(path.join(base, "made"), { recursive: true });
    fs.writeFileSync(path.join(state, "CLAUDE.md"), "@titled.md\n");
    ({ skills } = await make());
    expect(copy()).toEqual(["IS-titled"]);
  });

  it("copies no rule for some paths only, nor what it imports: Claude Code loads none from the copy, and the run could read it there", async () => {
    const state = path.join(home, ".claude-ds");
    const rules = path.join(state, "rules");
    fs.mkdirSync(rules);
    fs.writeFileSync(path.join(state, "denied.md"), "DENIED\n");
    fs.writeFileSync(path.join(rules, "inline.md"), "---\npaths: src/**\n---\n@../denied.md\n");
    fs.writeFileSync(path.join(rules, "list.md"), "\uFEFF---\r\ntitle: x\r\n\"paths\":\r\n  - src/**\r\n---\r\n@../denied.md\r\n");
    fs.writeFileSync(path.join(rules, "dashes.md"), "---\ntitle: before---after\npaths: src/**\n---\n@../denied.md\n");
    // Every one measured on Claude Code 2.1.354: a rule for some paths.
    const heads = { flow: '{ paths: ["src/**"] }', quoted: '{ "title": "x", "paths": ["src/**"] }', lines: '{\n  title: x, paths: "src/**"\n}', explicit: "? paths\n: src/**", escaped: '"\\x70aths": src/**', merge: "b: &b { paths: src/** }\n<<: *b", tag: "!!str paths: src/**" };
    for (const [name, head] of Object.entries(heads)) fs.writeFileSync(path.join(rules, `${name}.md`), `---\n${head}\n---\n@../denied.md\n`);
    fs.writeFileSync(path.join(rules, "unread.md"), "---\n{ title: a: b, paths: src/**\n---\n@../denied.md\n");
    fs.writeFileSync(path.join(rules, "plain.md"), "---\ntitle: x\n---\npaths: are only prose here\n");
    const { skills } = await make();
    expect(fs.readdirSync(path.join(skills.memoryDir!, ".claude", "rules"))).toEqual(["plain.md"]);
  });

  it("reads an import that opens a frontmatter it never closes without holding the server up", async () => {
    const state = path.join(home, ".claude-ds");
    fs.writeFileSync(path.join(state, "open.md"), `---${"\n".repeat(300_000)}IS-open\n`);
    fs.writeFileSync(path.join(state, "CLAUDE.md"), "@open.md\n");
    fs.mkdirSync(path.join(state, "rules"));
    fs.copyFileSync(path.join(state, "open.md"), path.join(state, "rules", "open.md"));
    const start = Date.now();
    const { skills } = await make();
    expect(Date.now() - start).toBeLessThan(5_000);
    expect(fs.readFileSync(path.join(skills.memoryDir!, "CLAUDE.md"), "utf-8")).toContain("IS-open");
  });

  it("passes over a rule link that leads nowhere or back up", async () => {
    const rules = path.join(home, ".claude-ds", "rules");
    fs.mkdirSync(rules);
    fs.writeFileSync(path.join(rules, "plain.md"), "PLAIN\n");
    fs.symlinkSync(path.join(home, "gone.md"), path.join(rules, "gone.md"));
    fs.symlinkSync(rules, path.join(rules, "loop"));
    const { skills } = await make();
    expect(fs.readdirSync(path.join(skills.memoryDir!, ".claude", "rules"))).toEqual(["plain.md"]);
  });

  it("is refused when the user keeps memory files from Claude Code: their patterns name the originals, not the copy", async () => {
    const settings = path.join(home, ".claude-ds", "settings.json");
    fs.writeFileSync(settings, JSON.stringify({ claudeMdExcludes: [path.join(home, ".claude-ds", "CLAUDE.md")] }));
    await expect(make()).rejects.toThrow("claudeMdExcludes");
    expect(fs.existsSync(path.join(base, "evidence"))).toBe(false);
    fs.writeFileSync(settings, JSON.stringify({ claudeMdExcludes: [] }));
    await expect(make()).resolves.toBeTruthy();
  });

  it("keeps a single-slash path rule on the user's folder: Claude Code anchors it at the settings file it is in", async () => {
    const state = path.join(home, ".claude-ds");
    fs.writeFileSync(path.join(state, "settings.json"), JSON.stringify({
      permissions: { deny: ["Edit(/private/**)", "Read(//etc/**)", "Read(~/x)", "Read(src/**)", "Bash(/usr/bin/danger:*)", "Read"], allow: ["Read(/notes/**)"], ask: ["Write(/x)"], defaultMode: "plan" },
    }));
    const { skills } = await make();
    expect(JSON.parse(fs.readFileSync(skills.settingsFile, "utf-8")).permissions).toEqual({
      deny: [`Edit(/${state}/private/**)`, "Read(//etc/**)", "Read(~/x)", "Read(src/**)", "Bash(/usr/bin/danger:*)", "Read"],
      allow: [`Read(/${state}/notes/**)`],
      ask: [`Write(/${state}/x)`],
      defaultMode: "plan",
    });
  });

  it("is refused when the user's settings or hooks cannot be read: their rules are never dropped", async () => {
    fs.writeFileSync(path.join(home, ".claude-ds", "settings.json"), '{"env":{"KEY": sk-secret}}');
    // In fixed words: Node's own message quotes the file, and it is logged.
    await expect(make()).rejects.toThrow(/^the user's settings\.json is not valid JSON$/);
    for (const hooks of [["mine"], { Stop: { hooks: ["mine"] } }]) {
      fs.writeFileSync(path.join(home, ".claude-ds", "settings.json"), JSON.stringify({ hooks }));
      await expect(make()).rejects.toThrow("hooks");
    }
  });
});
