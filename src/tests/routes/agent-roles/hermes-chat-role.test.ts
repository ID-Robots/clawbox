import { EventEmitter } from "events";
import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * An agent role's chat on Hermes (TASK-3711): an OWNER turn naming
 * `agent: clawbox-role-<id>` runs on that role's profile — the dashboard
 * session is created (and resumed) there, slash commands and the CLI fallback
 * carry it, and the turn's record is read from the role's own state.db. The
 * owner's tools, model and approvals are kept. A role that is not installed is
 * 404 role_not_installed; anyone but the owner 403 owner_only; an agent that is
 * no role 400 invalid_agent — all before anything is recorded or run.
 */

const openTurnMock = vi.hoisted(() => vi.fn());
const spawnMock = vi.hoisted(() => vi.fn());
const appendMock = vi.hoisted(() => vi.fn());
const slashMock = vi.hoisted(() => vi.fn());
const stateHomes = vi.hoisted(() => [] as Array<string | null | undefined>);
const who = vi.hoisted(() => ({ owner: true }));
const recorded = vi.hoisted(() => ({ ids: new Set<string>(), installedAt: 1 }));

vi.mock("@/lib/hermes-dashboard-turn", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/hermes-dashboard-turn")>()),
  openDashboardTurn: openTurnMock,
}));
vi.mock("@/lib/hermes-slash-exec", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/hermes-slash-exec")>()),
  runHermesSlashCommand: slashMock,
}));
vi.mock("child_process", () => ({ spawn: spawnMock }));
vi.mock("@/lib/harness/transcript-store", () => ({ appendTranscript: appendMock, clearTranscript: vi.fn() }));
vi.mock("@/lib/harness/hermes-turn-record", () => ({
  withHermesStateHome: (home: string | null | undefined, fn: () => unknown) => {
    stateHomes.push(home);
    return fn();
  },
  readHermesTurn: vi.fn(async () => null),
  readHermesUsageMarks: async () => new Set<string>(),
  readHermesBillingProvider: vi.fn(async () => ""),
}));
vi.mock("@/lib/harness/media-root", () => ({
  resolveInMediaRoot: vi.fn(async (p: string) => p),
  chatMediaRoot: vi.fn(async () => `/tmp/clawbox-role-media-${process.pid}`),
  chatGeneratedImageDir: vi.fn(async () => `/tmp/clawbox-role-media-${process.pid}/chat-generated`),
  GENERATED_IMAGE_RETENTION: { maxAgeMs: 1, maxBytes: 1 },
  pruneMediaDir: vi.fn(async () => undefined),
}));
vi.mock("@/lib/hermes-model-options", () => ({
  getModelOptions: vi.fn(async () => null),
  cachedModelOptions: vi.fn(() => null),
  readCurrentFromCli: vi.fn(async () => ({ provider: "", model: "", reasoning: "" })),
  isAllowedProvider: vi.fn(() => true),
  isPairAllowed: vi.fn(() => true),
  shouldEnforcePairing: vi.fn(() => false),
}));
vi.mock("@/lib/org-mode-server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/org-mode-server")>()),
  orgMemberStrictOf: vi.fn(async () => null),
  readOrgMode: vi.fn(async () => false),
}));
vi.mock("@/lib/owner-session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/owner-session")>()),
  personSession: vi.fn(async () => (who.owner ? { username: "owner", isOwner: true } : { username: "maria", isOwner: false })),
}));
vi.mock("@/lib/chat-scope-server", () => ({
  transcriptKeyFor: vi.fn(async (_req: Request, key: unknown) => ({
    ok: true,
    key: typeof key === "string" && key ? key : "desktop",
    principal: { username: "owner", isOwner: true },
  })),
  hermesSessionFor: vi.fn((_who: unknown, id: string) => id),
  noteHermesSession: vi.fn(),
}));
// The record of installed roles (the device store's `agent_roles`).
vi.mock("@/lib/agent-roles-server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/agent-roles-server")>()),
  roleInstalledOn: vi.fn(async (id: string, runtime: string) => runtime === "hermes" && recorded.ids.has(id)),
  roleInstallToken: vi.fn(async (id: string, runtime: string) => (runtime === "hermes" && recorded.ids.has(id) ? recorded.installedAt : null)),
}));

import { POST } from "@/app/setup-api/hermes/chat/route";
import { ROLE_MARKER_FILE } from "@/lib/agent-roles-hermes";
import { readHermesTurn } from "@/lib/harness/hermes-turn-record";
import { getModelOptions, isPairAllowed, readCurrentFromCli, shouldEnforcePairing } from "@/lib/hermes-model-options";

let hermesRoot: string;
let savedHome: string | undefined;
const roleHome = () => path.join(hermesRoot, "profiles", "clawbox-role-research");

function post(body: Record<string, unknown>): Request {
  return new Request("http://localhost/setup-api/hermes/chat", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(body),
  });
}

function fakeTurn() {
  return {
    sessionId: "20261221_100000_abcdef",
    model: "",
    provider: "",
    async run() {
      return { text: "Here are three sources.", reasoning: "", status: "complete" };
    },
    close() {},
  };
}

