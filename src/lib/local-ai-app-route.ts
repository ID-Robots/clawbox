/**
 * `/setup-api/local-ai/apps/v1/*` — the box's local model, OpenAI-style, for
 * the apps on the box (TASK-3509). Each app presents its OWN key
 * (src/lib/local-ai-app-keys.ts); the route counts its use under that app and
 * refuses a revoked one.
 *
 *   OPTIONS *                 204, CORS: a web app runs in a sandboxed frame
 *                             (Origin: null) and its Authorization header
 *                             makes every call preflighted.
 *   GET     models            an OpenAI list holding the engine's one model.
 *   POST    chat/completions  forwarded to the engine, streamed back as is.
 *   anything else             404.
 *
 * LOCAL MODELS ONLY: the one engine `resolveLocalEngine()` names, and only
 * when it is llama.cpp or Ollama on this device — reached through the Local AI
 * proxy, which wakes the runtime and holds its lease. The owner's External
 * engine (`clawext`) can be a remote server with a key the owner stored, so it
 * is refused, as is any model name that is not the local one (a cloud model,
 * ClawBox AI). There is no other address in this module.
 *
 * THE SHARED TOKEN stays server-side: the engine is asked with
 * `engine.authorization`, never with the app's Authorization header, and the
 * app's key opens this route and nothing else.
 *
 * Middleware lets the prefix through without a session (LOOPBACK_PROXY_PREFIXES
 * in src/proxy.ts), on the LAN and the tunnel alike: the key IS the check.
 *
 * SERVER ONLY. Nothing here logs a key.
 */

import { resolveLocalEngine } from "@/lib/local-engine";
import { MAX_REWRITABLE_BODY_BYTES } from "@/lib/local-ai-thinking";
import { recordAppUsage, verifyAppKey } from "@/lib/local-ai-app-keys";

/** On every answer: any origin may read it (no cookie is involved), and nothing caches it. */
const ANSWER_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Cache-Control": "no-store",
};

const PREFLIGHT_HEADERS: Record<string, string> = {
  ...ANSWER_HEADERS,
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  // Named: a wildcard does not cover Authorization.
  "Access-Control-Allow-Headers": "Authorization, Content-Type",
  "Access-Control-Max-Age": "600",
};

/** A JSON answer that never reads past this is the most a usage count is looked for in. */
const USAGE_SCAN_MAX_CHARS = 4 * 1024 * 1024;

type ErrorType = "invalid_request_error" | "server_error";

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...ANSWER_HEADERS },
  });
}

/** OpenAI's error shape, which every OpenAI client reads. */
function openAiError(status: number, type: ErrorType, code: string, message: string): Response {
  return json(status, { error: { message, type, code } });
}

function bearerOf(headers: Headers): string | null {
  const auth = headers.get("authorization");
  const bearer = auth ? /^Bearer\s+(.+)$/i.exec(auth)?.[1]?.trim() : undefined;
  return bearer || null;
}

function declaredOverCap(request: Request, maxBytes: number): boolean {
  const declared = Number(request.headers.get("content-length") || "");
  return Number.isFinite(declared) && declared > maxBytes;
}

/** The body as text, or null once it runs past `maxBytes`. */
async function readBoundedBody(request: Request, maxBytes: number): Promise<string | null> {
  const reader = request.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks, total).toString("utf-8");
}

interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
}

/** The `usage` of a chat completion (or of one streamed chunk), when it carries one. */
function usageOf(parsed: unknown): TokenUsage | null {
  const usage = parsed && typeof parsed === "object" ? (parsed as { usage?: unknown }).usage : undefined;
  if (!usage || typeof usage !== "object") return null;
  const { prompt_tokens: prompt, completion_tokens: completion } = usage as Record<string, unknown>;
  const ok = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
  if (!ok(prompt) && !ok(completion)) return null;
  return { promptTokens: ok(prompt) ? prompt : 0, completionTokens: ok(completion) ? completion : 0 };
}

/**
 * The engine's answer, passed on byte for byte, read on the way for its token
 * counts: the last `usage` an event stream carries, or the `usage` of a whole
 * JSON answer. The counts are written before the stream ends, so a client that
 * has read the answer finds them counted.
 */
function countingStream(
  body: ReadableStream<Uint8Array>,
  eventStream: boolean,
  onUsage: (usage: TokenUsage) => Promise<void>,
): ReadableStream<Uint8Array> {
  const decoder = new TextDecoder();
  let pending = "";
  let tooLong = false;
  let usage: TokenUsage | null = null;
  const scanLine = (line: string) => {
    const text = line.trim();
    if (!text.startsWith("data:")) return;
    const payload = text.slice(5).trim();
    if (!payload.includes('"usage"')) return;
    try {
      usage = usageOf(JSON.parse(payload)) ?? usage;
    } catch {
      // Not JSON: nothing to count in it.
    }
  };
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        controller.enqueue(chunk);
        if (tooLong) return;
        pending += decoder.decode(chunk, { stream: true });
        if (eventStream) {
          const lines = pending.split("\n");
          pending = lines.pop() ?? "";
          for (const line of lines) scanLine(line);
          // One line longer than any usage chunk: not worth holding.
          if (pending.length > USAGE_SCAN_MAX_CHARS) pending = "";
        } else if (pending.length > USAGE_SCAN_MAX_CHARS) {
          tooLong = true;
          pending = "";
        }
      },
      async flush() {
        if (!tooLong) {
          pending += decoder.decode();
          if (eventStream) {
            scanLine(pending);
          } else {
            try {
              usage = usageOf(JSON.parse(pending));
            } catch {
              // Not a JSON answer: nothing to count.
            }
          }
        }
        if (usage) await onUsage(usage).catch(() => undefined);
      },
    }),
  );
}

