/**
 * Screenshots for a run's proof pack, taken by the BOX rather than the agent.
 *
 * A run that changed a screen should leave pictures of it, and until now the
 * only pictures were the ones the agent chose to take — some runs took none,
 * some took twenty of the wrong page. This module is the box's own camera: it
 * serves the run's folder with the same bounded loopback preview a run uses
 * (scripts/clawbox-preview.mjs), opens it in a headless Chromium of its own,
 * and writes a fixed, small set of pictures into the run's evidence folder.
 * When it cannot, it says why in one sentence instead of leaving a gap.
 *
 * THE RULES IT KEEPS, because it runs unattended on the settle path of a
 * finished run:
 *   - Never fatal: `captureProofScreens` never throws, and every way it ends
 *     is a result — pictures, or none with a reason, or some with a reason
 *     naming what is missing.
 *   - Bounded: one overall deadline (PROOF_SCREENS_DEADLINE_MS by default),
 *     at most MAX_PROOF_SHOTS pictures, a time bound on every navigation and
 *     every screenshot, and a size bound on every file.
 *   - The project's code only ever runs inside the run's sandbox. No sandbox,
 *     no preview: the box does not serve a project it cannot contain.
 *   - Its own processes only. The browser is launched here and closed here
 *     (never the browser route's shared handles), and the preview is ended by
 *     the PIDs it was started with — never by name, and never a process group
 *     this did not create.
 *   - Public-safe reasons. A reason may end up in a public pull-request
 *     summary, so it is built from fixed words, the preview's failure CODE and
 *     page paths taken from the project's own file names — never an error
 *     message, an absolute path or an address.
 */
import { spawn, type ChildProcess } from "child_process";
import fs from "fs";
import path from "@/lib/runtime-path";
import { findPlaywrightChromium } from "@/lib/cdp-probe";
import { chromiumSandboxArgs } from "@/lib/chromium-sandbox";
import { ensureArtifactsDir } from "@/lib/coding-agent-artifacts";
import type { DeliverableSandbox } from "@/lib/coding-deliverable-check";
import { recordShotNote } from "@/lib/coding-shot-notes";
import { logSafe } from "@/lib/log-safe";

type Browser = import("playwright").Browser;
type Page = import("playwright").Page;

/** One picture the box took. `name` is a file in the run's evidence folder. */
export interface ProofShot {
  name: string;
  page: string;
  viewport: "desktop" | "phone";
}

/** What the camera produced. `reason` is non-null whenever `shots` is empty. */
export interface ProofScreensResult {
  shots: ProofShot[];
  reason: string | null;
}

export interface ProofScreensInput {
  /** The run whose evidence folder receives the pictures. */
  runId: string;
  /** The run's working folder: what the preview serves. */
  directory: string;
  /** The files the run changed, relative to `directory`. */
  changedFiles: readonly string[];
  /** Absolute path of scripts/clawbox-preview.mjs. */
  previewScript: string;
  /** The run's own sandbox; null means the project's code cannot be run here. */
  sandbox: DeliverableSandbox | null;
  /** Argv the sandbox is launched through (low priority, a scope of its own). */
  prefix?: readonly string[];
  /** The overall bound; PROOF_SCREENS_DEADLINE_MS when absent. */
  deadlineMs?: number;
  /** The browser to launch; the box's own Playwright Chromium when absent. */
  executablePath?: string | null;
  /** Told of each picture as it is saved: a caller that stops waiting (cleanup is slow) still has them. */
  onShot?: (shot: ProofShot) => void;
}

/** The whole capture — preview start, browser start and every picture. */
export const PROOF_SCREENS_DEADLINE_MS = 180_000;

/** Three pages at two sizes. Past this it is a gallery, not proof. */
export const MAX_PROOF_SHOTS = 6;

/** Pages derived from the changed files, on top of the home page. */
export const MAX_PROOF_ROUTES = 2;

export const PROOF_VIEWPORTS: readonly {
  viewport: ProofShot["viewport"];
  width: number;
  height: number;
}[] = [
  { viewport: "desktop", width: 1280, height: 800 },
  { viewport: "phone", width: 390, height: 844 },
];

