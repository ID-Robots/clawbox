/**
 * GET /setup-api/system/diagnostics (TASK-3508) — the support zip.
 *
 * The properties under test: the owner's own page gets a zip with download
 * headers and no host name in its file name; a signed-in non-owner, the MCP
 * bearer and another site's page are refused 403 — and for none of them is a
 * single source read. The real session check runs against an on-disk fixture;
 * only the bundle's device readers are replaced.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "fs";
import path from "path";
import { createSessionCookie } from "@/lib/auth";
import { saveEnv } from "@/tests/helpers/env";
import { installSessionFixture, type SessionFixture } from "@/tests/helpers/session";
import { readAllStream, unzip } from "@/tests/helpers/unzip";

const built = vi.hoisted(() => ({ count: 0 }));

vi.mock("@/lib/diagnostics-bundle", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/diagnostics-bundle")>();
  const { journalctlModel } = await import("@/tests/helpers/journalctl-model");
  const journal = journalctlModel({
    "clawbox-setup": ["Started ClawBox setup."],
    "clawbox-gateway": ["gateway ready on 127.0.0.1:18789"],
    "clawbox-embed": ["embedding service started"],
  });
  return {
    ...real,
    diagnosticsSources: () => {
      built.count += 1;
      return real.diagnosticsSources({
        system: async () => ({ cpus: 4, arch: "arm64" }),
        edition: () => "openclaw",
        harness: async () => "openclaw",
        versions: async () => ({ clawbox: { current: "4.5.0" } }),
        build: async () => ({ build: null }),
        updateLogs: async () => [],
        exec: async (cmd, args) => {
          const answer = journal(cmd, args);
          if (answer instanceof Error) throw answer;
          return answer;
        },
        secrets: async () => [],
        hostNames: () => [],
      });
    },
  };
});

const MCP_TOKEN = "mcp-bearer-token-for-the-agent-0123456789";
const ALICE = { username: "alice", createdAt: "2026-09-27T10:00:00.000Z", sv: "a1b2c3d4e5f60718" };

let GET: (req: Request) => Promise<Response>;
let session: SessionFixture;
let restore: () => void;

type Auth = { cookie?: string; bearer?: string; origin?: string; site?: string };

function request(auth: Auth): Request {
  const headers: Record<string, string> = { host: "localhost" };
  if (auth.cookie) headers.cookie = auth.cookie;
  if (auth.bearer) headers.authorization = `Bearer ${auth.bearer}`;
  if (auth.origin !== undefined) headers.origin = auth.origin;
  if (auth.site !== undefined) headers["sec-fetch-site"] = auth.site;
  return new Request("http://localhost/setup-api/system/diagnostics", { headers });
}

function userCookie(): string {
  const dataDir = path.join(session.root, "data");
  const configPath = path.join(dataDir, "config.json");
  const config = JSON.parse(fs.readFileSync(configPath, "utf8")) as Record<string, unknown>;
  config.clawbox_users = [ALICE];
  fs.writeFileSync(configPath, JSON.stringify(config));
  const secret = fs.readFileSync(path.join(dataDir, ".session-secret"), "utf8");
  return `clawbox_session=${createSessionCookie(3600, secret, 0, { u: ALICE.username, sv: ALICE.sv })}`;
}

beforeEach(async () => {
  restore = saveEnv("CLAWBOX_MCP_TOKEN", "CLAWBOX_TEST_MODE");
  process.env.CLAWBOX_MCP_TOKEN = MCP_TOKEN;
  delete process.env.CLAWBOX_TEST_MODE;
  session = installSessionFixture();
  built.count = 0;
  vi.resetModules();
  ({ GET } = await import("@/app/setup-api/system/diagnostics/route"));
});

afterEach(() => {
  session.cleanup();
  restore();
});

describe("GET /setup-api/system/diagnostics", () => {
  it("gives the owner's own page a zip to download", async () => {
    const res = await GET(request({ cookie: session.cookie, site: "same-origin" }));

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/zip");
    expect(res.headers.get("content-disposition")).toMatch(/^attachment; filename="clawbox-diagnostics-\d{8}T\d{6}Z\.zip"$/);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");

    const entries = unzip(await readAllStream(res.body!));
    expect(entries.map((e) => e.name).sort()).toEqual([
      "README.txt",
      "services/clawbox-embed.log",
      "services/clawbox-gateway.log",
      "services/clawbox-setup.log",
      "system.json",
    ]);
    const setup = entries.find((e) => e.name === "services/clawbox-setup.log")!.data.toString("utf8");
    expect(setup).toContain("Started ClawBox setup.");
    expect(built.count).toBe(1);
  });

  it("refuses a signed-in non-owner and the MCP bearer, 403 owner_only", async () => {
    for (const auth of [{ cookie: userCookie() }, { bearer: MCP_TOKEN }]) {
      const res = await GET(request(auth));
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ code: "owner_only" });
    }
    expect((await GET(request({}))).status).toBe(401);
    expect(built.count).toBe(0);
  });

  it("under test mode still gives the zip only to the owner: no session is 401", async () => {
    process.env.CLAWBOX_TEST_MODE = "1";
    expect((await GET(request({}))).status).toBe(401);
    expect((await GET(request({ site: "same-origin" }))).status).toBe(401);
    expect((await GET(request({ cookie: userCookie() }))).status).toBe(403);
    expect((await GET(request({ bearer: MCP_TOKEN }))).status).toBe(403);
    expect(built.count).toBe(0);

    const res = await GET(request({ cookie: session.cookie, site: "same-origin" }));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/zip");
    expect(built.count).toBe(1);
  });

  it("refuses another site's page, 403 cross_origin", async () => {
    for (const auth of [
      { cookie: session.cookie, origin: "https://evil.example" },
      { cookie: session.cookie, site: "cross-site" },
    ]) {
      const res = await GET(request(auth));
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ code: "cross_origin" });
    }
    expect(built.count).toBe(0);
  });
});
