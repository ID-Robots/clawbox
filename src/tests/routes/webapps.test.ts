import { describe, expect, it, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

vi.mock("fs/promises", () => ({
  default: {
    readFile: vi.fn(),
    mkdir: vi.fn().mockResolvedValue(undefined),
    writeFile: vi.fn().mockResolvedValue(undefined),
    stat: vi.fn(),
  },
}));

vi.mock("@/lib/code-projects", () => ({
  APP_ID_RE: /^[a-z0-9][a-z0-9_-]{0,63}$/,
  // Where a deployed webapp lives. The route asks for the folder rather than
  // joining WEBAPPS_DIR itself, so the id it serves from is the rebuilt one.
  webappPath: (appId: string) => `/tmp/webapps/${appId}`,
  // The create path now deploys + registers via this shared chokepoint; stub
  // it so the route test doesn't hit real config IO (it owns the desktop
  // registration, covered separately in code-projects/webapp-registry tests).
  deployWebapp: vi.fn().mockResolvedValue(undefined),
  // The update path refreshes only index.html via this helper.
  writeWebappIndex: vi.fn().mockResolvedValue(undefined),
  // The legacy host:port stub path, stubbed to "this is not a stub" so these
  // cases stay about the plain serve/create/update route — the detector, the
  // migration and the down page are exercised against a real temp box in
  // webapps-legacy-stub.test.ts. Listed rather than left out because vitest
  // THROWS on an export a mock factory does not return, which turned every
  // index.html into a 404 the moment the route began looking at one.
  LEGACY_STUB_MAX_BYTES: 4096,
  legacyRedirectPort: () => null,
  serverAppDownHtml: (name: string, detail: string) => `${name}: ${detail}`,
  // The route maps this to a 400; deployWebapp throws it for a name it refuses.
  ValidationError: class ValidationError extends Error {
    constructor(message: string) {
      super(message);
      this.name = "ValidationError";
    }
  },
}));

import fs from "fs/promises";
import { deployWebapp } from "@/lib/code-projects";
import { WEBAPP_DOCUMENT_CSP } from "@/lib/webapp-sandbox";
import { FRAME_CAPTURE_GUEST_SNIPPET } from "@/lib/screenshot/frame-capture-guest";
const mockReadFile = vi.mocked(fs.readFile);
const mockMkdir = vi.mocked(fs.mkdir);
const mockWriteFile = vi.mocked(fs.writeFile);
const mockStat = vi.mocked(fs.stat);

describe("/setup-api/webapps", () => {
  let GET: (req: NextRequest) => Promise<Response>;
  let POST: (req: NextRequest) => Promise<Response>;

  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    mockMkdir.mockResolvedValue(undefined as never);
    mockWriteFile.mockResolvedValue(undefined);
    const mod = await import("@/app/setup-api/webapps/route");
    GET = mod.GET;
    POST = mod.POST;
  });

  describe("GET", () => {
    it("serves index.html for valid app", async () => {
      mockReadFile.mockResolvedValue(Buffer.from("<html>test</html>") as never);
      const req = new NextRequest(new URL("http://localhost/setup-api/webapps?app=myapp"));
      const res = await GET(req);
      expect(res.status).toBe(200);
      expect(res.headers.get("Content-Type")).toContain("text/html");
    });

    it("serves specific file", async () => {
      mockReadFile.mockResolvedValue(Buffer.from("body{}") as never);
      const req = new NextRequest(new URL("http://localhost/setup-api/webapps?app=myapp&file=style.css"));
      const res = await GET(req);
      expect(res.status).toBe(200);
      expect(res.headers.get("Content-Type")).toContain("text/css");
    });

    it("rejects invalid app ID", async () => {
      const req = new NextRequest(new URL("http://localhost/setup-api/webapps?app=../hack"));
      const res = await GET(req);
      expect(res.status).toBe(400);
    });

    it("rejects missing app ID", async () => {
      const req = new NextRequest(new URL("http://localhost/setup-api/webapps"));
      const res = await GET(req);
      expect(res.status).toBe(400);
    });

    // The agent's HTML opened TOP-LEVEL (launch:"window", a chat link, a
    // share link in a tab) must have the same opaque origin the framed copy
    // has, or its script runs with the owner's session cookie. The route sets
    // the header on every answer; the one that actually ships is the
    // next.config.ts entry pinned in src/tests/unit/desktop-csp-header.test.ts,
    // since a handler's CSP is dropped in production when the config already
    // sets one — this pins the route's own half.
    it("serves index.html under a CSP sandbox without allow-same-origin", async () => {
      mockReadFile.mockResolvedValue(Buffer.from("<html><script>fetch('/setup-api/preferences?all=1')</script></html>") as never);
      const res = await GET(new NextRequest(new URL("http://localhost/setup-api/webapps?app=myapp")));
      expect(res.status).toBe(200);
      const csp = res.headers.get("Content-Security-Policy") ?? "";
      expect(csp.startsWith("sandbox")).toBe(true);
      expect(csp).toBe(WEBAPP_DOCUMENT_CSP);
      expect(csp.split(/\s+/)).toContain("allow-scripts");
      expect(csp.split(/\s+/)).not.toContain("allow-same-origin");
    });

    it("serves a second page (&file=page.html) under the same sandbox", async () => {
      mockReadFile.mockResolvedValue(Buffer.from("<html>page</html>") as never);
      const res = await GET(new NextRequest(new URL("http://localhost/setup-api/webapps?app=myapp&file=page.html")));
      expect(res.status).toBe(200);
      expect(res.headers.get("Content-Type")).toContain("text/html");
      expect(res.headers.get("Content-Security-Policy")).toBe(WEBAPP_DOCUMENT_CSP);
    });

    // TASK-3124: the desktop cannot read the sandboxed frame, so every page
    // carries the Screenshot app's guest, which draws the frame when asked.
    it("puts the Screenshot app's frame-capture guest first in every HTML page, and in nothing else", async () => {
      mockReadFile.mockResolvedValue(Buffer.from("<!doctype html><html><head><title>t</title></head><body>app</body></html>") as never);
      const page = await GET(new NextRequest(new URL("http://localhost/setup-api/webapps?app=myapp")));
      expect(await page.text()).toBe(`<!doctype html><html><head>${FRAME_CAPTURE_GUEST_SNIPPET}<title>t</title></head><body>app</body></html>`);
      expect(page.headers.get("Content-Length")).toBeNull();
      expect(page.headers.get("Content-Security-Policy")).toBe(WEBAPP_DOCUMENT_CSP);

      mockReadFile.mockResolvedValue(Buffer.from("<p>second page</p>") as never);
      const second = await GET(new NextRequest(new URL("http://localhost/setup-api/webapps?app=myapp&file=page.html")));
      expect(await second.text()).toBe(`${FRAME_CAPTURE_GUEST_SNIPPET}<p>second page</p>`);

      mockReadFile.mockResolvedValue(Buffer.from("console.log('<head>')") as never);
      const script = await GET(new NextRequest(new URL("http://localhost/setup-api/webapps?app=myapp&file=app.js")));
      expect(await script.text()).toBe("console.log('<head>')");
    });

    it("leaves the bytes of a page in another charset exactly as they were around the guest", async () => {
      const latin1 = Buffer.from("<html><head><meta charset=iso-8859-1></head><body>caf\xe9</body></html>", "latin1");
      mockReadFile.mockResolvedValue(latin1 as never);
      const res = await GET(new NextRequest(new URL("http://localhost/setup-api/webapps?app=myapp")));
      const bytes = Buffer.from(await res.arrayBuffer());
      // After its <meta charset>, which must stay inside the browser's 1 KiB prescan.
      const at = latin1.indexOf("<meta charset=iso-8859-1>") + "<meta charset=iso-8859-1>".length;
      expect(bytes.equals(Buffer.concat([latin1.subarray(0, at), Buffer.from(FRAME_CAPTURE_GUEST_SNIPPET), latin1.subarray(at)]))).toBe(true);
    });

    it("serves an asset under the same sandbox too", async () => {
      // Inert on a stylesheet, load-bearing on an `&file=x.svg` navigated
      // top-level — so it is on every answer rather than on text/html alone.
      mockReadFile.mockResolvedValue(Buffer.from("body{}") as never);
      const res = await GET(new NextRequest(new URL("http://localhost/setup-api/webapps?app=myapp&file=style.css")));
      expect(res.status).toBe(200);
      expect(res.headers.get("Content-Security-Policy")).toBe(WEBAPP_DOCUMENT_CSP);
    });

    it("returns 404 for missing file", async () => {
      mockReadFile.mockRejectedValue(new Error("ENOENT") as never);
      const req = new NextRequest(new URL("http://localhost/setup-api/webapps?app=myapp"));
      const res = await GET(req);
      expect(res.status).toBe(404);
    });
  });

  describe("POST", () => {
    it("creates a webapp", async () => {
      const req = new NextRequest(new URL("http://localhost/setup-api/webapps"), {
        method: "POST",
        body: JSON.stringify({ appId: "myapp", html: "<html>test</html>", name: "My App" }),
      });
      const res = await POST(req);
      const body = await res.json();
      expect(body.success).toBe(true);
      expect(body.url).toContain("myapp");
    });

    it("rejects invalid app ID", async () => {
      const req = new NextRequest(new URL("http://localhost/setup-api/webapps"), {
        method: "POST",
        body: JSON.stringify({ appId: "../hack", html: "<html></html>" }),
      });
      const res = await POST(req);
      expect(res.status).toBe(400);
    });

    it("rejects missing html", async () => {
      const req = new NextRequest(new URL("http://localhost/setup-api/webapps"), {
        method: "POST",
        body: JSON.stringify({ appId: "myapp" }),
      });
      const res = await POST(req);
      expect(res.status).toBe(400);
    });

    it("rejects oversized html", async () => {
      const req = new NextRequest(new URL("http://localhost/setup-api/webapps"), {
        method: "POST",
        body: JSON.stringify({ appId: "myapp", html: "x".repeat(1_048_577) }),
      });
      const res = await POST(req);
      expect(res.status).toBe(413);
    });

    it("rejects a create with an empty name", async () => {
      const req = new NextRequest(new URL("http://localhost/setup-api/webapps"), {
        method: "POST",
        body: JSON.stringify({ appId: "myapp", html: "<html></html>", name: "" }),
      });
      const res = await POST(req);
      expect(res.status).toBe(400);
    });

    /**
     * TASK-1014 / CodeQL alert 511 — a reserved id is bad INPUT, not a crash.
     *
     * `APP_ID_RE` admits `__proto__`: every character of it is in
     * `[A-Za-z0-9_-]`. The desktop registry refuses it at its own door by
     * throwing, which this route's generic handler would turn into a 500, so
     * the route asks first and answers the 400 that describes what happened.
     */
    it.each(["__proto__", "constructor", "prototype"])("refuses the reserved id %s with a 400", async (appId) => {
      const req = new NextRequest(new URL("http://localhost/setup-api/webapps"), {
        method: "POST",
        body: JSON.stringify({ appId, html: "<html></html>", name: "Nice Try" }),
      });
      const res = await POST(req);
      expect(res.status).toBe(400);
      expect((await res.json()).error).toBe("Invalid app ID");
      expect(vi.mocked(deployWebapp)).not.toHaveBeenCalled();
    });

    it("updates an existing webapp when no name is sent", async () => {
      mockStat.mockResolvedValue({} as never);
      const req = new NextRequest(new URL("http://localhost/setup-api/webapps"), {
        method: "POST",
        body: JSON.stringify({ appId: "myapp", html: "<html>updated</html>" }),
      });
      const res = await POST(req);
      const body = await res.json();
      expect(res.status).toBe(200);
      expect(body.success).toBe(true);
    });

    it("never has two desktop registrations inside the route at once", async () => {
      // A create ends in `registerWebappInPreferences`, which reads
      // pref:installed_apps and pref:installed_meta out of config.json, adds
      // one entry and writes the whole map back — with awaits between the read
      // and the write. Two of those overlapping both start from the same
      // snapshot and the second write drops the first's entry, so one of the
      // two apps ends up with its files on disk and no icon anywhere.
      // Measured directly against the real registry: two registrations begun
      // in one tick leave only the second app registered.
      //
      // The route cannot let that happen from here any more. `deployWebapp` is
      // held open on purpose, because overlap is the only thing this can watch
      // for — with the real one the two creates do their own file writes first
      // and drift apart, so the loss needs something to line them up.
      let inFlight = 0;
      let peak = 0;
      vi.mocked(deployWebapp).mockImplementation(async () => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 20));
        inFlight -= 1;
        return "#f97316";
      });

      const create = (appId: string, name: string) => POST(new NextRequest(new URL("http://localhost/setup-api/webapps"), {
        method: "POST",
        body: JSON.stringify({ appId, html: "<html></html>", name }),
      }));
      const answers = await Promise.all([create("notes", "Notes"), create("timer", "Timer")]);

      expect(answers.map((r) => r.status)).toEqual([200, 200]);
      expect(vi.mocked(deployWebapp)).toHaveBeenCalledTimes(2);
      expect(peak).toBe(1);
    });

    it("returns 404 when updating a webapp that does not exist", async () => {
      mockStat.mockRejectedValue(new Error("ENOENT") as never);
      const req = new NextRequest(new URL("http://localhost/setup-api/webapps"), {
        method: "POST",
        body: JSON.stringify({ appId: "ghost", html: "<html></html>" }),
      });
      const res = await POST(req);
      expect(res.status).toBe(404);
    });
  });
});

