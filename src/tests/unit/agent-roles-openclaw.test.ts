import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseAgentRole, type AgentRole, type AgentRoleNeeds } from "@/lib/agent-roles";

// An agent role on OpenClaw (TASK-3711, src/lib/agent-roles-openclaw.ts): one
// more agent in the roster, the owner's agent pinned when the roster did not
// name it, the workspace seeded first; the uninstall takes exactly the role's
// agent away — the owner's agent, staff agents and other roles stay as they are.

/** The box's openclaw.json as the fake gateway holds it, and what was asked of it. */
const state = vi.hoisted(() => ({
  home: "",
  config: {} as Record<string, unknown>,
  batches: [] as Array<Array<readonly string[]>>,
  unsets: [] as string[],
  rpc: [] as Array<[string, unknown]>,
  gatewayDown: false,
  /** The ids an agents.delete left a tombstone for (OpenClaw 2026.12.6). */
  tombstones: new Set<string>(),
  /** The config as agents.create found it. */
  configAtCreate: null as Record<string, unknown> | null,
  /** agents.create/delete save the change, then answer UNAVAILABLE applied-restart-required. */
  restartRequired: false,
  /** ...and when false here, they answer UNAVAILABLE without saving anything. */
  restartRequiredSaves: true,
  restarts: 0,
  /** The restart is refused (a masked unit), or the gateway does not answer again after it. */
  restartRefused: false,
  gatewayStaysDown: false,
  /** The device store. */
  store: {} as Record<string, unknown>,
  /** What the restart found done: the config batches written, the role's folders still there. */
  atRestart: null as { batches: number; workspace: boolean; agentDir: boolean } | null,
  /** runOpenclawConfigSetBatch fails. */
  failBatch: false,
  /** agents.create on a legacy list-shaped config appends to agents.list (else it writes agents.entries). */
  createAppendsToList: false,
}));

vi.mock("@/lib/gateway-hot-apply", () => ({
  restartGatewayAnsweringEarly: async () => {
    state.restarts += 1;
    state.atRestart = {
      batches: state.batches.length,
      workspace: fs.existsSync(path.join(state.home, "roles", "research")),
      agentDir: fs.existsSync(path.join(state.home, "agents", "clawbox-role-research")),
    };
    if (state.restartRefused) throw new Error("systemctl: the unit is masked");
    // A restart that came back applied the saved roster: the core answers as usual again.
    if (!state.gatewayStaysDown) state.restartRequired = false;
    return { back: Promise.resolve(!state.gatewayStaysDown) };
  },
}));
vi.mock("@/lib/config-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/config-store")>()),
  get: async (key: string) => structuredClone(state.store[key]),
  set: async (key: string, value: unknown) => {
    state.store[key] = structuredClone(value);
  },
}));

