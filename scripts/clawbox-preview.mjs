#!/usr/bin/env node
/**
 * Serve a coding run's own work on a loopback port, so the review pass can LOOK
 * at it.
 *
 * WHY THIS EXISTS. A run works in a git worktree, not in the running app, and
 * the box's own web server owns port 80 and must not be disturbed. Until now
 * the review pass had no rendered page to open at all, so it reviewed the diff
 * and reported on code it had never seen. This is the missing half: one command
 * that turns the folder into a URL the device browser can be pointed at.
 *
 * WHAT IT GUARANTEES, because a review pass is unattended:
 *   - The port is ALWAYS ephemeral and ALWAYS on 127.0.0.1. There is no --port
 *     flag: binding 0 is what makes "never port 80, never the LAN" structural
 *     rather than a rule somebody has to remember.
 *   - The build is capped (--build-timeout). A project whose build never
 *     returns fails the preview instead of hanging the review for ever.
 *   - It stops by itself (--ttl). A pass that crashes, is stopped or simply
 *     forgets leaves nothing listening: the clock is inside this process, not
 *     in the caller's good intentions.
 *   - Its children stay attached to the CALLER on purpose. The browser route
 *     only opens a loopback port whose listeners are all the live run's own —
 *     in its process group, descended from it, or inside its systemd scope —
 *     and work in its folder (src/lib/coding-local-preview.ts). A server that
 *     double-forked away from the run on a box without scopes would print a URL
 *     the device then refuses to open. Teardown walks /proc for descendants and
 *     signals those by pid, never the group — the group is the caller's, and
 *     may be the run itself.
 *
 * HOW IT DECIDES WHAT TO DO
 *   command mode — the project declares how to start itself (clawbox.json
 *     `start`, or a `dev`/`start` npm script). The command chooses its own port
 *     however it likes and this DISCOVERS it by reading the listening sockets of
 *     the command's own descendants, which is the only approach that works for
 *     every dev server without knowing its flags.
 *     ONE CASE IT DOES NOT LEAVE TO THE COMMAND: a manifest that names a fixed
 *     `port` which is already taken. That is every INSTALLED app — its live
 *     server holds the port, and the copy a run works in names the same one,
 *     so the start died on EADDRINUSE and the pass had no preview (seen on
 *     every app of an owner's Store; one run's lesson for the next was "stop
 *     that app PID first", which is the owner's running app). The copy is
 *     moved instead: the port is rewritten to a spare one in the command, or
 *     in the package script it runs (`bun run serve` → the `serve` script),
 *     and PORT is set for a server that reads it. A command that names the
 *     port nowhere this can see fails at once with `port_in_use`, saying so;
 *     and when no spare port can be had at all, with `no_spare_port`.
 *   static mode — no start command. An existing build script is run once
 *     (bounded), and the first build output folder that exists, or the project
 *     itself, is served by the tiny static server below.
 *
 * OUTPUT CONTRACT (stdout, one fact per line):
 *   PREVIEW_PID <pid>          this process — stop it with `kill <pid>`
 *   PREVIEW_MODE <mode>        command | static
 *   PREVIEW_URL <url>          the address to open
 *   PREVIEW_FAILED <code> …    could not serve; exits non-zero
 *   PREVIEW_STOPPED <reason>   ttl | signal
 * Everything else — build output, the command's own logs — goes to stderr.
 *
 * Plain ESM run by the box's own Node, like scripts/terminal-server.mjs: no
 * dependencies, because it runs inside a run's worktree where npm install may
 * never have happened.
 */
import { spawn, execFile } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);

/**
 * The ClawBox app styles' font URLs (/fonts/app-styles/…, src/lib/app-styles.ts)
 * are the box's own origin's, which serves the kit; on this port they would
 * 404. A folder without such a file gets the kit's, from the checkout this
 * script sits in, so the preview paints the fonts the box will.
 */
const KIT_URL = "/fonts/app-styles/";
const KIT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "public", "fonts", "app-styles");

