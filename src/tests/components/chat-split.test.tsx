import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@/tests/helpers/test-utils";
import ChatPopup, { CHAT_PANEL_GAP } from "@/components/ChatPopup";
import { tabDropOutcome, type TabDragZones } from "@/components/ChatSplitParts";
import { resetHarnessCache } from "@/lib/client-harness";
import { OPEN_AGENT_ROLE_CHAT_EVENT } from "@/lib/agent-roles";
import { translations } from "@/lib/translations";
import { dispatchChatMessage, NEW_APP_EVENT } from "@/lib/ui-events";
import { edgeGap, maximizedRect } from "@/lib/window-snap";
import type { ReactNode } from "react";

// Mounts ChatPopup through the fake gateway handshake — see test-timeout-hygiene.test.ts.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

vi.mock("@/lib/i18n", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/i18n")>();
  return {
    ...actual,
    useT: () => ({
      t: (key: string, params?: Record<string, string | number>) => {
        let str = translations.en[key] ?? key;
        for (const [k, v] of Object.entries(params ?? {})) str = str.replaceAll(`{${k}}`, String(v));
        return str;
      },
    }),
    I18nProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
  };
});

/**
 * Two chats in the docked panel (TASK-3880). A tab dragged out of the strip
 * onto the upper or lower half of the panel becomes a second, live chat — the
 * pinned popup a tab's own window uses — above or below the main one, with a
 * divider between. Pinned here: the drag (a click or a small move is not one,
 * Escape cancels), that nothing sent, streamed or stopped in one half reaches
 * the other, that the hand-offs are the main chat's alone, and that the split,
 * its tab and the divider survive a remount.
 */

const MAIN = "agent:main:main";
const LISBON = "agent:main:clawbox-abcdefabcdef";
const SINTRA = "agent:main:clawbox-fedcbafedcba";
const MAIN_TEXT = "Main conversation reply";
const LISBON_TEXT = "Lisbon itinerary reply";
const SINTRA_TEXT = "Sintra itinerary reply";
const TABS_KEY = "clawbox-chat-tabs";
const SPLIT_KEY = "clawbox-chat-split";
/** The docked panel, as the layout puts it: the whole column, header on top. */
const PANEL = { left: 780, right: 1260, top: 6, bottom: 706 };
const HEADER = { left: 780, right: 1260, top: 6, bottom: 52 };

function assistantMessage(text: string, timestamp: number) {
  return { role: "assistant", content: [{ type: "text", text }], timestamp };
}

let histories: Record<string, unknown[]> = {};
/** The gateway refuses every send as one that is still starting. */
let starting = false;
/** The gateway takes a send and does not say so yet. */
let unanswered = false;
/** What the gateway says of a session's running turn (`sessionInfo.hasActiveRun`); unsaid otherwise. */
let running: Record<string, boolean> = {};
/** The gateway does not answer a read of the conversation, or refuses it. */
let reads: "held" | "refused" | null = null;
/** The reads held back, each answered with what it is called with, or refused. */
let heldReads: Array<(messages?: unknown[]) => void> = [];
/** The box's answer to an upload, held back until a test gives it. */
let upload: Promise<unknown> | null = null;
/** The gateway answers no new socket. */
let down = false;
const sent: Array<Record<string, unknown>> = [];
const sockets: FakeGatewayWs[] = [];

class FakeGatewayWs {
  static readonly OPEN = 1;
  readyState = FakeGatewayWs.OPEN;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(public url: string) {
    sockets.push(this);
    if (down) setTimeout(() => this.onclose?.(), 0);
    else setTimeout(() => this.emit({ type: "event", event: "connect.challenge", payload: { nonce: "n" } }), 0);
  }

  send(raw: string) {
    let frame: Record<string, unknown>;
    try { frame = JSON.parse(raw) as Record<string, unknown>; } catch { return; }
    if (frame.type !== "req") return;
    sent.push(frame);
    const id = frame.id as string;
    const params = (frame.params ?? {}) as Record<string, unknown>;
    switch (frame.method) {
      case "connect":
        this.respond(id, { snapshot: { sessionDefaults: { mainSessionKey: MAIN } } });
        return;
      case "chat.history":
        if (reads) {
          const refuse = () => this.emit({ type: "res", id, ok: false, error: { code: "INVALID_REQUEST", message: "cannot read it" } });
          if (reads === "held") heldReads.push((messages) => messages ? this.respond(id, { messages }) : refuse());
          else setTimeout(refuse, 0);
          return;
        }
        this.respond(id, { messages: histories[String(params.sessionKey)] ?? [], ...(String(params.sessionKey) in running ? { sessionInfo: { hasActiveRun: running[String(params.sessionKey)] } } : {}) });
        return;
      case "chat.send":
        if (starting) {
          setTimeout(() => this.emit({ type: "res", id, ok: false, error: { code: "UNAVAILABLE", retryable: true, message: "gateway starting; retry shortly", details: { reason: "startup-sidecars" } } }), 0);
          return;
        }
        if (unanswered) return;
        this.respond(id, { runId: params.idempotencyKey, status: "started" });
        return;
      default:
        this.respond(id, {});
    }
  }

  close() {}

  private respond(id: string, payload: unknown) {
    setTimeout(() => this.emit({ type: "res", id, ok: true, payload }), 0);
  }

  emit(data: unknown) {
    this.onmessage?.({ data: JSON.stringify(data) } as MessageEvent);
  }
}

/** What the box's tabs route answers; `{}` reads as a box too old to have it. */
let tabsAnswer: unknown = {};

function installFetch() {
  vi.stubGlobal("fetch", vi.fn(async (input: unknown) => {
    const url = String(input);
    if (url.includes("/setup-api/gateway/ws-config")) return { ok: true, json: async () => ({ token: "t", wsUrl: "ws://localhost/gw" }) };
    if (url.includes("/setup-api/harness/active")) return { ok: true, json: async () => ({ active: "openclaw", edition: "openclaw" }) };
    if (url.includes("/setup-api/chat/model")) return { ok: true, json: async () => ({ options: [], activeOptionId: "" }) };
    if (url.includes("/setup-api/chat/spoken-history")) return { ok: true, json: async () => ({ items: [] }) };
    if (upload && url.includes("/setup-api/chat/attachments")) { await upload; return { ok: true, json: async () => ({ name: "lisbon.png", path: "/data/uploads/lisbon.png" }) }; }
    if (url.includes("/setup-api/chat/tabs")) return { ok: true, json: async () => tabsAnswer };
    return { ok: true, json: async () => ({}) };
  }));
}

const frames = (method: string) => sent.filter((f) => f.method === method);
const params = (f: Record<string, unknown>) => f.params as Record<string, unknown>;
const sentTo = (method: string, session: string) => frames(method).filter((f) => params(f).sessionKey === session);
async function settle() {
  await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
}

/** The main chat has its gateway again: its composer is open all the while, a new chat needs the line. */
const back = () => waitFor(() => expect(within(mainRoot()).getByTestId("chat-new-tab")).toBeEnabled(), { timeout: 15_000 });

const popups = () => screen.queryAllByTestId("chat-popup");
const mainRoot = () => popups().find((el) => !el.hasAttribute("data-chat-session"))!;
const paneRoot = () => popups().find((el) => el.getAttribute("data-chat-session") !== null) ?? null;
const tabEl = (session: string) => within(mainRoot()).getAllByTestId("chat-tab").find((el) => el.getAttribute("data-session-key") === session)!;
const composer = (root: HTMLElement) => within(root).getByPlaceholderText("Type a message...") as HTMLTextAreaElement;
const divider = () => screen.queryByTestId("chat-split-divider");
const stored = () => JSON.parse(window.localStorage.getItem(SPLIT_KEY) ?? "null") as { session: string; side: string; ratio: number } | null;

/** This browser's strip: main and two side tabs, main open. */
const STRIP = JSON.stringify({
  tabs: [
    { key: LISBON, label: "Lisbon trip", createdAt: 1, autoLabel: false },
    { key: SINTRA, label: "Sintra day", createdAt: 2, autoLabel: false },
  ],
  active: null,
  closed: [],
  seenActiveAt: 0,
});
const putSplit = (session: string, side: "above" | "below", ratio = 0.5) =>
  window.localStorage.setItem(SPLIT_KEY, JSON.stringify({ session, side, ratio }));

const pointer = (type: string, target: Element | Window, x: number, y: number) =>
  act(() => { fireEvent(target, new PointerEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0, pointerType: "mouse", pointerId: 1 })); });

/** A real drag, the way a mouse makes one: down on the tab, moves, up. */
function dragTab(session: string, through: Array<[number, number]>, release = true) {
  pointer("pointerdown", tabEl(session), 900, 30);
  for (const [x, y] of through) pointer("pointermove", window, x, y);
  if (release) { const [x, y] = through[through.length - 1]; pointer("pointerup", window, x, y); }
}

function mount(props: Partial<Parameters<typeof ChatPopup>[0]> = {}) {
  return render(<ChatPopup isOpen onClose={() => {}} initialPanelWidth={480} onOpenInWindow={vi.fn()} {...props} />);
}

