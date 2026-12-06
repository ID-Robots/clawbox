import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

vi.mock("@/lib/harness", () => ({ getActiveHarness: vi.fn() }));
vi.mock("@/lib/harness/credentials", () => ({ hasClawaiToken: vi.fn() }));
vi.mock("@/lib/openclaw-config", () => ({ readConfig: vi.fn() }));
vi.mock("@/lib/config-store", () => ({ get: vi.fn(), set: vi.fn(async () => {}) }));
vi.mock("@/lib/hermes-model-options", () => ({
  getModelOptions: vi.fn(),
  probeStillOwed: vi.fn(),
}));
vi.mock("@/lib/clawbox-ai-portal-tier", () => ({ clawaiTokenRejectedByPortal: vi.fn() }));
// The harness's own copy of the ClawBox AI key (`providers.clawai.api_key`);
// empty unless a test says otherwise.
vi.mock("@/lib/hermes-cli", () => ({ runHermesCli: vi.fn(async () => ({ code: 1, stdout: "", stderr: "Config key not set: providers.clawai.api_key" })) }));

let GET: () => Promise<Response>;
let getActiveHarness: Mock;
let hasClawaiToken: Mock;
let readConfig: Mock;
let getConfigValue: Mock;
let getModelOptions: Mock;
let probeStillOwed: Mock;
let clawaiTokenRejectedByPortal: Mock;
let runHermesCli: Mock;

beforeEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  ({ getActiveHarness } = (await import("@/lib/harness")) as unknown as { getActiveHarness: Mock });
  ({ hasClawaiToken } = (await import("@/lib/harness/credentials")) as unknown as { hasClawaiToken: Mock });
  ({ readConfig } = (await import("@/lib/openclaw-config")) as unknown as { readConfig: Mock });
  ({ get: getConfigValue } = (await import("@/lib/config-store")) as unknown as { get: Mock });
  ({ getModelOptions, probeStillOwed } = (await import("@/lib/hermes-model-options")) as unknown as {
    getModelOptions: Mock;
    probeStillOwed: Mock;
  });
  ({ clawaiTokenRejectedByPortal } = (await import("@/lib/clawbox-ai-portal-tier")) as unknown as {
    clawaiTokenRejectedByPortal: Mock;
  });
  ({ runHermesCli } = (await import("@/lib/hermes-cli")) as unknown as { runHermesCli: Mock });
  runHermesCli.mockResolvedValue({ code: 1, stdout: "", stderr: "Config key not set: providers.clawai.api_key" });
  getConfigValue.mockResolvedValue(null);
  hasClawaiToken.mockResolvedValue(false);
  // Nobody has asked the portal yet: the cold answer, and beta's behaviour.
  clawaiTokenRejectedByPortal.mockReturnValue(false);
  // The settled box: the dashboard has answered, so nothing is outstanding.
  probeStillOwed.mockResolvedValue(false);
  ({ GET } = await import("@/app/setup-api/providers/status/route"));
});

function hermesPayload(overrides: Record<string, unknown> = {}) {
  return {
    providers: [
      { id: "anthropic", name: "Anthropic", authenticated: true, isUserDefined: false, source: "d", total: 3, models: [] },
      { id: "openrouter", name: "OpenRouter", authenticated: false, isUserDefined: false, source: "d", total: 0, models: [] },
      { id: "gemini", name: "Gemini", authenticated: null, isUserDefined: false, source: "d", total: 0, models: [] },
    ],
    current: { provider: "anthropic", model: "claude-sonnet-5" },
    reasoning: "medium",
    fetchedAt: Date.now(),
    source: "dashboard",
    stale: false,
    ...overrides,
  };
}

/**
 * The fields a row may carry: the seven the strip renders plus the optional
 * `credentialLane`. Stated once so the two contracts — settled and booting —
 * cannot drift, and so adding a field is one edit here rather than three.
 */
const ROW_FIELDS = ["credentialHeld", "enabled", "id", "isDefault", "label", "section", "state"];
function expectOnlyRowFields(row: Record<string, unknown>) {
  for (const key of Object.keys(row)) expect(ROW_FIELDS.includes(key) || key === "credentialLane").toBe(true);
  for (const key of ROW_FIELDS) expect(row).toHaveProperty(key);
  if ("credentialLane" in row) expect(["api-key", "sign-in"]).toContain(row.credentialLane);
}

interface Row {
  id: string;
  label: string;
  state: string;
  isDefault: boolean;
  enabled: boolean;
  section: string;
}

/** The config store answering ONLY the owner's disabled list. */
function storeDisabled(ids: unknown) {
  getConfigValue.mockImplementation(async (key: string) => (key === "ai_disabled_providers" ? ids : null));
}

const rowFor = (body: { providers: Row[] }, id: string): Row | undefined =>
  body.providers.find((p) => p.id === id);

