/**
 * @vitest-environment node
 *
 * A legacy `location.hostname:<port>` stub, and what the owner sees when the
 * server behind it is not running.
 *
 * Before `/apps/<id>/` existed (src/lib/app-proxy.ts) an app with a server of
 * its own was put on the desktop as a one-file redirect to `host:port`. Those
 * stubs are still on disk on every box that shipped. With the server down the
 * window was an empty white rectangle (ERR_CONNECTION_REFUSED, rendered by
 * Chromium inside the frame) and nothing on the desktop said whether the app
 * was broken, gone, or merely not started — the sweep found two of them,
 * Tinder Clone blank and Cool Game showing an upstream's bare "Not Found".
 *
 * These cases run the real route against a real temp box: real files, a real
 * listener, the real `ss` check.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawn, type ChildProcess } from "child_process";
import fs from "fs";
import http from "http";
import os from "os";
import path from "path";
import type { AddressInfo } from "net";
import { NextRequest } from "next/server";
import { saveEnv } from "@/tests/helpers/env";
import { FRAME_CAPTURE_GUEST_SNIPPET } from "@/lib/screenshot/frame-capture-guest";

/** A served page without the Screenshot app's frame-capture guest every page carries (TASK-3124, webapps.test.ts). */
const asWritten = (page: string) => page.replace(FRAME_CAPTURE_GUEST_SNIPPET, "");

// One case spawns a real server from inside a project folder (the only way to
// earn an "owned" verdict), and every case shells out to `ss`.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

vi.mock("@/lib/pending-actions", () => ({ pushPendingAction: async () => undefined }));
// Registering an app draws it a picture; not on a test box.
vi.mock("@/lib/webapp-icon", () => ({
  ensureWebappIcon: async () => undefined,
  htmlHint: () => "",
  iconColorFor: (_id: string, named?: string) => named || "#f97316",
  safeAppId: (id: string) => (/^[a-zA-Z0-9_-]{1,64}$/.test(id) ? id : null),
}));

let GET: (req: NextRequest) => Promise<Response>;
let appProxy: typeof import("@/lib/app-proxy");
let base: string;
let root: string;
let projects: string;
let restore: () => void;

/** The stub the box used to write: a redirect to the box's hostname and a port. */
function legacyStub(port: number): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>Cool Game</title></head><body><script>location.replace(location.protocol+'//'+location.hostname+':${port}/');</script></body></html>`;
}

function installApp(id: string, name: string, html: string): void {
  const dir = path.join(root, "data", "webapps", id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "index.html"), html);
  fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify({ name, color: "#f97316", icon: "" }));
}

function get(id: string): Promise<Response> {
  return GET(new NextRequest(new URL(`http://localhost/setup-api/webapps?app=${id}`)));
}

