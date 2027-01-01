import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@/tests/helpers/test-utils";
import ChatApp from "@/components/ChatApp";
import ChatPopup from "@/components/ChatPopup";
import { DemoBox, installDemoBox } from "@/tests/helpers/chat-box";
import { useBoxReplySuggestions } from "@/lib/box-reply-suggestions";
import { newestAnswer, readReplySuggestions, saysMoreThanLabel, type ReplySuggestion } from "@/lib/chat-reply-suggestions";
import { resetHarnessCache } from "@/lib/client-harness";

/**
 * Suggested replies (TASK-3847), in both real chats against a scripted
 * box, which speaks the gateway's and Hermes' own shapes.
 */
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const REPLIES: ReplySuggestion[] = [
  { label: "Write the post", send: "Write the Friday post, short and friendly." },
  { label: "Which photos?", send: "Which photos do I need?" },
];

describe("what may be shown", () => {
  it("keeps three at most, as plain text, each once", () => {
    expect(readReplySuggestions([{ label: " Yes,\n please ", send: " Yes, please. " }, ...REPLIES, { label: "Four", send: "Four" }]))
      .toEqual([{ label: "Yes, please", send: "Yes, please." }, ...REPLIES]);
    expect(readReplySuggestions([REPLIES[0], { label: "Again", send: REPLIES[0].send }, { label: REPLIES[0].label, send: "Other" }])).toEqual([REPLIES[0]]);
  });
  it("drops what is no reply, and every command", () => {
    for (const bad of [null, "Yes", { label: "Yes" }, { label: "", send: "x" }, { label: "x", send: "  " }, { label: "x".repeat(81), send: "x" }, { label: "x", send: "x".repeat(1001) }, { label: "Go ahead", send: "/approve 1 allow-always" }, { label: "Fresh", send: "  /reset" }]) {
      expect(readReplySuggestions([bad]), JSON.stringify(bad)).toEqual([]);
    }
    expect(readReplySuggestions({ label: "Yes", send: "Yes" })).toEqual([]);
  });
});

it("shows the whole message when it says more than its label, and not twice when it does not", () => {
  expect(saysMoreThanLabel({ label: "Yes, please", send: "Yes, please." })).toBe(false);
  expect(saysMoreThanLabel({ label: "Yes, please", send: "Yes, please, and order it." })).toBe(true);
  expect(saysMoreThanLabel({ label: "Да, готово", send: "Да, готово!" })).toBe(false);
  expect(saysMoreThanLabel({ label: "好的", send: "好的。" })).toBe(false);
  expect(saysMoreThanLabel({ label: "yes,  PLEASE", send: "Yes, please" })).toBe(false);
  expect(saysMoreThanLabel({ label: "Pay $20", send: "Pay $ 20." })).toBe(false);
  expect(saysMoreThanLabel({ label: "Show the following", send: "Show the following:" })).toBe(false);
});

it.each([
  ["Set temperature to +10", "Set temperature to -10"],
  ["Set temperature to 10", "Set temperature to -10"],
  ["Raise it by 5", "Raise it by 5%"],
  ["Pay $20", "Pay €20"],
  ["Use C", "Use C#"],
  ["Order 15 of them", "Order 1.5 of them"],
  ["👍", "👎"],
  ["?", "!"],
])("shows the whole message when only a sign or a symbol tells it from its label: %s / %s", (label, send) => {
  expect(saysMoreThanLabel({ label, send })).toBe(true);
});

describe("the answer they belong to", () => {
  const asked = { role: "user" as const, text: "Plan it" };
  const answer = { role: "assistant" as const, text: "Three posts." };
  it("is the last one, past a line that states a fact, and none after a stop, a failure or a new message", () => {
    const at = newestAnswer([asked, answer]);
    expect(at).not.toBeNull();
    expect(newestAnswer([asked, answer, { role: "system", text: "Switched.", variant: "success" }])).toBe(at);
    expect(newestAnswer([asked, answer, { role: "system", text: "Stopped.", variant: "stopped" }])).toBeNull();
    expect(newestAnswer([asked, answer, { role: "system", text: "It failed." }])).toBeNull();
    expect(newestAnswer([asked, answer, { role: "system", text: "Nothing came back.", variant: "notice", failedRun: "r" }])).toBeNull();
    expect(newestAnswer([asked, answer, asked])).toBeNull();
    expect(newestAnswer([{ role: "user", text: "Shorter" }, answer])).not.toBe(at);
  });
});

