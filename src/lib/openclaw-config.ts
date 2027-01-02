import fs from "fs/promises";
import { AsyncLocalStorage } from "node:async_hooks";
import {
  GatewayRpcError,
  GatewayWsUnavailableError,
  gatewayWsCall,
  gatewayWsPatchConfig,
} from "@/lib/openclaw-gateway-ws";
import { listAgentIds, readSessionEntries, sessionStorePath } from "./openclaw-session-store";
import { isPatchableSession, patchSessionModels, type GatewayRpcCall } from "./openclaw-session-model";
import { PAIRING_CODE_MS, clearPairingState, findPairingRequester, readAllPairingAllowEntries, readPairingAllowEntries, readPairingRequests } from "./openclaw-state-store";
import { defaultTelegramAccount, telegramAccountAllowFrom, telegramAccountDmPolicy } from "./openclaw-telegram-account";
import fsSync from "fs";
import path, { untraced } from "@/lib/runtime-path";
import { execFile, spawn } from "child_process";
import { createHash, randomUUID } from "crypto";
import { isDeepStrictEqual, promisify } from "util";
import { getLlamaCppProxyBaseUrl } from "@/lib/llamacpp";
import { getLocalAiProxyRootUrl } from "@/lib/local-ai-proxy-url";
import { readEdition } from "@/lib/edition-source";
import { getProviderReasoningConfig, isThinkingLevel } from "@/lib/chat-reasoning";
import { get as getConfigStoreValue } from "@/lib/config-store";
import { DISABLED_PROVIDERS_KEY, parseDisabledProviders } from "@/lib/provider-status";
import { ANTHROPIC_PLUGIN_ENABLED_KEY } from "@/lib/provider-plugin-ops";
import { isDiscordSnowflake, isSafeDiscordToken } from "@/lib/discord-api";
import { envPort, waitForPortOpen } from "@/lib/port-probe";
import { gatewayRestartHold, markGatewayRestartBegun } from "@/lib/gateway-restart-tracker";
import {
  GatewayRestartFailedError,
  describeUnitState,
  readUnitState,
  runUnitJob,
  unitIsStopped,
  UNIT_JOB_SETTLE_BUDGET_MS,
  waitForUnitJob,
  type UnitJobOptions,
  type UnitJobOutcome,
  type UnitState,
} from "@/lib/gateway-unit-job";
import { getLocalAiToken } from "@/lib/local-ai-token";
import { LEGACY_EXEC_APPROVALS_RE } from "@/lib/openclaw-doctor-blocker";
import {
  DOCTOR_SERVICE_OWNERSHIP_RE,
  withExternalGatewaySupervisor,
} from "@/lib/openclaw-doctor-ownership";
import { CLAWBOX_AI_CHAT_MODEL } from "@/lib/clawbox-ai-models";
import { needsClawboxAiFlashPolicyRepair } from "@/lib/clawbox-ai-chat-policy";
import { isConfigMutationConflict } from "@/lib/config-conflict";
import { withOpenclawMaintenanceRetry } from "@/lib/openclaw-maintenance";
import { doctorFixBudgetMs, openclawDatabaseBytes } from "@/lib/openclaw-migration-status";
import { ConfigChangedWhileHeldError, cliWritesConfig, holdWhileGatewayStarts } from "@/lib/gateway-start-guard";
import { processStore } from "@/lib/process-store";
import { createSerialLock } from "@/lib/serial-lock";
import {
  bareContactId,
  CONTACT_TOOLS_OFF,
  CONTACT_TOOLS_ON,
  contactToolsEntry,
  contactToolsKey,
  contactToolsOf,
  isCommandOwner,
  type ContactTools,
} from "@/lib/contact-tools-policy";

const exec = promisify(execFile);

/**
 * Thrown when the OpenClaw CLI is asked to run on an edition that does not ship
 * it. The Hermes SKU has no `openclaw` binary at all (see `openclawIsAbsent`),
 * so a spawn would fail deep inside a request with a raw `spawn openclaw
 * ENOENT` — a confusing, un-actionable error. Callers that have a Hermes-native
 * equivalent should route to it *before* reaching the CLI; this typed error is
 * the backstop for the paths that don't, so they can fail cleanly and honestly
 * instead of blaming the user's credentials.
 */
export class OpenclawUnavailableError extends Error {
  constructor(message = "The OpenClaw CLI is not available on this edition.") {
    super(message);
    this.name = "OpenclawUnavailableError";
  }
}

/**
 * The CLI was still running at its deadline and was SIGKILLed.
 *
 * A distinct type because it says something the other spawn failures do not:
 * NOTHING was observed. An exit code is the CLI's own answer — 0 wrote, 1
 * refused — but a kill leaves the question open, and `openclaw config set`
 * writes the config early and then spends seconds validating catalogs, so on a
 * Jetson the value routinely lands inside the window we kill in. Callers that
 * know what they asked for read the config back rather than guessing (see
 * {@link runOpenclawConfigSet}).
 */
export class OpenclawSpawnTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OpenclawSpawnTimeoutError";
  }
}

/**
 * True when this device ships no `openclaw` binary — i.e. the Hermes edition.
 * openclaw is present on the `openclaw` and `dual` SKUs; only `hermes` removes
 * it. Keyed on the edition (a root-owned env read) rather than a filesystem
 * probe so it is synchronous and cannot be spoofed by a user-writable path.
 */
export function openclawIsAbsent(): boolean {
  return readEdition() === "hermes";
}

/**
 * Options for {@link runOpenclawConfigSet}.
 */
export interface OpenclawConfigSetOptions {
  /**
   * Per-attempt timeout in ms. Default: 30_000.
   *
   * OpenClaw's CLI is a full Node.js program that loads the whole gateway
   * SDK, parses plugins, and validates the config schema on every
   * invocation. On a NVIDIA Jetson Orin Nano this startup cost alone is
   * 10-12 s per call — measured consistently with three sequential runs
   * when the box was otherwise idle. A 30 s per-attempt budget gives a
   * healthy safety margin on the target hardware. Callers on faster
   * machines (dev boxes, CI) can override down to 10 s if they want
   * stricter bounds.
   */
  timeoutMs?: number;
  /**
   * How long the running gateway's `config.patch` is waited on, below the 20 s
   * default. The gateway writes the file at once but answers only once it has
   * APPLIED the change, and a write that needs a channel reload is applied only
   * after every agent run and reply in flight has finished — minutes on a busy
   * box. A caller that needs only the file passes a few seconds: the read-back
   * after a timeout decides, as it does for any write. The CLI keeps `timeoutMs`.
   */
  gatewayApplyWaitMs?: number;
  /** Maximum attempts including the first try. Default: 4. */
  maxAttempts?: number;
  /** Linear backoff base — delay between attempts is `baseBackoffMs * attempt`. Default: 100. */
  baseBackoffMs?: number;
  /** Spawn uid (for cases where the calling process runs as a different user). */
  uid?: number;
  /** Spawn gid (paired with `uid`). */
  gid?: number;
  /** Working directory for the spawned process. Default: `/home/clawbox`. */
  cwd?: string;
  /** Extra env overrides merged over the default `{ HOME: "/home/clawbox", ...process.env }`. */
  env?: NodeJS.ProcessEnv;
}

/**
 * Run `openclaw config set <args>` with automatic retry on
 * `ConfigMutationConflictError`.
 *
 * OpenClaw's config writer uses optimistic concurrency (content-hash based)
 * and its gateway process reloads on file changes. When ClawBox issues
 * multiple `config set` calls back-to-back, or a `config set` races with the
 * gateway touching `meta.lastTouchedAt` during a reload, one of the writes
 * can fail with `ConfigMutationConflictError: config changed since last
 * load` — or with the same refusal worded for a human, which names no class at
 * all. Both spellings are matched by {@link isConfigMutationConflict}. The
 * mutation itself is safe to retry — the next attempt re-reads the fresh hash
 * and converges.
 *
 * This helper retries *only* on that specific error (other failures bubble
 * up immediately) with a short linear backoff, so callers don't need to
 * handle the race individually.
 *
 * ONE failure is not simply rethrown: a spawn killed at its deadline. The CLI
 * writes the config early and then spends seconds validating catalogs, so on a
 * Jetson the value lands inside the window we kill in — and a SIGKILL carries
 * no exit code to read. The assignments are looked for in the config on disk,
 * and only a write this process can SEE there is reported as success; every
 * other failure, including an unreadable config, still throws. See
 * {@link configSetLanded}.
 *
 * The running gateway is asked FIRST (see {@link configWritesViaGateway}), and
 * inside a {@link beginConfigWriteTransaction} transaction the write is staged
 * for the transaction's one commit instead of made here.
 */
export async function runOpenclawConfigSet(
  args: string[],
  options: OpenclawConfigSetOptions = {},
): Promise<void> {
  await runConfigWrite({ form: "set", args }, options);
}

/**
 * One config write as its caller issued it. The form is part of the meaning,
 * not just of the transport: it is how the CLI is asked when the gateway is
 * not, and the CLI honours `--replace` on a single `config set` but drops every
 * per-entry flag from a `--batch-json` payload.
 */
type ConfigWrite =
  | { form: "set"; args: OpenclawConfigSetArgs }
  | { form: "batch"; batch: readonly OpenclawConfigSetArgs[] }
  | { form: "unset"; path: string };

/**
 * Make one write now, or stage it when the request has a transaction open.
 * The single funnel for `runOpenclawConfigSet`, `…SetBatch` and `…Unset`.
 */
async function runConfigWrite(write: ConfigWrite, options: OpenclawConfigSetOptions): Promise<void> {
  const transaction = openConfigWriteTransaction();
  if (transaction) {
    transaction.stage(write, options);
    return;
  }
  await executeConfigWrite(write, options);
}

/**
 * The gateway first, the CLI as before when the gateway did not take it.
 * `skipGateway` is for a replay that already knows the gateway is not there:
 * asking again per write would only add a connect timeout to each.
 */
async function executeConfigWrite(
  write: ConfigWrite,
  options: OpenclawConfigSetOptions,
  skipGateway = false,
): Promise<void> {
  if (!skipGateway) {
    const outcome = await configWritesViaGateway([write], options);
    if ("done" in outcome) return;
    // A gateway that is starting does not answer yet. Wait it out (never write
    // the file under it, see `@/lib/gateway-start-guard`), then ask it again.
    if (outcome.declined === "unavailable" && (await holdWhileGatewayStarts("config write"))
      && "done" in (await configWritesViaGateway([write], options))) return;
  }
  await executeConfigWriteWithCli(write, options);
}

/** The CLI half: the exact spawns these writes have always been made with. */
async function executeConfigWriteWithCli(write: ConfigWrite, options: OpenclawConfigSetOptions): Promise<void> {
  if (write.form === "unset") {
    await unsetWithCli(write.path, options);
    return;
  }
  if (write.form === "set" || write.batch.length === 1) {
    const args = write.form === "set" ? write.args : write.batch[0];
    await runConfigSetVerified([args], options, () =>
      withConfigMutationRetry(
        (timeoutMs) => spawnOpenclawConfigSet(args, { ...options, timeoutMs }),
        options,
        "runOpenclawConfigSet",
      ),
    );
    return;
  }
  const batch = write.batch;
  const payload = JSON.stringify(batch.map(parseConfigSetArgs));
  await runConfigSetVerified(batch, options, () =>
    withConfigMutationRetry(
      (timeoutMs) =>
        spawnOpenclaw(["config", "set", "--batch-json", payload], {
          labelArgs: configSetBatchLabelArgs(batch),
          timeoutMs,
          uid: options.uid,
          gid: options.gid,
          cwd: options.cwd,
          env: options.env,
        }).then(() => undefined),
      options,
      "runOpenclawConfigSetBatch",
    ),
  );
}

/**
 * Writes through the running gateway: the same assignments and removals as ONE
 * `config.patch`, exact, or not at all.
 *
 * `openclaw config set` is a validated read-modify-write of openclaw.json by a
 * process that costs 5-14 s to start on a Jetson; the gateway's `config.patch`
 * is the same validated write by the process that is already running, in tens
 * of milliseconds — and for a change the gateway hot-applies it answers only
 * once the running gateway has APPLIED it (`docs/gateway/configuration/
 * config-rpc.md` in the pinned core). Answers `done` when the write is on disk
 * that way, or was already there. Answers `declined` — and the caller runs the
 * CLI as before — when the gateway is not there; when the options are ones only
 * a spawn honours (a cwd, an env, a uid or gid other than this process's own);
 * when a flag, a value or a path is one this module cannot apply the way the
 * CLI would; when the CLI itself would refuse the write; when the gateway
 * refused it; or when the file afterwards does not hold it. A refusal is
 * re-asked of the CLI rather than re-worded here: its sentence is what callers
 * parse (`refuseUnresolvableModel` reads "Cannot set model reference") and
 * what owners are shown. That costs a CLI start only on the failing path.
 *
 * EXACT, which is the whole difficulty. `config set <path> <value>` REPLACES
 * the value at the path; `config.patch` is an RFC-7396 MERGE — objects merge
 * key by key, `null` deletes, and arrays of `{id}` objects merge BY ID
 * (`mergeObjectArraysById`) unless their path is in `replacePaths`. So the
 * patch sent is not the caller's value. The config as the CLI would leave it
 * is computed from the file ({@link applyConfigOps}, which also asks the CLI's
 * own protected-path guard), and the merge that turns the file into it is what
 * goes out ({@link planExactConfigPatch}), with every array it replaces named
 * in `replacePaths`: nothing then merges by id, and the core's destructive-array
 * guard sees the intent `config set` always carried. An empty diff is a write
 * with nothing to do — the CLI answers that one `No change` and leaves the file
 * untouched, and so does this.
 *
 * AND READ BACK. The answer is not the proof: what was asked for has to be in
 * the file afterwards, path by path — the rule {@link configSetLanded} already
 * holds the CLI to.
 *
 * NOT RUN BY THE GATEWAY: the CLI's catalogue check on a CHANGED model
 * reference (`checkTouchedTextModelRefs`, "Cannot set model reference …"). The
 * gateway validates the schema, the plugins and the SecretRefs and refuses an
 * invalid config before anything lands; it does not resolve model ids. The
 * chat picker has written its primary this way for a while; a caller that
 * needs the catalogue's opinion asks for it itself.
 */
async function configWritesViaGateway(
  writes: readonly ConfigWrite[],
  options: OpenclawConfigSetOptions,
): Promise<GatewayWriteOutcome> {
  if (!gatewayCanWriteFor(options) || gatewayIsAbsent()) return { declined: "unsupported" };
  const ops: ParsedConfigOp[] = [];
  for (const write of writes) {
    const parsed = parseConfigWriteOps(write);
    if (!parsed) return { declined: "unsupported" };
    ops.push(...parsed);
  }
  if (ops.length === 0) return { done: "unchanged" };
  const areas = loggedConfigAreas(ops.map((op) => op.path));
  const timeoutMs = Math.min(
    options.timeoutMs ?? GATEWAY_CONFIG_PATCH_TIMEOUT_MS,
    options.gatewayApplyWaitMs ?? GATEWAY_CONFIG_PATCH_TIMEOUT_MS,
    GATEWAY_CONFIG_PATCH_TIMEOUT_MS,
  );
  for (let attempt = 1; attempt <= GATEWAY_PATCH_CONFLICT_ATTEMPTS; attempt++) {
    let baseHash: string | null;
    try {
      const current = await gatewayWsCall("config.get", {}, {
        timeoutMs: Math.min(timeoutMs, GATEWAY_CONFIG_GET_TIMEOUT_MS),
      });
      baseHash = typeof current.hash === "string" && current.hash ? current.hash : null;
    } catch (err) {
      if (!(err instanceof GatewayWsUnavailableError)) {
        console.warn(`[openclaw-config] gateway config.get failed before a write (${areas}); asking the CLI`);
      }
      return { declined: "unavailable" };
    }
    // The FILE, not `config.get`'s copy of it: that one is redacted, and the
    // read-back below compares against the file too. The hash ties the two
    // together — a file that changes after `config.get` is refused below as a
    // conflict, and read again.
    let base: Record<string, unknown>;
    try {
      base = await readConfigFileStrict();
    } catch {
      return { declined: "unsupported" };
    }
    const desired = structuredClone(base);
    if (!applyConfigOps(desired, ops, "exact")) return { declined: "unsupported" };
    const plan = planExactConfigPatch(base, desired);
    if (plan === "unchanged") return { done: "unchanged" };
    // No hash is no config file yet: the gateway refuses a hashless patch for
    // most paths, and the first config is the CLI's to create.
    if (!plan || !baseHash) return { declined: "unsupported" };
    const landed = async (): Promise<boolean> => {
      try {
        return opsLanded(await readConfigFileStrict(), desired, ops);
      } catch {
        return false;
      }
    };
    let answer: { noop: boolean };
    try {
      try {
        answer = await gatewayWsPatchConfig(plan.patch, { baseHash, replacePaths: plan.replacePaths, timeoutMs });
      } catch (err) {
        // The core checks its array guard against the RUNTIME config, defaults
        // included: removing an entry can remove an array the file never had.
        // The refusal names those paths; inside this patch's own footprint they
        // go with the value the CLI would have replaced too, so name them once.
        const named = arrayPathsToConfirm(err, plan);
        if (named.length === 0) throw err;
        plan.replacePaths.push(...named);
        answer = await gatewayWsPatchConfig(plan.patch, { baseHash, replacePaths: plan.replacePaths, timeoutMs });
      }
    } catch (err) {
      // `config.get` and `config.patch` are two calls, and the gateway touching
      // the file between them is ordinary rather than a rejection of this write.
      if (isConfigMutationConflict(err) && attempt < GATEWAY_PATCH_CONFLICT_ATTEMPTS) continue;
      // A refusal is the gateway's verdict BEFORE it writes. Anything else — a
      // timeout, a dropped socket, `UNAVAILABLE` ("persisted but not applied",
      // or a write it took a restart for) — may have landed, and the file says.
      const refused = err instanceof GatewayRpcError && err.code !== "UNAVAILABLE";
      if (!refused && (await landed())) return { done: "written" };
      // The code is the gateway's own vocabulary and the name a class's; the
      // message would quote the caller's paths back (see LOGGED_CONFIG_AREAS).
      const why = err instanceof GatewayRpcError ? err.code : err instanceof Error ? err.name : "error";
      console.warn(`[openclaw-config] gateway config.patch did not take a write (${areas}: ${why}); asking the CLI`);
      return { declined: err instanceof GatewayWsUnavailableError ? "unavailable" : "refused" };
    }
    // `noop` after a non-empty exact patch is the gateway's canonical form of a
    // value that is already there (`normalizeSubmittedConfigModelRefs`). The
    // keys a merge would silently DROP — what made a noop prove nothing — are
    // refused before anything is sent ({@link planExactConfigPatch}).
    if (answer.noop) return { done: "unchanged" };
    if (await landed()) return { done: "written" };
    console.warn(`[openclaw-config] gateway config.patch answered, but the file does not hold the write (${areas}); asking the CLI`);
    return { declined: "unverified" };
  }
  return { declined: "refused" };
}

/**
 * What {@link configWritesViaGateway} did. `unavailable` is the one decline
 * that says something about the NEXT write too: no gateway answered, so a
 * replay does not ask it again for every write.
 */
type GatewayWriteOutcome =
  | { done: "written" | "unchanged" }
  | { declined: "unsupported" | "unavailable" | "refused" | "unverified" };

/** How many times the gateway's optimistic-concurrency refusal is re-tried on
 *  the socket before the write is handed to the CLI. `config.get` then
 *  `config.patch` are two calls, and the gateway touching `meta.lastTouchedAt`
 *  on a reload between the two is the documented race
 *  {@link withConfigMutationRetry} exists for — losing it here means the fast
 *  path pays a full CLI start on exactly the collision it was built for, plus
 *  a misleading "refused" journal line. Each retry re-reads the hash and the
 *  file and costs milliseconds; the CLI start costs 5-14 s on a Jetson. */
const GATEWAY_PATCH_CONFLICT_ATTEMPTS = 3;

/** Bound on one `config.patch`, which for a hot change waits until the running
 *  gateway has applied it. Below the CLI budgets callers pass, which include
 *  the CLI's own start-up; a write that outlives it is read back, not assumed. */
const GATEWAY_CONFIG_PATCH_TIMEOUT_MS = 20_000;

/** Bound on the `config.get` before it, which the gateway answers from a cache. */
const GATEWAY_CONFIG_GET_TIMEOUT_MS = 5_000;

/**
 * Options only a spawn honours keep the CLI. A uid or gid says WHO the CLI
 * runs as: equal to this process's own, it is the spawn this process makes
 * anyway — and the configure route passes exactly that (`process.getuid()`)
 * on every write, which is what kept every one of them on a 5-14 s CLI start.
 * The gateway writes as the gateway, the same account on a box. A cwd or an
 * env can point the CLI at another HOME, and so at another openclaw.json.
 */
function gatewayCanWriteFor(options: OpenclawConfigSetOptions): boolean {
  if (options.cwd || options.env) return false;
  if (options.uid !== undefined && options.uid !== process.getuid?.()) return false;
  if (options.gid !== undefined && options.gid !== process.getgid?.()) return false;
  return true;
}

/** One assignment or removal, read the way the CLI reads it. */
type ParsedConfigOp =
  | { kind: "set"; path: string; segments: string[]; value: unknown; allowReplace: boolean }
  | { kind: "unset"; path: string; segments: string[] };

/** The `config set` flags applied exactly here: the two value modes, and `--replace`. */
const EXACT_CONFIG_SET_FLAGS = new Set(["--json", "--strict-json", "--replace"]);

/**
 * The keys a merge patch never carries — the core's `isBlockedObjectKey`. As
 * data they would be dropped on the way; as a path segment here they would
 * reach a prototype.
 */
const BLOCKED_CONFIG_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function isBlockedConfigKey(key: string): boolean {
  return BLOCKED_CONFIG_KEYS.has(key);
}

/**
 * A write's ops, or null when one of them is something this module will not
 * claim to apply the way the CLI would: a flag it does not know (`--merge`, a
 * builder mode), a value that does not parse, a path it cannot split
 * ({@link configPathSegments}). Null sends the write to the CLI.
 *
 * `--replace` counts on a single `config set` only. A `--batch-json` payload
 * carries `{path, value}` and nothing else, so the CLI never saw it there
 * either — and the guard it lifts stays up for a batch here too.
 */
function parseConfigWriteOps(write: ConfigWrite): ParsedConfigOp[] | null {
  if (write.form === "unset") {
    const segments = configPathSegments(write.path);
    if (!segments || segments.some(isBlockedConfigKey)) return null;
    return [{ kind: "unset", path: write.path, segments }];
  }
  const entries = write.form === "set" ? [write.args] : write.batch;
  const ops: ParsedConfigOp[] = [];
  for (const args of entries) {
    const flags = args.filter((arg) => arg.startsWith("--"));
    if (flags.some((flag) => !EXACT_CONFIG_SET_FLAGS.has(flag))) return null;
    let entry: { path: string; value: unknown };
    try {
      entry = parseConfigSetArgs(args);
    } catch {
      return null;
    }
    const segments = configPathSegments(entry.path);
    if (!segments || segments.some(isBlockedConfigKey)) return null;
    ops.push({
      kind: "set",
      path: entry.path,
      segments,
      value: entry.value,
      allowReplace: write.form === "set" && flags.includes("--replace"),
    });
  }
  return ops;
}

/**
 * Apply ops to a config the way `config set` / `config unset` would, in order.
 *
 * "exact" is the gateway path's model of the CLI, so it answers false — send
 * the write to the CLI — wherever the CLI does something this does not
 * reproduce: a parent that is not an object (the CLI reshapes a model-shorthand
 * string into `{primary}` and indexes into an array), the removal of a path
 * that is not there (the CLI exits 1), and a replacement the CLI's
 * protected-path guard refuses ({@link cliRefusesReplacement}). "view" is a
 * transaction's read overlay, which only has to show the staged values: it
 * replaces a parent in the way and skips a removal of nothing.
 */
function applyConfigOps(
  root: Record<string, unknown>,
  ops: readonly ParsedConfigOp[],
  mode: "exact" | "view",
): boolean {
  for (const op of ops) {
    const last = op.segments[op.segments.length - 1];
    let node: Record<string, unknown> | null = root;
    for (const segment of op.segments.slice(0, -1)) {
      const next: unknown = Object.hasOwn(node, segment) ? node[segment] : undefined;
      if (isPlainObject(next)) {
        node = next;
        continue;
      }
      if (op.kind === "unset" || (next !== undefined && mode === "exact")) {
        node = null;
        break;
      }
      const fresh: Record<string, unknown> = {};
      node[segment] = fresh;
      node = fresh;
    }
    if (op.kind === "unset") {
      if (node && Object.hasOwn(node, last)) delete node[last];
      else if (mode === "exact") return false;
      continue;
    }
    if (!node) return false;
    if (mode === "exact" && cliRefusesReplacement(Object.hasOwn(node, last) ? node[last] : undefined, op)) {
      return false;
    }
    node[last] = structuredClone(op.value);
  }
  return true;
}

/**
 * Would `config set` refuse this replacement? The CLI's own
 * `assertNonDestructiveReplacement` (`config-cli-path` in the pinned core), as a
 * question: without `--replace`, a write may not drop a key from one of the
 * maps owners add to by hand, nor a model id from a provider's `models` list.
 * The gateway has no such rule — only its array guard, which `replacePaths`
 * satisfies — so a write the CLI would refuse is left for the CLI to refuse,
 * in its own words.
 */
function cliRefusesReplacement(existing: unknown, op: Extract<ParsedConfigOp, { kind: "set" }>): boolean {
  if (op.allowReplace || existing === undefined) return false;
  const joined = op.segments.join(".");
  const protectedMap = PROTECTED_CONFIG_MAPS.has(joined)
    || (op.segments.length === 3 && op.segments[0] === "models" && op.segments[1] === "providers");
  if (protectedMap && isPlainObject(existing)) {
    if (!isPlainObject(op.value)) return false;
    const next = op.value;
    return Object.keys(existing).some((key) => !Object.hasOwn(next, key));
  }
  const providerModelList = op.segments.length === 4
    && op.segments[0] === "models" && op.segments[1] === "providers" && op.segments[3] === "models";
  if (!providerModelList) return false;
  const existingIds = modelListIds(existing);
  const nextIds = modelListIds(op.value);
  if (!existingIds || !nextIds) return false;
  return [...existingIds].some((id) => !nextIds.has(id));
}

/** The maps `config set` will not shrink without `--replace` (plus `models.providers.<id>`). */
const PROTECTED_CONFIG_MAPS = new Set([
  "agents.defaults.models",
  "agents.entries",
  "models.providers",
  "plugins.entries",
  "auth.profiles",
]);

/** The CLI's `modelArrayIds`: the ids of a list of `{id}` rows, or null for anything else. */
function modelListIds(value: unknown): Set<string> | null {
  if (!Array.isArray(value)) return null;
  const ids = new Set<string>();
  for (const entry of value) {
    if (!isPlainObject(entry) || typeof entry.id !== "string" || !entry.id.trim()) return null;
    ids.add(entry.id.trim());
  }
  return ids;
}

/** A merge patch, and the array paths it replaces on purpose. */
interface ConfigPatchPlan {
  patch: Record<string, unknown>;
  replacePaths: string[];
}

/**
 * The merge patch that turns `base` into `desired` on the gateway, exactly:
 * "unchanged" when there is nothing to do, null when a merge patch cannot say
 * it — an explicit `null` value (a merge patch reads that as "delete") or a
 * blocked key (it drops those).
 *
 * Objects on both sides are diffed key by key; a key `desired` lacks is a
 * `null`; anything else that differs is sent WHOLE — a scalar, an array, an
 * object where there was none. `replacePaths` then names, in the gateway's own
 * spelling (`formatConfigPatchPath`: segments joined by dots, `[]` for the
 * entries of an array), every array the patch replaces or removes and every
 * array inside the entries of one it sends. That is what the core's
 * `rejectDestructiveArrayPatchWithoutIntent` checks, and what keeps
 * `mergeObjectArraysById` off an array the CLI would have replaced. Naming an
 * array that did not need it changes nothing.
 */
function planExactConfigPatch(
  base: Record<string, unknown>,
  desired: Record<string, unknown>,
): ConfigPatchPlan | "unchanged" | null {
  const replacePaths = new Set<string>();
  const patch = diffConfigObjects(base, desired, "", replacePaths);
  if (patch === null) return null;
  if (Object.keys(patch).length === 0) return "unchanged";
  return { patch, replacePaths: [...replacePaths] };
}

function diffConfigObjects(
  base: Record<string, unknown>,
  desired: Record<string, unknown>,
  path: string,
  replacePaths: Set<string>,
): Record<string, unknown> | null {
  const patch: Record<string, unknown> = {};
  for (const key of new Set([...Object.keys(base), ...Object.keys(desired)])) {
    const inBase = Object.hasOwn(base, key);
    const inDesired = Object.hasOwn(desired, key);
    const before = inBase ? base[key] : undefined;
    const after = inDesired ? desired[key] : undefined;
    if (inBase && inDesired && isDeepStrictEqual(before, after)) continue;
    if (isBlockedConfigKey(key)) return null;
    const keyPath = path ? `${path}.${key}` : key;
    if (!inDesired) {
      patch[key] = null;
      collectReplacedArrayPaths(before, keyPath, replacePaths);
      continue;
    }
    if (isPlainObject(before) && isPlainObject(after)) {
      const nested = diffConfigObjects(before, after, keyPath, replacePaths);
      if (nested === null) return null;
      if (Object.keys(nested).length > 0) patch[key] = nested;
      continue;
    }
    if (!mergePatchCarries(after)) return null;
    patch[key] = after;
    if (inBase) collectReplacedArrayPaths(before, keyPath, replacePaths);
    collectSentArrayPaths(after, keyPath, replacePaths);
  }
  return patch;
}

/**
 * Can a merge patch deliver this value as it is? Not a `null` (that deletes),
 * and no `null` or blocked key inside an object, which is merged on the way.
 * An array travels whole, so what it holds is its own business.
 */
