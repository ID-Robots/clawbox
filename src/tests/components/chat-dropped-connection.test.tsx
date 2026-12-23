import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@/tests/helpers/test-utils";
import ChatPopup from "@/components/ChatPopup";
import ChatApp from "@/components/ChatApp";
import { resetHarnessCache } from "@/lib/client-harness";

// A jsdom mount of the chat costs seconds under a full parallel run, and the
// cases below wait out real retry delays. See test-timeout-hygiene.test.ts.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

// How long a connection must have stood to earn the quick first attempt. The
// shipped five seconds unless a case shortens it.
const clocks = vi.hoisted(() => ({ steadyMs: 5_000 }));
vi.mock("@/lib/chat-session-restore", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/chat-session-restore")>();
  return {
    ...actual,
    reconnectDelayMs: (connectedAt: number | null, now: number, ordinaryMs: number) =>
      actual.reconnectDelayMs(connectedAt === null ? null : connectedAt - (actual.STEADY_CONNECTION_MS - clocks.steadyMs), now, ordinaryMs),
  };
});

/**
 * TASK-3836 — the socket goes away under a connected chat: a phone that slept,
 * a WiFi hop, a gateway restart. Reproduced in Chrome against a fake gateway:
 *  - a message sent before the first retry fired was lost to "Error: Not
 *    connected", because the chat still called itself connected;
 *  - one that could never be delivered left the chat "working" for ever;
 *  - a reply that finished while the socket was down was never shown, and the
 *    turn it answered never ended, so everything sent after it stayed queued.
 */

const MAIN = "agent:main:main";
const GREETING = "Where we left off.";
type Row = Record<string, unknown>;
const assistant = (text: string, timestamp: number, runId?: string): Row =>
  ({ role: "assistant", content: [{ type: "text", text }], timestamp, ...(runId ? { __openclaw: { runId } } : {}) });

let history: Row[] = [];
/** What a NEW socket meets: a gateway that answers, one that is away, or one that turns the client down. */
let gateway: "up" | "away" | "unauthorized" = "up";
/** What `chat.history` says of the session beside its rows; undefined: a gateway that says nothing. */
let atRest: boolean | undefined;
const sent: Array<{ method: string; params: Record<string, unknown> }> = [];
const sockets: FakeGatewayWs[] = [];
const live = () => sockets[sockets.length - 1];

class FakeGatewayWs {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 3;
  readyState: number = FakeGatewayWs.OPEN;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event?: CloseEvent) => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(public url: string) {
    sockets.push(this);
    setTimeout(() => {
      if (gateway === "away") this.drop();
      else if (gateway === "unauthorized") this.drop(1008, "unauthorized");
      else this.emit({ type: "event", event: "connect.challenge", payload: { nonce: "n" } });
    }, 0);
  }

  send(raw: string) {
    const frame = JSON.parse(raw) as { type: string; id: string; method: string; params?: Record<string, unknown> };
    if (frame.type !== "req") return;
    const params = frame.params ?? {};
    sent.push({ method: frame.method, params });
    const answer = (payload: unknown) => setTimeout(() => this.emit({ type: "res", id: frame.id, ok: true, payload }), 0);
    if (frame.method === "connect") answer({ snapshot: { sessionDefaults: { mainSessionKey: MAIN } } });
    else if (frame.method === "chat.history") answer({ messages: history, ...(atRest === undefined ? {} : { sessionInfo: { hasActiveRun: !atRest }, pendingInputs: [] }) });
    else if (frame.method === "chat.send") answer({ runId: params.idempotencyKey, status: "started" });
    else answer({});
  }

  close() { this.readyState = FakeGatewayWs.CLOSED; }

  drop(code = 1006, reason = "") {
    this.readyState = FakeGatewayWs.CLOSED;
    this.onclose?.({ code, reason } as CloseEvent);
  }

  emit(data: unknown) { this.onmessage?.({ data: JSON.stringify(data) } as MessageEvent); }
}

const sends = () => sent.filter((f) => f.method === "chat.send").map((f) => f.params.message);
const composer = () => screen.getByRole("textbox");
async function say(text: string) {
  fireEvent.change(composer(), { target: { value: text } });
  fireEvent.keyDown(composer(), { key: "Enter" });
  await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
}

const SURFACES = [
  { name: "the mascot chat", mount: () => render(<ChatPopup isOpen onClose={() => {}} />), working: () => screen.queryByTestId("chat-turn-status") },
  { name: "the full page", mount: () => render(<ChatApp />), working: () => screen.queryByTitle("chat.stop") },
];

