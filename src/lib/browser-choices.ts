/**
 * What Settings → Browser offers the owner to pick from: the browsers on this
 * box, and the browser SESSIONS (Chromium user-data folders) in the browser
 * home's ~/.config. Read by `/setup-api/browser/setup` — its GET lists them,
 * its POST takes only a browser that is on this list, so a path typed into a
 * request can never become the executable systemd starts.
 *
 * The picks themselves are the launch env file's keys
 * (src/lib/desktop-browser-config.ts): ClawBox's own Chromium and ClawBox's
 * own profile are those keys REMOVED, so the launch script goes back to
 * exactly what it did before anyone chose anything.
 *
 * Server-only (child_process). Nothing here starts, stops or touches a browser:
 * the one process run is `<browser> --version`.
 */
import { execFile } from "child_process";
import { createHash } from "crypto";
import { constants as fsConstants } from "fs";
import fs from "fs/promises";
import { promisify } from "util";
import path from "./runtime-path";
import { findPlaywrightChromium } from "./cdp-probe";
import { BROWSER_HOME, defaultProfileDir, normalizeCdpPort, normalizeProfileDir } from "./desktop-browser-config";
import { isBrowserExecutable, parseProcCmdline } from "./process-match";

const exec = promisify(execFile);

export interface BrowserChoice {
  /** What the POST takes: null for ClawBox's own Chromium (the key removed), else the executable written. */
  path: string | null;
  /** A product name; null for ClawBox's own, which the UI names in the owner's language. */
  label: string | null;
  /** The file that would start: for ClawBox's own, the Chromium the launch script finds; null when there is none. */
  binary: string | null;
  version: string | null;
  /** False for a build a system service cannot start (the snap) or one that is not there. */
  usable: boolean;
  reason?: "snap" | "missing";
  /** Branded Google Chrome, which ignores --load-extension (scripts/launch-browser.sh). */
  branded: boolean;
  inUse: boolean;
}

/**
 * Chromium builds an owner may have installed, by the file that IS the browser
 * rather than its wrapper script: process-match.ts recognises a running
 * browser by the executable's name, and a wrapper started through `exec -a`
 * would run under the wrapper's name (google-chrome-beta, microsoft-edge…),
 * which it does not know.
 */
export const KNOWN_BROWSERS: ReadonlyArray<{ label: string; path: string }> = [
  { label: "Google Chrome", path: "/opt/google/chrome/chrome" },
  { label: "Google Chrome Beta", path: "/opt/google/chrome-beta/chrome" },
  { label: "Google Chrome Dev", path: "/opt/google/chrome-unstable/chrome" },
  { label: "Chromium", path: "/usr/bin/chromium" },
  { label: "Chromium", path: "/usr/bin/chromium-browser" },
  { label: "Chromium", path: "/snap/bin/chromium" },
  { label: "Brave", path: "/opt/brave.com/brave/brave" },
  { label: "Microsoft Edge", path: "/opt/microsoft/msedge/msedge" },
  { label: "Vivaldi", path: "/opt/vivaldi/vivaldi-bin" },
];

/**
 * Can a SYSTEM SERVICE start this binary? The launch script's own question
 * (is_snap_chromium_wrapper): not the snap, not a link to it, and not a small
 * wrapper script that hands over to it.
 */
export async function isSnapBuild(bin: string): Promise<boolean> {
  if (bin.startsWith("/snap/")) return true;
  // By where it really is: /usr/bin/chromium -> /snap/bin/chromium -> /usr/bin/snap,
  // which newer snapd makes a link to its own binary in turn.
  const real = await realpathOr(bin);
  if (real.startsWith("/snap/") || real === (await realpathOr("/usr/bin/snap"))) return true;
  let handle;
  try {
    handle = await fs.open(bin, "r");
    const info = await handle.stat();
    // A real browser is a hundred megabytes; only a wrapper is worth reading.
    if (info.size > 64 * 1024) return false;
    return /\/snap\/bin\/chromium|snap run chromium/.test(await handle.readFile("utf-8"));
  } catch {
    return false;
  } finally {
    await handle?.close().catch(() => {});
  }
}