function mergePatchCarries(value: unknown): boolean {
  if (value === null) return false;
  if (!isPlainObject(value)) return true;
  return Object.entries(value).every(([key, child]) => !isBlockedConfigKey(key) && mergePatchCarries(child));
}

/** The arrays a patch removes or replaces at `path` — the core's `collectBaseArrayPaths`: stop at an array, walk objects. */
function collectReplacedArrayPaths(value: unknown, path: string, out: Set<string>): void {
  if (Array.isArray(value)) {
    out.add(path);
    return;
  }
  if (!isPlainObject(value)) return;
  for (const [key, child] of Object.entries(value)) collectReplacedArrayPaths(child, `${path}.${key}`, out);
}

/** The arrays a patch SENDS at or under `path`, and the arrays inside their entries (`[]`), which the core checks entry by entry. */
function collectSentArrayPaths(value: unknown, path: string, out: Set<string>): void {
  if (Array.isArray(value)) {
    out.add(path);
    for (const entry of value) {
      if (isPlainObject(entry)) collectSentArrayPaths(entry, `${path}[]`, out);
    }
    return;
  }
  if (!isPlainObject(value)) return;
  for (const [key, child] of Object.entries(value)) collectSentArrayPaths(child, `${path}.${key}`, out);
}

/**
 * The array paths a `config.patch` refusal asks to have named, when naming them
 * says nothing the patch did not already say: the core's
 * `rejectDestructiveArrayPatchWithoutIntent` ("config.patch would remove
 * entries from array path(s): a.b, c[].d. Pass replacePaths …"), each path
 * under a key this patch removes or replaces whole and not named yet. Anything
 * else — another refusal, a path outside the patch — answers nothing, and the
 * refusal stands.
 */
function arrayPathsToConfirm(err: unknown, plan: ConfigPatchPlan): string[] {
  if (!(err instanceof GatewayRpcError)) return [];
  const listed = /would remove entries from array path\(s\): (.+?)\. Pass replacePaths/.exec(err.message)?.[1];
  if (!listed) return [];
  const named = new Set(plan.replacePaths);
  const paths = listed.split(", ").map((p) => p.trim()).filter(Boolean);
  if (paths.some((p) => named.has(p) || !insideReplacedValue(plan.patch, p))) return [];
  return paths;
}

/**
 * Is `arrayPath` (the gateway's spelling: dots, `[]` for an array's entries)
 * at or under a value this patch deletes (`null`) or sends whole (anything but
 * an object it merges into)? Keys are matched greedily against the patch, so a
 * key that itself holds dots still resolves.
 */
function insideReplacedValue(patch: Record<string, unknown>, arrayPath: string): boolean {
  let node: unknown = patch;
  let rest = arrayPath;
  while (isPlainObject(node)) {
    const key = Object.keys(node)
      .filter((candidate) => rest === candidate || rest.startsWith(`${candidate}.`) || rest.startsWith(`${candidate}[]`))
      .sort((a, b) => b.length - a.length)[0];
    if (key === undefined) return false;
    const value = node[key];
    // An object sent AT the flagged path is one sent where the gateway holds an
    // array: a replacement too.
    if (value === null || !isPlainObject(value) || rest === key) return true;
    node = value;
    rest = rest.slice(key.length + 1);
  }
  return false;
}

/** Does `after` hold, at every path the ops touched, what `desired` holds there? */
function opsLanded(after: unknown, desired: unknown, ops: readonly ParsedConfigOp[]): boolean {
  return ops.every((op) =>
    isDeepStrictEqual(valueAtConfigPath(after, op.segments), valueAtConfigPath(desired, op.segments)));
}

/**
 * ONE WRITE PER REQUEST (TASK-1535).
 *
 * A route that changes several things in openclaw.json — the configure route
 * writes the auth profile, the primary, the provider, the vision and image
 * slots, the fallbacks and the plugin gate, each from its own helper with its
 * own idea of what a failure means — made each of them on its own: a CLI start
 * apiece (5-14 s on a Jetson), and a gateway reload after every one, the
 * running config passing through each half-written state in between. Measured
 * on a board: a ClawBox AI re-save spent 50 s in four such rounds.
 *
 * A transaction collects them instead. Inside it the three writers stage
 * rather than write, the readers answer with the staged values laid over the
 * file, and {@link ConfigWriteTransaction.commit} makes them ONE exact
 * `config.patch` ({@link configWritesViaGateway}): validated as a whole by the
 * gateway, landed whole or not at all, and applied once.
 *
 * What a caller does about a failure travels with the write
 * ({@link configWriteBoundary}). When the one patch cannot be made — no
 * gateway, a refusal, a write only the CLI may make — every staged write is
 * replayed in order through the per-write path, gateway first, inside those
 * same boundaries: the sequence and the error handling the request had before
 * transactions existed, at the speed it had before.
 *
 * Scoped to a request by {@link withConfigWriteScope}, opened by
 * {@link beginConfigWriteTransaction}, and ABANDONED — nothing staged is
 * written — when the request ends without committing: a save that failed
 * half-way does not land the half it got through.
 *
 * WHAT IT CANNOT SEE. A direct writer of the file (`writeConfig`,
 * {@link readConfigForWrite}, the sidecar lock) flushes the staged writes first,
 * so program order holds. A CLI subprocess that writes the file itself
 * (`models auth paste-api-key`, `plugins install`) does not pass through here;
 * a caller that spawns one inside a transaction calls
 * {@link flushConfigWrites} before it. Readers that open the file themselves
 * see the file.
 */
export class ConfigWriteTransaction {
  private staged: StagedConfigWrite[] = [];
  private state: "open" | "settling" | "closed" = "open";
  private settledAs: ConfigWriteSettlement | null = null;
  /** The failure no boundary took, from a flush that closed the transaction. */
  private fatal: unknown = null;

  /** `label` names the transaction in the journal; a literal, never request text. */
  constructor(readonly label: string) {}

  /**
   * How what it staged reached the file: `gateway` — as one exact
   * `config.patch` (per flush), so the CLI's own checks never ran; `unchanged`
   * — the file already held all of it; `one-by-one` — replayed write by
   * write, each through the gateway or the CLI. Null when nothing was staged.
   * Across several flushes, the least of them.
   */
  get committedAs(): ConfigWriteSettlement | null {
    return this.settledAs;
  }

  get isOpen(): boolean {
    return this.state === "open";
  }

  /** Writes staged and not yet made. */
  get pending(): number {
    return this.staged.length;
  }

  stage(write: ConfigWrite, options: OpenclawConfigSetOptions): void {
    // The CLI refuses a value it cannot parse before it writes anything; so
    // does staging, where the caller's own `try` can still see it.
    if (write.form !== "unset") {
      for (const args of write.form === "set" ? [write.args] : write.batch) parseConfigSetArgs(args);
    }
    const boundary = configWriteBoundaryStorage.getStore() ?? null;
    for (let node = boundary; node; node = node.parent) node.pending += 1;
    this.staged.push({ write, options, boundary, ops: parseConfigWriteOps(write) });
  }

  /** `config` with every staged write laid over it, as the commit would leave it. */
  overlay(config: OpenClawConfig): OpenClawConfig {
    if (this.staged.length === 0) return config;
    const view = structuredClone(config) as Record<string, unknown>;
    for (const entry of this.staged) {
      if (entry.ops) applyConfigOps(view, entry.ops, "view");
    }
    return view as OpenClawConfig;
  }

  /**
   * Make what is staged so far, and stay open. A fatal failure — one no
   * boundary takes — closes the transaction and is thrown: what follows it in
   * the request must not be staged into a commit that has already failed.
   *
   * The failure is the REQUEST's. A flush runs wherever the request happens to
   * be — inside a best-effort boundary around a key paste, say — and that
   * boundary's `catch` is not the failed write's: {@link configWriteBoundary}
   * rethrows it untouched, and {@link commit} throws it again if anything
   * swallowed it on the way.
   */
  async flush(): Promise<void> {
    if (this.state !== "open" || this.staged.length === 0) return;
    const staged = this.staged;
    this.staged = [];
    this.state = "settling";
    try {
      const settled = await settleStagedWrites(this.label, staged);
      const rank: Record<ConfigWriteSettlement, number> = { unchanged: 0, gateway: 1, "one-by-one": 2 };
      if (!this.settledAs || rank[settled] > rank[this.settledAs]) this.settledAs = settled;
      this.state = "open";
    } catch (err) {
      this.state = "closed";
      const fatal = err instanceof Object ? err : new Error(String(err));
      fatalConfigWriteFailures.add(fatal);
      this.fatal = fatal;
      throw fatal;
    }
  }

  /** Make everything staged, and close: later writes in the request are made as they come. */
  async commit(): Promise<void> {
    try {
      await this.flush();
    } finally {
      this.state = "closed";
    }
    if (this.fatal) throw this.fatal;
  }

  /** Close without writing what is staged. */
  abandon(): void {
    if (this.state === "open" && this.staged.length > 0) {
      console.warn(
        `[openclaw-config] ${this.label}: the request ended without committing; ${this.staged.length} staged config write(s) were not made`,
      );
    }
    this.staged = [];
    this.state = "closed";
  }
}

interface StagedConfigWrite {
  write: ConfigWrite;
  options: OpenclawConfigSetOptions;
  /** The innermost {@link configWriteBoundary} it was staged in. */
  boundary: ConfigWriteBoundaryNode | null;
  /** Parsed for the read overlay; null where only the CLI can read it. */
  ops: ParsedConfigOp[] | null;
}

/**
 * What one {@link configWriteBoundary} call has to know at commit time: its
 * handlers, the boundary around it, and whether its writes — and its own code
 * — have all gone well.
 */
interface ConfigWriteBoundaryNode {
  readonly handlers: ConfigWriteHandlers;
  readonly parent: ConfigWriteBoundaryNode | null;
  /** Its code is still running: more writes may come. */
  open: boolean;
  /** Writes staged inside it (or inside a boundary within it) and not settled. */
  pending: number;
  /** Its own code threw while staging; its handler has run. */
  failed: boolean;
  /** One of its writes failed and its handler took that: the rest are skipped. */
  aborted: boolean;
}

/**
 * The handling a caller used to wrap around a config write's `await`.
 *
 * A transaction's writes only learn their outcome at its commit, long after
 * the caller's own `try` has returned. The handlers travel with the write
 * instead, through {@link configWriteBoundary}.
 */
export interface ConfigWriteHandlers {
  /** Called INSTEAD of throwing when a write in the boundary fails; the boundary's remaining writes are not made. */
  onError?: (err: unknown) => void | Promise<void>;
  /** Called once every write in the boundary is on disk. */
  onApplied?: () => void | Promise<void>;
}

/**
 * `try { await body() } catch (err) { onError(err) }`, then `onApplied()` —
 * for the config writes `body` makes.
 *
 * Outside a transaction it is exactly that. Inside one, `body`'s writes are
 * staged, and the boundary is what the commit holds them to: when the one
 * patch lands every boundary's `onApplied` runs; when it has to be replayed, a
 * write that fails goes to the innermost boundary around it with an `onError`
 * — the `catch` that would have caught it — whose remaining writes are then
 * skipped, as the rest of its `try` would have been. A failure no boundary
 * takes is thrown from the commit.
 */
export async function configWriteBoundary(
  handlers: ConfigWriteHandlers,
  body: () => Promise<void>,
): Promise<void> {
  if (!openConfigWriteTransaction()) {
    try {
      await body();
    } catch (err) {
      if (!handlers.onError) throw err;
      await handlers.onError(err);
      return;
    }
    await handlers.onApplied?.();
    return;
  }
  const node: ConfigWriteBoundaryNode = {
    handlers,
    parent: configWriteBoundaryStorage.getStore() ?? null,
    open: true,
    pending: 0,
    failed: false,
    aborted: false,
  };
  try {
    await configWriteBoundaryStorage.run(node, body);
  } catch (err) {
    node.open = false;
    node.failed = true;
    // A failure a flush inside `body` met in a write no boundary took — staged
    // before this boundary, or outside it — is the request's, not this catch's.
    if (!handlers.onError || (err instanceof Object && fatalConfigWriteFailures.has(err))) throw err;
    // A flush inside `body` already handed this boundary a failure.
    if (!node.aborted) await handlers.onError(err);
    return;
  }
  node.open = false;
  if (node.pending === 0 && !boundaryAborted(node)) await handlers.onApplied?.();
}

function boundaryAborted(node: ConfigWriteBoundaryNode | null): boolean {
  for (let current = node; current; current = current.parent) {
    if (current.aborted) return true;
  }
  return false;
}

/** The boundary whose `catch` a failed write lands in: the innermost with an `onError`. */
function handlingBoundary(node: ConfigWriteBoundaryNode | null): ConfigWriteBoundaryNode | null {
  for (let current = node; current; current = current.parent) {
    if (current.handlers.onError) return current;
  }
  return null;
}

/** A staged write is done with — made, failed or skipped: the boundaries it closes may now say so. */
async function settleBoundaries(entry: StagedConfigWrite): Promise<void> {
  for (let node = entry.boundary; node; node = node.parent) {
    node.pending -= 1;
    if (node.pending === 0 && !node.open && !node.failed && !boundaryAborted(node)) {
      await node.handlers.onApplied?.();
    }
  }
}

/** Every path a write names, for the journal ({@link loggedConfigAreas} keeps the caller's text out of it). */
function configWritePaths(write: ConfigWrite): string[] {
  if (write.form === "unset") return [write.path];
  return (write.form === "set" ? [write.args] : write.batch).map(configSetEntryPath);
}

/** Options one combined write can honour for all of its writes, or null. */
function combinedWriteOptions(staged: readonly StagedConfigWrite[]): OpenclawConfigSetOptions | null {
  if (!staged.every((entry) => gatewayCanWriteFor(entry.options))) return null;
  const budgets = staged.map((entry) => entry.options.timeoutMs).filter((ms): ms is number => ms !== undefined);
  return budgets.length > 0 ? { timeoutMs: Math.max(...budgets) } : {};
}

/** How one flush of a transaction reached the file — see {@link ConfigWriteTransaction.committedAs}. */
export type ConfigWriteSettlement = "gateway" | "unchanged" | "one-by-one";

async function settleStagedWrites(
  label: string,
  staged: readonly StagedConfigWrite[],
): Promise<ConfigWriteSettlement> {
  const started = Date.now();
  const areas = loggedConfigAreas(staged.flatMap((entry) => configWritePaths(entry.write)));
  const options = combinedWriteOptions(staged);
  let outcome: GatewayWriteOutcome = options
    ? await configWritesViaGateway(staged.map((entry) => entry.write), options)
    : { declined: "unsupported" };
  // A starting gateway does not answer yet: wait it out, then ask it again.
  if (options && "declined" in outcome && outcome.declined === "unavailable"
    && (await holdWhileGatewayStarts(`${label} config writes`))) {
    outcome = await configWritesViaGateway(staged.map((entry) => entry.write), options);
  }
  if ("done" in outcome) {
    const how = outcome.done === "written" ? "landed as one gateway config.patch" : "were already in the file";
    console.log(
      `[openclaw-config] ${label}: ${staged.length} config write(s) (${areas}) ${how} in ${Date.now() - started} ms`,
    );
    for (const entry of staged) await settleBoundaries(entry);
    return outcome.done === "written" ? "gateway" : "unchanged";
  }
  console.warn(
    `[openclaw-config] ${label}: ${staged.length} config write(s) (${areas}) could not land as one (${outcome.declined}); making them one by one`,
  );
  const skipGateway = outcome.declined === "unavailable";
  /** Below this index the writes belong to a run that already failed as a batch. */
  let oneByOneUntil = 0;
  for (let index = 0; index < staged.length;) {
    // No gateway: every write below is a CLI start (5-14 s on a Jetson). A run
    // of plain `config set`s goes as ONE `--batch-json` first — the combined
    // write `applyConfigSetGroups` always tried before its per-group fallback —
    // and only a run that fails is made write by write. A batch lands whole or
    // not at all, so nothing is made twice.
    const run = skipGateway && index >= oneByOneUntil ? cliBatchableRun(staged, index) : [];
    if (run.length > 1) {
      const batch = run.flatMap((entry) => cliBatchEntries(entry.write) ?? []);
      try {
        await executeConfigWriteWithCli({ form: "batch", batch }, combinedCliOptions(run));
        for (const entry of run) await settleBoundaries(entry);
        index += run.length;
        continue;
      } catch {
        // One by one below, each inside its own boundary.
        oneByOneUntil = index + run.length;
      }
    }
    const entry = staged[index];
    if (!boundaryAborted(entry.boundary)) {
      try {
        await executeConfigWrite(entry.write, entry.options, skipGateway);
      } catch (err) {
        await deliverConfigWriteFailure(entry.boundary, err);
      }
    }
    await settleBoundaries(entry);
    index += 1;
  }
  return "one-by-one";
}

/**
 * A write's `config set` argvs if the CLI makes it the same way inside a
 * `--batch-json` payload, or null: a removal has no batch form, and a single
 * set carrying a flag the payload cannot carry (`--replace`, `--merge`) means
 * something else in a batch.
 */
function cliBatchEntries(write: ConfigWrite): readonly OpenclawConfigSetArgs[] | null {
  if (write.form === "unset") return null;
  if (write.form === "batch") return write.batch;
  const flags = write.args.filter((arg) => arg.startsWith("--"));
  return flags.every((flag) => flag === "--json" || flag === "--strict-json") ? [write.args] : null;
}

/** The CLI options that decide WHICH process makes a write; a batch needs one set of them. */
function sameCliProcess(a: OpenclawConfigSetOptions, b: OpenclawConfigSetOptions): boolean {
  return a.uid === b.uid && a.gid === b.gid && a.cwd === b.cwd && isDeepStrictEqual(a.env, b.env);
}

/** The staged writes from `start` on that one CLI batch can make: batchable, not skipped, one process. */
function cliBatchableRun(staged: readonly StagedConfigWrite[], start: number): StagedConfigWrite[] {
  const run: StagedConfigWrite[] = [];
  for (let index = start; index < staged.length; index++) {
    const entry = staged[index];
    if (boundaryAborted(entry.boundary) || !cliBatchEntries(entry.write)) break;
    if (run.length > 0 && !sameCliProcess(run[0].options, entry.options)) break;
    run.push(entry);
  }
  return run;
}

/** One run's CLI options: its process, and the longest budget any of its writes was given. */
function combinedCliOptions(run: readonly StagedConfigWrite[]): OpenclawConfigSetOptions {
  const budgets = run.map((entry) => entry.options.timeoutMs).filter((ms): ms is number => ms !== undefined);
  const { uid, gid, cwd, env } = run[0].options;
  return { uid, gid, cwd, env, ...(budgets.length > 0 ? { timeoutMs: Math.max(...budgets) } : {}) };
}

/**
 * Hand a failed write to the `catch` that would have caught it: the innermost
 * boundary with an `onError`, then — if that handler throws, as a `catch` that
 * rethrows would — the next one out. Thrown when no boundary takes it.
 */
async function deliverConfigWriteFailure(from: ConfigWriteBoundaryNode | null, err: unknown): Promise<void> {
  let failure = err;
  for (let handler = handlingBoundary(from); handler; handler = handlingBoundary(handler.parent)) {
    handler.aborted = true;
    try {
      await handler.handlers.onError?.(failure);
      return;
    } catch (rethrown) {
      failure = rethrown;
    }
  }
  throw failure;
}

interface ConfigWriteScopeStore {
  transaction: ConfigWriteTransaction | null;
}

const configWriteScopeStorage = new AsyncLocalStorage<ConfigWriteScopeStore>();
const configWriteBoundaryStorage = new AsyncLocalStorage<ConfigWriteBoundaryNode>();

/** Failures a flush threw because no boundary took them — see {@link ConfigWriteTransaction.flush}. */
const fatalConfigWriteFailures = new WeakSet<object>();

/**
 * The request a transaction may be opened in. Wrapped around a route's whole
 * handler; nothing changes for the code inside until it calls
 * {@link beginConfigWriteTransaction}, and a transaction still open when the
 * handler returns is abandoned.
 */
export async function withConfigWriteScope<T>(body: () => Promise<T>): Promise<T> {
  const scope: ConfigWriteScopeStore = { transaction: null };
  try {
    return await configWriteScopeStorage.run(scope, body);
  } finally {
    scope.transaction?.abandon();
  }
}

/**
 * Open the request's config write transaction: from here until its
 * {@link ConfigWriteTransaction.commit}, the config writers stage and the
 * config readers see what is staged. Outside a {@link withConfigWriteScope}
 * there is no request to hold one, and the transaction answered stages
 * nothing — every write is made as it comes, the way it always was.
 */
export function beginConfigWriteTransaction(label: string): ConfigWriteTransaction {
  const transaction = new ConfigWriteTransaction(label);
  const scope = configWriteScopeStorage.getStore();
  if (!scope) {
    console.warn(`[openclaw-config] ${label}: no config write scope around this request; writes are made one by one`);
    transaction.abandon();
    return transaction;
  }
  if (scope.transaction?.isOpen) throw new Error("A config write transaction is already open in this request.");
  scope.transaction = transaction;
  return transaction;
}

function openConfigWriteTransaction(): ConfigWriteTransaction | null {
  const transaction = configWriteScopeStorage.getStore()?.transaction;
  return transaction?.isOpen ? transaction : null;
}

/** Is a write made here staged rather than made? */
export function inConfigWriteTransaction(): boolean {
  return openConfigWriteTransaction() !== null;
}

/**
 * Make the open transaction's staged writes now. For a caller about to spawn a
 * CLI that writes openclaw.json itself, so the staged writes that came first
 * land first. No transaction, nothing staged: nothing happens.
 */
export async function flushConfigWrites(): Promise<void> {
  await openConfigWriteTransaction()?.flush();
}

/** `config` as the open transaction would leave it. */
function overlayConfigWrites(config: OpenClawConfig): OpenClawConfig {
  return openConfigWriteTransaction()?.overlay(config) ?? config;
}

/**
 * Retry `attempt` while it fails with OpenClaw's config-mutation conflict.
 *
 * Shared by {@link runOpenclawConfigSet} and {@link runOpenclawConfigSetBatch}
 * so both forms of the write survive the same race. Any other failure is
 * rethrown on the first try — a schema rejection does not become valid by
 * being repeated.
 *
 * The conflict is recognised by {@link isConfigMutationConflict}, not by the
 * `ConfigMutationConflictError` class name this used to grep for. The CLI also
 * words that refusal for a human ("The config file changed while this command
 * was writing…"), and that spelling carries no class name — so the retry did
 * not fire for it, a race the next attempt would have settled was reported as a
 * hard failure, and the CLI's sentence was what the owner read.
 *
 * Retrying is all this does. A rethrown timeout is then settled by the config
 * on disk, one level up in {@link runConfigSetVerified}, because a SIGKILL is
 * the only failure that carries no answer about whether the write happened.
 */
async function withConfigMutationRetry(
  attemptFn: (timeoutMs: number) => Promise<void>,
  options: OpenclawConfigSetOptions,
  label: string,
): Promise<void> {
  const {
    timeoutMs = DEFAULT_SPAWN_TIMEOUT_MS,
    maxAttempts = 4,
    baseBackoffMs = 100,
  } = options;

  let lastError: Error | null = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await attemptFn(timeoutMs);
      return;
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
      if (!isConfigMutationConflict(lastError) || attempt === maxAttempts) {
        throw lastError;
      }
      const delayMs = baseBackoffMs * attempt;
      console.warn(
        `[openclaw-config] config mutation conflict on attempt ${attempt}/${maxAttempts}; retrying after ${delayMs}ms`,
      );
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  throw lastError ?? new Error(`${label} exhausted retries`);
}

/**
 * What may stand in an `agents.defaults.<tool>Model` slot.
 *
 * A BARE STRING is one of them, and the type used to say otherwise (TASK-755):
 * the core coerces it (`hasExplicitToolModelConfig` →
 * `coerceFactoryToolModelConfig` → `resolvePrimaryStringValue`, which answers a
 * string with itself), `openclaw config validate` accepts it, and a reader
 * typed to the object form is a reader that believes an owner-authored model is
 * an empty slot. Every caller has to narrow before reading `primary`.
 */
export type ToolModelSlot = string | { primary?: string; fallbacks?: string[] };

/** How much of a child's stdout `failureDetail: "both"` holds on to. */
const FAILURE_OUTPUT_KEEP_CHARS = 64 * 1024;

export interface SpawnOpenclawOptions {
  /** Per-call timeout in ms. Default {@link DEFAULT_SPAWN_TIMEOUT_MS}. */
  timeoutMs?: number;
  /** Capture and resolve stdout (needed to read `--json` output). Default false. */
  captureStdout?: boolean;
  /**
   * What a non-zero exit's error message carries. `"stderr"` (the default) is
   * stderr, or stdout when stderr is empty. `"both"` is stderr THEN stdout, and
   * implies capturing stdout.
   *
   * For a command whose verdict is on stdout while stderr holds only Node's
   * deprecation warnings, which is how `doctor --fix` reports most of what it
   * refuses (SUP-1023: "Doctor finished, but config fixes were not applied." is
   * the last line of its STDOUT). With the default the message was the
   * warnings, and the journal could not say why a sign-in was rolled back.
   */
  failureDetail?: "stderr" | "both";
  /**
   * Write this to the child's stdin and close it. The one way to hand the CLI
   * a secret without putting it in argv (`models auth paste-api-key` reads the
   * key from stdin). Callers passing one should set labelArgs anyway — the
   * value never appears in the label, but argv hygiene is theirs to keep.
   */
  stdinData?: string;
  /**
   * Argv to name the process by in error messages, when the real argv must not
   * appear in one. Defaults to `args`. See {@link spawnOpenclawConfigSet}.
   */
  labelArgs?: string[];
  uid?: number;
  gid?: number;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

/**
 * Spawn the `openclaw` CLI with a per-call timeout and uniform error handling,
 * resolving with stdout (empty unless `captureStdout` is set).
 *
 * stdout is left "ignore" unless a caller asks for it: OpenClaw's CLI can emit a
 * lot of stdout under verbose/debug modes and, with a full kernel pipe buffer
 * and no one draining it, the child would deadlock. stderr is always captured —
 * it carries the ConfigMutationConflictError signature used for retry.
 */
function spawnOpenclaw(args: string[], options: SpawnOpenclawOptions = {}): Promise<string> {
  // Chokepoint guard: on an edition with no openclaw binary, refuse with a
  // typed error rather than spawn the bare `"openclaw"` fallback (findOpenclawBin
  // returns that string when no real path resolves) and surface a raw ENOENT
  // from inside a request. Every config-set / pairing call funnels through here.
  if (openclawIsAbsent()) {
    return Promise.reject(new OpenclawUnavailableError());
  }
  // The core refuses every command that reads its config while a gateway start
  // or a doctor run holds the state for maintenance, and says to retry when it
  // finishes; it refuses before acting, so the command is asked again here,
  // inside the caller's own timeout. See `@/lib/openclaw-maintenance`. The
  // first two words name it in the log: they are the verb, never a value.
  const timeoutMs = options.timeoutMs ?? DEFAULT_SPAWN_TIMEOUT_MS;
  const label = `openclaw ${(options.labelArgs ?? args).slice(0, 2).join(" ")}`;
  // A verb that writes openclaw.json waits out a gateway that is starting: a
  // write inside its startup admission makes it exit 78 and stay down (see
  // `@/lib/gateway-start-guard`). This is where the gateway-first write path
  // falls back to the CLI, so it is where the wait belongs.
  const held = cliWritesConfig(args) ? holdWhileGatewayStarts(label) : Promise.resolve();
  return held.then(() => withOpenclawMaintenanceRetry(
    (remainingMs) => spawnOpenclawOnce(args, { ...options, timeoutMs: remainingMs }),
    { timeoutMs, label },
  ));
}

function spawnOpenclawOnce(args: string[], options: SpawnOpenclawOptions = {}): Promise<string> {
  const bin = findOpenclawBin();
  const { uid, gid, stdinData } = options;
  const failureDetail = options.failureDetail ?? "stderr";
  // "both" has to read stdout to put it in the message, so it is piped too.
  const captureStdout = (options.captureStdout ?? false) || failureDetail === "both";
  const timeoutMs = options.timeoutMs ?? DEFAULT_SPAWN_TIMEOUT_MS;
  const cwd = options.cwd ?? process.env.HOME ?? "/home/clawbox";
  // A `config` child reads and writes THE FILE THIS MODULE READS BACK. The
  // CLI finds its config from OPENCLAW_CONFIG_PATH / OPENCLAW_STATE_DIR, else
  // `$OPENCLAW_HOME/.openclaw` (the ACCOUNT home to the CLI, the `.openclaw`
  // directory itself to ClawBox), else `$HOME/.openclaw`; `CONFIG_PATH` honours
  // `CLAWBOX_OPENCLAW_HOME` and ClawBox's meaning of `OPENCLAW_HOME`. Unpinned,
  // a `memory.search` write could land in a file that neither `readConfig` nor
  // the memory status probe (pinned the same way in clawkeep-memory.ts) reads,
  // and the core would go on indexing with no embedder. Only `config`: doctor
  // and the rest keep the environment they always had. A caller's own env wins.
  const pinConfig = args[0] === "config";
  const env: NodeJS.ProcessEnv = {
    HOME: "/home/clawbox",
    ...process.env,
    ...(pinConfig ? { OPENCLAW_CONFIG_PATH: CONFIG_PATH, OPENCLAW_STATE_DIR: path.dirname(CONFIG_PATH) } : {}),
    ...(options.env ?? {}),
  };
  if (pinConfig && !(options.env && "OPENCLAW_HOME" in options.env)) delete env.OPENCLAW_HOME;
  const label = `${bin} ${(options.labelArgs ?? args).join(" ")}`;

  return new Promise((resolve, reject) => {
    let settled = false;
    const child = spawn(/* turbopackIgnore: true */ bin, args, {
      stdio: [stdinData !== undefined ? "pipe" : "ignore", captureStdout ? "pipe" : "ignore", "pipe"],
      cwd,
      ...(uid !== undefined ? { uid } : {}),
      ...(gid !== undefined ? { gid } : {}),
      env,
    });

    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
      // `failureDetail: "both"` keeps stdout for a failure message only: the
      // END of it, which is where a verdict is, and bounded — doctor's can
      // run to megabytes and is read for as long as its 180 s budget.
      if (failureDetail === "both" && stdout.length > FAILURE_OUTPUT_KEEP_CHARS) {
        stdout = stdout.slice(stdout.length - FAILURE_OUTPUT_KEEP_CHARS);
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });

    if (stdinData !== undefined) {
      // EPIPE when the child exits before reading — close() reports the truth.
      child.stdin?.on("error", () => {});
      child.stdin?.write(stdinData);
      child.stdin?.end();
    }

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGKILL");
      // `kill(2)` returns when the signal is QUEUED, not when the process is
      // gone, and a `config set` sitting in its final rename can still land the
      // write. The caller reads the config back to decide whether a killed
      // write landed, so answering before the child is reaped would read the
      // file on the wrong side of that rename. Bounded: a process that will not
      // die must not hold the request open either.
      const error = new OpenclawSpawnTimeoutError(`${label} timed out after ${timeoutMs}ms`);
      let answered = false;
      const answer = () => {
        if (answered) return;
        answered = true;
        clearTimeout(reapTimer);
        reject(error);
      };
      const reapTimer = setTimeout(answer, KILL_REAP_WAIT_MS);
      child.once("close", answer);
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
        if (code === 0) resolve(stdout);
        else {
          const said = failureDetail === "both"
            ? [stderr.trim(), stdout.trim()].filter(Boolean).join("\n")
            : stderr.trim() || stdout.trim();
          reject(new Error(said || `${label} exited with code ${code}`));
        }
      }
    });
  });
}

