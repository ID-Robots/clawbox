import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderHook, waitFor } from "@/tests/helpers/test-utils";
import { useDesktopLine } from "@/hooks/useDesktopLine";
import { holdCallLine } from "@/lib/call/hold-line";
import { HermesAdapter } from "@/lib/harness/hermes-adapter";
import { OpenClawGatewayAdapter } from "@/lib/harness/openclaw-gateway-adapter";
import type { HarnessCapabilities } from "@/lib/harness/transport";

/**
 * TASK-4107: the page's word on which desktop a chat or a call is on, by which
 * the box moves that one (src/tests/routes/desktop/act.test.ts has its half).
 */

/** What this page sent, in order: a turn, or a request at the box. */
let sent: { to: string; body?: Record<string, unknown> }[];
beforeEach(() => {
  sent = [];
  vi.stubGlobal("fetch", vi.fn((input: unknown, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined;
    sent.push({ to: String(input), body });
    // The desktop's own line and the call's stay open.
    return body?.spoke || body?.message !== undefined ? Promise.resolve(Response.json({ reply: "Done." })) : new Promise(() => {});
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

describe("where a chat or a call goes on", () => {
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

  it("a call says so with every request it holds", async () => {
    const page = renderHook(() => useDesktopLine({ on: true, describe: () => ({ name: "a laptop", phone: false }), run: vi.fn() }));
    await waitFor(() => expect(sent).toHaveLength(1));
    const { desk } = sent[0].body as { desk: string };
    holdCallLine({ callId: "call-laptop-1", sessionKey: "agent:main:main" }, () => true)();
    expect(new URL(sent[1].to, "http://box.test").searchParams.get("desk")).toBe(desk);
    page.unmount();
  });
});
