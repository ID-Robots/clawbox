"use strict";
// The extra VNC screens registered on this box (TASK-3885), read in CommonJS
// for the two readers that cannot share a language: the WebSocket upgrade proxy
// in production-server.js (which never reaches Next.js) and the Next routes
// (src/lib/vnc-screens.ts imports this file, so there is ONE validator).
//
// One small JSON file per running screen, in ~/.cache/clawbox/screens/<id>.json.
// WHOEVER STARTS A SCREEN writes its file and removes it when the screen ends;
// ClawBox only reads. The format is documented in docs/agents/browser.md.
//
// Everything a file names ends up as a port this server connects to, or a file
// whose content it hands to a signed-in person, so nothing in it is believed
// until it has been checked: the id's alphabet, integer ports in the
// unprivileged range that are not one of ClawBox's own services, the folder
// and the file owned by the server's user and not writable by anybody else, a
// password file that is a regular file of that user, and neither the folder, a
// screen's file nor a password file itself a symlink. A file that fails is
// skipped; it is never an error for the others.
//
// This file is in the server build (src/lib/vnc-screens.ts imports it), so
// `path` comes from ./runtime-path.js and every fs call carries a
// turbopackIgnore hint: Turbopack turns an fs call whose path it can only
// partly resolve into a glob over the project — `data/` included, where a
// coding run's venv symlink fails the build (TASK-1102, runtime-path.js).

/* eslint-disable @typescript-eslint/no-require-imports */
const fs = require("fs");
const os = require("os");
const path = require("./runtime-path.js");

/** The box's own screen, always first, and never a file in the folder. */
const MAIN_SCREEN_ID = "main";

const ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const DISPLAY_RE = /^:[0-9]{1,3}$/;
const MIN_PORT = 1024;
const MAX_PORT = 65535;
const MAX_FILE_BYTES = 4096;
const MAX_LABEL_CHARS = 40;
const MAX_PASSWORD_FILE_BYTES = 512;
const MAX_PASSWORD_CHARS = 128;
// VNC authentication keys its challenge with the first eight characters of the
// password and ignores the rest, so no more than that is ever handed out.
const VNC_PASSWORD_CHARS = 8;
const MAX_SCREENS = 16;

/**
 * ClawBox's own services: the web server, the terminal, the gateway, the
 * browser's debugging port, the VNC server and websockify of the main screen,
 * the vault, the local models. A screen's file may not point the server at
 * any of them. The names beside are the environment variables that move them.
 */
const OWN_PORTS = [80, 443, 3000, 3005, 3006, 4000, 4796, 5900, 5901, 6080, 8080, 8081, 8880, 9119, 11434, 18789, 18800, 18801];
const OWN_PORT_ENV = ["PORT", "HTTPS_PORT", "GATEWAY_PORT", "TERMINAL_WS_PORT", "NOVNC_WS_PORT", "VNC_PORT", "VNC_WS_PORT", "CLAWBOX_BROWSER_CDP_PORT"];

/**
 * @typedef {object} Screen
 * @property {string} id
 * @property {string} label
 * @property {string} display
 * @property {number} vncPort
 * @property {number} cdpPort
 * @property {string | null} passwordFile
 * @property {number | null} until epoch milliseconds, or null
 */

/** The folder the files live in: the server's user's own cache. */
function screensDir(env = process.env) {
  return env.CLAWBOX_SCREENS_DIR || path.join(os.homedir(), ".cache", "clawbox", "screens");
}

function ownPorts(env, reserved) {
  const ports = new Set(OWN_PORTS);
  for (const key of OWN_PORT_ENV) {
    const n = Number(env[key]);
    if (Number.isInteger(n)) ports.add(n);
  }
  for (const n of reserved) ports.add(n);
  return ports;
}

const isPort = (n) => Number.isInteger(n) && n >= MIN_PORT && n <= MAX_PORT;

/** Owned by the server's user (any user where the platform has no uids). */
function ownedByServer(st) {
  return typeof process.getuid !== "function" || st.uid === process.getuid();
}

/** Owned by the server's user and writable by nobody else. */
function trusted(st) {
  return ownedByServer(st) && (st.mode & 0o022) === 0;
}

/**
 * The text of a file the server is willing to read: opened without following a
 * symlink, judged on the descriptor it will read from (no check-then-use
 * race), a regular file of the server's user, and small.
 * @param {string} file
 * @param {number} maxBytes
 * @param {boolean} strictMode the file must not be writable by group or others
 * @returns {string | null}
 */
function readTrusted(file, maxBytes, strictMode) {
  let fd = null;
  try {
    // O_NONBLOCK: opening a FIFO must not hold the server up before fstat refuses it.
    fd = fs.openSync(/* turbopackIgnore: true */ file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const st = fs.fstatSync(/* turbopackIgnore: true */ fd);
    if (!st.isFile() || st.size > maxBytes || !(strictMode ? trusted(st) : ownedByServer(st))) return null;
    return fs.readFileSync(/* turbopackIgnore: true */ fd, "utf-8");
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(/* turbopackIgnore: true */ fd); } catch { /* already closed */ }
    }
  }
}

