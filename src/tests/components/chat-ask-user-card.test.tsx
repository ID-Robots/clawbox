/**
 * The `ask_user` question card in the ClawBox chat.
 *
 * THE FAILURE IT ENDS. OpenClaw's `ask_user` tool registers a gateway
 * question, broadcasts `question.requested` and then blocks the turn on
 * `question.waitAnswer` for its whole timeout — 900 seconds by default. The
 * Control UI draws that as a card with the options and a "type your own
 * answer" box. ClawBox drew nothing, so the chat showed a tool pill stuck on
 * "running" and, a quarter of an hour later, a reply beginning "No answer
 * arrived; proceed with best judgment." (the tool's own `noAnswerResult`).
 *
 * Everything the fake gateway answers here is the pinned 2026.8.1 core's own
 * shape: `QuestionRecordSchema` for the event and for `question.list`, the
 * narrow `{id, status}` (plus `answers`) of `question.resolved` — which
 * carries NO session key — and `question.resolve`'s
 * `{status: "answered", answers}`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@/tests/helpers/test-utils";
import userEvent from "@testing-library/user-event";
import ChatPopup from "@/components/ChatPopup";
import ChatApp from "@/components/ChatApp";
import { I18nProvider } from "@/lib/i18n";
import { resetHarnessCache } from "@/lib/client-harness";
import { readQuestionCard, readQuestionPicture } from "@/lib/gateway-questions";
import { SKILL_CHANGE_EVENT } from "@/lib/skill-change-message";
import { CHAT_ATTACH_EVENT, CHAT_MESSAGE_EVENT } from "@/lib/ui-events";

// A jsdom mount of `ChatPopup` — the fake gateway handshake, the model seed,
// the transcript — costs seconds under a full parallel run, and a case does it
// once and then waits on several sub-5 s `waitFor`s in series. Every component
// suite that mounts it declares both ceilings; `test-timeout-hygiene.test.ts`
// is the rule.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const SEED_TEXT = "Ready when you are.";
const SESSION = "agent:main:main";
const QUESTION_ID = "ask_9f21";

function assistantMessage(text: string, timestamp: number) {
  return { role: "assistant", content: [{ type: "text", text }], timestamp };
}

/** The record the gateway broadcasts and `question.list` answers with. */
function pendingQuestion(overrides: Record<string, unknown> = {}) {
  return {
    id: QUESTION_ID,
    questions: [
      {
        questionId: "deploy_target",
        header: "Deploy",
        question: "Where should I deploy this?",
        options: [
          { label: "Staging", description: "Safe. Rebuilds in about 2 minutes." },
          { label: "Production", description: "Goes live for everyone." },
        ],
        isOther: true,
      },
    ],
    agentId: "main",
    // The CANONICAL store key, which is what the gateway records — not
    // necessarily byte-identical to the key the chat bound.
    sessionKey: SESSION,
    // The turn that asked: the one running when the question came.
    runId: lastRunId(),
    createdAtMs: Date.now(),
    expiresAtMs: Date.now() + 900_000,
    status: "pending",
    ...overrides,
  };
}

const sent: Array<Record<string, unknown>> = [];
const sockets: FakeGatewayWs[] = [];
const socket = () => sockets[sockets.length - 1] ?? null;

/** What the next `question.resolve` answers with, and whether it may. */
let resolveAnswer: { ok: boolean; payload?: unknown; error?: string } = {
  ok: true,
  payload: { status: "answered", answers: { answers: { deploy_target: ["Staging"] } } },
};
/** The pending set `question.list` replays. */
let listed: unknown[] = [];
/** Refuses `{id, cancel: true}` with these words, or takes it (null). */
let cancelRefusal: string | null = null;
/** Whether `chat.abort` ends the running turn, or is refused. */
let abortWorks = true;
/** Set, every `chat.abort` waits here for the test to let it through. */
let heldAborts: Array<() => void> | null = null;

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
    if (frame.method === "commands.list") {
      this.respond(id, { commands: [{ name: "help", textAliases: ["/help"], description: "Show available commands.", category: "status", source: "native", scope: "both", acceptsArgs: false }] });
      return;
    }
    if (frame.method === "question.list") {
      this.respond(id, { questions: listed });
      return;
    }
    if (frame.method === "question.resolve" && (frame.params as { cancel?: boolean }).cancel) {
      // As the core does it: the terminal event goes to every surface, then the ack.
      const refusal = cancelRefusal;
      setTimeout(() => {
        if (refusal) {
          this.emit({ type: "res", id, ok: false, error: { message: refusal } });
          return;
        }
        this.emit({ type: "event", event: "question.resolved", payload: { id: (frame.params as { id: string }).id, status: "cancelled" } });
        this.emit({ type: "res", id, ok: true, payload: { status: "cancelled" } });
      }, 0);
      return;
    }
    if (frame.method === "chat.abort") {
      // The run's `aborted` frame is broadcast before the ack.
      const works = abortWorks;
      // The run the request NAMES, whatever has started since; the conversation's own without one.
      const { sessionKey, runId = lastRunId() } = frame.params as { sessionKey: string; runId?: string };
      const answer = () => {
        if (!works) {
          this.emit({ type: "res", id, ok: false, error: { message: "The server is busy." } });
          return;
        }
        this.emit({ type: "event", event: "chat", payload: { sessionKey, runId, state: "aborted" } });
        this.emit({ type: "res", id, ok: true, payload: { ok: true, aborted: true } });
      };
      if (heldAborts) heldAborts.push(answer);
      else setTimeout(answer, 0);
      return;
    }
    if (frame.method === "question.resolve") {
      if (!resolveAnswer.ok) {
        setTimeout(() => this.emit({ type: "res", id, ok: false, error: { message: resolveAnswer.error } }), 0);
        return;
      }
      this.respond(id, resolveAnswer.payload);
      return;
    }
    if (frame.method === "sessions.messages.subscribe") {
      this.respond(id, { subscribed: true });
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
      return { ok: true, json: async () => ({ token: "t", wsUrl: "ws://localhost/gw" }) };
    }
    if (url.includes("/setup-api/harness/active")) {
      return { ok: true, json: async () => ({ active: "openclaw", edition: "openclaw" }) };
    }
    if (url.includes("/setup-api/chat/model")) {
      return { ok: true, json: async () => ({ options: [], activeOptionId: "" }) };
    }
    return { ok: true, json: async () => ({}) };
  }));
}

function framesFor(method: string): Array<Record<string, unknown>> {
  return sent.filter((frame) => frame.method === method);
}

/** The run the newest `chat.send` started. */
function lastRunId(): string {
  const sends = framesFor("chat.send");
  return sends.length > 0 ? String((sends[sends.length - 1].params as { idempotencyKey: string }).idempotencyKey) : "earlier-run";
}

const sentTexts = () => framesFor("chat.send").map((frame) => (frame.params as { message: string }).message);

/** The frames that decide who gets the owner's words, in the order they left. */
const order = () => sent
  .filter((frame) => ["question.resolve", "chat.abort", "chat.send"].includes(String(frame.method)))
  .map((frame) => frame.method);

