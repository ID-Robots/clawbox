// ── What a failed chat turn is allowed to say ───────────────────────────────
//
// When a run ends in `state: "error"`, the gateway hands the client an
// `errorMessage` written for an operator reading a log, and both chat surfaces
// used to render it verbatim. On a real box that produced this, in the
// customer's transcript (TASK-440, reproduced on .177 on beta ff04cee):
//
//     Error: session file changed while embedded prompt lock was released:
//       /home/clawbox/.openclaw/agents/main/sessions/3b45304b-…-…jsonl
//     Error: ⚠️ Agent failed before reply: … Logs: openclaw logs --follow
//
// An absolute device path, an internal session UUID, and an instruction to run
// a CLI the customer has no reason to open. TASK-416 closed this class of leak
// for the happy path; the error path was never covered.
//
// The rule here is the same one the attachment and voice paths already follow:
// a message from a failing layer is shown only if it survives
// `sanitizeErrorMessage`, and otherwise the customer gets our own sentence.
// What is different about a chat turn is that the customer can *do* something
// about it — send it again — so the fallback says that rather than apologising.
import { redactCredentialShapes, redactQuotedCredentialValues } from "@/lib/incident-sanitize";
import { sanitizeErrorMessage } from "@/lib/safe-error-text";
import { isSessionPreparationRefusal } from "@/lib/chat-gateway-starting";
import {
  formatFreesUpAt,
  isTrialAiCapRefusal,
  parseClawaiAllowanceRefusal,
  trialAiCapText,
  type ClawaiAllowanceKind,
} from "@/lib/clawai-allowance";
import { PORTAL_CREDITS_URL, type ClawaiUsage } from "@/lib/clawai-usage";
import { inClawBoxApp } from "@/lib/clawbox-app";
import { ACCOUNT_NOT_ACTIVE_KEY, FREE_PLAN_NOT_ACTIVATED_KEY, FREE_PLAN_NOT_ACTIVATED_TEXT, PORTAL_DASHBOARD_URL } from "@/lib/max-subscription";
import { creditConsoleFor, statesZeroRateLimit } from "@/lib/zero-quota";
import { parseLimitReset } from "@/lib/anthropic-limit";
import { modelAvailabilityEn } from "@/lib/edition-translations/en-model-availability";
import type { ChatNoticeActions } from "@/lib/chat-history-cache";

/**
 * The failure OpenClaw reports when the session file changes under a running
 * prompt: another tab, the Telegram channel, a New chat reset landing on a
 * turn that is already running — or, as TASK-512 proved on .177, no second
 * client at all: a session can wedge so that EVERY turn dies this way, for
 * hours, with exactly one tab and one gateway in existence.
 *
 * Matched on the gateway's own wording rather than an invented marker, in the
 * same spirit as `isInternalRoutingMessage`. The wedged case is why the
 * sentence below must not assert a second window as fact, and why it has to
 * name New chat: retrying cures the one-off collision, but New chat is the
 * only recovery that also cures the wedge — and it cured it instantly in
 * every observation. A customer told only to "send it again" keeps hitting
 * the same wall with no way out on screen.
 */
function isSessionTakeover(raw: string): boolean {
  return /session file changed while embedded prompt lock was released/i.test(raw)
    || /session takeover/i.test(raw);
}

/**
 * The provider is rate-limiting this box's requests.
 *
 * An Anthropic 429 reached the owner as "The agent run failed before producing
 * a reply." — a generic dead-end that reads like the box broke. It did not: the
 * gateway had already worded the real cause ("API rate limit reached. Please
 * try again later.") and its failover decision carried `reason=rate_limit`. Any
 * of those signals — the gateway's own wording, the reason token, or a bare 429
 * — means the same thing, so they map to the same sentence.
 *
 * Matched on the wire wording rather than an invented marker, in the same
 * spirit as `isSessionTakeover`. Deliberately narrow: a *size* limit
 * ("Request exceeds the size limit") is a different failure with a different
 * remedy and must keep its own passthrough, so "limit" alone is never enough.
 */
function isRateLimit(raw: string): boolean {
  return /\brate[ _-]?limit(ed|ing|s)?\b/i.test(raw)
    || /\btoo many requests\b/i.test(raw)
    || /(^|[^0-9])429([^0-9]|$)/.test(raw);
}

/**
 * The AI provider refused this box's credential.
 *
 * The customer-visible shape of a revoked, expired or rotated ClawBox AI token
 * (TASK-419): Settings shows a healthy paid badge, and the chat answers
 * "Error: HTTP 403: Invalid token" — true, unactionable, and pointing at a CLI
 * the customer has no reason to open. The remedy is a screen they already have.
 *
 * Matched on the wire wording, like the two predicates above, and deliberately
 * NARROW in two directions. A bare "token" is an ordinary word in this
 * codebase's errors ("context window exceeded: 403000 tokens" must not match),
 * so the number has to stand alone as a status. And the auth wording has to sit
 * NEXT TO that status, because a bare "forbidden" anywhere in the line matches
 * things that have nothing to do with the provider's credential — a web tool
 * fetching a page that answers "403 Forbidden", or a Cloudflare interstitial,
 * both of which reach this function through the Hermes adapter. Those used to
 * fall to the generic "send it again"; turning them into "your sign-in is dead,
 * reconnect the provider" would be a confident lie.
 */
function isCredentialRejected(raw: string): boolean {
  return /\b(?:401|403)\b(?!\s*[\d,])[^.\n]{0,24}?\b(?:invalid[ _-]?token|missing[ _-]?token|invalid[ _-]?api[ _-]?key|auth(?:entication|orization)?[ _-]?(?:error|failed)|unauthor(?:ized|ised))\b/i
    .test(raw);
}

/**
 * This box holds no sign-in the gateway can use for the provider the chat is
 * set to — so the provider was never asked.
 *
 * 2026-10-10: a Claude sign-in the gateway's store never received left every
 * turn dying on `No API key found for provider "anthropic". Auth store:
 * /home/…/openclaw.sqlite … (openclaw models auth paste-api-key …)`. A device
 * path and a CLI instruction, so the sanitizer dropped it and the owner read
 * the generic "send it again" — which could never work, however often.
 *
 * Matched on the gateway's own wording, like the predicates above: its raw
 * error, the user copy it renders from that (`Missing API key for provider
 * "x"`, `… for the selected provider`) and the `missing-provider-auth` tag it
 * appends. Answers the provider id the wording names, `{}` when it names
 * none, null when this is some other failure.
 *
 * The id is captured through a strict alphabet and nothing looser: the line is
 * untrusted text on its way into a sentence, and the id is the one part of it
 * that is echoed. No path, space or slash can ride along — an id that is not
 * a plain provider id is simply not named.
 */
function missingCredential(raw: string): { provider?: string } | null {
  const named = /\b(?:No API key found|Missing API key) for provider "([a-z0-9][a-z0-9._-]{0,63})"/i.exec(raw);
  if (named) return { provider: named[1] };
  return /\b(?:No API key found|Missing API key) for provider\b|\bMissing API key for the selected provider\b|\bmissing-provider-auth\b/i.test(raw)
    ? {}
    : null;
}

