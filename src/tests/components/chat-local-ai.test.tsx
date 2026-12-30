import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@/tests/helpers/test-utils";
import ChatPopup from "@/components/ChatPopup";
import ChatApp from "@/components/ChatApp";
import {
  _resetLocalAiBannerForTest,
  chatOnLocalAi,
  LOCAL_AI_BANNER_DISMISSED_KEY,
} from "@/components/LocalAiChatBanner";
import { DESKTOP_OWN_TURN } from "@/lib/chat-scope";
import { resetHarnessCache } from "@/lib/client-harness";
import { installHermesBox, mountHermesChat } from "@/tests/helpers/hermes-chat-box";

// The same ceiling the sibling chat suites take.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

/**
 * The chat on Local AI — a model on the box itself, read into memory on the
 * first reply after it was idle, which can take a minute.
 *
 * Pinned: the note at the top of the chat ("Running on this box…") shows only
 * while the active model is local, and stays closed once closed; and while a
 * Local AI turn waits for its first token the status line says the model is
 * loading — only while llama-server answers that it is not ready — in place of
 * a spinner verb, until the first token arrives.
 *
 * TASK-2127, a long conversation switched to Local AI: one larger than the
 * local window gets a card instead of a minutes-long compaction on the box —
 * "Start a new chat with Local AI" (one click, the waiting message goes with
 * it) or "Shorten this conversation first" (the gateway's `sessions.compact`)
 * — and a turn whose compaction runs says "Shortening the conversation…".
 */

type Frame = Record<string, unknown>;

