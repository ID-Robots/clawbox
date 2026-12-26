import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@/tests/helpers/test-utils";
import ChatPopup from "@/components/ChatPopup";
import { resetHarnessCache } from "@/lib/client-harness";

// A jsdom mount of `ChatPopup` — the fake gateway handshake, the model seed,
// the transcript — costs seconds under a full parallel run, and a case does it
// once and then waits on several sub-5 s `waitFor`s in series. Every component
// suite that mounts it declares both ceilings; `test-timeout-hygiene.test.ts`
// is the rule, and says there why 5 s is the wrong budget here and 30 s still
// fails a test that has genuinely hung.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });


/**
 * The OpenClaw wire contract, pinned.
 *
 * Every OpenClaw customer is on this path and the installed base for the other
 * harness is close to nothing, so a regression here is the whole risk of
 * putting a transport abstraction under this surface. This test asserts the
 * EXACT method names and parameter shapes the chat puts on the socket, and it
 * is the acceptance criterion for the adapter: it must keep passing unchanged.
 *
 * If a parameter shape has to move to make an adapter fit, that is the design
 * being wrong — not this test.
 */

const SEED_TEXT = "Your tabby is ready";

function assistantMessage(text: string, timestamp: number) {
  return { role: "assistant", content: [{ type: "text", text }], timestamp };
}

let history: unknown[] = [];
// What the next `chat.send`s are refused with: the error frame, and whether the
// gateway also broadcasts the failure as a `chat` error for that run.
let sendRefusals: Array<{ error: Record<string, unknown>; broadcast: boolean }> = [];
const sent: Array<Record<string, unknown>> = [];
const sockets: FakeGatewayWs[] = [];
const socket = () => sockets[sockets.length - 1] ?? null;

class FakeGatewayWs {
  static readonly OPEN = 1;
  readyState = FakeGatewayWs.OPEN;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(public url: string) {
    sockets.push(this);
    setTimeout(() => this.emit({ type: "event", event: "connect.challenge", payload: { nonce: "n" } }), 0);
  }

  send(raw: string) {
    let frame: Record<string, unknown>;
    try { frame = JSON.parse(raw) as Record<string, unknown>; } catch { return; }
    if (frame.type !== "req") return;
    sent.push(frame);
    const id = frame.id as string;
    if (frame.method === "connect") {
      this.respond(id, { snapshot: { sessionDefaults: { mainSessionKey: "agent:main:main" } } });
      return;
    }
    if (frame.method === "chat.history") {
      this.respond(id, { messages: history });
      return;
    }
    if (frame.method === "sessions.reset") {
      history = [];
      this.respond(id, {});
      return;
    }
    const refusal = frame.method === "chat.send" ? sendRefusals.shift() : undefined;
    if (refusal) {
      const params = frame.params as Record<string, unknown>;
      setTimeout(() => {
        this.emit({ type: "res", id, ok: false, error: refusal.error });
        if (refusal.broadcast) {
          this.emit({ type: "event", event: "chat", payload: {
            state: "error", runId: params.idempotencyKey, sessionKey: params.sessionKey, errorMessage: refusal.error.message,
          } });
        }
      }, 0);
      return;
    }
    this.respond(id, { runId: "r1", status: "started" });
  }

  close() {}

  private respond(id: string, payload: unknown) {
    setTimeout(() => this.emit({ type: "res", id, ok: true, payload }), 0);
  }

  emit(data: unknown) {
    this.onmessage?.({ data: JSON.stringify(data) } as MessageEvent);
  }
}