describe("GET /setup-api/providers/status — Hermes", () => {
  beforeEach(() => getActiveHarness.mockResolvedValue("hermes"));

  it("answers for EVERY provider in one call, not just the active one", async () => {
    getModelOptions.mockResolvedValue(hermesPayload());
    const body = await (await GET()).json();

    // The whole point of the endpoint: no selecting a provider to learn about it.
    expect(body.providers.length).toBeGreaterThan(3);
    expect(body.providers.map((p: { id: string }) => p.id)).toEqual(
      expect.arrayContaining(["clawai", "anthropic", "openrouter", "gemini"]),
    );
  });

  it("maps the three credential answers onto the three honest states", async () => {
    getModelOptions.mockResolvedValue(hermesPayload());
    const body = await (await GET()).json();

    expect(rowFor(body, "anthropic")!.state).toBe("connected");
    expect(rowFor(body, "openrouter")!.state).toBe("disconnected");
    // `authenticated: null` is "we could not tell", NOT "not connected" —
    // telling someone their working key is gone is the worse of the two lies.
    expect(rowFor(body, "gemini")!.state).toBe("unknown");
  });

  it("marks the harness's configured provider as the default", async () => {
    getModelOptions.mockResolvedValue(hermesPayload());
    const body = await (await GET()).json();

    expect(body.defaultProvider).toBe("anthropic");
    expect(rowFor(body, "anthropic")!.isDefault).toBe(true);
    expect(body.providers.filter((p: { isDefault: boolean }) => p.isDefault)).toHaveLength(1);
  });

  it("calls the default provider 'needs-reauth' when it cannot authenticate", async () => {
    // The box is pointed at a provider it has no working credential for. That
    // is the one failure worth its own colour: chat is broken until it is fixed.
    getModelOptions.mockResolvedValue(
      hermesPayload({ current: { provider: "openrouter", model: "x" } }),
    );
    const body = await (await GET()).json();

    expect(rowFor(body, "openrouter")!.state).toBe("needs-reauth");
    expect(rowFor(body, "anthropic")!.state).toBe("connected");
  });

  it("falls back to our credential when the dashboard has no ClawBox AI row", async () => {
    getModelOptions.mockResolvedValue(hermesPayload());
    hasClawaiToken.mockResolvedValue(true);
    const body = await (await GET()).json();

    // The dashboard never enumerated a `clawai` row; the box is linked anyway,
    // and a held credential is evidence of that.
    expect(rowFor(body, "clawai")!.state).toBe("connected");
  });

  it("trusts the key Hermes holds in providers.clawai even when our store has none", async () => {
    // The live regression this guards: on a linked Hermes box the token is
    // Hermes' to hold, so `hasClawaiToken` is false while chat works through
    // it. Reading only our store called the box's ACTIVE provider "Needs
    // sign-in". The key in the harness's own block is the second home.
    getModelOptions.mockResolvedValue(hermesPayload({
      providers: [
        ...hermesPayload().providers,
        { id: "clawai", name: "clawai", authenticated: true, isUserDefined: true, source: "d", total: 2, models: [] },
      ],
      current: { provider: "clawai", model: "deepseek-v4-flash" },
    }));
    hasClawaiToken.mockResolvedValue(false);
    runHermesCli.mockResolvedValue({ code: 0, stdout: "claw_" + "k".repeat(40) + "\n", stderr: "" });
    const body = await (await GET()).json();

    expect(rowFor(body, "clawai")!.state).toBe("connected");
    expect(rowFor(body, "clawai")!.isDefault).toBe(true);
  });

  it("does NOT believe the dashboard's `authenticated` for ClawBox AI when no key exists anywhere", async () => {
    // Hermes flags every user-defined provider with a base_url as
    // authenticated without looking for a key, and `providers.clawai` outlives
    // the credential. A box whose token was removed read "Connected" on the
    // wizard's provider card with "Get device code" underneath.
    getModelOptions.mockResolvedValue(hermesPayload({
      providers: [
        ...hermesPayload().providers,
        { id: "clawai", name: "clawai", authenticated: true, isUserDefined: true, source: "d", total: 2, models: [] },
      ],
      current: { provider: "clawai", model: "deepseek-v4-flash" },
    }));
    hasClawaiToken.mockResolvedValue(false);
    const body = await (await GET()).json();

    expect(rowFor(body, "clawai")!.state).toBe("needs-reauth");
  });

  it("says NOT CONNECTED for ClawBox AI when the dashboard answered and it is simply unlinked", async () => {
    // The dashboard enumerated no clawai row and we hold no token — but the
    // dashboard DID answer (payload not stale), and clawai's link state is fully
    // knowable from our own stores, so a held-nothing box is "not connected",
    // not "unknown". A mid-setup owner staring at their never-linked ClawBox AI
    // row must not be told its state is a mystery.
    getModelOptions.mockResolvedValue(hermesPayload());
    hasClawaiToken.mockResolvedValue(false);
    const body = await (await GET()).json();

    expect(rowFor(body, "clawai")!.state).toBe("disconnected");
  });

  it("keeps ClawBox AI 'unknown' ONLY when the probe itself failed", async () => {
    // Unknown is now reserved for a genuine probe failure: the dashboard could
    // not be asked (stale fallback), so we truly cannot tell.
    getModelOptions.mockResolvedValue(hermesPayload({ stale: true }));
    hasClawaiToken.mockResolvedValue(false);
    const body = await (await GET()).json();

    expect(rowFor(body, "clawai")!.state).toBe("unknown");
  });

  it("shows a provider configured outside our curated list", async () => {
    getModelOptions.mockResolvedValue(
      hermesPayload({ current: { provider: "fireworks", model: "y" } }),
    );
    const body = await (await GET()).json();

    expect(rowFor(body, "fireworks")).toBeDefined();
    expect(rowFor(body, "fireworks")!.isDefault).toBe(true);
  });

  it("passes a stale catalogue through as degraded", async () => {
    getModelOptions.mockResolvedValue(hermesPayload({ stale: true }));
    expect((await (await GET()).json()).degraded).toBe(true);
  });

  // ── TASK-663: "checking…" is a state, and it is not a failure ──────────────
  //
  // Right after a reboot the Hermes dashboard is not up yet — `clawbox-setup`
  // answers in 0 ms and `clawbox-hermes-dashboard` needs another ~11-12 s — so
  // `getModelOptions` answers from the on-disk manifest, which carries no auth
  // state for any row. Reporting THAT as `degraded: true` with every provider
  // "Unknown" paints a healthy box as broken over an answer nobody has been
  // able to ask for yet: a false failure, and the one the Providers panel
  // opened on.
  //
  // `probeStillOwed` is `hermes-model-options`' answer to "is the dashboard
  // still coming up?" — asked of systemd, read at CALL time so a cached payload
  // cannot report the window as it stood a poll ago.
  function unprobedPayload() {
    return hermesPayload({
      providers: [
        { id: "anthropic", name: "anthropic", authenticated: null, verified: null, isUserDefined: null, source: "catalog-file", total: 0, models: [] },
      ],
      source: "catalog-file",
      stale: true,
    });
  }

  it("says CHECKING, not degraded, while the first probe is still owed", async () => {
    getModelOptions.mockResolvedValue(unprobedPayload());
    probeStillOwed.mockResolvedValue(true);
    const body = await (await GET()).json();

    expect(body.degraded).toBe(false);
    expect(rowFor(body, "anthropic")!.state).toBe("checking");
    // Every row, not only the default one: none of them has been probed.
    expect(rowFor(body, "gemini")!.state).toBe("checking");
    // ClawBox AI has no live answer and no token of our own either, and that
    // is still "not asked yet" rather than "not linked".
    expect(rowFor(body, "clawai")!.state).toBe("checking");
  });

  // The other half, and the reason `awaitingProbe` is time-bounded rather than
  // a plain "have we ever succeeded": a dashboard that never comes back must
  // stop reading as "Checking…" and go back to reading as degraded. A probe
  // that failed shown as checking forever is the same lie in the other
  // direction.
  it("stops checking and degrades once the probe is no longer owed", async () => {
    getModelOptions.mockResolvedValue(unprobedPayload());
    probeStillOwed.mockResolvedValue(false);
    const body = await (await GET()).json();

    expect(body.degraded).toBe(true);
    expect(rowFor(body, "anthropic")!.state).toBe("unknown");
  });

  // A LIVE answer that says "this provider could not be judged" is a real probe
  // result and keeps its own word. `checking` is only ever about the absence of
  // a probe, never about what one returned.
  it("still says unknown for a row the live dashboard could not judge", async () => {
    // The shape the `stale` half of the guard exists for: the dashboard ANSWERED
    // (so `gemini`'s null is a result), while a concurrent outage has the probe
    // predicate saying an answer is owed. Without that half this row would be
    // repainted "checking" on the strength of a fact about a different read.
    getModelOptions.mockResolvedValue(hermesPayload({ stale: false }));
    probeStillOwed.mockResolvedValue(true);
    const body = await (await GET()).json();

    expect(body.degraded).toBe(false);
    expect(rowFor(body, "gemini")!.state).toBe("unknown");
  });

  it("keys the owner's switch by Hermes' own id, not a folded one", async () => {
    // `openai-codex` is what the Hermes row is called; folding it onto
    // `openai` the way OpenClaw's normaliser does would leave a switch flipped
    // on an id no row carries.
    getModelOptions.mockResolvedValue(hermesPayload({
      providers: [
        ...hermesPayload().providers,
        { id: "openai-codex", name: "OpenAI", authenticated: true, isUserDefined: false, source: "d", total: 1, models: [] },
      ],
    }));
    storeDisabled(["openai-codex"]);
    const body = await (await GET()).json();

    expect(rowFor(body, "openai-codex")!.enabled).toBe(false);
    expect(rowFor(body, "openai-codex")!.state).toBe("connected");
  });

  it("degrades rather than throwing when the box cannot be asked", async () => {
    getModelOptions.mockRejectedValue(new Error("dashboard down"));
    const res = await GET();
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.degraded).toBe(true);
    expect(body.providers).toEqual([]);
  });
});

