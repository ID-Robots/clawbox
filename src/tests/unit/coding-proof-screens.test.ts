/**
 * The box's own screenshots for a run's proof pack
 * (src/lib/coding-proof-screens.ts).
 *
 * No real browser and no real preview: `spawn` and the Playwright import are
 * mocked, and process.kill is a spy, so no signal ever leaves the test. What is
 * proven is the contract around them — the argv the preview is started with,
 * which address is accepted, the files and notes written, the reason given on
 * every way it can fail, and that the preview is ended by its saved PID and the
 * browser closed on every path.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "events";
import { PassThrough } from "stream";
import fs from "fs";
import os from "os";
import path from "path";
import { saveEnv } from "@/tests/helpers/env";

const h = vi.hoisted(() => ({ spawn: vi.fn(), launch: vi.fn(), sandboxArgs: vi.fn((): string[] => []) }));

vi.mock("child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("child_process")>();
  return { ...actual, default: { ...actual, spawn: h.spawn }, spawn: h.spawn };
});
vi.mock("playwright", () => ({ chromium: { launch: h.launch } }));
// A host where Chromium's sandbox starts, unless a test says otherwise.
vi.mock("@/lib/chromium-sandbox", () => ({ chromiumSandboxArgs: h.sandboxArgs }));

type Lib = typeof import("@/lib/coding-proof-screens");
type Artifacts = typeof import("@/lib/coding-agent-artifacts");
type Notes = typeof import("@/lib/coding-shot-notes");

const RUN_ID = "run-abc12345";
// Above the kernel's highest possible pid (2^22), so /proc can never show a process
// or a group by these numbers and the group sweep only ever sees what a test made.
const CHILD_PID = 4_194_401;
const PREVIEW_PID = 4_194_402;
const URL_LINE = "PREVIEW_URL http://127.0.0.1:43210/";
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const SANDBOX = { bin: "setpriv", args: ["--no-new-privs", "--"], env: { PATH: "/usr/bin", HOME: "/nonexistent" } };

let lib: Lib;
let artifacts: Artifacts;
let notes: Notes;
let base: string;
let project: string;
let chrome: string;
let restore: () => void;
/** Every signal sent, in order: `pid:<n>:<signal>` for process.kill, `child:<signal>` for child.kill. */
let signals: string[];
let children: FakeChild[];

class FakeChild extends EventEmitter {
  pid: number = CHILD_PID;
  stdout = new PassThrough();
  stderr = new PassThrough();
  exited = false;
  /** The real script ends itself (and its tree) on SIGTERM; a broken one may not. */
  honoursTerm = true;
  kill = vi.fn((signal?: NodeJS.Signals | number) => {
    signals.push(`child:${String(signal)}`);
    if (this.honoursTerm || signal === "SIGKILL") setImmediate(() => this.die());
    return true;
  });

  die(): void {
    if (this.exited) return;
    this.exited = true;
    this.emit("exit", 0, null);
    this.emit("close", 0, null);
  }
}

/** The preview script: what it prints on stdout once it has been spawned. */
function preview(lines: readonly string[], opts: { exitAfter?: boolean; honoursTerm?: boolean; pid?: number } = {}): void {
  h.spawn.mockImplementation(() => {
    const child = new FakeChild();
    if (opts.pid) child.pid = opts.pid;
    child.honoursTerm = opts.honoursTerm ?? true;
    children.push(child);
    setImmediate(() => {
      for (const line of lines) child.stdout.write(`${line}\n`);
      if (opts.exitAfter) child.die();
    });
    return child;
  });
}

interface BrowserScript {
  status?: (url: string) => number;
  /** Navigation number (1-based) that never answers. */
  hangOnVisit?: number;
  /** Where a page's own script takes the tab. */
  leadsTo?: (url: string) => string;
  launchFails?: boolean;
  launchDelayMs?: number;
}

