import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";

vi.mock("child_process", () => ({
  execFile: vi.fn(),
}));

vi.mock("util", () => ({
  promisify: vi.fn().mockReturnValue(vi.fn().mockRejectedValue(new Error("not found"))),
}));

vi.mock("fs/promises", () => ({
  default: {
    access: vi.fn().mockRejectedValue(new Error("ENOENT")),
    readdir: vi.fn().mockRejectedValue(new Error("ENOENT")),
    mkdir: vi.fn().mockResolvedValue(undefined),
    unlink: vi.fn().mockResolvedValue(undefined),
    // The snap test (is this a small wrapper script or a real browser?) reads
    // size and bytes through ONE handle, so the route opens rather than stats.
    open: vi.fn().mockRejectedValue(new Error("ENOENT")),
    stat: vi.fn().mockRejectedValue(new Error("ENOENT")),
    // The launch env file (src/lib/desktop-browser-config.ts) — absent, as
    // on a box that never configured a browser of the owner's.
    readFile: vi.fn().mockRejectedValue(Object.assign(new Error("ENOENT"), { code: "ENOENT" })),
    writeFile: vi.fn().mockResolvedValue(undefined),
  },
}));

// Restart is the owner's (Settings → Browser); a signed-in person unless a test says otherwise.
vi.mock("@/lib/owner-session", () => {
  const hasPersonSession = vi.fn(async (..._args: unknown[]) => true);
  // The owner is a person: a test that wants someone else signed in makes hasOwnerSession false.
  return { hasPersonSession, hasOwnerSession: vi.fn(async (...args: unknown[]) => hasPersonSession(...args)) };
});

vi.mock("@/lib/openclaw-config", () => ({
  readConfig: vi.fn().mockResolvedValue({ tools: { profile: "full" } }),
  findOpenclawBin: vi.fn().mockReturnValue("/usr/local/bin/openclaw"),
  // enable/disable now route their config writes through this helper instead
  // of shelling out directly; default it to a successful no-op.
  runOpenclawConfigSet: vi.fn().mockResolvedValue({ stdout: "", stderr: "" }),
  // Default to a device that ships the OpenClaw CLI — the edition where the
  // integration is a switch. The Hermes block below flips this.
  openclawIsAbsent: vi.fn().mockReturnValue(false),
  restartGateway: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/lib/sqlite-store", () => ({
  sqliteGet: vi.fn(),
  sqliteSet: vi.fn(),
}));

// The Playwright runtime lookup is the shared finder in src/lib/cdp-probe.ts
// (unit-tested there against a real directory); here it reads the real
// ~/.cache/ms-playwright, so it must be stubbed or the box's own install
// leaks into "not installed".
vi.mock("@/lib/cdp-probe", () => ({
  findPlaywrightChromium: vi.fn().mockReturnValue(null),
}));

// Bringing an already-running browser forward: the shared clean-start rule
// (unit-tested in src/tests/unit/browser-clean-start.test.ts against a fake
// Chromium).
vi.mock("@/lib/browser-clean-start", () => ({
  focusRunningBrowser: vi.fn().mockResolvedValue("focused"),
}));

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

import { openclawIsAbsent, readConfig, restartGateway, runOpenclawConfigSet } from "@/lib/openclaw-config";
import { sqliteGet, sqliteSet } from "@/lib/sqlite-store";
import { findPlaywrightChromium } from "@/lib/cdp-probe";
import { focusRunningBrowser } from "@/lib/browser-clean-start";
import { hasOwnerSession, hasPersonSession } from "@/lib/owner-session";
import fs from "fs/promises";
import path from "path";
import { promisify } from "util";
import { CONFIG_ROOT } from "@/lib/config-store";

