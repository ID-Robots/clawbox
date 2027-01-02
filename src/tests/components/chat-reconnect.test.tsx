import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@/tests/helpers/test-utils";
import ChatPopup from "@/components/ChatPopup";
import ChatApp from "@/components/ChatApp";
import { resetHarnessCache } from "@/lib/client-harness";
import { CHAT_ATTACH_EVENT } from "@/lib/ui-events";

// Mounts of both chats: see test-timeout-hygiene.test.ts for the ceiling.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

/**
 * TASK-3965 — a chat whose connection dropped comes back by itself.
 *
 * A gateway start can take eight minutes; the chat gave up after five (the
 * popup) or after one try (the full page), lost the message that was on its
 * way, and covered the conversation meanwhile.
 */

const MAIN = "agent:main:main";

/** What the gateway knows, whichever socket asks. */
const box = {
  up: true,
  ackSends: true,
  ackStops: true,
  finishAtOnce: false,
  activeRun: false,
  history: [] as Array<Record<string, unknown>>,
  /** The runs it started, by idempotency key: a second send of one starts nothing. */
  runs: [] as string[],
  historyRefusal: null as Record<string, unknown> | null,
  /** Holds back the answers of history reads while it is a list. */
  heldReads: null as Array<() => void> | null,
  closeCode: 1006,
  closeReason: "",
  /** The box's own list of tabs, when a test has another device change it. */
  tabs: null as unknown[] | null,
};
let sockets: FakeGateway[] = [];
let sent: Array<{ method: string; params: Record<string, unknown> }> = [];

class FakeGateway {
  static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
  readyState = FakeGateway.CONNECTING;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(public url: string) {
    sockets.push(this);
    setTimeout(() => {
      if (this.readyState === FakeGateway.CLOSED) return;
      if (!box.up) { this.drop(); return; }
      this.readyState = FakeGateway.OPEN;
      this.emit({ type: "event", event: "connect.challenge", payload: { nonce: "n" } });
    }, 1);
  }

  send(raw: string) {
    const frame = JSON.parse(raw) as { type: string; id: string; method: string; params: Record<string, unknown> };
    if (frame.type !== "req") return;
    sent.push({ method: frame.method, params: frame.params });
    const answer = (payload: unknown) => setTimeout(() => this.emit({ type: "res", id: frame.id, ok: true, payload }), 1);
    if (frame.method === "connect") { answer({ snapshot: { sessionDefaults: { mainSessionKey: MAIN } } }); return; }
    if (frame.method === "chat.history") {
      if (box.historyRefusal) {
        const error = box.historyRefusal;
        setTimeout(() => this.emit({ type: "res", id: frame.id, ok: false, error }), 1);
        return;
      }
      const read = { messages: [...box.history], sessionInfo: { hasActiveRun: box.activeRun } };
      if (box.heldReads) box.heldReads.push(() => this.emit({ type: "res", id: frame.id, ok: true, payload: read }));
      else answer(read);
      return;
    }
    if (frame.method === "chat.send") {
      const runId = String(frame.params.idempotencyKey);
      const known = box.runs.includes(runId);
      if (!known) {
        box.runs.push(runId);
        box.history.push(user(String(frame.params.message), runId));
        if (box.finishAtOnce) box.history.push(reply(`Answer to ${String(frame.params.message)}`, runId));
        else box.activeRun = true;
      }
      if (!box.ackSends) return;
      answer({ runId, status: known ? (box.activeRun ? "in_flight" : "ok") : "started" });
      return;
    }
    if (frame.method === "chat.abort" && !box.ackStops) return;
    answer({});
  }

  close() { this.readyState = FakeGateway.CLOSED; }

  /** On its way out: no request goes through any more, and `close` has not been said yet. */
  closing() { this.readyState = FakeGateway.CLOSING; }

  drop() {
    if (this.readyState === FakeGateway.CLOSED) return;
    this.readyState = FakeGateway.CLOSED;
    this.onclose?.({ code: box.closeCode, reason: box.closeReason } as CloseEvent);
  }

  emit(data: unknown) {
    if (this.readyState !== FakeGateway.OPEN) return;
    this.onmessage?.({ data: JSON.stringify(data) } as MessageEvent);
  }
}

