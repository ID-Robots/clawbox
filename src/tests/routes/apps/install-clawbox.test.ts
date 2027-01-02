/**
 * POST /setup-api/apps/install for a ClawBox app (`source: "clawbox"`): the
 * Store's own record is read by the route — never taken from the caller —
 * and handed to src/lib/store-install.ts; its refusals keep their status,
 * code and sentence. A skill install is untouched, except that a slug ClawHub
 * does not know is tried as a ClawBox app when the Store says it is one.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { saveEnv } from "@/tests/helpers/env";

vi.mock("@/lib/openclaw-apps-server", () => ({ openclawAppsGuard: vi.fn(async () => null) }));
const skillRoot = vi.hoisted(() => ({ dir: "" }));
vi.mock("@/lib/openclaw-config", () => ({
  openclawSkillRoot: vi.fn(() => skillRoot.dir),
  findOpenclawBin: vi.fn(() => "/usr/local/bin/openclaw"),
  openclawSkillsAgentArgs: vi.fn(async () => []),
  OpenclawConfigUnreadableError: class OpenclawConfigUnreadableError extends Error {},
}));
const lookupClawhubOwner = vi.hoisted(() => vi.fn());
vi.mock("@/lib/clawhub-url", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/clawhub-url")>()),
  lookupClawhubOwner,
}));
const installClawboxApp = vi.hoisted(() => vi.fn());
vi.mock("@/lib/store-install", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/store-install")>()),
  installClawboxApp,
}));

const PORTAL = "https://portal.example";
/** The catalogue the Store lists from when CLAWBOX_STORE_API_URL is unset. */
const STORE = "https://clawbox.com/api/store/apps";
const RECORD = {
  source: "clawbox",
  slug: "hello-app",
  name: "Hello App",
  summary: "Says hello",
  category: "clawbox-apps",
  kind: "webapp",
  version: "1.0.0",
  packageUrl: "/api/store/apps/hello-app/package",
  sha256: "a".repeat(64),
  size: 1234,
};
const fetchMock = vi.fn();
let restore: () => void;
let POST: (req: Request) => Promise<Response>;

