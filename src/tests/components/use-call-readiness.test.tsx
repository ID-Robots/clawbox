import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useCallReadiness } from "@/hooks/useCallReadiness";

let reason: "call_active" | "try_later" | null;
const doFetch = vi.fn();
const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

beforeEach(() => {
  vi.useFakeTimers();
  doFetch.mockImplementation(async () => Response.json({ engine: null, available: {}, clawboxAi: reason ? { reason } : null }));
  vi.stubGlobal("fetch", doFetch);
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

it("asks about a call another page has open until it is over, and not after the chat is gone", async () => {
  reason = "call_active";
  const hook = renderHook(() => useCallReadiness({ enabled: true, sessionKey: "k" }));
  await pass(20 * 60_000);
  expect(doFetch.mock.calls.length).toBeGreaterThan(100);
  hook.unmount();
  doFetch.mockClear();
  await pass(60_000);
  expect(doFetch).not.toHaveBeenCalled();
});

it("gives up on a service that does not answer after 15 questions", async () => {
  reason = null;
  renderHook(() => useCallReadiness({ enabled: true, sessionKey: "k" }));
  await pass(20 * 60_000);
  expect(doFetch).toHaveBeenCalledTimes(15);
});
