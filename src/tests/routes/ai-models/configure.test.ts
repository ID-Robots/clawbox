import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { RETIRED_CLAWBOX_AI_CHAT_MODEL_IDS } from "@/lib/clawbox-ai-retired-models";
import type { Mock } from "vitest";
import * as childProcess from "child_process";
import fsp from "fs/promises";
import type { ChildProcess } from "child_process";
import { EventEmitter } from "events";
import { getProviderCatalog, OPENAI_DEFAULT_MODEL_ID } from "@/lib/provider-models";

vi.mock("child_process", () => ({
  execFile: vi.fn(),
  spawn: vi.fn(),
}));

vi.mock("fs/promises", () => ({
  default: {
    // Whether the ClawBox AI provider plugin is on disk
    // (`deepseekPluginOnDisk`). Not there unless a test says so — the box the
    // TASK-1302 cases describe — which also makes a ClawBox AI save one of the
    // few that still restart the gateway (TASK-1535).
    access: vi.fn(),
    readFile: vi.fn(),
    writeFile: vi.fn(),
    rename: vi.fn(),
    chown: vi.fn(),
    mkdir: vi.fn(),
    readdir: vi.fn(),
    rm: vi.fn(),
    unlink: vi.fn(),
  },
}));

const readSetupGateFacts = vi.fn<() => { setupComplete: boolean; passwordConfigured: boolean }>();

// PARTIAL mock — only the setup-gate read is replaceable. The configure route
// no longer asks it (since TASK-1535 step 9 never waits for a restarted
// gateway to bind, wizard or not); it stays replaceable so a case can pin
// either shape of box. Everything else in route-auth (session checks other
// modules in this graph import) keeps its real behaviour.
vi.mock("@/lib/route-auth", async () => {
  const actual = await vi.importActual<typeof import("@/lib/route-auth")>("@/lib/route-auth");
  return { ...actual, readSetupGateFacts: () => readSetupGateFacts() };
});

vi.mock("@/lib/config-store", () => ({
  DATA_DIR: "/home/clawbox/clawbox/data",
  getAll: vi.fn(),
  // The owner's explicit model picks are read and cleared through the tri-state
  // reader, so a store that cannot be read is not mistaken for an empty one.
  getKnown: vi.fn(),
  // Asked by the picker's rows, which name the backup provider (cloud-providers-server.ts).
  getKnownMany: vi.fn(async () => ({ values: {}, known: true })),
  setMany: vi.fn(),
  // The route reads and clears the persisted credential refusal through these
  // (@/lib/clawai-credential-refusal). Omit them and the calls throw inside
  // their own catch, so the route behaves as if nothing were ever on record and
  // this file goes on passing over a gate that never ran.
  get: vi.fn(async () => undefined),
  set: vi.fn(async () => {}),
  // Where Settings' background save keeps its task record (TASK-2148): the
  // test root the vitest config points CLAWBOX_ROOT at.
  resolveConfigRoot: () => process.env.CLAWBOX_ROOT || "/tmp",
}));

vi.mock("@/lib/clawkeep", () => ({
  unpairLocal: vi.fn(),
}));

// The ClawBox AI plugin install clears the "Repair needed" row a boot filed
// (TASK-1302). Passed straight through to the real store — only the calls are
// watched, so every other case here runs exactly as it did.
vi.mock("@/lib/plugin-repair", async () => {
  const actual = await vi.importActual<typeof import("@/lib/plugin-repair")>("@/lib/plugin-repair");
  return {
    ...actual,
    clawboxDisabledEntryId: vi.fn(actual.clawboxDisabledEntryId),
    readPluginRepairs: vi.fn(actual.readPluginRepairs),
    clearPluginRepair: vi.fn(actual.clearPluginRepair),
  };
});

// Connecting a provider re-enables it. The switch itself is exercised by the
// providers/enabled route tests; here only the call matters.
vi.mock("@/lib/provider-enablement", () => ({
  getDisabledProviders: async () => new Set<string>(),
  setProviderEnabled: vi.fn(async (id: string) => ({ ok: true, provider: id })),
}));

// The configure route fires a catalog refresh out-of-band and deliberately does
// NOT await it (step 8c). The real refreshInBackground starts a fetch/openclaw
// fork and logs its outcome — `[catalog] refreshed …` or `[catalog] refresh
// failed for …` — whenever it settles, which is after the test that triggered
// it has already finished.
//
// That stray console write is what surfaced in CI as
// `EnvironmentTeardownError: Closing rpc while "onUserConsoleLog" was pending`:
// a log arriving while the worker was closing its RPC channel. The job reported
// every one of its test files as passing and still exited 1 on the unhandled
// rejection.
//
// Stubbing it here keeps the leak from ever starting, which is the fix — no
// console silencing and no global unhandled-rejection swallow, either of which
// would hide this class of bug rather than remove it. Nothing in this file
// asserts on the refresh; it is out-of-band work by design.
// TASK-668: the recorded per-provider model counts. Only the forget is
// reachable from this route, and only on a `models.mode` flip.
vi.mock("@/lib/provider-runnable", () => ({
  forgetProviderEnumerations: vi.fn(async () => {}),
  recordProviderEnumeration: vi.fn(async () => {}),
  readProviderRunnable: vi.fn(async () => new Map()),
}));

vi.mock("@/app/setup-api/ai-models/catalog/route", () => ({
  refreshInBackground: vi.fn(),
  notifyProviderSetChanged: vi.fn(),
}));

// Hoisted so the vi.mock factories below (which are themselves hoisted by
// vitest) can see these. A plain const declaration at file-body position
// would be in the TDZ when the mock factory evaluates.
const { parseFullyQualifiedModelImpl, LLAMACPP_PROXY_BASE_URL } = vi.hoisted(() => ({
  // Mirror real `parseFullyQualifiedModel` byte-for-byte — a sloppier
  // split-on-"/" mock would accept "foo/" where the real impl rejects it,
  // masking real regressions. Inlined to avoid `vi.importActual` which
  // would pull in openclaw-config's side-effectful init.
  parseFullyQualifiedModelImpl(fq: string) {
    const idx = fq.indexOf("/");
    if (idx <= 0 || idx === fq.length - 1) return null;
    return { provider: fq.slice(0, idx), modelId: fq.slice(idx + 1) };
  },
  LLAMACPP_PROXY_BASE_URL: "http://127.0.0.1/setup-api/local-ai/llamacpp/v1",
}));

vi.mock("@/lib/openclaw-gateway-ws", () => ({
  waitForGatewayRpcReady: vi.fn().mockResolvedValue(true),
  gatewayWsCall: vi.fn(),
  gatewayWsPatchConfig: vi.fn(),
  GatewayWsUnavailableError: class GatewayWsUnavailableError extends Error {},
  GatewayRpcError: class GatewayRpcError extends Error {},
}));

// Every key paste runs unless a test says the store already holds the key
// (TASK-1535) — the predicate itself is `openclaw-api-key-paste.test.ts`'s.
vi.mock("@/lib/openclaw-api-key-paste", () => ({ apiKeyPasteChangesNothing: vi.fn(() => false) }));

// The gateway applies a save live unless a test says otherwise (TASK-1535):
// classification real, gateway I/O mocked — see the helper.
vi.mock("@/lib/gateway-hot-apply", async (importOriginal) =>
  (await import("@/tests/helpers/gateway-hot-apply")).gatewayHotApplyMock(importOriginal));
// Settings' background save (TASK-2148) reads the provider's row back once it
// is done; the route itself uses only this module's pure helpers.
vi.mock("@/lib/provider-status", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/provider-status")>()),
  readProviderStatus: vi.fn(async () => ({
    harness: "openclaw",
    providers: [{ id: "anthropic", label: "Anthropic", state: "connected", isDefault: false, enabled: true, section: "ai" }],
    defaultProvider: null,
    unrunnable: [],
    degraded: false,
  })),
}));
// OpenClaw 2026.11.3's credential writes go through src/lib/openclaw-auth-ops.ts
// (the gateway's RPCs while it runs; its own unit tests cover that). Here they
// take its offline arm, the CLI argv this file has always asserted.
vi.mock("@/lib/openclaw-auth-ops", async () => {
  const { spawnOpenclawCli } = await import("@/lib/openclaw-config");
  const cli = (args: string[], opts: Record<string, unknown> = {}) => spawnOpenclawCli(args, { timeoutMs: 60_000, ...opts });
  // The agent the route names, as the real offline arm appends it.
  const agent = (agentId?: string) => (agentId ? ["--agent", agentId] : []);
  return {
    providerOfProfileId: (id: string) => id.split(":")[0]?.trim().toLowerCase() ?? "",
    saveOpenclawApiKey: async (provider: string, profileId: string, key: string, agentId?: string) => {
      await cli(["models", "auth", "paste-api-key", "--provider", provider, "--profile-id", profileId, ...agent(agentId)], { stdinData: key + "\n" });
      return { via: "cli", profileId };
    },
    logoutOpenclawAuthProfiles: async (_provider: string, ids: string[], agentId?: string) => {
      for (const id of ids) await cli(["models", "auth", "logout", id, "--yes", ...agent(agentId)]);
      return ids;
    },
    setOpenclawAuthOrder: async (provider: string, order: string[] | null, agentId?: string) => {
      await cli(order && order.length ? ["models", "auth", "order", "set", "--provider", provider, ...order, ...agent(agentId)] : ["models", "auth", "order", "clear", "--provider", provider, ...agent(agentId)]);
    },
    withOpenclawGatewayStopped: async <T,>(work: () => Promise<T>) => work(),
  };
});

vi.mock("@/lib/openclaw-config", async () => ({
  ...(await import("./config-write-passthrough")).configWritePassthrough,
  // Spies over the passthrough, for "one openclaw.json write per save" below:
  // where the route opens its transaction, commits it, and flushes it.
  withConfigWriteScope: vi.fn(async <T>(body: () => Promise<T>): Promise<T> => body()),
  beginConfigWriteTransaction: vi.fn((label: string) => ({
    label,
    isOpen: false,
    pending: 0,
    committedAs: null as string | null,
    commit: vi.fn(async () => {}),
    flush: vi.fn(async () => {}),
    abandon: vi.fn(),
  })),
  flushConfigWrites: vi.fn(async () => {}),
  DEFAULT_COMPACTION_RESERVE_TOKENS_FLOOR: 24000,
  // Pure helper — mirror the real implementation (unit-tested in
  // openclaw-config.test.ts) so the configure route computes a real reserve.
  compactionReserveFloorForContext: (contextWindow: number) =>
    Number.isFinite(contextWindow) && contextWindow > 0
      ? Math.min(24000, Math.max(4096, Math.round(contextWindow / 4)))
      : 24000,
  restartGateway: vi.fn(),
  // A REAL class, not `vi.fn()` and not an omitted export: the route narrows on
  // `instanceof GatewayNotReadyError`, and `instanceof undefined` throws a
  // TypeError the first time a test makes the restart reject.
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
  findOpenclawBin: vi.fn().mockReturnValue("/usr/local/bin/openclaw"),
  readConfig: vi.fn(),
  readConfigStrict: vi.fn(),
  setPrimaryModelWithoutCatalogValidation: vi.fn().mockResolvedValue(undefined),
  inferConfiguredLocalModel: vi.fn(),
  // Pure helper — mirrored like compactionReserveFloorForContext above: the
  // fallback writer's capability probe (ollama-capabilities.ts) falls back to
  // this name rule when Ollama cannot be asked, and an omitted export made the
  // whole configure call a 500.
  ollamaModelNameCanChat: (modelId: string) => !/embed/i.test(modelId),
  runOpenclawConfigSet: vi.fn(),
  runOpenclawDoctorFix: vi.fn().mockResolvedValue(undefined),
  spawnOpenclawCli: vi.fn().mockResolvedValue(""),
  writeConfig: vi.fn().mockResolvedValue(undefined),
  runOpenclawConfigSetBatch: vi.fn(),
  runOpenclawConfigUnset: vi.fn(),
  // Added by PR #83 — the configure route sweeps agent sessions so the
  // new primary provider takes effect on the open chat without a reset.
  applyModelOverrideToAllAgentSessions: vi.fn().mockResolvedValue(undefined),
  parseFullyQualifiedModel: vi.fn(parseFullyQualifiedModelImpl),
  // Plugin gating: the route switches the plugin the new primary needs ON
  // before the batch that writes `agents.defaults.model.primary` and gates
  // the rest OFF after it. "the anthropic plugin around the primary write"
  // asserts on both halves; every other test only needs the imports to resolve.
  setProviderPlugins: vi.fn().mockResolvedValue(undefined),
  // Edition guard: these tests exercise the OpenClaw path, so openclaw is
  // present. The Hermes branch (openclawIsAbsent → true) is covered separately
  // in configure-hermes.test.ts.
  openclawIsAbsent: vi.fn().mockReturnValue(false),
  // One agent (or none): nothing to name. "several OpenClaw agents" below
  // answers `--agent main`, as the real helper does for such a roster.
  openclawSkillsAgentArgs: vi.fn(async (): Promise<string[]> => []),
  OpenclawUnavailableError: class OpenclawUnavailableError extends Error {},
}));

// llamacpp / local-ai-runtime have pure getters, but local-ai-runtime
// transitively imports `@/instrumentation-node` (which starts a server).
// Mock both to keep tests hermetic.
vi.mock("@/lib/llamacpp", () => ({
  getDefaultLlamaCppModel: vi.fn().mockReturnValue("gemma4-e2b-it-q4_0"),
  getLlamaCppContextWindow: vi.fn().mockReturnValue(131072),
  // Real impl defaults to `getLlamaCppContextWindow()` when the env var is unset.
  getLlamaCppMaxTokens: vi.fn().mockReturnValue(131072),
  getLlamaCppProxyBaseUrl: vi.fn().mockReturnValue(LLAMACPP_PROXY_BASE_URL),
  // The real declaration: the row a 2026.10+ core gets (src/lib/llamacpp.ts).
  LLAMACPP_REASONING_COMPAT: { supportedReasoningEfforts: ["none", "high"], reasoningEffortMap: { off: "none" } },
  llamaCppThinkingDefaultOp: (ref: string) => [`agents.defaults.models[${JSON.stringify(ref)}].params.thinking`, "off"],
}));

vi.mock("@/lib/local-ai-runtime", () => ({
  getLocalAiProxyBaseUrl: vi.fn((provider: string) =>
    provider === "llamacpp"
      ? LLAMACPP_PROXY_BASE_URL
      : `http://127.0.0.1/setup-api/local-ai/${provider}`,
  ),
  // The save-time model probe (ollama-model-context) builds its /api/show URL
  // from this; without it the probe throws before fetching and every save
  // fails open as "unreachable", so the refusal tests would test nothing.
  getOllamaBaseUrl: vi.fn(() => "http://127.0.0.1:11434"),
}));

// The INSTALLED core decides which of the two image-model homes is written
// (TASK-755), and on a machine with no core the honest answer is `unknown`,
// which writes neither. Every case here is about a box that HAS one, so the
// generation is stated rather than inherited from wherever the suite runs.
vi.mock("@/lib/openclaw-core-generation", () => ({
  installedOpenclawCoreGeneration: vi.fn(async () => "v2"),
  installedOpenclawCoreAtLeast: vi.fn(async () => true),
}));

// The gateway's own auth store, which a Claude sign-in reads back after a
// COMPLETED doctor and rewrites when the migration kept what was there. Never
// the real module in a route test: what the store holds is each case's to say.
// Unseeded on purpose — every case that leaves the doctor mock at `undefined`
// must never reach it, and one that does by accident fails on the first read.
vi.mock("@/lib/openclaw-auth-store", () => ({
  readGatewayAuthProfile: vi.fn(),
  // The xAI sign-in check reads the store directly (OpenClaw 2026.11.3's
  // `models auth list` needs the gateway stopped).
  readGatewayProviderAuth: vi.fn(() => ({ kind: "no-store" })),
  putGatewayOAuthProfile: vi.fn(),
}));

vi.mock("@/lib/local-ai-token", () => ({
  // Stable 64-char hex value so tests can assert on shape without depending
  // on filesystem state. Real impl reads/writes data/.local-ai-token.
  getLocalAiToken: vi.fn().mockReturnValue("a".repeat(64)),
  verifyLocalAiBearer: vi.fn().mockReturnValue(true),
  // Configure route calls this on every Ollama/llama.cpp save to stamp
  // the legacy-sentinel sunset flag — no-op in tests.
  markLocalAiTokenMigrated: vi.fn(),
}));

// TASK-3422: a Claude sign-in for the chat goes into the box's Anthropic
// account list. The list, the chat's move onto it, Settings' "make this the
// default" and the coding agent's connect, at their module boundaries; the
// active harness is the real one unless a case names it.
const accountList = vi.hoisted(() => ({
  addOAuthAccount: vi.fn(),
  noteChatJoinedSwap: vi.fn(),
  reorderAccounts: vi.fn(),
  /** The list's order as the sign-in case reads it; null: the real list. */
  order: { value: null as string[] | null },
  putChatOnPool: vi.fn(),
  setDefaultProvider: vi.fn(),
  setChatModel: vi.fn(),
  connectAnthropicForCoding: vi.fn(),
  connectOpenAIForCoding: vi.fn(),
  harness: { value: null as null | "openclaw" | "hermes" },
}));
vi.mock("@/lib/anthropic-accounts", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/anthropic-accounts")>();
  return {
    ...real,
    addOAuthAccount: accountList.addOAuthAccount,
    noteChatJoinedSwap: accountList.noteChatJoinedSwap,
    readAccounts: () => (accountList.order.value
      ? Promise.resolve(accountList.order.value.map((id) => ({ id }) as Awaited<ReturnType<typeof real.readAccounts>>[number]))
      : real.readAccounts()),
    reorderAccounts: (ids: unknown) => (accountList.order.value ? accountList.reorderAccounts(ids) : real.reorderAccounts(ids)),
  };
});
vi.mock("@/lib/anthropic-gateway", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/anthropic-gateway")>()),
  putChatOnPool: accountList.putChatOnPool,
}));
vi.mock("@/app/setup-api/providers/default/route", () => ({ POST: accountList.setDefaultProvider }));
vi.mock("@/app/setup-api/chat/model/route", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/app/setup-api/chat/model/route")>()),
  POST: accountList.setChatModel,
}));
vi.mock("@/lib/coding-agent", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/coding-agent")>()),
  connectAnthropicForCoding: accountList.connectAnthropicForCoding,
  connectOpenAIForCoding: accountList.connectOpenAIForCoding,
}));
vi.mock("@/lib/harness", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/harness")>();
  return { ...actual, getActiveHarness: vi.fn(async () => accountList.harness.value ?? actual.getActiveHarness()) };
});
// Who is asking: every request a person's unless a case says "cookie", where
// only a request carrying the person's cookie is.
const personSession = vi.hoisted(() => ({ mode: "everyone" as "everyone" | "cookie" }));
vi.mock("@/lib/owner-session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/owner-session")>()),
  hasPersonSession: vi.fn(async (request: Request) =>
    personSession.mode === "everyone" || request.headers.get("cookie") === "clawbox_session=person"),
}));

import { get as getConfigKey, getAll, getKnown, set as setConfigKey, setMany } from "@/lib/config-store";
import { unpairLocal } from "@/lib/clawkeep";
import { inferConfiguredLocalModel, readConfig, readConfigStrict, restartGateway, runOpenclawConfigSet, runOpenclawConfigSetBatch, runOpenclawConfigUnset, applyModelOverrideToAllAgentSessions, parseFullyQualifiedModel,
  setPrimaryModelWithoutCatalogValidation,
  runOpenclawDoctorFix,
  spawnOpenclawCli,
  setProviderPlugins,
  GatewayNotReadyError,
  beginConfigWriteTransaction,
  flushConfigWrites,
  withConfigWriteScope,
  openclawSkillsAgentArgs,
} from "@/lib/openclaw-config";
import { apiKeyPasteChangesNothing } from "@/lib/openclaw-api-key-paste";
import { setProviderEnabled } from "@/lib/provider-enablement";
import { configSetCalls, configSetCommands, failConfigSetsMatching, findConfigSet } from "./config-set-calls";
import { getDefaultLlamaCppModel, getLlamaCppContextWindow, getLlamaCppMaxTokens, getLlamaCppProxyBaseUrl } from "@/lib/llamacpp";
import { getLocalAiProxyBaseUrl } from "@/lib/local-ai-runtime";
import { getLocalAiToken } from "@/lib/local-ai-token";
import { notifyProviderSetChanged } from "@/app/setup-api/ai-models/catalog/route";
import { forgetProviderEnumerations } from "@/lib/provider-runnable";
import {
  putGatewayOAuthProfile,
  readGatewayAuthProfile,
  readGatewayProviderAuth,
  type GatewayAuthProfileRead,
  type GatewayOAuthBundle,
} from "@/lib/openclaw-auth-store";
import { tokenFingerprint } from "@/lib/anthropic-gateway-auth";

const mockSpawn = vi.mocked(childProcess.spawn);
const mockGetAll = vi.mocked(getAll);
const mockSetMany = vi.mocked(setMany);
const mockInferConfiguredLocalModel = vi.mocked(inferConfiguredLocalModel);
const mockReadOpenClawConfig = vi.mocked(readConfig);
const mockReadOpenClawConfigStrict = vi.mocked(readConfigStrict);
const mockRestartGateway = vi.mocked(restartGateway);
const mockFs = vi.mocked(fsp);
const mockApplyModelOverrideToAllAgentSessions = vi.mocked(applyModelOverrideToAllAgentSessions);
const mockParseFullyQualifiedModel = vi.mocked(parseFullyQualifiedModel);
const mockGetDefaultLlamaCppModel = vi.mocked(getDefaultLlamaCppModel);
const mockGetLlamaCppContextWindow = vi.mocked(getLlamaCppContextWindow);
const mockGetLlamaCppMaxTokens = vi.mocked(getLlamaCppMaxTokens);
const mockGetLlamaCppProxyBaseUrl = vi.mocked(getLlamaCppProxyBaseUrl);
const mockGetLocalAiProxyBaseUrl = vi.mocked(getLocalAiProxyBaseUrl);
const mockGetLocalAiToken = vi.mocked(getLocalAiToken);
const mockUnpairLocal = vi.mocked(unpairLocal);

// Create a mock child process that immediately succeeds
function createSuccessfulChildProcess(): ChildProcess {
  const emitter = new EventEmitter() as ChildProcess;
  emitter.stdin = { end: vi.fn() } as unknown as ChildProcess["stdin"];
  emitter.stdout = new EventEmitter() as unknown as ChildProcess["stdout"];
  emitter.stderr = new EventEmitter() as unknown as ChildProcess["stderr"];
  emitter.kill = vi.fn();

  // Use queueMicrotask for reliable immediate execution
  queueMicrotask(() => {
    emitter.emit("close", 0);
  });

  return emitter;
}

function createFailingChildProcess(errorMessage: string): ChildProcess {
  const emitter = new EventEmitter() as ChildProcess;
  emitter.stdin = { end: vi.fn() } as unknown as ChildProcess["stdin"];
  emitter.stdout = new EventEmitter() as unknown as ChildProcess["stdout"];
  emitter.stderr = new EventEmitter() as unknown as ChildProcess["stderr"];
  emitter.kill = vi.fn();

  queueMicrotask(() => {
    emitter.stderr?.emit("data", Buffer.from(errorMessage));
    emitter.emit("close", 1);
  });

  return emitter;
}

/**
 * The `models auth paste-api-key` call that stored a credential: args carry
 * provider + profile id (never the secret), the secret rides stdinData.
 */
function pasteCallFor(profileId: string) {
  return vi.mocked(spawnOpenclawCli).mock.calls.find(
    (call) => Array.isArray(call[0]) && call[0].includes("paste-api-key") && call[0].includes(profileId),
  );
}

function pasteStdin(profileId: string): string {
  return (pasteCallFor(profileId)?.[1] as { stdinData?: string } | undefined)?.stdinData ?? "";
}