const composer = () => screen.getAllByRole("textbox").find((el) => el.tagName === "TEXTAREA") as HTMLTextAreaElement;

function say(text: string) {
  fireEvent.change(composer(), { target: { value: text } });
  fireEvent.keyDown(composer(), { key: "Enter", shiftKey: false });
}

/** End the running turn with a reply, as the gateway does. */
function finish(text: string) {
  act(() => {
    socket()?.emit({
      type: "event",
      event: "chat",
      payload: { sessionKey: SESSION, runId: lastRunId(), state: "final", message: assistantMessage(text, Date.now()) },
    });
  });
}

function optionButton(label: string): HTMLElement {
  const found = screen
    .queryAllByTestId("chat-ask-user-option")
    .find((el) => el.getAttribute("data-option-label") === label);
  if (!found) throw new Error(`no option ${label}`);
  return found;
}

function settleFrames(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 20));
}

async function mountReady(props: { mobile?: boolean } = {}) {
  // Inside the real provider, so the card's sentences are asserted as the
  // owner reads them rather than as translation keys — which is also what
  // proves every key it asks for is in the catalogue.
  render(
    <I18nProvider>
      <ChatPopup isOpen onClose={() => {}} {...props} />
    </I18nProvider>,
  );
  await waitFor(() => expect(socket()).not.toBeNull());
  await screen.findByText(SEED_TEXT);
}

/** Raise the question the way the gateway does. */
async function raise(record: Record<string, unknown> = pendingQuestion()) {
  act(() => {
    socket()?.emit({ type: "event", event: "question.requested", payload: record });
  });
  return screen.findByTestId("chat-ask-user");
}

