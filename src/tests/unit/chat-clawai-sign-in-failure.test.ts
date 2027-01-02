import { describe, expect, it } from "vitest";
import type { ChatMessage } from "@/lib/chat-history-cache";
import {
  chatFailureNote,
  clawaiSignInFailure,
  describeChatFailure,
  EMPTY_RUN_TEXT,
  TRIAL_CLAWAI_FAILURE_TEXT,
} from "@/lib/chat-error-text";
import { RunFailureLedger } from "@/lib/chat-run-failure";
import { TRIAL_AI_CAP_TEXT } from "@/lib/clawai-allowance";
import { projectGatewayHistory } from "@/lib/harness/openclaw-gateway-adapter";
import { CLAWBOX_BUY_URL } from "@/lib/trial-banner";
import { translations } from "@/lib/translations";
import {
  isAckOnlyReply,
  isEmptyReply,
  mergeRestoredTranscript,
  withEmptyRunNote,
} from "@/lib/chat-transcript-reconcile";

// A ClawBox AI box whose sign-in the gateway could not use (2026-10-30): an
// older device login left an expired sign-in at `deepseek:default`, the
// re-login could not replace it, and every turn ended on this error. The chat
// showed the owner's "хей" and nothing under it — the live line went up, the
// push for the stored row below re-read the transcript, and the re-read
// dropped both. Both shapes are what the pinned gateway sent on a board.
const RUN_ID = "3eaea7b3-9c7c-4e7a-810a-ab98470852a3";
const NO_KEY_ERROR =
  'No API key found for provider "deepseek". Auth store: /home/clawbox/.openclaw/agents/main/agent/openclaw-agent.sqlite '
  + "(agentDir: /home/clawbox/.openclaw/agents/main/agent). Configure an API key (openclaw models auth paste-api-key "
  + "--provider deepseek; add --agent <id> for a non-default agent) or copy only portable static auth profiles from "
  + "the main agentDir. | missing-provider-auth";
const STORED_FAILURE_ROW = {
  role: "custom",
  customType: "run-failed-before-reply",
  content: `Your request couldn't be completed: ${NO_KEY_ERROR}`,
  display: true,
  timestamp: 1793374114575,
  __openclaw: { id: "b64568fd-bf42-4cbd-80b2-fd9397e1e045", seq: 2, runId: RUN_ID },
};
const USER_ROW = {
  role: "user",
  content: [{ type: "text", text: "хей" }],
  timestamp: 1793374114000,
  idempotencyKey: `${RUN_ID}:user`,
};
// The ClawBox AI proxy's refusal of a token it does not know, as it answers it.
const PROXY_403 = 'HTTP 403: {"error":{"message":"Invalid token","type":"auth_error","code":"invalid_token"}}';