describe("POST /setup-api/ai-models/configure", () => {
  let configurePost: (req: Request) => Promise<Response>;

  function jsonRequest(body: unknown): Request {
    return new Request("http://localhost/test", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  /**
   * The legacy auth-profiles.json this request wrote is STILL on disk: doctor
   * did not import it. `access` answers ENOENT for everything by default (the
   * file is a mock, nobody wrote it), which now reads as "doctor imported the
   * file and failed afterwards" (SUP-1023) — the one fact the cases below that
   * mean "doctor failed before migrating anything" must say otherwise.
   */
  function legacyFileStaysOnDisk() {
    mockFs.access.mockImplementation(async (target) => {
      if (!String(target).endsWith("auth-profiles.json")) {
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      }
    });
  }

  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();

    mockFs.access.mockRejectedValue(Object.assign(new Error("ENOENT"), { code: "ENOENT" }));
    mockFs.readFile.mockResolvedValue(JSON.stringify({ version: 1, profiles: {} }));
    mockFs.writeFile.mockResolvedValue();
    mockFs.rename.mockResolvedValue();
    mockFs.chown.mockResolvedValue();
    mockFs.mkdir.mockResolvedValue(undefined);
    mockFs.readdir.mockResolvedValue([]);
    mockFs.rm.mockResolvedValue(undefined);
    mockFs.unlink.mockResolvedValue(undefined);
    mockGetAll.mockResolvedValue({});
    vi.mocked(getKnown).mockResolvedValue({ value: undefined, known: true });
    // A provisioned box, past the wizard: that is the shape every case here
    // means, and it is the one where step 9 waits for the gateway to come back.
    readSetupGateFacts.mockReturnValue({ setupComplete: true, passwordConfigured: true });
    mockReadOpenClawConfig.mockResolvedValue({});
    mockReadOpenClawConfigStrict.mockResolvedValue({});
    mockInferConfiguredLocalModel.mockReturnValue(null);
    mockSetMany.mockResolvedValue();
    mockRestartGateway.mockResolvedValue();
    mockSpawn.mockImplementation(() => createSuccessfulChildProcess());
    vi.mocked(runOpenclawConfigSet).mockResolvedValue(undefined);
    vi.mocked(runOpenclawConfigSetBatch).mockResolvedValue(undefined);
    vi.mocked(runOpenclawConfigUnset).mockResolvedValue(undefined);
    mockUnpairLocal.mockResolvedValue(undefined);
    vi.mocked(setPrimaryModelWithoutCatalogValidation).mockResolvedValue(undefined);
    vi.mocked(setProviderPlugins).mockResolvedValue(null);
    vi.mocked(openclawSkillsAgentArgs).mockResolvedValue([]);

    // Re-apply implementations cleared by vi.clearAllMocks above. Factory
    // defaults set in `vi.mock(...)` hold across vi.resetModules but are
    // wiped by mockClear call history cleanup, so we seed them per-test.
    mockApplyModelOverrideToAllAgentSessions.mockResolvedValue({ filesUpdated: 0, sessionsUpdated: 0, sessionsSkipped: 0 });
    // The gateway came back: the default every case here means, and the one the
    // detached follow-up needs too (an unseeded mock resolves `undefined`,
    // which is not a promise to hang a `.then` on).
    vi.mocked((await import("@/lib/openclaw-gateway-ws")).waitForGatewayRpcReady).mockResolvedValue(true);
    mockParseFullyQualifiedModel.mockImplementation(parseFullyQualifiedModelImpl);
    mockGetDefaultLlamaCppModel.mockReturnValue("gemma4-e2b-it-q4_0");
    mockGetLlamaCppContextWindow.mockReturnValue(131072);
    mockGetLlamaCppMaxTokens.mockReturnValue(131072);
    mockGetLlamaCppProxyBaseUrl.mockReturnValue(LLAMACPP_PROXY_BASE_URL);
    mockGetLocalAiProxyBaseUrl.mockImplementation((provider) =>
      provider === "llamacpp"
        ? LLAMACPP_PROXY_BASE_URL
        : `http://127.0.0.1/setup-api/local-ai/${provider}`,
    );
    mockGetLocalAiToken.mockReturnValue("a".repeat(64));

    // The codex entitlement probe talks to chatgpt.com. Stub it by default so
    // no test reaches the network; individual tests override with the verdict
    // they need.
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("network disabled in tests")));

    const mod = await import("@/app/setup-api/ai-models/configure/route");
    configurePost = mod.POST;
  });

  afterEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it("returns 400 for invalid JSON", async () => {
    const req = new Request("http://localhost/test", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "not json",
    });
    const res = await configurePost(req);
    const body = await res.json();

    expect(res.status).toBe(400);
    expect(body.error).toBe("Invalid JSON");
  });

  it("returns 400 for missing provider", async () => {
    const res = await configurePost(jsonRequest({ apiKey: "test" }));
    const body = await res.json();

    expect(res.status).toBe(400);
    expect(body.error).toContain("Provider is required");
  });

  it("returns 400 for missing API key on non-Ollama provider", async () => {
    const res = await configurePost(jsonRequest({ provider: "anthropic" }));
    const body = await res.json();

    expect(res.status).toBe(400);
    expect(body.error).toContain("API key required");
  });

  it("returns 400 for unknown provider", async () => {
    const res = await configurePost(jsonRequest({
      provider: "unknown-provider",
      apiKey: "test",
    }));
    const body = await res.json();

    expect(res.status).toBe(400);
    expect(body.error).toContain("Unknown provider");
  });

  // The same 400, for the names a PLAIN OBJECT answers for whether or not the
  // table declares them. `PROVIDERS["toString"]` resolved to
  // `Object.prototype.toString`, which is truthy, so the "Unknown provider"
  // guard below it never fired and the handler carried on with a config that
  // spreads to `{}` — no defaultModel, no profileKey.
  it("returns 400 for a provider named after something on Object.prototype", async () => {
    for (const provider of ["toString", "valueOf", "constructor", "hasOwnProperty"]) {
      const res = await configurePost(jsonRequest({ provider, apiKey: "test" }));
      const body = await res.json();
      expect(res.status, `${provider} must be refused`).toBe(400);
      expect(body.error).toContain("Unknown provider");
    }
  });

  it("configures anthropic provider successfully", async () => {
    const res = await configurePost(jsonRequest({
      provider: "anthropic",
      apiKey: "sk-test-key",
    }));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
    expect(mockSetMany).toHaveBeenCalledWith(
      expect.objectContaining({
        ai_model_configured: true,
        ai_model_provider: "anthropic",
      })
    );
  });

  // Settings asks for its save as a background task of the box (TASK-2148):
  // the same save, answered 202 at once, its ending the task's.
  describe("background: true", () => {
    async function settled(taskId: string) {
      const { getBackgroundTask } = await import("@/lib/background-tasks");
      await vi.waitFor(() => expect(getBackgroundTask(taskId)?.state).not.toBe("running"));
      return getBackgroundTask(taskId)!;
    }

    beforeEach(async () => {
      (await import("@/lib/background-tasks")).resetBackgroundTasksForTests();
    });

    it("runs the save as the box's provider sign-in task: 202 at once, the route's own answer at its end", async () => {
      const res = await configurePost(jsonRequest({ provider: "anthropic", apiKey: "sk-test-key", background: true }));
      expect(res.status).toBe(202);
      const body = await res.json();
      expect(body).toMatchObject({
        started: true,
        task: { kind: "provider-sign-in", group: "provider-auth", meta: { subject: "anthropic", action: "sign-in" } },
      });
      const task = await settled(body.taskId);
      expect(task.state).toBe("succeeded");
      expect(task.result).toMatchObject({ success: true, gatewayRestarting: false, verified: true });
      expect(mockSetMany).toHaveBeenCalledWith(expect.objectContaining({ ai_model_configured: true, ai_model_provider: "anthropic" }));
    });

    it("ends the task failed with the route's own sentence and status when the save is refused", async () => {
      const res = await configurePost(jsonRequest({ provider: "unknown-provider", apiKey: "test", background: true }));
      expect(res.status).toBe(202);
      const task = await settled((await res.json()).taskId);
      expect(task.state).toBe("failed");
      expect(task.error).toContain("Unknown provider");
      expect(task.result).toMatchObject({ httpStatus: 400 });
    });

    it("answers a second save of the same provider with the task already running", async () => {
      let release!: () => void;
      mockSetMany.mockImplementationOnce(() => new Promise<void>((resolve) => { release = resolve; }));
      const first = await (await configurePost(jsonRequest({ provider: "anthropic", apiKey: "sk-test-key", background: true }))).json();
      const again = await configurePost(jsonRequest({ provider: "anthropic", apiKey: "sk-test-key", background: true }));
      expect(again.status).toBe(202);
      expect(await again.json()).toMatchObject({ taskId: first.taskId, started: false });
      await vi.waitFor(() => expect(release).toBeTypeOf("function"));
      release();
      expect((await settled(first.taskId)).state).toBe("succeeded");
    });

    it("refuses a different save of the SAME provider while one runs, rather than reporting the first as its own", async () => {
      let release!: () => void;
      mockSetMany.mockImplementationOnce(() => new Promise<void>((resolve) => { release = resolve; }));
      const first = await (await configurePost(jsonRequest({ provider: "anthropic", apiKey: "sk-test-key", background: true }))).json();
      const other = await configurePost(jsonRequest({ provider: "anthropic", apiKey: "sk-another-key", background: true }));
      expect(other.status).toBe(409);
      expect(await other.json()).toMatchObject({ code: "provider_change_running", taskId: first.taskId });
      await vi.waitFor(() => expect(release).toBeTypeOf("function"));
      release();
      await settled(first.taskId);
    });

    it("refuses a save of another provider while one runs", async () => {
      let release!: () => void;
      mockSetMany.mockImplementationOnce(() => new Promise<void>((resolve) => { release = resolve; }));
      const first = await (await configurePost(jsonRequest({ provider: "anthropic", apiKey: "sk-test-key", background: true }))).json();
      const other = await configurePost(jsonRequest({ provider: "openai", apiKey: "sk-openai-key", background: true }));
      expect(other.status).toBe(409);
      expect(await other.json()).toMatchObject({ code: "provider_change_running", taskId: first.taskId });
      await vi.waitFor(() => expect(release).toBeTypeOf("function"));
      release();
      await settled(first.taskId);
    });

    it("saves an on-device model in the request, as before — it is no sign-in", async () => {
      const res = await configurePost(jsonRequest({ provider: "ollama", apiKey: "llama3.2:3b", authMode: "local", background: true }));
      expect(res.status).not.toBe(202);
      const { listBackgroundTasks } = await import("@/lib/background-tasks");
      expect(listBackgroundTasks({ group: "provider-auth" }).filter((task) => task.meta?.subject === "ollama")).toEqual([]);
    });
  });

  // The one thing this file DOES assert about the out-of-band refresh (see the
  // mock's note above): that step 8c COUNTS the change server-side. It runs one
  // statement after the plugin is switched on and the credential written, i.e.
  // at the moment a provider that could not enumerate starts being able to, and
  // it is the only thing that can count it — a client's `?refresh=1` is a nudge
  // and deliberately bumps nothing. A write that forgets this call leaves its
  // change invisible to the catalogue until the 6h refresh.
  it("counts the provider-set change server-side", async () => {
    await configurePost(jsonRequest({ provider: "anthropic", apiKey: "sk-test-key" }));

    expect(vi.mocked(notifyProviderSetChanged)).toHaveBeenCalledWith("anthropic");
  });

  it("configures openai provider", async () => {
    const res = await configurePost(jsonRequest({
      provider: "openai",
      apiKey: "sk-openai-key",
    }));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.success).toBe(true);

    const commands = configSetCommands(vi.mocked(runOpenclawConfigSet), vi.mocked(runOpenclawConfigSetBatch));
    expect(commands).toContain("config set agents.defaults.model.primary openai/gpt-5.4");
  });

  // A save that carries no `model` lands on the PROVIDERS table's cold start,
  // and that table is hand-maintained beside three other lists of the same
  // ids. It had already drifted: openai's entry was `openai/gpt-5`, an id
  // neither OPENAI_MODELS nor any live enumeration on the pinned core (2026.8.1)
  // carries — it exists only as an OpenRouter slug. The CLI refuses that
  // reference against the enabled plugins' catalogs, the route falls through to
  // setPrimaryModelWithoutCatalogValidation and answers 200, and nothing
  // surfaces it until the owner's first turn fails. The picker never offers it,
  // so there is no second chance to notice.
  //
  // Driven through the route rather than pinned against a copy of the table:
  // PROVIDERS is module-private, and what matters is the id the box is actually
  // left on.
  //
  // What this still catches, precisely: a cold start the provider's own picker
  // list does not carry. It cannot constrain WHICH curated id is chosen — a
  // cold start of `gpt-5.5-pro` would sail through — and for the three
  // providers whose two tables now resolve from one exported symbol the
  // `defaultModelId` half is structurally true. It stays because it is the half
  // that fails the day a table is edited back to a hand-written id.
  //
  // clawai is excluded on purpose: its refs are `deepseek/…`, so the provider
  // assertion below could not hold, and its ids come from
  // CLAWBOX_AI_*_MODEL_ID, which a deploy-time env var can move.
  describe("cold-start defaults", () => {
    const coldStarts: ReadonlyArray<{ provider: string; apiKey: string }> = [
      { provider: "anthropic", apiKey: "sk-ant-test" },
      { provider: "openai", apiKey: "sk-openai-test" },
      { provider: "google", apiKey: "AIza-test" },
      { provider: "openrouter", apiKey: "sk-or-test" },
      { provider: "xai", apiKey: "xai-test" },
    ];

    it.each(coldStarts)(
      "$provider lands on a model its curated catalogue carries",
      async ({ provider, apiKey }) => {
        const res = await configurePost(jsonRequest({ provider, apiKey }));
        // A route that writes the primary and then refuses would otherwise pass
        // here: the assertions below only read the recorded `config set` calls.
        expect(res.status).toBe(200);

        const commands = configSetCommands(
          vi.mocked(runOpenclawConfigSet),
          vi.mocked(runOpenclawConfigSetBatch),
        );
        const primary = commands
          .map((c) => /^config set agents\.defaults\.model\.primary (.+)$/.exec(c)?.[1])
          .filter((v): v is string => Boolean(v))
          .at(-1);
        expect(primary).toBeDefined();

        const parsed = parseFullyQualifiedModelImpl(primary!);
        expect(parsed).not.toBeNull();
        expect(parsed!.provider).toBe(provider);

        const catalog = getProviderCatalog(provider);
        expect(catalog).not.toBeNull();
        // Both halves matter: the id has to be renderable by the picker, and
        // the two tables have to agree on which id is the cold start.
        expect(catalog!.models.map((m) => m.id)).toContain(parsed!.modelId);
        expect(catalog!.defaultModelId).toBe(parsed!.modelId);
      },
    );
  });

  it("refuses an unknown authMode before any write", async () => {
    const res = await configurePost(jsonRequest({
      provider: "anthropic",
      apiKey: "sk-test",
      authMode: "yolo",
    }));
    expect(res.status).toBe(400);
    expect(vi.mocked(spawnOpenclawCli)).not.toHaveBeenCalled();
    expect(mockFs.writeFile).not.toHaveBeenCalled();
  });

  it("accepts authMode 'local' (the Ollama hook's spelling)", async () => {
    const res = await configurePost(jsonRequest({
      provider: "ollama",
      apiKey: "mistral:7b",
      authMode: "local",
    }));
    expect(res.status).toBe(200);
  });

  it("returns 400 for ClawBox AI when no token is provided or stored", async () => {
    const res = await configurePost(jsonRequest({
      provider: "clawai",
    }));
    const body = await res.json();

    expect(res.status).toBe(400);
    expect(body.error).toBe("ClawBox AI token is required");
  });

  it("restarts for the provider plugin a first ClawBox AI save installs, and only then", async () => {
    // The cloud defaults follow the restarted gateway on a detached chain; it
    // is waited out here so it cannot land in the next case's mock.
    const apply = vi.fn().mockResolvedValue({ moved: [], failed: [] });
    vi.doMock("@/lib/clawai-cloud-defaults", () => ({ applyClawaiCloudDefaults: apply }));
    try {
      const hot = await import("@/lib/gateway-hot-apply");
      const res = await configurePost(jsonRequest({ provider: "clawai", apiKey: "portal-token-123" }));

      expect(res.status).toBe(200);
      expect((await res.json()).gatewayRestarting).toBe(true);
      // Plugin code arriving on disk is the one plugin change still restarted for.
      expect(hot.awaitGatewayHotApply).not.toHaveBeenCalled();
      expect(mockRestartGateway).toHaveBeenCalledTimes(1);
      expect(mockRestartGateway).toHaveBeenCalledWith({ awaitReady: false });
      await vi.waitFor(() => expect(apply).toHaveBeenCalled());
    } finally {
      vi.doUnmock("@/lib/clawai-cloud-defaults");
    }
  });

  it("applies the ClawBox AI cloud defaults only once a restarted gateway answers", async () => {
    // The applier writes openclaw.json; landing that under a gateway that is
    // still starting makes it exit EX_CONFIG and stay down. The save is
    // answered before the restart is over (TASK-1535), so the applier follows
    // the restarted gateway answering, not the answer.
    const apply = vi.fn().mockResolvedValue({ moved: [], failed: [] });
    vi.doMock("@/lib/clawai-cloud-defaults", () => ({ applyClawaiCloudDefaults: apply }));
    const hot = await import("@/lib/gateway-hot-apply");
    vi.mocked(hot.awaitGatewayHotApply).mockResolvedValueOnce({ applied: false, why: "not-confirmed" });
    let back!: (value: boolean) => void;
    vi.mocked(hot.restartGatewayAnsweringEarly).mockResolvedValueOnce({
      back: new Promise<boolean>((resolve) => { back = resolve; }),
    });
    try {
      const res = await configurePost(jsonRequest({ provider: "clawai", apiKey: "portal-token-123" }));
      expect(res.status).toBe(200);
      expect((await res.json()).gatewayRestarting).toBe(true);
      await new Promise((r) => setTimeout(r, 20));
      expect(apply).not.toHaveBeenCalled();
      back(true);
      await vi.waitFor(() => expect(apply).toHaveBeenCalledWith(expect.objectContaining({ trigger: "link" })));
    } finally {
      vi.doUnmock("@/lib/clawai-cloud-defaults");
    }
  });

  it("applies the ClawBox AI cloud defaults at once when the gateway took the save live", async () => {
    const apply = vi.fn().mockResolvedValue({ moved: [], failed: [] });
    vi.doMock("@/lib/clawai-cloud-defaults", () => ({ applyClawaiCloudDefaults: apply }));
    // The provider plugin is already on disk, so nothing is installed and the
    // save applies live.
    mockFs.access.mockResolvedValue(undefined);
    try {
      const res = await configurePost(jsonRequest({ provider: "clawai", apiKey: "portal-token-123" }));
      expect(res.status).toBe(200);
      await vi.waitFor(() => expect(apply).toHaveBeenCalledWith(expect.objectContaining({ trigger: "link" })));
      expect(mockRestartGateway).not.toHaveBeenCalled();
    } finally {
      vi.doUnmock("@/lib/clawai-cloud-defaults");
    }
  });

  it("hands an older core no contextTokens, which its strict schema may refuse", async () => {
    // The cap is verified on 2026.10; the boot script adds it once the core is.
    const { installedOpenclawCoreAtLeast } = await import("@/lib/openclaw-core-generation");
    vi.mocked(installedOpenclawCoreAtLeast).mockResolvedValueOnce(false);
    const res = await configurePost(jsonRequest({ provider: "clawai", apiKey: "portal-token-123" }));
    expect(res.status).toBe(200);
    const providerCall = findConfigSet(vi.mocked(runOpenclawConfigSet), vi.mocked(runOpenclawConfigSetBatch), "models.providers.deepseek");
    const providerDef = providerCall ? JSON.parse(providerCall.value || "{}") : {};
    expect(providerDef.models).toHaveLength(1);
    expect(providerDef.models[0].contextWindow).toBe(1_000_000);
    expect(providerDef.models[0].contextTokens).toBeUndefined();
  });

  it("uses a user-supplied ClawBox AI token when provided", async () => {
    const res = await configurePost(jsonRequest({
      provider: "clawai",
      apiKey: "portal-token-123",
    }));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.success).toBe(true);

    const paste = pasteCallFor("deepseek:default");
    expect(paste?.[0]).toEqual(expect.arrayContaining(["--provider", "deepseek"]));
    expect(pasteStdin("deepseek:default")).toContain("portal-token-123");

    const providerCall = findConfigSet(vi.mocked(runOpenclawConfigSet), vi.mocked(runOpenclawConfigSetBatch), "models.providers.deepseek");
    const providerDef = providerCall ? JSON.parse(providerCall.value || "{}") : {};
    expect(providerDef.apiKey).toBe("portal-token-123");
    expect(providerDef.baseUrl).toBe("https://clawbox.com/api/ai");
    // ONE model (TASK-2261): chat and pictures alike.
    expect(providerDef.models).toHaveLength(1);
    const [model] = providerDef.models;
    expect(model.id).toBe("deepseek-v4-flash");
    expect(model.compat.supportedReasoningEfforts).toEqual(["off", "high", "xhigh"]);

    // A configured provider overrides OpenClaw's bundled catalog, so these
    // fields have to be stated on the row. Omit contextWindow and the gateway
    // falls back to a generic 200,000 rather than V4's real 1M — reproduced on
    // a device running 2026.7.1 on 2026-08-17.
    expect(model.contextWindow).toBe(1_000_000);
    expect(model.maxTokens).toBe(393_216);
    // It looks at pictures itself: an attached image reaches it directly.
    expect(model.input).toEqual(["text", "image"]);
    // The active-input cap: compaction follows it, so a long session is
    // trimmed near 128K instead of growing toward the full 1M window.
    expect(model.contextTokens).toBe(131_072);

    expect(mockSetMany).toHaveBeenCalledWith(
      expect.objectContaining({
        clawai_token: "portal-token-123",
      }),
    );
  });

  it("unpairs ClawKeep when the ClawBox AI account (token) changes", async () => {
    // A token for a *different* account was already stored.
    mockGetAll.mockResolvedValue({ clawai_token: "claw_OLD", ai_model_provider: "deepseek" });

    const res = await configurePost(jsonRequest({
      provider: "clawai",
      apiKey: "claw_NEW",
    }));

    expect(res.status).toBe(200);
    // ClawKeep is bound to its own token/account, so switching accounts must
    // unpair it (else backups keep going to the old account's storage), and
    // clear the old account's stats so they don't linger on the new account.
    expect(mockUnpairLocal).toHaveBeenCalledTimes(1);
    expect(mockUnpairLocal).toHaveBeenCalledWith({ clearStats: true, accountSwitch: true });
  });

  it("does not unpair ClawKeep when the ClawBox AI token is unchanged", async () => {
    mockGetAll.mockResolvedValue({ clawai_token: "claw_SAME", ai_model_provider: "deepseek" });

    const res = await configurePost(jsonRequest({
      provider: "clawai",
      apiKey: "claw_SAME",
    }));

    expect(res.status).toBe(200);
    expect(mockUnpairLocal).not.toHaveBeenCalled();
  });

  it("does not unpair ClawKeep on first-time ClawBox AI setup (no previous token)", async () => {
    // getAll default ({}) — no prior clawai_token, so nothing to reset.
    const res = await configurePost(jsonRequest({
      provider: "clawai",
      apiKey: "claw_NEW",
    }));

    expect(res.status).toBe(200);
    expect(mockUnpairLocal).not.toHaveBeenCalled();
  });

  /**
   * TASK-713 — the tier badge fills in a DEFAULT, and a default never
   * overwrites a choice.
   *
   * Since TASK-2261 there is one ClawBox AI model, so the default and any
   * choice are the same model; what these still pin is the bookkeeping — a
   * pick is honoured only while it names a model the box offers, it belongs to
   * the account that made it, and the running model is never read as one.
   */
  describe("a re-pair and the owner's remembered ClawBox AI pick", () => {
    async function pairClawai(tier: string) {
      return configurePost(jsonRequest({
        provider: "clawai",
        apiKey: "claw_token",
        authMode: "subscription",
        clawaiTier: tier,
      }));
    }

    function primaryWrites(): string[] {
      return configSetCommands(vi.mocked(runOpenclawConfigSet), vi.mocked(runOpenclawConfigSetBatch))
        .filter((command) => command.startsWith("config set agents.defaults.model.primary "));
    }

    const FLASH_PRIMARY = "config set agents.defaults.model.primary deepseek/deepseek-v4-flash";

    it("runs a pick of the retired Max-plan id on Flash, on any plan (TASK-2261)", async () => {
      mockGetAll.mockResolvedValue({
        clawai_tier: "pro",
        ai_model_explicit_picks: { clawai: `deepseek/${RETIRED_CLAWBOX_AI_CHAT_MODEL_IDS[0]}` },
      });

      const body = await (await pairClawai("pro")).json();

      expect(primaryWrites()).toEqual([FLASH_PRIMARY]);
      expect(body.explicitPickKept).toBeUndefined();
    });

    it("keeps the owner's pick, and says so, whatever the badge says", async () => {
      mockGetAll.mockResolvedValue({
        clawai_tier: "flash",
        ai_model_explicit_picks: { clawai: "deepseek/deepseek-v4-flash" },
      });

      const body = await (await pairClawai("pro")).json();

      expect(primaryWrites()).toEqual([FLASH_PRIMARY]);
      expect(body).toMatchObject({ explicitPickKept: true, model: "deepseek/deepseek-v4-flash" });
    });

    it("writes the one model when the owner has never picked a model", async () => {
      mockGetAll.mockResolvedValue({ clawai_tier: "flash" });

      const body = await (await pairClawai("flash")).json();

      expect(primaryWrites()).toEqual([FLASH_PRIMARY]);
      expect(body.explicitPickKept).toBeUndefined();
    });

    it("is not moved by a pick the owner made for a DIFFERENT provider", async () => {
      // Connecting ClawBox AI IS a provider choice, so an Anthropic pick says
      // nothing about which ClawBox AI model to run — and must not erase the
      // ClawBox AI slot either, which is why the picks are keyed per provider.
      mockGetAll.mockResolvedValue({
        clawai_tier: "flash",
        ai_model_explicit_picks: {
          anthropic: "anthropic/claude-opus-5",
          clawai: "deepseek/deepseek-v4-flash",
        },
      });

      const body = await (await pairClawai("flash")).json();

      expect(primaryWrites()).toEqual([FLASH_PRIMARY]);
      expect(body.explicitPickKept).toBe(true);
    });

    it("drops the pick when the box is linked to a DIFFERENT ClawBox AI account", async () => {
      // The choice belonged to the account that has just been replaced — the
      // same signal this route already unpairs ClawKeep on.
      mockGetAll.mockResolvedValue({
        clawai_tier: "flash",
        clawai_token: "claw_ACCOUNT_A",
        ai_model_explicit_picks: { clawai: "deepseek/deepseek-v4-flash" },
      });
      vi.mocked(getKnown).mockResolvedValue({
        value: { clawai: "deepseek/deepseek-v4-flash" },
        known: true,
      });

      const res = await configurePost(jsonRequest({
        provider: "clawai",
        apiKey: "claw_ACCOUNT_B",
        authMode: "subscription",
        clawaiTier: "flash",
      }));

      expect(res.status).toBe(200);
      expect(primaryWrites()).toEqual([FLASH_PRIMARY]);
      // Cleared in the SAME write that stores the replacement token, so a failed
      // clear cannot leave account A's pick beside account B's token.
      expect(mockSetMany).toHaveBeenCalledWith(expect.objectContaining({
        clawai_token: "claw_ACCOUNT_B",
        ai_model_explicit_picks: {},
      }));
    });

    it("keeps a pick the owner recorded while the account change waited for the provider-change lock", async () => {
      // The chat's model route records a pick under the same lock; this save's
      // older snapshot of the map must not replace it. Only `clawai` goes.
      let picks: Record<string, string> = { clawai: "deepseek/deepseek-v4-flash" };
      mockGetAll.mockImplementation(async () => ({ clawai_tier: "flash", clawai_token: "claw_ACCOUNT_A", ai_model_explicit_picks: { ...picks } }));
      vi.mocked(getKnown).mockResolvedValue({ value: { clawai: "deepseek/deepseek-v4-flash" }, known: true });
      const { withProviderChangeLock } = await import("@/lib/provider-change-lock");
      let release!: () => void;
      const held = withProviderChangeLock(() => new Promise<void>((resolve) => { release = resolve; }));

      const pending = configurePost(jsonRequest({ provider: "clawai", apiKey: "claw_ACCOUNT_B", authMode: "subscription", clawaiTier: "flash" }));
      // The route has taken its snapshot of the store and waits for the lock.
      await vi.waitFor(() => expect(mockGetAll).toHaveBeenCalled(), { timeout: 5_000 });
      await new Promise((resolve) => setTimeout(resolve, 50));
      picks = { ...picks, anthropic: "anthropic/claude-opus-5" };
      release();
      await held;

      expect((await pending).status).toBe(200);
      expect(mockSetMany).toHaveBeenCalledWith(expect.objectContaining({
        clawai_token: "claw_ACCOUNT_B",
        ai_model_explicit_picks: { anthropic: "anthropic/claude-opus-5" },
      }));
    });

    it("drops a ClawBox AI pick recorded while the account change waited for the lock", async () => {
      // The snapshot holds no `clawai` pick; one recorded before the token
      // changes is the previous account's, and the new account does not get it.
      let picks: Record<string, string> = { anthropic: "anthropic/claude-opus-5" };
      mockGetAll.mockImplementation(async () => ({ clawai_tier: "flash", clawai_token: "claw_ACCOUNT_A", ai_model_explicit_picks: { ...picks } }));
      vi.mocked(getKnown).mockResolvedValue({ value: { anthropic: "anthropic/claude-opus-5" }, known: true });
      const { withProviderChangeLock } = await import("@/lib/provider-change-lock");
      let release!: () => void;
      const held = withProviderChangeLock(() => new Promise<void>((resolve) => { release = resolve; }));

      const pending = configurePost(jsonRequest({ provider: "clawai", apiKey: "claw_ACCOUNT_B", authMode: "subscription", clawaiTier: "flash" }));
      await vi.waitFor(() => expect(mockGetAll).toHaveBeenCalled(), { timeout: 5_000 });
      await new Promise((resolve) => setTimeout(resolve, 50));
      picks = { ...picks, clawai: "deepseek/deepseek-v4-flash" };
      release();
      await held;

      expect((await pending).status).toBe(200);
      expect(mockSetMany).toHaveBeenCalledWith(expect.objectContaining({
        clawai_token: "claw_ACCOUNT_B",
        ai_model_explicit_picks: { anthropic: "anthropic/claude-opus-5" },
      }));
    });

    it("does NOT read the model the box is running as a choice", async () => {
      // The badge and the model move at different times, so the running model
      // is never evidence of a pick; minting one from it is how a box once came
      // to keep a model its owner never chose.
      mockGetAll.mockResolvedValue({ clawai_tier: "pro" });
      mockReadOpenClawConfig.mockResolvedValue({
        agents: { defaults: { model: { primary: "deepseek/deepseek-v4-flash" } } },
      } as never);

      expect((await pairClawai("pro")).status).toBe(200);

      expect(primaryWrites()).toEqual([FLASH_PRIMARY]);
      expect(mockSetMany).not.toHaveBeenCalledWith(
        expect.objectContaining({ ai_model_explicit_picks: expect.anything() }),
      );
    });
  });

  it("configures ollama without apiKey", async () => {
    const res = await configurePost(jsonRequest({
      provider: "ollama",
    }));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
  });

  it("configures ollama with model name", async () => {
    const res = await configurePost(jsonRequest({
      provider: "ollama",
      apiKey: "llama3.2:3b",
    }));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.success).toBe(true);

    // Ollama's 32K window gets a context-scaled reserve (32768/4 = 8192), not
    // the flat 24000 default — a 24000 floor leaves too little usable input for
    // the agent's system prompt + tools, so every turn overflows before the
    // model runs.
    const commands = configSetCommands(vi.mocked(runOpenclawConfigSet), vi.mocked(runOpenclawConfigSetBatch));
    // OpenClaw 2 retired the reserve-tuning keys (compaction.mode owns this
    // now); the route must not write one for ANY provider, small-window
    // local models included.
    expect(commands.some((c) => c.includes("reserveTokensFloor"))).toBe(false);
  });

  it("honours the model FIELD for Ollama when the apiKey slot is empty", async () => {
    // The wizard sends the id through `apiKey`; every cloud provider sends its
    // pick through `model`. An API caller who wrote { model: "qwen3:8b" } used
    // to have the field silently ignored and llama3.2:3b saved in its place —
    // a "success" that configured a model the box does not have (TASK-448).
    const res = await configurePost(jsonRequest({
      provider: "ollama",
      model: "qwen3:8b",
    }));

    expect(res.status).toBe(200);
    const providerCall = findConfigSet(vi.mocked(runOpenclawConfigSet), vi.mocked(runOpenclawConfigSetBatch), "models.providers.ollama");
    const providerDef = providerCall ? JSON.parse(providerCall.value || "{}") : {};
    expect(providerDef?.models?.[0]?.id).toBe("qwen3:8b");
  });

  it("refuses an Ollama id the device does not have", async () => {
    // Save-time honesty: Ollama is up and says the model is absent, so the
    // route must say it NOW instead of letting the first chat turn 404.
    vi.stubGlobal("fetch", vi.fn(async () =>
      new Response(JSON.stringify({ error: "model 'ghost:7b' not found" }), { status: 404 }),
    ));

    const res = await configurePost(jsonRequest({
      provider: "ollama",
      apiKey: "ghost:7b",
    }));
    const body = await res.json();

    expect(res.status).toBe(400);
    expect(String(body.error)).toContain('"ghost:7b"');
    const providerCall = findConfigSet(vi.mocked(runOpenclawConfigSet), vi.mocked(runOpenclawConfigSetBatch), "models.providers.ollama");
    expect(providerCall).toBeUndefined();
  });

  it("accepts a 32K Ollama model on OpenClaw — the 64K floor is Hermes' alone", async () => {
    // OpenClaw deliberately caps the registered window at 32K for RAM (see
    // OLLAMA_CONTEXT_WINDOW); a 32K model is a fine citizen here.
    vi.stubGlobal("fetch", vi.fn(async () =>
      new Response(JSON.stringify({ model_info: { "qwen2.context_length": 32768 } }), { status: 200 }),
    ));

    const res = await configurePost(jsonRequest({
      provider: "ollama",
      apiKey: "qwen2.5:3b",
    }));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
  });

  it("configures llama.cpp without apiKey", async () => {
    const res = await configurePost(jsonRequest({
      provider: "llamacpp",
    }));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.success).toBe(true);

    const commands = configSetCommands(vi.mocked(runOpenclawConfigSet), vi.mocked(runOpenclawConfigSetBatch));
    expect(commands).toContain("config set agents.defaults.model.primary llamacpp/gemma4-e2b-it-q4_0");
    expect(commands).toContain("config set gateway.auth.mode token");
    // Token must be a per-device 32-byte random hex from
    // getOrGenerateGatewayToken — never the legacy literal "clawbox"
    // (public via the open-source repo).
    const tokenCommand = commands.find((c: string) =>
      c.startsWith("config set gateway.auth.token "),
    );
    expect(tokenCommand).toMatch(/^config set gateway\.auth\.token [0-9a-f]{64}$/);
    expect(commands).not.toContain("config set gateway.auth.token clawbox");
  });

  describe("the local-only AI lock (TASK-2501)", () => {
    // The lock is read through the store's tri-state reader; every other key answers as the file's beforeEach set it.
    const lock = () => {
      vi.mocked(getConfigKey).mockImplementation(async (key: string) => (key === "ai_cloud_lock" ? true : undefined));
      vi.mocked(getKnown).mockImplementation(async (key: string) => ({ value: key === "ai_cloud_lock" ? true : undefined, known: true }));
    };
    const writes = () => configSetCalls(vi.mocked(runOpenclawConfigSet), vi.mocked(runOpenclawConfigSetBatch));
    // `clearAllMocks` keeps implementations: the lock must not outlive these cases.
    afterEach(() => {
      vi.mocked(getConfigKey).mockImplementation(async () => undefined);
      vi.mocked(getKnown).mockImplementation(async () => ({ value: undefined, known: true }));
    });

    it("connects no cloud provider, ClawBox AI included, and writes nothing", async () => {
      lock();
      for (const body of [{ provider: "anthropic", apiKey: "sk-ant-api03-test" }, { provider: "clawai", apiKey: "claw_token_abc" }]) {
        const res = await configurePost(jsonRequest(body));
        expect(res.status).toBe(409);
        expect(await res.json()).toMatchObject({ code: "cloud_ai_locked" });
      }
      expect(writes()).toEqual([]);
      expect(mockSetMany).not.toHaveBeenCalled();
      expect(mockRestartGateway).not.toHaveBeenCalled();
    });

    it("refuses Settings' background sign-in before any task starts", async () => {
      lock();
      const { listBackgroundTasks } = await import("@/lib/background-tasks");
      const before = listBackgroundTasks({ kind: "provider-sign-in" }).length;
      const res = await configurePost(jsonRequest({ provider: "openai", apiKey: "sk-test-0123456789", background: true }));
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ code: "cloud_ai_locked" });
      expect(listBackgroundTasks({ kind: "provider-sign-in" })).toHaveLength(before);
    });

    it("judges an OAuth handoff on the provider its tokens were minted for, not the body's", async () => {
      lock();
      mockFs.readFile.mockImplementation(async (file) =>
        String(file).endsWith("oauth-device-tokens.json")
          ? JSON.stringify({ provider: "openai", access_token: "access.token.jwt", refresh_token: "refresh-token", expires_in: 3600, createdAt: Date.now() })
          : JSON.stringify({ version: 1, profiles: {} }),
      );
      const res = await configurePost(jsonRequest({ provider: "llamacpp", authMode: "subscription", oauthHandoff: true }));
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ code: "cloud_ai_locked" });
      expect(writes()).toEqual([]);
      expect(mockFs.writeFile).not.toHaveBeenCalled();
      // Left in place: a refusal is not a reason to throw away a sign-in.
      expect(mockFs.unlink).not.toHaveBeenCalledWith(expect.stringContaining("oauth-device-tokens.json"));
    });

    it("still turns the on-device model on, with no ClawBox AI model behind it", async () => {
      lock();
      // A linked box: without the lock, the on-device primary gets ClawBox AI as its fallback.
      mockGetAll.mockResolvedValue({ clawai_token: "claw_token_abc" });
      const res = await configurePost(jsonRequest({ provider: "llamacpp" }));
      expect(res.status).toBe(200);
      const calls = writes();
      expect(calls.find((c) => c.path === "agents.defaults.model.primary")?.value).toBe("llamacpp/gemma4-e2b-it-q4_0");
      expect(calls.some((c) => c.path === "models.providers.deepseek")).toBe(false);
      const fallbacks = calls.filter((c) => c.path === "agents.defaults.model.fallbacks").map((c) => String(c.value));
      expect(fallbacks.every((value) => !value.includes("deepseek"))).toBe(true);
    });

    it("puts ClawBox AI behind the same on-device model once the lock is off", async () => {
      mockGetAll.mockResolvedValue({ clawai_token: "claw_token_abc" });
      const res = await configurePost(jsonRequest({ provider: "llamacpp" }));
      expect(res.status).toBe(200);
      const fallbacks = writes().filter((c) => c.path === "agents.defaults.model.fallbacks").map((c) => String(c.value));
      expect(fallbacks.some((value) => value.includes("deepseek"))).toBe(true);
    });
  });

  it("preserves an externally managed gateway token when settings are saved", async () => {
    const secretRef = {
      source: "exec",
      provider: "vault",
      id: "gateway-token",
    };
    mockFs.readFile.mockImplementation(async (file) =>
      String(file).endsWith("openclaw.json")
        ? JSON.stringify({ gateway: { auth: { token: secretRef } } })
        : JSON.stringify({ version: 1, profiles: {} }),
    );

    const res = await configurePost(jsonRequest({ provider: "llamacpp" }));
    expect(res.status).toBe(200);

    const commands = configSetCommands(vi.mocked(runOpenclawConfigSet), vi.mocked(runOpenclawConfigSetBatch));
    expect(commands).toContain("config set gateway.auth.mode token");
    expect(commands.some((command) =>
      command.startsWith("config set gateway.auth.token "),
    )).toBe(false);
  });

  it("turns the on-device model on only after an external engine transition in flight (TASK-2376)", async () => {
    // Its "no engine selected" check and its writes must not interleave with
    // an engine's save or remove, which hold this lock.
    const { withLocalAiTransitionLock } = await import("@/lib/local-ai-transition-lock");
    let release!: () => void;
    const held = withLocalAiTransitionLock(() => new Promise<void>((resolve) => { release = resolve; }));
    let settled = false;
    const pending = configurePost(jsonRequest({ provider: "llamacpp" })).then((res) => { settled = true; return res; });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(settled).toBe(false);
    expect(configSetCommands(vi.mocked(runOpenclawConfigSet), vi.mocked(runOpenclawConfigSetBatch))).toEqual([]);
    release();
    await held;
    expect((await pending).status).toBe(200);
  });

  it("promotes local AI to the active default when no primary AI provider was configured", async () => {
    const res = await configurePost(jsonRequest({
      provider: "llamacpp",
      scope: "local",
    }));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
    expect(mockSetMany).toHaveBeenCalledWith(
      expect.objectContaining({
        local_ai_configured: true,
        local_ai_provider: "llamacpp",
        local_ai_model: "llamacpp/gemma4-e2b-it-q4_0",
      }),
    );

    const commands = configSetCommands(vi.mocked(runOpenclawConfigSet), vi.mocked(runOpenclawConfigSetBatch));
    expect(commands).toContain("config set agents.defaults.model.primary llamacpp/gemma4-e2b-it-q4_0");
    expect(commands).not.toContain('config set agents.defaults.model.fallbacks ["llamacpp/gemma4-e2b-it-q4_0"] --json');
    expect(commands).toContain("config set models.mode merge");
  });

  /**
   * `models.mode` decides what EVERY provider's catalogue means: under
   * `replace` the core skips the authenticated rows for all of them at once
   * (measured on a box — anthropic 15->9, openai 30->2, google 10->0). So a
   * flip invalidates every model count recorded under the old mode, and none
   * of them may go on hiding a Providers row. Forgetting is the whole
   * response: no enumeration, no fork, every row back at once (TASK-668).
   */
  describe("a models.mode flip forgets the recorded model counts", () => {
    /** openclaw.json's `models.mode`, kept in step with what the route writes. */
    function trackModelsMode(initial: string) {
      let mode = initial;
      mockReadOpenClawConfig.mockImplementation(async () => ({ models: { mode } }));
      vi.mocked(runOpenclawConfigSetBatch).mockImplementation(async (batch) => {
        for (const op of batch) if (op[0] === "models.mode" && typeof op[1] === "string") mode = op[1];
      });
    }

    it("forgets them when a local-model save flips merge -> replace", async () => {
      trackModelsMode("merge");

      const res = await configurePost(jsonRequest({ provider: "llamacpp" }));

      expect(res.status).toBe(200);
      const commands = configSetCommands(vi.mocked(runOpenclawConfigSet), vi.mocked(runOpenclawConfigSetBatch));
      expect(commands).toContain("config set models.mode replace");
      expect(vi.mocked(forgetProviderEnumerations)).toHaveBeenCalledTimes(1);
    });

    it("leaves them alone when the mode is written but does not change", async () => {
      // The false-failure direction to avoid is the other one — forgetting is
      // cheap — but a save that changed nothing should still change nothing.
      trackModelsMode("merge");

      const res = await configurePost(jsonRequest({ provider: "llamacpp", scope: "local" }));

      expect(res.status).toBe(200);
      const commands = configSetCommands(vi.mocked(runOpenclawConfigSet), vi.mocked(runOpenclawConfigSetBatch));
      expect(commands).toContain("config set models.mode merge");
      expect(vi.mocked(forgetProviderEnumerations)).not.toHaveBeenCalled();
    });
  });

  describe("the on-device model's thinking: per request, off unless asked", () => {
    const THINKING_DEFAULT = 'agents.defaults.models["llamacpp/gemma4-e2b-it-q4_0"].params.thinking';
    const localRow = () => {
      const call = findConfigSet(vi.mocked(runOpenclawConfigSet), vi.mocked(runOpenclawConfigSetBatch), "models.providers.llamacpp");
      return JSON.parse(call?.value || "{}").models?.[0] ?? {};
    };

    it("declares binary reasoning on the row and makes off the model's own default", async () => {
      const res = await configurePost(jsonRequest({ provider: "llamacpp" }));

      expect(res.status).toBe(200);
      expect(localRow()).toMatchObject({
        reasoning: true,
        compat: { supportedReasoningEfforts: ["none", "high"], reasoningEffortMap: { off: "none" } },
      });
      const batch = vi.mocked(runOpenclawConfigSetBatch).mock.calls
        .map((call) => call[0] as string[][])
        .find((ops) => ops.some((op) => op[0] === "models.providers.llamacpp"));
      expect(batch).toContainEqual([THINKING_DEFAULT, "off"]);
    });

    it("keeps a default the owner already chose", async () => {
      mockReadOpenClawConfig.mockResolvedValue({
        agents: { defaults: { models: { "llamacpp/gemma4-e2b-it-q4_0": { params: { thinking: "high" } } } } },
      } as never);
      await configurePost(jsonRequest({ provider: "llamacpp" }));
      expect(findConfigSet(vi.mocked(runOpenclawConfigSet), vi.mocked(runOpenclawConfigSetBatch), THINKING_DEFAULT)).toBeUndefined();
      expect(localRow().reasoning).toBe(true);
    });

    it("hands an older core the row it knows, and no default for a level it cannot take", async () => {
      const { installedOpenclawCoreAtLeast } = await import("@/lib/openclaw-core-generation");
      vi.mocked(installedOpenclawCoreAtLeast).mockResolvedValue(false);
      try {
        await configurePost(jsonRequest({ provider: "llamacpp" }));
        expect(localRow().reasoning).toBe(false);
        expect(localRow().compat).toBeUndefined();
        expect(findConfigSet(vi.mocked(runOpenclawConfigSet), vi.mocked(runOpenclawConfigSetBatch), THINKING_DEFAULT)).toBeUndefined();
      } finally {
        vi.mocked(installedOpenclawCoreAtLeast).mockResolvedValue(true);
      }
    });
  });

  describe("OpenClaw's Tool Search follows the on-device primary", () => {
    it("turns it off in the batch that makes the on-device model the primary", async () => {
      const res = await configurePost(jsonRequest({ provider: "llamacpp" }));

      expect(res.status).toBe(200);
      const batch = vi.mocked(runOpenclawConfigSetBatch).mock.calls
        .map((call) => call[0] as string[][])
        .find((ops) => ops.some((op) => op[0] === "agents.defaults.model.primary"));
      expect(batch).toContainEqual(["agents.defaults.model.primary", "llamacpp/gemma4-e2b-it-q4_0"]);
      expect(batch).toContainEqual(["tools.toolSearch", JSON.stringify({ enabled: false }), "--json"]);
      expect(vi.mocked(runOpenclawConfigUnset)).not.toHaveBeenCalledWith("tools.toolSearch");
    });

    it("gives a cloud primary OpenClaw's default back when ClawBox had turned it off", async () => {
      mockReadOpenClawConfig.mockResolvedValue({ tools: { toolSearch: { enabled: false } } });

      const res = await configurePost(jsonRequest({ provider: "clawai", apiKey: "portal-token-123" }));

      expect(res.status).toBe(200);
      expect(vi.mocked(runOpenclawConfigUnset)).toHaveBeenCalledWith("tools.toolSearch");
      expect(findConfigSet(vi.mocked(runOpenclawConfigSet), vi.mocked(runOpenclawConfigSetBatch), "tools.toolSearch")).toBeUndefined();
    });

    it("writes nothing for a local save that leaves the cloud primary in place", async () => {
      mockGetAll.mockResolvedValue({ ai_model_configured: true, ai_model_provider: "openai" });

      const res = await configurePost(jsonRequest({ provider: "llamacpp", scope: "local" }));

      expect(res.status).toBe(200);
      expect(findConfigSet(vi.mocked(runOpenclawConfigSet), vi.mocked(runOpenclawConfigSetBatch), "tools.toolSearch")).toBeUndefined();
      expect(vi.mocked(runOpenclawConfigUnset)).not.toHaveBeenCalledWith("tools.toolSearch");
    });
  });

  describe("OpenClaw's compaction runs on the cloud model while the primary is on the box (TASK-2127)", () => {
    const COMPACTION = "agents.defaults.compaction.model";

    it("names the cloud primary being left in the batch that makes the on-device model the primary", async () => {
      const { installedOpenclawCoreAtLeast } = await import("@/lib/openclaw-core-generation");
      // A core before 2026.12.9, which retired the key.
      vi.mocked(installedOpenclawCoreAtLeast).mockImplementation(async (_year, month, patch = 0) => !(month === 12 && patch >= 9));
      mockReadOpenClawConfig.mockResolvedValue({ agents: { defaults: { model: { primary: "deepseek/deepseek-v4-flash" } } } });

      const res = await configurePost(jsonRequest({ provider: "llamacpp" }));

      expect(res.status).toBe(200);
      const batch = vi.mocked(runOpenclawConfigSetBatch).mock.calls
        .map((call) => call[0] as string[][])
        .find((ops) => ops.some((op) => op[0] === "agents.defaults.model.primary"));
      expect(batch).toContainEqual(["agents.defaults.model.primary", "llamacpp/gemma4-e2b-it-q4_0"]);
      expect(batch).toContainEqual([COMPACTION, "deepseek/deepseek-v4-flash"]);
      vi.mocked(installedOpenclawCoreAtLeast).mockResolvedValue(true);
    });

    it("writes nothing for a local save that leaves the cloud primary in place", async () => {
      mockGetAll.mockResolvedValue({ ai_model_configured: true, ai_model_provider: "openai" });
      mockReadOpenClawConfig.mockResolvedValue({ agents: { defaults: { model: { primary: "openai/gpt-5.5" } } } });

      const res = await configurePost(jsonRequest({ provider: "llamacpp", scope: "local" }));

      expect(res.status).toBe(200);
      expect(findConfigSet(vi.mocked(runOpenclawConfigSet), vi.mocked(runOpenclawConfigSetBatch), COMPACTION)).toBeUndefined();
      expect(vi.mocked(runOpenclawConfigUnset)).not.toHaveBeenCalledWith(COMPACTION);
    });
  });

  it("keeps local AI as fallback-only when a primary AI provider is already configured", async () => {
    mockGetAll.mockResolvedValue({
      ai_model_configured: true,
      ai_model_provider: "openai",
    });

    const res = await configurePost(jsonRequest({
      provider: "llamacpp",
      scope: "local",
    }));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.success).toBe(true);

    const commands = configSetCommands(vi.mocked(runOpenclawConfigSet), vi.mocked(runOpenclawConfigSetBatch));
    expect(commands).not.toContain("config set agents.defaults.model.primary llamacpp/gemma4-e2b-it-q4_0");
    expect(commands).toContain('config set agents.defaults.model.fallbacks ["llamacpp/gemma4-e2b-it-q4_0"] --json');
    expect(commands).toContain("config set models.mode merge");
  });

  /**
   * The sign-in that migrates the auth store stops the gateway for `doctor`
   * and nothing restarts it before step 9. The session sweep used to run in
   * that window, hit "Gateway not reachable (ECONNREFUSED)" and be swallowed
   * as non-fatal — on a box (2026-09-18) the main session kept its ClawBox AI
   * pin while the box default became GPT-6 Astra. The sweep must follow the
   * restart AND the gateway answering RPC. Since TASK-1535 the answer goes out
   * once the restart is underway, and the sweep follows the gateway on its own.
   */
  it("re-points open chats only after the gateway it stopped answers again", async () => {
    const { waitForGatewayRpcReady } = await import("@/lib/openclaw-gateway-ws");
    const hot = await import("@/lib/gateway-hot-apply");
    const order: string[] = [];
    vi.mocked(restartGateway).mockImplementation(async () => { order.push("restart"); });
    vi.mocked(waitForGatewayRpcReady).mockImplementation(async () => { order.push("ready"); return true; });
    vi.mocked(hot.restartGatewayAnsweringEarly).mockImplementationOnce(async () => {
      await restartGateway({ awaitReady: false });
      return { back: waitForGatewayRpcReady(60_000) };
    });
    mockApplyModelOverrideToAllAgentSessions.mockImplementation(async () => { order.push("sweep"); return { filesUpdated: 1, sessionsUpdated: 1, refused: [] } as unknown as Awaited<ReturnType<typeof applyModelOverrideToAllAgentSessions>>; });

    const res = await configurePost(jsonRequest({
      provider: "openai",
      apiKey: "access.token.jwt",
      idToken: "id.token.jwt",
      authMode: "subscription",
      refreshToken: "refresh-token",
      expiresIn: 3600,
    }));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.gatewayRestarting).toBe(true);
    expect(body.warning ?? "").not.toMatch(/keeps its previous model/);
    // The credential migration stopped the gateway: no hot apply is waited for.
    expect(hot.awaitGatewayHotApply).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(order).toEqual(["restart", "ready", "sweep"]));
    expect(mockApplyModelOverrideToAllAgentSessions).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "openai", modelId: "gpt-5.5", source: "user" }),
    );
  });

  it("answers before the restarted gateway is back, and sweeps once it answers", async () => {
    const hot = await import("@/lib/gateway-hot-apply");
    let back: (ready: boolean) => void = () => {};
    vi.mocked(hot.restartGatewayAnsweringEarly).mockImplementationOnce(async () => {
      await restartGateway({ awaitReady: false });
      return { back: new Promise<boolean>((resolve) => { back = resolve; }) };
    });

    const res = await configurePost(jsonRequest({
      provider: "openai",
      apiKey: "access.token.jwt",
      idToken: "id.token.jwt",
      authMode: "subscription",
      refreshToken: "refresh-token",
      expiresIn: 3600,
    }));
    const body = await res.json();

    // Answered at once, and not as a failure: nothing failed, the gateway is
    // coming back. The page follows it (`gatewayRestarting`).
    expect(res.status).toBe(200);
    expect(body.gatewayRestarting).toBe(true);
    expect(body.warning ?? "").not.toMatch(/has not finished restarting|keeps its previous model/);
    expect(mockApplyModelOverrideToAllAgentSessions).not.toHaveBeenCalled();
    // …and the sweep still follows the gateway when it does come back.
    back(true);
    await vi.waitFor(() => expect(mockApplyModelOverrideToAllAgentSessions).toHaveBeenCalledTimes(1));
  });

  it("does not sweep against a restarted gateway that never answered", async () => {
    const hot = await import("@/lib/gateway-hot-apply");
    vi.mocked(hot.restartGatewayAnsweringEarly).mockImplementationOnce(async () => {
      await restartGateway({ awaitReady: false });
      return { back: Promise.resolve(false) };
    });

    const res = await configurePost(jsonRequest({
      provider: "openai",
      apiKey: "access.token.jwt",
      idToken: "id.token.jwt",
      authMode: "subscription",
      refreshToken: "refresh-token",
      expiresIn: 3600,
    }));

    expect(res.status).toBe(200);
    expect((await res.json()).success).toBe(true);
    await new Promise((r) => setTimeout(r, 20));
    expect(mockApplyModelOverrideToAllAgentSessions).not.toHaveBeenCalled();
  });

  it("re-points open chats only after the gateway confirmed a live apply", async () => {
    const hot = await import("@/lib/gateway-hot-apply");
    const order: string[] = [];
    vi.mocked(hot.awaitGatewayHotApply).mockImplementationOnce(async () => {
      order.push("applied");
      return { applied: true, how: "hot-reload" };
    });
    mockApplyModelOverrideToAllAgentSessions.mockImplementation(async () => {
      order.push("sweep");
      return { filesUpdated: 0, sessionsUpdated: 1, sessionsSkipped: 0 };
    });

    const res = await configurePost(jsonRequest({ provider: "openai", apiKey: "sk-test-key" }));

    expect(res.status).toBe(200);
    // Awaited inside the request: a sweep that could not run is said in it.
    expect(order).toEqual(["applied", "sweep"]);
    expect(mockRestartGateway).not.toHaveBeenCalled();
  });

  it("follows a gateway that restarts by itself instead of adding a restart of its own", async () => {
    const hot = await import("@/lib/gateway-hot-apply");
    const { waitForGatewayRpcReady } = await import("@/lib/openclaw-gateway-ws");
    vi.mocked(hot.awaitGatewayHotApply).mockResolvedValueOnce({ applied: false, why: "gateway-restarting" });

    const res = await configurePost(jsonRequest({ provider: "openai", apiKey: "sk-test-key" }));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.gatewayRestarting).toBe(true);
    expect(hot.restartGatewayAnsweringEarly).not.toHaveBeenCalled();
    expect(mockRestartGateway).not.toHaveBeenCalled();
    expect(waitForGatewayRpcReady).toHaveBeenCalledWith(60000);
    await vi.waitFor(() => expect(mockApplyModelOverrideToAllAgentSessions).toHaveBeenCalledTimes(1));
  });

  it("restarts for a rotated gateway token, which only a restart applies", async () => {
    const hot = await import("@/lib/gateway-hot-apply");
    // openclaw.json before the save holds a weak token; the route rotates it.
    let written = false;
    vi.mocked(runOpenclawConfigSetBatch).mockImplementation(async () => { written = true; });
    mockReadOpenClawConfig.mockImplementation(async () => (written
      ? { gateway: { auth: { mode: "token", token: "b".repeat(64) } } }
      : { gateway: { auth: { mode: "token", token: "clawbox" } } }));

    const res = await configurePost(jsonRequest({ provider: "openai", apiKey: "sk-test-key" }));

    expect(res.status).toBe(200);
    expect((await res.json()).gatewayRestarting).toBe(true);
    expect(hot.awaitGatewayHotApply).not.toHaveBeenCalled();
    expect(mockRestartGateway).toHaveBeenCalledTimes(1);
  });

  it("does not restart when the only differences are ones the gateway hot-applies", async () => {
    const hot = await import("@/lib/gateway-hot-apply");
    let written = false;
    vi.mocked(runOpenclawConfigSetBatch).mockImplementation(async () => { written = true; });
    mockReadOpenClawConfig.mockImplementation(async () => {
      const profiles: Record<string, { provider: string; mode: string }> = written
        ? { "openai:default": { provider: "openai", mode: "api_key" } }
        : {};
      return {
        gateway: { auth: { mode: "token", token: "b".repeat(64) } },
        agents: { defaults: { model: { primary: written ? "openai/gpt-5.5" : "deepseek/deepseek-v4-flash" } } },
        auth: { profiles },
        meta: { lastTouchedAt: written ? "later" : "earlier" },
      };
    });

    const res = await configurePost(jsonRequest({ provider: "openai", apiKey: "sk-test-key" }));

    expect(res.status).toBe(200);
    expect(mockRestartGateway).not.toHaveBeenCalled();
    expect(hot.awaitGatewayHotApply).toHaveBeenCalledWith(expect.objectContaining({ configChanged: true }));
  });

  /**
   * The sweep does not THROW when the gateway refuses a session. On an
   * OpenClaw 2 agent — the sqlite store, every current box —
   * `patchChunk` catches the RPC error, `applyModelOverrideToAllAgentSessions`
   * counts the session into `sessionsSkipped`, logs it and returns NORMALLY.
   * Reading the absent exception as an outcome answered 200 with no warning
   * over open chats that kept their old pin: the "false success" class.
   */
  it("says so when the gateway refused the sessions the sweep asked it to re-point", async () => {
    mockApplyModelOverrideToAllAgentSessions.mockResolvedValueOnce({ filesUpdated: 0, sessionsUpdated: 0, sessionsSkipped: 2 });

    const res = await configurePost(jsonRequest({ provider: "openai", apiKey: "sk-test-key" }));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
    expect(mockApplyModelOverrideToAllAgentSessions).toHaveBeenCalled();
    expect(body.warning).toMatch(/keeps its previous model/);
  });

  it("stays quiet when every session the sweep could repoint was repointed", async () => {
    // The other direction: `sessionsUpdated: 0` with nothing skipped is a box
    // with no open chat, not a failure, and must not warn about one.
    mockApplyModelOverrideToAllAgentSessions.mockResolvedValueOnce({ filesUpdated: 0, sessionsUpdated: 0, sessionsSkipped: 0 });

    const res = await configurePost(jsonRequest({ provider: "openai", apiKey: "sk-test-key" }));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.warning ?? "").not.toMatch(/keeps its previous model/);
  });

  it("configures subscription auth mode for oauth", async () => {
    const res = await configurePost(jsonRequest({
      provider: "openai",
      // Codex subscription credentials must be JWT-shaped (3 dot-segments) —
      // the configure route rejects non-JWT tokens to avoid recreating the
      // "invalid ID token format" failure.
      apiKey: "access.token.jwt",
      idToken: "id.token.jwt",
      authMode: "subscription",
      refreshToken: "refresh-token",
      expiresIn: 3600,
    }));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.success).toBe(true);

    const commands = configSetCommands(vi.mocked(runOpenclawConfigSet), vi.mocked(runOpenclawConfigSetBatch));
    // OpenClaw 2: the subscription is an openai-provider OAuth profile under
    // its own key, the model is `openai/<id>` with the Codex runtime armed on
    // it, and the core is asked to prefer the sign-in over the API-key
    // profile the same provider carries for the ClawBox AI image token.
    expect(commands).toContain("config set agents.defaults.model.primary openai/gpt-5.5");
    expect(commands).toContain('config set agents.defaults.models["openai/gpt-5.5"].agentRuntime.id codex');
    expect(commands).toContain('config set auth.profiles.openai:chatgpt {"provider":"openai","mode":"oauth"} --json');
    expect(commands.some((c) => c.includes("codex/"))).toBe(false);
    const written = JSON.parse(mockFs.writeFile.mock.calls.at(-1)?.[1] as string);
    expect(written.profiles["openai:chatgpt"]).toEqual(expect.objectContaining({ type: "oauth", provider: "openai" }));
    expect(written.profiles["codex:default"]).toBeUndefined();
    // TASK-3850: the same sign-in serves coding runs, connected once per sign-in.
    expect(accountList.connectOpenAIForCoding).toHaveBeenCalledTimes(1);
    // One openai profile on this box, so there is nothing to disambiguate and
    // an explicit order would only hide the credential the owner adds next —
    // the core already selects a usable profile over the
    // provider-entry fallback. And no `clear` either: ClawBox
    // has never written an order on this box, so the clear would be a CLI cold
    // start (~10 s on a Jetson, on the wizard's critical path) against a store
    // that has none.
    expect(vi.mocked(spawnOpenclawCli).mock.calls.some(
      ([args]) => Array.isArray(args) && args[2] === "order",
    )).toBe(false);
  });

  it("clears an order ClawBox itself wrote once the box is down to one profile", async () => {
    // The fail-safe half: the marker says there IS something of ours to clear,
    // so the spawn is worth its cold start. Without the marker the same box
    // costs nothing.
    mockGetAll.mockResolvedValue({ openai_auth_order_written: true } as never);

    await configurePost(jsonRequest({
      provider: "openai",
      apiKey: "access.token.jwt",
      idToken: "id.token.jwt",
      authMode: "subscription",
      refreshToken: "refresh-token",
      expiresIn: 3600,
    }));

    expect(vi.mocked(spawnOpenclawCli)).toHaveBeenCalledWith(
      ["models", "auth", "order", "clear", "--provider", "openai"],
      expect.anything(),
    );
  });

  // The order write and the credential write must address the SAME agent
  // store. Both now let the core resolve it, which is the only answer that is
  // right on a box whose roster names something other than `main` — see
  // "lets the core pick the agent…" below for the measurement.
  it("addresses the same agent store the credential was written to", async () => {
    // Two openai profiles, so an order IS written — and it must name the agent
    // whose store the credential went to.
    mockReadOpenClawConfig.mockResolvedValue({
      auth: { profiles: { "openai:default": { provider: "openai", mode: "api_key" } } },
    } as never);

    await configurePost(jsonRequest({
      provider: "openai",
      apiKey: "access.token.jwt",
      idToken: "id.token.jwt",
      authMode: "subscription",
      refreshToken: "refresh-token",
      expiresIn: 3600,
    }));

    const orderCall = vi.mocked(spawnOpenclawCli).mock.calls.find(
      ([args]) => Array.isArray(args) && args[2] === "order",
    );
    expect(orderCall?.[0]).not.toContain("--agent");
    expect(pasteCallFor("openai:chatgpt")?.[0] ?? []).not.toContain("--agent");
  });

  it("lets the core pick the agent when it writes the ClawBox AI credential", async () => {
    // TASK-730. A customer was dead for two days on HTTP 403 because his box
    // held TWO ClawBox AI credentials and the gateway served the revoked one:
    //   deepseek:default = claw_bd1…  <- sent, revoked, 403
    //   models.json      = claw_c98…  <- present, ignored
    // with the profile read out of `agents/main/agent/…` while the box's own
    // models.json lived under `agents/pro-agent/`. ClawBox pinned `--agent
    // main` on every `models auth …` call, so the credential it wrote went
    // into a store the gateway does not read — and on a box whose roster does
    // not name `main` at all, the save fails outright:
    //
    //   $ openclaw models auth paste-api-key --agent main …
    //   Unknown agent id "main". Use "openclaw agents list" to see configured agents.
    //
    // Measured on the pinned core (2026.8.1) with a sole `pro-agent` roster
    // and NO flag: `models auth list --json` answers `"agentId":"pro-agent"`
    // and the paste lands in `agents/pro-agent/agent/openclaw-agent.sqlite`.
    // So the agent is the harness's to resolve, and ClawBox asks it to.
    await configurePost(jsonRequest({
      provider: "clawai",
      apiKey: "claw_c98000000000000000000000000000",
      authMode: "subscription",
    }));

    expect(pasteCallFor("deepseek:default")?.[0]).not.toContain("--agent");
  });

  it("lets it pick for the guard and the order too, so all three address one store", async () => {
    // The invariant the old pin existed to protect, and the reason this is one
    // change rather than three: `models auth list` is a READ and resolves
    // through a different path from a WRITE, so an unpinned pair COULD have
    // addressed two stores. Measured, on every box where a save can succeed,
    // it does not — and where the two would diverge (several agents declared)
    // the core refuses an unpinned write, so the route names ONE agent for all
    // three there (TASK-2983, "on a box with several OpenClaw agents" below).
    mockGetAll.mockResolvedValue({ openai_auth_order_written: true } as never);
    mockReadOpenClawConfig.mockResolvedValue({
      auth: { profiles: { "openai:default": { provider: "openai", mode: "api_key" } } },
    } as never);

    await configurePost(jsonRequest({
      provider: "openai",
      apiKey: "access.token.jwt",
      idToken: "id.token.jwt",
      authMode: "subscription",
      refreshToken: "refresh-token",
      expiresIn: 3600,
    }));

    const calls = vi.mocked(spawnOpenclawCli).mock.calls
      .map(([args]) => args)
      .filter((args): args is string[] => Array.isArray(args) && args[0] === "models" && args[1] === "auth");
    expect(calls.length).toBeGreaterThan(0);
    for (const args of calls) expect(args).not.toContain("--agent");
  });

  // TASK-2983. Once the owner adds a second OpenClaw agent, the core refuses
  // every `models auth` write that names none, the CLI ("Multiple agents are
  // configured, but the model command has no explicit owner. Pass --agent
  // <id>.", measured on 2026.11.5 and 2026.11.12) and the gateway's RPCs
  // alike, and connecting ClawBox AI failed with exactly that. Such a roster
  // gets the agent `openclawSkillsAgentArgs` resolves; one agent keeps the
  // unpinned calls above, argv for argv.
  it("writes the ClawBox AI credential exactly as before on a box with one agent", async () => {
    const res = await configurePost(jsonRequest({ provider: "clawai", apiKey: "claw_token_abc", authMode: "subscription" }));

    expect(res.status).toBe(200);
    expect(pasteCallFor("deepseek:default")?.[0]).toEqual(
      ["models", "auth", "paste-api-key", "--provider", "deepseek", "--profile-id", "deepseek:default"],
    );
  });

  describe("on a box with several OpenClaw agents", () => {
    const REFUSAL = "Multiple agents are configured, but the model command has no explicit owner. Pass --agent <id>.";
    const authCalls = () => vi.mocked(spawnOpenclawCli).mock.calls
      .map(([args]) => args)
      .filter((args): args is string[] => Array.isArray(args) && args[0] === "models" && args[1] === "auth");

    beforeEach(() => {
      vi.mocked(openclawSkillsAgentArgs).mockResolvedValue(["--agent", "main"]);
      // The core, as far as the agent goes: a `models auth` write naming none is refused.
      vi.mocked(spawnOpenclawCli).mockImplementation(async (args: string[]) => {
        if (args[0] === "models" && args[1] === "auth" && !args.includes("--agent")) throw new Error(REFUSAL);
        return "";
      });
    });

    afterEach(() => {
      vi.mocked(spawnOpenclawCli).mockReset().mockResolvedValue("");
    });

    it("connects ClawBox AI, the credential written for the agent ClawBox acts for", async () => {
      const res = await configurePost(jsonRequest({
        provider: "clawai",
        apiKey: "claw_token_abc",
        authMode: "subscription",
        clawaiTier: "flash",
      }));

      expect(res.status).toBe(200);
      expect((await res.json()).success).toBe(true);
      expect(pasteCallFor("deepseek:default")?.[0]).toEqual(
        ["models", "auth", "paste-api-key", "--provider", "deepseek", "--profile-id", "deepseek:default", "--agent", "main"],
      );
      expect(pasteStdin("deepseek:default")).toContain("claw_token_abc");
    });

    it("names the same agent on an OpenAI key and the profile order it writes", async () => {
      mockReadOpenClawConfig.mockResolvedValue({
        auth: { profiles: { "openai:chatgpt": { provider: "openai", mode: "oauth" } } },
      } as never);

      const res = await configurePost(jsonRequest({ provider: "openai", apiKey: "sk-openai-key" }));

      expect(res.status).toBe(200);
      expect(pasteCallFor("openai:default")?.[0]).toContain("--agent");
      expect(vi.mocked(spawnOpenclawCli)).toHaveBeenCalledWith(
        ["models", "auth", "order", "set", "--provider", "openai", "openai:default", "openai:chatgpt", "--agent", "main"],
        expect.anything(),
      );
      for (const args of authCalls()) expect(args.slice(-2)).toEqual(["--agent", "main"]);
    });
  });

  it("names both OpenAI profiles, the sign-in first, when the box holds an API key too", async () => {
    // An explicit order REPLACES the core's candidate list rather than
    // reordering it, so a one-entry order written here made a later
    // `openai:default` invisible — the turn kept going to the ChatGPT account
    // and 400d on the API-only models the owner switched modes to reach.
    mockReadOpenClawConfig.mockResolvedValue({
      auth: { profiles: { "openai:default": { provider: "openai", mode: "api_key" } } },
    } as never);

    await configurePost(jsonRequest({
      provider: "openai",
      apiKey: "access.token.jwt",
      idToken: "id.token.jwt",
      authMode: "subscription",
      refreshToken: "refresh-token",
      expiresIn: 3600,
    }));

    expect(vi.mocked(spawnOpenclawCli)).toHaveBeenCalledWith(
      ["models", "auth", "order", "set", "--provider", "openai",
        "openai:chatgpt", "openai:default"],
      expect.anything(),
    );
  });

  it("revises the preference to the API key when THAT is the save", async () => {
    // The owner switches OpenAI to API-key mode to reach gpt-5.4-pro. Nothing
    // used to revisit the order, so the core still picked the sign-in.
    mockReadOpenClawConfig.mockResolvedValue({
      auth: { profiles: { "openai:chatgpt": { provider: "openai", mode: "oauth" } } },
    } as never);

    await configurePost(jsonRequest({
      provider: "openai",
      apiKey: "sk-openai-key",
    }));

    expect(vi.mocked(spawnOpenclawCli)).toHaveBeenCalledWith(
      ["models", "auth", "order", "set", "--provider", "openai",
        "openai:default", "openai:chatgpt"],
      expect.anything(),
    );
  });

  it("refuses a ClawBox AI key offered as another provider's API key", async () => {
    // A `claw_…` key authenticates to the ClawBox AI proxy and nowhere else.
    // Registered as the OpenAI api_key profile it becomes that provider's
    // bearer: measured on a box, `openai:default` held one and every turn on
    // `openai/gpt-5.5` went to https://api.openai.com/v1/responses and came
    // back `401 … Incorrect API key provided: claw_***`. Worse, an eligible
    // api_key profile shadows the owner's working ChatGPT sign-in on the same
    // provider, so the box answers on a silent fallback instead.
    const res = await configurePost(jsonRequest({ provider: "openai", apiKey: "claw_token_abc" }));

    expect(res.status).toBe(400);
    expect(pasteCallFor("openai:default")).toBeUndefined();
  });

  it("leaves the order alone for a provider that is not OpenAI", async () => {
    await configurePost(jsonRequest({ provider: "anthropic", apiKey: "sk-ant" }));

    expect(vi.mocked(spawnOpenclawCli).mock.calls.some(
      ([args]) => Array.isArray(args) && args[2] === "order",
    )).toBe(false);
  });

  // The other door onto the write-only arm: the owner signs in with ChatGPT,
  // later switches OpenAI to API-key mode and saves the SAME model. Nothing
  // used to remove the arm, so Settings said "Configured" while every turn kept
  // going to the ChatGPT account — and once the sign-in is removed, the
  // app-server has no credential and every turn dies on the Cloudflare
  // challenge with no ClawBox surface that can undo it.
  // The armed model in these three fixtures is the OpenAI cold start itself —
  // an API-key save that carries no model writes exactly this ref, which is why
  // it is the one that can still be armed for Codex. Derived, not spelt: the
  // literal `openai/gpt-5` sat here for the same reason it sat in the PROVIDERS
  // table, and a bump would silently strand these cases on a dead id again.
  const COLD_START_REF = `openai/${OPENAI_DEFAULT_MODEL_ID}`;

  it("clears the Codex runtime arm on an OpenAI API-key save", async () => {
    mockReadOpenClawConfig.mockResolvedValue({
      auth: { profiles: { "openai:chatgpt": { provider: "openai", mode: "oauth" } } },
      agents: {
        defaults: { models: { [COLD_START_REF]: { agentRuntime: { id: "codex" } } } },
      },
    } as never);

    const res = await configurePost(jsonRequest({ provider: "openai", apiKey: "sk-openai-key" }));

    expect(res.status).toBe(200);
    expect(vi.mocked(runOpenclawConfigUnset)).toHaveBeenCalledWith(
      `agents.defaults.models["${COLD_START_REF}"].agentRuntime`,
      expect.anything(),
    );
  });

  it("costs no spawn when there is no arm to clear", async () => {
    await configurePost(jsonRequest({ provider: "openai", apiKey: "sk-openai-key" }));

    expect(vi.mocked(runOpenclawConfigUnset)).not.toHaveBeenCalled();
  });

  it("says the box is still on the subscription when the disarm fails", async () => {
    // A clean 200 over a box that still routes that model to the ChatGPT
    // account is the false success this finding is about.
    mockReadOpenClawConfig.mockResolvedValue({
      auth: { profiles: { "openai:chatgpt": { provider: "openai", mode: "oauth" } } },
      agents: {
        defaults: { models: { [COLD_START_REF]: { agentRuntime: { id: "codex" } } } },
      },
    } as never);
    vi.mocked(runOpenclawConfigUnset).mockRejectedValue(new Error("unset failed"));

    const res = await configurePost(jsonRequest({ provider: "openai", apiKey: "sk-openai-key" }));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.warning).toContain(`still routes ${COLD_START_REF} through your ChatGPT account`);
  });

  it("leaves the arm alone when the save IS the subscription", async () => {
    mockReadOpenClawConfig.mockResolvedValue({
      auth: { profiles: { "openai:chatgpt": { provider: "openai", mode: "oauth" } } },
      agents: {
        defaults: { models: { "openai/gpt-5.5": { agentRuntime: { id: "codex" } } } },
      },
    } as never);

    await configurePost(jsonRequest({
      provider: "openai",
      apiKey: "access.token.jwt",
      idToken: "id.token.jwt",
      authMode: "subscription",
      refreshToken: "refresh-token",
      expiresIn: 3600,
    }));

    expect(vi.mocked(runOpenclawConfigUnset)).not.toHaveBeenCalled();
  });

  it("answers an error, not success, when the batch carrying the runtime arm is refused", async () => {
    // The arm is part of the sign-in's contract: a 200 whose box cannot route
    // a ChatGPT turn is the failure this PR exists to stop reporting as fine.
    vi.mocked(runOpenclawConfigSetBatch).mockRejectedValue(
      new Error('Config validation failed: agents.defaults.models."openai/gpt-5.5": bad'),
    );

    const res = await configurePost(jsonRequest({
      provider: "openai",
      apiKey: "access.token.jwt",
      idToken: "id.token.jwt",
      authMode: "subscription",
      refreshToken: "refresh-token",
      expiresIn: 3600,
    }));

    expect(res.status).not.toBe(200);
  });

  it("names a failed auth-order preference in the answer instead of hiding it", async () => {
    // The sign-in is stored either way; what the owner must not get is a
    // silent success whose chat then answers with an authentication error
    // because the image-token API-key profile won the route.
    mockReadOpenClawConfig.mockResolvedValue({
      auth: { profiles: { "openai:default": { provider: "openai", mode: "api_key" } } },
    } as never);
    vi.mocked(spawnOpenclawCli).mockImplementation(async (args) => {
      if (Array.isArray(args) && args[2] === "order") throw new Error("auth order failed");
      return "";
    });
    const res = await configurePost(jsonRequest({
      provider: "openai",
      apiKey: "access.token.jwt",
      idToken: "id.token.jwt",
      authMode: "subscription",
      refreshToken: "refresh-token",
      expiresIn: 3600,
    }));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.warning).toMatch(/models auth order set --provider openai/);
  });

  // A Pro account used to land on gpt-5.5 after sign-in and had to know to
  // change it. Entitlement isn't readable from any catalog (the plugin list is
  // static and identical for every account), so the route asks the account.
  it("defaults a ChatGPT sign-in to the newest model the account can use", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("{}", { status: 200 })));

    const res = await configurePost(jsonRequest({
      provider: "openai",
      apiKey: "access.token.jwt",
      idToken: "id.token.jwt",
      authMode: "subscription",
      refreshToken: "refresh-token",
      expiresIn: 3600,
    }));

    expect(res.status).toBe(200);
    const commands = configSetCommands(vi.mocked(runOpenclawConfigSet), vi.mocked(runOpenclawConfigSetBatch));
    expect(commands).toContain("config set agents.defaults.model.primary openai/gpt-5.6-sol");
  });

  it("leaves a non-entitled account on gpt-5.5 rather than a model that 400s", async () => {
    // Every gpt-5.6 id gated: the safe landing spot is gpt-5.5, which runs on
    // every tier including Free, not the newest id in the static catalog.
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("", { status: 403 })));

    const res = await configurePost(jsonRequest({
      provider: "openai",
      apiKey: "access.token.jwt",
      idToken: "id.token.jwt",
      authMode: "subscription",
      refreshToken: "refresh-token",
      expiresIn: 3600,
    }));

    expect(res.status).toBe(200);
    const commands = configSetCommands(vi.mocked(runOpenclawConfigSet), vi.mocked(runOpenclawConfigSetBatch));
    expect(commands).toContain("config set agents.defaults.model.primary openai/gpt-5.5");
  });

  it("does not probe when the user picked a model explicitly", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const res = await configurePost(jsonRequest({
      provider: "openai",
      apiKey: "access.token.jwt",
      idToken: "id.token.jwt",
      authMode: "subscription",
      refreshToken: "refresh-token",
      expiresIn: 3600,
      // Deliberately NOT the subscription default (gpt-5.5) — otherwise this
      // assertion would pass even if the probe ran and found nothing.
      model: "gpt-5.4-mini",
    }));

    expect(res.status).toBe(200);
    const commands = configSetCommands(vi.mocked(runOpenclawConfigSet), vi.mocked(runOpenclawConfigSetBatch));
    expect(commands).toContain("config set agents.defaults.model.primary openai/gpt-5.4-mini");
    const probedCodex = fetchMock.mock.calls.some(([url]) => String(url).includes("backend-api/codex/responses"));
    expect(probedCodex).toBe(false);
  });

  it("includes projectId for google oauth", async () => {
    const res = await configurePost(jsonRequest({
      provider: "google",
      apiKey: "access-token",
      authMode: "subscription",
      projectId: "my-project-id",
    }));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
  });

  /**
   * TASK-608. A gateway that has not finished coming back is NOT a failed
   * configure: the provider, the credential and the model are all on disk, and
   * `restartGateway` only stopped waiting.
   *
   * This route's 502 predates the readiness wait, when it could fire only if
   * `systemctl restart` itself failed. The wait widened it to "the port did not
   * open inside 30 s" — and `e2e-install`'s fresh-install wizard proved what
   * that costs: OpenAI configured, the gateway a few seconds late, a 502, and
   * the wizard stopped dead at the AI step with "Try rebooting the device" over
   * a box that needed ten more seconds. A restart that was REFUSED is a
   * different fact and keeps the 502 below.
   */
  it("answers a save whose restart is underway without waiting for the gateway", async () => {
    // TASK-1535: a Settings save held through the stop, the pre-start and the
    // core start-up took 125 s on a board and was reported as a gateway that
    // "did not come back". A restart that systemd TOOK is answered at once; the
    // page follows the gateway itself.
    const hot = await import("@/lib/gateway-hot-apply");
    vi.mocked(hot.awaitGatewayHotApply).mockResolvedValueOnce({ applied: false, why: "not-confirmed" });

    const res = await configurePost(jsonRequest({
      provider: "anthropic",
      apiKey: "sk-test",
    }));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.gatewayRestarting).toBe(true);
    expect(body.restartingNotice).toMatch(/restarting/i);
    expect(body.warning ?? "").not.toMatch(/has not finished restarting|did not come back/);
    expect(hot.restartGatewayAnsweringEarly).toHaveBeenCalledTimes(1);
    // The fallback restart never waits for the port inside the request.
    expect(mockRestartGateway).toHaveBeenCalledWith({ awaitReady: false });
  });

  it("applies a save the gateway hot-reloads without restarting it", async () => {
    const hot = await import("@/lib/gateway-hot-apply");
    const res = await configurePost(jsonRequest({ provider: "anthropic", apiKey: "sk-test" }));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.gatewayRestarting).toBeUndefined();
    expect(mockRestartGateway).not.toHaveBeenCalled();
    expect(hot.restartGatewayAnsweringEarly).not.toHaveBeenCalled();
    // Waited for with the baseline taken before any write, and with the auth
    // state refreshed: the paste wrote the credential store from outside the
    // gateway.
    expect(hot.awaitGatewayHotApply).toHaveBeenCalledWith(expect.objectContaining({
      baseline: { hash: "baseline-hash" },
      credentialsWritten: true,
    }));
  });

  it("restarts only once the gateway could not confirm the save, and says it is restarting", async () => {
    const hot = await import("@/lib/gateway-hot-apply");
    vi.mocked(hot.awaitGatewayHotApply).mockResolvedValueOnce({ applied: false, why: "gateway-down" });

    const res = await configurePost(jsonRequest({ provider: "anthropic", apiKey: "sk-test" }));

    expect(res.status).toBe(200);
    expect((await res.json()).gatewayRestarting).toBe(true);
    expect(vi.mocked(hot.awaitGatewayHotApply).mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(hot.restartGatewayAnsweringEarly).mock.invocationCallOrder[0]);
  });

  it("still reports a refused restart", async () => {
    // Answering early must not swallow the fact that nothing is coming: a
    // restart systemd refused (a unit masked by an update) is still a 502.
    const hot = await import("@/lib/gateway-hot-apply");
    vi.mocked(hot.awaitGatewayHotApply).mockResolvedValueOnce({ applied: false, why: "not-confirmed" });
    mockRestartGateway.mockRejectedValue(new Error("Unit clawbox-gateway.service is masked."));

    const res = await configurePost(jsonRequest({ provider: "anthropic", apiKey: "sk-test" }));

    expect(res.status).toBe(502);
    expect((await res.json()).error).toContain("gateway failed to restart");
  });

  it("returns 502 when gateway restart fails", async () => {
    const hot = await import("@/lib/gateway-hot-apply");
    vi.mocked(hot.awaitGatewayHotApply).mockResolvedValueOnce({ applied: false, why: "not-confirmed" });
    mockRestartGateway.mockRejectedValue(new Error("Gateway restart failed"));

    const res = await configurePost(jsonRequest({
      provider: "anthropic",
      apiKey: "sk-test",
    }));
    const body = await res.json();

    expect(res.status).toBe(502);
    expect(body.error).toContain("gateway failed to restart");
  });

  it("returns 500 when spawn command fails", async () => {
    // Both forms: the route sends most of its writes as one batch, so stubbing
    // only the single-set form would leave the failure it is testing unreached.
    vi.mocked(runOpenclawConfigSet).mockRejectedValue(new Error("Command failed"));
    vi.mocked(runOpenclawConfigSetBatch).mockRejectedValue(new Error("Command failed"));

    const res = await configurePost(jsonRequest({
      provider: "anthropic",
      apiKey: "sk-test",
    }));
    const body = await res.json();

    expect(res.status).toBe(500);
    expect(body.error).toBeDefined();
  });

  // TASK-2971: a ClawBox AI device login — a token the portal had just issued,
  // nobody typed it — was answered "check your credentials" on any unexpected
  // failure of its save.
  describe("an unexpected failure in a ClawBox AI save", () => {
    const RAW = "Command failed: openclaw config set --batch-json (stderr: EACCES /opt/clawbox-state/.openclaw/openclaw.json)";
    const DEVICE_LOGIN = { provider: "clawai", apiKey: "claw_token_abc", authMode: "subscription", clawaiTier: "flash" };
    const NOT_SAVED = "This box could not save the ClawBox AI sign-in. Your ClawBox AI account and token are fine. "
      + "Try again; if it keeps failing, contact support with reference";
    function failTheSave(err: unknown) {
      vi.mocked(runOpenclawConfigSet).mockRejectedValue(err);
      vi.mocked(runOpenclawConfigSetBatch).mockRejectedValue(err);
    }
    /** The portal answers for the token (its plan lookup), as it does right after issuing it. */
    async function portalAnswers() {
      (await import("@/lib/clawbox-ai-portal-tier"))._resetPortalTierCache();
      vi.stubGlobal("fetch", vi.fn(async (input: string | URL) =>
        String(input).includes("/api/clawbox-ai/device-info")
          ? new Response(JSON.stringify({ tier: "max" }), { status: 200 })
          : Promise.reject(new Error("network disabled in tests"))));
    }

    it("says the device login was not saved, with a reference, never the raw error", async () => {
      await portalAnswers();
      failTheSave(Object.assign(new Error(RAW), { code: "EACCES" }));
      const errors = vi.spyOn(console, "error").mockImplementation(() => {});

      const res = await configurePost(jsonRequest(DEVICE_LOGIN));
      const body = await res.json();

      expect(res.status).toBe(500);
      expect(body.error).toBe(`${NOT_SAVED} CLAWAI-SAVE-Error-EACCES.`);
      expect(JSON.stringify(body)).not.toContain("Command failed");
      expect(JSON.stringify(body)).not.toContain("openclaw.json");
      // The journal keeps the reference beside the (sanitised) error.
      expect(errors.mock.calls.map((call) => call.join(" ")).join("\n")).toContain("reference CLAWAI-SAVE-Error-EACCES");
      errors.mockRestore();
    });

    // The reference is built from the error, so only bare identifiers may reach
    // it: anything else falls back rather than carrying text into the answer.
    it.each([
      ["a numeric exit code", Object.assign(new Error(RAW), { code: 2 }), "CLAWAI-SAVE-Error-2"],
      ["no code", new TypeError(RAW), "CLAWAI-SAVE-TypeError"],
      ["a code that is not an identifier", Object.assign(new Error(RAW), { code: "EACCES /opt/clawbox-state/x" }), "CLAWAI-SAVE-Error"],
      ["a name that is not an identifier", Object.assign(new Error(RAW), { name: "Error: /opt/clawbox-state" }), "CLAWAI-SAVE-Unknown"],
      ["an overlong name", Object.assign(new Error(RAW), { name: "E".repeat(60) }), "CLAWAI-SAVE-Unknown"],
      ["a thrown string", RAW, "CLAWAI-SAVE-Unknown"],
    ])("keeps the reference to bare identifiers for %s", async (_label, err, reference) => {
      await portalAnswers();
      failTheSave(err);
      vi.spyOn(console, "error").mockImplementation(() => {});

      const body = await (await configurePost(jsonRequest(DEVICE_LOGIN))).json();

      expect(body.error).toBe(`${NOT_SAVED} ${reference}.`);
      expect(JSON.stringify(body)).not.toContain("/opt/");
      vi.mocked(console.error).mockRestore();
    });

    it("makes no claim about the token when the portal did not answer for it", async () => {
      (await import("@/lib/clawbox-ai-portal-tier"))._resetPortalTierCache();
      failTheSave(Object.assign(new Error(RAW), { code: "EACCES" }));
      vi.spyOn(console, "error").mockImplementation(() => {});

      const body = await (await configurePost(jsonRequest(DEVICE_LOGIN))).json();

      expect(body.error).toBe("This box could not save the ClawBox AI sign-in. "
        + "Try again; if it keeps failing, contact support with reference CLAWAI-SAVE-Error-EACCES.");
      vi.mocked(console.error).mockRestore();
    });

    it.each([
      ["a ClawBox AI key the owner typed", { provider: "clawai", apiKey: "claw_token_typed" }],
      // The stored token: the portal may not have confirmed it, so no claim that it is fine.
      ["a save that reuses the stored token", { provider: "clawai", clawaiTier: "flash" }],
      ["a subscription save with no token of its own", { provider: "clawai", authMode: "subscription" }],
    ])("keeps the credentials wording for %s", async (_label, request) => {
      mockGetAll.mockResolvedValue({ clawai_token: "claw_token_stored" });
      failTheSave(Object.assign(new Error(RAW), { code: "EACCES" }));
      vi.spyOn(console, "error").mockImplementation(() => {});

      const res = await configurePost(jsonRequest(request));

      expect(res.status).toBe(500);
      expect((await res.json()).error).toBe("Failed to configure AI model. Please check your credentials and try again.");
      vi.mocked(console.error).mockRestore();
    });
  });

  it("handles missing auth profiles file", async () => {
    // A genuinely absent file (ENOENT) → treated as no profiles yet. Real fs
    // errors carry a `.code`; a message-only Error would now (correctly) be
    // treated as an unexpected read failure and fail closed.
    const enoent = Object.assign(new Error("ENOENT: no such file"), { code: "ENOENT" });
    mockFs.readFile.mockRejectedValue(enoent);

    const res = await configurePost(jsonRequest({
      provider: "anthropic",
      apiKey: "sk-test",
    }));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
  });

  it("writes an api_key auth profile for key-based providers", async () => {
    // Key providers must use type:"api_key" (not the legacy "token", which
    // OpenClaw 2026.6.8 no longer turns into an Authorization header).
    await configurePost(jsonRequest({
      provider: "anthropic",
      apiKey: "sk-test",
    }));

    // Stored through the CLI's own auth store (paste-api-key, key on stdin) —
    // the CLI owns the `api_key` shape on every generation.
    expect(pasteCallFor("anthropic:default")).toBeDefined();
    expect(pasteStdin("anthropic:default")).toContain("sk-test");
  });

  it("writes auth profile with the local-ai bearer for Ollama", async () => {
    await configurePost(jsonRequest({
      provider: "ollama",
      apiKey: "mistral:7b",
    }));

    // Per-install token (>=16 chars) — the proxy validates against the same
    // value via `verifyLocalAiBearer` in src/lib/local-ai-token.ts.
    expect(pasteStdin("ollama:default")).toMatch(/[a-f0-9]{32,}/);
  });

  it("writes auth profile with the local-ai bearer for llama.cpp", async () => {
    await configurePost(jsonRequest({
      provider: "llamacpp",
      apiKey: "gemma-q4",
    }));

    expect(pasteStdin("llamacpp:default")).toMatch(/[a-f0-9]{32,}/);
  });

  it("configures ClawBox AI as a fallback model when a stored user token is present", async () => {
    mockGetAll.mockResolvedValue({
      clawai_token: "stored-fallback-token",
    });

    await configurePost(jsonRequest({
      provider: "anthropic",
      apiKey: "sk-test",
    }));

    const commands = configSetCommands(vi.mocked(runOpenclawConfigSet), vi.mocked(runOpenclawConfigSetBatch));
    expect(commands).toContain('config set agents.defaults.model.fallbacks ["deepseek/deepseek-v4-flash"] --json');
    expect(commands.some((command) => command.includes("config set models.providers.deepseek"))).toBe(true);

    expect(pasteStdin("deepseek:default")).toContain("stored-fallback-token");
  });

  it("prefers the configured local AI model as the OpenClaw fallback", async () => {
    mockGetAll.mockResolvedValue({
      local_ai_configured: true,
      local_ai_model: "llamacpp/gemma4-e2b-it-q4_0",
    });

    await configurePost(jsonRequest({
      provider: "openai",
      apiKey: "sk-openai-key",
    }));

    const commands = configSetCommands(vi.mocked(runOpenclawConfigSet), vi.mocked(runOpenclawConfigSetBatch));
    expect(commands).toContain('config set agents.defaults.model.fallbacks ["llamacpp/gemma4-e2b-it-q4_0"] --json');
    expect(commands.some((command) => command.includes("config set models.providers.deepseek"))).toBe(false);
  });

  it("falls back to an inferred local model from openclaw config when config-store state is missing", async () => {
    mockInferConfiguredLocalModel.mockReturnValue({
      provider: "llamacpp",
      model: "llamacpp/gemma4-e2b-it-q4_0",
    });

    await configurePost(jsonRequest({
      provider: "openai",
      apiKey: "sk-openai-key",
    }));

    const commands = configSetCommands(vi.mocked(runOpenclawConfigSet), vi.mocked(runOpenclawConfigSetBatch));
    expect(commands).toContain('config set agents.defaults.model.fallbacks ["llamacpp/gemma4-e2b-it-q4_0"] --json');
  });

  it("does not use inferred local fallback when local AI is explicitly disabled", async () => {
    mockGetAll.mockResolvedValue({
      local_ai_configured: false,
    });
    mockInferConfiguredLocalModel.mockReturnValue({
      provider: "llamacpp",
      model: "llamacpp/gemma4-e2b-it-q4_0",
    });

    await configurePost(jsonRequest({
      provider: "openai",
      apiKey: "sk-openai-key",
    }));

    const commands = configSetCommands(vi.mocked(runOpenclawConfigSet), vi.mocked(runOpenclawConfigSetBatch));
    expect(commands).not.toContain('config set agents.defaults.model.fallbacks ["llamacpp/gemma4-e2b-it-q4_0"] --json');
  });

  // chat/model refuses an embedding-only Ollama model for the picker through
  // Ollama's own capability list, and this writer still took the store and
  // `inferConfiguredLocalModel` at their word — the name rule both apply
  // cannot see an embedder with no "embed" in its tag (the review of the
  // 2026-09-07 sweep batch). The probe is the REAL one here: `/api/show` is
  // answered by the fetch stub, so the wiring is what is under test.
  describe("an Ollama model that Ollama says can only embed", () => {
    function answerOllamaShow(capabilities: string[]): string[] {
      const shows: string[] = [];
      vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/api/show")) {
          shows.push(String(init?.body ?? ""));
          return { ok: true, status: 200, json: async () => ({ capabilities } as unknown) };
        }
        throw new Error("network disabled in tests");
      }));
      return shows;
    }

    it("is not written as the fallback when the openclaw config inference names it", async () => {
      mockInferConfiguredLocalModel.mockReturnValue({ provider: "ollama", model: "ollama/bge-m3" });
      const shows = answerOllamaShow(["embedding"]);

      await configurePost(jsonRequest({ provider: "openai", apiKey: "sk-openai-key" }));

      // Asked by its bare tag, the name Ollama itself knows it by.
      expect(shows).toContain(JSON.stringify({ model: "bge-m3" }));
      const commands = configSetCommands(vi.mocked(runOpenclawConfigSet), vi.mocked(runOpenclawConfigSetBatch));
      expect(commands).not.toContain('config set agents.defaults.model.fallbacks ["ollama/bge-m3"] --json');
      expect(commands).toContain("config set agents.defaults.model.fallbacks [] --json");
    });

    it("is not written as the fallback when the store names it outright", async () => {
      mockGetAll.mockResolvedValue({ local_ai_configured: true, local_ai_model: "ollama/bge-m3" });
      answerOllamaShow(["embedding"]);

      await configurePost(jsonRequest({ provider: "openai", apiKey: "sk-openai-key" }));

      const commands = configSetCommands(vi.mocked(runOpenclawConfigSet), vi.mocked(runOpenclawConfigSetBatch));
      expect(commands).not.toContain('config set agents.defaults.model.fallbacks ["ollama/bge-m3"] --json');
      expect(commands).toContain("config set agents.defaults.model.fallbacks [] --json");
    });

    it("stays the fallback when Ollama says it can chat", async () => {
      mockInferConfiguredLocalModel.mockReturnValue({ provider: "ollama", model: "ollama/qwen2.5:0.5b" });
      answerOllamaShow(["completion", "tools"]);

      await configurePost(jsonRequest({ provider: "openai", apiKey: "sk-openai-key" }));

      const commands = configSetCommands(vi.mocked(runOpenclawConfigSet), vi.mocked(runOpenclawConfigSetBatch));
      expect(commands).toContain('config set agents.defaults.model.fallbacks ["ollama/qwen2.5:0.5b"] --json');
    });
  });

  it("skips a local engine the owner switched off when picking the fallback", async () => {
    // The switch reaches the fallback slot too: a backup the gateway would
    // quietly route to when the primary fails is exactly what "switched off"
    // promises cannot happen. With nothing else to back the primary up, the
    // slot is cleared rather than left pointing at the disabled engine.
    mockGetAll.mockResolvedValue({
      local_ai_configured: true,
      local_ai_model: "llamacpp/gemma4-e2b-it-q4_0",
      ai_disabled_providers: ["llamacpp"],
    });

    await configurePost(jsonRequest({
      provider: "openai",
      apiKey: "sk-openai-key",
    }));

    const commands = configSetCommands(vi.mocked(runOpenclawConfigSet), vi.mocked(runOpenclawConfigSetBatch));
    expect(commands).not.toContain('config set agents.defaults.model.fallbacks ["llamacpp/gemma4-e2b-it-q4_0"] --json');
    expect(commands).toContain("config set agents.defaults.model.fallbacks [] --json");
  });

  it("does not fall back to ClawBox AI when the owner switched it off", async () => {
    // Same rule for the last resort: a stored token alone used to be enough
    // to make ClawBox AI the silent backup for every other provider.
    mockGetAll.mockResolvedValue({
      clawai_token: "stored-fallback-token",
      ai_disabled_providers: ["clawai"],
    });

    await configurePost(jsonRequest({
      provider: "anthropic",
      apiKey: "sk-test",
    }));

    const commands = configSetCommands(vi.mocked(runOpenclawConfigSet), vi.mocked(runOpenclawConfigSetBatch));
    expect(commands).not.toContain('config set agents.defaults.model.fallbacks ["deepseek/deepseek-v4-flash"] --json');
    expect(commands).toContain("config set agents.defaults.model.fallbacks [] --json");
  });

  // The first of the two is what stays when the core refuses the backup.
  // Without these the list was empty, or named only the primary itself, and a
  // spent limit ended the turn on `next=none` beside a provider that could answer.
  it.each([
    ["ClawBox AI is the new primary", { provider: "clawai", apiKey: "claw_token_abc" }, ["deepseek/deepseek-v4-flash"], ["deepseek/deepseek-v4-flash", "anthropic/claude-opus-4-8"]],
    ["the box has neither Local AI nor ClawBox AI", { provider: "openai", apiKey: "sk-openai-key" }, [], ["anthropic/claude-opus-4-8"]],
  ])("backs the primary up with another connected provider when %s", async (_when, save, first, list) => {
    mockReadOpenClawConfig.mockResolvedValue({
      auth: { profiles: { "anthropic:default": { provider: "anthropic", mode: "api_key" } } },
      models: { providers: { anthropic: { models: [{ id: "claude-opus-4-8", name: "Opus" }] } } },
      agents: { defaults: { model: { primary: "anthropic/claude-opus-4-8", fallbacks: [] } } },
    });

    await configurePost(jsonRequest(save));

    const commands = configSetCommands(vi.mocked(runOpenclawConfigSet), vi.mocked(runOpenclawConfigSetBatch));
    expect(commands.filter((command) => command.includes("agents.defaults.model.fallbacks")))
      .toEqual([first, list].map((models) => `config set agents.defaults.model.fallbacks ${JSON.stringify(models)} --json`));
    // The core refuses a reference to a provider whose plugin is off.
    expect(commands).toContain("config set plugins.entries.anthropic.enabled true --json");
  });

  it("turns a switched-off provider back on when the owner connects it", async () => {
    // Re-entering a key is the owner saying "use this one". Without this the
    // save would route the chat to a provider the list still shows as off.
    const { setProviderEnabled } = await import("@/lib/provider-enablement");
    mockGetAll.mockResolvedValue({ ai_disabled_providers: ["openai"] });

    await configurePost(jsonRequest({
      provider: "openai",
      apiKey: "sk-openai-key",
    }));

    expect(vi.mocked(setProviderEnabled)).toHaveBeenCalledWith("openai", true);
  });

  it("uses a stored ClawBox AI token when no new token is supplied", async () => {
    mockGetAll.mockResolvedValue({
      clawai_token: "stored-portal-token",
    });

    const res = await configurePost(jsonRequest({
      provider: "clawai",
    }));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.success).toBe(true);

    const providerCall = findConfigSet(vi.mocked(runOpenclawConfigSet), vi.mocked(runOpenclawConfigSetBatch), "models.providers.deepseek");
    const providerDef = providerCall ? JSON.parse(providerCall.value || "{}") : {};

    expect(providerDef.baseUrl).toBe("https://clawbox.com/api/ai");
    expect(providerDef.apiKey).toBe("stored-portal-token");
  });

  /**
   * The cloud voice's credential used to reach its entry only through the
   * restart that ended every save (the boot script arms the entry with the
   * portal token). A save the gateway applies live has to carry the new token
   * over itself — on the entry provably ours, and on nothing else (TASK-1535).
   */
  describe("the ClawBox AI cloud voice's credential", () => {
    const voice = (apiKey: string, stamped = true) => ({
      baseUrl: "https://clawbox.com/api/ai",
      model: "speech",
      apiKey,
      ...(stamped ? { clawboxManaged: true } : {}),
    });
    const keyWrite = (home: string) =>
      findConfigSet(vi.mocked(runOpenclawConfigSet), vi.mocked(runOpenclawConfigSetBatch), `${home}.providers.openai.apiKey`);

    it("moves the voice entry it armed to the new portal token", async () => {
      mockGetAll.mockResolvedValue({ clawai_token: "old-portal-token" });
      mockReadOpenClawConfig.mockResolvedValue({ tts: { providers: { openai: voice("old-portal-token") } } });

      const res = await configurePost(jsonRequest({ provider: "clawai", apiKey: "new-portal-token" }));

      expect(res.status).toBe(200);
      expect(keyWrite("tts")?.value).toBe("new-portal-token");
      expect(keyWrite("messages.tts")).toBeUndefined();
    });

    it("moves the pre-OpenClaw-2 home the same way", async () => {
      mockGetAll.mockResolvedValue({ clawai_token: "old-portal-token" });
      mockReadOpenClawConfig.mockResolvedValue({ messages: { tts: { providers: { openai: voice("old-portal-token") } } } });

      await configurePost(jsonRequest({ provider: "clawai", apiKey: "new-portal-token" }));

      expect(keyWrite("messages.tts")?.value).toBe("new-portal-token");
    });

    it("leaves a speech key that is not the one this box stored alone, stamp or not", async () => {
      mockGetAll.mockResolvedValue({ clawai_token: "old-portal-token" });
      mockReadOpenClawConfig.mockResolvedValue({ tts: { providers: { openai: voice("sk-owner-key") } } });

      await configurePost(jsonRequest({ provider: "clawai", apiKey: "new-portal-token" }));

      expect(keyWrite("tts")).toBeUndefined();
    });

    it("leaves an unstamped entry alone even when it holds our old token", async () => {
      mockGetAll.mockResolvedValue({ clawai_token: "old-portal-token" });
      mockReadOpenClawConfig.mockResolvedValue({ tts: { providers: { openai: voice("old-portal-token", false) } } });

      await configurePost(jsonRequest({ provider: "clawai", apiKey: "new-portal-token" }));

      expect(keyWrite("tts")).toBeUndefined();
    });

    it("writes nothing when the token did not change", async () => {
      mockGetAll.mockResolvedValue({ clawai_token: "same-portal-token" });
      mockReadOpenClawConfig.mockResolvedValue({ tts: { providers: { openai: voice("same-portal-token") } } });

      await configurePost(jsonRequest({ provider: "clawai", apiKey: "same-portal-token" }));

      expect(keyWrite("tts")).toBeUndefined();
    });
  });

  it("does not restart the gateway after a configuration it applied live", async () => {
    await configurePost(jsonRequest({
      provider: "anthropic",
      apiKey: "sk-test",
    }));

    // TASK-1535: auth.profiles, models.*, agents.defaults.model.* and
    // plugins.entries.* all hot-apply; the restart this used to pin cost every
    // save 50-60 s of dead chat.
    expect(mockRestartGateway).not.toHaveBeenCalled();
  });

  it("configures llama.cpp provider definition in openclaw", async () => {
    await configurePost(jsonRequest({
      provider: "llamacpp",
      apiKey: "gemma-q4",
    }));

    const commands = configSetCommands(vi.mocked(runOpenclawConfigSet), vi.mocked(runOpenclawConfigSetBatch));
    expect(commands.some((command) => command.includes("config set models.providers.llamacpp"))).toBe(true);
    expect(commands).toContain("config set agents.defaults.model.primary llamacpp/gemma-q4");

    const providerCall = findConfigSet(vi.mocked(runOpenclawConfigSet), vi.mocked(runOpenclawConfigSetBatch), "models.providers.llamacpp");
    const providerDef = providerCall ? JSON.parse(providerCall.value || "{}") : {};
    const modelDef = providerDef?.models?.[0] ?? {};

    expect(providerDef.baseUrl).toBe("http://127.0.0.1/setup-api/local-ai/llamacpp/v1");
    expect(modelDef.contextWindow).toBe(131072);
    expect(modelDef.maxTokens).toBe(131072);
  });

  it("configures Ollama through the local AI proxy", async () => {
    await configurePost(jsonRequest({
      provider: "ollama",
      apiKey: "llama3.2:3b",
    }));

    const providerCall = findConfigSet(vi.mocked(runOpenclawConfigSet), vi.mocked(runOpenclawConfigSetBatch), "models.providers.ollama");
    const providerDef = providerCall ? JSON.parse(providerCall.value || "{}") : {};

    expect(providerDef.baseUrl).toBe("http://127.0.0.1/setup-api/local-ai/ollama");
  });

  describe("a provider-qualified local model id (TASK-1076)", () => {
    // What OpenClaw's runtime-plan materializer (2026.9.3 and 2026.9.4) will
    // accept. It reads the primary as `<provider>` plus the rest with ONE
    // self-provider prefix stripped, re-resolves that id once an auth profile
    // is forwarded, and compares the row it gets back with it VERBATIM. Its row
    // lookup forgives a `llamacpp/` on the row id; the comparison does not, so
    // a self-prefixed row fails every turn with "Unable to rematerialize
    // llamacpp/<id> for its resolved auth profile."
    function coreRequestedModel(primary: string): { provider: string; modelId: string } {
      const slash = primary.indexOf("/");
      const provider = primary.slice(0, slash).trim().toLowerCase();
      const rest = primary.slice(slash + 1).trim();
      const modelId = rest.toLowerCase().startsWith(`${provider}/`) ? rest.slice(provider.length + 1) : rest;
      return { provider, modelId };
    }

    function writtenPrimary(): string | undefined {
      return configSetCalls(vi.mocked(runOpenclawConfigSet), vi.mocked(runOpenclawConfigSetBatch))
        .filter((call) => call.path === "agents.defaults.model.primary")
        .at(-1)?.value;
    }

    function writtenRows(provider: "llamacpp" | "ollama"): { id: string; name: string }[] {
      const call = findConfigSet(vi.mocked(runOpenclawConfigSet), vi.mocked(runOpenclawConfigSetBatch), `models.providers.${provider}`);
      return call ? JSON.parse(call.value).models : [];
    }

    function expectMaterializable(primary: string | undefined, provider: "llamacpp" | "ollama"): void {
      expect(primary).toBeDefined();
      const requested = coreRequestedModel(primary!);
      expect(requested.provider).toBe(provider);
      const rows = writtenRows(provider);
      expect(rows.map((row) => row.id)).toContain(requested.modelId);
      expect(rows.filter((row) => row.id.toLowerCase().startsWith(`${provider}/`))).toEqual([]);
    }

    it.each([
      ["model", { model: "llamacpp/gemma4-e2b-it-q4_0" }],
      ["apiKey", { apiKey: "llamacpp/gemma4-e2b-it-q4_0" }],
      ["model, prefixed twice", { model: "llamacpp/llamacpp/gemma4-e2b-it-q4_0" }],
      ["model, mixed case", { model: "LlamaCpp/gemma4-e2b-it-q4_0" }],
    ])("saves llamacpp/<id> sent in %s under the bare id", async (_slot, fields) => {
      const res = await configurePost(jsonRequest({ provider: "llamacpp", ...fields }));

      expect(res.status).toBe(200);
      const primary = writtenPrimary();
      expect(primary).toBe("llamacpp/gemma4-e2b-it-q4_0");
      expect(writtenRows("llamacpp")).toEqual([
        expect.objectContaining({ id: "gemma4-e2b-it-q4_0", name: "gemma4-e2b-it-q4_0" }),
      ]);
      expectMaterializable(primary, "llamacpp");
    });

    it("records the local model once-prefixed for the local-AI scope too", async () => {
      const res = await configurePost(jsonRequest({
        provider: "llamacpp",
        scope: "local",
        model: "llamacpp/gemma4-e2b-it-q4_0",
      }));

      expect(res.status).toBe(200);
      expect(mockSetMany).toHaveBeenCalledWith(
        expect.objectContaining({ local_ai_model: "llamacpp/gemma4-e2b-it-q4_0" }),
      );
      expectMaterializable(writtenPrimary(), "llamacpp");
    });

    it("still takes the apiKey slot over the model field", async () => {
      const res = await configurePost(jsonRequest({
        provider: "llamacpp",
        apiKey: "gemma-q4",
        model: "llamacpp/gemma4-e2b-it-q4_0",
      }));

      expect(res.status).toBe(200);
      expect(writtenPrimary()).toBe("llamacpp/gemma-q4");
      expect(writtenRows("llamacpp").map((row) => row.id)).toEqual(["gemma-q4"]);
    });

    it("falls back to the default model when the slot holds nothing but the prefix", async () => {
      const res = await configurePost(jsonRequest({ provider: "llamacpp", model: "llamacpp/" }));

      expect(res.status).toBe(200);
      expect(writtenPrimary()).toBe("llamacpp/gemma4-e2b-it-q4_0");
      expect(writtenRows("llamacpp").map((row) => row.id)).toEqual(["gemma4-e2b-it-q4_0"]);
    });

    it("asks Ollama about, and saves, the bare tag of an ollama/<tag> pick", async () => {
      // Before the fix the probe asked Ollama for `ollama/qwen3:8b` — a
      // namespace it does not have — and refused a model that was installed.
      const fetchMock = vi.fn<(url: unknown, init?: RequestInit) => Promise<Response>>(async () => new Response(
        JSON.stringify({ capabilities: ["completion"], model_info: { "qwen3.context_length": 40960 } }),
        { status: 200 },
      ));
      vi.stubGlobal("fetch", fetchMock);

      const res = await configurePost(jsonRequest({ provider: "ollama", model: "ollama/qwen3:8b" }));

      expect(res.status).toBe(200);
      const probed = fetchMock.mock.calls.map(([, init]) => String(init?.body ?? ""));
      expect(probed).toContain(JSON.stringify({ model: "qwen3:8b" }));
      expect(probed.some((body) => body.includes("ollama/qwen3"))).toBe(false);
      expect(writtenRows("ollama").map((row) => row.id)).toEqual(["qwen3:8b"]);
      expectMaterializable(writtenPrimary(), "ollama");
    });

    it("keeps an Ollama namespace that is not the provider's own prefix", async () => {
      const res = await configurePost(jsonRequest({
        provider: "ollama",
        apiKey: "hf.co/bartowski/Qwen3-8B-GGUF:Q4_K_M",
      }));

      expect(res.status).toBe(200);
      expect(writtenRows("ollama").map((row) => row.id)).toEqual(["hf.co/bartowski/Qwen3-8B-GGUF:Q4_K_M"]);
    });

    // A box that saved before the fix keeps the doubled ref in the store until
    // the owner saves local AI again — the boot migration heals only OpenClaw's
    // config — and the next cloud save used to write it back as the fallback.
    it.each([
      ["the store", () => mockGetAll.mockResolvedValue({
        local_ai_configured: true,
        local_ai_provider: "llamacpp",
        local_ai_model: "llamacpp/llamacpp/gemma4-e2b-it-q4_0",
      })],
      ["the openclaw config inference", () => mockInferConfiguredLocalModel.mockReturnValue({
        provider: "llamacpp",
        model: "llamacpp/llamacpp/gemma4-e2b-it-q4_0",
      })],
    ])("collapses a doubled local fallback read from %s", async (_source, arrange) => {
      arrange();

      await configurePost(jsonRequest({ provider: "openai", apiKey: "sk-openai-key" }));

      const fallbacks = configSetCalls(vi.mocked(runOpenclawConfigSet), vi.mocked(runOpenclawConfigSetBatch))
        .filter((call) => call.path === "agents.defaults.model.fallbacks")
        .map((call) => call.value);
      expect(fallbacks).toEqual([JSON.stringify(["llamacpp/gemma4-e2b-it-q4_0"])]);
    });

    it("skips a stored local model that is nothing but prefixes for the inferred one", async () => {
      mockGetAll.mockResolvedValue({ local_ai_configured: true, local_ai_model: "llamacpp/llamacpp/" });
      mockInferConfiguredLocalModel.mockReturnValue({ provider: "llamacpp", model: "llamacpp/gemma4-e2b-it-q4_0" });

      await configurePost(jsonRequest({ provider: "openai", apiKey: "sk-openai-key" }));

      const commands = configSetCommands(vi.mocked(runOpenclawConfigSet), vi.mocked(runOpenclawConfigSetBatch));
      expect(commands).toContain('config set agents.defaults.model.fallbacks ["llamacpp/gemma4-e2b-it-q4_0"] --json');
      expect(commands.some((command) => command.includes("llamacpp/llamacpp"))).toBe(false);
    });
  });

  it("configures openrouter provider definition in openclaw", async () => {
    // OpenClaw has no built-in OpenRouter adapter, so without an explicit
    // models.providers.openrouter entry the runtime short-circuits every
    // chat turn to `usage: 0/0/0` and the UI appears dead. Regression test
    // for that silent-failure bug.
    const res = await configurePost(jsonRequest({
      provider: "openrouter",
      apiKey: "sk-or-v1-test",
    }));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.success).toBe(true);

    const commands = configSetCommands(vi.mocked(runOpenclawConfigSet), vi.mocked(runOpenclawConfigSetBatch));
    expect(commands.some((command) => command.includes("config set models.providers.openrouter"))).toBe(true);
    expect(commands).toContain("config set agents.defaults.model.primary openrouter/anthropic/claude-haiku-4.5");

    const providerCall = findConfigSet(vi.mocked(runOpenclawConfigSet), vi.mocked(runOpenclawConfigSetBatch), "models.providers.openrouter");
    const providerDef = providerCall ? JSON.parse(providerCall.value || "{}") : {};

    expect(providerDef.baseUrl).toBe("https://openrouter.ai/api/v1");
    expect(providerDef.api).toBe("openai-completions");
    // The seed includes the user's default + the small static fallback
    // list. Mid-conversation switches to slugs outside this seed are
    // handled by the chat-header dropdown (chat/model/route.ts), which
    // auto-extends models.providers.openrouter.models on demand. Don't
    // assert a specific count — the static fallback is intentionally
    // tiny and may shrink further as upstream renames bite us.
    const modelIds = providerDef.models?.map((m: { id: string }) => m.id) ?? [];
    expect(modelIds).toContain("anthropic/claude-haiku-4.5");
    expect(modelIds.length).toBeGreaterThanOrEqual(1);

    // The real key must be inlined on the provider, not the old "openrouter-ref"
    // placeholder: OpenClaw 2026.6.8 sends models.providers.*.apiKey verbatim, so
    // the placeholder went out as the bearer and OpenRouter 401'd.
    expect(providerDef.apiKey).toBe("sk-or-v1-test");

    // ...and the managed auth profile uses api_key (not the legacy token mode
    // that 6.8 no longer turns into an Authorization header).
    const paste = pasteCallFor("openrouter:default");
    expect(paste?.[0]).toEqual(expect.arrayContaining(["--provider", "openrouter"]));
    expect(pasteStdin("openrouter:default")).toContain("sk-or-v1-test");
  });

  it("honors an openrouter model picked by the user", async () => {
    const res = await configurePost(jsonRequest({
      provider: "openrouter",
      apiKey: "sk-or-v1-test",
      model: "mistralai/mistral-large",
    }));

    expect(res.status).toBe(200);

    const commands = configSetCommands(vi.mocked(runOpenclawConfigSet), vi.mocked(runOpenclawConfigSetBatch));
    expect(commands).toContain("config set agents.defaults.model.primary openrouter/mistralai/mistral-large");
  });

  it("rejects an invalid openrouter model slug", async () => {
    const res = await configurePost(jsonRequest({
      provider: "openrouter",
      apiKey: "sk-or-v1-test",
      model: "not-a-valid-slug",
    }));
    const body = await res.json();

    expect(res.status).toBe(400);
    expect(body.error).toMatch(/Invalid OpenRouter model ID/);
  });

  it("configures google as an openai-compat provider with the key inline", async () => {
    // OpenClaw's native google plugin fails auth at call time on 2026.6.8, so
    // ClawBox routes google through Google's OpenAI-compatible endpoint with the
    // key inline (the proven openai-completions path) rather than the plugin.
    const res = await configurePost(jsonRequest({
      provider: "google",
      apiKey: "AIzaTestKey123",
    }));
    expect(res.status).toBe(200);

    const commands = configSetCommands(vi.mocked(runOpenclawConfigSet), vi.mocked(runOpenclawConfigSetBatch));
    expect(commands.some((command) => command.includes("config set models.providers.google"))).toBe(true);
    expect(commands).toContain("config set agents.defaults.model.primary google/gemini-2.5-flash");

    const providerCall = findConfigSet(vi.mocked(runOpenclawConfigSet), vi.mocked(runOpenclawConfigSetBatch), "models.providers.google");
    const providerDef = providerCall ? JSON.parse(providerCall.value || "{}") : {};
    expect(providerDef.baseUrl).toBe("https://generativelanguage.googleapis.com/v1beta/openai");
    expect(providerDef.api).toBe("openai-completions");
    // Real key inlined (the fix) — not delegated to the native plugin.
    expect(providerDef.apiKey).toBe("AIzaTestKey123");
    const modelIds = providerDef.models?.map((m: { id: string }) => m.id) ?? [];
    expect(modelIds).toContain("gemini-2.5-flash");
    expect(modelIds).toContain("gemini-3.5-flash");
    expect(modelIds).toContain("gemini-3.1-flash-lite");

    // ...and the managed auth profile is api_key with the inline key.
    expect(pasteStdin("google:default")).toContain("AIzaTestKey123");
  });

  // xAI (Grok) is the one API-key cloud provider besides OpenAI that is NOT
  // routed through an openai-compat override: the core bundles an `xai` plugin
  // (enabled by default, `openai-responses` on api.x.ai), which reads the key
  // from the agent auth store `models auth paste-api-key` writes. An override
  // would pin it to openai-completions with the key frozen inline and shadow
  // the plugin's own catalogue. The key below is an obvious fake.
  it("configures xai through the bundled plugin: key pasted, no provider override", async () => {
    const res = await configurePost(jsonRequest({
      provider: "xai",
      apiKey: "xai-test-key-not-real",
    }));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.success).toBe(true);

    const commands = configSetCommands(vi.mocked(runOpenclawConfigSet), vi.mocked(runOpenclawConfigSetBatch));
    expect(commands).toContain("config set agents.defaults.model.primary xai/grok-4.7");
    expect(commands).toContain('config set auth.profiles.xai:default {"provider":"xai","mode":"api_key"} --json');
    // No `models.providers.xai` at all — routing is the plugin's.
    expect(commands.some((command) => command.includes("models.providers.xai"))).toBe(false);
    expect(findConfigSet(vi.mocked(runOpenclawConfigSet), vi.mocked(runOpenclawConfigSetBatch), "models.providers.xai")).toBeUndefined();

    // The credential rides stdin into the CLI's own store, under the provider
    // id the plugin registers.
    const paste = pasteCallFor("xai:default");
    expect(paste?.[0]).toEqual(expect.arrayContaining(["--provider", "xai"]));
    expect(pasteStdin("xai:default")).toContain("xai-test-key-not-real");
    // ...and never appears in a config write.
    expect(commands.some((command) => command.includes("xai-test-key-not-real"))).toBe(false);

    expect(mockSetMany).toHaveBeenCalledWith(expect.objectContaining({
      ai_model_configured: true,
      ai_model_provider: "xai",
    }));
    // Applied live: the bundled plugin reads the pasted key once the gateway
    // refreshes its auth state, no restart (TASK-1535).
    expect(mockRestartGateway).not.toHaveBeenCalled();
  });

  it("honors an xai model picked by the user", async () => {
    const res = await configurePost(jsonRequest({
      provider: "xai",
      apiKey: "xai-test-key-not-real",
      model: "grok-4.5",
    }));

    expect(res.status).toBe(200);

    const commands = configSetCommands(vi.mocked(runOpenclawConfigSet), vi.mocked(runOpenclawConfigSetBatch));
    expect(commands).toContain("config set agents.defaults.model.primary xai/grok-4.5");
  });

  it("rejects a malformed xai model id before any write", async () => {
    const res = await configurePost(jsonRequest({
      provider: "xai",
      apiKey: "xai-test-key-not-real",
      model: "x-ai/grok 4",
    }));
    const body = await res.json();

    expect(res.status).toBe(400);
    expect(body.error).toMatch(/Invalid xai model ID/);
    expect(pasteCallFor("xai:default")).toBeUndefined();
  });

  it("refuses a ClawBox AI key pasted into the xai provider", async () => {
    const res = await configurePost(jsonRequest({
      provider: "xai",
      apiKey: "claw_not-a-real-token",
    }));

    expect(res.status).toBe(400);
    expect(pasteCallFor("xai:default")).toBeUndefined();
  });

  // The xAI SIGN-IN (SuperGrok / X Premium). The credential never reaches this
  // route: the core's xai plugin stored it during `openclaw models auth login`,
  // which /setup-api/ai-models/xai-login drives. This save is everything after
  // the credential write — and it proves the sign-in is in the store first.
  describe("the xAI sign-in", () => {
    const storeAnswer = (profiles: { id: string; type: string }[]) => {
      vi.mocked(readGatewayProviderAuth).mockImplementation((provider: string) => (provider === "xai"
        ? {
          kind: "present",
          profiles: profiles.map((row) => ({ profileId: row.id, type: row.type, fingerprint: null, refreshFingerprint: null, expires: null, fenced: false, fence: null })),
          order: null,
          failures: {},
        }
        : { kind: "no-store" }));
    };
    afterEach(() => {
      vi.mocked(readGatewayProviderAuth).mockImplementation(() => ({ kind: "no-store" }));
    });

    it("finishes a sign-in the store holds: oauth profile metadata, primary, applied live — and no paste", async () => {
      storeAnswer([{ id: "xai:default", type: "oauth" }]);

      const res = await configurePost(jsonRequest({ provider: "xai", authMode: "subscription" }));
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body.success).toBe(true);

      // The store was asked, read directly.
      expect(vi.mocked(readGatewayProviderAuth)).toHaveBeenCalledWith("xai");
      // Nothing was pasted and no legacy OAuth file was written: there is no
      // credential in this request to store.
      expect(pasteCallFor("xai:default")).toBeUndefined();

      const commands = configSetCommands(vi.mocked(runOpenclawConfigSet), vi.mocked(runOpenclawConfigSetBatch));
      expect(commands).toContain('config set auth.profiles.xai:default {"provider":"xai","mode":"oauth"} --json');
      expect(commands).toContain("config set agents.defaults.model.primary xai/grok-4.7");
      expect(commands.some((command) => command.includes("models.providers.xai"))).toBe(false);
      expect(mockSetMany).toHaveBeenCalledWith(expect.objectContaining({
        ai_model_configured: true,
        ai_model_provider: "xai",
      }));
      // The xAI sign-in is not migrated by `doctor --fix` (the core wrote it to
      // its own store), so nothing stops the gateway and nothing restarts it.
      expect(mockRestartGateway).not.toHaveBeenCalled();
    });

    it("writes the model the owner picked", async () => {
      storeAnswer([{ id: "xai:default", type: "oauth" }]);

      const res = await configurePost(jsonRequest({ provider: "xai", authMode: "subscription", model: "grok-4.5" }));

      expect(res.status).toBe(200);
      const commands = configSetCommands(vi.mocked(runOpenclawConfigSet), vi.mocked(runOpenclawConfigSetBatch));
      expect(commands).toContain("config set agents.defaults.model.primary xai/grok-4.5");
    });

    it("refuses, before any write, when the store answers and holds no xAI sign-in", async () => {
      // An API key at the id is not a sign-in: the login did not land.
      storeAnswer([{ id: "xai:default", type: "api_key" }]);

      const res = await configurePost(jsonRequest({ provider: "xai", authMode: "subscription" }));
      const body = await res.json();

      expect(res.status).toBe(409);
      expect(body.code).toBe("xai_sign_in_missing");
      const commands = configSetCommands(vi.mocked(runOpenclawConfigSet), vi.mocked(runOpenclawConfigSetBatch));
      expect(commands.some((command) => command.includes("agents.defaults.model.primary"))).toBe(false);
      expect(mockRestartGateway).not.toHaveBeenCalled();
    });

    it("saves anyway when the store cannot be read — unknown is not a refusal", async () => {
      vi.mocked(readGatewayProviderAuth).mockImplementation((provider: string) => (provider === "xai" ? { kind: "unreadable" } : { kind: "no-store" }));

      const res = await configurePost(jsonRequest({ provider: "xai", authMode: "subscription" }));

      expect(res.status).toBe(200);
    });

    it("lets an API key replace the sign-in: no guard read, the paste goes ahead", async () => {
      // Both modes live at `xai:default`, and picking the API Key tab is the
      // owner switching. The guard that protects a Claude sign-in would make
      // that switch impossible from the UI, so xAI does not ask it.
      storeAnswer([{ id: "xai:default", type: "oauth" }]);
      vi.mocked(readGatewayAuthProfile).mockClear();
      const res = await configurePost(jsonRequest({ provider: "xai", apiKey: "xai-test-key-not-real" }));

      expect(res.status).toBe(200);
      // No sign-in guard read for xAI (the store reader), and the paste goes ahead.
      expect(vi.mocked(readGatewayAuthProfile)).not.toHaveBeenCalledWith("xai:default");
      expect(pasteStdin("xai:default")).toContain("xai-test-key-not-real");
      const commands = configSetCommands(vi.mocked(runOpenclawConfigSet), vi.mocked(runOpenclawConfigSetBatch));
      expect(commands).toContain('config set auth.profiles.xai:default {"provider":"xai","mode":"api_key"} --json');
    });

    it("still requires a key for an xai API-key save", async () => {
      const res = await configurePost(jsonRequest({ provider: "xai" }));

      expect(res.status).toBe(400);
    });
  });

  it("configures anthropic as an openai-compat provider with the key inline", async () => {
    // Native anthropic plugin reads a per-agent sqlite auth store ClawBox
    // doesn't populate ("No API key found" at call time), so route it through
    // Anthropic's OpenAI-compatible endpoint with the key inline.
    const res = await configurePost(jsonRequest({
      provider: "anthropic",
      apiKey: "sk-ant-test123",
    }));
    expect(res.status).toBe(200);

    const commands = configSetCommands(vi.mocked(runOpenclawConfigSet), vi.mocked(runOpenclawConfigSetBatch));
    expect(commands.some((command) => command.includes("config set models.providers.anthropic"))).toBe(true);
    expect(commands).toContain("config set agents.defaults.model.primary anthropic/claude-opus-5-6");

    const providerCall = findConfigSet(vi.mocked(runOpenclawConfigSet), vi.mocked(runOpenclawConfigSetBatch), "models.providers.anthropic");
    const providerDef = providerCall ? JSON.parse(providerCall.value || "{}") : {};
    expect(providerDef.baseUrl).toBe("https://api.anthropic.com/v1");
    expect(providerDef.api).toBe("openai-completions");
    expect(providerDef.apiKey).toBe("sk-ant-test123");
    const modelIds = providerDef.models?.map((m: { id: string }) => m.id) ?? [];
    expect(modelIds).toContain("claude-sonnet-5");

    expect(pasteStdin("anthropic:default")).toContain("sk-ant-test123");
  });

  // The 2026-12-22 move of the Anthropic default to Opus 5.6 is the answer to
  // "no model was named" only: a box whose owner picked Opus 5.5 keeps it, and
  // nothing rewrites the stored pick.
  it("keeps an explicit Opus 5.5 pick, and lands a save that names no model on Opus 5.6", async () => {
    mockGetAll.mockResolvedValue({ ai_model_explicit_picks: { anthropic: "anthropic/claude-opus-5-5" } });
    mockReadOpenClawConfig.mockResolvedValue({
      agents: { defaults: { model: { primary: "anthropic/claude-opus-5-5" } } },
    } as never);
    const primaries = () => configSetCommands(vi.mocked(runOpenclawConfigSet), vi.mocked(runOpenclawConfigSetBatch))
      .filter((command) => command.startsWith("config set agents.defaults.model.primary "));

    const picked = await configurePost(jsonRequest({ provider: "anthropic", apiKey: "sk-ant-test123", model: "claude-opus-5-5" }));
    expect(picked.status).toBe(200);
    expect(primaries()).toEqual(["config set agents.defaults.model.primary anthropic/claude-opus-5-5"]);
    expect(mockSetMany).toHaveBeenCalledWith(expect.objectContaining({
      ai_model_explicit_picks: { anthropic: "anthropic/claude-opus-5-5" },
    }));

    // A box with no pick and no Anthropic primary: the "no model named" half.
    mockGetAll.mockResolvedValue({});
    mockReadOpenClawConfig.mockResolvedValue({
      agents: { defaults: { model: { primary: "deepseek/deepseek-v4-flash" } } },
    } as never);
    vi.mocked(runOpenclawConfigSet).mockClear();
    vi.mocked(runOpenclawConfigSetBatch).mockClear();
    mockSetMany.mockClear();
    const unnamed = await configurePost(jsonRequest({ provider: "anthropic", apiKey: "sk-ant-test123" }));
    expect(unnamed.status).toBe(200);
    expect(primaries()).toEqual(["config set agents.defaults.model.primary anthropic/claude-opus-5-6"]);
    expect(mockSetMany).not.toHaveBeenCalledWith(expect.objectContaining({ ai_model_explicit_picks: expect.anything() }));
  });

  // ------------------------------------------------------------------
  // Gap A1 — a Claude Pro/Max subscription 429'd on EVERY turn on the
  // OpenClaw edition while the same sign-in worked on Hermes.
  //
  // Not a rate limit. `writeOpenAICompatProvider` is an API-key construction:
  // it pins the provider to `api: "openai-completions"` and inlines the
  // credential, so turns leave as `POST /v1/chat/completions` with a bearer
  // token and none of the provider-native headers. Proven on a device against
  // ONE token inside ONE minute: `/v1/chat/completions` -> 429;
  // `/v1/messages` with `anthropic-beta: oauth-2025-04-20` -> 200 and a real
  // completion; `/v1/messages` without that header -> 429. The override was
  // the whole difference, and it was written for subscription sign-ins because
  // the branch never looked at `authMode`.
  //
  // The credential here is a placeholder string, never a real token — this
  // repository is public.
  const ANTHROPIC_OAUTH_ACCESS = "anthropic-oauth-access-token-placeholder";

  it("does not write the openai-compat override for a Claude subscription sign-in", async () => {
    const res = await configurePost(jsonRequest({
      provider: "anthropic",
      apiKey: ANTHROPIC_OAUTH_ACCESS,
      authMode: "subscription",
      refreshToken: "refresh-token",
      expiresIn: 3600,
    }));
    expect(res.status).toBe(200);

    // The override is what forces the openai-completions transport. Absent, the
    // native anthropic plugin owns routing and sends /v1/messages with the
    // oauth beta header.
    const commands = configSetCommands(vi.mocked(runOpenclawConfigSet), vi.mocked(runOpenclawConfigSetBatch));
    expect(commands.some((command) => command.includes("config set models.providers.anthropic"))).toBe(false);

    // ...and the rest of the save is unchanged: the subscription still becomes
    // the primary, in merge mode, with an oauth auth profile.
    expect(commands).toContain("config set agents.defaults.model.primary anthropic/claude-opus-5-6");
    expect(commands).toContain("config set models.mode merge");

    const writtenContent = JSON.parse(mockFs.writeFile.mock.calls.at(-1)?.[1] as string);
    expect(writtenContent.profiles["anthropic:default"]).toEqual(
      expect.objectContaining({ type: "oauth", provider: "anthropic", access: ANTHROPIC_OAUTH_ACCESS }),
    );
  });

  it("removes a stale openai-compat override when a device switches from API key to subscription", async () => {
    // The migration half. Boxes in the field are already in the broken state:
    // they were set up with an `sk-ant-api03-…` key, which wrote the override,
    // and then the owner signed in with their subscription. Nothing in this
    // route ever deleted a provider entry, so the old override outlived the key
    // that justified it and kept poisoning the transport. Not writing a NEW one
    // does not repair those devices; only removing the old one does.
    mockReadOpenClawConfigStrict.mockResolvedValue({
      models: {
        providers: {
          anthropic: {
            baseUrl: "https://api.anthropic.com/v1",
            api: "openai-completions",
            apiKey: "previously-configured-api-key",
          },
        },
      },
    });

    const res = await configurePost(jsonRequest({
      provider: "anthropic",
      apiKey: ANTHROPIC_OAUTH_ACCESS,
      authMode: "subscription",
      refreshToken: "refresh-token",
      expiresIn: 3600,
    }));
    expect(res.status).toBe(200);

    expect(vi.mocked(runOpenclawConfigUnset)).toHaveBeenCalledWith(
      "models.providers.anthropic",
      expect.anything(),
    );

    const commands = configSetCommands(vi.mocked(runOpenclawConfigSet), vi.mocked(runOpenclawConfigSetBatch));
    expect(commands.some((command) => command.includes("config set models.providers.anthropic"))).toBe(false);
  });

  it("leaves the openai-compat override alone for an anthropic API key", async () => {
    // The guard is on `authMode`, not on the provider: an API key still needs
    // the override, because the native plugin reads a sqlite auth store ClawBox
    // does not populate and 401s at call time.
    mockReadOpenClawConfig.mockResolvedValue({
      models: { providers: { anthropic: { api: "openai-completions", apiKey: "old-key" } } },
    });

    const res = await configurePost(jsonRequest({
      provider: "anthropic",
      apiKey: "sk-ant-test123",
    }));
    expect(res.status).toBe(200);

    expect(vi.mocked(runOpenclawConfigUnset)).not.toHaveBeenCalled();
    const providerCall = findConfigSet(vi.mocked(runOpenclawConfigSet), vi.mocked(runOpenclawConfigSetBatch), "models.providers.anthropic");
    expect(JSON.parse(providerCall?.value || "{}").api).toBe("openai-completions");
  });

  it("keeps the openai-compat override for a provider with no native subscription route", async () => {
    // The sibling question, answered with evidence rather than symmetry.
    // `writeOpenAICompatProvider` has three call sites — openrouter, google,
    // anthropic — but only anthropic earns the native path here.
    //
    // OpenRouter has no OAuth flow at all (absent from OAUTH_PROVIDERS), so a
    // subscription save for it cannot arrive from the wizard. Google DOES have
    // one (Gemini Code Assist), and it reaches the same helper — but nothing
    // gives google a native route to fall back on: setProviderPlugins toggles
    // the anthropic plugin and no other, and the google branch records that
    // the native google plugin's auth fails at call time. Taking google's
    // override away on the strength of anthropic's proof would be this very
    // bug pointed the other way, so google keeps the transport it has until
    // someone proves the native route on a device.
    for (const provider of ["google", "openrouter"] as const) {
      vi.clearAllMocks();
      mockFs.readFile.mockResolvedValue(JSON.stringify({ version: 1, profiles: {} }));
      mockGetAll.mockResolvedValue({});
      mockReadOpenClawConfig.mockResolvedValue({});
      mockReadOpenClawConfigStrict.mockResolvedValue({});
      mockParseFullyQualifiedModel.mockImplementation(parseFullyQualifiedModelImpl);
      mockApplyModelOverrideToAllAgentSessions.mockResolvedValue({ filesUpdated: 0, sessionsUpdated: 0, sessionsSkipped: 0 });

      const res = await configurePost(jsonRequest({
        provider,
        apiKey: `${provider}-oauth-access-token-placeholder`,
        authMode: "subscription",
      }));
      expect(res.status, provider).toBe(200);

      const providerCall = findConfigSet(
        vi.mocked(runOpenclawConfigSet),
        vi.mocked(runOpenclawConfigSetBatch),
        `models.providers.${provider}`,
      );
      expect(providerCall, provider).toBeTruthy();
      expect(JSON.parse(providerCall?.value || "{}").api, provider).toBe("openai-completions");
      // ...and nothing is unset, because there is no native route to hand over to.
      expect(vi.mocked(runOpenclawConfigUnset), provider).not.toHaveBeenCalled();
    }
  });

  it("fails the subscription save when the config cannot be read", async () => {
    // The removal decides to do NOTHING when it sees no override, and the
    // ordinary readConfig answers `{}` to an unreadable file exactly as it does
    // to a clean one. Reading through that would let an EACCES or a
    // half-written config skip the repair, report 200, and leave the poisoned
    // override on disk — the precise failure this fix exists to remove. So an
    // unreadable config has to be loud.
    mockReadOpenClawConfigStrict.mockRejectedValue(
      Object.assign(new Error("EACCES: permission denied, open '/home/clawbox/.openclaw/openclaw.json'"), {
        code: "EACCES",
      }),
    );

    const res = await configurePost(jsonRequest({
      provider: "anthropic",
      apiKey: ANTHROPIC_OAUTH_ACCESS,
      authMode: "subscription",
      refreshToken: "refresh-token",
      expiresIn: 3600,
    }));
    expect(res.status).not.toBe(200);
  });

  it("seeds a user-picked non-curated model into the provider entry", async () => {
    // claude-opus-4-8 is newer than ANTHROPIC_MODELS — the helper must still
    // seed the user's pick (via defaultModel) so the gateway can resolve it.
    const res = await configurePost(jsonRequest({
      provider: "anthropic",
      apiKey: "sk-ant-test123",
      model: "claude-opus-4-8",
    }));
    expect(res.status).toBe(200);

    const providerCall = findConfigSet(vi.mocked(runOpenclawConfigSet), vi.mocked(runOpenclawConfigSetBatch), "models.providers.anthropic");
    const providerDef = providerCall ? JSON.parse(providerCall.value || "{}") : {};
    const modelIds = providerDef.models?.map((m: { id: string }) => m.id) ?? [];
    expect(modelIds).toContain("claude-opus-4-8");

    const commands = configSetCommands(vi.mocked(runOpenclawConfigSet), vi.mocked(runOpenclawConfigSetBatch));
    expect(commands).toContain("config set agents.defaults.model.primary anthropic/claude-opus-4-8");
  });

  // SEC-12: server-side OAuth token handoff. On the handoff path the browser
  // posts no provider tokens — configure reads them from the 0600 file that
  // device-poll wrote, consumes it, and proceeds as if they were in the body.
  it("reads OAuth tokens from the server-side handoff file and consumes it", async () => {
    mockFs.readFile.mockImplementation(async (file) =>
      String(file).endsWith("oauth-device-tokens.json")
        ? JSON.stringify({
            provider: "openai",
            access_token: "access.token.jwt",
            id_token: "id.token.jwt",
            refresh_token: "refresh-token",
            expires_in: 3600,
            createdAt: Date.now(),
          })
        : JSON.stringify({ version: 1, profiles: {} }),
    );

    const res = await configurePost(jsonRequest({
      provider: "openai",
      authMode: "subscription",
      oauthHandoff: true,
    }));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
    // The handoff file is deleted after read so tokens don't linger on disk.
    expect(mockFs.unlink).toHaveBeenCalledWith(
      expect.stringContaining("oauth-device-tokens.json"),
    );
    // The access token from the file lands in the oauth auth profile.
    const written = JSON.parse(mockFs.writeFile.mock.calls.at(-1)?.[1] as string);
    expect(written.profiles["openai:chatgpt"].access).toBe("access.token.jwt");
    expect(written.profiles["openai:chatgpt"].id).toBe("id.token.jwt");
  });

  it("clears EVERY agent's codex-home mirror on a ChatGPT sign-in, not just ~/.codex", async () => {
    // The sync timer refuses to overwrite a `<agentDir>/codex-home/auth.json`
    // whose refresh token core does not have — overwriting a live app-server
    // rotation with core's spent copy is what burnt the token family in #278.
    // On a 2026.8 box core's store can no longer be written from that script
    // (the per-agent table holds zero profiles after `doctor --fix`), so the
    // file never leaves that state: it keeps the PREVIOUS account's token for
    // the life of the box and the timer warns about it every ten minutes.
    //
    // A sign-in is the one moment the account genuinely changes, so it is the
    // only place the divergence can be settled. Clearing both mirrors here lets
    // the restart below regenerate them from the fresh profile.
    mockFs.readdir.mockResolvedValue(["main", "support"] as unknown as never);
    mockFs.readFile.mockImplementation(async (file) =>
      String(file).endsWith("oauth-device-tokens.json")
        ? JSON.stringify({
            provider: "openai",
            access_token: "access.token.jwt",
            id_token: "id.token.jwt",
            refresh_token: "refresh-token",
            expires_in: 3600,
            createdAt: Date.now(),
          })
        : JSON.stringify({ version: 1, profiles: {} }),
    );

    const res = await configurePost(jsonRequest({
      provider: "openai",
      authMode: "subscription",
      oauthHandoff: true,
    }));
    expect(res.status).toBe(200);

    const removed = mockFs.rm.mock.calls.map((call) => String(call[0]));
    expect(removed.some((file) => file.endsWith("/.codex/auth.json"))).toBe(true);
    expect(removed.some((file) => file.endsWith("/agents/main/agent/codex-home/auth.json"))).toBe(true);
    expect(removed.some((file) => file.endsWith("/agents/support/agent/codex-home/auth.json"))).toBe(true);
  });

  it("binds the handoff tokens to the provider recorded in the file, not the body", async () => {
    // The file says openai (→ the ChatGPT profile); the body claims google. The
    // tokens were minted for openai, so the file's provider must win — binding
    // them under google:default would be wrong.
    mockFs.readFile.mockImplementation(async (file) =>
      String(file).endsWith("oauth-device-tokens.json")
        ? JSON.stringify({
            provider: "openai",
            access_token: "access.token.jwt",
            id_token: "id.token.jwt",
            refresh_token: "refresh-token",
            expires_in: 3600,
            createdAt: Date.now(),
          })
        : JSON.stringify({ version: 1, profiles: {} }),
    );

    const res = await configurePost(jsonRequest({
      provider: "google",
      authMode: "subscription",
      oauthHandoff: true,
    }));

    expect(res.status).toBe(200);
    // Profile is openai:chatgpt (openai subscription), NOT google:default.
    const written = JSON.parse(mockFs.writeFile.mock.calls.at(-1)?.[1] as string);
    expect(written.profiles["openai:chatgpt"]).toBeDefined();
    expect(written.profiles["google:default"]).toBeUndefined();

    const commands = configSetCommands(vi.mocked(runOpenclawConfigSet), vi.mocked(runOpenclawConfigSetBatch));
    expect(commands.some((c) => c.startsWith("config set agents.defaults.model.primary openai/"))).toBe(true);
  });

  it("keeps the handoff file for a retry when the gateway restart fails", async () => {
    mockRestartGateway.mockRejectedValue(new Error("gateway down"));
    mockFs.readFile.mockImplementation(async (file) =>
      String(file).endsWith("oauth-device-tokens.json")
        ? JSON.stringify({
            provider: "openai",
            access_token: "access.token.jwt",
            id_token: "id.token.jwt",
            createdAt: Date.now(),
          })
        : JSON.stringify({ version: 1, profiles: {} }),
    );

    const res = await configurePost(jsonRequest({
      provider: "openai",
      authMode: "subscription",
      oauthHandoff: true,
    }));

    // A transient 5xx must NOT consume the tokens — the client can retry within
    // the TTL rather than being forced through a full re-auth.
    expect(res.status).toBe(502);
    expect(mockFs.unlink).not.toHaveBeenCalled();
  });

  it("returns 400 when the handoff file is missing on the subscription handoff path", async () => {
    mockFs.readFile.mockImplementation(async (file) => {
      if (String(file).endsWith("oauth-device-tokens.json")) {
        throw new Error("ENOENT");
      }
      return JSON.stringify({ version: 1, profiles: {} });
    });

    const res = await configurePost(jsonRequest({
      provider: "openai",
      authMode: "subscription",
      oauthHandoff: true,
    }));
    const body = await res.json();

    expect(res.status).toBe(400);
    expect(body.error).toContain("No pending OAuth tokens");
  });

  it("returns 400 when the handoff tokens are expired", async () => {
    mockFs.readFile.mockImplementation(async (file) =>
      String(file).endsWith("oauth-device-tokens.json")
        ? JSON.stringify({
            provider: "openai",
            access_token: "access.token.jwt",
            id_token: "id.token.jwt",
            createdAt: Date.now() - 20 * 60 * 1000, // 20 min ago > 15 min TTL
          })
        : JSON.stringify({ version: 1, profiles: {} }),
    );

    const res = await configurePost(jsonRequest({
      provider: "openai",
      authMode: "subscription",
      oauthHandoff: true,
    }));
    const body = await res.json();

    expect(res.status).toBe(400);
    expect(body.error).toContain("expired");
  });

  it("rejects and removes a handoff file whose contents cannot be parsed", async () => {
    // A retry cannot fix this file, so leaving it would make every later
    // attempt fail on the same content.
    mockFs.readFile.mockImplementation(async (file) =>
      String(file).endsWith("oauth-device-tokens.json")
        ? "{not json"
        : JSON.stringify({ version: 1, profiles: {} }),
    );

    const res = await configurePost(jsonRequest({
      provider: "openai",
      authMode: "subscription",
      oauthHandoff: true,
    }));

    expect(res.status).toBe(400);
    expect(mockFs.unlink).toHaveBeenCalledWith(
      expect.stringContaining("oauth-device-tokens.json"),
    );
  });

  // Written as raw documents rather than through JSON.stringify: it serialises
  // NaN and Infinity as `null`, which would quietly turn the non-finite case
  // into the missing-createdAt case already covered below. `1e999` parses to
  // Infinity, which is what the route's Number.isFinite check is there for.
  const handoffDoc = (fields: string) =>
    `{"provider":"openai","access_token":"access.token.jwt","id_token":"id.token.jwt",${fields}}`;

  it.each([
    ["a non-numeric createdAt", handoffDoc(`"createdAt":"not-a-timestamp"`)],
    ["a non-finite createdAt", handoffDoc(`"createdAt":1e999`)],
    ["a createdAt in the future", handoffDoc(`"createdAt":${Date.now() + 60 * 60 * 1000}`)],
    // A field of the wrong shape means the file is not one this device wrote.
    ["a non-string access_token", `{"provider":"openai","access_token":{},"createdAt":${Date.now()}}`],
    ["a non-string provider", `{"provider":{},"access_token":"a.b.c","createdAt":${Date.now()}}`],
    // Trims to nothing where it is used, so it is as unusable as a missing one.
    ["a blank access_token", `{"provider":"openai","access_token":"   ","createdAt":${Date.now()}}`],
  ])("rejects and removes a handoff file with %s", async (_label, doc) => {
    // None of these yields something the route can use, and a bare
    // `now - createdAt > TTL` truthiness test passes for every one of them.
    mockFs.readFile.mockImplementation(async (file) =>
      String(file).endsWith("oauth-device-tokens.json")
        ? doc
        : JSON.stringify({ version: 1, profiles: {} }),
    );

    const res = await configurePost(jsonRequest({
      provider: "openai",
      authMode: "subscription",
      oauthHandoff: true,
    }));
    const body = await res.json();

    expect(res.status).toBe(400);
    expect(body.error).toContain("expired");
    expect(mockFs.unlink).toHaveBeenCalledWith(
      expect.stringContaining("oauth-device-tokens.json"),
    );
  });

  it("rejects and removes a handoff file that carries no createdAt", async () => {
    // Without a timestamp the file's age is unknown, so it cannot be shown to
    // be inside the TTL — it is refused like an expired one, and removed rather
    // than left on disk for the next request to find.
    mockFs.readFile.mockImplementation(async (file) =>
      String(file).endsWith("oauth-device-tokens.json")
        ? JSON.stringify({
            provider: "openai",
            access_token: "access.token.jwt",
            id_token: "id.token.jwt",
          })
        : JSON.stringify({ version: 1, profiles: {} }),
    );

    const res = await configurePost(jsonRequest({
      provider: "openai",
      authMode: "subscription",
      oauthHandoff: true,
    }));
    const body = await res.json();

    expect(res.status).toBe(400);
    expect(body.error).toContain("expired");
    expect(mockFs.unlink).toHaveBeenCalledWith(
      expect.stringContaining("oauth-device-tokens.json"),
    );
  });

  // ---------------------------------------------------------------------
  // TASK-3422 — one Claude sign-in for the whole box. A sign-in made for the
  // chat lands in the box's Anthropic account list, the ONE holder of its
  // tokens, and the chat reaches it through the list; the Coding Agent uses
  // the same account with no second sign-in.
  describe("a Claude sign-in for the chat, on a box whose chat runs on OpenClaw", () => {
    const ACCESS = "sk-ant-oat01-chat-sign-in-access-never-shown";
    const REFRESH = "sk-ant-ort01-chat-sign-in-refresh-never-shown";
    const handoffFile = (fields: Record<string, unknown> = {}) => JSON.stringify({
      provider: "anthropic", access_token: ACCESS, refresh_token: REFRESH, expires_in: 28_800,
      account_email: "owner@example.com", createdAt: Date.now(), ...fields,
    });
    const signIn = () => jsonRequest({ provider: "anthropic", authMode: "subscription", oauthHandoff: true, model: "claude-opus-5-5" });
    const lines = (spy: { mock: { calls: unknown[][] } }) => spy.mock.calls.map((args) => args.map(String).join(" ")).join("\n");

    beforeEach(() => {
      accountList.harness.value = null;
      mockFs.readFile.mockImplementation(async (file) =>
        String(file).endsWith("oauth-device-tokens.json") ? handoffFile() : JSON.stringify({ version: 1, profiles: {} }),
      );
      accountList.addOAuthAccount.mockReset().mockResolvedValue({ id: "cccccccc" });
      accountList.noteChatJoinedSwap.mockReset().mockResolvedValue(undefined);
      // Another account is already on the list, first and active.
      accountList.order.value = ["aaaaaaaa", "bbbbbbbb"];
      accountList.reorderAccounts.mockReset().mockImplementation(async (ids: string[]) => {
        accountList.order.value = [...ids];
        return ids.map((id) => ({ id }));
      });
      accountList.connectAnthropicForCoding.mockReset().mockResolvedValue(undefined);
      accountList.setDefaultProvider.mockReset().mockImplementation(async () =>
        new Response(JSON.stringify({ ok: true, provider: "anthropic", model: "anthropic/claude-opus-5-5" }), { status: 200 }));
      accountList.setChatModel.mockReset().mockImplementation(async () =>
        new Response(JSON.stringify({ model: "anthropic/claude-opus-5-5" }), { status: 200 }));
      accountList.putChatOnPool.mockReset().mockImplementation(async (setModel: () => Promise<{ ok: true } | { ok: false; error: string; status: number }>) => {
        const set = await setModel();
        return set.ok
          ? { ok: true, outcome: { status: "ok", code: "switched", count: 1 } }
          : { ok: false, code: "model_not_set", error: set.error, status: set.status };
      });
    });

    afterEach(() => {
      accountList.harness.value = null;
      accountList.order.value = null;
      personSession.mode = "everyone";
    });

    describe("only for a person signed in to the box", () => {
      const asPerson = (body: Record<string, unknown>, cookie?: string) => new Request("http://localhost/test", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(cookie ? { cookie } : {}) },
        body: JSON.stringify(body),
      });
      const save = { provider: "anthropic", authMode: "subscription", oauthHandoff: true, model: "claude-opus-5-5" };

      beforeEach(async () => {
        personSession.mode = "cookie";
        (await import("@/lib/background-tasks")).resetBackgroundTasksForTests();
      });

      it("refuses a save without a person's session the way the accounts route does, before the list, the handoff or the coding providers are touched", async () => {
        const res = await configurePost(asPerson(save));

        expect(res.status).toBe(403);
        expect(await res.json()).toEqual({ error: "Changing the Anthropic accounts needs a signed-in browser session.", code: "owner_only" });
        expect(accountList.addOAuthAccount).not.toHaveBeenCalled();
        expect(accountList.reorderAccounts).not.toHaveBeenCalled();
        expect(accountList.putChatOnPool).not.toHaveBeenCalled();
        expect(accountList.connectAnthropicForCoding).not.toHaveBeenCalled();
        expect(mockFs.unlink).not.toHaveBeenCalled();
        // Never the old save in its place: no second holder of the refresh token.
        expect(mockFs.writeFile).not.toHaveBeenCalled();
        expect(vi.mocked(putGatewayOAuthProfile)).not.toHaveBeenCalled();
      });

      it("signs a person in, asked directly", async () => {
        const res = await configurePost(asPerson(save, "clawbox_session=person"));

        expect(res.status).toBe(200);
        expect(accountList.addOAuthAccount).toHaveBeenCalledTimes(1);
        expect(accountList.putChatOnPool).toHaveBeenCalledTimes(1);
      });

      it("signs a person in as a background save, whose re-issued request carries no cookie", async () => {
        const { getBackgroundTask } = await import("@/lib/background-tasks");
        const res = await configurePost(asPerson({ ...save, background: true }, "clawbox_session=person"));
        expect(res.status).toBe(202);
        const { taskId } = await res.json();
        await vi.waitFor(() => expect(getBackgroundTask(taskId)?.state).not.toBe("running"));

        expect(getBackgroundTask(taskId)?.state).toBe("succeeded");
        expect(accountList.addOAuthAccount).toHaveBeenCalledTimes(1);
        expect(accountList.putChatOnPool).toHaveBeenCalledTimes(1);
      });

      it("refuses the same background save without a person's session", async () => {
        const { getBackgroundTask } = await import("@/lib/background-tasks");
        const res = await configurePost(asPerson({ ...save, background: true }));
        const { taskId } = await res.json();
        await vi.waitFor(() => expect(getBackgroundTask(taskId)?.state).not.toBe("running"));

        expect(getBackgroundTask(taskId)?.state).toBe("failed");
        expect(getBackgroundTask(taskId)?.result).toMatchObject({ httpStatus: 403 });
        expect(accountList.addOAuthAccount).not.toHaveBeenCalled();
        expect(mockFs.unlink).not.toHaveBeenCalled();
      });
    });

    it("puts the account in the list — its one holder — and the chat on the list, with no chat credential of its own", async () => {
      const log = vi.spyOn(console, "log");
      const warn = vi.spyOn(console, "warn");
      const error = vi.spyOn(console, "error");

      const res = await configurePost(signIn());
      const text = await res.text();

      expect(res.status).toBe(200);
      expect(JSON.parse(text)).toEqual({ success: true });
      expect(accountList.addOAuthAccount).toHaveBeenCalledTimes(1);
      expect(accountList.addOAuthAccount).toHaveBeenCalledWith({
        email: "owner@example.com",
        tokens: { access: ACCESS, refresh: REFRESH, expires: expect.any(Number) },
      });
      // The chat reaches the account through the list, on the model the owner
      // picked, with Anthropic switched (back) on…
      expect(accountList.putChatOnPool).toHaveBeenCalledTimes(1);
      expect(accountList.setChatModel).toHaveBeenCalledTimes(1);
      expect(await (accountList.setChatModel.mock.calls[0][0] as Request).json()).toEqual({ model: "anthropic/claude-opus-5-5", automatic: false });
      expect(accountList.setDefaultProvider).not.toHaveBeenCalled();
      expect(vi.mocked(setProviderEnabled)).toHaveBeenCalledWith("anthropic", true);
      // …and nothing else holds the tokens: no auth profile, no paste, no
      // doctor import, no config write and no restart of this route's own.
      expect(mockFs.writeFile).not.toHaveBeenCalled();
      expect(vi.mocked(putGatewayOAuthProfile)).not.toHaveBeenCalled();
      expect(vi.mocked(spawnOpenclawCli)).not.toHaveBeenCalled();
      expect(vi.mocked(runOpenclawDoctorFix)).not.toHaveBeenCalled();
      expect(vi.mocked(runOpenclawConfigSet)).not.toHaveBeenCalled();
      expect(vi.mocked(runOpenclawConfigSetBatch)).not.toHaveBeenCalled();
      expect(mockSetMany).not.toHaveBeenCalled();
      expect(mockRestartGateway).not.toHaveBeenCalled();
      // The handoff is consumed, and a coding run may start on the account.
      expect(mockFs.unlink).toHaveBeenCalledWith(expect.stringContaining("oauth-device-tokens.json"));
      expect(accountList.connectAnthropicForCoding).toHaveBeenCalledTimes(1);
      // The add's swap reads the outcome of this same gesture: switched.
      expect(accountList.noteChatJoinedSwap).toHaveBeenCalledWith("cccccccc", expect.any(Number));
      // Never a token in the answer or in a log line.
      const said = [text, lines(log), lines(warn), lines(error)].join("\n");
      for (const secret of [ACCESS, REFRESH, tokenFingerprint(ACCESS), tokenFingerprint(REFRESH)]) expect(said).not.toContain(secret);
    });

    it("keeps the handoff for a retry, and moves nothing, when the list cannot store the account", async () => {
      const { AnthropicAccountError } = await import("@/lib/anthropic-accounts");
      accountList.addOAuthAccount.mockRejectedValue(new AnthropicAccountError("store_unavailable", "The store would not write."));

      const res = await configurePost(signIn());

      expect(res.status).toBe(503);
      expect((await res.json()).code).toBe("store_unavailable");
      expect(mockFs.unlink).not.toHaveBeenCalled();
      expect(accountList.putChatOnPool).not.toHaveBeenCalled();
      expect(accountList.connectAnthropicForCoding).not.toHaveBeenCalled();
      expect(mockFs.writeFile).not.toHaveBeenCalled();
    });

    it("says what the chat's move reported, the account staying on the list for coding runs", async () => {
      accountList.setChatModel.mockResolvedValue(new Response(JSON.stringify({ error: "That model is not offered on this box." }), { status: 400 }));

      const res = await configurePost(signIn());
      const body = await res.json();

      expect(res.status).toBe(400);
      expect(body).toEqual({ error: "That model is not offered on this box.", code: "model_not_set" });
      // The chat did not move, so the add's swap keeps "not affected".
      expect(accountList.noteChatJoinedSwap).not.toHaveBeenCalled();
      expect(accountList.addOAuthAccount).toHaveBeenCalledTimes(1);
      expect(mockFs.unlink).toHaveBeenCalledWith(expect.stringContaining("oauth-device-tokens.json"));
      expect(mockFs.writeFile).not.toHaveBeenCalled();
    });

    it("never files a handoff that does not say it is Anthropic's as a Claude account", async () => {
      mockFs.readFile.mockImplementation(async (file) =>
        String(file).endsWith("oauth-device-tokens.json") ? handoffFile({ provider: undefined }) : JSON.stringify({ version: 1, profiles: {} }),
      );

      const res = await configurePost(signIn());

      expect(res.status).toBe(400);
      expect(accountList.addOAuthAccount).not.toHaveBeenCalled();
      expect(accountList.putChatOnPool).not.toHaveBeenCalled();
      expect(mockFs.unlink).toHaveBeenCalledWith(expect.stringContaining("oauth-device-tokens.json"));
    });

    it("makes the account just signed in the list's active one: first in the order, before the chat moves onto the list", async () => {
      accountList.order.value = ["aaaaaaaa", "bbbbbbbb", "cccccccc"];
      accountList.putChatOnPool.mockImplementation(async (setModel: () => Promise<{ ok: true }>) => {
        // The order the gateway is built from leads with the new account.
        expect(accountList.order.value?.[0]).toBe("cccccccc");
        await setModel();
        return { ok: true, outcome: { status: "ok", code: "switched", count: 1 } };
      });

      const res = await configurePost(signIn());

      expect(res.status).toBe(200);
      expect(accountList.reorderAccounts).toHaveBeenCalledWith(["cccccccc", "aaaaaaaa", "bbbbbbbb"]);
      expect(accountList.putChatOnPool).toHaveBeenCalledTimes(1);
    });

    it("puts a renewed account — the same row, signed in again — first too", async () => {
      accountList.order.value = ["aaaaaaaa", "cccccccc", "bbbbbbbb"];

      const res = await configurePost(signIn());

      expect(res.status).toBe(200);
      expect(accountList.order.value).toEqual(["cccccccc", "aaaaaaaa", "bbbbbbbb"]);
    });

    it("keeps the sign-in when the list cannot be reordered: the account is stored, tried again on a fresh list, and the answer says the chat stayed", async () => {
      const { AnthropicAccountError } = await import("@/lib/anthropic-accounts");
      accountList.order.value = ["aaaaaaaa", "cccccccc"];
      // The list changes under the first reorder (an account added meanwhile).
      accountList.reorderAccounts.mockImplementationOnce(async () => {
        accountList.order.value = ["aaaaaaaa", "cccccccc", "dddddddd"];
        throw new AnthropicAccountError("invalid", "The new order must name every account exactly once.");
      }).mockRejectedValueOnce(new AnthropicAccountError("store_unavailable", "The store would not write."));
      const warn = vi.spyOn(console, "warn");

      const res = await configurePost(signIn());
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(accountList.reorderAccounts).toHaveBeenCalledTimes(2);
      expect(accountList.reorderAccounts.mock.calls[0][0]).toEqual(["cccccccc", "aaaaaaaa"]);
      expect(accountList.reorderAccounts.mock.calls[1][0]).toEqual(["cccccccc", "aaaaaaaa", "dddddddd"]);
      expect(accountList.putChatOnPool).toHaveBeenCalledTimes(1);
      expect(lines(warn)).toContain("could not put the signed-in Claude account first");
      expect(body).toEqual({ success: true, warning: expect.stringContaining("the chat stayed on the account that was active before") });
    });

    it("keeps the reorder's warning first beside the model step's own", async () => {
      const { AnthropicAccountError } = await import("@/lib/anthropic-accounts");
      accountList.reorderAccounts.mockRejectedValue(new AnthropicAccountError("store_unavailable", "The store would not write."));
      accountList.setChatModel.mockResolvedValue(new Response(JSON.stringify({ model: "anthropic/claude-opus-5-5", warning: "The gateway is still restarting." }), { status: 502 }));

      const body = await (await configurePost(signIn())).json();

      expect(body.success).toBe(true);
      expect(body.warning).toMatch(/^The Claude sign-in is saved, but the chat stayed on the account that was active before.* The gateway is still restarting\.$/);
    });

    it("first reorder fails, the retry succeeds: no warning, new account first", async () => {
      const { AnthropicAccountError } = await import("@/lib/anthropic-accounts");
      const reorder = accountList.reorderAccounts.getMockImplementation()!;
      accountList.reorderAccounts.mockRejectedValueOnce(new AnthropicAccountError("store_unavailable", "The store would not write.")).mockImplementation(reorder);

      const res = await configurePost(signIn());

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ success: true });
      expect(accountList.reorderAccounts).toHaveBeenCalledTimes(2);
      expect(accountList.order.value).toEqual(["cccccccc", "aaaaaaaa", "bbbbbbbb"]);
    });

    it("refuses a malformed model before anything is stored, the handoff kept for the retry", async () => {
      const res = await configurePost(jsonRequest({ provider: "anthropic", authMode: "subscription", oauthHandoff: true, model: "not a model!" }));

      expect(res.status).toBe(400);
      expect((await res.json()).error).toBe("Invalid anthropic model ID: not a model!");
      expect(accountList.addOAuthAccount).not.toHaveBeenCalled();
      expect(accountList.putChatOnPool).not.toHaveBeenCalled();
      expect(accountList.setDefaultProvider).not.toHaveBeenCalled();
      expect(mockFs.unlink).not.toHaveBeenCalled();
    });

    it("refuses a well-formed model in no Claude catalogue before anything is stored, as the old save did; one on it still signs in", async () => {
      // The box's enumerated Anthropic catalogue, as the catalog route cached it.
      const { promises: nodeFsp } = await import("fs");
      const realRead = nodeFsp.readFile.bind(nodeFsp);
      const surfaceRead = vi.spyOn(nodeFsp, "readFile").mockImplementation((async (file: Parameters<typeof realRead>[0], ...rest: unknown[]) =>
        /catalog-cache[\\/]anthropic\.json$/.test(String(file))
          ? JSON.stringify({ models: [{ id: "claude-opus-5-5" }] })
          : (realRead as (...args: unknown[]) => Promise<unknown>)(file, ...rest)) as typeof nodeFsp.readFile);
      try {
        const res = await configurePost(jsonRequest({ provider: "anthropic", authMode: "subscription", oauthHandoff: true, model: "claude-imaginary-9" }));

        expect(res.status).toBe(400);
        expect((await res.json()).error).toMatch(/^claude-imaginary-9 is not (on the Claude subscription surface|in the Anthropic model catalogue)/);
        expect(accountList.addOAuthAccount).not.toHaveBeenCalled();
        expect(accountList.putChatOnPool).not.toHaveBeenCalled();
        expect(accountList.connectAnthropicForCoding).not.toHaveBeenCalled();
        expect(mockFs.unlink).not.toHaveBeenCalled();

        const onSurface = await configurePost(signIn());
        expect(onSurface.status).toBe(200);
        expect(accountList.addOAuthAccount).toHaveBeenCalledTimes(1);
      } finally {
        surfaceRead.mockRestore();
      }
    });

    it("lets that model through on a box that also holds a separate Anthropic key, as the old save judged the profiles it would leave", async () => {
      const { promises: nodeFsp } = await import("fs");
      const realRead = nodeFsp.readFile.bind(nodeFsp);
      const surfaceRead = vi.spyOn(nodeFsp, "readFile").mockImplementation((async (file: Parameters<typeof realRead>[0], ...rest: unknown[]) =>
        /catalog-cache[\\/]anthropic\.json$/.test(String(file))
          ? JSON.stringify({ models: [{ id: "claude-opus-5-5" }] })
          : (realRead as (...args: unknown[]) => Promise<unknown>)(file, ...rest)) as typeof nodeFsp.readFile);
      mockReadOpenClawConfig.mockResolvedValue({ auth: { profiles: { "anthropic:work-key": { provider: "anthropic", mode: "api_key" } } } });
      try {
        const res = await configurePost(jsonRequest({ provider: "anthropic", authMode: "subscription", oauthHandoff: true, model: "claude-imaginary-9" }));

        expect(res.status).toBe(200);
        expect(accountList.addOAuthAccount).toHaveBeenCalledTimes(1);
        expect(await (accountList.setChatModel.mock.calls[0][0] as Request).json()).toMatchObject({ model: "anthropic/claude-imaginary-9" });
      } finally {
        surfaceRead.mockRestore();
      }
    });

    it("leaves a box whose chat runs on Hermes to the save it always had", async () => {
      accountList.harness.value = "hermes";

      await configurePost(signIn());

      expect(accountList.addOAuthAccount).not.toHaveBeenCalled();
      expect(accountList.putChatOnPool).not.toHaveBeenCalled();
      // The save it always had ran: the OAuth bundle was written for the import.
      expect(mockFs.writeFile.mock.calls.some(([file]) => String(file).includes("auth-profiles.json"))).toBe(true);
    });

    it("with no model named, sets the provider's own through Settings' \"make this the default\"", async () => {
      const res = await configurePost(jsonRequest({ provider: "anthropic", authMode: "subscription", oauthHandoff: true }));

      expect(res.status).toBe(200);
      expect(accountList.setChatModel).not.toHaveBeenCalled();
      expect(await (accountList.setDefaultProvider.mock.calls[0][0] as Request).json()).toEqual({ provider: "anthropic" });
    });

    it("removes an API-key override an earlier save left, so the chat routes on the list's accounts", async () => {
      mockReadOpenClawConfigStrict.mockResolvedValue({ models: { providers: { anthropic: { baseUrl: "https://api.anthropic.com/v1", apiKey: "sk-ant-api03-old-inline-key" } } } });

      const res = await configurePost(signIn());

      expect(res.status).toBe(200);
      expect(vi.mocked(runOpenclawConfigUnset)).toHaveBeenCalledWith("models.providers.anthropic", expect.anything());
    });

    describe("one sign-in per save", () => {
      /** The handoff as each read finds it: the save's own read first, then `later` (by read count, or after the store). */
      const slot = (later: (read: number) => string) => {
        let reads = 0;
        mockFs.readFile.mockImplementation(async (file) => {
          if (!String(file).endsWith("oauth-device-tokens.json")) return JSON.stringify({ version: 1, profiles: {} });
          reads += 1;
          return reads === 1 ? handoffFile() : later(reads);
        });
      };

      it("refuses a newer Claude sign-in published between the save's two reads, stores nothing and leaves its file", async () => {
        slot(() => handoffFile({ access_token: "sk-ant-oat01-a-newer-sign-in", account_email: "other@example.com" }));

        const res = await configurePost(signIn());

        expect(res.status).toBe(409);
        expect((await res.json()).error).toBe("Another sign-in completed in the meantime. Save again.");
        expect(accountList.addOAuthAccount).not.toHaveBeenCalled();
        expect(accountList.putChatOnPool).not.toHaveBeenCalled();
        expect(mockFs.unlink).not.toHaveBeenCalled();
      });

      it("refuses a successor of another provider the same way, and leaves ITS file too", async () => {
        slot(() => handoffFile({ provider: "openai", access_token: "an-openai-sign-in" }));

        const res = await configurePost(signIn());

        expect(res.status).toBe(409);
        expect(accountList.addOAuthAccount).not.toHaveBeenCalled();
        expect(mockFs.unlink).not.toHaveBeenCalled();
      });

      it("keeps a sign-in published after the store: only the instance stored is consumed", async () => {
        let stored = false;
        accountList.addOAuthAccount.mockImplementation(async () => {
          stored = true;
          return { id: "cccccccc" };
        });
        slot(() => (stored ? handoffFile({ access_token: "sk-ant-oat01-a-newer-sign-in" }) : handoffFile()));

        const res = await configurePost(signIn());

        expect(res.status).toBe(200);
        expect(accountList.addOAuthAccount).toHaveBeenCalledTimes(1);
        expect(mockFs.unlink).not.toHaveBeenCalled();
      });
    });

    it("files a sign-in submitted twice once: the second finds the handoff consumed", async () => {
      let consumed = false;
      mockFs.unlink.mockImplementation(async (file) => {
        if (String(file).endsWith("oauth-device-tokens.json")) consumed = true;
      });
      mockFs.readFile.mockImplementation(async (file) => {
        if (!String(file).endsWith("oauth-device-tokens.json")) return JSON.stringify({ version: 1, profiles: {} });
        if (consumed) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        return handoffFile({ account_email: undefined });
      });

      const [first, second] = await Promise.all([configurePost(signIn()), configurePost(signIn())]);

      expect(accountList.addOAuthAccount).toHaveBeenCalledTimes(1);
      expect([first.status, second.status].sort()).toEqual([200, 400]);
    });
  });

  // ---------------------------------------------------------------------
  // TASK-481 — the ClawBox AI tier the box is configured for must come from
  // the ACCOUNT, not from the wizard's plan picker.
  //
  // The picker is pre-pairing UI: on a first setup it holds whatever the card
  // defaulted to before there was an account to look at ("flash" = Pro, EUR 9).
  // Sending that as `clawaiTier` while pasting a Max token wrote the EUR 9
  // model onto a EUR 49 box, and the customer had no way to reach the frontier
  // model afterwards. The route already holds the token one line earlier, so
  // it can just ask.
  //
  // Every case below asserts the PRIMARY MODEL that gets written, because that
  // is what the customer actually feels — a stored tier string that no model
  // follows is exactly the half-fixed state this bug lived in.
  describe("ClawBox AI tier reconciliation against the portal", () => {
    const deviceInfo = (body: unknown, status = 200) =>
      vi.fn(async (input: string | URL) =>
        String(input).includes("/api/clawbox-ai/device-info")
          ? new Response(JSON.stringify(body), { status })
          : Promise.reject(new Error("network disabled in tests")),
      );

    const primaryModelWritten = () =>
      findConfigSet(
        vi.mocked(runOpenclawConfigSet),
        vi.mocked(runOpenclawConfigSetBatch),
        "agents.defaults.model.primary",
      )?.value;

    it("records the Max plan the portal says, even though the picker said Pro, and runs the one model", async () => {
      vi.stubGlobal("fetch", deviceInfo({ tier: "max" }));

      const res = await configurePost(jsonRequest({
        provider: "clawai",
        apiKey: "claw_max_account",
        clawaiTier: "flash",
      }));

      expect(res.status).toBe(200);
      expect(primaryModelWritten()).toBe("deepseek/deepseek-v4-flash");
      expect(mockSetMany).toHaveBeenCalledWith(
        expect.objectContaining({ clawai_tier: "pro" }),
      );
    });

    it("records the Pro plan the portal says, even though the picker said Max", async () => {
      // The mirror image, and the reason this is a reconcile rather than a
      // promote: clicking the Max card does not make an account Max.
      vi.stubGlobal("fetch", deviceInfo({ tier: "pro" }));

      const res = await configurePost(jsonRequest({
        provider: "clawai",
        apiKey: "claw_pro_account",
        clawaiTier: "pro",
      }));

      expect(res.status).toBe(200);
      expect(primaryModelWritten()).toBe("deepseek/deepseek-v4-flash");
      expect(mockSetMany).toHaveBeenCalledWith(
        expect.objectContaining({ clawai_tier: "flash" }),
      );
    });

    it("honours the portal's deviceTier stamp", async () => {
      // A device default expressed on the portal side at pair time. Every plan
      // runs the one model (TASK-2261), so the model it writes is the same.
      vi.stubGlobal("fetch", deviceInfo({ tier: "max", deviceTier: "flash" }));

      const res = await configurePost(jsonRequest({
        provider: "clawai",
        apiKey: "claw_max_running_flash",
        clawaiTier: "pro",
      }));

      expect(res.status).toBe(200);
      expect(primaryModelWritten()).toBe("deepseek/deepseek-v4-flash");
    });

    // TASK-744. Both boot scripts decide an ENTITLEMENT from the store and one
    // of them DELETES the cloud voice over it, so they read the PLAN
    // (`clawai_plan_tier`) with the device badge only behind it — and never
    // behind it for the delete. This route is the second place on the box that
    // ever holds a portal answer, and the only one a headless pairing reaches:
    // `/setup-api/ai-models/status` is polled by BROWSERS alone, so a customer
    // who pairs and closes the tab would otherwise never have a plan on record.
    describe("recording the PLAN beside the badge", () => {
      /** Every `clawai_plan_tier` this save wrote, in order. */
      const plansWritten = () =>
        mockSetMany.mock.calls
          .map(([entries]) => entries as Record<string, unknown>)
          .filter((entries) => "clawai_plan_tier" in entries)
          .map((entries) => entries.clawai_plan_tier);

      it("records the plan of a Max account whose box is stamped flash", async () => {
        // The exact shape of the card: the badge stays `flash`, because running
        // Flash on this box is a choice the portal preserves on purpose, and
        // the plan says `pro`, because that is what the account pays for and
        // the only thing an entitlement may be read from.
        vi.stubGlobal("fetch", deviceInfo({ tier: "max", deviceTier: "flash" }));

        const res = await configurePost(jsonRequest({
          provider: "clawai",
          apiKey: "claw_max_running_flash",
          clawaiTier: "pro",
        }));

        expect(res.status).toBe(200);
        expect(mockSetMany).toHaveBeenCalledWith(
          expect.objectContaining({ clawai_tier: "flash", clawai_plan_tier: "pro" }),
        );
      });

      it("records an UNPAID answer as such, so a cancellation can be acted on", async () => {
        // Not `undefined`: an absent key means "the portal has never answered
        // for this box", and collapsing the two is what leaves a cancelled
        // subscription's cloud voice armed and 403-ing for good.
        vi.stubGlobal("fetch", deviceInfo({ tier: "free" }));

        const res = await configurePost(jsonRequest({
          provider: "clawai",
          apiKey: "claw_free_account",
          clawaiTier: "flash",
        }));

        expect(res.status).toBe(200);
        expect(plansWritten()).toEqual(["free"]);
      });

      it.each([
        ["a plan name this build has never seen", { tier: "enterprise" }],
        ["a response with no tier field at all", { deviceTier: "pro" }],
      ])("records NO plan for %s", async (_label, body) => {
        // `mapPortalPlanTier` answers null to a genuinely unpaid account, to an
        // absent `tier` and to an unknown plan word alike, and only the first
        // is a downgrade. Recording the other two as unpaid hands both boot
        // scripts a licence to DELETE a Max subscriber's cloud voice over a
        // response shape this build simply predates — the same bug class this
        // card exists to close, pointing the other way.
        vi.stubGlobal("fetch", deviceInfo(body));

        const res = await configurePost(jsonRequest({
          provider: "clawai",
          apiKey: "claw_an_answer_we_cannot_read",
          clawaiTier: "pro",
        }));

        expect(res.status).toBe(200);
        expect(plansWritten()).toEqual([undefined]);
      });

      it("retires the previous account's plan when the portal did not answer", async () => {
        // The false-failure guard AND the staleness rule in one: an outage may
        // not put a plan on record, and this save has just rewritten the badge
        // for whatever account the box now holds — so the old plan may not be
        // left standing beside it either. `undefined` is the store's delete.
        vi.stubGlobal("fetch", vi.fn(async () => {
          throw new Error("portal unreachable");
        }));

        const res = await configurePost(jsonRequest({
          provider: "clawai",
          apiKey: "claw_offline",
          clawaiTier: "pro",
        }));

        expect(res.status).toBe(200);
        expect(plansWritten()).toEqual([undefined]);
      });

      it("keeps a plan that is still true when the portal is unreachable on a SAME-token save", async () => {
        // A save on the same token — a model switch, a nudge of the plan pill —
        // is not an account change, and a portal that happened to be down
        // during it is no reason to throw away a plan that is still that
        // account's. Deleting there puts the box back on its device badge,
        // which is the default this card exists to stop deciding things.
        mockGetAll.mockResolvedValue({ clawai_token: "claw_same_account" });
        vi.stubGlobal("fetch", vi.fn(async () => {
          throw new Error("portal unreachable");
        }));

        const res = await configurePost(jsonRequest({
          provider: "clawai",
          apiKey: "claw_same_account",
          clawaiTier: "pro",
        }));

        expect(res.status).toBe(200);
        expect(plansWritten()).toEqual([]);
      });

      it("still retires it when a DIFFERENT account is saved and the portal is unreachable", async () => {
        mockGetAll.mockResolvedValue({ clawai_token: "claw_previous_account" });
        vi.stubGlobal("fetch", vi.fn(async () => {
          throw new Error("portal unreachable");
        }));

        const res = await configurePost(jsonRequest({
          provider: "clawai",
          apiKey: "claw_a_different_account",
          clawaiTier: "pro",
        }));

        expect(res.status).toBe(200);
        expect(plansWritten()).toEqual([undefined]);
      });

      it("leaves both keys alone on a save that is not about ClawBox AI", async () => {
        const res = await configurePost(jsonRequest({
          provider: "anthropic",
          apiKey: "sk-ant-not-a-clawbox-key",
        }));

        expect(res.status).toBe(200);
        expect(plansWritten()).toEqual([]);
      });
    });

    it("keeps the picker's choice when the portal is unreachable", async () => {
      // A portal outage during setup must never quietly downgrade a paying
      // box. `fetchPortalTier` reports network failures as `unreachable`.
      vi.stubGlobal("fetch", vi.fn(async () => {
        throw new Error("portal down");
      }));

      const res = await configurePost(jsonRequest({
        provider: "clawai",
        apiKey: "claw_offline",
        clawaiTier: "pro",
      }));

      expect(res.status).toBe(200);
      expect(primaryModelWritten()).toBe("deepseek/deepseek-v4-flash");
    });

    it("keeps the picker's choice when the portal answers 401", async () => {
      // 401/403 is ambiguous — genuinely Free, or a revoked/migrated token on
      // a still-paid account. fetchPortalTier maps it to `unreachable` for
      // that reason and this route must inherit the same caution.
      vi.stubGlobal("fetch", deviceInfo({}, 401));

      const res = await configurePost(jsonRequest({
        provider: "clawai",
        apiKey: "claw_bad_auth",
        clawaiTier: "pro",
      }));

      expect(res.status).toBe(200);
      expect(primaryModelWritten()).toBe("deepseek/deepseek-v4-flash");
    });

    describe("a token the portal itself refuses (TASK-1601)", () => {
      const refused = () => deviceInfo({ error: { code: "invalid_token" } }, 401);

      it("clears only the stored ClawBox AI token and asks for a new sign-in", async () => {
        vi.stubGlobal("fetch", refused());
        mockGetAll.mockResolvedValue({ clawai_token: "claw_revoked_stored", ai_model_provider: "clawai" });
        const mockSet = vi.mocked(setConfigKey);
        mockSet.mockClear();

        const res = await configurePost(jsonRequest({ provider: "clawai", clawaiTier: "pro" }));

        expect(res.status).toBe(401);
        expect(await res.json()).toMatchObject({ code: "clawai_token_rejected" });
        expect(mockSet).toHaveBeenCalledWith("clawai_token", undefined);
        expect(mockSet.mock.calls.filter(([key]) => key !== "clawai_token" && key !== "clawai_credential_refusal")).toEqual([]);
        expect(mockSetMany).not.toHaveBeenCalled();
        expect(primaryModelWritten()).toBeUndefined();
      });

      it("refuses a rejected NEW token without touching the stored one", async () => {
        vi.stubGlobal("fetch", refused());
        mockGetAll.mockResolvedValue({ clawai_token: "claw_other_stored" });
        const mockSet = vi.mocked(setConfigKey);
        mockSet.mockClear();

        const res = await configurePost(jsonRequest({ provider: "clawai", apiKey: "claw_revoked_new" }));

        expect(res.status).toBe(401);
        expect(mockSet).not.toHaveBeenCalledWith("clawai_token", undefined);
      });

      it("keeps a token saved while the clear waited for the provider-change lock", async () => {
        const fetchMock = refused();
        vi.stubGlobal("fetch", fetchMock);
        let stored = "claw_revoked_stored";
        mockGetAll.mockImplementation(async () => ({ clawai_token: stored, ai_model_provider: "clawai" }));
        const mockSet = vi.mocked(setConfigKey);
        mockSet.mockClear();
        const { withProviderChangeLock } = await import("@/lib/provider-change-lock");
        let release!: () => void;
        const held = withProviderChangeLock(() => new Promise<void>((resolve) => { release = resolve; }));

        const pending = configurePost(jsonRequest({ provider: "clawai", clawaiTier: "pro" }));
        // The portal has refused the stored token; the route waits for the lock.
        await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled(), { timeout: 5_000 });
        await new Promise((resolve) => setTimeout(resolve, 50));
        stored = "claw_saved_meanwhile";
        release();
        await held;

        expect((await pending).status).toBe(401);
        expect(mockSet).not.toHaveBeenCalledWith("clawai_token", undefined);
      });
    });

    it("keeps the picker's choice when the portal reports an unpaid account", async () => {
      // mapPortalTier returns null for Free. Null is "no paid entitlement to
      // reconcile against", not "downgrade them", so the existing chain wins.
      vi.stubGlobal("fetch", deviceInfo({ tier: "free" }));

      const res = await configurePost(jsonRequest({
        provider: "clawai",
        apiKey: "claw_free_account",
        clawaiTier: "pro",
      }));

      expect(res.status).toBe(200);
      expect(primaryModelWritten()).toBe("deepseek/deepseek-v4-flash");
    });

    it("runs Flash for a Free pick, not the badge a previous account left behind", async () => {
      // An unpaired box pre-selects Free, and Free runs DeepSeek V4 Flash. A
      // refused token is cleared without its badge, so a box that once ran Max
      // can be unpaired with "pro" still stored; read as "no pick", Free let
      // that badge choose the frontier model for an account that has no Max.
      mockGetAll.mockResolvedValue({ clawai_tier: "pro" });
      vi.stubGlobal("fetch", deviceInfo({ tier: "free" }));

      const res = await configurePost(jsonRequest({
        provider: "clawai",
        apiKey: "claw_free_account",
        clawaiTier: "free",
      }));

      expect(res.status).toBe(200);
      expect(primaryModelWritten()).toBe("deepseek/deepseek-v4-flash");
    });

    it("reaches the primary model from the portal alone when the request omits clawaiTier", async () => {
      // CodeRabbit's catch on #430, and a fair one: every other case here
      // sends a picker value, so none of them proves the portal result can
      // drive the model on its own. With `clawaiTier` absent,
      // `requestedClawboxAiTier` is null and the whole chain past
      // `portalConfirmedTier` is the stored value then the hardcoded default
      // — both of which are "flash". So if the reconcile ever stopped
      // feeding this branch, this is the only test that would notice.
      vi.stubGlobal("fetch", deviceInfo({ tier: "max" }));

      const res = await configurePost(jsonRequest({
        provider: "clawai",
        apiKey: "claw_max_no_picker",
      }));

      expect(res.status).toBe(200);
      expect(primaryModelWritten()).toBe("deepseek/deepseek-v4-flash");
      expect(mockSetMany).toHaveBeenCalledWith(
        expect.objectContaining({ clawai_tier: "pro" }),
      );
    });

    it("does not consult the portal for a non-ClawBox provider", async () => {
      const fetchMock = deviceInfo({ tier: "max" });
      vi.stubGlobal("fetch", fetchMock);

      const res = await configurePost(jsonRequest({
        provider: "anthropic",
        apiKey: "sk-ant-key",
      }));

      expect(res.status).toBe(200);
      expect(fetchMock.mock.calls.some(([url]) =>
        String(url).includes("/api/clawbox-ai/device-info"))).toBe(false);
    });

    // The stale profile: a box linked to a Max account signs in to a DIFFERENT,
    // Free account, and the desktop goes on showing the Max account. The status
    // poll reads the token from openclaw.json, which this save commits LAST,
    // while the badge and the plan used to be written to the store long before
    // that. A poll in between asked the portal about the OLD token and wrote
    // its tier and plan back over the new account's, and every later poll that
    // could not reach the portal served them as this account's profile.
    describe("a status poll that lands in the middle of a sign-in to a different account", () => {
      const OLD = "claw_old_max_account";
      const NEW = "claw_new_free_account";
      const signIn = () => jsonRequest({
        provider: "clawai",
        apiKey: NEW,
        authMode: "subscription",
        clawaiTier: "flash",
      });

      let store: Record<string, unknown>;
      let portalUp: boolean;
      let commitFails: boolean;
      let statusGet: () => Promise<Response>;
      // Implementations this block replaces on mocks the whole file shares.
      // `vi.clearAllMocks` in the outer hooks clears calls, not implementations,
      // so they are put back below rather than left to the next case.
      let realTransaction: ((label: string) => ReturnType<typeof beginConfigWriteTransaction>) | undefined;

      beforeEach(async () => {
        const configStore = await import("@/lib/config-store");
        store = { clawai_token: OLD, clawai_tier: "pro", clawai_plan_tier: "pro" };
        const put = (key: string, value: unknown) => {
          if (value === undefined) delete store[key];
          else store[key] = value;
        };
        mockGetAll.mockImplementation(async () => ({ ...store }));
        vi.mocked(configStore.get).mockImplementation(async (key: string) => store[key]);
        vi.mocked(configStore.set).mockImplementation(async (key: string, value: unknown) => put(key, value));
        mockSetMany.mockImplementation(async (entries: Record<string, unknown>) => {
          for (const [key, value] of Object.entries(entries)) put(key, value);
        });

        // openclaw.json as the status route reads it: the old token until this
        // save's one write lands.
        const linkedTo = (token: string) => ({
          models: { providers: { deepseek: { apiKey: token } } },
          auth: { profiles: { "deepseek:default": { provider: "deepseek", mode: "api_key" } } },
        });
        let openclawJson = linkedTo(OLD);
        mockReadOpenClawConfig.mockImplementation(async () => openclawJson as never);
        // The status route reads the same file strictly (a failed read is "not
        // known", never the Free plan).
        mockReadOpenClawConfigStrict.mockImplementation(async () => openclawJson as never);
        commitFails = false;
        realTransaction = vi.mocked(beginConfigWriteTransaction).getMockImplementation();
        vi.mocked(beginConfigWriteTransaction).mockImplementation((label: string) => {
          const tx = realTransaction!(label);
          tx.commit = vi.fn(async () => {
            if (commitFails) throw new Error("config.patch refused");
            openclawJson = linkedTo(NEW);
          });
          return tx;
        });

        portalUp = true;
        vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit) => {
          if (!String(input).includes("/api/clawbox-ai/device-info")) throw new Error("network disabled in tests");
          if (!portalUp) throw new Error("portal unreachable");
          const auth = new Headers(init?.headers).get("authorization");
          const body = auth === `Bearer ${OLD}` ? { tier: "max" } : { tier: "free" };
          return new Response(JSON.stringify(body), { status: 200 });
        }));

        statusGet = (await import("@/app/setup-api/ai-models/status/route")).GET;
      });

      afterEach(async () => {
        const configStore = await import("@/lib/config-store");
        vi.mocked(configStore.get).mockImplementation(async () => undefined);
        vi.mocked(configStore.set).mockImplementation(async () => {});
        vi.mocked(spawnOpenclawCli).mockResolvedValue("");
        if (realTransaction) vi.mocked(beginConfigWriteTransaction).mockImplementation(realTransaction);
      });

      it("leaves the new account's badge and plan on record, not the old account's", async () => {
        // The owner's desktop polls while the save runs: here, while the new
        // credential is being pasted into the auth store.
        let midSave: Record<string, unknown> | null = null;
        vi.mocked(spawnOpenclawCli).mockImplementation(async (args: readonly string[]) => {
          if (!midSave && args.includes("paste-api-key")) midSave = await (await statusGet()).json();
          return "";
        });

        const res = await configurePost(signIn());

        expect(res.status).toBe(200);
        // The poll really did run mid-save, about the old token.
        expect(midSave).toMatchObject({ clawaiConfigured: true, clawaiPlan: "pro" });
        // The new account's facts, not the ones that poll brought back.
        expect(store).toMatchObject({ clawai_token: NEW, clawai_tier: "flash", clawai_plan_tier: "free" });

        // And what the desktop is shown next when the portal cannot be asked:
        // the stored profile, which must be the account the box now holds.
        (await import("@/lib/clawbox-ai-portal-tier"))._resetPortalTierCache();
        portalUp = false;
        const after = await (await statusGet()).json();
        expect(after).toMatchObject({ clawaiConfigured: true, clawaiAccountTier: "flash", clawaiPlan: "free" });
      });

      it("retires the old account's plan on the retry of a sign-in whose openclaw.json write failed", async () => {
        // The first attempt stores the new token (step 6) and then fails at the
        // commit, so openclaw.json still runs the old account. The retry finds
        // the new token already on record — and if it took that for "the same
        // account", a portal outage would leave the old Max plan standing as
        // the new account's profile.
        portalUp = false;
        commitFails = true;
        expect((await configurePost(signIn())).status).not.toBe(200);
        expect(store).toMatchObject({ clawai_token: NEW, clawai_plan_tier: "pro" });

        commitFails = false;
        expect((await configurePost(signIn())).status).toBe(200);

        expect(store.clawai_plan_tier).toBeUndefined();
        const after = await (await statusGet()).json();
        expect(after).toMatchObject({ clawaiConfigured: true, clawaiAccountTier: "flash", clawaiPlan: null });
      });
    });
  });
  // TASK-483: the last wizard step sat on "Almost ready" for about three
  // minutes on a real box. It was not a spinner problem — the route issued
  // roughly EIGHTEEN separate `openclaw config set` processes, and on a Jetson
  // Orin Nano the CLI costs ~8 s of Node start-up per invocation before it does
  // any work at all. Two things made it eighteen: every key was its own
  // process, and the ClawBox AI path provisioned ClawBox AI TWICE, because
  // ensureFallbackModel called configureClawboxAi again purely to write
  // `agents.defaults.model.fallbacks`.
  //
  // These tests pin both halves. They are deliberately about the number of
  // PROCESSES and the number of times a path is written, not about wall clock,
  // because those are the two things that regressed and the only two a unit
  // test can hold.
  describe("what the answer says when the primary is written past the catalog check", () => {
    // The silence that hid `openai/gpt-5`: the route wrote a primary the CLI
    // had just refused, logged one console.warn nobody reads, and answered a
    // clean {success:true} — so Settings said "Configured" and the owner found
    // out on the first turn.
    //
    // The refusal on its own is NOT the event. It is a documented normal state
    // (a placeholder key, a plugin on its first boot, a provider entry this
    // same request writes later), and warning on it would put an amber line
    // under every ordinary save — a warning on the happy path is a warning
    // nobody reads, which is the failure this is meant to end rather than
    // repeat. What makes it an event is the ID being in no list the box has.
    const refuseThePrimary = (ref: string) =>
      vi.mocked(runOpenclawConfigSetBatch).mockRejectedValueOnce(
        new Error(
          `Cannot set model reference "${ref}" at agents.defaults.model.primary: Unable to refresh provider catalog`,
        ),
      );

    it("names an id that is in no catalogue this box has", async () => {
      // `openai/gpt-5` itself: the id TASK-705 is about, in a provider whose
      // curated catalogue the box carries in-process, so the answer does not
      // depend on an enumeration having run.
      refuseThePrimary("openai/gpt-5");
      const res = await configurePost(jsonRequest({
        provider: "openai",
        apiKey: "sk-test-openai-key",
        model: "gpt-5",
      }));
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body.success).toBe(true);
      // The id is named — a warning that does not say which one sends the
      // owner nowhere. Read off the batch rather than restated, so it is the
      // id actually written.
      const refusedOps = vi.mocked(runOpenclawConfigSetBatch).mock.calls[0][0] as Array<[string, string]>;
      const written = refusedOps.find(([p]) => p === "agents.defaults.model.primary")?.[1];
      expect(written).toBe("openai/gpt-5");
      expect(body.warning).toContain(written!);
      expect(body.warning).toContain("no model list");
    });

    it("stays quiet when the refused id is one the box does carry", async () => {
      // The cold start after this PR: `openai/gpt-5.4` is in OPENAI_MODELS, and
      // the refusal is the placeholder-key contract doing exactly what it is
      // documented to do. An amber line here is the false failure.
      refuseThePrimary("openai/gpt-5.4");
      const res = await configurePost(jsonRequest({
        provider: "openai",
        apiKey: "sk-test-openai-key",
      }));
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body.success).toBe(true);
      expect(body.warning).toBeUndefined();
    });

    it("stays quiet for a provider whose model list the box cannot know", async () => {
      // deepseek/llamacpp/ollama have no curated catalogue, and on a cold box
      // no enumeration either. UNKNOWN is not "this id does not exist" — the
      // ClawBox AI first-boot save is the single most common producer of the
      // refusal, and it is always over one of our own constants.
      refuseThePrimary("deepseek/deepseek-v4-flash");
      const res = await configurePost(jsonRequest({
        provider: "clawai",
        apiKey: "claw_token_abc",
      }));
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body.success).toBe(true);
      expect(body.warning).toBeUndefined();
    });

    it("still writes the primary past the refusal in every one of those cases", async () => {
      // The warning is a report, not a gate: whatever it decides, the box must
      // end up on the model the owner asked for.
      refuseThePrimary("openai/gpt-5");
      await configurePost(jsonRequest({
        provider: "openai",
        apiKey: "sk-test-openai-key",
        model: "gpt-5",
      }));
      expect(vi.mocked(setPrimaryModelWithoutCatalogValidation)).toHaveBeenCalledWith("openai/gpt-5");
    });
  });

  describe("how many openclaw processes first-run setup costs", () => {
    function invocationCount(): number {
      return (
        vi.mocked(runOpenclawConfigSet).mock.calls.length +
        vi.mocked(runOpenclawConfigSetBatch).mock.calls.length
      );
    }

    it("connects ClawBox AI in at most two CLI invocations", async () => {
      const res = await configurePost(jsonRequest({
        provider: "clawai",
        apiKey: "claw_token_abc",
      }));

      expect(res.status).toBe(200);
      expect(invocationCount()).toBeLessThanOrEqual(2);
    });

    it("saves the primary directly when OpenClaw 2's catalog refuses the reference", async () => {
      // v2 validates agents.defaults.model.primary against a live catalog
      // refresh; a placeholder key resolves zero models and refuses the whole
      // batch. The route must retry the batch without the primary and write
      // the primary itself, keeping the save-without-validating contract.
      vi.mocked(runOpenclawConfigSetBatch).mockRejectedValueOnce(
        new Error(
          'Cannot set model reference "deepseek/deepseek-v4-flash" at agents.defaults.model.primary: Unable to refresh provider catalog',
        ),
      );
      const res = await configurePost(jsonRequest({
        provider: "clawai",
        apiKey: "claw_token_abc",
      }));

      expect(res.status).toBe(200);
      const batches = vi.mocked(runOpenclawConfigSetBatch).mock.calls;
      // The refused batch and its retry lead; the flow may batch again later.
      expect(batches.length).toBeGreaterThanOrEqual(2);
      const firstOps = batches[0][0] as Array<[string, string]>;
      const primaryOp = firstOps.find(([p]) => p === "agents.defaults.model.primary");
      expect(primaryOp).toBeDefined();
      const retryPaths = (batches[1][0] as Array<[string, string]>).map(([p]) => p);
      expect(retryPaths).not.toContain("agents.defaults.model.primary");
      expect(vi.mocked(setPrimaryModelWithoutCatalogValidation)).toHaveBeenCalledWith(primaryOp?.[1]);
    });

    it("says nothing extra when the catalog accepted the primary", async () => {
      // A clean save must not grow a warning nobody needs.
      const res = await configurePost(jsonRequest({
        provider: "clawai",
        apiKey: "claw_token_abc",
      }));
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body.warning).toBeUndefined();
    });

    it("stores an API key through the CLI's auth store, key on stdin, no doctor", async () => {
      // OpenClaw 2 refuses a hand-written auth-profiles.json (legacy store);
      // `models auth paste-api-key` writes the running generation's store and
      // needs no migration afterwards — so doctor must NOT run here.
      const res = await configurePost(jsonRequest({
        provider: "clawai",
        apiKey: "claw_token_abc",
      }));
      expect(res.status).toBe(200);
      const paste = vi.mocked(spawnOpenclawCli).mock.calls.find(
        (call) => Array.isArray(call[0]) && call[0].includes("paste-api-key"),
      );
      expect(paste).toBeDefined();
      expect(paste?.[0]).not.toContain("claw_token_abc");
      expect((paste?.[1] as { stdinData?: string })?.stdinData).toContain("claw_token_abc");
      expect(vi.mocked(runOpenclawDoctorFix)).not.toHaveBeenCalled();
    });

    it("stores the device login's portal token the same way, and switches the running gateway without a stop", async () => {
      // `clawai/poll` posts the device login as `authMode: "subscription"`, but
      // what it hands over is the portal's API token. It used to take the OAuth
      // lane: a legacy auth-profiles.json, `doctor --fix` with the gateway
      // STOPPED, and the restart after it — a minute or two of "Connecting…"
      // for a profile the CLI paste replaced with the API key anyway.
      const hot = await import("@/lib/gateway-hot-apply");
      // The provider plugin is already on disk, so no plugin code arrives and
      // nothing in this save needs a restart.
      mockFs.access.mockResolvedValue(undefined);
      const res = await configurePost(jsonRequest({
        provider: "clawai",
        apiKey: "claw_token_abc",
        authMode: "subscription",
        clawaiTier: "flash",
      }));

      expect(res.status).toBe(200);
      expect((await res.json()).gatewayRestarting).toBeFalsy();
      const paste = vi.mocked(spawnOpenclawCli).mock.calls.find(
        (call) => Array.isArray(call[0]) && call[0].includes("paste-api-key"),
      );
      expect((paste?.[1] as { stdinData?: string })?.stdinData).toContain("claw_token_abc");
      // No OAuth bundle, no doctor, so no stop of the gateway.
      expect(vi.mocked(runOpenclawDoctorFix)).not.toHaveBeenCalled();
      expect(mockFs.writeFile.mock.calls.some(([file]) => String(file).includes("auth-profiles.json"))).toBe(false);
      // The metadata says what the store holds: an API key, never `oauth`.
      const commands = configSetCommands(vi.mocked(runOpenclawConfigSet), vi.mocked(runOpenclawConfigSetBatch));
      expect(commands.filter((c) => c.startsWith("config set auth.profiles.deepseek:default "))).toEqual(
        expect.not.arrayContaining([expect.stringContaining('"mode":"oauth"')]),
      );
      expect(commands).toContain('config set auth.profiles.deepseek:default {"provider":"deepseek","mode":"api_key"} --json');
      // Applied to the running gateway: confirmed live, never restarted.
      expect(hot.awaitGatewayHotApply).toHaveBeenCalledTimes(1);
      expect(mockRestartGateway).not.toHaveBeenCalled();
    });

    it("fails closed when OpenClaw 2 doctor rejects before creating a migrated sibling", async () => {
      // The early failure is the dangerous case: there is no .migrated-* file
      // yet, but the legacy auth-profiles.json we just wrote still prevents an
      // OpenClaw 2 gateway from starting.
      // Persistent, not Once: a doctor that failed is run a second time before
      // the save gives up (SUP-1023), and a second run that completed would be
      // a different test.
      vi.mocked(runOpenclawDoctorFix).mockRejectedValue(new Error("doctor stopped before migration"));
      legacyFileStaysOnDisk();
      vi.mocked(spawnOpenclawCli).mockResolvedValueOnce("OpenClaw 2026.8.1 (test)\n");
      mockFs.readdir.mockResolvedValueOnce([]);

      const res = await configurePost(jsonRequest({
        provider: "anthropic",
        apiKey: ANTHROPIC_OAUTH_ACCESS,
        authMode: "subscription",
        refreshToken: "refresh-token",
        expiresIn: 3600,
      }));
      const body = await res.json();

      expect(res.status).toBe(502);
      expect(body.error).toMatch(/Credential migration failed/);
      const versionCall = vi.mocked(spawnOpenclawCli).mock.calls.find(
        (call) => Array.isArray(call[0]) && call[0].includes("--version"),
      );
      expect(versionCall?.[0]).toEqual(["--version"]);
      expect(versionCall?.[1]).toEqual(expect.objectContaining({ captureStdout: true }));
      expect(vi.mocked(runOpenclawConfigSetBatch)).not.toHaveBeenCalled();
      expect(mockFs.rename).toHaveBeenCalledWith(
        expect.stringMatching(/auth-profiles\.json$/),
        expect.stringMatching(/auth-profiles\.json\.failed-/),
      );
    });

    it("names the exec-approvals blocker instead of advising the command it blocks", async () => {
      // TASK-741. A legacy exec-approvals file makes the core's own gate throw
      // on the file's PRESENCE, so `doctor --fix` exits 1 having migrated
      // nothing and its last line asks for the command that just ran. The
      // migration still FAILED — the legacy auth-profiles.json this route wrote
      // is what stops an OpenClaw 2 gateway from starting — so the rollback is
      // unchanged and deliberately so. What changes is that the owner is told
      // the cause and an action he can take, rather than being sent to a
      // Terminal command that is blocked for exactly this reason.
      vi.mocked(runOpenclawDoctorFix).mockResolvedValueOnce("blocked-by-legacy-exec-approvals");
      vi.mocked(spawnOpenclawCli).mockResolvedValueOnce("OpenClaw 2026.8.1 (test)\n");
      mockFs.readdir.mockResolvedValueOnce([]);

      const res = await configurePost(jsonRequest({
        provider: "anthropic",
        apiKey: ANTHROPIC_OAUTH_ACCESS,
        authMode: "subscription",
        refreshToken: "refresh-token",
        expiresIn: 3600,
      }));
      const body = await res.json();

      expect(res.status).toBe(502);
      expect(body.error).toMatch(/legacy exec-approvals file/i);
      // The advice that could not work is gone from this arm.
      expect(body.error).not.toMatch(/run 'openclaw doctor --fix' from the Terminal/i);
      // …and honest about the one case the boot path cannot clear on its own,
      // which is the difference between an owner who restarts once and one who
      // restarts for ever.
      expect(body.error).toMatch(/unless it holds approvals of yours/i);
      expect(body.error).toMatch(/move aside by hand/i);
      // Fail closed, exactly as before: the legacy file does not stay behind.
      expect(mockFs.rename).toHaveBeenCalledWith(
        expect.stringMatching(/auth-profiles\.json$/),
        expect.stringMatching(/auth-profiles\.json\.failed-/),
      );
    });

    it("names the ownership refusal instead of advising the command it blocks", async () => {
      // The refusal a real box met: with the gateway running as the ClawBox
      // SYSTEM unit, the core could not confirm who owns it and `doctor --fix`
      // never entered maintenance — so EVERY subscription sign-in on that box
      // rolled back. ClawBox now declares itself the supervisor, which leaves
      // an older core as the only way here, and "run `openclaw doctor --fix`
      // from the Terminal" is advice for the command that just refused: the
      // owner had already stopped the unit and it changed nothing.
      vi.mocked(runOpenclawDoctorFix).mockResolvedValueOnce("blocked-by-service-ownership");
      vi.mocked(spawnOpenclawCli).mockResolvedValueOnce("OpenClaw 2026.9.3 (test)\n");
      mockFs.readdir.mockResolvedValueOnce([]);

      const res = await configurePost(jsonRequest({
        provider: "anthropic",
        apiKey: ANTHROPIC_OAUTH_ACCESS,
        authMode: "subscription",
        refreshToken: "refresh-token",
        expiresIn: 3600,
      }));
      const body = await res.json();

      expect(res.status).toBe(502);
      expect(body.error).toMatch(/could not confirm that ClawBox manages the gateway service/i);
      expect(body.error).toMatch(/install the latest device update/i);
      // The advice that could not work is gone from this arm too.
      expect(body.error).not.toMatch(/run 'openclaw doctor --fix' from the Terminal/i);
      expect(body.error).not.toMatch(/stop it through its service owner/i);
      // Fail closed, exactly as before: a migration that did not happen still
      // leaves a legacy store an OpenClaw 2 gateway refuses to hydrate, so the
      // file this route wrote does not stay behind.
      expect(mockFs.rename).toHaveBeenCalledWith(
        expect.stringMatching(/auth-profiles\.json$/),
        expect.stringMatching(/auth-profiles\.json\.failed-/),
      );
    });

    it("keeps the legacy store on a pre-SQLite box when doctor refuses on ownership", async () => {
      // The other half of "fail closed only when it must": on a generation
      // whose auth store IS this file, an ownership refusal migrated nothing
      // and nothing needed migrating. Rolling the sign-in back there would
      // throw away a credential that was already in the right place.
      //
      // A REAL date-version, because that is what the generation check parses:
      // an unparseable one is an unknown generation, which fails closed by
      // design and would make this case pass for the wrong reason.
      vi.mocked(runOpenclawDoctorFix).mockResolvedValueOnce("blocked-by-service-ownership");
      vi.mocked(spawnOpenclawCli).mockResolvedValueOnce("OpenClaw 2026.7.9 (test)\n");
      mockFs.readdir.mockResolvedValueOnce([]);

      await configurePost(jsonRequest({
        provider: "anthropic",
        apiKey: ANTHROPIC_OAUTH_ACCESS,
        authMode: "subscription",
        refreshToken: "refresh-token",
        expiresIn: 3600,
      }));

      // The rollback itself is the behaviour under test, not the status: the
      // v1/v2 judgement decides whether the file this route wrote is archived,
      // and on v1 it must stay exactly where it is.
      expect(mockFs.rename).not.toHaveBeenCalledWith(
        expect.stringMatching(/auth-profiles\.json$/),
        expect.stringMatching(/auth-profiles\.json\.failed-/),
      );
    });

    it("leaves an ABSENT doctor mock inert, which dozens of suites depend on", async () => {
      // The inertness these outcomes are RETURNED for. `undefined` is not in
      // the type — it is what an omitted member answers under the hand-written
      // factories that replace this module across the suite — and treating it
      // as a refusal turned every one of their ordinary saves into a 502.
      vi.mocked(runOpenclawDoctorFix).mockResolvedValueOnce(undefined as never);
      mockFs.readdir.mockResolvedValueOnce([]);

      const res = await configurePost(jsonRequest({
        provider: "anthropic",
        apiKey: ANTHROPIC_OAUTH_ACCESS,
        authMode: "subscription",
        refreshToken: "refresh-token",
        expiresIn: 3600,
      }));

      expect(res.status).toBe(200);
      expect(mockFs.rename).not.toHaveBeenCalledWith(
        expect.stringMatching(/auth-profiles\.json$/),
        expect.stringMatching(/auth-profiles\.json\.failed-/),
      );
    });

    it("fails closed on an outcome it has never heard of", async () => {
      // The other side of that exemption, and the reason it is spelt
      // `!== undefined && !== "completed"` rather than a list of the blocked
      // names: an outcome added to the union later is not proof the migration
      // ran, so it rolls back by default instead of answering 200. The generic
      // sentence is the right one — this branch cannot describe a cause it does
      // not know.
      vi.mocked(runOpenclawDoctorFix).mockResolvedValueOnce("blocked-by-something-new" as never);
      vi.mocked(spawnOpenclawCli).mockResolvedValueOnce("OpenClaw 2026.9.3 (test)\n");
      mockFs.readdir.mockResolvedValueOnce([]);

      const res = await configurePost(jsonRequest({
        provider: "anthropic",
        apiKey: ANTHROPIC_OAUTH_ACCESS,
        authMode: "subscription",
        refreshToken: "refresh-token",
        expiresIn: 3600,
      }));
      const body = await res.json();

      expect(res.status).toBe(502);
      expect(body.error).toMatch(/Credential migration failed/);
      expect(mockFs.rename).toHaveBeenCalledWith(
        expect.stringMatching(/auth-profiles\.json$/),
        expect.stringMatching(/auth-profiles\.json\.failed-/),
      );
    });

    it("still sends every OTHER doctor failure to the generic advice", async () => {
      // The half that must not move: a doctor that failed for any other reason
      // is a state the owner can act on with the command, and this arm is what
      // keeps the new sentence from swallowing it.
      vi.mocked(runOpenclawDoctorFix).mockRejectedValue(new Error("doctor exploded"));
      legacyFileStaysOnDisk();
      vi.mocked(spawnOpenclawCli).mockResolvedValueOnce("OpenClaw 2026.8.1 (test)\n");
      mockFs.readdir.mockResolvedValueOnce([]);

      const res = await configurePost(jsonRequest({
        provider: "anthropic",
        apiKey: ANTHROPIC_OAUTH_ACCESS,
        authMode: "subscription",
        refreshToken: "refresh-token",
        expiresIn: 3600,
      }));
      const body = await res.json();

      expect(res.status).toBe(502);
      expect(body.error).toMatch(/run 'openclaw doctor --fix' from the Terminal/i);
      expect(body.error).not.toMatch(/exec-approvals/i);
    });

    const subscriptionSignIn = () => jsonRequest({
      provider: "anthropic",
      apiKey: ANTHROPIC_OAUTH_ACCESS,
      authMode: "subscription",
      refreshToken: "refresh-token",
      expiresIn: 3600,
    });

    it.each(["gateway-not-stopped", "gateway-still-stopping"] as const)(
      "says the assistant was busy, and gives no Terminal advice, when doctor answers %s",
      async (outcome) => {
        // Doctor refused to run beside a gateway that was not down (another
        // surface restarted it, or its stop was still draining). The migration
        // did not happen, so the sign-in still rolls back; "run doctor from the
        // Terminal" is advice for a command that was deliberately not run.
        vi.mocked(runOpenclawDoctorFix).mockResolvedValueOnce(outcome);
        vi.mocked(spawnOpenclawCli).mockResolvedValueOnce("OpenClaw 2026.9.3 (test)\n");
        mockFs.readdir.mockResolvedValueOnce([]);

        const res = await configurePost(subscriptionSignIn());
        const body = await res.json();

        expect(res.status).toBe(502);
        expect(body.error).toMatch(/busy restarting/i);
        expect(body.error).toMatch(/sign in again in a few minutes/i);
        expect(body.error).not.toMatch(/Terminal/i);
        expect(mockFs.rename).toHaveBeenCalledWith(
          expect.stringMatching(/auth-profiles\.json$/),
          expect.stringMatching(/auth-profiles\.json\.failed-/),
        );
      },
    );

    it.each(["gateway-still-stopping", "gateway-not-stopped"] as const)(
      "only asks for the restore when doctor answered %s",
      async (outcome) => {
        // systemd queues the restart behind the job still running (a drain,
        // another surface's restart); waiting that job out with the usual
        // 60 s client would answer past the tunnel's cut.
        vi.mocked(runOpenclawDoctorFix).mockResolvedValueOnce(outcome);
        vi.mocked(spawnOpenclawCli).mockResolvedValueOnce("OpenClaw 2026.9.3 (test)\n");
        mockFs.readdir.mockResolvedValueOnce([]);

        await configurePost(subscriptionSignIn());

        expect(mockRestartGateway).toHaveBeenCalledWith(
          expect.objectContaining({ awaitReady: false, restartClientMs: 5_000, restartSettleMs: 0 }),
        );
      },
    );

    it("does not send the owner to press Restart over a restart systemd already holds", async () => {
      vi.mocked(runOpenclawDoctorFix).mockResolvedValueOnce("gateway-still-stopping");
      vi.mocked(spawnOpenclawCli).mockResolvedValueOnce("OpenClaw 2026.9.3 (test)\n");
      mockFs.readdir.mockResolvedValueOnce([]);
      // What restartGateway throws for a restart still in flight (the real
      // class's name; this suite's factory does not carry the class).
      mockRestartGateway.mockRejectedValueOnce(Object.assign(
        new Error("the gateway is still restarting (clawbox-gateway.service has not finished after 0s more)"),
        { name: "GatewayNotReadyError" },
      ));
      const quiet = vi.spyOn(console, "warn").mockImplementation(() => {});

      const res = await configurePost(subscriptionSignIn());
      const body = await res.json();
      quiet.mockRestore();

      expect(res.status).toBe(502);
      expect(body.error).toMatch(/busy restarting/i);
      expect(body.error).not.toMatch(/offline until the gateway restarts/);
    });

    it("keeps the legacy best-effort doctor behavior on an explicit OpenClaw 1 binary", async () => {
      vi.mocked(runOpenclawDoctorFix).mockRejectedValue(new Error("v1 doctor unavailable"));
      legacyFileStaysOnDisk();
      vi.mocked(spawnOpenclawCli).mockResolvedValueOnce("OpenClaw 2026.7.9 (test)\n");
      mockFs.readdir.mockResolvedValueOnce([]);

      const res = await configurePost(jsonRequest({
        provider: "anthropic",
        apiKey: ANTHROPIC_OAUTH_ACCESS,
        authMode: "subscription",
        refreshToken: "refresh-token",
        expiresIn: 3600,
      }));

      expect(res.status).toBe(200);
      expect(vi.mocked(runOpenclawConfigSetBatch)).toHaveBeenCalled();
    });

    it("propagates a serialized direct-write failure instead of claiming success", async () => {
      // The narrow helper owns the strict read and cross-process lock. Any
      // refusal there must stop the route rather than claim a configured model.
      vi.mocked(runOpenclawConfigSetBatch).mockRejectedValueOnce(
        new Error('Cannot set model reference "deepseek/deepseek-v4-flash" at agents.defaults.model.primary: Unable to refresh provider catalog'),
      );
      vi.mocked(setPrimaryModelWithoutCatalogValidation).mockRejectedValueOnce(
        new Error("openclaw.json does not contain a configuration object"),
      );

      const res = await configurePost(jsonRequest({
        provider: "clawai",
        apiKey: "claw_token_abc",
      }));

      expect(res.status).toBe(500);
      expect(vi.mocked(setPrimaryModelWithoutCatalogValidation)).toHaveBeenCalledOnce();
    });

    it("still writes every key the old sequence wrote", async () => {
      await configurePost(jsonRequest({ provider: "clawai", apiKey: "claw_token_abc" }));

      const paths = configSetCalls(
        vi.mocked(runOpenclawConfigSet),
        vi.mocked(runOpenclawConfigSetBatch),
      ).map((call) => call.path);

      for (const expected of [
        "auth.profiles.deepseek:default",
        "agents.defaults.model.primary",
        "gateway.auth.mode",
        "gateway.auth.token",
        "models.providers.deepseek",
        "models.mode",
        "agents.defaults.imageModel",
        // The ClawBox AI image endpoint, on its OWN provider id: an apiKey on
        // `models.providers.openai` pins that provider to API-key auth and
        // hides a ChatGPT sign-in (see CLAWBOX_AI_IMAGE_PROVIDER).
        "models.providers.litellm.apiKey",
        "models.providers.litellm.baseUrl",
        "agents.defaults.mediaModels.image",
        "agents.defaults.model.fallbacks",
      ]) {
        expect(paths).toContain(expected);
      }
    });

    it("provisions ClawBox AI once, not twice", async () => {
      await configurePost(jsonRequest({ provider: "clawai", apiKey: "claw_token_abc" }));

      const paths = configSetCalls(
        vi.mocked(runOpenclawConfigSet),
        vi.mocked(runOpenclawConfigSetBatch),
      ).map((call) => call.path);

      // The expensive ones. Each of these used to be written twice.
      expect(paths.filter((p) => p === "models.providers.deepseek")).toHaveLength(1);
      expect(paths.filter((p) => p === "models.providers.litellm.apiKey")).toHaveLength(1);
      expect(paths.filter((p) => p === "agents.defaults.mediaModels.image")).toHaveLength(1);
      // Two, not one: the generic auth-profile step and the ClawBox AI step
      // both name this path, with the same value. That overlap predates this
      // change (it used to make three) and removing it is a different edit.
      expect(paths.filter((p) => p === "auth.profiles.deepseek:default")).toHaveLength(2);
    });

    it("takes the local model as the fallback without a second ClawBox AI pass", async () => {
      // The other branch of the same decision: when the box already has a local
      // model, the fallback slot names it instead of ClawBox AI — and that has
      // to be decided BEFORE the batch, or we are back to two passes.
      mockGetAll.mockResolvedValue({
        local_ai_configured: true,
        local_ai_model: "ollama/llama3.2:3b",
      });

      const res = await configurePost(jsonRequest({
        provider: "clawai",
        apiKey: "claw_token_abc",
      }));

      expect(res.status).toBe(200);
      const calls = configSetCalls(
        vi.mocked(runOpenclawConfigSet),
        vi.mocked(runOpenclawConfigSetBatch),
      );
      expect(calls.find((c) => c.path === "agents.defaults.model.fallbacks")?.value)
        .toBe(JSON.stringify(["ollama/llama3.2:3b"]));
      expect(calls.filter((c) => c.path === "models.providers.deepseek")).toHaveLength(1);
      expect(invocationCount()).toBeLessThanOrEqual(2);
    });

    it("does not fail the connect when only the fallback write fails", async () => {
      // The fallback used to be written inside ensureFallbackModel's try/catch,
      // so it could never fail the request. Batching it alongside the required
      // writes must not quietly promote it to fatal.
      failConfigSetsMatching(
        vi.mocked(runOpenclawConfigSet),
        vi.mocked(runOpenclawConfigSetBatch),
        (path) => path === "agents.defaults.model.fallbacks",
        () => new Error("fallback write exploded"),
      );

      const res = await configurePost(jsonRequest({
        provider: "clawai",
        apiKey: "claw_token_abc",
      }));

      expect(res.status).toBe(200);
      const paths = configSetCalls(
        vi.mocked(runOpenclawConfigSet),
        vi.mocked(runOpenclawConfigSetBatch),
      ).map((call) => call.path);
      expect(paths).toContain("models.providers.deepseek");
    });

    it("still fails the connect when the LOCAL fallback write fails", async () => {
      // The mirror of the test above, and the reason the two are written
      // separately. A local fallback was written before ensureFallbackModel's
      // try block and so was fatal; the ClawBox AI one was written inside it
      // and only warned. Batching them into one call must not quietly level
      // that difference in either direction.
      mockGetAll.mockResolvedValue({
        local_ai_configured: true,
        local_ai_model: "ollama/llama3.2:3b",
      });
      failConfigSetsMatching(
        vi.mocked(runOpenclawConfigSet),
        vi.mocked(runOpenclawConfigSetBatch),
        (path) => path === "agents.defaults.model.fallbacks",
        () => new Error("fallback write exploded"),
      );

      const res = await configurePost(jsonRequest({
        provider: "clawai",
        apiKey: "claw_token_abc",
      }));

      expect(res.status).toBe(500);
    });
  });

  // OpenClaw 2 validates a model reference on `config set` against the
  // captured catalogs of the ENABLED plugins, and an older gate switched the
  // anthropic plugin off on every switch away from Claude. This route wrote
  // the primary in its batch FIRST and enabled the plugin at step 8b — so on a
  // box whose last primary was ClawBox AI / OpenAI / Google, a Claude save had
  // its batch refused with `Unknown model: anthropic/claude-sonnet-5` and fell
  // through to the direct-write fallback: a "success" whose primary the CLI
  // had just refused. The enable now rides in the SAME batch, ahead of the
  // primary: the core applies a batch to one snapshot and validates the
  // references afterwards, so one spawn does both, and a refused batch leaves
  // the flag as it was.
  describe("the anthropic plugin around the primary write", () => {
    const UNKNOWN_MODEL =
      'Cannot set model reference "anthropic/claude-opus-5-6" at agents.defaults.model.primary: '
      + "Unknown model: anthropic/claude-opus-5-6. Run openclaw models list to list available models.";
    const ENABLE_OP = ["plugins.entries.anthropic.enabled", "true", "--json"];

    /** Where in vitest's global call sequence the first call `pick` accepts sits. */
    function orderOf(mock: Mock, pick: (args: unknown[]) => boolean = () => true): number {
      const index = mock.mock.calls.findIndex((args) => pick(args));
      expect(index).toBeGreaterThanOrEqual(0);
      return mock.mock.invocationCallOrder[index];
    }

    const carriesAnthropicPrimary = (op: string[]) =>
      op[0] === "agents.defaults.model.primary" && String(op[1]).startsWith("anthropic/");
    const isEnable = (op: string[]) => op[0] === ENABLE_OP[0] && op[1] === "true";

    /**
     * The CLI as a 2026.8.1 box answers it: the anthropic plugin is OFF (an
     * older gate switched it off on the last switch away from Claude) and a
     * batch carrying an `anthropic/*` primary is refused unless the same batch
     * switches the plugin on ahead of it.
     */
    function refuseAnthropicPrimaryUnlessEnabledFirst() {
      vi.mocked(runOpenclawConfigSet).mockImplementation(async (args) => {
        if (carriesAnthropicPrimary(args)) throw new Error(UNKNOWN_MODEL);
      });
      vi.mocked(runOpenclawConfigSetBatch).mockImplementation(async (ops) => {
        const enableIdx = ops.findIndex(isEnable);
        const primaryIdx = ops.findIndex(carriesAnthropicPrimary);
        if (primaryIdx >= 0 && !(enableIdx >= 0 && enableIdx < primaryIdx)) throw new Error(UNKNOWN_MODEL);
      });
    }

    it.each([
      ["a Claude subscription", { apiKey: ANTHROPIC_OAUTH_ACCESS, authMode: "subscription", refreshToken: "refresh-token", expiresIn: 3600 }],
      ["an Anthropic API key", { apiKey: "sk-ant-test123" }],
    ])("switches the plugin on in the SAME batch as the primary, ahead of it, for %s", async (_label, body) => {
      refuseAnthropicPrimaryUnlessEnabledFirst();

      const res = await configurePost(jsonRequest({ provider: "anthropic", ...body }));
      expect(res.status).toBe(200);

      // The reference went through the CLI's own validation. The direct-write
      // fallback exists for an EMPTY catalog (placeholder key, first boot);
      // taken here it would have masked exactly this ordering bug.
      expect(vi.mocked(setPrimaryModelWithoutCatalogValidation)).not.toHaveBeenCalled();
      const batch = vi.mocked(runOpenclawConfigSetBatch).mock.calls.find(([ops]) => ops.some(carriesAnthropicPrimary));
      expect(batch).toBeDefined();
      const ops = batch![0];
      expect(ops.findIndex(isEnable)).toBeGreaterThanOrEqual(0);
      expect(ops.findIndex(isEnable)).toBeLessThan(ops.findIndex(carriesAnthropicPrimary));
      expect(vi.mocked(runOpenclawConfigSet).mock.calls.some(([args]) => isEnable(args))).toBe(false);

      // The OFF half of the gate stays after the write (a no-op for Anthropic,
      // but its place is what keeps a live primary's plugin on), and what makes
      // the gateway serve the save — the hot-apply wait, or the restart a
      // subscription sign-in's credential migration still needs — has to come
      // after all of it.
      const writtenAt = orderOf(vi.mocked(runOpenclawConfigSetBatch), (args) => (args[0] as string[][]).some(carriesAnthropicPrimary));
      const gatedAt = orderOf(vi.mocked(setProviderPlugins), (args) => args[0] === "anthropic");
      expect(writtenAt).toBeLessThan(gatedAt);
      const hot = await import("@/lib/gateway-hot-apply");
      const settledAt = "authMode" in body
        ? orderOf(mockRestartGateway)
        : orderOf(vi.mocked(hot.awaitGatewayHotApply));
      expect(gatedAt).toBeLessThan(settledAt);
    });

    it("re-lands the enable with the rest of the batch when the catalog refuses the primary", async () => {
      // The empty-catalog fallback retries the batch WITHOUT the primary and
      // writes the primary directly; the enable is not the primary, so it
      // rides the retry — the plugin is on for the model the direct write
      // then names.
      vi.mocked(runOpenclawConfigSetBatch).mockRejectedValueOnce(new Error(UNKNOWN_MODEL));
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

      const res = await configurePost(jsonRequest({ provider: "anthropic", apiKey: "sk-ant-test123" }));
      expect(res.status).toBe(200);
      expect(vi.mocked(setPrimaryModelWithoutCatalogValidation)).toHaveBeenCalledWith("anthropic/claude-opus-5-6");
      const batches = vi.mocked(runOpenclawConfigSetBatch).mock.calls;
      expect(batches.length).toBeGreaterThanOrEqual(2);
      const retry = batches[1][0];
      expect(retry.some(isEnable)).toBe(true);
      expect(retry.some(carriesAnthropicPrimary)).toBe(false);
      expect(warn.mock.calls.map(([first]) => String(first)).some((line) => line.includes("Primary written directly"))).toBe(true);
    });
  });

  describe("ClawBox AI's plugin on a core ClawHub has no build for (TASK-1302)", () => {
    // The 4.1 box: core 2026.9.4, which ClawHub answers "Version not found"
    // for, while npm carries the build.
    const PINNED = "clawhub:@openclaw/deepseek-provider@2026.9.4";
    const NPM_PINNED = "npm:@openclaw/deepseek-provider@2026.9.4";
    const UNPINNED = "clawhub:@openclaw/deepseek-provider";

    function registriesRefuse(specs: string[]) {
      vi.mocked(spawnOpenclawCli).mockImplementation(async (args: string[]) => {
        if (args[0] === "--version") return "OpenClaw 2026.9.4 (3a9d69d)\n";
        if (args[0] === "plugins" && args[1] === "install" && specs.includes(args[2])) {
          throw new Error(`Version not found on ClawHub: ${args[2].replace(/^[a-z]+:/, "")}.`);
        }
        return "";
      });
    }

    const installs = () => vi.mocked(spawnOpenclawCli).mock.calls
      .filter(([args]) => args[0] === "plugins" && args[1] === "install")
      .map(([args]) => args.join(" "));

    it("installs the core's build from npm and takes the Repair needed row away", async () => {
      registriesRefuse([PINNED]);

      const res = await configurePost(jsonRequest({ provider: "clawai", apiKey: "portal-token-123" }));

      expect(res.status).toBe(200);
      expect(installs()).toEqual([
        `plugins install ${PINNED} --accept-capabilities`,
        `plugins install ${NPM_PINNED} --force --accept-capabilities`,
      ]);
      const { clearPluginRepair } = await import("@/lib/plugin-repair");
      expect(vi.mocked(clearPluginRepair)).toHaveBeenCalledWith("deepseek");
    });

    // The board's TEST 2 row: filed by a 4.1 boot with `disabled: false`, while
    // the entry is an explicit `false` (what `plugins uninstall deepseek`
    // leaves). `plugins install` keeps that `false`, so clearing the row on the
    // install alone left ClawBox AI off with no row for any boot to act on.
    const deepseekEnable = () => vi.mocked(runOpenclawConfigSet).mock.calls
      .filter(([args]) => (args as string[])[0] === 'plugins.entries["deepseek"].enabled');

    it("switches ClawBox AI's plugin on for its row even when the row says ClawBox never switched it off", async () => {
      registriesRefuse([PINNED]);
      const { readPluginRepairs, clearPluginRepair } = await import("@/lib/plugin-repair");
      vi.mocked(readPluginRepairs).mockResolvedValueOnce({
        deepseek: {
          id: "deepseek", stage: "install", atMs: 1790685915162, disabled: false, spec: PINNED,
          reason: "openclaw plugins install exited 1: Version not found on ClawHub: @openclaw/deepseek-provider@2026.9.4.",
        },
      });

      const res = await configurePost(jsonRequest({ provider: "clawai", apiKey: "portal-token-123" }));

      expect(res.status).toBe(200);
      expect(deepseekEnable().map(([args]) => args)).toEqual([
        ['plugins.entries["deepseek"].enabled', "true", "--strict-json"],
      ]);
      // Switched on FIRST, then the row goes.
      expect(vi.mocked(runOpenclawConfigSet).mock.invocationCallOrder[
        vi.mocked(runOpenclawConfigSet).mock.calls.findIndex(([args]) => (args as string[])[0] === 'plugins.entries["deepseek"].enabled')
      ]).toBeLessThan(vi.mocked(clearPluginRepair).mock.invocationCallOrder[0]);
    });

    it("leaves the entry alone when no row asks for the plugin — an entry that is off is the owner's", async () => {
      registriesRefuse([PINNED]);
      const { readPluginRepairs } = await import("@/lib/plugin-repair");
      vi.mocked(readPluginRepairs).mockResolvedValueOnce({});

      const res = await configurePost(jsonRequest({ provider: "clawai", apiKey: "portal-token-123" }));

      expect(res.status).toBe(200);
      expect(deepseekEnable()).toEqual([]);
    });

    it("leaves the row in place when no registry can serve it, and still connects the provider", async () => {
      registriesRefuse([PINNED, NPM_PINNED, UNPINNED]);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

      const res = await configurePost(jsonRequest({ provider: "clawai", apiKey: "portal-token-123" }));

      expect(res.status).toBe(200);
      expect(installs()).toHaveLength(3);
      const { clearPluginRepair } = await import("@/lib/plugin-repair");
      expect(vi.mocked(clearPluginRepair)).not.toHaveBeenCalled();
      expect(warn.mock.calls.some(([first]) => String(first).includes("deepseek provider plugin install did not complete")))
        .toBe(true);
      warn.mockRestore();
    });
  });

  /**
   * The Claude sign-in incident of 2026-10-10. `doctor --fix` answered
   * "completed" over a migration that only ADDS profile ids: for an id the
   * store already held it kept the stored profile — on that box a failed OAuth
   * refresh fence — and archived the file this route had written. "completed"
   * was the route's only proof, so it answered 200 to 7 of 8 sign-ins while
   * every chat turn died with "No API key found for provider anthropic".
   *
   * The route now asks the gateway's own store what it holds, replaces it in
   * place when that is not the sign-in, and refuses when it still is not.
   */
  describe("a Claude sign-in and what the gateway's auth store holds afterwards", () => {
    // Placeholders in the real ones' shape — this repository is public.
    const ACCESS = "sk-ant-oat01-FAKE-access-token-for-tests";
    const REFRESH = "sk-ant-ort01-FAKE-refresh-token-for-tests";
    const PROFILE = "anthropic:default";
    // ONE sentence for every refusal, and it claims nothing about what the
    // store was left holding: a replace that committed and could not be read
    // back stays committed, so "nothing was changed" was false on that exit.
    const NOT_STORED = "The sign-in was accepted, but this device could not confirm that its assistant stored it,"
      + " so the setup was not finished. Sign in again; if it is refused again, restart the device and retry.";

    type Held = Extract<GatewayAuthProfileRead, { kind: "present" }>;
    /** What the box of the incident held: core's inert markers, `expires: 1`, made terminal. */
    const FENCE: Partial<Held> = { fingerprint: null, refreshFingerprint: null, expires: 1, fenced: true, fence: "failed" };
    /** The same markers while a renewal is in flight — no sign-in either, with the gateway stopped. */
    const PENDING_FENCE: Partial<Held> = { ...FENCE, fence: "pending" };
    /** An earlier sign-in, or another account's. */
    const ANOTHER: Partial<Held> = {
      fingerprint: "0123456789abcdef",
      refreshFingerprint: "fedcba9876543210",
      expires: 1_790_000_000_000,
    };

    const mockRead = vi.mocked(readGatewayAuthProfile);
    const mockPut = vi.mocked(putGatewayOAuthProfile);

    beforeEach(() => {
      // For this block only: vitest.config's `mockReset` hands every other
      // case in the file its inert `undefined` back.
      vi.mocked(runOpenclawDoctorFix).mockResolvedValue("completed");
    });

    function signIn(body: Record<string, unknown> = {}) {
      return jsonRequest({
        provider: "anthropic",
        apiKey: ACCESS,
        authMode: "subscription",
        refreshToken: REFRESH,
        expiresIn: 3600,
        ...body,
      });
    }

    /** The bundle this request wrote to auth-profiles.json: what the migration was handed. */
    function fileBundle(): GatewayOAuthBundle {
      const write = mockFs.writeFile.mock.calls.find(([file]) => String(file).includes("auth-profiles.json"));
      return JSON.parse(write?.[1] as string).profiles[PROFILE];
    }

    /**
     * The store holding exactly that bundle, or `instead` of it. Built from
     * the file at the moment the route ASKS, because `expires` is this
     * request's own clock and no fixture can know it beforehand.
     */
    function holding(instead: Partial<Held> = {}): GatewayAuthProfileRead {
      const bundle = fileBundle();
      return {
        kind: "present",
        store: "shared",
        type: "oauth",
        fingerprint: tokenFingerprint(bundle.access),
        refreshFingerprint: tokenFingerprint(bundle.refresh),
        expires: bundle.expires,
        fenced: false,
        fence: null,
        storeUpdatedAtMs: Date.now(),
        ...instead,
      };
    }

    /** One COPY of a profile, as `sharedCopy` carries the shared row's: this sign-in, or `instead` of it. */
    function copy(instead: Partial<Held> = {}): NonNullable<Held["sharedCopy"]> {
      const { type, fingerprint, refreshFingerprint, expires, fenced, fence } = holding(instead) as Held;
      return { type, fingerprint, refreshFingerprint, expires, fenced, fence };
    }

    /** Every line the request logged at `level`, one string per call. */
    function logged(spy: { mock: { calls: unknown[][] } }): string[] {
      return spy.mock.calls.map((args) => args.map(String).join(" "));
    }

    /** Every `[configure]` warning of the request, one string per line. */
    function warnings(warn: { mock: { calls: unknown[][] } }): string[] {
      return warn.mock.calls.map((args) => args.map(String).join(" "));
    }

    function primaryWasWritten(): boolean {
      return configSetCommands(vi.mocked(runOpenclawConfigSet), vi.mocked(runOpenclawConfigSetBatch))
        .some((command) => command.startsWith("config set agents.defaults.model.primary anthropic/"));
    }

    describe("the gateway is the sign-in's for its migration", () => {
      // The Anthropic account pool stops and starts the gateway on its own
      // clock. On 2026-12-20 its window opened six minutes into a ChatGPT
      // sign-in's doctor, started the gateway beside it, and the sign-in's
      // config writes were refused as "still starting". The pool's sync and
      // `withOpenclawGatewayStopped` both read this ownership.
      async function migrations(): Promise<number> {
        return (await import("@/lib/openclaw-offline-ownership")).offlineOwnership().migrations;
      }

      it("holds it from before doctor until the restart it issued is answered", async () => {
        mockRead.mockImplementation(() => holding());
        const during: number[] = [];
        vi.mocked(runOpenclawDoctorFix).mockImplementation(async () => {
          during.push(await migrations());
          return "completed";
        });
        let answered: (back: boolean) => void = () => {};
        const hot = await import("@/lib/gateway-hot-apply");
        vi.mocked(hot.restartGatewayAnsweringEarly).mockResolvedValueOnce({
          back: new Promise<boolean>((resolve) => { answered = resolve; }),
        } as Awaited<ReturnType<typeof hot.restartGatewayAnsweringEarly>>);

        const res = await configurePost(signIn());

        expect(res.status).toBe(200);
        expect(during).toEqual([1]);
        // Answered early, the gateway still coming up: the pool must not stop it yet.
        expect(await migrations()).toBe(1);
        answered(true);
        await vi.waitFor(async () => expect(await migrations()).toBe(0));
      });

      it("lets it go after the restore when the sign-in is rolled back", async () => {
        vi.mocked(runOpenclawDoctorFix).mockResolvedValueOnce("gateway-still-stopping");
        const quiet = [vi.spyOn(console, "warn"), vi.spyOn(console, "error")].map((spy) => spy.mockImplementation(() => {}));
        const heldAtRestore: number[] = [];
        mockRestartGateway.mockImplementationOnce(async () => {
          heldAtRestore.push(await migrations());
        });

        const res = await configurePost(signIn());
        quiet.forEach((spy) => spy.mockRestore());

        expect(res.status).toBe(502);
        expect(heldAtRestore).toEqual([1]);
        expect(await migrations()).toBe(0);
      });

      it("asks doctor to wait a slow stop out only for a save that runs as a background task", async () => {
        mockRead.mockImplementation(() => holding());
        (await import("@/lib/background-tasks")).resetBackgroundTasksForTests();

        expect((await configurePost(signIn())).status).toBe(200);
        expect(vi.mocked(runOpenclawDoctorFix).mock.calls.at(-1)).toEqual([]);

        const started = await configurePost(signIn({ background: true }));
        expect(started.status).toBe(202);
        const { taskId } = await started.json();
        const { getBackgroundTask } = await import("@/lib/background-tasks");
        await vi.waitFor(() => expect(getBackgroundTask(taskId)?.state).not.toBe("running"));
        expect(vi.mocked(runOpenclawDoctorFix).mock.calls.at(-1)).toEqual([{ waitOutStop: true }]);
        await vi.waitFor(async () => expect(await migrations()).toBe(0));
      });
    });

    it("writes nothing to the store when the migration imported the sign-in", async () => {
      mockRead.mockImplementation(() => holding());

      const res = await configurePost(signIn());

      expect(res.status).toBe(200);
      expect(mockRead).toHaveBeenCalledTimes(1);
      // No `paths`: the module resolves the store itself, at call time.
      expect(mockRead).toHaveBeenCalledWith(PROFILE);
      expect(mockPut).not.toHaveBeenCalled();
      expect(primaryWasWritten()).toBe(true);
    });

    it.each([
      ["a failed refresh fence", FENCE, /an OAuth refresh fence \(failed\)/],
      // With the gateway stopped, a renewal still "in flight" is nobody's: it is replaced like the failed one.
      ["a pending refresh fence", PENDING_FENCE, /an OAuth refresh fence \(pending\)/],
      ["another sign-in", ANOTHER, /left as it was: present\)/],
    ])("replaces %s the migration kept, and says so once", async (_what, kept, said) => {
      mockRead.mockImplementationOnce(() => holding(kept)).mockImplementation(() => holding());
      mockPut.mockReturnValue({ ok: true, store: "shared" });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

      const res = await configurePost(signIn());

      expect(res.status).toBe(200);
      expect(mockPut).toHaveBeenCalledTimes(1);
      // The SAME bundle the legacy file got: one `expires` for both, or the
      // read-back below could never match what was just written.
      expect(mockPut).toHaveBeenCalledWith(PROFILE, fileBundle());
      expect(fileBundle()).toEqual({
        type: "oauth",
        provider: "anthropic",
        access: ACCESS,
        refresh: REFRESH,
        expires: expect.any(Number),
      });
      // Read, replaced, read again — and only then the rest of the save.
      expect(mockRead).toHaveBeenCalledTimes(2);
      expect(mockRead.mock.invocationCallOrder[1]).toBeGreaterThan(mockPut.mock.invocationCallOrder[0]);
      expect(primaryWasWritten()).toBe(true);

      const lines = warnings(warn);
      const replaced = lines.filter((line) => line.includes("ClawBox replaced it in place"));
      expect(replaced).toHaveLength(1);
      expect(replaced[0]).toMatch(said);
      expect(replaced[0]).not.toContain("the main agent's own copy");
      // What was held, never the credential or the fingerprint that stands in for it.
      for (const secret of [ACCESS, REFRESH, tokenFingerprint(ACCESS), tokenFingerprint(REFRESH)]) {
        expect(lines.join("\n")).not.toContain(secret);
      }
      warn.mockRestore();
    });

    it("writes the sign-in where the migration stored nothing at that id", async () => {
      mockRead.mockImplementationOnce(() => ({ kind: "absent", store: "agent" })).mockImplementation(() => holding());
      mockPut.mockReturnValue({ ok: true, store: "agent" });

      const res = await configurePost(signIn());

      expect(res.status).toBe(200);
      expect(mockPut).toHaveBeenCalledWith(PROFILE, fileBundle());
      expect(mockRead).toHaveBeenCalledTimes(2);
    });

    // "It landed" is five facts at once. Each row breaks exactly one of them
    // over a store that is otherwise this very sign-in.
    it.each<[string, Partial<Held>]>([
      ["another access token", { fingerprint: "0123456789abcdef" }],
      ["another expiry", { expires: 1_790_000_000_000 }],
      ["a profile that is not a sign-in", { type: "api_key" }],
      ["a profile core reads as a fence", { fenced: true }],
      ["no credential at all", { fingerprint: null }],
    ])("does not take %s for the sign-in", async (_what, instead) => {
      mockRead.mockImplementationOnce(() => holding(instead)).mockImplementation(() => holding());
      mockPut.mockReturnValue({ ok: true, store: "shared" });

      const res = await configurePost(signIn());

      expect(res.status).toBe(200);
      expect(mockPut).toHaveBeenCalledTimes(1);
    });

    // The main agent's own copy of the id (openclaw-auth-store.ts): core
    // resolves it over the shared row, and hands out the shared one instead
    // when that is usable and expires later. Proven against 2026.9.4 — a gate
    // that judged the shared row alone answered 200 over a chat that stayed
    // dead. The read answers the agent's copy and carries the shared row's
    // beside it; stored means BOTH are this sign-in.
    describe("on a box whose main agent holds its own copy of the profile", () => {
      it.each<[string, () => GatewayAuthProfileRead]>([
        ["the agent's copy is a fence over a shared row that took the sign-in", () => holding({ ...FENCE, sharedCopy: copy() })],
        ["the agent's copy is the sign-in over a shared row that kept another", () => holding({ sharedCopy: copy(ANOTHER) })],
        ["the agent's copy is the sign-in over a shared row holding nothing at the id", () => holding({ sharedCopy: null })],
        ["neither copy is the sign-in", () => holding({ ...ANOTHER, sharedCopy: copy(FENCE) })],
      ])("replaces when %s", async (_what, first) => {
        mockRead.mockImplementationOnce(first).mockImplementation(() => holding({ sharedCopy: copy() }));
        mockPut.mockReturnValue({ ok: true, store: "shared" });
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

        const res = await configurePost(signIn());

        expect(res.status).toBe(200);
        expect(mockPut).toHaveBeenCalledTimes(1);
        expect(mockPut).toHaveBeenCalledWith(PROFILE, fileBundle());
        expect(mockRead).toHaveBeenCalledTimes(2);
        expect(primaryWasWritten()).toBe(true);
        // No such box is known in the field; the journal is how the first would be recognised.
        const replaced = warnings(warn).filter((line) => line.includes("ClawBox replaced it in place"));
        expect(replaced).toHaveLength(1);
        expect(replaced[0]).toContain("in the main agent's own copy");
        warn.mockRestore();
      });

      it("writes nothing when both copies already are the sign-in", async () => {
        mockRead.mockImplementation(() => holding({ sharedCopy: copy() }));

        const res = await configurePost(signIn());

        expect(res.status).toBe(200);
        expect(mockPut).not.toHaveBeenCalled();
      });

      it.each<[string, () => GatewayAuthProfileRead]>([
        // What the store module answers when the agent's database refused the write the shared row took.
        ["the agent's copy is still the fence", () => holding({ ...FENCE, sharedCopy: copy() })],
        ["the shared row still is not the sign-in", () => holding({ sharedCopy: copy(ANOTHER) })],
      ])("refuses when, after the replace, %s", async (_what, after) => {
        mockRead.mockImplementation(after);
        mockPut.mockReturnValue({ ok: true, store: "shared" });
        const error = vi.spyOn(console, "error").mockImplementation(() => {});

        const res = await configurePost(signIn());

        expect(res.status).toBe(502);
        await expect(res.json()).resolves.toEqual({ error: NOT_STORED, code: "credential_not_stored" });
        expect(primaryWasWritten()).toBe(false);
        error.mockRestore();
      });
    });

    it("refuses, with nothing else changed, when the store still does not hold the sign-in", async () => {
      // Through the server-side handoff, so the file a retry needs is in play —
      // on a dual box whose chat runs on Hermes: with OpenClaw's chat active the
      // sign-in goes into the box's account list instead (TASK-3422, below).
      accountList.harness.value = "hermes";
      mockFs.readFile.mockImplementation(async (file) =>
        String(file).endsWith("oauth-device-tokens.json")
          ? JSON.stringify({
              provider: "anthropic",
              access_token: ACCESS,
              refresh_token: REFRESH,
              expires_in: 3600,
              createdAt: Date.now(),
            })
          : JSON.stringify({ version: 1, profiles: {} }),
      );
      // The write reported success and the store answers the fence all the same.
      mockRead.mockImplementation(() => holding(FENCE));
      mockPut.mockReturnValue({ ok: true, store: "shared" });
      const error = vi.spyOn(console, "error").mockImplementation(() => {});

      const res = await configurePost(jsonRequest({
        provider: "anthropic",
        authMode: "subscription",
        oauthHandoff: true,
      }));
      const body = await res.json();

      expect(res.status).toBe(502);
      expect(body).toEqual({ error: NOT_STORED, code: "credential_not_stored" });
      // A replace DID commit on this exit, so the sentence may not say otherwise.
      expect(body.error).not.toMatch(/nothing was changed|kept its previous/i);
      expect(mockPut).toHaveBeenCalledTimes(1);
      expect(mockRead).toHaveBeenCalledTimes(2);
      // The journal says which refusal this was: the profile, what was held,
      // that the replace committed, and what was held afterwards. This exit
      // used to log nothing at all.
      const refusals = logged(error).filter((line) => line.includes("is not in the gateway's auth store"));
      expect(refusals).toHaveLength(1);
      expect(refusals[0]).toContain(PROFILE);
      expect(refusals[0]).toMatch(/the store answered present, an OAuth refresh fence \(failed\) before/);
      expect(refusals[0]).toMatch(/the replace committed/);
      expect(refusals[0]).toMatch(/the store answered present, an OAuth refresh fence \(failed\) afterwards/);
      for (const secret of [ACCESS, REFRESH, tokenFingerprint(ACCESS), tokenFingerprint(REFRESH)]) {
        expect(logged(error).join("\n")).not.toContain(secret);
      }
      error.mockRestore();
      // Everything a landed save writes comes after the gate, and none of it ran.
      expect(vi.mocked(runOpenclawConfigSetBatch)).not.toHaveBeenCalled();
      expect(vi.mocked(runOpenclawConfigSet)).not.toHaveBeenCalled();
      expect(vi.mocked(setPrimaryModelWithoutCatalogValidation)).not.toHaveBeenCalled();
      expect(mockSetMany).not.toHaveBeenCalled();
      expect(mockApplyModelOverrideToAllAgentSessions).not.toHaveBeenCalled();
      expect(vi.mocked(notifyProviderSetChanged)).not.toHaveBeenCalled();
      // The handoff tokens stay for the retry the sentence asks for…
      expect(mockFs.unlink).not.toHaveBeenCalled();
      // …and this is not the failed-migration rollback: doctor DID complete,
      // so there is no legacy file left to move aside.
      expect(mockFs.rename).not.toHaveBeenCalledWith(
        expect.stringMatching(/auth-profiles\.json$/),
        expect.stringMatching(/auth-profiles\.json\.failed-/),
      );
      // The gateway doctor stopped comes back once, on the credential it had,
      // and nobody waits on its port for an answer that has already failed.
      expect(mockRestartGateway).toHaveBeenCalledTimes(1);
      expect(mockRestartGateway).toHaveBeenCalledWith({ awaitReady: false });
    });

    it.each(["write-failed", "unreadable"] as const)(
      "refuses when the replace itself answered %s",
      async (reason) => {
        mockRead.mockImplementation(() => holding(ANOTHER));
        mockPut.mockReturnValue({ ok: false, reason });
        const error = vi.spyOn(console, "error").mockImplementation(() => {});

        const res = await configurePost(signIn());
        const body = await res.json();

        expect(res.status).toBe(502);
        expect(body).toEqual({ error: NOT_STORED, code: "credential_not_stored" });
        expect(mockPut).toHaveBeenCalledTimes(1);
        // No second look: a replace that did not commit left nothing new to find.
        expect(mockRead).toHaveBeenCalledTimes(1);
        expect(vi.mocked(runOpenclawConfigSetBatch)).not.toHaveBeenCalled();
        expect(mockRestartGateway).toHaveBeenCalledTimes(1);
        // One line, naming the profile and the store module's own reason.
        const refusals = logged(error).filter((line) => line.includes("is not in the gateway's auth store"));
        expect(refusals).toHaveLength(1);
        expect(refusals[0]).toContain(PROFILE);
        expect(refusals[0]).toContain(`the replace answered ${reason}`);
        expect(refusals[0]).toMatch(/the store answered present before/);
        expect(refusals[0]).toMatch(/the store was not read afterwards/);
        for (const secret of [ACCESS, REFRESH, tokenFingerprint(ACCESS), tokenFingerprint(REFRESH), String(ANOTHER.fingerprint)]) {
          expect(logged(error).join("\n")).not.toContain(secret);
        }
        error.mockRestore();
      },
    );

    it("refuses, without claiming nothing changed, when the replace committed and the store then cannot be read", async () => {
      mockRead.mockImplementationOnce(() => holding(ANOTHER)).mockImplementation(() => ({ kind: "unreadable", cause: "disk I/O error" }));
      mockPut.mockReturnValue({ ok: true, store: "shared" });
      const error = vi.spyOn(console, "error").mockImplementation(() => {});

      const res = await configurePost(signIn());
      const body = await res.json();

      expect(res.status).toBe(502);
      expect(body).toEqual({ error: NOT_STORED, code: "credential_not_stored" });
      expect(body.error).not.toMatch(/nothing was changed|kept its previous/i);
      const refusals = logged(error).filter((line) => line.includes("is not in the gateway's auth store"));
      expect(refusals).toHaveLength(1);
      expect(refusals[0]).toMatch(/the replace committed, and the store answered unreadable afterwards/);
      error.mockRestore();
    });

    it("keeps the code when the gateway cannot be restarted after the refusal", async () => {
      // An update holds a runtime mask on the unit. The offline hint is added
      // to the sentence; the code a client branches on must survive it.
      mockRead.mockImplementation(() => holding(FENCE));
      mockPut.mockReturnValue({ ok: true, store: "shared" });
      mockRestartGateway.mockRejectedValueOnce(new Error("Unit clawbox-gateway.service is masked."));

      const res = await configurePost(signIn());
      const body = await res.json();

      expect(res.status).toBe(502);
      expect(body.code).toBe("credential_not_stored");
      expect(body.error).toContain(NOT_STORED);
      expect(body.error).toMatch(/offline until the gateway restarts/);
    });

    // "Cannot look" is not "looked, and it is not there": a v1 box's store IS
    // the legacy file, and a core generation this code has not met must not
    // lock its owner out of signing in.
    it.each(["no-store", "unreadable"] as const)(
      "carries on, and says which, when the store answers %s",
      async (kind) => {
        mockRead.mockReturnValue({ kind });
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

        const res = await configurePost(signIn());

        expect(res.status).toBe(200);
        expect(mockRead).toHaveBeenCalledTimes(1);
        expect(mockPut).not.toHaveBeenCalled();
        expect(primaryWasWritten()).toBe(true);
        const unverified = warnings(warn).filter((line) => line.includes("could not verify"));
        expect(unverified).toHaveLength(1);
        expect(unverified[0]).toContain(`(${kind})`);
        warn.mockRestore();
      },
    );

    it("says WHY the store could not be read — a build that cannot load sqlite makes this gate inert, and nothing else would show it", async () => {
      mockRead.mockReturnValue({ kind: "unreadable", cause: "Cannot find module 'node:sqlite'\nRequire stack: forged line" });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

      const res = await configurePost(signIn());

      expect(res.status).toBe(200);
      const unverified = warnings(warn).filter((line) => line.includes("could not verify"));
      expect(unverified).toHaveLength(1);
      expect(unverified[0]).toContain("(unreadable)");
      expect(unverified[0]).toContain("Cannot find module 'node:sqlite'");
      // On one line: the cause is another module's text.
      expect(unverified[0]).not.toContain("\n");
      warn.mockRestore();
    });

    it("carries on when the store went away between the read and the write", async () => {
      mockRead.mockImplementation(() => holding(ANOTHER));
      mockPut.mockReturnValue({ ok: false, reason: "no-store" });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

      const res = await configurePost(signIn());

      expect(res.status).toBe(200);
      expect(mockPut).toHaveBeenCalledTimes(1);
      expect(warnings(warn).filter((line) => line.includes("could not verify"))).toHaveLength(1);
      warn.mockRestore();
    });

    // The gate runs on an explicit "completed" and nothing else. `undefined`
    // is the load-bearing one: it is what the hand-written openclaw-config
    // factories across the suite answer, and that inertness is also what keeps
    // every one of those suites from ever reaching a store.
    it.each<[string, () => void]>([
      ["answers nothing (the suite-wide mock default)", () => {
        vi.mocked(runOpenclawDoctorFix).mockResolvedValue(undefined as never);
      }],
      ["throws on a pre-SQLite core, whose legacy file is the store", () => {
        vi.mocked(runOpenclawDoctorFix).mockRejectedValue(new Error("v1 doctor unavailable"));
        legacyFileStaysOnDisk();
        vi.mocked(spawnOpenclawCli).mockResolvedValueOnce("OpenClaw 2026.7.9 (test)\n");
      }],
      ["is blocked on a pre-SQLite core", () => {
        vi.mocked(runOpenclawDoctorFix).mockResolvedValue("blocked-by-service-ownership");
        vi.mocked(spawnOpenclawCli).mockResolvedValueOnce("OpenClaw 2026.7.9 (test)\n");
      }],
    ])("never asks the store when doctor %s", async (_what, arm) => {
      arm();

      const res = await configurePost(signIn());

      expect(res.status).toBe(200);
      expect(mockRead).not.toHaveBeenCalled();
      expect(mockPut).not.toHaveBeenCalled();
    });

    // Not Claude's, not ChatGPT's (the next block): Google's sign-in is the
    // lane nobody has measured this gate on. (The ClawBox AI device login,
    // which `clawai/poll` posts as `authMode: "subscription"`, no longer
    // reaches this doctor at all: its portal token is pasted — see "the device
    // login's portal token" above.)
    it.each<[string, Record<string, unknown>]>([
      ["the Google sign-in", {
        provider: "google",
        apiKey: "access-token",
        authMode: "subscription",
        projectId: "my-project-id",
      }],
    ])("never asks the store for %s", async (_what, body) => {
      const res = await configurePost(jsonRequest(body));

      expect(res.status).toBe(200);
      // The lane the gate sits on WAS reached, with a completed doctor…
      expect(vi.mocked(runOpenclawDoctorFix)).toHaveBeenCalledTimes(1);
      // …and the store was left alone.
      expect(mockRead).not.toHaveBeenCalled();
      expect(mockPut).not.toHaveBeenCalled();
    });
  });

  /**
   * SUP-1023 — "Credential migration failed" shown over a ChatGPT sign-in that
   * had in fact gone through.
   *
   * `openclaw doctor --fix` imports the legacy auth-profiles.json FIRST and
   * exits 1 for what it does after (measured on 2026.11.3: a config write that
   * collided with another writer — "Doctor finished, but config fixes were not
   * applied." — with the profile in the store and the file archived). The route
   * read the exit code as the migration's verdict, answered 502 and rolled
   * back a file that no longer existed. And the ChatGPT lane, unlike Claude's,
   * never asked the store at all, so a stale or fenced `openai:chatgpt` that
   * the migration kept in place of the new sign-in was a silent 200.
   *
   * Now: the same store check as Claude's lane; a doctor that failed is run
   * once more when a second run can change the answer; and when the file it
   * imported is gone, the store decides.
   */
  describe("a ChatGPT sign-in, a doctor that fails, and what the gateway's auth store holds (SUP-1023)", () => {
    // Placeholders in the real ones' shape — this repository is public.
    const ACCESS = "fake.chatgpt-access.jwt";
    const ID_TOKEN = "fake.chatgpt-id.jwt";
    const REFRESH = "fake-chatgpt-refresh-token";
    const PROFILE = "openai:chatgpt";

    type Held = Extract<GatewayAuthProfileRead, { kind: "present" }>;
    const FENCE: Partial<Held> = { fingerprint: null, refreshFingerprint: null, expires: 1, fenced: true, fence: "failed" };
    const ANOTHER: Partial<Held> = { fingerprint: "0123456789abcdef", refreshFingerprint: "fedcba9876543210", expires: 1_790_000_000_000 };

    const mockRead = vi.mocked(readGatewayAuthProfile);
    const mockPut = vi.mocked(putGatewayOAuthProfile);
    const mockDoctor = vi.mocked(runOpenclawDoctorFix);

    beforeEach(() => {
      mockDoctor.mockResolvedValue("completed");
    });

    function signIn(body: Record<string, unknown> = {}) {
      return jsonRequest({
        provider: "openai",
        apiKey: ACCESS,
        idToken: ID_TOKEN,
        authMode: "subscription",
        refreshToken: REFRESH,
        expiresIn: 3600,
        ...body,
      });
    }

    /** The bundle this request wrote to auth-profiles.json: what the migration was handed. */
    function fileBundle(): GatewayOAuthBundle {
      const write = mockFs.writeFile.mock.calls.find(([file]) => String(file).includes("auth-profiles.json"));
      return JSON.parse(write?.[1] as string).profiles[PROFILE];
    }

    /** The store holding exactly this request's sign-in, or `instead` of it. */
    function holding(instead: Partial<Held> = {}): GatewayAuthProfileRead {
      const bundle = fileBundle();
      return {
        kind: "present",
        store: "shared",
        type: "oauth",
        fingerprint: tokenFingerprint(bundle.access),
        refreshFingerprint: tokenFingerprint(bundle.refresh),
        expires: bundle.expires,
        fenced: false,
        fence: null,
        storeUpdatedAtMs: Date.now(),
        ...instead,
      };
    }

    const lines = (spy: { mock: { calls: unknown[][] } }) => spy.mock.calls.map((args) => args.map(String).join(" "));

    function primaryWasWritten(): boolean {
      return configSetCommands(vi.mocked(runOpenclawConfigSet), vi.mocked(runOpenclawConfigSetBatch))
        .some((command) => command.startsWith("config set agents.defaults.model.primary openai/"));
    }

    function rolledBack(): boolean {
      return mockFs.rename.mock.calls.some(
        ([from, to]) => /auth-profiles\.json$/.test(String(from)) && /auth-profiles\.json\.failed-/.test(String(to)),
      );
    }

    const NOT_MIGRATED = "Credential migration failed. The subscription sign-in was rolled back";

    describe("when doctor completes", () => {
      it("asks the store for the ChatGPT profile and writes nothing when the migration imported the sign-in", async () => {
        mockRead.mockImplementation(() => holding());

        const res = await configurePost(signIn());

        expect(res.status).toBe(200);
        expect(mockRead).toHaveBeenCalledTimes(1);
        expect(mockRead).toHaveBeenCalledWith(PROFILE);
        expect(mockPut).not.toHaveBeenCalled();
        expect(primaryWasWritten()).toBe(true);
      });

      it.each([
        ["a failed refresh fence", FENCE, /an OAuth refresh fence \(failed\)/],
        ["another sign-in", ANOTHER, /left as it was: present\)/],
      ])("replaces %s the migration kept, in the shape the migration itself stores", async (_what, kept, said) => {
        mockRead.mockImplementationOnce(() => holding(kept)).mockImplementation(() => holding());
        mockPut.mockReturnValue({ ok: true, store: "shared" });
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

        const res = await configurePost(signIn());

        expect(res.status).toBe(200);
        expect(mockPut).toHaveBeenCalledTimes(1);
        // The bundle without its id_token — which is what core's own import
        // leaves in the store (measured) — and with the SAME `expires` as the
        // legacy file, or the read-back could never match.
        const stored: Record<string, unknown> = { ...fileBundle() };
        delete stored.id;
        expect(fileBundle()).toMatchObject({ type: "oauth", provider: "openai", access: ACCESS, id: ID_TOKEN, refresh: REFRESH });
        expect(mockPut).toHaveBeenCalledWith(PROFILE, stored);
        expect(mockPut.mock.calls[0][1]).not.toHaveProperty("id");
        expect(mockRead.mock.invocationCallOrder[1]).toBeGreaterThan(mockPut.mock.invocationCallOrder[0]);
        expect(primaryWasWritten()).toBe(true);

        const replaced = lines(warn).filter((line) => line.includes("ClawBox replaced it in place"));
        expect(replaced).toHaveLength(1);
        expect(replaced[0]).toContain("doctor --fix completed without storing");
        expect(replaced[0]).toMatch(said);
        for (const secret of [ACCESS, ID_TOKEN, REFRESH, tokenFingerprint(ACCESS), tokenFingerprint(REFRESH)]) {
          expect(lines(warn).join("\n")).not.toContain(secret);
        }
        warn.mockRestore();
      });

      it("refuses, with the sentence the Claude lane gives, when the replace does not read back", async () => {
        mockRead.mockImplementation(() => holding(FENCE));
        mockPut.mockReturnValue({ ok: true, store: "shared" });
        const error = vi.spyOn(console, "error").mockImplementation(() => {});

        const res = await configurePost(signIn());
        const body = await res.json();
        error.mockRestore();

        expect(res.status).toBe(502);
        expect(body.code).toBe("credential_not_stored");
        expect(primaryWasWritten()).toBe(false);
      });

      it("passes, saying so, on a box with no store to ask (an OpenClaw 1 core)", async () => {
        mockRead.mockReturnValue({ kind: "no-store" });
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

        const res = await configurePost(signIn());

        expect(res.status).toBe(200);
        expect(mockPut).not.toHaveBeenCalled();
        expect(lines(warn).some((line) => line.includes("carrying on with what doctor --fix reported"))).toBe(true);
        warn.mockRestore();
      });
    });

    describe("when doctor exits non-zero", () => {
      it("runs it once more, and goes on when the second run completes", async () => {
        mockDoctor.mockRejectedValueOnce(new Error("Config unavailable. Doctor could not complete maintenance."));
        legacyFileStaysOnDisk();
        mockRead.mockImplementation(() => holding());
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        const error = vi.spyOn(console, "error").mockImplementation(() => {});

        const res = await configurePost(signIn());

        expect(res.status).toBe(200);
        expect(mockDoctor).toHaveBeenCalledTimes(2);
        expect(rolledBack()).toBe(false);
        // The store is still asked, as after any completed doctor.
        expect(mockRead).toHaveBeenCalledWith(PROFILE);
        expect(primaryWasWritten()).toBe(true);
        expect(lines(warn).some((line) => line.includes("completed on its second run"))).toBe(true);
        warn.mockRestore();
        error.mockRestore();
      });

      it("journals the END of what doctor said, not the start", async () => {
        const banner = "(node:1) DeprecationWarning: Plugin SDK: createOpenClawCodingTools is deprecated.";
        const verdict = "Doctor finished, but config fixes were not applied.";
        mockDoctor.mockRejectedValue(new Error(`${banner}\n${"x".repeat(5000)}\n│\n└  ${verdict}`));
        legacyFileStaysOnDisk();
        const error = vi.spyOn(console, "error").mockImplementation(() => {});

        const res = await configurePost(signIn());

        expect(res.status).toBe(502);
        const journal = lines(error).filter((line) => line.includes("doctor --fix failed after the OAuth store write"));
        expect(journal.length).toBeGreaterThan(0);
        for (const line of journal) {
          expect(line).toContain(verdict);
          expect(line).not.toContain("DeprecationWarning");
          expect(line.length).toBeLessThan(600);
        }
        error.mockRestore();
      });

      it("rolls back, as before, when both runs fail and the legacy file is still there", async () => {
        mockDoctor.mockRejectedValue(new Error("doctor exploded"));
        legacyFileStaysOnDisk();
        mockFs.readdir.mockResolvedValue(["auth-profiles.json.migrated-2026-09-01T00-00-00-000Z"] as never);
        const error = vi.spyOn(console, "error").mockImplementation(() => {});

        const res = await configurePost(signIn());
        const body = await res.json();
        error.mockRestore();

        expect(res.status).toBe(502);
        expect(body.error).toContain(NOT_MIGRATED);
        expect(mockDoctor).toHaveBeenCalledTimes(2);
        expect(rolledBack()).toBe(true);
        expect(mockRead).not.toHaveBeenCalled();
        expect(primaryWasWritten()).toBe(false);
      });

      it.each([
        ["a run killed at its budget", () => Object.assign(new Error("openclaw doctor timed out after 180000ms"), { name: "OpenclawSpawnTimeoutError" })],
        ["a config doctor cannot parse", () => new Error("Config at /x/openclaw.json is not parseable and cannot be repaired automatically. The file remains unchanged.")],
        ["a CLI that cannot be run", () => Object.assign(new Error("spawn openclaw ENOENT"), { code: "ENOENT" })],
      ])("does not run it again after %s", async (_what, failure) => {
        mockDoctor.mockRejectedValue(failure());
        legacyFileStaysOnDisk();
        mockFs.readdir.mockResolvedValue(["auth-profiles.json.migrated-2026-09-01T00-00-00-000Z"] as never);
        const error = vi.spyOn(console, "error").mockImplementation(() => {});

        const res = await configurePost(signIn());
        error.mockRestore();

        expect(res.status).toBe(502);
        expect(mockDoctor).toHaveBeenCalledTimes(1);
        expect(rolledBack()).toBe(true);
      });

      it.each(["blocked-by-legacy-exec-approvals", "blocked-by-service-ownership", "gateway-not-stopped"] as const)(
        "does not run it again after a refusal doctor named (%s)",
        async (named) => {
          mockDoctor.mockResolvedValue(named);
          legacyFileStaysOnDisk();
          mockFs.readdir.mockResolvedValue(["auth-profiles.json.migrated-2026-09-01T00-00-00-000Z"] as never);
          const error = vi.spyOn(console, "error").mockImplementation(() => {});

          const res = await configurePost(signIn());
          error.mockRestore();

          expect(res.status).toBe(502);
          expect(mockDoctor).toHaveBeenCalledTimes(1);
        },
      );

      describe("after it had imported the file (the file is gone)", () => {
        beforeEach(() => {
          // Both runs fail: the second one changes nothing here.
          mockDoctor.mockRejectedValue(new Error("Doctor finished, but config fixes were not applied."));
        });

        it("goes on when the store holds the sign-in — the credential landed, the exit code was about something else", async () => {
          mockRead.mockImplementation(() => holding());
          const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
          const error = vi.spyOn(console, "error").mockImplementation(() => {});

          const res = await configurePost(signIn());
          const body = await res.json();
          const said = lines(warn);
          const failed = lines(error).filter((line) => line.includes("doctor --fix failed"));
          warn.mockRestore();
          error.mockRestore();

          expect(res.status).toBe(200);
          expect(body.success).toBe(true);
          expect(rolledBack()).toBe(false);
          expect(mockPut).not.toHaveBeenCalled();
          expect(primaryWasWritten()).toBe(true);
          expect(said.some((line) => line.includes("came after the migration and does not undo it"))).toBe(true);
          // Both attempts, and nothing else, are in the journal as failures.
          expect(failed).toHaveLength(2);
        });

        it("replaces what the migration kept in the store and goes on, saying which doctor it was", async () => {
          mockRead.mockImplementationOnce(() => holding(FENCE)).mockImplementation(() => holding());
          mockPut.mockReturnValue({ ok: true, store: "shared" });
          const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
          const error = vi.spyOn(console, "error").mockImplementation(() => {});

          const res = await configurePost(signIn());
          const said = lines(warn);
          warn.mockRestore();
          error.mockRestore();

          expect(res.status).toBe(200);
          expect(mockPut).toHaveBeenCalledTimes(1);
          expect(said.some((line) => line.includes("failed after importing the file, without storing"))).toBe(true);
          expect(rolledBack()).toBe(false);
        });

        it.each([
          ["no store to read", { kind: "no-store" } as GatewayAuthProfileRead],
          ["a store it cannot read", { kind: "unreadable", cause: "database is locked" } as GatewayAuthProfileRead],
        ])("rolls back over %s — nothing shows the credential is anywhere", async (_what, read) => {
          mockRead.mockReturnValue(read);
          const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
          const error = vi.spyOn(console, "error").mockImplementation(() => {});

          const res = await configurePost(signIn());
          const body = await res.json();
          const said = lines(error);
          warn.mockRestore();
          error.mockRestore();

          expect(res.status).toBe(502);
          expect(body.error).toContain(NOT_MIGRATED);
          expect(rolledBack()).toBe(true);
          expect(primaryWasWritten()).toBe(false);
          expect(said.some((line) => line.includes("and doctor --fix had failed: rolling the sign-in back"))).toBe(true);
        });

        it("refuses, as after a completed doctor, when the replace does not read back", async () => {
          mockRead.mockImplementation(() => holding(FENCE));
          mockPut.mockReturnValue({ ok: true, store: "shared" });
          const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
          const error = vi.spyOn(console, "error").mockImplementation(() => {});

          const res = await configurePost(signIn());
          const body = await res.json();
          warn.mockRestore();
          error.mockRestore();

          expect(res.status).toBe(502);
          expect(body.code).toBe("credential_not_stored");
        });

        it("goes on when the second run answers with a refusal it names — the first run's import still stands", async () => {
          mockDoctor.mockReset();
          mockDoctor
            .mockRejectedValueOnce(new Error("Doctor finished, but config fixes were not applied."))
            .mockResolvedValueOnce("blocked-by-service-ownership");
          mockRead.mockImplementation(() => holding());
          const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
          const error = vi.spyOn(console, "error").mockImplementation(() => {});

          const res = await configurePost(signIn());
          warn.mockRestore();
          error.mockRestore();

          expect(res.status).toBe(200);
          expect(mockDoctor).toHaveBeenCalledTimes(2);
          expect(rolledBack()).toBe(false);
          expect(primaryWasWritten()).toBe(true);
        });

        it("reads the store and writes nothing when the second run found the gateway running", async () => {
          // The reviewer's case: a second run that finds the gateway up (another
          // surface restarted it) is the collision this fix is about. A store
          // that already holds the sign-in passes…
          mockDoctor.mockReset();
          mockDoctor
            .mockRejectedValueOnce(new Error("Doctor finished, but config fixes were not applied."))
            .mockResolvedValueOnce("gateway-not-stopped");
          mockRead.mockImplementation(() => holding());
          const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
          const error = vi.spyOn(console, "error").mockImplementation(() => {});

          const res = await configurePost(signIn());
          warn.mockRestore();
          error.mockRestore();

          expect(res.status).toBe(200);
          expect(mockPut).not.toHaveBeenCalled();
          expect(rolledBack()).toBe(false);
        });

        it("…and rolls back WITHOUT writing when it does not, because nothing may be written beside a running gateway", async () => {
          mockDoctor.mockReset();
          mockDoctor
            .mockRejectedValueOnce(new Error("Doctor finished, but config fixes were not applied."))
            .mockResolvedValueOnce("gateway-not-stopped");
          mockRead.mockImplementation(() => holding(FENCE));
          mockPut.mockReturnValue({ ok: true, store: "shared" });
          const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
          const error = vi.spyOn(console, "error").mockImplementation(() => {});

          const res = await configurePost(signIn());
          const body = await res.json();
          const said = lines(error);
          warn.mockRestore();
          error.mockRestore();

          expect(res.status).toBe(502);
          expect(body.error).toMatch(/busy restarting/i);
          expect(mockPut).not.toHaveBeenCalled();
          expect(rolledBack()).toBe(true);
          expect(said.some((line) => line.includes("the gateway is not stopped: rolling the sign-in back"))).toBe(true);
        });

        it("still rolls back for a lane whose store this gate has not been measured on (Google's)", async () => {
          const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
          const error = vi.spyOn(console, "error").mockImplementation(() => {});

          const res = await configurePost(jsonRequest({
            provider: "google",
            apiKey: "access-token",
            authMode: "subscription",
            projectId: "my-project-id",
          }));
          warn.mockRestore();
          error.mockRestore();

          expect(res.status).toBe(502);
          expect(mockRead).not.toHaveBeenCalled();
        });
      });
    });
  });

  /**
   * ONE openclaw.json write per save (TASK-1535). A ClawBox AI re-save was
   * measured at 50 s on a board: four rounds of CLI writes (a key paste, a
   * batch, the same paste again, another batch), each a 5-14 s CLI start and
   * a gateway reload. The route now stages steps 3-8b in the request's config
   * write transaction and commits it once; what the commit does with the
   * staged writes is `openclaw-config-write-transaction.test.ts`'s. Here: that
   * the route opens it, commits it after its LAST write and before it asks the
   * gateway to apply the save, announces catalogue changes only after it, and
   * leaves out a key paste that would change nothing.
   */
  describe("one openclaw.json write per save (TASK-1535)", () => {
    const orderOf = (mock: { mock: { invocationCallOrder: number[] } }) => mock.mock.invocationCallOrder;

    it("commits the request's transaction once, after its last config write and before the gateway applies it", async () => {
      // The provider plugin is on disk: nothing is installed, the save is applied live.
      mockFs.access.mockResolvedValue(undefined);
      vi.mocked(setProviderPlugins).mockResolvedValue("anthropic");
      const hot = await import("@/lib/gateway-hot-apply");

      const res = await configurePost(jsonRequest({ provider: "clawai", apiKey: "portal-token-123" }));
      expect(res.status).toBe(200);

      expect(vi.mocked(withConfigWriteScope)).toHaveBeenCalledTimes(1);
      expect(vi.mocked(beginConfigWriteTransaction)).toHaveBeenCalledTimes(1);
      expect(vi.mocked(beginConfigWriteTransaction)).toHaveBeenCalledWith("configure");
      const tx = vi.mocked(beginConfigWriteTransaction).mock.results[0].value as unknown as {
        commit: { mock: { invocationCallOrder: number[] } };
      };
      expect(orderOf(tx.commit)).toHaveLength(1);
      const committedAt = orderOf(tx.commit)[0];

      const writes = [
        ...orderOf(vi.mocked(runOpenclawConfigSet)),
        ...orderOf(vi.mocked(runOpenclawConfigSetBatch)),
        ...orderOf(vi.mocked(runOpenclawConfigUnset)),
        ...orderOf(vi.mocked(setProviderPlugins)),
      ];
      expect(writes.length).toBeGreaterThan(1);
      expect(Math.max(...writes)).toBeLessThan(committedAt);
      expect(orderOf(vi.mocked(hot.awaitGatewayHotApply))[0]).toBeGreaterThan(committedAt);
      // The plugin flip and the provider's own catalogue are announced once
      // they are in the file, not while they are staged.
      expect(vi.mocked(notifyProviderSetChanged)).toHaveBeenCalledWith("anthropic");
      expect(Math.min(...orderOf(vi.mocked(notifyProviderSetChanged)))).toBeGreaterThan(committedAt);
    });

    it("leaves out a key paste that would change nothing — both of a ClawBox AI re-save's", async () => {
      vi.mocked(apiKeyPasteChangesNothing).mockReturnValue(true);
      const res = await configurePost(jsonRequest({ provider: "clawai", apiKey: "portal-token-123" }));
      expect(res.status).toBe(200);
      expect(vi.mocked(apiKeyPasteChangesNothing)).toHaveBeenCalledWith(
        expect.objectContaining({ provider: "deepseek", profileId: "deepseek:default", key: "portal-token-123" }),
      );
      expect(pasteCallFor("deepseek:default")).toBeUndefined();
    });

    it("skips the sign-in guard's CLI start for a key the store already holds: there is no sign-in at that id to lose", async () => {
      vi.mocked(apiKeyPasteChangesNothing).mockReturnValue(true);
      const res = await configurePost(jsonRequest({ provider: "anthropic", apiKey: "sk-ant-api03-test" }));
      expect(res.status).toBe(200);
      const listed = vi.mocked(spawnOpenclawCli).mock.calls.some(
        (call) => Array.isArray(call[0]) && call[0].join(" ").includes("models auth list"),
      );
      expect(listed).toBe(false);
      expect(pasteCallFor("anthropic:default")).toBeUndefined();
    });

    it("still asks the sign-in guard before a paste that would change something", async () => {
      const res = await configurePost(jsonRequest({ provider: "anthropic", apiKey: "sk-ant-api03-test" }));
      expect(res.status).toBe(200);
      // The guard reads the gateway's store itself (OpenClaw 2026.11.3 refuses
      // `models auth list` while the gateway runs).
      expect(vi.mocked(readGatewayAuthProfile)).toHaveBeenCalledWith("anthropic:default");
      expect(pasteCallFor("anthropic:default")).toBeDefined();
    });

    it("pastes a key the store does not hold, landing what the save staged before it first", async () => {
      const res = await configurePost(jsonRequest({ provider: "clawai", apiKey: "portal-token-123" }));
      expect(res.status).toBe(200);
      const paste = vi.mocked(spawnOpenclawCli).mock.calls.findIndex(
        (call) => Array.isArray(call[0]) && call[0].includes("paste-api-key"),
      );
      expect(paste).toBeGreaterThan(-1);
      expect(pasteStdin("deepseek:default")).toContain("portal-token-123");
      const pastedAt = vi.mocked(spawnOpenclawCli).mock.invocationCallOrder[paste];
      expect(orderOf(vi.mocked(flushConfigWrites)).some((at) => at < pastedAt)).toBe(true);
    });

    function committingAs(committedAs: string) {
      vi.mocked(beginConfigWriteTransaction).mockImplementationOnce((label: string) => ({
        label,
        isOpen: false,
        pending: 0,
        committedAs,
        commit: vi.fn(async () => {}),
        flush: vi.fn(async () => {}),
        abandon: vi.fn(),
      }) as unknown as ReturnType<typeof beginConfigWriteTransaction>);
    }

    it("names a changed primary that is in no model list when the save went through the gateway, which does not check model ids", async () => {
      committingAs("gateway");
      const res = await configurePost(jsonRequest({
        provider: "openrouter",
        apiKey: "sk-or-v1-test",
        model: "acme/no-such-model",
      }));
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.warning).toContain("openrouter/acme/no-such-model is in no model list this box has for openrouter");
      // It does not claim a refusal that never happened.
      expect(body.warning).not.toContain("refused");
    });

    it.each(["unchanged", "one-by-one"])("says nothing of the kind when the commit was %s", async (how) => {
      committingAs(how);
      const res = await configurePost(jsonRequest({
        provider: "openrouter",
        apiKey: "sk-or-v1-test",
        model: "acme/no-such-model",
      }));
      expect(res.status).toBe(200);
      expect((await res.json()).warning ?? "").not.toContain("is in no model list");
    });

    it("says nothing for a primary the lists know", async () => {
      committingAs("gateway");
      const res = await configurePost(jsonRequest({ provider: "openrouter", apiKey: "sk-or-v1-test" }));
      expect(res.status).toBe(200);
      expect((await res.json()).warning ?? "").not.toContain("is in no model list");
    });
  });

  // An older ClawBox stored the device login as an OAuth bundle at ClawBox
  // AI's own id, and the pinned core refuses to paste an API key over a
  // sign-in: "The API-key profile belongs to another sign-in". Every later
  // ClawBox AI connect then failed, from the wizard and from Settings. The slot
  // is this route's alone, so it is taken over with the core's own logout —
  // and a slot that still holds the sign-in is never answered as a success.
  describe("a stale sign-in in ClawBox AI's credential slot", () => {
    const SLOT = "deepseek:default";
    const REFUSAL = "The API-key profile belongs to another sign-in.";
    const oauthRow = {
      kind: "present", store: "shared", type: "oauth", fingerprint: null, refreshFingerprint: null,
      expires: 1, fenced: false, fence: null, storeUpdatedAtMs: 1,
    } as GatewayAuthProfileRead;
    const keyRow = { ...oauthRow, type: "api_key" } as GatewayAuthProfileRead;

    const cliCalls = () => vi.mocked(spawnOpenclawCli).mock.calls.map(([args]) => (args as string[]).join(" "));
    const logoutCalls = () => cliCalls().filter((call) => call.startsWith(`models auth logout ${SLOT}`));
    const pasteCalls = () => cliCalls().filter((call) => call.includes("paste-api-key") && call.includes(SLOT));

    /**
     * The pinned core, as far as this slot goes: the paste refuses while the
     * store holds a sign-in at the id, and logout empties it. `heldBy` is what
     * the store holds before the save; `readerSees` is whether the in-process
     * reader can see it (a roster agent's store is invisible to it).
     */
    function seedCore({ readerSees = true, logoutWorks = true, configSays = true } = {}) {
      let signedIn = true;
      vi.mocked(readGatewayAuthProfile).mockImplementation(() =>
        (readerSees && signedIn ? oauthRow : keyRow));
      // The openclaw.json half of the stale sign-in, as the box carries it
      // until logout drops it and the paste rewrites it.
      mockReadOpenClawConfig.mockImplementation(async () => (configSays
        ? { auth: { profiles: { [SLOT]: { provider: "deepseek", mode: signedIn ? "oauth" : "api_key" } } } }
        : {}));
      vi.mocked(spawnOpenclawCli).mockImplementation(async (args: string[]) => {
        const call = args.join(" ");
        if (call.startsWith(`models auth logout ${SLOT}`)) {
          if (logoutWorks) signedIn = false;
          return "";
        }
        if (call.includes("paste-api-key") && call.includes(SLOT) && signedIn) throw new Error(REFUSAL);
        return "";
      });
    }

    afterEach(() => {
      vi.mocked(readGatewayAuthProfile).mockReset();
      vi.mocked(spawnOpenclawCli).mockReset().mockResolvedValue("");
    });

    it("takes the slot over natively and connects the device login", async () => {
      seedCore();
      const res = await configurePost(jsonRequest({
        provider: "clawai",
        apiKey: "claw_token_abc",
        authMode: "subscription",
        clawaiTier: "flash",
      }));

      expect(res.status).toBe(200);
      expect((await res.json()).success).toBe(true);
      expect(logoutCalls()).toEqual([`models auth logout ${SLOT} --yes`]);
      // Logout first, then the paste that now lands.
      const calls = cliCalls();
      expect(calls.indexOf(logoutCalls()[0])).toBeLessThan(calls.indexOf(pasteCalls()[0]));
      expect(pasteStdin(SLOT)).toContain("claw_token_abc");
      // And the metadata is stamped as the API key it now is.
      expect(findConfigSet(
        vi.mocked(runOpenclawConfigSet),
        vi.mocked(runOpenclawConfigSetBatch),
        `auth.profiles.${SLOT}`,
      )?.value).toBe(JSON.stringify({ provider: "deepseek", mode: "api_key" }));
    });

    it("takes it over from the pasted-token lane too", async () => {
      seedCore();
      const res = await configurePost(jsonRequest({ provider: "clawai", apiKey: "claw_token_abc" }));

      expect(res.status).toBe(200);
      expect(logoutCalls()).toHaveLength(1);
    });

    it("names the paste's agent on the logout too when several agents are configured (TASK-2983)", async () => {
      seedCore();
      vi.mocked(openclawSkillsAgentArgs).mockResolvedValue(["--agent", "main"]);
      const res = await configurePost(jsonRequest({ provider: "clawai", apiKey: "claw_token_abc", authMode: "subscription" }));

      expect(res.status).toBe(200);
      expect(logoutCalls()).toEqual([`models auth logout ${SLOT} --yes --agent main`]);
      expect(pasteCalls().length).toBeGreaterThan(0);
      for (const call of pasteCalls()) expect(call.endsWith("--agent main")).toBe(true);
    });

    it("takes it over when only the paste's refusal names the sign-in", async () => {
      // The store the paste writes is one the in-process reader cannot see,
      // and openclaw.json carries nothing either: the refusal is the evidence.
      seedCore({ readerSees: false, configSays: false });
      const res = await configurePost(jsonRequest({ provider: "clawai", apiKey: "claw_token_abc", authMode: "subscription" }));

      expect(res.status).toBe(200);
      expect(logoutCalls()).toHaveLength(1);
      expect(pasteCalls().length).toBeGreaterThanOrEqual(2);
    });

    it("answers a sentence, never success, when the sign-in cannot be removed", async () => {
      seedCore({ logoutWorks: false });
      const res = await configurePost(jsonRequest({ provider: "clawai", apiKey: "claw_token_abc", authMode: "subscription" }));
      const body = await res.json();

      expect(res.status).toBe(409);
      expect(body.success).toBeUndefined();
      expect(body.code).toBe("clawai_slot_held");
      expect(body.error).toContain(`openclaw models auth logout ${SLOT}`);
      expect(body.error).not.toContain("check your credentials");
      expect(mockSetMany).not.toHaveBeenCalledWith(expect.objectContaining({ ai_model_configured: true }));
    });

    it("never answers success over a paste that exited 0 and left the sign-in", async () => {
      // A refusal printed on stderr with exit 0 reads as a landed paste; the
      // store read after it is what tells the two apart. The reader is blind
      // until then, so nothing is taken over before the paste.
      let reads = 0;
      vi.mocked(readGatewayAuthProfile).mockImplementation(() => (reads++ === 0 ? keyRow : oauthRow));
      vi.mocked(spawnOpenclawCli).mockResolvedValue("");
      const res = await configurePost(jsonRequest({ provider: "clawai", apiKey: "claw_token_abc", authMode: "subscription" }));

      expect(res.status).toBe(409);
      expect((await res.json()).code).toBe("clawai_slot_held");
    });

    it("leaves a slot that already holds an API key alone", async () => {
      mockReadOpenClawConfig.mockResolvedValue({
        auth: { profiles: { [SLOT]: { provider: "deepseek", mode: "api_key" } } },
      });
      vi.mocked(readGatewayAuthProfile).mockReturnValue(keyRow);
      const res = await configurePost(jsonRequest({ provider: "clawai", apiKey: "claw_token_abc", authMode: "subscription" }));

      expect(res.status).toBe(200);
      expect(logoutCalls()).toEqual([]);
    });

    it("never takes over another provider's sign-in", async () => {
      // Anthropic keeps its guard: a key over its sign-in is refused, not
      // logged out (the sign-in is the owner's, not ClawBox's).
      mockReadOpenClawConfig.mockResolvedValue({});
      vi.mocked(readGatewayAuthProfile).mockReturnValue(oauthRow);
      vi.mocked(spawnOpenclawCli).mockImplementation(async (args: string[]) =>
        (args.join(" ") === "models auth list --json"
          ? JSON.stringify({ profiles: [{ id: "anthropic:default", provider: "anthropic", type: "oauth" }] })
          : ""));
      const res = await configurePost(jsonRequest({ provider: "anthropic", apiKey: "sk-ant-test" }));

      expect(res.status).toBe(409);
      expect(cliCalls().some((call) => call.startsWith("models auth logout"))).toBe(false);
    });
  });
});