const own = ["fetch", "WebSocket", "EventSource", "MediaRecorder", "localStorage", "isSecureContext"] as const;
let kept: [string, PropertyDescriptor | undefined][];
let restore: (() => void)[];

beforeEach(() => {
  kept = own.map((name) => [name, Object.getOwnPropertyDescriptor(window, name)]);
  const play = HTMLMediaElement.prototype.play;
  const media = Object.getOwnPropertyDescriptor(navigator, "mediaDevices");
  restore = [
    () => { HTMLMediaElement.prototype.play = play; },
    () => { if (media) Object.defineProperty(navigator, "mediaDevices", media); else delete (navigator as unknown as Record<string, unknown>).mediaDevices; },
  ];
  resetHarnessCache();
});
afterEach(() => {
  for (const [name, was] of kept) { if (was) Object.defineProperty(window, name, was); else delete (window as unknown as Record<string, unknown>)[name]; }
  for (const back of restore) back();
  resetHarnessCache();
});

const surfaces = [["the mascot chat", "popup", "openclaw"], ["the full page", "page", "openclaw"], ["the mascot chat on Hermes", "popup", "hermes"], ["the full page on Hermes", "page", "hermes"]] as const;

async function open(surface: "popup" | "page", harness: "openclaw" | "hermes", opts: { source?: boolean; prepare?: (box: DemoBox) => void; last?: string } = {}): Promise<DemoBox> {
  const box = new DemoBox(harness);
  installDemoBox(box);
  box.remember([{ role: "user", text: "Plan the launch" }, { role: "assistant", text: opts.last ?? "Three posts are enough." }]);
  opts.prepare?.(box);
  const source = opts.source === false ? undefined : box.replies;
  render(surface === "page" ? <ChatApp replySuggestions={source} /> : <ChatPopup isOpen onClose={() => {}} replySuggestions={source} />);
  await screen.findByText((opts.last ?? "Three posts are enough.").split("\n")[0]);
  await waitFor(() => expect(composer()).not.toBeDisabled());
  return box;
}
const composer = () => document.querySelector<HTMLTextAreaElement>(".chat-composer textarea")!;
const offer = (box: DemoBox, list = REPLIES) => act(() => { box.suggest(list); });
const bubbles = () => Array.from(document.querySelectorAll(".chat-reply-label"), (el) => el.textContent);
const LABELS = REPLIES.map((r) => r.label);

describe.each(surfaces)("suggested replies in %s", (_name, surface, harness) => {
  it("sends the whole message once, as the owner's own, and is gone", async () => {
    const box = await open(surface, harness);
    expect(bubbles()).toEqual([]);
    offer(box);
    expect(bubbles()).toEqual(LABELS);
    expect(screen.getByRole("group", { name: "Suggested replies" })).toBeInTheDocument();
    expect(screen.getByTestId("chat-replies-status")).toHaveTextContent("Suggested replies: 2");
    const first = screen.getAllByTestId("chat-reply-send")[0];
    act(() => { first.click(); first.click(); });
    await waitFor(() => expect(box.turns.map((turn) => turn.text)).toEqual([REPLIES[0].send]));
    expect(screen.getByText(REPLIES[0].send)).toHaveClass("chat-user");
    expect(bubbles()).toEqual([]);
    // Late replies, for the answer already behind, and the next answer brings none back.
    offer(box);
    expect(bubbles()).toEqual([]);
    act(() => { box.turns[0].finish({ text: "Here it is." }); });
    await screen.findByText("Here it is.");
    await waitFor(() => expect(document.querySelector(".chat-status")).toBeNull());
    expect(bubbles()).toEqual([]);
    expect(box.turns).toHaveLength(1);
  });

  it("puts one in the composer to be changed, unsent, and keeps the rest until then", async () => {
    const box = await open(surface, harness);
    offer(box);
    fireEvent.click(screen.getByRole("button", { name: "Edit before sending: Which photos?" }));
    expect(composer()).toHaveValue(REPLIES[1].send);
    expect(composer()).toHaveFocus();
    expect(bubbles()).toEqual([]);
    expect(box.turns).toHaveLength(0);
    fireEvent.change(composer(), { target: { value: "" } });
    expect(bubbles()).toEqual(LABELS);
  });

  it("is for the conversation it names, and is taken back by an empty list", async () => {
    const box = await open(surface, harness);
    act(() => { box.suggest(REPLIES, "agent:main:clawbox-other"); });
    expect(bubbles()).toEqual([]);
    offer(box);
    expect(bubbles()).toEqual(LABELS);
    offer(box, []);
    expect(bubbles()).toEqual([]);
  });

  it("adds nothing to a chat with no source", async () => {
    await open(surface, harness, { source: false });
    expect(screen.queryByTestId("chat-next")).toBeNull();
  });
});