describe("the agent's ask_user question in the ClawBox chat", () => {
  beforeEach(() => {
    sent.length = 0;
    sockets.length = 0;
    listed = [];
    cancelRefusal = null;
    abortWorks = true;
    heldAborts = null;
    resolveAnswer = {
      ok: true,
      payload: { status: "answered", answers: { answers: { deploy_target: ["Staging"] } } },
    };
    resetHarnessCache();
    window.localStorage.clear();
    Element.prototype.scrollIntoView = vi.fn();
    vi.stubGlobal("WebSocket", FakeGatewayWs as unknown as typeof WebSocket);
    installFetch();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    resetHarnessCache();
  });

  it("draws the question, its options and their descriptions", async () => {
    const card = await (await mountReady(), raise());

    expect(card.getAttribute("data-question-status")).toBe("pending");
    expect(card.textContent).toContain("Where should I deploy this?");
    // The chip the model chose, and the description under each label — the
    // half the owner actually decides on.
    expect(screen.getByTestId("chat-ask-user-header").textContent).toBe("Deploy");
    expect(card.textContent).toContain("Safe. Rebuilds in about 2 minutes.");
    expect(card.textContent).toContain("Goes live for everyone.");
    expect(optionButton("Staging")).toBeTruthy();
    expect(optionButton("Production")).toBeTruthy();
  });

  it("sends the chosen option back to the waiting ask_user call", async () => {
    await mountReady();
    await raise();

    fireEvent.click(optionButton("Production"));

    await waitFor(() => expect(framesFor("question.resolve")).toHaveLength(1));
    // The shape `QuestionResolveParamsSchema` takes, and the only one
    // `validateAnswers` accepts.
    expect(framesFor("question.resolve")[0].params).toEqual({
      id: QUESTION_ID,
      answers: { answers: { deploy_target: ["Production"] } },
    });
    await waitFor(() =>
      expect(screen.getByTestId("chat-ask-user").getAttribute("data-question-status")).toBe("answered"),
    );
    // Done with: ONE line, at once — no title, no question, no options (TASK-3060).
    const card = screen.getByTestId("chat-ask-user");
    expect(card).toHaveAttribute("data-compact", "true");
    expect(screen.queryByTestId("chat-ask-user-question")).toBeNull();
    expect(screen.queryByTestId("chat-ask-user-option")).toBeNull();
    expect(screen.getAllByTestId("chat-ask-user-answered")).toHaveLength(1);
    expect(screen.getByTestId("chat-ask-user-answered").textContent).toContain("Answered:");
    // A long typed answer is clipped on the line: its tooltip carries the
    // question and the whole answer.
    expect(card.getAttribute("title")).toBe(`Where should I deploy this?\n${screen.getByTestId("chat-ask-user-answered").textContent}`);
  });

  it("sends a typed answer the options never offered", async () => {
    await mountReady();
    await raise();

    fireEvent.change(screen.getByTestId("chat-ask-user-text"), { target: { value: "  the Pi in the shed  " } });
    fireEvent.click(screen.getByTestId("chat-ask-user-send"));

    await waitFor(() => expect(framesFor("question.resolve")).toHaveLength(1));
    expect(framesFor("question.resolve")[0].params).toEqual({
      id: QUESTION_ID,
      answers: { answers: { deploy_target: ["the Pi in the shed"] } },
    });
  });

  it("unfolds a long typed answer to all of it by click, keyboard and tap, and folds it again", async () => {
    await mountReady();
    await raise();
    const long = `Put it on the Pi in the shed ${"and keep the old build running until the new one answers ".repeat(4)}`.trim();
    expect(long.length).toBeGreaterThan(200);
    // The gateway records the typed answer, so the folded line carries it.
    resolveAnswer = { ok: true, payload: { status: "answered", answers: { answers: { deploy_target: [long] } } } };

    fireEvent.change(screen.getByTestId("chat-ask-user-text"), { target: { value: long } });
    fireEvent.click(screen.getByTestId("chat-ask-user-send"));
    await waitFor(() => expect(screen.getByTestId("chat-ask-user")).toHaveAttribute("data-compact", "true"));

    // Folded by default: one clipped line, a real button that says it is shut.
    const card = screen.getByTestId("chat-ask-user");
    const line = screen.getByTestId("chat-ask-user-answered");
    expect(card.tagName).toBe("BUTTON");
    expect(card).toHaveAttribute("aria-expanded", "false");
    expect(line.textContent).toContain(long);
    expect(line.style.whiteSpace).toBe("nowrap");
    expect(line.style.textOverflow).toBe("ellipsis");

    const user = userEvent.setup();
    // Mouse click opens it to the whole answer, wrapped; a second click folds it.
    await user.click(card);
    expect(card).toHaveAttribute("aria-expanded", "true");
    expect(line.style.whiteSpace).toBe("pre-wrap");
    expect(line.style.overflowWrap).toBe("anywhere");
    expect(line.style.textOverflow).toBe("");
    await user.click(card);
    expect(card).toHaveAttribute("aria-expanded", "false");
    expect(line.style.whiteSpace).toBe("nowrap");

    // Keyboard: Tab reaches it, Enter and Space each toggle it.
    card.blur();
    while (document.activeElement !== card) await user.tab();
    await user.keyboard("{Enter}");
    expect(card).toHaveAttribute("aria-expanded", "true");
    await user.keyboard(" ");
    expect(card).toHaveAttribute("aria-expanded", "false");

    // Touch: a tap with a touch pointer toggles it the same way.
    await user.pointer({ keys: "[TouchA]", target: card });
    expect(card).toHaveAttribute("aria-expanded", "true");
    await user.pointer({ keys: "[TouchA]", target: card });
    expect(card).toHaveAttribute("aria-expanded", "false");
  });

  it("collects every tick of a multi-select question into one answer", async () => {
    await mountReady();
    await raise(
      pendingQuestion({
        questions: [
          {
            questionId: "channels",
            header: "Notify",
            question: "Where should I tell you?",
            options: [{ label: "Telegram" }, { label: "Email" }, { label: "Desktop" }],
            multiSelect: true,
            isOther: true,
          },
        ],
      }),
    );

    // Real checkboxes, in a group named by the question — ticked, not fired
    // off one at a time, because the gateway takes the whole request at once.
    fireEvent.click(optionButton("Desktop"));
    fireEvent.click(optionButton("Telegram"));
    expect(framesFor("question.resolve")).toHaveLength(0);

    fireEvent.click(screen.getByTestId("chat-ask-user-send"));
    await waitFor(() => expect(framesFor("question.resolve")).toHaveLength(1));
    // In the OPTION order, not the click order, so the answer reads the way
    // the question asked it.
    expect(framesFor("question.resolve")[0].params).toEqual({
      id: QUESTION_ID,
      answers: { answers: { channels: ["Telegram", "Desktop"] } },
    });
  });

  it("holds a two-question request until both are answered", async () => {
    await mountReady();
    await raise(
      pendingQuestion({
        questions: [
          {
            questionId: "deploy_target",
            header: "Deploy",
            question: "Where should I deploy this?",
            options: [{ label: "Staging" }, { label: "Production" }],
            isOther: true,
          },
          {
            questionId: "rebuild",
            header: "Rebuild",
            question: "Rebuild the index first?",
            options: [{ label: "Yes" }, { label: "No" }],
            isOther: true,
          },
        ],
      }),
    );

    // `validateAnswers` refuses a resolve that omits a question, so one click
    // must not post: it would be refused and the agent would stay parked.
    fireEvent.click(optionButton("Staging"));
    await settleFrames();
    expect(framesFor("question.resolve")).toHaveLength(0);

    fireEvent.click(optionButton("No"));
    fireEvent.click(screen.getByTestId("chat-ask-user-send"));
    await waitFor(() => expect(framesFor("question.resolve")).toHaveLength(1));
    expect(framesFor("question.resolve")[0].params).toEqual({
      id: QUESTION_ID,
      answers: { answers: { deploy_target: ["Staging"], rebuild: ["No"] } },
    });
  });

  it("says a question timed out instead of taking a click that goes nowhere", async () => {
    await mountReady();
    await raise();

    act(() => {
      socket()?.emit({
        type: "event",
        event: "question.resolved",
        payload: { id: QUESTION_ID, status: "expired" },
      });
    });

    await waitFor(() =>
      expect(screen.getByTestId("chat-ask-user").getAttribute("data-question-status")).toBe("expired"),
    );
    // The card STAYS — a question that silently vanished would read as an
    // answer that was sent — and every control on it is gone.
    expect(screen.queryByTestId("chat-ask-user-send")).toBeNull();
    expect(screen.queryAllByTestId("chat-ask-user-option")).toHaveLength(0);
    // Said in the owner's own words, not left as a raw key — the provider
    // loads its catalogue in an effect, so this is a wait and not a read.
    await waitFor(() =>
      expect(screen.getByTestId("chat-ask-user").textContent).toContain("Nobody answered in time"),
    );
  });

  it("refuses to post over a window that closed while nobody was looking", async () => {
    await mountReady();
    // Still `pending` on the gateway's record, but past its own expiry — the
    // resolve would come back QUESTION_ALREADY_TERMINAL.
    await raise(pendingQuestion({ expiresAtMs: Date.now() - 1 }));

    await waitFor(() =>
      expect(screen.getByTestId("chat-ask-user").getAttribute("data-question-status")).toBe("expired"),
    );
    expect(screen.queryByTestId("chat-ask-user-send")).toBeNull();
  });

  it("shows an answer given somewhere else rather than going on waiting", async () => {
    await mountReady();
    await raise();

    act(() => {
      socket()?.emit({
        type: "event",
        event: "question.resolved",
        payload: { id: QUESTION_ID, status: "answered", answers: { answers: { deploy_target: ["Staging"] } } },
      });
    });

    await waitFor(() =>
      expect(screen.getByTestId("chat-ask-user").getAttribute("data-question-status")).toBe("answered"),
    );
    await waitFor(() =>
      expect(screen.getByTestId("chat-ask-user-answered").textContent).toContain("Answered: Staging"),
    );
    // The answer event folds it to one line, as the chat's own answer does (TASK-3060).
    expect(screen.getByTestId("chat-ask-user")).toHaveAttribute("data-compact", "true");
    expect(screen.queryByTestId("chat-ask-user-question")).toBeNull();
  });

  it("gets the card back from question.list after a reload", async () => {
    // The one thing the Hermes clarify card cannot do: a question outlives the
    // browser tab, so the chat asks what is still open on every connect.
    listed = [pendingQuestion()];
    await mountReady();

    await screen.findByTestId("chat-ask-user");
    expect(framesFor("question.list")).toHaveLength(1);
    expect(framesFor("question.list")[0].params).toEqual({});
  });

  it("keeps another conversation's question off this one", async () => {
    await mountReady();

    act(() => {
      socket()?.emit({
        type: "event",
        event: "question.requested",
        payload: pendingQuestion({ sessionKey: "agent:main:clawbox-side" }),
      });
    });
    await settleFrames();

    expect(screen.queryAllByTestId("chat-ask-user")).toHaveLength(0);
  });

  it("draws a question the gateway recorded under the canonical key", async () => {
    // The record's key is the bound key with the agent namespace in front of
    // it; a byte-for-byte comparison would drop the card for exactly the
    // conversation the question was asked in.
    await mountReady();
    await raise(pendingQuestion({ sessionKey: `agent:main:${SESSION}` }));
  });

  it("keeps the card answerable and says why when the gateway refuses", async () => {
    resolveAnswer = { ok: false, error: "question 'ask_9f21' is already answered" };
    await mountReady();
    await raise();

    fireEvent.click(optionButton("Staging"));

    const reason = await screen.findByTestId("chat-ask-user-error-reason");
    // The GATEWAY's own words, never a fixed "try again" over a refusal that
    // can never succeed.
    expect(reason.textContent).toContain("already answered");
    expect(screen.getByTestId("chat-ask-user").getAttribute("data-question-status")).toBe("pending");
    // And the control comes back, because first-answer-wins means pressing
    // again is safe.
    expect(screen.getByTestId("chat-ask-user-send")).toBeTruthy();
  });

  it("never draws a question that asks for a secret", async () => {
    // This chat has no masked input; drawing it would put a credential in a
    // visible field.
    await mountReady();
    act(() => {
      socket()?.emit({
        type: "event",
        event: "question.requested",
        payload: pendingQuestion({
          questions: [
            {
              questionId: "api_key",
              header: "Key",
              question: "Paste the API key",
              options: [],
              isSecret: true,
              secretStore: { name: "API_KEY", kind: "secret" },
            },
          ],
        }),
      });
    });
    await settleFrames();

    expect(screen.queryAllByTestId("chat-ask-user")).toHaveLength(0);
  });

  it("is answerable on a phone, where this chat is the whole surface", async () => {
    // `page.tsx` renders this same popup at phone widths (`mobile={isMobile}`)
    // and the standalone page renders no card at all, so if it were not
    // answerable here it would not be answerable on a phone anywhere.
    await mountReady({ mobile: true });
    await raise();

    fireEvent.click(optionButton("Staging"));

    await waitFor(() => expect(framesFor("question.resolve")).toHaveLength(1));
  });

  // TASK-3977. `ask_user` parks the turn for up to 15 minutes, and a message
  // typed over the card used to sit in this browser's queue for all of it.
  describe("a message written instead of an answer", () => {
    /** A turn of the owner's is running and has parked on the question. */
    async function parked() {
      await mountReady();
      say("hello");
      await waitFor(() => expect(sentTexts()).toEqual(["hello"]));
      await raise();
    }

    it("reaches the assistant at once as its own turn, shown once, and is never the card's answer", async () => {
      await parked();
      const asking = lastRunId();

      say("What is the weather in Sofia?");

      await waitFor(() => expect(sentTexts()).toEqual(["hello", "What is the weather in Sofia?"]));
      // The card is taken back and its turn ended BEFORE the words go: a
      // `chat.send` into an open question is recorded as the answer to it.
      expect(order()).toEqual(["chat.send", "question.resolve", "chat.abort", "chat.send"]);
      expect(framesFor("question.resolve")[0].params).toEqual({ id: QUESTION_ID, cancel: true });
      // The turn that asked, by its own id: not whatever runs here by now.
      expect(framesFor("chat.abort")[0].params).toEqual({ sessionKey: SESSION, runId: asking });
      expect(screen.queryByTestId("chat-queued-send")).toBeNull();
      expect(screen.queryByTestId("chat-ask-user")).toBeNull();
      expect(screen.getAllByText("What is the weather in Sofia?")).toHaveLength(1);
      // Nobody pressed Stop.
      expect(screen.queryByText("Stopped.")).toBeNull();

      finish("Sunny, 24 degrees.");
      expect(await screen.findByText("Sunny, 24 degrees.")).toBeTruthy();
      await settleFrames();
      expect(sentTexts()).toHaveLength(2);
    });

    it("sends what was already queued when the card arrives", async () => {
      await mountReady();
      say("hello");
      await waitFor(() => expect(sentTexts()).toEqual(["hello"]));
      say("and one more thing");
      await screen.findByTestId("chat-queued-send");
      await settleFrames();
      expect(sentTexts()).toEqual(["hello"]);

      act(() => {
        socket()?.emit({ type: "event", event: "question.requested", payload: pendingQuestion() });
      });

      await waitFor(() => expect(sentTexts()).toEqual(["hello", "and one more thing"]));
      expect(screen.queryByTestId("chat-queued-send")).toBeNull();
    });

    it("still queues behind a running turn that asks nothing", async () => {
      await mountReady();
      say("hello");
      await waitFor(() => expect(sentTexts()).toEqual(["hello"]));

      say("second");

      expect((await screen.findByTestId("chat-queued-send")).textContent).toContain("second");
      await settleFrames();
      expect(order()).toEqual(["chat.send"]);

      finish("Hi.");
      await waitFor(() => expect(sentTexts()).toEqual(["hello", "second"]));
    });

    it("is not moved by another conversation's question", async () => {
      await mountReady();
      say("hello");
      await waitFor(() => expect(sentTexts()).toEqual(["hello"]));
      act(() => {
        socket()?.emit({ type: "event", event: "question.requested", payload: pendingQuestion({ sessionKey: "agent:main:clawbox-side" }) });
      });

      say("second");

      await screen.findByTestId("chat-queued-send");
      await settleFrames();
      expect(order()).toEqual(["chat.send"]);
    });

    it("sends two in a row one after the other", async () => {
      await parked();

      say("first");
      say("second");

      await waitFor(() => expect(sentTexts()).toEqual(["hello", "first"]));
      await settleFrames();
      expect(sentTexts()).toEqual(["hello", "first"]);
      finish("One.");
      await waitFor(() => expect(sentTexts()).toEqual(["hello", "first", "second"]));
      expect(framesFor("question.resolve")).toHaveLength(1);
    });

    it("takes its attachments along", async () => {
      await parked();
      act(() => {
        window.dispatchEvent(new CustomEvent(CHAT_ATTACH_EVENT, {
          detail: { name: "plan.pdf", path: "/staged/plan.pdf", type: "application/pdf" },
        }));
      });
      await screen.findByText("plan.pdf");

      // Send, not Stop, is what the button does while a question waits.
      fireEvent.change(composer(), { target: { value: "read this" } });
      fireEvent.click(screen.getByTestId("chat-send"));

      await waitFor(() => expect(sentTexts()).toHaveLength(2));
      expect(sentTexts()[1]).toContain("/staged/plan.pdf");
      expect(sentTexts()[1]).toContain("read this");
    });

    it("keeps a message out of a card a reload brought back, whose turn this page never started", async () => {
      listed = [pendingQuestion()];
      await mountReady();
      await screen.findByTestId("chat-ask-user");

      say("What is the weather in Sofia?");

      await waitFor(() => expect(sentTexts()).toEqual(["What is the weather in Sofia?"]));
      expect(order()).toEqual(["question.resolve", "chat.abort", "chat.send"]);
      expect(screen.queryByText("Stopped.")).toBeNull();
      // The run just started is still the live one: its reply is awaited.
      expect(screen.getByTestId("chat-stop")).toBeTruthy();
    });

    // The hand-off buttons and Fix-My-Error push straight onto the queue.
    it("does the same for a message a button sent", async () => {
      listed = [pendingQuestion()];
      await mountReady();
      await screen.findByTestId("chat-ask-user");

      act(() => {
        window.dispatchEvent(new CustomEvent(CHAT_MESSAGE_EVENT, { detail: { text: "Build me a timer." } }));
      });

      await waitFor(() => expect(sentTexts()).toEqual(["Build me a timer."]));
      expect(order()).toEqual(["question.resolve", "chat.abort", "chat.send"]);
    });

    it("keeps the question when only the box's own line after a skill change is waiting", async () => {
      await parked();

      act(() => {
        window.dispatchEvent(new CustomEvent(SKILL_CHANGE_EVENT, { detail: { action: "installed", name: "Weather" } }));
      });

      await screen.findByTestId("chat-queued-send");
      await settleFrames();
      expect(order()).toEqual(["chat.send"]);
      expect(screen.getByTestId("chat-ask-user-send")).toBeTruthy();

      // The owner's own message does take it back, and both go, in order.
      say("second");
      await waitFor(() => expect(sentTexts()).toHaveLength(2));
      expect(order()).toEqual(["chat.send", "question.resolve", "chat.abort", "chat.send"]);
      expect(sentTexts()[1]).toContain("skills were just updated");
      finish("It works.");
      await waitFor(() => expect(sentTexts()[2]).toBe("second"));
    });

    it("neither loses nor repeats the message when the gateway refuses to take the question back", async () => {
      cancelRefusal = "question 'ask_9f21' is already being resolved";
      await parked();

      say("What is the weather in Sofia?");

      await screen.findByTestId("chat-ask-user-error-reason");
      await settleFrames();
      // Asked once, the turn left alone, the card answerable, the words in sight.
      expect(order()).toEqual(["chat.send", "question.resolve"]);
      expect(screen.getByTestId("chat-ask-user-send")).toBeTruthy();
      expect(screen.getByTestId("chat-queued-send").textContent).toContain("What is the weather in Sofia?");

      // The next message is another try, and both arrive, in order.
      cancelRefusal = null;
      say("hello?");
      await waitFor(() => expect(sentTexts()).toEqual(["hello", "What is the weather in Sofia?"]));
      finish("Sunny.");
      await waitFor(() => expect(sentTexts()).toEqual(["hello", "What is the weather in Sofia?", "hello?"]));
    });

    it("leaves the turn alone when the card was answered on another device first", async () => {
      cancelRefusal = "question 'ask_9f21' is already answered";
      await parked();

      say("second");
      await waitFor(() => expect(framesFor("question.resolve")).toHaveLength(1));
      act(() => {
        socket()?.emit({
          type: "event",
          event: "question.resolved",
          payload: { id: QUESTION_ID, status: "answered", answers: { answers: { deploy_target: ["Staging"] } } },
        });
      });
      await settleFrames();

      expect(framesFor("chat.abort")).toHaveLength(0);
      expect(sentTexts()).toEqual(["hello"]);
      finish("Deployed to staging.");
      await waitFor(() => expect(sentTexts()).toEqual(["hello", "second"]));
    });

    it("waits for the turn to end when it could not be stopped, and goes once", async () => {
      abortWorks = false;
      await parked();

      say("second");
      await waitFor(() => expect(framesFor("chat.abort")).toHaveLength(1));
      await settleFrames();
      expect(sentTexts()).toEqual(["hello"]);

      finish("I carried on.");
      await waitFor(() => expect(sentTexts()).toEqual(["hello", "second"]));
      await settleFrames();
      expect(sentTexts()).toHaveLength(2);
    });

    it("queues behind the turn once the question has run out of time", async () => {
      await mountReady();
      say("hello");
      await waitFor(() => expect(sentTexts()).toEqual(["hello"]));
      await raise();
      act(() => {
        socket()?.emit({ type: "event", event: "question.resolved", payload: { id: QUESTION_ID, status: "expired" } });
      });

      say("second");

      await screen.findByTestId("chat-queued-send");
      await settleFrames();
      expect(order()).toEqual(["chat.send"]);
    });

    it("stops no turn for a question that names neither its turn nor its conversation", async () => {
      await mountReady();
      say("hello");
      await waitFor(() => expect(sentTexts()).toEqual(["hello"]));
      await raise(pendingQuestion({ sessionKey: undefined, runId: undefined }));

      say("second");

      await waitFor(() => expect(screen.queryByTestId("chat-ask-user")).toBeNull());
      await settleFrames();
      expect(order()).toEqual(["chat.send", "question.resolve"]);
      finish("Hi.");
      await waitFor(() => expect(sentTexts()).toEqual(["hello", "second"]));
    });

    it("holds each tab's message for that tab's own turn", async () => {
      heldAborts = [];
      listed = [pendingQuestion()];
      await mountReady();
      await screen.findByTestId("chat-ask-user");
      say("for the first tab");
      await waitFor(() => expect(heldAborts).toHaveLength(1));
      listed = [];

      const shownTab = () => screen.getAllByTestId("chat-tab").find((el) => el.getAttribute("aria-selected") === "true")?.getAttribute("data-session-key");
      fireEvent.click(screen.getByTestId("chat-new-tab"));
      await waitFor(() => expect(shownTab()).not.toBe(SESSION));
      await raise(pendingQuestion({ id: "ask_side", sessionKey: shownTab(), runId: "run-2" }));
      say("for the second tab");
      await waitFor(() => expect(heldAborts).toHaveLength(2));

      fireEvent.click(screen.getAllByTestId("chat-tab").find((el) => el.getAttribute("data-session-key") === SESSION)!);
      await waitFor(() => expect(shownTab()).toBe(SESSION));
      await act(settleFrames);
      expect(sentTexts()).toEqual([]);

      act(() => heldAborts?.[0]());
      await waitFor(() => expect(sentTexts()).toEqual(["for the first tab"]));
    });

    it("holds a message written after the first one was called off, until the asking turn has ended", async () => {
      heldAborts = [];
      listed = [pendingQuestion()];
      await mountReady();
      await screen.findByTestId("chat-ask-user");
      say("called off");
      await waitFor(() => expect(heldAborts).toHaveLength(1));
      fireEvent.click(within(screen.getByTestId("chat-queued-send")).getByRole("button"));
      await waitFor(() => expect(screen.queryByTestId("chat-queued-send")).toBeNull());

      say("this one");
      await act(settleFrames);
      expect(sentTexts()).toEqual([]);

      act(() => heldAborts?.[0]());
      await waitFor(() => expect(sentTexts()).toEqual(["this one"]));
    });

    it("ends the turn that asked, not one started since", async () => {
      heldAborts = [];
      await parked();
      const asking = lastRunId();
      say("second");
      await waitFor(() => expect(heldAborts).toHaveLength(1));

      fireEvent.click(screen.getByTestId("chat-new-tab"));
      await waitFor(() => expect(screen.queryByText("hello")).toBeNull());
      say("elsewhere");
      await waitFor(() => expect(sentTexts()).toEqual(["hello", "elsewhere"]));
      expect(lastRunId()).not.toBe(asking);

      act(() => heldAborts?.[0]());
      await act(settleFrames);
      expect(framesFor("chat.abort").map((frame) => frame.params)).toEqual([{ sessionKey: SESSION, runId: asking }]);
      // The later turn is still the live one here, and nobody is told it stopped.
      expect(screen.getByTestId("chat-stop")).toBeTruthy();
      expect(screen.queryByText("Stopped.")).toBeNull();

      fireEvent.click(screen.getAllByTestId("chat-tab").find((el) => el.getAttribute("data-session-key") === SESSION)!);
      await waitFor(() => expect(sentTexts()).toEqual(["hello", "elsewhere", "second"]));
    });

    it("lets the gateway, not this browser's clock, say the question is over", async () => {
      await mountReady();
      say("hello");
      await waitFor(() => expect(sentTexts()).toEqual(["hello"]));
      // A clock running ahead: over for this page, still asked by the gateway.
      await raise(pendingQuestion({ expiresAtMs: Date.now() - 1 }));

      say("second");

      await waitFor(() => expect(sentTexts()).toEqual(["hello", "second"]));
      expect(order()).toEqual(["chat.send", "question.resolve", "chat.abort", "chat.send"]);
    });
  });

  it("asks the gateway for the scope those events are guarded by", async () => {
    await mountReady();

    const connect = framesFor("connect")[0].params as { scopes?: string[] };
    expect(connect.scopes).toContain("operator.questions");
  });
});

