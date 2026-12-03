/**
 * `credentialLane` on the provider rows (src/lib/provider-status.ts).
 *
 * OpenAI files two independent credentials under ONE provider — `openai:manual`
 * (an API key) and `openai:chatgpt` (the ChatGPT sign-in) — and either one makes
 * the single row read "Connected". The row has to stay single (TASK-2055: two
 * OpenAI rows got the wrong one picked on a ChatGPT-only box and every turn was
 * refused), so it names the store a turn would actually spend instead.
 *
 * Found on a box where a pasted API key and an existing sign-in were both
 * present and no surface said the key was the one answering.
 */
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";

vi.mock("@/lib/harness", () => ({ getActiveHarness: vi.fn() }));
vi.mock("@/lib/harness/credentials", () => ({ hasClawaiToken: vi.fn(async () => false) }));
vi.mock("@/lib/clawbox-ai-portal-tier", () => ({ clawaiTokenRejectedByPortal: vi.fn(() => false) }));
vi.mock("@/lib/openclaw-config", () => ({ readConfig: vi.fn(async () => ({})) }));
vi.mock("@/lib/hermes-model-options", () => ({ getModelOptions: vi.fn(), probeStillOwed: vi.fn(async () => false) }));
vi.mock("@/lib/hermes-cli", () => ({ runHermesCli: vi.fn() }));
vi.mock("@/lib/plugin-repair", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/plugin-repair")>()),
  readPluginRepairs: vi.fn(async () => ({})),
}));
vi.mock("@/lib/provider-runnable", () => ({ readProviderRunnable: vi.fn(async () => new Map()) }));
vi.mock("@/lib/config-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/config-store")>()),
  get: vi.fn(async () => null),
}));
// The gateway's own store: mocked so the test states what core would try, in
// core's order, without a real ~/.openclaw on the machine under test.
vi.mock("@/lib/openclaw-auth-store", () => ({
  readGatewayProviderAuth: vi.fn(() => ({ kind: "no-store" })),
  readGatewayAuthProfile: vi.fn(() => ({ kind: "no-store" })),
}));

let readProviderStatus: typeof import("@/lib/provider-status").readProviderStatus;
let providerCredentialLane: typeof import("@/lib/provider-status").providerCredentialLane;
let getActiveHarness: Mock;
let readConfig: Mock;
let readGatewayProviderAuth: Mock;
let readGatewayAuthProfile: Mock;

beforeEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  ({ getActiveHarness } = (await import("@/lib/harness")) as unknown as { getActiveHarness: Mock });
  ({ readConfig } = (await import("@/lib/openclaw-config")) as unknown as { readConfig: Mock });
  ({ readGatewayProviderAuth } = (await import("@/lib/openclaw-auth-store")) as unknown as { readGatewayProviderAuth: Mock });
  ({ readGatewayAuthProfile } = (await import("@/lib/openclaw-auth-store")) as unknown as { readGatewayAuthProfile: Mock });
  readGatewayProviderAuth.mockReturnValue({ kind: "no-store" });
  readGatewayAuthProfile.mockReturnValue({ kind: "no-store" });
  getActiveHarness.mockResolvedValue("openclaw");
  ({ readProviderStatus, providerCredentialLane } = await import("@/lib/provider-status"));
});

afterEach(() => vi.clearAllMocks());

/** A store read: which profiles it lists and the order core would try them. */
function store(profiles: Array<{ profileId: string; type: string }>, order: string[] | null = null) {
  return {
    kind: "present",
    profiles: profiles.map((p) => ({
      profileId: p.profileId,
      type: p.type,
      fingerprint: "f",
      refreshFingerprint: null,
      expires: null,
      fenced: false,
      fence: null,
    })),
    order,
    failures: {},
  };
}

const BOTH_PROFILES = {
  "openai:chatgpt": { provider: "openai", mode: "oauth" },
  "openai:manual": { provider: "openai", mode: "api_key" },
};

