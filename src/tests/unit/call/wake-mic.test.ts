import { afterEach, describe, expect, it, vi } from "vitest";
import { openWakeMic } from "@/lib/call/wake-mic";

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("the wake phrase's microphone", () => {
  it("is let go when its script never arrives", async () => {
    vi.useFakeTimers();
    const stop = vi.fn();
    const track = { stop, addEventListener() {} };
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [track], getAudioTracks: () => [track] }) } });
    const close = vi.fn(async () => {});
    vi.stubGlobal("AudioContext", class { audioWorklet = { addModule: () => new Promise(() => {}) }; close = close; });
    const opening = expect(openWakeMic()).rejects.toThrow("worklet");
    await vi.advanceTimersByTimeAsync(29_000);
    expect(stop).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    await opening;
    expect(stop).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
  });
});
