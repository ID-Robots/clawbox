// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { useClawaiDeviceLogin } from "@/hooks/useClawaiDeviceLogin";

/**
 * The ClawBox AI sign-in must end, whatever the box does or does not answer.
 *
 * The kick-off button reads "Connecting…" for as long as `/clawai/start` is in
 * flight, and the poll chain only schedules its next tick once the current one
 * has answered — so a request that never settles (a dropped tunnel, a server
 * busy past the browser's patience) held the button, or the whole flow, for
 * good. Every request now has a deadline and the poll has a ceiling, and each
 * ends in a "Failed: …" sentence the host renders.
 */

// The bounds as a contract, not as the hook's constants. `/clawai/start` and
// each poll give the portal 15 s, so a request must be allowed longer than
// that and must not outlive a minute. The code lives 15 minutes and the
// finaliser has 3 more, so the poll may not give up before 18 minutes and must
// have given up by 25.
const SERVER_WAIT_MS = 16_000;
const REQUEST_BOUND_MS = 60_000;
const FLOW_FLOOR_MS = 18 * 60_000;
const FLOW_BOUND_MS = 25 * 60_000;

const realFetch = globalThis.fetch;

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
}

/** A request nothing answers — and one that ignores its signal, so only the hook's own deadline can end it. */
const never = () => new Promise<Response>(() => {});

function mount() {
  const onError = vi.fn();
  const onBusyChange = vi.fn();
  const onComplete = vi.fn();
  const hook = renderHook(() => useClawaiDeviceLogin({ getTier: () => "flash", onError, onBusyChange, onComplete }));
  return { hook, onError, onBusyChange, onComplete };
}

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  globalThis.fetch = realFetch;
});

describe("the ClawBox AI device login never spins forever", () => {
  it("ends a kick-off nothing answers in a Failed sentence and frees the button", async () => {
    const signals: AbortSignal[] = [];
    globalThis.fetch = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.signal) signals.push(init.signal);
      return never();
    }) as unknown as typeof fetch;
    const { hook, onError, onBusyChange } = mount();

    // Not awaited: a kick-off with no deadline never settles, and the
    // assertions below are what must say so.
    act(() => { void hook.result.current.start(); });
    expect(onBusyChange).toHaveBeenLastCalledWith(true);

    await advance(SERVER_WAIT_MS);
    expect(onError).not.toHaveBeenCalled();

    await advance(REQUEST_BOUND_MS - SERVER_WAIT_MS);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0][0]).toMatch(/^Failed: /);
    expect(onBusyChange).toHaveBeenLastCalledWith(false);
    // The request itself is cancelled, not just forgotten.
    expect(signals[0]?.aborted).toBe(true);
  });

  it("reports nothing for a kick-off the host stopped", async () => {
    globalThis.fetch = vi.fn(never) as unknown as typeof fetch;
    const { hook, onError } = mount();

    act(() => { void hook.result.current.start(); });
    act(() => { hook.result.current.stop(); });
    await advance(REQUEST_BOUND_MS * 2);

    expect(onError).not.toHaveBeenCalled();
  });

  it("retries a poll tick nothing answers, then gives up at the ceiling", async () => {
    let polls = 0;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes("/clawai/start")) {
        return jsonResponse({ user_code: "ABCD-1234", verification_url: "https://example.test", interval: 1 });
      }
      polls += 1;
      return never();
    }) as unknown as typeof fetch;
    const { hook, onError, onBusyChange } = mount();

    await act(async () => { await hook.result.current.start(); });
    expect(hook.result.current.deviceCode).toBe("ABCD-1234");

    // A hung tick is a blip, not a verdict: the next one goes out.
    await advance(1000 + REQUEST_BOUND_MS + 1000);
    expect(polls).toBeGreaterThanOrEqual(2);
    expect(onError).not.toHaveBeenCalled();

    // Not before every server-side state could have ended…
    await advance(FLOW_FLOOR_MS - (REQUEST_BOUND_MS + 2000));
    expect(onError).not.toHaveBeenCalled();

    // …and for certain after.
    await advance(FLOW_BOUND_MS - FLOW_FLOOR_MS);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0][0]).toMatch(/^Failed: /);
    expect(onBusyChange).toHaveBeenLastCalledWith(false);
    expect(hook.result.current.deviceCode).toBeNull();
    expect(hook.result.current.polling).toBe(false);

    // And it stays stopped.
    const after = polls;
    await advance(REQUEST_BOUND_MS * 4);
    expect(polls).toBe(after);
  });

  it("gives up on a finaliser that answers configuring for ever", async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => (String(input).includes("/clawai/start")
      ? jsonResponse({ user_code: "ABCD-1234", verification_url: "https://example.test", interval: 5 })
      : jsonResponse({ status: "configuring" }))) as unknown as typeof fetch;
    const { hook, onError } = mount();

    await act(async () => { await hook.result.current.start(); });
    await advance(FLOW_BOUND_MS);

    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0][0]).toMatch(/^Failed: /);
  });

  it("ticks every second while the box finishes the save, and at the portal's interval before (TASK-3710)", async () => {
    const asked: string[] = [];
    let finished = false;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes("/clawai/start")) {
        return jsonResponse({ user_code: "ABCD-1234", verification_url: "https://example.test", interval: 5 });
      }
      asked.push("poll");
      if (asked.length === 1) return jsonResponse({ status: "pending" });
      return jsonResponse({ status: finished ? "complete" : "configuring" });
    }) as unknown as typeof fetch;
    const { hook, onComplete } = mount();

    await act(async () => { await hook.result.current.start(); });
    // Pending: the portal's 5 s apart.
    await advance(5000);
    expect(asked).toHaveLength(1);
    await advance(4000);
    expect(asked).toHaveLength(1);
    await advance(1000);
    expect(asked).toHaveLength(2);
    // Configuring: once a second, and the save's end is seen within one.
    await advance(1000);
    expect(asked).toHaveLength(3);
    finished = true;
    await advance(1000);
    expect(onComplete).toHaveBeenCalledTimes(1);
  });

  it("still relays the finaliser's own error at once", async () => {
    const sentence = "ClawBox AI could not replace an older sign-in stored in its credential slot (deepseek:default).";
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => (String(input).includes("/clawai/start")
      ? jsonResponse({ user_code: "ABCD-1234", verification_url: "https://example.test", interval: 1 })
      : jsonResponse({ status: "error", error: sentence }))) as unknown as typeof fetch;
    const { hook, onError } = mount();

    await act(async () => { await hook.result.current.start(); });
    await advance(1000);

    expect(onError).toHaveBeenCalledWith(sentence);
  });
});
