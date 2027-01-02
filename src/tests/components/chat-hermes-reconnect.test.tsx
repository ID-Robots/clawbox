import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@/tests/helpers/test-utils";
import ChatPopup from "@/components/ChatPopup";
import ChatApp from "@/components/ChatApp";
import { resetHarnessCache } from "@/lib/client-harness";

// Mounts of both chats: see test-timeout-hygiene.test.ts for the ceiling.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

/**
 * TASK-3965 on a Hermes box, which has no socket to lose: what drops is the
 * box itself (the network, a tunnel, its web server). The message on its way
 * was left as "Error: network error", and one typed meanwhile was never sent.
 */

const box = {
  up: true,
  /** Turns it ran, by the id each message was sent under. */
  ran: [] as string[],
  history: [] as Array<Record<string, unknown>>,
  /** Leaves a message's reply open, for the drop to cut. */
  slow: false,
  /** The turn still runs, though this page's requests are answered without a stream. */
  running: false,
  /** Stops lost on their way to the box. */
  lostStops: 0,
  /** Hermes does not confirm a Stop the box takes. */
  unconfirmed: false,
};
/** Every message that reached for the box, whether or not it answered. */
let posts: Array<{ turnId: string; message: string }> = [];
let cut: Array<() => void> = [];
/** What each Stop the box was sent named. */
let stops: string[] = [];

const json = (payload: unknown, status = 200) => ({ ok: status < 400, status, headers: { get: () => "application/json" }, json: async () => payload });
const row = (role: string, text: string, turnId?: string) => ({ role, text, timestamp: 1_700_000_000_000 + box.history.length, ...(turnId ? { turnId } : {}) });

/** An answer that starts and never ends, until the connection under it does. */
function openStream(text: string) {
  let sentText = false;
  return {
    ok: true,
    status: 200,
    headers: { get: (name: string) => (name.toLowerCase() === "content-type" ? "text/event-stream" : null) },
    body: {
      getReader: () => ({
        read: () => {
          if (!sentText) {
            sentText = true;
            return Promise.resolve({ done: false, value: new TextEncoder().encode(`event: delta\ndata: ${JSON.stringify({ text })}\n\n`) });
          }
          return new Promise((_resolve, reject) => { cut.push(() => reject(new TypeError("network error"))); });
        },
      }),
    },
  };
}

function answer(url: string, init?: RequestInit) {
  if (url.includes("/setup-api/harness/active")) return json({ active: "hermes", edition: "hermes" });
  if (url.includes("/setup-api/chat/capabilities")) {
    return json({ harness: "hermes", facts: { hasClawaiToken: false, hermesSupportsImages: false, hermesHasVisionRoute: false, hermesStreamsTurns: true, hasClawaiImageRoute: false } });
  }
  if (url.includes("/setup-api/hermes/models")) {
    return json({
      providers: [{ id: "clawai", name: "ClawBox AI", authenticated: true }],
      models: [{ id: "deepseek-v4-flash", name: "Flash" }],
      provider: "clawai", current: "deepseek-v4-flash", defaultModel: "deepseek-v4-flash", reasoning: "off",
    });
  }
  if (url.includes("/setup-api/chat/history")) return json({ messages: [...box.history], ...(box.running ? { liveTurn: true } : {}) });
  if (url.includes("/setup-api/chat/spoken-history")) return json({ items: [] });
  if (url.includes("/setup-api/hermes/chat") && init?.method === "POST") {
    const { turnId, message } = JSON.parse(String(init.body)) as { turnId: string; message: string };
    if (box.ran.includes(turnId)) return json({ text: "", harness: "hermes", alreadyTaken: true });
    box.ran.push(turnId);
    box.history.push(row("user", message, turnId));
    if (box.slow) return openStream("Half an ans");
    box.history.push(row("assistant", `Answer to ${message}`));
    return json({ text: `Answer to ${message}`, harness: "hermes" });
  }
  return json({});
}

