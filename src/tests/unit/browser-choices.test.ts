/**
 * Settings → Browser's list of browsers (src/lib/browser-choices.ts), over
 * stand-in browsers in a temp dir: what is listed, which one is in use, what
 * is shown but cannot be picked (the snap), and branded Google Chrome told
 * apart by what it says it is rather than by its file name — and the browser
 * sessions in ~/.config, which are open now and on which debugging port.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync, spawn, type ChildProcess } from "child_process";
import fs from "fs";
import fsp from "fs/promises";
import http from "http";
import os from "os";
import path from "path";
import {
  extensionInProfile,
  inspectProfile,
  isBrandedChromeVersion,
  isChromeDefaultDataDir,
  listBrowserChoices,
  listBrowserSessions,
  unpackedExtensionId,
  vaultExtensionDir,
} from "@/lib/browser-choices";

// Starts real processes (the stand-in browsers' --version, a live "browser"):
// vitest's 5 s default is not enough on a loaded runner.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

let tmp = "";
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "browser-choices-"));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** A "browser" that answers --version with `version`. */
function fakeBrowser(name: string, version: string): string {
  const file = path.join(tmp, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `#!/bin/sh\n[ "$1" = --version ] && echo "${version}"\nexit 0\n`, { mode: 0o755 });
  return file;
}

/**
 * The snap's layout under the temp dir: snapd's launcher, which newer snapd
 * links /usr/bin/snap to, a snap command linked to it as /snap/bin/chromium is,
 * and a system name linked to that. /usr/bin/snap itself is resolved to the
 * stand-in launcher until restore().
 */
function standInSnap(): { launcher: string; snapBin: string; usrBin: string; restore: () => void } {
  const launcher = path.join(tmp, "usr/lib/snapd/snapd");
  fs.mkdirSync(path.dirname(launcher), { recursive: true });
  // Megabytes in life: more than the 64 KB a wrapper script is read up to.
  fs.writeFileSync(launcher, Buffer.alloc(128 * 1024), { mode: 0o755 });
  const snapBin = path.join(tmp, "snap/bin/chromium");
  const usrBin = path.join(tmp, "usr/bin/chromium");
  for (const [link, target] of [[snapBin, launcher], [usrBin, snapBin]]) {
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(target, link);
  }
  const realpath = fsp.realpath;
  const spy = vi.spyOn(fsp, "realpath").mockImplementation((async (p: string) =>
    p === "/usr/bin/snap" ? launcher : realpath(p)) as typeof fsp.realpath);
  return { launcher, snapBin, usrBin, restore: () => spy.mockRestore() };
}

