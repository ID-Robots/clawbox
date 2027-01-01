/**
 * Where the suggested replies come from (TASK-3847): ONE separate model call
 * after the newest answer of a chat is finished, on either harness. SERVER ONLY.
 *
 * The answer itself is never touched: the call starts after it, reads the
 * conversation, and goes through the harness's own one-shot door, which has no
 * tools, no session and no transcript —
 *
 *   OpenClaw  `clawbox.replySuggestions`, the gateway method of
 *             scripts/openclaw-plugins/clawbox-reply-suggestions
 *   Hermes    the dashboard's `llm.oneshot`
 *
 * — on the account that harness already uses. On Hermes that call runs on
 * ClawBox AI, so it is made only for a chat ClawBox AI answers: with the
 * owner's own key the conversation would go to a service they did not choose
 * for it. Every failure is an empty list:
 * a chat without suggestions is an ordinary chat. Nothing is asked of a model
 * on the box: it serves the owner's chat from the same slots, and the next
 * answer would wait for this one.
 */

import * as config from "@/lib/config-store";
import { isClawboxAiUrl } from "@/lib/agent-spend";
import { checkSpendGate } from "@/lib/agent-spend-caps-server";
import { clawaiUrls } from "@/lib/agent-spend-server";
import { cloudAiLockOn } from "@/lib/feature-engine";
import { isLocalAiModelRef } from "@/lib/ai-cloud-lock-shared";
import { agentIdOfKey, mainChatKeyFor, type ChatPrincipal } from "@/lib/chat-scope";
import type { Harness } from "@/lib/harness";
import { extractText } from "@/lib/harness/openclaw-gateway-adapter";
import { hasLiveTurn } from "@/lib/harness/hermes-live-turn";
import { hermesServedByClawboxAi, withHermesStateHome } from "@/lib/harness/hermes-turn-record";
import { readTranscript } from "@/lib/harness/transcript-store";
import { CLAWAI_PROVIDER } from "@/lib/hermes-clawai";
import { hermesConfigGet, hermesConfigReadPending } from "@/lib/hermes-config-cache";
import { dashboardRpc } from "@/lib/hermes-dashboard-rpc";
import { staffHermesProfilePaths } from "@/lib/hermes-staff-profile";
import { readConfig } from "@/lib/openclaw-config";
import { openclawDefaultAgentId, rosterModel } from "@/lib/openclaw-default-agent";
import { gatewayWsCall, gatewayWsSessionCall } from "@/lib/openclaw-gateway-ws";
import { readOrgModeStrict } from "@/lib/org-mode-server";
import { normalizeProviderId } from "@/lib/provider-status";
import {
  REPLY_SUGGESTIONS_PREF,
  SUGGESTION_INSTRUCTIONS,
  parseReplySuggestions,
  suggestionInput,
  type ReplySuggestion,
  type SuggestionTurn,
} from "@/lib/reply-suggestions";
import { admitChatRequest } from "@/lib/user-limits";
import { readUserLimits } from "@/lib/user-limits-server";

/** The model's whole budget: suggestions that come later than this are no longer wanted. */
export const SUGGESTION_TIMEOUT_MS = 10_000;
const READ_TIMEOUT_MS = 3_000;
/**
 * The page asks on the answer's last frame, and the gateway may file the answer
 * and call the chat idle a moment later (9 of 40 asks were too early on
 * 2026.12.6). So a chat that is not settled is looked at again, this often and
 * this many times.
 */
const SETTLE_POLL_MS = 150;
const SETTLE_POLLS = 14;
/** Enough rows to reach the owner's question behind an answer that used many tools. */
const READ_MESSAGES = 60;

/** The newest finished answer of a chat, and what was said before it. */
interface FinishedAnswer {
  /** Names this one answer, as the page that shows it does too: asked once, and still the newest when the call is back. */
  id: string;
  turns: SuggestionTurn[];
  /** The provider that wrote it, by the harness's own record; empty when that does not say. */
  provider: string;
}

export async function replySuggestionsEnabled(): Promise<boolean> {
  const stored = await config.get(`pref:${REPLY_SUGGESTIONS_PREF}`);
  return ["1", "true", "on"].includes(String(stored ?? "").toLowerCase());
}

