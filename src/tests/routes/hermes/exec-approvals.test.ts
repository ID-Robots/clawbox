import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// TASK-3701: the route ClawBox's Hermes plugin (exec_approvals.py) reports a
// Hermes process's pending approvals to. Only the MCP bearer the plugin
// already uses may call it; a browser session may not.

vi.mock("@/lib/harness", () => ({ getActiveHarness: vi.fn(async () => "hermes") }));

const MCP_TOKEN = "mcp-bearer-token-for-the-hooks-0123456789";
const ORIGIN = "c".repeat(32);

let POST: typeof import("@/app/setup-api/hermes/exec-approvals/route").POST;
let mirror: typeof import("@/lib/hermes-approvals");
let savedToken: string | undefined;

function post(body: unknown, headers: Record<string, string> = { authorization: `Bearer ${MCP_TOKEN}` }) {
  return POST(
    new Request("http://localhost/setup-api/hermes/exec-approvals", {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
  );
}

const report = {
  origin: ORIGIN,
  rows: [{ id: "r1", platform: "telegram", profile: "default", command: "rm -rf /tmp/build", description: "delete in root path", createdAt: Date.now(), expiresAt: null }],
  results: [],
};

beforeEach(async () => {
  savedToken = process.env.CLAWBOX_MCP_TOKEN;
  process.env.CLAWBOX_MCP_TOKEN = MCP_TOKEN;
  vi.resetModules();
  ({ POST } = await import("@/app/setup-api/hermes/exec-approvals/route"));
  mirror = await import("@/lib/hermes-approvals");
  mirror.resetHermesApprovalMirrorForTests();
});

afterEach(() => {
  if (savedToken === undefined) delete process.env.CLAWBOX_MCP_TOKEN;
  else process.env.CLAWBOX_MCP_TOKEN = savedToken;
});

describe("POST /setup-api/hermes/exec-approvals", () => {
  it("refuses a caller without the bearer, an owner's cookie included, and records nothing", async () => {
    expect((await post(report, {})).status).toBe(403);
    expect((await post(report, { cookie: "clawbox_session=owner" })).status).toBe(403);
    expect((await post(report, { authorization: "Bearer not-the-token-0123456789" })).status).toBe(403);
    expect(await mirror.listHermesExecApprovals()).toEqual([]);
  });

  it("takes the plugin's report and answers with the owner's answers waiting for that process", async () => {
    const res = await post(report);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ answers: [] });
    expect((await mirror.listHermesExecApprovals()).map((r) => r.id)).toEqual(["r1"]);

    const answer = mirror.answerHermesExecApproval("r1", "approve");
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(await (await post(report)).json()).toEqual({ answers: [{ id: "r1", choice: "once" }] });
    expect((await post({ origin: ORIGIN, rows: [], results: [{ id: "r1", resolved: true }] })).status).toBe(200);
    expect(await answer).toEqual({ ok: true, already: false });
    expect(await mirror.listHermesExecApprovals()).toEqual([]);
  });

  it("answers 400 to a body that is not a report", async () => {
    expect((await post("{not json")).status).toBe(400);
    expect((await post({ origin: "x", rows: [] })).status).toBe(400);
  });
});
