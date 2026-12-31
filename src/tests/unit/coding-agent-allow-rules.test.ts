/**
 * The owner's allow-list where it actually bites: the deny rules a run is
 * started with, and the argv that carries both halves.
 *
 * The rule grammar has its own file (coding-permission-rules.test.ts). What is
 * under test HERE is the consequence: a deny rule outranks an allow rule in
 * Claude Code, so an owner rule for the harness's own per-project notes grants
 * exactly nothing unless the wholesale tree deny is taken out of `fileDenyRules`
 * for that one run. The property that must survive that: EVERYTHING ELSE stays
 * shut — the OAuth credential, the settings, the cross-project caches, and every
 * project the rule did not name.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fsSync from "fs";
import osMod from "os";
import pathMod from "path";
import { saveEnv } from "@/tests/helpers/env";
import { normalizeAllowRules } from "@/lib/coding-permission-rules";

const configGet = vi.hoisted(() => vi.fn());
const configGetAll = vi.hoisted(() => vi.fn());
const configSet = vi.hoisted(() => vi.fn());
vi.mock("@/lib/config-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/config-store")>()),
  get: configGet,
  getAll: configGetAll,
  set: configSet,
}));

let home = "";
let restoreEnv: () => void;

/** A home that looks like a box the harness has been used on. */
function makeHome(): string {
  const dir = fsSync.realpathSync(fsSync.mkdtempSync(pathMod.join(osMod.tmpdir(), "coding-allow-home-")));
  for (const harness of [".claude", ".claude-ds"]) {
    fsSync.mkdirSync(pathMod.join(dir, harness, "projects", "app"), { recursive: true });
    fsSync.mkdirSync(pathMod.join(dir, harness, "projects", "other"), { recursive: true });
    fsSync.mkdirSync(pathMod.join(dir, harness, "plans"), { recursive: true });
    fsSync.writeFileSync(pathMod.join(dir, harness, ".credentials.json"), "{}");
    fsSync.writeFileSync(pathMod.join(dir, harness, "settings.json"), "{}");
  }
  fsSync.mkdirSync(pathMod.join(dir, ".ssh"), { recursive: true });
  return dir;
}

beforeEach(() => {
  configGet.mockReset().mockResolvedValue(undefined);
  configGetAll.mockReset().mockResolvedValue({});
  configSet.mockReset().mockResolvedValue(undefined);
  restoreEnv = saveEnv("HOME");
  home = makeHome();
  process.env.HOME = home;
  vi.resetModules();
});

afterEach(() => {
  restoreEnv();
  fsSync.rmSync(home, { recursive: true, force: true });
});

