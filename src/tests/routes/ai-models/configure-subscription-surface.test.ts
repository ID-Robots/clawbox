import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import type { ChildProcess } from "child_process";
import { EventEmitter } from "events";
import * as childProcess from "child_process";
import fsp from "fs/promises";

vi.mock("child_process", () => ({
  execFile: vi.fn(),
  spawn: vi.fn(),
}));

// The route writes auth-profiles.json through `fs/promises`; the surface
// reader reads the catalog cache through `fs`.promises. Two module ids, two
// mocks — and the `fs` one keeps the real module except for that one read, so
// nothing else that touches the filesystem loses its implementation.
vi.mock("fs/promises", () => ({
  default: {
    readFile: vi.fn(),
    writeFile: vi.fn(),
    rename: vi.fn(),
    chown: vi.fn(),
    mkdir: vi.fn(),
    rm: vi.fn(),
    unlink: vi.fn(),
    readdir: vi.fn(),
  },
}));

vi.mock("fs", async () => {
  const actual = await vi.importActual<typeof import("fs")>("fs");
  return {
    ...actual,
    default: actual,
    promises: { ...actual.promises, readFile: vi.fn() },
  };
});

const readSetupGateFacts = vi.fn<() => { setupComplete: boolean; passwordConfigured: boolean }>();

// PARTIAL mock — only the setup-gate read is replaceable. The configure route
// asks it whether the first-run wizard is still driving the box, which decides
// whether step 9 waits for the gateway to bind; everything else in route-auth
// (session checks other modules in this graph import) keeps its real behaviour.
vi.mock("@/lib/route-auth", async () => {
  const actual = await vi.importActual<typeof import("@/lib/route-auth")>("@/lib/route-auth");
  return { ...actual, readSetupGateFacts: () => readSetupGateFacts() };
});

vi.mock("@/lib/config-store", () => ({
  DATA_DIR: "/home/clawbox/clawbox/data",
  getAll: vi.fn(),
  setMany: vi.fn(),
  // `get`/`set` are how `@/lib/clawai-credential-refusal` reads and clears the
  // persisted ClawBox AI credential refusal. Both of its calls sit inside a
  // catch that answers a DEFAULT, so omitting them here would not fail this
  // file — it would quietly make every case take the "no refusal on record"
  // branch. Guarded by openclaw-config-mock-completeness.test.ts.
  get: vi.fn(async () => undefined),
  set: vi.fn(async () => {}),
}));

vi.mock("@/lib/clawkeep", () => ({ unpairLocal: vi.fn() }));

// PARTIAL mock — only `getProviderCatalog` becomes replaceable, so one test can
// take the curated catalogue away and prove the settled default still reaches
// the surface guard. Everything else keeps its real implementation, because the
// route settles that default out of this very module: a factory mock would have
// the test supplying both the question and the answer.
vi.mock("@/lib/provider-models", async () => {
  const actual = await vi.importActual<typeof import("@/lib/provider-models")>(
    "@/lib/provider-models",
  );
  return { ...actual, getProviderCatalog: vi.fn(actual.getProviderCatalog) };
});

// Out-of-band by design (see configure.test.ts) — stubbed so nothing logs
// after the test that triggered it has finished.
vi.mock("@/app/setup-api/ai-models/catalog/route", () => ({
  refreshInBackground: vi.fn(),
  notifyProviderSetChanged: vi.fn(),
}));

const { parseFullyQualifiedModelImpl } = vi.hoisted(() => ({
  parseFullyQualifiedModelImpl(fq: string) {
    const idx = fq.indexOf("/");
    if (idx <= 0 || idx === fq.length - 1) return null;
    return { provider: fq.slice(0, idx), modelId: fq.slice(idx + 1) };
  },
}));

vi.mock("@/lib/openclaw-gateway-ws", () => ({
  waitForGatewayRpcReady: vi.fn().mockResolvedValue(true),
  gatewayWsCall: vi.fn(),
  gatewayWsPatchConfig: vi.fn(),
  GatewayWsUnavailableError: class GatewayWsUnavailableError extends Error {},
  GatewayRpcError: class GatewayRpcError extends Error {},
}));

// The gateway applies a save live unless a test says otherwise (TASK-1535):
// classification real, gateway I/O mocked — see the helper.
vi.mock("@/lib/gateway-hot-apply", async (importOriginal) =>
  (await import("@/tests/helpers/gateway-hot-apply")).gatewayHotApplyMock(importOriginal));
// The sign-in guard reads the gateway's credential store directly (OpenClaw
// 2026.11.3's `models auth list` needs the gateway stopped).
vi.mock("@/lib/openclaw-auth-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/openclaw-auth-store")>()),
  readGatewayAuthProfile: vi.fn(() => ({ kind: "no-store" })),
}));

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

