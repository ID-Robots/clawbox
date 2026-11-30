import crypto from "crypto";
import fs from "fs";
import path from "./runtime-path";
import { get, resolveConfigRoot } from "./config-store";
import { lookup as dnsLookup } from "dns/promises";
import {
  EXTERNAL_ENGINE_LIMITS,
  EXTERNAL_ENGINE_PROVIDER,
  EXTERNAL_ENGINE_STORE_KEY,
  refusedEngineHost,
  externalEngineDisplayName,
  externalEngineModelRef,
  normalizeExternalBaseUrl,
  type ExternalEngineErrorCode,
  type ExternalEngineSettings,
} from "./external-engine-shared";

/**
 * The external AI engine (TASK-2376), server half: the record in the config
 * store, the API key's own file, and the `/models` probe that validates an
 * endpoint before anything is written. See external-engine-shared.ts for what
 * an external engine is; external-engine-ops.ts writes it into the harness.
 */

/** What the box was doing for Local AI before the engine was selected — restored on removal. */
export interface PreviousLocalAiState {
  /** The config-store keys exactly as they were; `null` = the key was absent. */
  store: Record<(typeof LOCAL_AI_STORE_KEYS)[number], unknown>;
  /**
   * OpenClaw: the chat primary before the save, and the fallback entries the
   * save took out (the on-device ones). Removal puts exactly those back, so a
   * fallback the owner changed in between stays as they left it.
   */
  openclaw?: { primary: string | null; removedFallbacks: string[] };
  /** Hermes: the selection, and whether the on-device model was registered there. */
  hermes?: { provider: string | null; model: string | null; localRegistered: boolean };
  /** Whether Ollama was running when the engine was first saved: Remove starts it again. */
  ollamaRunning?: boolean;
}

export interface ExternalEngineRecord extends ExternalEngineSettings {
  /** The provider id written into the harness — always `clawext`. */
  providerId: string;
  /** The harness the engine was applied to at the last save. */
  harness: "openclaw" | "hermes";
  savedAt: string;
  previous: PreviousLocalAiState;
}

export const LOCAL_AI_STORE_KEYS = [
  "local_ai_configured",
  "local_ai_provider",
  "local_ai_model",
  "local_ai_configured_at",
  "local_ai_was_default",
] as const;

/** What a key file holds when the engine needs no key: sent as `Bearer none`, which a keyless server ignores. */
export const NO_KEY_PLACEHOLDER = "none";

function keyPath(): string {
  return path.join(resolveConfigRoot(), "data", ".external-engine-key");
}

/** The stored API key, or null when none is on file. Never logged, never answered. */
export function readExternalEngineKey(): string | null {
  try {
    const key = fs.readFileSync(keyPath(), "utf-8").trim();
    return key ? key : null;
  } catch {
    return null;
  }
}

/**
 * When the key file was last written (ms since the epoch), or null when there
 * is none. A save writes the key just BEFORE it stamps the record's `savedAt`,
 * so a key written after the record it sits beside is not that record's — the
 * Cluster view withholds it then (TASK-2670).
 */
export function readExternalEngineKeyWrittenAt(): number | null {
  try {
    return fs.statSync(keyPath()).mtimeMs;
  } catch {
    return null;
  }
}

/**
 * Write the key 0600, atomically (temp + rename), so a crash never leaves half a key.
 * `writtenAt` puts back the time an earlier write had: a save that rolls back
 * restores the previous key as it was, still older than its record.
 */