/** The real path of a /fonts/app-styles/… file in the kit, or null. */
async function kitFile(rel) {
  const clean = path.posix.normalize(rel);
  if (!clean.startsWith(KIT_URL)) return null;
  try {
    const kit = await fsp.realpath(KIT_DIR);
    const real = await fsp.realpath(path.join(kit, clean.slice(KIT_URL.length)));
    return real.startsWith(kit + path.sep) && (await fsp.stat(real)).isFile() ? real : null;
  } catch {
    return null;
  }
}

const DEFAULTS = {
  ttl: 900,
  buildTimeout: 300,
  startTimeout: 90,
};

/** Build output folders, in the order a project is likely to mean them. */
const BUILD_OUTPUTS = ["dist", "build", "out", "public", "_site"];

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".txt": "text/plain; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".wasm": "application/wasm",
};

function say(line) {
  process.stdout.write(`${line}\n`);
}

function log(line) {
  process.stderr.write(`[preview] ${line}\n`);
}

function fail(code, detail) {
  say(`PREVIEW_FAILED ${code} ${detail}`);
  return 1;
}

function parseArgs(argv) {
  const opts = { dir: process.cwd(), ...DEFAULTS, build: true };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      const value = argv[i + 1];
      i += 1;
      return value;
    };
    if (arg === "--dir") opts.dir = next() ?? opts.dir;
    else if (arg === "--ttl") opts.ttl = Number(next());
    else if (arg === "--build-timeout") opts.buildTimeout = Number(next());
    else if (arg === "--start-timeout") opts.startTimeout = Number(next());
    else if (arg === "--no-build") opts.build = false;
    else if (arg === "--help" || arg === "-h") opts.help = true;
    else return { error: `unknown argument ${arg}` };
  }
  for (const key of ["ttl", "buildTimeout", "startTimeout"]) {
    if (!Number.isFinite(opts[key]) || opts[key] <= 0) return { error: `--${key} must be a positive number of seconds` };
  }
  // An unattended preview that could outlive the review it serves is the leak
  // this clock exists to prevent; an hour is already generous for either.
  if (opts.ttl > 3600) opts.ttl = 3600;
  return opts;
}

const USAGE = [
  "Usage: node clawbox-preview.mjs [--dir <folder>] [--ttl <seconds>] [--build-timeout <seconds>]",
  "                                [--start-timeout <seconds>] [--no-build]",
  "",
  "Serves the folder (or starts its own dev server) on an ephemeral 127.0.0.1 port",
  "and prints PREVIEW_URL. Stops itself after --ttl seconds; `kill <PREVIEW_PID>` ends it sooner.",
].join("\n");

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/** How this project says it starts itself, or how to make something to serve. */
function decidePlan(dir) {
  const manifest = readJson(path.join(dir, "clawbox.json"));
  const pkg = readJson(path.join(dir, "package.json"));
  const scripts = pkg && typeof pkg.scripts === "object" && pkg.scripts ? pkg.scripts : {};

  if (manifest && typeof manifest.start === "string" && manifest.start.trim()) {
    const port = Number.isInteger(manifest.port) && manifest.port >= 1024 && manifest.port <= 65535 ? manifest.port : null;
    return { mode: "command", command: manifest.start.trim(), source: "clawbox.json start", port };
  }
  if (typeof scripts.dev === "string") {
    return { mode: "command", command: "npm run dev", source: "package.json dev script" };
  }
  if (typeof scripts.start === "string") {
    return {
      mode: "command",
      command: "npm run start",
      source: "package.json start script",
      // `start` on a built project serves whatever `build` last produced, so the
      // build has to have happened; `dev` compiles as it serves and needs none.
      build: typeof scripts.build === "string" ? "npm run build" : null,
    };
  }
  return {
    mode: "static",
    build: typeof scripts.build === "string" ? "npm run build" : null,
    source: typeof scripts.build === "string" ? "package.json build script" : "the folder as it is",
  };
}

