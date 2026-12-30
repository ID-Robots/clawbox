import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import CallRingSettings from "@/components/CallRingSettings";
import { RING_OPEN_MS, useChatCall, type ChatCallOptions } from "@/components/ChatCall";
import { RING_IDLE_POLL_MS, RING_POLL_MS } from "@/hooks/useIncomingCall";
import type { CallEngine, CallStartOptions } from "@/lib/call/engine";
import type { SimpleCallOptions } from "@/lib/call/engine-simple";
import { DEFAULT_RING_SETTINGS } from "@/lib/call/ring-rules";
import { CALL_REQUEST_EVENT, CALL_SETTINGS_CHANGED_EVENT } from "@/lib/ui-events";
import type { HarnessAdapter } from "@/lib/harness/transport";
import { DESKTOP_LAYERS } from "@/lib/window-snap";
import { FakeMic } from "@/tests/helpers/fake-call";

/** The assistant rings the owner (TASK-4064): what a chat shows, and that only the owner's tap opens a microphone. */

let started: CallStartOptions | null;
let say: SimpleCallOptions["sendTurn"];
vi.mock("@/lib/call/engine-simple", () => ({
  createSimpleCallEngine: (options: SimpleCallOptions): CallEngine => {
    say = options.sendTurn;
    return { id: "simple", fullDuplex: false, start: async (with_) => { started = with_; }, setMuted() {}, interrupt() {}, outputLevel: () => 0, stop: async () => {} };
  },
}));

const RING = { id: "ring-1", about: "The backup has failed twice.", name: "Nova", leftMs: 60_000 };
let phone = false;
let box: { enabled: boolean; ring: typeof RING | null; replyStatus: number };
const replies: unknown[] = [];
const doFetch = vi.fn();
const getUserMedia = vi.fn();
const asked = () => doFetch.mock.calls.filter(([url]) => String(url) === "/setup-api/call/ring").length;
const pass = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms));

beforeEach(() => {
  vi.useFakeTimers();
  phone = false;
  started = null;
  replies.length = 0;
  box = { enabled: true, ring: RING, replyStatus: 200 };
  Object.defineProperty(window, "isSecureContext", { value: true, configurable: true });
  Object.defineProperty(navigator, "mediaDevices", { value: { getUserMedia }, configurable: true });
  getUserMedia.mockReset().mockImplementation(async () => new FakeMic());
  vi.stubGlobal("MediaRecorder", class {});
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: phone && query.includes("max-width"), media: query, addEventListener() {}, removeEventListener() {} }));
  doFetch.mockReset().mockImplementation(async (url: string, init?: RequestInit) => {
    if (url.includes("/call/readiness")) return Response.json({ engine: "simple", reason: null, pending: false, preference: "auto", voice: "cove", available: { "openclaw-live": false, simple: true }, liveSupported: true, assistantName: "Nova" });
    if (url.endsWith("/ring/reply")) {
      const { by, ...said } = JSON.parse(String(init?.body));
      expect(by).toMatch(/./);
      replies.push(said);
      box.ring = null;
      return Response.json(box.replyStatus === 200 ? { about: RING.about } : { code: "ring_over" }, { status: box.replyStatus });
    }
    if (url.endsWith("/call/ring")) return Response.json({ enabled: box.enabled, ring: box.ring });
    return Response.json({});
  });
  vi.stubGlobal("fetch", doFetch);
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

/** A chat that is shut until Answer opens it, unless told otherwise. */
async function mountChat(overrides: Partial<ChatCallOptions> = {}) {
  const spies = { opened: vi.fn(), reload: vi.fn(), sendTurn: vi.fn().mockResolvedValue({ text: "On it.", acknowledgedOnly: false }) };
  let ready = false;
  function Chat() {
    const call = useChatCall({
      mayCall: true, isOwner: true, ready, activeKey: "main", messages: [], adapter: { sendTurn: spies.sendTurn } as unknown as HarnessAdapter,
      sessionKey: () => "main", isMain: (key) => key === "main", socket: () => null, request: async () => ({}), reload: spies.reload, scrollToBottom() {}, openToAnswer: spies.opened, ...overrides,
    });
    return <>{call.view}</>;
  }
  const view = render(<Chat />);
  await pass();
  return { ...spies, leave: view.unmount, open: async () => { ready = true; view.rerender(<Chat />); await pass(); } };
}