/** Branded Google Chrome by what it says it is — not Chromium, not Chrome for Testing. */
export function isBrandedChromeVersion(version: string | null): boolean {
  return !!version && /^Google Chrome \d/.test(version.trim()) && !/for Testing/i.test(version);
}

async function isExecutableFile(file: string): Promise<boolean> {
  try {
    const info = await fs.stat(file);
    if (!info.isFile()) return false;
    await fs.access(file, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

const versions = new Map<string, { mtimeMs: number; version: string | null }>();

/** `<browser> --version`, remembered until the file changes (an update replaces it). */
async function versionOf(bin: string): Promise<string | null> {
  let mtimeMs = 0;
  try {
    mtimeMs = (await fs.stat(bin)).mtimeMs;
  } catch {
    return null;
  }
  const known = versions.get(bin);
  if (known && known.mtimeMs === mtimeMs) return known.version;
  let version: string | null = null;
  try {
    version = (await exec(bin, ["--version"], { timeout: 5000 })).stdout.trim() || null;
  } catch {
    // A browser that will not say is still listed, without a version.
  }
  versions.set(bin, { mtimeMs, version });
  return version;
}

async function realpathOr(file: string): Promise<string> {
  try {
    return await fs.realpath(file);
  } catch {
    return file;
  }
}

/** The first of `names` on PATH, as the launch script's `command -v` finds it. */
async function onPath(names: string[], envPath = process.env.PATH ?? ""): Promise<string[]> {
  const found: string[] = [];
  for (const name of names) {
    for (const dir of envPath.split(":").filter(Boolean)) {
      const candidate = path.join(dir, name);
      if (await isExecutableFile(candidate)) {
        found.push(candidate);
        break;
      }
    }
  }
  return found;
}

/**
 * The browser the launch script starts when no executable is configured, by
 * its own order: the Playwright runtime, then the first non-snap system build.
 */
async function clawboxChromium(home: string): Promise<string | null> {
  const playwright = findPlaywrightChromium(path.join(home, ".cache", "ms-playwright"), { preferHeadless: false });
  if (playwright) return playwright;
  for (const bin of await onPath(["chromium-browser", "google-chrome-stable", "google-chrome", "chromium"])) {
    if (!(await isSnapBuild(bin))) return bin;
  }
  return null;
}

/**
 * Google Chrome, where install.sh's `google_chrome_installed` looks: the
 * package's own binary, or google-chrome(-stable) on PATH. Null when absent —
 * Settings then offers to install it.
 */
export async function findGoogleChrome(): Promise<string | null> {
  if (await isExecutableFile("/opt/google/chrome/chrome")) return "/opt/google/chrome/chrome";
  return (await onPath(["google-chrome-stable", "google-chrome"]))[0] ?? null;
}

/**
 * Branded Google Chrome as the picker lists it — the package's own binary, the
 * path its POST accepts, not the snap, saying "Google Chrome N" — with what it
 * said; null when there is none. What a new box selects (src/lib/browser-default.ts).
 */
export async function brandedGoogleChrome(): Promise<{ path: string; version: string } | null> {
  const bin = "/opt/google/chrome/chrome";
  if (!(await isExecutableFile(bin)) || (await isSnapBuild(bin))) return null;
  const version = await versionOf(bin);
  return version && isBrandedChromeVersion(version) ? { path: bin, version } : null;
}

/**
 * Whether Google builds Chrome for this box at all, so the button is worth
 * offering. Google's repository publishes google-chrome-stable for amd64 and
 * arm64 (its dists/stable/Release, checked 2026-11-29); install.sh asks that
 * file itself at install time, so a change on Google's side is followed there
 * and this only decides what Settings shows before the click.
 */
export function googleChromeArchSupported(arch: string = process.arch, platform: string = process.platform): boolean {
  return platform === "linux" && (arch === "x64" || arch === "arm64");
}

export interface ListBrowsersOptions {
  /** The configured executable (DesktopBrowserConfig.executable). */
  configured: string | null;
  home?: string;
  /** For tests: the builds to look for instead of KNOWN_BROWSERS. */
  known?: ReadonlyArray<{ label: string; path: string }>;
  /** For tests: what the launch script would find by itself. */
  defaultBinary?: string | null;
}

/**
 * Every browser the owner can pick, ClawBox's own first. One row per browser
 * file (two names for one file are one row), the snap listed but unusable, and
 * a configured executable that is none of these shown too — it is what is in
 * use, and hiding it would leave the owner nothing to switch away from.
 */
export async function listBrowserChoices(opts: ListBrowsersOptions): Promise<BrowserChoice[]> {
  const home = opts.home ?? BROWSER_HOME;
  const configuredReal = opts.configured ? await realpathOr(opts.configured) : null;
  const defaultBinary = opts.defaultBinary !== undefined ? opts.defaultBinary : await clawboxChromium(home);

  const out: BrowserChoice[] = [{
    path: null,
    label: null,
    binary: defaultBinary,
    version: defaultBinary ? await versionOf(defaultBinary) : null,
    usable: !!defaultBinary,
    ...(defaultBinary ? {} : { reason: "missing" as const }),
    branded: false,
    inUse: opts.configured === null,
  }];
  out[0].branded = isBrandedChromeVersion(out[0].version);

  const seen = new Set<string>();
  let configuredListed = false;
  for (const { label, path: file } of opts.known ?? KNOWN_BROWSERS) {
    if (!(await isExecutableFile(file))) continue;
    const real = await realpathOr(file);
    if (seen.has(real)) continue;
    seen.add(real);
    const snap = await isSnapBuild(file);
    const version = snap ? null : await versionOf(file);
    const inUse = configuredReal !== null && configuredReal === real;
    if (inUse) configuredListed = true;
    out.push({
      path: file,
      label,
      binary: file,
      version,
      usable: !snap,
      ...(snap ? { reason: "snap" as const } : {}),
      branded: isBrandedChromeVersion(version),
      inUse,
    });
  }

  if (opts.configured && !configuredListed) {
    const present = await isExecutableFile(opts.configured);
    const snap = present && await isSnapBuild(opts.configured);
    const version = present && !snap ? await versionOf(opts.configured) : null;
    out.push({
      path: opts.configured,
      label: null,
      binary: opts.configured,
      version,
      usable: present && !snap,
      ...(!present ? { reason: "missing" as const } : snap ? { reason: "snap" as const } : {}),
      branded: isBrandedChromeVersion(version),
      inUse: true,
    });
  }
  return out;
}

/**
 * The folders Google Chrome opens when it is given no --user-data-dir, one per
 * channel (chrome_paths_linux.cc: `google-chrome` plus -beta, -unstable or
 * -canary). Since Chrome 136 branded Chrome refuses remote debugging on that
 * folder ("DevTools remote debugging requires a non-default data directory"):
 * it compares the folder it was given, symlinks resolved, with
 * ~/.config/<name>. Chromium and Chrome for Testing do not check
 * (remote_debugging_server.cc, GOOGLE_CHROME_BRANDING only), so ~/.config/chromium
 * stays usable.
 */
const CHROME_DEFAULT_DATA_DIRS = ["google-chrome", "google-chrome-beta", "google-chrome-unstable", "google-chrome-canary"];

/**
 * Is this Google Chrome's own default folder? A shared browser started there
 * never answers on its debugging port, so the assistant would lose it without
 * a word: the session list marks it unusable and the POST refuses it.
 */
export async function isChromeDefaultDataDir(dir: string, home = BROWSER_HOME): Promise<boolean> {
  // As Chrome sees it once it has made the folder: links resolved, so one not
  // made yet is read through the nearest part of its path that exists.
  let real = path.resolve(dir);
  for (let base = real, rest = ""; ;) {
    try {
      real = path.join(await fs.realpath(base), rest);
      break;
    } catch {
      const parent = path.dirname(base);
      if (parent === base) break;
      rest = path.join(path.basename(base), rest);
      base = parent;
    }
  }
  return CHROME_DEFAULT_DATA_DIRS.some((name) => real === path.join(home, ".config", name));
}

export interface BrowserSession {
  /** What the POST takes: null for ClawBox's own profile (the key removed), else the folder written. */
  path: string | null;
  /** The folder itself. */
  dir: string;
  /** By folder name, relative to ~/.config (`google-chrome`, `BraveSoftware/Brave-Browser`). */
  name: string;
  kind: "default" | "found" | "custom";
  /** False for a folder the launch rules refuse (a space or a quote in its path) or Google Chrome's default one. */
  usable: boolean;
  /** Set for Google Chrome's default folder, where Chrome allows no remote debugging. */
  reason?: "chrome_default_profile";
  /** A browser holds it now (its SingletonLock names a live browser). */
  open: boolean;
  /** Open with remote debugging: the port its DevToolsActivePort names and that answers. */
  debugPort: number | null;
  inUse: boolean;
}

/** Answers as a DevTools endpoint on this machine. */
async function devtoolsAnswers(port: number): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1500) });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Is a browser running on this profile now, and does it answer remote
 * debugging? Read, never acted on: Chromium's SingletonLock names its holder
 * as `<host>-<pid>` and a live browser is that pid (the launch script's own
 * rule, browser-clean-start.sh); a lock left by a browser that was killed, or
 * by a boot before this one, holds nothing. The port: DevToolsActivePort, the
 * file a browser started with remote debugging writes into its profile —
 * Chrome 158 writes it only for `--remote-debugging-port=0` (measured), so a
 * browser started on a fixed port is read from that browser's own command
 * line instead. Either is trusted only while that browser is open and the
 * port answers, since the file outlives the browser that wrote it.
 */
