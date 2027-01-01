import { useEffect } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import CallCard from "@/components/CallCard";
import CallScreen from "@/components/CallScreen";
import CallSettings from "@/components/CallSettings";
import accessLog from "../../../scripts/access-log.js";
import { CallButton, mayCallFrom, placeEndedCalls, useChatCall, type ChatCall, type ChatCallOptions } from "@/components/ChatCall";
import type { CallControls } from "@/hooks/useCall";
import { CALL_PAUSE_MAX_MS, IDLE_CALL } from "@/lib/call/call-state";
import type { CallReadiness } from "@/lib/call/pick";
import { callLinesFromHistory, type EndedCall } from "@/lib/call/ended-call";
import type { CallEngine } from "@/lib/call/engine";
import type { SimpleCallOptions } from "@/lib/call/engine-simple";
import type { ChatMessage } from "@/lib/chat-history-cache";
import { HarnessError, type HarnessAdapter } from "@/lib/harness/transport";
import { CALL_SETTINGS_CHANGED_EVENT } from "@/lib/ui-events";
import { createLiveWords } from "@/lib/call/live-words";
import { FakeGatewaySocket, FakeMic, FakePeer, fakeTalkGateway } from "@/tests/helpers/fake-call";
import { setWakePage } from "@/lib/call/wake-listen";

/** The call as a chat mounts it: who gets the button, what the views say, and the card a call leaves behind. */

/** The simple engine without its microphone and voice: a test says the words itself. */
let say: SimpleCallOptions["sendTurn"];
let firstLine: string | undefined;
const interrupt = vi.fn();
vi.mock("@/lib/call/engine-simple", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/call/engine-simple")>()),
  createSimpleCallEngine: (options: SimpleCallOptions): CallEngine => {
    say = options.sendTurn;
    return { id: "simple", fullDuplex: false, start: async ({ greeting }) => { firstLine = greeting; }, setMuted() {}, interrupt, outputLevel: () => 0, stop: async () => {} };
  },
}));

const KEY = "agent:main:main";
const READY: CallReadiness = {
  engine: "openclaw-live", reason: null, pending: false, preference: "auto", voice: "cove", silenceMinutes: 5,
  available: { "openclaw-live": true, simple: true }, liveSupported: true, assistantName: "Nova",
};

let readiness: Partial<CallReadiness> | null;
let phone = false;
let still = false;
let mics: FakeMic[];
let peers: FakePeer[];
const posted: unknown[] = [];
const doFetch = vi.fn();
const getUserMedia = vi.fn();

beforeEach(() => {
  readiness = {};
  phone = false;
  still = false;
  mics = [];
  peers = [];
  posted.length = 0;
  Object.defineProperty(window, "isSecureContext", { value: true, configurable: true });
  Object.defineProperty(navigator, "mediaDevices", { value: { getUserMedia }, configurable: true });
  getUserMedia.mockReset().mockImplementation(async () => { const mic = new FakeMic(); mics.push(mic); return mic; });
  vi.stubGlobal("MediaRecorder", class {});
  vi.stubGlobal("RTCPeerConnection", class extends FakePeer { constructor() { super(); peers.push(this); } });
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: (phone && query.includes("max-width")) || (still && query.includes("reduced-motion")), media: query, addEventListener() {}, removeEventListener() {} }));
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

/** A chat reduced to what it gives the call: a button, a view and a conversation. */
function mountChat(overrides: Partial<ChatCallOptions> = {}, messages: ChatMessage[] = []) {
  let hangUpIn: ChatCall["hangUpIn"] = () => false;
  const socket = new FakeGatewaySocket();
  const gateway = fakeTalkGateway();
  const chat = { active: KEY, history: [] as unknown[] };
  const request = async (method: string, params: unknown) => (method === "chat.history" ? { messages: chat.history } : gateway.request(method, params));
  function Chat({ activeKey }: { activeKey: string }) {
    const call = useChatCall({
      mayCall: true, isOwner: true, ready: true, activeKey, messages, adapter: {} as HarnessAdapter,
      sessionKey: () => chat.active, socket: () => socket as unknown as WebSocket, request, reload: () => {}, scrollToBottom: () => {}, ...overrides,
    });
    useEffect(() => { hangUpIn = call.hangUpIn; });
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
    /** The conversation is cleared: with the cards kept while it may still fail. */
    clear: (keepCards?: boolean) => act(() => { hangUpIn(KEY, keepCards); }),
    /** The history is read again. */
    reads: (next: ChatMessage[]) => { messages = next; view.rerender(<Chat activeKey={chat.active} />); },
    openTab: (key: string) => { chat.active = key; view.rerender(<Chat activeKey={key} />); },
    call: async () => {
      fireEvent.click(await screen.findByTestId("chat-call"));
      await waitFor(() => expect(screen.getByTestId("call-status").textContent).toMatch(/^(?:Say hello|Listening)$/));
    },
    hear: (role: "user" | "assistant", text: string) => act(() => peers.at(-1)!.event({ type: "turn.done", turn: { role, transcript: text } })),
  };
}

it.each([
  ["the owner, in their own chat", { username: "clawbox", isOwner: true }, null, true],
  ["the owner of an organisation box", { username: "clawbox", isOwner: true, orgMode: true }, null, true],
  ["a user, in their own chat", { username: "alice", isOwner: false }, "alice", true],
  ["a user, in the owner's chat", { username: "alice", isOwner: false }, null, false],
  ["a user, in another user's chat", { username: "alice", isOwner: false }, "bob", false],
  ["a member of staff", { username: "alice", isOwner: false, orgMode: true }, "alice", false],
  ["nobody the box has named", null, null, false],
])("%s: may call or not (TASK-4077)", (_who, viewer, chatUser, may) => {
  expect(mayCallFrom(viewer && { multiUser: true, openclawShared: false, orgMode: false, ...viewer }, chatUser)).toBe(may);
});

