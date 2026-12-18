#!/usr/bin/env node
// ClawBox trial pool agent (TASK-3117, epic TASK-3116).
//
// A pool VM waits for its owner: tunnel up → a ready ping every 60 s → a 25 s
// long-poll for a claim → the claim applied on this box → an ack to the portal.
// Then the VM belongs to its owner: it keeps the ready ping going with state
// "claimed", reports the owner's first desktop (the journey event) once the
// web server leaves the request for it, and long-polls for a new sign-in link
// the portal issues the owner (TASK-3657). While the owner has no password,
// the claim long-poll goes on for a fresh one-time login (SPEC section 3a).
//
// The contract is docs/trial-vm SPEC sections 0-3 and the portal's routes under
// /api/portal/trial-pool/ (ready, claim, claim-ack, journey, login-refresh and
// its ack); see `PORTAL`.
//
// Runs as root from the root-owned copy scripts/trial/build-image.sh installs
// (/usr/local/libexec/clawbox/trial/pool-agent.mjs), started by
// clawbox-trial-pool.path once /etc/clawbox/trial.env exists. Root, so the
// portal's bearer secret never reaches the clawbox account (trial.env is root
// 0600 and the unit reads it with EnvironmentFile=). The claim reaches the web
// server as a root-owned file in /run/clawbox-trial, which the clawbox account
// can read but never write; POST /setup-api/trial/apply (loopback) applies it.
//
// trial.env (written by the portal when it creates the VM):
//   CLAWBOX_TRIAL_SECRET=<bearer>       required
//   CLAWBOX_TRIAL_VM_ID=<id>            required
//   CLAWBOX_TRIAL_PORTAL=<https>        the portal's origin (default https://clawbox.com)
//
// Logs never carry the bearer, the login token or the ClawBox AI token, nor a
// response body (it could carry them); ids are shortened.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

/** The portal contract, in one place. */
export const PORTAL = {
  readyPath: "/api/portal/trial-pool/ready",
  claimPath: "/api/portal/trial-pool/claim",
  ackPath: "/api/portal/trial-pool/claim-ack",
  journeyPath: "/api/portal/trial-pool/journey",
  /** A claimed VM's long-poll for a new sign-in link (TASK-3657), and its ack. */
  loginRefreshPath: "/api/portal/trial-pool/login-refresh",
  loginRefreshAckPath: "/api/portal/trial-pool/login-refresh/ack",
};

export const DEFAULTS = {
  portalUrl: "https://clawbox.com",
  localUrl: "http://127.0.0.1",
  applyPath: "/setup-api/trial/apply",
  tunnelPath: "/setup-api/trial/tunnel",
  reloginPath: "/setup-api/trial/relogin",
  loginRefreshPath: "/setup-api/trial/login-refresh",
  tunnelUrlFile: "/home/clawbox/clawbox/data/cloudflared/tunnel.url",
  buildInfoFile: "/home/clawbox/clawbox/.next/build-info.json",
  desktopMarker: "/home/clawbox/clawbox/data/trial-desktop-reached",
  claimDir: "/run/clawbox-trial",
  claimFile: "claim.json",
  boxTunnelFile: "box-tunnel.json",
  reloginFile: "relogin.json",
  claimedMarker: "/var/lib/clawbox/trial-claimed",
  /** Read by clawbox-setup and clawbox-gateway (the drop-in clawbox-trial-clawai.conf). */
  clawaiEnvFile: "/var/lib/clawbox/trial-clawai.env",
  checkoutDir: "/home/clawbox/clawbox",
  readyIntervalMs: 60_000,
  /** How long a switch to the named tunnel may take before the quick one is reported. */
  namedWaitMs: 90_000,
  /** How often a claimed box looks for the owner's first desktop. */
  journeyCheckMs: 1_000,
  claimWaitSeconds: 25,
  requestTimeoutMs: 15_000,
  tunnelRetryMs: 3_000,
  minClaimSpacingMs: 1_000,
  backoffBaseMs: 1_000,
  backoffMaxMs: 60_000,
  refusedBackoffMaxMs: 300_000,
  ackAttempts: 8,
  /** The web server's ClawBox AI preparation (a plugin install and a gateway restart). */
  prepareTimeoutMs: 300_000,
  /** Tries while the web server is not answering yet (it was just restarted); an answered failure is tried twice. */
  prepareAttempts: 10,
  ackBackoffMaxMs: 10_000,
  /** How long the portal waits for a re-login's claim-ack (SPEC section 3a). */
  reloginAnswerMs: 60_000,
  /**
   * The apply and the ack together, from the claim in hand: under the unit's
   * TimeoutStopSec=180 with room to spare. An ack still unanswered then is
   * kept in the marker and sent again by `runClaimed`, after a restart too.
   */
  settleDeadlineMs: 150_000,
  /**
   * How long after the claim the claim file (with its ClawBox AI token) is kept
   * for a sign-in the box has not taken to its end: the box gives it up 30 min
   * after the claim (TRIAL_CLAWAI_RETRY_MS in the apply route), plus a sign-in
   * still running then. Past it the file goes, whatever the box answers.
   */
  clawaiReplayMs: 40 * 60_000,
  /** A login refresh's hand-over to the web server and its ack together (TASK-3657): under TimeoutStopSec=180. */
  loginRefreshSettleMs: 75_000,
  /** Hand-overs while the web server gives no answer. */
  loginRefreshAttempts: 3,
};

const ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const TOKEN_RE = /^[A-Za-z0-9_-]{32,256}$/;
const CLAWAI_TOKEN_RE = /^claw_[A-Za-z0-9_-]{8,512}$/;
const CLAWAI_TIERS = new Set(["free", "flash", "pro"]);
const TUNNEL_URL_RE = /^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.(?:trycloudflare\.com|clawbox\.tech)$/;
const LOCALE_RE = /^[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]{2,8})?$/;
const SHA_RE = /^[0-9a-f]{7,40}$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const SHA256_HEX_RE = /^[0-9a-fA-F]{64}$/;
/** An error code the web server answered, passed on in an ack; anything else is `http_<status>`. */
const CODE_RE = /^[a-z][a-z0-9_]{0,63}$/;

/** A string the pattern matches: `RegExp.test` would stringify anything else. */
function matches(re, value) {
  return typeof value === "string" && re.test(value);
}

/** First characters of an id, enough to follow it through a log. */
export function short(id) {
  return typeof id === "string" ? `${id.slice(0, 8)}…` : "?";
}

/** The agent's settings from the unit's environment, or why it cannot run. */
export function readConfig(env) {
  const secret = (env.CLAWBOX_TRIAL_SECRET || "").trim();
  const vmId = (env.CLAWBOX_TRIAL_VM_ID || "").trim();
  if (!secret) return { ok: false, error: "CLAWBOX_TRIAL_SECRET is missing from trial.env" };
  if (/\s/.test(secret)) return { ok: false, error: "CLAWBOX_TRIAL_SECRET has whitespace in it" };
  if (!ID_RE.test(vmId)) return { ok: false, error: "CLAWBOX_TRIAL_VM_ID is missing or not an id" };
  let portalUrl = (env.CLAWBOX_TRIAL_PORTAL || DEFAULTS.portalUrl).trim().replace(/\/+$/, "");
  try {
    const url = new URL(portalUrl);
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) throw new Error("bad");
    portalUrl = url.origin + url.pathname.replace(/\/+$/, "");
  } catch {
    return { ok: false, error: "CLAWBOX_TRIAL_PORTAL is not an https URL" };
  }
  return { ok: true, config: { secret, vmId, portalUrl } };
}

export function validTunnelUrl(value) {
  return typeof value === "string" && TUNNEL_URL_RE.test(value);
}

/** Exponential backoff with full jitter, capped. `attempt` counts from 1. */
export function backoffMs(attempt, { baseMs = DEFAULTS.backoffBaseMs, maxMs = DEFAULTS.backoffMaxMs, random = Math.random } = {}) {
  const ceiling = Math.min(maxMs, baseMs * 2 ** Math.min(Math.max(attempt, 1) - 1, 20));
  return Math.max(baseMs, Math.round(ceiling * (0.5 + random() / 2)));
}

