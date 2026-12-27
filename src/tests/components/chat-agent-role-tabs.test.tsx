import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@/tests/helpers/test-utils";
import { useState, type ComponentProps, type ReactNode } from "react";
import ChatPopup from "@/components/ChatPopup";
import { AGENT_ROLES_CHANGED_EVENT } from "@/components/AgentRolesSection";
import { resetHarnessCache } from "@/lib/client-harness";
import { OPEN_AGENT_ROLE_CHAT_EVENT, type OpenAgentRoleChatDetail } from "@/lib/agent-roles";
import { installHermesBox, mountHermesChat, type HermesBox } from "@/tests/helpers/hermes-chat-box";
import { translations } from "@/lib/translations";
import type { CallEngine } from "@/lib/call/engine";
import type { SimpleCallOptions } from "@/lib/call/engine-simple";
import { FakeMic } from "@/tests/helpers/fake-call";
import { _resetTrialClawaiForTest } from "@/lib/trial-client";
import { _resetSessionUserForTest } from "@/lib/use-session-user";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

/** The call's engine without its own microphone and voice: a test says the words itself. */
let sayInCall: SimpleCallOptions["sendTurn"];
vi.mock("@/lib/call/engine-simple", () => ({
  createSimpleCallEngine: (options: SimpleCallOptions): CallEngine => {
    sayInCall = options.sendTurn;
    return { id: "simple", fullDuplex: false, start: async () => {}, setMuted() {}, interrupt() {}, outputLevel: () => 0, stop: async () => {} };
  },
}));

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
 * Chatting with an installed agent role (TASK-3711).
 *
 * The store's "Chat with <role>" fires OPEN_AGENT_ROLE_CHAT_EVENT; the chat
 * opens (page.tsx) and the popup opens a tab bound to that role's agent, named
 * after the role, with its first task in the composer and nothing sent.
 *
 *  - OpenClaw: the tab's key names the role's agent —
 *    `agent:clawbox-role-<id>:clawbox-<tab>` — which is how the gateway routes it;
 *  - Hermes: the key is the usual `desktop-<tab>` and the tab carries the agent,
 *    which every turn sends in the /setup-api/hermes/chat body;
 *  - a role tab whose role has since been uninstalled says so and sends nothing.
 */

const ROLE: OpenAgentRoleChatDetail = {
  agentId: "clawbox-role-research",
  roleId: "research",
  name: "Research",
  firstTask: "Find three recent reviews of the Jetson Orin Nano and sum them up.",
};
const listing = (installed: boolean) => ({
  runtime: "openclaw",
  roles: [{
    id: ROLE.roleId,
    version: 1,
    name: ROLE.name,
    tagline: "Finds and sums up what you need to know.",
    description: "Searches, reads and reports back with sources.",
    icon: "travel_explore",
    persona: { name: "Rhea", instructions: "You are Rhea." },
    skills: [],
    connections: [],
    firstTask: ROLE.firstTask,
    agentId: ROLE.agentId,
    installed,
    ...(installed ? { install: roleInstall } : {}),
    ...(roleRemoving ? { removing: true } : {}),
    needs: { skills: [], connections: [] },
  }],
});

/** Whether the box lists the role as installed right now. */
let roleInstalled = true;
/** Whether the box says that role's removal was cut short. */
let roleRemoving = false;
/** The identity of the install the box lists (src/lib/agent-roles.ts `install`). */
let roleInstall = 1_700_000_000_000;
/** Bodies POSTed to /setup-api/chat/tabs, so what the box is told about a tab can be read. */
let tabPosts: Array<{ upsert?: Array<Record<string, unknown>> }> = [];
/** While true /setup-api/chat/tabs answers 503: the strip comes from the browser's cache alone. */
let tabsDown = false;

const tabs = () => screen.getAllByTestId("chat-tab");
const activeTab = () => tabs().find((el) => el.getAttribute("aria-selected") === "true");
const openRole = () => act(async () => {
  window.dispatchEvent(new CustomEvent(OPEN_AGENT_ROLE_CHAT_EVENT, { detail: ROLE, cancelable: true }));
});

async function settle(ms = 30) {
  await act(async () => { await new Promise((r) => setTimeout(r, ms)); });
}

// ── OpenClaw: one gateway ──
const MAIN = "agent:main:main";
const ROLE_TAB_KEY = /^agent:clawbox-role-research:clawbox-[a-z0-9]{12}$/;
const sent: Array<Record<string, unknown>> = [];
const sockets: FakeGatewayWs[] = [];
/** While true a turn on the gateway starts and does not end. */
let turnsHang = false;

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
        this.respond(id, { messages: [] });
        return;
      case "chat.send": {
        const key = String(params.sessionKey);
        this.respond(id, { runId: params.idempotencyKey, status: "started" });
        if (turnsHang) return;
        setTimeout(() => this.emit({
          type: "event",
          event: "chat",
          payload: { sessionKey: key, runId: params.idempotencyKey, state: "final", message: { role: "assistant", content: [{ type: "text", text: "Here are three." }], timestamp: 700 } },
        }), 5);
        return;
      }
      default:
        this.respond(id, {});
    }
  }

  close() {}
  addEventListener() {}
  removeEventListener() {}

  private respond(id: string, payload: unknown) {
    setTimeout(() => this.emit({ type: "res", id, ok: true, payload }), 0);
  }

  emit(data: unknown) {
    this.onmessage?.({ data: JSON.stringify(data) } as MessageEvent);
  }
}