/** Is something already listening on this loopback port? */
function portBusy(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    const done = (busy) => { socket.destroy(); resolve(busy); };
    socket.setTimeout(800, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

/** A spare loopback port, the OS's to choose. */
function sparePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

/** `from` as a whole number in a command line: `-p 4401`, `:4401`, `PORT=4401` — never part of `14401` or `4401.5`. */
function portToken(from) {
  return new RegExp(`(?<![\\d.])${from}(?![\\d.]\\d|\\d)`, "g");
}

/**
 * The start command moved from port `from` to port `to`: in the command's own
 * text when it names the port, else in the package script it runs (`bun run
 * serve`, `npm start`, `yarn dev`, `pnpm serve`). Null when the port is named
 * in neither — the copy then cannot be moved by rewriting.
 */
function retargetCommand(dir, command, from, to) {
  if (portToken(from).test(command)) return { command: command.replace(portToken(from), String(to)), via: "the start command" };
  const run = /^(?:bun|npm|pnpm|yarn)(?:\s+run)?\s+([A-Za-z0-9:._-]+)\s*$/.exec(command.trim());
  if (!run) return null;
  const pkg = readJson(path.join(dir, "package.json"));
  const script = pkg && typeof pkg.scripts === "object" && pkg.scripts ? pkg.scripts[run[1]] : null;
  if (typeof script !== "string" || !portToken(from).test(script)) return null;
  return { command: script.replace(portToken(from), String(to)), via: `package.json's "${run[1]}" script` };
}

/** `node_modules/.bin` of the folder and of the folders above it, nearest first: what a package runner puts on PATH. */
function binDirs(dir) {
  const out = [];
  let at = dir;
  for (let i = 0; i < 8; i += 1) {
    out.push(path.join(at, "node_modules", ".bin"));
    const up = path.dirname(at);
    if (up === at) break;
    at = up;
  }
  return out;
}

/** Run one shell command in the folder, bounded. Output goes to stderr. */
function runBounded(dir, command, timeoutMs, label) {
  return new Promise((resolve) => {
    log(`${label}: ${command}`);
    const child = spawn("sh", ["-c", command], { cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
    const relay = (chunk) => process.stderr.write(chunk);
    child.stdout.on("data", relay);
    child.stderr.on("data", relay);
    // The flag is set BEFORE the kill, because killing the build makes it
    // close with a null code — and "the build exited with null" is exactly the
    // wrong thing to tell a review pass that ran out of build time.
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      log(`${label} exceeded ${Math.round(timeoutMs / 1000)}s — stopping it`);
      void killTree(child.pid);
    }, timeoutMs);
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ ok: false, error: err.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ ok: code === 0 && !timedOut, code, timedOut });
    });
  });
}

/** Every process descended from `root`, `root` included. */
async function descendants(root) {
  const children = new Map();
  let names;
  try {
    names = await fsp.readdir("/proc");
  } catch {
    return new Set([root]);
  }
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    let stat;
    try {
      stat = await fsp.readFile(`/proc/${name}/stat`, "utf8");
    } catch {
      continue;
    }
    // The comm field is parenthesised and may itself contain spaces or ')',
    // so the fields after it are read from the LAST ')'.
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(/\s+/);
    const ppid = Number(fields[1]);
    if (!Number.isInteger(ppid)) continue;
    const list = children.get(ppid) ?? [];
    list.push(Number(name));
    children.set(ppid, list);
  }
  const out = new Set([root]);
  const queue = [root];
  while (queue.length) {
    for (const pid of children.get(queue.shift()) ?? []) {
      if (out.has(pid)) continue;
      out.add(pid);
      queue.push(pid);
    }
  }
  return out;
}

/**
 * SIGTERM, then SIGKILL, to a command's own process tree — never to the process
 * GROUP, which belongs to the coding run that started this (see the header).
 */
async function killTree(root) {
  if (!root) return;
  const pids = [...await descendants(root)].reverse();
  for (const signal of ["SIGTERM", "SIGKILL"]) {
    let alive = false;
    for (const pid of pids) {
      try {
        process.kill(pid, signal);
        alive = true;
      } catch {
        // already gone
      }
    }
    if (!alive || signal === "SIGKILL") return;
    await new Promise((r) => { setTimeout(r, 1500); });
  }
}

