/**
 * Clawdle in the chat (TASK-2881): the live canvas card in the chat's coding
 * cards host (src/components/ClawdleChatCard.tsx, CodingChatCards.tsx, its
 * list from src/lib/clawdle/use-clawdle-chat-cards.ts), and the window's two
 * hand-offs out of Clawdle (ClawdleApp.tsx): Ask in chat and Use as app idea.
 *
 * Over a fake EventSource and a stubbed fetch, like clawdle-app.test.tsx: a
 * canvas the agent presented in the chat is a card; its drawing changes as an
 * op frame arrives; Open hands the Clawdle window the canvas id; × puts it
 * away until the agent presents it again; nothing is read or drawn where the
 * coding cards are not; and only a card on screen opens the stream.
 */
import { useLayoutEffect, type ReactNode } from "react";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@/tests/helpers/test-utils";
import { planText } from "@/tests/helpers/plan-field";
import { stubLocation } from "@/tests/helpers/session-switch";
import { translations } from "@/lib/translations";
import { blankDoc, type AppliedOp, type ClawdleObject } from "@/lib/clawdle/model";
import {
  CLAWDLE_CHAT_DISMISSED_KEY,
  CLAWDLE_NUDGE_DEBOUNCE_MS,
  isClawdleTool,
} from "@/lib/clawdle/use-clawdle-chat-cards";
import {
  CHAT_ATTACH_EVENT,
  CHAT_MESSAGE_EVENT,
  NEW_APP_EVENT,
  OPEN_APP_EVENT,
  openNewAppCard,
  type ChatAttachDetail,
  type OpenAppDetail,
} from "@/lib/ui-events";

vi.mock("@/lib/i18n", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/i18n")>();
  return {
    ...actual,
    useT: () => ({
      t: (key: string, vars?: Record<string, string | number>) =>
        (translations.en[key] ?? key).replace(/\{(\w+)\}/g, (_, k: string) => String(vars?.[k] ?? `{${k}}`)),
      locale: "en",
    }),
    I18nProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
  };
});
// The coding poller is not under test: no runs, no teams.
vi.mock("@/lib/use-coding-agent-activity", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/use-coding-agent-activity")>();
  return { ...actual, useCodingAgentActivity: () => ({ runs: [], teams: [], nudge: () => {} }) };
});
vi.mock("@/lib/client-kv", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/client-kv")>()),
  get: () => null,
  set: () => {},
  getJSON: () => null,
  setJSON: () => {},
}));

import ClawdleApp from "@/components/ClawdleApp";
import { CodingChatCards, NewAppCardSlot, useCodingChatCards, useNewAppCard, type CodingChatCardsState } from "@/components/CodingChatCards";

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  readyState = 0;
  onerror: ((e: Event) => void) | null = null;
  private listeners = new Map<string, Array<(e: MessageEvent) => void>>();
  constructor(readonly url: string) {
    FakeEventSource.instances.push(this);
  }
  addEventListener(type: string, fn: (e: MessageEvent) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }
  close() {
    this.readyState = 2;
  }
  emit(type: string, data: unknown) {
    this.readyState = 1;
    for (const fn of this.listeners.get(type) ?? []) fn(new MessageEvent(type, { data: JSON.stringify(data) }));
  }
}
const streamsFor = (id: string) => FakeEventSource.instances.filter((s) => s.url === `/setup-api/clawdle/${id}/events`);

