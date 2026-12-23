/**
 * POST /setup-api/browser — a launch that names its run gets a browser process
 * of that run only, on an empty temporary profile, closed when the run ends.
 * One that names none is the shared browser as before.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "fs";
import os from "os";

const RUN = "run-aaaaaaaa";
const OTHER_RUN = "run-bbbbbbbb";
const THIRD_RUN = "run-cccccccc";
const GIB = 2 ** 30;

const mocks = vi.hoisted(() => {
  const makePage = () => ({
    goto: vi.fn(async () => undefined),
    route: vi.fn(async () => undefined),
    url: vi.fn(() => "about:blank"),
    title: vi.fn(async () => "title"),
    screenshot: vi.fn(async () => Buffer.from("png")),
    bringToFront: vi.fn(async () => undefined),
    isClosed: vi.fn(() => false),
    evaluate: vi.fn(async () => false),
    close: vi.fn(async () => undefined),
    on: vi.fn<(event: string, handler: () => void) => void>(),
  });
  /** One launched browser: its pages, and whether it was closed. */
  const makeContext = (profileDir: string) => {
    /** A page that reports itself closed once it was closed, as a real one does. */
    const openPage = () => {
      const page = makePage();
      page.close.mockImplementation(async () => {
        page.isClosed.mockReturnValue(true);
        for (const [event, handler] of page.on.mock.calls) if (event === "close") handler();
        return undefined;
      });
      return page;
    };
    const pages = [openPage()];
    const context = {
      profileDir,
      pages: vi.fn(() => pages.filter((p) => !p.isClosed())),
      newPage: vi.fn(async () => {
        const page = openPage();
        pages.push(page);
        return page;
      }),
      on: vi.fn<(event: string, handler: () => void) => void>(),
      close: vi.fn(async () => undefined),
    };
    return context;
  };
  const sharedPage = makePage();
  return {
    makeContext,
    makePage,
    launched: [] as Array<ReturnType<typeof makeContext> & { options: Record<string, unknown> }>,
    gate: null as null | Promise<void>,
    failLaunch: false,
    realBrowser: true,
    sandboxArgs: [] as string[],
    sharedPage,
    ownBrowserLaunch: vi.fn(),
    sharedContext: { pages: vi.fn(() => [sharedPage]), newPage: vi.fn(async () => sharedPage) },
    launchPersistentContext: vi.fn(),
    connectOverCDP: vi.fn(),
    getRun: vi.fn(),
    activeRunId: vi.fn<() => string | null>(() => null),
  };
});

vi.mock("@/lib/coding-local-preview", () => ({ ownsLocalPreview: async () => true }));
vi.mock("@/lib/coding-agent", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/coding-agent")>()),
  getRun: mocks.getRun,
  activeRunId: mocks.activeRunId,
  activeRunDirectory: () => null,
  getRealBrowser: async () => mocks.realBrowser,
}));
vi.mock("@/lib/chromium-sandbox", () => ({ chromiumSandboxArgs: () => mocks.sandboxArgs }));
vi.mock("@/lib/vision-describe", () => ({ describeImage: async () => ({ text: "", error: null }) }));
vi.mock("@/lib/cdp-probe", () => ({
  probeCdp: async () => "ours",
  describePortOwner: async () => "",
  portOwnerPid: async () => null,
  findPlaywrightChromium: (_root?: string, opts?: { preferHeadless?: boolean }) =>
    opts?.preferHeadless === false ? "/fake/full-chromium" : "/fake/headless-shell",
}));
vi.mock("child_process", () => ({
  execFile: vi.fn((_f: unknown, _a: unknown, _o: unknown, cb?: (err: null, out: string, errOut: string) => void) => cb?.(null, "", "")),
}));
vi.mock("playwright", () => ({
  chromium: { launchPersistentContext: mocks.launchPersistentContext, connectOverCDP: mocks.connectOverCDP, launch: mocks.ownBrowserLaunch },
}));