describe.runIf(process.platform === "linux")("listBrowserChoices", () => {
  it("lists ClawBox's own Chromium first, in use when nothing is configured", async () => {
    const own = fakeBrowser("pw/chrome", "Google Chrome for Testing 153.0.7000.0");
    const chrome = fakeBrowser("opt/chrome", "Google Chrome 158.0.8127.88");
    const list = await listBrowserChoices({ configured: null, defaultBinary: own, known: [{ label: "Google Chrome", path: chrome }] });
    expect(list.map((b) => [b.path, b.inUse, b.usable, b.branded])).toEqual([
      [null, true, true, false],
      [chrome, false, true, true],
    ]);
    expect(list[0]).toMatchObject({ binary: own, version: "Google Chrome for Testing 153.0.7000.0" });
  });

  it("marks the configured browser as the one in use, through a symlink too", async () => {
    const chrome = fakeBrowser("opt/chrome", "Google Chrome 158.0.8127.88");
    const link = path.join(tmp, "google-chrome-stable");
    fs.symlinkSync(chrome, link);
    const list = await listBrowserChoices({ configured: link, defaultBinary: null, known: [{ label: "Google Chrome", path: chrome }] });
    expect(list.find((b) => b.inUse)?.path).toBe(chrome);
    expect(list).toHaveLength(2);
    // Nothing for the default to start: shown, not pickable.
    expect(list[0]).toMatchObject({ path: null, usable: false, reason: "missing", inUse: false });
  });

  it("lists one row for two names of one file", async () => {
    const chromium = fakeBrowser("usr/chromium", "Chromium 146.0.0.0");
    const alias = path.join(tmp, "chromium-browser");
    fs.symlinkSync(chromium, alias);
    const list = await listBrowserChoices({
      configured: null,
      defaultBinary: null,
      known: [{ label: "Chromium", path: chromium }, { label: "Chromium", path: alias }],
    });
    expect(list.filter((b) => b.path !== null)).toHaveLength(1);
  });

  it("shows the snap build but never as a browser to pick", async () => {
    const wrapper = path.join(tmp, "chromium-browser");
    fs.writeFileSync(wrapper, "#!/bin/sh\nexec snap run chromium \"$@\"\n", { mode: 0o755 });
    const list = await listBrowserChoices({ configured: null, defaultBinary: null, known: [{ label: "Chromium", path: wrapper }] });
    expect(list[1]).toMatchObject({ path: wrapper, usable: false, reason: "snap", version: null });
  });

  it("knows the snap behind a link to it: /usr/bin/chromium -> /snap/bin/chromium -> /usr/bin/snap", async () => {
    const snap = standInSnap();
    try {
      const list = await listBrowserChoices({
        configured: null,
        defaultBinary: null,
        known: [{ label: "Chromium", path: snap.usrBin }, { label: "Chromium", path: snap.snapBin }],
      });
      // One file, one row — and that row is the snap, not a browser to pick.
      expect(list.slice(1)).toEqual([expect.objectContaining({ path: snap.usrBin, usable: false, reason: "snap" })]);
    } finally {
      snap.restore();
    }
  });

  it("passes such a link over for the Chromium the launch script finds by itself", async () => {
    const snap = standInSnap();
    const bin = path.join(tmp, "bin");
    fs.mkdirSync(bin);
    fs.symlinkSync(snap.snapBin, path.join(bin, "chromium-browser"));
    const chromium = fakeBrowser("bin/chromium", "Chromium 146.0.0.0");
    vi.stubEnv("PATH", bin);
    try {
      const list = await listBrowserChoices({ configured: null, home: tmp, known: [] });
      expect(list[0]).toMatchObject({ path: null, binary: chromium, usable: true });
    } finally {
      vi.unstubAllEnvs();
      snap.restore();
    }
  });

  it("is the launch script's own answer for such a link", () => {
    const script = fs.readFileSync(path.resolve(__dirname, "../../../scripts/launch-browser.sh"), "utf8");
    const check = script.match(/^is_snap_chromium_wrapper\(\) \{[\s\S]*?^\}$/m)?.[0];
    expect(check).toBeTruthy();
    // Its files only: in bash, /usr/bin/snap resolves to the stand-in through this readlink.
    const snap = standInSnap();
    snap.restore();
    const readlink = `readlink() { if [ "\${@: -1}" = /usr/bin/snap ]; then printf '%s\\n' "$SNAPD"; else command readlink "$@"; fi; }`;
    const isSnap = (bin: string) => {
      try {
        execFileSync("bash", ["-c", `${readlink}\n${check}\nis_snap_chromium_wrapper "$1"`, "_", bin], { env: { ...process.env, SNAPD: snap.launcher } });
        return true;
      } catch {
        return false;
      }
    };
    expect(isSnap(snap.usrBin)).toBe(true);
    expect(isSnap(snap.snapBin)).toBe(true);
    expect(isSnap(fakeBrowser("opt/chromium", "Chromium 146.0.0.0"))).toBe(false);
  });

  it("keeps a configured browser that is none of the known ones on the list, as the one in use", async () => {
    const mine = fakeBrowser("custom/my-browser", "Chromium 140.0.0.0");
    const list = await listBrowserChoices({ configured: mine, defaultBinary: null, known: [] });
    expect(list[1]).toMatchObject({ path: mine, label: null, inUse: true, usable: true });
    const gone = path.join(tmp, "not-there");
    const missing = await listBrowserChoices({ configured: gone, defaultBinary: null, known: [] });
    expect(missing[1]).toMatchObject({ path: gone, inUse: true, usable: false, reason: "missing" });
  });

  it("skips a known path that is not there", async () => {
    const list = await listBrowserChoices({ configured: null, defaultBinary: null, known: [{ label: "Brave", path: path.join(tmp, "brave") }] });
    expect(list).toHaveLength(1);
  });
});

describe("isBrandedChromeVersion", () => {
  it("is Google Chrome, not Chromium and not Chrome for Testing", () => {
    expect(isBrandedChromeVersion("Google Chrome 158.0.8127.88")).toBe(true);
    expect(isBrandedChromeVersion("Google Chrome 159.0.8154.33 beta")).toBe(true);
    expect(isBrandedChromeVersion("Google Chrome for Testing 153.0.7000.0")).toBe(false);
    expect(isBrandedChromeVersion("Chromium 146.0.0.0 snap")).toBe(false);
    expect(isBrandedChromeVersion(null)).toBe(false);
  });
});

