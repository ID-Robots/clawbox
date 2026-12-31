/**
 * PUT /setup-api/prime-radiant/settings, by who is really signed in: whether
 * people may be asked in chat (`verification.outbound`) is the box owner's
 * switch alone. Another ClawBox user has the owner's desktop and may change
 * the rest, and the assistant's bearer too; neither may turn it, nor put its
 * section back to the default. Real session cookies over a made-up box.
 */
import fs from "fs";
import path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSessionCookie } from "@/lib/auth";
import { saveEnv } from "@/tests/helpers/env";
import { installSessionFixture, type SessionFixture } from "@/tests/helpers/session";

const MCP_TOKEN = "mcp-bearer-token-for-the-agent-0123456789";
const ALICE = { username: "alice", createdAt: "2026-09-27T10:00:00.000Z", sv: "a1b2c3d4e5f60718" };

let session: SessionFixture;
let restore: () => void;
let stop: () => void;
let PUT: (req: Request) => Promise<Response>;
let outbound: () => boolean;

/** Another user of the box, signed in. */
function alice(): Record<string, string> {
  const dataDir = path.join(session.root, "data");
  const file = path.join(dataDir, "config.json");
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), clawbox_users: [ALICE] }));
  const secret = fs.readFileSync(path.join(dataDir, ".session-secret"), "utf8");
  return { cookie: `clawbox_session=${createSessionCookie(3600, secret, 0, { u: ALICE.username, sv: ALICE.sv })}` };
}
const owner = () => ({ cookie: session.cookie });
const assistant = () => ({ authorization: `Bearer ${MCP_TOKEN}` });

async function put(who: Record<string, string>, body: unknown) {
  const res = await PUT(new Request("http://localhost/setup-api/prime-radiant/settings", {
    method: "PUT",
    headers: { host: "localhost", "content-type": "application/json", ...(who.cookie ? { origin: "http://localhost" } : {}), ...who },
    body: JSON.stringify(body),
  }));
  return { status: res.status, code: ((await res.json()) as { code?: string }).code };
}

beforeEach(async () => {
  restore = saveEnv("CLAWBOX_MCP_TOKEN", "PRIME_RADIANT_DIR");
  process.env.CLAWBOX_MCP_TOKEN = MCP_TOKEN;
  session = installSessionFixture();
  process.env.PRIME_RADIANT_DIR = path.join(session.root, "prime-radiant");
  vi.resetModules();
  PUT = (await import("@/app/setup-api/prime-radiant/settings/route")).PUT;
  stop = (await import("@/lib/prime-radiant/nightly-scheduler")).stop;
  const { readSettings } = await import("@/lib/prime-radiant/settings");
  outbound = () => readSettings().verification.outbound;
});
afterEach(() => {
  stop();
  session.cleanup();
  restore();
});

describe("whether people may be asked in chat", () => {
  it("is turned on and off by the box owner", async () => {
    expect(await put(owner(), { verification: { outbound: true } })).toEqual({ status: 200, code: undefined });
    expect(outbound()).toBe(true);
    expect((await put(owner(), { verification: { outbound: false } })).status).toBe(200);
    expect(outbound()).toBe(false);
  });

  it.each([["another ClawBox user", alice], ["the assistant", assistant]])("is not %s's to turn on, off or back to its default", async (_who, who) => {
    const by = who();
    for (const verification of [{ outbound: true }, { outbound: true, perOwner: 3 }]) {
      expect(await put(by, { verification })).toEqual({ status: 403, code: "owner_only" });
    }
    expect(outbound()).toBe(false);
    await put(owner(), { verification: { outbound: true } });
    for (const verification of [{ outbound: false }, { outbound: null }, null]) {
      expect(await put(by, { verification })).toEqual({ status: 403, code: "owner_only" });
    }
    expect(outbound()).toBe(true);
    // The rest of the section stays theirs, as it was.
    expect((await put(by, { verification: { perOwner: 3 } })).status).toBe(200);
    expect(outbound()).toBe(true);
  });
});