/**
 * Public face of {@link spawnOpenclaw} for other libs in this repo.
 *
 * Exported as a named wrapper rather than by exporting `spawnOpenclaw` itself
 * so the edition guard, the timeout and the stdio rules stay in ONE place: a
 * caller that wants `--json` output gets the same "drain stdout or the child
 * deadlocks" handling every internal caller already has, and the
 * OpenclawUnavailableError guard cannot be routed around.
 */
export function spawnOpenclawCli(
  args: string[],
  options: SpawnOpenclawOptions = {},
): Promise<string> {
  return spawnOpenclaw(args, options);
}

/** Bound on the gateway round trip itself; the spawn budget adds the CLI's own start-up on top. */
const GATEWAY_RPC_TIMEOUT_MS = 20_000;
const GATEWAY_RPC_SPAWN_ALLOWANCE_MS = 30_000;

/** Default per-call deadline. A Jetson CLI cold start is ~10-12s. */
const DEFAULT_SPAWN_TIMEOUT_MS = 30_000;

/** How long a SIGKILLed child is given to actually exit before we answer anyway. */
const KILL_REAP_WAIT_MS = 1_000;

/**
 * One gateway RPC through the CLI: `openclaw gateway call <method> --params
 * <json> --json`. The CLI is the gateway's own client — it holds the device
 * identity, the token and the protocol version, so nothing here can drift
 * from what the gateway accepts. With `--json` it prints the method's result
 * object and nothing else on success; a failure is written as an error
 * payload with exit 1, which `spawnOpenclaw` turns into a rejection carrying
 * that text. The `ok === false` check is for a build that reports a refusal
 * on exit 0.
 *
 * Costs one CLI start-up (10-12 s on a Jetson), so callers batch: a sweep
 * over N sessions is one `sessions.patchMany`, not N calls.
 */
export async function callGatewayRpc(
  method: string,
  params: Record<string, unknown>,
  options: { timeoutMs?: number } = {},
): Promise<Record<string, unknown>> {
  const timeoutMs = options.timeoutMs ?? GATEWAY_RPC_TIMEOUT_MS;
  // In-process first: the gateway's own WebSocket answers in milliseconds
  // where `openclaw gateway call` spends ~3 s starting the CLI. A gateway
  // that is not there to talk to falls through to the CLI, whose words for
  // that case every caller already knows.
  if (!gatewayIsAbsent()) {
    try {
      return await gatewayWsCall(method, params, { timeoutMs });
    } catch (err) {
      if (!(err instanceof GatewayWsUnavailableError)) throw err;
    }
  }
  const out = await spawnOpenclaw(
    ["gateway", "call", method, "--params", JSON.stringify(params), "--json", "--timeout", String(timeoutMs)],
    {
      captureStdout: true,
      timeoutMs: timeoutMs + GATEWAY_RPC_SPAWN_ALLOWANCE_MS,
      // Session keys are not secrets, but a 100-target params blob is not a log line either.
      labelArgs: ["gateway", "call", method, "--params", "<json>", "--json"],
    },
  );
  let parsed: unknown;
  try {
    parsed = JSON.parse(out);
  } catch {
    throw new Error(`${method} returned no JSON`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${method} returned no object`);
  }
  const payload = parsed as Record<string, unknown>;
  if (payload.ok === false) {
    const error = payload.error as { message?: unknown } | undefined;
    throw new Error(typeof error?.message === "string" ? error.message : `${method} failed`);
  }
  return payload;
}

/**
 * Argv for a `config set` call with the *value* elided, for use in a log line.
 *
 * `openclaw config set <path> <value>` carries the secret in argv — the ClawBox
 * AI portal token, a provider API key, the Telegram bot token, the gateway
 * token. `spawnOpenclaw` names the process in the two errors it can reject with
 * (timeout, and a non-zero exit that produced no output), and every caller of
 * `runOpenclawConfigSet` logs that message. Naming the config path is what makes
 * such a line diagnosable; the value never adds anything a reader needs, and
 * writing it puts a live credential in the journal (CWE-532).
 *
 * Flags keep their literal form — they are part of the command's shape, not its
 * payload — so a reader still sees `--json` and can reproduce the call.
 */
export function configSetLabelArgs(args: string[]): string[] {
  const [configPath, ...rest] = args;
  return [
    "config",
    "set",
    ...(configPath === undefined ? [] : [configPath]),
    ...rest.map((arg) => (arg.startsWith("--") ? arg : "<redacted>")),
  ];
}

function spawnOpenclawConfigSet(
  args: string[],
  options: OpenclawConfigSetOptions & { timeoutMs: number },
): Promise<void> {
  return spawnOpenclaw(["config", "set", ...args], {
    labelArgs: configSetLabelArgs(args),
    timeoutMs: options.timeoutMs,
    uid: options.uid,
    gid: options.gid,
    cwd: options.cwd,
    env: options.env,
  }).then(() => undefined);
}

/**
 * One `openclaw config set` assignment, in the same argv form
 * {@link runOpenclawConfigSet} takes: `[path, value]`, optionally followed by
 * `--json` when `value` is already JSON text.
 */
export type OpenclawConfigSetArgs = string[];

/**
 * Turn one `config set` argv into the `{ path, value }` entry the CLI's batch
 * mode wants.
 *
 * The CLI's own two value modes are reproduced exactly, because a batch has to
 * write the same config a sequence of single calls would:
 *  - with `--json` (aka `--strict-json`) the value text is parsed as JSON and a
 *    parse failure is an error;
 *  - without it the CLI tries to parse the text and silently falls back to the
 *    raw string, which is how `"24000"` becomes the number 24000 and
 *    `"deepseek/deepseek-v4-flash"` stays a string.
 *
 * (The CLI reaches for JSON5 rather than JSON on the lenient path. Every value
 * this repo writes without `--json` is a plain model id, a mode word, a token
 * or a decimal integer, for which the two parsers agree; JSON5 is not a
 * dependency here and pulling one in to cover values we never send would be
 * cost without benefit.)
 */
export function parseConfigSetArgs(args: OpenclawConfigSetArgs): { path: string; value: unknown } {
  const flags = args.filter((arg) => arg.startsWith("--"));
  const positional = args.filter((arg) => !arg.startsWith("--"));
  const [path, raw] = positional;
  if (!path) throw new Error("config set batch entry is missing a path");
  if (raw === undefined) throw new Error(`config set batch entry for ${path} is missing a value`);
  const strictJson = flags.includes("--json") || flags.includes("--strict-json");
  if (strictJson) return { path, value: JSON.parse(raw) };
  try {
    return { path, value: JSON.parse(raw) };
  } catch {
    return { path, value: raw };
  }
}

/**
 * Split a `config set` path into the segments the CLI addresses, or null when
 * this code cannot say for certain what they are.
 *
 * `.` separates, and a bracket-quoted segment is ONE key however many dots it
 * contains — `agents.defaults.models["openai/gpt-5.5"].agentRuntime.id`, the
 * Codex runtime arm, is the path that made this necessary. Null for anything
 * else (an unterminated bracket, an unquoted index, an empty DOTTED segment —
 * `[""]` is a legal key and parses as one), because
 * the only caller uses this to decide that a write it did not see finish
 * actually landed, and a path it cannot read must not become that claim.
 */
function configPathSegments(configPath: string): string[] | null {
  const segments: string[] = [];
  let i = 0;
  while (i < configPath.length) {
    if (configPath[i] === "[") {
      const quote = configPath[i + 1];
      if (quote !== '"' && quote !== "'") return null;
      const end = configPath.indexOf(`${quote}]`, i + 2);
      if (end < 0) return null;
      const segment = configPath.slice(i + 2, end);
      // The CLI builds these with JSON.stringify, so a quoted segment can carry
      // escapes; this reader does not unescape, and a segment it would match
      // against the wrong key must be a null rather than a guess.
      if (segment.includes("\\")) return null;
      segments.push(segment);
      i = end + 2;
    } else {
      const rest = configPath.slice(i);
      const dot = rest.indexOf(".");
      const bracket = rest.indexOf("[");
      const stops = [dot, bracket].filter((n) => n >= 0);
      const end = i + (stops.length ? Math.min(...stops) : rest.length);
      if (end === i) return null;
      segments.push(configPath.slice(i, end));
      i = end;
    }
    if (configPath[i] === ".") {
      i += 1;
      if (i === configPath.length) return null; // trailing separator
    } else if (i < configPath.length && configPath[i] !== "[") {
      return null;
    }
  }
  return segments.length > 0 ? segments : null;
}

/**
 * The value at a dotted config path, or `undefined` when the path is absent.
 *
 * OWN properties only. A plain `current[segment]` walks the prototype chain, so
 * `constructor` or `toString` would answer with something that is not in
 * `openclaw.json` — and the one job here is to say what the file holds.
 */
function valueAtConfigPath(config: unknown, segments: readonly string[]): unknown {
  let current: unknown = config;
  for (const segment of segments) {
    if (!isPlainObject(current)) return undefined;
    if (!Object.hasOwn(current, segment)) return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

/**
 * The config areas this module is willing to NAME in a log line.
 *
 * A config path is caller text. The two request bodies CodeQL traced into the
 * journal line below (js/log-injection, alert #473) are `POST
 * /setup-api/chat/model`, whose model reference becomes
 * `agents.defaults.models[<ref>].agentRuntime` through
 * `chatgptRuntimeEntryPath`, and `POST /setup-api/tts`, whose provider id
 * becomes `<tts|messages.tts>.providers.<id>.voice`. (`models.providers.<id>`
 * is the same shape, from `POST /setup-api/ai-models/configure`.) Escaping that
 * text is not enough to make the record ours: a caller who chooses the content,
 * and with it the length, of what one API call writes to the journal can forge
 * entries inside a line as well as across two.
 *
 * So the path is mapped onto one of these literals and the caller's own text
 * never reaches the line. The write is still diagnosable — which subsystem was
 * being configured is the part an operator reads — and a path under anything
 * else is named "other" rather than quoted.
 */
const LOGGED_CONFIG_AREAS = [
  "agents",
  "channels",
  "gateway",
  "memory",
  "messages",
  "models",
  "plugins",
  "tools",
  "tts",
] as const;

/**
 * The path a `config set` entry assigns: the first non-flag argv element, the
 * same rule {@link parseConfigSetArgs} reads it by. Total where that one throws
 * — an entry this cannot read yields `""`, which {@link loggedConfigAreas}
 * names "other". A log line describing a success must not be able to turn it
 * into a failure.
 */
function configSetEntryPath(args: OpenclawConfigSetArgs): string {
  return args.find((arg) => !arg.startsWith("--")) ?? "";
}

/**
 * Name the areas some config paths write to, using only the literals above.
 *
 * `find`, not a membership test: what is returned is the element of
 * {@link LOGGED_CONFIG_AREAS}, so nothing derived from the caller's path is
 * what gets logged. `LOGGED_CONFIG_AREAS.includes(root) ? root : "other"` would
 * read the same and put the request's text straight back into the record.
 */
function loggedConfigAreas(configPaths: readonly string[]): string {
  const areas = new Set<string>();
  for (const configPath of configPaths) {
    const root = configPathSegments(configPath)?.[0];
    areas.add(LOGGED_CONFIG_AREAS.find((area) => area === root) ?? "other");
  }
  return [...areas].sort().join(", ");
}

/**
 * Did the assignments of a killed `config set` actually reach the file?
 *
 * Measured on the OpenClaw box (TASK-654): `POST /setup-api/chat/model`
 * answered 500 with `openclaw config set agents.defaults.model.primary
 * <redacted> timed out after 30000ms` — and `agents.defaults.model.primary`
 * was the new model. The owner was told the switch failed over a switch that
 * had happened.
 *
 * The read is STRICT and every failure answers false: an EACCES or a file
 * caught half-written proves nothing, and `readConfig`'s `{}` for those would
 * be indistinguishable from a config that genuinely lacks the value. False
 * here means the caller's original timeout is rethrown, which is the safe
 * direction — a real failure stays a failure, and only a write this process
 * can SEE on disk is forgiven.
 */
async function configSetLanded(batch: readonly OpenclawConfigSetArgs[]): Promise<boolean> {
  let config: OpenClawConfig;
  try {
    // The FILE: what a transaction has staged is exactly what is not on disk.
    config = await readConfigFileStrict();
  } catch {
    return false;
  }
  for (const args of batch) {
    let entry: { path: string; value: unknown };
    try {
      entry = parseConfigSetArgs(args);
    } catch {
      return false;
    }
    const segments = configPathSegments(entry.path);
    if (!segments) return false;
    if (!isDeepStrictEqual(valueAtConfigPath(config, segments), entry.value)) return false;
  }
  return true;
}

/**
 * Run a `config set` and, if it is killed at its deadline, let the config on
 * disk settle whether it landed.
 *
 * A SIGKILL is the one failure that carries no answer, and this is the only
 * place that can ask the question cheaply: the CLI has already been paid for,
 * and `readConfigStrict` is a file read. Every other failure — an exit code, a
 * spawn error, `OpenclawUnavailableError` — is the CLI's own verdict and is
 * rethrown untouched.
 */
async function runConfigSetVerified(
  batch: readonly OpenclawConfigSetArgs[],
  options: OpenclawConfigSetOptions,
  attempt: () => Promise<void>,
): Promise<void> {
  try {
    await attempt();
  } catch (err) {
    if (!(err instanceof OpenclawSpawnTimeoutError)) throw err;
    if (!(await configSetLanded(batch))) throw err;
    // Not `err.message`: the spawn label carries the caller's config path. (The
    // VALUES are already elided by configSetLabelArgs / configSetBatchLabelArgs;
    // the paths are not, and they are the half built from a request body.) The
    // deadline is read off the caller's options and NOT off the error, every
    // field of which hangs on an object built from that same path.
    const areas = loggedConfigAreas(batch.map(configSetEntryPath));
    console.warn(
      `[openclaw-config] a config set (${areas}) was killed at its ${options.timeoutMs ?? DEFAULT_SPAWN_TIMEOUT_MS}ms deadline, but every assignment is on disk — the write landed, reporting success`,
    );
  }
}

/**
 * The unset half of {@link configSetLanded}: is the path gone from the file?
 *
 * Same deadline, same kill, same false failure — a removal reported as a
 * failure sends the caller to repair what is already repaired (the configure
 * route answers 502 and tells the owner to run the command by hand). An
 * unreadable config still answers false, for the reason given there.
 */
async function configUnsetLanded(configPath: string): Promise<boolean> {
  const segments = configPathSegments(configPath);
  if (!segments) return false;
  // An ABSENT config answers `{}` from readConfigStrict, and "the path is not
  // in `{}`" is not evidence of a removal — it is the one shape where the
  // "every failure answers false" rule would otherwise fail OPEN. The callers
  // only unset a path they have just seen, so a file that is now missing is a
  // state to report, not to bless.
  if (!fsSync.existsSync(CONFIG_PATH)) return false;
  try {
    return valueAtConfigPath(await readConfigFileStrict(), segments) === undefined;
  } catch {
    return false;
  }
}

/**
 * Argv for a batched `config set`, with every *value* elided, for use in a log
 * line — the batch counterpart of {@link configSetLabelArgs}.
 *
 * Batch mode puts the whole payload in a single argv element, so the values
 * that {@link configSetLabelArgs} carefully keeps out of the journal (the
 * ClawBox AI portal token, provider API keys, the gateway token) would all ride
 * into an error message inside one JSON blob. Name the paths, which is what
 * makes such a line diagnosable, and nothing else.
 */
export function configSetBatchLabelArgs(batch: readonly OpenclawConfigSetArgs[]): string[] {
  return [
    "config",
    "set",
    "--batch-json",
    `[${batch.map((args) => `${configSetEntryPath(args) || "<no path>"}=<redacted>`).join(",")}]`,
  ];
}

/**
 * Apply several `config set` assignments in ONE `openclaw` invocation.
 *
 * Why this exists: the CLI is a full Node program that loads the gateway SDK,
 * parses plugins and validates the config schema on every run, so on a Jetson
 * Orin Nano a single `config set` costs ~8 s of startup and does milliseconds
 * of work. First-run setup wrote ~18 keys one at a time and spent about two and
 * a half minutes doing it, with the wizard sitting on "Almost ready" for the
 * last two of them (TASK-483). `--batch-json` applies N assignments in one
 * validated read-modify-write, so N keys cost one startup instead of N.
 *
 * Semantics match a sequence of `config set --json` calls: the CLI applies the
 * entries in order against one snapshot, runs the same non-destructive
 * replacement guard per entry, and writes once. The difference that matters is
 * atomicity — a batch either lands whole or not at all — so a caller that needs
 * two failures kept apart must issue two batches, not one.
 *
 * A single-entry batch is sent as a plain `config set`: there is nothing to
 * save, and the plain form is the one every other caller has been using.
 *
 * The running gateway is asked first, the whole batch as one exact
 * `config.patch` ({@link configWritesViaGateway}) — atomic the same way — and
 * inside a transaction the batch is staged for its one commit.
 */
export async function runOpenclawConfigSetBatch(
  batch: readonly OpenclawConfigSetArgs[],
  options: OpenclawConfigSetOptions = {},
): Promise<void> {
  if (batch.length === 0) return;
  await runConfigWrite(batch.length === 1 ? { form: "set", args: batch[0] } : { form: "batch", batch }, options);
}

/**
 * Run `openclaw config unset <path>`, with the same conflict retry as
 * {@link runOpenclawConfigSet}.
 *
 * `config set` has no way to say "remove this key": a `null` or `{}` value
 * leaves the path present, and a present-but-empty `models.providers.<p>` is
 * still read by the gateway as a provider definition. Removal needs the CLI's
 * own `unset` verb — and it races the gateway's config reload exactly like a
 * set does, so it gets the same retry rather than a bare spawn.
 *
 * NOT safe to call unconditionally: verified against OpenClaw 2026.7.1-2, the
 * CLI exits 1 with "Config path not found: <path>. Nothing was changed." when
 * the path is absent. Callers must check the config first and only unset a path
 * that is actually there, so a real removal failure stays loud.
 *
 * Like {@link runOpenclawConfigSet}, a spawn killed at its deadline is settled
 * by the file rather than assumed failed: the removal is reported as done only
 * when the path is provably gone from a config this process could read. See
 * {@link configUnsetLanded}.
 *
 * Like it too, the running gateway is asked first — a removal is a `null` in
 * a merge patch — and an absent path is left for the CLI to refuse in its own
 * words. Inside a transaction the removal is staged for its commit.
 */
export async function runOpenclawConfigUnset(
  configPath: string,
  options: OpenclawConfigSetOptions = {},
): Promise<void> {
  await runConfigWrite({ form: "unset", path: configPath }, options);
}

async function unsetWithCli(configPath: string, options: OpenclawConfigSetOptions): Promise<void> {
  try {
    await withConfigMutationRetry(
      (timeoutMs) =>
        spawnOpenclaw(["config", "unset", configPath], {
          timeoutMs,
          uid: options.uid,
          gid: options.gid,
          cwd: options.cwd,
          env: options.env,
        }).then(() => undefined),
      options,
      "runOpenclawConfigUnset",
    );
  } catch (err) {
    if (!(err instanceof OpenclawSpawnTimeoutError)) throw err;
    if (!(await configUnsetLanded(configPath))) throw err;
    // The path is the caller's text here too — see {@link LOGGED_CONFIG_AREAS}.
    console.warn(
      `[openclaw-config] a config unset (${loggedConfigAreas([configPath])}) was killed at its ${options.timeoutMs ?? DEFAULT_SPAWN_TIMEOUT_MS}ms deadline, but the path is gone from the config — the removal landed, reporting success`,
    );
  }
}

/**
 * OpenClaw's home directory, resolved from the environment.
 *
 * ONE expression for it, called from the constants below and from the
 * skills-root readers at the end of this file — which resolve per call, the
 * way `getSkillsDir()` has always read `HOME` per call. Identical answers on a
 * device, where the environment does not change under a running server; the
 * point is that there is no second, hard-coded spelling of the path to drift
 * from this one (the wrong-directory delete of TASK-551 started as two).
 */
function openclawHome(): string {
  return process.env.CLAWBOX_OPENCLAW_HOME
    || process.env.OPENCLAW_HOME
    || path.join(process.env.HOME || "/home/clawbox", ".openclaw");
}

export const OPENCLAW_HOME = openclawHome();
const AGENTS_DIR = process.env.OPENCLAW_AGENTS_DIR || path.join(OPENCLAW_HOME, "agents");
export const CONFIG_PATH = path.join(OPENCLAW_HOME, "openclaw.json");
export const DEFAULT_COMPACTION_RESERVE_TOKENS_FLOOR = 24000;
// Smallest reserve worth keeping — roughly one summary's worth of headroom.
const MIN_COMPACTION_RESERVE_TOKENS_FLOOR = 4096;

// Size the compaction reserve to a model's context window. The 24000 default
// suits large-context cloud models, but it swallows most of a small local
// window — Ollama caps at 32K, so a flat 24000 leaves only ~8.7K of usable
// input, less than the agent's ~20K-token system prompt + tool schemas. Every
// turn then fails before the model runs ("context overflow" / unrecoverable
// auto-compaction). A quarter of the window, clamped to [MIN, default], keeps
// small local models usable while large windows still get the full default.
export function compactionReserveFloorForContext(contextWindow: number): number {
  if (!Number.isFinite(contextWindow) || contextWindow <= 0) {
    return DEFAULT_COMPACTION_RESERVE_TOKENS_FLOOR;
  }
  return Math.min(
    DEFAULT_COMPACTION_RESERVE_TOKENS_FLOOR,
    Math.max(MIN_COMPACTION_RESERVE_TOKENS_FLOOR, Math.round(contextWindow / 4)),
  );
}

// Fields on each entry of `<agents-dir>/<agent>/sessions/sessions.json`
// that OpenClaw reads to decide which provider/model a running session
// uses. These are *independent* of `agents.defaults.model.primary` —
// that's just the seed for newly-opened sessions. Existing sessions
// use whichever values are baked into this per-session record, and
// OpenClaw's own auto-picker will re-populate them at chat time unless
// `modelOverrideSource` is already "manual".
//
// Exported for downstream callers (e.g. exclusive/route.ts) that need
// to snapshot + restore the raw per-field state.
export const SESSION_OVERRIDE_FIELDS = [
  "providerOverride",
  "modelOverride",
  "modelOverrideSource",
  "authProfileOverride",
  "authProfileOverrideSource",
  "modelProvider",
  "model",
] as const;

interface SessionOverrideUpdate {
  /** Provider id, e.g. "llamacpp", "deepseek", "openai". */
  provider: string;
  /** Model id within the provider, e.g. "gemma4-e2b-it-q4_0". */
  modelId: string;
  /**
   * Source tag stored alongside the override. Pass **"user"** for any
   * user-initiated choice (UI clicks, explicit Local-only toggle).
   * OpenClaw's per-turn model resolver returns early when it sees
   * `modelOverrideSource === "user"` on an existing entry, which is
   * the only reliable way to make an override stick against the
   * auto-picker. `"manual"` is *not* a sticky value — OpenClaw's
   * resolver doesn't special-case it and will happily overwrite it
   * back to `"auto"` on the next turn. Pass `"auto"` only when the
   * caller is the resolver itself (not us).
   */
  source?: "user" | "manual" | "auto";
  /** Auth profile key. Defaults to `<provider>:default`. */
  authProfile?: string;
}

interface ApplyModelOverrideOpts {
  agentsDir?: string;
  /**
   * When true, sessions whose `modelOverrideSource === "user"` AND whose
   * existing override differs from the new target are LEFT ALONE — the
   * user explicitly picked a model on those sessions and we treat that
   * as sticky intent. Sessions tagged `auto`/`manual`/missing get the
   * normal sweep.
   *
   * Defaults to `false`. Routes that represent a user's *current global*
   * model preference — the chat-popup header dropdown, the wizard, and
   * the Settings AI-provider configure flow — all pass `false` (or omit
   * it). Clicking those dropdowns IS the user's current pick, so prior
   * `source: "user"` tags shouldn't make repeat clicks no-op.
   *
   * `true` is reserved for a future *per-session* model picker: a UI
   * affordance that targets a specific session and intentionally
   * preserves existing per-session user picks (e.g. parallel chats
   * deliberately running Sonnet for code review + Haiku for casual
   * chat). No such surface ships today, so this branch currently has
   * no production caller — kept for the test contract and as the
   * obvious extension point.
   *
   * Before that surface ships, note the contract is now backend-dependent:
   * on an OpenClaw 2 agent the gateway records "pinned to the new default"
   * by clearing the override (no `modelOverrideSource: "user"` survives),
   * so a later soft sweep would not see that session as sticky, where the
   * legacy file path leaves the tag in place.
   */
  skipUserTagged?: boolean;
  /**
   * The gateway transport for OpenClaw 2 agents (their sessions live in a
   * store only the gateway may write). Defaults to the CLI-backed
   * {@link callGatewayRpc}; tests inject a fake.
   */
  callGateway?: GatewayRpcCall;
}

export interface ApplyModelOverrideResult {
  /** Agents whose sessions changed: one per store or sessions.json touched. */
  filesUpdated: number;
  sessionsUpdated: number;
  /**
   * OpenClaw 2 sessions the gateway would not repoint (each one logged with
   * the gateway's reason). They keep their previous model; nothing else is
   * tried, because the only other way to change them is the store rewrite
   * that invalidates every row.
   */
  sessionsSkipped: number;
}

async function listAgentSessionsFiles(agentsDir: string): Promise<string[]> {
  const results: string[] = [];
  let entries: string[];
  try {
    entries = await fs.readdir(agentsDir);
  } catch {
    return results;
  }
  for (const entry of entries) {
    const candidate = path.join(agentsDir, entry, "sessions", "sessions.json");
    try {
      const stat = await fs.stat(candidate);
      if (stat.isFile()) results.push(candidate);
    } catch {
      // No sessions directory for this agent — skip.
    }
  }
  return results;
}

async function atomicWriteSessionsFile(filePath: string, data: unknown): Promise<void> {
  // Same inode swap as writeConfig, on a file that holds the owner's own
  // conversations, so the mode has to be put back after the rename rather than
  // left to the umask. 0600 like the config: nothing on the device reads an
  // agent's sessions as anyone but its own user.
  //
  // NARROWED, not preserved, even though the HARNESS owns this file — beta
  // wrote it with no mode at all, so the umask decided. The argument that makes
  // "preserve" right for `hermes-env.ts` (ClawBox only ever puts a value into a
  // file the harness maintains) does not reach here: this writer replaces the
  // inode, so there is no mode left to preserve, only one to choose. ClawBox
  // and the gateway run as the same user on a box, so 0600 costs no reader.
  await writeSecretJsonAtomically(filePath, data);
}

/**
 * Repoint every existing session, across every agent on disk, to the given
 * model, so the switch reaches the chats that are already open and not only
 * the sessions born after it.
 *
 * Two store generations, two mechanisms:
 *   - OpenClaw 2 agents (an `agent/openclaw-agent.sqlite`) are patched through
 *     the gateway — `sessions.patchMany { model }` — which writes the override
 *     fields itself, tags them `modelOverrideSource: "user"` and normalises a
 *     stale `thinkingLevel`. The store is only READ, to learn the session keys.
 *     A session the gateway refuses is counted in `sessionsSkipped` and left
 *     alone; there is no fallback, because a direct `session_nodes` write is
 *     what bricked chat on every switch (finding M-03).
 *   - Legacy agents (`sessions/sessions.json`) get the atomic file rewrite,
 *     with the fields below written by hand. `source: "user"` (the default) is
 *     the only value OpenClaw's per-turn resolver treats as sticky; `"manual"`
 *     is not special-cased anywhere and is overwritten back to `"auto"` on the
 *     next turn.
 *
 * One bad agent — an unreadable store, a corrupt file — is logged and the
 * sweep continues with the rest.
 */
export async function applyModelOverrideToAllAgentSessions(
  update: SessionOverrideUpdate,
  opts: ApplyModelOverrideOpts = {},
): Promise<ApplyModelOverrideResult> {
  const agentsDir = opts.agentsDir ?? AGENTS_DIR;
  const source = update.source ?? "user";
  const authProfile = update.authProfile ?? `${update.provider}:default`;
  const skipUserTagged = opts.skipUserTagged === true;
  const callGateway = opts.callGateway ?? callGatewayRpc;

  let filesUpdated = 0;
  let sessionsUpdated = 0;
  let sessionsSkipped = 0;

  /**
   * The soft sweep's exclusion: a session the user pinned to something else.
   * A pin that already matches the target is still swept so its source and
   * auth profile converge.
   */
  const keepsUserPick = (session: Record<string, unknown>): boolean => {
    if (!skipUserTagged || session.modelOverrideSource !== "user") return false;
    const sameProvider =
      session.providerOverride === update.provider ||
      session.modelProvider === update.provider;
    const sameModel =
      session.modelOverride === update.modelId ||
      session.model === update.modelId;
    return !sameProvider || !sameModel;
  };

  /** The legacy-file mutation. */
  const applyToSession = (session: Record<string, unknown>): boolean => {
    if (keepsUserPick(session)) return false;
    // Read before the override below rewrites it: the provider this session's
    // reasoning level was chosen for.
    const previousProvider = session.modelProvider ?? session.providerOverride;
    session.providerOverride = update.provider;
    session.modelOverride = update.modelId;
    session.modelOverrideSource = source;
    session.authProfileOverride = authProfile;
    session.authProfileOverrideSource = source;
    session.modelProvider = update.provider;
    session.model = update.modelId;
    // Normalise the sticky reasoning-effort override to the new model's
    // capability. `thinkingLevel` is a per-session sticky the gateway keeps
    // (set via `sessions.patch`); repointing the session to a model that
    // can't honour the old level would otherwise leave e.g. a DeepSeek
    // `high` on a local llama.cpp Gemma session, and the gateway rejects the
    // next turn with `thinkingLevel "high" is not supported for llamacpp/…
    // (use off)`. Only rewrite when the existing level is actually
    // unsupported, so a compatible level (e.g. cloud→cloud) is left intact.
    //
    // The one exception is a move ONTO the on-device model from another
    // provider: Gemma takes `high` too (LLAMACPP_REASONING_COMPAT), but there
    // it means thinking on every turn at about twice the answer time, so a
    // level picked for a cloud model is not carried over — the session starts
    // at the local model's own default (`off`) and the owner opts in there.
    if (isThinkingLevel(session.thinkingLevel)) {
      const reasoning = getProviderReasoningConfig(update.provider, `${update.provider}/${update.modelId}`);
      const ontoDevice = update.provider === "llamacpp" && previousProvider !== "llamacpp";
      if (ontoDevice || !reasoning.levels.includes(session.thinkingLevel)) {
        session.thinkingLevel = reasoning.default;
      }
    }
    return true;
  };

  // OpenClaw 2 agents: the store names the sessions, the gateway changes them.
  // An agent with a store is served from it whatever else is on disk — its
  // (absent or archived) sessions.json is an archive the gateway no longer
  // reads, and is left alone below.
  const migratedAgents = new Set<string>();
  const model = `${update.provider}/${update.modelId}`;
  const localThinkingDefault = getProviderReasoningConfig(update.provider, model).default;
  for (const agentId of listAgentIds(agentsDir)) {
    if (!sessionStorePath(agentId, agentsDir)) continue;
    migratedAgents.add(agentId);
    const rows = readSessionEntries(agentId, agentsDir);
    if (!rows) {
      console.warn(`[openclaw-config] could not list the sessions of agent ${agentId}; they keep their previous model`);
      continue;
    }
    const eligible = rows.filter(({ entry }) => isPatchableSession(entry) && !keepsUserPick(entry));
    if (eligible.length === 0) continue;
    // The legacy path's rule above, the core's way: a sticky level picked for
    // another provider is not carried onto the on-device model, so those
    // sessions get the local default in the same patch. The core folds only a
    // level the new model cannot take, and Gemma takes `high`.
    const resetsThinking = (entry: Record<string, unknown>): boolean =>
      update.provider === "llamacpp"
      && (entry.modelProvider ?? entry.providerOverride) !== "llamacpp"
      && isThinkingLevel(entry.thinkingLevel)
      && entry.thinkingLevel !== localThinkingDefault;
    const batches = [
      { targets: eligible.filter(({ entry }) => !resetsThinking(entry)), thinkingLevel: undefined },
      { targets: eligible.filter(({ entry }) => resetsThinking(entry)), thinkingLevel: localThinkingDefault },
    ].filter((batch) => batch.targets.length > 0);
    const outcomes = [];
    for (const batch of batches) {
      outcomes.push(...await patchSessionModels(
        batch.targets.map(({ key }) => ({ key, agentId })),
        model,
        { call: callGateway, ...(batch.thinkingLevel === undefined ? {} : { thinkingLevel: batch.thinkingLevel }) },
      ));
    }
    let patched = 0;
    for (const outcome of outcomes) {
      if (outcome.ok) {
        patched += 1;
        continue;
      }
      sessionsSkipped += 1;
      console.warn(
        `[openclaw-config] session ${outcome.key} (agent ${agentId}) keeps its previous model:`,
        outcome.error,
      );
    }
    sessionsUpdated += patched;
    if (patched > 0) filesUpdated += 1;
  }

  const files = (await listAgentSessionsFiles(agentsDir)).filter(
    (file) => !migratedAgents.has(path.basename(path.dirname(path.dirname(file)))),
  );
  for (const file of files) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(await fs.readFile(file, "utf-8"));
    } catch (err) {
      console.error(`[openclaw-config] Skipping unreadable sessions file ${file}:`, err);
      continue;
    }
    if (!parsed || typeof parsed !== "object") continue;

    const sessions = parsed as Record<string, Record<string, unknown>>;
    let touchedInFile = 0;
    for (const session of Object.values(sessions)) {
      if (!session || typeof session !== "object") continue;
      if (!applyToSession(session)) continue;
      touchedInFile += 1;
    }

    if (touchedInFile === 0) continue;
    try {
      await atomicWriteSessionsFile(file, sessions);
      filesUpdated += 1;
      sessionsUpdated += touchedInFile;
    } catch (err) {
      console.error(`[openclaw-config] Failed to write patched sessions file ${file}:`, err);
    }
  }

  return { filesUpdated, sessionsUpdated, sessionsSkipped };
}

