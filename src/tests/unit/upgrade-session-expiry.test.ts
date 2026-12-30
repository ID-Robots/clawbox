import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync, spawn, type ChildProcess } from "child_process";
import crypto from "crypto";
import { createRequire } from "module";
import fs from "fs";
import http from "http";
import net from "net";
import os from "os";
import path from "path";
import { WebSocket, WebSocketServer } from "ws";

// A signed-in browser's sockets through production-server.js, end to end: the
// REAL entry point, booted from a scratch copy with a stand-in Next server, a
// stand-in gateway and a stand-in PTY server behind it.
//
// The chat socket used to be the one thing a lapsed session could still use.
// The gateway route was not gated at all (the gateway checks its own token,
// which the browser already holds), and no gated socket was ever looked at
// again after its upgrade — so a chat, a terminal or a remote desktop opened
// before the session ran out kept working for as long as the tab stayed open,
// while every HTTP request from the same desktop was answered 401.

vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

const REPO = process.cwd();
const SECRET = "a".repeat(64);
const OWNER = "clawbox";
const USER = "carol";
const USER_SV = "0123456789abcdef";
const RECHECK_MS = 200;
const GREETING = "upstream ready";

let root: string;
let server: ChildProcess | null = null;
let serverLog = "";
let port = 0;
/** The HTTPS listener's port, or 0 where no certificate could be made for it. */
let tlsPort = 0;
let gateway: WebSocketServer;
let terminal: WebSocketServer;
/** Stands in for websockify, the remote desktop's own socket. */
let novnc: WebSocketServer;
/** Stands in for an extra screen's VNC server (TASK-3885): speaks first, then echoes. */
let vncScreen: net.Server;
let vncScreenPort = 0;
let chatty: net.Server;
const chattyHeard: string[] = [];
/** A VNC server whose greeting comes in two pieces and that, once asked, sends FLOOD_BYTES at once. */
let flood: net.Server;
let floodSocket: net.Socket | null = null;
/** A VNC server that greets and then never reads what it is sent. */
let stalled: net.Server;
let stalledSocket: net.Socket | null = null;
const FLOOD_BYTES = 96 * 1024 * 1024;
const VNC_BANNER = "RFB 003.008\n";
/** Upstream sockets the stand-ins accepted, to see the proxy tear them down too. */
const upstreams: WebSocket[] = [];

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port: p } = probe.address() as net.AddressInfo;
      probe.close(() => resolve(p));
    });
  });
}

function echoServer(): Promise<WebSocketServer> {
  return new Promise((resolve) => {
    const wss: WebSocketServer = new WebSocketServer({ port: 0, host: "127.0.0.1" }, () => resolve(wss));
    wss.on("connection", (ws: WebSocket) => {
      upstreams.push(ws);
      ws.on("message", (data, isBinary) => ws.send(data, { binary: isBinary }));
      // The upstream speaks first, as the gateway does with its challenge: a
      // client that waits for it knows the whole path is open.
      ws.send(GREETING);
    });
  });
}

/** A `clawbox_session` value the way src/lib/auth.ts mints one. */
function mint(exp: number, extra: Record<string, unknown> = {}, gen = 0): string {
  const payload = Buffer.from(JSON.stringify({ exp, gen, ...extra })).toString("base64url");
  const sig = crypto.createHmac("sha256", SECRET).update(payload).digest("hex");
  return `${payload}.${sig}`;
}

const nowS = () => Math.floor(Date.now() / 1000);

function writeConfig(gen: number, openclawShared = false, orgMode = false, paired: string[] = []) {
  fs.writeFileSync(
    path.join(root, "data", "config.json"),
    JSON.stringify({
      session_generation: gen,
      clawbox_users: [{ username: USER, sv: USER_SV }],
      ...(openclawShared ? { openclaw_shared_with_users: true } : {}),
      ...(orgMode ? { org_mode: true } : {}),
      paired_devices: paired.map((id) => ({ id, username: OWNER, name: "", pairedAt: new Date().toISOString(), lastSeen: new Date().toISOString() })),
    }),
  );
  // The proxy caches config.json on its mtime, which the kernel stamps at a
  // jiffy's grain: two writes a few milliseconds apart must still read as two.
  configWrites += 1;
  const stamp = new Date(Date.now() + configWrites * 1_000);
  fs.utimesSync(path.join(root, "data", "config.json"), stamp, stamp);
}
let configWrites = 0;