export function writeExternalEngineKey(key: string, writtenAt?: number | null): void {
  const target = keyPath();
  fs.mkdirSync(path.dirname(target), { recursive: true });
  // Unique per write, so two writers never share a temp file.
  const tmp = `${target}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmp, key, { mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    if (typeof writtenAt === "number" && Number.isFinite(writtenAt)) {
      const at = new Date(writtenAt);
      try {
        fs.utimesSync(tmp, at, at);
      } catch {
        // The key still goes back: a key whose old time could not be restored
        // is newer than its record, which the Cluster view withholds (fails closed).
      }
    }
    fs.renameSync(tmp, target);
  } catch (err) {
    // No temp file left behind holding a key.
    try {
      fs.unlinkSync(tmp);
    } catch {
      // never written, or already renamed
    }
    throw err;
  }
}

export function deleteExternalEngineKey(): void {
  try {
    fs.unlinkSync(keyPath());
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
  }
}

function isPositiveInt(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v > 0;
}

/** The record from a store snapshot, or null when it is absent or not one ClawBox wrote. */
export function externalEngineFromState(state: Record<string, unknown> | null | undefined): ExternalEngineRecord | null {
  const raw = state?.[EXTERNAL_ENGINE_STORE_KEY];
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Partial<ExternalEngineRecord>;
  const baseUrl = normalizeExternalBaseUrl(r.baseUrl);
  if (!baseUrl || typeof r.modelId !== "string" || !r.modelId) return null;
  if (!isPositiveInt(r.contextWindow) || !isPositiveInt(r.maxTokens)) return null;
  const previous = r.previous && typeof r.previous === "object" ? r.previous as PreviousLocalAiState : { store: {} as PreviousLocalAiState["store"] };
  return {
    baseUrl,
    modelId: r.modelId,
    contextWindow: r.contextWindow,
    maxTokens: r.maxTokens,
    imageInput: r.imageInput === true,
    // Absent on a record saved before TASK-2497: off, as those engines ran.
    reasoning: r.reasoning === true,
    providerId: EXTERNAL_ENGINE_PROVIDER,
    harness: r.harness === "hermes" ? "hermes" : "openclaw",
    savedAt: typeof r.savedAt === "string" ? r.savedAt : "",
    previous: { ...previous, store: previous.store ?? ({} as PreviousLocalAiState["store"]) },
  };
}

/** Is an engine selected in this store snapshot? The rule every start gate applies. */
export function externalEngineSelectedIn(state: Record<string, unknown> | null | undefined): boolean {
  return externalEngineFromState(state) !== null;
}

/** The selected engine, or null. A store that cannot be read is "none selected" — the appliance default. */
export async function readExternalEngine(): Promise<ExternalEngineRecord | null> {
  try {
    return externalEngineFromState({ [EXTERNAL_ENGINE_STORE_KEY]: await get(EXTERNAL_ENGINE_STORE_KEY) });
  } catch {
    return null;
  }
}

/** Is an external engine the box's Local AI right now? The gate every llama.cpp / Ollama start asks. */
export async function externalEngineSelected(): Promise<boolean> {
  return (await readExternalEngine()) !== null;
}

/**
 * The engine as the status surfaces report it (setup/status, local-models,
 * llamacpp/status, the agent's `local_ai_status`): which model answers and
 * where. Null when none is selected. Never the key.
 */
export function externalEngineSummary(record: ExternalEngineRecord | null) {
  if (!record) return null;
  return {
    selected: true as const,
    providerId: record.providerId,
    modelRef: externalEngineModelRef(record.modelId),
    model: record.modelId,
    displayName: externalEngineDisplayName(record.modelId),
    baseUrl: record.baseUrl,
    contextWindow: record.contextWindow,
    maxTokens: record.maxTokens,
    imageInput: record.imageInput,
    reasoning: record.reasoning,
    harness: record.harness,
  };
}

/** The answer GET gives: everything but the key, and the key only as "one is on file". */
export function externalEngineView(record: ExternalEngineRecord | null) {
  if (!record) return { configured: false as const };
  const key = readExternalEngineKey();
  return {
    configured: true as const,
    providerId: record.providerId,
    modelRef: externalEngineModelRef(record.modelId),
    displayName: externalEngineDisplayName(record.modelId),
    baseUrl: record.baseUrl,
    modelId: record.modelId,
    contextWindow: record.contextWindow,
    maxTokens: record.maxTokens,
    imageInput: record.imageInput,
    reasoning: record.reasoning,
    apiKeySet: key !== null && key !== NO_KEY_PLACEHOLDER,
    harness: record.harness,
    savedAt: record.savedAt,
  };
}

/**
 * The reasoning contract of a reasoning engine's model entry (TASK-2497), as
 * OpenClaw documents it for a custom `openai-completions` route
 * (docs/tools/thinking.md "Custom OpenAI-compatible endpoints",
 * docs/gateway/config-tools/custom-providers.md, at 2026.10.9): `reasoning:
 * true` makes the gateway send `reasoning_effort` for an enabled level, the
 * ladder below is what the endpoint accepts (low / medium / high pass through
 * as they are), and Off is mapped to `none` — without the mapping Off omits the
 * field and the server's own default (often "think") stays in effect.
 * gateway-pre-start.sh writes the same block; keep the two in step.
 */
export const EXTERNAL_ENGINE_REASONING_COMPAT = {
  supportedReasoningEfforts: ["none", "low", "medium", "high"],
  reasoningEffortMap: { off: "none" },
} as const;

/** The OpenClaw provider block (`models.providers.clawext`). */
export function openclawExternalProviderDefinition(settings: ExternalEngineSettings, apiKey: string | null) {
  return {
    baseUrl: settings.baseUrl,
    api: "openai-completions",
    apiKey: apiKey || NO_KEY_PLACEHOLDER,
    models: [
      {
        id: settings.modelId,
        name: externalEngineDisplayName(settings.modelId),
        reasoning: settings.reasoning === true,
        input: settings.imageInput ? ["text", "image"] : ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: settings.contextWindow,
        maxTokens: settings.maxTokens,
        ...(settings.reasoning === true
          ? {
            compat: {
              supportedReasoningEfforts: [...EXTERNAL_ENGINE_REASONING_COMPAT.supportedReasoningEfforts],
              reasoningEffortMap: { ...EXTERNAL_ENGINE_REASONING_COMPAT.reasoningEffortMap },
            },
          }
          : {}),
      },
    ],
  };
}

// ── The /models probe ───────────────────────────────────────────────────────

export const PROBE_TIMEOUT_MS = 8_000;
/** The most of a `/models` answer that is read; a large vLLM or router list is a few hundred KB. */
export const PROBE_MAX_BODY_BYTES = 2 * 1024 * 1024;
/** The most model ids a probe answers with. */
export const PROBE_MAX_MODELS = 50;

export type ProbeResult =
  | { ok: true; models: string[]; latencyMs: number }
  | { ok: false; code: ExternalEngineErrorCode; error: string; status?: number; models?: string[] };

function networkCode(err: unknown): string {
  const e = err as { name?: string; code?: string; cause?: { code?: string; name?: string } };
  return e?.cause?.code || e?.code || e?.cause?.name || e?.name || "";
}

function modelIdsOf(payload: unknown): string[] | null {
  if (!payload || typeof payload !== "object") return null;
  const p = payload as { data?: unknown; models?: unknown };
  const list = Array.isArray(p.data) ? p.data : Array.isArray(p.models) ? p.models : null;
  if (!list) return null;
  const ids: string[] = [];
  for (const entry of list) {
    const id = typeof entry === "string"
      ? entry
      : entry && typeof entry === "object"
        ? ((entry as { id?: unknown; model?: unknown; name?: unknown }).id
          ?? (entry as { model?: unknown }).model
          ?? (entry as { name?: unknown }).name)
        : null;
    // Only an id that could be one: bounded and printable. Nothing else of the
    // engine's answer is ever passed on.
    const clean = typeof id === "string" ? id.trim() : "";
    if (clean && clean.length <= EXTERNAL_ENGINE_LIMITS.modelIdMax && !/[\u0000-\u001f\u007f]/.test(clean)) ids.push(clean);
  }
  return ids;
}

/** The body as text, or null once it passes `maxBytes` (the read is cancelled there). */
export async function readCapped(res: Response, maxBytes: number): Promise<string | null> {
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await res.body?.cancel().catch(() => {});
    return null;
  }
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf-8");
}

type LookupFn = (hostname: string) => Promise<{ address: string }[]>;
const defaultLookup: LookupFn = (hostname) => dnsLookup(hostname, { all: true, verbatim: true });

/**
 * The refusal for a base URL whose HOST is an address an engine can never be
 * — the literal (`refusedEngineHost`), or what a name resolves to, so a DNS
 * name pointing at a metadata service is refused like its address. A name
 * that does not resolve is left to the request, which then fails as
 * `unreachable`.
 */
async function hostRefusal(baseUrl: string, lookupImpl: LookupFn): Promise<string | null> {
  let hostname: string;
  try {
    hostname = new URL(baseUrl).hostname;
  } catch {
    return "not a valid address";
  }
  const literal = refusedEngineHost(hostname);
  if (literal) return literal;
  if (/^\[.*\]$/.test(hostname) || /^[\d.]+$/.test(hostname)) return null;
  const addresses = await lookupImpl(hostname).catch(() => []);
  for (const { address } of addresses) {
    const why = refusedEngineHost(address.includes(":") ? `[${address}]` : address);
    if (why) return why;
  }
  return null;
}

/**
 * `GET {base}/models`, bounded, with the key as a bearer when there is one.
 *
 * Redirects are NOT followed: a 3xx to another host would carry the bearer
 * along, and the endpoint the owner typed is the one that gets written.
 * Errors name the endpoint and the status, never the key.
 */
export async function probeExternalEngine(options: {
  baseUrl: string;
  apiKey: string | null;
  modelId: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  lookupImpl?: LookupFn;
  /**
   * The caller's own deadline. Once it has fired no request is started (a name
   * lookup that outlived it ends in `unreachable`), and one under way is cut.
   */
  signal?: AbortSignal;
}): Promise<ProbeResult> {
  const doFetch = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? PROBE_TIMEOUT_MS;
  const refused = await hostRefusal(options.baseUrl, options.lookupImpl ?? defaultLookup);
  if (refused) {
    return {
      ok: false,
      code: "address_refused",
      error: `That address is ${refused}, which is never an AI engine.`,
    };
  }
  if (options.signal?.aborted) {
    return { ok: false, code: "unreachable", error: `The engine at ${options.baseUrl} was not asked: the caller's deadline passed.` };
  }
  const url = `${options.baseUrl}/models`;
  const headers: Record<string, string> = { Accept: "application/json" };
  if (options.apiKey && options.apiKey !== NO_KEY_PLACEHOLDER) headers.Authorization = `Bearer ${options.apiKey}`;
  const started = Date.now();
  const deadline = AbortSignal.timeout(timeoutMs);
  let res: Response;
  try {
    res = await doFetch(url, {
      method: "GET",
      headers,
      redirect: "manual",
      cache: "no-store",
      signal: options.signal ? AbortSignal.any([options.signal, deadline]) : deadline,
    });
  } catch (err) {
    const code = networkCode(err);
    const timedOut = code === "TimeoutError" || code === "AbortError" || code === "UND_ERR_CONNECT_TIMEOUT";
    return {
      ok: false,
      code: "unreachable",
      error: timedOut
        ? `The engine at ${options.baseUrl} did not answer within ${Math.round(timeoutMs / 1000)} s.`
        : `Could not reach ${options.baseUrl}${code ? ` (${code})` : ""}. Check the address and that the engine is running and reachable from this box.`,
    };
  }
  // A refusal's body is never read: let it go, so the connection does not stay
  // busy with a body nobody wants (a probe that polls would pile them up).
  if (!res.ok) await res.body?.cancel().catch(() => {});
  if (res.status === 401 || res.status === 403) {
    return {
      ok: false,
      code: "unauthorized",
      status: res.status,
      error: `The engine refused the API key (HTTP ${res.status}). Check the key, or leave it empty if the engine needs none.`,
    };
  }
  if (res.status >= 300 && res.status < 400) {
    return {
      ok: false,
      code: "bad_response",
      status: res.status,
      error: `The engine answered with a redirect (HTTP ${res.status}). Enter the address it redirects to.`,
    };
  }
  if (!res.ok) {
    return {
      ok: false,
      code: "bad_response",
      status: res.status,
      error: res.status === 404
        ? `No model list at ${url} (HTTP 404). The base URL of an OpenAI-compatible server usually ends in /v1.`
        : `The engine answered HTTP ${res.status} to GET /models.`,
    };
  }
  let payload: unknown;
  try {
    const text = await readCapped(res, PROBE_MAX_BODY_BYTES);
    if (text === null) {
      return {
        ok: false,
        code: "bad_response",
        status: res.status,
        error: `The engine's /models answer is larger than ${PROBE_MAX_BODY_BYTES / (1024 * 1024)} MB, so it was not read.`,
      };
    }
    payload = JSON.parse(text);
  } catch {
    return { ok: false, code: "bad_response", status: res.status, error: `The engine's /models answer is not JSON — is ${options.baseUrl} an OpenAI-compatible API?` };
  }
  const models = modelIdsOf(payload);
  if (!models) {
    return { ok: false, code: "bad_response", status: res.status, error: "The engine's /models answer has no model list (expected {\"data\": [{\"id\": …}]})." };
  }
  if (!models.includes(options.modelId)) {
    return {
      ok: false,
      code: "model_not_listed",
      status: res.status,
      models: models.slice(0, PROBE_MAX_MODELS),
      error: models.length
        ? `The engine does not list "${options.modelId}". It lists: ${models.slice(0, 8).join(", ")}${models.length > 8 ? ", …" : ""}.`
        : `The engine lists no models, so "${options.modelId}" cannot be used.`,
    };
  }
  return { ok: true, models: models.slice(0, PROBE_MAX_MODELS), latencyMs: Date.now() - started };
}

