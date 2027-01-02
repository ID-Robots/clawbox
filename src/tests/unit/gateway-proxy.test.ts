import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import fsp from "fs/promises";
import { NextRequest } from "next/server";

// serveGatewayHTML injects the gateway token ONLY for a caller with an owner
// session — the page is the one place a gateway credential leaves the device,
// and several unauthenticated paths used to reach it. Mocked here so each test
// states which caller it is.
const ownerSession = vi.fn<() => Promise<boolean>>();
const person = vi.fn<() => Promise<{ username: string; isOwner: boolean } | null>>(async () => null);
vi.mock("@/lib/owner-session", () => ({
  hasOwnerSession: () => ownerSession(),
  personSession: () => person(),
}));
// The owner's "Share OpenClaw with all users" switch, as config.json holds it.
const sharing = vi.hoisted(() => ({ shared: false }));
vi.mock("@/lib/config-store", () => ({
  get: async (key: string) => (key === "openclaw_shared_with_users" ? sharing.shared : undefined),
  set: async () => undefined,
}));

vi.mock("fs/promises", () => ({
  default: {
    readFile: vi.fn(),
  },
}));

const mockFs = vi.mocked(fsp);

describe("gateway-proxy", () => {
  let gatewayProxy: typeof import("@/lib/gateway-proxy");

  function createRequest(url: string, headers?: Record<string, string>): NextRequest {
    return new NextRequest(new URL(url), {
      headers: new Headers(headers),
    });
  }

  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();

    ownerSession.mockResolvedValue(true);
    mockFs.readFile.mockResolvedValue(JSON.stringify({
      gateway: { auth: { token: "test-token" } },
    }));

    vi.stubGlobal("fetch", vi.fn());

    gatewayProxy = await import("@/lib/gateway-proxy");
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  // TASK-4279: Next hands this route only the first 10 MB of a body.
  describe("a body past 10 MB", () => {
    it("is refused in words when declared, and fails on the way to the gateway when not", async () => {
      const upstream = vi.fn(async (_url: string, init: RequestInit) => {
        await new Response(init.body).arrayBuffer();
        return new Response("taken");
      });
      vi.stubGlobal("fetch", upstream);
      const { proxyGatewayRequest } = await import("@/lib/gateway-proxy");
      const post = (body: string, headers: Record<string, string> = {}) =>
        proxyGatewayRequest(new NextRequest("http://localhost/api/upload", { method: "POST", body, headers }));
      const declared = await post("cut", { "content-length": String(12 * 1024 * 1024) });
      expect(declared.status).toBe(413);
      expect((await declared.json()).code).toBe("too_large");
      expect(upstream).not.toHaveBeenCalled();
      expect((await post("x".repeat(10 * 1024 * 1024 - 100))).status).toBe(502);
      expect((await post("x".repeat(9 * 1024 * 1024))).status).toBe(200);
    });
  });

  describe("redirectToSetup", () => {
    it("redirects to setup with allowed host", () => {
      const request = createRequest("http://clawbox.local/", {
        host: "clawbox.local",
      });

      const response = gatewayProxy.redirectToSetup(request);

      expect(response.status).toBe(302);
      expect(response.headers.get("location")).toContain("/setup");
      expect(response.headers.get("location")).toContain("clawbox.local");
    });

    // SUP-1027: a box reached remotely (tunnel, custom domain) is not on the
    // LAN, so an absolute `http://clawbox.local/setup` is unreachable for it.
    it("redirects unknown hosts with a relative Location, never a .local origin", () => {
      const request = createRequest("http://unknown.example.com/", {
        host: "unknown.example.com",
      });

      const response = gatewayProxy.redirectToSetup(request);

      expect(response.status).toBe(302);
      expect(response.headers.get("location")).toBe("/setup");
    });

    it("redirects a request with no usable Host header with a relative Location", () => {
      const request = createRequest("http://unknown.example.com/", {
        host: "bad host:99999",
      });

      const response = gatewayProxy.redirectToSetup(request);

      expect(response.status).toBe(302);
      expect(response.headers.get("location")).toBe("/setup");
    });

    it("preserves https when forwarded", () => {
      const request = createRequest("http://clawbox.local/", {
        host: "clawbox.local",
        "x-forwarded-proto": "https",
      });

      const response = gatewayProxy.redirectToSetup(request);

      expect(response.headers.get("location")).toContain("https://");
    });

    it("handles multiple x-forwarded-proto values", () => {
      const request = createRequest("http://clawbox.local/", {
        host: "clawbox.local",
        "x-forwarded-proto": "https, http",
      });

      const response = gatewayProxy.redirectToSetup(request);

      expect(response.headers.get("location")).toContain("https://");
    });

    it("strips port from host header", () => {
      const request = createRequest("http://localhost:3000/", {
        host: "localhost:3000",
      });

      const response = gatewayProxy.redirectToSetup(request);

      expect(response.status).toBe(302);
    });
  });

  describe("getOrGenerateGatewayToken", () => {
    const HEX_64 = /^[0-9a-f]{64}$/;

    it("returns the existing on-disk token when it is a valid random value", async () => {
      const stored = "a".repeat(64);
      mockFs.readFile.mockResolvedValue(JSON.stringify({
        gateway: { auth: { token: stored } },
      }));

      const token = await gatewayProxy.getOrGenerateGatewayToken();

      expect(token).toBe(stored);
    });

    it("rotates the legacy literal 'clawbox' to a fresh random token", async () => {
      mockFs.readFile.mockResolvedValue(JSON.stringify({
        gateway: { auth: { token: "clawbox" } },
      }));

      const token = await gatewayProxy.getOrGenerateGatewayToken();

      expect(token).not.toBe("clawbox");
      expect(token).toMatch(HEX_64);
    });

    it("generates a token when openclaw.json is missing", async () => {
      mockFs.readFile.mockRejectedValue(new Error("ENOENT"));

      const token = await gatewayProxy.getOrGenerateGatewayToken();

      expect(token).toMatch(HEX_64);
    });

    it("generates a token when the on-disk value is shorter than 32 chars", async () => {
      mockFs.readFile.mockResolvedValue(JSON.stringify({
        gateway: { auth: { token: "short" } },
      }));

      const token = await gatewayProxy.getOrGenerateGatewayToken();

      expect(token).not.toBe("short");
      expect(token).toMatch(HEX_64);
    });

    it("returns distinct values across successive generation calls", async () => {
      mockFs.readFile.mockResolvedValue(JSON.stringify({
        gateway: { auth: { token: "clawbox" } },
      }));

      const a = await gatewayProxy.getOrGenerateGatewayToken();
      const b = await gatewayProxy.getOrGenerateGatewayToken();

      expect(a).not.toBe(b);
    });

    it("preserves a canonical SecretRef without resolving it", async () => {
      const token = { source: "env", provider: "default", id: "OPENCLAW_GATEWAY_TOKEN" };
      mockFs.readFile.mockResolvedValue(JSON.stringify({ gateway: { auth: { token } } }));
      await expect(gatewayProxy.getOrGenerateGatewayToken()).resolves.toBeNull();
    });

    it("rotates malformed SecretRef objects", async () => {
      mockFs.readFile.mockResolvedValue(JSON.stringify({
        gateway: { auth: { token: { source: "exec", provider: "vault" } } },
      }));
      await expect(gatewayProxy.getOrGenerateGatewayToken()).resolves.toMatch(HEX_64);
    });
  });

  describe("serveGatewayHTML", () => {
    it("does not serialize a SecretRef into the browser", async () => {
      mockFs.readFile.mockResolvedValue(JSON.stringify({
        gateway: { auth: { token: { source: "exec", provider: "vault", id: "gateway-token" } } },
      }));
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
        ok: true,
        text: () => Promise.resolve("<html><body>Gateway Content</body></html>"),
      }));

      const response = await gatewayProxy.serveGatewayHTML(
        createRequest("http://clawbox.local/", { host: "clawbox.local" }),
      );
      const html = await response.text();

      expect(html).not.toContain("gateway-token");
      expect(html).not.toContain("[object Object]");
      expect(html).not.toContain('h.set("token"');
    });
    it("fetches and injects ClawBox bar", async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        text: () => Promise.resolve("<html><body>Gateway Content</body></html>"),
      });
      vi.stubGlobal("fetch", mockFetch);

      const request = createRequest("http://clawbox.local/", {
        host: "clawbox.local",
      });

      const response = await gatewayProxy.serveGatewayHTML(request);
      const html = await response.text();

      expect(response.status).toBe(200);
      expect(html).toContain("clawbox-bar");
      expect(html).toContain("Gateway Content");
    });

    it("injects the EMAIL: directive handling this page had never heard of", async () => {
      // TASK-700. This page is the gateway's own Control UI chat — a third
      // `webchat` surface — and it showed `EMAIL:<uid>` as a bare internal id.
      // No outbound hook can separate it from ClawBox's own two chats (one
      // payload, one channel, three clients), so the only ClawBox-owned code on
      // this surface is the script it already injects here.
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
        ok: true,
        text: () => Promise.resolve("<html><body>Gateway Content</body></html>"),
      }));

      const html = await (
        await gatewayProxy.serveGatewayHTML(createRequest("http://clawbox.local/chat"))
      ).text();

      expect(html).toContain("clawbox-email-card");
      expect(html).toContain("/app/clawbox?email=");
    });

    it("injects the lapsed-session guard first in <head>, ahead of the Control UI's own scripts", async () => {
      // The gateway's own chat is the one page the box serves that is not a
      // page of ours: without this, a session that ran out left it on screen
      // with a dead socket instead of taking it to /login.
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
        ok: true,
        text: () => Promise.resolve('<!doctype html><html><head><script type="module" src="/assets/index.js"></script></head><body>Gateway Content</body></html>'),
      }));

      const html = await (
        await gatewayProxy.serveGatewayHTML(createRequest("http://clawbox.local/chat"))
      ).text();

      const guard = html.indexOf("__clawboxSessionGuard");
      expect(guard).toBeGreaterThan(html.indexOf("<head>"));
      expect(guard).toBeLessThan(html.indexOf("/assets/index.js"));
      expect(html.startsWith("<!doctype html>")).toBe(true);
    });

    it("injects it for a caller with no owner session too", async () => {
      // The shell is served without a session (first boot, the login redirect)
      // and simply carries no token. The directive handling is not a credential
      // and must not be gated on one, or the page that IS served would keep
      // showing the id.
      ownerSession.mockResolvedValue(false);
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
        ok: true,
        text: () => Promise.resolve("<html><body></body></html>"),
      }));

      const html = await (
        await gatewayProxy.serveGatewayHTML(createRequest("http://clawbox.local/chat"))
      ).text();

      expect(html).toContain("clawbox-email-card");
    });

    it("injects auth token when available", async () => {
      mockFs.readFile.mockResolvedValue(JSON.stringify({
        gateway: { auth: { token: "my-secret-token" } },
      }));

      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        text: () => Promise.resolve("<html><body></body></html>"),
      });
      vi.stubGlobal("fetch", mockFetch);

      const request = createRequest("http://clawbox.local/");

      const response = await gatewayProxy.serveGatewayHTML(request);
      const html = await response.text();

      expect(html).toContain("my-secret-token");
    });

    it("withholds the token from a caller with no owner session", async () => {
      // The security property, not a style choice. `/fonts/zzz`, `/Login`,
      // `/Manifest.json` and `/SW.JS` all reached this function without a
      // session — `/fonts/` is an unconditional public prefix and middleware
      // matched a lower-cased path while the router used the raw one — and each
      // handed a full gateway credential to the open internet through the
      // tunnel. The shell is still served; it just carries no token.
      ownerSession.mockResolvedValue(false);
      mockFs.readFile.mockResolvedValue(JSON.stringify({
        gateway: { auth: { token: "my-secret-token" } },
      }));
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
        ok: true,
        text: () => Promise.resolve("<html><body></body></html>"),
      }));

      const response = await gatewayProxy.serveGatewayHTML(createRequest("http://clawbox.local/fonts/zzz"));
      const html = await response.text();

      expect(response.status).toBe(200);
      expect(html).not.toContain("my-secret-token");
      // Still the app shell, so first boot and the login redirect keep working.
      expect(html).toContain("clawbox-bar");
    });

    it("hands another ClawBox user's page the token only while the owner shares OpenClaw", async () => {
      ownerSession.mockResolvedValue(false);
      person.mockResolvedValue({ username: "alice", isOwner: false });
      mockFs.readFile.mockResolvedValue(JSON.stringify({
        gateway: { auth: { token: "my-secret-token" } },
      }));
      const page = async () => {
        vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
          ok: true,
          text: () => Promise.resolve("<html><body></body></html>"),
        }));
        return (await gatewayProxy.serveGatewayHTML(createRequest("http://clawbox.local/chat"))).text();
      };
      try {
        expect(await page()).not.toContain("my-secret-token");
        sharing.shared = true;
        expect(await page()).toContain("my-secret-token");
        // Sharing is for signed-in people: still nothing without a session.
        person.mockResolvedValue(null);
        expect(await page()).not.toContain("my-secret-token");
      } finally {
        sharing.shared = false;
        person.mockResolvedValue(null);
      }
    });

    it("redirects to setup when gateway returns error", async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 500,
      });
      vi.stubGlobal("fetch", mockFetch);

      const request = createRequest("http://clawbox.local/", {
        host: "clawbox.local",
      });

      const response = await gatewayProxy.serveGatewayHTML(request);

      expect(response.status).toBe(302);
      expect(response.headers.get("location")).toContain("/setup");
    });

    it("redirects to setup when fetch throws", async () => {
      const mockFetch = vi.fn().mockRejectedValue(new Error("Connection refused"));
      vi.stubGlobal("fetch", mockFetch);

      const request = createRequest("http://clawbox.local/", {
        host: "clawbox.local",
      });

      const response = await gatewayProxy.serveGatewayHTML(request);

      expect(response.status).toBe(302);
    });

    it("handles missing token gracefully", async () => {
      mockFs.readFile.mockRejectedValue(new Error("ENOENT"));

      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        text: () => Promise.resolve("<html><body></body></html>"),
      });
      vi.stubGlobal("fetch", mockFetch);

      const request = createRequest("http://clawbox.local/");

      const response = await gatewayProxy.serveGatewayHTML(request);
      const html = await response.text();

      expect(response.status).toBe(200);
      expect(html).toContain("clawbox-bar");
      // Should not have token script when no token
      expect(html).not.toContain("clawbox-token");
    });

    it("escapes token for safe injection", async () => {
      mockFs.readFile.mockResolvedValue(JSON.stringify({
        gateway: { auth: { token: "<script>alert('xss')</script>" } },
      }));

      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        text: () => Promise.resolve("<html><body></body></html>"),
      });
      vi.stubGlobal("fetch", mockFetch);

      const request = createRequest("http://clawbox.local/");

      const response = await gatewayProxy.serveGatewayHTML(request);
      const html = await response.text();

      // Should not contain raw < or >
      expect(html).not.toContain("<script>alert");
      expect(html).toContain("\\u003c");
    });

    it("sets proper content-type header", async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        text: () => Promise.resolve("<html><body></body></html>"),
      });
      vi.stubGlobal("fetch", mockFetch);

      const request = createRequest("http://clawbox.local/");

      const response = await gatewayProxy.serveGatewayHTML(request);

      expect(response.headers.get("content-type")).toContain("text/html");
    });
  });
});
