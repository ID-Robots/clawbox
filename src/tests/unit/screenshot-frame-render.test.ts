/**
 * @vitest-environment node
 *
 * TASK-3124: the box's own picture of a frame's page, over the desktop
 * browser's DevTools. A fake Chrome answers on a fake socket; this pins what
 * the exchange does and never does: the socket URL rebuilt from the loopback
 * endpoint, a THROWAWAY context with downloads refused, a minted two-minute
 * owner session in that context alone, a minimized window at the frame's size,
 * the page only at a desktop-frame path and only kept if it landed on one,
 * the context disposed whatever happens, one picture at a time.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readSessionClaims } from "@/lib/auth";
import { saveEnv } from "@/tests/helpers/env";

vi.mock("@/lib/auth", async (orig) => ({
  ...(await orig<typeof import("@/lib/auth")>()),
  getSessionSigningSecret: async () => "test-secret",
  getSessionGeneration: async () => 7,
}));
vi.mock("@/lib/desktop-browser-config", async (orig) => ({
  ...(await orig<typeof import("@/lib/desktop-browser-config")>()),
  readDesktopBrowserConfig: async () => ({ cdpPort: 18800 }),
}));

import { renderFramePage } from "@/lib/screenshot-frame-render";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7, 7]);

type Sent = { id: number; method: string; params: Record<string, unknown>; sessionId?: string };
let sockets: FakeChrome[];
let log: Sent[];
let landed: string;
let shot: string;
let fail: string | null;

class FakeChrome extends EventTarget {
  closed = false;
  constructor(public url: string) {
    super();
    sockets.push(this);
    queueMicrotask(() => this.dispatchEvent(new Event("open")));
  }
  private emit(msg: unknown) {
    queueMicrotask(() => this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(msg) })));
  }
  send(data: string) {
    const sent = JSON.parse(data) as Sent;
    log.push(sent);
    if (sent.method === fail) return this.emit({ id: sent.id, error: { message: `${fail} refused` } });
    const results: Record<string, unknown> = {
      "Target.createBrowserContext": { browserContextId: "CTX1" },
      "Target.createTarget": { targetId: "T1" },
      "Target.attachToTarget": { sessionId: "S1" },
      "Page.navigate": { frameId: "T1" },
      "Page.getNavigationHistory": { currentIndex: 1, entries: [{ url: "about:blank" }, { url: landed }] },
      "Page.captureScreenshot": { data: shot },
    };
    this.emit({ id: sent.id, result: results[sent.method] ?? {}, ...(sent.sessionId ? { sessionId: sent.sessionId } : {}) });
    if (sent.method === "Page.navigate") this.emit({ method: "Page.loadEventFired", sessionId: "S1", params: {} });
  }
  close() {
    this.closed = true;
  }
}

const fetchMock = vi.fn();
let restoreEnv: () => void;

beforeEach(() => {
  restoreEnv = saveEnv("PORT");
  delete process.env.PORT;
  sockets = [];
  log = [];
  landed = "http://127.0.0.1/apps/dashboard/";
  shot = PNG.toString("base64");
  fail = null;
  fetchMock.mockReset();
  fetchMock.mockImplementation(async () => Response.json({ webSocketDebuggerUrl: "ws://192.0.2.9:9222/devtools/browser/abc-123" }));
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("WebSocket", FakeChrome);
});

afterEach(() => {
  restoreEnv();
  vi.unstubAllGlobals();
});

const methods = () => log.map((s) => s.method);
const sent = (method: string) => log.find((s) => s.method === method)!;
const REQ = { path: "/apps/dashboard/", width: 800, height: 600, dpr: 2 };

describe("renderFramePage", () => {
  it("draws the page in a throwaway context's minimized window, at the frame's size, and disposes of it", async () => {
    const png = await renderFramePage(REQ);
    expect(png?.equals(PNG)).toBe(true);
    expect(fetchMock).toHaveBeenCalledWith("http://127.0.0.1:18800/json/version", expect.anything());
    // The socket URL is rebuilt from the loopback endpoint, never taken from the answer.
    expect(sockets.map((s) => s.url)).toEqual(["ws://127.0.0.1:18800/devtools/browser/abc-123"]);
    expect(methods()).toEqual([
      "Target.createBrowserContext",
      "Browser.setDownloadBehavior",
      "Storage.setCookies",
      "Target.createTarget",
      "Target.attachToTarget",
      "Emulation.setDeviceMetricsOverride",
      "Page.enable",
      "Page.navigate",
      "Page.getNavigationHistory",
      "Page.captureScreenshot",
      "Target.disposeBrowserContext",
    ]);
    expect(sent("Target.createBrowserContext").params).toEqual({ disposeOnDetach: true });
    expect(sent("Browser.setDownloadBehavior").params).toEqual({ behavior: "deny", browserContextId: "CTX1" });
    expect(sent("Target.createTarget").params).toMatchObject({ browserContextId: "CTX1", newWindow: true, background: true, windowState: "minimized" });
    expect(sent("Emulation.setDeviceMetricsOverride")).toMatchObject({ sessionId: "S1", params: { width: 800, height: 600, deviceScaleFactor: 2, mobile: false } });
    expect(sent("Page.navigate")).toMatchObject({ sessionId: "S1", params: { url: "http://127.0.0.1/apps/dashboard/" } });
    expect(sent("Target.disposeBrowserContext").params).toEqual({ browserContextId: "CTX1" });
    expect(sockets[0].closed).toBe(true);
  });

  it("signs the context in with a session minted for this picture — the owner's, two minutes long — and nowhere else", async () => {
    await renderFramePage(REQ);
    const { browserContextId, cookies } = sent("Storage.setCookies").params as { browserContextId: string; cookies: Array<Record<string, unknown>> };
    expect(browserContextId).toBe("CTX1");
    expect(cookies).toHaveLength(1);
    expect(cookies[0]).toMatchObject({ name: "clawbox_session", url: "http://127.0.0.1/", httpOnly: true });
    const claims = readSessionClaims(String(cookies[0].value), "test-secret", 7);
    expect(claims).not.toBeNull();
    expect(claims?.u).toBeUndefined();
    expect(Number(claims?.exp) - Date.now() / 1000).toBeGreaterThan(100);
    expect(Number(claims?.exp) - Date.now() / 1000).toBeLessThanOrEqual(120);
  });

  it("keeps no picture of a page that landed somewhere the desktop does not frame (a session that did not take)", async () => {
    landed = "http://127.0.0.1/login?redirect=%2Fapps%2Fdashboard%2F";
    expect(await renderFramePage(REQ)).toBeNull();
    expect(methods()).not.toContain("Page.captureScreenshot");
    expect(methods().at(-1)).toBe("Target.disposeBrowserContext");
  });

  it("answers null for a screenshot that is not a PNG, a refused command, or a socket that closes under it — and still disposes", async () => {
    shot = Buffer.from("<html>").toString("base64");
    expect(await renderFramePage(REQ)).toBeNull();
    expect(methods().at(-1)).toBe("Target.disposeBrowserContext");

    log = [];
    shot = PNG.toString("base64");
    fail = "Target.createTarget";
    expect(await renderFramePage(REQ)).toBeNull();
    expect(methods().at(-1)).toBe("Target.disposeBrowserContext");

    log = [];
    fail = "Page.captureScreenshot";
    vi.stubGlobal(
      "WebSocket",
      class extends FakeChrome {
        send(data: string) {
          if ((JSON.parse(data) as Sent).method === "Page.captureScreenshot") {
            queueMicrotask(() => this.dispatchEvent(new Event("close")));
            return;
          }
          super.send(data);
        }
      },
    );
    expect(await renderFramePage(REQ)).toBeNull();
  });

  it("dials nothing for a path the desktop does not frame, and gives up quietly when no browser answers", async () => {
    expect(await renderFramePage({ ...REQ, path: "/setup-api/kv" })).toBeNull();
    expect(await renderFramePage({ ...REQ, path: "http://evil.example/apps/x/" })).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
    fetchMock.mockRejectedValue(new TypeError("connect ECONNREFUSED"));
    expect(await renderFramePage(REQ)).toBeNull();
    fetchMock.mockImplementation(async () => Response.json({ webSocketDebuggerUrl: "ws://127.0.0.1:18800/devtools/page/../browser/x y" }));
    expect(await renderFramePage(REQ)).toBeNull();
    expect(sockets).toEqual([]);
  });

  it("draws nothing for a desktop that gave up before its turn came", async () => {
    const gone = new AbortController();
    gone.abort();
    expect(await renderFramePage(REQ, gone.signal)).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(sockets).toEqual([]);
  });

  it("draws one picture at a time", async () => {
    const both = await Promise.all([renderFramePage(REQ), renderFramePage({ ...REQ, path: "/app/todo-list" })]);
    expect(both.every((png) => png?.equals(PNG))).toBe(true);
    const order = methods();
    expect(order.indexOf("Target.disposeBrowserContext")).toBeLessThan(order.lastIndexOf("Target.createBrowserContext"));
  });
});
