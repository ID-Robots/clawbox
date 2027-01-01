/**
 * The bell in the chat header (TASK-3972): everything that waits on the person,
 * from any of their chats, in both chat surfaces.
 *
 * The fake gateway speaks the core's own shapes: `QuestionRecordSchema` for
 * `question.requested` and `question.list`, the narrow `{id, status}` of
 * `question.resolved`, and the `{sessionKey, approval}` envelope of
 * `session.approval`. It broadcasts to the owner's socket as the real one does:
 * every question on the box, whoever's chat it was asked in.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@/tests/helpers/test-utils";
import ChatPopup from "@/components/ChatPopup";
import ChatApp from "@/components/ChatApp";
import { I18nProvider } from "@/lib/i18n";
import { resetHarnessCache } from "@/lib/client-harness";
import { CHAT_MOBILE_BACK, runMobileBack } from "@/lib/mobile-back";
import { _resetBoxClockForTests, noteBoxClock } from "@/lib/box-clock";
import { formatTimeLeft, isTimeSensitive, ownChatOf, requestText, useChatApprovals, type ChatRequest } from "@/lib/chat-requests";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const MAIN = "agent:main:main";
const TAB = "agent:main:clawbox-abcdefabcdef";
const ANNA_MAIN = "agent:main:clawbox-user-anna";
const ANNA_TAB = "agent:main:clawbox-utab-0123456789ab-anna";
const TABS = [{ key: TAB, label: "Lisbon trip", createdAt: 1 }];
const MINUTE = 60_000;

let nextId = 0;
function question(sessionKey: string | undefined, over: Record<string, unknown> = {}, windowMs = 15 * MINUTE) {
  nextId += 1;
  const now = Date.now();
  return {
    id: `ask_${nextId}`,
    questions: [{ questionId: "q", header: "", question: `Question ${nextId}?`, options: [{ label: "Yes" }, { label: "No" }], isOther: true }],
    ...(sessionKey === undefined ? {} : { sessionKey }),
    createdAtMs: now,
    expiresAtMs: now + windowMs,
    status: "pending",
    ...over,
  };
}

const asked = (record: { id: string }, text: string) => ({ ...record, questions: [{ questionId: "q", question: text, options: [], isOther: true }] });

let sent: Array<{ method: string; params: Record<string, unknown> }> = [];
let sockets: FakeGatewayWs[] = [];
let listed: unknown[] = [];
let mainKey = MAIN;
/** The pending approvals each chat's subscribe answers with. */
let approvals: Record<string, unknown[]> = {};
/** How many of the bell's own subscribes the gateway refuses, and with what. */
let refusals = 0;
let refusal: Record<string, unknown> = {};
/** A chat whose transcript is slow, and the answers that wait for it. */
let slowChat = "";
let slowAnswers: Array<() => void> = [];
/** The chat on screen: its own subscribe refused, or held back with what it says by then. */
let refusedChat = "";
let heldChat = "";
let heldReads: Array<(pending: unknown[]) => void> = [];
/** The gateway is there and does not greet yet. */
let greet: ((go: () => void) => void) = (go) => { setTimeout(go, 0); };

class FakeGatewayWs {
  static readonly OPEN = 1;
  readyState = FakeGatewayWs.OPEN;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(public url: string) {
    sockets.push(this);
    greet(() => this.emit({ type: "event", event: "connect.challenge", payload: { nonce: "n" } }));
  }
  send(raw: string) {
    const { id, method, params = {} } = JSON.parse(raw) as { id: string; method: string; params?: Record<string, unknown> };
    sent.push({ method, params });
    if (params.subscriptionId !== undefined && method === "sessions.messages.subscribe" && refusals > 0) {
      refusals -= 1;
      setTimeout(() => this.emit({ type: "res", id, ok: false, error: refusal }), 0);
      return;
    }
    if (params.includeApprovals && params.subscriptionId === undefined && params.key === refusedChat) {
      setTimeout(() => this.emit({ type: "res", id, ok: false, error: { code: "INVALID_REQUEST", message: "refused" } }), 0);
      return;
    }
    if (params.includeApprovals && params.subscriptionId === undefined && params.key === heldChat) {
      heldReads.push((pending) => this.emit({ type: "res", id, ok: true, payload: { subscribed: true, approvalReplay: { approvals: pending, truncated: false } } }));
      return;
    }
    const answer = method === "connect" ? { snapshot: { sessionDefaults: { mainSessionKey: mainKey } } }
      : method === "chat.history" ? { messages: [{ role: "assistant", content: [{ type: "text", text: `Transcript of ${String(params.sessionKey)}` }], timestamp: 500 }] }
      : method === "question.list" ? { questions: listed }
      : method === "question.resolve" ? { status: "answered", answers: { answers: { q: ["Yes"] } } }
      : method === "sessions.messages.subscribe" ? { subscribed: true, approvalReplay: { approvals: approvals[String(params.key)] ?? [], truncated: false } }
      : {};
    const reply = () => this.emit({ type: "res", id, ok: true, payload: answer });
    if (method === "chat.history" && params.sessionKey === slowChat) slowAnswers.push(reply);
    else setTimeout(reply, 0);
  }
  close() {}
  emit(data: unknown) { this.onmessage?.({ data: JSON.stringify(data) } as MessageEvent); }
}

