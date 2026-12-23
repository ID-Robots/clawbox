/**
 * Signing the box out of one AI provider (src/lib/provider-sign-out.ts and
 * its two harness halves), per provider and per edition:
 *
 *  - OpenClaw: the gateway's auth profiles through the core's own `models auth
 *    logout`, what logout leaves in openclaw.json through `config unset`, the
 *    key's copies in openclaw.json's own backups;
 *  - Hermes: the credential pool through `hermes auth remove` / `logout`,
 *    the key in config.yaml and ClawBox AI's in `.env`, Hermes' good-copy
 *    backups, and a restart of the dashboard;
 *  - a dual box: ClawBox AI out of both harnesses, any other provider out of
 *    the active one only;
 *
 * ClawBox's records about the provider, the default's rule, the owner's other
 * keys left alone — and a result READ BACK, so a credential still on the box
 * is never answered as signed out.
 */
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const TOKEN = "claw_test_token_0123456789";
const OPENROUTER_KEY = "sk-or-v1-placeholder-0123456789";
const GOOGLE_KEY = "AIzaPlaceholder0123456789";
// A key's real length: one under 32 bytes keeps no fingerprint (credential-copies.ts).
const ANTHROPIC_KEY = "sk-ant-api03-FAKE-owners-own-0123456789";

const tmp = vi.hoisted(() => `${process.env.TMPDIR || "/tmp"}/provider-sign-out-test-${process.pid}-${Date.now()}`);
const OPENCLAW_DIR = path.join(tmp, "openclaw");
const HERMES_DIR = path.join(tmp, "hermes");
// Where the store's own files are (gatewayAuthPaths): the core's copies the sign-out looks in.
process.env.OPENCLAW_HOME = OPENCLAW_DIR;

type Harness = "openclaw" | "hermes";
interface StoreProfile { provider: string; type: string; secrets?: string[]; fenced?: boolean }

/** The box as the mocks below answer it; each case edits it. */
const box = vi.hoisted(() => ({
  harness: "openclaw" as Harness,
  edition: "openclaw" as "openclaw" | "hermes" | "dual",
  /** The gateway's auth store: profile id → its provider. */
  gatewayStore: {} as Record<string, StoreProfile>,
  /** The auth store as `readGatewayAuthProfile` answers when it cannot be read. */
  storeUnreadable: false,
  /** `data/config.json` unreadable for the strict reader. */
  configStoreUnreadable: false,
  /** Whether `models auth logout` removes the store row (and the profile entry). */
  logoutWorks: true,
  config: {} as Record<string, unknown>,
  store: {} as Record<string, unknown>,
  session: null as null | { status: string; createdAt: number; configuringStartedAt?: number },
  hot: { applied: true, how: "hot-reload" } as { applied: boolean; how?: string; why?: string },
  restartRefused: false,
  ready: [true, false] as boolean[],
  /** Hermes' config.yaml, as dotted key → value. */
  hermesConfig: {} as Record<string, string>,
  hermesConfigUnreadable: false,
  hermesEnv: {} as Record<string, string>,
  hermesRemoveWorks: true,
  bounce: "restarted" as "restarted" | "pending" | "failed" | "in_flight",
  /** Core refuses `doctor --state-sqlite compact` (a gateway still owns the state). */
  compactRefused: false,
  /** The store's credential values cannot be read, though its profiles can be listed. */
  storeSecretsUnreadable: false,
  /** Core refuses `doctor --session-sqlite compact`. */
  agentCompactRefused: false,
  /** The whole store cannot be read for its values after the removal. */
  fullStoreUnreadable: false,
}));

function signedInConfig(litellmKey: string = TOKEN): Record<string, unknown> {
  return {
    auth: { profiles: { "deepseek:default": { provider: "deepseek", mode: "api_key" }, "openai:manual": { provider: "openai", mode: "api_key" } } },
    models: { providers: {
      deepseek: { baseUrl: "https://proxy", apiKey: TOKEN, models: [] },
      litellm: { apiKey: litellmKey, baseUrl: "https://proxy" },
      anthropic: { apiKey: ANTHROPIC_KEY },
    } },
    agents: { defaults: { model: { primary: "deepseek/deepseek-v4-flash" } } },
    // The cloud voice the boot script arms with the token, stamped as ours.
    tts: { providers: { openai: { baseUrl: "https://proxy/v1", model: "voice", apiKey: TOKEN, clawboxManaged: true }, elevenlabs: { apiKey: "el-own" } } },
  };
}

/** A box with ClawBox AI as the default and every other cloud provider connected too. */
function everyProviderConfig(): Record<string, unknown> {
  return {
    auth: {
      profiles: {
        "deepseek:default": { provider: "deepseek", mode: "api_key" },
        "openai:default": { provider: "openai", mode: "api_key" },
        "openai:chatgpt": { provider: "openai", mode: "oauth" },
        "anthropic:default": { provider: "anthropic", mode: "api_key" },
        "anthropic:clawbox-1a2b3c4d": { provider: "anthropic", mode: "token" },
        "google:default": { provider: "google", mode: "oauth" },
        "openrouter:default": { provider: "openrouter", mode: "api_key" },
        "xai:default": { provider: "xai", mode: "oauth" },
      },
      order: { anthropic: ["anthropic:clawbox-1a2b3c4d", "anthropic:default"], openai: ["openai:chatgpt", "openai:default"] },
    },
    models: { providers: {
      deepseek: { baseUrl: "https://proxy", apiKey: TOKEN, models: [] },
      // ClawBox AI's image route in the legacy `openai` slot: ClawBox AI's, not OpenAI's.
      openai: { apiKey: "claw_legacy_image_slot_0123" },
      anthropic: { baseUrl: "https://api.anthropic.com/v1", api: "openai-completions", apiKey: ANTHROPIC_KEY, models: [] },
      google: { baseUrl: "https://generativelanguage.googleapis.com", apiKey: GOOGLE_KEY, models: [] },
      openrouter: { baseUrl: "https://openrouter.ai/api/v1", apiKey: OPENROUTER_KEY },
    } },
    agents: { defaults: { model: { primary: "deepseek/deepseek-v4-flash", fallbacks: ["openrouter/auto"] } } },
    // The owner's own OpenAI voice key: another setting's, never this sign-out's.
    tts: { providers: { openai: { baseUrl: "https://api.openai.com/v1", apiKey: "sk-owners-voice-key-0123" } } },
  };
}

function everyProviderStore(): Record<string, StoreProfile> {
  const store: Record<string, StoreProfile> = {};
  for (const [id, entry] of Object.entries((everyProviderConfig().auth as { profiles: Record<string, { provider: string; mode: string }> }).profiles)) {
    store[id] = { provider: entry.provider, type: entry.mode };
  }
  return store;
}

/** `config unset <path>` on the fake config. */
function unsetPath(config: Record<string, unknown>, dotted: string): void {
  // Profile ids carry a colon, never a dot, so a plain split is exact here.
  const parts = dotted.split(".");
  let node = config as Record<string, unknown>;
  for (const part of parts.slice(0, -1)) {
    node = (node[part] ?? {}) as Record<string, unknown>;
  }
  delete node[parts[parts.length - 1]];
}

