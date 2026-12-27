/**
 * /setup-api/coding-agent/settings — the coding TEAM's parameters, the one
 * door through which the ASSISTANT may change a coding-agent setting
 * (src/lib/coding-settings-patch.ts).
 *
 * The properties under test: the owner's cookie and the MCP bearer are both
 * admitted, a signed-in non-owner is 403 `owner_only`, every field the enable
 * route keeps for the owner's consent is refused HERE by name (400, naming
 * the Settings page) with nothing written, every settable field round-trips
 * through the enable route's own setter, a bad value is refused whole before
 * any setter runs, and the history setting hands Claude Code's transcript
 * period back the way the enable route does.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "fs";
import path from "path";
import { createSessionCookie } from "@/lib/auth";
import { applyRoleModelsPatch, type RoleModels } from "@/lib/coding-role-models";
import { saveEnv } from "@/tests/helpers/env";
import { installSessionFixture, type SessionFixture } from "@/tests/helpers/session";

const setters = vi.hoisted(() => ({
  setEffort: vi.fn(),
  setRoleModels: vi.fn(),
  setMachineSettings: vi.fn(),
  setReviewPass: vi.fn(),
  setAcceptanceChecks: vi.fn(),
  setAcceptanceMinFiles: vi.fn(),
  setAutoPr: vi.fn(),
  setAutoMerge: vi.fn(),
  setPrBodyIncludesTask: vi.fn(),
  setTeamDynamic: vi.fn(),
  setTeamsAtOnce: vi.fn(),
  setTeamsPerProject: vi.fn(),
  setMaxParallelRuns: vi.fn(),
  setHistoryRetention: vi.fn(),
  setGenerateMedia: vi.fn(),
  setCodingGitAuthor: vi.fn(),
  setReviewRounds: vi.fn(),
  setProjectReviewRounds: vi.fn(),
  setReviewBots: vi.fn(),
  // The owner-only setters: the test proves none of them is ever reached.
  setCodingAgentEnabled: vi.fn(),
  setDefaultDirectory: vi.fn(),
  setCodingProvider: vi.fn(),
  setConnectedProviders: vi.fn(),
  setRealBrowser: vi.fn(),
  setSetupComplete: vi.fn(),
  clearHarnessFault: vi.fn(),
}));
const getStatus = vi.hoisted(() => vi.fn());
// The stored acceptance size: the assistant may lower it, never raise it.
const getAcceptanceMinFiles = vi.hoisted(() => vi.fn(async () => 3));
// The finish steps' store and plan (src/lib/coding-finish-steps-run.ts).
const finish = vi.hoisted(() => ({
  setFinishStepsSwitch: vi.fn(async (on: boolean) => on),
  setProjectFinishSteps: vi.fn(async () => ({ steps: {}, custom: [] })),
  readProjectFinishSteps: vi.fn(async () => ({ steps: {} as Record<string, { off?: boolean }>, custom: [] })),
  projectFinishStepsPlan: vi.fn(async () => [
    { id: "node-test", name: "Tests", command: "npm test", phase: "test", source: "detected", tool: "npm", enabled: true, detectedCommand: null },
  ]),
}));
vi.mock("@/lib/coding-finish-steps-run", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/coding-finish-steps-run")>()),
  ...finish,
}));
const getConnectedProviders = vi.hoisted(() => vi.fn());
/** The projects with a fix-round cap of their own, as stored. */
const projectCaps = vi.hoisted(() => ({ value: {} as Record<string, number> }));
/** The owner's own fix-round cap, as stored. */
const ownerCap = vi.hoisted(() => ({ value: 2 }));
/** The owner's stored review-bot list, as getReviewBots answers it. */
const ownerBots = vi.hoisted(() => ({ value: ["coderabbitai", "coderabbit"] as string[] }));
/** What is stored for the roles — the real patch logic runs against it. */
const stored = vi.hoisted(() => ({ roles: {} as Record<string, unknown>, placement: { worker: "local", reviewer: "local" }, machinesOn: true }));
/** The owner's coding machines, by name (TASK-3655). */
const MACHINE_NAMES = ["build-pc"];

vi.mock("@/lib/coding-agent", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/coding-agent")>();
  const { applyRoleModelsPatch } = await import("@/lib/coding-role-models");
  return {
    ...actual,
    ...setters,
    hostMaxParallelRuns: () => 4,
    getCodingAgentStatus: getStatus,
    getAcceptanceMinFiles,
    getConnectedProviders,
    getProjectReviewRounds: async () => projectCaps.value,
    getReviewRounds: async () => ownerCap.value,
    getReviewBots: async () => [...ownerBots.value],
    resolveWorkingDirectory: vi.fn(async (input: { projectId?: string }) => ({ directory: `/srv/projects/${input.projectId}`, projectId: input.projectId })),
    checkRoleModelsPatch: async (patch: unknown) => {
      const r = applyRoleModelsPatch(stored.roles as RoleModels, patch);
      return r.ok ? null : r.error;
    },
    getMachinesEnabled: async () => stored.machinesOn,
    checkRolePlacementPatch: async (patch: unknown) => {
      const { applyRolePlacementPatch } = await import("@/lib/coding-machines-placement");
      const r = applyRolePlacementPatch(stored.placement, patch, MACHINE_NAMES);
      return r.ok ? null : r.error;
    },
  };
});

const MCP_TOKEN = "mcp-bearer-token-for-the-agent-0123456789";
const ALICE = { username: "alice", createdAt: "2026-09-27T10:00:00.000Z", sv: "a1b2c3d4e5f60718" };

const STATUS = {
  effort: "xhigh",
  effortLevels: ["low", "medium", "high", "xhigh", "max", "ultracode"],
  roleModels: {
    planner: { provider: "auto", model: "auto", effort: "auto" },
    worker: { provider: "auto", model: "auto", effort: "auto" },
    reviewer: { provider: "auto", model: "auto", effort: "auto" },
  },
  roleModelMap: {
    planner: { provider: "clawbox-ai", model: "deepseek-v4-flash", effort: "xhigh", auto: true, ready: true, problems: [], relativeCost: 1 },
    worker: { provider: "clawbox-ai", model: "deepseek-v4-flash", effort: "xhigh", auto: true, ready: true, problems: [], relativeCost: 1 },
    reviewer: { provider: "clawbox-ai", model: "deepseek-v4-flash", effort: "xhigh", auto: true, ready: true, problems: [], relativeCost: 1 },
  },
  connectedProviders: ["clawbox-ai", "anthropic"],
  reviewPass: false,
  acceptanceChecks: true,
  acceptanceMinFiles: 3,
  autoPr: false,
  autoMerge: false,
  prBodyIncludesTask: "summary",
  teamDynamic: false,
  maxParallelRuns: 2,
  minMaxParallelRuns: 1,
  maxMaxParallelRuns: 4,
  historyRetention: "standard",
  generateMedia: true,
  gitAuthorName: null,
  gitAuthorEmail: null,
  maxGitAuthorChars: 200,
  fixRounds: 2,
  minFixRounds: 0,
  maxFixRounds: 6,
  fixRoundsByProject: { shop: 1 },
  reviewBots: ["coderabbitai", "coderabbit"],
  defaultReviewBots: ["coderabbitai", "coderabbit"],
  // Fields of the status this door must NOT hand out or take.
  enabled: true,
  defaultDirectory: "/srv/projects",
  realBrowser: true,
  allowRules: ["Bash(npm test)"],
  injectSecrets: false,
  setupComplete: true,
  provider: "clawbox-ai",
  providers: ["clawbox-ai", "anthropic"],
};

