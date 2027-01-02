import fs from "fs";
import os from "os";
import path from "path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * TASK-2377 — the staff roster sync fails CLOSED around the staff MCP grants:
 * when the guard's grants file cannot be written, or the store cannot be
 * planned from, no relay entry is written into openclaw.json (revocations
 * still go through) and the sync answers false, which the owner's settings
 * POST reports as `applied: false`.
 */

const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "staff-sync-")));
const OPENCLAW_HOME = path.join(ROOT, ".openclaw");
const GUARD_DIR = path.join(OPENCLAW_HOME, "extensions", "clawbox-staff-guard");

const h = vi.hoisted(() => ({
  config: {} as Record<string, unknown>,
  sets: [] as unknown[][],
  unsets: [] as string[],
  planThrows: false,
  orgMode: true as boolean | null,
  users: [] as Array<{ username: string; createdAt: string; sv: string; admin?: true }> | null,
  gateway: [] as unknown[][],
}));

vi.mock("@/lib/harness", () => ({ getActiveHarness: vi.fn(async () => "openclaw") }));
vi.mock("@/lib/config-store", () => ({ get: vi.fn(async () => undefined), set: vi.fn(async () => undefined), DATA_DIR: "/nonexistent" }));
vi.mock("@/lib/org-mode-server", () => ({ readOrgMode: vi.fn(async () => h.orgMode === true), readOrgModeStrict: vi.fn(async () => h.orgMode) }));
vi.mock("@/lib/clawbox-users", () => ({
  listUsers: vi.fn(async () => h.users ?? []),
  listUsersStrict: vi.fn(async () => {
    if (!h.users) throw new Error("the user registry could not be read");
    return h.users;
  }),
}));
vi.mock("@/lib/openclaw-gateway-ws", () => ({ gatewayWsCall: vi.fn(async (...call: unknown[]) => { h.gateway.push(call); }), GatewayWsUnavailableError: class extends Error {} }));
vi.mock("@/lib/language-persona", () => ({ openclawWorkspaceDir: () => path.join(OPENCLAW_HOME, "workspace") }));
vi.mock("@/lib/local-ai-proxy-url", () => ({ getLocalAiProxyRootUrl: () => "http://127.0.0.1" }));
vi.mock("@/lib/openclaw-config", () => ({
  OPENCLAW_HOME: path.join(fs.realpathSync(os.tmpdir()), "unused"),
  openclawIsAbsent: () => false,
  isPlainObject: (v: unknown) => v !== null && typeof v === "object" && !Array.isArray(v),
  readConfigStrict: vi.fn(async () => h.config),
  runOpenclawConfigSetBatch: vi.fn(async (batch: unknown[][]) => { h.sets.push(...batch); }),
  runOpenclawConfigUnset: vi.fn(async (p: string) => { h.unsets.push(p); }),
}));
vi.mock("@/lib/staff-mcp", async () => {
  const actual = await vi.importActual<typeof import("@/lib/staff-mcp")>("@/lib/staff-mcp");
  return {
    ...actual,
    ensureRelayTokens: vi.fn(async () => {
      if (h.planThrows) throw new Error("store unreadable");
      return actual.parseStore({ servers: { docs: { header: "Authorization" } }, credentials: { maria: { docs: "tok" } }, relayTokens: { maria: "a".repeat(64) } });
    }),
  };
});

let sync: () => Promise<boolean>;
let forget: (username: string) => Promise<void>;
const user = (username: string, admin?: true) => ({ username, createdAt: "x", sv: "1", ...(admin ? { admin } : {}) });

beforeAll(async () => {
  fs.mkdirSync(GUARD_DIR, { recursive: true });
  fs.mkdirSync(path.join(OPENCLAW_HOME, "workspace"), { recursive: true });
  const mod = await import("@/lib/openclaw-config");
  (mod as { OPENCLAW_HOME: string }).OPENCLAW_HOME = OPENCLAW_HOME;
  ({ syncStaffAgents: sync, forgetStaffAgent: forget } = await import("@/lib/org-staff-agents"));
});

