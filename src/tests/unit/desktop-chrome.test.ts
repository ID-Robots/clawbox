import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "fs";
import net from "net";
import os from "os";
import path from "path";
import {
  buildChromeArgv,
  CHROME_NOT_INSTALLED,
  chromeEnv,
  chromeUrl,
  DEFAULT_CHROME_URL,
  escapeSystemdArgv,
  desktopChromeStatus,
  findChrome,
  launchDesktopChrome,
  parseChromeArgs,
  kioskOwnsDisplay,
} from "@/lib/desktop-chrome";
import { desktopChromeState, onBoxScreen } from "@/lib/desktop-chrome-client";
import { MONITOR_MODE_MARKER } from "@/lib/monitors";

/**
 * The desktop's Google Chrome icon (src/lib/desktop-chrome.ts): a native window
 * only while the ClawBox Desktop session is up, only http(s) pages, and the
 * owner's flags kept intact in front of the page.
 */

let tmp: string;
let wayland: net.Server | null = null;
const saved = { ...process.env };

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "desktop-chrome-"));
});

afterEach(async () => {
  vi.restoreAllMocks();
  process.env = { ...saved };
  if (wayland) await new Promise<void>((resolve) => wayland!.close(() => resolve()));
  wayland = null;
  fs.rmSync(tmp, { recursive: true, force: true });
});

/**
 * The ClawBox Desktop session, up on a kiosk box: a Wayland socket in a
 * runtime dir whose monitor-mode marker names a live compositor (this test's
 * own process, under its own name).
 */
async function monitorModeSessionUp(): Promise<void> {
  process.env.CLAWBOX_KIOSK_URL = "http://localhost/";
  process.env.CLAWBOX_MONITORS_RUNTIME_DIR = tmp;
  process.env.CLAWBOX_MONITORS_COMPOSITOR = fs.readFileSync(`/proc/${process.pid}/comm`, "utf8").trim();
  fs.writeFileSync(path.join(tmp, MONITOR_MODE_MARKER), `${process.pid}\n`);
  const server = net.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(path.join(tmp, "wayland-0"), () => resolve());
  });
  wayland = server;
}