let GET: (req: Request) => Promise<Response>;
let POST: (req: Request) => Promise<Response>;
let session: SessionFixture;
let restore: () => void;

type Auth = { cookie?: string; bearer?: string; origin?: string };

function post(body: unknown, auth: Auth = {}): Request {
  const headers: Record<string, string> = { "content-type": "application/json", host: "localhost" };
  if (auth.cookie) headers.cookie = auth.cookie;
  if (auth.bearer) headers.authorization = `Bearer ${auth.bearer}`;
  if (auth.origin !== undefined) headers.origin = auth.origin;
  return new Request("http://localhost/setup-api/coding-agent/settings", { method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body) });
}

function get(auth: Auth = {}, query = ""): Request {
  const headers: Record<string, string> = { host: "localhost" };
  if (auth.cookie) headers.cookie = auth.cookie;
  if (auth.bearer) headers.authorization = `Bearer ${auth.bearer}`;
  return new Request(`http://localhost/setup-api/coding-agent/settings${query}`, { headers });
}

/** A cookie of a ClawBox user who is not the owner, listed in the fixture's registry. */
function userCookie(): string {
  const dataDir = path.join(session.root, "data");
  const configPath = path.join(dataDir, "config.json");
  const config = JSON.parse(fs.readFileSync(configPath, "utf8")) as Record<string, unknown>;
  config.clawbox_users = [ALICE];
  fs.writeFileSync(configPath, JSON.stringify(config));
  const secret = fs.readFileSync(path.join(dataDir, ".session-secret"), "utf8");
  return `clawbox_session=${createSessionCookie(3600, secret, 0, { u: ALICE.username, sv: ALICE.sv })}`;
}

const owner = () => ({ cookie: session.cookie });
const agent = () => ({ bearer: MCP_TOKEN });

beforeEach(async () => {
  restore = saveEnv("CLAWBOX_MCP_TOKEN");
  process.env.CLAWBOX_MCP_TOKEN = MCP_TOKEN;
  session = installSessionFixture();
  vi.resetModules();
  vi.clearAllMocks();
  stored.roles = {};
  stored.placement = { worker: "local", reviewer: "local" };
  stored.machinesOn = true;
  projectCaps.value = {};
  ownerCap.value = 2;
  ownerBots.value = ["coderabbitai", "coderabbit"];
  getStatus.mockResolvedValue(STATUS);
  getConnectedProviders.mockResolvedValue(["clawbox-ai", "anthropic"]);
  setters.setEffort.mockImplementation(async (v: string) => v);
  setters.setRoleModels.mockImplementation(async (patch: unknown) => {
    const r = applyRoleModelsPatch(stored.roles as RoleModels, patch);
    if (!r.ok) throw new Error(r.error);
    stored.roles = r.value;
    return r.value;
  });
  setters.setMachineSettings.mockImplementation(async (input: { enabled?: boolean; placement?: unknown }) => {
    const saved: { enabled?: boolean; placement?: unknown } = {};
    if ("placement" in input) {
      const { applyRolePlacementPatch } = await import("@/lib/coding-machines-placement");
      const r = applyRolePlacementPatch(stored.placement, input.placement, MACHINE_NAMES);
      if (!r.ok) throw new Error(r.error);
      stored.placement = r.value;
      saved.placement = r.value;
    }
    if ("enabled" in input) saved.enabled = input.enabled;
    return saved;
  });
  for (const s of [setters.setReviewPass, setters.setAcceptanceChecks, setters.setAutoPr, setters.setAutoMerge, setters.setTeamDynamic, setters.setGenerateMedia]) {
    s.mockImplementation(async (on: boolean) => on);
  }
  setters.setPrBodyIncludesTask.mockImplementation(async (m: string) => m);
  setters.setMaxParallelRuns.mockImplementation(async (n: number) => n);
  setters.setAcceptanceMinFiles.mockImplementation(async (n: number) => n);
  setters.setTeamsAtOnce.mockImplementation(async (n: number) => n);
  setters.setTeamsPerProject.mockImplementation(async (mode: string) => mode);
  setters.setHistoryRetention.mockImplementation(async (mode: string) => ({
    policy: { mode },
    transcripts: [{ file: "/srv/home/box/.claude-ds/settings.json", state: mode === "everything" ? "pinned" : "released" }],
  }));
  setters.setReviewRounds.mockImplementation(async (n: number) => n);
  setters.setProjectReviewRounds.mockImplementation(async (patch: Record<string, number | null>) => patch);
  setters.setReviewBots.mockImplementation(async (bots: string[] | null) => bots ?? ["coderabbitai", "coderabbit"]);
  setters.setCodingGitAuthor.mockImplementation(async (input: { name?: string | null; email?: string | null }) => ({
    ...(input.name !== undefined ? { name: input.name && input.name.trim() ? input.name.trim() : null } : {}),
    ...(input.email !== undefined ? { email: input.email && input.email.trim() ? input.email.trim() : null } : {}),
  }));
  const route = await import("@/app/setup-api/coding-agent/settings/route");
  GET = route.GET;
  POST = route.POST;
});

afterEach(() => {
  session.cleanup();
  restore();
});

const ownerOnlySetters = () => [
  setters.setCodingAgentEnabled, setters.setDefaultDirectory, setters.setCodingProvider, setters.setConnectedProviders,
  setters.setRealBrowser, setters.setSetupComplete, setters.clearHarnessFault,
];
const everySetter = () => Object.values(setters);

describe("who may read and change the team's settings", () => {
  it("admits the owner's cookie to both verbs", async () => {
    expect((await GET(get(owner()))).status).toBe(200);
    const res = await POST(post({ reviewPass: true }, owner()));
    expect(res.status).toBe(200);
    expect(setters.setReviewPass).toHaveBeenCalledWith(true);
  });

  it("admits the MCP bearer — the assistant is the party the route exists for — with no Origin to check", async () => {
    expect((await GET(get(agent()))).status).toBe(200);
    const res = await POST(post({ reviewPass: true }, agent()));
    expect(res.status).toBe(200);
    expect(setters.setReviewPass).toHaveBeenCalledWith(true);
  });

  it("answers a signed-in non-owner 403 owner_only — never 401 — and writes nothing", async () => {
    const cookie = userCookie();
    const res = await POST(post({ reviewPass: true }, { cookie }));
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ kind: "owner_only" });
    expect((await GET(get({ cookie }))).status).toBe(403);
    expect(setters.setReviewPass).not.toHaveBeenCalled();
  });

  it("refuses no credential, and a bearer that is not the box's own, with the identical 403", async () => {
    const bare = await POST(post({ reviewPass: true }));
    const wrong = await POST(post({ reviewPass: true }, { bearer: "not-the-token-0123456789abcdef" }));
    expect(bare.status).toBe(403);
    expect(wrong.status).toBe(403);
    const answer = await bare.json();
    expect(answer).toEqual(await wrong.json());
    expect(answer.kind).toBe("owner_only");
    expect(setters.setReviewPass).not.toHaveBeenCalled();
  });

  it("refuses another site's page even with the owner's cookie", async () => {
    const res = await POST(post({ reviewPass: true }, { ...owner(), origin: "https://evil.example" }));
    expect(res.status).toBe(403);
    expect((await res.json()).kind).toBe("cross_origin");
    expect(setters.setReviewPass).not.toHaveBeenCalled();
  });
});