describe("what comes before a suggested reply", () => {
  it("an approval: they step aside and come back once it is answered", async () => {
    const box = await open("popup", "openclaw");
    offer(box);
    act(() => { box.raiseApproval({ kind: "exec", commandText: "journalctl --vacuum-time=14d", host: "this box" }); });
    await screen.findByTestId("chat-approval");
    expect(bubbles()).toEqual([]);
    fireEvent.click(document.querySelector('[data-decision="allow-once"]')!);
    // Pressed, and not answered yet: still the owner's decision on its way.
    expect(bubbles()).toEqual([]);
    await waitFor(() => expect(bubbles()).toEqual(LABELS));
    expect(box.turns).toHaveLength(0);
  });

  it.each(["popup", "page"] as const)("a question and a mail draft (%s)", async (surface) => {
    const box = await open(surface, "openclaw", {
      last: "Here is the draft.\nEMAIL_DRAFT:D1",
      prepare: (b) => { b.drafts.set("D1", { state: "open", draft: { id: "D1", to: ["mara@northlight.example"], cc: [], bcc: [], subject: "Rooms", body: "Hi", bodyTruncated: false, attachments: [] } }); },
    });
    offer(box);
    await screen.findByTestId("chat-email-draft-send");
    expect(bubbles()).toEqual([]);
    fireEvent.click(screen.getByTestId("chat-email-draft-send"));
    await waitFor(() => expect(bubbles()).toEqual(LABELS), { timeout: 4000 });
    act(() => { box.ask([{ questionId: "room", header: "Room", question: "Which room?", options: [{ label: "Loft" }, { label: "River room" }] }]); });
    await screen.findByText("Which room?");
    expect(bubbles()).toEqual([]);
  });

  it.each(["popup", "page"] as const)("a mail draft under an earlier answer, unless it was answered before the page was loaded (%s)", async (surface) => {
    const draft = (id: string) => ({ id, to: ["mara@northlight.example"], cc: [], bcc: [], subject: `Rooms ${id}`, body: "Hi", bodyTruncated: false, attachments: [] });
    const box = await open(surface, "openclaw", {
      last: "Two drafts.\nEMAIL_DRAFT:E1\nEMAIL_DRAFT:E2",
      prepare: (b) => {
        b.drafts.set("E1", { state: "sent", draft: draft("E1") });
        b.drafts.set("E2", { state: "open", draft: draft("E2") });
        b.remember([{ role: "user", text: "And the launch?" }, { role: "assistant", text: "Keep it to three posts." }]);
      },
    });
    await screen.findByText("Keep it to three posts.");
    offer(box);
    const send = await screen.findByTestId("chat-email-draft-send");
    await screen.findByText(/Rooms E1/);
    expect(bubbles()).toEqual([]);
    fireEvent.click(send);
    await waitFor(() => expect(bubbles()).toEqual(LABELS), { timeout: 4000 });
  });

  it.each(["popup", "page"] as const)("a file on its way (%s)", async (surface) => {
    const box = await open(surface, "openclaw");
    box.upload = { delay: 400, refuse: { status: 507, body: { error: "full" } } };
    offer(box);
    expect(bubbles()).toEqual(LABELS);
    fireEvent.change(document.querySelector('input[type="file"][multiple]')!, { target: { files: [new File(["x"], "plan.pdf", { type: "application/pdf" })] } });
    await waitFor(() => expect(bubbles()).toEqual([]));
    // It did not arrive, so nothing waits in the composer.
    await waitFor(() => expect(bubbles()).toEqual(LABELS), { timeout: 4000 });
  });

  it("a message from another device ends them", async () => {
    const box = await open("page", "openclaw");
    offer(box);
    act(() => { box.arrive({ role: "user", text: "Never mind" }); });
    await screen.findByText("Never mind", undefined, { timeout: 4000 });
    act(() => { box.arrive({ role: "assistant", text: "All right." }); });
    await screen.findByText("All right.", undefined, { timeout: 4000 });
    expect(bubbles()).toEqual([]);
  });
});