/** True when some Read/Edit/Write deny rule covers `abs`, tree or file. */
function denied(rules: readonly string[], abs: string): boolean {
  return rules.some((rule) => {
    const m = /^(?:Read|Edit|Write)\(\/(.+?)(\/\*\*)?\)$/.exec(rule);
    if (!m) return false;
    const root = `/${m[1]}`.replace(/\/+/g, "/");
    if (root.includes("*")) {
      // As the harness reads it (gitignore): `*` never crosses a slash, `[…]` is
      // a class. A negated one is not: Claude Code drops the negation.
      expect(root).not.toMatch(/\[[!^]/);
      const glob = root.replace(/[.+?^$()|\\{}]/g, "\\$&").replace(/\*/g, "[^/]*");
      return new RegExp(`^${glob}${m[2] ? "(/.*)?" : ""}$`).test(abs);
    }
    return m[2] ? abs === root || abs.startsWith(`${root}/`) : abs === root;
  });
}

describe("the deny rules name every file tool a run is given", () => {
  it("file-tools-cover-every-file-tool: no tool in CLAUDE_TOOLS is left undenied", async () => {
    // A permission rule in Claude Code is PER TOOL, so a path is only shut for
    // the tools named. `FILE_TOOLS` carried Read/Edit/Write while runs are
    // given Glob, Grep and NotebookEdit too — the floor held at three of the
    // six doors. Pinned against CLAUDE_TOOLS so adding a tool there and not to
    // FILE_TOOLS reopens it loudly instead of silently.
    const lib = await import("@/lib/coding-agent");
    const given = lib.CLAUDE_TOOLS.split(",").map((t) => t.trim());
    // Bash is a command tool, not a path tool: BASH_KILL_DENYLIST covers it.
    const fileToolsGiven = given.filter((t) => t !== "Bash");
    const emitted = new Set(lib.fileDenyRules().map((r) => r.split("(")[0]));
    for (const tool of fileToolsGiven) {
      expect([...emitted], `${tool} is given to runs but never denied a path`).toContain(tool);
    }
  });

  it("shuts a protected file to SEARCH as well as to Read", async () => {
    const lib = await import("@/lib/coding-agent");
    const rules = lib.fileDenyRules();
    const secret = pathMod.join(home, ".ssh", "id_ed25519");
    // The whole point: the contents were reachable with Grep, and the names
    // with Glob, for a path Read could not open.
    for (const tool of ["Read", "Grep", "Glob", "NotebookEdit", "Edit", "Write"]) {
      const covered = rules.some((r) => {
        const m = new RegExp(`^${tool}\\(/(.+?)(/\\*\\*)?\\)$`).exec(r);
        if (!m) return false;
        const root = `/${m[1]}`.replace(/\/+/g, "/");
        return m[2] ? secret === root || secret.startsWith(`${root}/`) : secret === root;
      });
      expect(covered, `${tool} may still reach ${secret}`).toBe(true);
    }
  });
});

describe("fileDenyRules with no owner rules", () => {
  it("denies each harness state directory wholesale", async () => {
    const { fileDenyRules } = await import("@/lib/coding-agent");
    const rules = fileDenyRules();
    // `.claude-ds-local`: a `local` run's own state (TASK-2501 PR-E), which a
    // `~/.claude-ds/**` rule does not reach.
    for (const harness of [".claude", ".claude-ds", ".claude-ds-local"]) {
      expect(rules, harness).toContain(`Read(/${pathMod.join(home, harness)}/**)`);
      expect(denied(rules, pathMod.join(home, harness, "projects", "app", "memory", "notes.md"))).toBe(true);
    }
  });

  it("denies a harness state folder its override moved out of the home, and never a root or the home", async () => {
    const { fileDenyRules } = await import("@/lib/coding-agent");
    const restore = saveEnv("CLAUDE_DS_CONFIG_DIR", "CLAUDE_DS_LOCAL_CONFIG_DIR");
    try {
      process.env.CLAUDE_DS_CONFIG_DIR = "/srv/claude-state/clawbox-ai";
      process.env.CLAUDE_DS_LOCAL_CONFIG_DIR = "/srv/claude-state/local";
      const rules = fileDenyRules();
      for (const moved of ["/srv/claude-state/clawbox-ai", "/srv/claude-state/local"]) {
        expect(rules, moved).toContain(`Read(/${moved}/**)`);
        expect(denied(rules, pathMod.join(moved, "projects", "other", "x.jsonl")), moved).toBe(true);
      }
      // Too broad to be a state folder: no rule that would shut the run out of everything.
      process.env.CLAUDE_DS_CONFIG_DIR = "/";
      process.env.CLAUDE_DS_LOCAL_CONFIG_DIR = home;
      const broad = fileDenyRules();
      expect(broad).not.toContain("Read(///**)");
      expect(broad).not.toContain(`Read(/${home}/**)`);
    } finally {
      restore();
    }
  });

  it("denies the credential stores whatever else happens", async () => {
    const { fileDenyRules } = await import("@/lib/coding-agent");
    expect(denied(fileDenyRules(), pathMod.join(home, ".ssh", "id_ed25519"))).toBe(true);
  });
});

describe("fileDenyRules with one soft rule", () => {
  const rule = (h: string) => `Read(/${pathMod.join(h, ".claude-ds", "projects", "app")}/**)`;

  it("opens exactly the project folder the rule named", async () => {
    const { fileDenyRules } = await import("@/lib/coding-agent");
    const rules = fileDenyRules([rule(home)]);
    const app = pathMod.join(home, ".claude-ds", "projects", "app");
    expect(denied(rules, pathMod.join(app, "memory", "notes.md"))).toBe(false);
    expect(denied(rules, app)).toBe(false);
  });

  it("keeps every OTHER project of the same harness shut", async () => {
    const { fileDenyRules } = await import("@/lib/coding-agent");
    const rules = fileDenyRules([rule(home)]);
    expect(denied(rules, pathMod.join(home, ".claude-ds", "projects", "other", "memory", "x.md"))).toBe(true);
  });

  it("keeps the harness's own credential, settings and caches shut", async () => {
    const { fileDenyRules } = await import("@/lib/coding-agent");
    const rules = fileDenyRules([rule(home)]);
    for (const entry of [".credentials.json", "settings.json", "plans"]) {
      expect(denied(rules, pathMod.join(home, ".claude-ds", entry)), entry).toBe(true);
    }
    // Listed even though this box has never written them.
    expect(denied(rules, pathMod.join(home, ".claude-ds", "history.jsonl"))).toBe(true);
    expect(denied(rules, pathMod.join(home, ".claude-ds", "file-history", "a"))).toBe(true);
  });

  it("leaves the OTHER harness denied wholesale", async () => {
    // One rule opens one folder of one harness; `~/.claude` is untouched.
    const { fileDenyRules } = await import("@/lib/coding-agent");
    const rules = fileDenyRules([rule(home)]);
    expect(rules).toContain(`Read(/${pathMod.join(home, ".claude")}/**)`);
    expect(denied(rules, pathMod.join(home, ".claude", "projects", "app", "x.md"))).toBe(true);
  });

  it("never opens a credential store, whatever the rule says", async () => {
    const { fileDenyRules } = await import("@/lib/coding-agent");
    // A rule the validator would have refused, handed straight to the builder.
    for (const forged of [
      `Read(/${pathMod.join(home, ".ssh")}/**)`,
      `Read(/${pathMod.join(home, ".claude-ds")}/**)`,
      `Read(/${pathMod.join(home, ".claude-ds", "projects")}/**)`,
      "Read(//**)",
    ]) {
      const rules = fileDenyRules([forged]);
      expect(denied(rules, pathMod.join(home, ".ssh", "id_ed25519")), forged).toBe(true);
      expect(denied(rules, pathMod.join(home, ".claude-ds", ".credentials.json")), forged).toBe(true);
    }
  });

  it("a rule for a project that does not exist yet opens nothing else", async () => {
    const { fileDenyRules } = await import("@/lib/coding-agent");
    const rules = fileDenyRules([`Read(/${pathMod.join(home, ".claude-ds", "projects", "unborn")}/**)`]);
    expect(denied(rules, pathMod.join(home, ".claude-ds", "projects", "app", "x.md"))).toBe(true);
    expect(denied(rules, pathMod.join(home, ".claude-ds", ".credentials.json"))).toBe(true);
  });
});

describe("fileDenyRules with a soft rule in a huge projects folder (spawn E2BIG)", () => {
  const rule = (h: string) => `Read(/${pathMod.join(h, ".claude-ds", "projects", "app")}/**)`;
  const runFolder = (i: number, project = "app") =>
    `-home-clawbox-clawbox-data-code-projects-${project}--clawbox-worktrees-run-${String(i).padStart(8, "0")}`;
  /** `count` project folders named the way worktree runs leave them. */
  function fillProjects(count: number, project: (i: number) => string = () => "app") {
    for (let i = 0; i < count; i++) {
      fsSync.mkdirSync(pathMod.join(home, ".claude-ds", "projects", runFolder(i, project(i))));
    }
  }

  it("opens the named project beside 5,000 worktree folders, and nothing else", async () => {
    fillProjects(5000);
    const { fileDenyRules } = await import("@/lib/coding-agent");
    const rules = fileDenyRules([rule(home)]);
    const harness = pathMod.join(home, ".claude-ds");
    const projects = pathMod.join(harness, "projects");
    expect(rules.reduce((sum, r) => sum + r.length + 1, 0)).toBeLessThan(256 * 1024);
    expect(denied(rules, pathMod.join(projects, "app"))).toBe(false);
    expect(denied(rules, pathMod.join(projects, "app", "memory", "notes.md"))).toBe(false);
    expect(denied(rules, pathMod.join(projects, "other", "memory", "notes.md"))).toBe(true);
    for (const i of [0, 2500, 4999]) {
      expect(denied(rules, pathMod.join(projects, runFolder(i), "memory", "notes.md")), runFolder(i)).toBe(true);
    }
    expect(denied(rules, pathMod.join(harness, ".credentials.json"))).toBe(true);
    // Every file tool gets the wildcards, not just the ones that open by name.
    const shared = rules.filter((r) => r.includes("/projects/app[") && r.endsWith("*/**)")).map((r) => r.split("(")[0]);
    expect(shared.sort()).toEqual(["Edit", "Glob", "Grep", "NotebookEdit", "Read", "Write"]);
  });

  it("opens it beside 3,500 folders of different projects, and shuts every kind of neighbour", async () => {
    fillProjects(3500, (i) => `app${i}`);
    const { fileDenyRules } = await import("@/lib/coding-agent");
    const projects = pathMod.join(home, ".claude-ds", "projects");
    // One open name is the beginning of the other.
    const open = ["app", "app-web"];
    // Beginnings of an open name, longer names, another case, an odd character.
    const shut = ["a", "app-", "app-we", "app-web2", "app-web--clawbox-worktrees-run-1", "app-worker", "apple", "App2", "aXp", ".cache", "app.bak", "app_x"];
    for (const name of [...open, ...shut]) fsSync.mkdirSync(pathMod.join(projects, name), { recursive: true });
    const rules = fileDenyRules(open.map((name) => `Read(/${pathMod.join(projects, name)}/**)`));
    expect(rules.reduce((sum, r) => sum + r.length + 1, 0)).toBeLessThan(256 * 1024);
    for (const name of open) expect(denied(rules, pathMod.join(projects, name, "x.md")), name).toBe(false);
    for (const name of [...shut, runFolder(7, "app7")]) expect(denied(rules, pathMod.join(projects, name, "x.md")), name).toBe(true);
    // A project that only appears while the run works is shut as well.
    expect(denied(rules, pathMod.join(projects, "later", "x.md"))).toBe(true);
  });

  it("opens one worktree folder and none of its siblings", async () => {
    fillProjects(3500);
    const { fileDenyRules } = await import("@/lib/coding-agent");
    const projects = pathMod.join(home, ".claude-ds", "projects");
    const rules = fileDenyRules([`Read(/${pathMod.join(projects, runFolder(1))}/**)`]);
    expect(denied(rules, pathMod.join(projects, runFolder(1), "x.md"))).toBe(false);
    for (const i of [0, 2, 10, 3499]) expect(denied(rules, pathMod.join(projects, runFolder(i), "x.md")), runFolder(i)).toBe(true);
  });

  it("denies the whole harness folder once even the shorter list would be too large", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      // Names no slug has: each one has to be listed by itself.
      fillProjects(3500, () => "app");
      for (const name of fsSync.readdirSync(pathMod.join(home, ".claude-ds", "projects"))) {
        if (name !== "app") fsSync.renameSync(pathMod.join(home, ".claude-ds", "projects", name), pathMod.join(home, ".claude-ds", "projects", `_${name}`));
      }
      const { fileDenyRules } = await import("@/lib/coding-agent");
      const rules = fileDenyRules([rule(home)]);
      const harness = pathMod.join(home, ".claude-ds");
      expect(rules).toContain(`Read(/${harness}/**)`);
      // Fail closed: the project the rule named stays shut with the rest.
      expect(denied(rules, pathMod.join(harness, "projects", "app", "memory", "notes.md"))).toBe(true);
      expect(denied(rules, pathMod.join(harness, ".credentials.json"))).toBe(true);
      // One tree rule per tool instead of six per folder.
      expect(rules.filter((r) => r.includes(`/${harness}/`) || r.includes(`/${harness})`))).toHaveLength(6);
      expect(rules.reduce((sum, r) => sum + r.length + 1, 0)).toBeLessThan(256 * 1024);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("folder too large"));
    } finally {
      warn.mockRestore();
    }
  });

  it("still lists every folder one by one under the limit", async () => {
    fillProjects(100);
    const { fileDenyRules } = await import("@/lib/coding-agent");
    const rules = fileDenyRules([rule(home)]);
    const projects = pathMod.join(home, ".claude-ds", "projects");
    expect(rules).not.toContain(`Read(/${pathMod.join(home, ".claude-ds")}/**)`);
    expect(denied(rules, pathMod.join(projects, "app", "memory", "notes.md"))).toBe(false);
    const listed = rules.filter((r) => r.startsWith(`Read(/${projects}/`));
    // The 100 run folders and `other`; `app` is the one left open.
    expect(listed).toHaveLength(101);
  });
});

