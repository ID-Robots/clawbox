import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * TASK-713, the Hermes leg — the ClawBox AI tier badge fills in a DEFAULT, and
 * a default never overwrites a choice.
 *
 * `applyClawaiToHermes` runs on every link, re-link, pasted token and plan-card
 * press, and it wrote `model.default = clawaiModelForTier(badge)` every time.
 * The badge follows the portal's `deviceTier`, which is a device default a Max
 * subscriber may deliberately leave on Flash for one box — so a re-pair
 * replaced an entitled Max model with Flash, and nothing on the box could put
 * it back except the owner noticing and picking it again.
 */

const cliMock = vi.hoisted(() => vi.fn());
const getKnownMock = vi.hoisted(() => vi.fn());
const setManyMock = vi.hoisted(() => vi.fn());

// The link runs the vision check (src/lib/clawbox-ai-vision.ts), which SHOWS
// the proxy a picture — network I/O no unit test may do. Here Flash sees.
vi.mock("@/lib/clawbox-ai-vision", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/clawbox-ai-vision")>()),
  probeClawboxAiVision: vi.fn(async () => ({ verdict: "flash", model: "deepseek-v4-flash", flash: "sees", fallback: null })),
}));
vi.mock("@/lib/hermes-cli", () => ({ runHermesCli: cliMock }));
vi.mock("@/lib/config-store", () => ({
  setMany: setManyMock,
  getKnown: getKnownMock,
  // `get`/`set` are how the link reads and clears the persisted ClawBox AI
  // credential refusal — the record that decides whether the image slot may be
  // armed. Both calls sit inside a catch that answers a DEFAULT, so omitting
  // them would silently put every case here on the "no refusal" branch
  // (openclaw-config-mock-completeness.test.ts).
  get: vi.fn(async () => undefined),
  set: vi.fn(),
}));
const voiceNotesMock = vi.hoisted(() => vi.fn(async () => true));
vi.mock("@/lib/stt-channel", () => ({ reconcileHermesChannelAudio: voiceNotesMock }));
vi.mock("@/lib/hermes-model-options", () => ({ invalidateModelOptions: vi.fn() }));
vi.mock("@/lib/hermes-env", () => ({ setHermesEnvValues: vi.fn() }));
vi.mock("@/lib/coding-agent", () => ({ getCodingAgentStatus: vi.fn(async () => ({ ready: false })) }));
vi.mock("@/lib/coding-agent-mcp-refresh", () => ({ refreshCodingAgentToolsIfReadinessChanged: vi.fn() }));
vi.mock("@/lib/hermes-image-plugin", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/hermes-image-plugin")>()),
  installHermesImagePlugin: vi.fn(),
}));

import { applyClawaiToHermes } from "@/lib/hermes-clawai";
import { CLAWBOX_AI_FLASH_MODEL_ID } from "@/lib/clawbox-ai-models";
import { RETIRED_CLAWBOX_AI_CHAT_MODEL_IDS } from "@/lib/clawbox-ai-retired-models";

/** The former Max-plan chat id a pick made before TASK-2261 may still name. */
const RETIRED_CHAT_ID = RETIRED_CLAWBOX_AI_CHAT_MODEL_IDS[0];
import { EXPLICIT_MODEL_PICKS_KEY } from "@/lib/explicit-model-pick";

/** What `model.default` was set to, or undefined when it was never written. */
function modelDefaultWrite(): string | undefined {
  const call = cliMock.mock.calls
    .map((c) => c[0] as string[])
    .find((a) => a[1] === "set" && a[2] === "model.default");
  return call?.[3];
}

/** The config store this box holds. */
function store(values: Record<string, unknown>) {
  getKnownMock.mockImplementation(async (key: string) => ({ value: values[key], known: true }));
}

beforeEach(() => {
  cliMock.mockReset();
  cliMock.mockResolvedValue({ code: 0, stdout: "", stderr: "" });
  getKnownMock.mockReset();
  setManyMock.mockReset();
  setManyMock.mockResolvedValue(undefined);
  store({});
});

describe("recording a pick", () => {
  it("does not lose a slot to a write that started beside it", async () => {
    // One KEY holds every provider's pick, so two model switches in flight
    // together would each read the map, add their own slot and write their own
    // snapshot — and the loser's provider would be gone. Two separate config
    // keys could not lose each other that way; one map can.
    const stored: Record<string, unknown> = {};
    getKnownMock.mockImplementation(async (key: string) => ({ value: stored[key], known: true }));
    setManyMock.mockImplementation(async (values: Record<string, unknown>) => {
      for (const [key, value] of Object.entries(values)) stored[key] = value;
    });
    const { recordExplicitModelPick } = await import("@/lib/explicit-model-pick");

    await Promise.all([
      recordExplicitModelPick(`deepseek/${CLAWBOX_AI_FLASH_MODEL_ID}`),
      recordExplicitModelPick("anthropic/claude-opus-5"),
      recordExplicitModelPick("openrouter/openai/gpt-5"),
    ]);

    expect(stored[EXPLICIT_MODEL_PICKS_KEY]).toEqual({
      clawai: `deepseek/${CLAWBOX_AI_FLASH_MODEL_ID}`,
      anthropic: "anthropic/claude-opus-5",
      openrouter: "openrouter/openai/gpt-5",
    });
  });
});