function post(body: unknown): Request {
  return new Request("http://localhost/setup-api/apps/install", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

beforeEach(async () => {
  restore = saveEnv("PORTAL_WEB");
  process.env.PORTAL_WEB = PORTAL;
  skillRoot.dir = fs.mkdtempSync(path.join(os.tmpdir(), "install-clawbox-skills-"));
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  vi.resetModules();
  vi.clearAllMocks();
  installClawboxApp.mockResolvedValue({
    ok: true, appId: "hello-app", folder: "hello-app", directory: "/projects/hello-app", version: "1.0.0", kind: "webapp",
    registered: true, webappUrl: "/setup-api/webapps?app=hello-app", detail: null, alreadyInstalled: false,
  });
  POST = (await import("@/app/setup-api/apps/install/route")).POST;
});

afterEach(() => {
  vi.unstubAllGlobals();
  restore();
  fs.rmSync(skillRoot.dir, { recursive: true, force: true });
});

describe("installing a ClawBox app", () => {
  it("reads the record from the Store and installs that — not anything the caller sent", async () => {
    fetchMock.mockImplementation(async (url: string) => (url === `${STORE}/hello-app` ? json(200, RECORD) : json(404, {})));
    const res = await POST(post({ appId: "hello-app", source: "clawbox", packageUrl: "https://evil.example/x.tgz", sha256: "b".repeat(64) }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true, appId: "hello-app", source: "clawbox", version: "1.0.0", folder: "hello-app", kind: "webapp",
      registered: true, webappUrl: "/setup-api/webapps?app=hello-app", detail: null, alreadyInstalled: false,
      iconPath: "/setup-api/apps/icon/hello-app",
    });
    expect(installClawboxApp).toHaveBeenCalledWith(expect.objectContaining({ slug: "hello-app", packageUrl: RECORD.packageUrl, sha256: RECORD.sha256 }), undefined);
    expect(lookupClawhubOwner).not.toHaveBeenCalled();
  });

  it("offers the kept data of an app uninstalled before, and hands the answer on", async () => {
    fetchMock.mockImplementation(async (url: string) => (url === `${STORE}/hello-app` ? json(200, RECORD) : json(404, {})));
    installClawboxApp.mockResolvedValueOnce({ ok: false, code: "kept_data", error: "kept", retryable: false, status: 409, keptUntil: 1_800_000_000_000 });
    const asked = await POST(post({ appId: "hello-app", source: "clawbox" }));
    expect(asked.status).toBe(409);
    expect(await asked.json()).toMatchObject({ ok: false, code: "kept_data", keptUntil: 1_800_000_000_000 });
    expect((await POST(post({ appId: "hello-app", source: "clawbox", keptData: "restore" }))).status).toBe(200);
    expect(installClawboxApp).toHaveBeenLastCalledWith(expect.objectContaining({ slug: "hello-app" }), "restore");
    expect((await POST(post({ appId: "hello-app", source: "clawbox", keptData: "both" }))).status).toBe(400);
  });

  it("reads the record from the catalogue CLAWBOX_STORE_API_URL names, where the Store listed it", async () => {
    vi.stubEnv("CLAWBOX_STORE_API_URL", "https://dev.example.com/api/store/apps/");
    try {
      fetchMock.mockImplementation(async (url: string) => (url === "https://dev.example.com/api/store/apps/hello-app" ? json(200, RECORD) : json(404, {})));
      const res = await POST(post({ appId: "hello-app", source: "clawbox" }));
      expect(res.status).toBe(200);
      expect(installClawboxApp).toHaveBeenCalledWith(expect.objectContaining({ slug: "hello-app", sha256: RECORD.sha256 }), undefined);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("reads the record from the Store's catalogue, not the portal PORTAL_WEB names, when CLAWBOX_STORE_API_URL is unset", async () => {
    vi.stubEnv("CLAWBOX_STORE_API_URL", "");
    try {
      const portalRecord = { ...RECORD, sha256: "c".repeat(64) };
      fetchMock.mockImplementation(async (url: string) => (url === `${STORE}/hello-app` ? json(200, RECORD)
        : url === `${PORTAL}/api/store/apps/hello-app` ? json(200, portalRecord)
        : json(404, {})));
      const res = await POST(post({ appId: "hello-app", source: "clawbox" }));
      expect(res.status).toBe(200);
      expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([`${STORE}/hello-app`]);
      // The package address stays relative: the installer resolves it on the portal.
      expect(installClawboxApp).toHaveBeenCalledWith(expect.objectContaining({ packageUrl: RECORD.packageUrl, sha256: RECORD.sha256 }), undefined);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("keeps the installer's refusal: a SHA-256 mismatch is 422, not retryable", async () => {
    fetchMock.mockResolvedValue(json(200, RECORD));
    installClawboxApp.mockResolvedValue({ ok: false, code: "sha256_mismatch", error: "The package does not match.", retryable: false, status: 422 });
    const res = await POST(post({ appId: "hello-app", source: "clawbox" }));
    expect(res.status).toBe(422);
    expect(await res.json()).toEqual({ ok: false, error: "The package does not match.", code: "sha256_mismatch", retryable: false, appId: "hello-app", source: "clawbox" });
  });

  it("answers an app it could not put on the desktop as a failure, not as installed", async () => {
    fetchMock.mockResolvedValue(json(200, RECORD));
    const detail = "Hello App is in your projects, but its server could not be put on the desktop: exec format error. Start it from the Coding Agent, then use Add to desktop.";
    installClawboxApp.mockResolvedValue({
      ok: true, appId: "hello-app", folder: "hello-app", directory: "/projects/hello-app", version: "1.0.0", kind: "server",
      registered: false, webappUrl: null, detail, alreadyInstalled: false,
    });
    const res = await POST(post({ appId: "hello-app", source: "clawbox" }));
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({
      ok: false, error: detail, code: "not_registered", retryable: true, appId: "hello-app", source: "clawbox",
      version: "1.0.0", folder: "hello-app", kind: "server", registered: false, detail, alreadyInstalled: false,
    });
  });

  it("refuses a record that is not a ClawBox app, and one the Store does not have", async () => {
    fetchMock.mockResolvedValue(json(200, { ...RECORD, source: undefined }));
    let res = await POST(post({ appId: "hello-app", source: "clawbox" }));
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ ok: false, code: "invalid_listing", retryable: false });
    fetchMock.mockResolvedValue(json(404, {}));
    res = await POST(post({ appId: "hello-app", source: "clawbox" }));
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ ok: false, code: "not_found" });
    expect(installClawboxApp).not.toHaveBeenCalled();
  });

  it("is offline, retryable, when the Store cannot be reached", async () => {
    fetchMock.mockRejectedValue(new TypeError("fetch failed"));
    const res = await POST(post({ appId: "hello-app", source: "clawbox" }));
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ ok: false, code: "offline", retryable: true });
  });

  it("refuses a source it does not know, and a ClawHub publisher on a ClawBox app", async () => {
    expect((await POST(post({ appId: "hello-app", source: "elsewhere" }))).status).toBe(400);
    expect((await POST(post({ appId: "@someone/hello-app", source: "clawbox" }))).status).toBe(400);
  });

  it("tries a slug ClawHub does not know as a ClawBox app when the Store says it is one", async () => {
    lookupClawhubOwner.mockResolvedValue({ status: "not_found" });
    fetchMock.mockImplementation(async (url: string) => (url.endsWith("/api/store/apps/hello-app") ? json(200, RECORD) : json(404, {})));
    const res = await POST(post({ appId: "hello-app" }));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, source: "clawbox" });
    expect(installClawboxApp).toHaveBeenCalledTimes(1);
  });

  it("still answers not_found for a slug that is neither", async () => {
    lookupClawhubOwner.mockResolvedValue({ status: "not_found" });
    fetchMock.mockResolvedValue(json(200, { slug: "hello-app", name: "Hello", category: "developer" }));
    const res = await POST(post({ appId: "hello-app" }));
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ ok: false, code: "not_found" });
    expect(installClawboxApp).not.toHaveBeenCalled();
  });
});