describe("providerCredentialLane", () => {
  it("a key written onto the provider definition wins outright — core pins api-key and drops the sign-in", () => {
    // Both stores are full, and the config order would pick the sign-in. The
    // definition key still decides, because core reads it before any profile
    // (see `clawbox-ai-models.ts`: the measured 401s when a literal key and an
    // OAuth profile share a provider).
    expect(
      providerCredentialLane(
        {
          auth: { profiles: BOTH_PROFILES, order: { openai: ["openai:chatgpt", "openai:manual"] } },
          models: { providers: { openai: { apiKey: "sk-proj-literal-012345" } } },
        },
        "openai",
      ),
    ).toBe("api-key");
  });

  it("names the sign-in when the config order tries it first", () => {
    expect(providerCredentialLane({ auth: { profiles: BOTH_PROFILES, order: { openai: ["openai:chatgpt", "openai:manual"] } } }, "openai")).toBe("sign-in");
  });

  it("names the key when the config order tries it first", () => {
    expect(providerCredentialLane({ auth: { profiles: BOTH_PROFILES, order: { openai: ["openai:manual", "openai:chatgpt"] } } }, "openai")).toBe("api-key");
  });

  it("core's STORED order outranks the config one", async () => {
    readGatewayProviderAuth.mockReturnValue(
      store([{ profileId: "openai:manual", type: "api_key" }, { profileId: "openai:chatgpt", type: "oauth" }], ["openai:manual", "openai:chatgpt"]),
    );
    // The config says the sign-in; the store says the key, and the store is
    // what a turn obeys.
    expect(providerCredentialLane({ auth: { profiles: BOTH_PROFILES, order: { openai: ["openai:chatgpt"] } } }, "openai")).toBe("api-key");
  });

  it("names a profile that lives only in the store — a sign-in added by `models auth login`", () => {
    readGatewayProviderAuth.mockReturnValue(store([{ profileId: "openai:chatgpt", type: "oauth" }]));
    expect(providerCredentialLane({ auth: { profiles: {} } }, "openai")).toBe("sign-in");
  });

  it("one profile needs no order to be named", () => {
    expect(providerCredentialLane({ auth: { profiles: { "openai:manual": { provider: "openai", mode: "api_key" } } } }, "openai")).toBe("api-key");
  });

  it("a ClawBox AI token in the openai slot is not an OpenAI credential and is skipped", () => {
    readGatewayProviderAuth.mockReturnValue({ kind: "no-store" });
    expect(providerCredentialLane({ models: { providers: { openai: { apiKey: "claw_portaltoken_abcdef012345" } } } }, "openai")).toBeUndefined();
  });

  it("says nothing rather than guessing when the profiles disagree and no order exists", () => {
    expect(providerCredentialLane({ auth: { profiles: BOTH_PROFILES } }, "openai")).toBeUndefined();
  });

  it("says nothing when the store is unreadable and there is no config order", () => {
    readGatewayProviderAuth.mockReturnValue({ kind: "unreadable", cause: "EACCES" });
    expect(providerCredentialLane({ auth: { profiles: BOTH_PROFILES } }, "openai")).toBeUndefined();
  });

  it("does not fall back to the config order when the store is unreadable", () => {
    // The store's order is what core tries; an unreadable store means this
    // reader cannot see it, and the config's copy can be stale against it.
    readGatewayProviderAuth.mockReturnValue({ kind: "unreadable", cause: "EACCES" });
    expect(
      providerCredentialLane(
        { auth: { profiles: BOTH_PROFILES, order: { openai: ["openai:manual", "openai:chatgpt"] } } },
        "openai",
      ),
    ).toBeUndefined();
  });

  it("says nothing for a single config profile when the store is unreadable", () => {
    // The store may hold a sign-in the config never lists (`models auth login`)
    // and core may try it first: one config profile is not the whole answer.
    readGatewayProviderAuth.mockReturnValue({ kind: "unreadable", cause: "EACCES" });
    expect(
      providerCredentialLane({ auth: { profiles: { "openai:manual": { provider: "openai", mode: "api_key" } } } }, "openai"),
    ).toBeUndefined();
  });

  it("never claims a lane for a provider the browser has not filed under openai", () => {
    expect(providerCredentialLane({ auth: { profiles: { "anthropic:default": { provider: "anthropic", mode: "oauth" } } } }, "openai")).toBeUndefined();
  });
});

describe("credentialLane on the row", () => {
  it("rides the openai row and no other", async () => {
    readConfig.mockResolvedValue({
      auth: { profiles: { ...BOTH_PROFILES, "anthropic:default": { provider: "anthropic", mode: "oauth" } }, order: { openai: ["openai:chatgpt"] } },
      models: { providers: {} },
      agents: { defaults: { model: { primary: "anthropic/claude-sonnet-4-6" } } },
    });
    const providers = (await readProviderStatus()).providers;
    expect(providers.find((r) => r.id === "openai")).toMatchObject({ state: "connected", credentialLane: "sign-in" });
    expect(providers.find((r) => r.id === "anthropic")?.credentialLane).toBeUndefined();
  });

  it("is absent when the box cannot say, rather than a default", async () => {
    readConfig.mockResolvedValue({
      auth: { profiles: BOTH_PROFILES },
      models: { providers: {} },
      agents: { defaults: { model: { primary: "anthropic/claude-sonnet-4-6" } } },
    });
    const row = (await readProviderStatus()).providers.find((r) => r.id === "openai");
    expect(row?.state).toBe("connected");
    expect(row && "credentialLane" in row).toBe(false);
  });

  it("is not read at all for a box with no OpenAI credential", async () => {
    readConfig.mockResolvedValue({
      auth: { profiles: { "anthropic:default": { provider: "anthropic", mode: "oauth" } } },
      models: { providers: {} },
      agents: { defaults: { model: { primary: "anthropic/claude-sonnet-4-6" } } },
    });
    const providers = (await readProviderStatus()).providers;
    expect(providers.find((r) => r.id === "openai")?.state).toBe("disconnected");
    expect(readGatewayProviderAuth).not.toHaveBeenCalled();
  });

  it("says nothing about the lane while the sign-in is fenced", async () => {
    // A rejected sign-in is not the credential a turn spends, and the row's
    // state already says "needs reauthentication" — naming it as the lane
    // would read as "this is what we use", which is the opposite of true.
    readConfig.mockResolvedValue({
      auth: { profiles: { "openai:chatgpt": { provider: "openai", mode: "oauth" } } },
      models: { providers: {} },
      agents: { defaults: { model: { primary: "openai/gpt-5.1" } } },
    });
    readGatewayAuthProfile.mockReturnValue({ kind: "present", fence: "failed", storeUpdatedAtMs: 1 });
    const row = (await readProviderStatus()).providers.find((r) => r.id === "openai");
    expect(row?.state).toBe("needs-reauth");
    expect(row && "credentialLane" in row).toBe(false);
  });
});
