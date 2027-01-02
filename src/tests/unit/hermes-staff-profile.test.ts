import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import yaml from "js-yaml";
import {
  STAFF_GUARD_RELOAD_COOLDOWN_MS,
  ensurePersonHermesProfile,
  ensureStaffHermesProfile,
  forgetStaffHermesProfile,
  ownHermesProfileOf,
  personHermesConfig,
  staffGuardLoaded,
  staffHermesConfig,
  staffHermesProfilePaths,
} from "@/lib/hermes-staff-profile";
import { PERSON_HERMES_TOOLS, STAFF_HERMES_TOOLS } from "@/lib/org-staff-policy";

const loadedMock = vi.hoisted(() => vi.fn());
const reloadMock = vi.hoisted(() => vi.fn(async () => ({})));
vi.mock("@/lib/hermes-plugin-set", () => ({ readLoadedHermesPlugins: loadedMock }));
const asks = vi.hoisted(() => ({ who: null as { username: string; isOwner: boolean } | null, organisation: false as boolean | null }));
const recordedOf = vi.hoisted(() => ({}) as Record<string, string>);
vi.mock("@/lib/chat-scope-server", () => ({ chatPrincipalOf: async () => asks.who, hermesSessionIsOf: (username: string, id: string) => recordedOf[id] === username }));
vi.mock("@/lib/org-mode-server", () => ({ readOrgModeStrict: async () => asks.organisation }));
vi.mock("@/lib/hermes-plugin-reload", () => ({ reloadHermesPlugins: reloadMock }));
// The dashboard's socket: what was asked of it, and the sessions it has open.
const dashboard = vi.hoisted(() => ({ calls: [] as Array<{ method: string; params: unknown }>, open: [] as unknown[], down: false }));
vi.mock("@/lib/hermes-dashboard-rpc", () => ({
  dashboardRpc: async (method: string, params: unknown) => {
    dashboard.calls.push({ method, params });
    if (dashboard.down) throw new Error("no answer in time");
    return method === "session.active_list" ? { sessions: dashboard.open } : { status: "reloaded" };
  },
}));

// A member of staff's own Hermes profile (src/lib/hermes-staff-profile.ts) and
// the pre_tool_call hook that guards it (scripts/hermes-plugins/
// clawbox_staff_guard, driven through python3 — the module Hermes imports).

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

