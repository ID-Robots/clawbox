/**
 * Who may ask the per-agent spend routes (TASK-3706/3707):
 *   - spend-caps/gate: the box's MCP bearer (the runtimes' spend-cap plugins)
 *     or an owner session; answers only what the hook needs.
 *   - spend-caps: owner only, and a PUT only from the box's own pages.
 *   - spend: owner only.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextResponse } from "next/server";

const { session, sameOrigin, requireSession, checkSpendGate, saveAgentCaps, capsWithState, readAgentSpend } = vi.hoisted(() => {
  const session = { denied: null as Response | null };
  return {
    session,
    sameOrigin: { value: true },
    requireSession: vi.fn<(req: Request, opts?: { ownerOnly?: boolean }) => Promise<Response | null>>(async () => session.denied),
    checkSpendGate: vi.fn(),
    saveAgentCaps: vi.fn(),
    capsWithState: vi.fn(async () => ({ runtime: "openclaw", caps: {}, checks: {} })),
    readAgentSpend: vi.fn(async () => ({ runtime: "openclaw", agents: [] })),
  };
});
vi.mock("@/lib/route-auth", () => ({ requireSession }));
vi.mock("@/lib/mcp-token", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/mcp-token")>();
  return { ...real, verifyMcpBearer: (header: string | null) => header === "Bearer box-token" };
});
vi.mock("@/lib/same-origin", () => ({ isSameOriginRequest: () => sameOrigin.value }));

vi.mock("@/lib/agent-spend-caps-server", () => ({ checkSpendGate, saveAgentCaps, capsWithState }));
vi.mock("@/lib/agent-spend-server", () => ({ readAgentSpend }));

import { POST as gate } from "@/app/setup-api/ai-models/spend-caps/gate/route";
import { GET as getCaps, PUT as putCaps } from "@/app/setup-api/ai-models/spend-caps/route";
import { GET as getSpend } from "@/app/setup-api/ai-models/spend/route";

const forbidden = () => NextResponse.json({ error: "Owner only." }, { status: 403 });
const unauthorized = () => NextResponse.json({ error: "Sign in." }, { status: 401 });

const gateCall = (authorization?: string, extra: Record<string, unknown> = {}) =>
  gate(new Request("http://box/setup-api/ai-models/spend-caps/gate", {
    method: "POST",
    headers: authorization ? { authorization } : {},
    body: JSON.stringify({ agentId: "main", provider: "anthropic", model: "claude-haiku-5-5", ...extra }),
  }));

beforeEach(() => {
  vi.clearAllMocks();
  session.denied = null;
  sameOrigin.value = true;
  checkSpendGate.mockResolvedValue({ allowed: true, capped: true, kind: "own-key", checks: [] });
});

describe("the real MCP bearer check", () => {
  it("never accepts a missing or empty header, so the session check runs for them", async () => {
    const { verifyMcpBearer } = await vi.importActual<typeof import("@/lib/mcp-token")>("@/lib/mcp-token");
    expect(verifyMcpBearer(null)).toBe(false);
    expect(verifyMcpBearer("")).toBe(false);
    expect(verifyMcpBearer("Bearer ")).toBe(false);
  });
});

describe("POST spend-caps/gate", () => {
  it("answers the box's bearer without asking for a session, and only whether the call may go", async () => {
    const res = await gateCall("Bearer box-token");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ allowed: true });
    expect(requireSession).not.toHaveBeenCalled();
  });

  it("answers a refusal with its sentence only", async () => {
    checkSpendGate.mockResolvedValue({ allowed: false, reason: "Cap reached.", capped: true, kind: "own-key", checks: [{ field: "dailyUsd" }] });
    expect(await (await gateCall("Bearer box-token")).json()).toEqual({ allowed: false, reason: "Cap reached." });
  });

  it("decides for the runtime the asking plugin names, and for the active one when it names none", async () => {
    expect((await gateCall("Bearer box-token", { runtime: "openclaw" })).status).toBe(200);
    expect(checkSpendGate).toHaveBeenLastCalledWith(expect.objectContaining({ agentId: "main", runtime: "openclaw" }));
    expect((await gateCall("Bearer box-token", { runtime: "hermes" })).status).toBe(200);
    expect(checkSpendGate).toHaveBeenLastCalledWith(expect.objectContaining({ runtime: "hermes" }));
    await gateCall("Bearer box-token");
    expect(checkSpendGate).toHaveBeenLastCalledWith(expect.objectContaining({ runtime: undefined }));
    const bad = await gateCall("Bearer box-token", { runtime: "other" });
    expect(bad.status).toBe(400);
    expect(checkSpendGate).toHaveBeenCalledTimes(3);
  });

  it("refuses a malformed provider, model or endpoint instead of answering for an unknown provider", async () => {
    for (const extra of [{ provider: 42 }, { provider: undefined }, { model: ["m"] }, { baseUrl: {} }, { baseUrl: "x".repeat(2049) }]) {
      expect((await gateCall("Bearer box-token", extra)).status).toBe(400);
    }
    expect(checkSpendGate).not.toHaveBeenCalled();
    // model and baseUrl stay optional.
    expect((await gateCall("Bearer box-token", { model: undefined, baseUrl: null })).status).toBe(200);
    expect(checkSpendGate).toHaveBeenLastCalledWith({ agentId: "main", runtime: undefined, provider: "anthropic", model: undefined, baseUrl: undefined });
  });

  it("falls back to an owner session for no or a wrong bearer, and refuses without one", async () => {
    session.denied = unauthorized();
    expect((await gateCall()).status).toBe(401);
    session.denied = forbidden();
    expect((await gateCall("Bearer wrong")).status).toBe(403);
    expect(requireSession).toHaveBeenCalledTimes(2);
    expect(requireSession).toHaveBeenCalledWith(expect.any(Request), { ownerOnly: true });
    expect(checkSpendGate).not.toHaveBeenCalled();
  });
});

describe("spend-caps and spend", () => {
  const capsBody = JSON.stringify({ agentId: "main", caps: { dailyUsd: 1, monthlyUsd: null, dailyCredits: null, monthlyCredits: null } });

  it("refuse a session that is not the owner's", async () => {
    session.denied = forbidden();
    expect((await getCaps(new Request("http://box/setup-api/ai-models/spend-caps"))).status).toBe(403);
    expect((await putCaps(new Request("http://box/setup-api/ai-models/spend-caps", { method: "PUT", body: capsBody }))).status).toBe(403);
    expect((await getSpend(new Request("http://box/setup-api/ai-models/spend"))).status).toBe(403);
    expect(requireSession.mock.calls.every(([, opts]) => opts?.ownerOnly === true)).toBe(true);
    expect(capsWithState).not.toHaveBeenCalled();
    expect(saveAgentCaps).not.toHaveBeenCalled();
    expect(readAgentSpend).not.toHaveBeenCalled();
  });

  it("refuse a cross-origin save, even from the owner", async () => {
    sameOrigin.value = false;
    const res = await putCaps(new Request("http://box/setup-api/ai-models/spend-caps", { method: "PUT", body: capsBody }));
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: "cross_origin" });
    expect(saveAgentCaps).not.toHaveBeenCalled();
  });
});
