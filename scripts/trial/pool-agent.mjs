#!/usr/bin/env node
// ClawBox trial pool agent (TASK-3117, epic TASK-3116).
//
// A pool VM waits for its owner: tunnel up → a ready ping every 60 s → a 25 s
// long-poll for a claim → the claim applied on this box → an ack to the portal.
// Then it is done: the VM belongs to its owner and never polls again.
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
//   CLAWBOX_TRIAL_PORTAL_URL=<https>    optional, default https://clawbox.com
//
// Logs never carry the bearer, the login token or the ClawBox AI token, nor a
// response body (it could carry them); ids are shortened.

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

/** The portal contract, in one place. */
export const PORTAL = {
  readyPath: "/api/trial/pool/ready",
  claimPath: "/api/trial/pool/claim",
  ackPath: "/api/trial/pool/ack",
};

export const DEFAULTS = {
  portalUrl: "https://clawbox.com",
  localUrl: "http://127.0.0.1",
  applyPath: "/setup-api/trial/apply",
  tunnelUrlFile: "/home/clawbox/clawbox/data/cloudflared/tunnel.url",
  claimDir: "/run/clawbox-trial",
  claimFile: "claim.json",
  claimedMarker: "/var/lib/clawbox/trial-claimed",
  checkoutDir: "/home/clawbox/clawbox",
  readyIntervalMs: 60_000,
  claimWaitSeconds: 25,
  requestTimeoutMs: 15_000,
  tunnelRetryMs: 3_000,
  minClaimSpacingMs: 1_000,
  backoffBaseMs: 1_000,
  backoffMaxMs: 60_000,
  refusedBackoffMaxMs: 300_000,
  ackAttempts: 8,
  /** Short enough that the whole ack settles inside the unit's stop timeout. */
  ackBackoffMaxMs: 10_000,
};

const ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const TOKEN_RE = /^[A-Za-z0-9_-]{32,256}$/;
const CLAWAI_TOKEN_RE = /^claw_[A-Za-z0-9_-]{8,512}$/;
const CLAWAI_TIERS = new Set(["free", "flash", "pro"]);
const TUNNEL_URL_RE = /^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.(?:trycloudflare\.com|clawbox\.tech)$/;
const CLAWAI_OUTCOMES = new Set(["started", "busy", "none", "failed"]);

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
  let portalUrl = (env.CLAWBOX_TRIAL_PORTAL_URL || DEFAULTS.portalUrl).trim().replace(/\/+$/, "");
  try {
    const url = new URL(portalUrl);
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) throw new Error("bad");
    portalUrl = url.origin + url.pathname.replace(/\/+$/, "");
  } catch {
    return { ok: false, error: "CLAWBOX_TRIAL_PORTAL_URL is not an https URL" };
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
  const owner = {};
  if (c.owner && typeof c.owner === "object") {
    if (typeof c.owner.name === "string" && c.owner.name.trim()) owner.name = c.owner.name.trim().slice(0, 120);
    if (typeof c.owner.email === "string" && /^[^\s@]{1,64}@[^\s@]{1,190}$/.test(c.owner.email.trim())) owner.email = c.owner.email.trim();
  }
  if (Object.keys(owner).length) claim.owner = owner;
  return claim;
}

/** The tunnel's public URL from run-tunnel.sh's record, or null. Root reads a
 *  clawbox-owned file here: no link anywhere on its path, no FIFO, a few bytes,
 *  and nothing but a tunnel URL ever leaves this function. */
export function readTunnelUrl(file) {
  let fd;
  try {
    if (fs.realpathSync(file) !== path.resolve(file)) return null;
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > 512) return null;
    const buf = Buffer.alloc(512);
    const n = fs.readSync(fd, buf, 0, 512, 0);
    const url = buf.subarray(0, n).toString("utf-8").trim();
    return validTunnelUrl(url) ? url : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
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

function readVersion(checkoutDir) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(checkoutDir, "package.json"), "utf-8"));
    return typeof pkg.version === "string" ? pkg.version : null;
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
    markClaimed: (record) => {
      fs.mkdirSync(path.dirname(o.claimedMarker), { recursive: true });
      fs.writeFileSync(o.claimedMarker, `${JSON.stringify(record)}\n`, { mode: 0o644 });
    },
    readTunnelUrl: () => readTunnelUrl(o.tunnelUrlFile),
    writeClaim: (claim) => writeClaimFile(o.claimDir, o.claimFile, claim),
    removeClaim: () => fs.rmSync(path.join(o.claimDir, o.claimFile), { force: true }),
    version: () => readVersion(o.checkoutDir),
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

