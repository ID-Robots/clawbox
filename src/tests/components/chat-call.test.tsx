import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import CallSettings from "@/components/CallSettings";
import { CallButton, placeEndedCalls, useChatCall, type ChatCallOptions } from "@/components/ChatCall";
import type { CallReadiness } from "@/lib/call/pick";
import type { EndedCall } from "@/lib/call/ended-call";
import type { CallEngine } from "@/lib/call/engine";
import type { SimpleCallOptions } from "@/lib/call/engine-simple";
import type { ChatMessage } from "@/lib/chat-history-cache";
import type { HarnessAdapter } from "@/lib/harness/transport";
import { CALL_SETTINGS_CHANGED_EVENT } from "@/lib/ui-events";
import { FakeGatewaySocket, FakeMic, FakePeer, fakeTalkGateway } from "@/tests/helpers/fake-call";

/** The call as a chat mounts it: who gets the button, what the views say, and the card a call leaves behind. */

/** The simple engine without its microphone and voice: a test says the words itself. */
let say: SimpleCallOptions["sendTurn"];
vi.mock("@/lib/call/engine-simple", () => ({
  createSimpleCallEngine: (options: SimpleCallOptions): CallEngine => {
    say = options.sendTurn;
    return { id: "simple", fullDuplex: false, start: async () => {}, setMuted() {}, interrupt() {}, outputLevel: () => 0, stop: async () => {} };
  },
}));

const KEY = "agent:main:main";
const READY: CallReadiness = {
  engine: "openclaw-live", reason: null, pending: false, preference: "auto", voice: "cove",
  available: { "openclaw-live": true, simple: true }, liveSupported: true, assistantName: "Nova",
};

let readiness: Partial<CallReadiness> | null;
let phone = false;
let mics: FakeMic[];
let peers: FakePeer[];
const posted: unknown[] = [];
const doFetch = vi.fn();
const getUserMedia = vi.fn();

beforeEach(() => {
  readiness = {};
  phone = false;
  mics = [];
  peers = [];
  posted.length = 0;
  Object.defineProperty(window, "isSecureContext", { value: true, configurable: true });
  Object.defineProperty(navigator, "mediaDevices", { value: { getUserMedia }, configurable: true });
  getUserMedia.mockReset().mockImplementation(async () => { const mic = new FakeMic(); mics.push(mic); return mic; });
  vi.stubGlobal("MediaRecorder", class {});
  vi.stubGlobal("RTCPeerConnection", class extends FakePeer { constructor() { super(); peers.push(this); } });
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: phone && query.includes("max-width"), media: query, addEventListener() {}, removeEventListener() {} }));
  doFetch.mockReset().mockImplementation(async (url: URL | string, init?: RequestInit) => {
    const path = String(url);
    if (path.includes("/setup-api/call/readiness")) return readiness ? Response.json({ ...READY, ...readiness }) : new Response("", { status: 503 });
    if (path.includes("/setup-api/call/settings")) { posted.push(JSON.parse(String(init?.body))); return Response.json({ ok: true }); }
    return new Response("v=0 answer", { status: 201 });
  });
  vi.stubGlobal("fetch", doFetch);
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

/** http:// on the home network: the browser takes the whole microphone API away. */
function insecurePage() {
  Object.defineProperty(window, "isSecureContext", { value: false, configurable: true });
  Object.defineProperty(navigator, "mediaDevices", { value: undefined, configurable: true });
}

/** A chat reduced to what it gives the call: a header, a view and a conversation. */
function mountChat(overrides: Partial<ChatCallOptions> = {}, messages: ChatMessage[] = []) {
  const socket = new FakeGatewaySocket();
  const gateway = fakeTalkGateway();
  const chat = { active: KEY, history: [] as unknown[] };
  const request = async (method: string, params: unknown) => (method === "chat.history" ? { messages: chat.history } : gateway.request(method, params));
  function Chat({ activeKey }: { activeKey: string }) {
    const call = useChatCall({
      isOwner: true, ready: true, activeKey, messages, adapter: {} as HarnessAdapter,
      sessionKey: () => chat.active, socket: () => socket as unknown as WebSocket, request, reload: () => {}, scrollToBottom: () => {}, ...overrides,
    });
    return (
      <>
        <CallButton call={call} />
        <div data-testid="log">
          {call.cardsAfter(-1)}
          {messages.map((message, i) => <div key={i}>{message.text}{call.cardsAfter(i)}</div>)}
        </div>
        {call.view}
      </>
    );
  }
  const view = render(<Chat activeKey={KEY} />);
  return {
    socket, gateway, chat,
    openTab: (key: string) => { chat.active = key; view.rerender(<Chat activeKey={key} />); },
    call: async () => {
      fireEvent.click(await screen.findByTestId("chat-call"));
      await waitFor(() => expect(screen.getByTestId("call-status").textContent).toBe("Say hello"));
    },
    hear: (role: "user" | "assistant", text: string) => act(() => peers.at(-1)!.event({ type: "turn.done", turn: { role, transcript: text } })),
  };
}

