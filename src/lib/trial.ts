/**
 * The box side of a trial ClawBox on a cloud VM (TASK-3117, epic TASK-3116;
 * docs/agents/trial-vm.md).
 *
 * A box is a trial box while `/etc/clawbox/trial.env` exists — root 0600, so
 * the web server can see it but not read it. On every other box each function
 * here answers as if there were no trial, and nothing it guards changes.
 *
 * The pool agent (scripts/trial/pool-agent.mjs, root) hands a claim over as a
 * root-owned file in a root-owned directory: the clawbox account can read it
 * but never write it, so the file itself is the proof the claim came from the
 * agent. Applying it stores who claimed the box and the SHA-256 of the
 * one-time login token, never the token. The named tunnel the portal hands a
 * pool VM arrives the same way. The other direction never needs the agent's
 * bearer here: the owner's first desktop is a request file the agent reads.
 */
import crypto from "crypto";
import { constants as fsConstants } from "fs";
import fs from "fs/promises";
import path from "./runtime-path";
import { DATA_DIR, get, getKnown, set, setMany } from "./config-store";
import {
  isBoxTunnelHostname,
  isRefusedToken,
  isValidTunnelToken,
  readNamedTunnelCredential,
  writeNamedTunnelCredential,
} from "./named-tunnel";

export const TRIAL_ENV_PATH = "/etc/clawbox/trial.env";
export const TRIAL_CLAIM_DIR = "/run/clawbox-trial";
export const TRIAL_CLAIM_FILE = "claim.json";
export const TRIAL_BOX_TUNNEL_FILE = "box-tunnel.json";
/** A fresh one-time login for the claim's owner while they have no password (TASK-3569). */
export const TRIAL_RELOGIN_FILE = "relogin.json";
/** The owner's first desktop, left for the pool agent to report (it holds the bearer). */
export function trialDesktopMarkerPath(): string {
  return path.join(DATA_DIR, "trial-desktop-reached");
}

/** Written by the apply, once; its login link replaced by a refresh (`refreshTrialLogin`, also for a re-login, `applyTrialRelogin`), under the trial lock. */
export const TRIAL_RECORD_KEY = "trial";
/** Each written by its own writer, so no two read-modify-write the same value. */
export const TRIAL_LOGIN_USED_KEY = "trial_login_used_at";
/** The owner's first sign-in by a link, which a refresh never clears: the journey is reported once (TASK-3657). */
export const TRIAL_LOGIN_FIRST_KEY = "trial_login_first_at";
/**
 * The sign-in links a refresh replaced, newest last, `{sha256, keepUntil}`
 * (epoch ms, or null for the claim's whole life): one delivered again never
 * reopens (TASK-3657). The retention rule is `replacedLoginKeepUntil`; an
 * entry goes only once its `keepUntil` has passed, never to make room.
 */
export const TRIAL_LOGIN_REPLACED_KEY = "trial_login_replaced";
/** Replaced links still kept, past which a refresh refuses the NEW link (`too_many_login_links`) rather than forget an old one. */
export const TRIAL_LOGIN_REPLACED_MAX = 100;
export const TRIAL_PASSWORD_PENDING_KEY = "trial_password_pending";
export const TRIAL_DESKTOP_EVENT_KEY = "trial_desktop_event_at";
/** A named tunnel stored whose tunnel restart has not succeeded yet (`applyTrialBoxTunnel`). */
export const TRIAL_TUNNEL_RESTART_PENDING_KEY = "trial_tunnel_restart_pending";
/** The claim whose ClawBox AI sign-in has yet to run to a good end (the apply route, which bounds its retries). */
export const TRIAL_CLAWAI_PENDING_KEY = "trial_clawai_pending";

/** A login link the portal set to live longer is cut to this. */
export const TRIAL_LOGIN_MAX_LIFETIME_MS = 24 * 60 * 60 * 1000;
/** A refreshed login link lives at most this long (TASK-3657). */
export const TRIAL_LOGIN_REFRESH_MAX_MS = 15 * 60 * 1000;
/** Taken beyond it for the portal's clock, and cut to it. */
const TRIAL_LOGIN_REFRESH_SKEW_MS = 60 * 1000;
const SHA256_HEX_RE = /^[0-9a-fA-F]{64}$/;
const MAX_CLAIM_BYTES = 16 * 1024;

const ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
export const TRIAL_LOGIN_TOKEN_RE = /^[A-Za-z0-9_-]{32,256}$/;
const CLAWAI_TOKEN_RE = /^claw_[A-Za-z0-9_-]{8,512}$/;
const CLAWAI_TIERS = new Set(["free", "flash", "pro"]);

export type TrialClawaiTier = "free" | "flash" | "pro";

export interface TrialOwner {
  name?: string;
  email?: string;
  locale?: string;
}

export interface TrialClaim {
  claimId: string;
  journeyId: string;
  loginToken: string;
  loginTokenExpiresAt: string;
  owner?: TrialOwner;
  clawaiToken?: string;
  clawaiTier?: TrialClawaiTier;
  /** ClawKeep's own credential for the trial owner's portal account (TASK-3381); never in the record. */
  clawkeepToken?: string;
  portalUrl: string;
}

export interface TrialRecord {
  claimId: string;
  journeyId: string;
  claimedAt: string;
  loginTokenSha256: string;
  loginTokenExpiresAt: string;
  owner?: TrialOwner;
  portalUrl: string;
}

/** Does this box run as a trial VM? A stat, never a read. */
export async function isTrialBox(): Promise<boolean> {
  try {
    await fs.stat(TRIAL_ENV_PATH);
    return true;
  } catch {
    return false;
  }
}

function httpsOrigin(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) return null;
    return url.origin + url.pathname.replace(/\/+$/, "");
  } catch {
    return null;
  }
}

/** A claim as the box will apply it, or null. Checked again here: the agent's checks are its own. */
export function parseTrialClaim(raw: unknown, now = Date.now()): TrialClaim | null {
  if (!raw || typeof raw !== "object") return null;
  const c = raw as Record<string, unknown>;
  if (typeof c.claimId !== "string" || !ID_RE.test(c.claimId)) return null;
  if (typeof c.journeyId !== "string" || !ID_RE.test(c.journeyId)) return null;
  if (typeof c.loginToken !== "string" || !TRIAL_LOGIN_TOKEN_RE.test(c.loginToken)) return null;
  const expires = typeof c.loginTokenExpiresAt === "string" ? Date.parse(c.loginTokenExpiresAt) : NaN;
  if (!Number.isFinite(expires) || expires <= now) return null;
  const portalUrl = httpsOrigin(c.portalUrl);
  if (!portalUrl) return null;
  const claim: TrialClaim = {
    claimId: c.claimId,
    journeyId: c.journeyId,
    loginToken: c.loginToken,
    loginTokenExpiresAt: new Date(Math.min(expires, now + TRIAL_LOGIN_MAX_LIFETIME_MS)).toISOString(),
    portalUrl,
  };
  if (c.clawaiToken !== undefined && c.clawaiToken !== null && c.clawaiToken !== "") {
    if (typeof c.clawaiToken !== "string" || !CLAWAI_TOKEN_RE.test(c.clawaiToken)) return null;
    claim.clawaiToken = c.clawaiToken;
    if (typeof c.clawaiTier === "string" && CLAWAI_TIERS.has(c.clawaiTier)) claim.clawaiTier = c.clawaiTier as TrialClawaiTier;
  }
  if (c.clawkeepToken !== undefined && c.clawkeepToken !== null && c.clawkeepToken !== "") {
    if (typeof c.clawkeepToken !== "string" || !CLAWAI_TOKEN_RE.test(c.clawkeepToken)) return null;
    claim.clawkeepToken = c.clawkeepToken;
  }
  if (c.owner && typeof c.owner === "object") {
    const o = c.owner as Record<string, unknown>;
    const owner: TrialOwner = {};
    if (typeof o.name === "string" && o.name.trim()) owner.name = o.name.trim().slice(0, 120);
    if (typeof o.email === "string" && /^[^\s@]{1,64}@[^\s@]{1,190}$/.test(o.email.trim())) owner.email = o.email.trim();
    if (typeof o.locale === "string" && /^[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]{2,8})?$/.test(o.locale)) owner.locale = o.locale;
    if (owner.name || owner.email || owner.locale) claim.owner = owner;
  }
  return claim;
}

