/**
 * Text eyes for agents that cannot see.
 *
 * A coding-agent run's harness hands an image block in a tool result to its
 * model as "[Unsupported Image]" (measured on this box, 2026-08-27), whatever
 * the model could do with it. So instead of handing an agent pixels it cannot
 * read, the browser route hands it this module's written description of them —
 * asked of the model the vision check names (src/lib/clawbox-ai-vision.ts):
 * ClawBox AI's one model, `deepseek-v4-flash`, while it can see (TASK-2261),
 * the vision fallback while it cannot, and nobody — said in words — when
 * neither can.
 *
 * ON THE BOX'S OWN ENGINE (TASK-2501 PR-C). Where the box's AI features run on
 * its own engine (`feature-engine.ts`: the local-only AI lock is on, or the box
 * holds no ClawBox AI credential), the picture goes to that engine instead —
 * through the Local AI proxy, or to the owner's External engine — and never
 * leaves for the cloud. Only a model that can see is asked: an External engine
 * the owner declared takes pictures, an Ollama model with the `vision`
 * capability; llama.cpp runs without its vision projector, so on it the answer
 * is {@link LOCAL_NO_VISION_ERROR} in words.
 *
 * Failure is an answer, never an exception: an offline box or an unlinked
 * account returns { text: null, error } and the caller degrades to titles.
 */
import { get as configGet } from "@/lib/config-store";
import { clawboxAiProxyUrl } from "@/lib/clawbox-ai-models";
import { CLOUD_AI_LOCKED_CODE, isCloudAiLocked } from "@/lib/ai-cloud-lock";
import { clawboxAiVisionModelFor, probeClawboxAiVision, readClawboxAiVision } from "@/lib/clawbox-ai-vision";
import { resolveFeatureEngine } from "@/lib/feature-engine";
import { localEngineSeesPictures, postLocalChat, type LocalEngine } from "@/lib/local-engine";

/**
 * The whole call's wall-clock budget, retry included. 60 s, not 30: the
 * flash-vision round trip was measured at 3.1-30.5 s on this box
 * (run-d8816d78, 2026-08-29) - the old 30 s ceiling sat BELOW the observed
 * maximum, so the slowest answers were thrown away after being paid for.
 *
 * Exported because the callers that wait on this — the MCP describe_image
 * tool, the browser tools' described captures — must size their own timeouts
 * ABOVE it: a client that gives up first pays for an answer it discards and
 * then asks the same question again.
 */
export const DESCRIBE_TIMEOUT_MS = 60_000;
// The completion budget must cover hidden REASONING as well as the answer: on
// a busy screenshot (a game board) a reasoning vision model spent an entire
// 500-token budget thinking and emitted zero content — finish_reason
// "length", reasoning_tokens 500, content "" (measured on run-0nxtbhb1,
// 2026-08-27). max_tokens is a ceiling, not a spend, so the
// budget is simply set high enough for thought AND answer on the busiest
// screens — a retry-with-more would re-upload and re-infer the whole image
// (the expensive part) exactly on the screens that need the room.
const MAX_DESCRIPTION_TOKENS = 6_000;

/**
 * One retry, and only on a TRANSIENT failure. The vision proxy's round trip
 * flaps (seen live: two failures inside a minute while the same call answered
 * in 4.6 s just after), and one short retry converts most flaps into an
 * answer. It lives here rather than in the MCP tool so the browser route's
 * described captures get it too, and so that what is NOT retried is decided
 * once: a timeout (the budget is spent), and every deterministic answer — an
 * unlinked account, a 400 for a model the proxy does not serve, an empty
 * description — which a second identical question would only repeat.
 */
export const RETRY_DELAY_MS = 2_500;
/** No retry with less than this of the budget left: a question that cannot finish is only a second bill. */
export const MIN_RETRY_MS = 10_000;
// The proxy's known flap bodies, on any status: the same shapes
// coding-agent.ts's isTransientFailure() restarts a run for — an auth or
// entitlement hiccup upstream that the next identical request sails through
// (run-ssodhkys died to unrecognized_model minutes after run-5vt51ppv built
// on the same model string).
const PROXY_FLAP_RE = /failed to authenticate|attention required|cloudflare|unrecognized_model/i;

const DEFAULT_PROMPT =
  "Describe this screenshot of a web page for a developer who cannot see it. "
  + "Cover the overall layout, all visible text (verbatim when short), the colors actually used, "
  + "any graphical or animated elements, and anything that looks wrong: blank areas, error messages, "
  + "missing images, overlapping or clipped elements. Be concrete and brief.";

/**
 * The image types the vision proxy accepts. The describe route derives its
 * extension map from this and the artifacts store's inline-image table, so
 * "can be described" and "is served as an image" cannot drift apart.
 */
/** Re-ask which model may look at a picture at most this often. */
const RESOLVE_TTL_MS = 10 * 60_000;
let cachedModel: { id: string | null; at: number } | null = null;

