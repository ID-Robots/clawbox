import fs from "fs";
import os from "os";
import path from "path";
import yaml from "js-yaml";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseAgentRole, type AgentRole, type AgentRoleNeeds } from "@/lib/agent-roles";
import {
  ROLE_MARKER_FILE,
  installRoleOnHermes,
  installedRoleHermesProfile,
  roleHermesConfig,
  uninstallRoleFromHermes,
} from "@/lib/agent-roles-hermes";

// The running dashboard (none unless a test says so) and its shared restart.
const { dashboardMainPid, bounceDashboard } = vi.hoisted(() => ({ dashboardMainPid: vi.fn(), bounceDashboard: vi.fn() }));
vi.mock("@/lib/hermes-dashboard-control", () => ({ hermesDashboardMainPid: dashboardMainPid }));
vi.mock("@/lib/hermes-bounce-claim", () => ({ bounceHermesDashboardShared: bounceDashboard }));

// An agent role on Hermes (TASK-3711, src/lib/agent-roles-hermes.ts): a
// profile of its own with the owner's config (plus gateway.standalone), the
// owner's keys and sign-ins linked, the role's persona and needs in SOUL.md,
// the skills it uses and the owner's enabled plugins linked, and a marker; the
// uninstall removes only a folder whose marker names the role, links as links.

function role(id = "inbox-triage"): AgentRole {
  const parsed = parseAgentRole({
    id,
    version: 3,
    name: "Inbox triage",
    tagline: "Sorts the inbox every morning.",
    description: "Labels, summarises and drafts.",
    icon: "inbox",
    persona: { name: "Ivy", instructions: "You are Ivy. Sort mail by urgency." },
    skills: [
      { hermes: "himalaya", why: "reads e-mail" },
      { hermes: "linear", why: "files tasks", optional: true },
      { openclaw: "gog", why: "calendar on OpenClaw" },
    ],
    connections: [{ id: "email", why: "the inbox itself" }],
    firstTask: "What came in overnight?",
  });
  if (!parsed.role) throw new Error(parsed.errors.join("; "));
  return parsed.role;
}

const NEEDS: AgentRoleNeeds = {
  skills: [
    { name: "himalaya", why: "reads e-mail", present: true, optional: false },
    { name: "linear", why: "files tasks", present: false, optional: true },
    { name: "gog", why: "calendar on OpenClaw", present: false, optional: false },
  ],
  connections: [{ id: "email", why: "the inbox itself", connected: true }],
};

const OWNER_CONFIG = {
  model: { default: "deepseek-v4-flash", provider: "clawai" },
  mcp_servers: { clawbox: { command: "node", args: ["mcp.js"] }, docs: { url: "https://docs.example/mcp" } },
  platform_toolsets: { cli: ["web", "terminal", "file"] },
  plugins: { enabled: ["clawbox_tools", "clawbox_staff_guard", "missing_plugin"], disabled: [] },
  gateway: { telegram: { enabled: true } },
  skills: { external_dirs: ["/opt/clawbox/config/hermes-skills"] },
};

let root: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-roles-hermes-"));
  fs.writeFileSync(path.join(root, "config.yaml"), yaml.dump(OWNER_CONFIG));
  fs.writeFileSync(path.join(root, ".env"), "OPENAI_API_KEY=placeholder-key\n");
  fs.writeFileSync(path.join(root, "auth.json"), "{}\n");
  fs.writeFileSync(path.join(root, "SOUL.md"), "the owner's assistant\n");
  for (const dir of ["skills/email/himalaya", "skills/productivity/linear", "skills/research/arxiv"]) {
    fs.mkdirSync(path.join(root, dir), { recursive: true });
    fs.writeFileSync(path.join(root, dir, "SKILL.md"), `---\nname: ${path.basename(dir)}\n---\n`);
  }
  for (const plugin of ["clawbox_tools", "clawbox_staff_guard", "disabled_one"]) {
    fs.mkdirSync(path.join(root, "plugins", plugin), { recursive: true });
    fs.writeFileSync(path.join(root, "plugins", plugin, "__init__.py"), "# plugin\n");
  }
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
  vi.restoreAllMocks();
});