/** A claim the box will apply, or null. Only the fields the box uses survive. */
export function parseClaim(body, now = Date.now()) {
  const c = body && typeof body === "object" && body.claim && typeof body.claim === "object" ? body.claim : body;
  if (!c || typeof c !== "object") return null;
  if (!matches(ID_RE, c.claimId) || !matches(ID_RE, c.journeyId)) return null;
  if (!matches(TOKEN_RE, c.loginToken)) return null;
  const expires = typeof c.loginTokenExpiresAt === "string" ? Date.parse(c.loginTokenExpiresAt) : NaN;
  if (!Number.isFinite(expires) || expires <= now) return null;
  const claim = {
    claimId: c.claimId,
    journeyId: c.journeyId,
    loginToken: c.loginToken,
    loginTokenExpiresAt: new Date(expires).toISOString(),
  };
  if (c.clawaiToken !== undefined && c.clawaiToken !== null && c.clawaiToken !== "") {
    if (!matches(CLAWAI_TOKEN_RE, c.clawaiToken)) return null;
    claim.clawaiToken = c.clawaiToken;
    if (CLAWAI_TIERS.has(c.clawaiTier)) claim.clawaiTier = c.clawaiTier;
  }
  // ClawKeep's own credential for the owner's portal account: a ClawBox AI token's format.
  if (c.clawkeepToken !== undefined && c.clawkeepToken !== null && c.clawkeepToken !== "") {
    if (!matches(CLAWAI_TOKEN_RE, c.clawkeepToken)) return null;
    claim.clawkeepToken = c.clawkeepToken;
  }
  const owner = {};
  if (c.owner && typeof c.owner === "object") {
    if (typeof c.owner.name === "string" && c.owner.name.trim()) owner.name = c.owner.name.trim().slice(0, 120);
    if (typeof c.owner.email === "string" && /^[^\s@]{1,64}@[^\s@]{1,190}$/.test(c.owner.email.trim())) owner.email = c.owner.email.trim();
    if (matches(LOCALE_RE, c.owner.locale)) owner.locale = c.owner.locale;
  }
  if (Object.keys(owner).length) claim.owner = owner;
  return claim;
}

/**
 * A new sign-in link the portal issued for this claimed VM (TASK-3657), or
 * null: `{claimId, refreshId, loginTokenSha256, loginTokenExpiresAt}`. Only
 * the token's SHA-256 travels; the web server checks the claim and the expiry's
 * bound again (`refreshTrialLogin`).
 */
export function parseLoginRefresh(body, now = Date.now()) {
  if (!body || typeof body !== "object") return null;
  if (!matches(ID_RE, body.claimId) || !matches(ID_RE, body.refreshId)) return null;
  if (!matches(SHA256_HEX_RE, body.loginTokenSha256)) return null;
  const expires = typeof body.loginTokenExpiresAt === "string" ? Date.parse(body.loginTokenExpiresAt) : NaN;
  if (!Number.isFinite(expires) || expires <= now) return null;
  return {
    claimId: body.claimId,
    refreshId: body.refreshId,
    loginTokenSha256: body.loginTokenSha256.toLowerCase(),
    loginTokenExpiresAt: new Date(expires).toISOString(),
  };
}

/** A small clawbox-owned file, read by root: no link anywhere on its path, no
 *  FIFO, a regular file of at most `max` bytes. Null otherwise. */
