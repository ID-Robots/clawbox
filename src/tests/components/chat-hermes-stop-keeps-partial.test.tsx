import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StrictMode } from "react";
import { fireEvent, render, screen, waitFor } from "@/tests/helpers/test-utils";
import ChatApp from "@/components/ChatApp";
import ChatPopup from "@/components/ChatPopup";
import { resetHarnessCache } from "@/lib/client-harness";
import { translations } from "@/lib/translations";

// A jsdom mount of `ChatPopup` — the fake gateway handshake, the model seed,
// the transcript — costs seconds under a full parallel run, and a case does it
// once and then waits on several sub-5 s `waitFor`s in series. Every component
// suite that mounts it declares both ceilings; `test-timeout-hygiene.test.ts`
// is the rule, and says there why 5 s is the wrong budget here and 30 s still
// fails a test that has genuinely hung.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });


/**
 * Stop keeps what the box had already written — on BOTH editions (TASK-721).
 *
 * The gateway path keeps it: its `aborted`/`error` branch reads
 * `dropUnfinishedDirective(streamingRef.current)` and appends it before
 * anything else. The ADAPTER path — the one a Hermes box runs, and the one the
 * dual SKU runs while Hermes is active — cleared the same buffer in
 * `dispatchTurn`'s catch and appended nothing, so pressing Stop mid-answer
 * threw the half-written reply away on one edition and kept it on the other.
 *
 * The behavioural test that pinned this for TASK-703 stubs the harness to
 * `openclaw`, so the Hermes half of "the interrupted turn is kept" was neither
 * implemented nor pinned. This is that half.
 */

const REPLY = "Half an answer before the owner pressed Stop.";

let releaseChunk: ((chunk: string | null) => void) | null = null;
/** The ids the messages were sent under, in order. */
let turnIds: unknown[] = [];
/** The box's answers to the Stops pressed, in order; `{ stopped: 1 }` after them. */
let stopAnswers: unknown[] = [];
let stops = 0;
/** How often the chat asked whether it reads its answers out. */
let ttsReads = 0;
/** Whether it reads out short answers, and what it asked the box to say. */
let shortSpoken = false;
let spoken: string[] = [];
/** A Hermes box runs no gateway; asserted, not merely counted. */
let socketsOpened = 0;

class ForbiddenWs {
  static readonly OPEN = 1;
  readyState = ForbiddenWs.OPEN;
  constructor() { socketsOpened += 1; }
  send() {}
  close() {}
}

function frame(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

/**
 * An SSE Response whose chunks are handed out one `releaseChunk` at a time —
 * and which HONOURS the abort signal.
 *
 * That second half is the whole fixture. A real browser rejects the pending
 * `read()` with an `AbortError` the moment the fetch is aborted, and that is
 * what this does — so a page that stops reading on its own word, before the box
 * said that the turn stopped, is caught saying "Stopped." (TASK-4293). The box
 * says it with the `stopped` frame (`boxStopped`).
 */
function pacedStream(signal?: AbortSignal | null): Response {
  const encoder = new TextEncoder();
  return {
    ok: true,
    status: 200,
    headers: { get: (n: string) => (n.toLowerCase() === "content-type" ? "text/event-stream" : null) },
    body: {
      getReader() {
        return {
          read: () =>
            new Promise<{ done: boolean; value?: Uint8Array }>((resolve, reject) => {
              const abort = () => {
                const err = new Error("The operation was aborted.");
                err.name = "AbortError";
                reject(err);
              };
              if (signal?.aborted) { abort(); return; }
              signal?.addEventListener("abort", abort, { once: true });
              releaseChunk = (chunk) =>
                chunk === null ? resolve({ done: true }) : resolve({ done: false, value: encoder.encode(chunk) });
            }),
        };
      },
    },
  } as unknown as Response;
}

function installFetch() {
  vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/setup-api/harness/active")) {
      return { ok: true, json: async () => ({ active: "hermes", edition: "hermes" }) };
    }
    if (url.includes("/setup-api/chat/capabilities")) {
      return {
        ok: true,
        json: async () => ({
          harness: "hermes",
          facts: {
            hasClawaiToken: false,
            hermesSupportsImages: false,
            hermesHasVisionRoute: false,
            hermesStreamsTurns: true,
            hermesSpeaksReplies: shortSpoken,
            hasClawaiImageRoute: false,
          },
        }),
      };
    }
    if (url.includes("/setup-api/hermes/models")) {
      return {
        ok: true,
        json: async () => ({
          providers: [{ id: "clawai", name: "ClawBox AI", authenticated: true }],
          models: [{ id: "deepseek-v4-flash", name: "Flash" }],
          provider: "clawai",
          current: "deepseek-v4-flash",
          defaultModel: "deepseek-v4-flash",
          reasoning: "off",
        }),
      };
    }
    if (url.includes("/setup-api/chat/model")) return { ok: true, json: async () => ({ options: [], activeOptionId: "" }) };
    if (url.includes("/setup-api/chat/spoken-history")) return { ok: true, json: async () => ({ items: [] }) };
    // A non-empty history: an empty one makes the popup auto-greet, and that
    // turn would take the paced stream this test is pacing by hand.
    if (url.includes("/setup-api/chat/history")) {
      return { ok: true, json: async () => ({ messages: [{ role: "assistant", text: "Earlier.", timestamp: 1 }] }) };
    }
    if (url.endsWith("/setup-api/tts")) {
      ttsReads += 1;
      return { ok: true, json: async () => ({ choice: "auto", autoReply: true, autoPlayAll: true, shortSpoken }) };
    }
    if (url.endsWith("/setup-api/tts/speak")) {
      spoken.push(String(init?.body));
      return { ok: true, headers: new Headers(), blob: async () => new Blob(["clip"]) };
    }
    if (url.includes("/setup-api/hermes/chat") && init?.method === "DELETE") {
      const answer = stopAnswers.shift() ?? { stopped: 1 };
      // Counted as the page reads it: what the page does with it then needs no more than the next task.
      return { ok: true, status: 200, json: async () => { stops += 1; return answer; } };
    }
    if (url.includes("/setup-api/hermes/chat")) {
      if (init?.method === "POST") turnIds.push((JSON.parse(String(init.body)) as { turnId?: unknown }).turnId);
      return pacedStream(init?.signal);
    }
    return { ok: true, json: async () => ({}) };
  }));
}