let POST: (req: Request) => Promise<Response>;
let sessions: typeof import("@/lib/browser-sessions");

async function call(body: Record<string, unknown>) {
  const res = await POST(new Request("http://localhost/setup-api/browser", { method: "POST", body: JSON.stringify(body) }));
  return { status: res.status, body: await res.json() };
}

beforeEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  mocks.launched.length = 0;
  mocks.gate = null;
  mocks.failLaunch = false;
  mocks.realBrowser = true;
  mocks.sandboxArgs = [];
  mocks.ownBrowserLaunch.mockImplementation(async () => ({ contexts: () => [mocks.sharedContext], isConnected: () => true, on: vi.fn(), close: vi.fn(async () => undefined) }));
  vi.spyOn(os, "totalmem").mockReturnValue(32 * GIB);
  mocks.launchPersistentContext.mockImplementation(async (profileDir: string, options: Record<string, unknown>) => {
    if (mocks.gate) await mocks.gate;
    if (mocks.failLaunch) throw new Error("no display");
    const context = Object.assign(mocks.makeContext(profileDir), { options });
    mocks.launched.push(context);
    return context;
  });
  mocks.connectOverCDP.mockImplementation(async () => ({
    contexts: () => [mocks.sharedContext],
    isConnected: () => true,
    on: vi.fn(),
  }));
  mocks.getRun.mockImplementation((id: string) =>
    [RUN, OTHER_RUN, THIRD_RUN].includes(id) ? { id, status: "running", directory: os.tmpdir() } : null,
  );
  mocks.activeRunId.mockReturnValue(RUN);
  POST = (await import("@/app/setup-api/browser/route")).POST;
  sessions = await import("@/lib/browser-sessions");
});

afterEach(async () => {
  for (const run of [RUN, OTHER_RUN, THIRD_RUN]) await sessions.closeSessionsForRun(run);
  vi.restoreAllMocks();
});

