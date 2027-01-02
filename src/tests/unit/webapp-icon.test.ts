import sharp from "sharp";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { ICON_COLOR_SETS } from "@/lib/icon-colors";

/**
 * An icon for a web app that was created without one (src/lib/webapp-icon.ts).
 *
 * What these pin is the set of promises the module makes to the code that
 * fires it and forgets it: it never rejects, it never overwrites, it writes
 * nothing but a PNG where the icon route serves `image/png`, it leaves no copy
 * behind in the chat media tree, it spends no generation on an unlinked box or
 * an id the icon route would refuse, it pays for one picture per app and draws
 * one at a time, it leaves an uninstalled app uninstalled — and `deployWebapp`
 * answers before any of it has happened.
 *
 * The proxy and the credential are mocked at the module boundary; the file
 * system is real, under a per-test CLAWBOX_ROOT, because the atomic write and
 * the no-clobber link are the thing under test.
 */

const mocks = vi.hoisted(() => ({
  generate: vi.fn(),
  hasToken: vi.fn(),
  kvGet: vi.fn(),
  kvSet: vi.fn(),
  register: vi.fn(),
}));

vi.mock("@/lib/harness/clawai-images", () => ({ generateClawaiImage: mocks.generate }));
vi.mock("@/lib/harness/credentials", () => ({ hasClawaiToken: mocks.hasToken }));
vi.mock("@/lib/kv-store", () => ({ kvGet: mocks.kvGet, kvSet: mocks.kvSet }));
// deployWebapp's durable registration is config-store IO covered elsewhere.
vi.mock("@/lib/webapp-registry", () => ({ registerWebappInPreferences: mocks.register }));

/**
 * A real PNG, drawn by sharp — the module sniffs the magic bytes AND resizes
 * through libvips, which rejects a hand-typed header-only "PNG" as
 * "unsupported image format" and would leave the original bytes in place.
 */
const PNG: Buffer = await sharp({ create: { width: 4, height: 4, channels: 3, background: "#f97316" } }).png().toBuffer();
/** JPEG magic followed by nothing in particular. */
const JPEG = Buffer.from("ffd8ffe000104a46494600", "hex");

let tmpRoot: string;
let originalRoot: string | undefined;
let warn: ReturnType<typeof vi.spyOn>;

type IconModule = typeof import("@/lib/webapp-icon");
let mod: IconModule;

function iconPath(appId: string): string {
  return path.join(tmpRoot, "data", "icons", `${appId}.png`);
}

function webappDir(appId: string): string {
  return path.join(tmpRoot, "data", "webapps", appId);
}

/** What `deployWebapp` leaves on disk: the module checks for this meta.json. */
function installApp(appId: string): void {
  fs.mkdirSync(webappDir(appId), { recursive: true });
  fs.writeFileSync(path.join(webappDir(appId), "meta.json"), JSON.stringify({ name: appId, color: "#f97316", icon: "" }));
}

/** What the uninstall route does: the directory, the icon, the registration. */
function uninstallApp(appId: string): void {
  fs.rmSync(webappDir(appId), { recursive: true, force: true });
  fs.rmSync(iconPath(appId), { force: true });
}

