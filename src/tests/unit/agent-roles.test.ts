import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CONNECTION_IDS,
  OPEN_AGENT_ROLE_CHAT_EVENT,
  parseAgentRole,
  roleAgentId,
  roleIdFromAgentId,
  safeRoleId,
} from "@/lib/agent-roles";
import { computeRoleNeeds, loadAgentRoles, presentRoleSkills, roleSoulMarkdown } from "@/lib/agent-roles-server";

// The Hermes skill listing reads `skills.disabled` through the CLI; none runs here.
vi.mock("@/lib/hermes-config-cache", () => ({ hermesConfigGet: async () => "" }));

// The agent role format (TASK-3711, src/lib/agent-roles.ts): parsed strictly,
// never repaired, and the needs of a role computed — never promised.

function sampleRole(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "customer-support",
    version: 1,
    name: "Customer support",
    tagline: "Answers customers kindly and quickly.",
    description: "Reads the support inbox and drafts replies.\nNever sends without asking.",
    icon: "support_agent",
    persona: { name: "Sam", instructions: "You are Sam, a calm support agent.\n\n- Be kind." },
    skills: [
      { openclaw: "himalaya", hermes: "himalaya", why: "reads and drafts e-mail" },
      { openclaw: "summarize", why: "sums up long threads", optional: true },
    ],
    connections: [
      { id: "email", why: "to read the support inbox" },
      { id: "shopify", why: "to look up orders" },
    ],
    firstTask: "Summarise the five newest support e-mails.",
    ...overrides,
  };
}

describe("parseAgentRole", () => {
  it("accepts a complete role and keeps it as written", () => {
    const parsed = parseAgentRole(sampleRole());
    expect(parsed.errors).toBeUndefined();
    expect(parsed.role).toEqual({
      ...sampleRole(),
      skills: [
        { openclaw: "himalaya", hermes: "himalaya", why: "reads and drafts e-mail" },
        { openclaw: "summarize", why: "sums up long threads", optional: true },
      ],
    });
  });

  it.each([
    ["an id with capitals", { id: "Customer" }, "id:"],
    ["an id with a leading dash", { id: "-support" }, "id:"],
    ["an id with a double dash", { id: "a--b" }, "id:"],
    ["an id of 41 characters", { id: "a".repeat(41) }, "id:"],
    ["an id with a slash", { id: "../etc" }, "id:"],
    ["version 0", { version: 0 }, "version:"],
    ["a fractional version", { version: 1.5 }, "version:"],
    ["an empty name", { name: "  " }, "name:"],
    ["a name of two lines", { name: "A\nB" }, "name:"],
    ["an icon with a dash", { icon: "support-agent" }, "icon:"],
    ["instructions over 8000", { persona: { name: "Sam", instructions: "x".repeat(8001) } }, "persona.instructions:"],
    ["a persona without a name", { persona: { instructions: "Hi" } }, "persona.name:"],
    ["a skill naming no runtime", { skills: [{ why: "x" }] }, "skills[0]"],
    ["a skill name that is a path", { skills: [{ openclaw: "../x", why: "x" }] }, "skills[0].openclaw:"],
    ["a skill listed twice", { skills: [{ hermes: "a", why: "x" }, { hermes: "a", why: "y" }] }, "listed twice"],
    ["an optional that is no boolean", { skills: [{ hermes: "a", why: "x", optional: "yes" }] }, "optional:"],
    ["an unknown connection", { connections: [{ id: "myspace", why: "x" }] }, "connections[0].id:"],
    ["a connection listed twice", { connections: [{ id: "email", why: "x" }, { id: "email", why: "y" }] }, "listed twice"],
    ["an empty first task", { firstTask: "" }, "firstTask:"],
    ["an unknown key", { price: 3 }, "price: unknown key"],
    ["an unknown persona key", { persona: { name: "Sam", instructions: "Hi", tone: "warm" } }, "persona.tone: unknown key"],
    ["skills that are no list", { skills: {} }, "skills:"],
  ])("refuses %s", (_label, override, needle) => {
    const parsed = parseAgentRole(sampleRole(override));
    expect(parsed.role).toBeUndefined();
    expect(parsed.errors!.join("\n")).toContain(needle);
  });

  it("refuses what is not an object", () => {
    expect(parseAgentRole(null).errors).toBeDefined();
    expect(parseAgentRole([sampleRole()]).errors).toBeDefined();
  });

  it("allows a role with no skills and no connections", () => {
    expect(parseAgentRole(sampleRole({ skills: [], connections: [] })).role).toBeDefined();
  });
});

describe("ids", () => {
  it("names the agent clawbox-role-<id> on both runtimes", () => {
    expect(roleAgentId("travel-planner")).toBe("clawbox-role-travel-planner");
    expect(roleIdFromAgentId("clawbox-role-travel-planner")).toBe("travel-planner");
    expect(roleIdFromAgentId("clawbox-staff-maria")).toBeNull();
    expect(roleIdFromAgentId("clawbox-role-../x")).toBeNull();
    expect(() => roleAgentId("../x")).toThrow();
    expect(safeRoleId("a-b-c")).toBe("a-b-c");
  });

  it("exports the connection ids and the chat event", () => {
    expect(CONNECTION_IDS).toEqual(expect.arrayContaining(["email", "google", "telegram", "shopify"]));
    expect(OPEN_AGENT_ROLE_CHAT_EVENT).toBe("clawbox:open-agent-role-chat");
  });
});