let paints: string[] = [];
function fakeContext(): CanvasRenderingContext2D {
  const state: Record<string, unknown> = {};
  return new Proxy(state, {
    get(target, prop: string) {
      if (prop in target) return target[prop];
      if (prop === "measureText") return (text: string) => ({ width: text.length * 8 });
      return (...args: unknown[]) => {
        paints.push(`${prop}(${args.map((a) => (typeof a === "number" ? Math.round(a) : typeof a)).join(",")})`);
      };
    },
    set(target, prop: string, value) {
      target[prop] = value;
      return true;
    },
  }) as unknown as CanvasRenderingContext2D;
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const box = (id: string): ClawdleObject => ({ id, type: "rect", color: "#ef4444", strokeWidth: 4, rect: { x: 10, y: 20, width: 300, height: 200 } });
const frame = (rev: number, op: AppliedOp, actor = "agent") => ({ rev, op, actor, clientId: null, canUndo: true, canRedo: false });

let list: { current: string; canvases: unknown[] };
let fetchMock: ReturnType<typeof vi.fn>;
const listReads = () => fetchMock.mock.calls.filter(([url, init]) => url === "/setup-api/clawdle" && !(init as RequestInit | undefined)?.method).length;

function presentedInChat(id: string, title: string, ts = Date.now() - 1_000) {
  return { id, title, rev: 0, updatedAt: ts, presented: { surface: "chat", ts } };
}

beforeEach(() => {
  FakeEventSource.instances = [];
  paints = [];
  window.localStorage.clear();
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(() => fakeContext() as never);
  list = {
    current: "flow",
    canvases: [
      presentedInChat("flow", "Login flow"),
      { id: "win", title: "In a window", rev: 3, updatedAt: Date.now(), presented: { surface: "window", ts: Date.now() } },
      { id: "plain", title: "Never shown", rev: 0, updatedAt: Date.now(), presented: null },
      presentedInChat("old", "Last week", Date.now() - 8 * 24 * 60 * 60_000),
    ],
  };
  fetchMock = vi.fn(async (url: string) => {
    if (url === "/setup-api/clawdle") return json(list);
    return json({ error: "unexpected" }, 404);
  });
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
});

/** The host's latest state, for nudging it from a case. */
const latest: { cards: CodingChatCardsState | null } = { cards: null };
function Host({ active = true, openFromChat = (open: () => void) => open() }: { active?: boolean; openFromChat?: (open: () => void) => void }) {
  const cards = useCodingChatCards(active);
  // A layout effect runs inside the commit that puts the card in the DOM, so a
  // case that has just found the card reads that render's state; a passive
  // effect can still be pending then under load.
  useLayoutEffect(() => { latest.cards = cards; });
  return (
    <div data-testid="host">
      <CodingChatCards cards={cards} openFromChat={openFromChat} />
    </div>
  );
}

describe("the Clawdle card in the chat", () => {
  it("appears for a canvas the agent presented in the chat, and for no other", async () => {
    render(<Host />);
    const card = await screen.findByTestId("clawdle-chat-card");
    expect(card).toHaveAttribute("data-canvas-id", "flow");
    expect(screen.getByTestId("clawdle-chat-card-title").textContent).toBe("Login flow");
    expect(screen.getAllByTestId("clawdle-chat-card")).toHaveLength(1);
    expect(card).toHaveAccessibleName("Clawdle canvas: Login flow");
    // The card's own stream, and no other.
    await waitFor(() => expect(FakeEventSource.instances.map((s) => s.url)).toEqual(["/setup-api/clawdle/flow/events"]));
  });

  it("draws the canvas, and draws again when an op arrives on its stream", async () => {
    render(<Host />);
    await screen.findByTestId("clawdle-chat-card");
    await waitFor(() => expect(streamsFor("flow")).toHaveLength(1));
    const stream = streamsFor("flow")[0];
    act(() => stream.emit("doc", { doc: blankDoc("flow"), canUndo: false, canRedo: false }));
    expect(screen.getByTestId("clawdle-view-canvas")).toBeInTheDocument();
    expect(paints).not.toContain("strokeRect(10,20,300,200)");
    // The agent's box: it grows in, and ends at its full size.
    act(() => stream.emit("op", frame(1, { op: "add", object: box("b1") }, "agent")));
    await waitFor(() => expect(paints).toContain("strokeRect(10,20,300,200)"));
  });

  it("Open pops the canvas out to the Clawdle window, through the chat's openFromChat", async () => {
    const opened: OpenAppDetail[] = [];
    const onOpen = (e: Event) => opened.push((e as CustomEvent<OpenAppDetail>).detail);
    window.addEventListener(OPEN_APP_EVENT, onOpen);
    const openFromChat = vi.fn((open: () => void) => open());
    try {
      render(<Host openFromChat={openFromChat} />);
      fireEvent.click(await screen.findByTestId("clawdle-chat-card-open"));
      expect(openFromChat).toHaveBeenCalledTimes(1);
      expect(opened).toEqual([{ appId: "clawdle", meta: { canvasId: "flow" } }]);
    } finally {
      window.removeEventListener(OPEN_APP_EVENT, onOpen);
    }
  });

  it("Open goes to Clawdle's own page on that canvas where there is no desktop", async () => {
    const opened: OpenAppDetail[] = [];
    const onOpen = (e: Event) => opened.push((e as CustomEvent<OpenAppDetail>).detail);
    window.addEventListener(OPEN_APP_EVENT, onOpen);
    const location = stubLocation("/app/chat");
    try {
      render(<Host />);
      fireEvent.click(await screen.findByTestId("clawdle-chat-card-open"));
      expect(location.assign).toHaveBeenCalledWith("/app/clawdle?canvas=flow");
      expect(opened).toEqual([]);
    } finally {
      location.restore();
      window.removeEventListener(OPEN_APP_EVENT, onOpen);
    }
  });

  it("× puts the card away in this browser, and the agent presenting it again brings it back", async () => {
    const first = render(<Host />);
    fireEvent.click(await screen.findByTestId("clawdle-chat-card-dismiss"));
    expect(screen.queryByTestId("clawdle-chat-card")).toBeNull();
    expect(streamsFor("flow").every((s) => s.readyState === 2)).toBe(true);
    expect(window.localStorage.getItem(CLAWDLE_CHAT_DISMISSED_KEY)).toContain("flow@");
    first.unmount();

    // A reload: still away.
    render(<Host />);
    await waitFor(() => expect(listReads()).toBe(2));
    expect(screen.queryByTestId("clawdle-chat-card")).toBeNull();

    // Presented again: a new presentation, a card again.
    list = { current: "flow", canvases: [presentedInChat("flow", "Login flow", Date.now())] };
    act(() => latest.cards!.clawdle.nudge());
    expect(await screen.findByTestId("clawdle-chat-card", {}, { timeout: 2_000 })).toHaveAttribute("data-canvas-id", "flow");
  });

  it("is absent where the coding cards are absent: an inactive host reads nothing and draws nothing", async () => {
    render(<Host active={false} />);
    act(() => latest.cards!.clawdle.nudge());
    await new Promise((r) => setTimeout(r, CLAWDLE_NUDGE_DEBOUNCE_MS + 50));
    expect(listReads()).toBe(0);
    expect(screen.queryByTestId("clawdle-chat-card")).toBeNull();
    expect(FakeEventSource.instances).toHaveLength(0);
    // The card has one host, the coding cards' own, so it keeps that host's
    // owner and main-tab gates (both chats render CodingChatCards only there).
    const components = path.resolve(__dirname, "../../components");
    const drawers = fs.readdirSync(components).filter((f) => f.endsWith(".tsx")
      && fs.readFileSync(path.join(components, f), "utf8").includes("<ClawdleChatCard"));
    expect(drawers).toEqual(["CodingChatCards.tsx"]);
  });

  it("is nudged by a clawdle_* tool, hands back the same array when nothing moved, and reads nothing while the page is hidden", async () => {
    expect(isClawdleTool("clawdle_draw")).toBe(true);
    expect(isClawdleTool("mcp__clawbox__clawdle_present")).toBe(true);
    expect(isClawdleTool("canvas")).toBe(false);
    expect(isClawdleTool("coding_agent_run")).toBe(false);

    render(<Host />);
    await screen.findByTestId("clawdle-chat-card");
    expect(listReads()).toBe(1);
    const before = latest.cards!.clawdle.shown;
    // A burst of tool events is one read.
    act(() => { latest.cards!.clawdle.nudge(); latest.cards!.clawdle.nudge(); latest.cards!.clawdle.nudge(); });
    await waitFor(() => expect(listReads()).toBe(2));
    await new Promise((r) => setTimeout(r, 20));
    expect(latest.cards!.clawdle.shown).toBe(before);

    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
    act(() => latest.cards!.clawdle.nudge());
    await new Promise((r) => setTimeout(r, CLAWDLE_NUDGE_DEBOUNCE_MS + 50));
    expect(listReads()).toBe(2);
    // Back into view: one read.
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    await waitFor(() => expect(listReads()).toBe(3));
  });

  it("opens the stream only while the card is on screen", async () => {
    let report: ((entries: Array<{ isIntersecting: boolean }>) => void) | null = null;
    vi.stubGlobal("IntersectionObserver", class {
      constructor(cb: (entries: Array<{ isIntersecting: boolean }>) => void) { report = cb; }
      observe() {}
      disconnect() {}
    });
    render(<Host />);
    await screen.findByTestId("clawdle-chat-card");
    await waitFor(() => expect(streamsFor("flow")).toHaveLength(1));
    act(() => report!([{ isIntersecting: false }]));
    expect(screen.queryByTestId("clawdle-view")).toBeNull();
    expect(streamsFor("flow")[0].readyState).toBe(2);
    act(() => report!([{ isIntersecting: true }]));
    expect(streamsFor("flow")).toHaveLength(2);
    expect(streamsFor("flow")[1].readyState).not.toBe(2);
  });

  it("both chats nudge it from the coding cards' own tool-event sites, on both paths", () => {
    const src = (f: string) => fs.readFileSync(path.resolve(__dirname, "../../components", f), "utf8");
    for (const file of ["ChatPopup.tsx", "ChatApp.tsx"]) {
      const text = src(file);
      // The coding cards' line: a start nudges, any other coding tool re-reads (TASK-3060).
      expect(text.match(/isCodingAgentTool\(toolData\.name\)\) \(isCodingStartTool\(toolData\.name\) \? nudge\w+ : refresh\w+\)\(\)\n\s+if \(typeof toolData\?\.name === 'string' && isClawdleTool\(toolData\.name\)\) nudgeClawdleCards\(\)/g)).toHaveLength(1);
      expect(text.match(/isCodingAgentTool\(event\.name\)\) \(isCodingStartTool\(event\.name\) \? nudge\w+ : refresh\w+\)\(\)\n\s+if \(isClawdleTool\(event\.name\)\) nudgeClawdleCards\(\)/g)).toHaveLength(1);
      expect(text).toContain("window.addEventListener(CHAT_ATTACH_EVENT,");
    }
  });
});

