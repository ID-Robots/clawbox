import { describe, expect, it } from "vitest";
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

  it("knows where a scene can be shown", () => {
    expect(sceneFits(sceneById("approval"), { harness: "openclaw", surface: "popup" })).toBe(true);
    expect(sceneFits(sceneById("approval"), { harness: "hermes", surface: "popup" })).toBe(false);
    expect(sceneFits(sceneById("approval"), { harness: "openclaw", surface: "page" })).toBe(false);
    expect(sceneById("no such scene").id).toBe("empty");
  });
});
