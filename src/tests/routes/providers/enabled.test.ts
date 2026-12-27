/**
 * POST /setup-api/providers/enabled — the owner's per-provider switch.
 *
 * Two properties under test. The AGENT cannot flip it: middleware admits the
 * MCP bearer to every /setup-api/* path, so the route has to refuse it
 * in-handler with the real cookie verifier, the way coding-agent/enable does.
 * And the DEFAULT cannot be switched off: a box whose default is off has
 * nowhere to send the next message, so the refusal — with the fix in its
 * message — lands here rather than in every consumer.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { createSessionCookie } from "@/lib/auth";
import { saveEnv } from "@/tests/helpers/env";

vi.mock("@/lib/harness", () => ({ getActiveHarness: vi.fn() }));
vi.mock("@/lib/harness/credentials", () => ({ hasClawaiToken: vi.fn() }));
// OpenClaw 2026.11.3's credential writes go through src/lib/openclaw-auth-ops.ts
// (the gateway's RPCs while it runs; its own unit tests cover that). Here they
// take its offline arm, the CLI argv this file has always asserted.
vi.mock("@/lib/openclaw-auth-ops", async () => {
  const { spawnOpenclawCli } = await import("@/lib/openclaw-config");
  const cli = (args: string[], opts: Record<string, unknown> = {}) => spawnOpenclawCli(args, { timeoutMs: 60_000, ...opts });
  return {
    providerOfProfileId: (id: string) => id.split(":")[0]?.trim().toLowerCase() ?? "",
    saveOpenclawApiKey: async (provider: string, profileId: string, key: string) => {
      await cli(["models", "auth", "paste-api-key", "--provider", provider, "--profile-id", profileId], { stdinData: key + "\n" });
      return { via: "cli", profileId };
    },
    logoutOpenclawAuthProfiles: async (_provider: string, ids: string[]) => {
      for (const id of ids) await cli(["models", "auth", "logout", id, "--yes"]);
      return ids;
    },
    setOpenclawAuthOrder: async (provider: string, order: string[] | null) => {
      await cli(order && order.length ? ["models", "auth", "order", "set", "--provider", provider, ...order] : ["models", "auth", "order", "clear", "--provider", provider]);
    },
    withOpenclawGatewayStopped: async <T,>(work: () => Promise<T>) => work(),
  };
});

vi.mock("@/lib/openclaw-config", () => ({ readConfig: vi.fn(), runOpenclawConfigSet: vi.fn(), runOpenclawConfigSetBatch: vi.fn() }));
const backupsMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/automatic-model-switch", () => ({ readBackupChatModels: backupsMock }));
vi.mock("@/lib/hermes-cli", () => ({ runHermesCli: vi.fn(async () => ({ code: 0, stdout: "", stderr: "" })) }));
vi.mock("@/lib/hermes-model-options", () => ({ getModelOptions: vi.fn() }));
// The catalogue is told out-of-band; the real one forks `openclaw models list`.
vi.mock("@/app/setup-api/ai-models/catalog/route", () => ({
  notifyProviderSetChanged: vi.fn(),
  refreshInBackground: vi.fn(),
}));
// An in-memory store behind the real module's constants, so the round trip is
// what a device would see: the write the route makes is the read the next
// status makes. (The cookie verifier reads `DATA_DIR` at import.)
vi.mock("@/lib/config-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/config-store")>()),
  get: vi.fn(),
  set: vi.fn(),
}));
// The real rule, behind a spy: every test below runs the genuine
// setProviderEnabled, and the log test alone answers "ok" for an id the rule
// would refuse, to see what the route writes for it.
// TASK-3850: the coding agent's use of the ChatGPT sign-in follows the switch.
vi.mock("@/lib/coding-openai", () => ({ setSharedChatGPT: vi.fn() }));
vi.mock("@/lib/provider-enablement", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/provider-enablement")>()),
  setProviderEnabled: vi.fn(),
}));

const SESSION_SECRET = "a".repeat(64);

let POST: (req: Request) => Promise<Response>;
let restore: () => void;
let store: Map<string, unknown>;
let getActiveHarness: Mock;
let readConfig: Mock;
let getModelOptions: Mock;
let configSet: Mock;
let setProviderEnabled: Mock;
let notifyProviderSetChanged: Mock;
let refreshInBackground: Mock;
let setSharedChatGPT: Mock;

function ownerCookie(): string {
  return `clawbox_session=${createSessionCookie(3600, SESSION_SECRET)}`;
}

function request(init: { cookie?: string; bearer?: string; body?: unknown; raw?: string } = {}): Request {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (init.cookie) headers.cookie = init.cookie;
  if (init.bearer) headers.authorization = `Bearer ${init.bearer}`;
  return new Request("http://localhost/setup-api/providers/enabled", {
    method: "POST",
    headers,
    body: init.raw ?? JSON.stringify(init.body ?? { provider: "openrouter", enabled: false }),
  });
}

/** The owner asking. */
const asOwner = (body: unknown) => POST(request({ cookie: ownerCookie(), body }));