describe("GET", () => {
  it("answers the settable set and the valid choices, and none of the owner-only fields", async () => {
    const body = await (await GET(get(agent()))).json();
    expect(body).toMatchObject({
      effort: "xhigh",
      effortLevels: ["low", "medium", "high", "xhigh", "max", "ultracode"],
      roleModels: STATUS.roleModels,
      roleModelMap: STATUS.roleModelMap,
      roleModelTiers: ["standard", "economy"],
      connectedProviders: ["clawbox-ai", "anthropic"],
      providerModels: {
        "clawbox-ai": ["deepseek-v4-flash"],
        anthropic: ["claude-opus-5-6", "claude-opus-5-5", "claude-fable-5-2", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-fable-5-1", "claude-opus-5", "claude-sonnet-5"],
      },
      reviewPass: false,
      // Acceptance checks: the switch, the size, and the size's range.
      acceptanceChecks: true,
      acceptanceMinFiles: 3,
      minAcceptanceMinFiles: 1,
      maxAcceptanceMinFiles: 100,
      autoPr: false,
      autoMerge: false,
      prBodyIncludesTask: "summary",
      prBodyTaskModes: ["summary", "full-redacted", "none"],
      teamDynamic: false,
      maxParallelRuns: 2,
      minMaxParallelRuns: 1,
      maxMaxParallelRuns: 4,
      historyRetention: "standard",
      historyRetentionModes: ["standard", "everything"],
      generateMedia: true,
      gitAuthorName: null,
      gitAuthorEmail: null,
      fixRounds: 2,
      minFixRounds: 0,
      maxFixRounds: 6,
      fixRoundsByProject: { shop: 1 },
      reviewBots: ["coderabbitai", "coderabbit"],
      defaultReviewBots: ["coderabbitai", "coderabbit"],
    });
    expect(body.roleEffortLevels).toEqual(["low", "medium", "high", "xhigh", "max", "ultracode"]);
    for (const key of ["enabled", "defaultDirectory", "realBrowser", "allowRules", "injectSecrets", "setupComplete", "provider", "providers"]) {
      expect(body, key).not.toHaveProperty(key);
    }
  });
});

describe("the excluded set", () => {
  it.each([
    ["enabled", { enabled: false }],
    ["defaultDirectory", { defaultDirectory: "/srv/elsewhere" }],
    ["provider", { provider: "anthropic" }],
    ["providers", { providers: ["anthropic"] }],
    ["realBrowser", { realBrowser: true }],
    ["allowRules", { allowRules: ["Bash(*)"] }],
    ["injectSecrets", { injectSecrets: true }],
    ["secrets", { secrets: { API_KEY: "x" } }],
    ["setupComplete", { setupComplete: true }],
    ["clearHarnessFault", { clearHarnessFault: true }],
  ])("refuses %s by name with 400 owner_setting, naming the Settings page, and writes nothing", async (field, body) => {
    for (const auth of [owner(), agent()]) {
      const res = await POST(post(body, auth));
      expect(res.status).toBe(400);
      const json = await res.json();
      expect(json.kind).toBe("owner_setting");
      expect(json.error).toContain(`"${field}"`);
      expect(json.error).toContain("Settings page");
    }
    for (const s of everySetter()) expect(s).not.toHaveBeenCalled();
  });

  it("refuses an owner-only field even beside a good settable one, before anything is written", async () => {
    const res = await POST(post({ reviewPass: true, enabled: false }, agent()));
    expect(res.status).toBe(400);
    expect((await res.json()).kind).toBe("owner_setting");
    expect(setters.setReviewPass).not.toHaveBeenCalled();
    for (const s of ownerOnlySetters()) expect(s).not.toHaveBeenCalled();
  });

  it("refuses an unknown field, an empty body and a non-object body as 400 invalid", async () => {
    for (const body of [{ maxTurns: 50 }, {}, "a string", 42, [1]]) {
      const res = await POST(post(body, agent()));
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect((await res.json()).kind).toBe("invalid");
    }
    expect((await POST(post("{not json", agent()))).status).toBe(400);
    for (const s of everySetter()) expect(s).not.toHaveBeenCalled();
  });
});

describe("each settable field round-trips through the enable route's own setter", () => {
  it.each([
    ["effort", { effort: "max" }, () => setters.setEffort, "max"],
    ["reviewPass", { reviewPass: true }, () => setters.setReviewPass, true],
    ["acceptanceChecks", { acceptanceChecks: true }, () => setters.setAcceptanceChecks, true],
    ["acceptanceMinFiles", { acceptanceMinFiles: 2 }, () => setters.setAcceptanceMinFiles, 2],
    ["autoPr", { autoPr: true }, () => setters.setAutoPr, true],
    ["autoMerge", { autoMerge: true }, () => setters.setAutoMerge, true],
    ["prBodyIncludesTask", { prBodyIncludesTask: "none" }, () => setters.setPrBodyIncludesTask, "none"],
    ["teamDynamic", { teamDynamic: true }, () => setters.setTeamDynamic, true],
    ["machinesEnabled", { machinesEnabled: false }, () => setters.setMachineSettings, { enabled: false }],
    ["maxParallelRuns", { maxParallelRuns: 3 }, () => setters.setMaxParallelRuns, 3],
    ["teamsAtOnce", { teamsAtOnce: 2 }, () => setters.setTeamsAtOnce, 2],
    ["teamsPerProject", { teamsPerProject: "multi" }, () => setters.setTeamsPerProject, "multi"],
    ["generateMedia", { generateMedia: false }, () => setters.setGenerateMedia, false],
    ["fixRounds", { fixRounds: 3 }, () => setters.setReviewRounds, 3],
    ["fixRoundsByProject", { fixRoundsByProject: { shop: 1, blog: null } }, () => setters.setProjectReviewRounds, { shop: 1, blog: null }],
    ["reviewBots", { reviewBots: null }, () => setters.setReviewBots, null],
  ] as const)("%s", async (field, body, setter, value) => {
    const res = await POST(post(body, agent()));
    expect(res.status).toBe(200);
    expect(setter()).toHaveBeenCalledTimes(1);
    // The assistant's cap and bot writes carry their re-check against the committed settings.
    expect(setter()).toHaveBeenCalledWith(value, ...(field === "fixRoundsByProject" || field === "reviewBots" || field === "acceptanceMinFiles" ? [expect.any(Function)] : []));
    const json = await res.json();
    expect(json.changed).toEqual([field]);
    expect(json.settings).toMatchObject({ effort: "xhigh" });
    expect(json.settings).not.toHaveProperty("enabled");
  });

  it("takes a review-bot list from the owner's own session alone: the assistant may only put the default back (TASK-3448)", async () => {
    // The list decides whose change request the loop may take as answered: naming an account on it is not the assistant's.
    for (const bots of [["sourcery-ai", "Sourcery"], []]) {
      const refused = await POST(post({ reviewPass: true, reviewBots: bots }, agent()));
      expect(refused.status, JSON.stringify(bots)).toBe(400);
      const json = await refused.json();
      expect(json.kind).toBe("invalid");
      expect(json.error).toMatch(/not the assistant's to change/);
    }
    for (const s of everySetter()) expect(s).not.toHaveBeenCalled();
    for (const bots of [["sourcery-ai", "Sourcery"], []]) {
      const ok = await POST(post({ reviewBots: bots }, owner()));
      expect(ok.status, JSON.stringify(bots)).toBe(200);
      expect(setters.setReviewBots).toHaveBeenLastCalledWith(bots);
      expect((await ok.json()).changed).toEqual(["reviewBots"]);
    }
  });

  it("puts the default review-bot list back for the assistant only over the default: the owner's own list is theirs (TASK-3448)", async () => {
    // The default is not always the strictest list: an owner who took CodeRabbit off keeps its findings blocking.
    for (const bots of [[], ["sourcery-ai"], ["coderabbitai"]]) {
      ownerBots.value = bots;
      const refused = await POST(post({ reviewPass: true, reviewBots: null }, agent()));
      expect(refused.status, JSON.stringify(bots)).toBe(400);
      const json = await refused.json();
      expect(json.kind).toBe("invalid");
      expect(json.error).toMatch(/not the assistant's to change/);
    }
    for (const s of everySetter()) expect(s).not.toHaveBeenCalled();
    ownerBots.value = ["CodeRabbit", "coderabbitai"];
    expect((await POST(post({ reviewBots: null }, agent()))).status).toBe(200);
    ownerBots.value = [];
    const ok = await POST(post({ reviewBots: null }, owner()));
    expect(ok.status).toBe(200);
    expect(setters.setReviewBots).toHaveBeenLastCalledWith(null);
  });

  it("takes the cap OFF from the owner's own session alone: the assistant may set 1 or more (TASK-3448)", async () => {
    // Off hands a pull request to the checks-only watcher, which merges on green and reads no review.
    ownerCap.value = 0;
    for (const body of [{ fixRounds: 0 }, { fixRoundsByProject: { shop: 0 } }, { fixRoundsByProject: { blog: 1, shop: null } }]) {
      const refused = await POST(post({ reviewPass: true, ...body }, agent()));
      expect(refused.status, JSON.stringify(body)).toBe(400);
      const json = await refused.json();
      expect(json.kind).toBe("invalid");
      expect(json.error).toMatch(/not the assistant's to do/);
    }
    for (const s of everySetter()) expect(s).not.toHaveBeenCalled();
    // A project's cap may go when the same patch puts the owner's cap back on.
    expect((await POST(post({ fixRounds: 2, fixRoundsByProject: { shop: null } }, agent()))).status).toBe(200);
    for (const body of [{ fixRounds: 0 }, { fixRoundsByProject: { shop: 0 } }, { fixRoundsByProject: { shop: null } }]) {
      const ok = await POST(post(body, owner()));
      expect(ok.status, JSON.stringify(body)).toBe(200);
    }
    expect(setters.setReviewRounds).toHaveBeenLastCalledWith(0);
  });

  it("holds the assistant's cap removal and default-list reset to the settings committed at the write, not at the check (TASK-3448)", async () => {
    const { CodingAgentError } = await import("@/lib/coding-agent");
    // The owner turns their cap off, or sets a list of their own, after the check and before the write.
    const ownerWritesFirst = (write: () => void) => async (_value: unknown, recheck?: () => Promise<string | null>) => {
      write();
      const refusal = await recheck?.();
      if (refusal) throw new CodingAgentError("invalid", refusal);
      return {};
    };
    setters.setProjectReviewRounds.mockImplementationOnce(ownerWritesFirst(() => { ownerCap.value = 0; }));
    const cap = await POST(post({ fixRoundsByProject: { shop: null } }, agent()));
    expect(cap.status).toBe(400);
    expect((await cap.json()).error).toMatch(/not the assistant's to do/);
    setters.setReviewBots.mockImplementationOnce(ownerWritesFirst(() => { ownerBots.value = ["sourcery-ai"]; }));
    const bots = await POST(post({ reviewBots: null }, agent()));
    expect(bots.status).toBe(400);
    expect((await bots.json()).error).toMatch(/not the assistant's to change/);
    // The owner's own writes carry no re-check.
    await POST(post({ fixRoundsByProject: { shop: null }, reviewBots: null }, owner()));
    expect(setters.setProjectReviewRounds).toHaveBeenLastCalledWith({ shop: null });
    expect(setters.setReviewBots).toHaveBeenLastCalledWith(null);
  });

  it("leaves the team settings' setters alone when the body does not name them", async () => {
    const res = await POST(post({ reviewPass: true }, agent()));
    expect(res.status).toBe(200);
    expect(setters.setTeamsAtOnce).not.toHaveBeenCalled();
    expect(setters.setTeamsPerProject).not.toHaveBeenCalled();
  });

  it("sets the commit identity in ONE setter call for both halves, and clears a half with null or an empty string", async () => {
    let res = await POST(post({ gitAuthorName: "Ada Lovelace", gitAuthorEmail: "ada@example.com" }, owner()));
    expect(res.status).toBe(200);
    expect(setters.setCodingGitAuthor).toHaveBeenCalledTimes(1);
    expect(setters.setCodingGitAuthor).toHaveBeenCalledWith({ name: "Ada Lovelace", email: "ada@example.com" });
    expect((await res.json()).changed).toEqual(["gitAuthorName", "gitAuthorEmail"]);
    res = await POST(post({ gitAuthorEmail: null }, agent()));
    expect(res.status).toBe(200);
    expect(setters.setCodingGitAuthor).toHaveBeenLastCalledWith({ email: null });
    res = await POST(post({ gitAuthorName: "" }, agent()));
    expect(res.status).toBe(200);
    expect(setters.setCodingGitAuthor).toHaveBeenLastCalledWith({ name: "" });
  });

  it("pins a role's provider, model and effort through setRoleModels, and 'auto' resets a half", async () => {
    let res = await POST(post({ roleModels: { planner: { provider: "anthropic", model: "claude-sonnet-5", effort: "high" } } }, agent()));
    expect(res.status).toBe(200);
    expect(setters.setRoleModels).toHaveBeenCalledWith({ planner: { provider: "anthropic", model: "claude-sonnet-5", effort: "high" } });
    expect(stored.roles).toEqual({ planner: { provider: "anthropic", model: "claude-sonnet-5", effort: "high" } });
    expect((await res.json()).changed).toEqual(["roleModels"]);
    res = await POST(post({ roleModels: { planner: { provider: "auto", effort: null } } }, agent()));
    expect(res.status).toBe(200);
    // The provider reset took the Anthropic-only model with it; nothing is left.
    expect(stored.roles).toEqual({});
  });

  it("refuses a coding run's own bearer a placement (403 owner_only, nothing written): later teams would run there; the rest of the set stays open to it", async () => {
    const { ensureMcpRunTokenFile } = await import("@/lib/mcp-token");
    const run = { bearer: fs.readFileSync(ensureMcpRunTokenFile(), "utf8").trim() };
    expect(run.bearer).not.toBe(MCP_TOKEN);
    for (const body of [{ rolePlacement: { worker: "build-pc" } }, { effort: "low", rolePlacement: { reviewer: "auto" } }]) {
      const res = await POST(post(body, run));
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ kind: "owner_only" });
    }
    for (const setter of everySetter()) expect(setter).not.toHaveBeenCalled();
    expect(stored.placement).toEqual({ worker: "local", reviewer: "local" });
    expect((await POST(post({ effort: "low" }, run))).status).toBe(200);
  });

  it("sets where a team's workers and reviewers run, either half alone, and refuses a machine the box has not got (TASK-3655)", async () => {
    let res = await POST(post({ rolePlacement: { worker: "build-pc" } }, agent()));
    expect(res.status).toBe(200);
    expect(setters.setMachineSettings).toHaveBeenCalledWith({ placement: { worker: "build-pc" } });
    expect(stored.placement).toEqual({ worker: "build-pc", reviewer: "local" });
    expect((await res.json()).changed).toEqual(["rolePlacement"]);
    res = await POST(post({ rolePlacement: { reviewer: "auto" }, roleModels: { worker: { effort: "low" } } }, owner()));
    expect(res.status).toBe(200);
    expect((await res.json()).changed).toEqual(["rolePlacement", "roleModels"]);
    expect(stored.placement).toEqual({ worker: "build-pc", reviewer: "auto" });
    // Refused whole, before anything is written.
    setters.setMachineSettings.mockClear();
    for (const [body, error] of [
      [{ rolePlacement: { worker: "gpu-box" } }, /"gpu-box" is not one of this box's machines \(build-pc\)/],
      [{ rolePlacement: { planner: "auto" } }, /planner always runs on the box/],
      [{ rolePlacement: "auto" }, /placement is an object/],
      [{ effort: "low", rolePlacement: { worker: "m-abcd1234" } }, /not a placement/],
    ] as const) {
      res = await POST(post(body, agent()));
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect((await res.json()).error).toMatch(error);
    }
    expect(setters.setMachineSettings).not.toHaveBeenCalled();
    expect(setters.setEffort).not.toHaveBeenCalled();
  });

  it("saves nothing else in the body when the placement is refused at the write: its machine removed after the check (TASK-3655)", async () => {
    const { CodingAgentError } = await import("@/lib/coding-agent");
    setters.setMachineSettings.mockRejectedValueOnce(new CodingAgentError("invalid", "\"build-pc\" is not one of this box's machines."));
    const res = await POST(post({ effort: "low", roleModels: { worker: { effort: "low" } }, gitAuthorName: "Box", rolePlacement: { worker: "build-pc" } }, owner()));
    expect(res.status).toBe(400);
    expect(setters.setMachineSettings).toHaveBeenCalledTimes(1);
    for (const s of everySetter().filter((s) => s !== setters.setMachineSettings)) expect(s).not.toHaveBeenCalled();
  });

  it("refuses a placement with 409 machines_off while Remote machines are off, unless the same body turns them on (TASK-3655)", async () => {
    stored.machinesOn = false;
    for (const body of [{ rolePlacement: { worker: "auto" } }, { machinesEnabled: false, rolePlacement: { worker: "auto" } }, { effort: "low", rolePlacement: { reviewer: "local" } }]) {
      const res = await POST(post(body, agent()));
      expect(res.status, JSON.stringify(body)).toBe(409);
      expect(await res.json()).toEqual({ kind: "machines_off", error: expect.stringMatching(/Coding Agent app -> Settings/) });
    }
    for (const s of everySetter()) expect(s).not.toHaveBeenCalled();
    const res = await POST(post({ machinesEnabled: true, rolePlacement: { worker: "auto" } }, owner()));
    expect(res.status).toBe(200);
    expect((await res.json()).changed).toEqual(["machinesEnabled", "rolePlacement"]);
    // Both in one write, the placement checked in it.
    expect(setters.setMachineSettings).toHaveBeenLastCalledWith({ enabled: true, placement: { worker: "auto" } });
    // Off is a write of its own: the saved machines and the placement are left alone.
    setters.setMachineSettings.mockClear();
    expect((await (await POST(post({ machinesEnabled: false }, agent()))).json()).changed).toEqual(["machinesEnabled"]);
    expect(setters.setMachineSettings).toHaveBeenLastCalledWith({ enabled: false });
  });

  it("leaves turning Remote machines ON to the owner's own session: the assistant is refused as owner_setting, nothing written (TASK-3655)", async () => {
    stored.machinesOn = false;
    for (const body of [{ machinesEnabled: true }, { machinesEnabled: true, rolePlacement: { worker: "auto" } }, { effort: "low", machinesEnabled: true }]) {
      const res = await POST(post(body, agent()));
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(await res.json()).toEqual({ kind: "owner_setting", error: "Turning Remote machines on is the owner's alone. The owner changes it on the Coding Agent app's Settings page." });
    }
    // Already on, the assistant still cannot name it on.
    stored.machinesOn = true;
    expect((await (await POST(post({ machinesEnabled: true }, agent()))).json()).kind).toBe("owner_setting");
    for (const s of everySetter()) expect(s).not.toHaveBeenCalled();
    // The owner's own session turns it on; the assistant may turn it off.
    const on = await POST(post({ machinesEnabled: true }, owner()));
    expect(on.status).toBe(200);
    expect(setters.setMachineSettings).toHaveBeenLastCalledWith({ enabled: true });
    const off = await POST(post({ machinesEnabled: false }, agent()));
    expect(off.status).toBe(200);
    expect(setters.setMachineSettings).toHaveBeenLastCalledWith({ enabled: false });
  });

  it("applies several fields in one body, in the enable route's order, and answers them all as changed", async () => {
    const res = await POST(post({ teamDynamic: true, effort: "low", maxParallelRuns: 1, gitAuthorName: "Box", acceptanceMinFiles: 5, acceptanceChecks: true }, owner()));
    expect(res.status).toBe(200);
    expect((await res.json()).changed).toEqual(["gitAuthorName", "effort", "acceptanceChecks", "acceptanceMinFiles", "maxParallelRuns", "teamDynamic"]);
  });
});

describe("the history setting", () => {
  it("hands Claude Code's transcript period back through setHistoryRetention and answers what happened to it", async () => {
    let res = await POST(post({ historyRetention: "everything" }, agent()));
    expect(res.status).toBe(200);
    expect(setters.setHistoryRetention).toHaveBeenCalledWith("everything");
    expect((await res.json()).transcripts).toEqual([{ file: "/srv/home/box/.claude-ds/settings.json", state: "pinned" }]);
    res = await POST(post({ historyRetention: "standard" }, agent()));
    expect(setters.setHistoryRetention).toHaveBeenLastCalledWith("standard");
    expect((await res.json()).transcripts).toEqual([{ file: "/srv/home/box/.claude-ds/settings.json", state: "released" }]);
  });

  it("answers an empty transcripts list when the history setting did not move", async () => {
    const res = await POST(post({ reviewPass: true }, agent()));
    expect((await res.json()).transcripts).toEqual([]);
    expect(setters.setHistoryRetention).not.toHaveBeenCalled();
  });
});

describe("a bad value is refused whole, before any setter runs, in the enable route's words", () => {
  it.each([
    [{ effort: "turbo" }, /Effort must be one of: low, medium, high, xhigh, max, ultracode/],
    [{ effort: 3 }, /Effort must be one of/],
    [{ reviewPass: "yes" }, /review pass switch must be true or false/],
    [{ autoPr: 1 }, /pull-request switch must be true or false/],
    [{ autoMerge: "on" }, /merge switch must be true or false/],
    [{ generateMedia: null }, /media switch must be true or false/],
    [{ teamDynamic: "true" }, /team lead switch must be true or false/],
    [{ machinesEnabled: "on" }, /remote machines switch must be true or false/],
    [{ prBodyIncludesTask: "everything" }, /must be one of: summary, full-redacted, none/],
    [{ maxParallelRuns: 0 }, /between 1 and 4/],
    [{ maxParallelRuns: 5 }, /between 1 and 4/],
    [{ maxParallelRuns: 2.5 }, /whole number/],
    [{ maxParallelRuns: "2" }, /whole number/],
    [{ acceptanceChecks: "off" }, /acceptance checks switch must be true or false/],
    [{ acceptanceMinFiles: 0 }, /changed files must be a whole number between 1 and 100/],
    [{ acceptanceMinFiles: 101 }, /changed files must be a whole number between 1 and 100/],
    [{ acceptanceMinFiles: 2.5 }, /changed files must be a whole number between 1 and 100/],
    [{ acceptanceMinFiles: "3" }, /changed files must be a whole number between 1 and 100/],
    [{ acceptanceMinFiles: null }, /changed files must be a whole number between 1 and 100/],
    // Known by presence: null is this field's own refusal, never read as left out.
    [{ teamsAtOnce: 1.5 }, /teams at once must be a whole number between 1 and 4/],
    [{ teamsAtOnce: 0 }, /teams at once must be a whole number between 1 and 4/],
    [{ teamsAtOnce: 5 }, /teams at once must be a whole number between 1 and 4/],
    [{ teamsAtOnce: "2" }, /teams at once must be a whole number between 1 and 4/],
    [{ teamsAtOnce: null }, /teams at once must be a whole number between 1 and 4/],
    [{ teamsPerProject: "many" }, /Teams per project must be one of: single, multi/],
    [{ teamsPerProject: null }, /Teams per project must be one of: single, multi/],
    [{ historyRetention: "archive" }, /run history setting must be one of: standard, everything/],
    [{ gitAuthorName: "<script>" }, /without angle brackets/],
    [{ gitAuthorEmail: "not-an-address" }, /e-mail address/],
    [{ gitAuthorName: 7 }, /Give a name/],
    [{ roleModels: "planner" }, /roleModels must be an object/],
    [{ roleModels: { lead: { effort: "low" } } }, /Unknown role "lead"/],
    [{ roleModels: { planner: { model: "claude-sonnet-5" } } }, /names a model, so roleModels.planner.provider must name the account/],
    [{ roleModels: { worker: { effort: "turbo" } } }, /roleModels.worker.effort must be one of/],
    [{ fixRounds: 7 }, /fix-round cap must be a whole number between 0 and 6/],
    [{ fixRounds: -1 }, /fix-round cap must be a whole number between 0 and 6/],
    [{ fixRounds: 1.5 }, /fix-round cap must be a whole number between 0 and 6/],
    [{ fixRounds: "2" }, /fix-round cap must be a whole number between 0 and 6/],
    [{ fixRounds: null }, /fix-round cap must be a whole number between 0 and 6/],
    [{ fixRoundsByProject: { shop: 9 } }, /project's fix-round cap must be a whole number between 0 and 6/],
    [{ fixRoundsByProject: { ".clawbox": 1 } }, /must be a project's id or its folder's name/],
    [{ fixRoundsByProject: { "../etc": 1 } }, /must be a project's id or its folder's name/],
    [{ fixRoundsByProject: { "shop/api": 1 } }, /must be a project's id or its folder's name/],
    [{ fixRoundsByProject: {} }, /per-project fix-round caps must be an object/],
    [{ fixRoundsByProject: [1] }, /per-project fix-round caps must be an object/],
    [{ reviewBots: "coderabbitai" }, /review bots must be a list/],
    [{ reviewBots: ["a;rm -rf /"] }, /review bots must be a list/],
    [{ reviewBots: [7] }, /review bots must be a list/],
  ])("%j", async (body, message) => {
    const res = await POST(post({ reviewPass: true, ...body }, agent()));
    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json.kind).toBe("invalid");
    expect(json.error).toMatch(message);
    // The good field beside it was not written either.
    for (const s of everySetter()) expect(s).not.toHaveBeenCalled();
  });

  it("refuses a project cap past the ceiling of projects with one before anything is written (TASK-3448)", async () => {
    projectCaps.value = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`project-${i}`, 1]));
    const res = await POST(post({ fixRounds: 3, fixRoundsByProject: { "one-more": 2 } }, agent()));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/At most 200 projects/);
    for (const s of everySetter()) expect(s).not.toHaveBeenCalled();
    // Changing one already there, or taking one off, is still fine.
    expect((await POST(post({ fixRoundsByProject: { "project-3": 4, "project-4": null } }, agent()))).status).toBe(200);
  });

  it("refuses pinning a role to a provider the owner has not connected, naming the connected ones and the Settings page", async () => {
    getConnectedProviders.mockResolvedValue(["clawbox-ai"]);
    const res = await POST(post({ roleModels: { reviewer: { provider: "anthropic" } } }, agent()));
    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json.kind).toBe("invalid");
    expect(json.error).toContain("connected providers (clawbox-ai)");
    expect(json.error).toContain("Settings page");
    expect(setters.setRoleModels).not.toHaveBeenCalled();
  });

  it("passes a setter's own refusal through as 400 invalid", async () => {
    const { CodingAgentError } = await import("@/lib/coding-agent");
    setters.setEffort.mockRejectedValue(new CodingAgentError("invalid", "Effort must be one of: low, medium, high, xhigh, max, ultracode."));
    const res = await POST(post({ effort: "low" }, agent()));
    expect(res.status).toBe(400);
    expect((await res.json()).kind).toBe("invalid");
  });
});