describe("GET /setup-api/providers/status — OpenClaw", () => {
  beforeEach(() => getActiveHarness.mockResolvedValue("openclaw"));

  it("counts an auth profile and a provider key as connected", async () => {
    readConfig.mockResolvedValue({
      auth: { profiles: { "anthropic:default": { provider: "anthropic", mode: "oauth" } } },
      models: { providers: { openrouter: { apiKey: "sk-or-secret" } } },
      agents: { defaults: { model: { primary: "anthropic/claude-sonnet-4-6" } } },
    });
    const body = await (await GET()).json();

    expect(rowFor(body, "anthropic")!.state).toBe("connected");
    expect(rowFor(body, "openrouter")!.state).toBe("connected");
    expect(rowFor(body, "google")!.state).toBe("disconnected");
    expect(body.defaultProvider).toBe("anthropic");
  });

  it("offers an xAI row, disconnected until a key is on the box", async () => {
    readConfig.mockResolvedValue({
      auth: { profiles: { "anthropic:default": { provider: "anthropic", mode: "oauth" } } },
      agents: { defaults: { model: { primary: "anthropic/claude-sonnet-4-6" } } },
    });
    const body = await (await GET()).json();

    expect(rowFor(body, "xai")).toMatchObject({
      label: "xAI Grok",
      state: "disconnected",
      isDefault: false,
      section: "ai",
    });
  });

  it("counts an xai api-key profile as connected, and as the default when the primary is a Grok model", async () => {
    // What the configure route leaves behind for xAI: the `xai:default`
    // profile metadata and the primary — and NO `models.providers.xai`, since
    // the bundled plugin routes it.
    readConfig.mockResolvedValue({
      auth: { profiles: { "xai:default": { provider: "xai", mode: "api_key" } } },
      agents: { defaults: { model: { primary: "xai/grok-4.6" } } },
    });
    const body = await (await GET()).json();

    expect(rowFor(body, "xai")!.state).toBe("connected");
    expect(rowFor(body, "xai")!.isDefault).toBe(true);
    expect(body.defaultProvider).toBe("xai");
    // Listed once: the panel row and the "whatever the box is set to" row are
    // the same id.
    expect(body.providers.filter((row: { id: string }) => row.id === "xai")).toHaveLength(1);
  });

  it("does not call OpenAI connected when its slot only carries ClawBox AI's own token", async () => {
    // ClawBox AI's image generation and cloud voice are registered under the
    // `openai` provider (its OpenAI-compatible routes on our proxy) with the
    // claw_ token. A box with nothing but ClawBox AI linked read
    // "OpenAI: Connected" — seen on a live box.
    readConfig.mockResolvedValue({
      auth: { profiles: { "deepseek:default": { provider: "deepseek", mode: "api_key" } } },
      models: { providers: {
        deepseek: { apiKey: "claw_box_token" },
        openai: { apiKey: "claw_box_token", models: [{ id: "gpt-image-1-mini", baseUrl: "https://clawbox.com/api/ai" }] },
      } },
      agents: { defaults: { model: { primary: "deepseek/deepseek-v4-flash" } } },
    });
    const body = await (await GET()).json();

    expect(rowFor(body, "clawai")!.state).toBe("connected");
    expect(rowFor(body, "openai")!.state).toBe("disconnected");
  });

  it("says WHICH OpenAI credential runs, and says it as a word", async () => {
    // A pasted API key beside an existing ChatGPT sign-in: both make the single
    // `openai` row read Connected, and the owner could not tell which one was
    // answering. The row names the store; the secret never appears.
    readConfig.mockResolvedValue({
      auth: {
        profiles: {
          "openai:chatgpt": { provider: "openai", mode: "oauth" },
          "openai:manual": { provider: "openai", mode: "api_key" },
        },
        order: { openai: ["openai:manual", "openai:chatgpt"] },
      },
      agents: { defaults: { model: { primary: "anthropic/claude-sonnet-4-6" } } },
    });
    const raw = await (await GET()).text();
    expect(raw).not.toMatch(/sk-[A-Za-z0-9_-]{8,}/);
    const body = JSON.parse(raw);
    expect(rowFor(body, "openai")).toMatchObject({ state: "connected", credentialLane: "api-key" });
    // One row for the vendor, not one per credential (TASK-2055).
    expect(body.providers.filter((r: { id: string }) => r.id === "openai")).toHaveLength(1);
  });

  it("names the sign-in when the sign-in is what runs", async () => {
    readConfig.mockResolvedValue({
      auth: {
        profiles: { "codex:default": { provider: "codex", mode: "oauth" } },
        order: { openai: ["codex:default"] },
      },
      agents: { defaults: { model: { primary: "anthropic/claude-sonnet-4-6" } } },
    });
    const body = await (await GET()).json();
    // The legacy `codex` spelling folds onto the one `openai` row, and the lane
    // travels with it.
    expect(rowFor(body, "openai")).toMatchObject({ state: "connected", credentialLane: "sign-in" });
  });

  it("says nothing when the box cannot tell which credential runs", async () => {
    readConfig.mockResolvedValue({
      auth: {
        profiles: {
          "openai:chatgpt": { provider: "openai", mode: "oauth" },
          "openai:manual": { provider: "openai", mode: "api_key" },
        },
      },
      agents: { defaults: { model: { primary: "anthropic/claude-sonnet-4-6" } } },
    });
    const body = await (await GET()).json();
    const row = rowFor(body, "openai");
    expect(row!.state).toBe("connected");
    expect(row).not.toHaveProperty("credentialLane");
  });

  it("collapses the wire spellings of one vendor onto one row", async () => {
    // `deepseek` is ClawBox AI's provider id in openclaw.json, and `codex` is
    // the ChatGPT-subscription spelling of OpenAI. Two rows for one vendor in a
    // strip whose job is to be scannable is worse than none.
    readConfig.mockResolvedValue({
      auth: { profiles: { "deepseek:default": { provider: "deepseek" }, "codex:default": { provider: "codex" } } },
      agents: { defaults: { model: { primary: "deepseek/deepseek-v4-flash" } } },
    });
    const body = await (await GET()).json();

    expect(body.providers.filter((p: { id: string }) => p.id === "clawai")).toHaveLength(1);
    expect(rowFor(body, "clawai")!.state).toBe("connected");
    expect(rowFor(body, "openai")!.state).toBe("connected");
    expect(body.defaultProvider).toBe("clawai");
  });

  it("lists a configured local engine, and points it at its own section", async () => {
    readConfig.mockResolvedValue({ agents: { defaults: { model: { primary: "llamacpp/gemma-4" } } } });
    getConfigValue.mockResolvedValue("llamacpp");
    const body = await (await GET()).json();

    expect(rowFor(body, "llamacpp")!.state).toBe("connected");
    // Sending someone to the AI Provider panel to change a local model lands
    // them on a panel that cannot change it.
    expect(rowFor(body, "llamacpp")!.section).toBe("localAi");
    expect(rowFor(body, "anthropic")!.section).toBe("ai");
  });

  it("names the local engine's row after the model the box runs", async () => {
    // A DGX Spark runs Qwen through llama.cpp; the row said "Gemma 4", the
    // model every Jetson ships, while the Local AI card beside it said Qwen.
    readConfig.mockResolvedValue({ agents: { defaults: { model: { primary: "llamacpp/qwen3.6-35b-a3b-mtp" } } } });
    getConfigValue.mockImplementation(async (key: string) => ({
      local_ai_provider: "llamacpp",
      local_ai_model: "llamacpp/qwen3.6-35b-a3b-mtp",
    } as Record<string, string>)[key] ?? null);
    const body = await (await GET()).json();
    expect(rowFor(body, "llamacpp")!.label).toBe("Qwen 3.6 (on-device)");

    getConfigValue.mockImplementation(async (key: string) => ({
      local_ai_provider: "llamacpp",
      local_ai_model: "llamacpp/gemma4-e2b-it-q4_0",
    } as Record<string, string>)[key] ?? null);
    const jetson = await (await GET()).json();
    expect(rowFor(jetson, "llamacpp")!.label).toBe("Gemma 4 (on-device)");
  });

  it("shows an external AI engine as the Local AI row, named for its model (TASK-2376)", async () => {
    readConfig.mockResolvedValue({ agents: { defaults: { model: { primary: "clawext/Qwen/Qwen3-32B" } } } });
    getConfigValue.mockImplementation(async (key: string) => ({
      local_ai_provider: "clawext",
      local_ai_model: "clawext/Qwen/Qwen3-32B",
    } as Record<string, string>)[key] ?? null);
    const body = await (await GET()).json();
    const row = rowFor(body, "clawext")!;
    expect(row).toMatchObject({ label: "Qwen3-32B (external engine)", section: "localAi", state: "connected", isDefault: true });
    expect(rowFor(body, "llamacpp")).toBeUndefined();
  });

  it("names the local row after the primary when no local engine is stored", async () => {
    // The setup wizard's scope "primary" writes no local_ai_* keys: the row
    // comes from the primary alone, and said "Gemma 4" over a Qwen primary.
    readConfig.mockResolvedValue({ agents: { defaults: { model: { primary: "llamacpp/qwen3.6-35b-a3b-mtp" } } } });
    getConfigValue.mockResolvedValue(null);
    const body = await (await GET()).json();
    expect(rowFor(body, "llamacpp")!.label).toBe("Qwen 3.6 (on-device)");
  });

  it("reads a doubled llamacpp/ prefix as the model, not as the Llama family", async () => {
    // configure could save `llamacpp/llamacpp/<id>` before TASK-1076, and
    // nothing rewrites the config store.
    readConfig.mockResolvedValue({ agents: { defaults: { model: { primary: "llamacpp/gemma4-e2b-it-q4_0" } } } });
    getConfigValue.mockImplementation(async (key: string) => ({
      local_ai_provider: "llamacpp",
      local_ai_model: "llamacpp/llamacpp/gemma4-e2b-it-q4_0",
    } as Record<string, string>)[key] ?? null);
    const body = await (await GET()).json();
    expect(rowFor(body, "llamacpp")!.label).toBe("Gemma 4 (on-device)");
  });

  // TASK-663, the OpenClaw leg. This path reads `openclaw.json` off disk and
  // performs NO probe at all, so it has no window in which an answer is owed:
  // it must never emit `checking`, and it must never degrade over a cold box.
  it("never says checking on OpenClaw, which probes nothing", async () => {
    readConfig.mockResolvedValue({});
    // The predicate says an answer IS owed — the shape that would repaint every
    // unjudged row on the Hermes leg. Left at its `false` default this test
    // passed on its own fixture and would have gone on passing if a later edit
    // wired the probe into this reader, which is the one thing it is named for.
    // Nothing on this path may consult it: `probeStillOwed` is also the only
    // route from here to the systemd read, so not calling it is what keeps an
    // OpenClaw box from forking `systemctl` over a Hermes unit it has stopped
    // and disabled.
    probeStillOwed.mockResolvedValue(true);
    const body = await (await GET()).json();

    expect(body.degraded).toBe(false);
    expect(body.providers.map((p: Row) => p.state)).not.toContain("checking");
    expect(probeStillOwed).not.toHaveBeenCalled();
  });
});