interface Row { id: string; state: string; isDefault: boolean; enabled: boolean }
const rowFor = (body: { providers: Row[] }, id: string): Row | undefined =>
  body.providers.find((p) => p.id === id);

beforeEach(async () => {
  restore = saveEnv("SESSION_SECRET");
  vi.resetModules();
  vi.clearAllMocks();
  process.env.SESSION_SECRET = SESSION_SECRET;
  store = new Map();

  ({ getActiveHarness } = (await import("@/lib/harness")) as unknown as { getActiveHarness: Mock });
  ({ readConfig } = (await import("@/lib/openclaw-config")) as unknown as { readConfig: Mock });
  ({ getModelOptions } = (await import("@/lib/hermes-model-options")) as unknown as { getModelOptions: Mock });
  const configStore = (await import("@/lib/config-store")) as unknown as { get: Mock; set: Mock };
  configSet = configStore.set;
  configStore.get.mockImplementation(async (key: string) => store.get(key));
  configStore.set.mockImplementation(async (key: string, value: unknown) => { store.set(key, value); });
  (await import("@/lib/harness/credentials") as unknown as { hasClawaiToken: Mock }).hasClawaiToken.mockResolvedValue(false);
  ({ setProviderEnabled } = (await import("@/lib/provider-enablement")) as unknown as { setProviderEnabled: Mock });
  const enablement = await vi.importActual<typeof import("@/lib/provider-enablement")>("@/lib/provider-enablement");
  setProviderEnabled.mockImplementation(enablement.setProviderEnabled);

  // An OpenClaw box with Anthropic as its default and OpenRouter connected.
  getActiveHarness.mockResolvedValue("openclaw");
  readConfig.mockResolvedValue({
    auth: { profiles: { "anthropic:default": { provider: "anthropic", mode: "oauth" } } },
    models: { providers: { openrouter: { apiKey: "sk-or-secret" } } },
    agents: { defaults: { model: { primary: "anthropic/claude-sonnet-4-6" } } },
  });

  ({ notifyProviderSetChanged, refreshInBackground } = (await import("@/app/setup-api/ai-models/catalog/route")) as unknown as { notifyProviderSetChanged: Mock; refreshInBackground: Mock });

  ({ setSharedChatGPT } = (await import("@/lib/coding-openai")) as unknown as { setSharedChatGPT: Mock });
  ({ POST } = await import("@/app/setup-api/providers/enabled/route"));
});

afterEach(() => restore());

describe("who may flip the switch", () => {
  it("refuses the MCP bearer, which is what the agent holds", async () => {
    const res = await POST(request({ bearer: "any-valid-looking-token-value" }));
    expect(res.status).toBe(403);
    expect((await res.json()).kind).toBe("owner_only");
    expect(configSet).not.toHaveBeenCalled();
  });

  it("refuses a request with no credential with the identical answer", async () => {
    const withBearer = await POST(request({ bearer: "any-valid-looking-token-value" }));
    const bare = await POST(request());
    expect(bare.status).toBe(403);
    expect(await bare.json()).toEqual(await withBearer.json());
  });
});

