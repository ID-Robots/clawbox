import { execFile as execFileCb } from "child_process";
import fs from "fs/promises";
import { promisify } from "util";
import { startLlamaCppServer, stopLlamaCppServer } from "@/instrumentation-node";
import { terminateByArgv } from "@/lib/process-match";
import { isOllamaExecutable } from "@/lib/local-models";
import { getDefaultLlamaCppModel, getLlamaCppBaseUrl, getLlamaCppProxyBaseUrl, getLlamaCppRaisedWindow, getLlamaCppServerContextSize } from "@/lib/llamacpp";
import { getLocalAiProxyRootUrl } from "@/lib/local-ai-proxy-url";
import { getActiveHarnessSource } from "@/lib/harness";
import { externalEngineSelected } from "@/lib/external-engine";
import {
  getLlamaCppLaunchSpec,
  getLlamaCppProvisioningStatus,
  queryLlamaCppModels,
  queryLlamaCppServedContext,
  resolveConfiguredLlamaCppAlias,
} from "@/lib/llamacpp-server";
import {
  EMBED_UNIT,
  embedServedAlias,
  getActiveEmbedLaunchSpec,
  getEmbedBaseUrl,
  getEmbedProvisioningStatus,
  getEmbedProxyBaseUrl,
  isEmbedHealthy,
  isLlamaServerExecutable,
  isEmbeddingServerArgv,
  type EmbedLaunchSpec,
} from "@/lib/embed-server";

import { DEFAULT_LOCAL_EMBEDDING_MODEL_ID, isLocalEmbeddingModelId } from "@/lib/embed-runtime-ids";

export { getLocalAiProxyRootUrl } from "@/lib/local-ai-proxy-url";

const execFile = promisify(execFileCb);
const DEFAULT_OLLAMA_BASE_URL = "http://127.0.0.1:11434";
const DEFAULT_LOCAL_AI_IDLE_TIMEOUT_MS = 10 * 60 * 1000;
const DEFAULT_OLLAMA_STARTUP_TIMEOUT_MS = 60_000;
const POLL_INTERVAL_MS = 1_000;
// Waking a model that is already on disk is a different operation from
// provisioning one that isn't. `spec.startupTimeoutMs` (20 min) is a *download*
// budget — sized for pulling a multi-GB GGUF over a slow link. Applying it to a
// wake meant a runtime that failed to start held the request open for 20
// minutes instead of erroring. Cold load of Gemma 4 E2B Q4_0 measured ~18 s on
// Jetson Orin, so 180 s is ~10x headroom and still fails inside any sane
// client timeout. The embedder's cold load measured 4 s and shares the budget.
const DEFAULT_LLAMACPP_WAKE_TIMEOUT_MS = 180_000;
// The embedder predicts ~2.0 GB resident on the GPU (embed-server.ts). Waking
// it into less than that plus a working margin does not fail the wake — it
// pushes whatever else is resident into swap and, on the day the build was
// OOM-killed at 1.6 GB, would have taken the build with it. Below this much
// MemAvailable the wake is refused; OpenClaw retries three times and answers
// the search keyword-only, which is the right outcome on a box that full.
const DEFAULT_EMBED_WAKE_MIN_AVAILABLE_MB = 2_300;

export type LocalAiProvider = "llamacpp" | "ollama" | "embed";

interface RuntimeState {
  activeRequests: number;
  idleTimer: NodeJS.Timeout | null;
  lastUsedAt: number | null;
  startPromise: Promise<void> | null;
  /** Set by {@link standByLocalChatModelSoon}: until then, an idle stop comes after MAKE_ROOM_STANDBY_MS, not the standby. */
  makeRoomUntil: number;
  /** Counted uses still waiting in {@link ensureLocalAiReady} (the proxy's): nothing streams from the server for them yet. */
  waking: number;
  /** Bumped by {@link stopLocalAiProvider}, which zeroes `activeRequests`: a use begun before it is no longer in the count. */
  useEpoch: number;
}

function freshState(): RuntimeState {
  return { activeRequests: 0, idleTimer: null, lastUsedAt: null, startPromise: null, makeRoomUntil: 0, waking: 0, useEpoch: 0 };
}

const runtimeStates: Record<LocalAiProvider, RuntimeState> = {
  llamacpp: freshState(),
  ollama: freshState(),
  embed: freshState(),
};

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeBaseUrl(value: string, fallback: string): string {
  const trimmed = value.trim();
  if (!trimmed) return fallback;
  return trimmed.replace(/\/+$/, "");
}

export function getOllamaBaseUrl(): string {
  return normalizeBaseUrl(process.env.OLLAMA_HOST || DEFAULT_OLLAMA_BASE_URL, DEFAULT_OLLAMA_BASE_URL);
}