describe("isChromeDefaultDataDir", () => {
  it("is the default folder of every Google Chrome channel, also before Chrome made it", async () => {
    const home = path.join(tmp, "nobody");
    for (const name of ["google-chrome", "google-chrome-beta", "google-chrome-unstable", "google-chrome-canary"]) {
      expect(await isChromeDefaultDataDir(path.join(home, ".config", name), home), name).toBe(true);
    }
    // As the browser reads the path it is given: a doubled slash is the same folder.
    expect(await isChromeDefaultDataDir(`${home}//.config/google-chrome`, home)).toBe(true);
    // One not made yet, through a link: Chrome makes it, resolves the link, refuses it —
    // also when ~/.config is not there either and the link is to the home itself.
    fs.mkdirSync(home, { recursive: true });
    fs.symlinkSync(home, path.join(tmp, "home-link"));
    expect(await isChromeDefaultDataDir(path.join(tmp, "home-link", ".config", "google-chrome"), home)).toBe(true);
    fs.mkdirSync(path.join(home, ".config"), { recursive: true });
    fs.symlinkSync(path.join(home, ".config"), path.join(tmp, "config-link"));
    expect(await isChromeDefaultDataDir(path.join(tmp, "config-link", "google-chrome"), home)).toBe(true);
    for (const dir of [`${home}/.config/google-chrome/Default`, `${home}/.config/chromium`, `${home}/.config/google-chrome-for-testing`, `${tmp}/other/.config/google-chrome`]) {
      expect(await isChromeDefaultDataDir(dir, home), dir).toBe(false);
    }
  });
});