/** A page that takes them from the box's route, as the desktop does. */
function Page({ surface, open = true }: { surface: "popup" | "page"; open?: boolean }) {
  const source = useBoxReplySuggestions(open);
  return surface === "page" ? <ChatApp replySuggestions={source} /> : <ChatPopup isOpen={open} onClose={() => {}} replySuggestions={source} />;
}

interface Ask { sessionKey: string; answerId: string; signal: AbortSignal; answer: (body: unknown, status?: number) => void; fail: () => void }

async function openBox(surface: "popup" | "page", harness: "openclaw" | "hermes", enabled: unknown = { enabled: true }) {
  const box = new DemoBox(harness);
  installDemoBox(box);
  box.remember([{ role: "user", text: "Plan the launch" }, { role: "assistant", text: "Three posts are enough." }]);
  const asks: Ask[] = [];
  const rest = window.fetch;
  const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  window.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) !== "/setup-api/chat/suggestions") return rest(input, init);
    if (init?.method !== "POST") return enabled === null ? reply({}, 500) : reply(enabled);
    // The page may hang up and the answer still arrive: a late one is the chat's to drop.
    return new Promise<Response>((ok, no) => asks.push({
      ...(JSON.parse(String(init.body)) as Pick<Ask, "sessionKey" | "answerId">), signal: init.signal!,
      answer: (body, status) => ok(reply(body, status)), fail: () => no(new TypeError("Failed to fetch")),
    }));
  }) as typeof fetch;
  const view = render(<Page surface={surface} />);
  await screen.findByText("Three posts are enough.");
  await waitFor(() => expect(composer()).not.toBeDisabled());
  return { box, asks, view };
}
/** The owner sends, and the box has taken the turn. */
async function say(box: DemoBox, text: string) {
  const n = box.turns.length;
  fireEvent.change(composer(), { target: { value: text } });
  // Not Enter: on a "/" word that picks from the command list first.
  fireEvent.click(document.querySelector(".chat-send:not([data-stop])")!);
  await waitFor(() => expect(box.turns).toHaveLength(n + 1));
  return box.turns[n];
}
const ended = () => waitFor(() => expect(document.querySelector(".chat-status")).toBeNull());
const settle = (ms = 60) => act(async () => { await new Promise((done) => setTimeout(done, ms)); });

it("the box is asked on a phone whose browser has no AbortSignal.any", async () => {
  const any = AbortSignal.any;
  Object.assign(AbortSignal, { any: undefined });
  try {
    const { box, asks } = await openBox(...([surfaces[0][1], surfaces[0][2]] as const));
    const turn = await say(box, "And the first one?");
    act(() => { turn.finish({ text: "On Friday at ten." }); });
    await waitFor(() => expect(asks).toHaveLength(1));
  } finally {
    Object.assign(AbortSignal, { any });
  }
});