describe("acceptance checks — the check on the assistant's own work", () => {
  it("lets the assistant switch them on and lower the size, never switch them off or raise it — owner_setting, nothing written", async () => {
    for (const body of [{ acceptanceChecks: false }, { acceptanceMinFiles: 4 }, { effort: "low", acceptanceChecks: false }]) {
      const res = await POST(post(body, agent()));
      expect(res.status, JSON.stringify(body)).toBe(400);
      const json = await res.json();
      expect(json.kind).toBe("owner_setting");
      expect(json.error).toMatch(/is the owner's alone\. The owner changes it on the Coding Agent app's Settings page\.$/);
    }
    for (const s of everySetter()) expect(s).not.toHaveBeenCalled();

    for (const body of [{ acceptanceChecks: true }, { acceptanceMinFiles: 3 }, { acceptanceMinFiles: 1 }]) {
      expect((await POST(post(body, agent()))).status, JSON.stringify(body)).toBe(200);
    }
  });

  it("leaves both to the owner's own session, either way", async () => {
    const res = await POST(post({ acceptanceChecks: false, acceptanceMinFiles: 8 }, owner()));
    expect(res.status).toBe(200);
    expect(setters.setAcceptanceChecks).toHaveBeenCalledWith(false);
    expect(setters.setAcceptanceMinFiles).toHaveBeenCalledWith(8);
  });
});