export async function inspectProfile(dir: string): Promise<{ open: boolean; debugPort: number | null }> {
  let pid: string | undefined;
  let open = false;
  try {
    const target = await fs.readlink(path.join(dir, "SingletonLock"));
    pid = /-(\d+)$/.exec(target)?.[1];
    if (pid) open = isBrowserExecutable(await fs.readlink(`/proc/${pid}/exe`));
  } catch {
    // No lock, or its pid is gone or not ours to read: not open.
  }
  if (!open) return { open, debugPort: null };
  // The port it was started on first; the file only for a browser that asked
  // for a port of its own choosing (=0), since after any other start it is
  // what an earlier one left behind.
  const candidates: number[] = [];
  let ownChoice = false;
  try {
    // As /proc shows a live Chromium: its argv rewritten into one spaced string.
    const argv = parseProcCmdline(await fs.readFile(`/proc/${pid}/cmdline`, "utf-8"));
    for (const arg of argv) {
      const m = /^--remote-debugging-port=(\d+)$/.exec(arg);
      if (m && Number(m[1]) === 0) ownChoice = true;
      const port = m ? normalizeCdpPort(m[1]) : null;
      if (port && !candidates.includes(port)) candidates.push(port);
    }
  } catch {
    // Gone meanwhile.
  }
  if (ownChoice) {
    try {
      const port = normalizeCdpPort((await fs.readFile(path.join(dir, "DevToolsActivePort"), "utf-8")).split("\n")[0]);
      if (port && !candidates.includes(port)) candidates.push(port);
    } catch {
      // Not written yet.
    }
  }
  for (const port of candidates) {
    if (await devtoolsAnswers(port)) return { open, debugPort: port };
  }
  return { open, debugPort: null };
}