/**
 * The first attempt of the gateway's summary of a chain it walked — `All
 * models failed (N): a/b: … (reason) | c/d: … (reason)` — or null for any
 * other line. The first attempt is the model the chat is set to; the rest are
 * fallbacks, and a fallback with no sign-in is not why the turn failed.
 *
 * The run's second `chat` error frame carries the same summary inside the
 * gateway's wrapper (`⚠️ Agent failed before reply: … To view logs, …`), and
 * that frame is all there is to read when the first one is gone — a page
 * reloaded between the two, a run the ledger no longer holds.
 */
function requestedAttempt(text: string): string | null {
  const head = /^(?:Error:\s*)?(?:⚠️?\s*)?(?:Agent failed before reply:\s*)?All models failed \((\d+)\):\s*/i.exec(text);
  if (!head || Number(head[1]) < 2) return null;
  const attempts = text.slice(head[0].length);
  const next = attempts.indexOf(" | ");
  return next >= 0 ? attempts.slice(0, next) : attempts;
}

/**
 * What the gateway knew about the run when it declared the turn dead — see
 * `chat-run-failure.ts` for where each field comes from on the wire. Every
 * field is optional: a turn can fail before the provider was ever asked.
 */
export interface ChatRunFailureContext {
  /** The gateway's failover reason token: `format`, `model_not_found`, `rate_limit`, … */
  reason?: string;
  /** Provider id as the gateway names it: `anthropic`, `openai`, `clawai`, … */
  provider?: string;
  /** Model id, bare or `provider/`-prefixed. */
  model?: string;
  /** The provider's refusal as the gateway logged it: `HTTP 400: {"type":"error",…}`. */
  detail?: string;
  /** The provider's own error code, when the gateway passed it on: `trial_ai_cap_reached`. */
  code?: string;
  /** Set when the turn ended WELL on a fallback: the provider that answered. */
  servedProvider?: string;
  /** Set when the turn ended WELL on a fallback: the model that answered. */
  servedModel?: string;
}

/** The provider's name as the customer knows it, from the id the gateway uses. */
const PROVIDER_LABELS: Record<string, string> = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  "openai-codex": "OpenAI",
  google: "Google",
  openrouter: "OpenRouter",
  clawai: "ClawBox AI",
  clawbox: "ClawBox AI",
  "clawbox-ai": "ClawBox AI",
  ollama: "the local model runner",
  "github-copilot": "GitHub Copilot",
  xai: "xAI",
  groq: "Groq",
  mistral: "Mistral",
  deepseek: "DeepSeek",
};

function providerLabel(provider: string | undefined): string {
  const id = provider?.trim().toLowerCase();
  if (!id) return "the AI provider";
  // An OWN entry only: the id can come out of error text, and `constructor`
  // answered Object's own function — printed into the sentence as its source.
  const known = Object.hasOwn(PROVIDER_LABELS, id) ? PROVIDER_LABELS[id] : undefined;
  return known ?? id.charAt(0).toUpperCase() + id.slice(1);
}

/** The provider's name as the customer knows it — for the other chat lines that name one. */
export function providerDisplayName(provider: string | undefined): string {
  return providerLabel(provider);
}

/** The provider segment of a `provider/model` reference, when it has one. */
function providerFromRef(model: string | undefined): string | undefined {
  const id = model?.trim();
  const slash = id ? id.indexOf("/") : -1;
  return id && slash > 0 ? id.slice(0, slash) : undefined;
}

/** `anthropic/claude-x` and `claude-x` both read as the bare id. */
function modelLabel(model: string | undefined): string {
  const id = model?.trim();
  if (!id) return "the current model";
  const slash = id.indexOf("/");
  return slash >= 0 ? id.slice(slash + 1) || id : id;
}

/** How much of the provider's own sentence is worth a bubble. */
const PROVIDER_MESSAGE_MAX = 240;

/** A trailing `, url: …` / `, cf-ray: …` / `, request id: …` field of the transport's framing. */
const TRANSPORT_FIELD_RE = /^\s*(?:url|cf-ray|request id)\s*:/i;

/**
 * Drop the transport's trailing fields, last to first. A split and a loop
 * rather than one anchored regex: the regex form (`(?:,\s*key:[^,]*)+$`) is
 * ambiguous between its `\s*` and `[^,]*` and backtracks exponentially on a
 * hostile line of repeated `,url:` — a provider's error body is untrusted input.
 */
function withoutTrailingTransportFields(text: string): string {
  const parts = text.split(",");
  while (parts.length > 1 && TRANSPORT_FIELD_RE.test(parts[parts.length - 1])) parts.pop();
  return parts.join(",");
}

/**
 * The provider's own words out of the gateway's detail line.
 *
 * The line is `HTTP <status>: <body>` where the body is whatever the provider
 * answered — for Anthropic and OpenAI a JSON error envelope, for a proxy
 * sometimes an HTML page or a bare sentence. The envelope's message is the
 * part written for a person ("Claude Code 2.1.75 does not support this
 * model; version 2.1.251 or newer is required"); the rest is `type`, a
 * `request_id` and braces. A body that is not an envelope is used as it is.
 * Whatever comes out still has to pass the leak rules, like every other
 * message from a failing layer.
 */
function providerMessageFromDetail(detail: string | undefined): string | undefined {
  const line = detail?.trim();
  if (!line) return undefined;
  const framed = line
    .replace(/^HTTP\s+\d{3}\s*:\s*/i, "")
    // The transport's own framing of a non-JSON refusal ("unexpected status
    // 401 Unauthorized: <sentence>., url: …, cf-ray: …, request id: …"):
    // the sentence is the provider's, the rest is plumbing.
    .replace(/^unexpected status\s+\d{3}\s+[A-Za-z ]+:\s*/i, "");
  const body = withoutTrailingTransportFields(framed).trim();
  if (!body) return undefined;
  let text = body;
  if (body.startsWith("{")) {
    try {
      const parsed = JSON.parse(body) as unknown;
      text = envelopeMessage(parsed) ?? "";
    } catch {
      // A truncated envelope: braces and half a key are not a sentence.
      return undefined;
    }
  }
  // A provider echoing the key it refused, masked or not, is still a key
  // fragment in a chat bubble; the sentence stands without it. The inventory is
  // `incident-sanitize.ts`'s — the one this repo already owns, covering the
  // GitHub prefixes, JWTs, Slack tokens and the `token=`/`secret=` pairs as
  // well as `claw_`/`sk-`/`Bearer ` — rather than a second, narrower regex
  // here, so a shape added there reaches this path too. The empty replacement
  // is deliberate: this text becomes a sentence a customer reads.
  //
  // Belt and braces, not the wall. `sanitizeErrorMessage` below rejects the
  // WHOLE message on an unstripped `claw_`/`sk-`/`Bearer `, so anything this
  // misses falls to the generic line rather than into a bubble.
  // "You can find your API key at https://…" is the provider talking to its own
  // developers; the customer's remedy is in our sentence. Cut BEFORE the
  // credential scrub, not after: the shared inventory's token alphabet includes
  // `.`, so it swallows the full stop that ends the sentence the key sits in and
  // this rule would then have no boundary left to cut at.
  const withoutDeveloperUrl = text.replace(/\.\s+[^.]*https?:\/\/[^\s]*.*$/i, ".");
  const plain = redactCredentialShapes(withoutDeveloperUrl, "")
    .replace(/:\s*(?=[.,]|$)/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[.\s]+$/, "");
  if (!plain) return undefined;
  const safe = sanitizeErrorMessage(plain);
  if (!safe) return undefined;
  const cut = safe.length > PROVIDER_MESSAGE_MAX;
  const kept = cut ? safe.slice(0, PROVIDER_MESSAGE_MAX - 1).trimEnd() : safe;
  // A quoted value under a credential name comes out last, after the check and
  // the cut above, so they work on what they always did; with the empty
  // replacement nothing it does can lengthen the sentence. The cut's "…" goes
  // on after it, so a value read to the end of the sentence never takes it.
  const masked = redactQuotedCredentialValues(kept, "").replace(/\s+/g, " ").trim();
  if (!masked) return undefined;
  return cut ? `${masked}…` : masked;
}