describe("buildRunArgs carries both halves", () => {
  /** The values of one repeated flag, up to the next flag. */
  function valuesOf(args: string[], flag: string): string[] {
    const at = args.indexOf(flag);
    if (at < 0) return [];
    const out: string[] = [];
    for (let i = at + 1; i < args.length && !args[i].startsWith("--"); i++) out.push(args[i]);
    return out;
  }

  it("puts the owner's rules last in --allowedTools, after everything the device ships", async () => {
    const lib = await import("@/lib/coding-agent");
    const rule = `Read(/${pathMod.join(home, ".claude-ds", "projects", "app")}/**)`;
    const allowed = valuesOf(lib.buildRunArgs({ allowRules: [rule] }), "--allowedTools");
    expect(allowed).toContain("Bash(*)");
    expect(allowed.at(-1)).toBe(rule);
  });

  it("hands the same rules to fileDenyRules, or the allow would be inert", async () => {
    const lib = await import("@/lib/coding-agent");
    const rule = `Read(/${pathMod.join(home, ".claude-ds", "projects", "app")}/**)`;
    const args = lib.buildRunArgs({ allowRules: [rule] });
    const disallowed = valuesOf(args, "--disallowedTools");
    expect(disallowed).not.toContain(`Read(/${pathMod.join(home, ".claude-ds")}/**)`);
    expect(denied(disallowed, pathMod.join(home, ".claude-ds", "projects", "app", "x.md"))).toBe(false);
    expect(denied(disallowed, pathMod.join(home, ".claude-ds", "projects", "other", "x.md"))).toBe(true);
  });

  it("re-validates on the way to argv, so an unvetted rule never reaches the CLI", async () => {
    // buildRunArgs is exported, so a caller that assembled a list by hand is
    // the case this guards: the rule is dropped from BOTH lists.
    const lib = await import("@/lib/coding-agent");
    const forged = `Read(/${pathMod.join(home, ".ssh")}/**)`;
    const args = lib.buildRunArgs({ allowRules: [forged, "Read(//**)", "nonsense"] });
    expect(valuesOf(args, "--allowedTools")).not.toContain(forged);
    expect(args).not.toContain("nonsense");
    expect(denied(valuesOf(args, "--disallowedTools"), pathMod.join(home, ".ssh", "id_ed25519"))).toBe(true);
  });

  it("a run with no rules is argv-identical to one given only junk", async () => {
    const lib = await import("@/lib/coding-agent");
    expect(lib.buildRunArgs({ allowRules: ["Bash(rm -rf /)", "", "Read(//home/**)"] }))
      .toEqual(lib.buildRunArgs({}));
  });

  it("a read-only run gets the owner's rules but still no Bash", async () => {
    const lib = await import("@/lib/coding-agent");
    const rule = `Read(/${pathMod.join(home, ".claude-ds", "projects", "app")}/**)`;
    const allowed = valuesOf(lib.buildRunArgs({ readOnly: true, allowRules: [rule] }), "--allowedTools");
    expect(allowed).toContain(rule);
    expect(allowed).not.toContain("Bash(*)");
  });
});