vi.mock("@/lib/openclaw-config", async () => ({
  ...(await import("./config-write-passthrough")).configWritePassthrough,
  // A REAL class, not `vi.fn()` and not an omitted export: the configure route
  // narrows on `instanceof GatewayNotReadyError` to tell "the gateway has not
  // finished coming back" from "the restart was refused", and `instanceof
  // undefined` throws a TypeError the first time a test makes it reject.
  // The port-readiness budget, which is also the one the deferred session
  // sweep is bounded by. A plain value, not a vi.fn(): every suite here means
  // the shipped 30 s.
  gatewayReadyWaitMs: () => 30000,
  GatewayNotReadyError: class GatewayNotReadyError extends Error {
    constructor(message = "gateway did not come back") {
      super(message);
      this.name = "GatewayNotReadyError";
    }
  },
  DEFAULT_COMPACTION_RESERVE_TOKENS_FLOOR: 24000,
  compactionReserveFloorForContext: () => 24000,
  restartGateway: vi.fn(),
  findOpenclawBin: vi.fn().mockReturnValue("/usr/local/bin/openclaw"),
  readConfig: vi.fn(),
  // The configure route imports this to remove a stale openai-compat override.
  // A factory mock replaces the whole module, so an export the route imports but
  // the factory omits fails module loading the moment a test reaches it.
  runOpenclawConfigUnset: vi.fn(),
  // The configure route reads the config STRICTLY before it removes an
  // openai-compat override, so the mock has to carry both readers.
  readConfigStrict: vi.fn().mockResolvedValue({}),
  inferConfiguredLocalModel: vi.fn(),
  runOpenclawConfigSet: vi.fn(),
  spawnOpenclawCli: vi.fn().mockResolvedValue(""),
  runOpenclawDoctorFix: vi.fn().mockResolvedValue(undefined),
  runOpenclawConfigSetBatch: vi.fn(),
  applyModelOverrideToAllAgentSessions: vi.fn(),
  parseFullyQualifiedModel: vi.fn(parseFullyQualifiedModelImpl),
  setProviderPlugins: vi.fn(),
  openclawIsAbsent: vi.fn().mockReturnValue(false),
  openclawSkillsAgentArgs: async () => [],
  OpenclawUnavailableError: class OpenclawUnavailableError extends Error {},
}));

vi.mock("@/lib/llamacpp", () => ({
  getDefaultLlamaCppModel: vi.fn().mockReturnValue("gemma4-e2b-it-q4_0"),
  getLlamaCppContextWindow: vi.fn().mockReturnValue(131072),
  getLlamaCppMaxTokens: vi.fn().mockReturnValue(131072),
  getLlamaCppProxyBaseUrl: vi.fn().mockReturnValue("http://127.0.0.1/llamacpp/v1"),
  // The real declaration: the row a 2026.10+ core gets (src/lib/llamacpp.ts).
  LLAMACPP_REASONING_COMPAT: { supportedReasoningEfforts: ["none", "high"], reasoningEffortMap: { off: "none" } },
  llamaCppThinkingDefaultOp: (ref: string) => [`agents.defaults.models[${JSON.stringify(ref)}].params.thinking`, "off"],
}));

vi.mock("@/lib/local-ai-runtime", () => ({
  getLocalAiProxyBaseUrl: vi.fn(() => "http://127.0.0.1/local-ai"),
  getOllamaBaseUrl: vi.fn(() => "http://127.0.0.1:11434"),
}));

vi.mock("@/lib/local-ai-token", () => ({
  getLocalAiToken: vi.fn().mockReturnValue("a".repeat(64)),
  verifyLocalAiBearer: vi.fn().mockReturnValue(true),
  markLocalAiTokenMigrated: vi.fn(),
}));

import { promises as nodeFsPromises } from "fs";
import { getAll, setMany } from "@/lib/config-store";
import { readGatewayAuthProfile } from "@/lib/openclaw-auth-store";
import {
  GatewayNotReadyError,
  readConfig,
  readConfigStrict,
  restartGateway,
  runOpenclawConfigSet,
  runOpenclawConfigSetBatch,
  runOpenclawDoctorFix,
  spawnOpenclawCli,
  applyModelOverrideToAllAgentSessions,
  inferConfiguredLocalModel,
  setProviderPlugins,
} from "@/lib/openclaw-config";
import { unpairLocal } from "@/lib/clawkeep";
import { getProviderCatalog } from "@/lib/provider-models";
import { findConfigSet } from "./config-set-calls";

const mockFs = vi.mocked(fsp);
const mockSurfaceRead = vi.mocked(nodeFsPromises.readFile);
const mockSpawn = vi.mocked(childProcess.spawn);

/**
 * Model ids the Claude-subscription surface really carries. Since PR #532 that
 * is anthropic's OWN catalogue — a subscription routes through the native
 * plugin on `POST /v1/messages`, which serves the whole list. It used to be
 * the plugin's smaller `claude-cli` catalogue, which was right while the
 * transport was the openai-compat override #532 removed.
 */
const SURFACE_IDS = [
  "claude-opus-4-8",
  "claude-opus-4-7",
  "claude-sonnet-5",
  "claude-sonnet-4-6",
  "claude-fable-5",
  "claude-mythos-5",
  "claude-haiku-4-5",
];

/**
 * The ids the plugin's OTHER catalogue carries — the pre-#532 surface. A box
 * has both files on disk; which one the guard opens is the whole question, so
 * the fixture answers by PATH rather than handing the same list to every read.
 * A path-agnostic fixture would pass whichever cache the guard chose.
 */
const CLAUDE_CLI_SURFACE_IDS = [
  "claude-opus-4-8",
  "claude-opus-4-7",
  "claude-sonnet-5",
  "claude-sonnet-4-6",
];

/** An id no Anthropic catalogue on this box carries — a plausible typo. */
const OFF_CATALOGUE_ID = "claude-fabel-5";

/** The catalog route's disk cache for a surface provider, as it writes it. */
function surfaceCache(ids: string[], provider = "anthropic") {
  return JSON.stringify({
    provider,
    models: ids.map((id) => ({ id, label: id, contextWindow: 200_000 })),
    defaultModelId: ids[0],
    allowCustom: false,
    fetchedAt: Date.now(),
  });
}