/** Every chime started, by any page of this browser. */
let chimes = 0;
let audioAllowed = true;
class FakeAudioContext {
  state = audioAllowed ? "running" : "suspended";
  currentTime = 0;
  destination = {};
  resume = () => new Promise<void>(() => {});
  close = async () => {};
  createGain = () => ({ gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect() {} });
  createOscillator = () => ({ type: "", frequency: { setValueAtTime() {} }, connect() {}, start: () => { chimes += 1; }, stop() {} });
}

function event(name: string, payload: unknown) {
  act(() => { for (const socket of sockets) socket.emit({ type: "event", event: name, payload }); });
}
const raise = (record: unknown) => event("question.requested", record);
const settle = (ms = 250) => act(() => new Promise((resolve) => setTimeout(resolve, ms)));
const count = () => Number(screen.getByTestId("chat-request-bell").getAttribute("data-count"));
const rows = () => screen.getAllByTestId("chat-request-row");
const openList = () => { fireEvent.click(screen.getByTestId("chat-request-bell")); return screen.getByTestId("chat-request-list"); };

let boxTabs: unknown[] = TABS;
function installBox() {
  vi.stubGlobal("WebSocket", FakeGatewayWs as unknown as typeof WebSocket);
  vi.stubGlobal("AudioContext", FakeAudioContext);
  vi.stubGlobal("fetch", vi.fn(async (input: unknown) => {
    const url = String(input);
    const body = url.includes("/setup-api/gateway/ws-config") ? { token: "t", wsUrl: "ws://localhost/gw" }
      : url.includes("/setup-api/harness/active") ? { active: "openclaw", edition: "openclaw" }
      : url.includes("/setup-api/chat/model") ? { options: [], activeOptionId: "" }
      : url.includes("/setup-api/chat/tabs") ? { tabs: boxTabs }
      : {};
    return { ok: true, json: async () => body };
  }));
}
beforeEach(() => {
  sent = [];
  sockets = [];
  listed = [];
  approvals = {};
  refusals = 0;
  slowChat = "";
  slowAnswers = [];
  refusedChat = "";
  heldChat = "";
  heldReads = [];
  greet = (go) => { setTimeout(go, 0); };
  mainKey = MAIN;
  boxTabs = TABS;
  chimes = 0;
  audioAllowed = true;
  resetHarnessCache();
  _resetBoxClockForTests();
  window.localStorage.clear();
  window.sessionStorage.clear();
  window.localStorage.setItem("clawbox-chat-tabs", JSON.stringify({ tabs: TABS, active: null, closed: [], seenActiveAt: 0 }));
  installBox();
});
afterEach(() => {
  vi.unstubAllGlobals();
  resetHarnessCache();
});

const SURFACES = {
  popup: () => <ChatPopup isOpen onClose={() => {}} />,
  page: () => <ChatApp />,
};
async function mount(ui: React.ReactElement, transcript = mainKey) {
  const view = render(<I18nProvider>{ui}</I18nProvider>);
  await screen.findByText(`Transcript of ${transcript}`);
  // The box's tab list, which the page reads after it connects.
  await settle(30);
  return view;
}

