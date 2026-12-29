import { afterEach, describe, expect, it, vi } from "vitest";
import { openWakeMic } from "@/lib/call/wake-mic";

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("the wake phrase's microphone", () => {
  /** A microphone that is allowed when `allowed` says so, and a script that never arrives. */
  function noScript(allowed: Promise<void> = Promise.resolve()) {
    vi.useFakeTimers();
    const stop = vi.fn();
    const track = { stop, addEventListener() {} };
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: async () => { await allowed; return { getTracks: () => [track], getAudioTracks: () => [track] }; } } });
    const close = vi.fn(async () => {});
    vi.stubGlobal("AudioContext", class { audioWorklet = { addModule: () => new Promise(() => {}) }; close = close; });
    return { stop, close };
  }

  it("is let go when its script never arrives", async () => {
    const { stop, close } = noScript();
    const opening = expect(openWakeMic(() => {}, new AbortController().signal)).rejects.toThrow("worklet");
    await vi.advanceTimersByTimeAsync(29_000);
    expect(stop).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    await opening;
    expect(stop).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
  });

  it("is off at once when it is given up while its script is still on the way", async () => {
    const { stop, close } = noScript();
    const over = new AbortController();
    openWakeMic(() => {}, over.signal).catch(() => {});
    await vi.advanceTimersByTimeAsync(1_000);
    expect(stop).not.toHaveBeenCalled();
    over.abort();
    expect(stop).toHaveBeenCalled();
    expect(close).toHaveBeenCalled();
  });

  it("is let go when it is allowed only after it was given up", async () => {
    let allow = () => {};
    const { stop } = noScript(new Promise<void>((done) => { allow = done; }));
    const over = new AbortController();
    const opening = expect(openWakeMic(() => {}, over.signal)).rejects.toMatchObject({ name: "AbortError" });
    over.abort();
    allow();
    await opening;
    expect(stop).toHaveBeenCalled();
  });
});