describe("the owner's switch", () => {
  beforeEach(() => {
    getActiveHarness.mockResolvedValue("openclaw");
    readConfig.mockResolvedValue({
      auth: { profiles: { "anthropic:default": { provider: "anthropic" } } },
      models: { providers: { openrouter: { apiKey: "sk-or-secret" } } },
      agents: { defaults: { model: { primary: "anthropic/claude-sonnet-4-6" } } },
    });
  });

  it("is on for every row until the owner says otherwise", async () => {
    const body = await (await GET()).json();

    expect(body.providers.length).toBeGreaterThan(0);
    for (const row of body.providers) expect(row.enabled).toBe(true);
  });

  it("reports a switched-off provider as enabled:false with its state untouched", async () => {
    // Two orthogonal facts. Switching a provider off does not disconnect it —
    // the credential is kept so switching it back on is one click — and the
    // strip must say both: still connected, currently off.
    storeDisabled(["openrouter"]);
    const body = await (await GET()).json();

    expect(rowFor(body, "openrouter")!.enabled).toBe(false);
    expect(rowFor(body, "openrouter")!.state).toBe("connected");
    expect(rowFor(body, "anthropic")!.enabled).toBe(true);
    expect(rowFor(body, "google")!.enabled).toBe(true);
  });

  it("reads a malformed stored list as nothing disabled", async () => {
    // config.json is hand-editable; a bad value must not take the strip down
    // or, worse, switch anything off.
    storeDisabled("anthropic");
    const body = await (await GET()).json();

    for (const row of body.providers) expect(row.enabled).toBe(true);
  });
});

