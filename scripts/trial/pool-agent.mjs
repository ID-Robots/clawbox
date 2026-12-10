#!/usr/bin/env node
// ClawBox trial pool agent (TASK-3117, epic TASK-3116).
//
// A pool VM waits for its owner: tunnel up → a ready ping every 60 s → a 25 s
// long-poll for a claim → the claim applied on this box → an ack to the portal.
// Then the VM belongs to its owner: it never polls for a claim again, keeps the
// ready ping going with state "claimed", and reports the owner's first desktop
// (the journey event) once the web server leaves the request for it.
//
// The contract is docs/trial-vm SPEC sections 0-3 and the portal's routes under
// /api/portal/trial-pool/ (ready, claim, claim-ack, journey); see `PORTAL`.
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
};

export const DEFAULTS = {
  portalUrl: "https://clawbox.com",
  localUrl: "http://127.0.0.1",
  applyPath: "/setup-api/trial/apply",
  tunnelPath: "/setup-api/trial/tunnel",
  tunnelUrlFile: "/home/clawbox/clawbox/data/cloudflared/tunnel.url",
  buildInfoFile: "/home/clawbox/clawbox/.next/build-info.json",
  desktopMarker: "/home/clawbox/clawbox/data/trial-desktop-reached",
  claimDir: "/run/clawbox-trial",
  claimFile: "claim.json",
  boxTunnelFile: "box-tunnel.json",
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
  /** Short enough that the whole ack settles inside the unit's stop timeout. */
  ackBackoffMaxMs: 10_000,
};

const ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const TOKEN_RE = /^[A-Za-z0-9_-]{32,256}$/;
const CLAWAI_TOKEN_RE = /^claw_[A-Za-z0-9_-]{8,512}$/;
const CLAWAI_TIERS = new Set(["free", "flash", "pro"]);
const TUNNEL_URL_RE = /^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.(?:trycloudflare\.com|clawbox\.tech)$/;
const LOCALE_RE = /^[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]{2,8})?$/;
const SHA_RE = /^[0-9a-f]{7,40}$/;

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
  const tmp = `${file}.${process.pid}.tmp`;
  fs.rmSync(tmp, { force: true });
  fs.writeFileSync(tmp, content, { mode: 0o644, flag: "wx" });
  fs.chmodSync(tmp, 0o644);
  fs.renameSync(tmp, file);
  return true;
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
    sleep: (ms, signal) => new Promise((resolve) => {
      if (signal?.aborted) return resolve();
      const timer = setTimeout(resolve, ms);
      signal?.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
    }),
    isClaimed: () => fs.existsSync(o.claimedMarker),
    readClaimed: () => {
      try {
        return JSON.parse(fs.readFileSync(o.claimedMarker, "utf-8"));
      } catch {
        return null;
      }
    },
    markClaimed: (record) => {
      fs.mkdirSync(path.dirname(o.claimedMarker), { recursive: true });
      fs.writeFileSync(o.claimedMarker, `${JSON.stringify(record)}\n`, { mode: 0o644 });
    },
    readTunnelUrl: () => readTunnelUrl(o.tunnelUrlFile),
    writeClaim: (claim) => writeClaimFile(o.claimDir, o.claimFile, claim),
    removeClaim: () => fs.rmSync(path.join(o.claimDir, o.claimFile), { force: true }),
    writeBoxTunnel: (boxTunnel) => writeClaimFile(o.claimDir, o.boxTunnelFile, boxTunnel),
    removeBoxTunnel: () => fs.rmSync(path.join(o.claimDir, o.boxTunnelFile), { force: true }),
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

/** Wait until the tunnel's URL is recorded and reaches this box's web server. */
async function waitForTunnel(deps, signal) {
  let said = false;
  while (!signal.aborted) {
    const url = deps.readTunnelUrl();
    if (url && (await tunnelAnswers(deps, url, signal))) return url;
    if (!said) {
      deps.log("waiting for the tunnel to come up");
      said = true;
    }
    await deps.sleep(deps.options.tunnelRetryMs, signal);
  }
  return null;
}

