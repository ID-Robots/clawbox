import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@/tests/helpers/test-utils";
import ChatPopup from "@/components/ChatPopup";
import LocalAiLongChatOffer from "@/components/LocalAiLongChatOffer";
import { resetHarnessCache } from "@/lib/client-harness";
import { translations } from "@/lib/translations";
import { CHAT_ATTACH_EVENT, CHAT_MESSAGE_EVENT, NEW_APP_EVENT } from "@/lib/ui-events";
import { SKILL_CHANGE_EVENT } from "@/lib/skill-change-message";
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
 * A chat tab in a window of its own (TASK-3648). The main chat's "Open in new
 * window" hands the desktop the tab on screen and goes back to main; the
 * desktop mounts the chat again for that tab (`windowSession`). Pinned here:
 * the window is bound to its session alone, keeps the tab on the main chat's
 * strip (it never writes the strip, its stored copy or the box's record), and
 * leaves the desktop-wide hand-offs and Escape to the chat they belong to.
 */

const MAIN = "agent:main:main";
const TAB = "agent:main:clawbox-abcdefabcdef";
const MAIN_TEXT = "Main conversation reply";
const TAB_TEXT = "Lisbon itinerary reply";
const STORE_KEY = "clawbox-chat-tabs";

function assistantMessage(text: string, timestamp: number) {
  return { role: "assistant", content: [{ type: "text", text }], timestamp };
}

let histories: Record<string, unknown[]> = {};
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
    setTimeout(() => this.emit({ type: "event", event: "connect.challenge", payload: { nonce: "n" } }), 0);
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
        this.respond(id, { messages: histories[String(params.sessionKey)] ?? [] });
        return;
      case "chat.send":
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

const fetchCalls: Array<{ url: string; method: string }> = [];
/** What the box's tabs route answers; `{}` reads as a box too old to have it. */
let tabsAnswer: unknown = {};
/** Answers for the next reads of the tabs route, in order, ahead of `tabsAnswer`. */
let tabsReplies: Array<() => Promise<unknown>> = [];

function installFetch() {
  vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    fetchCalls.push({ url, method: (init?.method ?? "GET").toUpperCase() });
    if (url.includes("/setup-api/gateway/ws-config")) return { ok: true, json: async () => ({ token: "t", wsUrl: "ws://localhost/gw" }) };
    if (url.includes("/setup-api/harness/active")) return { ok: true, json: async () => ({ active: "openclaw", edition: "openclaw" }) };
    if (url.includes("/setup-api/chat/model")) return { ok: true, json: async () => ({ options: [], activeOptionId: "" }) };
    if (url.includes("/setup-api/chat/spoken-history")) return { ok: true, json: async () => ({ items: [] }) };
    if (url.includes("/setup-api/chat/tabs")) return { ok: true, json: tabsReplies.shift() ?? (async () => tabsAnswer) };
    return { ok: true, json: async () => ({}) };
  }));
}

const frames = (method: string) => sent.filter((f) => f.method === method);
const params = (f: Record<string, unknown>) => f.params as Record<string, unknown>;
const tabsIn = (root: HTMLElement) => within(root).getAllByTestId("chat-tab");
const activeKeyIn = (root: HTMLElement) =>
  tabsIn(root).find((el) => el.getAttribute("aria-selected") === "true")?.getAttribute("data-session-key");
const tabsRouteCalls = () => fetchCalls.filter((c) => c.url.includes("/setup-api/chat/tabs"));

async function settle() {
  await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
}

/** A strip this browser already holds: main and one side tab, the side tab open. */
const STORED = JSON.stringify({
  tabs: [{ key: TAB, label: "Lisbon trip", createdAt: 1, autoLabel: false }],
  active: TAB,
  closed: [],
  seenActiveAt: 0,
});