let clock = 1_700_000_000_000;
const user = (text: string, runId: string) => ({ role: "user", content: [{ type: "text", text }], timestamp: ++clock, idempotencyKey: `${runId}:user` });
const reply = (text: string, runId: string) => ({ role: "assistant", content: [{ type: "text", text }], timestamp: ++clock, __openclaw: { runId } });

const live = () => sockets[sockets.length - 1];
const stops = () => sent.filter((f) => f.method === "chat.abort").map((f) => f.params);
const sends = () => sent.filter((f) => f.method === "chat.send").map((f) => ({ key: f.params.idempotencyKey, text: f.params.message, to: f.params.sessionKey }));
const box_ = () => screen.getByRole("textbox") as HTMLTextAreaElement;

async function advance(ms: number) {
  // A commit first: what the last act rendered may have armed the timer waited for.
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  for (let left = ms; left > 0; left -= 3_000) {
    await act(async () => { await vi.advanceTimersByTimeAsync(Math.min(left, 3_000)); });
  }
}

async function type(text: string) {
  await act(async () => { fireEvent.change(box_(), { target: { value: text } }); });
  await act(async () => { fireEvent.keyDown(box_(), { key: "Enter", shiftKey: false }); });
  await advance(10);
}

/** The gateway goes away under every open chat; new sockets are refused until `box.up`. */
async function gatewayGone() {
  box.up = false;
  await act(async () => { live().drop(); });
}

