import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * /setup-api/agent-roles, …/install, …/uninstall (TASK-3711): the owner's
 * catalogue of ready agents on BOTH runtimes. Needs are computed on the
 * active runtime and never promised; an install creates the agent with the
 * installer of that runtime and records it; an uninstall removes it through
 * the same installer and drops the record. Everyone but the owner is 403
 * owner_only (never 401), and a write from another site 403 cross_origin.
 */

const box = vi.hoisted(() => ({
  root: "",
  store: {} as Record<string, unknown>,
  harness: "openclaw" as "openclaw" | "hermes",
  owner: true as boolean | null,
  openclawAbsent: false,
  hermesHome: "",
  emailConfigured: true,
  harnessFails: false,
  reads: 0,
  /** Which read of the store fails, counted like `reads`; 0 for none. */
  failRead: 0,
  skillsFail: false,
}));
const installOpenclaw = vi.hoisted(() => vi.fn());
const uninstallOpenclaw = vi.hoisted(() => vi.fn());
const installHermes = vi.hoisted(() => vi.fn());
const uninstallHermes = vi.hoisted(() => vi.fn());
/** The marker check: whether the role's profile is proven ClawBox's. */
const markedHermes = vi.hoisted(() => vi.fn());
/** The running Hermes dashboard and its shared restart, for the tests on the real Hermes installer. */
const unclaimedHermes = vi.hoisted(() => vi.fn(async () => false));
const dashboardMainPid = vi.hoisted(() => vi.fn());
const bounceDashboard = vi.hoisted(() => vi.fn());
vi.mock("@/lib/hermes-dashboard-control", () => ({ hermesDashboardMainPid: dashboardMainPid }));
vi.mock("@/lib/hermes-bounce-claim", () => ({ bounceHermesDashboardShared: bounceDashboard }));

const readStore = vi.hoisted(() => (key: string) => {
  box.reads += 1;
  const known = box.reads !== box.failRead;
  return { value: known ? structuredClone(box.store[key]) : undefined, known };
});
vi.mock("@/lib/config-store", () => ({
  get: async (key: string) => readStore(key).value,
  getKnown: async (key: string) => readStore(key),
  set: async (key: string, value: unknown) => {
    box.store[key] = structuredClone(value);
  },
  resolveConfigRoot: () => box.root,
  DATA_DIR: "/nonexistent-data-dir",
}));
vi.mock("@/lib/owner-session", () => ({
  personSession: async () => (box.owner === null ? null : { username: box.owner ? "owner" : "maria", isOwner: box.owner }),
}));
vi.mock("@/lib/harness", () => ({
  getActiveHarness: async () => {
    if (box.harnessFails) throw new Error("harness state unreadable");
    return box.harness;
  },
}));
vi.mock("@/lib/openclaw-config", () => ({
  GatewayNotReadyError: class GatewayNotReadyError extends Error {},
  openclawIsAbsent: () => box.openclawAbsent,
}));
vi.mock("@/lib/hermes-env", () => ({ hermesHome: () => box.hermesHome }));
vi.mock("@/lib/openclaw-skill-info", () => ({
  listSkills: async () => {
    if (box.skillsFail) throw new Error("openclaw skills list timed out");
    return [
      { name: "summarize", eligible: true },
      { name: "himalaya", eligible: false },
    ];
  },
}));
const HERMES_SKILLS = [
  { id: "himalaya", name: "himalaya", enabled: true, incompatible: false },
  { id: "summarize", name: "summarize", enabled: false, incompatible: false },
];
const hermesSkills = vi.hoisted(() => ({ rows: null as Array<Record<string, unknown>> | null }));
vi.mock("@/lib/hermes-skills-server", () => ({
  enumerateInstalledSkills: async () => {
    if (box.skillsFail) throw new Error("the skills folder could not be read");
    return hermesSkills.rows ?? HERMES_SKILLS;
  },
}));
vi.mock("@/lib/email-config", () => ({ getEmailCredentials: async () => (box.emailConfigured ? { address: "a@b.c" } : null) }));
vi.mock("@/lib/agent-roles-openclaw", () => ({ installRoleOnOpenclaw: installOpenclaw, uninstallRoleFromOpenclaw: uninstallOpenclaw }));
vi.mock("@/lib/agent-roles-hermes", () => ({ installRoleOnHermes: installHermes, uninstallRoleFromHermes: uninstallHermes, installedRoleHermesProfile: markedHermes, roleProfileUnclaimed: unclaimedHermes }));

import { GET } from "@/app/setup-api/agent-roles/route";
import { POST as INSTALL } from "@/app/setup-api/agent-roles/install/route";
import { POST as UNINSTALL } from "@/app/setup-api/agent-roles/uninstall/route";
import { holdRoleTurn, roleInstalledOn, withRoleLock } from "@/lib/agent-roles-server";

const ROLE = {
  id: "customer-support",
  version: 2,
  name: "Customer support",
  tagline: "Answers customers kindly.",
  description: "Reads the support inbox and drafts replies.",
  icon: "support_agent",
  persona: { name: "Sam", instructions: "You are Sam." },
  skills: [
    { openclaw: "himalaya", hermes: "himalaya", why: "reads e-mail" },
    { openclaw: "summarize", hermes: "summarize", why: "sums up threads", optional: true },
  ],
  connections: [
    { id: "email", why: "the support inbox" },
    { id: "shopify", why: "order lookups" },
  ],
  firstTask: "Summarise the newest support e-mails.",
};

function req(url: string, init: { method?: string; body?: unknown; origin?: string } = {}): Request {
  return new Request(`http://clawbox.local${url}`, {
    method: init.method ?? "GET",
    headers: { "content-type": "application/json", host: "clawbox.local", ...(init.origin ? { origin: init.origin } : {}) },
    ...(init.body !== undefined ? { body: typeof init.body === "string" ? init.body : JSON.stringify(init.body) } : {}),
  });
}

const install = (body: unknown, origin?: string) => INSTALL(req("/setup-api/agent-roles/install", { method: "POST", body, origin }));
const uninstall = (body: unknown, origin?: string) => UNINSTALL(req("/setup-api/agent-roles/uninstall", { method: "POST", body, origin }));