function retryable(status) {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

const BOX_TUNNEL_HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.clawbox\.tech$/;
const BOX_TUNNEL_TOKEN_RE = /^[A-Za-z0-9+/=_-]{20,4096}$/;

/**
 * The named `.clawbox.tech` tunnel the ready answer handed over (SPEC section
 * 0): the web server switches to it through src/lib/named-tunnel.ts, the code
 * the device heartbeat uses, from a root-owned file it can read and never
 * write. Then the agent waits for the tunnel to serve `https://<hostname>`;
 * when it does not within `namedWaitMs`, the quick tunnel stays.
 */
async function switchToNamedTunnel(deps, st, hostname, token, signal) {
  const o = deps.options;
  const target = `https://${hostname}`;
  st.handedTokens.add(token);
  try {
    deps.writeBoxTunnel({ hostname, token });
    const res = await request(deps, `${o.localUrl}${o.tunnelPath}`, { body: { hostname } });
    if (!res.ok) {
      deps.log(`the web server did not take the named tunnel: HTTP ${res.status}`);
      return;
    }
  } catch (err) {
    deps.log(`could not hand the named tunnel over: ${err?.code || err?.name || "error"}`);
    return;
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
      return;
    }
    await deps.sleep(o.tunnelRetryMs, signal);
  }
  deps.log("the named tunnel did not come up; the quick tunnel stays");
}

/**
 * One ready ping: `{vmId, tunnelUrl, version, sha, state}`, and
 * `requestBoxTunnelToken` while the box is not on a named hostname. A
 * `boxTunnel` in the answer is switched to before the next ping, which then
 * reports that hostname. Answers whether the portal took the ping.
 */
