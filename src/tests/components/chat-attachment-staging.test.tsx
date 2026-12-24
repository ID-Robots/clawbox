import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@/tests/helpers/test-utils";
import ChatPopup from "@/components/ChatPopup";
import { resetHarnessCache } from "@/lib/client-harness";
import { dispatchChatAttachment } from "@/lib/ui-events";

// A jsdom mount of `ChatPopup` — the fake gateway handshake, the model seed,
// the transcript — costs seconds under a full parallel run, and a case does it
// once and then waits on several sub-5 s `waitFor`s in series. Every component
// suite that mounts it declares both ceilings; `test-timeout-hygiene.test.ts`
// is the rule, and says there why 5 s is the wrong budget here and 30 s still
// fails a test that has genuinely hung.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });


/**
 * TASK-417: the device accepted an attached image and then answered that it
 * could not see it.
 *
 * Half of that was a missing vision model (covered by the configure-route and
 * gateway-pre-start tests). The other half is here: the composer uploaded to
 * the Files API, which writes to `$HOME/uploads`, and then named that absolute
 * path in the message. OpenClaw reads media only from a fixed root allowlist
 * (`buildMediaLocalRoots`), and `$HOME/uploads` is not on it, so the `image`
 * tool answered "Local media path is not under an allowed directory" — proven
 * on a lab box on 2026-08-21 with the exact path the composer produces.
 *
 * Asserting on the component rather than on source text: the upload URL and the
 * `[Attached file: …]` line are two different callbacks that have to agree, and
 * what matters to a customer is that the path the agent is handed is one it can
 * open.
 */

const STAGED_PATH = "/home/clawbox/.openclaw/media/chat-attachments/paste-1.png";

type Frame = Record<string, unknown>;

const instances: FakeGatewayWs[] = [];
const sentFrames: Frame[] = [];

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
    setTimeout(() => this.emit({ type: "event", event: "connect.challenge", payload: { nonce: "test-nonce" } }), 0);
  }

  send(raw: string) {
    let frame: Frame;
    try {
      frame = JSON.parse(raw) as Frame;
    } catch {
      return;
    }
    if (frame.type !== "req") return;
    sentFrames.push(frame);
    const id = frame.id as string;
    if (frame.method === "connect") {
      this.respond(id, { snapshot: { sessionDefaults: { mainSessionKey: "agent:main:main" } } });
      return;
    }
    if (frame.method === "chat.history") {
      this.respond(id, { messages: [] });
      return;
    }
    // Any other request is a turn. Ack it and then close it out: the surface
    // opens with an automatic greeting, and a run that never finishes leaves
    // `sending` true, which queues the turn under test instead of sending it.
    const runId = `run-${sentFrames.length}`;
    this.respond(id, { runId, status: "started" });
    setTimeout(() => this.emit({
      type: "event",
      event: "chat",
      payload: {
        runId,
        sessionKey: "agent:main:main",
        state: "final",
        stopReason: "stop",
        message: { role: "assistant", content: [{ type: "text", text: "ok" }], timestamp: 1787260000000 },
      },
    }), 1);
  }

  close() { this.readyState = FakeGatewayWs.CLOSED; }
  addEventListener() {}
  removeEventListener() {}

  private respond(id: string, payload: unknown) {
    setTimeout(() => this.emit({ type: "res", id, ok: true, payload }), 0);
  }

  emit(data: unknown) {
    this.onmessage?.({ data: JSON.stringify(data) } as MessageEvent);
  }
}

/** Every URL the component fetched, in order. */
const fetchedUrls: string[] = [];

function installFetch() {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: unknown) => {
      const url = String(input);
      fetchedUrls.push(url);
      if (url.includes("/setup-api/gateway/ws-config")) {
        return { ok: true, json: async () => ({ token: "t", wsUrl: "ws://localhost/gw" }) };
      }
      if (url.includes("/setup-api/harness/active")) {
        return { ok: true, json: async () => ({ active: "openclaw", edition: "openclaw" }) };
      }
      if (url.includes("/setup-api/chat/model")) {
        return { ok: true, json: async () => ({ options: [], activeOptionId: "" }) };
      }
      if (url.includes("/setup-api/chat/attachments")) {
        return { ok: true, json: async () => ({ ok: true, name: "paste-1.png", path: STAGED_PATH }) };
      }
      return { ok: true, json: async () => ({}) };
    }),
  );
}