const home = () => path.join(root, "profiles", "clawbox-role-inbox-triage");

describe("roleHermesConfig", () => {
  it("is the owner's config with gateway.standalone: the owner's tools and MCP servers kept", () => {
    const cfg = roleHermesConfig(OWNER_CONFIG);
    expect(cfg.gateway).toEqual({ telegram: { enabled: true }, standalone: true });
    expect(cfg.mcp_servers).toEqual(OWNER_CONFIG.mcp_servers);
    expect(cfg.platform_toolsets).toEqual(OWNER_CONFIG.platform_toolsets);
    expect(OWNER_CONFIG.gateway).toEqual({ telegram: { enabled: true } });
  });
});

describe("installRoleOnHermes", () => {
  it("makes the profile: config, links, persona with needs, skills and plugins, marker", async () => {
    const made = await installRoleOnHermes(role(), NEEDS, ["himalaya"], root);
    expect(made).toEqual({ profile: "clawbox-role-inbox-triage", home: home() });
    expect(fs.statSync(home()).mode & 0o777).toBe(0o700);

    const cfg = yaml.load(fs.readFileSync(path.join(home(), "config.yaml"), "utf-8")) as Record<string, unknown>;
    expect(cfg).toEqual({ ...OWNER_CONFIG, gateway: { telegram: { enabled: true }, standalone: true } });

    expect(fs.readlinkSync(path.join(home(), ".env"))).toBe(path.join(root, ".env"));
    expect(fs.readlinkSync(path.join(home(), "auth.json"))).toBe(path.join(root, "auth.json"));

    const soul = fs.readFileSync(path.join(home(), "SOUL.md"), "utf-8");
    expect(soul).toContain("Your name is Ivy");
    expect(soul).toContain("You are Ivy. Sort mail by urgency.");
    expect(soul).toContain("`linear` (optional): not installed");
    expect(soul).toContain("`gog`: not installed");
    expect(soul).toContain("Connected: email.");

    // Only the skills it uses AND the box has; linked, not copied.
    expect(fs.readdirSync(path.join(home(), "skills"))).toEqual(["himalaya"]);
    expect(fs.readlinkSync(path.join(home(), "skills", "himalaya"))).toBe(path.join(root, "skills", "email", "himalaya"));
    // The owner's enabled plugins that are there.
    expect(fs.readdirSync(path.join(home(), "plugins")).sort()).toEqual(["clawbox_staff_guard", "clawbox_tools"]);
    expect(fs.readlinkSync(path.join(home(), "plugins", "clawbox_tools"))).toBe(path.join(root, "plugins", "clawbox_tools"));

    expect(JSON.parse(fs.readFileSync(path.join(home(), ROLE_MARKER_FILE), "utf-8"))).toEqual({
      roleId: "inbox-triage",
      agentId: "clawbox-role-inbox-triage",
      version: 3,
      // What the uninstall tells a changed SOUL.md by.
      files: { "SOUL.md": expect.stringMatching(/^[0-9a-f]{64}$/) },
    });
    expect(await installedRoleHermesProfile("inbox-triage", root)).toEqual(made);
    // The owner's own files are untouched.
    expect(fs.readFileSync(path.join(root, "SOUL.md"), "utf-8")).toBe("the owner's assistant\n");
  });

  it("re-installing follows a change: a skill that became present is linked, one that went is unlinked", async () => {
    await installRoleOnHermes(role(), NEEDS, ["himalaya"], root);
    await installRoleOnHermes(role(), NEEDS, ["linear"], root);
    expect(fs.readdirSync(path.join(home(), "skills"))).toEqual(["linear"]);
    expect(fs.existsSync(path.join(root, "skills", "email", "himalaya", "SKILL.md"))).toBe(true);
  });

  it("links the owner's .env and auth.json also before they exist: a first sign-in made later reaches the role", async () => {
    for (const file of [".env", "auth.json"]) fs.rmSync(path.join(root, file));
    await installRoleOnHermes(role(), NEEDS, [], root);
    for (const file of [".env", "auth.json"]) {
      fs.writeFileSync(path.join(root, file), "made later");
      expect(fs.readFileSync(path.join(home(), file), "utf-8")).toBe("made later");
    }
  });

  it("re-installing keeps a real skill or plugin folder of the role's own, also where the owner has one of that name", async () => {
    await installRoleOnHermes(role(), NEEDS, [], root);
    fs.unlinkSync(path.join(home(), "plugins", "clawbox_tools"));
    for (const own of ["skills/himalaya", "plugins/clawbox_tools"]) {
      fs.mkdirSync(path.join(home(), own));
      fs.writeFileSync(path.join(home(), own, "own.md"), "the role's own");
    }
    await installRoleOnHermes(role(), NEEDS, ["himalaya"], root);
    for (const own of ["skills/himalaya", "plugins/clawbox_tools"]) {
      expect(fs.readFileSync(path.join(home(), own, "own.md"), "utf-8")).toBe("the role's own");
    }
  });

  it("fails rather than unlinking a working skill when the owner's skills cannot be read", async () => {
    await installRoleOnHermes(role(), NEEDS, ["himalaya"], root);
    const realReaddir = fs.promises.readdir.bind(fs.promises) as (...args: unknown[]) => Promise<never>;
    vi.spyOn(fs.promises, "readdir").mockImplementation((async (dir: unknown, ...rest: unknown[]) => {
      if (dir === path.join(root, "skills", "email")) throw Object.assign(new Error("EIO: i/o error, scandir"), { code: "EIO" });
      return realReaddir(dir, ...rest);
    }) as never);
    await expect(installRoleOnHermes(role(), NEEDS, ["himalaya"], root)).rejects.toThrow("EIO");
    vi.mocked(fs.promises.readdir).mockRestore();
    expect(fs.readdirSync(path.join(home(), "skills"))).toEqual(["himalaya"]);
  });

  it("links the folder the skill listing means when two have the same name (TASK-3935)", async () => {
    // Listed: the last folder of a name (src/lib/hermes-skills-server.ts), here the one made for this OS.
    fs.mkdirSync(path.join(root, "skills/apple/himalaya"), { recursive: true });
    fs.writeFileSync(path.join(root, "skills/apple/himalaya/SKILL.md"), "---\nname: himalaya\nplatforms: [macos]\n---\n");
    await installRoleOnHermes(role(), NEEDS, ["himalaya"], root);
    expect(fs.readlinkSync(path.join(home(), "skills", "himalaya"))).toBe(path.join(root, "skills/email/himalaya"));
  });

  it("fails rather than looking behind a skill folder that was swapped for a link while they were read (TASK-3935)", async () => {
    const elsewhere = path.join(root, "elsewhere");
    fs.mkdirSync(path.join(elsewhere, "himalaya"), { recursive: true });
    fs.writeFileSync(path.join(elsewhere, "himalaya", "SKILL.md"), "---\nname: himalaya\n---\n");
    const readdir = fs.promises.readdir.bind(fs.promises);
    let swapped = false;
    vi.spyOn(fs.promises, "readdir").mockImplementation((async (dir: fs.PathLike, options?: unknown) => {
      const entries = await readdir(dir, options as never);
      if (!swapped && String(dir) === path.join(root, "skills")) {
        swapped = true;
        fs.renameSync(path.join(root, "skills/email"), path.join(root, "email-was"));
        fs.symlinkSync(elsewhere, path.join(root, "skills/email"));
      }
      return entries;
    }) as typeof fs.promises.readdir);
    await expect(installRoleOnHermes(role(), NEEDS, ["himalaya"], root)).rejects.toThrow("is not a folder any more");
    expect(swapped).toBe(true);
    expect(fs.existsSync(path.join(home(), "skills", "himalaya"))).toBe(false);
  });

  it("says so in the log when a skill it was given has no folder to link", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await installRoleOnHermes(role(), NEEDS, ["himalaya", "no-such-skill"], root);
    expect(fs.readdirSync(path.join(home(), "skills"))).toEqual(["himalaya"]);
    expect(logged).toHaveBeenCalledWith(expect.stringContaining('no skill folder "no-such-skill"'));
  });

  it("never writes into a profile folder that is not this role's", async () => {
    fs.mkdirSync(home(), { recursive: true });
    fs.writeFileSync(path.join(home(), "config.yaml"), "mine: true\n");
    await expect(installRoleOnHermes(role(), NEEDS, [], root)).rejects.toThrow(/not made for this role/);
    expect(fs.readFileSync(path.join(home(), "config.yaml"), "utf-8")).toBe("mine: true\n");
  });

  it("claims a folder an install cut short before its marker left: empty, or only a marker write that never finished", async () => {
    fs.mkdirSync(home(), { recursive: true });
    await installRoleOnHermes(role(), NEEDS, [], root);
    expect(await installedRoleHermesProfile("inbox-triage", root)).not.toBeNull();

    fs.rmSync(home(), { recursive: true });
    fs.mkdirSync(home(), { recursive: true });
    fs.writeFileSync(path.join(home(), `${ROLE_MARKER_FILE}.tmp-123-abc`), "{");
    await installRoleOnHermes(role(), NEEDS, [], root);
    expect(await installedRoleHermesProfile("inbox-triage", root)).not.toBeNull();
  });
});

