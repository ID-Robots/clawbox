// The earlier conversation after a long task (TASK-4314), on both chats, against
// a scripted gateway that pages the way OpenClaw 2026.12.22 does (read off the
// real one): a page is the last `limit` ROWS, each command and each result one
// of them; `olderCursor` names the page before it and is absent at the start;
// a delta after a turn carries that turn's commands as rows too.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor } from "@/tests/helpers/test-utils";
import ChatApp from "@/components/ChatApp";
import ChatPopup from "@/components/ChatPopup";
import { resetHarnessCache } from "@/lib/client-harness";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const SESSION = "agent:main:main";
type Row = Record<string, unknown> & { __openclaw: { id: string } };

let clock = 1_787_000_000_000;
const row = (id: string, role: string, content: unknown): Row => ({ role, content, timestamp: clock++, __openclaw: { id } });
const talk = (n: number): Row[] => [
  row(`q${n}`, "user", `Question ${n}?`),
  row(`a${n}`, "assistant", [{ type: "text", text: `Answer ${n}.` }]),
];
const talks = (count: number) => Array.from({ length: count }, (_, i) => talk(i + 1)).flat();
const commands = (n: number, tag: string): Row[] => Array.from({ length: n }, (_, i) => [
  row(`${tag}c${i}`, "assistant", [{ type: "toolCall", id: `${tag}${i}`, name: "exec", arguments: { command: "true" } }]),
  row(`${tag}r${i}`, "toolResult", [{ type: "text", text: `line ${i}` }]),
]).flat();

/** The conversation the gateway holds, and the reads asked of it. */
let held: Row[] = [];
let reads: Array<{ limit: number; cursor?: string }> = [];
/** An older page waits here until the test lets it go. */
let gate: Promise<void> | null = null;
const olderReads = () => reads.filter((r) => r.cursor?.startsWith("history-page:"));
const instances: FakeGatewayWs[] = [];

function historyAnswer({ limit, cursor }: { limit: number; cursor?: string }) {
  if (cursor?.startsWith("delta:")) {
    return { kind: "delta", messages: held.slice(Number(cursor.slice(6))).map((message) => ({ sessionKey: SESSION, message })), deltaCursor: `delta:${held.length}` };
  }
  const older = cursor?.startsWith("history-page:");
  const end = older ? held.findIndex((r) => r.__openclaw.id === cursor!.slice(13)) : held.length;
  const start = Math.max(0, end - limit);
  return {
    messages: held.slice(start, end),
    ...(start > 0 ? { olderCursor: `history-page:${held[start].__openclaw.id}` } : {}),
    ...(older ? {} : { deltaCursor: `delta:${held.length}` }),
  };
}

class FakeGatewayWs {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  readyState = FakeGatewayWs.OPEN;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onopen: (() => void) | null = null;

  constructor(public url: string) {
    instances.push(this);
    setTimeout(() => this.emit({ type: "event", event: "connect.challenge", payload: { nonce: "n" } }), 0);
  }

  send(raw: string) {
    const frame = JSON.parse(raw) as { type: string; id: string; method: string; params: { limit: number; cursor?: string } };
    if (frame.type !== "req") return;
    let payload: unknown = {};
    let wait: Promise<void> | null = null;
    if (frame.method === "connect") payload = { snapshot: { sessionDefaults: { mainSessionKey: SESSION } } };
    if (frame.method === "chat.history") {
      reads.push(frame.params);
      if (frame.params.cursor?.startsWith("history-page:")) wait = gate;
      payload = historyAnswer(frame.params);
    }
    void Promise.resolve(wait).then(() => setTimeout(() => this.emit({ type: "res", id: frame.id, ok: true, payload }), 0));
  }

  close() { this.readyState = FakeGatewayWs.CLOSED; }
  addEventListener() {}
  removeEventListener() {}
  emit(data: unknown) { this.onmessage?.({ data: JSON.stringify(data) } as MessageEvent); }
}

/** A transcript 40 px a bubble, its position clamped to it, as a browser keeps it. */
function browserGeometry(el: HTMLElement) {
  const height = () => el.querySelectorAll(".chat-row").length * 40 + 40;
  let top = 0;
  Object.defineProperty(el, "scrollHeight", { configurable: true, get: height });
  Object.defineProperty(el, "clientHeight", { configurable: true, get: () => 300 });
  Object.defineProperty(el, "scrollTop", { configurable: true, get: () => top, set: (v: number) => { top = Math.max(0, Math.min(v, height() - 300)); } });
}