/**
 * Chromium user-data folders: a directory with a `Local State` file at its root
 * AND a browser's own mark beside it — a `Default` profile folder or the
 * `Last Version` file. `Local State` alone is not enough: every Electron app
 * (an editor, a chat client) keeps one in ~/.config too, with its preferences
 * at the root and neither of those, and it is no session a browser can open.
 * Not the throwaway `scoped_dir…` profiles a headless driver leaves behind.
 */
async function isUserDataDir(dir: string): Promise<boolean> {
  if (path.basename(dir).startsWith("scoped_dir")) return false;
  const has = (name: string, kind: "isFile" | "isDirectory") =>
    fs.stat(path.join(dir, name)).then((s) => s[kind](), () => false);
  return (await has("Local State", "isFile")) && ((await has("Default", "isDirectory")) || (await has("Last Version", "isFile")));
}

/**
 * Every session the owner can pick: ClawBox's own profile first, then the
 * Chromium user-data folders in ~/.config — one level down, or two for a
 * vendor folder (`BraveSoftware/Brave-Browser`); symlinks are not followed —
 * and a configured folder that is none of these, as "custom".
 */
export async function listBrowserSessions(opts: { configured: string; home?: string }): Promise<BrowserSession[]> {
  const home = opts.home ?? BROWSER_HOME;
  const own = defaultProfileDir(home);
  const configRoot = path.join(home, ".config");
  const found: string[] = [];
  const subdirs = async (dir: string): Promise<string[]> => {
    try {
      return (await fs.readdir(dir, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => path.join(dir, e.name));
    } catch {
      return [];
    }
  };
  for (const dir of await subdirs(configRoot)) {
    if (dir === own) continue;
    if (await isUserDataDir(dir)) {
      found.push(dir);
      continue;
    }
    for (const inner of await subdirs(dir)) {
      if (await isUserDataDir(inner)) found.push(inner);
    }
  }
  found.sort();

  const session = async (dir: string, kind: BrowserSession["kind"]): Promise<BrowserSession> => {
    const chromeDefault = await isChromeDefaultDataDir(dir, home);
    return {
      path: kind === "default" ? null : dir,
      dir,
      name: dir.startsWith(`${configRoot}/`) ? dir.slice(configRoot.length + 1) : dir,
      kind,
      usable: normalizeProfileDir(dir, home) === dir && !chromeDefault,
      ...(chromeDefault ? { reason: "chrome_default_profile" as const } : {}),
      ...(await inspectProfile(dir)),
      inUse: opts.configured === dir,
    };
  };
  const out = [await session(own, "default")];
  for (const dir of found) out.push(await session(dir, "found"));
  if (opts.configured !== own && !found.includes(opts.configured)) out.push(await session(opts.configured, "custom"));
  return out;
}

/**
 * ClawBox Vault's extension folder, where scripts/lib/vault-extension.sh
 * looks, when it is complete (the vault builds it on every start); null
 * otherwise. Only stat()ed: nothing in the vault's folder is read here.
 */
export async function vaultExtensionDir(env: NodeJS.ProcessEnv = process.env, home = BROWSER_HOME): Promise<string | null> {
  const dir = env.CLAWBOX_VAULT_EXTENSION_DIR || path.join(env.CLAWBOX_VAULT_HOME || path.join(home, ".clawbox-vault"), "extension");
  for (const file of ["manifest.json", "build/background.js", "build/content.js", "build/popup.js", "popup.html"]) {
    try {
      if (!(await fs.stat(path.join(dir, file))).isFile()) return null;
    } catch {
      return null;
    }
  }
  return dir;
}

/**
 * The id Chromium gives an unpacked extension — loaded with --load-extension
 * or by hand with "Load unpacked" alike: the SHA-256 of its real absolute
 * path, first 32 hex digits spelled a–p. Measured against Chrome 158's own.
 */
export async function unpackedExtensionId(dir: string): Promise<string> {
  const hex = createHash("sha256").update(await realpathOr(dir)).digest("hex").slice(0, 32);
  return [...hex].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join("");
}

/** Whether the profile records the extension as installed (Default/Preferences, or Secure Preferences). */
export async function extensionInProfile(profileDir: string, id: string): Promise<boolean> {
  for (const file of ["Preferences", "Secure Preferences"]) {
    try {
      const prefs = JSON.parse(await fs.readFile(path.join(profileDir, "Default", file), "utf-8")) as { extensions?: { settings?: Record<string, unknown> } };
      if (prefs?.extensions?.settings && Object.prototype.hasOwnProperty.call(prefs.extensions.settings, id)) return true;
    } catch {
      // No profile yet, or not JSON: not installed there.
    }
  }
  return false;
}