describe("the response carries statuses, never credentials", () => {
  // The rule `/setup-api/chat/capabilities` already states, enforced: a page
  // needs to know whether a provider WORKS, not what the key is.
  const SECRETS = [
    "sk-ant-verysecretkeymaterial",
    "claw_portaltokenverysecret",
    "sk-or-v1-openroutersecretkey",
  ];

  it("does not echo key material from either harness's config", async () => {
    getActiveHarness.mockResolvedValue("openclaw");
    hasClawaiToken.mockResolvedValue(true);
    readConfig.mockResolvedValue({
      auth: { profiles: { "anthropic:default": { provider: "anthropic" } } },
      models: {
        providers: {
          anthropic: { apiKey: SECRETS[0] },
          clawai: { apiKey: SECRETS[1] },
          openrouter: { apiKey: SECRETS[2] },
        },
      },
      agents: { defaults: { model: { primary: "anthropic/claude-sonnet-4-6" } } },
    });

    const raw = await (await GET()).text();
    for (const secret of SECRETS) expect(raw).not.toContain(secret);
    // And nothing token-SHAPED, in case a future field carries one by accident.
    expect(raw).not.toMatch(/sk-[A-Za-z0-9_-]{8,}/);
    expect(raw).not.toMatch(/claw_[A-Za-z0-9_-]{8,}/);
    expect(raw).not.toMatch(/"apiKey"|"api_key"|"token"|"baseUrl"/);
  });

  it("emits only the fields the strip renders", async () => {
    getActiveHarness.mockResolvedValue("hermes");
    getModelOptions.mockResolvedValue(hermesPayload());
    const body = await (await GET()).json();

    expect(Object.keys(body).sort()).toEqual(
      // `unrunnable` is a list of provider IDS — a status, like every other
      // field here, and pinned by the same contract (TASK-668).
      ["defaultProvider", "degraded", "harness", "providers", "unrunnable"],
    );
    for (const row of body.providers) {
      // `credentialHeld` is a yes/no, never the credential: it tells the two
      // "needs sign-in" rows apart for the row's sign-out (TASK-2114).
      // `credentialLane` is optional and only the OpenAI row carries it (which
      // store a turn spends), so the contract is "nothing outside this set"
      // with the required five pinned below.
      expectOnlyRowFields(row);
      expect(typeof row.isDefault).toBe("boolean");
      expect(typeof row.credentialHeld).toBe("boolean");
      expect(typeof row.enabled).toBe("boolean");
      // The owner's switch is an orthogonal FIELD — never a state.
      expect(["connected", "disconnected", "needs-reauth", "checking", "unknown"]).toContain(row.state);
    }
  });

  // ...and the same contract on the answer a booting box gives, which is the
  // one shape the fixture above cannot produce.
  it("emits only those fields while the box is still being checked", async () => {
    getActiveHarness.mockResolvedValue("hermes");
    getModelOptions.mockResolvedValue(hermesPayload({ stale: true }));
    probeStillOwed.mockResolvedValue(true);
    const body = await (await GET()).json();

    expect(Object.keys(body).sort()).toEqual(
      // `unrunnable` is a list of provider IDS — a status, like every other
      // field here, and pinned by the same contract (TASK-668).
      ["defaultProvider", "degraded", "harness", "providers", "unrunnable"],
    );
    expect(body.providers.some((row: Row) => row.state === "checking")).toBe(true);
    for (const row of body.providers) {
      expectOnlyRowFields(row);
      expect(["connected", "disconnected", "needs-reauth", "checking", "unknown"]).toContain(row.state);
    }
  });
});