function installGateway() {
  vi.stubGlobal("WebSocket", FakeGatewayWs as unknown as typeof WebSocket);
  vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    if (url === "/setup-api/agent-roles") return { ok: true, json: async () => listing(roleInstalled) };
    if (url.includes("/setup-api/chat/tabs")) {
      tabPosts.push(JSON.parse(String(init?.body ?? "{}")));
      return { ok: true, json: async () => ({ tabs: tabPosts[tabPosts.length - 1].upsert ?? [] }) };
    }
    if (url.includes("/setup-api/gateway/ws-config")) return { ok: true, json: async () => ({ token: "t", wsUrl: "ws://localhost/gw" }) };
    if (url.includes("/setup-api/harness/active")) return { ok: true, json: async () => ({ active: "openclaw", edition: "openclaw" }) };
    if (url.includes("/setup-api/chat/model")) return { ok: true, json: async () => ({ options: [], activeOptionId: "" }) };
    if (url.includes("/setup-api/chat/spoken-history")) return { ok: true, json: async () => ({ items: [] }) };
    return { ok: true, json: async () => ({}) };
  }));
}

beforeEach(() => {
  resetHarnessCache();
  window.localStorage.clear();
  Element.prototype.scrollIntoView = vi.fn();
  turnsHang = false;
  roleInstalled = true;
  roleRemoving = false;
  roleInstall = 1_700_000_000_000;
  tabPosts = [];
  tabsDown = false;
  sent.length = 0;
  sockets.length = 0;
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  resetHarnessCache();
});

