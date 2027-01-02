import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderHook, waitFor } from "@/tests/helpers/test-utils";
import { useDesktopLine } from "@/hooks/useDesktopLine";
import { HermesAdapter } from "@/lib/harness/hermes-adapter";
import { OpenClawGatewayAdapter } from "@/lib/harness/openclaw-gateway-adapter";
import type { HarnessCapabilities } from "@/lib/harness/transport";

/**
 * TASK-4107: the page's word 
 */

/** What this page sent, in order: a turn, or a request at the box. */
let sent: { to: string; body?: Record<string, unknown> }[];
beforeEach(() => {
  sent = [];
  vi.stubGlobal("fetch", vi.fn((input: unknown, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined;
    sent.push({ to: String(input), body });
    // A Stop waits for the box to say that it stopped (TASK-4293).
    if (init?.method === "DELETE") return Promise.resolve(Response.json({ stopped: 0 }));
    // The desktop's own line stays open.
    return body?.spoke || body?.message !== undefined ? Promise.resolve(Response.json({ reply: "Done." })) : new Promise((_, reject) => { init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))); });
  }));
});
afterEach(() => { vi.unstubAllGlobals(); });

const openclaw = () => new OpenClawGatewayAdapter({} as HarnessCapabilities, {
  request: async (method: string, params: { sessionKey?: string }) => { sent.push({ to: method, body: params }); return {}; },
  sessionKey: () => "agent:main:main",
} as unknown as ConstructorParameters<typeof OpenClawGatewayAdapter>[1]);
const hermes = () => new HermesAdapter({} as HarnessCapabilities, () => ({ sessionKey: "desktop", devicePairing: {}, modelsReady: true }) as unknown as ReturnType<ConstructorParameters<typeof HermesAdapter>[1]>);
const turn = { text: "Open the Map", attachments: [], idempotencyKey: "turn-0001" };
const spoke = () => sent.filter((one) => one.body?.spoke).map(({ to, body }) => ({ to, ...body }));