function readSmallFile(file, max) {
  let fd;
  try {
    if (fs.realpathSync(file) !== path.resolve(file)) return null;
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > max) return null;
    const buf = Buffer.alloc(max);
    const n = fs.readSync(fd, buf, 0, max, 0);
    return buf.subarray(0, n).toString("utf-8");
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** The tunnel's public URL from run-tunnel.sh's record, or null. Nothing but a
 *  tunnel URL ever leaves this function. */
export function readTunnelUrl(file) {
  const url = readSmallFile(file, 512)?.trim() ?? null;
  return validTunnelUrl(url) ? url : null;
}

/** The commit the served build was made from (`.next/build-info.json`), or null. */
export function readBuildSha(file) {
  try {
    const commit = JSON.parse(readSmallFile(file, 65_536) ?? "null")?.commit;
    return matches(SHA_RE, commit) ? commit : null;
  } catch {
    return null;
  }
}

function groupId(name) {
  try {
    for (const line of fs.readFileSync("/etc/group", "utf-8").split("\n")) {
      const [group, , gid] = line.split(":");
      if (group === name && /^\d+$/.test(gid ?? "")) return Number(gid);
    }
  } catch {
    /* below */
  }
  return null;
}

/** The claim, root-owned in a root-owned directory the web server may read. */
export function writeClaimFile(dir, file, claim, gid = groupId("clawbox")) {
  if (gid === null) throw new Error("no clawbox group");
  fs.mkdirSync(dir, { recursive: true, mode: 0o750 });
  fs.chownSync(dir, 0, gid);
  fs.chmodSync(dir, 0o750);
  const target = path.join(dir, file);
  const tmp = path.join(dir, `.${file}.${process.pid}.tmp`);
  fs.rmSync(tmp, { force: true });
  fs.writeFileSync(tmp, JSON.stringify(claim), { mode: 0o640, flag: "wx" });
  fs.chownSync(tmp, 0, gid);
  fs.chmodSync(tmp, 0o640);
  fs.renameSync(tmp, target);
}

/**
 * ClawBox AI on a trial VM talks to the portal that minted its token, never the
 * production one the box defaults to: the overrides every ClawBox AI caller
 * already reads (device-info, device-start/poll and the connect page, usage,
 * and the /api/ai base the gateway's provider, images, speech and embeddings
 * use), all on the portal's origin.
 */
export function clawaiEnvFor(portalUrl) {
  const origin = new URL(portalUrl).origin;
  return [
    `CLAWBOX_AI_PROXY_URL=${origin}/api/ai`,
    `CLAWBOX_AI_DEVICE_INFO_URL=${origin}/api/clawbox-ai/device-info`,
    `CLAWBOX_AI_DEVICE_START_URL=${origin}/api/clawbox-ai/device-start`,
    `CLAWBOX_AI_DEVICE_POLL_URL=${origin}/api/clawbox-ai/device-poll`,
    `CLAWBOX_AI_VERIFICATION_URL=${origin}/portal/connect`,
    `CLAWBOX_AI_USAGE_URL=${origin}/api/portal/usage`,
    "",
  ].join("\n");
}

/** Writes the file (root, 0644) when it does not say that already; true when it changed. */
export function writeClawaiEnv(file, portalUrl) {
  const content = clawaiEnvFor(portalUrl);
  if (readSmallFile(file, 4096) === content) return false;
  // The services' note goes first: an agent stopped after the new file and
  // before the restarts must not find a note that says the same (A, B, A).
  fs.rmSync(clawaiEnvActiveFile(file), { force: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.rmSync(tmp, { force: true });
  fs.writeFileSync(tmp, content, { mode: 0o644, flag: "wx" });
  fs.chmodSync(tmp, 0o644);
  fs.renameSync(tmp, file);
  return true;
}

/** Where the agent notes that the services were restarted onto the file's contents. */
export function clawaiEnvActiveFile(file) {
  return `${file}.active`;
}

/** Were the services restarted after the file said what it says now? */
export function clawaiEnvActive(file, portalUrl) {
  const content = clawaiEnvFor(portalUrl);
  return readSmallFile(file, 4096) === content && readSmallFile(clawaiEnvActiveFile(file), 4096) === content;
}

/** Where the agent notes that it is changing the file and has not restarted the services onto it yet. */
export function clawaiEnvPendingFile(file) {
  return `${file}.pending`;
}

export function markClawaiEnvActive(file, portalUrl) {
  const target = clawaiEnvActiveFile(file);
  const tmp = `${target}.${process.pid}.tmp`;
  fs.rmSync(tmp, { force: true });
  fs.writeFileSync(tmp, clawaiEnvFor(portalUrl), { mode: 0o644, flag: "wx" });
  fs.renameSync(tmp, target);
}

/**
 * Write the ClawBox AI endpoints file and restart the services onto it (`main`,
 * before the first ready ping); true when it restarted them. The services have
 * the file's contents only once they were restarted after it was written: the
 * note (`markClawaiEnvActive`) is kept apart from the file itself and written
 * only after both restarts ENDED well — the gateway's waited for, not queued
 * (`--no-block` said only that a job was submitted) — so an agent stopped
 * between them, or a restart that failed (it throws), restarts them on its
 * next start. Not on a claimed VM whose file is unchanged (an agent from
 * before the note, an update): no claim is taken there any more, and the
 * owner's services are not restarted for it — unless this agent changed the
 * file and was stopped before both restarts returned: the pending note
 * (`clawaiEnvPendingFile`), written before the file changes and removed only
 * after the restarts, says so.
 */
export function activateClawaiEnv(file, portalUrl, claimedMarker, run = execFileSync) {
  const pendingFile = clawaiEnvPendingFile(file);
  if (readSmallFile(file, 4096) !== clawaiEnvFor(portalUrl)) {
    // Replaced, never written through: a link in its place is not followed.
    const tmp = `${pendingFile}.${process.pid}.tmp`;
    fs.rmSync(tmp, { force: true });
    fs.writeFileSync(tmp, "", { mode: 0o644, flag: "wx" });
    fs.renameSync(tmp, pendingFile);
  }
  const changed = writeClawaiEnv(file, portalUrl);
  const pending = fs.existsSync(pendingFile);
  const active = clawaiEnvActive(file, portalUrl);
  if (changed || pending || (!active && !fs.existsSync(claimedMarker))) {
    run("systemctl", ["try-restart", "clawbox-setup.service"], { stdio: "ignore", timeout: 120_000 });
    // Its job ends once the old gateway stopped (TimeoutStopSec=330) and
    // gateway-pre-start.sh ran and the gateway was started with this
    // environment (TimeoutStartSec=600): systemd's own limits, then a margin.
    run("systemctl", ["try-restart", "clawbox-gateway.service"], { stdio: "ignore", timeout: 990_000 });
    markClawaiEnvActive(file, portalUrl);
    fs.rmSync(pendingFile, { force: true });
    return true;
  }
  if (!active) {
    try { markClawaiEnvActive(file, portalUrl); } catch { /* noted on a later start */ }
  }
  return false;
}

function readVersion(checkoutDir) {
  try {
    const version = JSON.parse(readSmallFile(path.join(checkoutDir, "package.json"), 65_536) ?? "null")?.version;
    return typeof version === "string" && /^[0-9A-Za-z.+-]{1,64}$/.test(version) ? version : null;
  } catch {
    return null;
  }
}

/** The real dependencies; tests hand in their own. */
export function systemDeps(config, overrides = {}) {
  const o = { ...DEFAULTS, ...overrides };
  return {
    config,
    options: o,
    fetch: globalThis.fetch,
    log: (line) => console.log(`[trial-pool] ${line}`),
    now: () => Date.now(),
    // The abort listener goes with the timer: a claimed VM sleeps on the same
    // signal every second, and listeners left behind would pile up.
    sleep: (ms, signal) => new Promise((resolve) => {
      if (signal?.aborted) return resolve();
      const onAbort = () => { clearTimeout(timer); resolve(); };
      const timer = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, ms);
      signal?.addEventListener("abort", onAbort, { once: true });
    }),
    isClaimed: () => fs.existsSync(o.claimedMarker),
    readClaimed: () => {
      try {
        return JSON.parse(fs.readFileSync(o.claimedMarker, "utf-8"));
      } catch {
        return null;
      }
    },
    // A new file renamed over the old: a write that fails (a full disk)
    // leaves the previous marker whole, never a truncated one.
    markClaimed: (record) => {
      fs.mkdirSync(path.dirname(o.claimedMarker), { recursive: true });
      const tmp = `${o.claimedMarker}.${process.pid}.tmp`;
      try {
        fs.writeFileSync(tmp, `${JSON.stringify(record)}\n`, { mode: 0o644 });
        fs.renameSync(tmp, o.claimedMarker);
      } catch (err) {
        try { fs.rmSync(tmp, { force: true }); } catch { /* the marker's own error is the one */ }
        throw err;
      }
    },
    readTunnelUrl: () => readTunnelUrl(o.tunnelUrlFile),
    writeClaim: (claim) => writeClaimFile(o.claimDir, o.claimFile, claim),
    removeClaim: () => fs.rmSync(path.join(o.claimDir, o.claimFile), { force: true }),
    writeBoxTunnel: (boxTunnel) => writeClaimFile(o.claimDir, o.boxTunnelFile, boxTunnel),
    removeBoxTunnel: () => fs.rmSync(path.join(o.claimDir, o.boxTunnelFile), { force: true }),
    writeRelogin: (relogin) => writeClaimFile(o.claimDir, o.reloginFile, relogin),
    removeRelogin: () => fs.rmSync(path.join(o.claimDir, o.reloginFile), { force: true }),
    desktopReached: () => readSmallFile(o.desktopMarker, 256) !== null,
    version: () => readVersion(o.checkoutDir),
    sha: () => readBuildSha(o.buildInfoFile),
  };
}

async function request(deps, url, { method = "POST", body, bearer, timeoutMs, signal } = {}) {
  const timeout = AbortSignal.timeout(timeoutMs ?? deps.options.requestTimeoutMs);
  const headers = { Accept: "application/json" };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (bearer) headers.Authorization = `Bearer ${bearer}`;
  return deps.fetch(url, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: "manual",
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
}

/** Does the tunnel at `url` reach this box's web server? */
async function tunnelAnswers(deps, url, signal) {
  try {
    const res = await request(deps, `${url}/login`, { method: "GET", signal });
    return res.status >= 200 && res.status < 400;
  } catch {
    return false;
  }
}

/** Wait until the tunnel's URL is recorded and reaches this box's web server; `meanwhile` runs between looks. */
async function waitForTunnel(deps, signal, meanwhile) {
  let said = false;
  while (!signal.aborted) {
    const url = deps.readTunnelUrl();
    if (url && (await tunnelAnswers(deps, url, signal))) return url;
    if (!said) {
      deps.log("waiting for the tunnel to come up");
      said = true;
    }
    if (meanwhile && !signal.aborted) await meanwhile();
    await deps.sleep(deps.options.tunnelRetryMs, signal);
  }
  return null;
}

function retryable(status) {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

/**
 * The claimed marker as this process last settled it. The file is the durable
 * copy; when it cannot be written (a full disk), the live process still has
 * the record, reports from it, and writes the file again until it can.
 */
const settledRecords = new WeakMap();

function saveClaimed(deps, record) {
  const entry = { record, persisted: false };
  settledRecords.set(deps, entry);
  try {
    deps.markClaimed(record);
    entry.persisted = true;
  } catch (err) {
    deps.log(`could not record the claim: ${err?.code || err?.name || "error"}`);
  }
  return entry.persisted;
}

function claimedRecord(deps) {
  return settledRecords.get(deps)?.record ?? deps.readClaimed();
}

function claimedAlready(deps) {
  return settledRecords.has(deps) || deps.isClaimed();
}

/** A marker the file does not hold yet, written again (`runClaimed`, each ready interval). */
function persistClaimed(deps) {
  const entry = settledRecords.get(deps);
  if (!entry || entry.persisted) return;
  try {
    deps.markClaimed(entry.record);
    entry.persisted = true;
    deps.log("the claim is recorded");
  } catch {
    /* tried again next interval */
  }
}

/**
 * One try at the claim's ack, `{vmId, claimId, ok, error?, timings}`:
 * "acked" when the portal took it, "refused" when it answered for good (a 409:
 * too late), "retry" otherwise. A login refresh's ack goes the same way to its
 * own path (`what` names it in the log).
 */
async function sendAck(deps, body, timeoutMs, { path = PORTAL.ackPath, what = "ack" } = {}) {
  const { config } = deps;
  try {
    const res = await request(deps, `${config.portalUrl}${path}`, {
      bearer: config.secret,
      body: { vmId: config.vmId, ...body },
      ...(timeoutMs ? { timeoutMs } : {}),
    });
    if (res.ok) return "acked";
    deps.log(`${what} answered HTTP ${res.status}`);
    return retryable(res.status) ? "retry" : "refused";
  } catch (err) {
    deps.log(`${what} failed: ${err?.name || "error"}`);
    return "retry";
  }
}

const LOGIN_REFRESH_ACK = { path: PORTAL.loginRefreshAckPath, what: "login refresh ack" };

/**
 * One login refresh (TASK-3657): handed to the web server, which replaces the
 * record's login hash and expiry under the trial lock, then acked to the
 * portal, `{vmId, refreshId, ok, error?}`. No answer from the web server (a
 * timeout, a 5xx, a success whose body was lost) is asked again, up to
 * `loginRefreshAttempts` times: the same hash twice is `already` there and
 * opens nothing again; still none is acked `refresh_unconfirmed`. A try that
 * got no answer may have stored the link, so a refusal a later try gets (the
 * claim state unreadable, the expiry passed meanwhile) is acked
 * `refresh_unconfirmed` too, never as that refusal. Both within
 * `loginRefreshSettleMs`, whether or not the unit is being stopped.
 */
async function handOverLoginRefresh(deps, refresh) {
  const o = deps.options;
  const settleBy = deps.now() + o.loginRefreshSettleMs;
  const timeoutFor = () => Math.max(1_000, Math.min(o.requestTimeoutMs, settleBy - deps.now()));
  const id = short(refresh.refreshId);
  let ok = false;
  let error = null;
  let mayHaveStored = false;
  for (let attempt = 1; ; attempt += 1) {
    let unanswered = false;
    try {
      const res = await request(deps, `${o.localUrl}${o.loginRefreshPath}`, {
        body: { claimId: refresh.claimId, loginTokenSha256: refresh.loginTokenSha256, loginTokenExpiresAt: refresh.loginTokenExpiresAt },
        timeoutMs: timeoutFor(),
      });
      let body = null;
      try {
        body = await res.json();
      } catch {
        /* below */
      }
      ok = res.ok && body?.ok === true;
      unanswered = !ok && (retryable(res.status) || (res.status >= 200 && res.status < 300));
      // A code is the route's own answer (nothing stored). Without one the web
      // server may still have stored it, so the ack says that rather than a
      // failure; a hand-over asked again is `already` there.
      error = ok ? null : matches(CODE_RE, body?.code) ? body.code : unanswered ? "refresh_unconfirmed" : `http_${res.status}`;
    } catch (err) {
      error = "refresh_unconfirmed";
      unanswered = true;
      deps.log(`login refresh ${id}: the web server did not answer: ${err?.name || "error"}`);
    }
    if (error === "refresh_unconfirmed") mayHaveStored = true;
    if (ok || !unanswered || attempt >= o.loginRefreshAttempts || settleBy - deps.now() <= o.requestTimeoutMs + 2_000) break;
    await deps.sleep(2_000);
  }
  if (!ok && mayHaveStored && error !== "refresh_unconfirmed") {
    deps.log(`login refresh ${id}: a later try answered ${error}, but an earlier one may have stored it`);
    error = "refresh_unconfirmed";
  }
  deps.log(ok ? `login refresh ${id}: the new sign-in link is in place` : `login refresh ${id}: not taken (${error})`);
  const ack = { refreshId: refresh.refreshId, ok, ...(error ? { error } : {}) };
  let outcome = "retry";
  for (let attempt = 1; attempt <= o.ackAttempts && outcome === "retry" && settleBy > deps.now(); attempt += 1) {
    outcome = await sendAck(deps, ack, timeoutFor(), LOGIN_REFRESH_ACK);
    if (outcome === "retry" && attempt < o.ackAttempts) {
      const wait = Math.min(backoffMs(attempt, { maxMs: o.ackBackoffMaxMs }), settleBy - deps.now());
      if (wait > 0) await deps.sleep(wait);
    }
  }
  if (outcome !== "acked") deps.log(`login refresh ${id}: ${outcome === "refused" ? "the portal refused the ack" : "the portal did not take the ack"}`);
  return ok;
}

/**
 * A claimed VM's long-poll for a new sign-in link (TASK-3657):
 * `GET …/login-refresh?vmId=<id>` with the bearer, held up to 25 s. `204` is
 * asked again at once, never more than once a second; `200` is a refresh,
 * handed over and acked before the next ask. Failures back off as the claim
 * poll does. A refresh with a bad field is acked `invalid_refresh` when it
 * names itself, and nothing reaches the web server.
 */
async function pollLoginRefresh(deps, signal) {
  const { config, options: o } = deps;
  const url = `${config.portalUrl}${PORTAL.loginRefreshPath}?vmId=${encodeURIComponent(config.vmId)}`;
  let failures = 0;
  while (!signal.aborted) {
    const started = deps.now();
    let res;
    try {
      res = await request(deps, url, { method: "GET", bearer: config.secret, timeoutMs: (o.claimWaitSeconds + 10) * 1000, signal });
    } catch (err) {
      if (signal.aborted) break;
      failures += 1;
      deps.log(`login refresh poll failed: ${err?.name || "error"}`);
      await deps.sleep(backoffMs(failures, { maxMs: o.backoffMaxMs }), signal);
      continue;
    }
    if (res.status === 200) {
      let body = null;
      try {
        body = await res.json();
      } catch {
        /* below */
      }
      const refresh = parseLoginRefresh(body, deps.now());
      if (!refresh) {
        failures += 1;
        deps.log("login refresh refused by this box: missing or invalid fields");
        if (matches(ID_RE, body?.refreshId)) {
          await sendAck(deps, { refreshId: body.refreshId, ok: false, error: "invalid_refresh" }, undefined, LOGIN_REFRESH_ACK);
        }
        await deps.sleep(backoffMs(failures, { maxMs: o.backoffMaxMs }), signal);
        continue;
      }
      failures = 0;
      await handOverLoginRefresh(deps, refresh);
    } else if (res.status === 204) {
      failures = 0;
    } else {
      failures += 1;
      deps.log(`login refresh poll answered HTTP ${res.status}`);
      const refused = res.status === 401 || res.status === 403;
      await deps.sleep(backoffMs(failures, { maxMs: refused ? o.refusedBackoffMaxMs : retryable(res.status) ? o.backoffMaxMs : o.refusedBackoffMaxMs }), signal);
      continue;
    }
    const elapsed = deps.now() - started;
    if (elapsed < o.minClaimSpacingMs) await deps.sleep(o.minClaimSpacingMs - elapsed, signal);
  }
}

/** One apply request for the claim (`extra`: more fields for the body): the web server's answer. */
async function postApply(deps, claimId, extra = {}) {
  const o = deps.options;
  const res = await request(deps, `${o.localUrl}${o.applyPath}`, { body: { claimId, ...extra } });
  let body = null;
  try {
    body = await res.json();
  } catch {
    /* below */
  }
  return { status: res.status, ok: res.ok && body?.ok === true, body };
}

/**
 * Remove the claim file (it holds the owner's tokens). False when it could not
 * be: the marker then says so (`claimFileLeft`) and runClaimed removes it
 * again each ready interval, without asking the box anything.
 */
function removeClaimFile(deps) {
  try {
    deps.removeClaim();
    return true;
  } catch (err) {
    deps.log(`could not remove the claim file: ${err?.code || err?.name || "error"}`);
    return false;
  }
}

/** The marker with `claimFileLeft` set when `removed` is false, or cleared. */
function withClaimFileLeft(record, removed) {
  const rest = { ...record };
  delete rest.claimFileLeft;
  return removed ? rest : { ...rest, claimFileLeft: true };
}

/** The ack a marker still owes the portal, or null. */
function pendingAck(record) {
  return record && record.acked === false && record.ack && typeof record.ack === "object" && matches(ID_RE, record.ack.claimId) ? record.ack : null;
}

/** The marker after an ack's answer: acked, or answered for good (no ack left to send). */
function ackSettled(record, outcome) {
  const rest = { ...record };
  delete rest.ack;
  // A claim the portal refused is not set up any further: its file goes (the caller).
  if (outcome !== "acked") delete rest.clawaiReplayUntil;
  return outcome === "acked" ? { ...rest, acked: true } : { ...rest, acked: false, ackRefused: true };
}

const BOX_TUNNEL_HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.clawbox\.tech$/;
const BOX_TUNNEL_TOKEN_RE = /^[A-Za-z0-9+/=_-]{20,4096}$/;

/**
 * The named `.clawbox.tech` tunnel the ready answer handed over (SPEC section
 * 0): the web server switches to it through src/lib/named-tunnel.ts, the code
 * the device heartbeat uses, from a root-owned file it can read and never
 * write. Then the agent waits for the tunnel to serve `https://<hostname>`;
 * when it does not within `namedWaitMs`, the quick tunnel stays.
 *
 * A token is never handed twice once the web server answered for it (taken,
 * or refused for good); a hand-over that failed on the way (the file, the
 * loopback request, a 5xx while the web server restarts) is tried again with
 * the next ready answer that carries it, a ready interval later. Answers
 * whether the web server took it.
 */
async function switchToNamedTunnel(deps, st, hostname, token, signal) {
  const o = deps.options;
  const target = `https://${hostname}`;
  try {
    deps.writeBoxTunnel({ hostname, token });
    const res = await request(deps, `${o.localUrl}${o.tunnelPath}`, { body: { hostname } });
    if (!res.ok) {
      deps.log(`the web server did not take the named tunnel: HTTP ${res.status}`);
      if (!retryable(res.status)) st.handedTokens.add(token);
      return false;
    }
    st.handedTokens.add(token);
  } catch (err) {
    deps.log(`could not hand the named tunnel over: ${err?.code || err?.name || "error"}`);
    return false;
  } finally {
    try {
      deps.removeBoxTunnel();
    } catch {
      /* /run is cleared at boot anyway */
    }
  }
  deps.log(`switching to the named tunnel ${hostname}`);
  const until = deps.now() + o.namedWaitMs;
  while (!signal.aborted && deps.now() < until) {
    if (deps.readTunnelUrl() === target && (await tunnelAnswers(deps, target, signal))) {
      st.tunnelUrl = target;
      deps.log(`tunnel up: ${target}`);
      return true;
    }
    await deps.sleep(o.tunnelRetryMs, signal);
  }
  deps.log("the named tunnel did not come up; the quick tunnel stays");
  return true;
}

/** The web server's `trialPasswordPending()` (loopback, no bearer): true, false, or null when it did not say. */
async function askPasswordPending(deps, signal) {
  const o = deps.options;
  try {
    const res = await request(deps, `${o.localUrl}${o.reloginPath}`, { method: "GET", signal });
    if (!res.ok) return null;
    const body = await res.json();
    return typeof body?.passwordPending === "boolean" ? body.passwordPending : null;
  } catch {
    return null;
  }
}

/** What the last claimed ping found; a re-login poll waiting for it to turn true goes on. */
function setPasswordPending(st, pending) {
  st.passwordPending = pending;
  if (pending) st.wakeRelogin?.();
}

/**
 * A fresh one-time login on the claim long-poll (SPEC section 3a):
 * `{claimId, loginId, loginToken, loginTokenExpiresAt}`. For this box's claim,
 * with a well-formed token and an ISO expiry not past, it is handed to the web
 * server the way the claim is (a root-owned file, then
 * `POST /setup-api/trial/relogin`), which stores its SHA-256 only while the
 * owner has no password (`password_set` otherwise). Then answered on the
 * claim-ack `{claimId, loginId, ok, error?}` within the portal's wait. The
 * token is never logged.
 */
async function takeRelogin(deps, claimId, c) {
  const o = deps.options;
  if (!matches(ID_RE, c.claimId) || !matches(ID_RE, c.loginId)) {
    deps.log("re-login refused by this box: missing or invalid ids");
    return;
  }
  const receivedMs = deps.now();
  const expires = matches(ISO_DATE_RE, c.loginTokenExpiresAt) ? Date.parse(c.loginTokenExpiresAt) : NaN;
  let error = null;
  if (c.claimId !== claimId) error = "claim_mismatch";
  else if (!matches(TOKEN_RE, c.loginToken) || !Number.isFinite(expires) || expires <= receivedMs) error = "invalid_login";
  else {
    try {
      deps.writeRelogin({ claimId, loginToken: c.loginToken, loginTokenExpiresAt: new Date(expires).toISOString() });
      const res = await request(deps, `${o.localUrl}${o.reloginPath}`, { body: { claimId } });
      let body = null;
      try {
        body = await res.json();
      } catch {
        /* below */
      }
      if (!res.ok || body?.ok !== true) error = typeof body?.code === "string" ? body.code : `http_${res.status}`;
    } catch (err) {
      error = "relogin_failed";
      deps.log(`could not hand the re-login over: ${err?.code || err?.name || "error"}`);
    } finally {
      try {
        deps.removeRelogin();
      } catch (err) {
        deps.log(`could not remove the re-login file: ${err?.code || err?.name || "error"}`);
      }
    }
  }
  deps.log(error ? `re-login ${short(c.loginId)} refused (${error})` : `re-login ${short(c.loginId)}: stored`);
  const ack = { claimId: c.claimId, loginId: c.loginId, ok: !error, ...(error ? { error } : {}) };
  const answerBy = receivedMs + o.reloginAnswerMs;
  for (let attempt = 1; attempt <= o.ackAttempts; attempt += 1) {
    const left = answerBy - deps.now();
    if (left <= 0) break;
    if ((await sendAck(deps, ack, Math.max(1_000, Math.min(o.requestTimeoutMs, left)))) !== "retry") return;
    const wait = Math.min(backoffMs(attempt, { maxMs: o.ackBackoffMaxMs }), answerBy - deps.now());
    if (wait > 0) await deps.sleep(wait);
  }
  deps.log(`re-login ${short(c.loginId)}: the portal did not take the answer in time`);
}

/**
 * The claim long-poll of a claimed VM (SPEC section 3a), only while its last
 * ready ping found the owner without a password of their own. A payload with
 * a `loginId` is a fresh one-time login (`takeRelogin`); any other is not this
 * box's to take and is left alone.
 */
async function pollRelogin(deps, st, claimId, signal) {
  const { config, options: o } = deps;
  let failures = 0;
  while (!signal.aborted) {
    if (st.passwordPending !== true) {
      await new Promise((resolve) => {
        const wake = () => {
          signal.removeEventListener("abort", wake);
          st.wakeRelogin = null;
          resolve();
        };
        st.wakeRelogin = wake;
        signal.addEventListener("abort", wake, { once: true });
      });
      continue;
    }
    const started = deps.now();
    let res;
    try {
      res = await request(deps, `${config.portalUrl}${PORTAL.claimPath}?vmId=${encodeURIComponent(config.vmId)}`, {
        method: "GET",
        bearer: config.secret,
        timeoutMs: (o.claimWaitSeconds + 10) * 1000,
        signal,
      });
    } catch (err) {
      if (signal.aborted) break;
      failures += 1;
      deps.log(`re-login poll failed: ${err?.name || "error"}`);
      await deps.sleep(backoffMs(failures, { maxMs: o.backoffMaxMs }), signal);
      continue;
    }
    if (res.status === 200) {
      let body = null;
      try {
        body = await res.json();
      } catch {
        /* below */
      }
      const c = body && typeof body === "object" && body.claim && typeof body.claim === "object" ? body.claim : body;
      if (!c || typeof c !== "object" || typeof c.loginId !== "string" || !c.loginId) {
        failures += 1;
        deps.log("claim poll: not a re-login, left alone");
        await deps.sleep(backoffMs(failures, { maxMs: o.backoffMaxMs }), signal);
        continue;
      }
      await takeRelogin(deps, claimId, c);
    } else if (res.status !== 204) {
      failures += 1;
      deps.log(`re-login poll answered HTTP ${res.status}`);
      const refused = res.status === 401 || res.status === 403 || !retryable(res.status);
      await deps.sleep(backoffMs(failures, { maxMs: refused ? o.refusedBackoffMaxMs : o.backoffMaxMs }), signal);
      continue;
    }
    failures = 0;
    const elapsed = deps.now() - started;
    if (elapsed < o.minClaimSpacingMs) await deps.sleep(o.minClaimSpacingMs - elapsed, signal);
  }
}

/**
 * One ready ping: `{vmId, tunnelUrl, version, sha, state}`, and
 * `requestBoxTunnelToken` while the box is not on a named hostname; claimed,
 * `passwordPending` as the web server answers it (`askPasswordPending`). A
 * `boxTunnel` in the answer is switched to before the next ping, which then
 * reports that hostname. Answers whether the portal took the ping.
 *
 * Only a URL that answered is reported: when the tunnel's record names
 * another URL (or none, while the tunnel restarts), the ping waits until that
 * URL reaches this box (`{deferred: true}`), and never sends the old one.
 */
async function ping(deps, st, signal) {
  const { config } = deps;
  const current = deps.readTunnelUrl();
  if (current !== st.tunnelUrl) {
    if (!current || !(await tunnelAnswers(deps, current, signal))) {
      if (!st.deferred) deps.log("the tunnel is moving: ready pings wait until it answers");
      st.deferred = true;
      return { ok: false, deferred: true };
    }
    // Moved again while it was probed: the URL that answered is not the record's any more.
    if (deps.readTunnelUrl() !== current) {
      st.deferred = true;
      return { ok: false, deferred: true };
    }
    deps.log(`tunnel moved: ${current}`);
    st.tunnelUrl = current;
  }
  st.deferred = false;
  const onNamed = /\.clawbox\.tech$/.test(st.tunnelUrl ?? "");
  const passwordPending = st.state === "claimed" ? await askPasswordPending(deps, signal) : null;
  if (st.state === "claimed") setPasswordPending(st, passwordPending === true);
  const res = await request(deps, `${config.portalUrl}${PORTAL.readyPath}`, {
    bearer: config.secret,
    body: {
      vmId: config.vmId,
      tunnelUrl: st.tunnelUrl,
      version: deps.version() ?? "unknown",
      sha: deps.sha() ?? "unknown",
      state: st.state,
      ...(typeof passwordPending === "boolean" ? { passwordPending } : {}),
      ...(onNamed ? {} : { requestBoxTunnelToken: true }),
    },
    signal,
  });
  if (!res.ok) return { ok: false, status: res.status };
  let body = null;
  try {
    body = await res.json();
  } catch {
    /* an answer without a body is still a taken ping */
  }
  const bt = body?.boxTunnel;
  if (bt && matches(BOX_TUNNEL_HOST_RE, bt.hostname) && st.tunnelUrl !== `https://${bt.hostname}`
      && matches(BOX_TUNNEL_TOKEN_RE, bt.token) && !st.handedTokens.has(bt.token)) {
    if (await switchToNamedTunnel(deps, st, bt.hostname, bt.token, signal)) return { ok: true, switched: true };
  }
  return { ok: true };
}

/**
 * Before the first ready ping: has the web server get ClawBox AI ready for the
 * claim's token (`POST /setup-api/trial/apply {prepare: true}`), so the claim
 * swaps the token on a running gateway instead of restarting it twice. Never
 * fatal: a box that could not prepare still takes its claim, the slow way.
 * True when the web server answered that it is prepared.
 *
 * `untilClaimState` (`main`, with no claimed marker): the web server's answer
 * also says whether it holds a claim, so it is asked past `prepareAttempts`,
 * slower, until an answer shows it read that state (prepared, or
 * "prepare_failed", which it answers after the read); only then may the agent
 * say ready or poll for a claim.
 */
export async function prepareClawai(deps, signal = new AbortController().signal, { untilClaimState = false } = {}) {
  const o = deps.options;
  let answered = 0;
  for (let attempt = 1; (attempt <= o.prepareAttempts || untilClaimState) && !signal.aborted; attempt += 1) {
    try {
      const res = await request(deps, `${o.localUrl}${o.applyPath}`, { body: { prepare: true }, timeoutMs: o.prepareTimeoutMs, signal });
      let body = null;
      try {
        body = await res.json();
      } catch {
        /* below */
      }
      if (res.ok && body?.ok === true) {
        deps.log(`ClawBox AI prepared for a claim (${typeof body.prepared === "string" ? body.prepared : "ok"})`);
        // The web server holds a claim this box has no marker for (the marker
        // could not be written, then the agent restarted): the box is that
        // claim's, so the marker is put back and no other claim is polled for.
        // Its ack is owed too (the agent may have stopped before it): sent
        // again by runClaimed; a portal that has it answers 409, which ends it.
        if (body.prepared === "claimed" && matches(ID_RE, body.claimId) && matches(ID_RE, body.journeyId) && !claimedAlready(deps)) {
          deps.log(`claim ${short(body.claimId)} is already applied here: reporting it`);
          const claimedAt = typeof body.claimedAt === "string" ? Date.parse(body.claimedAt) : NaN;
          const at = Number.isFinite(claimedAt) ? claimedAt : deps.now();
          const ack = { claimId: body.claimId, ok: true, timings: { receivedMs: at, appliedMs: at } };
          // Its claim file, if still there, is replayed and removed by runClaimed.
          saveClaimed(deps, { claimId: body.claimId, journeyId: body.journeyId, ok: true, acked: false, ack, reconciled: true, clawaiReplayUntil: at + o.clawaiReplayMs, at: new Date(deps.now()).toISOString() });
        }
        return true;
      }
      deps.log(`ClawBox AI not prepared: HTTP ${res.status}`);
      answered += 1;
      if ((!untilClaimState || body?.code === "prepare_failed") && (!retryable(res.status) || answered >= 2)) return false;
    } catch (err) {
      if (signal.aborted) return false;
      deps.log(`ClawBox AI prepare failed: ${err?.name || "error"}`);
    }
    if (attempt < o.prepareAttempts) await deps.sleep(o.tunnelRetryMs, signal);
    else if (untilClaimState) await deps.sleep(backoffMs(attempt - o.prepareAttempts + 1, { maxMs: o.backoffMaxMs }), signal);
  }
  return false;
}

/**
 * The pool phase of a VM. Resolves with how it ended: "claimed" (applied and
 * acked), "failed" (a claim the box could not apply), "already-claimed" (an
 * earlier run took a claim) or "stopped". After "claimed" and
 * "already-claimed", `runClaimed` keeps the VM reporting.
 */
export async function runAgent(deps, signal = new AbortController().signal) {
  const { config, options: o } = deps;
  if (claimedAlready(deps)) {
    deps.log("this VM has been claimed already");
    return "already-claimed";
  }

  const st = { tunnelUrl: await waitForTunnel(deps, signal), state: "ready", handedTokens: new Set() };
  if (!st.tunnelUrl) return "stopped";
  deps.log(`tunnel up: ${st.tunnelUrl}`);

  const portal = (p) => `${config.portalUrl}${p}`;
  const readyStop = new AbortController();
  const readySignal = AbortSignal.any([signal, readyStop.signal]);
  let readySeen = false;
  let announceReady;
  const firstReady = new Promise((resolve) => { announceReady = resolve; });

  // Ready pings, every readyIntervalMs, until a claim arrives.
  const readyLoop = (async () => {
    let failures = 0;
    while (!readySignal.aborted) {
      let wait = o.readyIntervalMs;
      try {
        const r = await ping(deps, st, readySignal);
        if (r.ok && r.switched) continue;
        if (r.deferred) {
          wait = o.tunnelRetryMs;
        } else if (r.ok) {
          if (failures > 0 || !readySeen) deps.log("ready");
          failures = 0;
          readySeen = true;
          announceReady();
        } else {
          failures += 1;
          deps.log(`ready ping refused: HTTP ${r.status}`);
          if (!readySeen) wait = backoffMs(failures, { maxMs: r.status === 401 || r.status === 403 ? o.refusedBackoffMaxMs : o.backoffMaxMs });
        }
      } catch (err) {
        if (readySignal.aborted) break;
        failures += 1;
        deps.log(`ready ping failed: ${err?.name || "error"}`);
        if (!readySeen) wait = backoffMs(failures, { maxMs: o.backoffMaxMs });
      }
      await deps.sleep(wait, readySignal);
    }
  })();

  // The claim long-poll, once the portal has heard "ready".
  let claim = null;
  let receivedMs = 0;
  await Promise.race([firstReady, new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }))]);
  let failures = 0;
  while (!signal.aborted && !claim) {
    const started = deps.now();
    let res;
    try {
      res = await request(deps, `${portal(PORTAL.claimPath)}?vmId=${encodeURIComponent(config.vmId)}`, {
        method: "GET",
        bearer: config.secret,
        timeoutMs: (o.claimWaitSeconds + 10) * 1000,
        signal,
      });
    } catch (err) {
      if (signal.aborted) break;
      failures += 1;
      deps.log(`claim poll failed: ${err?.name || "error"}`);
      await deps.sleep(backoffMs(failures, { maxMs: o.backoffMaxMs }), signal);
      continue;
    }
    if (res.status === 204) {
      failures = 0;
      const elapsed = deps.now() - started;
      if (elapsed < o.minClaimSpacingMs) await deps.sleep(o.minClaimSpacingMs - elapsed, signal);
      continue;
    }
    if (res.status === 200) {
      let body = null;
      try {
        body = await res.json();
      } catch {
        /* below */
      }
      receivedMs = deps.now();
      claim = parseClaim(body, receivedMs);
      if (!claim) {
        failures += 1;
        deps.log("claim refused by this box: missing or invalid fields");
        // Said to the portal when the claim names itself, so its owner is given
        // another VM; nothing was applied.
        const claimId = body?.claim?.claimId ?? body?.claimId;
        if (matches(ID_RE, claimId)) {
          await request(deps, portal(PORTAL.ackPath), {
            bearer: config.secret,
            body: { vmId: config.vmId, claimId, ok: false, error: "invalid_claim", timings: { receivedMs, appliedMs: deps.now() } },
            signal,
          }).catch(() => null);
        }
        await deps.sleep(backoffMs(failures, { maxMs: o.backoffMaxMs }), signal);
      }
      continue;
    }
    failures += 1;
    deps.log(`claim poll answered HTTP ${res.status}`);
    const refused = res.status === 401 || res.status === 403;
    await deps.sleep(backoffMs(failures, { maxMs: refused ? o.refusedBackoffMaxMs : retryable(res.status) ? o.backoffMaxMs : o.refusedBackoffMaxMs }), signal);
  }
  readyStop.abort();
  await readyLoop;
  if (!claim) return "stopped";

  // Apply, then ack. From here the run settles the claim even when the unit is
  // being stopped (each call keeps its own timeout), so a claim the portal
  // handed out is always applied and answered, and the marker is down before
  // the ack, so no restart can take a second claim on a box that already has one.
  // Both within `settleDeadlineMs`, under the unit's stop timeout; an ack the
  // portal has not answered by then stays in the marker for `runClaimed`.
  const settleBy = deps.now() + o.settleDeadlineMs;
  deps.log(`claim ${short(claim.claimId)} (journey ${short(claim.journeyId)}): applying`);
  let ok = false;
  let error = null;
  // The box has the claim's ClawBox AI sign-in still to start or to end well:
  // any answer but `none`. The claim file stays for runClaimed's replays.
  let clawaiOwed = false;
  // No answer (a timeout or a failure on the way, a 5xx, a success whose body
  // was lost) is not a failure: the route may have committed the claim before
  // it could answer. The apply is asked again — it is idempotent: a claim the
  // box holds answers `already: true`, with ClawKeep connected and its ClawBox
  // AI state — while the settle window leaves the ack its time; only then is
  // a failure acked. An answer that refuses the claim is final at once.
  try {
    deps.writeClaim({ ...claim, portalUrl: config.portalUrl, receivedAt: new Date(receivedMs).toISOString() });
    for (let attempt = 1; !ok; attempt += 1) {
      let unanswered = false;
      try {
        const res = await postApply(deps, claim.claimId);
        const body = res.body;
        ok = res.ok;
        clawaiOwed = ok && !!claim.clawaiToken && body.clawai !== "none";
        error = ok ? null : (typeof body?.code === "string" ? body.code : `http_${res.status}`);
        unanswered = !ok && (retryable(res.status) || (res.status >= 200 && res.status < 300));
      } catch (err) {
        error = "apply_unreachable";
        unanswered = true;
        deps.log(`apply request failed: ${err?.name || "error"}`);
      }
      if (ok || !unanswered) break;
      if (attempt >= 2 && settleBy - deps.now() <= 2 * o.requestTimeoutMs + 2_000) break;
      await deps.sleep(2_000);
    }
  } catch (err) {
    error = "claim_file";
    deps.log(`could not hand the claim to the web server: ${err?.code || err?.name || "error"}`);
  }
  const appliedMs = deps.now();
  deps.log(ok ? `applied in ${appliedMs - receivedMs} ms` : `apply failed (${error}) after ${appliedMs - receivedMs} ms`);
  // The ack goes into the marker with it, until the portal answers it.
  const ack = { claimId: claim.claimId, ok, ...(error ? { error } : {}), timings: { receivedMs, appliedMs } };
  let record = { claimId: claim.claimId, journeyId: claim.journeyId, ok, acked: false, ack, ...(clawaiOwed ? { clawaiReplayUntil: receivedMs + o.clawaiReplayMs } : {}), at: new Date(appliedMs).toISOString() };
  saveClaimed(deps, record);

  let outcome = "retry";
  for (let attempt = 1; attempt <= o.ackAttempts && outcome === "retry"; attempt += 1) {
    const left = settleBy - deps.now();
    if (left <= 0) break;
    outcome = await sendAck(deps, ack, Math.max(1_000, Math.min(o.requestTimeoutMs, left)));
    if (outcome === "retry" && attempt < o.ackAttempts) {
      const wait = Math.min(backoffMs(attempt, { maxMs: o.ackBackoffMaxMs }), settleBy - deps.now());
      if (wait > 0) await deps.sleep(wait);
    }
  }
  deps.log(outcome === "acked" ? "acked" : outcome === "refused" ? "the portal refused the ack" : "the portal did not take the ack yet: it is sent again");

  const fileLeft = (!clawaiOwed || outcome === "refused") && !removeClaimFile(deps);
  if (outcome !== "retry" || fileLeft) {
    record = withClaimFileLeft({ ...(outcome !== "retry" ? ackSettled(record, outcome) : record), at: new Date(deps.now()).toISOString() }, !fileLeft);
    saveClaimed(deps, record);
  }
  return ok ? "claimed" : "failed";
}

/**
 * A claimed VM, for as long as the unit runs: the ready ping every 60 s with
 * state "claimed", and the owner's first desktop reported once to the
 * journey route, `{vmId, journeyId, event: "desktop"}` with the bearer. The web
 * server (which never sees the bearer) only leaves the request: the file
 * `data/trial-desktop-reached`. An ack the pool phase could not deliver is
 * sent first (a failed claim's too, and nothing more for it), and a marker
 * the disk did not take is written again. Once the tunnel answers, the
 * long-poll for the owner's new sign-in links runs beside it all
 * (`pollLoginRefresh`, TASK-3657); a failed claim never starts it. While the
 * owner has no password, the claim long-poll takes a fresh one-time login for
 * them (`pollRelogin`).
 */
export async function runClaimed(deps, signal = new AbortController().signal) {
  const { config, options: o } = deps;
  let record = claimedRecord(deps);
  if (!record) return "retired";
  const save = (next) => {
    record = next;
    saveClaimed(deps, record);
  };
  // The ack the pool phase could not get to the portal (it was down, or the
  // unit stopped mid-settlement): sent again, slower, until it is answered.
  let ackFailures = 0;
  let nextAck = 0;
  const replayAck = async () => {
    const ack = pendingAck(record);
    if (!ack || deps.now() < nextAck) return;
    const outcome = await sendAck(deps, ack);
    if (outcome === "retry") {
      ackFailures += 1;
      nextAck = deps.now() + backoffMs(ackFailures, { maxMs: o.backoffMaxMs });
      return;
    }
    deps.log(outcome === "acked" ? "acked" : "the portal refused the ack");
    const left = outcome === "refused" ? !removeClaimFile(deps) : record.claimFileLeft === true;
    save(withClaimFileLeft({ ...ackSettled(record, outcome), at: new Date(deps.now()).toISOString() }, !left));
  };
  // The claim's ClawBox AI sign-in the box has not taken to its end (runAgent):
  // the apply is replayed each ready interval, the claim file kept for it,
  // until the box answers `none` (ended well, given up, or nothing to set up)
  // or refuses the claim for good, or `clawaiReplayUntil` passes. Then it goes.
  let nextApply = 0;
  const replayApply = async () => {
    if (typeof record.clawaiReplayUntil !== "number" || deps.now() < nextApply) return;
    nextApply = deps.now() + o.readyIntervalMs;
    let res = null;
    if (deps.now() < record.clawaiReplayUntil) {
      try {
        // ClawBox AI only: the box leaves ClawKeep as the owner has it since the claim.
        res = await postApply(deps, record.claimId, { clawaiOnly: true });
      } catch (err) {
        deps.log(`apply replay failed: ${err?.name || "error"}`);
        return;
      }
      // A success whose body was lost or unreadable is no answer: asked again.
      if (res.ok ? res.body.clawai !== "none" : retryable(res.status) || (res.status >= 200 && res.status < 300)) return;
    }
    deps.log(res?.ok ? "ClawBox AI: nothing left to start for the claim" : res ? `apply replay answered HTTP ${res.status}` : "ClawBox AI: the claim's sign-in was not taken to its end in time");
    const removed = removeClaimFile(deps);
    const rest = { ...record };
    delete rest.clawaiReplayUntil;
    save(withClaimFileLeft({ ...rest, at: new Date(deps.now()).toISOString() }, removed));
  };
  // A claim file whose removal failed (`claimFileLeft`): removed again once a
  // ready interval, and nothing more — no apply is sent for it.
  let nextClaimFileTry = 0;
  const retryClaimFile = () => {
    if (record.claimFileLeft !== true || deps.now() < nextClaimFileTry) return;
    nextClaimFileTry = deps.now() + o.readyIntervalMs;
    if (!removeClaimFile(deps)) return;
    save(withClaimFileLeft({ ...record, at: new Date(deps.now()).toISOString() }, true));
    deps.log("the claim file is removed");
  };
  const owed = async () => {
    await replayAck();
    await replayApply();
    if (typeof record.clawaiReplayUntil !== "number") retryClaimFile();
  };
  const sleepUntil = (when) => deps.sleep(Math.max(0, when - deps.now()), signal);

  if (record.ok !== true) {
    // A failed claim reports nothing more than its ack, and removes its claim file.
    while (!signal.aborted && (pendingAck(record) || record.claimFileLeft === true)) {
      await replayAck();
      retryClaimFile();
      persistClaimed(deps);
      if (pendingAck(record)) await sleepUntil(record.claimFileLeft === true ? Math.min(nextAck, deps.now() + o.readyIntervalMs) : nextAck);
      else if (record.claimFileLeft === true) await sleepUntil(deps.now() + o.readyIntervalMs);
    }
    return signal.aborted ? "stopped" : "retired";
  }
  // The ack goes to the portal, not through the tunnel: tried once before
  // the tunnel is waited for, then on its own schedule, during that wait too.
  if (!signal.aborted) await owed();
  const st = { tunnelUrl: await waitForTunnel(deps, signal, owed), state: "claimed", handedTokens: new Set() };
  if (!st.tunnelUrl) return "stopped";
  const relogins = pollRelogin(deps, st, record.claimId, signal).catch((err) => deps.log(`re-login poll stopped: ${err?.name || "error"}`));
  // The owner's new sign-in links, beside everything below: the tunnel answers, so the web server does.
  const refreshing = pollLoginRefresh(deps, signal).catch((err) => deps.log(`login refresh poll stopped: ${err?.name || "error"}`));
  let journeyDone = typeof record.journeyAt === "string" || !matches(ID_RE, record.journeyId);
  let journeyFailures = 0;
  let nextJourney = 0;
  let nextPing = 0;
  while (!signal.aborted) {
    await owed();
    if (deps.now() >= nextPing) {
      nextPing = deps.now() + o.readyIntervalMs;
      persistClaimed(deps);
      try {
        const r = await ping(deps, st, signal);
        if (r.deferred) nextPing = deps.now() + o.tunnelRetryMs;
        else if (!r.ok) deps.log(`ready ping refused: HTTP ${r.status}`);
      } catch (err) {
        if (!signal.aborted) deps.log(`ready ping failed: ${err?.name || "error"}`);
      }
    }
    if (!journeyDone && deps.now() >= nextJourney && deps.desktopReached()) {
      let answered = false;
      try {
        const res = await request(deps, `${config.portalUrl}${PORTAL.journeyPath}`, {
          bearer: config.secret,
          body: { vmId: config.vmId, journeyId: record.journeyId, event: "desktop" },
          signal,
        });
        answered = res.ok || !retryable(res.status);
        if (answered) {
          journeyDone = true;
          deps.log(res.ok ? "journey: desktop reported" : `journey answered HTTP ${res.status}`);
          // Reported once more after a restart at worst; the portal keeps the first.
          save({ ...record, journeyAt: new Date(deps.now()).toISOString() });
        }
      } catch {
        /* below */
      }
      if (!answered && !signal.aborted) {
        journeyFailures += 1;
        // Each check at first; then slower, until the portal answers.
        if (journeyFailures === 10) deps.log("journey: the portal did not take the desktop event yet: trying again, slower");
        if (journeyFailures >= 10) nextJourney = deps.now() + backoffMs(journeyFailures - 9, { maxMs: o.backoffMaxMs });
      }
    }
    let until = nextPing;
    if (!journeyDone) until = Math.min(until, Math.max(nextJourney, deps.now() + o.journeyCheckMs));
    if (pendingAck(record)) until = Math.min(until, nextAck);
    if (typeof record.clawaiReplayUntil === "number") until = Math.min(until, nextApply);
    await sleepUntil(until);
  }
  await relogins;
  await refreshing;
  return "stopped";
}

async function main() {
  const parsed = readConfig(process.env);
  if (!parsed.ok) {
    console.error(`[trial-pool] ${parsed.error}`);
    // systemd starts it again (Restart=on-failure): once a minute, not every 10 s.
    await new Promise((resolve) => setTimeout(resolve, 60_000));
    process.exit(2);
  }
  // Before the first ready ping, so no claim reaches a web server that would
  // send its ClawBox AI token to another portal. Started before the file was
  // there (the first boot of a clone): the web server is restarted, waited for,
  // and the gateway after it.
  try {
    if (activateClawaiEnv(DEFAULTS.clawaiEnvFile, parsed.config.portalUrl, DEFAULTS.claimedMarker)) {
      console.log("[trial-pool] ClawBox AI set to the portal's origin; web server and gateway restarted");
    }
  } catch (err) {
    console.error(`[trial-pool] ClawBox AI endpoints not set: ${err?.name || "error"}`);
    // Not left looking done, and no claim taken: systemd starts the agent
    // again (Restart=on-failure), which writes the file and restarts again.
    for (const file of [DEFAULTS.clawaiEnvFile, clawaiEnvActiveFile(DEFAULTS.clawaiEnvFile)]) {
      try { fs.rmSync(file, { force: true }); } catch { /* as it was */ }
    }
    process.exit(1);
  }
  const controller = new AbortController();
  for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => controller.abort());
  const deps = systemDeps(parsed.config);
  if (!deps.isClaimed()) await prepareClawai(deps, controller.signal, { untilClaimState: true });
  const outcome = await runAgent(deps, controller.signal);
  console.log(`[trial-pool] pool phase: ${outcome}`);
  // A failed claim too: its ack, when the portal has not answered it yet.
  if (outcome !== "stopped") {
    console.log(`[trial-pool] done: ${await runClaimed(deps, controller.signal)}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(`[trial-pool] stopped: ${err?.name || "error"}`);
    process.exit(1);
  });
}
