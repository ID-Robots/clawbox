import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@/tests/helpers/test-utils";
import ChatApp from "@/components/ChatApp";
import ChatPopup from "@/components/ChatPopup";
import { DemoBox, installDemoBox } from "@/lib/chat-demo/backend";
import { newestAnswer, readReplySuggestions, type ReplySuggestion } from "@/lib/chat-reply-suggestions";
import { resetHarnessCache } from "@/lib/client-harness";

/**
 * Suggested replies (TASK-3847), in both real chats against the demo's
 * scripted box, which speaks the gateway's and Hermes' own shapes.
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
  const setAttribute = Element.prototype.setAttribute;
  const src = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, "src");
  const media = Object.getOwnPropertyDescriptor(navigator, "mediaDevices");
  restore = [
    () => { HTMLMediaElement.prototype.play = play; Element.prototype.setAttribute = setAttribute; },
    () => { if (src) Object.defineProperty(HTMLImageElement.prototype, "src", src); },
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
const bubbles = () => screen.queryAllByTestId("chat-reply-send").map((el) => el.textContent);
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