describe.runIf(process.platform === "linux")("listBrowserSessions", () => {
  const children: ChildProcess[] = [];
  let server: http.Server | null = null;
  afterEach(async () => {
    for (const child of children.splice(0)) child.kill("SIGKILL");
    vi.restoreAllMocks();
    await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
    server = null;
  });

  /** A Chromium user-data folder under the temp home's ~/.config. */
  const userData = (rel: string) => {
    const dir = path.join(tmp, "home", ".config", rel);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "Local State"), "{}");
    fs.writeFileSync(path.join(dir, "Last Version"), "158.0.0.0");
    return dir;
  };
  /**
   * A live browser on `dir` as inspectProfile reads one: `dir`'s lock names its
   * pid, and /proc shows that pid as `chrome` with `cmdline`. /proc is mocked,
   * not a process started: a renamed copy of a system binary is no stand-in
   * where coreutils is one multi-call program run by its name (it exits at once).
   */
  const live = (dir: string, cmdline: string) => {
    const pid = 4242;
    fs.symlinkSync(`${os.hostname()}-${pid}`, path.join(dir, "SingletonLock"));
    const { readlink, readFile } = fsp;
    vi.spyOn(fsp, "readlink").mockImplementation(((...args: Parameters<typeof readlink>) =>
      args[0] === `/proc/${pid}/exe` ? Promise.resolve("/opt/google/chrome/chrome") : readlink(...args)) as never);
    vi.spyOn(fsp, "readFile").mockImplementation(((...args: Parameters<typeof readFile>) =>
      args[0] === `/proc/${pid}/cmdline` ? Promise.resolve(cmdline) : readFile(...args)) as never);
  };
  /** One started without remote debugging. */
  const openIn = async (dir: string) => live(dir, `chrome\0--user-data-dir=${dir}\0`);
  /** One started with `flag` — its command line one spaced string, as /proc shows a live Chromium that rewrote its argv. */
  const openWith = async (dir: string, flag: string) => live(dir, `chrome ${flag} --user-data-dir=${dir}`);
  /** A DevTools endpoint that answers, on a port of its own. */
  const devtools = async () => {
    server = http.createServer((req, res) => {
      res.writeHead(req.url === "/json/version" ? 200 : 404, { "Content-Type": "application/json" });
      res.end("{}");
    });
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", () => r()));
    return (server!.address() as { port: number }).port;
  };

  it("lists ClawBox's own profile first and the Chromium folders in ~/.config by name", async () => {
    const home = path.join(tmp, "home");
    const own = userData("clawbox-browser");
    userData("google-chrome");
    userData("BraveSoftware/Brave-Browser");
    fs.mkdirSync(path.join(home, ".config", "not-a-browser"), { recursive: true });
    const list = await listBrowserSessions({ configured: own, home });
    expect(list.map((x) => [x.kind, x.name, x.path === null, x.inUse])).toEqual([
      ["default", "clawbox-browser", true, true],
      ["found", "BraveSoftware/Brave-Browser", false, false],
      ["found", "google-chrome", false, false],
    ]);
    expect(list.every((x) => !x.open && x.debugPort === null)).toBe(true);
  });

  it("does not take an Electron app's folder or a headless driver's throwaway profile for a session", async () => {
    const home = path.join(tmp, "home");
    const own = userData("clawbox-browser");
    // An editor's folder: `Local State` and its preferences at the root, no browser profile.
    const app = path.join(home, ".config", "Code");
    fs.mkdirSync(app, { recursive: true });
    fs.writeFileSync(path.join(app, "Local State"), "{}");
    fs.writeFileSync(path.join(app, "Preferences"), "{}");
    userData("google-chrome-headless/scoped_dir0P8kxA");
    // A browser that has only a Default profile folder is still one.
    const bare = path.join(home, ".config", "opera");
    fs.mkdirSync(path.join(bare, "Default"), { recursive: true });
    fs.writeFileSync(path.join(bare, "Local State"), "{}");
    const list = await listBrowserSessions({ configured: own, home });
    expect(list.map((x) => x.name)).toEqual(["clawbox-browser", "opera"]);
  });

  it("shows a folder whose path the launch rules refuse, but not as one to pick", async () => {
    const home = path.join(tmp, "home");
    userData("My Browser");
    const list = await listBrowserSessions({ configured: path.join(home, ".config", "clawbox-browser"), home });
    expect(list.find((x) => x.name === "My Browser")?.usable).toBe(false);
  });

  it("shows Google Chrome's own default folder, but not as one to pick: Chrome allows no remote debugging there", async () => {
    const home = path.join(tmp, "home");
    for (const rel of ["google-chrome", "google-chrome-beta", "chromium", "google-chrome-for-testing"]) userData(rel);
    // Through a link too: Chrome compares the folder it is given with links resolved.
    const link = path.join(tmp, "chrome-link");
    fs.symlinkSync(path.join(home, ".config", "google-chrome"), link);
    const list = await listBrowserSessions({ configured: link, home });
    const byName = new Map(list.map((x) => [x.name, x]));
    for (const name of ["google-chrome", "google-chrome-beta"]) {
      expect(byName.get(name), name).toMatchObject({ usable: false, reason: "chrome_default_profile" });
    }
    expect(list.at(-1)).toMatchObject({ kind: "custom", dir: link, inUse: true, usable: false, reason: "chrome_default_profile" });
    // Chromium and Chrome for Testing do not check: their folders stay usable.
    for (const name of ["chromium", "google-chrome-for-testing", "clawbox-browser"]) {
      expect(byName.get(name)?.usable, name).toBe(true);
      expect(byName.get(name)?.reason, name).toBeUndefined();
    }
  });

  it("says which one is open now, and takes its port only while it is open and answers", async () => {
    const home = path.join(tmp, "home");
    const chrome = userData("google-chrome");
    const port = await devtools();
    fs.writeFileSync(path.join(chrome, "DevToolsActivePort"), `${port}\n/devtools/browser/x\n`);
    // Closed: the port file a browser left behind says nothing.
    expect(await inspectProfile(chrome)).toEqual({ open: false, debugPort: null });
    // Started on a port of its own choosing: the file names it.
    await openWith(chrome, "--remote-debugging-port=0");
    const list = await listBrowserSessions({ configured: chrome, home });
    expect(list.find((x) => x.name === "google-chrome")).toMatchObject({ open: true, debugPort: port, inUse: true });
  });

  it("takes the port the browser was started on over a port file an earlier start left", async () => {
    const chrome = userData("google-chrome");
    const port = await devtools();
    // Another browser answers the port the file still names.
    const other = http.createServer((_req, res) => res.end("{}"));
    await new Promise<void>((r) => other.listen(0, "127.0.0.1", () => r()));
    try {
      fs.writeFileSync(path.join(chrome, "DevToolsActivePort"), `${(other.address() as { port: number }).port}\n/devtools/browser/x\n`);
      await openWith(chrome, `--remote-debugging-port=${port}`);
      expect(await inspectProfile(chrome)).toEqual({ open: true, debugPort: port });
    } finally {
      await new Promise((r) => other.close(r));
    }
  });

  it("takes no port from a leftover file for a browser started without remote debugging", async () => {
    const chrome = userData("google-chrome");
    fs.writeFileSync(path.join(chrome, "DevToolsActivePort"), `${await devtools()}\n/devtools/browser/x\n`);
    await openIn(chrome);
    expect(await inspectProfile(chrome)).toEqual({ open: true, debugPort: null });
  });

  it("takes the port from the browser's own command line when it was started on a fixed one", async () => {
    // Chrome 158 writes DevToolsActivePort only for --remote-debugging-port=0.
    const chrome = userData("google-chrome");
    const port = await devtools();
    const exe = path.join(tmp, "bin2", "chrome");
    fs.mkdirSync(path.dirname(exe), { recursive: true });
    fs.copyFileSync(fs.realpathSync("/bin/bash"), exe);
    fs.chmodSync(exe, 0o755);
    // `; :` keeps bash from exec-ing sleep, so this process stays the "browser".
    const child = spawn(exe, ["-c", "sleep 30; :", "chrome", `--remote-debugging-port=${port}`, `--user-data-dir=${chrome}`], { stdio: "ignore" });
    children.push(child);
    await new Promise((r) => setTimeout(r, 100));
    fs.symlinkSync(`${os.hostname()}-${child.pid}`, path.join(chrome, "SingletonLock"));
    expect(await inspectProfile(chrome)).toEqual({ open: true, debugPort: port });
  });

  it("does not take a lock left by a browser that is gone", async () => {
    const chrome = userData("chromium");
    const child = spawn("true", [], { stdio: "ignore" });
    await new Promise((r) => child.once("exit", r));
    fs.symlinkSync(`${os.hostname()}-${child.pid}`, path.join(chrome, "SingletonLock"));
    expect((await inspectProfile(chrome)).open).toBe(false);
  });

  it("lists a configured folder outside ~/.config as the custom one in use", async () => {
    const home = path.join(tmp, "home");
    const mine = path.join(tmp, "elsewhere", "profile");
    const list = await listBrowserSessions({ configured: mine, home });
    expect(list.at(-1)).toMatchObject({ kind: "custom", dir: mine, path: mine, inUse: true, usable: true });
    expect(list[0]).toMatchObject({ kind: "default", inUse: false });
  });
});