const sentFrames: Frame[] = [];
let activeSource: "local" | "primary" = "local";
/** The model in the Local AI slot, and whether the slot is an external engine. */
let localModel = "llamacpp/gemma4-e2b-it-q4_0";
let localExternal = false;
/** Held until resolved: the turn's first token (a delta), then its final. */
let firstToken: Promise<void> = Promise.resolve();
let finalReply: Promise<void> = Promise.resolve();
let releaseFirstToken: () => void = () => {};
let releaseFinal: () => void = () => {};
/** What `sessions.describe` answers for the main conversation's size (other keys: a short chat). */
let mainTokens = 0;
/** llama-server's readiness, as /setup-api/llamacpp/status answers it. */
let llamaRunning = false;
/** The core's compaction frames around a turn, and when the second one comes. */
let emitCompaction = false;
let compactionDone: Promise<void> = Promise.resolve();
let releaseCompaction: () => void = () => {};
/** When `sessions.compact` answers. */
let compactGate: Promise<void> = Promise.resolve();
let releaseCompact: () => void = () => {};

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
    setTimeout(() => this.emit({ type: "event", event: "connect.challenge", payload: { nonce: "test-nonce" } }), 0);
  }

  send(raw: string) {
    let frame: Frame;
    try { frame = JSON.parse(raw) as Frame; } catch { return; }
    if (frame.type !== "req") return;
    sentFrames.push(frame);
    const id = frame.id as string;
    if (frame.method === "connect") {
      this.respond(id, { snapshot: { sessionDefaults: { mainSessionKey: "agent:main:main" } } });
      return;
    }
    if (frame.method === "chat.history") { this.respond(id, { messages: [] }); return; }
    const params = (frame.params ?? {}) as Record<string, unknown>;
    if (frame.method === "sessions.describe") {
      const tokens = params.key === "agent:main:main" ? mainTokens : 2400;
      this.respond(id, { session: { key: params.key, totalTokens: tokens, contextTokens: 32768 } });
      return;
    }
    if (frame.method === "sessions.compact") {
      void compactGate.then(() => {
        mainTokens = 9000;
        this.respond(id, { ok: true, key: params.key, compacted: true, result: { tokensBefore: 100460, tokensAfter: 9000 } });
      });
      return;
    }
    if (frame.method !== "chat.send") { this.respond(id, {}); return; }
    const runId = `run-${sentFrames.length}`;
    const sessionKey = String(params.sessionKey ?? "agent:main:main");
    this.respond(id, { runId, status: "started" });
    if (emitCompaction) {
      const compaction = (phase: "start" | "end") => ({
        type: "event", event: "agent", payload: { runId, sessionKey, stream: "compaction", data: { phase } },
      });
      setTimeout(() => this.emit(compaction("start")), 0);
      void compactionDone.then(() => this.emit(compaction("end")));
    }
    const event = (state: "delta" | "final", text: string) => ({
      type: "event",
      event: "chat",
      payload: {
        runId,
        sessionKey,
        state,
        ...(state === "final" ? { stopReason: "stop" } : {}),
        message: { role: "assistant", content: [{ type: "text", text }], timestamp: 1787260000000 },
      },
    });
    void firstToken.then(() => {
      this.emit(event("delta", "Gemma here"));
      void finalReply.then(() => this.emit(event("final", "Gemma here, on the box.")));
    });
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

function modelState() {
  const local = { id: localModel, label: "Gemma 4 Local", model: localModel, provider: localModel.split("/")[0], available: true, settingsSection: "localAi", isLocal: true };
  const cloud = { id: "anthropic/claude-sonnet-4-6", label: "Anthropic Claude", model: "anthropic/claude-sonnet-4-6", provider: "anthropic", available: true, settingsSection: "ai", isLocal: false };
  const active = activeSource === "local" ? local : cloud;
  return {
    activeOptionId: active.id,
    activeModel: active.model,
    activeSource,
    activeLabel: active.label,
    options: [cloud, local],
    primary: { available: true, label: cloud.label, model: cloud.model },
    local: { available: true, label: local.label, model: local.model, contextWindow: 32768, ...(localExternal ? { external: true } : {}) },
  };
}

let modelReads = 0;

function installFetch() {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: unknown) => {
      const url = String(input);
      if (url.includes("/setup-api/gateway/ws-config")) {
        return { ok: true, json: async () => ({ token: "t", wsUrl: "ws://localhost/gw" }) };
      }
      if (url.includes("/setup-api/harness/active")) {
        return { ok: true, json: async () => ({ active: "openclaw", edition: "openclaw" }) };
      }
      if (url.includes("/setup-api/chat/capabilities")) {
        return { ok: true, json: async () => ({ harness: "openclaw", facts: { hasClawaiToken: false, onboardingArmed: false } }) };
      }
      if (url.includes("/setup-api/chat/model")) {
        modelReads += 1;
        return { ok: true, json: async () => modelState() };
      }
      if (url.includes("/setup-api/llamacpp/status")) {
        return { ok: true, json: async () => ({ running: llamaRunning }) };
      }
      return { ok: true, json: async () => ({}) };
    }),
  );
}

/** Mount the chat and wait for it to have read which model is on. */
async function mount() {
  const view = render(<ChatPopup isOpen onClose={() => {}} />);
  await waitFor(() => expect(modelReads).toBeGreaterThan(0));
  const textarea = await screen.findByRole("textbox");
  await waitFor(() => expect(textarea).not.toBeDisabled());
  // A tick for the model state to land and render.
  await act(async () => {});
  return view;
}

async function send(text: string) {
  const textarea = await screen.findByRole("textbox");
  fireEvent.change(textarea, { target: { value: text } });
  fireEvent.keyDown(textarea, { key: "Enter" });
  await waitFor(() => expect(sentFrames.some((f) => f.method === "chat.send")).toBe(true));
}

const statusLine = () => screen.getByTestId("chat-turn-status");

