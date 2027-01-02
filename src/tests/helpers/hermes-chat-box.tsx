import { expect, vi } from "vitest";
import { render, screen, waitFor } from "@/tests/helpers/test-utils";
import ChatPopup from "@/components/ChatPopup";
import { DESKTOP_TRANSCRIPT_KEY } from "@/lib/harness/transcript-key";

/**
 * A box that runs Hermes and no gateway, as the chat surface sees it.
 *
 * Every Hermes chat test needs the same four routes answered —
 * `/setup-api/harness/active`, `/setup-api/chat/capabilities`,
 * `/setup-api/hermes/models` and `/setup-api/hermes/chat` — and the same
 * refusal to open a socket. Written out per file, that contract drifts: one
 * copy gets updated with the route and the other keeps asserting against a
 * shape the product no longer has, while still passing.
 *
 * The returned object is LIVE. `facts` may be changed before `mountHermesChat`
 * to describe a different box, because that is the interesting axis: what
 * differs between two devices of the same edition.
 */
export const HERMES_SESSION = "20260810_221825_609d1e";

/** Where the box writes a picture it generated, as the real route reports it. */
export const GENERATED_IMAGE_PATH =
  "/home/clawbox/clawbox/data/chat-media/chat-generated/2b1f4a90-0c8d-4c2b-9f31-6b0a2f9d51ce.png";

export interface HermesBox {
  /** Bodies POSTed to the Hermes chat route, in order. */
  chatPosts: Record<string, unknown>[];
  /** Every URL the surface fetched, so an upload can be asserted absent. */
  fetchedUrls: string[];
  /** A box with no gateway must never open a socket. */
  socketsOpened: number;
  /** What this particular device can do. Change before mounting. */
  facts: {
    hasClawaiToken: boolean;
    hermesSupportsImages: boolean;
    hermesHasVisionRoute: boolean;
    hermesStreamsTurns: boolean;
    hasClawaiImageRoute: boolean;
  };
  /**
   * What the durable transcript holds.
   *
   * NON-empty by default, because an empty transcript is the "first
   * conversation" signal that fires the auto-greet — real behaviour, worth a
   * test of its own, and noise in every other case. Empty it to get that
   * signal back.
   */
  storedTranscript: Record<string, unknown>[];
  /**
   * The transcripts of the conversations the surface opens BESIDE the desktop
   * one, keyed by the session key it minted for each. Read for any key that is
   * not the desktop's; a key never written answers an empty transcript, as the
   * store does.
   */
  tabTranscripts: Record<string, Record<string, unknown>[]>;
  /** DELETEs of the stored transcript, so "new chat" can be shown to reach it. */
  transcriptDeletes: number;
  /** The session key of every transcript DELETEd, in order. */
  deletedKeys: string[];
  /** The session key of every Stop that reached the box, in order. */
  stops: string[];
  /** What the box answers a Stop, when it takes its time or could not confirm it. */
  stopAnswer: Promise<unknown> | null;
  /** The session key of every transcript READ, in order. */
  historyReads: string[];
  /**
   * Per-key latency on the transcript read, so a test can switch conversations
   * while one is still in flight. The gateway fake has the same seam, for the
   * same races (`chat-tabs.test.tsx`).
   */
  historyDelayMs: Record<string, number>;
  /**
   * What the chat route answers, when a test needs more than a line of text: a
   * failure, a reply it releases by hand, a paced event stream. Whatever this
   * returns is handed to the adapter as the fetch result verbatim (a promise is
   * awaited, so returning a pending one holds the turn open); return nothing
   * for the ordinary JSON answer below.
   */
  chatResponse: ((body: Record<string, unknown>) => unknown) | null;
  /**
   * The Hermes session id the chat route reports for a turn on this session
   * key. One fixed id by default; a test that needs to tell two conversations
   * apart answers differently per key.
   */
  sessionIdFor: (sessionKey: string) => string;
  /**
   * What `/setup-api/hermes/commands` answers — the rows the route builds from
   * Hermes' own `commands.catalog`. Empty by default, so a test that says
   * nothing about commands gets no popover and is unaffected.
   */
  commandRows: { id: string; usage: string; description: string; acceptsArgs: boolean; source: "harness" }[];
  /**
   * What that route says about whether it could ASK the dashboard.
   *
   * True by default. `false` is the real shape of a box whose dashboard is down
   * or restarting: the route answers 200 with an empty list beside the flag, so
   * the browser console carries no 500 over a chat that works, and the adapter
   * turns the flag back into the rejection its contract calls for — which is
   * what the hook retries. Empty rows with `available: true` is the OTHER
   * answer: this box has no commands.
   */
  commandsAvailable: boolean;
  /** Prompts POSTed to the images route, in order. */
  imagePrompts: string[];
  /**
   * What that route answers next. A test that wants the failure path replaces
   * this; the default draws one picture.
   */
  imageReply: () => { ok: boolean; status: number; payload: unknown };
}