describe("a run's argv carries only its own share of the list", () => {
  /** The values of one repeated flag, up to the next flag. */
  function valuesOf(args: string[], flag: string): string[] {
    const at = args.indexOf(flag);
    if (at < 0) return [];
    const out: string[] = [];
    for (let i = at + 1; i < args.length && !args[i].startsWith("--"); i++) out.push(args[i]);
    return out;
  }
  const slug = (dir: string) => dir.replace(/[^a-zA-Z0-9]/g, "-");
  const softRule = (project: string) => `Read(/${pathMod.join(home, ".claude-ds", "projects", project)}/**)`;
  const run = (directory: string) => ({ id: "run-aaaaaaaa", directory });

  it("drops an absolute rule whose folder is gone, from BOTH halves", async () => {
    const lib = await import("@/lib/coding-agent");
    const kept = pathMod.join(home, "notes");
    fsSync.mkdirSync(kept);
    const gone = `Read(/${pathMod.join(home, "deleted-long-ago")}/**)`;
    const args = lib.buildRunArgs({ allowRules: [gone, `Read(/${kept}/**)`], run: run(pathMod.join(home, "work", "app")) });
    const allowed = valuesOf(args, "--allowedTools");
    expect(allowed).toContain(`Read(/${kept}/**)`);
    expect(allowed).not.toContain(gone);
  });

  it("keeps a soft rule for this run's own folder and drops one for another project", async () => {
    const lib = await import("@/lib/coding-agent");
    const dir = pathMod.join(home, "work", "app");
    fsSync.mkdirSync(pathMod.join(home, ".claude-ds", "projects", slug(dir)), { recursive: true });
    const own = softRule(slug(dir));
    const other = softRule("other");
    const args = lib.buildRunArgs({ allowRules: [other, own], run: run(dir) });
    const allowed = valuesOf(args, "--allowedTools");
    expect(allowed).toContain(own);
    expect(allowed).not.toContain(other);
    // The deny half was built from the SAME list: the other project stays
    // shut and only this run's own folder is open.
    const disallowed = valuesOf(args, "--disallowedTools");
    expect(denied(disallowed, pathMod.join(home, ".claude-ds", "projects", "other", "x.md"))).toBe(true);
    expect(denied(disallowed, pathMod.join(home, ".claude-ds", "projects", slug(dir), "x.md"))).toBe(false);
  });

  it("a run with only other projects' rules is argv-identical to one with none", async () => {
    const lib = await import("@/lib/coding-agent");
    const dir = pathMod.join(home, "work", "app");
    expect(lib.buildRunArgs({ allowRules: [softRule("other"), softRule("app")], run: run(dir) }))
      .toEqual(lib.buildRunArgs({ run: run(dir) }));
  });

  it("a run in a worktree keeps the rule for the project root's slug too", async () => {
    const lib = await import("@/lib/coding-agent");
    const project = pathMod.join(home, "work", "app");
    const worktree = pathMod.join(project, ".clawbox", "worktrees", "run-aaaaaaaa");
    const args = lib.buildRunArgs({ allowRules: [softRule(slug(project)), softRule(slug(worktree)), softRule("other")], run: run(worktree) });
    const allowed = valuesOf(args, "--allowedTools");
    expect(allowed).toContain(softRule(slug(project)));
    expect(allowed).toContain(softRule(slug(worktree)));
    expect(allowed).not.toContain(softRule("other"));
  });

  it("keeps a soft rule for this run's project before the harness has made the folder", async () => {
    const lib = await import("@/lib/coding-agent");
    const dir = pathMod.join(home, "work", "fresh");
    const allowed = valuesOf(lib.buildRunArgs({ allowRules: [softRule(slug(dir))], run: run(dir) }), "--allowedTools");
    expect(allowed).toContain(softRule(slug(dir)));
  });
});

