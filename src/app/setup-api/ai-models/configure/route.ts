export const dynamic = "force-dynamic";

import { NextResponse } from "next/server";
import { cloudAiLockedResponse, isCloudAiLocked } from "@/lib/ai-cloud-lock";
import { spawn } from "child_process";
import fs from "fs/promises";
import path, { untraced } from "@/lib/runtime-path";
import { getAll, set as setConfigKey, setMany } from "@/lib/config-store";
import { externalEngineSelected } from "@/lib/external-engine";
import { withLocalAiTransitionLock } from "@/lib/local-ai-transition-lock";
import { withProviderChangeLock } from "@/lib/provider-change-lock";
import { holdGatewayForCredentialMigration } from "@/lib/openclaw-offline-ownership";
import { HANDOFF_TOKENS_PATH, HANDOFF_TTL_MS } from "@/lib/oauth-handoff";
import {
  restartGateway,
  type RestartGatewayOptions,
  runOpenclawDoctorFix,
  type OpenclawDoctorFixOutcome,
  findOpenclawBin,
  runOpenclawConfigSet,
  runOpenclawConfigSetBatch,
  runOpenclawConfigUnset,
  type OpenclawConfigSetArgs,
  compactionReserveFloorForContext,
  inferConfiguredLocalModel,
  readConfig as readOpenClawConfig,
  spawnOpenclawCli,
  readConfigStrict as readOpenClawConfigStrict,
  setPrimaryModelWithoutCatalogValidation,
  applyModelOverrideToAllAgentSessions,
  parseFullyQualifiedModel,
  setProviderPlugins,
  openclawIsAbsent,
  openclawSkillsAgentArgs,
  OpenclawUnavailableError,
  type OpenClawConfig,
  gatewayReadyWaitMs,
  beginConfigWriteTransaction,
  configWriteBoundary,
  flushConfigWrites,
  inConfigWriteTransaction,
  withConfigWriteScope,
} from "@/lib/openclaw-config";
import { apiKeyPasteChangesNothing } from "@/lib/openclaw-api-key-paste";
import { waitForGatewayRpcReady } from "@/lib/openclaw-gateway-ws";
import {
  awaitGatewayHotApply,
  diffConfigPaths,
  readGatewayConfigBaseline,
  restartGatewayAnsweringEarly,
  restartRequiredPaths,
} from "@/lib/gateway-hot-apply";
import { tokenFingerprint } from "@/lib/anthropic-gateway-auth";
import {
  DOCTOR_TAIL_CHARS,
  doctorFailureIsRetryable,
  doctorFailureTail,
  pauseBeforeDoctorRetry,
} from "@/lib/openclaw-doctor-recovery";
import {
  putGatewayOAuthProfile,
  readGatewayAuthProfile,
  type GatewayAuthProfileCopy,
  type GatewayAuthProfileRead,
  type GatewayOAuthBundle,
} from "@/lib/openclaw-auth-store";
import { logoutOpenclawAuthProfiles, providerOfProfileId, saveOpenclawApiKey, setOpenclawAuthOrder } from "@/lib/openclaw-auth-ops";
import { enableProviderPluginOps } from "@/lib/provider-plugin-ops";
import { readBackupChatModels } from "@/lib/automatic-model-switch";
import { getActiveHarness } from "@/lib/harness";
import { refreshCodingAgentToolsIfReadinessChanged } from "@/lib/coding-agent-mcp-refresh";
import { applyLocalAiToHermes, HermesLocalApplyError } from "@/lib/hermes-local-ai";
import { applyClawaiToHermes, ClawaiApplyError } from "@/lib/hermes-clawai";
// The PLAN this account pays for, recorded in the same store write as the
// badge: both boot scripts decide the cloud-voice entitlement from the pair and
// one of them DELETES on it, so neither may outlive the credential (TASK-744).
import {
  CLAWAI_PLAN_TIER_KEY,
  clawaiPlanTierForStore,
  noteClawaiCredentialReplaced,
  type ClawaiPortalPlan,
} from "@/lib/clawai-plan-tier";
import { migrateRetiredClawboxAiOpenclawAgents } from "@/lib/clawbox-ai-retired-models";
import {
  clawboxAiVisionModelFor,
  isClawboxAiVisionSlotOurs,
  probeClawboxAiVision,
  recordClawboxAiVision,
} from "@/lib/clawbox-ai-vision";
import { applyCloudProviderKeyToHermes, HermesCloudApplyError } from "@/lib/hermes-cloud-provider";
import {
  getDefaultLlamaCppModel,
  getLlamaCppContextWindow,
  getLlamaCppMaxTokens,
  getLlamaCppProxyBaseUrl,
  LLAMACPP_REASONING_COMPAT,
  llamaCppThinkingDefaultOp,
} from "@/lib/llamacpp";
import { activateLocalAiProvider, getLocalAiProxyBaseUrl } from "@/lib/local-ai-runtime";
import { HERMES_MINIMUM_CONTEXT_TOKENS, probeOllamaModel } from "@/lib/ollama-model-context";
import { ollamaModelCanChat } from "@/lib/ollama-capabilities";
import { unpairLocal as unpairClawKeep } from "@/lib/clawkeep";
import { getLocalAiToken, markLocalAiTokenMigrated } from "@/lib/local-ai-token";
import { getOrGenerateGatewayToken } from "@/lib/gateway-proxy";
import {
  CLAWBOX_AI_PROVIDER,
  CLAWBOX_AI_FLASH_MODEL_ID,
  CLAWBOX_AI_CHAT_MODEL,
  CLAWBOX_AI_DEFAULT_TIER,
  CLAWBOX_AI_INPUT_MODALITIES,
  CLAWBOX_AI_TEXT_ONLY_MODALITIES,
  CLAWBOX_AI_VISION_FALLBACK_LABEL,
  CLAWBOX_AI_VISION_FALLBACK_MAX_TOKENS,
  CLAWBOX_AI_VISION_FALLBACK_MODEL_ID,
  CLAWBOX_AI_PROXY_URLS,
  CLAWBOX_AI_IMAGE_PROVIDER,
  CLAWBOX_AI_LEGACY_IMAGE_PROVIDER,
  CLAWBOX_AI_IMAGE_MODEL,
  CLAWBOX_AI_IMAGE_MODEL_ID,
  clawboxAiNonChatModelReason,
  isClawboxAiImageModelRef,
  isClawboxAiNonChatModelRef,
  normalizeClawboxAiTier,
  type ClawboxAiTier,
} from "@/lib/clawbox-ai-models";
import { uiTierToDeviceTier } from "@/lib/clawbox-ai-tiers";
import { disarmLocalToolSearch, localToolSearchArmOps, localToolSearchDisarmNeeded } from "@/lib/local-tool-search";
import {
  disarmLocalCompactionModel,
  localCompactionModelArmOps,
  localCompactionModelDisarmNeeded,
  noteLocalCompactionModel,
} from "@/lib/local-compaction-model";
import { OPENROUTER_CURATED_MODELS, OPENROUTER_DEFAULT_MODEL_ID } from "@/lib/openrouter-models";
import { resolveEntitledCodexModel } from "@/lib/codex-model-probe";
import { chatgptDefaultModelId, chatgptUpgradeCandidates } from "@/lib/chatgpt-surface";
import {
  CHATGPT_AGENT_RUNTIME_ID,
  CHATGPT_DEFAULT_MODEL_ID,
  CHATGPT_PROFILE_KEY,
  CHATGPT_PROVIDER,
  chatgptModelRef,
  chatgptRuntimeArmOp,
  chatgptRuntimeEntryPath,
  isOauthProfile,
  openaiAuthOrder,
} from "@/lib/chatgpt-subscription";
import { fetchPortalTier } from "@/lib/clawbox-ai-portal-tier";
import { forgetClawaiCredentialRefusal } from "@/lib/harness/credentials";
import { clawaiCredentialRefusalOnRecord } from "@/lib/clawai-credential-refusal";
import {
  isValidModelId,
  GOOGLE_MODELS,
  ANTHROPIC_DEFAULT_MODEL_ID,
  GOOGLE_DEFAULT_MODEL_ID,
  OPENAI_DEFAULT_MODEL_ID,
  XAI_DEFAULT_MODEL_ID,
  ANTHROPIC_MODELS,
  extractProviderModelId,
  routesSubscriptionNatively,
} from "@/lib/provider-models";
import { DISABLED_PROVIDERS_KEY, normalizeProviderId, parseDisabledProviders } from "@/lib/provider-status";
import { setProviderEnabled } from "@/lib/provider-enablement";
import { createSerialLock } from "@/lib/serial-lock";
import { notifyProviderSetChanged } from "@/app/setup-api/ai-models/catalog/route";
import { readXaiStoredProfiles } from "@/lib/xai-oauth-login";
import { forgetProviderEnumerations } from "@/lib/provider-runnable";
import {
  EXPLICIT_MODEL_PICKS_KEY,
  decideClawboxAiModelId,
  explicitPicksFrom,
  picksWithoutProvider,
  type ExplicitModelPicks,
} from "@/lib/explicit-model-pick";
import { followsNewestModel } from "@/lib/provider-newest-model";
import { forgetUnavailableModels, readNewestModelId } from "@/lib/provider-model-availability";
import {
  isClaudeSubscriptionOnly,
  offSurfaceClaudeModelMessage,
  offSurfaceCodexModelMessage,
  readKnownModelIds,
} from "@/lib/subscription-surface";
// The model name on this route arrives in the request body. For a local
// provider it is the whole of `apiKey`, which nothing further constrains, and
// it reaches the lines below both directly and inside a subprocess error that
// quotes the command it ran. Bound every such field before logging it — see
// src/lib/log-safe.ts.
import { logSafe } from "@/lib/log-safe";
import { deepseekPluginOnDisk, installDeepseekProviderPlugin } from "@/lib/openclaw-deepseek-plugin";
import { canonicalPluginId, clearPluginRepair, readPluginRepairs } from "@/lib/plugin-repair";
import { installedOpenclawCoreAtLeast, installedOpenclawCoreGeneration } from "@/lib/openclaw-core-generation";
import { isSameOriginRequest } from "@/lib/same-origin";
import { hasPersonSession } from "@/lib/owner-session";

const OPENCLAW_BIN = findOpenclawBin();
const OPENCLAW_HOME_DIR =
  process.env.CLAWBOX_OPENCLAW_HOME
  || process.env.OPENCLAW_HOME
  || path.join(process.env.HOME ?? "/home/clawbox", ".openclaw");
const CLAWBOX_HOME_DIR = process.env.HOME ?? "/home/clawbox";
/**
 * The agent whose LEGACY credential file ClawBox writes, pre-v2.
 *
 * `main` is the core's implicit agent (`LEGACY_IMPLICIT_AGENT_ID`) and the
 * directory it resolves for a config with no roster, which is every box that
 * still has a legacy `auth-profiles.json` to write. Deliberately NOT used for
 * the `models auth …` calls any more — see `pasteAuthApiKey`.
 */
const LEGACY_AGENT_ID = "main";
const AUTH_PROFILES_PATH = path.join(
  OPENCLAW_HOME_DIR,
  "agents",
  LEGACY_AGENT_ID,
  "agent",
  "auth-profiles.json",
);
const CLAWBOX_UID = process.getuid?.() ?? 1000;
const CLAWBOX_GID = process.getgid?.() ?? 1000;
const CLAWBOX_AI_PROXY_URL = process.env.CLAWBOX_AI_PROXY_URL?.trim() || "https://clawbox.com/api/ai";
/** Portal-token prefix — the entitlement marker both writers gate on. */
const CLAWBOX_AI_TOKEN_PREFIX = "claw_";
const CLAWBOX_AI_TOKEN_CONFIG_KEY = "clawai_token";

/** Why a cloud provider save is refused under the local-only AI lock (TASK-2501). */
const CONFIGURE_LOCKED_MESSAGE =
  "Local-only AI is on: cloud AI providers cannot be connected. Turn the lock off in Settings → AI → AI on this box first.";
const CLAWBOX_AI_TIER_CONFIG_KEY = "clawai_tier";
const CLAWBOX_AI_PROFILE_KEY = "deepseek:default";
/**
 * Config-store marker: ClawBox has written an explicit OpenAI auth order that
 * a later save may need to clear. Without it the clear is a CLI cold start
 * spent against a store that has no order — see `applyOpenAiAuthOrder`.
 */
const OPENAI_AUTH_ORDER_KEY = "openai_auth_order_written";
const CLAWBOX_AI_MODEL = CLAWBOX_AI_CHAT_MODEL;

// Ollama pre-allocates KV cache for the full context window. The default 128K
// context would need ~12.5 GB, exceeding the Jetson's 8 GB RAM.
// 32K is the practical max — fits in RAM+swap without excessive thrashing.
// We define the model in openclaw.json with a capped contextWindow so the
// gateway generates models.json with the correct value on every restart.
const OLLAMA_CONTEXT_WINDOW = 32768;
const OLLAMA_MAX_TOKENS = 8192;

interface ProviderConfig {
  defaultModel: string;
  profileKey: string;
  /** Override config used when authMode is "subscription" (OAuth). */
  subscriptionOverride?: { defaultModel: string; profileKey?: string };
}

type ConfigureScope = "primary" | "local";

const PROVIDERS: Record<string, ProviderConfig> = {
  clawai: {
    defaultModel: CLAWBOX_AI_MODEL,
    profileKey: CLAWBOX_AI_PROFILE_KEY,
  },
  anthropic: {
    defaultModel: `anthropic/${ANTHROPIC_DEFAULT_MODEL_ID}`,
    profileKey: "anthropic:default",
  },
  openai: {
    defaultModel: `openai/${OPENAI_DEFAULT_MODEL_ID}`,
    profileKey: "openai:default",
    subscriptionOverride: {
      // The ChatGPT sign-in is an OAuth profile of the SAME provider, under a
      // key of its own so it coexists with the API-key one, and the model is
      // `openai/<id>` — OpenClaw 2 has no `codex/` namespace and never
      // consults a `codex:*` profile for an openai route. Evidence in
      // src/lib/chatgpt-subscription.ts.
      //
      // A SEED that never reaches the config: the subscription branch below
      // overwrites `config.defaultModel` with `chatgptDefaultModelId()` before
      // the entitlement probe, and the explicit-pick branch overwrites it with
      // what the owner named — so this constant is what the table needs to be
      // shaped like, not what a box is written with. Which model the floor
      // actually is, and what the probe is offered above it, are the installed
      // core's answer now (src/lib/chatgpt-surface.ts), not this line's.
      defaultModel: chatgptModelRef(CHATGPT_DEFAULT_MODEL_ID),
      profileKey: CHATGPT_PROFILE_KEY,
    },
  },
  google: {
    defaultModel: `google/${GOOGLE_DEFAULT_MODEL_ID}`,
    profileKey: "google:default",
  },
  openrouter: {
    // Default pre-selection when user reaches the OpenRouter screen. The
    // user can override via `model` in the request body — see the picker
    // in AIModelsStep. Single source of truth: OPENROUTER_DEFAULT_MODEL_ID
    // in src/lib/openrouter-models.ts.
    defaultModel: `openrouter/${OPENROUTER_DEFAULT_MODEL_ID}`,
    profileKey: "openrouter:default",
  },
  xai: {
    // No `subscriptionOverride`: both modes live at the SAME profile id and
    // write the same `xai/<id>` primary. An API key is pasted to `xai:default`
    // like every other API-key provider; a SuperGrok / X Premium sign-in is
    // stored there by the plugin's own `models auth login` (see
    // src/lib/xai-oauth-login.ts) and this route only finishes it. Either way
    // the turn is routed by the core's bundled `xai` plugin — see the `else`
    // branch at step 7, which this provider takes on purpose.
    defaultModel: `xai/${XAI_DEFAULT_MODEL_ID}`,
    profileKey: "xai:default",
  },
  ollama: {
    defaultModel: "ollama/llama3.2:3b",
    profileKey: "ollama:default",
  },
  llamacpp: {
    defaultModel: `llamacpp/${getDefaultLlamaCppModel()}`,
    profileKey: "llamacpp:default",
  },
};

/**
 * The bare id a local provider's model row is written under, from whichever
 * slot the caller filled. Every cloud provider sends its pick in `model` as
 * `<provider>/<id>`, so an API caller saving llama.cpp the same way sent
 * `llamacpp/gemma4-e2b-it-q4_0` — and the branches below, which add the prefix
 * themselves, saved `primary` as `llamacpp/llamacpp/gemma4-e2b-it-q4_0` and the
 * provider row's `id` as `llamacpp/gemma4-e2b-it-q4_0`.
 *
 * OpenClaw strips a self-provider prefix off a REF, and its row lookup forgives
 * one on a ROW, so both still resolve on the first pass; but the runtime-plan
 * materializer then compares the row it got back with the requested id
 * verbatim, and every turn that carries the `llamacpp:default` profile died
 * with "Unable to rematerialize llamacpp/gemma4-e2b-it-q4_0 for its resolved
 * auth profile." (2026.9.3 and 2026.9.4 alike). Ollama had the same row shape;
 * its probe mostly hid it by refusing `ollama/<tag>` as not installed.
 *
 * Only this provider's OWN prefix comes off, repeated until none is left: the
 * core cannot address a model id that begins with it anyway. Anything else —
 * an Ollama namespace such as `hf.co/org/model:tag` — is part of the id.
 */
function bareLocalModelId(provider: "llamacpp" | "ollama", raw: string): string {
  const prefix = `${provider}/`;
  let id = raw.trim();
  while (id.toLowerCase().startsWith(prefix)) id = id.slice(prefix.length).trim();
  return id;
}

/**
 * A local ref read back from somewhere a pre-fix save wrote it, with the doubled
 * prefix collapsed: `llamacpp/llamacpp/<id>` → `llamacpp/<id>`. The store's
 * `local_ai_model` keeps the doubled ref until the owner saves again, and the
 * boot migration only heals OpenClaw's config, so the fallback writer reading
 * it verbatim put the unmaterializable ref straight back into
 * `agents.defaults.model.fallbacks` on the next cloud save. The provider comes
 * from the ref itself, as in the migration's `_local_collapse_ref`. Any other
 * ref comes back unchanged; one that is nothing but prefixes names no model and
 * comes back null.
 */
function collapseLocalModelRef(ref: string): string | null {
  const [head, ...rest] = ref.trim().split("/");
  const provider = head.trim().toLowerCase();
  if ((provider !== "llamacpp" && provider !== "ollama") || rest.length === 0) return ref;
  const id = rest.join("/");
  const bare = bareLocalModelId(provider, id);
  if (bare === id.trim()) return ref;
  return bare ? `${provider}/${bare}` : null;
}

const PROFILE_KEY_RE = /^[a-zA-Z0-9._-]+(?::[a-zA-Z0-9._-]+)*$/;
const COMMAND_TIMEOUT_MS = 30_000;
const BATCH_COMMAND_TIMEOUT_MS = 60_000;

interface AuthProfilesFile {
  version: number;
  profiles: Record<string, unknown>;
}

function runCommand(cmd: string, args: string[], timeoutMs = COMMAND_TIMEOUT_MS): Promise<void> {
  // Route `openclaw config set …` through the shared retry-aware helper in
  // openclaw-config.ts so callers automatically survive transient
  // `ConfigMutationConflictError` races (gateway touching the config during
  // reload, or two successive writes from this route landing in the same tick).
  // Non-openclaw invocations (e.g. `sudo optimize-ollama.sh`) keep the
  // one-shot spawn below unchanged — no retry semantics apply there.
  if (cmd === OPENCLAW_BIN && args[0] === "config" && args[1] === "set") {
    return runOpenclawConfigSet(args.slice(2), {
      timeoutMs,
      uid: CLAWBOX_UID,
      gid: CLAWBOX_GID,
    });
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const child = spawn(cmd, args, {
      stdio: ["pipe", "pipe", "pipe"],
      cwd: CLAWBOX_HOME_DIR,
      uid: CLAWBOX_UID,
      gid: CLAWBOX_GID,
      env: { HOME: "/home/clawbox", ...process.env },
    });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill("SIGKILL");
        reject(new Error(`${cmd} timed out after ${timeoutMs}ms`));
      }
    }, timeoutMs);

    child.on("error", (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(err);
      }
    });
    child.on("close", (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        if (code === 0) resolve();
        else
          reject(
            new Error(stderr.trim() || `${cmd} exited with code ${code}`)
          );
      }
    });
    child.stdin.end();
  });
}

/**
 * Apply `config set` assignments in as few `openclaw` invocations as possible
 * WITHOUT merging their error boundaries.
 *
 * Every invocation of the CLI costs ~8 s of Node startup on a Jetson (see
 * `runOpenclawConfigSetBatch`), which is where first-run setup's silent
 * two-and-a-half minutes came from (TASK-483). Batching is the fix, but this
 * route deliberately treats some writes as fatal and others as not — a chat
 * provider that works is worth more than an image tool, so a failure to
 * provision images must not fail "Connect ClawBox AI" — and one batch is
 * atomic, so a single combined call would make every failure fatal to
 * everything.
 *
 * So: try the combined call first, and only if it fails re-issue each group on
 * its own, which is exactly the old one-boundary-per-group behaviour. A batch
 * that fails wrote nothing, so re-applying the same values group by group is
 * safe. The slow path costs one extra invocation per group and is only reached
 * when something is already wrong.
 */
interface ConfigSetGroup {
  /** `config set` argvs, minus the leading `config set`. */
  ops: OpenclawConfigSetArgs[];
  /** Called instead of throwing when this group alone fails. Absent = fatal. */
  onError?: (err: unknown) => void;
  /** Called once this group's ops are known to have been applied. */
  onApplied?: () => void;
}

function runConfigSetBatch(ops: OpenclawConfigSetArgs[]): Promise<void> {
  return runOpenclawConfigSetBatch(ops, {
    // A batch is one CLI start-up regardless of size, so the per-attempt budget
    // stays in the same order as a single set; the extra headroom is because a
    // batch that times out costs every write in it, not one.
    timeoutMs: BATCH_COMMAND_TIMEOUT_MS,
    uid: CLAWBOX_UID,
    gid: CLAWBOX_GID,
  });
}

async function applyConfigSetGroups(groups: (ConfigSetGroup | null)[]): Promise<void> {
  const present = groups.filter((group): group is ConfigSetGroup => !!group && group.ops.length > 0);
  if (present.length === 0) return;

  // Inside the request's config write transaction (TASK-1535) every group is
  // staged with its own boundary, and the transaction's commit is the
  // combined write below — one for the WHOLE save, not one per call — with the
  // same per-group fallback when it cannot land as one.
  if (inConfigWriteTransaction()) {
    for (const group of present) {
      await configWriteBoundary(
        { onError: group.onError, onApplied: group.onApplied },
        () => runConfigSetBatch(group.ops),
      );
    }
    return;
  }

  if (present.length > 1) {
    try {
      await runConfigSetBatch(present.flatMap((group) => group.ops));
      for (const group of present) group.onApplied?.();
      return;
    } catch (err) {
      // Fall through: re-issue per group so each keeps its own fatal/non-fatal
      // boundary. Logged because the combined failure names the real cause,
      // while the per-group retry may only reproduce part of it.
      console.warn(
        "[AI Config] Combined config write failed; retrying one group at a time:",
        err instanceof Error ? logSafe(err.message) : err,
      );
    }
  }

  for (const group of present) {
    try {
      await runConfigSetBatch(group.ops);
      group.onApplied?.();
    } catch (err) {
      if (!group.onError) throw err;
      group.onError(err);
    }
  }
}

async function readAuthProfiles(): Promise<AuthProfilesFile> {
  try {
    const raw = await fs.readFile(AUTH_PROFILES_PATH, "utf-8");
    return JSON.parse(raw) as AuthProfilesFile;
  } catch (err) {
    // Only a genuinely absent file means "no profiles yet" (first run). Any
    // other failure — EACCES on a root-owned file, a partial/corrupt JSON, an
    // I/O error — must NOT be treated as empty: the caller does a
    // read-modify-write, so defaulting to {} here would overwrite the file with
    // a single profile and silently destroy every other provider's stored
    // credentials (there is no backup for this file). Fail closed instead.
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { version: 1, profiles: {} };
    }
    throw err;
  }
}

async function writeAuthProfiles(authProfiles: AuthProfilesFile) {
  await fs.mkdir(path.dirname(AUTH_PROFILES_PATH), { recursive: true });
  const tmpPath = untraced(AUTH_PROFILES_PATH + `.tmp.${Date.now()}.${process.pid}`);
  await fs.writeFile(tmpPath, JSON.stringify(authProfiles, null, 2), {
    mode: 0o600,
  });
  await fs.rename(tmpPath, AUTH_PROFILES_PATH);
  await fs.chown(AUTH_PROFILES_PATH, CLAWBOX_UID, CLAWBOX_GID);
}

/**
 * Store an API-key credential the way the installed CLI does it.
 *
 * OpenClaw 2 keeps credentials in its sqlite auth store and refuses to hydrate
 * a recreated legacy auth-profiles.json (AuthProfileMigrationRequiredError
 * kills the gateway until a doctor migration). `models auth paste-api-key`
 * owns the store's schema on every generation — legacy json on v1, sqlite on
 * v2 — and updates the openclaw.json metadata itself. The key rides stdin,
 * never argv.
 */
/**
 * `models.mode` as openclaw.json carries it, or null when there is none to read.
 *
 * Null on the Hermes SKU (no OpenClaw config at all) and on an unreadable one,
 * which is why the caller compares two reads rather than testing a value: two
 * nulls are "nothing changed", the honest answer in both cases.
 */
async function readModelsMode(): Promise<string | null> {
  if (openclawIsAbsent()) return null;
  try {
    const mode = (await readOpenClawConfig())?.models?.mode;
    return typeof mode === "string" ? mode : null;
  } catch {
    return null;
  }
}

/**
 * Would `models auth paste-api-key` change nothing here (TASK-1535)? See
 * `apiKeyPasteChangesNothing`. No config to read, or a check that throws,
 * answers false: the paste — and the guard in front of it — then run.
 */
function pasteWouldChangeNothing(
  config: OpenClawConfig | null,
  provider: string,
  profileId: string,
  key: string,
): boolean {
  if (!config) return false;
  try {
    return apiKeyPasteChangesNothing({ config, provider, profileId, key });
  } catch {
    return false;
  }
}

async function pasteAuthApiKey(provider: string, profileId: string, key: string): Promise<void> {
  // The sign-in guard is NOT here, deliberately: see `assertNoSignInAt`. By
  // the time this runs the request has already written its own
  // `auth.profiles.<key>` metadata, and on the ClawBox AI lane that metadata
  // says `oauth` — a guard reading the box at this point would refuse the very
  // save that wrote it. It is asked once, of the store as it was BEFORE this
  // request touched anything.
  //
  // NOT PASTED when the paste would change nothing (TASK-1535): a Settings save
  // re-sends the credential the box already holds, and the ClawBox AI pass
  // pasted the same token twice in one request — 5-14 s of CLI start-up each
  // on a Jetson, for a store, a profile entry and an order that end up exactly
  // as they were. `apiKeyPasteChangesNothing` says what "exactly" has to cover,
  // and answers false for anything it cannot be sure of. The config it reads
  // includes what this request has staged so far, which is what the paste
  // would have found on disk.
  const configNow = await readOpenClawConfig().catch(() => null);
  if (pasteWouldChangeNothing(configNow, provider, profileId, key)) {
    console.log(`[configure] the auth store already holds this ${logSafe(provider)} key; nothing to paste`);
    return;
  }
  // The paste writes openclaw.json itself (the profile metadata), so what this
  // request's transaction has staged before it lands before it, in order.
  await flushConfigWrites();
  // ClawBox AI's own slot is TAKEN OVER, never refused: see
  // `releaseClawboxAiSlot`. Every other provider keeps the paste as it was.
  const clawaiSlot = provider === CLAWBOX_AI_PROVIDER && profileId === CLAWBOX_AI_PROFILE_KEY;
  let released = false;
  if (clawaiSlot) {
    const holder = signInHoldingSlot(configNow, profileId);
    if (holder) {
      await releaseClawboxAiSlot(profileId, holder);
      released = true;
    }
  }
  try {
    await pasteApiKeyOnce(provider, profileId, key);
  } catch (err) {
    if (!clawaiSlot || !pasteRefusedOverSignIn(err)) throw err;
    // Taken over already and still refused: nothing more this route can do.
    if (released) throw new ClawboxAiSlotHeldError(profileId);
    // The refusal names a sign-in the read above did not see — another
    // agent's store, or one that could not be read. The CLI's own logout
    // resolves the same agent the paste did, so it is asked once, and the
    // paste once more.
    await releaseClawboxAiSlot(profileId, "store");
    try {
      await pasteApiKeyOnce(provider, profileId, key);
    } catch (retryErr) {
      if (pasteRefusedOverSignIn(retryErr)) throw new ClawboxAiSlotHeldError(profileId);
      throw retryErr;
    }
  }
  // NEVER a success over a slot that still holds a sign-in: a paste that
  // exited 0 with its refusal on stderr would otherwise go on to provision a
  // provider whose every turn the gateway answers from the old credential.
  if (clawaiSlot && signInHoldingSlot(null, profileId) === "store") {
    throw new ClawboxAiSlotHeldError(profileId);
  }
}

async function pasteApiKeyOnce(provider: string, profileId: string, key: string): Promise<void> {
  // An agent is named ONLY when the config holds several, the one case the
  // core refuses without one ("Multiple agents are configured, but the model
  // command has no explicit owner"), on the gateway request and the CLI alike.
  // It is `main` when the roster has it (`openclawSkillsAgentArgs`). One agent
  // or none names nothing, as before: ClawBox used to pin `main` there, which
  // wrote this device's ClawBox AI credential into an agent store the gateway
  // does not read on a roster without `main` as its sole agent (TASK-730), or
  // failed the save outright ("Unknown agent id").
  //
  // OpenClaw 2026.11.3: while the gateway runs the key goes to its own
  // `models.authSetApiKey` — the CLI refuses `--profile-id` then, and the
  // gateway itself picks `<provider>:default`, the id ClawBox names — and a
  // gateway that is not there gets the offline `paste-api-key --profile-id`.
  const [, agentId] = await openclawSkillsAgentArgs();
  await saveOpenclawApiKey(provider, profileId, key, agentId);
}

/**
 * The pinned core's refusal to paste an API key over a sign-in at the same id
 * (2026.10.x): "The API-key profile belongs to another sign-in".
 */
const PASTE_REFUSED_OVER_SIGN_IN = /belongs to another sign-in/i;

function pasteRefusedOverSignIn(err: unknown): boolean {
  return err instanceof Error && PASTE_REFUSED_OVER_SIGN_IN.test(err.message);
}

/**
 * Does something other than an API key hold `profileId`? `"store"` when the
 * gateway's auth store has a non-api_key row there (or in the main agent's
 * own copy of it), `"metadata"` when only openclaw.json's `auth.profiles`
 * entry says so, null when neither does — or when neither can be read, which
 * leaves the decision to the paste and its refusal. Never throws.
 */
function signInHoldingSlot(config: OpenClawConfig | null, profileId: string): "store" | "metadata" | null {
  const stored = readGatewayAuthProfile(profileId);
  if (stored?.kind === "present") {
    const copies = [stored, stored.sharedCopy].filter((copy): copy is GatewayAuthProfileCopy => !!copy);
    if (copies.some((copy) => copy.type !== "api_key")) return "store";
  }
  const profiles = config?.auth?.profiles;
  const mode = profiles && Object.hasOwn(profiles, profileId) ? profiles[profileId]?.mode : undefined;
  return typeof mode === "string" && mode !== "api_key" ? "metadata" : null;
}

/**
 * ClawBox AI's credential slot still held a sign-in after this route tried to
 * take it over.
 */
class ClawboxAiSlotHeldError extends Error {
  constructor(readonly profileId: string) {
    super(`auth profile ${profileId} still holds a sign-in`);
    this.name = "ClawboxAiSlotHeldError";
  }
}

/**
 * Clear whatever sign-in holds ClawBox AI's credential slot, so the device's
 * API key can be pasted there.
 *
 * TAKEN OVER, where every other provider's slot is guarded (`assertNoSignInAt`):
 * `deepseek:default` is written by this route alone, so a sign-in found there
 * is a leftover — an older ClawBox stored the device login as an OAuth bundle at
 * this id — not a subscription the owner chose. The pinned core refuses to paste
 * over it ("The API-key profile belongs to another sign-in"), which left ClawBox
 * AI impossible to connect on such a box, from the wizard and from Settings.
 *
 * NATIVELY: `models auth logout <id> --yes` removes the profile from the store
 * the paste writes and drops it from `auth.profiles` and `auth.order`
 * (docs/cli/models.md). Logout refuses a profile its store does not hold; what
 * is left then is an openclaw.json entry alone, which `config unset` removes.
 * A failure here is not the answer: the paste that follows is, and so is the
 * store read after it.
 */
async function releaseClawboxAiSlot(profileId: string, holder: "store" | "metadata"): Promise<void> {
  console.warn(`[configure] a sign-in holds ${profileId} (${holder}); taking the slot over for the ClawBox AI key`);
  try {
    // The same agent as the paste (named only when several are configured).
    // Through the gateway while it runs (2026.11.3 refuses the CLI's logout
    // then); a slot the store does not hold is left to the unset below.
    const [, agentId] = await openclawSkillsAgentArgs();
    const removed = await logoutOpenclawAuthProfiles(providerOfProfileId(profileId), [profileId], agentId);
    if (removed.length > 0) return;
  } catch (err) {
    console.warn(
      `[configure] models auth logout ${profileId} failed:`,
      err instanceof Error ? logSafe(err.message) : err,
    );
  }
  if (holder !== "metadata") return;
  try {
    await runOpenclawConfigUnset(`auth.profiles.${profileId}`, { uid: CLAWBOX_UID, gid: CLAWBOX_GID });
    await flushConfigWrites();
  } catch (err) {
    console.warn(
      `[configure] could not remove auth.profiles.${profileId}:`,
      err instanceof Error ? logSafe(err.message) : err,
    );
  }
}

/** A pasted API key would have replaced a subscription sign-in. */
class SignInWouldBeLostError extends Error {
  constructor(readonly profileId: string) {
    super(`auth profile ${profileId} holds a sign-in`);
    this.name = "SignInWouldBeLostError";
  }
}

