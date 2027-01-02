import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@/tests/helpers/test-utils";
import ChatPopup from "@/components/ChatPopup";
import { resetHarnessCache } from "@/lib/client-harness";
import { translations } from "@/lib/translations";
import { installHermesBox, mountHermesChat } from "@/tests/helpers/hermes-chat-box";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

vi.mock("@/lib/i18n", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/i18n")>()),
  useT: () => ({
    t: (key: string, params?: Record<string, string | number>) =>
      Object.entries(params ?? {}).reduce((str, [name, value]) => str.replaceAll(`{${name}}`, String(value)), translations.en[key] ?? key),
  }),
}));

/**
 * A half-written draft and a waiting message survive a reload, and a waiting
 * message goes out when its chat is free — once (TASK-4296).
 *
 * A reload is an unmount and a mount over the same localStorage. The gateway
 * below ends a run only when the test says so, and answers `hasActiveRun` from
 * the runs it holds.
 */

const MAIN = "agent:main:main";
const LOCAL = "llamacpp/gemma4-e2b-it-q4_0";
const SEED_TEXT = "Ready when you are.";

type Row = Record<string, unknown>;
const assistant = (text: string): Row => ({ role: "assistant", content: [{ type: "text", text }], timestamp: Date.now() });

let mainKey = MAIN;
let histories: Record<string, Row[]> = {};
/** The run the gateway is on, per session. */
let running: Record<string, string> = {};
/** `chat.send` gets no answer: the page goes before one comes. */
let deaf = false;
/** The gateway does not say whether a run is on. */
let silent = false;
/** Set for a chat on Local AI: how long its conversation is, in tokens. */
let localTokens = 0;
/** What the gateway took, in order. A key it has seen starts nothing. */
const turns: Array<{ key: string; text: string; id: string }> = [];
const closed: string[] = [];
let sockets: FakeGatewayWs[] = [];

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
    const frame = JSON.parse(raw) as { type?: string; id: string; method: string; params?: Record<string, unknown> };
    if (frame.type !== "req") return;
    const params = frame.params ?? {};
    const key = String(params.sessionKey);
    if (frame.method === "connect") {
      this.respond(frame.id, { snapshot: { sessionDefaults: { mainSessionKey: mainKey } } });
    } else if (frame.method === "chat.history") {
      this.respond(frame.id, { messages: histories[key] ?? [], sessionInfo: silent ? {} : { hasActiveRun: key in running } });
    } else if (frame.method === "chat.send") {
      const id = String(params.idempotencyKey);
      turns.push({ key, text: String(params.message), id });
      if (deaf) return;
      running[key] = id;
      histories[key] = [...(histories[key] ?? []), { role: "user", content: [{ type: "text", text: params.message }], timestamp: Date.now(), idempotencyKey: `${id}:user` }];
      this.respond(frame.id, { runId: id, status: "started" });
    } else if (frame.method === "sessions.describe") {
      this.respond(frame.id, { session: { key: params.key, totalTokens: params.key === MAIN ? localTokens : 0, contextTokens: 32768 } });
    } else {
      if (frame.method === "sessions.delete") closed.push(String(params.key));
      this.respond(frame.id, {});
    }
  }

  close() { this.onmessage = null; }
  addEventListener() {}
  removeEventListener() {}

  private respond(id: string, payload: unknown) {
    setTimeout(() => this.emit({ type: "res", id, ok: true, payload }), 0);
  }

  emit(data: unknown) {
    this.onmessage?.({ data: JSON.stringify(data) } as MessageEvent);
  }
}

/** The run in `key` answers and ends, on every open page. */
async function answer(key: string, text: string) {
  const runId = running[key];
  delete running[key];
  histories[key] = [...(histories[key] ?? []), { ...assistant(text), idempotencyKey: runId }];
  await act(async () => {
    for (const ws of sockets) ws.emit({ type: "event", event: "chat", payload: { sessionKey: key, runId, state: "final", message: assistant(text) } });
  });
  await settle();
}

