import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@/tests/helpers/test-utils";
import ChatPopup from "@/components/ChatPopup";
import ChatApp from "@/components/ChatApp";
import { resetHarnessCache } from "@/lib/client-harness";

// A jsdom mount of the chat costs seconds under a full parallel run, and the
// cases below wait out real retry delays. See test-timeout-hygiene.test.ts.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

// The reconnect comes at once here; its real pace is chat-reconnect.test.tsx's.
vi.mock("@/lib/chat-reconnect", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/chat-reconnect")>(),
  reconnectDelayMs: () => 20,
}));

/**
 * TASK-3836 — the socket goes away under a turn: how that turn ends on both
 * chats once the gateway says how it stands. What is sent, held and sent again
 * meanwhile is chat-reconnect.test.tsx's.
 */

const MAIN = "agent:main:main";
const GREETING = "Where we left off.";
type Row = Record<string, unknown>;
const assistant = (text: string, timestamp: number, runId?: string): Row =>
  ({ role: "assistant", content: [{ type: "text", text }], timestamp, ...(runId ? { __openclaw: { runId } } : {}) });

let history: Row[] = [];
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
      this.emit({ type: "event", event: "connect.challenge", payload: { nonce: "n" } });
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

describe.each(SURFACES)("a dropped connection in $name", ({ mount, working }) => {
  beforeEach(() => {
    sockets.length = 0;
    sent.length = 0;
    history = [assistant(GREETING, 1_000)];
    atRest = undefined;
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

  /** Send a turn, let some of the reply stream, and lose the socket. */
  async function cutOffMidTurn(streamed?: string) {
    await connected();
    await say("Long question");
    const runId = String(sent.find((f) => f.method === "chat.send")!.params.idempotencyKey);
    history = [...history, { role: "user", content: [{ type: "text", text: "Long question" }], timestamp: 2_000, idempotencyKey: `${runId}:user` }];
    if (streamed) act(() => { live().emit({ type: "event", event: "chat", payload: { sessionKey: MAIN, runId, state: "delta", message: { role: "assistant", content: [{ type: "text", text: streamed }] } } }); });
    act(() => { live().drop(); });
    return runId;
  }
  const reconnected = () => waitFor(() => expect(sent.filter((f) => f.method === "chat.history").length).toBeGreaterThanOrEqual(2), { timeout: 3_000 });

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

  it("says so when a turn the restart killed had said nothing", async () => {
    await cutOffMidTurn();
    atRest = true;
    await screen.findByText(/No reply came back for this message/, {}, { timeout: 3_000 });
    await waitFor(() => expect(working()).toBeNull());
  });

  it("keeps the voice clip and the file of a recovered reply, even one with no words", async () => {
    await cutOffMidTurn("MEDIA:/w/clip.mp3\nMEDIA:/w/report.pdf\n");
    atRest = true;
    await screen.findByTestId("chat-file-card", {}, { timeout: 3_000 });
    expect(screen.getByTestId("spoken-reply-player")).toBeTruthy();
    expect(screen.queryByText(/No reply came back/)).toBeNull();
    await waitFor(() => expect(working()).toBeNull());
  });

  it("does not take a message held for the hello for a turn that ended", async () => {
    atRest = true;
    await connected();
    act(() => { live().drop(); });
    await say("Held");
    await waitFor(() => expect(sends()).toEqual(["Held"]), { timeout: 3_000 });
    await act(async () => { await new Promise((r) => setTimeout(r, 100)); });
    expect(working()).not.toBeNull();
    expect(screen.queryByText(/No reply came back/)).toBeNull();
  });
});