/**
 * Refuse a save whose API key would delete a subscription sign-in.
 *
 * `models auth paste-api-key` REPLACES whatever sits at `--profile-id`; there
 * is no merge and no refusal of its own. The CLI's default id is
 * `<provider>:manual`, chosen so a pasted key never lands on another
 * credential — ClawBox overrides it to `<provider>:default`, and that override
 * is what makes a collision possible at all. Measured with `openclaw models
 * auth list --json` on an OpenClaw box: `anthropic:default` is `oauth` there
 * TODAY, because this route's own subscription lane writes the OAuth bundle to
 * it (PROVIDERS has no `subscriptionOverride` for anthropic) and its API-key
 * lane pastes to the same id. The OpenAI shape needs a migration —
 * `doctor --fix` renames an OpenClaw 1 `openai-codex:*` profile to
 * `openai:<suffix>`, landing the ChatGPT sign-in where the key lane targets
 * (TASK-662, the #584 follow-up).
 *
 * ASKED OF THE STORE, not of openclaw.json's `auth.profiles` metadata. The
 * metadata is a false negative for the one credential most worth protecting:
 * `models auth login` — the Terminal sign-in — persists to the agent
 * credential store and never calls `applyAuthProfileConfig`, so a profile
 * created that way is invisible in the config. `models auth list --json` is
 * the store's own reader and is what `models auth logout` — the verb this
 * refusal names — acts on, so the guard and its remedy cannot disagree. It
 * costs one CLI cold start, which is why it is skipped for the providers that
 * have no sign-in lane at all.
 *
 * ASKED ONCE, BEFORE ANY WRITE. Later in the same request the save writes
 * `auth.profiles.<key>` itself — `{mode: "oauth"}` on the ClawBox AI lane —
 * so a guard consulted at paste time would refuse the save that wrote it.
 *
 * REFUSED rather than written under a second id. `applyAuthProfileConfig` does
 * record an order preferring a newly pasted peer, so a second profile is not
 * the false success it first looked like; the reason to refuse anyway is
 * narrower and worth stating plainly. A second id silently changes which
 * credential answers, on a box where ClawBox writes a STORE-level order for
 * openai (`applyOpenAiAuthOrder`) that outranks the config one and names only
 * the ids it knows about — so "both survive" would be true for anthropic and
 * argued for openai. One sentence the owner can act on beats a credential
 * shuffle he was not shown.
 *
 * Fails OPEN: a store that cannot be read does not refuse a save the owner
 * asked for. The failure is logged, and the paste that follows is the same one
 * beta performed unconditionally. A read refused only because the core's state
 * is under offline maintenance (a gateway start, a doctor run) is asked again
 * first, inside `spawnOpenclawCli`, so this guard is not skipped over a window
 * of seconds.
 */
async function assertNoSignInAt(profileId: string): Promise<void> {
  if (openclawIsAbsent()) return;
  // The store itself, read-only: OpenClaw 2026.11.3's `models auth list`
  // needs the gateway stopped ("its loaders can initialize persistent state",
  // docs/cli/models.md), and this guard runs beside a running gateway. A store
  // that cannot be read leaves the save unguarded, as a failed list did.
  const stored = readGatewayAuthProfile(profileId);
  if (stored?.kind !== "present") {
    if (stored?.kind === "unreadable") console.warn("[configure] could not read the auth profiles before pasting a key; the key paste is unguarded");
    return;
  }
  const copies = [stored, stored.sharedCopy].filter((copy): copy is GatewayAuthProfileCopy => !!copy);
  if (copies.some((copy) => isOauthProfile({ mode: copy.type }))) throw new SignInWouldBeLostError(profileId);
}


/**
 * Record the box's OpenAI auth preference with the core's own per-provider
 * order (`openclaw models auth order`, docs/cli/models.md) — or clear it.
 *
 * The order is only ever set when there is something to disambiguate: TWO
 * openai profiles, the ChatGPT sign-in and an API key. With one profile the
 * core already selects it — and since the image credential moved off that
 * provider entry there is nothing else on it to outrank — while a one-entry
 * explicit order
 * is a trap — the core REPLACES the candidate list with it
 * (`baseOrder = explicitOrder ?? …`), so the next credential the owner adds is
 * invisible, and when the named profile is present but ineligible (an expired
 * OAuth credential) every openai turn is refused with "Explicit auth order for
 * openai has no usable profiles" over a working key in the same store.
 *
 * So: two profiles → name both, preferred first, and the preference is
 * revised by whichever save happened last. Fewer → clear, which also undoes a
 * one-entry order an earlier ClawBox left behind.
 *
 * Best effort, and the failure is NAMED in the answer rather than swallowed:
 * the credential is stored either way, and the chat route arms the Codex
 * runtime on the model, which only an OAuth profile satisfies.
 *
 * The `clear` is skipped entirely unless ClawBox itself has written an order
 * (a marker in the config store, set beside every `set`). On the ordinary
 * single-profile box — a ChatGPT sign-in only, or an API key only — the clear
 * would be a no-op against a store that has no order, and this codebase prices
 * a CLI cold start at about ten seconds on a Jetson, on the wizard's critical
 * path behind the sign-in overlay. It also leaves an order the OWNER set by
 * hand from the Terminal alone, which is the better default anyway.
 *
 * `preferred` is taken as present without looking for it — this save wrote it.
 * Only the OTHER openai profiles come from the config, and `readConfig`
 * answers `{}` rather than throwing for an unreadable or half-written file, so
 * a bad read looks like "one profile" and CLEARS. That is the deliberate
 * fail-safe direction: clearing hands selection back to the core, which still
 * has both credentials as candidates, while the alternative — writing the
 * one-entry order — is the trap described above.
 */
async function applyOpenAiAuthOrder(
  preferred: string,
  config: OpenClawConfig | null,
  clawboxWroteOrder: boolean,
): Promise<string | undefined> {
  const order = openaiAuthOrder(
    config?.auth?.profiles,
    preferred,
    (key) => PROFILE_KEY_RE.test(key),
  );
  const shouldSet = order.length > 1;
  if (!shouldSet && !clawboxWroteOrder) return undefined;
  // The same agent as the paste (named only when several are configured). The
  // order is best effort (a failure is a warning), so a roster that cannot be
  // read must not fail the save here either.
  const agent = await openclawSkillsAgentArgs().catch((): string[] => []);
  const args = shouldSet
    ? ["models", "auth", "order", "set", "--provider", CHATGPT_PROVIDER, ...order, ...agent]
    : ["models", "auth", "order", "clear", "--provider", CHATGPT_PROVIDER, ...agent];
  try {
    // The gateway's `models.authOrderSet` while it runs (OpenClaw 2026.11.3
    // refuses the CLI's `order` then), the CLI offline otherwise.
    await setOpenclawAuthOrder(CHATGPT_PROVIDER, shouldSet ? order : null, agent[1]);
    // The marker follows the write that succeeded, so a later save knows
    // whether there is anything of ours to clear.
    await setMany({ [OPENAI_AUTH_ORDER_KEY]: shouldSet ? true : undefined });
    return undefined;
  } catch (orderErr) {
    console.warn(
      "[configure] models auth order failed for the OpenAI profiles:",
      orderErr instanceof Error ? JSON.stringify(logSafe(orderErr.message)) : orderErr,
    );
    return "Saved, but OpenClaw did not record which OpenAI credential to prefer; "
      + "if chat answers with an authentication error, run "
      + `'openclaw ${args.join(" ")}' from the Terminal.`;
  }
}

/**
 * Take the Codex runtime OFF `modelRef` when the save is the API-key lane, or
 * return the sentence that says it is still on.
 *
 * The arm used to be write-only — two routes added it, and the only remover is
 * `gateway-pre-start.sh`'s v1-gated cleanup, so on the pinned core nothing on
 * the box ever cleared it. Harmless while it could only sit on a `codex/<id>`
 * key no other lane could name; not harmless now that both OpenAI lanes write
 * `openai/<id>`. Without this, an owner who signs in with ChatGPT, later
 * switches OpenAI to API-key mode and saves the SAME model keeps every turn on
 * the ChatGPT account while Settings says "Configured" — and once the sign-in
 * is removed, the app-server has no credential and every turn dies on the
 * Cloudflare challenge with no ClawBox surface that can undo it.
 *
 * `config unset` rather than a `null` in the batch: batch entries carry only
 * `value`/`ref`/`provider` (no delete), and a null is refused by the schema —
 * `Invalid input: expected object, received null`, measured on 2026.8.1. Its
 * own spawn, and only when the entry is actually there, so the ordinary save
 * costs nothing.
 */
async function clearChatgptRuntimeArm(
  modelRef: string,
  config: OpenClawConfig | null,
  warn: (sentence: string) => void,
): Promise<void> {
  const models = (config?.agents?.defaults as
    { models?: Record<string, { agentRuntime?: { id?: unknown } }> } | undefined)?.models;
  if (models?.[modelRef]?.agentRuntime?.id !== CHATGPT_AGENT_RUNTIME_ID) return;
  const path = chatgptRuntimeEntryPath(modelRef);
  // The sentence is handed back through `warn` rather than returned: inside
  // the request's config write transaction the removal only learns its outcome
  // when the transaction commits (see `configWriteBoundary`).
  await configWriteBoundary(
    {
      onError: (unsetErr) => {
        console.error(
          "[configure] failed to clear the Codex runtime entry:",
          unsetErr instanceof Error ? JSON.stringify(logSafe(unsetErr.message)) : unsetErr,
        );
        warn(`Saved, but this box still routes ${modelRef} through your ChatGPT account: `
          + `clearing the Codex runtime setting failed. Run 'openclaw config unset ${path}' `
          + "from the Terminal, or chat may answer on the subscription instead of the API key.");
      },
    },
    () => runOpenclawConfigUnset(path, { uid: CLAWBOX_UID, gid: CLAWBOX_GID }),
  );
}

/**
 * The sentence for a primary that is in no model list this box has, or
 * undefined when it is in one — or when that cannot be said.
 *
 * `readKnownModelIds` is the picker's own list — the catalog route's cached
 * enumeration unioned with the curated catalogue, read-only and spawn-free.
 * Null is UNKNOWN (no enumeration yet, or a provider with no curated catalogue
 * at all: llamacpp, ollama, deepseek) and stays silent, because the whole
 * point is to name an id that exists NOWHERE, not to report a cold cache.
 *
 * Asked in two situations. `refused`: the CLI's catalogue check refused the
 * reference and the save wrote it past that (step 3). `unchecked`: the save
 * landed through the running gateway (TASK-1535), which validates the schema
 * but does not resolve model ids — the CLI's check did not run at all, so the
 * list is the only opinion there is, and the sentence does not claim a refusal
 * that never happened.
 */
async function primaryInNoListWarning(
  primaryModel: string,
  how: "refused" | "unchecked",
): Promise<string | undefined> {
  const primaryProvider = primaryModel.includes("/") ? primaryModel.split("/", 1)[0] : "";
  const primaryId = extractProviderModelId(primaryModel, primaryProvider) ?? "";
  const knownIds = primaryProvider && primaryId ? await readKnownModelIds(primaryProvider) : null;
  if (!knownIds || knownIds.has(primaryId)) return undefined;
  return how === "refused"
    ? `Saved, but ${primaryModel} is in no model list this box has for ${primaryProvider}, `
      + "and OpenClaw refused to validate it. Chat turns on it will fail. "
      + "Pick a model in Settings to change it."
    : `Saved, but ${primaryModel} is in no model list this box has for ${primaryProvider}, `
      + "so chat turns on it may fail. Pick a model in Settings to change it.";
}

/**
 * Whether the installed binary uses OpenClaw 2's SQLite credential store.
 * Ask the binary itself rather than the repository pin: a partially completed
 * update can leave those two versions different, and the installed process is
 * the one that must be able to consume the credential we just wrote.
 */
async function installedOpenclawUsesSqliteAuthStore(): Promise<boolean> {
  const output = await spawnOpenclawCli(["--version"], {
    captureStdout: true,
    timeoutMs: 30_000,
  });
  const match = /\b(20\d{2})\.(\d+)\.(\d+)\b/.exec(output);
  if (!match) throw new Error("Could not determine the installed OpenClaw version");
  const year = Number(match[1]);
  const month = Number(match[2]);
  return year > 2026 || (year === 2026 && month >= 8);
}

/** The ClawBox AI token this box has on record, or "" — never a supplied one. */
async function storedClawboxAiToken(): Promise<string> {
  try {
    const config = await getAll();
    return typeof config[CLAWBOX_AI_TOKEN_CONFIG_KEY] === "string"
      ? config[CLAWBOX_AI_TOKEN_CONFIG_KEY].trim()
      : "";
  } catch {
    return "";
  }
}

/**
 * `getCodingAgentStatus().ready`, or `undefined` when the probe could not answer.
 *
 * IMPORTED LAZILY, the same move `hermes-clawai.ts` makes for the reason it
 * states: `coding-agent` owns the runs store and captures `DATA_DIR`,
 * `CODE_PROJECTS_DIR` and `RUNS_PATH` at module evaluation, and it drags
 * `child_process`, the app proxy, the git helpers and the browser-session
 * machinery in behind it. A static import here would put all of that in the
 * graph of every route that statically imports THIS one — `clawai/poll` and
 * `llamacpp/install` — and on the Hermes SKU it would be paid on a path that
 * returns long before this code can run.
 *
 * `undefined` on a throw, never `false`: "we could not find out" must not read
 * as "the coding agent is not ready", which would buy a reload on a save that
 * changed nothing.
 */
async function codingAgentReady(): Promise<boolean | undefined> {
  try {
    const { getCodingAgentStatus } = await import("@/lib/coding-agent");
    return (await getCodingAgentStatus()).ready;
  } catch {
    return undefined;
  }
}

/**
 * Forget a remembered coding-harness fault, if there is one.
 *
 * Dynamically imported, like `codingAgentReady` above and for the same
 * reason: `@/lib/coding-agent` is a heavy graph — it captures stores at
 * evaluation and pulls in child_process, the app proxy, git and the browser
 * sessions — and this route must not pay for it on every save of every
 * provider. Never throws: the credential has already landed, and a fault that
 * survives this still expires on its own and still has its own button.
 */
async function forgetCodingHarnessFault(): Promise<void> {
  try {
    const { clearHarnessFault } = await import("@/lib/coding-agent");
    await clearHarnessFault();
  } catch (err) {
    console.warn("[ai-models/configure] could not clear the coding harness fault:", err instanceof Error ? err.message : err);
  }
}

async function getConfiguredClawboxAiToken(preferredToken?: string) {
  const trimmedPreferred = preferredToken?.trim();
  if (trimmedPreferred) {
    return trimmedPreferred;
  }

  return storedClawboxAiToken();
}

// Canonical DeepSeek V4 limits. Declared explicitly on the model entry
// rather than left to OpenClaw's bundled catalog: a configured provider in
// openclaw.json overrides the plugin catalog entirely, so an omitted
// contextWindow does NOT inherit the canonical spec — it falls through to the
// generic 200,000-token default. Verified on a real device running OpenClaw
// 2026.7.1 (2026-08-17): with these fields absent, `openclaw models list`
// resolved both V4 models to 200K; with them present it reports 1M.
const CLAWBOX_AI_CONTEXT_WINDOW = 1_000_000;
// The ACTIVE-input cap (`contextTokens`, OpenClaw's own per-model key; explicit
// wins over the catalog). OpenClaw compacts at the active window minus its
// built-in reserve, so with only the 1M window a long session was never trimmed
// early and every request re-sent 0.7M–1.4M tokens of history. Capped here it
// compacts near 128K, while `contextWindow` keeps describing the real model.
// Mirrored by the V4 block in scripts/gateway-pre-start.sh for boxes already
// configured. Written for a 2026.10+ core only (verified there; an older core's
// strict schema may refuse it, and this write is the whole provider): the boot
// script backfills it once the core is known to take it.
const CLAWBOX_AI_CONTEXT_TOKENS = 131_072;
// 393,216 (384 x 1024) is the ceiling the upstream actually enforces, measured
// against the live proxy on 2026-08-18: max_tokens=393216 is accepted, 400000
// comes back 400 "the valid range of max_tokens is [1, 393216]". The previous
// 384,000 was a round number that left 9,216 tokens of output unusable for no
// reason.
const CLAWBOX_AI_MAX_TOKENS = 393_216;

function buildClawboxAiProviderDefinition(
  apiKey: string,
  capContext = true,
  visionModel: string | null = CLAWBOX_AI_FLASH_MODEL_ID,
) {
  const contextCap = capContext ? { contextTokens: CLAWBOX_AI_CONTEXT_TOKENS } : {};
  // Emit the proxy URL, our auth, the one model's identity/branding/reasoning,
  // and the context/output/modality limits above.
  // `cost` stays zero to mark it as included-in-subscription so the gateway
  // doesn't surface DeepSeek's real per-token prices in the UI.
  return JSON.stringify({
    baseUrl: CLAWBOX_AI_PROXY_URL,
    api: "openai-completions",
    apiKey,
    // `reasoning: true` is what tells the OpenClaw gateway to forward explicit
    // thinking controls to DeepSeek. The cloud proxy disables thinking by
    // default, so `off` must remain available in the model catalog; users opt
    // into reasoning with High/X-High from the chat header.
    //
    // `compat.supportedReasoningEfforts: ["off", "high", "xhigh"]` is what
    // tells the gateway's `catalogSupportsXHigh()` to append xhigh to the
    // model's allowed-level profile. Without it, sessions.patch rejects xhigh
    // ("use off|minimal|low|medium|high") and the chat popup's "X-High"
    // effort silently fails — even though the provider stream layer maps
    // OpenClaw xhigh → DeepSeek upstream `reasoning_effort: "max"` perfectly.
    // The plugin-extension JSON does NOT cover this case because configured
    // providers in openclaw.json override the plugin's modelCatalog entirely;
    // the compat must live on the configured entry.
    //
    // ONE CHAT ROW (TASK-2261). The former Max-plan id and the separate vision
    // row are gone: this write replaces the whole provider, so a re-link drops
    // them, and the boot script drops them from a box that is never re-linked.
    // `input` carries `image` while the vision check says Flash sees — which
    // lets an attached picture reach the chat model directly and gives
    // `agents.defaults.imageModel` (below) a row OpenClaw will resolve — and
    // `text` alone when it does not, so OpenClaw never hands it a picture.
    models: [
      {
        id: CLAWBOX_AI_FLASH_MODEL_ID,
        name: "ClawBox AI Flash",
        reasoning: true,
        input: visionModel === CLAWBOX_AI_FLASH_MODEL_ID
          ? [...CLAWBOX_AI_INPUT_MODALITIES]
          : [...CLAWBOX_AI_TEXT_ONLY_MODALITIES],
        contextWindow: CLAWBOX_AI_CONTEXT_WINDOW,
        ...contextCap,
        maxTokens: CLAWBOX_AI_MAX_TOKENS,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        compat: {
          supportsReasoningEffort: true,
          supportedReasoningEfforts: ["off", "high", "xhigh"],
        },
      },
      // The vision fallback, only while Flash cannot see: a picture-only row
      // `agents.defaults.imageModel` resolves to. Never a chat model — no
      // `reasoning`/`compat`, and the device picker reads CLAWAI_STATIC_MODELS,
      // not this array.
      ...(visionModel === CLAWBOX_AI_VISION_FALLBACK_MODEL_ID
        ? [{
            id: CLAWBOX_AI_VISION_FALLBACK_MODEL_ID,
            name: CLAWBOX_AI_VISION_FALLBACK_LABEL,
            input: [...CLAWBOX_AI_INPUT_MODALITIES],
            maxTokens: CLAWBOX_AI_VISION_FALLBACK_MAX_TOKENS,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          }]
        : []),
    ],
  });
}

/**
 * How the ClawBox AI image endpoint is registered, and why there is no
 * `models[]` row in it any more.
 *
 * The entry is `models.providers.litellm` — `{ apiKey, baseUrl }`, nothing else
 * — and the core's bundled `litellm` image provider reads exactly those two
 * fields: `resolveApiKeyForProvider({ provider: "litellm" })` for the bearer and
 * `models.providers.litellm.baseUrl` for the endpoint, then posts
 * `POST {baseUrl}/images/generations`. See the long note on
 * `CLAWBOX_AI_IMAGE_PROVIDER` in src/lib/clawbox-ai-models.ts for why the
 * `openai` provider entry this used to live on is now forbidden: on the pinned
 * core an `apiKey` there is enough, on its own, to take the ChatGPT (Codex)
 * subscription lane off its own sign-in.
 *
 * NO `models[]` ROW, deliberately, and it is the one thing this move gets for
 * free. The old `openai` row existed so that the image provider could find a
 * per-model `baseUrl`; the generic factory takes the provider-level one, so the
 * row has no job left. It did have a cost — a configured row is exempt from the
 * core's picker hide rule, so `openai/gpt-image-1-mini` stayed offerable in
 * OpenClaw's OWN chat pickers whatever ClawBox did (the `models.mode: "replace"`
 * and `configuredKeys` gaps recorded in src/lib/clawbox-ai-models.ts). Writing
 * no row at all closes that for the new id instead of re-opening it.
 *
 * `litellm` is a bundled overlay id, so the schema does not require `models[]`
 * or reject the entry for omitting it (`isBuiltInModelProviderOverlayId`); a
 * CUSTOM provider id would be refused for exactly that ("custom model providers
 * must declare models"), which is one more reason the id has to be a bundled
 * one that already ships an image provider.
 */
type OpenAiProviderConfig = NonNullable<
  NonNullable<NonNullable<OpenClawConfig["models"]>["providers"]>[string]
>;
type OpenAiModelEntry = NonNullable<OpenAiProviderConfig["models"]>[number];

/**
 * Every host ClawBox has ever written as the ClawBox AI proxy.
 *
 * Seeded from the same source the boot migration uses — the LIVE
 * `models.providers.deepseek.baseUrl` this box was provisioned against — plus
 * the build-time `CLAWBOX_AI_PROXY_URL` and the shared historical list.
 *
 * Taking the live value matters: the two writers previously disagreed whenever
 * they disagreed about the env. A staging box whose web app was restarted
 * without `CLAWBOX_AI_PROXY_URL` stopped recognising its own staging image row
 * — `foreignOpenAiRoute` then called it foreign and backed the ENTIRE image
 * and token write off, with a single `console.warn` as the only signal.
 *
 * But the live value is only a ClawBox host when the deepseek entry is a
 * ClawBox AI one. `install.sh`'s `CLAWBOX_AI_API_KEY` branch provisions a RAW
 * DeepSeek key at `api.deepseek.com`, and on the first pairing the snapshot
 * still says that — admitting it would make a genuine third party "not
 * foreign" and write the portal token as the bearer for a route that leaves
 * for DeepSeek, which is the exact harm `foreignOpenAiRoute` exists to
 * prevent. So the live host is admitted only behind the same `claw_`
 * entitlement test the boot migration gates its whole block on.
 */
function clawboxProxyHosts(deepseekProvider: OpenAiProviderConfig | undefined): ReadonlySet<string> {
  const apiKey = deepseekProvider?.apiKey;
  const liveProxyUrl = typeof apiKey === "string" && apiKey.startsWith(CLAWBOX_AI_TOKEN_PREFIX)
    ? deepseekProvider?.baseUrl
    : undefined;
  return new Set(
    [CLAWBOX_AI_PROXY_URL, liveProxyUrl, ...CLAWBOX_AI_PROXY_URLS]
      .map((url) => (typeof url === "string" && url.trim() ? hostOfUrl(url.trim()) : null))
      .filter((host): host is string => host !== null),
  );
}

/**
 * Is openclaw.json's `deepseek` provider the ClawBox AI proxy? It carries a
 * `claw_` portal token on every box ClawBox linked; `install.sh`'s
 * `CLAWBOX_AI_API_KEY` branch instead provisions a RAW DeepSeek key at
 * api.deepseek.com, where a `deepseek/…` ref is DeepSeek's own model and the
 * owner's — the retired-model move must not claim those. An absent entry is a
 * box about to be linked: the refs it holds can only be ours.
 */
function deepseekProviderIsClawboxAi(deepseekProvider: OpenAiProviderConfig | undefined): boolean {
  // No provider yet: the link this runs in writes it as the proxy, so a
  // `deepseek/…` ref is ClawBox AI's from here on. (The boot script, which
  // writes no provider, reads an absent one as not ours.)
  if (!deepseekProvider) return true;
  const apiKey = deepseekProvider.apiKey;
  if (typeof apiKey === "string" && apiKey.startsWith(CLAWBOX_AI_TOKEN_PREFIX)) return true;
  const baseUrl = typeof deepseekProvider.baseUrl === "string" ? deepseekProvider.baseUrl.trim() : "";
  const host = baseUrl ? hostOfUrl(baseUrl) : null;
  return host !== null && clawboxProxyHosts(undefined).has(host);
}

/** The value at a dotted `agents.…` path of a migrated `agents` block. */
function valueAtAgentsPath(agents: unknown, path: string): unknown {
  let node: unknown = agents;
  for (const segment of path.split(".").slice(1)) {
    if (!node || typeof node !== "object") return undefined;
    node = (node as Record<string, unknown>)[segment];
  }
  return node;
}

/**
 * Is this `models[]` row the one WE wrote?
 *
 * The id cannot answer it on its own. `gpt-image-1-mini` is a real OpenAI model
 * id, so an owner running their own image endpoint — Azure OpenAI, LiteLLM,
 * vLLM, any self-hosted OpenAI-compatible gateway — can have a row of exactly
 * that id. Claiming it repoints their route at our proxy, overwrites their
 * `api`, and puts the portal token on the provider block as the credential for
 * a route we do not own.
 *
 * So ownership is positive, not negative: the row's own `baseUrl` must name a
 * host ClawBox itself has written. "Not api.openai.com" is the wrong test —
 * api.openai.com is the LEAST likely place for a power user's private row.
 * The set includes the retired hosts, so the documented retarget of an entry
 * left on an old proxy still recognises it as ours.
 *
 * A row with no `baseUrl` of its own is not ours either: ClawBox has always
 * written one, and an inherited provider-level URL is the owner's choice.
 *
 * One question, asked identically by the four places that decide ownership:
 * `foreignOpenAiRoute`'s skip and this upsert here, and their two siblings in
 * scripts/gateway-pre-start.sh.
 */
function isOurImageRow(row: unknown, proxyHosts: ReadonlySet<string>): boolean {
  if (typeof row !== "object" || row === null) return false;
  const entry = row as OpenAiModelEntry;
  if (entry.id !== CLAWBOX_AI_IMAGE_MODEL_ID) return false;
  if (typeof entry.baseUrl !== "string" || !entry.baseUrl.trim()) return false;
  const host = hostOfUrl(entry.baseUrl.trim());
  return host !== null && proxyHosts.has(host);
}

/**
 * Whatever is left of a legacy `models.providers.openai.models[]` once our own
 * image row is taken out of it, or `null` when there was nothing of ours there.
 *
 * The inverse of the upsert this file used to carry. Boxes in the field have
 * our row on the `openai` provider, and it has to come off: it is the reason
 * that provider entry exists at all on a ClawBox, and an `openai` entry is what
 * takes the ChatGPT lane down (see `CLAWBOX_AI_IMAGE_PROVIDER`).
 *
 * OURS, positively, never "every row with that id" — `isOurImageRow` is the
 * same question the upsert asked, for the same reason: `gpt-image-1-mini` is a
 * real OpenAI model id and an owner may have a row of it pointing at their own
 * gateway. Removing that one would delete their configuration to fix ours.
 */
function withoutOurLegacyImageRows(
  existing: unknown,
  proxyHosts: ReadonlySet<string>,
): OpenAiModelEntry[] | null {
  if (!Array.isArray(existing)) return null;
  const kept = existing.filter((row) => !isOurImageRow(row, proxyHosts));
  return kept.length === existing.length ? null : (kept as OpenAiModelEntry[]);
}

/**
 * True when it is safe for us to own `models.providers.litellm.apiKey`.
 *
 * That entry is the ClawBox AI image endpoint's whole configuration, and the
 * credential slot the core's bundled `litellm` image provider reads
 * (`resolveApiKeyForProvider({ provider: "litellm" })`). Unlike the `openai`
 * slot it replaces, it is not also the auth of a provider anything else on the
 * box chats through: nothing ClawBox writes names a `litellm/*` chat model, and
 * a box whose owner DID set one up is exactly the case refused below.
 *
 * The one case we refuse is a box that already has some *other* literal key
 * sitting there — an owner running a real LiteLLM proxy. ClawBox has never
 * written one before this change, so a value that is not a `claw_` token was
 * put there by hand, and overwriting a hand-placed credential to enable a
 * feature nobody asked for is not ours to do. Those boxes get no image provider
 * and a log line saying why; the legacy `openai` cleanup still runs, because
 * that key is a defect on its own and is not conditional on this write landing.
 */
function canOwnClawboxAiImageApiKey(existingKey: unknown): boolean {
  if (existingKey === undefined || existingKey === null) return true;
  if (typeof existingKey !== "string") return false;
  const trimmed = existingKey.trim();
  return trimmed === "" || trimmed.startsWith(CLAWBOX_AI_TOKEN_PREFIX);
}

/**
 * Where a request for a `litellm` model goes when nothing names a host:
 * `LITELLM_BASE_URL` in `extensions/litellm/onboard.ts`, the loopback proxy
 * that provider is built around.
 *
 * Used only to answer "where would a row with no baseUrl of its own send our
 * token", which is the question `foreignImageProviderRoute` exists to ask. The
 * legacy `openai` entry needs no such default: the cleanup only ever REMOVES
 * what is positively ours from it and writes nothing there.
 */
const LITELLM_DEFAULT_BASE_URL = "http://localhost:4000";