const cli = vi.hoisted(() => ({
  CONFIG_PATH: "",
  spawnOpenclawCli: vi.fn(),
  runOpenclawConfigUnset: vi.fn(),
  flushConfigWrites: vi.fn(async () => undefined),
  readConfig: vi.fn(),
  readConfigStrict: vi.fn(),
  openclawSkillsAgentArgs: vi.fn(async (): Promise<string[]> => []),
}));
cli.CONFIG_PATH = `${tmp}/openclaw/openclaw.json`;
vi.mock("@/lib/openclaw-config", () => cli);
// OpenClaw 2026.11.3: the sign-out's logout goes to the gateway's
// models.authLogout while it runs (src/lib/openclaw-auth-ops.ts, tested on its
// own); here it takes the offline arm, one `models auth logout` per profile.
const authOps = vi.hoisted(() => ({ withOpenclawGatewayStopped: vi.fn(async (work: () => Promise<unknown>) => work()) }));
vi.mock("@/lib/openclaw-auth-ops", () => ({
  withOpenclawGatewayStopped: authOps.withOpenclawGatewayStopped,
  providerOfProfileId: (id: string) => id.split(":")[0]?.trim().toLowerCase() ?? "",
  logoutOpenclawAuthProfiles: async (_provider: string, ids: string[], agentId?: string) => {
    for (const id of ids) await cli.spawnOpenclawCli(["models", "auth", "logout", id, "--yes", ...(agentId ? ["--agent", agentId] : [])], { timeoutMs: 60_000 });
    return ids;
  },
}));
vi.mock("@/lib/openclaw-auth-store", () => ({
  readGatewayAuthProfile: vi.fn((id: string) => (box.storeUnreadable
    ? { kind: "unreadable" }
    : box.gatewayStore[id] ? { kind: "present", type: box.gatewayStore[id].type, fenced: box.gatewayStore[id].fenced === true, store: "shared" } : { kind: "absent", store: "shared" })),
  readGatewayProviderAuth: vi.fn((provider: string) => (box.storeUnreadable
    ? { kind: "unreadable" }
    : {
      kind: "present",
      profiles: Object.entries(box.gatewayStore).filter(([, p]) => p.provider === provider).map(([profileId]) => ({ profileId })),
      order: null,
      failures: {},
    })),
  readGatewayStoreSecrets: vi.fn((ids: string[] | null) => (box.storeUnreadable || box.storeSecretsUnreadable || (ids === null && box.fullStoreUnreadable)
    ? null
    : Object.entries(box.gatewayStore).filter(([id]) => !ids || ids.includes(id)).flatMap(([, p]) => p.secrets ?? []))),
}));
const store = vi.hoisted(() => ({
  DATA_DIR: "/nonexistent-provider-sign-out-test",
  get: vi.fn(async (key: string) => box.store[key]),
  // `@/lib/clawai-credential-refusal` writes the remembered refusal through
  // this; like the real store, undefined removes the key.
  set: vi.fn(async (key: string, value: unknown) => {
    if (value === undefined) delete box.store[key];
    else box.store[key] = value;
  }),
  getKnown: vi.fn(async (key: string) => (box.configStoreUnreadable ? { value: undefined, known: false } : { value: box.store[key], known: true })),
  setMany: vi.fn(async (entries: Record<string, unknown>) => {
    for (const [k, v] of Object.entries(entries)) {
      if (v === undefined) delete box.store[k];
      else box.store[k] = v;
    }
  }),
}));
// Each member named, not `() => store`: the config-store mock gate
// (openclaw-config-mock-completeness.test.ts) reads only a literal factory
// object, and a suite that can reach the refusal reader must carry get/set.
vi.mock("@/lib/config-store", () => ({
  DATA_DIR: store.DATA_DIR,
  get: store.get,
  set: store.set,
  getKnown: store.getKnown,
  setMany: store.setMany,
  // Where the box's background tasks are recorded (a device login's sign-in
  // task, TASK-2148): the test root.
  resolveConfigRoot: () => process.env.CLAWBOX_ROOT || "/tmp",
}));
const credentials = vi.hoisted(() => ({
  forgetClawaiCredentialRefusal: vi.fn(async () => undefined),
  resolveClawaiToken: vi.fn(),
  hasClawaiToken: vi.fn(async () => false),
}));
// Signing out reads the credential the way "is this box linked" does — lock or
// not (TASK-2501) — so the entitlement readers answer what these two do.
vi.mock("@/lib/harness/credentials", () => ({
  ...credentials,
  resolveClawaiEntitlementToken: (...a: unknown[]) => (credentials.resolveClawaiToken as (...b: unknown[]) => unknown)(...a),
  hasClawaiEntitlementToken: () => credentials.hasClawaiToken(),
}));
vi.mock("@/lib/harness", () => ({
  getActiveHarness: vi.fn(async () => box.harness),
  getActiveHarnessSource: vi.fn(async () => ({ active: box.harness, defaulted: false, edition: box.edition, locked: box.edition !== "dual" })),
}));
const connect = vi.hoisted(() => ({
  readClawAiSession: vi.fn(async () => box.session),
  clearClawAiSession: vi.fn(async () => undefined),
}));
// The real window (`isClawAiSessionConfiguring`); only the session file is faked.
vi.mock("@/lib/clawai-connect", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/clawai-connect")>()), ...connect }));
const gateway = vi.hoisted(() => ({
  readGatewayConfigBaseline: vi.fn(async () => ({ hash: "before" })),
  awaitGatewayHotApply: vi.fn(async () => box.hot),
  restartGatewayAnsweringEarly: vi.fn(async () => {
    if (box.restartRefused) throw new Error("Unit clawbox-gateway.service is masked.");
    return { back: Promise.resolve(true) };
  }),
  diffConfigPaths: vi.fn((a: unknown, b: unknown) => (JSON.stringify(a) === JSON.stringify(b) ? [] : ["models"])),
}));
vi.mock("@/lib/gateway-hot-apply", () => gateway);
const readiness = vi.hoisted(() => ({ calls: 0 }));
vi.mock("@/lib/coding-agent", () => ({
  getCodingAgentStatus: vi.fn(async () => ({ ready: box.ready[Math.min(readiness.calls++, box.ready.length - 1)] })),
}));
const refresh = vi.hoisted(() => ({ refreshCodingAgentToolsIfReadinessChanged: vi.fn(async () => undefined) }));
vi.mock("@/lib/coding-agent-mcp-refresh", () => refresh);
// TASK-3850: the coding agent's shared copy of the ChatGPT sign-in follows the sign-out.
const codingOpenAI = vi.hoisted(() => ({ setSharedChatGPT: vi.fn(async () => undefined) }));
vi.mock("@/lib/coding-openai", () => codingOpenAI);

// ── Hermes ──────────────────────────────────────────────────────────────────
const hermesYaml = vi.hoisted(() => ({
  hermesConfigPath: vi.fn(() => `${tmp}/hermes/config.yaml`),
  // A key with keys under it is a block: `present`, as the real reader says.
  resolveHermesConfigValue: vi.fn(async (key: string) => {
    if (box.hermesConfigUnreadable) return { state: "unreadable" };
    if (Object.hasOwn(box.hermesConfig, key)) return { state: "value", value: box.hermesConfig[key] };
    return Object.keys(box.hermesConfig).some((k) => k.startsWith(`${key}.`)) ? { state: "present" } : { state: "absent" };
  }),
  // The merge path keeps the previous revision beside the file, as the real
  // one does; unsetting a block takes everything under it.
  patchHermesConfig: vi.fn(async (patch: { unset?: string[] }) => {
    const previous = Object.entries(box.hermesConfig).map(([k, v]) => `${k}: ${v}`).join("\n");
    fs.writeFileSync(`${tmp}/hermes/config.yaml.bak`, previous, { mode: 0o600 });
    for (const key of patch.unset ?? []) {
      for (const k of Object.keys(box.hermesConfig)) if (k === key || k.startsWith(`${key}.`)) delete box.hermesConfig[k];
    }
    return { mode: "merge", backupPath: `${tmp}/hermes/config.yaml.bak` };
  }),
}));
vi.mock("@/lib/hermes-config-yaml", () => hermesYaml);
const hermesEnv = vi.hoisted(() => ({
  hermesHome: vi.fn(() => `${tmp}/hermes`),
  hermesEnvPath: vi.fn(() => `${tmp}/hermes/.env`),
  getHermesEnvValue: vi.fn(async (key: string) => box.hermesEnv[key] ?? null),
  clearHermesEnvValues: vi.fn(async (keys: string[]) => { for (const key of keys) delete box.hermesEnv[key]; }),
}));
vi.mock("@/lib/hermes-env", () => hermesEnv);
vi.mock("@/lib/hermes-image-plugin", () => ({ HERMES_IMAGE_TOKEN_ENV: "CLAWBOX_AI_TOKEN" }));
const hermesCli = vi.hoisted(() => ({ runHermesCli: vi.fn() }));
vi.mock("@/lib/hermes-cli", () => hermesCli);
const modelOptions = vi.hoisted(() => ({ invalidateModelOptions: vi.fn(), getModelOptions: vi.fn(), readLiveProviderAuth: vi.fn(), probeStillOwed: vi.fn(async () => false) }));
vi.mock("@/lib/hermes-model-options", () => modelOptions);
const bounce = vi.hoisted(() => ({ bounceHermesDashboardShared: vi.fn(async () => box.bounce) }));
vi.mock("@/lib/hermes-bounce-claim", () => bounce);
const messaging = vi.hoisted(() => ({ restartHermesGatewayIfRunning: vi.fn(async () => null) }));
vi.mock("@/lib/clawbox-mcp-registration", () => messaging);

import { copyFingerprint } from "@/lib/credential-copies";
import { resolveSignOutTarget, signOutOfProvider, signOutRefusal } from "@/lib/provider-sign-out";
import { hermesStillSignedIn } from "@/lib/provider-sign-out-hermes";
import { resetBackgroundTasksForTests, startBackgroundTask } from "@/lib/background-tasks";
import { withProviderChangeLock } from "@/lib/provider-change-lock";

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

type AuthJson = { version: 1; providers: Record<string, unknown>; credential_pool: Record<string, Record<string, unknown>[]> };

function writeAuth(auth: AuthJson): void {
  fs.writeFileSync(path.join(HERMES_DIR, "auth.json"), JSON.stringify(auth), { mode: 0o600 });
}

function readAuth(): AuthJson {
  return JSON.parse(fs.readFileSync(path.join(HERMES_DIR, "auth.json"), "utf8")) as AuthJson;
}

/** A box on Hermes with ClawBox AI as the default and OpenRouter, Anthropic and Gemini connected. */
function hermesBox(): void {
  box.harness = "hermes";
  box.edition = "hermes";
  box.config = {};
  box.gatewayStore = {};
  box.hermesConfig = {
    "model.provider": "clawai",
    "model.default": "deepseek-v4-flash",
    "providers.clawai.base_url": "https://proxy",
    "providers.clawai.api_key": TOKEN,
    // ClawBox AI's cloud voice carries the token too.
    "tts.openai.api_key": TOKEN,
  };
  box.hermesEnv = { CLAWBOX_AI_TOKEN: TOKEN, TELEGRAM_BOT_TOKEN: "owners-bot-token" };
  writeAuth({
    version: 1,
    providers: { anthropic: { access_token: "anthropic-oauth-access-0123" } },
    credential_pool: {
      openrouter: [{ id: "087208", label: "api-key-1", source: "manual", access_token: OPENROUTER_KEY }],
      anthropic: [{ id: "a1b2c3", label: "claude", source: "hermes_pkce", access_token: "anthropic-oauth-access-0123" }],
      gemini: [{ id: "g1h2i3", label: "api-key-1", source: "manual", access_token: GOOGLE_KEY }],
      // Seeded from config.yaml by Hermes itself: a fingerprint, never the key.
      "custom:clawai": [{ id: "4c3b30", label: "clawai", source: "config:clawai", secret_fingerprint: "sha256:00" }],
    },
  });
  fs.writeFileSync(path.join(HERMES_DIR, "backups", "config", "config.yaml.good.20261102-202429"), `providers:\n  clawai:\n    api_key: ${TOKEN}\n  openrouter:\n    note: keep\n`, { mode: 0o600 });
}

beforeEach(() => {
  vi.clearAllMocks();
  readiness.calls = 0;
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.mkdirSync(OPENCLAW_DIR, { recursive: true });
  fs.mkdirSync(path.join(HERMES_DIR, "backups", "config"), { recursive: true });
  box.harness = "openclaw";
  box.edition = "openclaw";
  box.gatewayStore = { "deepseek:default": { provider: "deepseek", type: "api_key" } };
  box.storeUnreadable = false;
  box.configStoreUnreadable = false;
  box.restartRefused = false;
  box.logoutWorks = true;
  box.config = signedInConfig();
  box.store = {
    clawai_token: TOKEN,
    clawai_tier: "flash",
    clawai_plan_tier: "flash",
    ai_model_explicit_picks: { clawai: "deepseek-v4-flash", openai: "gpt-5.6" },
    ai_model_provider: "clawai",
  };
  box.session = null;
  box.hot = { applied: true, how: "hot-reload" };
  box.ready = [true, false];
  box.hermesConfig = {};
  box.hermesConfigUnreadable = false;
  box.hermesEnv = {};
  box.hermesRemoveWorks = true;
  box.bounce = "restarted";
  box.compactRefused = false;
  box.storeSecretsUnreadable = false;
  box.agentCompactRefused = false;
  box.fullStoreUnreadable = false;
  cli.readConfig.mockImplementation(async () => structuredClone(box.config));
  cli.readConfigStrict.mockImplementation(async () => structuredClone(box.config));
  cli.spawnOpenclawCli.mockImplementation(async (args: string[]) => {
    if (args.join(" ") === "doctor --state-sqlite compact") {
      if (box.compactRefused) throw new Error("Cannot run state SQLite compaction: the state database is busy");
      // Core's VACUUM: only what the store still holds stays in the file, and the WAL is emptied.
      const live = path.join(OPENCLAW_DIR, "state", "openclaw.sqlite");
      fs.mkdirSync(path.dirname(live), { recursive: true });
      fs.writeFileSync(live, Object.values(box.gatewayStore).flatMap((p) => p.secrets ?? []).join(" "));
      fs.rmSync(`${live}-wal`, { force: true });
      return "";
    }
    if (args.slice(0, 3).join(" ") === "doctor --session-sqlite compact") {
      if (box.agentCompactRefused) throw new Error("Cannot run session SQLite compaction: the state database is busy");
      // Core's VACUUM of the agent's database: no old page keeps a deleted row.
      const db = new DatabaseSync(path.join(OPENCLAW_DIR, "agents", args[4], "agent", "openclaw-agent.sqlite"));
      db.exec("VACUUM");
      db.close();
      return "";
    }
    const [models, auth, logout, profileId, yes] = args;
    if (models !== "models" || auth !== "auth" || logout !== "logout" || yes !== "--yes") throw new Error(`unexpected ${args.join(" ")}`);
    if (!box.logoutWorks) throw new Error("logout failed");
    delete box.gatewayStore[profileId];
    unsetPath(box.config, `auth.profiles.${profileId}`);
    return { stdout: "", stderr: "" };
  });
  cli.runOpenclawConfigUnset.mockImplementation(async (dotted: string) => { unsetPath(box.config, dotted); });
  credentials.resolveClawaiToken.mockImplementation(async () => {
    const inline = ((box.config.models as { providers?: Record<string, { apiKey?: unknown }> } | undefined)?.providers?.deepseek?.apiKey);
    return typeof inline === "string" ? inline : (typeof box.store.clawai_token === "string" ? box.store.clawai_token : null);
  });
  hermesCli.runHermesCli.mockImplementation(async (args: string[]) => {
    const auth = readAuth();
    if (args[0] === "auth" && args[1] === "remove") {
      if (!box.hermesRemoveWorks) return { code: 1, stdout: "", stderr: "locked" };
      const [, , key, target] = args;
      const rows = auth.credential_pool[key] ?? [];
      const index = rows.findIndex((row, i) => row.id === target || String(i + 1) === target);
      if (index < 0) return { code: 1, stdout: "", stderr: `No credential matching "${target}"` };
      rows.splice(index, 1);
      writeAuth(auth);
      return { code: 0, stdout: `Removed ${key} credential`, stderr: "" };
    }
    if (args[0] === "auth" && args[1] === "logout") {
      delete auth.providers[args[2]];
      delete auth.credential_pool[args[2]];
      writeAuth(auth);
      return { code: 0, stdout: "Logged out.", stderr: "" };
    }
    throw new Error(`unexpected hermes ${args.join(" ")}`);
  });
});

afterAll(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("signOutOfProvider — ClawBox AI on OpenClaw (#1369's sign-out, generalised)", () => {
  it("removes the profile natively, the key copies logout leaves, and the account's records — and says so", async () => {
    const result = await signOutOfProvider("clawai");
    expect(result).toEqual({ ok: true, changed: true, gatewayRestarting: false });

    expect(cli.spawnOpenclawCli).toHaveBeenCalledWith(["models", "auth", "logout", "deepseek:default", "--yes"], expect.objectContaining({ timeoutMs: 60_000 }));
    expect(cli.spawnOpenclawCli).toHaveBeenCalledTimes(1);
    expect(cli.runOpenclawConfigUnset.mock.calls.map((c) => c[0])).toEqual([
      "models.providers.deepseek.apiKey",
      "models.providers.litellm.apiKey",
      // Our own cloud voice goes whole: the boot script never withdraws it once the token is gone.
      "tts.providers.openai",
    ]);
    // The provider definition and the default stay: the chat says "sign in again".
    expect(box.config).toMatchObject({
      auth: { profiles: { "openai:manual": { provider: "openai" } } },
      models: { providers: { deepseek: { baseUrl: "https://proxy" }, anthropic: { apiKey: ANTHROPIC_KEY } } },
      agents: { defaults: { model: { primary: "deepseek/deepseek-v4-flash" } } },
      tts: { providers: { elevenlabs: { apiKey: "el-own" } } },
    });
    expect((box.config.tts as { providers: Record<string, unknown> }).providers).not.toHaveProperty("openai");
    expect((box.config.auth as { profiles: Record<string, unknown> }).profiles).not.toHaveProperty("deepseek:default");

    // The old account's token, badge, plan and pick gone; the rest kept.
    expect(box.store).toEqual({ ai_model_explicit_picks: { openai: "gpt-5.6" }, ai_model_provider: "clawai" });
    expect(credentials.forgetClawaiCredentialRefusal).toHaveBeenCalledTimes(1);
    expect(connect.clearClawAiSession).toHaveBeenCalledTimes(1);

    // The gateway is asked to apply the credential change, not restarted.
    expect(gateway.awaitGatewayHotApply).toHaveBeenCalledWith({ baseline: { hash: "before" }, configChanged: true, credentialsWritten: true });
    expect(gateway.restartGatewayAnsweringEarly).not.toHaveBeenCalled();
    // The coding tools follow the readiness the token gave them.
    expect(refresh.refreshCodingAgentToolsIfReadinessChanged).toHaveBeenCalledWith(true, false);
    // A single-edition OpenClaw box: Hermes is never asked.
    expect(hermesCli.runHermesCli).not.toHaveBeenCalled();
    expect(bounce.bounceHermesDashboardShared).not.toHaveBeenCalled();
  });

  it("leaves the owner's own keys, takes every ClawBox AI copy — and only the key out of an owner's own voice entry", async () => {
    box.config = signedInConfig("sk-owners-own-litellm-key");
    (box.config.models as { providers: Record<string, unknown> }).providers.openai = { apiKey: "claw_legacy_image_slot" };
    box.config.tts = { providers: { openai: { baseUrl: "https://owners-own/v1", apiKey: TOKEN } } };
    expect(await signOutOfProvider("clawai")).toMatchObject({ ok: true });
    expect(cli.runOpenclawConfigUnset.mock.calls.map((c) => c[0])).toEqual([
      "models.providers.deepseek.apiKey",
      "models.providers.openai.apiKey",
      "tts.providers.openai.apiKey",
    ]);
    expect(box.config).toMatchObject({
      models: { providers: { litellm: { apiKey: "sk-owners-own-litellm-key" } } },
      tts: { providers: { openai: { baseUrl: "https://owners-own/v1" } } },
    });
  });

  it("takes the memory search's remote key too, wherever the core keeps it", async () => {
    box.config.memory = { search: { remote: { baseUrl: "https://proxy/v1", apiKey: TOKEN }, provider: "openai" } };
    box.config.agents = { defaults: { model: { primary: "deepseek/deepseek-v4-flash" }, memorySearch: { remote: { apiKey: "claw_other_device_token" } } } };
    expect(await signOutOfProvider("clawai")).toMatchObject({ ok: true });
    expect(cli.runOpenclawConfigUnset.mock.calls.map((c) => c[0])).toEqual([
      "models.providers.deepseek.apiKey",
      "models.providers.litellm.apiKey",
      "agents.defaults.memorySearch.remote.apiKey",
      "tts.providers.openai",
      "memory.search.remote.apiKey",
    ]);
    expect(box.config).toMatchObject({ memory: { search: { remote: { baseUrl: "https://proxy/v1" }, provider: "openai" } } });
  });

  it("clears the token out of openclaw.json's backups, and leaves an owner's other keys in them", async () => {
    const backup = path.join(OPENCLAW_DIR, "openclaw.json.bak.1");
    const lastGood = path.join(OPENCLAW_DIR, "openclaw.json.last-good");
    const other = path.join(OPENCLAW_DIR, "notes.json");
    fs.writeFileSync(backup, JSON.stringify(signedInConfig()), { mode: 0o600 });
    fs.writeFileSync(lastGood, JSON.stringify(signedInConfig()), { mode: 0o600 });
    fs.writeFileSync(other, JSON.stringify({ apiKey: TOKEN }));
    expect(await signOutOfProvider("clawai")).toMatchObject({ ok: true });
    for (const file of [backup, lastGood]) {
      const text = fs.readFileSync(file, "utf8");
      expect(text).not.toContain(TOKEN);
      expect(text).toContain(ANTHROPIC_KEY);
      // Still a file the gateway could roll back to.
      expect(JSON.parse(text)).toMatchObject({ models: { providers: { deepseek: { apiKey: "" } } } });
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    }
    // Only the config's own copies are the sign-out's.
    expect(fs.readFileSync(other, "utf8")).toContain(TOKEN);
  });

  it("signs out a box where only the voice copy was left, rather than answer it already signed out", async () => {
    box.gatewayStore = {};
    box.config = { models: { providers: { deepseek: { baseUrl: "https://proxy" } } }, tts: signedInConfig().tts };
    box.store = {};
    expect(await signOutOfProvider("clawai")).toMatchObject({ ok: true, changed: true });
    expect(cli.runOpenclawConfigUnset.mock.calls.map((c) => c[0])).toEqual(["tts.providers.openai"]);
  });

  it("removes a profile entry logout could not, with config unset", async () => {
    box.logoutWorks = false;
    box.gatewayStore = {};
    expect(await signOutOfProvider("clawai")).toMatchObject({ ok: true, changed: true });
    expect(cli.runOpenclawConfigUnset.mock.calls.map((c) => c[0])).toEqual([
      "auth.profiles.deepseek:default",
      "models.providers.deepseek.apiKey",
      "models.providers.litellm.apiKey",
      "tts.providers.openai",
    ]);
  });

  it("restarts the gateway when it does not confirm the change, and follows one it is making itself", async () => {
    box.hot = { applied: false, why: "timeout" };
    expect(await signOutOfProvider("clawai")).toEqual({ ok: true, changed: true, gatewayRestarting: true });
    expect(gateway.restartGatewayAnsweringEarly).toHaveBeenCalledTimes(1);

    vi.clearAllMocks();
    box.config = signedInConfig();
    box.gatewayStore = { "deepseek:default": { provider: "deepseek", type: "api_key" } };
    box.store.clawai_token = TOKEN;
    box.hot = { applied: false, why: "gateway-restarting" };
    expect(await signOutOfProvider("clawai")).toEqual({ ok: true, changed: true, gatewayRestarting: true });
    expect(gateway.restartGatewayAnsweringEarly).not.toHaveBeenCalled();
  });

  it("never answers signed out while the gateway's store still holds the profile — and the coding agent still hears the token is gone", async () => {
    box.logoutWorks = false;
    const result = await signOutOfProvider("clawai");
    expect(result).toMatchObject({ ok: false, kind: "still_signed_in", error: expect.stringMatching(/ClawBox AI sign-in could not be removed from the gateway's auth store/) });
    expect(box.store.clawai_token).toBeUndefined();
    expect(refresh.refreshCodingAgentToolsIfReadinessChanged).toHaveBeenCalledWith(true, false);
  });

  it("never answers signed out over a store it could not read to check", async () => {
    box.configStoreUnreadable = true;
    expect(await signOutOfProvider("clawai")).toMatchObject({ ok: false, kind: "still_signed_in", error: expect.stringMatching(/checked in the ClawBox config store/) });
    box.configStoreUnreadable = false;
    box.config = signedInConfig();
    box.gatewayStore = { "deepseek:default": { provider: "deepseek", type: "api_key" } };
    box.store.clawai_token = TOKEN;
    cli.readConfigStrict.mockRejectedValueOnce(new Error("openclaw.json is not valid JSON"));
    expect(await signOutOfProvider("clawai")).toMatchObject({ ok: false, kind: "still_signed_in", error: expect.stringMatching(/checked in openclaw.json/) });
    box.config = signedInConfig();
    box.gatewayStore = { "deepseek:default": { provider: "deepseek", type: "api_key" } };
    box.store.clawai_token = TOKEN;
    box.logoutWorks = false;
    box.storeUnreadable = true;
    expect(await signOutOfProvider("clawai")).toMatchObject({ ok: false, kind: "still_signed_in", error: expect.stringMatching(/checked in the gateway's auth store/) });
  });

  it("never answers signed out while the row's own reader still finds a ClawBox AI token", async () => {
    credentials.hasClawaiToken.mockResolvedValue(true);
    expect(await signOutOfProvider("clawai")).toMatchObject({ ok: false, kind: "still_signed_in", error: expect.stringMatching(/removed from the box's ClawBox AI sign-in/) });
  });

  it("says so when the gateway restart that would drop the old sign-in was refused", async () => {
    box.hot = { applied: false, why: "timeout" };
    box.restartRefused = true;
    expect(await signOutOfProvider("clawai")).toMatchObject({ ok: false, kind: "restart_refused" });
    // The box itself is signed out: a second tap has nothing left to remove.
    expect(box.store.clawai_token).toBeUndefined();
  });

  it("answers an already signed-out box at once, touching nothing", async () => {
    box.gatewayStore = {};
    box.config = { models: { providers: { deepseek: { baseUrl: "https://proxy" } } } };
    box.store = { ai_model_provider: "clawai" };
    expect(await signOutOfProvider("clawai")).toEqual({ ok: true, changed: false, gatewayRestarting: false });
    expect(cli.spawnOpenclawCli).not.toHaveBeenCalled();
    expect(cli.runOpenclawConfigUnset).not.toHaveBeenCalled();
    expect(gateway.awaitGatewayHotApply).not.toHaveBeenCalled();
  });

  it("refuses while a device login is writing its token — before anything is touched", async () => {
    box.session = { status: "configuring", createdAt: Date.now() };
    expect(await signOutOfProvider("clawai")).toMatchObject({ ok: false, kind: "sign_in_in_progress" });
    // The poll's window runs from when the configure began, not from the code.
    box.session = { status: "configuring", createdAt: Date.now() - 20 * 60_000, configuringStartedAt: Date.now() - 30_000 } as typeof box.session;
    expect(await signOutOfProvider("clawai")).toMatchObject({ ok: false, kind: "sign_in_in_progress" });
    expect(cli.spawnOpenclawCli).not.toHaveBeenCalled();
    expect(store.setMany).not.toHaveBeenCalled();
    expect(box.store.clawai_token).toBe(TOKEN);
  });

  it("goes ahead over a session whose sign-in task has ended — a web server that restarted under it never wrote the session", async () => {
    resetBackgroundTasksForTests();
    // A recent `configuring` naming a task the box no longer runs.
    box.session = { status: "configuring", createdAt: Date.now(), configuringStartedAt: Date.now(), taskId: "gone" } as typeof box.session;
    expect(await signOutOfProvider("clawai")).toMatchObject({ ok: true, changed: true });
  });

  it("still refuses while the session's sign-in task runs", async () => {
    resetBackgroundTasksForTests();
    let release!: () => void;
    const running = startBackgroundTask({
      kind: "provider-sign-in",
      group: "provider-auth",
      title: "Connecting ClawBox AI",
      meta: { subject: "clawai", action: "sign-in", label: "ClawBox AI" },
      run: () => new Promise((resolve) => { release = () => resolve({}); }),
    });
    if (!running.started) throw new Error("not started");
    box.session = { status: "configuring", createdAt: Date.now(), configuringStartedAt: Date.now(), taskId: running.task.id } as typeof box.session;
    expect(await signOutOfProvider("clawai")).toMatchObject({ ok: false, kind: "sign_in_in_progress" });
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    release();
    resetBackgroundTasksForTests();
  });

  it("says why it would refuse, before the route starts a task: the row, then the refusal", async () => {
    const target = await resolveSignOutTarget("clawai");
    expect(target).toMatchObject({ ok: true, harness: "openclaw", row: "clawai", label: "ClawBox AI" });
    if (!target.ok) throw new Error("no target");
    expect(await signOutRefusal(target)).toBeNull();
    box.session = { status: "configuring", createdAt: Date.now() };
    expect(await signOutRefusal(target)).toMatchObject({ kind: "sign_in_in_progress" });
    expect(await resolveSignOutTarget("llamacpp")).toMatchObject({ ok: false, kind: "unknown_provider" });
    // Nothing was touched by asking.
    expect(cli.spawnOpenclawCli).not.toHaveBeenCalled();
    expect(store.setMany).not.toHaveBeenCalled();
  });

  it("goes ahead over a configure the poll has already given up on", async () => {
    box.session = { status: "configuring", createdAt: Date.now() - 20 * 60_000, configuringStartedAt: Date.now() - 4 * 60_000 } as typeof box.session;
    expect(await signOutOfProvider("clawai")).toMatchObject({ ok: true, changed: true });
    expect(connect.clearClawAiSession).toHaveBeenCalled();
  });

  it("signs out of the default — the box's own provider stays the default, reading 'sign in again'", async () => {
    // signedInConfig's primary is ClawBox AI's: #1369's rule, kept.
    expect(await signOutOfProvider("clawai")).toMatchObject({ ok: true });
    expect(box.config).toMatchObject({ agents: { defaults: { model: { primary: "deepseek/deepseek-v4-flash" } } } });
  });
});

describe("signOutOfProvider — every other provider on OpenClaw", () => {
  beforeEach(() => {
    box.config = everyProviderConfig();
    box.gatewayStore = everyProviderStore();
    box.store = {
      clawai_token: TOKEN,
      ai_model_explicit_picks: { clawai: "deepseek-v4-flash", openai: "gpt-5.6", codex: "gpt-5.6-codex", google: "gemini-3-pro", openrouter: "auto", anthropic: "claude-sonnet-5" },
      ai_model_unavailable: { openai: { "gpt-old": { reason: "not_found", at: Date.now() } }, google: { "gemini-old": { reason: "not_found", at: Date.now() } } },
      provider_verified_at: { openrouter: new Date().toISOString(), clawai: new Date().toISOString() },
      anthropic_accounts: [{ id: "1a2b3c4d", kind: "oauth" }],
    };
  });

  const profilesNow = () => Object.keys((box.config.auth as { profiles: Record<string, unknown> }).profiles);
  const providersNow = () => (box.config.models as { providers: Record<string, Record<string, unknown>> }).providers;
  const loggedOut = () => cli.spawnOpenclawCli.mock.calls.map((c) => (c[0] as string[])[3]);
  const unset = () => cli.runOpenclawConfigUnset.mock.calls.map((c) => c[0]);

  it("OpenAI: its API key and its ChatGPT sign-in, and its picks — never ClawBox AI's image key in the openai slot", async () => {
    expect(await signOutOfProvider("openai")).toEqual({ ok: true, changed: true, gatewayRestarting: false });
    expect(loggedOut().sort()).toEqual(["openai:chatgpt", "openai:default"]);
    expect(unset()).toEqual(["auth.order.openai"]);
    expect(profilesNow()).not.toContain("openai:default");
    expect(profilesNow()).not.toContain("openai:chatgpt");
    expect(providersNow().openai).toEqual({ apiKey: "claw_legacy_image_slot_0123" });
    expect(box.store.ai_model_explicit_picks).toEqual({ clawai: "deepseek-v4-flash", google: "gemini-3-pro", openrouter: "auto", anthropic: "claude-sonnet-5" });
    expect(box.store.ai_model_unavailable).not.toHaveProperty("openai");
    expect(box.store.ai_model_unavailable).toHaveProperty("google");
    // ClawBox AI, its token and the owner's voice key: untouched.
    expect(box.store.clawai_token).toBe(TOKEN);
    expect(box.gatewayStore).toHaveProperty("deepseek:default");
    expect(box.config).toMatchObject({ tts: { providers: { openai: { apiKey: "sk-owners-voice-key-0123" } } } });
    expect(gateway.awaitGatewayHotApply).toHaveBeenCalledWith({ baseline: { hash: "before" }, configChanged: true, credentialsWritten: true });
    // ClawBox AI's records are its own sign-out's.
    expect(credentials.forgetClawaiCredentialRefusal).not.toHaveBeenCalled();
    expect(refresh.refreshCodingAgentToolsIfReadinessChanged).not.toHaveBeenCalled();
    // Coding runs stop using the ChatGPT sign-in: the switch goes off, which
    // takes only the shared copy away (coding-openai.test.ts).
    expect(codingOpenAI.setSharedChatGPT).toHaveBeenCalledExactlyOnceWith(false);
  });

  it("OpenRouter: the profile, the key inline in its definition and in the backups — the definition and the chat stay", async () => {
    const backup = path.join(OPENCLAW_DIR, "openclaw.json.bak");
    fs.writeFileSync(backup, JSON.stringify(everyProviderConfig()), { mode: 0o600 });
    expect(await signOutOfProvider("openrouter")).toMatchObject({ ok: true, changed: true });
    expect(loggedOut()).toEqual(["openrouter:default"]);
    expect(unset()).toEqual(["models.providers.openrouter.apiKey"]);
    expect(providersNow().openrouter).toEqual({ baseUrl: "https://openrouter.ai/api/v1" });
    expect(box.config).toMatchObject({ agents: { defaults: { model: { primary: "deepseek/deepseek-v4-flash" } } } });
    expect(box.store.provider_verified_at).toEqual({ clawai: expect.any(String) });
    const copy = fs.readFileSync(backup, "utf8");
    expect(copy).not.toContain(OPENROUTER_KEY);
    expect(copy).toContain(GOOGLE_KEY);
    expect(copy).toContain(TOKEN);
  });

  it("Google Gemini: its sign-in and the access token it keeps inline", async () => {
    expect(await signOutOfProvider("google")).toMatchObject({ ok: true });
    expect(loggedOut()).toEqual(["google:default"]);
    expect(unset()).toEqual(["models.providers.google.apiKey"]);
    expect(box.store.ai_model_explicit_picks).not.toHaveProperty("google");
    expect(providersNow().openrouter.apiKey).toBe(OPENROUTER_KEY);
  });

  it("Anthropic: its key, every profile the gateway holds for it and its order — the coding agent's accounts stay", async () => {
    expect(await signOutOfProvider("anthropic")).toMatchObject({ ok: true });
    expect(loggedOut().sort()).toEqual(["anthropic:clawbox-1a2b3c4d", "anthropic:default"]);
    expect(unset()).toEqual(["auth.order.anthropic", "models.providers.anthropic.apiKey"]);
    expect(Object.keys(box.gatewayStore).filter((id) => id.startsWith("anthropic:"))).toEqual([]);
    expect(box.store.anthropic_accounts).toEqual([{ id: "1a2b3c4d", kind: "oauth" }]);
    expect(codingOpenAI.setSharedChatGPT).not.toHaveBeenCalled();
  });

  it("xAI Grok: a SuperGrok sign-in the store holds", async () => {
    expect(await signOutOfProvider("xai")).toMatchObject({ ok: true });
    expect(loggedOut()).toEqual(["xai:default"]);
    expect(profilesNow()).not.toContain("xai:default");
  });

  it("names the agent on the logout when several agents are configured (TASK-2992)", async () => {
    // The core refuses a logout that names none then ("Multiple agents are
    // configured, but the model command has no explicit owner").
    cli.openclawSkillsAgentArgs.mockResolvedValueOnce(["--agent", "main"]);
    expect(await signOutOfProvider("xai")).toMatchObject({ ok: true });
    expect(cli.spawnOpenclawCli.mock.calls.map((c) => (c[0] as string[]).join(" "))).toEqual(["models auth logout xai:default --yes --agent main"]);
  });

  it("a profile only the gateway's store holds is signed out too", async () => {
    box.gatewayStore["openrouter:second"] = { provider: "openrouter", type: "api_key" };
    expect(await signOutOfProvider("openrouter")).toMatchObject({ ok: true });
    expect(loggedOut().sort()).toEqual(["openrouter:default", "openrouter:second"]);
  });

  it("refuses the default — make another provider the default first — and touches nothing", async () => {
    (box.config.agents as { defaults: { model: { primary: string } } }).defaults.model.primary = "openai/gpt-5.6";
    expect(await signOutOfProvider("openai")).toMatchObject({
      ok: false,
      kind: "is_default",
      error: "OpenAI GPT is the default provider. Make another provider the default first, then sign out of it.",
    });
    // A ChatGPT pick is the same row's default.
    (box.config.agents as { defaults: { model: { primary: string } } }).defaults.model.primary = "openai-codex/gpt-5.6-codex";
    expect(await signOutOfProvider("openai")).toMatchObject({ ok: false, kind: "is_default" });
    expect(cli.spawnOpenclawCli).not.toHaveBeenCalled();
    expect(codingOpenAI.setSharedChatGPT).not.toHaveBeenCalled();
    expect(store.setMany).not.toHaveBeenCalled();
  });

  it("a default write that arrives during the sign-out waits until the key is gone", async () => {
    // The sign-out is inside its removal (its first logout has started)...
    let inRemoval!: () => void;
    const removing = new Promise<void>((resolve) => { inRemoval = resolve; });
    const logout = cli.spawnOpenclawCli.getMockImplementation()!;
    cli.spawnOpenclawCli.mockImplementation(async (args: string[], opts: unknown) => {
      inRemoval();
      await tick();
      return logout(args, opts);
    });
    const signingOut = signOutOfProvider("openrouter");
    await removing;
    // ...when a second browser makes OpenRouter the default — through the
    // writer's own lock, as /setup-api/chat/model takes it.
    let seenByWriter: string[] | null = null;
    const write = withProviderChangeLock(async () => {
      seenByWriter = Object.keys(box.gatewayStore).filter((id) => id.startsWith("openrouter:"));
      (box.config.agents as { defaults: { model: { primary: string } } }).defaults.model.primary = "openrouter/auto";
    });
    expect(await signingOut).toMatchObject({ ok: true, changed: true });
    await write;
    // It ran after the removal, and so sees a provider with nothing to sign in with.
    expect(seenByWriter).toEqual([]);
  });

  it("a sign-out that arrives after a default write sees the new default, and touches nothing", async () => {
    const write = withProviderChangeLock(async () => {
      (box.config.agents as { defaults: { model: { primary: string } } }).defaults.model.primary = "openrouter/auto";
    });
    expect(await signOutOfProvider("openrouter")).toMatchObject({ ok: false, kind: "is_default" });
    await write;
    expect(cli.spawnOpenclawCli).not.toHaveBeenCalled();
    expect(box.gatewayStore).toHaveProperty("openrouter:default");
  });

  it("refuses when it cannot read which provider is the default, or none is set", async () => {
    cli.readConfigStrict.mockRejectedValueOnce(new Error("openclaw.json is not valid JSON"));
    expect(await signOutOfProvider("openrouter")).toMatchObject({ ok: false, kind: "default_unknown", error: expect.stringMatching(/could not read/) });
    delete (box.config.agents as { defaults: { model: Record<string, unknown> } }).defaults.model.primary;
    expect(await signOutOfProvider("openrouter")).toMatchObject({ ok: false, kind: "default_unknown", error: expect.stringMatching(/^No provider is set as the default/) });
    expect(cli.spawnOpenclawCli).not.toHaveBeenCalled();
  });

  it("never hands the CLI a profile id it would read as a flag — and says the sign-in is still there", async () => {
    (box.config.auth as { profiles: Record<string, unknown> }).profiles["--force"] = { provider: "openrouter", mode: "api_key" };
    expect(await signOutOfProvider("openrouter")).toMatchObject({ ok: false, kind: "still_signed_in", error: expect.stringMatching(/removed from openclaw.json/) });
    expect(loggedOut()).toEqual(["openrouter:default"]);
    expect(unset()).not.toContain("auth.profiles.--force");
  });

  it("leaves a value in the backups that another setting still holds live", async () => {
    // The owner's voice happens to use the same string as the OpenRouter key.
    (box.config.tts as { providers: { openai: { apiKey: string } } }).providers.openai.apiKey = OPENROUTER_KEY;
    const backup = path.join(OPENCLAW_DIR, "openclaw.json.last-good");
    fs.writeFileSync(path.join(OPENCLAW_DIR, "openclaw.json"), JSON.stringify(box.config));
    fs.writeFileSync(backup, JSON.stringify(everyProviderConfig()), { mode: 0o600 });
    cli.runOpenclawConfigUnset.mockImplementation(async (dotted: string) => {
      unsetPath(box.config, dotted);
      fs.writeFileSync(path.join(OPENCLAW_DIR, "openclaw.json"), JSON.stringify(box.config));
    });
    expect(await signOutOfProvider("openrouter")).toMatchObject({ ok: true });
    expect(providersNow().openrouter).not.toHaveProperty("apiKey");
    expect(fs.readFileSync(backup, "utf8")).toContain(OPENROUTER_KEY);
  });

  it("never answers signed out while it cannot check ClawBox's records of the provider", async () => {
    box.configStoreUnreadable = true;
    expect(await signOutOfProvider("openrouter")).toMatchObject({ ok: false, kind: "still_signed_in", error: expect.stringMatching(/checked in the ClawBox config store/) });
  });

  it("never answers signed out while the store still holds the key", async () => {
    box.logoutWorks = false;
    // The entry and the inline key go with config unset, the store row does not.
    expect(await signOutOfProvider("openrouter")).toMatchObject({
      ok: false,
      kind: "still_signed_in",
      error: expect.stringMatching(/^The OpenRouter sign-in could not be removed from the gateway's auth store\./),
    });
  });

  it("answers a provider that holds nothing as already signed out, touching nothing", async () => {
    box.config = signedInConfig();
    box.gatewayStore = { "deepseek:default": { provider: "deepseek", type: "api_key" } };
    expect(await signOutOfProvider("openrouter")).toEqual({ ok: true, changed: false, gatewayRestarting: false });
    expect(cli.spawnOpenclawCli).not.toHaveBeenCalled();
    expect(cli.runOpenclawConfigUnset).not.toHaveBeenCalled();
    expect(gateway.awaitGatewayHotApply).not.toHaveBeenCalled();
  });

  it("refuses an on-device engine, an unknown shape and the auto provider", async () => {
    for (const id of ["llamacpp", "ollama", "", "../etc", "auto"]) {
      expect(await signOutOfProvider(id), id).toMatchObject({ ok: false, kind: "unknown_provider" });
    }
    expect(cli.spawnOpenclawCli).not.toHaveBeenCalled();
  });
});

describe("signOutOfProvider — the copies OpenClaw's core keeps of its store (TASK-3457)", () => {
  const ACCESS = "sk-ant-oat01-FAKE-signed-in-access-0123";
  const REFRESH = "sk-ant-ort01-FAKE-signed-in-refresh-0123";
  const STATE = path.join(OPENCLAW_DIR, "state");
  const AGENT = path.join(OPENCLAW_DIR, "agents", "main", "agent");
  const ARCHIVE = path.join(AGENT, "auth-profiles.json.migrated-2026-12-12T10-48-19.781Z-27cb1bfc-375e-45da-85fa-24d9e2f05a60");
  const BACKUP = path.join(STATE, "openclaw.sqlite.pre-startup-migration-8e57e655-931c-4013-a185-dafa36733fad.bak");
  const LIVE = path.join(STATE, "openclaw.sqlite");

  beforeEach(() => {
    box.config = everyProviderConfig();
    box.gatewayStore = {
      ...everyProviderStore(),
      "anthropic:default": { provider: "anthropic", type: "oauth", secrets: [ACCESS, REFRESH] },
      "openrouter:default": { provider: "openrouter", type: "api_key", secrets: [OPENROUTER_KEY] },
    };
    fs.mkdirSync(STATE, { recursive: true });
    fs.mkdirSync(AGENT, { recursive: true });
    const profiles = {
      "anthropic:default": { type: "oauth", provider: "anthropic", access: ACCESS, refresh: REFRESH, expires: 1_900_000_000_000 },
      "openrouter:default": { type: "api_key", provider: "openrouter", key: OPENROUTER_KEY },
    };
    // The legacy file core archived when it imported it.
    fs.writeFileSync(ARCHIVE, JSON.stringify({ version: 1, profiles }), { mode: 0o600 });
    // Its doctor's backup of the state database.
    const db = new DatabaseSync(BACKUP);
    db.exec("CREATE TABLE config_machine_state (state_key TEXT NOT NULL PRIMARY KEY, value_json TEXT NOT NULL, updated_at_ms INTEGER NOT NULL) STRICT");
    db.prepare("INSERT INTO config_machine_state VALUES (?, ?, ?)").run("authProfiles.store", JSON.stringify({ version: 1, profiles }), 1);
    db.close();
    // The live database: the removed rows in its old pages and its WAL.
    fs.writeFileSync(LIVE, `old page ${ACCESS} ${REFRESH} live row ${OPENROUTER_KEY}`);
    fs.writeFileSync(`${LIVE}-wal`, `frame ${ACCESS}`);
  });

  it("takes the removed values out of each, the state database by core's compaction with the gateway stopped — another provider's key stays", async () => {
    expect(await signOutOfProvider("anthropic")).toEqual({ ok: true, changed: true, gatewayRestarting: false });
    expect(authOps.withOpenclawGatewayStopped).toHaveBeenCalledTimes(1);
    expect(cli.spawnOpenclawCli).toHaveBeenCalledWith(["doctor", "--state-sqlite", "compact"], expect.objectContaining({ env: expect.objectContaining({ OPENCLAW_SUPERVISOR_MODE: "external" }) }));
    // The compaction's restart is the apply: no second one.
    expect(gateway.restartGatewayAnsweringEarly).not.toHaveBeenCalled();

    const archive = fs.readFileSync(ARCHIVE, "utf8");
    expect(archive).not.toContain(ACCESS);
    expect(archive).not.toContain(REFRESH);
    expect(JSON.parse(archive).profiles["openrouter:default"].key).toBe(OPENROUTER_KEY);

    // Still a database, whole, its row without the values — in no page either.
    const db = new DatabaseSync(BACKUP, { readOnly: true });
    expect(db.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
    const row = db.prepare("SELECT value_json FROM config_machine_state").get() as { value_json: string };
    db.close();
    expect(JSON.parse(row.value_json).profiles["openrouter:default"].key).toBe(OPENROUTER_KEY);
    expect(fs.readFileSync(BACKUP).includes(ACCESS) || fs.readFileSync(BACKUP).includes(REFRESH)).toBe(false);

    expect(fs.readFileSync(LIVE, "utf8")).not.toContain(ACCESS);
    expect(fs.readFileSync(LIVE, "utf8")).toContain(OPENROUTER_KEY);
    expect(fs.existsSync(`${LIVE}-wal`)).toBe(false);
  });

  it("never answers signed out while the state database still holds the values — and names it", async () => {
    box.compactRefused = true;
    const result = await signOutOfProvider("anthropic");
    expect(result).toMatchObject({ ok: false, kind: "still_signed_in" });
    expect((result as { error: string }).error).toContain("OpenClaw's state database");
    expect((result as { error: string }).error).not.toContain("backups");
    // The copies it could clear are cleared all the same.
    expect(fs.readFileSync(ARCHIVE, "utf8")).not.toContain(ACCESS);
  });

  it("compacts the state database for a fenced sign-in too, whose real tokens are not known", async () => {
    box.gatewayStore["anthropic:default"] = { provider: "anthropic", type: "oauth", secrets: [], fenced: true };
    expect(await signOutOfProvider("anthropic")).toMatchObject({ ok: true });
    expect(authOps.withOpenclawGatewayStopped).toHaveBeenCalledTimes(1);
  });

  it("never answers signed out when the store's values could not be read to look for them", async () => {
    box.storeSecretsUnreadable = true;
    const result = await signOutOfProvider("anthropic");
    expect(result).toMatchObject({ ok: false, kind: "still_signed_in" });
    expect((result as { error: string }).error).toContain("could not be checked in the gateway's auth store");
  });

  it("leaves a value another profile of the store still holds", async () => {
    box.gatewayStore["anthropic:clawbox-1a2b3c4d"] = { provider: "anthropic", type: "token", secrets: [] };
    box.gatewayStore["openrouter:second"] = { provider: "openrouter", type: "token", secrets: [REFRESH] };
    expect(await signOutOfProvider("anthropic")).toMatchObject({ ok: true });
    const archive = fs.readFileSync(ARCHIVE, "utf8");
    expect(archive).not.toContain(ACCESS);
    expect(archive).toContain(REFRESH);
  });

  /** A SQLite copy holding the two profiles, as core's copies of the store are. */
  function sqliteCopy(file: string): void {
    const profiles = {
      "anthropic:default": { type: "oauth", provider: "anthropic", access: ACCESS, refresh: REFRESH, expires: 1_900_000_000_000 },
      "openrouter:default": { type: "api_key", provider: "openrouter", key: OPENROUTER_KEY },
    };
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const db = new DatabaseSync(file);
    db.exec("CREATE TABLE config_machine_state (state_key TEXT NOT NULL PRIMARY KEY, value_json TEXT NOT NULL, updated_at_ms INTEGER NOT NULL) STRICT");
    db.prepare("INSERT INTO config_machine_state VALUES (?, ?, ?)").run("authProfiles.store", JSON.stringify({ version: 1, profiles }), 1);
    db.close();
  }

  function sqliteKeeps(file: string): void {
    const db = new DatabaseSync(file, { readOnly: true });
    expect(db.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
    const row = db.prepare("SELECT value_json FROM config_machine_state").get() as { value_json: string };
    db.close();
    expect(JSON.parse(row.value_json).profiles["openrouter:default"].key).toBe(OPENROUTER_KEY);
    expect([file, fs.readFileSync(file).includes(ACCESS) || fs.readFileSync(file).includes(REFRESH)]).toEqual([file, false]);
  }

  it("clears every other kind of copy core and ClawBox leave: a rolled-back sign-in, doctor's cron and scoped backups, the convergence copies, an update capture", async () => {
    const FAILED = path.join(AGENT, "auth-profiles.json.failed-2026-12-12T10-48-19-781Z");
    fs.copyFileSync(ARCHIVE, FAILED);
    const sqliteKinds = [
      path.join(STATE, "openclaw.sqlite.doctor-cron-1797076646447-27cb1bfc-375e-45da-85fa-24d9e2f05a60.bak"),
      path.join(STATE, "openclaw.sqlite.pre-startup-migration-8e57e655-931c-4013-a185-dafa36733fad.scoped.bak"),
      path.join(STATE, "openclaw.sqlite.pre-2026.12.6-release-d2bdde99bd3e-2026-12-08T20-56-39.852Z.convergence"),
      path.join(AGENT, "openclaw-agent.sqlite.pre-2026.12.6-release-d2bdde99bd3e-2026-12-08T20-56-39.852Z.convergence"),
    ];
    const capture = `${OPENCLAW_DIR}.update-captures/doctor-7583d8ef-4247-4afa-bcea-ed1d5bf3a334`;
    const capturedDb = path.join(capture, "payload", "0");
    const capturedConfig = path.join(capture, "payload", "4");
    const manifest = JSON.stringify({ schemaVersion: 2, entries: [{ archivePath: "payload/0", sha256: "0".repeat(64) }] });
    for (const file of [...sqliteKinds, capturedDb]) sqliteCopy(file);
    fs.writeFileSync(capturedConfig, JSON.stringify({ models: { providers: { openrouter: { apiKey: OPENROUTER_KEY } } }, note: `${ACCESS} ${REFRESH}` }, null, 2));
    fs.writeFileSync(path.join(capture, "manifest.json"), manifest);

    expect(await signOutOfProvider("anthropic")).toEqual({ ok: true, changed: true, gatewayRestarting: false });
    const failed = fs.readFileSync(FAILED, "utf8");
    expect(failed).not.toContain(ACCESS);
    expect(JSON.parse(failed).profiles["openrouter:default"].key).toBe(OPENROUTER_KEY);
    for (const file of [...sqliteKinds, capturedDb]) sqliteKeeps(file);
    const config = fs.readFileSync(capturedConfig, "utf8");
    expect(config).not.toContain(ACCESS);
    expect(JSON.parse(config).models.providers.openrouter.apiKey).toBe(OPENROUTER_KEY);
    // The capture's own record is core's: never edited.
    expect(fs.readFileSync(path.join(capture, "manifest.json"), "utf8")).toBe(manifest);
  });

  it("never answers signed out over a copy it could not clear — and names the place", async () => {
    // Under a doctor backup's name, but no database: nothing can be rewritten in it.
    fs.writeFileSync(path.join(STATE, "openclaw.sqlite.doctor-cron-1797076646447-27cb1bfc-375e-45da-85fa-24d9e2f05a60.bak"), `not a database ${ACCESS}`);
    const result = await signOutOfProvider("anthropic");
    expect(result).toMatchObject({ ok: false, kind: "still_signed_in" });
    expect((result as { error: string }).error).toContain("could not be removed from OpenClaw's database backups");
  });

  it("reads a copy bigger than any one string in chunks — a value across a chunk's edge too", async () => {
    // A small database with ~513 MB after its pages — past the ~512 MB a
    // string may hold; sparse, so it costs no disk. SQLite reads it whole.
    const big = path.join(STATE, "openclaw.sqlite.pre-startup-migration-0b6c1f0e-1d2b-4c3a-9e8f-7a6b5c4d3e2f.bak");
    const db = new DatabaseSync(big);
    db.exec("CREATE TABLE notes (v TEXT)");
    db.close();
    fs.truncateSync(big, 513 * 1024 * 1024);
    expect(await signOutOfProvider("anthropic")).toMatchObject({ ok: true });

    // The next sign-in's value, straddling the first chunk's edge in the
    // bytes after the pages: only the byte scan sees it, and the VACUUM it
    // calls for takes it out.
    box.gatewayStore["anthropic:default"] = { provider: "anthropic", type: "oauth", secrets: [ACCESS, REFRESH] };
    box.config = everyProviderConfig();
    const fd = fs.openSync(big, "r+");
    fs.writeSync(fd, Buffer.from(ACCESS), 0, ACCESS.length, 8 * 1024 * 1024 - 10);
    fs.closeSync(fd);
    expect(await signOutOfProvider("anthropic")).toMatchObject({ ok: true });
    expect(fs.statSync(big).size).toBeLessThan(1024 * 1024);
    expect(fs.readFileSync(big).includes(ACCESS)).toBe(false);
  }, 60_000);

  it("names the state database when it had to be compacted and was not, whatever its bytes say", async () => {
    // The value split over an overflow page: no byte scan sees it.
    fs.writeFileSync(LIVE, `live row ${OPENROUTER_KEY}`);
    fs.rmSync(`${LIVE}-wal`, { force: true });
    box.compactRefused = true;
    const result = await signOutOfProvider("anthropic");
    expect(result).toMatchObject({ ok: false, kind: "still_signed_in" });
    expect((result as { error: string }).error).toContain("OpenClaw's state database");
  });

  it("never calls a database copy clean that failed its integrity check — could not be checked, when no byte holds the value", async () => {
    // Opens, but its index no longer agrees with its table.
    const broken = path.join(STATE, "openclaw.sqlite.doctor-cron-1797076646447-27cb1bfc-375e-45da-85fa-24d9e2f05a60.bak");
    const db = new DatabaseSync(broken);
    db.exec("CREATE TABLE t (v TEXT); CREATE INDEX t_v ON t (v)");
    const insert = db.prepare("INSERT INTO t VALUES (?)");
    for (let i = 0; i < 50; i++) insert.run(`row-${i}`);
    const root = (db.prepare("SELECT rootpage FROM sqlite_schema WHERE name = 't_v'").get() as { rootpage: number }).rootpage;
    const pageSize = (db.prepare("PRAGMA page_size").get() as { page_size: number }).page_size;
    db.close();
    const fd = fs.openSync(broken, "r+");
    const page = Buffer.alloc(pageSize);
    fs.readSync(fd, page, 0, pageSize, (root - 1) * pageSize);
    for (let at = page.indexOf("row-"); at >= 0; at = page.indexOf("row-", at + 1)) page.write("zzz-", at, "latin1");
    fs.writeSync(fd, page, 0, pageSize, (root - 1) * pageSize);
    fs.closeSync(fd);

    const result = await signOutOfProvider("anthropic");
    expect(result).toMatchObject({ ok: false, kind: "still_signed_in" });
    expect((result as { error: string }).error).toContain("could not be checked in OpenClaw's database backups");
    expect((result as { error: string }).error).not.toContain("could not be removed");
  });

  it("finds a store value of any length, and one JSON escapes, in every copy — and names a copy a text replace cannot clear", async () => {
    const LONG = `sk-ant-oat01-${"A".repeat(600)}`;
    const QUOTED = 'sk-ant-oat01-quoted"value-0123';
    box.gatewayStore["anthropic:default"] = { provider: "anthropic", type: "oauth", secrets: [LONG, QUOTED] };
    const profiles = {
      "anthropic:default": { type: "oauth", provider: "anthropic", access: LONG, refresh: QUOTED, expires: 1_900_000_000_000 },
      "openrouter:default": { type: "api_key", provider: "openrouter", key: OPENROUTER_KEY },
    };
    fs.writeFileSync(ARCHIVE, JSON.stringify({ version: 1, profiles }), { mode: 0o600 });
    fs.rmSync(BACKUP);
    const db = new DatabaseSync(BACKUP);
    db.exec("CREATE TABLE config_machine_state (state_key TEXT NOT NULL PRIMARY KEY, value_json TEXT NOT NULL, updated_at_ms INTEGER NOT NULL) STRICT");
    db.prepare("INSERT INTO config_machine_state VALUES (?, ?, ?)").run("authProfiles.store", JSON.stringify({ version: 1, profiles }), 1);
    db.close();
    fs.writeFileSync(LIVE, `old page ${JSON.stringify(profiles)} live row ${OPENROUTER_KEY}`);

    const result = await signOutOfProvider("anthropic");
    // The JSON copy keeps them (a text replace takes a plain key of 512 at most) and is named.
    expect(result).toMatchObject({ ok: false, kind: "still_signed_in" });
    expect((result as { error: string }).error).toContain("could not be removed from OpenClaw's archived auth-profiles.json");
    // The database copies lose them, escaped form and all.
    const escaped = JSON.stringify(QUOTED).slice(1, -1);
    for (const file of [BACKUP, LIVE]) {
      const bytes = fs.readFileSync(file);
      expect([file, bytes.includes(LONG), bytes.includes(escaped)]).toEqual([file, false, false]);
    }
    expect(fs.readFileSync(BACKUP).includes(OPENROUTER_KEY)).toBe(true);
  });

  it("never calls the copies clean when a removed store value is too short to look for", async () => {
    box.gatewayStore["anthropic:default"] = { provider: "anthropic", type: "token", secrets: ["short"] };
    const result = await signOutOfProvider("anthropic");
    expect(result).toMatchObject({ ok: false, kind: "still_signed_in" });
    expect((result as { error: string }).error).toContain("could not be checked in OpenClaw's archived auth-profiles.json");
  });

  it("clears no copy while the whole store cannot be read to say which values another profile still holds — and says so", async () => {
    const backup = path.join(OPENCLAW_DIR, "openclaw.json.bak");
    fs.writeFileSync(backup, JSON.stringify({ models: { providers: { google: { apiKey: GOOGLE_KEY } } } }));
    box.fullStoreUnreadable = true;
    const result = await signOutOfProvider("google");
    expect(result).toMatchObject({ ok: false, kind: "still_signed_in" });
    expect((result as { error: string }).error).toContain("could not be checked in the gateway's auth store");
    expect(fs.readFileSync(backup, "utf8")).toContain(GOOGLE_KEY);
  });

  it("keeps a copy it could not clear for the retry — reported again, cleared once it can be, the record forgotten", async () => {
    const rename = vi.spyOn(fsp, "rename").mockRejectedValue(Object.assign(new Error("denied"), { code: "EACCES" }));
    try {
      const first = await signOutOfProvider("anthropic");
      expect(first).toMatchObject({ ok: false, kind: "still_signed_in" });
      expect((first as { error: string }).error).toContain("could not be removed from OpenClaw's archived auth-profiles.json");
      // What is kept for the retry is no credential: a head, a length, a digest.
      const record = JSON.stringify(box.store.provider_sign_out_pending);
      expect(record).toContain("openclaw:anthropic");
      expect(record).not.toContain(ACCESS);
      expect(record).not.toContain(REFRESH);

      // The retry: the live store has forgotten the sign-in, the copy has not.
      const again = await signOutOfProvider("anthropic");
      expect(again).toMatchObject({ ok: false, kind: "still_signed_in" });
      expect((again as { error: string }).error).toContain("could not be removed from OpenClaw's archived auth-profiles.json");
    } finally {
      rename.mockRestore();
    }
    // Once the copy can be rewritten, the retry finds the values in it again and clears them.
    expect(await signOutOfProvider("anthropic")).toMatchObject({ ok: true });
    expect(fs.readFileSync(ARCHIVE, "utf8")).not.toContain(ACCESS);
    expect(box.store).not.toHaveProperty("provider_sign_out_pending");
  });

  it("never answers signed out while the record of an earlier unfinished sign-out could not be read — and keeps that record", async () => {
    const rename = vi.spyOn(fsp, "rename").mockRejectedValue(Object.assign(new Error("denied"), { code: "EACCES" }));
    try {
      expect(await signOutOfProvider("anthropic")).toMatchObject({ ok: false, kind: "still_signed_in" });
    } finally {
      rename.mockRestore();
    }
    const kept = JSON.stringify(box.store.provider_sign_out_pending);
    // The retry: the live store has forgotten the sign-in, and data/config.json cannot be read when it looks for the record.
    const original = store.getKnown.getMockImplementation()!;
    let denied = false;
    store.getKnown.mockImplementation(async (key: string) => {
      if (key === "provider_sign_out_pending" && !denied) {
        denied = true;
        return { value: undefined, known: false };
      }
      return original(key);
    });
    try {
      const again = await signOutOfProvider("anthropic");
      expect(again).toMatchObject({ ok: false, kind: "still_signed_in" });
      expect((again as { error: string }).error).toContain("could not be checked in the ClawBox config store");
    } finally {
      store.getKnown.mockImplementation(original);
    }
    expect(fs.readFileSync(ARCHIVE, "utf8")).toContain(ACCESS);
    // What the earlier sign-out kept is still kept, so the next retry finds the copy and clears it.
    for (const print of (JSON.parse(kept)["openclaw:anthropic"] as { prints: Array<{ sha256: string }> }).prints) {
      expect(JSON.stringify(box.store.provider_sign_out_pending)).toContain(print.sha256);
    }
    expect(await signOutOfProvider("anthropic")).toMatchObject({ ok: true });
    expect(fs.readFileSync(ARCHIVE, "utf8")).not.toContain(ACCESS);
    expect(box.store).not.toHaveProperty("provider_sign_out_pending");
  });

  it("keeps a database copy it could not verify for the retry — named again though no live store and no byte holds the values, until it is gone", async () => {
    // Opens, but its index no longer agrees with its table: never rewritten, never called clean.
    const broken = path.join(STATE, "openclaw.sqlite.doctor-cron-1797076646447-27cb1bfc-375e-45da-85fa-24d9e2f05a60.bak");
    const db = new DatabaseSync(broken);
    db.exec("CREATE TABLE t (v TEXT); CREATE INDEX t_v ON t (v)");
    const insert = db.prepare("INSERT INTO t VALUES (?)");
    for (let i = 0; i < 50; i++) insert.run(`row-${i}`);
    const root = (db.prepare("SELECT rootpage FROM sqlite_schema WHERE name = 't_v'").get() as { rootpage: number }).rootpage;
    const pageSize = (db.prepare("PRAGMA page_size").get() as { page_size: number }).page_size;
    db.close();
    const fd = fs.openSync(broken, "r+");
    const page = Buffer.alloc(pageSize);
    fs.readSync(fd, page, 0, pageSize, (root - 1) * pageSize);
    for (let at = page.indexOf("row-"); at >= 0; at = page.indexOf("row-", at + 1)) page.write("zzz-", at, "latin1");
    fs.writeSync(fd, page, 0, pageSize, (root - 1) * pageSize);
    fs.closeSync(fd);

    const first = await signOutOfProvider("anthropic");
    expect((first as { error: string }).error).toContain("could not be checked in OpenClaw's database backups");
    // A path is kept, never a value.
    const record = JSON.stringify(box.store.provider_sign_out_pending);
    expect(record).not.toContain(ACCESS);
    expect(record).not.toContain(REFRESH);

    // The retry — a restart between, as far as the sign-out knows: only the record remains.
    const again = await signOutOfProvider("anthropic");
    expect(again).toMatchObject({ ok: false, kind: "still_signed_in" });
    expect((again as { error: string }).error).toContain("could not be checked in OpenClaw's database backups");

    // Gone, it holds nothing: the retry answers signed out and forgets the record.
    fs.rmSync(broken);
    expect(await signOutOfProvider("anthropic")).toMatchObject({ ok: true });
    expect(box.store).not.toHaveProperty("provider_sign_out_pending");
  });

  const AGENT_COPY = path.join(AGENT, "openclaw-agent.sqlite.pre-2026.12.6-release-d2bdde99bd3e-2026-12-12T13-00-00.000Z.convergence");

  /** An agent database's convergence copy: OpenRouter's catalog row, and a full-text index whose shadow tables no statement may rewrite. */
  function agentCopy(transcript: string): void {
    const db = new DatabaseSync(AGENT_COPY);
    db.exec("PRAGMA page_size = 4096");
    db.exec("CREATE TABLE cache_entries (scope TEXT NOT NULL, key TEXT NOT NULL, value_json TEXT, blob BLOB, expires_at INTEGER, updated_at INTEGER NOT NULL, PRIMARY KEY (scope, key))");
    db.prepare("INSERT INTO cache_entries VALUES ('plugin-model-catalog-v1', 'openrouter', ?, NULL, NULL, 1)").run(JSON.stringify({ provider: { apiKey: OPENROUTER_KEY } }));
    db.exec("CREATE VIRTUAL TABLE session_transcript_fts USING fts5(text)");
    db.prepare("INSERT INTO session_transcript_fts VALUES (?)").run(transcript);
    db.close();
  }

  it("answers signed out over an agent's convergence copy that holds only another provider's catalog row, beside a full-text index", async () => {
    // (Node 24's SQLite, as on the boards, refuses any rewrite of the index's shadow tables.)
    agentCopy("Reply with the single word: pong");
    expect(await signOutOfProvider("anthropic")).toEqual({ ok: true, changed: true, gatewayRestarting: false });
    const db = new DatabaseSync(AGENT_COPY, { readOnly: true });
    expect(db.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
    expect((db.prepare("SELECT value_json FROM cache_entries").get() as { value_json: string }).value_json).toContain(OPENROUTER_KEY);
    db.close();
    expect(box.store).not.toHaveProperty("provider_sign_out_pending");
  });

  it("never answers signed out over a copy whose full-text index holds the removed value where no byte scan sees it — and names the place", async () => {
    // Split over an overflow page of the index's content table: only SQLite reads it.
    // 4096-byte pages: a 5116-byte record keeps 489 + (5116 - 489) % 4092 = 1024
    // bytes on its leaf — 4 header bytes, 1001 before the value, half of it.
    agentCopy(`${"x".repeat(1000)} ${ACCESS} ${"y".repeat(4071)}`);
    expect(fs.readFileSync(AGENT_COPY).includes(ACCESS)).toBe(false);
    const result = await signOutOfProvider("anthropic");
    expect(result).toMatchObject({ ok: false, kind: "still_signed_in" });
    expect((result as { error: string }).error).toContain("could not be checked in OpenClaw's database backups");
  });

  /** The row signed out already: only an earlier sign-out's record, which kept the copy it could not verify. */
  function carriedCopy(): void {
    fs.rmSync(ARCHIVE);
    fs.rmSync(BACKUP);
    fs.writeFileSync(LIVE, `live row ${OPENROUTER_KEY}`);
    fs.rmSync(`${LIVE}-wal`, { force: true });
    delete (box.config.models as { providers: Record<string, Record<string, unknown>> }).providers.anthropic.apiKey;
    box.gatewayStore["anthropic:default"] = { provider: "anthropic", type: "oauth", secrets: [] };
    box.store.provider_sign_out_pending = {
      "openclaw:anthropic": { prints: [copyFingerprint(ACCESS), copyFingerprint(REFRESH)], unproven: [AGENT_COPY] },
    };
  }

  it("proves a kept copy clean on the retry though no copy holds the earlier values any more — and forgets the record", async () => {
    agentCopy("Reply with the single word: pong");
    carriedCopy();
    expect(await signOutOfProvider("anthropic")).toMatchObject({ ok: true });
    expect(box.store).not.toHaveProperty("provider_sign_out_pending");
  });

  it("never proves a kept copy clean that holds an earlier value where no byte scan sees it", async () => {
    // The value split over an overflow page: in the row, not in the file's bytes.
    // 4096-byte pages: a 5114-byte record keeps 489 + (5114 - 489) % 4092 = 1022
    // bytes on its leaf — 3 header bytes, 1000 before the value, half of it.
    const db = new DatabaseSync(AGENT_COPY);
    db.exec("PRAGMA page_size = 4096");
    db.exec("CREATE TABLE notes (v TEXT)");
    db.prepare("INSERT INTO notes VALUES (?)").run(`${"x".repeat(1000)}${ACCESS}${"y".repeat(4072)}`);
    db.close();
    expect(fs.readFileSync(AGENT_COPY).includes(ACCESS)).toBe(false);
    carriedCopy();
    const result = await signOutOfProvider("anthropic");
    expect(result).toMatchObject({ ok: false, kind: "still_signed_in" });
    expect((result as { error: string }).error).toContain("could not be checked in OpenClaw's database backups");
    expect(JSON.stringify(box.store.provider_sign_out_pending)).toContain(path.basename(AGENT_COPY));
  });

  it("never answers signed out over an earlier sign-out's slot with a null field — not a record this module writes", async () => {
    box.store.provider_sign_out_pending = { "openclaw:anthropic": { prints: null, unproven: [] } };
    const result = await signOutOfProvider("anthropic");
    expect(result).toMatchObject({ ok: false, kind: "still_signed_in" });
    expect((result as { error: string }).error).toContain("could not be checked in the ClawBox config store");
  });

  it("keeps a state database it could not compact for the retry while its WAL is left, the database itself gone", async () => {
    box.gatewayStore["anthropic:default"] = { provider: "anthropic", type: "oauth", secrets: [], fenced: true };
    box.compactRefused = true;
    expect((await signOutOfProvider("anthropic") as { error: string }).error).toContain("OpenClaw's state database");
    fs.rmSync(LIVE);
    const again = await signOutOfProvider("anthropic");
    expect(again).toMatchObject({ ok: false, kind: "still_signed_in" });
    expect((again as { error: string }).error).toContain("OpenClaw's state database");
  });

  it("keeps both rows' slots when two unfinished sign-outs write the record at once", async () => {
    fs.writeFileSync(path.join(OPENCLAW_DIR, "openclaw.json.bak"), JSON.stringify({ models: { providers: { google: { apiKey: GOOGLE_KEY } } } }));
    const rename = vi.spyOn(fsp, "rename").mockRejectedValue(Object.assign(new Error("denied"), { code: "EACCES" }));
    // The first write of the record waits for a second one to start (1 s at most): two read-backs overlapping.
    const original = store.setMany.getMockImplementation()!;
    let release: (() => void) | null = null;
    let writes = 0;
    store.setMany.mockImplementation(async (entries: Record<string, unknown>) => {
      if ("provider_sign_out_pending" in entries) {
        if (writes++ === 0) await new Promise<void>((resolve) => { release = resolve; setTimeout(resolve, 1000); });
        else release?.();
      }
      return original(entries);
    });
    try {
      const results = await Promise.all([signOutOfProvider("anthropic"), signOutOfProvider("google")]);
      expect(results).toMatchObject([{ ok: false }, { ok: false }]);
    } finally {
      rename.mockRestore();
      store.setMany.mockImplementation(original);
    }
    expect(Object.keys(box.store.provider_sign_out_pending as Record<string, unknown>).sort()).toEqual(["openclaw:anthropic", "openclaw:google"]);
  });

  it("never cuts a removed value out of another profile's live key that holds it", async () => {
    const LONGER = `${ACCESS}-secondary`;
    box.gatewayStore["openrouter:second"] = { provider: "openrouter", type: "token", secrets: [LONGER] };
    const archived = JSON.parse(fs.readFileSync(ARCHIVE, "utf8"));
    archived.profiles["openrouter:second"] = { type: "token", provider: "openrouter", token: LONGER };
    fs.writeFileSync(ARCHIVE, JSON.stringify(archived));
    fs.rmSync(BACKUP);
    // The archive still holds the removed value beside the live key: never a success, and named.
    const result = await signOutOfProvider("anthropic");
    expect(result).toMatchObject({ ok: false, kind: "still_signed_in" });
    expect((result as { error: string }).error).toContain("could not be removed from OpenClaw's archived auth-profiles.json");
    expect((result as { error: string }).error).not.toContain("state database");
    const kept = JSON.parse(fs.readFileSync(ARCHIVE, "utf8")).profiles;
    expect(kept["openrouter:second"].token).toBe(LONGER);
    expect(kept["anthropic:default"].access).toBe(ACCESS);
    expect(box.gatewayStore["openrouter:second"].secrets).toEqual([LONGER]);
    // Kept for the retry, which names it again until it is gone, then answers signed out.
    expect(box.store.provider_sign_out_pending).toHaveProperty(["openclaw:anthropic"]);
    expect((await signOutOfProvider("anthropic") as { error: string }).error).toContain("OpenClaw's archived auth-profiles.json");
    delete kept["anthropic:default"];
    fs.writeFileSync(ARCHIVE, JSON.stringify({ version: 1, profiles: kept }));
    expect(await signOutOfProvider("anthropic")).toMatchObject({ ok: true });
    expect(box.store).not.toHaveProperty("provider_sign_out_pending");
    expect(JSON.parse(fs.readFileSync(ARCHIVE, "utf8")).profiles["openrouter:second"].token).toBe(LONGER);
  });

  it("signs out when no copy holds the removed value beside another profile's live key that holds it", async () => {
    const LONGER = `${ACCESS}-secondary`;
    box.gatewayStore["openrouter:second"] = { provider: "openrouter", type: "token", secrets: [LONGER] };
    const archived = JSON.parse(fs.readFileSync(ARCHIVE, "utf8"));
    delete archived.profiles["anthropic:default"];
    archived.profiles["openrouter:second"] = { type: "token", provider: "openrouter", token: LONGER };
    fs.writeFileSync(ARCHIVE, JSON.stringify(archived));
    fs.rmSync(BACKUP);
    expect(await signOutOfProvider("anthropic")).toEqual({ ok: true, changed: true, gatewayRestarting: false });
    expect(JSON.parse(fs.readFileSync(ARCHIVE, "utf8")).profiles["openrouter:second"].token).toBe(LONGER);
    // The live database holds the longer key, and the removed value only inside it.
    expect(fs.readFileSync(LIVE, "utf8")).toContain(LONGER);
  });

  it("compacts the state database when every removed value is only inside another profile's live key — and names it when it could not", async () => {
    const LONGER = `${ACCESS}-${REFRESH}`;
    box.gatewayStore["openrouter:second"] = { provider: "openrouter", type: "token", secrets: [LONGER] };
    const archived = JSON.parse(fs.readFileSync(ARCHIVE, "utf8"));
    delete archived.profiles["anthropic:default"];
    archived.profiles["openrouter:second"] = { type: "token", provider: "openrouter", token: LONGER };
    fs.writeFileSync(ARCHIVE, JSON.stringify(archived));
    fs.rmSync(BACKUP);
    // The removed row's old pages: no byte scan of the live database tells them from the live key.
    box.compactRefused = true;
    const result = await signOutOfProvider("anthropic");
    expect(result).toMatchObject({ ok: false, kind: "still_signed_in" });
    expect((result as { error: string }).error).toContain("OpenClaw's state database");
    expect(box.gatewayStore["openrouter:second"].secrets).toEqual([LONGER]);
    box.compactRefused = false;
    expect(await signOutOfProvider("anthropic")).toMatchObject({ ok: true });
    expect(cli.spawnOpenclawCli).toHaveBeenCalledWith(["doctor", "--state-sqlite", "compact"], expect.anything());
    expect(box.store).not.toHaveProperty("provider_sign_out_pending");
    expect(box.gatewayStore["openrouter:second"].secrets).toEqual([LONGER]);
  });

  it("signs no profile out whose values could not be read first — the retry then finds their copies and clears them", async () => {
    box.storeSecretsUnreadable = true;
    const first = await signOutOfProvider("anthropic");
    expect(first).toMatchObject({ ok: false, kind: "still_signed_in" });
    expect((first as { error: string }).error).toContain("could not be checked in the gateway's auth store");
    box.storeSecretsUnreadable = false;
    expect(await signOutOfProvider("anthropic")).toMatchObject({ ok: true });
    expect(fs.readFileSync(ARCHIVE, "utf8")).not.toContain(ACCESS);
    expect(fs.readFileSync(ARCHIVE, "utf8")).not.toContain(REFRESH);
  });

  it("keeps a state database it could not compact for the retry — compacted then, though no byte holds the values", async () => {
    // The value split over an overflow page: no byte scan sees it.
    fs.writeFileSync(LIVE, `live row ${OPENROUTER_KEY}`);
    fs.rmSync(`${LIVE}-wal`, { force: true });
    box.compactRefused = true;
    expect((await signOutOfProvider("anthropic") as { error: string }).error).toContain("OpenClaw's state database");

    const again = await signOutOfProvider("anthropic");
    expect(again).toMatchObject({ ok: false, kind: "still_signed_in" });
    expect((again as { error: string }).error).toContain("OpenClaw's state database");

    box.compactRefused = false;
    authOps.withOpenclawGatewayStopped.mockClear();
    expect(await signOutOfProvider("anthropic")).toMatchObject({ ok: true });
    expect(authOps.withOpenclawGatewayStopped).toHaveBeenCalledTimes(1);
    expect(cli.spawnOpenclawCli).toHaveBeenCalledWith(["doctor", "--state-sqlite", "compact"], expect.anything());
    expect(box.store).not.toHaveProperty("provider_sign_out_pending");
  });

  it("a state database that is gone holds nothing: the retry does not ask for its compaction again", async () => {
    fs.writeFileSync(LIVE, `live row ${OPENROUTER_KEY}`);
    fs.rmSync(`${LIVE}-wal`, { force: true });
    box.compactRefused = true;
    expect((await signOutOfProvider("anthropic") as { error: string }).error).toContain("OpenClaw's state database");
    expect((await signOutOfProvider("anthropic") as { error: string }).error).toContain("OpenClaw's state database");
    fs.rmSync(LIVE);
    expect(await signOutOfProvider("anthropic")).toMatchObject({ ok: true });
    expect(box.store).not.toHaveProperty("provider_sign_out_pending");
  });

  it("never answers signed out over a record of an earlier sign-out that is not one", async () => {
    const rename = vi.spyOn(fsp, "rename").mockRejectedValue(Object.assign(new Error("denied"), { code: "EACCES" }));
    try {
      expect(await signOutOfProvider("anthropic")).toMatchObject({ ok: false, kind: "still_signed_in" });
    } finally {
      rename.mockRestore();
    }
    // The row's slot, mangled: its fingerprints cannot be read.
    (box.store.provider_sign_out_pending as Record<string, unknown>)["openclaw:anthropic"] = { prints: "mangled" };
    const again = await signOutOfProvider("anthropic");
    expect(again).toMatchObject({ ok: false, kind: "still_signed_in" });
    expect((again as { error: string }).error).toContain("could not be checked in the ClawBox config store");
    // Written over, it says what it lost: no retry calls a copy clean for it.
    expect(JSON.stringify(box.store.provider_sign_out_pending)).toContain("unprinted");
    // The whole record, mangled.
    box.store.provider_sign_out_pending = "mangled";
    const third = await signOutOfProvider("anthropic");
    expect(third).toMatchObject({ ok: false, kind: "still_signed_in" });
    expect((third as { error: string }).error).toContain("could not be checked in the ClawBox config store");
  });

  it("keeps no fingerprint of a value too short for one to hide it — and the retry never calls a copy that may hold it clean", async () => {
    const SHORT = "FAKE-short-tok-0123456"; // 22 bytes: searchable, too short to fingerprint
    box.gatewayStore["anthropic:default"] = { provider: "anthropic", type: "token", secrets: [SHORT] };
    fs.writeFileSync(ARCHIVE, JSON.stringify({ version: 1, profiles: { "anthropic:default": { type: "token", provider: "anthropic", token: SHORT } } }));
    const rename = vi.spyOn(fsp, "rename").mockRejectedValue(Object.assign(new Error("denied"), { code: "EACCES" }));
    try {
      const first = await signOutOfProvider("anthropic");
      expect((first as { error: string }).error).toContain("could not be removed from OpenClaw's archived auth-profiles.json");
    } finally {
      rename.mockRestore();
    }
    // Nothing of the value is kept: not its head, no digest a search could match.
    const record = JSON.stringify(box.store.provider_sign_out_pending);
    expect(record).toContain("openclaw:anthropic");
    expect(record).not.toContain(SHORT.slice(0, 8));
    const slot = (box.store.provider_sign_out_pending as Record<string, { prints: Array<{ bytes: number }> }>)["openclaw:anthropic"];
    expect(slot.prints.every((print) => print.bytes >= 32)).toBe(true);

    // The retry cannot look for it: the copy that may hold it is named, never called clean.
    const again = await signOutOfProvider("anthropic");
    expect(again).toMatchObject({ ok: false, kind: "still_signed_in" });
    expect((again as { error: string }).error).toContain("could not be checked in OpenClaw's archived auth-profiles.json");
  });

  it("drops a kept fingerprint of a value too short for one to hide it — and never answers signed out for it", async () => {
    box.store.provider_sign_out_pending = {
      "openclaw:anthropic": { prints: [{ head: "FAKE-sho", bytes: 22, sha256: "0".repeat(64) }], unproven: [] },
    };
    const result = await signOutOfProvider("anthropic");
    expect(result).toMatchObject({ ok: false, kind: "still_signed_in" });
    expect((result as { error: string }).error).toContain("could not be checked in OpenClaw's archived auth-profiles.json");
    // This sign-out's own values are cleared all the same, and the short one's head is not kept.
    expect(fs.readFileSync(ARCHIVE, "utf8")).not.toContain(ACCESS);
    const record = JSON.stringify(box.store.provider_sign_out_pending);
    expect(record).not.toContain("FAKE-sho");
    expect(record).toContain("unprinted");
  });

  it("writes a dropped fingerprint off the record though the retry has nothing else to keep", async () => {
    box.store.provider_sign_out_pending = {
      "openclaw:anthropic": { prints: [{ head: "FAKE-sho", bytes: 22, sha256: "0".repeat(64) }], unproven: [] },
    };
    // No copy that could hold it, no value of this sign-out's own to keep: unfinished only because the store cannot be read.
    fs.rmSync(ARCHIVE);
    fs.rmSync(BACKUP);
    delete (box.config.models as { providers: Record<string, Record<string, unknown>> }).providers.anthropic.apiKey;
    box.gatewayStore["anthropic:default"] = { provider: "anthropic", type: "token", secrets: [] };
    box.storeSecretsUnreadable = true;
    expect(await signOutOfProvider("anthropic")).toMatchObject({ ok: false, kind: "still_signed_in" });
    expect(JSON.stringify(box.store.provider_sign_out_pending ?? {})).not.toContain("FAKE-sho");
  });
});

describe("signOutOfProvider — core's model-catalog cache in the agent's database (TASK-3457)", () => {
  const AGENT_DB = path.join(OPENCLAW_DIR, "agents", "main", "agent", "openclaw-agent.sqlite");
  const catalog = (key: string) => JSON.stringify({ provider: { baseUrl: "https://example.invalid", models: [{ id: "m" }], apiKey: key } });

  beforeEach(() => {
    box.config = everyProviderConfig();
    box.gatewayStore = everyProviderStore();
    fs.mkdirSync(path.dirname(AGENT_DB), { recursive: true });
    const db = new DatabaseSync(AGENT_DB);
    db.exec("CREATE TABLE cache_entries (scope TEXT NOT NULL, key TEXT NOT NULL, value_json TEXT, blob BLOB, expires_at INTEGER, updated_at INTEGER NOT NULL, PRIMARY KEY (scope, key))");
    const insert = db.prepare("INSERT INTO cache_entries VALUES (?, ?, ?, NULL, NULL, 1)");
    insert.run("plugin-model-catalog-v1", "google", catalog(GOOGLE_KEY));
    insert.run("plugin-model-catalog-v1", "openrouter", catalog(OPENROUTER_KEY));
    db.close();
  });

  const catalogKeys = () => {
    const db = new DatabaseSync(AGENT_DB, { readOnly: true });
    const keys = (db.prepare("SELECT key FROM cache_entries ORDER BY key").all() as Array<{ key: string }>).map((row) => row.key);
    db.close();
    return keys;
  };

  it("deletes the provider's catalog row that still holds its key and compacts the database, with the gateway stopped — another provider's row stays", async () => {
    expect(await signOutOfProvider("google")).toEqual({ ok: true, changed: true, gatewayRestarting: false });
    expect(authOps.withOpenclawGatewayStopped).toHaveBeenCalledTimes(1);
    expect(cli.spawnOpenclawCli).toHaveBeenCalledWith(["doctor", "--session-sqlite", "compact", "--session-sqlite-agent", "main"], expect.objectContaining({ env: expect.objectContaining({ OPENCLAW_SUPERVISOR_MODE: "external" }) }));
    expect(catalogKeys()).toEqual(["openrouter"]);
    expect(fs.readFileSync(AGENT_DB).includes(GOOGLE_KEY)).toBe(false);
    expect(fs.readFileSync(AGENT_DB).includes(OPENROUTER_KEY)).toBe(true);
  });

  it("never answers signed out over an agent's database it could not look at", async () => {
    const real = fsp.stat.bind(fsp);
    const stat = vi.spyOn(fsp, "stat").mockImplementation((async (file: Parameters<typeof fsp.stat>[0], ...rest: unknown[]) => {
      if (String(file) === AGENT_DB) throw Object.assign(new Error("denied"), { code: "EACCES" });
      return (real as (...a: unknown[]) => unknown)(file, ...rest);
    }) as typeof fsp.stat);
    try {
      const result = await signOutOfProvider("google");
      expect(result).toMatchObject({ ok: false, kind: "still_signed_in" });
      expect((result as { error: string }).error).toContain("could not be checked in OpenClaw's agent databases");
    } finally {
      stat.mockRestore();
    }
  });

  it("never answers signed out while an agent's database could not be cleared — and names it", async () => {
    box.agentCompactRefused = true;
    const result = await signOutOfProvider("google");
    expect(result).toMatchObject({ ok: false, kind: "still_signed_in" });
    expect((result as { error: string }).error).toContain("OpenClaw's agent databases");
  });

  it("keeps an agent's database it could not compact for the retry — compacted then, though no byte holds the key", async () => {
    box.agentCompactRefused = true;
    expect((await signOutOfProvider("google") as { error: string }).error).toContain("OpenClaw's agent databases");

    const again = await signOutOfProvider("google");
    expect(again).toMatchObject({ ok: false, kind: "still_signed_in" });
    expect((again as { error: string }).error).toContain("OpenClaw's agent databases");

    box.agentCompactRefused = false;
    // Only the successful retry's own calls.
    cli.spawnOpenclawCli.mockClear();
    expect(await signOutOfProvider("google")).toMatchObject({ ok: true });
    expect(cli.spawnOpenclawCli).toHaveBeenCalledWith(["doctor", "--session-sqlite", "compact", "--session-sqlite-agent", "main"], expect.anything());
    expect(box.store).not.toHaveProperty("provider_sign_out_pending");
  });
});

describe("signOutOfProvider — Hermes", () => {
  beforeEach(() => hermesBox());

  const removed = () => hermesCli.runHermesCli.mock.calls.map((c) => (c[0] as string[]).join(" "));

  /** ClawBox AI off the default: the chat runs on OpenRouter. */
  const openrouterDefault = () => {
    box.hermesConfig["model.provider"] = "openrouter";
    box.hermesConfig["model.default"] = "openrouter/auto";
  };

  it("ClawBox AI as the default is refused, like any default — before the route starts a task, and touching nothing", async () => {
    const target = await resolveSignOutTarget("clawai");
    expect(target).toMatchObject({ ok: true, harness: "hermes", row: "clawai", label: "ClawBox AI" });
    if (!target.ok) throw new Error("no target");
    const refusal = { kind: "is_default", error: "ClawBox AI is the default provider. Make another provider the default first, then sign out of it." };
    expect(await signOutRefusal(target)).toEqual(refusal);
    // Asked again under the change lock, inside the task: the same answer.
    expect(await signOutOfProvider("clawai")).toEqual({ ok: false, ...refusal });
    expect(hermesYaml.patchHermesConfig).not.toHaveBeenCalled();
    expect(hermesCli.runHermesCli).not.toHaveBeenCalled();
    expect(hermesEnv.clearHermesEnvValues).not.toHaveBeenCalled();
    expect(store.setMany).not.toHaveBeenCalled();
    expect(bounce.bounceHermesDashboardShared).not.toHaveBeenCalled();
    expect(box.hermesConfig).toMatchObject({ "providers.clawai.api_key": TOKEN, "providers.clawai.base_url": "https://proxy" });
    expect(box.hermesEnv.CLAWBOX_AI_TOKEN).toBe(TOKEN);
    expect(box.store.clawai_token).toBe(TOKEN);
  });

  it("ClawBox AI off the default: its whole block, the voice copy, the .env token, the backups — the default stays", async () => {
    openrouterDefault();
    // Hermes lists a provider defined in config.yaml as signed in while its
    // block has a base URL, key or no key: the block goes with the key.
    box.hermesConfig["providers.clawai.models"] = "deepseek-v4-flash";
    // The auxiliary slots the link pointed at it go back to Hermes' own; an
    // owner's slot on another provider stays.
    box.hermesConfig["auxiliary.vision.provider"] = "clawai";
    box.hermesConfig["auxiliary.vision.model"] = "deepseek-v4-flash";
    box.hermesConfig["auxiliary.title_generation.provider"] = "clawai";
    box.hermesConfig["auxiliary.title_generation.model"] = "deepseek-v4-flash";
    box.hermesConfig["auxiliary.compression.provider"] = "openrouter";
    box.hermesConfig["auxiliary.compression.model"] = "openrouter/auto";
    expect(await signOutOfProvider("clawai")).toEqual({ ok: true, changed: true, gatewayRestarting: false });
    expect(hermesYaml.patchHermesConfig).toHaveBeenCalledWith({
      unset: [
        "providers.clawai",
        "tts.openai.api_key",
        "auxiliary.vision.provider",
        "auxiliary.vision.model",
        "auxiliary.title_generation.provider",
        "auxiliary.title_generation.model",
      ],
    });
    expect(box.hermesConfig).toEqual({
      "model.provider": "openrouter",
      "model.default": "openrouter/auto",
      "auxiliary.compression.provider": "openrouter",
      "auxiliary.compression.model": "openrouter/auto",
    });
    expect(box.hermesEnv).toEqual({ TELEGRAM_BOT_TOKEN: "owners-bot-token" });
    // Hermes' own fingerprint row is not the key: it is pruned once the key is gone.
    expect(removed()).toEqual([]);
    for (const copy of ["config.yaml.bak", "backups/config/config.yaml.good.20261102-202429"]) {
      const text = fs.readFileSync(path.join(HERMES_DIR, copy), "utf8");
      expect(text, copy).not.toContain(TOKEN);
    }
    expect(fs.readFileSync(path.join(HERMES_DIR, "backups/config/config.yaml.good.20261102-202429"), "utf8")).toContain("note: keep");
    expect(box.store).toEqual({ ai_model_explicit_picks: { openai: "gpt-5.6" }, ai_model_provider: "clawai" });
    // The running agent read `.env` when it started: restarted, under the shared claim.
    expect(bounce.bounceHermesDashboardShared).toHaveBeenCalledTimes(1);
    expect(messaging.restartHermesGatewayIfRunning).toHaveBeenCalledTimes(1);
    expect(modelOptions.invalidateModelOptions).toHaveBeenCalled();
    // OpenClaw is not on this box.
    expect(cli.spawnOpenclawCli).not.toHaveBeenCalled();
    expect(gateway.awaitGatewayHotApply).not.toHaveBeenCalled();
  });

  it("ClawBox AI: an owner's own voice key stays", async () => {
    openrouterDefault();
    box.hermesConfig["tts.openai.api_key"] = "sk-owners-voice-key-0123";
    expect(await signOutOfProvider("clawai")).toMatchObject({ ok: true });
    expect(hermesYaml.patchHermesConfig).toHaveBeenCalledWith({ unset: ["providers.clawai"] });
    expect(box.hermesConfig["tts.openai.api_key"]).toBe("sk-owners-voice-key-0123");
  });

  it("ClawBox AI: a block an earlier sign-out left with no key in it is still a sign-in to Hermes, and goes", async () => {
    box.hermesConfig = { "model.provider": "openrouter", "providers.clawai.base_url": "https://proxy" };
    box.hermesEnv = {};
    box.store = {};
    expect(await signOutOfProvider("clawai")).toEqual({ ok: true, changed: true, gatewayRestarting: false });
    expect(hermesYaml.patchHermesConfig).toHaveBeenCalledWith({ unset: ["providers.clawai"] });
    expect(box.hermesConfig).toEqual({ "model.provider": "openrouter" });
    expect(bounce.bounceHermesDashboardShared).toHaveBeenCalledTimes(1);
  });

  it("never answers signed out while ClawBox AI's block is still in config.yaml, or over a config it could not read", async () => {
    openrouterDefault();
    hermesYaml.patchHermesConfig.mockImplementationOnce(async (patch: { unset?: string[] }) => {
      // The key went, the block did not.
      for (const key of patch.unset ?? []) delete box.hermesConfig[key];
      delete box.hermesConfig["providers.clawai.api_key"];
      return { mode: "merge", backupPath: `${tmp}/hermes/config.yaml.bak` };
    });
    expect(await signOutOfProvider("clawai")).toMatchObject({ ok: false, kind: "still_signed_in", error: expect.stringMatching(/removed from Hermes' config.yaml/) });
    hermesBox();
    openrouterDefault();
    const read = hermesYaml.resolveHermesConfigValue.getMockImplementation()!;
    hermesYaml.resolveHermesConfigValue.mockImplementation(async (key: string) => (key === "providers.clawai" && !Object.hasOwn(box.hermesConfig, "providers.clawai.base_url") ? { state: "unreadable" } : read(key)));
    try {
      expect(await signOutOfProvider("clawai")).toMatchObject({ ok: false, kind: "still_signed_in", error: expect.stringMatching(/checked in Hermes' config.yaml/) });
    } finally {
      hermesYaml.resolveHermesConfigValue.mockImplementation(read);
    }
  });

  it("OpenRouter: its pool row through `hermes auth remove`, nothing of anyone else's", async () => {
    box.store.ai_model_explicit_picks = { clawai: "deepseek-v4-flash", openrouter: "auto" };
    expect(await signOutOfProvider("openrouter")).toEqual({ ok: true, changed: true, gatewayRestarting: false });
    expect(removed()).toEqual(["auth remove openrouter 087208"]);
    const auth = readAuth();
    expect(auth.credential_pool.openrouter).toEqual([]);
    expect(auth.credential_pool.gemini).toHaveLength(1);
    expect(auth.providers).toHaveProperty("anthropic");
    expect(hermesYaml.patchHermesConfig).not.toHaveBeenCalled();
    expect(box.hermesEnv.CLAWBOX_AI_TOKEN).toBe(TOKEN);
    expect(box.store.ai_model_explicit_picks).toEqual({ clawai: "deepseek-v4-flash" });
    expect(box.store.clawai_token).toBe(TOKEN);
    expect(bounce.bounceHermesDashboardShared).toHaveBeenCalledTimes(1);
  });

  it("Anthropic: the pool row and the OAuth block", async () => {
    expect(await signOutOfProvider("anthropic")).toMatchObject({ ok: true });
    expect(removed()).toEqual(["auth remove anthropic a1b2c3", "auth logout anthropic"]);
    expect(readAuth().providers).not.toHaveProperty("anthropic");
  });

  it("OpenAI on a dual box running Hermes: the OpenClaw ChatGPT sign-in's share decision is left untouched", async () => {
    box.edition = "dual";
    const auth = readAuth();
    auth.credential_pool.openai = [{ id: "o1p2q3", label: "api-key-1", source: "manual", access_token: "sk-hermes-openai-placeholder-0123" }];
    writeAuth(auth);
    expect(await signOutOfProvider("openai")).toMatchObject({ ok: true });
    expect(removed()).toEqual(["auth remove openai o1p2q3"]);
    expect(codingOpenAI.setSharedChatGPT).not.toHaveBeenCalled();
  });

  it("Google Gemini, by Hermes' own slug", async () => {
    expect(await signOutOfProvider("gemini")).toMatchObject({ ok: true });
    expect(removed()).toEqual(["auth remove gemini g1h2i3"]);
  });

  it("a provider defined in config.yaml: its api_key", async () => {
    box.hermesConfig["providers.together.api_key"] = "tg-owners-key-0123456789";
    box.hermesConfig["providers.together.base_url"] = "https://api.together.xyz/v1";
    expect(await signOutOfProvider("together")).toMatchObject({ ok: true });
    expect(hermesYaml.patchHermesConfig).toHaveBeenCalledWith({ unset: ["providers.together.api_key"] });
    expect(box.hermesConfig["providers.together.base_url"]).toBe("https://api.together.xyz/v1");
  });

  it("refuses the default, by config.yaml's own selection", async () => {
    box.hermesConfig["model.provider"] = "openrouter";
    expect(await signOutOfProvider("openrouter")).toMatchObject({ ok: false, kind: "is_default", error: expect.stringMatching(/^OpenRouter is the default provider/) });
    box.hermesConfigUnreadable = true;
    expect(await signOutOfProvider("gemini")).toMatchObject({ ok: false, kind: "default_unknown" });
    expect(hermesCli.runHermesCli).not.toHaveBeenCalled();
  });

  it("refuses every provider, ClawBox AI too, while Hermes picks its own (auto, or nothing set)", async () => {
    box.hermesConfig["model.provider"] = "auto";
    expect(await signOutOfProvider("openrouter")).toMatchObject({ ok: false, kind: "default_unknown", error: expect.stringMatching(/^No provider is set as the default/) });
    expect(await signOutOfProvider("clawai")).toMatchObject({ ok: false, kind: "default_unknown" });
    delete box.hermesConfig["model.provider"];
    expect(await signOutOfProvider("gemini")).toMatchObject({ ok: false, kind: "default_unknown" });
    // #1369's exception is OpenClaw's alone.
    expect(await signOutOfProvider("clawai")).toMatchObject({ ok: false, kind: "default_unknown" });
    expect(hermesCli.runHermesCli).not.toHaveBeenCalled();
    expect(hermesYaml.patchHermesConfig).not.toHaveBeenCalled();
  });

  it("an env-seeded pool row goes through `hermes auth remove` even when it copies no secret", async () => {
    const auth = readAuth();
    auth.credential_pool.openrouter = [{ id: "e-1", label: "OPENROUTER_API_KEY", source: "env:OPENROUTER_API_KEY" }];
    writeAuth(auth);
    expect(await signOutOfProvider("openrouter")).toMatchObject({ ok: true, changed: true });
    expect(removed()).toEqual(["auth remove openrouter e-1"]);
  });

  it("never answers signed out while the pool still holds the key, or over a pool it could not read", async () => {
    box.hermesRemoveWorks = false;
    expect(await signOutOfProvider("openrouter")).toMatchObject({ ok: false, kind: "still_signed_in", error: expect.stringMatching(/removed from Hermes' auth store/) });
    box.hermesRemoveWorks = true;
    fs.writeFileSync(path.join(HERMES_DIR, "auth.json"), "{ not json");
    expect(await signOutOfProvider("openrouter")).toMatchObject({ ok: false, kind: "still_signed_in", error: expect.stringMatching(/checked in Hermes' auth store/) });
  });

  it("never answers signed out while config.yaml still holds the ClawBox AI key", async () => {
    openrouterDefault();
    hermesYaml.patchHermesConfig.mockRejectedValueOnce(new Error("Failed to update the Hermes config"));
    expect(await signOutOfProvider("clawai")).toMatchObject({ ok: false, kind: "still_signed_in", error: expect.stringMatching(/removed from Hermes' config.yaml/) });
  });

  it("follows a restart that is still coming up, and says so when it was refused", async () => {
    box.bounce = "pending";
    expect(await signOutOfProvider("openrouter")).toEqual({ ok: true, changed: true, gatewayRestarting: true });
    hermesBox();
    box.bounce = "failed";
    expect(await signOutOfProvider("gemini")).toMatchObject({ ok: false, kind: "restart_refused" });
    expect(readAuth().credential_pool.gemini).toEqual([]);
  });

  it("restarts nothing when there was nothing to sign out of", async () => {
    expect(await signOutOfProvider("zai")).toEqual({ ok: true, changed: false, gatewayRestarting: false });
    expect(bounce.bounceHermesDashboardShared).not.toHaveBeenCalled();
  });
});

describe("signOutOfProvider — a dual box", () => {
  it("running OpenClaw: ClawBox AI out of Hermes' config too, which is not restarted", async () => {
    hermesBox();
    box.hermesConfig["auxiliary.vision.provider"] = "clawai";
    box.harness = "openclaw";
    box.edition = "dual";
    box.config = signedInConfig();
    box.gatewayStore = { "deepseek:default": { provider: "deepseek", type: "api_key" } };
    expect(await signOutOfProvider("clawai")).toEqual({ ok: true, changed: true, gatewayRestarting: false });
    expect(cli.spawnOpenclawCli).toHaveBeenCalledTimes(1);
    expect(box.hermesConfig).not.toHaveProperty("providers.clawai.api_key");
    // Hermes' default may be ClawBox AI on the half that does not answer the
    // chat: its block stays, so Hermes keeps a provider it can resolve — and
    // so do the slots pointed at it.
    expect(box.hermesConfig).toMatchObject({
      "model.provider": "clawai",
      "providers.clawai.base_url": "https://proxy",
      "auxiliary.vision.provider": "clawai",
    });
    expect(box.hermesEnv).not.toHaveProperty("CLAWBOX_AI_TOKEN");
    expect(gateway.awaitGatewayHotApply).toHaveBeenCalledTimes(1);
    expect(bounce.bounceHermesDashboardShared).not.toHaveBeenCalled();
  });

  it("running Hermes: ClawBox AI out of openclaw.json too, the gateway not restarted", async () => {
    hermesBox();
    box.hermesConfig["model.provider"] = "openrouter";
    box.edition = "dual";
    box.config = signedInConfig();
    box.gatewayStore = { "deepseek:default": { provider: "deepseek", type: "api_key" } };
    expect(await signOutOfProvider("clawai")).toMatchObject({ ok: true, changed: true });
    expect(box.hermesConfig).toEqual({ "model.provider": "openrouter", "model.default": "deepseek-v4-flash" });
    expect(cli.spawnOpenclawCli).toHaveBeenCalledWith(["models", "auth", "logout", "deepseek:default", "--yes"], expect.anything());
    expect(box.config).toMatchObject({ models: { providers: { deepseek: { baseUrl: "https://proxy" } } } });
    expect((box.config.models as { providers: { deepseek: Record<string, unknown> } }).providers.deepseek).not.toHaveProperty("apiKey");
    expect(gateway.awaitGatewayHotApply).not.toHaveBeenCalled();
    expect(bounce.bounceHermesDashboardShared).toHaveBeenCalledTimes(1);
  });

  it("running Hermes: the OpenClaw half compacts its state database for a fenced sign-in whose values are not known", async () => {
    hermesBox();
    box.hermesConfig["model.provider"] = "openrouter";
    box.edition = "dual";
    box.config = {
      auth: { profiles: { "deepseek:default": { provider: "deepseek", mode: "oauth" } } },
      models: { providers: { deepseek: { baseUrl: "https://proxy", models: [] } } },
      agents: { defaults: { model: { primary: "deepseek/deepseek-v4-flash" } } },
    };
    box.gatewayStore = { "deepseek:default": { provider: "deepseek", type: "oauth", secrets: [], fenced: true } };
    delete box.store.clawai_token;
    credentials.resolveClawaiToken.mockResolvedValue(null);
    expect(await signOutOfProvider("clawai")).toMatchObject({ ok: true, changed: true });
    expect(cli.spawnOpenclawCli).toHaveBeenCalledWith(["doctor", "--state-sqlite", "compact"], expect.anything());
    // The inactive half's gateway is not running: nothing to stop or start.
    expect(authOps.withOpenclawGatewayStopped).not.toHaveBeenCalled();
  });

  it("any other provider: the active harness's own sign-in only", async () => {
    hermesBox();
    box.edition = "dual";
    box.config = everyProviderConfig();
    box.gatewayStore = everyProviderStore();
    expect(await signOutOfProvider("openrouter")).toMatchObject({ ok: true });
    expect(readAuth().credential_pool.openrouter).toEqual([]);
    expect(cli.spawnOpenclawCli).not.toHaveBeenCalled();
    expect(box.gatewayStore).toHaveProperty("openrouter:default");
  });
});

describe("hermesStillSignedIn — Hermes' own list, which the sign-out task's verify step asks", () => {
  it("answers from a live dashboard read of its own: the row's own flag, and a row Hermes does not list is not signed in", async () => {
    modelOptions.readLiveProviderAuth.mockResolvedValue(new Map([["clawai", true], ["openrouter", false]]));
    expect(await hermesStillSignedIn("clawai")).toBe(true);
    expect(await hermesStillSignedIn("openrouter")).toBe(false);
    expect(await hermesStillSignedIn("gemini")).toBe(false);
    // Never the cached catalogue, nor a load begun before the restart.
    expect(modelOptions.getModelOptions).not.toHaveBeenCalled();
    // A verdict drops the cached catalogue, so the list route reads it fresh.
    expect(modelOptions.invalidateModelOptions).toHaveBeenCalledTimes(3);
  });

  it("cannot say while the dashboard does not answer, over a row with no flag, or when the read throws", async () => {
    modelOptions.readLiveProviderAuth.mockResolvedValueOnce(null);
    expect(await hermesStillSignedIn("clawai")).toBeNull();
    expect(modelOptions.invalidateModelOptions).not.toHaveBeenCalled();
    modelOptions.readLiveProviderAuth.mockResolvedValueOnce(new Map([["clawai", null]]));
    expect(await hermesStillSignedIn("clawai")).toBeNull();
    modelOptions.readLiveProviderAuth.mockRejectedValueOnce(new Error("dashboard down"));
    expect(await hermesStillSignedIn("clawai")).toBeNull();
  });
});