/**
 * Whether Hermes' one-shot goes to ClawBox AI and nowhere else. The call cannot
 * name a destination: it runs on the session titler's setting, which has its own
 * provider and address, and its own `fallback_chain` when that one refuses. An
 * empty address and chain count only when the config really said so.
 */
async function oneshotIsClawboxAi(): Promise<boolean> {
  const [provider, address, ownAddress, chain] = await Promise.all([
    hermesConfigGet("auxiliary.title_generation.provider"),
    hermesConfigGet("providers.clawai.base_url"),
    hermesConfigGet("auxiliary.title_generation.base_url"),
    hermesConfigGet("auxiliary.title_generation.fallback_chain"),
  ]);
  return provider === CLAWAI_PROVIDER && isClawboxAiUrl(address, clawaiUrls())
    && !ownAddress && !hermesConfigReadPending("auxiliary.title_generation.base_url")
    && (!chain || chain === "[]") && !hermesConfigReadPending("auxiliary.title_generation.fallback_chain");
}

/**
 * The model the call runs on in OpenClaw, as provider/model: the default agent's
 * own, else the box's. Read as the core reads it: a name with no provider can be
 * an alias, and a provider's name has no capitals.
 */
async function openclawModelRef(agentId: string): Promise<string> {
  const cfg = await readConfig();
  const defaults = (cfg.agents as { defaults?: { model?: unknown; models?: Record<string, { alias?: string } | undefined> } } | undefined)?.defaults;
  const primary = (model: unknown) => (typeof model === "string" ? model : (model as { primary?: string } | undefined)?.primary);
  const written = (primary(rosterModel(cfg, agentId)) || primary(defaults?.model) || "").trim();
  const aliased = written.includes("/") ? undefined
    : Object.entries(defaults?.models ?? {}).find(([, model]) => model?.alias?.trim().toLowerCase() === written.toLowerCase())?.[0];
  return (aliased ?? written).replace(/^[^/]+(?=\/)/, (provider) => provider.trim().toLowerCase());
}

/** Whether the box's chat is on an account the call may use: any cloud one on OpenClaw, ClawBox AI on Hermes. */
async function accountMaySuggest(harness: Harness): Promise<boolean> {
  if (harness === "hermes") return (await hermesConfigGet("model.provider")) === CLAWAI_PROVIDER && (await oneshotIsClawboxAi());
  const primary = await openclawModelRef(await openclawDefaultAgentId());
  return !!primary && !isLocalAiModelRef(primary);
}

/**
 * The provider the owner's spending cap lets the call go to, or null. Asked here
 * because neither harness does it for this call: the caps' plugins see an agent's turns.
 */
async function capAllows(harness: Harness): Promise<string | null> {
  if (harness === "hermes") return (await checkSpendGate({ runtime: harness, agentId: "default", provider: CLAWAI_PROVIDER })).allowed ? CLAWAI_PROVIDER : null;
  const agentId = await openclawDefaultAgentId();
  const [provider, ...model] = (await openclawModelRef(agentId)).split("/");
  return (await checkSpendGate({ runtime: harness, agentId, provider, model: model.join("/") })).allowed ? provider : null;
}

/** The same for one answer, by the provider that wrote it; empty is one the call's own account did not write. One not proven to be ClawBox AI on Hermes could be the owner's own key: no. */
const answerMaySuggest = (harness: Harness, provider: string) =>
  (harness === "hermes" ? provider === CLAWAI_PROVIDER : !!provider && !isLocalAiModelRef(`${provider}/model`));

/** Whether a chat on this box can have suggestions at all: what the page asks before it keeps room for them. */
export async function replySuggestionsOffered(harness: Harness): Promise<boolean> {
  try {
    return (await replySuggestionsEnabled()) && !(await cloudAiLockOn()) && (await accountMaySuggest(harness));
  } catch {
    return false;
  }
}

/** The account behind a provider's name. A Claude sign-in files its answers under a surface of its own. */
function accountOf(provider: unknown): string | null {
  const id = normalizeProviderId(typeof provider === "string" ? provider : null);
  return id === "claude-cli" ? "anthropic" : id;
}