describe("the agent's ask_user question in the desktop Chat app (TASK-2943)", () => {
  beforeEach(() => {
    sent.length = 0;
    sockets.length = 0;
    listed = [];
    cancelRefusal = null;
    abortWorks = true;
    heldAborts = null;
    resolveAnswer = {
      ok: true,
      payload: { status: "answered", answers: { answers: { deploy_target: ["Production"] } } },
    };
    resetHarnessCache();
    window.localStorage.clear();
    Element.prototype.scrollIntoView = vi.fn();
    vi.stubGlobal("WebSocket", FakeGatewayWs as unknown as typeof WebSocket);
    installFetch();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    resetHarnessCache();
  });

  async function mountApp() {
    render(
      <I18nProvider>
        <ChatApp />
      </I18nProvider>,
    );
    await waitFor(() => expect(socket()).not.toBeNull());
    await screen.findByText(SEED_TEXT);
  }

  it("draws the card and sends the chosen option back to the waiting ask_user call", async () => {
    await mountApp();
    const card = await raise();
    expect(card.textContent).toContain("Where should I deploy this?");
    expect(card.textContent).toContain("Goes live for everyone.");

    fireEvent.click(optionButton("Production"));

    await waitFor(() => expect(framesFor("question.resolve")).toHaveLength(1));
    expect(framesFor("question.resolve")[0].params).toEqual({
      id: QUESTION_ID,
      answers: { answers: { deploy_target: ["Production"] } },
    });
    await waitFor(() =>
      expect(screen.getByTestId("chat-ask-user").getAttribute("data-question-status")).toBe("answered"),
    );
  });

  it("brings back a question still open when the page opens", async () => {
    listed = [pendingQuestion()];
    await mountApp();
    expect(await screen.findByTestId("chat-ask-user")).toBeTruthy();
  });

  it("ignores another conversation's question", async () => {
    await mountApp();
    act(() => {
      socket()?.emit({ type: "event", event: "question.requested", payload: pendingQuestion({ sessionKey: "agent:main:telegram-dm" }) });
    });
    await settleFrames();
    expect(screen.queryByTestId("chat-ask-user")).toBeNull();
  });

  // TASK-3977: this composer sends nothing while a turn runs, so a message
  // typed over the card could not leave it until the card ran out.
  it("sends a message written instead of an answer, as its own turn", async () => {
    await mountApp();
    say("hello");
    await waitFor(() => expect(sentTexts()).toEqual(["hello"]));
    await raise();

    say("What is the weather in Sofia?");

    await waitFor(() => expect(sentTexts()).toEqual(["hello", "What is the weather in Sofia?"]));
    expect(order()).toEqual(["chat.send", "question.resolve", "chat.abort", "chat.send"]);
    expect(framesFor("question.resolve")[0].params).toEqual({ id: QUESTION_ID, cancel: true });
    expect(composer().value).toBe("");
    expect(screen.queryByTestId("chat-ask-user")).toBeNull();
    expect(screen.getAllByText("What is the weather in Sofia?")).toHaveLength(1);
    expect(screen.queryByText("Stopped.")).toBeNull();
    finish("Sunny, 24 degrees.");
    expect(await screen.findByText("Sunny, 24 degrees.")).toBeTruthy();
  });

  it("holds the composer while the question is being taken back", async () => {
    heldAborts = [];
    await mountApp();
    say("hello");
    await waitFor(() => expect(sentTexts()).toEqual(["hello"]));
    await raise();
    say("second");
    await waitFor(() => expect(heldAborts).toHaveLength(1));

    // What was pressed is what goes: no edit under it, no second press.
    expect(composer().readOnly).toBe(true);
    expect(screen.getByTitle("Send")).toBeDisabled();

    act(() => heldAborts?.[0]());
    await waitFor(() => expect(sentTexts()).toEqual(["hello", "second"]));
    expect(composer().readOnly).toBe(false);
    expect(composer().value).toBe("");
  });

  // Taken off the strip now, the file would still go with the message.
  it("holds the message's files too, until it has gone", async () => {
    heldAborts = [];
    await mountApp();
    say("hello");
    await waitFor(() => expect(sentTexts()).toEqual(["hello"]));
    act(() => {
      window.dispatchEvent(new CustomEvent(CHAT_ATTACH_EVENT, {
        detail: { name: "plan.pdf", path: "/staged/plan.pdf", type: "application/pdf" },
      }));
    });
    const remove = await screen.findByRole("button", { name: /plan\.pdf/ });
    await raise();
    expect(remove).toBeEnabled();
    say("read this");
    await waitFor(() => expect(heldAborts).toHaveLength(1));

    expect(remove).toBeDisabled();

    act(() => heldAborts?.[0]());
    await waitFor(() => expect(sentTexts()).toHaveLength(2));
    expect(sentTexts()[1]).toContain("/staged/plan.pdf");
    expect(screen.queryByRole("button", { name: /plan\.pdf/ })).toBeNull();
  });

  it("keeps a message handed over while the question is being taken back whole", async () => {
    heldAborts = [];
    await mountApp();
    say("hello");
    await waitFor(() => expect(sentTexts()).toEqual(["hello"]));
    await raise();
    say("fix");
    await waitFor(() => expect(heldAborts).toHaveLength(1));

    act(() => {
      window.dispatchEvent(new CustomEvent(CHAT_MESSAGE_EVENT, { detail: { text: "fix the deployment" } }));
    });
    act(() => heldAborts?.[0]());

    await waitFor(() => expect(sentTexts()).toEqual(["hello", "fix"]));
    // It meets a running turn, as any hand-off then does: in the composer, all of it.
    await act(settleFrames);
    expect(composer().value).toBe("fix the deployment");
    expect(sentTexts()).toHaveLength(2);
  });

  it.each(["the turn could not be stopped", "the question could not be taken back"])("loses no words to a message handed over meanwhile when %s", async (why) => {
    abortWorks = false;
    if (why.startsWith("the question")) cancelRefusal = "question 'ask_9f21' is already being resolved";
    await mountApp();
    say("hello");
    await waitFor(() => expect(sentTexts()).toEqual(["hello"]));
    await raise();
    say("mine");
    act(() => {
      window.dispatchEvent(new CustomEvent(CHAT_MESSAGE_EVENT, { detail: { text: "fix the deployment" } }));
    });

    await waitFor(() => expect(composer().value).toBe("mine\n\nfix the deployment"));
    await act(settleFrames);
    expect(sentTexts()).toEqual(["hello"]);
    expect(framesFor("question.resolve")).toHaveLength(1);
  });

  it.each(["over an open question", "with nothing running"])("sends a message handed over %s without the owner's staged files", async (when) => {
    await mountApp();
    if (when.startsWith("over")) {
      say("hello");
      await waitFor(() => expect(sentTexts()).toEqual(["hello"]));
      await raise();
    }
    act(() => {
      window.dispatchEvent(new CustomEvent(CHAT_ATTACH_EVENT, {
        detail: { name: "plan.pdf", path: "/staged/plan.pdf", type: "application/pdf" },
      }));
    });
    await screen.findByRole("button", { name: /plan\.pdf/ });
    act(() => {
      window.dispatchEvent(new CustomEvent(CHAT_MESSAGE_EVENT, { detail: { text: "fix the deployment" } }));
    });

    await waitFor(() => expect(sentTexts().at(-1)).toBe("fix the deployment"));
    expect(screen.getByRole("button", { name: /plan\.pdf/ })).toBeEnabled();
    expect(composer().value).toBe("");
  });

  it("closes the command menu while the question is being taken back", async () => {
    heldAborts = [];
    await mountApp();
    say("hello");
    await waitFor(() => expect(sentTexts()).toEqual(["hello"]));
    await raise();
    await userEvent.type(composer(), "/he");
    await screen.findByTestId("chat-slash-menu");
    fireEvent.click(screen.getByTitle("Send"));
    await waitFor(() => expect(heldAborts).toHaveLength(1));

    expect(screen.queryByTestId("chat-slash-menu")).toBeNull();

    act(() => heldAborts?.[0]());
    await waitFor(() => expect(sentTexts()).toEqual(["hello", "/he"]));
    expect(composer().value).toBe("");
  });

  it("keeps the message out of a card a reload brought back", async () => {
    listed = [pendingQuestion()];
    await mountApp();
    await screen.findByTestId("chat-ask-user");
    say("What is the weather in Sofia?");
    await waitFor(() => expect(sentTexts()).toEqual(["What is the weather in Sofia?"]));
    expect(order()).toEqual(["question.resolve", "chat.abort", "chat.send"]);
  });

  it("starts no second turn when the parked one could not be stopped", async () => {
    abortWorks = false;
    await mountApp();
    say("hello");
    await waitFor(() => expect(sentTexts()).toEqual(["hello"]));
    await raise();
    say("second");
    await waitFor(() => expect(screen.queryByTestId("chat-ask-user")).toBeNull());
    await settleFrames();
    expect(order()).toEqual(["chat.send", "question.resolve", "chat.abort"]);
    expect(composer().value).toBe("second");
  });

  it("keeps the words in the composer when the question cannot be taken back, or none is open", async () => {
    cancelRefusal = "question 'ask_9f21' is already being resolved";
    await mountApp();
    say("hello");
    await waitFor(() => expect(sentTexts()).toEqual(["hello"]));
    // No question: a running turn still holds the composer, as before.
    say("second");
    await settleFrames();
    expect(order()).toEqual(["chat.send"]);
    expect(composer().value).toBe("second");

    await raise();
    say("second");
    await screen.findByTestId("chat-ask-user-error-reason");
    expect(order()).toEqual(["chat.send", "question.resolve"]);
    expect(composer().value).toBe("second");
    expect(screen.getByTestId("chat-ask-user-send")).toBeTruthy();
  });
});