// ── TASK-606: a provider whose plugin the boot script could not repair ──────
//
// "Not connected" was true and useless: the plugin behind the row would not
// install or consent, the boot script switched it off so the gateway could
// start, and the panel had nothing to say and nothing to press. The marker is
// stamped in `readProviderStatus`, beside the enabled switch, so neither
// harness reader has to know about it and the two cannot disagree.
describe("providers/status — needs repair", () => {
  const markerDir = path.join(process.env.CLAWBOX_ROOT as string, "data");
  const markerPath = path.join(markerDir, "plugin-repair.json");

  afterEach(() => {
    rmSync(markerPath, { force: true });
  });

  function writeMarker(rows: unknown) {
    mkdirSync(markerDir, { recursive: true });
    writeFileSync(markerPath, JSON.stringify(rows), "utf-8");
  }

  it("puts the DeepSeek plugin's failure on the ClawBox AI row", async () => {
    getActiveHarness.mockResolvedValue("openclaw");
    readConfig.mockResolvedValue({});
    writeMarker({
      deepseek: {
        id: "@openclaw/deepseek-provider",
        stage: "install",
        reason: "The DeepSeek provider plugin, which ClawBox AI runs on, could not be installed.",
        atMs: 1_700_000_000_000,
        disabled: true,
      },
    });

    const body = await (await GET()).json() as { providers: (Row & { needsRepair?: { pluginId: string; stage: string; reason: string } })[] };
    const clawai = body.providers.find((r) => r.id === "clawai");
    expect(clawai?.needsRepair?.pluginId).toBe("@openclaw/deepseek-provider");
    expect(clawai?.needsRepair?.stage).toBe("install");
    expect(clawai?.needsRepair?.reason).toMatch(/could not be installed/);
    // Only the row it belongs to.
    expect(body.providers.find((r) => r.id === "anthropic")).not.toHaveProperty("needsRepair");
  });

  it("says nothing on a box with no failures", async () => {
    getActiveHarness.mockResolvedValue("openclaw");
    readConfig.mockResolvedValue({});
    const body = await (await GET()).json() as { providers: Row[] };
    for (const row of body.providers) expect(row).not.toHaveProperty("needsRepair");
  });

  it("says a row is being repaired while the device repairs it, and not after (TASK-1088)", async () => {
    // The 2026.9.4 update retries ChatGPT and ClawBox AI on its own. While it
    // runs the rows still NEED repair — nothing is proved yet — but the panel
    // must say "Repairing…" rather than offer a Retry that would race it; and a
    // stamp a killed repair left behind must not say it for ever.
    getActiveHarness.mockResolvedValue("openclaw");
    readConfig.mockResolvedValue({});
    writeMarker({
      codex: {
        id: "codex", stage: "install", reason: "retrying", atMs: 1, disabled: true,
        spec: "@openclaw/codex@2026.9.3", repairingSinceMs: Date.now() - 5_000, retriedCore: "2026.9.4",
      },
      deepseek: {
        id: "deepseek", stage: "install", reason: "stale", atMs: 2, disabled: true,
        spec: "", repairingSinceMs: Date.now() - 2 * 60 * 60_000,
      },
    });

    const body = await (await GET()).json() as {
      providers: (Row & { needsRepair?: Record<string, unknown> })[];
    };
    expect(body.providers.find((r) => r.id === "openai")?.needsRepair).toMatchObject({
      pluginId: "codex", reason: "retrying", repairing: true,
    });
    expect(body.providers.find((r) => r.id === "clawai")?.needsRepair).not.toHaveProperty("repairing");
    // Bookkeeping stays on the device.
    expect(body.providers.find((r) => r.id === "openai")?.needsRepair).not.toHaveProperty("retriedCore");
  });

  it("is inert on Hermes, where nothing writes the marker", async () => {
    getActiveHarness.mockResolvedValue("hermes");
    getModelOptions.mockResolvedValue(hermesPayload());
    // Written by the boot script or the updater, and a Hermes box runs
    // neither — but a DUAL box carries the file with OpenClaw as the idle
    // half, so the reader's own harness gate is what keeps this empty rather
    // than the file being absent.
    writeMarker({
      vydra: { id: "vydra", stage: "not-installed", reason: "no package", atMs: 1, disabled: true, spec: "" },
    });
    const body = await (await GET()).json() as { providers: Row[] } & Record<string, unknown>;
    for (const row of body.providers) expect(row).not.toHaveProperty("needsRepair");
    expect(body).not.toHaveProperty("unattachedRepairs");
  });

  it("lists a plugin with no Settings row of its own separately (TASK-738)", async () => {
    // A core bump strands entries for plugins an older core bundled. The
    // updater switches those off so the gateway can report ready — and there
    // is no Providers row and no Channels row for `vydra` to badge, so without
    // this the owner's provider silently stopped existing.
    getActiveHarness.mockResolvedValue("openclaw");
    readConfig.mockResolvedValue({});
    writeMarker({
      vydra: {
        id: "vydra",
        stage: "not-installed",
        reason: "plugin not installed: vydra — install the official external plugin"
          + " with: openclaw plugins install @openclaw/vydra-provider",
        atMs: 1_700_000_000_000,
        disabled: true,
        spec: "@openclaw/vydra-provider",
      },
      // …while one that DOES have a row stays on its row and is not listed twice.
      deepseek: {
        id: "@openclaw/deepseek-provider", stage: "install", reason: "no", atMs: 1, disabled: true,
      },
    });

    const body = await (await GET()).json() as {
      providers: (Row & { needsRepair?: { pluginId: string } })[];
      unattachedRepairs?: { pluginId: string; stage: string; reason: string }[];
    };

    expect(body.unattachedRepairs?.map((row) => row.pluginId)).toEqual(["vydra"]);
    expect(body.unattachedRepairs?.[0].stage).toBe("not-installed");
    expect(body.unattachedRepairs?.[0].reason).toMatch(/plugin not installed: vydra/);
    expect(body.providers.find((r) => r.id === "clawai")?.needsRepair?.pluginId)
      .toBe("@openclaw/deepseek-provider");
  });

  it("says nothing at all when every row is claimed", async () => {
    getActiveHarness.mockResolvedValue("openclaw");
    readConfig.mockResolvedValue({});
    const body = await (await GET()).json() as Record<string, unknown>;
    expect(body).not.toHaveProperty("unattachedRepairs");
  });
});