describe("what it refuses before writing", () => {
  it.each([
    ["a missing provider", { enabled: false }],
    ["an empty provider", { provider: "  ", enabled: false }],
    ["a non-boolean switch", { provider: "openrouter", enabled: "off" }],
    ["a body that is a bare string", "openrouter"],
  ])("answers 400 to %s", async (_label, body) => {
    const res = await asOwner(body);
    expect(res.status).toBe(400);
    expect(configSet).not.toHaveBeenCalled();
  });

  it("answers 400 to a body that is not JSON at all", async () => {
    const res = await POST(request({ cookie: ownerCookie(), raw: "not json" }));
    expect(res.status).toBe(400);
  });

  it("will not switch off the current default, and says what to do instead", async () => {
    const res = await asOwner({ provider: "anthropic", enabled: false });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: "Make another provider the default first.",
      kind: "is_default",
    });
    expect(configSet).not.toHaveBeenCalled();
  });

  it("answers 404 for a provider this box has no row for", async () => {
    const res = await asOwner({ provider: "fireworks", enabled: false });
    expect(res.status).toBe(404);
    expect((await res.json()).kind).toBe("unknown_provider");
    expect(configSet).not.toHaveBeenCalled();
  });
});

describe("the fallback list (TASK-2522)", () => {
  it("drops the switched-off provider's models on OpenClaw, and only those", async () => {
    const { runOpenclawConfigSet } = await import("@/lib/openclaw-config");
    readConfig.mockResolvedValue({
      auth: { profiles: { "anthropic:default": { provider: "anthropic", mode: "oauth" } } },
      models: { providers: { openrouter: { apiKey: "sk-or-secret" } } },
      agents: { defaults: { model: { primary: "anthropic/claude-sonnet-4-6", fallbacks: ["deepseek/deepseek-v4-flash", "openrouter/x/y"] } } },
    });
    expect((await asOwner({ provider: "openrouter", enabled: false })).status).toBe(200);
    expect(vi.mocked(runOpenclawConfigSet).mock.calls).toEqual([[["agents.defaults.model.fallbacks", '["deepseek/deepseek-v4-flash"]', "--json"]]]);

    expect((await asOwner({ provider: "openrouter", enabled: true })).status).toBe(200);
    expect(runOpenclawConfigSet).toHaveBeenCalledTimes(1);
  });

  it("fills the place it leaves empty with the other connected providers, after the drop has landed", async () => {
    const { runOpenclawConfigSet, runOpenclawConfigSetBatch } = await import("@/lib/openclaw-config");
    readConfig.mockResolvedValue({
      auth: { profiles: { "anthropic:default": { provider: "anthropic", mode: "oauth" } } },
      models: { providers: { openrouter: { apiKey: "sk-or-secret" } } },
      agents: { defaults: { model: { primary: "anthropic/claude-sonnet-4-6", fallbacks: ["openrouter/x/y"] } } },
    });
    backupsMock.mockResolvedValue(["google/gemini-2.5-flash"]);
    expect((await asOwner({ provider: "openrouter", enabled: false })).status).toBe(200);
    expect(backupsMock).toHaveBeenCalledWith("anthropic/claude-sonnet-4-6");
    expect(vi.mocked(runOpenclawConfigSet).mock.calls).toEqual([[["agents.defaults.model.fallbacks", "[]", "--json"]]]);
    expect(vi.mocked(runOpenclawConfigSetBatch).mock.calls.flatMap(([ops]) => ops).at(-1))
      .toEqual(["agents.defaults.model.fallbacks", '["google/gemini-2.5-flash"]', "--json"]);
  });

  it("takes ClawBox's own cloud list back when a local engine is switched on again on Hermes", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "providers-enabled-"));
    vi.stubEnv("HERMES_HOME", home);
    try {
      writeFileSync(path.join(home, "config.yaml"), "fallback_providers:\n  - provider: clawai\n    model: deepseek-v4-flash\n");
      store.set("hermes_auto_fallbacks", [{ provider: "clawai", model: "deepseek-v4-flash" }]);
      getActiveHarness.mockResolvedValue("hermes");
      setProviderEnabled.mockResolvedValue({ ok: true, provider: "clawext" });
      expect((await asOwner({ provider: "clawext", enabled: true })).status).toBe(200);
      const { runHermesCli } = await import("@/lib/hermes-cli");
      expect(vi.mocked(runHermesCli).mock.calls).toEqual([[["config", "set", "fallback_providers", "[]"]]]);
    } finally {
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("drops it from Hermes' own list", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "providers-enabled-"));
    vi.stubEnv("HERMES_HOME", home);
    try {
      writeFileSync(path.join(home, "config.yaml"), "fallback_providers:\n  - provider: clawai\n    model: deepseek-v4-flash\n  - provider: nous\n    model: hermes-4\n");
      getActiveHarness.mockResolvedValue("hermes");
      setProviderEnabled.mockResolvedValue({ ok: true, provider: "nous" });
      expect((await asOwner({ provider: "nous", enabled: false })).status).toBe(200);
      const { runHermesCli } = await import("@/lib/hermes-cli");
      expect(vi.mocked(runHermesCli).mock.calls).toEqual([[["config", "set", "fallback_providers", '[{"provider":"clawai","model":"deepseek-v4-flash"}]']]]);
    } finally {
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("the log line", () => {
  // TASK-723. The line used to be built from the BODY's spelling of the id,
  // run through `logSafe` — which CodeQL does not recognise as a barrier (the
  // note in ai-models/configure/route.ts says so), and which is only ever
  // damage control over text a request chose. The rule has already matched the
  // id to one of the box's own rows by this point, so the honest thing to name
  // is that row: an id from our enumeration, not from `request.json()`.
  it("names the id the box flipped, not the caller's spelling of it", async () => {
    // The real rule, no mock: `deepseek` is ClawBox AI's wire id in
    // openclaw.json and `clawai` is the row — and the key the switch is stored
    // under. An operator grepping the journal for the switch that moved wants
    // the id the box actually flipped.
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    const res = await asOwner({ provider: "deepseek", enabled: false });

    expect(res.status).toBe(200);
    expect(store.get("ai_disabled_providers")).toEqual(["clawai"]);
    const lines = error.mock.calls.map((call) => call.join(" ")).filter((line) => line.includes("switched off"));
    expect(lines).toEqual(["[providers] clawai switched off by the owner"]);
  });

  it("cannot be made to carry a second, forged record", async () => {
    // A newline in the body used to reach the journal as U+FFFD — one line, so
    // not a forged RECORD, but still a sentence a request wrote into an
    // operator's log. Nothing off the body reaches the line now.
    //
    // The REAL rule, deliberately not a mock: `normalizeProviderId` collapses
    // this onto `openrouter` through its `startsWith` arm and the fixture has
    // that row, so the whole chain answers — a mocked `{ok:true, provider}`
    // would only pin that the route interpolates the field it is handed.
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    const res = await asOwner({ provider: "openrouter\n[providers] forged line", enabled: false });

    expect(res.status).toBe(200);
    expect(store.get("ai_disabled_providers")).toEqual(["openrouter"]);
    const lines = error.mock.calls.map((call) => call.join(" ")).filter((line) => line.includes("switched off"));
    expect(lines).toEqual(["[providers] openrouter switched off by the owner"]);
  });

  it("keeps one line even when the ROW's own id carries a newline", async () => {
    // The id is the box's, not the request's — and that is a statement about
    // WHO wrote it, not about its shape. `readOpenclawStatus` pushes the prefix
    // of `agents.defaults.model.primary` as a row of its own (provider-status
    // `rows.push({ id: defaultProvider … })`) and `normalizeProviderId` only
    // trims and lowercases, so an agent that may run `openclaw config set` —
    // and may NOT post here — chooses that id. `logSafe` is what keeps the
    // record one bounded line whatever it says.
    //
    // Switched ON, not off: the `is_default` refusal covers only the off
    // direction, so this is the reachable path where such a row's id actually
    // reaches the journal.
    const forged = "boot\n[providers] anthropic switched on by the owner";
    readConfig.mockResolvedValue({
      auth: { profiles: { "anthropic:default": { provider: "anthropic", mode: "oauth" } } },
      models: { providers: { openrouter: { apiKey: "sk-or-secret" } } },
      agents: { defaults: { model: { primary: `${forged}/x` } } },
    });
    store.set("ai_disabled_providers", [forged]);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    const res = await asOwner({ provider: forged, enabled: true });

    expect(res.status).toBe(200);
    const lines = error.mock.calls.map((call) => call.join(" ")).filter((line) => line.includes("switched on"));
    expect(lines).toHaveLength(1);
    // ONE record: the newline is replaced rather than passed through, so the
    // owner's flip cannot write the agent's sentence as a second journal line.
    expect(lines[0]).not.toContain("\n");
    expect(lines[0]).toBe(
      "[providers] boot�[providers] anthropic switched on by the owner switched on by the owner",
    );
  });
});

describe("the round trip", () => {
  it("switches a provider off, reports it in the fresh status, and back on again", async () => {
    const off = await asOwner({ provider: "openrouter", enabled: false });
    expect(off.status).toBe(200);
    const offBody = await off.json();
    // Off, yet still connected: the credential is kept, that is the point.
    expect(rowFor(offBody, "openrouter")).toMatchObject({ enabled: false, state: "connected" });
    expect(rowFor(offBody, "anthropic")!.enabled).toBe(true);
    expect(store.get("ai_disabled_providers")).toEqual(["openrouter"]);

    const on = await asOwner({ provider: "openrouter", enabled: true });
    expect(on.status).toBe(200);
    expect(rowFor(await on.json(), "openrouter")!.enabled).toBe(true);
    expect(store.get("ai_disabled_providers")).toEqual([]);
  });

  // The flip writes ONE thing: ClawBox's own `ai_disabled_providers` key, in
  // ClawBox's own store. `openclaw models list` has never heard of it, and the
  // catalogue route never reads it — so this switch cannot change what the
  // catalogue enumerates, and announcing it spent a full ~3-minute, ~2-core
  // `openclaw models list` on a Jetson per click (twice for an off-and-on) to
  // be told the same rows again, clearing the failed-refresh backoff each
  // time. The enumeration DOES change later, when the next save or chat-model
  // pick re-gates the anthropic plugin — and that write counts its own change.
  it("does not spend an enumeration on a switch the catalogue cannot see", async () => {
    setProviderEnabled.mockResolvedValue({ ok: true, provider: "openrouter" });

    await asOwner({ provider: "openrouter", enabled: false });
    await asOwner({ provider: "openrouter", enabled: true });
    await asOwner({ provider: "anthropic", enabled: false });

    expect(notifyProviderSetChanged).not.toHaveBeenCalled();
    expect(refreshInBackground).not.toHaveBeenCalled();
  });

  it("ends and restores the coding agent's use of the ChatGPT sign-in with the OpenAI switch, and no other", async () => {
    setProviderEnabled.mockResolvedValue({ ok: true, provider: "openai" });
    await asOwner({ provider: "openai", enabled: false });
    expect(setSharedChatGPT).toHaveBeenLastCalledWith(false, { onceDecided: true });
    await asOwner({ provider: "openai", enabled: true });
    expect(setSharedChatGPT).toHaveBeenLastCalledWith(true, { onceDecided: true });
    setProviderEnabled.mockResolvedValue({ ok: true, provider: "openrouter" });
    await asOwner({ provider: "openrouter", enabled: false });
    expect(setSharedChatGPT).toHaveBeenCalledTimes(2);
  });

  it("stores the canonical id whatever spelling the caller used", async () => {
    // `deepseek` is ClawBox AI's wire id in openclaw.json; the strip's row —
    // and so the switch — is `clawai`. A list keyed by the other spelling
    // would never be seen by the status that stamps `enabled`.
    const res = await asOwner({ provider: "deepseek", enabled: false });
    expect(res.status).toBe(200);
    expect(rowFor(await res.json(), "clawai")!.enabled).toBe(false);
    expect(store.get("ai_disabled_providers")).toEqual(["clawai"]);
  });

  it("switches the default back on even though it can never be switched off", async () => {
    // Re-enabling is always safe; only the off direction has the rule.
    const res = await asOwner({ provider: "anthropic", enabled: true });
    expect(res.status).toBe(200);
    expect(store.get("ai_disabled_providers")).toEqual([]);
  });

  it("keys a Hermes provider by its own id rather than a folded one", async () => {
    getActiveHarness.mockResolvedValue("hermes");
    getModelOptions.mockResolvedValue({
      providers: [
        { id: "anthropic", name: "Anthropic", authenticated: true, isUserDefined: false, source: "d", total: 3, models: [] },
        { id: "openai-codex", name: "OpenAI", authenticated: true, isUserDefined: false, source: "d", total: 1, models: [] },
      ],
      current: { provider: "anthropic", model: "claude-sonnet-5" },
      reasoning: "medium",
      fetchedAt: Date.now(),
      source: "dashboard",
      stale: false,
    });

    const res = await asOwner({ provider: "openai-codex", enabled: false });
    expect(res.status).toBe(200);
    expect(rowFor(await res.json(), "openai-codex")!.enabled).toBe(false);
    expect(store.get("ai_disabled_providers")).toEqual(["openai-codex"]);
  });
});