/** A dev server compiles a page on its first visit; on a small box that takes a while. */
const NAVIGATION_TIMEOUT_MS = 45_000;
/** A short, bounded chance for late requests to land before the picture. */
const SETTLE_TIMEOUT_MS = 3_000;
const SCREENSHOT_TIMEOUT_MS = 15_000;
const LAUNCH_TIMEOUT_MS = 30_000;
const CONTEXT_TIMEOUT_MS = 15_000;
const CLOSE_TIMEOUT_MS = 10_000;
/** How long the preview gets to tear itself down after SIGTERM. */
const PREVIEW_STOP_GRACE_MS = 5_000;
/** `exit` can come before the last stdout line; this is the grace for it. */
const PREVIEW_EXIT_GRACE_MS = 250;
/** The preview's own clock: it outlives the deadline a little, never by much. */
const PREVIEW_TTL_MARGIN_S = 60;
const MAX_DEADLINE_MS = 30 * 60_000;
/** A viewport-sized PNG is a few hundred kilobytes; this is a safety net. */
const MAX_SHOT_BYTES = 8 * 1024 * 1024;
/** The largest package.json the page hints read. */
const MAX_PACKAGE_JSON_BYTES = 1024 * 1024;
/** Longest stdout line kept while waiting for its newline. */
const MAX_LINE_CHARS = 4096;
const MAX_REASON_CHARS = 600;

/** The preview's own document roots, in its own order (BUILD_OUTPUTS there). */
const STATIC_OUTPUTS = ["dist", "build", "out", "public", "_site"];

/** The names this module writes, and the only ones it ever removes. */
const PROOF_SHOT_NAME_RE = /^proof-screen-\d{1,2}-(?:desktop|phone)\.png$/;

/** A route segment that is literal and safe to put in a URL as it is. */
const SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._~-]{0,99}$/;
const NEXT_PAGE_FILE_RE = /^(.+)\.(?:tsx|ts|jsx|js)$/;
const NOT_A_PAGE_RE = /\.(?:test|spec|stories|story|d)$/i;
const LOOPBACK_URL_RE = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})\/$/;
const FAILURE_CODE_RE = /^[a-z][a-z0-9_]{0,39}$/;

// ---------------------------------------------------------------------------
// Which pages
// ---------------------------------------------------------------------------

/** What the box knows about how the project is served, for the page mapping. */
export interface ProofPageHints {
  /** The project is a Next.js app: its package.json depends on `next`. */
  next: boolean;
  /**
   * The folder a STATIC preview serves, relative to the project ("" is the
   * project itself); null when the preview runs the project's own server.
   */
  staticRoot: string | null;
}

function segments(file: string): string[] | null {
  const parts = file.split(/[\\/]+/).filter((part) => part && part !== ".");
  if (!parts.length || parts.includes("..") || /^[\\/]/.test(file) || /^[A-Za-z]:/.test(file)) return null;
  return parts;
}

/** `app/(shop)/cart/page.tsx` → `/cart`; null for anything not plainly one page. */
function nextAppRoute(parts: readonly string[]): string | null {
  if (!/^page\.(?:tsx|ts|jsx|js)$/.test(parts[parts.length - 1])) return null;
  const out: string[] = [];
  for (const segment of parts.slice(0, -1)) {
    if (/^\(\.{1,3}\)/.test(segment)) return null; // an intercepting route
    if (/^\([A-Za-z0-9._-]+\)$/.test(segment)) continue; // a route group: not in the URL
    // [dynamic], @parallel and _private segments all fail this.
    if (!SEGMENT_RE.test(segment)) return null;
    out.push(segment);
  }
  return `/${out.join("/")}`;
}

/** `pages/blog/index.tsx` → `/blog`; null for api, _app, 404, dynamic and tests. */
function nextPagesRoute(parts: readonly string[]): string | null {
  const match = NEXT_PAGE_FILE_RE.exec(parts[parts.length - 1]);
  if (!match || NOT_A_PAGE_RE.test(match[1])) return null;
  const route = [...parts.slice(0, -1), match[1]];
  if (route[0] === "api") return null;
  if (route.length === 1 && (route[0] === "404" || route[0] === "500")) return null;
  if (route[route.length - 1] === "index") route.pop();
  if (!route.every((segment) => SEGMENT_RE.test(segment))) return null;
  return `/${route.join("/")}`;
}