/** A listener of THIS process, whose working directory is the repository. */
async function listen(): Promise<{ port: number; close: () => Promise<void> }> {
  const server = http.createServer((_req, res) => res.end("ok"));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: (server.address() as AddressInfo).port,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

/** A listener that really runs FROM `cwd` — what the proxy calls the project's own. */
async function listenFrom(cwd: string): Promise<{ port: number; kill: () => void }> {
  const child: ChildProcess = spawn(
    process.execPath,
    ["-e", "const s=require('http').createServer((q,r)=>r.end('ok'));s.listen(0,'127.0.0.1',()=>console.log(s.address().port))"],
    { cwd, stdio: ["ignore", "pipe", "ignore"] },
  );
  const port = await new Promise<number>((resolve, reject) => {
    let seen = "";
    child.stdout?.on("data", (d: Buffer) => {
      seen += d.toString();
      // Wait for the newline the child's console.log writes. A pipe promises
      // no chunk boundaries, so resolving on the first non-empty chunk read a
      // split "4230\n" as "42" and the case then probed a port nothing was
      // listening on — a flake that only ever showed up on a loaded runner.
      const end = seen.indexOf("\n");
      if (end !== -1) resolve(Number(seen.slice(0, end).trim()));
    });
    child.on("exit", () => reject(new Error("the project's server exited before it listened")));
  });
  return { port, kill: () => child.kill("SIGKILL") };
}

beforeEach(async () => {
  restore = saveEnv("HOME", "CLAWBOX_ROOT");
  base = fs.mkdtempSync(path.join(os.tmpdir(), "webapp-stub-"));
  root = path.join(base, "clawbox");
  projects = path.join(base, "Projects");
  fs.mkdirSync(path.join(root, "data"), { recursive: true });
  fs.mkdirSync(projects, { recursive: true });
  fs.writeFileSync(
    path.join(root, "data", "config.json"),
    JSON.stringify({ coding_agent_default_directory: projects }),
  );
  process.env.HOME = base;
  process.env.CLAWBOX_ROOT = root;
  vi.resetModules();
  appProxy = await import("@/lib/app-proxy");
  appProxy._resetListenerCacheForTests();
  GET = (await import("@/app/setup-api/webapps/route")).GET;
});

afterEach(() => {
  restore();
  fs.rmSync(base, { recursive: true, force: true });
});

describe("a legacy stub whose server is not running", () => {
  it("answers in the box's own words instead of a blank frame", async () => {
    // A port nothing has ever listened on for this box.
    const free = await listen();
    await free.close();
    appProxy._resetListenerCacheForTests();
    installApp("cool-game", "Cool Game", legacyStub(free.port));

    const res = await get("cool-game");
    const body = await res.text();
    expect(res.status).toBe(502);
    expect(res.headers.get("Content-Type")).toContain("text/html");
    expect(body).toContain("Cool Game");
    // The same sentence /apps/<id>/ answers with — one box, one explanation.
    expect(body).toContain(appProxy.listenerRefusal("not_listening", free.port));
    // And nothing of the stub: no redirect for the frame to follow into
    // Chromium's error page.
    expect(body).not.toContain("location.hostname");
  });

  it("leaves the stub alone while something is answering on the port", async () => {
    // The listener is not the project's own, so the proxy would refuse it —
    // but the redirect still reaches it on the LAN, exactly as it does today.
    const other = await listen();
    try {
      const html = legacyStub(other.port);
      installApp("tinder-clone", "Tinder Clone", html);
      const res = await get("tinder-clone");
      expect(res.status).toBe(200);
      expect(asWritten(await res.text())).toBe(html);
    } finally {
      await other.close();
    }
  });

  it("serves a real one-file app that merely reads its own hostname", async () => {
    const app = `<!doctype html><html><body><h1>Notes</h1><script>document.title=location.hostname;</script></body></html>`;
    installApp("notes", "Notes", app);
    const res = await get("notes");
    expect(res.status).toBe(200);
    expect(asWritten(await res.text())).toBe(app);
  });
});

describe("a legacy stub whose project declares its port", () => {
  it("is migrated to /apps/<id>/ once, on disk and on the desktop", async () => {
    const directory = path.join(projects, "tinder-clone");
    fs.mkdirSync(directory, { recursive: true });
    const server = await listenFrom(directory);
    try {
      fs.writeFileSync(
        path.join(directory, "clawbox.json"),
        JSON.stringify({ name: "Tinder Clone", kind: "server", port: server.port }),
      );
      // The stub points at a port nothing serves; the manifest is the truth.
      installApp("tinder-clone", "Tinder Clone", legacyStub(4230));

      // Sent on by a redirect, not a script: see the next block.
      const res = await get("tinder-clone");
      expect(res.status).toBe(302);
      expect(res.headers.get("Location")).toBe("/apps/tinder-clone/");

      // Written through, so the next open costs no listener check…
      const onDisk = fs.readFileSync(path.join(root, "data", "webapps", "tinder-clone", "index.html"), "utf-8");
      expect(onDisk).toContain("/apps/tinder-clone/");
      const meta = JSON.parse(fs.readFileSync(path.join(root, "data", "webapps", "tinder-clone", "meta.json"), "utf-8"));
      expect(meta).toMatchObject({ name: "Tinder Clone", port: server.port, directory });
      // …and the desktop icon now opens a path, not a host and a port.
      const config = JSON.parse(fs.readFileSync(path.join(root, "data", "config.json"), "utf-8"));
      expect(config["pref:installed_meta"]["tinder-clone"].webappUrl).toBe("/apps/tinder-clone/");
    } finally {
      server.kill();
    }
  });

  it("keeps the stub when the manifest's port has nothing on it but the stub's does", async () => {
    const directory = path.join(projects, "half-moved");
    fs.mkdirSync(directory, { recursive: true });
    const running = await listen();
    try {
      const dead = await listen();
      await dead.close();
      appProxy._resetListenerCacheForTests();
      fs.writeFileSync(
        path.join(directory, "clawbox.json"),
        JSON.stringify({ name: "Half Moved", port: dead.port }),
      );
      const html = legacyStub(running.port);
      installApp("half-moved", "Half Moved", html);
      // A migration that cannot be verified must not take a working app away.
      const res = await get("half-moved");
      expect(res.status).toBe(200);
      expect(asWritten(await res.text())).toBe(html);
    } finally {
      await running.close();
    }
  });
});

// The desktop opened a server app at /setup-api/webapps?app=<id> once its
// icon was drawn (src/lib/webapp-icon.ts). That page was the stub, whose
// `location.replace` — a navigation the sandboxed frame makes itself — sends
// no cookie, so the signed-in owner got the box's login screen in the app.
describe("a registered server app's page", () => {
  it("sends the frame to /apps/<id>/ with a redirect, which keeps the owner's session", async () => {
    installApp("audiobook-player", "Audiobook Player", "<script>location.replace(\"/apps/audiobook-player/\")</script>");
    fs.writeFileSync(
      path.join(root, "data", "webapps", "audiobook-player", "meta.json"),
      JSON.stringify({ name: "Audiobook Player", port: 4240, directory: path.join(projects, "audiobook-player") }),
    );
    const res = await get("audiobook-player");
    expect(res.status).toBe(302);
    // Relative: through a tunnel the owner's address is not this server's.
    expect(res.headers.get("Location")).toBe("/apps/audiobook-player/");
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    // Its other files are still served as files.
    fs.writeFileSync(path.join(root, "data", "webapps", "audiobook-player", "x.txt"), "x");
    const asset = await GET(new NextRequest(new URL("http://localhost/setup-api/webapps?app=audiobook-player&file=x.txt")));
    expect(asset.status).toBe(200);
  });

  it("leaves a page with no port on its registration exactly as it was", async () => {
    const app = "<!doctype html><h1>Notes</h1>";
    installApp("notes", "Notes", app);
    const res = await get("notes");
    expect(res.status).toBe(200);
    expect(asWritten(await res.text())).toBe(app);
  });
});

// TASK-3482: an app style's CSS could carry a stub past LEGACY_STUB_MAX_BYTES,
// and GET would then serve the redirect as an ordinary page.
describe("a legacy stub sent with an app style", () => {
  it("is refused, so GET still knows the stub for one", async () => {
    // The kit is read from the install (src/lib/app-styles.ts); this checkout is one.
    fs.symlinkSync(path.join(process.cwd(), "public"), path.join(root, "public"));
    const free = await listen();
    await free.close();
    appProxy._resetListenerCacheForTests();
    const stub = legacyStub(free.port).replace("</body>", `<!-- ${"x".repeat(3000)} --></body>`);
    installApp("cool-game", "Cool Game", stub);
    const { POST } = await import("@/app/setup-api/webapps/route");
    const post = (body: object) => POST(new NextRequest(new URL("http://localhost/setup-api/webapps"), { method: "POST", body: JSON.stringify(body) }));

    const update = await post({ appId: "cool-game", html: stub, style: "03-swiss-grid" });
    expect((await get("cool-game")).status).toBe(502);
    expect(update.status).toBe(400);
    expect(fs.readFileSync(path.join(root, "data", "webapps", "cool-game", "index.html"), "utf8")).toBe(stub);
    expect((await post({ appId: "new-game", name: "New Game", html: stub, style: "03-swiss-grid" })).status).toBe(400);
    expect(fs.existsSync(path.join(root, "data", "webapps", "new-game"))).toBe(false);

    // Nor does a stub inherit the style of the styled page it replaces.
    const styled = await post({ appId: "old-game", name: "Old Game", html: "<!doctype html><h1>Old Game</h1>", style: "03-swiss-grid" });
    expect(styled.status).toBe(200);
    expect(fs.readFileSync(path.join(root, "data", "webapps", "old-game", "index.html"), "utf8")).toContain('data-clawbox-style="03-swiss-grid"');
    expect((await post({ appId: "old-game", html: stub })).status).toBe(200);
    expect((await get("old-game")).status).toBe(502);
    expect(fs.readFileSync(path.join(root, "data", "webapps", "old-game", "index.html"), "utf8")).toBe(stub);
  });

  it("is only a page GET would read as a stub: one over the limit in bytes takes its style", async () => {
    fs.symlinkSync(path.join(process.cwd(), "public"), path.join(root, "public"));
    const free = await listen();
    await free.close();
    appProxy._resetListenerCacheForTests();
    // Under the limit in characters, over it in UTF-8 bytes: GET serves it as a page.
    const page = legacyStub(free.port).replace("</body>", `<p>${"я".repeat(2000)}</p></body>`);
    expect(page.length).toBeLessThanOrEqual(4096);
    expect(Buffer.byteLength(page, "utf-8")).toBeGreaterThan(4096);
    const { POST } = await import("@/app/setup-api/webapps/route");
    const res = await POST(new NextRequest(new URL("http://localhost/setup-api/webapps"), { method: "POST", body: JSON.stringify({ appId: "big-page", name: "Big Page", html: page, style: "03-swiss-grid" }) }));
    expect(res.status).toBe(200);
    expect(fs.readFileSync(path.join(root, "data", "webapps", "big-page", "index.html"), "utf8")).toContain('data-clawbox-style="03-swiss-grid"');
  });

  it("is asked of the page as it will be saved: a shorter style block that brings a redirect page to the limit is refused", async () => {
    fs.symlinkSync(path.join(process.cwd(), "public"), path.join(root, "public"));
    const free = await listen();
    await free.close();
    appProxy._resetListenerCacheForTests();
    const { POST } = await import("@/app/setup-api/webapps/route");
    const { injectAppStyle } = await import("@/lib/app-styles");
    const post = (body: object) => POST(new NextRequest(new URL("http://localhost/setup-api/webapps"), { method: "POST", body: JSON.stringify(body) }));
    expect((await post({ appId: "cross-game", name: "Cross Game", html: "<!doctype html><html><head><title>Cross Game</title></head><body></body></html>", style: "12-warm-organic" })).status).toBe(200);
    const file = path.join(root, "data", "webapps", "cross-game", "index.html");
    const saved = fs.readFileSync(file, "utf8");
    // The whole page sent back with its old block still in it, now a redirect one byte over the limit.
    let resend = saved.replace("</body>", `<script>location.replace(location.protocol+'//'+location.hostname+':${free.port}/');</script></body>`);
    resend = resend.replace("</body>", `<!-- ${"x".repeat(4097 - Buffer.byteLength(resend, "utf-8") - 9)} --></body>`);
    expect(Buffer.byteLength(resend, "utf-8")).toBe(4097);
    expect(Buffer.byteLength(injectAppStyle(resend, "03-swiss-grid"), "utf-8")).toBeLessThanOrEqual(4096);

    // POST and GET agree: no 200 publish followed by GET's 502.
    const update = await post({ appId: "cross-game", html: resend, style: "03-swiss-grid" });
    expect(update.status).toBe(400);
    expect((await get("cross-game")).status).toBe(200);
    expect(fs.readFileSync(file, "utf8")).toBe(saved);
    expect((await post({ appId: "cross-new", name: "Cross New", html: resend, style: "03-swiss-grid" })).status).toBe(400);
    expect(fs.existsSync(path.join(root, "data", "webapps", "cross-new"))).toBe(false);
  });
});