/**
 * Parse a fully-qualified model id "<provider>/<modelId>" (e.g.
 * "llamacpp/gemma4-e2b-it-q4_0"). Returns null when the format is
 * unrecognised — callers should fall back to skipping the session
 * sweep rather than writing a broken override.
 */
export function parseFullyQualifiedModel(fq: string): { provider: string; modelId: string } | null {
  const idx = fq.indexOf("/");
  if (idx <= 0 || idx === fq.length - 1) return null;
  return { provider: fq.slice(0, idx), modelId: fq.slice(idx + 1) };
}

export interface OpenClawConfig {
  [key: string]: unknown;
  /** OpenClaw 2's home for speech output (was messages.tts before 2026.8). */
  tts?: {
    provider?: string;
    providers?: Record<string, unknown>;
    [key: string]: unknown;
  };
  session?: {
    /** How direct messages are grouped into conversations. See {@link needsContactConversations}. */
    dmScope?: string;
    [key: string]: unknown;
  };
  channels?: {
    [name: string]: {
      enabled?: boolean;
      botToken?: string;
      /** Indirect credential ("read it from this env var"). Discord uses this
       *  form rather than a literal `botToken` — see setDiscordToken. */
      token?: { source?: string; provider?: string; id?: string };
      dmPolicy?: string;
      allowFrom?: string[];
      streaming?: { mode?: string; [key: string]: unknown };
      [key: string]: unknown;
    };
  };
  /**
   * Where a `token: {source, provider, id}` reference is resolved FROM.
   * OpenClaw looks the `provider` name up in here; there is no implicit
   * default, so a reference without a matching entry is unresolvable at
   * runtime. See {@link envSecretRef}.
   */
  secrets?: {
    providers?: Record<string, { source?: string; [key: string]: unknown }>;
    [key: string]: unknown;
  };
  /**
   * Plugin registry. `entries.<id>.enabled` is what makes the gateway TRUST an
   * external (non-bundled) plugin; without it a configured channel is refused
   * even though the package is installed. See {@link trustChannelPlugin}.
   */
  plugins?: {
    entries?: Record<string, { enabled?: boolean; [key: string]: unknown }>;
    [key: string]: unknown;
  };
  tools?: {
    profile?: string;
    /** OpenClaw's Tool Search; unset means on. Off while the primary is on the device (src/lib/local-tool-search.ts). */
    toolSearch?: boolean | { enabled?: boolean; mode?: string; [key: string]: unknown };
    web?: { search?: { enabled?: boolean } };
    /** Which conversations the assistant's session tools reach; unset means "all". See {@link USER_SESSION_TOOLS_VISIBILITY}. */
    sessions?: { visibility?: string; [key: string]: unknown };
    /** What each sender in a chat app may have the assistant use. See {@link limitContactTools}. */
    toolsBySender?: Record<string, unknown>;
    // Media understanding — the surface a channel voice note is transcribed
    // through. Not a models[] row: it has its own endpoint and its own ordered
    // list of engines (src/lib/stt-preference.ts builds the audio one).
    media?: {
      audio?: { baseUrl?: string; models?: unknown[]; [key: string]: unknown };
      /** OpenClaw 2's shared media-model list (audio rows carry capabilities: ["audio"]). */
      models?: unknown[];
      [key: string]: unknown;
    };
  };
  commands?: {
    /** Who the owner is in the chat apps: the first contact approved, or whoever the owner adds. */
    ownerAllowFrom?: unknown[];
    [key: string]: unknown;
  };
  auth?: {
    profiles?: Record<string, { provider?: string; mode?: string }>;
    /**
     * The order a turn tries one provider's profiles in, when the owner (or
     * ClawBox's own account pool) has stated one: `auth.order.openai =
     * ["openai:manual", "openai:chatgpt"]`. Core takes its STORED order first
     * (`openclaw models auth order set`, read through `readGatewayProviderAuth`)
     * and this one only when none is stored, so a reader that must name the
     * credential a turn will use has to ask both — see
     * `providerCredentialLane` in provider-status.ts.
     */
    order?: Record<string, string[]>;
  };
  models?: {
    mode?: string;
    providers?: Record<string, {
      // `baseUrl` appears at both levels and the model-level one wins:
      // OpenClaw resolves a row's endpoint as `model.baseUrl ?? provider.baseUrl`
      // and only then falls back to the provider's own default host. Callers
      // deciding where a configured row actually points need to see both.
      baseUrl?: string;
      models?: Array<{ id?: string; name?: string; baseUrl?: string; api?: string; [key: string]: unknown }>;
      [key: string]: unknown;
    }>;
  };
  agents?: {
    /**
     * One entry per configured agent, keyed by agent id. ClawBox's own is
     * `main`; an owner can add more from the Terminal, which is what makes
     * {@link openclawSkillsAgentArgs} necessary.
     */
    entries?: Record<string, unknown>;
    defaults?: {
      // NOT widened to `ToolModelSlot`, deliberately: the core coerces a bare
      // string here too, but every reader of the CHAT model slot is outside
      // TASK-755 and none of them was measured, so widening the type would only
      // scatter narrowing over code this card did not test. Its own card.
      model?: { primary?: string; fallbacks?: string[] };
      /** OpenClaw 2's explicit model restrictions, independent of the primary. */
      modelPolicy?: { allow?: string[]; [key: string]: unknown };
      // Which model the `image_generate` tool draws with. Same shape as
      // `model`, entirely separate key — and distinct again from `imageModel`,
      // which selects the vision (image *understanding*) model.
      imageGenerationModel?: ToolModelSlot;
      /** OpenClaw 2's home for the same choice: mediaModels.image. */
      mediaModels?: { image?: ToolModelSlot; [key: string]: unknown };
      // Which model *looks at* an image — the vision model OpenClaw resolves
      // when a text-only session model is handed a picture and the `image`
      // tool has to describe it. Same shape, separate key from
      // `imageGenerationModel`; nothing aliases the two.
      imageModel?: ToolModelSlot;
      workspace?: string;
      // `model`: OpenClaw 2026.10's summarization model, written while the
      // primary is on the box (src/lib/local-compaction-model.ts).
      compaction?: { reserveTokensFloor?: number; model?: string };
    };
  };
}

function getOllamaProxyBaseUrl(): string {
  return `${getLocalAiProxyRootUrl()}/setup-api/local-ai/ollama`;
}

function normalizeLocalProvider(provider: string | null | undefined): "llamacpp" | "ollama" | null {
  if (!provider) return null;
  const normalized = provider.trim().toLowerCase();
  if (normalized.startsWith("llamacpp")) return "llamacpp";
  if (normalized.startsWith("ollama")) return "ollama";
  return null;
}

function toLocalModel(provider: "llamacpp" | "ollama", modelId: string | null | undefined): string | null {
  const trimmed = modelId?.trim();
  if (!trimmed) return null;
  return `${provider}/${trimmed}`;
}

/**
 * The name half of "can this Ollama model chat?": nobody tags a chat model
 * "embed". `ollamaModelCanChat` (ollama-capabilities.ts) asks Ollama's own
 * `/api/show` first and falls back to this; `inferConfiguredLocalModel` below
 * runs with no Ollama to ask, so for it the name is the whole rule.
 */
export function ollamaModelNameCanChat(modelId: string): boolean {
  return !/embed/i.test(modelId);
}

// An Ollama model that only embeds is no local CHAT model. The llama.cpp
// migration leaves the retired embedder declared under `models.providers
// .ollama.models`, and taking that list's first entry made it the box's local
// model for EVERY reader of this — the picker, `setup/status`, and the
// fallback writer, which then put it in `agents.defaults.model.fallbacks`,
// where a cloud outage would route the chat to a model that cannot produce a
// word, and where this inference would then find it FIRST (the UI sweep of
// 2026-09-07). Refused here, at the inference, rather than at one consumer.
function isLocalChatCandidate(provider: "llamacpp" | "ollama", modelId: string): boolean {
  return provider !== "ollama" || ollamaModelNameCanChat(modelId);
}

export function inferConfiguredLocalModel(config: OpenClawConfig): { provider: "llamacpp" | "ollama"; model: string } | null {
  const modelDefaults = config.agents?.defaults?.model;
  const localCandidates = [
    ...(Array.isArray(modelDefaults?.fallbacks) ? modelDefaults.fallbacks : []),
    modelDefaults?.primary,
  ]
    .filter((value): value is string => typeof value === "string")
    .map((value) => {
      const [provider, ...rest] = value.split("/");
      const normalizedProvider = normalizeLocalProvider(provider);
      if (!normalizedProvider || rest.length === 0) return null;
      if (!isLocalChatCandidate(normalizedProvider, rest.join("/"))) return null;
      return { provider: normalizedProvider, model: value };
    })
    .filter((value): value is { provider: "llamacpp" | "ollama"; model: string } => value !== null);

  if (localCandidates.length > 0) {
    return localCandidates[0];
  }

  const providerDefs = config.models?.providers ?? {};
  for (const provider of ["llamacpp", "ollama"] as const) {
    const declared = providerDefs[provider]?.models ?? [];
    const first = declared.find((entry) => typeof entry?.id === "string" && isLocalChatCandidate(provider, entry.id));
    const candidate = toLocalModel(provider, first?.id);
    if (candidate) {
      return { provider, model: candidate };
    }
  }

  return null;
}

/** A JSON value that can hold named keys — i.e. not an array, null or a primitive. */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function readConfig(): Promise<OpenClawConfig> {
  // Same file, same root rule as the writers' reader — an unreadable file is
  // the one place they differ: a reader gets `{}`, a writer gets the throw.
  //
  // Inside a config write transaction the answer is the file with the staged
  // writes laid over it — the config the commit will leave — so a step that
  // reads what an earlier step of the same request wrote still sees it. An
  // unreadable file stays `{}`: there is nothing to lay them over.
  let config: OpenClawConfig;
  try {
    config = await readConfigFileForWrite();
  } catch {
    return {};
  }
  return overlayConfigWrites(config);
}

/**
 * {@link readConfig}, except that only an ENOENT is allowed to mean "there is
 * no config".
 *
 * `readConfig` answers `{}` to every failure alike — a missing file, an EACCES,
 * a file caught half-written by a concurrent `config set`. That is the right
 * default for the many callers asking "is X switched on?", where UNKNOWN and NO
 * lead to the same harmless place.
 *
 * It is the wrong default for a caller that is about to SKIP a repair because
 * the thing it repairs reads as already absent. There, `{}` from an unreadable
 * file is indistinguishable from a genuinely clean config, so the repair is
 * quietly declared unnecessary and the route reports success while the state it
 * promised to remove is still on disk.
 *
 * So: ENOENT returns `{}` (there is nothing to read, and nothing to repair),
 * and every other read or parse failure throws.
 *
 * Inside a config write transaction the staged writes are laid over the file,
 * as for {@link readConfig}.
 */
export async function readConfigStrict(): Promise<OpenClawConfig> {
  return overlayConfigWrites(await readConfigFileStrict());
}

/** {@link readConfigStrict} of the FILE, whatever a transaction has staged. */
async function readConfigFileStrict(): Promise<OpenClawConfig> {
  const parsed = await parseConfigFileIfPresent();
  if (parsed === undefined) return {};
  // Deliberately the OPPOSITE of readConfig's answer for the same file. This
  // function exists so a caller about to skip a repair cannot be told "already
  // clean" by a config it could not read, and a root array or primitive is
  // exactly that: parseable, and not a config. Normalising it to `{}` here
  // would hand back the false "nothing to remove" this variant was written to
  // prevent.
  if (!isPlainObject(parsed)) {
    throw new Error("openclaw.json does not contain a configuration object");
  }
  return parsed as OpenClawConfig;
}

/**
 * The read half of a read-modify-write.
 *
 * `readConfig` answers `{}` to every failure alike, and a writer that starts
 * from that `{}` and saves has just replaced the whole file with the one block
 * it was asked to add — every model provider, auth profile and gateway setting
 * gone, and the route answers 200. That is exactly what a momentarily
 * unreadable file produces: an EACCES, a file caught half-written by a
 * concurrent `openclaw config set`. So here a file that cannot be read or
 * parsed THROWS, the route answers 500, and the config on disk is untouched.
 *
 * Two shapes are still forgiven, deliberately. ENOENT is the first-run
 * contract: there is nothing to lose. And a parseable non-object root (`[]`,
 * `"nope"`, `3`, `null`) is a file OpenClaw cannot load at all — the gateway
 * exits 78/CONFIG on it — so there is no working configuration to protect, and
 * the writers repair it inside the same atomic write (see
 * {@link ensurePlainObject}). That last case is the one difference from
 * {@link readConfigStrict}, whose callers are about to SKIP a repair and must
 * not be told "already clean" by a root that is not a config.
 *
 * A writer that reads here writes the whole file back, so an open config write
 * transaction is flushed first: what it staged lands — validated — before the
 * read, and the write cannot carry it unvalidated or drop it.
 */
export async function readConfigForWrite(): Promise<OpenClawConfig> {
  await flushConfigWrites();
  return readConfigFileForWrite();
}

/** {@link readConfigForWrite} without the flush: the file as it is. */
async function readConfigFileForWrite(): Promise<OpenClawConfig> {
  const parsed = await parseConfigFileIfPresent();
  // The ROOT is a container too, and it is the one every helper below stands
  // on. A file holding `[]` parses fine, so without this the writers attach
  // their keys to an array and `JSON.stringify` drops all of them; a root
  // string or number makes the first assignment throw in strict mode. See
  // {@link ensurePlainObject}.
  return isPlainObject(parsed) ? (parsed as OpenClawConfig) : {};
}

/**
 * openclaw.json exists but could not be read or parsed. The message is the
 * one the owner sees — the Telegram routes answer it as the 500 body — so it
 * says what happened and what was (not) done, never the parser's internals or
 * the file's absolute path. The underlying error is kept on `cause`.
 */
export class OpenclawConfigUnreadableError extends Error {
  readonly code = "config_unreadable";

  constructor(cause: unknown) {
    const reason =
      cause instanceof SyntaxError
        ? "it is not valid JSON"
        : (cause as NodeJS.ErrnoException)?.code ?? "read failed";
    super(
      `OpenClaw's configuration file (openclaw.json) could not be read (${reason}), so nothing was saved. Check the file and try again.`,
      { cause },
    );
    this.name = "OpenclawConfigUnreadableError";
  }
}

/**
 * The file's parsed JSON, or `undefined` when there is no file (JSON.parse
 * never yields `undefined`, so the sentinel cannot collide with content).
 * Every other read error and every parse error surfaces as
 * {@link OpenclawConfigUnreadableError} — the callers above exist to tell "no
 * config" apart from "could not read the config".
 */
async function parseConfigFileIfPresent(): Promise<unknown> {
  let raw: string;
  try {
    raw = await fs.readFile(CONFIG_PATH, "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return undefined;
    throw new OpenclawConfigUnreadableError(err);
  }
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new OpenclawConfigUnreadableError(err);
  }
}

/**
 * Return `container[key]` as a plain object, REPLACING first whatever else is
 * there — an array, a string, a number, a boolean.
 *
 * `??=` is not enough for this, and the difference does not show up until the
 * write has already been reported as successful:
 *
 *   * `[]` is not nullish, so `config.plugins ??= {}` keeps the array. The next
 *     assignment attaches a NAMED PROPERTY to it, and `JSON.stringify` — which
 *     is how every config write in this module reaches disk — drops named
 *     properties of arrays. The save writes a config missing the very key it
 *     was called to add, and answers 200.
 *   * `[].entries` is not nullish either: it is `Array.prototype.entries`. So
 *     `plugins.entries ??= {}` keeps the intrinsic and the channel's trust
 *     entry is written onto a shared JS function. Measured: after one such
 *     save, an unrelated `[].entries.discord` reads `{"enabled":true}` for the
 *     rest of the server process's life.
 *   * a string or a number is worse again — assigning a property to a
 *     primitive THROWS in strict mode (ES modules always are), so the save dies
 *     halfway as an opaque 500.
 *
 * Replacing rather than refusing is deliberate, and it is the opposite of the
 * choice {@link envSecretRef} makes one screen down. A non-object `secrets` is
 * the operator's own credential wiring: we cannot interpret it, and overwriting
 * it would break channels that resolve through it today, so that path refuses
 * and writes nothing. A non-object `plugins`/`channels`/`agents`/`gateway` is
 * not a shape OpenClaw's schema can load at all — the gateway exits 78/CONFIG
 * on it — so there is no working configuration to protect, and refusing would
 * only leave the box stuck in the state it is already broken in. Normalising
 * repairs it inside the same atomic write.
 */
function ensurePlainObject(container: Record<string, unknown>, key: string): Record<string, unknown> {
  const existing = container[key];
  if (isPlainObject(existing)) return existing;
  const replacement: Record<string, unknown> = {};
  container[key] = replacement;
  return replacement;
}

/** The config as a bag of keys, for the container helpers above. */
function asBag(config: OpenClawConfig): Record<string, unknown> {
  return config as Record<string, unknown>;
}

/**
 * The existing block for one channel, as something safe to spread.
 *
 * Every channel writer here rebuilds the block as `{...existing, enabled, …}`
 * so it can drop the keys it re-secures. Spreading a STRING splits it into
 * indexed characters (`"on"` becomes `{"0":"o","1":"n"}`), and one key OpenClaw
 * does not know takes the whole gateway down with exit 78/CONFIG — every other
 * channel with it. A block that is not a plain object carries nothing worth
 * merging, so it is treated as absent.
 */
function existingChannelBlock(
  channels: Record<string, unknown>,
  channelId: string,
): Record<string, unknown> {
  const existing = channels[channelId];
  return isPlainObject(existing) ? existing : {};
}

/**
 * Write `file` at 0600, temp-then-rename, without a window at a looser mode.
 *
 * `rename` swaps the INODE, so a temp written under the process umask takes its
 * mode with it and whatever the destination had is gone. Measured on an
 * OpenClaw box: `~/.openclaw/openclaw.json` is 0600 and the service user's
 * umask is 0002, so a plain temp-then-rename left the file holding
 * `channels.telegram.botToken` and the gateway's auth token at 0664 — readable
 * by every account on the device, from a save that reported success.
 *
 * 0600 unconditionally, not the mode the file happens to have: every box that
 * already took an update is sitting at that 0664, nothing on the device chmods
 * this file, and preserving what the defect widened would leave its own victims
 * the only boxes the fix never reaches. It is also what OpenClaw's own CLI
 * created the file with, and what `config-store.ts`, `writeDiscordGatewayEnv`,
 * `email-pending.ts` and `writeAuthProfiles` all force for the same reason.
 *
 * The stale temp is removed first, because `writeFile`'s `mode` is ignored for
 * a file that already exists — a temp left at 0666 by a crashed write would
 * otherwise hold the whole credential file at that mode until the chmod, and
 * carry it across the rename if the chmod failed.
 */
async function writeSecretJsonAtomically(file: string, data: unknown): Promise<void> {
  const tmpPath = untraced(`${file}.tmp`);
  await fs.rm(tmpPath, { force: true });
  await fs.writeFile(tmpPath, JSON.stringify(data, null, 2), { mode: 0o600, encoding: "utf-8" });
  try {
    await fs.chmod(tmpPath, 0o600);
  } catch {
    // Best-effort, as everywhere else here: a failed chmod must not turn a
    // working save into an error. The `mode` above already covers the ordinary
    // path, where the temp did not exist.
  }
  await fs.rename(tmpPath, file);
}

/**
 * The config file's content, as a digest; "absent" when there is no file, and
 * "unreadable" when there is one this process could not read. The content
 * alone: an in-place rewrite of the same size inside one mtime tick is a
 * change, while a rename that left the same bytes, or a touch, is not one. The
 * file is small and usually in the page cache; one synchronous read per
 * whole-file write.
 */
function configFileFingerprint(): string {
  try {
    return createHash("sha256").update(fsSync.readFileSync(CONFIG_PATH)).digest("hex");
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "ENOENT" ? "absent" : "unreadable";
  }
}

export async function writeConfig(config: OpenClawConfig): Promise<void> {
  // A whole-file write inside an open config write transaction: what the
  // transaction staged lands first (validated), so this write — read through
  // the overlay or not — neither carries it unvalidated nor drops it.
  await flushConfigWrites();
  // Never under a gateway that is starting (`@/lib/gateway-start-guard`). The
  // caller read the file before this wait; a file that moved during it (the
  // gateway's own start writes it) is not written over with that snapshot, and
  // neither is one that could not be read: unread is not unchanged.
  const readAs = configFileFingerprint();
  if (await holdWhileGatewayStarts("writeConfig")) {
    const nowAs = configFileFingerprint();
    if (nowAs !== readAs || nowAs === "unreadable") throw new ConfigChangedWhileHeldError();
  }
  await writeConfigFile(config);
}

/**
 * The whole-file write alone, for a caller inside the core's config lock that
 * already flushed and waited out a starting gateway before taking it: holding
 * again with the lock taken would keep the gateway's own pre-start CLI writes
 * out of the lock for the whole pre-start.
 */
async function writeConfigFile(config: OpenClawConfig): Promise<void> {
  await fs.mkdir(OPENCLAW_HOME, { recursive: true });
  await writeSecretJsonAtomically(CONFIG_PATH, config);
}

const OPENCLAW_CONFIG_LOCK_STALE_MS = 30_000;
const OPENCLAW_CONFIG_LOCK_MAX_BYTES = 1024 * 1024;

type FileStat = Awaited<ReturnType<typeof fs.lstat>>;
type LockOwnerPayload = {
  pid?: number;
  createdAt?: string;
  starttime?: number;
  clawboxOwnerToken?: string;
};
type LockSnapshot = { raw: string; payload: LockOwnerPayload | null; stat: FileStat };

/** True only when both stats name the same filesystem object. */
function sameFileIdentity(left: FileStat, right: FileStat): boolean {
  return BigInt(left.dev) === BigInt(right.dev) && BigInt(left.ino) === BigInt(right.ino);
}

/** Normalize Stats/BigIntStats' millisecond timestamp overload to a number. */
function fileMtimeMs(stat: FileStat): number {
  return Number(stat.mtimeMs);
}

/** Read Linux's process-start identity, which disambiguates a reused PID. */
async function processStarttime(pid: number): Promise<number | null> {
  if (process.platform !== "linux" || !Number.isInteger(pid) || pid <= 0) return null;
  try {
    const raw = await fs.readFile(`/proc/${pid}/stat`, "utf8");
    const commEnd = raw.lastIndexOf(")");
    if (commEnd < 0) return null;
    const fields = raw.slice(commEnd + 1).trimStart().split(/\s+/);
    const value = Number(fields[19]);
    return Number.isInteger(value) && value >= 0 ? value : null;
  } catch {
    return null;
  }
}

/** Prove a PID dead without treating EPERM or an unreadable procfs as death. */
async function pidIsDefinitelyDead(pid: number): Promise<boolean> {
  if (!Number.isInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ESRCH";
  }
  if (process.platform !== "linux") return false;
  try {
    return /^State:\s+Z\b/m.test(await fs.readFile(`/proc/${pid}/status`, "utf8"));
  } catch {
    return false;
  }
}

/**
 * Read one stable, bounded snapshot of a sidecar without following symlinks.
 * A changed inode or oversized/malformed payload is retained, never guessed
 * stale; fail-closed is the safe direction for another process's lock.
 */
async function readLockSnapshot(lockPath: string): Promise<LockSnapshot | null> {
  const noFollow = typeof fsSync.constants.O_NOFOLLOW === "number" ? fsSync.constants.O_NOFOLLOW : 0;
  const nonBlock = typeof fsSync.constants.O_NONBLOCK === "number" ? fsSync.constants.O_NONBLOCK : 0;
  let handle: Awaited<ReturnType<typeof fs.open>> | null = null;
  try {
    // Open first, with symlink following disabled, then inspect and read only
    // through that pinned descriptor. A pathname lstat before open is a TOCTOU:
    // another process can replace the sidecar between the check and use. The
    // post-read lstat below is only an identity proof that this still-pinned
    // file remains the path's current owner.
    handle = await fs.open(lockPath, fsSync.constants.O_RDONLY | noFollow | nonBlock);
    const opened = await handle.stat();
    if (!opened.isFile()) return null;
    const capacity = Math.min(opened.size, OPENCLAW_CONFIG_LOCK_MAX_BYTES) + 1;
    const buffer = Buffer.alloc(capacity);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > OPENCLAW_CONFIG_LOCK_MAX_BYTES) return null;
    const after = await fs.lstat(lockPath).catch(() => null);
    if (!after?.isFile() || !sameFileIdentity(opened as FileStat, after)) return null;
    const raw = buffer.subarray(0, bytesRead).toString("utf8");
    let payload: LockOwnerPayload | null = null;
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        payload = parsed as LockOwnerPayload;
      }
    } catch {
      // OpenClaw's ownership token is whitespace, so its payload remains valid
      // JSON. Any other trailing content is not an owner we can safely judge.
    }
    return { raw, payload, stat: after };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ELOOP") return null;
    throw err;
  } finally {
    await handle?.close().catch(() => {});
  }
}