function ownedAlone(st: { uid: number; mode: number }, uid: number): boolean {
  return st.uid === uid && (st.mode & 0o022) === 0;
}

export type TrialClaimRead =
  | { kind: "claim"; claim: TrialClaim }
  | { kind: "none" }
  | { kind: "untrusted" }
  | { kind: "invalid" };

type RootJsonRead = { kind: "json"; raw: unknown } | { kind: "none" } | { kind: "untrusted" } | { kind: "invalid" };

/**
 * A JSON file the pool agent left, trusted only as a regular root-owned file
 * nobody else may write, in a root-owned directory nobody else may write.
 */
async function readAgentFile(dir: string, file: string, ownerUid: number): Promise<RootJsonRead> {
  let dirStat;
  try {
    dirStat = await fs.lstat(dir);
  } catch {
    return { kind: "none" };
  }
  if (!dirStat.isDirectory() || !ownedAlone(dirStat, ownerUid)) return { kind: "untrusted" };
  let handle;
  try {
    handle = await fs.open(path.join(dir, file), fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "ENOENT" ? { kind: "none" } : { kind: "untrusted" };
  }
  try {
    const st = await handle.stat();
    if (!st.isFile() || !ownedAlone(st, ownerUid)) return { kind: "untrusted" };
    if (st.size > MAX_CLAIM_BYTES) return { kind: "invalid" };
    const text = await handle.readFile("utf-8");
    try {
      return { kind: "json", raw: JSON.parse(text) };
    } catch {
      return { kind: "invalid" };
    }
  } finally {
    await handle.close();
  }
}

/** The claim the pool agent left (see readAgentFile). */
export async function readTrialClaimFile(dir = TRIAL_CLAIM_DIR, now = Date.now(), ownerUid = 0): Promise<TrialClaimRead> {
  const read = await readAgentFile(dir, TRIAL_CLAIM_FILE, ownerUid);
  if (read.kind !== "json") return read;
  const claim = parseTrialClaim(read.raw, now);
  return claim ? { kind: "claim", claim } : { kind: "invalid" };
}

export interface TrialRelogin {
  claimId: string;
  loginToken: string;
  loginTokenExpiresAt: string;
}

export type TrialReloginRead =
  | { kind: "relogin"; relogin: TrialRelogin }
  | { kind: "none" }
  | { kind: "untrusted" }
  | { kind: "invalid" };

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

/** The re-login the pool agent left (see readAgentFile): the claim's id, a token, an ISO expiry not past. */
export async function readTrialReloginFile(dir = TRIAL_CLAIM_DIR, now = Date.now(), ownerUid = 0): Promise<TrialReloginRead> {
  const read = await readAgentFile(dir, TRIAL_RELOGIN_FILE, ownerUid);
  if (read.kind !== "json") return read;
  const r = read.raw as Record<string, unknown> | null;
  if (!r || typeof r !== "object") return { kind: "invalid" };
  if (typeof r.claimId !== "string" || !ID_RE.test(r.claimId)) return { kind: "invalid" };
  if (typeof r.loginToken !== "string" || !TRIAL_LOGIN_TOKEN_RE.test(r.loginToken)) return { kind: "invalid" };
  const expires = typeof r.loginTokenExpiresAt === "string" && ISO_DATE_RE.test(r.loginTokenExpiresAt) ? Date.parse(r.loginTokenExpiresAt) : NaN;
  if (!Number.isFinite(expires) || expires <= now) return { kind: "invalid" };
  const loginTokenExpiresAt = new Date(Math.min(expires, now + TRIAL_LOGIN_MAX_LIFETIME_MS)).toISOString();
  return { kind: "relogin", relogin: { claimId: r.claimId, loginToken: r.loginToken, loginTokenExpiresAt } };
}

export type TrialBoxTunnelRead =
  | { kind: "tunnel"; hostname: string; token: string }
  | { kind: "none" }
  | { kind: "untrusted" }
  | { kind: "invalid" };

/** The named tunnel the ready answer handed the pool agent (see readAgentFile). */
export async function readTrialBoxTunnelFile(dir = TRIAL_CLAIM_DIR, ownerUid = 0): Promise<TrialBoxTunnelRead> {
  const read = await readAgentFile(dir, TRIAL_BOX_TUNNEL_FILE, ownerUid);
  if (read.kind !== "json") return read;
  const t = read.raw as { hostname?: unknown; token?: unknown } | null;
  if (!t || !isBoxTunnelHostname(t.hostname) || !isValidTunnelToken(t.token)) return { kind: "invalid" };
  return { kind: "tunnel", hostname: t.hostname, token: t.token };
}

export type TrialBoxTunnelResult = "switched" | "unchanged" | "refused" | "restart_failed";

/**
 * Switch to the named tunnel the way the device heartbeat does
 * (src/lib/portal-heartbeat.ts): the credential through named-tunnel.ts, a
 * token cloudflared already refused never stored again, the running tunnel
 * restarted onto it. run-tunnel.sh falls back to the quick tunnel by itself
 * when the named run fails. A restart that failed is "restart_failed" and
 * stays pending: the same credential handed over again restarts the tunnel
 * then, instead of being "unchanged".
 */
export async function applyTrialBoxTunnel(hostname: string, token: string): Promise<TrialBoxTunnelResult> {
  if (await isRefusedToken(token)) return "refused";
  const stored = await readNamedTunnelCredential();
  const held = stored?.hostname === hostname && stored.token === token;
  if (held && (await get(TRIAL_TUNNEL_RESTART_PENDING_KEY)) !== true) return "unchanged";
  // The restart intent first: an intent that cannot be written leaves the old
  // credential in place, and one written stays until the restart succeeded,
  // so a hand-over that failed after the credential changed is finished on retry.
  await set(TRIAL_TUNNEL_RESTART_PENDING_KEY, true);
  if (!held) await writeNamedTunnelCredential({ hostname, token });
  const { restartTunnelIfRunning } = await import("./portal-heartbeat");
  if (!(await restartTunnelIfRunning("trial pool: named tunnel handed over"))) return "restart_failed";
  await setMany({ [TRIAL_TUNNEL_RESTART_PENDING_KEY]: undefined });
  return "switched";
}

export function sha256Hex(value: string): string {
  return crypto.createHash("sha256").update(value, "utf-8").digest("hex");
}

export async function readTrialRecord(): Promise<TrialRecord | null> {
  return asTrialRecord(await get(TRIAL_RECORD_KEY));
}

/** `readTrialRecord`, strictly: `known: false` when the store could not be read, which is not "no claim". */
export async function readTrialRecordKnown(): Promise<{ record: TrialRecord | null; known: boolean }> {
  const { value, known } = await getKnown(TRIAL_RECORD_KEY);
  return { record: asTrialRecord(value), known };
}

function asTrialRecord(value: unknown): TrialRecord | null {
  if (!value || typeof value !== "object") return null;
  const r = value as Partial<TrialRecord>;
  if (typeof r.claimId !== "string" || typeof r.loginTokenSha256 !== "string" || typeof r.loginTokenExpiresAt !== "string") return null;
  return r as TrialRecord;
}

/**
 * One lock for every copy of this module the box loads (Next can give route
 * bundles their own module instances): the apply and the token's one use are
 * each a read and a write that must not interleave with another.
 */
const LOCK_KEY = Symbol.for("clawbox.trial.lock");
function withTrialLock<T>(fn: () => Promise<T>): Promise<T> {
  const g = globalThis as unknown as Record<symbol, Promise<unknown> | undefined>;
  const prev = g[LOCK_KEY] ?? Promise.resolve();
  const run = prev.then(fn, fn);
  g[LOCK_KEY] = run.catch(() => undefined);
  return run;
}

export type TrialApplyResult =
  | { ok: true; already: boolean; record: TrialRecord }
  | { ok: false; code: "already_claimed" };

/**
 * Store the claim: who claimed the box, the login token's SHA-256 and expiry,
 * the journey, and that the owner has yet to set a password of their own. The
 * same claim twice is the same answer; another claim after it is refused.
 */
export async function applyTrialClaim(claim: TrialClaim, now = Date.now()): Promise<TrialApplyResult> {
  return withTrialLock(async () => {
    const existing = await readTrialRecord();
    if (existing) {
      return existing.claimId === claim.claimId ? { ok: true, already: true, record: existing } : { ok: false, code: "already_claimed" };
    }
    const record: TrialRecord = {
      claimId: claim.claimId,
      journeyId: claim.journeyId,
      claimedAt: new Date(now).toISOString(),
      loginTokenSha256: sha256Hex(claim.loginToken),
      loginTokenExpiresAt: claim.loginTokenExpiresAt,
      ...(claim.owner ? { owner: claim.owner } : {}),
      portalUrl: claim.portalUrl,
    };
    await setMany({
      [TRIAL_RECORD_KEY]: record,
      [TRIAL_PASSWORD_PENDING_KEY]: true,
      [TRIAL_LOGIN_USED_KEY]: undefined,
      [TRIAL_LOGIN_FIRST_KEY]: undefined,
      [TRIAL_LOGIN_REPLACED_KEY]: undefined,
      [TRIAL_DESKTOP_EVENT_KEY]: undefined,
      [TRIAL_CLAWAI_PENDING_KEY]: claim.clawaiToken ? claim.claimId : undefined,
    });
    return { ok: true, already: false, record };
  });
}

export type TrialReloginResult = "stored" | "password_set" | Extract<TrialLoginRefreshResult, { ok: false }>["code"];

/**
 * A fresh one-time login for the owner of the claim the box holds, while they
 * have no password of their own (SPEC 3a, TASK-3569). Stored as a login
 * refresh (`refreshTrialLogin`, under the trial lock): its SHA-256 and expiry
 * replace the current ones and the used mark is cleared, and TASK-3657's rules
 * hold, so the same token again opens nothing and a replaced one never
 * reopens. Once a password is set nothing is stored.
 */
export async function applyTrialRelogin(login: TrialRelogin, now = Date.now()): Promise<TrialReloginResult> {
  const record = await readTrialRecord();
  if (!record) return "not_claimed";
  if (record.claimId !== login.claimId) return "claim_mismatch";
  if (!(await trialPasswordPending())) return "password_set";
  const refreshed = await refreshTrialLogin(
    { claimId: login.claimId, loginTokenSha256: sha256Hex(login.loginToken), loginTokenExpiresAt: login.loginTokenExpiresAt },
    now,
  );
  return refreshed.ok ? "stored" : refreshed.code;
}
/**
 * Spend the one-time login token: once, for the token whose SHA-256 the claim
 * (or the latest refresh) stored, before its expiry, on a trial box. The
 * digests are compared in constant time. `"first"` for the owner's first
 * sign-in by any link — the one whose desktop is reported — `"again"` for a
 * refreshed link after it, false when refused.
 */
export async function consumeTrialLoginToken(token: string, now = Date.now()): Promise<false | "first" | "again"> {
  if (typeof token !== "string" || !TRIAL_LOGIN_TOKEN_RE.test(token)) return false;
  if (!(await isTrialBox())) return false;
  return withTrialLock(async () => {
    const record = await readTrialRecord();
    if (!record) return false;
    // Fail closed: a used-marker that cannot be read is never "unused".
    const used = await getKnown(TRIAL_LOGIN_USED_KEY);
    if (!used.known || used.value) return false;
    const expires = Date.parse(record.loginTokenExpiresAt);
    if (!Number.isFinite(expires) || now >= expires) return false;
    const want = Buffer.from(record.loginTokenSha256, "hex");
    const got = crypto.createHash("sha256").update(token, "utf-8").digest();
    if (want.length !== got.length || !crypto.timingSafeEqual(want, got)) return false;
    // A first-login marker that cannot be read is not "first": the journey is reported once at most.
    const earlier = await getKnown(TRIAL_LOGIN_FIRST_KEY);
    const first = earlier.known && !earlier.value;
    const at = new Date(now).toISOString();
    await setMany({ [TRIAL_LOGIN_USED_KEY]: at, ...(first ? { [TRIAL_LOGIN_FIRST_KEY]: at } : {}) });
    return first ? "first" : "again";
  });
}

export type TrialLoginRefreshResult =
  | { ok: true; already: boolean }
  | {
      ok: false;
      code: "invalid_login_hash" | "invalid_login_expiry" | "not_claimed" | "claim_mismatch" | "stale_login_hash" | "too_many_login_links" | "claim_state_unknown";
    };

type ReplacedLogin = { sha256: string; keepUntil: number | null };

/**
 * How long a replaced link's hash is kept, so that delivered again it is
 * refused (TASK-3657). A refresh's link: until its stored expiry plus
 * `TRIAL_LOGIN_REFRESH_SKEW_MS`. The stored expiry is the delivered one cut to
 * `TRIAL_LOGIN_REFRESH_MAX_MS` after it arrived, and a delivered expiry is at
 * most that minute later, so from then on a redelivery of it carries an
 * expiry already past and is refused `invalid_login_expiry` before the hash is
 * looked at. The claim's own link (`claimLink`), which no refresh delivered
 * and whose portal expiry the apply may have cut by more, and a stored expiry
 * that cannot be read: for the whole claim (null).
 */
function replacedLoginKeepUntil(expiresAt: string, claimLink: boolean): number | null {
  const expires = Date.parse(expiresAt);
  return claimLink || !Number.isFinite(expires) ? null : expires + TRIAL_LOGIN_REFRESH_SKEW_MS;
}

/** The replaced links still kept at `now`. A bare hash (stored before `keepUntil` existed) is kept for the claim. */
function keptReplacedLogins(value: unknown, now: number): ReplacedLogin[] {
  if (!Array.isArray(value)) return [];
  const kept: ReplacedLogin[] = [];
  for (const entry of value) {
    if (typeof entry === "string") {
      kept.push({ sha256: entry, keepUntil: null });
    } else if (entry && typeof entry === "object" && typeof (entry as ReplacedLogin).sha256 === "string") {
      const until = (entry as ReplacedLogin).keepUntil;
      if (typeof until === "number" && Number.isFinite(until)) {
        if (until > now) kept.push({ sha256: (entry as ReplacedLogin).sha256, keepUntil: until });
      } else {
        kept.push({ sha256: (entry as ReplacedLogin).sha256, keepUntil: null });
      }
    }
  }
  return kept;
}

/**
 * A new sign-in link for the claimed box (TASK-3657): the portal minted the
 * token and only its SHA-256 arrives, through the pool agent. Under the trial
 * lock the record's `loginTokenSha256` and `loginTokenExpiresAt` are replaced
 * and the used-marker cleared, so `/trial-login` takes the new token once and
 * the old one no longer. Only for the claim the box holds; the link lives at
 * most `TRIAL_LOGIN_REFRESH_MAX_MS` (a minute more is taken for the portal's
 * clock and cut). The same hash again (an answer the agent lost) is `already`
 * and changes nothing, so a link already spent is never opened again; a link
 * a refresh replaced, the claim's own among them, delivered again after a
 * newer one, is `stale_login_hash` for as long as it could pass the expiry
 * check (`replacedLoginKeepUntil`), however many links came after it. With
 * `TRIAL_LOGIN_REPLACED_MAX` replaced links still kept, the new link is
 * refused (`too_many_login_links`) and nothing is forgotten. Markers that
 * cannot be read refuse it (`claim_state_unknown`).
 */
export async function refreshTrialLogin(
  input: { claimId: unknown; loginTokenSha256: unknown; loginTokenExpiresAt: unknown },
  now = Date.now(),
): Promise<TrialLoginRefreshResult> {
  if (typeof input.loginTokenSha256 !== "string" || !SHA256_HEX_RE.test(input.loginTokenSha256)) {
    return { ok: false, code: "invalid_login_hash" };
  }
  const hash = input.loginTokenSha256.toLowerCase();
  const expires = typeof input.loginTokenExpiresAt === "string" ? Date.parse(input.loginTokenExpiresAt) : NaN;
  if (!Number.isFinite(expires) || expires <= now || expires > now + TRIAL_LOGIN_REFRESH_MAX_MS + TRIAL_LOGIN_REFRESH_SKEW_MS) {
    return { ok: false, code: "invalid_login_expiry" };
  }
  return withTrialLock(async (): Promise<TrialLoginRefreshResult> => {
    const { record, known } = await readTrialRecordKnown();
    if (!known) return { ok: false, code: "claim_state_unknown" };
    if (!record) return { ok: false, code: "not_claimed" };
    if (input.claimId !== record.claimId) return { ok: false, code: "claim_mismatch" };
    const current = record.loginTokenSha256.toLowerCase();
    if (current === hash) return { ok: true, already: true };
    const used = await getKnown(TRIAL_LOGIN_USED_KEY);
    const first = await getKnown(TRIAL_LOGIN_FIRST_KEY);
    const replaced = await getKnown(TRIAL_LOGIN_REPLACED_KEY);
    if (!used.known || !first.known || !replaced.known) return { ok: false, code: "claim_state_unknown" };
    const earlier = keptReplacedLogins(replaced.value, now);
    if (earlier.some((e) => e.sha256.toLowerCase() === hash)) return { ok: false, code: "stale_login_hash" };
    // No refresh has replaced anything since the apply: the link going now is the claim's own.
    const keepUntil = replacedLoginKeepUntil(record.loginTokenExpiresAt, replaced.value === undefined);
    const kept = [
      ...earlier.filter((e) => e.sha256.toLowerCase() !== current),
      ...(keepUntil === null || keepUntil > now ? [{ sha256: current, keepUntil }] : []),
    ];
    if (kept.length > TRIAL_LOGIN_REPLACED_MAX) return { ok: false, code: "too_many_login_links" };
    await setMany({
      [TRIAL_RECORD_KEY]: { ...record, loginTokenSha256: hash, loginTokenExpiresAt: new Date(Math.min(expires, now + TRIAL_LOGIN_REFRESH_MAX_MS)).toISOString() },
      [TRIAL_LOGIN_USED_KEY]: undefined,
      [TRIAL_LOGIN_REPLACED_KEY]: kept,
      // A link spent before the first-login marker existed (a box claimed on older code) counts as the first.
      ...(!first.value && used.value ? { [TRIAL_LOGIN_FIRST_KEY]: used.value } : {}),
    });
    return { ok: true, already: false };
  });
}

/**
 * The owner signed in by the trial link and has not chosen a password of their
 * own yet. Their first one ends it by itself: the credentials route records
 * `password_configured_at` on every set, and one after the claim is theirs.
 */
export async function trialPasswordPending(): Promise<boolean> {
  if (!(await isTrialBox())) return false;
  if ((await get(TRIAL_PASSWORD_PENDING_KEY)) !== true) return false;
  const record = await readTrialRecord();
  const claimedAt = record ? Date.parse(record.claimedAt) : NaN;
  const setAt = Date.parse(String((await get("password_configured_at")) ?? ""));
  return !(Number.isFinite(claimedAt) && Number.isFinite(setAt) && setAt >= claimedAt);
}

export type TrialJourneyResult = "recorded" | "already" | "failed" | "not_trial";

/**
 * The owner's desktop is on screen. The portal's journey route takes the
 * VM's bearer, which only the root pool agent holds, so this leaves the
 * request for it: `data/trial-desktop-reached`, which the agent polls each
 * second after the claim and reports once. Two tabs leave it once (under the
 * trial lock); it counts as done only once the file is down, and a key whose
 * file is missing (the server stopped between the two) leaves it again.
 */
export async function recordTrialDesktopEvent(now = Date.now()): Promise<TrialJourneyResult> {
  if (!(await isTrialBox())) return "not_trial";
  return withTrialLock(async (): Promise<TrialJourneyResult> => {
    if (!(await readTrialRecord())) return "not_trial";
    const done = await get(TRIAL_DESKTOP_EVENT_KEY);
    const marker = trialDesktopMarkerPath();
    if (done && (await fs.access(marker).then(() => true, () => false))) return "already";
    try {
      await fs.writeFile(marker, `${new Date(now).toISOString()}\n`, { mode: 0o644 });
    } catch (err) {
      console.warn("[trial] the desktop event was not left for the pool agent:", err instanceof Error ? err.name : "error");
      return "failed";
    }
    if (!done) await set(TRIAL_DESKTOP_EVENT_KEY, new Date(now).toISOString());
    return "recorded";
  });
}