beforeEach(() => {
  box.root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-roles-routes-"));
  box.hermesHome = path.join(box.root, "hermes-home");
  fs.mkdirSync(box.hermesHome);
  fs.mkdirSync(path.join(box.root, "config", "agent-roles"), { recursive: true });
  fs.writeFileSync(path.join(box.root, "config", "agent-roles", "customer-support.json"), JSON.stringify(ROLE));
  fs.writeFileSync(path.join(box.root, "config", "agent-roles", "broken.json"), "{");
  box.store = {};
  box.harness = "openclaw";
  box.owner = true;
  box.openclawAbsent = false;
  box.emailConfigured = true;
  box.harnessFails = false;
  box.reads = 0;
  box.failRead = 0;
  box.skillsFail = false;
  hermesSkills.rows = null;
  for (const m of [installOpenclaw, uninstallOpenclaw, installHermes, uninstallHermes, markedHermes]) m.mockReset();
  installOpenclaw.mockResolvedValue({ agentId: "clawbox-role-customer-support" });
  installHermes.mockResolvedValue({ profile: "clawbox-role-customer-support", home: "/h" });
  uninstallOpenclaw.mockResolvedValue(undefined);
  uninstallHermes.mockResolvedValue(true);
  unclaimedHermes.mockReset().mockResolvedValue(false);
  markedHermes.mockResolvedValue({ profile: "clawbox-role-customer-support", home: "/h" });
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  fs.rmSync(box.root, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe("GET /setup-api/agent-roles", () => {
  it("lists the valid roles with their agent id and needs on OpenClaw", async () => {
    const res = await GET(req("/setup-api/agent-roles"));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.runtime).toBe("openclaw");
    expect(body.roles).toHaveLength(1);
    expect(body.roles[0]).toMatchObject({ ...ROLE, agentId: "clawbox-role-customer-support", installed: false });
    expect(body.roles[0].needs).toEqual({
      // OpenClaw lists himalaya but cannot run it here: missing, never promised.
      skills: [
        { name: "himalaya", why: "reads e-mail", present: false, optional: false },
        { name: "summarize", why: "sums up threads", present: true, optional: true },
      ],
      // shopify has no integration on the box: always missing.
      connections: [
        { id: "email", why: "the support inbox", connected: true },
        { id: "shopify", why: "order lookups", connected: false },
      ],
    });
  });

  it("computes needs on Hermes when Hermes is the active runtime", async () => {
    box.harness = "hermes";
    box.emailConfigured = false;
    const body = await (await GET(req("/setup-api/agent-roles"))).json();
    expect(body.runtime).toBe("hermes");
    expect(body.roles[0].needs.skills.map((s: { present: boolean }) => s.present)).toEqual([true, false]);
    expect(body.roles[0].needs.connections[0].connected).toBe(false);
  });

  it("on Hermes a skill is present by its folder name, the one the installer links by, never by its frontmatter name", async () => {
    box.harness = "hermes";
    // The folder is mail-reader; its SKILL.md calls it himalaya.
    hermesSkills.rows = [{ id: "mail-reader", name: "himalaya", enabled: true, incompatible: false }];
    const body = await (await GET(req("/setup-api/agent-roles"))).json();
    expect(body.roles[0].needs.skills[0]).toMatchObject({ name: "himalaya", present: false });
    await install({ id: "customer-support" });
    expect(installHermes.mock.calls[0][2]).toEqual([]);
  });

  it.each([[false], [null]])("is the owner's only (%s): 403 owner_only, never 401", async (owner) => {
    box.owner = owner;
    const res = await GET(req("/setup-api/agent-roles"));
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ ok: false, code: "owner_only", retryable: false });
  });
});

