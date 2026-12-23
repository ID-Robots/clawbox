import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "fs";
import http from "http";
import net from "net";
import os from "os";
import path from "path";

/**
 * The Agent Browser's screens and tabs (TASK-3885): `/setup-api/vnc/screens`
 * (the list), `/tabs`, `/activate` and `/password`. The browser on each screen
 * is a stand-in speaking Chromium's debugging HTTP (`/json/list`,
 * `/json/activate/<id>`) and each extra screen's VNC server a bare listener,
 * so what is proved here is what the routes do with what they find.
 */

const h = vi.hoisted(() => ({
  person: vi.fn(async (): Promise<{ username: string; isOwner: boolean } | null> => null),
  orgMode: vi.fn(async (): Promise<boolean | null> => false),
  mainCdp: 0,
  desktopPids: [4242] as number[],
  /** The process listening on the main port, as `ss` names it. */
  portOwner: 4242 as number | null,
  runPages: [] as Array<{ id: string; runId: string; page: unknown }>,
}));
vi.mock("@/lib/owner-session", () => ({ personSession: h.person }));
vi.mock("@/lib/org-mode-server", () => ({ readOrgModeStrict: h.orgMode }));
vi.mock("@/lib/mcp-token", () => ({ verifyMcpBearer: (value: string) => value === "Bearer agent-token" }));
vi.mock("@/lib/desktop-browser-config", () => ({ readDesktopBrowserConfig: async () => ({ cdpPort: h.mainCdp }) }));
vi.mock("@/lib/process-match", () => ({ findClawboxBrowserPids: async () => h.desktopPids }));
vi.mock("@/lib/cdp-probe", () => ({ portOwnerPid: async () => h.portOwner }));
vi.mock("@/lib/browser-sessions", () => ({ runWindowPages: () => h.runPages }));

interface Cdp {
  port: number;
  server: http.Server;
  activated: string[];
  /** What the browser lists, in Chromium's own shape (with the URLs a client must never see). */
  targets: Array<Record<string, unknown>>;
}