async function ping(deps, st, signal) {
  const { config } = deps;
  const current = deps.readTunnelUrl();
  if (current && current !== st.tunnelUrl) {
    deps.log(`tunnel moved: ${current}`);
    st.tunnelUrl = current;
  }
  const onNamed = /\.clawbox\.tech$/.test(st.tunnelUrl ?? "");
  const res = await request(deps, `${config.portalUrl}${PORTAL.readyPath}`, {
    bearer: config.secret,
    body: {
      vmId: config.vmId,
      tunnelUrl: st.tunnelUrl,
      version: deps.version() ?? "unknown",
      sha: deps.sha() ?? "unknown",
      state: st.state,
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
    await switchToNamedTunnel(deps, st, bt.hostname, bt.token, signal);
    return { ok: true, switched: true };
  }
  return { ok: true };
}

/**
 * Before the first ready ping: has the web server get ClawBox AI ready for the
 * claim's token (`POST /setup-api/trial/apply {prepare: true}`), so the claim
 * swaps the token on a running gateway instead of restarting it twice. Never
 * fatal: a box that could not prepare still takes its claim, the slow way.
 * True when the web server answered that it is prepared.
 */
export async function prepareClawai(deps, signal = new AbortController().signal) {
  const o = deps.options;
  let answered = 0;
  for (let attempt = 1; attempt <= o.prepareAttempts && !signal.aborted; attempt += 1) {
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
        return true;
      }
      deps.log(`ClawBox AI not prepared: HTTP ${res.status}`);
      answered += 1;
      if (!retryable(res.status) || answered >= 2) return false;
    } catch (err) {
      if (signal.aborted) return false;
      deps.log(`ClawBox AI prepare failed: ${err?.name || "error"}`);
    }
    if (attempt < o.prepareAttempts) await deps.sleep(o.tunnelRetryMs, signal);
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
  if (deps.isClaimed()) {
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
        if (r.ok) {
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
  deps.log(`claim ${short(claim.claimId)} (journey ${short(claim.journeyId)}): applying`);
  let ok = false;
  let error = null;
  try {
    deps.writeClaim({ ...claim, portalUrl: config.portalUrl, receivedAt: new Date(receivedMs).toISOString() });
    for (let attempt = 1; attempt <= 2 && !ok; attempt += 1) {
      try {
        const res = await request(deps, `${o.localUrl}${o.applyPath}`, { body: { claimId: claim.claimId } });
        let body = null;
        try {
          body = await res.json();
        } catch {
          /* below */
        }
        ok = res.ok && body?.ok === true;
        error = ok ? null : (typeof body?.code === "string" ? body.code : `http_${res.status}`);
        if (!ok && !retryable(res.status)) break;
      } catch (err) {
        error = "apply_unreachable";
        deps.log(`apply request failed: ${err?.name || "error"}`);
      }
      if (!ok && attempt < 2) await deps.sleep(2_000);
    }
  } catch (err) {
    error = "claim_file";
    deps.log(`could not hand the claim to the web server: ${err?.code || err?.name || "error"}`);
  }
  const appliedMs = deps.now();
  deps.log(ok ? `applied in ${appliedMs - receivedMs} ms` : `apply failed (${error}) after ${appliedMs - receivedMs} ms`);
  const record = { claimId: claim.claimId, journeyId: claim.journeyId, ok };
  const mark = (acked) => {
    try {
      deps.markClaimed({ ...record, acked, at: new Date(deps.now()).toISOString() });
    } catch (err) {
      deps.log(`could not record the claim: ${err?.code || err?.name || "error"}`);
    }
  };
  mark(false);

  let acked = false;
  for (let attempt = 1; attempt <= o.ackAttempts && !acked; attempt += 1) {
    try {
      const res = await request(deps, portal(PORTAL.ackPath), {
        bearer: config.secret,
        body: { vmId: config.vmId, claimId: claim.claimId, ok, ...(error ? { error } : {}), timings: { receivedMs, appliedMs } },
      });
      if (res.ok) {
        acked = true;
        break;
      }
      deps.log(`ack answered HTTP ${res.status}`);
      if (!retryable(res.status)) break;
    } catch (err) {
      deps.log(`ack failed: ${err?.name || "error"}`);
    }
    if (attempt < o.ackAttempts) await deps.sleep(backoffMs(attempt, { maxMs: o.ackBackoffMaxMs }));
  }
  deps.log(acked ? "acked" : "the portal did not take the ack");

  try {
    deps.removeClaim();
  } catch {
    /* /run is cleared at boot anyway */
  }
  if (acked) mark(true);
  return ok ? "claimed" : "failed";
}

/**
 * A claimed VM, for as long as the unit runs: the ready ping every 60 s with
 * state "claimed", and the owner's first desktop reported once to the
 * journey route, `{vmId, journeyId, event: "desktop"}` with the bearer. The web
 * server (which never sees the bearer) only leaves the request: the file
 * `data/trial-desktop-reached`. A failed claim reports nothing more.
 */
export async function runClaimed(deps, signal = new AbortController().signal) {
  const { config, options: o } = deps;
  const record = deps.readClaimed();
  if (!record || record.ok !== true) return "retired";
  const st = { tunnelUrl: await waitForTunnel(deps, signal), state: "claimed", handedTokens: new Set() };
  if (!st.tunnelUrl) return "stopped";
  let journeyDone = typeof record.journeyAt === "string" || !matches(ID_RE, record.journeyId);
  let journeyFailures = 0;
  let nextPing = 0;
  while (!signal.aborted) {
    if (deps.now() >= nextPing) {
      nextPing = deps.now() + o.readyIntervalMs;
      try {
        const r = await ping(deps, st, signal);
        if (!r.ok) deps.log(`ready ping refused: HTTP ${r.status}`);
      } catch (err) {
        if (!signal.aborted) deps.log(`ready ping failed: ${err?.name || "error"}`);
      }
    }
    if (!journeyDone && deps.desktopReached()) {
      try {
        const res = await request(deps, `${config.portalUrl}${PORTAL.journeyPath}`, {
          bearer: config.secret,
          body: { vmId: config.vmId, journeyId: record.journeyId, event: "desktop" },
          signal,
        });
        if (res.ok || !retryable(res.status)) {
          journeyDone = true;
          deps.log(res.ok ? "journey: desktop reported" : `journey answered HTTP ${res.status}`);
          try {
            deps.markClaimed({ ...record, journeyAt: new Date(deps.now()).toISOString() });
          } catch {
            /* reported once more after a restart at worst; the portal keeps the first */
          }
        } else {
          journeyFailures += 1;
        }
      } catch (err) {
        if (!signal.aborted) journeyFailures += 1;
      }
      if (journeyFailures >= 10) {
        journeyDone = true;
        deps.log("journey: the portal did not take the desktop event");
      }
    }
    await deps.sleep(journeyDone ? Math.max(0, nextPing - deps.now()) : o.journeyCheckMs, signal);
  }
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
    if (writeClawaiEnv(DEFAULTS.clawaiEnvFile, parsed.config.portalUrl)) {
      execFileSync("systemctl", ["try-restart", "clawbox-setup.service"], { stdio: "ignore", timeout: 120_000 });
      execFileSync("systemctl", ["try-restart", "--no-block", "clawbox-gateway.service"], { stdio: "ignore", timeout: 30_000 });
      console.log("[trial-pool] ClawBox AI set to the portal's origin; web server restarted");
    }
  } catch (err) {
    console.error(`[trial-pool] ClawBox AI endpoints not set: ${err?.name || "error"}`);
    // Not left looking done, and no claim taken: systemd starts the agent
    // again (Restart=on-failure), which writes the file and restarts again.
    try { fs.rmSync(DEFAULTS.clawaiEnvFile, { force: true }); } catch { /* as it was */ }
    process.exit(1);
  }
  const controller = new AbortController();
  for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => controller.abort());
  const deps = systemDeps(parsed.config);
  if (!deps.isClaimed()) await prepareClawai(deps, controller.signal);
  const outcome = await runAgent(deps, controller.signal);
  console.log(`[trial-pool] pool phase: ${outcome}`);
  if (outcome === "claimed" || outcome === "already-claimed") {
    console.log(`[trial-pool] done: ${await runClaimed(deps, controller.signal)}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(`[trial-pool] stopped: ${err?.name || "error"}`);
    process.exit(1);
  });
}