describe.each(["openclaw", "hermes"] as const)("install and uninstall on %s", (runtime) => {
  const installer = () => (runtime === "openclaw" ? installOpenclaw : installHermes);
  const remover = () => (runtime === "openclaw" ? uninstallOpenclaw : uninstallHermes);

  beforeEach(() => {
    box.harness = runtime;
  });

  it("installs with that runtime's installer, records it, and lists it installed", async () => {
    const res = await install({ id: "customer-support" });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ ok: true, id: "customer-support", agentId: "clawbox-role-customer-support" });
    expect(body.needs.connections).toEqual([
      { id: "email", why: "the support inbox", connected: true },
      { id: "shopify", why: "order lookups", connected: false },
    ]);
    expect(installer()).toHaveBeenCalledTimes(1);
    const [roleArg, needsArg, skillsArg] = installer().mock.calls[0];
    expect(roleArg).toMatchObject({ id: "customer-support", persona: { name: "Sam" } });
    expect(needsArg).toEqual(body.needs);
    // Only the skills present on this runtime reach the agent.
    expect(skillsArg).toEqual(runtime === "openclaw" ? ["summarize"] : ["himalaya"]);
    expect((runtime === "openclaw" ? installHermes : installOpenclaw)).not.toHaveBeenCalled();
    expect(box.store.agent_roles).toMatchObject({ "customer-support": { [runtime]: { runtime, agentId: "clawbox-role-customer-support", version: 2 } } });
    const listed = await (await GET(req("/setup-api/agent-roles"))).json();
    expect(listed.roles[0].installed).toBe(true);
  });

  it("uninstalls with that runtime's installer and drops the record", async () => {
    await install({ id: "customer-support" });
    const res = await uninstall({ id: "customer-support" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, id: "customer-support", removed: true });
    expect(remover().mock.lastCall![0]).toBe("customer-support");
    expect(box.store.agent_roles).toEqual({});
    expect((await uninstall({ id: "customer-support" })).status).toBe(409);
  });

  it("answers 503 runtime_unavailable when the runtime is not on the box", async () => {
    if (runtime === "openclaw") box.openclawAbsent = true;
    else fs.rmSync(box.hermesHome, { recursive: true });
    const res = await install({ id: "customer-support" });
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ ok: false, code: "runtime_unavailable", retryable: true });
    expect(installer()).not.toHaveBeenCalled();
  });

  it("records nothing when the installer fails, and says it can be retried", async () => {
    installer().mockRejectedValue(new Error("gateway refused"));
    const res = await install({ id: "customer-support" });
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ ok: false, code: "install_failed", retryable: true });
    expect(box.store.agent_roles).toBeUndefined();
  });

  it("installs nothing and says it can be retried when the skills cannot be listed", async () => {
    box.skillsFail = true;
    const res = await install({ id: "customer-support" });
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ ok: false, code: "install_failed", retryable: true });
    expect(installer()).not.toHaveBeenCalled();
    expect(box.store.agent_roles).toBeUndefined();
    // The store's list still answers, every skill missing.
    const listed = await (await GET(req("/setup-api/agent-roles"))).json();
    expect(listed.roles[0].needs.skills.every((skill: { present: boolean }) => !skill.present)).toBe(true);
  });

  it("keeps the record when the removal fails, so it can be retried", async () => {
    await install({ id: "customer-support" });
    remover().mockRejectedValue(new Error("busy"));
    const res = await uninstall({ id: "customer-support" });
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ ok: false, code: "uninstall_failed", retryable: true });
    expect(box.store.agent_roles).toMatchObject({ "customer-support": { [runtime]: { runtime } } });
  });

  it("removes nothing when the role was removed and installed again while the request waited for the lock", async () => {
    await install({ id: "customer-support" });
    const checked = (box.store.agent_roles as Record<string, Record<string, { installedAt: number }>>)["customer-support"][runtime];
    let release = () => {};
    const held = withRoleLock(() => new Promise<void>((resolve) => { release = resolve; }));
    const readsBefore = box.reads;
    const pending = uninstall({ id: "customer-support" });
    // The request has read the record it checks, and waits for the lock.
    await vi.waitFor(() => expect(box.reads).toBeGreaterThan(readsBefore));
    // Meanwhile another removal and a new install of the same role finish.
    const replacement = { ...checked, installedAt: checked.installedAt + 1000 };
    box.store.agent_roles = { "customer-support": { [runtime]: replacement } };
    release();
    await held;
    const res = await pending;
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ ok: false, code: "role_changed", retryable: false });
    expect(remover()).not.toHaveBeenCalled();
    expect(box.store.agent_roles).toEqual({ "customer-support": { [runtime]: replacement } });
  });

  it("removes nothing when the assistant is switched while the request waits for the lock", async () => {
    await install({ id: "customer-support" });
    const { withRoleLock } = await import("@/lib/agent-roles-server");
    const before = structuredClone(box.store.agent_roles);
    let release = () => {};
    const held = withRoleLock(() => new Promise<void>((resolve) => { release = resolve; }));
    const readsBefore = box.reads;
    const pending = uninstall({ id: "customer-support" });
    await vi.waitFor(() => expect(box.reads).toBeGreaterThan(readsBefore));
    box.harness = runtime === "openclaw" ? "hermes" : "openclaw";
    release();
    await held;
    const res = await pending;
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "role_changed" });
    expect(remover()).not.toHaveBeenCalled();
    expect(box.store.agent_roles).toEqual(before);
  });

  // Each read of the store the request makes fails once, in turn (TASK-3935).
  const OTHERS = {
    "bookkeeping-helper": { openclaw: { runtime: "openclaw", agentId: "clawbox-role-bookkeeping-helper", version: 1, installedAt: 5 } },
    "research": { hermes: { runtime: "hermes", agentId: "clawbox-role-research", version: 1, installedAt: 6 } },
  };

  it("one failed read of the store while installing is reported and drops no other role's record", async () => {
    let read = 1;
    for (; ; read += 1) {
      box.store.agent_roles = structuredClone(OTHERS);
      box.failRead = box.reads + read;
      const res = await install({ id: "customer-support" });
      if (box.reads < box.failRead) break;
      expect(box.store.agent_roles).toMatchObject(OTHERS);
      expect(res.status).toBe(500);
      expect(await res.json()).toMatchObject({ ok: false, code: "install_failed", retryable: true });
      expect((await install({ id: "customer-support" })).status).toBe(200);
      expect(box.store.agent_roles).toMatchObject({ ...OTHERS, "customer-support": { [runtime]: { runtime } } });
    }
    expect(read).toBeGreaterThan(1);
  });

  it("one failed read of the store while removing is reported, never a success, and asked again it removes the role", async () => {
    let read = 1;
    for (; ; read += 1) {
      box.failRead = 0;
      box.store.agent_roles = structuredClone(OTHERS);
      await install({ id: "customer-support" });
      box.failRead = box.reads + read;
      const res = await uninstall({ id: "customer-support" });
      if (box.reads < box.failRead) break;
      expect(await res.json()).toMatchObject({ ok: false, code: "uninstall_failed", retryable: true });
      expect(res.status).toBe(500);
      expect(box.store.agent_roles).toMatchObject({ ...OTHERS, "customer-support": { [runtime]: { runtime } } });
      expect((await uninstall({ id: "customer-support" })).status).toBe(200);
      expect(box.store.agent_roles).toEqual(OTHERS);
    }
    expect(read).toBeGreaterThan(1);
  });
});