describe("two chats in the docked panel", () => {
  beforeEach(() => {
    histories = { [MAIN]: [assistantMessage(MAIN_TEXT, 500)], [LISBON]: [assistantMessage(LISBON_TEXT, 600)], [SINTRA]: [assistantMessage(SINTRA_TEXT, 700)] };
    sent.length = 0;
    sockets.length = 0;
    tabsAnswer = {};
    starting = false;
    unanswered = false;
    running = {};
    reads = null;
    heldReads = [];
    upload = null;
    down = false;
    window.localStorage.clear();
    window.localStorage.setItem(TABS_KEY, STRIP);
    resetHarnessCache();
    installFetch();
    vi.stubGlobal("WebSocket", FakeGatewayWs);
    Element.prototype.scrollIntoView = vi.fn();
    // jsdom lays nothing out: the docked column is where the layout puts it.
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      const r = this.getAttribute("data-testid") === "chat-header" ? HEADER : this.getAttribute("data-chat-split-part") === "pane" ? { ...PANEL, top: 356 } : PANEL;
      return { ...r, x: r.left, y: r.top, width: r.right - r.left, height: r.bottom - r.top, toJSON: () => r } as DOMRect;
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  describe("dragging a tab out of the strip", () => {
    it("the lower half of the docked chat takes the tab below, as a second live chat", async () => {
      mount();
      await screen.findByText(MAIN_TEXT);
      await waitFor(() => expect(tabEl(LISBON)).toBeTruthy());

      dragTab(LISBON, [[900, 60], [1000, 500]]);
      await screen.findByText(LISBON_TEXT);

      expect(popups()).toHaveLength(2);
      expect(paneRoot()!.getAttribute("data-chat-session")).toBe(LISBON);
      // The main chat keeps its own conversation, and the tab stays on its strip, marked.
      expect(within(mainRoot()).getByText(MAIN_TEXT)).toBeTruthy();
      expect(within(paneRoot()!).getByText(LISBON_TEXT)).toBeTruthy();
      expect(tabEl(LISBON).getAttribute("data-placed")).toBe("split");
      expect(stored()).toEqual({ session: LISBON, side: "below", ratio: 0.5 });
      // The drag's ghost and plate are gone, and the click that ended it did not switch tabs.
      expect(screen.queryByTestId("chat-tab-drag")).toBeNull();
      expect(tabEl(LISBON).getAttribute("aria-selected")).toBe("false");
      // Below main: main is placed above the tab's chat.
      expect(mainRoot().style.top).toBe("6px");
      expect(paneRoot()!.style.top).toContain("calc(");
    });

    it("the upper half puts the tab above, and the plate shows where it will land while the pointer is down", async () => {
      mount();
      await screen.findByText(MAIN_TEXT);

      dragTab(SINTRA, [[900, 60], [1000, 200]], false);
      const plate = await screen.findByTestId("chat-drop-plate");
      expect(plate.getAttribute("data-kind")).toBe("split");
      expect(plate.style.top).toBe("6px");
      expect(plate.style.height).toBe("350px");
      // Lower half of the same chat: the plate follows the pointer down.
      pointer("pointermove", window, 1000, 600);
      expect(plate.style.top).toBe("356px");
      pointer("pointermove", window, 1000, 200);
      pointer("pointerup", window, 1000, 200);

      await screen.findByText(SINTRA_TEXT);
      expect(stored()).toEqual({ session: SINTRA, side: "above", ratio: 0.5 });
      expect(paneRoot()!.style.top).toBe("6px");
      expect(mainRoot().style.top).toContain("calc(");
    });

    it("a click, or a move too small to be a drag, only switches tabs", async () => {
      mount();
      await screen.findByText(MAIN_TEXT);

      pointer("pointerdown", tabEl(LISBON), 900, 30);
      pointer("pointermove", window, 902, 31);
      pointer("pointerup", window, 902, 31);
      fireEvent.click(tabEl(LISBON));

      await screen.findByText(LISBON_TEXT);
      expect(popups()).toHaveLength(1);
      expect(stored()).toBeNull();
      expect(tabEl(LISBON).getAttribute("aria-selected")).toBe("true");
      expect(screen.queryByTestId("chat-tab-drag")).toBeNull();
    });

    it("Escape cancels the drag, and does not close the chat", async () => {
      const onClose = vi.fn();
      mount({ onClose });
      await screen.findByText(MAIN_TEXT);

      dragTab(LISBON, [[900, 60], [1000, 500]], false);
      expect(await screen.findByTestId("chat-tab-drag")).toBeTruthy();
      act(() => { fireEvent.keyDown(window, { key: "Escape" }); });
      expect(screen.queryByTestId("chat-tab-drag")).toBeNull();

      // Letting go afterwards drops nothing; the chat is still open.
      pointer("pointerup", window, 1000, 500);
      await settle();
      expect(popups()).toHaveLength(1);
      expect(stored()).toBeNull();
      expect(onClose).not.toHaveBeenCalled();
      // The next Escape is the chat's own again.
      act(() => { fireEvent.keyDown(window, { key: "Escape" }); });
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it("a tab let go over itself after Escape is not opened by it, and the next click on it is", async () => {
      mount();
      await screen.findByText(MAIN_TEXT);
      dragTab(LISBON, [[900, 60], [1000, 500]], false);
      await screen.findByTestId("chat-tab-drag");
      act(() => { fireEvent.keyDown(window, { key: "Escape" }); });
      await settle();
      pointer("pointerup", tabEl(LISBON), 900, 30);
      fireEvent.click(tabEl(LISBON));
      await settle();
      expect(screen.queryByText(LISBON_TEXT)).toBeNull();
      fireEvent.click(tabEl(LISBON));
      await screen.findByText(LISBON_TEXT);
    });

    it("a click from elsewhere between Escape and the release goes through, and the release still opens nothing", async () => {
      mount();
      await screen.findByText(MAIN_TEXT);
      dragTab(LISBON, [[900, 60], [1000, 500]], false);
      await screen.findByTestId("chat-tab-drag");
      act(() => { fireEvent.keyDown(window, { key: "Escape" }); });
      await settle();
      // Enter on a focused button: a click with no pointer behind it.
      fireEvent.click(tabEl(SINTRA));
      await screen.findByText(SINTRA_TEXT);
      pointer("pointerup", tabEl(LISBON), 900, 30);
      fireEvent.click(tabEl(LISBON));
      await settle();
      expect(screen.queryByText(LISBON_TEXT)).toBeNull();
      expect(tabEl(SINTRA).getAttribute("aria-selected")).toBe("true");
    });

    it("another finger neither moves the drag nor ends it", async () => {
      mount();
      await screen.findByText(MAIN_TEXT);
      dragTab(LISBON, [[900, 60], [1000, 500]], false);
      const plate = await screen.findByTestId("chat-drop-plate");
      expect(plate.style.top).toBe("356px");
      const other = (type: string) => act(() => { fireEvent(window, new PointerEvent(type, { bubbles: true, cancelable: true, clientX: 1000, clientY: 200, pointerType: "touch", pointerId: 2 })); });
      other("pointermove");
      expect(plate.style.top).toBe("356px");
      other("pointerup");
      expect(popups()).toHaveLength(1);
      pointer("pointerup", window, 1000, 500);
      await waitFor(() => expect(stored()).toEqual({ session: LISBON, side: "below", ratio: 0.5 }));
    });

    it.each([["the chat", 1000, 500], ["the desktop", 300, 300]] as const)("a tab let go over %s after the line dropped and a message was typed in it stays here, and the message goes out in it", async (_where, x, y) => {
      window.localStorage.setItem(TABS_KEY, JSON.stringify({ ...JSON.parse(STRIP), active: LISBON }));
      const onOpenInWindow = vi.fn();
      mount({ onOpenInWindow });
      await screen.findByText(LISBON_TEXT);
      const box = composer(mainRoot());
      await waitFor(() => expect(box.disabled).toBe(false));
      dragTab(LISBON, [[900, 60], [x, y]], false);
      await screen.findByTestId("chat-drop-plate");
      down = true;
      await act(async () => { for (const ws of [...sockets]) ws.onclose?.(); });
      fireEvent.change(box, { target: { value: "typed while offline" } });
      fireEvent.keyDown(box, { key: "Enter" });
      await settle();
      pointer("pointerup", window, x, y);
      await settle();
      expect(popups()).toHaveLength(1);
      expect(onOpenInWindow).not.toHaveBeenCalled();
      expect(tabEl(LISBON).getAttribute("aria-selected")).toBe("true");
      down = false;
      await waitFor(() => expect(frames("chat.send")).toHaveLength(1), { timeout: 15_000 });
      expect(params(frames("chat.send")[0])).toMatchObject({ sessionKey: LISBON, message: "typed while offline" });
    });

    it("a tab put in the split from the keyboard in the middle of its drag gets no window as well", async () => {
      window.localStorage.setItem(TABS_KEY, JSON.stringify({ ...JSON.parse(STRIP), active: LISBON }));
      const onOpenInWindow = vi.fn();
      mount({ onOpenInWindow });
      await screen.findByText(LISBON_TEXT);
      await waitFor(() => expect(composer(mainRoot()).disabled).toBe(false));
      dragTab(LISBON, [[900, 60], [300, 300]], false);
      await screen.findByTestId("chat-drop-plate");
      fireEvent.click(within(mainRoot()).getByTestId("chat-split-below"));
      await waitFor(() => expect(paneRoot()?.getAttribute("data-chat-session")).toBe(LISBON));
      pointer("pointerup", window, 300, 300);
      await settle();
      expect(onOpenInWindow).not.toHaveBeenCalled();
      expect(stored()?.session).toBe(LISBON);
    });

    it("a drop back on the strip cancels; a drop on the desktop opens the tab's own window at that point", async () => {
      const onOpenInWindow = vi.fn();
      mount({ onOpenInWindow });
      await screen.findByText(MAIN_TEXT);

      dragTab(LISBON, [[900, 60], [1000, 30]]);
      await settle();
      expect(popups()).toHaveLength(1);
      expect(onOpenInWindow).not.toHaveBeenCalled();

      dragTab(LISBON, [[700, 200], [400, 300]]);
      await settle();
      expect(onOpenInWindow).toHaveBeenCalledTimes(1);
      const [session, title, at] = onOpenInWindow.mock.calls[0];
      expect([session, title]).toEqual([LISBON, "Lisbon trip"]);
      // Its header lands under the pointer, the window centred on it, and kept on the screen above the shelf.
      const area = maximizedRect(0, { x: 400, y: 300 });
      expect(at.y).toBe(Math.min(300 - 20, area.y + area.height - 680 - 8));
      expect(Math.abs(at.x + 260 - 400)).toBeLessThan(2);
      expect(popups()).toHaveLength(1);
      expect(stored()).toBeNull();
    });

    it("the drop zones: the strip cancels, the chat splits, the desktop opens a window", () => {
      const zones: TabDragZones = { chat: { ...PANEL, height: 700 }, header: HEADER, split: "ok", window: { w: 520, h: 680 } };
      expect(tabDropOutcome(900, 30, zones)).toEqual({ kind: "cancel" });
      expect(tabDropOutcome(900, 100, zones)).toEqual({ kind: "split", side: "above" });
      expect(tabDropOutcome(900, 500, zones)).toEqual({ kind: "split", side: "below" });
      expect(tabDropOutcome(300, 300, zones)).toMatchObject({ kind: "window" });
      // Two chats at most, and a panel too short: the plate says so and a drop does nothing.
      expect(tabDropOutcome(900, 500, { ...zones, split: "full" })).toEqual({ kind: "blocked", reason: "full" });
      expect(tabDropOutcome(900, 500, { ...zones, split: "short" })).toEqual({ kind: "blocked", reason: "short" });
      // Floating, or tablet-narrow: the chat takes no split, and the desktop has no window to give.
      expect(tabDropOutcome(900, 500, { ...zones, split: null })).toEqual({ kind: "cancel" });
      expect(tabDropOutcome(300, 300, { ...zones, window: null })).toEqual({ kind: "cancel" });
    });

    it("is not offered for main, for a tab already placed, or on a phone", async () => {
      putSplit(LISBON, "below");
      const { unmount } = mount();
      await screen.findByText(LISBON_TEXT);
      // The tab in the split is not dragged again; main never is.
      pointer("pointerdown", tabEl(LISBON), 900, 30);
      pointer("pointermove", window, 1000, 100);
      expect(screen.queryByTestId("chat-tab-drag")).toBeNull();
      const mainTab = within(mainRoot()).getAllByTestId("chat-tab").find((el) => el.getAttribute("data-session-key") === MAIN)!;
      pointer("pointerdown", mainTab, 800, 30);
      pointer("pointermove", window, 1000, 100);
      expect(screen.queryByTestId("chat-tab-drag")).toBeNull();
      pointer("pointerup", window, 1000, 100);
      unmount();

      render(<ChatPopup isOpen onClose={() => {}} mobile />);
      await screen.findByText(MAIN_TEXT);
      expect(popups()).toHaveLength(1);
      expect(screen.queryByTestId("chat-split-below")).toBeNull();
    });
  });

  describe("each half is a full chat", () => {
    it("a message, a stream and a stop in one half never reach the other", async () => {
      putSplit(LISBON, "below");
      mount();
      await screen.findByText(LISBON_TEXT);
      await waitFor(() => expect(popups().every((root) => !composer(root).disabled)).toBe(true));
      expect(sockets.length).toBeGreaterThanOrEqual(2);

      // A message typed in the lower chat goes to its tab and to no other.
      fireEvent.change(composer(paneRoot()!), { target: { value: "Add a day in Sintra" } });
      fireEvent.keyDown(composer(paneRoot()!), { key: "Enter", code: "Enter" });
      await waitFor(() => expect(sentTo("chat.send", LISBON)).toHaveLength(1));
      expect(sentTo("chat.send", MAIN)).toHaveLength(0);
      // The main chat's draft is its own: nothing of it appeared there.
      expect(composer(mainRoot()).value).toBe("");

      // Both can answer at once: the main chat sends while the other is still running.
      fireEvent.change(composer(mainRoot()), { target: { value: "What is on today?" } });
      fireEvent.keyDown(composer(mainRoot()), { key: "Enter", code: "Enter" });
      await waitFor(() => expect(sentTo("chat.send", MAIN)).toHaveLength(1));
      expect(sentTo("chat.send", LISBON)).toHaveLength(1);

      // The gateway tells every socket what every run says; each chat paints its own.
      const say = (session: string, text: string) => act(() => {
        for (const ws of sockets) ws.emit({ type: "event", event: "chat", payload: { runId: `run-${session}`, sessionKey: session, state: "delta", message: assistantMessage(text, 900) } });
      });
      say(LISBON, "Sintra streams in the lower chat");
      say(MAIN, "Today streams in the main chat");
      await within(paneRoot()!).findByText("Sintra streams in the lower chat");
      await within(mainRoot()).findByText("Today streams in the main chat");
      expect(within(mainRoot()).queryByText("Sintra streams in the lower chat")).toBeNull();
      expect(within(paneRoot()!).queryByText("Today streams in the main chat")).toBeNull();

      // Stop in the lower chat stops its tab's run, and the main chat goes on.
      fireEvent.click(within(paneRoot()!).getByTitle(/stop/i));
      await waitFor(() => expect(sentTo("chat.abort", LISBON)).toHaveLength(1));
      expect(sentTo("chat.abort", MAIN)).toHaveLength(0);
      expect(within(mainRoot()).getByTitle(/stop/i)).toBeTruthy();
    });

    it("suggested replies come under the answer of the half that got it, and are sent there", async () => {
      putSplit(SINTRA, "below");
      const ask = vi.fn(async () => [{ label: "Add a day", send: "Add a second day, please." }]);
      mount({ replySuggestions: { ask } });
      await screen.findByText(SINTRA_TEXT);
      await waitFor(() => expect(popups().every((root) => !composer(root).disabled)).toBe(true));

      fireEvent.change(composer(paneRoot()!), { target: { value: "Is one day enough?" } });
      fireEvent.keyDown(composer(paneRoot()!), { key: "Enter", code: "Enter" });
      await waitFor(() => expect(sentTo("chat.send", SINTRA)).toHaveLength(1));
      const runId = params(sentTo("chat.send", SINTRA)[0]).idempotencyKey as string;
      act(() => {
        for (const ws of sockets) ws.emit({ type: "event", event: "chat", payload: { runId, sessionKey: SINTRA, state: "final", message: assistantMessage("Two days are better", 900) } });
      });
      const reply = await within(paneRoot()!).findByTestId("chat-reply-send");
      // What chat.css keeps no empty room for replies by: both halves carry it.
      expect(mainRoot().getAttribute("data-chat-split-part")).toBe("main");
      expect(paneRoot()!.getAttribute("data-chat-split-part")).toBe("pane");
      fireEvent.click(reply);
      expect(ask).toHaveBeenCalledTimes(1);
      expect(within(mainRoot()).queryByTestId("chat-reply-send")).toBeNull();
      await waitFor(() => expect(sentTo("chat.send", SINTRA)).toHaveLength(2));
      expect(params(sentTo("chat.send", SINTRA)[1]).message).toContain("Add a second day, please.");
      expect(sentTo("chat.send", MAIN)).toHaveLength(0);
    });

    it("a hand-off from another app is the main chat's alone: sent once, in its own conversation", async () => {
      putSplit(LISBON, "above");
      mount();
      await screen.findByText(LISBON_TEXT);
      await waitFor(() => expect(popups().every((root) => !composer(root).disabled)).toBe(true));

      act(() => { dispatchChatMessage("Fix my build"); });
      await waitFor(() => expect(frames("chat.send")).toHaveLength(1));
      await settle();
      expect(frames("chat.send")).toHaveLength(1);
      expect(sentTo("chat.send", MAIN)).toHaveLength(1);

      // The Create card opens once, in the main chat.
      act(() => { window.dispatchEvent(new CustomEvent(NEW_APP_EVENT, { detail: {} })); });
      await waitFor(() => expect(screen.getAllByTestId("chat-new-app")).toHaveLength(1));
      await settle();
      expect(screen.getAllByTestId("chat-new-app")).toHaveLength(1);
      expect(within(paneRoot()!).queryByTestId("chat-new-app")).toBeNull();
    });
  });

  describe("the divider", () => {
    it("is a separator with values, and the arrow keys move it by a step, between each chat's floor", async () => {
      putSplit(LISBON, "below", 0.5);
      mount();
      await screen.findByText(LISBON_TEXT);
      const bar = divider()!;
      expect(bar.getAttribute("role")).toBe("separator");
      expect(bar.getAttribute("aria-orientation")).toBe("horizontal");
      expect(bar.getAttribute("aria-valuenow")).toBe("50");
      // 250 px of a 700 px panel is the floor of each chat.
      expect(bar.getAttribute("aria-valuemin")).toBe("36");
      expect(bar.getAttribute("aria-valuemax")).toBe("64");
      expect(bar.getAttribute("aria-label")).toBe("Resize the two chats");
      expect(bar.tabIndex).toBe(0);

      fireEvent.keyDown(bar, { key: "ArrowDown" });
      expect(stored()!.ratio).toBeCloseTo(0.5 + 16 / 700, 3);
      fireEvent.keyDown(bar, { key: "ArrowUp" });
      fireEvent.keyDown(bar, { key: "ArrowUp" });
      expect(stored()!.ratio).toBeCloseTo(0.5 - 16 / 700, 3);
      fireEvent.keyDown(bar, { key: "Home" });
      expect(stored()!.ratio).toBeCloseTo(254 / 700, 3);
      fireEvent.keyDown(bar, { key: "End" });
      expect(stored()!.ratio).toBeCloseTo(1 - 254 / 700, 3);
      expect(divider()!.getAttribute("aria-valuenow")).toBe("64");
    });

    it("is dragged with the mouse or a finger, kept to each chat's floor, and the chats follow it", async () => {
      putSplit(LISBON, "below", 0.5);
      mount();
      await screen.findByText(LISBON_TEXT);
      const bar = divider()!;
      const before = mainRoot().style.bottom;

      pointer("pointerdown", bar, 1000, 356);
      pointer("pointermove", bar, 1000, 256);
      // While it is dragged the boxes are written straight to the DOM; nothing is kept yet.
      expect(mainRoot().style.bottom).not.toBe(before);
      expect(bar.getAttribute("aria-valuenow")).toBe("36");
      expect(stored()!.ratio).toBe(0.5);
      pointer("pointerup", bar, 1000, 256);
      expect(stored()!.ratio).toBeCloseTo(254 / 700, 3);

      // A second finger on it neither starts the drag over nor ends it.
      const second = (type: string) => act(() => { fireEvent(bar, new PointerEvent(type, { bubbles: true, cancelable: true, clientX: 1000, clientY: 500, button: 0, pointerType: "touch", pointerId: 2 })); });
      pointer("pointerdown", bar, 1000, 256);
      pointer("pointermove", bar, 1000, 356);
      second("pointerdown");
      second("pointermove");
      second("pointerup");
      expect(bar.getAttribute("aria-valuenow")).toBe("50");
      expect(stored()!.ratio).toBeCloseTo(254 / 700, 3);
      pointer("pointerup", bar, 1000, 356);
      expect(stored()!.ratio).toBeCloseTo(0.5, 2);
      pointer("pointerdown", bar, 1000, 356);
      pointer("pointermove", bar, 1000, 256);
      pointer("pointerup", bar, 1000, 256);

      // Dragged past the floor, it stops at it.
      pointer("pointerdown", bar, 1000, 256);
      pointer("pointermove", bar, 1000, 20);
      pointer("pointerup", bar, 1000, 20);
      expect(stored()!.ratio).toBeCloseTo(254 / 700, 3);
    });
  });

  describe("Escape on the divider", () => {
    it("ends the split, as it does inside the second chat, and does not close the chat", async () => {
      const onClose = vi.fn();
      putSplit(LISBON, "below");
      mount({ onClose });
      await screen.findByText(LISBON_TEXT);
      const bar = divider()!;
      bar.focus();
      fireEvent.keyDown(bar, { key: "Escape" });
      await waitFor(() => expect(popups()).toHaveLength(1));
      expect(divider()).toBeNull();
      expect(window.localStorage.getItem(SPLIT_KEY)).toBeNull();
      expect(onClose).not.toHaveBeenCalled();
    });
  });

  describe("the panel's margins (TASK-4007)", () => {
    const shape = (el: HTMLElement, side: "left" | "right") => ({ edge: el.style[side], radius: el.style.borderRadius });

    it.each(["right", "left"] as const)("docked %s: the split keeps the gap and the corners, and the panel keeps only the desktop's hair again when it ends", async (side) => {
      const onSplitShown = vi.fn();
      const onPanelModeChange = vi.fn();
      putSplit(LISBON, "below");
      mount({ dockSide: side, onSplitShown, onPanelModeChange });
      await screen.findByText(LISBON_TEXT);
      const gap = `${CHAT_PANEL_GAP}px`;
      expect(shape(mainRoot(), side)).toEqual({ edge: gap, radius: "18px" });
      expect(shape(paneRoot()!, side)).toEqual({ edge: gap, radius: "18px" });
      expect(mainRoot().style.top).toBe(gap);
      expect(paneRoot()!.style.bottom).toContain(`${56 + CHAT_PANEL_GAP}px`);
      expect(divider()!.style[side]).toBe(gap);
      expect(onSplitShown).toHaveBeenLastCalledWith(true);

      fireEvent.click(within(paneRoot()!).getByTestId("chat-popup-close"));
      await waitFor(() => expect(popups()).toHaveLength(1));
      expect(shape(mainRoot(), side)).toEqual({ edge: `${edgeGap()}px`, radius: "0px" });
      expect(mainRoot().style.top).toBe(`${edgeGap()}px`);
      expect(mainRoot().style.bottom).toContain(`${56 + edgeGap()}px`);
      expect(onSplitShown).toHaveBeenLastCalledWith(false);
      // The gap is never in the width the desktop keeps.
      expect(onPanelModeChange).not.toHaveBeenCalled();
    });

    it("a panel with room for two only without the gaps stays one chat, and does not flip", async () => {
      const height = window.innerHeight;
      // Two floors and the divider over the shelf, less than the two gaps to spare.
      Object.defineProperty(window, "innerHeight", { configurable: true, value: 2 * 250 + 8 + 56 + CHAT_PANEL_GAP });
      try {
        const onSplitShown = vi.fn();
        putSplit(LISBON, "below");
        mount({ onSplitShown });
        await screen.findByText(MAIN_TEXT);
        await settle();
        expect(popups()).toHaveLength(1);
        expect(shape(mainRoot(), "right")).toEqual({ edge: `${edgeGap()}px`, radius: "0px" });
        expect(onSplitShown.mock.calls).toEqual([[false]]);
      } finally {
        Object.defineProperty(window, "innerHeight", { configurable: true, value: height });
      }
    });
  });

  describe("what survives", () => {
    it("the split, its tab and the divider survive a remount, a dock side change, and closing and reopening the chat", async () => {
      putSplit(LISBON, "above", 0.4);
      const view = mount();
      await screen.findByText(LISBON_TEXT);
      expect(divider()!.getAttribute("aria-valuenow")).toBe("40");
      view.unmount();

      const again = mount();
      await screen.findByText(LISBON_TEXT);
      expect(paneRoot()!.getAttribute("data-chat-session")).toBe(LISBON);
      expect(divider()!.getAttribute("aria-valuenow")).toBe("40");
      // Docked on the other side: the same two chats, over the same column.
      again.rerender(<ChatPopup isOpen onClose={() => {}} initialPanelWidth={480} dockSide="left" onOpenInWindow={vi.fn()} />);
      await settle();
      expect(popups()).toHaveLength(2);
      expect(paneRoot()!.style.left).not.toBe("");
      expect(divider()!.style.left).not.toBe("");
      // Closed and opened again: the second chat stayed mounted, and so did what was typed in it.
      fireEvent.change(composer(paneRoot()!), { target: { value: "still here" } });
      again.rerender(<ChatPopup isOpen={false} onClose={() => {}} initialPanelWidth={480} dockSide="left" onOpenInWindow={vi.fn()} />);
      await settle();
      expect(stored()).toEqual({ session: LISBON, side: "above", ratio: 0.4 });
      again.rerender(<ChatPopup isOpen onClose={() => {}} initialPanelWidth={480} dockSide="left" onOpenInWindow={vi.fn()} />);
      await waitFor(() => expect(popups()).toHaveLength(2));
      expect(composer(paneRoot()!).value).toBe("still here");
      expect(divider()!.getAttribute("aria-valuenow")).toBe("40");
    });

    it("a stored session that no longer exists is dropped quietly", async () => {
      putSplit("agent:main:clawbox-000000000000", "below");
      mount();
      await screen.findByText(MAIN_TEXT);
      await settle();
      expect(popups()).toHaveLength(1);
      expect(divider()).toBeNull();
      expect(window.localStorage.getItem(SPLIT_KEY)).toBeNull();
      expect(screen.queryByRole("alert")).toBeNull();
    });

    it("closing a half only ends the split: the tab stays on the strip, and nothing is deleted", async () => {
      putSplit(LISBON, "below");
      mount();
      await screen.findByText(LISBON_TEXT);
      await waitFor(() => expect(composer(paneRoot()!).disabled).toBe(false));

      fireEvent.click(within(paneRoot()!).getByTestId("chat-popup-close"));
      await waitFor(() => expect(popups()).toHaveLength(1));

      expect(divider()).toBeNull();
      expect(window.localStorage.getItem(SPLIT_KEY)).toBeNull();
      expect(tabEl(LISBON).getAttribute("data-placed")).toBeNull();
      // The keys stay with the owner: the main chat's composer has them, not the body.
      await waitFor(() => expect(document.activeElement).toBe(composer(mainRoot())));
      expect(frames("sessions.delete")).toHaveLength(0);
      expect(JSON.parse(window.localStorage.getItem(TABS_KEY)!).tabs.map((tb: { key: string }) => tb.key)).toEqual([LISBON, SINTRA]);
      // The tab is a normal tab again: choosing it shows it here.
      fireEvent.click(tabEl(LISBON));
      await within(mainRoot()).findByText(LISBON_TEXT);
    });

    it("what was typed in a half comes back with its tab when the half is closed", async () => {
      putSplit(LISBON, "below");
      mount();
      await screen.findByText(LISBON_TEXT);
      fireEvent.change(composer(paneRoot()!), { target: { value: "draft for Lisbon" } });
      await settle();

      fireEvent.click(within(paneRoot()!).getByTestId("chat-popup-close"));
      await waitFor(() => expect(popups()).toHaveLength(1));
      fireEvent.click(tabEl(LISBON));
      await within(mainRoot()).findByText(LISBON_TEXT);
      await waitFor(() => expect(composer(mainRoot()).value).toBe("draft for Lisbon"));
    });

    it("a half closed while it answers: its tab stays busy with Stop, and is done when the answer is", async () => {
      putSplit(LISBON, "below");
      mount();
      await screen.findByText(LISBON_TEXT);
      const say = async (root: HTMLElement, text: string) => {
        await waitFor(() => expect(composer(root).disabled).toBe(false));
        fireEvent.change(composer(root), { target: { value: text } });
        fireEvent.keyDown(composer(root), { key: "Enter" });
        await waitFor(() => expect(within(root).getByTestId("chat-stop")).toBeTruthy());
        await settle();
        const sends = sentTo("chat.send", LISBON);
        return String(params(sends[sends.length - 1]).idempotencyKey);
      };
      const end = (runId: string, text: string) => act(async () => {
        for (const ws of sockets) ws.emit({ type: "event", event: "chat", payload: { sessionKey: LISBON, runId, state: "final", message: assistantMessage(text, 900) } });
      });

      const first = await say(paneRoot()!, "first question");
      fireEvent.click(within(paneRoot()!).getByTestId("chat-popup-close"));
      await waitFor(() => expect(within(tabEl(LISBON)).getByTestId("chat-tab-busy")).toBeTruthy());
      // A tab that is answering is not dragged out from under its answer.
      dragTab(LISBON, [[900, 60], [1000, 500]]);
      expect(paneRoot()).toBeNull();
      fireEvent.click(tabEl(LISBON));
      await waitFor(() => expect(within(mainRoot()).getByTestId("chat-stop")).toBeTruthy());
      await end(first, "first answer");
      await waitFor(() => expect(within(mainRoot()).queryByTestId("chat-stop")).toBeNull());

      // Ended before the owner came back to it: nothing is left running.
      fireEvent.click(within(mainRoot()).getByTestId("chat-split-below"));
      await waitFor(() => expect(paneRoot()).not.toBeNull());
      const second = await say(paneRoot()!, "second question");
      fireEvent.click(within(paneRoot()!).getByTestId("chat-popup-close"));
      await waitFor(() => expect(within(tabEl(LISBON)).getByTestId("chat-tab-busy")).toBeTruthy());
      await end(second, "second answer");
      expect(within(tabEl(LISBON)).queryByTestId("chat-tab-busy")).toBeNull();
      fireEvent.click(tabEl(LISBON));
      await settle();
      expect(within(mainRoot()).queryByTestId("chat-stop")).toBeNull();
    });

    it("a half closed while its message still waits for a starting gateway: the message is not lost, and goes out once", async () => {
      putSplit(LISBON, "below");
      mount();
      await screen.findByText(LISBON_TEXT);
      await waitFor(() => expect(composer(paneRoot()!).disabled).toBe(false));
      starting = true;
      fireEvent.change(composer(paneRoot()!), { target: { value: "not taken yet" } });
      fireEvent.keyDown(composer(paneRoot()!), { key: "Enter" });
      await waitFor(() => expect(sentTo("chat.send", LISBON)).toHaveLength(1));
      await settle();
      const key = params(sentTo("chat.send", LISBON)[0]).idempotencyKey;
      fireEvent.click(within(paneRoot()!).getByTestId("chat-popup-close"));
      await waitFor(() => expect(paneRoot()).toBeNull());
      // Nothing answers it, so the tab is not shown as answering; its dot says there is something in it.
      expect(within(tabEl(LISBON)).queryByTestId("chat-tab-busy")).toBeNull();
      expect(within(tabEl(LISBON)).getByTestId("chat-tab-unread")).toBeTruthy();

      starting = false;
      fireEvent.click(tabEl(LISBON));
      await waitFor(() => expect(sentTo("chat.send", LISBON)).toHaveLength(2));
      // The same send, so a gateway that did take the first one answers it once.
      expect(params(sentTo("chat.send", LISBON)[1])).toMatchObject({ message: "not taken yet", idempotencyKey: key });
      await waitFor(() => expect(within(mainRoot()).getAllByText("not taken yet")).toHaveLength(1));
      await settle();
      expect(sentTo("chat.send", LISBON)).toHaveLength(2);
    });

    it("a half closed while its message waits for the connection: the message is not lost", async () => {
      putSplit(LISBON, "below");
      mount();
      await screen.findByText(LISBON_TEXT);
      await waitFor(() => expect(composer(paneRoot()!).disabled).toBe(false));
      // Its placeholder changes while the line is down.
      const box = composer(paneRoot()!);
      down = true;
      await act(async () => { for (const ws of [...sockets]) ws.onclose?.(); });
      expect(box.disabled).toBe(false);
      fireEvent.change(box, { target: { value: "typed while offline" } });
      fireEvent.keyDown(box, { key: "Enter" });
      await settle();
      expect(sentTo("chat.send", LISBON)).toHaveLength(0);
      fireEvent.click(within(paneRoot()!).getByTestId("chat-popup-close"));
      await waitFor(() => expect(paneRoot()).toBeNull());
      down = false;
      await back();
      fireEvent.click(tabEl(LISBON));
      await waitFor(() => expect(sentTo("chat.send", LISBON)).toHaveLength(1));
      expect(params(sentTo("chat.send", LISBON)[0]).message).toBe("typed while offline");
    });

    it("a draft typed in the tab here goes with it into the split, and comes back with it", async () => {
      window.localStorage.setItem(TABS_KEY, JSON.stringify({ ...JSON.parse(STRIP), active: LISBON }));
      mount();
      await screen.findByText(LISBON_TEXT);
      await waitFor(() => expect(composer(mainRoot()).disabled).toBe(false));
      fireEvent.change(composer(mainRoot()), { target: { value: "typed before the split" } });
      await settle();
      const button = screen.getByRole("button", { name: "Split below" });
      await waitFor(() => expect(button.getAttribute("aria-disabled")).toBeNull());

      fireEvent.click(button);
      await waitFor(() => expect(popups()).toHaveLength(2));
      await waitFor(() => expect(composer(paneRoot()!).value).toBe("typed before the split"));
      expect(composer(mainRoot()).value).toBe("");

      fireEvent.click(within(paneRoot()!).getByTestId("chat-popup-close"));
      await waitFor(() => expect(popups()).toHaveLength(1));
      fireEvent.click(tabEl(LISBON));
      await within(mainRoot()).findByText(LISBON_TEXT);
      await waitFor(() => expect(composer(mainRoot()).value).toBe("typed before the split"));
    });

    it("a draft left in a tab that is then dragged out goes with it too", async () => {
      window.localStorage.setItem(TABS_KEY, JSON.stringify({ ...JSON.parse(STRIP), active: LISBON }));
      mount();
      await screen.findByText(LISBON_TEXT);
      await waitFor(() => expect(composer(mainRoot()).disabled).toBe(false));
      fireEvent.change(composer(mainRoot()), { target: { value: "left behind in Lisbon" } });
      await settle();
      fireEvent.click(tabEl(SINTRA));
      await within(mainRoot()).findByText(SINTRA_TEXT);

      dragTab(LISBON, [[900, 60], [1000, 500]]);
      await waitFor(() => expect(popups()).toHaveLength(2));
      await waitFor(() => expect(composer(paneRoot()!).value).toBe("left behind in Lisbon"));
    });

    it("a half closed with a draft, its tab dragged straight out again: the draft is still with it", async () => {
      putSplit(LISBON, "below");
      mount();
      await screen.findByText(LISBON_TEXT);
      fireEvent.change(composer(paneRoot()!), { target: { value: "draft for Lisbon" } });
      await settle();
      fireEvent.click(within(paneRoot()!).getByTestId("chat-popup-close"));
      await waitFor(() => expect(popups()).toHaveLength(1));

      dragTab(LISBON, [[900, 60], [1000, 500]]);
      await waitFor(() => expect(popups()).toHaveLength(2));
      await waitFor(() => expect(composer(paneRoot()!).value).toBe("draft for Lisbon"));
    });

    it("a half closed before the gateway said it took the message: it goes out again under its key when the tab is opened", async () => {
      putSplit(LISBON, "below");
      mount();
      await screen.findByText(LISBON_TEXT);
      await waitFor(() => expect(composer(paneRoot()!).disabled).toBe(false));
      unanswered = true;
      fireEvent.change(composer(paneRoot()!), { target: { value: "no word yet" } });
      fireEvent.keyDown(composer(paneRoot()!), { key: "Enter" });
      await waitFor(() => expect(sentTo("chat.send", LISBON)).toHaveLength(1));
      fireEvent.click(within(paneRoot()!).getByTestId("chat-popup-close"));
      await waitFor(() => expect(paneRoot()).toBeNull());
      unanswered = false;
      fireEvent.click(tabEl(LISBON));
      await waitFor(() => expect(sentTo("chat.send", LISBON)).toHaveLength(2));
      expect(params(sentTo("chat.send", LISBON)[1])).toMatchObject({ message: "no word yet", idempotencyKey: params(sentTo("chat.send", LISBON)[0]).idempotencyKey });
    });

    describe("files", () => {
      let revoked: string[] = [];
      let answer: () => void = () => {};
      beforeEach(() => {
        revoked = [];
        upload = new Promise<void>((resolve) => { answer = resolve; });
        vi.stubGlobal("URL", class extends URL {
          static createObjectURL = () => "blob:lisbon";
          static revokeObjectURL = (url: string) => { revoked.push(url); };
        });
      });
      const attach = (root: HTMLElement) =>
        fireEvent.change(root.querySelector('input[type="file"]')!, { target: { files: [new File(["x"], "lisbon.png", { type: "image/png" })] } });
      const strip = (root: HTMLElement) => within(root).queryByTestId("chat-attachments");

      it("one still uploading when its half is closed lands in its tab", async () => {
        putSplit(LISBON, "below");
        mount();
        await screen.findByText(LISBON_TEXT);
        await waitFor(() => expect(composer(paneRoot()!).disabled).toBe(false));
        attach(paneRoot()!);
        await settle();
        fireEvent.click(within(paneRoot()!).getByTestId("chat-popup-close"));
        await waitFor(() => expect(paneRoot()).toBeNull());
        await act(async () => { answer(); });
        await settle();
        expect(strip(mainRoot())).toBeNull();
        fireEvent.click(tabEl(LISBON));
        await waitFor(() => expect(strip(mainRoot())?.textContent).toContain("lisbon.png"));
      });

      it("one still uploading when its tab is deleted on another device is let go", async () => {
        window.localStorage.setItem(TABS_KEY, JSON.stringify({ ...JSON.parse(STRIP), active: LISBON }));
        mount();
        await screen.findByText(LISBON_TEXT);
        await waitFor(() => expect(composer(mainRoot()).disabled).toBe(false));
        attach(mainRoot());
        await settle();
        tabsAnswer = { tabs: [{ key: SINTRA, label: "Sintra day", createdAt: 2, autoLabel: false }] };
        act(() => { window.dispatchEvent(new Event("focus")); });
        await screen.findByText(MAIN_TEXT);
        await act(async () => { answer(); });
        await waitFor(() => expect(revoked).toEqual(["blob:lisbon"]));
        expect(strip(mainRoot())).toBeNull();
      });

      it("one still uploading when the owner opens another tab stays with the tab it was added in", async () => {
        mount();
        await screen.findByText(MAIN_TEXT);
        await waitFor(() => expect(composer(mainRoot()).disabled).toBe(false));
        fireEvent.click(tabEl(LISBON));
        await screen.findByText(LISBON_TEXT);
        attach(mainRoot());
        await settle();
        fireEvent.click(tabEl(SINTRA));
        await screen.findByText(SINTRA_TEXT);
        await act(async () => { answer(); });
        await settle();
        expect(strip(mainRoot())).toBeNull();
        fireEvent.click(tabEl(LISBON));
        await waitFor(() => expect(strip(mainRoot())?.textContent).toContain("lisbon.png"));
      });

      it("a staged one keeps its thumbnail through the move, both ways, and lets it go when it is sent", async () => {
        putSplit(LISBON, "below");
        mount();
        await screen.findByText(LISBON_TEXT);
        await waitFor(() => expect(composer(paneRoot()!).disabled).toBe(false));
        answer();
        attach(paneRoot()!);
        await waitFor(() => expect(strip(paneRoot()!)?.querySelector("img")?.getAttribute("src")).toBe("blob:lisbon"));
        fireEvent.click(within(paneRoot()!).getByTestId("chat-popup-close"));
        await waitFor(() => expect(paneRoot()).toBeNull());
        fireEvent.click(tabEl(LISBON));
        await waitFor(() => expect(strip(mainRoot())?.querySelector("img")?.getAttribute("src")).toBe("blob:lisbon"));
        fireEvent.click(within(mainRoot()).getByTestId("chat-split-below"));
        await waitFor(() => expect(strip(paneRoot()!)?.querySelector("img")).toBeTruthy());
        await settle();
        expect(revoked).toEqual([]);
        await waitFor(() => expect(composer(paneRoot()!).disabled).toBe(false));
        fireEvent.keyDown(composer(paneRoot()!), { key: "Enter" });
        await waitFor(() => expect(revoked).toEqual(["blob:lisbon"]));
      });
    });

    describe("when the split has no room", () => {
      const resizeTo = (height: number) => {
        Object.defineProperty(window, "innerHeight", { configurable: true, value: height });
        act(() => { window.dispatchEvent(new Event("resize")); });
      };
      let height = 0;
      beforeEach(() => { height = window.innerHeight; });
      afterEach(() => { Object.defineProperty(window, "innerHeight", { configurable: true, value: height }); });

      it("its chat is put away with what was typed in it, and comes back with it when there is room", async () => {
        putSplit(LISBON, "below");
        mount();
        await screen.findByText(LISBON_TEXT);
        await waitFor(() => expect(composer(paneRoot()!).disabled).toBe(false));
        fireEvent.change(composer(paneRoot()!), { target: { value: "half a thought" } });
        await settle();

        resizeTo(520);
        await waitFor(() => expect(popups()).toHaveLength(1));
        expect(divider()).toBeNull();
        resizeTo(height);
        await waitFor(() => expect(popups()).toHaveLength(2));
        await waitFor(() => expect(composer(paneRoot()!).value).toBe("half a thought"));
      });

      it("a message queued behind an answer still waits for it when the chat comes back", async () => {
        // An answer an earlier test left running is over.
        running = { [LISBON]: false };
        putSplit(LISBON, "below");
        mount();
        await screen.findByText(LISBON_TEXT);
        await waitFor(() => expect(composer(paneRoot()!).disabled).toBe(false));
        const say = (text: string) => {
          fireEvent.change(composer(paneRoot()!), { target: { value: text } });
          fireEvent.keyDown(composer(paneRoot()!), { key: "Enter" });
        };
        say("first question");
        await waitFor(() => expect(within(paneRoot()!).getByTestId("chat-stop")).toBeTruthy());
        await waitFor(() => expect(sentTo("chat.send", LISBON)).toHaveLength(1));
        await settle();
        const runId = params(sentTo("chat.send", LISBON)[0]).idempotencyKey;
        // Its placeholder is another one while the answer runs.
        const box = paneRoot()!.querySelector("textarea")!;
        fireEvent.change(box, { target: { value: "and then" } });
        fireEvent.keyDown(box, { key: "Enter" });
        await waitFor(() => expect(within(paneRoot()!).getByTestId("chat-queued-send")).toBeTruthy());
        running = { [LISBON]: true };

        resizeTo(520);
        await waitFor(() => expect(popups()).toHaveLength(1));
        resizeTo(height);
        await waitFor(() => expect(popups()).toHaveLength(2));
        await waitFor(() => expect(within(paneRoot()!).getByTestId("chat-stop")).toBeTruthy());
        await settle();
        expect(sentTo("chat.send", LISBON)).toHaveLength(1);
        await act(async () => {
          for (const ws of sockets) ws.emit({ type: "event", event: "chat", payload: { sessionKey: LISBON, runId, state: "final", message: assistantMessage("first answer", 900) } });
        });
        await waitFor(() => expect(sentTo("chat.send", LISBON)).toHaveLength(2));
        expect(params(sentTo("chat.send", LISBON)[1]).message).toBe("and then");
      });

      it("an answer the chat came back to and that ended while the line was down is not waited for: the queued message goes", async () => {
        running = { [LISBON]: false };
        putSplit(LISBON, "below");
        mount();
        await screen.findByText(LISBON_TEXT);
        await waitFor(() => expect(composer(paneRoot()!).disabled).toBe(false));
        for (const text of ["first question", "and then"]) {
          const box = paneRoot()!.querySelector("textarea")!;
          fireEvent.change(box, { target: { value: text } });
          fireEvent.keyDown(box, { key: "Enter" });
          await settle();
        }
        await waitFor(() => expect(within(paneRoot()!).getByTestId("chat-queued-send")).toBeTruthy());
        running = { [LISBON]: true };
        resizeTo(520);
        await waitFor(() => expect(popups()).toHaveLength(1));
        resizeTo(height);
        await waitFor(() => expect(popups()).toHaveLength(2));
        await waitFor(() => expect(within(paneRoot()!).getByTestId("chat-stop")).toBeTruthy());
        await settle();
        expect(sentTo("chat.send", LISBON)).toHaveLength(1);

        down = true;
        await act(async () => { for (const ws of [...sockets]) ws.onclose?.(); });
        histories[LISBON] = [...histories[LISBON], { role: "user", content: [{ type: "text", text: "first question" }], timestamp: 800 }, assistantMessage("first answer", 900)];
        running = { [LISBON]: false };
        down = false;
        await within(paneRoot()!).findByText("first answer", {}, { timeout: 15_000 });
        await waitFor(() => expect(sentTo("chat.send", LISBON).map((f) => params(f).message)).toEqual(["first question", "and then"]));
        const runId = params(sentTo("chat.send", LISBON)[1]).idempotencyKey;
        await act(async () => {
          for (const ws of sockets) ws.emit({ type: "event", event: "chat", payload: { sessionKey: LISBON, runId, state: "final", message: assistantMessage("second answer", 1000) } });
        });
        await waitFor(() => expect(within(paneRoot()!).queryByTestId("chat-stop")).toBeNull());
      });

      it.each(["held", "refused"] as const)("a second message waits for the answer when the chat comes back mid-answer and its read is %s", async (how) => {
        running = { [LISBON]: false };
        putSplit(LISBON, "below");
        mount();
        await screen.findByText(LISBON_TEXT);
        await waitFor(() => expect(composer(paneRoot()!).disabled).toBe(false));
        fireEvent.change(composer(paneRoot()!), { target: { value: "first question" } });
        fireEvent.keyDown(composer(paneRoot()!), { key: "Enter" });
        await waitFor(() => expect(sentTo("chat.send", LISBON)).toHaveLength(1));
        await settle();
        const runId = params(sentTo("chat.send", LISBON)[0]).idempotencyKey;
        const follow = async () => {
          const box = paneRoot()!.querySelector("textarea")!;
          await waitFor(() => expect(box.disabled).toBe(false));
          fireEvent.change(box, { target: { value: "and then" } });
          fireEvent.keyDown(box, { key: "Enter" });
          await waitFor(() => expect(within(paneRoot()!).getByTestId("chat-queued-send")).toBeTruthy());
        };
        // Queued before the chat is put away, or typed once it is back.
        if (how === "refused") await follow();

        resizeTo(520);
        await waitFor(() => expect(popups()).toHaveLength(1));
        running = { [LISBON]: true };
        reads = how;
        const before = sentTo("chat.history", LISBON).length;
        resizeTo(height);
        await waitFor(() => expect(popups()).toHaveLength(2));
        await waitFor(() => expect(sentTo("chat.history", LISBON).length).toBeGreaterThan(before));
        await settle();
        if (how === "held") await follow();
        await settle();
        expect(sentTo("chat.send", LISBON)).toHaveLength(1);

        if (how === "held") {
          // The line drops; the next read answers.
          reads = null;
          await act(async () => { sockets[sockets.length - 1].onclose?.(); });
          await waitFor(() => expect(within(paneRoot()!).getByTestId("chat-stop")).toBeTruthy(), { timeout: 5000 });
        }
        await act(async () => {
          for (const ws of sockets) ws.emit({ type: "event", event: "chat", payload: { sessionKey: LISBON, runId, state: "final", message: assistantMessage("first answer", 900) } });
        });
        await waitFor(() => expect(sentTo("chat.send", LISBON)).toHaveLength(2));
        expect(params(sentTo("chat.send", LISBON)[1]).message).toBe("and then");
      });

      it("a turn that ends while the read is open is not taken up again when that read fails, and the queued message goes", async () => {
        running = { [LISBON]: false };
        putSplit(LISBON, "below");
        mount();
        await screen.findByText(LISBON_TEXT);
        await waitFor(() => expect(composer(paneRoot()!).disabled).toBe(false));
        for (const text of ["first question", "and then"]) {
          const box = paneRoot()!.querySelector("textarea")!;
          fireEvent.change(box, { target: { value: text } });
          fireEvent.keyDown(box, { key: "Enter" });
          await settle();
        }
        await waitFor(() => expect(within(paneRoot()!).getByTestId("chat-queued-send")).toBeTruthy());
        const runId = params(sentTo("chat.send", LISBON)[0]).idempotencyKey;
        resizeTo(520);
        await waitFor(() => expect(popups()).toHaveLength(1));
        reads = "held";
        resizeTo(height);
        await waitFor(() => expect(popups()).toHaveLength(2));
        await waitFor(() => expect(heldReads.length).toBeGreaterThan(0));
        await act(async () => {
          for (const ws of sockets) ws.emit({ type: "event", event: "chat", payload: { sessionKey: LISBON, runId, state: "final", message: assistantMessage("first answer", 900) } });
        });
        await settle();
        reads = null;
        await act(async () => { for (const refuse of heldReads) refuse(); });
        await waitFor(() => expect(sentTo("chat.send", LISBON)).toHaveLength(2));
        expect(params(sentTo("chat.send", LISBON)[1]).message).toBe("and then");
      });

      it("a turn that ended while the chat was away, its read refused: the next read that answers lets the queued message go", async () => {
        running = { [LISBON]: false };
        putSplit(LISBON, "below");
        mount();
        await screen.findByText(LISBON_TEXT);
        await waitFor(() => expect(composer(paneRoot()!).disabled).toBe(false));
        for (const text of ["first question", "and then"]) {
          const box = paneRoot()!.querySelector("textarea")!;
          fireEvent.change(box, { target: { value: text } });
          fireEvent.keyDown(box, { key: "Enter" });
          await settle();
        }
        await waitFor(() => expect(within(paneRoot()!).getByTestId("chat-queued-send")).toBeTruthy());
        resizeTo(520);
        await waitFor(() => expect(popups()).toHaveLength(1));
        reads = "refused";
        resizeTo(height);
        await waitFor(() => expect(popups()).toHaveLength(2));
        await waitFor(() => expect(within(paneRoot()!).getByTestId("chat-stop")).toBeTruthy());
        await settle();
        // Still answering, says the box: the queue goes on waiting.
        reads = null;
        running = { [LISBON]: true };
        const push = () => act(async () => { for (const ws of sockets) ws.emit({ type: "event", event: "session.message", payload: { sessionKey: LISBON } }); });
        const before = sentTo("chat.history", LISBON).length;
        await push();
        await waitFor(() => expect(sentTo("chat.history", LISBON).length).toBeGreaterThan(before));
        await settle();
        expect(sentTo("chat.send", LISBON)).toHaveLength(1);
        running = { [LISBON]: false };
        await push();
        await waitFor(() => expect(sentTo("chat.send", LISBON)).toHaveLength(2));
        expect(params(sentTo("chat.send", LISBON)[1]).message).toBe("and then");
      });

      it("a read refused in the tab the owner has left does not let another tab's queued message go", async () => {
        window.localStorage.setItem(TABS_KEY, JSON.stringify({ ...JSON.parse(STRIP), active: SINTRA }));
        running = { [LISBON]: false };
        putSplit(LISBON, "below");
        mount();
        await screen.findByText(LISBON_TEXT);
        await within(mainRoot()).findByText(SINTRA_TEXT);
        await waitFor(() => expect(composer(paneRoot()!).disabled).toBe(false));
        for (const text of ["first question", "and then"]) {
          const box = paneRoot()!.querySelector("textarea")!;
          fireEvent.change(box, { target: { value: text } });
          fireEvent.keyDown(box, { key: "Enter" });
          await settle();
        }
        await waitFor(() => expect(within(paneRoot()!).getByTestId("chat-queued-send")).toBeTruthy());
        // Its half is closed mid-answer, then the line drops: after that nothing here says the tab is answering.
        fireEvent.click(within(paneRoot()!).getByTestId("chat-popup-close"));
        await waitFor(() => expect(within(tabEl(LISBON)).getByTestId("chat-tab-busy")).toBeTruthy());
        running = { [LISBON]: true };
        await act(async () => { for (const ws of [...sockets]) ws.onclose?.(); });
        await waitFor(() => expect(within(tabEl(LISBON)).queryByTestId("chat-tab-busy")).toBeNull(), { timeout: 5000 });
        await waitFor(() => expect(composer(mainRoot()).disabled).toBe(false));
        await settle();
        // An ordinary read of the tab on screen is on its way when the owner goes to the other one.
        reads = "held";
        await act(async () => { for (const ws of sockets) ws.emit({ type: "event", event: "session.message", payload: { sessionKey: SINTRA } }); });
        await waitFor(() => expect(heldReads.length).toBeGreaterThan(0));
        const left = [...heldReads];
        fireEvent.click(tabEl(LISBON));
        await waitFor(() => expect(within(mainRoot()).getByTestId("chat-queued-send")).toBeTruthy());
        await act(async () => { for (const refuse of left) refuse(); });
        await settle();
        expect(sentTo("chat.send", LISBON)).toHaveLength(1);
        // Its own read says the turn is still running: the message goes on waiting, with Stop, until the turn ends.
        const runId = params(sentTo("chat.send", LISBON)[0]).idempotencyKey;
        const own = heldReads.slice(left.length);
        expect(own.length).toBeGreaterThan(0);
        reads = null;
        await act(async () => { for (const give of own) give(histories[LISBON]); });
        await settle();
        expect(sentTo("chat.send", LISBON)).toHaveLength(1);
        expect(within(mainRoot()).getByTestId("chat-stop")).toBeTruthy();
        await act(async () => {
          for (const ws of sockets) ws.emit({ type: "event", event: "chat", payload: { sessionKey: LISBON, runId, state: "final", message: assistantMessage("first answer", 900) } });
        });
        await waitFor(() => expect(sentTo("chat.send", LISBON)).toHaveLength(2));
        expect(params(sentTo("chat.send", LISBON)[1]).message).toBe("and then");
      });

      it("a read that comes back after a later one does not take the finished answer off the screen", async () => {
        running = { [LISBON]: false };
        putSplit(LISBON, "below");
        mount();
        await screen.findByText(LISBON_TEXT);
        await waitFor(() => expect(composer(paneRoot()!).disabled).toBe(false));
        fireEvent.change(composer(paneRoot()!), { target: { value: "first question" } });
        fireEvent.keyDown(composer(paneRoot()!), { key: "Enter" });
        await waitFor(() => expect(sentTo("chat.send", LISBON)).toHaveLength(1));
        await settle();
        const runId = String(params(sentTo("chat.send", LISBON)[0]).idempotencyKey);
        resizeTo(520);
        await waitFor(() => expect(popups()).toHaveLength(1));
        reads = "held";
        resizeTo(height);
        await waitFor(() => expect(popups()).toHaveLength(2));
        await waitFor(() => expect(heldReads.length).toBeGreaterThan(0));
        // What the open read saw: the question, not yet its answer.
        const early = [...histories[LISBON], { role: "user", content: [{ type: "text", text: "first question" }], timestamp: 900, idempotencyKey: `${runId}:user` }];
        const late = heldReads.splice(0);
        reads = null;
        // The answer is stored, and the read its push asks for comes back first.
        histories[LISBON] = [...early, assistantMessage("first answer", 901)];
        await act(async () => {
          for (const ws of sockets) ws.emit({ type: "event", event: "session.message", payload: { sessionKey: LISBON } });
        });
        await within(paneRoot()!).findByText("first answer");
        await act(async () => { for (const give of late) give(early); });
        await settle();
        expect(within(paneRoot()!).getAllByText("first question")).toHaveLength(1);
        expect(within(paneRoot()!).getAllByText("first answer")).toHaveLength(1);
      });

      it("a staged picture put away with its chat is let go when the tab is deleted on another device", async () => {
        const revoked: string[] = [];
        upload = Promise.resolve();
        vi.stubGlobal("URL", class extends URL {
          static createObjectURL = () => "blob:lisbon";
          static revokeObjectURL = (url: string) => { revoked.push(url); };
        });
        putSplit(LISBON, "below");
        mount();
        await screen.findByText(LISBON_TEXT);
        await waitFor(() => expect(composer(paneRoot()!).disabled).toBe(false));
        fireEvent.change(paneRoot()!.querySelector('input[type="file"]')!, { target: { files: [new File(["x"], "lisbon.png", { type: "image/png" })] } });
        await waitFor(() => expect(within(paneRoot()!).queryByTestId("chat-attachments")?.querySelector("img")).toBeTruthy());
        resizeTo(520);
        await waitFor(() => expect(popups()).toHaveLength(1));
        expect(revoked).toEqual([]);
        tabsAnswer = { tabs: [{ key: SINTRA, label: "Sintra day", createdAt: 2, autoLabel: false }] };
        act(() => { window.dispatchEvent(new Event("focus")); });
        await waitFor(() => expect(revoked).toEqual(["blob:lisbon"]));
      });

      it("a shelf made taller by the screen's safe area counts against the room", async () => {
        const shelf = document.body.appendChild(document.createElement("div"));
        shelf.setAttribute("data-mascot-ground", "");
        shelf.getBoundingClientRect = () => ({ height: 76 }) as DOMRect;
        try {
          putSplit(LISBON, "below");
          // Room for two over a 56 px shelf, not over this one.
          resizeTo(2 * 250 + 8 + 12 + 56 + 10);
          mount();
          await screen.findByText(MAIN_TEXT);
          await settle();
          expect(popups()).toHaveLength(1);
          resizeTo(2 * 250 + 8 + 12 + 76 + 10);
          await waitFor(() => expect(popups()).toHaveLength(2));
        } finally {
          shelf.remove();
        }
      });

      it("its tab is an ordinary one meanwhile: choosing it opens it here and ends the split", async () => {
        putSplit(LISBON, "below");
        mount();
        await screen.findByText(LISBON_TEXT);
        await waitFor(() => expect(composer(paneRoot()!).disabled).toBe(false));
        fireEvent.change(composer(paneRoot()!), { target: { value: "half a thought" } });
        await settle();

        resizeTo(520);
        await waitFor(() => expect(popups()).toHaveLength(1));
        expect(tabEl(LISBON).getAttribute("data-placed")).toBeNull();
        fireEvent.click(tabEl(LISBON));
        await within(mainRoot()).findByText(LISBON_TEXT);
        await waitFor(() => expect(composer(mainRoot()).value).toBe("half a thought"));
        expect(window.localStorage.getItem(SPLIT_KEY)).toBeNull();
        resizeTo(height);
        await settle();
        expect(popups()).toHaveLength(1);
      });
    });

    it("its tab dragged into a window while the split waits for room ends the split, so it is not in two places afterwards", async () => {
      const height = window.innerHeight;
      const resizeTo = (to: number) => {
        Object.defineProperty(window, "innerHeight", { configurable: true, value: to });
        act(() => { window.dispatchEvent(new Event("resize")); });
      };
      try {
        putSplit(LISBON, "below");
        const onOpenInWindow = vi.fn();
        mount({ onOpenInWindow });
        await screen.findByText(LISBON_TEXT);
        resizeTo(520);
        await waitFor(() => expect(popups()).toHaveLength(1));
        dragTab(LISBON, [[700, 200], [400, 300]]);
        await settle();
        expect(onOpenInWindow).toHaveBeenCalledTimes(1);
        resizeTo(height);
        await settle();
        expect(popups()).toHaveLength(1);
        expect(stored()).toBeNull();
      } finally {
        resizeTo(height);
      }
    });

    it("a tab deleted on another device ends the split cleanly", async () => {
      putSplit(LISBON, "below");
      // The box no longer lists the tab this browser still holds.
      tabsAnswer = { tabs: [{ key: SINTRA, label: "Sintra day", createdAt: 2, autoLabel: false }] };
      mount();
      await waitFor(() => expect(popups()).toHaveLength(1));
      expect(divider()).toBeNull();
      expect(window.localStorage.getItem(SPLIT_KEY)).toBeNull();
      expect(within(mainRoot()).queryByText("Lisbon trip")).toBeNull();
      expect(within(mainRoot()).getByText(MAIN_TEXT)).toBeTruthy();
    });
  });

  describe("Split below, without dragging", () => {
    it("splits the tab on screen below the main chat, which goes back to main", async () => {
      window.localStorage.setItem(TABS_KEY, JSON.stringify({ ...JSON.parse(STRIP), active: LISBON }));
      mount();
      await screen.findByText(LISBON_TEXT);
      const button = screen.getByRole("button", { name: "Split below" });
      expect(button.getAttribute("data-testid")).toBe("chat-split-below");
      // Beside the existing own-window button.
      expect(button.previousElementSibling).toBe(screen.getByRole("button", { name: "Open in new window" }));
      await waitFor(() => expect(button.getAttribute("aria-disabled")).toBeNull());

      fireEvent.click(button);
      await waitFor(() => expect(popups()).toHaveLength(2));
      expect(stored()).toEqual({ session: LISBON, side: "below", ratio: 0.5 });
      await within(mainRoot()).findByText(MAIN_TEXT);
      await within(paneRoot()!).findByText(LISBON_TEXT);
      expect(within(mainRoot()).queryByText(LISBON_TEXT)).toBeNull();
    });

    it("says why it is disabled: two chats at most, or a panel too short for two", async () => {
      window.localStorage.setItem(TABS_KEY, JSON.stringify({ ...JSON.parse(STRIP), active: SINTRA }));
      putSplit(LISBON, "below");
      const { unmount } = mount();
      await screen.findByText(SINTRA_TEXT);
      const button = screen.getByRole("button", { name: /Split below/ });
      expect(button.getAttribute("aria-disabled")).toBe("true");
      expect(button.getAttribute("title")).toBe("Two chats at most. Close one first.");
      expect(button.getAttribute("aria-label")).toBe("Split below. Two chats at most. Close one first.");
      fireEvent.click(button);
      await settle();
      expect(stored()!.session).toBe(LISBON);
      unmount();

      window.localStorage.removeItem(SPLIT_KEY);
      const height = window.innerHeight;
      Object.defineProperty(window, "innerHeight", { configurable: true, value: 520 });
      try {
        mount();
        await screen.findByText(SINTRA_TEXT);
        const short = screen.getByRole("button", { name: /Split below/ });
        expect(short.getAttribute("aria-disabled")).toBe("true");
        expect(short.getAttribute("title")).toBe("Not enough height for two chats.");
        fireEvent.click(short);
        await settle();
        expect(popups()).toHaveLength(1);
        expect(stored()).toBeNull();
      } finally {
        Object.defineProperty(window, "innerHeight", { configurable: true, value: height });
      }
    });

    it("is offered once the browser window is made tall enough, with nothing else happening in the chat", async () => {
      const height = window.innerHeight;
      try {
        Object.defineProperty(window, "innerHeight", { value: 520, configurable: true });
        window.localStorage.setItem(TABS_KEY, JSON.stringify({ ...JSON.parse(STRIP), active: LISBON }));
        mount();
        await screen.findByText(LISBON_TEXT);
        await settle();
        expect(screen.getByTestId("chat-split-below").getAttribute("aria-disabled")).toBe("true");
        // An edge dragged by hand: many resizes, the last one the tall one.
        for (const value of [530, 540, 550, 900]) act(() => { Object.defineProperty(window, "innerHeight", { value, configurable: true }); fireEvent(window, new Event("resize")); });
        await waitFor(() => expect(screen.getByTestId("chat-split-below").getAttribute("aria-disabled")).toBeNull());
      } finally {
        Object.defineProperty(window, "innerHeight", { value: height, configurable: true });
      }
    });

    it("is not offered while the chat floats, or on the main conversation", async () => {
      window.localStorage.setItem(TABS_KEY, JSON.stringify({ ...JSON.parse(STRIP), active: LISBON }));
      const { unmount } = render(<ChatPopup isOpen onClose={() => {}} onOpenInWindow={vi.fn()} />);
      await screen.findByText(LISBON_TEXT);
      expect(screen.queryByTestId("chat-split-below")).toBeNull();
      unmount();
      window.localStorage.setItem(TABS_KEY, STRIP);
      mount();
      await screen.findByText(MAIN_TEXT);
      expect(screen.queryByTestId("chat-split-below")).toBeNull();
    });
  });

  describe("one session, one place", () => {
    it("the tab in the split is marked, and choosing it goes to that chat instead of showing it twice", async () => {
      putSplit(LISBON, "below");
      mount();
      await screen.findByText(LISBON_TEXT);
      await waitFor(() => expect(composer(paneRoot()!).disabled).toBe(false));

      const tab = tabEl(LISBON);
      expect(tab.getAttribute("data-placed")).toBe("split");
      expect(tab.getAttribute("aria-label")).toBe("Lisbon trip, shown in the split");
      fireEvent.click(tab);
      await waitFor(() => expect(document.activeElement).toBe(composer(paneRoot()!)));
      // Main stays on main; the Lisbon conversation is on screen once.
      expect(tabEl(LISBON).getAttribute("aria-selected")).toBe("false");
      expect(screen.getAllByText(LISBON_TEXT)).toHaveLength(1);
    });

    it("closing the tab beside it opens one that is not on screen elsewhere, not the closed one again", async () => {
      putSplit(LISBON, "below");
      mount();
      await screen.findByText(LISBON_TEXT);
      await waitFor(() => expect(composer(mainRoot()).disabled).toBe(false));
      fireEvent.click(tabEl(SINTRA));
      await within(mainRoot()).findByText(SINTRA_TEXT);
      fireEvent.click(within(tabEl(SINTRA).parentElement!).getAllByTestId("chat-tab-close").at(-1)!);
      await within(mainRoot()).findByText(MAIN_TEXT);
      expect(within(mainRoot()).queryByText(SINTRA_TEXT)).toBeNull();
      expect(within(paneRoot()!).getByText(LISBON_TEXT)).toBeTruthy();
    });

    it("the conversation last used on another device is not opened here a second time when the split shows it", async () => {
      putSplit(LISBON, "below");
      tabsAnswer = { tabs: JSON.parse(STRIP).tabs, active: { key: LISBON, at: Date.now() } };
      mount();
      await within(await waitFor(() => paneRoot()!)).findByText(LISBON_TEXT);
      await within(mainRoot()).findByText(MAIN_TEXT);
      await settle();
      expect(within(mainRoot()).queryByText(LISBON_TEXT)).toBeNull();
    });

    it("a tab in a window of its own is marked too, and choosing it raises that window", async () => {
      const onOpenInWindow = vi.fn();
      mount({ windowedSessions: [SINTRA], onOpenInWindow });
      await screen.findByText(MAIN_TEXT);
      await waitFor(() => expect(tabEl(SINTRA).getAttribute("data-placed")).toBe("window"));

      fireEvent.click(tabEl(SINTRA));
      expect(onOpenInWindow).toHaveBeenCalledWith(SINTRA, "", null);
      expect(tabEl(SINTRA).getAttribute("aria-selected")).toBe("false");
      expect(popups()).toHaveLength(1);
      // Placed tabs are not dragged again.
      pointer("pointerdown", tabEl(SINTRA), 900, 30);
      pointer("pointermove", window, 1000, 300);
      expect(screen.queryByTestId("chat-tab-drag")).toBeNull();
      pointer("pointerup", window, 1000, 300);
    });

    it.each([["the split", "abcdefabcdef"], ["a window", "fedcbafedcba"]])("a role's first task goes to the composer that shows its chat in %s, and words already there stay", async (where, tab) => {
      const RESEARCH = `agent:clawbox-role-research:clawbox-${tab}`;
      histories[RESEARCH] = [assistantMessage("Research reply", 800)];
      window.localStorage.setItem(TABS_KEY, JSON.stringify({ ...JSON.parse(STRIP), tabs: [{ key: RESEARCH, label: "Research", createdAt: 3, autoLabel: false }] }));
      const ask = () => act(async () => {
        window.dispatchEvent(new CustomEvent(OPEN_AGENT_ROLE_CHAT_EVENT, { detail: { agentId: "clawbox-role-research", roleId: "research", name: "Research", firstTask: "Find three reviews." } }));
      });
      if (where === "the split") {
        putSplit(RESEARCH, "below");
        mount();
      } else {
        render(<>
          <ChatPopup isOpen onClose={() => {}} initialPanelWidth={480} onOpenInWindow={vi.fn()} windowedSessions={[RESEARCH]} />
          <ChatPopup isOpen onClose={() => {}} windowSession={RESEARCH} windowTitle="Research" />
        </>);
      }
      await screen.findByText("Research reply");
      await screen.findByText(MAIN_TEXT);
      await back();

      await ask();
      await waitFor(() => expect(composer(paneRoot()!).value).toBe("Find three reviews."));
      expect(composer(mainRoot()).value).toBe("");
      fireEvent.change(composer(paneRoot()!), { target: { value: "my own words" } });
      await ask();
      await settle();
      expect(composer(paneRoot()!).value).toBe("my own words");
      expect(popups()).toHaveLength(2);
      expect(frames("chat.send")).toHaveLength(0);
    });

    it("the mark goes with the window, in the same render", async () => {
      const props = { isOpen: true, onClose: () => {}, initialPanelWidth: 480, onOpenInWindow: vi.fn() };
      const view = render(<ChatPopup {...props} windowedSessions={[SINTRA]} />);
      await screen.findByText(MAIN_TEXT);
      await waitFor(() => expect(tabEl(SINTRA).getAttribute("data-placed")).toBe("window"));
      await settle();
      view.rerender(<ChatPopup {...props} windowedSessions={[]} />);
      expect(tabEl(SINTRA).getAttribute("data-placed")).toBeNull();
    });
  });

  describe("a tab's own window goes back to the main chat", () => {
    const windowRoot = () => popups().find((el) => el.getAttribute("data-chat-session") !== null)!;
    /** The desktop's two chats: the main one and one tab's own window. */
    const desk = (o: { isOpen?: boolean; window?: boolean; windowed?: string[]; openTab?: { key: string; seq: number } | null; onBackToMain?: (s: string) => void; onClose?: () => void }) => (
      <>
        <ChatPopup isOpen={o.isOpen ?? true} onClose={() => {}} initialPanelWidth={480} onOpenInWindow={vi.fn()} windowedSessions={o.windowed ?? []} openTab={o.openTab ?? null} />
        {o.window !== false && <ChatPopup isOpen onClose={o.onClose ?? (() => {})} windowSession={LISBON} windowTitle="Lisbon trip" onBackToMain={o.onBackToMain} />}
      </>
    );
    const ready = async () => {
      await waitFor(() => expect(popups()).toHaveLength(2));
      await within(windowRoot()).findByText(LISBON_TEXT);
      await waitFor(() => expect(popups().every((root) => !composer(root).disabled)).toBe(true));
    };

    it("has a labelled button for it in the window's header, and nowhere else", async () => {
      const { unmount } = render(desk({ windowed: [LISBON], onBackToMain: vi.fn() }));
      await ready();
      const back = within(windowRoot()).getByRole("button", { name: "Back to main chat" });
      expect(back.getAttribute("data-testid")).toBe("chat-window-back");
      expect(within(mainRoot()).queryByTestId("chat-window-back")).toBeNull();
      unmount();
      // A desktop with no way back for it (the chat on its own) draws none.
      render(desk({ windowed: [LISBON] }));
      await ready();
      expect(within(windowRoot()).queryByTestId("chat-window-back")).toBeNull();
    });

    it("closes the window and shows its tab in the main chat, with the unsent text that was in the window", async () => {
      const onBackToMain = vi.fn();
      const view = render(desk({ windowed: [LISBON], onBackToMain }));
      await ready();
      fireEvent.change(composer(windowRoot()), { target: { value: "draft for Lisbon" } });
      await settle();

      fireEvent.click(within(windowRoot()).getByTestId("chat-window-back"));
      expect(onBackToMain).toHaveBeenCalledTimes(1);
      expect(onBackToMain).toHaveBeenCalledWith(LISBON);

      // What the desktop does with it: the window goes, and the main chat is asked for the tab.
      view.rerender(desk({ window: false, windowed: [], openTab: { key: LISBON, seq: 1 } }));
      await within(mainRoot()).findByText(LISBON_TEXT);
      expect(tabEl(LISBON).getAttribute("aria-selected")).toBe("true");
      await waitFor(() => expect(composer(mainRoot()).value).toBe("draft for Lisbon"));
      expect(popups()).toHaveLength(1);
      // Asked once: the same request again shows nothing new, a new one shows the tab again.
      fireEvent.click(tabEl(SINTRA));
      await within(mainRoot()).findByText(SINTRA_TEXT);
      view.rerender(desk({ window: false, windowed: [], openTab: { key: LISBON, seq: 1 } }));
      await settle();
      expect(tabEl(SINTRA).getAttribute("aria-selected")).toBe("true");
    });

    it("an answer still running in the window goes on in the main chat, with Stop", async () => {
      const view = render(desk({ windowed: [LISBON], onBackToMain: vi.fn() }));
      await ready();
      fireEvent.change(composer(windowRoot()), { target: { value: "long question" } });
      fireEvent.keyDown(composer(windowRoot()), { key: "Enter" });
      await waitFor(() => expect(within(windowRoot()).getByTestId("chat-stop")).toBeTruthy());
      await settle();
      fireEvent.click(within(windowRoot()).getByTestId("chat-window-back"));
      view.rerender(desk({ window: false, windowed: [], openTab: { key: LISBON, seq: 1 } }));
      await waitFor(() => expect(tabEl(LISBON).getAttribute("aria-selected")).toBe("true"));
      await waitFor(() => expect(within(mainRoot()).getByTestId("chat-stop")).toBeTruthy());
      fireEvent.click(within(mainRoot()).getByTestId("chat-stop"));
      await waitFor(() => expect(sentTo("chat.abort", LISBON)).toHaveLength(1));
    });

    it("an answer that ended before its window, cut off, was sent back is not waited for", async () => {
      const view = render(desk({ windowed: [LISBON], onBackToMain: vi.fn() }));
      await ready();
      fireEvent.change(composer(windowRoot()), { target: { value: "long question" } });
      fireEvent.keyDown(composer(windowRoot()), { key: "Enter" });
      await waitFor(() => expect(within(windowRoot()).getByTestId("chat-stop")).toBeTruthy());
      await settle();
      // The window missed the end, and the main chat had it before the tab was its own.
      histories[LISBON] = [...histories[LISBON], assistantMessage("The long answer", 900)];
      running = { [LISBON]: false };
      fireEvent.click(within(windowRoot()).getByTestId("chat-window-back"));
      view.rerender(desk({ window: false, windowed: [], openTab: { key: LISBON, seq: 1 } }));
      await within(mainRoot()).findByText("The long answer");
      await waitFor(() => expect(within(mainRoot()).queryByTestId("chat-stop")).toBeNull());
      expect(within(tabEl(LISBON)).queryByTestId("chat-tab-busy")).toBeNull();
    });

    it.each(["the split", "its window"])("an answer that came back running from %s and ended while the line was down is not waited for", async (from) => {
      const split = from === "the split";
      if (split) putSplit(LISBON, "below");
      const view = render(desk(split ? { window: false } : { windowed: [LISBON], onBackToMain: vi.fn() }));
      await ready();
      fireEvent.change(composer(windowRoot()), { target: { value: "long question" } });
      fireEvent.keyDown(composer(windowRoot()), { key: "Enter" });
      await waitFor(() => expect(within(windowRoot()).getByTestId("chat-stop")).toBeTruthy());
      await settle();
      if (split) {
        fireEvent.click(within(windowRoot()).getByTestId("chat-popup-close"));
        fireEvent.click(tabEl(LISBON));
      } else {
        fireEvent.click(within(windowRoot()).getByTestId("chat-window-back"));
        view.rerender(desk({ window: false, windowed: [], openTab: { key: LISBON, seq: 1 } }));
      }
      await waitFor(() => expect(within(mainRoot()).getByTestId("chat-stop")).toBeTruthy());

      down = true;
      await act(async () => { for (const ws of [...sockets]) ws.onclose?.(); });
      histories[LISBON] = [...histories[LISBON], { role: "user", content: [{ type: "text", text: "long question" }], timestamp: 800 }, assistantMessage("the long answer", 900)];
      running[LISBON] = false;
      down = false;
      await within(mainRoot()).findByText("the long answer", {}, { timeout: 15_000 });
      await waitFor(() => expect(within(mainRoot()).queryByTestId("chat-stop")).toBeNull());
      // The next message goes out: it does not wait behind an answer that is there.
      fireEvent.change(composer(mainRoot()), { target: { value: "next question" } });
      fireEvent.keyDown(composer(mainRoot()), { key: "Enter" });
      await waitFor(() => expect(sentTo("chat.send", LISBON).map((f) => params(f).message)).toEqual(["long question", "next question"]));
    });

    it("a message the main chat holds for the connection goes to its own conversation, not to the tab handed back meanwhile", async () => {
      const view = render(desk({ windowed: [LISBON], onBackToMain: vi.fn() }));
      await ready();
      const box = composer(mainRoot());
      down = true;
      await act(async () => { for (const ws of [...sockets]) ws.onclose?.(); });
      fireEvent.change(box, { target: { value: "for main" } });
      fireEvent.keyDown(box, { key: "Enter" });
      await settle();
      fireEvent.click(within(windowRoot()).getByTestId("chat-window-back"));
      view.rerender(desk({ window: false, windowed: [], openTab: { key: LISBON, seq: 1 } }));
      await settle();
      down = false;
      await waitFor(() => expect(frames("chat.send")).toHaveLength(1), { timeout: 15_000 });
      expect(params(frames("chat.send")[0])).toMatchObject({ sessionKey: MAIN, message: "for main" });
      expect(tabEl(LISBON).getAttribute("aria-selected")).toBe("true");
    });

    it("opens the main chat on the tab when the chat was closed", async () => {
      const view = render(desk({ isOpen: false, windowed: [LISBON], onBackToMain: vi.fn() }));
      await within(windowRoot()).findByText(LISBON_TEXT);
      view.rerender(desk({ isOpen: true, window: false, windowed: [], openTab: { key: LISBON, seq: 1 } }));
      await within(mainRoot()).findByText(LISBON_TEXT);
      expect(tabEl(LISBON).getAttribute("aria-selected")).toBe("true");
    });

    for (const how of ["Back to main chat", "the window's X"]) {
      it(`a draft handed back while the main chat reconnects is kept when the box says its tab was used last (${how})`, async () => {
        const view = render(desk({ windowed: [LISBON], onBackToMain: vi.fn() }));
        await ready();
        fireEvent.change(composer(windowRoot()), { target: { value: "draft for Lisbon" } });
        down = true;
        await act(async () => { for (const ws of [...sockets]) ws.onclose?.(); });
        // Meanwhile the phone wrote in that tab, and the owner comes back to this screen.
        tabsAnswer = { tabs: JSON.parse(STRIP).tabs, active: { key: LISBON, at: Date.now() } };
        await act(async () => { window.dispatchEvent(new Event("focus")); });
        await settle();
        view.rerender(desk({ window: false, windowed: [], openTab: how === "Back to main chat" ? { key: LISBON, seq: 1 } : null }));
        await settle();
        down = false;
        await back();
        await settle();
        // Closed by its X, the tab waits on the strip with its draft; handed back, it is opened by itself.
        if (how === "the window's X") fireEvent.click(tabEl(LISBON));
        await waitFor(() => expect(tabEl(LISBON).getAttribute("aria-selected")).toBe("true"));
        await waitFor(() => expect(composer(mainRoot()).value).toBe("draft for Lisbon"));
      });
    }

    it("the window's header dropped on the chat's strip does the same, and the strip is lit while it is over it", async () => {
      const onBackToMain = vi.fn();
      vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
        const own = this.closest("[data-chat-session]") !== null;
        const r = this.getAttribute("data-testid") === "chat-header" ? (own ? { left: 100, right: 620, top: 80, bottom: 126 } : HEADER)
          : own ? { left: 100, right: 620, top: 80, bottom: 760 } : PANEL;
        return { ...r, x: r.left, y: r.top, width: r.right - r.left, height: r.bottom - r.top, toJSON: () => r } as DOMRect;
      });
      render(desk({ windowed: [LISBON], onBackToMain }));
      await ready();
      const strip = within(mainRoot()).getByTestId("chat-tabs");
      const header = within(windowRoot()).getByTestId("chat-header");

      // Over the strip's row: lit. Away again: not. Let go elsewhere: nothing goes back.
      pointer("pointerdown", header, 300, 100);
      pointer("pointermove", window, 900, 30);
      expect(strip.hasAttribute("data-drop-target")).toBe(true);
      pointer("pointermove", window, 900, 300);
      expect(strip.hasAttribute("data-drop-target")).toBe(false);
      pointer("pointerup", window, 900, 300);
      expect(onBackToMain).not.toHaveBeenCalled();

      pointer("pointerdown", header, 300, 100);
      pointer("pointermove", window, 900, 30);
      expect(strip.hasAttribute("data-drop-target")).toBe(true);
      pointer("pointerup", window, 900, 30);
      expect(onBackToMain).toHaveBeenCalledTimes(1);
      expect(onBackToMain).toHaveBeenCalledWith(LISBON);
      expect(strip.hasAttribute("data-drop-target")).toBe(false);
    });

    it("a strip that another window covers is no place to drop on", async () => {
      const onBackToMain = vi.fn();
      vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
        const own = this.closest("[data-chat-session]") !== null;
        const r = this.getAttribute("data-testid") === "chat-header" ? (own ? { left: 100, right: 620, top: 80, bottom: 126 } : HEADER)
          : own ? { left: 100, right: 620, top: 80, bottom: 760 } : PANEL;
        return { ...r, x: r.left, y: r.top, width: r.right - r.left, height: r.bottom - r.top, toJSON: () => r } as DOMRect;
      });
      render(desk({ windowed: [LISBON], onBackToMain }));
      await ready();
      const strip = within(mainRoot()).getByTestId("chat-tabs");
      const header = within(windowRoot()).getByTestId("chat-header");
      const app = document.createElement("div");
      app.setAttribute("data-window-id", "files-1");
      let stack: Element[] = [header, app, strip];
      Object.defineProperty(document, "elementsFromPoint", { configurable: true, value: () => stack });
      try {
        pointer("pointerdown", header, 300, 100);
        pointer("pointermove", window, 900, 30);
        expect(strip.hasAttribute("data-drop-target")).toBe(false);
        pointer("pointerup", window, 900, 30);
        expect(onBackToMain).not.toHaveBeenCalled();

        // The app window behind the chat instead: the strip takes the drop.
        stack = [header, strip, app];
        pointer("pointerdown", header, 300, 100);
        pointer("pointermove", window, 900, 30);
        expect(strip.hasAttribute("data-drop-target")).toBe(true);
        pointer("pointerup", window, 900, 30);
        expect(onBackToMain).toHaveBeenCalledTimes(1);
      } finally {
        Reflect.deleteProperty(document, "elementsFromPoint");
      }
    });

    it("another finger neither moves the window's drag, nor ends it, nor sends the window back", async () => {
      const onBackToMain = vi.fn();
      render(desk({ windowed: [LISBON], onBackToMain }));
      await ready();
      const strip = within(mainRoot()).getByTestId("chat-tabs");
      const header = within(windowRoot()).getByTestId("chat-header");
      const other = (type: string, target: Element | Window) => act(() => { fireEvent(target, new PointerEvent(type, { bubbles: true, cancelable: true, clientX: 900, clientY: 30, button: 0, pointerType: "touch", pointerId: 2 })); });
      pointer("pointerdown", header, 300, 300);
      pointer("pointermove", window, 320, 320);
      other("pointerdown", header);
      other("pointermove", window);
      expect(strip.hasAttribute("data-drop-target")).toBe(false);
      other("pointerup", window);
      other("pointercancel", window);
      expect(onBackToMain).not.toHaveBeenCalled();
      // The first finger's drag is still on, and ends where it lets go.
      pointer("pointermove", window, 900, 30);
      expect(strip.hasAttribute("data-drop-target")).toBe(true);
      pointer("pointerup", window, 900, 30);
      expect(onBackToMain).toHaveBeenCalledTimes(1);
    });

    it("a plain click on the header of a window lying over the chat's strip does not send it back", async () => {
      const onBackToMain = vi.fn();
      render(desk({ windowed: [LISBON], onBackToMain }));
      await ready();
      const header = within(windowRoot()).getByTestId("chat-header");
      pointer("pointerdown", header, 900, 30);
      pointer("pointerup", window, 900, 30);
      pointer("pointerdown", header, 900, 30);
      pointer("pointermove", window, 901, 31);
      pointer("pointerup", window, 901, 31);
      expect(onBackToMain).not.toHaveBeenCalled();
    });

    it("a window that goes away in the middle of a drag takes the drag with it: letting go over the strip sends nothing back", async () => {
      const onBackToMain = vi.fn();
      vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
        const own = this.closest("[data-chat-session]") !== null;
        const r = this.getAttribute("data-testid") === "chat-header" ? (own ? { left: 100, right: 620, top: 80, bottom: 126 } : HEADER)
          : own ? { left: 100, right: 620, top: 80, bottom: 760 } : PANEL;
        return { ...r, x: r.left, y: r.top, width: r.right - r.left, height: r.bottom - r.top, toJSON: () => r } as DOMRect;
      });
      const { rerender } = render(desk({ windowed: [LISBON], onBackToMain }));
      await ready();
      const strip = within(mainRoot()).getByTestId("chat-tabs");
      pointer("pointerdown", within(windowRoot()).getByTestId("chat-header"), 300, 100);
      pointer("pointermove", window, 900, 30);
      expect(strip.hasAttribute("data-drop-target")).toBe(true);

      rerender(desk({ windowed: [], window: false, onBackToMain }));
      await waitFor(() => expect(popups()).toHaveLength(1));
      pointer("pointerup", window, 900, 30);
      expect(onBackToMain).not.toHaveBeenCalled();
      expect(strip.hasAttribute("data-drop-target")).toBe(false);
    });

    it("the plain X closes only the window: the tab stays on the strip, with what was typed in the window", async () => {
      const onClose = vi.fn();
      const onBackToMain = vi.fn();
      const view = render(desk({ windowed: [LISBON], onClose, onBackToMain }));
      await ready();
      fireEvent.change(composer(windowRoot()), { target: { value: "typed in the window" } });
      await settle();
      fireEvent.click(within(windowRoot()).getByTestId("chat-popup-close"));
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(onBackToMain).not.toHaveBeenCalled();

      view.rerender(desk({ window: false, windowed: [] }));
      await waitFor(() => expect(popups()).toHaveLength(1));
      // The main chat stays where it was; the draft is there when the tab is opened.
      expect(tabEl(LISBON).getAttribute("aria-selected")).toBe("false");
      expect(composer(mainRoot()).value).toBe("");
      fireEvent.click(tabEl(LISBON));
      await within(mainRoot()).findByText(LISBON_TEXT);
      await waitFor(() => expect(composer(mainRoot()).value).toBe("typed in the window"));
    });

    it("a window closed by its X while it answers: its tab stays busy with Stop", async () => {
      const view = render(desk({ windowed: [LISBON] }));
      await ready();
      fireEvent.change(composer(windowRoot()), { target: { value: "long question" } });
      fireEvent.keyDown(composer(windowRoot()), { key: "Enter" });
      await waitFor(() => expect(within(windowRoot()).getByTestId("chat-stop")).toBeTruthy());
      await settle();
      view.rerender(desk({ window: false, windowed: [] }));
      await waitFor(() => expect(within(tabEl(LISBON)).getByTestId("chat-tab-busy")).toBeTruthy());
      fireEvent.click(tabEl(LISBON));
      await waitFor(() => expect(within(mainRoot()).getByTestId("chat-stop")).toBeTruthy());
    });

    it("a windowed tab opened here on a phone-size screen gives its window up, so it is not in two places when the screen is wide again", async () => {
      const onTabGone = vi.fn();
      render(<ChatPopup isOpen onClose={() => {}} mobile onOpenInWindow={vi.fn()} onTabGone={onTabGone} />);
      await screen.findByText(MAIN_TEXT);
      fireEvent.click(tabEl(LISBON));
      await screen.findByText(LISBON_TEXT);
      expect(onTabGone).toHaveBeenCalledWith(LISBON);
    });

    it("Open in new window takes the tab's draft along, and the window's X brings it back", async () => {
      window.localStorage.setItem(TABS_KEY, JSON.stringify({ ...JSON.parse(STRIP), active: LISBON }));
      const view = render(desk({ window: false }));
      await screen.findByText(LISBON_TEXT);
      await waitFor(() => expect(composer(mainRoot()).disabled).toBe(false));
      fireEvent.change(composer(mainRoot()), { target: { value: "typed before the window" } });
      await settle();
      fireEvent.click(within(mainRoot()).getByRole("button", { name: "Open in new window" }));
      view.rerender(desk({ windowed: [LISBON] }));
      await ready();
      await waitFor(() => expect(composer(windowRoot()).value).toBe("typed before the window"));

      view.rerender(desk({ window: false, windowed: [] }));
      await waitFor(() => expect(popups()).toHaveLength(1));
      fireEvent.click(tabEl(LISBON));
      await within(mainRoot()).findByText(LISBON_TEXT);
      await waitFor(() => expect(composer(mainRoot()).value).toBe("typed before the window"));
    });
  });

  describe("a tab's own window: Maximize, Restore and its edges", () => {
    /** The window stands where its style says, the way a layout would have it. */
    const rectOf = (el: Element) => {
      const st = (el as HTMLElement).style;
      const left = parseFloat(st.left) || 0;
      const top = parseFloat(st.top) || 0;
      const width = parseFloat(st.width) || 520;
      const height = parseFloat(st.height) || 680;
      return { left, top, right: left + width, bottom: top + height, width, height };
    };
    const windowEl = () => screen.getByTestId("chat-popup");
    const box = () => {
      const st = windowEl().style;
      return { left: parseFloat(st.left), top: parseFloat(st.top), w: parseFloat(st.width), h: parseFloat(st.height) };
    };
    const maximize = () => screen.getByTestId("chat-window-maximize");

    beforeEach(() => {
      vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
        const r = this.getAttribute("data-testid") === "chat-popup" ? rectOf(this) : { left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 };
        return { ...r, x: r.left, y: r.top, toJSON: () => r } as DOMRect;
      });
    });

    async function openWindow() {
      render(<ChatPopup isOpen onClose={() => {}} windowSession={LISBON} windowTitle="Lisbon trip" windowAt={{ x: 100, y: 80 }} />);
      await screen.findByText(LISBON_TEXT);
      await waitFor(() => expect(box().left).toBe(100));
      return box();
    }

    it("Maximize fills the desktop and Restore gives the size and place from before back; the label says which", async () => {
      const before = await openWindow();
      expect(maximize().getAttribute("aria-label")).toBe("Maximize");

      fireEvent.click(maximize());
      expect(maximize().getAttribute("aria-label")).toBe("Restore");
      const filled = box();
      expect(filled.w).toBeGreaterThan(before.w);
      expect(filled.h).toBeGreaterThan(before.h);

      fireEvent.click(maximize());
      expect(maximize().getAttribute("aria-label")).toBe("Maximize");
      expect(box()).toEqual(before);
    });

    it("a filled window goes on filling the desktop when the screen is resized", async () => {
      await openWindow();
      fireEvent.click(maximize());
      const filled = box();
      const width = window.innerWidth;
      try {
        Object.defineProperty(window, "innerWidth", { configurable: true, value: width - 200 });
        act(() => { window.dispatchEvent(new Event("resize")); });
        await waitFor(() => expect(box().w).toBe(filled.w - 200));
        expect(maximize().getAttribute("aria-label")).toBe("Restore");
      } finally {
        Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
      }
    });

    it("a double-click on the header does the same; on a button or the tab it does not", async () => {
      const before = await openWindow();
      const header = screen.getByTestId("chat-header");

      fireEvent.doubleClick(within(header).getByTestId("chat-tab"));
      fireEvent.doubleClick(within(header).getByTestId("chat-popup-close"));
      expect(box()).toEqual(before);

      fireEvent.doubleClick(header);
      expect(box().w).toBeGreaterThan(before.w);
      expect(maximize().getAttribute("aria-label")).toBe("Restore");
      fireEvent.doubleClick(header);
      expect(box()).toEqual(before);
    });

    it("dragging a filled window away by its header gives its size back under the pointer; a click leaves it filled", async () => {
      const before = await openWindow();
      fireEvent.click(maximize());
      const header = screen.getByTestId("chat-header");

      // A press that barely moves is a click, or half a double-click.
      pointer("pointerdown", header, 500, 40);
      pointer("pointermove", window, 502, 41);
      pointer("pointerup", window, 502, 41);
      expect(maximize().getAttribute("aria-label")).toBe("Restore");
      expect(box().w).toBeGreaterThan(before.w);

      // A real drag takes the old size back, centred on the pointer.
      pointer("pointerdown", header, 500, 40);
      pointer("pointermove", window, 540, 60);
      expect(maximize().getAttribute("aria-label")).toBe("Maximize");
      expect(box().w).toBe(before.w);
      expect(box().h).toBe(before.h);
      expect(box().left).toBe(540 - before.w / 2);
      pointer("pointermove", window, 600, 80);
      pointer("pointerup", window, 600, 80);
      // The pointer carried it on: 60 px right and 20 px down from where the size came back.
      expect(box().left).toBe(540 - before.w / 2 + 60);
      expect(box().top).toBe(60 - 18 + 20);
    });

    it("draws eight edges — eight pixels wide, the corners sixteen — each lit on hover and none over the header's buttons", async () => {
      await openWindow();
      const handles = [...windowEl().querySelectorAll<HTMLElement>(".chat-resize-handle")];
      expect(handles.map((h) => h.getAttribute("data-edge")).sort()).toEqual(["b", "bl", "br", "l", "r", "t", "tl", "tr"]);
      for (const h of handles) {
        const corner = h.getAttribute("data-edge")!.length === 2;
        // Tailwind's w-2 / h-2 are 8 px, w-4 / h-4 are 16 px.
        expect(h.className).toContain(corner ? "w-4" : ["t", "b"].includes(h.getAttribute("data-edge")!) ? "h-2" : "w-2");
        if (corner) expect(h.className).toContain("h-4");
      }
      // The sides stop where the corners begin: the corners' L reaches 16 px along each, no further.
      expect(windowEl().querySelector('[data-edge="t"]')!.className).toContain("left-4");
      expect(windowEl().querySelector('[data-edge="l"]')!.className).toContain("top-4");
      expect(windowEl().hasAttribute("data-chat-resizable")).toBe(true);
    });

    const MOVES: Array<[string, number, number, (b: ReturnType<typeof box>) => ReturnType<typeof box>]> = [
      ["r", 40, 0, (b) => ({ ...b, w: b.w + 40 })],
      ["l", -40, 0, (b) => ({ ...b, left: b.left - 40, w: b.w + 40 })],
      ["b", 0, -30, (b) => ({ ...b, h: b.h - 30 })],
      ["t", 0, 30, (b) => ({ ...b, top: b.top + 30, h: b.h - 30 })],
      ["br", 40, -30, (b) => ({ ...b, w: b.w + 40, h: b.h - 30 })],
      ["bl", -40, -30, (b) => ({ ...b, left: b.left - 40, w: b.w + 40, h: b.h - 30 })],
      ["tr", 40, 30, (b) => ({ ...b, w: b.w + 40, top: b.top + 30, h: b.h - 30 })],
      ["tl", -40, 30, (b) => ({ ...b, left: b.left - 40, w: b.w + 40, top: b.top + 30, h: b.h - 30 })],
    ];
    const edge = (name: string) => windowEl().querySelector(`[data-edge="${name}"]`) as HTMLElement;
    const byMouse = (name: string, dx: number, dy: number) => {
      const b = box();
      const x = b.left + 5;
      const y = b.top + 5;
      fireEvent.mouseDown(edge(name), { clientX: x, clientY: y });
      fireEvent.mouseMove(window, { clientX: x + dx, clientY: y + dy });
      fireEvent.mouseUp(window, { clientX: x + dx, clientY: y + dy });
    };
    const byTouch = (name: string, dx: number, dy: number) => {
      const b = box();
      const x = b.left + 5;
      const y = b.top + 5;
      fireEvent.touchStart(edge(name), { touches: [{ clientX: x, clientY: y }] });
      fireEvent.touchMove(window, { touches: [{ clientX: x + dx, clientY: y + dy }] });
      fireEvent.touchEnd(window, { changedTouches: [{ clientX: x + dx, clientY: y + dy }] });
    };

    it.each(MOVES)("resizes from the %s edge by mouse, and again after a Maximize and a Restore", async (name, dx, dy, expected) => {
      await openWindow();
      const opened = box();
      byMouse(name, dx, dy);
      const once = expected(opened);
      expect(box()).toEqual(once);

      // After a restore: the same edge resizes the window that came back.
      fireEvent.click(maximize());
      fireEvent.click(maximize());
      expect(box()).toEqual(once);
      byMouse(name, dx, dy);
      expect(box()).toEqual(expected(once));

      // After a snap: resizing from it is the owner's size now, and nothing is left to go back to.
      fireEvent.click(maximize());
      const filled = box();
      byMouse("br", -60, -50);
      expect(box().w).toBe(filled.w - 60);
      expect(box().h).toBe(filled.h - 50);
      expect(maximize().getAttribute("aria-label")).toBe("Maximize");
    });

    it.each([["br", 40, -30], ["l", -40, 0], ["tl", -40, 30]] as const)("resizes from the %s edge by touch too", async (name, dx, dy) => {
      await openWindow();
      const opened = box();
      byTouch(name, dx, dy);
      const moved = MOVES.find((m) => m[0] === name)![3](opened);
      expect(box()).toEqual(moved);
      // A snapped window resized by touch is free again.
      fireEvent.click(maximize());
      byTouch(name, dx, dy);
      expect(maximize().getAttribute("aria-label")).toBe("Maximize");
    });
  });
});
