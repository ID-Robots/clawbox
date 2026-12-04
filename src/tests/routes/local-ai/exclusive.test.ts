import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Mock } from "vitest";

/**
 * Turning Local-only mode OFF restores the cloud primary it saved when it was
 * turned on — the third writer of `agents.defaults.model.primary`, beside
 * chat/model and ai-models/configure. That saved primary can be Anthropic's,
 * and a provider save made while Local-only was on gates the anthropic plugin
 * off; OpenClaw 2 then refuses the reference ("Unknown model") and the toggle
 * fails with the CLI's sentence in a red banner, Local-only stuck on. The
 * enable has to ride in the same batch as the restore write here just as it
 * does at the other two sites — and here it covers the fallbacks too, which
 * are validated exactly like the primary.
 *
 * The session half of this route (the gateway `sessions.patchMany` round trip
 * and its backup) is covered by local-ai-exclusive-sessions.test.ts; no agent
 * has a store here, so these cases are only about the config writes.
 */

vi.mock("@/lib/config-store", () => ({
  get: vi.fn(),
  set: vi.fn(async () => {}),
  setMany: vi.fn(async () => {}),
  // Where a job of the box (TASK-2157) keeps its record.
  resolveConfigRoot: () => process.env.CLAWBOX_ROOT || "/tmp",
}));

// The catalogue is told out-of-band when a restore switches a provider plugin
// back on; the real module forks `openclaw models list`.
vi.mock("@/app/setup-api/ai-models/catalog/route", () => ({
  notifyProviderSetChanged: vi.fn(),
  refreshInBackground: vi.fn(),
}));

vi.mock("@/lib/openclaw-session-store", () => ({
  listAgentIds: vi.fn(() => []),
  sessionStorePath: vi.fn(() => null),
  readSessionEntries: vi.fn(() => []),
}));

// The gateway applies a switch live unless a test says otherwise (TASK-1535):
// classification real, gateway I/O mocked — see the helper.
vi.mock("@/lib/gateway-hot-apply", async (importOriginal) =>
  (await import("@/tests/helpers/gateway-hot-apply")).gatewayHotApplyMock(importOriginal));
vi.mock("@/lib/openclaw-config", () => ({
  // A REAL class: the route narrows on `instanceof GatewayNotReadyError` to
  // keep "the gateway has not finished binding" out of a sentence that says the
  // restart failed, and `instanceof undefined` throws a TypeError the first
  // time a test makes the mocked restart reject.
  GatewayNotReadyError: class GatewayNotReadyError extends Error {
    constructor(message = "gateway did not come back") {
      super(message);
      this.name = "GatewayNotReadyError";
    }
  },
  callGatewayRpc: vi.fn(),
  gatewayIsAbsent: vi.fn(() => false),
  readConfig: vi.fn(async () => ({})),
  restartGateway: vi.fn(async () => {}),
  runOpenclawConfigSet: vi.fn(async () => {}),
  runOpenclawConfigSetBatch: vi.fn(async () => {}),
  runOpenclawConfigUnset: vi.fn(async () => {}),
}));
// Tool Search follows the on-device primary only on a 2026.10+ core
// (src/lib/local-tool-search.ts); an unknown core writes nothing.
const coreAtLeastMock = vi.fn(async () => false);
vi.mock("@/lib/openclaw-core-generation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/openclaw-core-generation")>()),
  installedOpenclawCoreAtLeast: (...args: unknown[]) => coreAtLeastMock(...(args as [])),
}));

import { get, setMany } from "@/lib/config-store";
import { readConfig, restartGateway, runOpenclawConfigSetBatch, runOpenclawConfigUnset } from "@/lib/openclaw-config";
import { notifyProviderSetChanged } from "@/app/setup-api/ai-models/catalog/route";

const UNKNOWN_MODEL =
  'Cannot set model reference "anthropic/claude-sonnet-5" at agents.defaults.model.primary: '
  + "Unknown model: anthropic/claude-sonnet-5. Run openclaw models list to list available models.";