describe("a question about a picture (TASK-3971)", () => {
  const MEDIA = "MEDIA:/srv/media/captcha/grid.png";
  const SRC = "/setup-api/chat/media?path=%2Fsrv%2Fmedia%2Fcaptcha%2Fgrid.png";

  beforeEach(() => {
    sent.length = 0;
    sockets.length = 0;
    listed = [];
    resolveAnswer = { ok: true, payload: { status: "answered", answers: { answers: { captcha: ["4 6 7 9"] } } } };
    resetHarnessCache();
    window.localStorage.clear();
    Element.prototype.scrollIntoView = vi.fn();
    vi.stubGlobal("WebSocket", FakeGatewayWs as unknown as typeof WebSocket);
    installFetch();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    resetHarnessCache();
  });

  function captcha(question: string, overrides: Record<string, unknown> = {}) {
    return {
      questionId: "captcha",
      header: "Captcha",
      question,
      options: [{ label: "None match" }, { label: "New picture" }],
      isOther: true,
      ...overrides,
    };
  }
  const load = () => fireEvent.load(screen.getByTestId("chat-ask-user-picture"));
  const about = async (question: string, overrides: Record<string, unknown> = {}) => {
    const card = await raise(pendingQuestion({ questions: [captcha(question, overrides)] }));
    load();
    return card;
  };
  const tile = (number: number) => screen.getByRole("button", { name: `Tile ${number}` });
  const send = () => fireEvent.click(screen.getByTestId("chat-ask-user-send"));
  async function posted() {
    await waitFor(() => expect(framesFor("question.resolve")).toHaveLength(1));
    return (framesFor("question.resolve")[0].params as { answers: { answers: Record<string, string[]> } }).answers.answers;
  }

  it("lays 3x3 tiles on the picture and sends the marked ones as one ascending value", async () => {
    await mountReady();
    const card = await about(`Mark every bus.\n${MEDIA}\nTILES:3x3@0,0.2,1,0.8`);

    expect(screen.getByTestId("chat-ask-user-picture").getAttribute("src")).toBe(`${SRC}&request=${QUESTION_ID}`);
    expect(card.textContent).toContain("Mark every bus.");
    expect(card.outerHTML).not.toMatch(/MEDIA:|TILES:/);
    const tiles = screen.getAllByTestId("chat-ask-user-tile");
    expect(tiles).toHaveLength(9);
    expect(screen.getAllByRole("group", { name: "Mark every bus." }).some((group) => group.contains(tiles[0]))).toBe(true);

    for (const number of [9, 4, 1, 7, 6]) fireEvent.click(tile(number));
    fireEvent.click(tile(1));
    expect(tile(4).getAttribute("aria-pressed")).toBe("true");
    expect(tile(1).getAttribute("aria-pressed")).toBe("false");
    expect(framesFor("question.resolve")).toHaveLength(0);
    send();
    expect(await posted()).toEqual({ captcha: ["4 6 7 9"] });
  });

  it("marks tiles from the keyboard", async () => {
    await mountReady();
    await about(`Mark every bus.\n${MEDIA}\nTILES:4x4@0,0,1,1`);
    const user = userEvent.setup();
    // The popup hands its composer the caret a moment after it opens.
    await waitFor(() => expect(document.activeElement?.tagName).toBe("TEXTAREA"));
    tile(2).focus();
    await user.keyboard(" ");
    await user.tab();
    await user.keyboard("{Enter}");
    send();
    expect(await posted()).toEqual({ captcha: ["2 3"] });
  });

  it("answers with an option instead of the tiles", async () => {
    await mountReady();
    await about(`Mark every bus.\n${MEDIA}\nTILES:3x3@0,0,1,1`);
    fireEvent.click(tile(5));
    fireEvent.click(optionButton("None match"));
    expect(await posted()).toEqual({ captcha: ["None match"] });
  });

  it("lets the tiles and an option replace each other until Send, tiles staying one value", async () => {
    await mountReady();
    await about(`Mark every bus.\n${MEDIA}\nTILES:3x3@0,0,1,1`, { multiSelect: true });
    fireEvent.click(tile(5));
    fireEvent.click(optionButton("None match"));
    expect(tile(5).getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(tile(3));
    fireEvent.click(tile(2));
    expect((optionButton("None match") as HTMLInputElement).checked).toBe(false);
    send();
    expect(await posted()).toEqual({ captcha: ["2 3"] });
  });

  it("puts the text field right under a picture without tiles and posts what was typed", async () => {
    await mountReady();
    await about(`Type the letters.\n${MEDIA}`);
    expect(screen.queryAllByTestId("chat-ask-user-tile")).toHaveLength(0);
    const picture = screen.getByTestId("chat-ask-user-picture");
    const field = screen.getByLabelText("Type your own answer here — Type the letters.");
    expect(picture.compareDocumentPosition(field)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(field.compareDocumentPosition(optionButton("None match"))).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    fireEvent.change(field, { target: { value: "xK7 mQ" } });
    fireEvent.keyDown(field, { key: "Enter" });
    expect(await posted()).toEqual({ captcha: ["xK7 mQ"] });
  });

  it("sends click at once from a 1x1 spot", async () => {
    await mountReady();
    await about(`Tick the box.\n${MEDIA}\nTILES:1x1@0.05,0.3,0.1,0.4`);
    fireEvent.click(screen.getByRole("button", { name: "Click here in the picture" }));
    expect(await posted()).toEqual({ captcha: ["click"] });
  });

  it("lays the tiles only once the picture has loaded", async () => {
    await mountReady();
    await raise(pendingQuestion({ questions: [captcha(`Tick the box.\n${MEDIA}\nTILES:1x1@0,0,1,1`)] }));
    expect(screen.queryAllByTestId("chat-ask-user-tile")).toHaveLength(0);
    load();
    expect(screen.getAllByTestId("chat-ask-user-tile")).toHaveLength(1);
  });

  it("holds a 1x1 spot as a mark while another question is still open", async () => {
    await mountReady();
    await raise(pendingQuestion({
      questions: [
        captcha(`Tick the box.\n${MEDIA}\nTILES:1x1@0.05,0.3,0.1,0.4`),
        captcha("Go on?", { questionId: "go_on", options: [{ label: "Yes" }, { label: "No" }] }),
      ],
    }));
    load();
    fireEvent.click(screen.getByRole("button", { name: "Click here in the picture" }));
    expect(framesFor("question.resolve")).toHaveLength(0);
    fireEvent.click(optionButton("Yes"));
    send();
    expect(await posted()).toEqual({ captcha: ["click"], go_on: ["Yes"] });
  });

  it("draws the normal card for an invalid TILES line", async () => {
    await mountReady();
    const card = await about(`Mark every bus.\n${MEDIA}\nTILES:7x3@0,0,1,1`);
    expect(screen.getByTestId("chat-ask-user-picture")).toBeTruthy();
    expect(screen.queryAllByTestId("chat-ask-user-tile")).toHaveLength(0);
    expect(card.textContent).not.toContain("TILES:");
    fireEvent.click(optionButton("New picture"));
    expect(await posted()).toEqual({ captcha: ["New picture"] });
  });

  it("says when the picture cannot be read and stays answerable", async () => {
    await mountReady();
    const card = await raise(pendingQuestion({ questions: [captcha(`Mark every bus.\n${MEDIA}\nTILES:3x3@0,0,1,1`)] }));
    fireEvent.error(screen.getByTestId("chat-ask-user-picture"));
    expect(card.textContent).toContain("The picture could not be shown.");
    expect(screen.queryAllByTestId("chat-ask-user-tile")).toHaveLength(0);
    fireEvent.click(optionButton("None match"));
    expect(await posted()).toEqual({ captcha: ["None match"] });
  });

  it("works in the desktop Chat app too", async () => {
    render(<I18nProvider><ChatApp /></I18nProvider>);
    await screen.findByText(SEED_TEXT);
    await about(`Mark every bus.\n${MEDIA}\nTILES:3x3@0,0,1,1`);
    fireEvent.click(tile(8));
    send();
    expect(await posted()).toEqual({ captcha: ["8"] });
    await waitFor(() => expect(screen.getByTestId("chat-ask-user").getAttribute("title")).not.toMatch(/MEDIA:|TILES:/));
  });

  describe("the reading of the two lines", () => {
    const read = (question: string, overrides: Record<string, unknown> = {}) =>
      readQuestionPicture(readQuestionCard(pendingQuestion({ questions: [captcha(question, overrides)] }))!.questions[0]);

    it("leaves a question without a picture alone", () => {
      expect(read("Where to?")).toBeNull();
      expect(read("Where to?\nTILES:3x3@0,0,1,1")).toBeNull();
    });

    it.each([
      "MEDIA:https://example.com/a.png",
      "MEDIA:data:image/png;base64,AAAA",
      "MEDIA:grid.png",
      "MEDIA:/api/chat/media/outgoing/a/b.png",
      "MEDIA:/srv/media/notes.txt",
      `${MEDIA}\n${MEDIA}`,
    ])("fetches nothing for %s", (lines) => {
      expect(read(`Look.\n${lines}`)).toMatchObject({ text: "Look.", src: null });
    });

    it.each(["2x2@0,0,1,1", "6x6@0.7,0.7,0.3,0.3", "1x1@.5,.5,.1,.1", "3x4@0.05,0.25,0.9,0.7"])("takes TILES:%s", (tiles) => {
      expect(read(`Look.\n${MEDIA}\nTILES:${tiles}`)?.tiles).not.toBeNull();
    });

    it.each([
      "3x3", "7x3@0,0,1,1", "3x0@0,0,1,1", "1x3@0,0,1,1", "3x3@0,0,1", "3x3@0,0,0,1", "3x3@0.5,0,0.6,1",
      "3x3@0,-0.1,1,1", "3x3@0,0,1,1 and more", "3x3@0,0,1,1\nTILES:4x4@0,0,1,1",
    ])("ignores TILES:%s", (tiles) => {
      expect(read(`Look.\n${MEDIA}\nTILES:${tiles}`)).toEqual({ text: "Look.", src: SRC, tiles: null });
    });

    it("lays no tiles on a question the gateway would refuse them for", () => {
      expect(read(`Look.\n${MEDIA}\nTILES:3x3@0,0,1,1`, { isOther: false })?.tiles).toBeNull();
    });
  });
});