async function newestOpenClawAnswer(sessionKey: string | null): Promise<FinishedAnswer | null> {
  const read = await gatewayWsSessionCall("chat.history", sessionKey, { limit: READ_MESSAGES, toolResultMaxChars: 1 }, { timeoutMs: READ_TIMEOUT_MS });
  const info = read.sessionInfo as { hasActiveRun?: unknown } | undefined;
  const pending = read.pendingInputs as { items?: unknown } | unknown[] | undefined;
  const waiting = Array.isArray(pending) ? pending : pending?.items;
  if (info?.hasActiveRun !== false || (Array.isArray(waiting) && waiting.length > 0)) return null;
  const rows = (Array.isArray(read.messages) ? read.messages : []) as Array<Record<string, unknown>>;
  const last = rows.at(-1);
  // "stop" is an answer that ended by itself; an error, a stop press and a cut-off are not.
  if (last?.role !== "assistant" || last.stopReason !== "stop") return null;
  // The run that wrote it: the one name the live answer's last frame has as well.
  const runOf = (row: Record<string, unknown>) => (row.__openclaw as { runId?: unknown } | undefined)?.runId;
  const run = runOf(last);
  // The call runs on the default agent's account. An answer from another one
  // (the chat's own model, a fallback, a model on the box) gets none. And only
  // the last exchange goes out, as on Hermes: an earlier one can be from another
  // account of the same name, an own DeepSeek key before ClawBox AI. Whether this
  // one is, no row says: the gateway method knows, and refuses (askModel).
  const account = accountOf((await openclawModelRef(await openclawDefaultAgentId())).split("/")[0]);
  const asked = rows.findLastIndex((row) => row.role === "user");
  return {
    id: typeof run === "string" ? run : "",
    provider: accountOf(last.provider) === account ? String(last.provider) : "",
    // "toolUse" is the assistant's word on the way to an answer, not an answer.
    // One of another run since the question may be another account's.
    turns: rows.slice(Math.max(asked, 0)).flatMap((row) => ((row.role === "user" || (row.role === "assistant" && runOf(row) === run)) && row.stopReason !== "toolUse"
      ? [{ role: row.role, text: extractText(row) }]
      : [])),
  };
}

async function newestHermesAnswer(key: string, principal: ChatPrincipal): Promise<FinishedAnswer | null> {
  if (hasLiveTurn(key)) return null;
  const rows = await readTranscript(READ_MESSAGES, key);
  const last = rows.at(-1);
  if (last?.role !== "assistant" || last.variant) return null;
  // The transcript names no provider for ClawBox AI: Hermes calls it "custom",
  // as it does the owner's own endpoint. What it BILLED for this answer tells.
  const asked = rows.findLastIndex((row) => row.role === "user");
  const askedAt = rows[asked]?.timestamp ?? Infinity;
  // A member of staff's sessions are in their own profile's store.
  const staff = !principal.isOwner && (await readOrgModeStrict()) ? staffHermesProfilePaths(principal.username)?.home : null;
  const ours = await withHermesStateHome(staff, () => hermesServedByClawboxAi(last.sessionId ?? "", last.model ?? "", askedAt));
  return {
    id: String(last.timestamp),
    provider: ours ? CLAWAI_PROVIDER : "",
    // Only the exchange that is proven. An earlier one may have been answered
    // by the owner's own endpoint, and its rows do not always say so: Hermes
    // files none for an endpoint that reports no usage.
    turns: rows.slice(Math.max(asked, 0)).flatMap((row) => (row.role === "system" || row.variant ? [] : [{ role: row.role, text: row.text }])),
  };
}

/** One model call, or null: a cap is reached, or the harness did not answer. */
async function askModel(harness: Harness, written: FinishedAnswer, input: string, signal: AbortSignal): Promise<string | null> {
  const provider = await capAllows(harness);
  if (!provider || signal.aborted) return null;
  if (harness === "hermes") {
    const answer = await dashboardRpc(
      "llm.oneshot",
      { instructions: SUGGESTION_INSTRUCTIONS, input, max_tokens: 1_000 },
      { timeoutMs: SUGGESTION_TIMEOUT_MS, signal },
    );
    const text = (answer as { text?: unknown } | null)?.text;
    return typeof text === "string" ? text : null;
  }
  const answer = await gatewayWsCall(
    "clawbox.replySuggestions",
    // The gateway finds the model by itself: it refuses when that is on another provider than the cap was asked about.
    // The agent is named: with a role installed there are several, and the gateway picks none of them by itself.
    // The run is named too: it refuses an answer not proven to be from the very account it would ask.
    { instructions: SUGGESTION_INSTRUCTIONS, input, provider, runId: written.id, answeredBy: written.provider, agentId: await openclawDefaultAgentId(), timeoutMs: SUGGESTION_TIMEOUT_MS },
    { timeoutMs: SUGGESTION_TIMEOUT_MS + 1_000, signal },
  );
  return typeof answer.text === "string" ? answer.text : null;
}