describe("the Call button", () => {
  it("names the assistant, and nothing is asked of the microphone until it is pressed", async () => {
    mountChat();
    expect((await screen.findByTestId("chat-call")).getAttribute("aria-label")).toBe("Call Nova");
    expect(getUserMedia).not.toHaveBeenCalled();
  });

  it.each([
    ["for somebody who may not call", () => mountChat({ mayCall: false })],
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

  it("does not keep an engine the owner has just chosen against", async () => {
    readiness = { engine: "simple", preference: "simple" };
    mountChat();
    await screen.findByTestId("chat-call");
    readiness = { engine: null, reason: null, pending: true, preference: "openclaw-live", assistantName: null };
    act(() => { window.dispatchEvent(new Event(CALL_SETTINGS_CHANGED_EVENT)); });
    await waitFor(() => expect(screen.queryByTestId("chat-call")).toBeNull());
    expect(getUserMedia).not.toHaveBeenCalled();
  });

  it("belongs to the conversation on screen: another tab's assistant and engine are not carried over", async () => {
    const chat = mountChat();
    await screen.findByTestId("chat-call");
    readiness = { engine: null, reason: null, pending: true, assistantName: null };
    chat.openTab("agent:main:other");
    expect(screen.queryByTestId("chat-call")).toBeNull();
    await act(async () => {});
    expect(screen.queryByTestId("chat-call")).toBeNull();
    readiness = { assistantName: "Pixel" };
    chat.openTab("agent:pixel:main");
    expect((await screen.findByTestId("chat-call")).getAttribute("aria-label")).toBe("Call Pixel");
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
    // A phone's bar hangs over the chat: the first line of a new conversation starts below it.
    expect(screen.queryByTestId("call-bar-space") !== null).toBe(small);
    fireEvent.click(screen.getByTestId("call-restore"));
    expect(screen.queryByTestId("call-bar-space")).toBeNull();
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

describe.each([["phone", true], ["desktop", false]])("a live call through ClawBox AI on a %s", (_where, small) => {
  const LIVE: Partial<CallReadiness> = {
    engine: "clawbox-ai-live", available: { "openclaw-live": false, simple: true },
    clawboxAi: { available: true, reason: null, resetsAt: null, planSeconds: 780, creditSeconds: 0, nextCallSeconds: 780, call: null },
  };
  let secondsLeft: number;
  let started: () => Response;
  const sent: string[] = [];

  beforeEach(() => {
    phone = small;
    readiness = LIVE;
    secondsLeft = 725;
    started = () => Response.json({ id: "lc_1", sdp: "v=0 answer" }, { status: 201 });
    sent.length = 0;
    const base = doFetch.getMockImplementation()!;
    doFetch.mockImplementation(async (url: URL | string, init?: RequestInit) => {
      const path = String(url);
      if (!path.includes("/clawbox-ai/")) return base(url, init);
      sent.push(path.split("/clawbox-ai/")[1]);
      if (path.endsWith("/start")) return started();
      if (path.endsWith("/end")) return Response.json({ status: "ended" });
      return Response.json({ live: { ...LIVE.clawboxAi, available: false, reason: "call_active", call: { id: "lc_1", secondsLeft, capped: false } } });
    });
  });

  it("shows the minutes left before and during the call, by the service's count, and ends it there", async () => {
    let connect: (() => void) | null = null;
    const base = doFetch.getMockImplementation()!;
    doFetch.mockImplementation(async (url: URL | string, init?: RequestInit) => {
      if (String(url).endsWith("/start")) await new Promise<void>((resolve) => { connect = resolve; });
      return base(url, init);
    });
    mountChat();
    const button = await screen.findByTestId("chat-call");
    expect(button.getAttribute("aria-label")).toBe("Call Nova");
    expect(button.title).toBe("Call Nova · 13 min left");
    fireEvent.click(button);
    await waitFor(() => expect(screen.getByTestId("call-time-left").textContent).toBe("13 min left"));
    expect(screen.getByTestId("call-status").textContent).toBe("Connecting…");
    await waitFor(() => expect(connect).not.toBeNull());
    await act(async () => { connect?.(); });
    await waitFor(() => expect(screen.getByTestId("call-status").textContent).toBe("Listening"));
    await waitFor(() => expect(screen.getByTestId("call-time-left").textContent).toBe("12 min left"));
    expect(screen.getByTestId("call-last-minute").textContent).toBe("");
    readiness = { ...LIVE, clawboxAi: { ...LIVE.clawboxAi!, planSeconds: 700, nextCallSeconds: 700 } };
    fireEvent.click(screen.getByTestId("call-end"));
    expect(screen.queryByTestId("call-time-left")).toBeNull();
    await waitFor(() => expect(sent.filter((path) => path === "end")).toHaveLength(1));
    expect(sent.filter((path) => path === "start")).toHaveLength(1);
    expect((await screen.findByTestId("call-ended-card")).textContent).toContain("Live call (ClawBox AI)");
    await waitFor(() => expect(screen.getByTestId("chat-call").title).toBe("Call Nova · 11 min left"));
  });

  // TASK-4079 waits for ChatGPT only where the other choice is a simple call.
  it("is placed at once on Automatic, also while the ChatGPT check failed for a reason that may pass, and its id stays out of the log", async () => {
    readiness = { ...LIVE, liveMissing: "gateway_unreachable" };
    mountChat();
    const button = await screen.findByTestId("chat-call");
    doFetch.mockClear();
    fireEvent.click(button);
    await waitFor(() => expect(screen.getByTestId("call-status").textContent).toBe("Listening"), { timeout: 900 });
    const asked = doFetch.mock.calls.map(([url]) => String(url));
    expect(asked.filter((url) => url.includes("/call/readiness?"))).toHaveLength(1);
    expect(asked.filter((url) => url.endsWith("/call/readiness"))).toEqual([]);
    const state = asked.find((url) => url.includes("/clawbox-ai/state"));
    expect(state).toContain("lc_1");
    expect(accessLog.sanitizePath(state)).not.toContain("lc_1");
  });

  it("cuts what it was not let to say: the owner's own words tell that from a pause", async () => {
    const chat = mountChat();
    await chat.call();
    const delta = (who: "input" | "output", text: string, start_ms: number) => act(() => { peers[0].event({ type: `session.${who}_transcript.delta`, delta: text, start_ms }); });
    const texts = () => screen.queryAllByTestId("call-words").map((one) => one.textContent);
    delta("output", "One ", 0);
    delta("output", "two", 5_000);
    peers[0].level = 0.1;
    await waitFor(() => expect(document.querySelector("mark")?.textContent).toBe("One"));
    peers[0].level = 0;
    delta("input", "Stop.", 4_800);
    delta("output", "Fine.", 7_000);
    expect(texts()).toEqual(["One", "Fine."]);
  });

  it("says so in the last minute", async () => {
    secondsLeft = 59;
    const chat = mountChat();
    await chat.call();
    await waitFor(() => expect(screen.getByTestId("call-time-left").textContent).toBe("Less than a minute left"));
    expect(screen.getByTestId("call-last-minute").textContent).toBe("Less than a minute left");
  });

  it.each([
    ["limit", "2026-12-31T09:00:00.000Z", "Your live call minutes for this week are used up. They come back on December 31."],
    ["limit_reached", undefined, "Your ClawBox AI allowance for live calls is used up."],
    ["call_active", undefined, "A live call is already open on your ClawBox AI account, or the last one is still ending. Try again in a moment."],
    ["clawai_sign_in", undefined, "Sign in to ClawBox AI once more in Settings → AI, then call again."],
    ["email_unconfirmed", undefined, "Confirm the email address of your ClawBox AI account, then call again."],
    ["try_later", undefined, "Live calls through ClawBox AI can't start right now. Try again later."],
  ])("says in plain words why it was refused: %s", async (code, detail, text) => {
    started = () => Response.json({ error: "x", code, detail }, { status: 429 });
    mountChat();
    fireEvent.click(await screen.findByTestId("chat-call"));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe(text));
    // No price and nothing to buy: the words are the same inside every app.
    expect(text).not.toMatch(/€|\$|EUR|upgrade|plan|buy/i);
    expect(mics.flatMap((mic) => mic.tracks).every((track) => track.readyState === "ended")).toBe(true);
  });
});

describe.each([["phone", true], ["desktop", false]])("what the assistant says, while it says it (TASK-4109), on a %s", (_where, small) => {
  beforeEach(() => { phone = small; });
  const HELLO: ChatMessage = { role: "user", text: "Колко е часът?", timestamp: 1 };
  const rows = () => screen.queryAllByTestId("call-words").map((row) => row.textContent);
  const lit = () => screen.queryByTestId("call-words-now")?.textContent ?? null;
  const times = (text: string) => screen.getByTestId("log").textContent!.split(text).length - 1;
  /** As GPT-Live sends it on the ChatGPT route: the piece, and its time on the session's clock. */
  const piece = (text: string, start_ms: number) => act(() => peers.at(-1)!.event({ type: "output_transcript.added", start_ms, end_ms: start_ms + 200, item: { id: `out_${start_ms}`, type: "output_transcript", text } }));
  const voice = async (level: number) => { peers.at(-1)!.level = level; await act(async () => {}); };

  it("grows in one row, lit where the voice is, and is the filed message in the end: once, also when the history is read again", async () => {
    const chat = mountChat({}, [HELLO]);
    await chat.call();
    piece("Часът ", 4_000);
    expect(rows()).toEqual(["Часът "]);
    await voice(0.1);
    piece("е десет", 4_300);
    piece(" и пет.", 60_000);
    expect(rows()).toEqual(["Часът е десет и пет."]);
    await waitFor(() => expect(lit()).toBe("Часът"));
    await waitFor(() => expect(lit()).toBe("е десет"));
    expect(screen.getByTestId("call-words-ahead").textContent).toBe(" и пет.");

    chat.hear("assistant", "Часът е десет и пет.");
    expect(lit()).toBeNull();
    expect(rows()).toEqual(["Часът е десет и пет."]);
    // Read before the line was stored, and after.
    chat.reads([HELLO, { role: "assistant", text: "Друго.", timestamp: 2 }]);
    expect(times("Часът е десет и пет.")).toBe(1);
    await waitFor(() => expect(chat.gateway.of("talk.client.transcript")).toHaveLength(1));
    const [filed] = chat.gateway.of("talk.client.transcript");
    const stored: ChatMessage = { role: "assistant", text: String(filed.text), timestamp: Number(filed.timestamp) };
    chat.reads([HELLO, stored]);
    expect(rows()).toEqual([]);
    expect(times("Часът е десет и пет.")).toBe(1);
    fireEvent.click(screen.getByTestId("call-end"));
    chat.reads([HELLO, stored]);
    expect(rows()).toEqual([]);
  });

  it("is interrupted: the light goes out with the voice, and only what was said stays", async () => {
    const chat = mountChat({}, [HELLO]);
    await chat.call();
    piece("Утре ще ", 1_000);
    piece("вали дъжд", 60_000);
    await voice(0.1);
    await waitFor(() => expect(lit()).toBe("Утре ще"));
    await voice(0);
    await waitFor(() => expect(lit()).toBeNull());
    expect(screen.getByTestId("call-words-ahead").textContent).toBe(" вали дъжд");
    chat.hear("assistant", "Утре ще");
    expect(rows()).toEqual(["Утре ще"]);
    await waitFor(() => expect(chat.gateway.of("talk.client.transcript").map(({ text }) => text)).toEqual(["Утре ще"]));
  });

  it("has no moving light with reduced motion", async () => {
    still = true;
    const chat = mountChat({}, [HELLO]);
    await chat.call();
    await voice(0.1);
    await waitFor(() => expect(screen.getByTestId("call-status").textContent).toBe("Speaking"));
    piece("It is ten ", 0);
    piece("past six.", 200);
    await act(() => new Promise((resolve) => { setTimeout(resolve, 300); }));
    expect(rows()).toEqual(["It is ten past six."]);
    expect(document.querySelector("mark")).toBeNull();
    expect(screen.queryByTestId("call-words-ahead")).toBeNull();
  });

  it("keeps its place where the line could not be stored, and goes only with a conversation that is really cleared", async () => {
    const chat = mountChat({}, [HELLO]);
    await chat.call();
    piece("One moment.", 0);
    chat.gateway.request.mockRejectedValue(new Error("down"));
    chat.hear("assistant", "One moment.");
    await waitFor(() => expect(screen.getByRole("alert")).toBeTruthy());
    chat.reads([HELLO, { role: "user", text: "Later.", timestamp: Date.now() + 5_000 }]);
    expect(screen.getByTestId("log").textContent).toMatch(/One moment\..*Later\./);
    chat.clear(true);
    expect(rows()).toEqual(["One moment."]);
    chat.clear();
    expect(rows()).toEqual([]);
  });

  it("is in the call's own conversation, and goes with it", async () => {
    const chat = mountChat({}, [HELLO]);
    await chat.call();
    piece("One moment.", 0);
    chat.openTab("agent:main:other");
    expect(rows()).toEqual([]);
    chat.openTab(KEY);
    expect(rows()).toEqual(["One moment."]);
    fireEvent.click(screen.getByTestId("call-end"));
    expect(rows()).toEqual([]);
  });
});

describe("the full screen of a phone", () => {
  beforeEach(() => { phone = true; interrupt.mockClear(); });

  /** Called from the keyboard: the focus is on the Call button. */
  async function calledByKey() {
    const chat = mountChat();
    (await screen.findByTestId("chat-call")).focus();
    await chat.call();
    return chat;
  }

  it("keeps Tab to itself, starts on the call and not on a button, and Escape does not hang up", async () => {
    await calledByKey();
    const view = screen.getByTestId("call-screen");
    expect(document.activeElement).toBe(view);
    const [first, last] = [screen.getByTestId("call-minimise"), screen.getByTestId("call-mute")];
    fireEvent.keyDown(view, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(last);
    fireEvent.keyDown(last, { key: "Tab" });
    expect(document.activeElement).toBe(first);
    fireEvent.keyDown(first, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(last);
    expect(screen.getByTestId("log").closest("[inert]")).not.toBeNull();
    fireEvent.keyDown(last, { key: "Escape" });
    expect(screen.getByTestId("call-status").textContent).toBe("Say hello");
    expect(mics[0].tracks[0].readyState).toBe("live");
  });

  it("gives the focus back: to the bar while it is small, to where it came from at the end", async () => {
    await calledByKey();
    fireEvent.click(screen.getByTestId("call-minimise"));
    // The Call button waits while a call is up, so it cannot take it.
    expect(document.activeElement).toBe(screen.getByTestId("call-restore"));
    expect(document.querySelector("[inert]")).toBeNull();
    fireEvent.click(screen.getByTestId("call-restore"));
    expect(document.activeElement).toBe(screen.getByTestId("call-screen"));
    fireEvent.click(screen.getByTestId("call-end"));
    await waitFor(() => expect(screen.queryByTestId("call-screen")).toBeNull(), { timeout: 3_000 });
    expect(document.activeElement).toBe(screen.getByTestId("chat-call"));
    expect(document.querySelector("[inert]")).toBeNull();
  });

  it("still takes Space for an interruption of a simple call", async () => {
    readiness = { engine: "simple" };
    mountChat();
    fireEvent.click(await screen.findByTestId("chat-call"));
    await waitFor(() => expect(screen.getByTestId("call-status").textContent).toBe("Listening"));
    fireEvent.keyDown(document.activeElement!, { key: " ", code: "Space" });
    expect(interrupt).toHaveBeenCalledTimes(1);
  });

  it("gives a simple call its first line, with the owner's name (TASK-4243)", async () => {
    readiness = { engine: "simple", callerName: "Ivan" };
    mountChat();
    fireEvent.click(await screen.findByTestId("chat-call"));
    await waitFor(() => expect(firstLine).toMatch(/^.+, Ivan[.!]/));
  });

  it("scrolls what is above End and Mute on a short screen, and never them", async () => {
    readiness = { engine: "simple" };
    mountChat();
    fireEvent.click(await screen.findByTestId("chat-call"));
    const hint = await screen.findByTestId("call-slow-mode");
    const scroller = screen.getByTestId("call-scroll");
    expect(scroller.style.overflowY).toBe("auto");
    expect(scroller.style.minHeight).toBe("0px");
    expect(scroller.contains(hint)).toBe(true);
    for (const id of ["call-end", "call-mute", "call-minimise"]) expect(scroller.contains(screen.getByTestId(id)), id).toBe(false);
  });
});

describe("the desktop card, dragged", () => {
  /** jsdom lays nothing out: the pill is 40 px high and the card 200, in a window of 1000 by 800. */
  beforeEach(() => {
    vi.stubGlobal("innerWidth", 1000);
    vi.stubGlobal("innerHeight", 800);
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(300);
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) { return this.dataset.testid === "call-pill" ? 40 : 200; });
  });
  afterEach(() => { cleanup(); vi.restoreAllMocks(); });

  it.each([
    ["at the bottom edge comes back up with its End button in the window", 790, "600px"],
    ["where the whole card fits comes back in the same place", 300, "300px"],
  ])("small, %s", async (_what, y, top) => {
    const chat = mountChat();
    await chat.call();
    fireEvent.click(screen.getByTestId("call-minimise"));
    const pill = screen.getByTestId("call-pill");
    fireEvent.pointerDown(pill, { button: 0, pointerId: 1, clientX: 0, clientY: 0 });
    fireEvent.pointerMove(pill, { pointerId: 1, clientX: 100, clientY: y });
    fireEvent.pointerUp(pill, { pointerId: 1 });
    expect(pill.style.top).toBe(`${Math.min(y, 760)}px`);
    fireEvent.click(screen.getByTestId("call-restore"));
    const card = screen.getByTestId("call-card");
    expect([card.style.left, card.style.top]).toEqual(["100px", top]);
  });
});

it("the desktop card stays in the window when the line with the minutes makes it taller", async () => {
  vi.stubGlobal("innerWidth", 1000);
  vi.stubGlobal("innerHeight", 800);
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(300);
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) { return this.querySelector('[data-testid="call-time-left"]') ? 220 : 200; });
  const call: CallControls = {
    state: { ...IDLE_CALL, phase: "listening" }, engine: "clawbox-ai-live", fullDuplex: true, sayHello: false, pausesSoon: false, about: null, secondsLeft: null, failure: null, words: createLiveWords(),
    dismissFailure() {}, start() {}, hangUp() {}, hangUpIn() {}, toggleMute() {}, pause() {}, resume() {}, setMinimised() {}, interrupt() {}, outputLevel: () => 0, output: () => null,
    sharing: false, shareScreen() {}, stopSharing() {},
  };
  const { rerender } = render(<CallCard call={call} name="Nova" />);
  const card = screen.getByTestId("call-card");
  fireEvent.pointerDown(card, { button: 0, pointerId: 1, clientX: 0, clientY: 0 });
  fireEvent.pointerMove(card, { pointerId: 1, clientX: 100, clientY: 790 });
  fireEvent.pointerUp(card, { pointerId: 1 });
  expect(card.style.top).toBe("600px");
  rerender(<CallCard call={{ ...call, secondsLeft: 700 }} name="Nova" />);
  expect(card.style.top).toBe("580px");
  vi.restoreAllMocks();
});

describe("the phone's buttons", () => {
  const row = () => screen.getByTestId("call-end").parentElement!.parentElement!;
  const shown = () => Array.from(row().children, (cell) => cell.querySelector("button")?.getAttribute("data-testid"));

  it("stand in the middle as a group, End between Pause and Mute where there is no Speaker", async () => {
    phone = true;
    await mountChat().call();
    expect(shown()).toEqual(["call-pause", "call-end", "call-mute"]);
    expect(row().style.justifyContent).toBe("center");
    // The words may take two lines in some languages: they are one line high all the same.
    const words = () => (screen.getByTestId("call-mute").nextElementSibling as HTMLElement);
    expect([words().textContent, words().style.height]).toEqual(["Mute", "18px"]);
    const before = row().style.cssText;
    fireEvent.click(screen.getByTestId("call-mute"));
    expect([words().textContent, words().style.height]).toEqual(["Unmute", "18px"]);
    expect(row().style.cssText).toBe(before);
  });

  it("are four with a Speaker, in one row", async () => {
    phone = true;
    const device = (deviceId: string, label: string) => ({ kind: "audiooutput", deviceId, label });
    Object.defineProperty(navigator, "mediaDevices", { value: { getUserMedia, enumerateDevices: async () => [device("a", "Earpiece"), device("b", "Speakerphone")] }, configurable: true });
    Object.defineProperty(HTMLMediaElement.prototype, "setSinkId", { value: vi.fn(async () => {}), configurable: true });
    try {
      await mountChat().call();
      await screen.findByTestId("call-speaker");
      expect(shown()).toEqual(["call-speaker", "call-pause", "call-end", "call-mute"]);
      expect(row().style.justifyContent).toBe("center");
    } finally { delete (HTMLMediaElement.prototype as { setSinkId?: unknown }).setSinkId; }
  });
});

describe("Share screen (TASK-4113)", () => {
  const track = () => Object.assign(new FakeMic().tracks[0], { kind: "video" });
  let shown: ReturnType<typeof track>[];
  const canShare = () => {
    shown = [];
    const getDisplayMedia = async () => { shown.push(track()); const own = [shown.at(-1)]; return { getTracks: () => own, getVideoTracks: () => own }; };
    Object.defineProperty(navigator, "mediaDevices", { value: { getUserMedia, getDisplayMedia }, configurable: true });
  };

  it.each([["the desktop", false], ["a phone", true]])("on %s: a button after Mute, and for as long as it is on a clear line with Stop, large and small", async (_where, isPhone) => {
    phone = isPhone;
    canShare();
    await mountChat().call();
    const buttons = () => Array.from(screen.getByTestId(isPhone ? "call-screen" : "call-card").querySelectorAll("button"), (button) => button.dataset.testid);
    expect(buttons()[buttons().indexOf("call-mute") + 1]).toBe("call-share");
    expect(screen.getByTestId("call-share").getAttribute("aria-label")).toBe("Share screen");
    expect(screen.queryByTestId("call-sharing")).toBeNull();
    fireEvent.click(screen.getByTestId("call-share"));
    expect((await screen.findByTestId("call-sharing")).textContent).toBe("You are sharing your screenStop");
    expect(screen.getByTestId("call-share").getAttribute("aria-label")).toBe("Stop sharing");
    fireEvent.click(screen.getByTestId("call-pause"));
    expect(screen.getByTestId("call-sharing").textContent).toContain("Your screen is not seen during the pause");
    fireEvent.click(screen.getByTestId("call-minimise"));
    const small = screen.getByTestId(isPhone ? "call-bar" : "call-pill");
    expect(small.querySelector('[data-testid="call-sharing"]')).toBeTruthy();
    expect(shown[0].readyState).toBe("live");
    fireEvent.click(screen.getByTestId("call-sharing-stop"));
    expect(shown[0].readyState).toBe("ended");
    expect(screen.queryByTestId("call-sharing")).toBeNull();
    expect(screen.getByTestId(isPhone ? "call-bar" : "call-pill")).toBeTruthy();
  });

  it.each<[string, boolean, () => void]>([
    ["a page that is not secure", false, () => { Object.defineProperty(window, "isSecureContext", { value: false, configurable: true }); }],
    ["a phone's browser that has no screen capture", true, () => { Object.defineProperty(navigator, "mediaDevices", { value: { getUserMedia }, configurable: true }); }],
    ["a desktop browser that has none", false, () => { Object.defineProperty(navigator, "mediaDevices", { value: { getUserMedia }, configurable: true }); }],
  ])("is not there on %s", async (_where, isPhone, without) => {
    phone = isPhone;
    canShare();
    const call: CallControls = {
      state: { ...IDLE_CALL, phase: "listening" }, engine: "simple", fullDuplex: false, sayHello: false, pausesSoon: false, about: null, secondsLeft: null, failure: null, words: createLiveWords(),
      dismissFailure() {}, start() {}, hangUp() {}, hangUpIn() {}, toggleMute() {}, pause() {}, resume() {}, setMinimised() {}, interrupt() {}, outputLevel: () => 0, output: () => null,
      sharing: false, shareScreen() {}, stopSharing() {},
    };
    const View = isPhone ? CallScreen : CallCard;
    render(<View call={call} name="Nova" />);
    expect(screen.getByTestId("call-share")).toBeTruthy();
    cleanup();
    without();
    render(<View call={call} name="Nova" />);
    expect(screen.getByTestId("call-mute")).toBeTruthy();
    expect(screen.queryByTestId("call-share")).toBeNull();
  });
});

describe("a pause (TASK-4112)", () => {
  it.each([["the desktop", false], ["a phone", true]])("shows on %s, with Continue in the place of Pause, small and large", async (_where, isPhone) => {
    phone = isPhone;
    const chat = mountChat();
    await chat.call();
    const place = () => Array.from(screen.getByTestId("call-end").closest("div")!.parentElement!.querySelectorAll("button"), (button) => button.dataset.testid);
    const before = place();
    fireEvent.click(screen.getByTestId("call-pause"));
    expect(screen.getByTestId("call-status").textContent).toBe("Paused");
    expect(screen.getByTestId("call-crab").dataset.pose).toBe("paused");
    expect(screen.getByTestId("call-paused-hint").textContent).toBe("Your microphone is off. After a pause of 30 minutes the call ends.");
    // The wake phrase listens with a microphone of its own, once that brings sound.
    for (const listening of ["starting", "press", "silent"] as const) {
      act(() => setWakePage({ listening, phrase: "Hey Claw" }));
      expect(screen.getByTestId("call-paused-hint").textContent).toBe("After a pause of 30 minutes the call ends.");
    }
    act(() => setWakePage({ listening: "listening" }));
    expect(screen.getByTestId("call-paused-hint").textContent).toBe("Listening for “Hey Claw” · After a pause of 30 minutes the call ends.");
    act(() => setWakePage({ listening: "off", phrase: "" }));
    expect(screen.queryByTestId("call-pause")).toBeNull();
    expect(screen.getByTestId("call-resume").getAttribute("aria-label")).toBe("Continue");
    expect(place()).toEqual(before.map((id) => (id === "call-pause" ? "call-resume" : id)));
    expect(screen.getByTestId("call-mute").getAttribute("aria-disabled")).toBe("true");
    expect(mics[0].tracks[0].readyState).toBe("ended");
    // Small, Continue stands where Mute was, which has nothing to mute.
    fireEvent.click(screen.getByTestId("call-minimise"));
    expect(screen.queryByTestId("call-mute")).toBeNull();
    expect(screen.getByTestId(isPhone ? "call-bar" : "call-pill-paused").textContent).toContain("Paused");
    fireEvent.click(screen.getByTestId("call-resume"));
    await waitFor(() => expect(screen.getByTestId("call-mute").getAttribute("aria-disabled")).toBeNull());
    expect(mics).toHaveLength(2);
    expect(screen.queryByTestId("call-resume")).toBeNull();
  });

  it("nobody ends leaves one line in the chat that says why the call is over", async () => {
    const chat = mountChat({}, [{ role: "user", text: "typed before", timestamp: Date.now() - 60_000 }]);
    await chat.call();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      fireEvent.click(screen.getByTestId("call-pause"));
      await act(() => vi.advanceTimersByTimeAsync(CALL_PAUSE_MAX_MS));
      expect(screen.getAllByTestId("call-ended-card")).toHaveLength(1);
      expect(screen.getAllByText("It was paused for 30 minutes, so the call ended.")).toHaveLength(1);
      expect(mics.flatMap((mic) => mic.tracks).every((track) => track.readyState === "ended")).toBe(true);
    } finally { vi.useRealTimers(); }
  });
});

describe("a pause after silence (TASK-4114)", () => {
  const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  /** On a clock of its own from before the call, with what the box says about silence. */
  async function silentCall(box: Partial<CallReadiness>, isPhone = false) {
    vi.useFakeTimers();
    phone = isPhone;
    readiness = box;
    const chat = mountChat({}, [{ role: "user", text: "typed before", timestamp: Date.now() - 60_000 }]);
    await pass(100);
    fireEvent.click(screen.getByTestId("chat-call"));
    await pass(100);
    expect(screen.getByTestId("call-status").textContent).toBe(box.engine === "clawbox-ai-live" ? "Listening" : "Say hello");
    return chat;
  }
  afterEach(() => { vi.useRealTimers(); });

  it.each([[5, false], [10, true]])("after %i minutes shows its sign, pauses, leaves one line in the chat and goes on with Continue", async (silenceMinutes, isPhone) => {
    await silentCall({ silenceMinutes }, isPhone);
    await pass((silenceMinutes - 0.4) * 60_000);
    expect(screen.getByTestId("call-status").textContent).toBe("Pausing soon");
    expect(screen.getByTestId("call-silence-hint").textContent).toBe("Say something or press here, and the call goes on.");
    fireEvent.click(screen.getByTestId("call-minimise"));
    // That was a press, and there is no sign any more.
    expect(screen.queryByText("Pausing soon")).toBeNull();
    await pass((silenceMinutes - 0.4) * 60_000);
    // Small it has room for the words alone.
    expect(screen.getByTestId(isPhone ? "call-bar" : "call-pill-paused").textContent).toContain("Pausing soon");
    expect(screen.queryByTestId("call-silence-line")).toBeNull();
    await pass(0.4 * 60_000 + 1_000);
    expect(screen.getByTestId(isPhone ? "call-bar" : "call-pill-paused").textContent).toContain("Paused");
    expect(mics[0].tracks[0].readyState).toBe("ended");
    await pass(60_000);
    expect(screen.getAllByTestId("call-silence-line").map((line) => line.textContent)).toEqual([`Paused after ${silenceMinutes} minutes of silence`]);
    expect(screen.queryByTestId("call-ended-card")).toBeNull();
    fireEvent.click(screen.getByTestId("call-resume"));
    await pass(1_000);
    expect(mics).toHaveLength(2);
    expect(mics[1].tracks[0].readyState).toBe("live");
    expect(screen.getAllByTestId("call-silence-line")).toHaveLength(1);
  });

  it("puts its line under what was said before it, and the call's card under both; clearing the chat takes it along", async () => {
    const real = doFetch.getMockImplementation()!;
    doFetch.mockImplementation(async (url: URL | string, init?: RequestInit) => {
      if (String(url).endsWith("/clawbox-ai/start")) return Response.json({ id: "lc_1", sdp: "v=0 answer" }, { status: 201 });
      return String(url).includes("/clawbox-ai/") ? Response.json({ live: null }) : real(url, init);
    });
    vi.stubGlobal("RTCPeerConnection", class extends FakePeer { localDescription = { sdp: "v=0 offer" }; constructor() { super(); peers.push(this); } });
    const chat = await silentCall({ engine: "clawbox-ai-live", silenceMinutes: 5 });
    act(() => peers.at(-1)!.event({ type: "session.output_transcript.delta", delta: "Hello there.", start_ms: 0, end_ms: 500 }));
    await pass(5 * 60_000 + 2_000);
    const log = () => screen.getByTestId("log").textContent!;
    expect(log()).toMatch(/Hello there\..*Paused after 5 minutes of silence$/);
    fireEvent.click(screen.getByTestId("call-end"));
    await pass(2_000);
    expect(log()).toMatch(/Paused after 5 minutes of silence.*Call ended/);
    chat.clear();
    expect(screen.queryByTestId("call-silence-line")).toBeNull();
  });

  it("asks for a press and not for a word of somebody who is muted", async () => {
    await silentCall({ silenceMinutes: 5 });
    fireEvent.click(screen.getByTestId("call-mute"));
    await pass(4.6 * 60_000);
    expect(screen.getByTestId("call-status").textContent).toBe("Pausing soon");
    expect(screen.getByTestId("call-silence-hint").textContent).toBe("Press here and the call goes on.");
  });

  it("never comes while it is switched off, and does once Settings switches it on", async () => {
    await silentCall({ silenceMinutes: 0 });
    await pass(20 * 60_000);
    expect(screen.queryByText("Pausing soon")).toBeNull();
    expect(screen.queryByTestId("call-silence-line")).toBeNull();
    expect(mics[0].tracks[0].readyState).toBe("live");
    readiness = { silenceMinutes: 5 };
    act(() => { window.dispatchEvent(new Event(CALL_SETTINGS_CHANGED_EVENT)); });
    await pass(100);
    await pass(5 * 60_000 + 2_000);
    expect(screen.getAllByTestId("call-silence-line")).toHaveLength(1);
  });
});

describe("the Louder button, on the loudspeaker (TASK-4178)", () => {
  it("is as it was left in the last call: each call has its own sound", async () => {
    localStorage.clear();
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
      const next = async () => {
        fireEvent.click(screen.getByTestId("call-end"));
        await waitFor(() => expect((screen.getByTestId("chat-call") as HTMLButtonElement).disabled).toBe(false), { timeout: 4_000 });
        setSinkId.mockClear();
        await chat.call();
      };
      await next();
      expect((await screen.findByTestId("call-speaker")).getAttribute("aria-pressed")).toBe("true");
      await waitFor(() => expect(setSinkId).toHaveBeenLastCalledWith("b"));
      fireEvent.click(screen.getByTestId("call-speaker"));
      await waitFor(() => expect(setSinkId).toHaveBeenLastCalledWith(""));
      await next();
      expect((await screen.findByTestId("call-speaker")).getAttribute("aria-pressed")).toBe("false");
      expect(setSinkId).not.toHaveBeenCalled();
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

describe("a call engine chosen on a page this one has not heard from", () => {
  it("is the one the call uses: no live session, and no microphone for the provider", async () => {
    const chat = mountChat();
    await screen.findByTestId("chat-call");
    readiness = { engine: "simple", preference: "simple" };
    fireEvent.click(screen.getByTestId("chat-call"));
    await waitFor(() => expect(screen.getByTestId("call-status").textContent).toBe("Listening"));
    expect(peers).toHaveLength(0);
    expect(chat.gateway.of("talk.client.create")).toHaveLength(0);
  });

  it("is not swapped for Simple while it cannot be used: the owner reads why", async () => {
    readiness = { engine: "simple" };
    const sendTurn = vi.fn();
    mountChat({ adapter: { sendTurn } as unknown as HarnessAdapter });
    await screen.findByTestId("chat-call");
    readiness = { engine: null, reason: "chatgpt_required", preference: "openclaw-live" };
    fireEvent.click(screen.getByTestId("chat-call"));
    await waitFor(() => expect(document.body.textContent).toContain("Live calls with gpt-live-1.1-codex need ChatGPT sign-in"));
    expect(mics.flatMap((mic) => mic.tracks).every((track) => track.readyState === "ended")).toBe(true);
  });

  it("speaks with the voice that was saved with it", async () => {
    const chat = mountChat();
    await screen.findByTestId("chat-call");
    readiness = { voice: "juniper" };
    await chat.call();
    expect(chat.gateway.of("talk.client.create")[0]).toMatchObject({ voice: "juniper" });
  });

  it("speaks with the voice saved last, also when the box has not picked an engine yet", async () => {
    const chat = mountChat();
    await screen.findByTestId("chat-call");
    readiness = { engine: null, pending: true, voice: "juniper" };
    await chat.call();
    expect(chat.gateway.of("talk.client.create")[0]).toMatchObject({ voice: "juniper" });
  });

  it("is tried itself while the box is still asking its gateway", async () => {
    readiness = { engine: "simple" };
    const chat = mountChat();
    await screen.findByTestId("chat-call");
    readiness = { engine: null, pending: true, preference: "openclaw-live" };
    await chat.call();
    expect(peers).toHaveLength(1);
  });

  it("does not hold a call up when the box gives no answer", async () => {
    const chat = mountChat();
    await screen.findByTestId("chat-call");
    readiness = null;
    await chat.call();
    expect(peers).toHaveLength(1);
  });

  it("refused by the box's own offer route: the call ends, its microphone too", async () => {
    mountChat();
    await screen.findByTestId("chat-call");
    readiness = null;
    const base = doFetch.getMockImplementation()!;
    doFetch.mockImplementation(async (url: URL | string, init?: RequestInit) => (String(url).includes("/realtime/calls") ? Response.json({ error: "off", code: "engine_off" }, { status: 409 }) : base(url, init)));
    fireEvent.click(screen.getByTestId("chat-call"));
    await waitFor(() => expect(document.body.textContent).toContain("Calls need ChatGPT sign-in"));
    expect(mics.flatMap((mic) => mic.tracks).every((track) => track.readyState === "ended")).toBe(true);
  });
});

// TASK-4079.
describe("on Automatic, a live check that said no at the press", () => {
  const SIMPLE = { engine: "simple" as const, available: { "openclaw-live": false, simple: true } };
  const reads = () => doFetch.mock.calls.filter(([url, init]) => String(url).includes("/call/readiness?") && !init?.method).length;
  const told = () => doFetch.mock.calls.filter(([url, init]) => String(url).endsWith("/call/readiness") && init?.method === "POST").map(([, init]) => JSON.parse(String(init.body)));
  const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const status = () => screen.getByTestId("call-status").textContent;
  /** The box's answer at the press, on a page whose button says Simple. */
  async function press(answer: Partial<CallReadiness> | null, button: Partial<CallReadiness> = SIMPLE) {
    vi.useFakeTimers();
    readiness = button;
    const chat = mountChat();
    await pass(0);
    readiness = answer;
    doFetch.mockClear();
    fireEvent.click(screen.getByTestId("chat-call"));
    await pass(0);
    return chat;
  }
  afterEach(() => { vi.useRealTimers(); });

  it.each(["gateway_unreachable", "gateway_unavailable", "sign_in_loading", "gateway_pending"] as const)("(%s) is asked again, and the live call is used when it recovers", async (liveMissing) => {
    const chat = await press({ ...SIMPLE, liveMissing, ...(liveMissing === "gateway_pending" ? { engine: null, pending: true } : {}) });
    expect(screen.getByTestId("call-card").dataset.phase).toBe("connecting");
    readiness = {};
    await pass(1_000);
    expect(status()).toBe("Say hello");
    expect(chat.gateway.of("talk.client.create")).toHaveLength(1);
    expect(told()).toEqual([]);
  });

  it("that never recovers is a simple call within ten seconds, with one line for the log", async () => {
    const chat = await press({ ...SIMPLE, liveMissing: "gateway_unreachable" });
    await pass(8_000);
    expect(screen.getByTestId("call-card").dataset.phase).toBe("connecting");
    await pass(2_000);
    expect(status()).toBe("Listening");
    expect(chat.gateway.of("talk.client.create")).toHaveLength(0);
    expect(told()).toEqual([{ why: "gateway_unreachable" }]);
  });

  it.each<[string, Partial<CallReadiness>, unknown[]]>([
    ["no ChatGPT sign-in", { liveMissing: "no_chatgpt" }, [{ why: "no_chatgpt" }]],
    ["a check the gateway refuses", { liveMissing: "gateway_refused" }, [{ why: "gateway_refused" }]],
    ["the local-only lock", { liveMissing: "cloud_ai_locked" }, [{ why: "cloud_ai_locked" }]],
    ["Hermes", { liveSupported: false }, []],
    ["Simple chosen by name", { preference: "simple" }, []],
  ])("for good (%s) is asked once and the simple call starts at once", async (_why, answer, lines) => {
    await press({ ...SIMPLE, ...answer });
    expect(status()).toBe("Listening");
    expect(reads()).toBe(1);
    expect(told()).toEqual(lines);
  });

  it("at the caller's chat limit is not waited for: the call is refused at once, in the limit's words", async () => {
    const limit = "You have reached your chat limit on this ClawBox: 2 messages a minute. Try again in 42 seconds.";
    await press({ ...SIMPLE, liveMissing: "gateway_unreachable", limit });
    expect(reads()).toBe(1);
    expect(document.body.textContent).toContain(limit);
    expect(mics.flatMap((mic) => mic.tracks).every((track) => track.readyState === "ended")).toBe(true);
    expect(told()).toEqual([]);
  });

  it("is asked again on a box without a simple engine too, and the call is refused only when it never recovers", async () => {
    const none = { engine: null, reason: "no_engine" as const, available: { "openclaw-live": false, simple: false }, liveMissing: "gateway_unreachable" as const };
    const chat = await press(none, {});
    expect(screen.getByTestId("call-card").dataset.phase).toBe("connecting");
    readiness = {};
    await pass(1_000);
    expect(status()).toBe("Say hello");
    expect(chat.gateway.of("talk.client.create")).toHaveLength(1);
    cleanup();
    await press(none, {});
    await pass(10_000);
    expect(screen.getByTestId("call-card").dataset.phase).toBe("error");
    expect(told()).toEqual([]);
  });

  it("that the box did not answer at all goes by what the button knew: asked again, then live", async () => {
    await press(null, { ...SIMPLE, liveMissing: "no_chatgpt" });
    expect(status()).toBe("Listening");
    expect(told()).toEqual([{ why: "no_answer" }]);
    cleanup();
    const chat = await press(null, { ...SIMPLE, liveMissing: "gateway_unreachable" });
    expect(screen.getByTestId("call-card").dataset.phase).toBe("connecting");
    readiness = {};
    await pass(1_000);
    expect(status()).toBe("Say hello");
    expect(chat.gateway.of("talk.client.create")).toHaveLength(1);
  });

  it("without an answer, a live call that does not connect still becomes a simple one", async () => {
    const base = doFetch.getMockImplementation()!;
    doFetch.mockImplementation(async (url: URL | string, init?: RequestInit) => (String(url).includes("/realtime/calls") ? new Response("", { status: 502 }) : base(url, init)));
    await press(null, {});
    await pass(10_000);
    expect(status()).toBe("Listening");
    expect(told()).toEqual([{ why: "connection", detail: "offer 502" }]);
  });

  it("hung up while it is asked again: nothing more is asked, and no call comes after", async () => {
    const chat = await press({ ...SIMPLE, liveMissing: "gateway_unreachable" });
    fireEvent.click(screen.getByTestId("call-end"));
    expect(mics.flatMap((mic) => mic.tracks).every((track) => track.readyState === "ended")).toBe(true);
    readiness = {};
    await pass(15_000);
    expect(reads()).toBe(1);
    expect(mics).toHaveLength(1);
    expect(chat.gateway.of("talk.client.create")).toHaveLength(0);
    expect(screen.queryByTestId("call-card")).toBeNull();
    expect(told()).toEqual([]);
  });
});

describe("the conversation during a call", () => {
  it("cleared by another window: what is said late is refused, and the call ends", async () => {
    readiness = { engine: "simple", clears: 3 };
    const sendTurn = vi.fn(async () => { throw new HarnessError("cleared", "This conversation was cleared."); });
    mountChat({ adapter: { sendTurn } as unknown as HarnessAdapter });
    fireEvent.click(await screen.findByTestId("chat-call"));
    await waitFor(() => expect(screen.getByTestId("call-status").textContent).toBe("Listening"));
    await act(async () => { await say({ text: "too late", idempotencyKey: "k", sessionKey: KEY }).catch(() => {}); });
    expect(sendTurn).toHaveBeenCalledWith(expect.objectContaining({ clears: 3 }));
    expect(mics.flatMap((mic) => mic.tracks).every((track) => track.readyState === "ended")).toBe(true);
  });

  it("goes to its newest line for what is said and for the end, and never while another tab is open", async () => {
    readiness = { engine: "simple" };
    const scrollToBottom = vi.fn();
    const sendTurn = vi.fn(async () => ({ text: "56" }));
    const adapter = { sendTurn } as unknown as HarnessAdapter;
    const chat = mountChat({ adapter, scrollToBottom });
    fireEvent.click(await screen.findByTestId("chat-call"));
    await waitFor(() => expect(screen.getByTestId("call-status").textContent).toBe("Listening"));
    expect(scrollToBottom).not.toHaveBeenCalled();
    const turn = { text: "What is seven times eight?", idempotencyKey: "k", sessionKey: KEY };
    await say(turn);
    expect(sendTurn).toHaveBeenCalledWith(expect.objectContaining({ ...turn, ownRun: true, callerSpeaks: true }));
    expect(scrollToBottom).toHaveBeenCalledTimes(1);
    chat.openTab("agent:main:other");
    await say(turn);
    expect(scrollToBottom).toHaveBeenCalledTimes(1);
    chat.openTab(KEY);
    fireEvent.click(screen.getByTestId("call-end"));
    expect(scrollToBottom).toHaveBeenCalledTimes(2);
  });
});

describe("the end the assistant was asked for", () => {
  it("closes the call on the page that holds it: microphone off, the box told, the ended card in the chat", async () => {
    let end!: () => void;
    const others = doFetch.getMockImplementation()!;
    doFetch.mockImplementation(async (url: URL | string, init?: RequestInit) => {
      if (!String(url).startsWith("/setup-api/call/live")) return others(url, init);
      if (init?.method === "POST") { posted.push(["over", mics[0].tracks[0].readyState]); return Response.json({ ok: true }); }
      return new Promise((resolve) => { end = () => resolve(Response.json({ end: true })); });
    });
    const chat = mountChat();
    await chat.call();
    expect(mics[0].tracks[0].readyState).toBe("live");
    await act(async () => { end(); });
    await waitFor(() => expect(screen.getByTestId("log").textContent).toContain("Call ended"), { timeout: 5_000 });
    expect(mics[0].tracks[0].readyState).toBe("ended");
    expect(posted).toEqual([["over", "ended"]]);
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

  it("never takes another call's rows for its own, and still goes by the clock for rows without an id", () => {
    const row = (id: string | undefined, text: string) => ({ id, role: "user", content: [{ type: "text", text }], provenance: { kind: "realtime_voice" }, timestamp: 20_000 });
    const silent = { voiceSessionId: "vs-1", startedAt: 1_000, durationMs: 5_000 };
    expect(callLinesFromHistory({ messages: [row("voice:vs-2:e1", "The next call.")] }, silent)).toEqual([]);
    expect(callLinesFromHistory({ messages: [row("voice:vs-2:e1", "The next call."), row(undefined, "Mine."), row("m-7", "Mine too.")] }, silent).map((line) => line.text)).toEqual(["Mine.", "Mine too."]);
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
    expect(screen.getByTestId("call-engine-hint").textContent).toContain("signed in with ChatGPT");
    fireEvent.change(screen.getByTestId("call-engine"), { target: { value: "simple" } });
    await waitFor(() => expect(posted).toEqual([{ engine: "simple" }]));
    await waitFor(() => expect((screen.getByTestId("call-voice") as HTMLSelectElement).disabled).toBe(false));
    fireEvent.change(screen.getByTestId("call-voice"), { target: { value: "maple" } });
    await waitFor(() => expect(posted).toEqual([{ engine: "simple" }, { voice: "maple" }]));
  });

  it("lets the owner choose the pause after silence: off, 5 minutes or 10 (TASK-4114)", async () => {
    render(<CallSettings />);
    const select = screen.getByTestId("call-silence") as HTMLSelectElement;
    await waitFor(() => expect(select.disabled).toBe(false));
    expect([...select.options].map((option) => [option.value, option.textContent])).toEqual([["0", "Off"], ["5", "5 minutes"], ["10", "10 minutes"]]);
    expect(select.value).toBe("5");
    readiness = { silenceMinutes: 0 };
    fireEvent.change(select, { target: { value: "0" } });
    await waitFor(() => expect(posted).toEqual([{ silenceMinutes: 0 }]));
    await waitFor(() => expect(select.disabled).toBe(false));
    expect(select.value).toBe("0");
  });

  it("shows what the box holds once a pick is saved: also a change from another tab", async () => {
    render(<CallSettings />);
    const engine = () => (screen.getByTestId("call-engine") as HTMLSelectElement).value;
    await waitFor(() => expect(screen.getByTestId("call-readiness").textContent).toContain("Ready"));
    // The box answers the save, but not yet the question after it: the pick stands.
    let answer!: () => void;
    const asked = new Promise<void>((resolve) => { answer = resolve; });
    const real = doFetch.getMockImplementation()!;
    doFetch.mockImplementation(async (url: URL | string, init?: RequestInit) => {
      if (String(url).includes("/setup-api/call/readiness")) await asked;
      return real(url, init);
    });
    fireEvent.change(screen.getByTestId("call-engine"), { target: { value: "simple" } });
    await waitFor(() => expect((screen.getByTestId("call-engine") as HTMLSelectElement).disabled).toBe(false));
    expect(engine()).toBe("simple");
    readiness = { engine: "simple", preference: "simple" };
    await act(async () => { answer(); });
    await waitFor(() => expect(screen.getByTestId("call-readiness").textContent).toContain("Simple call"));
    expect(engine()).toBe("simple");
    // Another tab chose the live call and another voice; this one asks again.
    readiness = { preference: "openclaw-live", voice: "maple" };
    act(() => { window.dispatchEvent(new Event(CALL_SETTINGS_CHANGED_EVENT)); });
    await waitFor(() => expect(screen.getByTestId("call-readiness").textContent).toContain("Live call"));
    expect(engine()).toBe("openclaw-live");
    expect((screen.getByTestId("call-voice") as HTMLSelectElement).value).toBe("maple");
  });

  it.each([
    ["was not saved", {}, "auto", true],
    ["was saved, and only the answer was lost", { preference: "simple", engine: "simple" }, "simple", false],
  ] as const)("asks the box again after a failed save: the choice %s", async (_what, holds, shown, alert) => {
    render(<CallSettings />);
    await waitFor(() => expect(screen.getByTestId("call-readiness").textContent).toContain("Ready"));
    const real = doFetch.getMockImplementation()!;
    let asked = 0;
    doFetch.mockImplementation(async (url: URL | string, init?: RequestInit) => {
      if (String(url).includes("/setup-api/call/settings")) { readiness = holds; throw new TypeError("network"); }
      if (String(url).includes("/setup-api/call/readiness")) asked++;
      return real(url, init);
    });
    fireEvent.change(screen.getByTestId("call-engine"), { target: { value: "simple" } });
    await waitFor(() => expect(asked).toBe(1));
    await waitFor(() => expect((screen.getByTestId("call-engine") as HTMLSelectElement).value).toBe(shown));
    await waitFor(() => expect(screen.queryByRole("alert") !== null).toBe(alert));
  });

  it("says why there is no Call button", async () => {
    readiness = { engine: null, reason: "chatgpt_required", available: { "openclaw-live": false, simple: false } };
    insecurePage();
    render(<CallSettings />);
    await waitFor(() => expect(screen.getByTestId("call-readiness").textContent).toContain("need ChatGPT sign-in"));
    expect(screen.getByTestId("call-insecure").textContent).toContain("https");
  });

  it("shows the minutes of live calls through ClawBox AI and lets the owner choose them, only on a box whose service has them", async () => {
    const values = () => [...screen.getByTestId("call-engine").querySelectorAll("option")].map((option) => option.value);
    const clawboxAi = { available: true, reason: null, resetsAt: null, planSeconds: 780, creditSeconds: 3_000, nextCallSeconds: 2_000, call: null };
    readiness = { engine: "clawbox-ai-live", clawboxAi };
    const { unmount } = render(<CallSettings />);
    await waitFor(() => expect(screen.getByTestId("call-clawbox-ai").textContent).toBe("Live calls through ClawBox AI: 13 min left. Your credits cover 50 min more."));
    expect(screen.getByTestId("call-readiness").textContent).toBe("Ready. A call would use: Live call (ClawBox AI).");
    expect(values()).toEqual(["auto", "openclaw-live", "clawbox-ai-live", "simple"]);
    fireEvent.change(screen.getByTestId("call-engine"), { target: { value: "clawbox-ai-live" } });
    await waitFor(() => expect(posted).toEqual([{ engine: "clawbox-ai-live" }]));
    unmount();

    // Used up: said in words, and no longer offered as a choice.
    readiness = { engine: "simple", clawboxAi: { ...clawboxAi, available: false, reason: "limit", resetsAt: "2026-12-31T09:00:00.000Z" } };
    const used = render(<CallSettings />);
    await waitFor(() => expect(screen.getByTestId("call-clawbox-ai").textContent).toBe("Your live call minutes for this week are used up. They come back on December 31."));
    expect(values()).toEqual(["auto", "openclaw-live", "simple"]);
    // Automatic could not use it, so its hints do not name it.
    expect(document.body.textContent).not.toContain("through ClawBox AI while");
    expect(document.body.textContent).not.toContain("a voice of their own");
    used.unmount();

    // A service in trouble is no news to an owner who did not choose it.
    for (const none of [undefined, null, { ...clawboxAi, available: false, reason: "try_later" as const }]) {
      readiness = { clawboxAi: none };
      const today = render(<CallSettings />);
      await waitFor(() => expect(screen.getByTestId("call-readiness").textContent).toContain("Ready"));
      expect(document.body.textContent).not.toContain("ClawBox AI");
      expect(values()).toEqual(["auto", "openclaw-live", "simple"]);
      today.unmount();
    }
  });

  it("does not show a saved ClawBox AI choice as one while the box is local-only", async () => {
    readiness = { engine: "simple", preference: "clawbox-ai-live", locked: true };
    render(<CallSettings />);
    await waitFor(() => expect(screen.getByTestId("call-readiness").textContent).toContain("Simple call"));
    const select = screen.getByTestId("call-engine") as HTMLSelectElement;
    expect([select.value, [...select.options].map((option) => option.value)]).toEqual(["simple", ["auto", "openclaw-live", "simple"]]);
    expect(document.body.textContent).not.toContain("ClawBox AI");
  });

  it("does not offer the live call where it can never work", async () => {
    readiness = { engine: "simple", liveSupported: false, assistantName: null, available: { "openclaw-live": false, simple: true } };
    render(<CallSettings />);
    // Not promised before the box has answered either.
    expect(screen.queryByTestId("call-engine-hint")).toBeNull();
    await waitFor(() => expect(screen.queryByTestId("call-voice")).toBeNull());
    expect(screen.getByTestId("call-engine-hint").textContent).toBe("Automatic uses the simple call on this ClawBox.");
    expect([...screen.getByTestId("call-engine").querySelectorAll("option")].map((option) => option.value)).toEqual(["auto", "simple"]);
  });
});

it.each([["is reset by another window", "r2", 0], ["is still the same", "r1", 1]])("a request still on its way when the owner hangs up, and the conversation %s", async (_what, revision, sent) => {
  readiness = { engine: "clawbox-ai-live" };
  const usual = doFetch.getMockImplementation()!;
  doFetch.mockImplementation(async (url: URL | string, init?: RequestInit) => {
    const path = String(url);
    if (path.endsWith("/clawbox-ai/start")) return Response.json({ id: "lc_1", sdp: "v=0 answer" }, { status: 201 });
    return path.includes("/clawbox-ai/") ? Response.json({}) : usual(url, init);
  });
  const sendTurn = vi.fn(async () => ({ text: "", acknowledgedOnly: true }));
  // As the gateway does it: a reset keeps the session's id.
  let lifecycleRevision = "r1";
  const request = vi.fn(async (method: string) => (method === "chat.history" ? { sessionId: "s-1", sessionInfo: { lifecycleRevision }, messages: [] } : {}));
  const chat = mountChat({ adapter: { sendTurn } as unknown as HarnessAdapter, request });
  await chat.call();
  expect(request).toHaveBeenCalledWith("chat.history", { sessionKey: KEY, limit: 1 });
  act(() => {
    peers[0].event({ type: "session.input_transcript.delta", delta: "How much space is left on the disk of this computer?", start_ms: 0, end_ms: 900 });
    peers[0].event({ type: "session.delegation.created", delegation: { id: "d1", target: "client" } });
  });
  lifecycleRevision = revision;
  fireEvent.click(screen.getByTestId("call-end"));
  await waitFor(() => expect(request.mock.calls.filter(([method]) => method === "chat.history").length).toBeGreaterThan(1), { timeout: 4_000 });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
  expect(sendTurn).toHaveBeenCalledTimes(sent);
});