type Dialled = { ws: WebSocket; first: Promise<string>; status?: undefined } | { ws?: undefined; status: number };

function dial(pathname: string, cookie?: string, scheme: "ws" | "wss" = "ws", headers: Record<string, string> = {}): Promise<Dialled> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${scheme}://127.0.0.1:${scheme === "wss" ? tlsPort : port}${pathname}`, {
      headers: { ...(cookie ? { cookie: `clawbox_session=${cookie}` } : {}), ...headers },
      rejectUnauthorized: false,
    });
    // Listened for from the start: the first frame can arrive in the same
    // chunk as the 101, before an awaiting caller could attach a listener.
    const first = new Promise<string>((r) => ws.once("message", (data) => r(String(data))));
    ws.once("open", () => resolve({ ws, first }));
    ws.once("unexpected-response", (_req, res) => {
      resolve({ status: res.statusCode ?? 0 });
      res.resume();
      ws.terminate();
    });
    ws.once("error", reject);
  });
}

/**
 * An admitted socket, once the upstream's greeting has come through — unless
 * `greeted` is false: the user relay drops a greeting that is not a gateway
 * frame.
 */
async function open(pathname: string, cookie: string, scheme: "ws" | "wss" = "ws", greeted = true): Promise<WebSocket> {
  const result = await dial(pathname, cookie, scheme);
  if (!result.ws) throw new Error(`upgrade of ${pathname} was refused with ${result.status}`);
  if (greeted) {
    const greeting = await Promise.race([
      result.first,
      new Promise<string>((r) => setTimeout(() => r("(nothing within 5 s)"), 5_000)),
    ]);
    if (greeting !== GREETING) throw new Error(`no greeting through ${scheme}://${pathname}: ${greeting}`);
  }
  return result.ws;
}

/** The close code once the socket closes, or null if it is still open after `ms`. */
function closedWithin(ws: WebSocket, ms: number): Promise<number | null> {
  if (ws.readyState === WebSocket.CLOSED) return Promise.resolve(-1);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), ms);
    ws.once("close", (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

function echoes(ws: WebSocket, text: string): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), 3_000);
    ws.once("message", (data) => {
      clearTimeout(timer);
      resolve(String(data) === text);
    });
    ws.send(text);
  });
}

