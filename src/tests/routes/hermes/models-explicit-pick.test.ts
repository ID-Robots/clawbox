import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * TASK-713 — the Hermes picker is one of the two places an owner CHOOSES a
 * model, so it is one of the two places a choice is written down. The other
 * half matters as much: this route also serves callers that name a PROVIDER and
 * no model, and it then resolves that provider's own recommended default.
 *
 *   `POST /setup-api/providers/default` — "Provider only, no model. That is
 *   deliberate: the models route then writes that provider's OWN recommended
 *   default … the one thing a caller here cannot pick safely."
 *   the MCP tool `ai_set_provider` — "The default model resets to that
 *   provider's own default."
 *
 * Recording one of those as the owner's pick would mint a choice out of a
 * default — the exact confusion this marker exists to end — and would let the
 * AGENT pin the box's model on the owner's behalf.
 */

const runHermesCliMock = vi.hoisted(() => vi.fn());
const getModelOptionsMock = vi.hoisted(() => vi.fn());
const setManyMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/hermes-cli", () => ({ runHermesCli: runHermesCliMock }));
vi.mock("@/lib/hermes-model-options", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/hermes-model-options")>();
  return { ...actual, getModelOptions: getModelOptionsMock, invalidateModelOptions: vi.fn() };
});
vi.mock("@/lib/hermes-local-ai", () => ({ reconcileLocalAiWithHermes: vi.fn(async () => {}) }));
vi.mock("@/lib/hermes-clawai", () => ({ reconcileClawaiModelsWithHermes: vi.fn(async () => {}) }));
vi.mock("@/lib/harness", () => ({ getActiveHarness: vi.fn(async () => "hermes") }));
vi.mock("@/lib/route-auth", () => ({ requireSession: vi.fn(async () => null) }));
vi.mock("@/lib/provider-verified", () => ({ readProviderVerified: vi.fn(async () => null) }));
vi.mock("@/lib/config-store", () => ({
  setMany: setManyMock,
  getKnown: vi.fn(async () => ({ value: undefined, known: true })),
  getKnownMany: vi.fn(async () => ({ values: {}, known: true })),
  // `get`/`set` are how the link reads and clears the persisted ClawBox AI
  // credential refusal — the record that decides whether the image slot may be
  // armed. Both calls sit inside a catch that answers a DEFAULT, so omitting
  // them would silently put every case here on the "no refusal" branch
  // (openclaw-config-mock-completeness.test.ts).
  get: vi.fn(async () => undefined),
  set: vi.fn(),
}));

import { EXPLICIT_MODEL_PICKS_KEY } from "@/lib/explicit-model-pick";

/** A box on Anthropic, with two models to choose between. */
const PAYLOAD = {
  providers: [{
    id: "anthropic",
    name: "Anthropic",
    authenticated: true,
    verified: null,
    isUserDefined: false,
    source: "dashboard",
    total: 2,
    models: [
      { id: "anthropic/claude-opus-5", description: "" },
      { id: "anthropic/claude-fable-5", description: "" },
    ],
  }],
  current: { provider: "anthropic", model: "anthropic/claude-opus-5" },
  reasoning: "medium",
  fetchedAt: Date.now(),
  source: "dashboard" as const,
  stale: false,
};

async function save(body: Record<string, unknown>): Promise<number> {
  const { POST } = await import("@/app/setup-api/hermes/models/route");
  const res = await POST(new Request("http://localhost/setup-api/hermes/models", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }));
  return res.status;
}

/** The picks written to the store by this request, if any. */
function recordedPicks(): unknown {
  const call = setManyMock.mock.calls.find(
    ([values]) => values && Object.prototype.hasOwnProperty.call(values, EXPLICIT_MODEL_PICKS_KEY),
  );
  return call?.[0]?.[EXPLICIT_MODEL_PICKS_KEY];
}

beforeEach(() => {
  vi.resetModules();
  runHermesCliMock.mockReset();
  runHermesCliMock.mockResolvedValue({ code: 0, stdout: "", stderr: "" });
  getModelOptionsMock.mockReset();
  getModelOptionsMock.mockResolvedValue(structuredClone(PAYLOAD));
  setManyMock.mockReset();
  setManyMock.mockResolvedValue(undefined);
});

describe("POST /setup-api/hermes/models and the owner's explicit pick", () => {
  it("records the model when the request named one", async () => {
    expect(await save({ provider: "anthropic", model: "anthropic/claude-fable-5" })).toBe(200);

    expect(recordedPicks()).toEqual({ anthropic: "anthropic/claude-fable-5" });
  });

  it("records nothing when only a PROVIDER was named", async () => {
    // The model that lands is that provider's own recommended default, which is
    // another default — not a choice.
    expect(await save({ provider: "anthropic" })).toBe(200);

    expect(recordedPicks()).toBeUndefined();
  });

  it("records a re-pick of the model the box already runs", async () => {
    // The write is skipped (already equal), the choice is not.
    expect(await save({ provider: "anthropic", model: "anthropic/claude-opus-5" })).toBe(200);

    expect(recordedPicks()).toEqual({ anthropic: "anthropic/claude-opus-5" });
  });
});

/** The `fallback_providers` this save wrote, if any. */
function writtenChain(): unknown {
  const call = runHermesCliMock.mock.calls.find(([args]) => args[1] === "set" && args[2] === "fallback_providers");
  return call ? JSON.parse(call[0][3]) : undefined;
}

