import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

/**
 * TASK-4279 — a body past the 10 MB Next keeps for src/proxy.ts reaches this
 * route without it, so the route applies the proxy itself
 * (src/lib/behind-proxy.ts): the sign-in, the user registry, the Host list and
 * a member's folder hold for a request nothing stood in front of. And a body
 * that arrives shorter than it was declared is refused, with nothing stored.
 * Real sessions and a real config.json; only a member's home is stubbed.
 */

const ROOT = path.join(fs.realpathSync(os.tmpdir()), `clawbox-files-behind-${process.pid}-${Date.now()}`);
const OWNER = path.join(ROOT, "owner");
const IVAN = path.join(ROOT, "home", "ivan");
const DATA = path.join(ROOT, "box", "data");
const SV = "0123456789abcdef";
const OLD = "the old contents, which must survive";

vi.mock("@/lib/clawbox-users", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/clawbox-users")>()),
  userHomeDir: vi.fn(async (name: string) => (name === "ivan" ? IVAN : null)),
  grantHomeAccess: vi.fn(async () => "ok" as const),
}));

let put: (req: NextRequest) => Promise<Response>;
let post: (req: NextRequest) => Promise<Response>;

function session(claims: Record<string, unknown> = {}) {
  const payload = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 600, gen: 0, ...claims })).toString("base64url");
  return `clawbox_session=${payload}.${crypto.createHmac("sha256", "behind-proxy").update(payload).digest("hex")}`;
}

/** A PUT as it reaches the route when the matcher left it out: nothing has judged it yet. */
function upload(dir: string, headers: Record<string, string>, declared = 6) {
  return put(new NextRequest(new URL(`http://localhost/setup-api/files?dir=${encodeURIComponent(dir)}&name=doc.txt`), {
    method: "PUT",
    headers: { "content-length": String(declared), ...headers },
    body: "abcdef",
  }));
}

/** The only files there are, whatever folders the route prepares: the two old ones, as they were. */
function expectUntouched() {
  for (const dir of [OWNER, IVAN]) {
    const found = fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.join(e.parentPath, e.name));
    expect(found).toEqual([path.join(dir, "doc.txt")]);
    expect(fs.readFileSync(found[0], "utf-8")).toBe(OLD);
  }
}

beforeAll(async () => {
  vi.stubEnv("FILES_ROOT", OWNER);
  vi.stubEnv("CLAWBOX_ROOT", path.join(ROOT, "box"));
  vi.stubEnv("CLAWBOX_USER", "owner");
  vi.stubEnv("SESSION_SECRET", "behind-proxy");
  fs.mkdirSync(DATA, { recursive: true });
  fs.writeFileSync(path.join(DATA, "config.json"), JSON.stringify({
    setup_complete: true, password_configured: true, org_mode: true,
    clawbox_users: [{ username: "ivan", createdAt: "2027-01-01T00:00:00Z", sv: SV }],
  }));
  vi.resetModules();
  ({ PUT: put, POST: post } = await import("@/app/setup-api/files/route"));
});

beforeEach(() => {
  for (const dir of [OWNER, IVAN]) {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "doc.txt"), OLD);
  }
});

afterAll(() => {
  vi.unstubAllEnvs();
  fs.rmSync(ROOT, { recursive: true, force: true });
});

describe("the route without the proxy in front of it", () => {
  it.each([
    ["no session", {}],
    ["a forged session", { cookie: `${session()}0` }],
    ["a removed user's session", { cookie: session({ u: "maria", sv: SV }) }],
    ["a bearer that is not the box's", { authorization: "Bearer made-up" }],
  ])("refuses %s as signed out", async (_what, headers) => {
    const res = await upload("", headers);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "Authentication required" });
    expectUntouched();
  });

  it("refuses another origin and another host", async () => {
    const origin = await upload("", { cookie: session(), origin: "http://elsewhere.example" });
    expect([origin.status, (await origin.json()).code]).toEqual([403, "cross_origin"]);
    const host = await upload("", { cookie: session(), host: "elsewhere.example" });
    expect([host.status, (await host.json()).code]).toEqual([403, "host_not_allowed"]);
    expectUntouched();
  });

  it("holds a member of staff to their own folders", async () => {
    const cookie = session({ u: "ivan", sv: SV });
    for (const dir of ["", "Home/../..", OWNER, "/etc"]) {
      expect((await upload(dir, { cookie })).status, dir).toBe(400);
    }
    expectUntouched();
    expect((await upload("Home", { cookie })).status).toBe(200);
    expect(fs.readFileSync(path.join(IVAN, "doc.txt"), "utf-8")).toBe("abcdef");
  });
});

describe("a body shorter than its Content-Length", () => {
  it.each([["the owner", {}, ""], ["a member of staff", { u: "ivan", sv: SV }, "Home"]])("is refused for %s, and nothing changes", async (_who, claims, dir) => {
    const res = await upload(dir, { cookie: session(claims) }, 12 * 1024 * 1024);
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("upload_incomplete");
    expectUntouched();
  });
});

describe("a JSON action", () => {
  it.each([["the owner", {}, ""], ["a member of staff", { u: "ivan", sv: SV }, ""]])("past 10 MB is refused for %s before it is read into memory", async (_who, claims, dir) => {
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent >= 30) return controller.close();
        sent += 1;
        controller.enqueue(new Uint8Array(1024 * 1024).fill(32));
      },
    });
    const res = await post(new NextRequest(new URL(`http://localhost/setup-api/files?dir=${dir}`), {
      method: "POST", headers: { "content-type": "application/json", cookie: session(claims) }, body, duplex: "half",
    }));
    expect(res.status).toBe(413);
    expect((await res.json()).code).toBe("too_large");
    expectUntouched();
  });
});