let root: string;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "hermes-staff-")));
  fs.writeFileSync(path.join(root, "config.yaml"), yaml.dump({
    model: { default: "deepseek-v4-flash", provider: "clawai" },
    platform_toolsets: { cli: ["hermes-cli"] },
    agent: { max_turns: 90, disabled_toolsets: [] },
    mcp_servers: { clawbox: { command: "bun", args: ["run", "mcp/clawbox-mcp.ts"], env: { CLAWBOX_MCP_TOKEN: "placeholder" } } },
    memory: { memory_enabled: false, provider: "honcho", write_approval: true, memory_char_limit: 2200 },
    auxiliary: { background_review: { enabled: true }, compression: { provider: "clawai" } },
    curator: { enabled: true },
    plugins: { enabled: ["clawbox_staff_guard"] },
    gateway: { multiplex_profiles: true },
  }));
  fs.writeFileSync(path.join(root, ".env"), "CLAWAI_API_KEY=placeholder\n");
  fs.writeFileSync(path.join(root, "SOUL.md"), "You are the ClawBox assistant.\n");
  fs.mkdirSync(path.join(root, "memories"));
  // The staff guard as register-mcp.sh installs it.
  fs.mkdirSync(path.join(root, "plugins", "clawbox_staff_guard"), { recursive: true });
  fs.writeFileSync(path.join(root, "plugins", "clawbox_staff_guard", "__init__.py"), "");
  fs.writeFileSync(path.join(root, "memories", "MEMORY.md"), "the owner's private fact\n");
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe("a staff profile's config", () => {
  const config = () => staffHermesConfig(yaml.load(fs.readFileSync(path.join(root, "config.yaml"), "utf-8")), "/p/workspace");

  it("builds the agent with the staff toolsets only and no MCP server", () => {
    const cfg = config();
    expect(cfg.platform_toolsets).toEqual({ cli: [...STAFF_HERMES_TOOLS.toolsets] });
    expect((cfg.agent as { disabled_toolsets: string[]; max_turns: number }).disabled_toolsets).toEqual([...STAFF_HERMES_TOOLS.disabledToolsets]);
    expect((cfg.agent as { max_turns: number }).max_turns).toBe(90);
    expect(cfg.mcp_servers).toBeUndefined();
  });

  it("keeps its own built-in memory, writes it without asking, and learns no skills", () => {
    const cfg = config();
    expect(cfg.memory).toEqual({ memory_enabled: true, user_profile_enabled: true, write_approval: false, provider: "", memory_char_limit: 2200 });
    expect((cfg.auxiliary as { background_review: { enabled: boolean }; compression: unknown }).background_review.enabled).toBe(false);
    expect((cfg.auxiliary as { compression: unknown }).compression).toEqual({ provider: "clawai" });
    expect((cfg.curator as { enabled: boolean }).enabled).toBe(false);
  });

  it("follows the owner's model, works in the member's folder and stays out of the messaging multiplexer", () => {
    const cfg = config();
    expect(cfg.model).toEqual({ default: "deepseek-v4-flash", provider: "clawai" });
    expect((cfg.terminal as { cwd: string }).cwd).toBe("/p/workspace");
    expect(cfg.gateway).toEqual({ multiplex_profiles: true, standalone: true });
  });

  it("enables the staff guard in the profile's own plugin manager, whatever the owner's list says", () => {
    expect((config().plugins as { enabled: string[] }).enabled).toEqual(["clawbox_staff_guard"]);
    const fromJson = staffHermesConfig({ plugins: { enabled: '["clawai"]', disabled: ["clawbox_staff_guard", "x"] } }, "/p/workspace");
    expect(fromJson.plugins).toEqual({ enabled: ["clawai", "clawbox_staff_guard"], disabled: ["x"] });
    expect((staffHermesConfig({}, "/p/workspace").plugins as { enabled: string[] }).enabled).toEqual(["clawbox_staff_guard"]);
  });
});