/** Whichever cache file the guard actually opened. */
function cacheFileFor(filePath: string) {
  if (filePath.includes("claude-cli")) return surfaceCache(CLAUDE_CLI_SURFACE_IDS, "claude-cli");
  if (filePath.includes("anthropic")) return surfaceCache(SURFACE_IDS, "anthropic");
  // Anything else is a cache this guard has no business opening, and answering
  // it with the Anthropic catalogue would let a wrong-file read pass as a
  // right one — which is the exact failure these fixtures exist to catch.
  throw new Error(`unexpected subscription-surface cache read: ${filePath}`);
}

/** A spawned `openclaw` that exits 0 immediately — the happy-path stand-in. */
function successfulChild(): ChildProcess {
  const emitter = new EventEmitter() as ChildProcess;
  emitter.stdin = { end: vi.fn() } as unknown as ChildProcess["stdin"];
  emitter.stdout = new EventEmitter() as unknown as ChildProcess["stdout"];
  emitter.stderr = new EventEmitter() as unknown as ChildProcess["stderr"];
  emitter.kill = vi.fn();
  queueMicrotask(() => emitter.emit("close", 0));
  return emitter;
}

/** A POST to the configure route carrying `body` as JSON. */
function jsonRequest(body: unknown): Request {
  return new Request("http://localhost/test", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

/** The wizard's Claude sign-in save, with `body` overriding its fields. */
function subscribe(body: Record<string, unknown> = {}) {
  return jsonRequest({
    provider: "anthropic",
    apiKey: "oauth-access-token",
    authMode: "subscription",
    ...body,
  });
}

/**
 * Every mock this route needs, back to its happy-path default, plus a freshly
 * imported handler. Module-level because BOTH subscription surfaces are tested
 * here and a second copy of this setup is a copy that can drift.
 */
async function primeConfigureRoute(): Promise<(request: Request) => Promise<Response>> {
  vi.resetModules();
  vi.clearAllMocks();

  mockFs.readFile.mockResolvedValue(JSON.stringify({ version: 1, profiles: {} }));
  mockFs.writeFile.mockResolvedValue();
  mockFs.rename.mockResolvedValue();
  mockFs.chown.mockResolvedValue();
  mockFs.mkdir.mockResolvedValue(undefined);
  mockFs.rm.mockResolvedValue(undefined);
  mockFs.unlink.mockResolvedValue(undefined);
  mockFs.readdir.mockResolvedValue([]);
  mockSurfaceRead.mockImplementation(
    ((filePath: string) => Promise.resolve(cacheFileFor(String(filePath)))) as never,
  );

  vi.mocked(getAll).mockResolvedValue({});
  // Past the wizard: the shape these cases mean, and the one where step 9
  // still waits for the gateway (the first-run skip is pinned in configure.test).
  readSetupGateFacts.mockReturnValue({ setupComplete: true, passwordConfigured: true });
  vi.mocked(setMany).mockResolvedValue();
  vi.mocked(readConfig).mockResolvedValue({} as never);
  vi.mocked(readConfigStrict).mockResolvedValue({} as never);
  vi.mocked(inferConfiguredLocalModel).mockReturnValue(null);
  vi.mocked(restartGateway).mockResolvedValue();
  vi.mocked(runOpenclawConfigSet).mockResolvedValue(undefined);
  vi.mocked(runOpenclawConfigSetBatch).mockResolvedValue(undefined);
  vi.mocked(applyModelOverrideToAllAgentSessions).mockResolvedValue({ filesUpdated: 0, sessionsUpdated: 0, sessionsSkipped: 0 });
  // The gateway came back: what every case here means, and what the detached
  // follow-up needs (an unseeded mock resolves `undefined`).
  vi.mocked((await import("@/lib/openclaw-gateway-ws")).waitForGatewayRpcReady).mockResolvedValue(true);
  vi.mocked(setProviderPlugins).mockResolvedValue(null);
  vi.mocked(unpairLocal).mockResolvedValue(undefined);
  mockSpawn.mockImplementation(() => successfulChild());
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("network disabled in tests")));

  return (await import("@/app/setup-api/ai-models/configure/route")).POST;
}

/** Nothing was written: not the credential file, not one config key. */
function expectNoSideEffects() {
  expect(mockFs.writeFile).not.toHaveBeenCalled();
  expect(runOpenclawConfigSet).not.toHaveBeenCalled();
  expect(runOpenclawConfigSetBatch).not.toHaveBeenCalled();
  expect(restartGateway).not.toHaveBeenCalled();
}

/**
 * The wizard/Settings save is the SECOND write path to
 * `agents.defaults.model.primary` — the chat header's switch is the first, and
 * the one #520 guarded "for ids that arrive some other way". This is that
 * other way: the custom-model field validates the typed id for SHAPE only
 * ("we don't check against the curated list"), the picker deliberately exempts
 * a typed id from its greying-out rule, and the OAuth save posts whatever is
 * in that field verbatim. So a Claude-subscription box could be pinned, from
 * the wizard, to exactly the model the chat header now refuses.
 */