/** The loopback ports the command's own processes are listening on. */
async function listeningPorts(pids) {
  let stdout;
  try {
    ({ stdout } = await exec("ss", ["-H", "-ltnp"], { timeout: 3000, maxBuffer: 512 * 1024 }));
  } catch {
    return [];
  }
  const ports = [];
  for (const line of stdout.split("\n")) {
    const owners = [...line.matchAll(/pid=(\d+)/g)].map((m) => Number(m[1]));
    if (!owners.some((pid) => pids.has(pid))) continue;
    // Local Address:Port is the 4th column of `ss -ltn`, minus the header.
    const columns = line.trim().split(/\s+/);
    const local = columns[3] ?? "";
    const port = Number(local.slice(local.lastIndexOf(":") + 1));
    // Below 1024 cannot be one of ours (this runs unprivileged) and is exactly
    // what must never be reported as a preview address.
    if (Number.isInteger(port) && port >= 1024) ports.push(port);
  }
  return [...new Set(ports)].sort((a, b) => a - b);
}

/** Wait for the started command to listen somewhere, or give up. */
async function discoverPort(rootPid, deadline) {
  while (Date.now() < deadline) {
    const ports = await listeningPorts(await descendants(rootPid));
    if (ports.length) return ports[0];
    await new Promise((r) => { setTimeout(r, 500); });
  }
  return null;
}