describe("a role chat on OpenClaw", () => {
  async function mountGatewayChat(onClose: () => void = () => {}) {
    installGateway();
    render(<ChatPopup isOpen onClose={onClose} />);
    await waitFor(() => expect(sockets.length).toBeGreaterThan(0));
    await waitFor(() => expect(sent.some((f) => f.method === "chat.history")).toBe(true));
    await settle();
  }

  it("opens a tab keyed to the role's agent, named after the role, with the first task unsent", async () => {
    await mountGatewayChat();
    await openRole();
    await waitFor(() => expect(tabs()).toHaveLength(2));
    const tab = activeTab()!;
    expect(tab.getAttribute("data-session-key")).toMatch(ROLE_TAB_KEY);
    expect(tab.textContent).toBe("Research");
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;
    await waitFor(() => expect(textarea.value).toBe(ROLE.firstTask));
    await settle(80);
    expect(sent.some((f) => f.method === "chat.send")).toBe(false);
    // The box's strip learns of it under the same key.
    await waitFor(() => expect(tabPosts.some((p) => p.upsert?.some((t) => ROLE_TAB_KEY.test(String(t.key)) && t.label === "Research"))).toBe(true));

    // Send goes to the role's agent, on the tab's own key.
    fireEvent.keyDown(textarea, { key: "Enter", shiftKey: false });
    await waitFor(() => expect(sent.filter((f) => f.method === "chat.send")).toHaveLength(1));
    const send = sent.find((f) => f.method === "chat.send")!;
    expect((send.params as Record<string, unknown>).sessionKey).toBe(tab.getAttribute("data-session-key"));
    expect((send.params as Record<string, unknown>).message).toBe(ROLE.firstTask);
  });

  it("asked for before the chat has connected, opens the tab once it has", async () => {
    installGateway();
    render(<ChatPopup isOpen onClose={() => {}} />);
    await openRole();
    await waitFor(() => expect(tabs()).toHaveLength(2));
    expect(activeTab()!.getAttribute("data-session-key")).toMatch(ROLE_TAB_KEY);
  });

  it("a second ask shows the tab already open with that role instead of a new one", async () => {
    await mountGatewayChat();
    await openRole();
    await waitFor(() => expect(tabs()).toHaveLength(2));
    const key = activeTab()!.getAttribute("data-session-key");
    fireEvent.click(tabs()[0]);
    await waitFor(() => expect(activeTab()).toBe(tabs()[0]));
    await openRole();
    await waitFor(() => expect(activeTab()!.getAttribute("data-session-key")).toBe(key));
    expect(tabs()).toHaveLength(2);
  });

  it("the New chat button offers a chat with each installed role", async () => {
    await mountGatewayChat();
    const toggle = await screen.findByTestId("chat-new-tab-roles");
    await waitFor(() => expect(toggle).not.toBeDisabled());
    fireEvent.click(toggle);
    const item = await screen.findByTestId("chat-role-research");
    expect(item).toHaveTextContent("Chat with Research");
    fireEvent.click(item);
    await waitFor(() => expect(tabs()).toHaveLength(2));
    expect(activeTab()!.getAttribute("data-session-key")).toMatch(ROLE_TAB_KEY);
    expect(screen.queryByTestId("chat-role-menu")).toBeNull();
    // The plain + still opens a plain tab under the owner's agent.
    fireEvent.click(screen.getByTestId("chat-new-tab"));
    await waitFor(() => expect(tabs()).toHaveLength(3));
    expect(activeTab()!.getAttribute("data-session-key")).toMatch(/^agent:main:clawbox-[a-z0-9]{12}$/);
  });

  it("the role menu is never taller than the room the popup leaves under its button (TASK-3935)", async () => {
    installGateway();
    render(<ChatPopup isOpen onClose={() => {}} />);
    await waitFor(() => expect(screen.getByTestId("chat-new-tab-roles")).not.toBeDisabled());
    const at = (el: Element, top: number, bottom: number) => {
      vi.spyOn(el, "getBoundingClientRect").mockReturnValue({ top, bottom, height: bottom - top, left: 0, right: 300, width: 300, x: 0, y: top, toJSON: () => ({}) });
    };
    const toggle = screen.getByTestId("chat-new-tab-roles");
    at(toggle.parentElement!, 110, 134);
    // The smallest popup: 250 px.
    at(screen.getByTestId("chat-popup"), 100, 350);
    fireEvent.click(toggle);
    expect(parseInt((await screen.findByTestId("chat-role-menu")).style.maxHeight, 10)).toBeLessThanOrEqual(350 - 134 - 6);
    fireEvent.click(toggle);
    // One with room to spare keeps the menu's own limit.
    at(screen.getByTestId("chat-popup"), 100, 900);
    fireEvent.click(toggle);
    expect((await screen.findByTestId("chat-role-menu")).style.maxHeight).toBe("320px");
  });

  it("the role menu is a disclosure, and Escape closes it without closing the chat", async () => {
    const onClose = vi.fn();
    await mountGatewayChat(onClose);
    const toggle = await screen.findByTestId("chat-new-tab-roles");
    await waitFor(() => expect(toggle).not.toBeDisabled());
    fireEvent.click(toggle);
    await screen.findByTestId("chat-role-research");
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(toggle).not.toHaveAttribute("aria-haspopup");
    expect(screen.queryByRole("menu")).toBeNull();
    expect(screen.queryAllByRole("menuitem")).toHaveLength(0);
    fireEvent.keyDown(toggle, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("chat-role-menu")).toBeNull());
    expect(document.activeElement).toBe(toggle);
    // Nor does the chat take the focus from it when it focuses its message box, shortly after it opened.
    await settle(150);
    expect(document.activeElement).toBe(toggle);
    expect(onClose).not.toHaveBeenCalled();
    // With the menu closed, Escape is the chat's again.
    fireEvent.keyDown(toggle, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("Escape is the chat's again when the last role left while its menu was open", async () => {
    const onClose = vi.fn();
    await mountGatewayChat(onClose);
    const toggle = await screen.findByTestId("chat-new-tab-roles");
    await waitFor(() => expect(toggle).not.toBeDisabled());
    fireEvent.click(toggle);
    await screen.findByTestId("chat-role-research");
    await settle(50);
    roleInstalled = false;
    await act(async () => { window.dispatchEvent(new CustomEvent(AGENT_ROLES_CHANGED_EVENT)); });
    await waitFor(() => expect(screen.queryByTestId("chat-new-tab-roles")).toBeNull());
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("with the role menu open, Escape in a pinned chat window is that window's", async () => {
    const onClose = vi.fn();
    const pinnedClose = vi.fn();
    await mountGatewayChat(onClose);
    const main = screen.getByTestId("chat-popup");
    const { container } = render(<ChatPopup isOpen onClose={pinnedClose} windowSession="agent:main:clawbox-abcdefabcdef" />);
    const pinnedWindow = container.querySelector<HTMLElement>('[data-testid="chat-popup"]')!;
    const pinnedComposer = await within(pinnedWindow).findByRole("textbox");
    await settle(50);
    const toggle = await within(main).findByTestId("chat-new-tab-roles");
    await waitFor(() => expect(toggle).not.toBeDisabled());
    fireEvent.click(toggle);
    await within(main).findByTestId("chat-role-research");

    fireEvent.keyDown(pinnedComposer, { key: "Escape" });
    expect(pinnedClose).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
    expect(within(main).getByTestId("chat-role-menu")).toBeInTheDocument();
    // Pressed in the main chat, it still closes the menu and only the menu.
    fireEvent.keyDown(toggle, { key: "Escape" });
    await waitFor(() => expect(within(main).queryByTestId("chat-role-menu")).toBeNull());
    expect(onClose).not.toHaveBeenCalled();
  });

  it("keeps the newest answer when an older read of the roles arrives after it", async () => {
    await mountGatewayChat();
    await screen.findByTestId("chat-new-tab-roles");
    const base = globalThis.fetch;
    const held: Array<(installed: boolean) => void> = [];
    vi.stubGlobal("fetch", vi.fn((input: unknown, init?: RequestInit) => (
      String(input) === "/setup-api/agent-roles"
        ? new Promise((resolve) => { held.push((installed) => resolve({ ok: true, json: async () => listing(installed) })); })
        : base(input as RequestInfo, init)
    )));
    await act(async () => { window.dispatchEvent(new CustomEvent(AGENT_ROLES_CHANGED_EVENT)); });
    await act(async () => { window.dispatchEvent(new CustomEvent(AGENT_ROLES_CHANGED_EVENT)); });
    expect(held).toHaveLength(2);
    // The newer read says installed; the older one, answering last, said not.
    await act(async () => { held[1](true); });
    await act(async () => { held[0](false); });
    await settle(30);
    expect(screen.getByTestId("chat-new-tab-roles")).toBeInTheDocument();
  });

  it("offers no role menu when no role is installed", async () => {
    roleInstalled = false;
    await mountGatewayChat();
    await settle(50);
    expect(screen.queryByTestId("chat-new-tab-roles")).toBeNull();
  });

  it("a role tab whose role was uninstalled says so and sends nothing", async () => {
    await mountGatewayChat();
    await openRole();
    await waitFor(() => expect(tabs()).toHaveLength(2));
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;
    await waitFor(() => expect(textarea.value).toBe(ROLE.firstTask));

    roleInstalled = false;
    await act(async () => { window.dispatchEvent(new CustomEvent(AGENT_ROLES_CHANGED_EVENT)); });
    expect(await screen.findByTestId("chat-role-gone")).toHaveTextContent("Research is no longer installed on this ClawBox");
    expect(screen.getByTestId("chat-send")).toBeDisabled();
    fireEvent.keyDown(textarea, { key: "Enter", shiftKey: false });
    await settle(80);
    expect(sent.some((f) => f.method === "chat.send")).toBe(false);
    // The words stay where they were.
    expect(textarea.value).toBe(ROLE.firstTask);
    // Main is unaffected.
    fireEvent.click(tabs()[0]);
    await waitFor(() => expect(screen.queryByTestId("chat-role-gone")).toBeNull());
  });

  it("a role tab whose role is gone offers no suggested replies until it is back", async () => {
    let suggest: (event: { sessionKey: string; suggestions: unknown }) => void = () => {};
    const source = { subscribe: (listener: typeof suggest) => { suggest = listener; return () => {}; } };
    installGateway();
    render(<ChatPopup isOpen onClose={() => {}} replySuggestions={source} />);
    await waitFor(() => expect(sent.some((f) => f.method === "chat.history")).toBe(true));
    await settle();
    await openRole();
    await waitFor(() => expect(tabs()).toHaveLength(2));
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;
    await waitFor(() => expect(textarea.value).toBe(ROLE.firstTask));
    fireEvent.keyDown(textarea, { key: "Enter", shiftKey: false });
    await screen.findByText("Here are three.");
    await settle(80);
    const { sessionKey } = sent.find((f) => f.method === "chat.send")?.params as Record<string, string>;
    act(() => suggest({ sessionKey, suggestions: [{ label: "More", send: "Find three more." }] }));
    expect(screen.getAllByTestId("chat-reply-send")).toHaveLength(1);

    roleInstalled = false;
    await act(async () => { window.dispatchEvent(new CustomEvent(AGENT_ROLES_CHANGED_EVENT)); });
    await screen.findByTestId("chat-role-gone");
    expect(screen.queryByTestId("chat-reply-send")).toBeNull();
    roleInstalled = true;
    await act(async () => { window.dispatchEvent(new CustomEvent(AGENT_ROLES_CHANGED_EVENT)); });
    expect(await screen.findByTestId("chat-reply-send")).toBeInTheDocument();
  });

  // TASK-3977: a waiting message takes an open question back, but only where it can then be sent.
  it("a question in a tab whose role is gone is not taken back for a message that cannot go", async () => {
    turnsHang = true;
    await mountGatewayChat();
    await openRole();
    await waitFor(() => expect(tabs()).toHaveLength(2));
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;
    await waitFor(() => expect(textarea.value).toBe(ROLE.firstTask));
    fireEvent.keyDown(textarea, { key: "Enter", shiftKey: false });
    await waitFor(() => expect(sent.filter((f) => f.method === "chat.send")).toHaveLength(1));
    fireEvent.change(textarea, { target: { value: "and this" } });
    fireEvent.keyDown(textarea, { key: "Enter", shiftKey: false });
    await screen.findByTestId("chat-queued-send");
    roleInstalled = false;
    await act(async () => { window.dispatchEvent(new CustomEvent(AGENT_ROLES_CHANGED_EVENT)); });
    await screen.findByTestId("chat-role-gone");

    const { sessionKey, idempotencyKey } = sent.find((f) => f.method === "chat.send")?.params as Record<string, string>;
    act(() => sockets[sockets.length - 1].emit({
      type: "event",
      event: "question.requested",
      payload: {
        id: "ask_1", sessionKey, runId: idempotencyKey, status: "pending", createdAtMs: Date.now(), expiresAtMs: Date.now() + 900_000,
        questions: [{ questionId: "q", header: "Topic", question: "Which topic?", options: [{ label: "A" }, { label: "B" }] }],
      },
    }));
    await screen.findByTestId("chat-ask-user");
    await settle(80);
    expect(sent.some((f) => f.method === "question.resolve")).toBe(false);
    expect(screen.getAllByTestId("chat-queued-send")).toHaveLength(1);
  });
});

describe("a role chat on Hermes", () => {
  let box: HermesBox;

  function installRoles() {
    box = installHermesBox();
    const base = globalThis.fetch;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/setup-api/agent-roles") return { ok: true, json: async () => ({ ...listing(roleInstalled), runtime: "hermes" }) };
      if (url.includes("/setup-api/chat/tabs")) {
        if (tabsDown) return { ok: false, status: 503, json: async () => ({ error: "down" }) };
        tabPosts.push(JSON.parse(String(init?.body ?? "{}")));
        return { ok: true, json: async () => ({ tabs: tabPosts[tabPosts.length - 1].upsert ?? [] }) };
      }
      return base(input, init);
    }));
  }

  it("opens a desktop tab that carries the role's agent, and every turn in it sends that agent", async () => {
    installRoles();
    await mountHermesChat(box);
    await openRole();
    await waitFor(() => expect(tabs()).toHaveLength(2));
    const tab = activeTab()!;
    const key = tab.getAttribute("data-session-key")!;
    expect(key).toMatch(/^desktop-[a-z0-9]{12}$/);
    expect(tab.textContent).toBe("Research");
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;
    await waitFor(() => expect(textarea.value).toBe(ROLE.firstTask));
    await settle(80);
    expect(box.chatPosts).toHaveLength(0);
    // The box keeps the tab with its agent, for every device.
    await waitFor(() => expect(tabPosts.some((p) => p.upsert?.some((t) => t.key === key && t.agent === ROLE.agentId))).toBe(true));

    fireEvent.keyDown(textarea, { key: "Enter", shiftKey: false });
    await waitFor(() => expect(box.chatPosts).toHaveLength(1));
    // …and names the install the page read from the box's list (what a typed reset and a Stop are held to).
    expect(box.chatPosts[0]).toMatchObject({ message: ROLE.firstTask, sessionKey: key, agent: ROLE.agentId, install: roleInstall });
    await screen.findAllByText("hello back");

    // The main conversation sends no agent.
    fireEvent.click(tabs()[0]);
    await waitFor(() => expect(activeTab()).toBe(tabs()[0]));
    await waitFor(() => expect(textarea).not.toBeDisabled());
    fireEvent.change(textarea, { target: { value: "and you?" } });
    fireEvent.keyDown(textarea, { key: "Enter", shiftKey: false });
    await waitFor(() => expect(box.chatPosts).toHaveLength(2));
    expect(box.chatPosts[1]).not.toHaveProperty("agent");
    expect(box.chatPosts[1]).not.toHaveProperty("install");
    expect(box.chatPosts[1].sessionKey).toBe("desktop");
  });

  it.each(["the change event", "the role menu"])("keeps the install its tab was opened on when %s reads a newer one, until the role's chat is asked for again", async (by) => {
    installRoles();
    await mountHermesChat(box);
    await openRole();
    await waitFor(() => expect(tabs()).toHaveLength(2));
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;
    await waitFor(() => expect(textarea.value).toBe(ROLE.firstTask));
    fireEvent.keyDown(textarea, { key: "Enter", shiftKey: false });
    await waitFor(() => expect(box.chatPosts).toHaveLength(1));
    expect(box.chatPosts[0].install).toBe(1_700_000_000_000);
    await screen.findAllByText("hello back");

    // The role is removed and installed again, and the page reads the list again.
    roleInstall = 1_700_000_900_000;
    if (by === "the role menu") {
      const toggle = screen.getByTestId("chat-new-tab-roles");
      fireEvent.click(toggle);
      await settle(50);
      fireEvent.click(toggle);
    } else {
      await act(async () => { window.dispatchEvent(new CustomEvent(AGENT_ROLES_CHANGED_EVENT)); });
    }
    await settle(50);
    fireEvent.change(textarea, { target: { value: "/reset" } });
    fireEvent.keyDown(textarea, { key: "Enter", shiftKey: false });
    await waitFor(() => expect(box.chatPosts).toHaveLength(2));
    expect(box.chatPosts[1]).toMatchObject({ message: "/reset", agent: ROLE.agentId, install: 1_700_000_000_000 });

    // "Chat with" shows the same tab, now as the chat of the install that is there.
    await openRole();
    await settle(50);
    expect(tabs()).toHaveLength(2);
    fireEvent.change(textarea, { target: { value: "/reset" } });
    fireEvent.keyDown(textarea, { key: "Enter", shiftKey: false });
    await waitFor(() => expect(box.chatPosts).toHaveLength(3));
    expect(box.chatPosts[2]).toMatchObject({ message: "/reset", agent: ROLE.agentId, install: 1_700_000_900_000 });
  });

  it("binds a tab asked for again to what that ask read, although another read began before it was answered", async () => {
    installRoles();
    await mountHermesChat(box);
    await openRole();
    await waitFor(() => expect(tabs()).toHaveLength(2));
    await settle(50);
    const base = globalThis.fetch;
    const reads: Array<() => void> = [];
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => (
      String(input) === "/setup-api/agent-roles"
        ? new Promise((resolve) => { reads.push(() => resolve({ ok: true, json: async () => ({ ...listing(true), runtime: "hermes" }) })); })
        : base(input, init)
    )));
    // Installed again on another device; this page has not read the list since.
    roleInstall = 1_700_000_900_000;
    await openRole();
    await act(async () => { window.dispatchEvent(new CustomEvent(AGENT_ROLES_CHANGED_EVENT)); });
    expect(reads).toHaveLength(2);
    await act(async () => { reads[0](); });
    await act(async () => { reads[1](); });
    await settle(50);
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "/reset" } });
    fireEvent.keyDown(textarea, { key: "Enter", shiftKey: false });
    await waitFor(() => expect(box.chatPosts).toHaveLength(1));
    expect(box.chatPosts[0]).toMatchObject({ message: "/reset", install: 1_700_000_900_000 });
  });

  it.each([
    ["a reset", "answers", 1_700_000_000_000],
    ["a close", "answers", 1_700_000_000_000],
    ["a close", "fails", null],
  ])("%s while the read a reopened chat was asked for with is out waits for it, and names only what it says when it %s", async (act_, _ends, answered) => {
    installRoles();
    await mountHermesChat(box);
    await openRole();
    await waitFor(() => expect(tabs()).toHaveLength(2));
    await settle(50);
    const base = globalThis.fetch;
    const reads: Array<(install: number | null) => void> = [];
    const stops: string[] = [];
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === "DELETE" && url.startsWith("/setup-api/hermes/chat?")) stops.push(url);
      if (url !== "/setup-api/agent-roles") return base(input, init);
      return new Promise((resolve) => {
        reads.push((install) => {
          roleInstall = install ?? roleInstall;
          const body = { ...listing(true), runtime: "hermes" };
          resolve({ ok: install !== null, status: install === null ? 503 : 200, json: async () => body });
        });
      });
    }));
    await openRole();
    // The role is installed again, and an ordinary refresh that began later answers first.
    await act(async () => { window.dispatchEvent(new CustomEvent(AGENT_ROLES_CHANGED_EVENT)); });
    await act(async () => { reads[1](1_700_000_900_000); });
    await settle(50);
    if (act_ === "a close") {
      fireEvent.click(within(activeTab()!.parentElement!).getByTestId("chat-tab-close"));
    } else {
      const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;
      fireEvent.change(textarea, { target: { value: "/reset" } });
      fireEvent.keyDown(textarea, { key: "Enter", shiftKey: false });
    }
    await settle(50);
    expect(stops).toEqual([]);
    expect(box.chatPosts).toEqual([]);
    await act(async () => { reads[0](answered); });
    if (act_ === "a close") {
      await waitFor(() => expect(stops).toHaveLength(1));
      expect(new URL(stops[0], "http://box").searchParams.get("install")).toBe(answered === null ? null : String(answered));
    } else {
      await waitFor(() => expect(box.chatPosts).toHaveLength(1));
      expect(box.chatPosts[0]).toMatchObject({ message: "/reset", install: answered });
    }
  });

  it.each(["failed", "said the role is not installed"])("a close after the read of a reopened chat %s names no install another read answered with, until it is asked for again", async (ended) => {
    installRoles();
    await mountHermesChat(box);
    await openRole();
    await waitFor(() => expect(tabs()).toHaveLength(2));
    await settle(50);
    const base = globalThis.fetch;
    const reads: Array<(answer: object | null) => void> = [];
    const named: Array<[string, string | null]> = [];
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === "DELETE" && url.includes("agent=")) named.push([url.split("?")[0], new URL(url, "http://box").searchParams.get("install")]);
      if (url !== "/setup-api/agent-roles") return base(input, init);
      return new Promise((resolve) => { reads.push((answer) => resolve({ ok: answer !== null, status: answer ? 200 : 503, json: async () => answer })); });
    }));
    const list = (installed: boolean) => ({ ...structuredClone(listing(installed)), runtime: "hermes" });
    await openRole();
    await act(async () => { reads[0](ended === "failed" ? null : list(false)); });
    // Installed again, and an ordinary refresh reads the new install.
    roleInstall = 1_700_000_900_000;
    await act(async () => { window.dispatchEvent(new CustomEvent(AGENT_ROLES_CHANGED_EVENT)); });
    await act(async () => { reads[1](list(true)); });
    await settle(50);
    const close = () => fireEvent.click(within(activeTab()!.parentElement!).getByTestId("chat-tab-close"));
    close();
    await waitFor(() => expect(named).toEqual([["/setup-api/hermes/chat", null], ["/setup-api/chat/history", null]]));

    // Asked for again, and answered: that tab is the new install's chat.
    named.length = 0;
    await openRole();
    await waitFor(() => expect(tabs()).toHaveLength(2));
    await act(async () => { reads[2](list(true)); });
    await settle(50);
    close();
    await waitFor(() => expect(named).toEqual([["/setup-api/hermes/chat", "1700000900000"], ["/setup-api/chat/history", "1700000900000"]]));
  });

  it("offers no chat with a role that is still being removed, and does not call its open tab's role gone", async () => {
    installRoles();
    await mountHermesChat(box);
    await openRole();
    await waitFor(() => expect(tabs()).toHaveLength(2));
    await screen.findByTestId("chat-new-tab-roles");
    roleRemoving = true;
    await act(async () => { window.dispatchEvent(new CustomEvent(AGENT_ROLES_CHANGED_EVENT)); });
    await waitFor(() => expect(screen.queryByTestId("chat-new-tab-roles")).toBeNull());
    expect(screen.queryByTestId("chat-role-gone")).toBeNull();
  });

  it.each([
    ["keeps the transcript when the role was installed again since", true],
    ["deletes the transcript otherwise", false],
  ])("closing a role's tab names that tab's agent and install, and %s", async (_what, changed) => {
    installRoles();
    const base = globalThis.fetch;
    const stops: string[] = [];
    const clears: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === "DELETE" && url.startsWith("/setup-api/hermes/chat?")) {
        stops.push(url);
        const payload = changed ? { code: "role_changed", error: "installed again" } : { stopped: 0 };
        return { ok: !changed, status: changed ? 409 : 200, json: async () => payload };
      }
      if (init?.method === "DELETE" && url.startsWith("/setup-api/chat/history?")) {
        clears.push(url);
        // The box's own check: it clears for the install it records, and no other.
        if (changed) return { ok: false, status: 409, json: async () => ({ code: "role_changed" }) };
      }
      return base(input, init);
    }));
    await mountHermesChat(box);
    await openRole();
    await waitFor(() => expect(tabs()).toHaveLength(2));
    await settle(50);
    const key = activeTab()!.getAttribute("data-session-key")!;
    if (changed) {
      roleInstall = 1_700_000_900_000;
      await act(async () => { window.dispatchEvent(new CustomEvent(AGENT_ROLES_CHANGED_EVENT)); });
      await settle(50);
    }
    // The tab on screen: the chat moves to its neighbour before the tab is disposed of.
    fireEvent.click(within(activeTab()!.parentElement!).getByTestId("chat-tab-close"));
    await waitFor(() => expect(stops).toEqual([`/setup-api/hermes/chat?sessionKey=${key}&agent=${ROLE.agentId}&install=1700000000000`]));
    await settle(50);
    expect(tabs()).toHaveLength(1);
    expect(clears).toEqual([`/setup-api/chat/history?sessionKey=${key}&agent=${ROLE.agentId}&install=1700000000000`]);
    expect(box.deletedKeys).toEqual(changed ? [] : [key]);
  });

  it("keeps sending the agent after a reload before the box has answered, and from the tab's own window", async () => {
    installRoles();
    await mountHermesChat(box);
    await openRole();
    await waitFor(() => expect(tabs()).toHaveLength(2));
    const key = activeTab()!.getAttribute("data-session-key")!;
    await settle(50);

    // A reload while the box cannot answer for the strip: the cached copy is all there is.
    cleanup();
    resetHarnessCache();
    tabsDown = true;
    const textarea = await mountHermesChat(box);
    await waitFor(() => expect(activeTab()!.getAttribute("data-session-key")).toBe(key));
    fireEvent.change(textarea, { target: { value: "start with the first one" } });
    fireEvent.keyDown(textarea, { key: "Enter", shiftKey: false });
    await waitFor(() => expect(box.chatPosts).toHaveLength(1));
    expect(box.chatPosts[0]).toMatchObject({ sessionKey: key, agent: ROLE.agentId });

    // The tab moved to a window of its own: it never syncs, and still talks to the role.
    cleanup();
    resetHarnessCache();
    render(<ChatPopup isOpen onClose={() => {}} windowSession={key} />);
    const inWindow = await screen.findByRole("textbox");
    await waitFor(() => expect(inWindow).not.toBeDisabled());
    await settle(50);
    fireEvent.change(inWindow, { target: { value: "and the second" } });
    fireEvent.keyDown(inWindow, { key: "Enter", shiftKey: false });
    await waitFor(() => expect(box.chatPosts).toHaveLength(2));
    expect(box.chatPosts[1]).toMatchObject({ sessionKey: key, agent: ROLE.agentId });
  });

  it("messages queued behind a turn stay on screen when the role goes meanwhile, and are sent once it is back", async () => {
    installRoles();
    const base = globalThis.fetch;
    let answer = () => {};
    const answered = new Promise<void>((resolve) => { answer = resolve; });
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const reply = await base(input, init);
      if (String(input) === "/setup-api/hermes/chat" && box.chatPosts.length === 1) await answered;
      return reply;
    }));
    await mountHermesChat(box);
    await openRole();
    await waitFor(() => expect(tabs()).toHaveLength(2));
    await settle(80);
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;
    for (const words of ["the first", "the second", "the third"]) {
      fireEvent.change(textarea, { target: { value: words } });
      fireEvent.keyDown(textarea, { key: "Enter", shiftKey: false });
      await settle(30);
    }
    expect(box.chatPosts).toHaveLength(1);
    expect(screen.getAllByTestId("chat-queued-send")).toHaveLength(2);

    roleInstalled = false;
    await act(async () => { window.dispatchEvent(new CustomEvent(AGENT_ROLES_CHANGED_EVENT)); });
    await screen.findByTestId("chat-role-gone");
    await act(async () => { answer(); });
    await screen.findAllByText("hello back");
    await settle(80);
    expect(box.chatPosts).toHaveLength(1);
    const queued = screen.getAllByTestId("chat-queued-send");
    expect(queued.map((chip) => chip.textContent)).toEqual([expect.stringContaining("the second"), expect.stringContaining("the third")]);
    // Each can still be called off.
    fireEvent.click(within(queued[0]).getByRole("button"));
    await waitFor(() => expect(screen.getAllByTestId("chat-queued-send")).toHaveLength(1));

    roleInstalled = true;
    await act(async () => { window.dispatchEvent(new CustomEvent(AGENT_ROLES_CHANGED_EVENT)); });
    await waitFor(() => expect(box.chatPosts).toHaveLength(2));
    expect(box.chatPosts[1]).toMatchObject({ message: "the third", agent: ROLE.agentId });
    expect(screen.queryAllByTestId("chat-queued-send")).toHaveLength(0);
  });

  /** The desktop (src/app/page.tsx): the chat, and the window of a tab it handed over. */
  function Desktop() {
    const [tab, setTab] = useState<Parameters<NonNullable<ComponentProps<typeof ChatPopup>["onOpenInWindow"]>> | null>(null);
    return (
      <>
        <ChatPopup isOpen onClose={() => {}} onOpenInWindow={(...handed) => setTab(handed)} />
        {tab && <ChatPopup isOpen onClose={() => {}} windowSession={tab[0]} windowTitle={tab[1]} windowAt={tab[2]} windowInstall={tab[3]} />}
      </>
    );
  }

  it.each([
    ["the install it was opened on", false],
    ["the install the read it was asked for with answers, however late", true],
  ])("a role's tab moved to a window of its own keeps %s, not the one installed since", async (_what, late) => {
    installRoles();
    const base = globalThis.fetch;
    const reads: Array<(install: number) => void> = [];
    let hold = false;
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) !== "/setup-api/agent-roles" || !hold) return base(input, init);
      return new Promise((resolve) => {
        reads.push((install) => {
          roleInstall = install;
          const body = { ...listing(true), runtime: "hermes" };
          resolve({ ok: true, json: async () => body });
        });
      });
    }));
    render(<Desktop />);
    await waitFor(() => expect(box.fetchedUrls.some((u) => u.includes("/setup-api/hermes/models"))).toBe(true));
    await waitFor(() => expect(screen.getByRole("textbox")).not.toBeDisabled());
    await openRole();
    await waitFor(() => expect(tabs()).toHaveLength(2));
    await settle(50);

    hold = late;
    if (late) {
      await openRole();
    } else {
      // The role is removed and installed again, and the page has read that.
      roleInstall = 1_700_000_900_000;
      await act(async () => { window.dispatchEvent(new CustomEvent(AGENT_ROLES_CHANGED_EVENT)); });
      await settle(50);
    }
    fireEvent.click(screen.getByTestId("chat-open-in-window"));
    await waitFor(() => expect(screen.getAllByTestId("chat-popup")).toHaveLength(2));
    // The window's own read answers with the install that is there now, before the one the chat was asked for with.
    if (late) {
      await waitFor(() => expect(reads.length).toBeGreaterThan(1));
      for (const answer of reads.slice(1)) await act(async () => { answer(1_700_000_900_000); });
      await act(async () => { reads[0](1_700_000_000_000); });
    }
    const inWindow = within(screen.getAllByTestId("chat-popup")[1]).getByRole("textbox");
    await waitFor(() => expect(inWindow).not.toBeDisabled());
    await settle(50);
    fireEvent.change(inWindow, { target: { value: "/reset" } });
    fireEvent.keyDown(inWindow, { key: "Enter", shiftKey: false });
    await waitFor(() => expect(box.chatPosts).toHaveLength(1));
    expect(box.chatPosts[0]).toMatchObject({ message: "/reset", agent: ROLE.agentId, install: 1_700_000_000_000 });
  });

  it("a message held while a trial box gets ClawBox AI ready goes to the role it was typed for, not to the tab on screen by then", async () => {
    installRoles();
    _resetSessionUserForTest();
    _resetTrialClawaiForTest();
    let clawai = "starting";
    const base = globalThis.fetch;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/setup-api/users/me") return { ok: true, json: async () => ({ username: "owner", isOwner: true, multiUser: false, orgMode: false, trial: true }) };
      if (url === "/setup-api/trial") return { ok: true, json: async () => ({ trial: true, passwordPending: false, clawai }) };
      return base(input, init);
    }));
    await mountHermesChat(box);
    await openRole();
    await waitFor(() => expect(tabs()).toHaveLength(2));
    await settle(80);
    const key = activeTab()!.getAttribute("data-session-key")!;
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "for the role alone" } });
    fireEvent.keyDown(textarea, { key: "Enter", shiftKey: false });
    await waitFor(() => expect(screen.getAllByText(translations.en["chat.clawaiGettingReady"]).length).toBeGreaterThan(0));
    expect(box.chatPosts).toHaveLength(0);

    // The owner goes back to their main chat while it waits.
    fireEvent.click(tabs()[0]);
    await waitFor(() => expect(activeTab()).toBe(tabs()[0]));
    clawai = "ready";
    await waitFor(() => expect(box.chatPosts).toHaveLength(1), { timeout: 6_000 });
    expect(box.chatPosts[0]).toMatchObject({ message: "for the role alone", sessionKey: key, agent: ROLE.agentId, install: roleInstall });
    _resetSessionUserForTest();
    _resetTrialClawaiForTest();
  });

  it("a role tab whose role was uninstalled says so and sends nothing", async () => {
    installRoles();
    await mountHermesChat(box);
    await openRole();
    await waitFor(() => expect(tabs()).toHaveLength(2));
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;
    await waitFor(() => expect(textarea.value).toBe(ROLE.firstTask));
    roleInstalled = false;
    await act(async () => { window.dispatchEvent(new CustomEvent(AGENT_ROLES_CHANGED_EVENT)); });
    await screen.findByTestId("chat-role-gone");
    fireEvent.keyDown(textarea, { key: "Enter", shiftKey: false });
    await settle(80);
    expect(box.chatPosts).toHaveLength(0);
  });

  describe("with a voice call placed from its tab", () => {
    async function calling() {
      installRoles();
      const base = globalThis.fetch;
      const answers = { tabsLeft: null as unknown[] | null };
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("/setup-api/users/me")) return { ok: true, json: async () => ({ username: "owner", isOwner: true }) };
        if (url.includes("/setup-api/call/readiness")) return { ok: true, json: async () => ({ engine: "simple", reason: null, pending: false, preference: "auto", voice: "cove", available: { "openclaw-live": false, simple: true }, liveSupported: false, assistantName: null }) };
        if (url.includes("/setup-api/chat/tabs") && answers.tabsLeft) return { ok: true, json: async () => ({ tabs: answers.tabsLeft }) };
        return base(input, init);
      }));
      const mic = new FakeMic();
      Object.defineProperty(window, "isSecureContext", { value: true, configurable: true });
      Object.defineProperty(navigator, "mediaDevices", { value: { getUserMedia: async () => mic }, configurable: true });
      vi.stubGlobal("MediaRecorder", class {});
      vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
      await mountHermesChat(box);
      await openRole();
      await waitFor(() => expect(tabs()).toHaveLength(2));
      const key = activeTab()!.getAttribute("data-session-key")!;
      fireEvent.click(await screen.findByTestId("chat-call"));
      await waitFor(() => expect(screen.getByTestId("call-status").textContent).toBe("Listening"));
      const say = (text: string) => act(async () => { await sayInCall({ text, idempotencyKey: "k", sessionKey: key }).catch(() => {}); });
      return { mic, key, say, answers };
    }

    it("goes on, with the role, while the owner looks at another tab", async () => {
      const { mic, key, say } = await calling();
      fireEvent.click(tabs()[0]);
      await waitFor(() => expect(activeTab()).toBe(tabs()[0]));
      await settle(50);
      expect(mic.tracks[0].readyState).toBe("live");
      await say("What have you found?");
      expect(box.chatPosts.at(-1)).toMatchObject({ message: "What have you found?", sessionKey: key, agent: ROLE.agentId });
    });

    it.each(["here", "on another device"])("ends when that tab is closed %s: nothing said later reaches a conversation without its role", async (where) => {
      const { mic, key, answers } = await calling();
      if (where === "here") {
        fireEvent.click(screen.getByTestId("chat-tab-close"));
      } else {
        answers.tabsLeft = [];
        fireEvent.click(tabs()[0]);
      }
      await waitFor(() => expect(tabs().map((tab) => tab.getAttribute("data-session-key"))).not.toContain(key));
      expect(mic.tracks[0].readyState).toBe("ended");
      expect(screen.getByTestId("call-status").textContent).toBe("Call ended");
      expect(box.chatPosts).toHaveLength(0);
    });
  });
});