describe("POST /setup-api/ai-models/configure and the Claude subscription surface", () => {
  let configurePost: (request: Request) => Promise<Response>;

  beforeEach(async () => {
    configurePost = await primeConfigureRoute();
  });

  afterEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it.each(["claude-fable-5", "claude-mythos-5", "claude-haiku-4-5"])(
    "accepts %s — the native subscription route serves it",
    async (model) => {
      // The owner's report, on the OTHER write path: these were refused here
      // too, because both routes read the same stale surface.
      const res = await configurePost(subscribe({ model }));

      expect(res.status).toBe(200);
    },
  );

  it("refuses a typed custom Claude id no catalogue on this box carries", async () => {
    const res = await configurePost(subscribe({ model: OFF_CATALOGUE_ID }));

    expect(res.status).toBe(400);
    const { error } = await res.json();
    expect(error).toContain(OFF_CATALOGUE_ID);
    // It lists what IS available, so a typo is self-correcting.
    expect(error).toContain("claude-fable-5");
    // A rejection that has already persisted the credential is not a
    // rejection — it is a half-applied save the customer cannot see.
    expectNoSideEffects();
  });

  it("accepts a typed custom Claude id the subscription surface does carry", async () => {
    const res = await configurePost(subscribe({ model: "claude-opus-4-8" }));

    expect(res.status).toBe(200);
    expect(
      findConfigSet(
        vi.mocked(runOpenclawConfigSet),
        vi.mocked(runOpenclawConfigSetBatch),
        "agents.defaults.model.primary",
      )?.value,
    ).toBe("anthropic/claude-opus-4-8");
  });

  it("does not refuse the shipped default over a cache that predates it", async () => {
    // The regression this pins: the picker falls back to the curated list
    // whenever the route has no live enumeration, so a release that adds a model to
    // PROVIDER_CATALOGS offers it in the picker on day one — while the on-disk
    // cache keeps the previous enumeration for up to that route's 6h refresh
    // interval. Judging the raw cache asked a different question than the
    // picker answered, and refused the box's OWN default on every update until
    // the refresh landed. `readSubscriptionSurfaceIds` unions the curated
    // catalogue for exactly this window.
    // The precondition, asserted rather than assumed: the shipped default is
    // absent from this cached surface, and that absence is the whole window
    // the union covers. A later refresh of SURFACE_IDS from a real box would
    // add claude-opus-5-6 and silently retire this regression otherwise.
    expect(SURFACE_IDS).not.toContain("claude-opus-5-6");
    mockSurfaceRead.mockResolvedValue(surfaceCache(SURFACE_IDS) as never);

    const res = await configurePost(subscribe());

    expect(res.status).toBe(200);
    expect(
      findConfigSet(
        vi.mocked(runOpenclawConfigSet),
        vi.mocked(runOpenclawConfigSetBatch),
        "agents.defaults.model.primary",
      )?.value,
    ).toBe("anthropic/claude-opus-5-6");
  });

  it("still judges the settled default, not only a typed id", async () => {
    // The typed-id field is the way in that was reported, but the same write
    // carries the PROVIDERS-table default when nothing is typed. What is left
    // to refuse after the union above is an id NO catalogue on this box
    // carries — so this drives the settled default off both by emptying the
    // curated catalogue the union draws on, proving the default reaches the
    // guard rather than bypassing it.
    // Once-only: `vi.clearAllMocks()` clears calls, not implementations, so a
    // sticky override would follow this test into the next one.
    vi.mocked(getProviderCatalog).mockReturnValueOnce(null);
    expect(SURFACE_IDS).not.toContain("claude-opus-5-6");
    mockSurfaceRead.mockResolvedValue(surfaceCache(SURFACE_IDS) as never);

    const res = await configurePost(subscribe());

    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("claude-opus-5-6");
    expectNoSideEffects();
  });

  it("lets every Claude model through on an API-key save", async () => {
    // The save itself is what puts an anthropic key on the box, so this box is
    // not subscription-only once it lands — refusing here would block the very
    // switch the refusal message recommends.
    const res = await configurePost(jsonRequest({
      provider: "anthropic",
      apiKey: "sk-ant-test",
      model: OFF_CATALOGUE_ID,
    }));

    expect(res.status).toBe(200);
  });

  it("lets a subscription save through when the box already holds an anthropic API key", async () => {
    // Both credentials means the API-only models still route.
    vi.mocked(readConfig).mockResolvedValue({
      auth: { profiles: { "anthropic:key": { provider: "anthropic", mode: "api_key" } } },
    } as never);

    const res = await configurePost(subscribe({ model: OFF_CATALOGUE_ID }));

    expect(res.status).toBe(200);
  });

  it("lets the pick through when the surface could not be read at all", async () => {
    // UNKNOWN is not "no" — the same rule the pickers and the chat route obey.
    mockSurfaceRead.mockRejectedValue(new Error("ENOENT") as never);

    const res = await configurePost(subscribe({ model: OFF_CATALOGUE_ID }));

    expect(res.status).toBe(200);
  });

  it("refuses a typed id an EMPTY cached surface plus the curated catalogue lacks", async () => {
    // A file holding `models: []` is served as an empty payload, and
    // `fetchProviderCatalog` renders the curated catalogue for an empty one, so
    // the customer was shown the curated rows — the guard judges by the same
    // list rather than answering UNKNOWN. What IS unknown is a cache the guard
    // cannot read at all — missing, unreadable, or half-written; the test above
    // covers the missing one.
    mockSurfaceRead.mockResolvedValue(surfaceCache([]) as never);

    const res = await configurePost(subscribe({ model: OFF_CATALOGUE_ID }));

    expect(res.status).toBe(400);
    const { error } = await res.json();
    expect(error).toContain(OFF_CATALOGUE_ID);
    // What it offers instead is exactly the curated list the picker showed.
    expect(error).toContain("claude-sonnet-5");
    expectNoSideEffects();
  });

  it("does not read the Claude surface for a non-Claude provider", async () => {
    // The guard must cost nothing on a save it cannot apply to. On a Jetson a
    // stray cache read per save is not free.
    const res = await configurePost(jsonRequest({
      provider: "google",
      apiKey: "goog-key",
      model: "gemini-3-pro",
    }));

    expect(res.status).toBe(200);
    // Still every read this route makes, with ONE file named — not a filter
    // over the interesting ones, which would stop catching a regression that
    // made this save read some other cache.
    //
    // The assertion was a bare `not.toHaveBeenCalled()` and held only because
    // this file's `@/lib/config-store` factory omitted `get`. The mechanism,
    // measured rather than guessed (TASK-743): `configureModel` calls
    // `setProviderEnabled(ocProvider, true)` inside a try/catch that logs and
    // carries on, and that reaches `readProviderStatus` ->
    // `readProviderRunnable` -> `_enumerations.json`. With `get` missing the
    // very first hop threw, the catch swallowed it, and the whole re-enable
    // step — not just the read — silently did not happen in any case in this
    // file. On a box it always does.
    //
    // The last two are the picker's rows: this save has neither Local AI nor
    // ClawBox AI to back it up, so the other providers are asked (TASK-2522).
    expect(mockSurfaceRead.mock.calls.map(([file]) => String(file))).toEqual([
      "/home/clawbox/clawbox/data/catalog-cache/_enumerations.json",
      "/home/clawbox/clawbox/data/catalog-cache/_enumerations.json",
      "/home/clawbox/clawbox/data/catalog-cache/xai.json",
    ]);
  });
});

