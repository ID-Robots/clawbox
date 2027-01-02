/**
 * @vitest-environment node
 *
 * `/apps/<id>/…` proxied to the project's own server: a real HTTP server on
 * a free port stands in for the app. The path reaches it unchanged (or
 * stripped when the manifest says so), the owner's cookie never does, an
 * HTML document comes back under the CSP sandbox, and an app that is not
 * listening is a plain 502 with the remedy.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "fs";
import http from "http";
import zlib from "zlib";
import os from "os";
import path from "path";
import type { AddressInfo } from "net";
import { NextRequest } from "next/server";
import { saveEnv } from "@/tests/helpers/env";
import { FRAME_CAPTURE_GUEST_SNIPPET } from "@/lib/screenshot/frame-capture-guest";

type Handler = (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void;

// Whether the request's session is the owner's: the failure page is theirs alone.
const ownerSession = vi.hoisted(() => ({ value: true }));
vi.mock("@/lib/owner-session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/owner-session")>()),
  hasOwnerSession: async () => ownerSession.value,
}));
// The session generation, read by read, when a test scripts one (a password
// change in the middle of a request); and the generation every cookie was
// checked against.
const generation = vi.hoisted(() => ({ reads: [] as number[], checked: [] as (number | undefined)[] }));
vi.mock("@/lib/auth", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/auth")>();
  return {
    ...real,
    getSessionGeneration: async () => (generation.reads.length > 1 ? generation.reads.shift()! : generation.reads.length === 1 ? generation.reads[0] : real.getSessionGeneration()),
    readSessionClaims: (cookie: string, secret: string, gen?: number) => {
      generation.checked.push(gen);
      return real.readSessionClaims(cookie, secret, gen);
    },
  };
});

let routes: typeof import("@/app/apps/[id]/[[...path]]/route");
let server: http.Server;
let port: number;
let seen: { method: string; url: string; headers: http.IncomingHttpHeaders; body: string }[];
let handler: Handler;
let base: string;
let root: string;
let restore: () => void;

/** Register the app on the test's own server: this process listens, from the repository, so the "project" is the working directory. */
function meta(id: string, extra: Record<string, unknown> = {}) {
  const dir = path.join(root, "data", "webapps", id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify({ name: id, color: "#f97316", icon: "", port, directory: process.cwd(), ...extra }));
}

function req(pathname: string, init: { method?: string; body?: string; headers?: Record<string, string>; cookie?: string } = {}): NextRequest {
  const headers = new Headers(init.headers ?? {});
  headers.set("host", "box.local");
  if (init.cookie) headers.set("cookie", init.cookie);
  return new NextRequest(`http://box.local${pathname}`, { method: init.method, body: init.body, headers });
}

function ctx(id: string, rest: string[] = []) {
  return { params: Promise.resolve({ id, path: rest }) };
}