describe("POST /setup-api/webapps puts the page in its ClawBox app style (TASK-3482)", () => {
  let POST: (req: NextRequest) => Promise<Response>;
  const savedRoot = process.env.CLAWBOX_ROOT;
  const post = (body: Record<string, unknown>) =>
    POST(new NextRequest(new URL("http://localhost/setup-api/webapps"), { method: "POST", body: JSON.stringify(body) }));

  beforeEach(async () => {
    // The kit is read from the install; this checkout is one.
    process.env.CLAWBOX_ROOT = process.cwd();
    vi.resetModules();
    vi.clearAllMocks();
    POST = (await import("@/app/setup-api/webapps/route")).POST;
    return () => {
      if (savedRoot === undefined) delete process.env.CLAWBOX_ROOT;
      else process.env.CLAWBOX_ROOT = savedRoot;
    };
  });

  it("injects the named style's fonts, variables and defaults first in <head>", async () => {
    const res = await post({ appId: "pomodoro", name: "Pomodoro", style: "03-swiss-grid", html: "<!doctype html><html><head><title>P</title><style>h1{color:red}</style></head><body><h1>P</h1></body></html>" });
    expect(res.status).toBe(200);
    const html = vi.mocked(deployWebapp).mock.calls[0][1] as string;
    expect(html).toMatch(/<head>\n<style data-clawbox-style="03-swiss-grid">/);
    expect(html).toContain('font-family:"Inter Tight";src:url("/fonts/app-styles/intertight/InterTight-wght.woff2")');
    expect(html).toContain("--accent: #e1251b;");
    expect(html).toContain(":where(html){background:var(--bg)");
    // The page's own CSS comes after the kit's, so it wins.
    expect(html.indexOf("data-clawbox-style")).toBeLessThan(html.indexOf("h1{color:red}"));
  });

  it("refuses a style that is not one, listing every one that is", async () => {
    const res = await post({ appId: "pomodoro", name: "Pomodoro", style: "vaporwave", html: "<html></html>" });
    expect(res.status).toBe(400);
    const { error } = await res.json();
    expect(error).toContain('"vaporwave" is not a ClawBox app style');
    expect(error).toContain("03-swiss-grid");
    expect(vi.mocked(deployWebapp)).not.toHaveBeenCalled();
  });

  it("keeps the page's style on an update that names none, once, and leaves a page that never had one alone", async () => {
    const { writeWebappIndex } = await import("@/lib/code-projects");
    mockStat.mockResolvedValue({} as never);
    mockReadFile.mockResolvedValue('<html><head><style data-clawbox-style="05-nordic-calm">old</style></head></html>' as never);
    // The agent sent the page back with the old block still in it.
    expect((await post({ appId: "habits", html: '<html><head><style data-clawbox-style="05-nordic-calm">old</style></head><body>v2</body></html>' })).status).toBe(200);
    const kept = vi.mocked(writeWebappIndex).mock.calls[0][1];
    expect(kept.match(/data-clawbox-style=/g)).toHaveLength(1);
    expect(kept).toContain('<style data-clawbox-style="05-nordic-calm">\n/* 05 Nordic Calm');
    expect(kept).not.toContain(">old<");

    mockReadFile.mockResolvedValue("<html><body>from before the kit</body></html>" as never);
    await post({ appId: "legacy", html: "<html><body>v2</body></html>" });
    expect(vi.mocked(writeWebappIndex).mock.calls[1][1]).toBe("<html><body>v2</body></html>");
  });

  it("refuses an update it cannot check for a style, rather than dropping the style", async () => {
    const { writeWebappIndex } = await import("@/lib/code-projects");
    mockStat.mockResolvedValue({} as never);
    mockReadFile.mockRejectedValue(Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" }));
    expect((await post({ appId: "habits", html: "<html></html>" })).status).toBe(500);
    expect(vi.mocked(writeWebappIndex)).not.toHaveBeenCalled();
  });

  it("writes a full replacement that names its style without reading the old page", async () => {
    const { writeWebappIndex } = await import("@/lib/code-projects");
    mockStat.mockResolvedValue({} as never);
    mockReadFile.mockRejectedValue(Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" }));
    expect((await post({ appId: "habits", style: "03-swiss-grid", html: "<html><body>v2</body></html>" })).status).toBe(200);
    const written = vi.mocked(writeWebappIndex).mock.calls[0][1];
    expect(written).toContain('<style data-clawbox-style="03-swiss-grid">');
    expect(written).toContain("<body>v2</body>");
  });
});