describe.each(["popup", "page"] as const)("the bell in the %s", (surface) => {
  const mountSurface = () => mount(SURFACES[surface]());

  it("is quiet with nothing open: no number, and a list that says so", async () => {
    await mountSurface();
    const bell = screen.getByTestId("chat-request-bell");
    expect(bell.textContent).toBe("notifications");
    await waitFor(() => expect(bell.getAttribute("aria-label")).toBe("Nothing is waiting for you"));
    expect(within(openList()).getByText("Nothing is waiting for you")).toBeTruthy();
  });

  it("counts the open requests of several chats, and drops each at once when it is answered, cancelled or expires", async () => {
    await mountSurface();
    const [here, there, cancelled] = [question(MAIN), question(TAB), question(TAB)];
    const lapsing = question(MAIN, {}, 400);
    for (const record of [here, there, cancelled, lapsing]) raise(record);
    expect(count()).toBe(4);
    expect(screen.getByTestId("chat-request-bell").getAttribute("aria-label")).toBe("Waiting for you: 4");

    event("question.resolved", { id: there.id, status: "answered", answers: { answers: { q: ["Yes"] } } });
    expect(count()).toBe(3);
    event("question.resolved", { id: cancelled.id, status: "cancelled" });
    expect(count()).toBe(2);
    await settle(450);
    await waitFor(() => expect(count()).toBe(1));

    // Answered on its own card, before the gateway's event says so.
    fireEvent.click(screen.getAllByTestId("chat-ask-user-option").find((el) => el.getAttribute("data-option-label") === "Yes")!);
    await waitFor(() => expect(count()).toBe(0));
  });

  it("restores the list from question.list on a load and a reconnect, without what ended meanwhile", async () => {
    const [kept, ended] = [question(MAIN), question(TAB)];
    listed = [kept, ended];
    await mountSurface();
    await waitFor(() => expect(count()).toBe(2));

    listed = [kept];
    act(() => sockets[0].onclose?.());
    await waitFor(() => expect(sockets.length).toBeGreaterThan(1), { timeout: 8000 });
    await waitFor(() => expect(count()).toBe(1));
  });

  it("drops an approval that ended while it was away, on a gateway that names no main chat", async () => {
    mainKey = "";
    await mount(SURFACES[surface](), "main");
    event("session.approval", { sessionKey: MAIN, phase: "pending", approval: approval("ap_1") });
    expect(count()).toBe(1);
    act(() => sockets[0].onclose?.());
    await waitFor(() => expect(sockets.length).toBeGreaterThan(1), { timeout: 8000 });
    await waitFor(() => expect(count()).toBe(0));
  });

  it("never lists or counts a request of another person's chat, or one of no known chat", async () => {
    listed = [question(ANNA_MAIN), question(ANNA_TAB)];
    await mountSurface();
    for (const key of [ANNA_MAIN, ANNA_TAB, "agent:main:telegram:12345", "agent:main:cron:nightly", "", undefined]) raise(question(key, {}, 2 * MINUTE));
    event("session.approval", { sessionKey: ANNA_TAB, phase: "pending", approval: approval("ap_anna") });
    await settle();
    expect(count()).toBe(0);
    expect(chimes).toBe(0);
    openList();
    expect(screen.queryAllByTestId("chat-request-row")).toHaveLength(0);
  });

  it("keeps the owner's requests, and another person's, from a ClawBox user's bell", async () => {
    mainKey = ANNA_MAIN;
    boxTabs = [{ key: ANNA_TAB, label: "Anna's tab", createdAt: 1 }];
    window.localStorage.setItem("clawbox-chat-tabs:user:anna", JSON.stringify({ tabs: boxTabs, active: null, closed: [], seenActiveAt: 0 }));
    await mount(surface === "popup" ? <ChatPopup isOpen onClose={() => {}} chatUser="anna" /> : <ChatApp chatUser="anna" />);
    for (const key of [MAIN, TAB, "agent:main:clawbox-user-ann", "agent:main:clawbox-utab-0123456789ab-bob"]) raise(question(key));
    expect(count()).toBe(0);
    raise(question(ANNA_MAIN));
    raise(question(ANNA_TAB));
    expect(count()).toBe(2);
    expect(openList().textContent).toContain("Anna's tab");
  });

  it("plays one sound for a live request of five minutes or less, and none for a longer, a replayed or a muted one", async () => {
    const replayed = question(MAIN, {}, 5 * MINUTE);
    listed = [replayed];
    await mountSurface();
    raise(replayed);
    raise(question(MAIN, {}, 5 * MINUTE + 1));
    await settle();
    expect(chimes).toBe(0);

    const urgent = question(TAB, {}, 5 * MINUTE);
    raise(urgent);
    raise(urgent);
    await settle();
    expect(chimes).toBe(1);

    openList();
    const mute = screen.getByTestId("chat-request-sound");
    expect(mute.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(mute);
    expect(mute.getAttribute("aria-checked")).toBe("false");
    raise(question(MAIN, {}, MINUTE));
    await settle();
    fireEvent.click(mute);
    await settle();
    expect(chimes).toBe(1);
    expect(count()).toBe(4);
  });

  it("stays silent, and still shows the request, when the browser blocks sound", async () => {
    audioAllowed = false;
    await mountSurface();
    raise(question(MAIN, {}, MINUTE));
    await settle(500);
    expect(chimes).toBe(0);
    expect(count()).toBe(1);
  });

  it("lists the urgent ones first, by chat and time left, and never a raw directive line", async () => {
    await mountSurface();
    raise(asked(question(MAIN), "MEDIA:/tmp/a.png\nWhich logo?"));
    raise(asked(question(TAB, {}, 2 * MINUTE), "**Deploy** now?\nMore words"));
    const list = openList();
    const [first, second] = rows();
    expect(first.getAttribute("data-urgent")).toBe("true");
    expect(first.textContent).toMatch(/^Deploy now\?UrgentLisbon trip(2:00|1:5\d) left$/);
    expect(second.textContent).toMatch(/^Picture · Which logo\?ClawBox(15:00|14:5\d) left$/);
    expect(list.textContent).not.toContain("MEDIA:");
  });

  it("works from the keyboard, and closes on Escape and on a press outside", async () => {
    await mountSurface();
    raise(question(MAIN));
    raise(question(TAB));
    const bell = screen.getByTestId("chat-request-bell");
    expect(bell.getAttribute("aria-expanded")).toBe("false");
    // Past the moment in which the chat, just opened, takes the focus for its composer.
    await settle(150);
    openList();
    expect(bell.getAttribute("aria-expanded")).toBe("true");
    await waitFor(() => expect(document.activeElement).toBe(rows()[0]));
    fireEvent.keyDown(rows()[0], { key: "ArrowDown" });
    expect(document.activeElement).toBe(rows()[1]);
    fireEvent.keyDown(rows()[1], { key: "Escape" });
    expect(screen.queryByTestId("chat-request-list")).toBeNull();
    expect(document.activeElement).toBe(bell);

    openList();
    const last = screen.getByTestId("chat-request-sound");
    act(() => last.focus());
    fireEvent.keyDown(last, { key: "Tab" });
    expect(screen.queryByTestId("chat-request-list")).toBeNull();
    expect(document.activeElement).toBe(bell);

    openList();
    fireEvent.pointerDown(document.body);
    expect(screen.queryByTestId("chat-request-list")).toBeNull();
  });

  it("lists the approvals of a chat that is not on screen, and drops a decided one", async () => {
    approvals = { [TAB]: [approval("ap_1")] };
    await mountSurface();
    await waitFor(() => expect(count()).toBe(1));
    event("session.approval", { sessionKey: MAIN, phase: "pending", approval: approval("ap_2") });
    expect(count()).toBe(2);
    expect(openList().textContent).toContain("rm -rf ./build");
    event("session.approval", { sessionKey: TAB, phase: "terminal", approval: { ...approval("ap_1"), status: "denied", decision: "deny" } });
    expect(count()).toBe(1);
  });

  it("asks again for a chat's approvals while the agent is starting", async () => {
    refusal = { code: "UNAVAILABLE", message: "Agent main has not completed startup inspection and preparation" };
    refusals = 1;
    approvals = { [TAB]: [approval("ap_1")] };
    await mountSurface();
    await waitFor(() => expect(count()).toBe(1), { timeout: 5000 });
  });

  it("finds the approval of a chat opened on another device since", async () => {
    await mountSurface();
    const fresh = "agent:main:clawbox-dddddddddddd";
    boxTabs = [...TABS, { key: fresh, label: "From the phone", createdAt: 2 }];
    approvals = { [fresh]: [approval("ap_9")] };
    act(() => { window.dispatchEvent(new Event("focus")); });
    await waitFor(() => expect(count()).toBe(1));
  });

  it("closes the list, and nothing else, on a phone's Back", async () => {
    vi.stubGlobal("innerWidth", 390);
    await mountSurface();
    expect(runMobileBack(CHAT_MOBILE_BACK)).toBe(false);
    openList();
    act(() => { expect(runMobileBack(CHAT_MOBILE_BACK)).toBe(true); });
    expect(screen.queryByTestId("chat-request-list")).toBeNull();
    expect(runMobileBack(CHAT_MOBILE_BACK)).toBe(false);
  });

  it("asks the box for its tabs when a request comes from one opened since", async () => {
    await mountSurface();
    const fresh = "agent:main:clawbox-ffffffffffff";
    boxTabs = [...TABS, { key: fresh, label: "From the phone", createdAt: 2 }];
    raise(question(fresh));
    await waitFor(() => expect(count()).toBe(1));
    expect(openList().textContent).toContain("From the phone");
  });

  it("asks again when the box does not list that tab yet", async () => {
    await mountSurface();
    const fresh = "agent:main:clawbox-eeeeeeeeeeee";
    raise(question(fresh));
    await settle();
    expect(count()).toBe(0);
    boxTabs = [...TABS, { key: fresh, label: "From the phone", createdAt: 2 }];
    await waitFor(() => expect(count()).toBe(1), { timeout: 5000 });
  });

  it("asks again as often for a tab with several requests as for one", async () => {
    const fresh = "agent:main:clawbox-eeeeeeeeeeee";
    await mountSurface();
    await settle();
    // Together, as one replay brings them.
    const records = [question(fresh), question(fresh), question(fresh)];
    act(() => { for (const payload of records) sockets.at(-1)!.emit({ type: "event", event: "question.requested", payload }); });
    await settle();
    expect(count()).toBe(0);
    boxTabs = [...TABS, { key: fresh, label: "From the phone", createdAt: 2 }];
    await waitFor(() => expect(count()).toBe(3), { timeout: 5000 });
  });

  it("runs a request out on the box's clock, not the browser's", async () => {
    await mountSurface();
    // The box is twenty minutes behind this browser.
    const lag = 20 * MINUTE;
    noteBoxClock({ headers: { get: () => new Date(Date.now() - lag).toUTCString() } }, Date.now());
    const record = question(MAIN, {}, 2 * MINUTE);
    raise({ ...record, createdAtMs: record.createdAtMs - lag, expiresAtMs: record.expiresAtMs - lag });
    expect(count()).toBe(1);
    openList();
    expect(rows()[0].textContent).toMatch(/(2:0\d|1:5\d) left/);
  });

  it("keeps the focus in the list when the row that has it goes", async () => {
    await mountSurface();
    await settle(150);
    const record = question(MAIN);
    raise(record);
    openList();
    await waitFor(() => expect(document.activeElement).toBe(rows()[0]));
    event("question.resolved", { id: record.id, status: "answered" });
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId("chat-request-sound")));
  });
});

