import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { saveEnv } from "@/tests/helpers/env";
import { installSessionFixture, type SessionFixture } from "@/tests/helpers/session";

// /setup-api/settings/contact-tools (TASK-4226): what contacts in the chat apps
// may use. The owner alone, from this ClawBox's own pages; the notice after an
// update is shown once, when a desktop is open. The runtime's own part is in
// contact-tools-openclaw.test.ts and contact-tools-hermes.test.ts.

const MCP_TOKEN = "mcp-bearer-token-for-the-agent-0123456789";
const openclaw = vi.hoisted(() => ({
  readOpenclawContactTools: vi.fn(),
  setOpenclawContactTools: vi.fn(async () => true),
  limitOpenclawContacts: vi.fn(async () => {}),
}));
vi.mock("@/lib/openclaw-config", () => openclaw);
vi.mock("@/lib/harness", () => ({ getActiveHarness: async () => "openclaw" }));
vi.mock("@/lib/hermes-contact-tools", () => ({}));
vi.mock("@/lib/owner-telegram", () => ({ readApprovedTelegramNames: async () => ({ "1002": "Иван Иванов" }) }));

let session: SessionFixture;
let restore: () => void;
let route: typeof import("@/app/setup-api/settings/contact-tools/route");
let as: Record<"owner" | "other" | "assistant" | "nobody", Record<string, string>>;

