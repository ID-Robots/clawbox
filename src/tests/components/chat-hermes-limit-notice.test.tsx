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

  // TASK-4295: the same re-read took the reason of every OTHER refusal off
  // screen, so a picture sent without words sat there with nothing under it.
  it.each([
    [400, "message is required"],
    [503, "Your assistant is being set up on this ClawBox. Try again in a minute."],
  ])("keeps a picture sent from the queue, and why it was refused (%i), through the re-read", async (status, error) => {
    const PICTURE = "/home/clawbox/clawbox/data/chat-media/chat-attachments/paste-1.png";
    const box = installHermesBox();
    box.facts.hermesSupportsImages = true;
    box.facts.hermesHasVisionRoute = true;
    const inner = globalThis.fetch;
    vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => (String(input).includes("/setup-api/chat/attachments")
      ? { ok: true, status: 200, json: async () => ({ name: "paste-1.png", path: PICTURE }) }
      : inner(input as RequestInfo, init))));
    let answerFirst: (reply: unknown) => void = () => {};
    box.chatResponse = (body) => (body.message === "first"
      ? new Promise((resolve) => { answerFirst = resolve; })
      : { ok: false, status, headers: { get: () => "application/json" }, json: async () => ({ error }) });
    const textarea = await mountHermesChat(box);
    fireEvent.change(textarea, { target: { value: "first" } });
    fireEvent.keyDown(textarea, { key: "Enter" });
    await waitFor(() => expect(box.chatPosts).toHaveLength(1));

    const file = new File([new Uint8Array([1, 2, 3])], "screenshot.png", { type: "image/png" });
    await waitFor(() => {
      fireEvent.paste(textarea, { clipboardData: { items: [{ kind: "file", type: "image/png", getAsFile: () => file }] } });
      expect(vi.mocked(globalThis.fetch).mock.calls.some(([url]) => String(url).includes("/setup-api/chat/attachments"))).toBe(true);
    });
    await waitFor(() => {
      fireEvent.keyDown(textarea, { key: "Enter" });
      expect(screen.getByTestId("chat-queued-send")).toBeInTheDocument();
    });
    await act(async () => {
      answerFirst({ ok: true, json: async () => ({ text: "first answer" }) });
    });
    await waitFor(() => expect(box.chatPosts).toHaveLength(2));
    expect(box.chatPosts[1]).toMatchObject({ message: "", imagePaths: [PICTURE] });
    await screen.findByText(`Error: ${error}`);

    const reads = box.historyReads.length;
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() => expect(box.historyReads.length).toBeGreaterThan(reads));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(document.querySelector(`img[src*="paste-1.png"]`)).not.toBeNull();
    expect(screen.getByText(`Error: ${error}`)).toBeInTheDocument();
  });

  // Refused while the owner is in another tab: the reason waits for their
  // return, and has to outlive the reads after it like any other.
  it.each([
    ["an answer", { role: "assistant", text: "Earlier in this chat.", timestamp: 1 }],
    ["an older failure", { role: "system", text: "An older failure.", timestamp: 1, variant: "error" }],
  ])("keeps the reason of a turn refused behind another tab, after %s", async (_, last) => {
    const error = "Your assistant is being set up on this ClawBox. Try again in a minute.";
    const box = installHermesBox();
    box.storedTranscript = [last];
    let refuse: () => void = () => {};
    box.chatResponse = () => new Promise((resolve) => {
      refuse = () => resolve({ ok: false, status: 503, headers: { get: () => "application/json" }, json: async () => ({ error }) });
    });
    const textarea = await mountHermesChat(box);
    fireEvent.change(textarea, { target: { value: "one more question" } });
    fireEvent.keyDown(textarea, { key: "Enter" });
    await waitFor(() => expect(box.chatPosts).toHaveLength(1));

    const plus = screen.getByTestId("chat-new-tab");
    await waitFor(() => expect(plus).not.toBeDisabled());
    fireEvent.click(plus);
    await waitFor(() => expect(screen.getAllByTestId("chat-tab")).toHaveLength(2));
    await act(async () => {
      refuse();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(screen.queryByText(`Error: ${error}`)).toBeNull();
    fireEvent.click(screen.getAllByTestId("chat-tab")[0]);
    await screen.findByText(`Error: ${error}`);

    const reads = box.historyReads.length;
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() => expect(box.historyReads.length).toBeGreaterThan(reads));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(screen.getByText("one more question")).toBeInTheDocument();
    expect(screen.getAllByText(`Error: ${error}`)).toHaveLength(1);
  });
});