const ENABLE_OP = ["plugins.entries.anthropic.enabled", "true", "--json"];

/** Where in vitest's global call sequence the first call `pick` accepts sits. */
function orderOf(mock: Mock, pick: (args: unknown[]) => boolean = () => true): number {
  const index = mock.mock.calls.findIndex((args) => pick(args));
  expect(index).toBeGreaterThanOrEqual(0);
  return mock.mock.invocationCallOrder[index];
}

const namesAnthropic = (op: string[]) =>
  /^agents\.defaults\.model\.(primary|fallbacks)$/.test(op[0]) && op[1].includes("anthropic/");

/**
 * The CLI as a 2026.8.1 box answers it: the plugin was gated off while
 * Local-only was on, and a batch touching an `anthropic/*` reference — the
 * primary or a fallback — is refused unless the same batch switches the
 * plugin on ahead of it.
 */
function refuseAnthropicRefsUnlessEnabledFirst() {
  vi.mocked(runOpenclawConfigSetBatch).mockImplementation(async (ops) => {
    const enableIdx = ops.findIndex((op) => op[0] === ENABLE_OP[0] && op[1] === "true");
    const refIdx = ops.findIndex(namesAnthropic);
    if (refIdx >= 0 && !(enableIdx >= 0 && enableIdx < refIdx)) throw new Error(UNKNOWN_MODEL);
  });
}