function installFetch() {
  vi.stubGlobal("fetch", vi.fn(async (input: unknown) => {
    const url = String(input);
    const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
    if (url.includes("/setup-api/gateway/ws-config")) return json({ token: "t", wsUrl: "ws://localhost/gw" });
    if (url.includes("/setup-api/harness/active")) return json({ active: "openclaw", edition: "openclaw" });
    if (url.includes("/setup-api/chat/model") && localTokens) {
      const local = { id: LOCAL, label: "Gemma 4 Local", model: LOCAL, provider: "llamacpp", available: true, settingsSection: "localAi", isLocal: true };
      return json({ options: [local], activeOptionId: LOCAL, activeModel: LOCAL, activeLabel: local.label, activeSource: "local", primary: null, local: { ...local, contextWindow: 32768 } });
    }
    if (url.includes("/setup-api/chat/model")) return json({ options: [], activeOptionId: "" });
    if (url.includes("/setup-api/chat/spoken-history")) return json({ items: [] });
    if (url.includes("/setup-api/chat/attachments")) return json({ ok: true, name: "plan.png", path: "/media/chat-attachments/plan.png" });
    return json({});
  }));
}

async function settle(ms = 40) {
  // In steps: what a timer sets is drawn only when `act` ends.
  for (let left = ms; left > 0; left -= 40) await act(async () => { await new Promise((r) => setTimeout(r, Math.min(left, 40))); });
}

/** Open the page as this person: `null` is the owner. */
async function open(chatUser: string | null = null) {
  mainKey = chatUser ? `agent:main:clawbox-user-${chatUser}` : MAIN;
  const page = render(<ChatPopup isOpen onClose={() => {}} chatUser={chatUser} />);
  await waitFor(() => expect(sockets.length).toBeGreaterThan(0));
  await settle(80);
  return page;
}

/** The page goes, and a new one comes in the same browser. */
async function reload(chatUser: string | null = null) {
  cleanup();
  sockets = [];
  deaf = false;
  resetHarnessCache();
  return open(chatUser);
}

const box = () => screen.getByRole("textbox") as HTMLTextAreaElement;
const write = (text: string) => fireEvent.change(box(), { target: { value: text } });
async function say(text: string) {
  write(text);
  fireEvent.keyDown(box(), { key: "Enter" });
  await settle();
}
const waiting = () => screen.queryAllByTestId("chat-queued-send").map((el) => (el.textContent ?? "").replace(/^schedule|close$/g, ""));
const sentTexts = () => turns.map((turn) => turn.text);
const activeTab = () => screen.getAllByTestId("chat-tab").find((el) => el.getAttribute("aria-selected") === "true")!.getAttribute("data-session-key") as string;
async function newTab(): Promise<string> {
  await waitFor(() => expect(screen.getByTestId("chat-new-tab")).not.toBeDisabled());
  fireEvent.click(screen.getByTestId("chat-new-tab"));
  await settle();
  return activeTab();
}
async function show(key: string) {
  fireEvent.click(screen.getAllByTestId("chat-tab").find((el) => el.getAttribute("data-session-key") === key)!);
  await settle(80);
  expect(activeTab()).toBe(key);
}
const kept = () => Object.keys(window.localStorage).filter((key) => key.includes(":unsent:"));
/** As if the last page had taken the message for sending this long ago. */
function takenAgo(ms: number) {
  for (const key of kept().filter((entry) => entry.endsWith("/claim"))) {
    window.localStorage.setItem(key, JSON.stringify({ ...JSON.parse(window.localStorage.getItem(key)!), sent: Date.now() - ms }));
  }
}
/** As if an earlier page had left these waiting in `chat`. */
function leave(chat: string, ...items: Array<{ id: string; text: string; asked?: boolean }>) {
  items.forEach((item, at) => window.localStorage.setItem(`clawbox-chat-tabs:unsent:${chat}/${item.id}`, JSON.stringify({ ...item, at })));
}

beforeEach(() => {
  histories = { [MAIN]: [assistant(SEED_TEXT)] };
  running = {};
  deaf = false;
  silent = false;
  localTokens = 0;
  turns.length = 0;
  closed.length = 0;
  sockets = [];
  window.localStorage.clear();
  resetHarnessCache();
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal("WebSocket", FakeGatewayWs as unknown as typeof WebSocket);
  installFetch();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.localStorage.clear();
  resetHarnessCache();
});