async function advance(ms: number) {
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  for (let left = ms; left > 0; left -= 3_000) {
    await act(async () => { await vi.advanceTimersByTimeAsync(Math.min(left, 3_000)); });
  }
}

const field = () => screen.getByRole("textbox") as HTMLTextAreaElement;

async function type(text: string) {
  await act(async () => { fireEvent.change(field(), { target: { value: text } }); });
  await act(async () => { fireEvent.keyDown(field(), { key: "Enter", shiftKey: false }); });
  await advance(10);
}

async function boxGone() {
  box.up = false;
  await act(async () => { cut.splice(0).forEach((end) => end()); });
  await advance(10);
}

describe.each([
  ["the desktop popup", () => <ChatPopup isOpen onClose={() => {}} />],
  ["the full-page chat", () => <ChatApp />],
])("a Hermes box that stops answering and comes back, in %s", (_name, chat) => {
  beforeEach(async () => {
    vi.useFakeTimers({ shouldAdvanceTime: false });
    Object.assign(box, { up: true, ran: [], slow: false, running: false, lostStops: 0, unconfirmed: false });
    box.history = [row("assistant", "Earlier.")];
    posts = [];
    cut = [];
    stops = [];
    resetHarnessCache();
    window.localStorage.clear();
    Element.prototype.scrollIntoView = vi.fn();
    vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/setup-api/hermes/chat") && init?.method === "POST") posts.push(JSON.parse(String(init.body)));
      if (!box.up) throw new TypeError("Failed to fetch");
      if (init?.method === "DELETE" && box.lostStops > 0) {
        box.lostStops -= 1;
        throw new TypeError("Failed to fetch");
      }
      if (init?.method === "DELETE") {
        stops.push(url.slice(url.indexOf("turnId=")));
        if (box.unconfirmed) return json({ stopped: 0, unconfirmed: 1 });
      }
      return answer(url, init);
    }));
    render(chat());
    await advance(1_000);
    expect(screen.getByText("Earlier.")).toBeVisible();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    resetHarnessCache();
  });

  it("asks for the message on its way again, under the same id, and shows its reply", async () => {
    box.slow = true;
    await type("Tell me a story");
    await boxGone();

    expect(screen.getByTestId("chat-away")).toHaveAttribute("role", "status");
    expect(screen.queryByText(/^Error: /)).toBeNull();

    // Ten minutes away, the turn finished on the box meanwhile.
    await advance(600_000);
    box.history.push(row("assistant", "The whole story."));
    box.up = true;
    await advance(20_000);

    expect(screen.queryByTestId("chat-away")).toBeNull();
    expect(screen.getByText("The whole story.")).toBeVisible();
    expect(screen.getAllByText("Tell me a story")).toHaveLength(1);
    expect(screen.queryByTitle("chat.stop")).toBeNull();
    expect(screen.queryByText(/^Error: /)).toBeNull();
    expect(new Set(posts.map((post) => post.turnId)).size).toBe(1);
    expect(box.ran).toHaveLength(1);
  });

  it("says so when the box went down with the reply", async () => {
    box.slow = true;
    await type("Tell me a story");
    await boxGone();
    box.up = true;
    await advance(20_000);
    // Kept across the reads that follow: nothing else would explain the question.
    await advance(60_000);
    expect(screen.getAllByText(/The reply was cut off before it finished\./)).toHaveLength(1);
    expect(screen.queryByTitle("chat.stop")).toBeNull();
    expect(box.ran).toHaveLength(1);
  });

  it("stops the turn on the box once it is back, when Stop was pressed while away", async () => {
    box.slow = true;
    await type("Tell me a story");
    await boxGone();
    await act(async () => { fireEvent.click(screen.getByTitle("chat.stop")); });
    // Nobody could tell the box yet, so nothing says it stopped (TASK-4293).
    expect(screen.getByText("chat.stopUnconfirmed")).toBeVisible();
    expect(screen.queryByText("chat.stopped")).toBeNull();
    box.up = true;
    await advance(20_000);
    expect(posts).toHaveLength(1);
    expect(stops).toEqual([`turnId=${posts[0].turnId}&only=1`]);
    expect(screen.queryByTitle("chat.stop")).toBeNull();
  });

  it("goes on saying that the assistant may still be working when the Stop delivered late is not confirmed either (TASK-4293)", async () => {
    box.slow = true;
    box.unconfirmed = true;
    await type("Write four files");
    await boxGone();
    await act(async () => { fireEvent.click(screen.getByTitle("chat.stop")); });
    box.up = true;
    await advance(40_000);
    expect(stops).toEqual([`turnId=${posts[0].turnId}&only=1`]);
    expect(screen.getByText("chat.stopUnconfirmed")).toBeVisible();
    expect(screen.queryByText("chat.stopped")).toBeNull();
  });

  it("does not say Stopped when the box goes away after Stop was pressed, and ends the turn there once it is back (TASK-4293)", async () => {
    box.slow = true;
    await type("Write four files");
    box.lostStops = 1;
    await act(async () => { fireEvent.click(screen.getByTitle("chat.stop")); });
    await boxGone();
    expect(screen.getByText("chat.stopUnconfirmed")).toBeVisible();
    expect(screen.queryByText("chat.stopped")).toBeNull();

    box.up = true;
    await advance(20_000);
    expect(stops).toEqual([`turnId=${posts[0].turnId}&only=1`]);
    expect(box.ran).toEqual([posts[0].turnId]);
    expect(screen.queryByTitle("chat.stop")).toBeNull();
    expect(screen.queryByText("chat.stopped")).toBeNull();
  });

  it("tells the box of that Stop again when the connection drops under it", async () => {
    box.slow = true;
    await type("Tell me a story");
    await boxGone();
    await act(async () => { fireEvent.click(screen.getByTitle("chat.stop")); });
    box.lostStops = 1;
    box.up = true;
    await advance(40_000);
    expect(box.lostStops).toBe(0);
    expect(stops).toEqual([`turnId=${posts[0].turnId}&only=1`]);
  });

  it("does not call a reply cut off that the box is still writing", async () => {
    box.slow = true;
    await type("Tell me a story");
    await boxGone();
    box.running = true;
    box.up = true;
    await advance(20_000);
    expect(posts).toHaveLength(2);
    expect(screen.queryByText(/The reply was cut off before it finished\./)).toBeNull();
    box.running = false;
    box.history.push(row("assistant", "The whole story."));
    await advance(30_000);
    expect(screen.getByText("The whole story.")).toBeVisible();
  });

  it("sends a message typed while the box is away once, when it is back", async () => {
    await boxGone();
    await type("Are you there?");
    expect(screen.getByTestId("chat-away")).toBeVisible();
    expect(screen.queryByText(/^Error: /)).toBeNull();

    await advance(600_000);
    box.up = true;
    await advance(20_000);

    expect(screen.queryByTestId("chat-away")).toBeNull();
    expect(screen.getByText("Answer to Are you there?")).toBeVisible();
    expect(screen.getAllByText("Are you there?")).toHaveLength(1);
    expect(box.ran).toHaveLength(1);
  });

  it("comes back at once when the network does", async () => {
    await boxGone();
    await type("Hello?");
    await advance(120_000);
    box.up = true;
    await act(async () => { window.dispatchEvent(new Event("online")); });
    await advance(100);
    expect(box.ran).toHaveLength(1);
    expect(screen.queryByTestId("chat-away")).toBeNull();
  });

  it("goes on showing the conversation when a provider was saved: nothing restarts here", async () => {
    await act(async () => { window.dispatchEvent(new CustomEvent("clawbox:primary-ai-configured", { detail: {} })); });
    await advance(60_000);
    expect(screen.getByText("Earlier.")).toBeVisible();
  });
});