describe.each(surfaces)("the box is asked for them in %s", (_name, surface, harness) => {
  it("once, after the finished answer, and shows the whole message", async () => {
    const { box, asks } = await openBox(surface, harness);
    // An answer that was there before is not asked about.
    expect(asks).toHaveLength(0);
    const turn = await say(box, "And the first one?");
    act(() => { turn.say("On Friday"); });
    await settle();
    expect(asks).toHaveLength(0);
    act(() => { turn.finish({ text: "On Friday at ten." }); });
    await waitFor(() => expect(asks).toHaveLength(1));
    expect(asks[0].sessionKey).toBe(box.mainKey);
    // By the name the box itself has for that answer: a newer one from another device has another.
    const filed = box.transcripts.get(box.mainKey)!.at(-1)!;
    expect(filed.text).toBe("On Friday at ten.");
    expect(asks[0].answerId).toBe(harness === "hermes" ? String(filed.timestamp) : filed.runId);
    // The box files the answer and the chat reads it back: the same answer still.
    act(() => { box.event("session.message", { sessionKey: box.mainKey, message: { role: "assistant", content: "On Friday at ten." } }); });
    await settle(600);
    expect(asks[0].signal.aborted).toBe(false);
    asks[0].answer({ suggestions: REPLIES });
    await waitFor(() => expect(bubbles()).toEqual(LABELS));
    expect(screen.getByText(REPLIES[0].send)).toBeVisible();
    fireEvent.click(screen.getAllByTestId("chat-reply-send")[0]);
    await waitFor(() => expect(box.turns.map((t) => t.text)).toEqual(["And the first one?", REPLIES[0].send]));
    expect(asks).toHaveLength(1);
  });

  it("never after a stopped, a failed or an empty turn, nor for a command", async () => {
    const { box, asks } = await openBox(surface, harness);
    const stopped = await say(box, "One");
    act(() => { stopped.say("Half an"); });
    await settle();
    act(() => { stopped.stop(); });
    await ended();
    const failed = await say(box, "Two");
    act(() => { failed.fail({ message: "model unavailable" }); });
    await ended();
    const empty = await say(box, "Three");
    act(() => { empty.finish({ text: "" }); });
    await ended();
    const command = await say(box, "/status");
    act(() => { command.finish({ text: "Running." }); });
    await ended();
    await settle(200);
    expect(asks).toHaveLength(0);
    const good = await say(box, "Four");
    act(() => { good.finish({ text: "Done." }); });
    await waitFor(() => expect(asks).toHaveLength(1));
  });

  it("hangs up when the owner sends first, and drops what comes late", async () => {
    const { box, asks } = await openBox(surface, harness);
    const first = await say(box, "One");
    act(() => { first.finish({ text: "First answer." }); });
    await waitFor(() => expect(asks).toHaveLength(1));
    const second = await say(box, "Two");
    expect(asks[0].signal.aborted).toBe(true);
    asks[0].answer({ suggestions: REPLIES });
    await settle();
    expect(bubbles()).toEqual([]);
    act(() => { second.finish({ text: "Second answer." }); });
    await waitFor(() => expect(asks).toHaveLength(2));
    await settle();
    expect(bubbles()).toEqual([]);
    asks[1].answer({ suggestions: [REPLIES[1]] });
    await waitFor(() => expect(bubbles()).toEqual([LABELS[1]]));
  });

  it("shows nothing and goes on when the box fails, is limited or answers nonsense", async () => {
    const { box, asks } = await openBox(surface, harness);
    const answers: ((ask: Ask) => void)[] = [(a) => a.fail(), (a) => a.answer({ error: "slow down" }, 429), (a) => a.answer({}, 500), (a) => a.answer("nonsense"), (a) => a.answer(null), () => { /* never answers */ }];
    for (const [i, how] of answers.entries()) {
      const turn = await say(box, `Question ${i}`);
      act(() => { turn.finish({ text: `Answer ${i}.` }); });
      await waitFor(() => expect(asks).toHaveLength(i + 1));
      how(asks[i]);
      await settle();
      expect(bubbles()).toEqual([]);
      expect(screen.getByText(`Answer ${i}.`)).toBeInTheDocument();
    }
    expect(document.querySelector(".chat-status")).toBeNull();
  });

  it.each([["switched off", { enabled: false }], ["not answering", null]])("asks nothing and keeps no room when the box is %s", async (_how, enabled) => {
    const { box, asks } = await openBox(surface, harness, enabled);
    const turn = await say(box, "One");
    act(() => { turn.finish({ text: "First answer." }); });
    await screen.findByText("First answer.");
    await ended();
    await settle();
    expect(asks).toHaveLength(0);
    expect(screen.queryByTestId("chat-next")).toBeNull();
  });
});

