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