describe("the chat on Local AI", () => {
  beforeEach(() => {
    sentFrames.length = 0;
    modelReads = 0;
    activeSource = "local";
    localModel = "llamacpp/gemma4-e2b-it-q4_0";
    localExternal = false;
    firstToken = new Promise((resolve) => { releaseFirstToken = resolve; });
    finalReply = new Promise((resolve) => { releaseFinal = resolve; });
    mainTokens = 0;
    llamaRunning = false;
    emitCompaction = false;
    compactionDone = new Promise((resolve) => { releaseCompaction = resolve; });
    compactGate = new Promise((resolve) => { releaseCompact = resolve; });
    resetHarnessCache();
    window.localStorage.clear();
    _resetLocalAiBannerForTest();
    Element.prototype.scrollIntoView = vi.fn();
    vi.stubGlobal("WebSocket", FakeGatewayWs as unknown as typeof WebSocket);
    installFetch();
  });

  afterEach(() => {
    releaseFirstToken();
    releaseFinal();
    releaseCompaction();
    releaseCompact();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    resetHarnessCache();
  });

  it("shows the note at the top while the active model is local", async () => {
    await mount();
    const note = await screen.findByTestId("chat-local-ai-banner");
    expect(note).toHaveTextContent("Running on this box.");
    expect(note).toHaveTextContent("The first reply can take up to a minute while the local model loads. After that it's faster.");
    expect(note).toHaveAttribute("role", "note");
  });

  it("closing the note is remembered: it does not come back on the next open", async () => {
    const { unmount } = await mount();
    fireEvent.click(await screen.findByRole("button", { name: "Dismiss this note" }));
    expect(screen.queryByTestId("chat-local-ai-banner")).toBeNull();
    expect(window.localStorage.getItem(LOCAL_AI_BANNER_DISMISSED_KEY)).toBe("1");
    unmount();

    // A fresh page load: nothing in memory, the browser's storage remembers.
    _resetLocalAiBannerForTest();
    await mount();
    expect(screen.queryByTestId("chat-local-ai-banner")).toBeNull();
  });

  it("a browser that refuses storage still keeps the note closed for the page's life", async () => {
    const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("quota"); });
    try {
      const { unmount } = await mount();
      fireEvent.click(await screen.findByRole("button", { name: "Dismiss this note" }));
      expect(screen.queryByTestId("chat-local-ai-banner")).toBeNull();
      unmount();
      await mount();
      expect(screen.queryByTestId("chat-local-ai-banner")).toBeNull();
    } finally {
      setItem.mockRestore();
    }
  });

  it("shows no note on a cloud model", async () => {
    activeSource = "primary";
    await mount();
    expect(screen.queryByTestId("chat-local-ai-banner")).toBeNull();
  });

  // The on-device llama.cpp model gets a short tool list and no skills (the
  // local-lean plugins); the chat keeps a line saying so, never closable.
  const LEAN_NOTE = "This on-device model works with a short set of tools and no skills. Switch the chat to a cloud model for the full set.";

  it("keeps a line about the short tool set while the on-device model answers", async () => {
    await mount();
    const line = await screen.findByTestId("chat-local-ai-lean-note");
    expect(line).toHaveTextContent(LEAN_NOTE);
    // Its name is the sentence alone, not the icon's ligature.
    expect(screen.getByRole("button", { name: LEAN_NOTE })).toBe(line);
    // Two lines at most until tapped, then the whole sentence; it never goes away.
    expect(line).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(line);
    expect(line).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(line);
    expect(screen.getByTestId("chat-local-ai-lean-note")).toBeInTheDocument();
  });

  it("the line stays after the first-reply note was closed", async () => {
    await mount();
    fireEvent.click(await screen.findByRole("button", { name: "Dismiss this note" }));
    expect(screen.queryByTestId("chat-local-ai-banner")).toBeNull();
    expect(screen.getByTestId("chat-local-ai-lean-note")).toHaveTextContent(LEAN_NOTE);
  });

  it("no such line on a cloud model, an Ollama model or an external engine", async () => {
    activeSource = "primary";
    const cloud = await mount();
    expect(screen.queryByTestId("chat-local-ai-lean-note")).toBeNull();
    cloud.unmount();

    // Ollama runs the full prompt and tools: the lean plugins key on llama.cpp.
    activeSource = "local";
    localModel = "ollama/llama3.2";
    const ollama = await mount();
    expect(screen.getByTestId("chat-local-ai-banner")).toBeInTheDocument();
    expect(screen.queryByTestId("chat-local-ai-lean-note")).toBeNull();
    ollama.unmount();

    localModel = "clawext/qwen3-32b";
    localExternal = true;
    await mount();
    expect(screen.queryByTestId("chat-local-ai-lean-note")).toBeNull();
  });

  // The full-page chat (/app/clawbox): no picker of its own, the same line on
  // the same rule, and it follows a switch made elsewhere once the tab is back.
  it("the full-page chat keeps the line on the on-device model, and drops it after a switch to a cloud model", async () => {
    render(<ChatApp />);
    expect(await screen.findByTestId("chat-local-ai-lean-note")).toHaveTextContent(LEAN_NOTE);

    activeSource = "primary";
    const reads = modelReads;
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    await waitFor(() => expect(modelReads).toBeGreaterThan(reads));
    await waitFor(() => expect(screen.queryByTestId("chat-local-ai-lean-note")).toBeNull());
  });

  it("the full-page chat reads the model again after a turn: a switch made while it ran shows without a reload", async () => {
    render(<ChatApp />);
    await screen.findByTestId("chat-local-ai-lean-note");
    await send("hi");
    activeSource = "primary";
    releaseFirstToken();
    releaseFinal();
    await waitFor(() => expect(screen.queryByTestId("chat-local-ai-lean-note")).toBeNull());
  });

  it("the full-page chat shows no line on a cloud model, an Ollama model or an external engine", async () => {
    const settle = async () => {
      await waitFor(() => expect(modelReads).toBeGreaterThan(0));
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    };
    activeSource = "primary";
    const cloud = render(<ChatApp />);
    await settle();
    expect(screen.queryByTestId("chat-local-ai-lean-note")).toBeNull();
    cloud.unmount();

    activeSource = "local";
    localModel = "ollama/llama3.2";
    modelReads = 0;
    const ollama = render(<ChatApp />);
    await settle();
    expect(screen.queryByTestId("chat-local-ai-lean-note")).toBeNull();
    ollama.unmount();

    localModel = "clawext/qwen3-32b";
    localExternal = true;
    modelReads = 0;
    render(<ChatApp />);
    await settle();
    expect(screen.queryByTestId("chat-local-ai-lean-note")).toBeNull();
  });

  it("says the local model is loading until the turn's first token, then goes back to its usual words", async () => {
    await mount();
    await send("hello");
    await waitFor(() => expect(statusLine()).toHaveTextContent("Loading the local model…"));

    await act(async () => { releaseFirstToken(); });
    await screen.findByText("Gemma here");
    await waitFor(() => expect(statusLine()).not.toHaveTextContent("Loading the local model"));
    // The turn is still running — a verb (or "Working…") is back on the line.
    expect(statusLine().textContent).toMatch(/…/);

    await act(async () => { releaseFinal(); });
    await waitFor(() => expect(screen.queryByTestId("chat-turn-status")).toBeNull());
  });

  it("the next turn waits for its own first token again", async () => {
    await mount();
    await send("first");
    await act(async () => { releaseFirstToken(); releaseFinal(); });
    await waitFor(() => expect(screen.queryByTestId("chat-turn-status")).toBeNull());

    firstToken = new Promise((resolve) => { releaseFirstToken = resolve; });
    finalReply = new Promise((resolve) => { releaseFinal = resolve; });
    const textarea = await screen.findByRole("textbox");
    fireEvent.change(textarea, { target: { value: "second" } });
    fireEvent.keyDown(textarea, { key: "Enter" });
    await waitFor(() => expect(statusLine()).toHaveTextContent("Loading the local model…"));
  });

  it("does not say the model is loading over a llama-server that is up", async () => {
    llamaRunning = true;
    await mount();
    await send("hello");
    await waitFor(() => expect(statusLine().textContent).toMatch(/…/));
    // A few polls' worth of waiting: the words stay the usual ones.
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    expect(statusLine()).not.toHaveTextContent("Loading the local model");
    expect(statusLine()).not.toHaveTextContent("Shortening");
  });

  it("a cloud turn keeps its spinner verb", async () => {
    activeSource = "primary";
    await mount();
    await send("hello");
    await waitFor(() => expect(screen.getByTestId("chat-turn-status")).toBeInTheDocument());
    expect(statusLine()).not.toHaveTextContent("Loading the local model");
    expect(statusLine().textContent).toMatch(/…/);
  });
});

