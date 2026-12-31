import crypto from "crypto";
import fs from "fs/promises";
import path from "./runtime-path";
import { CLOUDFLARED_DIR, getTunnelServiceState, startTunnelService } from "./cloudflared";
import { get as getConfigValue, getKnownMany } from "./config-store";
import { processStore } from "./process-store";
import { migrateLegacyPortalUrl } from "./portal-legacy-domain";
import {
  type NamedTunnelCredential,
  clearNamedTunnelCredential,
  isBoxTunnelHostname,
  isRefusedToken,
  isValidTunnelToken,
  readNamedTunnelCredential,
  tunnelModePath,
  writeNamedTunnelCredential,
} from "./named-tunnel";
import { isTrialClaimAwaitingAccount, isUnclaimedTrialBox } from "./trial";

const DEVICE_ID_FILE = path.join(CLOUDFLARED_DIR, "device-id");
const PORTAL_HEARTBEAT_URL = migrateLegacyPortalUrl(
  process.env.PORTAL_HEARTBEAT_URL?.trim() ||
  "https://clawbox.com/api/portal/devices/heartbeat",
);
const CLAWBOX_AI_TOKEN_CONFIG_KEY = "clawai_token";
// Spelled here rather than imported from `./subscription-link`, which would pull
// the portal-tier lookup into the heartbeat's graph for one string; the
// subscription-link suite pins the two spellings together.
const SUBSCRIPTION_LINK_TOKEN_KEY = "subscription_link_token";
const MACHINE_ID_FILE = "/etc/machine-id";

// In-memory cache of the last URL we successfully pushed. Survives the lifetime
// of the Next.js server process — long enough that a polling status endpoint
// won't re-push the same URL on every poll, but short enough that any restart
// (which is when cloudflared also restarts and the URL changes anyway) clears
// it cleanly.
let lastPushedUrl: string | null = null;
let inFlight: Promise<void> | null = null;
// Set when the portal reported a box hostname other than the one on file and
// sent no token with it: the next push asks for one. In memory only — a
// restart re-derives it from the next answer.
let hostnameMismatch = false;

/**
 * The box's stable id (`dev_` + 16 hex). Also the value the coding Machines tag
 * their EC2 instances with (src/lib/coding-machines-ec2.ts), so a box only ever
 * touches its own.
 */
export function getOrCreateDeviceId(): Promise<string> {
  // One resolution at a time, shared: two first callers (a heartbeat and an
  // EC2 session) would otherwise each make a different random id, and an
  // instance tagged with the losing one would never be found again. Cleared
  // once it settles, so a failed write is tried again by the next call.
  if (!deviceIdState.pending) {
    deviceIdState.pending = resolveDeviceId().finally(() => {
      deviceIdState.pending = null;
    });
  }
  return deviceIdState.pending;
}

const deviceIdState = processStore<{ pending: Promise<string> | null }>("portal-device-id", () => ({ pending: null }));

async function resolveDeviceId(): Promise<string> {
  // Three-tier resolution, picked so the *same physical Pi* always
  // surfaces under the same portal entry even when state gets wiped:
  //
  // 1. The per-install file we wrote previously — highest priority so a
  //    rare base-image rebuild that regenerates /etc/machine-id doesn't
  //    invalidate an already-paired device.
  // 2. /etc/machine-id — stable across data-dir wipes (SD re-image,
  //    factory reset, fresh container) on the same physical device.
  //    Hex-encoded by systemd; we take the first 16 hex chars to match
  //    the existing dev_[a-f0-9]{16} shape so the server doesn't have
  //    to special-case the format.
  // 3. Fresh random — fallback for non-Linux dev hosts and for the rare
  //    case where /etc/machine-id is empty/unreadable.
  try {
    const raw = (await fs.readFile(DEVICE_ID_FILE, "utf-8")).trim();
    if (/^dev_[a-f0-9]{16}$/.test(raw)) return raw;
  } catch {
    // Missing or unreadable — fall through.
  }

  if (process.platform === "linux") {
    try {
      const machineId = (await fs.readFile(MACHINE_ID_FILE, "utf-8")).trim();
      if (/^[a-f0-9]{32}$/.test(machineId)) {
        const id = `dev_${machineId.slice(0, 16)}`;
        await fs.mkdir(CLOUDFLARED_DIR, { recursive: true });
        await fs.writeFile(DEVICE_ID_FILE, id, { mode: 0o600 });
        return id;
      }
    } catch {
      // /etc/machine-id missing (rare, but possible inside minimal
      // containers) — fall through to random.
    }
  }

  const id = `dev_${crypto.randomBytes(8).toString("hex")}`;
  await fs.mkdir(CLOUDFLARED_DIR, { recursive: true });
  await fs.writeFile(DEVICE_ID_FILE, id, { mode: 0o600 });
  return id;
}