describe("needs", () => {
  const role = parseAgentRole(sampleRole()).role!;

  it("are computed on the active runtime: a skill only named for the other one is missing", () => {
    const needs = computeRoleNeeds(role, "hermes", new Set(["himalaya", "summarize"]), new Set(["email"]));
    expect(needs.skills).toEqual([
      { name: "himalaya", why: "reads and drafts e-mail", present: true, optional: false },
      { name: "summarize", why: "sums up long threads", present: false, optional: true },
    ]);
    expect(needs.connections).toEqual([
      { id: "email", why: "to read the support inbox", connected: true },
      { id: "shopify", why: "to look up orders", connected: false },
    ]);
    expect(presentRoleSkills(role, "hermes", new Set(["himalaya", "summarize"]))).toEqual(["himalaya"]);
    expect(presentRoleSkills(role, "openclaw", new Set(["summarize"]))).toEqual(["summarize"]);
  });

  it("name every missing skill and connection in the agent's SOUL, and tell it to say so", () => {
    const soul = roleSoulMarkdown(role, computeRoleNeeds(role, "openclaw", new Set(["himalaya"]), new Set()));
    expect(soul.startsWith("You are Sam")).toBe(true);
    expect(soul).toContain("## What you need");
    expect(soul).toContain("Never pretend");
    expect(soul).toContain("`summarize` (optional): not installed");
    expect(soul).toContain("Connection email: not connected");
    expect(soul).toContain("Connection shopify: not connected");
    expect(soul).toContain("Ready to use: skills `himalaya`");
    expect(soul).toContain("clawbox.local");
  });

  it("tell the agent not to offer Google while Settings has no card for it", () => {
    const needs = { skills: [], connections: [{ id: "google" as const, why: "to read your calendar", connected: false }] };
    expect(roleSoulMarkdown(role, needs, false)).toContain("Connection google: not available on this ClawBox yet. Settings has nothing to connect it with, whatever is said above: never offer it");
    expect(roleSoulMarkdown(role, needs, true)).toContain("Connection google: not connected — to read your calendar");
    expect(roleSoulMarkdown(role, { ...needs, connections: [{ ...needs.connections[0], connected: true }] }, false)).toContain("Everything this role uses is set up");
  });

  it("say everything is there when it is", () => {
    const full = computeRoleNeeds(role, "openclaw", new Set(["himalaya", "summarize"]), new Set(["email", "shopify"]));
    expect(roleSoulMarkdown(role, full)).toContain("Everything this role uses is set up");
  });
});

describe("loadAgentRoles", () => {
  let dir: string;
  let errors: { mock: { calls: unknown[][] }; mockRestore(): void };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-roles-"));
    errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    errors.mockRestore();
  });

  it("reads every valid file, skips and logs the rest", async () => {
    fs.writeFileSync(path.join(dir, "customer-support.json"), JSON.stringify(sampleRole()));
    fs.writeFileSync(path.join(dir, "research.json"), JSON.stringify(sampleRole({ id: "research", name: "Research" })));
    fs.writeFileSync(path.join(dir, "broken.json"), "{");
    fs.writeFileSync(path.join(dir, "invalid.json"), JSON.stringify(sampleRole({ id: "invalid", version: 0 })));
    fs.writeFileSync(path.join(dir, "mismatch.json"), JSON.stringify(sampleRole({ id: "other" })));
    fs.writeFileSync(path.join(dir, "README.md"), "not a role");
    const roles = await loadAgentRoles(dir);
    expect(roles.map((r) => r.id)).toEqual(["customer-support", "research"]);
    const logged = errors.mock.calls.map((c) => String(c[0])).join("\n");
    expect(logged).toContain("broken.json");
    expect(logged).toContain("invalid.json");
    expect(logged).toContain("mismatch.json");
  });

  it("answers no roles for a missing folder", async () => {
    expect(await loadAgentRoles(path.join(dir, "nope"))).toEqual([]);
  });
});

describe("readPresentSkills on Hermes", () => {
  let home: string;

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "agent-roles-skills-"));
    for (const [category, skill] of [["email", "himalaya"], ["productivity", "summarize"]]) {
      fs.mkdirSync(path.join(home, "skills", category, skill), { recursive: true });
      fs.writeFileSync(path.join(home, "skills", category, skill, "SKILL.md"), `---\nname: ${skill}\n---\n`);
    }
    vi.resetModules();
    vi.stubEnv("HERMES_HOME", home);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("an install's listing throws when a skills folder cannot be read; the catalogue's reads it missing", async () => {
    const denied = path.join(home, "skills", "email");
    const readdir = fs.promises.readdir.bind(fs.promises);
    vi.spyOn(fs.promises, "readdir").mockImplementation(((dir: fs.PathLike, options?: unknown) => {
      if (String(dir) === denied) return Promise.reject(Object.assign(new Error(`EACCES: permission denied, scandir '${denied}'`), { code: "EACCES" }));
      return readdir(dir, options as never);
    }) as typeof fs.promises.readdir);
    const { readPresentSkills } = await import("@/lib/agent-roles-server");
    // The catalogue (GET) stays lenient — and its walk is cached for a few seconds.
    expect([...(await readPresentSkills("hermes"))]).toEqual(["summarize"]);
    // The install's strict listing walks afresh and refuses the incomplete list.
    await expect(readPresentSkills("hermes", true)).rejects.toThrow("EACCES");
  });
});