/** A changed .html file under the static document root → its own URL path. */
function staticRoute(parts: readonly string[], root: string): string | null {
  const rootParts = root ? (segments(root) ?? []) : [];
  if (rootParts.some((part, i) => parts[i] !== part)) return null;
  const rest = parts.slice(rootParts.length);
  if (!rest.length || !/\.html?$/i.test(rest[rest.length - 1])) return null;
  if (!rest.every((segment) => SEGMENT_RE.test(segment)) || rest.includes("node_modules")) return null;
  if (/^index\.html?$/i.test(rest[rest.length - 1])) {
    const folders = rest.slice(0, -1);
    return folders.length ? `/${folders.join("/")}/` : "/";
  }
  return `/${rest.join("/")}`;
}

function routeFor(file: string, hints: ProofPageHints): string | null {
  const parts = segments(file);
  if (!parts) return null;
  if (hints.next) {
    const base = parts[0] === "src" ? 1 : 0;
    if (parts[base] === "app" && parts.length > base + 1) return nextAppRoute(parts.slice(base + 1));
    if (parts[base] === "pages" && parts.length > base + 1) return nextPagesRoute(parts.slice(base + 1));
  }
  if (hints.staticRoot !== null) return staticRoute(parts, hints.staticRoot);
  return null;
}

/**
 * The pages to photograph: always `/`, plus at most MAX_PROOF_ROUTES more
 * derived from the changed files when the mapping is OBVIOUS — a Next.js app/
 * or pages/ route with no dynamic segment, or a changed .html file in a
 * project the preview serves statically. Anything else — a component, a
 * stylesheet, a dynamic route that needs an id nobody knows — is seen through
 * the home page or not at all; guessing a URL would photograph a 404.
 *
 * Pure: the caller reads the hints from the disk (see `pageHints`).
 */
export function proofPages(changedFiles: readonly string[], hints: ProofPageHints): string[] {
  const pages = ["/"];
  for (const file of Array.isArray(changedFiles) ? changedFiles.slice(0, 5000) : []) {
    if (pages.length > MAX_PROOF_ROUTES) break;
    if (typeof file !== "string") continue;
    const route = routeFor(file.trim(), hints);
    if (route && !pages.includes(route)) pages.push(route);
  }
  return pages;
}

