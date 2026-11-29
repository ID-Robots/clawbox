/**
 * What Settings → Browser offers the owner to pick from: the browsers on this
 * box. Read by `/setup-api/browser/setup` — its GET lists them, its POST takes
 * only a pick that is on this list, so a path typed into a request can never
 * become the executable systemd starts.
 *
 * The pick itself is the launch env file's CLAWBOX_BROWSER_EXECUTABLE
 * (src/lib/desktop-browser-config.ts): ClawBox's own Chromium is that key
 * REMOVED, so the launch script goes back to finding it the way it always did.
 *
 * Server-only (child_process). Nothing here starts, stops or touches a browser:
 * the one process run is `<browser> --version`.
 */
import { execFile } from "child_process";
import { constants as fsConstants } from "fs";
import fs from "fs/promises";
import { promisify } from "util";
import path from "./runtime-path";
import { findPlaywrightChromium } from "./cdp-probe";
import { BROWSER_HOME } from "./desktop-browser-config";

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
 * (is_snap_chromium_wrapper): not the snap, and not a small wrapper script
 * that hands over to it.
 */
export async function isSnapBuild(bin: string): Promise<boolean> {
  if (bin.startsWith("/snap/")) return true;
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