describe("POST /setup-api/local-ai/exclusive — restoring the saved primary and fallbacks", () => {
  let POST: (request: Request) => Promise<Response>;
  let store: Record<string, unknown>;

  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    // Local-only is ON and was entered from an Anthropic primary.
    store = {
      local_only_mode: true,
      local_only_saved_primary: "anthropic/claude-sonnet-5",
    };
    vi.mocked(get).mockImplementation(async (key: string) => store[key]);
    vi.mocked(restartGateway).mockResolvedValue(undefined);
    refuseAnthropicRefsUnlessEnabledFirst();

    POST = (await import("@/app/setup-api/local-ai/exclusive/route")).POST;
  });

  const turnOff = () => POST(new Request("http://localhost/test", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ enabled: false }),
  }));

  it("restores the saved Anthropic primary in ONE batch that switches its plugin on first, and applies it live", async () => {
    const hot = await import("@/lib/gateway-hot-apply");
    const response = await turnOff();
    const body = await response.json();

    expect(body.error).toBeUndefined();
    expect(response.status).toBe(200);
    expect(body.enabled).toBe(false);
    expect(body.warning).toBeUndefined();
    expect(runOpenclawConfigSetBatch).toHaveBeenCalledTimes(1);
    expect(vi.mocked(runOpenclawConfigSetBatch).mock.calls[0][0]).toEqual([
      ENABLE_OP,
      ["agents.defaults.model.primary", JSON.stringify("anthropic/claude-sonnet-5"), "--json"],
    ]);
    // TASK-1535: the primary, the fallbacks and the plugin switch all
    // hot-apply. The toggle waits for the gateway to take them, after the
    // batch, and never restarts it — a restart here was 50 s of dead chat that
    // ran past what the browser would wait for.
    expect(orderOf(vi.mocked(runOpenclawConfigSetBatch))).toBeLessThan(orderOf(vi.mocked(hot.settleConfigWrite)));
    expect(vi.mocked(hot.settleConfigWrite)).toHaveBeenCalledWith(expect.objectContaining({
      baseline: { hash: "baseline-hash" },
      label: "local-only",
    }));
    expect(restartGateway).not.toHaveBeenCalled();
    expect(hot.restartGatewayAnsweringEarly).not.toHaveBeenCalled();
  });

  it("asked as a job (TASK-2157): 202 at once, and the job makes the same switch and ends with the same answer", async () => {
    const tasks = await import("@/lib/background-tasks");
    tasks.resetBackgroundTasksForTests();
    const response = await POST(new Request("http://localhost/test", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: false, background: true }),
    }));
    expect(response.status).toBe(202);
    const { taskId, task } = await response.json();
    expect(task).toMatchObject({ kind: "local-ai-change", meta: { subject: "local-only", action: "disable" } });
    await vi.waitFor(() => expect(tasks.getBackgroundTask(taskId)?.state).toBe("succeeded"));
    expect(tasks.getBackgroundTask(taskId)?.result).toMatchObject({ enabled: false, httpStatus: 200 });
    expect(runOpenclawConfigSetBatch).toHaveBeenCalledTimes(1);
    tasks.resetBackgroundTasksForTests();
  });

  it("restarts — answered early — only when the gateway could not take the switch live", async () => {
    const hot = await import("@/lib/gateway-hot-apply");
    vi.mocked(hot.settleConfigWrite).mockResolvedValueOnce("restart-required");

    const body = await (await turnOff()).json();

    expect(body.enabled).toBe(false);
    expect(hot.restartGatewayAnsweringEarly).toHaveBeenCalledTimes(1);
    expect(restartGateway).toHaveBeenCalledWith({ awaitReady: false });
    // `warning` is rendered by LocalAiPanel in its amber "the change landed"
    // notice: true of a change that landed, and not a failure claim.
    expect(body.warning).toMatch(/restarting/);
    expect(body.warning).not.toMatch(/restart failed|did not come back/i);
  });

  it("adds no restart of its own over a gateway already restarting by itself", async () => {
    const hot = await import("@/lib/gateway-hot-apply");
    vi.mocked(hot.settleConfigWrite).mockResolvedValueOnce("gateway-restarting");

    const body = await (await turnOff()).json();

    expect(body.enabled).toBe(false);
    expect(hot.restartGatewayAnsweringEarly).not.toHaveBeenCalled();
    expect(body.warning).toMatch(/restarting/);
  });

  it("still says so when the restart was refused, without leaking the CLI error", async () => {
    const hot = await import("@/lib/gateway-hot-apply");
    vi.mocked(hot.settleConfigWrite).mockResolvedValueOnce("restart-required");
    vi.mocked(restartGateway).mockRejectedValue(new Error("Unit clawbox-gateway.service is masked."));

    const body = await (await turnOff()).json();

    expect(body.enabled).toBe(false);
    expect(body.warning).toMatch(/restart failed/i);
    // Owner-facing copy, not systemd's.
    expect(body.warning).not.toMatch(/masked/i);
  });

  it("switches the plugin on for a FALLBACK that names Anthropic, in the same batch as both lists", async () => {
    // `agents.defaults.model.fallbacks.N` is validated exactly like the
    // primary. Local-only entered from an OpenAI primary with an Anthropic
    // fallback used to restore the primary, then have the fallbacks refused —
    // a 500 with the cloud primary already back and Local-only still on.
    store.local_only_saved_primary = "openai/gpt-5.5";
    store.local_only_saved_fallbacks = ["anthropic/claude-sonnet-5"];

    const response = await turnOff();

    expect(response.status).toBe(200);
    expect(runOpenclawConfigSetBatch).toHaveBeenCalledTimes(1);
    expect(vi.mocked(runOpenclawConfigSetBatch).mock.calls[0][0]).toEqual([
      ENABLE_OP,
      ["agents.defaults.model.primary", JSON.stringify("openai/gpt-5.5"), "--json"],
      ["agents.defaults.model.fallbacks", JSON.stringify(["anthropic/claude-sonnet-5"]), "--json"],
    ]);
  });

  // A plugin that is off enumerates NOTHING, and the comment above these
  // enables says why this route is where it can be off: "a provider save made
  // while Local-only was on may have switched that plugin off". So this
  // restore is a provider-set change, it is the only write on this route that
  // makes one, and nothing else can tell the catalogue — an enumeration that
  // came back empty is recorded as a failed refresh whose wait doubles up to
  // the six-hour interval, so without this the provider is not even re-asked
  // for six hours after the toggle that made it listable again.
  it("tells the catalogue that the restore can switch the plugin back on", async () => {
    // No pre-state is consulted, and that is the honest answer here rather than
    // a shortcut: any snapshot this route could read would be read before a
    // `config set --batch-json` that takes ~10 s on a Jetson, and a provider
    // save landing in that window switches the plugin off through its own gate
    // — leaving a stale "it was already on" reading that would swallow the
    // switch-on this batch then performs. So the change is counted whenever the
    // restore names the gated provider: this path runs once per Local-only
    // exit, already restarts the gateway and re-patches every session, and at
    // worst spends one enumeration — against a silent miss that leaves the
    // catalogue behind until a doubling backoff expires.
    const response = await turnOff();

    expect(response.status).toBe(200);
    expect(vi.mocked(notifyProviderSetChanged)).toHaveBeenCalledWith("anthropic");
  });

  it("counts it for an Anthropic FALLBACK too, not only the primary", async () => {
    store.local_only_saved_primary = "openai/gpt-5.5";
    store.local_only_saved_fallbacks = ["anthropic/claude-sonnet-5"];

    await turnOff();

    expect(vi.mocked(notifyProviderSetChanged)).toHaveBeenCalledWith("anthropic");
  });

  it("says nothing when the restore names no gated provider", async () => {
    store.local_only_saved_primary = "openai/gpt-5.5";

    await turnOff();

    expect(vi.mocked(notifyProviderSetChanged)).not.toHaveBeenCalled();
  });

  it("does not restore a saved primary that is the ClawBox AI image entry", async () => {
    // The third writer of agents.defaults.model.primary, and the one that
    // passes through neither guarded door: a box mis-pinned to
    // `openai/gpt-image-1-mini` that toggles Local-only on, recovers, then
    // toggles Local-only off was re-pinned to the dead model from this
    // snapshot — silently undoing the repair.
    store.local_only_saved_primary = "openai/gpt-image-1-mini";

    const response = await turnOff();

    expect(response.status).toBe(200);
    const wrote = vi.mocked(runOpenclawConfigSetBatch).mock.calls
      .flatMap(([ops]) => ops)
      .filter((op) => op[0] === "agents.defaults.model.primary");
    expect(wrote.some((op) => op[1].includes("gpt-image-1-mini"))).toBe(false);
  });

  it("warns instead of claiming success when the drop leaves nothing to restore", async () => {
    // Dropping the image ref is right, but it leaves no
    // `agents.defaults.model.primary` op at all — the box stays on the local
    // model while the panel paints the switch off and the response says
    // `{ enabled: false }` with no warning. That is the false-success class:
    // a box claiming a state it does not have. The 503 branch in this same
    // handler exists to avoid exactly that.
    store.local_only_saved_primary = "openai/gpt-image-1-mini";

    const response = await turnOff();
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.enabled).toBe(false);
    expect(body.warning ?? "").toContain("image model");
  });

  it("drops — and names — a saved primary on the image lane's PROVIDER id", async () => {
    // H1 of the 2026-09-17 review: the bundled litellm plugin publishes a chat
    // catalog on the id ClawBox parks its image entry under, so a box can be
    // pinned to `litellm/claude-opus-4-6` from OpenClaw's own picker. Restoring
    // that from the snapshot would put the chat back on the image proxy.
    store.local_only_saved_primary = "litellm/claude-opus-4-6";

    const response = await turnOff();
    const body = await response.json();

    const wrote = vi.mocked(runOpenclawConfigSetBatch).mock.calls
      .flatMap(([ops]) => ops)
      .filter((op) => op[0] === "agents.defaults.model.primary");
    expect(wrote.some((op) => op[1].includes("litellm/"))).toBe(false);
    expect(body.warning ?? "").toContain("image provider");
  });

  it("drops the image entry from restored fallbacks too", async () => {
    store.local_only_saved_fallbacks = ["openai/gpt-image-1-mini", "openai/gpt-5.4"];

    await turnOff();

    const fallbacks = vi.mocked(runOpenclawConfigSetBatch).mock.calls
      .flatMap(([ops]) => ops)
      .find((op) => op[0] === "agents.defaults.model.fallbacks");
    expect(JSON.parse(fallbacks?.[1] ?? "[]")).toEqual(["openai/gpt-5.4"]);
  });

  it("leaves Local-only on, the plugin untouched and the gateway alone when the batch is refused", async () => {
    // Atomic: a refused batch changed nothing — no primary back, no flag
    // flipped — so there is nothing to restore and nothing to restart.
    //
    // 409, not 500: the config-mutation conflict is a passing collision with
    // another writer, and the panel is given the code it needs to say so in
    // the owner's language instead of painting the CLI's sentence.
    vi.mocked(runOpenclawConfigSetBatch).mockRejectedValue(new Error("ConfigMutationConflictError: config changed"));
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const response = await turnOff();
    warnSpy.mockRestore();

    expect(response.status).toBe(409);
    expect(setMany).not.toHaveBeenCalled();
    expect(restartGateway).not.toHaveBeenCalled();
  });

  describe("a toggle that lost the config-mutation race", () => {
    // The race this route's own header warns about ("a bare `openclaw config
    // set` here can fail with ConfigMutationConflictError mid-toggle"), all
    // the way out to what the owner reads. The catch-all used to hand the
    // panel whatever it was given, and the panel paints `error` verbatim into
    // a red banner — the same way "The OpenClaw CLI is not available on this
    // edition." once reached a Hermes owner.
    const HUMANIZED_CONFLICT =
      "The config file changed while this command was writing (config changed since last load), "
      + "so nothing was changed. Re-run the same command to pick up the new file and try again.";

    it("answers a retryable code, and never the CLI's own sentence", async () => {
      vi.mocked(runOpenclawConfigSetBatch).mockRejectedValue(new Error(HUMANIZED_CONFLICT));
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

      const response = await turnOff();
      const body = await response.json();
      warnSpy.mockRestore();

      expect(response.status).toBe(409);
      expect(body.code).toBe("config_busy");
      expect(JSON.stringify(body)).not.toMatch(/config file|last load|Re-run|openclaw/i);
      // Says the switch did not FINISH. The restore path writes a second batch
      // after the first has landed, so this catch cannot promise that nothing
      // changed.
      expect(body.error).toMatch(/did not finish/i);
    });

    it("leaves every other failure reporting itself as before", async () => {
      // The branch is narrow on purpose: a refusal the owner can act on keeps
      // its own words and its own 500.
      vi.mocked(runOpenclawConfigSetBatch).mockRejectedValue(new Error(UNKNOWN_MODEL));

      const response = await turnOff();
      const body = await response.json();

      expect(response.status).toBe(500);
      expect(body.code).toBeUndefined();
      expect(body.error).toBe(UNKNOWN_MODEL);
    });
  });
});