/** Apply one config path write the way the gateway's merge patch would. */
function applyPath(config: Record<string, unknown>, configPath: string, value: unknown): void {
  const segments = configPath.match(/[^.[\]"]+/g)!;
  let node = config;
  for (const seg of segments.slice(0, -1)) {
    if (typeof node[seg] !== "object" || node[seg] === null) node[seg] = {};
    node = node[seg] as Record<string, unknown>;
  }
  const last = segments[segments.length - 1];
  if (value === undefined) delete node[last];
  else node[last] = structuredClone(value);
}

vi.mock("@/lib/openclaw-config", () => ({
  GatewayNotReadyError: class GatewayNotReadyError extends Error {},
  get OPENCLAW_HOME() {
    return state.home;
  },
  openclawIsAbsent: () => false,
  readConfigStrict: async () => structuredClone(state.config),
  runOpenclawConfigSetBatch: async (batch: Array<readonly string[]>) => {
    if (state.failBatch) throw new Error("config write failed");
    // The core refuses a config write of an id agents.delete left a tombstone for.
    for (const [p] of batch) {
      const id = /^agents\.entries\["([^"]+)"\]/.exec(p)?.[1];
      if (id && state.tombstones.has(id)) throw new Error(`agent "${id}": deletion is in progress; new work is unavailable`);
    }
    state.batches.push(batch);
    for (const [p, json] of batch) applyPath(state.config, p, JSON.parse(json));
  },
  runOpenclawConfigUnset: async (p: string) => {
    state.unsets.push(p);
    applyPath(state.config, p, undefined);
  },
}));

vi.mock("@/lib/openclaw-gateway-ws", () => {
  class GatewayWsUnavailableError extends Error {}
  class GatewayRpcError extends Error {
    readonly code: string;
    constructor(message: string, code: string) {
      super(message);
      this.name = "GatewayRpcError";
      this.code = code;
    }
  }
  // The core after a write it saved but could not apply (OpenClaw 2026.12.6).
  const restartRequired = () =>
    new GatewayRpcError(
      "Agent configuration was saved but its application to the active Gateway was not confirmed (applied-restart-required); run config.get, then apply the saved config or restart the Gateway.",
      "UNAVAILABLE",
    );
  return {
    GatewayWsUnavailableError,
    GatewayRpcError,
    gatewayWsCall: async (method: string, params: { agentId: string; name?: string; workspace?: string }) => {
      state.rpc.push([method, params]);
      if (state.gatewayDown) throw new GatewayWsUnavailableError("down");
      if (state.restartRequired && !state.restartRequiredSaves) throw restartRequired();
      const agents = state.config.agents as Record<string, unknown>;
      if (method === "agents.create") {
        // The core's agents.create: the tombstone claimed, the entry written
        // its own way, and an IDENTITY.md of its own in the workspace.
        state.configAtCreate = structuredClone(state.config);
        const { agentId, name, workspace } = params as { agentId: string; name: string; workspace: string };
        state.tombstones.delete(agentId);
        const made = { name, workspace, agentDir: `/agents/${agentId}/agent`, identity: { name } };
        if (state.createAppendsToList && agents.entries === undefined && Array.isArray(agents.list)) agents.list = [...agents.list, { id: agentId, ...made }];
        else agents.entries = { ...(agents.entries as object), [agentId]: made };
        fs.writeFileSync(path.join(workspace, "IDENTITY.md"), `# IDENTITY.md\n\n- Name: ${name}\n`);
        if (state.restartRequired) throw restartRequired();
        return { ok: true, agentId, name, workspace };
      }
      // The core's agents.delete: the agent's entry (and its bindings) go, a tombstone stays.
      if (agents.entries) delete (agents.entries as Record<string, unknown>)[params.agentId];
      else agents.list = (agents.list as Array<{ id: string }>).filter((e) => e.id !== params.agentId);
      state.tombstones.add(params.agentId);
      if (state.restartRequired) throw restartRequired();
      return {};
    },
  };
});

vi.mock("@/lib/language-persona", () => ({
  openclawWorkspaceDir: () => path.join(state.home, "workspace"),
}));

import {
  installRoleOnOpenclaw,
  planRoleInstall,
  planRoleUninstall,
  roleAgentEntry,
  roleWorkspaceDir,
  rosterHolds,
  uninstallRoleFromOpenclaw,
  type RoleRosterWrite,
} from "@/lib/agent-roles-openclaw";
import { resolveDefaultAgentId } from "@/lib/openclaw-default-agent";
import { planStaffRoster, type RosterWrite } from "@/lib/org-staff-agents";

const HOME = "/home/clawbox/.openclaw";
const OWNER_WS = "/home/clawbox/.openclaw/workspace";

function role(id = "research", name = "Rae"): AgentRole {
  const parsed = parseAgentRole({
    id,
    version: 2,
    name: "Research",
    tagline: "Finds and checks facts.",
    description: "Researches a topic and cites its sources.",
    icon: "travel_explore",
    persona: { name, instructions: `You are ${name}, a careful researcher.` },
    skills: [
      { openclaw: "summarize", why: "sums up long pages" },
      { openclaw: "notion", why: "files findings", optional: true },
      { hermes: "arxiv", why: "searches papers" },
    ],
    connections: [{ id: "google", why: "saves reports to Drive" }],
    firstTask: "Find three recent sources on home batteries.",
  });
  if (!parsed.role) throw new Error(parsed.errors.join("; "));
  return parsed.role;
}

const NEEDS: AgentRoleNeeds = {
  skills: [
    { name: "summarize", why: "sums up long pages", present: true, optional: false },
    { name: "notion", why: "files findings", present: false, optional: true },
    { name: "arxiv", why: "searches papers", present: false, optional: false },
  ],
  connections: [{ id: "google", why: "saves reports to Drive", connected: false }],
};

function apply(config: Record<string, unknown>, writes: readonly (RoleRosterWrite | RosterWrite)[]): Record<string, unknown> {
  const out = structuredClone(config);
  for (const w of writes) applyPath(out, w.path, w.value);
  return out;
}

function plan(config: Record<string, unknown>, r = role(), skills = ["summarize"]) {
  return planRoleInstall(config, { role: r, skills, openclawHome: HOME, ownerWorkspace: OWNER_WS });
}

describe("planRoleInstall", () => {
  it("on a box with no roster: the role's entry, and the owner's agent pinned around it", () => {
    const before = { agents: { defaults: { model: { primary: "clawai/flash" } } } };
    const p = plan(before);
    const after = apply(before, p.writes) as { agents: Record<string, unknown> & { entries: Record<string, unknown>; defaults: { systemAgent: { agentId: string } } } };
    expect(after.agents.entries["clawbox-role-research"]).toEqual({ name: "Rae", workspace: `${HOME}/roles/research`, skills: ["summarize"] });
    expect(after.agents.entries.main).toEqual({ workspace: OWNER_WS });
    expect(after.agents.ownership).toBe("explicit");
    expect(after.agents.defaults.systemAgent.agentId).toBe("main");
    expect(p.pinned).toEqual({ ownerEntry: "main", ownership: true, systemAgent: "main" });
    // The owner's entry is written before the role's: never a fleet without its owner.
    expect(p.writes[0].path).toBe('agents.entries["main"]');
    // Idempotent.
    expect(plan(after).writes).toEqual([]);
  });

  it("on a roster that already names the owner: only the role's entry, nothing of the owner's rewritten", () => {
    const before = {
      agents: {
        ownership: "explicit",
        defaults: { systemAgent: { agentId: "work" } },
        entries: { work: { workspace: "/w", skills: ["github"] }, "clawbox-role-travel-planner": { name: "Tia", workspace: "/t", skills: [] } },
      },
    };
    const p = plan(before);
    expect(p.writes).toEqual([{ path: 'agents.entries["clawbox-role-research"]', value: roleAgentEntry(HOME, role(), ["summarize"]) }]);
    expect(p.pinned).toEqual({ ownerEntry: null, ownership: false, systemAgent: null });
  });

  it("pins the owner when the roster holds only roles and staff agents", () => {
    const before = { agents: { entries: { "clawbox-role-travel-planner": { name: "Tia", workspace: "/t", skills: [] } } } };
    const after = apply(before, plan(before).writes) as { agents: { entries: Record<string, unknown>; defaults: { systemAgent: { agentId: string } } } };
    expect(after.agents.entries.main).toEqual({ workspace: OWNER_WS });
    expect(after.agents.defaults.systemAgent.agentId).toBe("main");
  });

  it("pins the owner, never another person's own agent (TASK-4317)", () => {
    const before = { agents: { entries: { "clawbox-person-maria": { name: "ClawBox", workspace: "/p" } } } };
    const after = apply(before, plan(before).writes) as { agents: { entries: Record<string, unknown>; defaults: { systemAgent: { agentId: string } } } };
    expect(after.agents.entries.main).toEqual({ workspace: OWNER_WS });
    expect(after.agents.defaults.systemAgent.agentId).toBe("main");
  });

  it("appends to a legacy agents.list roster, every other entry as it is", () => {
    const before = { agents: { list: [{ id: "main", workspace: "/m", default: true }, { id: "coder", workspace: "/c" }] } };
    const p = plan(before);
    expect(p.writes).toEqual([
      { path: "agents.list", value: [...before.agents.list, { id: "clawbox-role-research", ...roleAgentEntry(HOME, role(), ["summarize"]) }] },
      { path: "agents.defaults.systemAgent.agentId", value: "main" },
    ]);
    expect(plan(apply(before, p.writes)).writes).toEqual([]);
  });

  it("pins the owner's entry first in the same write on an empty legacy agents.list: the role never becomes the default", () => {
    const before = { agents: { list: [] as unknown[] } };
    const p = plan(before);
    expect(p.writes).toEqual([
      { path: "agents.list", value: [{ id: "main", workspace: OWNER_WS }, { id: "clawbox-role-research", ...roleAgentEntry(HOME, role(), ["summarize"]) }] },
      { path: "agents.defaults.systemAgent.agentId", value: "main" },
    ]);
    expect(p.pinned.ownerEntry).toBe("main");
    const after = apply(before, p.writes);
    expect(resolveDefaultAgentId(after)).toBe("main");
    expect(plan(after).writes).toEqual([]);
    // A list that holds only the role (as the core's agents.create can leave it) gets the owner too.
    const onlyRole = { agents: { list: [{ id: "clawbox-role-research", ...roleAgentEntry(HOME, role(), ["summarize"]) }] } };
    expect(resolveDefaultAgentId(apply(onlyRole, plan(onlyRole).writes))).toBe("main");
  });

  it("carries the staff MCP deny while a member of staff has a relay entry", () => {
    const before = { agents: { entries: { main: { workspace: OWNER_WS, tools: { deny: ["cbstaff-*"] } } } }, mcp: { servers: { "cbstaff-1a2b3c4d-docs": {} } } };
    const entry = (apply(before, plan(before).writes).agents as { entries: Record<string, { tools?: unknown }> }).entries["clawbox-role-research"];
    expect(entry.tools).toEqual({ deny: ["cbstaff-*"] });
  });
});

describe("planStaffRoster leaves clawbox-role-* entries alone", () => {
  const roleEntry = roleAgentEntry(HOME, role(), ["summarize"]);
  const otherRole = roleAgentEntry(HOME, role("travel-planner", "Tia"), []);

  it("in the agents.entries shape, the switch on and off", () => {
    const before = {
      agents: {
        ownership: "explicit",
        defaults: { systemAgent: { agentId: "main" } },
        entries: { main: { workspace: OWNER_WS }, "clawbox-role-research": roleEntry, "clawbox-role-travel-planner": otherRole },
      },
    };
    const on = planStaffRoster(before, { staff: ["maria"], openclawHome: HOME, ownerWorkspace: OWNER_WS, marks: null });
    expect(on.writes.some((w) => w.path.includes("clawbox-role-"))).toBe(false);
    const withStaff = apply(before, on.writes) as { agents: { entries: Record<string, unknown> } };
    expect(withStaff.agents.entries["clawbox-role-research"]).toEqual(roleEntry);
    expect(withStaff.agents.entries["clawbox-staff-maria"]).toBeDefined();
    // No owner entry re-pinned over the roster the roles made.
    expect(withStaff.agents.entries.main).toEqual({ workspace: OWNER_WS });

    const off = planStaffRoster(withStaff, { staff: [], openclawHome: HOME, ownerWorkspace: OWNER_WS, marks: on.marks });
    const without = apply(withStaff, off.writes) as { agents: { entries: Record<string, unknown> } };
    expect(off.writes.some((w) => w.path.includes("clawbox-role-"))).toBe(false);
    expect(without.agents.entries).toEqual(before.agents.entries);
  });

  it("in the legacy agents.list shape", () => {
    const before = {
      agents: {
        list: [{ id: "main", workspace: OWNER_WS }, { id: "clawbox-role-research", ...roleEntry }, { id: "clawbox-role-travel-planner", ...otherRole }],
      },
    };
    const on = planStaffRoster(before, { staff: ["maria"], openclawHome: HOME, ownerWorkspace: OWNER_WS, marks: null });
    const list = (apply(before, on.writes).agents as { list: Array<{ id: string }> }).list;
    expect(list.slice(0, 3)).toEqual(before.agents.list);
    expect(list.map((e) => e.id)).toEqual(["main", "clawbox-role-research", "clawbox-role-travel-planner", "clawbox-staff-maria"]);
    const off = planStaffRoster(apply(before, on.writes), { staff: [], openclawHome: HOME, ownerWorkspace: OWNER_WS, marks: on.marks });
    expect((apply(apply(before, on.writes), off.writes).agents as { list: unknown[] }).list).toEqual(before.agents.list);
  });
});

describe("planRoleUninstall (the config edit when the gateway cannot be asked)", () => {
  it("unsets only the role's entry", () => {
    const config = { agents: { entries: { main: {}, "clawbox-role-research": {}, "clawbox-staff-maria": {} } } };
    expect(planRoleUninstall(config, "clawbox-role-research")).toEqual([{ path: 'agents.entries["clawbox-role-research"]' }]);
    expect(planRoleUninstall(config, "clawbox-role-absent")).toEqual([]);
    expect(planRoleUninstall(config, "main")).toEqual([]);
  });

  it("rewrites a legacy list without the role's entry only", () => {
    const config = { agents: { list: [{ id: "main" }, { id: "clawbox-role-research" }, { id: "coder" }] } };
    expect(planRoleUninstall(config, "clawbox-role-research")).toEqual([{ path: "agents.list", value: [{ id: "main" }, { id: "coder" }] }]);
  });
});

describe("install and uninstall on OpenClaw", () => {
  const OWNER_FILES = { "USER.md": "# USER.md\n- **Name:** Alex\n", "SOUL.md": "the owner's soul\n", "MEMORY.md": "owner memory\n" };

  beforeEach(() => {
    state.home = fs.mkdtempSync(path.join(os.tmpdir(), "agent-roles-openclaw-"));
    state.batches = [];
    state.unsets = [];
    state.rpc = [];
    state.gatewayDown = false;
    state.tombstones = new Set();
    state.configAtCreate = null;
    state.restartRequired = false;
    state.restartRequiredSaves = true;
    state.restarts = 0;
    state.restartRefused = false;
    state.gatewayStaysDown = false;
    state.store = {};
    state.atRestart = null;
    state.failBatch = false;
    state.createAppendsToList = false;
    fs.mkdirSync(path.join(state.home, "workspace"), { recursive: true });
    for (const [name, text] of Object.entries(OWNER_FILES)) fs.writeFileSync(path.join(state.home, "workspace", name), text);
    // A box whose roster the staff switch made: the owner's agent, a member of staff, another role.
    state.config = {
      agents: {
        ownership: "explicit",
        defaults: { systemAgent: { agentId: "main" }, model: { primary: "clawai/flash" } },
        entries: {
          main: { workspace: path.join(state.home, "workspace") },
          "clawbox-staff-maria": { name: "maria (staff)", workspace: "/s", skills: [] },
          "clawbox-role-travel-planner": { name: "Tia", workspace: "/t", skills: [] },
        },
      },
      skills: { entries: { summarize: { enabled: true } } },
    };
    vi.spyOn(console, "log").mockImplementation(() => undefined);
  });
  afterEach(() => {
    fs.rmSync(state.home, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it("seeds the workspace, creates the agent through the core, then writes its entry in one hot batch; nothing else changes", async () => {
    const before = structuredClone(state.config);
    const r = role();
    await installRoleOnOpenclaw(r, NEEDS, ["summarize"]);
    const ws = roleWorkspaceDir(state.home, "research");
    expect(state.rpc).toEqual([["agents.create", { agentId: "clawbox-role-research", name: "Rae", workspace: ws }]]);
    expect(fs.statSync(ws).mode & 0o777).toBe(0o700);
    expect(fs.readFileSync(path.join(ws, "USER.md"), "utf-8")).toBe(OWNER_FILES["USER.md"]);
    expect(fs.readFileSync(path.join(ws, "IDENTITY.md"), "utf-8")).toContain("- **Name:** Rae");
    const soul = fs.readFileSync(path.join(ws, "SOUL.md"), "utf-8");
    expect(soul).toContain("You are Rae");
    expect(soul).toContain("`arxiv`: not installed");
    expect(soul).toContain("Connection google: not available on this ClawBox yet");
    expect(fs.existsSync(path.join(ws, "MEMORY.md"))).toBe(false);
    expect(state.batches).toHaveLength(1);
    const after = state.config as { agents: { entries: Record<string, unknown> } };
    expect(after.agents.entries["clawbox-role-research"]).toEqual({ name: "Rae", workspace: ws, skills: ["summarize"] });
    const rest = { ...after.agents.entries };
    delete rest["clawbox-role-research"];
    expect({ ...state.config, agents: { ...(state.config.agents as object), entries: rest } }).toEqual(before);
  });

  it.each([
    ["cannot be asked", true, false],
    ["creates the agent in agents.entries", false, false],
    ["creates the agent in agents.list", false, true],
  ])(
    "on a legacy config with an empty agents.list keeps the owner as the default agent (gateway %s)",
    async (_label, down, appends) => {
      state.gatewayDown = down;
      state.createAppendsToList = appends;
      state.config = { agents: { list: [] } };
      await installRoleOnOpenclaw(role(), NEEDS, ["summarize"]);
      expect(rosterHolds(state.config, "clawbox-role-research")).toBe(true);
      expect(rosterHolds(state.config, "main")).toBe(true);
      expect(resolveDefaultAgentId(state.config)).toBe("main");
      // The owner's entry was in the roster before the core was asked to create the role.
      if (!down) expect(rosterHolds(state.configAtCreate, "main")).toBe(true);
    },
  );

  it("uninstalls through the core's agents.delete and leaves the owner's agent and every other entry unchanged", async () => {
    await installRoleOnOpenclaw(role(), NEEDS, ["summarize"]);
    const ws = roleWorkspaceDir(state.home, "research");
    fs.mkdirSync(path.join(state.home, "agents", "clawbox-role-research", "sessions"), { recursive: true });
    fs.mkdirSync(path.join(state.home, "agents", "main", "sessions"), { recursive: true });
    const beforeInstall = structuredClone(state.config) as { agents: { entries: Record<string, unknown> } };
    delete beforeInstall.agents.entries["clawbox-role-research"];
    state.rpc = [];

    await uninstallRoleFromOpenclaw("research");
    expect(state.rpc).toEqual([["agents.delete", { agentId: "clawbox-role-research", deleteFiles: false }]]);
    expect(state.unsets).toEqual([]);
    expect(state.config).toEqual(beforeInstall);
    expect(fs.existsSync(ws)).toBe(false);
    expect(fs.existsSync(path.join(state.home, "agents", "clawbox-role-research"))).toBe(false);
    // The owner's workspace and agent directory are untouched.
    expect(fs.readFileSync(path.join(state.home, "workspace", "MEMORY.md"), "utf-8")).toBe(OWNER_FILES["MEMORY.md"]);
    expect(fs.existsSync(path.join(state.home, "agents", "main", "sessions"))).toBe(true);
  });

  it("edits the config itself when the gateway cannot be asked", async () => {
    await installRoleOnOpenclaw(role(), NEEDS, ["summarize"]);
    state.gatewayDown = true;
    await uninstallRoleFromOpenclaw("research");
    expect(state.unsets).toEqual(['agents.entries["clawbox-role-research"]']);
    const entries = (state.config.agents as { entries: Record<string, unknown> }).entries;
    expect(Object.keys(entries).sort()).toEqual(["clawbox-role-travel-planner", "clawbox-staff-maria", "main"]);
  });

  it("installs again after its uninstall: agents.create claims the tombstone agents.delete left", async () => {
    await installRoleOnOpenclaw(role(), NEEDS, ["summarize"]);
    const installed = structuredClone(state.config);
    const ws = roleWorkspaceDir(state.home, "research");
    await uninstallRoleFromOpenclaw("research");
    expect(state.tombstones.has("clawbox-role-research")).toBe(true);
    expect(fs.existsSync(ws)).toBe(false);

    await installRoleOnOpenclaw(role(), NEEDS, ["summarize"]);
    expect(state.rpc.map(([method]) => method)).toEqual(["agents.create", "agents.delete", "agents.create"]);
    expect(state.tombstones.size).toBe(0);
    expect(state.config).toEqual(installed);
    expect(fs.readFileSync(path.join(ws, "IDENTITY.md"), "utf-8")).toContain("- **Name:** Rae");
    expect(fs.readFileSync(path.join(ws, "SOUL.md"), "utf-8")).toContain("You are Rae");
    expect(fs.readFileSync(path.join(ws, "USER.md"), "utf-8")).toBe(OWNER_FILES["USER.md"]);
  });

  it("re-installs a role the roster still holds with a config write only (a new version of the role)", async () => {
    await installRoleOnOpenclaw(role(), NEEDS, ["summarize"]);
    state.rpc = [];
    state.batches = [];
    await installRoleOnOpenclaw(role("research", "Remy"), NEEDS, ["summarize"]);
    expect(state.rpc).toEqual([]);
    expect(state.batches).toHaveLength(1);
    expect((state.config.agents as { entries: Record<string, { name: string }> }).entries["clawbox-role-research"].name).toBe("Remy");
  });

  it("writes the entry as config when the gateway cannot be asked, the owner's pins first", async () => {
    state.config = { agents: { defaults: { model: { primary: "clawai/flash" } } } };
    state.gatewayDown = true;
    await installRoleOnOpenclaw(role(), NEEDS, ["summarize"]);
    expect(state.rpc.map(([method]) => method)).toEqual(["agents.create"]);
    expect(state.batches.map((b) => b.map(([p]) => p))).toEqual([
      ['agents.entries["main"]', "agents.ownership", "agents.defaults.systemAgent.agentId"],
      ['agents.entries["clawbox-role-research"]'],
    ]);
    const entries = (state.config.agents as { entries: Record<string, unknown> }).entries;
    expect(entries["clawbox-role-research"]).toEqual({ name: "Rae", workspace: roleWorkspaceDir(state.home, "research"), skills: ["summarize"] });
  });

  it("pins the owner's agent on a box that had no roster, and keeps the pin after the uninstall", async () => {
    state.config = { agents: { defaults: { model: { primary: "clawai/flash" } } } };
    await installRoleOnOpenclaw(role(), NEEDS, ["summarize"]);
    // The pins were there before the core created the second agent.
    const atCreate = state.configAtCreate as { agents: { entries: Record<string, unknown>; ownership: string; defaults: { systemAgent: { agentId: string } } } };
    expect(atCreate.agents.entries).toEqual({ main: { workspace: path.join(state.home, "workspace") } });
    expect(atCreate.agents.ownership).toBe("explicit");
    expect(atCreate.agents.defaults.systemAgent.agentId).toBe("main");
    await uninstallRoleFromOpenclaw("research");
    const agents = state.config.agents as { entries: Record<string, unknown>; ownership: string; defaults: { systemAgent: { agentId: string } } };
    expect(agents.entries).toEqual({ main: { workspace: path.join(state.home, "workspace") } });
    expect(agents.ownership).toBe("explicit");
    expect(agents.defaults.systemAgent.agentId).toBe("main");
  });

  describe("agents.create / agents.delete answer UNAVAILABLE applied-restart-required with the config saved", () => {
    it("the first install on an unpinned box finishes (entry, IDENTITY.md, skills) and restarts the gateway once", async () => {
      // A box whose owner's agent is not pinned yet: roster ['main'] only.
      state.config = { agents: { defaults: { model: { primary: "clawai/flash" } }, entries: { main: {} } } };
      state.restartRequired = true;
      await expect(installRoleOnOpenclaw(role(), NEEDS, ["summarize"])).resolves.toEqual({ agentId: "clawbox-role-research" });
      const ws = roleWorkspaceDir(state.home, "research");
      const entries = (state.config.agents as { entries: Record<string, unknown> }).entries;
      expect(entries["clawbox-role-research"]).toEqual({ name: "Rae", workspace: ws, skills: ["summarize"] });
      expect(fs.readFileSync(path.join(ws, "IDENTITY.md"), "utf-8")).toContain("- **Name:** Rae");
      expect(state.restarts).toBe(1);
      // The restart came after the role's entry was written.
      expect(state.atRestart?.batches).toBe(state.batches.length);
      // Out of "restart required": the next call goes through as usual.
      await uninstallRoleFromOpenclaw("research");
      expect(state.restarts).toBe(1);
      expect(state.rpc.map(([method]) => method)).toEqual(["agents.create", "agents.delete"]);
    });

    it("the uninstall removes the role's folders and restarts the gateway once", async () => {
      await installRoleOnOpenclaw(role(), NEEDS, ["summarize"]);
      const ws = roleWorkspaceDir(state.home, "research");
      fs.mkdirSync(path.join(state.home, "agents", "clawbox-role-research", "sessions"), { recursive: true });
      state.restartRequired = true;
      await expect(uninstallRoleFromOpenclaw("research")).resolves.toBeUndefined();
      expect(state.unsets).toEqual([]);
      expect(Object.keys((state.config.agents as { entries: Record<string, unknown> }).entries)).not.toContain("clawbox-role-research");
      expect(fs.existsSync(ws)).toBe(false);
      expect(fs.existsSync(path.join(state.home, "agents", "clawbox-role-research"))).toBe(false);
      expect(state.restarts).toBe(1);
      // The restart came BEFORE the role's folders were removed: the withdrawal is live first.
      expect(state.atRestart).toMatchObject({ workspace: true, agentDir: true });
      // ...and the role installs again.
      await installRoleOnOpenclaw(role(), NEEDS, ["summarize"]);
      expect(fs.readFileSync(path.join(ws, "SOUL.md"), "utf-8")).toContain("You are Rae");
      expect(state.restarts).toBe(1);
    });

    it("still fails, without a restart, when the core answered UNAVAILABLE and saved nothing", async () => {
      state.restartRequired = true;
      state.restartRequiredSaves = false;
      await expect(installRoleOnOpenclaw(role(), NEEDS, ["summarize"])).rejects.toThrow(/applied-restart-required/);
      expect(state.restarts).toBe(0);
    });

    it("an uninstall still fails, without a restart and with the folders kept, when the core saved nothing", async () => {
      await installRoleOnOpenclaw(role(), NEEDS, ["summarize"]);
      state.restartRequired = true;
      state.restartRequiredSaves = false;
      await expect(uninstallRoleFromOpenclaw("research")).rejects.toThrow(/applied-restart-required/);
      expect(state.restarts).toBe(0);
      expect(fs.existsSync(roleWorkspaceDir(state.home, "research"))).toBe(true);
    });

    it("restarts the gateway even when the install fails after the core saved the agent", async () => {
      state.restartRequired = true;
      state.failBatch = true;
      await expect(installRoleOnOpenclaw(role(), NEEDS, ["summarize"])).rejects.toThrow(/config write failed/);
      expect(state.restarts).toBe(1);
    });

    describe.each([
      ["refused", () => { state.restartRefused = true; }],
      ["not confirmed (the gateway does not answer again)", () => { state.gatewayStaysDown = true; }],
    ])("a gateway restart that is %s", (_how, breakRestart) => {
      const mend = () => {
        state.restartRefused = false;
        state.gatewayStaysDown = false;
      };

      it("is no install: saved, not live — and asking again restarts again although the roster is already right", async () => {
        state.config = { agents: { defaults: { model: { primary: "clawai/flash" } }, entries: { main: {} } } };
        state.restartRequired = true;
        breakRestart();
        await expect(installRoleOnOpenclaw(role(), NEEDS, ["summarize"])).rejects.toMatchObject({ name: "RoleNotLiveError" });
        expect(state.restarts).toBe(1);
        // The roster holds the agent: the disk already looks right.
        expect(Object.keys((state.config.agents as { entries: Record<string, unknown> }).entries)).toContain("clawbox-role-research");
        mend();
        await expect(installRoleOnOpenclaw(role(), NEEDS, ["summarize"])).resolves.toEqual({ agentId: "clawbox-role-research" });
        expect(state.restarts).toBe(2);
        // The core was not asked to create the agent a second time: the restart came from what was owed.
        expect(state.rpc.map(([method]) => method)).toEqual(["agents.create"]);
        // Confirmed once: nothing is owed any more.
        await installRoleOnOpenclaw(role(), NEEDS, ["summarize"]);
        expect(state.restarts).toBe(2);
      });

      it("is no uninstall: the roster is withdrawn, the role's files stay, and asking again restarts again, then removes them", async () => {
        await installRoleOnOpenclaw(role(), NEEDS, ["summarize"]);
        const ws = roleWorkspaceDir(state.home, "research");
        fs.mkdirSync(path.join(state.home, "agents", "clawbox-role-research", "sessions"), { recursive: true });
        state.rpc = [];
        state.restartRequired = true;
        breakRestart();
        await expect(uninstallRoleFromOpenclaw("research")).rejects.toMatchObject({ name: "RoleNotLiveError" });
        expect(state.restarts).toBe(1);
        expect(Object.keys((state.config.agents as { entries: Record<string, unknown> }).entries)).not.toContain("clawbox-role-research");
        expect(fs.existsSync(ws)).toBe(true);
        expect(fs.existsSync(path.join(state.home, "agents", "clawbox-role-research"))).toBe(true);
        mend();
        await expect(uninstallRoleFromOpenclaw("research")).resolves.toBeUndefined();
        expect(state.restarts).toBe(2);
        // The retry did not ask the core to delete the agent again.
        expect(state.rpc.map(([method]) => method)).toEqual(["agents.delete"]);
        expect(fs.existsSync(ws)).toBe(false);
        expect(fs.existsSync(path.join(state.home, "agents", "clawbox-role-research"))).toBe(false);
      });
    });

    it("a run cut short after the core saved the agent leaves the restart owed for the next one", async () => {
      state.restartRequired = true;
      state.failBatch = true;
      state.restartRefused = true;
      await expect(installRoleOnOpenclaw(role(), NEEDS, ["summarize"])).rejects.toThrow(/config write failed/);
      expect(state.restarts).toBe(1);
      state.failBatch = false;
      state.restartRefused = false;
      await expect(installRoleOnOpenclaw(role(), NEEDS, ["summarize"])).resolves.toEqual({ agentId: "clawbox-role-research" });
      expect(state.restarts).toBe(2);
    });
  });
});