/** What the describe route says when no ClawBox AI model can look at a picture. */
export const NO_VISION_MODEL_ERROR = "ClawBox AI cannot look at pictures right now";
/** What it says when the box's AI runs on its own engine and that model cannot look at a picture. */
export const LOCAL_NO_VISION_ERROR = "The model on this box cannot look at pictures";
/** The same for an External engine the owner saved without image input. */
export const EXTERNAL_NO_VISION_ERROR = "The External engine is not set to take pictures (Settings → AI → AI on this box)";
/** The cloud model is not asked: the local-only AI lock went on while a ClawBox AI description was under way. */
export const LOCKED_CLOUD_ERROR = "Local-only AI is on: pictures are not sent to ClawBox AI's cloud model";
/** What it says when the local-only AI lock is on and the box has no model of its own. */
export const LOCKED_NO_ENGINE_ERROR = "Local-only AI is on, and no model on this box can look at pictures";
/**
 * The answer's ceiling on the box's own engine: a description, no hidden
 * reasoning (thinking is asked off there), inside half the model's window so
 * the picture's own tokens fit beside it.
 */
const LOCAL_DESCRIPTION_TOKENS = 2_048;

async function visionModelId(token: string): Promise<string | null> {
  if (cachedModel && Date.now() - cachedModel.at < RESOLVE_TTL_MS) return cachedModel.id;
  const probe = await probeClawboxAiVision({ token });
  // What pictures went to before — this process's last answer, else the
  // box's recorded check — is what a check that could not be asked keeps.
  const record = cachedModel ? null : await readClawboxAiVision();
  const previous = cachedModel ? cachedModel.id : record?.model ?? null;
  const keptNone = cachedModel ? cachedModel.id === null : record !== null && record.model === null;
  const id = clawboxAiVisionModelFor(probe, previous, { keptNone });
  cachedModel = { id, at: Date.now() };
  return id;
}

/** Forget the cached answer (tests, and a link that just re-checked). */
export function _resetVisionModelCacheForTests(): void {
  cachedModel = null;
}

export const VISION_IMAGE_MIMES = ["image/png", "image/jpeg", "image/webp"] as const;
export type VisionImageMime = (typeof VISION_IMAGE_MIMES)[number];

export function isVisionImageMime(mime: string): mime is VisionImageMime {
  return (VISION_IMAGE_MIMES as readonly string[]).includes(mime);
}

export interface VisionAttempt {
  requestedModel: string;
  responseModel: string | null;
  durationMs: number;
  status: number | null;
  usage: Record<string, number> | null;
}

export interface VisionDescription {
  /** Separate auxiliary inference: do not confuse this with main-agent usage. */
  vision?: { attempts: VisionAttempt[] };
  text: string | null;
  error: string | null;
  /** `cloud_ai_locked` when the local-only AI lock refused the cloud model (TASK-2501). */
  code?: string;
}

/** One attempt's answer, plus whether asking again could change it. */
interface Attempt extends VisionDescription {
  transient: boolean;
}