function fakeBrowser(script: BrowserScript = {}) {
  const visits: { url: string; width: number; height: number; isMobile: boolean }[] = [];
  const browser = {
    close: vi.fn(async () => undefined),
    newContext: vi.fn(async (options: { viewport: { width: number; height: number }; isMobile?: boolean }) => ({
      newPage: async () => ({
        url: () => script.leadsTo?.(visits[visits.length - 1].url) ?? visits[visits.length - 1].url,
        goto: vi.fn((url: string) => {
          visits.push({ url, ...options.viewport, isMobile: Boolean(options.isMobile) });
          if (script.hangOnVisit === visits.length) return new Promise(() => undefined);
          return Promise.resolve({ status: () => script.status?.(url) ?? 200 });
        }),
        waitForLoadState: vi.fn(async () => undefined),
        screenshot: vi.fn(async () => Buffer.concat([PNG, Buffer.from(String(options.viewport.width))])),
      }),
    })),
  };
  h.launch.mockImplementation(async () => {
    if (script.launchDelayMs) await new Promise((resolve) => setTimeout(resolve, script.launchDelayMs));
    if (script.launchFails) throw new Error("browser launch failed");
    return browser;
  });
  return { browser, visits };
}

function input(extra: Partial<Parameters<Lib["captureProofScreens"]>[0]> = {}): Parameters<Lib["captureProofScreens"]>[0] {
  return {
    runId: RUN_ID,
    directory: project,
    changedFiles: [],
    previewScript: "scripts/clawbox-preview.mjs",
    sandbox: SANDBOX,
    executablePath: chrome,
    ...extra,
  };
}

/** The reason may reach a public pull request: no folder, no address. */
function expectPublicSafe(reason: string | null): void {
  expect(reason).toBeTruthy();
  expect(reason).not.toContain(base);
  expect(reason).not.toContain("127.0.0.1");
  expect(reason).not.toContain("setpriv");
  expect(reason).not.toContain("clawbox-preview");
}

beforeEach(async () => {
  restore = saveEnv("HOME", "CLAWBOX_ROOT");
  base = fs.mkdtempSync(path.join(os.tmpdir(), "proof-screens-"));
  fs.mkdirSync(path.join(base, "clawbox", "data"), { recursive: true });
  project = path.join(base, "project");
  fs.mkdirSync(project);
  chrome = path.join(base, "chrome");
  fs.writeFileSync(chrome, "#!/bin/sh\n", { mode: 0o755 });
  // A home with no Playwright cache: the box's own finder answers "none".
  process.env.HOME = base;
  process.env.CLAWBOX_ROOT = path.join(base, "clawbox");
  signals = [];
  children = [];
  h.sandboxArgs.mockReset().mockReturnValue([]);
  vi.spyOn(process, "kill").mockImplementation(((pid: number, signal?: string | number) => {
    signals.push(`pid:${pid}:${String(signal)}`);
    const child = children[children.length - 1];
    if (child && pid === PREVIEW_PID && signal === "SIGTERM" && child.honoursTerm) setImmediate(() => child.die());
    if (child && pid === -CHILD_PID && signal === "SIGKILL") setImmediate(() => child.die());
    return true;
  }) as typeof process.kill);
  vi.resetModules();
  lib = await import("@/lib/coding-proof-screens");
  artifacts = await import("@/lib/coding-agent-artifacts");
  notes = await import("@/lib/coding-shot-notes");
});

afterEach(() => {
  restore();
  fs.rmSync(base, { recursive: true, force: true });
});