interface Ask {
  answerId: string;
  result: Promise<ReplySuggestion[]>;
  /** Pages waiting for it; when the last one leaves, a call that can be stopped is. */
  waiting: number;
  cancel: AbortController;
}

/** The last ask of each chat: a second page showing the same answer shares it instead of paying again. */
const asks = new Map<string, Ask>();
const MAX_ASKS = 100;

/**
 * The suggestions for the newest finished answer of `sessionKey` (null: this
 * person's main chat), when that is `answerId`, the answer the page shows: one
 * the page has not seen yet has none for it. Empty when there is nothing to
 * offer, whatever the reason. `signal` is the page's own: it aborts when the
 * owner sends first or leaves the chat.
 *
 * The caller has checked that the key is this person's (chat-scope.ts).
 */
export async function replySuggestionsFor(
  harness: Harness,
  principal: ChatPrincipal,
  sessionKey: string | null,
  answerId: string,
  signal: AbortSignal,
): Promise<ReplySuggestion[]> {
  try {
    if (!answerId || !(await replySuggestionsOffered(harness))) return [];
    const key = sessionKey ?? (principal.isOwner && harness === "openclaw" ? null : mainChatKeyFor(principal, harness === "hermes" ? "desktop" : "main"));
    // The gateway call runs on the default agent's account, so it answers for that agent's chats only.
    if (harness === "openclaw" && key !== null && agentIdOfKey(key) !== (await openclawDefaultAgentId())) return [];
    const newest = () => (harness === "hermes" ? newestHermesAnswer(key ?? "desktop", principal) : newestOpenClawAnswer(key));

    let answer = await newest();
    for (let i = 0; !answer && i < SETTLE_POLLS && !signal.aborted; i++) {
      await new Promise((resolve) => setTimeout(resolve, SETTLE_POLL_MS));
      answer = await newest();
    }
    if (answer?.id !== answerId || !answerMaySuggest(harness, answer.provider) || signal.aborted) return [];
    const input = suggestionInput(answer.turns);
    if (!input) return [];

    // The owner's main chat is one chat, by its key, its short one or none.
    const chat = `${harness}:${harness === "openclaw" && (key ?? "main") === "main" ? `agent:${await openclawDefaultAgentId()}:main` : key}`;
    // Read before the look-up: from there to `asks.set` nothing waits, so two pages cannot both miss.
    const limits = principal.isOwner ? null : await readUserLimits();
    if (signal.aborted) return [];

    let ask = asks.get(chat);
    if (ask?.answerId !== answer.id || ask.cancel.signal.aborted) {
      // A member's calls are counted by the owner's chat limits, beside their messages.
      if (limits && !admitChatRequest(`${principal.username} suggestions`, limits).ok) return [];
      ask?.cancel.abort();
      const cancel = new AbortController();
      ask = {
        answerId: answer.id,
        waiting: 0,
        cancel,
        result: askModel(harness, answer, input, cancel.signal).then((text) => (text ? parseReplySuggestions(text) : []), () => []),
      };
      asks.delete(chat);
      asks.set(chat, ask);
      if (asks.size > MAX_ASKS) asks.delete(asks.keys().next().value!);
    }

    const mine = ask;
    mine.waiting += 1;
    // Hermes runs a call it was handed to the end, wanted or not: it is kept for
    // whoever comes back to this answer, rather than paid for again.
    const leave = () => { if (--mine.waiting === 0 && harness !== "hermes") mine.cancel.abort(); };
    signal.addEventListener("abort", leave, { once: true });
    const suggestions = await mine.result;
    signal.removeEventListener("abort", leave);
    if (signal.aborted || suggestions.length === 0) return [];
    // The conversation may have moved on while the model wrote: only the newest answer has suggestions.
    return (await newest())?.id === answer.id ? suggestions : [];
  } catch {
    return [];
  }
}