describe("what was not sent yet survives a reload (TASK-4296)", () => {
  it("brings the draft and the waiting message back to the same person and chat, and to nobody else", async () => {
    await open();
    await say("plan my week");
    await say("and the weekend");
    write("half a sent");
    expect(waiting()).toEqual(["and the weekend"]);

    // Someone else signs in on this browser.
    await reload("maria");
    expect(box().value).toBe("");
    expect(waiting()).toEqual([]);

    // The same person is back; the first message is still being answered.
    await reload();
    expect(box().value).toBe("half a sent");
    expect(waiting()).toEqual(["and the weekend"]);
    expect(sentTexts()).toEqual(["plan my week"]);

    // Another chat of theirs shows neither.
    const tab = await newTab();
    expect(box().value).toBe("");
    expect(waiting()).toEqual([]);
    await show(MAIN);
    expect(box().value).toBe("half a sent");

    // Its chat is free now: it goes out, and the draft stays a draft.
    await answer(MAIN, "Here is the week.");
    await waitFor(() => expect(turns.map(({ key, text }) => [key, text])).toEqual([[MAIN, "plan my week"], [MAIN, "and the weekend"]]));
    expect(box().value).toBe("half a sent");
    expect(tab).not.toBe(MAIN);
  });

  it("goes out after a reload that found its chat free", async () => {
    await open();
    await say("plan my week");
    await say("and the weekend");
    // Answered while no page was open.
    cleanup();
    delete running[MAIN];
    await reload();
    await waitFor(() => expect(sentTexts()).toEqual(["plan my week", "and the weekend"]));
    expect(waiting()).toEqual([]);
  });

  it("does not bring back a message that was sent or cancelled, nor anything of a closed chat", async () => {
    await open();
    const tab = await newTab();
    await say("in the tab");
    await say("waits in the tab");
    write("tab draft");
    await show(MAIN);
    await say("plan my week");
    await say("goes out");
    await say("called off");
    expect(waiting()).toEqual(["goes out", "called off"]);
    fireEvent.click(screen.getAllByTestId("chat-queued-send")[1].querySelector("button:last-of-type")!);
    await answer(MAIN, "Here is the week.");
    expect(waiting()).toEqual([]);

    expect(kept().some((key) => key.includes(tab))).toBe(true);
    await show(tab);
    expect(box().value).toBe("tab draft");
    fireEvent.click(screen.getByTestId("chat-tab-close"));
    await waitFor(() => expect(closed).toEqual([tab]));
    await settle();
    expect(kept()).toEqual([]);

    await reload();
    await answer(MAIN, "Done.");
    await settle();
    expect(waiting()).toEqual([]);
    expect(box().value).toBe("");
    expect(sentTexts()).toEqual(["in the tab", "plan my week", "goes out"]);
  });

  it("sends a waiting message once from two open pages", async () => {
    await open();
    await say("plan my week");
    await say("first");
    await say("second");
    await reload();
    // A second window of the same browser.
    render(<ChatPopup isOpen onClose={() => {}} />);
    await waitFor(() => expect(waiting()).toEqual(["first", "second", "first", "second"]));
    await settle(80);

    await answer(MAIN, "Here is the week.");
    await settle(400);
    expect(sentTexts()).toEqual(["plan my week", "first"]);
    await answer(MAIN, "First done.");
    await settle(400);
    expect(sentTexts()).toEqual(["plan my week", "first", "second"]);
    await answer(MAIN, "Second done.");
    await settle(400);
    expect(sentTexts()).toEqual(["plan my week", "first", "second"]);
    expect(waiting()).toEqual([]);
  });

  it("sends it once when both pages take it at the same moment", async () => {
    await open();
    await say("plan my week");
    await say("first");
    await reload();
    render(<ChatPopup isOpen onClose={() => {}} />);
    await waitFor(() => expect(waiting()).toEqual(["first", "first"]));
    await settle(80);

    // Two processes: what one page writes is not there yet when the other reads.
    const set = Storage.prototype.setItem;
    const get = Storage.prototype.getItem;
    let late: (() => void) | null = null;
    let overlapped = 0;
    const setting = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key: string, value: string) {
      if (!overlapped && key.includes(":unsent:") && value.includes('"sent":')) {
        overlapped += 1;
        late = () => set.call(this, key, value);
        return;
      }
      set.call(this, key, value);
    });
    const getting = vi.spyOn(Storage.prototype, "getItem").mockImplementation(function (this: Storage, key: string) {
      const before = get.call(this, key);
      if (key.includes(":unsent:")) { const publish = late; late = null; publish?.(); }
      return before;
    });
    await answer(MAIN, "Here is the week.");
    await settle(600);
    setting.mockRestore();
    getting.mockRestore();
    expect(overlapped).toBe(1);
    expect(sentTexts()).toEqual(["plan my week", "first"]);
    await answer(MAIN, "First done.");
    await settle(400);
    expect(sentTexts()).toEqual(["plan my week", "first"]);
    expect(waiting()).toEqual([]);
  });

  /**
   * Two open pages, and the first write of a claim on "first" held back: the
   * page that made it goes on, and everyone else sees it only after `publish`.
   */
  async function heldClaim(...queue: string[]) {
    await open();
    await say("plan my week");
    for (const text of queue) await say(text);
    await reload();
    const second = render(<ChatPopup isOpen onClose={() => {}} />);
    await waitFor(() => expect(waiting()).toEqual([...queue, ...queue]));
    await settle(80);
    const set = Storage.prototype.setItem;
    let late: (() => void) | undefined;
    const setting = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key: string, value: string) {
      if (!late && key.includes(":unsent:") && value.includes('"sent":')) late = () => set.call(this, key, value);
      else set.call(this, key, value);
    });
    await answer(MAIN, "Here is the week.");
    return {
      there: within(second.container),
      publish: () => { setting.mockRestore(); expect(late).toBeDefined(); late!(); },
    };
  }

  it.each([["while the other is taking it too", 80], ["after the other has sent it", 320]])("sends it once when one page's claim is seen late, %s", async (_, ms) => {
    const { publish } = await heldClaim("first");
    await settle(ms);
    publish();
    await settle(1_000);
    expect(sentTexts()).toEqual(["plan my week", "first"]);
    await answer(MAIN, "First done.");
    await settle(600);
    expect(sentTexts()).toEqual(["plan my week", "first"]);
    await reload();
    expect(waiting()).toEqual([]);
    expect(box().value).toBe("");
  });

  it("a claim seen late undoes nothing the other page did: a new draft, a new message, one called off", async () => {
    const { there, publish } = await heldClaim("first", "called off");
    const composer = there.getByRole("textbox");
    fireEvent.click(there.getAllByTestId("chat-queued-send").at(-1)!.querySelector("button:last-of-type")!);
    fireEvent.change(composer, { target: { value: "new one" } });
    fireEvent.keyDown(composer, { key: "Enter" });
    fireEvent.change(composer, { target: { value: "newer draft" } });
    await settle();
    publish();
    await settle(800);
    expect(sentTexts()).toEqual(["plan my week", "first"]);
    await reload();
    expect(box().value).toBe("newer draft");
    expect(waiting()).toEqual(["new one"]);
    await answer(MAIN, "First done.");
    await waitFor(() => expect(sentTexts()).toEqual(["plan my week", "first", "new one"]));
    await answer(MAIN, "New one done.");
    await settle(400);
    expect(sentTexts()).not.toContain("called off");
    expect(sentTexts()).toHaveLength(3);
  });

  // The second cannot be prevented: both requests carry one id, and the box runs one turn per id.
  it.each([
    ["before its claim is written: one request", false, 1],
    ["between the last look and the request: the same id twice", true, 2],
  ])("a page paused %s, and nothing else is lost or brought back", async (_, atLastLook, requests) => {
    await open();
    await say("plan my week");
    await say("first");
    await say("called off");
    await reload();
    const there = within(render(<ChatPopup isOpen onClose={() => {}} />).container);
    await waitFor(() => expect(waiting()).toHaveLength(4));
    await settle(80);
    // The first page stops with its claim not written, and its timer not run. The box gives the other no answer.
    deaf = true;
    const set = Storage.prototype.setItem;
    const later = window.setTimeout.bind(window);
    let claim: (() => void) | undefined;
    let goOn: (() => void) | undefined;
    const setting = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key: string, value: string) {
      if (!claim && key.endsWith("/claim")) claim = () => set.call(this, key, value);
      else if (!atLastLook || !value.includes("taken")) set.call(this, key, value);
    });
    const timing = vi.spyOn(window, "setTimeout").mockImplementation(((fn: () => void, delay?: number) => {
      if (claim && !goOn && delay && delay > 100 && delay <= 200) { goOn = fn; return 0; }
      return later(fn, delay);
    }) as typeof window.setTimeout);
    await answer(MAIN, "Here is the week.");
    timing.mockRestore();
    await settle(400);
    setting.mockRestore();
    expect(sentTexts()).toEqual(["plan my week", "first"]);
    const composer = there.getByRole("textbox");
    fireEvent.click(there.getByTestId("chat-queued-send").querySelector("button:last-of-type")!);
    fireEvent.change(composer, { target: { value: "new one" } });
    fireEvent.keyDown(composer, { key: "Enter" });
    fireEvent.change(composer, { target: { value: "newer draft" } });
    await settle();

    claim!();
    await act(async () => goOn!());
    await settle(400);
    expect(sentTexts()).toEqual(["plan my week", ...Array(requests).fill("first")]);
    expect(new Set(turns.slice(1).map((turn) => turn.id)).size).toBe(1);
    histories[MAIN].push({ role: "user", content: [{ type: "text", text: "first" }], timestamp: Date.now(), idempotencyKey: `${turns[1].id}:user` });
    running[MAIN] = turns[1].id;
    await reload();
    expect(box().value).toBe("newer draft");
    expect(waiting()).toEqual(["new one"]);
    await answer(MAIN, "First done.");
    await waitFor(() => expect(sentTexts().at(-1)).toBe("new one"), { timeout: 9_000 });
    expect(sentTexts()).not.toContain("called off");
  });

  it.each([
    ["called off", true, {}],
    ["called off, read there only meanwhile", false, {}],
    ["sent without an answer yet, read there only meanwhile", false, { "": "", "/shared": '{"taken":"other"}', "/claim": '{"sent":1,"by":"other"}' }],
  ])("does not send what another window has %s while this one was paused before its claim", async (_, shared, left: Record<string, string>) => {
    await open();
    await say("plan my week");
    await say("first");
    if (shared) await reload();
    const set = Storage.prototype.setItem;
    let paused = 0;
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key: string, value: string) {
      if (!paused && key.endsWith("/claim")) {
        paused = 425;
        const message = key.slice(0, -"/claim".length);
        for (const entry of ["", "/claim", "/shared"]) {
          if (left[entry] === undefined) this.removeItem(message + entry);
          else if (left[entry]) set.call(this, message + entry, left[entry]);
        }
        const now = Date.now;
        vi.spyOn(Date, "now").mockImplementation(() => now() + paused);
      }
      set.call(this, key, value);
    });
    await answer(MAIN, "Here is the week.");
    await settle(600);
    vi.restoreAllMocks();
    expect(paused).toBe(425);
    expect(sentTexts()).toEqual(["plan my week"]);
    expect(waiting()).toEqual([]);
    if (!left["/claim"]) expect(kept()).toEqual([]);
  });

  it("opening a window leaves the mark of the one that sent the message", async () => {
    await open();
    await say("plan my week");
    await say("first");
    await reload();
    const mark = kept().find((key) => key.endsWith("/shared"))!;
    // Sent right after the new window read the queue.
    const get = Storage.prototype.getItem;
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(function (this: Storage, key: string) {
      const before = get.call(this, key);
      if (key === mark) this.setItem(mark, '{"taken":"other"}');
      return before;
    });
    const second = render(<ChatPopup isOpen onClose={() => {}} />);
    await waitFor(() => expect(within(second.container).getByTestId("chat-queued-send")).toBeInTheDocument());
    vi.restoreAllMocks();
    expect(window.localStorage.getItem(mark)).toBe('{"taken":"other"}');
  });

  it("puts a message nobody can vouch for before the newest draft, not before this page's old one", async () => {
    await open();
    write("original draft");
    await settle();
    leave(MAIN, { id: "one", text: "unknown delivery" });
    window.localStorage.setItem(`clawbox-chat-tabs:unsent:${MAIN}/one/claim`, JSON.stringify({ sent: Date.now(), by: "gone" }));
    await reload();
    expect(box().value).toBe("original draft");
    const there = within(render(<ChatPopup isOpen onClose={() => {}} />).container);
    await settle(80);
    fireEvent.change(there.getByRole("textbox"), { target: { value: "newer draft here" } });
    await settle();
    takenAgo(60_000);
    await waitFor(() => expect(kept()).toHaveLength(1), { timeout: 9_000 });
    await settle(80);
    await reload();
    expect(box().value).toBe("unknown delivery\n\nnewer draft here");
    expect(turns).toEqual([]);
  });

  it("sending from one page leaves the newer draft of the other", async () => {
    await open();
    write("older");
    await settle();
    const there = within(render(<ChatPopup isOpen onClose={() => {}} />).container);
    await settle(80);
    const [first] = screen.getAllByRole("textbox");
    fireEvent.change(there.getByRole("textbox"), { target: { value: "newer draft" } });
    await settle();
    fireEvent.keyDown(first, { key: "Enter" });
    await settle(80);
    expect(sentTexts()).toEqual(["older"]);
    await reload();
    expect(box().value).toBe("newer draft");
  });

  it("does not bring back what was called off, or sent, in the chat's own window", async () => {
    await open();
    const tab = await newTab();
    await say("in the tab");
    await say("called off there");
    write("sent there");
    await show(MAIN);
    const own = render(<ChatPopup isOpen onClose={() => {}} windowSession={tab} windowTitle="Chat" />);
    const there = within(own.container);
    await waitFor(() => expect(there.getByTestId("chat-queued-send")).toHaveTextContent("called off there"));
    fireEvent.click(there.getByTestId("chat-queued-send").querySelector("button:last-of-type")!);
    await settle();
    fireEvent.keyDown(there.getByRole("textbox"), { key: "Enter" });
    await settle(80);
    own.unmount();
    await show(tab);
    expect(waiting()).not.toContain("called off there");
    expect(box().value).toBe("");
    await answer(tab, "Done.");
    await settle(400);
    expect(sentTexts().filter((text) => text === "sent there")).toHaveLength(1);
    expect(sentTexts()).not.toContain("called off there");
  });

  it("says a draft's file is gone after every reload, until the draft is sent", async () => {
    await open();
    const file = new File([new Uint8Array([1])], "plan.png", { type: "image/png" });
    fireEvent.paste(box(), { clipboardData: { items: [{ kind: "file", type: "image/png", getAsFile: () => file }] } });
    await waitFor(() => expect(screen.getByTestId("chat-attachments")).toBeInTheDocument());
    write("what is in this picture");
    await settle();
    for (let n = 0; n < 2; n += 1) {
      await reload();
      expect(box().value).toBe("what is in this picture");
      expect(screen.getByTestId("chat-attachment-error")).toHaveTextContent("plan.png is no longer attached.");
    }
    // Looking at another chat meanwhile does not lose it either.
    await newTab();
    expect(screen.queryByTestId("chat-attachment-error")).toBeNull();
    await show(MAIN);
    expect(screen.getByTestId("chat-attachment-error")).toHaveTextContent("plan.png is no longer attached.");
    expect(turns).toEqual([]);
    fireEvent.keyDown(box(), { key: "Enter" });
    await settle();
    expect(sentTexts()).toEqual(["what is in this picture"]);
    await reload();
    expect(screen.queryByTestId("chat-attachment-error")).toBeNull();
    expect(box().value).toBe("");
  });

  it("does not send a message whose file is gone, and says so", async () => {
    await open();
    await say("plan my week");
    const file = new File([new Uint8Array([1])], "plan.png", { type: "image/png" });
    fireEvent.paste(box(), { clipboardData: { items: [{ kind: "file", type: "image/png", getAsFile: () => file }] } });
    await waitFor(() => expect(screen.getByTestId("chat-attachments")).toBeInTheDocument());
    await say("what is in this picture");
    await say("the next question");

    cleanup();
    delete running[MAIN];
    await reload();
    // The one behind it is not held up by it.
    await waitFor(() => expect(sentTexts()).toEqual(["plan my week", "the next question"]));
    await settle(80);
    await answer(MAIN, "Answered.");
    expect(sentTexts()).toEqual(["plan my week", "the next question"]);
    const chip = screen.getByTestId("chat-queued-send");
    expect(chip).toHaveTextContent("what is in this picture");
    expect(chip).toHaveTextContent("plan.png is no longer attached. Add it again before you send.");

    // Its words go back to the message box, with the same note, and are not sent.
    fireEvent.click(screen.getByTestId("chat-queued-edit"));
    await settle();
    expect(box().value).toBe("what is in this picture");
    expect(screen.getByTestId("chat-attachment-error")).toHaveTextContent("plan.png is no longer attached.");
    expect(waiting()).toEqual([]);
    expect(sentTexts()).toHaveLength(2);
  });

  it("keeps a message as a draft when nobody can say whether it was sent", async () => {
    await open();
    await say("plan my week");
    await say("maybe sent");
    write("half a sent");
    deaf = true;
    await answer(MAIN, "Here is the week.");
    expect(sentTexts()).toEqual(["plan my week", "maybe sent"]);

    takenAgo(60_000);
    await reload();
    expect(box().value).toBe("maybe sent\n\nhalf a sent");
    expect(waiting()).toEqual([]);
    expect(sentTexts()).toEqual(["plan my week", "maybe sent"]);
  });

  it("drops one the conversation already holds", async () => {
    await open();
    await say("plan my week");
    await say("it arrived");
    deaf = true;
    await answer(MAIN, "Here is the week.");
    histories[MAIN].push({ role: "user", content: [{ type: "text", text: "it arrived" }], timestamp: Date.now(), idempotencyKey: `${turns[1].id}:user` });
    await reload();
    expect(box().value).toBe("");
    expect(waiting()).toEqual([]);
    expect(kept()).toEqual([]);
    expect(sentTexts()).toEqual(["plan my week", "it arrived"]);
  });

  it("keeps one that waits on the long-conversation card of Local AI, until the card lets it go", async () => {
    localTokens = 100_000;
    histories[MAIN].push(assistant("A very long story."));
    running[MAIN] = "from-before";
    leave(MAIN, { id: "waits", text: "what is 17 × 23", asked: true });
    const held = async () => {
      await open();
      await screen.findByTestId("chat-local-ai-long-chat");
      await answer(MAIN, "Done.");
      await waitFor(() => expect(screen.getByTestId("chat-local-ai-long-chat-pending")).toHaveTextContent("what is 17 × 23"));
    };
    await held();
    expect(turns).toEqual([]);
    takenAgo(60_000);
    await reload();
    expect(box().value).toBe("what is 17 × 23");
    expect(turns).toEqual([]);

    // Asked in a new chat from the card, it is nowhere kept any more.
    cleanup();
    sockets = [];
    resetHarnessCache();
    running[MAIN] = "another";
    window.localStorage.clear();
    leave(MAIN, { id: "waits", text: "what is 17 × 23", asked: true });
    await held();
    fireEvent.click(screen.getByTestId("chat-local-ai-long-chat-new"));
    await waitFor(() => expect(sentTexts()).toEqual(["what is 17 × 23"]));
    await settle();
    expect(turns[0].key).not.toBe(MAIN);
    expect(kept()).toEqual([]);
  });
});