/** Wait until the tunnel's URL is recorded and reaches this box's web server. */
async function waitForTunnel(deps, signal) {
  let said = false;
  while (!signal.aborted) {
    const url = deps.readTunnelUrl();
    if (url) {
      try {
        const res = await request(deps, `${url}/login`, { method: "GET", signal });
        if (res.status >= 200 && res.status < 400) return url;
      } catch {
        /* not routable yet */
      }
    }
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

/**
 * The whole life of a pool VM. Resolves with how it ended:
 * "claimed" (applied and acked), "failed" (a claim the box could not apply),
 * "already-claimed" (an earlier run finished) or "stopped".
 */
export async function runAgent(deps, signal = new AbortController().signal) {
  const { config, options: o } = deps;
  if (deps.isClaimed()) {
    deps.log("this VM has been claimed already; nothing to do");
    return "already-claimed";
  }

  let tunnelUrl = await waitForTunnel(deps, signal);
  if (!tunnelUrl) return "stopped";
  deps.log(`tunnel up: ${tunnelUrl}`);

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
      const current = deps.readTunnelUrl();
      if (current && current !== tunnelUrl) {
        deps.log(`tunnel moved: ${current}`);
        tunnelUrl = current;
      }
      let wait = o.readyIntervalMs;
      try {
        const res = await request(deps, portal(PORTAL.readyPath), {
          bearer: config.secret,
          body: { vmId: config.vmId, tunnelUrl, version: deps.version() },
          signal: readySignal,
        });
        if (res.ok) {
          if (failures > 0 || !readySeen) deps.log("ready");
          failures = 0;
          readySeen = true;
          announceReady();
        } else {
          failures += 1;
          deps.log(`ready ping refused: HTTP ${res.status}`);
          if (!readySeen) wait = backoffMs(failures, { maxMs: res.status === 401 || res.status === 403 ? o.refusedBackoffMaxMs : o.backoffMaxMs });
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
  await Promise.race([firstReady, new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }))]);
  let failures = 0;
  while (!signal.aborted && !claim) {
    const started = deps.now();
    let res;
    try {
      res = await request(deps, portal(PORTAL.claimPath), {
        bearer: config.secret,
        body: { vmId: config.vmId, waitSeconds: o.claimWaitSeconds },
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
      claim = parseClaim(body, deps.now());
      if (!claim) {
        failures += 1;
        deps.log("claim refused by this box: missing or invalid fields");
        // Said to the portal when the claim names itself, so its owner is given
        // another VM; nothing was applied, and this one stays in the pool.
        const claimId = body?.claim?.claimId ?? body?.claimId;
        if (matches(ID_RE, claimId)) {
          await request(deps, portal(PORTAL.ackPath), {
            bearer: config.secret,
            body: { vmId: config.vmId, claimId, ok: false, error: "invalid_claim", appliedMs: 0, tunnelUrl },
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

  // Apply, then ack. The ready pings have stopped: this VM is taken. From here
  // the run settles the claim even when the unit is being stopped (each call
  // keeps its own timeout), so a claim the portal handed out is always applied
  // and answered, and the marker is down before the ack, so no restart can
  // take a second claim on a box that already has one.
  const t0 = deps.now();
  deps.log(`claim ${short(claim.claimId)} (journey ${short(claim.journeyId)}): applying`);
  let ok = false;
  let error = null;
  let clawai = null;
  try {
    deps.writeClaim({ ...claim, portalUrl: config.portalUrl, receivedAt: new Date(t0).toISOString() });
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
        if (CLAWAI_OUTCOMES.has(body?.clawai)) clawai = body.clawai;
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
  const appliedMs = deps.now() - t0;
  deps.log(ok ? `applied in ${appliedMs} ms (ClawBox AI: ${clawai ?? "?"})` : `apply failed (${error}) after ${appliedMs} ms`);
  const mark = (acked) => {
    try {
      deps.markClaimed({ claimId: claim.claimId, ok, acked, at: new Date(deps.now()).toISOString() });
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
        body: { vmId: config.vmId, claimId: claim.claimId, journeyId: claim.journeyId, ok, error, appliedMs, tunnelUrl, clawai },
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

async function main() {
  const parsed = readConfig(process.env);
  if (!parsed.ok) {
    console.error(`[trial-pool] ${parsed.error}`);
    // systemd starts it again (Restart=on-failure): once a minute, not every 10 s.
    await new Promise((resolve) => setTimeout(resolve, 60_000));
    process.exit(2);
  }
  const controller = new AbortController();
  for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => controller.abort());
  const outcome = await runAgent(systemDeps(parsed.config), controller.signal);
  console.log(`[trial-pool] done: ${outcome}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(`[trial-pool] stopped: ${err?.name || "error"}`);
    process.exit(1);
  });
}