function installFetch() {
  vi.stubGlobal("fetch", vi.fn(async (input: unknown) => {
    const url = String(input);
    if (url.includes("/setup-api/gateway/ws-config")) {
      return { ok: true, json: async () => ({ token: "t", wsUrl: "ws://localhost/gw" }) };
    }
    if (url.includes("/setup-api/harness/active")) {
      return { ok: true, json: async () => ({ active: "openclaw", edition: "openclaw" }) };
    }
    if (url.includes("/setup-api/chat/capabilities")) {
      return { ok: true, json: async () => ({ harness: "openclaw", facts: { hasClawaiToken: true, hermesSupportsImages: false, onboardingArmed: true } }) };
    }
    if (url.includes("/setup-api/chat/model")) {
      return {
        ok: true,
        json: async () => ({
          activeOptionId: "primary",
          activeModel: "claude-opus-4",
          activeSource: "primary",
          activeLabel: "Anthropic Claude",
          options: [{
            id: "primary", label: "Anthropic Claude", model: "claude-opus-4",
            provider: "anthropic", available: true, settingsSection: "ai", isLocal: false,
          }],
          primary: { available: true, label: "Anthropic Claude", model: "claude-opus-4" },
          local: { available: false, label: null, model: null },
        }),
      };
    }
    if (url.includes("/setup-api/chat/spoken-history")) {
      return { ok: true, json: async () => ({ items: [] }) };
    }
    return { ok: true, json: async () => ({}) };
  }));
}

const framesFor = (method: string) => sent.filter((f) => f.method === method);

async function mountReady() {
  render(<ChatPopup isOpen onClose={() => {}} />);
  await waitFor(() => expect(socket()).not.toBeNull());
  await screen.findByText(SEED_TEXT);
}