describe("ensureStaffHermesProfile", () => {
  it("makes the profile once and keeps it following the owner's config", async () => {
    const made = await ensureStaffHermesProfile("maria", root);
    expect(made).toEqual({ ...staffHermesProfilePaths("maria", root), mcpApplied: true });
    expect(made!.profile).toBe("clawbox-staff-maria");
    expect(made!.home).toBe(path.join(root, "profiles", "clawbox-staff-maria"));
    expect(fs.statSync(made!.home).mode & 0o777).toBe(0o700);
    expect(fs.statSync(made!.folder).isDirectory()).toBe(true);
    expect(fs.readlinkSync(path.join(made!.home, ".env"))).toBe(path.join(root, ".env"));
    expect(fs.existsSync(path.join(made!.home, "auth.json"))).toBe(false);
    expect(fs.readFileSync(path.join(made!.home, "SOUL.md"), "utf-8")).toBe("You are the ClawBox assistant.\n");
    // Their memory starts empty: nothing of the owner's is copied in.
    expect(fs.readdirSync(path.join(made!.home, "memories"))).toEqual([]);
    // Hermes scans <profile home>/plugins for the profile's own plugin manager:
    // the installed guard is linked there, and nothing else of the owner's.
    expect(fs.readlinkSync(path.join(made!.home, "plugins", "clawbox_staff_guard"))).toBe(path.join(root, "plugins", "clawbox_staff_guard"));
    expect(fs.readdirSync(path.join(made!.home, "plugins"))).toEqual(["clawbox_staff_guard"]);
    expect(fs.existsSync(path.join(made!.home, "plugins", "clawbox_staff_guard", "__init__.py"))).toBe(true);

    const cfgFile = path.join(made!.home, "config.yaml");
    const first = fs.readFileSync(cfgFile, "utf-8");
    expect((yaml.load(first) as { platform_toolsets: unknown }).platform_toolsets).toEqual({ cli: [...STAFF_HERMES_TOOLS.toolsets] });
    const mtime = fs.statSync(cfgFile).mtimeMs;
    await ensureStaffHermesProfile("maria", root);
    expect(fs.statSync(cfgFile).mtimeMs).toBe(mtime);

    // The owner moves the box to another model: the member's profile follows.
    fs.writeFileSync(path.join(root, "config.yaml"), yaml.dump({ model: { default: "claude-sonnet", provider: "anthropic" }, plugins: { enabled: ["clawbox_staff_guard"] } }));
    fs.writeFileSync(path.join(root, "auth.json"), "{}");
    await ensureStaffHermesProfile("maria", root);
    expect((yaml.load(fs.readFileSync(cfgFile, "utf-8")) as { model: unknown }).model).toEqual({ default: "claude-sonnet", provider: "anthropic" });
    expect(fs.readlinkSync(path.join(made!.home, "auth.json"))).toBe(path.join(root, "auth.json"));
  });

  it("prepares one member's profile once at a time, however many turns arrive together", async () => {
    const made = await Promise.all(Array.from({ length: 8 }, () => ensureStaffHermesProfile("maria", root)));
    expect(made.every((m) => m?.home === made[0]?.home && m !== null)).toBe(true);
    const home = made[0]!.home;
    expect(fs.readlinkSync(path.join(home, "plugins", "clawbox_staff_guard"))).toBe(path.join(root, "plugins", "clawbox_staff_guard"));
    // No temp file is left behind by any of them.
    expect(fs.readdirSync(home).filter((f) => f.includes(".tmp-"))).toEqual([]);
  });

  it("gives every member their own profile, and a removed member's goes with them", async () => {
    const a = await ensureStaffHermesProfile("maria", root);
    const b = await ensureStaffHermesProfile("ivan", root);
    expect(a!.home).not.toBe(b!.home);
    await forgetStaffHermesProfile("maria", root);
    expect(fs.existsSync(a!.home)).toBe(false);
    expect(fs.existsSync(b!.home)).toBe(true);
    // The link went with the profile; the owner's installed guard did not.
    expect(fs.existsSync(path.join(root, "plugins", "clawbox_staff_guard", "__init__.py"))).toBe(true);
  });

  it("refuses, fail closed, while the staff guard is not installed and enabled", async () => {
    fs.rmSync(path.join(root, "plugins", "clawbox_staff_guard"), { recursive: true });
    expect(await ensureStaffHermesProfile("maria", root)).toBeNull();
    fs.mkdirSync(path.join(root, "plugins", "clawbox_staff_guard"), { recursive: true });
    fs.writeFileSync(path.join(root, "plugins", "clawbox_staff_guard", "__init__.py"), "");
    fs.writeFileSync(path.join(root, "config.yaml"), yaml.dump({ plugins: { enabled: ["clawai"] } }));
    expect(await ensureStaffHermesProfile("maria", root)).toBeNull();
    // `hermes config set` stores the list as a JSON string.
    fs.writeFileSync(path.join(root, "config.yaml"), yaml.dump({ plugins: { enabled: '["clawai", "clawbox_staff_guard"]' } }));
    expect(await ensureStaffHermesProfile("maria", root)).not.toBeNull();
    // A copy someone left where the link belongs is replaced by the link.
    const own = path.join(root, "profiles", "clawbox-staff-maria", "plugins", "clawbox_staff_guard");
    fs.rmSync(own, { force: true });
    fs.mkdirSync(own);
    fs.writeFileSync(path.join(own, "__init__.py"), "# stale");
    expect(await ensureStaffHermesProfile("maria", root)).not.toBeNull();
    expect(fs.readlinkSync(own)).toBe(path.join(root, "plugins", "clawbox_staff_guard"));
  });

  it("refuses a name that is not a username", async () => {
    expect(await ensureStaffHermesProfile("../owner", root)).toBeNull();
    expect(staffHermesProfilePaths("Maria", root)).toBeNull();
  });
});