function hostOfUrl(url: string): string | null {
  try {
    return new URL(url).host.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * The baseUrl an already-configured route on `provider` would send our token
 * to, or `null` when every configured route stays on the ClawBox AI proxy.
 *
 * `models.providers.<id>.apiKey` is a PROVIDER-WIDE credential — the image path
 * is the only reason we write one, but nothing scopes it to the image model. So
 * before writing the portal token onto a provider entry we have to know that
 * every route already configured under that id stays on our own proxy.
 *
 * Two configured shapes send it off-proxy, and both are the owner's own work
 * (ClawBox writes neither):
 *   - a `models[]` row. Its endpoint is
 *     `row.baseUrl ?? provider.baseUrl ?? <provider default>` — so a row with no
 *     baseUrl resolves straight to the provider's default host and would go out
 *     bearing the portal token.
 *   - a provider-level `baseUrl` that is not ours, which is the fallback for
 *     every row that sets none — on `litellm` that means a real LiteLLM proxy
 *     the owner runs.
 * Either one means the box has a setup we did not build and cannot reason
 * about, so the caller backs the image write off rather than half-configure it:
 * an image tool is not worth mailing the subscription token to a third party.
 *
 * A malformed URL counts as foreign. We cannot show where it points, and
 * guessing in the permissive direction is the wrong way to be wrong here.
 *
 * `defaultBaseUrl` is the provider's own no-host default, because the two ids
 * this is asked about have different ones. It is also asked of the LEGACY
 * `openai` entry before that entry is cleaned up, so a box with an owner's own
 * OpenAI setup keeps it untouched.
 */
function foreignImageProviderRoute(
  provider: OpenAiProviderConfig | undefined,
  proxyHosts: ReadonlySet<string>,
  defaultBaseUrl: string,
): string | null {
  if (!provider) return null;
  // The SAME set `isOurImageRow` uses, not the build-time `CLAWBOX_AI_PROXY_URL`
  // alone. The boot migration asks this question with its own
  // `_clawbox_proxy_hosts`, built from the same three sources, and its
  // `_is_foreign` tests membership of that set exactly as this does — so the
  // two writers cannot disagree about a host, and neither can the two
  // questions asked here.
  //
  // With the build-time value alone, a staging box whose web app restarted
  // without the env var called its own staging host foreign while the
  // migration called it ours — and a foreign route backs the ENTIRE image and
  // token write off with one `console.warn`. Both were single-host once; both
  // now carry the retired hosts too, so a row left on an old proxy is not
  // mistaken for a third party's.
  const isForeign = (baseUrl: string) => {
    const host = hostOfUrl(baseUrl);
    return host === null || !proxyHosts.has(host);
  };

  const providerBaseUrl = typeof provider.baseUrl === "string" ? provider.baseUrl.trim() : "";
  if (providerBaseUrl && isForeign(providerBaseUrl)) return providerBaseUrl;

  const rows = Array.isArray(provider.models) ? provider.models : [];
  for (const row of rows) {
    if (typeof row !== "object" || row === null) continue;
    // OUR row is skipped — not every row that happens to share its id. See
    // `isOurImageRow`: a `gpt-image-1-mini` row on a host we have never
    // written is the owner's, and skipping it by id here was what let the
    // upsert downstream claim it and repoint it at our proxy.
    if (isOurImageRow(row, proxyHosts)) continue;
    const rowBaseUrl = typeof row.baseUrl === "string" && row.baseUrl.trim()
      ? row.baseUrl.trim()
      : providerBaseUrl || defaultBaseUrl;
    if (isForeign(rowBaseUrl)) return rowBaseUrl;
  }
  return null;
}

/**
 * True when an `agents.defaults.<tool>Model` slot already names a model.
 *
 * The same test OpenClaw applies, through the same two steps it applies it in:
 * `hasExplicitToolModelConfig` COERCES the value first
 * (`coerceFactoryToolModelConfig` → `resolvePrimaryStringValue`, which answers a
 * bare string with itself) and then asks `hasToolModelConfig`
 * (`primary?.trim() || (fallbacks ?? []).some(entry => entry.trim().length > 0)`).
 * So fallbacks count, and so does a bare string — this file used to test only
 * the dict half, which is TASK-755. A box carrying only
 * `{ fallbacks: ["replicate/flux-pro"] }` has a working image setup its owner
 * chose, and since the write below replaces the whole object, testing
 * `primary` alone would delete those fallbacks.
 *
 * Connecting ClawBox AI is not by itself a request to change where images come
 * from — `configureClawboxAi` also runs from `ensureFallbackModel`, i.e. when
 * the user is configuring some *other* provider entirely and ClawBox AI is
 * only the fallback. Claiming an occupied slot there would silently overrule a
 * choice the user made elsewhere, so we claim only what is empty. Mirrors the
 * same guard in the boot migration in scripts/gateway-pre-start.sh.
 *
 * Shared by `imageGenerationModel` (where images come from) and `imageModel`
 * (what looks at an image the user sent). Different slots, identical
 * don't-clobber rule, and OpenClaw reads both through the same helper.
 */
function hasToolModelConfig(existing: unknown): boolean {
  // A BARE STRING IS A MODEL (TASK-755). The core reaches these slots through
  // `hasExplicitToolModelConfig` → `coerceFactoryToolModelConfig` →
  // `resolvePrimaryStringValue`, which returns the string ITSELF when the value
  // is one — so `mediaModels.image: "replicate/flux-pro"` is a configured model
  // and `openclaw config validate` answers `valid:true` with no warnings
  // (measured on 2026.8.1, for this slot and for `imageModel`). Reading it as an
  // empty slot is how an owner-authored model was replaced, silently, on a save
  // about some other provider entirely.
  if (typeof existing === "string") return existing.trim().length > 0;
  if (typeof existing !== "object" || existing === null) return false;
  const cfg = existing as { primary?: unknown; fallbacks?: unknown };
  if (typeof cfg.primary === "string" && cfg.primary.trim()) return true;
  return Array.isArray(cfg.fallbacks)
    && cfg.fallbacks.some((ref) => typeof ref === "string" && ref.trim().length > 0);
}

/**
 * Is this `agents.defaults.<tool>Model` slot the one WE wrote into an empty one?
 *
 * Exactly `{ primary: <our image ref> }` and nothing else, or the bare string
 * the core resolves as a model. An owner who added fallbacks beside our primary
 * OWNS the object now, and moving it would take their fallbacks with it.
 *
 * `isClawboxAiImageModelRef` answers for BOTH refs, which is what makes this the
 * migration's claim: a box in the field names `openai/gpt-image-1-mini` here,
 * and a box that has already migrated names the new one, so re-running this is
 * a no-op rather than a second claim.
 *
 * The same rule as `_slot_is_ours` in scripts/gateway-pre-start.sh, which is
 * where the take-back arm applies it — the two writers have to agree about what
 * "ours" means or a box repaired at boot and a box configured through this
 * route end up different.
 */
function imageSlotIsOurs(existing: unknown): boolean {
  if (typeof existing === "string") return isClawboxAiImageModelRef(existing);
  if (typeof existing !== "object" || existing === null) return false;
  const keys = Object.keys(existing as Record<string, unknown>);
  if (keys.length !== 1 || keys[0] !== "primary") return false;
  return isClawboxAiImageModelRef((existing as { primary?: unknown }).primary);
}

/**
 * What the legacy `openai` entry needs to give up our image setup.
 *
 * TWO LISTS, and NEITHER is batchable, which is a property of the CLI rather
 * than a style choice:
 *  - `unsets` go through `config unset`, the CLI's only removal verb —
 *    `config set` cannot remove a key, and a present-but-empty
 *    `models.providers.openai` is still a provider entry the core reads.
 *  - `replaceOps` are the one shape that is not a removal: a `models[]` with
 *    the owner's rows still in it. `models.providers.<id>.models` is a
 *    PROTECTED path (docs/cli/config.md: "refuse replacements that would remove
 *    existing entries unless you pass `--replace`"), and `--batch-json` drops
 *    per-entry flags, so this has to be its own `config set … --replace` call
 *    or the write is refused and the caller reads the refusal as a failed image
 *    write.
 */
type LegacyImageCleanup = { replaceOps: OpenclawConfigSetArgs[]; unsets: string[] };

const NO_LEGACY_IMAGE_CLEANUP: LegacyImageCleanup = { replaceOps: [], unsets: [] };

/**
 * Take the ClawBox AI image setup off the legacy `models.providers.openai`.
 *
 * THE POINT OF THE WHOLE CHANGE, not a tidy-up. On the pinned core a literal
 * `apiKey` on that entry makes `prepareAgentRuntimeAuth` infer an `api-key`
 * route requirement for the provider and filter every subscription profile out
 * of it, so a box that keeps this key cannot run its own ChatGPT sign-in — see
 * `CLAWBOX_AI_IMAGE_PROVIDER` for the measured chain. It therefore runs
 * INDEPENDENTLY of whether the new write lands: a box whose `litellm` entry we
 * refuse to touch still has this key removed.
 *
 * Only what is OURS, and only positively:
 *   - the apiKey, when it is absent, blank or a `claw_` portal token. A literal
 *     key that is none of those is the owner's own OpenAI credential — ClawBox
 *     never wrote one — and touching it would break their setup to fix ours. A
 *     non-string is refused for the same reason: we cannot say what it is.
 *   - our own image rows, by `isOurImageRow`, never every row sharing the id.
 *
 * When nothing of the owner's would be left, the WHOLE entry goes in one
 * `config unset` — a present but empty `models.providers.openai` is still a
 * provider entry `resolveMergedModelProviderConfig` answers, which is what
 * decides whether the codex runtime may use its own native auth on a single
 * route. Otherwise the removals are done leaf by leaf, which is also the only
 * form the CLI's protected-path guard accepts (see `LegacyImageCleanup`).
 */
function buildLegacyImageProviderCleanup(
  legacy: unknown,
  proxyHosts: ReadonlySet<string>,
): LegacyImageCleanup {
  if (typeof legacy !== "object" || legacy === null) return NO_LEGACY_IMAGE_CLEANUP;
  const entry = legacy as OpenAiProviderConfig;
  const existingKey = entry.apiKey;
  if (!canOwnClawboxAiImageApiKey(existingKey)) return NO_LEGACY_IMAGE_CLEANUP;
  const removesKey = typeof existingKey === "string" && existingKey.trim().length > 0;
  const keptRows = withoutOurLegacyImageRows(entry.models, proxyHosts);
  if (!removesKey && keptRows === null) return NO_LEGACY_IMAGE_CLEANUP;

  const path = `models.providers.${CLAWBOX_AI_LEGACY_IMAGE_PROVIDER}`;
  // What would survive: every key that is not ours, and the rows that are not
  // ours. `apiKey` counts as ours only because `canOwnClawboxAiImageApiKey`
  // already said so.
  const rest: Record<string, unknown> = { ...(entry as Record<string, unknown>) };
  delete rest.apiKey;
  const survivingRows = keptRows ?? (Array.isArray(entry.models) ? entry.models : undefined);
  if (survivingRows && survivingRows.length > 0) rest.models = survivingRows;
  else delete rest.models;
  if (Object.keys(rest).length === 0) return { replaceOps: [], unsets: [path] };

  const unsets: string[] = [];
  if (removesKey) unsets.push(`${path}.apiKey`);
  const replaceOps: OpenclawConfigSetArgs[] = [];
  if (keptRows !== null) {
    if (keptRows.length > 0) {
      // `--replace`, and on its own: see `LegacyImageCleanup`.
      replaceOps.push([`${path}.models`, JSON.stringify(keptRows), "--json", "--replace"]);
    } else {
      unsets.push(`${path}.models`);
    }
  }
  return { replaceOps, unsets };
}

/**
 * Point OpenClaw's `image_generate` tool at the ClawBox AI image proxy.
 *
 * Without this a provisioned ClawBox cannot generate images at all, even
 * though the subscription pays for 5/50/200 of them a month: OpenClaw only
 * registers `image_generate` when an image-generation provider is configured,
 * and ClawBox provisioning configured none.
 *
 * Registration is gated twice and the gates are asymmetric, which is why the
 * `agents.defaults.imageGenerationModel` write below is not optional:
 *   - Gate 1 (`resolveOptionalMediaToolFactoryPlan`) plans the tool only if
 *     `agents.defaults.imageGenerationModel` has a non-empty primary/fallback
 *     OR a plugin capability snapshot reports an available provider — and for
 *     the provider that snapshot only accepts an auth profile or the provider's
 *     canonical environment variable. It never reads
 *     `models.providers.<id>.apiKey`.
 *   - Gate 2 (inside `createImageGenerateTool`) does accept the config key.
 * So a box with only the provider block would satisfy gate 2, fail gate 1, and
 * never see the tool. It is also what ENABLES the bundled image plugin at
 * gateway start — `collectConfiguredGenerationProviderIds` reads the provider
 * id out of this slot. Naming a model in the slot is the deterministic path — hence the write below on every box that does not
 * already name one (see `hasToolModelConfig` for why "already" includes
 * fallbacks).
 *
 * Note the key name: `imageGenerationModel`, *not* `imageModel`. They are two
 * independent config keys with no aliasing between them — `imageModel` selects
 * the image *understanding* (vision) model and is what `openclaw models
 * set-image` writes, which is why that CLI command is not used here.
 */
async function buildClawboxAiImageOps(
  clawboxAiToken: string,
  snapshot: OpenClawConfig | null,
): Promise<OpenclawConfigSetArgs[]> {
  let existingImageProvider: OpenAiProviderConfig | undefined =
    snapshot?.models?.providers?.[CLAWBOX_AI_IMAGE_PROVIDER];
  // OpenClaw 2 home first (agents.defaults.mediaModels.image); the legacy
  // key is still honoured as "already configured" so a box the loader has
  // not migrated yet is not double-claimed.
  const defaults = snapshot?.agents?.defaults as
    | { imageGenerationModel?: unknown; mediaModels?: { image?: unknown } }
    | undefined;
  const existingImageModel: unknown = defaults?.mediaModels?.image ?? defaults?.imageGenerationModel;
  if (typeof existingImageProvider !== "object" || existingImageProvider === null) {
    existingImageProvider = undefined;
  }
  // Same seed the boot migration uses: the proxy this box was actually
  // provisioned against, off the deepseek entry the configure route wrote.
  const proxyHosts = clawboxProxyHosts(snapshot?.models?.providers?.[CLAWBOX_AI_PROVIDER]);

  if (!canOwnClawboxAiImageApiKey(existingImageProvider?.apiKey)) {
    console.warn(
      `[AI Config] Skipped ClawBox AI image provider: models.providers.${CLAWBOX_AI_IMAGE_PROVIDER}.apiKey holds a non-ClawBox key we will not overwrite`,
    );
    return [];
  }

  const foreignRoute = foreignImageProviderRoute(
    existingImageProvider,
    proxyHosts,
    LITELLM_DEFAULT_BASE_URL,
  );
  if (foreignRoute) {
    console.warn(
      // The host only: an owner-configured URL can carry user-info or query
      // credentials, and the journal keeps what is logged.
      `[AI Config] Skipped ClawBox AI image provider: models.providers.${CLAWBOX_AI_IMAGE_PROVIDER} already routes to ${logSafe(hostOfUrl(foreignRoute) ?? "an unparseable URL")}, and the apiKey we would write there is the credential for that route too`,
    );
    return [];
  }

  // Leaf-path writes, not a whole-provider `config set`: replacing the object
  // would drop any other settings the box carries under this id. Two leaves and
  // no `models[]` — see the note above `OpenAiProviderConfig` for why the row
  // the `openai` entry used to need has no job on this provider.
  const ops: OpenclawConfigSetArgs[] = [
    [`models.providers.${CLAWBOX_AI_IMAGE_PROVIDER}.apiKey`, clawboxAiToken],
    [`models.providers.${CLAWBOX_AI_IMAGE_PROVIDER}.baseUrl`, CLAWBOX_AI_PROXY_URL],
  ];
  // OURS is not "occupied": a slot naming the ref THIS BOX was provisioned with
  // — `openai/gpt-image-1-mini`, or the new one on a box that has already
  // migrated — is the one we wrote into an empty slot, and moving it is the
  // whole migration. Anything else is the owner's choice and is left alone.
  if (hasToolModelConfig(existingImageModel) && !imageSlotIsOurs(existingImageModel)) {
    console.log(
      "[AI Config] Left the image-generation model alone: it already names one (mediaModels.image or the legacy imageGenerationModel)",
    );
    return ops;
  }
  // STAND DOWN while a legacy `agents.defaults.imageGenerationModel` is still
  // on the box (TASK-743) — the same guard `scripts/gateway-pre-start.sh`
  // carries, gate and all, and this is the half an owner reaches by pressing
  // Save rather than by rebooting.
  //
  // WHAT IT BUYS, measured against 2026.8.1 rather than assumed: the core's own
  // `migrateFinalLayoutRenames` moves the legacy value into `mediaModels.image`
  // when that home is EMPTY and merely deletes it when the home is taken. So
  // claiming the home first does not strand the box — `agents.defaults` is
  // `.strict()`, so the legacy key alone is already `Unrecognized key` and
  // gateway exit 78 before this route runs — it throws away what the OWNER had.
  // The shapes this covers are the ones `hasToolModelConfig` reads as empty
  // (`{}`, `{"primary": ""}`, `{"fallbacks": []}`, `null`, and a bare string,
  // which the core resolves as a model even though that test does not).
  //
  // ON THE KEY, NOT ITS CONTENTS: `Object.hasOwn`, because a key whose value is
  // `null` is present and is refused just the same. `!= null` on `defaults`
  // rather than `!== undefined`, because `"defaults": null` would otherwise
  // reach `Object.hasOwn(null, …)`, which throws — and the caller's catch would
  // then discard the provider key and the model row this function is still
  // allowed to write.
  //
  // Not permanent, and not a rescue either: the next gateway start runs the
  // core's `doctor --fix` over a config it refuses and the save after that
  // writes the slot as usual — EXCEPT on a box whose doctor is itself blocked,
  // which stays refused with this guard and without it.
  //
  // AND ONLY ON A v2 CORE (TASK-755). The whole justification above is a
  // migration that only OpenClaw 2 performs; on a v1 core
  // `agents.defaults.imageGenerationModel` is not a legacy key at all, it is
  // the slot's ONLY home, and standing down over it means the box never gets
  // an image path while the boot script — whose sibling guard is gated
  // (`_image_move_in_flight = _clawbox_v2 and …`) — writes it at the next
  // start. Two writers disagreeing about one config is the thing this card
  // exists to stop, so the generation is asked BEFORE this arm, not after it.
  const generation = await installedOpenclawCoreGeneration();
  if (generation === "v2" && defaults != null && Object.hasOwn(defaults, "imageGenerationModel")) {
    console.log(
      "[AI Config] Left the image-generation model alone: a legacy agents.defaults.imageGenerationModel key is still waiting for the core's own migration",
    );
    return ops;
  }
  // WHICH HOME, decided by the INSTALLED core (TASK-755). This function wrote
  // OpenClaw 2's home on every core while its sibling in
  // `scripts/gateway-pre-start.sh` has carried a `_clawbox_v2` arm all along —
  // harmless while the pin is 2026.8.x and wrong the day a box mid-update saves
  // against a v1 core, which `src/lib/subscription-surface.ts` and the boot
  // script's own warning both say exists. `agents.defaults` is `.strict()` on
  // both generations, so the wrong name is `Unrecognized key` and gateway exit
  // 78 — not a key that is quietly ignored.
  //
  // Asked above rather than at the top, so the ordinary save pays nothing for
  // it: a slot that is already configured and a foreign route have both
  // returned already.
  if (generation === "unknown") {
    // The boot script's rule, in the other language: a core that cannot be
    // identified is not a licence to guess, because the state that hides it —
    // a half-finished update — is the state in which the guess is wrong. The
    // provider and the model row are still written; the next boot, or the next
    // save once the update has finished, claims the slot.
    console.warn(
      "[AI Config] Left the image-generation slot alone: the installed OpenClaw core could not be identified, and each of its two homes is refused by the other generation",
    );
    return ops;
  }
  ops.push([
    generation === "v2" ? "agents.defaults.mediaModels.image" : "agents.defaults.imageGenerationModel",
    JSON.stringify({ primary: CLAWBOX_AI_IMAGE_MODEL }),
    "--json",
  ]);
  return ops;
}

/**
 * Provision ClawBox AI: the auth profile, the provider definition, image
 * understanding, image generation, and optionally the fallback slot.
 *
 * All of it lands in ONE `openclaw config set --batch-json` on the happy path.
 * It used to be six to seven separate invocations at ~8 s of CLI startup each,
 * and on the ClawBox AI wizard path this function ran TWICE — see the caller
 * (TASK-483).
 *
 * The three groups below exist because their failures mean different things,
 * and `applyConfigSetGroups` is what keeps them apart while still writing them
 * together. Every conditional here reads `snapshot`, one config read taken
 * before any of this request's writes, because each of those decisions is about
 * what the owner had BEFORE we started — nothing we write in this pass changes
 * the answer.
 */
async function configureClawboxAi(
  setFallback: boolean,
  preferredToken?: string,
  extra?: {
    /** Ops to write in the same must-succeed group. */
    requiredOps?: OpenclawConfigSetArgs[];
    /** Extra groups to write in the same batch, with their own boundaries. */
    groups?: ConfigSetGroup[];
    /**
     * Did the SAVE that led here actually change this box's ClawBox AI
     * credential?
     *
     * THE CALLER'S QUESTION, and it cannot be answered here. By the time this
     * function runs, the handler has already written the new token into
     * `data/config.json` — so a read taken here answers with the value it is
     * being asked about, and every re-link would look like a re-paste. The
     * handler holds the only honest answer: `previousClawaiToken`, captured
     * before its own `setMany`. (The same trap `/setup-api/hermes/clawai`
     * documents for `codingAgentReadyBefore`, one file over.)
     *
     * Defaults to false, which is right for the path that does not pass it:
     * `ensureFallbackModel` calls this with no token whenever a box with no
     * local model saves ANY provider, and there the paste re-writes the bytes
     * the box already held.
     */
    credentialChanged?: boolean;
  },
) {
  const clawboxAiToken = await getConfiguredClawboxAiToken(preferredToken);
  if (!clawboxAiToken) {
    return false;
  }

  const credentialChanged = extra?.credentialChanged === true;

  // ClawBox AI uses the portal token generated by the user; stored through
  // the CLI so the credential lands in the auth store of the running
  // generation (see pasteAuthApiKey).
  await pasteAuthApiKey(CLAWBOX_AI_PROVIDER, CLAWBOX_AI_PROFILE_KEY, clawboxAiToken);
  // The credential is now on disk, so any memory that the PROXY refused the
  // previous one is about a token this box no longer holds. AFTER the write,
  // not before it: a paste that threw would otherwise have re-enabled requests
  // against the very token that was refused. This is what makes "re-link the
  // device" — the instruction every refusal prints — take effect on the next
  // call rather than after a timer. See src/lib/harness/credentials.ts.
  //
  // ONLY when the credential changed. Re-pasting the same refused bytes is not
  // a re-link, and clearing on one would let any other provider's save undo the
  // boot script's stand-down and start the storm again — the mark is about the
  // CREDENTIAL, so only a different credential retires it.
  if (credentialChanged) await forgetClawaiCredentialRefusal();

  let snapshot: OpenClawConfig | null = null;
  try {
    snapshot = await readOpenClawConfig();
  } catch {
    // No readable config yet (fresh box) — nothing to preserve.
    snapshot = null;
  }

  // EVERY SLOT UNDER `agents` THAT STILL NAMES A RETIRED CLAWBOX AI ID
  // (TASK-2261). The provider write below drops the former Max-plan row and
  // the separate vision row, so a primary, a fallback or a per-agent model
  // left naming one would point at a model this box no longer defines. Moved
  // here, on the link that drops them, and again by
  // scripts/gateway-pre-start.sh on every gateway start for a box that is never
  // re-linked. Only refs under ClawBox AI's own provider move; see
  // src/lib/clawbox-ai-retired-models.ts. The picture slot is the vision
  // check's, below.
  const deepseekIsClawboxAi = deepseekProviderIsClawboxAi(snapshot?.models?.providers?.[CLAWBOX_AI_PROVIDER]);
  const retired = migrateRetiredClawboxAiOpenclawAgents(snapshot?.agents, { deepseekIsClawboxAi });
  // NARROWED, not cast (TASK-755). The slot can hold a bare string — the core
  // coerces one — and the move below spreads an object, never a string.
  const currentImageModelSlot = snapshot?.agents?.defaults?.imageModel;
  const currentImageModel = typeof currentImageModelSlot === "object" && currentImageModelSlot !== null
    ? currentImageModelSlot
    : undefined;
  const currentImagePrimary = typeof currentImageModelSlot === "string"
    ? currentImageModelSlot.trim()
    : typeof currentImageModel?.primary === "string" ? currentImageModel.primary.trim() : "";
  const imageSlotIsOurs = isClawboxAiVisionSlotOurs(currentImagePrimary, { deepseekIsClawboxAi });

  // CAN FLASH SEE? Asked, not assumed (src/lib/clawbox-ai-vision.ts): Flash,
  // else the vision fallback, else no picture slot at all. A question that
  // could not be answered keeps what the box has — no picture model included,
  // which ClawBox AI's rows say the way scripts/gateway-pre-start.sh reads
  // them: Flash declared text-only, no fallback row, and no slot of ours.
  const vision = await probeClawboxAiVision({ token: clawboxAiToken, baseUrl: CLAWBOX_AI_PROXY_URL });
  const clawaiRows = deepseekIsClawboxAi ? snapshot?.models?.providers?.[CLAWBOX_AI_PROVIDER]?.models : undefined;
  const flashRowInput = Array.isArray(clawaiRows)
    ? clawaiRows.find((row) => row?.id === CLAWBOX_AI_FLASH_MODEL_ID)?.input
    : undefined;
  const keptNone = !imageSlotIsOurs
    && Array.isArray(flashRowInput)
    && !flashRowInput.includes("image")
    && !(clawaiRows ?? []).some((row) => row?.id === CLAWBOX_AI_VISION_FALLBACK_MODEL_ID);
  const visionModel = clawboxAiVisionModelFor(vision, imageSlotIsOurs ? currentImagePrimary : null, { keptNone });
  await recordClawboxAiVision(vision, visionModel);
  console.log(`[AI Config] Vision check: ${vision.verdict} (pictures go to ${visionModel ?? "nothing"}; ${(vision.why ?? []).join("; ")})`);
  const visionRef = visionModel ? `${CLAWBOX_AI_PROVIDER}/${visionModel}` : null;

  // `agents.defaults.models` is a map the CLI will not shrink without
  // `--replace`, which this group passes.
  const retiredOps: OpenclawConfigSetArgs[] = retired.changedPaths
    .flatMap((path): OpenclawConfigSetArgs[] => {
      const value = valueAtAgentsPath(retired.agents, path);
      if (value === undefined) return [];
      return [path === "agents.defaults.models"
        ? [path, JSON.stringify(value), "--json", "--replace"]
        : [path, JSON.stringify(value), "--json"]];
    });
  if (retiredOps.length > 0) {
    console.log(`[AI Config] Moving retired ClawBox AI models to ${CLAWBOX_AI_CHAT_MODEL} in ${retiredOps.map((op) => op[0]).join(", ")}`);
  }

  const requiredOps: OpenclawConfigSetArgs[] = [
    [
      `auth.profiles.${CLAWBOX_AI_PROFILE_KEY}`,
      JSON.stringify({ provider: CLAWBOX_AI_PROVIDER, mode: "api_key" }),
      "--json",
    ],
    [
      `models.providers.${CLAWBOX_AI_PROVIDER}`,
      buildClawboxAiProviderDefinition(clawboxAiToken, await installedOpenclawCoreAtLeast(2026, 10), visionModel),
      "--json",
    ],
    ...(extra?.requiredOps ?? []),
  ];

  // Point image *understanding* at the model the vision check chose, whose
  // row the provider definition above just wrote with `image` in its input.
  // Without this a turn whose chat model cannot see (another provider's, a
  // local one, or Flash while it cannot) accepts an attached picture and then
  // cannot look at it: the `image` tool that would read the media path
  // resolves its model through `agents.defaults.imageModel` — which ClawBox
  // provisioning never set, making `runWithImageModelFallback` throw "No image
  // model configured" (`dist/model-fallback-CvSRhgYr.js` on 2026.7.1).
  // Reproduced on a real box on 2026-08-21; see TASK-417.
  //
  // Same don't-clobber rule as image generation, for the same reason: this
  // function also runs when ClawBox AI is merely being added as a *fallback*
  // for some other provider, and a slot the owner filled is their choice.
  // Non-fatal for the same reason too.
  const visionOps: OpenclawConfigSetArgs[] = [];
  let visionUnset = false;
  if (!hasToolModelConfig(currentImageModelSlot)) {
    if (visionRef) {
      visionOps.push(["agents.defaults.imageModel", JSON.stringify({ primary: visionRef }), "--json"]);
    }
  } else if (imageSlotIsOurs && currentImagePrimary !== visionRef) {
    // The slot names a model ClawBox wrote there — Flash, the fallback, or an
    // id it used to write — so it is ours to move to the one that answers, and
    // the move keeps everything else in the slot: fallbacks the owner added
    // ride along. A bare string is written back in the object shape this block
    // writes everywhere else. With no model that can see, OUR primary goes.
    const rest = currentImageModel ? { ...currentImageModel } : {};
    delete (rest as { primary?: unknown }).primary;
    if (visionRef) {
      console.log(`[AI Config] Moving agents.defaults.imageModel ${currentImagePrimary} -> ${visionRef}`);
      visionOps.push(["agents.defaults.imageModel", JSON.stringify({ ...rest, primary: visionRef }), "--json"]);
    } else if (Object.keys(rest).length > 0) {
      console.log(`[AI Config] No ClawBox AI model can look at pictures: dropping ${currentImagePrimary} from agents.defaults.imageModel`);
      visionOps.push(["agents.defaults.imageModel", JSON.stringify(rest), "--json"]);
    } else {
      console.log(`[AI Config] No ClawBox AI model can look at pictures: removing agents.defaults.imageModel`);
      visionUnset = true;
    }
  } else {
    console.log(
      "[AI Config] Left agents.defaults.imageModel alone: it already names a model that looks at pictures",
    );
  }

  // Images ride on the same token and the same proxy, so they are provisioned
  // here rather than behind a separate opt-in — a box that has ClawBox AI has
  // image generation whether or not ClawBox AI is also the chat provider.
  // Non-fatal: a chat provider that works is worth more than an image tool, so
  // a failure here must not fail the whole "Connect ClawBox AI" flow.
  let imageOps: OpenclawConfigSetArgs[] = [];
  // Computed OUTSIDE the refusal gate below and outside `buildClawboxAiImageOps`
  // itself, because taking the portal token off `models.providers.openai` is not
  // conditional on anything: the key breaks the ChatGPT lane whether or not this
  // box may be given an image provider, and a box whose credential the proxy has
  // refused needs it gone most of all.
  const legacyImageCleanup = buildLegacyImageProviderCleanup(
    snapshot?.models?.providers?.[CLAWBOX_AI_LEGACY_IMAGE_PROVIDER],
    clawboxProxyHosts(snapshot?.models?.providers?.[CLAWBOX_AI_PROVIDER]),
  );
  // The other half of the boot script's stand-down, and the reason it needs one
  // here at all: `buildClawboxAiImageOps` writes the SAME row and the SAME slot
  // that `scripts/gateway-pre-start.sh` takes back when the proxy has refused
  // this box's credential, and this function runs on saves that have nothing to
  // do with ClawBox AI. Without this gate, configuring any other provider on a
  // refused box re-armed the image path and restarted the gateway on top of it.
  // Read AFTER the clear above, so a genuine re-link arms as it always did.
  if (await clawaiCredentialRefusalOnRecord()) {
    console.log(
      "[AI Config] Left the ClawBox AI image model alone: the proxy has refused this box's credential",
    );
  } else {
    try {
      imageOps = await buildClawboxAiImageOps(clawboxAiToken, snapshot);
    } catch (err) {
      console.warn(
        "[AI Config] Failed to configure ClawBox AI image provider:",
        err instanceof Error ? logSafe(err.message) : err,
      );
    }
  }

  await applyConfigSetGroups([
    // FIRST among this call's writes, so every one after it wins: the move is
    // computed from the config read above (writes the caller already staged
    // included), and a primary or fallbacks this call's own ops set
    // (`extra.requiredOps`, `setFallback`) must not be put back by it.
    {
      ops: retiredOps,
      onError: (err) =>
        console.warn(
          "[AI Config] Failed to move retired ClawBox AI models:",
          err instanceof Error ? logSafe(err.message) : err,
        ),
    },
    { ops: requiredOps },
    {
      ops: visionOps,
      onApplied: () =>
        console.log(
          `[AI Config] Set ClawBox AI image understanding to ${visionRef} via proxy ${CLAWBOX_AI_PROXY_URL}`,
        ),
      onError: (err) =>
        console.warn(
          "[AI Config] Failed to point image understanding at ClawBox AI:",
          err instanceof Error ? logSafe(err.message) : err,
        ),
    },

    {
      ops: imageOps,
      onApplied: () =>
        console.log(
          `[AI Config] Set ClawBox AI image provider ${CLAWBOX_AI_IMAGE_MODEL} via proxy ${CLAWBOX_AI_PROXY_URL}`,
        ),
      // `logSafe`, not the raw message: this one is built from a subprocess
      // failure, so it carries whatever `openclaw` wrote to stderr — a value
      // that reached the CLI from this route's request body, control characters
      // and all. Unbounded and un-escaped, it would be the caller deciding how
      // many journal records one API call produces. The command line itself is
      // already safe: the batch label names the config paths and elides every
      // value, which here includes the portal token (see
      // `configSetBatchLabelArgs`).
      onError: (err) =>
        console.warn(
          "[AI Config] Failed to configure ClawBox AI image provider:",
          err instanceof Error ? logSafe(err.message) : err,
        ),
    },
    ...(extra?.groups ?? []),
    setFallback
      ? {
          ops: [[
            "agents.defaults.model.fallbacks",
            JSON.stringify([CLAWBOX_AI_MODEL]),
            "--json",
          ]],
        }
      : null,
  ]);

  // AFTER the batch, and each on its own — see `LegacyImageCleanup` for why
  // neither list can ride in it. Both are guarded by the snapshot rather than
  // run unconditionally, because `config unset` exits 1 on a path that is
  // already absent. Non-fatal for the same reason the image group is: a chat
  // provider that works is worth more than a tidy config, and the next boot's
  // migration removes the entry again. The ROWS go first: a `models[]` whose
  // last row is ours is removed by an unset, and doing that after the entry-wide
  // unset would 404.
  //
  // Each in its own boundary, so a removal that fails is warned about and the
  // next is still made — also when they ride the request's one config write.
  for (const op of legacyImageCleanup.replaceOps) {
    await configWriteBoundary(
      {
        onError: (err) => console.warn(
          `[AI Config] Failed to remove the legacy ClawBox AI image provider entry (${op[0]}):`,
          err instanceof Error ? logSafe(err.message) : err,
        ),
      },
      () => runOpenclawConfigSet(op, { uid: CLAWBOX_UID, gid: CLAWBOX_GID }),
    );
  }
  if (visionUnset) {
    await configWriteBoundary(
      {
        onError: (err) => console.warn(
          "[AI Config] Failed to remove agents.defaults.imageModel:",
          err instanceof Error ? logSafe(err.message) : err,
        ),
      },
      () => runOpenclawConfigUnset("agents.defaults.imageModel", { uid: CLAWBOX_UID, gid: CLAWBOX_GID }),
    );
  }
  for (const path of legacyImageCleanup.unsets) {
    await configWriteBoundary(
      {
        onError: (err) => console.warn(
          `[AI Config] Failed to remove the legacy ClawBox AI image provider entry (${path}):`,
          err instanceof Error ? logSafe(err.message) : err,
        ),
      },
      () => runOpenclawConfigUnset(path, { uid: CLAWBOX_UID, gid: CLAWBOX_GID }),
    );
  }

  return true;
}

/**
 * The ClawBox AI cloud voice's credential, carried over to a new portal token
 * (TASK-1535).
 *
 * `gateway-pre-start.sh` arms the voice entry (`tts.providers.openai`, or
 * `messages.tts.providers.openai` before OpenClaw 2) with the portal token and
 * stamps it `clawboxManaged`. A token change used to reach that entry only
 * because this save ended in a gateway restart, which ran the boot script
 * again; a save the gateway hot-applies does not, and the voice would have gone
 * on presenting the old account's token until the next restart.
 *
 * So the one field the token feeds is moved here, and ONLY on an entry that is
 * provably ours twice over: our stamp, and exactly the token this box stored
 * before the save. Anything else — an owner's own speech route, an entry the
 * stamp survived on but whose key is no longer ours — is left to the boot
 * script's ownership rules, as is arming or withdrawing the voice itself
 * (`_clawai_route_is_ours` in that script; `@/lib/clawai-cloud-defaults` says why
 * a second opinion on those must not live here). Rewriting our own field with
 * our own new value is the worst this can do. `tts` hot-applies.
 */
async function clawaiSpeechKeyRefresh(
  previousToken: string,
  token: string,
): Promise<ConfigSetGroup | null> {
  if (!previousToken || !token || previousToken === token) return null;
  let current: OpenClawConfig;
  try {
    current = await readOpenClawConfig();
  } catch {
    return null;
  }
  const ops: OpenclawConfigSetArgs[] = [];
  for (const home of ["tts", "messages.tts"]) {
    let node: unknown = current;
    for (const key of [...home.split("."), "providers", "openai"]) {
      node = node && typeof node === "object" && !Array.isArray(node)
        ? (node as Record<string, unknown>)[key]
        : undefined;
    }
    const speech = node && typeof node === "object" && !Array.isArray(node)
      ? (node as Record<string, unknown>)
      : null;
    if (speech?.clawboxManaged !== true || speech.apiKey !== previousToken) continue;
    ops.push([`${home}.providers.openai.apiKey`, token]);
  }
  if (ops.length === 0) return null;
  return {
    ops,
    onApplied: () => console.log("[AI Config] Moved the ClawBox AI cloud voice to the new portal token"),
    // Non-fatal: the chat works without it, and the next gateway start writes
    // the same field from the same token.
    onError: (err) =>
      console.warn(
        "[AI Config] Failed to move the ClawBox AI cloud voice to the new portal token:",
        err instanceof Error ? logSafe(err.message) : err,
      ),
  };
}

async function setFallbackModels(models: string[]) {
  await runCommand(OPENCLAW_BIN, [
    "config",
    "set",
    "agents.defaults.model.fallbacks",
    JSON.stringify(models),
    "--json",
  ]);
}

async function getStoredLocalFallbackModel(): Promise<string | null> {
  try {
    const config = await getAll();
    if (Object.prototype.hasOwnProperty.call(config, "local_ai_configured") && config.local_ai_configured === false) {
      return null;
    }
    const stored = config.local_ai_configured && typeof config.local_ai_model === "string"
      ? collapseLocalModelRef(config.local_ai_model)
      : null;
    if (stored) return stored;
  } catch {
    // Fall through to OpenClaw config inference.
  }

  try {
    const openclawConfig = await readOpenClawConfig();
    const inferred = inferConfiguredLocalModel(openclawConfig)?.model;
    return inferred ? collapseLocalModelRef(inferred) : null;
  } catch {
    return null;
  }
}

/**
 * The providers the owner has switched off. The fallback slot honours the
 * switch too: a provider the gateway would quietly route to when the primary
 * fails is exactly what "switched off" promises cannot happen.
 */
/**
 * The local model that should back up `primaryModel`, or null when there is
 * none to use.
 *
 * Split out of `ensureFallbackModel` so a caller that is about to write a pile
 * of config can learn the answer BEFORE it writes, and fold the fallback into
 * the same batch instead of paying another CLI start-up for it (TASK-483).
 */
/** The switched-off providers, read from the store this route already loads. */
async function readDisabledProviders(): Promise<Set<string>> {
  return parseDisabledProviders((await getAll())[DISABLED_PROVIDERS_KEY]);
}

/**
 * An Ollama model that only embeds is no fallback for a CHAT. `chat/model`
 * already refuses one for the picker through Ollama's own capability list;
 * this slot has to ask the same question, because the writer took the store's
 * `local_ai_model` and `inferConfiguredLocalModel` at their word, and the name
 * rule both apply cannot see an embedder with no "embed" in its tag (bge-m3,
 * all-minilm) — which then went into `agents.defaults.model.fallbacks`, where
 * a cloud outage would route the chat to a model that cannot produce a word
 * (the review of the 2026-09-07 sweep batch). A llama.cpp model is never
 * asked: the probe is Ollama's `/api/show`, and where Ollama cannot be asked
 * the probe itself falls back to the name, so a stopped unit refuses nothing.
 */
async function localFallbackCanChat(model: string): Promise<boolean> {
  const ollamaPrefix = "ollama/";
  if (!model.startsWith(ollamaPrefix)) return true;
  return ollamaModelCanChat(model.slice(ollamaPrefix.length));
}

async function pickLocalFallbackModel(
  primaryModel?: string | null,
  preferredLocalModel?: string,
): Promise<string | null> {
  const disabled = await readDisabledProviders();
  const fallbackCandidates = [preferredLocalModel, await getStoredLocalFallbackModel()]
    .filter((model): model is string => !!model && model !== primaryModel)
    .filter((model) => !disabled.has(normalizeProviderId(model.split("/")[0]) ?? ""));
  for (const candidate of fallbackCandidates) {
    if (await localFallbackCanChat(candidate)) return candidate;
  }
  return null;
}

async function ensureFallbackModel(
  primaryModel?: string | null,
  preferredLocalModel?: string,
  preferredClawboxAiToken?: string,
) {
  const localFallback = await pickLocalFallbackModel(primaryModel, preferredLocalModel);

  if (localFallback) {
    await setFallbackModels([localFallback]);
    console.log(`[AI Config] Configured local fallback model: ${logSafe(localFallback)}`);
    return;
  }

  // A boundary rather than a bare `try`: inside the request's config write
  // transaction these writes fail at its commit, and a failure there still has
  // to land in this warning — every write below, the whole ClawBox AI pass
  // included, is best effort here.
  await configWriteBoundary(
    {
      onError: (err) =>
        console.warn("[AI Config] Failed to configure fallback model:", err instanceof Error ? logSafe(err.message) : err),
    },
    async () => {
      // ClawBox AI is the last resort, and the owner's switch reaches it too —
      // as does the local-only AI lock (TASK-2501): an on-device model saved
      // under it gets no cloud model behind it. `configureClawboxAi` reads the
      // stored token itself, so the lock is asked here rather than through it.
      const clawaiSwitchedOff = (await readDisabledProviders()).has("clawai") || (await isCloudAiLocked());
      const fallbackConfigured = !clawaiSwitchedOff
        && await configureClawboxAi(true, preferredClawboxAiToken);
      if (fallbackConfigured) {
        console.log("[AI Config] Configured ClawBox AI as fallback model");
        return;
      }

      // Neither: the other providers the box can chat with, or none.
      // Cleared first: a backup the core refuses must not leave the stale list.
      const backups = primaryModel ? await readBackupChatModels(primaryModel) : [];
      await setFallbackModels([]);
      if (backups.length > 0) {
        await runConfigSetBatch([
          ...enableProviderPluginOps(backups),
          ["agents.defaults.model.fallbacks", JSON.stringify(backups), "--json"],
        ]);
      }
      console.log(backups.length > 0
        ? `[AI Config] Configured other connected providers as fallback models: ${logSafe(backups.join(", "))}`
        : "[AI Config] Cleared stale fallback (no enabled local or ClawBox AI backup available)");
    },
  );
}

// Configure a provider through its OpenAI-compatible endpoint with the key
// inline, instead of OpenClaw's native plugin. On 2026.6.8 the gateway sends
// models.providers.<p>.apiKey verbatim and authenticates the call itself —
// the only path that works for these providers: openrouter has no native
// adapter at all, while google/anthropic native plugins read a per-agent
// sqlite auth store that ClawBox's file-based auth profile doesn't populate
// (so they 401 / "No API key found" at call time).
//
// The `models` array drives resolution, so we seed the curated picker list +
// the user's pick; the chat-header switch (/setup-api/chat/model) auto-extends
// it for any other id, so we don't bake in the provider's full churny
// catalogue. We emit only id+name — contextWindow/modalities/cost are looked up
// from OpenClaw's catalog per id (a uniform cap here lied for every model whose
// real spec differed).
async function writeOpenAICompatProvider(opts: {
  provider: string;
  baseUrl: string;
  apiKey: string;
  defaultModel: string; // fully-qualified, e.g. "anthropic/claude-opus-4-8"
  curatedModels: readonly { id: string }[];
}): Promise<void> {
  const defaultModelId =
    extractProviderModelId(opts.defaultModel, opts.provider) ?? opts.defaultModel;
  const modelIds = new Set<string>([
    defaultModelId,
    ...opts.curatedModels.map((m) => m.id),
  ]);
  const providerDef = JSON.stringify({
    baseUrl: opts.baseUrl,
    api: "openai-completions",
    apiKey: opts.apiKey,
    models: Array.from(modelIds).map((id) => ({ id, name: id })),
  });
  await applyConfigSetGroups([
    { ops: [[`models.providers.${opts.provider}`, providerDef, "--json"]] },
    {
      ops: [["models.mode", "merge"]],
      // Non-fatal: merge is the default behavior anyway
      onError: () => {},
    },
  ]);
  await ensureFallbackModel(opts.defaultModel);
}

/**
 * Which providers route a SUBSCRIPTION credential through their own OpenClaw
 * plugin instead of through a `models.providers.<p>` openai-compat override
 * is decided by `SUBSCRIPTION_SURFACE` in provider-models.ts, and
 * {@link routesSubscriptionNatively} is imported from there.
 *
 * It used to be a `NATIVE_SUBSCRIPTION_ROUTING` Set right here, next to the
 * transport it selects — which read as the tidy choice and was the bug. The
 * model picker's `availableOnSubscription` stamp answers a question that only
 * has an answer once you know the transport ("which models can this
 * credential run?"), and it was computed from a separate table in a separate
 * file. When #532 moved anthropic's subscription onto the native route, the
 * stamp kept describing the override that had just been removed and greyed
 * out three models the box had started being able to run. One table, so the
 * next transport change moves the stamp with it.
 */

/**
 * Take a `models.providers.<p>` openai-compat override back out.
 *
 * Only ever called on the subscription path, and only when the device actually
 * has one: `openclaw config unset` exits 1 with "Config path not found" on an
 * absent path (verified on 2026.7.1-2), and a removal that genuinely fails must
 * stay loud — reporting success while the poisoned override is still on disk is
 * the failure mode this whole fix exists to remove.
 */
async function clearOpenAICompatProvider(provider: string): Promise<void> {
  const configPath = `models.providers.${provider}`;
  // STRICT read, because this check can only ever decide to do NOTHING. The
  // ordinary `readConfig` answers `{}` to an EACCES or a half-written file just
  // as it does to a clean config, and `{}` here reads as "no override to
  // remove" — so an unreadable config would skip the repair, return 200, and
  // leave the poisoned override exactly where it was. That is the failure this
  // whole fix exists to remove, so an unreadable config throws instead.
  const config = await readOpenClawConfigStrict();
  if (!config.models?.providers?.[provider]) return;
  await runOpenclawConfigUnset(configPath, { uid: CLAWBOX_UID, gid: CLAWBOX_GID });
  console.log(`[AI Config] Removed stale openai-compat override ${logSafe(configPath)}`);
}

/**
 * Decide how a cloud provider's turns leave the box, and write that decision.
 *
 * Every caller of {@link writeOpenAICompatProvider} goes through here, because
 * that helper is an API-KEY construction and nothing in its signature says so:
 * it pins the provider to `api: "openai-completions"` and inlines the
 * credential, so each turn goes out as `POST <baseUrl>/chat/completions` with a
 * bearer token and none of the provider-native headers.
 *
 * A Claude Pro/Max subscription credential is not an API key, and that surface
 * does not accept one. Anthropic answers 429 to an OAuth access token on
 * `/chat/completions` no matter how much quota is left — proven on a device
 * against one token inside one minute: `/v1/chat/completions` 429,
 * `/v1/messages` with `anthropic-beta: oauth-2025-04-20` 200 with a real
 * completion, `/v1/messages` without that header 429. The override made the
 * subscription look permanently rate-limited on the OpenClaw edition while the
 * same sign-in worked on Hermes, which routes natively.
 *
 * The override also FREEZES the credential. `apiKey` is written inline at save
 * time, and a subscription access token is short-lived — so even a save that
 * worked for a while expired within hours and never self-healed, because an
 * inline key never goes back through the auth profile that holds the refresh
 * token. An affected device was found with an inline token six hours dead.
 *
 * So on an anthropic subscription save the override is not written, and any
 * override the device already had is removed — the second half matters as much
 * as the first, because a box configured with an API key and later switched to
 * a subscription kept the old entry (nothing here ever deleted one) and stayed
 * broken. Routing then belongs to the anthropic plugin, which the primary
 * batch switches on ahead of the reference it validates (step 3) and
 * `setProviderPlugins` keeps on at step 8b while the credential exists.
 */
/**
 * True when the save wrote the openai-compat override, false when it handed the
 * provider to its native plugin.
 *
 * A boolean, and reported by the CALLER rather than logged here, because both
 * halves are needed to keep the log line clean under CodeQL: `opts` carries the
 * request body's apiKey and authMode, so anything read back off it — or
 * returned from a function that took it — is taint-tracked to `request.json()`
 * and trips js/log-injection, which does not recognise `logSafe` as a barrier.
 * A boolean carries no text into the line; the caller picks between two string
 * literals and names its own provider, which is a literal there too.
 */
async function applyCloudProviderTransport(opts: {
  provider: string;
  baseUrl: string;
  apiKey: string;
  authMode: string;
  defaultModel: string;
  curatedModels: readonly { id: string }[];
}): Promise<boolean> {
  if (!routesSubscriptionNatively(opts.provider, opts.authMode)) {
    await writeOpenAICompatProvider(opts);
    return true;
  }

  await clearOpenAICompatProvider(opts.provider);
  // Same two writes the non-provider `else` branch below makes: cloud providers
  // auto-detect their catalog in merge mode, and the primary still needs a
  // fallback behind it.
  await applyConfigSetGroups([
    {
      ops: [["models.mode", "merge"]],
      // Non-fatal: merge is the default behavior anyway
      onError: () => {},
    },
  ]);
  await ensureFallbackModel(opts.defaultModel);
  return false;
}

/**
 * Where the OpenClaw branch of one request has left clawbox-gateway.
 *
 * `runOpenclawDoctorFix` stops the unit before `doctor --fix` migrates the
 * auth store the gateway holds open, and the matching restart is step 9 at
 * the very end of the save. systemd does not start a unit again after an
 * explicit `stop`, so every error exit between the two — the 502 rollback when
 * doctor fails, the 400 profile-key refusal, any 500 from the config-set batch
 * — used to answer with the gateway down: chat and every channel stayed dead
 * until a reboot or a later save that happened to succeed (F-07).
 */
type GatewayState =
  /**
   * Nothing restarted it: every early exit, and every save the running gateway
   * applied live at step 9 (TASK-1535).
   */
  | "untouched"
  /** Stopped for `doctor --fix`; no later step has restarted it. */
  | "stopped-for-doctor"
  /**
   * Step 9 issued its restart. systemd took it and step 9 answered its own 200
   * while the gateway comes back; or the restart was refused and step 9
   * answered its own 502. Either way the gateway is not left stopped by this
   * request, so the wrapper below has nothing to restore.
   */
  | "restart-issued";

/**
 * Shared by reference: `configureModel` has too many exits to return it.
 * `gatewayBusy`: doctor found the gateway not down (its stop still draining on
 * an x64 bridge, or another surface's restart bringing it back), so systemd
 * queues the restore behind that job and asking is enough.
 */
type GatewayTracker = {
  state: GatewayState;
  gatewayBusy?: boolean;
  /**
   * The release of the hold a subscription sign-in takes on the gateway for
   * its credential migration (`holdGatewayForCredentialMigration`). Step 9
   * hands it to the restart it issues; every other exit releases it in
   * `configureNowUnlocked`, after the restore.
   */
  releaseHold?: () => void;
};

/**
 * How POST restores a gateway this request stopped: never a readiness wait.
 * Behind a job still running (a drain, another restart), a 60 s client would
 * only wait that job out, past the tunnel's cut, so it only asks.
 */
function restoreOptions(gateway: GatewayTracker): RestartGatewayOptions {
  return gateway.gatewayBusy
    ? { awaitReady: false, restartClientMs: 5_000, restartSettleMs: 0 }
    : { awaitReady: false };
}

/** Folded into the error the owner sees when the restore itself fails. */
const GATEWAY_OFFLINE_HINT =
  "The assistant is offline until the gateway restarts — use Restart in the system tray.";

/** Said when a save that needed a restart was answered before the gateway was back. */
const GATEWAY_RESTARTING_NOTICE =
  "Saved. The assistant is restarting to apply it and will be back in about a minute.";

/**
 * Re-point channel voice notes after ANY provider save, detached and never
 * rejecting. A save is when the credential behind the ClawBox AI transcription
 * row changes: a ChatGPT sign-in makes the core refuse that row's endpoint,
 * and a box that moves off ClawBox AI keeps naming a profile nothing backs.
 * Nothing rewrote the row on either, and every Telegram voice note was refused
 * before the box's own Whisper was tried. See `reconcileChannelAudio`.
 */
function alignChannelAudio(): Promise<void> {
  return import("@/lib/stt-channel")
    .then(({ reconcileChannelAudio }) => reconcileChannelAudio({ trigger: "provider" }))
    .then(
      () => undefined,
      (err) => {
        console.warn(
          "[configure] could not align channel voice notes with the new credential:",
          err instanceof Error ? logSafe(err.message) : err,
        );
      },
    );
}

/**
 * POST — save a provider. Answered as ONE JSON body (below), except when the
 * body asks `background: true`: Settings' ask (TASK-2148). The same save then
 * runs as a background task of the box (src/lib/provider-auth-tasks.ts) that
 * also waits out the restart it starts and reads the provider's row back, and
 * this answers 202 `{ taskId, started, task }` at once. The task's result is
 * this route's own success body (restart already waited out); a failure ends
 * it `failed` with the body's sentence and `code`. The same provider asked
 * again while its task runs follows that task; another provider change
 * running is 409 `provider_change_running`. On-device models are never asked
 * this way and are always saved in the request.
 */
export async function POST(request: Request) {
  if (!isSameOriginRequest(request)) {
    return NextResponse.json({ error: "This can only be done from this ClawBox's own pages.", code: "cross_origin" }, { status: 403 });
  }
  // Asked once, of the request as it arrived: a background save re-issues the
  // body without the cookie (see `personRequests`).
  const person = await hasPersonSession(request).catch(() => false);
  const tasks = await import("@/lib/provider-auth-tasks");
  const background = await tasks.backgroundAskOf(request);
  if (!background) {
    if (person) personRequests.add(request);
    return configureNow(request);
  }

  const asked = typeof background.provider === "string" ? background.provider.trim() : "";
  if (!asked) return NextResponse.json({ error: "Missing provider" }, { status: 400 });
  const harness = await getActiveHarness().catch(() => "openclaw" as const);
  const { canonicalProviderId, isLocalProviderRow, providerRowLabel } = await import("@/lib/provider-status");
  const row = canonicalProviderId(harness, asked) ?? asked;
  const own = () => {
    const saved = tasks.saveRequest("/setup-api/ai-models/configure", background);
    if (person) personRequests.add(saved);
    return saved;
  };
  // An on-device model is not a sign-in: no row to follow, no card to draw.
  if (isLocalProviderRow(row) || isLocalProviderRow(normalizeProviderId(asked) ?? asked)) {
    return configureNow(own());
  }
  // Refused here, before a sign-in task is started for a save that cannot
  // land (TASK-2501); `configureNow` says the same for the direct path.
  if (await isCloudAiLocked()) return cloudAiLockedResponse(CONFIGURE_LOCKED_MESSAGE);
  return tasks.providerAuthStartResponse(tasks.startProviderSignInTask({
    provider: row,
    label: providerRowLabel(harness, row),
    ask: background,
    save: async () => {
      const saved = own();
      backgroundSaves.add(saved);
      return tasks.saveOutcomeOf(await configureNow(saved));
    },
  }));
}

/**
 * The saves a PERSON signed in to this box asked for (TASK-3422), as `POST`
 * judged the request that arrived: that request itself, or the one it
 * re-issues for a background save. Kept beside the `Request` object, so no
 * body field or header can claim it. Only the chat sign-in's write to the
 * box-wide Anthropic account list asks; the accounts route refuses that list
 * to anyone else (the agent's bearer, a request with no cookie) the same way.
 */
const personRequests = new WeakSet<Request>();

/**
 * The saves that run as a background task of the box (Settings' sign-in card):
 * nobody holds a request open for them, so the credential migration may wait
 * out a gateway that takes minutes to stop (`runOpenclawDoctorFix`'s
 * `waitOutStop`). A save answered in the request keeps the short wait that
 * fits inside the tunnel's ~100 s.
 */
const backgroundSaves = new WeakSet<Request>();

/** The save itself, answered as one JSON body once it is done. */
/**
 * Turning the on-device model on is a Local AI transition (TASK-2376): it runs
 * under the lock an external engine's save and remove take, so its "no engine
 * selected" check and its writes cannot interleave with them.
 */
async function configureNow(request: Request): Promise<Response> {
  const onDevice = await isOnDeviceConfigure(request);
  // The local-only AI lock (TASK-2501): no cloud provider is connected while
  // it is on — ClawBox AI included. The on-device engines still are.
  if (!onDevice && (await isCloudAiLocked())) return cloudAiLockedResponse(CONFIGURE_LOCKED_MESSAGE);
  if (onDevice) {
    return withLocalAiTransitionLock(() => configureNowUnlocked(request));
  }
  return configureNowUnlocked(request);
}

/** The two engines this route turns on that run on the box itself. */
function isOnDeviceProviderId(provider: unknown): boolean {
  return provider === "llamacpp" || provider === "ollama";
}

async function isOnDeviceConfigure(request: Request): Promise<boolean> {
  try {
    const body = await request.clone().json() as { provider?: unknown } | null;
    return isOnDeviceProviderId(body?.provider);
  } catch {
    return false;
  }
}

async function configureNowUnlocked(request: Request): Promise<Response> {
  const gateway: GatewayTracker = { state: "untouched" };
  try {
    return await configureAndRestore(request, gateway);
  } finally {
    // The sign-in's hold on the gateway, on every exit that did not hand it to
    // step 9's restart — and only now, after the restore below has asked for
    // its own restart: released any earlier, the account pool's window would
    // open on a gateway this request still has stopped.
    gateway.releaseHold?.();
    gateway.releaseHold = undefined;
  }
}

async function configureAndRestore(request: Request, gateway: GatewayTracker): Promise<Response> {
  let response: Response;
  try {
    // The request a config write transaction can be opened in (TASK-1535):
    // `configureModel` stages its openclaw.json writes and commits them as ONE
    // write before step 9. A transaction it did not commit — an early answer,
    // a throw — is abandoned with the request, and nothing it staged lands.
    response = await withConfigWriteScope(() => configureModel(request, gateway));
  } catch (err) {
    // `configureModel` answers a Response for every failure it can classify, so
    // reaching here means its own catch block threw. Restoring only off the
    // returned value would leave the gateway stopped on exactly that path —
    // the failure this whole tracker exists to prevent. Restore, then let the
    // original throw become Next's generic 500.
    if (gateway.state === "stopped-for-doctor") {
      // No readiness wait: this answer is logged and dropped — the original
      // throw becomes Next's 500 either way — so waiting out the budget would
      // only add blocking time to a request that has already failed.
      await restartGateway(restoreOptions(gateway)).catch((restartErr) => {
        console.error(
          "[configure] Gateway restart after an unhandled save failure also failed:",
          restartErr instanceof Error ? logSafe(restartErr.message) : restartErr,
        );
      });
    }
    throw err;
  }
  if (gateway.state !== "stopped-for-doctor") return response;
  // An error exit between the doctor stop and step 9. Only `restart` is
  // granted to the clawbox user (config/clawbox-sudoers has no `start`), and
  // it runs AFTER the rollback archived the legacy file, so the gateway does
  // not boot straight into the AuthProfileMigrationRequired it would have hit.
  try {
    // No readiness wait: the only question this restore asks is "did systemd
    // take the restart", which is what the hint below turns on. Waiting for the
    // port would widen that hint to "the gateway did not bind inside 30 s" —
    // the ordinary case on a cold box — and tell the owner to go press Restart
    // on a gateway that is already coming back, while adding the whole budget
    // to a request that has already failed.
    await restartGateway(restoreOptions(gateway));
    return response;
  } catch (err) {
    // A restart still in flight is one systemd holds: the gateway comes back
    // on its own, and "use Restart" would be advice for a restart already
    // queued. By name, not `instanceof`: dozens of suites replace this module
    // with a factory that does not carry the class.
    if (err instanceof Error && err.name === "GatewayNotReadyError") {
      console.warn("[configure] Gateway restore queued behind its stop:", JSON.stringify(logSafe(err.message)));
      return response;
    }
    // A runtime mask (an update in flight) refuses the restart; never unmask
    // from here. The save already failed — tell the owner what is left to do.
    console.error(
      "[configure] Gateway restart after the failed save also failed:",
      err instanceof Error ? logSafe(err.message) : err,
    );
    return withGatewayOfflineHint(response);
  }
}

async function withGatewayOfflineHint(response: Response): Promise<Response> {
  const body = (await response.json().catch(() => ({}))) as { error?: unknown };
  const error = typeof body.error === "string"
    ? `${body.error} ${GATEWAY_OFFLINE_HINT}`
    : GATEWAY_OFFLINE_HINT;
  return NextResponse.json({ ...body, error }, { status: response.status });
}

/**
 * ONE CLAUDE SIGN-IN FOR THE WHOLE BOX (TASK-3422). A Claude subscription
 * sign-in made for the chat, on a box whose chat runs on OpenClaw, is taken
 * into the box's Anthropic account list (src/lib/anthropic-accounts.ts) — the
 * ONE holder of the tokens, the one that refreshes them — and the chat is put
 * on that list exactly as the accounts card's "Use these accounts for the
 * chat too" puts it (`putChatOnPool`): the gateway holds the list's accounts
 * as bearer profiles it never refreshes, and the chat's model is set through
 * Settings' own "make this the default". No `anthropic:default` OAuth profile
 * is written, so core keeps no second copy of the refresh token to race the
 * list's renewals, and the Coding Agent runs on the same account with no
 * second sign-in. The same account signed in again is the same row, renewed.
 *
 * What the old save did beside the credential, it still does: Anthropic is
 * switched back on (connecting a provider is the owner saying "use this
 * one"), an API-key `models.providers.anthropic` override left by an earlier
 * save is removed so the chat routes through the native plugin and so the
 * list's accounts, and the model the owner picked is the one set — the
 * provider's representative model only when none was named.
 *
 * One at a time, and the handoff read again inside: a second submit of the
 * same sign-in finds it consumed instead of filing the tokens twice. The
 * handoff is consumed only once the account is stored, like the card's own
 * `connect_oauth`. Nothing answered or logged carries a token.
 */
const chatSignInLock = createSerialLock();

/** `signedIn`: the access token of the sign-in this save's first read found — the one instance it acts on. */
function signChatInThroughAccountList(model: string, signedIn: string): Promise<Response> {
  return chatSignInLock(() => signChatInThroughAccountListLocked(model, signedIn));
}

async function signChatInThroughAccountListLocked(model: string, signedIn: string): Promise<Response> {
  const [{ readHandoffTokens, clearHandoffTokensIfStill }, { addOAuthAccount, AnthropicAccountError, noteChatJoinedSwap, readAccounts, reorderAccounts }, { putChatOnPool }, { POST: setDefaultProvider }, { POST: setChatModel }] = await Promise.all([
    import("@/lib/oauth-handoff"),
    import("@/lib/anthropic-accounts"),
    import("@/lib/anthropic-gateway"),
    import("@/app/setup-api/providers/default/route"),
    import("@/app/setup-api/chat/model/route"),
  ]);
  // A model named but malformed is refused, as the old save refused it —
  // before anything is stored, the handoff kept for the retry.
  if (model && !isValidModelId("anthropic", model)) {
    return NextResponse.json({ error: `Invalid anthropic model ID: ${model}` }, { status: 400 });
  }
  // So is one well-formed but in no Claude catalogue this box knows, asked as
  // the old save asked it: of the profiles on disk plus the one this sign-in
  // leaves — the list account as the gateway holds it (`anthropic:clawbox-<id>`,
  // mode `token`). A separate Anthropic key keeps the box out of
  // subscription-only mode, and the id is allowed.
  if (model) {
    const offSurface = await offSurfaceClaudeModelMessage("anthropic", model, async () => {
      const existing = await readOpenClawConfig().catch(() => null);
      return isClaudeSubscriptionOnly({
        ...(existing?.auth?.profiles ?? {}),
        "anthropic:clawbox-00000000": { provider: "anthropic", mode: "token" },
      });
    });
    if (offSurface) return NextResponse.json({ error: offSurface }, { status: 400 });
  }
  const handoff = await readHandoffTokens();
  if (!handoff.ok) return NextResponse.json({ error: handoff.error }, { status: 400 });
  // Another sign-in published since this save read the slot is not this
  // save's: neither enrolled with its model nor removed, whatever provider.
  if (handoff.tokens.accessToken !== signedIn) {
    return NextResponse.json({ error: "Another sign-in completed in the meantime. Save again." }, { status: 409 });
  }
  // Positively Anthropic's: a handoff that names no provider is the device
  // flow's older shape, which meant OpenAI — never filed as a Claude account.
  if (handoff.tokens.provider !== "anthropic") {
    await clearHandoffTokensIfStill(signedIn);
    return NextResponse.json({ error: "The sign-in that just completed was not an Anthropic one. Start it again." }, { status: 400 });
  }
  const { accessToken, refreshToken, expiresIn, accountEmail } = handoff.tokens;
  const signedAt = Date.now();
  let accountId: string;
  try {
    accountId = (await addOAuthAccount({
      email: accountEmail,
      tokens: { access: accessToken, refresh: refreshToken, expires: expiresIn !== null ? Date.now() + expiresIn * 1000 : null },
    })).id;
  } catch (err) {
    if (err instanceof AnthropicAccountError) {
      return NextResponse.json({ error: err.message, code: err.code }, { status: err.code === "store_unavailable" ? 503 : 409 });
    }
    throw err;
  }
  // Only the instance stored: one published since is left for its own save.
  await clearHandoffTokensIfStill(accessToken);
  console.log(`[configure] the chat's Claude sign-in is in the box's Anthropic accounts (${accountId})`);
  // The account just signed in is the one the chat goes on: first in the
  // list's order, which makes it the active one (when it can answer — a
  // renewed row keeps a limit) the way the card's own reorder does: the add
  // alone appends it and leaves another account active. Renewed or new alike.
  // A reorder that fails costs the lead, not the sign-in. It is tried once
  // more on a fresh read (the reorder refuses an order that misses an account
  // added or removed in between); failing again, the answer says the chat
  // stayed on the account that was active.
  let reorderWarning: string | undefined;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      const ids = (await readAccounts()).map((a) => a.id);
      await reorderAccounts([accountId, ...ids.filter((id) => id !== accountId)]);
      break;
    } catch (err) {
      console.warn("[configure] could not put the signed-in Claude account first:", err instanceof Error ? logSafe(err.message) : err);
      if (attempt === 2) {
        reorderWarning = "The Claude sign-in is saved, but the chat stayed on the account that was active before: the account list could not put it first. Move it to the top of the Anthropic accounts to use it for the chat.";
      }
    }
  }
  try {
    const { connectAnthropicForCoding } = await import("@/lib/coding-agent");
    await connectAnthropicForCoding();
  } catch (err) {
    console.warn("[configure] could not connect Anthropic for coding runs:", err instanceof Error ? logSafe(err.message) : err);
  }
  try {
    const reEnabled = await setProviderEnabled("anthropic", true);
    if (!reEnabled.ok) console.error(`[ai-models/configure] could not re-enable anthropic: ${reEnabled.kind}`);
  } catch (err) {
    console.error("[ai-models/configure] could not re-enable anthropic:", err instanceof Error ? logSafe(err.message) : err);
  }
  // The model the owner named, unless it is the provider's newest — the
  // default, which is not recorded as a pick (the same rule as the old save).
  const named = model;
  const automatic = !named || (followsNewestModel("anthropic") && (await readNewestModelId("anthropic").catch(() => null)) === named);
  let warning: string | undefined;
  const result = await putChatOnPool(async () => {
    await clearOpenAICompatProvider("anthropic");
    const res = named
      ? await setChatModel(new Request("http://localhost/setup-api/chat/model", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: `anthropic/${named}`, automatic }),
      }))
      : await setDefaultProvider(new Request("http://localhost/setup-api/providers/default", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider: "anthropic" }),
      }));
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    // chat/model answers a landed model whose gateway is still coming back as
    // a 502 WITH a warning (providers/default folds it the same way).
    const landed = res.ok || (res.status === 502 && typeof data.warning === "string" && data.warning !== "");
    if (landed) {
      if (typeof data.warning === "string" && data.warning) warning = data.warning;
      return { ok: true as const };
    }
    const error = data.kind === "provider_disabled"
      ? "Anthropic is switched off in Settings → AI. Switch it on first."
      : typeof data.error === "string" && data.error.trim() && data.error !== "provider_unconfigured"
        ? data.error
        : "The chat's model could not be set. See the box's log.";
    return { ok: false as const, error, status: res.status };
  });
  if (!result.ok) {
    // The account stays on the list for coding runs; the chat is where it was.
    return NextResponse.json({ error: result.error, code: result.code }, { status: result.status });
  }
  if (result.warning) warning = result.warning;
  // The swap this add recorded while the chat was elsewhere: the chat is on
  // the account now, which is that swap's outcome ("Last swap", TASK-3422).
  await noteChatJoinedSwap(accountId, signedAt).catch(() => {});
  // The reorder's word first: neither the model's nor its own is lost.
  const said = [reorderWarning, warning].filter(Boolean).join(" ");
  return NextResponse.json({ success: true, ...(said ? { warning: said } : {}) });
}

