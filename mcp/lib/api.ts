// HTTP to the device's own /setup-api/*.
//
// Three things every call gets that the previous helper did not:
//   1. A timeout. An unbounded fetch against a stalled Next.js route hung the
//      whole stdio server, and the agent saw nothing at all.
//   2. redirect:"manual". /setup-api/* is session-gated by src/proxy.ts;
//      without a valid bearer every call 307s to /login, and following it
//      returned the login HTML which JSON.parse then blamed on the tool.
//   3. Per-route error rules, so a 502 becomes an instruction instead of a
//      status code the model has to guess about.

import { readFileSync } from "fs";
import { join } from "path";
import { ApiError, type ErrorRule, matchRule, ToolError } from "./errors";

export const API_BASE = process.env.CLAWBOX_API_BASE || "http://127.0.0.1:80";
export const CLAWBOX_ROOT = process.env.CLAWBOX_ROOT || "/home/clawbox/clawbox";

// A coding run's server is handed the PATH of the run's own token
// (src/lib/mcp-token.ts) and reads that file only: never data/.mcp-token, the
// assistant's, nor a CLAWBOX_MCP_TOKEN in an environment it inherited.
const RUN_TOKEN_FILE = (process.env.CLAWBOX_MCP_TOKEN_FILE || "").trim();
const TOKEN_FILE = RUN_TOKEN_FILE || join(CLAWBOX_ROOT, "data", ".mcp-token");
const MIN_TOKEN_LEN = 16;
const DEFAULT_TIMEOUT_MS = 8_000;

export type TokenSource = "env" | "file" | "none";

let cached: { token: string; source: TokenSource } | null = null;

/**
 * The per-install bearer /setup-api/* accepts in lieu of a session cookie.
 *
 * The env var is what scripts/gateway-pre-start.sh injects on OpenClaw. The
 * FILE fallback is what lets a Hermes provisioning entry carry no secret in
 * ~/.hermes/config.yaml at all — and it means token rotation is not a
 * config-sync problem. Only successful reads are cached, so a token written
 * after the MCP started is still picked up.
 */
export function apiToken(): { token: string; source: TokenSource } {
  if (cached) return cached;
  const fromEnv = RUN_TOKEN_FILE ? "" : (process.env.CLAWBOX_MCP_TOKEN || "").trim();
  if (fromEnv.length >= MIN_TOKEN_LEN) {
    cached = { token: fromEnv, source: "env" };
    return cached;
  }
  try {
    const raw = readFileSync(TOKEN_FILE, "utf-8").trim();
    if (raw.length >= MIN_TOKEN_LEN) {
      cached = { token: raw, source: "file" };
      return cached;
    }
  } catch {
    // No token file — report it through clawbox_health rather than throwing
    // here, so a token-free device still lists its tools.
  }
  return { token: "", source: "none" };
}

/**
 * Read the bearer into the cache and take it OUT of this process's environment.
 *
 * Called once, first thing in the server's `main()`, before any probe or tool
 * can spawn a child: `bash` (mcp/lib/jobs.ts) and `spawnArgv` hand every child
 * `{ ...process.env }`, so a `printenv CLAWBOX_MCP_TOKEN` — from a page the
 * agent was told to summarise, say — used to yield the device bearer the
 * middleware admits on every /setup-api/* route. The cache keeps this process
 * working; the file fallback stays for the `clawbox` CLI a shell may invoke.
 * Deleted even when the value was too short to cache: a value this process
 * will not use is still one a child should not see.
 *
 * Hygiene, not a boundary. `delete process.env.X` does not rewrite the
 * exec-time block the kernel keeps, so /proc/<this pid>/environ still holds
 * the value for any same-uid child as long as the registration in
 * openclaw.json passes the token in `env`; the real removal is registering
 * the server without it and letting this file fallback carry the bearer.
 */
export function primeApiToken(): { token: string; source: TokenSource } {
  const resolved = apiToken();
  delete process.env.CLAWBOX_MCP_TOKEN;
  return resolved;
}

export function authHeader(): string | null {
  const { token } = apiToken();
  return token ? `Bearer ${token}` : null;
}