describe("the short tool set line on Hermes", () => {
  beforeEach(() => {
    resetHarnessCache();
    window.localStorage.clear();
    _resetLocalAiBannerForTest();
    Element.prototype.scrollIntoView = vi.fn();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    resetHarnessCache();
  });

  it("shows while the header is on the box's own clawlocal", async () => {
    await mountHermesChat(installHermesBox());
    expect(await screen.findByTestId("chat-local-ai-lean-note")).toHaveTextContent(
      "This on-device model works with a short set of tools and no skills.",
    );
  });

  /** The header on ClawBox AI, with the box's own model still offered. */
  function headerOnCloud(box: ReturnType<typeof installHermesBox>) {
    const inner = globalThis.fetch;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown, init?: RequestInit) => {
        if (String(input).includes("/setup-api/hermes/models")) {
          box.fetchedUrls.push(String(input));
          return {
            ok: true,
            json: async () => ({
              providers: [
                { id: "clawai", name: "ClawBox AI", authenticated: true },
                { id: "clawlocal", name: "On this box", authenticated: true },
              ],
              models: [{ id: "deepseek-v4-flash", name: "DeepSeek V4 Flash" }],
              provider: "clawai",
              current: "deepseek-v4-flash",
              defaultModel: "deepseek-v4-flash",
              reasoning: "off",
            }),
          };
        }
        return inner(input as RequestInfo, init);
      }),
    );
  }

  /** One turn whose session the box opens on `provider`, whatever the header says. */
  async function openConversationOn(box: ReturnType<typeof installHermesBox>, provider: string, model: string) {
    box.chatResponse = () => ({
      ok: true,
      json: async () => ({ text: "hello back", sessionId: box.sessionIdFor("desktop"), provider, model }),
    });
    const textarea = screen.getByRole("textbox");
    await waitFor(() => expect(textarea).not.toBeDisabled());
    fireEvent.change(textarea, { target: { value: "hi" } });
    fireEvent.keyDown(textarea, { key: "Enter", shiftKey: false });
    await waitFor(() => expect(box.chatPosts.length).toBe(1));
    await screen.findByText("hello back");
  }

  it("no line while the header is on a cloud provider", async () => {
    const box = installHermesBox();
    headerOnCloud(box);
    await mountHermesChat(box);
    await act(async () => {});
    expect(screen.queryByTestId("chat-local-ai-lean-note")).toBeNull();
  });

  // A threaded conversation keeps the model it began on, so the line follows
  // that model and not the header.
  it("shows for a conversation held to clawlocal while the header is on a cloud provider", async () => {
    const box = installHermesBox();
    headerOnCloud(box);
    await mountHermesChat(box);
    await act(async () => {});
    expect(screen.queryByTestId("chat-local-ai-lean-note")).toBeNull();
    await openConversationOn(box, "clawlocal", "gemma");
    expect(await screen.findByTestId("chat-local-ai-lean-note")).toBeInTheDocument();
  });

  it("no line for a conversation held to a cloud provider while the header is on clawlocal", async () => {
    const box = installHermesBox();
    await mountHermesChat(box);
    await screen.findByTestId("chat-local-ai-lean-note");
    await openConversationOn(box, "clawai", "deepseek-v4-flash");
    await waitFor(() => expect(screen.queryByTestId("chat-local-ai-lean-note")).toBeNull());
  });

  // The full-page chat has no header picker: its turns go out on the box's
  // configured provider, which is what decides the line there.
  it("the full-page chat keeps the line on the box's clawlocal, and drops it after a switch to a cloud provider", async () => {
    const box = installHermesBox();
    render(<ChatApp />);
    expect(await screen.findByTestId("chat-local-ai-lean-note")).toHaveTextContent(
      "This on-device model works with a short set of tools and no skills.",
    );

    headerOnCloud(box);
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    await waitFor(() => expect(screen.queryByTestId("chat-local-ai-lean-note")).toBeNull());
  });

  // What a box answers a turn sent with no provider: the model, and no provider.
  it("on the full-page chat a conversation held on the on-device model keeps the line after the box moves to a cloud provider", async () => {
    const box = installHermesBox();
    render(<ChatApp />);
    await screen.findByTestId("chat-local-ai-lean-note");
    await openConversationOn(box, "", "gemma");

    headerOnCloud(box);
    const cloud = globalThis.fetch;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown, init?: RequestInit) =>
        String(input).includes("/setup-api/hermes/models?provider=clawlocal")
          ? { ok: true, json: async () => ({ provider: "clawlocal", models: [{ id: "gemma" }] }) }
          : cloud(input as RequestInfo, init)),
    );
    const reads = box.fetchedUrls.length;
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    await waitFor(() => expect(box.fetchedUrls.slice(reads).some((u) => u.includes("/setup-api/hermes/models"))).toBe(true));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(screen.getByTestId("chat-local-ai-lean-note")).toBeInTheDocument();
  });

  it("on the full-page chat the line stays as it is when the box's own provider does not answer", async () => {
    const box = installHermesBox();
    render(<ChatApp />);
    await screen.findByTestId("chat-local-ai-lean-note");
    await openConversationOn(box, "", "gemma");

    headerOnCloud(box);
    const cloud = globalThis.fetch;
    let asked = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown, init?: RequestInit) => {
        if (!String(input).includes("/setup-api/hermes/models?provider=clawlocal")) return cloud(input as RequestInfo, init);
        asked++;
        return { ok: false, status: 503, json: async () => ({}) };
      }),
    );
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    await waitFor(() => expect(asked).toBeGreaterThan(0));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(screen.getByTestId("chat-local-ai-lean-note")).toBeInTheDocument();
  });

  it("on the full-page chat a conversation held on a cloud model shows no line while the box is on clawlocal", async () => {
    const box = installHermesBox();
    render(<ChatApp />);
    await screen.findByTestId("chat-local-ai-lean-note");
    await openConversationOn(box, "", "deepseek-v4-flash");
    await waitFor(() => expect(screen.queryByTestId("chat-local-ai-lean-note")).toBeNull());
  });

  it("the full-page chat shows no line on a cloud provider", async () => {
    const box = installHermesBox();
    headerOnCloud(box);
    render(<ChatApp />);
    await waitFor(() => expect(box.fetchedUrls.some((u) => u.includes("/setup-api/hermes/models"))).toBe(true));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(screen.queryByTestId("chat-local-ai-lean-note")).toBeNull();
  });
});

