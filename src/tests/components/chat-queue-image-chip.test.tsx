import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@/tests/helpers/test-utils";
import ChatPopup from "@/components/ChatPopup";
import { resetHarnessCache } from "@/lib/client-harness";

// A jsdom mount of `ChatPopup` costs seconds under a full parallel run; see
// `test-timeout-hygiene.test.ts` for why every suite that mounts it declares
// both ceilings.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

/**
 * TASK-3643: a message sent while the agent is still answering waits in the
 * queue as a dashed chip. A pasted image in it was invisible there — the chip
 * drew the text alone, and an image-only message drew an empty chip — because
 * the send released the composer's thumbnails before queueing the turn.
 *
 * The chip now shows each attached picture from the same object URL the
 * composer drew it with, and that URL is released when the turn leaves the
 * queue (drained or removed with ×), not before.
 */

const SEED_TEXT = "Ready when you are.";
const SESSION = "agent:main:main";

const sent: Array<Record<string, unknown>> = [];
const sockets: FakeGatewayWs[] = [];
const socket = () => sockets[sockets.length - 1] ?? null;
const revoked: string[] = [];
let nextBlobId = 0;
let nextStaged = 0;

function assistantMessage(text: string, timestamp: number) {
  return { role: "assistant", content: [{ type: "text", text }], timestamp };
}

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
    if (frame.method === "connect") {
      this.respond(id, { snapshot: { sessionDefaults: { mainSessionKey: SESSION } } });
      return;
    }
    if (frame.method === "chat.history") {
      this.respond(id, { messages: [assistantMessage(SEED_TEXT, 500)] });
      return;
    }
    this.respond(id, { runId: "r1", status: "started" });
  }

  close() {}

  private respond(id: string, payload: unknown) {
    setTimeout(() => this.emit({ type: "res", id, ok: true, payload }), 0);
  }

  emit(data: unknown) {
    this.onmessage?.({ data: JSON.stringify(data) } as MessageEvent);
  }
}

function installFetch() {
  vi.stubGlobal("fetch", vi.fn(async (input: unknown) => {
    const url = String(input);
    if (url.includes("/setup-api/gateway/ws-config")) {
      return { ok: true, status: 200, json: async () => ({ token: "t", wsUrl: "ws://localhost/gw" }) };
    }
    if (url.includes("/setup-api/harness/active")) {
      return { ok: true, status: 200, json: async () => ({ active: "openclaw", edition: "openclaw" }) };
    }
    if (url.includes("/setup-api/chat/model")) {
      return { ok: true, status: 200, json: async () => ({ options: [], activeOptionId: "" }) };
    }
    if (url.includes("/setup-api/chat/attachments")) {
      const name = `paste-${++nextStaged}.png`;
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, name, path: `/home/clawbox/.openclaw/media/chat-attachments/${name}` }),
      };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  }));
}

/** Every chat.send frame's params, in arrival order. */
function chatSends(): Array<Record<string, unknown>> {
  return sent.filter((f) => f.method === "chat.send").map((f) => (f.params ?? {}) as Record<string, unknown>);
}

function emitFinal(text: string) {
  socket()?.emit({
    type: "event",
    event: "chat",
    payload: { sessionKey: SESSION, state: "final", message: assistantMessage(text, Date.now()) },
  });
}

async function flush() {
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}

/** Mount, then start a turn that stays running until `emitFinal`. */
async function mountWithRunInFlight() {
  const { unmount } = render(<ChatPopup isOpen onClose={() => {}} />);
  await waitFor(() => expect(socket()).not.toBeNull());
  await screen.findByText(SEED_TEXT);
  const textarea = await screen.findByRole("textbox");
  fireEvent.change(textarea, { target: { value: "a long question" } });
  fireEvent.keyDown(textarea, { key: "Enter", shiftKey: false });
  await waitFor(() => expect(chatSends()).toHaveLength(1));
  return { textarea, unmount };
}

/** Paste one image and wait until the composer strip shows it staged. */
async function pasteImage(textarea: HTMLElement) {
  const file = new File([new Uint8Array([1, 2, 3])], "image.png", { type: "image/png" });
  fireEvent.paste(textarea, { clipboardData: { items: [{ kind: "file", type: "image/png", getAsFile: () => file }] } });
  await waitFor(() => expect(screen.getByTestId("chat-attachments").querySelector("img")).toBeTruthy());
}

describe("queued chat message with a pasted image (TASK-3643)", () => {
  beforeEach(() => {
    sent.length = 0;
    sockets.length = 0;
    revoked.length = 0;
    nextBlobId = 0;
    nextStaged = 0;
    resetHarnessCache();
    window.localStorage.clear();
    Element.prototype.scrollIntoView = vi.fn();
    vi.stubGlobal("WebSocket", FakeGatewayWs as unknown as typeof WebSocket);
    installFetch();
    // jsdom has no object URLs: stubbed, and every release recorded.
    vi.stubGlobal("URL", {
      ...URL,
      createObjectURL: vi.fn(() => `blob:preview-${++nextBlobId}`),
      revokeObjectURL: vi.fn((u: string) => { revoked.push(u); }),
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    resetHarnessCache();
  });

  it("shows the image beside the text in the queued chip, and releases it once the turn is sent", async () => {
    const { textarea } = await mountWithRunInFlight();

    await pasteImage(textarea);
    fireEvent.change(textarea, { target: { value: "image here" } });
    fireEvent.keyDown(textarea, { key: "Enter", shiftKey: false });

    const chip = await screen.findByTestId("chat-queued-send");
    expect(chip.textContent).toContain("image here");
    expect(chip.querySelector("img")?.getAttribute("src")).toBe("blob:preview-1");
    // Queued, not sent: the thumbnail is still on screen, so still alive.
    expect(chatSends()).toHaveLength(1);
    expect(revoked).not.toContain("blob:preview-1");

    await act(async () => { emitFinal("first answer"); });
    await flush();

    // Drained: the turn went out with its image, the chip is gone, and so is
    // the object URL behind it.
    await waitFor(() => expect(chatSends()).toHaveLength(2));
    expect(JSON.stringify(chatSends()[1])).toContain("paste-1.png");
    expect(screen.queryByTestId("chat-queued-send")).toBeNull();
    await waitFor(() => expect(revoked).toContain("blob:preview-1"));
  });

  it("gives an image-only message a chip with its thumbnail, and × drops the whole message", async () => {
    const { textarea } = await mountWithRunInFlight();

    await pasteImage(textarea);
    fireEvent.keyDown(textarea, { key: "Enter", shiftKey: false });

    const chip = await screen.findByTestId("chat-queued-send");
    expect(chip.querySelector("img")?.getAttribute("src")).toBe("blob:preview-1");
    expect(revoked).not.toContain("blob:preview-1");

    fireEvent.click(within(chip).getByRole("button"));

    await waitFor(() => expect(screen.queryByTestId("chat-queued-send")).toBeNull());
    await waitFor(() => expect(revoked).toContain("blob:preview-1"));

    // Cancelled means never sent, picture included.
    await act(async () => { emitFinal("first answer"); });
    await flush();
    expect(chatSends()).toHaveLength(1);
  });

  it("releases a queued thumbnail when the chat unmounts", async () => {
    const { textarea, unmount } = await mountWithRunInFlight();

    await pasteImage(textarea);
    fireEvent.keyDown(textarea, { key: "Enter", shiftKey: false });
    await screen.findByTestId("chat-queued-send");
    expect(revoked).not.toContain("blob:preview-1");

    unmount();
    expect(revoked).toContain("blob:preview-1");
  });
});