describe("gateway wire contract", () => {
  beforeEach(() => {
    history = [assistantMessage(SEED_TEXT, 500)];
    sendRefusals = [];
    sent.length = 0;
    sockets.length = 0;
    resetHarnessCache();
    window.localStorage.clear();
    Element.prototype.scrollIntoView = vi.fn();
    vi.stubGlobal("WebSocket", FakeGatewayWs as unknown as typeof WebSocket);
    installFetch();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    resetHarnessCache();
  });

  it("reads history as chat.history{sessionKey,limit:50}", async () => {
    await mountReady();
    const frames = framesFor("chat.history");
    expect(frames.length).toBeGreaterThan(0);
    expect(frames[0].params).toEqual({ sessionKey: "agent:main:main", limit: 50 });
  });

  it("subscribes to transcript appends as sessions.messages.subscribe{key,includeApprovals}", async () => {
    await mountReady();
    // A generated picture is produced by a SEPARATE background run whose reply
    // reaches the chat stream with its MEDIA: directive stripped, so this
    // subscription is the only way the surface learns the transcript gained
    // something the live turn could not render.
    //
    // `includeApprovals: true` rides on the same call (TASK-704). The core's
    // own note is that the opt-in is per subscribe and NOT sticky —
    // re-subscribing without it removes an existing approval subscription — so
    // the flag belongs in the wire contract rather than in one call site's
    // memory, which is why it is pinned here.
    await waitFor(() => expect(framesFor("sessions.messages.subscribe")).toHaveLength(1));
    expect(framesFor("sessions.messages.subscribe")[0].params).toEqual({
      key: "agent:main:main",
      includeApprovals: true,
    });
  });

  it("sends a turn as chat.send{sessionKey,message,deliver:false,idempotencyKey}", async () => {
    await mountReady();
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "hello there" } });
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" });

    await waitFor(() => expect(framesFor("chat.send").length).toBeGreaterThan(0));
    const params = framesFor("chat.send")[0].params as Record<string, unknown>;
    expect(params.sessionKey).toBe("agent:main:main");
    expect(params.message).toBe("hello there");
    // `deliver:false` keeps the reply on this socket instead of pushing it out
    // through the delivery channels.
    expect(params.deliver).toBe(false);
    expect(typeof params.idempotencyKey).toBe("string");
    expect(String(params.idempotencyKey).length).toBeGreaterThan(0);
  });

  // `sessions.reset{key,reason:'new'}` is pinned at the adapter level now
  // (openclaw-gateway-adapter-reset.test.ts): the strip's + opens the gateway
  // UI in a new tab instead of resetting this thread, and the only remaining
  // caller is the provider-switch flow.

  it("pushes the sticky reasoning default as sessions.patch{key,thinkingLevel}", async () => {
    await mountReady();
    await waitFor(() => expect(framesFor("sessions.patch").length).toBeGreaterThan(0));
    const params = framesFor("sessions.patch")[0].params as Record<string, unknown>;
    expect(params.key).toBe("agent:main:main");
    expect(typeof params.thinkingLevel).toBe("string");
  });

  it("stops a run as chat.abort{sessionKey}", async () => {
    await mountReady();
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "long one" } });
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" });
    const stop = await screen.findByTitle(/stop/i);
    fireEvent.click(stop);
    await waitFor(() => expect(framesFor("chat.abort")).toHaveLength(1));
    expect(framesFor("chat.abort")[0].params).toEqual({ sessionKey: "agent:main:main" });
  });

  it("auto-greets an empty transcript exactly once, over the same chat.send", async () => {
    history = [];
    render(<ChatPopup isOpen onClose={() => {}} />);
    await waitFor(() => expect(framesFor("chat.send").length).toBeGreaterThan(0));
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    const greets = framesFor("chat.send");
    expect((greets[0].params as Record<string, unknown>).message).toBe("hi");
    expect((greets[0].params as Record<string, unknown>).deliver).toBe(false);
    expect(greets).toHaveLength(1);
  });

  // TASK-3510: on a fresh trial box the opener's session is created while the
  // claim's defaults still write openclaw.json, and the core refuses that
  // chat.send with "retry" — once as the answer alone, once also broadcast as
  // the run's `chat` error (the session-creation twin). Both words reached the
  // owner as the first chat's only line.
  it.each([
    ["refused alone", { code: "INVALID_REQUEST", message: "Error: Session preparation changed; retry." }, false],
    ["refused and broadcast", { code: "UNAVAILABLE", message: "The original absent session no longer has its prepared creation source" }, true],
    ["session store not ready", { code: "UNAVAILABLE", message: "SessionMutationFactsUnavailableError: Session access facts are unavailable; retry after session storage is ready. <- Error: Session sharing acquisition is no longer current" }, false],
    // TASK-3710: a new box's first chat, sent at once after setup.
    ["session changed before the send", { code: "INVALID_REQUEST", message: "SessionMutationAuthorizationChangedError: session changed before chat.send; retry the request" }, false],
    ["session changed before the send, and broadcast", { code: "INVALID_REQUEST", message: "SessionMutationAuthorizationChangedError: session changed before chat.send; retry the request" }, true],
  ])("sends the opener again when the core says the session preparation changed (%s)", async (_label, error, broadcast) => {
    history = [];
    sendRefusals = [{ error, broadcast }];
    render(<ChatPopup isOpen onClose={() => {}} />);
    await waitFor(() => expect(framesFor("chat.send")).toHaveLength(2), { timeout: 10_000 });
    const [first, second] = framesFor("chat.send").map((f) => f.params as Record<string, unknown>);
    expect(second.message).toBe("hi");
    expect(second.idempotencyKey).toBe(first.idempotencyKey);
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    expect(screen.queryByText(/preparation|creation source|access facts|went wrong|try again/i)).toBeNull();
  });

  // TASK-4012, a fresh trial box: the model becomes known a second after the
  // opener left, and the patch for it created the conversation under that turn.
  it("pushes the model and effort only after the opener's turn has ended", async () => {
    history = [];
    const answer = globalThis.fetch;
    let modelKnown = () => {};
    const known = new Promise<void>((resolve) => { modelKnown = resolve; });
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes("/setup-api/chat/model")) await known;
      return answer(input, init);
    }));
    render(<ChatPopup isOpen onClose={() => {}} />);
    await waitFor(() => expect(framesFor("chat.send")).toHaveLength(1));
    await act(async () => { modelKnown(); await new Promise((r) => setTimeout(r, 200)); });
    expect(framesFor("sessions.patch")).toHaveLength(0);
    const { idempotencyKey } = framesFor("chat.send")[0].params as Record<string, unknown>;
    await act(async () => {
      socket()!.emit({ type: "event", event: "chat", payload: { state: "final", runId: idempotencyKey, sessionKey: "agent:main:main", message: assistantMessage("Hello!", 900) } });
    });
    await waitFor(() => expect(framesFor("sessions.patch")).toHaveLength(1));
  });

  // The owner typed before the box had said that an introduction is waiting.
  it("sends no opener beside a first message the owner already sent", async () => {
    history = [];
    const answer = globalThis.fetch;
    let armed = false;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes("/setup-api/chat/capabilities") && !armed) {
        return { ok: true, json: async () => ({ harness: "openclaw", facts: { hasClawaiToken: true } }) } as Response;
      }
      return answer(input, init);
    }));
    render(<ChatPopup isOpen onClose={() => {}} />);
    await waitFor(() => expect((screen.getByRole("textbox") as HTMLTextAreaElement).disabled).toBe(false));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "hello there" } });
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" });
    await waitFor(() => expect(framesFor("chat.send")).toHaveLength(1));
    armed = true;
    await act(async () => {
      window.dispatchEvent(new Event("clawbox:providers-changed"));
      await new Promise((r) => setTimeout(r, 1_500));
    });
    expect(framesFor("chat.send").map((f) => (f.params as Record<string, unknown>).message)).toEqual(["hello there"]);
    expect(screen.getByText("hello there")).toBeTruthy();
  });

  // The same words for a turn the gateway had already taken: nobody asks again,
  // so the frame ends it. Ignored, the first chat span for good, its box locked.
  it("ends a turn that was taken and then failed on its session preparation", async () => {
    history = [];
    render(<ChatPopup isOpen onClose={() => {}} />);
    await waitFor(() => expect(framesFor("chat.send")).toHaveLength(1));
    const { idempotencyKey } = framesFor("chat.send")[0].params as Record<string, unknown>;
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).disabled).toBe(true);
    await act(async () => {
      socket()!.emit({ type: "event", event: "chat", payload: { state: "error", runId: idempotencyKey, sessionKey: "agent:main:main", errorMessage: "Error: The original absent session no longer has its prepared creation source" } });
    });
    await waitFor(() => expect((screen.getByRole("textbox") as HTMLTextAreaElement).disabled).toBe(false));
    expect(screen.queryByTitle(/stop/i)).toBeNull();
    expect(screen.queryByText(/creation source/i)).toBeNull();
  });

  // The owner left the tab while the send was being asked again: the refusal's
  // broadcast twin for that run must not end it there either.
  it("keeps a left tab's turn running when the refusal's broadcast twin arrives after the switch", async () => {
    const message = "The original absent session no longer has its prepared creation source";
    sendRefusals = [{ error: { code: "UNAVAILABLE", message }, broadcast: false }];
    await mountReady();
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "hello there" } });
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" });
    await waitFor(() => expect(framesFor("chat.send")).toHaveLength(1));
    const first = framesFor("chat.send")[0].params as Record<string, unknown>;
    const mainTab = () => screen.getAllByTestId("chat-tab")[0];
    fireEvent.click(screen.getByTestId("chat-new-tab"));
    await waitFor(() => expect(mainTab().getAttribute("aria-selected")).toBe("false"));
    await act(async () => {
      socket()!.emit({ type: "event", event: "chat", payload: { state: "error", runId: first.idempotencyKey, sessionKey: "agent:main:main", errorMessage: message } });
    });
    expect(mainTab().querySelector('[data-testid="chat-tab-busy"]')).not.toBeNull();
    expect(mainTab().querySelector('[data-testid="chat-tab-unread"]')).toBeNull();
    await waitFor(() => expect(framesFor("chat.send")).toHaveLength(2), { timeout: 10_000 });
    const second = framesFor("chat.send")[1].params as Record<string, unknown>;
    expect(second.idempotencyKey).toBe(first.idempotencyKey);
    expect(second.sessionKey).toBe("agent:main:main");
    fireEvent.click(mainTab());
    await waitFor(() => expect(mainTab().getAttribute("aria-selected")).toBe("true"));
    await screen.findByText(SEED_TEXT);
    expect(mainTab().querySelector('[data-testid="chat-tab-busy"]')).not.toBeNull();
    expect(screen.queryByText(/creation source|went wrong|try again/i)).toBeNull();
  });
});