describe("proofPages — which pages are photographed", () => {
  const next = { next: true, staticRoot: null };

  it("always starts with the home page", () => {
    expect(lib.proofPages([], next)).toEqual(["/"]);
    expect(lib.proofPages(["src/lib/util.ts", "README.md"], next)).toEqual(["/"]);
  });

  it("maps Next app-router pages, dropping route groups and skipping anything not plainly one URL", () => {
    expect(
      lib.proofPages(
        [
          "app/blog/[slug]/page.tsx",
          "app/@modal/page.tsx",
          "app/_lib/page.tsx",
          "app/(.)photo/page.tsx",
          "app/settings/layout.tsx",
          "app/page.tsx",
          "src/app/(shop)/cart/page.tsx",
        ],
        next,
      ),
    ).toEqual(["/", "/cart"]);
  });

  it("maps Next pages-router files, skipping api, special and dynamic files", () => {
    expect(
      lib.proofPages(
        ["pages/api/hello.ts", "pages/_app.tsx", "pages/404.tsx", "pages/post/[id].tsx", "pages/about.test.tsx", "pages/index.tsx", "pages/blog/index.tsx"],
        next,
      ),
    ).toEqual(["/", "/blog"]);
    expect(lib.proofPages(["src/pages/contact.jsx"], next)).toEqual(["/", "/contact"]);
  });

  it("adds at most two pages beyond the home page", () => {
    expect(lib.proofPages(["app/a/page.tsx", "app/b/page.tsx", "app/c/page.tsx", "app/a/page.tsx"], next)).toEqual(["/", "/a", "/b"]);
  });

  it("uses the Next rules only for a Next app", () => {
    expect(lib.proofPages(["app/about/page.tsx", "pages/team.tsx"], { next: false, staticRoot: null })).toEqual(["/"]);
  });

  it("maps a changed .html file under a static preview's document root", () => {
    expect(lib.proofPages(["about.html", "docs/index.html"], { next: false, staticRoot: "" })).toEqual(["/", "/about.html", "/docs/"]);
    expect(lib.proofPages(["src/other.html", "public/team.html"], { next: false, staticRoot: "public" })).toEqual(["/", "/team.html"]);
    expect(lib.proofPages(["node_modules/x/a.html", "../outside.html", "/abs/page.html", ".hidden/a.html"], { next: false, staticRoot: "" })).toEqual(["/"]);
  });

  it("maps no .html file when the project runs its own server", () => {
    expect(lib.proofPages(["about.html"], { next: false, staticRoot: null })).toEqual(["/"]);
  });
});

describe("loopbackPreviewUrl", () => {
  it("accepts only http://127.0.0.1:<port>/", () => {
    expect(lib.loopbackPreviewUrl("http://127.0.0.1:43210/")).toBe("http://127.0.0.1:43210/");
  });

  it.each([
    "http://localhost:43210/",
    "https://127.0.0.1:43210/",
    "http://127.0.0.1:43210/admin",
    "http://127.0.0.1:43210",
    "http://127.0.0.1/",
    "http://127.0.0.1:0/",
    "http://127.0.0.1:99999/",
    "http://127.0.0.1:43210@example.test/",
    "http://example.test:43210/",
    "",
  ])("refuses %j", (raw) => {
    expect(lib.loopbackPreviewUrl(raw)).toBeNull();
  });
});