/** The hints `proofPages` needs, read from the project after its preview started. */
function pageHints(directory: string, mode: string | null): ProofPageHints {
  let next = false;
  let fd: number | null = null;
  try {
    // One descriptor, opened without following a link: the file checked is the
    // file read. A regular file only — a device (/dev/zero) reports size 0 and
    // never ends — and never more than the bound, however it grew meanwhile.
    fd = fs.openSync(/* turbopackIgnore: true */ path.join(directory, "package.json"), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(/* turbopackIgnore: true */ fd);
    if (stat.isFile() && stat.size <= MAX_PACKAGE_JSON_BYTES) {
      const buf = Buffer.alloc(MAX_PACKAGE_JSON_BYTES + 1);
      let got = 0;
      while (got < buf.length) {
        const n = fs.readSync(/* turbopackIgnore: true */ fd, buf, got, buf.length - got, null);
        if (n === 0) break;
        got += n;
      }
      if (got > MAX_PACKAGE_JSON_BYTES) throw new Error("package.json grew past its bound");
      const pkg = JSON.parse(buf.toString("utf8", 0, got)) as Record<string, unknown>;
      const has = (field: unknown): boolean =>
        Boolean(field && typeof field === "object" && Object.prototype.hasOwnProperty.call(field, "next"));
      next = has(pkg.dependencies) || has(pkg.devDependencies);
    }
  } catch {
    // No package.json, or not one this can read: not a Next.js app as far as we know.
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
  let staticRoot: string | null = null;
  if (mode === "static") {
    staticRoot = "";
    for (const candidate of STATIC_OUTPUTS) {
      if (fs.existsSync(path.join(directory, candidate, "index.html"))) {
        staticRoot = candidate;
        break;
      }
    }
  }
  return { next, staticRoot };
}

/** The preview's address, rebuilt from its port — or null when it is not plain loopback. */
export function loopbackPreviewUrl(raw: string | undefined): string | null {
  const match = LOOPBACK_URL_RE.exec(raw ?? "");
  if (!match) return null;
  const port = Number(match[1]);
  return port >= 1 && port <= 65535 ? `http://127.0.0.1:${port}/` : null;
}

// ---------------------------------------------------------------------------
// The preview
// ---------------------------------------------------------------------------

type PreviewAnswer =
  | { kind: "url"; url: string }
  | { kind: "failed"; code: string }
  | { kind: "refused" }
  | { kind: "exited" }
  | { kind: "error" };

interface Preview {
  child: ChildProcess | null;
  /** PREVIEW_PID as the script printed it. */
  pid: number | null;
  /** PREVIEW_MODE: command | static. */
  mode: string | null;
  /** Node has reaped the spawned child: its pid is no longer ours to signal. */
  exited: boolean;
  exitWaiters: (() => void)[];
}

function startPreview(input: ProofScreensInput, sandbox: DeliverableSandbox, ttlSeconds: number): {
  preview: Preview;
  answer: Promise<PreviewAnswer>;
} {
  const preview: Preview = { child: null, pid: null, mode: null, exited: false, exitWaiters: [] };
  const argv = [
    ...(input.prefix ?? []),
    sandbox.bin,
    ...sandbox.args,
    "node",
    input.previewScript,
    "--ttl",
    String(ttlSeconds),
  ];
  const answer = new Promise<PreviewAnswer>((resolve) => {
    let child: ChildProcess;
    try {
      child = spawn(argv[0], argv.slice(1), {
        cwd: input.directory,
        // The same cast the deliverable check carries: this repo's ProcessEnv
        // augmentation insists on NODE_ENV, which the sandbox env need not set.
        env: sandbox.env as NodeJS.ProcessEnv,
        stdio: ["ignore", "pipe", "pipe"] as const,
        detached: true,
      });
    } catch {
      resolve({ kind: "error" });
      return;
    }
    preview.child = child;
    const onLine = (line: string): void => {
      const [word, value] = line.trim().split(/\s+/, 2);
      if (word === "PREVIEW_PID") {
        const pid = Number(value);
        if (Number.isSafeInteger(pid) && pid > 1 && pid !== process.pid) preview.pid = pid;
      } else if (word === "PREVIEW_MODE") {
        preview.mode = value === "static" || value === "command" ? value : null;
      } else if (word === "PREVIEW_URL") {
        const url = loopbackPreviewUrl(value);
        resolve(url ? { kind: "url", url } : { kind: "refused" });
      } else if (word === "PREVIEW_FAILED") {
        resolve({ kind: "failed", code: value && FAILURE_CODE_RE.test(value) ? value : "unknown" });
      }
    };
    let pending = "";
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      pending += chunk;
      let newline = pending.indexOf("\n");
      while (newline >= 0) {
        onLine(pending.slice(0, newline));
        pending = pending.slice(newline + 1);
        newline = pending.indexOf("\n");
      }
      // A line this long is not the contract; holding it would only grow.
      if (pending.length > MAX_LINE_CHARS) pending = "";
    });
    // Drained and dropped: a dev server's logs go to stderr, and a pipe nobody
    // reads would block it once full. Raw logs are not proof anyway.
    child.stderr?.resume();
    child.on("error", () => resolve({ kind: "error" }));
    child.on("exit", () => {
      preview.exited = true;
      for (const wake of preview.exitWaiters.splice(0)) wake();
      setTimeout(() => resolve({ kind: "exited" }), PREVIEW_EXIT_GRACE_MS).unref?.();
    });
  });
  return { preview, answer };
}