/** Apply OpenClaw's dead-PID/expired-owner stale policy to one snapshot. */
async function lockIsStale(snapshot: LockSnapshot): Promise<boolean> {
  const payload = snapshot.payload;
  const pid = typeof payload?.pid === "number" && Number.isInteger(payload.pid) && payload.pid > 0
    ? payload.pid
    : null;
  if (pid !== null) {
    if (typeof payload?.starttime === "number" && Number.isInteger(payload.starttime) && payload.starttime >= 0) {
      const current = await processStarttime(pid);
      if (current !== null && current !== payload.starttime) return true;
    }
    // A valid, live PID wins over an old createdAt, exactly as OpenClaw's own
    // shouldRemoveDeadOwnerOrExpiredLock policy does.
    return pidIsDefinitelyDead(pid);
  }
  const createdAt = typeof payload?.createdAt === "string" ? Date.parse(payload.createdAt) : Number.NaN;
  // A crash can leave the exclusively-created sidecar empty, before its owner
  // payload is written. Missing/malformed owner data ages by the file itself;
  // otherwise that zero-byte lock can never be reclaimed.
  const ownerTimestamp = Number.isFinite(createdAt) ? createdAt : fileMtimeMs(snapshot.stat);
  return Number.isFinite(ownerTimestamp) && Date.now() - ownerTimestamp > OPENCLAW_CONFIG_LOCK_STALE_MS;
}

type ReclaimGuardState = "missing" | "active" | "reclaimed";

/**
 * Inspect OpenClaw's reclaim guard through a pinned directory descriptor.
 * A recent guard is live and retained. An abandoned guard ages out after the
 * same 30 s as its lock. Reclamation first atomically renames the path to an
 * unpredictable quarantine: a successor created at the canonical path is
 * never removed, and the moved directory is deleted only when its descriptor
 * identity is the stale directory we observed.
 */