describe.each(["openclaw", "hermes"] as const)("the files a role made, on %s", (runtime) => {
  const remover = () => (runtime === "openclaw" ? uninstallOpenclaw : uninstallHermes);
  beforeEach(async () => {
    box.harness = runtime;
    await install({ id: "customer-support" });
    if (runtime === "hermes") markedHermes.mockResolvedValue({ profile: "clawbox-role-customer-support", home: "/p" });
  });

  it("the uninstall names the folder they are kept in", async () => {
    remover().mockResolvedValue("Documents/Agent roles/Customer support 2026-12-23");
    expect(await (await uninstall({ id: "customer-support" })).json()).toEqual({
      ok: true, id: "customer-support", removed: true, kept: "Documents/Agent roles/Customer support 2026-12-23",
    });
  });

  it("an uninstall that could not keep them says so, leaves the role installed as it was, and works when asked again", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const before = structuredClone(box.store.agent_roles);
    remover().mockRejectedValueOnce(Object.assign(new Error("ENOSPC"), { name: "RoleFilesNotKeptError" }));
    const res = await uninstall({ id: "customer-support" });
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ ok: false, code: "files_not_kept", retryable: true, error: expect.stringContaining("none of them was removed") });
    expect(box.store.agent_roles).toEqual(before);
    expect(await roleInstalledOn("customer-support", runtime)).toBe(true);
    expect((await uninstall({ id: "customer-support" })).status).toBe(200);
    expect(box.store.agent_roles).toEqual({});
  });

  it("files that would be deleted for their text are named, the role stays installed as it was, and it goes on with the files that were confirmed", async () => {
    const before = structuredClone(box.store.agent_roles);
    const { RoleFilesToConfirmError } = await import("@/lib/agent-role-files");
    remover().mockRejectedValueOnce(new RoleFilesToConfirmError(["notes/meeting.md"]));
    const res = await uninstall({ id: "customer-support" });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ ok: false, code: "files_to_confirm", retryable: false, files: ["notes/meeting.md"], error: expect.stringContaining("nothing was removed yet") });
    expect(box.store.agent_roles).toEqual(before);
    expect(await roleInstalledOn("customer-support", runtime)).toBe(true);
    const { installedAt: install } = (box.store.agent_roles as Record<string, Record<string, { installedAt: number }>>)["customer-support"][runtime];
    expect((await uninstall({ id: "customer-support", deleteFiles: ["notes/meeting.md"], runtime, install })).status).toBe(200);
    expect(remover().mock.lastCall!.at(-1)).toEqual(["notes/meeting.md"]);
    expect(box.store.agent_roles).toEqual({});
  });

  it.each([["installed again", true], ["installed again", false], ["on the other runtime by now", true], ["on the other runtime by now", false]])("a confirmation shown for a role that is %s is refused, nothing is removed, and the next request is asked anew (named: %s)", async (since, names) => {
    const { RoleFilesToConfirmError } = await import("@/lib/agent-role-files");
    const other = runtime === "openclaw" ? "hermes" : "openclaw";
    const removers = { openclaw: uninstallOpenclaw, hermes: uninstallHermes };
    const stored = () => (box.store.agent_roles as Record<string, Record<string, { runtime: string; installedAt: number }>>)["customer-support"];
    // What the page's list named: the dialog was shown for it.
    const shown = names ? { runtime, install: stored()[runtime].installedAt } : {};
    remover().mockRejectedValueOnce(new RoleFilesToConfirmError(["notes/meeting.md"]));
    expect((await uninstall({ id: "customer-support", ...shown })).status).toBe(409);
    const records = stored();
    if (since === "installed again") records[runtime].installedAt += 5000;
    else {
      // Even with the very same install time.
      records[other] = { ...records[runtime], runtime: other };
      box.harness = other;
    }
    const before = structuredClone(box.store.agent_roles);
    const calls = () => Object.values(removers).map((one) => one.mock.calls.length);
    const called = calls();
    // With the list, and without one: the first question is held to the install it named too.
    for (const files of names ? [{ deleteFiles: ["notes/meeting.md"] }, {}] : [{ deleteFiles: ["notes/meeting.md"] }]) {
      const res = await uninstall({ id: "customer-support", ...files, ...shown });
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ ok: false, code: "role_changed", retryable: false });
    }
    expect(calls()).toEqual(called);
    expect(box.store.agent_roles).toEqual(before);
    // The same files in the install that is there now: asked anew, then removed.
    const now = box.harness as keyof typeof removers;
    removers[now].mockRejectedValueOnce(new RoleFilesToConfirmError(["notes/meeting.md"]));
    expect(await (await uninstall({ id: "customer-support" })).json()).toMatchObject({ code: "files_to_confirm", files: ["notes/meeting.md"] });
    expect((await uninstall({ id: "customer-support", deleteFiles: ["notes/meeting.md"], runtime: now, install: stored()[now].installedAt })).status).toBe(200);
  });

  it.each(["the same", "installed again", "on the other runtime by now"])("a list of files that does not name both the install and the runtime it was shown for is refused, whatever was asked before (%s)", async (since) => {
    const { RoleFilesToConfirmError } = await import("@/lib/agent-role-files");
    const removers = { openclaw: uninstallOpenclaw, hermes: uninstallHermes };
    const stored = () => (box.store.agent_roles as Record<string, Record<string, { installedAt: number }>>)["customer-support"];
    const shown = () => ({ runtime: box.harness, install: stored()[box.harness].installedAt });
    const files = ["home/.env"];
    const ask = async () => {
      removers[box.harness].mockRejectedValueOnce(new RoleFilesToConfirmError(files));
      expect(await (await uninstall({ id: "customer-support" })).json()).toMatchObject({ code: "files_to_confirm", files });
    };
    stored()[runtime].installedAt = 2000;
    const first = shown();
    await ask();
    if (since !== "the same") {
      // Another page removes it, it is installed anew, and the server restarts: what it held in memory is gone.
      expect((await uninstall({ id: "customer-support", deleteFiles: files, ...first })).status).toBe(200);
      if (since !== "installed again") box.harness = runtime === "openclaw" ? "hermes" : "openclaw";
      expect((await install({ id: "customer-support" })).status).toBe(200);
      stored()[box.harness].installedAt = 3000;
      (globalThis as unknown as Record<symbol, Map<string, unknown> | undefined>)[Symbol.for("clawbox.process-store")]?.clear();
      // The other page is asked about the same file there.
      await ask();
    }
    const now = shown();
    const before = structuredClone(box.store.agent_roles);
    const calls = () => Object.values(removers).map((one) => one.mock.calls.length);
    const called = calls();
    for (const as of [{}, { runtime: now.runtime }, { install: now.install }, { runtime: null, install: null }, ...(since === "the same" ? [] : [first])]) {
      const res = await uninstall({ id: "customer-support", deleteFiles: files, ...as });
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ ok: false, code: "role_changed", retryable: false });
    }
    expect(calls()).toEqual(called);
    expect(box.store.agent_roles).toEqual(before);
    expect((await uninstall({ id: "customer-support", deleteFiles: files, ...now })).status).toBe(200);
    expect(removers[box.harness].mock.lastCall!.at(-1)).toEqual(files);
  });
});