describe("the Call button", () => {
  it("names the assistant, and nothing is asked of the microphone until it is pressed", async () => {
    mountChat();
    expect((await screen.findByTestId("chat-call")).getAttribute("aria-label")).toBe("Call Nova");
    expect(getUserMedia).not.toHaveBeenCalled();
  });

  it.each([
    ["for anyone but the owner", () => mountChat({ isOwner: false })],
    ["on a page that is not secure", () => { insecurePage(); mountChat(); }],
  ])("is not there %s, and the box is not even asked", async (_who, mount) => {
    mount();
    await act(async () => {});
    expect(screen.queryByTestId("chat-call")).toBeNull();
    expect(doFetch).not.toHaveBeenCalled();
  });

  it("stays while the box asks its gateway again, as after a sign-in", async () => {
    mountChat();
    await screen.findByTestId("chat-call");
    readiness = { engine: null, reason: null, pending: true, assistantName: null };
    doFetch.mockClear();
    act(() => { window.dispatchEvent(new Event(CALL_SETTINGS_CHANGED_EVENT)); });
    await waitFor(() => expect(doFetch).toHaveBeenCalled());
    await act(async () => {});
    expect(screen.getByTestId("chat-call").getAttribute("aria-label")).toBe("Call Nova");
    // An answer that says no is another matter.
    readiness = { engine: null, reason: "no_engine" };
    act(() => { window.dispatchEvent(new Event(CALL_SETTINGS_CHANGED_EVENT)); });
    await waitFor(() => expect(screen.queryByTestId("chat-call")).toBeNull());
  });

  it.each([
    ["no engine", { engine: null, reason: "no_engine" as const }],
    ["no answer from the box", null],
  ])("is not there with %s", async (_why, answer) => {
    readiness = answer;
    mountChat();
    await waitFor(() => expect(doFetch).toHaveBeenCalled());
    await act(async () => {});
    expect(screen.queryByTestId("chat-call")).toBeNull();
  });
});

describe.each([["phone", true, "call-screen"], ["desktop", false, "call-card"]])("the call on a %s", (_where, small, testId) => {
  beforeEach(() => { phone = small; });

  it("shows the crab, the name, a timer and End, and is gone once it is over", async () => {
    const chat = mountChat();
    await chat.call();
    const view = screen.getByTestId(testId);
    expect(view.textContent).toContain("Nova");
    expect(screen.getByTestId("call-timer").textContent).toMatch(/^0?0:0\d$/);
    expect(screen.getByTestId("call-crab").dataset.pose).toBe("listening");
    expect((screen.getByTestId("chat-call") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByTestId("call-end"));
    expect(mics[0].tracks[0].readyState).toBe("ended");
    expect(screen.getByTestId("call-status").textContent).toBe("Call ended");
    await waitFor(() => expect(screen.queryByTestId(testId)).toBeNull(), { timeout: 3_000 });
  });

  it("says it is muted: a struck microphone, a sleeping crab, a shut track", async () => {
    const chat = mountChat();
    await chat.call();
    fireEvent.click(screen.getByTestId("call-mute"));
    expect(screen.getByTestId("call-mic-off")).toBeTruthy();
    expect(screen.getByTestId("call-mute").getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByTestId("call-crab").dataset.pose).toBe("muted");
    expect(screen.getByTestId("call-status").textContent).toBe("Muted");
    expect(mics[0].tracks[0].enabled).toBe(false);
  });

  it("goes small and comes back without ending", async () => {
    const chat = mountChat();
    await chat.call();
    fireEvent.click(screen.getByTestId("call-minimise"));
    const smaller = screen.getByTestId(small ? "call-bar" : "call-pill");
    expect(smaller.textContent).toContain("Nova");
    expect(screen.getByTestId("call-end")).toBeTruthy();
    fireEvent.click(screen.getByTestId("call-restore"));
    expect(screen.getByTestId(testId)).toBeTruthy();
    expect(mics[0].tracks[0].readyState).toBe("live");
  });

  it("says why a call broke until the owner has read it", async () => {
    const chat = mountChat();
    await chat.call();
    act(() => chat.socket.lose());
    expect(screen.getByRole("alert").textContent).toBe("The call connection was lost.");
    fireEvent.click(screen.getByTestId(small ? "call-error-close" : "call-failure-close"));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull(), { timeout: 3_000 });
  });
});