/** Install the role as the installer leaves it: the profile with its marker, and the record. */
function installResearch(): void {
  fs.mkdirSync(roleHome(), { recursive: true });
  fs.writeFileSync(path.join(roleHome(), ROLE_MARKER_FILE), JSON.stringify({ roleId: "research", agentId: "clawbox-role-research", version: 1 }));
  recorded.ids.add("research");
}

beforeEach(() => {
  hermesRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-roles-chat-"));
  savedHome = process.env.HERMES_HOME;
  process.env.HERMES_HOME = hermesRoot;
  recorded.ids.clear();
  recorded.installedAt = 1;
  who.owner = true;
  stateHomes.length = 0;
  for (const m of [openTurnMock, spawnMock, appendMock, slashMock]) m.mockReset();
  openTurnMock.mockResolvedValue(fakeTurn());
  slashMock.mockResolvedValue({ output: "ok", sessionId: "20261221_100000_abcdef", sessionModel: "", sessionProvider: "" });
});

afterEach(() => {
  if (savedHome === undefined) delete process.env.HERMES_HOME;
  else process.env.HERMES_HOME = savedHome;
  fs.rmSync(hermesRoot, { recursive: true, force: true });
});

describe("an owner turn with agent=clawbox-role-<id>", () => {
  it("runs on that role's profile, with the owner's model, approvals and folder", async () => {
    installResearch();
    const res = await POST(post({ message: "Find three sources on home batteries.", agent: "clawbox-role-research", sessionKey: "clawbox-role-research", model: "deepseek-v4-flash" }));
    expect(res.status).toBe(200);
    expect(openTurnMock).toHaveBeenCalledTimes(1);
    const req = openTurnMock.mock.calls[0][0];
    expect(req.profile).toBe("clawbox-role-research");
    // Not a member of staff's turn: no forced folder, approvals not denied, the composer's model kept.
    expect(req.cwd).toBeUndefined();
    expect(req.denyApprovals).toBeUndefined();
    expect(req.model).toBe("deepseek-v4-flash");
    expect(stateHomes).toEqual([roleHome()]);
  });

  it("resumes its session on the role's profile too", async () => {
    installResearch();
    await POST(post({ message: "And a fourth?", agent: "clawbox-role-research", sessionKey: "clawbox-role-research", sessionId: "20261221_100000_abcdef" }));
    expect(openTurnMock.mock.calls[0][0]).toMatchObject({ profile: "clawbox-role-research", sessionId: "20261221_100000_abcdef" });
  });

  it("runs a slash command on the role's profile", async () => {
    installResearch();
    const res = await POST(post({ message: "/reasoning high", agent: "clawbox-role-research" }));
    expect(res.status).toBe(200);
    expect(slashMock).toHaveBeenCalledWith(expect.objectContaining({ command: "/reasoning high", profile: "clawbox-role-research" }));
  });

  it("falls back to the CLI on the role's profile", async () => {
    installResearch();
    openTurnMock.mockResolvedValue(null);
    spawnMock.mockImplementation(() => {
      throw new Error("spawn stops here");
    });
    await POST(post({ message: "hello", agent: "clawbox-role-research" })).catch(() => undefined);
    expect(spawnMock).toHaveBeenCalled();
    expect((spawnMock.mock.calls[0][1] as string[]).slice(0, 2)).toEqual(["--profile=clawbox-role-research", "chat"]);
  });

  it("adopts a picture the role drew into its own profile's image cache", async () => {
    // A box's layout: the Hermes home is ~/.hermes, which the browse root's guard refuses.
    const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "agent-roles-chat-home-"));
    const savedUserHome = process.env.HOME;
    fs.rmSync(hermesRoot, { recursive: true, force: true });
    hermesRoot = path.join(fakeHome, ".hermes");
    process.env.HOME = fakeHome;
    process.env.HERMES_HOME = hermesRoot;
    try {
      installResearch();
      const drawn = path.join(roleHome(), "cache", "images", "battery.png");
      fs.mkdirSync(path.dirname(drawn), { recursive: true });
      fs.writeFileSync(drawn, Buffer.from("89504e470d0a1a0a0000000d49484452", "hex"));
      vi.mocked(readHermesTurn).mockResolvedValueOnce({ text: "Here is the chart.", generatedImages: [drawn] });
      const res = await POST(post({ message: "Draw the battery prices.", agent: "clawbox-role-research", sessionKey: "clawbox-role-research" }));
      expect(res.status).toBe(200);
      // Copied into the chat's media tree and said as the picture line the bubble lifts.
      expect((await res.json()).text).toMatch(/\nMEDIA:\/tmp\/clawbox-role-media-\d+\/chat-generated\/agent-[\w-]+\.png$/);
    } finally {
      if (savedUserHome === undefined) delete process.env.HOME;
      else process.env.HOME = savedUserHome;
      fs.rmSync(fakeHome, { recursive: true, force: true });
      fs.rmSync(`/tmp/clawbox-role-media-${process.pid}`, { recursive: true, force: true });
    }
  });

  it("on the CLI records the model and provider of the role's own config.yaml, which served it, not the box's", async () => {
    installResearch();
    fs.writeFileSync(path.join(roleHome(), "config.yaml"), "model:\n  default: gpt-5.6-sol\n  provider: openai\n");
    vi.mocked(readCurrentFromCli).mockResolvedValue({ provider: "clawai", model: "deepseek-v4-flash", reasoning: "" });
    openTurnMock.mockResolvedValue(null);
    spawnMock.mockImplementation(() => {
      const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: vi.fn() });
      setImmediate(() => {
        child.stderr.emit("data", Buffer.from("session_id: 20261221_100000_abcdef\n"));
        child.stdout.emit("data", Buffer.from("Here are three sources."));
        child.emit("close", 0);
      });
      return child;
    });
    try {
      const res = await POST(post({ message: "hello", agent: "clawbox-role-research" }));
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ model: "gpt-5.6-sol", provider: "openai" });
    } finally {
      vi.mocked(readCurrentFromCli).mockResolvedValue({ provider: "", model: "", reasoning: "" });
    }
  });

  it.each([
    [{ model: "gpt-5.6-sol" }, 400],
    [{ provider: "openai" }, 409],
  ])("checks %j named alone against the role's own config.yaml, not the main profile's", async (named, mainStatus) => {
    installResearch();
    fs.writeFileSync(path.join(roleHome(), "config.yaml"), "model:\n  default: gpt-5.6-sol\n  provider: openai\n");
    const pairs = new Set(["openai/gpt-5.6-sol", "clawai/deepseek-v4-flash"]);
    vi.mocked(getModelOptions).mockResolvedValue({ current: { provider: "clawai", model: "deepseek-v4-flash" } } as never);
    vi.mocked(shouldEnforcePairing).mockReturnValue(true);
    vi.mocked(isPairAllowed).mockImplementation((_payload, provider, model) => pairs.has(`${provider}/${model}`));
    try {
      expect((await POST(post({ message: "hello", agent: "clawbox-role-research", ...named }))).status).toBe(200);
      expect(openTurnMock).toHaveBeenCalledTimes(1);
      // Without an agent the main profile's provider still decides.
      expect((await POST(post({ message: "hello", ...named }))).status).toBe(mainStatus);
      expect(openTurnMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.mocked(getModelOptions).mockResolvedValue(null as never);
      vi.mocked(shouldEnforcePairing).mockReturnValue(false);
      vi.mocked(isPairAllowed).mockReturnValue(true);
    }
  });

  it("without an agent, the owner's turn is the owner's as before", async () => {
    installResearch();
    await POST(post({ message: "hello" }));
    expect(openTurnMock.mock.calls[0][0].profile).toBeUndefined();
    expect(stateHomes).toEqual([undefined]);
  });
});