/** The human sentence inside a provider's error envelope, whichever shape it takes. */
function envelopeMessage(value: unknown, depth = 0): string | undefined {
  if (typeof value === "string") return value.trim() || undefined;
  if (!value || typeof value !== "object" || Array.isArray(value) || depth > 3) return undefined;
  const record = value as Record<string, unknown>;
  for (const key of ["message", "error", "detail", "msg"]) {
    const found = envelopeMessage(record[key], depth + 1);
    if (found) return found;
  }
  return undefined;
}

/**
 * The customer's sentence when the gateway told us WHY the provider failed.
 *
 * Every reason token below is one the gateway's own failover classifier
 * emits (`failoverReason` on its lifecycle and chat error frames). Rate limits
 * and refused credentials are handled before this by the predicates above,
 * which read the same evidence. Returns nothing when the context says
 * nothing a customer can act on — the caller's fallback rules still apply.
 */
function describeProviderFailure(context: ChatRunFailureContext): string | undefined {
  const reason = context.reason?.trim().toLowerCase();
  const provider = providerLabel(context.provider ?? providerFromRef(context.model));
  const model = modelLabel(context.model);
  const message = providerMessageFromDetail(context.detail);
  const quoted = message ? `: “${message}”` : "";
  switch (reason) {
    case "model_not_found":
      return `That message did not go through — ${provider} does not offer the model this chat is set to (${model}). Pick another model in the header and send it again.`;
    case "context_overflow":
      return `That message did not go through — this conversation has grown too long for ${model}. Start a New chat and send it there.`;
    case "billing":
      return `That message did not go through — ${provider} reports a billing problem with this account${quoted}. Check the account with ${provider}, or switch to a different provider in Settings.`;
    case "overloaded":
    case "server_error":
    case "timeout":
    case "empty_response":
      return `That message did not go through — ${provider} is having trouble right now${quoted}. Nothing is broken on this box. Wait a minute and send it again.`;
    case "format":
      return `That message did not go through — ${provider} rejected the request for ${model}${quoted}. Pick another model in the header, or send it again.`;
    default:
      // An unnamed or unclassified reason is still worth the provider's own
      // words when we have them; without them there is nothing to add.
      return message
        ? `That message did not go through — ${provider} answered${quoted}. Pick another model in the header, or send it again.`
        : undefined;
  }
}

/**
 * OpenClaw's refusal to start a CLI live session (Claude, Codex) on a box with
 * less than 1 GiB of free memory: `Host memory is too low for another CLI live
 * session.`, code `cli_live_session_host_memory`, failover reason
 * `overloaded` — which read as "the provider is having trouble" (TASK-3583).
 * On an 8 GB box the usual holder is the local AI model, loaded until it
 * stands by.
 */
function isHostMemoryLow(raw: string): boolean {
  return /Host memory is too low for another CLI live session|cli_live_session_host_memory/i.test(raw);
}

const HOST_MEMORY_LOW = "That message did not go through — this box is short of free memory, so the AI model could not be started for it. Nothing is wrong with the provider. While the local AI model is loaded it holds about 2 GB; it stands by on its own after a few minutes without use. Wait a few minutes and send it again, or switch Local AI off in Settings → AI → AI on this box.";

/**
 * The gateway's own shrug — what it says when it has no copy for the reason a
 * run died ("The agent run failed before producing a reply.", "agent run
 * failed" on newer cores, "LLM request failed."). It carries nothing, so it
 * must not be relayed as "Error: …" as if it were the reason; ours at least
 * says what to do. Matched on the core's wording, like the predicates above.
 */
function isGatewayShrug(raw: string): boolean {
  return /^(?:⚠️\s*)?(?:the )?agent run failed(?: before producing a reply)?\.?$/i.test(raw)
    || /^LLM request failed(?: with an unknown error)?\.?$/i.test(raw);
}

/**
 * The note under a reply that a FALLBACK model wrote.
 *
 * The header says which model the owner picked; when that model fails and
 * the gateway's configured fallback answers, the reply looks like the
 * pick's — a box (2026-09-17) answered "I'm deepseek-v4-flash" under a header
 * that said GPT-6 Astra, and nothing on screen said why. The reason is on
 * the gateway's `fallback` frame; this turns it into one honest line: which
 * model wrote the reply, why the picked one did not, and the one thing to do.
 * Returns nothing when the context says no fallback happened.
 */
export function describeFallbackReply(context: ChatRunFailureContext): string | undefined {
  if (!context.servedModel) return undefined;
  const served = modelLabel(context.servedModel);
  const picked = modelLabel(context.model);
  const provider = providerLabel(context.provider ?? providerFromRef(context.model));
  const reason = context.reason?.trim().toLowerCase();
  const message = providerMessageFromDetail(context.detail);
  const quoted = message ? ` (“${message}”)` : "";
  const because = (() => {
    // Ahead of the quote every other reason gets: the core's line names an npm command.
    if (codexUpdateRequired(context.detail ?? "")) return `${picked} needs a newer Codex than this box runs. ${CODEX_UPDATE_REMEDY}, to get ${picked} back.`;
    if (isHostMemoryLow(context.detail ?? "")) return `this box was short of free memory to start ${picked}. Wait for the local AI model to stand by, or switch Local AI off in Settings → AI → AI on this box, to get ${picked} back.`;
    switch (reason) {
      case "auth":
      case "auth_permanent": {
        // The same reason token covers a sign-in the box does not have at
        // all: nobody refused anything, so do not say that somebody did.
        const missing = missingCredential(context.detail ?? "");
        if (missing) {
          const absent = missing.provider ? providerLabel(missing.provider) : provider;
          return `this box has no working sign-in for ${absent}. Connect ${absent} again in Settings, under AI, to get ${picked} back.`;
        }
        return `${provider} did not accept this box's sign-in for ${picked}${quoted}. Reconnect it in Settings, under AI, to get ${picked} back.`;
      }
      case "rate_limit":
        return `${provider} is rate-limiting this box for ${picked}. It comes back on its own.`;
      case "model_not_found":
        return `${provider} does not offer ${picked}. Pick another model in the header.`;
      case "billing":
        return `${provider} reports a billing problem with the account behind ${picked}${quoted}. Check the account with ${provider}.`;
      case "context_overflow":
        return `this conversation has grown too long for ${picked}. Start a New chat to get it back.`;
      case "overloaded":
      case "server_error":
      case "timeout":
      case "empty_response":
        return `${provider} could not answer for ${picked} right now${quoted}. It usually comes back on its own.`;
      default:
        return `${provider} rejected the request for ${picked}${quoted}. Pick another model in the header if it keeps happening.`;
    }
  })();
  return `This reply came from ${served}, not ${picked}: ${because}`;
}

/** Something went wrong and we will not say what, because we cannot say it safely. */
const GENERIC = "That message did not go through. Send it again — the details stayed in this box's log.";