describe("providers/status — a ClawBox AI token the portal refused", () => {
  // TASK-419. The strip derives "Connected" from the credential being PRESENT,
  // so a revoked token painted the cyan dot and the word Connected on the very
  // screen the chat's own failure text sends the customer to. `needs-reauth`
  // already exists for this and is already worded in all ten locales.
  it("shows the ClawBox AI row as needing sign-in on OpenClaw", async () => {
    getActiveHarness.mockResolvedValue("openclaw");
    readConfig.mockResolvedValue({
      agents: { defaults: { model: { primary: "deepseek/deepseek-v4-flash" } } },
      models: { providers: { deepseek: { apiKey: "claw_x" } } },
    });
    hasClawaiToken.mockResolvedValue(true);

    clawaiTokenRejectedByPortal.mockReturnValue(false);
    const healthy = await (await GET()).json() as { providers: { id: string; state: string }[] };
    expect(healthy.providers.find((r) => r.id === "clawai")?.state).toBe("connected");

    clawaiTokenRejectedByPortal.mockReturnValue(true);
    const refused = await (await GET()).json() as { providers: { id: string; state: string }[] };
    expect(refused.providers.find((r) => r.id === "clawai")?.state).toBe("needs-reauth");
  });

  it("shows it the same way on Hermes", async () => {
    // The shared-surface rule: the same fact, the same row, the same word on
    // the edition whose panel is built from a different reader entirely.
    getActiveHarness.mockResolvedValue("hermes");
    getModelOptions.mockResolvedValue(hermesPayload());
    hasClawaiToken.mockResolvedValue(true);

    clawaiTokenRejectedByPortal.mockReturnValue(false);
    const healthy = await (await GET()).json() as { providers: { id: string; state: string }[] };
    expect(healthy.providers.find((r) => r.id === "clawai")?.state).toBe("connected");

    clawaiTokenRejectedByPortal.mockReturnValue(true);
    const refused = await (await GET()).json() as { providers: { id: string; state: string }[] };
    expect(refused.providers.find((r) => r.id === "clawai")?.state).toBe("needs-reauth");
  });
});