/**
 * Wait until the composer is live.
 *
 * The paste handler is a no-op until the socket says `connected` — pasting
 * before the handshake lands makes this test silently assert nothing.
 */
async function connected() {
  await waitFor(() => {
    expect(sentFrames.some((f) => f.method === "chat.history")).toBe(true);
  });
}

/** Paste one PNG into the composer, the way Ctrl+V on a screenshot does. */
function pasteImage(textarea: HTMLElement) {
  const file = new File([new Uint8Array([1, 2, 3])], "image.png", { type: "image/png" });
  fireEvent.paste(textarea, {
    clipboardData: {
      items: [{ kind: "file", type: "image/png", getAsFile: () => file }],
    },
  });
}

describe("device chat attachment staging", () => {
  beforeEach(() => {
    instances.length = 0;
    sentFrames.length = 0;
    fetchedUrls.length = 0;
    resetHarnessCache();
    window.localStorage.clear();
    // jsdom has no layout engine, so the transcript's auto-scroll has nothing
    // to call. Unrelated to what is under test.
    Element.prototype.scrollIntoView = vi.fn();
    installFetch();
    vi.stubGlobal("WebSocket", FakeGatewayWs as unknown as typeof WebSocket);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    resetHarnessCache();
  });

  it("uploads a pasted image to the staging route, not the Files API", async () => {
    render(<ChatPopup isOpen onClose={() => {}} />);
    const textarea = await screen.findByRole("textbox");
    await connected();

    pasteImage(textarea);

    await waitFor(() => {
      expect(fetchedUrls.some((u) => u.includes("/setup-api/chat/attachments"))).toBe(true);
    });
    // $HOME/uploads is outside OpenClaw's media allowlist — going back to it
    // is the regression this test exists to catch.
    expect(fetchedUrls.some((u) => u.includes("/setup-api/files"))).toBe(false);
  });

  it("hands the agent the staged path, inside an allowed media root", async () => {
    render(<ChatPopup isOpen onClose={() => {}} />);
    const textarea = await screen.findByRole("textbox");
    await connected();

    pasteImage(textarea);
    await waitFor(() => expect(document.body.textContent).toContain("paste-1.png"));

    fireEvent.change(textarea, { target: { value: "what is in this picture?" } });
    fireEvent.keyDown(textarea, { key: "Enter", shiftKey: false });

    // The turn we typed, not whatever else the surface sends on open.
    const message = await waitFor(() => {
      const text = sentFrames
        .filter((f) => f.method === "chat.send")
        .map((f) => String((f.params as { message?: unknown }).message ?? ""))
        .find((m) => m.includes("what is in this picture?"));
      expect(text).toBeDefined();
      return text as string;
    });

    expect(message).toContain(`[Attached file: ${STAGED_PATH}]`);
    expect(message).not.toContain("/uploads/");
  });
});

/**
 * TASK-2881: Clawdle's Ask in chat hands the composer a picture that is
 * ALREADY staged (CHAT_ATTACH_EVENT). It joins the attachments unsent, with
 * the composer focused, and goes out with the owner's own question — or, on
 * a harness that cannot look at pictures, the composer says so.
 */
