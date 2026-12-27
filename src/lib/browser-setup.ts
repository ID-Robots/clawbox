/**
 * What the owner DECIDES about the desktop browser: whether they have been
 * through its front door, whether opening the app opens Chromium, and where a
 * freshly started Chromium lands.
 *
 * All three live in data/config.json beside the coding agent's, ClawKeep's and
 * Memory Shard's flags — not in the sqlite store, which on this box only ever
 * held the OpenClaw integration switch and falls back to the same JSON file
 * under a prefixed key anyway.
 *
 * The start page is the one setting here that has to reach outside the web
 * server: Chromium is started by systemd, not by us, so the value is handed to
 * scripts/launch-browser.sh through ~/.cache/clawbox/browser.env — the same
 * mechanism start-vnc.sh already uses to tell that script which display to use.
 * That file is also where the owner names a browser of their own (profile, CDP
 * port, executable — src/lib/desktop-browser-config.ts), so writing the start
 * page keeps every other line of it as it was.
 */

import { randomUUID } from "crypto";
import fs from "fs/promises";
import path from "@/lib/runtime-path";
import { get as configGet, set as configSet } from "@/lib/config-store";
import { AGENT_ISOLATED_KEY, CDP_PORT_KEY, EXECUTABLE_KEY, PROFILE_DIR_KEY, browserEnvFile } from "@/lib/desktop-browser-config";

export const BROWSER_SETUP_CONFIG_KEY = "browser_setup_complete";
export const BROWSER_AUTO_OPEN_CONFIG_KEY = "browser_auto_open";
export const BROWSER_START_URL_CONFIG_KEY = "browser_start_url";

/** What Chromium opens with when the owner has not chosen anything — the same
 *  address scripts/launch-browser.sh falls back to, so the two agree. A blank
 *  page (owner's decision, 2026-09-15): the box's browser is driven by the
 *  agent and the owner, and neither needs a search engine loaded first. */
export const DEFAULT_START_URL = "about:blank";

/**
 * Has the owner been through the wizard?
 *
 * The explicit flag wins, for the reason Memory Shard's does: the wizard
 * switches things on as it goes, and a rule of `flag || working` would declare
 * setup finished at the step that installs Chromium and swap the last step for
 * the browser screen. Without a flag, a box whose browser was already linked
 * and installed has been set up by definition and must not be dragged through
 * onboarding by an update.
 *
 * `working` is the caller's fact, not a second probe: the manage route has
 * already asked whether Chromium is there and whether the link is on.
 */
export async function getBrowserSetupComplete(working: boolean): Promise<boolean> {
  const flag = await configGet(BROWSER_SETUP_CONFIG_KEY);
  if (typeof flag === "boolean") return flag;
  return working;
}

/** The stored flag as it is, `null` when the owner has never been asked —
 *  what the setup route answers with, since it has none of the facts the
 *  fallback above needs. */
export async function readBrowserSetupFlag(): Promise<boolean | null> {
  const flag = await configGet(BROWSER_SETUP_CONFIG_KEY);
  return typeof flag === "boolean" ? flag : null;
}

export async function setBrowserSetupComplete(done: boolean): Promise<boolean> {
  await configSet(BROWSER_SETUP_CONFIG_KEY, done);
  return done;
}

/** On unless the owner said otherwise: the app is the browser, and an app that
 *  shows a dead screen until you find a button is the thing this replaced. */
export async function getBrowserAutoOpen(): Promise<boolean> {
  return (await configGet(BROWSER_AUTO_OPEN_CONFIG_KEY)) !== false;
}

export async function setBrowserAutoOpen(enabled: boolean): Promise<boolean> {
  await configSet(BROWSER_AUTO_OPEN_CONFIG_KEY, enabled);
  return enabled;
}

/**
 * The owner's start page as a URL that is safe to hand to a shell.
 *
 * `about:blank` or http(s), nothing else — Chromium would happily open
 * `file:///etc/shadow` on the screen the agent can screenshot — and the
 * serialized form is what gets stored, so a stored value can never be a
 * half-typed address. `about:blank` is the one non-web page allowed: it loads
 * nothing, and it is the default. The single quote is percent-encoded because
 * the value is written into a single-quoted shell assignment, which nothing
 * else can escape.
 */
export function normalizeStartUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  if (trimmed.toLowerCase() === "about:blank") return "about:blank";
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  return parsed.toString().replace(/'/g, "%27");
}

export async function getBrowserStartUrl(): Promise<string> {
  return normalizeStartUrl(await configGet(BROWSER_START_URL_CONFIG_KEY)) ?? DEFAULT_START_URL;
}

/** `null` puts the default back rather than storing an empty address. */
export async function setBrowserStartUrl(url: string | null): Promise<string> {
  const next = url === null ? null : normalizeStartUrl(url);
  await configSet(BROWSER_START_URL_CONFIG_KEY, next ?? undefined);
  return next ?? DEFAULT_START_URL;
}

const START_URL_LINE_RE = /^\s*(?:export\s+)?CLAWBOX_BROWSER_START_URL=/;