describe("the stored list", () => {
  const KEY = "coding_agent_allow_rules";

  it("is read back re-validated against this box", async () => {
    const lib = await import("@/lib/coding-agent");
    const good = `Read(/${pathMod.join(home, ".claude-ds", "projects", "app")}/**)`;
    configGet.mockResolvedValue([good, `Read(/${pathMod.join(home, ".ssh")}/**)`, 7, "Read(//**)"]);
    expect(await lib.getAllowRules(lib.allowRuleContext())).toEqual([good]);
  });

  it("saves one rule, appended, and answers the whole list", async () => {
    const lib = await import("@/lib/coding-agent");
    const first = `Read(/${pathMod.join(home, "Projects", "notes")}/**)`;
    const second = `Write(/${pathMod.join(home, "Projects", "app")}/**)`;
    configGet.mockResolvedValue([first]);
    expect(await lib.addAllowRule(second)).toEqual([first, second]);
    expect(configSet).toHaveBeenCalledWith(KEY, [first, second]);
  });

  it("refuses a rule the device could never honour, and writes nothing", async () => {
    const lib = await import("@/lib/coding-agent");
    configGet.mockResolvedValue([]);
    await expect(lib.addAllowRule(`Read(/${pathMod.join(home, ".ssh")}/**)`)).rejects.toMatchObject({
      name: "AllowRuleError",
      code: "protected",
      kind: "invalid",
    });
    expect(configSet).not.toHaveBeenCalled();
  });

  it("refuses a duplicate against what is STORED, not what the browser saw", async () => {
    const lib = await import("@/lib/coding-agent");
    const rule = `Read(/${pathMod.join(home, "Projects", "notes")}/**)`;
    configGet.mockResolvedValue([rule]);
    await expect(lib.addAllowRule(rule)).rejects.toMatchObject({ code: "duplicate" });
  });

  it("removing a rule that is not there succeeds and writes nothing", async () => {
    const lib = await import("@/lib/coding-agent");
    const rule = `Read(/${pathMod.join(home, "Projects", "notes")}/**)`;
    configGet.mockResolvedValue([rule]);
    expect(await lib.removeAllowRule("Read(//nowhere/at/all/**)")).toEqual([rule]);
    expect(configSet).not.toHaveBeenCalled();
    // ...and removing one that IS there writes the shorter list.
    expect(await lib.removeAllowRule(rule)).toEqual([]);
    expect(configSet).toHaveBeenCalledWith(KEY, []);
  });

  describe("with a rule for a folder of each harness's projects beside an ordinary one", () => {
    let ordinary = "";
    let claude = "";
    let claudeDs = "";
    /** What the config store holds, through the same `get` and `set` the lib calls. */
    let stored: unknown;

    beforeEach(() => {
      ordinary = `Read(/${pathMod.join(home, "Projects", "notes")}/**)`;
      claude = `Read(/${pathMod.join(home, ".claude", "projects", "app", "memory")}/**)`;
      claudeDs = `Read(/${pathMod.join(home, ".claude-ds", "projects", "app", "memory")}/**)`;
      stored = [ordinary, claude, claudeDs];
      configGet.mockImplementation(async (key: string) => (key === KEY ? stored : undefined));
      configSet.mockImplementation(async (key: string, value: unknown) => {
        if (key === KEY) stored = value;
      });
    });

    it("lists all three without walking the denied folders", async () => {
      const lib = await import("@/lib/coding-agent");
      const readdir = vi.spyOn(fsSync, "readdirSync");
      try {
        expect(await lib.getAllowRules()).toEqual([ordinary, claude, claudeDs]);
        expect(readdir).not.toHaveBeenCalled();
      } finally {
        readdir.mockRestore();
      }
    });

    it("removing the ordinary rule leaves the two others stored", async () => {
      const lib = await import("@/lib/coding-agent");
      expect(await lib.removeAllowRule(ordinary)).toEqual([claude, claudeDs]);
      expect(stored).toEqual([claude, claudeDs]);
    });

    it("removes each project-folder rule by itself", async () => {
      const lib = await import("@/lib/coding-agent");
      expect(await lib.removeAllowRule(claude)).toEqual([ordinary, claudeDs]);
      expect(stored).toEqual([ordinary, claudeDs]);
      expect(await lib.removeAllowRule(claudeDs)).toEqual([ordinary]);
      expect(stored).toEqual([ordinary]);
    });

    it("removing a rule that is not there writes nothing and answers all three", async () => {
      const lib = await import("@/lib/coding-agent");
      expect(await lib.removeAllowRule("Read(//nowhere/at/all/**)")).toEqual([ordinary, claude, claudeDs]);
      expect(configSet).not.toHaveBeenCalled();
    });

    it("keeps a stored rule that does nothing on this box, and still does not list it", async () => {
      const lib = await import("@/lib/coding-agent");
      const elsewhere = "Read(//opt/another-box/.claude/projects/app/**)";
      stored = [elsewhere, ordinary, claude];
      expect(await lib.removeAllowRule(ordinary)).toEqual([claude]);
      expect(stored).toEqual([elsewhere, claude]);
    });

    it("adding a rule keeps a stored rule that does nothing on this box", async () => {
      const lib = await import("@/lib/coding-agent");
      const elsewhere = "Read(//opt/another-box/.claude/projects/app/**)";
      stored = [elsewhere, claude];
      expect(await lib.addAllowRule(ordinary)).toEqual([claude, ordinary]);
      expect(stored).toEqual([elsewhere, claude, ordinary]);
    });

    it("adding a rule keeps one the list shows but this box denies today", async () => {
      const lib = await import("@/lib/coding-agent");
      const context = lib.allowRuleContext();
      const denied = context.denyRules
        .filter((rule) => rule.startsWith("Read(//"))
        .find((rule) => normalizeAllowRules([rule], lib.allowRuleHomeContext()).length && !normalizeAllowRules([rule], context).length);
      expect(denied).toBeDefined();
      stored = [denied!, claude];
      expect(await lib.addAllowRule(ordinary)).toEqual([denied, claude, ordinary]);
      expect(stored).toEqual([denied, claude, ordinary]);
      expect(await lib.getAllowRules(context)).toEqual([claude, ordinary]);
    });

    it("removes an entry stored with other spacing by the text the list shows", async () => {
      const lib = await import("@/lib/coding-agent");
      stored = [` ${claude.replace("(", "( ")} `, ordinary];
      expect(await lib.getAllowRules()).toEqual([claude, ordinary]);
      expect(await lib.removeAllowRule(claude)).toEqual([ordinary]);
      expect(stored).toEqual([ordinary]);
    });

    it("puts the same rules on a run's command line as before", async () => {
      // Not a changed behaviour: the pin that showing more never grants more.
      const lib = await import("@/lib/coding-agent");
      const forged = `Read(/${pathMod.join(home, ".ssh")}/**)`;
      const args = lib.buildRunArgs({ allowRules: [ordinary, claude, claudeDs] });
      stored = [forged, ordinary, claude, "Read(//opt/another-box/.claude/projects/app/**)", claudeDs];
      const allowRules = await lib.getAllowRules(lib.allowRuleContext());
      expect(allowRules).toEqual([ordinary, claude, claudeDs]);
      expect(lib.buildRunArgs({ allowRules })).toEqual(args);
    });
  });

  it("refuses to remove anything that is not text", async () => {
    const lib = await import("@/lib/coding-agent");
    await expect(lib.removeAllowRule(null)).rejects.toMatchObject({ code: "malformed" });
  });
});