describe("a file handed to the chat already staged", () => {
  const CANVAS_PATH = "/home/clawbox/.openclaw/media/chat-attachments/clawdle-canvas.png";

  beforeEach(() => {
    instances.length = 0;
    sentFrames.length = 0;
    fetchedUrls.length = 0;
    resetHarnessCache();
    window.localStorage.clear();
    Element.prototype.scrollIntoView = vi.fn();
    installFetch();
    vi.stubGlobal("WebSocket", FakeGatewayWs as unknown as typeof WebSocket);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    resetHarnessCache();
  });

  const turnsNaming = (p: string) => sentFrames
    .filter((f) => f.method === "chat.send")
    .map((f) => String((f.params as { message?: unknown }).message ?? ""))
    .filter((m) => m.includes(p));

  it("lands in the composer attached and UNSENT, then goes out with the owner's question", async () => {
    render(<ChatPopup isOpen onClose={() => {}} />);
    const textarea = await screen.findByRole("textbox");
    await connected();

    act(() => dispatchChatAttachment({ name: "clawdle-canvas.png", path: CANVAS_PATH, type: "image/png" }));
    await waitFor(() => expect(document.body.textContent).toContain("clawdle-canvas.png"));
    await waitFor(() => expect(document.activeElement).toBe(textarea));
    // Nothing was staged again and nothing was sent.
    expect(fetchedUrls.some((u) => u.includes("/setup-api/chat/attachments"))).toBe(false);
    await new Promise((r) => setTimeout(r, 30));
    expect(turnsNaming(CANVAS_PATH)).toEqual([]);

    fireEvent.change(textarea, { target: { value: "what did I draw?" } });
    fireEvent.keyDown(textarea, { key: "Enter", shiftKey: false });
    const message = await waitFor(() => {
      const [text] = turnsNaming(CANVAS_PATH);
      expect(text).toBeDefined();
      return text;
    });
    expect(message).toContain("what did I draw?");
    expect(message).toContain(`[Attached file: ${CANVAS_PATH}]`);
  });

  it("says why when this harness cannot look at pictures, and attaches nothing", async () => {
    const base = fetch as unknown as (input: unknown) => Promise<unknown>;
    let factsRead = false;
    vi.stubGlobal("fetch", vi.fn(async (input: unknown) => {
      if (String(input).includes("/setup-api/chat/capabilities")) {
        factsRead = true;
        return { ok: true, json: async () => ({ facts: { openclawCannotSeePictures: true } }) };
      }
      return base(input);
    }));
    render(<ChatPopup isOpen onClose={() => {}} />);
    await screen.findByRole("textbox");
    await connected();
    await waitFor(() => expect(factsRead).toBe(true));
    await new Promise((r) => setTimeout(r, 30));

    act(() => dispatchChatAttachment({ name: "clawdle-canvas.png", path: CANVAS_PATH, type: "image/png" }));
    const error = await screen.findByTestId("chat-attachment-error");
    // "This ClawBox cannot look at pictures yet, so {name} was not attached."
    expect(error.textContent).toContain("chat.attachment.error.noPictures");
    expect(screen.queryByTestId("chat-attachments")).toBeNull();
  });
});

/**
 * TASK-3951: a phone's or tablet's camera, one tap from the message box. The
 * photo takes the attach button's own path, so what is new is where the button
 * stands, what its file input asks the phone for, and when it is not there.
 */