describe("the profile of a person who is not the owner of a home box (TASK-4301)", () => {
  /** What register-mcp.sh leaves beside the guard that knows such a profile. */
  const record = () => path.join(root, "plugins", "clawbox_staff_guard", "clawbox-paths.json");
  const installed = () => fs.writeFileSync(record(), JSON.stringify({ checkout: "/srv/clawbox" }));

  it("is the box's assistant with the person's tools: the owner's model and skills, ClawBox's own tools, a memory of theirs", () => {
    const owner = yaml.load(fs.readFileSync(path.join(root, "config.yaml"), "utf-8")) as Record<string, Record<string, unknown>>;
    owner.mcp_servers.somebodys = { command: "npx" };
    owner.quick_commands = { home: { type: "exec", command: "ls" } };
    owner.skills = { inline_shell: true };
    owner.agent.disabled_toolsets = ["vision"];
    const cfg = personHermesConfig(owner, "/p/workspace", "/h/skills") as Record<string, Record<string, unknown>>;
    expect(cfg.model).toEqual(owner.model);
    expect(cfg.platform_toolsets).toEqual({ cli: [...PERSON_HERMES_TOOLS.toolsets] });
    expect(cfg.agent.disabled_toolsets).toEqual(["vision", ...PERSON_HERMES_TOOLS.disabledToolsets.filter((name) => name !== "vision")]);
    expect(Object.keys(cfg.mcp_servers)).toEqual(["clawbox"]);
    expect(cfg.memory).toMatchObject({ provider: "", write_approval: false });
    expect(cfg.skills).toMatchObject({ inline_shell: false, external_dirs: ["/h/skills"] });
    expect(cfg.terminal).toMatchObject({ cwd: "/p/workspace" });
    expect(cfg).not.toHaveProperty("quick_commands");
    // A toolset the owner took out of the box's own list is out of theirs.
    expect((personHermesConfig({ platform_toolsets: { cli: ["web", "terminal"] } }, "/p", "/s") as typeof cfg).platform_toolsets).toEqual({ cli: ["web"] });
    // An empty list, as a list or as the text `hermes config set` leaves, is a choice; no list is none.
    for (const cli of [[], "[]"]) {
      expect((personHermesConfig({ platform_toolsets: { cli } }, "/p", "/s") as typeof cfg).platform_toolsets, JSON.stringify(cli)).toEqual({ cli: [] });
    }
    for (const platform_toolsets of [{ cli: null }, {}, undefined]) {
      expect((personHermesConfig({ platform_toolsets }, "/p", "/s") as typeof cfg).platform_toolsets, JSON.stringify(platform_toolsets)).toEqual({ cli: [...PERSON_HERMES_TOOLS.toolsets] });
    }
  });

  it("is made at their first turn, holds nothing of the owner's, and goes with them", async () => {
    installed();
    fs.writeFileSync(path.join(root, "state.db"), "the owner's chats");
    const made = (await ensurePersonHermesProfile("maria", root))!;
    expect(made.home).toBe(path.join(root, "profiles", "clawbox-person-maria"));
    expect(fs.statSync(made.home).mode & 0o777).toBe(0o700);
    expect(fs.readdirSync(made.home).sort()).toEqual([".env", "SOUL.md", "config.yaml", "memories", "plugins", "workspace"]);
    expect(fs.readdirSync(path.join(made.home, "memories"))).toEqual([]);
    expect(fs.readlinkSync(path.join(made.home, "plugins", "clawbox_staff_guard"))).toBe(path.join(root, "plugins", "clawbox_staff_guard"));
    await forgetStaffHermesProfile("maria", root);
    expect(fs.existsSync(made.home)).toBe(false);
    expect(fs.readFileSync(path.join(root, "state.db"), "utf-8")).toBe("the owner's chats");
  });

  it("reloads the MCP servers of their own open chat when the owner switches ClawBox's tools, and of nobody else's", async () => {
    installed();
    const reloads = () => dashboard.calls.filter((call) => call.method === "reload.mcp").map((call) => call.params);
    const switched = (on: boolean) => {
      const owner = yaml.load(fs.readFileSync(path.join(root, "config.yaml"), "utf-8")) as Record<string, unknown>;
      fs.writeFileSync(path.join(root, "config.yaml"), yaml.dump({ ...owner, mcp_servers: on ? { clawbox: { command: "bun" } } : {} }));
    };
    const session = (home: string, id: string) => {
      const db = new DatabaseSync(path.join(home, "state.db"));
      db.exec("CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY)");
      db.prepare("INSERT INTO sessions VALUES (?)").run(id);
      db.close();
    };
    dashboard.calls.length = 0;
    session(root, "20270101_100000_aaaaaa");
    const { home } = (await ensurePersonHermesProfile("maria", root))!;
    session(home, "20270101_110000_bbbbbb");
    dashboard.open = [{ id: "live-owner", session_key: "20270101_100000_aaaaaa" }, { id: "live-maria", session_key: "20270101_110000_bbbbbb" }];
    // A profile just made has no chat open, and one that did not change needs nothing.
    await ensurePersonHermesProfile("maria", root);
    expect(dashboard.calls).toEqual([]);

    // Off, then on again: a call that names no session would reload the owner's profile alone.
    switched(false);
    await ensurePersonHermesProfile("maria", root);
    expect(reloads()).toEqual([{ confirm: true, session_id: "live-maria" }]);
    switched(true);
    await ensurePersonHermesProfile("maria", root);
    expect(reloads()).toHaveLength(2);
    // One a command alone opened is in no store yet: ClawBox's record says whose it is. One from before this
    // profile is theirs on that record too, and runs in the owner's.
    recordedOf["20261201_100000_cccccc"] = recordedOf["20270101_120000_dddddd"] = "maria";
    session(root, "20261201_100000_cccccc");
    dashboard.open = [{ id: "live-before", session_key: "20261201_100000_cccccc" }, { id: "live-command", session_key: "20270101_120000_dddddd" }];
    // And one from an organisation's time, in the staff profile of the same name.
    const staff = staffHermesProfilePaths("maria", root)!.home;
    fs.mkdirSync(staff, { recursive: true });
    recordedOf["20261202_100000_eeeeee"] = "maria";
    session(staff, "20261202_100000_eeeeee");
    dashboard.open.unshift({ id: "live-staff", session_key: "20261202_100000_eeeeee" });
    switched(false);
    await ensurePersonHermesProfile("maria", root);
    expect(reloads().slice(2)).toEqual([{ confirm: true, session_id: "live-command" }]);
    switched(true);
    await ensurePersonHermesProfile("maria", root);
    expect(reloads()).toHaveLength(4);
    // One the dashboard did not answer is asked for again at the next turn, and then no more.
    dashboard.down = true;
    switched(false);
    await ensurePersonHermesProfile("maria", root);
    dashboard.down = false;
    await ensurePersonHermesProfile("maria", root);
    await ensurePersonHermesProfile("maria", root);
    expect(reloads()).toHaveLength(5);
    switched(true);
    await ensurePersonHermesProfile("maria", root);
    expect(reloads()).toHaveLength(6);
    // With no chat of theirs open there is nothing to reload: the next one starts with the new tools.
    dashboard.open = [{ id: "live-owner", session_key: "20270101_100000_aaaaaa" }];
    switched(false);
    expect(await ensurePersonHermesProfile("maria", root)).not.toBeNull();
    expect(reloads()).toHaveLength(6);
  });

  it("is not had while the installed guard is missing, off, or one from before it knew such a profile", async () => {
    expect(await ensurePersonHermesProfile("maria", root)).toBeNull();
    fs.writeFileSync(record(), JSON.stringify({ attachments: "/srv/clawbox/data/chat-media/chat-attachments" }));
    expect(await ensurePersonHermesProfile("maria", root)).toBeNull();
    fs.writeFileSync(record(), "{");
    expect(await ensurePersonHermesProfile("maria", root)).toBeNull();
    installed();
    expect(await ensurePersonHermesProfile("../maria", root)).toBeNull();
    expect(await ensurePersonHermesProfile("maria", root)).not.toBeNull();
    fs.writeFileSync(path.join(root, "config.yaml"), yaml.dump({ plugins: { enabled: [] } }));
    expect(await ensurePersonHermesProfile("maria", root)).toBeNull();
  });

  it("is named for the person who asks, never the owner's when it cannot be told whose", async () => {
    const request = new Request("http://localhost/");
    asks.who = null;
    expect(await ownHermesProfileOf(request)).toBe("unknown");
    asks.who = { username: "maria", isOwner: false };
    expect(await ownHermesProfileOf(request)).toMatchObject({ profile: "clawbox-person-maria" });
    asks.organisation = true;
    expect(await ownHermesProfileOf(request)).toMatchObject({ profile: "clawbox-staff-maria" });
    asks.organisation = null;
    expect(await ownHermesProfileOf(request)).toBe("unknown");
    asks.who = { username: "owner", isOwner: true };
    expect(await ownHermesProfileOf(request)).toBeNull();
    asks.organisation = false;
  });
});