beforeEach(() => {
  h.sets.length = 0;
  h.unsets.length = 0;
  h.planThrows = false;
  h.orgMode = true;
  h.users = [user("maria")];
  h.gateway.length = 0;
  h.config = {
    agents: { entries: { main: { workspace: path.join(OPENCLAW_HOME, "workspace") } } },
    mcp: { servers: { docs: { url: "https://docs.example.com/mcp", transport: "streamable-http" }, "cbstaff-deadbeef-old": { url: "http://127.0.0.1/setup-api/staff-mcp/old" } } },
  };
  fs.chmodSync(GUARD_DIR, 0o755);
});

afterAll(() => {
  fs.chmodSync(GUARD_DIR, 0o755);
  fs.rmSync(ROOT, { recursive: true, force: true });
});

const relaySets = () => h.sets.filter(([p]) => String(p).startsWith("mcp.servers["));

describe("the staff MCP part of the roster sync", () => {
  it("writes the member's relay entry and the guard's grants when all is well", async () => {
    expect(await sync()).toBe(true);
    expect(relaySets()).toHaveLength(1);
    expect(fs.readFileSync(path.join(GUARD_DIR, "staff-mcp-grants.json"), "utf-8")).toContain("clawbox-staff-maria");
  });

  it("grants nothing in the config, still revokes, and says so when the grants file cannot be written", async () => {
    if (process.getuid?.() === 0) return; // root writes anywhere
    fs.rmSync(path.join(GUARD_DIR, "staff-mcp-grants.json"), { force: true });
    fs.chmodSync(GUARD_DIR, 0o555);
    expect(await sync()).toBe(false);
    expect(relaySets()).toHaveLength(0);
    expect(h.unsets).toContain('mcp.servers["cbstaff-deadbeef-old"]');
  });

  it("grants nothing and says so when the store cannot be planned from", async () => {
    h.planThrows = true;
    expect(await sync()).toBe(false);
    expect(relaySets()).toHaveLength(0);
  });
});