function target(port: number, id: string, type: string, url: string, title: string) {
  return {
    id,
    type,
    url,
    title,
    description: "",
    devtoolsFrontendUrl: `https://frontend.invalid/inspector.html?ws=127.0.0.1:${port}/devtools/page/${id}`,
    webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/${id}`,
  };
}

function startCdp(prefix: string): Promise<Cdp> {
  return new Promise((resolve) => {
    const cdp = { activated: [] as string[], targets: [] as Array<Record<string, unknown>> } as Cdp;
    cdp.server = http.createServer((req, res) => {
      if (req.url === "/json/list") {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(cdp.targets));
      } else if (req.url?.startsWith("/json/activate/")) {
        cdp.activated.push(decodeURIComponent(req.url.slice("/json/activate/".length)));
        res.end("Target activated");
      } else {
        res.statusCode = 404;
        res.end();
      }
    });
    cdp.server.listen(0, "127.0.0.1", () => {
      cdp.port = (cdp.server.address() as net.AddressInfo).port;
      cdp.targets = [
        target(cdp.port, `${prefix}PAGE1`, "page", "https://example.org/docs", "Docs"),
        target(cdp.port, `${prefix}PAGE2`, "page", "https://example.com/", ""),
        target(cdp.port, `${prefix}DEVTOOLS`, "page", "devtools://devtools/bundled/inspector.html", "DevTools"),
        target(cdp.port, `${prefix}EXTPAGE`, "page", "chrome-extension://abcdefghijklmnop/popup.html", "An extension"),
        target(cdp.port, `${prefix}WORKER`, "service_worker", "https://example.org/sw.js", "Service Worker"),
        target(cdp.port, `${prefix}UI`, "browser_ui", "chrome://omnibox-popup.top-chrome/", "Omnibox Popup"),
        target(cdp.port, `${prefix}BG`, "background_page", "chrome-extension://abcdefghijklmnop/bg.html", "bg"),
      ];
      resolve(cdp);
    });
  });
}

function listener(): Promise<net.Server> {
  return new Promise((resolve) => {
    const server = net.createServer((s) => s.destroy());
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

let main: Cdp;
let extra: Cdp;
let vnc: net.Server;
let deadPort: number;
let root: string;
let passwordFile: string;
let ports: { vnc: number; cdp: number };

const OWNER = { username: "clawbox", isOwner: true };
const STAFF = { username: "carol", isOwner: false };
const ORIGIN = { host: "box.local", origin: "http://box.local" };

function get(route: string, query = "", headers: Record<string, string> = {}) {
  return new Request(`http://box.local/setup-api/vnc/screens${route}${query}`, { headers: { host: "box.local", ...headers } });
}

function post(route: string, body: unknown, headers: Record<string, string> = ORIGIN) {
  return new Request(`http://box.local/setup-api/vnc/screens${route}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

async function routes() {
  return {
    list: (await import("@/app/setup-api/vnc/screens/route")).GET,
    tabs: (await import("@/app/setup-api/vnc/screens/tabs/route")).GET,
    activate: (await import("@/app/setup-api/vnc/screens/activate/route")).POST,
    password: (await import("@/app/setup-api/vnc/screens/password/route")).POST,
  };
}

beforeAll(async () => {
  main = await startCdp("M");
  extra = await startCdp("X");
  vnc = await listener();
  const dead = await listener();
  deadPort = (dead.address() as net.AddressInfo).port;
  await new Promise((r) => dead.close(r));
  h.mainCdp = main.port;
  ports = { vnc: (vnc.address() as net.AddressInfo).port, cdp: extra.port };

  root = fs.mkdtempSync(path.join(os.tmpdir(), "clawbox-screens-routes-"));
  passwordFile = path.join(root, "vncpass");
  fs.writeFileSync(passwordFile, "s3cret88\n", { mode: 0o600 });
  const dir = path.join(root, "screens");
  fs.mkdirSync(dir, { mode: 0o700 });
  const write = (id: string, data: Record<string, unknown>) =>
    fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({ id, label: `Screen ${id}`, display: ":121", ...data }), { mode: 0o600 });
  write("demo", { vncPort: ports.vnc, cdpPort: ports.cdp, passwordFile });
  write("gone", { vncPort: deadPort, cdpPort: deadPort + 1 });
  vi.stubEnv("CLAWBOX_SCREENS_DIR", dir);
});

afterAll(async () => {
  vi.unstubAllEnvs();
  await Promise.all([main.server, extra.server, vnc].map((s) => new Promise((r) => s.close(r))));
  fs.rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  h.person.mockResolvedValue(OWNER);
  h.orgMode.mockResolvedValue(false);
  h.runPages = [];
  h.desktopPids = [4242];
  h.portOwner = 4242;
  main.activated.length = 0;
  extra.activated.length = 0;
  vi.stubEnv("CLAWBOX_SCREENS_DIR", path.join(root, "screens"));
});

describe("who may ask", () => {
  it("refuses a caller with no session on the list, the tabs, activate and the password", async () => {
    h.person.mockResolvedValue(null);
    const r = await routes();
    expect((await r.list(get(""))).status).toBe(401);
    expect((await r.tabs(get("/tabs", "?screen=main"))).status).toBe(401);
    expect((await r.activate(post("/activate", { screen: "main", tab: "MPAGE1" }))).status).toBe(401);
    expect((await r.password(post("/password", { screen: "demo" }))).status).toBe(401);
    expect(main.activated).toEqual([]);
  });

  it("refuses the assistant's MCP bearer on all four — it is not a person", async () => {
    h.person.mockResolvedValue(null);
    const r = await routes();
    const bearer = { authorization: "Bearer agent-token" };
    expect((await r.list(get("", "", bearer))).status).toBe(403);
    expect((await r.tabs(get("/tabs", "?screen=main", bearer))).status).toBe(403);
    expect((await r.activate(post("/activate", { screen: "main", tab: "MPAGE1" }, { ...ORIGIN, ...bearer }))).status).toBe(403);
    const asked = await r.password(post("/password", { screen: "demo" }, { ...ORIGIN, ...bearer }));
    expect(asked.status).toBe(403);
    expect(JSON.stringify(await asked.json())).not.toContain("s3cret");
    expect(main.activated).toEqual([]);
  });

  it("refuses a member of staff on an organisation box on all four, also when the switch cannot be read", async () => {
    h.person.mockResolvedValue(STAFF);
    const r = await routes();
    for (const org of [true, null]) {
      h.orgMode.mockResolvedValue(org);
      expect((await r.list(get(""))).status).toBe(403);
      expect((await r.tabs(get("/tabs", "?screen=main"))).status).toBe(403);
      expect((await r.activate(post("/activate", { screen: "main", tab: "MPAGE1" }))).status).toBe(403);
      const asked = await r.password(post("/password", { screen: "demo" }));
      expect(asked.status).toBe(403);
      expect(JSON.stringify(await asked.json())).not.toContain("s3cret");
    }
    expect(main.activated).toEqual([]);
  });

  it("lets any signed-in person in on a home box, and the owner on an organisation box", async () => {
    const r = await routes();
    h.person.mockResolvedValue(STAFF);
    expect((await r.list(get(""))).status).toBe(200);
    expect((await r.tabs(get("/tabs", "?screen=main"))).status).toBe(200);
    h.person.mockResolvedValue(OWNER);
    h.orgMode.mockResolvedValue(true);
    expect((await r.list(get(""))).status).toBe(200);
  });

  it("refuses a state-changing request from another origin", async () => {
    const r = await routes();
    const foreign = { host: "box.local", origin: "https://other.example" };
    const activated = await r.activate(post("/activate", { screen: "main", tab: "MPAGE1" }, foreign));
    expect(activated.status).toBe(403);
    expect(await activated.json()).toMatchObject({ code: "cross_origin" });
    expect((await r.password(post("/password", { screen: "demo" }, foreign))).status).toBe(403);
    expect(main.activated).toEqual([]);
  });
});

describe("the screen list", () => {
  it("lists the main screen first, then every extra screen that is up — and skips one whose VNC port does not answer", async () => {
    const body = await (await (await routes()).list(get(""))).json();
    expect(body.screens).toEqual([
      { id: "main", main: true, label: "", until: null, hasPassword: false },
      { id: "demo", main: false, label: "Screen demo", until: null, hasPassword: true },
    ]);
  });

  it("is only the main screen on a box with none registered", async () => {
    vi.stubEnv("CLAWBOX_SCREENS_DIR", path.join(root, "nothing-here"));
    const body = await (await (await routes()).list(get(""))).json();
    expect(body.screens).toEqual([{ id: "main", main: true, label: "", until: null, hasPassword: false }]);
  });

  it("never sends a port, a debugging address or a password to the client — on any of the routes", async () => {
    h.runPages = [{ id: "browser-1", runId: "run-1", page: { title: async () => "Run page", url: () => "https://example.net/", isClosed: () => false, bringToFront: async () => {} } }];
    const r = await routes();
    const answers = [
      await (await r.list(get(""))).text(),
      await (await r.tabs(get("/tabs", "?screen=main"))).text(),
      await (await r.tabs(get("/tabs", "?screen=demo"))).text(),
      await (await r.password(post("/password", { screen: "main" }))).text(),
      await (await r.activate(post("/activate", { screen: "demo", tab: "XPAGE1" }))).text(),
    ];
    for (const text of answers) {
      for (const secret of [ports.vnc, ports.cdp, main.port, "ws://", "devtoolsFrontendUrl", "webSocketDebuggerUrl", "127.0.0.1", "vncPort", "cdpPort", "passwordFile", "s3cret", "vncpass"]) {
        expect(text).not.toContain(String(secret));
      }
    }
  });
});

describe("the tabs", () => {
  it("lists the real pages of the main screen's browser, the one in front first, and nothing else", async () => {
    const body = await (await (await routes()).tabs(get("/tabs", "?screen=main"))).json();
    expect(body.tabs).toEqual([
      { id: "MPAGE1", title: "Docs", url: "https://example.org/docs", front: true, run: false },
      { id: "MPAGE2", title: "https://example.com/", url: "https://example.com/", front: false, run: false },
    ]);
  });

  it.each([
    ["the desktop's is closed", [], 5151],
    ["the desktop's is open without remote debugging", [4242], 5151],
    ["nobody can say who listens", [4242], null],
  ])("neither lists nor activates the pages of a hidden browser that holds the main port while %s", async (_when, pids, owner) => {
    h.desktopPids = pids;
    h.portOwner = owner;
    const r = await routes();
    expect((await (await r.tabs(get("/tabs", "?screen=main"))).json()).tabs).toEqual([]);
    expect((await r.activate(post("/activate", { screen: "main", tab: "MPAGE1" }))).status).toBe(404);
    expect(main.activated).toEqual([]);
    // An extra screen's browser is its own.
    expect((await (await r.tabs(get("/tabs", "?screen=demo"))).json()).tabs).toHaveLength(2);
  });

  it("lists a coding run's visible pages on the main screen, marked, and not on an extra one", async () => {
    h.runPages = [{ id: "browser-7", runId: "run-9", page: { title: async () => "Run page", url: () => "https://example.net/", isClosed: () => false, bringToFront: async () => {} } }];
    const r = await routes();
    const onMain = (await (await r.tabs(get("/tabs", "?screen=main"))).json()).tabs;
    expect(onMain.at(-1)).toEqual({ id: "run:browser-7", title: "Run page", url: "https://example.net/", front: false, run: true });
    const onDemo = (await (await r.tabs(get("/tabs", "?screen=demo"))).json()).tabs;
    expect(onDemo.map((t: { id: string }) => t.id)).toEqual(["XPAGE1", "XPAGE2"]);
  });

  it("falls back to the address when a run's page does not answer for its title", async () => {
    h.runPages = [{ id: "browser-8", runId: "run-9", page: { title: () => new Promise<string>(() => {}), url: () => "https://example.net/busy", isClosed: () => false, bringToFront: async () => {} } }];
    const body = await (await (await routes()).tabs(get("/tabs", "?screen=main"))).json();
    expect(body.tabs.at(-1)).toMatchObject({ title: "https://example.net/busy", run: true });
  }, 10_000);

  it("answers 404 for an id that names no screen that is up", async () => {
    const r = await routes();
    for (const screen of ["nope", "gone", "../demo", "DEMO", "", "demo/..", "a".repeat(80)]) {
      const res = await r.tabs(get("/tabs", `?screen=${encodeURIComponent(screen)}`));
      expect(res.status).toBe(404);
      expect(await res.json()).toMatchObject({ code: "screen_gone" });
    }
    expect((await r.tabs(get("/tabs"))).status).toBe(404);
  });
});

describe("bringing a tab to the front", () => {
  it("activates a listed tab on the browser of the screen that was named — and only there", async () => {
    const r = await routes();
    expect((await r.activate(post("/activate", { screen: "main", tab: "MPAGE2" }))).status).toBe(200);
    expect(main.activated).toEqual(["MPAGE2"]);
    expect((await r.activate(post("/activate", { screen: "demo", tab: "XPAGE2" }))).status).toBe(200);
    expect(extra.activated).toEqual(["XPAGE2"]);
    expect(main.activated).toEqual(["MPAGE2"]);
  });

  it("refuses a tab the screen does not list: another screen's, a DevTools window, an extension page, an invented id", async () => {
    const r = await routes();
    const attempts: Array<[string, string]> = [
      ["demo", "MPAGE1"],
      ["main", "XPAGE1"],
      ["main", "MDEVTOOLS"],
      ["main", "MEXTPAGE"],
      ["main", "MWORKER"],
      ["main", "../json/close/MPAGE1"],
      ["main", "run:browser-404"],
      ["demo", "run:browser-1"],
      ["main", ""],
    ];
    for (const [screen, tab] of attempts) {
      const res = await r.activate(post("/activate", { screen, tab }));
      expect(res.status, `${screen} ${tab}`).toBe(404);
      expect(await res.json()).toMatchObject({ code: "tab_gone" });
    }
    expect((await r.activate(post("/activate", { screen: "nope", tab: "MPAGE1" }))).status).toBe(404);
    expect((await r.activate(post("/activate", "not an object"))).status).toBe(404);
    expect(main.activated).toEqual([]);
    expect(extra.activated).toEqual([]);
  });

  it("brings a run's page forward through its own handle and touches nothing else of its session", async () => {
    const touched: string[] = [];
    const page = {
      title: async () => "Run page",
      url: () => "https://example.net/",
      isClosed: () => false,
      bringToFront: async () => { touched.push("bringToFront"); },
      close: async () => { touched.push("close"); },
      goto: async () => { touched.push("goto"); },
    };
    h.runPages = [{ id: "browser-3", runId: "run-9", page }];
    const res = await (await routes()).activate(post("/activate", { screen: "main", tab: "run:browser-3" }));
    expect(res.status).toBe(200);
    expect(touched).toEqual(["bringToFront"]);
    expect(main.activated).toEqual([]);
  });

  it("answers failed, not never, for a run's page that does not come forward", async () => {
    const stuck = { title: async () => "Stuck", url: () => "https://example.net/", isClosed: () => false, bringToFront: () => new Promise<void>(() => {}) };
    h.runPages = [{ id: "browser-5", runId: "run-9", page: stuck }];
    const res = await (await routes()).activate(post("/activate", { screen: "main", tab: "run:browser-5" }));
    expect(res.status).toBe(502);
    expect((await res.json()).code).toBe("activate_failed");
  });
});

describe("a screen's password", () => {
  it("is handed to a person who may watch, in a body that is never cached — and null for a screen without one", async () => {
    const r = await routes();
    const res = await r.password(post("/password", { screen: "demo" }));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ password: "s3cret88" });
    expect(await (await r.password(post("/password", { screen: "main" }))).json()).toEqual({ password: null });
  });

  it("is not handed out for an unknown screen or one that is down", async () => {
    const r = await routes();
    for (const screen of ["nope", "gone", "../demo", undefined]) {
      expect((await r.password(post("/password", { screen }))).status).toBe(404);
    }
  });
});