it("keeps the record and says nothing was removed when the Hermes remover left a profile its marker does not prove", async () => {
  box.harness = "hermes";
  await install({ id: "customer-support" });
  markedHermes.mockResolvedValue(null);
  uninstallHermes.mockResolvedValue(false);
  const res = await uninstall({ id: "customer-support" });
  expect(res.status).toBe(409);
  const body = await res.json();
  expect(body).toMatchObject({ ok: false, code: "profile_conflict", retryable: false });
  expect(body.removed).toBeUndefined();
  expect(body.error).toContain("nothing was removed");
  expect(box.store.agent_roles).toMatchObject({ "customer-support": { hermes: { runtime: "hermes", agentId: "clawbox-role-customer-support" } } });
  // Nothing was taken apart, so the record is not marked as being removed either.
  expect((box.store.agent_roles as Record<string, Record<string, object>>)["customer-support"].hermes).not.toHaveProperty("removing");
  expect((await (await GET(req("/setup-api/agent-roles"))).json()).roles[0].installed).toBe(true);
});

it("withdraws a Hermes role before taking its profile apart: a removal cut short leaves it not installed for chat, and asking again finishes it", async () => {
  box.harness = "hermes";
  await install({ id: "customer-support" });
  expect(await roleInstalledOn("customer-support", "hermes")).toBe(true);
  let duringTeardown: boolean | undefined;
  uninstallHermes.mockImplementationOnce(async () => {
    duringTeardown = await roleInstalledOn("customer-support", "hermes");
    throw new Error("EBUSY: resource busy or locked, rmdir 'skills'");
  });
  expect((await uninstall({ id: "customer-support" })).status).toBe(500);
  expect(duringTeardown).toBe(false);
  expect(await roleInstalledOn("customer-support", "hermes")).toBe(false);
  // Still recorded, so the store offers the uninstall again, and it finishes.
  expect((await (await GET(req("/setup-api/agent-roles"))).json()).roles[0].installed).toBe(true);
  expect(await (await uninstall({ id: "customer-support" })).json()).toEqual({ ok: true, id: "customer-support", removed: true });
  expect(uninstallHermes).toHaveBeenCalledTimes(2);
  expect(box.store.agent_roles).toEqual({});
});

it("a Hermes Update or Uninstall while a turn of the role runs answers 409 role_busy and changes nothing; once the turn ends both work", async () => {
  box.harness = "hermes";
  await install({ id: "customer-support" });
  const before = structuredClone(box.store);
  for (const m of [installHermes, uninstallHermes, markedHermes]) m.mockClear();
  const release = holdRoleTurn("customer-support");
  try {
    for (const res of [await install({ id: "customer-support" }), await uninstall({ id: "customer-support" })]) {
      expect(res.status).toBe(409);
      const body = await res.json();
      expect(body).toMatchObject({ ok: false, code: "role_busy", retryable: true });
      expect(body.error).toContain("press Stop");
    }
    expect(installHermes).not.toHaveBeenCalled();
    expect(uninstallHermes).not.toHaveBeenCalled();
    expect(markedHermes).not.toHaveBeenCalled();
    expect(box.store).toEqual(before);
  } finally {
    release();
  }
  expect((await install({ id: "customer-support" })).status).toBe(200);
  expect(await (await uninstall({ id: "customer-support" })).json()).toEqual({ ok: true, id: "customer-support", removed: true });
});

it("an uninstall while a scheduled job of a Hermes role runs answers 409 role_busy and leaves the role installed as it was", async () => {
  box.harness = "hermes";
  await install({ id: "customer-support" });
  const before = structuredClone(box.store.agent_roles);
  uninstallHermes.mockRejectedValueOnce(Object.assign(new Error("a job is running"), { name: "RoleJobRunningError" }));
  const res = await uninstall({ id: "customer-support" });
  expect(res.status).toBe(409);
  expect(await res.json()).toMatchObject({ ok: false, code: "role_busy", retryable: true });
  expect(box.store.agent_roles).toEqual(before);
  expect((await uninstall({ id: "customer-support" })).status).toBe(200);
});

it("one failed read of the store while a refused uninstall puts the record back leaves the role installed, with the reason said (TASK-3935)", async () => {
  box.harness = "hermes";
  await install({ id: "customer-support" });
  const before = structuredClone(box.store.agent_roles);
  uninstallHermes.mockImplementationOnce(async () => {
    box.failRead = box.reads + 1;
    throw Object.assign(new Error("a job is running"), { name: "RoleJobRunningError" });
  });
  const res = await uninstall({ id: "customer-support" });
  expect(box.reads).toBeGreaterThanOrEqual(box.failRead);
  expect(await res.json()).toMatchObject({ ok: false, code: "role_busy", retryable: true });
  expect(box.store.agent_roles).toEqual(before);
  expect(await roleInstalledOn("customer-support", "hermes")).toBe(true);
});

it("an uninstall that cannot read the jobs of a Hermes role leaves the role installed as it was (TASK-3935)", async () => {
  box.harness = "hermes";
  await install({ id: "customer-support" });
  const before = structuredClone(box.store.agent_roles);
  uninstallHermes.mockRejectedValueOnce(Object.assign(new Error("not read"), { name: "RoleJobsNotReadError" }));
  const res = await uninstall({ id: "customer-support" });
  expect(res.status).toBe(500);
  expect(await res.json()).toMatchObject({ ok: false, code: "uninstall_failed", retryable: true });
  expect(box.store.agent_roles).toEqual(before);
});

it("a Hermes refresh that fails midway leaves the role refused until Update is asked again", async () => {
  box.harness = "hermes";
  await install({ id: "customer-support" });
  const before = structuredClone(box.store);
  // A refresh that fails before it changes anything leaves the role as it was:
  // skills that cannot be listed, and a profile its marker does not prove.
  box.skillsFail = true;
  expect((await install({ id: "customer-support" })).status).toBe(500);
  box.skillsFail = false;
  markedHermes.mockResolvedValueOnce(null);
  installHermes.mockRejectedValueOnce(Object.assign(new Error("not made by ClawBox"), { name: "RoleProfileConflictError" }));
  expect((await install({ id: "customer-support" })).status).toBe(409);
  expect(box.store).toEqual(before);
  expect(await roleInstalledOn("customer-support", "hermes")).toBe(true);
  // One that throws while it changes the profile leaves it withdrawn.
  let duringRefresh: boolean | undefined;
  installHermes.mockImplementationOnce(async () => {
    duringRefresh = await roleInstalledOn("customer-support", "hermes");
    throw new Error("EIO: i/o error, write 'config.yaml'");
  });
  expect((await install({ id: "customer-support" })).status).toBe(500);
  expect(duringRefresh).toBe(false);
  expect(await roleInstalledOn("customer-support", "hermes")).toBe(false);
  // Still recorded, so the store offers Update again, which makes it whole.
  expect((await (await GET(req("/setup-api/agent-roles"))).json()).roles[0].installed).toBe(true);
  expect((await install({ id: "customer-support" })).status).toBe(200);
  expect(await roleInstalledOn("customer-support", "hermes")).toBe(true);
});

