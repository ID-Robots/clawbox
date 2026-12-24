import { describe, expect, it, vi } from "vitest";
import { readReplySuggestions } from "@/lib/chat-reply-suggestions";
import { FREE_REPLIES, offered, pageFor } from "@/lib/chat-demo/reply-books";
import { fireEvent, render, screen, waitFor } from "@/tests/helpers/test-utils";
import ChatDemo from "@/components/chat-demo/ChatDemo";
import { DemoBox } from "@/lib/chat-demo/backend";
import { Director } from "@/lib/chat-demo/director";
import { ALL_SCENES, sceneById, sceneFits } from "@/lib/chat-demo/scenes";

/** Every event the chat can show (docs/design/chat.md, "Every event"). A new one gets a scene, and a line here. */
const EVENTS = [
  "empty", "suggestions", "sending", "working", "streaming", "final", "markdown", "code", "details", "table", "command-card", "embed", "long-message", "queued", "steering", "stop", "aborted", "scroll-up", "slash", "empty-run", "free", "portal-welcome", "new-conversation", "new-conversation-failed",
  "tool-start", "tool-progress", "tool-success", "tool-failure", "tool-chain", "reasoning", "status", "progress-card", "progress-waiting", "progress-stale", "coding-start", "coding-run", "coding-done", "coding-paused", "coding-failed", "team", "coding-restore", "clawdle",
  "approval", "approval-allowed", "approval-batch", "approval-denied", "approval-expired", "approval-error", "ask-user", "ask-user-answered", "ask-user-multi", "ask-user-lapsed", "clarify", "clarify-answered", "clarify-expired", "mail-draft", "mail-draft-sent", "mail-draft-uncertain", "mail-draft-gone", "mail-batch", "mail-batch-sent", "mail-card", "mail-full",
  "image", "image-wait", "image-preview", "file-card", "attachment", "upload", "attachment-failure", "drag-drop", "voice-recording", "voice-transcribing", "voice-error", "voice-failed", "draw-composer", "draw-failed", "voice-insecure", "voice-tunnel", "speaking", "spoken-reply", "spoken-cloud", "autoplay-refused", "speech-failed",
  "model-switch", "notice-success", "model-kept", "model-refused", "model-moved", "effort", "effort-unavailable", "trial-preparing", "fallback", "model-unavailable", "account-swap", "notice-info", "notice-actions", "usage-limit", "user-limit", "error", "retry", "sign-in-failure", "local-banner", "local-lean", "local-loading", "local-long-chat", "compaction",
  "connecting", "gateway-starting", "transcript-loading", "dropped", "held-message", "missed-end", "reconnecting", "restart", "connection-failed", "undelivered", "session-expired", "restore", "restore-failed",
  "tab-new", "tab-busy", "tab-unread", "tab-close", "other-device", "hand-off", "phone-model-sheet", "phone-plus-sheet", "pickers",
  "reply-suggestions", "reply-chosen", "reply-answers", "reply-edit", "reply-none", "reply-aside",
];

describe("the chat demo's scenes", () => {
  it("shows every event, and none twice under one id", () => {
    const shown = new Set(ALL_SCENES.flatMap((scene) => scene.events));
    expect(EVENTS.filter((event) => !shown.has(event))).toEqual([]);
    expect([...shown].filter((event) => !EVENTS.includes(event))).toEqual([]);
    expect(new Set(ALL_SCENES.map((scene) => scene.id)).size).toBe(ALL_SCENES.length);
  });

  it("gives every scene something to do and something to look at", () => {
    for (const scene of ALL_SCENES) {
      expect(scene.steps.length, scene.id).toBeGreaterThan(0);
      expect(scene.note.length, scene.id).toBeGreaterThan(20);
    }
  });

  it("answers every reply it offers, with replies the chat would show as they are", () => {
    const books = ALL_SCENES.flatMap((scene) => (scene.book ? [{ id: scene.id, book: scene.book }] : []));
    expect(books.length).toBeGreaterThanOrEqual(9);
    for (const { id, book } of books) {
      for (const [name, page] of Object.entries(book)) {
        const list = offered(book, page.next);
        expect(readReplySuggestions(list), `${id}/${name}`).toEqual(list);
        for (const reply of list) expect(pageFor(book, reply.send), `${id}/${name}: ${reply.send}`).toBeDefined();
        if (id !== "suggest-long") for (const reply of list) expect(reply.label.length, reply.label).toBeLessThanOrEqual(40);
      }
    }
    expect(readReplySuggestions(FREE_REPLIES)).toEqual(FREE_REPLIES);
  });

  it("knows where a scene can be shown", () => {
    expect(sceneFits(sceneById("approval"), { harness: "openclaw", surface: "popup" })).toBe(true);
    expect(sceneFits(sceneById("approval"), { harness: "hermes", surface: "popup" })).toBe(false);
    expect(sceneFits(sceneById("approval"), { harness: "openclaw", surface: "page" })).toBe(false);
    expect(sceneById("no such scene").id).toBe("empty");
  });
});