describe("chatOnLocalAi", () => {
  it("reads OpenClaw's active model source", () => {
    expect(chatOnLocalAi("openclaw", "", "local")).toBe(true);
    expect(chatOnLocalAi("openclaw", "", "primary")).toBe(false);
    expect(chatOnLocalAi("openclaw", "", null)).toBe(false);
    // A Hermes pill left in storage says nothing about an OpenClaw chat.
    expect(chatOnLocalAi("openclaw", "clawlocal", "primary")).toBe(false);
  });

  it("an external AI engine in the slot is not a model on this box (TASK-2376)", () => {
    expect(chatOnLocalAi("openclaw", "", "local", true)).toBe(false);
    expect(chatOnLocalAi("openclaw", "", "local", false)).toBe(true);
    // Hermes names the engine by its own provider, never clawlocal.
    expect(chatOnLocalAi("hermes", "clawext", null)).toBe(false);
  });

  it("reads the provider Hermes' header picked: the box's own clawlocal", () => {
    expect(chatOnLocalAi("hermes", "clawlocal", null)).toBe(true);
    expect(chatOnLocalAi("hermes", "anthropic", "local")).toBe(false);
    expect(chatOnLocalAi("hermes", "", null)).toBe(false);
  });
});

const sends = () => sentFrames.filter((f) => f.method === "chat.send");