function waitForExit(preview: Preview, ms: number): Promise<void> {
  if (preview.exited) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    preview.exitWaiters.push(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}

/**
 * Is any process still in process group `pgid`? Read from /proc (Linux); a
 * box without it answers false and the sweep below simply does not happen.
 */
function groupHasMembers(pgid: number): boolean {
  let entries: string[];
  try {
    entries = fs.readdirSync("/proc");
  } catch {
    return false;
  }
  for (const entry of entries) {
    if (!/^[0-9]+$/.test(entry)) continue;
    let stat: string;
    try {
      stat = fs.readFileSync(path.join("/proc", entry, "stat"), "utf8");
    } catch {
      continue; // Gone between the listing and the read.
    }
    // `pid (comm) state ppid pgrp …` — comm may hold spaces and brackets, so
    // the fields are counted from the LAST closing bracket.
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    if (Number(fields[2]) === pgid) return true;
  }
  return false;
}

/**
 * End the preview by the PIDs it was started with.
 *
 * SIGTERM to PREVIEW_PID first — the script tears down its own descendants by
 * pid — then to the spawned child when that is a different process (a launch
 * prefix that does not exec). Only while the child is unreaped: once Node has
 * reaped it, the numbers are free for the kernel to hand to somebody else.
 *
 * Then whatever is still in the child's process GROUP is ended with SIGKILL to
 * that group: the preview itself when it ignored SIGTERM, or a build it was
 * running when it was told to stop, which its own teardown does not reach. The
 * group is ours — `detached: true` created it for this child — and it is only
 * signalled while its leader is unreaped or while /proc shows a member in it:
 * a group number cannot be handed to anybody else while any process is in it.
 */
async function stopPreview(preview: Preview): Promise<void> {
  const child = preview.child;
  // No pid: the spawn itself failed, so nothing was started and nothing is waited for.
  if (!child || child.pid === undefined) return;
  const group = child.pid;
  if (!preview.exited) {
    if (preview.pid !== null) {
      try {
        process.kill(preview.pid, "SIGTERM");
      } catch {
        // Already gone.
      }
    }
    if (group !== preview.pid && !preview.exited) {
      try {
        child.kill("SIGTERM");
      } catch {
        // Already gone.
      }
    }
    await waitForExit(preview, PREVIEW_STOP_GRACE_MS);
  }
  if (preview.exited && !groupHasMembers(group)) return;
  try {
    process.kill(-group, "SIGKILL");
  } catch {
    if (!preview.exited) {
      try {
        child.kill("SIGKILL");
      } catch {
        // Already gone.
      }
    }
  }
}

// ---------------------------------------------------------------------------
// The capture
// ---------------------------------------------------------------------------

const EXPIRED: unique symbol = Symbol("expired");

interface Clock {
  readonly expired: () => boolean;
  /** `promise`, or EXPIRED when the overall deadline comes first. */
  race<T>(promise: Promise<T>): Promise<T | typeof EXPIRED>;
  /** A per-step timeout that never reaches past the overall deadline. */
  bound(ms: number): number;
  stop(): void;
}

function startClock(ms: number): Clock {
  const at = Date.now() + ms;
  let expired = false;
  let timer: NodeJS.Timeout | undefined;
  const fired = new Promise<typeof EXPIRED>((resolve) => {
    timer = setTimeout(() => {
      expired = true;
      resolve(EXPIRED);
    }, ms);
    timer.unref?.();
  });
  return {
    expired: () => expired,
    race: (promise) => Promise.race([promise, fired]),
    bound: (step) => Math.max(1, Math.min(step, at - Date.now())),
    stop: () => clearTimeout(timer),
  };
}

function limitText(ms: number): string {
  const seconds = Math.max(1, Math.round(ms / 1000));
  return seconds === 1 ? "1-second" : `${seconds}-second`;
}

function sentence(text: string): string {
  const one = text.length > MAX_REASON_CHARS ? `${text.slice(0, MAX_REASON_CHARS - 1)}…` : text;
  return /[.…]$/.test(one) ? one : `${one}.`;
}

function none(reason: string): ProofScreensResult {
  return { shots: [], reason: sentence(reason) };
}

/** Remove what an earlier capture for this run left, so the folder matches the result. */
function clearStaleShots(dir: string): void {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (!PROOF_SHOT_NAME_RE.test(name)) continue;
    try {
      fs.rmSync(path.join(dir, name), { force: true });
    } catch {
      // A folder by that name, or a file we may not remove: it is overwritten or left.
    }
  }
}

/** Written to a dotfile and renamed into place, so a listing never sees half a picture. */
function writeShot(dir: string, name: string, png: Buffer): boolean {
  const tmp = path.join(dir, `.${name}.${process.pid}.tmp`);
  try {
    fs.rmSync(tmp, { force: true });
    // 'wx': never through a link somebody left at the temp name.
    fs.writeFileSync(tmp, png, { flag: "wx", mode: 0o644 });
    fs.renameSync(tmp, path.join(dir, name));
    return true;
  } catch {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // Nothing more to do.
    }
    return false;
  }
}