/**
 * Where ollama.service keeps its blobs — the directory a pull writes into, and
 * so the filesystem a pull has to be measured against.
 *
 * NOT `data/`. Ollama runs as its own account with its own home
 * (`/usr/share/ollama` on the vendor's package, which
 * `scripts/x64-migration/ensure-ollama-home.sh` is careful about), and on this
 * box that need not be the mount `data/` sits on. Measuring the wrong one
 * would refuse a pull that fits, or let the other filesystem fill.
 *
 * `OLLAMA_MODELS` first, because that is the one knob the service honours if an
 * operator moved the store. The path need not exist: `checkInstallDisk` walks
 * to the nearest existing ancestor, which is on the same filesystem the blobs
 * will land on.
 */
export function getOllamaModelsDir(): string {
  const configured = process.env.OLLAMA_MODELS?.trim();
  return configured || "/usr/share/ollama/.ollama/models";
}

export function getLocalAiProxyBaseUrl(provider: LocalAiProvider): string {
  return PROVIDERS[provider].proxyBaseUrl();
}

/**
 * Where an OpenAI-compatible client must be pointed — NOT the same string as
 * the proxy's mount point above.
 *
 * The two differ for Ollama alone, and deliberately. OpenClaw addresses it
 * with `api: "ollama"`, i.e. the NATIVE surface (`/api/chat`, `/api/tags`),
 * which Ollama serves from the root — so its provider entry gets the mount
 * point unchanged. Hermes addresses it as a custom `api_mode: openai` provider
 * and appends `/chat/completions` to whatever base_url it is given, and
 * Ollama's OpenAI-compatible surface lives under `/v1`. Measured on the bench
 * device (Ollama 0.32.9): `POST /chat/completions` → 404 "404 page not found",
 * `POST /v1/chat/completions` → the OpenAI error shape; `GET /models` → 404,
 * `GET /v1/models` → 200.
 *
 * The proxy forwards the path verbatim, so the version segment has to travel
 * in the base URL the client is handed. llama.cpp and the embedder need no
 * suffix here: their proxy routes are mounted at `/<engine>/v1/[...path]`, so
 * the version segment is already part of the route.
 */
export function getLocalAiOpenAiBaseUrl(provider: LocalAiProvider): string {
  const base = getLocalAiProxyBaseUrl(provider);
  return provider === "ollama" ? `${base}/v1` : base;
}

export function getLocalAiIdleTimeoutMs(): number {
  const raw = Number(process.env.LOCAL_AI_IDLE_TIMEOUT_MS || DEFAULT_LOCAL_AI_IDLE_TIMEOUT_MS);
  return Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : DEFAULT_LOCAL_AI_IDLE_TIMEOUT_MS;
}

export function getEmbedWakeMinAvailableMb(): number {
  // `||`, like the idle and wake timeouts above: an `EMBED_WAKE_MIN_AVAILABLE_MB=`
  // line left empty in the resource-limits file must mean "unset". Under `??`
  // it meant Number("") — zero — which is "no guard", and a wake on a full box.
  const raw = Number(process.env.EMBED_WAKE_MIN_AVAILABLE_MB || DEFAULT_EMBED_WAKE_MIN_AVAILABLE_MB);
  return Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : DEFAULT_EMBED_WAKE_MIN_AVAILABLE_MB;
}

async function getConfiguredLlamaCppAlias(): Promise<string> {
  // Resolves across every edition — see resolveConfiguredLlamaCppAlias. Reading
  // the OpenClaw config alone meant that on editions where it is silent this
  // always fell through to the default alias, so a device configured with a
  // non-default local model woke the wrong one.
  return (await resolveConfiguredLlamaCppAlias()) || getDefaultLlamaCppModel();
}