export interface ApiOptions {
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  body?: Record<string, unknown>;
  query?: Record<string, string | number | boolean | undefined>;
  timeoutMs?: number;
  /** Per-route failure → instruction mappings. */
  rules?: ErrorRule[];
  /**
   * What to tell the model when the call ABORTS on `timeoutMs`.
   *
   * `rules` cannot cover this: `matchRule` is only ever consulted against an
   * HTTP response, and a client-side abort never produces one. The generic
   * answer is "Retry once", which is right for a read and actively harmful for
   * a call that started something long — the work is still going, and a retry
   * starts a second one.
   *
   * `mcp/tools/email.ts` catches the same class by hand around `email_send`,
   * under a comment making the same argument. This is that idea as an option,
   * so the next route does not have to wrap its own call to say it.
   */
  onTimeout?: { message: string; next: string };
  /** The same for an answer that could not be read, or a connection that broke before one came: the call may have done its work. */
  onUnreadable?: { message: string; next: string };
}

function buildUrl(path: string, query?: ApiOptions["query"]): string {
  if (!query) return `${API_BASE}${path}`;
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined) continue;
    params.set(k, String(v));
  }
  const qs = params.toString();
  return qs ? `${API_BASE}${path}?${qs}` : `${API_BASE}${path}`;
}

/** Call /setup-api/*. Throws a ToolError the register() wrapper can render. */
export async function api<T = unknown>(path: string, options: ApiOptions = {}): Promise<T> {
  const { body } = options;
  const headers: Record<string, string> = { accept: "application/json" };
  if (body) headers["content-type"] = "application/json";
  const res = await send(path, headers, body ? JSON.stringify(body) : undefined, options);
  try {
    return (await res.json()) as T;
  } catch {
    throw new ToolError(
      "ENDPOINT_DOWN",
      options.onUnreadable?.message ?? "The ClawBox service returned a response this tool could not read.",
      options.onUnreadable?.next ?? "Call clawbox_health, then retry once.",
    );
  }
}

export interface ApiBytesOptions extends Omit<ApiOptions, "body" | "method"> {
  /** Refuse (TOO_LARGE) rather than read past this many bytes. */
  maxBytes: number;
  /** What to call the bytes in the TOO_LARGE refusal ("That picture"). */
  what?: string;
}

/**
 * GET bytes from /setup-api/* (a picture: the canvas snapshot, a file the
 * Files or chat media route serves), with api()'s bearer, timeout, redirect
 * and error rules, read under `maxBytes` so a large file is refused instead of
 * held in memory.
 */
export async function apiBytes(
  path: string,
  options: ApiBytesOptions,
): Promise<{ bytes: Buffer; contentType: string; headers: Headers }> {
  const res = await send(path, { accept: "*/*" }, undefined, { ...options, method: "GET" });
  const tooLarge = () =>
    new ToolError("TOO_LARGE", `${options.what ?? "That file"} is too large (over ${options.maxBytes} bytes).`, "Use a smaller one.");
  const declared = Number.parseInt(res.headers.get("content-length") ?? "", 10);
  if (Number.isFinite(declared) && declared > options.maxBytes) {
    await res.body?.cancel().catch(() => { /* nothing to free */ });
    throw tooLarge();
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  if (res.body) {
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > options.maxBytes) {
        await reader.cancel().catch(() => { /* nothing to free */ });
        throw tooLarge();
      }
      chunks.push(value);
    }
  }
  return {
    bytes: Buffer.concat(chunks),
    contentType: (res.headers.get("content-type") ?? "").split(";", 1)[0].trim().toLowerCase(),
    headers: res.headers,
  };
}

/** POST raw bytes (a picture) to /setup-api/* and read its JSON answer. */
export async function apiUpload<T = unknown>(
  path: string,
  bytes: Uint8Array,
  contentType: string,
  options: Omit<ApiOptions, "body" | "method"> = {},
): Promise<T> {
  const res = await send(
    path,
    { accept: "application/json", "content-type": contentType },
    new Uint8Array(bytes),
    { ...options, method: "POST" },
  );
  try {
    return (await res.json()) as T;
  } catch {
    throw new ToolError(
      "ENDPOINT_DOWN",
      "The ClawBox service returned a response this tool could not read.",
      "Call clawbox_health, then retry once.",
    );
  }
}