const req = (who: Record<string, string>, body?: unknown) => new Request("http://localhost/setup-api/settings/contact-tools", {
  headers: { host: "localhost", ...who, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
  ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
});
const ALLOW = { channel: "telegram", id: "1002", allowed: true };

beforeAll(async () => {
  restore = saveEnv("CLAWBOX_MCP_TOKEN", "CLAWBOX_TEST_MODE");
  delete process.env.CLAWBOX_TEST_MODE;
  process.env.CLAWBOX_MCP_TOKEN = MCP_TOKEN;
  session = installSessionFixture();
  route = await import("@/app/setup-api/settings/contact-tools/route");
  const { createSessionCookie } = await import("@/lib/auth");
  const secret = fs.readFileSync(path.join(session.root, "data", ".session-secret"), "utf8");
  const config = path.join(session.root, "data", "config.json");
  const other = { username: "alice", sv: "a1b2c3d4e5f60718", createdAt: "2026-12-01T10:00:00.000Z" };
  fs.writeFileSync(config, JSON.stringify({ ...JSON.parse(fs.readFileSync(config, "utf8")), clawbox_users: [other] }));
  as = {
    owner: { cookie: session.cookie, origin: "http://localhost" },
    other: { cookie: `clawbox_session=${createSessionCookie(3600, secret, 0, { u: other.username, sv: other.sv })}`, origin: "http://localhost" },
    assistant: { authorization: `Bearer ${MCP_TOKEN}` },
    nobody: {},
  };
});
afterAll(() => { session.cleanup(); restore(); });
beforeEach(() => {
  vi.clearAllMocks();
  openclaw.readOpenclawContactTools.mockResolvedValue([{ channel: "telegram", id: "1001", tools: "owner" }, { channel: "telegram", id: "1002", tools: "off" }]);
});

describe("who may see and change what contacts may use", () => {
  it("is the owner alone: not another user, the assistant or a stranger", async () => {
    for (const who of ["other", "assistant", "nobody"] as const) {
      expect((await route.GET(req(as[who]))).status, who).toBe(403);
      expect((await route.POST(req(as[who], ALLOW))).status, who).toBe(403);
    }
    expect((await route.POST(req({ ...as.owner, origin: "https://elsewhere.example" }, ALLOW))).status).toBe(403);
    expect(openclaw.setOpenclawContactTools).not.toHaveBeenCalled();
  });

  it("answers the owner with the contacts by name, and passes one change on", async () => {
    const contacts = [{ channel: "telegram", id: "1001", tools: "owner" }, { channel: "telegram", id: "1002", name: "Иван Иванов", tools: "off" }];
    expect(await (await route.GET(req(as.owner))).json()).toEqual({ contacts });
    const res = await route.POST(req(as.owner, ALLOW));
    expect(res.status).toBe(200);
    expect(openclaw.setOpenclawContactTools.mock.calls).toEqual([["telegram", "1002", true]]);
    expect(fs.readFileSync(path.join(session.root, "data", "audit-log.jsonl"), "utf8")).toContain('"event":"contact_tools"');
  });

  it("refuses a body without the three facts, and somebody who cannot be changed", async () => {
    expect((await route.POST(req(as.owner, { channel: "telegram", id: "1002", allowed: "yes" }))).status).toBe(400);
    openclaw.setOpenclawContactTools.mockResolvedValueOnce(false);
    expect((await route.POST(req(as.owner, ALLOW))).status).toBe(404);
    openclaw.setOpenclawContactTools.mockRejectedValueOnce(new Error("disk full"));
    expect((await route.POST(req(as.owner, ALLOW))).status).toBe(500);
  });

  it("does not call a change unsaved when only the list could not be read after it", async () => {
    openclaw.readOpenclawContactTools.mockRejectedValueOnce(new Error("busy"));
    const res = await route.POST(req(as.owner, ALLOW));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({});
  });
});

describe("the notice after an update", () => {
  const config = () => JSON.parse(fs.readFileSync(path.join(session.root, "data", "config.json"), "utf8")) as Record<string, unknown>;
  const notices = async () => {
    const { GET } = await import("@/app/setup-api/kv/route");
    const ask = (headers: Record<string, string> = {}) => GET(new Request("http://localhost/setup-api/kv?key=ui:pending-actions", { headers }));
    const ring = async (who: keyof typeof as) => JSON.parse((await (await ask(as[who])).json()).value ?? "[]");
    // A tool of the assistant, another person's desktop and a page with no session read the same ring: none of them is the owner.
    const others = [await ring("assistant"), await ring("other"), await ring("nobody")];
    return { others, desktop: await ring("owner") };
  };
  const sweep = async () => (await import("@/lib/contact-tools")).sweepContactTools();
  const forget = () => {
    const { contact_tools_notice: _gone, ...rest } = config();
    fs.writeFileSync(path.join(session.root, "data", "config.json"), JSON.stringify(rest));
  };

  it("waits for the owner's desktop, says once where to allow it, and is not repeated", async () => {
    forget();
    await sweep();
    expect(openclaw.limitOpenclawContacts).toHaveBeenCalledTimes(1);
    expect(config().contact_tools_notice).toBe("due");
    const { others, desktop } = await notices();
    expect(others).toEqual([[], [], []]);
    expect(desktop).toMatchObject([{ type: "notify", message: expect.stringMatching(/contacts in chat apps can no longer/), action: { open: "settings", section: "telegram" } }]);
    expect(config().contact_tools_notice).toBe("done");
    await sweep();
    expect((await notices()).desktop).toHaveLength(1);

    // A check that ran while it was being shown asked for it again.
    const { processStore } = await import("@/lib/process-store");
    processStore("contact-tools-notice", () => ({ channel: null as string | null })).channel = "telegram";
    expect((await notices()).desktop).toHaveLength(1);
  });

  it("is shown once when the check asks for it again while two desktops are being told", async () => {
    forget();
    const { desktop: before } = await notices();
    await sweep();
    const { processStore } = await import("@/lib/process-store");
    const waiting = processStore("contact-tools-notice", () => ({ channel: null as string | null }));
    // As if that check ran right after each time the notice was taken.
    Object.defineProperty(waiting, "channel", { configurable: true, get: () => "telegram", set: () => {} });
    try {
      await Promise.all([notices(), notices()]);
      expect((await notices()).desktop).toHaveLength(before.length + 1);
    } finally {
      Object.defineProperty(waiting, "channel", { configurable: true, writable: true, enumerable: true, value: null });
    }
  });

  it("is never shown on a box that had nobody to limit, whoever is approved later", async () => {
    forget();
    const { desktop: before } = await notices();
    openclaw.readOpenclawContactTools.mockResolvedValueOnce([{ channel: "telegram", id: "1001", tools: "owner" }, { channel: "telegram", id: "1003", tools: "custom" }]);
    await sweep();
    expect(config().contact_tools_notice).toBe("done");
    await sweep();
    expect((await notices()).desktop).toEqual(before);
  });
});