describe("ClawBox Vault's extension in a profile", () => {
  it("names it by the id Chromium gives an unpacked folder", async () => {
    // SHA-256 of the absolute path, 32 hex digits as a-p: on this box Chrome
    // 158's Extensions.loadUnpacked answered exactly this rule's id.
    expect(await unpackedExtensionId("/home/clawbox/.clawbox-vault/extension")).toBe("kjomklncnocfocjcmaghbjpdedhmamob");
    expect(await unpackedExtensionId("/srv/vault/extension")).toBe("jocjbochakfephdondgfaiekhffhailb");
  });

  it("finds the folder only when it is complete, where the launcher looks", async () => {
    const dir = path.join(tmp, "vault", "extension");
    const env = { CLAWBOX_VAULT_HOME: path.join(tmp, "vault") } as unknown as NodeJS.ProcessEnv;
    expect(await vaultExtensionDir(env)).toBeNull();
    for (const file of ["manifest.json", "build/background.js", "build/content.js", "build/popup.js"]) {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      fs.writeFileSync(path.join(dir, file), "{}");
    }
    expect(await vaultExtensionDir(env)).toBeNull();
    fs.writeFileSync(path.join(dir, "popup.html"), "");
    expect(await vaultExtensionDir(env)).toBe(dir);
    expect(await vaultExtensionDir({ CLAWBOX_VAULT_EXTENSION_DIR: dir } as unknown as NodeJS.ProcessEnv, "/nowhere")).toBe(dir);
  });

  it("knows whether the profile has it installed", async () => {
    const profile = path.join(tmp, "profile");
    expect(await extensionInProfile(profile, "abc")).toBe(false);
    fs.mkdirSync(path.join(profile, "Default"), { recursive: true });
    fs.writeFileSync(path.join(profile, "Default", "Preferences"), JSON.stringify({ extensions: { settings: { other: {} } } }));
    expect(await extensionInProfile(profile, "abc")).toBe(false);
    fs.writeFileSync(path.join(profile, "Default", "Secure Preferences"), JSON.stringify({ extensions: { settings: { abc: { location: 4 } } } }));
    expect(await extensionInProfile(profile, "abc")).toBe(true);
  });
});