describe("/setup-api/browser/manage", () => {
  let GET: () => Promise<Response>;
  let POST: (req: Request) => Promise<Response>;
  let mockExec: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.mocked(readConfig).mockResolvedValue({ tools: { profile: "full" } } as never);
    vi.mocked(openclawIsAbsent).mockReturnValue(false);
    vi.mocked(restartGateway).mockResolvedValue(undefined);
    vi.mocked(runOpenclawConfigSet).mockResolvedValue({ stdout: "", stderr: "" } as never);
    vi.mocked(sqliteGet).mockResolvedValue(null);
    vi.mocked(sqliteSet).mockResolvedValue();
    vi.mocked(fs.access).mockRejectedValue(new Error("ENOENT"));
    vi.mocked(fs.readdir).mockRejectedValue(new Error("ENOENT"));
    vi.mocked(fs.mkdir).mockResolvedValue(undefined as never);
    vi.mocked(fs.unlink).mockResolvedValue(undefined);
    vi.mocked(fs.open).mockRejectedValue(new Error("ENOENT"));
    vi.mocked(fs.stat).mockRejectedValue(new Error("ENOENT"));
    vi.mocked(fs.readFile).mockRejectedValue(Object.assign(new Error("ENOENT"), { code: "ENOENT" }));
    vi.mocked(fs.writeFile).mockResolvedValue(undefined);
    vi.mocked(findPlaywrightChromium).mockReturnValue(null);
    vi.mocked(focusRunningBrowser).mockResolvedValue("focused");
    vi.mocked(hasPersonSession).mockResolvedValue(true);
    mockFetch.mockRejectedValue(new Error("connection refused"));
    mockExec = vi.fn();
    vi.mocked(promisify).mockReturnValue(mockExec as never);
    // checkChromium: "which chromium-browser" etc will all fail
    mockExec.mockRejectedValue(new Error("not found"));
    const mod = await import("@/app/setup-api/browser/manage/route");
    GET = mod.GET;
    POST = mod.POST;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  describe("GET", () => {
    it("returns status when chromium not installed and browser not running", async () => {
      const res = await GET();
      const body = await res.json();
      expect(body.chromium).toBeDefined();
      expect(body.chromium.installed).toBe(false);
      expect(body.browser).toBeDefined();
      expect(body.cdpPort).toBe(18800);
    });

    /**
     * TASK-515 regression: the agent's own headless browser answers the CDP
     * port, but no process on the clawbox-browser profile exists. That must
     * be reported as agentBrowsing, never as a running desktop browser.
     */
    it("reports a CDP answerer without a desktop-profile process as agentBrowsing, not running", async () => {
      mockFetch.mockResolvedValue({ ok: true } as never);

      const res = await GET();
      const body = await res.json();

      expect(body.browser.running).toBe(false);
      expect(body.browser.agentBrowsing).toBe(true);
      expect(body.browser.pid).toBeUndefined();
    });

    it("returns enabled true when tools profile is full", async () => {
      const res = await GET();
      const body = await res.json();
      expect(body.enabled).toBe(true);
    });

    it("reports the integration as a switch on an edition that ships the CLI", async () => {
      vi.mocked(readConfig).mockResolvedValue({ tools: { profile: "coding" } } as never);

      const res = await GET();
      const body = await res.json();

      expect(body.alwaysOn).toBe(false);
      expect(body.enabled).toBe(false);
    });

    it("detects the Playwright Chromium runtime when it is installed", async () => {
      const chrome = "/home/clawbox/.cache/ms-playwright/chromium-1180/chrome-linux/chrome";
      vi.mocked(findPlaywrightChromium).mockReturnValue(chrome);
      mockExec.mockImplementation(async (...args: unknown[]) => {
        const [command, commandArgs] = args as [string, string[]];
        if (String(command).includes("chrome-linux/chrome") && commandArgs[0] === "--version") {
          return { stdout: "Chromium 146.0.0", stderr: "" };
        }
        throw new Error("not found");
      });

      const res = await GET();
      const body = await res.json();

      expect(body.chromium.installed).toBe(true);
      expect(body.chromium.path).toContain("chrome-linux/chrome");
      expect(body.chromium.version).toBe("Chromium 146.0.0");
      // The desktop window needs a full chrome: a headless shell is no answer here.
      expect(findPlaywrightChromium).toHaveBeenCalledWith(expect.stringContaining("ms-playwright"), { preferHeadless: false });
    });

    it("returns the persisted enabled state from sqlite when present", async () => {
      vi.mocked(readConfig).mockResolvedValue({ tools: { profile: "coding" } } as never);
      vi.mocked(sqliteGet).mockResolvedValue("true");

      const res = await GET();
      const body = await res.json();

      expect(body.enabled).toBe(true);
    });

    it("returns the persisted disabled state from sqlite when present", async () => {
      vi.mocked(sqliteGet).mockResolvedValue("false");

      const res = await GET();
      const body = await res.json();

      expect(body.enabled).toBe(false);
    });

    /**
     * The owner's three decisions ride on the SAME answer the app already
     * polls, so the face it shows and the state it shows cannot come from two
     * different moments.
     */
    it("carries the wizard flag and the owner's settings", async () => {
      const res = await GET();
      const body = await res.json();

      expect(body).toHaveProperty("setupComplete");
      expect(body.autoOpen).toBe(true);
      expect(body.startUrl).toBe("about:blank");
    });

    /**
     * "Installed" was never enough to promise a window: scripts/launch-browser.sh
     * refuses the snap wrapper because snap's confinement makes Chromium fail
     * under systemd, so a box with only the snap build answered the panel with
     * a green tick and then a 500 ten seconds after the owner pressed Open.
     */
    it("reports the snap build as installed but not service-safe", async () => {
      vi.mocked(fs.access).mockImplementation(async (p: unknown) => {
        if (String(p) === "/snap/bin/chromium") return undefined;
        throw new Error("ENOENT");
      });

      const res = await GET();
      const body = await res.json();

      expect(body.chromium.installed).toBe(true);
      expect(body.chromium.path).toBe("/snap/bin/chromium");
      expect(body.chromium.serviceSafe).toBe(false);
    });

    it("reports a system binary that only WRAPS the snap as not service-safe", async () => {
      vi.mocked(fs.access).mockImplementation(async (p: unknown) => {
        if (String(p) === "/usr/bin/chromium-browser") return undefined;
        throw new Error("ENOENT");
      });
      vi.mocked(fs.open).mockResolvedValue({
        stat: async () => ({ size: 512 }),
        readFile: async () => "#!/bin/sh\nexec /snap/bin/chromium\n",
        close: async () => undefined,
      } as never);

      const res = await GET();
      const body = await res.json();

      expect(body.chromium.serviceSafe).toBe(false);
    });

    it("passes the snap wrapper over for a browser a service can start, as the launch script does", async () => {
      vi.mocked(fs.access).mockImplementation(async (p: unknown) => {
        if (String(p) === "/usr/bin/chromium-browser" || String(p) === "/usr/bin/google-chrome-stable") return undefined;
        throw new Error("ENOENT");
      });
      vi.mocked(fs.open).mockImplementation((async (p: unknown) => ({
        stat: async () => ({ size: String(p) === "/usr/bin/chromium-browser" ? 512 : 200 * 1024 * 1024 }),
        readFile: async () => "#!/bin/sh\nexec /snap/bin/chromium\n",
        close: async () => undefined,
      })) as never);

      const body = await (await GET()).json();

      expect(body.chromium).toMatchObject({ installed: true, path: "/usr/bin/google-chrome-stable", serviceSafe: true });
    });

    it("reports the Playwright runtime as service-safe", async () => {
      vi.mocked(findPlaywrightChromium).mockReturnValue("/home/clawbox/.cache/ms-playwright/chromium-1180/chrome-linux/chrome");

      const res = await GET();
      const body = await res.json();

      expect(body.chromium.serviceSafe).toBe(true);
      // The browser binary itself is never read to answer this: it is a
      // hundred megabytes and cannot be a snap shim.
      // (The only file read is the launch env file, for which browser this is.)
      expect(vi.mocked(fs.readFile).mock.calls.map(([p]) => String(p)))
        .toEqual([process.env.CLAWBOX_BROWSER_ENV_FILE]);
    });

    it("handles errors gracefully", async () => {
      vi.mocked(readConfig).mockRejectedValue(new Error("file not found"));
      const res = await GET();
      expect(res.status).toBe(500);
    });
  });

  describe("POST", () => {
    it("returns error for unknown action", async () => {
      const req = new Request("http://localhost/setup-api/browser/manage", {
        method: "POST",
        body: JSON.stringify({ action: "unknown" }),
      });
      const res = await POST(req);
      expect(res.status).toBe(400);
    });

    it("handles install-chromium action", async () => {
      const mockExec = vi.fn();
      vi.mocked(promisify).mockReturnValue(mockExec as never);
      mockExec.mockRejectedValue(new Error("install failed"));
      const req = new Request("http://localhost/setup-api/browser/manage", {
        method: "POST",
        body: JSON.stringify({ action: "install-chromium" }),
      });
      const res = await POST(req);
      // Will fail since all install methods fail
      expect(res.status).toBe(500);
    });

    /**
     * TASK-682 — the Playwright CLI is looked for in the CHECKOUT, not the cwd.
     *
     * In production the cwd is `.next/standalone` (Next's standalone server.js
     * chdirs there) and scripts/postbuild.sh copies only the `playwright` and
     * `playwright-core` PACKAGES into that tree — no `node_modules/.bin`. So
     * `path.join(process.cwd(), "node_modules", ".bin", "playwright")` was a
     * guaranteed ENOENT on every box, the failure was swallowed into a
     * console.warn, and the route still answered `{ ok: true }` off whatever
     * apt/snap Chromium was around. Measured read-only on the OpenClaw box
     * 2026-09-05: `node_modules/.bin/playwright` is present and executable in
     * the checkout, and absent under `.next/standalone`.
     */
    it("looks for the Playwright CLI in the checkout, not in the build output", async () => {
      const mockExec = vi.fn().mockRejectedValue(new Error("install failed"));
      vi.mocked(promisify).mockReturnValue(mockExec as never);
      const req = new Request("http://localhost/setup-api/browser/manage", {
        method: "POST",
        body: JSON.stringify({ action: "install-chromium" }),
      });
      await POST(req);

      const looked = vi.mocked(fs.access).mock.calls.map(([p]) => String(p));
      expect(looked).toContain(
        path.join(CONFIG_ROOT, "node_modules", ".bin", "playwright"),
      );
    });

    it("handles enable action without chromium", async () => {
      const req = new Request("http://localhost/setup-api/browser/manage", {
        method: "POST",
        body: JSON.stringify({ action: "enable" }),
      });
      const res = await POST(req);
      expect(res.status).toBe(400);
    });

    it("handles disable action", async () => {
      mockExec.mockResolvedValue({ stdout: "", stderr: "" });
      const req = new Request("http://localhost/setup-api/browser/manage", {
        method: "POST",
        body: JSON.stringify({ action: "disable" }),
      });
      const res = await POST(req);
      const body = await res.json();
      expect(body.ok).toBe(true);
      expect(body.enabled).toBe(false);
      expect(sqliteSet).toHaveBeenCalledWith("browser:integration-enabled", "false");
    });

    it("refuses close-browser on the box's one browser, shared with the assistant", async () => {
      const req = new Request("http://localhost/setup-api/browser/manage", {
        method: "POST",
        body: JSON.stringify({ action: "close-browser" }),
      });
      const res = await POST(req);
      const body = await res.json();
      expect(res.status).toBe(409);
      expect(body.code).toBe("shared_browser");
      // Nothing was stopped, signalled or unlocked.
      expect(mockExec.mock.calls.some((call: unknown[]) => Array.isArray(call[1]) && (call[1] as string[]).includes("stop"))).toBe(false);
      expect(fs.unlink).not.toHaveBeenCalled();
    });

    it("handles close-browser action where the assistant has a browser of its own", async () => {
      vi.stubEnv("CLAWBOX_BROWSER_AGENT_ISOLATED", "1");
      const mockExec = vi.fn().mockRejectedValue(new Error("not running"));
      vi.mocked(promisify).mockReturnValue(mockExec as never);
      const req = new Request("http://localhost/setup-api/browser/manage", {
        method: "POST",
        body: JSON.stringify({ action: "close-browser" }),
      });
      const res = await POST(req);
      const body = await res.json();
      expect(body.ok).toBe(true);
    });

    it("says in the status whether the browser is shared with the assistant", async () => {
      const shared = await (await GET()).json();
      expect(shared.sharedWithAssistant).toBe(true);
      expect(shared.browser.shared).toBe(true);
      expect(shared.legacyAgentProfile).toBeNull();

      vi.stubEnv("CLAWBOX_BROWSER_AGENT_ISOLATED", "1");
      const isolated = await (await GET()).json();
      expect(isolated.sharedWithAssistant).toBe(false);
      expect(isolated.browser.shared).toBeUndefined();
    });

    it("handles open-browser without chromium", async () => {
      mockFetch.mockRejectedValue(new Error("refused"));
      mockExec.mockRejectedValue(new Error("not found"));
      const req = new Request("http://localhost/setup-api/browser/manage", {
        method: "POST",
        body: JSON.stringify({ action: "open-browser" }),
      });
      const res = await POST(req);
      expect(res.status).toBe(400);
    });

    /**
     * TASK-515 regression: open-browser used to short-circuit to
     * "alreadyRunning" whenever ANYTHING answered the CDP port — including the
     * agent's headless browser — making the button a no-op that reported
     * success. With the port answering but no desktop-profile process, the
     * route must proceed as "not running" (here: fail on missing Chromium
     * rather than pretend a desktop browser exists).
     */
    it("open-browser does not claim alreadyRunning off the agent's headless browser", async () => {
      mockFetch.mockResolvedValue({ ok: true } as never);
      mockExec.mockRejectedValue(new Error("not found"));
      const req = new Request("http://localhost/setup-api/browser/manage", {
        method: "POST",
        body: JSON.stringify({ action: "open-browser" }),
      });
      const res = await POST(req);
      const body = await res.json();
      expect(body.alreadyRunning).toBeUndefined();
      expect(res.status).toBe(400);
      expect(body.error).toContain("Chromium not installed");
    });

    /**
     * The refusal has to be immediate and NAMED. Starting the service anyway
     * meant a ten-second wait for a CDP port that would never open, ending in
     * "Browser failed to start. Check /tmp/clawbox-browser.log" — true, and
     * the wrong remedy.
     */
    it("open-browser refuses a snap-only Chromium in no time, with a reason", async () => {
      vi.mocked(fs.access).mockImplementation(async (p: unknown) => {
        if (String(p) === "/snap/bin/chromium") return undefined;
        throw new Error("ENOENT");
      });
      const req = new Request("http://localhost/setup-api/browser/manage", {
        method: "POST",
        body: JSON.stringify({ action: "open-browser" }),
      });

      const res = await POST(req);
      const body = await res.json();

      expect(res.status).toBe(400);
      expect(body.code).toBe("chromium_not_service_safe");
      // Nothing was started: the service is what would have failed.
      expect(mockExec).not.toHaveBeenCalledWith("/usr/bin/sudo", expect.arrayContaining(["start", "clawbox-browser.service"]), expect.anything());
    });

    it("open-browser hands the start page to the launch script before starting it", async () => {
      vi.mocked(findPlaywrightChromium).mockReturnValue("/home/clawbox/.cache/ms-playwright/chromium-1180/chrome-linux/chrome");
      mockExec.mockResolvedValue({ stdout: "Chromium 146", stderr: "" });
      // Nothing answers the port when the route looks; the browser it starts
      // does, on the readiness poll's first probe.
      let probes = 0;
      mockFetch.mockImplementation(async () => {
        probes += 1;
        if (probes === 1) throw new Error("connection refused");
        return { ok: true, json: async () => ({ Browser: "Chrome/146" }) } as never;
      });
      const req = new Request("http://localhost/setup-api/browser/manage", {
        method: "POST",
        body: JSON.stringify({ action: "open-browser" }),
      });

      const res = await POST(req);
      expect((await res.json()).cdpReady).toBe(true);

      expect(fs.writeFile).toHaveBeenCalledTimes(1);
      const [file, body] = vi.mocked(fs.writeFile).mock.calls[0] as unknown as [string, string];
      expect(String(file)).toMatch(/\.cache\/clawbox\/browser\.env$/);
      expect(String(body)).toContain("CLAWBOX_BROWSER_START_URL='about:blank'");
      // Before the unit is started, not after: systemd is what reads it.
      const startCall = mockExec.mock.calls.findIndex((call: unknown[]) => Array.isArray(call[1]) && (call[1] as string[]).includes("clawbox-browser.service"));
      expect(startCall).toBeGreaterThanOrEqual(0);
      expect(vi.mocked(fs.writeFile).mock.invocationCallOrder[0])
        .toBeLessThan(mockExec.mock.invocationCallOrder[startCall]);
    });

    describe("install-chrome (Settings → Browser → Install Google Chrome)", () => {
      const install = () => POST(new Request("http://localhost/setup-api/browser/manage", {
        method: "POST",
        body: JSON.stringify({ action: "install-chrome" }),
      }));
      const CHROME = "/opt/google/chrome/chrome";
      /** Chrome appears on disk once the root step has run. */
      let chromeThere = false;
      const launcherCalls = () => mockExec.mock.calls.filter((call: unknown[]) => call[0] === "/usr/bin/sudo" && Array.isArray(call[1]) && (call[1] as string[]).includes("google_chrome_install"));
      beforeEach(() => {
        chromeThere = false;
        vi.mocked(fs.stat).mockImplementation(async (p: unknown) => {
          if (String(p) === CHROME && chromeThere) return { isFile: () => true, mtimeMs: 1 } as never;
          throw new Error("ENOENT");
        });
        vi.mocked(fs.access).mockImplementation(async (p: unknown) => {
          if (String(p) === CHROME && chromeThere) return undefined;
          throw new Error("ENOENT");
        });
      });

      it("is the owner's: the agent's bearer cannot start a root install", async () => {
        vi.mocked(hasPersonSession).mockResolvedValue(false);
        const res = await install();
        expect(res.status).toBe(403);
        expect(launcherCalls()).toHaveLength(0);
      });

      it("is the owner's alone: another signed-in person cannot start it, the owner can", async () => {
        vi.mocked(hasOwnerSession).mockResolvedValueOnce(false);
        const res = await install();
        expect(res.status).toBe(403);
        expect((await res.json()).code).toBe("owner_only");
        expect(launcherCalls()).toHaveLength(0);
        expect((await install()).status).not.toBe(403);
        expect(launcherCalls()).not.toHaveLength(0);
      });

      it("runs install.sh's google_chrome_install step through the root launcher, and answers with the browser it put there", async () => {
        mockExec.mockImplementation(async (cmd: string, args: string[]) => {
          if (cmd === "/usr/bin/sudo" && args.includes("google_chrome_install")) chromeThere = true;
          return { stdout: "", stderr: "" };
        });
        const res = await install();
        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({ ok: true, path: CHROME });
        expect(launcherCalls()[0][1]).toEqual(["-n", "/usr/local/libexec/clawbox/clawbox-run-root-step.sh", "google_chrome_install"]);
      });

      it("starts nothing when Chrome is already there", async () => {
        chromeThere = true;
        const res = await install();
        expect(await res.json()).toMatchObject({ ok: true, alreadyInstalled: true });
        expect(launcherCalls()).toHaveLength(0);
      });

      it("says Google has no build when the step finds none, rather than that it failed", async () => {
        mockExec.mockImplementation(async (cmd: string) => ({
          stdout: cmd === "/usr/bin/journalctl" ? "  Google publishes no Linux build of Chrome for arm64 (its repository has: amd64) — skipping\n" : "",
          stderr: "",
        }));
        const res = await install();
        expect(res.status).toBe(400);
        expect((await res.json()).code).toBe("chrome_no_build");
      });

      it("reports a failed step with what it wrote", async () => {
        mockExec.mockImplementation(async (cmd: string, args: string[]) => {
          if (cmd === "/usr/bin/sudo" && args.includes("google_chrome_install")) throw Object.assign(new Error("Command failed"), { code: 1, stderr: "" });
          return { stdout: cmd === "/usr/bin/journalctl" ? "  WARNING: apt-get install google-chrome-stable failed\n" : "", stderr: "" };
        });
        const res = await install();
        expect(res.status).toBe(500);
        const body = await res.json();
        expect(body.code).toBe("chrome_install_failed");
        // The step's own reason, not the sudo command line.
        expect(body.error).toBe("apt-get install google-chrome-stable failed");
        expect(body.journalTail).toContain("apt-get install google-chrome-stable failed");
      });
    });

    describe("restart-browser (Settings → Browser, after a pick)", () => {
      const restart = () => POST(new Request("http://localhost/setup-api/browser/manage", {
        method: "POST",
        body: JSON.stringify({ action: "restart-browser" }),
      }));
      const ran = (needle: string) => mockExec.mock.calls.filter((call: unknown[]) => Array.isArray(call[1]) && (call[1] as string[]).includes(needle));

      it("is the owner's: the agent's bearer cannot restart the browser it is using", async () => {
        vi.mocked(hasPersonSession).mockResolvedValue(false);
        const res = await restart();
        expect(res.status).toBe(403);
        expect((await res.json()).code).toBe("owner_only");
        expect(ran("stop")).toHaveLength(0);
      });

      it("is the owner's alone: another signed-in person cannot restart it, the owner gets past the check", async () => {
        vi.mocked(hasOwnerSession).mockResolvedValueOnce(false);
        let res = await restart();
        expect(res.status).toBe(403);
        expect((await res.json()).code).toBe("owner_only");
        expect(ran("stop")).toHaveLength(0);
        // The owner: on to the next check (ClawBox's unit is not running here).
        res = await restart();
        expect((await res.json()).code).not.toBe("owner_only");
      });

      it("leaves a browser ClawBox's unit did not start alone", async () => {
        // systemctl is-active: inactive.
        mockExec.mockRejectedValue(new Error("inactive"));
        const res = await restart();
        expect(res.status).toBe(409);
        expect((await res.json()).code).toBe("restart_not_ours");
        expect(ran("stop")).toHaveLength(0);
      });

      it("stops nothing when the new pick is a browser Open could not start", async () => {
        // The unit runs (is-active answers), but no Chromium is found for the pick.
        mockExec.mockImplementation(async (cmd: string) => {
          if (cmd === "systemctl") return { stdout: "", stderr: "" };
          throw new Error("not found");
        });
        const res = await restart();
        expect(res.status).toBe(400);
        expect((await res.json()).code).toBe("chromium_not_installed");
        expect(ran("stop")).toHaveLength(0);
      });

      it("stops the unit's browser and then opens the way Open does, on the new pick", async () => {
        vi.mocked(findPlaywrightChromium).mockReturnValue("/home/clawbox/.cache/ms-playwright/chromium-1180/chrome-linux/chrome");
        mockExec.mockResolvedValue({ stdout: "Chromium 146", stderr: "" });
        let probes = 0;
        mockFetch.mockImplementation(async () => {
          probes += 1;
          // Nothing answers while the route looks (its check of the new pick, then
          // Open's own); the browser it starts does.
          if (probes <= 2) throw new Error("connection refused");
          return { ok: true, json: async () => ({ Browser: "Chrome/146" }) } as never;
        });
        const res = await restart();
        expect((await res.json()).cdpReady).toBe(true);
        const stop = mockExec.mock.calls.findIndex((call: unknown[]) => JSON.stringify(call[1]) === JSON.stringify(["/usr/bin/systemctl", "stop", "clawbox-browser.service"]));
        const start = mockExec.mock.calls.findIndex((call: unknown[]) => JSON.stringify(call[1]) === JSON.stringify(["/usr/bin/systemctl", "start", "clawbox-browser.service"]));
        expect(stop).toBeGreaterThanOrEqual(0);
        expect(start).toBeGreaterThan(stop);
      });
    });

    it("handles invalid JSON", async () => {
      const req = new Request("http://localhost/setup-api/browser/manage", {
        method: "POST",
        body: "not json",
      });
      const res = await POST(req);
      expect(res.status).toBe(500);
    });

    it("persists the enabled state to sqlite when browser integration is enabled", async () => {
      vi.mocked(fs.access).mockResolvedValue(undefined as never);
      mockExec.mockImplementation(async (...args: unknown[]) => {
        const [command, commandArgs] = args as [string, string[]];
        if (command === "/usr/bin/chromium-browser" && commandArgs[0] === "--version") {
          return { stdout: "Chromium 146.0.0", stderr: "" };
        }
        return { stdout: "", stderr: "" };
      });

      const req = new Request("http://localhost/setup-api/browser/manage", {
        method: "POST",
        body: JSON.stringify({ action: "enable" }),
      });

      const res = await POST(req);
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body.ok).toBe(true);
      expect(body.enabled).toBe(true);
      expect(sqliteSet).toHaveBeenCalledWith("browser:integration-enabled", "true");
    });

    it("bounces the gateway through the shared helper, not a hand-rolled systemctl", async () => {
      mockExec.mockResolvedValue({ stdout: "", stderr: "" });
      const req = new Request("http://localhost/setup-api/browser/manage", {
        method: "POST",
        body: JSON.stringify({ action: "disable" }),
      });

      await POST(req);

      // The helper knows which editions have a clawbox-gateway to restart and
      // no-ops on the ones that don't; a raw exec here did not.
      expect(restartGateway).toHaveBeenCalledTimes(1);
      const systemctlCalls = mockExec.mock.calls.filter(
        ([, args]) => Array.isArray(args) && args.includes("clawbox-gateway"),
      );
      expect(systemctlCalls).toHaveLength(0);
    });
  });

  // The Hermes SKU ships no `openclaw` binary, so every one of these actions
  // used to end in "The OpenClaw CLI is not available on this edition." for a
  // capability that was already working: the ClawBox browser_* tools are
  // registered on this edition at every boot. The route must therefore answer
  // "already on" here and never reach for the CLI.
  describe("on an edition with no OpenClaw CLI", () => {
    const chromiumPresent = () => {
      vi.mocked(fs.access).mockResolvedValue(undefined as never);
      mockExec.mockImplementation(async (...args: unknown[]) => {
        const [command, commandArgs] = args as [string, string[]];
        if (command === "/usr/bin/chromium-browser" && commandArgs[0] === "--version") {
          return { stdout: "Chromium 146.0.0", stderr: "" };
        }
        return { stdout: "", stderr: "" };
      });
    };

    beforeEach(() => {
      vi.mocked(openclawIsAbsent).mockReturnValue(true);
    });

    it("GET reports the integration as on, and flags that there is no switch", async () => {
      const res = await GET();
      const body = await res.json();

      expect(body.enabled).toBe(true);
      expect(body.alwaysOn).toBe(true);
    });

    it("GET does not read an OpenClaw config this edition never writes", async () => {
      await GET();
      expect(readConfig).not.toHaveBeenCalled();
    });

    it("GET stays on even when the OpenClaw switch was once persisted as off", async () => {
      vi.mocked(sqliteGet).mockResolvedValue("false");

      const res = await GET();
      const body = await res.json();

      expect(body.enabled).toBe(true);
    });

    it("enable succeeds without ever calling the OpenClaw CLI", async () => {
      chromiumPresent();
      const req = new Request("http://localhost/setup-api/browser/manage", {
        method: "POST",
        body: JSON.stringify({ action: "enable" }),
      });

      const res = await POST(req);
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body.ok).toBe(true);
      expect(body.enabled).toBe(true);
      expect(body.alwaysOn).toBe(true);
      expect(runOpenclawConfigSet).not.toHaveBeenCalled();
      expect(restartGateway).not.toHaveBeenCalled();
    });

    it("enable still refuses when Chromium is missing", async () => {
      const req = new Request("http://localhost/setup-api/browser/manage", {
        method: "POST",
        body: JSON.stringify({ action: "enable" }),
      });

      const res = await POST(req);

      expect(res.status).toBe(400);
      expect(runOpenclawConfigSet).not.toHaveBeenCalled();
    });

    it("disable says plainly that there is nothing to turn off", async () => {
      const req = new Request("http://localhost/setup-api/browser/manage", {
        method: "POST",
        body: JSON.stringify({ action: "disable" }),
      });

      const res = await POST(req);
      const body = await res.json();

      expect(res.status).toBe(400);
      expect(body.enabled).toBe(true);
      expect(body.error).not.toMatch(/OpenClaw CLI/i);
      expect(runOpenclawConfigSet).not.toHaveBeenCalled();
      expect(sqliteSet).not.toHaveBeenCalled();
    });

    it("leaves the desktop browser controls alone", async () => {
      vi.stubEnv("CLAWBOX_BROWSER_AGENT_ISOLATED", "1");
      mockExec.mockResolvedValue({ stdout: "", stderr: "" });
      const req = new Request("http://localhost/setup-api/browser/manage", {
        method: "POST",
        body: JSON.stringify({ action: "close-browser" }),
      });

      const res = await POST(req);
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body.ok).toBe(true);
    });
  });
  /**
   * TASK-1480: "Open Browser" on a box whose owner already runs a signed-in
   * Chrome of their own, on its own profile and port, named in the launch env
   * file (src/lib/desktop-browser-config.ts). /proc is faked through the same
   * fs/promises mock process-match reads it with.
   */
  describe("the owner's configured browser", () => {
    const ENV_FILE = process.env.CLAWBOX_BROWSER_ENV_FILE as string;
    const OWNER_PROFILE = "/home/clawbox/.config/google-chrome-debug";
    const CONFIGURED = `CLAWBOX_BROWSER_START_URL='https://example.com/'\nCLAWBOX_BROWSER_PROFILE_DIR=${OWNER_PROFILE}\nCLAWBOX_BROWSER_CDP_PORT=9222\n`;
    const OWNER_CHROME = `/opt/google/chrome/chrome\0--user-data-dir=${OWNER_PROFILE}\0--remote-debugging-port=9222\0`;
    const DESKTOP_SESSION = "0::/user.slice/user-1000.slice/session-2.scope\n";
    const BROWSER_UNIT = "0::/system.slice/clawbox-browser.service\n";

    let files: Record<string, string>;
    let killSpy: ReturnType<typeof vi.spyOn>;

    /** pid → [cmdline, cgroup] */
    function processes(table: Record<number, [string, string]>) {
      for (const [pid, [cmdline, cgroup]] of Object.entries(table)) {
        files[`/proc/${pid}/cmdline`] = cmdline;
        files[`/proc/${pid}/cgroup`] = cgroup;
      }
      vi.mocked(fs.readdir).mockImplementation((async (dir: unknown) => {
        if (String(dir) === "/proc") return Object.keys(table);
        throw new Error("ENOENT");
      }) as never);
    }

    /** CDP answers on these ports only. */
    function answering(...ports: number[]) {
      mockFetch.mockImplementation(async (url: unknown) => {
        if (ports.some((port) => String(url).startsWith(`http://127.0.0.1:${port}/`))) {
          return { ok: true, json: async () => ({ Browser: "Chrome/146" }) } as never;
        }
        throw new Error("connection refused");
      });
    }

    const post = (action: string) => POST(new Request("http://localhost/setup-api/browser/manage", {
      method: "POST",
      body: JSON.stringify({ action }),
    }));
    const started = () => mockExec.mock.calls.some((call: unknown[]) =>
      Array.isArray(call[1]) && (call[1] as string[]).includes("start") && (call[1] as string[]).includes("clawbox-browser.service"));
    const stopped = () => mockExec.mock.calls.some((call: unknown[]) =>
      Array.isArray(call[1]) && (call[1] as string[]).includes("stop") && (call[1] as string[]).includes("clawbox-browser.service"));

    beforeEach(() => {
      files = { [ENV_FILE]: CONFIGURED };
      vi.mocked(fs.readFile).mockImplementation((async (p: unknown) => {
        const key = String(p);
        if (key in files) return files[key];
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      }) as never);
      killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
      vi.mocked(findPlaywrightChromium).mockReturnValue("/home/clawbox/.cache/ms-playwright/chromium-1180/chrome-linux/chrome");
      mockExec.mockResolvedValue({ stdout: "Chromium 146", stderr: "" });
    });

    afterEach(() => {
      killSpy.mockRestore();
    });

    it("reports the owner's running browser as Running, on its own profile and port", async () => {
      processes({ 4242: [OWNER_CHROME, DESKTOP_SESSION] });
      answering(9222);

      const body = await (await GET()).json();

      expect(body.cdpPort).toBe(9222);
      expect(body.profileDir).toBe(OWNER_PROFILE);
      expect(body.ownProfile).toBe(false);
      expect(body.browser).toEqual({ running: true, pid: 4242, cdpReady: true, external: true, shared: true });
      // Nothing was asked of ClawBox's own port.
      expect(mockFetch.mock.calls.every((call: unknown[]) => !String(call[0]).includes(":18800"))).toBe(true);
    });

    it("counts a browser started on a port of its own choosing (=0) as serving the port its DevToolsActivePort names", async () => {
      processes({ 4242: [`/opt/google/chrome/chrome\0--user-data-dir=${OWNER_PROFILE}\0--remote-debugging-port=0\0`, DESKTOP_SESSION] });
      answering(9222);
      files[`${OWNER_PROFILE}/DevToolsActivePort`] = "9222\n/devtools/browser/x\n";
      expect((await (await GET()).json()).browser).toEqual({ running: true, pid: 4242, cdpReady: true, external: true, shared: true });
      // A file naming another port: not this browser on the configured one.
      files[`${OWNER_PROFILE}/DevToolsActivePort`] = "9333\n/devtools/browser/x\n";
      expect((await (await GET()).json()).browser).toMatchObject({ running: true, cdpReady: false, noRemoteDebugging: true });
    });

    it("Open brings the running browser forward instead of starting another", async () => {
      processes({ 4242: [OWNER_CHROME, DESKTOP_SESSION] });
      answering(9222);

      const res = await post("open-browser");
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body).toMatchObject({ ok: true, alreadyRunning: true, pid: 4242, cdpPort: 9222, focused: true });
      expect(focusRunningBrowser).toHaveBeenCalledWith(9222, "about:blank");
      expect(started()).toBe(false);
      expect(fs.unlink).not.toHaveBeenCalled();
      expect(killSpy).not.toHaveBeenCalled();
    });

    it("Close never stops the owner's browser while it is the one the assistant shares", async () => {
      processes({ 4242: [OWNER_CHROME, BROWSER_UNIT] });
      answering(9222);

      const res = await post("close-browser");

      expect(res.status).toBe(409);
      expect((await res.json()).code).toBe("shared_browser");
      expect(stopped()).toBe(false);
      expect(killSpy).not.toHaveBeenCalled();
      expect(fs.unlink).not.toHaveBeenCalled();
    });

    it("Close leaves a browser the owner started open, and says why", async () => {
      files[ENV_FILE] = `${CONFIGURED}CLAWBOX_BROWSER_AGENT_ISOLATED=1\n`;
      processes({ 4242: [OWNER_CHROME, DESKTOP_SESSION] });
      answering(9222);

      const res = await post("close-browser");
      const body = await res.json();

      expect(res.status).toBe(409);
      expect(body.code).toBe("not_started_by_clawbox");
      expect(stopped()).toBe(false);
      expect(killSpy).not.toHaveBeenCalled();
      expect(fs.unlink).not.toHaveBeenCalled();
    });

    it("Close stops the owner's browser when ClawBox's unit is what started it", async () => {
      files[ENV_FILE] = `${CONFIGURED}CLAWBOX_BROWSER_AGENT_ISOLATED=1\n`;
      processes({ 4242: [OWNER_CHROME, BROWSER_UNIT] });
      answering(9222);

      const res = await post("close-browser");

      expect(res.status).toBe(200);
      expect(stopped()).toBe(true);
      expect(killSpy).toHaveBeenCalledWith(4242, "SIGTERM");
    });

    it("says the browser is open without remote debugging rather than 'starting', and never touches its locks", async () => {
      processes({ 4242: [`/opt/google/chrome/chrome\0--user-data-dir=${OWNER_PROFILE}\0`, DESKTOP_SESSION] });
      answering();

      const status = await (await GET()).json();
      expect(status.browser).toMatchObject({ running: true, cdpReady: false, noRemoteDebugging: true, external: true });

      const res = await post("open-browser");
      expect(res.status).toBe(409);
      expect((await res.json()).code).toBe("profile_in_use");
      expect(started()).toBe(false);
      expect(fs.unlink).not.toHaveBeenCalled();
    });

    it("does not credit the owner's browser with another browser's answer on its port", async () => {
      // Open on the profile WITHOUT the port; something else answers 9222.
      processes({ 4242: [`/opt/google/chrome/chrome\0--user-data-dir=${OWNER_PROFILE}\0`, DESKTOP_SESSION] });
      answering(9222);

      const status = await (await GET()).json();
      expect(status.browser).toMatchObject({ running: true, cdpReady: false, noRemoteDebugging: true });

      const res = await post("open-browser");
      expect(res.status).toBe(409);
      expect((await res.json()).code).toBe("profile_in_use");
      // Nothing of the other browser's was brought forward as if it were the owner's.
      expect(focusRunningBrowser).not.toHaveBeenCalled();
      expect(started()).toBe(false);
    });

    it("waits for an owner browser that has the port but is not answering yet, never starting a second one on its profile", async () => {
      processes({ 4242: [OWNER_CHROME, DESKTOP_SESSION] });
      answering();

      const res = await post("open-browser");

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ ok: true, pid: 4242, cdpPort: 9222, cdpReady: false });
      expect(started()).toBe(false);
      expect(fs.unlink).not.toHaveBeenCalled();
    });

    it("starts the owner's browser through the unit when it is not running, keeping their settings in the launch file", async () => {
      processes({});
      let probes = 0;
      mockFetch.mockImplementation(async (url: unknown) => {
        if (!String(url).startsWith("http://127.0.0.1:9222/")) throw new Error("connection refused");
        probes += 1;
        if (probes === 1) throw new Error("connection refused");
        return { ok: true, json: async () => ({ Browser: "Chrome/146" }) } as never;
      });

      const res = await post("open-browser");
      const body = await res.json();

      expect(body).toMatchObject({ ok: true, cdpPort: 9222, cdpReady: true });
      expect(started()).toBe(true);
      const [file, written] = vi.mocked(fs.writeFile).mock.calls[0] as unknown as [string, string];
      expect(file).toBe(ENV_FILE);
      expect(written).toContain(`CLAWBOX_BROWSER_PROFILE_DIR=${OWNER_PROFILE}`);
      expect(written).toContain("CLAWBOX_BROWSER_CDP_PORT=9222");
      expect(written).toContain("CLAWBOX_BROWSER_START_URL='about:blank'");
      expect(fs.mkdir).toHaveBeenCalledWith(OWNER_PROFILE, { recursive: true });
    });

    it("refuses at once when the browser the owner named is not there", async () => {
      files[ENV_FILE] = `${CONFIGURED}CLAWBOX_BROWSER_EXECUTABLE=/opt/google/chrome/chrome\n`;
      processes({});
      answering();

      const res = await post("open-browser");
      const body = await res.json();

      expect(res.status).toBe(400);
      expect(body.code).toBe("configured_browser_missing");
      expect(started()).toBe(false);
    });

    it("never clears a person's browser holding ClawBox's own port — it reports the port taken", async () => {
      // Nothing configured: ClawBox on its own profile and 18800, and the
      // owner's Chrome (title-rewritten argv, as a live Chrome has) on 18800.
      files = {};
      processes({ 5150: ["/opt/google/chrome/chrome --user-data-dir=/home/clawbox/.config/google-chrome-debug --remote-debugging-port=18800", DESKTOP_SESSION] });
      answering(18800);

      const status = await (await GET()).json();
      expect(status.browser).toEqual({ running: false, cdpReady: true, portTaken: true, shared: true });

      const res = await post("open-browser");
      expect(res.status).toBe(409);
      expect((await res.json()).code).toBe("cdp_port_taken");
      expect(killSpy).not.toHaveBeenCalled();
      expect(started()).toBe(false);
    });

    it("Restart stops nothing when a browser the owner started holds the picked port", async () => {
      // The pick: the owner's profile on 9222, which their own Chrome on another profile holds.
      processes({ 5150: ["/opt/google/chrome/chrome --user-data-dir=/home/clawbox/.config/google-chrome --remote-debugging-port=9222", DESKTOP_SESSION] });
      answering(9222);

      const res = await post("restart-browser");

      expect(res.status).toBe(409);
      expect((await res.json()).code).toBe("cdp_port_taken");
      expect(stopped()).toBe(false);
    });

    it("Restart stops nothing either when that browser holds the port without answering yet", async () => {
      processes({ 5150: ["/opt/google/chrome/chrome --user-data-dir=/home/clawbox/.config/google-chrome --remote-debugging-port=9222", DESKTOP_SESSION] });
      answering();

      const res = await post("restart-browser");

      expect(res.status).toBe(409);
      expect((await res.json()).code).toBe("cdp_port_taken");
      expect(stopped()).toBe(false);
    });

    it("Restart goes ahead when the picked port is held by the browser it stops, ClawBox's unit's own", async () => {
      processes({ 4040: [`/usr/bin/chromium\0--user-data-dir=/home/clawbox/.config/clawbox-browser\0--remote-debugging-port=9222\0`, BROWSER_UNIT] });
      mockExec.mockImplementation(async (_cmd: string, args?: string[]) => {
        if (args?.includes("stop")) processes({});
        return { stdout: "Chromium 146", stderr: "" };
      });
      // 9222 answers while the unit's browser runs, and again once the new one is started.
      mockFetch.mockImplementation(async (url: unknown) => {
        if (String(url).startsWith("http://127.0.0.1:9222/") && (!stopped() || started())) {
          return { ok: true, json: async () => ({ Browser: "Chrome/146" }) } as never;
        }
        throw new Error("connection refused");
      });

      const res = await post("restart-browser");

      expect(stopped()).toBe(true);
      expect(started()).toBe(true);
      expect(await res.json()).toMatchObject({ ok: true, cdpReady: true });
    });

    it("still clears the assistant's headless browser off the port, as before (TASK-515)", async () => {
      files = {};
      processes({ 6060: [`/usr/bin/chromium\0--headless=new\0--user-data-dir=/home/clawbox/.openclaw/browser/openclaw/user-data\0--remote-debugging-port=18800\0`, DESKTOP_SESSION] });
      let calls = 0;
      mockFetch.mockImplementation(async () => {
        calls += 1;
        // Status sees it; after the SIGTERM the port is free; then ours answers.
        if (calls === 2) throw new Error("connection refused");
        return { ok: true, json: async () => ({ Browser: "Chrome/146" }) } as never;
      });

      const res = await post("open-browser");

      expect(res.status).toBe(200);
      expect(killSpy).toHaveBeenCalledWith(6060, "SIGTERM");
      expect(started()).toBe(true);
    });
  });
});
