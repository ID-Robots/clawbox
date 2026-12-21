import { describe, expect, it } from "vitest";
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