async function inspectReclaimGuard(guardPath: string): Promise<ReclaimGuardState> {
  const noFollow = typeof fsSync.constants.O_NOFOLLOW === "number" ? fsSync.constants.O_NOFOLLOW : 0;
  const nonBlock = typeof fsSync.constants.O_NONBLOCK === "number" ? fsSync.constants.O_NONBLOCK : 0;
  const directory = typeof fsSync.constants.O_DIRECTORY === "number" ? fsSync.constants.O_DIRECTORY : 0;
  let handle: Awaited<ReturnType<typeof fs.open>> | null = null;
  try {
    handle = await fs.open(guardPath, fsSync.constants.O_RDONLY | noFollow | nonBlock | directory);
    const opened = await handle.stat() as FileStat;
    if (!opened.isDirectory()) return "active";
    const guardMtimeMs = fileMtimeMs(opened);
    if (!Number.isFinite(guardMtimeMs) || Date.now() - guardMtimeMs <= OPENCLAW_CONFIG_LOCK_STALE_MS) {
      return "active";
    }
    const quarantinePath = untraced(`${guardPath}.quarantine-${randomUUID()}`);
    try {
      await fs.rename(guardPath, quarantinePath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return "missing";
      if (code === "EEXIST" || code === "ENOTEMPTY") return "active";
      throw err;
    }

    let movedHandle: Awaited<ReturnType<typeof fs.open>> | null = null;
    try {
      movedHandle = await fs.open(quarantinePath, fsSync.constants.O_RDONLY | noFollow | nonBlock | directory);
      const moved = await movedHandle.stat() as FileStat;
      if (!moved.isDirectory() || !sameFileIdentity(opened, moved)) {
        // The canonical path was replaced between open and rename. Retain the
        // moved successor under quarantine and restore guard *presence* with
        // an exclusive mkdir; never rename over a newer live guard.
        await fs.mkdir(guardPath).catch((err) => {
          if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
        });
        return "active";
      }
      try {
        await fs.rmdir(quarantinePath);
        return "reclaimed";
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "ENOENT") return "reclaimed";
        if (code === "EEXIST" || code === "ENOTEMPTY") {
          await fs.mkdir(guardPath).catch((mkdirErr) => {
            if ((mkdirErr as NodeJS.ErrnoException).code !== "EEXIST") throw mkdirErr;
          });
          return "active";
        }
        throw err;
      }
    } finally {
      await movedHandle?.close().catch(() => {});
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return "missing";
    if (code === "ELOOP" || code === "ENOTDIR") return "active";
    throw err;
  } finally {
    await handle?.close().catch(() => {});
  }
}

/** Remove only the exact inode and bytes represented by `snapshot`. */
async function unlinkUnchangedSnapshot(lockPath: string, snapshot: LockSnapshot): Promise<boolean> {
  const current = await readLockSnapshot(lockPath);
  if (!current || !sameFileIdentity(snapshot.stat, current.stat) || snapshot.raw !== current.raw) return false;
  try {
    await fs.unlink(lockPath);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  }
}

/** Reclaim one proven-stale lock under OpenClaw's `.reclaim` hand-off guard. */
async function reclaimStaleLock(lockPath: string): Promise<boolean> {
  const observed = await readLockSnapshot(lockPath);
  if (!observed || !(await lockIsStale(observed))) return false;
  const guardPath = `${lockPath}.reclaim`;
  try {
    await fs.mkdir(guardPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw err;
  }
  try {
    const current = await readLockSnapshot(lockPath);
    if (!current
      || !sameFileIdentity(observed.stat, current.stat)
      || observed.raw !== current.raw
      || !(await lockIsStale(current))) return false;
    return unlinkUnchangedSnapshot(lockPath, current);
  } finally {
    await fs.rmdir(guardPath).catch(() => {});
  }
}

/** Release our sidecar only while its inode or unique owner token is ours. */
async function releaseOwnedLock(lockPath: string, heldStat: FileStat | null, ownerToken: string): Promise<void> {
  const current = await readLockSnapshot(lockPath).catch(() => null);
  if (!current) return;
  const owns = heldStat
    ? sameFileIdentity(heldStat, current.stat)
    : current.payload?.clawboxOwnerToken === ownerToken;
  if (owns) await unlinkUnchangedSnapshot(lockPath, current).catch(() => {});
}

/**
 * Run one direct config mutation under OpenClaw 2's cross-process sidecar
 * lock. The core CLI uses an exclusive `openclaw.json.lock` regular file for
 * the same purpose, so holding it serializes direct writes with gateway and
 * CLI mutations as well as other setup writers that acquire this lock.
 */
async function withOpenclawConfigSidecarLock<T>(mutate: () => Promise<T>): Promise<T> {
  // BEFORE the lock: the flush is a gateway or CLI write, and those take this
  // same lock — flushed from inside it, each would wait on the other.
  await flushConfigWrites();
  // Also before it: a starting gateway is waited out with the lock free, so
  // the read inside `mutate` is taken after the wait, not before it.
  await holdWhileGatewayStarts("locked config write");
  const lockPath = untraced(`${CONFIG_PATH}.lock`);
  const reclaimGuardPath = `${lockPath}.reclaim`;
  const deadline = Date.now() + 30_000;
  let attempt = 0;
  let lockHandle: Awaited<ReturnType<typeof fs.open>>;
  let heldStat: FileStat | null = null;
  const ownerToken = randomUUID();
  const starttime = await processStarttime(process.pid);
  const ownerRaw = JSON.stringify({
    pid: process.pid,
    createdAt: new Date().toISOString(),
    ...(starttime === null ? {} : { starttime }),
    clawboxOwnerToken: ownerToken,
  }) + "\n";

  // `readConfigStrict` deliberately treats ENOENT as a fresh `{}` config and
  // `writeConfig` creates this directory. The lock has to preserve that same
  // first-run contract rather than failing one step earlier when even the
  // OpenClaw home directory does not exist yet.
  await fs.mkdir(OPENCLAW_HOME, { recursive: true });

  while (true) {
    try {
      const guardState = await inspectReclaimGuard(reclaimGuardPath);
      if (guardState === "active") {
        throw Object.assign(new Error(`config lock reclamation is active: ${reclaimGuardPath}`), { code: "EEXIST" });
      }
      if (guardState === "reclaimed") continue;
      lockHandle = await fs.open(lockPath, "wx", 0o600);
      let acquisitionError: unknown = null;
      try {
        heldStat = await lockHandle.stat() as FileStat;
      } catch (err) {
        acquisitionError = err;
      }
      try {
        await lockHandle.writeFile(ownerRaw, "utf8");
      } catch (err) {
        acquisitionError ??= err;
      }
      if (acquisitionError) {
        await lockHandle.close().catch(() => {});
        await releaseOwnedLock(lockPath, heldStat, ownerToken);
        throw acquisitionError;
      }
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
        throw err;
      }
      if (await reclaimStaleLock(lockPath)) continue;
      if (Date.now() >= deadline) throw err;
      const delayMs = Math.min(250, Math.round(25 * (1.2 ** attempt)));
      attempt += 1;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }

  try {
    return await mutate();
  } finally {
    await lockHandle.close().catch(() => {});
    await releaseOwnedLock(lockPath, heldStat, ownerToken);
  }
}

/**
 * Set only `agents.defaults.model.primary` without catalog validation.
 *
 * This is reserved for the setup contract that accepts a placeholder API key:
 * OpenClaw 2's CLI rejects the model when its live catalog cannot authenticate,
 * even though the gateway may keep that unresolved reference at rest. The
 * complete-file fallback must nevertheless use the core's sidecar lock so it
 * cannot overwrite a concurrent provider, auth, or gateway mutation.
 */
export async function setPrimaryModelWithoutCatalogValidation(modelRef: string): Promise<void> {
  if (!parseFullyQualifiedModel(modelRef)) {
    throw new Error(`Invalid fully-qualified model reference: ${modelRef}`);
  }
  await withOpenclawConfigSidecarLock(async () => {
    const config = await readConfigStrict();
    const agents = (config.agents ??= {});
    const defaults = (agents.defaults ??= {}) as Record<string, unknown>;
    const model = (defaults.model ??= {}) as Record<string, unknown>;
    model.primary = modelRef;
    await writeConfigFile(config);
  });
}

/**
 * Set openclaw.json's `auth.order.<provider>` with the gateway stopped (the
 * Anthropic pool's offline window): the read, the change and the write are ONE
 * step under core's sidecar lock, a starting gateway waited out before it is
 * taken. Every other key is written back as the file holds it at that moment,
 * so an edit that landed after an earlier read — a staged write flushed, a CLI
 * or gateway write, the owner's own — is never written over with an older
 * snapshot.
 */
export async function setConfigAuthOrderOffline(provider: string, profileIds: readonly string[]): Promise<void> {
  await withOpenclawConfigSidecarLock(async () => {
    const config = (await readConfigFileForWrite()) as Record<string, unknown>;
    const auth = isPlainObject(config.auth) ? (config.auth as Record<string, unknown>) : {};
    const order = isPlainObject(auth.order) ? (auth.order as Record<string, unknown>) : {};
    config.auth = { ...auth, order: { ...order, [provider]: [...profileIds] } };
    await writeConfigFile(config as OpenClawConfig);
  });
}

/**
 * Grant the equivalent Flash alias only while the policy explicitly allows
 * former Pro. The native cross-process lock covers the read, permission check,
 * append and atomic write, so concurrent CLI/gateway edits cannot be replaced
 * by an allowlist captured earlier in the chat request.
 *
 * This narrow repair completes before the separate, validated primary-model
 * CLI write. If that later write fails, the added Flash permission remains;
 * no existing permissions or restrictions are removed.
 */
export async function repairClawboxAiFlashModelPolicy(): Promise<boolean> {
  return withOpenclawConfigSidecarLock(async () => {
    const config = await readConfigStrict();
    const allow = config.agents?.defaults?.modelPolicy?.allow;
    if (!allow || !needsClawboxAiFlashPolicyRepair(config)) return false;
    allow.push(CLAWBOX_AI_CHAT_MODEL);
    await writeConfigFile(config);
    return true;
  });
}

/**
 * `skills.entries.<id>.enabled` — the switch the installed-app window flips.
 *
 * Written directly rather than through `openclaw config set`: that CLI costs
 * 10–17 s per call on the Jetson (the App Store's toggle used to spend a 10 s
 * budget on it and answer 500 after the value had already landed), while the
 * gateway hot-reloads exactly this key from the file, so a JSON write is the
 * same change without the wait. Absent means enabled, which is OpenClaw's
 * default too.
 */
export async function readSkillEnabled(skillId: string): Promise<boolean> {
  const config = await readConfig();
  const skills = config.skills;
  const entries = isPlainObject(skills) ? skills.entries : undefined;
  const entry = isPlainObject(entries) ? entries[skillId] : undefined;
  return !(isPlainObject(entry) && entry.enabled === false);
}

export async function setSkillEnabled(skillId: string, enabled: boolean): Promise<void> {
  // Guarded here, not only in the apps/settings route: `__proto__` would
  // resolve to Object.prototype in ensurePlainObject and write `enabled` onto
  // every object in the process without ever reaching the file, and a second
  // caller (an MCP tool, a CLI path) must not be able to reintroduce that.
  if (skillId === "__proto__" || skillId === "constructor" || skillId === "prototype") {
    throw new Error(`Invalid skill id: ${skillId}`);
  }
  const config = await readConfigStrict();
  const skills = ensurePlainObject(asBag(config), "skills");
  const entries = ensurePlainObject(skills, "entries");
  const entry = ensurePlainObject(entries, skillId);
  entry.enabled = enabled;
  await writeConfig(config);
}

/** What "Connect Google" changed in openclaw.json, so a disconnect can put it back. */
export interface GogSkillChange {
  /** `skills.entries.gog.enabled` before the connect: true, false, or null when absent. */
  enabledBefore: boolean | null;
  /** The connect added `env.vars.GOG_KEYRING_PASSWORD` (the box had no keyring password). */
  addedPassword: boolean;
  /** The connect added `skills.entries.gog.env.GOG_ACCOUNT` (none was set). */
  addedAccount: boolean;
}

const GOG_SKILL = "gog";

/**
 * The password gog's file keyring opens with in the gateway's runs, or null:
 * the config's `env.vars` (where "Connect Google" puts it), else the gateway's
 * global dotenv `~/.openclaw/.env` (where gog's SKILL.md sends an owner).
 */
export async function readGogKeyringPassword(): Promise<string | null> {
  const env = asBag(await readConfigStrict()).env;
  const vars = isPlainObject(env) ? env.vars : undefined;
  const fromConfig = isPlainObject(vars) ? vars.GOG_KEYRING_PASSWORD : undefined;
  if (typeof fromConfig === "string" && fromConfig) return fromConfig;
  let dotenv = "";
  try {
    dotenv = await fs.readFile(path.join(OPENCLAW_HOME, ".env"), "utf-8");
  } catch {
    return null;
  }
  for (const line of dotenv.split("\n")) {
    const m = /^\s*(?:export\s+)?GOG_KEYRING_PASSWORD\s*=\s*(.*?)\s*$/.exec(line);
    const value = m?.[1].replace(/^(['"])(.*)\1$/, "$2");
    if (value) return value;
  }
  return null;
}

/**
 * Turn on OpenClaw's bundled gog skill for the account "Connect Google" stored
 * in gog's keyring. The keyring is gog's file backend, which opens only with
 * GOG_KEYRING_PASSWORD in the process that runs gog — the agent's exec, a child
 * of the gateway. OpenClaw refuses that name as a `skills.entries.gog.env`
 * override (a secret the skill does not declare), so a NEW password goes to the
 * config's `env.vars`, the gateway's own environment (a change there restarts
 * the gateway); `addPassword` is null when the box already has one. GOG_ACCOUNT
 * goes to the skill's env, only when the owner has not picked an account.
 */
export async function connectGogSkill(opts: { account: string; addPassword: string | null }): Promise<GogSkillChange> {
  const config = await readConfigStrict();
  const bag = asBag(config);
  const entry = ensurePlainObject(ensurePlainObject(ensurePlainObject(bag, "skills"), "entries"), GOG_SKILL);
  const skillEnv = ensurePlainObject(entry, "env");
  const change: GogSkillChange = {
    enabledBefore: typeof entry.enabled === "boolean" ? entry.enabled : null,
    addedPassword: opts.addPassword !== null,
    addedAccount: !(typeof skillEnv.GOG_ACCOUNT === "string" && skillEnv.GOG_ACCOUNT),
  };
  if (change.addedAccount) skillEnv.GOG_ACCOUNT = opts.account;
  if (opts.addPassword !== null) ensurePlainObject(ensurePlainObject(bag, "env"), "vars").GOG_KEYRING_PASSWORD = opts.addPassword;
  entry.enabled = true;
  await writeConfig(config);
  return change;
}

/**
 * Undo {@link connectGogSkill}: drop what the connect added, and put `enabled`
 * back. While other accounts remain in gog's keyring the password and the
 * switch stay, because those accounts need both.
 */
export async function disconnectGogSkill(
  change: GogSkillChange,
  opts: { account: string; othersRemain: boolean },
): Promise<void> {
  const config = await readConfigStrict();
  const bag = asBag(config);
  const skills = bag.skills;
  const entries = isPlainObject(skills) ? skills.entries : undefined;
  const entry = isPlainObject(entries) ? entries[GOG_SKILL] : undefined;
  if (isPlainObject(entry)) {
    const skillEnv = isPlainObject(entry.env) ? entry.env : null;
    if (skillEnv && change.addedAccount && skillEnv.GOG_ACCOUNT === opts.account) delete skillEnv.GOG_ACCOUNT;
    if (skillEnv && Object.keys(skillEnv).length === 0) delete entry.env;
    // Only the switch the connect left on: one the owner turned off since is theirs.
    if (!opts.othersRemain && entry.enabled === true) {
      if (change.enabledBefore === null) delete entry.enabled;
      else entry.enabled = change.enabledBefore;
    }
  }
  const env = bag.env;
  if (!opts.othersRemain && change.addedPassword && isPlainObject(env) && isPlainObject(env.vars)) {
    delete env.vars.GOG_KEYRING_PASSWORD;
    if (Object.keys(env.vars).length === 0) delete env.vars;
    if (Object.keys(env).length === 0) delete bag.env;
  }
  await writeConfig(config);
}

/**
 * Drop `skills.entries.<id>` when an app is uninstalled, so a later install
 * under the same id does not inherit a stale `enabled: false`. Answers whether
 * anything was written; a config with no such entry is left untouched.
 */
export async function clearSkillEntry(skillId: string): Promise<boolean> {
  const config = await readConfigStrict();
  const skills = config.skills;
  const entries = isPlainObject(skills) ? skills.entries : undefined;
  if (!isPlainObject(entries) || !Object.prototype.hasOwnProperty.call(entries, skillId)) return false;
  delete entries[skillId];
  await writeConfig(config);
  return true;
}

/**
 * Keep Microsoft's bundled Edge TTS out of the speech chain.
 *
 * OpenClaw's fallback order is every registered speech provider sorted by a
 * hard-coded rank, and Microsoft (rank 30) sits between our cloud voice and
 * the on-device voice (rank 1000). Measured on this box: a failing ClawBox AI
 * call fell back to Microsoft's public web endpoint — a second cloud the
 * privacy notice never named — before Kokoro ever got the text. Nothing
 * reorders that rank; the documented switch is `providers.microsoft.enabled`,
 * which the provider's own isConfigured() honours everywhere: synthesis, the
 * auto-selected primary, the gateway's startup scope and `tts.status`.
 *
 * Two guards keep this a default, not a decree: an explicit boolean either way
 * is the owner's and is left alone, and the switch is only written on a box
 * that HAS its own voice (`tts-local-cli` registered). A box with no local
 * voice and no cloud entitlement would otherwise have no voice at all.
 */
export async function ensureMicrosoftTtsExcluded(): Promise<boolean> {
  const config = await readConfig();
  // OpenClaw 2 home first (top-level tts), then the pre-2026.8 messages.tts.
  // The switch is written back into whichever home the providers were found
  // in — writing the other one would be a key the running gateway refuses.
  const topLevel = (config as { tts?: Record<string, unknown> }).tts;
  const messages = (config as { messages?: Record<string, unknown> }).messages;
  const legacy = messages?.tts as { providers?: Record<string, unknown> } | undefined;
  const tts = (topLevel && typeof topLevel === "object" ? topLevel : undefined) ?? legacy;
  const providers = (tts as { providers?: Record<string, unknown> } | undefined)?.providers;
  if (!providers || typeof providers !== "object") return false;
  if (!providers["tts-local-cli"]) return false;
  const microsoft = providers.microsoft;
  const entry = microsoft && typeof microsoft === "object" ? (microsoft as Record<string, unknown>) : {};
  if (typeof entry.enabled === "boolean") return false;
  providers.microsoft = { ...entry, enabled: false };
  await writeConfig(config);
  return true;
}

export async function ensureLocalAiProxyUrls(): Promise<boolean> {
  const config = await readConfig();
  const providers = config.models?.providers;
  if (!providers) {
    return false;
  }

  let changed = false;

  // The bearer travels WITH the URL. This repair points the entry at ClawBox's
  // own local-AI proxy, and that proxy validates `Authorization` against
  // data/.local-ai-token and answers 401 to anything else — so moving the
  // baseUrl while leaving somebody else's apiKey beside it turns "the wrong
  // endpoint" into "a refused request on every single turn", which is not an
  // improvement. Only ever alongside a baseUrl WE just wrote: an entry already
  // on the proxy is left exactly as the owner has it.
  //
  // And the bearer is PROVIDER-WIDE. OpenClaw resolves a row's endpoint as
  // `model.baseUrl ?? provider.baseUrl` (see the `models.providers` type above)
  // and has no per-model credential slot, so `providers.<p>.apiKey` is the
  // bearer for every row under the entry. An entry carrying a row on ANOTHER
  // HOST is therefore one we cannot re-point without mailing this box's local-AI
  // token to that host on every turn of that row — so it is left exactly as its
  // owner wrote it.
  //
  // Foreign, not merely present. The same principle as `foreignOpenAiRoute` in
  // the configure route — a provider block we did not build is one to leave
  // alone rather than half-configure — but the test there can be sharper,
  // because ClawBox marks its own image rows and can recognise them. There is no
  // such marker on a llamacpp row, so ownership is decided by HOST: loopback and
  // the proxy's own authority are this box, and everything else (including a URL
  // that will not parse — guessing permissively is the wrong way to be wrong
  // about a credential) is not. Refusing over a row that points AT US would be a
  // false failure, and its sibling in `scripts/gateway-pre-start.sh` pays for
  // that one in a dead gateway: the entry it declines to complete has no
  // provider `baseUrl`, which OpenClaw's schema requires for this provider.
  //
  // A row without an id is skipped: `ModelDefinitionSchema` requires a non-empty
  // one, so such a row can never route a turn and its `baseUrl` can never
  // receive anything.
  const hostOf = (url: string): string | null => {
    try {
      return new URL(url).hostname.toLowerCase();
    } catch {
      return null;
    }
  };

  const routesToAnotherHost = (provider: Record<string, unknown>, proxyUrl: string): boolean => {
    const ours = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
    const proxyHost = hostOf(proxyUrl);
    if (proxyHost) ours.add(proxyHost);
    return (Array.isArray(provider.models) ? provider.models : []).some((row) => {
      if (!isPlainObject(row)) return false;
      if (typeof row.id !== "string" || row.id.trim() === "") return false;
      const baseUrl = typeof row.baseUrl === "string" ? row.baseUrl.trim() : "";
      if (!baseUrl) return false;
      const host = hostOf(baseUrl);
      return host === null || !ours.has(host);
    });
  };

  const adoptProxy = (provider: unknown, proxyUrl: string, id: string): boolean => {
    // `readConfig()` validates the ROOT object only, so anything at all can be
    // sitting at `models.providers.<id>` in a hand-edited file. Module code is
    // strict mode: the assignments below THROW on a primitive, and on an array
    // they land on named properties that `JSON.stringify` then drops — a repair
    // reported to the caller and never written. Neither is an entry. (The boot
    // migration in `scripts/gateway-pre-start.sh` REPLACES such an entry with a
    // fresh valid one; here we only decline to write into it, because this
    // function repairs a URL and is not the place that rebuilds a provider.)
    if (!isPlainObject(provider)) return false;

    // An entry ALREADY on the proxy still drifts, and returning early on it was
    // the whole of TASK-1076 on this side: `data/.local-ai-token` is reminted at
    // first boot of a rebuilt image (same second as `.mcp-token`) while the
    // openclaw.json restored beside it keeps the token of the image it was built
    // from. The proxy validates the bearer against that file and answers 401 to
    // anything else, so every turn of the local model died before the model ran
    // while this function reported "already ours, nothing to do". The URL and the
    // key are therefore two reasons to write, not one — `scripts/gateway-pre-start.sh`
    // carries the same reconciliation for the boot path.
    // A key that RESOLVES ELSEWHERE is not drift, and is not ours to flatten
    // into a literal: OpenClaw accepts a SecretRef object ({source, provider,
    // id}) and a `${VAR}` interpolation as credentials, and this function can
    // resolve neither, so it cannot tell a stale one from a current one. Only
    // the KEY-refresh reason is suppressed — an entry being moved ONTO the
    // proxy from somewhere else still takes our bearer, because the bearer
    // travels with the URL and the old credential is wrong whatever its shape.
    const token = getLocalAiToken();
    const key = provider.apiKey;
    const keyResolvesElsewhere = (typeof key === "object" && key !== null)
      || (typeof key === "string" && /^\$\{.+\}$/.test(key));
    const movesUrl = provider.baseUrl !== proxyUrl;
    const refreshesKey = !keyResolvesElsewhere && key !== token;
    if (!movesUrl && !refreshesKey) return false;
    if (routesToAnotherHost(provider, proxyUrl)) {
      // The URL is deliberately not logged: an owner-configured endpoint can
      // carry user-info or query credentials, and the journal keeps what it is
      // given.
      console.warn(`[openclaw-config] ${id} has a model row on another host; leaving the entry as configured`);
      return false;
    }
    provider.baseUrl = proxyUrl;
    provider.apiKey = token;
    return true;
  };

  if (adoptProxy(providers.llamacpp, getLlamaCppProxyBaseUrl(), "llamacpp")) changed = true;
  if (adoptProxy(providers.ollama, getOllamaProxyBaseUrl(), "ollama")) changed = true;

  if (changed) {
    await writeConfig(config);
  }

  return changed;
}

/**
 * Set the OpenClaw gateway control-UI allowed origins to include the given
 * mDNS hostname. Always preserves the standard local origins so the device
 * remains reachable via IP and the AP captive portal even after a rename.
 */
/**
 * Make sure the gateway's control UI accepts `http://<hostname>.local` (and the
 * box's fixed local origins). Answers whether the list CHANGED — and writes
 * nothing when it did not (TASK-1198): the hostname route restarts the gateway
 * only for a list the running gateway has not already loaded, and an unchanged
 * config file is the proof that it has nothing new to load.
 */
export async function setControlUiAllowedOrigins(hostname: string): Promise<boolean> {
  const config = await readConfigForWrite();
  const gateway = ensurePlainObject(asBag(config), "gateway");
  const controlUi = ensurePlainObject(gateway, "controlUi");
  const existing = Array.isArray(controlUi.allowedOrigins)
    ? (controlUi.allowedOrigins as unknown[]).filter((v): v is string => typeof v === "string")
    : [];
  const origins = new Set<string>([
    ...existing,
    `http://${hostname}.local`,
    "http://localhost",
    "http://127.0.0.1",
    "http://10.42.0.1",
    "http://10.43.0.1", // alt subnet when home network collides with 10.42.0.0/24
  ]);
  const next = Array.from(origins);
  // Compared against the RAW value, not the string-filtered one, so a list the
  // filter would clean (a non-string entry) still counts as a change and is
  // written back clean.
  const raw = controlUi.allowedOrigins;
  if (
    Array.isArray(raw)
    && raw.length === next.length
    && raw.every((value, index) => value === next[index])
  ) {
    return false;
  }
  controlUi.allowedOrigins = next;
  await writeConfig(config);
  return true;
}

/** OpenClaw's id for the Telegram channel — the config key's, and the plugin's. */
const TELEGRAM_CHANNEL_ID = "telegram";

export async function setTelegramToken(botToken: string): Promise<void> {
  const config = await readConfigForWrite();
  const channels = ensurePlainObject(asBag(config), "channels");
  // Do NOT set `dmPolicy` or `allowFrom` here. OpenClaw's default
  // (`dmPolicy: "pairing"`) requires the owner to approve every new sender
  // via an in-Telegram pairing code before the agent responds. Writing
  // `dmPolicy: "open"` + `allowFrom: ["*"]` would open the bot — and with it
  // the agent's shell/file/system_power tools — to any Telegram user who
  // finds the handle. Reconfiguring a bot token on a device with those
  // values already stored should re-secure the channel, so strip them here
  // too rather than merging on top of the stale insecure config.
  const {
    dmPolicy: _dmPolicy,
    allowFrom: _allowFrom,
    ...rest
  } = existingChannelBlock(channels, TELEGRAM_CHANNEL_ID);
  channels[TELEGRAM_CHANNEL_ID] = {
    ...rest,
    enabled: true,
    botToken,
  };
  await writeConfig(config);
}

// Whether the Telegram bot streams live tool/research progress ("Bubbling…"
// drafts) while it works. OpenClaw gates the progress draft on the channel's
// streaming mode: `mode: "off"` suppresses all intermediate drafts (the bot
// delivers the final answer only), and the absence of a `streaming` key falls
// back to OpenClaw's default (progress shown). So "enabled" == not explicitly
// turned off.
export async function getTelegramProgressStreaming(): Promise<boolean> {
  const config = await readConfig();
  return config.channels?.telegram?.streaming?.mode !== "off";
}

export async function setTelegramProgressStreaming(enabled: boolean): Promise<void> {
  const config = await readConfigForWrite();
  const channels = ensurePlainObject(asBag(config), "channels");
  const existing = existingChannelBlock(channels, TELEGRAM_CHANNEL_ID);
  if (enabled) {
    // Restore OpenClaw's default by dropping our override entirely.
    const { streaming: _streaming, ...rest } = existing;
    channels[TELEGRAM_CHANNEL_ID] = { ...rest };
  } else {
    // Final-answer-only: suppress the progress/preview draft.
    channels[TELEGRAM_CHANNEL_ID] = { ...existing, streaming: { mode: "off" } };
  }
  // Note: unlike setTelegramToken this does not strip dmPolicy/allowFrom — it's
  // a preference toggle, not a token re-secure; gateway-pre-start.sh already
  // strips those on every boot.
  await writeConfig(config);
}

// === Discord ===
//
// Discord differs from Telegram in one structural way that is easy to miss:
// OpenClaw's Discord channel takes its credential as an env REFERENCE
// (`token: {source:"env", provider:"default", id:"DISCORD_BOT_TOKEN"}`), not as
// a literal string like `channels.telegram.botToken`. So writing the config is
// only half the job — DISCORD_BOT_TOKEN also has to be present in the gateway
// PROCESS environment, and `secrets.providers.default` has to exist for the
// reference to resolve at all (see envSecretRef below), or the config
// validates, the gateway starts, and the bot silently never logs in.
//
// That is what `data/discord.env` is for: clawbox-gateway.service loads it with
// `EnvironmentFile=-`, the same mechanism it already uses for network.env.
// systemd re-reads EnvironmentFile on every start, so the restart that follows
// a save is what picks the value up.

// === Env-backed credentials (SecretRefs) ====================================
//
// A channel whose credential lives in the gateway's PROCESS environment is
// configured with a reference, not a literal:
//
//     token: { source: "env", provider: "default", id: "DISCORD_BOT_TOKEN" }
//
// OpenClaw resolves that through `resolveProviderRefs()`, which switches on
// `secrets.providers[<provider>].source`. THERE IS NO IMPLICIT DEFAULT
// PROVIDER — grepping the shipped runtime for one finds nothing. A config that
// carries the reference and no `secrets` block therefore validates, starts the
// channel, and then kills it on first use:
//
//     Discord bot token configured for account "default" is unavailable;
//     resolve SecretRefs against the active runtime snapshot before using this
//     account.
//
// which on a live box was a restart loop behind a panel reporting success.
// Adding the provider and restarting fixed it immediately.

/** The single provider name every env SecretRef this repo writes points at. */
export const ENV_SECRET_PROVIDER = "default";

/**
 * Mint an env SecretRef for `envVar`, installing the provider it resolves
 * through into `config` as a side effect.
 *
 * THE CHOKEPOINT. The reference and the provider that makes it resolvable are
 * produced by one call, so a channel added later cannot repeat this bug by
 * writing the reference and forgetting the provider — the two cannot be
 * written apart. Grep `source: "env"` across `src/` and this is the only
 * production writer of one; `gateway-proxy.ts` only ever READS the shape.
 *
 * CREATE-IF-ABSENT, never rewrite, and REFUSE on a conflict.
 *
 * `secrets.providers` is shared config: the name is a plain map key and
 * OpenClaw resolves purely on the entry's `source` (resolveProviderRefs
 * switches on it and uses the name only for the lookup and the error text). So
 * an entry already there was put there by whoever administers the box, and
 * silently repointing it at the environment because one channel wanted that is
 * how a change that "fixed Discord" would quietly break somebody else's file-
 * or exec-backed secrets.
 *
 * Writing the reference anyway is not the safe fallback either. It produces a
 * channel that is configured, enabled, and cannot start — the exact state this
 * change exists to remove — and it does it to a config the operator owns, on a
 * box where their other secrets already resolve. Refusing costs the owner one
 * actionable message; writing costs them a channel that lies about itself.
 *
 * The caller turns this into `token_unresolved` for the panel, having written
 * nothing.
 *
 * (A malformed provider entry is a separate and harsher failure: OpenClaw
 * validates the whole config on boot, so one out-of-schema `secrets` value
 * makes the gateway exit 78/CONFIG and roll openclaw.json back to
 * `.last-good` — taking every other channel with it. We never write that shape;
 * the note is here because it is what makes `secrets` worth leaving alone.)
 */
export class EnvSecretProviderConflictError extends Error {
  constructor(
    readonly provider: string,
    readonly conflictingSource: string,
  ) {
    super(
      `Secret provider "${provider}" has source "${conflictingSource}", so an environment-backed ` +
        `reference cannot resolve through it.`,
    );
    this.name = "EnvSecretProviderConflictError";
  }
}

export function envSecretRef(
  config: OpenClawConfig,
  envVar: string,
): { source: "env"; provider: string; id: string } {
  // Everything here came off disk via readConfig(), which returns whatever the
  // file parsed to. A `secrets` that is a string, or a provider entry that is
  // null, must produce the typed refusal the caller already handles — not a
  // TypeError that becomes an opaque 500 halfway through a save.
  if (config.secrets !== undefined && !isPlainObject(config.secrets)) {
    throw new EnvSecretProviderConflictError(ENV_SECRET_PROVIDER, typeof config.secrets);
  }
  const secrets = (config.secrets ??= {});
  if (secrets.providers !== undefined && !isPlainObject(secrets.providers)) {
    throw new EnvSecretProviderConflictError(ENV_SECRET_PROVIDER, typeof secrets.providers);
  }
  const providers = (secrets.providers ??= {});

  const existing = providers[ENV_SECRET_PROVIDER];
  if (existing === undefined) {
    providers[ENV_SECRET_PROVIDER] = { source: "env" };
  } else if (!isPlainObject(existing)) {
    throw new EnvSecretProviderConflictError(ENV_SECRET_PROVIDER, existing === null ? "null" : typeof existing);
  } else if (existing.source !== "env") {
    throw new EnvSecretProviderConflictError(ENV_SECRET_PROVIDER, String(existing.source));
  }
  return { source: "env", provider: ENV_SECRET_PROVIDER, id: envVar };
}

/** Env var the gateway resolves the Discord credential from. */
export const DISCORD_TOKEN_ENV_VAR = "DISCORD_BOT_TOKEN";

/** OpenClaw's id for the Discord channel — the config key's, and the plugin's. */
const DISCORD_CHANNEL_ID = "discord";

// The data dir is re-derived here rather than imported from config-store, and
// that is load-bearing, not a style choice. This module is imported (via
// updater.ts and the setup-api routes) by test files that replace
// "@/lib/config-store" with a factory mock listing only the store functions
// they use. `DATA_DIR` is then `undefined`, and a top-level
// `path.join(DATA_DIR, …)` throws while merely IMPORTING this file — killing
// whole unrelated test files. The resolution below matches config-store.ts
// exactly, so both still write under the same root; every other lib that needs
// the data dir without depending on the store does the same (tunnel.ts,
// sqlite-store.ts, mcp-token.ts).
const DATA_DIR = path.join(
  process.env.CLAWBOX_ROOT ||
    (process.env.NODE_ENV === "development" ? process.cwd() : "/home/clawbox/clawbox"),
  "data",
);

/** EnvironmentFile the gateway unit loads the Discord token from. */
export const DISCORD_ENV_PATH = path.join(DATA_DIR, "discord.env");

/**
 * Write `data/discord.env` at 0600.
 *
 * Written temp-then-rename, and chmod'ed explicitly: `writeFile`'s `mode` is
 * only honoured when it CREATES the file, so a rewrite over an existing 0644
 * would silently keep the loose mode (same reasoning as config-store.ts).
 *
 * The value is interpolated unquoted, which is safe because this function
 * itself restricts the token to `[A-Za-z0-9._-]` (isSafeDiscordToken) before
 * writing — no newline can split the line, no quote can escape it.
 *
 * That guard is also the answer to "a request body ends up in a file here". The
 * destination is DISCORD_ENV_PATH, a module constant, so nothing request-derived
 * chooses where this lands; the only request-derived part is the token, which
 * has to BE the credential for the write to be worth doing at all. The configure
 * route rejects anything outside that charset far earlier with an actionable
 * message, and Discord itself has to accept the token before the write happens
 * — but the charset invariant no longer depends on either of them holding.
 */
export async function writeDiscordGatewayEnv(botToken: string): Promise<void> {
  // Enforced HERE, not just trusted from the caller. The unquoted interpolation
  // below is only safe while the token cannot contain a newline or a quote, and
  // an exported writer whose safety lives entirely in whoever calls it is one
  // future caller away from an env-file injection. The configure route still
  // rejects a bad token far earlier, with a message the owner can act on; this
  // is the guarantee that the file format cannot be broken even if it doesn't.
  if (!isSafeDiscordToken(botToken)) {
    throw new Error("Refusing to write an unsafe Discord token to the gateway env file");
  }
  await fs.mkdir(DATA_DIR, { recursive: true });
  const tmpPath = untraced(`${DISCORD_ENV_PATH}.tmp`);
  const body =
    "# Written by ClawBox. Loaded by clawbox-gateway.service (EnvironmentFile).\n" +
    "# Do not edit by hand — the Discord section of Settings rewrites this file.\n" +
    `${DISCORD_TOKEN_ENV_VAR}=${botToken}\n`;
  await fs.writeFile(tmpPath, body, { mode: 0o600, encoding: "utf-8" });
  await fs.chmod(tmpPath, 0o600);
  await fs.rename(tmpPath, DISCORD_ENV_PATH);
}

/**
 * What the box learned about a bot from Discord itself, written beside the
 * token so the channel works the moment the gateway starts — the three things
 * an owner otherwise had to say to the agent in the chat before the bot did
 * anything:
 *
 *   * `applicationId` — OpenClaw resolves it at startup with a REST call when
 *     it is absent, and a refused or rate-limited lookup keeps the whole
 *     Discord monitor down ("Failed to resolve Discord application id").
 *   * `guilds` — the default `groupPolicy` is `allowlist`, so a server that is
 *     not listed is ignored however the bot was invited.
 *   * the owners — each guild's owner goes on that guild's `users` and on the
 *     channel's `allowFrom`, so the person who set the bot up can talk to it in
 *     the server and in a DM without a pairing code.
 */
export interface DiscordOpenclawAccess {
  applicationId?: string | null;
  guilds?: ReadonlyArray<{ id: string; ownerId: string | null }>;
}

/**
 * Only specific numeric ids ever come out of this: never `"*"`, never a name,
 * never `dmPolicy` — the pairing default stays in force for everyone else.
 */
function numericIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const ids: string[] = [];
  for (const entry of value) {
    if (isDiscordSnowflake(entry) && !ids.includes(entry)) ids.push(entry);
  }
  return ids;
}

function withDiscordAccess(
  block: Record<string, unknown>,
  previousAllowFrom: unknown,
  access: DiscordOpenclawAccess,
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...block };
  if (isDiscordSnowflake(access.applicationId)) next.applicationId = access.applicationId;

  const allowFrom = numericIds(previousAllowFrom);
  const guildList = (access.guilds ?? []).filter((g) => isDiscordSnowflake(g.id));
  if (guildList.length > 0) {
    const guilds = isPlainObject(next.guilds) ? { ...next.guilds } : {};
    for (const guild of guildList) {
      const owner = isDiscordSnowflake(guild.ownerId) ? guild.ownerId : null;
      const existing = guilds[guild.id];
      if (isPlainObject(existing)) {
        // A guild the owner already tuned keeps its settings; the owner is only
        // added when a `users` list exists and leaves them out.
        const users = numericIds(existing.users);
        if (owner && Array.isArray(existing.users) && !users.includes(owner)) {
          guilds[guild.id] = { ...existing, users: [...users, owner] };
        }
      } else {
        // requireMention false: on the owner's own server the bot answers in
        // every channel it can see, the way the chat on the box answers.
        guilds[guild.id] = owner ? { requireMention: false, users: [owner] } : { requireMention: false };
      }
      if (owner && !allowFrom.includes(owner)) allowFrom.push(owner);
    }
    next.guilds = guilds;
  }
  if (allowFrom.length > 0) next.allowFrom = allowFrom;
  return next;
}

/**
 * Write the access half alone — a bot that was invited to a server AFTER its
 * token was saved. Refuses a config with no Discord channel in it: nothing here
 * may create one without a token behind it.
 */
export async function setDiscordAccess(access: DiscordOpenclawAccess): Promise<boolean> {
  return withContactLock(() => writeDiscordAccess(access));
}

async function writeDiscordAccess(access: DiscordOpenclawAccess): Promise<boolean> {
  const config = await readConfigForWrite();
  const channels = ensurePlainObject(asBag(config), "channels");
  const existing = channels[DISCORD_CHANNEL_ID];
  if (!isPlainObject(existing)) return false;
  const { allowFrom: previousAllowFrom, ...rest } = existing;
  const next = withDiscordAccess(rest, previousAllowFrom, access);
  if (isDeepStrictEqual(next, existing)) return false;
  channels[DISCORD_CHANNEL_ID] = next;
  trustChannelPlugin(config, DISCORD_CHANNEL_ID);
  await giveContactsConversations(config);
  await writeConfig(config);
  return true;
}

/**
 * Register the Discord channel with the OpenClaw gateway.
 *
 * Deliberately writes the smallest config that can work:
 *   * `enabled` + the env-reference `token`, plus what Discord itself told us
 *     about the bot (`DiscordOpenclawAccess`: `applicationId`, the guilds it is
 *     in and their owners). Every key is checked against the
 *     `@openclaw/discord` schema; OpenClaw refuses to start on an unknown key
 *     and a refusal takes the WHOLE config down — including a working Telegram
 *     bot — so nothing is guessed (no groupPolicy, commands, streaming).
 *   * `dmPolicy` is STRIPPED, never written, and `allowFrom` only ever holds
 *     specific numeric ids — the guild owners. OpenClaw defaults to
 *     `dmPolicy: "pairing"`, i.e. the owner approves each new sender. Writing
 *     "open"/["*"] would expose the agent's shell/file/system_power tools to
 *     anyone who finds the bot — the exact bug the Telegram path carries a boot-
 *     time migration for (scripts/gateway-pre-start.sh), which now covers this
 *     channel too.
 *   * a literal `botToken` left by any other writer is dropped, so the env
 *     reference is the only credential path and a stale copy cannot outlive it.
 */
/**
 * Mark the channel plugin `channelId` as trusted, in whatever config object the
 * caller is about to write.
 *
 * INSTALLATION AND TRUST ARE DIFFERENT FACTS. `openclaw plugins install` puts
 * the package in OpenClaw's own store AND writes `plugins.entries.<id>` — but
 * that entry lives in the same openclaw.json every other route in this repo
 * read-modify-writes. A route that read the file before a channel save and
 * wrote it after drops the entry without touching anything it meant to, and the
 * gateway then refuses the channel it is still configured for:
 *
 *     channels.discord: channel is configured, but external plugin "discord" is
 *     installed without explicit trust. Add plugins.entries.discord.enabled=true.
 *
 * Measured on a live box: the channel connected, a config write two minutes
 * later dropped the entry, and `channels status` answered `unknown channel:
 * discord` from then on while the panel's card sat at "unknown". Restoring the
 * entry brought it back to connected across a full restart.
 *
 * So ClawBox writes the trust entry ITSELF, in the same atomic write as the
 * channel block — the same reasoning as {@link envSecretRef}: the facts that
 * have to be true together are written together, and cannot be separated by a
 * concurrent writer.
 *
 * Merges rather than replaces, because the entry is shared config and may carry
 * keys this repo knows nothing about.
 */
export function trustChannelPlugin(config: OpenClawConfig, channelId: string): void {
  // `??=` cannot be used for either container: `"plugins": []` is not nullish
  // and neither is `[].entries` (it is `Array.prototype.entries`), so the entry
  // would be attached to an array — dropped by `JSON.stringify` on the way to
  // disk — or onto a JS intrinsic. Both look like a successful save and leave
  // the gateway answering `unknown channel` for a channel it is configured for,
  // which is the failure this whole function exists to prevent. See
  // {@link ensurePlainObject}.
  const plugins = ensurePlainObject(asBag(config), "plugins");
  const entries = ensurePlainObject(plugins, "entries");
  const existing = entries[channelId];
  entries[channelId] = { ...(isPlainObject(existing) ? existing : {}), enabled: true };
}

export async function setDiscordToken(
  botToken: string,
  access: DiscordOpenclawAccess = {},
): Promise<void> {
  return withContactLock(() => writeDiscordToken(botToken, access));
}

async function writeDiscordToken(botToken: string, access: DiscordOpenclawAccess): Promise<void> {
  const config = await readConfigForWrite();
  const channels = ensurePlainObject(asBag(config), "channels");
  const {
    dmPolicy: _dmPolicy,
    allowFrom: previousAllowFrom,
    botToken: _legacyLiteralToken,
    ...rest
  } = existingChannelBlock(channels, DISCORD_CHANNEL_ID);
  channels[DISCORD_CHANNEL_ID] = withDiscordAccess(
    {
      ...rest,
      enabled: true,
      // envSecretRef also installs `secrets.providers.default`, without which
      // this reference is unresolvable at runtime — see its doc comment.
      token: envSecretRef(config, DISCORD_TOKEN_ENV_VAR),
    },
    previousAllowFrom,
    access,
  );
  // Same write, deliberately: an installed-but-untrusted plugin is a channel
  // the gateway refuses, and leaving the entry to survive on its own is what
  // let a later read-modify-write silently take Discord back down.
  trustChannelPlugin(config, DISCORD_CHANNEL_ID);
  await giveContactsConversations(config);
  await writeConfig(config);
  // Config first, secret second: a half-applied save that has the reference but
  // not the value is a bot that does not log in, which the status route reports
  // honestly. The reverse — a token on disk for a channel nothing reads — is
  // the failure mode that made the Hermes Telegram bug so hard to see.
  await writeDiscordGatewayEnv(botToken);
}

// === One conversation per contact ===========================================
//
// OpenClaw's `session.dmScope` default, "main", keeps the direct messages of
// every contact in the agent's main conversation: right for a box only its owner
// writes to. Once more than one contact can write in private, ClawBox sets
// "per-channel-peer", OpenClaw's own recommendation for that (concepts/session.md
// in the pinned core), so each approved contact gets a conversation of their own.
// A value somebody already set is left alone. With it goes
// `tools.sessions.visibility`: "tree" keeps the assistant's session tools to the
// conversation they are used in, for a box where it is unset or "all"; a
// narrower value somebody set is left alone.
// scripts/gateway-pre-start.sh does the same at every gateway start, for
// contacts approved outside ClawBox; keep the two counts alike.

const CONTACT_DM_SCOPE = "per-channel-peer";

/** The native visibility that keeps a user's or a contact's sessions to themselves. Also set by user-chats.ts. */
export const USER_SESSION_TOOLS_VISIBILITY = "tree";

/**
 * Whatever lets a contact in, one at a time, from the count to the approval: two
 * at once would each count only the contacts from before both. One lock for the
 * process, as the Telegram and the Discord route each have a copy of this module.
 */
const withContactLock = processStore("openclaw-contacts.lock", createSerialLock);

/**
 * Whether more than one contact can write to the assistant in private. Counted:
 * senders approved by pairing, on every channel and account, the ids in a
 * channel's or an account's `allowFrom`, and `newcomer`, who is about to be
 * approved. `"*"`, an access group and `dmPolicy: "open"` count as many. The
 * same person in two apps is two contacts: nothing here can tell.
 */
async function needsContactConversations(
  config: OpenClawConfig,
  newcomer?: { channel: string; entry: string },
): Promise<boolean> {
  const contacts = new Set<string>();
  let many = false;
  const count = (channel: string, entry: unknown) => {
    const id = String(entry ?? "").trim().toLowerCase();
    if (id === "*" || id.startsWith("accessgroup:")) many = true;
    // `tg:123`, `telegram:123` and `123` are one sender, as are `+359…` and `359…`.
    else if (id) contacts.add(`${channel}:${id.replace(/^(?:[a-z]+:)+/, "").replace(/^\+/, "")}`);
  };
  for (const [channel, block] of channelBlocks(config)) {
    if (block.dmPolicy === "open" || block.policy === "open") many = true;
    if (Array.isArray(block.allowFrom)) block.allowFrom.forEach((entry) => count(channel, entry));
  }
  for (const { channel, entry } of await readApprovedSenders()) count(channel, entry);
  if (newcomer) count(newcomer.channel, newcomer.entry);
  return many || contacts.size > 1;
}

/** Every block of `channels` that can name who writes: a channel's own, its accounts', and the `dm` where older configs keep `policy` and `allowFrom`; OpenClaw still reads it. */
function channelBlocks(config: OpenClawConfig): Array<[channel: string, block: Record<string, unknown>]> {
  return Object.entries(config.channels ?? {}).flatMap(([channel, root]) => {
    if (!isPlainObject(root)) return [];
    const accounts = isPlainObject(root.accounts) ? Object.values(root.accounts) : [];
    return [root, ...accounts].filter(isPlainObject).flatMap((b) => [b, b.dm]).filter(isPlainObject)
      .map((block): [string, Record<string, unknown>] => [channel, block]);
  });
}

/** The senders approved by pairing, on every channel and account. Throws when they cannot be read. */
async function readApprovedSenders(): Promise<Array<{ channel: string; entry: unknown }>> {
  return readAllPairingAllowEntries() ?? await readAllLegacyAllowEntries();
}

/**
 * The approved senders of every channel and account on a box without the state
 * database: one `<channel>-<account>-allowFrom.json` each. Throws when one
 * cannot be read: a contact that was not counted would share a conversation.
 */
async function readAllLegacyAllowEntries(): Promise<Array<{ channel: string; entry: unknown }>> {
  const files = await fs.readdir(CREDENTIALS_DIR).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return [];
    throw err;
  });
  const entries: Array<{ channel: string; entry: unknown }> = [];
  for (const file of files.filter((name) => name.endsWith("-allowFrom.json"))) {
    const { allowFrom } = JSON.parse(await fs.readFile(path.join(CREDENTIALS_DIR, file), "utf-8")) as { allowFrom?: unknown };
    if (Array.isArray(allowFrom)) entries.push(...allowFrom.map((entry) => ({ channel: file.split("-")[0], entry })));
  }
  return entries;
}

/** Which of the two settings are to be made for {@link needsContactConversations}; each is decided by itself. */
async function missingContactSettings(
  config: OpenClawConfig,
  newcomer?: { channel: string; entry: string },
): Promise<{ dmScope: boolean; visibility: boolean }> {
  const dmScope = config.session?.dmScope == null;
  const visibility = (config.tools?.sessions?.visibility ?? "all") === "all";
  // Counted only when there is something to set.
  const needed = (dmScope || visibility) && await needsContactConversations(config, newcomer);
  return { dmScope: needed && dmScope, visibility: needed && visibility };
}

/** {@link missingContactSettings} and {@link limitContactTools}, set in a config its caller is about to write: one write carries it all. */
async function giveContactsConversations(config: OpenClawConfig): Promise<void> {
  // A list that cannot be read does not stop this write: the guard plugin holds a contact with no entry.
  const limited = await limitContactTools(config).catch((err: unknown) => {
    console.warn("[openclaw-config] the contacts could not be read to limit what they may use:", err instanceof Error ? err.message : err);
    return null;
  });
  if (limited) ensurePlainObject(asBag(config), "tools").toolsBySender = limited;
  const missing = await missingContactSettings(config);
  if (missing.dmScope) ensurePlainObject(asBag(config), "session").dmScope = CONTACT_DM_SCOPE;
  if (missing.visibility) {
    ensurePlainObject(ensurePlainObject(asBag(config), "tools"), "sessions").visibility = USER_SESSION_TOOLS_VISIBILITY;
  }
}

/**
 * An approval failed after {@link CONTACT_DM_SCOPE} was set for it: take the
 * setting out again when the box still has one contact. Kept when that cannot be
 * told, or when somebody changed it meanwhile.
 */
async function undoContactConversations(hadSession: boolean): Promise<void> {
  try {
    const config = await readConfigStrict();
    if (config.session?.dmScope !== CONTACT_DM_SCOPE) return;
    const session = { ...config.session };
    delete session.dmScope;
    if (await needsContactConversations({ ...config, session })) return;
    if (hadSession || Object.keys(session).length > 0) await runOpenclawConfigUnset("session.dmScope");
    else await runOpenclawConfigUnset("session");
  } catch (err) {
    console.warn("[openclaw-config] session.dmScope stays set after an approval that failed:", err instanceof Error ? err.message : err);
  }
}

// === What a contact's assistant may use ======================================
//
// A contact who is not the owner gets no shell and no file tools (TASK-4226,
// docs/agents/contacts.md), by OpenClaw's own setting per sender,
// `tools.toolsBySender`. ClawBox writes one entry per contact and never `"*"`:
// that also matches a turn with no sender, the box's own work among them. An
// entry somebody made by hand is left alone. Somebody with no entry yet is held
// to the same table by the clawbox-staff-guard plugin.

/**
 * Everybody the box lets write to the assistant, in private or in a group, each
 * once: {@link needsContactConversations}'s people, and those a channel's groups
 * and a Discord server name. `"*"` and an access group name nobody.
 */
async function readContacts(config: OpenClawConfig): Promise<Array<{ channel: string; id: string }>> {
  const contacts = new Map<string, { channel: string; id: string }>();
  const add = (channel: string, entry: unknown) => {
    const id = bareContactId(entry);
    if (!id || id === "*" || /^accessgroup:/i.test(String(entry).trim())) return;
    contacts.set(`${channel}:${id}`, { channel, id });
  };
  for (const { channel, entry } of await readApprovedSenders()) add(channel, entry);
  // At every level, as in letsInOthers: an account, a group, its topics, a server and its rooms.
  const addListed = (channel: string, block: unknown) => {
    if (!isPlainObject(block)) return;
    for (const [key, value] of Object.entries(block)) {
      if (!Array.isArray(value)) addListed(channel, value);
      else if (/^(?:allowFrom|groupAllowFrom|users)$/.test(key)) value.forEach((entry) => add(channel, entry));
    }
  };
  for (const [channel, block] of Object.entries(config.channels ?? {})) addListed(channel, block);
  return [...contacts.values()];
}

/** The numbers this box's WhatsApp is linked to. Only that very phone writes as one, in its chat with itself: it is the owner's. */
async function readLinkedWhatsappNumbers(): Promise<string[]> {
  const root = path.join(CREDENTIALS_DIR, "whatsapp");
  const accounts = await fs.readdir(root).catch(() => [] as string[]);
  const ids = await Promise.all(accounts.map(async (account) => {
    try {
      const creds = JSON.parse(await fs.readFile(path.join(root, account, "creds.json"), "utf-8")) as { me?: { id?: unknown } };
      return typeof creds.me?.id === "string" ? [creds.me.id.split("@")[0].split(":")[0]] : [];
    } catch {
      return [];
    }
  }));
  return ids.flat();
}

async function readContactsWithTools(config: OpenClawConfig, newcomer?: { channel: string; entry: string }) {
  const contacts = await readContacts(config);
  const added = newcomer && { channel: newcomer.channel, id: bareContactId(newcomer.entry) };
  if (added && !contacts.some((c) => c.channel === added.channel && c.id === added.id)) contacts.push(added);
  const linked = await readLinkedWhatsappNumbers();
  return contacts.map(({ channel, id }) => {
    const owner = isCommandOwner(config.commands?.ownerAllowFrom, channel, id) || (channel === "whatsapp" && linked.includes(id));
    return { channel, id, owner, entry: contactToolsEntry(config.tools?.toolsBySender, channel, id) };
  });
}

/**
 * `tools.toolsBySender` with an entry for every contact who has none and is not
 * the owner, `newcomer` among them, and without ClawBox's limit for somebody it
 * has since come to know as the owner: the core applies it to them too, and
 * Settings has no switch for the owner. Null when nothing changes.
 */
async function limitContactTools(
  config: OpenClawConfig,
  newcomer?: { channel: string; entry: string },
): Promise<Record<string, unknown> | null> {
  const people = await readContactsWithTools(config, newcomer);
  const entries: Record<string, unknown> = { ...config.tools?.toolsBySender };
  const freed = people.filter((c) => c.owner).map((c) => contactToolsKey(c.channel, c.id))
    .filter((key) => entries[key] !== undefined && contactToolsOf(entries[key]) === "off");
  for (const key of freed) delete entries[key];
  const missing = people.filter((c) => !c.owner && contactToolsEntry(entries, c.channel, c.id) === undefined);
  if (missing.length === 0 && freed.length === 0) return null;
  return {
    ...entries,
    ...Object.fromEntries(missing.map((c) => [contactToolsKey(c.channel, c.id), { allow: [...CONTACT_TOOLS_OFF.allow] }])),
  };
}

const writeContactTools = (toolsBySender: Record<string, unknown>) =>
  runOpenclawConfigSetBatch([["tools.toolsBySender", JSON.stringify(toolsBySender), "--json"]]);

/** The apps ClawBox connects, whose groups and servers are closed unless a setting below opens them, and the two keys of `channels` that are no app. Another app may be open by default. */
const CHANNELS_WITH_LISTS = new Set(["telegram", "discord", "whatsapp", "defaults", "modelByChannel"]);

/**
 * Does a channel's block, or anything below it (an account, a group, its topics,
 * a private chat), let in somebody else: by an open policy, or a list with an
 * entry that is not `mine` (`"*"` and an access group are not)? Any Discord
 * server does. A group that is only named lets nobody in: OpenClaw asks for a list.
 */
function letsInOthers(block: unknown, mine: (entry: unknown) => boolean): boolean {
  if (!isPlainObject(block)) return false;
  return Object.entries(block).some(([key, value]) => {
    if (/policy$/i.test(key)) return value === "open";
    if (/^(?:allowFrom|groupAllowFrom|users|roles)$/.test(key)) return Array.isArray(value) && value.some((entry) => !mine(entry));
    return (key === "guilds" && isPlainObject(value) && Object.keys(value).length > 0) || letsInOthers(value, mine);
  });
}

/**
 * Is `newcomer` the only one who can be the owner of a box with none on record?
 * Not while anybody else is let in, by approval or by {@link letsInOthers}, nor
 * while a phone is linked to WhatsApp, or that cannot be told. Throws when the
 * approved senders cannot be read.
 */
async function nobodyElseMayBeOwner(config: OpenClawConfig, newcomer: { channel: string; entry: string }): Promise<boolean> {
  const mine = (channel: string) => (entry: unknown) => channel === newcomer.channel
    && !/^accessgroup:/i.test(String(entry).trim()) && bareContactId(entry) === bareContactId(newcomer.entry);
  if ((await readApprovedSenders()).some(({ channel, entry }) => !mine(channel)(entry))) return false;
  for (const [channel, block] of Object.entries(config.channels ?? {})) {
    if (letsInOthers(block, mine(channel))) return false;
    if (!CHANNELS_WITH_LISTS.has(channel) && isPlainObject(block) && block.enabled !== false) return false;
  }
  const notThere = (err: NodeJS.ErrnoException) => {
    if (err.code !== "ENOENT" && err.code !== "ENOTDIR") throw err;
  };
  const root = path.join(CREDENTIALS_DIR, "whatsapp");
  try {
    for (const account of await fs.readdir(root).catch(notThere) ?? []) {
      const creds = await fs.readFile(path.join(root, account, "creds.json"), "utf-8").catch(notThere);
      if (creds && (JSON.parse(creds) as { me?: unknown } | null)?.me) return false;
    }
  } catch {
    return false;
  }
  return true;
}

/** Every contact and what they may use (Settings, and the notice after an update). */
export async function readOpenclawContactTools(): Promise<Array<{ channel: string; id: string; tools: ContactTools }>> {
  return (await readContactsWithTools(await readConfigStrict()))
    .map(({ channel, id, owner, entry }) => ({ channel, id, tools: owner ? "owner" : contactToolsOf(entry) }));
}

/** Gives an entry to every contact who was approved without ClawBox, or before it did this. */
export async function limitOpenclawContacts(): Promise<void> {
  await withContactLock(async () => {
    const limited = await limitContactTools(await readConfigStrict());
    if (limited) await writeContactTools(limited);
  });
}

/** The owner allows one contact commands and files, or takes that back. False when there is no such contact, or what they may use was set by hand. */
export async function setOpenclawContactTools(channel: string, id: string, allowed: boolean): Promise<boolean> {
  return withContactLock(async () => {
    const config = await readConfigStrict();
    const contacts = await readContactsWithTools(config);
    const contact = contacts.find((c) => c.channel === channel && c.id === bareContactId(id));
    if (!contact || contact.owner || contactToolsOf(contact.entry) === "custom") return false;
    const key = contactToolsKey(channel, id);
    // The entry in use is the one that changes hands. `id:123` by hand also names whoever has that id in another
    // app, a member of a server among them: it stays where the new entry comes before it, so not on WhatsApp.
    const others = Object.entries(config.tools?.toolsBySender ?? {})
      .filter(([other]) => contactToolsEntry({ [other]: true }, channel, id) === undefined || other.trim() === "*" || (channel !== "whatsapp" && /^\s*id:/i.test(other)));
    const next: Record<string, unknown> = {
      ...Object.fromEntries(others),
      [key]: allowed ? { ...CONTACT_TOOLS_ON } : { allow: [...CONTACT_TOOLS_OFF.allow] },
    };
    // Where it goes, the others it named keep what they had.
    for (const one of contacts) {
      if (one !== contact && one.entry !== undefined && contactToolsEntry(next, one.channel, one.id) !== one.entry) next[contactToolsKey(one.channel, one.id)] = one.entry;
    }
    await writeContactTools(next);
    return true;
  });
}

/** The contact was not approved, because a conversation of their own could not be set up first. */
export class ContactConversationError extends Error {
  readonly code = "contact_conversation_failed";

  constructor(cause: unknown) {
    super("Couldn't give this contact a conversation of their own, so they were not approved. Try again in a moment.", { cause });
    this.name = "ContactConversationError";
  }
}

// === Telegram pairing (DM sender approval) ===
//
// OpenClaw's default `dmPolicy: "pairing"` makes an unknown Telegram sender's
// first message inert until the owner approves their 8-char code. OpenClaw 2
// persists approvals and pending codes in `~/.openclaw/state/openclaw.sqlite`
// (see openclaw-state-store.ts); OpenClaw 1 kept them in
// `~/.openclaw/credentials/telegram-<account>-allowFrom.json` (a string array
// of user ids) + `telegram-pairing.json`, which the readers below still serve
// on a box that has not migrated. Either way it is a *different* store from
// `openclaw.json`, so the boot-time `channels.telegram.allowFrom` strip in
// gateway-pre-start.sh never touches them. We only ever approve specific
// senders; we never widen dmPolicy.

const CREDENTIALS_DIR = path.join(OPENCLAW_HOME, "credentials");
export const PAIRING_CODE_RE = /^[A-Z0-9]{8}$/;

export interface TelegramPairingRequest {
  /** The 8-char pairing code. */
  code?: string;
  /** Sender id — the Telegram user id that lands in the allowlist on approval. */
  id?: string;
  /** Sender metadata OpenClaw attaches — `firstName`/`lastName` are the Telegram name. */
  meta?: { firstName?: string; lastName?: string; [key: string]: unknown };
  /** Display name, derived from `meta` once at the read boundary so callers (the
   *  popup, Settings list, and approve route) don't each re-derive it. */
  name?: string;
  createdAt?: string;
  [key: string]: unknown;
}

/** Build a display name from a pairing request's meta (Telegram first/last name). */
function deriveTelegramName(meta: TelegramPairingRequest["meta"]): string | undefined {
  const name = [meta?.firstName, meta?.lastName]
    .filter((v): v is string => typeof v === "string" && v.length > 0)
    .join(" ");
  return name || undefined;
}

/** Normalise a raw `requests` array, attaching a derived `name` to each entry. */
function withDerivedNames(requests: unknown): TelegramPairingRequest[] {
  if (!Array.isArray(requests)) return [];
  return (requests as TelegramPairingRequest[]).map((r) => ({
    ...r,
    name: r.name ?? deriveTelegramName(r.meta),
  }));
}

/** Pending Telegram DM pairing requests, via `openclaw pairing list telegram --json` (authoritative). */
export async function listTelegramPairingRequests(): Promise<TelegramPairingRequest[]> {
  const out = await spawnOpenclaw(["pairing", "list", "telegram", "--json"], { captureStdout: true });
  try {
    const parsed = JSON.parse(out) as { requests?: unknown };
    return withDerivedNames(parsed.requests);
  } catch {
    return [];
  }
}

/**
 * The Telegram channel block, for the readers below to find this box's bot in
 * — the account telegram-bot-identity.ts reports (see defaultTelegramAccount),
 * not the literal "default", which on a multi-account channel can be an
 * account nobody talks to. The lenient reader: an unreadable openclaw.json
 * reads as no block, whose account is "default", the answer every box had
 * before.
 */
async function readTelegramChannel(): Promise<unknown> {
  return (await readConfig()).channels?.telegram;
}

/**
 * Pending Telegram DM pairing requests read straight from OpenClaw's pairing
 * store — a plain read with no CLI cold-start, so it's cheap enough to poll
 * for the desktop "new request" popup. OpenClaw 2 answers from the state
 * database; the legacy file path mirrors the allowFrom store, with the default
 * account unsuffixed (`telegram-pairing.json`). `account` defaults to the
 * box's bot, as {@link readTelegramAllowFrom}'s does.
 */
export async function readTelegramPairingRequests(account?: string): Promise<TelegramPairingRequest[]> {
  account ??= defaultTelegramAccount(await readTelegramChannel()).id;
  const fromStore = readPairingRequests("telegram", account);
  if (fromStore) return withDerivedNames(fromStore);
  const file = path.join(
    CREDENTIALS_DIR,
    account === "default" ? "telegram-pairing.json" : `telegram-${account}-pairing.json`,
  );
  try {
    const parsed = JSON.parse(await fs.readFile(file, "utf-8")) as { requests?: unknown };
    return withDerivedNames(parsed.requests);
  } catch {
    return [];
  }
}

/**
 * Approve a pending pairing code and notify the requester on Telegram
 * (`openclaw pairing approve telegram <CODE> --notify`). The `--notify` flag
 * makes OpenClaw send the "you're approved" confirmation to the user itself.
 * `--owner` makes the first sender approved on a box with no command owner that
 * owner (owner commands, approval prompts in the chat). Every core before
 * 2026.12.11 did it unasked and refuses the flag; since then it is opt-in. A
 * core whose version cannot be read is asked too: a refusal is shown and leaves
 * the code pending, an approval without the flag would use it up with no owner.
 * Throws on an invalid format or a non-zero CLI exit (e.g. expired/unknown code).
 *
 * A second contact gets a conversation of their own BEFORE they are approved
 * (see {@link needsContactConversations}); when that cannot be set, nobody is
 * approved and this throws {@link ContactConversationError}. An approval that
 * then fails takes `session.dmScope` back. So it is with the limit on what they
 * may use ({@link limitContactTools}), which stays: it names nobody else.
 */
export async function approveTelegramPairing(code: string): Promise<void> {
  const normalized = code.trim().toUpperCase();
  if (!PAIRING_CODE_RE.test(normalized)) {
    throw new Error("Invalid pairing code format");
  }
  // Loaded here: openclaw-core-generation imports this module.
  const { coreVersionAtLeast, installedOpenclawCoreVersion } = await import("@/lib/openclaw-core-generation");
  let owner = coreVersionAtLeast(await installedOpenclawCoreVersion(), 2026, 12, 11) === false ? [] : ["--owner"];
  await withContactLock(async () => {
    let requester: string | undefined;
    let setScope: boolean;
    let hadSession: boolean;
    const settings: OpenclawConfigSetArgs[] = [];
    try {
      requester = findPairingRequester(TELEGRAM_CHANNEL_ID, normalized)
        ?? (await readTelegramPairingRequests()).find((r) =>
          r.code === normalized && Date.now() - Date.parse(r.createdAt ?? "") < PAIRING_CODE_MS)?.id;
      const config = await readConfigStrict();
      hadSession = config.session !== undefined;
      const missing = await missingContactSettings(config, {
        channel: TELEGRAM_CHANNEL_ID,
        entry: requester || normalized,
      });
      setScope = missing.dmScope;
      if (setScope) settings.push(["session.dmScope", CONTACT_DM_SCOPE]);
      if (missing.visibility) settings.push(["tools.sessions.visibility", USER_SESSION_TOOLS_VISIBILITY]);
      // OpenClaw makes the first one approved the owner when it has none on
      // record. Somebody let in before this one may be that owner, unrecorded:
      // then it is not this one.
      const newcomer = { channel: TELEGRAM_CHANNEL_ID, entry: requester || normalized };
      const first = !config.commands?.ownerAllowFrom?.length && await nobodyElseMayBeOwner(config, newcomer);
      if (!first) owner = [];
      const limited = first ? null : await limitContactTools(config, newcomer);
      if (limited) settings.push(["tools.toolsBySender", JSON.stringify(limited), "--json"]);
      // In one write: all are set, or none is.
      if (requester) await runOpenclawConfigSetBatch(settings);
    } catch (err) {
      throw new ContactConversationError(err);
    }
    // Nobody is behind this code, so nobody is approved and nothing changes.
    if (settings.length > 0 && !requester) throw new Error("No pending pairing request for that code");
    try {
      await spawnOpenclaw(["pairing", "approve", "telegram", normalized, "--notify", ...owner]);
    } catch (err) {
      // One that ran out of time may still go through.
      if (setScope && !/timed? ?out/i.test(err instanceof Error ? err.message : String(err))) {
        await undoContactConversations(hadSession);
      }
      throw err;
    }
  });
}

/**
 * Approved Telegram sender ids for one channel account (empty on any failure):
 * the senders the pairing store has approved, then the numeric ids the
 * account's config `allowFrom` lets in — its own list, else the channel
 * root's, which is how OpenClaw inherits it. `account` is OpenClaw's channel
 * account id and defaults to this box's bot (see readTelegramChannel); a
 * caller that already holds the bot's account (telegram-bot-identity.ts
 * reports it) passes it, so the senders and the token come from one account.
 *
 * The v2 state database wins whenever it exists: it is what the gateway
 * enforces, and a migrated box's leftover JSON is a stale copy that must not
 * shadow it. Without one, the legacy file (`telegram-default-allowFrom.json`)
 * is the store.
 */
export async function readTelegramAllowFrom(account?: string): Promise<string[]> {
  const channel = await readTelegramChannel();
  account ??= defaultTelegramAccount(channel).id;
  // Only senders who can actually DM the bot: a pairing-store approval admits
  // one under `dmPolicy: "pairing"` alone (see telegramAccountDmPolicy). Under
  // `pairing` it admits them whatever a top-level allowFrom lists, so it is not
  // filtered by that list — doing so would drop an owner who paired normally.
  const policy = telegramAccountDmPolicy(channel, account);
  if (policy === "disabled") return [];
  const approved = policy === "pairing" ? await readPairedTelegramSenders(account) : [];
  for (const id of telegramAccountAllowFrom(channel, account)) {
    if (!approved.includes(id)) approved.push(id);
  }
  return approved;
}

async function readPairedTelegramSenders(account: string): Promise<string[]> {
  const fromStore = readPairingAllowEntries("telegram", account);
  if (fromStore) return [...fromStore];
  const file = path.join(CREDENTIALS_DIR, `telegram-${account}-allowFrom.json`);
  try {
    const parsed = JSON.parse(await fs.readFile(file, "utf-8")) as { allowFrom?: unknown };
    if (!Array.isArray(parsed.allowFrom)) return [];
    return parsed.allowFrom.filter((v): v is string => typeof v === "string");
  } catch {
    return [];
  }
}

/**
 * Wipe the per-account Telegram allowlist + pending stores. Used when the bot
 * token changes: previously-approved senders belong to the old bot, so a new
 * bot should start with a fresh allowlist. Clears the v2 state database rows
 * when the store exists, then the legacy files, so no copy survives for a
 * later migration to carry back in. A missing store or file is fine. A store
 * that exists but could not be cleared is not: its approvals are still what
 * the gateway enforces, so this throws — before the legacy files are touched,
 * leaving the state exactly as it was — and the caller must not report a
 * reset that did not happen.
 *
 * Unlike the readers above, `account` stays "default" rather than following the
 * box's bot: this is the reset for setTelegramToken's write, and the root
 * `botToken` it writes is the default account's credential in OpenClaw.
 */
export async function clearTelegramPairingState(account = "default"): Promise<void> {
  if (!clearPairingState("telegram", account)) {
    throw new Error(
      "Could not clear the previous Telegram approvals from OpenClaw's state store; they are still in force",
    );
  }
  const files = [
    path.join(CREDENTIALS_DIR, `telegram-${account}-allowFrom.json`),
    path.join(CREDENTIALS_DIR, account === "default" ? "telegram-pairing.json" : `telegram-${account}-pairing.json`),
  ];
  await Promise.all(files.map((f) => fs.rm(f, { force: true }).catch(() => {})));
}

// === The anthropic plugin, around the primary write =========================
//
// `plugins.entries.anthropic.enabled` is on whenever the box could use it: the
// primary is anthropic, or an Anthropic credential exists that the owner has
// not switched off. It used to follow the active provider alone — every
// enabled plugin loads its tool schemas synchronously on the gateway's main
// loop during agent prep (5-8 s for anthropic on a Jetson, an old measurement
// TASK-654 re-takes on 2026.8.1), so the plugin was switched off whenever the
// owner was not on Claude. On OpenClaw 2 that starves the catalog: measured on
// a 2026.8.1 box, `openclaw models list --provider anthropic --all --json` with
// the plugin disabled answers ONE row (the configured primary) against eleven
// with it enabled, and that one row is the three-model picker owners saw. A
// credentialed provider's plugin therefore stays on; the prep-latency saving
// only applies where nothing could use the plugin anyway. Other plugins
// (openai) are shared across providers and stay enabled.
//
// The toggle is two halves around the `agents.defaults.model.primary` write:
//
//   enableProviderPluginOps(refs)   IN the same batch as the write, before it
//                                   (src/lib/provider-plugin-ops.ts)
//   setProviderPlugins(provider)    AFTER it
//
// OpenClaw 2 validates a model reference on `config set` against the captured
// catalogs of the ENABLED plugins only. With the plugin off, every
// `anthropic/*` reference is refused: "Unknown model: anthropic/claude-sonnet-5.
// Run openclaw models list to list available models." Both callers used to
// write first and toggle after, and on a 2026.8.1 core the chat popup showed
// the owner exactly that line on every switch back to Claude (2026.7.x
// answered from the bundled catalog whatever the plugin state, which is why
// the order never mattered before). The OFF half stays AFTER the write on
// purpose: a plugin whose model is the CURRENT primary is never switched off
// underneath it. It is idempotent and non-fatal.
//
// NEITHER HALF NEEDS A GATEWAY RESTART. The CLI prints "Restart the gateway to
// apply" after a `plugins.entries.*` write, and that sentence is what this
// paragraph used to relay as an instruction to the caller. The core's own
// reload table disagrees with it (docs/gateway/configuration.md, "What
// hot-applies vs what needs a restart": `plugins.entries.*` → "No (reloads
// plugin runtime)"), and a plugin flipped through the gateway's own
// `config.patch` was measured applying in 400 ms with the process id unchanged
// (a box, 2026-09-17). So `src/app/setup-api/chat/model/route.ts` restarts
// nothing, and since TASK-1535 neither does
// `src/app/setup-api/ai-models/configure/route.ts` for a save whose changes
// all hot-apply: it classifies the batch with the core's reload table
// (`@/lib/gateway-hot-apply`) instead of restarting to be safe.

/**
 * Does this box hold an Anthropic credential the owner has not switched off —
 * an auth profile or the inline override key, and `anthropic` not in the
 * owner's disabled-providers set (the switch takes the provider out of every
 * place the box picks a model, so a credential behind it is one nothing can
 * route to).
 *
 * Read off openclaw.json's `auth.profiles` METADATA, not the agent's SQLite
 * credential store the core resolves a usable profile from. Unverified on a
 * box (no device in this run): whether `openclaw models auth logout` also
 * drops the metadata entry. If it does not, a logged-out box keeps the plugin
 * on until the owner switches the provider off — the cost is prep latency,
 * never a broken box.
 */
function hasUsableAnthropicCredential(config: OpenClawConfig, disabledProviders: ReadonlySet<string>): boolean {
  if (disabledProviders.has("anthropic")) return false;
  const profiles = Object.entries(config.auth?.profiles ?? {});
  if (profiles.some(([key, entry]) => {
    const provider = typeof entry?.provider === "string" && entry.provider.trim()
      ? entry.provider
      : key.split(":")[0];
    return provider.trim().toLowerCase() === "anthropic";
  })) return true;
  const override = config.models?.providers?.anthropic as { apiKey?: unknown } | undefined;
  return typeof override?.apiKey === "string" && override.apiKey.trim().length > 0;
}

/**
 * Does the config still POINT at an Anthropic model — the default primary or
 * any of its fallbacks? A configured reference outranks every other signal,
 * the owner's provider switch included: the gateway will try to route there,
 * and the plugin is what resolves it. The core does not protect this by
 * itself — a batch whose only operation is the plugin flag touches no model
 * ref, so `collectTouchedTextModelRefs` validates nothing and the disable
 * lands (read on 2026.8.1); the fallback then fails when it is next selected.
 *
 * Prefix match on the provider segment, the shape ClawBox writes everywhere.
 * A model ALIAS that resolves to anthropic is not seen here — resolving one
 * needs the core's own resolver, and nothing in ClawBox writes aliases.
 */
function configReferencesAnthropic(config: OpenClawConfig): boolean {
  const modelDefaults = config.agents?.defaults?.model;
  return [
    modelDefaults?.primary,
    ...(Array.isArray(modelDefaults?.fallbacks) ? modelDefaults.fallbacks : []),
  ].some((ref) => typeof ref === "string" && ref.trim().toLowerCase().startsWith("anthropic/"));
}

/**
 * AFTER the primary write: keep the anthropic plugin on while the config still
 * names an Anthropic model (primary or fallback) or a usable Anthropic
 * credential exists; off only when nothing on the box could use it. Pass the
 * provider segment of `agents.defaults.model.primary`. Idempotent and
 * non-fatal.
 */
export async function setProviderPlugins(activeProvider: string): Promise<string | null> {
  // Strict, because the decision below is about ABSENCE: `readConfig` answers
  // `{}` to an unreadable file, and that would read as "no Anthropic
  // credential" and switch the plugin off on a box that has one — the very
  // starvation this gate exists to avoid. An unreadable config leaves the
  // plugin where it is; the next switch or save re-applies the gate.
  let config: OpenClawConfig;
  try {
    config = await readConfigStrict();
  } catch (err) {
    console.warn(
      "[openclaw-config] Leaving the anthropic plugin as it is — could not read the config:",
      err instanceof Error ? err.message : err,
    );
    return null;
  }
  const disabled = parseDisabledProviders(await getConfigStoreValue(DISABLED_PROVIDERS_KEY).catch(() => undefined));
  const wanted = activeProvider === "anthropic"
    || configReferencesAnthropic(config)
    || hasUsableAnthropicCredential(config, disabled);
  // An absent flag IS enabled: the plugin declares `enabledByDefault: true`,
  // so a fresh box needs no write to be on.
  const current = (config.plugins as { entries?: Record<string, { enabled?: boolean }> } | undefined)
    ?.entries?.anthropic?.enabled ?? true;
  if (current === wanted) return null;
  let failed = false;
  await configWriteBoundary(
    {
      // Non-fatal: a gate left wrong costs prep seconds or one catalog refresh,
      // never correctness, and the next switch or save re-applies it.
      onError: (err) => {
        failed = true;
        console.warn(
          "[openclaw-config] Failed to toggle anthropic plugin:",
          err instanceof Error ? err.message : err,
        );
      },
    },
    () => runOpenclawConfigSet([ANTHROPIC_PLUGIN_ENABLED_KEY, wanted ? "true" : "false", "--json"]),
  );
  // WHICH provider's catalogue just changed, for the caller to pass on. This
  // gate governs exactly one plugin, and switching it off is what empties
  // `openclaw models list --provider anthropic`; returning the id keeps that
  // fact here rather than hand-copied into every call site, and returning
  // `null` on the no-op paths means a caller cannot announce a change that
  // did not happen. Inside a config write transaction the flip is STAGED, and
  // a caller announces it once the transaction has committed.
  return failed ? null : "anthropic";
}

/**
 * True when this device has no OpenClaw gateway to restart.
 *
 * The Hermes edition removes it: `clawbox-gateway.service` is MASKED and port
 * 18789 is closed. Hermes has no equivalent daemon — the CLI is invoked per
 * request and reads its config each time — so there is nothing to bounce after
 * a model change, and treating that as a failure is what produced "AI model
 * configured but gateway failed to restart. Try rebooting the device." on a
 * device where the configuration had in fact been written correctly.
 */
export function gatewayIsAbsent(): boolean {
  return readEdition() === "hermes";
}

/**
 * OpenClaw 2 keeps auth profiles in `state/openclaw.sqlite` and refuses to
 * hydrate plaintext credentials found in openclaw.json — the gateway exits
 * with AuthProfileMigrationRequiredError until `doctor --fix` migrates them.
 * Every `config set auth.profiles.*` recreates that condition, so the
 * configure route runs this right before its gateway restart, mirroring
 * install.sh: gateway stopped first (doctor migrates the store the gateway
 * holds open), safe migrations only, and the caller's restart starts it
 * again. On OpenClaw 1 there is nothing to migrate and doctor answers fast.
 *
 * ONE FAILURE IS NOT A FAILED MIGRATION, and it is reported rather than thrown
 * (TASK-741). With a legacy `exec-approvals.json` in the state directory the
 * core's security gate throws on the file's mere PRESENCE, so `doctor --fix`
 * exits 1 having migrated NOTHING — measured against 2026.8.1 on 2026-09-06,
 * with the sentence on STDERR and in full:
 *
 *     Legacy exec approvals exist at <state>/exec-approvals.json. Run
 *     `openclaw doctor --fix` with OPENCLAW_STATE_DIR set to <state> before
 *     using exec approvals.
 *
 * — i.e. advice for the command that has just run, with the state directory the
 * caller had already set. THE MIGRATION STILL FAILED, and the caller's answer
 * to that does not change: a legacy `auth-profiles.json` left in place is what
 * stops an OpenClaw 2 gateway from starting. What changes is that the caller
 * can now say WHICH failure it was, and name a file the owner can act on,
 * instead of repeating the core's unusable advice.
 *
 * HARNESS FIRST, and the answer is uncomfortable: the core DOES have the
 * importer. `--fix` arms its state migrations, and `migrateLegacyExecApprovals`
 * imports a non-empty legacy file into SQLite, verifies it and removes the
 * JSON. The exit 1 above is a different check — the runtime gate
 * `assertNoPendingLegacyExecApprovals` — firing before that migration gets to
 * run. So ClawBox is routing around an ordering defect in the core's own
 * doctor, not filling a missing capability; that is worth reporting upstream
 * and worth deleting from here when it lands.
 *
 * Returned rather than thrown as a typed error on purpose: 59 suites replace
 * this module with a hand-written factory, and a new class to narrow on with
 * `instanceof` is `undefined` in every one of them that omits it (see
 * `openclaw-config-mock-completeness.test.ts`). A value a caller compares is
 * inert under those mocks — an omitted `runOpenclawDoctorFix` answers
 * `undefined`, which is not this outcome, which is the behaviour they have now.
 * EVERY OTHER failure still throws, untouched.
 */
export type OpenclawDoctorFixOutcome =
  | "completed"
  | "blocked-by-legacy-exec-approvals"
  | "blocked-by-service-ownership"
  /** Doctor was not run: the gateway's stop has not finished (an x64 bridge's drain). */
  | "gateway-still-stopping"
  /** Doctor was not run: the gateway is up or coming up (another surface restarted it). */
  | "gateway-not-stopped";

export async function runOpenclawDoctorFix(options: { waitOutStop?: boolean } = {}): Promise<OpenclawDoctorFixOutcome> {
  if (gatewayIsAbsent()) return "completed";
  // A stop that outlives its client is waited for rather than raced: on an
  // x64 bridge the stop waits for OpenClaw's own drain, and doctor started
  // beside a gateway still draining finds a second owner of its state. Doctor
  // runs only beside a unit that is down; a gateway still stopping, or there
  // at all, is answered as an outcome the caller words for the owner, and the
  // caller restores the unit. The waits are the factory reset's, sized so the
  // whole answer reaches the page inside the tunnel's ~100 s: client 15 +
  // settle 45 + the last show 10, then the caller's rollback and, for either
  // refusal, a restore that only asks (reset-failed, a 5 s restart client, one
  // show).
  //
  // `waitOutStop`: a caller nobody holds a request open for (a sign-in saved as
  // a background task) waits the stop out for as long as the unit may take
  // (TimeoutStopSec=330) instead. A gateway that is answering turns, or is
  // still in its start-up checks over large agent databases, takes minutes to
  // stop; the minute above then answered "still stopping", the sign-in was
  // rolled back, and the owner was told to sign in again against the same
  // gateway (the owner's box, 2026-12-20: 65 s and 269 s for two stops).
  const stopAskedAt = Date.now();
  let state: UnitState | null = null;
  let stillStopping = false;
  try {
    const stop = await runUnitJob("/usr/bin/sudo", ["-n", "/usr/bin/systemctl", "stop", "clawbox-gateway.service"], {
      unit: "clawbox-gateway.service",
      timeoutMs: 15_000,
      settleBudgetMs: options.waitOutStop === true ? UNIT_JOB_SETTLE_BUDGET_MS : 45_000,
    });
    if (stop.kind === "in-flight") stillStopping = true;
    else if (stop.kind === "settled") state = stop.state;
  } catch {
    // A stop that failed outright (an older sudoers, or a stop cancelled by a
    // restart another surface queued) proves nothing either way, so the unit
    // is asked. Only a unit that cannot be asked at all keeps the old leniency
    // of going on: doctor itself reports real trouble.
    state = await readUnitState("clawbox-gateway.service");
  }
  if (state && !unitIsStopped(state)) {
    if (state.activeState === "deactivating") stillStopping = true;
    else {
      console.warn(`[openclaw-config] doctor --fix not run: the gateway did not stop (${describeUnitState(state)})`);
      return "gateway-not-stopped";
    }
  }
  if (stillStopping) {
    console.warn(`[openclaw-config] doctor --fix not run: the gateway was still stopping after ${Math.round((Date.now() - stopAskedAt) / 1000)}s`);
    return "gateway-still-stopping";
  }
  try {
    // The stop above is necessary and was never sufficient: the core refused
    // over the service's OWNERSHIP, which a stopped unit does not change. This
    // environment is the other half — see `@/lib/openclaw-doctor-ownership`.
    // It goes last in `spawnOpenclaw`'s merge, so an inherited supervisor mode
    // cannot put the refusal back.
    //
    // The bound grows with the agent databases, as the update's does: doctor
    // reads every one of them, a flat 180 s stopped it half-way on a box with
    // a few GB of them, and a stopped doctor here is a rolled-back sign-in.
    //
    // `failureDetail: "both"`: doctor's verdict is mostly on STDOUT and its
    // stderr is mostly Node's deprecation warnings, so the default message
    // (stderr when there is any) said nothing about why it exited 1 — the
    // journal of a rolled-back sign-in read "(node:…) DeprecationWarning" and
    // no one could tell a refused config write from a locked store (SUP-1023).
    await spawnOpenclaw(["doctor", "--fix", "--non-interactive"], {
      timeoutMs: doctorFixBudgetMs(await openclawDatabaseBytes(OPENCLAW_HOME).catch(() => 0), 180_000),
      env: withExternalGatewaySupervisor(),
      failureDetail: "both",
    });
  } catch (err) {
    // `spawnOpenclaw` rejects with what doctor said on stderr, then on stdout
    // (`failureDetail` above), which is where the core prints these. A timeout
    // or a spawn error carries neither the sentence nor a verdict and is
    // rethrown.
    if (err instanceof Error && LEGACY_EXEC_APPROVALS_RE.test(err.message)) {
      return "blocked-by-legacy-exec-approvals";
    }
    // A box that STILL refuses on ownership after the declaration above is one
    // the environment did not reach — an older core, or a wrapper that strips
    // it. Reported rather than thrown for the same reason the approvals
    // outcome is: the caller's rollback judgement is unchanged (doctor
    // migrated nothing either way), but "run `openclaw doctor --fix` from the
    // Terminal" is advice for the command that just refused, and this box's
    // owner has already been sent round that loop once.
    if (err instanceof Error && DOCTOR_SERVICE_OWNERSHIP_RE.test(err.message)) {
      return "blocked-by-service-ownership";
    }
    throw err;
  }
  return "completed";
}

/**
 * Thrown when the gateway was restarted but never started listening again.
 *
 * A distinct type because it is not a failed restart: the config write landed,
 * `systemctl restart` succeeded, and the box may still recover on its own. What
 * it is NOT is a finished save — callers answer 502 rather than `{success:true}`.
 */
export class GatewayNotReadyError extends Error {
  constructor(message = "gateway did not come back") {
    super(message);
    this.name = "GatewayNotReadyError";
  }
}

/**
 * How long a restarted gateway has to bind its port before the restart is
 * called a failure.
 *
 * 30 s is the repo's own normal-path figure: `GATEWAY_HEALTH_WAIT_MS` in
 * updater.ts waits exactly that for a gateway to come up, install.sh's
 * post-restart recovery check settles for `sleep 8`, and the updater keeps its
 * longer 45 s (`GATEWAY_RECOVERY_WAIT_MS`) for the harder case of a restart
 * that follows a repair. It is also triple what OpenClaw itself allows a
 * respawned gateway (`UPDATE_RESPAWN_HEALTH_TIMEOUT_MS`, 10 s) — deliberately,
 * because that budget is written for a desktop and this one for a cold Jetson.
 * Erring long is the point: a slow but healthy restart reported as a failure
 * would be the exact inverse of the bug this wait exists to fix.
 *
 * The wait begins AFTER the restart job has finished, so it covers only the new
 * process's startup — not the drain and not the pre-start. A job that outlives
 * the call's 60 s client (OpenClaw's own drain on an x64 bridge, a slow
 * pre-start) is waited for on the unit first; see `assertRestartLanded`.
 *
 * Read per call rather than frozen at import, so a box that needs longer can be
 * given it without a rebuild. Nothing in the repo sets `GATEWAY_READY_WAIT_MS`
 * today; it is an operator escape hatch, not a test seam (the tests mock the
 * wait itself).
 */
export function gatewayReadyWaitMs(): number {
  // Guarded exactly as respawnWaitMs() guards its Hermes twin: a typo in the
  // escape hatch above must not become a budget. `waitForPortOpen` reads a
  // non-finite budget as a single probe, so an unguarded NaN would turn a 30 s
  // wait into one connect attempt — and the diagnostic would say "nothing is
  // listening after NaNms", which names neither the cause nor the typo.
  const override = Number(process.env.GATEWAY_READY_WAIT_MS);
  return Number.isFinite(override) && override > 0 ? override : 30000;
}

/**
 * How long a gateway starting COLD — just installed or provisioned, its
 * plugins loading for the first time — is given to bind its port: install.sh's
 * own `wait_for_gateway_port` budget (`CLAWBOX_GATEWAY_READY_BUDGET_S`, 180 s),
 * so the web server never calls a gateway dead that the installer would still
 * be waiting for. On 2026-10-14 the gateway an edition swap had just put on the
 * box was `ready` after 35.5 s, and the 30 s a warm restart is given reported
 * its Telegram bot as unconfirmed. A caller passes it as `readyWaitMs`.
 */
export const GATEWAY_COLD_START_WAIT_MS = 180_000;

// Validated: this is the port awaitGatewayReady hands to waitForPortOpen, and
// `net.Socket.connect` throws ERR_SOCKET_BAD_PORT synchronously on a malformed
// or out-of-range one — which would surface as "the gateway failed to restart"
// over a restart that worked.
export const GATEWAY_PORT = envPort(process.env.GATEWAY_PORT, 18789);

export interface RestartGatewayOptions {
  /**
   * Wait for the gateway to listen again before resolving. Default true.
   *
   * Only a caller that runs its own readiness wait afterwards may turn this
   * off, and the updater is the one that does: it waits 45 s itself and reads
   * the unit's journal when that fails, so a throw from here would skip the
   * legacy-state recovery it exists to perform.
   */
  awaitReady?: boolean;
  /**
   * The readiness budget for this one restart, when the caller can afford to
   * wait longer than {@link gatewayReadyWaitMs} (a background caller nobody is
   * waiting on). Never shorter than that default.
   */
  readyWaitMs?: number;
  /**
   * How long a restart that outlived its client is waited for on the
   * unit. Default {@link GATEWAY_RESTART_SETTLE_MS}, sized for a request a
   * person is waiting on: past it the answer is GatewayNotReadyError ("still
   * restarting") and the restart lands on its own. The updater, which nobody
   * waits on, passes the unit's whole stop-and-start budget.
   */
  restartSettleMs?: number;
  /**
   * The `systemctl restart` client's own bound. Default
   * {@link GATEWAY_RESTART_CLIENT_MS}. A caller that only needs systemd to
   * TAKE the restart, behind a stop that is still draining, passes a few
   * seconds with `restartSettleMs: 0`: a client still waiting then means the
   * job is queued, and the answer is GatewayNotReadyError.
   */
  restartClientMs?: number;
  /**
   * The gateway repair's own restart right after its doctor: when restarts
   * that doctor's hold kept back are already on their way, take the outcome
   * of the one restart they share instead of asking systemd a second time.
   */
  joinHeldRestart?: boolean;
}

/** See {@link RestartGatewayOptions.restartSettleMs}: with the 60 s client, under a tunnel's ~100 s. */
export const GATEWAY_RESTART_SETTLE_MS = 30_000;
/** See {@link RestartGatewayOptions.restartClientMs}. */
export const GATEWAY_RESTART_CLIENT_MS = 60_000;

/**
 * Block until the gateway is listening again, or say it never came back.
 *
 * One TCP connect to :18789, polled — which is OpenClaw's OWN answer to this
 * question, not a ClawBox invention: upstream's `waitForHealthyGatewayChild`
 * polls `waitForGatewayPortReady`, a bare `net.createConnection` to the gateway
 * port, to decide whether a respawned gateway is serving. It is also already
 * this repo's answer, in `updater.ts` `waitForGateway` and
 * `/setup-api/gateway/health`, which is why this reuses their loop rather than
 * writing a second one.
 *
 * The CLI verbs that answer the same question — `openclaw gateway status
 * --require-rpc`, `openclaw gateway probe`, `openclaw health` — are not usable
 * as a poll: each is a full CLI cold start (10-12 s on a Jetson, measured; see
 * runOpenclawConfigSet) plus a WebSocket handshake, so one poll would outlast
 * the whole wait and would inherit the gateway's own event-loop stalls. The
 * kernel completes a TCP handshake without the target process's event loop,
 * which is the reason /setup-api/gateway/health probes the port too.
 *
 * Nothing is remembered between calls: a readiness answer describes one moment
 * of one process, and a cached one is how the next probe-once bug starts.
 */
async function awaitGatewayReady(options: RestartGatewayOptions): Promise<void> {
  if (options.awaitReady === false) return;
  const requested = options.readyWaitMs;
  const budgetMs = Math.max(gatewayReadyWaitMs(), Number.isFinite(requested) && requested! > 0 ? requested! : 0);
  // 250 ms, not the updater's 1 500 ms: a person is waiting on this one, and
  // OpenClaw polls the same port at 200 ms for the same question. A loopback
  // connect that is refused costs nothing.
  if (await waitForPortOpen(GATEWAY_PORT, "127.0.0.1", { timeoutMs: budgetMs, intervalMs: 250 })) return;
  console.error(
    `[openclaw-config] Gateway restarted but nothing is listening on ${GATEWAY_PORT} after ${budgetMs}ms`,
  );
  throw new GatewayNotReadyError();
}

/**
 * How many times this process has bounced the gateway.
 *
 * A monotonic counter, exported so anything holding a memo of something the
 * GATEWAY told us can tell whether its answer predates a restart. A restart
 * takes every channel, every provider and every session down at once, while the
 * ~14 callers of {@link restartGateway} — a model save, an STT change, a
 * browser install, the updater, boot — know nothing about any of them and
 * cannot each be taught to invalidate the right caches.
 *
 * Bumped TWICE per restart, at both ends, and one bump is not enough: with only
 * the first, a read that STARTS after the bump and lands while the gateway is
 * on its way down carries the new generation already, so the row it caches —
 * read from the dying process — is accepted for a full window after the new one
 * is up. The second bump makes every read that overlapped the restart older
 * than the generation that follows it.
 *
 * What it cannot cover is the sub-second window between `systemctl restart`
 * being issued and the old process actually closing its socket, on a caller
 * that did not wait for readiness (`awaitReady: false`) and so has no "after"
 * to bump at. A read landing exactly there is bounded instead by the memo's own
 * short failure window, because the moment the socket is gone the CLI answers
 * `gatewayReachable: false` and that is not stored as an answer at all.
 *
 * Deliberately in this direction: this module imports nothing from the memo
 * holders, so they read the counter and there is no cycle. (A previous note
 * claimed one; it was wrong.)
 */
let gatewayRestartCount = 0;

/** @see gatewayRestartCount */
export function gatewayRestartGeneration(): number {
  return gatewayRestartCount;
}

export async function restartGateway(options: RestartGatewayOptions = {}): Promise<void> {
  if (gatewayIsAbsent()) return;
  // Held for the whole call, so `/setup-api/gateway/health` does not call the
  // OLD process "available" while systemd is still stopping it — the window a
  // page waiting on a restart it was answered early about would otherwise
  // mistake for the gateway being back (see `@/lib/gateway-restart-tracker`).
  const restartOver = markGatewayRestartBegun();
  let queued: Promise<void> | null = null;
  try {
    if (!gatewayRestartHold() && !(options.joinHeldRestart && heldRestart)) {
      await restartGatewayOnce(options);
      return;
    }
    // The gateway repair's doctor is stopping the gateway: ask systemd only
    // once it is over, so neither job cancels the other. Every restart it kept
    // back, and the repair's own after it, share ONE `systemctl restart` (the
    // first one let go asks, with its options): two reaching systemd together
    // kill each other's pre-start. Each of them wrote its config before it
    // waited, so the one restart picks up all of it. One that joins takes its
    // outcome, then waits for the port itself when it asked to.
    const holdOver = (async () => {
      for (let held = gatewayRestartHold(); held; held = gatewayRestartHold()) await held;
    })();
    queued = holdOver.then(async () => {
      if (heldRestart) {
        await heldRestart;
        await awaitGatewayReady(options);
        return;
      }
      const run = restartGatewayOnce(options);
      heldRestart = run;
      const done = () => { if (heldRestart === run) heldRestart = null; };
      run.then(done, done);
      await run;
    });
    // Doctor can outlast a request (67-69 s on a Jetson): the caller waits on
    // the hold no longer than its own settle budget, then hears "not back yet"
    // while its restart stays queued and still happens, shared, after doctor.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const inTime = await Promise.race([
      holdOver.then(() => true),
      new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), options.restartSettleMs ?? GATEWAY_RESTART_SETTLE_MS); }),
    ]);
    clearTimeout(timer);
    if (!inTime) {
      queued.catch((err) => {
        console.error("[openclaw-config] the restart held back for the gateway repair failed:", err instanceof Error ? err.message : err);
      });
      throw new GatewayNotReadyError(
        "the gateway repair is still running; the gateway restarts once it is over and comes back on its own",
      );
    }
    await queued;
  } finally {
    // A restart still queued behind doctor is still in flight for the tracker.
    if (queued) queued.then(restartOver, restartOver);
    else restartOver();
  }
}