async function scrollToTop(el: HTMLElement) {
  await act(async () => {
    el.dispatchEvent(new WheelEvent("wheel", { deltaY: -9999, bubbles: true }));
    el.scrollTop = 0;
    el.dispatchEvent(new Event("scroll"));
  });
}

const settle = (ms = 80) => act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); });

beforeEach(() => {
  held = [];
  reads = [];
  gate = null;
  instances.length = 0;
  window.localStorage.clear();
  resetHarnessCache();
  vi.stubGlobal("WebSocket", FakeGatewayWs as unknown as typeof WebSocket);
  vi.stubGlobal("fetch", vi.fn(async (input: unknown) => {
    const url = String(input);
    const body = url.includes("/gateway/ws-config") ? { token: "t", wsUrl: "ws://localhost/gw" }
      : url.includes("/harness/active") ? { active: "openclaw", edition: "openclaw" }
        : url.includes("/chat/model") ? { options: [], activeOptionId: "" }
          : url.includes("/chat/spoken-history") ? { items: [] } : {};
    return { ok: true, json: async () => body };
  }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const SURFACES = [
  { name: "the full-page chat", mount: () => render(<ChatApp />), testId: "chatapp-transcript" },
  { name: "the mascot chat", mount: () => render(<ChatPopup isOpen onClose={() => {}} />), testId: "chat-transcript" },
] as const;

describe.each(SURFACES)("$name, scrolled back", ({ mount, testId }) => {
  /** The questions on screen, top to bottom. */
  const questions = () => Array.from(screen.getByTestId(testId).querySelectorAll('.chat-row[data-role="user"]')).map((el) => /Question \d+/.exec(el.textContent ?? "")?.[0]);
  const numbered = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `Question ${from + i}`);

  async function open(text: string) {
    mount();
    await screen.findByText(text);
    const transcript = screen.getByTestId(testId);
    browserGeometry(transcript);
    // Opened on its newest line.
    transcript.scrollTop = transcript.scrollHeight;
    await act(async () => { transcript.dispatchEvent(new Event("scroll")); });
    await settle();
    return transcript;
  }

  it("still shows the question and answer before a task whose commands fill the newest page", async () => {
    held = [...talk(1), ...commands(30, "x")];
    await open("Question 1?");
    expect(screen.getByText("Answer 1.")).toBeInTheDocument();
  });

  it("asks for the next older page once at the top, puts it above, and stops at the start", async () => {
    held = talks(140);
    const transcript = await open("Answer 140.");
    expect(questions()).toEqual(numbered(116, 140));
    expect(olderReads()).toHaveLength(0);

    let letGo = () => {};
    gate = new Promise((resolve) => { letGo = resolve; });
    await scrollToTop(transcript);
    await scrollToTop(transcript);
    expect(screen.getByTestId("chat-older")).toHaveTextContent("Loading older messages…");
    expect(olderReads()).toHaveLength(1);
    const before = transcript.scrollHeight;
    const reading = screen.getByText("Question 116?");
    letGo();
    await waitFor(() => expect(questions()).toEqual(numbered(16, 140)));
    gate = null;
    // The line being read is the same bubble, and stands where it stood.
    expect(screen.getByText("Question 116?")).toBe(reading);
    expect(transcript.scrollTop).toBe(transcript.scrollHeight - before);
    expect(olderReads()).toHaveLength(1);

    await scrollToTop(transcript);
    await waitFor(() => expect(questions()).toEqual(numbered(1, 140)));
    expect(screen.getByTestId("chat-older-start")).toHaveTextContent("This is the start of the conversation");
    const asked = reads.length;
    await scrollToTop(transcript);
    await settle();
    expect(reads).toHaveLength(asked);
  });

  it("keeps the older messages on screen when a turn with commands ends", async () => {
    held = talks(60);
    const transcript = await open("Answer 60.");
    await scrollToTop(transcript);
    await waitFor(() => expect(questions()).toEqual(numbered(1, 60)));

    const asked = reads.length;
    held = [...held, row("q61", "user", "Question 61?"), ...commands(30, "y"), row("a61", "assistant", [{ type: "text", text: "Answer 61." }])];
    await act(async () => {
      instances[instances.length - 1].emit({ type: "event", event: "session.message", payload: { sessionKey: SESSION, message: held[held.length - 1] } });
    });
    await screen.findByText("Answer 61.", {}, { timeout: 5_000 });
    await waitFor(() => expect(reads.length).toBeGreaterThan(asked));
    await settle();
    expect(questions()).toEqual(numbered(1, 61));
    expect(transcript.scrollTop).toBeLessThan(transcript.scrollHeight - 300);
  });
});