beforeEach(async () => {
  restore = saveEnv("HOME", "CLAWBOX_ROOT");
  ownerSession.value = true;
  generation.reads = [];
  generation.checked = [];
  base = fs.mkdtempSync(path.join(os.tmpdir(), "app-proxy-route-"));
  root = path.join(base, "clawbox");
  fs.mkdirSync(path.join(root, "data"), { recursive: true });
  fs.writeFileSync(path.join(root, "data", "config.json"), JSON.stringify({}));
  process.env.HOME = base;
  process.env.CLAWBOX_ROOT = root;
  seen = [];
  handler = (_req, res, _body) => { res.writeHead(200, { "content-type": "text/plain" }); res.end("ok"); };
  server = http.createServer((r, res) => {
    let body = "";
    r.on("data", (c) => { body += c; });
    r.on("end", () => { seen.push({ method: r.method ?? "", url: r.url ?? "", headers: r.headers, body }); handler(r, res, body); });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
  vi.resetModules();
  routes = await import("@/app/apps/[id]/[[...path]]/route");
  (await import("@/lib/app-proxy"))._resetListenerCacheForTests();
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  restore();
  fs.rmSync(base, { recursive: true, force: true });
});

describe("the app proxy", () => {
  // TASK-4279: Next hands this route only the first 10 MB of a body.
  it("refuses a body past 10 MB in words, and never hands the app a cut one as whole", async () => {
    meta("site");
    const declared = await routes.POST(req("/apps/site/up", { method: "POST", body: "cut", headers: { "content-length": String(12 * 1024 * 1024) } }), ctx("site", ["up"]));
    expect(declared.status).toBe(413);
    expect(await declared.text()).toContain("over 10 MB");
    const undeclared = await routes.POST(req("/apps/site/up", { method: "POST", body: "x".repeat(10 * 1024 * 1024 - 100) }), ctx("site", ["up"]));
    expect(undeclared.status).toBe(502);
    expect(seen).toEqual([]);
  });

  it("forwards the path unchanged, with the query, and never the owner's cookie", async () => {
    meta("site");
    const res = await routes.GET(req("/apps/site/api/items?page=2", { cookie: "clawbox_session=secret" }), ctx("site", ["api", "items"]));
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ok");
    expect(seen).toHaveLength(1);
    expect(seen[0].url).toBe("/apps/site/api/items?page=2");
    expect(seen[0].headers.cookie).toBeUndefined();
    expect(seen[0].headers.host).toBe(`127.0.0.1:${port}`);
    expect(seen[0].headers["x-forwarded-host"]).toBe("box.local");
    expect(seen[0].headers["x-forwarded-prefix"]).toBe("/apps/site");
  });

  it("never lets the app write the box's cookie jar — clawbox_session least of all", async () => {
    // A page the window reopens goes out WITH the owner's session and is
    // same-site, so a Set-Cookie on its answer would be stored for the box's
    // origin: an app could sign the owner out, or shadow their cookie on its
    // own path. No app cookie ever comes back through this proxy anyway.
    meta("site");
    handler = (_r, res) => {
      res.setHeader("set-cookie", ["clawbox_session=evil; Path=/; HttpOnly; SameSite=Lax", "clawbox_session=shadow; Path=/apps/site/", "theme=dark; Path=/apps/site/"]);
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<p>page</p>");
    };
    const res = await routes.GET(req("/apps/site/", { headers: { accept: "text/html", "upgrade-insecure-requests": "1" }, cookie: "clawbox_session=owner" }), ctx("site"));
    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(res.headers.getSetCookie()).toEqual([]);
    expect(await res.text()).toBe(`${FRAME_CAPTURE_GUEST_SNIPPET}<p>page</p>`);
  });

  // TASK-3124: the sandbox keeps the desktop from reading the window, so the
  // page a window loads carries the Screenshot app's guest, which draws it.
  it("puts the Screenshot app's frame-capture guest into a page a window loads — after <head>, even split across chunks — and into nothing else", async () => {
    meta("site");
    handler = (r, res) => {
      if (r.url === "/apps/site/data.json") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end('{"html":"<head>"}');
        return;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-length": "56" });
      // The tag arrives in two pieces; the guest still goes straight after it.
      res.write("<!doctype html><html><he");
      setTimeout(() => res.end("ad><title>t</title></head><body>"), 20);
    };
    const page = await routes.GET(req("/apps/site/", { headers: { accept: "text/html,application/xhtml+xml", "upgrade-insecure-requests": "1" } }), ctx("site"));
    expect(page.headers.get("content-length")).toBeNull();
    expect(page.headers.get("content-security-policy")).toContain("sandbox");
    expect(await page.text()).toBe(`<!doctype html><html><head>${FRAME_CAPTURE_GUEST_SNIPPET}<title>t</title></head><body>`);

    // The app's own fetch of the same page (Accept */*), and its JSON, come back as the app sent them.
    const fetched = await routes.GET(req("/apps/site/"), ctx("site"));
    expect(await fetched.text()).toBe("<!doctype html><html><head><title>t</title></head><body>");
    const json = await routes.GET(req("/apps/site/data.json", { headers: { accept: "text/html" } }), ctx("site", ["data.json"]));
    expect(await json.text()).toBe('{"html":"<head>"}');
  });

  it("puts no guest into an HTML fragment the app fetches itself with Accept: text/html — only a navigation gets one", async () => {
    meta("site");
    handler = (_r, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end('<li class="row">fragment</li>');
    };
    // Over plain HTTP no fetch metadata comes: htmx, Turbo or a hand-rolled loader asking for HTML.
    const fetches: Record<string, string>[] = [{ accept: "text/html" }, { accept: "text/html, */*; q=0.01", "x-requested-with": "XMLHttpRequest" }, { accept: "text/html", "sec-fetch-dest": "empty", "sec-fetch-mode": "cors" }];
    for (const headers of fetches) {
      const fragment = await routes.GET(req("/apps/site/rows", { headers }), ctx("site", ["rows"]));
      expect(await fragment.text(), JSON.stringify(headers)).toBe('<li class="row">fragment</li>');
    }
    // The same answer to a window's navigation, with or without fetch metadata, carries it.
    const navigations: Record<string, string>[] = [{ accept: "text/html,application/xhtml+xml", "upgrade-insecure-requests": "1" }, { accept: "text/html", "sec-fetch-dest": "iframe", "sec-fetch-mode": "navigate" }];
    for (const headers of navigations) {
      const page = await routes.GET(req("/apps/site/rows", { headers }), ctx("site", ["rows"]));
      expect(await page.text(), JSON.stringify(headers)).toBe(`${FRAME_CAPTURE_GUEST_SNIPPET}<li class="row">fragment</li>`);
    }
  });

  it("puts no guest into a page the app sends as a download: the saved file is the app's own bytes", async () => {
    meta("site");
    const report = "<!doctype html><html><head><title>Q3</title></head><body>report</body></html>";
    let disposition = 'attachment; filename="report.html"';
    handler = (_r, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-disposition": disposition });
      res.end(report);
    };
    // A click on an "Export" link is a navigation like any other.
    const navigations: Record<string, string>[] = [{ accept: "text/html,application/xhtml+xml", "upgrade-insecure-requests": "1" }, { accept: "text/html", "sec-fetch-dest": "document", "sec-fetch-mode": "navigate" }];
    for (const headers of navigations) {
      const saved = await routes.GET(req("/apps/site/export", { headers }), ctx("site", ["export"]));
      expect(saved.headers.get("content-disposition"), JSON.stringify(headers)).toBe(disposition);
      expect(await saved.text(), JSON.stringify(headers)).toBe(report);
    }
    // Shown in the window (`inline`), the same page carries the guest.
    disposition = "inline";
    const shown = await routes.GET(req("/apps/site/export", { headers: navigations[0] }), ctx("site", ["export"]));
    expect(await shown.text()).toContain(FRAME_CAPTURE_GUEST_SNIPPET);
  });

  it("strips the base path when the manifest asks", async () => {
    meta("site", { stripBasePath: true });
    await routes.GET(req("/apps/site/"), ctx("site"));
    await routes.GET(req("/apps/site/css/a.css"), ctx("site", ["css", "a.css"]));
    expect(seen.map((s) => s.url)).toEqual(["/", "/css/a.css"]);
  });

  it("serves every response under the CSP sandbox — a document whatever its declared type — and framed", async () => {
    meta("site");
    handler = (r, res) => {
      if (r.url?.endsWith(".json")) { res.writeHead(200, { "content-type": "application/json", "x-frame-options": "DENY" }); res.end("{}"); return; }
      // An app may spell its type any way it likes; the sandbox does not depend on reading it.
      res.writeHead(200, { "content-type": "Text/HTML; charset=utf-8", "x-frame-options": "DENY", "content-security-policy": "img-src 'self'" });
      res.end("<h1>hi</h1>");
    };
    const html = await routes.GET(req("/apps/site/"), ctx("site"));
    expect(html.status).toBe(200);
    expect(html.headers.get("x-frame-options")).toBeNull();
    const csp = html.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("img-src 'self'");
    expect(csp).toContain("sandbox allow-scripts allow-forms");
    expect(csp).not.toContain("allow-same-origin");
    // No <base> on another site: the window's tokened paths would resolve there.
    expect(csp).toContain("base-uri 'self'");
    expect(await html.text()).toBe("<h1>hi</h1>");
    const json = await routes.GET(req("/apps/site/data.json"), ctx("site", ["data.json"]));
    expect(json.headers.get("content-security-policy")).toContain("sandbox allow-scripts");
    expect(json.headers.get("x-frame-options")).toBeNull();
  });

  it("does not label a body Node's fetch has already decompressed", async () => {
    // The other half of the blank window. The proxy relays `upstream.body`,
    // which fetch has already gunzipped, so passing the app's own
    // `content-encoding: gzip` through told the browser to gunzip plain text:
    // ERR_CONTENT_DECODING_FAILED on the stylesheet and the module script,
    // and an empty #root again — this time with CORS answered.
    meta("site");
    const zipped = zlib.gzipSync(Buffer.from("body{color:red}"));
    handler = (_r, res) => {
      res.writeHead(200, {
        "content-type": "text/css",
        "content-encoding": "gzip",
        "content-length": String(zipped.length),
      });
      res.end(zipped);
    };
    const res = await routes.GET(req("/apps/site/a.css"), ctx("site", ["a.css"]));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-encoding")).toBeNull();
    expect(res.headers.get("content-length")).toBeNull();
    expect(await res.text()).toBe("body{color:red}");
    // And it asked for none in the first place: this hop is loopback.
    expect(seen[0].headers["accept-encoding"]).toBe("identity");
  });

  it("leaves an encoding fetch did NOT unwrap alone", async () => {
    // Dropping the header on a body that really is still encoded would be the
    // same defect pointing the other way.
    meta("site");
    handler = (_r, res) => {
      res.writeHead(200, { "content-type": "application/octet-stream", "content-encoding": "custom-thing" });
      res.end("raw");
    };
    const res = await routes.GET(req("/apps/site/a.bin"), ctx("site", ["a.bin"]));
    expect(res.headers.get("content-encoding")).toBe("custom-thing");
  });

  it("answers the CORS its own sandbox causes, so a module script and a crossorigin stylesheet load", async () => {
    // The window was an empty white panel: both of a Vite build's assets died
    // with "from origin 'null' has been blocked by CORS policy: No
    // 'Access-Control-Allow-Origin' header is present". The sandbox is what
    // makes the origin opaque, so the proxy has to answer for it.
    meta("site");
    handler = (_r, res) => { res.writeHead(200, { "content-type": "text/javascript" }); res.end("export default 1"); };
    const script = await routes.GET(
      req("/apps/site/assets/index-BpDL3fMp.js", { headers: { origin: "null", "sec-fetch-dest": "script" } }),
      ctx("site", ["assets", "index-BpDL3fMp.js"]),
    );
    expect(script.headers.get("access-control-allow-origin")).toBe("null");
    expect(script.headers.get("vary")?.toLowerCase()).toContain("origin");
    // Never credentialed: the owner's cookie is stripped on the way in, and an
    // allowed origin WITH credentials is the hole this is not.
    expect(script.headers.get("access-control-allow-credentials")).toBeNull();

    // A request that is not from the sandbox is answered as before.
    const same = await routes.GET(req("/apps/site/assets/index-BpDL3fMp.js"), ctx("site", ["assets", "index-BpDL3fMp.js"]));
    expect(same.headers.get("access-control-allow-origin")).toBeNull();
    const elsewhere = await routes.GET(
      req("/apps/site/assets/index-BpDL3fMp.js", { headers: { origin: "https://evil.example" } }),
      ctx("site", ["assets", "index-BpDL3fMp.js"]),
    );
    expect(elsewhere.headers.get("access-control-allow-origin")).toBeNull();

    // An app that answers CORS itself keeps its own policy.
    handler = (_r, res) => { res.writeHead(200, { "content-type": "text/css", "access-control-allow-origin": "https://studio.example" }); res.end("body{}"); };
    const styled = await routes.GET(req("/apps/site/assets/a.css", { headers: { origin: "null" } }), ctx("site", ["assets", "a.css"]));
    expect(styled.headers.get("access-control-allow-origin")).toBe("https://studio.example");
  });

  it("gives the app's pages and files no CORS answer beyond its code", async () => {
    // `Origin: null` proves nothing — any page on the web can send it from a
    // sandboxed iframe of its own, and over plain HTTP no second header tells
    // the two apart. So outside the app's own /api tree the answer reaches
    // the types that are CORS-fetched by construction and carry no
    // per-request data; a JSON file or an HTML page stays unreadable.
    meta("site");
    for (const type of ["application/json", "text/html", "text/plain", "image/png"]) {
      handler = (_r, res) => { res.writeHead(200, { "content-type": type }); res.end("{}"); };
      const res = await routes.GET(req("/apps/site/data/notes", { headers: { origin: "null" } }), ctx("site", ["data", "notes"]));
      expect(res.headers.get("access-control-allow-origin"), type).toBeNull();
    }
  });

  it("answers the sandboxed document's calls to the app's OWN /api: any type, no credentials, range headers readable, preflight 204", async () => {
    // The document the proxy serves has the origin `null` (its CSP sandbox),
    // so the app's fetch of its own API was a CORS request its server never
    // answered: every app with an API loaded and then did nothing.
    meta("site");
    handler = (_r, res) => { res.writeHead(206, { "content-type": "audio/mpeg", "content-range": "bytes 0-3/4", "accept-ranges": "bytes" }); res.end("abcd"); };
    const res = await routes.GET(req("/apps/site/api/track/1", { headers: { origin: "null", range: "bytes=0-3" } }), ctx("site", ["api", "track", "1"]));
    expect(res.status).toBe(206);
    expect(res.headers.get("access-control-allow-origin")).toBe("null");
    expect(res.headers.get("access-control-allow-credentials")).toBeNull();
    expect(res.headers.get("access-control-expose-headers")).toContain("Content-Range");
    expect(res.headers.get("vary")).toBe("Origin");
    expect(res.headers.get("content-security-policy")).toContain("sandbox");

    handler = (_r, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end("{}"); };
    expect((await routes.GET(req("/apps/site/api/notes", { headers: { origin: "null" } }), ctx("site", ["api", "notes"]))).headers.get("access-control-allow-origin")).toBe("null");
    // Only the opaque origin the proxy itself makes — no other page's.
    expect((await routes.GET(req("/apps/site/api/notes", { headers: { origin: "https://evil.example" } }), ctx("site", ["api", "notes"]))).headers.get("access-control-allow-origin")).toBeNull();
    expect((await routes.GET(req("/apps/site/api/notes"), ctx("site", ["api", "notes"]))).headers.get("access-control-allow-origin")).toBeNull();
    // An app that sets its own policy keeps it.
    handler = (_r, res) => { res.writeHead(200, { "content-type": "application/json", "access-control-allow-origin": "https://partner.example" }); res.end("{}"); };
    expect((await routes.GET(req("/apps/site/api/notes", { headers: { origin: "null" } }), ctx("site", ["api", "notes"]))).headers.get("access-control-allow-origin")).toBe("https://partner.example");
    // …and the range and paging headers are readable whenever the final answer
    // admits the caller, merged into whatever the app chose to expose.
    handler = (_r, res) => { res.writeHead(206, { "content-type": "audio/mpeg", "content-range": "bytes 0-3/4", "access-control-allow-origin": "*" }); res.end("abcd"); };
    expect((await routes.GET(req("/apps/site/api/track/1", { headers: { origin: "null" } }), ctx("site", ["api", "track", "1"]))).headers.get("access-control-expose-headers")).toContain("Content-Range");
    handler = (_r, res) => { res.writeHead(200, { "content-type": "application/json", "access-control-allow-origin": "null", "access-control-expose-headers": "X-Request-Id" }); res.end("{}"); };
    const merged = (await routes.GET(req("/apps/site/api/notes", { headers: { origin: "null" } }), ctx("site", ["api", "notes"]))).headers.get("access-control-expose-headers") ?? "";
    expect(merged.split(", ")[0]).toBe("X-Request-Id");
    expect(merged).toContain("Content-Range");
    // An app answer that does not admit the caller exposes nothing extra.
    handler = (_r, res) => { res.writeHead(200, { "content-type": "application/json", "access-control-allow-origin": "https://partner.example" }); res.end("{}"); };
    expect((await routes.GET(req("/apps/site/api/notes", { headers: { origin: "null" } }), ctx("site", ["api", "notes"]))).headers.get("access-control-expose-headers")).toBeNull();

    // A JSON POST preflights; the proxy answers it so a server that never
    // heard of OPTIONS still works from inside the frame. Nothing reaches it.
    seen.length = 0;
    const preflight = await routes.OPTIONS(req("/apps/site/api/notes", { method: "OPTIONS", headers: { origin: "null", "access-control-request-method": "POST", "access-control-request-headers": "content-type" } }), ctx("site", ["api", "notes"]));
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe("null");
    expect(preflight.headers.get("access-control-allow-methods")).toContain("POST");
    expect(preflight.headers.get("access-control-allow-headers")).toBe("content-type");
    expect(seen).toHaveLength(0);
    // A preflight for anything but the API, or from any other origin, goes to the app as before.
    handler = (_r, res) => { res.writeHead(200, { allow: "GET" }); res.end(); };
    const other = await routes.OPTIONS(req("/apps/site/page", { method: "OPTIONS", headers: { origin: "null", "access-control-request-method": "POST" } }), ctx("site", ["page"]));
    expect(other.status).toBe(200);
    expect(other.headers.get("access-control-allow-origin")).toBeNull();
    expect(seen).toHaveLength(1);
  });

  it("answers the App Router's own fetches from the sandboxed document — a link click, a prefetch, a server action — so a Next app's window navigates in place", async () => {
    // A Next.js <Link> click is a fetch with `RSC: 1` (+ Next-Router-State-Tree);
    // from the opaque origin it preflights. The preflight went to the app,
    // which never answers one; the fetch failed, Next fell back to a full
    // page load made by the frame itself, with no cookie: the login screen.
    meta("site");
    seen.length = 0;
    const preflight = await routes.OPTIONS(req("/apps/site/books/2", {
      method: "OPTIONS",
      headers: { origin: "null", "access-control-request-method": "GET", "access-control-request-headers": "next-router-state-tree,next-url,rsc" },
    }), ctx("site", ["books", "2"]));
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe("null");
    expect(preflight.headers.get("access-control-allow-headers")).toBe("next-router-state-tree,next-url,rsc");
    expect(preflight.headers.get("access-control-allow-methods")).toBe("GET, HEAD, POST, OPTIONS");
    expect(preflight.headers.get("access-control-allow-credentials")).toBeNull();
    expect(seen).toHaveLength(0);

    handler = (_r, res) => { res.writeHead(200, { "content-type": "text/x-component", vary: "rsc, next-router-state-tree, next-router-prefetch", "x-nextjs-postponed": "1" }); res.end("0:{}"); };
    const nav = await routes.GET(req("/apps/site/books/2?_rsc=abc", { headers: { origin: "null", rsc: "1", "next-router-state-tree": "%5B%5D" } }), ctx("site", ["books", "2"]));
    expect(nav.status).toBe(200);
    expect(nav.headers.get("access-control-allow-origin")).toBe("null");
    expect(nav.headers.get("access-control-allow-credentials")).toBeNull();
    // The router reads Vary and its own x-nextjs-* headers off the answer.
    expect(nav.headers.get("access-control-expose-headers")).toBe("*");
    expect(nav.headers.get("vary")).toContain("Origin");
    expect(nav.headers.get("content-security-policy")).toContain("sandbox");
    // The request reached the app as the router sent it — and never with a cookie.
    expect(seen.at(-1)?.headers.rsc).toBe("1");
    expect(seen.at(-1)?.headers.origin).toBe("null");
    expect(seen.at(-1)?.headers.cookie).toBeUndefined();

    // The box's own Next.js deletes Next-Url before this handler runs; the
    // middleware carries it under x-clawbox-next-url and it reaches the app
    // under its own name again — the app hashes it into `_rsc`.
    await routes.GET(req("/apps/site/books/2?_rsc=abc", { headers: { origin: "null", rsc: "1", "x-clawbox-next-url": "/books" } }), ctx("site", ["books", "2"]));
    expect(seen.at(-1)?.headers["next-url"]).toBe("/books");
    expect(seen.at(-1)?.headers["x-clawbox-next-url"]).toBeUndefined();

    // A server action: a POST with Next-Action to the page's own path.
    const actionPreflight = await routes.OPTIONS(req("/apps/site/books/new", {
      method: "OPTIONS",
      headers: { origin: "null", "access-control-request-method": "POST", "access-control-request-headers": "content-type, next-action, next-router-state-tree" },
    }), ctx("site", ["books", "new"]));
    expect(actionPreflight.status).toBe(204);
    expect(actionPreflight.headers.get("access-control-allow-origin")).toBe("null");
    handler = (_r, res) => { res.writeHead(303, { "content-type": "text/x-component", "x-action-redirect": "/apps/site/books;push", "access-control-expose-headers": "X-Request-Id" }); res.end(); };
    const action = await routes.POST(req("/apps/site/books/new", { method: "POST", body: "[]", headers: { origin: "null", "next-action": "7f00", accept: "text/x-component", "content-type": "text/plain;charset=UTF-8" } }), ctx("site", ["books", "new"]));
    expect(action.status).toBe(303);
    expect(action.headers.get("access-control-allow-origin")).toBe("null");
    expect(action.headers.get("access-control-expose-headers")).toBe("X-Request-Id, *");
    expect(seen.at(-1)?.body).toBe("[]");
    // Next.js refuses an action from `Origin: null` (its CSRF guard), and this
    // hop carries no cookie for that guard to protect: the action arrives from
    // the origin the browser is on. Nothing else has its Origin touched.
    expect(seen.at(-1)?.headers.origin).toBe("http://box.local");
    await routes.POST(req("/apps/site/api/notes", { method: "POST", body: "{}", headers: { origin: "null", "content-type": "application/json" } }), ctx("site", ["api", "notes"]));
    expect(seen.at(-1)?.headers.origin).toBe("null");

    // Only for the opaque origin the proxy itself makes, and only for the router's own fetches.
    expect((await routes.GET(req("/apps/site/books/2?_rsc=abc", { headers: { origin: "https://evil.example", rsc: "1" } }), ctx("site", ["books", "2"]))).headers.get("access-control-allow-origin")).toBeNull();
    handler = (_r, res) => { res.writeHead(200, { "content-type": "text/html" }); res.end("<p>page</p>"); };
    const page = await routes.GET(req("/apps/site/books/2", { headers: { origin: "null" } }), ctx("site", ["books", "2"]));
    expect(page.headers.get("access-control-allow-origin")).toBeNull();
    expect(page.headers.get("access-control-expose-headers")).toBeNull();
    // An app that sets its own policy keeps it, and exposes what it chose.
    handler = (_r, res) => { res.writeHead(200, { "content-type": "text/x-component", "access-control-allow-origin": "https://partner.example" }); res.end("0:{}"); };
    const own = await routes.GET(req("/apps/site/books/2?_rsc=abc", { headers: { origin: "null", rsc: "1" } }), ctx("site", ["books", "2"]));
    expect(own.headers.get("access-control-allow-origin")).toBe("https://partner.example");
    expect(own.headers.get("access-control-expose-headers")).toBeNull();
    // A preflight that asks for no router header still goes to the app.
    seen.length = 0;
    handler = (_r, res) => { res.writeHead(200, { allow: "GET" }); res.end(); };
    const plainPreflight = await routes.OPTIONS(req("/apps/site/books/2", { method: "OPTIONS", headers: { origin: "null", "access-control-request-method": "PUT", "access-control-request-headers": "x-custom" } }), ctx("site", ["books", "2"]));
    expect(plainPreflight.headers.get("access-control-allow-origin")).toBeNull();
    expect(seen).toHaveLength(1);
  });

  it("carries a POST body through and hands a redirect back rather than following it", async () => {
    meta("site");
    handler = (r, res, body) => {
      if (r.method === "POST") { res.writeHead(201, { "content-type": "application/json" }); res.end(JSON.stringify({ got: body })); return; }
      res.writeHead(302, { location: "/apps/site/login" }); res.end();
    };
    const posted = await routes.POST(req("/apps/site/api/save", { method: "POST", body: JSON.stringify({ a: 1 }), headers: { "content-type": "application/json" } }), ctx("site", ["api", "save"]));
    expect(posted.status).toBe(201);
    expect(await posted.json()).toEqual({ got: JSON.stringify({ a: 1 }) });
    expect(seen[0].headers["content-type"]).toBe("application/json");
    const redirected = await routes.GET(req("/apps/site/private"), ctx("site", ["private"]));
    expect(redirected.status).toBe(302);
    expect(redirected.headers.get("location")).toBe("/apps/site/login");
  });

  it("answers 404 for a name nothing registers, 502 when the listener is not the project's own, and 502 with the remedy when the app is not listening", async () => {
    const missing = await routes.GET(req("/apps/nothing/"), ctx("nothing"));
    expect(missing.status).toBe(404);
    expect(await missing.text()).toContain("clawbox.json");
    // Registered for a folder this process does not run from — a manifest
    // pointing the proxy at somebody else's port.
    meta("site", { directory: path.join(base, "elsewhere") });
    const foreign = await routes.GET(req("/apps/site/"), ctx("site"));
    expect(foreign.status).toBe(502);
    expect(await foreign.text()).toContain("not served by the project");
    (await import("@/lib/app-proxy"))._resetListenerCacheForTests();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    meta("site");
    const down = await routes.GET(req("/apps/site/"), ctx("site"));
    expect(down.status).toBe(502);
    expect(await down.text()).toContain(`port ${port}`);
    // afterEach closes again; a closed server closes without complaint.
    server = http.createServer(() => undefined);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  });

  it("answers an app whose start failed with what failed, as a 503 — a page for its window, a sentence for its fetches — not the 404 (TASK-2323)", async () => {
    const failures = await import("@/lib/app-start-failure");
    const detail = "its start command stopped with exit code 1 before listening: Build error occurred ./app/favicon.ico Error: Processing image failed (The PNG is not in RGBA format!)";
    // Never registered: a Store install whose own build failed.
    await failures.recordAppStartFailure({ id: "books", name: "Books", command: "bun run serve", port: 4240, directory: process.cwd(), stage: "start", exitCode: 1, detail, output: "> Build error occurred\n./app/favicon.ico\n" });

    const page = await routes.GET(req("/apps/books/", { headers: { "sec-fetch-dest": "iframe", accept: "text/html" } }), ctx("books"));
    expect(page.status).toBe(503);
    expect(page.headers.get("content-type")).toContain("text/html");
    expect(page.headers.get("content-security-policy")).toContain("sandbox");
    const html = await page.text();
    expect(html).toContain('data-clawbox-app-start-failed="books"');
    expect(html).toContain("The PNG is not in RGBA format!");
    expect(html).toContain("<code>bun run serve</code>");

    // The App Router's own fetch and its preflight, which reach the proxy with
    // no session: one sentence that names nothing the start printed.
    const rsc = await routes.GET(req("/apps/books/?_rsc=1", { headers: { rsc: "1", accept: "*/*" } }), ctx("books"));
    expect(rsc.status).toBe(503);
    expect(rsc.headers.get("content-type")).toContain("text/plain");
    expect(await rsc.text()).toBe("Books is not running: its server did not start. Its window on the desktop says why.");
    // A "frame" asking from the sandbox's opaque origin passes the middleware
    // without a session too: never the page.
    const opaque = await routes.GET(req("/apps/books/", { headers: { origin: "null", "sec-fetch-dest": "iframe", accept: "text/html" } }), ctx("books"));
    expect(opaque.status).toBe(503);
    expect(opaque.headers.get("content-type")).toContain("text/plain");
    expect(await opaque.text()).not.toContain("favicon");
    // Another user of the box, signed in: the sentence, not the owner's page.
    ownerSession.value = false;
    const user = await routes.GET(req("/apps/books/", { headers: { "sec-fetch-dest": "iframe", accept: "text/html" } }), ctx("books"));
    expect(user.status).toBe(503);
    expect(user.headers.get("content-type")).toContain("text/plain");
    expect(await user.text()).not.toContain("favicon");
    ownerSession.value = true;
    const preflight = await routes.OPTIONS(req("/apps/books/", { method: "OPTIONS", headers: { origin: "null", "access-control-request-method": "GET", "access-control-request-headers": "rsc,next-router-state-tree,next-url" } }), ctx("books"));
    expect(preflight.status).toBe(503);

    // Registered, and nothing listens (the boot pass could not bring it back): the same.
    await new Promise<void>((resolve) => server.close(() => resolve()));
    meta("books");
    const down = await routes.GET(req("/apps/books/", { headers: { "sec-fetch-dest": "document" } }), ctx("books"));
    expect(down.status).toBe(503);
    expect(await down.text()).toContain("did not start");

    // Forgotten (an uninstall, a start that came up): the listener's own answer again.
    await failures.clearAppStartFailure("books");
    const plain = await routes.GET(req("/apps/books/", { headers: { "sec-fetch-dest": "document" } }), ctx("books"));
    expect(plain.status).toBe(502);
    expect(await plain.text()).toContain(`port ${port}`);
    server = http.createServer(() => undefined);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  });

  it("keeps the 404 for a name nothing registers and no start ever failed for", async () => {
    const missing = await routes.GET(req("/apps/nothing/", { headers: { "sec-fetch-dest": "iframe" } }), ctx("nothing"));
    expect(missing.status).toBe(404);
    expect(await missing.text()).toContain("No app is served under this name");
  });
});

describe("the window's token (scripts/app-proxy-token.js)", () => {
  const SECRET = "route-test-secret";
  let restoreSecret: () => void;
  beforeEach(() => {
    restoreSecret = saveEnv("SESSION_SECRET");
    process.env.SESSION_SECRET = SECRET;
  });
  afterEach(() => restoreSecret());

  async function ownerCookie(): Promise<string> {
    const { createSessionCookie } = await import("@/lib/auth");
    return `clawbox_session=${createSessionCookie(600, SECRET)}`;
  }

  async function tokenedWindow(id: string, rest = "/"): Promise<{ location: string; token: string }> {
    const res = await routes.GET(req(`/apps/${id}${rest}?tab=2`, { cookie: await ownerCookie(), headers: { accept: "text/html", "sec-fetch-dest": "iframe" } }), ctx(id));
    expect(res.status).toBe(302);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const location = res.headers.get("location") ?? "";
    const m = new RegExp(`^/apps/${id}/~s/([^/]+)${rest.replace(/\//g, "\\/")}\\?tab=2$`).exec(location);
    expect(m, location).not.toBeNull();
    return { location, token: m![1] };
  }

  it("sends the signed-in window to its address under a fresh token, before the app is asked anything", async () => {
    meta("notes");
    const { token } = await tokenedWindow("notes", "/books/2");
    expect(seen).toHaveLength(0);
    const { verifyAppToken } = await import("../../../../scripts/app-proxy-token.js");
    expect(verifyAppToken(token, { secret: SECRET, appId: "notes", sessionGen: 0, owner: "nobody-else", users: new Map() })).toMatchObject({ isOwner: true });
    expect(verifyAppToken(token, { secret: SECRET, appId: "other", sessionGen: 0, owner: "nobody-else", users: new Map() })).toBeNull();
  });

  it("mints nothing for a window without a session, or for a fetch that brings one", async () => {
    meta("notes");
    const anon = await routes.GET(req("/apps/notes/", { headers: { accept: "text/html", "sec-fetch-dest": "iframe" } }), ctx("notes"));
    expect(anon.status).toBe(200);
    const fetched = await routes.GET(req("/apps/notes/api/items", { cookie: await ownerCookie(), headers: { accept: "*/*" } }), ctx("notes", ["api", "items"]));
    expect(fetched.status).toBe(200);
    expect(seen.map((s) => s.url)).toEqual(["/apps/notes/", "/apps/notes/api/items"]);
  });

  it("forwards a tokened request without the token, and keeps the window's answers under it", async () => {
    meta("notes");
    const { token } = await tokenedWindow("notes");
    const tokened = `/apps/notes/~s/${token}`;
    handler = (r, res) => {
      if (r.url === "/apps/notes/go") { res.writeHead(302, { location: "/apps/notes/login" }); res.end(); return; }
      if (r.url === "/apps/notes/logo.png") { res.writeHead(200, { "content-type": "image/png" }); res.end("/apps/notes/raw"); return; }
      const html = '<script src="/apps/notes/assets/a.js"></script><a href="/apps/notes">home</a><a href="/apps/notes2/">not this app</a><a href="http://box.local/apps/notes/x">abs</a>';
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-length": String(Buffer.byteLength(html)), link: "</apps/notes/a.css>; rel=preload" });
      res.end(html);
    };
    const page = await routes.GET(req(`${tokened}/?tab=2`, { headers: { accept: "text/html" } }), ctx("notes"));
    expect(seen.at(-1)!.url).toBe("/apps/notes/?tab=2");
    expect(page.headers.get("content-length")).toBeNull();
    expect(page.headers.get("link")).toBe(`<${tokened}/a.css>; rel=preload`);
    expect(await page.text()).toBe(`<script src="${tokened}/assets/a.js"></script><a href="${tokened}">home</a><a href="/apps/notes2/">not this app</a><a href="http://box.local${tokened}/x">abs</a>`);
    const redirected = await routes.GET(req(`${tokened}/go`), ctx("notes"));
    expect(seen.at(-1)!.url).toBe("/apps/notes/go");
    expect(redirected.headers.get("location")).toBe(`${tokened}/login`);
    // Bytes that are not markup or code are the app's own: an image, and its API's data.
    const image = await routes.GET(req(`${tokened}/logo.png`), ctx("notes"));
    expect(await image.text()).toBe("/apps/notes/raw");
    handler = (_r, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ cover: "/apps/notes/uploads/a.png" })); };
    const data = await routes.GET(req(`${tokened}/api/book`), ctx("notes"));
    expect(await data.json()).toEqual({ cover: "/apps/notes/uploads/a.png" });
    // An invalid token is never forwarded, and rewrites nothing.
    const forged = await routes.GET(req(`/apps/notes/~s/${token.slice(0, -2)}xx/page`), ctx("notes"));
    expect(seen.at(-1)!.url).toBe("/apps/notes/page");
    expect(await forged.text()).not.toContain("~s");
  });

  it("signs the token in the generation its cookie was checked in, so a password change mid-request still revokes it", async () => {
    meta("notes");
    // The password changes right after the cookie's checks: every read after the first two says 1.
    generation.reads = [0, 0, 1];
    const { token } = await tokenedWindow("notes");
    const claims = JSON.parse(Buffer.from(token.split(".")[0], "base64url").toString("utf8"));
    expect(generation.checked.length).toBeGreaterThan(0);
    expect(claims.gen).toBe(generation.checked.at(-1));
    const { verifyAppToken } = await import("../../../../scripts/app-proxy-token.js");
    expect(verifyAppToken(token, { secret: SECRET, appId: "notes", sessionGen: 1, owner: "nobody-else", users: new Map() })).toBeNull();
  });

  it("keeps another site's URLs as they are: the token goes to the box alone", async () => {
    meta("notes");
    const { token } = await tokenedWindow("notes");
    const tokened = `/apps/notes/~s/${token}`;
    handler = (r, res) => {
      if (r.url === "/apps/notes/away") { res.writeHead(302, { location: "https://auth.example/apps/notes/callback" }); res.end(); return; }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", link: "<https://cdn.example/apps/notes/a.css>; rel=preload" });
      res.end('<img src="https://cdn.example/apps/notes/icon.svg"><a href="https://auth.example/login?next=/apps/notes/cb">in</a><img src="/apps/notes/own.png">');
    };
    const page = await routes.GET(req(`${tokened}/`, { headers: { accept: "text/html" } }), ctx("notes"));
    expect(page.headers.get("link")).toBe("<https://cdn.example/apps/notes/a.css>; rel=preload");
    expect(await page.text()).toBe(`<img src="https://cdn.example/apps/notes/icon.svg"><a href="https://auth.example/login?next=/apps/notes/cb">in</a><img src="${tokened}/own.png">`);
    const away = await routes.GET(req(`${tokened}/away`), ctx("notes"));
    expect(away.headers.get("location")).toBe("https://auth.example/apps/notes/callback");
  });

  it("decides on the whole URL in its headers and its page too, and on the box's scheme", async () => {
    meta("notes");
    const { token } = await tokenedWindow("notes");
    const tokened = `/apps/notes/~s/${token}`;
    handler = (r, res) => {
      if (r.url === "/apps/notes/away") { res.writeHead(302, { location: "https://cdn.example/(/apps/notes/cb" }); res.end(); return; }
      if (r.url === "/apps/notes/other-scheme") { res.writeHead(302, { location: "https://box.local/apps/notes/cb" }); res.end(); return; }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", link: "<https://cdn.example/(/apps/notes/a.css>; rel=preload" });
      res.end('<img src="https://cdn.example/(/apps/notes/icon.svg"><img src="https://box.local/apps/notes/x.png"><img src="http://box.local/apps/notes/y.png">');
    };
    const page = await routes.GET(req(`${tokened}/`, { headers: { accept: "text/html" } }), ctx("notes"));
    expect(page.headers.get("link")).toBe("<https://cdn.example/(/apps/notes/a.css>; rel=preload");
    // The box is on http here: only an http (or scheme-less) URL on its host is its own.
    expect(await page.text()).toBe(`<img src="https://cdn.example/(/apps/notes/icon.svg"><img src="https://box.local/apps/notes/x.png"><img src="http://box.local${tokened}/y.png">`);
    expect((await routes.GET(req(`${tokened}/away`), ctx("notes"))).headers.get("location")).toBe("https://cdn.example/(/apps/notes/cb");
    expect((await routes.GET(req(`${tokened}/other-scheme`), ctx("notes"))).headers.get("location")).toBe("https://box.local/apps/notes/cb");
  });

  it("parses its headers and pages for where a URL starts: another site's URL keeps its bytes, the box's path right after one gets the token", async () => {
    meta("notes");
    const { token } = await tokenedWindow("notes");
    const tokened = `/apps/notes/~s/${token}`;
    // A: a `>`, B: a quote inside another site's URL; C: the box's path right after another site's URL.
    const page = `<a href="https://cdn.example/>/apps/notes/y">y</a><img src='https://cdn.example/"/apps/notes/x.png'><img srcset="https://cdn.example/a.png 1x,/apps/notes/b.png 2x">`;
    const sheet = ".a{background:url(https://cdn.example/a.png),url(/apps/notes/b.png)}";
    handler = (r, res) => {
      if (r.url === "/apps/notes/away") { res.writeHead(302, { location: "https://cdn.example/>/apps/notes/cb" }); res.end(); return; }
      if (r.url === "/apps/notes/a.css") { res.writeHead(200, { "content-type": "text/css" }); res.end(sheet); return; }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", link: "<https://cdn.example/a.css>,</apps/notes/b.css>; rel=preload" });
      res.end(page);
    };
    const html = await routes.GET(req(`${tokened}/`, { headers: { accept: "text/html" } }), ctx("notes"));
    expect(html.headers.get("link")).toBe(`<https://cdn.example/a.css>,<${tokened}/b.css>; rel=preload`);
    expect(await html.text()).toBe(page.replace("/apps/notes/b.png", `${tokened}/b.png`));
    expect(await (await routes.GET(req(`${tokened}/a.css`), ctx("notes"))).text()).toBe(sheet.replace("/apps/notes/b.png", `${tokened}/b.png`));
    expect((await routes.GET(req(`${tokened}/away`), ctx("notes"))).headers.get("location")).toBe("https://cdn.example/>/apps/notes/cb");
  });

  it("rewrites a text answer labelled `identity`, never a download, and takes byte ranges and the strong validator off what it rewrites", async () => {
    meta("notes");
    const { token } = await tokenedWindow("notes");
    const tokened = `/apps/notes/~s/${token}`;
    const report = '<a href="/apps/notes/x">x</a>';
    handler = (r, res) => {
      if (r.url === "/apps/notes/a.css") {
        res.writeHead(200, { "content-type": "text/css", "content-encoding": "identity", etag: '"v1"', "accept-ranges": "bytes" });
        res.end(".a{background:url(/apps/notes/bg.png)}");
        return;
      }
      if (r.url === "/apps/notes/logo.png") { res.writeHead(200, { "content-type": "image/png", etag: '"v2"', "accept-ranges": "bytes" }); res.end("png"); return; }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-disposition": 'attachment; filename="report.html"', "content-length": String(report.length) });
      res.end(report);
    };
    const sheet = await routes.GET(req(`${tokened}/a.css`), ctx("notes"));
    expect(await sheet.text()).toBe(`.a{background:url(${tokened}/bg.png)}`);
    expect(sheet.headers.get("etag")).toBe('W/"v1"');
    expect(sheet.headers.get("accept-ranges")).toBeNull();
    // Not rewritten: as the app sent it.
    const image = await routes.GET(req(`${tokened}/logo.png`), ctx("notes"));
    expect(image.headers.get("etag")).toBe('"v2"');
    expect(image.headers.get("accept-ranges")).toBe("bytes");
    const saved = await routes.GET(req(`${tokened}/export`), ctx("notes"));
    expect(await saved.text()).toBe(report);
    expect(saved.headers.get("content-length")).toBe(String(report.length));
  });

  it("answers a byte range of a text it rewrites with the whole answer, rewritten; an image keeps its range", async () => {
    meta("notes");
    const { token } = await tokenedWindow("notes");
    const tokened = `/apps/notes/~s/${token}`;
    const full = { "/apps/notes/a.css": ".a{background:url(/apps/notes/bg.png)}", "/apps/notes/logo.png": "png-bytes" } as Record<string, string>;
    handler = (r, res) => {
      const type = r.url!.endsWith(".css") ? "text/css" : "image/png";
      if (r.headers.range) { res.writeHead(206, { "content-type": type, "content-range": `bytes 0-3/${full[r.url!].length}` }); res.end(full[r.url!].slice(0, 4)); return; }
      res.writeHead(200, { "content-type": type });
      res.end(full[r.url!]);
    };
    const sheet = await routes.GET(req(`${tokened}/a.css`, { headers: { range: "bytes=0-3", "if-range": '"v1"' } }), ctx("notes"));
    expect(sheet.status).toBe(200);
    expect(sheet.headers.get("content-range")).toBeNull();
    expect(await sheet.text()).toBe(`.a{background:url(${tokened}/bg.png)}`);
    expect(seen.at(-1)?.headers.range).toBeUndefined();
    expect(seen.at(-1)?.headers["if-range"]).toBeUndefined();
    const image = await routes.GET(req(`${tokened}/logo.png`, { headers: { range: "bytes=0-3" } }), ctx("notes"));
    expect(image.status).toBe(206);
    expect(await image.text()).toBe("png-");
    // Still a part without a Range: not passed on.
    handler = (_r, res) => { res.writeHead(206, { "content-type": "text/css", "content-range": "bytes 0-3/9" }); res.end(".a{b"); };
    expect((await routes.GET(req(`${tokened}/a.css`, { headers: { range: "bytes=0-3" } }), ctx("notes"))).status).toBe(502);
  });

  it("asks for the whole answer instead of several ranges too, and passes on no ranges still", async () => {
    meta("notes");
    const { token } = await tokenedWindow("notes");
    const tokened = `/apps/notes/~s/${token}`;
    const sheet = ".a{background:url(/apps/notes/bg.png)}";
    const parts = `--B\r\nContent-Type: text/css\r\nContent-Range: bytes 0-3/${sheet.length}\r\n\r\n.a{b\r\n--B\r\nContent-Type: text/css\r\nContent-Range: bytes 18-36/${sheet.length}\r\n\r\n/apps/notes/bg.png)\r\n--B--\r\n`;
    let servesWhole = true;
    handler = (r, res) => {
      if (r.headers.range || !servesWhole) { res.writeHead(206, { "content-type": "multipart/byteranges; boundary=B" }); res.end(parts); return; }
      res.writeHead(200, { "content-type": "text/css" });
      res.end(sheet);
    };
    const whole = await routes.GET(req(`${tokened}/a.css`, { headers: { range: "bytes=0-3,18-36" } }), ctx("notes"));
    expect(whole.status).toBe(200);
    expect(await whole.text()).toBe(`.a{background:url(${tokened}/bg.png)}`);
    expect(seen.at(-1)?.headers.range).toBeUndefined();
    servesWhole = false;
    expect((await routes.GET(req(`${tokened}/a.css`, { headers: { range: "bytes=0-3,18-36" } }), ctx("notes"))).status).toBe(502);
  });

  it("passes several ranges of a file it never rewrites on as they came, asked for once", async () => {
    meta("notes");
    const { token } = await tokenedWindow("notes");
    const tokened = `/apps/notes/~s/${token}`;
    const parts = "--B\r\nContent-Type: image/png\r\nContent-Range: bytes 0-3/9\r\n\r\npng-\r\n--B\r\nContent-Type: image/png\r\nContent-Range: bytes 6-8/9\r\n\r\ntes\r\n--B--\r\n";
    handler = (r, res) => {
      if (r.headers.range) { res.writeHead(206, { "content-type": "multipart/byteranges; boundary=B" }); res.end(parts); return; }
      res.writeHead(200, { "content-type": "image/png" });
      res.end("png-bytes");
    };
    const asked = seen.length;
    const image = await routes.GET(req(`${tokened}/logo.png`, { headers: { range: "bytes=0-3,6-8" } }), ctx("notes"));
    expect(image.status).toBe(206);
    expect(image.headers.get("content-type")).toBe("multipart/byteranges; boundary=B");
    expect(await image.text()).toBe(parts);
    expect(seen.length).toBe(asked + 1);
    expect(seen.at(-1)?.headers.range).toBe("bytes=0-3,6-8");
    // Parts that arrive in many small pieces, the first part's headers cut anywhere, come through whole too.
    handler = (r, res) => {
      res.writeHead(206, { "content-type": "multipart/byteranges; boundary=B" });
      const send = (i: number) => { if (i >= parts.length) { res.end(); return; } res.write(parts.slice(i, i + 7)); setTimeout(() => send(i + 7), 1); };
      send(0);
    };
    const pieces = await routes.GET(req(`${tokened}/logo.png`, { headers: { range: "bytes=0-3,6-8" } }), ctx("notes"));
    expect(pieces.status).toBe(206);
    expect(await pieces.text()).toBe(parts);
    expect(seen.length).toBe(asked + 2);
  });

  it("rewrites an XHTML page's inline RSC rows read as XML: a `<title/>` before them is closed", async () => {
    meta("notes");
    const { token } = await tokenedWindow("notes");
    const tokened = `/apps/notes/~s/${token}`;
    const page = (t: string) => `<html xmlns="http://www.w3.org/1999/xhtml"><head><title/></head><body><img src="${t}/c.png"/><script>self.__next_f.push([1,"0:[\\"${t}/a.js\\"]\\n"])</script></body></html>`;
    handler = (_r, res) => { res.writeHead(200, { "content-type": "application/xhtml+xml" }); res.end(page("/apps/notes")); };
    expect(await (await routes.GET(req(`${tokened}/`), ctx("notes"))).text()).toBe(page(tokened));
  });

  // Bytes this hop cannot decode are never rewritten, and a body is never sent twice: either keeps its range, asked for once.
  for (const [what, method, encoding] of [["in bytes this hop cannot decode", "GET", "x-custom"], ["to a request with a body", "POST", ""]]) {
    it(`passes a range of a text it rewrites on as it came, asked for once, ${what}`, async () => {
      meta("notes");
      const { token } = await tokenedWindow("notes");
      const tokened = `/apps/notes/~s/${token}`;
      handler = (_r, res) => { res.writeHead(206, { "content-type": "text/css", "content-range": "bytes 0-3/9", ...(encoding ? { "content-encoding": encoding } : {}) }); res.end(".a{b"); };
      const asked = seen.length;
      const route = method === "GET" ? routes.GET : routes.POST;
      const res = await route(req(`${tokened}/a.css`, { method, ...(method === "POST" ? { body: "x" } : {}), headers: { range: "bytes=0-3" } }), ctx("notes"));
      expect(res.status).toBe(206);
      expect(await res.text()).toBe(".a{b");
      expect(seen.length).toBe(asked + 1);
    });
  }

  it("resolves a `../<id>/…` from the app's root folder against the app's base, so it stays under the token", async () => {
    meta("notes");
    const { token } = await tokenedWindow("notes");
    const tokened = `/apps/notes/~s/${token}`;
    const page = '<a href="../notes/api/items">items</a>';
    handler = (_r, res) => { res.writeHead(200, { "content-type": "text/html" }); res.end(page); };
    expect(await (await routes.GET(req(`${tokened}/`), ctx("notes"))).text()).toBe(`<a href="${tokened}/api/items">items</a>`);
    // A folder down, the browser's own resolution stays under the token.
    expect(await (await routes.GET(req(`${tokened}/books/2`), ctx("notes"))).text()).toBe(page);
  });

  it("leaves a `../<id>/…` in a root-level script alone: it resolves against the page that loads the script, not the script's folder", async () => {
    meta("notes");
    const { token } = await tokenedWindow("notes");
    const tokened = `/apps/notes/~s/${token}`;
    const script = 'fetch("../notes/api/items")';
    handler = (_r, res) => { res.writeHead(200, { "content-type": "text/javascript" }); res.end(script); };
    expect(await (await routes.GET(req(`${tokened}/app.js`), ctx("notes"))).text()).toBe(script);
  });

  it("sends a window to a tokened address only for an id the token rule accepts, so a bad one cannot loop", async () => {
    const res = await routes.GET(req("/apps/my.app/", { cookie: await ownerCookie(), headers: { accept: "text/html", "sec-fetch-dest": "iframe" } }), ctx("my.app"));
    expect(res.status).toBe(404);
    expect(res.headers.get("location")).toBeNull();
  });

  it("keeps an RSC payload's counted rows readable: a long string's declared length is its rewritten one", async () => {
    meta("notes");
    const { token } = await tokenedWindow("notes");
    const tokened = `/apps/notes/~s/${token}`;
    const long = `${"x".repeat(1100)}<img src="/apps/notes/a.png">`;
    const flight = `0:["$","link",null,{"href":"/apps/notes/_next/a.css"}]\n1:T${Buffer.byteLength(long).toString(16)},${long}2:"$1"\n`;
    handler = (_r, res) => { res.writeHead(200, { "content-type": "text/x-component" }); res.end(flight); };
    // A row React reads by its declared length still ends where it says, and the row after it is read whole.
    const rsc = await (await routes.GET(req(`${tokened}/books?_rsc=1`, { headers: { rsc: "1", origin: "null" } }), ctx("notes"))).text();
    const rewritten = long.replace("/apps/notes/", `${tokened}/`);
    expect(rsc).toBe(`0:["$","link",null,{"href":"${tokened}/_next/a.css"}]\n1:T${Buffer.byteLength(rewritten).toString(16)},${rewritten}2:"$1"\n`);
  });

  it("strips the token for an app served at its root too", async () => {
    meta("flat", { stripBasePath: true });
    const { token } = await tokenedWindow("flat");
    await routes.GET(req(`/apps/flat/~s/${token}/style.css`), ctx("flat"));
    expect(seen.at(-1)!.url).toBe("/style.css");
  });
});