it("Answer and the wake phrase together are one call, the one that rang", async () => {
  const chat = await mountChat({ answersRequests: true });
  fireEvent.click(screen.getByTestId("ring-answer"));
  act(() => { window.dispatchEvent(new Event(CALL_REQUEST_EVENT)); });
  await pass();
  expect(getUserMedia).not.toHaveBeenCalled();
  await chat.open();
  await pass(100);
  expect(getUserMedia).toHaveBeenCalledTimes(1);
  await say({ text: "What is it?", idempotencyKey: "k", sessionKey: "main" } as Parameters<typeof say>[0]);
  expect(chat.sendTurn).toHaveBeenCalledWith(expect.objectContaining({ rangAbout: RING.about }));
  expect(replies).toEqual([{ id: "ring-1", reply: "answer" }]);
});

describe.each([["phone", true], ["desktop", false]])("an incoming call on a %s", (_where, small) => {
  beforeEach(() => { phone = small; });

  it("shows who calls, one line about what, and the three answers; nothing is opened yet", async () => {
    await mountChat();
    const card = screen.getByRole("alertdialog");
    expect(card.textContent).toContain("Nova");
    expect(Number(card.style.zIndex), "no notice card covers it").toBeGreaterThan(DESKTOP_LAYERS.notice);
    expect(screen.getByTestId("ring-about").textContent).toBe(RING.about);
    for (const id of ["ring-answer", "ring-later", "ring-decline"]) expect(screen.getByTestId(id)).toBeTruthy();
    // Somebody typing when it rings: no key of theirs answers it.
    expect(card.contains(document.activeElement)).toBe(false);
    for (const key of ["Enter", " ", "Escape"]) {
      fireEvent.keyDown(document.activeElement ?? document.body, { key });
      fireEvent.keyUp(document.activeElement ?? document.body, { key });
    }
    await pass(30_000);
    expect(replies).toEqual([]);
    expect(getUserMedia).not.toHaveBeenCalled();
  });

  it("Answer opens the chat and then the call, which begins with what it was about", async () => {
    const chat = await mountChat();
    fireEvent.click(screen.getByTestId("ring-answer"));
    await pass();
    expect(replies).toEqual([{ id: RING.id, reply: "answer" }]);
    expect(chat.opened).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("alertdialog").dataset.stage).toBe("opening");
    expect(getUserMedia, "the chat is not there yet").not.toHaveBeenCalled();
    await chat.open();
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(started).toMatchObject({ opening: RING.about, openingInChat: true });
    expect(screen.getByTestId("call-about").textContent).toBe(RING.about);
    expect(screen.queryByRole("alertdialog")).toBeNull();
    // The conversation it was answered in learns what it is about, once, and with the next turn when the first did not get through.
    chat.sendTurn.mockRejectedValueOnce(new Error("offline"));
    await expect(say({ text: "Hello?", idempotencyKey: "k0", sessionKey: "main" })).rejects.toThrow("offline");
    for (const [text, id] of [["What happened?", "k1"], ["Thanks", "k2"]]) await say({ text, idempotencyKey: id, sessionKey: "main" });
    expect(chat.sendTurn.mock.calls.map(([turn]) => turn.rangAbout)).toEqual([RING.about, RING.about, undefined]);
  });

  it.each([["ring-later", "later"], ["ring-decline", "decline"]])("%s opens no microphone, and the chat is read again for the text", async (button, said) => {
    const chat = await mountChat({ ready: true });
    fireEvent.click(screen.getByTestId(button));
    await pass();
    expect(replies).toEqual([{ id: RING.id, reply: said }]);
    expect(screen.queryByRole("alertdialog")).toBeNull();
    await pass(2_000);
    expect(chat.reload).toHaveBeenCalled();
    expect(getUserMedia).not.toHaveBeenCalled();
  });
});