// ── The key check (TASK-2827) ───────────────────────────────────────────────

/**
 * Does the engine take the key? A model list proves nothing about it on an
 * engine that lists its models without one (llama.cpp's server does), so Test
 * also sends one `POST {base}/chat/completions` with a one-token cap once the
 * list has passed. A 401 or 403 is the key refused, answered like the list's
 * own refusal; any other answer, a timeout or a network error leaves the
 * verdict to the list (null). Same address rules, no redirects, the key only
 * as a bearer, and nothing of the answer is read.
 */
export async function probeExternalEngineKey(options: {
  baseUrl: string;
  apiKey: string | null;
  modelId: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  lookupImpl?: LookupFn;
}): Promise<Extract<ProbeResult, { ok: false }> | null> {
  const doFetch = options.fetchImpl ?? fetch;
  // One deadline for the name lookup and the request: a lookup that stalls
  // must not hold Test past it, and nothing is sent once it has passed.
  const deadline = AbortSignal.timeout(options.timeoutMs ?? PROBE_TIMEOUT_MS);
  const expired = new Promise<"expired">((resolve) => deadline.addEventListener("abort", () => resolve("expired"), { once: true }));
  const refused = await Promise.race([hostRefusal(options.baseUrl, options.lookupImpl ?? defaultLookup), expired]);
  if (refused || deadline.aborted) return null;
  const headers: Record<string, string> = { Accept: "application/json", "Content-Type": "application/json" };
  if (options.apiKey && options.apiKey !== NO_KEY_PLACEHOLDER) headers.Authorization = `Bearer ${options.apiKey}`;
  let res: Response;
  try {
    res = await doFetch(`${options.baseUrl}/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify({ model: options.modelId, messages: [{ role: "user", content: "Hi" }], max_tokens: 1, stream: false }),
      redirect: "manual",
      cache: "no-store",
      signal: deadline,
    });
  } catch {
    return null;
  }
  await res.body?.cancel().catch(() => {});
  if (res.status !== 401 && res.status !== 403) return null;
  return {
    ok: false,
    code: "unauthorized",
    status: res.status,
    error: `The engine lists its models but refused the API key for a chat request (HTTP ${res.status}). Check the key, or leave it empty if the engine needs none.`,
  };
}

// ── The reasoning probe (TASK-2497) ─────────────────────────────────────────

/** A tiny completion: the reasoning answer arrives first, so a small cap still shows it. */
export const REASONING_PROBE_MAX_TOKENS = 64;
export const REASONING_PROBE_TIMEOUT_MS = 20_000;
/** A 64-token answer is a few KB; anything larger is not read. */
const REASONING_PROBE_MAX_BODY_BYTES = 256 * 1024;

/**
 * Does the engine reason? One `POST {base}/chat/completions` with
 * `reasoning_effort: "low"` and a 64-token cap, asked only by Test (never by
 * Save), so Settings can SUGGEST the reasoning switch — it never turns it on.
 *
 * `true` when the answer carries `reasoning_content` (or `reasoning`, the
 * spelling some servers use) with text in it; `false` when the engine answered
 * without one, or refused the field (a 4xx: such a server could not take the
 * effort OpenClaw would send). `null` when it could not be told — a timeout, a
 * network error, a 5xx, a 408 or 429 (busy, not a refusal), a body that is
 * not a completion — so a slow cluster is never read as "does not reason". Same address rules, no redirects, the key
 * only as a bearer, and nothing of the engine's text is passed on.
 */
export async function probeExternalEngineReasoning(options: {
  baseUrl: string;
  apiKey: string | null;
  modelId: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  lookupImpl?: LookupFn;
}): Promise<boolean | null> {
  const doFetch = options.fetchImpl ?? fetch;
  if (await hostRefusal(options.baseUrl, options.lookupImpl ?? defaultLookup)) return null;
  const headers: Record<string, string> = { Accept: "application/json", "Content-Type": "application/json" };
  if (options.apiKey && options.apiKey !== NO_KEY_PLACEHOLDER) headers.Authorization = `Bearer ${options.apiKey}`;
  let res: Response;
  try {
    res = await doFetch(`${options.baseUrl}/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: options.modelId,
        messages: [{ role: "user", content: "What is 2 + 3? Answer with the number only." }],
        max_tokens: REASONING_PROBE_MAX_TOKENS,
        reasoning_effort: "low",
        stream: false,
      }),
      redirect: "manual",
      cache: "no-store",
      signal: AbortSignal.timeout(options.timeoutMs ?? REASONING_PROBE_TIMEOUT_MS),
    });
  } catch {
    return null;
  }
  if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) {
    await res.body?.cancel().catch(() => {});
    return false;
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    return null;
  }
  try {
    const text = await readCapped(res, REASONING_PROBE_MAX_BODY_BYTES);
    if (text === null) return null;
    const payload = JSON.parse(text) as { choices?: Array<{ message?: Record<string, unknown> }> };
    const message = Array.isArray(payload?.choices) ? payload.choices[0]?.message : undefined;
    if (!message || typeof message !== "object") return null;
    const thought = message.reasoning_content ?? message.reasoning;
    return typeof thought === "string" && thought.trim() !== "";
  } catch {
    return null;
  }
}
