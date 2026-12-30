import { describe, expect, it } from "vitest";
import {
  callDurationMs,
  callReducer,
  claimCallLine,
  formatCallTimer,
  IDLE_CALL,
  isCallLive,
  type CallAction,
  type CallPhase,
  type CallState,
} from "@/lib/call/call-state";

/** The whole table of the call contract: what every action does in every phase. */

const at = (phase: CallPhase, extra: Partial<CallState> = {}): CallState => ({ ...IDLE_CALL, phase, startedAt: 1_000, ...extra });
const LIVE: CallPhase[] = ["connecting", "listening", "speaking", "working"];
const NOT_LIVE: CallPhase[] = ["idle", "ended", "error"];

describe("a call's phases", () => {
  it("starts only from idle, and the timer from the press", () => {
    expect(callReducer(IDLE_CALL, { type: "press", at: 5_000 })).toEqual({ ...IDLE_CALL, phase: "connecting", startedAt: 5_000 });
    for (const phase of [...LIVE, "ended", "error"] as CallPhase[]) {
      const state = at(phase);
      expect(callReducer(state, { type: "press", at: 9_000 })).toBe(state);
    }
  });

  it("leaves connecting only through ready, never on an engine's early state", () => {
    expect(callReducer(at("connecting"), { type: "ready" }).phase).toBe("listening");
    for (const state of ["listening", "speaking", "working"] as const) {
      expect(callReducer(at("connecting"), { type: "engine", state }).phase).toBe("connecting");
    }
    for (const phase of ["idle", "listening", "speaking", "working", "ended", "error"] as CallPhase[]) {
      const state = at(phase);
      expect(callReducer(state, { type: "ready" })).toBe(state);
    }
  });

  it("moves between listening, speaking and working in every direction", () => {
    const states = ["listening", "speaking", "working"] as const;
    for (const from of states) {
      for (const to of states) {
        const state = at(from);
        const next = callReducer(state, { type: "engine", state: to });
        expect(next.phase).toBe(to);
        if (from === to) expect(next).toBe(state);
      }
    }
    for (const phase of NOT_LIVE) {
      const state = at(phase);
      expect(callReducer(state, { type: "engine", state: "speaking" })).toBe(state);
    }
  });

  it("ends from every live phase, with why, and drops the flags", () => {
    for (const phase of LIVE) {
      for (const reason of ["hangup", "closed", "pagehide", "signed_out", "time_limit"] as const) {
        const next = callReducer(at(phase, { muted: true, minimised: true }), { type: "end", at: 9_000, reason });
        expect(next).toMatchObject({ phase: "ended", endReason: reason, endedAt: 9_000, muted: false, minimised: false, error: null });
      }
    }
    for (const phase of NOT_LIVE) {
      const state = at(phase);
      expect(callReducer(state, { type: "end", at: 9_000, reason: "hangup" })).toBe(state);
    }
  });

  it("fails from every live phase, with the code", () => {
    for (const phase of LIVE) {
      const next = callReducer(at(phase, { minimised: true }), { type: "fail", at: 9_000, code: "network", detail: "peer" });
      expect(next).toMatchObject({ phase: "error", endedAt: 9_000, minimised: false, error: { code: "network", detail: "peer" } });
    }
    for (const phase of NOT_LIVE) {
      const state = at(phase);
      expect(callReducer(state, { type: "fail", at: 9_000, code: "network" })).toBe(state);
    }
  });

  it("goes back to idle only once it is over", () => {
    expect(callReducer(at("ended"), { type: "settle" })).toBe(IDLE_CALL);
    expect(callReducer(at("error"), { type: "settle" })).toBe(IDLE_CALL);
    for (const phase of ["idle", ...LIVE] as CallPhase[]) {
      const state = at(phase);
      expect(callReducer(state, { type: "settle" })).toBe(state);
    }
  });

  it("mutes and minimises without leaving the phase, and only while the call is up", () => {
    const flags: CallAction[] = [{ type: "mute", muted: true }, { type: "minimise", minimised: true }];
    for (const action of flags) {
      for (const phase of LIVE) {
        const next = callReducer(at(phase), action);
        expect(next.phase).toBe(phase);
        expect(next.muted || next.minimised).toBe(true);
        expect(callReducer(next, action)).toBe(next);
      }
      for (const phase of NOT_LIVE) {
        const state = at(phase);
        expect(callReducer(state, action)).toBe(state);
      }
    }
    const muted = at("listening", { muted: true });
    expect(callReducer(muted, { type: "engine", state: "speaking" })).toMatchObject({ phase: "speaking", muted: true });
    expect(callReducer(muted, { type: "mute", muted: false }).muted).toBe(false);
  });

  it("knows which phases hold the microphone", () => {
    expect(LIVE.every(isCallLive)).toBe(true);
    expect(NOT_LIVE.some(isCallLive)).toBe(false);
  });
});

describe("a call's timer", () => {
  it("runs from the press and stands still once the call is over", () => {
    expect(callDurationMs(IDLE_CALL, 50_000)).toBe(0);
    expect(callDurationMs(at("connecting"), 1_000)).toBe(0);
    expect(callDurationMs(at("listening"), 39_000)).toBe(38_000);
    expect(callDurationMs(at("ended", { endedAt: 6_000 }), 99_000)).toBe(5_000);
  });

  it("reads like a phone's", () => {
    expect(formatCallTimer(0)).toBe("00:00");
    expect(formatCallTimer(38_900)).toBe("00:38");
    expect(formatCallTimer(29 * 60_000 + 59_000)).toBe("29:59");
    expect(formatCallTimer(3_727_000)).toBe("1:02:07");
  });
});

describe("one call at a time", () => {
  it("gives the page's line to one caller until it is let go", () => {
    const first = claimCallLine();
    expect(first).not.toBeNull();
    expect(claimCallLine()).toBeNull();
    first!.release();
    const second = claimCallLine();
    expect(second).not.toBeNull();
    // A late second release of the first call does not free the second's line.
    first!.release();
    expect(claimCallLine()).toBeNull();
    second!.release();
  });
});