// Derive the default device name from the deviceId so a given physical
// device always advertises the same suggested name across heartbeats.
// (The server preserves the user's chosen name once a record exists, but
// we still send a name on every push to cover the very-first-push and
// post-deletion-recreate cases — without this, those paths would burn
// through new random suffixes on every poll until a record stuck.)
function deriveDeviceName(deviceId: string): string {
  const suffix = crypto
    .createHash("sha256")
    .update(deviceId)
    .digest("hex")
    .slice(0, 4)
    .toUpperCase();
  return `ClawBox-${suffix}`;
}

async function readPortalToken(key: string): Promise<string | null> {
  try {
    const raw = await getConfigValue(key);
    if (typeof raw !== "string") return null;
    const trimmed = raw.trim();
    return trimmed.startsWith("claw_") ? trimmed : null;
  } catch {
    return null;
  }
}

/**
 * The credential the heartbeat names the owner's account with: the ClawBox AI
 * token, or — on a box whose subscription is linked for its plan alone
 * (TASK-2501) — the link's. The heartbeat registers the DEVICE with the
 * account (Remote Control's tunnel hangs off it); it spends no AI, so the
 * link's token is as good an account credential here as the chat one.
 */
async function readClawAiToken(): Promise<string | null> {
  return (await readPortalToken(CLAWBOX_AI_TOKEN_CONFIG_KEY))
    ?? (await readPortalToken(SUBSCRIPTION_LINK_TOKEN_KEY));
}

/**
 * Does the store POSITIVELY hold no account credential — neither the ClawBox AI
 * token nor a linked subscription's? False when it cannot be read: a store that
 * failed to open is not an unpaired box, and revoking on it would take the
 * owner's named hostname away over a read error.
 */
async function storeHoldsNoAccountToken(): Promise<boolean> {
  const { values, known } = await getKnownMany([CLAWBOX_AI_TOKEN_CONFIG_KEY, SUBSCRIPTION_LINK_TOKEN_KEY]);
  if (!known) return false;
  const isToken = (raw: unknown) => typeof raw === "string" && raw.trim().startsWith("claw_");
  return !isToken(values[CLAWBOX_AI_TOKEN_CONFIG_KEY]) && !isToken(values[SUBSCRIPTION_LINK_TOKEN_KEY]);
}

/**
 * The account left the box — a subscription unlinked, a ClawBox AI sign-out —
 * and no other account credential remains: the named tunnel the heartbeat
 * provisioned for that account must not go on serving its hostname. Revokes it
 * and drops the tunnel back to the quick one (only restarting a tunnel that is
 * running). A box still holding either token keeps its tunnel: the hostname is
 * the device's under that account. Never throws. True only when the named
 * tunnel is gone: its credential removed and no tunnel left serving on it (a
 * failed restart is reported false and retried by the next pass).
 *
 * Called by the unlink at once (`/setup-api/ai-models/subscription-link`), and
 * by every heartbeat that finds no account token, which covers a sign-out —
 * except on a trial box still waiting for its claim or for that claim's
 * ClawBox AI token (`pushNow`).
 */
export async function revokeNamedTunnelWithoutAccount(reason: string): Promise<boolean> {
  try {
    if (!(await storeHoldsNoAccountToken())) return false;
    if (await readNamedTunnelCredential()) return await revokeNamedTunnel(reason);
    return (await retryStaleNamedTunnel(reason)) ?? false;
  } catch (err) {
    console.warn("[portal-heartbeat] could not revoke the named tunnel:", err instanceof Error ? err.message : err);
    return false;
  }
}

/**
 * Nothing on file — but an earlier revoke (an unlink, a sign-out, or the
 * portal's own) may have removed the credential and then failed to restart the
 * tunnel, which leaves the old cloudflared serving the hostname on the token it
 * was started with. Every heartbeat and every unlink retries that restart until
 * the named tunnel is no longer running. Null when no such tunnel runs;
 * otherwise whether the restart went through.
 */
async function retryStaleNamedTunnel(reason: string): Promise<boolean | null> {
  if (!(await staleNamedTunnelRunning())) return null;
  console.warn(`[portal-heartbeat] the named tunnel still runs without its credential (${reason}); restarting it`);
  return restartTunnelIfRunning("named tunnel revoked, retried");
}

/**
 * Internal: actually do the POST. Caller must hold the inFlight slot
 * (the two public entry points below check `if (inFlight) return` and
 * assign to it). Always clears `inFlight` on settle so a stuck
 * promise can't permanently lock the helper.
 */