function fakeChrome(): string {
  const bin = path.join(tmp, "chrome");
  fs.writeFileSync(bin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  return bin;
}

describe("chromeUrl", () => {
  it("opens Google when no page is named", () => {
    expect(chromeUrl(undefined)).toBe(DEFAULT_CHROME_URL);
    expect(chromeUrl("")).toBe(DEFAULT_CHROME_URL);
  });

  it("passes http(s) and refuses everything else", () => {
    expect(chromeUrl("https://example.com/a?b=1")).toBe("https://example.com/a?b=1");
    expect(chromeUrl("file:///etc/passwd")).toBeNull();
    expect(chromeUrl("javascript:alert(1)")).toBeNull();
    expect(chromeUrl("--remote-debugging-port=1")).toBeNull();
    expect(chromeUrl(42)).toBeNull();
  });
});

describe("parseChromeArgs / buildChromeArgv", () => {
  it("splits on whitespace and keeps an escaped space", () => {
    expect(parseChromeArgs("  --a  --profile-directory=Profile\\ 1 ")).toEqual(["--a", "--profile-directory=Profile 1"]);
    expect(parseChromeArgs(undefined)).toEqual([]);
  });

  it("puts the page last, in a new Wayland window", () => {
    const argv = buildChromeArgv("https://example.com/", { NODE_ENV: "test", CLAWBOX_DESKTOP_CHROME_ARGS: "--x" } as NodeJS.ProcessEnv);
    expect(argv).toEqual(["--x", "--ozone-platform=wayland", "--new-window", "https://example.com/"]);
  });
});

describe("chromeEnv", () => {
  it("points at the session's display and carries none of the server's secrets", () => {
    const env = chromeEnv({ runtimeDir: "/run/user/1000", display: "wayland-0" }, {
      HOME: "/var/empty",
      PATH: "/usr/bin",
      NODE_ENV: "test",
      SECRET_TOKEN: "s",
    } as NodeJS.ProcessEnv);
    expect(env.WAYLAND_DISPLAY).toBe("wayland-0");
    expect(env.XDG_RUNTIME_DIR).toBe("/run/user/1000");
    expect(env).not.toHaveProperty("SECRET_TOKEN");
  });
});

describe("findChrome", () => {
  it("takes CLAWBOX_DESKTOP_CHROME when it is an executable, and nothing when it is not", () => {
    const bin = fakeChrome();
    expect(findChrome({ NODE_ENV: "test", CLAWBOX_DESKTOP_CHROME: bin } as NodeJS.ProcessEnv)).toBe(bin);
    expect(findChrome({ NODE_ENV: "test", CLAWBOX_DESKTOP_CHROME: path.join(tmp, "nope") } as NodeJS.ProcessEnv)).toBeNull();
    expect(findChrome({ NODE_ENV: "test", CLAWBOX_DESKTOP_CHROME: "chrome" } as NodeJS.ProcessEnv)).toBeNull();
  });
});

describe("availability", () => {
  it("is off on a box with no kiosk (every Jetson), and the launch never starts anything", async () => {
    // The suite points kiosk.env at nowhere (vitest.config.ts).
    delete process.env.CLAWBOX_KIOSK_URL;
    process.env.CLAWBOX_DESKTOP_CHROME = fakeChrome();
    expect(desktopChromeStatus()).toEqual({ available: false });
    expect(await launchDesktopChrome("https://example.com/")).toEqual({ ok: false, available: false });
  });

  it("is off on a kiosk box while the ClawBox Desktop session is not up", () => {
    process.env.CLAWBOX_KIOSK_URL = "http://localhost/";
    process.env.CLAWBOX_MONITORS_RUNTIME_DIR = tmp;
    process.env.CLAWBOX_DESKTOP_CHROME = fakeChrome();
    expect(desktopChromeStatus()).toEqual({ available: false });
  });
});

/** Real socket discovery, with only cage's process identity/fd emulated. */
async function kioskSessionUp() {
  await monitorModeSessionUp();
  fs.unlinkSync(path.join(tmp, MONITOR_MODE_MARKER));
  const read = fs.readFileSync.bind(fs);
  const list = fs.readdirSync.bind(fs);
  const stat = fs.statSync.bind(fs);
  const link = fs.readlinkSync.bind(fs);
  const cage = "/proc/987654321";
  vi.spyOn(fs, "readFileSync").mockImplementation(((file: string, ...args: unknown[]) => {
    if (file === "/proc/net/unix") return `Num RefCount Protocol Flags Type St Inode Path\n0: 2 0 00010000 0001 01 12345 ${tmp}/wayland-0\n`;
    if (file === `${cage}/comm`) return "cage\n";
    if (file === `${cage}/cmdline`) return "cage\0--\0/usr/local/bin/clawbox-kiosk-browser\0";
    return Reflect.apply(read, fs, [file, ...args]);
  }) as typeof fs.readFileSync);
  vi.spyOn(fs, "readdirSync").mockImplementation(((dir: string, ...args: unknown[]) => {
    if (dir === "/proc") return ["987654321"];
    if (dir === `${cage}/fd`) return ["7"];
    return Reflect.apply(list, fs, [dir, ...args]);
  }) as typeof fs.readdirSync);
  vi.spyOn(fs, "statSync").mockImplementation(((file: string, ...args: unknown[]) => {
    if (file === cage) return stat(tmp);
    return Reflect.apply(stat, fs, [file, ...args]);
  }) as typeof fs.statSync);
  vi.spyOn(fs, "readlinkSync").mockImplementation(((file: string, ...args: unknown[]) => {
    if (file === `${cage}/fd/7`) return "socket:[12345]";
    return Reflect.apply(link, fs, [file, ...args]);
  }) as typeof fs.readlinkSync);
}

describe.each(["normal", "kiosk"] as const)("in %s mode", (mode) => {
  beforeEach(async () => {
    if (mode === "kiosk") await kioskSessionUp();
    else await monitorModeSessionUp();
  });
  it("draws the icon with a Chrome to start, and says it is installed", async () => {
    process.env.CLAWBOX_DESKTOP_CHROME = fakeChrome();
    expect(desktopChromeStatus()).toEqual({ available: true, installed: true });
  });

  it("still draws the icon with no Chrome on the box, and says it is not installed", async () => {
    process.env.CLAWBOX_DESKTOP_CHROME = path.join(tmp, "no-such-chrome");
    expect(desktopChromeStatus()).toEqual({ available: true, installed: false });
  });

  it("starts nothing without a Chrome: the launch answers not_installed", async () => {
    process.env.CLAWBOX_DESKTOP_CHROME = path.join(tmp, "no-such-chrome");
    const result = await launchDesktopChrome("https://example.com/");
    expect(result).toMatchObject({ ok: false, available: true, code: CHROME_NOT_INSTALLED });
    expect(result.ok === false && "error" in result ? result.error : "").toMatch(/not installed/i);
  });

  it("opens Chrome as before when it is installed: the session's display, a new window, the page last", async () => {
    // No user bus in the runtime dir, so the launch is the detached child —
    // the fake Chrome writes down what it was started with.
    const out = path.join(tmp, "argv.txt");
    const bin = path.join(tmp, "chrome");
    fs.writeFileSync(bin, `#!/bin/sh\nprintf '%s\\n' "$WAYLAND_DISPLAY" "$@" > '${out}.part' && mv '${out}.part' '${out}'\n`, { mode: 0o755 });
    process.env.CLAWBOX_DESKTOP_CHROME = bin;
    expect(await launchDesktopChrome("https://example.com/")).toEqual({ ok: true, available: true, survivesRestart: false });
    const deadline = Date.now() + 5_000;
    while (!fs.existsSync(out) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    expect(fs.readFileSync(out, "utf8").trim().split("\n")).toEqual([
      "wayland-0",
      "--ozone-platform=wayland",
      "--new-window",
      "https://example.com/",
    ]);
  });
});

describe("kiosk session identity", () => {
  it("requires the display listener, not just a connected client", async () => {
    await kioskSessionUp();
    vi.mocked(fs.readlinkSync).mockReturnValue("socket:[999]");
    expect(desktopChromeStatus()).toEqual({ available: false });
    expect(await launchDesktopChrome()).toEqual({ ok: false, available: false });
  });

  it.each([
    ["/proc/987654321/comm", "labwc\n"],
    ["/proc/987654321/cmdline", "cage\0--\0/usr/bin/other-browser\0"],
    ["/proc/987654321/cmdline", "cage\0--\0/usr/bin/other-browser\0/usr/local/bin/clawbox-kiosk-browser\0"],
    ["/proc/net/unix", `0: 2 0 00000000 0001 03 12345 /different/wayland-0\n`],
  ])("refuses an unrelated session (%s)", async (file, value) => {
    await kioskSessionUp();
    const read = vi.mocked(fs.readFileSync).getMockImplementation()!;
    vi.mocked(fs.readFileSync).mockImplementation(((target: string, ...args: unknown[]) =>
      target === file ? value : Reflect.apply(read, fs, [target, ...args])) as typeof fs.readFileSync);
    expect(desktopChromeStatus()).toEqual({ available: false });
  });

  it("refuses another user's compositor and unreadable/disappeared processes", async () => {
    await kioskSessionUp();
    const stat = vi.mocked(fs.statSync).getMockImplementation()!;
    vi.mocked(fs.statSync).mockImplementation(((file: string, ...args: unknown[]) =>
      file === "/proc/987654321" ? { uid: -1 } : Reflect.apply(stat, fs, [file, ...args])) as typeof fs.statSync);
    expect(desktopChromeStatus()).toEqual({ available: false });
    vi.mocked(fs.statSync).mockImplementation(() => { throw new Error("gone"); });
    expect(kioskOwnsDisplay({ runtimeDir: tmp, display: "wayland-0" })).toBe(false);
  });

  it("does not mistake a regular file or a stale monitor marker for a live display", async () => {
    process.env.CLAWBOX_KIOSK_URL = "http://localhost/";
    process.env.CLAWBOX_MONITORS_RUNTIME_DIR = tmp;
    fs.writeFileSync(path.join(tmp, "wayland-0"), "");
    fs.writeFileSync(path.join(tmp, MONITOR_MODE_MARKER), "987654321\n");
    expect(desktopChromeStatus()).toEqual({ available: false });
  });
});

describe("desktopChromeState", () => {
  it("is the icon's state from the GET's answer", () => {
    expect(desktopChromeState({ available: true, installed: true })).toBe("ready");
    expect(desktopChromeState({ available: true, installed: false })).toBe("missing");
    // No session to open it on, or no answer: the icon is still drawn, as a plain link.
    expect(desktopChromeState({ available: false })).toBe("link");
    expect(desktopChromeState(null)).toBe("link");
    expect(desktopChromeState("yes")).toBe("link");
  });

  it("reads an older server's bare `available: true` as a Chrome to start", () => {
    expect(desktopChromeState({ available: true })).toBe("ready");
  });
});

describe("onBoxScreen", () => {
  it("is the box's own screen only when the page came from loopback", () => {
    expect(onBoxScreen("localhost")).toBe(true);
    expect(onBoxScreen("127.0.0.1")).toBe(true);
    expect(onBoxScreen("[::1]")).toBe(true);
    expect(onBoxScreen("192.0.2.20")).toBe(false);
    expect(onBoxScreen("clawbox.local")).toBe(false);
  });
});

describe("escapeSystemdArgv", () => {
  it("doubles every dollar so systemd hands Chrome the URL unexpanded", () => {
    expect(escapeSystemdArgv(["--new-window", "https://example.com/$HOME?a=${USER}&b=$$"]))
      .toEqual(["--new-window", "https://example.com/$$HOME?a=$${USER}&b=$$$$"]);
    expect(escapeSystemdArgv(["https://example.com/"])).toEqual(["https://example.com/"]);
  });
});