async function isOllamaReachable(): Promise<boolean> {
  try {
    const res = await fetch(`${getOllamaBaseUrl()}/api/tags`, {
      cache: "no-store",
      signal: AbortSignal.timeout(2_000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

async function isLlamaCppUp(): Promise<boolean> {
  const alias = await getConfiguredLlamaCppAlias();
  return (await queryLlamaCppModels(getLlamaCppLaunchSpec(alias).baseUrl)).length > 0;
}

export function getLlamaCppWakeTimeoutMs(): number {
  const raw = Number(process.env.LLAMACPP_WAKE_TIMEOUT_MS || DEFAULT_LLAMACPP_WAKE_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : DEFAULT_LLAMACPP_WAKE_TIMEOUT_MS;
}

async function waitForLlamaCppReady(alias: string): Promise<void> {
  const spec = getLlamaCppLaunchSpec(alias);
  // Resolved lazily, only once the first poll misses. `ensureLocalAiReady` runs
  // on every proxied inference request, and when the runtime is already warm
  // the first poll returns immediately — so deciding the budget up front spent
  // two filesystem stats per request to compute a number nothing would read.
  let budgetMs: number | null = null;
  let deadline = Infinity;

  while (Date.now() < deadline) {
    const models = await queryLlamaCppModels(spec.baseUrl);
    if (models.includes(alias) || models.length > 0) {
      return;
    }
    if (budgetMs === null) {
      // Model already on disk → this is a wake, not a download. Only when the
      // GGUF is missing does start-llamacpp.sh fetch it, and only then is the
      // long provisioning budget the right one.
      const provisioning = await getLlamaCppProvisioningStatus(alias).catch(() => null);
      budgetMs = provisioning?.modelAvailable ? getLlamaCppWakeTimeoutMs() : spec.startupTimeoutMs;
      deadline = Date.now() + budgetMs;
    }
    await sleep(POLL_INTERVAL_MS);
  }

  throw new Error(
    `Timed out after ${Math.round((budgetMs ?? 0) / 1000)}s waiting for llama.cpp (${alias}) to become ready`,
  );
}

async function waitForOllamaReady(): Promise<void> {
  const deadline = Date.now() + Number(process.env.OLLAMA_STARTUP_TIMEOUT_MS || DEFAULT_OLLAMA_STARTUP_TIMEOUT_MS);

  while (Date.now() < deadline) {
    if (await isOllamaReachable()) {
      return;
    }
    await sleep(POLL_INTERVAL_MS);
  }

  throw new Error("Timed out waiting for Ollama to become ready");
}

function clearIdleTimer(provider: LocalAiProvider) {
  const state = runtimeStates[provider];
  if (state.idleTimer) {
    clearTimeout(state.idleTimer);
    state.idleTimer = null;
  }
}

function scheduleIdleStop(provider: LocalAiProvider, delayMs?: number) {
  const standbyMs = getLocalAiIdleTimeoutMs();
  if (standbyMs <= 0) return;

  const state = runtimeStates[provider];
  const soonMs = delayMs ?? (Date.now() < state.makeRoomUntil ? MAKE_ROOM_STANDBY_MS : standbyMs);
  const idleTimeoutMs = Math.min(standbyMs, soonMs);
  clearIdleTimer(provider);
  state.idleTimer = setTimeout(() => {
    // A start in flight re-arms this when it settles (ensureLocalAiReady), a
    // counted use when it ends (endLocalAiUse): never stop under either (TASK-3660).
    if (state.activeRequests > 0 || state.startPromise) {
      return;
    }
    void stopLocalAiProvider(provider).catch((err) => {
      console.warn(
        `[local-ai-runtime] Failed to stop ${provider} after idle timeout:`,
        err instanceof Error ? err.message : err,
      );
    });
  }, idleTimeoutMs);
  state.idleTimer.unref?.();
}

/** Count a use; answers the epoch it is counted in, for {@link renewLocalAiUse} and {@link endLocalAiUse}. */
export function beginLocalAiUse(provider: LocalAiProvider): number {
  const state = runtimeStates[provider];
  clearIdleTimer(provider);
  state.activeRequests += 1;
  state.lastUsedAt = Date.now();
  return state.useEpoch;
}

/**
 * A use a stop took out of the count while it waited (TASK-3660) is counted
 * again before it is served; answers the epoch the use is counted in now.
 */
export function renewLocalAiUse(provider: LocalAiProvider, epoch: number): number {
  return epoch === runtimeStates[provider].useEpoch ? epoch : beginLocalAiUse(provider);
}

export function endLocalAiUse(provider: LocalAiProvider, epoch?: number) {
  const state = runtimeStates[provider];
  // Begun before a stop zeroed the count: taking it off again would take
  // another use's (TASK-3660). The idle stop is still armed when none is counted.
  if (epoch !== undefined && epoch !== state.useEpoch) {
    if (state.activeRequests === 0) scheduleIdleStop(provider);
    return;
  }
  state.activeRequests = Math.max(0, state.activeRequests - 1);
  state.lastUsedAt = Date.now();
  if (state.activeRequests === 0) {
    scheduleIdleStop(provider);
  }
}

/**
 * Arm the idle stop for a runtime that is already up — the one case the
 * request path never sees.
 *
 * The timer lives in this process. The embedder is a system unit, so it
 * outlives a web-server restart (every update restarts the web server) and
 * comes back into a process that has never heard of it: no request, no timer,
 * 2 GB resident until the next search happens to arm one. Called at boot for
 * the system-unit runtimes. Returns whether a timer was armed.
 */
export async function armIdleStopIfRunning(provider: LocalAiProvider): Promise<boolean> {
  const state = runtimeStates[provider];
  if (state.activeRequests > 0 || state.idleTimer) return false;
  if (!(await PROVIDERS[provider].isUp())) return false;
  scheduleIdleStop(provider);
  return true;
}

// systemctl argv, verbatim, matching the Cmnd_Specs in config/clawbox-sudoers.
// sudoers matches the argument list EXACTLY, so these are literals and the unit
// carries its `.service` suffix — `ollama` and `ollama.service` are different
// strings to sudo even though they are the same unit to systemd.
const OLLAMA_ENABLE_NOW_ARGV = ["/usr/bin/systemctl", "enable", "--now", "ollama.service"];
const OLLAMA_START_ARGV = ["/usr/bin/systemctl", "start", "ollama.service"];
const OLLAMA_STOP_ARGV = ["/usr/bin/systemctl", "stop", "ollama.service"];
const EMBED_START_ARGV = ["/usr/bin/systemctl", "start", "clawbox-embed.service"];
const EMBED_STOP_ARGV = ["/usr/bin/systemctl", "stop", "clawbox-embed.service"];

/**
 * Run a systemctl verb on a system unit, through sudo first.
 *
 * The web server runs as `clawbox`, which does not own a system unit. The
 * unprivileged `systemctl start ollama` this used to issue therefore failed with
 * "Interactive authentication required" on any box whose sudoers is the shipped
 * one — which is how a device ended up with Local AI switched on in Settings and
 * ollama.service dead underneath it. Keep the unprivileged call as the fallback:
 * it is the one that works in dev shells and on boxes with a permissive polkit.
 */
async function systemctlUnit(argv: string[]): Promise<void> {
  try {
    await execFile("/usr/bin/sudo", ["-n", ...argv], { timeout: 60_000 });
    return;
  } catch (sudoErr) {
    try {
      await execFile(argv[0], argv.slice(1), { timeout: 60_000 });
    } catch {
      throw sudoErr instanceof Error ? sudoErr : new Error("systemctl call failed");
    }
  }
}

/**
 * Bring ollama.service up and, when asked, make that survive a reboot.
 *
 * `persist` is for the deliberate "turn Local AI on" action: enabling the unit
 * is what stops the choice from evaporating at the next boot. The on-demand wake
 * path leaves the unit's enabled-state alone, because Settings → Local Models
 * owns that switch and a wake must not silently undo an owner who turned it off.
 */
export async function startOllamaService(options: { persist?: boolean } = {}): Promise<void> {
  const persist = options.persist === true;
  if (!persist && (await isOllamaReachable())) {
    return;
  }

  try {
    await systemctlUnit(persist ? OLLAMA_ENABLE_NOW_ARGV : OLLAMA_START_ARGV);
  } catch (err) {
    if (!(await isOllamaReachable())) {
      throw new Error(err instanceof Error ? err.message : "Failed to start Ollama");
    }
  }

  await waitForOllamaReady();
}

async function startOllamaIfNeeded(): Promise<void> {
  await startOllamaService();
}

/** How long a wake waits for another stream to end before restarting a server too small for its window. */
const TOO_SMALL_WAIT_MS = 180_000;

/** How long a retired llama-server may take to stop answering before the start goes ahead anyway. */
const RETIRE_SETTLE_MS = 5_000;

/**
 * Put a running llama-server whose window is not the one the active runtime
 * launches back to standby, so the start that follows brings it up sized for
 * that runtime (getLlamaCppServerContextSize).
 *
 * The window follows the runtime — Hermes refuses one under its 64k floor —
 * and neither the runtime switch nor the edition swap restarts the web server
 * llama-server is a child of. So a server started under OpenClaw keeps its 32k
 * window when the box moves to Hermes, which then refuses every turn on it;
 * and one started under Hermes keeps 64k when the box moves back, holding
 * memory OpenClaw never uses. Every wake passes through here, so this is where
 * either is caught.
 *
 * Left alone when this cannot be decided or would cost a request: a window the
 * server does not report, a runtime answered only by default (the edition lock
 * mid-rewrite, an unreadable store — not proof of which runtime runs), and a
 * server bigger than needed that another request is still streaming from (a
 * counted use still waiting for this wake is not one; the next wake repairs
 * it). One too small waits for that stream to end instead, and fails the
 * wake if it has not ended by then (TASK-3660 P7); a chat call that needs no
 * more than the server serves uses it meanwhile (llamaCppServesChat). The
 * stop is followed until the old server has stopped answering, so the start
 * does not find it still up and take it for the new one.
 */
async function retireMisfitLlamaCpp(alias: string): Promise<void> {
  const streaming = () => runtimeStates.llamacpp.activeRequests > runtimeStates.llamacpp.waking;
  const { active: harness, defaulted } = await getActiveHarnessSource();
  if (defaulted) return;
  const spec = getLlamaCppLaunchSpec(alias, harness);
  let served = await queryLlamaCppServedContext(spec.baseUrl);
  if (served === null || served === spec.contextWindow) return;
  const until = Date.now() + TOO_SMALL_WAIT_MS;
  // From here a chat call joins this wake rather than use the server as it is (llamaCppServesChat): one
  // that took the server just before streams now, and is waited for as any other stream is.
  llamaCppRetiring = true;
  while (streaming()) {
    llamaCppRetiring = false;
    // A server too BIG for the window is left to the next wake. One too SMALL
    // cannot serve this request — a coding run that raised the window
    // (TASK-3660 P7) would run on the chat's 32k — so the wake waits for the
    // other stream to end (never cutting it), then restarts the server.
    if (served > spec.contextWindow) return;
    while (streaming() && Date.now() < until) await sleep(250);
    // Still streaming: the wake fails rather than hand this request a window below its own.
    if (streaming()) throw new Error(`llama.cpp is still answering another request at a ${served}-token window, below the ${spec.contextWindow} this one needs. Try again in a moment.`);
    served = await queryLlamaCppServedContext(spec.baseUrl);
    if (served === null || served === spec.contextWindow) return;
    llamaCppRetiring = true;
  }
  console.log(
    `[local-ai] llama.cpp serves a ${served}-token window and ${harness} runs it at ${spec.contextWindow}; restarting it`,
  );
  try {
    await stopLlamaCppServer();
    const deadline = Date.now() + RETIRE_SETTLE_MS;
    while (Date.now() < deadline && (await queryLlamaCppServedContext(spec.baseUrl)) !== null) {
      await sleep(250);
    }
  } finally {
    // Stopped: a chat call finds no server to use as it is, and joins the start.
    llamaCppRetiring = false;
  }
}

/** Set while a wake stops a running llama-server to restart it at another window (retireMisfitLlamaCpp). */
let llamaCppRetiring = false;

/**
 * Does the running llama-server already serve a CHAT call's own window — the
 * box's, never a coding run's raise (TASK-3660 round 6)? Then that call uses it
 * as it is, rather than wait on (or fail with) a resize a local coding run needs.
 * No while a wake is restarting it, or when it cannot be told.
 */
async function llamaCppServesChat(): Promise<boolean> {
  if (llamaCppRetiring) return false;
  const { active: harness, defaulted } = await getActiveHarnessSource();
  if (defaulted) return false;
  const spec = getLlamaCppLaunchSpec(await getConfiguredLlamaCppAlias(), harness);
  const served = await queryLlamaCppServedContext(spec.baseUrl);
  return served !== null && served >= getLlamaCppServerContextSize(harness, { raised: false }) && !llamaCppRetiring;
}

async function startLlamaCppAndWait(): Promise<void> {
  const alias = await getConfiguredLlamaCppAlias();
  await retireMisfitLlamaCpp(alias);
  // Pass the alias explicitly: reaching this function means a caller asked
  // for the local runtime, so the launcher must not re-derive whether it is
  // "configured" from a config file that belongs to another harness.
  const status = await startLlamaCppServer(alias);
  if (status === "skipped-disabled") {
    throw new Error("Local AI is turned off on this device. Enable Gemma 4 in Settings to use it.");
  }
  if (status === "skipped-not-configured") {
    // Defensive: with an explicit alias the launcher should never report
    // this. Failing here beats polling for a server nobody started.
    throw new Error(`llama.cpp did not start for ${alias} (no local model configured)`);
  }
  await waitForLlamaCppReady(alias);
}

async function memAvailableMb(): Promise<number | null> {
  try {
    const meminfo = await fs.readFile("/proc/meminfo", "utf-8");
    const m = /^MemAvailable:\s+(\d+)\s+kB/m.exec(meminfo);
    return m ? Math.floor(Number(m[1]) / 1024) : null;
  } catch {
    return null;
  }
}

/** Has the unit gone to `failed` — i.e. is polling for readiness pointless? */
async function unitHasFailed(unit: string): Promise<boolean> {
  try {
    // Read-only and unprivileged; exit 0 means "failed".
    await execFile("/usr/bin/systemctl", ["is-failed", "--quiet", unit], { timeout: 10_000 });
    return true;
  } catch {
    return false;
  }
}

async function lastLogLine(logPath: string): Promise<string> {
  try {
    const raw = await fs.readFile(logPath, "utf-8");
    const lines = raw.split("\n").map((l) => l.trim()).filter(Boolean);
    return lines.at(-1) ?? "";
  } catch {
    return "";
  }
}

async function waitForEmbedReady(spec: EmbedLaunchSpec): Promise<void> {
  let budgetMs: number | null = null;
  let deadline = Infinity;
  let polls = 0;

  while (Date.now() < deadline) {
    if (await isEmbedHealthy(spec.healthUrl)) return;
    if (budgetMs === null) {
      // GGUF on disk → a wake (4 s measured); missing → the start script is
      // downloading 640 MB and only the provisioning budget is honest.
      const provisioning = await getEmbedProvisioningStatus(spec).catch(() => null);
      budgetMs = provisioning?.modelAvailable ? getLlamaCppWakeTimeoutMs() : spec.startupTimeoutMs;
      deadline = Date.now() + budgetMs;
    }
    polls += 1;
    // A unit that died (missing binary, bad flag) would otherwise be polled
    // for the whole budget. The reason is the last line of its log.
    if (polls % 5 === 0 && (await unitHasFailed(EMBED_UNIT))) {
      const reason = await lastLogLine(spec.logPath);
      throw new Error(`The memory embedder stopped while starting${reason ? `: ${reason}` : ""}`);
    }
    await sleep(POLL_INTERVAL_MS);
  }

  throw new Error(
    `Timed out after ${Math.round((budgetMs ?? 0) / 1000)}s waiting for the memory embedder to become ready`,
  );
}

/**
 * Wake clawbox-embed.service, or confirm it is already answering.
 *
 * `start`, never `enable`: the unit has no boot preference to keep. The
 * memory check comes before the start because the unit's own cgroup cap only
 * protects the box from the EMBEDDER — it cannot stop a wake from squeezing
 * the gateway or a running build; see DEFAULT_EMBED_WAKE_MIN_AVAILABLE_MB.
 */
const EMBED_MODEL_RESTART_COOLDOWN_MS = 60_000;
let lastEmbedModelRestartAt = 0;

/**
 * Does the running embedder serve a DIFFERENT CATALOG MODEL than the one the
 * box is set to? Only that is a reason to restart it (TASK-2411).
 *
 * The default slot's alias comes from .env, which the web server read when IT
 * started and the unit reads when IT starts: an owner's edit in between makes
 * the two names differ for the same model, and treating that as a mismatch
 * would restart the embedder under every request. So with the default slot
 * picked, only a server answering as another catalog model (the 4B the owner
 * just switched away from) is restarted; with another model picked, anything
 * but that model's id is. A server that does not say is taken at its word.
 */
export function embedServesOtherModel(
  served: string | null,
  spec: Pick<EmbedLaunchSpec, "alias" | "modelId">,
): boolean {
  if (served === null || served === spec.alias) return false;
  if (spec.modelId === DEFAULT_LOCAL_EMBEDDING_MODEL_ID) {
    return isLocalEmbeddingModelId(served) && served !== DEFAULT_LOCAL_EMBEDDING_MODEL_ID;
  }
  return served !== spec.modelId;
}

/** For the tests. */
export function resetEmbedModelRestartCooldownForTests(): void {
  lastEmbedModelRestartAt = 0;
}

async function startEmbedIfNeeded(): Promise<void> {
  const spec = await getActiveEmbedLaunchSpec();
  if (await isEmbedHealthy(spec.healthUrl)) {
    // Up, but is it the model this box is set to? A server still holding the
    // model the owner just switched away from (TASK-2411) must not embed one
    // more passage: vectors from two models in one index answer nothing. It is
    // stopped and woken again, and the start script loads the model the box is
    // set to now. A server that does not say (an older build) is taken at its
    // word, rather than restarted on every request.
    const served = await embedServedAlias(spec.baseUrl);
    if (!embedServesOtherModel(served, spec)) return;
    // Once per minute at most: a unit that comes back as the same other model
    // (a config it cannot read, a hand edit) must not be restarted under every
    // request — the restart is a repair, not a loop.
    const now = Date.now();
    if (now - lastEmbedModelRestartAt < EMBED_MODEL_RESTART_COOLDOWN_MS) return;
    lastEmbedModelRestartAt = now;
    console.warn(`[local-ai] the memory embedder runs ${served} but this box is set to ${spec.alias}; restarting it`);
    await stopEmbed();
  }

  const minMb = getEmbedWakeMinAvailableMb();
  if (minMb > 0) {
    const available = await memAvailableMb();
    if (available !== null && available < minMb) {
      throw new Error(
        `Not enough free memory to wake the memory embedder (${available} MB available, ${minMb} MB needed)`,
      );
    }
  }

  try {
    await systemctlUnit(EMBED_START_ARGV);
  } catch (err) {
    if (!(await isEmbedHealthy(spec.healthUrl))) {
      throw new Error(err instanceof Error ? err.message : "Failed to start the memory embedder");
    }
  }

  await waitForEmbedReady(spec);
}

async function stopEmbed(): Promise<void> {
  try {
    // `stop`, never `disable`: there is nothing to disable, and this is the
    // idle-standby path.
    await systemctlUnit(EMBED_STOP_ARGV);
    return;
  } catch {
    // Same shape as stopOllama's fallback: select on the executable AND the
    // one flag only the embedder carries, so the Gemma instance of the same
    // binary — and any process merely mentioning it — is never a match.
    await terminateByArgv(
      (argv) => isLlamaServerExecutable(argv[0]) && isEmbeddingServerArgv(argv),
      isLlamaServerExecutable,
    );
  }
}

async function stopOllama(): Promise<void> {
  try {
    // `stop`, never `disable`: this is also the idle-standby path, and a
    // standby that quietly un-enabled the unit would mean the model never came
    // back after a reboot.
    await systemctlUnit(OLLAMA_STOP_ARGV);
    return;
  } catch {
    // Was `pgrep -f "ollama serve"`, then SIGTERM to every hit. `-f` matches
    // the pattern anywhere in a process's full argv, and on this device a chat
    // turn runs as `hermes chat -q <the user's message>` — so a message
    // containing the words "ollama serve" put that text in a live process's
    // argv and this fallback terminated the turn. Same defect as the browser's
    // pkill, reachable from the local-AI stop endpoint and from the idle-stop
    // timer firing mid-turn.
    //
    // Select on the executable instead: argv[0] must BE ollama, and `serve`
    // must be its subcommand. That is both safe and more precise than the
    // substring match it replaces.
    await terminateByArgv(
      (argv) => isOllamaExecutable(argv[0]) && argv[1] === "serve",
      isOllamaExecutable,
    );
  }
}

/**
 * One row per runtime: how to bring it up, take it down, tell whether it is
 * up, and where it is reached. Every lifecycle function below reads this table
 * rather than branching on the provider name, so a fourth runtime is a row
 * here and nothing else.
 */
interface ProviderOps {
  start(): Promise<void>;
  stop(): Promise<void>;
  isUp(): Promise<boolean>;
  proxyBaseUrl(): string;
  upstreamBaseUrl(): string;
}

const PROVIDERS: Record<LocalAiProvider, ProviderOps> = {
  llamacpp: {
    start: startLlamaCppAndWait,
    stop: stopLlamaCppServer,
    isUp: isLlamaCppUp,
    proxyBaseUrl: getLlamaCppProxyBaseUrl,
    upstreamBaseUrl: getLlamaCppBaseUrl,
  },
  ollama: {
    start: startOllamaIfNeeded,
    stop: stopOllama,
    isUp: isOllamaReachable,
    proxyBaseUrl: () => `${getLocalAiProxyRootUrl()}/setup-api/local-ai/ollama`,
    upstreamBaseUrl: getOllamaBaseUrl,
  },
  embed: {
    start: startEmbedIfNeeded,
    stop: stopEmbed,
    isUp: () => isEmbedHealthy(),
    proxyBaseUrl: getEmbedProxyBaseUrl,
    upstreamBaseUrl: getEmbedBaseUrl,
  },
};

/**
 * Make a local provider actually runnable, for the enable path.
 *
 * Registering a model with Hermes while its runtime is down produces a device
 * that reports "configured" and 502s on the first message, so the enable path
 * waits for readiness before it writes any provider config.
 *
 * llama.cpp and the embedder are only woken when their weights are already on
 * disk. Otherwise the launcher would DOWNLOAD a GGUF inside this request — a
 * 20-minute budget the caller is an HTTP handler for. In that case the proxy
 * provisions it on first use, exactly as it does today.
 */
export async function activateLocalAiProvider(provider: LocalAiProvider): Promise<void> {
  if (provider === "ollama") {
    await startOllamaService({ persist: true });
    return;
  }
  if (provider === "embed") {
    const provisioning = await getEmbedProvisioningStatus().catch(() => null);
    if (!provisioning?.modelAvailable) return;
    await ensureLocalAiReady("embed");
    return;
  }
  const alias = await getConfiguredLlamaCppAlias();
  const provisioning = await getLlamaCppProvisioningStatus(alias).catch(() => null);
  if (!provisioning?.modelAvailable) return;
  await ensureLocalAiReady("llamacpp");
}

export async function ensureLocalAiReady(provider: LocalAiProvider, { counted = false, coding = false }: { counted?: boolean; coding?: boolean } = {}): Promise<void> {
  if (!counted) return readyLocalAi(provider);
  // The caller's use is already counted (the proxy, TASK-3660) and waits here,
  // streaming nothing yet: so from before the first await to every exit, or a
  // wake beside it takes it for a stream (retireMisfitLlamaCpp).
  const state = runtimeStates[provider];
  state.waking += 1;
  try {
    // A chat call (not a local coding run's, `coding`) while a coding run holds the window raised: a server
    // already serving the chat's own window is used as it is (round 6). Its stream then counts, so a resize
    // still waits for it to end.
    if (provider === "llamacpp" && !coding && getLlamaCppRaisedWindow() > 0 && await llamaCppServesChat()) return;
    await readyLocalAi(provider);
  } finally {
    state.waking -= 1;
  }
}

async function readyLocalAi(provider: LocalAiProvider): Promise<void> {
  // An external AI engine holds the Local AI slot (TASK-2376): the on-device
  // runtimes are not started by any caller — the proxy, the Ollama pull and
  // delete routes, an activation. The memory embedder is not one of them.
  if (provider !== "embed" && await externalEngineSelected()) {
    throw new Error("An external AI engine is selected as Local AI, so the on-device model is not started. Remove the engine in Settings → AI → AI on this box first.");
  }
  clearIdleTimer(provider);

  const state = runtimeStates[provider];
  if (state.startPromise) {
    await state.startPromise;
    return;
  }

  const startPromise = PROVIDERS[provider].start();
  state.startPromise = startPromise;

  try {
    await startPromise;
  } finally {
    // Clear on BOTH paths. A failed attempt that stayed parked here made every
    // later request join a doomed wait, so the failure outlived its cause.
    if (state.startPromise === startPromise) {
      state.startPromise = null;
    }
    // Re-arm the idle-stop timer for callers that don't go through
    // begin/endLocalAiUse (the ollama pull/delete routes only call
    // ensureLocalAiReady). Without this, a pull/delete leaves a big model
    // resident forever on the 8GB Jetson. When activeRequests > 0 an
    // in-flight proxy request owns the lifecycle, so we leave it alone —
    // beginLocalAiUse will have cleared this timer anyway.
    if (state.activeRequests === 0) {
      scheduleIdleStop(provider);
    }
  }
}

export async function stopLocalAiProvider(provider: LocalAiProvider): Promise<void> {
  const state = runtimeStates[provider];
  clearIdleTimer(provider);
  state.activeRequests = 0;
  state.useEpoch += 1;
  await PROVIDERS[provider].stop();
}

/** How soon the on-device chat model stands by after its last request while a cloud model needs the room. */
export const MAKE_ROOM_STANDBY_MS = 30_000;
/** How long that lasts: the standby's own length, so a turn that wakes the model again is covered too. */
const MAKE_ROOM_WINDOW_MS = 10 * 60_000;

/**
 * A cloud model is about to need the memory the on-device chat model holds
 * (TASK-3583). On an 8 GB box a loaded Gemma holds ~2 GB, and OpenClaw refuses
 * a Claude or Codex CLI session under 1 GiB free; a coding run's CLI needs the
 * room too. The idle standby's own stop, brought forward: `delayMs` after the
 * model's last request ends — now, when none is running — and for the next ten
 * minutes MAKE_ROOM_STANDBY_MS after each one, instead of after the standby, so
 * a turn that wakes the model again (its reply after a tool, a run's finish
 * notice) lets go of it soon too. A request in flight is never cut. Nothing to
 * do when llama.cpp is not running.
 */
export async function standByLocalChatModelSoon(delayMs = MAKE_ROOM_STANDBY_MS): Promise<boolean> {
  const state = runtimeStates.llamacpp;
  if (state.activeRequests === 0 && !state.startPromise && !(await PROVIDERS.llamacpp.isUp().catch(() => false))) return false;
  state.makeRoomUntil = Date.now() + MAKE_ROOM_WINDOW_MS;
  if (state.activeRequests === 0 && !state.startPromise) scheduleIdleStop("llamacpp", Math.max(0, delayMs));
  return true;
}

/**
 * The chat is back on the on-device model (TASK-3614): the window
 * {@link standByLocalChatModelSoon} opened ends, so the model keeps the
 * ordinary standby again — a soon stop already armed included — instead of
 * unloading after every idle gap of MAKE_ROOM_STANDBY_MS. Answers whether a
 * window was open.
 */
export function endMakeRoomWindow(): boolean {
  const state = runtimeStates.llamacpp;
  if (Date.now() >= state.makeRoomUntil) return false;
  state.makeRoomUntil = 0;
  if (state.idleTimer) scheduleIdleStop("llamacpp");
  console.log("[local-ai-runtime] the chat is back on the local model: its make-room window ended");
  return true;
}

/** Is the Ollama server answering right now? */
export async function isOllamaRunning(): Promise<boolean> {
  return isOllamaReachable();
}

/**
 * While an external AI engine holds the Local AI slot (TASK-2376), the
 * on-device CHAT runtimes stay down — including an Ollama that systemd started
 * at boot (install.sh enables the unit) or that an update's post step brought
 * back, neither of which goes through ClawBox. `stop`, never `disable`, as in
 * the idle standby: Remove, or the next boot without an engine, has it back.
 * A no-op on a box with no engine (the appliance default). The memory
 * embedder is not a chat runtime and is never touched.
 */
export async function standDownChatRuntimesForExternalEngine(): Promise<{ ollama: boolean; llamacpp: boolean }> {
  const stopped = { ollama: false, llamacpp: false };
  if (!(await externalEngineSelected())) return stopped;
  if (await isOllamaReachable()) {
    await stopLocalAiProvider("ollama");
    stopped.ollama = true;
  }
  if (await PROVIDERS.llamacpp.isUp()) {
    await stopLocalAiProvider("llamacpp");
    stopped.llamacpp = true;
  }
  return stopped;
}

/** The boot check and every 5 minutes after (an update can start Ollama again minutes after boot). */
export const EXTERNAL_ENGINE_STAND_DOWN_MS = 5 * 60_000;

export function getLocalAiRuntimeSnapshot(provider: LocalAiProvider) {
  const state = runtimeStates[provider];
  return {
    activeRequests: state.activeRequests,
    idleTimeoutMs: getLocalAiIdleTimeoutMs(),
    lastUsedAt: state.lastUsedAt,
    proxyBaseUrl: PROVIDERS[provider].proxyBaseUrl(),
    upstreamBaseUrl: PROVIDERS[provider].upstreamBaseUrl(),
  };
}