describe("a run's own browser", () => {
  it("gives two runs two browsers on empty temporary profiles, and one run one", async () => {
    const a1 = await call({ action: "launch", codingRunId: RUN });
    const a2 = await call({ action: "launch", codingRunId: RUN });
    const b = await call({ action: "launch", codingRunId: OTHER_RUN });
    expect([a1.status, a2.status, b.status]).toEqual([200, 200, 200]);
    expect(mocks.launchPersistentContext).toHaveBeenCalledTimes(2);
    const [first, second] = mocks.launched;
    expect(first.profileDir).not.toBe(second.profileDir);
    expect(first.profileDir.startsWith(os.tmpdir())).toBe(true);
    expect(fs.readdirSync(first.profileDir)).toEqual([]);
    // The first page of a browser is the run's first tab; the second launch opens one more.
    expect(first.newPage).toHaveBeenCalledTimes(1);
    expect(mocks.connectOverCDP).not.toHaveBeenCalled();
    expect(a1.body.browser).toBe("desktop");
  });

  it("starts one browser when two first launches of a run race", async () => {
    let release!: () => void;
    mocks.gate = new Promise<void>((resolve) => { release = resolve; });
    const both = Promise.all([call({ action: "launch", codingRunId: RUN }), call({ action: "launch", codingRunId: RUN })]);
    await vi.waitFor(() => expect(mocks.launchPersistentContext).toHaveBeenCalled());
    release();
    const results = await both;
    expect(results.map((r) => r.status)).toEqual([200, 200]);
    expect(mocks.launchPersistentContext).toHaveBeenCalledTimes(1);
  });

  it("keeps a launch without codingRunId on the shared browser, also while a run is live", async () => {
    const res = await call({ action: "launch" });
    expect(res.status).toBe(200);
    expect(mocks.launchPersistentContext).not.toHaveBeenCalled();
    expect(mocks.connectOverCDP).toHaveBeenCalledTimes(1);
  });

  it("closes the browser and removes its profile when the run settles", async () => {
    await call({ action: "launch", codingRunId: RUN });
    const [ctx] = mocks.launched;
    expect(fs.existsSync(ctx.profileDir)).toBe(true);
    await sessions.closeSessionsForRun(RUN);
    expect(ctx.close).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(ctx.profileDir)).toBe(false);
  });

  it("closes a browser that was still starting when the run settled", async () => {
    let release!: () => void;
    mocks.gate = new Promise<void>((resolve) => { release = resolve; });
    const launching = call({ action: "launch", codingRunId: RUN });
    await vi.waitFor(() => expect(mocks.launchPersistentContext).toHaveBeenCalled());
    await sessions.closeSessionsForRun(RUN);
    release();
    const res = await launching;
    expect(res.status).toBe(400);
    expect(mocks.launched[0].close).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(mocks.launched[0].profileDir)).toBe(false);
  });

  it.each([["its own", 32], ["the shared", 4]])("closes the page of a run that settled while it was loading in %s browser", async (_name, gib) => {
    vi.mocked(os.totalmem).mockReturnValue(gib * GIB);
    let loaded!: () => void;
    const goto = () => new Promise<undefined>((resolve) => { loaded = () => resolve(undefined); });
    mocks.sharedPage.goto.mockImplementationOnce(goto);
    mocks.launchPersistentContext.mockImplementationOnce(async (profileDir: string, options: Record<string, unknown>) => {
      const context = Object.assign(mocks.makeContext(profileDir), { options });
      context.pages()[0].goto.mockImplementationOnce(goto);
      mocks.launched.push(context);
      return context;
    });
    const launching = call({ action: "launch", codingRunId: RUN, url: "http://127.0.0.1:4173/" });
    await vi.waitFor(() => expect(loaded).toBeDefined());
    mocks.getRun.mockImplementation((id: string) => ({ id, status: "completed", directory: os.tmpdir() }));
    loaded();
    expect((await launching).status).toBe(400);
    if (gib === 32) expect(mocks.launched[0].close).toHaveBeenCalledTimes(1);
    else expect(mocks.sharedPage.close).toHaveBeenCalledTimes(1);
  });

  it("does not fall back to the shared browser for a run that ended while its own failed to start", async () => {
    let release!: () => void;
    mocks.gate = new Promise<void>((resolve) => { release = resolve; });
    mocks.failLaunch = true;
    const launching = call({ action: "launch", codingRunId: RUN });
    await vi.waitFor(() => expect(mocks.launchPersistentContext).toHaveBeenCalled());
    await sessions.closeSessionsForRun(RUN);
    release();
    expect((await launching).status).toBe(400);
    expect(mocks.connectOverCDP).not.toHaveBeenCalled();
  });

  it("closes a browser whose only page was a blocked address", async () => {
    const res = await call({ action: "launch", codingRunId: RUN, url: "http://169.254.169.254/" });
    expect(res.status).toBe(400);
    const [ctx] = mocks.launched;
    expect(ctx.close).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(fs.existsSync(ctx.profileDir)).toBe(false));
  });

  it("closes a browser whose only launch failed after it was up", async () => {
    mocks.launchPersistentContext.mockImplementationOnce(async (profileDir: string, options: Record<string, unknown>) => {
      const context = Object.assign(mocks.makeContext(profileDir), { options });
      context.pages()[0].route.mockRejectedValue(new Error("page crashed"));
      mocks.launched.push(context);
      return context;
    });
    const res = await call({ action: "launch", codingRunId: RUN });
    expect(res.status).toBe(500);
    expect(mocks.launched[0].close).toHaveBeenCalledTimes(1);
  });

  it("drops a browser that cannot open a page, and the next launch starts a new one", async () => {
    mocks.launchPersistentContext.mockImplementationOnce(async (profileDir: string, options: Record<string, unknown>) => {
      const context = Object.assign(mocks.makeContext(profileDir), { options });
      await context.pages()[0].close();
      context.newPage.mockRejectedValue(new Error("browser has been closed"));
      mocks.launched.push(context);
      return context;
    });
    expect((await call({ action: "launch", codingRunId: RUN })).status).toBe(500);
    expect(mocks.launched[0].close).toHaveBeenCalledTimes(1);
    expect((await call({ action: "launch", codingRunId: RUN })).status).toBe(200);
    expect(mocks.launchPersistentContext).toHaveBeenCalledTimes(2);
  });

  it.each(["opening its page", "setting its page up"])("says the run is not active when it settled while %s", async (step) => {
    await call({ action: "launch", codingRunId: RUN });
    const [ctx] = mocks.launched;
    let fail!: () => void;
    const pending = () => new Promise<never>((_resolve, reject) => { fail = () => reject(new Error("browser has been closed")); });
    if (step === "opening its page") ctx.newPage.mockImplementationOnce(pending);
    else {
      const page = mocks.makePage();
      page.route.mockImplementationOnce(pending);
      ctx.newPage.mockResolvedValueOnce(page);
    }
    const launching = call({ action: "launch", codingRunId: RUN });
    await vi.waitFor(() => expect(fail).toBeDefined());
    mocks.getRun.mockImplementation((id: string) => ({ id, status: "completed", directory: os.tmpdir() }));
    await sessions.closeSessionsForRun(RUN);
    fail();
    expect(await launching).toEqual({ status: 400, body: { error: "Coding run is not active" } });
  });

  it("lets no caller that names no run drive or close a page in a run's own browser", async () => {
    const { body } = await call({ action: "launch", codingRunId: RUN });
    const [ctx] = mocks.launched;
    for (const action of ["screenshot", "close"]) {
      expect((await call({ action, sessionId: body.sessionId })).status).toBe(403);
    }
    expect(ctx.close).not.toHaveBeenCalled();
    expect((await call({ action: "screenshot", sessionId: body.sessionId, codingRunId: RUN })).status).toBe(200);
  });

  it("starts a new browser after its window was closed by hand", async () => {
    await call({ action: "launch", codingRunId: RUN });
    const [ctx] = mocks.launched;
    ctx.on.mock.calls.find(([event]) => event === "close")![1]();
    await vi.waitFor(() => expect(fs.existsSync(ctx.profileDir)).toBe(false));
    expect((await call({ action: "launch", codingRunId: RUN })).status).toBe(200);
    expect(mocks.launchPersistentContext).toHaveBeenCalledTimes(2);
  });

  it("closes the browser with the run's last session although a site's own tab is still open", async () => {
    const res = await call({ action: "launch", codingRunId: RUN });
    const [ctx] = mocks.launched;
    await ctx.newPage(); // a target="_blank" link: a page no session knows
    await call({ action: "close", sessionId: res.body.sessionId, codingRunId: RUN });
    expect(ctx.pages()).toHaveLength(1);
    expect(ctx.close).toHaveBeenCalledTimes(1);
  });

  it("closes the browser when the run's last page is closed by hand, although a site's own tab is still open", async () => {
    await call({ action: "launch", codingRunId: RUN });
    const [ctx] = mocks.launched;
    const [runPage] = ctx.pages();
    await ctx.newPage(); // a target="_blank" link: a page no session knows
    await runPage.close(); // no route action
    await vi.waitFor(() => expect(ctx.close).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(fs.existsSync(ctx.profileDir)).toBe(false));
  });

  it("leaves a resumed run's new browser alone while the old one is still closing", async () => {
    await call({ action: "launch", codingRunId: RUN });
    const [old] = mocks.launched;
    let pageClosed!: () => void;
    old.pages()[0].close.mockImplementation(() => new Promise<undefined>((resolve) => { pageClosed = () => resolve(undefined); }));
    const settling = sessions.closeSessionsForRun(RUN);
    expect((await call({ action: "launch", codingRunId: RUN })).status).toBe(200);
    pageClosed();
    await settling;
    expect(old.close).toHaveBeenCalledTimes(1);
    expect(mocks.launched).toHaveLength(2);
    expect(mocks.launched[1].close).not.toHaveBeenCalled();
  });

  it("starts a new browser for a resumed run while its ended launch is still starting", async () => {
    let release!: () => void;
    mocks.gate = new Promise<void>((resolve) => { release = resolve; });
    const ended = call({ action: "launch", codingRunId: RUN });
    await vi.waitFor(() => expect(mocks.launchPersistentContext).toHaveBeenCalledTimes(1));
    await sessions.closeSessionsForRun(RUN);
    const resumed = call({ action: "launch", codingRunId: RUN });
    await vi.waitFor(() => expect(mocks.launchPersistentContext).toHaveBeenCalledTimes(2));
    release();
    expect((await ended).status).toBe(400);
    expect((await resumed).status).toBe(200);
    expect(mocks.launched.map((ctx) => ctx.close.mock.calls.length)).toEqual([1, 0]);
  });

  it("leaves a resumed run's new browser alone while an ended launch closes its page", async () => {
    let loaded!: () => void;
    let pageClosed!: () => void;
    mocks.launchPersistentContext.mockImplementationOnce(async (profileDir: string, options: Record<string, unknown>) => {
      const context = Object.assign(mocks.makeContext(profileDir), { options });
      const [page] = context.pages();
      page.goto.mockImplementationOnce(() => new Promise<undefined>((resolve) => { loaded = () => resolve(undefined); }));
      page.close.mockImplementation(() => new Promise<undefined>((resolve) => { pageClosed = () => resolve(undefined); }));
      mocks.launched.push(context);
      return context;
    });
    const ended = call({ action: "launch", codingRunId: RUN, url: "http://127.0.0.1:4173/" });
    await vi.waitFor(() => expect(loaded).toBeDefined());
    mocks.getRun.mockReturnValueOnce({ id: RUN, status: "paused", directory: os.tmpdir() });
    loaded();
    await vi.waitFor(() => expect(pageClosed).toBeDefined());
    // The runner's own close for the pause, then the run is resumed.
    await sessions.closeSessionsForRun(RUN);
    expect((await call({ action: "launch", codingRunId: RUN })).status).toBe(200);
    pageClosed();
    expect((await ended).status).toBe(400);
    expect(mocks.launched.map((ctx) => ctx.close.mock.calls.length)).toEqual([1, 0]);
  });

  it("counts a browser that is still closing towards the cap", async () => {
    vi.mocked(os.totalmem).mockReturnValue(7.4 * GIB);
    await call({ action: "launch", codingRunId: RUN });
    let closed!: () => void;
    mocks.launched[0].close.mockImplementation(() => new Promise<undefined>((resolve) => { closed = () => resolve(undefined); }));
    const settling = sessions.closeSessionsForRun(RUN);
    expect((await call({ action: "launch", codingRunId: OTHER_RUN })).status).toBe(200);
    expect(mocks.launchPersistentContext).toHaveBeenCalledTimes(1);
    expect(mocks.connectOverCDP).toHaveBeenCalledTimes(1);
    closed();
    await settling;
    await call({ action: "launch", codingRunId: OTHER_RUN });
    expect(mocks.launchPersistentContext).toHaveBeenCalledTimes(2);
  });

  it("counts an ended launch that is still starting towards the cap", async () => {
    vi.mocked(os.totalmem).mockReturnValue(7.4 * GIB);
    let release!: () => void;
    mocks.gate = new Promise<void>((resolve) => { release = resolve; });
    const ended = call({ action: "launch", codingRunId: RUN });
    await vi.waitFor(() => expect(mocks.launchPersistentContext).toHaveBeenCalledTimes(1));
    await sessions.closeSessionsForRun(RUN);
    expect((await call({ action: "launch", codingRunId: RUN })).status).toBe(200);
    expect(mocks.launchPersistentContext).toHaveBeenCalledTimes(1);
    expect(mocks.connectOverCDP).toHaveBeenCalledTimes(1);
    release();
    expect((await ended).status).toBe(400);
    await call({ action: "launch", codingRunId: RUN });
    expect(mocks.launchPersistentContext).toHaveBeenCalledTimes(2);
  });

  it("opens no new page on the screen once the owner switched it off", async () => {
    await call({ action: "launch", codingRunId: RUN });
    const [ctx] = mocks.launched;
    mocks.realBrowser = false;
    const res = await call({ action: "launch", codingRunId: RUN });
    expect(res.status).toBe(200);
    expect(res.body.browser).toBe("headless");
    expect(ctx.pages()).toHaveLength(1);
    expect(mocks.ownBrowserLaunch).toHaveBeenCalledTimes(1);
    expect(mocks.connectOverCDP).not.toHaveBeenCalled();
  });

  it("asks for the browser's sandbox except where the box cannot run it", async () => {
    await call({ action: "launch", codingRunId: RUN });
    expect(mocks.launched[0].options).toMatchObject({ chromiumSandbox: true, args: [] });
    mocks.sandboxArgs = ["--no-sandbox"];
    await call({ action: "launch", codingRunId: OTHER_RUN });
    expect(mocks.launched[1].options).toMatchObject({ chromiumSandbox: false, args: ["--no-sandbox"] });
  });

  it("closes the browser when its last session idles out", async () => {
    await call({ action: "launch", codingRunId: RUN });
    sessions.sweepIdle(Date.now() + sessions.SESSION_TIMEOUT_MS + 1000);
    await vi.waitFor(() => expect(mocks.launched[0].close).toHaveBeenCalledTimes(1));
  });

  it("closes the browser with the run's last session, not before", async () => {
    const one = await call({ action: "launch", codingRunId: RUN });
    const two = await call({ action: "launch", codingRunId: RUN });
    const [ctx] = mocks.launched;
    await call({ action: "close", sessionId: one.body.sessionId, codingRunId: RUN });
    expect(ctx.close).not.toHaveBeenCalled();
    await call({ action: "close", sessionId: two.body.sessionId, codingRunId: RUN });
    expect(ctx.close).toHaveBeenCalledTimes(1);
  });

  it("falls back to the shared browser over the memory cap, and still works", async () => {
    vi.mocked(os.totalmem).mockReturnValue(7.4 * GIB);
    expect(sessions.runBrowserCap(7.4 * GIB)).toBe(1);
    expect(sessions.runBrowserCap(32 * GIB)).toBe(6);
    const first = await call({ action: "launch", codingRunId: RUN });
    const second = await call({ action: "launch", codingRunId: OTHER_RUN });
    expect([first.status, second.status]).toEqual([200, 200]);
    expect(mocks.launchPersistentContext).toHaveBeenCalledTimes(1);
    expect(mocks.connectOverCDP).toHaveBeenCalledTimes(1);
    // The second run's page drives fine: its own session, 403 for the other run.
    const shot = await call({ action: "screenshot", sessionId: second.body.sessionId, codingRunId: OTHER_RUN });
    expect(shot.status).toBe(200);
    const foreign = await call({ action: "screenshot", sessionId: second.body.sessionId, codingRunId: RUN });
    expect(foreign.status).toBe(403);
  });

  it("falls back to the shared browser when its own cannot start", async () => {
    mocks.failLaunch = true;
    const res = await call({ action: "launch", codingRunId: RUN });
    expect(res.status).toBe(200);
    expect(mocks.connectOverCDP).toHaveBeenCalledTimes(1);
  });

  it("is a visible window on the box's screen when the switch is on, headless when off", async () => {
    await call({ action: "launch", codingRunId: RUN });
    expect(mocks.launched[0].options).toMatchObject({ headless: false, executablePath: "/fake/full-chromium" });
    expect((mocks.launched[0].options.env as Record<string, string>).DISPLAY).toMatch(/^:\d+$/);

    mocks.realBrowser = false;
    const off = await call({ action: "launch", codingRunId: OTHER_RUN });
    expect(mocks.launched[1].options).toMatchObject({ headless: true, executablePath: "/fake/headless-shell" });
    expect(off.body.browser).toBe("headless");
  });
});