async function ask(
  token: string,
  model: string,
  prompt: string,
  imageBase64: string,
  mime: VisionImageMime,
  timeoutMs: number,
  attempts: VisionAttempt[],
): Promise<Attempt> {
  // Asked again right before the picture leaves: the lock (TASK-2501) can go on
  // while the engine was chosen, the model resolved or a retry waited.
  if (await isCloudAiLocked()) return { text: null, error: LOCKED_CLOUD_ERROR, code: CLOUD_AI_LOCKED_CODE, transient: false };
  const startedAt = Date.now();
  const metric: VisionAttempt = { requestedModel: model, responseModel: null, durationMs: 0, status: null, usage: null };
  attempts.push(metric);
  try {
    let res: Response;
    try {
      res = await fetch(`${clawboxAiProxyUrl()}/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          model,
          max_tokens: MAX_DESCRIPTION_TOKENS,
          messages: [{
            role: "user",
            content: [
              { type: "text", text: prompt },
              { type: "image_url", image_url: { url: `data:${mime};base64,${imageBase64}` } },
            ],
          }],
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      if (err instanceof Error && err.name === "TimeoutError") {
        return { text: null, error: "the vision request timed out", transient: false };
      }
      return { text: null, error: "the vision request failed", transient: true };
    }
    return await answerOf(res, metric);
  } finally {
    metric.durationMs = Math.max(0, Date.now() - startedAt);
  }
}

/** One answer read: the description, or why there is none and whether asking again could change it. */
async function answerOf(res: Response, metric: VisionAttempt): Promise<Attempt> {
  metric.status = res.status;
  if (!res.ok) {
    // 5xx and 429 are the proxy's moment, not this image's; any other status
    // is final unless the body is one of the known flaps.
    const body = await res.text().catch(() => "");
    const transient = res.status >= 500 || res.status === 429 || PROXY_FLAP_RE.test(body);
    return { text: null, error: `the vision model answered ${res.status}`, transient };
  }
  let data: { model?: unknown; usage?: Record<string, unknown>; choices?: { message?: { content?: unknown } }[] };
  try {
    data = await res.json();
  } catch {
    // A 200 whose body did not arrive whole is a transport failure, not an answer.
    return { text: null, error: "the vision request failed", transient: true };
  }
  // JSON that is no object (`null`, a number) is no answer, and never a throw.
  if (!data || typeof data !== "object") {
    return { text: null, error: "the vision model answered without a description", transient: false };
  }
  metric.responseModel = typeof data.model === "string" ? data.model : null;
  if (data.usage && typeof data.usage === "object") {
    metric.usage = Object.fromEntries(["prompt_tokens", "completion_tokens", "total_tokens", "prompt_cache_hit_tokens", "prompt_cache_miss_tokens"].flatMap((key) => {
      const value = data.usage![key];
      return typeof value === "number" && Number.isFinite(value) && value >= 0 ? [[key, value]] : [];
    }));
  }
  const text = data.choices?.[0]?.message?.content;
  if (typeof text !== "string" || !text.trim()) {
    return { text: null, error: "the vision model answered without a description", transient: false };
  }
  return { text: text.trim(), error: null, transient: false };
}

/** One attempt on the box's own engine: {@link ask}'s contract, the Local AI proxy (or the External engine) as the transport. */
async function askLocal(
  engine: LocalEngine,
  prompt: string,
  imageBase64: string,
  mime: VisionImageMime,
  timeoutMs: number,
  attempts: VisionAttempt[],
): Promise<Attempt> {
  const startedAt = Date.now();
  const metric: VisionAttempt = { requestedModel: engine.modelRef, responseModel: null, durationMs: 0, status: null, usage: null };
  attempts.push(metric);
  try {
    let res: Response;
    try {
      res = await postLocalChat(
        engine,
        {
          max_tokens: Math.max(1, Math.min(LOCAL_DESCRIPTION_TOKENS, engine.maxOutputTokens, Math.floor(engine.contextTokens / 2))),
          messages: [{
            role: "user",
            content: [
              { type: "text", text: prompt },
              { type: "image_url", image_url: { url: `data:${mime};base64,${imageBase64}` } },
            ],
          }],
        },
        { signal: AbortSignal.timeout(timeoutMs) },
      );
    } catch (err) {
      if (err instanceof Error && err.name === "TimeoutError") {
        return { text: null, error: "the vision request timed out", transient: false };
      }
      return { text: null, error: "the vision request failed", transient: true };
    }
    return await answerOf(res, metric);
  } finally {
    metric.durationMs = Math.max(0, Date.now() - startedAt);
  }
}

/** The first attempt, and one retry inside the same budget when the first failed for a transient reason. */
async function withOneRetry(attempt: (timeoutMs: number) => Promise<Attempt>, attempts: VisionAttempt[], deadline: number): Promise<VisionDescription> {
  const first = await attempt(Math.max(1, deadline - Date.now()));
  if (!first.transient || deadline - Date.now() - RETRY_DELAY_MS < MIN_RETRY_MS) {
    return { text: first.text, error: first.error, ...(first.code ? { code: first.code } : {}), vision: { attempts } };
  }
  await new Promise((r) => setTimeout(r, RETRY_DELAY_MS));
  // The retry lives inside the SAME budget, so a caller sized against
  // DESCRIBE_TIMEOUT_MS never sees the two attempts as one long hang.
  const second = await attempt(deadline - Date.now());
  return { text: second.text, error: second.error, ...(second.code ? { code: second.code } : {}), vision: { attempts } };
}

/** Describe a picture through the box's AI: ClawBox AI's model, or the box's own engine (see the module docblock). */
export async function describeImage(imageBase64: string, prompt: string = DEFAULT_PROMPT, mime: VisionImageMime = "image/png"): Promise<VisionDescription> {
  const engine = await resolveFeatureEngine();
  if (engine.kind === "local") {
    const deadline = Date.now() + DESCRIBE_TIMEOUT_MS;
    if (!(await localEngineSeesPictures(engine.engine))) {
      return { text: null, error: engine.engine.kind === "clawext" ? EXTERNAL_NO_VISION_ERROR : LOCAL_NO_VISION_ERROR };
    }
    const attempts: VisionAttempt[] = [];
    return await withOneRetry((ms) => askLocal(engine.engine, prompt, imageBase64, mime, ms, attempts), attempts, deadline);
  }
  // The local-only AI lock (TASK-2501) with no model of its own: the picture
  // never leaves the box, and the route answers the lock's 409 with its code.
  if (engine.kind === "none" && engine.reason === "cloud_ai_locked") return { text: null, error: LOCKED_NO_ENGINE_ERROR, code: CLOUD_AI_LOCKED_CODE };
  const token = await configGet("clawai_token");
  if (typeof token !== "string" || !token.trim()) {
    return { text: null, error: "ClawBox AI is not connected on this device" };
  }
  const deadline = Date.now() + DESCRIBE_TIMEOUT_MS;
  const model = await visionModelId(token.trim());
  if (!model) return { text: null, error: NO_VISION_MODEL_ERROR };
  const attempts: VisionAttempt[] = [];
  return await withOneRetry((ms) => ask(token.trim(), model, prompt, imageBase64, mime, ms, attempts), attempts, deadline);
}