/** The one restart the callers a hold kept back share, while it runs. */
let heldRestart: Promise<void> | null = null;

/**
 * A restart systemd still holds when the answer gave up (the job outlasted the
 * client and the settle budget) stays in flight for the tracker until the job
 * is over, so the repair's doctor never stops a gateway whose restart is still
 * pending. One systemd never answered about counts too: it may be pending all
 * the same. Bounded by the unit's whole stop-and-start budget; any other
 * outcome is over when the call is.
 */
function trackPendingRestart(outcome: UnitJobOutcome, options: UnitJobOptions): void {
  if (outcome.kind !== "in-flight") return;
  const over = markGatewayRestartBegun();
  waitForUnitJob({ ...options, settleBudgetMs: UNIT_JOB_SETTLE_BUDGET_MS }).then(over, over);
}

async function restartGatewayOnce(options: RestartGatewayOptions): Promise<void> {
  // The FIRST of the two bumps — see gatewayRestartCount. Before the restart,
  // so a row read from the gateway that is about to go down is already stale.
  gatewayRestartCount += 1;
  // Best effort, before the restart: a unit that crash-looped through its
  // StartLimitBurst (20/hour — one bad config during an update is enough)
  // refuses every restart for the rest of the window with "Start request
  // repeated too quickly", and nothing else running as the clawbox user can
  // clear that state. Ignored wherever sudoers has not learned the verb yet.
  try {
    await exec("/usr/bin/sudo", ["-n", "/usr/bin/systemctl", "reset-failed", "clawbox-gateway.service"], {
      timeout: 15000,
    });
  } catch {
    /* older sudoers, or nothing to reset — the restart below tells the truth */
  }
  try {
    const job: UnitJobOptions = {
      unit: "clawbox-gateway.service",
      timeoutMs: options.restartClientMs ?? GATEWAY_RESTART_CLIENT_MS,
      settleBudgetMs: options.restartSettleMs ?? GATEWAY_RESTART_SETTLE_MS,
    };
    const restart = await runUnitJob("/usr/bin/sudo", ["/usr/bin/systemctl", "restart", "clawbox-gateway.service"], job);
    trackPendingRestart(restart, job);
    assertRestartLanded(restart, "clawbox-gateway.service");
    await awaitGatewayReady(options);
    // The SECOND bump: everything read while this restart was in flight belongs
    // to the generation that is now behind us.
    gatewayRestartCount += 1;
    return;
  } catch (err) {
    if (err instanceof GatewayNotReadyError || err instanceof GatewayRestartFailedError) throw err;
    const message = err instanceof Error ? err.message : String(err);
    // Fall back only when this installation genuinely has no ClawBox system
    // unit. A runtime mask is an update/factory-reset lock: starting the legacy
    // user unit through it would defeat the lock and recreate concurrent
    // gateway/SQLite writers.
    const systemGatewayMasked = /clawbox-gateway\.service[^\n]*\bmasked\b/i.test(message);
    const systemGatewayMissing =
      /clawbox-gateway\.service[^\n]*(?:not found|could not be found)/i.test(message);
    if (!systemGatewayMasked && systemGatewayMissing) {
      try {
        const job: UnitJobOptions = {
          unit: "openclaw-gateway.service",
          user: true,
          timeoutMs: options.restartClientMs ?? GATEWAY_RESTART_CLIENT_MS,
          settleBudgetMs: options.restartSettleMs ?? GATEWAY_RESTART_SETTLE_MS,
          env: {
            ...process.env,
            HOME: process.env.HOME || "/home/clawbox",
            XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.() ?? 1000}`,
          },
        };
        const restart = await runUnitJob("systemctl", ["--user", "restart", "openclaw-gateway.service"], job);
        trackPendingRestart(restart, job);
        assertRestartLanded(restart, "openclaw-gateway.service");
        // The legacy user unit serves the same port, so it owes the same proof.
        await awaitGatewayReady(options);
        gatewayRestartCount += 1;
        return;
      } catch (fallbackErr) {
        // A gateway that was restarted but never came back must not be reported
        // as the missing-unit error that sent us down this branch.
        if (fallbackErr instanceof GatewayNotReadyError || fallbackErr instanceof GatewayRestartFailedError) {
          throw fallbackErr;
        }
        console.error(
          "[openclaw-config] Failed to restart fallback OpenClaw user gateway:",
          fallbackErr instanceof Error ? fallbackErr.message : fallbackErr
        );
      }
    }
    console.error(
      "[openclaw-config] Failed to restart gateway:",
      message
    );
    throw err;
  }
}

/**
 * What a restart that outlived its client came to. The client returning is
 * systemd's own answer and needs nothing more. A client killed by that
 * deadline left the job running (see `@/lib/gateway-unit-job`): the restart
 * landed when the job finished with the unit active, failed when it finished
 * any other way, and is still going when the job outlasted the wait, which is
 * the not-back-yet answer GatewayNotReadyError already carries. A unit systemd
 * never answered about is none of those, and is reported as unconfirmed.
 */
function assertRestartLanded(outcome: UnitJobOutcome, unit: string): void {
  if (outcome.kind === "returned") return;
  const seconds = Math.round(outcome.waitedMs / 1000);
  // Never read once: "could not look" is not "still restarting", and callers
  // take GatewayNotReadyError as a restart systemd holds.
  if (outcome.kind === "in-flight" && outcome.state === null) {
    throw new GatewayRestartFailedError(
      `The gateway's restart could not be confirmed: systemd did not answer about ${unit} after the restart's client gave up.`,
    );
  }
  if (outcome.kind === "in-flight") {
    console.error(`[openclaw-config] ${unit} was still restarting ${seconds}s after its client gave up`);
    throw new GatewayNotReadyError(
      `the gateway is still restarting (${unit} has not finished after ${seconds}s more); it comes back on its own when the old one has drained`,
    );
  }
  if (outcome.state.activeState === "active") {
    console.log(`[openclaw-config] ${unit} restart landed ${seconds}s after its client gave up`);
    return;
  }
  throw new GatewayRestartFailedError(
    `The gateway did not start again after the restart: ${unit} is ${describeUnitState(outcome.state)}. Its service log names the cause.`,
  );
}

/*
 * There is deliberately no reloadGateway() here.
 *
 * Installing a skill needs no gateway bounce at all. OpenClaw watches its skill
 * roots itself — `skills.load.watch` defaults to true, and `<workspace>/skills`
 * (where `openclaw skills install` writes, and where getSkillsDir() points) is
 * one of the roots it watches. A write there bumps the skills snapshot version,
 * and the next agent turn rebuilds the snapshot from disk. The gateway's own
 * `skills.status` handler re-reads the workspace on every call, so the App Store
 * and the CLI see a new skill immediately without any signal being sent.
 *
 * The previous implementation sent SIGUSR1 to the gateway's MainPID. To OpenClaw
 * that signal does not mean "reload" — it means "restart", and under a detected
 * supervisor (systemd sets INVOCATION_ID/JOURNAL_STREAM, so always here) OpenClaw
 * services it by exiting 0 and handing off to the supervisor. Every skill install
 * therefore stopped the gateway and left it to systemd to bring back.
 */
/**
 * Find the openclaw binary — the device's MANAGED core first, then the places a
 * dev machine keeps one.
 *
 * THE MANAGED CORE WINS, and the order is the fix. `$HOME/.npm-global` is the
 * one prefix install.sh installs the pinned core into (`NPM_PREFIX`), the one
 * `clawbox-gateway.service` ExecStarts and the one `gateway-pre-start.sh` runs
 * its migrations with. The node dir used to be asked FIRST, and on the device
 * node is the distro package — `/usr/bin/node` — whose npm has `/usr` as its
 * default prefix, so a single `sudo npm install -g openclaw` leaves a second,
 * root-owned core at `/usr/bin/openclaw` that no update ever touches again. On
 * 2026-09-18 a box carried one from July (2026.7.1-2) beside the managed
 * 2026.9.3: the gateway ran the new core, which migrated openclaw.json and the
 * state database, while every CLI call from this web server ran the OLD one,
 * which refuses both ("meta: Unrecognized key: migrations", "state database
 * uses newer schema version 16; this OpenClaw build supports 1"). Every
 * `config set` failed, `doctor --fix` threw, and the ClawBox AI sign-in was
 * rolled back with "Credential migration failed" — advice to run the very
 * command that works fine from the owner's Terminal, whose PATH has the managed
 * prefix first. `installedOpenclawCoreGeneration` derives the core's manifest
 * from this path too, so the same box was also classified as the wrong
 * GENERATION. install.sh's `remove_shadowing_system_openclaw` takes such an
 * install off the box; this order is what makes it harmless meanwhile.
 *
 * ONLY THE MANAGED PATH IS CACHED. A fallback answer describes a box whose
 * managed core is not there YET — an install still running, a core promotion
 * between its two renames — and remembering it for the life of the process
 * would pin this web server to the wrong core after the right one landed. The
 * re-probe is a handful of `existsSync` calls in front of a CLI cold start that
 * is measured in seconds.
 */
let _openclawBinCache: string | null = null;
export function findOpenclawBin(): string {
  if (_openclawBinCache) return _openclawBinCache;
  const nodeDir = path.dirname(process.execPath);
  const home = process.env.HOME || "/home/clawbox";
  const managed = path.join(home, ".npm-global", "bin", "openclaw");
  if (fsSync.existsSync(managed)) {
    _openclawBinCache = managed;
    return managed;
  }
  const candidates = [
    path.join(nodeDir, "openclaw"),
    "/usr/local/bin/openclaw",
    "/usr/bin/openclaw",
  ];
  const nvmDir = path.join(home, ".nvm", "versions", "node");
  try {
    const versions = fsSync.readdirSync(nvmDir) as string[];
    for (const v of versions.sort().reverse()) {
      candidates.push(path.join(nvmDir, v, "bin", "openclaw"));
    }
  } catch {}
  for (const p of candidates) {
    if (fsSync.existsSync(/* turbopackIgnore: true */ p)) return p;
  }
  return "openclaw";
}

/**
 * The OpenClaw skills root — `<workspace>/skills`, the directory a store app's
 * skill lives in and the one OpenClaw watches.
 *
 * THREE answers, deliberately distinct, because two of them used to be one
 * `null` and every caller read it as the harmless one:
 *
 *   - a PATH — this device has OpenClaw, and this is where its skills are;
 *   - `null` — the `hermes` SKU: there is no OpenClaw here to have a skills
 *     root, so there is nothing to remove and nothing has gone wrong;
 *   - a thrown {@link OpenclawConfigUnreadableError} — openclaw.json EXISTS and
 *     could not be read or parsed, so WHERE the skills are is unknown right
 *     now. That is not "there is no OpenClaw here", and a caller told the two
 *     apart by one `null` acts on the wrong one: `apps/uninstall` dropped the
 *     desktop entry, the preferences and the KV, left the skill on disk and
 *     still loaded, and answered `{ok:true}` (TASK-551).
 *
 * The unreadable case is real and transient: `openclaw config set` rewrites the
 * file in place, so a half-written read is the documented race (see
 * {@link readConfigForWrite}), and an EACCES reads the same way. `getSkillsDir()`
 * below swallows it and falls through to a well-known path — a good enough
 * guess for the `stat` its own caller makes, and never a delete target, because
 * on a box whose workspace is not the well-known one it redirects the delete.
 *
 * Keyed on the EDITION rather than the active harness, deliberately. On `dual`
 * the OpenClaw workspace exists and its skills are real whichever harness is
 * running, so an app installed there stays removable; only the `hermes` SKU
 * genuinely has no OpenClaw.
 */
export function openclawSkillRoot(): string | null {
  if (openclawIsAbsent()) return null;
  // ONE read answers both "can the config be read at all" and "what does it
  // say": a probe followed by getSkillsDir()'s own read reopened the in-place
  // rewrite race in the gap between them.
  return path.resolve(readConfiguredWorkspace() ?? wellKnownWorkspace(), "skills");
}

/**
 * `agents.defaults.workspace` as an absolute path (see
 * {@link resolveWorkspaceValue}), or `undefined` when no config names one.
 *
 * Throws {@link OpenclawConfigUnreadableError} when openclaw.json exists and
 * cannot be read or parsed — the discipline {@link readConfigStrict} states at
 * length, for the same reason: a caller about to act on "there is nothing here"
 * must not be told that by a file it could not read. ENOENT is not a failure —
 * there is no config, and the well-known paths are the answer.
 */
function readConfiguredWorkspace(): string | undefined {
  let raw: string;
  try {
    raw = fsSync.readFileSync(path.join(openclawHome(), "openclaw.json"), "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return undefined;
    throw new OpenclawConfigUnreadableError(err);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new OpenclawConfigUnreadableError(err);
  }
  const workspace = (parsed as { agents?: { defaults?: { workspace?: unknown } } } | null)
    ?.agents?.defaults?.workspace;
  if (typeof workspace !== "string" || !workspace.trim()) return undefined;
  return resolveWorkspaceValue(workspace.trim());
}

/**
 * `agents.defaults.workspace` as an ABSOLUTE path, the way the gateway itself
 * reads it: `~` against `$HOME`, and a relative value against OpenClaw's home.
 *
 * The value is not guaranteed absolute — the owner writes it, or `openclaw
 * config set` does — and this was the third reading of it in the repo and the
 * only one that skipped that: `path.resolve(ws, "skills")` on a bare name
 * answers `<cwd>/<ws>/skills` — the Next.js server's working directory — and on
 * `~/…` a literal `~` folder under it. The gateway loads the skill from the
 * real workspace, so the uninstall would find nothing at that address, answer
 * `skillRemoved: false` and tell the owner there was no skill of that name
 * while it stays on disk and loaded. That is TASK-551's own symptom, reached
 * through the value rather than through the edition.
 *
 * Line for line the same expression as `openclawWorkspaceDir()` in
 * `src/lib/language-persona.ts`, which spells out the rule and explains why a
 * guard and the write it guards must name one directory.
 * `scripts/gateway-pre-start.sh` agrees on the tilde and on preferring an
 * absolute value, but joins a RELATIVE one — and its own default — against
 * `$HOME/.openclaw` (`:3138,3147`) rather than the `CLAWBOX_OPENCLAW_HOME` /
 * `OPENCLAW_HOME` override its config path already honours (`:27`). The two
 * agree on every shipped box: on ARM (`install.sh`) neither override is set,
 * so both sides are `$HOME/.openclaw`, and on x64 `install-x64.sh:1100,1104`
 * sets `HOME` and `CLAWBOX_OPENCLAW_HOME` to the matching pair. They are not
 * the same expression, and the shell side is out of this route's scope to
 * change.
 */
export function resolveWorkspaceValue(workspace: string): string {
  const home = process.env.HOME || "/home/clawbox";
  const expanded = workspace === "~" ? home
    : workspace.startsWith("~/") ? path.join(home, workspace.slice(2))
    : workspace;
  return path.isAbsolute(expanded) ? expanded : path.join(openclawHome(), expanded);
}

/** The workspace when the config names none: the current path, else the legacy one. */
function wellKnownWorkspace(): string {
  // Under OpenClaw's home, the same one the config was read from — not a
  // second `$HOME/.openclaw` spelling. The two agree on a shipped box by
  // convention only (`install-x64.sh:1100,1104` sets `HOME` and
  // `CLAWBOX_OPENCLAW_HOME` to a matching pair; on ARM neither override
  // exists); keyed on `$HOME` this line would resolve a DELETE target from a
  // directory the box's own config does not live in.
  const openclawWorkspace = path.join(openclawHome(), "workspace");
  if (fsSync.existsSync(openclawWorkspace)) return openclawWorkspace;
  // The legacy workspace is a HOME-relative path in its own right, never a
  // child of OpenClaw's home.
  return path.join(process.env.HOME || "/home/clawbox", "clawd");
}

/**
 * Resolve the OpenClaw workspace/skills directory from config or well-known
 * paths. Lenient on purpose — an unreadable config falls through to the
 * well-known paths — because its caller only `stat`s the answer, where a miss
 * costs a cache rescan and nothing else. Anything that DELETES under the root
 * goes through {@link openclawSkillRoot}, which refuses to guess.
 */
export function getSkillsDir(): string {
  try {
    const configured = readConfiguredWorkspace();
    if (configured) return configured;
  } catch {
    // See above: a stat under the wrong root is a miss, not damage.
  }
  return wellKnownWorkspace();
}

/**
 * The `--agent <id>` argument an `openclaw skills …` call needs, or nothing.
 *
 * `openclaw skills` infers its owner from the cwd and then from the default
 * agent, and when neither inference lands AND more than one agent is
 * configured it refuses outright: `cli_error`, "Multiple agents are
 * configured, but the skills command has no explicit owner. Pass --agent
 * <id>." The web server's cwd is the ClawBox checkout, which infers nothing,
 * so on a box whose owner added a second agent every `skills` call failed —
 * `skills list` took the whole App Store skill surface with it (a 503 for
 * every id, installed or not: the settings window, the Ready / Needs setup
 * badge and the enable switch's read-back), and `skills install` refused
 * before it had even looked at the ref.
 *
 * Named only when the config actually holds more than one agent, which is the
 * only condition the CLI refuses: a stock appliance has one and keeps the
 * inference that has always worked there, so this can never make a working box
 * worse. `main` is ClawBox's own agent, and with several agents and no `main`
 * the first entry is a better guess than a certain refusal. (`openclaw memory`
 * names the agent the config designates as the default instead; see
 * `@/lib/openclaw-default-agent`.)
 *
 * Lenient by construction: {@link readConfig} answers `{}` for a config it
 * cannot read, which lands on the empty argument list and today's behaviour.
 */
export async function openclawSkillsAgentArgs(): Promise<string[]> {
  const config = await readConfig();
  const entries = config.agents?.entries;
  if (!isPlainObject(entries)) return [];
  const ids = Object.keys(entries);
  if (ids.length < 2) return [];
  const id = ids.includes("main") ? "main" : ids[0];
  return ["--agent", id];
}