describe("POST /setup-api/local-ai/exclusive — OpenClaw's Tool Search follows the local primary", () => {
  const TOOL_SEARCH_OFF = ["tools.toolSearch", JSON.stringify({ enabled: false }), "--json"];
  let POST: (request: Request) => Promise<Response>;
  let store: Record<string, unknown>;
  const toggle = (enabled: boolean) => POST(new Request("http://localhost/test", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ enabled }),
  }));

  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    coreAtLeastMock.mockReset().mockResolvedValue(true);
    vi.mocked(runOpenclawConfigSetBatch).mockReset().mockResolvedValue(undefined);
    vi.mocked(runOpenclawConfigUnset).mockReset().mockResolvedValue(undefined);
    vi.mocked(readConfig).mockReset().mockResolvedValue({ agents: { defaults: { model: { primary: "deepseek/deepseek-v4-flash" } } } } as never);
    store = { local_ai_model: "llamacpp/gemma4-e2b-it-q4_0" };
    vi.mocked(get).mockImplementation(async (key: string) => store[key]);
    vi.mocked(restartGateway).mockResolvedValue(undefined);
    POST = (await import("@/app/setup-api/local-ai/exclusive/route")).POST;
  });

  it("turns Tool Search off in the batch that makes the local model the primary", async () => {
    const response = await toggle(true);
    expect(response.status).toBe(200);
    const batch = vi.mocked(runOpenclawConfigSetBatch).mock.calls[0][0];
    expect(batch).toContainEqual(["agents.defaults.model.primary", JSON.stringify("llamacpp/gemma4-e2b-it-q4_0"), "--json"]);
    expect(batch).toContainEqual(TOOL_SEARCH_OFF);
  });

  it("gives the restored cloud primary OpenClaw's default back", async () => {
    store = { ...store, local_only_mode: true, local_only_saved_primary: "deepseek/deepseek-v4-flash" };
    vi.mocked(readConfig).mockResolvedValue({
      agents: { defaults: { model: { primary: "llamacpp/gemma4-e2b-it-q4_0" } } },
      tools: { toolSearch: { enabled: false } },
    } as never);

    const body = await (await toggle(false)).json();

    expect(body.enabled).toBe(false);
    expect(runOpenclawConfigUnset).toHaveBeenCalledWith("tools.toolSearch");
    expect(vi.mocked(runOpenclawConfigUnset).mock.invocationCallOrder[0])
      .toBeGreaterThan(vi.mocked(runOpenclawConfigSetBatch).mock.invocationCallOrder[0]);
  });

  it("leaves it off when nothing could be restored and the box stays on the local model", async () => {
    store = { ...store, local_only_mode: true };
    vi.mocked(readConfig).mockResolvedValue({ tools: { toolSearch: { enabled: false } } } as never);
    await toggle(false);
    expect(runOpenclawConfigUnset).not.toHaveBeenCalled();
  });

  it("never touches an owner's own setting", async () => {
    vi.mocked(readConfig).mockResolvedValue({ tools: { toolSearch: false } } as never);
    await toggle(true);
    expect(vi.mocked(runOpenclawConfigSetBatch).mock.calls[0][0]).not.toContainEqual(TOOL_SEARCH_OFF);
  });
});