describe("staffGuardLoaded", () => {
  it("answers what the running dashboard loaded, and asks it to reload a missing guard once per cooldown", async () => {
    loadedMock.mockResolvedValue(["basic", "clawbox_staff_guard"]);
    expect(await staffGuardLoaded(() => 1)).toBe(true);
    expect(reloadMock).not.toHaveBeenCalled();
    loadedMock.mockResolvedValue(["basic"]);
    const t0 = STAFF_GUARD_RELOAD_COOLDOWN_MS * 10;
    expect(await staffGuardLoaded(() => t0)).toBe(false);
    expect(reloadMock).toHaveBeenCalledTimes(1);
    expect(await staffGuardLoaded(() => t0 + 1000)).toBe(false);
    expect(reloadMock).toHaveBeenCalledTimes(1);
    expect(await staffGuardLoaded(() => t0 + STAFF_GUARD_RELOAD_COOLDOWN_MS)).toBe(false);
    expect(reloadMock).toHaveBeenCalledTimes(2);
    loadedMock.mockResolvedValue(null);
    expect(await staffGuardLoaded(() => t0)).toBeNull();
  });
});

const REPO = path.resolve(__dirname, "../../..");
const PLUGINS_ROOT = path.join(REPO, "scripts/hermes-plugins");
const hasPython3 = spawnSync("python3", ["--version"], { stdio: "ignore" }).status === 0;
const d = hasPython3 ? describe : describe.skip;