async function configureModel(request: Request, gateway: GatewayTracker): Promise<Response> {
  // Hoisted so the catch can classify the failure without re-parsing the body —
  // a local-model or wrong-edition failure must not be reported as a credential
  // problem (there is no credential to check).
  let requestProvider: string | undefined;
  let requestScope: ConfigureScope = "primary";
  // A ClawBox AI device login: its token is the one the portal has just
  // issued for it, so nobody typed it.
  let clawaiDeviceLogin = false;
  // The portal answered for this very token during the save (its plan lookup).
  let clawaiTokenConfirmed = false;
  try {
    let body: {
      provider?: string;
      apiKey?: string;
      authMode?: string;
      idToken?: string;
      refreshToken?: string;
      expiresIn?: number;
      projectId?: string;
      scope?: ConfigureScope;
      clawaiTier?: string;
      model?: string;
      oauthHandoff?: boolean;
      /**
       * Explicit "make this the model that answers", as distinct from "install
       * it and keep it available". Enabling a local model deliberately does NOT
       * take over from the provider the customer chose, so the Settings panel's
       * "Switch to Gemma 4" button had no way to actually switch — it ran the
       * same enable flow and silently left the harness where it was. This flag
       * is that missing intent; omitted, the promote policy is unchanged.
       */
      activate?: boolean;
    };
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
    }

    // Server-side OAuth token handoff: on the subscription handoff path the
    // browser posts no provider tokens — device-poll persisted them to a
    // server-only file. Read them here and splice them into the body so
    // everything downstream (validation + persistence) is unchanged. The file
    // is only consumed (unlinked) on the happy path, right before success, so a
    // transient failure downstream leaves it readable for a retry within its
    // 15-minute TTL rather than forcing a full re-auth.
    let pendingHandoffTokensPath: string | null = null;
    if (body.authMode === "subscription" && body.oauthHandoff) {
      let handoff: {
        provider?: string;
        access_token?: string;
        id_token?: string;
        refresh_token?: string;
        expires_in?: number;
        createdAt?: number;
      };
      let rawHandoff: string;
      try {
        rawHandoff = await fs.readFile(HANDOFF_TOKENS_PATH, "utf-8");
      } catch {
        return NextResponse.json(
          { error: "No pending OAuth tokens. Restart the sign-in flow." },
          { status: 400 },
        );
      }
      try {
        const parsed = JSON.parse(rawHandoff);
        if (!parsed || typeof parsed !== "object") throw new Error("not an object");
        handoff = parsed;
      } catch {
        // Content a retry cannot fix. Remove it rather than leave every later
        // attempt to fail on the same file until something else clears it.
        await fs.unlink(HANDOFF_TOKENS_PATH).catch(() => {});
        return NextResponse.json(
          { error: "No pending OAuth tokens. Restart the sign-in flow." },
          { status: 400 },
        );
      }
      // Age the file by its own timestamp, and only when that timestamp is one
      // we can actually compare: a missing, non-numeric, non-finite or future
      // `createdAt` yields no age, so the file cannot be shown to be inside the
      // TTL and is treated exactly like one past it. (A bare
      // `Date.now() - createdAt` comparison would pass for all of them — NaN
      // and a negative age each fail a `> TTL` test.)
      const createdAt = handoff.createdAt;
      const ageMs =
        typeof createdAt === "number" && Number.isFinite(createdAt)
          ? Date.now() - createdAt
          : null;
      // These routes write the file, and they write strings. A field of another
      // shape means the file is not one of ours to use, so it goes down the
      // same path rather than being spliced into the body for a later check to
      // reject — which would leave it on disk for every retry to trip over.
      // Trimmed, because the token is trimmed before it is used: a blank string
      // is as unusable as a missing one, and would otherwise be refused further
      // down with the file still on disk.
      const wellFormed =
        typeof handoff.access_token === "string" &&
        handoff.access_token.trim().length > 0 &&
        (handoff.provider === undefined || typeof handoff.provider === "string");
      if (
        !wellFormed ||
        ageMs === null ||
        ageMs < 0 ||
        ageMs > HANDOFF_TTL_MS
      ) {
        // Stale/invalid credential material — consume it so it can't linger.
        await fs.unlink(HANDOFF_TOKENS_PATH).catch(() => {});
        return NextResponse.json(
          { error: "OAuth tokens missing or expired. Restart the sign-in flow." },
          { status: 400 },
        );
      }
      // Trust the provider recorded alongside the tokens over the request body:
      // the tokens were minted for that provider, so binding them to a
      // different profile (from a mismatched body) would be wrong.
      if (handoff.provider) body.provider = handoff.provider;
      body.apiKey = handoff.access_token;
      body.idToken = handoff.id_token;
      body.refreshToken = handoff.refresh_token;
      body.expiresIn = handoff.expires_in;
      pendingHandoffTokensPath = HANDOFF_TOKENS_PATH;
    }

    const { provider, apiKey, authMode = "token", idToken, refreshToken, expiresIn, projectId, scope = "primary", model: bodyModel } = body;
    // The local-only AI lock (TASK-2501), asked again on the provider that will
    // actually be written: an OAuth handoff replaces `body.provider` above with
    // the one its tokens were minted for, after `configureNow` judged the body
    // as it arrived. Before any write; the handoff file is left for a retry.
    if (!isOnDeviceProviderId(provider) && (await isCloudAiLocked())) {
      return cloudAiLockedResponse(CONFIGURE_LOCKED_MESSAGE);
    }
    // The storage mode is the documented client contract (api-key vs OAuth
    // bundle) — but only these four spellings exist ("local" is what the
    // Ollama hook and the llama.cpp installer send; the route treats it as
    // key mode), and everything below branches on the value, so an unknown
    // one is refused before any write (CodeQL js/user-controlled-bypass
    // wants the guard value constrained).
    if (authMode !== "token" && authMode !== "api_key" && authMode !== "subscription" && authMode !== "local") {
      return NextResponse.json({ error: "Unsupported authMode" }, { status: 400 });
    }
    requestProvider = provider;
    requestScope = scope;
    // A Claude sign-in for the chat on a box whose chat runs on OpenClaw goes
    // into the box's Anthropic account list (TASK-3422): see the function.
    // Hermes holds its own Claude sign-in, so a box on Hermes is not routed here.
    if (
      provider === "anthropic"
      && authMode === "subscription"
      && pendingHandoffTokensPath
      && scope === "primary"
      && !openclawIsAbsent()
      && (await getActiveHarness().catch(() => null)) === "openclaw"
    ) {
      // Never the old save in its place: that would be a second holder of the
      // refresh token. Nothing is stored or moved, the handoff stays.
      if (!personRequests.has(request)) {
        return NextResponse.json(
          { error: "Changing the Anthropic accounts needs a signed-in browser session.", code: "owner_only" },
          { status: 403 },
        );
      }
      return await signChatInThroughAccountList(typeof bodyModel === "string" ? bodyModel.trim() : "", typeof apiKey === "string" ? apiKey.trim() : "");
    }
    // `clawaiTier` arrives in the plan picker's vocabulary — from the panel's
    // save and from `clawai/poll` forwarding the session's tier — where Free is
    // a plan the device runs on "flash", as `uiTierToDeviceTier` and both Hermes
    // paths already map it. Read as "no pick", Free let the badge a previous
    // account left behind choose the model, Max's included.
    const requestedClawboxAiTier = body.clawaiTier === "free"
      ? uiTierToDeviceTier("free")
      : normalizeClawboxAiTier(body.clawaiTier);
    const normalizedApiKey = typeof apiKey === "string" ? apiKey.trim() : "";
    // Normalized once, like the key above: this handler reads the `model`
    // field in four branches, and inlining the same ternary in each let the
    // copies drift.
    const normalizedModel = typeof bodyModel === "string" ? bodyModel.trim() : "";
    const isOllama = provider === "ollama";
    const isLlamaCpp = provider === "llamacpp";
    const isClawAI = provider === "clawai";
    const isOpenRouter = provider === "openrouter";
    const isGoogle = provider === "google";
    const isAnthropic = provider === "anthropic";
    // The xAI SIGN-IN carries no credential in the request at all: the core's
    // xai plugin stored it during `openclaw models auth login`, driven by
    // `/setup-api/ai-models/xai-login`. This save is the second half — the
    // primary and everything after the credential write — and it proves the
    // sign-in is in the store before it writes anything (step 1).
    const isXaiSignIn = provider === "xai" && authMode === "subscription";
    // The ClawBox AI DEVICE LOGIN arrives as `authMode: "subscription"` too
    // (`clawai/poll`), but what it hands over is the portal's API token — the
    // credential the ClawBox AI token lane pastes. So it is stored the way that
    // lane stores it, through `models auth paste-api-key`, which writes the auth
    // store of the RUNNING gateway and asks it to reload. It used to take the
    // OAuth lane instead: an OAuth bundle in the legacy file, `doctor --fix`
    // with the gateway STOPPED to import it, and the restart after — a minute
    // or two of dead chat, for a profile the paste in `configureClawboxAi`
    // replaced with the API key a few steps later anyway.
    const isClawaiDeviceLogin = isClawAI && authMode === "subscription";
    // With its token in hand: a subscription save with no key reuses the stored one.
    clawaiDeviceLogin = isClawaiDeviceLogin && Boolean(normalizedApiKey);
    const isLocalScope = scope === "local";
    if (!provider || (!normalizedApiKey && !isOllama && !isLlamaCpp && !isClawAI && !isXaiSignIn)) {
      return NextResponse.json(
        { error: "Provider is required; API key required for non-local providers" },
        { status: 400 }
      );
    }
    // An external AI engine holds the Local AI slot (TASK-2376). Turning the
    // on-device model on beside it would hand the chat back to a runtime the
    // proxy refuses to start; the engine's own Remove is the way back.
    if ((isOllama || isLlamaCpp) && await externalEngineSelected()) {
      return NextResponse.json(
        {
          error: "An external AI engine is selected as Local AI. Remove it in Settings → AI → AI on this box → AI on another computer of yours before turning on the on-device model.",
          code: "external_engine_selected",
        },
        { status: 409 },
      );
    }
    // A `claw_…` key authenticates to the ClawBox AI proxy and to nothing else.
    // Stored as another provider's api_key profile it becomes that provider's
    // credential and 401s on every turn: measured on a box, `openai:default`
    // held one and turns on `openai/gpt-5.5` came back from api.openai.com with
    // `Incorrect API key provided: claw_***`. Worse, an eligible api_key profile
    // is a candidate ahead of nothing — it is tried, spends the request, and the
    // gateway then falls back to another model — so the owner sees a provider
    // that saved cleanly and answers as something else. Refuse the save rather
    // than store a credential that cannot work. The prefix is a build-time
    // constant and the message echoes no user input.
    //
    // This is about the AUTH PROFILE only. The image setup used to put the same
    // token on `models.providers.openai.apiKey`; it no longer does, and no
    // longer may — see `CLAWBOX_AI_IMAGE_PROVIDER` in
    // src/lib/clawbox-ai-models.ts for what an apiKey there does to a ChatGPT
    // sign-in on the pinned core.
    // Not the local providers: for ollama / llamacpp this field carries a MODEL
    // ID, not a credential (see the branch below), so a model whose name began
    // with the prefix would be refused as if it were a key.
    if (!isClawAI && !isOllama && !isLlamaCpp && normalizedApiKey.startsWith(CLAWBOX_AI_TOKEN_PREFIX)) {
      return NextResponse.json(
        { error: "That is a ClawBox AI key. Select ClawBox AI as the provider, or paste this provider's own key." },
        { status: 400 }
      );
    }
    if (isLocalScope && !isOllama && !isLlamaCpp) {
      return NextResponse.json(
        { error: "Local AI scope is only supported for Ollama and llama.cpp" },
        { status: 400 }
      );
    }

    // `Object.hasOwn` rather than a bare index: `provider` is the caller's
    // string, and a plain object answers for every name on Object.prototype
    // too — `PROVIDERS["toString"]` is a truthy function, so the guard below
    // never fired and the handler carried on with a config that spreads to
    // `{}`. Same rule as the KV route's RESERVED_KEYS and the apps/settings
    // writer table.
    const baseConfig = Object.hasOwn(PROVIDERS, provider) ? PROVIDERS[provider] : undefined;
    if (!baseConfig) {
      return NextResponse.json(
        { error: `Unknown provider: ${provider}` },
        { status: 400 }
      );
    }

    // For subscription (OAuth) providers, use the subscription-specific config
    const config = (authMode === "subscription" && baseConfig.subscriptionOverride)
      ? { ...baseConfig, ...baseConfig.subscriptionOverride }
      : { ...baseConfig };
    // Don't fail open on a config read error for ClawBox AI: previousClawaiToken
    // would silently become "" and the account-switch unpair guard below would
    // be skipped, potentially leaving ClawKeep paired to the previous account.
    // For other providers a missing config is harmless, so keep the soft default.
    let configStore: Awaited<ReturnType<typeof getAll>>;
    try {
      configStore = await getAll();
    } catch {
      if (isClawAI) {
        return NextResponse.json(
          { error: "Failed to read existing ClawBox AI configuration. Please retry." },
          { status: 503 },
        );
      }
      configStore = {} as Awaited<ReturnType<typeof getAll>>;
    }
    // Capture the previously-stored ClawBox AI token *before* it gets
    // overwritten below, so the isClawAI block can detect an account switch
    // (token change) and unpair ClawKeep.
    const previousClawaiToken =
      typeof configStore[CLAWBOX_AI_TOKEN_CONFIG_KEY] === "string"
        ? (configStore[CLAWBOX_AI_TOKEN_CONFIG_KEY] as string)
        : "";
    const clawboxAiToken = isClawAI
      ? await getConfiguredClawboxAiToken(normalizedApiKey)
      : "";
    if (isClawAI && !clawboxAiToken) {
      return NextResponse.json(
        { error: "ClawBox AI token is required" },
        { status: 400 },
      );
    }
    // A local provider borrows the `apiKey` slot to carry its MODEL id — there
    // is no key for a service on this box. On the OAuth-handoff path, though,
    // that same slot is filled from a token file on disk a few lines above,
    // and the recorded provider only overwrites `body.provider` when it is
    // present. A handoff whose provider field is missing, against a body that
    // says `ollama`, would therefore make an access token the model id — and
    // send it to the local model server in a request body. A local provider
    // never has a handoff, so the slot is simply not read when one was
    // consumed; `model` still names the model. (Found by CodeQL
    // js/file-access-to-http, which was right about the flow.)
    const localModelSlot = pendingHandoffTokensPath ? "" : normalizedApiKey;
    const llamaCppContextWindow = getLlamaCppContextWindow();
    const llamaCppMaxTokens = getLlamaCppMaxTokens();
    const ocProvider = config.profileKey.split(":")[0];
    // The ChatGPT subscription shares `ocProvider === "openai"` with the API
    // key; the auth mode is what tells the two apart from here on.
    const isChatgptSubscription = authMode === "subscription" && ocProvider === CHATGPT_PROVIDER;

    // `models.mode` as it was BEFORE this save. Six branches below write it —
    // the ClawBox AI pass, the two local-model passes, the cloud-transport
    // paths — and under `replace` the core skips the authenticated catalogue
    // for EVERY provider, so a flip changes what the gateway will route far
    // beyond the provider being saved. Captured once here and compared once at
    // step 8d rather than threaded through each branch, so a branch added
    // later cannot forget it (TASK-668).
    const modelsModeBefore = await readModelsMode();

    // openclaw.json and the running gateway's view of it, BEFORE this save
    // writes anything — what step 9 compares against to decide whether the
    // gateway can apply the save while it keeps serving, or has to restart for
    // it (TASK-1535). Taken here for the same reason `modelsModeBefore` is: one
    // snapshot, compared once, so a branch added later cannot forget it. Not on
    // the Hermes-only edition, which has neither the file nor the gateway and
    // never reaches step 9.
    const configBeforeSave: OpenClawConfig | null = openclawIsAbsent()
      ? null
      : await Promise.resolve()
        .then(() => readOpenClawConfig())
        .catch(() => ({} as OpenClawConfig));
    const gatewayBaseline = openclawIsAbsent() ? null : await readGatewayConfigBaseline();

    // BEFORE anything is written, and before this request has put anything of
    // its own in the store — a refusal is not a failure and must not leave a
    // trail, and by the time the save reaches the paste it has unpaired
    // ClawKeep on an account switch, enabled provider plugins and written the
    // profile metadata. The throw is mapped to a 409 by this handler's own
    // catch.
    //
    // Skipped where no sign-in lane exists: the two local providers have none,
    // OpenRouter is deliberately absent from OAUTH_PROVIDERS (see the
    // openrouter branch below — every save that reaches it is key-based), and
    // the ClawBox AI profile is written by this route alone. It is one CLI cold
    // start, and this is the wizard's critical path.
    //
    // xAI is skipped too, and NOT because it has no sign-in: ClawBox offers
    // one (the panel's Subscription tab, through `/setup-api/ai-models/xai-
    // login`), and it lives at the same `xai:default` id this paste writes.
    // Picking the API Key tab and saving IS the owner switching from that
    // sign-in to a key — the panel says so on that tab when the box is signed
    // in — so refusing it here would leave the switch with no way to happen
    // from the UI. The paste replaces the row, exactly as `--force` on the
    // sign-in replaces a key in the other direction. Anthropic keeps the guard:
    // there the sign-in and the key are offered side by side and the refusal
    // is the only thing between a stray paste and a lost subscription.
    //
    // And skipped for a paste that would change nothing (TASK-1535): the row at
    // the id is then already this very key — no sign-in — and the paste is left
    // out below, so there is nothing for the guard to protect and no reason to
    // pay its CLI start. Nothing between here and the paste writes the store.
    if (
      authMode !== "subscription"
      && !isOllama && !isLlamaCpp && !isClawAI && !isOpenRouter && provider !== "xai"
      && !pasteWouldChangeNothing(configBeforeSave, ocProvider, config.profileKey, normalizedApiKey)
    ) {
      await assertNoSignInAt(config.profileKey);
    }

    // Codex (OpenAI subscription) authenticates with a JWT id_token, and the
    // gateway synthesizes ~/.codex/auth.json from `id` (falling back to
    // `access`). If neither is JWT-shaped, that synthesis produces an invalid
    // id_token and every request fails with "invalid ID token format" — reject
    // the save here so the failure surfaces at config time, not in the chat.
    const normalizedIdToken = typeof idToken === "string" ? idToken.trim() : "";
    const isJwtLike = (value: string) => value.split(".").length === 3;
    if (isChatgptSubscription && !isJwtLike(normalizedIdToken || normalizedApiKey)) {
      return NextResponse.json(
        {
          error:
            "OpenAI subscription OAuth did not return a valid JWT credential. Please restart the authorization flow.",
        },
        { status: 502 },
      );
    }

    // A fresh device promotes its first local model automatically; an existing
    // device only promotes when the user explicitly asked to switch to it.
    // A device that was ON the local model when it was switched off promotes it
    // again, so off -> on round-trips instead of leaving the box on nothing:
    // `local_ai_was_default` is the flag POST /setup-api/local-ai leaves behind
    // when it clears a `model.provider` that pointed at the local model.
    const localWasDefaultBeforeDisable = isLocalScope && configStore.local_ai_was_default === true;
    /**
     * Forget that the local model used to be the default, because the owner has
     * now chosen a cloud provider on purpose and re-enabling local later must
     * not evict that choice.
     *
     * Called where the cloud save LANDS, not here. It used to run the moment
     * the request was parsed, so a save the route went on to REFUSE — an
     * off-surface Claude or ChatGPT id, a Hermes provider that needs its own
     * panel — still changed how a later local re-enable behaves. A rejection
     * that has already had a side effect is not a rejection: the same rule the
     * subscription-surface guards below are placed to obey.
     *
     * Reading `configStore`, the snapshot taken at the top of the request, so
     * it stays the same question it was then; `shouldPromoteLocalToPrimary`
     * below reads that snapshot too and is unaffected by when this runs.
     */
    const forgetLocalWasDefault = async () => {
      if (isLocalScope || configStore.local_ai_was_default !== true) return;
      await setMany({ local_ai_was_default: undefined });
    };
    const shouldPromoteLocalToPrimary =
      isLocalScope && (!configStore.ai_model_configured || body.activate === true || localWasDefaultBeforeDisable);

    // Bring the runtime up BEFORE anything is registered. Registering a model
    // whose service is down produces exactly the device this task exists to fix:
    // Settings says "configured", the picker offers the model, and the first
    // message 502s. For Ollama that also ENABLES the unit, so the choice
    // survives a reboot — an unprivileged `systemctl start` had been failing
    // silently, which is why toggling Local AI off and on left ollama.service
    // dead (TASK-446).
    if (isLocalScope && (isOllama || isLlamaCpp)) {
      try {
        await activateLocalAiProvider(isOllama ? "ollama" : "llamacpp");
      } catch (err) {
        console.error("[AI Config] Local AI runtime did not come up:", err instanceof Error ? logSafe(err.message) : err);
        if (isOllama) {
          return NextResponse.json(
            {
              error: "Could not start the on-device model service, so Local AI was not switched on.",
              code: "local_ai_runtime_unavailable",
            },
            { status: 503 },
          );
        }
        // llama.cpp keeps the behaviour it always had: the proxy provisions and
        // wakes it on the first request, so a failed pre-wake is a slower first
        // message, not a failed save.
      }
    }
    // Resolve the ClawBox AI tier once and reuse it for both the primary
    // model selection (below) and the config-store write (further down).
    // Inlining the same `?? storedTier ?? DEFAULT_TIER` chain in two
    // places previously let the two sites drift on a half-applied edit;
    // a single source of truth keeps them in lockstep.
    //
    // `requestedClawboxAiTier` is the wizard's plan PICKER, and during a first
    // pairing that is whatever the card defaulted to before anyone had an
    // account to look at — "flash" (Free or Pro). Trusting it wrote the €9 model
    // onto boxes paired with a €49 Max token, with no way to reach the Max model
    // id afterwards: the picker had already been consulted and the account
    // never was (TASK-481). We hold the token and the portal will answer
    // truthfully, so ask it, exactly as the Codex branch below asks ChatGPT
    // for entitlement and for the same reason.
    //
    // Only a definitive PAID answer overrides the picker. `unreachable`
    // (offline, timeout, 401/403 — deliberately ambiguous, see fetchPortalTier)
    // and a Free/unrecognised verdict both leave the existing chain alone, so
    // a portal outage can never downgrade a paying box mid-setup. The portal's
    // own `deviceTier` stamp is honoured inside mapPortalTier, which is what
    // keeps "Max subscriber who deliberately runs Flash on this device"
    // working rather than being force-promoted here.
    let portalConfirmedTier: ClawboxAiTier | null = null;
    // The PLAN this same lookup answered, or ABSENT for "it did not answer" —
    // a third state the badge does not need and the plan does, because a
    // RECORDED plan is what both boot scripts read as having been told, and one
    // of them deletes a working cloud voice over it (TASK-744).
    //
    // WHY HERE AS WELL AS IN `/setup-api/ai-models/status`: that route is the
    // 30-second poll, and every caller of it is a BROWSER — the wizard step,
    // the Settings panel, the login hook. Nothing on the box asks it on its
    // own. A customer who pairs and closes the tab would never have a plan on
    // record, both scripts would fall back to the device badge for good, and
    // that IS the state this card is about. This route holds a portal answer
    // for the credential it is writing, at the moment it writes it.
    let portalPlan: ClawaiPortalPlan | undefined;
    let clawaiTokenRejected = false;
    if (isClawAI && clawboxAiToken) {
      try {
        const lookup = await fetchPortalTier(clawboxAiToken);
        // On ANY portal answer, including the Free one that leaves `tier` null:
        // "this account pays for nothing" is an answer, and it is the one that
        // has to retire a previous account's Max plan rather than leave it
        // standing over the token this save is writing — and the one that lets
        // a CANCELLED subscription's cloud voice be withdrawn at all.
        // `planVerdict`, not `planTier`: that one answers `null` to a
        // genuinely unpaid account, to an absent `tier` and to a plan word this
        // build has never seen alike, and only the first of the three is a
        // downgrade something may later be deleted over.
        if (lookup.source === "portal") {
          portalPlan = { verdict: lookup.planVerdict };
          clawaiTokenConfirmed = true;
        }
        if (lookup.source === "portal" && lookup.tier) {
          portalConfirmedTier = lookup.tier;
          if (requestedClawboxAiTier && requestedClawboxAiTier !== lookup.tier) {
            console.log(
              `[configure] ClawBox AI plan picker said "${requestedClawboxAiTier}", portal says "${lookup.tier}" — using the account`,
            );
          }
        }
        if (lookup.source === "unreachable" && lookup.rejected) {
          clawaiTokenRejected = true;
        }
      } catch (err) {
        // Never let a tier probe break pairing; fall through to the picker.
        console.warn("[configure] ClawBox AI portal tier probe failed:", err);
      }
    }
    // The portal itself refused this credential (revoked / invalid). Writing it
    // again and restarting the gateway only parks the wizard on "warming up"
    // over a token that can never work (TASK-1601). Drop ONLY the stored
    // ClawBox AI credential — every other provider is left as it is — and tell
    // the client to pair again, before anything is written.
    if (clawaiTokenRejected) {
      if (previousClawaiToken && previousClawaiToken === clawboxAiToken) {
        try {
          // Read again under the lock: a token saved while this request waited
          // for it is not the one the portal refused.
          await withProviderChangeLock(async () => {
            if ((await getAll())[CLAWBOX_AI_TOKEN_CONFIG_KEY] === clawboxAiToken) {
              await setConfigKey(CLAWBOX_AI_TOKEN_CONFIG_KEY, undefined);
            }
          });
        } catch (err) {
          console.warn("[configure] Could not clear the rejected ClawBox AI token:", err);
        }
      }
      return NextResponse.json(
        {
          error: "This ClawBox AI sign-in is no longer valid. Sign in to ClawBox AI again to link this device.",
          code: "clawai_token_rejected",
        },
        { status: 401 },
      );
    }
  const resolvedClawboxTier: ClawboxAiTier | null = isClawAI
      ? (portalConfirmedTier
          ?? requestedClawboxAiTier
          ?? normalizeClawboxAiTier(configStore[CLAWBOX_AI_TIER_CONFIG_KEY])
          ?? CLAWBOX_AI_DEFAULT_TIER)
      : null;
    // Set by the branch below in which the OWNER named a model, rather than one
    // that filled a default in for them. Written to the store after the save
    // succeeds, beside the other facts about what was configured.
    let explicitPickToRecord: string | null = null;
    // True when the ClawBox AI branch kept the owner's own model instead of the
    // one the badge implies. Reported in the answer so the plan card can say the
    // plan moved and the model deliberately did not, rather than returning 200
    // over a screen where nothing appears to have happened.
    let explicitPickKept = false;
    // The picks map minus the ClawBox AI entry, when this save links a DIFFERENT
    // ClawBox AI account. Written in the same batch as the new token below.
    let clawaiPicksToStore: Record<string, string> | null = null;
    // A provider whose earlier pick this save drops: the owner saved the
    // newest-model default (see `followsNewestModel` below).
    let providerPickToForget: string | null = null;

    // For Ollama the front-end supplies the model name (e.g. "llama3.2:3b")
    // via the `apiKey` field — there is no real API key for a local provider.
    if (isOllama) {
      // `model` is honoured too: every cloud provider sends its pick there, so
      // an API caller who wrote { model: "qwen2.5:3b" } used to have the field
      // silently ignored and llama3.2:3b saved in its place — a "success" that
      // configured a model this box does not have.
      const modelName = bareLocalModelId("ollama", localModelSlot)
        || bareLocalModelId("ollama", normalizedModel)
        || "llama3.2:3b";

      // Ask Ollama about the id BEFORE anything is written. Both refusals below
      // used to be discovered by the customer one dead chat turn at a time: an
      // id that names nothing on this machine, and — on Hermes — a model whose
      // window is under the agent's floor (qwen2.5:3b reports 32K against
      // Hermes' 64K minimum, so every turn 502s while Settings says
      // "configured", and no config override can widen a model's trained
      // window). An unreachable Ollama keeps the old behaviour and saves: on
      // the local-scope path the service was already started (and 503'd above
      // when it could not be), so a dead probe here is the primary-scope case
      // where the runtime starts Ollama on demand — "we could not ask" must
      // not brick that flow.
      const probe = await probeOllamaModel(modelName);
      // The id came off the wire and both messages below quote it back. Bound
      // and strip it the same way anything request-derived is bounded before it
      // reaches a log line — an unbounded echo is a response the caller sized.
      const quotedModel = logSafe(modelName, 120);
      if (probe.status === "not-installed") {
        return NextResponse.json(
          { error: `Ollama does not have "${quotedModel}" on this device. Pull the model first, then save it.` },
          { status: 400 },
        );
      }
      if (
        probe.status === "ok"
        && probe.contextLength !== null
        && probe.contextLength < HERMES_MINIMUM_CONTEXT_TOKENS
        && (await getActiveHarness()) === "hermes"
      ) {
        return NextResponse.json(
          {
            error:
              `"${quotedModel}" offers a ${probe.contextLength.toLocaleString("en-US")}-token context window; `
              + `the assistant needs at least ${HERMES_MINIMUM_CONTEXT_TOKENS.toLocaleString("en-US")}. `
              + "Pick a larger model.",
          },
          { status: 400 },
        );
      }
      config.defaultModel = `ollama/${modelName}`;
    } else if (isLlamaCpp) {
      // Same two slots as the Ollama branch above, for the same reason, and the
      // same bare id: see `bareLocalModelId` for what a second prefix did.
      const modelName = bareLocalModelId("llamacpp", localModelSlot)
        || bareLocalModelId("llamacpp", normalizedModel)
        || getDefaultLlamaCppModel();
      config.defaultModel = `llamacpp/${modelName}`;
    } else if (isClawAI && resolvedClawboxTier) {
      // The badge fills in a DEFAULT, and a default never overwrites a choice
      // (TASK-713). A re-pair arrives here carrying `clawaiTier` exactly like a
      // plan-card press does — `clawai/poll` sends the session's tier — so the
      // request cannot say which this is. What settles it is whether the owner
      // has ever picked a ClawBox AI model, which is what the marker records.
      //
      // A pick belongs to the ACCOUNT that made it. On a token change — the same
      // signal that unpairs ClawKeep at step 8 — it is not read, so the previous
      // owner's Max choice is not imposed on a Pro plan the new one is paying
      // for; and it is CLEARED in the same `setMany` that stores the new token,
      // so the two cannot come apart. A separate delete could fail on its own
      // and leave account A's pick beside account B's token, waiting for the
      // next re-pair to apply it.
      const clawaiAccountChanged = Boolean(
        previousClawaiToken && clawboxAiToken && previousClawaiToken !== clawboxAiToken,
      );
      const storedPicks = explicitPicksFrom(configStore[EXPLICIT_MODEL_PICKS_KEY]);
      // On any account change, not only when this snapshot holds a pick: one
      // recorded while the save waits for the provider-change lock is the
      // previous account's too (`picksUpdate` drops it from the current map).
      if (clawaiAccountChanged) {
        delete storedPicks.clawai;
        clawaiPicksToStore = storedPicks;
      }
      const clawaiDecision = decideClawboxAiModelId({
        picks: clawaiAccountChanged ? {} : storedPicks,
        // Every plan runs the one model: the badge no longer picks one.
        tierModelId: CLAWBOX_AI_FLASH_MODEL_ID,
      });
      explicitPickKept = clawaiDecision.explicit;
      if (clawaiDecision.explicit) {
        console.log(
          `[configure] ClawBox AI: keeping the owner's own model ${clawaiDecision.modelId}`
          + ` over the ${resolvedClawboxTier} badge default`,
        );
      }
      config.defaultModel = `${CLAWBOX_AI_PROVIDER}/${clawaiDecision.modelId}`;
    } else if (isChatgptSubscription && !normalizedModel) {
      // ChatGPT sign-in with no explicit pick. The hardcoded default is
      // gpt-5.5, so a Pro account used to land a generation behind and had
      // to know to change it. We can't read entitlement from a catalog — the
      // plugin's list is static and identical for every account — so ask the
      // account directly, newest first.
      //
      // Safety: resolveEntitledCodexModel only returns a model on a positive
      // answer. Gated, ambiguous, rate-limited, offline — all leave us on
      // gpt-5.5, which every tier can use. Defaulting a non-entitled account
      // onto a gpt-5.6 model would be far worse than being conservative: the
      // upstream 400 is a surface error with no failover, so every turn fails.
      // The FLOOR first, asked of the same surface that judges the result 90
      // lines below (`offSurfaceCodexModelMessage`). `CHATGPT_DEFAULT_MODEL_ID`
      // is a constant, and the day a core retires gpt-5.5 from the ChatGPT
      // route a sign-in would 400 on its own default with no other door — see
      // `chatgptDefaultModelId`. It answers gpt-5.5 on every core measured so
      // far, so this is a no-op today and a floor that cannot be refused
      // tomorrow.
      config.defaultModel = chatgptModelRef(chatgptDefaultModelId());
      try {
        const entitled = await resolveEntitledCodexModel({
          accessToken: normalizedApiKey,
          // The surface's own rows above the floor, newest first, instead of a
          // second hand-kept list: on the pinned core that IS
          // `CODEX_MODEL_PREFERENCE`, and on a core that adds a model the probe
          // can now reach it — without one, a fresh sign-in would keep landing
          // on gpt-5.5 while the picker offered something newer.
          candidates: chatgptUpgradeCandidates(),
          onDiagnostic: (message) => console.log(`[configure] ${message}`),
        });
        if (entitled) {
          config.defaultModel = chatgptModelRef(entitled);
        }
      } catch (err) {
        // Never let model selection break sign-in.
        console.warn("[configure] codex entitlement probe failed:", err);
      }
    } else if (!normalizedModel && followsNewestModel(ocProvider)) {
      // No model named, on a provider whose default follows its newest model
      // (src/lib/provider-newest-model.ts): the newest this box has enumerated
      // and this account has not been refused on, rather than the cold-start
      // constant `PROVIDERS` carries — that one stays as the answer when there
      // is no enumeration to read yet.
      const newest = await readNewestModelId(ocProvider).catch(() => null);
      if (newest) config.defaultModel = `${ocProvider}/${newest}`;
    } else if (normalizedModel) {
      // User picked a specific model in the wizard (curated list or
      // custom ID). Validate shape to stop empty strings / obvious typos
      // from silently saving a broken primary. We don't check against
      // the curated list — users can type newer model IDs we haven't
      // added yet.
      //
      // Both OpenAI auth modes write `openai/<id>`; which catalogue applies
      // is the subscription surface's business (offSurfaceCodexModelMessage
      // below), not the namespace's. `config.defaultModel` already carries
      // the provider the override chose, so derive the target from it.
      const requestedModel = normalizedModel;
      const targetProvider = config.defaultModel.split("/", 1)[0];
      const supportedProviders = new Set([
        "openrouter",
        "anthropic",
        "openai",
        "google",
        "xai",
      ]);
      if (supportedProviders.has(targetProvider)) {
        if (!isValidModelId(targetProvider, requestedModel)) {
          const providerLabel = targetProvider === "openrouter" ? "OpenRouter" : targetProvider;
          return NextResponse.json(
            { error: `Invalid ${providerLabel} model ID: ${requestedModel}` },
            { status: 400 },
          );
        }
        config.defaultModel = `${targetProvider}/${requestedModel}`;
        // The owner named this model. Remembered for the same reason the chat
        // picker's pick is (TASK-713): a default may fill a gap, never
        // overwrite a choice — and the marker holds the LAST choice, whichever
        // provider it was about.
        explicitPickToRecord = config.defaultModel;
        // Except the default itself, for a provider whose default follows its
        // newest model. The wizard and Settings ALWAYS send a model — the
        // picker's preselection, which is the catalogue's default — so a save
        // that left it alone is indistinguishable from a choice on the wire.
        // Recorded, it would pin the box to today's newest and the box would
        // never follow the next one (src/lib/provider-follow-newest.ts). So the
        // newest is read as "the default", and the provider's earlier pick is
        // dropped in the same batch: the owner has just gone back to it.
        if (followsNewestModel(targetProvider)) {
          const newest = await readNewestModelId(targetProvider).catch(() => null);
          if (newest && newest === requestedModel) {
            explicitPickToRecord = null;
            providerPickToForget = targetProvider;
          }
        }
      }
    }

    // ── Hermes edition: no openclaw binary exists here ──────────────────────
    // Everything below configures OpenClaw — it writes ~/.openclaw, runs
    // `openclaw config set …`, and has the gateway apply it. On the Hermes SKU there
    // is no openclaw binary, so the API-key path used to fail with `spawn
    // openclaw ENOENT` and then blame the user's credentials, while the local
    // (Gemma) switch failed the same way. Route to Hermes' own config store
    // instead — the same one the OAuth/token path already writes.
    if (openclawIsAbsent()) {
      try {
        if (isLocalScope && (isLlamaCpp || isOllama)) {
          // On-device model (Gemma via llama.cpp, or Ollama): persist the same
          // config-store keys the OpenClaw path would, then register it with
          // Hermes as an available provider (activating it only on a fresh
          // device, matching shouldPromoteLocalToPrimary). No gateway restart.
          await setMany({
            local_ai_configured: true,
            local_ai_provider: ocProvider,
            local_ai_model: config.defaultModel,
            local_ai_configured_at: new Date().toISOString(),
            // Consumed by shouldPromoteLocalToPrimary above; leaving it set
            // would re-promote the local model on every later save.
            local_ai_was_default: undefined,
          });
          await applyLocalAiToHermes({
            provider: ocProvider as "llamacpp" | "ollama",
            // Hermes wants the bare model id, not the `llamacpp/…` qualified form.
            model: config.defaultModel.replace(/^(?:llamacpp|ollama)\//, ""),
            makeDefault: shouldPromoteLocalToPrimary,
          });
          return NextResponse.json({ success: true });
        }
        if (isClawAI) {
          // No harness-fault clear here, deliberately: on this SKU the apply
          // below is what WRITES the credential, so it is the only place that
          // knows the write landed, and it clears the fault itself the moment
          // it does — inside its own before/after readiness pair, which is
          // where the clear has to happen for the MCP refresh to notice. A
          // clear here would fire even when the apply throws, taking the
          // refusal away over a save that never happened. See
          // `applyClawaiToHermes`; the OpenClaw/dual branch further down keeps
          // its own clear because there the ROUTE writes the credential and
          // the apply may never be called at all.
          const applied = await applyClawaiToHermes(
            clawboxAiToken,
            resolvedClawboxTier ?? CLAWBOX_AI_DEFAULT_TIER,
            // The apply writes the store on this SKU, so the plan travels with
            // the badge from there. (The two batches below also carry it on any
            // save that reaches them — the same value, harmlessly.)
            { portalPlan },
          );
          await forgetLocalWasDefault();
          // Reported from the apply's OWN decision rather than the one taken
          // above for the OpenClaw shape: on this SKU that helper is what reads
          // the store and writes the model, so its answer is the one that
          // happened. Same field as the OpenClaw branch, so the plan card does
          // not have to know which edition it is on.
          return NextResponse.json({
            success: true,
            ...(applied.explicitPickKept
              ? { explicitPickKept: true, model: applied.model }
              : {}),
          });
        }
        if (authMode !== "subscription" && normalizedApiKey) {
          // Cloud API-key providers Hermes supports (anthropic, google→gemini,
          // openrouter). The credential lands in Hermes' own store and the
          // provider is activated through Hermes' catalog.
          const result = await applyCloudProviderKeyToHermes({
            openclawProvider: provider,
            apiKey: normalizedApiKey,
          });
          if (result.activated) {
            await forgetLocalWasDefault();
            return NextResponse.json({ success: true });
          }
          // 409, not success: the key is stored but no model is picked, so this
          // save has not chosen a provider yet and must not evict the local
          // model's claim on the primary slot.
          return NextResponse.json(
            { error: "Key saved. Open the Hermes provider panel to pick a model for it." },
            { status: 409 },
          );
        }
        // OAuth / subscription providers (and OpenAI, which is OAuth-only on
        // Hermes) sign in through the Hermes provider panel, not this route.
        return NextResponse.json(
          { error: "This provider is set up through the Hermes provider panel on this edition." },
          { status: 400 },
        );
      } catch (err) {
        if (
          err instanceof HermesCloudApplyError
          || err instanceof HermesLocalApplyError
          || err instanceof ClawaiApplyError
        ) {
          // Safe to echo because each of these classes now CLEANS its message
          // before constructing itself — `safeHermesFailureMessage` for a
          // `hermes` stream, `sanitizeErrorMessage` for an fs error — and falls
          // back to a fixed sentence when nothing survives.
          //
          // The comment here used to read "Author-controlled, non-credential
          // message — safe to echo", and it was false for all three: every one
          // of them was built from a raw `hermes` stderr or a raw Node fs
          // error, and this line published it to the save banner. The claim is
          // now an invariant the throw sites keep rather than an assumption
          // this one makes.
          return NextResponse.json({ error: err.message }, { status: 502 });
        }
        throw err; // unexpected — fall to the outer catch, which classifies it
      }
    }

    // ── The subscription surfaces ───────────────────────────────────────────
    // This route is the SECOND write path to `agents.defaults.model.primary`;
    // /setup-api/chat/model is the first, and the guards there exist "for ids
    // that arrive some other way". This is that other way. The shape check
    // above deliberately does not consult the curated list ("users can type
    // newer model IDs we haven't added yet"), and the wizard's picker exempts
    // a typed custom id from its own greying-out rule, so without these a
    // subscription box can be pinned from Settings to exactly the model the
    // chat header refuses — one its subscription cannot route.
    //
    // Judged on the SETTLED `config.defaultModel`, after every branch above
    // has had its say, so the PROVIDERS-table default is covered as well as a
    // typed id: one check for every value this save can write to primary.
    // Split once, so both rules judge the same value and cannot disagree about
    // what this save is going to write.
    //
    // AFTER the Hermes branch, because the questions they ask are about
    // `openclaw.json` and a Hermes box has none — and that branch refuses a
    // subscription save outright anyway. BEFORE `writeAuthProfiles` below,
    // because a refusal that has already persisted a credential is not a
    // refusal, it is a half-applied save. Nothing between here and there
    // writes anything (the OAuth handoff file is consumed only on success).
    const settledSlash = config.defaultModel.indexOf("/");
    const settledProvider = settledSlash > 0 ? config.defaultModel.slice(0, settledSlash) : null;
    const settledModelId = config.defaultModel.slice(settledSlash + 1);

    // ChatGPT: the same gap as the Claude one below, on the other
    // subscription — and the one that ARMS it, because an off-surface id has
    // to reach `agents.defaults.model.primary` before the chat header can
    // restore it, and this save is the only way in. `isValidModelId` above
    // checks SHAPE only and `resolveEntitledCodexModel` runs solely in the
    // nothing-was-typed branch, so `gpt-5.4-pro` typed into the custom-model
    // field was written as the subscription's primary — precisely the id
    // /setup-api/chat/model has refused since it was written. Every turn
    // afterwards fails upstream.
    //
    // Gated on the auth MODE: both OpenAI modes write `openai/<id>`, and only
    // the subscription is confined to the ChatGPT surface — an API-key save
    // routes the -pro tiers fine, which is exactly the switch the refusal
    // recommends.
    const offSurfaceCodex = offSurfaceCodexModelMessage(settledProvider, settledModelId, isChatgptSubscription);
    if (offSurfaceCodex) {
      return NextResponse.json({ error: offSurfaceCodex }, { status: 400 });
    }

    // The ClawBox AI image LANE, judged on the same settled value —
    // `isClawboxAiNonChatModelRef` answers for the image ref on the current
    // AND the legacy provider id, and for any other model on the current one.
    // `isValidModelId` is shape-only, so `gpt-image-1-mini` typed into the
    // OpenAI panel's custom-model field was written as
    // `openai/gpt-image-1-mini` and every turn afterwards failed. The entry
    // declares no `models[]` row of its own, but the bundled litellm plugin
    // ships a chat catalog on that id whatever we write (see the docblock in
    // src/lib/clawbox-ai-models.ts), so this door and /setup-api/chat/model's
    // are ClawBox's whole wall — for ids that arrive ANY way: typed here,
    // pinned by an older build, or picked from OpenClaw's own surfaces.
    if (isClawboxAiNonChatModelRef(config.defaultModel)) {
      // Names the fix, not just the refusal: this id can reach here from a box
      // an older build pinned to it, and an owner who never typed it needs to
      // be told which control to change.
      return NextResponse.json(
        {
          error: `${clawboxAiNonChatModelReason(config.defaultModel)} Pick a chat model from the Model list and save again.`,
        },
        { status: 400 },
      );
    }

    // Claude: only a SUBSCRIPTION save can create the hazard here. An API-key
    // save writes the anthropic key, so after it lands the box is not
    // subscription-only and there is nothing to refuse. That mattered more
    // when the surface was narrower than the API catalogue and the refusal
    // recommended switching to a key; since #532 the subscription routes
    // natively on the same catalogue, and what is left to refuse is an id no
    // Anthropic catalogue on this box carries at all.
    if (authMode === "subscription") {
      const offSurface = await offSurfaceClaudeModelMessage(
        settledProvider,
        settledModelId,
        async () => {
          // Ask about the profiles this save is ABOUT TO leave behind, not the
          // ones already on disk: this sign-in is what writes the OAuth
          // profile that makes the box subscription-only, so disk alone would
          // wave the very first Claude sign-in straight through. A key held
          // under some other profile key still counts, and still allows.
          let existing: OpenClawConfig | null = null;
          try {
            existing = await readOpenClawConfig();
          } catch {
            // No readable config yet (fresh box). The projected profile below
            // still answers the question on its own.
          }
          return isClaudeSubscriptionOnly({
            ...(existing?.auth?.profiles ?? {}),
            // Exactly what `baseOps` writes for this profile key below.
            [config.profileKey]: { provider: ocProvider, mode: "oauth" },
          });
        },
      );
      if (offSurface) {
        return NextResponse.json({ error: offSurface }, { status: 400 });
      }
    }

    // 1. Write token to auth-profiles.json
    //
    // ── AUDIT: schema-drift risk ───────────────────────────────────
    // We construct the auth profile JSON inline and write it directly to
    // ~/.openclaw/agents/main/agent/auth-profiles.json plus mirror the
    // public metadata into openclaw.json via `openclaw config set
    // auth.profiles.<key> {...}` (step 3 below). The canonical OpenClaw
    // path is `openclaw onboard --auth-choice <provider>-api-key
    // --<provider>-api-key <value> --non-interactive --accept-risk`
    // (see `openclaw onboard --help` for the full --auth-choice list).
    //
    // If OpenClaw adds a required field to the auth-profile schema —
    // e.g. a key-rotation timestamp or a per-key scope tag — our writes
    // here will silently produce non-conformant profiles that the
    // gateway then rejects with cryptic errors at chat time. The fix is
    // to migrate each provider branch below to the `onboard` CLI:
    //
    //   * anthropic     → --auth-choice apiKey --anthropic-api-key
    //   * openai (api)  → --auth-choice openai-api-key --openai-api-key
    //   * openai (ChatGPT) → `models auth login --provider openai` (the OAuth bundle below is its output)
    //   * google        → --auth-choice gemini-api-key --gemini-api-key
    //   * openrouter    → --auth-choice openrouter-api-key --openrouter-api-key
    //   * xai           → --auth-choice xai-api-key --xai-api-key
    //   * deepseek      → no canonical onboard equivalent today; we use
    //                     a custom proxy URL + DeepSeek-compatible API
    //                     so direct write is unavoidable until OpenClaw
    //                     ships a `--clawbox-ai-token` choice.
    //   * ollama, llamacpp → onboard has --auth-choice ollama / lmstudio
    //                     but we set baseUrl/model server-side from
    //                     env-derived runtime config; not a 1:1 mapping.
    //
    // API-key credentials now DO go through the CLI (`models auth
    // paste-api-key`, see pasteAuthApiKey) — only the OAuth bundle below
    // still writes the file inline, because no paste command carries a
    // refresh token. DO NOT add new fields to it without first checking
    // the gateway's auth-profile schema. If
    // OpenClaw bumps the schema and we see profile-rejected errors in
    // production, the migration target is `openclaw onboard`.
    if (isXaiSignIn) {
      // Nothing to write: the plugin already stored the sign-in. What this
      // save must not do is report success over a login that did not land —
      // the CLI's exit code is the only evidence the xai-login route has, so
      // ask the store, the same reader the API-key guard uses. "Looked, and it
      // is not there" refuses before anything is written; "could not look"
      // passes, as it does for that guard, because refusing a sign-in nobody
      // can disprove would lock its owner out.
      const stored = await readXaiStoredProfiles();
      // Any xAI sign-in row: on OpenClaw 2026.11.3 the login runs through the
      // gateway, which names the profile itself (`--profile-id` is refused
      // online); the core's default for it is the id this route writes.
      const signIn = stored?.find((row) => row.type === "oauth");
      if (signIn && signIn.id !== config.profileKey) {
        console.warn(`[configure] the xAI sign-in is stored at ${signIn.id}, not ${config.profileKey}`);
      }
      if (stored && !signIn) {
        return NextResponse.json(
          {
            error: "The xAI sign-in did not reach this box's credential store. Sign in again.",
            code: "xai_sign_in_missing",
          },
          { status: 409 },
        );
      }
      if (!stored) {
        console.warn("[configure] could not read the auth store to confirm the xAI sign-in; saving anyway");
      }
    } else if (authMode !== "subscription" || isClawaiDeviceLogin) {
      // Every API-key credential goes through `models auth paste-api-key`
      // (stdin), the ClawBox AI device login's portal token included (see
      // `isClawaiDeviceLogin`): on OpenClaw 2 a hand-written
      // auth-profiles.json is a LEGACY
      // store the gateway refuses to hydrate — AuthProfileMigrationRequired
      // killed it after every provider save until doctor ran. The CLI writes
      // the store of the running generation and the openclaw.json metadata
      // itself. `type: "api_key"` semantics are the CLI's own (a token-mode
      // profile stopped authenticating on 2026.6.8 — see git history).
      const apiKeyValue = isClawAI
        ? clawboxAiToken
        : isOllama || isLlamaCpp
          ? getLocalAiToken()
          : normalizedApiKey;
      if (isOllama || isLlamaCpp) {
        // Ollama/llama.cpp run locally — the auth-profile key must match the
        // per-install bearer token the local-ai proxy validates (see
        // src/lib/local-ai-token.ts). Stamp the migration flag so legacy
        // "ollama-local" / "llamacpp-local" sentinels stop authenticating.
        markLocalAiTokenMigrated();
      }
      await pasteAuthApiKey(ocProvider, config.profileKey, apiKeyValue);
    } else {
      // THE GATEWAY IS THIS SIGN-IN'S from here until the restart step 9
      // issues has been answered (or the restore, on a failed save). The
      // Anthropic account pool stops and starts the gateway on its own clock to
      // paste renewed tokens; a window of its opening under the doctor below
      // pasted nothing (the state was under doctor's maintenance) and then
      // STARTED the gateway beside a doctor still running — the config writes
      // after doctor met a gateway "still starting" and the sign-in was not
      // saved (the owner's box, 2026-12-20). Taken before the legacy file is
      // written, and a window already open is waited for first: this request's
      // stop would otherwise meet that window's, and doctor would answer
      // "still stopping".
      gateway.releaseHold = await holdGatewayForCredentialMigration();
      // A save nobody holds a request open for waits its stop out (see
      // `backgroundSaves`). Spread, so a save answered in the request calls
      // doctor with no argument, exactly as before.
      const doctorArgs: [] | [{ waitOutStop: true }] = backgroundSaves.has(request) ? [{ waitOutStop: true }] : [];
      const authProfiles = await readAuthProfiles();
      // Built ONCE and handed to both the legacy file and the gate under the
      // doctor call: the gate compares `expires`, and a second `Date.now()`
      // would make every sign-in look like one the store did not take.
      let oauthBundle: GatewayOAuthBundle | undefined;
      if (authMode === "subscription") {
        // OAuth credential format expected by OpenClaw:
        // { type: "oauth", provider, access, id?, refresh, expires, projectId? }
        // `id` is the OAuth id_token (a JWT). The Codex app-server authenticates
        // with it, and gateway-pre-start's ~/.codex/auth.json synthesis uses
        // `id` (falling back to `access`). Persisting it keeps the synthesized
        // id_token a valid JWT instead of whatever `access` happens to be.
        oauthBundle = {
          type: "oauth",
          provider: ocProvider,
          access: normalizedApiKey,
          ...(normalizedIdToken ? { id: normalizedIdToken } : {}),
          refresh: refreshToken || "",
          expires: expiresIn
            ? Date.now() + expiresIn * 1000
            : Date.now() + 8 * 60 * 60 * 1000, // default 8h
          ...(projectId ? { projectId } : {}),
        };
        authProfiles.profiles[config.profileKey] = oauthBundle;
      }
      await writeAuthProfiles(authProfiles);
      // OpenClaw 2 refuses to hydrate this LEGACY file: run the doctor
      // migration IMMEDIATELY, before the config-set batch, catalog refresh
      // and session sweep execute against a poisoned shared auth store (it
      // also backs the CLI itself, so those calls would start failing too).
      // Fail closed on a v2 box: archiving the file we just wrote and answering
      // 502 beats "success" with a dead agent. A migrated sibling is sufficient
      // proof; an early doctor failure may create none, so the installed binary
      // version is the second authority. An explicit v1 keeps its legitimate
      // legacy file and the old best-effort behavior.
      // The stop inside is unconditional; POST restores the unit if no later
      // step restarts it.
      //
      // WHY THIS LANE STILL STOPS THE GATEWAY when every other save is applied
      // to the running one: the pinned core (2026.10.7) has no live way in for
      // an OAuth credential obtained outside it. `models auth paste-token`
      // stores a bare token with no refresh token (dead after its expiry),
      // `models.authSetApiKey` takes API keys only, and `models auth login`
      // runs the provider's own interactive flow. Its documented import for an
      // access + refresh bundle is `doctor --fix` over the legacy file, and
      // doctor beside a running or still-draining gateway finds a second owner
      // of its state (`runOpenclawDoctorFix`). So the OAuth sign-ins —
      // Claude's, ChatGPT's, Google's — keep the stop and the restart step 9
      // issues for it; what makes that restart shorter is the pre-start's
      // stamps (scripts/gateway-pre-start-stamps.py).
      gateway.state = "stopped-for-doctor";
      // WHAT KIND of doctor failure this was (TASK-741). It still FAILS — the
      // migration provably did not happen, and a legacy auth-profiles.json left
      // in place is what stops an OpenClaw 2 gateway from starting — so the
      // rollback below is unchanged. What changes is the sentence: telling the
      // owner to "run `openclaw doctor --fix` from the Terminal" is advice for
      // the command that is blocked, and he can do nothing with it.
      let doctorBlockedBy: OpenclawDoctorFixOutcome | null = null;
      // Outside the try, for the gate under the catch, which runs on an explicit
      // "completed" and nothing else: not a doctor that threw (a v1 box carries
      // on past the catch), not a blocked outcome, and not the `undefined` the
      // note below exempts.
      let outcome: OpenclawDoctorFixOutcome | undefined;
      // Which sign-in lanes ask the gateway's store whether the credential
      // landed (the gate below): Claude's, where it was measured, and ChatGPT's
      // — the same migration, the same "only adds ids the store lacks" rule, a
      // stale or fenced `openai:chatgpt` kept in place of the new sign-in. The
      // ClawBox AI device login pastes and never reaches this branch.
      const storeChecked = !isClawAI && (ocProvider === "anthropic" || isChatgptSubscription);
      // Set when doctor exited non-zero AFTER it had imported the file (it is
      // gone) and a second run did not change that: the gate below is then the
      // judge of whether the sign-in landed, and "I could not look" is a no.
      let doctorFailedAfterImport = false;
      const doctorStartedAt = Date.now();
      // The rollback, once, for every way into it: the doctor's own failure
      // below, and the gate after it when doctor failed and the store cannot
      // vouch for the sign-in. It archives the legacy file this request wrote
      // (an OpenClaw 2 gateway refuses to start beside one) and answers 502.
      const rollBackSignIn = async (): Promise<NextResponse> => {
        const stamp = new Date().toISOString().replace(/[:.]/g, "-");
        await fs.rename(AUTH_PROFILES_PATH, `${AUTH_PROFILES_PATH}.failed-${stamp}`).catch(() => {});
        return NextResponse.json(
          {
            // Both outcomes named, in the order the owner meets them. The
            // boot path moves a clearable blocker aside on the next start —
            // but a file that provably holds approvals of HIS is left alone
            // by design (TASK-737), and for that box a restart changes
            // nothing. Leading with "restart and retry" alone would send
            // exactly those owners round a loop.
            error: doctorBlockedBy === "blocked-by-legacy-exec-approvals"
              ? "Credential migration is blocked by a legacy exec-approvals file, so the subscription sign-in"
                + " was rolled back. Restart the device and sign in again: the gateway moves that file aside on"
                + " its next start unless it holds approvals of yours. If the sign-in is refused again, the"
                + " gateway boot log names the file to move aside by hand."
              // The third outcome, and the one this box's owner met: doctor
              // refused to start because it could not confirm who owns the
              // gateway service. ClawBox now tells it, so reaching this
              // sentence means the declaration did not arrive — an older
              // core that has no such setting. A device update is the fix,
              // and it is the one thing the Terminal advice never said.
              : doctorBlockedBy === "blocked-by-service-ownership"
              ? "Credential migration could not start: this device's OpenClaw could not confirm that ClawBox"
                + " manages the gateway service, so the subscription sign-in was rolled back. Restart the device"
                + " and sign in again. If it is refused again, install the latest device update — older OpenClaw"
                + " versions cannot be told that ClawBox owns the gateway."
              // Doctor was deliberately not run beside a gateway that was not
              // down, so the Terminal advice below would be for a command
              // that never ran. The restore below brings the gateway back.
              : doctorBlockedBy === "gateway-still-stopping" || doctorBlockedBy === "gateway-not-stopped"
              ? "The assistant was busy restarting, so its credential migration was not run and the"
                + " subscription sign-in was rolled back. Sign in again in a few minutes."
              : "Credential migration failed. The subscription sign-in was rolled back — try again, or run 'openclaw doctor --fix' from the Terminal.",
          },
          { status: 502 },
        );
      };
      try {
        // TWO rules at once, and they pull in opposite directions.
        //
        // Fail closed on anything that is not a completed doctor, named
        // outcomes or not: a value this branch has never heard of is not proof
        // that the migration ran, and a legacy auth-profiles.json left behind
        // is what stops an OpenClaw 2 gateway from starting. A future outcome
        // added to the union therefore rolls back by default and gets the
        // generic sentence, rather than silently answering 200.
        //
        // But `undefined` is EXEMPT, and deliberately. `undefined` is not in
        // the type: it is what an omitted member answers under the hand-written
        // factories that dozens of suites replace `@/lib/openclaw-config` with,
        // and treating it as a refusal turns every one of their ordinary saves
        // into this 502. That inertness is the whole reason these outcomes are
        // returned rather than thrown, and it is load-bearing for the suite.
        outcome = await runOpenclawDoctorFix(...doctorArgs);
        if (outcome === "gateway-still-stopping" || outcome === "gateway-not-stopped") gateway.gatewayBusy = true;
        if (outcome !== undefined && outcome !== "completed") {
          doctorBlockedBy = outcome;
          // Into the SAME failure path, deliberately: the v1/v2 decision below
          // is what says whether the legacy file may stay, and a second copy of
          // that judgement here is how the two would come to disagree.
          throw new Error(`openclaw doctor --fix is ${outcome}`);
        }
      } catch (doctorErr) {
        // The END of what doctor said, not the start: its verdict is its last
        // line, and until SUP-1023 this line carried only the head of stderr —
        // Node's deprecation warnings — so a rolled-back sign-in left nothing
        // that told a refused config write from a locked store.
        console.error(
          "[configure] doctor --fix failed after the OAuth store write:",
          doctorErr instanceof Error ? JSON.stringify(logSafe(doctorFailureTail(doctorErr, DOCTOR_TAIL_CHARS), DOCTOR_TAIL_CHARS)) : doctorErr,
        );
        // SUP-1023, "Credential migration failed" with the sign-in done. Doctor
        // imports the legacy file FIRST and exits 1 for what comes after
        // (a config write another writer collided with, a plugin that does not
        // load), or before it, when that same collision lands an instant
        // earlier. An exit code is not the migration's verdict; so, in order:
        //
        //   1. A second run, for the failures a second run can change — the
        //      collision is over, a half-finished earlier run's receipts get
        //      finalised. Never for a refusal doctor named (those are outcomes,
        //      not errors, and are final) nor a run killed at its budget.
        //   2. The file this request wrote is GONE, which only the migration
        //      does: ask the gateway's store (the gate below) whether the
        //      sign-in is in it, and replace what is there when it is not.
        //   3. Neither: roll back, as before.
        let failure: unknown = doctorErr;
        // A first run that was REFUSED (a named outcome) never imported anything,
        // so a missing file is no sign of one; a first run that THREW may have.
        const firstRunRefused = doctorBlockedBy !== null;
        if (doctorBlockedBy === null && doctorFailureIsRetryable(doctorErr, Date.now() - doctorStartedAt)) {
          console.warn("[configure] running doctor --fix once more after its first run failed");
          await pauseBeforeDoctorRetry();
          try {
            const again = await runOpenclawDoctorFix(...doctorArgs);
            if (again === "gateway-still-stopping" || again === "gateway-not-stopped") gateway.gatewayBusy = true;
            if (again === undefined || again === "completed") {
              // `undefined` is the inert answer of the suites' factories, exactly as above.
              outcome = again;
              failure = null;
              console.warn("[configure] doctor --fix completed on its second run");
            } else {
              doctorBlockedBy = again;
              failure = new Error(`openclaw doctor --fix is ${again}`);
            }
          } catch (retryErr) {
            failure = retryErr;
            console.error(
              "[configure] doctor --fix failed again:",
              retryErr instanceof Error ? JSON.stringify(logSafe(doctorFailureTail(retryErr, DOCTOR_TAIL_CHARS), DOCTOR_TAIL_CHARS)) : retryErr,
            );
          }
        }
        if (failure !== null && storeChecked && !firstRunRefused) {
          // Whatever the SECOND run answered, even a refusal it named: the file
          // is gone because the FIRST run imported it, and the credential is
          // then in the store whatever that run exited with.
          // ENOENT only: a file that cannot be asked about (EACCES) is no proof of anything.
          let legacyFileGone = false;
          try {
            await fs.access(AUTH_PROFILES_PATH);
          } catch (accessErr) {
            legacyFileGone = (accessErr as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
          }
          if (legacyFileGone) {
            doctorFailedAfterImport = true;
            failure = null;
            console.warn(
              "[configure] doctor --fix exited non-zero after it had imported the sign-in file;"
              + ` asking the gateway's auth store whether the ${config.profileKey} sign-in landed`,
            );
          }
        }
        if (failure !== null) {
          const siblings = await fs.readdir(path.dirname(AUTH_PROFILES_PATH)).catch(() => [] as string[]);
          const migratedStore = siblings.some((name) => name.startsWith("auth-profiles.json.migrated-"));
          let mustRollBack = migratedStore;
          if (!mustRollBack) {
            try {
              mustRollBack = await installedOpenclawUsesSqliteAuthStore();
            } catch (versionErr) {
              // An unknown generation cannot prove that the legacy file is safe.
              // Credential writes fail closed; the owner can retry once the CLI
              // is healthy instead of receiving success with a dead gateway.
              mustRollBack = true;
              console.error(
                "[configure] could not verify OpenClaw generation after doctor failure:",
                versionErr instanceof Error ? JSON.stringify(logSafe(versionErr.message)) : versionErr,
              );
            }
          }
          if (mustRollBack) return rollBackSignIn();
        }
      }
      // DID THE SIGN-IN LAND? (the incident of 2026-10-10.) "completed" was
      // this branch's only proof, and it is no proof of the credential: the
      // core's JSON → sqlite migration only ADDS profile ids its store does
      // not hold. For an id already there it keeps the stored profile,
      // archives the file written above and still reports "completed". On the
      // box this was found on the stored `anthropic:default` was a failed
      // OAuth refresh fence, which the gateway never uses: this route answered
      // 200 to 7 of 8 sign-ins while every chat turn died with "No API key
      // found for provider anthropic".
      //
      // So ask the gateway's own store what it holds, and when that is not
      // this sign-in, write it there and ask again (openclaw-auth-store.ts —
      // its write wants the gateway stopped, which the doctor call above has
      // just done). Import, verify, replace in place, verify — in that order,
      // so the credential that was there is never removed before the new one
      // is stored.
      //
      // "Cannot look" passes; "looked, and it is not there" refuses. No store,
      // or one this build cannot read, is a core generation this code has not
      // met — on a v1 box the legacy file IS the store — and refusing a
      // sign-in nobody can disprove would lock its owner out. A store that
      // answers and still does not hold the sign-in is the incident itself, so
      // it is a 502 with nothing below written: the primary, the session pins,
      // the config-store flags and the OAuth handoff file all come later, and
      // POST restarts the gateway.
      //
      // WHAT A REFUSAL LEAVES is not always what was there, and the sentence
      // does not say it is: a replace that committed and could not be read
      // back stays committed — the store module has no undo. Nor is anything
      // undone when the save fails AFTER this gate: the sign-in is then in the
      // store under `auth.profiles` metadata the batch below never rewrote,
      // and on a box that held an API key at this id core accepts neither
      // until a sign-in completes (review of 2026-10-10, finding 1 — narrow,
      // healed by the retry both sentences ask for, and recorded here rather
      // than fixed).
      //
      // Claude's sign-in, where this was measured (2026-10-10), and ChatGPT's
      // (SUP-1023): the same migration puts `openai:chatgpt` through the same
      // "keeps what is there" rule, so a re-sign-in over an expired or fenced
      // ChatGPT credential answered 200 and stored nothing new. Measured on
      // 2026.11.3 in a throwaway home: the migration drops the bundle's `id`
      // (the id_token) in either case, so the replace below writes the shape the
      // migration itself produces. Both are `storeChecked` above.
      // The ClawBox AI device login no longer reaches this branch (it pastes,
      // see `isClawaiDeviceLogin`); it stays excluded by name, not only by the
      // provider id it rides today, so a future route back here cannot put an
      // OAuth row where its CLI paste belongs.
      //
      // ALSO AFTER A DOCTOR THAT EXITED NON-ZERO once it had imported the file
      // (`doctorFailedAfterImport`): then the store is the only judge, and the
      // two "cannot look" answers below stop passing — with no store to read
      // and no legacy file left, nothing shows the credential is anywhere, and
      // passing would answer 200 for a sign-in that is nowhere.
      if ((outcome === "completed" || doctorFailedAfterImport) && oauthBundle && storeChecked) {
        const fingerprint = tokenFingerprint(oauthBundle.access);
        const expires = oauthBundle.expires;
        const isSignIn = (copy: GatewayAuthProfileCopy) =>
          copy.type === "oauth"
          && !copy.fenced
          && copy.fingerprint === fingerprint
          && copy.expires === expires;
        // Where the main agent holds its own copy of the id, core resolves
        // that one over the shared row — and hands out the shared one instead
        // when it is usable and expires later. Stored means BOTH are this
        // sign-in; `sharedCopy` is absent on every box without such a copy.
        const landed = (read: GatewayAuthProfileRead) =>
          read.kind === "present"
          && isSignIn(read)
          && (read.sharedCopy === undefined || (read.sharedCopy !== null && isSignIn(read.sharedCopy)));
        // What a read answered, for the journal: never the credential, nor
        // the fingerprint that stands in for it. A box whose main agent holds
        // its own copy is said to be one — none is known in the field, and
        // this line is how the first would be recognised.
        const held = (read: GatewayAuthProfileRead) =>
          read.kind !== "present"
            ? read.kind
            : `present${read.fence ? `, an OAuth refresh fence (${read.fence})` : ""}`
              + (read.sharedCopy !== undefined ? ", in the main agent's own copy" : "");
        const stored = readGatewayAuthProfile(config.profileKey);
        let cannotLook: "no-store" | "unreadable" | null = null;
        if (stored.kind === "no-store" || stored.kind === "unreadable") {
          cannotLook = stored.kind;
        } else if (!landed(stored) && doctorFailedAfterImport && gateway.gatewayBusy) {
          // The second doctor run found the gateway up or still stopping, so a
          // write to its store now races the flush the module's own rule 1
          // warns of ("THE GATEWAY MUST BE STOPPED when the write runs"). Read
          // only: the store does not hold the sign-in, and nothing is written
          // beside a running gateway.
          console.error(
            `[configure] the ${config.profileKey} sign-in is not in the gateway's auth store`
            + ` (${held(stored)}), doctor --fix had failed and the gateway is not stopped: rolling the sign-in back`,
          );
          return rollBackSignIn();
        } else if (!landed(stored)) {
          // What the migration itself stores for this profile: no `id` (the
          // id_token), which it drops. Claude's bundle never had one.
          const storeBundle: GatewayOAuthBundle = { ...oauthBundle };
          delete storeBundle.id;
          const put = putGatewayOAuthProfile(config.profileKey, storeBundle);
          // No second look when nothing was committed: there is nothing new to find.
          const after = put.ok ? readGatewayAuthProfile(config.profileKey) : null;
          if (!put.ok && put.reason === "no-store") {
            // The store went between the read and the write: the same answer
            // as not finding one.
            cannotLook = "no-store";
          } else if (after && landed(after)) {
            console.warn(
              `[configure] doctor --fix ${doctorFailedAfterImport ? "failed after importing the file, without storing" : "completed without storing"}`
              + ` the new ${config.profileKey} sign-in`
              + ` (the gateway's auth store was left as it was: ${held(stored)}); ClawBox replaced it in place`,
            );
          } else {
            // The one line that says WHICH refusal this was. Without it the
            // 502 left nothing in the journal at all — and the likeliest of
            // the three, a replace that committed and did not read back, is
            // the one the store module has no words of its own for.
            console.error(
              `[configure] the ${config.profileKey} sign-in is not in the gateway's auth store:`
              + ` the store answered ${held(stored)} before, the replace ${put.ok ? "committed" : `answered ${put.reason}`},`
              + ` and the store ${after ? `answered ${held(after)}` : "was not read"} afterwards`,
            );
            return NextResponse.json(
              {
                // True of every way to get here — nothing written, or written
                // and not confirmed — so it claims neither.
                error: "The sign-in was accepted, but this device could not confirm that its assistant stored it,"
                  + " so the setup was not finished. Sign in again; if it is refused again, restart the device and retry.",
                code: "credential_not_stored",
              },
              { status: 502 },
            );
          }
        }
        if (cannotLook) {
          // sqlite's or Node's own words for an unreadable store: a build
          // where node:sqlite cannot load makes this gate inert on every
          // sign-in, and this is the only place that would show.
          const cause = stored.kind === "unreadable" && stored.cause ? `: ${JSON.stringify(logSafe(stored.cause))}` : "";
          if (doctorFailedAfterImport) {
            // Doctor said it failed and nothing shows the credential is
            // anywhere: that is the failure it reported, so it is answered as
            // one (the file it imported is gone, and `rollBackSignIn` knows it).
            console.error(
              `[configure] could not verify that the ${config.profileKey} sign-in reached the gateway's auth store`
              + ` (${cannotLook})${cause}, and doctor --fix had failed: rolling the sign-in back`,
            );
            return rollBackSignIn();
          }
          console.warn(
            `[configure] could not verify that the ${config.profileKey} sign-in reached the gateway's auth store`
            + ` (${cannotLook})${cause}; carrying on with what doctor --fix reported`,
          );
        }
        if (doctorFailedAfterImport) {
          console.warn(
            `[configure] the ${config.profileKey} sign-in is in the gateway's auth store; `
            + "the failure doctor --fix reported came after the migration and does not undo it",
          );
        }
      }
    }

    // 2. Validate profileKey before interpolating into config path
    if (!PROFILE_KEY_RE.test(config.profileKey)) {
      return NextResponse.json(
        { error: "Invalid profile key format" },
        { status: 400 }
      );
    }

    // 2b. The ChatGPT sign-in and the OpenAI API key are two profiles of ONE
    //     provider on OpenClaw 2, and whichever the owner saved last is the
    //     one chat must prefer. That preference is the core's own
    //     `models auth order` (docs/cli/models.md), stored in the agent's auth
    //     store with precedence over config — asked, not re-implemented — and
    //     it is revised on BOTH saves. Set once and never revisited, it hid
    //     the credential the owner added afterwards.
    //
    //     After the validation above, not before it: the profile ids reach the
    //     CLI as argv.
    let chatgptOrderWarning: string | undefined;
    // Set when the primary was written past the CLI's catalog check AND the id
    // is in no list this box has. It used to be a console.warn and nothing
    // else: the box answered a clean `{success:true}`, Settings said
    // "Configured", and the owner found out on the first turn. That is how
    // `openai/gpt-5` — an id no openai catalogue on the pinned core carries —
    // sat in the PROVIDERS table unnoticed. The id is fixed below; this is what
    // makes the NEXT one visible.
    //
    // On the REFUSAL alone it would be noise, because the refusal is a
    // documented normal state: a placeholder key (the wizard's "save the
    // profile without validating the key" contract), a provider plugin on its
    // first boot, and `models.providers.llamacpp` written later in this same
    // request all produce it over an id that is perfectly right. Warning there
    // is the false failure this route already knows not to raise, and a warning
    // on the happy path is a warning nobody reads.
    //
    // Reaches a human only from Settings today: the ClawBox AI device-login
    // poll, the llama.cpp install route, the Ollama hook and the first-run
    // wizard branch all discard the field. Recorded rather than widened here.
    let unvalidatedPrimaryWarning: string | undefined;

    // ONE openclaw.json write for everything from here to step 9 (TASK-1535).
    //
    // Steps 3 to 8 write the auth profile, the primary, the gateway settings,
    // the provider definition, the vision and image slots, the fallbacks and
    // the plugin gate — each from its own helper, and each used to be its own
    // write: a CLI start apiece (5-14 s on a Jetson), then a gateway reload of
    // a half-written config. A ClawBox AI re-save was measured at 50 s in four
    // such rounds. From here they are STAGED, every config read sees what is
    // staged, and `configWrites.commit()` before step 9 makes them one exact
    // `config.patch` through the running gateway, which validates the whole and
    // applies it once — see `ConfigWriteTransaction` in openclaw-config.ts.
    //
    // A write that may fail without failing the save keeps saying so: its
    // handling travels with it (`configWriteBoundary`), and when the one write
    // cannot be made the commit replays the staged writes one by one inside
    // those same boundaries, as this route used to make them.
    const configWrites = beginConfigWriteTransaction("configure");

    if (ocProvider === CHATGPT_PROVIDER) {
      // ONE config read for both OpenAI decisions this save makes: which
      // credential to prefer, and whether the previous lane left the Codex
      // runtime armed on the reference this lane is about to write.
      const openAiConfig = await readOpenClawConfig().catch(() => null);
      chatgptOrderWarning = await applyOpenAiAuthOrder(
        config.profileKey,
        openAiConfig,
        configStore[OPENAI_AUTH_ORDER_KEY] === true,
      );
      if (!isChatgptSubscription && (!isLocalScope || shouldPromoteLocalToPrimary)) {
        await clearChatgptRuntimeArm(config.defaultModel, openAiConfig, (sentence) => {
          chatgptOrderWarning = sentence;
        });
      }
    }

    // 3. Auth profile, primary model, compaction reserve and the local-access
    //    gateway settings. These are seven independent leaf writes with no
    //    reads between them, so they go out as ONE `config set --batch-json`.
    //    Issued one at a time they cost seven CLI cold starts — about a minute
    //    on a Jetson, for seven keys (TASK-483). They still must not be
    //    *parallel* writes: concurrent `openclaw config set` processes race on
    //    the same file and lose to ConfigMutationConflictError. One batched
    //    process is not concurrency, it is one validated read-modify-write.
    // Compaction on the cloud model the box is leaving, in the batch that puts
    // the primary on the device (TASK-2127, src/lib/local-compaction-model.ts).
    let compactionArmOps: OpenclawConfigSetArgs[] = [];
    const baseOps: OpenclawConfigSetArgs[] = [
      [
        `auth.profiles.${config.profileKey}`,
        // Subscription → "oauth"; every key-based provider → "api_key". The old
        // "token" mode 401s on 2026.6.8+ (see the auth-profile write above).
        // The ClawBox AI device login is key-based: it pasted an API key at
        // step 1, and metadata saying `oauth` would contradict the store the
        // running gateway reloads from until `configureClawboxAi` rewrote it.
        JSON.stringify(authMode === "subscription" && !isClawaiDeviceLogin
          ? { provider: ocProvider, mode: "oauth" }
          : { provider: ocProvider, mode: "api_key" }),
        "--json",
      ],
    ];
    if (!isLocalScope || shouldPromoteLocalToPrimary) {
      // The plugin the new primary resolves through rides in the SAME batch,
      // ahead of the reference: OpenClaw 2 validates every model reference a
      // batch touches against the enabled plugins' catalogs after applying
      // the whole batch to one snapshot, so this is what lets a Claude save on
      // a box whose plugin an earlier gate switched off validate at all — in
      // one spawn, and atomically: a refused batch leaves the flag as it was
      // (src/lib/provider-plugin-ops.ts).
      baseOps.unshift(...enableProviderPluginOps([config.defaultModel]));
      baseOps.push(["agents.defaults.model.primary", config.defaultModel]);
      // Tool Search off while the primary is the on-device model, in the batch
      // that puts it there (src/lib/local-tool-search.ts).
      baseOps.push(...(await localToolSearchArmOps(configBeforeSave, config.defaultModel)));
      compactionArmOps = await localCompactionModelArmOps(
        configBeforeSave,
        config.defaultModel,
        configBeforeSave?.agents?.defaults?.model?.primary ?? null,
      );
      baseOps.push(...compactionArmOps);
      // The reference is `openai/<id>` for both OpenAI auth modes; this entry
      // is what says the turn belongs to the ChatGPT account and runs on the
      // Codex app-server — the key the core itself keeps when it migrates a
      // `codex/*` reference (src/lib/chatgpt-subscription.ts).
      if (isChatgptSubscription) {
        baseOps.push(chatgptRuntimeArmOp(config.defaultModel));
      }
      if (shouldPromoteLocalToPrimary) {
        console.log(`[AI Config] Promoted local model to active primary: ${logSafe(config.defaultModel)}`);
      }
    }
    // No compaction write any more: OpenClaw 2 replaced the reserve-tuning
    // keys with compaction.mode (whose safeguard default needs no seeding)
    // and fails validation on the retired reserveTokensFloor.

    // 4c. Local device gateway setup: keep token auth enabled for LAN binding,
    // but relax Control UI browser checks because the setup surface runs over
    // plain HTTP on the local device.
    //
    // The token is per-device random (32 bytes hex) — earlier builds wrote
    // the literal "clawbox", which is public via the open-source repo and
    // let anyone on the LAN connect straight to the gateway WS bypassing the
    // wizard login. `getOrGenerateGatewayToken` reuses the existing token
    // when one is already in place so re-saving Settings doesn't break open
    // WS connections, and rotates legacy "clawbox" tokens automatically.
    console.log(`[AI Config] Configuring gateway for local access (provider: ${provider})`);
    const gatewayToken = await getOrGenerateGatewayToken();
    baseOps.push(["gateway.auth.mode", "token"]);
    // A null result means the token is externally managed. Preserve the
    // SecretRef/interpolation instead of replacing it with plaintext.
    if (gatewayToken !== null) {
      baseOps.push(["gateway.auth.token", gatewayToken]);
    }
    // OpenClaw 2 retired gateway.controlUi.allowInsecureAuth and
    // dangerouslyDisableDeviceAuth — a config carrying either fails
    // validation outright. Browsers authenticate with the gateway token plus
    // a device identity now (src/lib/gateway-device-identity.ts), so there
    // is nothing to write here any more.
    // ClawBox AI rides the deepseek provider, which OpenClaw 2 unbundled
    // into its own plugin — without it the catalog resolves zero models and
    // the primary write below is refused even with a VALID token (the fresh
    // e2e container reproduced exactly that). gateway-pre-start heals this on
    // boot, but only once a deepseek provider already exists in the config —
    // which is what THIS route is in the middle of creating — so the first
    // configure has to bring the plugin itself, pinned to the running core
    // the same way (src/lib/openclaw-deepseek-plugin.ts says why). Best
    // effort: a failed install falls through to the direct primary write
    // below and the gateway's own readiness report names the missing plugin
    // loudly.
    let providerPluginInstalled = false;
    if (isClawAI) {
      // On disk from EITHER registry, for the running core (TASK-1302): a
      // ClawHub install lands in `extensions/deepseek/`, an npm one under
      // `npm/projects/`, and looking only at the first reinstalled an
      // npm-installed plugin on every configure.
      if (!(await deepseekPluginOnDisk(OPENCLAW_HOME_DIR))) {
        console.log("[AI Config] Installing @openclaw/deepseek-provider (OpenClaw 2 unbundled it)...");
        // `plugins install` writes openclaw.json itself: whatever this save has
        // staged before it lands first, in order.
        await flushConfigWrites();
        const plugin = await installDeepseekProviderPlugin();
        if (plugin.installed) {
          console.log(`[AI Config] deepseek provider plugin installed (${plugin.installed})`);
          // Plugin code that was not on disk when the gateway started: one of
          // the changes step 9 still restarts for.
          providerPluginInstalled = true;
          // The plugin the boot script may have marked for repair is on disk
          // again, and this route goes on to write the provider itself — so
          // this IS the outcome, and the "Needs repair" badge on the ClawBox AI
          // row has to go with it. Deliberately here rather than inside
          // `installDeepseekProviderPlugin`: the Retry route calls that same
          // helper and clears the marker only after `plugins inspect --runtime`
          // says the plugin actually loaded, and a clear inside the installer
          // would have thrown the badge away before that question was asked.
          // PUT THE ENTRY BACK FIRST. `plugins install` leaves an entry that
          // is explicitly `false` alone, and the boot script's boot-without
          // wrote exactly that — so clearing here on the install alone would
          // take the badge off a plugin still switched off, and this route's
          // installer is a bare `plugins install` with no enable step of its
          // own. For ANY row on file for ClawBox AI's own plugin, whatever its
          // `disabled` says (TASK-1302, the same rule as the Retry and the boot
          // script): the row a 4.1 boot filed says `disabled: false`, the entry
          // can still be an explicit `false` (`plugins uninstall deepseek`
          // leaves one), and clearing the row over it left ClawBox AI off with
          // nothing — no row — left for any boot to act on. No row: an entry
          // that is off stays the owner's.
          const switchedOff = await readPluginRepairs()
            .then((rows) => Object.values(rows).find((row) => canonicalPluginId(row.id) === "deepseek")?.id ?? null)
            .catch(() => null);
          // SAID, not swallowed. The install succeeded and this route's own
          // answer is about the provider, so a failed clear must not fail it —
          // but a badge left on a row that works is a false failure the owner
          // cannot act on, and the log is where it is looked for.
          const clearRepairBadge = async (): Promise<void> => {
            await clearPluginRepair("deepseek").catch((err: unknown) => {
              console.warn(
                "[AI Config] the deepseek repair marker could not be cleared; Settings may still show a Retry:",
                err instanceof Error ? err.message : err,
              );
            });
          };
          // The badge goes once the entry is back on — when the write LANDS,
          // which inside this save's config write transaction is its commit.
          await configWriteBoundary(
            {
              // The badge STAYS: it is the only true thing left on screen, and
              // the Retry it offers runs the same write again.
              onError: (err) =>
                console.warn(
                  "[AI Config] the deepseek plugin was installed but could not be switched back on;"
                  + " leaving its repair record in place:",
                  err instanceof Error ? err.message : err,
                ),
              onApplied: clearRepairBadge,
            },
            async () => {
              if (!switchedOff) return;
              await runOpenclawConfigSet(
                [`plugins.entries["${switchedOff}"].enabled`, "true", "--strict-json"],
                { uid: CLAWBOX_UID, gid: CLAWBOX_GID },
              );
            },
          );
        } else {
          console.warn(
            "[AI Config] deepseek provider plugin install did not complete:",
            JSON.stringify(logSafe(plugin.failures.join("; "))),
          );
        }
      }
    }

    const primaryIdx = baseOps.findIndex((op) => op[0] === "agents.defaults.model.primary");
    // A boundary, not a `try`: inside this save's config write transaction the
    // batch is refused — if it is — when the transaction commits, and the
    // handling below is what the commit runs then.
    await configWriteBoundary(
      {
        onError: async (batchErr) => {
          const message = batchErr instanceof Error ? batchErr.message : String(batchErr);
          // Only the OpenClaw 2 catalog-validation refusal of the primary falls
          // through — anything else keeps its existing failure path. v2 checks a
          // model reference against a freshly refreshed provider catalog, so a
          // placeholder key (the wizard's documented "save the profile without
          // validating the key" contract) or a provider plugin on its first boot
          // resolves ZERO models and the whole batch was refused with it.
          if (primaryIdx === -1 || !/Cannot set model reference/i.test(message)) {
            throw batchErr;
          }
          const remaining = baseOps.filter((_, index) => index !== primaryIdx);
          if (remaining.length > 0) {
            await runConfigSetBatch(remaining);
          }
          // Direct atomic write for the primary alone, the same way this route
          // already writes provider entries the CLI's schema lags behind. The
          // gateway tolerates an unresolvable primary at rest; the model is
          // proven the first time it speaks, exactly as before OpenClaw 2.
          const primaryModel = String(baseOps[primaryIdx][1]);
          // The narrow helper performs a strict read under the same cross-process
          // sidecar lock OpenClaw's CLI/gateway use. That prevents a complete-file
          // write from overwriting a concurrent auth/provider/gateway mutation and
          // refuses malformed input instead of rebuilding the config from a fragment.
          //
          // Three routes write `agents.defaults.model.primary` and they hold three
          // different policies on this same CLI refusal, deliberately, because they
          // are asked three different questions:
          //   * here (a credential save)   — write past it, and warn below if the
          //     id is in no catalogue: refusing would make a placeholder key or a
          //     plugin's first boot unable to finish setup at all;
          //   * chat/model (a model PICK)  — refuse it (`refuseUnresolvableModel`):
          //     the owner chose from a list and can choose again;
          //   * local-ai/exclusive         — let it throw.
          // Said here so a fourth writer does not invent a fourth policy.
          await setPrimaryModelWithoutCatalogValidation(primaryModel);
          // The retry above re-lands the plugin enable with the rest of the
          // batch (it is not the primary), so the refusal here is the catalog's.
          console.warn(
            "[AI Config] Primary written directly — the CLI refused the reference (empty catalog for this key/plugin):",
            // JSON-quoted: the modeled sanitizer for js/log-injection (see 3ef684a1).
            JSON.stringify(logSafe(message)),
          );
          unvalidatedPrimaryWarning = await primaryInNoListWarning(primaryModel, "refused");
        },
      },
      () => runConfigSetBatch(baseOps),
    );
    // A cloud primary written above: OpenClaw's own Tool Search back, as it ships.
    let toolSearchWarning: string | undefined;
    if (primaryIdx !== -1 && localToolSearchDisarmNeeded(configBeforeSave, config.defaultModel)) {
      toolSearchWarning = await disarmLocalToolSearch("AI Config");
    }
    // ...and OpenClaw's own compaction model back, when ClawBox set it.
    await noteLocalCompactionModel(compactionArmOps);
    if (primaryIdx !== -1 && await localCompactionModelDisarmNeeded(configBeforeSave, config.defaultModel)) {
      await disarmLocalCompactionModel("AI Config");
    }

    // 5. Ensure openclaw config files are owned by clawbox
    await Promise.all(
      ["openclaw.json", "openclaw.json.bak", "openclaw.json.bak.1", "openclaw.json.bak.2"]
        .map(name => fs.chown(path.join(OPENCLAW_HOME_DIR, name), CLAWBOX_UID, CLAWBOX_GID).catch(() => {}))
    );

    // 6. Persist to ClawBox config store. Re-uses `resolvedClawboxTier`
    // computed earlier so the value stored alongside the token always
    // matches the tier that drove `agents.defaults.model.primary` above.
    const clawboxAiTierForStore = resolvedClawboxTier;
    // The PLAN entry for the batches below, and whether there is one at all.
    //
    // A writer with NO portal answer retires the plan only when the ACCOUNT
    // changed. A save on the same token — the owner switching model, nudging
    // the plan pill, re-saving anything on this page — is not a change, and a
    // portal that happened to be unreachable during it is no reason to throw
    // away a plan that is still that account's. Deleting there puts the box
    // back on its device badge, which is the default TASK-744 exists to stop
    // deciding things: the Voice panel would tell a Max subscriber his plan has
    // no cloud voice while the box speaks through one, and `register-mcp.sh`
    // would stop arming it, until the next successful poll. `applyClawaiToHermes`
    // keeps the same rule for the batch it owns.
    // NOT `previousClawaiToken && …`: a box with no token on record is one we
    // cannot vouch for either, so a plan sitting there belongs to nobody this
    // save knows about and goes with the rest. Deleting a key that is not there
    // is a no-op; leaving one that outlived its account is not.
    //
    // The token openclaw.json RAN counts too: it is the one the status poll
    // asks the portal about. A sign-in whose commit failed has already stored
    // the new token in step 6 while openclaw.json kept the old one, and its
    // retry would otherwise read as a save on the same account and keep the
    // previous account's plan.
    const runningClawaiToken = configBeforeSave?.models?.providers?.[CLAWBOX_AI_PROVIDER]?.apiKey;
    const clawaiPlanIsForAnotherAccount = isClawAI && (
      previousClawaiToken !== clawboxAiToken
      || (typeof runningClawaiToken === "string"
        && runningClawaiToken.startsWith("claw_")
        && runningClawaiToken !== clawboxAiToken)
    );
    const clawaiPlanForStore = isClawAI && (portalPlan || clawaiPlanIsForAnotherAccount)
      ? { [CLAWAI_PLAN_TIER_KEY]: clawaiPlanTierForStore(portalPlan) }
      : {};
    // The badge and the plan as ONE entry set, the pair both boot scripts read.
    // A cloud save records it after `configWrites.commit()` — see there.
    const clawaiAccountStamps = {
      ...(clawboxAiTierForStore ? { [CLAWBOX_AI_TIER_CONFIG_KEY]: clawboxAiTierForStore } : {}),
      ...clawaiPlanForStore,
    };
    // The coding agent's three tools — `coding_agent_run`, `_status`, `_stop` —
    // are registered CONDITIONALLY by the ClawBox MCP server, from a probe it
    // makes ONCE while it boots; it is then a long-lived stdio child of the
    // agent. `getCodingAgentStatus().ready` is `enabled` AND the coding harness
    // installed AND ClawBox AI connected, and "connected" IS the `clawai_token`
    // the batches below write. So this route can flip readiness, and until now
    // it was the one writer of that key that never said so: the panel went
    // "ready" and the running agent still had none of the three tools.
    //
    // `/setup-api/hermes/clawai` closes the same gap by sampling the verdict
    // ahead of its own write, and `coding-agent-mcp-refresh`'s docblock states
    // the invariant as "every Hermes connect entry point funnels through
    // `applyClawaiToHermes`". THIS path is the counter-example, and it is
    // reachable: `openclawIsAbsent()` is `readEdition() === "hermes"`, so an
    // `edition=dual` box running the Hermes harness comes down here rather than
    // through the Hermes branch above (TASK-577).
    //
    // BEFORE the write, for the reason that route spells out: read it a line
    // later and the answer is always true, the before/after guard sees no
    // change, and nothing is refreshed. Only for a save that can write the key
    // — `undefined` everywhere else, so no other save pays for two status
    // reads — and `undefined` again on a probe that threw, which must not turn
    // a save into a 500 or buy a reload nobody asked for.
    const codingAgentReadyBefore = isClawAI ? await codingAgentReady() : undefined;
    // Set when the dual arm below has already told Hermes — and with it, done
    // every refresh this route would otherwise ask for.
    let appliedToHermes = false;
    // What the owner is told when that arm did NOT land. The apply is a
    // sequence of independent `hermes config set` calls that throws on the
    // first failing one, so it can stop with Hermes pointed at the clawai
    // provider and the previous provider's `model.default` still in place —
    // every turn then fails with "Model not allowed" while this route answers
    // 200. The save itself did land (OpenClaw is configured, the credential is
    // on disk), so this is a warning and not an error, but silence over it is
    // the false-success shape: an outcome reported before it happened.
    let hermesWarning: string | undefined;
    if (isLocalScope) {
      // Under the provider-change lock when it carries a ClawBox AI token, as
      // the cloud save below does.
      const saveLocalRecords = () => setMany({
        local_ai_configured: true,
        local_ai_provider: ocProvider,
        local_ai_model: config.defaultModel,
        local_ai_configured_at: new Date().toISOString(),
        // Consumed by shouldPromoteLocalToPrimary above.
        local_ai_was_default: undefined,
        // UNREACHABLE today, and it must stay that way or be given the pick
        // clear its sibling batch below carries: `isLocalScope` with neither
        // Ollama nor llama.cpp is refused with a 400 long before this, so
        // `isClawAI && isLocalScope` cannot happen. If that guard ever loosens,
        // this becomes a ClawBox AI token write with no `ai_model_explicit_picks`
        // beside it — the previous account's model choice surviving into the
        // next account's box (TASK-713).
        ...(isClawAI ? { [CLAWBOX_AI_TOKEN_CONFIG_KEY]: clawboxAiToken } : {}),
        ...(clawboxAiTierForStore ? { [CLAWBOX_AI_TIER_CONFIG_KEY]: clawboxAiTierForStore } : {}),
        // The PLAN beside the badge, in the SAME batch so the pair the boot
        // scripts read cannot come apart — see `clawaiPlanForStore` above for
        // when it is written, when it is retired, and when the key is left
        // exactly as it is.
        ...clawaiPlanForStore,
      });
      await (isClawAI ? withProviderChangeLock(saveLocalRecords) : saveLocalRecords());
      // Everything above configures OpenClaw. On a Hermes device that left the
      // model running and unreachable: Settings said "configured" while the
      // chat's provider picker had never heard of it, because Hermes keeps its
      // own providers block. Register it there too — as an available provider,
      // not as the new default, since enabling a private fallback shouldn't
      // quietly take the device off the provider the customer chose.
      if ((ocProvider === "llamacpp" || ocProvider === "ollama") && (await getActiveHarness()) === "hermes") {
        try {
          await applyLocalAiToHermes({
            provider: ocProvider,
            // Hermes wants the bare model id, not the `llamacpp/…` qualified
            // form — matching the openclaw-absent branch above.
            model: config.defaultModel.replace(/^(?:llamacpp|ollama)\//, ""),
            // This branch runs on the `dual` SKU, where OpenClaw exists but
            // Hermes is the harness actually answering. Without carrying the
            // promotion through, "Switch to Gemma 4" moved OpenClaw's primary
            // and left Hermes pointed at its old provider — the same
            // configured-but-not-active split this change exists to remove,
            // reproduced on the one SKU that has both.
            makeDefault: shouldPromoteLocalToPrimary,
          });
        } catch (err) {
          // Non-fatal: the local model is configured and running either way.
          console.error("[ai-models/configure] Hermes local provider registration failed:", err);
        }
      }
    } else {
      // The picks map without the provider whose newest-model default this save
      // landed on, or null when it held no pick for it — nothing to write then.
      // The picks this save writes, from the map as it stands when they are
      // written: a ClawBox AI save waits for the provider-change lock, and an
      // owner's model pick recorded meanwhile (the chat's model route, under
      // the same lock) must not be replaced by this request's older snapshot.
      // Only this save's own changes apply to it — the account switch's
      // forgotten `clawai` pick, the pick it records, the default it forgets.
      const picksUpdate = (current: ExplicitModelPicks): Record<string, unknown> => {
        const base = { ...current };
        if (clawaiPicksToStore) delete base.clawai;
        if (explicitPickToRecord) {
          return { [EXPLICIT_MODEL_PICKS_KEY]: { ...base, [normalizeProviderId(ocProvider) ?? ocProvider]: explicitPickToRecord } };
        }
        const picksAfterDefaultSave = providerPickToForget ? picksWithoutProvider(base, providerPickToForget) : null;
        if (picksAfterDefaultSave) return { [EXPLICIT_MODEL_PICKS_KEY]: picksAfterDefaultSave };
        return clawaiPicksToStore ? { [EXPLICIT_MODEL_PICKS_KEY]: base } : {};
      };
      // A ClawBox AI token is written under the provider-change lock: a trial's
      // detached defaults (src/lib/trial-defaults.ts) read the token and write
      // it into a credential entry as one step under it, so the account change
      // lands before that read or after that write, never between them.
      const saveRecords = async () => setMany({
        ai_model_configured: true,
        ai_model_provider: ocProvider,
        ai_model_configured_at: new Date().toISOString(),
        ...(isClawAI ? { [CLAWBOX_AI_TOKEN_CONFIG_KEY]: clawboxAiToken } : {}),
        // NOT the badge and the plan: `clawaiAccountStamps` is written after
        // the openclaw.json commit below, for the reason given there.
        //
        // The owner named a model in this save (TASK-713), or this save linked a
        // different ClawBox AI account and the previous owner's pick goes with
        // it. Either way in the SAME batch as the other facts about the save, so
        // a token that landed and a pick that was remembered — or forgotten —
        // cannot come apart.
        ...picksUpdate(isClawAI
          ? explicitPicksFrom((await getAll())[EXPLICIT_MODEL_PICKS_KEY])
          : explicitPicksFrom(configStore[EXPLICIT_MODEL_PICKS_KEY])),
      });
      await (isClawAI ? withProviderChangeLock(saveRecords) : saveRecords());
      // The cloud save has landed — see `forgetLocalWasDefault`.
      await forgetLocalWasDefault();
      // A ClawBox AI save is the owner doing the thing a harness fault told
      // them to do.
      //
      // When a run dies because the harness could not get a model to answer,
      // the device remembers it and refuses new runs for a while so they do
      // not die the same way — and the message sent the owner HERE ("check
      // ClawBox AI is connected and that your plan covers the model the
      // harness asks for"). Landing back on a box that still refuses runs,
      // over a clock they were never shown, would make this route the one
      // place its own advice does not work. The fault is only evidence, and a
      // fresh credential is newer evidence.
      //
      // HERE, and not beside the refresh further down, because of the Hermes
      // hand-off immediately below: `applyClawaiToHermes` takes its OWN
      // before/after readiness pair and does its own refresh, and a fault
      // still standing when it reads "after" keeps readiness false — so it
      // asks for no reload, and `appliedToHermes` then suppresses the fallback
      // refresh as well. The save would report a ready box whose agent has
      // none of the three coding_agent_* tools. Clearing first means both
      // paths see the same box.
      if (isClawAI) await forgetCodingHarnessFault();
      // THE DUAL SKU, where OpenClaw exists and HERMES is the harness actually
      // answering. Everything above configured OpenClaw, exactly as it does on
      // the flagship box — and on this one that left the credential invisible
      // to the agent the owner is talking to: Hermes keeps its own provider
      // catalogue, its own image backend and its own speech slot, so
      // `ai_set_provider("clawai")` went on answering "That provider is not set
      // up on this device" over a token the owner had just pasted. The Hermes
      // branch above cannot cover it — `openclawIsAbsent()` is
      // `readEdition() === "hermes"`, so a dual box never reaches it (TASK-577)
      // — and this is the same shape the LOCAL model case above already carries
      // through `applyLocalAiToHermes`, for the same SKU and the same reason.
      //
      // Non-fatal: OpenClaw is configured either way and the credential is on
      // disk, so a Hermes write that fails must not turn a save that landed
      // into an error. It is LOUD, though — the agent's own view is what the
      // owner will judge the save by.
      if (isClawAI && (await getActiveHarness()) === "hermes") {
        try {
          await applyClawaiToHermes(
            clawboxAiToken,
            resolvedClawboxTier ?? CLAWBOX_AI_DEFAULT_TIER,
            {
              // The token was written in the batch above, so the apply's own
              // reads of both facts would answer about THIS save rather than
              // the state before it: `ready` would be true whatever the box
              // looked like a moment ago (no reload), and `accountChanged`
              // false on every real link (the previous owner's model pick
              // applied to the new account). Both are the snapshots this route
              // already holds — the same pair `/setup-api/hermes/clawai`
              // passes, for the same reason.
              codingAgentReadyBefore,
              previousClawaiToken,
              // The PORTAL's answer, which only this route has; the plan is
              // written beside the tier and deleted with it.
              portalPlan,
              // NOT the voice. `applyClawaiToHermes` picks Hermes' cloud voice
              // for a box that has none, which is right when the box's own
              // harness is being linked — it is how a hermes box gets one — and
              // wrong to decide HERE: on the dual SKU the cloud-voice question
              // is open with the owner, and a save made for the credential must
              // not settle it as a side effect. Before this arm existed a dual
              // box could not reach that writer from this route at all, and it
              // still cannot.
              selectCloudVoice: false,
            },
          );
          // The apply performs the coding-agent, provider and image refreshes
          // itself, from ITS before/after pair — so the block below must not
          // ask for a second global reload, which respawns every MCP child and
          // invalidates the model's prompt cache again.
          appliedToHermes = true;
        } catch (err) {
          console.error(
            "[ai-models/configure] ClawBox AI is configured for OpenClaw but Hermes did not take it:",
            err instanceof ClawaiApplyError ? err.message : err,
          );
          hermesWarning =
            "Saved, but the on-device agent has not taken the credential yet — open Settings → AI and save again.";
        }
      }
    }

    // The credential is on disk, so ask the agent to rebuild its tool list if
    // — and only if — this save is what made the coding agent usable. Only that
    // direction is live here: `getConfiguredClawboxAiToken` falls back to the
    // stored token and an empty one is refused with a 400 long before this, so
    // a ClawBox AI save can never CLEAR `clawaiConnected`. The guard is the
    // helper's either way: a reload respawns every
    // MCP child and invalidates the model's prompt cache, so a re-save of a
    // token the box already held must not buy one. Best effort by design; the
    // owner's save has already landed and an edition with no dashboard to ask
    // re-probes at the next respawn on its own.
    if (codingAgentReadyBefore !== undefined && !appliedToHermes) {
      const readyAfter = await codingAgentReady();
      if (readyAfter !== undefined) {
        await refreshCodingAgentToolsIfReadinessChanged(codingAgentReadyBefore, readyAfter);
      }
    }

    // Connecting a provider is the owner saying "use this one": a provider the
    // switch had turned off comes back on, or the save below would route the
    // chat to something the provider list still shows as switched off.
    // Non-fatal — the switch is bookkeeping, the credential write is the save.
    try {
      // It ANSWERS rather than throwing when the provider list has no such row
      // (`readProviderStatus` on Hermes asks the dashboard, which the apply
      // above may have just restarted), so the result has to be read or a
      // provider the owner just connected stays on the disabled list in
      // silence.
      const reEnabled = await setProviderEnabled(ocProvider, true);
      if (!reEnabled.ok) {
        console.error(`[ai-models/configure] could not re-enable ${ocProvider}: ${reEnabled.kind}`);
      }
    } catch (err) {
      console.error("[ai-models/configure] could not re-enable the provider:", err instanceof Error ? err.message : err);
    }

    // 7. For ClawBox AI (DeepSeek) or Ollama, define a custom provider in openclaw.json
    // and set models.mode=replace so the gateway uses our definition.
    if (isClawAI) {
      // ONE provisioning pass, not two. This used to call configureClawboxAi()
      // and then ensureFallbackModel(), which — with no local model to fall
      // back to, which is the normal case — called configureClawboxAi() a
      // SECOND time for the sole purpose of writing
      // `agents.defaults.model.fallbacks`. Every write in it therefore paid the
      // CLI's ~8 s cold start twice. Decide the fallback first and hand both
      // that decision and `models.mode` to the single pass, so the whole
      // ClawBox AI provisioning is one `config set --batch-json` (TASK-483).
      const localFallback = await pickLocalFallbackModel(config.defaultModel, undefined);
      // ClawBox AI is the primary here and the core skips the primary, so alone
      // it is no fallback: the other connected providers' models join it.
      const backups = localFallback ? [] : await readBackupChatModels(config.defaultModel);
      // The two fallback outcomes keep the fatality they had when they lived in
      // ensureFallbackModel: a local fallback was written before its try block
      // and so was fatal, while the ClawBox AI one was written inside it and so
      // only warned. Inherited, not chosen — batching them must not quietly
      // change either.
      const fallbackGroup: ConfigSetGroup = localFallback
        ? {
            ops: [[
              "agents.defaults.model.fallbacks",
              JSON.stringify([localFallback]),
              "--json",
            ]],
            onApplied: () =>
              console.log(`[AI Config] Configured local fallback model: ${logSafe(localFallback)}`),
          }
        : {
            ops: [["agents.defaults.model.fallbacks", JSON.stringify([CLAWBOX_AI_MODEL]), "--json"]],
            onApplied: () => console.log("[AI Config] Configured ClawBox AI as fallback model"),
            onError: (err) =>
              console.warn(
                "[AI Config] Failed to configure fallback model:",
                err instanceof Error ? logSafe(err.message) : err,
              ),
          };
      // Its own group: a backup the core refuses must not keep the stale list.
      const backupGroup: ConfigSetGroup | null = backups.length > 0
        ? {
            ops: [
              ...enableProviderPluginOps(backups),
              ["agents.defaults.model.fallbacks", JSON.stringify([CLAWBOX_AI_MODEL, ...backups]), "--json"],
            ],
            onApplied: () => console.log("[AI Config] Added the other connected providers as fallback models"),
            onError: fallbackGroup.onError,
          }
        : null;
      const speechKeyGroup = await clawaiSpeechKeyRefresh(previousClawaiToken, clawboxAiToken);
      const clawboxAiConfigured = await configureClawboxAi(
        false,
        clawboxAiToken,
        {
          requiredOps: [["models.mode", "merge"]],
          groups: [fallbackGroup, backupGroup, speechKeyGroup].filter((group): group is ConfigSetGroup => group !== null),
          // Answered HERE, from the snapshot taken before this request's own
          // `setMany` — see the field's docblock. `previousClawaiToken` is the
          // same value the ClawKeep account-switch guard below reads, so a
          // re-link cannot be a credential change for one of them and not the
          // other.
          credentialChanged: clawboxAiToken !== previousClawaiToken,
        },
      );
      if (!clawboxAiConfigured) {
        // Unreachable in practice — the handler already 400s when ClawBox AI
        // has no token — but keep the old shape rather than silently leave a
        // stale fallback naming a provider this box no longer has.
        await runConfigSetBatch([["models.mode", "merge"]]);
        await ensureFallbackModel(config.defaultModel, undefined, clawboxAiToken);
      }
      console.log(`[AI Config] Set ClawBox AI provider in openclaw.json via proxy ${CLAWBOX_AI_PROXY_URL}`);

      // Account-switch safety: ClawKeep pairs separately and is bound to its
      // own token (the portal resolves token -> account -> storage prefix), so
      // after switching ClawBox AI accounts it would keep backing up to the
      // OLD account's cloud storage. When the clawai token changes from a
      // previously-stored one, the user has switched accounts — unpair ClawKeep
      // locally so it re-pairs against the current account. The clawai token is
      // opaque (no embedded account id), so a changed token is the only signal
      // available; in this flow that means the account changed.
      if (previousClawaiToken && previousClawaiToken !== clawboxAiToken) {
        try {
          // clearStats: the old account's backup history doesn't belong to the
          // new account, so wipe it rather than leave it on the dashboard.
          await unpairClawKeep({ clearStats: true, accountSwitch: true });
          console.log("[AI Config] ClawBox AI account changed — unpaired ClawKeep so it reconnects to the new account");
        } catch (err) {
          console.error("[AI Config] Failed to unpair ClawKeep after account change:", err);
        }
      }
    } else if (isOllama) {
      const modelName = config.defaultModel.replace(/^ollama\//, "");
      const providerDef = JSON.stringify({
        baseUrl: getLocalAiProxyBaseUrl("ollama"),
        api: "ollama",
        apiKey: getLocalAiToken(),
        models: [{
          id: modelName,
          name: modelName,
          reasoning: false,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: OLLAMA_CONTEXT_WINDOW,
          maxTokens: OLLAMA_MAX_TOKENS,
        }],
      });
      await runConfigSetBatch([
        ["models.providers.ollama", providerDef, "--json"],
        ["models.mode", isLocalScope ? "merge" : "replace"],
      ]);
      await ensureFallbackModel(shouldPromoteLocalToPrimary ? config.defaultModel : (isLocalScope ? null : config.defaultModel), config.defaultModel);
      // Ensure Ollama service has memory optimizations (q8_0 KV cache, flash attention)
      try {
        await runCommand("sudo", ["/usr/local/libexec/clawbox/optimize-ollama.sh"]);
      } catch (err) {
        // Non-fatal: Ollama will still work, just use more memory
        console.warn("[AI Config] Failed to optimize Ollama service:", err instanceof Error ? logSafe(err.message) : err);
      }
      console.log(`[AI Config] Set ollama provider in openclaw.json: ${logSafe(modelName)} (context=${OLLAMA_CONTEXT_WINDOW}, mode=replace)`);
    } else if (isLlamaCpp) {
      const modelName = config.defaultModel.replace(/^llamacpp\//, "");
      // Thinking per request, off unless asked (LLAMACPP_REASONING_COMPAT) —
      // keys of a 2026.10+ core; an older or unreadable one gets the old row.
      const localReasoning = await installedOpenclawCoreAtLeast(2026, 10);
      const providerDef = JSON.stringify({
        baseUrl: getLlamaCppProxyBaseUrl(),
        api: "openai-completions",
        apiKey: getLocalAiToken(),
        models: [{
          id: modelName,
          name: modelName,
          reasoning: localReasoning,
          ...(localReasoning ? { compat: LLAMACPP_REASONING_COMPAT } : {}),
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: llamaCppContextWindow,
          maxTokens: llamaCppMaxTokens,
        }],
      });
      // A reasoning row defaults to `medium` in the core: `off` is the model's
      // own default unless the owner already set one.
      const thinkingDefault = (configBeforeSave?.agents?.defaults as { models?: Record<string, { params?: { thinking?: unknown } }> } | undefined)
        ?.models?.[`llamacpp/${modelName}`]?.params?.thinking;
      await runConfigSetBatch([
        ["models.providers.llamacpp", providerDef, "--json"],
        ["models.mode", isLocalScope ? "merge" : "replace"],
        ...(localReasoning && thinkingDefault === undefined ? [llamaCppThinkingDefaultOp(`llamacpp/${modelName}`)] : []),
      ]);
      await ensureFallbackModel(shouldPromoteLocalToPrimary ? config.defaultModel : (isLocalScope ? null : config.defaultModel), config.defaultModel);
      console.log(`[AI Config] Set llama.cpp provider in openclaw.json: ${logSafe(modelName)} (context=${llamaCppContextWindow}, mode=replace)`);
    } else if (isOpenRouter) {
      // OpenRouter has no native OpenClaw adapter, so without this explicit
      // provider entry the chat turn silently returns usage 0/0/0 — and no
      // OAuth flow either (it is absent from OAUTH_PROVIDERS), so every save
      // that reaches here is key-based and keeps the override.
      const openrouterWroteOverride = await applyCloudProviderTransport({
        provider: "openrouter",
        baseUrl: "https://openrouter.ai/api/v1",
        apiKey: normalizedApiKey,
        authMode,
        defaultModel: config.defaultModel,
        curatedModels: OPENROUTER_CURATED_MODELS,
      });
      console.log(`[AI Config] Set openrouter provider (${openrouterWroteOverride ? "openai-compat" : "native plugin, subscription auth"}): ${logSafe(config.defaultModel)}`);
    } else if (isGoogle) {
      // Native google plugin registers Gemini models but its 2026.6.8 auth
      // fails at call time (runs fall back with reason=auth). Route through
      // Google's OpenAI-compat endpoint instead — for the SUBSCRIPTION
      // (Gemini Code Assist OAuth) sign-in too. Google is the one sibling of
      // the anthropic bug fixed here, and it is deliberately left alone: see
      // `routesSubscriptionNatively` for why taking its override away without
      // a device to prove the native route on would repeat the same mistake.
      const googleWroteOverride = await applyCloudProviderTransport({
        provider: "google",
        baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
        apiKey: normalizedApiKey,
        authMode,
        defaultModel: config.defaultModel,
        curatedModels: GOOGLE_MODELS,
      });
      console.log(`[AI Config] Set google provider (${googleWroteOverride ? "openai-compat" : "native plugin, subscription auth"}): ${logSafe(config.defaultModel)}`);
    } else if (isAnthropic) {
      // With an API KEY: the native anthropic plugin reads a per-agent sqlite
      // auth store that ClawBox's file auth profile doesn't populate, so it
      // fails with "No API key found" at call time — route through Anthropic's
      // OpenAI-compat endpoint with the key inline instead.
      //
      // With a Claude Pro/Max SUBSCRIPTION: that same override is what made
      // every turn 429. applyCloudProviderTransport keeps the two apart; see
      // its doc comment for the transport proof.
      const anthropicWroteOverride = await applyCloudProviderTransport({
        provider: "anthropic",
        baseUrl: "https://api.anthropic.com/v1",
        apiKey: normalizedApiKey,
        authMode,
        defaultModel: config.defaultModel,
        curatedModels: ANTHROPIC_MODELS,
      });
      console.log(`[AI Config] Set anthropic provider (${anthropicWroteOverride ? "openai-compat" : "native plugin, subscription auth"}): ${logSafe(config.defaultModel)}`);
    } else {
      // Switching away from Ollama/ClawBox AI — reset models.mode so cloud providers
      // auto-detect their model catalog normally.
      //
      // xAI lands here ON PURPOSE, beside the OpenAI API key, rather than in an
      // `applyCloudProviderTransport` branch like google and openrouter. Those
      // two get an openai-compat override because their native route could not
      // be made to work (openrouter has no plugin; google's plugin failed auth
      // at call time). xAI's is a bundled, enabled-by-default plugin that takes
      // the key from the agent auth store `paste-api-key` just wrote, on its own
      // `openai-responses` transport — an override here would pin it to
      // `openai-completions` with the key frozen inline and shadow the plugin's
      // own catalogue. NOT YET PROVEN ON A DEVICE with a real xAI key; if the
      // plugin turns out to fail at call time the way google's did, the
      // override is the fallback, and it would also need `xai` in chat/model's
      // OPENAI_COMPAT_PROVIDERS.
      await configWriteBoundary(
        // Non-fatal: merge is the default behavior anyway
        { onError: () => {} },
        () => runCommand(OPENCLAW_BIN, [
          "config", "set", "models.mode", "merge",
        ]),
      );

      await ensureFallbackModel(config.defaultModel);
    }

    // 8. Sweep every existing session's per-session override to the new
    //    primary model, tagged `source: "user"` so OpenClaw's per-turn
    //    model resolver returns early and doesn't flip the session back
    //    to the previous provider on the first message after the switch.
    //    Without this, a session that was bound to e.g. codex
    //    keeps routing to codex even after the user changes the
    //    primary provider to ClawBox AI / DeepSeek / etc. — the new
    //    default only seeds future sessions. Mirror of the sweep in
    //    /setup-api/chat/model (see PR #73 for context on why "user" is
    //    the only sticky source value).
    //
    //    Only sweep when this configure call actually set a new primary
    //    (skip for local-only local-AI setups that leave the primary
    //    alone).
    //
    //    RUN AT STEP 9, once the gateway serves this save — never here. A
    //    sign-in that went through the auth-profile migration stopped the
    //    gateway for `doctor` above, and a sweep run against it went into
    //    "Gateway not reachable (ECONNREFUSED)" and was swallowed as non-fatal
    //    — on a box (2026-09-18) the main session kept its old ClawBox AI pin
    //    while the box default became GPT-6 Astra, and every turn ran on the
    //    pin under a header that said Astra. And a gateway that has not applied
    //    the save yet may not know the model the sweep pins (a llama.cpp row
    //    this save just wrote). So the sweep follows the hot apply's
    //    acknowledgment, or the restarted gateway ANSWERING, not merely
    //    listening (TASK-1535).
    //
    //    Decided HERE, outside the closure, because step 9 has to know it: a
    //    save that will sweep nothing must never report a failed sweep about
    //    one that was never going to run.
    const sweepTarget = isLocalScope && !shouldPromoteLocalToPrimary
      ? null
      : parseFullyQualifiedModel(config.defaultModel);
    const sweepSessionsToPrimary = async (): Promise<boolean> => {
      if (!sweepTarget) return true;
      try {
        const result = await applyModelOverrideToAllAgentSessions({
          provider: sweepTarget.provider,
          modelId: sweepTarget.modelId,
          source: "user",
        });
        // An absent exception is NOT an outcome. On an OpenClaw 2 agent — the
        // sqlite store, which is every current box — a session the gateway
        // refuses is caught inside `patchChunk`, counted into `sessionsSkipped`
        // and logged, and the call returns normally; reading the `try` alone
        // answered 200 with no warning over chats that kept their old pin.
        //
        // `sessionsUpdated === 0` is deliberately NOT a failure: with nothing
        // skipped it means the box had no session to repoint (a fresh box, or
        // every candidate deliberately left alone), which is the ordinary case
        // and not something to warn an owner about.
        if (result.sessionsSkipped > 0) {
          console.warn(
            `[configure] The gateway would not re-point ${result.sessionsSkipped} session(s); they keep their previous model`,
          );
          return false;
        }
        return true;
      } catch (err) {
        // The default change above still takes effect for brand-new sessions;
        // an open chat keeps its pin until the owner picks again. Said in the
        // answer (step 9), never only here.
        console.error("[configure] Failed to sweep session overrides:", err);
        return false;
      }
    };
    let sessionSweepFailed = false;

    // 8b. The OFF half of the gate: switch the anthropic plugin off only when
    //     nothing on the box could use it — the primary is elsewhere AND no
    //     usable Anthropic credential remains (the ON half rode in the primary
    //     batch at step 3). See setProviderPlugins for the catalog measurement
    //     behind the rule.
    let flippedProvider: string | null = null;
    if (!isLocalScope || shouldPromoteLocalToPrimary) {
      const primaryProvider = config.defaultModel.split("/", 1)[0];
      // Same gate, same rule: it returns the provider whose plugin it flipped,
      // which is a catalogue change for THAT provider — not for the one this
      // save is about, which step 8c counts below. Announced after the commit
      // below, once the flip is in the file.
      flippedProvider = await setProviderPlugins(primaryProvider);
    }

    // THE ONE WRITE (TASK-1535): everything steps 3 to 8b staged lands here,
    // as one exact `config.patch` the running gateway validates as a whole and
    // applies once — or, when it cannot, one write at a time inside the same
    // boundaries, as before. A failure no boundary takes is this save's 500.
    await configWrites.commit();
    // The ClawBox AI badge and plan are recorded HERE, once openclaw.json —
    // where the status poll reads the credential from — holds the token they
    // describe. Recorded in step 6 they were on file seconds before that token
    // was, and a status poll in between asked the portal about the PREVIOUS
    // account's token and wrote its tier and plan back over them: after a
    // sign-in to another account the desktop went on showing the old
    // account's profile whenever the portal could not be asked. The
    // generation bump refuses the writes of a poll still out about that token
    // (it read the token before this commit); what such a poll wrote earlier,
    // the batch below overwrites.
    if (isClawAI && !isLocalScope) {
      if (clawaiPlanIsForAnotherAccount) noteClawaiCredentialReplaced();
      await setMany(clawaiAccountStamps);
    }
    // Through the gateway, the CLI's catalogue check did not run on a primary
    // this save changed. The list is then the only opinion there is.
    const primaryBeforeSave = (configBeforeSave?.agents?.defaults as { model?: unknown } | undefined)?.model;
    const primaryWasBefore = typeof primaryBeforeSave === "string"
      ? primaryBeforeSave
      : (primaryBeforeSave as { primary?: unknown } | undefined)?.primary;
    if (
      configWrites.committedAs === "gateway"
      && primaryIdx !== -1
      && !unvalidatedPrimaryWarning
      && primaryWasBefore !== config.defaultModel
    ) {
      unvalidatedPrimaryWarning = await primaryInNoListWarning(config.defaultModel, "unchecked");
    }
    if (flippedProvider) notifyProviderSetChanged(flippedProvider);

    // 8c. Kick off a catalog refresh for the just-configured provider so
    //     the picker shows the full live model list instead of whatever
    //     the boot-time warmup found before the user added their API key.
    //     Without this, a device that adds Anthropic / OpenAI / etc. credentials
    //     after first boot stays stuck on the pre-auth snapshot — which is
    //     often a single fallback entry or empty — until the next service
    //     restart. The refresh runs out-of-band; we don't await it. Single-
    //     flight guarded inside refreshInBackground, so concurrent configure
    //     calls collapse to one openclaw fork.
    //
    //     `notifyProviderSetChanged` owns the openclaw-id mapping and the
    //     catalogue-membership test, so this call site does not repeat them.
    //     It COUNTS the change — the plugin was switched on and the credential
    //     written one step above, so any earlier pre-auth enumeration and any
    //     backoff it recorded describe a box that no longer exists. A client's
    //     `?refresh=1` cannot count it; only a write can.
    notifyProviderSetChanged(ocProvider);
    //     And the models this account was refused on are asked again: a save of
    //     the credential is what an owner does after adding credit, and a mark
    //     would otherwise keep the model out of the picker for the rest of its
    //     day (src/lib/provider-model-availability.ts). Fail-soft bookkeeping.
    if (followsNewestModel(ocProvider)) await forgetUnavailableModels(ocProvider);

    // 8d. Did this save flip `models.mode`? Then every recorded model COUNT was
    //     taken under a rule that no longer holds — under `replace` the core
    //     serves the configured rows alone, which is how google goes from ten
    //     models to none — so none of them may keep a Providers row hidden.
    //     Forgetting them shows every row again at once, at the cost of one
    //     small file write and no enumeration at all; each provider records the
    //     new truth on the next refresh that happens for its own reasons.
    //     Compared against the config as it is NOW, so a write that did not
    //     land counts for nothing.
    if ((await readModelsMode()) !== modelsModeBefore) await forgetProviderEnumerations();

    // Codex 2026.6.x reads its ChatGPT session from the Codex CLI's own
    // ~/.codex/auth.json, which gateway-pre-start.sh synthesizes from this
    // OAuth profile (write-if-missing). On an explicit (re)login, clear the
    // stale file so the restart below regenerates it with the fresh token —
    // a ChatGPT sign-in always restarts at step 9, because it went through the
    // `doctor --fix` stop above — and afterward the Codex app-server owns its
    // own refresh, so we don't touch it again.
    //
    // Every agent's `codex-home/auth.json` goes with it. That file is the
    // Codex app-server's own CODEX_HOME copy, and scripts/codex-auth-mirror.js
    // deliberately refuses to overwrite one holding a refresh token core does
    // not have: overwriting a live app-server rotation with core's spent copy
    // is what burnt the token family in #278. On a 2026.8 box that script can
    // no longer write core's store back (the per-agent `auth_profile_store`
    // row holds zero profiles after `doctor --fix`), so a diverged file never
    // leaves that state — it keeps the PREVIOUS account's token for the life of
    // the box and the sync timer warns about it every ten minutes, advising a
    // re-login that did not clear it. A sign-in is the one moment the account
    // genuinely changes, which makes it the only place the divergence can be
    // settled without guessing.
    if (isChatgptSubscription) {
      const agentsRoot = path.join(OPENCLAW_HOME_DIR, "agents");
      const agentIds = await fs.readdir(agentsRoot).catch((err: unknown) => {
        // Not fatal — the sign-in itself succeeded — but a box that could not
        // be enumerated keeps its stale codex-home mirrors, and that state is
        // otherwise invisible: `force: true` swallows ENOENT, not EACCES.
        console.warn("[configure] Could not enumerate agent dirs to clear stale Codex mirrors:", err instanceof Error ? logSafe(err.message) : err);
        return [] as string[];
      });
      const staleMirrors = [
        path.join(CLAWBOX_HOME_DIR, ".codex", "auth.json"),
        ...agentIds.map((id) => path.join(agentsRoot, id, "agent", "codex-home", "auth.json")),
      ];
      await Promise.all(
        staleMirrors.map((file) =>
          fs.rm(file, { force: true }).catch((err: unknown) => {
            console.warn("[configure] Could not clear a stale Codex mirror:", logSafe(file), err instanceof Error ? logSafe(err.message) : err);
          }),
        ),
      );
      // The same sign-in serves coding runs (TASK-3850): an access-token-only
      // copy the mirror keeps — the gateway stays the one refresher — and
      // OpenAI connected for coding. Default provider and role pins stay.
      // Never throws.
      const { connectOpenAIForCoding } = await import("@/lib/coding-agent");
      await connectOpenAIForCoding();
    }

    // (The OAuth doctor migration runs right after the store write in step 1
    // — see the subscription branch — so nothing here executes against an
    // un-migrated auth store.)

    // 9. Make the running gateway serve this save — WITHOUT restarting it
    //    wherever the core can apply the save live (TASK-1535).
    //
    //    This step used to restart clawbox-gateway on every save, "so it picks
    //    up the new auth profile and model". The pinned core does both by
    //    itself: its config reload (`hybrid`, the default) hot-applies agents,
    //    models, auth.profiles, auth.order and plugins.entries.*, and the CLI
    //    paste that wrote the credential asks the running gateway to rebuild its
    //    auth state (`models.authRefresh`). The restart cost every save 50-60 s
    //    of dead chat, and one measured on a board took 125 s and then told the
    //    owner the gateway "did not come back".
    //
    //    So the restart is kept for what still needs one, and nothing else:
    //      - the gateway was STOPPED above for the `doctor --fix` credential
    //        migration (the OAuth sign-ins: Claude's, ChatGPT's, Google's — not
    //        xAI's, which its plugin stores, and not the ClawBox AI device
    //        login, which pastes an API key); systemd does not start a
    //        stopped unit by itself, and the ChatGPT sign-in's Codex mirrors
    //        are regenerated by the boot script on that start;
    //      - plugin code was installed (the ClawBox AI provider plugin);
    //      - a setting only a restart applies changed — `gateway.auth.*` when
    //        the token is rotated, and anything the core's reload table does not
    //        name (`restartRequiredPaths` diffs openclaw.json against the
    //        snapshot taken before step 1).
    //    Everything else waits, bounded, for the gateway to report the new
    //    config revision applied, then sweeps the open chats. A gateway that
    //    does not confirm in time is restarted after all: the restart is the
    //    fallback, never a step skipped on hope.
    const configAfterSave = await Promise.resolve()
      .then(() => readOpenClawConfig())
      .catch(() => ({} as OpenClawConfig));
    const restartReasons: string[] = [];
    if (gateway.state === "stopped-for-doctor") {
      restartReasons.push("it was stopped for the credential migration");
    }
    if (providerPluginInstalled) {
      restartReasons.push("a provider plugin was installed");
    }
    const restartPaths = restartRequiredPaths(configBeforeSave ?? {}, configAfterSave ?? {});
    if (restartPaths.length > 0) {
      restartReasons.push(`restart-only settings changed (${restartPaths.join(", ")})`);
    }

    // Resolves once the gateway serves the save and answers RPCs: at once for a
    // hot apply, after the restart otherwise. What has to follow the gateway —
    // the session sweep on a restart, the cloud defaults below — chains on it.
    let gatewayBack: Promise<boolean> = Promise.resolve(true);
    let gatewayRestarting = false;
    if (restartReasons.length === 0) {
      const hot = await awaitGatewayHotApply({
        baseline: gatewayBaseline,
        configChanged: diffConfigPaths(configBeforeSave ?? {}, configAfterSave ?? {}).length > 0,
        // Every OpenClaw save reaching this step has written a credential or a
        // selection through the CLI (the paste at step 1 or in the ClawBox AI
        // pass), and `models.authRefresh` is the core's call for exactly that.
        credentialsWritten: true,
      });
      if (hot.applied) {
        console.log(`[configure] the gateway applied the save without a restart (${hot.how})`);
        // Awaited: the chat the owner returns to is the one being re-pointed,
        // and a sweep that could not run is said in this answer.
        if (sweepTarget) sessionSweepFailed = !(await sweepSessionsToPrimary());
      } else if (hot.why === "gateway-restarting") {
        // The core took the save as one only a restart applies and is doing it
        // itself (hybrid mode). A second restart of ours would only make it
        // longer; follow that one instead.
        console.log("[configure] the gateway is restarting by itself to apply the save");
        gatewayRestarting = true;
        gatewayBack = waitForGatewayRpcReady(gatewayReadyWaitMs() * 2).catch(() => false);
      } else {
        restartReasons.push(`the gateway did not confirm the change (${hot.why})`);
      }
    }
    if (restartReasons.length > 0) {
      console.log(`[configure] restarting the gateway: ${restartReasons.join("; ")}`);
      gateway.state = "restart-issued";
      try {
        // ANSWERED EARLY. The request returns once systemd has taken the restart;
        // the page waits for the gateway itself (`gatewayRestarting` below, and
        // /setup-api/gateway/health, which reports a restart still in flight as
        // unavailable). Holding the request through the stop, the pre-start and
        // the core start-up is what ran it past the ~100 s the tunnel in front
        // of this box allows — and what turned a save that had landed into
        // "gateway did not come back".
        //
        // `back` waits twice the port budget for the RPC behind it, because
        // nobody is holding a request open for it; derived from the same
        // operator knob (`gatewayReadyWaitMs`, `GATEWAY_READY_WAIT_MS`).
        const restart = await restartGatewayAnsweringEarly();
        gatewayRestarting = true;
        gatewayBack = restart.back;
        // The sign-in's hold on the gateway goes with the restart: released
        // once the gateway answers (or its wait ran out), so the account
        // pool's next window does not stop a gateway that is still coming up
        // with the new sign-in. Attached FIRST, so everything chained on
        // `gatewayBack` below runs with the hold already gone.
        const releaseHold = gateway.releaseHold;
        gateway.releaseHold = undefined;
        if (releaseHold) void Promise.resolve(restart.back).then(releaseHold, releaseHold);
      } catch (err) {
        // A restart that was REFUSED (a masked unit during an update, a missing
        // one): nothing is coming, and the owner does have to act. The provider,
        // the credential and the model are all written by now.
        console.error("[configure] Gateway restart failed after configuring", ocProvider, ":", err instanceof Error ? logSafe(err.message) : err);
        return NextResponse.json(
          { error: "AI model configured but gateway failed to restart. Try rebooting the device." },
          { status: 502 },
        );
      }
    }
    if (gatewayRestarting && sweepTarget) {
      // The sweep follows the restarted gateway ANSWERING, with nobody waiting
      // on it: the answer below has already gone out. `.catch` on it — this
      // file's rule for every detached call, and under Node an unhandled
      // rejection is a dead process.
      void gatewayBack
        .then((ready) => (ready ? sweepSessionsToPrimary() : false))
        .then((swept) => {
          if (!swept) {
            console.warn("[configure] open chats could not be re-pointed after the restart; they keep their previous model");
          }
        })
        .catch((err) => {
          console.warn(
            "[configure] the deferred session sweep could not run:",
            err instanceof Error ? logSafe(err.message) : err,
          );
        });
    }

    // THE CLOUD DEFAULTS (the owner's decision of 2026-09-14). A ClawBox AI
    // save is the moment the box either gains a subscription or changes the one
    // it has, and the cloud voice, cloud transcription and cloud embeddings all
    // follow from what that subscription covers. Asked for HERE, after step 9,
    // because two of the three writes go through the openclaw CLI and the
    // entry for the cloud voice is written by `gateway-pre-start.sh` when a
    // restart brings the gateway back.
    //
    // Best effort, and never awaited for its answer: the save has landed, and
    // the applier's own contract is that it never rejects and never demotes.
    // The boot hook runs the same pass 45 s into every start, so a box this
    // misses is put right by its next restart rather than left behind.
    //
    // DETACHED, which is what the paragraph above always claimed and the code
    // did not do: it `await`ed. The applier walks three capabilities in series —
    // the embedder probe waits up to 8 s on its own, and each openclaw CLI write
    // behind it costs 10–12 s normally against a 30 s timeout — so the full
    // timeout path held this response for minutes while the first-boot wizard
    // sat on a save that had already landed. Nothing in the answer depends on
    // it, and the boot hook re-runs the same pass 45 s into every start.
    //
    // AFTER THE GATEWAY ANSWERS (`gatewayBack`: at once after a hot apply, once
    // the restarted gateway answers otherwise). A restart is answered before it
    // is over, and the applier's openclaw.json writes (voice provider, memory
    // embedder) used to land while the gateway was still starting. The
    // gateway treats a config that changes under its startup migrations as
    // unusable and exits with EX_CONFIG (78), which the unit deliberately does
    // not restart — a freshly linked box finished the wizard with no gateway
    // and no chat until something restarted it by hand. Waiting costs nothing
    // here (the request has already been answered); a gateway that never comes
    // back inside the budget gets the same attempt as before.
    if (isClawAI) {
      // Started inside a promise so even a synchronous throw from the wait
      // stays on this detached chain and never reaches the answer.
      void Promise.resolve()
        .then(() => gatewayBack)
        .catch(() => false)
        .then(() => import("@/lib/clawai-cloud-defaults"))
        .then(({ applyClawaiCloudDefaults }) =>
          applyClawaiCloudDefaults({
            trigger: "link",
            // The credential may be a different account's, so anything this box
            // has learned about what the last one could reach is about somebody
            // else.
            credentialChanged: previousClawaiToken !== clawboxAiToken,
          }),
        )
        .catch((err) => {
          // The save has LANDED by the time this runs. An unhandled rejection
          // here would report a box that is configured as one that is not.
          console.warn(
            "[configure] could not apply the ClawBox AI cloud defaults:",
            err instanceof Error ? logSafe(err.message) : err,
          );
        })
        .then(() => alignChannelAudio());
    } else {
      void Promise.resolve()
        .then(() => gatewayBack)
        .catch(() => false)
        .then(() => alignChannelAudio());
    }

    // Configuration fully applied — now consume the OAuth handoff file (if any).
    // Deferring the unlink to here means a failure that returned EARLY left the
    // file intact, so the client can retry within the TTL. A gateway that is
    // still restarting is not one of those: it falls through to here and
    // consumes the file, which is right — the configure landed, and a retry
    // would redo a completed save.
    if (pendingHandoffTokensPath) {
      await fs.unlink(pendingHandoffTokensPath).catch(() => {});
    }

    // A sweep that could not run is said, never swallowed: the box default IS
    // the new model, but a chat already open keeps the model it was pinned to
    // until the owner picks again in its header.
    const sessionSweepWarning = sessionSweepFailed
      ? "Saved, but a chat that was already open keeps its previous model — pick the model again in its header."
      : undefined;
    const warning = [chatgptOrderWarning, unvalidatedPrimaryWarning, toolSearchWarning, hermesWarning, sessionSweepWarning]
      .filter(Boolean)
      .join(" ");
    return NextResponse.json({
      success: true,
      ...(warning ? { warning } : {}),
      // The save landed and the gateway is coming back from a restart this
      // answer did not wait for. Settings holds its "Restarting gateway" row
      // until /setup-api/gateway/health says it is back, and shows the notice
      // only if it is not back within its own wait; callers that do not wait
      // can show it as it is. Not a warning: nothing failed.
      ...(gatewayRestarting ? { gatewayRestarting: true, restartingNotice: GATEWAY_RESTARTING_NOTICE } : {}),
      // The plan may have moved while the model deliberately did not (TASK-713).
      // Reported so the plan card can say so, rather than answering 200 over a
      // screen where nothing appears to have happened.
      ...(explicitPickKept ? { explicitPickKept: true, model: config.defaultModel } : {}),
    });
  } catch (err) {
    // The one refusal that is not a failure: the save was REFUSED before
    // anything was written, and the owner can act on it. Its own status and
    // code, and the sentence names the credential slot so the Terminal
    // instruction can be followed literally. Answered before the sanitising
    // branch below, which would otherwise turn it into "check your
    // credentials" over a key that is perfectly good (TASK-662).
    if (err instanceof SignInWouldBeLostError) {
      console.warn(
        `[configure] refused an API key that would replace the sign-in at ${err.profileId}`,
      );
      return NextResponse.json(
        {
          error: "This box is signed in to that provider, and the sign-in is stored in the same "
            + `credential slot (${err.profileId}). Saving an API key here would delete it. `
            + "Remove the sign-in first — in the Terminal: "
            // Unpinned, exactly as the guard read and the paste wrote: the
            // core resolves the same agent for all three, and naming one here
            // would send the owner at a store none of them touched. Argument
            // order is the command's own
            // (`models auth logout [options] <profileId>`, read from its
            // --help on 2026.8.1).
            + `openclaw models auth logout ${err.profileId}`
            + " — then paste the key.",
          code: "sign_in_would_be_lost",
          profileId: err.profileId,
        },
        { status: 409 },
      );
    }
    // ClawBox AI's slot could not be taken over. Its own sentence, because the
    // generic one below ("check your credentials") is wrong over a token the
    // portal just issued, and the device-login finaliser relays this text to
    // the wizard as it is.
    if (err instanceof ClawboxAiSlotHeldError) {
      console.warn(`[configure] the sign-in at ${err.profileId} could not be taken over for ClawBox AI`);
      return NextResponse.json(
        {
          error: "ClawBox AI could not replace an older sign-in stored in its credential slot "
            + `(${err.profileId}). Remove it in the Terminal: `
            + `openclaw models auth logout ${err.profileId} — then connect ClawBox AI again.`,
          code: "clawai_slot_held",
          profileId: err.profileId,
        },
        { status: 409 },
      );
    }
    // Never surface the raw error: it can carry CLI internals and filesystem
    // paths. Log it server-side for diagnosis and return a generic, actionable
    // message (mirrors the sanitized gateway-restart branch above).
    console.error(
      "[configure] Failed to configure AI model:",
      err instanceof Error ? logSafe(err.message) : err,
    );
    // Classify so the message matches the cause. A local on-device model has no
    // credentials, and an edition without the openclaw binary is not something
    // the user can fix by re-checking a key — "check your credentials" is wrong
    // and un-actionable for both.
    const isLocalRequest =
      requestScope === "local" || requestProvider === "ollama" || requestProvider === "llamacpp";
    let message: string;
    if (err instanceof OpenclawUnavailableError) {
      message = "This action isn't available on this edition.";
    } else if (isLocalRequest) {
      message = "Couldn't set up the on-device model. Please try again.";
    } else if (clawaiDeviceLogin) {
      // The owner typed nothing, so "check your credentials" would send them
      // back to a sign-in that is not the problem. That the account and token
      // are fine is said only when the portal answered for this very token
      // above (one it refuses never gets here: `clawai_token_rejected`); a save
      // with no key of its own keeps the sentence below. Support gets a
      // reference instead: the error's class and code, each kept only when it
      // is a bare identifier — never its message, which can carry paths and CLI
      // output. Logged as well, so the reference leads to the error line above.
      const name = err instanceof Error && /^[A-Za-z][A-Za-z0-9]{0,47}$/.test(err.name) ? err.name : "Unknown";
      const code = (err as { code?: unknown } | null | undefined)?.code;
      const suffix = (typeof code === "string" && /^[A-Za-z][A-Za-z0-9_]{0,31}$/.test(code))
        || (typeof code === "number" && Number.isInteger(code)) ? `-${code}` : "";
      const reference = `CLAWAI-SAVE-${name}${suffix}`;
      console.error(`[configure] ClawBox AI sign-in not saved, reference ${reference}`);
      message = "This box could not save the ClawBox AI sign-in. "
        + (clawaiTokenConfirmed ? "Your ClawBox AI account and token are fine. " : "")
        + `Try again; if it keeps failing, contact support with reference ${reference}.`;
    } else {
      message = "Failed to configure AI model. Please check your credentials and try again.";
    }
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