function approval(id: string) {
  return {
    id,
    status: "pending",
    createdAtMs: Date.now(),
    expiresAtMs: Date.now() + 10 * MINUTE,
    presentation: { kind: "exec", commandText: "rm -rf ./build", allowedDecisions: ["allow-once", "deny"] },
  };
}

describe("a row of the bell's list", () => {
  it("opens another tab at its card", async () => {
    const record = question(TAB);
    await mount(SURFACES.popup());
    listed = [record];
    raise(record);
    expect(screen.queryByTestId("chat-ask-user")).toBeNull();
    openList();
    fireEvent.click(rows()[0]);
    expect(screen.queryByTestId("chat-request-list")).toBeNull();
    await screen.findByText(`Transcript of ${TAB}`);
    const card = await screen.findByTestId("chat-ask-user");
    expect(card.getAttribute("data-question-id")).toBe(record.id);
    await waitFor(() => expect(document.activeElement).toBe(card));
    // The chat goes to its newest line after that: the card is put back.
    const transcript = card.closest<HTMLElement>(".chat-transcript")!;
    vi.spyOn(card, "getBoundingClientRect").mockImplementation(() => ({ top: 500 - transcript.scrollTop }) as DOMRect);
    transcript.scrollTop = 900;
    act(() => screen.getByRole("textbox", { name: /message/i }).focus());
    await waitFor(() => expect(transcript.scrollTop).toBe(488));
    expect(document.activeElement).toBe(card);
    // Until the reader moves.
    fireEvent.wheel(transcript);
    transcript.scrollTop = 900;
    await settle();
    expect(transcript.scrollTop).toBe(900);
    // Answering stays in the card: opening it answered nothing.
    expect(sent.filter((frame) => frame.method === "question.resolve")).toHaveLength(0);
    expect(count()).toBe(1);
  });

  it("leaves the focus alone when the reader did something else before the card was there", async () => {
    const record = question(TAB);
    await mount(SURFACES.popup());
    raise(record);
    openList();
    fireEvent.click(rows()[0]);
    await screen.findByText(`Transcript of ${TAB}`);
    const composer = screen.getByRole("textbox", { name: /message/i });
    act(() => composer.focus());
    fireEvent.keyDown(composer, { key: "h" });
    // The card, only now: a conversation that was slow to load.
    const card = document.createElement("div");
    card.setAttribute("data-question-id", record.id);
    document.querySelector(".chat-transcript")!.append(card);
    await settle(400);
    expect(document.activeElement).toBe(composer);
  });

  it.each([true, false])("leaves the focus to a reader who typed while the transcript loaded: %s", async (typed) => {
    const record = question(TAB);
    await mount(SURFACES.popup());
    listed = [record];
    slowChat = TAB;
    raise(record);
    openList();
    fireEvent.click(rows()[0]);
    await waitFor(() => expect(slowAnswers.length).toBeGreaterThan(0));
    const composer = screen.getByRole("textbox", { name: /message/i });
    act(() => composer.focus());
    if (typed) fireEvent.keyDown(composer, { key: "h" });
    act(() => { for (const answer of slowAnswers) answer(); });
    await screen.findByText(`Transcript of ${TAB}`);
    const card = await screen.findByTestId("chat-ask-user");
    await settle(400);
    expect(document.activeElement).toBe(typed ? composer : card);
  });

  it("goes to the card of the chat on screen", async () => {
    await mount(SURFACES.page());
    raise(question(MAIN));
    openList();
    fireEvent.click(rows()[0]);
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId("chat-ask-user")));
  });

  it.each(["popup", "page"] as const)("stops looking for the card when the chat goes away: %s", async (surface) => {
    await mount(SURFACES[surface]());
    raise(question(MAIN));
    openList();
    fireEvent.click(rows()[0]);
    const looks = vi.spyOn(document, "querySelectorAll");
    const looked = () => looks.mock.calls.filter(([selector]) => selector.includes("[data-question-id]")).length;
    await waitFor(() => expect(looked()).toBeGreaterThan(0));
    cleanup();
    looks.mockClear();
    await settle(400);
    expect(looked()).toBe(0);
  });

  it("on the full page, hands another chat's request to the desktop's chat, which opens it", async () => {
    const record = question(TAB);
    const assign = vi.fn();
    vi.stubGlobal("location", { ...window.location, assign, href: window.location.href });
    await mount(SURFACES.page());
    raise(record);
    openList();
    fireEvent.click(rows()[0]);
    expect(assign).toHaveBeenCalledWith("/");
    cleanup();
    vi.unstubAllGlobals();
    installBox();
    listed = [record];
    const opened = vi.fn();
    window.addEventListener("clawbox:open-chat", opened);
    render(<I18nProvider>{SURFACES.popup()}</I18nProvider>);
    await waitFor(() => expect(document.activeElement?.getAttribute("data-question-id")).toBe(record.id), { timeout: 5000 });
    expect(opened).toHaveBeenCalledTimes(1);
    window.removeEventListener("clawbox:open-chat", opened);
  });
});

