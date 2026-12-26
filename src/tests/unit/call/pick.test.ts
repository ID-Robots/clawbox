import { describe, expect, it } from "vitest";
import {
  CALL_ENGINE_PREFERENCES,
  isCallEnginePreference,
  liveStateFromCatalog,
  pickCallEngine,
  type CallEnginePreference,
  type CallLiveState,
} from "@/lib/call/pick";

/** Which engine a call uses, as a table: every preference on every kind of box. */

const row = (preference: CallEnginePreference, live: CallLiveState, canTranscribe: boolean, canSpeak: boolean) =>
  pickCallEngine({ preference, live, canTranscribe, canSpeak });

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

  it("never offers the engine that is not built, and never takes it as a choice", () => {
    for (const preference of CALL_ENGINE_PREFERENCES) {
      for (const live of ["ready", "no_chatgpt", "unavailable", "pending"] as const) {
        for (const canTranscribe of [true, false]) {
          for (const canSpeak of [true, false]) {
            expect(row(preference, live, canTranscribe, canSpeak).engine).not.toBe("clawbox-ai-live");
          }
        }
      }
    }
    expect(isCallEnginePreference("clawbox-ai-live")).toBe(false);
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