async function type(text: string) {
  const textarea = await screen.findByRole("textbox");
  fireEvent.change(textarea, { target: { value: text } });
  fireEvent.keyDown(textarea, { key: "Enter" });
}

describe("a long conversation switched to Local AI (TASK-2127)", () => {
  beforeEach(() => {
    sentFrames.length = 0;
    modelReads = 0;
    activeSource = "local";
    localModel = "llamacpp/gemma4-e2b-it-q4_0";
    localExternal = false;
    firstToken = new Promise((resolve) => { releaseFirstToken = resolve; });
    finalReply = new Promise((resolve) => { releaseFinal = resolve; });
    mainTokens = 100460;
    llamaRunning = true;
    emitCompaction = false;
    compactionDone = new Promise((resolve) => { releaseCompaction = resolve; });
    compactGate = new Promise((resolve) => { releaseCompact = resolve; });
    resetHarnessCache();
    window.localStorage.clear();
    _resetLocalAiBannerForTest();
    Element.prototype.scrollIntoView = vi.fn();
    vi.stubGlobal("WebSocket", FakeGatewayWs as unknown as typeof WebSocket);
    installFetch();
  });

  afterEach(() => {
    releaseFirstToken();
    releaseFinal();
    releaseCompaction();
    releaseCompact();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    resetHarnessCache();
  });

  it("offers a new chat, recommended, or a summary first — without sending anything", async () => {
    await mount();
    const offer = await screen.findByTestId("chat-local-ai-long-chat");
    expect(offer).toHaveTextContent("This conversation is too long for the local model");
    expect(offer).toHaveTextContent("It holds about 100k tokens; the local model reads up to 32k.");
    expect(screen.getByTestId("chat-local-ai-long-chat-new")).toHaveTextContent("Start a new chat with Local AI");
    expect(screen.getByTestId("chat-local-ai-long-chat-new")).toHaveTextContent("Recommended");
    expect(screen.getByTestId("chat-local-ai-long-chat-shorten")).toHaveTextContent("Shorten this conversation first");
    expect(sentFrames.find((f) => f.method === "sessions.describe")?.params).toEqual({ key: "agent:main:main" });
    expect(sends()).toHaveLength(0);
  });

  it("holds a message sent into it, and 'Start a new chat with Local AI' asks it in a new tab in one click", async () => {
    await mount();
    await screen.findByTestId("chat-local-ai-long-chat");
    await type("Колко е 17 × 23?");

    await waitFor(() => expect(screen.getByTestId("chat-local-ai-long-chat-pending")).toHaveTextContent("Колко е 17 × 23?"));
    expect(screen.getByTestId("chat-local-ai-long-chat-pending")).toHaveTextContent("Your message waits here and goes to the chat you pick.");
    expect(sends()).toHaveLength(0);

    fireEvent.click(screen.getByTestId("chat-local-ai-long-chat-new"));

    await waitFor(() => expect(sends()).toHaveLength(1));
    const params = sends()[0].params as Record<string, unknown>;
    expect(params.sessionKey).toMatch(/^agent:main:clawbox-[a-z0-9]{12}$/);
    expect(params.message).toBe("Колко е 17 × 23?");
    // The new chat is short: no card there.
    expect(screen.queryByTestId("chat-local-ai-long-chat")).toBeNull();
    await act(async () => { releaseFirstToken(); releaseFinal(); });
    await screen.findByText("Gemma here, on the box.");
  });

  it("'Shorten this conversation first' runs the gateway's compaction, says so, then sends the message here", async () => {
    await mount();
    await screen.findByTestId("chat-local-ai-long-chat");
    await type("Колко е 17 × 23?");
    await screen.findByTestId("chat-local-ai-long-chat-pending");

    fireEvent.click(screen.getByTestId("chat-local-ai-long-chat-shorten"));

    await waitFor(() => expect(sentFrames.some((f) => f.method === "sessions.compact")).toBe(true));
    expect(sentFrames.find((f) => f.method === "sessions.compact")?.params).toEqual({ key: "agent:main:main" });
    await waitFor(() => expect(statusLine()).toHaveTextContent("Shortening the conversation for the local model…"));
    expect(screen.getByTestId("chat-local-ai-long-chat-shorten")).toBeDisabled();
    expect(sends()).toHaveLength(0);

    await act(async () => { releaseCompact(); });

    await screen.findByText("Conversation shortened for the local model.");
    await waitFor(() => expect(sends()).toHaveLength(1));
    expect(sends()[0].params).toMatchObject({ sessionKey: "agent:main:main", message: "Колко е 17 × 23?" });
    expect(screen.queryByTestId("chat-local-ai-long-chat")).toBeNull();
  });

  it.each([
    ["new", "goes to a new chat"],
    ["shorten", "is sent here after the summary"],
  ])("a question nobody wrote that waited here still says so in its id: it %s", async (choice) => {
    await mount();
    await screen.findByTestId("chat-local-ai-long-chat");
    await act(async () => {
      window.dispatchEvent(new CustomEvent("clawbox-skill-installed", { detail: { action: "install", name: "Weather Forecast" } }));
      await new Promise((r) => setTimeout(r, 0));
    });
    await screen.findByTestId("chat-local-ai-long-chat-pending");
    expect(sends()).toHaveLength(0);
    fireEvent.click(screen.getByTestId(`chat-local-ai-long-chat-${choice}`));
    await act(async () => { releaseCompact(); });
    await waitFor(() => expect(sends()).toHaveLength(1));
    const { message, idempotencyKey } = sends()[0].params as Record<string, unknown>;
    expect(message).toContain('"Weather Forecast"');
    expect(String(idempotencyKey).startsWith(DESKTOP_OWN_TURN)).toBe(true);
  });

  it("the × puts the waiting message back in the composer, and the conversation goes on as it is", async () => {
    await mount();
    await screen.findByTestId("chat-local-ai-long-chat");
    await type("Колко е 17 × 23?");
    await screen.findByTestId("chat-local-ai-long-chat-pending");

    fireEvent.click(screen.getByTestId("chat-local-ai-long-chat-dismiss"));

    expect(screen.queryByTestId("chat-local-ai-long-chat")).toBeNull();
    expect(await screen.findByRole("textbox")).toHaveValue("Колко е 17 × 23?");
    fireEvent.keyDown(await screen.findByRole("textbox"), { key: "Enter" });
    await waitFor(() => expect(sends()).toHaveLength(1));
    expect(sends()[0].params).toMatchObject({ sessionKey: "agent:main:main", message: "Колко е 17 × 23?" });
  });

  it("a turn says it is shortening the conversation while the core's compaction runs", async () => {
    mainTokens = 9000;
    llamaRunning = false;
    emitCompaction = true;
    await mount();
    await send("hello");
    expect(screen.queryByTestId("chat-local-ai-long-chat")).toBeNull();
    await waitFor(() => expect(statusLine()).toHaveTextContent("Shortening the conversation for the local model…"));

    await act(async () => { releaseCompaction(); });
    // The summary is done; the server is still waking: now it IS loading.
    await waitFor(() => expect(statusLine()).toHaveTextContent("Loading the local model…"));

    await act(async () => { releaseFirstToken(); });
    await waitFor(() => expect(statusLine()).not.toHaveTextContent(/Loading the local model|Shortening/));
  });

  it("a chat on a cloud model is never measured and never offered", async () => {
    activeSource = "primary";
    await mount();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    expect(screen.queryByTestId("chat-local-ai-long-chat")).toBeNull();
    expect(sentFrames.some((f) => f.method === "sessions.describe")).toBe(false);
  });
});
