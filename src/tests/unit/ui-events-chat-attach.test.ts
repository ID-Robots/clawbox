// @vitest-environment jsdom
/**
 * `dispatchChatAttachment` (src/lib/ui-events.ts, TASK-2881): "open the chat
 * with this file attached — UNSENT".
 *
 * Clawdle's Ask in chat ends here: the canvas's PNG is already staged on the
 * box, and what travels is its name and path (and the bytes, for the strip's
 * thumbnail). Pinned: the event carries exactly that, a file with no path is
 * not handed over at all, a missing name falls back to the path's last part,
 * and it is a DIFFERENT event from CHAT_MESSAGE_EVENT (the one that SENDS)
 * and from OPEN_CHAT_EVENT (a draft) — attaching never sends a turn.
 */
import { describe, expect, it } from "vitest";
import {
  CHAT_ATTACH_EVENT,
  CHAT_MESSAGE_EVENT,
  OPEN_CHAT_EVENT,
  dispatchChatAttachment,
  type ChatAttachDetail,
} from "@/lib/ui-events";

describe("dispatchChatAttachment", () => {
  it("dispatches CHAT_ATTACH_EVENT with the staged file, and never a send or a draft", () => {
    const attached: ChatAttachDetail[] = [];
    const others: unknown[] = [];
    const onAttach = (e: Event) => attached.push((e as CustomEvent<ChatAttachDetail>).detail);
    const onOther = (e: Event) => others.push((e as CustomEvent).detail);
    window.addEventListener(CHAT_ATTACH_EVENT, onAttach);
    window.addEventListener(CHAT_MESSAGE_EVENT, onOther);
    window.addEventListener(OPEN_CHAT_EVENT, onOther);
    try {
      const preview = new Blob([new Uint8Array([137, 80, 78, 71])], { type: "image/png" });
      dispatchChatAttachment({ name: "clawdle-canvas.png", path: "/home/clawbox/.openclaw/media/chat/clawdle-canvas.png", type: "image/png", preview });
      dispatchChatAttachment({ name: "", path: " /home/clawbox/.openclaw/media/chat/sketch.png ", type: "" });
      dispatchChatAttachment({ name: "nothing.png", path: "  ", type: "image/png" });
      expect(attached).toEqual([
        { name: "clawdle-canvas.png", path: "/home/clawbox/.openclaw/media/chat/clawdle-canvas.png", type: "image/png", preview },
        { name: "sketch.png", path: "/home/clawbox/.openclaw/media/chat/sketch.png", type: "application/octet-stream" },
      ]);
      expect(others).toEqual([]);
      expect(CHAT_ATTACH_EVENT).toBe("clawbox:chat-attach");
      expect(new Set([CHAT_ATTACH_EVENT, CHAT_MESSAGE_EVENT, OPEN_CHAT_EVENT]).size).toBe(3);
    } finally {
      window.removeEventListener(CHAT_ATTACH_EVENT, onAttach);
      window.removeEventListener(CHAT_MESSAGE_EVENT, onOther);
      window.removeEventListener(OPEN_CHAT_EVENT, onOther);
    }
  });
});
