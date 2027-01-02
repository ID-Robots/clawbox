import { NextResponse } from "next/server";
import { bodyIsCut, uncutBody } from "@/lib/cut-body";
import { getLlamaCppBaseUrl } from "@/lib/llamacpp";
import { verifyLocalAiBearer } from "@/lib/local-ai-token";
import { LOCAL_CODING_HEADER } from "@/lib/local-ai-proxy-url";
import { externalEngineSelected } from "@/lib/external-engine";
import {
  beginLocalAiUse,
  endLocalAiUse,
  ensureLocalAiReady,
  getOllamaBaseUrl,
  renewLocalAiUse,
  type LocalAiProvider,
} from "@/lib/local-ai-runtime";
import {
  applyOllamaThinkingToChatBody,
  applyThinkingToChatBody,
  chatBodyModelId,
  isChatCompletionsPath,
  MAX_REWRITABLE_BODY_BYTES,
} from "@/lib/local-ai-thinking";
import { ollamaModelCanThink } from "@/lib/ollama-capabilities";
import { getEmbedBaseUrl, getEmbedBatch, getEmbedRootUrl } from "@/lib/embed-server";
import { isEmbeddingsPath, rewriteEmbeddingsBody } from "@/lib/embed-query-instruction";
import { EMBED_FIT_MARGIN, createLlamaServerFitTransport, fitEmbeddingInputs } from "@/lib/embed-input-fit";

/** True when Content-Length already says the body is too big to buffer. */
function declaredOverCap(request: Request, maxBytes: number): boolean {
  const declared = Number(request.headers.get("content-length") || "");
  return Number.isFinite(declared) && declared > maxBytes;
}

/**
 * Read a request body, giving up past `maxBytes` rather than holding an
 * unbounded buffer on a device that has ~3.7 GB free with the model loaded.
 * Returns null when the cap is exceeded mid-stream — at which point the body
 * has been partly consumed and can no longer be forwarded either.
 *
 * Callers check `declaredOverCap` first, so a body that announces its size gets
 * streamed through untouched instead of reaching here at all.
 */
async function readBoundedBody(request: Request, maxBytes: number): Promise<string | null> {
  const reader = request.body?.getReader();
  if (!reader) return "";

  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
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
  // A loopback POST usually arrives whole; skip the concat copy when it did.
  // `total` is already known, so the multi-chunk path doesn't re-walk either.
  if (chunks.length === 1) return Buffer.from(chunks[0]).toString("utf-8");
  return Buffer.concat(chunks, total).toString("utf-8");
}

function upstreamBaseUrl(provider: LocalAiProvider): string {
  switch (provider) {
    case "llamacpp":
      return getLlamaCppBaseUrl();
    case "embed":
      return getEmbedBaseUrl();
    default:
      return getOllamaBaseUrl();
  }
}

function buildUpstreamUrl(provider: LocalAiProvider, pathSegments: string[], search: string): string {
  const suffix = pathSegments.map((segment) => encodeURIComponent(segment)).join("/");
  return `${upstreamBaseUrl(provider).replace(/\/+$/, "")}/${suffix}${search}`;
}

function forwardHeaders(request: Request): Headers {
  const headers = new Headers(request.headers);
  headers.delete("host");
  headers.delete("connection");
  headers.delete("content-length");
  headers.delete("transfer-encoding");
  // The Bearer is the ClawBox↔openclaw service token (verified above by
  // verifyLocalAiBearer). Don't forward it to llama.cpp / Ollama —
  // those backends shouldn't see our internal token, and a user-
  // configured `llama-server --api-key` would 401 it back to us.
  headers.delete("authorization");
  return headers;
}

function trackResponseBody(body: ReadableStream<Uint8Array> | null, provider: LocalAiProvider, use: number) {
  let finished = false;

  const finish = () => {
    if (finished) return;
    finished = true;
    endLocalAiUse(provider, use);
  };

  if (!body) {
    finish();
    return null;
  }

  const reader = body.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          finish();
          controller.close();
          return;
        }
        controller.enqueue(value);
      } catch (err) {
        finish();
        controller.error(err);
      }
    },
    async cancel(reason) {
      finish();
      await reader.cancel(reason).catch(() => {});
    },
  });
}

/**
 * Translate a buffered chat-completions body for whichever backend will serve
 * it. Both translations are in src/lib/local-ai-thinking.ts; this is only the
 * part that has to reach the network.
 */
async function rewriteChatBody(provider: LocalAiProvider, raw: string): Promise<string> {
  if (provider === "llamacpp") return applyThinkingToChatBody(raw);
  // No field, nothing to decide — and, more importantly, no reason to spend a
  // round trip on the capability probe. Most turns take this branch.
  if (!raw.includes('"reasoning_effort"')) return raw;
  // Cached per model, so a warm conversation pays for the probe once a minute
  // at most; a failed probe answers null and the body is forwarded verbatim.
  const canThink = await ollamaModelCanThink(chatBodyModelId(raw));
  return applyOllamaThinkingToChatBody(raw, canThink);
}

/**
 * An embeddings body for the memory embedder: restore the qwen3 query
 * instruction OpenClaw's ollama adapter used to add (and its openai-compatible
 * adapter does not), then trim any input that would not fit the server's
 * batch. Both are in their own modules; this is only the part that touches the
 * request. The tokenizer round trips share the request's abort signal so a
 * client that has given up does not keep them going, with a timeout of their
 * own for a server that has stopped answering.
 */
async function rewriteEmbeddingsRequestBody(raw: string, signal: AbortSignal): Promise<string> {
  const prefixed = rewriteEmbeddingsBody(raw);
  const transport = createLlamaServerFitTransport(
    getEmbedRootUrl(),
    AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
  );
  const { body } = await fitEmbeddingInputs(prefixed, getEmbedBatch() - EMBED_FIT_MARGIN, transport);
  return body;
}