describe("the bell and the chat that comes on screen", () => {
  const openTab = async (name: RegExp, key: string) => {
    fireEvent.click(screen.getAllByTestId("chat-tab").find((tab) => name.test(tab.textContent ?? ""))!);
    await screen.findByText(`Transcript of ${key}`);
  };

  it("keeps a known approval when that chat's own read is refused", async () => {
    approvals = { [TAB]: [approval("ap_1")] };
    refusedChat = TAB;
    await mount(SURFACES.popup());
    await waitFor(() => expect(count()).toBe(1));
    await openTab(/Lisbon/, TAB);
    await settle(50);
    expect(count()).toBe(1);
  });

  it("lets no older read of a chat that was left take a newer approval out", async () => {
    heldChat = TAB;
    await mount(SURFACES.popup());
    await openTab(/Lisbon/, TAB);
    await waitFor(() => expect(heldReads).toHaveLength(1));
    approvals = { [TAB]: [approval("ap_1")] };
    await openTab(/^(?!.*Lisbon)/, MAIN);
    await waitFor(() => expect(count()).toBe(1));
    act(() => heldReads[0]([]));
    await settle(50);
    expect(count()).toBe(1);
  });

  describe("handed over from the full page", () => {
    const fresh = "agent:main:clawbox-cccccccccccc";
    const handOver = (record: { id: string }) => window.sessionStorage.setItem("clawbox-chat-open-request", JSON.stringify({ id: record.id, kind: "question", chatKey: fresh }));

    it("waits for a chat that only the box lists yet", async () => {
      const record = question(fresh);
      listed = [record];
      handOver(record);
      boxTabs = [...TABS, { key: fresh, label: "From the phone", createdAt: 2 }];
      render(<I18nProvider>{SURFACES.popup()}</I18nProvider>);
      await screen.findByText(`Transcript of ${fresh}`);
      await waitFor(() => expect(document.activeElement?.getAttribute("data-question-id")).toBe(record.id), { timeout: 5000 });
    });

    it.each([["a key", () => fireEvent.keyDown(document.body, { key: "a" })], ["a press", () => fireEvent.pointerDown(document.body)]])("stays in the main chat after %s while it was still connecting", async (_what, act_) => {
      const record = question(fresh);
      listed = [record];
      handOver(record);
      boxTabs = [...TABS, { key: fresh, label: "From the phone", createdAt: 2 }];
      const waiting: Array<() => void> = [];
      greet = (go) => { waiting.push(go); };
      render(<I18nProvider>{SURFACES.popup()}</I18nProvider>);
      await waitFor(() => expect(waiting).toHaveLength(1));
      await settle(30);
      act_();
      act(() => waiting[0]());
      await screen.findByText(`Transcript of ${MAIN}`);
      // The box's list is there by now, with that chat on it.
      await screen.findByText("From the phone");
      await settle(300);
      expect(sent.filter((frame) => frame.method === "chat.history" && frame.params.sessionKey === fresh)).toHaveLength(0);
    });

    it("opens a chat this browser has, whatever was pressed while it was connecting", async () => {
      const record = question(TAB);
      listed = [record];
      window.sessionStorage.setItem("clawbox-chat-open-request", JSON.stringify({ id: record.id, kind: "question", chatKey: TAB }));
      const waiting: Array<() => void> = [];
      greet = (go) => { waiting.push(go); };
      render(<I18nProvider>{SURFACES.popup()}</I18nProvider>);
      await waitFor(() => expect(waiting).toHaveLength(1));
      await settle(30);
      fireEvent.keyDown(document.body, { key: "a" });
      act(() => waiting[0]());
      await screen.findByText(`Transcript of ${TAB}`);
    });

    it("stays in the main chat when that one was closed meanwhile", async () => {
      const record = question(fresh);
      listed = [record];
      handOver(record);
      await mount(SURFACES.popup());
      await settle(300);
      expect(sent.filter((frame) => frame.method === "chat.history" && frame.params.sessionKey === fresh)).toHaveLength(0);
      expect(screen.getByText(`Transcript of ${MAIN}`)).toBeTruthy();
    });
  });
});