describe("a waiting message of a chat in the background (TASK-4296)", () => {
  it("goes out when that chat's answer ends, in order, each once", async () => {
    await open();
    await say("plan my week");
    await say("first");
    await say("second");
    await newTab();
    write("typed elsewhere");
    await settle();

    await answer(MAIN, "Here is the week.");
    expect(sentTexts()).toEqual(["plan my week", "first"]);
    await answer(MAIN, "First done.");
    expect(turns.map((turn) => turn.key)).toEqual([MAIN, MAIN, MAIN]);
    expect(sentTexts()).toEqual(["plan my week", "first", "second"]);
    // The chat on screen is untouched by it.
    expect(box().value).toBe("typed elsewhere");
    expect(screen.queryByText("first")).toBeNull();

    // Back there: the last one is being answered, each question shown once.
    await show(MAIN);
    expect(waiting()).toEqual([]);
    expect(screen.getAllByText("first")).toHaveLength(1);
    expect(screen.getAllByText("second")).toHaveLength(1);
    await answer(MAIN, "Second done.");
    await screen.findByText("Second done.");
    await settle();
    expect(sentTexts()).toHaveLength(3);
    expect(kept().filter((key) => key.includes(MAIN))).toEqual([]);
  });

  it("goes out after a reload too, from a chat nobody opened again", async () => {
    await open();
    await say("plan my week");
    await say("first");
    await newTab();
    await reload();
    expect(activeTab()).not.toBe(MAIN);
    expect(sentTexts()).toEqual(["plan my week"]);
    await answer(MAIN, "Here is the week.");
    await waitFor(() => expect(turns.map(({ key, text }) => [key, text])).toEqual([[MAIN, "plan my week"], [MAIN, "first"]]));
  });

  it("goes out of a chat whose own window was closed, and not before that window while it is open", async () => {
    await open();
    const tab = await newTab();
    await show(MAIN);
    const own = render(<ChatPopup isOpen onClose={() => {}} windowSession={tab} windowTitle="Chat" />);
    await settle(80);
    const composer = within(own.container).getByRole("textbox");
    for (const text of ["in its window", "first", "second"]) {
      fireEvent.change(composer, { target: { value: text } });
      fireEvent.keyDown(composer, { key: "Enter" });
      await settle();
    }
    await answer(tab, "Answered.");
    await settle(1_200);
    expect(sentTexts()).toEqual(["in its window", "first"]);
    expect(within(own.container).getByText("first")).toBeInTheDocument();

    own.unmount();
    await answer(tab, "First done.");
    await waitFor(() => expect(sentTexts()).toEqual(["in its window", "first", "second"]));
    await settle(1_200);
    expect(sentTexts()).toHaveLength(3);
  });

  it("goes out when that chat's answer ended while no page was open, and another chat is on screen", async () => {
    await open();
    await say("plan my week");
    await say("first");
    const tab = await newTab();
    cleanup();
    delete running[MAIN];
    await reload();
    expect(activeTab()).toBe(tab);
    await waitFor(() => expect(turns.map(({ key, text }) => [key, text])).toEqual([[MAIN, "plan my week"], [MAIN, "first"]]));
    expect(activeTab()).toBe(tab);
    await settle(400);
    expect(sentTexts()).toHaveLength(2);
  });

  it("waits for the one before it, taken by a window that is gone, no longer than that may still be on its way", async () => {
    await open();
    const tab = await newTab();
    await show(MAIN);
    running[tab] = "in-its-window";
    leave(tab, { id: "one", text: "one" }, { id: "two", text: "two", asked: true });
    window.localStorage.setItem(`clawbox-chat-tabs:unsent:${tab}/one/claim`, JSON.stringify({ sent: Date.now(), by: "gone" }));
    await answer(tab, "Answered.");
    await settle(1_500);
    expect(turns).toEqual([]);
    takenAgo(60_000);
    await waitFor(() => expect(sentTexts()).toEqual(["two"]), { timeout: 9_000 });
    await show(tab);
    await waitFor(() => expect(box().value).toBe("one"));
  });

  it("does the same on Hermes, whose answer comes with the request", async () => {
    vi.unstubAllGlobals();
    const hermes = installHermesBox();
    const release: Array<() => void> = [];
    hermes.chatResponse = () => new Promise((resolve) => {
      release.push(() => resolve({ ok: true, status: 200, headers: new Headers({ "content-type": "application/json" }), json: async () => ({ text: "Done.", harness: "hermes" }) }));
    });
    await mountHermesChat(hermes);
    const texts = () => hermes.chatPosts.map((post) => [post.sessionKey, post.message]);
    await say("plan my week");
    await say("first");
    await newTab();
    expect(texts()).toEqual([["desktop", "plan my week"]]);
    await act(async () => release[0]());
    await settle(80);
    expect(texts()).toEqual([["desktop", "plan my week"], ["desktop", "first"]]);
    await act(async () => release[1]());
    await settle(80);
    expect(texts()).toHaveLength(2);
    expect(kept()).toEqual([]);
  });

  /** A Hermes box that says of the main chat whether a turn is on. */
  function hermesBox() {
    vi.unstubAllGlobals();
    const hermes = installHermesBox();
    const box = { hermes, live: true };
    const inner = globalThis.fetch;
    vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => {
      const res = await inner(input as RequestInfo, init);
      const url = String(input);
      if (!url.includes("/setup-api/chat/history") || url.includes("-") && !url.includes("sessionKey=desktop&")) return res;
      const body = await res.json() as object;
      return { ok: true, json: async () => ({ ...body, ...(box.live ? { liveTurn: true } : {}) }) };
    }));
    leave("desktop", { id: "waits", text: "first", asked: true });
    return box;
  }

  it("asks Hermes about a chat that is not on screen after a reload, and sends once it is free", async () => {
    const box = hermesBox();
    window.localStorage.setItem("clawbox-chat-tabs", JSON.stringify({ tabs: [{ key: "desktop-abcdef123456", label: "Chat 2", createdAt: 1 }], active: "desktop-abcdef123456", closed: [] }));
    await mountHermesChat(box.hermes);
    await settle(1_500);
    expect(activeTab()).toBe("desktop-abcdef123456");
    expect(box.hermes.chatPosts).toEqual([]);
    box.live = false;
    await waitFor(() => expect(box.hermes.chatPosts.map((post) => [post.sessionKey, post.message, post.turnId])).toEqual([["desktop", "first", "waits"]]), { timeout: 9_000 });
  });

  it("takes a Hermes chat with no turn on as free", async () => {
    const box = hermesBox();
    box.live = false;
    await mountHermesChat(box.hermes);
    await waitFor(() => expect(box.hermes.chatPosts.map((post) => post.message)).toEqual(["first"]));
  });

  it("does not take a gateway that did not say as free, and asks it again", async () => {
    await open();
    await say("plan my week");
    await say("first");
    cleanup();
    silent = true;
    await reload();
    await settle(800);
    expect(waiting()).toEqual(["first"]);
    expect(sentTexts()).toEqual(["plan my week"]);
    delete running[MAIN];
    silent = false;
    await waitFor(() => expect(sentTexts()).toEqual(["plan my week", "first"]), { timeout: 9_000 });
  });
});