/**
 * The same gap, the other subscription.
 *
 * The Claude guard above was added here because the chat header refused an id
 * this route accepted. That is exactly true of ChatGPT as well: an OpenAI
 * subscription save swaps the namespace to `codex/`, whose catalogue is
 * narrower than the OpenAI one — the `-pro` tiers are API-key only and 400 on
 * the ChatGPT-account route. `/setup-api/chat/model` has refused that class
 * since it was written; this route validated the typed id for SHAPE only, so
 * the wizard and Settings would pin the box to precisely the id the chat
 * header rejects, and every turn afterwards fails upstream.
 *
 * It is also what ARMS the chat route's own second-site gap: an off-surface
 * `codex/*` id has to get into `agents.defaults.model.primary` before the
 * header can restore it, and this save is the only way in.
 */
describe("POST /setup-api/ai-models/configure and the ChatGPT subscription surface", () => {
  let configurePost: (request: Request) => Promise<Response>;

  /** An API-key-only model: the `-pro` tiers 400 on the ChatGPT-account route. */
  const OFF_SURFACE = "gpt-5.4-pro";
  /** Available on every ChatGPT tier including Free. */
  const ON_SURFACE = "gpt-5.5";

  /**
   * The wizard's ChatGPT sign-in save, with `body` overriding its fields.
   *
   * The access token has to be JWT-SHAPED: the route rejects a codex
   * subscription save whose credential is not three dot-separated segments,
   * long before either surface guard. Payload is `{"sub":"test"}` — a shape,
   * not a credential.
   */
  function chatgptSignIn(body: Record<string, unknown> = {}) {
    return jsonRequest({
      provider: "openai",
      apiKey: "eyJhbGciOiJub25lIn0.eyJzdWIiOiJ0ZXN0In0.unsigned",
      authMode: "subscription",
      ...body,
    });
  }

  beforeEach(async () => {
    configurePost = await primeConfigureRoute();
  });

  afterEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it("refuses a typed custom id the ChatGPT subscription cannot run", async () => {
    const res = await configurePost(chatgptSignIn({ model: OFF_SURFACE }));

    expect(res.status).toBe(400);
    const { error } = await res.json();
    expect(error).toContain(OFF_SURFACE);
    // The same wording the chat header uses, so the two write paths cannot
    // disagree about what the customer is told.
    expect(error).toContain("ChatGPT subscription auth");
    // A refusal that has already persisted the OAuth token is not a refusal.
    expectNoSideEffects();
  });

  it("accepts a typed custom id the ChatGPT subscription can run", async () => {
    const res = await configurePost(chatgptSignIn({ model: ON_SURFACE }));

    expect(res.status).toBe(200);
    expect(
      findConfigSet(
        vi.mocked(runOpenclawConfigSet),
        vi.mocked(runOpenclawConfigSetBatch),
        "agents.defaults.model.primary",
      )?.value,
    ).toBe(`openai/${ON_SURFACE}`);
  });

  it("leaves an OpenAI API-key save alone", async () => {
    // API-key mode is the very thing the refusal message recommends, and it
    // writes the `openai/` namespace, where the -pro tiers route fine.
    const res = await configurePost(jsonRequest({
      provider: "openai",
      apiKey: "sk-test",
      model: OFF_SURFACE,
    }));

    expect(res.status).toBe(200);
    expect(
      findConfigSet(
        vi.mocked(runOpenclawConfigSet),
        vi.mocked(runOpenclawConfigSetBatch),
        "agents.defaults.model.primary",
      )?.value,
    ).toBe(`openai/${OFF_SURFACE}`);
  });

  it("refuses the ClawBox AI image entry typed into the OpenAI panel", async () => {
    // This route is the SECOND write path to `agents.defaults.model.primary`.
    // `isValidModelId` is shape-only, so `gpt-image-1-mini` typed into the
    // custom-model field was written as `openai/gpt-image-1-mini` — an id
    // every paired box carries in models.providers.openai.models[], which the
    // chat header refuses and which fails every turn.
    const res = await configurePost(jsonRequest({
      provider: "openai",
      apiKey: "sk-test",
      model: "gpt-image-1-mini",
    }));

    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("not a chat model");
    expectNoSideEffects();
  });

  it("does not forget the local model's claim on the primary slot when it refuses", async () => {
    // `local_ai_was_default` is what re-promotes the local model when it is
    // switched back on. Clearing it used to happen the moment the request was
    // parsed, so a save this route then REFUSED still changed how a later
    // local re-enable behaves — a rejection with a side effect, which is the
    // one thing the guards above exist to prevent.
    vi.mocked(getAll).mockResolvedValue({ local_ai_was_default: true });

    const res = await configurePost(chatgptSignIn({ model: OFF_SURFACE }));

    expect(res.status).toBe(400);
    expect(setMany).not.toHaveBeenCalled();
  });

  it("forgets it once the cloud save actually lands", async () => {
    vi.mocked(getAll).mockResolvedValue({ local_ai_was_default: true });

    const res = await configurePost(chatgptSignIn({ model: ON_SURFACE }));

    expect(res.status).toBe(200);
    expect(setMany).toHaveBeenCalledWith(
      expect.objectContaining({ local_ai_was_default: undefined }),
    );
  });

  it("lets the ChatGPT default through when nothing is typed", async () => {
    // The PROVIDERS-table subscription override is `openai/gpt-5.5`, which is
    // on-surface — the guard must not turn a plain sign-in into a 400.
    const res = await configurePost(chatgptSignIn());

    expect(res.status).toBe(200);
  });
});