describe("suggestAllowRule: what the run page offers", () => {
  it("offers the folder rule for a refusal an owner may answer", async () => {
    const lib = await import("@/lib/coding-agent");
    const target = pathMod.join(home, ".claude-ds", "projects", "app", "memory", "notes.md");
    const { rule, refusal } = lib.suggestAllowRule({ tool: "Read", target });
    expect(rule).toBe(`Read(/${pathMod.join(home, ".claude-ds", "projects", "app", "memory")}/**)`);
    expect(refusal).toBeNull();
  });

  it("offers no rule for a credential store, and says why", async () => {
    const lib = await import("@/lib/coding-agent");
    const { rule, refusal } = lib.suggestAllowRule({ tool: "Read", target: pathMod.join(home, ".ssh", "id_ed25519") });
    expect(rule).toBeNull();
    expect(refusal).toBe("protected");
  });

  it("offers nothing at all for a refused command", async () => {
    const lib = await import("@/lib/coding-agent");
    expect(lib.suggestAllowRule({ tool: "Bash", target: "pkill -f next-server" }))
      .toEqual({ rule: null, refusal: null });
  });

  it("offers no rule for a session's own tool-results spill: it would carry the session id and never match again", async () => {
    const lib = await import("@/lib/coding-agent");
    const target = pathMod.join(home, ".claude-ds", "projects", "app", "0f1e2d3c-4b5a-4978-8a9b-0c1d2e3f4a5b", "tool-results", "toolu_01.txt");
    expect(lib.suggestAllowRule({ tool: "Read", target })).toEqual({ rule: null, refusal: null });
  });
});