describe.each(SURFACES)("a dropped connection in $name", ({ name, mount, working }) => {
  beforeEach(() => {
    sockets.length = 0;
    sent.length = 0;
    history = [assistant(GREETING, 1_000)];
    gateway = "up";
    atRest = undefined;
    clocks.steadyMs = 5_000;
    resetHarnessCache();
    window.localStorage.clear();
    Element.prototype.scrollIntoView = vi.fn();
    vi.stubGlobal("WebSocket", FakeGatewayWs as unknown as typeof WebSocket);
    vi.stubGlobal("fetch", vi.fn(async (input: unknown) => {
      const url = String(input);
      const json = url.includes("/gateway/ws-config") ? { token: "t", wsUrl: "ws://localhost/gw" }
        : url.includes("/harness/active") ? { active: "openclaw", edition: "openclaw" }
        : url.includes("/chat/model") ? { options: [], activeOptionId: "" }
        : url.includes("/chat/spoken-history") ? { items: [] }
        : {};
      return { ok: true, status: 200, json: async () => json };
    }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    resetHarnessCache();
  });

  async function connected() {
    mount();
    await screen.findByText(GREETING);
    await waitFor(() => expect(composer()).not.toBeDisabled());
  }

  it("holds a message sent before the retry, and sends it once when the gateway answers", async () => {
    await connected();
    act(() => { live().drop(); });
    await say("Sent while away");
    expect(screen.queryByText(/Not connected/)).toBeNull();
    expect(sends()).toEqual([]);

    await waitFor(() => expect(sends()).toEqual(["Sent while away"]), { timeout: 6_000 });
    await waitFor(() => expect(screen.getAllByText("Sent while away")).toHaveLength(1));
    expect(working()).not.toBeNull();
  });

  it("says a held message was not delivered, and stops working on it", async () => {
    await connected();
    gateway = "unauthorized";
    act(() => { live().drop(); });
    await say("Never arrives");
    await screen.findByText(/Could not deliver 1 queued message/, {}, { timeout: 8_000 });
    expect(working()).toBeNull();
    expect(sends()).toEqual([]);
  });

  it("comes back by itself after a restart that refuses the first attempts", async () => {
    await connected();
    gateway = "away";
    act(() => { live().drop(); });
    await waitFor(() => expect(sockets.length).toBeGreaterThanOrEqual(3), { timeout: 10_000 });
    expect(screen.queryByText("chat.retry")).toBeNull();
    history = [assistant(GREETING, 1_000), assistant("Back again.", 2_000)];
    gateway = "up";
    await say("After the restart");
    await waitFor(() => expect(sends()).toEqual(["After the restart"]), { timeout: 8_000 });
    await screen.findByText(GREETING);
  });

  it("mends a passing drop at once, with the conversation and the draft left in place", async () => {
    clocks.steadyMs = 0;
    await connected();
    const field = composer();
    fireEvent.change(field, { target: { value: "half a sen" } });
    act(() => { live().drop(); });
    let covered = false;
    const watch = setInterval(() => {
      if (!screen.queryByText(GREETING) || (field as HTMLTextAreaElement).disabled) covered = true;
    }, 10);
    await waitFor(() => expect(sent.filter((f) => f.method === "connect")).toHaveLength(2), { timeout: 1_000 });
    await act(async () => { await new Promise((r) => setTimeout(r, 1_200)); });
    clearInterval(watch);
    expect(covered).toBe(false);
    expect(field).toHaveValue("half a sen");
  });

  it("asks a gateway that drops connections as soon as they come up no faster than before", async () => {
    await connected();
    act(() => { live().drop(); });
    await act(async () => { await new Promise((r) => setTimeout(r, 1_500)); });
    expect(sockets).toHaveLength(1);
  });

  /** Send a turn, let some of the reply stream, and lose the socket. */
  async function cutOffMidTurn(streamed?: string) {
    clocks.steadyMs = 0;
    await connected();
    await say("Long question");
    const runId = String(sent.find((f) => f.method === "chat.send")!.params.idempotencyKey);
    history = [...history, { role: "user", content: [{ type: "text", text: "Long question" }], timestamp: 2_000, idempotencyKey: `${runId}:user` }];
    if (streamed) act(() => { live().emit({ type: "event", event: "chat", payload: { sessionKey: MAIN, runId, state: "delta", message: { role: "assistant", content: [{ type: "text", text: streamed }] } } }); });
    act(() => { live().drop(); });
    return runId;
  }
  const reconnected = () => waitFor(() => expect(sent.filter((f) => f.method === "chat.history").length).toBeGreaterThanOrEqual(2), { timeout: 3_000 });

  it("shows the reply that finished while it was away, and goes on to the next message", async () => {
    const runId = await cutOffMidTurn("The finished");
    history = [...history, assistant("The finished answer.", 3_000, runId)];
    atRest = true;
    await screen.findByText("The finished answer.", {}, { timeout: 3_000 });
    await waitFor(() => expect(working()).toBeNull());
    expect(screen.getAllByText(/The finished/)).toHaveLength(1);
    await say("Next question");
    await waitFor(() => expect(sends()).toEqual(["Long question", "Next question"]));
  });

  it("keeps following a turn the box is still running", async () => {
    const runId = await cutOffMidTurn("Still wri");
    atRest = false;
    await reconnected();
    await act(async () => { await new Promise((r) => setTimeout(r, 100)); });
    expect(working()).not.toBeNull();
    act(() => { live().emit({ type: "event", event: "chat", payload: { sessionKey: MAIN, runId, state: "final", message: assistant("Still written.", 3_000) } }); });
    await screen.findByText("Still written.");
    expect(working()).toBeNull();
  });

  it("does not end a turn on a gateway that does not say whether one is running", async () => {
    await cutOffMidTurn();
    await reconnected();
    await act(async () => { await new Promise((r) => setTimeout(r, 100)); });
    expect(working()).not.toBeNull();
  });

  it("keeps what had streamed of a turn the restart killed, and says so when there was nothing", async () => {
    await cutOffMidTurn("Half an ans");
    atRest = true;
    await screen.findByText("Half an ans", {}, { timeout: 3_000 });
    await waitFor(() => expect(working()).toBeNull());
    await say("And again");
    await waitFor(() => expect(sends()).toHaveLength(2));
    const runId = String(sent.filter((f) => f.method === "chat.send")[1].params.idempotencyKey);
    history = [...history, { role: "user", content: [{ type: "text", text: "And again" }], timestamp: 4_000, idempotencyKey: `${runId}:user` }];
    act(() => { live().drop(); });
    await screen.findByText(/No reply came back for this message/, {}, { timeout: 3_000 });
    await waitFor(() => expect(working()).toBeNull());
  });

  it("keeps a recovered partial reply on screen across the next history read", async () => {
    await cutOffMidTurn("Half an ans");
    atRest = true;
    await screen.findByText("Half an ans", {}, { timeout: 3_000 });
    await waitFor(() => expect(working()).toBeNull());
    // The box never stored it: another read must not take it away.
    const reads = sent.filter((f) => f.method === "chat.history").length;
    act(() => { live().drop(); });
    await waitFor(() => expect(sent.filter((f) => f.method === "chat.history").length).toBeGreaterThan(reads), { timeout: 3_000 });
    await act(async () => { await new Promise((r) => setTimeout(r, 100)); });
    expect(screen.getByText("Half an ans")).toBeTruthy();
  });

  // The full page lifts `MEDIA:` lines out of a kept reply; the mascot chat
  // stores the raw text and its render lifts them.
  it.runIf(name === "the full page")("keeps the voice clip and the file of a recovered reply, even one with no words", async () => {
    await cutOffMidTurn("MEDIA:/w/clip.mp3\nMEDIA:/w/report.pdf\n");
    atRest = true;
    await screen.findByTestId("chat-file-card", {}, { timeout: 3_000 });
    expect(screen.getByTestId("spoken-reply-player")).toBeTruthy();
    expect(screen.queryByText(/No reply came back/)).toBeNull();
    await waitFor(() => expect(working()).toBeNull());
  });

  it("does not take a message held for the hello for a turn that ended", async () => {
    clocks.steadyMs = 0;
    atRest = true;
    await connected();
    act(() => { live().drop(); });
    await say("Held");
    await waitFor(() => expect(sends()).toEqual(["Held"]), { timeout: 3_000 });
    await act(async () => { await new Promise((r) => setTimeout(r, 100)); });
    expect(working()).not.toBeNull();
    expect(screen.queryByText(/No reply came back/)).toBeNull();
  });

  // The full page shows one conversation; only the mascot chat has tabs to close.
  it.runIf(name === "the mascot chat")("does not send a message held in a tab that was closed into the next one", async () => {
    await connected();
    fireEvent.click(screen.getByTestId("chat-new-tab"));
    await waitFor(() => expect(screen.getAllByTestId("chat-tab")).toHaveLength(2));
    act(() => { live().drop(); });
    await say("For a tab that goes");
    fireEvent.click(screen.getByTestId("chat-tab-close"));
    await waitFor(() => expect(sent.filter((f) => f.method === "connect")).toHaveLength(2), { timeout: 6_000 });
    await act(async () => { await new Promise((r) => setTimeout(r, 300)); });
    expect(sends()).toEqual([]);
    expect(working()).toBeNull();
  });
});