/** Nothing red, no covered conversation, no button to press: the one calm line, by the message box. */
function expectCalm(conversation: string) {
  const line = screen.getByTestId("chat-away");
  expect(line).toHaveAttribute("role", "status");
  expect(screen.getByText(conversation)).toBeVisible();
  expect(screen.queryByText("Could not connect to gateway")).toBeNull();
  expect(screen.queryByText("chat.retry")).toBeNull();
  expect(screen.queryByText("chat.reconnect")).toBeNull();
  expect(screen.queryByText(/Restarting chat/i)).toBeNull();
  // After the conversation and before the message box.
  const transcript = screen.getByText(conversation);
  expect(transcript.compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(line.compareDocumentPosition(box_()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
}

async function start(chat: React.ReactElement, up = true) {
  vi.useFakeTimers();
  Object.assign(box, {
    up, ackSends: true, ackStops: true, finishAtOnce: false, activeRun: false, runs: [], historyRefusal: null, heldReads: null, closeCode: 1006, closeReason: "", tabs: null,
    history: [reply("Good morning.", "r0")],
  });
  sockets = [];
  sent = [];
  resetHarnessCache();
  window.localStorage.clear();
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal("WebSocket", FakeGateway as unknown as typeof WebSocket);
  vi.stubGlobal("fetch", vi.fn(async (input: unknown) => {
    const url = String(input);
    const data = url.includes("/gateway/ws-config") ? { token: "t", wsUrl: "ws://localhost/gw" }
      : url.includes("/harness/active") ? { active: "openclaw", edition: "openclaw" }
      : url.includes("/chat/model") ? { options: [], activeOptionId: "" }
      : url.includes("/chat/spoken-history") ? { items: [] }
      : url.includes("/chat/tabs") && box.tabs ? { tabs: box.tabs } : {};
    return { ok: true, status: 200, headers: new Headers(), json: async () => data };
  }));
  render(chat);
  for (let i = 0; i < 5; i++) await advance(100);
  if (up) expect(screen.getByText("Good morning.")).toBeVisible();
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  resetHarnessCache();
});

describe.each([
  ["the desktop chat", () => <ChatPopup isOpen onClose={() => {}} />],
  ["the full-page chat", () => <ChatApp />],
])("%s when its gateway goes away (TASK-3965)", (_name, chat) => {
  beforeEach(() => start(chat()));

  it("reconnects by itself after more than five minutes away, and shows the reply finished meanwhile", async () => {
    await gatewayGone();
    await advance(10 * 60_000);
    expectCalm("Good morning.");
    box.history.push(reply("Finished while you were away.", "r1"));
    box.up = true;
    await advance(20_000);
    expect(screen.getByText("Finished while you were away.")).toBeVisible();
    expect(screen.queryByTestId("chat-away")).toBeNull();
    expect(box_()).toBeEnabled();
  });

  it("asks what the box can do again, once: it may be back with other models", async () => {
    const asked = () => vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes("/chat/capabilities")).length;
    const before = asked();
    await gatewayGone();
    box.up = true;
    await advance(20_000);
    expect(asked()).toBe(before + 1);
  });

  it.each([
    ["the tab gets focus", () => window.dispatchEvent(new Event("focus"))],
    ["the network returns", () => window.dispatchEvent(new Event("online"))],
  ])("reconnects at once when %s", async (_how, arrive) => {
    await gatewayGone();
    await advance(6 * 60_000);
    box.up = true;
    const before = sockets.length;
    await act(async () => { arrive(); });
    await advance(50);
    expect(sockets).toHaveLength(before + 1);
    expect(screen.queryByTestId("chat-away")).toBeNull();
    // One connection, not one per event.
    await act(async () => { arrive(); });
    await advance(60_000);
    expect(sockets).toHaveLength(before + 1);
  });

  it("sends a message that was on its way again after the reconnect, under the same key, once", async () => {
    box.ackSends = false;
    await type("water the plants");
    expect(sends()).toHaveLength(1);
    // The gateway took it; only its answer to the send was lost.
    await gatewayGone();
    await advance(6 * 60_000);
    expect(screen.queryByText(/not connected/i)).toBeNull();
    expect(screen.queryByText(/send it again/i)).toBeNull();
    expectCalm("water the plants");
    box.up = true;
    box.ackSends = true;
    await advance(20_000);
    expect(sends()).toHaveLength(2);
    expect(sends()[1]).toEqual(sends()[0]);
    expect(box.runs).toHaveLength(1);
    expect(screen.getAllByText("water the plants")).toHaveLength(1);
  });

  it("keeps the file of a message it sends again", async () => {
    box.ackSends = false;
    await act(async () => {
      window.dispatchEvent(new CustomEvent(CHAT_ATTACH_EVENT, { detail: { name: "plan.pdf", path: "/data/chat/plan.pdf", type: "application/pdf" } }));
    });
    await type("read this");
    expect(sends()[0].text).toContain("plan.pdf");
    await gatewayGone();
    await advance(60_000);
    box.up = true;
    box.ackSends = true;
    await advance(20_000);
    expect(sends()).toHaveLength(2);
    expect(sends()[1]).toEqual(sends()[0]);
  });

  it("sends nothing later when Stop is pressed on a message held for the connection", async () => {
    await gatewayGone();
    await advance(10_000);
    await type("never mind");
    await act(async () => { fireEvent.click(screen.getByTitle("chat.stop")); });
    box.up = true;
    await advance(20_000);
    expect(sends()).toHaveLength(0);
    expect(screen.queryByTitle("chat.stop")).toBeNull();
  });

  it.each([true, false])("stops a turn the gateway had taken once it is back, when Stop was pressed while away (it answered the send: %s)", async (answered) => {
    box.ackSends = answered;
    await type("write a long story");
    const [{ key, to }] = sends();
    await gatewayGone();
    await advance(10_000);
    await act(async () => { fireEvent.click(screen.getByTitle("chat.stop")); });
    expect(screen.queryByTitle("chat.stop")).toBeNull();
    expect(screen.getAllByText("chat.stopped")).toHaveLength(1);
    box.up = true;
    await advance(20_000);
    expect(stops()).toEqual([{ sessionKey: to, runId: key }]);
    expect(sends()).toHaveLength(1);
    // What the gateway still says of it changes nothing here.
    await act(async () => {
      live().emit({ type: "event", event: "chat", payload: { runId: key, sessionKey: to, state: "delta", deltaText: "Once upon", message: reply("Once upon", String(key)) } });
      live().emit({ type: "event", event: "chat", payload: { runId: key, sessionKey: to, state: "aborted" } });
    });
    await advance(100);
    expect(screen.queryAllByText("chat.stopped").length).toBeLessThan(2);
    expect(screen.queryByText("Once upon")).toBeNull();
    // Told once, however often the chat reconnects.
    await act(async () => { live().drop(); });
    await advance(20_000);
    expect(stops()).toHaveLength(1);
  });

  it("tells the gateway of a Stop again when the connection drops under it", async () => {
    await type("write a long story");
    const [{ key, to }] = sends();
    await gatewayGone();
    await advance(10_000);
    await act(async () => { fireEvent.click(screen.getByTitle("chat.stop")); });
    box.up = true;
    box.ackStops = false;
    await advance(20_000);
    const heard = stops().length;
    expect(heard).toBeGreaterThan(0);
    box.ackStops = true;
    await act(async () => { live().drop(); });
    await advance(20_000);
    expect(stops().length).toBeGreaterThan(heard);
    expect(new Set(stops().map((stop) => JSON.stringify(stop)))).toEqual(new Set([JSON.stringify({ sessionKey: to, runId: key })]));
  });

  it("holds a message sent over a socket that is closing until the next one", async () => {
    live().closing();
    await type("anyone there?");
    expect(sends()).toHaveLength(0);
    await act(async () => { live().readyState = FakeGateway.OPEN; live().drop(); });
    await advance(20_000);
    expect(sends().map((s) => s.text)).toEqual(["anyone there?"]);
  });

  it("holds a message typed while away and sends it when the gateway is back", async () => {
    await gatewayGone();
    await advance(60_000);
    await type("buy milk");
    expect(sends()).toHaveLength(0);
    await advance(5 * 60_000);
    box.up = true;
    await advance(20_000);
    expect(sends().map((s) => s.text)).toEqual(["buy milk"]);
    expect(screen.getAllByText("buy milk")).toHaveLength(1);
  });

  it("stops waiting for a reply the gateway finished while the chat was away", async () => {
    await type("how far is the moon");
    expect(sends()).toHaveLength(1);
    await gatewayGone();
    await advance(6 * 60_000);
    box.history.push(reply("About 384,000 km.", String(sends()[0].key)));
    box.activeRun = false;
    box.up = true;
    await advance(20_000);
    expect(screen.getAllByText("About 384,000 km.")).toHaveLength(1);
    // The next message goes out rather than behind a turn that is over.
    await type("and the sun");
    expect(sends().map((s) => s.text)).toEqual(["how far is the moon", "and the sun"]);
  });

  it("keeps what a cut-off reply had said, its picture as a picture, through later reads", async () => {
    await type("draw me a boat");
    const runId = String(sends()[0].key);
    await act(async () => {
      live().emit({ type: "event", event: "chat", payload: { runId, sessionKey: sends()[0].to, state: "delta", message: { role: "assistant", content: [{ type: "text", text: "Here is the hull\nMEDIA:/home/clawbox/.openclaw/media/hull.png\nand now the sails" }] } } });
    });
    await advance(500);
    await gatewayGone();
    box.activeRun = false;
    box.up = true;
    await advance(20_000);
    expect(screen.getByText(/and now the sails/)).toBeVisible();
    await act(async () => { live().drop(); });
    await advance(20_000);
    expect(screen.getByText(/and now the sails/)).toBeVisible();
    expect(document.querySelectorAll('img[src*="hull.png"]')).toHaveLength(1);
    expect(screen.queryByText(/MEDIA:/)).toBeNull();
  });

  it("keeps the picture of a reply cut off before it said a word", async () => {
    await type("draw me a boat");
    await act(async () => {
      live().emit({ type: "event", event: "chat", payload: { runId: sends()[0].key, sessionKey: sends()[0].to, state: "delta", message: { role: "assistant", content: [{ type: "text", text: "MEDIA:/home/clawbox/.openclaw/media/hull.png\n" }] } } });
    });
    await advance(500);
    await gatewayGone();
    box.activeRun = false;
    box.up = true;
    await advance(20_000);
    expect(document.querySelectorAll('img[src*="hull.png"]')).toHaveLength(1);
  });

  it("keeps what was said of a reply whose run the restarted gateway reports as failed", async () => {
    await type("write a long story");
    const [{ key, to }] = sends();
    await act(async () => {
      live().emit({ type: "event", event: "chat", payload: { runId: key, sessionKey: to, state: "delta", message: { role: "assistant", content: [{ type: "text", text: "Once upon a mountain" }] } } });
    });
    await advance(500);
    await gatewayGone();
    box.up = true;
    await advance(20_000);
    box.activeRun = false;
    await act(async () => { live().emit({ type: "event", event: "chat", payload: { runId: key, sessionKey: to, state: "error", errorMessage: "I did not resume this run after the Gateway restarted." } }); });
    await advance(500);
    expect(screen.getByText(/Once upon a mountain/)).toBeVisible();
    await act(async () => { live().drop(); });
    await advance(20_000);
    expect(screen.getByText(/Once upon a mountain/)).toBeVisible();
  });

  it("stops waiting for a reply it is told is already done when it sends the message again", async () => {
    box.ackSends = false;
    box.finishAtOnce = true;
    await type("name a colour");
    await gatewayGone();
    await advance(6 * 60_000);
    box.up = true;
    box.ackSends = true;
    await advance(20_000);
    expect(screen.getAllByText("Answer to name a colour")).toHaveLength(1);
    expect(box.runs).toHaveLength(1);
    await type("another one");
    expect(sends().at(-1)?.text).toBe("another one");
  });

  it("waits out a gateway whose session storage is not ready yet", async () => {
    await gatewayGone();
    await advance(10_000);
    // Seen without the core's `retryable` flag.
    box.historyRefusal = { code: "UNAVAILABLE", message: "Session access facts are unavailable; retry after session storage is ready." };
    box.history.push(reply("Here is the list.", "r2"));
    box.up = true;
    await advance(10_000);
    expect(screen.queryByText("This conversation could not be restored.")).toBeNull();
    box.historyRefusal = null;
    await advance(20_000);
    expect(screen.getByText("Here is the list.")).toBeVisible();
    expect(screen.queryByText("This conversation could not be restored.")).toBeNull();
  });

  it("still ends in an error, by the message box, when the sign-in is refused", async () => {
    box.closeCode = 1008;
    box.closeReason = "unauthorized";
    await gatewayGone();
    await advance(100);
    const line = screen.getByTestId("chat-connection-error");
    expect(line).toHaveTextContent("unauthorized");
    expect(screen.queryByTestId("chat-away")).toBeNull();
    expect(screen.getByText("Good morning.").compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("comes back by itself from a refusal that passes, after a longer wait", async () => {
    box.closeCode = 1008;
    box.closeReason = "rate limited";
    await gatewayGone();
    box.up = true;
    const before = sockets.length;
    await advance(20_000);
    expect(sockets).toHaveLength(before);
    expect(screen.getByTestId("chat-connection-error")).toHaveTextContent("rate limited");
    await advance(15_000);
    expect(sockets).toHaveLength(before + 1);
    expect(screen.queryByTestId("chat-connection-error")).toBeNull();
    expect(box_()).toBeEnabled();
  });

  it("sends nothing again when Stop came before the chat noticed the drop", async () => {
    box.ackSends = false;
    box.ackStops = false;
    await type("write a long story");
    expect(sends()).toHaveLength(1);
    await act(async () => { fireEvent.click(screen.getByTitle("chat.stop")); });
    await gatewayGone();
    box.ackSends = true;
    box.up = true;
    await advance(20_000);
    expect(sends()).toHaveLength(1);
    await type("something else");
    expect(sends().map((s) => s.text)).toEqual(["write a long story", "something else"]);
  });

  it("tells the gateway of a Stop pressed while it waits out a refusal", async () => {
    await type("write a long story");
    const [{ key, to }] = sends();
    box.closeCode = 1008;
    box.closeReason = "rate limited";
    await gatewayGone();
    await act(async () => { fireEvent.click(screen.getByTitle("chat.stop")); });
    expect(screen.queryByTitle("chat.stop")).toBeNull();
    box.up = true;
    await advance(35_000);
    expect(stops()).toEqual([{ sessionKey: to, runId: key }]);
  });

  it("keeps a message held through a refusal that passes, and sends it once", async () => {
    await gatewayGone();
    await type("still there?");
    box.closeCode = 1008;
    box.closeReason = "rate limited";
    await advance(5_000);
    expect(screen.getByTestId("chat-connection-error")).toHaveTextContent("rate limited");
    expect(screen.queryByText(/could not deliver/i)).toBeNull();
    box.up = true;
    await advance(35_000);
    expect(sends().map((s) => s.text)).toEqual(["still there?"]);
    expect(screen.getAllByText("still there?")).toHaveLength(1);
  });

  it("keeps the order of what was typed while the message before it was on its way", async (context) => {
    // The full page takes one message at a time.
    if (_name !== "the desktop chat") return context.skip();
    box.ackSends = false;
    await type("first");
    await type("second");
    await type("third");
    expect(sends().map((s) => s.text)).toEqual(["first"]);
    await gatewayGone();
    await advance(60_000);
    box.finishAtOnce = true;
    box.activeRun = false;
    box.up = true;
    box.ackSends = true;
    await advance(20_000);
    expect(sends().map((s) => s.text)).toEqual(["first", "first", "second"]);
    expect(box.runs).toHaveLength(2);
  });
});

describe.each([
  ["the desktop chat", () => <ChatPopup isOpen onClose={() => {}} />],
  ["the full-page chat", () => <ChatApp />],
])("%s opened while its gateway starts (TASK-3965)", (_name, chat) => {
  it("connects by itself once the gateway is there", async () => {
    await start(chat(), false);
    await advance(60_000);
    expect(screen.queryByText("Could not connect to gateway")).toBeNull();
    box.up = true;
    await advance(20_000);
    expect(screen.getByText("Good morning.")).toBeVisible();
  });

  it("says so, with a button, when the gateway never comes", async () => {
    await start(chat(), false);
    await advance(12 * 60_000);
    expect(screen.getByText("Could not connect to gateway")).toBeVisible();
    // The button starts the wait afresh, whichever of them it is: the gateway may still be starting.
    const buttons = screen.getAllByText(/^chat\.(retry|reconnect)$/).length;
    for (let at = 0; at < buttons; at++) {
      await act(async () => { fireEvent.click(screen.getAllByText(/^chat\.(retry|reconnect)$/)[at]); });
      await advance(30_000);
      expect(screen.queryByText("Could not connect to gateway")).toBeNull();
      await advance(12 * 60_000);
      expect(screen.getByText("Could not connect to gateway")).toBeVisible();
    }
    await act(async () => { fireEvent.click(screen.getAllByText(/^chat\.(retry|reconnect)$/)[0]); });
    await advance(5_000);
    box.up = true;
    await advance(20_000);
    expect(screen.getByText("Good morning.")).toBeVisible();
  });
});

describe("the desktop chat's other conversations when its gateway goes away (TASK-3965)", () => {
  beforeEach(() => start(<ChatPopup isOpen onClose={() => {}} />));

  const newTab = async () => { await act(async () => { fireEvent.click(screen.getByTestId("chat-new-tab")); }); await advance(50); };
  const pickTab = async (at: number) => { await act(async () => { fireEvent.click(screen.getAllByRole("tab")[at]); }); await advance(50); };
  const back = async () => { box.up = true; await advance(20_000); };

  it("stops waiting for a reply missed in a conversation it was returned to", async () => {
    await type("how far is the moon");
    await newTab();
    await type("and the sun");
    await pickTab(0);
    expect(screen.getByTitle("chat.stop")).toBeVisible();
    await gatewayGone();
    box.activeRun = false;
    await back();
    expect(screen.queryByTitle("chat.stop")).toBeNull();
    await type("thanks");
    expect(sends().at(-1)?.text).toBe("thanks");
  });

  it("keeps a new reply running when the one stopped while away ends late", async () => {
    await type("write a long story");
    const [{ key, to }] = sends();
    await gatewayGone();
    await act(async () => { fireEvent.click(screen.getByTitle("chat.stop")); });
    box.activeRun = false;
    await back();
    await type("a short one");
    expect(sends().at(-1)?.text).toBe("a short one");
    await newTab();
    await act(async () => { live().emit({ type: "event", event: "chat", payload: { runId: key, sessionKey: to, state: "aborted" } }); });
    await pickTab(0);
    expect(screen.getByTitle("chat.stop")).toBeVisible();
  });

  it("keeps the next message running when a late read ends the one before it again", async () => {
    box.ackSends = false;
    box.finishAtOnce = true;
    await type("name a colour");
    await type("write a long story");
    await gatewayGone();
    box.up = true;
    box.ackSends = true;
    box.heldReads = [];
    await advance(20_000);
    expect(sends().map((s) => s.text)).toEqual(["name a colour", "name a colour"]);
    const late = box.heldReads.at(-1)!;
    box.heldReads = null;
    box.finishAtOnce = false;
    await act(async () => { live().emit({ type: "event", event: "session.message", payload: { sessionKey: sends()[0].to, message: box.history.at(-1) } }); });
    await advance(5_000);
    expect(sends().at(-1)?.text).toBe("write a long story");
    await newTab();
    await act(async () => { late(); });
    await advance(100);
    await pickTab(0);
    expect(screen.getByTitle("chat.stop")).toBeVisible();
  });

  it("does not let another conversation's read settle the one that missed its reply", async () => {
    await type("how far is the moon");
    await newTab();
    await pickTab(0);
    await gatewayGone();
    box.historyRefusal = { code: "UNAVAILABLE", message: "session history is rebuilding; retry shortly", retryable: true };
    await back();
    box.activeRun = false;
    await pickTab(1);
    box.historyRefusal = null;
    await advance(20_000);
    await pickTab(0);
    await advance(1_000);
    expect(screen.queryByTitle("chat.stop")).toBeNull();
  });

  it("sends what was on its way in two conversations again, each in its own", async () => {
    box.ackSends = false;
    await type("buy milk");
    await newTab();
    await type("feed the cat");
    const first = sends();
    expect(new Set(first.map((s) => s.to)).size).toBe(2);
    await gatewayGone();
    await advance(60_000);
    box.ackSends = true;
    await back();
    expect(sends().slice(2).map((s) => s.key).sort()).toEqual(first.map((s) => s.key).sort());
    expect(sends().slice(2)).toEqual(expect.arrayContaining(first));
    // The one not on screen still counts as working, so its reply can mark it.
    expect(screen.getAllByRole("tab")[0]).toHaveAccessibleName(/tabBusy/);
  });

  it("sends nothing to a conversation that was closed while the gateway was away", async () => {
    await newTab();
    await gatewayGone();
    await type("never mind");
    await act(async () => { fireEvent.click(screen.getAllByTestId("chat-tab-close").at(-1)!); });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Delete" })); });
    await back();
    expect(sends()).toHaveLength(0);
    expect(screen.queryByTitle("chat.stop")).toBeNull();
  });

  it("sends nothing to a conversation that was closed while the chat waited out a refusal", async () => {
    await newTab();
    await type("write a long story");
    await type("never mind");
    box.closeCode = 1008;
    box.closeReason = "rate limited";
    await gatewayGone();
    await act(async () => { fireEvent.click(screen.getByTitle("chat.stop")); });
    await advance(100);
    await act(async () => { fireEvent.click(screen.getAllByTestId("chat-tab-close").at(-1)!); });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Delete" })); });
    box.up = true;
    await advance(35_000);
    expect(sends().map((s) => s.text)).toEqual(["write a long story"]);
  });

  it("sends nothing to a conversation another device closed while the gateway was away", async () => {
    await newTab();
    await gatewayGone();
    await type("never mind");
    box.tabs = [];
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    await advance(100);
    expect(screen.queryAllByTestId("chat-tab-close")).toHaveLength(0);
    await back();
    expect(sends()).toHaveLength(0);
    expect(screen.queryByTitle("chat.stop")).toBeNull();
  });

  it("takes a pasted picture while the gateway is away, like a dropped one", async () => {
    await gatewayGone();
    const file = new File(["x"], "shot.png", { type: "image/png" });
    const taken = !fireEvent.paste(box_(), { clipboardData: { items: [{ kind: "file", type: "image/png", getAsFile: () => file }] } });
    await advance(100);
    expect(taken).toBe(true);
  });

  it("stops waiting for a reply that ended while a provider switch had the connection", async () => {
    await type("how far is the moon");
    await act(async () => { window.dispatchEvent(new CustomEvent("clawbox:primary-ai-configured", { detail: {} })); });
    box.history.push(reply("About 384,000 km.", String(sends()[0].key)));
    box.activeRun = false;
    await act(async () => { live().drop(); });
    await advance(20_000);
    expect(screen.getByText("About 384,000 km.")).toBeVisible();
    expect(screen.queryByTitle("chat.stop")).toBeNull();
  });
});

it.each([
  ["the desktop chat", () => <ChatPopup isOpen onClose={() => {}} />],
  ["the full-page chat", () => <ChatApp />],
])("%s opened while the gateway starts asks what the box can do once it is there (TASK-4000)", async (_name, chat) => {
  await start(chat(), false);
  const asked = () => vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes("/chat/capabilities")).length;
  const before = asked();
  box.up = true;
  await advance(20_000);
  expect(screen.getByText("Good morning.")).toBeVisible();
  expect(asked()).toBe(before + 1);
});