it("an install over a Hermes role whose removal was cut short makes it installed again", async () => {
  box.harness = "hermes";
  await install({ id: "customer-support" });
  uninstallHermes.mockRejectedValueOnce(new Error("EBUSY: resource busy or locked, rmdir 'skills'"));
  expect((await uninstall({ id: "customer-support" })).status).toBe(500);
  expect(await roleInstalledOn("customer-support", "hermes")).toBe(false);
  expect((await install({ id: "customer-support" })).status).toBe(200);
  expect(await roleInstalledOn("customer-support", "hermes")).toBe(true);
});

/** The routes on the real Hermes installer and a real profile folder. */
async function onRealHermes(): Promise<void> {
  box.harness = "hermes";
  const real = await vi.importActual<typeof import("@/lib/agent-roles-hermes")>("@/lib/agent-roles-hermes");
  installHermes.mockImplementation(real.installRoleOnHermes);
  uninstallHermes.mockImplementation(real.uninstallRoleFromHermes);
  markedHermes.mockImplementation(real.installedRoleHermesProfile);
  unclaimedHermes.mockImplementation((real.roleProfileUnclaimed as never) ?? (async () => false));
  dashboardMainPid.mockReset().mockResolvedValue({ read: true, pid: process.pid });
  bounceDashboard.mockReset().mockResolvedValue("failed");
  vi.spyOn(console, "log").mockImplementation(() => undefined);
}

describe("a Hermes role whose profile is gone while its record says installed", () => {
  const record = () => (box.store.agent_roles as Record<string, Record<string, { installedAt: number; removing?: true }>>)["customer-support"].hermes;
  const profile = () => path.join(box.hermesHome, "profiles", "clawbox-role-customer-support");
  const ownerConfig = () => path.join(box.hermesHome, "config.yaml");

  beforeEach(onRealHermes);

  it.each(["gone", "empty"])("(%s) is refused by chat while a rebuild has not finished, and is a new install once one has", async (left) => {
    expect((await install({ id: "customer-support" })).status).toBe(200);
    const first = record().installedAt;
    fs.rmSync(profile(), { recursive: true });
    if (left === "empty") fs.mkdirSync(profile());
    // The rebuild writes the marker, then cannot read the owner's config.
    fs.mkdirSync(ownerConfig());
    expect((await install({ id: "customer-support" })).status).toBe(500);
    expect(fs.readdirSync(profile())).toContain(".clawbox-role.json");
    expect(await roleInstalledOn("customer-support", "hermes")).toBe(false);
    fs.rmdirSync(ownerConfig());
    await new Promise((resolve) => setTimeout(resolve, 2));
    expect((await install({ id: "customer-support" })).status).toBe(200);
    expect(await roleInstalledOn("customer-support", "hermes")).toBe(true);
    expect(record().installedAt).toBeGreaterThan(first);
  });

  it("the owner's uninstall puts what the role made in its home and its skills aside, unasked, and says where", async () => {
    vi.stubEnv("FILES_ROOT", path.join(box.root, "owner"));
    fs.mkdirSync(path.join(box.root, "owner"));
    dashboardMainPid.mockResolvedValue(null);
    await install({ id: "customer-support" });
    const files = ["home/work/requirements.prod.lock", "skills/.drafts/api/requirements.dev.lock", "skills/custom/DESCRIPTION.md", "home/.cache/uv/reports-v1/budget.csv", "skills/.hub/index-cache/my_project_notes.json"];
    for (const rel of files) {
      fs.mkdirSync(path.dirname(path.join(profile(), rel)), { recursive: true });
      fs.writeFileSync(path.join(profile(), rel), "my own work\n");
    }
    const res = await uninstall({ id: "customer-support" });
    expect(res.status).toBe(200);
    const { kept } = (await res.json()) as { kept: string };
    for (const rel of files) expect(fs.readFileSync(path.join(box.root, "owner", kept, rel), "utf-8")).toBe("my own work\n");
    expect(fs.existsSync(profile())).toBe(false);
    vi.unstubAllEnvs();
  });

  it("keeps its record as it was when the folder is somebody else's", async () => {
    await install({ id: "customer-support" });
    const before = structuredClone(box.store);
    fs.rmSync(profile(), { recursive: true });
    fs.mkdirSync(profile());
    fs.writeFileSync(path.join(profile(), "config.yaml"), "mine: true\n");
    expect((await install({ id: "customer-support" })).status).toBe(409);
    expect(box.store).toEqual(before);
  });
});

it("the list says which installed Hermes role is still being removed, so nothing offers a chat with it", async () => {
  box.harness = "hermes";
  await install({ id: "customer-support" });
  const listed = async () => (await (await GET(req("/setup-api/agent-roles"))).json()).roles[0];
  expect(await listed()).not.toHaveProperty("removing");
  uninstallHermes.mockRejectedValueOnce(new Error("EBUSY: resource busy or locked, rmdir 'skills'"));
  await uninstall({ id: "customer-support" });
  expect(await listed()).toMatchObject({ installed: true, removing: true });
});

