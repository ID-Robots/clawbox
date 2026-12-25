/**
 * TASK-3981 — who the owner made an admin (/setup-api/settings/admin-users).
 * The real route, the real store and real cookies on one temp data folder.
 */
import fs from "fs";
import path from "path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { saveEnv } from "@/tests/helpers/env";
import { installSessionFixture, type SessionFixture } from "@/tests/helpers/session";

const harness = vi.hoisted(() => ({ active: "openclaw" }));
vi.mock("@/lib/harness", async (original) => ({
  ...(await original<typeof import("@/lib/harness")>()),
  getActiveHarness: vi.fn(async () => harness.active),
}));

const MCP_TOKEN = "mcp-bearer-token-for-the-agent-0123456789";
const CREATED = "2026-12-01T10:00:00.000Z";
const SV = { alice: "a1b2c3d4e5f60718", bob: "b1b2c3d4e5f60718" };
type User = keyof typeof SV;
type Headers = Record<string, string>;

let session: SessionFixture;
let restore: () => void;
let route: typeof import("@/app/setup-api/settings/admin-users/route");
let as: Record<"owner" | User | "assistant" | "run" | "nobody", Headers>;

const data = (name: string) => path.join(session.root, "data", name);
const config = () => JSON.parse(fs.readFileSync(data("config.json"), "utf8")) as Record<string, unknown>;
const configure = (over: Record<string, unknown>) => fs.writeFileSync(data("config.json"), JSON.stringify({ ...config(), ...over }));
const req = (who: Headers, body?: unknown) => new Request("http://localhost/setup-api/settings/admin-users", {
  headers: { host: "localhost", ...who, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
  ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
});
const set = (who: Headers, username: string, admin: boolean, over: Headers = {}) => route.POST(req({ ...who, ...over }, { username, createdAt: CREATED, admin }));
const row = (username: User, admin: boolean) => ({ username, createdAt: CREATED, admin });

beforeAll(async () => {
  restore = saveEnv("CLAWBOX_MCP_TOKEN", "CLAWBOX_TEST_MODE");
  delete process.env.CLAWBOX_TEST_MODE;
  process.env.CLAWBOX_MCP_TOKEN = MCP_TOKEN;
  session = installSessionFixture();
  route = await import("@/app/setup-api/settings/admin-users/route");
  const { createSessionCookie } = await import("@/lib/auth");
  const { ensureMcpRunTokenFile } = await import("@/lib/mcp-token");
  const secret = fs.readFileSync(data(".session-secret"), "utf8");
  const cookie = (u: User) => ({ Cookie: `clawbox_session=${createSessionCookie(3600, secret, 0, { u, sv: SV[u] })}` });
  as = {
    owner: { Cookie: session.cookie },
    alice: cookie("alice"),
    bob: cookie("bob"),
    assistant: { Authorization: `Bearer ${MCP_TOKEN}` },
    run: { Authorization: `Bearer ${fs.readFileSync(ensureMcpRunTokenFile(), "utf8").trim()}` },
    nobody: {},
  };
});

afterAll(() => {
  session.cleanup();
  restore();
});

beforeEach(() => {
  harness.active = "openclaw";
  fs.rmSync(data("audit-log.jsonl"), { force: true });
  configure({
    org_mode: false,
    clawbox_users: (Object.keys(SV) as User[]).map((username) => ({ username, createdAt: CREATED, sv: SV[username] })),
  });
});

describe("/setup-api/settings/admin-users", () => {
  it("the owner makes a user an admin and takes it back, one audit line each; a bad request changes nothing", async () => {
    expect(await (await route.GET(req(as.owner))).json()).toEqual({ users: [row("alice", false), row("bob", false)] });
    const on = await set(as.owner, "alice", true);
    expect(on.status).toBe(200);
    expect(await on.json()).toEqual({ users: [row("alice", true), row("bob", false)] });

    expect((await set(as.owner, "carol", true)).status).toBe(404);
    expect((await route.POST(req(as.owner, { username: "bob", createdAt: "2026-12-02T10:00:00.000Z", admin: true }))).status).toBe(404);
    expect((await route.POST(req(as.owner, { username: "bob", createdAt: CREATED, admin: "yes" }))).status).toBe(400);
    expect((await set(as.owner, "bob", true, { Origin: "https://elsewhere.example" })).status).toBe(403);
    expect(await (await route.GET(req(as.owner))).json()).toEqual({ users: [row("alice", true), row("bob", false)] });

    expect(await (await set(as.owner, "alice", false)).json()).toEqual({ users: [row("alice", false), row("bob", false)] });
    const audit = fs.readFileSync(data("audit-log.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as unknown);
    expect(audit).toEqual([true, false].map((on) => expect.objectContaining({ event: "admin_users", target: "alice", detail: { on } })));
  });

  it("nobody else, an admin included: their own mark and another's are refused both ways", async () => {
    await set(as.owner, "alice", true);
    const before = config().clawbox_users;
    for (const who of ["alice", "bob", "assistant", "run", "nobody"] as const) {
      for (const res of [await route.GET(req(as[who])), await set(as[who], "alice", false), await set(as[who], "alice", true), await set(as[who], "bob", true)]) {
        expect(res.status, who).toBe(403);
        expect(await res.json(), who).toEqual({ error: expect.any(String), code: "owner_only" });
      }
    }
    expect(config().clawbox_users).toEqual(before);
  });

  it.each([
    ["on Hermes", () => { harness.active = "hermes"; }],
    ["on an organisation box", () => { configure({ org_mode: true }); }],
  ])("%s, where the mark does nothing: lists nobody, makes nobody an admin, and a mark can still be taken back", async (_where, change) => {
    await set(as.owner, "alice", true);
    change();
    expect(await (await route.GET(req(as.owner))).json()).toEqual({ users: [] });
    const before = config().clawbox_users;
    const on = await set(as.owner, "bob", true);
    expect(on.status).toBe(409);
    expect(await on.json()).toEqual({ error: expect.any(String), code: "not_applicable" });
    expect(config().clawbox_users).toEqual(before);
    expect((await set(as.owner, "alice", false)).status).toBe(200);
    expect(JSON.stringify(config().clawbox_users)).not.toContain("admin");
  });
});