describe("when it is not to be answered any more", () => {
  it("goes when it stopped ringing or another screen was first, and Answer pressed too late opens nothing", async () => {
    const chat = await mountChat({ ready: true });
    box.replyStatus = 409;
    fireEvent.click(screen.getByTestId("ring-answer"));
    await pass();
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(chat.opened).not.toHaveBeenCalled();
    expect(getUserMedia).not.toHaveBeenCalled();
    // The next one, which nobody takes.
    box.ring = { ...RING, id: "ring-2" };
    await pass(RING_POLL_MS);
    expect(screen.getByRole("alertdialog")).toBeTruthy();
    chat.reload.mockClear();
    box.ring = null;
    await pass(RING_POLL_MS);
    expect(screen.queryByRole("alertdialog")).toBeNull();
    await pass(2_000);
    expect(chat.reload).toHaveBeenCalledTimes(1);
    expect(getUserMedia).not.toHaveBeenCalled();
  });

  it("stops when its time is up, though the box cannot be reached any more", async () => {
    await mountChat();
    doFetch.mockRejectedValue(new TypeError("offline"));
    await pass(RING.leftMs - 1_000);
    expect(screen.getByRole("alertdialog")).toBeTruthy();
    await pass(1_000);
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(getUserMedia).not.toHaveBeenCalled();
  });

  it("goes on ringing when the box did not take the answer", async () => {
    await mountChat();
    doFetch.mockRejectedValueOnce(new TypeError("offline"));
    fireEvent.click(screen.getByTestId("ring-answer"));
    await pass();
    expect(screen.getByRole("alertdialog").dataset.stage).toBe("ringing");
    expect(getUserMedia).not.toHaveBeenCalled();
  });

  it("a new ring takes the place of an earlier one's failure", async () => {
    await mountChat();
    fireEvent.click(screen.getByTestId("ring-answer"));
    await pass();
    await pass(RING_OPEN_MS);
    expect(screen.getByRole("alertdialog").dataset.stage).toBe("failed");
    box.ring = { ...RING, id: "ring-2", about: "The disk is full." };
    await pass(RING_POLL_MS);
    expect(screen.getByRole("alertdialog").dataset.stage).toBe("ringing");
    expect(screen.getByTestId("ring-about").textContent).toBe("The disk is full.");
    expect(screen.getByTestId("ring-answer")).toBeTruthy();
  });

  it.each([
    ["while the chat is still opening", false, "goes", (chat: Awaited<ReturnType<typeof mountChat>>) => { chat.leave(); }],
    ["while the chat is still opening", false, "is hidden for good", () => { window.dispatchEvent(new Event("pagehide")); }],
    ["while the call connects", true, "goes", (chat: Awaited<ReturnType<typeof mountChat>>) => { chat.leave(); }],
  ])("the box hears that there was no call when, %s, the page %s", async (_when, ready, _how, leave) => {
    getUserMedia.mockReturnValue(new Promise(() => {}));
    const chat = await mountChat({ ready });
    fireEvent.click(screen.getByTestId("ring-answer"));
    await pass();
    expect(replies).toEqual([{ id: RING.id, reply: "answer" }]);
    await act(async () => { leave(chat); });
    expect(replies).toEqual([{ id: RING.id, reply: "answer" }, { id: RING.id, reply: "failed" }]);
  });

  it.each([
    ["goes", (chat: Awaited<ReturnType<typeof mountChat>>) => { chat.leave(); }],
    ["is hidden for good", () => { window.dispatchEvent(new Event("pagehide")); }],
  ])("the box hears that there was no call when the page %s while its Answer is on the way", async (_how, leave) => {
    const chat = await mountChat({ ready: true });
    let yes!: (answer: Response) => void;
    doFetch.mockImplementationOnce(() => new Promise((resolve) => { yes = resolve; }));
    fireEvent.click(screen.getByTestId("ring-answer"));
    await pass();
    await act(async () => { leave(chat); });
    expect(replies).toEqual([{ id: RING.id, reply: "failed" }]);
    // The Answer was heard after that.
    await act(async () => { yes(Response.json({ about: RING.about })); });
    expect(replies).toEqual([{ id: RING.id, reply: "failed" }, { id: RING.id, reply: "failed" }]);
    expect(getUserMedia).not.toHaveBeenCalled();
  });

  it("an Answer whose yes was lost is taken back when the ring goes without a call", async () => {
    await mountChat({ ready: true });
    doFetch.mockRejectedValueOnce(new TypeError("offline"));
    fireEvent.click(screen.getByTestId("ring-answer"));
    await pass();
    expect(replies).toEqual([]);
    // The box had it: nothing rings there any more.
    box.ring = null;
    await pass(RING_POLL_MS);
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(replies).toEqual([{ id: RING.id, reply: "failed" }]);
    expect(getUserMedia).not.toHaveBeenCalled();
  });

  it.each([
    ["the page goes", async (chat: Awaited<ReturnType<typeof mountChat>>) => { chat.leave(); }],
    ["Later is pressed then, and the box says it is over", async () => { box.replyStatus = 409; fireEvent.click(screen.getByTestId("ring-later")); }],
    ["Later is pressed then and lost too", async () => { doFetch.mockRejectedValueOnce(new TypeError("offline")); fireEvent.click(screen.getByTestId("ring-later")); await pass(); box.ring = null; await pass(RING_POLL_MS); }],
  ])("and also when %s", async (_why, then) => {
    const chat = await mountChat({ ready: true });
    doFetch.mockRejectedValueOnce(new TypeError("offline"));
    fireEvent.click(screen.getByTestId("ring-answer"));
    await pass();
    await then(chat);
    await pass();
    expect(replies.at(-1)).toEqual({ id: RING.id, reply: "failed" });
    expect(getUserMedia).not.toHaveBeenCalled();
  });

  it("and also when the ring had gone before the answer was known to be lost", async () => {
    await mountChat({ ready: true });
    let lose!: (why: Error) => void;
    doFetch.mockImplementationOnce(() => new Promise((_, reject) => { lose = reject; }));
    fireEvent.click(screen.getByTestId("ring-answer"));
    box.ring = null;
    await pass(RING_POLL_MS);
    expect(replies, "the box may still say yes").toEqual([]);
    await act(async () => { lose(new DOMException("late", "TimeoutError")); });
    expect(replies).toEqual([{ id: RING.id, reply: "failed" }]);
    expect(getUserMedia).not.toHaveBeenCalled();
  });

  it("asks on at the same pace after a request that failed", async () => {
    box.ring = null;
    await mountChat();
    doFetch.mockRejectedValueOnce(new TypeError("offline"));
    await pass(RING_POLL_MS);
    box.ring = RING;
    await pass(RING_POLL_MS);
    expect(screen.getByRole("alertdialog")).toBeTruthy();
  });

  it("says so when the chat never came up after Answer", async () => {
    await mountChat();
    fireEvent.click(screen.getByTestId("ring-answer"));
    await pass();
    await pass(RING_OPEN_MS);
    expect(screen.getByRole("alertdialog").textContent).toContain("could not be opened");
    fireEvent.click(screen.getByTestId("ring-close"));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    // The assistant asks the box what came of it: not "answered".
    expect(replies.slice(1)).toEqual([{ id: RING.id, reply: "failed" }]);
  });

  it.each([
    ["the browser refuses the microphone", () => { getUserMedia.mockRejectedValue(new DOMException("no", "NotAllowedError")); return {}; }],
    ["the owner closes it while the chat is still opening", () => ({ ready: false })],
  ])("the box hears that there was no call when %s", async (_why, arrange) => {
    const options = arrange();
    await mountChat({ ready: true, ...options });
    fireEvent.click(screen.getByTestId("ring-answer"));
    await pass();
    const close = screen.queryByTestId("ring-close");
    if (close) fireEvent.click(close);
    await pass();
    expect(replies).toEqual([{ id: RING.id, reply: "answer" }, { id: RING.id, reply: "failed" }]);
  });

  it("does not come back with an answer the box gave before the owner pressed, and hides no newer ring", async () => {
    await mountChat({ ready: true });
    let late!: (answer: Response) => void;
    doFetch.mockImplementationOnce(() => new Promise((resolve) => { late = resolve; }));
    await pass(RING_POLL_MS);
    fireEvent.click(screen.getByTestId("ring-decline"));
    await pass();
    await act(async () => { late(Response.json({ enabled: true, ring: RING })); });
    expect(screen.queryByRole("alertdialog")).toBeNull();
    box.ring = { ...RING, id: "ring-2", about: "The disk is full." };
    await pass(RING_POLL_MS);
    expect(screen.getByTestId("ring-about").textContent).toBe("The disk is full.");
  });

  it("an older question answered late does not bring a ring back", async () => {
    await mountChat();
    let late!: (answer: Response) => void;
    doFetch.mockImplementationOnce(() => new Promise((resolve) => { late = resolve; }));
    await pass(RING_POLL_MS);
    box.ring = null;
    act(() => { window.dispatchEvent(new Event(CALL_SETTINGS_CHANGED_EVENT)); });
    await pass();
    expect(screen.queryByRole("alertdialog")).toBeNull();
    await act(async () => { late(Response.json({ enabled: true, ring: RING })); });
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("opens the call with the line on the screen when the box's yes arrives without its text", async () => {
    await mountChat({ ready: true });
    doFetch.mockResolvedValueOnce(new Response("<", { status: 200 }));
    fireEvent.click(screen.getByTestId("ring-answer"));
    await pass();
    expect(started?.opening).toBe(RING.about);
  });

  it("waits for no answer of the box's for ever", async () => {
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const stop = new AbortController();
      setTimeout(() => stop.abort(new DOMException("late", "TimeoutError")), ms);
      return stop.signal;
    });
    await mountChat({ ready: true });
    const silent = (_url: string, init?: RequestInit) => new Promise<Response>((_, reject) => { init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)); });
    doFetch.mockImplementationOnce(silent);
    fireEvent.click(screen.getByTestId("ring-answer"));
    await pass();
    // Pressed again while the box is asked: nothing.
    fireEvent.click(screen.getByTestId("ring-later"));
    await pass();
    expect(replies).toEqual([]);
    await pass(10_000);
    expect(getUserMedia).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("ring-later"));
    await pass();
    expect(replies).toEqual([{ id: RING.id, reply: "later" }]);
    // The question what is ringing, too.
    const before = asked();
    doFetch.mockImplementationOnce(silent);
    await pass(RING_POLL_MS + 10_000 + RING_POLL_MS);
    expect(asked()).toBeGreaterThan(before + 1);
    vi.mocked(AbortSignal.timeout).mockRestore();
  });
});