describe("refused before anything is recorded or run", () => {
  function expectNothingRan(): void {
    expect(appendMock).not.toHaveBeenCalled();
    expect(openTurnMock).not.toHaveBeenCalled();
    expect(slashMock).not.toHaveBeenCalled();
    expect(spawnMock).not.toHaveBeenCalled();
  }

  it("404 role_not_installed for a role that is not installed", async () => {
    const res = await POST(post({ message: "hello", agent: "clawbox-role-research" }));
    expect(res.status).toBe(404);
    expect((await res.json()).code).toBe("role_not_installed");
    expectNothingRan();
  });

  it("404 role_not_installed once the role is uninstalled (no record), even with a folder left", async () => {
    installResearch();
    recorded.ids.clear();
    expect((await POST(post({ message: "hello", agent: "clawbox-role-research" }))).status).toBe(404);
    expectNothingRan();
  });

  it("404 role_not_installed for a recorded role whose profile has no marker of its own", async () => {
    recorded.ids.add("research");
    fs.mkdirSync(roleHome(), { recursive: true });
    fs.writeFileSync(path.join(roleHome(), ROLE_MARKER_FILE), JSON.stringify({ roleId: "other", agentId: "clawbox-role-other" }));
    expect((await POST(post({ message: "hello", agent: "clawbox-role-research" }))).status).toBe(404);
    expectNothingRan();
  });

  it("409 role_changed when the role was removed and installed again while the turn was prepared", async () => {
    installResearch();
    vi.mocked(getModelOptions).mockImplementationOnce(async () => {
      // The owner removes the role and installs it again: the same profile name, another install.
      recorded.installedAt += 1000;
      return null as never;
    });
    const res = await POST(post({ message: "Find three sources.", agent: "clawbox-role-research", sessionKey: "clawbox-role-research", model: "deepseek-v4-flash" }));
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("role_changed");
    expectNothingRan();
  });

  it("403 owner_only for anyone but the owner", async () => {
    installResearch();
    who.owner = false;
    const res = await POST(post({ message: "hello", agent: "clawbox-role-research" }));
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe("owner_only");
    expectNothingRan();
  });

  it.each(["clawbox-staff-maria", "main", "clawbox-role-../x", 42])("400 invalid_agent for %j", async (agent) => {
    const res = await POST(post({ message: "hello", agent }));
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("invalid_agent");
    expectNothingRan();
  });
});