/** The request every helper above makes, with the bearer, the timeout, and the redirect and error rules. */
async function send(
  path: string,
  headers: Record<string, string>,
  // An ArrayBuffer-backed copy: what a fetch body takes under the DOM lib too.
  payload: string | Uint8Array<ArrayBuffer> | undefined,
  options: Omit<ApiOptions, "body">,
): Promise<Response> {
  const { method = "GET", query, timeoutMs = DEFAULT_TIMEOUT_MS, rules, onTimeout, onUnreadable } = options;
  const auth = authHeader();
  if (auth) headers.authorization = auth;

  let res: Response;
  try {
    res = await fetch(buildUrl(path, query), {
      method,
      headers,
      redirect: "manual",
      ...(payload !== undefined ? { body: payload } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    // Field debugging only, and only on stderr — the harness log, never the
    // model's context. The agent still gets the scrubbed envelope below.
    if (process.env.CLAWBOX_MCP_DEBUG === "1") console.error("[clawbox-mcp] api failure:", path, err);
    if (err instanceof Error && /abort|timeout/i.test(err.message)) {
      throw new ToolError(
        "TIMEOUT",
        onTimeout?.message ?? "The ClawBox service did not answer in time.",
        onTimeout?.next ?? "Retry once. If it times out again, call clawbox_health and tell the user.",
      );
    }
    throw new ToolError(
      "ENDPOINT_DOWN",
      onUnreadable?.message ?? "The ClawBox service is not answering.",
      onUnreadable?.next ?? "Call clawbox_health to see what is down, then tell the user.",
    );
  }

  // A redirect is one of the app's two gates, and WHICH one matters:
  //   -> /login   the bearer was missing or stale        → AUTH_FAILED
  //   -> anything else (in practice /setup): this build has no such route, so
  //      the request fell through to the setup-completion redirect
  //                                                      → NOT_SUPPORTED_HERE
  // Treating every 3xx as AUTH_FAILED made a MISSING route report "the token was
  // rejected" while clawbox_health, in the same session, reported the same token
  // present and two other bearer-authenticated checks passing. A small model has
  // no way out of that: it re-reads the token and retries forever. Observed live
  // on a Hermes box whose build predates /setup-api/hermes/skills/*.
  if (res.status >= 300 && res.status < 400) {
    const location = res.headers.get("location") || "";
    if (!location || /(^|\/)login(\/|\?|#|$)/.test(location)) {
      throw new ToolError(
        "AUTH_FAILED",
        "The ClawBox API token was rejected.",
        "Call clawbox_health; the device may have restarted since this session began.",
      );
    }
    throw new ToolError(
      "NOT_SUPPORTED_HERE",
      "This ClawBox does not have that feature: its software version does not provide it, or setup was never finished.",
      "Do not retry and do not call this tool again this session. Call device_status, then tell the user which version the device is on.",
    );
  }

  if (!res.ok) {
    const raw = await res.text().catch(() => "");
    const apiErr = new ApiError(res.status, raw);
    const mapped = matchRule(apiErr, rules);
    throw mapped ?? apiErr;
  }
  return res;
}

export function apiGet<T = unknown>(
  path: string,
  options: Omit<ApiOptions, "method" | "body"> = {},
): Promise<T> {
  return api<T>(path, { ...options, method: "GET" });
}

export function apiPost<T = unknown>(
  path: string,
  body: Record<string, unknown>,
  options: Omit<ApiOptions, "method" | "body"> = {},
): Promise<T> {
  return api<T>(path, { ...options, method: "POST", body });
}

/**
 * A read that must never fail the caller — used by the fan-out in
 * device_status, where one dead leg reports "unknown" instead of taking the
 * whole answer down.
 */
export async function apiTry<T>(path: string, options: ApiOptions = {}): Promise<T | null> {
  try {
    return await api<T>(path, options);
  } catch {
    return null;
  }
}
