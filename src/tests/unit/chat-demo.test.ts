import { describe, expect, it, vi } from "vitest";
import { Director, type DemoScene } from "@/lib/chat-demo/director";
import type { DemoBox, DemoTurn } from "@/lib/chat-demo/backend";
import { chatDemoEnabled } from "@/lib/chat-demo/gate";
import { isDemoMessage, readDemoView } from "@/lib/chat-demo/protocol";

describe("the chat demo's switch", () => {
  it("is off in a production server unless its environment says 1", () => {
    expect(chatDemoEnabled({ NODE_ENV: "production" })).toBe(false);
    expect(chatDemoEnabled({ NODE_ENV: "production", CLAWBOX_CHAT_DEMO: "true" })).toBe(false);
    expect(chatDemoEnabled({ NODE_ENV: "production", CLAWBOX_CHAT_DEMO: "1" })).toBe(true);
    expect(chatDemoEnabled({ NODE_ENV: "development" })).toBe(true);
    expect(chatDemoEnabled({ NODE_ENV: "development", CLAWBOX_CHAT_DEMO: "0" })).toBe(false);
  });

  it("reads a view from the address, and falls back on anything it does not know", () => {
    expect(readDemoView(new URLSearchParams("harness=hermes&theme=light&surface=phone&locale=bg"))).toEqual({ harness: "hermes", theme: "light", surface: "phone", locale: "bg" });
    expect(readDemoView(new URLSearchParams("harness=x&theme=<b>"))).toEqual({ harness: "openclaw", theme: "dark", surface: "popup", locale: "en" });
    expect(isDemoMessage({ demo: "command", do: "play" })).toBe(true);
    expect(isDemoMessage({ type: "command" })).toBe(false);
  });
});

describe("the chat demo's director, once a scene is done", () => {
  const stage = (steps: DemoScene["steps"], improvise: (s: Director, t: DemoTurn) => Promise<void>) => {
    const box = { harness: "openclaw", onTurn: null } as unknown as DemoBox & { onTurn: (t: DemoTurn) => void };
    const scene: DemoScene = { id: "t", title: "t", note: "a scene for the test", events: [], steps };
    return { box, director: new Director(box, scene, () => {}, improvise) };
  };

  it("answers freely after the last step was played with Step", async () => {
    let answered = false;
    const { box, director } = stage([{ label: "one", run: () => {} }], async (s) => { await s.sleep(1); answered = true; });
    director.setPaused(true);
    const played = director.play();
    director.step();
    await played;
    box.onTurn({} as DemoTurn);
    await vi.waitFor(() => expect(answered).toBe(true), { timeout: 1_000 });
  });

  it("gives the next message to free chat when a step gave up waiting for its turn", async () => {
    const improvise = vi.fn(async () => {});
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    // As `ask()` does: the taker first, then the composer that never opens.
    const { box, director } = stage([{ label: "one", run: (s) => { void s.next(); throw new Error("the composer never opened"); } }], improvise);
    await director.play();
    quiet.mockRestore();
    box.onTurn({} as DemoTurn);
    expect(improvise).toHaveBeenCalledTimes(1);
  });
});
