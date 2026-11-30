// TASK-2826. A member of staff past the owner's per-minute chat limit on a
// Hermes box saw NOTHING in the chat: the route answers 429 with a clear
// sentence and the chat drew it, but the route records nothing for a refused
// turn, and the transcript re-read a harness without a live connection runs on
// focus and every few seconds dropped the line before anyone could read it.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, screen, waitFor } from "@/tests/helpers/test-utils";
import { installHermesBox, mountHermesChat } from "@/tests/helpers/hermes-chat-box";
import { resetHarnessCache } from "@/lib/client-harness";

const LIMIT = "You have reached your chat limit on this ClawBox: 1 message a minute. Try again in 42 seconds.";

beforeEach(() => {
  resetHarnessCache();
  window.localStorage.clear();
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  resetHarnessCache();
});

describe("the chat limit on Hermes", () => {
  it("shows the box's refusal and keeps it through the transcript re-read", async () => {
    const box = installHermesBox();
    box.chatResponse = () => ({
      ok: false,
      status: 429,
      headers: { get: () => "application/json" },
      json: async () => ({ error: LIMIT, code: "rate_limited", retryAfterSeconds: 42 }),
    }) as never;
    const textarea = await mountHermesChat(box);
    fireEvent.change(textarea, { target: { value: "one more question" } });
    fireEvent.keyDown(textarea, { key: "Enter" });
    await screen.findByText(LIMIT);

    const reads = box.historyReads.length;
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() => expect(box.historyReads.length).toBeGreaterThan(reads));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(screen.getByText("one more question")).toBeInTheDocument();
    expect(screen.getByText(LIMIT)).toBeInTheDocument();
  });
});