describe("the approvals of the chats that are not on screen", () => {
  type Answer = { resolve: (answer: unknown) => void; reject: (error: Error) => void };
  function observe() {
    const subscribes: Answer[] = [];
    const methods: string[] = [];
    const request = (method: string) => {
      methods.push(method);
      return method === "sessions.messages.subscribe" ? new Promise((resolve, reject) => { subscribes.push({ resolve, reject }); }) : Promise.resolve({});
    };
    const replayed = vi.fn();
    const hook = renderHook(({ sessionKeys }) => useChatApprovals({ connected: true, sessionKeys, request, replayed }), { initialProps: { sessionKeys: [TAB] } });
    return { subscribes, methods, replayed, show: (sessionKeys: string[]) => hook.rerender({ sessionKeys }) };
  }
  const pendingAnswer = { subscribed: true, approvalReplay: { approvals: [approval("ap_1")], truncated: false } };

  it("does not take a refused read for a chat with nothing pending, and asks again later", async () => {
    const { subscribes, replayed, show } = observe();
    subscribes[0].reject(new Error("refused"));
    await settle(20);
    expect(replayed).not.toHaveBeenCalled();
    show([TAB, MAIN]);
    expect(subscribes).toHaveLength(2);
    subscribes[1].resolve(pendingAnswer);
    await settle(20);
    expect(replayed).toHaveBeenCalledWith(expect.objectContaining({ cards: [expect.objectContaining({ id: "ap_1" })] }), TAB);
  });

  it.each(["refused", "answered"] as const)("a chat left and opened again keeps its new subscription when the old one is %s late", async (late) => {
    const { subscribes, methods, replayed, show } = observe();
    show([]);
    show([TAB]);
    expect(subscribes).toHaveLength(2);
    if (late === "refused") subscribes[0].reject(new Error("refused"));
    else subscribes[0].resolve({ subscribed: true, approvalReplay: { approvals: [], truncated: false } });
    await settle(20);
    expect(replayed).not.toHaveBeenCalled();
    subscribes[1].resolve(pendingAnswer);
    await settle(20);
    expect(replayed).toHaveBeenCalledTimes(1);
    // The one for leaving the chat, and none after it.
    expect(methods.filter((method) => method === "sessions.messages.unsubscribe")).toHaveLength(1);
  });

  it("the full page keeps a new chat when an older read of the list answers last", async () => {
    await mount(SURFACES.page());
    const fresh = "agent:main:clawbox-dddddddddddd";
    const box = globalThis.fetch;
    let answerOld = () => {};
    vi.stubGlobal("fetch", vi.fn((input: unknown) => String(input).includes("/setup-api/chat/tabs")
      ? new Promise((resolve) => { answerOld = () => resolve({ ok: true, json: async () => ({ tabs: TABS }) }); })
      : box(input as string)));
    act(() => { window.dispatchEvent(new Event("focus")); });
    vi.stubGlobal("fetch", box);
    boxTabs = [...TABS, { key: fresh, label: "From the phone", createdAt: 2 }];
    approvals = { [fresh]: [approval("ap_9")] };
    act(() => { window.dispatchEvent(new Event("focus")); });
    await waitFor(() => expect(count()).toBe(1));
    answerOld();
    await settle(50);
    expect(count()).toBe(1);
    // Nor was that chat left and found again.
    expect(sent.filter((frame) => frame.method === "sessions.messages.unsubscribe" && frame.params.key === fresh)).toHaveLength(0);
  });
});