describe("a ClawBox AI turn the box's sign-in cannot serve", () => {
  it("names the missing sign-in as ClawBox AI's and offers to sign in again", () => {
    expect(clawaiSignInFailure(NO_KEY_ERROR)).toBe("missing");
    const note = chatFailureNote(NO_KEY_ERROR);
    expect(note.text).toMatch(/no working ClawBox AI sign-in/);
    expect(note.text).toMatch(/Sign in to ClawBox AI again/);
    expect(note.actions).toEqual({ signInClawai: true });
    // An error, not the calm zero-quota notice.
    expect(note.variant).toBeUndefined();
    // Never the operator's line: no path, no CLI, no core provider id.
    expect(note.text).not.toMatch(/\/home\/|openclaw|paste-api-key|deepseek/i);
  });

  it("reads the proxy's 403 on a ClawBox AI turn as a refused sign-in", () => {
    const context = { provider: "deepseek", model: "deepseek/deepseek-v4-flash" };
    expect(clawaiSignInFailure(PROXY_403, context)).toBe("rejected");
    expect(chatFailureNote(PROXY_403, context)).toEqual({
      text: expect.stringMatching(/ClawBox AI is not accepting this box's sign-in/),
      actions: { signInClawai: true },
    });
    // The proxy's own refusal code names ClawBox AI even when no frame did.
    expect(clawaiSignInFailure(PROXY_403)).toBe("rejected");
    // The gateway's auth reason on a ClawBox AI model, with no words at all.
    expect(clawaiSignInFailure("", { model: "deepseek/deepseek-v4-flash", reason: "auth" })).toBe("rejected");
  });

  it("reads a 402 or a lapsed plan on a ClawBox AI turn as the subscription", () => {
    const context = { provider: "deepseek" };
    expect(clawaiSignInFailure("HTTP 402: Payment Required", context)).toBe("subscription");
    expect(clawaiSignInFailure('{"error":{"code":"subscription_expired"}}', context)).toBe("subscription");
    expect(describeChatFailure("HTTP 402: Payment Required", context)).toMatch(/plan does not cover this/);
    expect(chatFailureNote("HTTP 402: Payment Required", context).actions).toEqual({ signInClawai: true });
  });

  it("leaves every other provider's failure, and every other ClawBox AI failure, as it was", () => {
    // Another provider with no sign-in: its own sentence, no ClawBox AI button.
    const anthropic = 'No API key found for provider "anthropic". | missing-provider-auth';
    expect(clawaiSignInFailure(anthropic)).toBeNull();
    expect(chatFailureNote(anthropic)).toEqual({ text: expect.stringMatching(/Anthropic/) });
    // The standard OAuth bearer error is any signed-in provider's, not ClawBox
    // AI's: without a provider to go on, only the proxy's whole envelope names it.
    expect(clawaiSignInFailure('HTTP 401: {"error":"invalid_token","error_description":"The access token expired"}')).toBeNull();
    expect(clawaiSignInFailure("HTTP 401: missing_token")).toBeNull();
    expect(clawaiSignInFailure('403 {"error":{"type":"auth_error","code":"invalid_token"}}')).toBe("rejected");
    // Another provider's 403 is not ClawBox AI's.
    expect(clawaiSignInFailure("HTTP 403: Invalid token", { provider: "openai" })).toBeNull();
    expect(clawaiSignInFailure("HTTP 403: Invalid token")).toBeNull();
    // A ClawBox AI rate limit is a wait, not a sign-in.
    expect(clawaiSignInFailure("429 Too Many Requests: rate limit reached", { provider: "deepseek" })).toBeNull();
    // A zero quota stays the calm notice, with no sign-in button.
    const zero = "429 Too many requests. Requests per Minute (actual/limit): 0/0.";
    expect(chatFailureNote(zero, { provider: "xai", model: "xai/grok-4.6" })).toMatchObject({ variant: "notice" });
    expect(chatFailureNote(zero, { provider: "xai" }).actions).toBeUndefined();
  });

  it("says a Free account needs a verified card, with the portal link and no sign-in button (TASK-3020)", () => {
    const line = "Free ClawBox AI needs a verified payment card in your ClawBox portal. Nothing is charged. https://clawbox.com/portal/dashboard";
    const body = '{"valid":false,"error":"Free plan not activated: add a card in the portal","code":"free_plan_not_activated"}';
    for (const [raw, context] of [
      // The code in the provider's detail line, under the gateway's own shrug.
      ["The agent run failed before producing a reply.", { provider: "deepseek", reason: "auth", detail: `HTTP 403: ${body}` }],
      // The portal's words only, as an SDK keeps them from a string `error`.
      ['402 "Free plan not activated: add a card in the portal"', { provider: "deepseek", reason: "billing" }],
      // The body as the Hermes adapter relays it, with no context at all.
      [`Error code: 403 - ${body}`, undefined],
      // The code alone, underscores escaped as OpenClaw's history writes them.
      ['HTTP 403: {"code":"free\\_plan\\_not\\_activated"}', undefined],
    ] as const) {
      expect(describeChatFailure(raw, context)).toBe(line);
      expect(chatFailureNote(raw, context)).toEqual({ text: line });
    }
  });

  it("says the refused sign-in in the owner's language (TASK-4319)", () => {
    const english = translations.en["chat.modelUnavailableClawaiRefused"];
    expect(describeChatFailure(PROXY_403)).toBe(english);
    for (const locale of ["bg", "de", "es", "fr", "it", "ja", "nl", "sv", "zh"] as const) {
      const line = translations[locale]["chat.modelUnavailableClawaiRefused"];
      expect(line, locale).toBeTruthy();
      expect(line, locale).not.toBe(english);
      expect(describeChatFailure(PROXY_403, undefined, { t: (key: string) => translations[locale][key] ?? key, locale })).toBe(line);
    }
  });

  it("says the verified-card line in the owner's language, with the same portal link (TASK-3020)", () => {
    const raw = 'Error code: 403 - {"valid":false,"error":"Free plan not activated: add a card in the portal","code":"free_plan_not_activated"}';
    const english = translations.en["paidGate.freePlanNeedsCard"];
    for (const locale of ["bg", "de", "es", "fr", "it", "ja", "nl", "sv", "zh"] as const) {
      const line = translations[locale]["paidGate.freePlanNeedsCard"];
      expect(line, locale).not.toBe(english);
      const words = { t: (key: string) => translations[locale][key] ?? key, locale };
      expect(describeChatFailure(raw, undefined, words)).toBe(`${line} https://clawbox.com/portal/dashboard`);
    }
  });
});

// A trial ClawBox (TASK-3377): the claim set ClawBox AI up, and the visitor has
// no sign-in of their own to repair. Every case beside its physical twin.
describe("on a trial ClawBox", () => {
  const trial = { t: (key: string) => key, locale: "en", trial: true };
  const physical = { t: (key: string) => key, locale: "en" };
  const notTheirs = (text: string) => {
    expect(text).toBe(TRIAL_CLAWAI_FAILURE_TEXT);
    expect(text).not.toMatch(/sign in|Settings|Providers/i);
  };

  it("says a missing or refused ClawBox AI connection plainly, with no sign-in button", () => {
    for (const [raw, context] of [
      // The gateway's missing credential, with and without the run's frames.
      [NO_KEY_ERROR, undefined],
      [NO_KEY_ERROR, { provider: "deepseek", reason: "auth" }],
      // The proxy's 403: on an error frame, and as the Hermes / send-ack text alone.
      [PROXY_403, { provider: "deepseek", model: "deepseek/deepseek-v4-flash" }],
      [PROXY_403, undefined],
      // The gateway's auth reason on a ClawBox AI model, with no words at all.
      ["", { model: "deepseek/deepseek-v4-flash", reason: "auth" }],
    ] as const) {
      const note = chatFailureNote(raw, context, trial);
      notTheirs(note.text);
      expect(note.actions).toBeUndefined();
      // The physical twin: the sign-in sentence and its button, as before.
      expect(chatFailureNote(raw, context, physical)).toEqual(chatFailureNote(raw, context));
      expect(chatFailureNote(raw, context, physical).actions).toEqual({ signInClawai: true });
      expect(chatFailureNote(raw, context, physical).text).toMatch(/Sign in to ClawBox AI again in Settings, under AI/);
    }
  });

  it("reads a 401/403 or a missing sign-in that names no provider as ClawBox AI's", () => {
    for (const raw of ["HTTP 403: Invalid token", "401 Unauthorized", "Missing API key for the selected provider"]) {
      notTheirs(describeChatFailure(raw, undefined, trial));
      expect(chatFailureNote(raw, undefined, trial)).toEqual({ text: TRIAL_CLAWAI_FAILURE_TEXT });
      // Physical: the reconnect / connect sentence that names Settings, as before.
      expect(describeChatFailure(raw, undefined, physical)).toBe(describeChatFailure(raw));
      expect(describeChatFailure(raw, undefined, physical)).toMatch(/in Settings, under AI/);
    }
  });

  it("leaves another provider's sign-in failure as it was", () => {
    const anthropic = 'No API key found for provider "anthropic". | missing-provider-auth';
    expect(chatFailureNote(anthropic, undefined, trial)).toEqual(chatFailureNote(anthropic));
    expect(describeChatFailure("HTTP 403: Invalid token", { provider: "openai" }, trial))
      .toBe(describeChatFailure("HTTP 403: Invalid token", { provider: "openai" }));
  });

  it("says a plan ClawBox AI refused plainly too, with no sign-in button", () => {
    const note = chatFailureNote("HTTP 402: Payment Required", { provider: "deepseek" }, trial);
    notTheirs(note.text);
    expect(note.actions).toBeUndefined();
    // The physical twin: the plan sentence and its sign-in button, as before.
    expect(chatFailureNote("HTTP 402: Payment Required", { provider: "deepseek" }, physical))
      .toEqual(chatFailureNote("HTTP 402: Payment Required", { provider: "deepseek" }));
    expect(chatFailureNote("HTTP 402: Payment Required", { provider: "deepseek" }, physical).actions).toEqual({ signInClawai: true });
  });

  it("leaves the allowance, rate-limit, zero-quota and verified-card lines as they were", () => {
    for (const [raw, context] of [
      ['HTTP 429: {"error":{"type":"usage_limit","code":"weekly_limit_exceeded"}}', { provider: "deepseek" }],
      ["429 Too Many Requests: rate limit reached", { provider: "deepseek" }],
      ["429 Too many requests. Requests per Minute (actual/limit): 0/0.", { provider: "deepseek" }],
      ['Error code: 403 - {"code":"free_plan_not_activated"}', undefined],
    ] as const) {
      expect(chatFailureNote(raw, context, trial)).toEqual(chatFailureNote(raw, context, physical));
    }
  });

  // The trial's AI allowance is spent (TASK-4016): the proxy's 403, as each
  // pinned runtime hands it on. Neither line carries the code.
  const CAP_MESSAGE = "ClawBox AI is paused: this trial's EUR 5 of AI usage is used up. Order your ClawBox (https://clawbox.com) or choose a plan in the portal (https://clawbox.com/portal/dashboard) to keep going.";
  const OPENCLAW_AUTH_COPY = "⚠️ Couldn't sign in to the AI service. Sign in again under Models in the OpenClaw app or run `openclaw configure`.";
  /** The frames one refused OpenClaw turn sent (2026.12.6), folded as the chat folds them. */
  const openclawTurn = (detail: string, providerErrorCode?: string) => {
    const observation = { provider: "deepseek", model: "deepseek-v4-flash", failoverReason: "auth", ...(providerErrorCode ? { providerErrorCode } : {}), httpStatus: 403 };
    const ledger = new RunFailureLedger();
    if (detail) ledger.observe({ runId: RUN_ID, stream: "lifecycle", data: { phase: "fallback_step", fallbackStepFromModel: "deepseek/deepseek-v4-flash", fallbackStepFromFailureReason: "auth", fallbackStepFromFailureDetail: detail } });
    ledger.observe({ runId: RUN_ID, stream: "lifecycle", data: { phase: "error", errorObservation: observation, error: OPENCLAW_AUTH_COPY } });
    const { errorMessage, context } = ledger.settleError({ runId: RUN_ID, state: "error", errorMessage: OPENCLAW_AUTH_COPY, errorDetail: observation });
    return [errorMessage, context] as const;
  };
  const SPENT = [
    ["OpenClaw, the words in the failure detail", ...openclawTurn(`403 ${CAP_MESSAGE}`)],
    ["OpenClaw, the code alone", ...openclawTurn("", "trial_ai_cap_reached")],
    ["Hermes, the message alone", `HTTP 403: ${CAP_MESSAGE}`, undefined],
    ["Hermes, another amount", `HTTP 403: ${CAP_MESSAGE.replace("EUR 5 ", "EUR 2.50 ")}`, undefined],
    ["Hermes, an amount with a space in it", `HTTP 403: ${CAP_MESSAGE.replace("EUR 5 ", "EUR 1 000 ")}`, undefined],
    ["Hermes, as the box's chat route passes it on", "HTTP 403: trial_ai_cap_reached", undefined],
  ] as const;

  it.each(SPENT)("says the trial's AI allowance is used up, with the order link — %s", (_shape, raw, context) => {
    const note = chatFailureNote(raw, context, trial);
    expect(note).toEqual({ text: TRIAL_AI_CAP_TEXT });
    expect(note.text).toContain("allowance is used up");
    expect(note.text.endsWith(` ${CLAWBOX_BUY_URL}`)).toBe(true);
    expect(note.text).not.toMatch(/try again|sign in|Settings/i);
  });

  it("keeps the same refusal as it was on a ClawBox that is not a trial", () => {
    for (const [shape, raw, context] of SPENT.slice(0, 5)) {
      expect(chatFailureNote(raw, context, physical), shape).toEqual(context
        ? { text: expect.stringMatching(/ClawBox AI is not accepting this box's sign-in any more/), actions: { signInClawai: true } }
        : { text: "That message did not go through. Send it again — the details stayed in this box's log." });
    }
  });

  // After a refusal the pinned core holds the provider and answers the next
  // turns itself, without the proxy's words or its code (captured on a board).
  it("says so again for the message OpenClaw refuses itself while it holds the provider, and only then", () => {
    const spent = { state: "error", errorMessage: OPENCLAW_AUTH_COPY, errorDetail: { provider: "deepseek", model: "deepseek-v4-flash", failoverReason: "auth", providerErrorCode: "trial_ai_cap_reached" } };
    const refusedToken = { ...spent, errorDetail: { ...spent.errorDetail, providerErrorCode: "invalid_token" } };
    const held = (provider = "deepseek") => ({ state: "error", errorMessage: `All models failed (1): ${provider}/m: Provider ${provider} has auth issue (skipping all models) (auth)` });
    const inlineHeld = { state: "error", errorMessage: 'Inline API key for provider "deepseek" is temporarily disabled after a provider auth/billing failure. Retry after about 1 minute, or switch to a different auth profile/API key.' };
    /** The last frame's line, after the ones before it in the same chat. */
    const lastLine = (words: typeof physical, ...frames: Array<Record<string, unknown>>) => {
      const ledger = new RunFailureLedger();
      return frames.map((frame, i) => {
        const { errorMessage, context } = ledger.settleError({ runId: `run-${i}`, ...frame });
        return chatFailureNote(errorMessage, context, words);
      }).pop();
    };
    expect(lastLine(trial, spent, held())).toEqual({ text: TRIAL_AI_CAP_TEXT });
    expect(lastLine(trial, spent, inlineHeld, held())).toEqual({ text: TRIAL_AI_CAP_TEXT });
    // No spent allowance before it, a refused token since, another provider's hold: as before.
    expect(lastLine(trial, held())?.text).not.toContain("allowance is used up");
    expect(lastLine(trial, spent, refusedToken, held())).toEqual(lastLine(trial, held()));
    expect(lastLine(trial, spent, held("openai"))).toEqual(lastLine(trial, held("openai")));
    expect(lastLine(physical, spent, held())).toEqual(lastLine(physical, held()));
    // Another provider in between, failing or answering, does not end the hold.
    const otherFailed = { state: "error", errorMessage: "429 Too Many Requests", errorDetail: { provider: "openai", model: "gpt-6.2-astra", failoverReason: "rate_limit" } };
    expect(lastLine(trial, spent, otherFailed, held())).toEqual({ text: TRIAL_AI_CAP_TEXT });
    // Refused as the picked model of a chain, whose frame names the fallback that failed last.
    const spentThenFallback = { ...otherFailed, errorMessage: `All models failed (2): deepseek/m: 403 ${CAP_MESSAGE} (auth) | openai/m: 429 Too Many Requests (rate_limit)` };
    expect(lastLine(trial, spentThenFallback, held())).toEqual({ text: TRIAL_AI_CAP_TEXT });
    expect(lastLine(trial, spentThenFallback, held("openai"))).toEqual(lastLine(trial, held("openai")));
    const ledger = new RunFailureLedger();
    ledger.settleError({ runId: "a", ...spent });
    ledger.settle({ runId: "b", state: "final" });
    const { errorMessage, context } = ledger.settleError({ runId: "c", ...held() });
    expect(chatFailureNote(errorMessage, context, trial)).toEqual({ text: TRIAL_AI_CAP_TEXT });
  });

  it("answers for the picked model when ClawBox AI was only its fallback", () => {
    const chain = (...attempts: string[]) => `All models failed (${attempts.length}): ${attempts.join(" | ")}`;
    const limited = "openai/gpt-6.2-astra: 429 Too Many Requests (rate_limit)";
    const capped = `deepseek/deepseek-v4-flash: 403 ${CAP_MESSAGE} (auth)`;
    const last = { provider: "deepseek", model: "deepseek-v4-flash", reason: "auth", code: "trial_ai_cap_reached" };
    const note = chatFailureNote(chain(limited, capped), last, trial);
    expect(note.text).not.toContain("allowance is used up");
    expect(note).toEqual(chatFailureNote("429 Too Many Requests", { provider: "openai", reason: "rate_limit" }, trial));
    // ClawBox AI picked, whatever its fallback died of.
    expect(chatFailureNote(chain(capped, limited), { provider: "openai", reason: "rate_limit" }, trial)).toEqual({ text: TRIAL_AI_CAP_TEXT });
  });

  it("does not take a trial's other 403s for the spent allowance", () => {
    for (const [raw, context] of [
      ["HTTP 403: Invalid token", undefined],
      [PROXY_403, undefined],
      [PROXY_403, { provider: "deepseek", reason: "auth" }],
      openclawTurn("403 Invalid token", "invalid_token"),
      openclawTurn("403 Forbidden"),
    ] as const) {
      expect(chatFailureNote(raw, context, trial)).toEqual({ text: TRIAL_CLAWAI_FAILURE_TEXT });
    }
  });

  it("words the box's stored copy of the failure the same way when the read is a trial's", () => {
    const { messages } = projectGatewayHistory([USER_ROW, STORED_FAILURE_ROW], { items: [] }, { failureWords: trial });
    expect(messages[1]).toEqual({ role: "system", text: TRIAL_CLAWAI_FAILURE_TEXT, timestamp: STORED_FAILURE_ROW.timestamp, failedRun: RUN_ID });
    const twin = projectGatewayHistory([USER_ROW, STORED_FAILURE_ROW], { items: [] }, { failureWords: physical });
    expect(twin.messages[1].actions).toEqual({ signInClawai: true });
  });
});

describe("the box's own record of a failed run, read back", () => {
  it("becomes the chat's failure line, tagged with its run", () => {
    const { messages } = projectGatewayHistory([USER_ROW, STORED_FAILURE_ROW], { items: [] });
    expect(messages).toHaveLength(2);
    expect(messages[0]).toMatchObject({ role: "user", text: "хей" });
    expect(messages[1]).toEqual({
      role: "system",
      text: chatFailureNote(NO_KEY_ERROR).text,
      timestamp: STORED_FAILURE_ROW.timestamp,
      failedRun: RUN_ID,
      actions: { signInClawai: true },
    });
  });

  it("is worded by the chat's translator when the read is handed one", () => {
    const words = { t: (key: string) => (key === "chat.allowanceWeekly" ? "ПОЛЗВАНЕТО Е ИЗЧЕРПАНО" : key), locale: "bg" };
    const allowance = {
      ...STORED_FAILURE_ROW,
      content: `Your request couldn't be completed: 429 {"error":{"type":"usage_limit","code":"weekly_limit_exceeded"}}`,
    };
    const { messages } = projectGatewayHistory([USER_ROW, allowance], { items: [] }, { failureWords: words });
    expect(messages[1].text).toMatch(/ПОЛЗВАНЕТО Е ИЗЧЕРПАНО/);
  });

  it("drops the rows that are not a shown failure", () => {
    const hidden = { ...STORED_FAILURE_ROW, display: false };
    const other = { ...STORED_FAILURE_ROW, customType: "compaction-summary" };
    const { messages } = projectGatewayHistory([USER_ROW, hidden, other], { items: [] });
    expect(messages.map((m) => m.role)).toEqual(["user"]);
  });
});

describe("a failed turn's line across a history re-read", () => {
  const question: ChatMessage = { role: "user", text: "хей", timestamp: 1, idempotencyKey: RUN_ID };
  const liveLine: ChatMessage = {
    role: "system", text: "live words", timestamp: 2, failedRun: RUN_ID, actions: { signInClawai: true },
  };

  it("stays in the mascot chat when the read does not hold it", () => {
    const merged = mergeRestoredTranscript([question, liveLine], [{ ...question }], { keepFailureNotes: true });
    expect(merged.map((m) => m.text)).toEqual(["хей", "live words"]);
  });

  it("is not shown beside the box's stored copy of the same failure — the live line, worded with the run's context, stands in for it", () => {
    // The stored row carries the error alone: a proxy 403 read back from it
    // is the generic reconnect sentence, with no ClawBox AI button.
    const stored: ChatMessage = { role: "system", text: "stored words", timestamp: 3, failedRun: RUN_ID };
    const later: ChatMessage = { role: "user", text: "още", timestamp: 4 };
    for (const opts of [{ keepFailureNotes: true }, { keepLocalNotes: true }]) {
      const merged = mergeRestoredTranscript([question, liveLine], [{ ...question }, stored, later], opts);
      expect(merged.map((m) => m.text)).toEqual(["хей", "live words", "още"]);
      expect(merged[1].actions).toEqual({ signInClawai: true });
    }
  });

  it("keeps the mascot chat's other notes out of the carry, as before", () => {
    const stopped: ChatMessage = { role: "system", text: "Stopped.", timestamp: 2, variant: "stopped" };
    const merged = mergeRestoredTranscript([question, stopped], [{ ...question }], { keepFailureNotes: true });
    expect(merged.map((m) => m.text)).toEqual(["хей"]);
  });
});

describe("a run that ended with nothing", () => {
  const note = { role: "system" as const, text: EMPTY_RUN_TEXT, timestamp: 9, failedRun: RUN_ID, variant: "notice" as const };
  const question: ChatMessage = { role: "user", text: "хей", timestamp: 1, idempotencyKey: RUN_ID };

  it("is told apart from an ack that promises a reply", () => {
    expect(isEmptyReply({ text: "", images: [], audio: [], files: [] })).toBe(true);
    expect(isEmptyReply({ text: "  ", images: [], audio: [], files: [] })).toBe(true);
    expect(isAckOnlyReply({ text: "Sent.", images: [], audio: [], files: [] })).toBe(true);
    expect(isEmptyReply({ text: "Sent.", images: [], audio: [], files: [] })).toBe(false);
    expect(isEmptyReply({ text: "", images: ["/setup-api/chat/media?p=a.png"], audio: [], files: [] })).toBe(false);
  });

  it("gets a line under its question when the re-read found nothing either", () => {
    expect(withEmptyRunNote([question], note)).toEqual([question, note]);
  });

  it("gets none when anything answered the question, or a newer question is up", () => {
    const reply: ChatMessage = { role: "assistant", text: "Здрасти!", timestamp: 3 };
    expect(withEmptyRunNote([question, reply], note)).toEqual([question, reply]);
    const failure: ChatMessage = { role: "system", text: "failed", timestamp: 3, failedRun: RUN_ID };
    expect(withEmptyRunNote([question, failure], note)).toEqual([question, failure]);
    const newer: ChatMessage = { role: "user", text: "още", timestamp: 4, idempotencyKey: "another-run" };
    expect(withEmptyRunNote([question, newer], note)).toEqual([question, newer]);
  });
});
