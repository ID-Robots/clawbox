import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createSilenceWatch } from "@/lib/call/silence";

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

it("counts from the result on, also of work that ended while the computer slept", () => {
  let awaited = true;
  const onOver = vi.fn();
  const watch = createSilenceWatch({ limitMs: () => 5 * 60_000, awaited: () => awaited, hearing: () => false, onSign: () => {}, onOver });
  vi.advanceTimersByTime(10_000);
  awaited = false;
  vi.setSystemTime(Date.now() + 20 * 60_000);
  vi.advanceTimersByTime(4.9 * 60_000);
  expect(onOver).not.toHaveBeenCalled();
  vi.advanceTimersByTime(10_000);
  expect(onOver).toHaveBeenCalledOnce();
  watch.stop();
});
