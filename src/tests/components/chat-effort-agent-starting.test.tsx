// The effort picker right after the gateway restarts.
//
// The socket comes back before the agent does: until the agent's database has
// been inspected and prepared, the gateway refuses the chat's `sessions.patch`
// with "Agent main has not completed startup inspection and preparation … run
// `openclaw doctor --fix`". The chat showed that as a red "Failed to change
// effort" over "Restoring this conversation…" for the few seconds every restart
// takes — a normal state, worded as a fault, with repair advice the owner did
// not need. It now waits for the agent (bounded), shows a quiet "Starting…" on
// the picker meanwhile, and applies the level once the agent takes it.
//
// Mounted against a fake gateway socket, with the wait's numbers shortened so a
// test runs in seconds; the rules themselves are unit-tested in
// src/tests/unit/chat-agent-starting.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@/tests/helpers/test-utils";
import ChatPopup from "@/components/ChatPopup";
import { resetHarnessCache } from "@/lib/client-harness";
import { gatewayFrameError } from "@/lib/chat-gateway-starting";
import { HarnessError, type HarnessAdapter } from "@/lib/harness/transport";
import { useSlashCommands } from "@/lib/use-slash-commands";
import { useGatewayProgressCard } from "@/lib/chat-progress-card";

// See test-timeout-hygiene.test.ts: a jsdom mount of ChatPopup costs seconds
// under a full parallel run.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

vi.mock("@/lib/chat-gateway-starting", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/chat-gateway-starting")>();
  return { ...actual, AGENT_STARTING_RETRY_DELAYS_MS: [250], AGENT_STARTING_DEADLINE_MS: 1_500 };
});

const SEED_TEXT = "Your tabby is ready";
const FLASH_MODEL = "deepseek/deepseek-v4-flash";
const NOT_READY =
  "Agent main has not completed startup inspection and preparation. If this persists, run `openclaw doctor --fix`.";

const sent: Array<Record<string, unknown>> = [];
const sockets: FakeGatewayWs[] = [];
/** How the next `sessions.patch` is answered: null = accepted, else the error frame. */
const patchRefusals: Array<Record<string, unknown> | null> = [];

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
      this.respond(id, { messages: [{ role: "assistant", content: [{ type: "text", text: SEED_TEXT }], timestamp: 500 }] });
      return;
    }
    if (frame.method === "sessions.patch") {
      const refusal = patchRefusals.shift() ?? null;
      if (refusal) {
        setTimeout(() => this.emit({ type: "res", id, ok: false, error: refusal }), 0);
      } else {
        this.respond(id, {});
      }
      return;
    }
    this.respond(id, { runId: "r1", status: "started" });
  }

  close() {
    this.readyState = 3;
    this.onclose?.();
  }

  private respond(id: string, payload: unknown) {
    setTimeout(() => this.emit({ type: "res", id, ok: true, payload }), 0);
  }

  emit(data: unknown) {
    this.onmessage?.({ data: JSON.stringify(data) } as MessageEvent);
  }
}