describe("one sound, however many chats are open", () => {
  it("rings once for two chats on one page", async () => {
    render(<I18nProvider><ChatPopup isOpen onClose={() => {}} /><ChatApp /></I18nProvider>);
    await waitFor(() => expect(screen.getAllByText(`Transcript of ${MAIN}`)).toHaveLength(2));
    raise(question(MAIN, {}, MINUTE));
    await settle(400);
    expect(chimes).toBe(1);
  });

  it("rings once for two browser tabs", async () => {
    await mount(SURFACES.page());
    // A second copy of the modules is what another browser tab is: its own
    // memory, the same localStorage.
    vi.resetModules();
    const [{ default: OtherChat }, { I18nProvider: OtherProvider }] = await Promise.all([import("@/components/ChatApp"), import("@/lib/i18n")]);
    render(<OtherProvider><OtherChat /></OtherProvider>);
    await waitFor(() => expect(screen.getAllByText(`Transcript of ${MAIN}`)).toHaveLength(2));
    raise(question(MAIN, {}, MINUTE));
    await settle(400);
    expect(screen.getAllByTestId("chat-request-bell").map((bell) => bell.getAttribute("data-count"))).toEqual(["1", "1"]);
    expect(chimes).toBe(1);
  });

  it("stays silent where the browser tabs have no way to agree on one", async () => {
    await mount(SURFACES.page());
    const blocked = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("blocked"); });
    raise(question(MAIN, {}, MINUTE));
    await settle(400);
    blocked.mockRestore();
    expect(count()).toBe(1);
    expect(chimes).toBe(0);
  });
});