describe("finish steps", () => {
  it("switches every project's finish steps off and on, for the owner and the assistant alike", async () => {
    const res = await POST(post({ finishSteps: false }, agent()));
    expect(res.status).toBe(200);
    expect(finish.setFinishStepsSwitch).toHaveBeenCalledWith(false);
    expect((await res.json()).changed).toEqual(["finishSteps"]);
    expect((await POST(post({ finishSteps: "off" }, owner()))).status).toBe(400);
  });

  it("reads one project's steps beside the settings, and refuses a name that is not a project", async () => {
    const body = await (await GET(get(agent(), "?project=site"))).json();
    expect(finish.projectFinishStepsPlan).toHaveBeenCalledWith("/srv/projects/site", "site");
    expect(body.projectFinishSteps).toMatchObject({ project: "site", steps: [{ id: "node-test", command: "npm test" }], maxCustom: 8, maxCommandChars: 300 });
    expect((await GET(get(agent(), "?project=..%2Fetc"))).status).toBe(400);
    expect((await (await GET(get(agent()))).json())).not.toHaveProperty("projectFinishSteps");
  });

  it("reads a folder project's steps: a name that is no code project is the folder of that name in the project folder", async () => {
    const { CodingAgentError, resolveWorkingDirectory } = await import("@/lib/coding-agent");
    // Asked twice: by the finish steps' read, then by the proof pack's.
    for (let i = 0; i < 2; i += 1) {
      vi.mocked(resolveWorkingDirectory)
        .mockRejectedValueOnce(new CodingAgentError("not_found", "There is no code project with that id on this ClawBox."))
        .mockResolvedValueOnce({ directory: "/srv/owner-projects/site", projectId: null });
    }
    const res = await GET(get(agent(), "?project=site"));
    expect(res.status).toBe(200);
    expect(vi.mocked(resolveWorkingDirectory).mock.calls.slice(-4)).toEqual([[{ projectId: "site" }], [{ directory: "site" }], [{ projectId: "site" }], [{ directory: "site" }]]);
    expect(finish.projectFinishStepsPlan).toHaveBeenCalledWith("/srv/owner-projects/site", "site");
    const body = await res.json();
    expect(body.projectFinishSteps).toMatchObject({ project: "site" });
    expect(body.projectProofPack).toMatchObject({ project: "site", kind: "folder" });
  });

  it("refuses a change for a project this box does not have, before anything is written", async () => {
    const { CodingAgentError, resolveWorkingDirectory } = await import("@/lib/coding-agent");
    vi.mocked(resolveWorkingDirectory)
      .mockRejectedValueOnce(new CodingAgentError("not_found", "There is no code project with that id on this ClawBox."))
      .mockRejectedValueOnce(new CodingAgentError("not_found", "That folder does not exist on this ClawBox."));
    const res = await POST(post({ projectFinishSteps: { project: "gone", steps: { "node-build": { off: true } } } }, agent()));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("That folder does not exist on this ClawBox.");
    expect(finish.setProjectFinishSteps).not.toHaveBeenCalled();
  });

  it("keeps changes to at most 32 steps of a project, and refuses the 33rd with a sentence, before anything is written", async () => {
    const stored = Object.fromEntries(Array.from({ length: 32 }, (_, i) => [`step-${i}`, { off: true }]));
    finish.readProjectFinishSteps.mockResolvedValueOnce({ steps: stored, custom: [] });
    const res = await POST(post({ projectFinishSteps: { project: "site", steps: { "step-new": { off: true } } } }, agent()));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("A project keeps changes to at most 32 finish steps. Put a step back as it was detected before changing another.");
    expect(finish.setProjectFinishSteps).not.toHaveBeenCalled();
    // Changing one already kept, or putting one back, still goes through.
    finish.readProjectFinishSteps.mockResolvedValueOnce({ steps: stored, custom: [] });
    expect((await POST(post({ projectFinishSteps: { project: "site", steps: { "step-0": { off: false } } } }, agent()))).status).toBe(200);
  });

  it("lets the assistant switch a project's step off, and answers that project's steps", async () => {
    const res = await POST(post({ projectFinishSteps: { project: "site", steps: { "node-build": { off: true } } } }, agent()));
    expect(res.status).toBe(200);
    expect(finish.setProjectFinishSteps).toHaveBeenCalledWith("site", { steps: { "node-build": { off: true } } });
    const json = await res.json();
    expect(json.changed).toEqual(["projectFinishSteps"]);
    expect(json.settings.projectFinishSteps).toMatchObject({ project: "site" });
  });

  it("keeps a step's command and a custom step for the owner's own session — the assistant is refused as owner_setting, nothing written", async () => {
    for (const change of [
      { steps: { "node-test": { command: "npm run test:ci" } } },
      { custom: [{ name: "Smoke", command: "./smoke.sh" }] },
    ]) {
      const res = await POST(post({ projectFinishSteps: { project: "site", ...change } }, agent()));
      expect(res.status).toBe(400);
      expect((await res.json()).kind).toBe("owner_setting");
    }
    expect(finish.setProjectFinishSteps).not.toHaveBeenCalled();

    const ok = await POST(post({ projectFinishSteps: { project: "site", custom: [{ name: "Smoke", command: "./smoke.sh" }] } }, owner()));
    expect(ok.status).toBe(200);
    expect(finish.setProjectFinishSteps).toHaveBeenCalledWith("site", { custom: [{ name: "Smoke", command: "./smoke.sh" }] });
  });

  it("refuses a command that kills by name and a change with no project, before anything is written", async () => {
    expect((await POST(post({ projectFinishSteps: { project: "site", steps: { "node-test": { command: "killall node" } } } }, owner()))).status).toBe(400);
    expect((await POST(post({ projectFinishSteps: { steps: { "node-build": { off: true } } } }, owner()))).status).toBe(400);
    expect(finish.setProjectFinishSteps).not.toHaveBeenCalled();
  });
});