describe("where a chat goes on", () => {
  it.each([["OpenClaw", openclaw, "agent:main:main", "chat.send"], ["Hermes", hermes, "desktop", "/setup-api/hermes/chat"]] as const)("on %s, a turn says which desktop it is sent from, before it goes out", async (_, adapter, conversation, chat) => {
    const page = renderHook(() => useDesktopLine({ on: true, describe: () => ({ name: "a laptop", phone: false }), run: vi.fn() }));
    await waitFor(() => expect(sent).toHaveLength(1));
    const { desk } = sent[0].body as { desk: string };
    await adapter().sendTurn(turn);
    expect(spoke()).toEqual([{ to: "/setup-api/desktop/line", desk, spoke: conversation }]);
    expect(sent.findIndex((one) => one.body?.spoke)).toBeLessThan(sent.findIndex((one) => one.to === chat));
    page.unmount();
    // The chat on a page of its own: no desktop is meant by it.
    sent = [];
    await adapter().sendTurn(turn);
    expect(spoke()).toEqual([{ to: "/setup-api/desktop/line", desk: null, spoke: conversation }]);
  });

  describe.each([["OpenClaw", openclaw, "agent:main:main", "chat.send"], ["Hermes", hermes, "desktop", "/setup-api/hermes/chat"]] as const)("on %s, the wait for the box to have heard it", (_, adapter, conversation, chat) => {
    /** Each word on its way, by its place: `heard(0)` the box has answered the first. */
    let words: ((failed?: boolean) => void)[];
    const turns = () => sent.filter((one) => one.to === chat).map((one) => one.body?.message);
    const say = (text: string) => ({ ...turn, text, idempotencyKey: `turn-${text}` });
    const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
    beforeEach(async () => {
      words = [];
      const others = fetch;
      vi.stubGlobal("fetch", (input: unknown, init?: RequestInit) => (String(init?.body).includes('"spoke"')
        ? new Promise((resolve, reject) => { words.push((failed) => (failed ? reject(new Error("offline")) : resolve(Response.json({})))); })
        : others(input as string, init)));
      vi.useFakeTimers();
    });
    afterEach(() => { vi.useRealTimers(); });

    it("sends two messages in the order they were written, whichever word is heard first", async () => {
      const page = adapter();
      const both = [page.sendTurn(say("one")), page.sendTurn(say("two"))];
      words[1]();
      await pass(10);
      expect(turns()).toEqual([]);
      words[0]();
      await Promise.all(both);
      expect(turns()).toEqual(["one", "two"]);
    });

    it("sends without it when it failed, and after a second when nothing is heard", async () => {
      const page = adapter();
      const failed = page.sendTurn(say("one"));
      words[0](true);
      await failed;
      const hung = page.sendTurn(say("two"));
      await pass(999);
      expect(turns()).toEqual(["one"]);
      await pass(1);
      await hung;
      expect(turns()).toEqual(["one", "two"]);
    });

    it("sends nothing after a Stop, a signal's or the button's", async () => {
      const page = adapter();
      const signal = new AbortController();
      const stopped = [page.sendTurn({ ...say("one"), signal: signal.signal }), page.sendTurn(say("two"))].map((one) => expect(one).rejects.toMatchObject({ code: "aborted" }));
      signal.abort();
      await page.abortTurn();
      for (const heard of words) heard();
      await Promise.all(stopped);
      expect(turns()).toEqual([]);
      // The button drops every one that waits.
      const both = [say("three"), say("four")].map((one) => expect(page.sendTurn(one)).rejects.toMatchObject({ code: "aborted" }));
      await page.abortTurn();
      for (const heard of words) heard();
      await Promise.all(both);
      expect(turns()).toEqual([]);
      // The next one goes out.
      const next = page.sendTurn(say("five"));
      words[4]();
      await next;
      expect(turns()).toEqual(["five"]);
    });

    it("does not put it in the new chat, or in one that is closed, meanwhile", async () => {
      const page = adapter();
      for (const clear of [() => page.resetSession(), () => page.deleteSession(conversation, { running: true })]) {
        const dropped = expect(page.sendTurn(say("one"))).rejects.toMatchObject({ code: "aborted" });
        await pass(0);
        void clear();
        words.at(-1)?.();
        await dropped;
      }
      expect(turns()).toEqual([]);
    });
  });

  it("a page loaded again is the same desktop, so a turn sent before still finds it; one opened beside it is not", async () => {
    let load = "navigate";
    vi.spyOn(performance, "getEntriesByType").mockImplementation(() => [{ type: load }] as unknown as PerformanceEntryList);
    const opened = async () => {
      sent = [];
      const page = renderHook(() => useDesktopLine({ on: true, describe: () => ({ name: "a laptop", phone: false }), run: vi.fn() }));
      await waitFor(() => expect(sent).toHaveLength(1));
      return { ...page, desk: (sent[0].body as { desk: string }).desk };
    };
    const first = await opened();
    // Its tab duplicated: what the page keeps there is copied, and the browser may call it a reload.
    load = "reload";
    const beside = await opened();
    expect(beside.desk).not.toBe(first.desk);
    beside.unmount();
    window.dispatchEvent(new Event("pagehide"));
    first.unmount();
    const again = await opened();
    expect(again.desk).toBe(first.desk);
    // Left for another page, the sign-in say: whoever comes next is a new one.
    window.dispatchEvent(new Event("pagehide"));
    again.unmount();
    load = "navigate";
    const next = await opened();
    expect(next.desk).not.toBe(first.desk);
    next.unmount();
    vi.restoreAllMocks();
  });

  it("a page that is closed says so as its last word, and is there again when the browser brings it back", async () => {
    const page = renderHook(() => useDesktopLine({ on: true, describe: () => ({ name: "a laptop", phone: false }), run: vi.fn() }));
    await waitFor(() => expect(sent).toHaveLength(1));
    const { desk } = sent[0].body as { desk: string };
    window.dispatchEvent(new Event("pagehide"));
    document.dispatchEvent(new Event("visibilitychange"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(sent.slice(1).map((one) => one.body)).toEqual([{ desk, gone: true }]);
    window.dispatchEvent(new Event("pageshow"));
    await waitFor(() => expect(sent).toHaveLength(3));
    expect(sent[2].body).toMatchObject({ desk, hidden: false });
    page.unmount();
  });
});