/**
 * F-07. `runOpenclawDoctorFix` STOPS clawbox-gateway before `doctor --fix`
 * migrates the auth store the gateway holds open, and the route's only restart
 * was step 9 at the very end. Every error exit in between — the 502 rollback
 * when doctor fails, the 400 profile-key refusal, any 500 from the config-set
 * batch — answered with the unit still stopped, and systemd does not start a
 * unit again after an explicit `stop`. Chat and every channel stayed dead
 * until a reboot or a later save that happened to succeed.
 */
describe("POST /setup-api/ai-models/configure and the gateway doctor --fix stopped", () => {
  let configurePost: (request: Request) => Promise<Response>;

  /** What `doctor --fix` leaves behind once it has migrated an OpenClaw 2 store. */
  const MIGRATED_SIBLING = "auth-profiles.json.migrated-2026-09-01T00-00-00-000Z";

  beforeEach(async () => {
    configurePost = await primeConfigureRoute();
  });

  afterEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it("restarts the gateway when doctor --fix fails and the sign-in is rolled back", async () => {
    vi.mocked(runOpenclawDoctorFix).mockRejectedValue(new Error("doctor exited 1"));
    // A migrated sibling proves an OpenClaw 2 store: the route archives the
    // legacy file and answers 502 — the exit the owner actually hit.
    mockFs.readdir.mockResolvedValueOnce([MIGRATED_SIBLING] as never);

    const res = await configurePost(subscribe());

    expect(res.status).toBe(502);
    expect((await res.json()).error).toMatch(/rolled back/);
    expect(restartGateway).toHaveBeenCalledTimes(1);
  });

  it("restarts the gateway when a later step throws after doctor --fix stopped it", async () => {
    vi.mocked(runOpenclawConfigSetBatch).mockRejectedValueOnce(
      new Error("config set --batch-json exited 1"),
    );

    const res = await configurePost(subscribe());

    expect(res.status).toBe(500);
    expect(restartGateway).toHaveBeenCalledTimes(1);
  });

  it("restarts the gateway when the route's own error handling throws", async () => {
    // The handler's catch classifies the failure and logs `logSafe(err.message)`,
    // which reads `.length` — an Error carrying a null message makes the catch
    // itself throw, so nothing returns a Response and the restore that hangs off
    // the return value never runs. Contrived on purpose: it is the one shape that
    // reaches past the catch today, and without it any future await added to that
    // block would silently re-open F-07 with the gateway left down.
    const poisoned = new Error("boom") as unknown as { message: unknown };
    poisoned.message = null;
    vi.mocked(runOpenclawConfigSetBatch).mockRejectedValueOnce(poisoned);

    await expect(configurePost(subscribe())).rejects.toThrow();
    expect(restartGateway).toHaveBeenCalledTimes(1);
  });

  it("tells the owner the assistant is offline when that restart fails too", async () => {
    vi.mocked(runOpenclawDoctorFix).mockRejectedValue(new Error("doctor exited 1"));
    mockFs.readdir.mockResolvedValueOnce([MIGRATED_SIBLING] as never);
    // An updater holds a runtime mask on the unit: restart is refused and this
    // route must not unmask it.
    vi.mocked(restartGateway).mockRejectedValueOnce(
      new Error("Unit clawbox-gateway.service is masked."),
    );

    const res = await configurePost(subscribe());

    expect(res.status).toBe(502);
    const { error } = await res.json();
    expect(error).toMatch(/rolled back/);
    expect(error).toMatch(/offline until the gateway restarts/);
  });

  it("restarts the gateway exactly once on a save that lands", async () => {
    // The restore must not add a second full gateway cycle (pre-start script
    // plus boot, 30 s+ on a Jetson) to every successful subscription save.
    const res = await configurePost(subscribe());

    expect(res.status).toBe(200);
    expect(restartGateway).toHaveBeenCalledTimes(1);
  });

  it("does not retry a restart that step 9 already reported as failed", async () => {
    vi.mocked(restartGateway).mockRejectedValueOnce(new Error("Start request repeated too quickly"));

    const res = await configurePost(subscribe());

    expect(res.status).toBe(502);
    expect((await res.json()).error).toMatch(/failed to restart/);
    expect(restartGateway).toHaveBeenCalledTimes(1);
  });

  it("does not tell the owner the assistant is offline over a merely slow restart", async () => {
    vi.mocked(runOpenclawDoctorFix).mockRejectedValue(new Error("doctor exited 1"));
    mockFs.readdir.mockResolvedValueOnce([MIGRATED_SIBLING] as never);
    // A faithful stand-in for a cold Jetson: `systemctl restart` succeeded and
    // the gateway IS coming back, it just has not bound :18789 inside the
    // readiness budget. The real restartGateway raises GatewayNotReadyError for
    // that ONLY when it waited, so this mock answers the option the same way.
    vi.mocked(restartGateway).mockImplementationOnce(async (options) => {
      if (options?.awaitReady === false) return;
      throw new GatewayNotReadyError();
    });

    const res = await configurePost(subscribe());

    expect(res.status).toBe(502);
    const { error } = await res.json();
    // The save's own failure still reaches the owner...
    expect(error).toMatch(/rolled back/);
    // ...but not an instruction to go restart a gateway that is already coming
    // back on its own. The restore only needs "did systemd take the restart".
    expect(error).not.toMatch(/offline until the gateway restarts/);
    expect(restartGateway).toHaveBeenCalledWith({ awaitReady: false });
  });

  it("does not wait on the port while restoring after the route's own error handling throws", async () => {
    const poisoned = new Error("boom") as unknown as { message: unknown };
    poisoned.message = null;
    vi.mocked(runOpenclawConfigSetBatch).mockRejectedValueOnce(poisoned);

    await expect(configurePost(subscribe())).rejects.toThrow();
    // This restore's answer is logged and dropped — the original throw becomes
    // Next's 500 either way — so waiting out the readiness budget for it buys
    // nothing but latency on a request that has already failed.
    expect(restartGateway).toHaveBeenCalledWith({ awaitReady: false });
  });

  it("only asks, restoring after its own error handling throws, behind a gateway doctor found busy", async () => {
    // A pre-SQLite core carries on past a doctor that was not run; a later
    // throw then restores through the outer catch, behind the same running job.
    vi.mocked(runOpenclawDoctorFix).mockResolvedValueOnce("gateway-still-stopping");
    mockFs.readdir.mockResolvedValueOnce([] as never);
    vi.mocked(spawnOpenclawCli).mockResolvedValueOnce("OpenClaw 2026.7.9 (test)\n");
    const poisoned = new Error("boom") as unknown as { message: unknown };
    poisoned.message = null;
    vi.mocked(runOpenclawConfigSetBatch).mockRejectedValueOnce(poisoned);

    await expect(configurePost(subscribe())).rejects.toThrow();
    expect(restartGateway).toHaveBeenCalledWith({ awaitReady: false, restartClientMs: 5_000, restartSettleMs: 0 });
  });

  it("leaves the gateway alone when an API-key save fails — nothing stopped it", async () => {
    // The API-key path pastes through the CLI and never runs doctor, so a
    // failure there has no stopped unit to restore.
    vi.mocked(runOpenclawConfigSetBatch).mockRejectedValueOnce(
      new Error("config set --batch-json exited 1"),
    );

    const res = await configurePost(jsonRequest({ provider: "anthropic", apiKey: "sk-ant-test" }));

    expect(res.status).toBe(500);
    expect(runOpenclawDoctorFix).not.toHaveBeenCalled();
    expect(restartGateway).not.toHaveBeenCalled();
  });
});

