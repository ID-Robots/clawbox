import { beforeEach, describe, expect, it, vi } from "vitest";

// /setup-api/activity (TASK-3702) — the Live activity window's read and its
// one stop of its own. OWNER ONLY on both methods: the list names every
// conversation with a turn in flight, and the agent's MCP bearer reaches every
// /setup-api route through the middleware. The POST is the gateway's
// `chat.abort`, the RPC the chat's own Stop sends, and nothing else.

const h = vi.hoisted(() => ({
  owner: true,
  read: vi.fn(),
  call: vi.fn(),
}));

vi.mock("@/lib/owner-session", () => ({ hasOwnerSession: vi.fn(async () => h.owner) }));
vi.mock("@/lib/chat-scope-server", () => ({ chatPrincipalOf: vi.fn(async () => ({ username: "owner", isOwner: true })) }));
vi.mock("@/lib/live-activity-server", () => ({ readLiveActivity: h.read }));
vi.mock("@/lib/openclaw-gateway-ws", () => {
  class GatewayWsUnavailableError extends Error {}
  class GatewayRpcError extends Error {
    code: string;
    constructor(message: string, code: string) {
      super(message);
      this.code = code;
    }
  }
  return { GatewayWsUnavailableError, GatewayRpcError, gatewayWsCall: h.call };
});

const URL_ = "http://clawbox.local/setup-api/activity";
const post = (body: unknown, headers: Record<string, string> = {}) =>
  new Request(URL_, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

let route: typeof import("@/app/setup-api/activity/route");

beforeEach(async () => {
  h.owner = true;
  h.read.mockReset().mockResolvedValue({ runtime: "openclaw", rows: [], sources: { gateway: "ok" } });
  h.call.mockReset().mockResolvedValue({ ok: true, aborted: true });
  vi.resetModules();
  route = await import("@/app/setup-api/activity/route");
});

describe("GET /setup-api/activity", () => {
  it("answers 403 without the owner's session, and reads nothing", async () => {
    h.owner = false;
    const res = await route.GET(new Request(URL_));
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe("owner_only");
    expect(h.read).not.toHaveBeenCalled();
  });

  it("answers the owner with the rows and the sources, never cached", async () => {
    h.read.mockResolvedValue({ runtime: "hermes", rows: [{ id: "hermes:desktop" }], sources: { hermes: "ok" } });
    const res = await route.GET(new Request(URL_));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ runtime: "hermes", rows: [{ id: "hermes:desktop" }], sources: { hermes: "ok" } });
    expect(h.read).toHaveBeenCalledWith({ username: "owner", isOwner: true });
  });

  it("never answers 500, even when the read itself throws", async () => {
    h.read.mockRejectedValue(new Error("boom"));
    const res = await route.GET(new Request(URL_));
    expect(res.status).toBe(200);
    expect((await res.json()).rows).toEqual([]);
  });
});

describe("POST /setup-api/activity", () => {
  it("answers 403 without the owner's session, and stops nothing", async () => {
    h.owner = false;
    const res = await route.POST(post({ sessionKey: "agent:main:main" }));
    expect(res.status).toBe(403);
    expect(h.call).not.toHaveBeenCalled();
  });

  it("answers 403 to a cross-origin request, even the owner's", async () => {
    const res = await route.POST(post({ sessionKey: "agent:main:main" }, { origin: "https://elsewhere.example" }));
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe("cross_origin");
    expect(h.call).not.toHaveBeenCalled();
  });

  it("stops the turn with the gateway's chat.abort for that key, and nothing else", async () => {
    const res = await route.POST(post({ sessionKey: "agent:main:main" }, { origin: "http://clawbox.local" }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(h.call).toHaveBeenCalledTimes(1);
    expect(h.call).toHaveBeenCalledWith("chat.abort", { sessionKey: "agent:main:main" });
  });

  it("stops a delegated child's run the same way", async () => {
    const res = await route.POST(post({ sessionKey: "agent:main:subagent:5f0c" }));
    expect(res.status).toBe(200);
    expect(h.call).toHaveBeenCalledWith("chat.abort", { sessionKey: "agent:main:subagent:5f0c" });
  });

  it("refuses a scheduled job's run, another person's conversation and a missing key, without calling the gateway", async () => {
    expect((await route.POST(post({ sessionKey: "agent:main:cron:nightly:run:8821" }))).status).toBe(409);
    expect((await route.POST(post({ sessionKey: "global" }))).status).toBe(409);
    const theirs = await route.POST(post({ sessionKey: "agent:main:clawbox-user-ivan" }));
    expect(theirs.status).toBe(403);
    expect((await theirs.json()).code).toBe("not_your_chat");
    expect((await route.POST(post({}))).status).toBe(400);
    expect((await route.POST(new Request(URL_, { method: "POST", body: "{" }))).status).toBe(400);
    expect(h.call).not.toHaveBeenCalled();
  });

  it("says so when the gateway is not there to ask", async () => {
    const { GatewayWsUnavailableError } = await import("@/lib/openclaw-gateway-ws");
    h.call.mockRejectedValue(new GatewayWsUnavailableError("connect refused"));
    const res = await route.POST(post({ sessionKey: "agent:main:main" }));
    expect(res.status).toBe(503);
    expect((await res.json()).code).toBe("gateway_unavailable");
  });
});