describe("the Speaker button", () => {
  it("starts every call switched off: each call has its own sound", async () => {
    phone = true;
    const device = (deviceId: string, label: string) => ({ kind: "audiooutput", deviceId, label });
    Object.defineProperty(navigator, "mediaDevices", { value: { getUserMedia, enumerateDevices: async () => [device("a", "Earpiece"), device("b", "Speakerphone")] }, configurable: true });
    const setSinkId = vi.fn(async () => {});
    Object.defineProperty(HTMLMediaElement.prototype, "setSinkId", { value: setSinkId, configurable: true });
    try {
      const chat = mountChat();
      await chat.call();
      fireEvent.click(await screen.findByTestId("call-speaker"));
      await waitFor(() => expect(screen.getByTestId("call-speaker").getAttribute("aria-pressed")).toBe("true"));
      expect(setSinkId).toHaveBeenLastCalledWith("b");
      fireEvent.click(screen.getByTestId("call-end"));
      await waitFor(() => expect((screen.getByTestId("chat-call") as HTMLButtonElement).disabled).toBe(false), { timeout: 4_000 });
      await chat.call();
      expect((await screen.findByTestId("call-speaker")).getAttribute("aria-pressed")).toBe("false");
    } finally { delete (HTMLMediaElement.prototype as { setSinkId?: unknown }).setSinkId; }
  });
});

describe("where the desktop card opens", () => {
  /** jsdom lays nothing out: a chat header where the test says it is, in a 1440 px window. */
  function headerAt(box: { left: number; top: number; right: number; bottom: number }) {
    vi.stubGlobal("innerWidth", 1440);
    const header = document.createElement("div");
    header.dataset.testid = "chat-header";
    header.getBoundingClientRect = () => ({ ...box, width: box.right - box.left, height: box.bottom - box.top }) as DOMRect;
    document.body.append(header);
    return () => header.remove();
  }

  it.each([
    ["in the corner while no chat is there", { left: 100, top: 300, right: 600, bottom: 340 }, "16px", "16px"],
    ["beside a chat docked on the right", { left: 912, top: 0, right: 1440, bottom: 40 }, "544px", "16px"],
    ["under the header of a chat that fills the page", { left: 0, top: 0, right: 1440, bottom: 40 }, "16px", "56px"],
  ])("%s", async (_where, box, right, top) => {
    const remove = headerAt(box);
    try {
      const chat = mountChat();
      await chat.call();
      const card = screen.getByTestId("call-card");
      expect([card.style.right, card.style.top]).toEqual([right, top]);
    } finally { remove(); }
  });
});

describe("the conversation during a call", () => {
  it("goes to its newest line for what is said and for the end, and never while another tab is open", async () => {
    readiness = { engine: "simple" };
    const scrollToBottom = vi.fn();
    const adapter = { sendTurn: async () => ({ text: "56" }) } as unknown as HarnessAdapter;
    const chat = mountChat({ adapter, scrollToBottom });
    fireEvent.click(await screen.findByTestId("chat-call"));
    await waitFor(() => expect(screen.getByTestId("call-status").textContent).toBe("Listening"));
    expect(scrollToBottom).not.toHaveBeenCalled();
    const turn = { text: "What is seven times eight?", idempotencyKey: "k", sessionKey: KEY };
    await say(turn);
    expect(scrollToBottom).toHaveBeenCalledTimes(1);
    chat.openTab("agent:main:other");
    await say(turn);
    expect(scrollToBottom).toHaveBeenCalledTimes(1);
    chat.openTab(KEY);
    fireEvent.click(screen.getByTestId("call-end"));
    expect(scrollToBottom).toHaveBeenCalledTimes(2);
  });
});