// The real store (config.json in the fixture's data folder): what a POST
// writes is what the next GET, and the next run, reads.
describe("a project's proof pack", () => {
  const proofOf = async (auth: Auth) => (await (await GET(get(auth, "?project=site"))).json()).projectProofPack;
  /** "site" as these tests' resolver answers it: a code project, and no folder project of that name. */
  const SITE = { kind: "codeProject", name: "site", shared: false } as const;

  it("reads beside the project's finish steps with its defaults: the safe summary published, screenshots on, no command", async () => {
    expect(await proofOf(agent())).toEqual({
      project: "site", kind: "codeProject", publish: "summary", screens: true, command: null, timeoutSec: 300,
      publishModes: ["summary", "detailed", "none"], minTimeoutSec: 10, maxTimeoutSec: 900, maxCommandChars: 300,
    });
    expect((await (await GET(get(agent()))).json())).not.toHaveProperty("projectProofPack");
    expect((await GET(get(agent(), "?project=..%2Fetc"))).status).toBe(400);
  });

  it("refuses the MCP bearer a proof command, its time limit and the detailed part as the owner's setting, nothing written", async () => {
    for (const change of [{ command: "./prove.sh" }, { timeoutSec: 60 }, { publish: "detailed" }]) {
      const res = await POST(post({ projectProofPack: { project: "site", ...change } }, agent()));
      expect(res.status, JSON.stringify(change)).toBe(400);
      const json = await res.json();
      expect(json.kind).toBe("owner_setting");
      expect(json.error).toMatch(/^Only the owner can .*Settings page\.$/);
    }
    expect(await proofOf(owner())).toMatchObject({ publish: "summary", screens: true, command: null, timeoutSec: 300 });
  });

  it("lets the owner set a proof command, its time limit and the detailed part, and answers the project's pack", async () => {
    const res = await POST(post({ projectProofPack: { project: "site", command: "./prove.sh --quick", timeoutSec: 120, publish: "detailed" } }, owner()));
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.changed).toEqual(["projectProofPack"]);
    expect(json.settings.projectProofPack).toMatchObject({ project: "site", publish: "detailed", screens: true, command: "./prove.sh --quick", timeoutSec: 120 });
    expect(await proofOf(agent())).toMatchObject({ publish: "detailed", command: "./prove.sh --quick", timeoutSec: 120 });
  });

  it("lets the assistant switch screenshots off, publish less and clear the command", async () => {
    expect((await POST(post({ projectProofPack: { project: "site", command: "./prove.sh", publish: "detailed" } }, owner()))).status).toBe(200);
    const res = await POST(post({ projectProofPack: { project: "site", screens: false, publish: "none", command: null } }, agent()));
    expect(res.status).toBe(200);
    expect((await res.json()).settings.projectProofPack).toMatchObject({ publish: "none", screens: false, command: null, timeoutSec: 300 });
  });

  it("refuses the MCP bearer publishing more than the project does now: none stays none until the owner raises it", async () => {
    expect((await POST(post({ projectProofPack: { project: "site", publish: "none" } }, owner()))).status).toBe(200);
    const res = await POST(post({ projectProofPack: { project: "site", publish: "summary" } }, agent()));
    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json.kind).toBe("owner_setting");
    expect(json.error).toMatch(/^Only the owner can publish more of the proof pack .*Settings page\.$/);
    expect(await proofOf(owner())).toMatchObject({ publish: "none" });
    // Keeping it, or lowering it, is still the assistant's.
    expect((await POST(post({ projectProofPack: { project: "site", publish: "none", screens: false } }, agent()))).status).toBe(200);
    expect((await POST(post({ projectProofPack: { project: "site", publish: "summary" } }, owner()))).status).toBe(200);
    expect(await proofOf(agent())).toMatchObject({ publish: "summary", screens: false });
  });

  it("lets the MCP bearer keep the detailed part the owner set, and refuses it raising summary or none to detailed (CodeRabbit 4990274491)", async () => {
    expect((await POST(post({ projectProofPack: { project: "site", publish: "detailed" } }, owner()))).status).toBe(200);
    const kept = await POST(post({ projectProofPack: { project: "site", publish: "detailed", screens: false } }, agent()));
    expect(kept.status).toBe(200);
    expect((await kept.json()).settings.projectProofPack).toMatchObject({ publish: "detailed", screens: false });
    for (const stored of ["summary", "none"] as const) {
      expect((await POST(post({ projectProofPack: { project: "site", publish: stored } }, owner()))).status).toBe(200);
      const raised = await POST(post({ projectProofPack: { project: "site", publish: "detailed" } }, agent()));
      expect(raised.status, stored).toBe(400);
      const json = await raised.json();
      expect(json.kind).toBe("owner_setting");
      expect(json.error).toMatch(/^Only the owner can publish more of the proof pack .*Settings page\.$/);
      expect(await proofOf(owner())).toMatchObject({ publish: stored });
    }
    // Kept as checked, a raise as written: an owner who lowered it meanwhile keeps theirs.
    const seam = await import("@/lib/coding-settings-patch");
    const store = await import("@/lib/coding-proof-pack-run");
    await store.setProjectProofPack(SITE, { publish: "detailed" });
    const checked = await seam.checkCodingSettingsPatch({ projectProofPack: { project: "site", publish: "detailed" } }, []);
    expect(checked.ok).toBe(true);
    if (!checked.ok) return;
    await store.setProjectProofPack(SITE, { publish: "summary" });
    expect(await seam.applyCodingSettingsPatch(checked.patch, "assistant").then(() => null, (err: unknown) => err)).toMatchObject({ kind: "owner_setting" });
    expect(await proofOf(owner())).toMatchObject({ publish: "summary" });
  });

  it("re-checks the assistant's mode inside the write: an owner who turned publishing off meanwhile keeps none", async () => {
    const seam = await import("@/lib/coding-settings-patch");
    const store = await import("@/lib/coding-proof-pack-run");
    // Checked while the project still published the summary: not a raise then.
    const checked = await seam.checkCodingSettingsPatch({ projectProofPack: { project: "site", publish: "summary" } }, []);
    expect(checked.ok).toBe(true);
    if (!checked.ok) return;
    const ownerOff = store.setProjectProofPack(SITE, { publish: "none" });
    const assistant = seam.applyCodingSettingsPatch(checked.patch, "assistant").then(() => null, (err: unknown) => err);
    await ownerOff;
    expect(await assistant).toMatchObject({ kind: "owner_setting", message: expect.stringMatching(/^Only the owner can publish more of the proof pack/) });
    expect(await proofOf(owner())).toMatchObject({ publish: "none" });
    // Through the route: the owner's write lands between the check and the
    // write (during the switch applied first), and the answer is the check's own.
    await store.setProjectProofPack(SITE, { publish: "summary" });
    finish.setFinishStepsSwitch.mockImplementationOnce(async (on: boolean) => {
      await store.setProjectProofPack(SITE, { publish: "none" });
      return on;
    });
    const res = await POST(post({ finishSteps: true, projectProofPack: { project: "site", publish: "summary" } }, agent()));
    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json.kind).toBe("owner_setting");
    expect(json.error).toMatch(/^Only the owner can publish more of the proof pack .*Settings page\.$/);
    expect(await proofOf(owner())).toMatchObject({ publish: "none" });
  });

  it("keeps a code project's proof pack and a folder project's of the same name apart: each reads and writes its own (CodeRabbit 5008677408)", async () => {
    const { resolveWorkingDirectory } = await import("@/lib/coding-agent");
    // A folder is the one of that name in the project folder; an id, the code project.
    vi.mocked(resolveWorkingDirectory).mockImplementation(async (input: { projectId?: string | null; directory?: string | null }) => (input.directory
      ? { directory: `/srv/owner-projects/${input.directory}`, projectId: null }
      : { directory: `/srv/projects/${input.projectId}`, projectId: input.projectId ?? null }));
    const proof = async (kind: string) => (await (await GET(get(owner(), `?project=site&kind=${kind}`))).json()).projectProofPack;
    expect((await POST(post({ projectProofPack: { project: "site", kind: "codeProject", command: "./prove.sh", publish: "detailed" } }, owner()))).status).toBe(200);
    expect((await POST(post({ projectProofPack: { project: "site", kind: "folder", screens: false } }, owner()))).status).toBe(200);
    expect(await proof("codeProject")).toMatchObject({ project: "site", kind: "codeProject", publish: "detailed", screens: true, command: "./prove.sh" });
    expect(await proof("folder")).toMatchObject({ project: "site", kind: "folder", publish: "summary", screens: false, command: null });
    // The rows a run of each reads (coding-agent.ts proofProjectFor).
    const store = await import("@/lib/coding-proof-pack-run");
    expect((await store.readProjectProofPack({ kind: "codeProject", name: "site", shared: true })).command).toBe("./prove.sh");
    expect((await store.readProjectProofPack({ kind: "folder", name: "site", shared: true })).command).toBeNull();
    expect((await POST(post({ projectProofPack: { project: "site", kind: "both", screens: false } }, owner()))).status).toBe(400);
  });

  it("refuses a command that kills by name, an unknown field, a time limit out of range, no project and two projects at once, before anything is written", async () => {
    for (const body of [
      { projectProofPack: { project: "site", command: "killall node" } },
      { projectProofPack: { project: "site", colour: "red" } },
      { projectProofPack: { project: "site", timeoutSec: 5 } },
      { projectProofPack: { screens: false } },
      { projectProofPack: { project: "shop", screens: false }, projectFinishSteps: { project: "site", steps: { "node-build": { off: true } } } },
    ]) {
      expect((await POST(post(body, owner()))).status, JSON.stringify(body)).toBe(400);
    }
    expect(finish.setProjectFinishSteps).not.toHaveBeenCalled();
    expect(await proofOf(owner())).toMatchObject({ publish: "summary", screens: true, command: null, timeoutSec: 300 });
  });
});