/**
 * The refusal of a turn past a user's chat limit, as scripts/user-limits.js
 * `chatLimitSentence` words it on both runtimes (the relay's RATE_LIMITED
 * frame, the Hermes route's 429). Read back by its numbers and said again in
 * the same words — never the raw text passed through — or null for any other
 * failure. A unit test holds the two wordings together.
 */
const CHAT_LIMIT_RE = /^You have reached your chat limit on this ClawBox: (\d{1,7}) messages? an? (minute|hour)\. Try again in (\d{1,7}) (seconds?|minutes)\.$/;

export function userChatLimitSentence(raw: unknown): string | null {
  const text = typeof raw === "string" ? raw.trim() : "";
  const m = CHAT_LIMIT_RE.exec(text);
  if (!m) return null;
  const limit = Number(m[1]);
  const window = m[2] === "minute" ? "a minute" : "an hour";
  const n = Number(m[3]);
  const unit = m[4].startsWith("minute") ? "minutes" : n === 1 ? "second" : "seconds";
  return `You have reached your chat limit on this ClawBox: ${limit} ${limit === 1 ? "message" : "messages"} ${window}. Try again in ${n} ${unit}.`;
}

/**
 * Why a person's own assistant on a home box was not asked (TASK-4317): the
 * relay's sentence (scripts/org-staff-policy.js), said in the chat's language,
 * or null for any other failure. A unit test holds the two wordings together.
 */
export function ownAssistantRefusal(raw: unknown, words?: Pick<ChatFailureWords, "t">): string | null {
  const text = typeof raw === "string" ? raw.trim() : "";
  const command = /^(!|\/\S{1,39}) is not available in your chat on this ClawBox\. Type \/help to see what you can use\.$/.exec(text)?.[1];
  const key = text === "Your assistant is being set up on this ClawBox. Try again in a minute." ? "users.ownChat.settingUp"
    : text === "This is an earlier conversation. You can read it, but not go on in it. Open a new chat to continue." ? "users.ownChat.earlier"
    : command ? "users.ownChat.command" : null;
  if (!key) return null;
  const said = words?.t(key, command ? { command } : undefined);
  return said && said !== key ? said : text;
}

/**
 * A rate limit is transient and external: the box is fine, the provider is just
 * throttling it. So the sentence names the cause, says the box is not broken,
 * and gives the two real remedies — wait, or switch to another provider in
 * Settings. No "check the log": there is nothing there to act on.
 */
const RATE_LIMIT = "That message did not go through — the AI provider is rate-limiting this box right now. Nothing is broken. Wait a minute and send it again, or switch to a different provider in Settings.";

/**
 * The credential is the problem, and re-linking is the fix — so the sentence
 * names the screen that does it rather than the status code that revealed it.
 * No status number: "403" tells the customer nothing they can act on, and the
 * one thing they can act on is two taps away.
 */
const CREDENTIAL_REJECTED = "That message did not go through — the AI provider is not accepting this box's sign-in any more. Reconnect it in Settings, under AI, and send it again.";

/**
 * A turn refused because nothing could look at the picture on it (TASK-2261).
 *
 * ClawBox AI's model can lose its vision upstream between two checks of it
 * (src/lib/clawbox-ai-vision.ts), and an owner's own model may never have had
 * one. Either way the provider's answer is an operator line — DeepSeek's
 * "unknown variant `image_url`", OpenClaw's "Model does not support images" or
 * "No image model configured" — and none of them tells the customer what to do.
 */
const PICTURE_REFUSED = "That message did not go through — the model this chat runs on cannot look at pictures right now. Send it again without the picture, or try again later.";