describe("the call that was", () => {
  const typed: ChatMessage[] = [{ role: "user", text: "typed before", timestamp: Date.now() - 60_000 }];

  async function finished() {
    const chat = mountChat({}, typed);
    await chat.call();
    chat.hear("user", "What's on today?");
    chat.hear("assistant", "**Two** meetings, the first at ten.");
    fireEvent.click(screen.getByTestId("call-end"));
    return chat;
  }

  it("is a card in the conversation, with how long it was and its last answer", async () => {
    const chat = await finished();
    const card = await screen.findByTestId("call-ended-card");
    expect(card.textContent).toMatch(/Call ended · 0?0:0\d/);
    expect(card.textContent).toContain("Live call (GPT-Live)");
    expect(screen.getByTestId("call-summary").textContent).toBe("Two meetings, the first at ten.");
    // After what was typed before it, and only in its own conversation.
    expect(screen.getByTestId("log").textContent).toMatch(/^typed before/);
    chat.openTab("agent:main:other");
    expect(screen.queryByTestId("call-ended-card")).toBeNull();
  });

  it("opens its transcript as the history holds it: this call's spoken rows, in their own words", async () => {
    const chat = await finished();
    const row = (id: string, role: string, text: string, kind = "realtime_voice") => ({ id, role, content: [{ type: "text", text }], provenance: { kind }, timestamp: Date.now() });
    chat.chat.history = [
      row("voice:vs-0:e1", "assistant", "An older call."),
      row("voice:vs-1:e1", "user", "Какво има днес?"),
      row("voice:vs-1:e2", "assistant", "Two meetings, the first at ten."),
      row("m-1", "user", "typed meanwhile", "typed"),
    ];
    fireEvent.click(await screen.findByTestId("call-ended-card"));
    const panel = await screen.findByTestId("call-transcript");
    await waitFor(() => expect(panel.textContent).toContain("Какво има днес?"));
    expect([...panel.querySelectorAll("dt")].map((dt) => dt.textContent)).toEqual(["You", "Nova"]);
    expect(panel.textContent).not.toContain("older call");
    expect(panel.textContent).not.toContain("typed meanwhile");
    fireEvent.click(screen.getByTestId("call-transcript-close"));
    expect(screen.queryByTestId("call-transcript")).toBeNull();
  });

  it("falls back to what the page heard while the history has not got it", async () => {
    await finished();
    fireEvent.click(await screen.findByTestId("call-ended-card"));
    await waitFor(() => expect(screen.getByTestId("call-transcript").textContent).toContain("What's on today?"));
  });

  it("comes after the last message older than its end", () => {
    const call = (startedAt: number) => ({ startedAt, durationMs: 10 }) as EndedCall;
    const [before, between, after] = [call(1), call(150), call(900)];
    const places = placeEndedCalls([{ timestamp: 100 }, { timestamp: 200 }, { timestamp: 300 }], [before, between, after]);
    expect([...places]).toEqual([[-1, [before]], [0, [between]], [2, [after]]]);
  });
});

describe("Settings → Voice → Calls", () => {
  it("says what a call would use, and saves another choice", async () => {
    render(<CallSettings />);
    await waitFor(() => expect(screen.getByTestId("call-readiness").textContent).toBe("Ready. A call would use: Live call (GPT-Live)."));
    expect([...screen.getByTestId("call-engine").querySelectorAll("option")].map((option) => option.value)).toEqual(["auto", "openclaw-live", "simple"]);
    fireEvent.change(screen.getByTestId("call-engine"), { target: { value: "simple" } });
    await waitFor(() => expect(posted).toEqual([{ engine: "simple" }]));
    await waitFor(() => expect((screen.getByTestId("call-voice") as HTMLSelectElement).disabled).toBe(false));
    fireEvent.change(screen.getByTestId("call-voice"), { target: { value: "maple" } });
    await waitFor(() => expect(posted).toEqual([{ engine: "simple" }, { voice: "maple" }]));
  });

  it("says why there is no Call button", async () => {
    readiness = { engine: null, reason: "chatgpt_required", available: { "openclaw-live": false, simple: false } };
    insecurePage();
    render(<CallSettings />);
    await waitFor(() => expect(screen.getByTestId("call-readiness").textContent).toContain("need ChatGPT sign-in"));
    expect(screen.getByTestId("call-insecure").textContent).toContain("https");
  });

  it("does not offer the live call where it can never work", async () => {
    readiness = { engine: "simple", liveSupported: false, assistantName: null, available: { "openclaw-live": false, simple: true } };
    render(<CallSettings />);
    await waitFor(() => expect(screen.queryByTestId("call-voice")).toBeNull());
    expect([...screen.getByTestId("call-engine").querySelectorAll("option")].map((option) => option.value)).toEqual(["auto", "simple"]);
  });
});