describe("uninstallRoleFromHermes", () => {
  it("removes the profile and its links, never what they point at", async () => {
    await installRoleOnHermes(role(), NEEDS, ["himalaya"], root);
    expect(await uninstallRoleFromHermes("inbox-triage", root)).toBe(true);
    expect(fs.existsSync(home())).toBe(false);
    expect(fs.readFileSync(path.join(root, ".env"), "utf-8")).toBe("OPENAI_API_KEY=placeholder-key\n");
    expect(fs.existsSync(path.join(root, "auth.json"))).toBe(true);
    expect(fs.existsSync(path.join(root, "skills", "email", "himalaya", "SKILL.md"))).toBe(true);
    expect(fs.existsSync(path.join(root, "plugins", "clawbox_tools", "__init__.py"))).toBe(true);
    expect(await installedRoleHermesProfile("inbox-triage", root)).toBeNull();
  });

  it("removes the marker last: a removal cut short keeps it, so the uninstall can be asked again", async () => {
    await installRoleOnHermes(role(), NEEDS, ["himalaya"], root);
    const realRm = fs.promises.rm.bind(fs.promises);
    const rm = vi.spyOn(fs.promises, "rm").mockImplementation(async (target, options) => {
      if (target === path.join(home(), "memories")) throw Object.assign(new Error("busy"), { code: "EBUSY" });
      return realRm(target, options);
    });
    await expect(uninstallRoleFromHermes("inbox-triage", root)).rejects.toThrow("busy");
    expect(await installedRoleHermesProfile("inbox-triage", root)).not.toBeNull();
    rm.mockRestore();
    expect(await uninstallRoleFromHermes("inbox-triage", root)).toBe(true);
    expect(fs.existsSync(home())).toBe(false);
  });

  it("finishes its own removal cut short between the marker and the folder: the empty folder left is removed", async () => {
    await installRoleOnHermes(role(), NEEDS, ["himalaya"], root);
    const realRm = fs.promises.rm.bind(fs.promises);
    const rm = vi.spyOn(fs.promises, "rm").mockImplementation(async (target, options) => {
      // The last removal takes the marker, and the process is gone before it takes the folder.
      if (target === home()) {
        await realRm(path.join(home(), ROLE_MARKER_FILE));
        throw Object.assign(new Error("killed"), { code: "EIO" });
      }
      return realRm(target, options);
    });
    await expect(uninstallRoleFromHermes("inbox-triage", root)).rejects.toThrow("killed");
    rm.mockRestore();
    // Unmarked now, and empty: nothing the marker's absence could be hiding.
    expect(fs.readdirSync(home())).toEqual([]);
    expect(await installedRoleHermesProfile("inbox-triage", root)).toBeNull();
    expect(await uninstallRoleFromHermes("inbox-triage", root)).toBe(true);
    expect(fs.existsSync(home())).toBe(false);
    // …and the role installs again afterwards.
    await installRoleOnHermes(role(), NEEDS, [], root);
    expect(await installedRoleHermesProfile("inbox-triage", root)).not.toBeNull();
  });

  it("never removes an unmarked folder that holds anything, or a link, or a file at the profile's path", async () => {
    fs.mkdirSync(home(), { recursive: true });
    fs.writeFileSync(path.join(home(), "state.db"), "someone's sessions");
    expect(await uninstallRoleFromHermes("inbox-triage", root)).toBe(false);
    expect(fs.readFileSync(path.join(home(), "state.db"), "utf-8")).toBe("someone's sessions");
    fs.rmSync(home(), { recursive: true });
    // An empty folder somewhere else, linked from the profile's path: the link is not followed.
    const elsewhere = path.join(root, "elsewhere");
    fs.mkdirSync(elsewhere);
    fs.symlinkSync(elsewhere, home());
    expect(await uninstallRoleFromHermes("inbox-triage", root)).toBe(false);
    expect(fs.existsSync(elsewhere)).toBe(true);
    fs.rmSync(home());
    fs.writeFileSync(home(), "not a folder");
    expect(await uninstallRoleFromHermes("inbox-triage", root)).toBe(false);
    expect(fs.readFileSync(home(), "utf-8")).toBe("not a folder");
  });

  it("leaves every other profile alone: a staff profile, another role, a folder without a marker", async () => {
    await installRoleOnHermes(role(), NEEDS, [], root);
    await installRoleOnHermes(role("travel-planner"), NEEDS, [], root);
    fs.mkdirSync(path.join(root, "profiles", "clawbox-staff-maria", "memories"), { recursive: true });
    await uninstallRoleFromHermes("inbox-triage", root);
    expect(fs.readdirSync(path.join(root, "profiles")).sort()).toEqual(["clawbox-role-travel-planner", "clawbox-staff-maria"]);

    // A folder named like a role but whose marker names another (or none) is not removed.
    const stray = path.join(root, "profiles", "clawbox-role-research");
    fs.mkdirSync(stray, { recursive: true });
    fs.writeFileSync(path.join(stray, ROLE_MARKER_FILE), JSON.stringify({ roleId: "other", agentId: "clawbox-role-other" }));
    expect(await uninstallRoleFromHermes("research", root)).toBe(false);
    expect(fs.existsSync(stray)).toBe(true);
    // Nothing at the role's path: gone already.
    expect(await uninstallRoleFromHermes("nothing-here", root)).toBe(true);
  });

  it("answers false and removes nothing when the role's marker is missing or unreadable", async () => {
    await installRoleOnHermes(role(), NEEDS, [], root);
    fs.writeFileSync(path.join(home(), ROLE_MARKER_FILE), "{ not json");
    expect(await uninstallRoleFromHermes("inbox-triage", root)).toBe(false);
    fs.rmSync(path.join(home(), ROLE_MARKER_FILE));
    expect(await uninstallRoleFromHermes("inbox-triage", root)).toBe(false);
    expect(fs.existsSync(path.join(home(), "SOUL.md"))).toBe(true);
  });

  it("answers true when nothing can be at the role's path (profiles is not a folder)", async () => {
    fs.rmSync(path.join(root, "profiles"), { recursive: true, force: true });
    fs.writeFileSync(path.join(root, "profiles"), "");
    expect(await uninstallRoleFromHermes("inbox-triage", root)).toBe(true);
  });

  // A dashboard that served the role keeps its state.db open; a reinstall's new
  // state.db is then refused ("replaced underneath") until it restarts.
  it.skipIf(!fs.existsSync("/proc/self/fd"))("restarts the dashboard once the files are gone when it held one, and removes what it writes back as it stops", async () => {
    await installRoleOnHermes(role(), NEEDS, [], root);
    fs.writeFileSync(path.join(home(), "state.db"), "");
    const fd = fs.openSync(path.join(home(), "state.db"), "r");
    dashboardMainPid.mockResolvedValue({ read: true, pid: process.pid });
    let atBounce: string[] | null = null;
    bounceDashboard.mockImplementation(async () => {
      atBounce = fs.readdirSync(home());
      // A turn stopped just before the uninstall: its session is saved as the dashboard goes down.
      fs.mkdirSync(path.join(home(), "sessions"));
      fs.writeFileSync(path.join(home(), "sessions", "interrupted.json"), "{}");
      return "restarted";
    });
    try {
      expect(await uninstallRoleFromHermes("inbox-triage", root)).toBe(true);
    } finally {
      fs.closeSync(fd);
    }
    expect(bounceDashboard).toHaveBeenCalledTimes(1);
    expect(atBounce).toEqual([ROLE_MARKER_FILE]);
    expect(fs.existsSync(home())).toBe(false);
    // …so the role installs again.
    await installRoleOnHermes(role(), NEEDS, [], root);
  });

  // A run cut short may have left the dashboard holding the files: the next one restarts it.
  it.skipIf(!fs.existsSync("/proc/self/fd"))("restarts the dashboard when it holds what a cut-short removal already deleted, finishing it or finding nothing left", async () => {
    await installRoleOnHermes(role(), NEEDS, [], root);
    fs.writeFileSync(path.join(home(), "state.db"), "");
    const fd = fs.openSync(path.join(home(), "state.db"), "r");
    dashboardMainPid.mockResolvedValue({ read: true, pid: process.pid });
    bounceDashboard.mockResolvedValue("restarted");
    try {
      // Killed between the marker and the folder: the empty folder is what is left.
      const realRm = fs.promises.rm.bind(fs.promises);
      const rm = vi.spyOn(fs.promises, "rm").mockImplementation(async (target, options) => {
        if (target === home()) {
          await realRm(path.join(home(), ROLE_MARKER_FILE));
          throw Object.assign(new Error("killed"), { code: "EIO" });
        }
        return realRm(target, options);
      });
      await expect(uninstallRoleFromHermes("inbox-triage", root)).rejects.toThrow("killed");
      rm.mockRestore();
      bounceDashboard.mockClear();
      expect(await uninstallRoleFromHermes("inbox-triage", root)).toBe(true);
      expect(bounceDashboard).toHaveBeenCalledTimes(1);
      expect(fs.existsSync(home())).toBe(false);
      // Killed after the folder went, before the restart: nothing is at the path, the dashboard still holds the file.
      bounceDashboard.mockClear();
      expect(await uninstallRoleFromHermes("inbox-triage", root)).toBe(true);
      expect(bounceDashboard).toHaveBeenCalledTimes(1);
    } finally {
      fs.closeSync(fd);
    }
    // Nothing held any more: nothing to restart.
    bounceDashboard.mockClear();
    expect(await uninstallRoleFromHermes("inbox-triage", root)).toBe(true);
    expect(bounceDashboard).not.toHaveBeenCalled();
  });

  it.skipIf(!fs.existsSync("/proc/self/fd")).each(["failed", "pending", "in_flight"])("is not finished while the restart is not confirmed (%s): the marker stays, and asked again it finishes", async (outcome) => {
    await installRoleOnHermes(role(), NEEDS, [], root);
    fs.writeFileSync(path.join(home(), "state.db"), "");
    const fd = fs.openSync(path.join(home(), "state.db"), "r");
    dashboardMainPid.mockResolvedValue({ read: true, pid: process.pid });
    bounceDashboard.mockReset().mockResolvedValueOnce(outcome).mockResolvedValue("restarted");
    try {
      await expect(uninstallRoleFromHermes("inbox-triage", root)).rejects.toMatchObject({ name: "RoleNotLiveError" });
      expect(fs.readdirSync(home())).toEqual([ROLE_MARKER_FILE]);
      expect(await uninstallRoleFromHermes("inbox-triage", root)).toBe(true);
    } finally {
      fs.closeSync(fd);
    }
    expect(bounceDashboard).toHaveBeenCalledTimes(2);
    expect(fs.existsSync(home())).toBe(false);
  });

  it("does not restart the dashboard when it holds nothing of the role, or there is none", async () => {
    await installRoleOnHermes(role(), NEEDS, [], root);
    dashboardMainPid.mockResolvedValue({ read: true, pid: process.pid });
    expect(await uninstallRoleFromHermes("inbox-triage", root)).toBe(true);
    await installRoleOnHermes(role(), NEEDS, [], root);
    dashboardMainPid.mockResolvedValue({ read: true, pid: null });
    expect(await uninstallRoleFromHermes("inbox-triage", root)).toBe(true);
    expect(bounceDashboard).not.toHaveBeenCalled();
  });
});