describe("Clawdle's hand-offs", () => {
  const STAGED = "/home/clawbox/.openclaw/media/chat-attachments/clawdle-canvas.png";

  function stubWindow(snapshotStatus = 200) {
    fetchMock = vi.fn(async (url: string) => {
      if (url === "/setup-api/clawdle") return json(list);
      if (url === "/setup-api/clawdle/flow/snapshot") {
        return snapshotStatus === 200
          ? new Response(new Uint8Array([137, 80, 78, 71]), { headers: { "content-type": "image/png" } })
          : json({ error: "The canvas cannot be drawn on this box.", code: "renderer_unavailable" }, snapshotStatus);
      }
      if (url === "/setup-api/chat/attachments") return json({ ok: true, name: "clawdle-canvas.png", path: STAGED });
      return json({ error: "unexpected" }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);
  }

  function listen() {
    const attached: ChatAttachDetail[] = [];
    const ideas: unknown[] = [];
    const sends: unknown[] = [];
    const onAttach = (e: Event) => attached.push((e as CustomEvent<ChatAttachDetail>).detail);
    const onIdea = (e: Event) => ideas.push((e as CustomEvent).detail);
    const onSend = (e: Event) => sends.push((e as CustomEvent).detail);
    window.addEventListener(CHAT_ATTACH_EVENT, onAttach);
    window.addEventListener(NEW_APP_EVENT, onIdea);
    window.addEventListener(CHAT_MESSAGE_EVENT, onSend);
    return {
      attached, ideas, sends,
      stop: () => {
        window.removeEventListener(CHAT_ATTACH_EVENT, onAttach);
        window.removeEventListener(NEW_APP_EVENT, onIdea);
        window.removeEventListener(CHAT_MESSAGE_EVENT, onSend);
      },
    };
  }

  it("Ask in chat stages the canvas's PNG and hands the chat its name and path, attached and unsent", async () => {
    stubWindow();
    const heard = listen();
    try {
      render(<ClawdleApp meta={{ canvasId: "flow" }} />);
      fireEvent.click(screen.getByTestId("clawdle-ask-chat"));
      await waitFor(() => expect(heard.attached).toHaveLength(1));
      expect(heard.attached[0]).toMatchObject({ name: "clawdle-canvas.png", path: STAGED, type: "image/png" });
      expect(heard.attached[0].preview).toBeInstanceOf(Blob);
      const staged = fetchMock.mock.calls.find(([url]) => url === "/setup-api/chat/attachments");
      expect((staged?.[1] as RequestInit).method).toBe("POST");
      expect(((staged?.[1] as RequestInit).body as FormData).get("file")).toBeInstanceOf(File);
      expect(heard.sends).toEqual([]);
    } finally {
      heard.stop();
    }
  });

  it("says so when the canvas could not be sent", async () => {
    stubWindow(503);
    const heard = listen();
    try {
      render(<ClawdleApp meta={{ canvasId: "flow" }} />);
      fireEvent.click(screen.getByTestId("clawdle-ask-chat"));
      expect(await screen.findByText("The drawing could not be sent to the chat. Try again.")).toHaveAttribute("role", "alert");
      expect(heard.attached).toEqual([]);
      expect(fetchMock.mock.calls.some(([url]) => url === "/setup-api/chat/attachments")).toBe(false);
    } finally {
      heard.stop();
    }
  });

  it("the Create planner the chat hosts takes the canvas as its [image 1]", async () => {
    stubWindow();
    function PlannerHost() {
      const card = useNewAppCard((open) => open());
      return <NewAppCardSlot card={card} />;
    }
    render(<PlannerHost />);
    act(() => openNewAppCard({ canvasId: "flow" }));
    const brief = await screen.findByTestId("coding-agent-new-what");
    await waitFor(() => expect(planText(brief)).toBe("[image 1] "));
    expect(fetchMock.mock.calls.some(([url]) => url === "/setup-api/clawdle/flow/snapshot")).toBe(true);
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => url === "/setup-api/chat/attachments")).toBe(true));
  });

  it("Use as app idea opens the Create planner with this canvas to attach", () => {
    stubWindow();
    const heard = listen();
    try {
      render(<ClawdleApp meta={{ canvasId: "flow" }} />);
      fireEvent.click(screen.getByTestId("clawdle-app-idea"));
      expect(heard.ideas).toEqual([{ canvasId: "flow" }]);
      expect(heard.sends).toEqual([]);
    } finally {
      heard.stop();
    }
  });
});