/** ClawBox AI on Flash, with the reasoning levels the gateway publishes for it. */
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
      return { ok: true, json: async () => ({ harness: "openclaw", facts: { hasClawaiToken: true, hermesSupportsImages: false } }) };
    }
    if (url.includes("/setup-api/ai-models/status")) {
      return { ok: true, json: async () => ({
        clawaiAccountTier: "pro", clawaiTier: "pro",
        clawaiAllowedModels: ["deepseek-v4-flash"],
        clawaiConfigured: true, clawaiLoggedIn: true,
      }) };
    }
    if (url.includes("/setup-api/chat/model")) {
      return {
        ok: true,
        json: async () => ({
          activeOptionId: "clawai",
          activeModel: FLASH_MODEL,
          activeSource: "primary",
          activeLabel: "ClawBox AI",
          options: [{
            id: "clawai", label: "ClawBox AI", model: FLASH_MODEL,
            provider: "clawai", available: true, settingsSection: "ai", isLocal: false,
            thinkingLevels: ["off", "low", "medium", "high"],
          }],
          primary: { available: true, label: "ClawBox AI", model: FLASH_MODEL },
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

const patches = () => sent.filter((f) => f.method === "sessions.patch");
const levelOf = (frame: Record<string, unknown>) => (frame.params as Record<string, unknown>).thinkingLevel;
const picker = (label: string) => screen.findByRole("button", { name: `Reasoning effort: ${label}` }, { timeout: 8_000 });
const noFaultShown = () => {
  expect(screen.queryByText(/Failed to change effort/)).toBeNull();
  expect(screen.queryByText(/doctor --fix/)).toBeNull();
  expect(screen.queryByText(/startup inspection/)).toBeNull();
};

async function mountChat() {
  installFetch();
  render(<ChatPopup isOpen onClose={() => {}} />);
  await screen.findByText(SEED_TEXT);
  await waitFor(() => expect(patches().length).toBeGreaterThan(0));
}

const visibility = Object.getOwnPropertyDescriptor(document, "visibilityState");

beforeEach(() => {
  Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
  sent.length = 0;
  sockets.length = 0;
  patchRefusals.length = 0;
  resetHarnessCache();
  window.localStorage.clear();
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal("WebSocket", FakeGatewayWs as unknown as typeof WebSocket);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  resetHarnessCache();
  if (visibility) Object.defineProperty(document, "visibilityState", visibility);
  else delete (document as { visibilityState?: unknown }).visibilityState;
});

describe("the effort picker while the agent is starting", () => {
  it("shows a quiet Starting…, no error, and applies the level once the agent takes it", async () => {
    // Prose only, as an older core sends it — and flagged final, which the
    // sentence overrides: it says "still running".
    patchRefusals.push(
      { message: NOT_READY },
      { code: "INVALID_REQUEST", retryable: false, message: NOT_READY },
    );
    await mountChat();
    // The first refusal has landed by now (the fake answers on the next tick):
    // this is where the red line used to appear.
    await act(async () => { await new Promise((r) => setTimeout(r, 100)); });
    noFaultShown();

    const starting = await picker("Starting…");
    expect((starting as HTMLButtonElement).disabled).toBe(true);

    await waitFor(() => expect(patches()).toHaveLength(3), { timeout: 8_000 });
    const ready = await picker("Medium");
    expect((ready as HTMLButtonElement).disabled).toBe(false);
    // The level the owner sees is the one that was applied, every try alike.
    expect(patches().map(levelOf)).toEqual(["medium", "medium", "medium"]);
    noFaultShown();
  });

  // TASK-4012: the pick that waited for a new box's first turn met its session still being stored.
  it("asks again, with no error, when the session was still being stored", async () => {
    patchRefusals.push({ code: "UNAVAILABLE", retryable: true, message: "Session patch failed unexpectedly. Retry the request." });
    await mountChat();
    await act(async () => { await new Promise((r) => setTimeout(r, 100)); });
    noFaultShown();
    await waitFor(() => expect(patches()).toHaveLength(2), { timeout: 8_000 });
    await picker("Medium");
    noFaultShown();
  });

  const send = async (text: string) => {
    fireEvent.change(screen.getByRole("textbox"), { target: { value: text } });
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" });
    await waitFor(() => expect(sent.filter((f) => f.method === "chat.send")).toHaveLength(1));
    return sent.find((f) => f.method === "chat.send")!.params as Record<string, unknown>;
  };
  const endTurn = (turn: Record<string, unknown>) => act(async () => {
    sockets[0].emit({ type: "event", event: "chat", payload: {
      state: "final", runId: turn.idempotencyKey, sessionKey: turn.sessionKey,
      message: { role: "assistant", content: [{ type: "text", text: "Done." }], timestamp: 900 },
    } });
  });
  const keysOf = () => patches().map((f) => (f.params as Record<string, unknown>).key);
  const REFUSED = { code: "UNAVAILABLE", retryable: true, message: "Session patch failed unexpectedly. Retry the request." };

  it("does not ask again under a message sent meanwhile, but once its turn has ended", async () => {
    for (let i = 0; i < 20; i++) patchRefusals.push(REFUSED);
    await mountChat();
    await picker("Starting…");
    const turn = await send("hello");
    const before = patches().length;
    patchRefusals.length = 0;
    await act(async () => { await new Promise((r) => setTimeout(r, 700)); });
    expect(patches()).toHaveLength(before);
    await endTurn(turn);
    await waitFor(() => expect(patches()).toHaveLength(before + 1), { timeout: 8_000 });
    noFaultShown();
  });

  it("does not take a new tab's waiting pick to the busy tab the owner goes back to", async () => {
    await mountChat();
    await picker("Medium");
    const turn = await send("hello");
    const toBusyTab = () => keysOf().filter((key) => key === turn.sessionKey).length;
    const before = toBusyTab();
    // Refused for as long as the new tab is open, so its pick is still waiting when it is left.
    for (let i = 0; i < 20; i++) patchRefusals.push(REFUSED);
    fireEvent.click(screen.getByTestId("chat-new-tab"));
    await picker("Starting…");
    fireEvent.click(screen.getAllByTestId("chat-tab")[0]);
    patchRefusals.length = 0;
    await act(async () => { await new Promise((r) => setTimeout(r, 700)); });
    expect(toBusyTab()).toBe(before);
    await endTurn(turn);
    await waitFor(() => expect(toBusyTab()).toBe(before + 1), { timeout: 8_000 });
    noFaultShown();
  });

  it("says so once, plainly, when the agent is still not ready at the bound — and frees the picker", async () => {
    for (let i = 0; i < 60; i++) {
      patchRefusals.push({ code: "UNAVAILABLE", message: "agent unavailable", details: { code: "agent-database-inspection-pending" } });
    }
    await mountChat();

    await screen.findByText(/still starting up/, {}, { timeout: 8_000 });
    noFaultShown();
    const freed = await picker("Medium");
    expect((freed as HTMLButtonElement).disabled).toBe(false);

    // The next re-read owes the push again, and waits again — quietly: one
    // note for an agent that does not come up, not one per wait.
    const before = patches().length;
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    await waitFor(() => expect(patches().length).toBeGreaterThan(before), { timeout: 8_000 });
    await picker("Starting…");
    await picker("Medium");
    expect(screen.getAllByText(/still starting up/)).toHaveLength(1);
    noFaultShown();
  });

  it("a push still waiting when the socket drops is pushed again by the next hello — quietly", async () => {
    // A restart while the agent is still starting: the wait's next try meets a
    // socket that is gone (the status stays 'connected' until the reconnect
    // starts), then the new socket's agent is not ready either, then it is.
    patchRefusals.push({ message: NOT_READY }, { message: NOT_READY });
    await mountChat();
    await picker("Starting…");

    await act(async () => { sockets[0].close(); });
    await waitFor(() => expect(sockets.length).toBeGreaterThan(1), { timeout: 8_000 });
    await waitFor(() => expect(patches()).toHaveLength(3), { timeout: 8_000 });
    await picker("Medium");
    expect(patches().map(levelOf)).toEqual(["medium", "medium", "medium"]);
    noFaultShown();
    expect(screen.queryByText(/Not connected/)).toBeNull();
  });

  it("still reports a gateway refusal that only mentions something not connected", async () => {
    // The socket-gone exemption above is for this chat's own words, not for a
    // refusal that will not change — staying quiet here would leave the pill
    // showing a level the box never took.
    patchRefusals.push({ code: "INVALID_REQUEST", message: "provider account not connected" });
    await mountChat();
    await screen.findByText(/Failed to change effort: provider account not connected/, {}, { timeout: 8_000 });
  });

  it("shows Starting… from the moment the gateway drops until it is back", async () => {
    await mountChat();
    await picker("Medium");

    await act(async () => { sockets[0].close(); });
    const starting = await picker("Starting…");
    expect((starting as HTMLButtonElement).disabled).toBe(true);

    // The chat reconnects on its own ladder, the overlay comes down, and the
    // picker is usable again.
    await waitFor(() => expect(sockets.length).toBeGreaterThan(1), { timeout: 8_000 });
    await picker("Medium");
    noFaultShown();
  });
});

describe("the slash-command catalogue while the agent is starting", () => {
  it("waits for the agent rather than spending its short failure budget on boot", async () => {
    vi.useFakeTimers();
    try {
      const notReady = () => new HarnessError("upstream", NOT_READY, gatewayFrameError({ message: NOT_READY }));
      const listCommands = vi.fn()
        .mockRejectedValueOnce(notReady())
        .mockRejectedValueOnce(notReady())
        .mockRejectedValueOnce(notReady())
        .mockRejectedValueOnce(notReady())
        .mockResolvedValueOnce([{ name: "/status", description: "Show status" }]);
      const adapter = { listCommands } as unknown as HarnessAdapter;
      renderHook(() => useSlashCommands({
        adapter, status: "connected", value: "", setValue: () => {}, inputRef: { current: null },
      }));
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
      // Four refusals over ~15 s of boot, then the catalogue. The failure
      // budget alone (three tries over ~17 s) gave up before the agent was up.
      expect(listCommands).toHaveBeenCalledTimes(5);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("the progress card while the agent is starting", () => {
  it("is read once the agent is ready, instead of staying unread until the agent next changes it", async () => {
    vi.useFakeTimers();
    try {
      const card = {
        sessionKey: "agent:main:main",
        revision: 4,
        updatedAt: 1_758_200_000_000,
        markdown: "Tests are running.",
        steps: [{ step: "Run focused verification", status: "in_progress" }],
      };
      let refusals = 2;
      const request = vi.fn<(method: string, params: unknown) => Promise<unknown>>(async () => {
        if (refusals > 0) { refusals -= 1; throw gatewayFrameError({ message: NOT_READY }); }
        return { card };
      });
      const { result } = renderHook(() => useGatewayProgressCard({ request, sessionKey: "agent:main:main", enabled: true }));
      await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
      expect(request).toHaveBeenCalledTimes(3);
      expect(result.current.card?.revision).toBe(4);
    } finally {
      vi.useRealTimers();
    }
  });
});
