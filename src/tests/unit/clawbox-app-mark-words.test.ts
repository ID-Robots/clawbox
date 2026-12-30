// @vitest-environment jsdom
/**
 * TASK-4053: the sentences the box makes for its own pages — a chat line, a
 * backup's refusal, a sign-in's error — stop at the reason inside our Android
 * app, and are what they were in a browser.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import { backupErrorText, failureText, type BackupRefusal } from "@/components/clawkeep/model";
import { useClawaiDeviceLogin } from "@/hooks/useClawaiDeviceLogin";
import { describeChatFailure } from "@/lib/chat-error-text";
import { TRIAL_AI_CAP_TEXT } from "@/lib/clawai-allowance";
import { isClawBoxAppAgent } from "@/lib/clawbox-app";
import { capabilitiesFor, UNKNOWN_FACTS } from "@/lib/harness/capabilities";
import { HermesAdapter } from "@/lib/harness/hermes-adapter";
import { describeModelFallback } from "@/lib/model-fallback-chat";
import { translations } from "@/lib/translations";

const PHONE = "Mozilla/5.0 (Linux; Android 15; Pixel 8; wv) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36";
const inApp = (on: boolean) => vi.spyOn(window.navigator, "userAgent", "get").mockReturnValue(on ? `${PHONE} ClawBoxApp/1.0.0` : PHONE);
const LOCALES = Object.keys(translations) as (keyof typeof translations)[];
const say = (locale: keyof typeof translations) => (key: string, params?: Record<string, string | number>) => {
  let out = translations[locale][key] ?? key;
  for (const [name, value] of Object.entries(params ?? {})) out = out.replaceAll(`{${name}}`, String(value));
  return out;
};
/** Where to pay, or the word for it. */
const SELLS = /clawbox\.com|upgrade|bigger plan|extra-usage|payment card|add credit|subscribe to|check the plan|of your own/i;

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("the mark", () => {
  it("is the app's own token and nothing that only looks like it", () => {
    expect(isClawBoxAppAgent(`${PHONE} ClawBoxApp/1.0.0`)).toBe(true);
    for (const other of [PHONE, "ClawBox (https://clawbox.com, 1.0)", "NotClawBoxApp/1", "", null, undefined]) expect(isClawBoxAppAgent(other)).toBe(false);
  });
});

describe("a chat line", () => {
  const resetAt = "2026-12-29T10:00:00.000Z";
  const clawai = { provider: "clawai" };
  const lines: [string, () => string][] = [
    ["the weekly allowance", () => describeChatFailure(`HTTP 429: {"code":"weekly_limit_exceeded","resetAt":"${resetAt}"}`, clawai, { t: say("en"), locale: "en", timeZone: "UTC" })],
    ["an unnamed allowance", () => describeChatFailure(`HTTP 429: {"type":"usage_limit","resetAt":"${resetAt}"}`, clawai)],
    ["the trial's spent allowance", () => describeChatFailure("HTTP 403: trial_ai_cap_reached", undefined, { t: say("en"), locale: "en", trial: true })],
    ["a Free account with no card", () => describeChatFailure("HTTP 403: free_plan_not_activated", clawai, { t: say("en"), locale: "en" })],
    ["a plan that does not cover it", () => describeChatFailure("HTTP 402: Payment Required", clawai)],
  ];
  it.each(lines)("%s", (_what, line) => {
    inApp(false);
    const browser = line();
    expect(browser).toMatch(SELLS);
    inApp(true);
    const app = line();
    expect(app).not.toMatch(SELLS);
    expect(app).toMatch(/^(That message did not go through|This ClawBox AI account is not active yet)/);
    expect(app.length).toBeLessThan(browser.length + 5);
  });

  it("a model with no quota on the owner's own account: the reason and the switch, not where to add credit", () => {
    const answer = { handled: true, kind: "zero_quota", provider: "xai", model: "grok-4", modelLabel: "Grok 4", fallbackLabel: null } as const;
    const said: [string, () => string | null][] = [
      ["the failed turn", () => describeChatFailure("429 Too Many Requests: Requests per Minute (actual/limit): 0/0", { provider: "xai", model: "grok-4" })],
      ["the box moved the chat", () => describeModelFallback({ ...answer, fallbackLabel: "Grok 3", switched: true }, { t: say("en") })],
      ["no model of the provider runs", () => describeModelFallback({ ...answer, accountExhausted: true }, { t: say("en") })],
    ];
    for (const [what, line] of said) {
      inApp(false);
      expect(line(), what).toMatch(/add credit at console\.x\.ai/i);
      inApp(true);
      expect(line(), what).toMatch(/is not available on this \S+ account — its rate limit is 0/);
      expect(line(), what).not.toMatch(/add credit|console\.x\.ai|\{\w+\}/i);
    }
  });

  it("the trial's line already stored in a Hermes chat is shown without the shop", async () => {
    const rows = { messages: [{ role: "assistant", text: TRIAL_AI_CAP_TEXT, timestamp: 1, variant: "error" }, { role: "assistant", text: "Hello", timestamp: 2 }] };
    const read = async () => (await new HermesAdapter(capabilitiesFor("hermes", UNKNOWN_FACTS), () => ({ devicePairing: { provider: "clawai", model: "m" }, modelsReady: true, sessionKey: "desktop" }), (async () => Response.json(rows)) as unknown as typeof fetch).loadHistory({ limit: 5 })).messages.map((m) => m.text);
    inApp(false);
    expect(await read()).toEqual([TRIAL_AI_CAP_TEXT, "Hello"]);
    inApp(true);
    expect(await read()).toEqual(["That message did not go through — this trial's ClawBox AI allowance is used up.", "Hello"]);
  });
});