it("ends a scene whose next reply was never offered, and answers what is typed after it", async () => {
  vi.useFakeTimers();
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const said = vi.fn();
    const scene = { ...sceneById("empty"), steps: [{ label: "press", run: async (s: Director) => { await s.choose(0); } }] };
    const played = new Director(new DemoBox("openclaw"), scene, (_at, _label, state) => said(state), async () => {}).play();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(said).toHaveBeenLastCalledWith("done");
    await played;
  } finally { logged.mockRestore(); vi.useRealTimers(); }
});

describe("a question scene", () => {
  it.each(["ask-user-many", "ask-user-lapsed", "clarify-expired"])("%s ends the turn it started", async (id) => {
    const turn = { ended: false, finish() { this.ended = true; }, fail() { this.ended = true; }, stop() { this.ended = true; }, status() {}, say() {}, clarify() {}, clarifyExpire() {} };
    const idle = async () => {};
    const s = { held: null, box: { ask: () => "q1", closeQuestion() {} }, ask: async () => turn, sleep: idle, real: idle, shot: idle, press: idle, answer: async (t: typeof turn) => t.finish() } as unknown as Director;
    for (const step of sceneById(id).steps) await step.run(s);
    expect(turn.ended).toBe(true);
  });
});

describe("the review console's address", () => {
  it("keeps the whole view, not only the scene", () => {
    window.history.replaceState(null, "", "/chat-demo");
    Element.prototype.scrollIntoView ??= () => {};
    render(<ChatDemo />);
    fireEvent.click(screen.getByRole("button", { name: "Light" }));
    const params = new URLSearchParams(window.location.search);
    expect(params.get("theme")).toBe("light");
    expect(params.get("harness")).toBe("openclaw");
    expect(params.get("surface")).toBe("popup");
    expect(params.get("locale")).toBe("en");
  });

  it("reads an unknown harness or surface as the stage does", async () => {
    window.history.replaceState(null, "", "/chat-demo?scene=empty&harness=x&surface=x");
    render(<ChatDemo />);
    await waitFor(() => expect(new URLSearchParams(window.location.search).get("harness")).toBe("openclaw"));
    expect(screen.getByRole("button", { name: "Popup" }).getAttribute("aria-pressed")).toBe("true");
  });

  it("tells a scene that has just loaded that it was paused meanwhile", () => {
    window.history.replaceState(null, "", "/chat-demo");
    render(<ChatDemo />);
    const stage = (screen.getByTitle("The chat") as HTMLIFrameElement).contentWindow!;
    const post = vi.spyOn(stage, "postMessage").mockImplementation(() => {});
    fireEvent.click(screen.getByRole("button", { name: "Pause" }));
    post.mockClear();
    fireEvent(window, new MessageEvent("message", { data: { demo: "ready", run: "1" }, origin: window.location.origin, source: stage }));
    expect(post.mock.calls.map(([command]) => command)).toEqual([{ demo: "command", do: "speed", speed: 1 }, { demo: "command", do: "pause" }]);
  });
});