describe("POST /setup-api/local-ai/exclusive — no cloud summary in Local-only (TASK-2127)", () => {
  const COMPACTION = "agents.defaults.compaction.model";
  let POST: (request: Request) => Promise<Response>;
  let store: Record<string, unknown>;
  const toggle = (enabled: boolean) => POST(new Request("http://localhost/test", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ enabled }),
  }));

  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    coreAtLeastMock.mockReset().mockResolvedValue(true);
    vi.mocked(runOpenclawConfigSetBatch).mockReset().mockResolvedValue(undefined);
    vi.mocked(runOpenclawConfigUnset).mockReset().mockResolvedValue(undefined);
    store = { local_ai_model: "llamacpp/gemma4-e2b-it-q4_0" };
    vi.mocked(get).mockImplementation(async (key: string) => store[key]);
    vi.mocked(restartGateway).mockResolvedValue(undefined);
    POST = (await import("@/app/setup-api/local-ai/exclusive/route")).POST;
  });

  it("takes ClawBox's cloud compaction model out and never writes one", async () => {
    store = { ...store, local_compaction_model: "deepseek/deepseek-v4-flash" };
    vi.mocked(readConfig).mockResolvedValue({
      agents: { defaults: { model: { primary: "llamacpp/gemma4-e2b-it-q4_0", fallbacks: ["deepseek/deepseek-v4-flash"] }, compaction: { model: "deepseek/deepseek-v4-flash" } } },
    } as never);

    const response = await toggle(true);

    expect(response.status).toBe(200);
    expect(runOpenclawConfigUnset).toHaveBeenCalledWith(COMPACTION);
    const written = vi.mocked(runOpenclawConfigSetBatch).mock.calls.flatMap((call) => call[0] as string[][]);
    expect(written.some((op) => op[0] === COMPACTION)).toBe(false);
  });

  it("leaves an owner's own compaction model alone", async () => {
    vi.mocked(readConfig).mockResolvedValue({
      agents: { defaults: { model: { primary: "deepseek/deepseek-v4-flash" }, compaction: { model: "anthropic/claude-haiku-4-5" } } },
    } as never);
    await toggle(true);
    expect(runOpenclawConfigUnset).not.toHaveBeenCalledWith(COMPACTION);
  });
});