describe("a backup that does not fit", () => {
  const full = (neededBytes: number): BackupRefusal => ({ kind: "quota_full", neededBytes, usedBytes: 0.9e9, quotaBytes: 1e9 });
  const cases: [string, string, BackupRefusal | null][] = [
    ["clawkeep.error.largerThanPlan", "inApp.backupTooLarge", full(3e9)],
    ["clawkeep.error.noRoomFor", "inApp.backupNoRoomFor", full(0.5e9)],
    ["clawkeep.error.outOfSpace", "inApp.backupNoSpace", null],
  ];
  it.each(cases)("%s is said as %s in every language", (browser, app, refusal) => {
    for (const locale of LOCALES) {
      const starts = (key: string) => translations[locale][key].split("{")[0];
      inApp(false);
      expect(backupErrorText("quota_full", undefined, say(locale), refusal, locale)).toContain(starts(browser));
      inApp(true);
      const said = backupErrorText("quota_full", undefined, say(locale), refusal, locale);
      expect(said).toContain(starts(app));
      expect(said).not.toMatch(/\{\w+\}/);
      expect(translations[locale][app]).not.toBe(translations[locale][browser]);
    }
    expect(translations.en[app]).not.toMatch(SELLS);
  });

  it("the box's own English about a full account too", () => {
    const refused = new Error("The ClawKeep account is out of space — free some snapshots or upgrade the plan");
    inApp(false);
    expect(failureText(refused, say("en"))).toBe(refused.message);
    inApp(true);
    expect(failureText(refused, say("en"))).toBe("The ClawKeep account is out of space — free some snapshots");
    expect(failureText(new Error("Deleting snapshots will not make room for it; upgrade the plan"), say("en"))).toBe("Deleting snapshots will not make room for it");
    expect(failureText(new Error("Something else"), say("en"))).toBe("Something else");
  });
});

describe("a ClawBox AI sign-in", () => {
  // The app shows no plan picker, so a paid plan picked on an earlier visit cannot be taken back there.
  it.each([[false, "pro"], [true, "free"]] as const)("in the app: %s, asks the portal for %s", async (app, tier) => {
    inApp(app);
    const fetched = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(async () => Response.json({ user_code: "ABCD-1234", verification_url: "https://example.test", interval: 60 }));
    vi.stubGlobal("fetch", fetched);
    const { result, unmount } = renderHook(() => useClawaiDeviceLogin({ getTier: () => "pro", onComplete: vi.fn(), onError: vi.fn() }));
    await result.current.start();
    unmount();
    expect(JSON.parse(String(fetched.mock.calls[0][1].body)).tier).toBe(tier);
  });
});

describe("a ClawBox AI sign-in the portal refused", () => {
  async function errorFor(error: string) {
    const onError = vi.fn();
    vi.stubGlobal("fetch", vi.fn(async (url: unknown) => (String(url).includes("/start") ? Response.json({ user_code: "ABCD-1234", verification_url: "https://example.test", interval: 1 }) : Response.json({ status: "error", error }, { status: 402 }))));
    const { result, unmount } = renderHook(() => useClawaiDeviceLogin({ getTier: () => "pro", onComplete: vi.fn(), onError }));
    await result.current.start();
    await waitFor(() => expect(onError).toHaveBeenCalled(), { timeout: 5000 });
    unmount();
    return onError.mock.calls[0][0] as string;
  }
  // The poll route's own two sentences (src/app/setup-api/ai-models/clawai/poll/route.ts).
  it.each([
    ["This tier needs a paid subscription. Subscribe to Pro or Max in the ClawBox portal, then request a new device code.", "This tier needs a paid subscription."],
    ["ClawBox AI could not authorise this device because your account has reached its token limit. Remove an old token in the portal or upgrade your plan, then try again.", "ClawBox AI could not authorise this device because your account has reached its token limit. Remove an old token in the portal, then try again."],
  ])("%s", async (browser, app) => {
    inApp(false);
    expect(await errorFor(browser)).toBe(browser);
    inApp(true);
    expect(await errorFor(browser)).toBe(app);
  });
});

describe("a live call through ClawBox AI (TASK-3944)", () => {
  it("says what is left and what is wrong, and never where to get more", () => {
    const keys = ["limit", "limitReached", "callActive", "clawaiSignIn", "emailUnconfirmed", "tryLater"].map((key) => `call.error.${key}`)
      .concat("call.minutesLeft", "call.lastMinute", "call.settings.engineHintClawboxAi", "call.settings.engineHintClawboxAiOnly", "call.settings.voiceHintClawboxAi", "call.settings.clawboxAiMinutes", "call.settings.clawboxAiCredits");
    for (const locale of LOCALES) for (const key of keys) {
      const text = say(locale)(key);
      expect(text, `${locale} ${key}`).not.toBe(key);
      expect(text, `${locale} ${key}`).not.toMatch(SELLS);
      expect(text, `${locale} ${key}`).not.toMatch(/https?:|[$€£¥]/);
    }
  });
});