function isLocalModelName(model: unknown, engine: { model: string; modelRef: string }): boolean {
  if (model === undefined || model === null || model === "") return true;
  return model === "local" || model === engine.model || model === engine.modelRef;
}

function warn(app: string, what: string, err: unknown): void {
  console.warn(`[local-ai-apps] ${app}: ${what}: ${err instanceof Error ? err.message : String(err)}`);
}

/** Every method of `/setup-api/local-ai/apps/v1/<path>`. */
export async function handleAppAiRequest(
  request: Request,
  pathSegments: string[],
  options: { fetchImpl?: typeof fetch } = {},
): Promise<Response> {
  const method = request.method.toUpperCase();
  if (method === "OPTIONS") return new Response(null, { status: 204, headers: PREFLIGHT_HEADERS });

  const route = pathSegments.join("/");
  const models = method === "GET" && route === "models";
  const chat = method === "POST" && route === "chat/completions";
  if (!models && !chat) {
    return openAiError(404, "invalid_request_error", "not_found", "Not found. This address answers GET /models and POST /chat/completions.");
  }

  // 1. The app's own key.
  const bearer = bearerOf(request.headers);
  if (!bearer) {
    return openAiError(401, "invalid_request_error", "missing_api_key", "An app key is required: Authorization: Bearer <CLAWBOX_AI_KEY>.");
  }
  const verdict = await verifyAppKey(bearer);
  if (!verdict.ok) {
    if (verdict.reason === "unavailable") {
      return openAiError(503, "server_error", "keys_unavailable", "The box could not read its app keys. Try again in a moment.");
    }
    if (verdict.reason === "revoked") {
      return openAiError(401, "invalid_request_error", "revoked_api_key", "This app's key was revoked by the box's owner.");
    }
    return openAiError(401, "invalid_request_error", "invalid_api_key", "The app key is not known to this box.");
  }
  const app = verdict.record.app;

  // 2. A model on this device, and only that.
  const engine = await resolveLocalEngine().catch(() => null);
  if (!engine) {
    return openAiError(503, "server_error", "local_ai_off", "Local AI is off on this box. The owner can switch it on in Settings → AI → AI on this box.");
  }
  if (engine.kind === "clawext") {
    return openAiError(503, "server_error", "not_local", "The box's Local AI is an external engine, which apps cannot use. Only a model on this device answers here.");
  }

  if (models) {
    return json(200, {
      object: "list",
      data: [{ id: engine.model, object: "model", created: 0, owned_by: engine.kind }],
    });
  }

  // 3. The request: a JSON object naming the local model, or none.
  if (declaredOverCap(request, MAX_REWRITABLE_BODY_BYTES)) {
    return openAiError(413, "invalid_request_error", "body_too_large", "The request is too large for the box's local model.");
  }
  const raw = await readBoundedBody(request, MAX_REWRITABLE_BODY_BYTES);
  if (raw === null) {
    return openAiError(413, "invalid_request_error", "body_too_large", "The request is too large for the box's local model.");
  }
  let body: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
    body = parsed as Record<string, unknown>;
  } catch {
    return openAiError(400, "invalid_request_error", "invalid_body", "The request body must be a JSON object.");
  }
  if (!isLocalModelName(body.model, engine)) {
    return openAiError(400, "invalid_request_error", "model_not_local", `Only the box's local model answers here: leave "model" out, or use "local" or "${engine.model}".`);
  }
  body.model = engine.model;
  if (body.stream === true) {
    // The engine's count arrives in a last chunk only when asked for (Ollama
    // sends none otherwise); whatever else the app set there stays.
    const asked = body.stream_options && typeof body.stream_options === "object" && !Array.isArray(body.stream_options) ? body.stream_options : {};
    body.stream_options = { ...asked, include_usage: true };
  }

  // 4. Forward. Counted as it goes out, whatever the engine then answers.
  await recordAppUsage(app, { requests: 1 }).catch((err) => warn(app, "the request was not counted", err));
  let upstream: Response;
  try {
    upstream = await (options.fetchImpl ?? fetch)(engine.chatUrl, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: engine.authorization },
      body: JSON.stringify(body),
      cache: "no-store",
      // Never followed: a redirect would resend the app's text to wherever it points.
      redirect: "manual",
      signal: request.signal,
    });
  } catch (err) {
    if (request.signal.aborted) return openAiError(499, "invalid_request_error", "cancelled", "The request was cancelled.");
    warn(app, `the ${engine.kind} engine did not answer`, err);
    return openAiError(502, "server_error", "engine_unreachable", "The box's local model did not answer. Check Settings → AI → AI on this box.");
  }
  if (upstream.status >= 300 && upstream.status < 400) {
    await upstream.body?.cancel().catch(() => undefined);
    return openAiError(502, "server_error", "engine_redirect", "The box's local model answered with a redirect.");
  }

  const contentType = upstream.headers.get("content-type") ?? "application/json";
  const headers = { "content-type": contentType, ...ANSWER_HEADERS };
  if (!upstream.ok || !upstream.body) {
    return new Response(upstream.body, { status: upstream.status, headers });
  }
  const counted = countingStream(upstream.body, contentType.includes("text/event-stream"), (usage) =>
    recordAppUsage(app, usage).catch((err) => warn(app, "the tokens were not counted", err)),
  );
  return new Response(counted, { status: upstream.status, headers });
}