describe("what the list is made of", () => {
  const request = (over: Partial<ChatRequest>): ChatRequest => ({ id: "a", kind: "question", sessionKeys: [MAIN], text: "", createdAtMs: 1000, expiresAtMs: 1000 + 5 * MINUTE, live: true, ...over });

  it("calls a window of five minutes or less time-sensitive, and no other", () => {
    expect(isTimeSensitive(request({}))).toBe(true);
    expect(isTimeSensitive(request({ expiresAtMs: 1001 + 5 * MINUTE }))).toBe(false);
    expect(isTimeSensitive(request({ expiresAtMs: Number.POSITIVE_INFINITY }))).toBe(false);
  });

  it("ties a request to a chat by its key, the bare main in its canonical form included", () => {
    expect(ownChatOf({ sessionKeys: [MAIN] }, ["main", TAB])).toBe("main");
    expect(ownChatOf({ sessionKeys: ["agent:main:subagent:x", TAB] }, [MAIN, TAB])).toBe(TAB);
    expect(ownChatOf({ sessionKeys: ["agent:other:main"] }, ["main", MAIN])).toBeNull();
    expect(ownChatOf({ sessionKeys: [`agent:main:x:${MAIN}`, ""] }, [MAIN, "main"])).toBeNull();
    expect(ownChatOf({ sessionKeys: ["desktop-user-anna"] }, ["desktop"])).toBeNull();
  });

  it("says Picture for a request that is only a picture", () => {
    expect(requestText("TILES: a | b")).toEqual({ picture: true, text: "" });
    expect(requestText("\n Which one?\nMEDIA:/x.png")).toEqual({ picture: false, text: "Which one?" });
  });

  it("writes the time left", () => {
    expect([formatTimeLeft(65_000), formatTimeLeft(3_727_000), formatTimeLeft(-5)]).toEqual(["1:05", "1:02:07", "0:00"]);
  });
});