/** What ClawBox writes at the top of the file, and recognises as its own on the next write. */
const HEADER_LINES = [
  "# Written by ClawBox — the Agent Browser app's Settings. Read by scripts/launch-browser.sh.",
  "# To use a browser of your own instead of ClawBox's, set any of these (they are kept",
  "# whenever ClawBox rewrites this file; an environment variable of the same name wins):",
  `#   ${PROFILE_DIR_KEY}=~/.config/my-browser-profile`,
  `#   ${CDP_PORT_KEY}=9222`,
  `#   ${EXECUTABLE_KEY}=/opt/google/chrome/chrome`,
  "# This browser is shared with the assistant. For a separate, hidden assistant browser:",
  `#   ${AGENT_ISOLATED_KEY}=1`,
];
const HEADER_SET = new Set(HEADER_LINES);

/**
 * The launch env file with its start page replaced and every other line — the
 * owner's own browser settings above all — kept exactly as it was written.
 */
export function launchEnvBody(existing: string, startUrl: string): string {
  const kept = existing
    .split(/\r?\n/)
    .filter((line) => !HEADER_SET.has(line) && !START_URL_LINE_RE.test(line));
  while (kept.length > 0 && kept[kept.length - 1].trim() === "") kept.pop();
  while (kept.length > 0 && kept[0].trim() === "") kept.shift();
  return [...HEADER_LINES, ...kept, `CLAWBOX_BROWSER_START_URL='${startUrl}'`].join("\n") + "\n";
}

/** The keys Settings → Browser may write: which browser, and which profile and port. */
export type BrowserChoiceKey = typeof EXECUTABLE_KEY | typeof PROFILE_DIR_KEY | typeof CDP_PORT_KEY;

const ASSIGNMENT_RE = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=/;

/**
 * The launch env file with each named key set (a value) or removed (null — the
 * default), every other line kept, and the start page last as always.
 *
 * Single-quoted, which both readers take literally (parseBrowserEnv and bash's
 * `source`); a value that could not survive that — a quote, a line break — is
 * refused here rather than written half-understood.
 */
export function launchEnvWithChoice(existing: string, changes: Partial<Record<BrowserChoiceKey, string | null>>, startUrl: string): string {
  const keys = Object.keys(changes);
  const kept = existing.split(/\r?\n/).filter((line) => {
    const m = ASSIGNMENT_RE.exec(line);
    return !(m && keys.includes(m[1]));
  });
  while (kept.length > 0 && kept[kept.length - 1].trim() === "") kept.pop();
  for (const [key, value] of Object.entries(changes)) {
    if (value === null || value === undefined) continue;
    if (/['\n\r\0]/.test(value)) throw new Error(`${key} cannot hold a quote or a line break`);
    kept.push(`${key}='${value}'`);
  }
  return launchEnvBody(kept.join("\n"), startUrl);
}

/**
 * Write the owner's pick of browser, profile or port into the launch env file
 * — read by the launch script at the browser's NEXT start, and by the web
 * server at once.
 *
 * Unlike the start page this is not best-effort: a pick that did not land must
 * be said, not shown as made. Written to a temporary file and renamed, so the
 * launch script never sources half of one.
 */
export function writeBrowserChoice(changes: Partial<Record<BrowserChoiceKey, string | null>>): Promise<void> {
  return oneEnvWriteAtATime(() => writeBrowserChoiceNow(changes));
}

// The launch env file is read, changed and written whole, by both writers
// here: one at a time, so each reads what the one before it wrote and two
// saves at once never drop each other's line.
let envWrites: Promise<unknown> = Promise.resolve();
function oneEnvWriteAtATime<T>(write: () => Promise<T>): Promise<T> {
  const run = envWrites.then(write);
  envWrites = run.catch(() => {});
  return run;
}

async function writeBrowserChoiceNow(changes: Partial<Record<BrowserChoiceKey, string | null>>): Promise<void> {
  const file = browserEnvFile();
  let existing = "";
  try {
    existing = await fs.readFile(file, "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
  }
  const body = launchEnvWithChoice(existing ?? "", changes, await getBrowserStartUrl());
  await fs.mkdir(path.dirname(file), { recursive: true });
  // A name of its own per write: two saves at once must not share one.
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(tmp, body, { mode: 0o600 });
    await fs.rename(tmp, file);
  } catch (err) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

/**
 * Hand the start page to the launch script.
 *
 * Best-effort on purpose: a browser that opens on Google instead of the
 * owner's start page is a smaller failure than a browser that refuses to
 * open, so a write that fails is logged and the launch goes ahead.
 *
 * A file that exists but cannot be READ is left alone rather than replaced:
 * rewriting it from nothing would drop the owner's own browser settings, and
 * a stale start page is the smaller loss.
 */
export function writeBrowserLaunchEnv(startUrl: string): Promise<void> {
  return oneEnvWriteAtATime(() => writeBrowserLaunchEnvNow(startUrl));
}

async function writeBrowserLaunchEnvNow(startUrl: string): Promise<void> {
  const file = browserEnvFile();
  try {
    let existing = "";
    try {
      existing = await fs.readFile(file, "utf-8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
    }
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, launchEnvBody(existing ?? "", startUrl), { mode: 0o600 });
  } catch (err) {
    console.warn("[browser] could not write the launch environment:", err instanceof Error ? err.message : err);
  }
}