/** The provider or the gateway refused the turn because of the picture on it. */
export function isPictureRefused(raw: string): boolean {
  // OpenClaw's history renders the provider's words markdown-escaped (a
  // backslash before every backtick, underscore and bracket); read them as
  // the provider wrote them.
  const evidence = raw.replace(/\\(.)/g, "$1");
  return /unknown variant [`'"]?image_url/i.test(evidence)
    || /model does not support images?\b(?! ?generat)/i.test(evidence)
    || /no image model configured/i.test(evidence)
    || /\b(images?|image input|vision)\b(?! ?generat)[^.\n]{0,40}\bnot supported\b/i.test(evidence)
    || /\bdoes not support (images?|image input|vision)\b(?! ?generat)/i.test(evidence);
}

/**
 * The Codex plugin's refusal of a model its Codex is too old for (TASK-3485),
 * in the core's words (`@openclaw/codex`, app-server/usage-limit-error.ts):
 *
 *     gpt-6.3-astra needs a newer Codex than 0.174.0. Update your global Codex
 *     with "npm i -g @openai/codex", then restart the Gateway. Or choose
 *     another model.
 *
 * That remedy is a developer's laptop's. On a box the npm command fails with
 * EACCES, and the newer Codex arrives with a ClawBox update instead
 * (config/codex-target.txt, which the update installs) — so the owner is told
 * that, and never to run npm. The model id is kept when the line names one,
 * and only if `sanitizeErrorMessage` would show it: a credential- or
 * UUID-shaped capture reads as no name at all.
 */
const CODEX_UPDATE_RE = /(?<![\w.:/-])([A-Za-z0-9][\w.:/-]{0,95}) needs a newer Codex\b/;

function codexUpdateRequired(raw: string): { model: string } | null {
  if (!raw.includes("needs a newer Codex")) return null;
  const match = CODEX_UPDATE_RE.exec(raw);
  return { model: match ? sanitizeErrorMessage(modelLabel(match[1])) ?? "" : "" };
}

const CODEX_UPDATE_REMEDY = "A ClawBox update brings it: update the box in Settings, under Updates";

function codexUpdateSentence(model: string, fallback: string | undefined): string {
  const named = model || modelLabel(fallback);
  return `That message did not go through — ${named} needs a newer Codex than this box runs. ${CODEX_UPDATE_REMEDY}, then send it again. Or pick another model in the header.`;
}

/**
 * There is no sign-in to refuse (see `missingCredential`). Its own sentence,
 * not `CREDENTIAL_REJECTED`: the gateway tags this failure `reason=auth` too,
 * but "not accepting this box's sign-in any more" is false here — nobody was
 * asked — and "send it again" alone is the advice that cannot work. The two
 * things that do: connect the provider, or pick a model the box can reach.
 */
const NO_SIGN_IN = "That message did not go through — this box has no working sign-in for the provider this chat is set to. Connect it again in Settings, under AI, or pick another model in the header, then send it again.";

/**
 * A trial ClawBox's ClawBox AI connection did not work (TASK-3377): missing, or
 * refused. The claim set it up and the visitor has no sign-in of their own to
 * repair, so the sentence says what happened and that it is not theirs to
 * fix — no button, no Settings.
 */
export const TRIAL_CLAWAI_FAILURE_TEXT = "That message did not go through — ClawBox AI did not accept this trial ClawBox's connection just now. There is nothing for you to fix: try again in a few minutes.";

/** The claim's ClawBox AI setup was still running when the held message's wait ran out. */
export const TRIAL_CLAWAI_NOT_READY_TEXT = "That message was not sent — ClawBox AI is still being set up on this trial ClawBox, and it is taking longer than usual. Try again in a few minutes.";

function noSignInSentence(provider: string | undefined): string {
  if (!provider?.trim()) return NO_SIGN_IN;
  const name = providerLabel(provider);
  return `That message did not go through — this box has no working sign-in for ${name}, the provider this chat is set to. Connect ${name} again in Settings, under AI, or pick another model in the header, then send it again.`;
}

/**
 * The gateway never ACKNOWLEDGED the turn — the chat's own request timer ran
 * out on `chat.send` (TASK-1158).
 *
 * It is not "did not go through, send it again": the gateway can hold a turn
 * in its session queue behind a busy or stale run and still run it later (seen
 * on a box, 2026-09-24: acknowledged after 40 minutes, then answered). Sending
 * it again queues a second copy behind the same stall. What helps now is a new
 * chat, which does not wait behind this conversation.
 *
 * Not part of `describeChatFailure`: only a surface that can OFFER a new chat
 * may say so, and only its send path knows the timer was its own — a run's
 * error frame that happens to read "Request timeout" is a different failure.
 */
export const UNACKNOWLEDGED_TURN_TEXT = "The box has not taken this message yet — this conversation is still busy with earlier work. It may still be answered once that work finishes; to carry on now, start a new chat.";

/** The chat's own RPC timer — the exact sentence `wsRequest` rejects with. */
export function isUnacknowledgedTurn(raw: unknown): boolean {
  const text = raw instanceof Error ? raw.message : typeof raw === "string" ? raw : "";
  return /^request timeout$/i.test(text.trim());
}

/**
 * OpenClaw 2026.11.3 fails a turn whose skills were being published while a
 * settings change reloaded the gateway ("Skills discovery was retired before
 * publication", its dist/refresh-*.mjs): nothing is wrong, the next send works.
 */
function isSkillsReloadRace(raw: string): boolean {
  return /skills discovery was retired before publication/i.test(raw);
}

const SKILLS_RELOAD = "That message did not go through — the assistant was reloading its settings at that moment. Send it again.";

/** The conversation changed under the turn; retry may work, New chat always does. */
const TAKEOVER = "That message did not go through. That can happen when this chat is open in another tab or on Telegram — or when the session gets stuck. Send it again, and if it keeps failing, start a New chat — that clears it.";

/**
 * A ClawBox AI allowance is spent. Each window gets its own sentence because
 * each has its own remedy: the weekly pool and the memory-indexing meter come
 * back as the week rolls on, while the burst ceiling comes back within hours
 * and the weekly pool still has room — a customer told "the weekly allowance is
 * used up" after a burst refusal would stop for a week over a five-hour wait.
 *
 * The English here is the floor for a caller with no translator; the chat
 * surfaces pass theirs, and the catalogue carries the same keys in every locale.
 */
const ALLOWANCE_KEY: Record<ClawaiAllowanceKind, string> = {
  weekly: "chat.allowanceWeekly",
  burst: "chat.allowanceBurst",
  embeddings: "chat.allowanceEmbeddings",
};

const ALLOWANCE_EN: Record<string, string> = {
  "chat.allowanceWeekly": "That message did not go through — this week's ClawBox AI chat allowance is used up.",
  "chat.allowanceBurst": "That message did not go through — the ClawBox AI 5-hour burst limit is reached. Your weekly allowance still has room.",
  "chat.allowanceEmbeddings": "That did not go through — this week's ClawBox AI memory indexing allowance is used up.",
  "chat.allowanceFreesUpAt": "It frees up at {time}.",
  "chat.allowanceFreesUpLater": "It frees up as older usage leaves the rolling window.",
  "chat.allowanceSeeUsage": "Your usage is in Settings, under AI.",
  "chat.allowanceGeneric": "That message did not go through — a ClawBox AI usage limit is reached.",
  "chat.allowanceExtraUsage": "To keep going before then, add an extra-usage pack: {url}",
  "inApp.accountNotActive": "This ClawBox AI account is not active yet, so it cannot be used on this box.",
};

/** What a chat surface hands in so the sentence comes out in the owner's language and clock. */
export interface ChatFailureWords {
  t: (key: string, params?: Record<string, string | number>) => string;
  locale: string;
  /** The zone "frees up at" is read in; the browser's own when absent. */
  timeZone?: string | null;
  /**
   * The last ClawBox AI usage answer this surface read (`/setup-api/ai-models/usage`),
   * when it has one. Used only when a turn died on a bare rate limit: the
   * gateway can word the proxy's allowance refusal as its generic "rate-limited"
   * line and drop the envelope, and then the usage data is the only place left
   * that says which allowance is spent and when it frees up (TASK-1602).
   */
  clawaiUsage?: ClawaiUsage | null;
  /**
   * A trial ClawBox (`/setup-api/users/me` said `trial: true`; unknown is not
   * one): a ClawBox AI connection that is missing or refused, or a plan it
   * refused, reads as `TRIAL_CLAWAI_FAILURE_TEXT`, with no sign-in button.
   */
  trial?: boolean;
  /** The model and provider of a turn that failed with no `context` (Hermes): named when their plan limit is spent. */
  failedOn?: Pick<ChatRunFailureContext, "model" | "provider">;
  /** When a failure read back from the transcript happened: "resets 3pm" counts from then. Absent: now. */
  failedAt?: number;
}

type Say = (key: string, params?: Record<string, string | number>) => string;

function sayWith(words: ChatFailureWords | undefined): Say {
  // A translator that does not know a key answers the key itself (and, with no
  // provider above it, ignores the params) — the English floor covers both.
  return (key, params) => {
    const hit = words?.t(key, params);
    let out = hit && hit !== key ? hit : (ALLOWANCE_EN[key] ?? modelAvailabilityEn[key]);
    for (const [name, value] of Object.entries(params ?? {})) out = out.replaceAll(`{${name}}`, String(value));
    return out;
  };
}

/**
 * The full sentence for a spent allowance: which one, when it frees up, and
 * the one thing to do now. Extra-usage packs are offered only for the weekly
 * pool (or a limit the proxy did not name): the burst and memory-indexing
 * windows have their own remedies, and promising a pack would unlock them is
 * a promise this box cannot check.
 */
function allowanceWords(kind: ClawaiAllowanceKind | "generic", resetAt: string | null, words: ChatFailureWords | undefined): string {
  const say = sayWith(words);
  const time = formatFreesUpAt(resetAt, { locale: words?.locale ?? "en", timeZone: words?.timeZone ?? null });
  const parts = [
    say(kind === "generic" ? "chat.allowanceGeneric" : ALLOWANCE_KEY[kind]),
    time ? say("chat.allowanceFreesUpAt", { time }) : say("chat.allowanceFreesUpLater"),
  ];
  if ((kind === "weekly" || kind === "generic") && !inClawBoxApp()) parts.push(say("chat.allowanceExtraUsage", { url: PORTAL_CREDITS_URL }));
  parts.push(say("chat.allowanceSeeUsage"));
  return parts.join(" ");
}

/**
 * The proxy's own refusal type. Its 429 for a spent allowance carries
 * `"type":"usage_limit"` with a `resetAt`; a refusal that names no window
 * still gets the honest "a usage limit" rather than "wait a minute".
 */
const USAGE_LIMIT_TYPE_RE = /\busage_limit\b/;
const RESET_AT_ANY_RE = /resetAt\\?"?\s*[:=]\s*\\?"?(\d{4}-\d{2}-\d{2}T[0-9:.]+(?:Z|[+-]\d{2}:?\d{2})?)/;

/**
 * The provider ids ClawBox AI runs under: its own names, and `deepseek` — the
 * core provider its proxy is configured as (`models.providers.deepseek`, base
 * URL the ClawBox AI proxy), which is the id every frame and every error line
 * of a ClawBox AI turn carries.
 */
export function isClawaiProviderId(provider: string | undefined): boolean {
  const id = provider?.trim().toLowerCase();
  return id === "clawai" || id === "clawbox" || id === "clawbox-ai" || id === "deepseek";
}

/** Is the turn's provider ClawBox AI, as far as the context can tell? Unknown answers null. */
function isClawaiTurn(context: ChatRunFailureContext | undefined): boolean | null {
  const id = (context?.provider ?? providerFromRef(context?.model))?.trim();
  if (!id) return null;
  return isClawaiProviderId(id);
}

/**
 * The ClawBox AI proxy's own refusal of a credential: `{"error":{"message":
 * "Invalid token","type":"auth_error","code":"invalid_token"}}`. Names the
 * proxy as surely as a provider id does, for a line that arrives without one —
 * but only as that whole envelope: the type AND the code in one object. A bare
 * `invalid_token` is the standard OAuth bearer error (RFC 6750) any signed-in
 * provider can answer with, and reading it as ClawBox AI's would put a
 * "Sign in to ClawBox AI again" button under a ChatGPT sign-in's 401.
 */
function isClawaiProxyCredentialRefusal(raw: string): boolean {
  for (const [object] of raw.matchAll(/\{[^{}]*\}/g)) {
    if (/"type"\s*:\s*"auth_error"/i.test(object) && /"code"\s*:\s*"(?:invalid|missing)_token"/i.test(object)) return true;
  }
  return false;
}

/**
 * The account behind the sign-in is refused for what it pays for, in the
 * words a portal answers with: "Payment Required", or a subscription or plan
 * stated as expired, inactive or required. Narrow, like the predicates above:
 * a bare "plan" is an ordinary word, and a bare 402 is not enough either — the
 * proxy's 402 for spent credits ("Your credits are exhausted") has its own
 * sentence, which quotes it, and signing in again does not fix it.
 */
function isSubscriptionRefusal(raw: string): boolean {
  return /\bpayment[ _-]?required\b/i.test(raw)
    || /\b(?:subscription|plan)[ _-]?(?:expired|inactive|required|cancell?ed|ended|not[ _-]?active)\b/i.test(raw);
}

/**
 * A Free ClawBox AI account the portal refuses until it has a verified card
 * (TASK-3020): its `free_plan_not_activated` code, or its own sentence ("Free
 * plan not activated: …") when the gateway kept only the words. Signing in
 * again does not fix it, so it is never a sign-in failure.
 */
function isFreePlanNotActivated(raw: string): boolean {
  // OpenClaw's history escapes the provider's underscores; read them as written.
  const evidence = raw.replace(/\\(.)/g, "$1");
  return /\bfree[ _]plan[ _]not[ _]activated\b/i.test(evidence);
}

/** Why a ClawBox AI turn could not use this box's ClawBox AI sign-in. */
export type ClawaiSignInFailure = "missing" | "rejected" | "subscription";

/**
 * A failed turn whose remedy is signing in to ClawBox AI again, or null.
 *
 * "missing": the gateway holds no ClawBox AI credential it can use — a sign-in
 * that expired, one a re-login could not replace (an older box's device login
 * stored at the same id), or one never saved. "rejected": the proxy refused
 * the credential (401/403, `invalid_token`). "subscription": the account is
 * refused for its plan (402, an expired or inactive subscription).
 *
 * Asked in `describeChatFailure`'s order, so the two can never disagree: a
 * spent allowance, a zero quota and a rate limit keep their own sentences —
 * signing in again fixes none of them.
 */
export function clawaiSignInFailure(raw: unknown, context?: ChatRunFailureContext): ClawaiSignInFailure | null {
  const text = typeof raw === "string" ? raw.trim() : "";
  const evidence = [text, context?.detail ?? "", context?.reason ?? ""].join("\n").trim();
  if (!evidence || isSessionTakeover(text)) return null;
  const missing = missingCredential(requestedAttempt(text) ?? evidence);
  if (missing) {
    return isClawaiProviderId(missing.provider ?? context?.provider ?? providerFromRef(context?.model)) ? "missing" : null;
  }
  if (allowanceSentence(evidence, undefined) || statesZeroRateLimit(evidence) || isFreePlanNotActivated(evidence)) return null;
  const clawai = isClawaiTurn(context);
  if (clawai === false) return null;
  // A line that names no provider is ClawBox AI's only when the proxy's own
  // refusal says so; anyone else's 403 keeps the generic reconnect sentence.
  if (clawai === null && !isClawaiProxyCredentialRefusal(evidence)) return null;
  // Words only, never the gateway's `billing` reason alone: that one also
  // covers spent credits, which signing in again does not fix, and its own
  // sentence quotes the provider's words (`describeProviderFailure`).
  if (isSubscriptionRefusal(evidence)) return "subscription";
  if (isRateLimit(evidence)) return null;
  if (isCredentialRejected(evidence) || isClawaiProxyCredentialRefusal(evidence)
    || context?.reason === "auth" || context?.reason === "auth_permanent") return "rejected";
  return null;
}

/**
 * ClawBox AI's own sentences, one per remedy. They name the one action that
 * works — signing in to ClawBox AI again, which the button under the line
 * starts — rather than a status code or the core provider id (`deepseek`),
 * which is not a name the owner has ever been shown.
 */
const CLAWAI_SIGN_IN_SENTENCE: Record<ClawaiSignInFailure, string> = {
  missing: "That message did not go through — this box has no working ClawBox AI sign-in (it expired, was replaced, or was never saved). Sign in to ClawBox AI again in Settings, under AI, then send it again.",
  rejected: "That message did not go through — ClawBox AI is not accepting this box's sign-in any more. Sign in to ClawBox AI again in Settings, under AI, then send it again.",
  subscription: "That message did not go through — ClawBox AI refused this account: its plan does not cover this right now. Sign in to ClawBox AI again in Settings, under AI, or check the plan on your ClawBox account, then send it again.",
};

/**
 * A bare rate limit, read against the usage data: a spent weekly pool (or
 * burst ceiling) explains it. Only when the turn is ClawBox AI's or the
 * context cannot say, and only off a window the portal read as over its
 * limit — a 429 from another provider, or from a ClawBox AI window that still
 * has room, keeps the ordinary rate-limit sentence.
 */
function allowanceFromUsage(context: ChatRunFailureContext | undefined, words: ChatFailureWords | undefined): string | null {
  const usage = words?.clawaiUsage;
  if (!usage || usage.shape !== "weekly") return null;
  if (isClawaiTurn(context) === false) return null;
  if (!usage.weekly.unavailable && usage.weekly.isOverLimit) return allowanceWords("weekly", usage.weekly.resetAt, words);
  if (usage.burst && !usage.burst.unavailable && usage.burst.isOverLimit) return allowanceWords("burst", usage.burst.resetAt, words);
  return null;
}

function allowanceSentence(raw: string, words: ChatFailureWords | undefined): string | null {
  const refusal = parseClawaiAllowanceRefusal(raw);
  if (refusal) return allowanceWords(refusal.kind, refusal.resetAt, words);
  if (!USAGE_LIMIT_TYPE_RE.test(raw)) return null;
  const at = RESET_AT_ANY_RE.exec(raw)?.[1] ?? null;
  return allowanceWords("generic", at && !Number.isNaN(Date.parse(at)) ? at : null, words);
}

/**
 * The model this chat is on is not available on the owner's account at all:
 * its rate limit is zero. Names the model and the provider when the gateway
 * said which, and the two remedies that work — another model, or credit where
 * that provider takes it.
 */
function zeroQuotaSentence(context: ChatRunFailureContext | undefined, words: ChatFailureWords | undefined): string {
  const providerId = context?.provider ?? providerFromRef(context?.model);
  const provider = providerLabel(providerId);
  const say = sayWith(words);
  // Inside the Android app: the reason and the switch, not where to add credit (src/lib/clawbox-app.ts).
  if (inClawBoxApp()) return `${say("chat.modelUnavailableZeroQuota", { model: modelLabel(context?.model), provider })} ${say("chat.modelUnavailablePlanLimitSwitch")}`;
  return say("chat.modelUnavailableNoQuota", {
    model: modelLabel(context?.model),
    provider,
    console: creditConsoleFor(providerId) ?? provider,
  });
}

/**
 * A subscription's own window, as Claude and ChatGPT word a spent one: "You've
 * hit your weekly limit · resets Mon 9am", "5-hour limit reached ∙ resets 3pm",
 * "You have hit your ChatGPT usage limit (plus plan). Try again in ~95 min.",
 * `usage_limit_reached` with `resets_at` in epoch seconds. A per-minute rate
 * limit or a spend limit is none of these.
 */
const PLAN_LIMITS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bweekly (?:usage )?limit\b|\b(?:opus|sonnet|haiku|fable) limit reached\b|\byour (?:opus|sonnet|haiku|fable) limit\b/i, "chat.modelUnavailablePlanLimitWeekly"],
  [/\b(?:5|five)[- ]hour (?:usage )?limit\b|\bsession limit reached\b|\byour session limit\b/i, "chat.modelUnavailablePlanLimitFiveHour"],
  [/\b(?:hit|reached) your (?:chatgpt )?(?:usage )?limit\b|\busage limit (?:has been )?reached\b|\busage_limit_reached\b/i, "chat.modelUnavailablePlanLimitUsage"],
];

/** When the refusal says the window is back; null when it does not say, or that has passed. */
function planLimitReset(raw: string, timeZone: string | null | undefined, now = Date.now()): number | null {
  const epoch = /\bresets_at\\?"?\s*:\s*(\d{10})\b/.exec(raw);
  const minutes = /\btry again in ~?(\d{1,5}) min/i.exec(raw);
  const at = epoch ? Number(epoch[1]) * 1000
    : minutes ? now + Number(minutes[1]) * 60_000
    : parseLimitReset(raw, now, timeZone ?? undefined);
  return at !== null && at > Date.now() ? at : null;
}

/**
 * The weekly or 5-hour limit of the owner's own provider account is spent:
 * which model, when it is back, and where to switch. "Wait a minute" cannot
 * work for hours or days. ClawBox AI's allowances have their own sentences.
 */
export function planLimitSentence(raw: string, context: ChatRunFailureContext | undefined, words: ChatFailureWords | undefined): string | null {
  const key = PLAN_LIMITS.find(([re]) => re.test(raw))?.[1];
  const turn = context ?? words?.failedOn;
  if (!key || isClawaiTurn(turn) || /\bper[- ]minute\b/i.test(raw)) return null;
  const say = sayWith(words);
  const at = planLimitReset(raw, words?.timeZone, words?.failedAt);
  const time = at === null ? null : formatFreesUpAt(new Date(at).toISOString(), { locale: words?.locale ?? "en", timeZone: words?.timeZone ?? null });
  return [
    say(key, { model: modelLabel(turn?.model), provider: providerLabel(turn?.provider ?? providerFromRef(turn?.model)) }),
    ...(time ? [say("chat.allowanceFreesUpAt", { time })] : []),
    say("chat.modelUnavailablePlanLimitSwitch"),
  ].join(" ");
}

/**
 * Is `describeChatFailure`'s sentence for this failure the zero-quota one? That
 * sentence is a fact about the owner's account — the provider gives it no API
 * quota for the model right now — not a fault, and the chat draws it as a calm
 * notice rather than a red error. The same tests in the same order as there.
 */
export function isAccountQuotaFailure(raw: unknown, context?: ChatRunFailureContext): boolean {
  const text = typeof raw === "string" ? raw.trim() : "";
  const evidence = [text, context?.detail ?? "", context?.reason ?? ""].join("\n").trim();
  if (!evidence || isSessionTakeover(text)) return false;
  if (missingCredential(requestedAttempt(text) ?? evidence)) return false;
  if (allowanceSentence(evidence, undefined)) return false;
  return statesZeroRateLimit(evidence);
}

/**
 * Customer-facing text for a chat turn that ended in `state: "error"`.
 *
 * Always returns something. A silent failure — a turn that just stops with no
 * bubble — is worse than a vague one, because the customer cannot tell whether
 * the box is thinking or dead.
 */
export function describeChatFailure(raw: unknown, context?: ChatRunFailureContext, words?: ChatFailureWords): string {
  const text = typeof raw === "string" ? raw.trim() : "";
  // The box's own refusal of a turn past this user's chat limit (TASK-2446):
  // ahead of everything, because "send it again" is the wrong advice for it.
  const limit = userChatLimitSentence(text);
  if (limit) return limit;
  const own = ownAssistantRefusal(text, words);
  if (own) return own;
  // The predicates read the provider's detail too: a 429 or a 401 lives in
  // the detail line when the gateway's own sentence is the generic one.
  const evidence = [text, context?.detail ?? "", context?.reason ?? ""].join("\n").trim();
  if (!evidence) return GENERIC;
  if (isSessionTakeover(text)) return TAKEOVER;
  // The turn's own error only: a fallback attempt's detail must not answer
  // for the requested model's (a missing credential is not cured by a resend).
  if (isSkillsReloadRace(requestedAttempt(text) ?? text)) return SKILLS_RELOAD;
  // The picked model's own attempt only, for the same reason: ahead of the
  // sanitizer, which would otherwise relay the core's "npm i -g" advice as is.
  const codexUpdate = codexUpdateRequired(requestedAttempt(text) ?? evidence);
  if (codexUpdate) return codexUpdateSentence(codexUpdate.model, context?.model);
  // The picked model's own attempt only, and ahead of the rate limit and the
  // reason: the core tags it `overloaded`, which is the provider's trouble
  // everywhere else, and a fallback's 429 is not why the pick failed.
  if (isHostMemoryLow(requestedAttempt(text) ?? evidence)) return HOST_MEMORY_LOW;
  // Ahead of everything that reads the reason or a status: the gateway tags a
  // missing sign-in `reason=auth`, which the refused-credential rule below
  // would answer with a sentence that is false here, and its line quotes a
  // device path — a folder with 429 in its name would read as a rate limit.
  //
  // Of a chain of models, only the FIRST attempt is asked: the last step's
  // detail is the last fallback's, and a fallback with no sign-in, behind a
  // picked model that hit its allowance or a rate limit, used to outrank that
  // and name the fallback's provider as "the provider this chat is set to".
  const missing = missingCredential(requestedAttempt(text) ?? evidence);
  if (missing) {
    if (clawaiSignInFailure(text, context) === "missing") return words?.trial ? TRIAL_CLAWAI_FAILURE_TEXT : CLAWAI_SIGN_IN_SENTENCE.missing;
    const provider = missing.provider ?? context?.provider ?? providerFromRef(context?.model);
    // A trial's chat is ClawBox AI's unless the line names another provider.
    if (words?.trial && !provider?.trim()) return TRIAL_CLAWAI_FAILURE_TEXT;
    return noSignInSentence(provider);
  }
  // Ahead of the rate limit: a spent allowance also arrives as a 429, and the
  // generic "wait a minute" is exactly the wrong advice for a window that frees
  // up days from now. The refusal names which allowance and when, so say that.
  // Read off the same evidence as the rate limit: the refusal's code sits in
  // the provider's detail line when the gateway's own sentence is the generic one.
  const allowance = allowanceSentence(evidence, words);
  if (allowance) return allowance;
  // Ahead of the ClawBox AI sign-in below, which its 403 also reads as. Of a
  // chain, only where ClawBox AI was picked: a fallback's is not why it failed.
  const picked = requestedAttempt(text);
  if (words?.trial && (!picked || isClawaiProviderId(providerFromRef(picked)))
    && isTrialAiCapRefusal(`${evidence}\n${context?.code ?? ""}`)) return trialAiCapText();
  // A 429 that states the account's limit as ZERO, ahead of the rate limit it
  // also is: "wait a minute and send it again" is the advice that cannot work
  // here, however long the owner waits (src/lib/zero-quota.ts). Read off the
  // same evidence — the provider's words reach this function when the core
  // passes a short refusal through, and on the Hermes path.
  if (statesZeroRateLimit(evidence)) return zeroQuotaSentence(context, words);
  if (isFreePlanNotActivated(evidence)) {
    // Inside the Android app: no payment card and no portal (src/lib/clawbox-app.ts).
    if (inClawBoxApp()) return sayWith(words)(ACCOUNT_NOT_ACTIVE_KEY);
    const said = words?.t(FREE_PLAN_NOT_ACTIVATED_KEY);
    return `${said && said !== FREE_PLAN_NOT_ACTIVATED_KEY ? said : FREE_PLAN_NOT_ACTIVATED_TEXT} ${PORTAL_DASHBOARD_URL}`;
  }
  // A ClawBox AI sign-in the proxy refused, or an account its plan does not
  // cover: the remedy is the ClawBox AI sign-in, which the chat offers as a
  // button under this line (`chatFailureNote`).
  const clawai = clawaiSignInFailure(text, context);
  // On a trial none of them is the visitor's to sign in again, the plan's included.
  if (clawai) return words?.trial ? TRIAL_CLAWAI_FAILURE_TEXT : inClawBoxApp() ? CLAWAI_SIGN_IN_SENTENCE[clawai].replace(", or check the plan on your ClawBox account,", ",") : CLAWAI_SIGN_IN_SENTENCE[clawai];
  // Before the sanitizer: the raw rate-limit wording would itself pass the leak
  // rules ("API rate limit reached…" carries no path or handle), so without
  // this the customer would get that bare operator line instead of the calm,
  // actionable one — and a 429 buried in an otherwise unsafe string would be
  // dropped to the generic fallback, losing the one fact that explains it.
  // The picked model's own attempt: a fallback's limit is not why the pick failed.
  const planLimit = planLimitSentence(requestedAttempt(text) ?? evidence, context, words);
  if (planLimit) return planLimit;
  if (isRateLimit(evidence)) return allowanceFromUsage(context, words) ?? RATE_LIMIT;
  // Before the sanitizer for the same reason as the rate limit: "HTTP 403:
  // Invalid token" carries no path or handle, so it would otherwise pass the
  // leak rules and be relayed verbatim — which is exactly the bubble TASK-419
  // is about.
  if (isCredentialRejected(evidence) || context?.reason === "auth" || context?.reason === "auth_permanent") {
    // On a trial, a refusal that names no other provider is ClawBox AI's.
    if (words?.trial && isClawaiTurn(context) !== false) return TRIAL_CLAWAI_FAILURE_TEXT;
    return CREDENTIAL_REJECTED;
  }
  // Before the sanitizer: "Model does not support images" carries no path or
  // handle, so it would otherwise be relayed verbatim.
  if (isPictureRefused(evidence)) return PICTURE_REFUSED;
  // The gateway's reason and the provider's words beat the gateway's sentence:
  // for a reason it has no copy for, that sentence is the generic one, and
  // for one it has, ours says the same thing in the customer's terms.
  if (context) {
    const described = describeProviderFailure(context);
    if (described) return described;
  }
  if (!text || isGatewayShrug(text) || isSessionPreparationRefusal(text)) return GENERIC;
  const safe = sanitizeErrorMessage(text);
  // A message that passes the leak rules is worth showing: "Request exceeds the
  // size limit" tells the customer what to change, and replacing it with the
  // generic line would throw that away.
  // The core's own text may already say "Error:".
  return safe ? `Error: ${safe.replace(/^(?:Error:\s*)+/i, "")}` : GENERIC;
}

/** The system row a failed turn leaves in the chat: the sentence, its tone, and the button that fixes it. */
export interface ChatFailureNote {
  text: string;
  /** A fact about the owner's account (no API quota), drawn calm; absent is the red of an error. */
  variant?: "notice";
  actions?: ChatNoticeActions;
}

/**
 * The one place a failed turn becomes a chat row, for both chat surfaces and
 * the history read (src/lib/harness/openclaw-gateway-adapter.ts), so the line
 * a live error frame paints and the one a re-read restores from the box's
 * transcript are the same line. Zero quota stays calm; a ClawBox AI sign-in
 * the box can no longer use carries the button that signs in again.
 */
export function chatFailureNote(raw: unknown, context?: ChatRunFailureContext, words?: ChatFailureWords): ChatFailureNote {
  const text = describeChatFailure(raw, context, words);
  if (isAccountQuotaFailure(raw, context)) return { text, variant: "notice" };
  const clawai = clawaiSignInFailure(raw, context);
  // A trial's missing or refused connection, or its plan, is not the visitor's to sign in again.
  if (clawai && !words?.trial) return { text, actions: { signInClawai: true } };
  return { text };
}

/**
 * A turn that ENDED with nothing to show: the run finished, no error frame,
 * and neither the live `final` nor the box's transcript holds a reply. Said,
 * because a question with nothing under it reads as a box still thinking.
 */
export const EMPTY_RUN_TEXT = "No reply came back for this message — the model finished without answering. Send it again, or pick another model in the header.";

/** A picture could not be drawn, and we will not say why, because we cannot say it safely. */
const IMAGE_GENERIC = "That picture could not be made. Try again — the details stayed in this box's log.";

/**
 * Customer-facing text for a failed image generation.
 *
 * Separate from `describeChatFailure` only for its fallback sentence. The
 * shared one tells the customer to "send it again", which is the wrong remedy
 * and the wrong noun for a request that was never a message — and getting the
 * noun wrong here is how a support ticket starts with someone re-typing a
 * prompt into a chat that already has it.
 *
 * The rule above it is the same one, and it matters MORE here rather than less:
 * everything this path can report was written by us for a customer, but the
 * layers underneath it are a proxy and a filesystem, and both quote what they
 * were handed. So the sanitizer still decides.
 */
export function describeImageFailure(raw: unknown): string {
  const text = typeof raw === "string" ? raw.trim() : "";
  if (!text) return IMAGE_GENERIC;
  const safe = sanitizeErrorMessage(text);
  return safe ?? IMAGE_GENERIC;
}