// On a home box everybody who is neither the owner nor an Admin gets an agent
// of their own from the same sync (TASK-4317).
describe("the people of a home box", () => {
  const person = (name: string) => path.join(OPENCLAW_HOME, "person", name);
  const entries = () => h.sets.filter(([p]) => String(p).startsWith("agents.entries["));

  beforeEach(() => {
    h.orgMode = false;
    h.config = { agents: { defaults: {} } };
  });

  it("writes nothing and makes nobody an agent while the owner is the only one, or beside an Admin", async () => {
    for (const users of [[], [user("maria", true)]]) {
      h.users = users;
      expect(await sync()).toBe(true);
      expect(h.sets).toEqual([]);
      expect(h.unsets).toEqual([]);
      expect(fs.existsSync(path.join(OPENCLAW_HOME, "person"))).toBe(false);
    }
  });

  it("writes nothing when the switch or the list of people cannot be read", async () => {
    h.orgMode = null;
    await sync();
    h.orgMode = false;
    h.users = null;
    expect(await sync()).toBe(false);
    expect(h.sets).toEqual([]);
    expect(h.unsets).toEqual([]);
  });

  it("gives a second person one agent with a workspace of its own, without the owner's memory", async () => {
    fs.writeFileSync(path.join(OPENCLAW_HOME, "workspace", "MEMORY.md"), "the owner's private fact");
    expect(await sync()).toBe(true);
    expect(entries().map(([p]) => p)).toEqual(['agents.entries["main"]', 'agents.entries["clawbox-person-maria"]']);
    expect(JSON.parse(String(entries()[1][1]))).toMatchObject({ workspace: person("maria") });
    expect(fs.readFileSync(path.join(person("maria"), "USER.md"), "utf-8")).toContain("maria");
    expect(fs.readFileSync(path.join(person("maria"), "USER.md"), "utf-8")).not.toMatch(/staff|organisation/);
    // The core calls every chat's requester `gateway-owner`: the file says that is not somebody else.
    expect(fs.readFileSync(path.join(person("maria"), "USER.md"), "utf-8")).toMatch(/`gateway-owner`.*the person named above/);
    expect(fs.existsSync(path.join(person("maria"), "MEMORY.md"))).toBe(false);
  });

  it("removes the agent with the person, and deletes none of their files", async () => {
    await sync();
    h.config = { agents: { entries: { main: {}, "clawbox-person-maria": {} } } };
    fs.writeFileSync(path.join(person("maria"), "MEMORY.md"), "maria's fact");
    const state = path.join(OPENCLAW_HOME, "agents", "clawbox-person-maria");
    fs.mkdirSync(state, { recursive: true });
    fs.writeFileSync(path.join(state, "chats"), "what maria said");
    h.users = [];
    await forget("maria");
    expect(h.gateway).toEqual([["agents.delete", { agentId: "clawbox-person-maria", deleteFiles: false }]]);
    const [kept] = fs.readdirSync(path.join(OPENCLAW_HOME, "person-removed"));
    expect(kept).toMatch(/^maria-\d+$/);
    expect(fs.readFileSync(path.join(OPENCLAW_HOME, "person-removed", kept, "workspace", "MEMORY.md"), "utf-8")).toBe("maria's fact");
    expect(fs.readFileSync(path.join(OPENCLAW_HOME, "person-removed", kept, "agent", "chats"), "utf-8")).toBe("what maria said");
    // Somebody who gets the name later starts empty.
    h.users = [user("maria")];
    await sync();
    expect(fs.existsSync(path.join(person("maria"), "MEMORY.md"))).toBe(false);
  });

  it("deletes none of a person's files either when organisation mode was switched on before they were removed", async () => {
    const removed = path.join(OPENCLAW_HOME, "person-removed");
    const state = path.join(OPENCLAW_HOME, "agents", "clawbox-person-maria");
    // Removed while the switch is on, and after it was switched off again.
    for (const last of [true, false]) {
      fs.rmSync(removed, { recursive: true, force: true });
      h.users = [user("maria")];
      h.orgMode = false;
      await sync();
      fs.writeFileSync(path.join(person("maria"), "MEMORY.md"), "maria's fact");
      fs.mkdirSync(state, { recursive: true });
      fs.writeFileSync(path.join(state, "chats"), "what maria said");
      for (const on of last ? [true] : [true, false]) {
        h.orgMode = on;
        h.config = { agents: { entries: { main: {}, "clawbox-person-maria": {} } } };
        await sync();
        expect(fs.readFileSync(path.join(person("maria"), "MEMORY.md"), "utf-8")).toBe("maria's fact");
      }
      h.users = [];
      h.gateway.length = 0;
      await forget("maria");
      expect(h.gateway).toContainEqual(["agents.delete", { agentId: "clawbox-person-maria", deleteFiles: false }]);
      const [kept] = fs.readdirSync(removed);
      expect(fs.readFileSync(path.join(removed, kept, "workspace", "MEMORY.md"), "utf-8")).toBe("maria's fact");
      expect(fs.readFileSync(path.join(removed, kept, "agent", "chats"), "utf-8")).toBe("what maria said");
    }
  });

  it("sets a staff workspace left from a time as an organisation box aside too; on an organisation box it goes, as before", async () => {
    const removed = path.join(OPENCLAW_HOME, "person-removed");
    const staff = path.join(OPENCLAW_HOME, "staff", "maria");
    const state = path.join(OPENCLAW_HOME, "agents", "clawbox-staff-maria");
    // `null`: the switch cannot be read, and then nothing is deleted.
    for (const last of [false, null, true]) {
      fs.rmSync(removed, { recursive: true, force: true });
      h.config = { agents: { entries: { main: {} } } };
      h.users = [user("maria")];
      h.orgMode = true;
      await sync();
      fs.writeFileSync(path.join(staff, "MEMORY.md"), "what maria's work is");
      fs.mkdirSync(state, { recursive: true });
      fs.writeFileSync(path.join(state, "index"), "her index");
      h.orgMode = last;
      await sync();
      h.users = [];
      await forget("maria");
      expect(fs.existsSync(staff)).toBe(false);
      expect(fs.existsSync(state)).toBe(false);
      const kept = fs.existsSync(removed) ? fs.readdirSync(removed).map((name) => path.join(removed, name)) : [];
      const read = (...parts: string[]) => kept.map((dir) => path.join(dir, ...parts)).filter((file) => fs.existsSync(file)).map((file) => fs.readFileSync(file, "utf-8"));
      expect(read("staff-workspace", "MEMORY.md"), String(last)).toEqual(last === true ? [] : ["what maria's work is"]);
      expect(read("staff-agent", "index"), String(last)).toEqual(last === true ? [] : ["her index"]);
    }
  });
});