describe("where it rings", () => {
  it.each([["for anyone but the owner, who may call all the same (TASK-4077)", { isOwner: false }], ["in the window of a single conversation", { openToAnswer: undefined }]])("not %s: the box is not even asked", async (_who, options) => {
    await mountChat(options);
    expect(asked()).toBe(0);
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("on a page without a microphone there is no Answer, and it says why", async () => {
    Object.defineProperty(window, "isSecureContext", { value: false, configurable: true });
    Object.defineProperty(navigator, "mediaDevices", { value: undefined, configurable: true });
    await mountChat();
    expect(screen.queryByTestId("ring-answer")).toBeNull();
    expect(screen.getByTestId("ring-insecure").textContent).toContain("secure page");
    expect(screen.getByTestId("ring-later")).toBeTruthy();
  });

  it("the box is hardly asked while the owner has it switched off", async () => {
    box = { enabled: false, ring: null, replyStatus: 200 };
    await mountChat();
    await pass(RING_IDLE_POLL_MS - 1_000);
    expect(asked()).toBe(1);
  });
});

describe("Settings → Voice → Calls: the assistant calls", () => {
  it("is off, shows what it may do once it is on, and saves every choice", async () => {
    const saved: unknown[] = [];
    let fail = false;
    doFetch.mockImplementation(async (_url: string, init?: RequestInit) => {
      if (!init?.method) return Response.json(DEFAULT_RING_SETTINGS);
      if (fail) return new Response("", { status: 500 });
      saved.push(JSON.parse(String(init.body)));
      return Response.json(saved.at(-1));
    });
    vi.useRealTimers();
    render(<CallRingSettings />);
    const enabled = await screen.findByTestId("ring-enabled");
    expect(enabled.getAttribute("aria-checked")).toBe("false");
    expect(screen.queryByTestId("ring-kinds")).toBeNull();
    fireEvent.click(enabled);
    const perDay = (await screen.findByTestId("ring-per-day")) as HTMLSelectElement;
    expect(perDay.value).toBe("2");
    expect((screen.getByTestId("ring-quietFrom") as HTMLSelectElement).value).toBe("23:00");
    await waitFor(() => expect(perDay.disabled).toBe(false));
    fireEvent.click(screen.getByTestId("ring-kind-good_news"));
    await waitFor(() => expect(perDay.disabled).toBe(false));
    fireEvent.change(screen.getByTestId("ring-quietTo"), { target: { value: "09:00" } });
    await waitFor(() => expect(saved).toHaveLength(3));
    expect(saved.at(-1)).toEqual({ ...DEFAULT_RING_SETTINGS, enabled: true, kinds: { urgent: true, job_done: true, good_news: false }, quietTo: "09:00" });
    await waitFor(() => expect(perDay.disabled).toBe(false));
    fail = true;
    fireEvent.change(perDay, { target: { value: "5" } });
    expect(await screen.findByText("That could not be saved. Try again.")).toBeTruthy();
    expect(perDay.value).toBe("2");
  });
});