export async function proxyLocalAiRequest(
  request: Request,
  provider: LocalAiProvider,
  pathSegments: string[],
): Promise<Response> {
  if (pathSegments.length === 0) {
    return NextResponse.json({ error: "Missing local AI proxy path" }, { status: 400 });
  }

  // Service-to-service auth: openclaw is the only intended caller. proxy.ts
  // exempts /setup-api/local-ai/<provider>/ so openclaw (which has no session
  // cookie) can reach this route; the bearer check enforces auth here instead.
  if (!verifyLocalAiBearer(request.headers.get("authorization"))) {
    return NextResponse.json({ error: "local-ai bearer token required" }, { status: 401 });
  }

  // An external engine is the box's Local AI (TASK-2376): the on-device chat
  // runtimes stay down, whatever still points here — a stale session override,
  // a fallback an older build wrote. Refused before anything starts, and
  // answered fast so OpenClaw's failover moves on. The memory embedder is not
  // a chat runtime and keeps working.
  if ((provider === "llamacpp" || provider === "ollama") && await externalEngineSelected()) {
    return NextResponse.json(
      {
        error: "An external AI engine is selected as Local AI, so the on-device model is not started. Remove the engine in Settings → AI → AI on this box to use it again.",
        code: "external_engine_selected",
      },
      { status: 503 },
    );
  }

  // Counted BEFORE the wake: an early stop armed by a cloud run start or a
  // chat model switch skips a use in flight, and the wait for readiness is
  // part of it (TASK-3660).
  let use = beginLocalAiUse(provider);

  try {
    // A local coding run's request waits for the window its run raised; a chat call uses a server that serves its own (TASK-3660 round 6).
    await ensureLocalAiReady(provider, { counted: true, ...(request.headers.get(LOCAL_CODING_HEADER) === "1" ? { coding: true } : {}) });
  } catch (err) {
    endLocalAiUse(provider, use);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : `Failed to start ${provider}` },
      { status: 502 },
    );
  }
  // A stop during the wake (an embedder model switch, Local AI turned off)
  // took this use out of the count: counted again before it is served (TASK-3660).
  use = renewLocalAiUse(provider, use);

  try {
    const search = new URL(request.url).search;
    const init: RequestInit & { duplex?: "half" } = {
      method: request.method,
      headers: forwardHeaders(request),
      cache: "no-store",
      redirect: "manual",
      // A client that gives up (OpenClaw aborts a query at 60 s) takes the
      // upstream call with it, so the use ends and the idle timer re-arms
      // instead of waiting on an answer nobody will read.
      signal: request.signal,
    };

    if (request.method !== "GET" && request.method !== "HEAD" && request.body) {
      const embeddings = provider === "embed" && request.method === "POST" && isEmbeddingsPath(pathSegments);

      // Chat completions are buffered so their thinking can be rewritten;
      // embeddings for the memory embedder are buffered so the query prefix
      // can be restored and oversized inputs trimmed. Everything else keeps
      // streaming. See src/lib/local-ai-thinking.ts for what each chat
      // backend needs: llama.cpp ignores `reasoning_effort` and reads
      // `chat_template_kwargs`, while Ollama reads `reasoning_effort` and 400s
      // every value but `none` on a model that cannot think.
      //
      // An oversized CHAT body is forwarded untouched rather than refused: a
      // turn that runs with the server's default thinking setting beats no
      // turn. An oversized EMBEDDINGS body is refused: forwarded untouched it
      // would index every query without its instruction and let a long input
      // fail on the server, both silently — and OpenClaw never sends one
      // (its batches stop at 8,000 bytes of text).
      if (embeddings && declaredOverCap(request, MAX_REWRITABLE_BODY_BYTES)) {
        endLocalAiUse(provider, use);
        return NextResponse.json(
          { error: "Request body too large for the memory embedder" },
          { status: 413 },
        );
      }

      const rewritable = request.method === "POST"
        && (embeddings || isChatCompletionsPath(pathSegments))
        && !declaredOverCap(request, MAX_REWRITABLE_BODY_BYTES);

      if (rewritable) {
        const raw = await readBoundedBody(request, MAX_REWRITABLE_BODY_BYTES);
        if (raw === null) {
          // Only reachable when the body lied about (or omitted) its length and
          // then ran past the cap. The stream is already partly consumed, so it
          // cannot be forwarded — fail explicitly rather than send the model a
          // truncated request.
          endLocalAiUse(provider, use);
          return NextResponse.json(
            { error: "Request body too large for the on-device model" },
            { status: 413 },
          );
        }
        // A string body — fetch sets Content-Length from it, replacing the
        // client's header that forwardHeaders stripped.
        init.body = embeddings
          ? await rewriteEmbeddingsRequestBody(raw, request.signal)
          : await rewriteChatBody(provider, raw);
      } else if (bodyIsCut(request)) {
        endLocalAiUse(provider, use);
        return NextResponse.json({ error: "Request body too large for the on-device model" }, { status: 413 });
      } else {
        init.body = uncutBody(request);
        init.duplex = "half";
      }
    }

    const upstreamResponse = await fetch(buildUpstreamUrl(provider, pathSegments, search), init);
    const headers = new Headers(upstreamResponse.headers);
    headers.delete("content-length");
    headers.set("Cache-Control", "no-store");

    return new Response(trackResponseBody(upstreamResponse.body, provider, use), {
      status: upstreamResponse.status,
      statusText: upstreamResponse.statusText,
      headers,
    });
  } catch (err) {
    endLocalAiUse(provider, use);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : `Failed to proxy ${provider}` },
      { status: 502 },
    );
  }
}