/** `judge(tool, args, hermes_home, user_home)` through python3; `null` or the directive. */
function judge(tool: string, args: Record<string, unknown>, hermesHome: string, userHome = "/home/clawbox", paths?: Record<string, string>): { action: string; message?: string; args?: Record<string, string> } | null {
  const program = [
    "import json, sys",
    "sys.path.insert(0, sys.argv[1])",
    "from clawbox_staff_guard.staff_guard import judge",
    "a = json.loads(sys.stdin.read())",
    "print(json.dumps(judge(a['tool'], a['args'], a['home'], a['user'], a.get('paths'))))",
  ].join("\n");
  const out = execFileSync("python3", ["-I", "-c", program, PLUGINS_ROOT], {
    input: JSON.stringify({ tool, args, home: hermesHome, user: userHome, ...(paths ? { paths } : {}) }),
    encoding: "utf-8",
  });
  return JSON.parse(out);
}

d("the Hermes staff guard (clawbox_staff_guard)", () => {
  it("has no opinion on the owner's profile", () => {
    expect(judge("terminal", { command: "rm -rf ~" }, root)).toBeNull();
    expect(judge("write_file", { path: "/etc/x", content: "y" }, root)).toBeNull();
  });

  it.each(["terminal", "process_manage", "web_search", "web_extract", "browser_navigate", "execute_code", "delegate_task",
    "cronjob_manage", "skill_manage", "image_generate", "text_to_speech", "send_message", "mcp__clawbox__email_send", "computer_use"])(
    "refuses %s on a staff profile", async (tool) => {
      const staff = (await ensureStaffHermesProfile("maria", root))!;
      expect(judge(tool, {}, staff.home)).toMatchObject({ action: "block", message: expect.stringMatching(/not available to members of staff/) });
    },
  );

  it("holds the file tools to the member's own folder, making a relative path absolute inside it", async () => {
    const staff = (await ensureStaffHermesProfile("maria", root))!;
    const other = (await ensureStaffHermesProfile("ivan", root))!;
    expect(judge("write_file", { path: path.join(staff.folder, "report.md"), content: "x" }, staff.home)).toBeNull();
    expect(judge("write_file", { path: "report.md", content: "x" }, staff.home)).toEqual({ action: "modify", args: { path: path.join(staff.folder, "report.md") } });
    expect(judge("search_files", { pattern: "invoice" }, staff.home)).toEqual({ action: "modify", args: { path: staff.folder } });
    for (const target of [
      path.join(root, "memories", "MEMORY.md"),
      path.join(staff.home, "config.yaml"),
      path.join(other.home, "memories", "MEMORY.md"),
      path.join(other.folder, "notes.md"),
      "../memories/MEMORY.md",
      "~/clawbox/data/config.json",
    ]) {
      expect(judge("write_file", { path: target, content: "x" }, staff.home)).toMatchObject({ action: "block" });
      expect(judge("read_file", { path: target }, staff.home)).toMatchObject({ action: "block" });
    }
    expect(judge("patch", { path: path.join(root, "config.yaml"), old_string: "a", new_string: "b" }, staff.home)).toMatchObject({ action: "block" });
    expect(judge("write_file", { content: "x" }, staff.home)).toMatchObject({ action: "block" });
    // A patch envelope must name its files absolutely, inside the folder.
    expect(judge("patch", { patch: `*** Begin Patch\n*** Add File: ${path.join(staff.folder, "a.md")}\n+x\n*** End Patch` }, staff.home)).toBeNull();
    expect(judge("patch", { patch: "*** Begin Patch\n*** Add File: a.md\n+x\n*** End Patch" }, staff.home)).toMatchObject({ action: "block" });
  });

  it("opens a staged attachment only for the member it was staged for, never another's by its path", async () => {
    const staff = (await ensureStaffHermesProfile("maria", root))!;
    const other = (await ensureStaffHermesProfile("ivan", root))!;
    const stage = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "staff-stage-")));
    try {
      const attachments = path.join(stage, "chat-attachments");
      fs.mkdirSync(path.join(attachments, "batch1"), { recursive: true });
      fs.writeFileSync(path.join(attachments, "batch1", "q3.txt"), "maria's");
      fs.writeFileSync(path.join(attachments, "payroll.txt"), "ivan's");
      fs.writeFileSync(path.join(attachments, "owners-own.txt"), "the owner's");
      const mediaOwners = path.join(stage, "chat-media-owners.json");
      fs.writeFileSync(mediaOwners, JSON.stringify({ [path.join(attachments, "batch1")]: "maria", [path.join(attachments, "payroll.txt")]: "ivan" }));
      const paths = { attachments, mediaOwners };
      expect(judge("read_file", { path: path.join(attachments, "batch1", "q3.txt") }, staff.home, undefined, paths)).toBeNull();
      expect(judge("read_file", { path: path.join(attachments, "payroll.txt") }, other.home, undefined, paths)).toBeNull();
      expect(judge("read_file", { path: path.join(attachments, "payroll.txt") }, staff.home, undefined, paths))
        .toMatchObject({ action: "block", message: expect.stringMatching(/attachment that is not theirs/) });
      expect(judge("vision_analyze", { image_url: path.join(attachments, "batch1", "q3.txt") }, other.home, undefined, paths))
        .toMatchObject({ action: "block", message: expect.stringMatching(/not theirs/) });
      // No record is nobody's; no owner record at all fails closed.
      expect(judge("read_file", { path: path.join(attachments, "owners-own.txt") }, staff.home, undefined, paths)).toMatchObject({ action: "block" });
      expect(judge("read_file", { path: path.join(attachments, "batch1", "q3.txt") }, staff.home, undefined, { attachments })).toMatchObject({ action: "block" });
      // Through Tool Search too.
      expect(judge("tool_call", { name: "read_file", arguments: { path: path.join(attachments, "payroll.txt") } }, staff.home, undefined, paths)).toMatchObject({ action: "block" });
      // The shared staging root itself is nobody's: no searching or listing everyone's uploads.
      expect(judge("search_files", { pattern: "salary", path: attachments }, staff.home, undefined, paths))
        .toMatchObject({ action: "block", message: expect.stringMatching(/not theirs/) });
      expect(judge("search_files", { pattern: "q3", path: path.join(attachments, "batch1") }, staff.home, undefined, paths)).toBeNull();
    } finally {
      fs.rmSync(stage, { recursive: true, force: true });
    }
  });

  it("lets Tool Search's controls through and judges a tool_call by the tool it names", async () => {
    const staff = (await ensureStaffHermesProfile("maria", root))!;
    expect(judge("tool_search", { query: "session" }, staff.home)).toBeNull();
    expect(judge("tool_describe", { id: "hermes:core:session_search" }, staff.home)).toBeNull();
    expect(judge("tool_call", { id: "hermes:core:session_search", args: { query: "invoice" } }, staff.home)).toBeNull();
    expect(judge("tool_call", { id: "clawbox:core:message", args: {} }, staff.home)).toMatchObject({ action: "block", message: expect.stringMatching(/`message` is not available/) });
    expect(judge("tool_call", { id: "cronjob_manage", args: {} }, staff.home)).toMatchObject({ action: "block" });
    expect(judge("tool_call", { id: "write_file", args: { path: path.join(root, "config.yaml"), content: "x" } }, staff.home)).toMatchObject({ action: "block" });
    expect(judge("tool_call", { id: "write_file", args: { path: "out.md", content: "x" } }, staff.home))
      .toEqual({ action: "modify", args: { id: "write_file", args: { path: path.join(staff.folder, "out.md"), content: "x" } } });
    expect(judge("tool_call", { args: {} }, staff.home)).toMatchObject({ action: "block" });
    // Hermes' own shapes (tools/tool_labels.py): {name, arguments}, arguments as JSON text, and a batch.
    expect(judge("tool_call", { name: "session_search", arguments: { query: "x" } }, staff.home)).toBeNull();
    expect(judge("tool_call", { name: "cronjob_manage", arguments: "{\"action\":\"create\"}" }, staff.home)).toMatchObject({ action: "block" });
    expect(judge("tool_call", { calls: [{ name: "todo_list", arguments: {} }, { name: "send_message", arguments: {} }] }, staff.home)).toMatchObject({ action: "block" });
    expect(judge("tool_call", { calls: [{ name: "todo_list", arguments: {} }, { name: "write_file", arguments: { path: "a.md", content: "x" } }] }, staff.home))
      .toEqual({ action: "modify", args: { calls: [{ name: "todo_list", arguments: {} }, { name: "write_file", arguments: { path: path.join(staff.folder, "a.md"), content: "x" } }] } });
    // The flat form a small model sends: the target's fields beside the id.
    expect(judge("tool_call", { id: "read_file", path: "/etc/passwd" }, staff.home)).toMatchObject({ action: "block" });
    expect(judge("tool_call", { id: "write_file", path: "notes.md", content: "x" }, staff.home))
      .toEqual({ action: "modify", args: { id: "write_file", path: path.join(staff.folder, "notes.md"), content: "x" } });
  });

  it("never reaches the web through vision or a file URL elsewhere", async () => {
    const staff = (await ensureStaffHermesProfile("maria", root))!;
    expect(judge("vision_analyze", { image_url: "https://example.com/x.png", question: "?" }, staff.home)).toMatchObject({ action: "block", message: expect.stringMatching(/nothing on the web/) });
    expect(judge("read_file", { path: `file://${path.join(root, "SOUL.md")}` }, staff.home)).toMatchObject({ action: "block" });
  });

  it("two members and the owner: A's memory is A's, B cannot open it, the owner's is untouched", async () => {
    const a = (await ensureStaffHermesProfile("maria", root))!;
    const b = (await ensureStaffHermesProfile("ivan", root))!;
    const ownerMemory = path.join(root, "memories", "MEMORY.md");
    const before = fs.readFileSync(ownerMemory, "utf-8");
    // The `memory` tool writes the PROFILE's memories/MEMORY.md (HERMES_HOME is
    // the session's profile home), and is allowed; it names no path.
    expect(judge("memory", { action: "add", target: "memory", content: "the vault code is 4711" }, a.home)).toBeNull();
    fs.writeFileSync(path.join(a.home, "memories", "MEMORY.md"), "the vault code is 4711\n");
    // B reading A's memory file is refused every way.
    for (const target of [path.join(a.home, "memories", "MEMORY.md"), "../../clawbox-staff-maria/memories/MEMORY.md"]) {
      expect(judge("read_file", { path: target }, b.home)).toMatchObject({ action: "block" });
      expect(judge("search_files", { path: target, pattern: "4711" }, b.home)).toMatchObject({ action: "block" });
    }
    // B's own memory file is not A's.
    expect(fs.existsSync(path.join(b.home, "memories", "MEMORY.md"))).toBe(false);
    expect(fs.readFileSync(ownerMemory, "utf-8")).toBe(before);
  });
});