describe("chat tabs in windows of their own", () => {
  beforeEach(() => {
    histories = { [MAIN]: [assistantMessage(MAIN_TEXT, 500)], [TAB]: [assistantMessage(TAB_TEXT, 600)] };
    sent.length = 0;
    sockets.length = 0;
    fetchCalls.length = 0;
    tabsAnswer = {};
    tabsReplies = [];
    window.localStorage.clear();
    resetHarnessCache();
    installFetch();
    vi.stubGlobal("WebSocket", FakeGatewayWs);
    Element.prototype.scrollIntoView = vi.fn();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("Open in new window hands the desktop the tab on screen, and the chat goes back to main with the tab still on its strip", async () => {
    window.localStorage.setItem(STORE_KEY, STORED);
    const onOpenInWindow = vi.fn();
    render(<ChatPopup isOpen onClose={() => {}} onOpenInWindow={onOpenInWindow} />);
    const popup = await screen.findByTestId("chat-popup");
    await screen.findByText(TAB_TEXT);
    const button = screen.getByRole("button", { name: "Open in new window" });
    await waitFor(() => expect(button).not.toBeDisabled());

    fireEvent.click(button);
    await settle();

    expect(onOpenInWindow).toHaveBeenCalledTimes(1);
    const [session, title, at] = onOpenInWindow.mock.calls[0];
    expect(session).toBe(TAB);
    expect(title).toBe("Lisbon trip");
    // Placed beside the chat it came from, on the screen.
    expect(at).toEqual({ x: expect.any(Number), y: expect.any(Number) });
    // This chat shows main again; the tab is still on its strip to come back to.
    await screen.findByText(MAIN_TEXT);
    expect(activeKeyIn(popup)).toBe(MAIN);
    expect(tabsIn(popup).map((el) => el.getAttribute("data-session-key"))).toEqual([MAIN, TAB]);
    // Main itself is the chat's own conversation: nothing to open elsewhere.
    expect(screen.queryByRole("button", { name: "Open in new window" })).toBeNull();
  });

  it("closing the tab on the main chat's strip tells the desktop, so a window on that tab closes with it", async () => {
    window.localStorage.setItem(STORE_KEY, STORED);
    const onTabGone = vi.fn();
    render(<ChatPopup isOpen onClose={() => {}} onOpenInWindow={vi.fn()} onTabGone={onTabGone} />);
    await screen.findByText(TAB_TEXT);
    expect(onTabGone).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId("chat-tab-close"));
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    await settle();

    expect(onTabGone).toHaveBeenCalledTimes(1);
    expect(onTabGone).toHaveBeenCalledWith(TAB);
  });

  it("a tab closed on another device tells the desktop too", async () => {
    window.localStorage.setItem(STORE_KEY, STORED);
    // The box no longer lists the tab this browser still holds.
    tabsAnswer = { tabs: [] };
    const onTabGone = vi.fn();
    render(<ChatPopup isOpen onClose={() => {}} onOpenInWindow={vi.fn()} onTabGone={onTabGone} />);

    await waitFor(() => expect(onTabGone).toHaveBeenCalledWith(TAB));
    expect(onTabGone).toHaveBeenCalledTimes(1);
  });

  it("is not offered while a turn is running in the tab: that run is the chat's to finish painting", async () => {
    window.localStorage.setItem(STORE_KEY, STORED);
    render(<ChatPopup isOpen onClose={() => {}} onOpenInWindow={vi.fn()} />);
    await screen.findByText(TAB_TEXT);
    const button = screen.getByRole("button", { name: "Open in new window" });
    await waitFor(() => expect(button).not.toBeDisabled());
    const input = screen.getByPlaceholderText("Type a message...");
    fireEvent.change(input, { target: { value: "Plan a day in Sintra" } });
    fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    // The fake gateway starts the run and never ends it.
    await waitFor(() => expect(frames("chat.send")).toHaveLength(1));
    await waitFor(() => expect(screen.getByRole("button", { name: "Open in new window" })).toBeDisabled());
  });

  it("is not offered without a desktop to open the window", async () => {
    window.localStorage.setItem(STORE_KEY, STORED);
    render(<ChatPopup isOpen onClose={() => {}} />);
    await screen.findByText(TAB_TEXT);
    expect(screen.queryByRole("button", { name: "Open in new window" })).toBeNull();
  });

  it("a tab's window is bound to its session alone, and never touches the main chat's strip or the box's record", async () => {
    window.localStorage.setItem(STORE_KEY, JSON.stringify({ ...JSON.parse(STORED), active: null }));
    const before = window.localStorage.getItem(STORE_KEY);
    render(<ChatPopup isOpen onClose={() => {}} windowSession={TAB} windowTitle="Lisbon trip" />);
    const popup = await screen.findByTestId("chat-popup");
    await screen.findByText(TAB_TEXT);
    await settle();

    // Its own conversation, and only that: read, subscribed, shown.
    expect(screen.queryByText(MAIN_TEXT)).toBeNull();
    expect(frames("sessions.messages.subscribe").map((f) => params(f).key)).toEqual([TAB]);
    expect(tabsIn(popup).map((el) => [el.getAttribute("data-session-key"), el.textContent])).toEqual([[TAB, "Lisbon trip"]]);
    // A window of one tab: no new tab, no dock, no window of its own, no closing the tab (which deletes it).
    expect(screen.queryByRole("button", { name: "New chat" })).toBeNull();
    expect(screen.queryByTitle("Dock to right")).toBeNull();
    expect(screen.queryByRole("button", { name: "Open in new window" })).toBeNull();
    expect(screen.queryByTestId("chat-tab-close")).toBeNull();

    // A turn typed here goes to its session…
    const input = screen.getByPlaceholderText("Type a message...");
    fireEvent.change(input, { target: { value: "Add a day in Sintra" } });
    fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    await waitFor(() => expect(frames("chat.send")).toHaveLength(1));
    expect(params(frames("chat.send")[0]).sessionKey).toBe(TAB);
    await settle();
    // …and the strip, its stored copy and the record stay the main chat's.
    expect(tabsRouteCalls()).toEqual([]);
    expect(window.localStorage.getItem(STORE_KEY)).toBe(before);
  });

  it("a tab's window closes itself once the box no longer lists its tab: closed on another device with the main chat closed", async () => {
    const listed = { tabs: [{ key: TAB, label: "Lisbon trip", createdAt: 1, autoLabel: false }] };
    tabsAnswer = listed;
    const onClose = vi.fn();
    render(<ChatPopup isOpen onClose={onClose} windowSession={TAB} windowTitle="Lisbon trip" />);
    await screen.findByText(TAB_TEXT);

    // Still listed, or a box that cannot say: the window stays.
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    await settle();
    tabsAnswer = {};
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    await settle();
    expect(tabsRouteCalls().map((c) => c.method)).toEqual(["GET", "GET"]);
    expect(onClose).not.toHaveBeenCalled();

    // Closed elsewhere: the box's list no longer has it.
    tabsAnswer = { tabs: [] };
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it("a window the box has not listed its tab to yet is not closed by an answer without it", async () => {
    tabsAnswer = { tabs: [] };
    const onClose = vi.fn();
    render(<ChatPopup isOpen onClose={onClose} windowSession={TAB} windowTitle="Lisbon trip" />);
    await screen.findByText(TAB_TEXT);
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    await settle();
    expect(tabsRouteCalls().map((c) => c.method)).toEqual(["GET"]);
    expect(onClose).not.toHaveBeenCalled();
  });

  it("an older answer that arrives after a newer one does not close the window", async () => {
    const listed = { tabs: [{ key: TAB, label: "Lisbon trip", createdAt: 1, autoLabel: false }] };
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    // The first question is answered last, and without the tab; the second lists it.
    tabsReplies = [async () => { await held; return { tabs: [] }; }, async () => listed];
    tabsAnswer = listed;
    const onClose = vi.fn();
    render(<ChatPopup isOpen onClose={onClose} windowSession={TAB} windowTitle="Lisbon trip" />);
    await screen.findByText(TAB_TEXT);
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    await settle();
    await act(async () => { release(); });
    await settle();
    expect(tabsRouteCalls()).toHaveLength(2);
    expect(onClose).not.toHaveBeenCalled();
  });

  it("leaves a skill change and the desktop's Create to the main chat: one prompt, one planner", async () => {
    window.localStorage.setItem(STORE_KEY, STORED);
    render(
      <>
        <ChatPopup isOpen onClose={() => {}} />
        <ChatPopup isOpen onClose={() => {}} windowSession={TAB} windowTitle="Lisbon trip" />
      </>,
    );
    await waitFor(() => expect(screen.getAllByText(TAB_TEXT)).toHaveLength(2));
    await waitFor(() => expect(screen.getAllByPlaceholderText("Type a message...").every((el) => !(el as HTMLTextAreaElement).disabled)).toBe(true));

    act(() => { window.dispatchEvent(new CustomEvent(SKILL_CHANGE_EVENT, { detail: { action: "install", name: "Weather" } })); });
    await waitFor(() => expect(frames("chat.send")).toHaveLength(1));
    await settle();
    expect(frames("chat.send")).toHaveLength(1);

    act(() => { window.dispatchEvent(new CustomEvent(NEW_APP_EVENT, { detail: {} })); });
    await waitFor(() => expect(screen.getAllByTestId("chat-new-app")).toHaveLength(1));
    await settle();
    expect(screen.getAllByTestId("chat-new-app")).toHaveLength(1);
  });

  it("leaves the desktop's hand-offs to the main chat: a message or an attachment is acted on once", async () => {
    window.localStorage.setItem(STORE_KEY, STORED);
    render(
      <>
        <ChatPopup isOpen onClose={() => {}} />
        <ChatPopup isOpen onClose={() => {}} windowSession={TAB} windowTitle="Lisbon trip" />
      </>,
    );
    await waitFor(() => expect(screen.getAllByText(TAB_TEXT)).toHaveLength(2));
    await waitFor(() => expect(screen.getAllByPlaceholderText("Type a message...").every((el) => !(el as HTMLTextAreaElement).disabled)).toBe(true));

    act(() => { window.dispatchEvent(new CustomEvent(CHAT_MESSAGE_EVENT, { detail: { text: "Summarise the run" } })); });
    await waitFor(() => expect(frames("chat.send")).toHaveLength(1));
    await settle();
    expect(frames("chat.send")).toHaveLength(1);

    act(() => {
      window.dispatchEvent(new CustomEvent(CHAT_ATTACH_EVENT, { detail: { name: "plan.txt", path: "/tmp/plan.txt", type: "text/plain" } }));
    });
    await settle();
    const [main, tabWindow] = screen.getAllByTestId("chat-popup");
    // Attached, or refused in words: either way the main chat took it, and only it.
    const took = (root: HTMLElement) => within(root).queryByTestId("chat-attachments") ?? within(root).queryByTestId("chat-attachment-error");
    expect(took(main)).not.toBeNull();
    expect(took(tabWindow)).toBeNull();

    // Both on the page with the tab on both strips: no element id is drawn twice,
    // and each transcript names the tab of its own chat.
    const ids = [...document.querySelectorAll("[data-testid='chat-popup'] [id]")].map((el) => el.id);
    expect(ids.length).toBeGreaterThan(0);
    expect(new Set(ids).size).toBe(ids.length);
    for (const popup of [main, tabWindow]) {
      const panel = within(popup).getByTestId("chat-transcript");
      expect(popup.querySelector(`#${CSS.escape(panel.getAttribute("aria-labelledby")!)}`)).not.toBeNull();
    }
  });

  it("a tab's window offers no new chat on the long-chat card: it holds its one session", () => {
    render(<LocalAiLongChatOffer kind="fit" onShorten={() => {}} onDismiss={() => {}} />);
    expect(screen.queryByTestId("chat-local-ai-long-chat-new")).toBeNull();
  });

  it("Escape closes the chat it was pressed in: a tab's window, or the main chat — never both", async () => {
    window.localStorage.setItem(STORE_KEY, STORED);
    const closeMain = vi.fn();
    const closeWindow = vi.fn();
    render(
      <>
        <ChatPopup isOpen onClose={closeMain} />
        <ChatPopup isOpen onClose={closeWindow} windowSession={TAB} windowTitle="Lisbon trip" />
      </>,
    );
    await waitFor(() => expect(screen.getAllByText(TAB_TEXT)).toHaveLength(2));
    const [, tabWindow] = screen.getAllByTestId("chat-popup");

    fireEvent.keyDown(within(tabWindow).getByPlaceholderText("Type a message..."), { key: "Escape" });
    expect(closeWindow).toHaveBeenCalledTimes(1);
    expect(closeMain).not.toHaveBeenCalled();

    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(closeMain).toHaveBeenCalledTimes(1);
    expect(closeWindow).toHaveBeenCalledTimes(1);
  });

  it("marks every chat window as one the Screenshot app can pick (screenshot-chat-window-pick.test.tsx)", async () => {
    window.localStorage.setItem(STORE_KEY, STORED);
    render(
      <>
        <ChatPopup isOpen onClose={() => {}} />
        <ChatPopup isOpen onClose={() => {}} windowSession={TAB} windowTitle="Lisbon trip" />
      </>,
    );
    await waitFor(() => expect(screen.getAllByText(TAB_TEXT)).toHaveLength(2));
    for (const popup of screen.getAllByTestId("chat-popup")) expect(popup).toHaveAttribute("data-chat-window");
  });
});
