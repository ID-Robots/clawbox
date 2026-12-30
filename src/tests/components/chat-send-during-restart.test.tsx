/**
 * TASK-3836. A message sent while OpenClaw is going down for a restart was
 * lost: the socket is still open but the gateway admits nothing more, so
 * `chat.send` is refused (or cut before its ack, or accepted and then cancelled),
 * and the reconnect's history read took the error off the screen and left the
 * message with nothing under it.
 *
 * The fake gateway answers the way the pinned core does (2026.12.6): the
 * refusals of `server-methods` and `chat-send-handler`, the `aborted` frame with
 * `stopReason: "restart"`, the 1012 close, and, for a key it has seen before,
 * how that turn stands instead of a second run.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@/tests/helpers/test-utils";
import ChatPopup from "@/components/ChatPopup";
import ChatApp from "@/components/ChatApp";
import { resetHarnessCache } from "@/lib/client-harness";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

// The reconnect comes at once here; its real pace is chat-reconnect.test.tsx's.
vi.mock("@/lib/chat-reconnect", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/chat-reconnect")>(),
  reconnectDelayMs: () => 20,
}));

const MAIN = "agent:main:main";
const GREETING = "Where we left off.";
const INTERRUPTED = "chat.interruptedByRestart";
type Row = Record<string, unknown>;
const assistant = (text: string, timestamp: number): Row => ({ role: "assistant", content: [{ type: "text", text }], timestamp });

/** What the gateway does with the next `chat.send`; the last one repeats. */
type Send = "take" | "taken" | "cancelled" | "silent" | "aborted" | { refuse: { message: string; code?: string; details?: Row }; twin?: Row };
let onSend: Send[] = [];
let history: Record<string, Row[]> = {};
/** The conversations with a turn running; a restart ends them all. */
const running = new Set<unknown>();
const sent: Array<{ method: string; params: Record<string, unknown> }> = [];
const sockets: FakeGatewayWs[] = [];
/** While it is a list, a new socket waits in it for its handshake: the chat stays away. */
let handshakes: Array<() => void> | null = null;
const live = () => sockets[sockets.length - 1];

class FakeGatewayWs {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 3;
  readyState: number = FakeGatewayWs.OPEN;
  lastSendId = "";
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event?: CloseEvent) => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(public url: string) {
    sockets.push(this);
    const greet = () => { setTimeout(() => this.emit({ type: "event", event: "connect.challenge", payload: { nonce: "n" } }), 0); };
    if (handshakes) handshakes.push(greet); else greet();
  }

  send(raw: string) {
    const frame = JSON.parse(raw) as { type: string; id: string; method: string; params?: Record<string, unknown> };
    if (frame.type !== "req") return;
    const params = frame.params ?? {};
    sent.push({ method: frame.method, params });
    const answer = (payload: unknown) => setTimeout(() => this.emit({ type: "res", id: frame.id, ok: true, payload }), 0);
    const refuse = (error: Row) => setTimeout(() => this.emit({ type: "res", id: frame.id, ok: false, error }), 0);
    if (frame.method === "connect") return answer({ snapshot: { sessionDefaults: { mainSessionKey: MAIN } } });
    if (frame.method === "chat.history") {
      return answer({ messages: history[String(params.sessionKey)] ?? [], sessionInfo: { hasActiveRun: running.has(params.sessionKey) }, pendingInputs: [] });
    }
    if (frame.method !== "chat.send") return answer({});
    this.lastSendId = frame.id;
    const runId = params.idempotencyKey;
    const next = onSend.length > 1 ? onSend.shift()! : onSend[0];
    if (next === "take") { running.add(params.sessionKey); return answer({ runId, status: "started" }); }
    if (next === "aborted") return answer({ runId, status: "timeout", summary: "aborted", stopReason: "restart", endedAt: 1 });
    if (next === "taken") return answer({ runId, status: "ok" });
    if (next === "cancelled") {
      return refuse({
        code: "INVALID_REQUEST",
        message: "Chat input was cancelled: restart. Use a new message ID to send again.",
        details: { reason: "chat-input-cancelled", endCause: "restart" },
      });
    }
    if (next === "silent") return;
    if (next.twin) setTimeout(() => this.emit({ type: "event", event: "chat", payload: { sessionKey: params.sessionKey, runId, ...next.twin } }), 0);
    refuse({ code: "UNAVAILABLE", retryable: true, ...next.refuse });
  }

  close() { this.readyState = FakeGatewayWs.CLOSED; }

  drop(code = 1006, reason = "") {
    this.readyState = FakeGatewayWs.CLOSED;
    running.clear();
    this.onclose?.({ code, reason } as CloseEvent);
  }

  emit(data: unknown) { this.onmessage?.({ data: JSON.stringify(data) } as MessageEvent); }
}