it.each(["openclaw", "hermes"] as const)("an answer with the next message already waiting is not asked about (%s)", async (harness) => {
  const { box, asks } = await openBox("popup", harness);
  const first = await say(box, "One");
  fireEvent.change(composer(), { target: { value: "Two" } });
  fireEvent.keyDown(composer(), { key: "Enter" });
  await settle();
  act(() => { first.finish({ text: "First answer." }); });
  await waitFor(() => expect(box.turns).toHaveLength(2));
  expect(asks).toHaveLength(0);
  act(() => { box.turns[1].finish({ text: "Second answer." }); });
  await waitFor(() => expect(asks).toHaveLength(1));
  await settle(200);
  expect(asks).toHaveLength(1);
});

describe("a turn the connection cut", () => {
  it.each(["popup", "page"] as const)("is not asked about, stopped by a restart or ended unheard (%s)", async (surface) => {
    const { box, asks } = await openBox(surface, "openclaw");
    const cut = await say(box, "One");
    act(() => { cut.say("Half an"); });
    act(() => { cut.ended = true; box.event("chat", { runId: cut.runId, sessionKey: box.mainKey, state: "aborted", stopReason: "restart" }); });
    await ended();
    const unheard = await say(box, "Two");
    act(() => { box.drop(); });
    unheard.finish({ text: "Said to nobody." });
    await screen.findByText("Said to nobody.", undefined, { timeout: 8000 });
    await ended();
    await settle(200);
    expect(asks).toHaveLength(0);
  });
});

describe("a chat that is no longer looked at", () => {
  it.each(["openclaw", "hermes"] as const)("closing it hangs up, and nothing is there when it opens again (%s)", async (harness) => {
    const { box, asks, view } = await openBox("popup", harness);
    const turn = await say(box, "One");
    act(() => { turn.finish({ text: "First answer." }); });
    await waitFor(() => expect(asks).toHaveLength(1));
    view.rerender(<Page surface="popup" open={false} />);
    await waitFor(() => expect(asks[0].signal.aborted).toBe(true));
    asks[0].answer({ suggestions: REPLIES });
    view.rerender(<Page surface="popup" />);
    await screen.findByText("First answer.");
    await settle();
    expect(bubbles()).toEqual([]);
    expect(asks).toHaveLength(1);
  });

  it.each(["openclaw", "hermes"] as const)("another tab hangs up, and gets none of them (%s)", async (harness) => {
    const { box, asks } = await openBox("popup", harness);
    const turn = await say(box, "One");
    act(() => { turn.finish({ text: "First answer." }); });
    await waitFor(() => expect(asks).toHaveLength(1));
    fireEvent.click(screen.getByTestId("chat-new-tab"));
    await waitFor(() => expect(asks[0].signal.aborted).toBe(true));
    asks[0].answer({ suggestions: REPLIES });
    await settle();
    expect(bubbles()).toEqual([]);
  });

  it("an answer finished in a hidden page is asked about when the page is seen", async () => {
    const { box, asks } = await openBox("page", "openclaw");
    const turn = await say(box, "One");
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    try {
      act(() => { document.dispatchEvent(new Event("visibilitychange")); });
      act(() => { turn.finish({ text: "First answer." }); });
      await settle();
      expect(asks).toHaveLength(0);
      visibility.mockReturnValue("visible");
      act(() => { document.dispatchEvent(new Event("visibilitychange")); });
      await waitFor(() => expect(asks).toHaveLength(1));
    } finally { visibility.mockRestore(); }
  });
});
