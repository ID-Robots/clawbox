/**
 * POST /setup-api/coding-agent/claude-install — the owner's Retry after the box
 * failed to install a missing `claude` again by itself (TASK-3412). Owner and
 * same origin only: the agent's bearer may read the status (which starts an
 * attempt when one is due) but may not skip the wait between attempts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSessionCookie } from "@/lib/auth";
import { saveEnv } from "@/tests/helpers/env";

vi.mock("@/lib/config-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/config-store")>()),
  get: vi.fn(async () => undefined),
}));

const retryClaudeInstall = vi.hoisted(() => vi.fn());
const getStatus = vi.hoisted(() => vi.fn());
vi.mock("@/lib/coding-agent", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/coding-agent")>()),
  retryClaudeInstall,
  getCodingAgentStatus: getStatus,
}));

const SESSION_SECRET = "a".repeat(64);
const STATUS = {
  enabled: true,
  ready: false,
  readiness: { ready: false, claudeInstalled: false, claudeRepair: { state: "installing" }, problems: ["Installing the coding tool (Claude Code) on this ClawBox, about a minute."] },
};

let POST: (req: Request) => Promise<Response>;
let restore: () => void;

function request(init: { cookie?: string; bearer?: string; origin?: string } = {}): Request {
  const headers: Record<string, string> = { host: "localhost" };
  if (init.cookie) headers.cookie = init.cookie;
  if (init.bearer) headers.authorization = `Bearer ${init.bearer}`;
  if (init.origin) headers.origin = init.origin;
  return new Request("http://localhost/setup-api/coding-agent/claude-install", { method: "POST", headers });
}

const owner = () => `clawbox_session=${createSessionCookie(3600, SESSION_SECRET, 0)}`;

beforeEach(async () => {
  restore = saveEnv("SESSION_SECRET");
  vi.resetModules();
  vi.clearAllMocks();
  process.env.SESSION_SECRET = SESSION_SECRET;
  retryClaudeInstall.mockResolvedValue(undefined);
  getStatus.mockResolvedValue(STATUS);
  POST = (await import("@/app/setup-api/coding-agent/claude-install/route")).POST;
});

afterEach(() => restore());

describe("the owner's Retry", () => {
  it("starts an attempt and answers the re-read status", async () => {
    const res = await POST(request({ cookie: owner() }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(STATUS);
    expect(retryClaudeInstall).toHaveBeenCalledTimes(1);
  });

  it("is not the agent's: the MCP bearer is refused, as is no credential at all", async () => {
    for (const req of [request({ bearer: "any-valid-looking-token-value" }), request()]) {
      const res = await POST(req);
      expect(res.status).toBe(403);
      expect((await res.json()).kind).toBe("owner_only");
    }
    expect(retryClaudeInstall).not.toHaveBeenCalled();
  });

  it("refuses another site's page, even with the owner's cookie", async () => {
    const res = await POST(request({ cookie: owner(), origin: "https://elsewhere.example" }));
    expect(res.status).toBe(403);
    expect(retryClaudeInstall).not.toHaveBeenCalled();
  });
});
