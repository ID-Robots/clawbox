import { afterEach, describe, expect, it, vi } from "vitest";
import { act, render, screen } from "@/tests/helpers/test-utils";
import Try from "@/components/memory-shard/Try";

// In a file of its own: who is signed in is asked once per page load and kept.
afterEach(() => { vi.unstubAllGlobals(); });

describe("Memory Shard, for a second user of the box", () => {
  it("does not offer to look through the owner's documents, before or after it is known who asks", async () => {
    let sayWho = () => {};
    const known = new Promise<void>((done) => { sayWho = done; });
    const asked: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: unknown) => {
      const url = String(input);
      asked.push(url);
      if (url.includes("/users/me")) {
        await known;
        return { ok: true, status: 200, json: async () => ({ username: "second", isOwner: false, multiUser: true }) };
      }
      return { ok: false, status: 400, json: async () => ({ code: "no_query" }) };
    }));
    const settle = () => act(async () => { await new Promise((done) => setTimeout(done, 20)); });
    render(<Try on />);
    await settle();
    expect(asked.some((url) => url.includes("/memory/search"))).toBe(true);
    expect(screen.queryByTestId("memory-shard-try")).toBeNull();
    sayWho();
    await settle();
    expect(screen.queryByTestId("memory-shard-try")).toBeNull();
  });
});