function executableExists(file: string): boolean {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

async function capture(input: ProofScreensInput): Promise<ProofScreensResult> {
  const sandbox = input.sandbox;
  if (!sandbox) {
    return none("No screenshots: the box cannot run the project's code safely here (it has no sandbox to run it in)");
  }
  let dir: string;
  try {
    dir = ensureArtifactsDir(input.runId);
  } catch {
    return none("No screenshots: the run has no evidence folder to keep them in");
  }
  clearStaleShots(dir);

  const executablePath = input.executablePath ?? findPlaywrightChromium();
  if (!executablePath || !executableExists(executablePath)) {
    return none("No screenshots: no browser is installed on this box");
  }
  // The pages are the run's own code: they are opened only in a renderer
  // with Chromium's sandbox on. Where this host cannot start it
  // (chromium-sandbox.ts), no automatic screenshots rather than a renderer
  // running with the web server's privileges.
  if (chromiumSandboxArgs().length > 0) {
    return none("No screenshots: this host cannot run the browser's sandbox, so the box does not open the run's pages here");
  }
  let playwright: typeof import("playwright");
  try {
    playwright = await import("playwright");
  } catch {
    return none("No screenshots: the box's browser driver is not installed");
  }

  const deadlineMs =
    typeof input.deadlineMs === "number" && Number.isFinite(input.deadlineMs) && input.deadlineMs > 0
      ? Math.min(input.deadlineMs, MAX_DEADLINE_MS)
      : PROOF_SCREENS_DEADLINE_MS;
  const limit = limitText(deadlineMs);
  const clock = startClock(deadlineMs);
  const ttlSeconds = Math.min(3600, Math.ceil(deadlineMs / 1000) + PREVIEW_TTL_MARGIN_S);
  let preview: Preview | null = null;
  let launching: Promise<Browser> | null = null;
  try {
    const started = startPreview(input, sandbox, ttlSeconds);
    preview = started.preview;
    const answer = await clock.race(started.answer);
    if (answer === EXPIRED) return none(`No screenshots: the project did not start serving within the ${limit} limit`);
    if (answer.kind === "failed") return none(`No screenshots: the project could not be served (the preview failed with ${answer.code})`);
    if (answer.kind === "refused") {
      return none("No screenshots: the preview offered an address that is not this box's own loopback, so it was not opened");
    }
    if (answer.kind === "exited") return none("No screenshots: the preview stopped before it offered an address");
    if (answer.kind === "error") return none("No screenshots: the preview could not be started");
    const base = answer.url;
    const pages = proofPages(input.changedFiles, pageHints(input.directory, preview.mode));

    launching = playwright.chromium.launch({
      headless: true,
      // Playwright's default is off: asked for here, and checked above.
      chromiumSandbox: true,
      // The page is the run's own code, and this browser is not in the run's
      // sandbox: it reaches the preview's own address and nothing else. A
      // redirect, a request or a socket to any other service of this box, of
      // the owner's network or of the internet goes to a proxy that is not
      // there (the discard port), and WebRTC gets no way around it: the first
      // switch is the one the headless shell reads, the second full Chrome's.
      proxy: { server: "http://127.0.0.1:9", bypass: `<-loopback>,${new URL(base).host}` },
      args: ["--force-webrtc-ip-handling-policy=disable_non_proxied_udp", "--webrtc-ip-handling-policy=disable_non_proxied_udp"],
      executablePath,
      timeout: clock.bound(LAUNCH_TIMEOUT_MS),
    });
    let browser: Browser | typeof EXPIRED;
    try {
      browser = await clock.race(launching);
    } catch {
      return none("No screenshots: the box's browser could not be started");
    }
    if (browser === EXPIRED) return none(`No screenshots: the ${limit} limit was reached while the browser started`);

    const shots: ProofShot[] = [];
    const problems: string[] = [];
    const tabs = new Map<ProofShot["viewport"], Page>();
    const planned = Math.min(MAX_PROOF_SHOTS, pages.length * PROOF_VIEWPORTS.length);
    let cut = false;
    shooting: for (const [index, route] of pages.entries()) {
      for (const size of PROOF_VIEWPORTS) {
        if (shots.length >= MAX_PROOF_SHOTS) break shooting;
        if (clock.expired()) {
          cut = true;
          break shooting;
        }
        let tab = tabs.get(size.viewport);
        if (!tab) {
          const phone = size.viewport === "phone";
          const opening: Promise<Page> = browser
            .newContext({
              viewport: { width: size.width, height: size.height },
              deviceScaleFactor: 1,
              isMobile: phone,
              hasTouch: phone,
            })
            .then((context) => context.newPage());
          let opened: Page | typeof EXPIRED;
          try {
            opened = await clock.race(Promise.race([opening, rejectAfter(clock.bound(CONTEXT_TIMEOUT_MS))]));
          } catch {
            problems.push(`the ${size.viewport} view could not be opened`);
            continue;
          }
          if (opened === EXPIRED) {
            cut = true;
            break shooting;
          }
          tab = opened;
          tabs.set(size.viewport, tab);
        }
        let status: number | null;
        try {
          const response = await clock.race(
            tab.goto(new URL(route, base).toString(), { waitUntil: "load", timeout: clock.bound(NAVIGATION_TIMEOUT_MS) }),
          );
          if (response === EXPIRED) {
            cut = true;
            break shooting;
          }
          status = response ? response.status() : null;
        } catch {
          // A page that does not load is skipped at every size, with its reason.
          problems.push(`${route} did not load`);
          continue shooting;
        }
        if (status !== null && status >= 400) {
          problems.push(`${route} answered HTTP ${status}`);
          continue shooting;
        }
        await clock.race(tab.waitForLoadState("networkidle", { timeout: clock.bound(SETTLE_TIMEOUT_MS) }).catch(() => undefined));
        // Its own script took it elsewhere: what is on screen is the browser's error page.
        if (!tab.url().startsWith(base)) {
          problems.push(`${route} led away from the project's own pages`);
          continue shooting;
        }
        let png: Buffer | typeof EXPIRED;
        try {
          png = await clock.race(tab.screenshot({ type: "png", timeout: clock.bound(SCREENSHOT_TIMEOUT_MS) }));
        } catch {
          problems.push(`the ${size.viewport} screenshot of ${route} failed`);
          continue;
        }
        if (png === EXPIRED) {
          cut = true;
          break shooting;
        }
        if (png.length > MAX_SHOT_BYTES) {
          problems.push(`the ${size.viewport} screenshot of ${route} was too large to keep`);
          continue;
        }
        const name = `proof-screen-${index + 1}-${size.viewport}.png`;
        if (!writeShot(dir, name, png)) {
          problems.push(`the ${size.viewport} screenshot of ${route} could not be saved`);
          continue;
        }
        recordShotNote(
          dir,
          name,
          `The box's own ${size.viewport} screenshot (${size.width}x${size.height}) of ${route}, taken from the run's served preview.`,
        );
        const shot: ProofShot = { name, page: route, viewport: size.viewport };
        shots.push(shot);
        try {
          input.onShot?.(shot);
        } catch {
          // The caller's bookkeeping; the picture is saved either way.
        }
      }
    }
    if (cut) problems.unshift(`the ${limit} limit was reached after ${shots.length} of ${planned} screenshots`);
    if (!shots.length) return none(`No screenshots: ${problems.join("; ") || "no page could be captured"}`);
    if (!problems.length) return { shots, reason: null };
    return { shots, reason: sentence(`${shots.length} of ${planned} screenshots taken; missing: ${problems.join("; ")}`) };
  } finally {
    clock.stop();
    if (launching) {
      // Whenever the launch settles — even after the deadline let go of it —
      // the browser it produced is closed. Waited for, but not for ever.
      const closing = launching.then((browser) => browser.close()).catch(() => undefined);
      await Promise.race([closing, delay(CLOSE_TIMEOUT_MS)]);
    }
    if (preview) await stopPreview(preview);
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms).unref?.();
  });
}

function rejectAfter(ms: number): Promise<never> {
  return new Promise((_, reject) => {
    setTimeout(() => reject(new Error("timed out")), ms).unref?.();
  });
}

/**
 * Photograph what the run changed, with the box's own browser.
 *
 * Never throws. `shots` lists the pictures written into the run's evidence
 * folder as `proof-screen-<n>-<viewport>.png` (n is the page's place in the
 * list: `/` first), each with a note in the folder's shot notes. `reason` is
 * null only when every planned picture was taken; otherwise it is one short,
 * public-safe sentence saying what is missing and why.
 */
export async function captureProofScreens(input: ProofScreensInput): Promise<ProofScreensResult> {
  let result: ProofScreensResult;
  try {
    result = await capture(input);
  } catch (err) {
    console.warn("[proof-screens] capture failed: %s", logSafe(err instanceof Error ? err.message : String(err)));
    result = none("No screenshots: the box hit an unexpected error while taking them");
  }
  if (result.reason) {
    console.info("[proof-screens] %s screenshot(s); %s", String(result.shots.length), logSafe(result.reason));
  }
  return result;
}