const DRAINING: Send = { refuse: { message: "chat.send unavailable during gateway restart", details: { method: "chat.send", reason: "gateway-restarting" } } };
const ADMISSION_CLOSED: Send = {
  refuse: { message: "Gateway is restarting; retry after reconnecting" },
};
const ACTOR_ENDED: Send = {
  refuse: { message: "Chat input actor admission ended" },
  twin: { state: "error", errorMessage: "Chat input actor admission ended" },
};

/** What the core says when the admission ends under a send it is preparing, as a board showed it. */
const ENDED = "Error: Chat admission ended or was cancelled; submit a new turn.";
const CHAT_ENDED: Send = { refuse: { message: ENDED }, twin: { state: "error", errorMessage: ENDED } };

const sends = () => sent.filter((f) => f.method === "chat.send").map((f) => f.params);
const composer = () => screen.getByRole("textbox");
const wait = (ms: number) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });
const restart = () => act(() => { live().drop(1012, "service restart"); });
const hellos = (n: number) => waitFor(() => expect(sent.filter((f) => f.method === "connect")).toHaveLength(n), { timeout: 5_000 });
async function say(text: string) {
  fireEvent.change(composer(), { target: { value: text } });
  fireEvent.keyDown(composer(), { key: "Enter" });
  await wait(40);
}
/** The box now holds the question, as the core stores it before any agent work. */
function stored(text: string, key: unknown = MAIN) {
  const k = String(key);
  history[k] = [...(history[k] ?? []), { role: "user", content: [{ type: "text", text }], timestamp: Date.now(), idempotencyKey: `${sends().at(-1)!.idempotencyKey}:user` }];
}