/** How many times `needle` appears in what is on screen. */
function occurrences(needle: string): number {
  return (document.body.textContent ?? "").split(needle).length - 1;
}

async function mount(Chat: typeof ChatPopup | typeof ChatApp = ChatPopup) {
  // Under StrictMode, so the "exactly once" case below actually pins the
  // TASK-703 regression: React double-invokes updaters there, and an append
  // moved back inside one would put the fragment on screen twice.
  render(
    <StrictMode>
      <Chat isOpen onClose={() => {}} />
    </StrictMode>,
  );
  const textarea = await screen.findByRole("textbox");
  await waitFor(() => expect(textarea).not.toBeDisabled());
  return textarea;
}

async function send(textarea: HTMLElement, text: string) {
  fireEvent.change(textarea, { target: { value: text } });
  fireEvent.keyDown(textarea, { key: "Enter", shiftKey: false });
  await waitFor(() => expect(releaseChunk).not.toBeNull());
}

async function push(chunk: string | null) {
  await waitFor(() => expect(releaseChunk).not.toBeNull());
  const release = releaseChunk!;
  releaseChunk = null;
  release(chunk);
  await new Promise((r) => setTimeout(r, 0));
}

/** Ask for something in `Chat`, and press Stop with half of the answer there. */
async function stopHalfWay(Chat?: typeof ChatPopup | typeof ChatApp) {
  await send(await mount(Chat), "Write four files");
  await push(frame("delta", { text: REPLY }));
  await waitFor(() => expect(occurrences(REPLY)).toBe(1));
  fireEvent.click(screen.getByTitle("chat.stop"));
}

const CHATS = [["the desktop chat", ChatPopup], ["the full-page chat", ChatApp]] as const;

/** Hermes ended the stopped turn, and the box says so to the page that reads it. */
async function boxStopped() {
  await push(frame("stopped", { sessionId: "20260823_190319_3e9e35" }));
  await push(null);
}