async function pushNow(tunnelUrl: string): Promise<void> {
  try {
    const token = await readClawAiToken();
    if (!token) {
      // A trial box nobody has claimed yet never had an account: its named
      // tunnel came from the trial pool, and it stays reachable on it. So it
      // does while a claim's own ClawBox AI token is still being saved.
      if ((await readNamedTunnelCredential()) && ((await isUnclaimedTrialBox()) || (await isTrialClaimAwaitingAccount()))) return;
      // No account on the box any more: whatever named tunnel an earlier
      // account was given is not this box's to serve.
      await revokeNamedTunnelWithoutAccount("no ClawBox account is linked to this box");
      return;
    }
    // A revoke the portal asked for (unpaired, or no named tunnel for this box
    // any more) leaves the account token on the box, so the retry above never
    // runs for it: retry here too.
    await retryStaleNamedTunnel("an earlier revoke could not restart the tunnel").catch(() => null);

    const deviceId = await getOrCreateDeviceId();
    const name = deriveDeviceName(deviceId);

    const stored = await readNamedTunnelCredential();
    // Ask for the named tunnel's run token only when there is none on file, or
    // the portal has since reported a different hostname. The portal fetches
    // it from Cloudflare per request, so asking on every beat would cost it an
    // API call every five minutes per box for nothing.
    const requestBoxTunnelToken = !stored || hostnameMismatch;

    const res = await fetch(PORTAL_HEARTBEAT_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        deviceId,
        tunnelUrl,
        name,
        ...(requestBoxTunnelToken ? { requestBoxTunnelToken: true } : {}),
      }),
    });

    if (res.ok) {
      lastPushedUrl = tunnelUrl;
      const answer: unknown = await res.json().catch(() => null);
      // The account may have left the box (an unlink, a sign-out) or changed
      // while the request was out: the answer was for the account that asked.
      if ((await readClawAiToken()) !== token) {
        await revokeNamedTunnelWithoutAccount("the account left while the heartbeat was answered");
        return;
      }
      await applyBoxTunnel(answer, stored);
      // And should it leave while the credential was written, the unlink's own
      // revoke may have run before the file landed: ask once more, after it.
      await revokeNamedTunnelWithoutAccount("the account left while the named tunnel was written");
    } else if (res.status === 401 || res.status === 403) {
      // Token revoked or unpaired — stop trying until a config change clears
      // the in-memory state via process restart.
      console.warn(`[portal-heartbeat] auth rejected (${res.status}); will not retry until restart`);
      lastPushedUrl = tunnelUrl;
      // An unpaired box has no business serving the account's named hostname.
      if (stored) await revokeNamedTunnel("the portal no longer accepts this box");
    } else {
      const detail = await res.text().catch(() => "");
      console.warn(`[portal-heartbeat] push failed ${res.status}: ${detail.slice(0, 200)}`);
    }
  } catch (err) {
    console.warn("[portal-heartbeat] push error:", err instanceof Error ? err.message : err);
  } finally {
    inFlight = null;
  }
}

/**
 * Restart clawbox-tunnel so run-tunnel.sh re-reads the credential — but only
 * while it is running. A box whose owner switched Remote Access off must not
 * have it switched back on by a heartbeat. True when no tunnel runs on the old
 * credential any more: the unit is stopped, or its restart went through.
 */
export async function restartTunnelIfRunning(reason: string): Promise<boolean> {
  try {
    const state = await getTunnelServiceState();
    if (state === "inactive" || state === "failed") return true;
    // Not known to be stopped, and not known to be running: nothing is
    // restarted, and nothing is claimed.
    if (state !== "active" && state !== "activating") return false;
    const { bootPersisted, bootPersistWarning } = await startTunnelService();
    console.log(`[portal-heartbeat] restarted the tunnel: ${reason}`);
    if (!bootPersisted) console.warn(`[portal-heartbeat] ${bootPersistWarning}`);
    return true;
  } catch (err) {
    console.warn("[portal-heartbeat] tunnel restart failed:", err instanceof Error ? err.message : err);
    return false;
  }
}

/**
 * A named tunnel still running on a credential that is no longer on file.
 * run-tunnel.sh writes `named` to tunnel.mode while it serves one and removes
 * the file when it exits, so this survives a restart of this process too.
 */
async function staleNamedTunnelRunning(): Promise<boolean> {
  let mode: string;
  try {
    mode = (await fs.readFile(tunnelModePath(), "utf-8")).trim();
  } catch {
    return false;
  }
  if (mode !== "named") return false;
  if (await readNamedTunnelCredential()) return false;
  const state = await getTunnelServiceState();
  return state === "active" || state === "activating";
}

/**
 * Forget the named tunnel and drop back to the quick one. True only when the
 * credential was on disk, is now gone, and no tunnel still runs on it: a file
 * that could not be removed is still served, and so is one whose tunnel could
 * not be restarted, so neither is reported as revoked.
 */