/**
 * TASK-662 (the #584 follow-up). `models auth paste-api-key` REPLACES whatever
 * sits at `--profile-id`, and ClawBox overrides the CLI's own default
 * (`<provider>:manual`, chosen so a paste never lands on another credential)
 * with `<provider>:default`. For Anthropic that is the id this route's OWN
 * subscription lane writes the Claude OAuth bundle to, so connecting Claude by
 * subscription and pasting an Anthropic key afterwards destroyed the sign-in
 * with a clean "saved" — a false success over a credential the owner may have
 * no way to re-create. On OpenAI the same collision needs a migrated box:
 * `doctor --fix` renames an OpenClaw 1 `openai-codex:*` profile to
 * `openai:<suffix>`, landing the sign-in at exactly the id the key lane targets.
 */
describe("POST /setup-api/ai-models/configure over an existing sign-in", () => {
  let configurePost: (request: Request) => Promise<Response>;

  beforeEach(async () => {
    configurePost = await primeConfigureRoute();
  });

  afterEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  /**
   * The gateway's credential store as the guard reads it (read-only, the
   * row's `type`): OpenClaw 2026.11.3's `models auth list` is refused while
   * the gateway runs, so the guard no longer asks the CLI.
   *
   * openclaw.json's `auth.profiles` metadata is deliberately left EMPTY in
   * these cases. It is what the first draft of this guard read, and it is a
   * false negative for the credential most worth protecting: `models auth
   * login` — the Terminal sign-in — writes the store and never
   * `applyAuthProfileConfig`, so a profile created that way is invisible
   * there. If the guard ever goes back to the config, these tests go red.
   */
  function profilesInStore(profiles: { id: string; provider: string; type: string }[]) {
    vi.mocked(readGatewayAuthProfile).mockImplementation((profileId: string) => {
      const row = profiles.find((p) => p.id === profileId);
      return row
        ? { kind: "present", type: row.type, fingerprint: null, refreshFingerprint: null, expires: null, fenced: false, fence: null } as ReturnType<typeof readGatewayAuthProfile>
        : { kind: "no-store" };
    });
  }

  /** Did the save reach the CLI verb that would have replaced the credential? */
  function pasteWasSpawned(): boolean {
    return vi.mocked(spawnOpenclawCli).mock.calls.some(
      ([args]) => Array.isArray(args) && args.includes("paste-api-key"),
    );
  }

  it.each([
    ["anthropic", "anthropic:default"],
    ["openai", "openai:default"],
  ])("refuses an %s API key that would replace the sign-in at %s", async (provider, profileId) => {
    profilesInStore([{ id: profileId, provider, type: "oauth" }]);

    const res = await configurePost(jsonRequest({ provider, apiKey: "sk-a-real-key" }));

    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.code).toBe("sign_in_would_be_lost");
    expect(body.profileId).toBe(profileId);
    // The sentence has to be followable literally: it names the slot and the
    // native verb that clears it.
    expect(body.error).toContain(profileId);
    // Followable literally, against the SAME store the guard read: all three
    // let the core resolve the agent, so naming one here would point the owner
    // at a store none of them touched.
    expect(body.error).toContain(`openclaw models auth logout ${profileId}`);
    expect(body.error).not.toContain("--agent");
    // A refusal is not a failure: nothing may have been written on the way to it.
    expect(pasteWasSpawned()).toBe(false);
    expectNoSideEffects();
  });

  it("saves normally over an API-KEY profile at the same id", async () => {
    // Replacing one API key with another is exactly what the owner asked for.
    // The guard is about credentials that cannot be pasted back.
    profilesInStore([{ id: "anthropic:default", provider: "anthropic", type: "api_key" }]);

    const res = await configurePost(jsonRequest({ provider: "anthropic", apiKey: "sk-a-real-key" }));

    expect(res.status).toBe(200);
    expect(pasteWasSpawned()).toBe(true);
  });

  it("reads and writes the SAME agent's credential store", async () => {
    // `--agent` omitted means "the configured default agent", which is not
    // necessarily the one ClawBox operates on — and a guard that read one
    // store while the paste wrote another would be no guard at all. The auth
    // order over these same profiles already pins it.
    profilesInStore([{ id: "anthropic:default", provider: "anthropic", type: "api_key" }]);

    const res = await configurePost(jsonRequest({ provider: "anthropic", apiKey: "sk-a-real-key" }));
    expect(res.status).toBe(200);

    const args = vi.mocked(spawnOpenclawCli).mock.calls.map(([a]) => a as string[]);
    const paste = args.find((a) => a.includes("paste-api-key"));
    // The guard read the store the gateway reads (the default agent's, as the
    // paste addresses it), and the paste pins no agent either.
    expect(vi.mocked(readGatewayAuthProfile)).toHaveBeenCalledWith("anthropic:default");
    expect(paste).toBeDefined();
    expect(paste).not.toContain("--agent");
  });

  it("fails open on a store that answers something other than a profile list", async () => {
    // `JSON.parse("null")` succeeds and `null.profiles` throws, which the
    // handler's catch would turn into a 500 over a save that is perfectly
    // good. A guard that cannot read the box does not refuse.
    vi.mocked(readGatewayAuthProfile).mockReturnValue({ kind: "unreadable", cause: "SQLITE_CORRUPT" } as ReturnType<typeof readGatewayAuthProfile>);

    const res = await configurePost(jsonRequest({ provider: "anthropic", apiKey: "sk-a-real-key" }));

    expect(res.status).toBe(200);
    expect(pasteWasSpawned()).toBe(true);
  });

  it("never asks the store on a lane that has no sign-in to lose", async () => {
    // The read is one CLI cold start on the wizard's critical path, and the
    // two local providers and the ClawBox AI profile have no OAuth flow at
    // all. Spending it there would be a slower wizard for nothing.
    profilesInStore([{ id: "anthropic:default", provider: "anthropic", type: "oauth" }]);

    for (const provider of ["llamacpp", "openrouter"]) {
      vi.mocked(readGatewayAuthProfile).mockClear();
      const res = await configurePost(jsonRequest({ provider, apiKey: "sk-or-a-real-key" }));
      expect(res.status).toBe(200);
      expect(vi.mocked(readGatewayAuthProfile)).not.toHaveBeenCalled();
    }
  });

  it("does not refuse the sign-in lane itself", async () => {
    // Signing in again over an existing sign-in is a refresh, not a loss.
    profilesInStore([{ id: "anthropic:default", provider: "anthropic", type: "oauth" }]);

    const res = await configurePost(subscribe());

    expect(res.status).toBe(200);
  });
});
