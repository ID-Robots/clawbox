import { describe, expect, it } from "vitest";
import {
  isCallEnginePreference,
  liveStateFromCatalog,
  pickCallEngine,
  type CallFacts,
  type CallEnginePreference,
  type CallLiveState,
} from "@/lib/call/pick";

/** Which engine a call uses, as a table: every preference on every kind of box. */

const row = (preference: CallEnginePreference, live: CallLiveState, canTranscribe: boolean, canSpeak: boolean, clawboxAi?: CallFacts["clawboxAi"]) =>
  pickCallEngine({ preference, live, clawboxAi, canTranscribe, canSpeak });

describe("the pick rule", () => {
  it.each<[CallEnginePreference, CallLiveState, boolean, boolean, string | null, string | null]>([
    // preference, live, transcribes, speaks → engine, reason
    ["auto", "ready", true, true, "openclaw-live", null],
    ["auto", "ready", false, false, "openclaw-live", null],
    ["auto", "no_chatgpt", true, true, "simple", null],
    ["auto", "no_chatgpt", false, true, null, "no_engine"],
    ["auto", "no_chatgpt", true, false, null, "no_engine"],
    ["auto", "unavailable", true, true, "simple", null], // Hermes, or a gateway that did not answer
    ["auto", "unavailable", false, false, null, "no_engine"],
    ["auto", "pending", true, true, null, null], // decided once the gateway has answered
    ["openclaw-live", "ready", true, true, "openclaw-live", null],
    ["openclaw-live", "no_chatgpt", true, true, null, "chatgpt_required"], // never swapped in silence
    ["openclaw-live", "unavailable", true, true, null, "chatgpt_required"],
    ["openclaw-live", "pending", true, true, null, null],
    ["simple", "ready", true, true, "simple", null],
    ["simple", "pending", true, true, "simple", null], // needs nothing from the gateway's catalog
    ["simple", "ready", false, true, null, "no_engine"],
    ["simple", "ready", true, false, null, "no_engine"],
  ])("%s, live %s, transcribes %s, speaks %s → %s (%s)", (preference, live, canTranscribe, canSpeak, engine, reason) => {
    expect(row(preference, live, canTranscribe, canSpeak)).toEqual({ engine, reason });
  });

  const ready = { available: true, reason: null };
  const usedUp = { available: false, reason: "limit" } as const;

  it("changes nothing about a call where ClawBox AI has none to give: no service, one that says no, one still being asked", () => {
    const lives = ["ready", "no_chatgpt", "unavailable", "pending"] as const;
    for (const preference of ["auto", "openclaw-live", "simple"] as const) for (const live of lives) for (const hears of [true, false]) for (const speaks of [true, false]) {
      const today = row(preference, live, hears, speaks);
      expect(today.engine).not.toBe("clawbox-ai-live");
      expect(row(preference, live, hears, speaks, usedUp)).toEqual(today);
      // Being asked, it may only keep "there is no engine" from being said too early.
      expect(row(preference, live, hears, speaks, null)).toEqual(today.reason === "no_engine" && preference === "auto" ? { engine: null, reason: null } : today);
    }
  });

  it.each<[CallEnginePreference, CallLiveState, CallFacts["clawboxAi"], string | null, string | null]>([
    ["auto", "ready", ready, "openclaw-live", null],
    ["auto", "pending", ready, null, null],
    ["auto", "no_chatgpt", ready, "clawbox-ai-live", null],
    ["auto", "unavailable", ready, "clawbox-ai-live", null], // Hermes
    ["openclaw-live", "no_chatgpt", ready, null, "chatgpt_required"],
    ["simple", "no_chatgpt", ready, "simple", null],
    ["clawbox-ai-live", "ready", ready, "clawbox-ai-live", null],
    ["clawbox-ai-live", "ready", usedUp, null, "limit"], // the owner's choice is never swapped in silence
    ["clawbox-ai-live", "ready", null, null, null],
    ["clawbox-ai-live", "ready", undefined, null, "try_later"],
  ])("%s, ChatGPT %s, ClawBox AI %o → %s (%s)", (preference, live, clawboxAi, engine, reason) => {
    expect(row(preference, live, true, true, clawboxAi)).toEqual({ engine, reason });
  });

  it("names the sign-in for the owner's choice on a box without one", () => {
    const facts: CallFacts = { preference: "clawbox-ai-live", live: "ready", linked: false, canTranscribe: false, canSpeak: true };
    expect(pickCallEngine(facts)).toEqual({ engine: null, reason: "clawai_sign_in" });
    expect(pickCallEngine({ ...facts, preference: "auto" })).toEqual({ engine: "openclaw-live", reason: null });
  });

  it("knows the choices there are", () => {
    expect(["auto", "openclaw-live", "clawbox-ai-live", "simple", "other", 7].map(isCallEnginePreference)).toEqual([true, true, true, true, false, false]);
  });
});

describe("what talk.catalog says", () => {
  const provider = { id: "openai", authRoute: "chatgpt-sign-in", models: ["gpt-realtime", "gpt-live-1.1-codex"] };
  const catalog = (realtime: object) => ({ modes: ["realtime"], realtime });

  it("is ready with ChatGPT sign-in and the model on the list", () => {
    expect(liveStateFromCatalog(catalog({ ready: true, activeProvider: "openai", providers: [provider] }))).toBe("ready");
  });

  it.each([
    ["not ready", { ready: false, activeProvider: "openai", providers: [provider] }],
    ["another provider is active", { ready: true, activeProvider: "google", providers: [provider] }],
    ["signed in with a key", { ready: true, activeProvider: "openai", providers: [{ ...provider, authRoute: "api-key" }] }],
    ["no word on the sign-in", { ready: true, activeProvider: "openai", providers: [{ ...provider, authRoute: undefined }] }],
    ["the model is missing", { ready: true, activeProvider: "openai", providers: [{ ...provider, models: ["gpt-realtime"] }] }],
    ["no providers", { ready: true, activeProvider: "openai" }],
  ])("is not: %s", (_why, realtime) => {
    expect(liveStateFromCatalog(catalog(realtime))).toBe("no_chatgpt");
  });

  it("is not on an answer of another shape", () => {
    for (const answer of [null, undefined, "x", [], {}, { realtime: null }]) expect(liveStateFromCatalog(answer)).toBe("no_chatgpt");
  });
});