/** Stand in for the proxy: drop `bytes` into a "media tree" file and hand back its path. */
function generationOf(bytes: Buffer) {
  const dir = path.join(tmpRoot, "data", "chat-media", "chat-generated");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${Math.random().toString(36).slice(2)}.png`);
  fs.writeFileSync(file, bytes);
  return { path: file, media: `/setup-api/chat/media?path=${encodeURIComponent(file)}` };
}

/** What was pushed to open desktops; the store also holds the colours. */
const desktopNotices = () => mocks.kvSet.mock.calls.filter(([key]) => key === "ui:pending-actions") as [string, string][];

/** A generation that finishes when the test says so. */
function deferredGeneration() {
  let finish!: (value: { path: string; media: string }) => void;
  let fail!: (err: unknown) => void;
  const promise = new Promise<{ path: string; media: string }>((resolve, reject) => {
    finish = resolve;
    fail = reject;
  });
  return { promise, finish, fail };
}

/** The error shape `generateClawaiImage` throws: a status and a sentence. */
function proxyError(status: number, message: string): Error & { status: number } {
  return Object.assign(new Error(message), { status });
}

beforeEach(async () => {
  vi.resetModules();
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "webapp-icon-"));
  originalRoot = process.env.CLAWBOX_ROOT;
  process.env.CLAWBOX_ROOT = tmpRoot;
  mocks.hasToken.mockResolvedValue(true);
  const kv: Record<string, string> = {};
  mocks.kvGet.mockImplementation((key: string) => kv[key] ?? null);
  mocks.kvSet.mockImplementation((key: string, value: string) => { kv[key] = value; });
  // The registry is where the icon is drawn now — for EVERY app that reaches
  // the desktop, not only the ones built from HTML on this box. The stub keeps
  // the preference write out of this suite while behaving like the real one, so
  // `deployWebapp` is still covered end to end: deploy -> register -> picture.
  mocks.register.mockImplementation(async (
    appId: string,
    name: string,
    opts: { color?: string; iconUrl?: string; description?: string } = {},
  ) => {
    if (opts.iconUrl) return;
    void mod.ensureWebappIcon(appId, {
      name,
      color: opts.color,
      description: opts.description,
    }).catch(() => {});
  });
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  mod = await import("@/lib/webapp-icon");

  installApp("todo-list");
});

afterEach(() => {
  vi.useRealTimers();
  if (originalRoot === undefined) delete process.env.CLAWBOX_ROOT;
  else process.env.CLAWBOX_ROOT = originalRoot;
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe("ensureWebappIcon", () => {
  it("generates: writes the PNG to data/icons/<id>.png, removes the media copy, nudges the desktop", async () => {
    const generated = generationOf(PNG);
    mocks.generate.mockResolvedValue(generated);

    await expect(
      mod.ensureWebappIcon("todo-list", { name: "Todo List", color: "#2563eb", description: "A to-do list" }),
    ).resolves.toBe("generated");

    const written = fs.readFileSync(iconPath("todo-list"));
    // Not the proxy's 1024² picture: brought down to icon size (the IHDR
    // width and height live at bytes 16–24 of a PNG).
    expect(written.subarray(0, 8).equals(PNG.subarray(0, 8))).toBe(true);
    expect(written.readUInt32BE(16)).toBe(256);
    expect(written.readUInt32BE(20)).toBe(256);
    // Public asset: readable by the web server whatever the umask was.
    expect(fs.statSync(iconPath("todo-list")).mode & 0o777).toBe(0o644);
    // Not a chat picture — it must not linger in the transcript's tree.
    expect(fs.existsSync(generated.path)).toBe(false);
    // No temp file left behind.
    expect(fs.readdirSync(path.dirname(iconPath("todo-list")))).toEqual(["todo-list.png"]);

    // The desktop is told through the same action the MCP tool pushes, with a
    // NEW iconUrl so the icon component's props actually change — appended to
    // the owner-notice ring, so every open desktop gets it.
    expect(desktopNotices()).toHaveLength(1);
    const [, value] = desktopNotices()[0];
    const ring = JSON.parse(value) as Record<string, unknown>[];
    expect(ring).toHaveLength(1);
    const action = ring[0];
    expect(action).toMatchObject({
      type: "register_webapp",
      appId: "todo-list",
      name: "Todo List",
      color: "#2563eb",
      url: "/setup-api/webapps?app=todo-list",
    });
    expect(action.iconUrl).toMatch(/^\/setup-api\/apps\/icon\/todo-list\?v=\d+$/);
    expect(typeof action.ts).toBe("number");
    expect(warn).not.toHaveBeenCalled();
  });

  // A Store server app with no listing picture gets one drawn after install.
  // The nudge used to send the stub page's address, the open window followed
  // it into a sandboxed frame whose scripted hop to /apps/<id>/ carries no
  // cookie, and the signed-in owner met the box's login screen inside the app.
  it("keeps a server app's window on its proxied address when its icon arrives", async () => {
    fs.writeFileSync(path.join(webappDir("todo-list"), "meta.json"), JSON.stringify({ name: "Todo", port: 4240, directory: "/x" }));
    mocks.generate.mockResolvedValue(generationOf(PNG));

    await expect(mod.ensureWebappIcon("todo-list", { name: "Todo List" })).resolves.toBe("generated");

    const ring = JSON.parse((desktopNotices()[0])[1]) as Record<string, unknown>[];
    expect(ring[0]).toMatchObject({ type: "register_webapp", appId: "todo-list", url: "/apps/todo-list/" });
  });

  it("asks for a desktop icon, not a picture", async () => {
    mocks.generate.mockResolvedValue(generationOf(PNG));
    await mod.ensureWebappIcon("todo-list", { name: "Todo List", color: "#2563eb", description: "A to-do list" });
    const prompt = mocks.generate.mock.calls[0][0] as string;
    expect(prompt).toContain('"Todo List"');
    expect(prompt).toContain("A to-do list");
    expect(prompt).toContain("#2563eb");
    expect(prompt).toContain("1024x1024");
    expect(prompt).toMatch(/no text/i);
  });

  it("keeps an icon that already exists and spends no generation on it", async () => {
    fs.mkdirSync(path.dirname(iconPath("todo-list")), { recursive: true });
    fs.writeFileSync(iconPath("todo-list"), Buffer.from("the store's icon"));

    await expect(mod.ensureWebappIcon("todo-list", { name: "Todo List" })).resolves.toBe("kept");

    expect(fs.readFileSync(iconPath("todo-list"), "utf8")).toBe("the store's icon");
    expect(mocks.generate).not.toHaveBeenCalled();
    expect(desktopNotices()).toEqual([]);
  });

  it("never overwrites an icon that appeared while the picture was being drawn", async () => {
    // The icon route caches the store's copy on a fire-and-forget write; that
    // can land between this module's existence check and its own write.
    mocks.generate.mockImplementation(async () => {
      fs.mkdirSync(path.dirname(iconPath("todo-list")), { recursive: true });
      fs.writeFileSync(iconPath("todo-list"), Buffer.from("the store's icon"));
      return generationOf(PNG);
    });

    await expect(mod.ensureWebappIcon("todo-list", { name: "Todo List" })).resolves.toBe("kept");

    expect(fs.readFileSync(iconPath("todo-list"), "utf8")).toBe("the store's icon");
    expect(fs.readdirSync(path.dirname(iconPath("todo-list")))).toEqual(["todo-list.png"]);
    expect(desktopNotices()).toEqual([]);
  });

  it("skips silently on a box with no ClawBox AI token", async () => {
    mocks.hasToken.mockResolvedValue(false);

    await expect(mod.ensureWebappIcon("todo-list", { name: "Todo List" })).resolves.toBe("skipped");

    expect(mocks.generate).not.toHaveBeenCalled();
    expect(fs.existsSync(iconPath("todo-list"))).toBe(false);
    expect(warn).not.toHaveBeenCalled();
  });

  it("skips when the picture is not a PNG, writing nothing", async () => {
    // The icon route serves `image/png` unconditionally; a JPEG under that
    // Content-Type is a broken image on every desktop.
    const generated = generationOf(JPEG);
    mocks.generate.mockResolvedValue(generated);

    await expect(mod.ensureWebappIcon("todo-list", { name: "Todo List" })).resolves.toBe("skipped");

    expect(fs.existsSync(iconPath("todo-list"))).toBe(false);
    expect(fs.existsSync(path.dirname(iconPath("todo-list")))).toBe(false);
    expect(fs.existsSync(generated.path)).toBe(false);
    expect(desktopNotices()).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("skips when generation throws, and never rejects", async () => {
    mocks.generate.mockRejectedValue(new Error("You have used up today's ClawBox AI pictures."));

    await expect(
      mod.ensureWebappIcon("todo-list", { name: "Secret Project Name", description: "secret description" }),
    ).resolves.toBe("skipped");

    expect(fs.existsSync(iconPath("todo-list"))).toBe(false);
    expect(desktopNotices()).toEqual([]);
    // One line, with the app id and the reason and NOT the prompt.
    expect(warn).toHaveBeenCalledTimes(1);
    const line = warn.mock.calls[0].join(" ");
    expect(line).toContain("todo-list");
    expect(line).toContain("used up today's ClawBox AI pictures");
    expect(line).not.toContain("Secret Project Name");
    expect(line).not.toContain("secret description");
  });

  it("skips when the written picture cannot be read", async () => {
    mocks.generate.mockResolvedValue({ path: path.join(tmpRoot, "nowhere.png"), media: "" });

    await expect(mod.ensureWebappIcon("todo-list", { name: "Todo List" })).resolves.toBe("skipped");

    expect(fs.existsSync(iconPath("todo-list"))).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("refuses an id the icon route would refuse, before touching the credential or the disk", async () => {
    for (const bad of ["../etc", "../x", "..", "a/b", "", "x".repeat(65), "todo list", "todo.png", "tödo", "a\u0000b"]) {
      await expect(mod.ensureWebappIcon(bad, { name: "Bad" })).resolves.toBe("skipped");
    }
    expect(mocks.hasToken).not.toHaveBeenCalled();
    expect(mocks.generate).not.toHaveBeenCalled();
    expect(desktopNotices()).toEqual([]);
    expect(fs.existsSync(path.join(tmpRoot, "data", "icons"))).toBe(false);
    // Nothing was created anywhere: data/ still holds only the deployed app.
    expect(fs.readdirSync(path.join(tmpRoot, "data"))).toEqual(["webapps"]);
    expect(fs.readdirSync(path.join(tmpRoot, "data", "webapps"))).toEqual(["todo-list"]);
    expect(fs.existsSync(path.join(tmpRoot, "x"))).toBe(false);
  });

  it("pays for one picture when the same app is asked for twice while it is being drawn", async () => {
    // `code_project_build` fires this on every rebuild of an app that has no
    // icon yet; two builds inside the 5–15 s window must not cost two pictures.
    const generation = deferredGeneration();
    mocks.generate.mockReturnValue(generation.promise);

    const first = mod.ensureWebappIcon("todo-list", { name: "Todo List" });
    const second = mod.ensureWebappIcon("todo-list", { name: "Todo List" });
    await vi.waitFor(() => expect(mocks.generate).toHaveBeenCalledTimes(1));

    generation.finish(generationOf(PNG));
    await expect(first).resolves.toBe("generated");
    await expect(second).resolves.toBe("generated");
    expect(mocks.generate).toHaveBeenCalledTimes(1);
    expect(desktopNotices()).toHaveLength(1);
    // A call AFTER the picture landed is a plain stat, not another picture.
    await expect(mod.ensureWebappIcon("todo-list", { name: "Todo List" })).resolves.toBe("kept");
    expect(mocks.generate).toHaveBeenCalledTimes(1);
  });

  it("draws one picture at a time: a second app waits for the first", async () => {
    // A loop creating N apps must open one upstream request, not N, each
    // holding a 120 s timeout and a multi-megabyte buffer on the Jetson.
    installApp("notes");
    const first = deferredGeneration();
    const second = deferredGeneration();
    mocks.generate.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);

    const a = mod.ensureWebappIcon("todo-list", { name: "Todo List" });
    // Async file checks can complete in either order. Establish the first
    // generation before checking that another app waits for its slot.
    await vi.waitFor(() => expect(mocks.generate).toHaveBeenCalledTimes(1));
    const b = mod.ensureWebappIcon("notes", { name: "Notes" });
    // Give the second every chance to have jumped the queue.
    await new Promise((r) => setTimeout(r, 20));
    expect(mocks.generate).toHaveBeenCalledTimes(1);
    expect(mocks.generate.mock.calls[0][0]).toContain('"Todo List"');

    first.finish(generationOf(PNG));
    await expect(a).resolves.toBe("generated");
    await vi.waitFor(() => expect(mocks.generate).toHaveBeenCalledTimes(2));
    expect(mocks.generate.mock.calls[1][0]).toContain('"Notes"');

    second.finish(generationOf(PNG));
    await expect(b).resolves.toBe("generated");
    expect(fs.existsSync(iconPath("todo-list"))).toBe(true);
    expect(fs.existsSync(iconPath("notes"))).toBe(true);
  });

  it("turns away a caller that says it will not queue, and admits it once the queue drains", async () => {
    // The icon pipeline is fire-and-forget and waits happily. A REQUEST thread
    // cannot: the media image route enters this same slot, and a queue that
    // only drains at 120 s an entry would hold connections and pending
    // promises on the box long after the run stopped waiting for them.
    const held = deferredGeneration();
    const holding = mod.withGenerationSlot(() => held.promise);
    expect(mod.admittedGenerations()).toBe(1);
    // One running plus one waiting is the most this caller allows, so the
    // second waits and the third is refused outright.
    const waiting = mod.withGenerationSlot(async () => "waited", { maxWaiting: 1 });
    await expect(mod.withGenerationSlot(async () => "third", { maxWaiting: 1 }))
      .rejects.toBeInstanceOf(mod.GenerationSlotBusy);

    held.finish(generationOf(PNG));
    await holding;
    await expect(waiting).resolves.toBe("waited");
    // Drained: the slot is free again, and nothing leaked from the refusal.
    await vi.waitFor(() => expect(mod.admittedGenerations()).toBe(0));
    await expect(mod.withGenerationSlot(async () => "after", { maxWaiting: 1 })).resolves.toBe("after");
  });

  it("serves a run's picture before the icon jobs waiting, and does not count them against it", async () => {
    // TASK-1355: every run with pictures on queues its project's icon at
    // start, so a run's first picture met a slot already "full" of icon work
    // and was refused in 30 ms. Waiting icons are not ahead of a request.
    const order: string[] = [];
    const held = deferredGeneration();
    const drawing = mod.withGenerationSlot(async () => {
      await held.promise;
      order.push("icon-drawing");
    });
    const icons = ["icon-1", "icon-2", "icon-3"].map((name) =>
      mod.withGenerationSlot(async () => {
        order.push(name);
      }),
    );
    expect(mod.admittedGenerations()).toBe(4);

    // Four admitted, and still not busy for a request allowed two waiting:
    // only the icon already drawing is ahead of it.
    const picture = mod.withGenerationSlot(async () => {
      order.push("picture");
      return "drawn";
    }, { maxWaiting: 2, priority: "request" });
    expect(mod.admittedGenerations()).toBe(5);

    held.finish(generationOf(PNG));
    await expect(picture).resolves.toBe("drawn");
    await Promise.all([drawing, ...icons]);
    // Never in front of the one already drawing — that one is paid for — but
    // in front of every icon that was still waiting, which then run in order.
    expect(order).toEqual(["icon-drawing", "picture", "icon-1", "icon-2", "icon-3"]);
    await vi.waitFor(() => expect(mod.admittedGenerations()).toBe(0));
  });

  it("still bounds requests by the requests ahead of them", async () => {
    const held = deferredGeneration();
    const drawing = mod.withGenerationSlot(() => held.promise);
    void mod.withGenerationSlot(async () => "icon");
    const asRequest = (label: string) =>
      mod.withGenerationSlot(async () => label, { maxWaiting: 2, priority: "request" });

    // The one drawing plus two requests waiting is the most a request stands.
    const first = asRequest("first");
    const second = asRequest("second");
    await expect(asRequest("third")).rejects.toBeInstanceOf(mod.GenerationSlotBusy);

    held.finish(generationOf(PNG));
    await drawing;
    await expect(first).resolves.toBe("first");
    await expect(second).resolves.toBe("second");
    await vi.waitFor(() => expect(mod.admittedGenerations()).toBe(0));
  });

  it("hands the slot on to the next waiter, requests first, when a generation throws", async () => {
    const order: string[] = [];
    const held = deferredGeneration();
    const failing = mod.withGenerationSlot(async () => {
      await held.promise;
      throw new Error("upstream 502");
    });
    const icon = mod.withGenerationSlot(async () => {
      order.push("icon");
    });
    const picture = mod.withGenerationSlot(async () => {
      order.push("picture");
    }, { maxWaiting: 2, priority: "request" });

    held.finish(generationOf(PNG));
    await expect(failing).rejects.toThrow("upstream 502");
    await Promise.all([icon, picture]);
    expect(order).toEqual(["picture", "icon"]);
    await vi.waitFor(() => expect(mod.admittedGenerations()).toBe(0));
  });

  it("releases the slot when a generation fails, so the next app is still drawn", async () => {
    installApp("notes");
    mocks.generate
      .mockRejectedValueOnce(new Error("Generating the picture failed (upstream 502)."))
      .mockResolvedValueOnce(generationOf(PNG));

    const [a, b] = await Promise.all([
      mod.ensureWebappIcon("todo-list", { name: "Todo List" }),
      mod.ensureWebappIcon("notes", { name: "Notes" }),
    ]);
    expect(a).toBe("skipped");
    expect(b).toBe("generated");
    expect(fs.existsSync(iconPath("notes"))).toBe(true);
  });

  it("does not retry an app whose generation failed until the pause is over", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    mocks.generate.mockRejectedValue(new Error("Generating the picture failed (upstream 502)."));

    await expect(mod.ensureWebappIcon("todo-list", { name: "Todo List" })).resolves.toBe("skipped");
    // The rebuild a few seconds later: no second call to the proxy.
    vi.setSystemTime(Date.now() + 30 * 1000);
    await expect(mod.ensureWebappIcon("todo-list", { name: "Todo List" })).resolves.toBe("skipped");
    expect(mocks.generate).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);

    // The pause is per app: a different app is still tried.
    installApp("notes");
    mocks.generate.mockResolvedValueOnce(generationOf(PNG));
    await expect(mod.ensureWebappIcon("notes", { name: "Notes" })).resolves.toBe("generated");

    // And it ends: a rebuild after the pause asks again.
    vi.setSystemTime(Date.now() + 5 * 60 * 1000);
    mocks.generate.mockResolvedValueOnce(generationOf(PNG));
    await expect(mod.ensureWebappIcon("todo-list", { name: "Todo List" })).resolves.toBe("generated");
  });

  it("pauses every app when the proxy refuses the box itself (credential or allowance)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    installApp("notes");
    mocks.generate.mockRejectedValueOnce(
      proxyError(429, "You have used up today's ClawBox AI pictures. The allowance resets at midnight UTC."),
    );

    await expect(mod.ensureWebappIcon("todo-list", { name: "Todo List" })).resolves.toBe("skipped");
    // A different app, a minute later: the allowance has not come back.
    vi.setSystemTime(Date.now() + 60 * 1000);
    await expect(mod.ensureWebappIcon("notes", { name: "Notes" })).resolves.toBe("skipped");
    expect(mocks.generate).toHaveBeenCalledTimes(1);

    // Same for a refused credential.
    vi.setSystemTime(Date.now() + 20 * 60 * 1000);
    mocks.generate.mockRejectedValueOnce(proxyError(503, "ClawBox AI rejected this device's credentials."));
    await expect(mod.ensureWebappIcon("notes", { name: "Notes" })).resolves.toBe("skipped");
    await expect(mod.ensureWebappIcon("todo-list", { name: "Todo List" })).resolves.toBe("skipped");
    expect(mocks.generate).toHaveBeenCalledTimes(2);
  });

  it("leaves an app uninstalled while its picture was being drawn uninstalled", async () => {
    // `app_uninstall` inside the generation window removes the directory, the
    // icon and the desktop entry. Writing the icon anyway would orphan a PNG
    // nothing cleans up, and the nudge would put the app back on the desktop.
    const generated = generationOf(PNG);
    mocks.generate.mockImplementation(async () => {
      uninstallApp("todo-list");
      return generated;
    });

    await expect(mod.ensureWebappIcon("todo-list", { name: "Todo List" })).resolves.toBe("skipped");

    expect(fs.existsSync(iconPath("todo-list"))).toBe(false);
    expect(fs.existsSync(generated.path)).toBe(false);
    expect(desktopNotices()).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  });

  it("spends nothing on an app that is not deployed", async () => {
    await expect(mod.ensureWebappIcon("never-deployed", { name: "Nothing" })).resolves.toBe("skipped");
    expect(mocks.generate).not.toHaveBeenCalled();
    expect(fs.existsSync(iconPath("never-deployed"))).toBe(false);
  });
});

/** A real pause, so file work started by a fake timer is over before something is said not to have happened. */
const realSetTimeout = globalThis.setTimeout;
const settle = () => new Promise<void>((resolve) => { realSetTimeout(resolve, 40); });
const MINUTE = 60 * 1000;

describe("an app that got no icon is tried again by itself", () => {
  const FAULT = new Error("Generating the picture failed (upstream 502).");

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    mocks.generate.mockImplementation(async () => generationOf(PNG));
  });
  afterEach(() => { vi.clearAllTimers(); });

  async function pass(ms: number): Promise<void> {
    await vi.advanceTimersByTimeAsync(ms);
    await settle();
  }

  const waiting = (): { id: string; tries: number }[] => {
    const config = JSON.parse(fs.readFileSync(path.join(tmpRoot, "data", "config.json"), "utf-8"));
    return config.icons_waiting.apps.map(({ id, tries }: { id: string; tries: number }) => ({ id, tries }));
  };

  /** What a boot does: the old server's timers are gone, the module is new, and the boot hook arms it. */
  async function restart(): Promise<void> {
    const now = Date.now();
    vi.clearAllTimers();
    vi.setSystemTime(now); // clearing the timers also set the clock back
    vi.resetModules();
    mod = await import("@/lib/webapp-icon");
    mod.armWaitingIcons();
  }

  const drawn = (appId: string) => vi.waitFor(() => expect(fs.existsSync(iconPath(appId))).toBe(true));

  it("after the pause, and the desktop is told", async () => {
    mocks.generate.mockRejectedValueOnce(FAULT);
    await expect(mod.ensureWebappIcon("todo-list", { name: "Todo List", description: "A to-do list" })).resolves.toBe("skipped");

    await pass(5 * MINUTE - 1000);
    expect(mocks.generate).toHaveBeenCalledTimes(1);

    await pass(1000);
    await drawn("todo-list");
    expect(mocks.generate).toHaveBeenCalledTimes(2);
    expect(mocks.generate.mock.calls[1][0]).toContain("A to-do list");
    await vi.waitFor(() => expect(desktopNotices()).toHaveLength(1));
    expect(waiting()).toEqual([]);
  });

  it("three times in all, also over a restart and when it is built again", async () => {
    mocks.generate.mockRejectedValue(FAULT);
    await mod.ensureWebappIcon("todo-list", { name: "Todo List" });
    await pass(5 * MINUTE);
    await pass(5 * MINUTE);
    expect(mocks.generate).toHaveBeenCalledTimes(3);

    for (let i = 0; i < 6; i += 1) await pass(10 * MINUTE);
    await restart();
    await pass(60 * MINUTE);
    await expect(mod.ensureWebappIcon("todo-list", { name: "Todo List" })).resolves.toBe("skipped");
    expect(mocks.generate).toHaveBeenCalledTimes(3);
  });

  it.each([429, 503])("and nothing is asked for in the pause after a %i, also over a restart", async (status) => {
    for (const id of ["notes", "mail"]) installApp(id);
    mocks.generate.mockRejectedValueOnce(proxyError(status, "not now"));
    // Queued together: the pause begins while the second one waits for the slot.
    await Promise.all(["todo-list", "notes"].map((id) => mod.ensureWebappIcon(id, { name: id })));
    await mod.ensureWebappIcon("mail", { name: "mail" });
    expect(waiting()).toEqual([{ id: "todo-list", tries: 1 }, { id: "notes", tries: 0 }, { id: "mail", tries: 0 }]);

    await pass(7 * MINUTE);
    await restart();
    await pass(8 * MINUTE - 1000);
    expect(mocks.generate).toHaveBeenCalledTimes(1);

    await pass(1000);
    for (const id of ["todo-list", "notes", "mail"]) await drawn(id);
    expect(mocks.generate).toHaveBeenCalledTimes(4);
  });

  it("after a restart, with the tries it has used", async () => {
    mocks.generate.mockRejectedValueOnce(FAULT);
    await mod.ensureWebappIcon("todo-list", { name: "Todo List" });
    expect(waiting()).toEqual([{ id: "todo-list", tries: 1 }]);

    await restart();
    expect(mocks.generate).toHaveBeenCalledTimes(1);
    await pass(5 * MINUTE);
    await drawn("todo-list");
    expect(mocks.generate).toHaveBeenCalledTimes(2);
  });

  it("also when the config store could not be read at the moment of the retry", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.generate.mockRejectedValueOnce(FAULT);
    await mod.ensureWebappIcon("todo-list", { name: "Todo List" });
    const config = path.join(tmpRoot, "data", "config.json");
    const good = fs.readFileSync(config);
    fs.writeFileSync(config, "{");
    await pass(5 * MINUTE);
    expect(mocks.generate).toHaveBeenCalledTimes(1);

    fs.writeFileSync(config, good);
    await pass(5 * MINUTE);
    await drawn("todo-list");
  });

  it("once there is a ClawBox AI token, and the wait for one uses no try", async () => {
    mocks.hasToken.mockResolvedValue(false);
    await expect(mod.ensureWebappIcon("todo-list", { name: "Todo List" })).resolves.toBe("skipped");
    for (let i = 0; i < 6; i += 1) await pass(10 * MINUTE);
    await restart();
    expect(waiting()).toEqual([{ id: "todo-list", tries: 0 }]);
    expect(mocks.generate).not.toHaveBeenCalled();

    mocks.hasToken.mockResolvedValue(true);
    await pass(5 * MINUTE);
    await drawn("todo-list");
    expect(mocks.generate).toHaveBeenCalledTimes(1);
  });

  it("once the local-only AI lock is off, and the lock uses no try", async () => {
    const { set } = await import("@/lib/config-store");
    mocks.generate.mockRejectedValue(proxyError(409, "Local-only AI is on."));
    await set("ai_cloud_lock", true);
    await expect(mod.ensureWebappIcon("todo-list", { name: "Todo List" })).resolves.toBe("skipped");
    for (let i = 0; i < 6; i += 1) await pass(10 * MINUTE);
    expect(waiting()).toEqual([{ id: "todo-list", tries: 0 }]);
    expect(mocks.generate).not.toHaveBeenCalled();

    mocks.generate.mockImplementation(async () => generationOf(PNG));
    await set("ai_cloud_lock", undefined);
    await pass(5 * MINUTE);
    await drawn("todo-list");
    expect(mocks.generate).toHaveBeenCalledTimes(1);
  });

  it("and the three tries are not forgotten when many other apps wait", async () => {
    mocks.generate.mockRejectedValue(FAULT);
    await mod.ensureWebappIcon("todo-list", { name: "Todo List" });
    await pass(5 * MINUTE);
    await pass(5 * MINUTE);
    expect(mocks.generate).toHaveBeenCalledTimes(3);

    mocks.hasToken.mockResolvedValue(false);
    for (let i = 0; i < 205; i += 1) {
      installApp(`app-${i}`);
      await mod.ensureWebappIcon(`app-${i}`, { name: `app-${i}` });
    }
    expect(waiting()).toHaveLength(206);
    expect(waiting()[0]).toEqual({ id: "todo-list", tries: 3 });
    mocks.hasToken.mockResolvedValue(true);
    await mod.ensureWebappIcon("todo-list", { name: "Todo List" });
    expect(mocks.generate).toHaveBeenCalledTimes(3);
  });

  it("but not when the person had one drawn while it waited for its turn", async () => {
    installApp("notes");
    const first = deferredGeneration();
    mocks.generate.mockReturnValueOnce(first.promise);
    const other = mod.ensureWebappIcon("notes", { name: "Notes" });
    const icon = mod.ensureWebappIcon("todo-list", { name: "Todo List" });
    await vi.waitFor(() => expect(mod.admittedGenerations()).toBe(2));
    await (await import("@/lib/custom-icons")).saveCustomIcon("installed-todo-list", PNG);
    first.finish(generationOf(PNG));
    await other;
    await expect(icon).resolves.toBe("skipped");
    expect(mocks.generate).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(iconPath("todo-list"))).toBe(false);
  });

  it("but not when it is uninstalled during the last look at the token", async () => {
    let answer!: (linked: boolean) => void;
    mocks.hasToken.mockResolvedValueOnce(true).mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    const icon = mod.ensureWebappIcon("todo-list", { name: "Todo List" });
    await vi.waitFor(() => expect(mocks.hasToken).toHaveBeenCalledTimes(2));
    uninstallApp("todo-list");
    await mod.forgetWaitingIcon("todo-list");
    answer(true);
    await expect(icon).resolves.toBe("skipped");
    expect(mocks.generate).not.toHaveBeenCalled();
    expect(waiting()).toEqual([]);
  });

  it.each<[string, () => void | Promise<void>, { id: string; tries: number }[]]>([
    ["was uninstalled", () => uninstallApp("todo-list"), []],
    ["has an icon now", () => { fs.mkdirSync(path.dirname(iconPath("todo-list")), { recursive: true }); fs.writeFileSync(iconPath("todo-list"), PNG); }, []],
    ["has one the person had drawn", async () => (await import("@/lib/custom-icons")).saveCustomIcon("installed-todo-list", PNG), [{ id: "todo-list", tries: 0 }]],
    ["brought its own", async () => (await import("@/lib/config-store")).set("pref:installed_meta", { "todo-list": { iconUrl: "https://example.test/i.png" } }), [{ id: "todo-list", tries: 0 }]],
    ["brought one this box serves", async () => (await import("@/lib/config-store")).set("pref:installed_meta", { "todo-list": { iconUrl: "/setup-api/apps/icon/calendar-art" } }), [{ id: "todo-list", tries: 0 }]],
  ])("but not when it %s", async (_, meanwhile, left) => {
    mocks.hasToken.mockResolvedValue(false);
    await mod.ensureWebappIcon("todo-list", { name: "Todo List" });
    await meanwhile();
    mocks.hasToken.mockResolvedValue(true);
    await pass(5 * MINUTE);
    await pass(5 * MINUTE);
    expect(mocks.generate).not.toHaveBeenCalled();
    expect(waiting()).toEqual(left);
  });

  it.each([["calendar-art", 0], ["todo-list?v=1", 1]])("when the saved address is its own, not another app's: %s", async (tail, times) => {
    await (await import("@/lib/config-store")).set("pref:installed_meta", { "todo-list": { iconUrl: `/setup-api/apps/icon/${tail}` } });
    await mod.ensureWebappIcon("todo-list", { name: "Todo List" });
    await pass(5 * MINUTE);
    expect(mocks.generate).toHaveBeenCalledTimes(times);
  });

  it.each<[string, () => Promise<unknown>]>([
    ["the person had one drawn", async () => (await import("@/lib/custom-icons")).saveCustomIcon("installed-todo-list", PNG)],
    ["it brought its own", async () => (await import("@/lib/config-store")).set("pref:installed_meta", { "todo-list": { iconUrl: "https://example.test/i.png" } })],
  ])("and the picture is not used when %s during the drawing", async (_, meanwhile) => {
    const drawing = deferredGeneration();
    mocks.generate.mockReturnValueOnce(drawing.promise);
    const icon = mod.ensureWebappIcon("todo-list", { name: "Todo List" });
    await vi.waitFor(() => expect(mocks.generate).toHaveBeenCalledTimes(1));
    await meanwhile();
    drawing.finish(generationOf(PNG));
    await expect(icon).resolves.toBe("skipped");
    expect(fs.existsSync(iconPath("todo-list"))).toBe(false);
    expect(desktopNotices()).toEqual([]);
  });

  it("but not one uninstalled while its picture failed", async () => {
    mocks.generate.mockImplementation(async () => {
      uninstallApp("todo-list");
      await mod.forgetWaitingIcon("todo-list");
      throw FAULT;
    });
    await mod.ensureWebappIcon("todo-list", { name: "Todo List" });
    expect(waiting()).toEqual([]);
  });

  it("without putting an app the person has hidden back on the desktop", async () => {
    mocks.generate.mockRejectedValueOnce(FAULT);
    await mod.ensureWebappIcon("todo-list", { name: "Todo List" });
    await (await import("@/lib/config-store")).set("pref:hidden_installed", ["todo-list"]);
    await pass(5 * MINUTE);
    await drawn("todo-list");
    await settle();
    expect(desktopNotices()).toEqual([]);
  });

  it("and so is a Coding Agent project, in its own folder when the run's copy is gone", async () => {
    const { ensureProjectIcon } = await import("@/lib/project-icon");
    const [project, copy] = ["site", "site-run"].map((name) => path.join(tmpRoot, name));
    for (const dir of [project, copy]) fs.mkdirSync(dir);
    mocks.generate.mockRejectedValueOnce(FAULT);
    await expect(ensureProjectIcon({ id: "site", directory: copy, projectDirectory: project, name: "site" })).resolves.toMatchObject({ icon: "skipped" });
    fs.rmSync(copy, { recursive: true });

    await restart();
    await pass(5 * MINUTE);
    await drawn("site");
    await vi.waitFor(() => expect(fs.readdirSync(project).sort()).toEqual(["favicon.ico", "favicon.png"]));
    expect(mocks.generate).toHaveBeenCalledTimes(2);
  });
});

/** The background and the glyph each generated prompt asked for, in order. */
const drawnColors = () => mocks.generate.mock.calls.map(([prompt]) => /one solid (#\w{6})/.exec(prompt as string)![1]);
const savedColor = (appId: string) => JSON.parse(fs.readFileSync(path.join(webappDir(appId), "meta.json"), "utf-8")).color as string;

/** Twelve in a row: at least six backgrounds, all Vivid, never the same one twice running. */
function expectVaried(colors: string[]): void {
  expect(colors).toHaveLength(12);
  const vivid: string[] = ICON_COLOR_SETS.vivid.map((c) => c.hex);
  for (const color of colors) expect(vivid).toContain(color);
  expect(new Set(colors).size).toBeGreaterThanOrEqual(6);
  colors.forEach((color, i) => { if (i) expect(color).not.toBe(colors[i - 1]); });
}

describe("the colour of an app nobody named one for", () => {
  const ids = Array.from({ length: 12 }, (_, i) => `app-${i}`);
  beforeEach(() => { mocks.generate.mockImplementation(async () => generationOf(PNG)); });

  it("varies over twelve apps made one after another, and each tile has its picture's colour", async () => {
    const { deployWebapp } = await import("@/lib/code-projects");
    const answered: string[] = [];
    for (const [i, id] of ids.entries()) {
      answered.push(await deployWebapp(id, "<h1>x</h1>", { name: id }));
      await vi.waitFor(() => expect(mocks.generate).toHaveBeenCalledTimes(i + 1));
    }
    expectVaried(drawnColors());
    expect(ids.map(savedColor)).toEqual(drawnColors());
    expect(answered).toEqual(drawnColors());
    await vi.waitFor(() => expect(mod.admittedGenerations()).toBe(0));
  });

  it("varies over twelve apps made at the same moment", async () => {
    const { deployWebapp } = await import("@/lib/code-projects");
    expectVaried(await Promise.all(ids.map((id) => deployWebapp(id, "<h1>x</h1>", { name: id }))));
    await vi.waitFor(() => expect(mocks.generate).toHaveBeenCalledTimes(12), { timeout: 4_000 });
    await vi.waitFor(() => expect(mod.admittedGenerations()).toBe(0));
    for (const [prompt] of mocks.generate.mock.calls as [string][]) {
      const id = /called "([^"]+)"/.exec(prompt)![1];
      expect(prompt).toContain(`one solid ${savedColor(id)} `);
    }
  });

  it("varies over twelve Coding Agent projects, and the app a project becomes has its icon's colour", async () => {
    const { ensureProjectIcon } = await import("@/lib/project-icon");
    for (const id of ids) {
      const directory = path.join(tmpRoot, id);
      fs.mkdirSync(directory);
      await expect(ensureProjectIcon({ id, directory, name: id })).resolves.toMatchObject({ icon: "generated" });
    }
    expectVaried(drawnColors());
    expect(ids.map((id) => mod.iconColorFor(id))).toEqual(drawnColors());
  });

  it("is the one it already has when the app is made again, and a new one after an uninstall", async () => {
    const color = mod.iconColorFor("notes");
    for (let i = 0; i < 10; i += 1) mod.iconColorFor(`other-${i}`);
    expect(mod.iconColorFor("notes")).toBe(color);
    const last = mod.iconColorFor("mail", "#E5E7EB");
    mod.forgetIconColor("mail");
    expect(mod.iconColorFor("mail")).not.toBe(last);
  });

  it("is what an app from before colours were recorded was drawn on", () => {
    // installApp's meta.json; a project whose icon is on disk and has none.
    expect(mod.iconColorFor("todo-list")).toBe("#f97316");
    fs.mkdirSync(path.dirname(iconPath("site")), { recursive: true });
    fs.writeFileSync(iconPath("site"), PNG);
    expect(mod.iconColorFor("site")).toBe("#f97316");
  });
});

describe("a colour somebody named", () => {
  it("is used as it is, for the tile and the picture, and replaces the one the app had", async () => {
    mocks.generate.mockImplementation(async () => generationOf(PNG));
    const { deployWebapp } = await import("@/lib/code-projects");
    mod.iconColorFor("notes");
    await expect(deployWebapp("notes", "<h1>x</h1>", { name: "Notes", color: "#aBc123" })).resolves.toBe("#aBc123");
    await vi.waitFor(() => expect(mocks.generate).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(mod.admittedGenerations()).toBe(0));
    expect(savedColor("notes")).toBe("#aBc123");
    expect(drawnColors()).toEqual(["#aBc123"]);
  });

  it("is not the next one the box picks", () => {
    for (let i = 0; i < 20; i += 1) {
      mod.iconColorFor(`named-${i}`, "#2563eb");
      expect(mod.iconColorFor(`picked-${i}`)).not.toBe("#2563EB");
    }
  });

  it("that is no #rrggbb is no colour", () => {
    expect(ICON_COLOR_SETS.vivid.map((c) => c.hex as string)).toContain(mod.iconColorFor("notes", "red"));
  });
});

describe("buildIconPrompt", () => {
  it("takes any #rrggbb as it was written, and nothing else", () => {
    expect(mod.buildIconPrompt({ name: "X", color: "#00AAff" })).toContain("one solid #00AAff");
    for (const color of ["red", "#fff", undefined]) expect(mod.buildIconPrompt({ name: "X", color })).toContain("one solid #C2410C");
  });

  it("asks for a white glyph on every Vivid colour and a dark one on every Light colour", () => {
    for (const { hex } of ICON_COLOR_SETS.vivid) expect(mod.buildIconPrompt({ name: "X", color: hex })).toContain("The glyph is #FFFFFF,");
    for (const { hex } of ICON_COLOR_SETS.light) expect(mod.buildIconPrompt({ name: "X", color: hex })).toContain("The glyph is #111827,");
  });

  it("asks for a background to the edges with no frame, and bans the generic glyphs unless the owner described one", () => {
    const prompt = mod.buildIconPrompt({ name: "X" });
    expect(prompt).not.toMatch(/rounded|framing/);
    expect(prompt).toContain("edge to edge");
    expect(prompt).toContain("no frame, no inner tile, no white corners");
    expect(prompt).toContain("No generic document, clipboard, magnifying glass or gear");
    for (const ban of ["No text", "no border", "no drop shadow", "no photo"]) expect(prompt).toContain(ban);
    expect(mod.buildIconPrompt({ name: "X", subject: "a gear" })).not.toContain("No generic");
  });

  it("draws three icons in a row in three styles", () => {
    const styles = Array.from({ length: 3 }, () => /drawn as (.*?)\./.exec(mod.buildIconPrompt({ name: "X" }))![1]);
    expect(new Set(styles).size).toBe(3);
  });

  it("keeps the prompt to one bounded paragraph", () => {
    const prompt = mod.buildIconPrompt({
      name: "  Todo\n\nList  ",
      description: "line one\nline two " + "x".repeat(500),
    });
    expect(prompt).toContain('"Todo List"');
    expect(prompt).toContain("line one line two");
    expect(prompt).not.toContain("\n");
    expect(prompt.length).toBeLessThan(1200);
  });

  it("leaves the description out when there is none", () => {
    expect(mod.buildIconPrompt({ name: "Todo", description: "   " })).not.toContain("The app:");
    expect(mod.buildIconPrompt({ name: "Todo" })).not.toContain("The app:");
  });
});

describe("shrinkIcon", () => {
  /** The PNG's colour type from its IHDR: 2 is RGB, 6 is RGBA. */
  const colourType = (png: Buffer) => png.readUInt8(25);

  it("keeps an opaque picture RGB, and gives it an alpha channel when asked (an ICO's PNG must be RGBA)", async () => {
    // PNG above is opaque, as the image model's pictures are.
    expect(colourType(PNG)).toBe(2);
    const plain = await mod.shrinkIcon(PNG, 2);
    expect(colourType(plain)).toBe(2);
    const rgba = await mod.shrinkIcon(PNG, 2, { alpha: true });
    expect(colourType(rgba)).toBe(6);
    expect((await sharp(rgba).metadata()).width).toBe(2);
  });
});

describe("safeAppId", () => {
  it("accepts exactly what the icon route and code-projects accept, and hands back a fresh copy", async () => {
    const { APP_ID_RE } = await import("@/lib/code-projects");
    for (const id of ["a", "todo-list", "Todo_List-2", "x".repeat(64)]) {
      expect(APP_ID_RE.test(id)).toBe(true);
      expect(mod.safeAppId(id)).toBe(id);
    }
    for (const id of ["", "..", "../x", "a/b", "a\\b", "a b", "a.png", "x".repeat(65), "tödo", "a\nb", "a\u0000b", "a\tb", "😀", 42, null, undefined]) {
      expect(typeof id === "string" && APP_ID_RE.test(id)).toBe(false);
      expect(mod.safeAppId(id)).toBeNull();
    }
  });
});

describe("readIconBytes", () => {
  /** A body of `chunks` pieces of `size` bytes, counting how many were pulled. */
  function chunked(chunks: number, size: number) {
    const seen = { pulled: 0, cancelled: false };
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (seen.pulled >= chunks) return controller.close();
        seen.pulled += 1;
        controller.enqueue(new Uint8Array(size));
      },
      cancel() { seen.cancelled = true; },
    });
    return { res: new Response(body), seen };
  }

  it("hands back a body within the cap, byte for byte", async () => {
    const bytes = Buffer.from("89504e470d0a1a0a0000", "hex");
    const read = await mod.readIconBytes(new Response(bytes));
    expect(read && read.equals(bytes)).toBe(true);
    expect(read && mod.isPng(read)).toBe(true);

    // Exactly at the cap is still an icon.
    const { res } = chunked(4, 256);
    expect((await mod.readIconBytes(res, 1024))?.length).toBe(1024);
  });

  it("refuses a declared Content-Length over the cap without reading the body", async () => {
    const { res, seen } = chunked(1, 8);
    const declared = new Response(res.body, { headers: { "Content-Length": "1025" } });
    expect(await mod.readIconBytes(declared, 1024)).toBeNull();
    expect(seen.pulled).toBeLessThanOrEqual(1);
    expect(seen.cancelled).toBe(true);
  });

  it("stops at the cap when nothing was declared, instead of buffering the whole body", async () => {
    const { res, seen } = chunked(1000, 256);
    expect(await mod.readIconBytes(res, 1024)).toBeNull();
    expect(seen.pulled).toBeLessThan(10);
    expect(seen.cancelled).toBe(true);
  });

  it("caps at ICON_MAX_BYTES by default", async () => {
    expect(mod.ICON_MAX_BYTES).toBe(1024 * 1024);
    const { res } = chunked(5, 256 * 1024);
    expect(await mod.readIconBytes(res)).toBeNull();
  });

  it("lets a body that breaks off fail the caller, as arrayBuffer() did", async () => {
    const res = new Response(new ReadableStream({ pull(controller) { controller.error(new Error("socket hang up")); } }));
    await expect(mod.readIconBytes(res)).rejects.toThrow("socket hang up");
  });
});

describe("htmlHint", () => {
  it("prefers the title, then the first h1, then nothing", () => {
    expect(mod.htmlHint("<html><head><title> Pomodoro &amp; Breaks </title></head><body><h1>Other</h1></body></html>"))
      .toBe("Pomodoro & Breaks");
    expect(mod.htmlHint("<body><h1 class=\"x\">Hello <em>world</em></h1></body>")).toBe("Hello world");
    expect(mod.htmlHint("<body><p>no heading</p></body>")).toBe("");
    expect(mod.htmlHint("<title>   </title><h1>Fallback</h1>")).toBe("Fallback");
    expect(mod.htmlHint("<TITLE lang=\"en\">Shouted</TITLE >")).toBe("Shouted");
    // `<titlebar>` is not a title; `<h10>` is not an h1.
    expect(mod.htmlHint("<titlebar>x</titlebar><h10>y</h10><h1>Real</h1>")).toBe("Real");
    expect(mod.htmlHint("")).toBe("");
  });

  it("decodes each entity once: &amp;lt; is the text &lt;, never a tag", () => {
    expect(mod.htmlHint("<title>a &amp;lt;b&amp;gt; c</title>")).toBe("a &lt;b&gt; c");
    expect(mod.htmlHint("<title>Tom &amp; Jerry&#39;s &quot;show&quot;&nbsp;&apos;live&apos;</title>"))
      .toBe("Tom & Jerry's \"show\" 'live'");
    // A tag runs to the next `>`, as it always did; a `<` nothing closes is text.
    expect(mod.htmlHint("<h1>Broken <b tag <i>inside</i></h1>")).toBe("Broken inside");
    expect(mod.htmlHint("<h1>1 < 2 and 3</h1>")).toBe("1 < 2 and 3");
  });

  it("answers a pathological page in bounded time", () => {
    // 5 MB of openings with no close. The lazy `[\s\S]*?` this replaced
    // rescanned to the end of the page from every one of them, which is
    // 650 000 × 5 MB of work — minutes, on the request path of every create.
    //
    // The ceiling is generous on purpose: this runs on a Jetson under the
    // full suite, and a tight wall-clock budget failed on load rather than
    // on the algorithm. The quadratic regression is minutes, not seconds.
    const time = (page: string) => {
      const started = performance.now();
      const hint = mod.htmlHint(page);
      expect(typeof hint).toBe("string");
      return performance.now() - started;
    };
    for (const page of [
      "<title>a".repeat(650_000),
      "<h1>a".repeat(1_000_000),
      "<title".repeat(700_000),
      `<title>${"<".repeat(5_000_000)}</title>`,
      `<h1>${"&amp;".repeat(1_000_000)}`,
    ]) {
      // The scan is capped at 64 KiB, so what these cost is the algorithm on
      // that window: sub-millisecond as written, ~780 ms on this box with the
      // lazy pattern. 500 ms sits between the two with room for a loaded
      // runner, where 2 s would have let the regression through.
      expect(time(page)).toBeLessThan(500);
    }
    // And the shape of the cost. Both inputs must sit INSIDE the 64 KiB
    // window — a megabyte and four megabytes are the same 64 KiB once sliced,
    // and timed the same whatever the algorithm. 16 KiB against the full
    // window: four times the openings must not cost more than a linear pass
    // would. A rescan-from-every-opening is sixteen times and up (49 ms
    // against 779 ms, measured with the old pattern). The warm-up keeps the
    // first call's compilation out of the ratio; the floor keeps a
    // sub-millisecond reading from turning noise into one.
    const inWindow = (openings: number) => "<title>a".repeat(openings);
    expect(inWindow(8_192).length).toBe(64 * 1024);
    time(inWindow(8_192));
    const small = time(inWindow(2_048));
    const large = time(inWindow(8_192));
    expect(large).toBeLessThan(8 * Math.max(small, 5));
  });

  it("looks only at the head of the page: a title past the window is no title", () => {
    const late = `<!-- ${"x".repeat(70_000)} --><title>Late</title>`;
    expect(mod.htmlHint(late)).toBe("");
    const early = `<title>Early</title><!-- ${"x".repeat(70_000)} -->`;
    expect(mod.htmlHint(early)).toBe("Early");
  });
});

describe("deployWebapp", () => {
  it("answers before the icon exists; the icon lands when generation finishes", async () => {
    const generation = deferredGeneration();
    mocks.generate.mockReturnValue(generation.promise);
    const { deployWebapp } = await import("@/lib/code-projects");

    await deployWebapp("pomodoro", "<html><head><title>Pomodoro Timer</title></head></html>", {
      name: "Pomodoro",
      color: "#dc2626",
    });

    // The create is complete and registered, and nothing has waited for the picture.
    expect(mocks.register).toHaveBeenCalledWith("pomodoro", "Pomodoro", expect.objectContaining({ color: "#dc2626" }));
    expect(fs.existsSync(iconPath("pomodoro"))).toBe(false);
    await vi.waitFor(() => expect(mocks.generate).toHaveBeenCalledTimes(1));
    // The page's own title stood in for the description it did not carry.
    expect(mocks.generate.mock.calls[0][0]).toContain("Pomodoro Timer");

    generation.finish(generationOf(PNG));
    await vi.waitFor(() => expect(fs.existsSync(iconPath("pomodoro"))).toBe(true));
    // What landed is the picture brought down to icon size, not the raw bytes.
    const written = fs.readFileSync(iconPath("pomodoro"));
    expect(written.subarray(0, 8).equals(PNG.subarray(0, 8))).toBe(true);
    expect(written.readUInt32BE(16)).toBe(256);
  });

  it("leaves an app that brought its own icon alone", async () => {
    const { deployWebapp } = await import("@/lib/code-projects");
    await deployWebapp("pomodoro", "<html></html>", { name: "Pomodoro", icon: "https://example.test/i.png" });
    // Give a stray fire-and-forget every chance to have started.
    await new Promise((r) => setTimeout(r, 20));
    expect(mocks.hasToken).not.toHaveBeenCalled();
    expect(mocks.generate).not.toHaveBeenCalled();
  });
});