/** A password file path that is absolute and is, itself, a regular file of the server's user (not a link). */
function passwordFileOk(file) {
  if (typeof file !== "string" || file.length === 0 || file.length > 512 || file.includes("\0") || !path.isAbsolute(file)) return false;
  try {
    const st = fs.lstatSync(/* turbopackIgnore: true */ file);
    return st.isFile() && !st.isSymbolicLink() && ownedByServer(st);
  } catch {
    return false;
  }
}

/** One file's screen, or null when anything about it is not as documented. */
function readScreenFile(dir, id, now, blocked) {
  const text = readTrusted(path.join(dir, `${id}.json`), MAX_FILE_BYTES, true);
  if (text === null) return null;
  let data;
  try { data = JSON.parse(text); } catch { return null; }
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  // The file names its screen, and the name is the file's: one is never the other's alias.
  if (data.id !== id) return null;
  if (typeof data.label !== "string") return null;
  const label = data.label.trim();
  if (label.length === 0 || label.length > MAX_LABEL_CHARS || /[\u0000-\u001f\u007f]/.test(label)) return null;
  if (typeof data.display !== "string" || !DISPLAY_RE.test(data.display)) return null;
  const { vncPort, cdpPort } = data;
  if (!isPort(vncPort) || !isPort(cdpPort) || vncPort === cdpPort) return null;
  if (blocked.has(vncPort) || blocked.has(cdpPort)) return null;
  let passwordFile = null;
  if (data.passwordFile !== undefined && data.passwordFile !== null) {
    if (!passwordFileOk(data.passwordFile)) return null;
    passwordFile = data.passwordFile;
  }
  let until = null;
  if (data.until !== undefined && data.until !== null) {
    if (typeof data.until !== "string") return null;
    until = Date.parse(data.until);
    if (!Number.isFinite(until)) return null;
    // Past its end the file is a leftover of a screen that is gone.
    if (until <= now) return null;
  }
  return { id, label, display: data.display, vncPort, cdpPort, passwordFile, until };
}

/**
 * The screens the folder registers, in id order. Never throws: a folder that is
 * missing, linked, not the server's or writable by others is an empty list.
 * @param {{ dir?: string, env?: Record<string, string | undefined>, now?: number, reservedPorts?: number[] }} [options]
 *   `reservedPorts`: ports of the box's own services the caller knows and this
 *   file does not (the main screen's browser port as the owner configured it).
 * @returns {Screen[]}
 */
function readScreens(options = {}) {
  const env = options.env || process.env;
  const dir = options.dir || screensDir(env);
  const now = options.now === undefined ? Date.now() : options.now;
  try {
    const st = fs.lstatSync(/* turbopackIgnore: true */ dir);
    if (!st.isDirectory() || !trusted(st)) return [];
  } catch {
    return [];
  }
  let names;
  try { names = fs.readdirSync(/* turbopackIgnore: true */ dir); } catch { return []; }
  const blocked = ownPorts(env, options.reservedPorts || []);
  const screens = [];
  for (const name of names.sort()) {
    if (!name.endsWith(".json")) continue;
    const id = name.slice(0, -".json".length);
    if (!ID_RE.test(id) || id === MAIN_SCREEN_ID) continue;
    const screen = readScreenFile(dir, id, now, blocked);
    if (!screen) continue;
    // Two screens cannot share a port: the second would show the first's picture under its own name.
    if (screens.some((s) => [s.vncPort, s.cdpPort].some((p) => p === screen.vncPort || p === screen.cdpPort))) continue;
    screens.push(screen);
    if (screens.length >= MAX_SCREENS) break;
  }
  return screens;
}

/**
 * One registered screen by the id a client named, or null. The id is matched
 * against the folder's own list, never used to build a path.
 * @param {unknown} id
 * @param {Parameters<typeof readScreens>[0]} [options]
 * @returns {Screen | null}
 */
function findScreen(id, options) {
  if (typeof id !== "string" || !ID_RE.test(id)) return null;
  return readScreens(options).find((s) => s.id === id) || null;
}

/**
 * A screen's VNC password, read from its password file now, or null when it has
 * none (or the file stopped being a file the server trusts). x11vnc's own
 * format: the first line, cut to the eight characters VNC authentication uses;
 * a `__BEGIN_VIEWONLY__` section after it is ignored.
 * The only caller is the route that hands it to a person allowed to watch.
 * @param {Screen} screen
 * @returns {string | null}
 */
function screenPassword(screen) {
  if (!screen.passwordFile || !passwordFileOk(screen.passwordFile)) return null;
  const text = readTrusted(screen.passwordFile, MAX_PASSWORD_FILE_BYTES, false);
  if (text === null) return null;
  const first = text.split(/\r?\n/, 1)[0];
  if (!first || first === "__BEGIN_VIEWONLY__" || first.length > MAX_PASSWORD_CHARS) return null;
  return first.slice(0, VNC_PASSWORD_CHARS);
}

module.exports = { MAIN_SCREEN_ID, readScreens, findScreen, screenPassword, screensDir };
