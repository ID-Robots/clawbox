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

const h = vi.hoisted(() => ({
  generation: async () => 7,
  /** What a host name resolves to on this fake network; a name not here does not resolve. */
  dns: {} as Record<string, string[]>,
}));
vi.mock("node:dns/promises", async (orig) => ({
  ...(await orig<typeof import("node:dns/promises")>()),
  lookup: async (name: string) => {
    const addresses = h.dns[name];
    if (!addresses) throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${name}`), { code: "ENOTFOUND" });
    return addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
  },
}));
vi.mock("@/lib/auth", async (orig) => ({
  ...(await orig<typeof import("@/lib/auth")>()),
  getSessionSigningSecret: async () => "test-secret",
  getSessionGeneration: () => h.generation(),
}));
vi.mock("@/lib/desktop-browser-config", async (orig) => ({
  ...(await orig<typeof import("@/lib/desktop-browser-config")>()),
  readDesktopBrowserConfig: async () => ({ cdpPort: 18800 }),
}));

import net from "node:net";
import os from "node:os";
import { renderFramePage } from "@/lib/screenshot-frame-render";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7, 7]);

type Sent = { id: number; method: string; params: Record<string, unknown>; sessionId?: string };
let sockets: FakeChrome[];
let log: Sent[];
/** Where the page lands; null: where it was sent. */
let landed: string | null;
let shot: string;
let fail: string | null;
/** What the page asks for once navigated, each paused for the guard. */
let requests: string[];
/** A frame of the page's own target that attaches, held until it is guarded. */
let child: string | null;
let childType: string;
let childRefuses: boolean;
let loads: boolean;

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
    if (sent.sessionId === child && childRefuses && sent.method === "Fetch.enable") return this.emit({ id: sent.id, error: { message: "refused" } });
    if (sent.method === fail) return this.emit({ id: sent.id, error: { message: `${fail} refused` } });
    const results: Record<string, unknown> = {
      "Target.createBrowserContext": { browserContextId: "CTX1" },
      "Target.createTarget": { targetId: "T1" },
      "Target.attachToTarget": { sessionId: "S1" },
      "Page.navigate": { frameId: "T1" },
      "Page.getNavigationHistory": { currentIndex: 1, entries: [{ url: "about:blank" }, { url: landed ?? log.findLast((s) => s.method === "Page.navigate")?.params.url }] },
      "Page.captureScreenshot": { data: shot },
    };
    this.emit({ id: sent.id, result: results[sent.method] ?? {}, ...(sent.sessionId ? { sessionId: sent.sessionId } : {}) });
    if (sent.method !== "Page.navigate") return;
    requests.forEach((url, i) => this.emit({ method: "Fetch.requestPaused", sessionId: "S1", params: { requestId: `R${i}`, request: { url } } }));
    if (child) this.emit({ method: "Target.attachedToTarget", sessionId: "S1", params: { sessionId: child, targetInfo: { type: childType } } });
    if (loads) this.emit({ method: "Page.loadEventFired", sessionId: "S1", params: {} });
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
  landed = null;
  shot = PNG.toString("base64");
  fail = null;
  requests = [];
  child = null;
  childType = "iframe";
  childRefuses = false;
  h.dns = { "cdn.example": ["93.184.215.14"] };
  loads = true;
  h.generation = async () => 7;
  fetchMock.mockReset();
  fetchMock.mockImplementation(async () => Response.json({ webSocketDebuggerUrl: "ws://192.0.2.9:9222/devtools/browser/abc-123" }));
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("WebSocket", FakeChrome);
});

afterEach(() => {
  restoreEnv();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const methods = () => log.map((s) => s.method);
/** The guard's answer to each paused request, in request order (a name's answer waits for its lookup). */
const verdicts = () =>
  log
    .filter((s) => s.method === "Fetch.continueRequest" || s.method === "Fetch.failRequest")
    .map((s) => [s.params.requestId, s.method, s.sessionId])
    .sort((a, b) => Number(String(a[0]).slice(1)) - Number(String(b[0]).slice(1)));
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
      "Fetch.enable",
      "Target.setAutoAttach",
      "Page.navigate",
      "Page.getNavigationHistory",
      "Page.captureScreenshot",
      "Target.disposeBrowserContext",
    ]);
    expect(sent("Target.createBrowserContext").params).toEqual({
      disposeOnDetach: true,
      proxyServer: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+$/),
      proxyBypassList: "*;<-loopback>;127.0.0.1:80",
    });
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

  it("refuses, before it leaves the browser, any request for the box's host on another port or scheme — the cookie would go with it", async () => {
    requests = [
      "http://127.0.0.1/apps/dashboard/",
      "http://127.0.0.1:80/apps/dashboard/app.js",
      "http://127.0.0.1:9999/collect",
      "https://127.0.0.1/",
      "http://cdn.example/font.woff2",
      "chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/index.html",
    ];
    expect((await renderFramePage(REQ))?.equals(PNG)).toBe(true);
    expect(verdicts()).toEqual([
      ["R0", "Fetch.continueRequest", "S1"],
      ["R1", "Fetch.continueRequest", "S1"],
      ["R2", "Fetch.failRequest", "S1"],
      ["R3", "Fetch.failRequest", "S1"],
      ["R4", "Fetch.continueRequest", "S1"],
      ["R5", "Fetch.continueRequest", "S1"],
    ]);
    expect(sent("Fetch.failRequest").params).toEqual({ requestId: "R2", errorReason: "BlockedByClient" });
    // Held from the first request: the guard is on before the page is asked for.
    expect(methods().indexOf("Fetch.enable")).toBeLessThan(methods().indexOf("Page.navigate"));
    expect(sent("Fetch.enable").params).toEqual({ patterns: [{ urlPattern: "*", requestStage: "Request" }] });
  });

  it("refuses, on any origin but the framed one, the box itself and the hosts of its networks — by address, by name, or by what a name resolves to", async () => {
    vi.spyOn(os, "networkInterfaces").mockReturnValue({
      lo: [{ address: "127.0.0.1", netmask: "255.0.0.0", family: "IPv4", mac: "00:00:00:00:00:00", internal: true, cidr: "127.0.0.1/8" }],
      eth0: [{ address: "203.0.113.7", netmask: "255.255.255.0", family: "IPv4", mac: "02:00:00:00:00:01", internal: false, cidr: "203.0.113.7/24" }],
    });
    h.dns = { "cdn.example": ["93.184.215.14"], "rebind.example": ["93.184.215.15", "127.0.0.1"], "lan.example": ["192.168.1.20"] }; // public-hygiene: allow private ranges the guard must refuse
    const refused = [
      "http://localhost:18789/",
      "http://app.localhost/",
      "http://127.0.0.2:9119/api/model/info",
      "http://[::1]:3000/",
      "http://[::ffff:127.0.0.1]:3000/",
      "http://0x7f.1:8080/",
      "http://clawbox.local/setup-api/kv",
      "ws://clawbox.local/ws",
      "http://203.0.113.7:3000/",
      "http://192.168.1.1/", // public-hygiene: allow private ranges the guard must refuse
      "http://10.0.0.5/", // public-hygiene: allow private ranges the guard must refuse
      "http://172.20.0.1/", // public-hygiene: allow private ranges the guard must refuse
      "http://100.100.100.100/",
      "http://169.254.169.254/latest/meta-data/",
      "http://[fd00::1]/", // public-hygiene: allow private ranges the guard must refuse
      "http://[fe80::1]/", // public-hygiene: allow private ranges the guard must refuse
      "http://router/",
      "http://rebind.example/",
      "http://lan.example/",
      "http://gone.example/",
    ];
    const allowed = ["http://127.0.0.1/apps/dashboard/data.json", "https://cdn.example/app.css", "http://203.0.113.8/logo.png", "data:image/png;base64,AAAA"];
    requests = [...refused, ...allowed];
    expect((await renderFramePage(REQ))?.equals(PNG)).toBe(true);
    const answers = verdicts().map(([id, method]) => `${requests[Number(String(id).slice(1))]} ${method}`);
    expect(answers).toEqual([...refused.map((url) => `${url} Fetch.failRequest`), ...allowed.map((url) => `${url} Fetch.continueRequest`)]);
  });

  it("gives the context a proxy that drops every connection — for loopback, the framed origin aside — and closes it with the picture", async () => {
    let port = 0;
    let during: string | null = null;
    vi.stubGlobal(
      "WebSocket",
      class extends FakeChrome {
        send(data: string) {
          const msg = JSON.parse(data) as Sent;
          if (msg.method === "Target.createBrowserContext") port = Number(new URL(String(msg.params.proxyServer)).port);
          if (msg.method !== "Page.captureScreenshot") return super.send(data);
          // A WebSocket's handshake sent through the proxy: nothing comes back but the close.
          const socket = net.connect(port, "127.0.0.1", () => socket.write("CONNECT 127.0.0.1:3000 HTTP/1.1\r\n\r\n"));
          let answer = "";
          socket.on("data", (chunk) => (answer += chunk));
          socket.on("close", () => {
            during = `closed, answered "${answer}"`;
            super.send(data);
          });
        }
      },
    );
    expect((await renderFramePage(REQ))?.equals(PNG)).toBe(true);
    expect(during).toBe('closed, answered ""');
    const after = await new Promise<string>((resolve) => net.connect(port, "127.0.0.1").on("error", (e: NodeJS.ErrnoException) => resolve(String(e.code))).on("connect", () => resolve("connected")));
    expect(after).toBe("ECONNREFUSED");
  });

  it("lets a dedicated worker run once its own workers are held — its requests are the page's, judged above — though it has no Fetch domain", async () => {
    child = "W1";
    childType = "worker";
    childRefuses = true;
    requests = ["http://127.0.0.1:18789/from-the-worker"];
    expect((await renderFramePage(REQ))?.equals(PNG)).toBe(true);
    expect(log.filter((s) => s.sessionId === "W1").map((s) => s.method)).toEqual(["Fetch.enable", "Target.setAutoAttach", "Runtime.runIfWaitingForDebugger"]);
    expect(log.find((s) => s.sessionId === "W1" && s.method === "Target.setAutoAttach")?.params).toEqual({ autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
    expect(verdicts()).toEqual([["R0", "Fetch.failRequest", "S1"]]);
  });

  it("keeps no picture of a page that landed on another app, web app or file than the window asked for", async () => {
    for (const [path, to, kept] of [
      ["/apps/dashboard/", "http://127.0.0.1/apps/dashboard/login?next=%2F", true],
      ["/apps/dashboard/", "http://127.0.0.1/apps/bank/", false],
      ["/apps/dashboard/", "http://127.0.0.1/setup-api/files/Documents/tax.pdf", false],
      ["/apps/dashboard/", "http://127.0.0.1/app/dashboard", false],
      ["/setup-api/webapps?app=todo", "http://127.0.0.1/setup-api/webapps?app=todo&page=2", true],
      ["/setup-api/webapps?app=todo", "http://127.0.0.1/setup-api/webapps?app=bank", false],
      ["/setup-api/files/Documents/report.pdf", "http://127.0.0.1/setup-api/files/Documents/report.pdf", true],
      ["/setup-api/files/Documents/report.pdf", "http://127.0.0.1/setup-api/files/Documents/tax.pdf", false],
      ["/app/todo-list", "http://127.0.0.1/app/notes", false],
    ] as const) {
      landed = to;
      log = [];
      expect((await renderFramePage({ ...REQ, path }))?.equals(PNG) ?? false, `${path} -> ${to}`).toBe(kept);
      expect(methods().includes("Page.captureScreenshot"), `${path} -> ${to}`).toBe(kept);
    }
  }, 20_000);

  it("guards every frame the page opens before letting it run, and never runs one it could not guard", async () => {
    child = "C1";
    await renderFramePage(REQ);
    expect(log.filter((s) => s.sessionId === "C1").map((s) => s.method)).toEqual(["Fetch.enable", "Target.setAutoAttach", "Runtime.runIfWaitingForDebugger"]);
    expect(sent("Target.setAutoAttach").params).toEqual({ autoAttach: true, waitForDebuggerOnStart: true, flatten: true });

    log = [];
    childRefuses = true;
    await renderFramePage(REQ);
    expect(log.filter((s) => s.sessionId === "C1").map((s) => s.method)).toEqual(["Fetch.enable"]);
  });

  it("closes the proxy when the DevTools socket went away under the picture: the cleanup does not wait on it", async () => {
    let port = 0;
    vi.stubGlobal(
      "WebSocket",
      class extends FakeChrome {
        gone = false;
        send(data: string) {
          // A closed socket drops what is sent to it and answers nothing.
          if (this.gone) return;
          const msg = JSON.parse(data) as Sent;
          if (msg.method === "Target.createBrowserContext") port = Number(new URL(String(msg.params.proxyServer)).port);
          if (msg.method !== "Page.captureScreenshot") return super.send(data);
          this.gone = true;
          queueMicrotask(() => this.dispatchEvent(new Event("close")));
        }
      },
    );
    expect(await renderFramePage(REQ)).toBeNull();
    const after = await new Promise<string>((resolve) => net.connect(port, "127.0.0.1").on("error", (e: NodeJS.ErrnoException) => resolve(String(e.code))).on("connect", () => resolve("connected")));
    expect(after).toBe("ECONNREFUSED");
  });

  it("keeps no picture of a page that never finished loading", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    loads = false;
    const png = renderFramePage(REQ);
    await vi.advanceTimersByTimeAsync(6_100);
    expect(await png).toBeNull();
    expect(methods()).not.toContain("Page.captureScreenshot");
    expect(methods().at(-1)).toBe("Target.disposeBrowserContext");
  });

  it("still keeps to the deadline when it passes while the session is being minted", async () => {
    const deadline = new AbortController();
    vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    h.generation = async () => {
      deadline.abort();
      return 7;
    };
    expect(await renderFramePage(REQ)).toBeNull();
  });

  it("draws one picture at a time", async () => {
    const both = await Promise.all([renderFramePage(REQ), renderFramePage({ ...REQ, path: "/app/todo-list" })]);
    expect(both.every((png) => png?.equals(PNG))).toBe(true);
    const order = methods();
    expect(order.indexOf("Target.disposeBrowserContext")).toBeLessThan(order.lastIndexOf("Target.createBrowserContext"));
  });
});
