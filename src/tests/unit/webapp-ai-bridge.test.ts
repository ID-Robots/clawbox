// @vitest-environment jsdom
/**
 * The web app's door to the box's local AI, host side (TASK-3509,
 * src/lib/webapp-ai-bridge.ts): a framed app asks for its key with
 * `{ clawboxAi: { id } }`, and the host answers ONLY the frame the message
 * came from, with the key of the app that frame belongs to.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { WEBAPP_FRAME_ID_ATTR } from "@/lib/webapp-kv-bridge";
import { attachWebappAiBridge } from "@/lib/webapp-ai-bridge";

type FetchCall = { url: string; method: string; body: unknown };

function stubIssue(status = 200, answer: (app: string) => Record<string, unknown> = (app) => ({ key: `clawbox-app-key-of-${app}`, baseUrl: "/setup-api/local-ai/apps/v1" })) {
  const calls: FetchCall[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: unknown, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ url: String(input), method: init?.method ?? "GET", body });
      return { ok: status >= 200 && status < 300, status, json: async () => answer(body?.app) };
    }),
  );
  return calls;
}

function mountFrame(appId: string) {
  const iframe = document.createElement("iframe");
  iframe.setAttribute(WEBAPP_FRAME_ID_ATTR, appId);
  document.body.appendChild(iframe);
  const guest = iframe.contentWindow!;
  const replies: unknown[] = [];
  vi.spyOn(guest, "postMessage").mockImplementation(((msg: unknown) => { replies.push(msg); }) as typeof guest.postMessage);
  return { guest, replies };
}

function post(source: Window, req: Record<string, unknown>) {
  window.dispatchEvent(new MessageEvent("message", { data: { clawboxAi: req }, source }));
}

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

describe("attachWebappAiBridge", () => {
  it("answers only the frame that asked, with its own app's key, whatever the message claims", async () => {
    const calls = stubIssue();
    const notes = mountFrame("notes");
    const todo = mountFrame("todo-list");
    const detach = attachWebappAiBridge();
    try {
      post(notes.guest, { id: "a1", app: "todo-list" });
      await vi.waitFor(() => expect(notes.replies).toHaveLength(1));
      expect(notes.replies[0]).toEqual({
        clawboxAiResult: { id: "a1", ok: true, key: "clawbox-app-key-of-notes", baseUrl: `${window.location.origin}/setup-api/local-ai/apps/v1` },
      });
      expect(calls).toEqual([{ url: "/setup-api/local-ai/app-keys/issue", method: "POST", body: { app: "notes" } }]);
      // The other frame heard nothing.
      expect(todo.replies).toHaveLength(0);
    } finally {
      detach();
    }
  });

  it("ignores a message from a window that is not a webapp frame", async () => {
    const calls = stubIssue();
    const { replies } = mountFrame("notes");
    const detach = attachWebappAiBridge();
    try {
      post(window, { id: "a1" });
      await new Promise((r) => setTimeout(r, 20));
      expect(replies).toHaveLength(0);
      expect(calls).toHaveLength(0);
    } finally {
      detach();
    }
  });

  it("says why when the owner revoked the app's key", async () => {
    stubIssue(409, () => ({ error: "revoked", code: "revoked" }));
    const { guest, replies } = mountFrame("notes");
    const detach = attachWebappAiBridge();
    try {
      post(guest, { id: "a1" });
      await vi.waitFor(() => expect(replies).toHaveLength(1));
      expect(replies[0]).toEqual({ clawboxAiResult: { id: "a1", ok: false, error: "revoked" } });
    } finally {
      detach();
    }
  });

  it("stops answering once detached", async () => {
    const calls = stubIssue();
    const { guest, replies } = mountFrame("notes");
    attachWebappAiBridge()();
    post(guest, { id: "a1" });
    await new Promise((r) => setTimeout(r, 20));
    expect(replies).toHaveLength(0);
    expect(calls).toHaveLength(0);
  });
});