/** Serve `root` read-only on an ephemeral loopback port. */
function serveStatic(root) {
  const server = http.createServer(async (req, res) => {
    const send = (status, body, type = "text/plain; charset=utf-8") => {
      res.writeHead(status, { "content-type": type, "cache-control": "no-store" });
      res.end(body);
    };
    if (req.method !== "GET" && req.method !== "HEAD") return send(405, "Method not allowed");
    let rel;
    try {
      rel = decodeURIComponent(new URL(req.url, "http://127.0.0.1").pathname);
    } catch {
      return send(400, "Bad request");
    }
    // Resolved and then contained: a request path is a caller's string, and the
    // only thing that may be served is what is actually inside the folder.
    const target = path.resolve(root, `.${path.posix.normalize(rel)}`);
    if (target !== root && !target.startsWith(root + path.sep)) return send(403, "Forbidden");
    // The folder's own file wins; one it lacks under /fonts/app-styles/ is the kit's.
    const kit = await fsp.stat(target).then(() => null, () => kitFile(rel));
    let file = kit ?? target;
    try {
      const stat = await fsp.stat(file);
      if (stat.isDirectory()) file = path.join(file, "index.html");
      const real = await fsp.realpath(file);
      if (real !== kit && real !== root && !real.startsWith(root + path.sep)) return send(403, "Forbidden");
      const body = await fsp.readFile(real);
      const type = MIME[path.extname(real).toLowerCase()] ?? "application/octet-stream";
      res.writeHead(200, { "content-type": type, "content-length": body.length, "cache-control": "no-store" });
      res.end(req.method === "HEAD" ? undefined : body);
    } catch {
      send(404, `Not found: ${rel}`);
    }
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    // Port 0 on loopback: the ephemeral high port is the OS's to choose, and
    // there is no code path here that can bind anything else.
    server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port }));
  });
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.error) {
    log(opts.error);
    log(USAGE);
    return fail("bad_argument", opts.error);
  }
  if (opts.help) {
    say(USAGE);
    return 0;
  }

  let dir;
  try {
    dir = await fsp.realpath(opts.dir);
  } catch {
    return fail("no_folder", `${opts.dir} does not exist`);
  }

  say(`PREVIEW_PID ${process.pid}`);
  const plan = decidePlan(dir);
  log(`serving ${dir} — ${plan.mode} mode, from ${plan.source}`);

  let child = null;
  let server = null;
  let stopped = false;
  const shutdown = async (reason) => {
    if (stopped) return;
    stopped = true;
    say(`PREVIEW_STOPPED ${reason}`);
    server?.close();
    await killTree(child?.pid);
  };
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.on(signal, () => { void shutdown("signal").then(() => process.exit(0)); });
  }

  if (plan.build && opts.build) {
    const built = await runBounded(dir, plan.build, opts.buildTimeout * 1000, "build");
    if (!built.ok) {
      return fail(
        built.timedOut ? "build_timeout" : "build_failed",
        built.timedOut
          ? `the build did not finish within ${opts.buildTimeout}s (raise --build-timeout, or use --no-build)`
          : `the build failed (${built.error ?? `exit ${built.code}`}) — its output is above`,
      );
    }
  }

  if (plan.mode === "command") {
    let command = plan.command;
    let env = process.env;
    // The manifest's fixed port, already taken: the installed app's own
    // server, almost always. This copy goes on a spare port (see the header).
    if (plan.port && await portBusy(plan.port)) {
      let spare;
      try {
        spare = await sparePort();
      } catch (err) {
        // Said as a PREVIEW_FAILED line like every other way this ends: an
        // unhandled rejection printed neither a URL nor a failure, and the
        // run waiting on one of them saw nothing.
        return fail("no_spare_port", `port ${plan.port} from clawbox.json is already in use and no spare port could be had (${err instanceof Error ? err.message : String(err)})`);
      }
      const moved = retargetCommand(dir, plan.command, plan.port, spare);
      if (!moved) {
        return fail(
          "port_in_use",
          `port ${plan.port} from clawbox.json is already in use — most likely by the installed app itself, which is the owner's and must stay up — and "${plan.command}" does not name the port, so this copy cannot be moved off it. Start your copy on a spare port yourself, and never stop the process that holds ${plan.port}.`,
        );
      }
      log(`port ${plan.port} is in use (the installed app's own server stays up); this copy starts on ${spare}, moved in ${moved.via}`);
      command = moved.command;
      env = { ...process.env, PORT: String(spare), PATH: [...binDirs(dir), process.env.PATH ?? ""].join(path.delimiter) };
    }
    log(`starting: ${command}`);
    child = spawn("sh", ["-c", command], { cwd: dir, env, stdio: ["ignore", "pipe", "pipe"] });
    const relay = (chunk) => process.stderr.write(chunk);
    child.stdout.on("data", relay);
    child.stderr.on("data", relay);
    let exited = null;
    child.on("close", (code) => { exited = code; });
    const port = await discoverPort(child.pid, Date.now() + opts.startTimeout * 1000);
    if (!port) {
      await killTree(child.pid);
      return fail(
        exited === null ? "no_port" : "start_failed",
        exited === null
          ? `${plan.command} did not listen on a port within ${opts.startTimeout}s — its output is above`
          : `${plan.command} exited with ${exited} before it listened — its output is above`,
      );
    }
    say(`PREVIEW_MODE command`);
    say(`PREVIEW_URL http://127.0.0.1:${port}/`);
  } else {
    let root = dir;
    for (const candidate of BUILD_OUTPUTS) {
      const abs = path.join(dir, candidate);
      if (fs.existsSync(path.join(abs, "index.html"))) { root = abs; break; }
    }
    try {
      ({ server } = await serveStatic(root));
    } catch (err) {
      return fail("no_listener", `could not open a loopback port (${err.message})`);
    }
    say(`PREVIEW_MODE static`);
    say(`PREVIEW_URL http://127.0.0.1:${server.address().port}/`);
    log(`document root: ${root}`);
  }

  // Deliberately not unref'd: this timer IS the preview's lifetime, and a
  // process that slipped out of it early would take the URL with it.
  await new Promise((resolve) => {
    setTimeout(resolve, opts.ttl * 1000);
    if (child) child.on("close", resolve);
  });
  await shutdown(child && child.exitCode !== null ? "command_exited" : "ttl");
  return 0;
}

main().then((code) => process.exit(code), (err) => {
  log(err?.stack ?? String(err));
  process.exit(fail("crashed", err?.message ?? "unknown error"));
});
