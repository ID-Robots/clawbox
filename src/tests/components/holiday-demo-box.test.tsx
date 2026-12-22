import { expect, it, vi } from "vitest";
import { installOneBox } from "@/components/holiday-demo/one-box";
import { DemoBox } from "@/lib/chat-demo/backend";

it("gives every request to exactly one pretend box, and none to the network", async () => {
  const network = vi.fn(async () => new Response("the network"));
  window.fetch = network as unknown as typeof fetch;
  window.localStorage.setItem("clawbox:mine", "kept");
  const own = window.localStorage;
  const box = new DemoBox("hermes");
  installOneBox(box, "bg");
  const ask = async (path: string) => (await window.fetch(path)).json() as Promise<Record<string, unknown>>;

  // The chat's box, the desktop's box, and what the two must agree on.
  expect(await ask("/setup-api/chat/tabs")).toEqual({ tabs: [], active: null });
  expect((await ask("/setup-api/files")).files).toBeInstanceOf(Array);
  expect(await ask("/setup-api/harness/active")).toMatchObject({ active: "hermes", edition: "hermes" });
  expect(await ask("/setup-api/preferences")).toMatchObject({ ui_language: "bg", wp_id: "lobster-orbital" });
  expect((await window.fetch("https://example.com/")).status).toBe(503);
  expect(network).not.toHaveBeenCalled();
  expect(box.unanswered).toEqual([]);

  // The visitor's own storage is left alone.
  expect(own.getItem("clawbox:mine")).toBe("kept");
  expect(window.localStorage.getItem("clawbox:mine")).toBeNull();

  // Two chats at once, as a tab in its own window makes: both hear the box.
  const heard: string[] = [];
  const lines = ["a", "b"].map((name) => { const line = new WebSocket("ws://demo.invalid/gateway"); line.onmessage = (e) => { if (String(e.data).includes("hello")) heard.push(name); }; return line; });
  await vi.waitFor(() => expect(lines.every((line) => line.readyState === WebSocket.OPEN)).toBe(true));
  box.event("hello", {});
  lines[0].close();
  box.event("hello", {});
  expect(heard).toEqual(["a", "b", "b"]);
});