describe("a Hermes re-pair and the owner's own model", () => {
  it("re-decides who transcribes channel voice notes once the credential is stored (TASK-3994)", async () => {
    voiceNotesMock.mockClear();
    await applyClawaiToHermes("claw_token_abc", "flash");

    expect(voiceNotesMock).toHaveBeenCalledTimes(1);
    expect(voiceNotesMock.mock.invocationCallOrder[0]).toBeGreaterThan(setManyMock.mock.invocationCallOrder[0]);
  });

  it("writes the one model when the owner has never picked one", async () => {
    await applyClawaiToHermes("claw_token_abc", "flash");

    expect(modelDefaultWrite()).toBe(CLAWBOX_AI_FLASH_MODEL_ID);
  });

  it("runs a remembered pick of the retired Max-plan id on Flash (TASK-2261)", async () => {
    store({ [EXPLICIT_MODEL_PICKS_KEY]: { clawai: RETIRED_CHAT_ID } });

    const result = await applyClawaiToHermes("claw_token_abc", "pro");

    expect(modelDefaultWrite()).toBe(CLAWBOX_AI_FLASH_MODEL_ID);
    expect(result.explicitPickKept).toBe(false);
  });

  it("reads a pick the OpenClaw picker wrote fully qualified", async () => {
    // The marker is one store for both editions, and the two pickers spell the
    // same model differently — a box migrated between them must not lose the
    // choice to a slash.
    store({ [EXPLICIT_MODEL_PICKS_KEY]: { clawai: `deepseek/${CLAWBOX_AI_FLASH_MODEL_ID}` } });

    const result = await applyClawaiToHermes("claw_token_abc", "flash");

    expect(modelDefaultWrite()).toBe(CLAWBOX_AI_FLASH_MODEL_ID);
    expect(result.explicitPickKept).toBe(true);
  });

  it("is not moved by a pick the owner made for a DIFFERENT provider", async () => {
    // Connecting ClawBox AI is itself a provider choice, and the Anthropic slot
    // says nothing about which ClawBox AI model to run — but it must not erase
    // the ClawBox AI slot either, which is why the picks are keyed per provider.
    store({
      [EXPLICIT_MODEL_PICKS_KEY]: {
        anthropic: "anthropic/claude-opus-5",
        clawai: CLAWBOX_AI_FLASH_MODEL_ID,
      },
    });

    const result = await applyClawaiToHermes("claw_token_abc", "flash");

    expect(modelDefaultWrite()).toBe(CLAWBOX_AI_FLASH_MODEL_ID);
    expect(result.explicitPickKept).toBe(true);
  });

  it("drops the pick when the box is linked to a DIFFERENT ClawBox AI account", async () => {
    // The choice belonged to the account that has just been replaced.
    store({
      clawai_token: "claw_token_ACCOUNT_A",
      [EXPLICIT_MODEL_PICKS_KEY]: { clawai: CLAWBOX_AI_FLASH_MODEL_ID },
    });

    const result = await applyClawaiToHermes("claw_token_ACCOUNT_B", "flash");

    expect(modelDefaultWrite()).toBe(CLAWBOX_AI_FLASH_MODEL_ID);
    expect(result.explicitPickKept).toBe(false);
    // Cleared in the SAME write that stores the replacement token, so a failed
    // clear cannot leave account A's pick beside account B's token.
    expect(setManyMock).toHaveBeenCalledWith(expect.objectContaining({
      clawai_token: "claw_token_ACCOUNT_B",
      [EXPLICIT_MODEL_PICKS_KEY]: {},
    }));
  });

  it("keeps the pick when the same account re-pairs", async () => {
    store({
      clawai_token: "claw_token_ACCOUNT_A",
      [EXPLICIT_MODEL_PICKS_KEY]: { clawai: CLAWBOX_AI_FLASH_MODEL_ID },
    });

    const result = await applyClawaiToHermes("claw_token_ACCOUNT_A", "flash");

    expect(modelDefaultWrite()).toBe(CLAWBOX_AI_FLASH_MODEL_ID);
    expect(result.explicitPickKept).toBe(true);
  });

  it("refuses a stored slot that is not a provider name", async () => {
    // The slot is derived from a model reference that arrives in a request
    // body, so it is validated rather than trusted — a name like `__proto__`
    // has meaning to an object before it has meaning to us.
    // Built through JSON, not an object literal: `{ __proto__: x }` sets the
    // PROTOTYPE and creates no own property, so a literal here would pass
    // whatever the parser did. This is the shape a hand-edited
    // `data/config.json` actually produces.
    store({
      [EXPLICIT_MODEL_PICKS_KEY]: JSON.parse(`{"__proto__": "${CLAWBOX_AI_FLASH_MODEL_ID}"}`),
    });

    const result = await applyClawaiToHermes("claw_token_abc", "flash");

    expect(modelDefaultWrite()).toBe(CLAWBOX_AI_FLASH_MODEL_ID);
    expect(result.explicitPickKept).toBe(false);
  });

  it("writes the one model when the picks could not be read", async () => {
    // Beta's answer, kept on purpose: a link that writes no model is a box with
    // no working chat, and bookkeeping we could not read is not worth holding a
    // pairing hostage to. (The local-only AI lock read fine: it is off.)
    getKnownMock.mockImplementation(async (key: string) =>
      key === "ai_cloud_lock" ? { value: undefined, known: true } : { value: undefined, known: false });

    await applyClawaiToHermes("claw_token_abc", "pro");

    expect(modelDefaultWrite()).toBe(CLAWBOX_AI_FLASH_MODEL_ID);
  });

  it("links nothing when the store could not be read at all: the local-only AI lock cannot be shown off (TASK-2501)", async () => {
    // The lock fails closed: an unreadable data/config.json may be hiding an
    // owner's "nothing to the cloud", so ClawBox AI is not written into Hermes.
    getKnownMock.mockResolvedValue({ value: undefined, known: false });

    await expect(applyClawaiToHermes("claw_token_abc", "pro")).rejects.toMatchObject({ code: "cloud_ai_locked" });
    expect(modelDefaultWrite()).toBeUndefined();
  });
});
