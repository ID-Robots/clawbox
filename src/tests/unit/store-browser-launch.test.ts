/**
 * Real package -> Store installer -> native registration -> persisted preferences.
 * Optional headless pass mounts the actual desktop/AppStore, backed by these
 * APIs, and uses the committed Gotify gateway with an isolated storage client.
 * No owner state, service manager, remote Store, or browser profile is used.
 * CLAWBOX_STORE_BROWSER_TEST=1 enables that pass; PLAYWRIGHT_CHROMIUM_EXECUTABLE
 * may select an already installed browser. Missing browsers fail, never install.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import http from "node:http";
import { EventEmitter, once } from "node:events";
import { pipeline } from "node:stream";
import { runInNewContext } from "node:vm";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import type { AddressInfo } from "node:net";
import { packTarGz, type TarEntry } from "@/lib/tar-gz";
import { parseClawboxManifest, type ClawboxManifest } from "@/lib/clawbox-manifest";
import { WEBAPP_IFRAME_SANDBOX, isProxiedAppUrl } from "@/lib/webapp-sandbox";
import type { ClawboxStoreApp } from "@/lib/store-install";
import { webappWindowLaunch, type InstalledMeta } from "@/lib/store-categories";

const fixture = vi.hoisted(() => ({ projects: "" }));
vi.mock("@/lib/coding-agent", () => ({ ensureProjectFolder: async () => fixture.projects }));
vi.mock("@/lib/project-import", () => ({
  ensureRepository: async () => ({ initialized: true, detail: null }),
  freeBytes: async () => null, IMPORT_FREE_RESERVE_BYTES: 0,
}));
vi.mock("@/lib/harness/credentials", () => ({
  resolveClawaiEntitlementToken: async () => "claw_test_0123456789abcdef",
  CLAWBOX_AI_PROXY_URL: "https://store.invalid/api/ai",
}));
vi.mock("@/lib/webapp-icon", async (original) => ({
  ...await original<typeof import("@/lib/webapp-icon")>(),
  ensureWebappIcon: async () => "skipped",
}));
// The HTTP fixture stands at the authenticated boundary. Auth tests stay in
// the existing route suites; no live middleware or owner session is bypassed.
vi.mock("@/lib/openclaw-apps-server", () => ({ openclawAppsGuard: async () => null }));
const notices = vi.hoisted(() => [] as Record<string, unknown>[]);
vi.mock("@/lib/pending-actions", () => ({ pushPendingAction: async (a: Record<string, unknown>) => { notices.push(a); return a; } }));
const startFixture = vi.hoisted(() => vi.fn());
vi.mock("@/lib/app-server-start", async (original) => ({
  ...await original<typeof import("@/lib/app-server-start")>(),
  // Only process supervision is replaced. The child listens from the actual
  // extracted project folder; registerServerApp still checks its real owner.
  registerOrStartServerApp: async (input: { id: string; directory: string; manifest: ClawboxManifest }) => {
    await startFixture(input);
    return (await import("@/lib/app-proxy")).registerServerApp(input);
  },
}));

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
let root: string;
let installer: typeof import("@/lib/store-install");
let registry: typeof import("@/lib/app-proxy");
let config: typeof import("@/lib/config-store");
const packages = new Map<string, { listing: ClawboxStoreApp; bytes: Buffer }>();
const children = new Map<string, ChildProcess>();
const nativeFetch = globalThis.fetch;
let gatewaySource: string;
let jellyfinSource: string;
let icon: Buffer;

async function listen(server: http.Server): Promise<string> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
async function close(server: http.Server) {
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => server.close(e => e ? reject(e) : resolve()));
}
async function stop(id: string) {
  const child = children.get(id);
  if (!child) return;
  try {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill("SIGTERM");
      await exited;
    }
  } finally {
    children.delete(id);
  }
}

// Execute the reference's actual functions with isolated dependencies. This
// covers launcher logic, not the unavailable original Jellyfin runtime/package.
function section(source: string, start: string, end: string) {
  const from = source.indexOf(start);
  const until = source.indexOf(end, from);
  expect(from).toBeGreaterThanOrEqual(0);
  expect(until).toBeGreaterThan(from);
  return source.slice(from, until);
}

async function within<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Fixture operation did not finish")), 2000);
    })]);
  } finally { clearTimeout(timer!); }
}

async function referenceProxy(handler: http.RequestListener) {
  const backend = http.createServer(handler);
  const backendURL = await listen(backend);
  const context = { http, pipeline, track: (server: http.Server) => server,
    prefix: "/apps/jellyfin-clawbox", backendPort: Number(new URL(backendURL).port), localPort: 0, localOrigin: "" };
  const local = runInNewContext(
    section(jellyfinSource, "function hostAllowed", "function track") +
    section(jellyfinSource, "function allowed", "local.on('upgrade'") + "\nlocal;", context,
  ) as http.Server;
  context.localOrigin = await listen(local);
  context.localPort = Number(new URL(context.localOrigin).port);
  return { origin: context.localOrigin, close: async () => { await close(local); await close(backend); } };
}

function request(origin: string, target: string, headers: http.OutgoingHttpHeaders = {}) {
  return within(new Promise<{ status: number; body: string; complete: boolean; headers: http.IncomingHttpHeaders }>((resolve, reject) => {
    const req = http.get(origin, { path: target, headers }, response => {
      let body = "";
      response.on("data", chunk => { body += chunk; });
      // A truncated upstream must close this response, rather than leave it open.
      response.on("error", () => {});
      response.on("close", () => resolve({ status: response.statusCode!, body, complete: response.complete, headers: response.headers }));
    });
    req.on("error", reject);
    req.setTimeout(1500, () => req.destroy(new Error("Response left open")));
  }));
}

// The backend is deliberately a storage client, not a fake Gotify acceptance
// result. The gateway in front of it is the exact committed reference copy.
const childSource = `
import http from 'node:http';
import fs from 'node:fs/promises';
import { storeGateway } from './store-gateway.mjs';
const manifest = JSON.parse(await fs.readFile('clawbox.json', 'utf8'));
const backend = http.createServer((req, res) => {
  res.setHeader('content-type', 'text/html');
  res.end('<!doctype html><title>Storage backend fixture</title><h1>Original client storage probe</h1><p id="storage"></p><script>try { localStorage.setItem("store-proof", "local-ok"); sessionStorage.setItem("store-proof", "session-ok"); document.cookie="store-proof=cookie-ok; path=/"; document.getElementById("storage").textContent=localStorage.getItem("store-proof")+" / "+sessionStorage.getItem("store-proof")+" / "+document.cookie; } catch (e) { document.getElementById("storage").textContent=e.name; }</script>');
});
await new Promise(r => backend.listen(0, '127.0.0.1', r));
const gateway = storeGateway({ root: process.cwd(), manifest, instructions: 'Isolated browser regression fixture', isReady: () => true, backendURL: () => 'http://127.0.0.1:'+backend.address().port });
await new Promise(r => gateway.server.listen(manifest.port, '127.0.0.1', r));
console.log('READY');
process.on('SIGTERM', () => { gateway.closeConnections(); gateway.server.close(); backend.closeAllConnections(); backend.close(); });
`;

async function makePackage(id: string, fields: Record<string, unknown> = {}, staticApp = false) {
  const reservation = http.createServer();
  const port = Number(new URL(await listen(reservation)).port);
  await close(reservation);
  const manifest = { name: id, description: "Isolated storage regression fixture", kind: staticApp ? "webapp" : "server", slug: id,
    ...(!staticApp ? { port, start: "node server.mjs" } : {}), ...fields };
  const files: Record<string, string | Buffer> = {
    "clawbox.json": JSON.stringify(manifest),
    "server.mjs": childSource,
    "store-gateway.mjs": gatewaySource,
    "index.html": "<!doctype html><title>Default app</title><p>Default framed app</p>",
    "favicon.png": icon,
  };
  const entries: TarEntry[] = Object.entries(files).map(([name, data]) => ({ path: name, type: "file", mode: 0o644, mtime: 1_700_000_000, data: Buffer.from(data) }));
  const bytes = await packTarGz(entries, { maxBytes: 2 * 1024 * 1024 });
  const listing: ClawboxStoreApp = { slug: id, name: id, description: "Browser launch fixture", kind: staticApp ? "webapp" : "server", version: "1.0.0", packageUrl: `https://store.invalid/api/store/apps/${id}/package`, sha256: createHash("sha256").update(bytes).digest("hex"), size: bytes.length, iconUrl: null };
  packages.set(id, { listing, bytes });
  return listing;
}

async function meta(id: string) {
  return JSON.parse(await fs.readFile(path.join(root, "data/webapps", id, "meta.json"), "utf8"));
}
async function preferences() {
  const all = await config.getAll();
  return Object.fromEntries(Object.entries(all).filter(([key]) => key.startsWith("pref:")).map(([key, value]) => [key.slice(5), value])) as Record<string, unknown> & { installed_meta: Record<string, InstalledMeta> };
}

beforeAll(async () => {
  root = await fs.mkdtemp(path.join(process.env.CLAWBOX_RUN_ARTIFACTS_DIR ?? os.tmpdir(), "store-launch-"));
  fixture.projects = path.join(root, "Projects");
  await fs.mkdir(fixture.projects);
  vi.stubEnv("CLAWBOX_ROOT", root);
  vi.stubEnv("PORTAL_WEB", "https://store.invalid");
  vi.stubEnv("CLAWBOX_APP_AUTOSTART", "1");
  vi.resetModules();
  installer = await import("@/lib/store-install");
  registry = await import("@/lib/app-proxy");
  config = await import("@/lib/config-store");
  gatewaySource = await fs.readFile("docs/store-launch-inputs/store-gateway.mjs", "utf8");
  jellyfinSource = await fs.readFile("docs/store-launch-inputs/jellyfin-launch.mjs", "utf8");
  icon = await fs.readFile("public/clawbox-icon.png");
});
beforeEach(() => {
  startFixture.mockImplementation(async ({ id, directory }: { id: string; directory: string }) => {
    if (children.has(id)) return;
    const child = spawn(process.execPath, ["server.mjs"], { cwd: directory, stdio: ["ignore", "pipe", "pipe"] });
    children.set(id, child);
    await new Promise<void>((resolve, reject) => {
      child.stdout!.on("data", b => { if (String(b).includes("READY")) resolve(); });
      child.once("error", reject);
      child.once("exit", code => reject(new Error(`Fixture exited before ready: ${code}`)));
      child.stderr!.on("data", b => reject(new Error(String(b))));
    });
  });
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const match = url.pathname.match(/^\/api\/store\/apps\/([^/]+)(\/package)?$/);
    const pkg = match && packages.get(match[1]);
    if (pkg && ["store.invalid", "clawbox.com"].includes(url.hostname)) {
      return match[2]
        ? new Response(new Uint8Array(pkg.bytes), { headers: { "content-type": "application/gzip", "x-clawbox-package-sha256": pkg.listing.sha256 } })
        : Response.json({ source: "clawbox", ...pkg.listing });
    }
    if (url.hostname !== "127.0.0.1") throw new Error(`Unexpected external request: ${url.origin}`);
    return nativeFetch(input, init);
  });
});
afterAll(async () => {
  for (const id of children.keys()) await stop(id);
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  if (root) await fs.rm(root, { recursive: true, force: true });
});

describe("Store browser launch contract", () => {
  it.each(["running", "exited", "signalled"])("cleans up a %s fixture child without waiting for another exit", async state => {
    const id = `cleanup-${state}`;
    const child = spawn(process.execPath, ["-e", state === "exited" ? "process.exit(7)" : 'process.stdout.write("ready"); setInterval(() => {}, 1000)'], { stdio: ["ignore", "pipe", "pipe"] });
    children.set(id, child);
    try {
      if (state === "exited") {
        await once(child, "exit");
        expect(child.exitCode).toBe(7);
      } else {
        await once(child.stdout!, "data");
        if (state === "signalled") {
          const exited = once(child, "exit");
          child.kill("SIGTERM");
          await exited;
          expect(child.exitCode).toBeNull();
          expect(child.signalCode).toBe("SIGTERM");
        }
      }
      await within(stop(id));
      expect(children.has(id)).toBe(false);
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = once(child, "exit");
        child.kill("SIGKILL");
        await exited;
      }
      children.delete(id);
    }
  });

  it("reference Jellyfin accepts encoded queries while preserving raw-path, host and origin guards", async () => {
    const proxy = await referenceProxy((req, res) => res.end(req.url));
    const prefix = "/apps/jellyfin-clawbox";
    try {
      const query = `${prefix}/Items?path=%2Fmedia%5Cfolder%2Ename`;
      expect(await request(proxy.origin, query)).toMatchObject({ status: 200, body: query, complete: true });
      for (const target of [`${prefix}%2FItems`, `${prefix}/%2fmedia`, `${prefix}/%5Cmedia`, `${prefix}/%2e%2e/secret`, `${prefix}/\\media`, `${prefix}/web/%2Fmain.js`, `${prefix}-other/Items`, "/outside"]) {
        expect((await request(proxy.origin, target)).status, target).toBe(404);
      }
      expect((await request(proxy.origin, query, { host: "evil.invalid" })).status).toBe(403);
      for (const origin of ["null", "https://evil.invalid"]) {
        expect((await request(proxy.origin, query, { origin })).status).toBe(403);
      }
      expect((await request(proxy.origin, query, { origin: proxy.origin })).status).toBe(200);
      expect((await request(proxy.origin, query, { "sec-fetch-site": "cross-site", "sec-fetch-mode": "cors" })).status).toBe(403);
      expect((await request(proxy.origin, query, { "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate" })).status).toBe(200);
      expect((await request(proxy.origin, `${prefix}/web/main.js`, { origin: "null" })).status).toBe(200);
    } finally { await proxy.close(); }
  });

  it("reference Jellyfin streams a complete large response and strips upstream CORS", async () => {
    const body = "media chunk ".repeat(64 * 1024);
    const proxy = await referenceProxy((_req, res) => {
      res.writeHead(200, { "access-control-allow-origin": "*", "content-type": "video/mp4" });
      res.write(body.slice(0, body.length / 2), () => res.end(body.slice(body.length / 2)));
    });
    try {
      const response = await request(proxy.origin, "/apps/jellyfin-clawbox/stream");
      expect(response).toMatchObject({ status: 200, body, complete: true });
      expect(response.headers["content-type"]).toBe("video/mp4");
      expect(response.headers).not.toHaveProperty("access-control-allow-origin");
    } finally { await proxy.close(); }
  });

  it("reference Jellyfin closes the browser response when an upstream stream is truncated", async () => {
    const proxy = await referenceProxy((_req, res) => {
      res.writeHead(200, { "content-length": 100_000 });
      res.write("partial", () => setTimeout(() => res.destroy(), 20));
    });
    try {
      expect(await request(proxy.origin, "/apps/jellyfin-clawbox/stream")).toMatchObject({ status: 200, body: "partial", complete: false });
    } finally { await proxy.close(); }
  });

  it("reference Jellyfin closes a local listener opened while shutdown awaits startup", async () => {
    const local = http.createServer();
    let continueStartup!: () => void;
    const gate = new Promise<void>(resolve => { continueStartup = resolve; });
    const lateSocket = { destroy: vi.fn() };
    const sockets = new Set<{ destroy: () => void }>();
    const starting = gate.then(async () => {
      await listen(local);
      sockets.add(lateSocket);
    });
    const abort = new AbortController();
    const stopChild = vi.fn(async () => {});
    const stop = runInNewContext(
      "let stopping = false, ready = true;\n" +
      jellyfinSource.slice(jellyfinSource.indexOf("async function stop()"), jellyfinSource.indexOf("for (const signal")) + "\nstop;",
      { starting, local, gateway: { close: vi.fn() }, sockets, abort, stopChild, rm: async () => {}, lockPath: "/fixture-lock" },
    ) as () => Promise<void>;
    try {
      const stopping = stop();
      expect(abort.signal.aborted).toBe(true);
      continueStartup();
      await within(stopping);
      expect(local.listening).toBe(false);
      expect(lateSocket.destroy).toHaveBeenCalledTimes(1);
      expect(stopChild).toHaveBeenCalledTimes(1);
    } finally {
      continueStartup();
      await starting;
      if (local.listening) await close(local);
    }
  });

  it.each([false, true])("reference Jellyfin readiness handles exit during the pending probe: %s", async exitDuringProbe => {
    let currentChild: EventEmitter;
    let exitNext = exitDuringProbe;
    const messages: string[] = [];
    const stopChild = vi.fn(async () => {});
    const launcher = runInNewContext(
      "let child, childExit, generation, backendPort, localURL, localPort, gatewayPort; const localOrigin = 'http://127.0.0.1:12345'; let busy = false, failed = false, ready = false, stopping = false, status;" +
      section(jellyfinSource, "async function launch()", "function start()") +
      "\n({ launch, snapshot: () => ({ ready, failed, busy }) });",
      { stopChild, pins: { version: "10.11.0", platform: "linux", arch: "x64" }, process: { platform: "linux", arch: "x64", env: {} },
        state: "/fixture-state", prefix: "/apps/jellyfin-clawbox", path, abort: new AbortController(), AbortSignal,
        prepareRuntime: async () => "/fixture-runtime", mkdir: async () => {}, writeFile: async () => {},
        local: { listening: true }, net: { createServer: () => ({ close: (done: () => void) => done() }) }, listen: async () => 12346,
        spawn: () => { currentChild = new EventEmitter(); return currentChild; },
        fetch: async () => ({ ok: true, json: async () => {
          if (exitNext) { exitNext = false; currentChild.emit("close", 1); await Promise.resolve(); }
          return { Version: "10.11.0" };
        } }), delay: async () => {}, update: (message: string) => messages.push(message), console: { log: () => {} } },
    ) as { launch: () => Promise<void>; snapshot: () => { ready: boolean; failed: boolean; busy: boolean } };
    await launcher.launch();
    expect(launcher.snapshot()).toEqual({ ready: !exitDuringProbe, failed: exitDuringProbe, busy: false });
    if (exitDuringProbe) {
      expect(messages).toEqual(["Starting the official Jellyfin server", "Jellyfin exited during startup. Check its log directory and Linux runtime prerequisites."]);
      expect(stopChild).toHaveBeenCalledTimes(2);
      // Retry must clear failure and allow a subsequent live child to be ready.
      await launcher.launch();
      expect(launcher.snapshot()).toEqual({ ready: true, failed: false, busy: false });
    }
    currentChild!.emit("close", 1);
    await Promise.resolve();
    expect(launcher.snapshot()).toEqual({ ready: false, failed: true, busy: false });
  });

  it("reference Store gateway preserves repeated WebSocket response headers and duplex traffic", async () => {
    const backend = http.createServer();
    const sockets = new Set<import("node:stream").Duplex>();
    backend.on("upgrade", (_req, socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
      socket.on("error", () => {});
      socket.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSet-Cookie: first=1; Path=/\r\nSet-Cookie: second=2; Path=/\r\n\r\n");
      socket.on("data", chunk => socket.write(chunk));
    });
    const backendURL = await listen(backend);
    const gateway = runInNewContext(
      gatewaySource.replace(/^import .*;\n/gm, "").replace("export function storeGateway", "function storeGateway") +
      "\nstoreGateway(options);",
      { http, path, URL, options: { root, manifest: { slug: "gotify-clawbox" }, isReady: () => true, backendURL: () => backendURL } },
    ) as { server: http.Server; closeConnections: () => void };
    const origin = await listen(gateway.server);
    const req = http.get(origin + "/stream", { headers: { connection: "Upgrade", upgrade: "websocket", origin } });
    try {
      const [response, socket, head] = await within(once(req, "upgrade")) as [http.IncomingMessage, import("node:stream").Duplex, Buffer];
      sockets.add(socket);
      expect(response.headers["set-cookie"]).toEqual(["first=1; Path=/", "second=2; Path=/"]);
      expect(response.rawHeaders.filter(name => name.toLowerCase() === "set-cookie")).toHaveLength(2);
      expect(head.length).toBe(0);
      const echoed = once(socket, "data");
      socket.write("duplex-probe");
      expect(String((await within(echoed))[0])).toBe("duplex-probe");
    } finally {
      req.destroy();
      gateway.closeConnections();
      for (const socket of sockets) socket.destroy();
      await close(gateway.server);
      await close(backend);
    }
  });

  it.each([undefined, null, true, false, 1, "Window", " window", "window ", "tab", "iframe", "https://evil.invalid", { url: "http://127.0.0.1:9999" }, ["window"]].map(value => [value] as const))("does not opt in for malformed launch %j", launch => {
    expect(parseClawboxManifest(JSON.stringify({ name: "Default", port: 3001, launch }))).not.toHaveProperty("launch");
  });
  it.each(["not-json", "null", "[]", '{}', '{"name":false,"launch":"window"}'])("rejects malformed manifest %s", raw => {
    expect(parseClawboxManifest(raw)).toBeNull();
  });
  it("accepts only the exact enum and never imports a launch URL or command", () => {
    const parsed = parseClawboxManifest(JSON.stringify({ name: "Opt in", port: 3001, launch: "window", url: "https://evil.invalid", launchUrl: "javascript:alert(1)", command: "touch /tmp/no" }));
    expect(parsed).toMatchObject({ launch: "window", start: null, port: 3001 });
    expect(parsed).not.toHaveProperty("url");
    expect(parsed).not.toHaveProperty("command");
    expect(parsed).not.toHaveProperty("launchUrl");
  });
  it.each(["javascript:alert(1)", "data:text/html,hi", "file:///etc/passwd", "//evil.invalid/apps/x/", "https://evil.invalid/apps/x/", "http://[", "/apps/../setup-api/"])("retains same-origin proxy recognition for %s", url => {
    expect(isProxiedAppUrl(url, "http://127.0.0.1:3000")).toBe(false);
  });
  it("installs real server packages, preserves defaults, and retries from the installed manifest", async () => {
    for (const [id, fields] of [["gotify-clawbox", {}], ["ntfy-clawbox", { launch: "window" }]] as const) {
      const listing = await makePackage(id, fields);
      const result = await installer.installClawboxApp(listing);
      expect(result).toMatchObject({ ok: true, registered: true, alreadyInstalled: false, webappUrl: `/apps/${id}/` });
      const expected = "launch" in fields ? "window" : undefined;
      expect("launch" in result ? result.launch : undefined).toBe(expected);
      expect((await meta(id)).manifestLaunch).toBe(expected);
      expect((await preferences()).installed_meta[id].manifestLaunch).toBe(expected);
      expect((await preferences()).installed_meta[id]).not.toHaveProperty("launch");
      expect(notices.findLast(a => a.appId === id)?.manifestLaunch).toBe(expected);
      // Drop and reload module caches: the preferences come from disk.
      vi.resetModules();
      config = await import("@/lib/config-store");
      expect((await preferences()).installed_meta[id].manifestLaunch).toBe(expected);
      const retry = await installer.installClawboxApp(listing);
      expect(retry).toMatchObject({ ok: true, registered: true, alreadyInstalled: true });
      expect("launch" in retry ? retry.launch : undefined).toBe(expected);
      expect((await meta(id)).manifestLaunch).toBe(expected);
    }
  });
  it.each([undefined, null, 80, "3001", 65536])("ignores static manifest window opt-in without a valid server port (%j)", port => {
    expect(parseClawboxManifest(JSON.stringify({ name: "Static", kind: "webapp", port, launch: "window" }))).not.toHaveProperty("launch");
  });
  it("keeps all static Store installs framed, including an untrusted manifest opt-in", async () => {
    for (const [id, fields] of [["default-static", {}], ["window-static", { launch: "window" }], ["malformed-static", { launch: { url: "https://evil.invalid" } }]] as const) {
      const result = await installer.installClawboxApp(await makePackage(id, fields, true));
      expect(result).toMatchObject({ ok: true, registered: true, webappUrl: `/setup-api/webapps?app=${id}` });
      expect(result).not.toHaveProperty("launch");
      expect((await meta(id))).not.toHaveProperty("launch");
      expect((await meta(id))).not.toHaveProperty("manifestLaunch");
      expect((await preferences()).installed_meta[id]).not.toHaveProperty("launch");
      expect((await preferences()).installed_meta[id]).not.toHaveProperty("manifestLaunch");
      expect(webappWindowLaunch((await preferences()).installed_meta[id])).toBeUndefined();
    }
  });
  it("preserves the historical explicit owner window preference for a static app", async () => {
    const installed = (await preferences()).installed_meta;
    installed["window-static"].launch = "window";
    installed["window-static"].public = false;
    await config.setMany({ "pref:installed_meta": installed });
    await installer.installClawboxApp(packages.get("window-static")!.listing);
    const saved = (await preferences()).installed_meta["window-static"];
    expect(saved).toMatchObject({ launch: "window", public: false });
    expect(saved).not.toHaveProperty("manifestLaunch");
    expect(webappWindowLaunch(saved)).toBe("window");
  });
  it("keeps persisted launch and proxy flags through boot and native re-registration", async () => {
    const id = "ntfy-clawbox";
    await stop(id);
    registry.forgetListenerVerdict((await meta(id)).port);
    const before = await meta(id);
    const starts: ClawboxManifest[] = [];
    const { restartServerAppsAtBoot } = await import("@/lib/app-server-start");
    expect(await restartServerAppsAtBoot({ webappsDir: path.join(root, "data/webapps"), start: async input => {
      starts.push(input.manifest);
      await startFixture(input);
      return { ok: true };
    } })).toContain(id);
    expect(starts).toContainEqual(expect.objectContaining({ launch: "window", start: "node server.mjs", stripBasePath: false }));
    expect(await meta(id)).toEqual(before);
    expect(await registry.registerServerApp({ id, directory: path.join(fixture.projects, id), manifest: parseClawboxManifest(await fs.readFile(path.join(fixture.projects, id, "clawbox.json"), "utf8"))! })).toEqual({ ok: true });
    expect((await preferences()).installed_meta[id].manifestLaunch).toBe("window");
  });

  it.each([undefined, "window", "iframe", false])("clears an upgraded manifest default across retry, native registration and reboot; owner launch=%j", async ownerLaunch => {
    const id = `upgrade-${String(ownerLaunch)}`;
    const listing = await makePackage(id, { launch: "window" });
    expect(await installer.installClawboxApp(listing)).toMatchObject({ ok: true, launch: "window" });
    if (ownerLaunch !== undefined) {
      const installed = (await preferences()).installed_meta;
      installed[id] = { ...installed[id], launch: ownerLaunch, public: false };
      await config.setMany({ "pref:installed_meta": installed });
    }
    const directory = path.join(fixture.projects, id);
    const manifestFile = path.join(directory, "clawbox.json");
    const updated = JSON.parse(await fs.readFile(manifestFile, "utf8"));
    delete updated.launch;
    await fs.writeFile(manifestFile, JSON.stringify(updated));
    // The existing retry reads the installed manifest; it does not download
    // an upgrade. This models the package rollout followed by registration.
    expect(await installer.installClawboxApp(listing)).toMatchObject({ ok: true, alreadyInstalled: true });
    const check = async () => {
      expect(await meta(id)).not.toHaveProperty("manifestLaunch");
      expect(await meta(id)).not.toHaveProperty("launch");
      const saved = (await preferences()).installed_meta[id];
      expect(saved).not.toHaveProperty("manifestLaunch");
      if (ownerLaunch !== undefined) expect(saved).toMatchObject({ launch: ownerLaunch, public: false });
      else expect(saved).not.toHaveProperty("launch");
      expect(webappWindowLaunch(saved)).toBe(ownerLaunch === "window" ? "window" : undefined);
      expect(notices.findLast(a => a.appId === id)).not.toHaveProperty("manifestLaunch");
    };
    await check();
    expect(await registry.registerServerApp({ id, directory, manifest: parseClawboxManifest(JSON.stringify(updated))! })).toEqual({ ok: true });
    await check();
    await stop(id);
    // The injected supervisor shares the original proxy module with the
    // installer. A real reboot loses its listener cache as well as its process.
    registry.forgetListenerVerdict(updated.port);
    vi.resetModules();
    config = await import("@/lib/config-store");
    const { restartServerAppsAtBoot } = await import("@/lib/app-server-start");
    expect(await restartServerAppsAtBoot({ webappsDir: path.join(root, "data/webapps"), start: async input => {
      if (input.id === id) expect(input.manifest).not.toHaveProperty("launch");
      await startFixture(input);
      return registry.registerServerApp(input);
    } })).toContain(id);
    await check();
  });

  it.runIf(process.env.CLAWBOX_STORE_BROWSER_TEST === "1")("real desktop click: nested storage failure, opt-in normal document, gateway click and reload", async () => {
    await makePackage("fresh-window", { launch: "window", url: "https://evil.invalid/", launchUrl: "javascript:alert(1)", command: "not-a-launch-command" });
    const { build } = await import("esbuild");
    const { chromium } = await import("playwright");
    // Bundle the shipping desktop and AppStore. Only Next's routing context
    // is supplied by the fixture, not any install/click/iframe implementation.
    const bundle = await build({
      stdin: { contents: 'import React from "react"; import {createRoot} from "react-dom/client"; import Desktop from "./src/app/page"; createRoot(document.getElementById("root")).render(<Desktop/>);', resolveDir: process.cwd(), loader: "tsx" },
      bundle: true, write: false, format: "esm", outdir: path.join(root, "bundle"), splitting: true,
      define: { "process.env.NODE_ENV": '"production"', "process.env": "{}" },
      plugins: [{ name: "fixture-next-router", setup(b) {
        b.onResolve({ filter: /^next\/navigation$/ }, () => ({ path: "router", namespace: "fixture" }));
        b.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({ contents: 'export const useRouter=()=>({push(){},replace(){},refresh(){},prefetch(){}}); export const usePathname=()=>location.pathname; export const useSearchParams=()=>new URLSearchParams(location.search);' }));
      } }],
      logLevel: "silent",
    });
    const assets = new Map(bundle.outputFiles.map(f => ["/" + path.basename(f.path), f.contents]));
    const { default: postcss } = await import("postcss");
    const { default: tailwind } = await import("@tailwindcss/postcss");
    const css = await fs.readFile("src/app/globals.css", "utf8");
    const styled = await postcss([tailwind({ base: process.cwd() })]).process(
      css.replace('@import "tailwindcss";', '@import "tailwindcss" source(none);\n@source "../";'),
      { from: path.resolve("src/app/globals.css") },
    );
    assets.set("/globals.css", Buffer.from(styled.css));
    const installRoute = await import("@/app/setup-api/apps/install/route");
    const { GET: proxyRoute } = await import("@/app/apps/[id]/[[...path]]/route");
    const { NextRequest } = await import("next/server");
    const apiErrors: string[] = [];
    const allowedOrigins = new Set<string>();
    let origin = "";
    const server = http.createServer(async (req, res) => {
      try {
        const url = new URL(req.url!, origin);
        const json = (data: unknown) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(data)); };
        const asset = assets.get(url.pathname);
        if (asset) { res.setHeader("content-type", url.pathname.endsWith(".css") ? "text/css" : "text/javascript"); res.end(asset); return; }
        if (url.pathname === "/") {
          res.setHeader("content-type", "text/html");
          res.end('<!doctype html><html><head><title>Store launch regression desktop</title><link rel="stylesheet" href="/globals.css"></head><body><div id="root"></div><script type="module" src="/stdin.js"></script></body></html>'); return;
        }
        if (url.pathname === "/legacy-nested") {
          res.setHeader("content-type", "text/html");
          res.end(`<iframe title="legacy outer" sandbox="${WEBAPP_IFRAME_SANDBOX}" src="/legacy-inner" style="width:100%;height:700px"></iframe>`); return;
        }
        if (url.pathname === "/legacy-inner") {
          res.setHeader("content-type", "text/html");
          res.end('<iframe title="legacy gateway" src="/apps/gotify-clawbox/" style="width:100%;height:650px"></iframe>'); return;
        }
        if (url.pathname.startsWith("/apps/")) {
          const [, , id, ...segments] = url.pathname.split("/");
          const result = await proxyRoute(new NextRequest(url, { headers: req.headers as Record<string, string> }), { params: Promise.resolve({ id, path: segments.filter(Boolean) }) });
          res.writeHead(result.status, Object.fromEntries(result.headers)); res.end(Buffer.from(await result.arrayBuffer())); return;
        }
        if (url.pathname === "/setup-api/apps/install") {
          const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
          const result = await installRoute.POST(new Request(url, { method: "POST", body: Buffer.concat(chunks).toString(), headers: { "content-type": "application/json" } }));
          const body = await result.text();
          const installed = JSON.parse(body);
          if (installed.registered) allowedOrigins.add(`http://127.0.0.1:${(await meta(installed.appId)).port}`);
          res.writeHead(result.status, Object.fromEntries(result.headers)); res.end(body); return;
        }
        if (url.pathname === "/setup-api/preferences") { json(await preferences()); return; }
        if (url.pathname === "/setup-api/users/me") { json({ username: "fixture", isOwner: true, multiUser: false }); return; }
        if (url.pathname === "/setup-api/setup/status") { json({ setup_complete: true }); return; }
        if (url.pathname === "/setup-api/harness/active") { json({ active: "openclaw", edition: "openclaw", activeKnown: true }); return; }
        if (url.pathname === "/setup-api/chat/model") { json({ options: [], activeOptionId: null }); return; }
        if (url.pathname === "/setup-api/apps/store") {
          const apps = [...packages.values()].map(p => ({ source: "clawbox", category: "clawbox-apps", ...p.listing }));
          json(url.searchParams.has("slug") ? apps.find(a => a.slug === url.searchParams.get("slug")) : { apps, categories: [], total: apps.length }); return;
        }
        if (url.pathname.startsWith("/setup-api/")) { json({}); return; }
        res.writeHead(404).end();
      } catch (e) { apiErrors.push(String(e)); res.writeHead(500).end(String(e)); }
    });
    origin = await listen(server);
    let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
    const evidence = process.env.CLAWBOX_RUN_ARTIFACTS_DIR;
    try {
      browser = await chromium.launch({ headless: true, chromiumSandbox: true, ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE } : {}), args: ["--disable-dev-shm-usage"] });
      const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
      context.setDefaultTimeout(10_000);
      allowedOrigins.add(origin);
      for (const id of children.keys()) allowedOrigins.add(`http://127.0.0.1:${(await meta(id)).port}`);
      await context.route("**/*", route => allowedOrigins.has(new URL(route.request().url()).origin) ? route.continue() : route.abort());
      await context.routeWebSocket(/.*/, socket => socket.close());
      const page = await context.newPage();
      const errors: string[] = [];
      page.on("pageerror", e => errors.push(e.stack ?? e.message));
      await page.goto(origin);
      const windowIcon = page.locator('[data-desktop-icon-id="ntfy-clawbox"] button').first();
      await windowIcon.waitFor({ timeout: 10_000 }).catch(async () => {
        throw new Error(JSON.stringify({ errors, apiErrors, body: (await page.locator("body").innerText()).slice(0, 1200) }));
      });
      // Default installer metadata reaches the real desktop's frame branch.
      const later = page.getByRole("button", { name: "Later", exact: true });
      if (await later.isVisible()) await later.click();
      await page.locator('[data-desktop-icon-id="gotify-clawbox"] button').first().click();
      await page.locator('iframe[data-webapp-id="gotify-clawbox"]').waitFor();
      expect(context.pages()).toHaveLength(1);
      await page.getByTestId("chrome-window-installed-gotify-clawbox").getByRole("button", { name: "Close", exact: true }).click();
      // Historical nested frame: actual CSP response and actual gateway link.
      const nested = await context.newPage();
      await nested.goto(origin + "/legacy-nested");
      const gateway = nested.frameLocator('iframe[title="legacy outer"]').frameLocator('iframe[title="legacy gateway"]');
      const legacyPort = (await meta("gotify-clawbox")).port;
      await gateway.locator("#open-app").waitFor();
      const inherited = nested.frames().find(f => f.url() === origin + "/apps/gotify-clawbox/")!;
      await Promise.all([
        inherited.waitForURL(`http://127.0.0.1:${legacyPort}/apps/gotify-clawbox/`),
        gateway.locator("#open-app").click(),
      ]);
      // Storage failure prevents the reference gateway's automatic resume;
      // the nested document correctly stays on its launcher, not the backend.
      await inherited.waitForLoadState("domcontentloaded");
      await inherited.locator("#open-app").waitFor();
      expect(await inherited.evaluate(() => { try { localStorage.setItem("probe", "1"); return "available"; } catch (e) { return (e as Error).name; } })).toBe("SecurityError");
      if (evidence) await nested.screenshot({ path: path.join(evidence, "store-launch-before.png") });
      await nested.close();
      // Exact shipping openApp -> openInKiosk -> window.open, no URL injection.
      const [app] = await Promise.all([context.waitForEvent("page"), windowIcon.click()]);
      await app.waitForURL(origin + "/apps/ntfy-clawbox/");
      expect(app.url()).toBe(origin + "/apps/ntfy-clawbox/");
      expect(app.frames()).toHaveLength(1);
      expect(await app.evaluate(() => window.opener)).toBeNull();
      expect(await app.evaluate(() => { try { return localStorage.length; } catch (e) { return (e as Error).name; } })).toBe("SecurityError");
      if (evidence) await app.screenshot({ path: path.join(evidence, "store-launch-gateway.png") });
      // CSP is still present on the top-level gateway. Only its existing
      // user-clicked same-frame link leaves that sandboxed document.
      await app.locator("#open-app").click();
      await app.locator("#storage").waitFor();
      expect(await app.locator("#storage").textContent()).toContain("local-ok / session-ok / store-proof=cookie-ok");
      expect(app.frames()).toHaveLength(1);
      await app.reload();
      expect(await app.locator("#storage").textContent()).toContain("local-ok");
      // Install through the actual Store UI, then click without refreshing:
      // this catches launch lost by the route, AppStore or handleInstallApp.
      await page.locator('[data-desktop-icon-id="desktop-store"] button').click();
      await page.locator('[data-app-open="fresh-window"]').click();
      await page.getByRole("button", { name: "Install", exact: true }).click();
      await page.getByRole("dialog").getByRole("button", { name: "Install app", exact: true }).click();
      const freshIcon = page.locator('[data-desktop-icon-id="fresh-window"] button');
      await freshIcon.waitFor();
      await page.getByTestId("chrome-window-store").getByRole("button", { name: "Close", exact: true }).click();
      const [fresh] = await Promise.all([context.waitForEvent("page"), freshIcon.click()]);
      await fresh.waitForURL(origin + "/apps/fresh-window/");
      expect(fresh.url()).toBe(origin + "/apps/fresh-window/");
      await fresh.locator("#open-app").click();
      await fresh.locator("#storage").waitFor();
      expect(await fresh.locator("#storage").textContent()).toContain("local-ok");
      await fresh.close();
      if (evidence) {
        await app.screenshot({ path: path.join(evidence, "store-launch-after.png") });
        await fs.writeFile(path.join(evidence, "store-launch-browser.json"), JSON.stringify({ defaultClick: "desktop iframe", oldNestedClick: "SecurityError", optedInClick: "normal document; gateway CSP still blocks storage", backendClick: "localStorage, sessionStorage and cookie round-trip", backendReload: "passed", freshStoreUiInstallAndImmediateClick: "passed; manifest URL/command extras ignored", fixture: "actual desktop, installer, native registry, proxy route, reference gateway; synthetic backend", realStoreAcceptance: "pending" }, null, 2));
      }
      expect(errors).toEqual([]);
      expect(apiErrors).toEqual([]);
      await context.close();
    } finally { await browser?.close(); await close(server); }
  });
});