async function revokeNamedTunnel(reason: string): Promise<boolean> {
  hostnameMismatch = false;
  if (!(await clearNamedTunnelCredential())) return false;
  console.warn(`[portal-heartbeat] named tunnel credential removed (${reason}); back to the quick tunnel`);
  return restartTunnelIfRunning("named tunnel revoked");
}

/**
 * Act on the `boxTunnel` field of a successful heartbeat answer. Never logs
 * the token, never throws.
 *
 *   absent            → the portal has no named tunnel for this box (never
 *                       provisioned, the device was removed, or the feature is
 *                       off server-side). A credential on file is revoked.
 *   same hostname     → keep; a token that differs is a rotation and replaces it.
 *   new hostname      → store it when the answer carries a token; otherwise ask
 *                       for one on the next beat.
 *
 * A token cloudflared already refused (run-tunnel.sh records its fingerprint)
 * is not stored again, so a dead token cannot bounce the tunnel every beat.
 */
async function applyBoxTunnel(answer: unknown, stored: NamedTunnelCredential | null): Promise<void> {
  try {
    if (!answer || typeof answer !== "object") return;
    const body = answer as { success?: unknown; boxTunnel?: unknown };
    // Only an answer that says it succeeded can say "no tunnel for you".
    if (body.success !== true) return;

    const boxTunnel =
      body.boxTunnel && typeof body.boxTunnel === "object"
        ? (body.boxTunnel as { hostname?: unknown; token?: unknown })
        : null;
    if (!boxTunnel || !isBoxTunnelHostname(boxTunnel.hostname)) {
      hostnameMismatch = false;
      if (stored) await revokeNamedTunnel("the portal no longer reports one for this box");
      return;
    }

    const hostname = boxTunnel.hostname;
    const offered = isValidTunnelToken(boxTunnel.token) ? boxTunnel.token : null;
    const sameHost = stored?.hostname === hostname;

    if (!offered || (sameHost && offered === stored?.token)) {
      hostnameMismatch = !sameHost;
      return;
    }
    if (await isRefusedToken(offered)) {
      hostnameMismatch = !sameHost;
      return;
    }

    await writeNamedTunnelCredential({ hostname, token: offered });
    hostnameMismatch = false;
    console.log(`[portal-heartbeat] named tunnel credential ${stored ? "updated" : "stored"}`);
    await restartTunnelIfRunning("named tunnel credential changed");
  } catch (err) {
    console.warn("[portal-heartbeat] box tunnel update failed:", err instanceof Error ? err.message : err);
  }
}

/**
 * Push the current tunnel URL to the portal so the user's Devices list stays
 * in sync without manual re-paste on every cloudflared restart. Fire-and-forget:
 * never throws, never blocks the caller, no-ops if anything is missing
 * (no token paired yet, no URL captured yet, network down).
 *
 * Skips when the URL hasn't changed since the last successful push —
 * that's the "URL drift" path, fired from the cloudflared status route.
 * For periodic liveness pings (lastSeenAt freshness), use
 * {@link pushHeartbeatTick} instead.
 */
export function pushHeartbeatIfChanged(tunnelUrl: string | null): void {
  if (!tunnelUrl) return;
  if (tunnelUrl === lastPushedUrl) return;
  if (inFlight) return;
  inFlight = pushNow(tunnelUrl);
}

/**
 * Periodic liveness ping. Pushes the current URL even when it hasn't
 * changed so the portal's `lastSeenAt < 10 min ago` check keeps the
 * device flagged as Online while it's actually alive.
 *
 * Triggered from the systemd timer (clawbox-heartbeat.timer) every
 * ~5 minutes via the GET /setup-api/portal/heartbeat-tick route, so
 * the cadence is well below the server's 10-minute staleness window
 * even with a missed beat or two during a network blip.
 *
 * Same fire-and-forget contract as `pushHeartbeatIfChanged`. Honours
 * the in-flight guard so a slow previous push doesn't pile a second
 * request on top.
 */
export function pushHeartbeatTick(tunnelUrl: string | null): void {
  if (inFlight) return;
  if (!tunnelUrl) {
    // Nothing to push yet, but a named tunnel left running without its
    // credential is retried all the same: it may be the very process that
    // has not published its URL.
    inFlight = retryStaleNamedTunnelOnTick();
    return;
  }
  inFlight = pushNow(tunnelUrl);
}

/** The tick's stale-tunnel retry when there is no URL to push. Never throws. */
async function retryStaleNamedTunnelOnTick(): Promise<void> {
  try {
    await retryStaleNamedTunnel("an earlier revoke could not restart the tunnel");
  } catch (err) {
    console.warn("[portal-heartbeat] stale tunnel retry failed:", err instanceof Error ? err.message : err);
  } finally {
    inFlight = null;
  }
}