async function waitForServer(scheme: "ws" | "wss"): Promise<void> {
  const deadline = Date.now() + 30_000;
  const cookie = mint(nowS() + 600);
  while (Date.now() < deadline) {
    if (server?.exitCode !== null) throw new Error(`production-server.js exited:\n${serverLog}`);
    try {
      const result = await dial("/terminal-ws", cookie, scheme);
      if (result.ws) {
        result.ws.close();
        return;
      }
    } catch {
      // not listening yet
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`production-server.js never proxied a ${scheme} upgrade:\n${serverLog}`);
}

/** A throwaway self-signed certificate for the HTTPS listener; false where openssl is missing. */
function makeCertificate(dir: string): boolean {
  try {
    fs.mkdirSync(dir, { recursive: true });
    execFileSync("openssl", [
      "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=localhost",
      "-keyout", path.join(dir, "key.pem"), "-out", path.join(dir, "cert.pem"),
    ], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "clawbox-upgrade-session-"));
  // The entry point and the CommonJS helpers it requires — never the shell
  // scripts, so the MCP registration it fires at boot finds nothing to run.
  fs.copyFileSync(path.join(REPO, "production-server.js"), path.join(root, "production-server.js"));
  fs.mkdirSync(path.join(root, "scripts"));
  for (const name of fs.readdirSync(path.join(REPO, "scripts"))) {
    if (name.endsWith(".js")) fs.copyFileSync(path.join(REPO, "scripts", name), path.join(root, "scripts", name));
  }
  // …and the staff policy table the user relay reads (scripts/org-staff-policy.js).
  fs.mkdirSync(path.join(root, "config"));
  fs.copyFileSync(path.join(REPO, "config", "org-staff-policy.json"), path.join(root, "config", "org-staff-policy.json"));
  fs.symlinkSync(path.join(REPO, "node_modules"), path.join(root, "node_modules"));
  // The stand-in Next server: answers HTTP and owns an `upgrade` listener, the
  // way Next's does, which the proxy replaces with its own.
  fs.mkdirSync(path.join(root, ".next", "standalone"), { recursive: true });
  fs.writeFileSync(
    path.join(root, ".next", "standalone", "server.js"),
    [
      'const http = require("http");',
      // "/…/stream" is an answer that never ends by itself, like a chat reply.
      // "/…/late" is one that begins only after a second, and "/…/slow" one that
      // is whole then, like a password change that has to run first.
      'const answer = (req, res) => { if (/\\/(stream|late)$/.test(req.url)) res.write("started"); else res.end("next"); };',
      'const s = http.createServer((req, res) => { req.resume(); if (/\\/(slow|late)$/.test(req.url)) setTimeout(answer, 1000, req, res); else answer(req, res); });',
      's.on("upgrade", (req, socket) => socket.destroy());',
      's.listen(Number(process.env.PORT), "127.0.0.1");',
    ].join("\n"),
  );
  fs.mkdirSync(path.join(root, "data"));
  fs.writeFileSync(path.join(root, "data", ".session-secret"), SECRET);
  writeConfig(0);
  fs.mkdirSync(path.join(root, ".openclaw"));
  fs.writeFileSync(
    path.join(root, ".openclaw", "openclaw.json"),
    JSON.stringify({ gateway: { auth: { token: "gateway-token-for-tests" } } }),
  );

  gateway = await echoServer();
  terminal = await echoServer();
  novnc = await echoServer();
  vncScreen = net.createServer((socket) => {
    socket.write(VNC_BANNER);
    socket.on("data", (chunk) => socket.write(chunk));
    socket.on("error", () => {});
  });
  await new Promise<void>((resolve) => vncScreen.listen(0, "127.0.0.1", resolve));
  vncScreenPort = (vncScreen.address() as net.AddressInfo).port;
  // The registry the web server reads (scripts/vnc-screens.js): the server's
  // own user's folder, one file per screen.
  const screensDir = path.join(root, ".cache", "clawbox", "screens");
  fs.mkdirSync(screensDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(screensDir, 0o700);
  const registerScreen = (id: string, vncPort: number) =>
    fs.writeFileSync(path.join(screensDir, `${id}.json`), JSON.stringify({ id, label: `Screen ${id}`, display: ":121", vncPort, cdpPort: vncPort + 1 }), { mode: 0o600 });
  registerScreen("demo", vncScreenPort);
  // A screen whose VNC server is not there: its file stays, its picture cannot open.
  const closed = net.createServer();
  await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
  const closedPort = (closed.address() as net.AddressInfo).port;
  await new Promise((r) => closed.close(r));
  registerScreen("dead", closedPort);
  // A screen whose port is some other service: it answers, but not as a VNC server does.
  chatty = net.createServer((socket) => {
    socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
    socket.on("data", () => chattyHeard.push("heard"));
    socket.on("error", () => {});
  });
  await new Promise<void>((resolve) => chatty.listen(0, "127.0.0.1", resolve));
  registerScreen("chatty", (chatty.address() as net.AddressInfo).port);
  flood = net.createServer((socket) => {
    floodSocket = socket;
    socket.setNoDelay(true);
    socket.write(VNC_BANNER.slice(0, 2));
    setTimeout(() => socket.write(VNC_BANNER.slice(2)), 150);
    socket.on("data", () => {
      for (let sent = 0; sent < FLOOD_BYTES; sent += 1024 * 1024) socket.write(Buffer.alloc(1024 * 1024));
    });
    socket.on("error", () => {});
  });
  await new Promise<void>((resolve) => flood.listen(0, "127.0.0.1", resolve));
  registerScreen("flood", (flood.address() as net.AddressInfo).port);
  stalled = net.createServer((socket) => {
    stalledSocket = socket;
    socket.write(VNC_BANNER);
    socket.pause();
    socket.on("error", () => {});
  });
  await new Promise<void>((resolve) => stalled.listen(0, "127.0.0.1", resolve));
  registerScreen("stalled", (stalled.address() as net.AddressInfo).port);
  port = await freePort();
  if (makeCertificate(path.join(root, "data", "certs"))) tlsPort = await freePort();
  server = spawn(process.execPath, [path.join(root, "production-server.js")], {
    cwd: root,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: root,
      NODE_ENV: "production",
      PORT: String(port),
      HTTPS_PORT: String(tlsPort),
      GATEWAY_PORT: String((gateway.address() as net.AddressInfo).port),
      TERMINAL_WS_PORT: String((terminal.address() as net.AddressInfo).port),
      NOVNC_WS_PORT: String((novnc.address() as net.AddressInfo).port),
      CLAWBOX_ROOT: root,
      CLAWBOX_OPENCLAW_HOME: path.join(root, ".openclaw"),
      CLAWBOX_USER: OWNER,
      CLOUDFLARED_BIN: "/nonexistent/cloudflared",
      CLAWBOX_WS_SESSION_RECHECK_MS: String(RECHECK_MS),
      SHUTDOWN_GRACE_MS: "200",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  server.stdout?.on("data", (b) => { serverLog += b; });
  server.stderr?.on("data", (b) => { serverLog += b; });
  await waitForServer("ws");
  if (tlsPort) await waitForServer("wss");
});

afterAll(async () => {
  if (server && server.exitCode === null) {
    const exited = new Promise((r) => server!.once("exit", r));
    server.kill("SIGTERM");
    await exited;
  }
  await new Promise((r) => gateway?.close(r));
  await new Promise((r) => terminal?.close(r));
  await new Promise((r) => novnc?.close(r));
  await new Promise((r) => vncScreen?.close(r));
  await new Promise((r) => chatty?.close(r));
  await new Promise((r) => flood?.close(r));
  stalledSocket?.destroy(); // it never reads, so it never sees the other side go
  await new Promise((r) => stalled?.close(r));
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

describe("chat socket (the gateway route) and a lapsed session", () => {
  it("refuses a chat upgrade that carries no session at all", async () => {
    expect(await dial("/")).toEqual({ status: 401 });
  });

  it("refuses a chat upgrade whose session has expired", async () => {
    expect(await dial("/", mint(nowS() - 5))).toEqual({ status: 401 });
  });

  it("refuses a chat upgrade whose session a password change revoked", async () => {
    expect(await dial("/", mint(nowS() + 600, {}, 7))).toEqual({ status: 401 });
  });

  it("still proxies a signed-in owner's chat to the gateway", async () => {
    const ws = await open("/", mint(nowS() + 600));
    expect(await echoes(ws, "hello gateway")).toBe(true);
    ws.close();
  });

  it("closes an open chat socket — and the gateway's side of it — once its session expires", async () => {
    const before = upstreams.length;
    const ws = await open("/", mint(nowS() + 2));
    expect(await echoes(ws, "still signed in")).toBe(true);
    const upstream = upstreams[before];
    expect(upstream).toBeDefined();
    const upstreamGone = closedWithin(upstream, 6_000);

    expect(await closedWithin(ws, 6_000)).not.toBeNull();
    expect(await upstreamGone).not.toBeNull();
  });

  it("closes an open chat socket when a password change revokes its session", async () => {
    const ws = await open("/", mint(nowS() + 600));
    expect(await echoes(ws, "before the change")).toBe(true);
    writeConfig(1);
    try {
      expect(await closedWithin(ws, RECHECK_MS * 20)).not.toBeNull();
    } finally {
      writeConfig(0);
    }
  });

  it("closes another ClawBox user's relayed chat with the session-expired code", async () => {
    const ws = await open("/", mint(nowS() + 2, { u: USER, sv: USER_SV }), "ws", false);
    expect(await closedWithin(ws, 6_000)).toBe(4401);
  });
});

describe("the other gated sockets and a lapsed session", () => {
  it("closes an open terminal socket once its session expires", async () => {
    const ws = await open("/terminal-ws", mint(nowS() + 2));
    expect(await echoes(ws, "ls")).toBe(true);
    expect(await closedWithin(ws, 6_000)).not.toBeNull();
  });

  it("keeps a terminal socket whose session is still live", async () => {
    const ws = await open("/terminal-ws", mint(nowS() + 600));
    expect(await closedWithin(ws, RECHECK_MS * 5)).toBeNull();
    expect(await echoes(ws, "pwd")).toBe(true);
    ws.close();
  });
});

// The HTTPS listener relays frames itself (bun cannot pipe a TLS upgrade), so
// it can close the browser's side with the session-expired code.
// Skipped where openssl is missing and no certificate could be made.
describe("the chat socket over HTTPS and a lapsed session", () => {
  const tls = () => tlsPort > 0;

  it("refuses a chat upgrade that carries no session at all", async ({ skip }) => {
    if (!tls()) skip();
    expect(await dial("/", undefined, "wss")).toEqual({ status: 401 });
  });

  it("closes an open chat socket with the session-expired code once its session expires", async ({ skip }) => {
    if (!tls()) skip();
    const before = upstreams.length;
    const ws = await open("/", mint(nowS() + 2), "wss");
    expect(await echoes(ws, "over tls")).toBe(true);
    const upstreamGone = closedWithin(upstreams[before], 6_000);
    expect(await closedWithin(ws, 6_000)).toBe(4401);
    expect(await upstreamGone).not.toBeNull();
  });
});

// The owner's "Share OpenClaw with all users" switch (src/lib/non-owner-scope.ts).
// A raw pipe to the gateway carries the stand-in's greeting through; the user
// relay drops it, because it is no gateway frame — so the greeting is how a
// test tells the two apart.
describe("another ClawBox user's gateway sockets and the OpenClaw sharing switch", () => {
  const carol = () => mint(nowS() + 600, { u: USER, sv: USER_SV });

  /** What the socket hears first within `ms`, or null. */
  async function firstWithin(
    pathname: string,
    cookie: string,
    scheme: "ws" | "wss" = "ws",
    ms = 1_500,
  ): Promise<{ ws: WebSocket; first: string | null }> {
    const result = await dial(pathname, cookie, scheme);
    if (!result.ws) throw new Error(`upgrade of ${pathname} was refused with ${result.status}`);
    const first = await Promise.race([result.first, new Promise<null>((r) => setTimeout(() => r(null), ms))]);
    return { ws: result.ws, first };
  }

  afterEach(() => writeConfig(0));

  it("relays the user's Control UI socket and their own chat socket while OpenClaw is not shared", async () => {
    for (const pathname of ["/", "/user-chat-ws"]) {
      const { ws, first } = await firstWithin(pathname, carol());
      expect(first, pathname).toBeNull();
      ws.close();
    }
  });

  it("pipes the user's Control UI socket to the gateway like the owner's once OpenClaw is shared — their own chat stays relayed", async () => {
    writeConfig(0, true);
    const shared = await firstWithin("/", carol());
    expect(shared.first).toBe(GREETING);
    expect(await echoes(shared.ws, "shared control ui")).toBe(true);
    shared.ws.close();
    const chat = await firstWithin("/user-chat-ws", carol());
    expect(chat.first).toBeNull();
    chat.ws.close();
  });

  it("a user's chat passes nothing on once their password changed, before the watch has looked", async () => {
    const before = upstreams.length;
    const { ws } = await firstWithin("/user-chat-ws", carol());
    await vi.waitFor(() => expect(upstreams.length).toBe(before + 1));
    const heard: string[] = [];
    upstreams[before].on("message", (data) => heard.push(String(data)));
    const closed = closedWithin(ws, RECHECK_MS * 20);
    const file = path.join(root, "data", "config.json");
    fs.writeFileSync(file, JSON.stringify({ session_generation: 0, clawbox_users: [{ username: USER, sv: "fedcba9876543210", admin: true }] }));
    configWrites += 1;
    const stamp = new Date(Date.now() + configWrites * 1_000);
    fs.utimesSync(file, stamp, stamp);
    ws.send(JSON.stringify({ type: "req", id: "conn", method: "connect", params: {} }));
    expect(await closed).toBe(4401);
    expect(heard).toEqual([]);
  });

  it("closes a shared Control UI socket when the owner switches sharing off", async () => {
    writeConfig(0, true);
    const { ws, first } = await firstWithin("/", carol());
    expect(first).toBe(GREETING);
    writeConfig(0, false);
    expect(await closedWithin(ws, RECHECK_MS * 20)).not.toBeNull();
  });

  it("does the same over HTTPS, where the proxy relays frames itself", async ({ skip }) => {
    if (tlsPort === 0) skip();
    const chat = await firstWithin("/", carol(), "wss");
    expect(chat.first).toBeNull();
    chat.ws.close();
    writeConfig(0, true);
    const shared = await firstWithin("/", carol(), "wss");
    expect(shared.first).toBe(GREETING);
    expect(await echoes(shared.ws, "shared over tls")).toBe(true);
    const own = await firstWithin("/user-chat-ws", carol(), "wss");
    expect(own.first).toBeNull();
    own.ws.close();
    writeConfig(0, false);
    expect(await closedWithin(shared.ws, RECHECK_MS * 20)).toBe(4401);
  });

  it("pipes the owner on the user-chat path too, with the prefix stripped", async () => {
    const ws = await open("/user-chat-ws", mint(nowS() + 600));
    expect(await echoes(ws, "owner on the user path")).toBe(true);
    ws.close();
  });
});

// An organisation box (TASK-2435, scripts/org-mode.js): a ClawBox user other
// than the owner keeps their own chat socket and nothing else — the Terminal,
// the remote desktop and the gateway's Control UI (shared or not) answer 403,
// and a Terminal they had open closes once the owner turns the switch on.
describe("an organisation box and another ClawBox user's sockets", () => {
  const carol = () => mint(nowS() + 600, { u: USER, sv: USER_SV });

  afterEach(() => writeConfig(0));

  it("refuses the user's Terminal, remote desktop and Control UI, and keeps the owner's", async () => {
    writeConfig(0, true, true);
    for (const pathname of ["/terminal-ws", "/novnc-ws", "/"]) {
      expect((await dial(pathname, carol())).status, pathname).toBe(403);
    }
    const owner = await open("/terminal-ws", mint(nowS() + 600));
    expect(await echoes(owner, "owner")).toBe(true);
    owner.close();
  });

  it("still relays the user's own chat socket", async () => {
    writeConfig(0, false, true);
    const result = await dial("/user-chat-ws", carol());
    expect(result.ws, "user-chat-ws admitted").toBeDefined();
    result.ws?.close();
  });

  it("closes a Terminal the user had open once the owner turns organisation mode on", async () => {
    const ws = await open("/terminal-ws", carol());
    expect(await echoes(ws, "before")).toBe(true);
    writeConfig(0, false, true);
    expect(await closedWithin(ws, RECHECK_MS * 20)).not.toBeNull();
  });
});

// The Agent Browser's picture of an extra screen (TASK-3885): `/novnc-ws?screen=<id>`
// is bridged to the VNC server the registry names — by id only, under the Remote
// Desktop's own rule — while `/novnc-ws` with no id (or `main`) is still
// websockify's, byte for byte.
describe("an extra screen's picture", () => {
  const owner = () => mint(nowS() + 600);
  const carol = () => mint(nowS() + 600, { u: USER, sv: USER_SV });

  afterEach(() => writeConfig(0));

  /** An admitted screen socket, once the VNC server's banner has come through. */
  async function openScreen(query: string, cookie: string, scheme: "ws" | "wss" = "ws"): Promise<WebSocket> {
    const result = await dial(`/novnc-ws${query}`, cookie, scheme);
    if (!result.ws) throw new Error(`upgrade of ${query} was refused with ${result.status}`);
    const banner = await Promise.race([result.first, new Promise<string>((r) => setTimeout(() => r("(nothing within 5 s)"), 5_000))]);
    if (banner !== VNC_BANNER) throw new Error(`no VNC banner through ${scheme}: ${banner}`);
    return result.ws;
  }

  it("bridges the owner's socket to the screen's VNC server, both ways", async () => {
    const ws = await openScreen("?screen=demo", owner());
    expect(await echoes(ws, "pointer event")).toBe(true);
    ws.close();
  });

  it("waits for a greeting that arrives in pieces, and holds the screen back while the browser does not read", async () => {
    // openScreen has seen the whole banner, sent as "RF" and the rest.
    const ws = await openScreen("?screen=flood", owner());
    let got = 0;
    ws.on("message", (data) => { got += (data as Buffer).length; });
    ws.send("go");
    ws.pause();
    await new Promise((r) => setTimeout(r, 1_500));
    // What is still with the VNC server is not in the web server's memory.
    expect(floodSocket!.writableLength).toBeGreaterThan(FLOOD_BYTES / 2);
    // …and all of it comes once the browser reads again.
    ws.resume();
    await vi.waitFor(() => expect(got).toBe(FLOOD_BYTES), { timeout: 15_000 });
    ws.close();
  });

  it("ends the picture of a VNC server that stopped reading, rather than keep what the browser sends", async () => {
    const ws = await openScreen("?screen=stalled", owner());
    const closed = closedWithin(ws, 10_000);
    for (let i = 0; i < 64 && ws.readyState === WebSocket.OPEN; i++) {
      ws.send(Buffer.alloc(1024 * 1024));
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(await closed).not.toBeNull();
  });

  it("leaves the box's own screen to websockify, with or without the main id", async () => {
    for (const pathname of ["/novnc-ws", "/novnc-ws?screen=main"]) {
      const ws = await open(pathname, owner());
      expect(await echoes(ws, "main screen")).toBe(true);
      ws.close();
    }
  });

  it("refuses an id the registry does not list, a malformed one, and a screen with no id", async () => {
    for (const query of ["?screen=nope", "?screen=../demo", "?screen=DEMO", "?screen=", "?screen=demo.json"]) {
      expect((await dial(`/novnc-ws${query}`, owner())).status, query).toBe(404);
    }
  });

  it("refuses a caller with no session, an expired one, and the assistant's bearer alone", async () => {
    expect((await dial("/novnc-ws?screen=demo")).status).toBe(401);
    expect((await dial("/novnc-ws?screen=demo", mint(nowS() - 5))).status).toBe(401);
    expect((await dial("/novnc-ws?screen=demo", undefined, "ws", { authorization: "Bearer agent-token" })).status).toBe(401);
  });

  it("admits another ClawBox user on a home box and closes their picture when the owner turns organisation mode on", async () => {
    const ws = await openScreen("?screen=demo", carol());
    expect(await echoes(ws, "still allowed")).toBe(true);
    writeConfig(0, false, true);
    expect(await closedWithin(ws, RECHECK_MS * 20)).not.toBeNull();
  });

  it("refuses a member of staff on an organisation box — for an extra screen as for the main one", async () => {
    writeConfig(0, false, true);
    expect((await dial("/novnc-ws?screen=demo", carol())).status).toBe(403);
    expect((await dial("/novnc-ws?screen=nope", carol())).status).toBe(403);
    const ws = await openScreen("?screen=demo", owner());
    expect(await echoes(ws, "the owner's")).toBe(true);
    ws.close();
  });

  it("ends the picture with the session, like every gated socket", async () => {
    const ws = await openScreen("?screen=demo", mint(nowS() + 2));
    expect(await echoes(ws, "signed in")).toBe(true);
    expect(await closedWithin(ws, 6_000)).not.toBeNull();
  });

  it("closes the socket of a screen whose VNC server is not there", async () => {
    const result = await dial("/novnc-ws?screen=dead", owner());
    expect(result.ws, "the upgrade itself is admitted").toBeDefined();
    expect(await closedWithin(result.ws!, 5_000)).not.toBeNull();
  });

  it("ends the picture of a port that is not a VNC server, and says nothing to it", async () => {
    const result = await dial("/novnc-ws?screen=chatty", owner());
    expect(result.ws, "the upgrade itself is admitted").toBeDefined();
    result.ws!.send("GET /json/list HTTP/1.1\r\n\r\n");
    expect(await closedWithin(result.ws!, 5_000)).not.toBeNull();
    expect(chattyHeard).toEqual([]);
  });

  it("does the same over HTTPS, where the proxy relays frames itself", async ({ skip }) => {
    if (!tlsPort) skip();
    const ws = await openScreen("?screen=demo", owner(), "wss");
    expect(await echoes(ws, "over tls")).toBe(true);
    ws.close();
    expect((await dial("/novnc-ws?screen=nope", owner(), "wss")).status).toBe(404);
  });
});

describe("a paired phone's open connections (TASK-3923)", () => {
  const PHONE = "0123456789abcdef0123456789abcdef";
  const OTHER = "f".repeat(32);
  const phone = (extra: Record<string, unknown> = {}) => mint(nowS() + 600, { u: OWNER, pd: PHONE, ...extra });

  /** An HTTP answer still being sent; `ended` settles when the box cuts it. */
  async function stream(pathname: string, cookie?: string) {
    const res = await new Promise<http.IncomingMessage>((resolve, reject) => {
      http.get({ host: "127.0.0.1", port, path: pathname, headers: cookie ? { cookie: `clawbox_session=${cookie}` } : {} }, resolve).once("error", reject);
    });
    expect(res.statusCode).toBe(200);
    await new Promise((r) => res.once("data", r));
    const state = { cut: false };
    res.on("error", () => {});
    res.once("close", () => { state.cut = true; });
    return { state, close: () => res.destroy() };
  }

  beforeEach(() => writeConfig(0, false, false, [PHONE, OTHER]));
  afterEach(() => writeConfig(0));

  it.each([
    ["Revoke", () => writeConfig(0, false, false, [OTHER])],
    ["a password change", () => writeConfig(1, false, false, [PHONE, OTHER])],
  ])("%s ends its socket and its streams, and leaves a browser's stream as it was", async (_name, end) => {
    const { mintAppToken } = createRequire(import.meta.url)("../../../scripts/app-proxy-token.js");
    const token = mintAppToken({ secret: SECRET, appId: "notes", sessionGen: 0, claims: { exp: nowS() + 600, u: OWNER, pd: PHONE } });
    const ws = await open("/terminal-ws", phone());
    const chat = await stream("/setup-api/chat/stream", phone());
    const app = await stream(`/apps/notes/~s/${token}/stream`);
    const browser = await stream("/setup-api/chat/stream", mint(nowS() + 600, { u: OWNER }));
    // Several looks at the session go by, and nothing in use is touched.
    await new Promise((r) => setTimeout(r, RECHECK_MS * 3));
    expect([chat.state.cut, app.state.cut, browser.state.cut]).toEqual([false, false, false]);
    const closed = closedWithin(ws, RECHECK_MS * 20);
    end();
    expect(await closed).not.toBeNull();
    await vi.waitFor(() => expect([chat.state.cut, app.state.cut]).toEqual([true, true]), { timeout: RECHECK_MS * 20 });
    expect(browser.state.cut).toBe(false);
    expect((await dial("/terminal-ws", phone())).status).toBe(401);
    browser.close();
  });

  it("the request that ends the session still gets its answer; a stream begun after that, and an upload, are cut", async () => {
    const send = (pathname: string, body: string, length: number) => new Promise<string>((resolve) => {
      const req = http.request({ host: "127.0.0.1", port, method: "POST", path: pathname, headers: { cookie: `clawbox_session=${phone()}`, "content-length": length } }, (res) => {
        let text = "";
        res.on("data", (d) => { text += d; }).on("error", () => {}).on("close", () => resolve(`${res.statusCode} ${text}${res.complete ? "" : " (cut)"}`));
      });
      req.on("error", () => resolve("cut"));
      req.write(body);
      if (body.length === length) req.end();
    });
    const answers = Promise.all([send("/setup-api/slow", "{}", 2), send("/setup-api/late", "{}", 2), send("/setup-api/slow", "{}", 9)]);
    await new Promise((r) => setTimeout(r, RECHECK_MS));
    writeConfig(1, false, false, [PHONE, OTHER]);
    expect(await answers).toEqual(["200 next", "200 started (cut)", "cut"]);
  });

  it("a stream is cut when the phone's session runs out", async () => {
    const chat = await stream("/setup-api/chat/stream", mint(nowS() + 2, { u: OWNER, pd: PHONE }));
    expect(chat.state.cut).toBe(false);
    await vi.waitFor(() => expect(chat.state.cut).toBe(true), { timeout: 6_000 });
  });
});
