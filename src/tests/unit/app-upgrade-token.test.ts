import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { spawn, type ChildProcess } from "child_process";
import crypto from "crypto";
import fs from "fs";
import net from "net";
import os from "os";
import path from "path";
import { WebSocket, WebSocketServer } from "ws";
import { mintAppToken } from "../../../scripts/app-proxy-token.js";

// A project app's socket through production-server.js, end to end: the REAL
// entry point, booted from a scratch copy with a stand-in Next server, and
// the app's own socket server in this process — whose working directory is
// the repository, which is therefore the "project folder" the listener check
// wants. The sandboxed document that opens the socket carries no cookie, so
// the socket must bring the window's app token (scripts/app-proxy-token.js)
// or a session; nothing else is let through, loopback included.

vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

const REPO = process.cwd();
const SECRET = "b".repeat(64);
const USER = "carol";
const USER_SV = "0123456789abcdef";

let root: string;
let server: ChildProcess | null = null;
let serverLog = "";
let port = 0;
let app: WebSocketServer;
let terminal: WebSocketServer;
/** The request paths the app's socket server was asked for. */
const appSaw: string[] = [];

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

function echoServer(onUrl?: (url: string) => void): Promise<WebSocketServer> {
  return new Promise((resolve) => {
    const wss: WebSocketServer = new WebSocketServer({ port: 0, host: "127.0.0.1" }, () => resolve(wss));
    wss.on("connection", (ws: WebSocket, req) => {
      onUrl?.(req.url ?? "");
      ws.on("message", (data, isBinary) => ws.send(data, { binary: isBinary }));
    });
  });
}

const nowS = () => Math.floor(Date.now() / 1000);

/** A `clawbox_session` value the way src/lib/auth.ts mints one. */
function cookie(exp: number, extra: Record<string, unknown> = {}): string {
  const payload = Buffer.from(JSON.stringify({ exp, gen: 0, ...extra })).toString("base64url");
  return `${payload}.${crypto.createHmac("sha256", SECRET).update(payload).digest("hex")}`;
}

function token(appId: string, claims: Record<string, unknown> = {}, secret = SECRET): string {
  return mintAppToken({ secret, appId, sessionGen: 0, claims: { exp: nowS() + 600, ...claims } });
}

let configWrites = 0;
function writeConfig(orgMode: boolean) {
  const file = path.join(root, "data", "config.json");
  fs.writeFileSync(file, JSON.stringify({ session_generation: 0, clawbox_users: [{ username: USER, sv: USER_SV }], ...(orgMode ? { org_mode: true } : {}) }));
  configWrites += 1;
  const stamp = new Date(Date.now() + configWrites * 1_000);
  fs.utimesSync(file, stamp, stamp);
}

/** The status an upgrade was refused with, or "open" once the app echoed through it. */
function dial(pathname: string, headers: Record<string, string> = {}): Promise<number | "open"> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${pathname}`, { headers });
    ws.once("open", () => {
      ws.once("message", (data) => {
        resolve(String(data) === "ping" ? "open" : -1);
        ws.close();
      });
      ws.send("ping");
    });
    ws.once("unexpected-response", (_req, res) => {
      resolve(res.statusCode ?? 0);
      res.resume();
      ws.terminate();
    });
    ws.once("error", reject);
  });
}

/** An app socket opened on `pathname`, once the app has echoed through it. */
function openSocket(pathname: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${pathname}`);
    ws.once("open", () => {
      ws.once("message", () => resolve(ws));
      ws.send("ping");
    });
    ws.once("unexpected-response", (_req, res) => reject(new Error(`refused with ${res.statusCode}`)));
    ws.once("error", reject);
  });
}