beforeEach(() => {
  sockets.length = 0;
  sent.length = 0;
  running.clear();
  handshakes = null;
  onSend = ["take"];
  history = { [MAIN]: [assistant(GREETING, 1_000)] };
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

const SURFACES = [
  { name: "the mascot chat", mount: () => render(<ChatPopup isOpen onClose={() => {}} />), working: () => screen.queryByTestId("chat-turn-status"), stop: () => screen.getByTestId("chat-stop") },
  { name: "the full page", mount: () => render(<ChatApp />), working: () => screen.queryByTitle("chat.stop"), stop: () => screen.getByTitle("chat.stop") },
];

describe.each(SURFACES)("a message sent while OpenClaw goes down for a restart, in $name", ({ mount, working, stop }) => {
  async function connected() {
    mount();
    await screen.findByText(GREETING);
    await waitFor(() => expect(composer()).not.toBeDisabled());
  }

  it.each([["while the gateway drains", DRAINING], ["as its admission closes", ADMISSION_CLOSED]])(
    "refused %s: it waits, and is sent once under the same key after the reconnect", async (_when, refusal) => {
      await connected();
      onSend = [refusal, "take"];
      await say("Water the plants");
      expect(await screen.findByText("chat.startingUp")).toBeInTheDocument();
      expect(screen.queryByText(/gateway restart|retry after reconnecting/i)).toBeNull();
      // Nothing more goes out on the socket that refused it.
      await wait(1_300);
      expect(sends()).toHaveLength(1);

      restart();
      expect(screen.getByText("chat.startingUp")).toBeInTheDocument();
      await waitFor(() => expect(sends()).toHaveLength(2), { timeout: 5_000 });
      expect(sends()[1]).toEqual(sends()[0]);
      await wait(200);
      expect(sends()).toHaveLength(2);
      expect(screen.getAllByText("Water the plants")).toHaveLength(1);
      expect(working()).not.toBeNull();
      expect(screen.queryByText(INTERRUPTED)).toBeNull();
      act(() => { live().emit({ type: "event", event: "chat", payload: { sessionKey: MAIN, runId: sends()[0].idempotencyKey, state: "final", message: assistant("Watered.", 3_000) } }); });
      await screen.findByText("Watered.");
      expect(working()).toBeNull();
    });

  it("a refusal the gateway also broadcasts paints no error and does not end the turn", async () => {
    await connected();
    onSend = [ACTOR_ENDED, DRAINING, "take"];
    await say("Water the plants");
    expect(await screen.findByText("chat.startingUp")).toBeInTheDocument();
    expect(screen.queryByText(/admission ended/)).toBeNull();
    await waitFor(() => expect(sends()).toHaveLength(2), { timeout: 3_000 });
    restart();
    await waitFor(() => expect(sends()).toHaveLength(3), { timeout: 5_000 });
    expect(new Set(sends().map((p) => p.idempotencyKey)).size).toBe(1);
    expect(working()).not.toBeNull();
  });

  it.each([
    ["as a refusal, and broadcast", [CHAT_ENDED, DRAINING, "take"]],
    ["as a refusal of its attachment step", [{ refuse: { code: "INVALID_REQUEST", message: ENDED } }, DRAINING, "take"]],
    ["as the restart's own abort", [{ refuse: { message: "AbortError: agent run aborted for restart" } }, "take"]],
    ["as a success that was aborted", ["aborted", "take"]],
  ] as Array<[string, Send[]]>)("cut while the gateway prepares it, answered %s: sent again under the same key", async (_how, answers) => {
    await connected();
    onSend = [...answers];
    await say("Water the plants");
    expect(await screen.findByText("chat.startingUp")).toBeInTheDocument();
    expect(screen.queryByText(/Error:/)).toBeNull();
    await wait(1_200);
    restart();
    await waitFor(() => expect(running.size).toBe(1), { timeout: 5_000 });
    await wait(100);
    expect(sends()).toHaveLength(answers.length);
    expect(new Set(sends().map((p) => p.idempotencyKey)).size).toBe(1);
    expect(working()).not.toBeNull();
    expect(screen.getAllByText("Water the plants")).toHaveLength(1);
    expect(screen.queryByText(/Error:/)).toBeNull();
    expect(screen.queryByText(INTERRUPTED)).toBeNull();
  });

  it("cut while the gateway prepares it, after it was stored: the line, never the error", async () => {
    await connected();
    onSend = [CHAT_ENDED, "cancelled"];
    await say("Water the plants");
    await screen.findByText(INTERRUPTED, {}, { timeout: 5_000 });
    expect(screen.queryByText(/Error:/)).toBeNull();
    restart();
    await hellos(2);
    await wait(200);
    expect(screen.getAllByText(INTERRUPTED)).toHaveLength(1);
    expect(sends()).toHaveLength(2);
    expect(working()).toBeNull();
  });

  it("a wording it does not know, once the restart is: the line, and not the raw error", async () => {
    await connected();
    onSend = ["silent"];
    await say("Water the plants");
    const runId = sends()[0].idempotencyKey;
    act(() => { live().emit({ type: "event", event: "chat", payload: { sessionKey: MAIN, runId, state: "aborted", stopReason: "restart" } }); });
    expect(working()).not.toBeNull();
    act(() => { live().emit({ type: "res", id: live().lastSendId, ok: false, error: { code: "UNAVAILABLE", message: "Error: The box said something new" } }); });
    await screen.findByText(INTERRUPTED);
    // The core broadcasts the same text right behind its answer.
    act(() => { live().emit({ type: "event", event: "chat", payload: { sessionKey: MAIN, runId, state: "error", errorMessage: "Error: The box said something new" } }); });
    await wait(50);
    expect(screen.queryByText(/something new/)).toBeNull();
    restart();
    await hellos(2);
    await wait(200);
    expect(screen.getAllByText(INTERRUPTED)).toHaveLength(1);
    expect(sends()).toHaveLength(1);
  });

  it("sent again after the restart and then ended empty: not called interrupted", async () => {
    await connected();
    onSend = [DRAINING, "take"];
    await say("Water the plants");
    restart();
    await waitFor(() => expect(sends()).toHaveLength(2), { timeout: 5_000 });
    await wait(100);
    stored("Water the plants");
    act(() => { live().drop(); });
    await screen.findByText(/No reply came back for this message/, {}, { timeout: 5_000 });
    expect(screen.queryByText(INTERRUPTED)).toBeNull();
  });

  it("cut before its ack: it is asked again under the same key", async () => {
    await connected();
    onSend = ["silent", "take"];
    await say("Water the plants");
    restart();
    await waitFor(() => expect(sends()).toHaveLength(2), { timeout: 5_000 });
    expect(sends()[1]).toEqual(sends()[0]);
    expect(screen.queryByText(/Not connected/)).toBeNull();
    expect(working()).not.toBeNull();
  });

  it.each(["taken", "cancelled"] as const)("cut before its ack, and the box had it (%s): the line says so", async (answer) => {
    await connected();
    onSend = ["silent", answer];
    await say("Water the plants");
    stored("Water the plants");
    restart();
    await waitFor(() => expect(sends()).toHaveLength(2), { timeout: 5_000 });
    await screen.findByText(INTERRUPTED);
    await waitFor(() => expect(working()).toBeNull());
    expect(screen.getAllByText("Water the plants")).toHaveLength(1);
    await wait(200);
    expect(sends()).toHaveLength(2);
  });

  it("a command cut before its ack is not sent again, and says so", async () => {
    await connected();
    onSend = ["silent", "take"];
    await say("/compact now");
    // The command menu takes the first Enter where it is open.
    if (sends().length === 0) { fireEvent.keyDown(composer(), { key: "Enter" }); await wait(40); }
    expect(sends()).toHaveLength(1);
    restart();
    await hellos(2);
    await screen.findByText(INTERRUPTED);
    await wait(200);
    expect(sends()).toHaveLength(1);
    expect(working()).toBeNull();
  });

  it("a command cut where the close says nothing of a restart keeps its line across the reconnect", async () => {
    await connected();
    onSend = ["silent", "take"];
    await say("/compact now");
    if (sends().length === 0) { fireEvent.keyDown(composer(), { key: "Enter" }); await wait(40); }
    act(() => { live().drop(); });
    await hellos(2);
    await wait(200);
    expect(screen.getByText(/Not connected/)).toBeInTheDocument();
    expect(sends()).toHaveLength(1);
  });

  it("accepted and then cancelled by the restart: never sent again, and the line outlives the history reads", async () => {
    await connected();
    await say("Water the plants");
    const runId = sends()[0].idempotencyKey;
    stored("Water the plants");
    act(() => { live().emit({ type: "event", event: "chat", payload: { sessionKey: MAIN, runId, state: "aborted", stopReason: "restart" } }); });
    await screen.findByText(INTERRUPTED);
    expect(screen.queryByText("chat.stopped")).toBeNull();
    restart();
    await hellos(2);
    await wait(200);
    restart();
    await hellos(3);
    await wait(200);
    expect(screen.getAllByText(INTERRUPTED)).toHaveLength(1);
    expect(sends()).toHaveLength(1);
    expect(working()).toBeNull();
  });

  it("accepted and then cut with the socket: what had streamed stays, with the line under it", async () => {
    await connected();
    await say("Water the plants");
    const runId = sends()[0].idempotencyKey;
    stored("Water the plants");
    act(() => { live().emit({ type: "event", event: "chat", payload: { sessionKey: MAIN, runId, state: "delta", message: assistant("Filling the can", 2_000) } }); });
    restart();
    await screen.findByText(INTERRUPTED, {}, { timeout: 5_000 });
    expect(screen.getByText("Filling the can")).toBeInTheDocument();
    expect(sends()).toHaveLength(1);
    expect(working()).toBeNull();
  });

  it.each([["refused", true], ["held for the hello", false]])("Stop while it is %s ends it: it is not sent later", async (_how, refused) => {
    await connected();
    onSend = [DRAINING, "take"];
    if (refused) await say("Water the plants");
    const held: Array<() => void> = handshakes = [];
    restart();
    if (!refused) await say("Water the plants");
    await waitFor(() => expect(held).toHaveLength(1));
    const before = refused ? 1 : 0;
    expect(sends()).toHaveLength(before);
    fireEvent.click(stop());
    await waitFor(() => expect(working()).toBeNull());
    handshakes = null;
    held.forEach((greet) => greet());
    await hellos(2);
    await wait(400);
    expect(sends()).toHaveLength(before);
    expect(screen.getByText("Water the plants")).toBeInTheDocument();
    expect(screen.getByText("chat.stopped")).toBeInTheDocument();
  });

  it("gives it back, and stops working on it, when the gateway keeps coming up only to drop it", async () => {
    await connected();
    onSend = ["silent"];
    await say("Water the plants");
    for (let tries = 1; tries <= 6; tries++) {
      await waitFor(() => expect(sends()).toHaveLength(tries), { timeout: 5_000 });
      restart();
    }
    await screen.findByText(/Could not deliver 1 queued message/, {}, { timeout: 5_000 });
    expect(working()).toBeNull();
    await hellos(7);
    await wait(200);
    expect(sends()).toHaveLength(6);
    expect(new Set(sends().map((p) => p.idempotencyKey)).size).toBe(1);
  });
});

describe("the tabs of the mascot chat during a restart", () => {
  async function secondTab() {
    render(<ChatPopup isOpen onClose={() => {}} />);
    await screen.findByText(GREETING);
    const plus = await screen.findByTestId("chat-new-tab");
    await waitFor(() => expect(plus).not.toBeDisabled());
    fireEvent.click(plus);
    await wait(60);
  }
  const tabs = () => screen.getAllByRole("tab");

  it("a message refused in one tab goes to that tab after the restart, with another one open", async () => {
    await secondTab();
    onSend = [DRAINING, "take"];
    await say("For the second tab");
    fireEvent.click(tabs()[0]);
    await wait(40);
    restart();
    await waitFor(() => expect(sends()).toHaveLength(2), { timeout: 5_000 });
    expect(sends()[0].sessionKey).not.toBe(MAIN);
    expect(sends()[1]).toEqual(sends()[0]);
    await wait(200);
    // In the transcript: a tab is named after its first message.
    const transcript = () => within(document.getElementById("chat-transcript-panel")!);
    expect(transcript().queryByText("For the second tab")).toBeNull();
    fireEvent.click(tabs()[1]);
    await transcript().findByText("For the second tab");
    await wait(100);
    expect(screen.queryByTestId("chat-turn-status")).not.toBeNull();
  });

  it("a turn cut in a tab the owner left has its line when they are back", async () => {
    await secondTab();
    await say("For the second tab");
    stored("For the second tab", sends()[0].sessionKey);
    fireEvent.click(tabs()[0]);
    await wait(40);
    restart();
    await hellos(2);
    await wait(100);
    expect(screen.queryByText(INTERRUPTED)).toBeNull();
    fireEvent.click(tabs()[1]);
    await screen.findByText(INTERRUPTED);
    expect(sends()).toHaveLength(1);
  });
});