describe("Stop on a Hermes box", () => {
  beforeEach(() => {
    releaseChunk = null;
    turnIds = [];
    stopAnswers = [];
    stops = 0;
    ttsReads = 0;
    shortSpoken = false;
    spoken = [];
    socketsOpened = 0;
    resetHarnessCache();
    window.localStorage.clear();
    Element.prototype.scrollIntoView = vi.fn();
    installFetch();
    vi.stubGlobal("WebSocket", ForbiddenWs as unknown as typeof WebSocket);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    resetHarnessCache();
  });

  it("keeps the half-written reply, exactly once", async () => {
    const textarea = await mount();
    await send(textarea, "Tell me a story");
    await push(frame("delta", { text: REPLY }));
    await waitFor(() => expect(occurrences(REPLY)).toBe(1));

    // The Stop button, which is only on screen while a turn is running.
    fireEvent.click(screen.getByTitle("chat.stop"));
    await boxStopped();

    // The turn is over — the streaming bubble is gone, so anything still on
    // screen is a transcript entry.
    await waitFor(() => expect(screen.queryByTitle("chat.stop")).toBeNull());
    expect(occurrences(REPLY)).toBe(1);
    // A Hermes box runs no gateway, and this surface must not have opened one.
    expect(socketsOpened).toBe(0);
  });

  it("keeps it above the failure line when the turn dies instead", async () => {
    // The same buffer, the other half of the gateway branch this now mirrors:
    // a turn that fails mid-answer keeps what was written and puts the notice
    // UNDER it, rather than losing the fragment and showing only the notice.
    const textarea = await mount();
    await send(textarea, "Tell me a story");
    await push(frame("delta", { text: REPLY }));
    await push(frame("error", { error: "hermes said no" }));
    await push(null);

    await waitFor(() => expect(screen.queryByTitle("chat.stop")).toBeNull());
    // Against the BUBBLES, not `document.body.textContent`: the popup ships a
    // large inline <style> block and a row of control labels, and a substring
    // search over the whole document would match "failed" in chrome — before
    // the transcript (a spurious ordering failure) or after it (a pass with no
    // notice ever appended, which is the shape this file exists to catch).
    const answer = await screen.findByText(REPLY);
    const notice = await screen.findByText(/^Error: /);
    expect(
      answer.compareDocumentPosition(notice) & Node.DOCUMENT_POSITION_FOLLOWING,
      "the failure notice came before the answer it interrupted",
    ).toBeTruthy();
  });

  it("marks where the reply was stopped, under what was kept", async () => {
    // 2026-10-13 smoke test: a stopped turn left nothing to say it had been
    // stopped. The marker is a neutral row, worded by the chat (`chat.stopped`).
    const textarea = await mount();
    await send(textarea, "Tell me a story");
    await push(frame("delta", { text: REPLY }));
    fireEvent.click(screen.getByTitle("chat.stop"));
    await boxStopped();

    await waitFor(() => expect(screen.queryByTitle("chat.stop")).toBeNull());
    const answer = await screen.findByText(REPLY);
    const marker = await screen.findByText("chat.stopped");
    expect(
      answer.compareDocumentPosition(marker) & Node.DOCUMENT_POSITION_FOLLOWING,
      "the stopped marker came before the answer it ended",
    ).toBeTruthy();
    expect(occurrences("chat.stopped")).toBe(1);
  });

  it("marks the stop when no part of the answer had arrived yet", async () => {
    // The case the smoke test hit: Stop a few seconds in, while the model is
    // still thinking. The question used to stand alone, as if the reply were lost.
    const textarea = await mount();
    await send(textarea, "Tell me a story");
    fireEvent.click(screen.getByTitle("chat.stop"));
    await boxStopped();

    await waitFor(() => expect(screen.queryByTitle("chat.stop")).toBeNull());
    expect(await screen.findByText("chat.stopped")).toBeTruthy();
    expect(screen.queryByText(/^Error: /)).toBeNull();
  });

  it("shows no error line for a Stop the owner asked for", async () => {
    const textarea = await mount();
    await send(textarea, "Tell me a story");
    await push(frame("delta", { text: REPLY }));
    fireEvent.click(screen.getByTitle("chat.stop"));
    await boxStopped();

    await waitFor(() => expect(screen.queryByTitle("chat.stop")).toBeNull());
    // No notice of ANY wording.
    expect(screen.queryByText(/^Error: /)).toBeNull();
    expect(screen.queryByText(/did not go through|Stopped\./i)).toBeNull();
  });

  it.each(CHATS)("says Stopped only once the box confirmed it, in %s (TASK-4293)", async (_name, Chat) => {
    await stopHalfWay(Chat);
    await waitFor(() => expect(stops).toBe(1));
    // Still read after the box took the Stop, so that answer has been handled by now.
    await push(frame("delta", { text: " And more." }));
    await waitFor(() => expect(occurrences("And more.")).toBe(1));
    expect(screen.queryByText("chat.stopped")).toBeNull();

    await boxStopped();
    expect(await screen.findByText("chat.stopped")).toBeTruthy();
    expect(occurrences(REPLY)).toBe(1);
    expect(screen.queryByText("chat.stopUnconfirmed")).toBeNull();
    expect(screen.queryByTitle("chat.stop")).toBeNull();
  });

  it.each(CHATS)("says the assistant may still be working when the box could not confirm, and can be stopped again, in %s (TASK-4293)", async (_name, Chat) => {
    stopAnswers = [{ stopped: 0, unconfirmed: 1 }];
    await stopHalfWay(Chat);
    expect(await screen.findByText("chat.stopUnconfirmed")).toBeTruthy();
    expect(screen.queryByText("chat.stopped")).toBeNull();

    fireEvent.click(screen.getByTitle("chat.stop"));
    await waitFor(() => expect(stops).toBe(2));
    await boxStopped();
    expect(await screen.findByText("chat.stopped")).toBeTruthy();
    expect(screen.queryByTitle("chat.stop")).toBeNull();
  });

  // A known limit, decided so for TASK-4293: only the lost connection could take
  // another interrupt, and a new one could make Hermes carry on. So the button
  // goes away, and the chat shows the error and that the assistant may still be
  // working, never "Stopped.".
  it.each(CHATS)("offers no second Stop when the box lost its connection to Hermes, in %s (TASK-4293)", async (_name, Chat) => {
    stopAnswers = [{ stopped: 0, unconfirmed: 1 }];
    await stopHalfWay(Chat);
    await push(frame("error", { error: "dashboard socket closed (1006)" }));
    await push(null);

    expect(await screen.findByText("chat.stopUnconfirmed")).toBeTruthy();
    expect(screen.queryByText("chat.stopped")).toBeNull();
    // The turn is no longer this chat's to stop, so the line must not send the owner to a button that is gone.
    await waitFor(() => expect(screen.queryByTitle("chat.stop")).toBeNull());
    expect(translations.en["chat.stopUnconfirmed"]).toMatch(/may still be working\.$/);
  });

  it.each([["plays the answer's clip", false], ["does not play the clip of an answer that was finished as Stop was pressed", true]])("%s (TASK-4293)", async (_name, stop) => {
    const play = vi.fn(async () => {});
    vi.spyOn(window.HTMLMediaElement.prototype, "play").mockImplementation(play);
    await send(await mount(), "Write four files");
    await waitFor(() => expect(ttsReads).toBeGreaterThan(0));
    if (stop) {
      stopAnswers = [{ stopped: 0 }];
      fireEvent.click(screen.getByTitle("chat.stop"));
      await waitFor(() => expect(stops).toBe(1));
    }
    await push(frame("done", { text: "Written.\nMEDIA:/home/clawbox/clawbox/data/chat-media/reply.wav", harness: "hermes" }));
    await push(null);

    expect(await screen.findByText("Written.")).toBeTruthy();
    if (!stop) await waitFor(() => expect(play).toHaveBeenCalled());
    else {
      expect(await screen.findByTestId("chat-audio")).toBeTruthy();
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(play).not.toHaveBeenCalled();
    }
  });

  it("says nothing more once an answer that is being read out was stopped, whatever its last words are (TASK-4293)", async () => {
    // A clip ends a tick after it starts: the next one waits for that.
    vi.spyOn(window.HTMLMediaElement.prototype, "play").mockImplementation(async function (this: HTMLMediaElement) { setTimeout(() => this.dispatchEvent(new Event("ended")), 0); });
    shortSpoken = true;
    await send(await mount(), "Did the backup run?");
    await waitFor(() => expect(ttsReads).toBeGreaterThan(0));
    await push(frame("delta", { text: "Yes, the backup ran at 03:00 and finished cleanly. Nothing needs doing. It took four minutes.\n\nHere is what it ran:\n\n```bash\nrsync" }));
    await waitFor(() => expect(spoken).toHaveLength(1));

    stopAnswers = [{ stopped: 0 }];
    fireEvent.click(screen.getByTitle("chat.stop"));
    await waitFor(() => expect(stops).toBe(1));
    await push(frame("done", { text: "No, the backup did not run last night.", harness: "hermes" }));
    await push(null);
    expect(await screen.findByText("No, the backup did not run last night.")).toBeTruthy();
    await waitFor(() => expect(screen.queryByTitle("chat.stop")).toBeNull());
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(spoken).toHaveLength(1);
  });

  it("asks for the reply again when the stream ends without finishing and no Stop was pressed", async () => {
    // The case the abort fixture used to stand in for, kept as its own: a body
    // that closes with no `done` frame is a connection that went away, so the
    // message goes again under its own id and the box hands its reply over
    // (TASK-3965). Nothing red, and the fragment is on screen once.
    const textarea = await mount();
    await send(textarea, "Tell me a story");
    await push(frame("delta", { text: REPLY }));
    await push(null);

    expect(await screen.findByTestId("chat-away")).toBeTruthy();
    expect(screen.queryByText(/^Error: /)).toBeNull();
    await waitFor(() => expect(turnIds).toHaveLength(2), { timeout: 10_000 });
    expect(turnIds[1]).toBe(turnIds[0]);
    await push(frame("delta", { text: REPLY }));
    await push(frame("done", { text: REPLY, harness: "hermes" }));
    await push(null);

    await waitFor(() => expect(screen.queryByTitle("chat.stop")).toBeNull());
    expect(screen.queryByTestId("chat-away")).toBeNull();
    expect(screen.queryByText(/^Error: /)).toBeNull();
    expect(occurrences(REPLY)).toBe(1);
  });
});