// This process stands in for the dashboard, which keeps the role's state.db open after its files are gone.
describe.skipIf(!fs.existsSync("/proc/self/fd"))("a Hermes Update and the dashboard that still holds the profile", () => {
  const record = () => (box.store.agent_roles as Record<string, Record<string, { removing?: true }>>)["customer-support"].hermes;
  const profile = () => path.join(box.hermesHome, "profiles", "clawbox-role-customer-support");
  let fd = -1;

  beforeEach(async () => {
    await onRealHermes();
    expect((await install({ id: "customer-support" })).status).toBe(200);
    fs.writeFileSync(path.join(profile(), "state.db"), "");
    fd = fs.openSync(path.join(profile(), "state.db"), "r");
  });

  afterEach(() => {
    if (fd >= 0) fs.closeSync(fd);
    fd = -1;
  });

  it("after an uninstall it did not confirm: restarts it before anything is rebuilt, and is 503 not_live, still being removed, until it does", async () => {
    expect((await uninstall({ id: "customer-support" })).status).toBe(503);
    expect(bounceDashboard).toHaveBeenCalledTimes(1);
    expect(record().removing).toBe(true);

    const refused = await install({ id: "customer-support" });
    expect(refused.status).toBe(503);
    expect(await refused.json()).toMatchObject({ ok: false, code: "not_live", retryable: true });
    expect(bounceDashboard).toHaveBeenCalledTimes(2);
    expect(record().removing).toBe(true);
    expect(await roleInstalledOn("customer-support", "hermes")).toBe(false);
    expect(fs.readdirSync(profile())).toEqual([".clawbox-role.json"]);

    // The restart works again: the dashboard lets go, and the role is installed.
    bounceDashboard.mockImplementation(async () => {
      fs.closeSync(fd);
      fd = -1;
      return "restarted";
    });
    expect((await install({ id: "customer-support" })).status).toBe(200);
    expect(bounceDashboard).toHaveBeenCalledTimes(3);
    expect(record()).not.toHaveProperty("removing");
    expect(fs.existsSync(path.join(profile(), "SOUL.md"))).toBe(true);
  });

  it("of a role whose profile was deleted from under it: restarts it first too, being removed until it does", async () => {
    fs.rmSync(profile(), { recursive: true });
    expect((await install({ id: "customer-support" })).status).toBe(503);
    expect(bounceDashboard).toHaveBeenCalledTimes(1);
    expect(record().removing).toBe(true);
    expect(fs.existsSync(profile())).toBe(false);
  });

  it("of a healthy role never restarts it, although it has the role's state.db open", async () => {
    expect((await install({ id: "customer-support" })).status).toBe(200);
    expect(bounceDashboard).not.toHaveBeenCalled();
    expect(record()).not.toHaveProperty("removing");
  });
});

describe("the identity of a Hermes install: what a role tab's reset and Stop name", () => {
  const record = () => (box.store.agent_roles as Record<string, Record<string, { installedAt: number; removing?: true }>>)["customer-support"].hermes;
  const listed = async () => (await (await GET(req("/setup-api/agent-roles"))).json()).roles[0] as { installed: boolean; install?: number };
  let now = 0;

  beforeEach(() => {
    box.harness = "hermes";
    now = 1_700_000_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => (now += 1000));
  });

  it("is listed for an installed role, and only then", async () => {
    expect(await listed()).not.toHaveProperty("install");
    await install({ id: "customer-support" });
    expect(await listed()).toMatchObject({ installed: true, install: record().installedAt });
  });

  it("is kept by an Update of the same profile, so a tab open on it keeps working", async () => {
    await install({ id: "customer-support" });
    const first = record().installedAt;
    expect((await install({ id: "customer-support" })).status).toBe(200);
    expect(record().installedAt).toBe(first);
    expect((await listed()).install).toBe(first);
  });

  it("is new for an install after an uninstall", async () => {
    await install({ id: "customer-support" });
    const first = record().installedAt;
    await uninstall({ id: "customer-support" });
    await install({ id: "customer-support" });
    expect(record().installedAt).toBeGreaterThan(first);
  });

  it("is new when the profile is made again, although a record was there", async () => {
    await install({ id: "customer-support" });
    const first = record().installedAt;
    // The record outlived its profile: the marker no longer proves one.
    markedHermes.mockResolvedValue(null);
    await install({ id: "customer-support" });
    expect(record().installedAt).toBeGreaterThan(first);
  });

  it("is new for an Update asked again after one cut short, which may have lost the sessions", async () => {
    await install({ id: "customer-support" });
    const first = record().installedAt;
    installHermes.mockRejectedValueOnce(new Error("EIO: i/o error, write 'config.yaml'"));
    expect((await install({ id: "customer-support" })).status).toBe(500);
    expect(record().removing).toBe(true);
    expect(record().installedAt).toBe(first);
    expect((await install({ id: "customer-support" })).status).toBe(200);
    expect(record().installedAt).toBeGreaterThan(first);
  });
});

describe("OpenClaw: a restart the gateway did not confirm is not a success", () => {
  const notLive = () => Object.assign(new Error("clawbox-role-customer-support is saved, but the gateway did not confirm the restart"), { name: "RoleNotLiveError" });

  beforeEach(() => {
    box.harness = "openclaw";
  });

  it("an install answers saved-but-not-live, records nothing, and installs once asking again restarts it", async () => {
    installOpenclaw.mockRejectedValueOnce(notLive());
    const res = await install({ id: "customer-support" });
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body).toMatchObject({ ok: false, code: "not_live", retryable: true });
    expect(body.error).toContain("saved");
    expect(box.store.agent_roles).toBeUndefined();
    expect((await (await GET(req("/setup-api/agent-roles"))).json()).roles[0].installed).toBe(false);
    const again = await install({ id: "customer-support" });
    expect(again.status).toBe(200);
    expect(installOpenclaw).toHaveBeenCalledTimes(2);
    expect(box.store.agent_roles).toMatchObject({ "customer-support": { openclaw: { runtime: "openclaw" } } });
  });

  it("an uninstall answers withdrawn-but-not-live, keeps the record, and removes it once asking again restarts it", async () => {
    await install({ id: "customer-support" });
    uninstallOpenclaw.mockRejectedValueOnce(notLive());
    const res = await uninstall({ id: "customer-support" });
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ ok: false, code: "not_live", retryable: true });
    expect(box.store.agent_roles).toMatchObject({ "customer-support": { openclaw: { runtime: "openclaw" } } });
    const again = await uninstall({ id: "customer-support" });
    expect(await again.json()).toEqual({ ok: true, id: "customer-support", removed: true });
    expect(uninstallOpenclaw).toHaveBeenCalledTimes(2);
    expect(box.store.agent_roles).toEqual({});
  });
});