describe("POST /setup-api/hermes/models and Hermes' own fallback list (TASK-2522)", () => {
  let home: string;
  const clawai = { ...PAYLOAD.providers[0], id: "clawai", name: "ClawBox AI", models: [{ id: "deepseek-v4-flash", description: "" }] };

  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "hermes-fallback-"));
    vi.stubEnv("HERMES_HOME", home);
    getModelOptionsMock.mockResolvedValue({ ...structuredClone(PAYLOAD), providers: [PAYLOAD.providers[0], clawai] });
  });
  afterEach(async () => {
    vi.mocked((await import("@/lib/config-store")).get).mockImplementation(async () => undefined);
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  it.each([
    ["no list", "model:\n  provider: anthropic\n"],
    ["a list naming only the pick's provider", "fallback_providers:\n  - provider: anthropic\n    model: anthropic/claude-fable-5\n"],
  ])("names every connected provider, ClawBox AI first, over %s", async (_what, config) => {
    writeFileSync(path.join(home, "config.yaml"), config);
    expect(await save({ provider: "anthropic", model: "anthropic/claude-opus-5" })).toBe(200);
    expect(writtenChain()).toEqual([
      { provider: "clawai", model: "deepseek-v4-flash" },
      { provider: "anthropic", model: "anthropic/claude-opus-5" },
    ]);
  });

  it("never lists a provider the owner switched off", async () => {
    const store = vi.mocked((await import("@/lib/config-store")).get);
    store.mockImplementation(async (key) => (key === "ai_disabled_providers" ? ["clawai"] : undefined));
    writeFileSync(path.join(home, "config.yaml"), "model:\n  provider: anthropic\n");
    expect(await save({ provider: "anthropic", model: "anthropic/claude-opus-5" })).toBe(200);
    expect(writtenChain()).toBeUndefined();
  });

  describe("on a box with Local AI", () => {
    const local = { ...PAYLOAD.providers[0], id: "clawlocal", name: "Local AI", models: [{ id: "gemma4-e2b-it-q4_0", description: "" }] };
    const ours = [{ provider: "clawai", model: "deepseek-v4-flash" }, { provider: "anthropic", model: "anthropic/claude-opus-5" }];
    const remember = async (list: unknown) => vi.mocked((await import("@/lib/config-store")).get)
      .mockImplementation(async (key) => (key === "hermes_auto_fallbacks" ? list : undefined));
    beforeEach(() => {
      getModelOptionsMock.mockResolvedValue({ ...structuredClone(PAYLOAD), providers: [PAYLOAD.providers[0], clawai, local] });
    });

    const localOnly = [{ provider: "clawlocal", model: "gemma4-e2b-it-q4_0" }];

    it("backs a cloud pick up with the box's own model alone: a cloud entry would back that model up too", async () => {
      writeFileSync(path.join(home, "config.yaml"), "model:\n  provider: anthropic\n");
      expect(await save({ provider: "anthropic", model: "anthropic/claude-opus-5" })).toBe(200);
      expect(writtenChain()).toEqual(localOnly);
    });

    it("puts it in the place of ClawBox's own cloud list on the next pick", async () => {
      await remember(ours);
      writeFileSync(path.join(home, "config.yaml"), `fallback_providers: ${JSON.stringify(ours)}\n`);
      expect(await save({ provider: "anthropic", model: "anthropic/claude-opus-5" })).toBe(200);
      expect(writtenChain()).toEqual(localOnly);
    });

    it("backs a cloud pick up with the cloud providers when the local model is switched off", async () => {
      vi.mocked((await import("@/lib/config-store")).get).mockImplementation(async (key) =>
        (key === "ai_disabled_providers" ? ["clawlocal"] : undefined));
      writeFileSync(path.join(home, "config.yaml"), "model:\n  provider: anthropic\n");
      expect(await save({ provider: "anthropic", model: "anthropic/claude-opus-5" })).toBe(200);
      expect(writtenChain()).toEqual(ours);
    });

    it("names no backup when Local AI was turned off while Hermes still lists it", async () => {
      vi.mocked((await import("@/lib/config-store")).get).mockImplementation(async (key) =>
        ({ local_ai_configured: false, hermes_auto_fallbacks: localOnly } as Record<string, unknown>)[key]);
      writeFileSync(path.join(home, "config.yaml"), `fallback_providers: ${JSON.stringify(localOnly)}\n`);
      expect(await save({ provider: "anthropic", model: "anthropic/claude-opus-5" })).toBe(200);
      expect(writtenChain()).toEqual([]);
    });

    it("takes ClawBox's own cloud list back when the local model is picked", async () => {
      await remember(ours);
      writeFileSync(path.join(home, "config.yaml"), `fallback_providers: ${JSON.stringify(ours.slice(0, 1))}\n`);
      expect(await save({ provider: "clawlocal", model: "gemma4-e2b-it-q4_0" })).toBe(200);
      expect(writtenChain()).toEqual(localOnly);
    });

    it("keeps a list the owner has added to", async () => {
      await remember(ours);
      writeFileSync(path.join(home, "config.yaml"), `fallback_providers: ${JSON.stringify([...ours, { provider: "nous", model: "hermes-4" }])}\n`);
      expect(await save({ provider: "clawlocal", model: "gemma4-e2b-it-q4_0" })).toBe(200);
      expect(writtenChain()).toBeUndefined();
    });
  });

  it("leaves the owner's own list alone", async () => {
    writeFileSync(path.join(home, "config.yaml"), "fallback_providers:\n  - provider: nous\n    model: hermes-4\n");
    expect(await save({ provider: "anthropic", model: "anthropic/claude-opus-5" })).toBe(200);
    expect(writtenChain()).toBeUndefined();
  });
});