describe("the camera button", () => {
  const originalMatchMedia = window.matchMedia;

  function device({ touch, portrait = false }: { touch: boolean; portrait?: boolean }) {
    window.matchMedia = ((query: string) => ({
      matches: query.includes("portrait") ? portrait : query === "(any-pointer: coarse)" && touch,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia;
  }

  /** Presses the button and answers the file input it opened. */
  function openCamera(): HTMLInputElement {
    const open = vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(() => {});
    fireEvent.click(screen.getByTestId("chat-camera"));
    expect(open).toHaveBeenCalledTimes(1);
    const input = open.mock.contexts[0] as HTMLInputElement;
    open.mockRestore();
    return input;
  }

  const photo = () => new File([new Uint8Array([1, 2, 3])], "image.jpg", { type: "image/jpeg" });
  const attached = () => screen.queryByTestId("chat-attachments")?.querySelectorAll(".chat-chip").length ?? 0;

  beforeEach(() => {
    instances.length = 0;
    sentFrames.length = 0;
    fetchedUrls.length = 0;
    resetHarnessCache();
    window.localStorage.clear();
    Element.prototype.scrollIntoView = vi.fn();
    installFetch();
    vi.stubGlobal("WebSocket", FakeGatewayWs as unknown as typeof WebSocket);
  });

  afterEach(() => {
    window.matchMedia = originalMatchMedia;
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    resetHarnessCache();
  });

  it("stands beside the + of an upright phone and asks for one picture from the back camera", async () => {
    device({ touch: true, portrait: true });
    render(<ChatPopup isOpen onClose={() => {}} mobile />);
    await connected();

    const camera = screen.getByTestId("chat-camera");
    expect(camera).toBeEnabled();
    expect(camera).toHaveAccessibleName("chat.takePhoto");
    expect(camera.previousElementSibling).toBe(screen.getByTestId("composer-options-toggle"));

    const input = openCamera();
    expect(input).toHaveAttribute("type", "file");
    expect(input).toHaveAttribute("accept", "image/*");
    expect(input).toHaveAttribute("capture", "environment");
    expect(input).not.toHaveAttribute("multiple");
  });

  it("is on screen without unfolding anything on a phone on its side, and beside the paperclip on a tablet", async () => {
    device({ touch: true });
    const { unmount } = render(<ChatPopup isOpen onClose={() => {}} mobile />);
    await connected();
    expect(screen.queryByTestId("chat-attach")).toBeNull();
    expect(screen.getByTestId("chat-camera").previousElementSibling).toBe(screen.getByTestId("composer-options-toggle"));
    unmount();

    render(<ChatPopup isOpen onClose={() => {}} tabletPanelWidth={410} />);
    await connected();
    expect(screen.getByTestId("chat-camera").previousElementSibling).toBe(screen.getByTestId("chat-attach"));
    expect(screen.getAllByTestId("chat-camera")).toHaveLength(1);
  });

  it("adds each photo to the message, the same one again too, and a cancelled camera changes nothing", async () => {
    device({ touch: true, portrait: true });
    render(<ChatPopup isOpen onClose={() => {}} mobile />);
    await connected();
    const textarea = screen.getByRole("textbox");
    fireEvent.change(textarea, { target: { value: "what is this?" } });

    const input = openCamera();
    fireEvent.change(input, { target: { files: [photo()] } });
    await waitFor(() => expect(attached()).toBe(1));
    fireEvent.change(openCamera(), { target: { files: [] } });
    expect(attached()).toBe(1);
    expect(textarea).toHaveValue("what is this?");
    fireEvent.change(openCamera(), { target: { files: [photo()] } });
    await waitFor(() => expect(attached()).toBe(2));

    fireEvent.click(screen.getByTestId("chat-send"));
    await waitFor(() => {
      const sent = sentFrames.map((f) => String((f.params as { message?: unknown } | undefined)?.message ?? "")).find((m) => m.includes("what is this?"));
      expect(sent?.split(`[Attached file: ${STAGED_PATH}]`)).toHaveLength(3);
    });
  });

  it("is not there with a mouse only", async () => {
    device({ touch: false, portrait: true });
    const { unmount } = render(<ChatPopup isOpen onClose={() => {}} />);
    await connected();
    expect(screen.getByTestId("chat-attach")).toBeInTheDocument();
    expect(screen.queryByTestId("chat-camera")).toBeNull();
    unmount();
    render(<ChatPopup isOpen onClose={() => {}} mobile />);
    await connected();
    expect(screen.queryByTestId("chat-camera")).toBeNull();
  });

  it("is not there when pictures are not taken", async () => {
    device({ touch: true, portrait: true });
    const base = fetch as unknown as (input: unknown) => Promise<unknown>;
    vi.stubGlobal("fetch", vi.fn(async (input: unknown) => {
      if (String(input).includes("/setup-api/chat/capabilities")) {
        return { ok: true, json: async () => ({ facts: { openclawCannotSeePictures: true } }) };
      }
      return base(input);
    }));
    render(<ChatPopup isOpen onClose={() => {}} mobile />);
    await connected();
    await waitFor(() => expect(screen.queryByTestId("chat-camera")).toBeNull());
    // Documents still have their way in.
    fireEvent.click(screen.getByTestId("composer-options-toggle"));
    expect(screen.getByTestId("chat-attach")).toBeInTheDocument();
  });
});