describe("a role on both runtimes of one box", () => {
  const listedInstalled = async () => (await (await GET(req("/setup-api/agent-roles"))).json()).roles[0].installed;

  it("installing on Hermes then OpenClaw keeps both records, and each runtime lists it installed", async () => {
    box.harness = "hermes";
    expect((await install({ id: "customer-support" })).status).toBe(200);
    box.harness = "openclaw";
    expect((await install({ id: "customer-support" })).status).toBe(200);
    expect(box.store.agent_roles).toMatchObject({
      "customer-support": {
        hermes: { runtime: "hermes", agentId: "clawbox-role-customer-support" },
        openclaw: { runtime: "openclaw", agentId: "clawbox-role-customer-support" },
      },
    });
    expect(await listedInstalled()).toBe(true);
    box.harness = "hermes";
    expect(await listedInstalled()).toBe(true);
  });

  it("uninstalling on one runtime drops only that runtime's record; the other can still be removed", async () => {
    box.harness = "openclaw";
    await install({ id: "customer-support" });
    box.harness = "hermes";
    await install({ id: "customer-support" });
    const res = await uninstall({ id: "customer-support" });
    expect(await res.json()).toEqual({ ok: true, id: "customer-support", removed: true });
    expect(uninstallHermes).toHaveBeenCalledWith("customer-support", undefined, []);
    expect(box.store.agent_roles).toEqual({ "customer-support": { openclaw: expect.objectContaining({ runtime: "openclaw" }) } });
    expect(await listedInstalled()).toBe(false);
    box.harness = "openclaw";
    expect(await listedInstalled()).toBe(true);
    expect((await uninstall({ id: "customer-support" })).status).toBe(200);
    expect(uninstallOpenclaw).toHaveBeenCalledWith("customer-support", []);
    expect(box.store.agent_roles).toEqual({});
  });

  it("still reads the older one-record shape as installed on its runtime", async () => {
    box.store.agent_roles = { "customer-support": { runtime: "hermes", agentId: "clawbox-role-customer-support", version: 1, installedAt: 1 } };
    box.harness = "openclaw";
    expect(await listedInstalled()).toBe(false);
    await install({ id: "customer-support" });
    expect(box.store.agent_roles).toMatchObject({ "customer-support": { hermes: { runtime: "hermes", version: 1 }, openclaw: { runtime: "openclaw", version: 2 } } });
    box.store.agent_roles = { "customer-support": { runtime: "hermes", agentId: "clawbox-role-customer-support", version: 1, installedAt: 1 } };
    box.harness = "hermes";
    expect(await listedInstalled()).toBe(true);
    expect((await uninstall({ id: "customer-support" })).status).toBe(200);
    expect(box.store.agent_roles).toEqual({});
  });
});

describe("refusals", () => {
  it.each([
    [{ id: "../etc" }],
    [{ id: "Customer" }],
    [{}],
    ["not json"],
  ])("400 invalid_role_id for %j, before anything is touched", async (body) => {
    for (const call of [install, uninstall]) {
      const res = await call(body);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ ok: false, code: "invalid_role_id", retryable: false });
    }
    expect(installOpenclaw).not.toHaveBeenCalled();
  });

  it("404 unknown_role for a role with no file (or an invalid one)", async () => {
    for (const id of ["no-such-role", "broken"]) {
      expect((await install({ id })).status).toBe(404);
      const res = await uninstall({ id });
      expect(res.status).toBe(404);
      expect((await res.json()).code).toBe("unknown_role");
    }
  });

  it("409 not_installed for a known role that is not installed, also when it is installed on the other runtime", async () => {
    expect((await uninstall({ id: "customer-support" })).status).toBe(409);
    box.harness = "hermes";
    await install({ id: "customer-support" });
    box.harness = "openclaw";
    const res = await uninstall({ id: "customer-support" });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ ok: false, code: "not_installed", retryable: false });
    expect(uninstallOpenclaw).not.toHaveBeenCalled();
  });

  it("answers the roles error shape, retryable, when a step before the lock throws", async () => {
    await install({ id: "customer-support" });
    box.harnessFails = true;
    const installed = await install({ id: "customer-support" });
    expect(installed.status).toBe(500);
    expect(await installed.json()).toMatchObject({ ok: false, code: "install_failed", retryable: true });
    const removed = await uninstall({ id: "customer-support" });
    expect(removed.status).toBe(500);
    expect(await removed.json()).toMatchObject({ ok: false, code: "uninstall_failed", retryable: true });
    expect(installOpenclaw).toHaveBeenCalledTimes(1);
    expect(uninstallOpenclaw).not.toHaveBeenCalled();
  });

  it("a recorded role whose file is gone can still be removed", async () => {
    await install({ id: "customer-support" });
    fs.rmSync(path.join(box.root, "config", "agent-roles", "customer-support.json"));
    expect((await uninstall({ id: "customer-support" })).status).toBe(200);
  });

  it("403 owner_only for anyone but the owner, and 403 cross_origin for another site", async () => {
    box.owner = false;
    expect((await (await install({ id: "customer-support" })).json()).code).toBe("owner_only");
    expect((await (await uninstall({ id: "customer-support" })).json()).code).toBe("owner_only");
    box.owner = true;
    const res = await install({ id: "customer-support" }, "https://evil.example");
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe("cross_origin");
    expect((await uninstall({ id: "customer-support" }, "https://evil.example")).status).toBe(403);
    expect(installOpenclaw).not.toHaveBeenCalled();
  });
});

describe("the route files", () => {
  it("are dynamic and use no store guard", () => {
    for (const file of ["route.ts", "install/route.ts", "uninstall/route.ts"]) {
      const src = fs.readFileSync(path.join(process.cwd(), "src/app/setup-api/agent-roles", file), "utf-8");
      expect(src).toMatch(/^export const dynamic = "force-dynamic";/m);
      expect(src).not.toMatch(/openclawAppsGuard|hermesSkillsGuard/);
    }
  });
});
