import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@/tests/helpers/test-utils";
import ChatApp from "@/components/ChatApp";
import ChatPopup from "@/components/ChatPopup";
import { DemoBox, installDemoBox } from "@/tests/helpers/chat-box";
import { CHAT_SUGGESTIONS } from "@/lib/chat-suggestions";
import { resetHarnessCache } from "@/lib/client-harness";
import { CHAT_ATTACH_EVENT } from "@/lib/ui-events";

/** The ideas of an empty chat (TASK-4116), in both real chats against a scripted box. */
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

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
const composer = () => document.querySelector<HTMLTextAreaElement>(".chat-composer textarea")!;
const offered = () => screen.queryAllByTestId("chat-suggestion");
const texts = () => offered().map((el) => el.lastElementChild!.textContent!);
const sent = (box: DemoBox) => box.turns.map((turn) => turn.text);

async function open(surface: "popup" | "page", harness: "openclaw" | "hermes", chatUser: string | null = null): Promise<DemoBox> {
  const box = new DemoBox(harness);
  installDemoBox(box);
  render(surface === "page" ? <ChatApp chatUser={chatUser} /> : <ChatPopup isOpen onClose={() => {}} chatUser={chatUser} />);
  await waitFor(() => expect(offered()).toHaveLength(4));
  await waitFor(() => expect(composer()).not.toBeDisabled());
  return box;
}

describe.each(surfaces)("a press on an idea in %s", (_name, surface, harness) => {
  it("sends it once, also on a double click", async () => {
    const box = await open(surface, harness);
    const [text] = texts();
    const [first] = offered();
    act(() => { first.click(); first.click(); });
    await waitFor(() => expect(sent(box)).toEqual([text]));
    expect(screen.getByText(text)).toHaveClass("chat-user");
    expect(offered()).toHaveLength(0);
    expect(composer()).toHaveValue("");
    act(() => { box.turns[0].finish({ text: "Here you are." }); });
    await screen.findByText("Here you are.");
    expect(sent(box)).toEqual([text]);
  });

  it("leaves the words and the file in the composer where they are, unsent", async () => {
    const box = await open(surface, harness);
    fireEvent.change(composer(), { target: { value: "Dear all, " } });
    act(() => { window.dispatchEvent(new CustomEvent(CHAT_ATTACH_EVENT, { detail: { name: "plan.png", path: "/media/chat-attachments/plan.png", type: "image/png" } })); });
    await screen.findByText("plan.png");
    const [text] = texts();
    fireEvent.click(offered()[0]);
    await waitFor(() => expect(sent(box)).toEqual([text]));
    expect(composer()).toHaveValue("Dear all, ");
    expect(screen.getByText("plan.png")).toBeInTheDocument();
    expect(screen.getByText(text).closest(".chat-user")!.querySelector("img")).toBeNull();
  });
});

describe.each(surfaces.filter(([, , harness]) => harness === "openclaw"))("a press while %s is away", (_name, surface, harness) => {
  it("goes out once, when the connection is back", async () => {
    const box = await open(surface, harness);
    const before = texts();
    box.door = "down";
    act(() => { box.drop(); });
    expect(texts()).toEqual(before);
    const [first] = offered();
    act(() => { first.click(); first.click(); });
    expect(sent(box)).toEqual([]);
    box.door = "open";
    await waitFor(() => expect(sent(box)).toEqual([before[0]]), { timeout: 20_000 });
    expect(screen.getAllByText(before[0])).toHaveLength(1);
  });
});

describe.each(surfaces)("another user in %s", (_name, surface, harness) => {
  it("is offered four, and none that is the owner's", async () => {
    await open(surface, harness, "maria");
    for (const text of texts()) expect(CHAT_SUGGESTIONS.find((s) => s.fallback === text)?.owner).toBeUndefined();
  });
});