/**
 * Stub `fetch` and `WebSocket` for one Hermes box.
 *
 * @param reply what the chat route answers for a given outbound message;
 *   defaults to a fixed line, which is all most cases need.
 */
export function installHermesBox(reply: (message: string) => string = () => "hello back"): HermesBox {
  const box: HermesBox = {
    chatPosts: [],
    fetchedUrls: [],
    socketsOpened: 0,
    // The default device is a customer on their own provider key: no ClawBox
    // AI credential, so nothing on it can turn a recording into text.
    facts: {
      hasClawaiToken: false,
      hermesSupportsImages: false,
      hermesHasVisionRoute: false,
      hermesStreamsTurns: false,
      // …and no live image route, so the picture button starts absent for the
      // same reason the microphone does: nothing to spend, nowhere to spend it.
      hasClawaiImageRoute: false,
    },
    storedTranscript: [{ role: "assistant", text: "Earlier in this chat.", timestamp: 1 }],
    tabTranscripts: {},
    transcriptDeletes: 0,
    deletedKeys: [],
    stops: [],
    stopAnswer: null,
    historyReads: [],
    historyDelayMs: {},
    commandRows: [],
    commandsAvailable: true,
    chatResponse: null,
    sessionIdFor: () => HERMES_SESSION,
    imagePrompts: [],
    imageReply: () => ({
      ok: true,
      status: 200,
      payload: { ok: true, media: [`/setup-api/chat/media?path=${encodeURIComponent(GENERATED_IMAGE_PATH)}`] },
    }),
  };

  class ForbiddenWs {
    static readonly OPEN = 1;
    readyState = ForbiddenWs.OPEN;
    onmessage: ((event: MessageEvent) => void) | null = null;
    onclose: (() => void) | null = null;
    onerror: (() => void) | null = null;
    constructor() {
      box.socketsOpened += 1;
    }
    send() {}
    close() {}
    addEventListener() {}
    removeEventListener() {}
  }

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      box.fetchedUrls.push(url);
      if (url.includes("/setup-api/harness/active")) {
        return { ok: true, json: async () => ({ active: "hermes", edition: "hermes" }) };
      }
      if (url.includes("/setup-api/chat/capabilities")) {
        return { ok: true, json: async () => ({ harness: "hermes", facts: box.facts }) };
      }
      if (url.includes("/setup-api/hermes/models")) {
        return {
          ok: true,
          json: async () => ({
            providers: [{ id: "clawlocal", name: "On this box", authenticated: true }],
            // The scoped form of this route (?provider=…) answers the model
            // pill; one model means no pill, which is the plain case here.
            models: [{ id: "gemma", name: "Gemma" }],
            provider: "clawlocal",
            current: "gemma",
            defaultModel: "gemma",
            reasoning: "off",
          }),
        };
      }
      if (url.includes("/setup-api/chat/model")) {
        // What the route really answers on a Hermes box: it reads the OpenClaw
        // config, which is not this box's chat model, and says so. Stubbing a
        // 200 here would keep a contract the server no longer offers alive in
        // the only place 40-odd Hermes chat suites could notice.
        return {
          ok: false,
          status: 409,
          json: async () => ({
            error: "This box's chat provider and model are held by its agent harness, not by this store.",
            code: "wrong_store",
          }),
        };
      }
      if (url.includes("/setup-api/chat/spoken-history")) {
        return { ok: true, json: async () => ({ items: [] }) };
      }
      if (url.includes("/setup-api/chat/images")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { prompt?: unknown };
        box.imagePrompts.push(String(body.prompt ?? ""));
        const answer = box.imageReply();
        return { ok: answer.ok, status: answer.status, json: async () => answer.payload };
      }
      if (url.includes("/setup-api/chat/history")) {
        // The desktop thread unless the surface named another conversation —
        // the route's own default.
        const key = new URL(url, "http://box").searchParams.get("sessionKey") || DESKTOP_TRANSCRIPT_KEY;
        const isDesktop = key === DESKTOP_TRANSCRIPT_KEY;
        if (init?.method === "DELETE") {
          box.transcriptDeletes += 1;
          box.deletedKeys.push(key);
          if (isDesktop) box.storedTranscript = [];
          else delete box.tabTranscripts[key];
          return { ok: true, json: async () => ({ ok: true }) };
        }
        box.historyReads.push(key);
        const messages = isDesktop ? box.storedTranscript : box.tabTranscripts[key] ?? [];
        const delay = box.historyDelayMs[key] ?? 0;
        if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
        return { ok: true, json: async () => ({ messages }) };
      }
      if (url.includes("/setup-api/hermes/commands")) {
        return {
          ok: true,
          json: async () => ({
            commands: box.commandsAvailable ? box.commandRows : [],
            available: box.commandsAvailable,
          }),
        };
      }
      // The owner's Stop, and the follow of a turn still running, on the same
      // route as the turn itself (TASK-2117). Neither is a turn sent, so
      // neither is counted as one. Nothing is ever running on this box: a
      // follow is answered 204, as the route answers it.
      if (url.startsWith("/setup-api/hermes/chat?") && init?.method === "DELETE") {
        box.stops.push(new URL(url, "http://box").searchParams.get("sessionKey") || DESKTOP_TRANSCRIPT_KEY);
        return { ok: true, status: 200, json: async () => box.stopAnswer ?? { stopped: 0 } };
      }
      if (url.startsWith("/setup-api/hermes/chat?")) {
        return { ok: true, status: 204, headers: { get: () => null }, body: null, json: async () => ({}) };
      }
      if (url.includes("/setup-api/hermes/chat")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        box.chatPosts.push(body);
        const custom = box.chatResponse?.(body);
        if (custom) return custom;
        const sessionId = box.sessionIdFor(
          typeof body.sessionKey === "string" ? body.sessionKey : DESKTOP_TRANSCRIPT_KEY,
        );
        return {
          ok: true,
          json: async () => ({ text: reply(String(body.message)), sessionId }),
        };
      }
      return { ok: true, json: async () => ({}) };
    }),
  );
  vi.stubGlobal("WebSocket", ForbiddenWs as unknown as typeof WebSocket);
  return box;
}

/** Mount the chat on this box and hand back its composer. */
export async function mountHermesChat(box: HermesBox): Promise<HTMLElement> {
  render(<ChatPopup isOpen onClose={() => {}} />);
  const textarea = await screen.findByRole("textbox");
  // The harness resolves through a fetch; until it lands the surface still
  // assumes the gateway and the gates under test are not in force yet. Seeding
  // the Hermes header is the one thing only this path does, so it is the signal
  // that the mode really switched — waiting on a control to vanish would also
  // "pass" if it were never rendered at all.
  await waitFor(() => {
    expect(box.fetchedUrls.some((u) => u.includes("/setup-api/hermes/models"))).toBe(true);
  });
  await waitFor(() => expect(textarea).not.toBeDisabled());
  return textarea;
}