/** True once the socket closes within `ms`. */
function closesWithin(ws: WebSocket, ms: number): Promise<boolean> {
  if (ws.readyState === WebSocket.CLOSED) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    ws.once("close", () => { clearTimeout(timer); resolve(true); });
  });
}

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "clawbox-app-upgrade-"));
  fs.copyFileSync(path.join(REPO, "production-server.js"), path.join(root, "production-server.js"));
  fs.mkdirSync(path.join(root, "scripts"));
  for (const name of fs.readdirSync(path.join(REPO, "scripts"))) {
    if (name.endsWith(".js")) fs.copyFileSync(path.join(REPO, "scripts", name), path.join(root, "scripts", name));
  }
  fs.mkdirSync(path.join(root, "config"));
  fs.copyFileSync(path.join(REPO, "config", "org-staff-policy.json"), path.join(root, "config", "org-staff-policy.json"));
  fs.symlinkSync(path.join(REPO, "node_modules"), path.join(root, "node_modules"));
  fs.mkdirSync(path.join(root, ".next", "standalone"), { recursive: true });
  fs.writeFileSync(
    path.join(root, ".next", "standalone", "server.js"),
    'const s = require("http").createServer((q, r) => r.end("next")); s.on("upgrade", (q, sock) => sock.destroy()); s.listen(Number(process.env.PORT), "127.0.0.1");',
  );
  fs.mkdirSync(path.join(root, "data"));
  fs.writeFileSync(path.join(root, "data", ".session-secret"), SECRET);
  writeConfig(false);

  app = await echoServer((url) => appSaw.push(url));
  terminal = await echoServer();
  // The app, registered the way registerServerApp leaves it.
  fs.mkdirSync(path.join(root, "data", "webapps", "notes"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "data", "webapps", "notes", "meta.json"),
    JSON.stringify({ name: "notes", port: (app.address() as net.AddressInfo).port, directory: REPO }),
  );
  port = await freePort();
  server = spawn(process.execPath, [path.join(root, "production-server.js")], {
    cwd: root,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: root,
      NODE_ENV: "production",
      PORT: String(port),
      HTTPS_PORT: "0",
      GATEWAY_PORT: String(await freePort()),
      TERMINAL_WS_PORT: String((terminal.address() as net.AddressInfo).port),
      CLAWBOX_ROOT: root,
      CLAWBOX_OPENCLAW_HOME: path.join(root, ".openclaw"),
      CLAWBOX_USER: "clawbox",
      CLOUDFLARED_BIN: "/nonexistent/cloudflared",
      CLAWBOX_WS_SESSION_RECHECK_MS: "200",
      SHUTDOWN_GRACE_MS: "200",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  server.stdout?.on("data", (b) => { serverLog += b; });
  server.stderr?.on("data", (b) => { serverLog += b; });
  const deadline = Date.now() + 30_000;
  for (;;) {
    if (server.exitCode !== null) throw new Error(`production-server.js exited:\n${serverLog}`);
    if (await dial("/terminal-ws", { cookie: `clawbox_session=${cookie(nowS() + 600)}` }).catch(() => 0) === "open") break;
    if (Date.now() > deadline) throw new Error(`production-server.js never proxied an upgrade:\n${serverLog}`);
    await new Promise((r) => setTimeout(r, 100));
  }
});

afterAll(async () => {
  if (server && server.exitCode === null) {
    const exited = new Promise((r) => server!.once("exit", r));
    server.kill("SIGTERM");
    await exited;
  }
  await new Promise((r) => app?.close(r));
  await new Promise((r) => terminal?.close(r));
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

describe("a project app's socket (/apps/<id>/…)", () => {
  it("refuses an upgrade that brings neither a token nor a session — from loopback, or saying it came through the tunnel", async () => {
    const before = appSaw.length;
    expect(await dial("/apps/notes/socket")).toBe(401);
    expect(await dial("/apps/notes/socket", { "cf-connecting-ip": "203.0.113.7", "x-forwarded-proto": "https", "x-forwarded-for": "203.0.113.7" })).toBe(401);
    expect(await dial("/apps/notes/socket", { origin: "null" })).toBe(401);
    expect(appSaw.length).toBe(before);
  });

  it("opens with the window's token, and the app sees its own path without it", async () => {
    expect(await dial(`/apps/notes/~s/${token("notes")}/socket?room=1`)).toBe("open");
    expect(appSaw.at(-1)).toBe("/apps/notes/socket?room=1");
  });

  it("refuses another app's token, an expired one and one signed with another secret", async () => {
    const before = appSaw.length;
    expect(await dial(`/apps/notes/~s/${token("other")}/socket`)).toBe(401);
    expect(await dial(`/apps/notes/~s/${token("notes", { exp: nowS() - 1 })}/socket`)).toBe(401);
    expect(await dial(`/apps/notes/~s/${token("notes", {}, "c".repeat(64))}/socket`)).toBe(401);
    expect(await dial(`/apps/notes/~s/${token("notes", { exp: nowS() - 1 })}/socket`, { "cf-connecting-ip": "203.0.113.7" })).toBe(401);
    expect(appSaw.length).toBe(before);
  });

  it("closes a socket the token opened once the token runs out — not before", async () => {
    const ws = await openSocket(`/apps/notes/~s/${token("notes", { exp: nowS() + 3 })}/socket`);
    expect(await closesWithin(ws, 1_000)).toBe(false);
    expect(await closesWithin(ws, 6_000)).toBe(true);
  });

  it("closes a member of staff's socket when org mode is switched on", async () => {
    const ws = await openSocket(`/apps/notes/~s/${token("notes", { u: USER, sv: USER_SV })}/socket`);
    const owner = await openSocket(`/apps/notes/~s/${token("notes")}/socket`);
    writeConfig(true);
    try {
      expect(await closesWithin(ws, 4_000)).toBe(true);
      expect(await closesWithin(owner, 1_000)).toBe(false);
    } finally {
      writeConfig(false);
      owner.close();
    }
  });

  it("still opens for a signed-in owner's cookie, and refuses a member of staff on an organisation box", async () => {
    expect(await dial("/apps/notes/socket", { cookie: `clawbox_session=${cookie(nowS() + 600)}` })).toBe("open");
    const staff = { u: USER, sv: USER_SV };
    expect(await dial(`/apps/notes/~s/${token("notes", staff)}/socket`)).toBe("open");
    writeConfig(true);
    try {
      expect(await dial(`/apps/notes/~s/${token("notes", staff)}/socket`)).toBe(403);
      expect(await dial("/apps/notes/socket", { cookie: `clawbox_session=${cookie(nowS() + 600, staff)}` })).toBe(403);
    } finally {
      writeConfig(false);
    }
  });
});