describe("captureProofScreens", () => {
  it("serves the folder in the sandbox, photographs the home page and the changed page at both sizes, and writes files and notes", async () => {
    fs.writeFileSync(path.join(project, "package.json"), JSON.stringify({ dependencies: { next: "15.0.0" } }));
    const dir = artifacts.ensureArtifactsDir(RUN_ID);
    fs.writeFileSync(path.join(dir, "proof-screen-3-phone.png"), PNG); // an earlier capture's
    fs.writeFileSync(path.join(dir, "shot-001.png"), PNG); // the agent's own
    preview([`PREVIEW_PID ${PREVIEW_PID}`, "PREVIEW_MODE command", URL_LINE]);
    const { browser, visits } = fakeBrowser();

    const result = await lib.captureProofScreens(
      input({ changedFiles: ["app/about/page.tsx", "src/lib/util.ts"], prefix: ["nice", "-n", "10"] }),
    );

    expect(result).toEqual({
      shots: [
        { name: "proof-screen-1-desktop.png", page: "/", viewport: "desktop" },
        { name: "proof-screen-1-phone.png", page: "/", viewport: "phone" },
        { name: "proof-screen-2-desktop.png", page: "/about", viewport: "desktop" },
        { name: "proof-screen-2-phone.png", page: "/about", viewport: "phone" },
      ],
      reason: null,
    });
    // The preview: through the launch prefix and the sandbox, in the run's folder, detached, no stdin.
    expect(h.spawn).toHaveBeenCalledTimes(1);
    const [bin, args, options] = h.spawn.mock.calls[0];
    expect([bin, ...args]).toEqual(["nice", "-n", "10", "setpriv", "--no-new-privs", "--", "node", "scripts/clawbox-preview.mjs", "--ttl", "240"]);
    expect(options).toMatchObject({ cwd: project, env: SANDBOX.env, detached: true });
    expect(options.stdio[0]).toBe("ignore");
    // The browser: the box's own, headless, launched here.
    expect(h.launch).toHaveBeenCalledWith(expect.objectContaining({ headless: true, executablePath: chrome, chromiumSandbox: true }));
    expect(h.launch.mock.calls[0][0].args ?? []).not.toContain("--no-sandbox");
    expect(visits).toEqual([
      { url: "http://127.0.0.1:43210/", width: 1280, height: 800, isMobile: false },
      { url: "http://127.0.0.1:43210/", width: 390, height: 844, isMobile: true },
      { url: "http://127.0.0.1:43210/about", width: 1280, height: 800, isMobile: false },
      { url: "http://127.0.0.1:43210/about", width: 390, height: 844, isMobile: true },
    ]);
    // The files: PNGs in the run's evidence folder, listed as artifacts; the stale one gone, the agent's kept.
    for (const shot of result.shots) {
      expect(artifacts.ARTIFACT_NAME_RE.test(shot.name)).toBe(true);
      expect(fs.readFileSync(path.join(dir, shot.name)).subarray(0, PNG.length)).toEqual(PNG);
    }
    expect(fs.existsSync(path.join(dir, "proof-screen-3-phone.png"))).toBe(false);
    expect(fs.existsSync(path.join(dir, "shot-001.png"))).toBe(true);
    expect(artifacts.listArtifacts(RUN_ID).map((a) => a.name)).toEqual(
      expect.arrayContaining(result.shots.map((s) => s.name)),
    );
    expect(fs.readdirSync(dir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    // One note per shot.
    const written = notes.readShotNotes(dir);
    expect(Object.keys(written).sort()).toEqual(result.shots.map((s) => s.name).sort());
    expect(written["proof-screen-2-phone.png"]).toContain("/about");
    // Cleanup: the browser closed, the preview's saved PID signalled first, then the spawned child.
    expect(browser.close).toHaveBeenCalledTimes(1);
    expect(signals).toEqual([`pid:${PREVIEW_PID}:SIGTERM`, "child:SIGTERM"]);
  });

  it("photographs a changed .html page of a statically served project", async () => {
    preview([`PREVIEW_PID ${PREVIEW_PID}`, "PREVIEW_MODE static", URL_LINE]);
    const { visits } = fakeBrowser();

    const result = await lib.captureProofScreens(input({ changedFiles: ["about.html"] }));

    expect(result.reason).toBeNull();
    expect(result.shots.map((s) => s.page)).toEqual(["/", "/", "/about.html", "/about.html"]);
    expect(visits.map((v) => v.url)).toContain("http://127.0.0.1:43210/about.html");
  });

  it("PREVIEW_FAILED gives no shots and a reason naming the code, without the script's own detail", async () => {
    preview([`PREVIEW_PID ${PREVIEW_PID}`, "PREVIEW_FAILED build_failed the build failed (exit 1) in a folder somewhere"]);
    fakeBrowser();

    const result = await lib.captureProofScreens(input());

    expect(result.shots).toEqual([]);
    expect(result.reason).toContain("build_failed");
    expect(result.reason).not.toContain("folder somewhere");
    expectPublicSafe(result.reason);
    expect(h.launch).not.toHaveBeenCalled();
    expect(signals[0]).toBe(`pid:${PREVIEW_PID}:SIGTERM`);
  });

  it("no browser on the box gives no shots and says so, without starting the preview", async () => {
    fakeBrowser();

    const found = await lib.captureProofScreens(input({ executablePath: undefined }));
    const missing = await lib.captureProofScreens(input({ executablePath: path.join(base, "no-such-chrome") }));

    for (const result of [found, missing]) {
      expect(result.shots).toEqual([]);
      expect(result.reason).toMatch(/no browser is installed on this box/);
      expectPublicSafe(result.reason);
    }
    expect(h.spawn).not.toHaveBeenCalled();
    expect(h.launch).not.toHaveBeenCalled();
  });

  it("a host that cannot run the browser's sandbox gives no shots, and neither serves nor opens the run's pages", async () => {
    h.sandboxArgs.mockReturnValue(["--no-sandbox", "--disable-setuid-sandbox"]);
    preview([`PREVIEW_PID ${PREVIEW_PID}`, "PREVIEW_MODE command", URL_LINE]);
    fakeBrowser();

    const result = await lib.captureProofScreens(input());

    expect(result.shots).toEqual([]);
    expect(result.reason).toMatch(/cannot run the browser's sandbox/);
    expectPublicSafe(result.reason);
    expect(h.spawn).not.toHaveBeenCalled();
    expect(h.launch).not.toHaveBeenCalled();
  });

  it("reads package.json only as a regular file in the folder: a link is not followed, to a device or to another project's file", async () => {
    const elsewhere = path.join(base, "elsewhere.json");
    fs.writeFileSync(elsewhere, JSON.stringify({ dependencies: { next: "15.0.0" } }));
    for (const target of ["/dev/zero", elsewhere]) {
      fs.rmSync(path.join(project, "package.json"), { force: true });
      fs.symlinkSync(target, path.join(project, "package.json"));
      preview([`PREVIEW_PID ${PREVIEW_PID}`, "PREVIEW_MODE command", URL_LINE]);
      fakeBrowser();

      const result = await lib.captureProofScreens(input({ changedFiles: ["app/about/page.tsx"] }));

      // Not followed, so not a Next.js app: the home page only.
      expect(result.shots.map((s) => s.page), target).toEqual(["/", "/"]);
    }
  });

  it("no sandbox gives no shots and says the code cannot be run safely", async () => {
    const result = await lib.captureProofScreens(input({ sandbox: null }));

    expect(result.shots).toEqual([]);
    expect(result.reason).toMatch(/cannot run the project's code safely/);
    expect(h.spawn).not.toHaveBeenCalled();
  });

  it("refuses a preview address that is not plain loopback, and never opens it", async () => {
    preview([`PREVIEW_PID ${PREVIEW_PID}`, "PREVIEW_MODE command", "PREVIEW_URL http://localhost:43210/"]);
    const { visits } = fakeBrowser();

    const result = await lib.captureProofScreens(input());

    expect(result.shots).toEqual([]);
    expect(result.reason).toMatch(/not this box's own loopback/);
    expect(result.reason).not.toContain("localhost");
    expect(h.launch).not.toHaveBeenCalled();
    expect(visits).toEqual([]);
    expect(signals[0]).toBe(`pid:${PREVIEW_PID}:SIGTERM`);
  });

  it("a page that fails to load is skipped with its reason and the others are kept", async () => {
    fs.writeFileSync(path.join(project, "package.json"), JSON.stringify({ devDependencies: { next: "15.0.0" } }));
    preview([`PREVIEW_PID ${PREVIEW_PID}`, "PREVIEW_MODE command", URL_LINE]);
    fakeBrowser({ status: (url) => (url.endsWith("/about") ? 404 : 200) });

    const result = await lib.captureProofScreens(input({ changedFiles: ["app/about/page.tsx"] }));

    expect(result.shots.map((s) => s.name)).toEqual(["proof-screen-1-desktop.png", "proof-screen-1-phone.png"]);
    expect(result.reason).toBe("2 of 4 screenshots taken; missing: /about answered HTTP 404.");
  });

  it("lets the browser reach the preview's own address alone, and keeps no picture of a page that led away from it (TASK-3883)", async () => {
    preview([URL_LINE]);
    fs.mkdirSync(path.join(project, "app", "away"), { recursive: true });
    fs.writeFileSync(path.join(project, "app", "away", "page.tsx"), "export default function Page() { return null; }\n");
    fs.writeFileSync(path.join(project, "package.json"), JSON.stringify({ dependencies: { next: "16.0.0" } }));
    fakeBrowser({ leadsTo: (url) => (url.endsWith("/away") ? "chrome-error://chromewebdata/" : url) });
    const result = await lib.captureProofScreens(input({ changedFiles: ["app/away/page.tsx"] }));
    // Everything but the preview's own host and port — other loopback services included — goes to a proxy nobody runs.
    expect(h.launch).toHaveBeenCalledWith(expect.objectContaining({
      proxy: { server: "http://127.0.0.1:9", bypass: "<-loopback>,127.0.0.1:43210" },
      // The headless shell honours the first alone, full Chrome the second.
      args: ["--force-webrtc-ip-handling-policy=disable_non_proxied_udp", "--webrtc-ip-handling-policy=disable_non_proxied_udp"],
    }));
    expect(result.shots.map((s) => s.page)).toEqual(["/", "/"]);
    expect(result.reason).toContain("/away led away from the project's own pages");
  });

  it("with no URL by the deadline, gives a reason and ends the preview", async () => {
    preview([`PREVIEW_PID ${PREVIEW_PID}`]);
    fakeBrowser();
    const started = Date.now();

    const result = await lib.captureProofScreens(input({ deadlineMs: 150 }));

    expect(Date.now() - started).toBeLessThan(3000);
    expect(result.shots).toEqual([]);
    expect(result.reason).toMatch(/did not start serving within the 1-second limit/);
    expect(h.launch).not.toHaveBeenCalled();
    expect(signals).toEqual([`pid:${PREVIEW_PID}:SIGTERM`, "child:SIGTERM"]);
  });

  it("at the deadline mid-capture, keeps the shots already written, says what was cut, and cleans up", async () => {
    preview([`PREVIEW_PID ${PREVIEW_PID}`, "PREVIEW_MODE command", URL_LINE]);
    const { browser } = fakeBrowser({ hangOnVisit: 2 });
    const dir = artifacts.ensureArtifactsDir(RUN_ID);

    const told: unknown[] = [];
    const result = await lib.captureProofScreens(input({ deadlineMs: 300, onShot: (shot) => told.push(shot) }));

    expect(result.shots).toEqual([{ name: "proof-screen-1-desktop.png", page: "/", viewport: "desktop" }]);
    // Told as it was saved: a caller that stopped waiting still has it.
    expect(told).toEqual(result.shots);
    expect(result.reason).toMatch(/limit was reached after 1 of 2 screenshots/);
    expect(fs.existsSync(path.join(dir, "proof-screen-1-desktop.png"))).toBe(true);
    expect(fs.existsSync(path.join(dir, "proof-screen-1-phone.png"))).toBe(false);
    expect(browser.close).toHaveBeenCalledTimes(1);
    expect(signals[0]).toBe(`pid:${PREVIEW_PID}:SIGTERM`);
  });

  it("closes a browser whose launch only finishes after the deadline", async () => {
    preview([`PREVIEW_PID ${PREVIEW_PID}`, "PREVIEW_MODE command", URL_LINE]);
    const { browser } = fakeBrowser({ launchDelayMs: 400 });

    const result = await lib.captureProofScreens(input({ deadlineMs: 100 }));

    expect(result.shots).toEqual([]);
    expect(result.reason).toMatch(/limit was reached while the browser started/);
    expect(browser.close).toHaveBeenCalledTimes(1);
    expect(signals[0]).toBe(`pid:${PREVIEW_PID}:SIGTERM`);
  });

  describe("the preview is signalled by its saved PID, and the browser closed, on every path", () => {
    const paths: { name: string; browser: BrowserScript; launched: boolean; shots: number; reason: RegExp | null }[] = [
      { name: "success", browser: {}, launched: true, shots: 2, reason: null },
      { name: "every page fails", browser: { status: () => 500 }, launched: true, shots: 0, reason: /\/ answered HTTP 500/ },
      { name: "the browser cannot start", browser: { launchFails: true }, launched: false, shots: 0, reason: /browser could not be started/ },
    ];

    it.each(paths)("$name", async ({ browser: script, launched, shots, reason }) => {
      preview([`PREVIEW_PID ${PREVIEW_PID}`, "PREVIEW_MODE command", URL_LINE]);
      const { browser } = fakeBrowser(script);

      const result = await lib.captureProofScreens(input());

      expect(result.shots).toHaveLength(shots);
      if (reason) {
        expect(result.reason).toMatch(reason);
        expectPublicSafe(result.reason);
      } else {
        expect(result.reason).toBeNull();
      }
      expect(browser.close).toHaveBeenCalledTimes(launched ? 1 : 0);
      expect(signals).toEqual([`pid:${PREVIEW_PID}:SIGTERM`, "child:SIGTERM"]);
    });
  });

  it("does not signal a preview that has already exited: its PID may belong to somebody else by now", async () => {
    preview([`PREVIEW_PID ${PREVIEW_PID}`, "PREVIEW_FAILED no_port nothing listened"], { exitAfter: true });

    const result = await lib.captureProofScreens(input());

    expect(result.reason).toContain("no_port");
    expect(signals).toEqual([]);
  });

  it("ends a preview that ignores SIGTERM through its own process group, after the grace", async () => {
    preview([`PREVIEW_PID ${PREVIEW_PID}`, "PREVIEW_MODE command", URL_LINE], { honoursTerm: false });
    fakeBrowser();

    await lib.captureProofScreens(input());

    expect(signals).toEqual([`pid:${PREVIEW_PID}:SIGTERM`, "child:SIGTERM", `pid:${-CHILD_PID}:SIGKILL`]);
  }, 15_000);

  it("ends what the preview left in its own process group after it exited, by that group", async () => {
    // A real process in a group of its own stands in for a build the preview was
    // running when it was told to stop: its teardown does not reach that one.
    const real = await vi.importActual<typeof import("child_process")>("child_process");
    const leftover = real.spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
    try {
      const group = leftover.pid as number;
      preview([`PREVIEW_PID ${group}`, "PREVIEW_MODE command", URL_LINE], { pid: group });
      fakeBrowser();
      // The fake preview "exits" on SIGTERM to its PID; the sleeper stays in the group.
      vi.mocked(process.kill).mockImplementation(((pid: number, signal?: string | number) => {
        signals.push(`pid:${pid}:${String(signal)}`);
        if (pid === group && signal === "SIGTERM") setImmediate(() => children[0].die());
        return true;
      }) as typeof process.kill);

      await lib.captureProofScreens(input());

      expect(signals).toEqual([`pid:${group}:SIGTERM`, `pid:${-group}:SIGKILL`]);
    } finally {
      leftover.kill("SIGKILL");
    }
  });

  it("never throws, even when the input is not what the contract says", async () => {
    preview([`PREVIEW_PID ${PREVIEW_PID}`, "PREVIEW_MODE command", URL_LINE]);
    fakeBrowser();

    const result = await lib.captureProofScreens(input({ runId: "../escape" }));

    expect(result.shots).toEqual([]);
    expect(result.reason).toBeTruthy();
    expect(h.spawn).not.toHaveBeenCalled();
  });
});
