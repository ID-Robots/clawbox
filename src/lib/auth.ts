import { spawn } from "child_process";
import crypto from "crypto";
import fs from "fs/promises";
import path from "./runtime-path";
import { DATA_DIR, get, set } from "./config-store";
import { ownerUsername } from "./owner-username";

const SECRET_PATH = path.join(DATA_DIR, ".session-secret");

/** Get or create a persistent HMAC secret for session cookies. */
export async function getOrCreateSecret(): Promise<string> {
  try {
    const existing = (await fs.readFile(SECRET_PATH, "utf-8")).trim();
    if (existing.length >= 32) return existing;
  } catch (err) {
    // Not there yet: made below. There and not readable now: never replaced,
    // since every session and every stored secret (project-secrets.ts) is
    // keyed on it — the error goes to the caller.
    if ((err as NodeJS.ErrnoException | null)?.code !== "ENOENT") throw err;
  }

  const secret = crypto.randomBytes(32).toString("hex");
  await fs.mkdir(path.dirname(SECRET_PATH), { recursive: true });
  await fs.writeFile(SECRET_PATH, secret, { mode: 0o600 });
  return secret;
}

/** Prefer the live session secret used by middleware when available. */
export async function getSessionSigningSecret(): Promise<string> {
  const envSecret = process.env.SESSION_SECRET?.trim();
  if (envSecret) return envSecret;
  return getOrCreateSecret();
}

/** Resolve the install user across default, sudo-launched, and x64 setups. */
export function getSystemUsername(): string {
  return ownerUsername();
}

// Reject CR/LF/NUL/C0/DEL to prevent shell/PAM injection and terminal control
// sequences from sneaking into stored credentials.
export const PASSWORD_CONTROL_CHAR_RE = /[\r\n\x00-\x1f\x7f]/;

export function isSafePasswordChars(s: string): boolean {
  return !PASSWORD_CONTROL_CHAR_RE.test(s);
}

/**
 * Verify the configured Linux user's password using unix_chkpwd (PAM helper).
 * Uses `nonull` (not `nullok`) so a blank/unset OS password can never
 * authenticate — a stale `password_configured=true` flag then can't be logged
 * into against an empty credential. (The second arg is required and must be
 * `nullok` or `nonull`; omitting it is not valid.)
 */
export async function verifyPassword(password: string): Promise<boolean> {
  return new Promise((resolve) => {
    // killSignal: unix_chkpwd ignores SIGTERM (PAM's setup_signals), so the
    // default kill signal never ends it and `timeout` would be decorative.
    const child = spawn("/usr/sbin/unix_chkpwd", [getSystemUsername(), "nonull"], {
      stdio: ["pipe", "pipe", "pipe"],
      timeout: 5000,
      killSignal: "SIGKILL",
    });
    child.stdin.end(password + "\0");
    child.on("close", (code) => resolve(code === 0));
    child.on("error", () => resolve(false));
  });
}

// ── Session revocation via a generation counter ──────────────────────────────
//
// The signing secret is stable (rotating it would need a service restart), so a
// leaked/old cookie would otherwise stay valid until it expires. We stamp each
// cookie with the current `session_generation` and bump it on a password change
// — every prior cookie then fails the generation check and the user is forced to
// re-authenticate. Defaults to 0 everywhere, so it is inert until the first bump
// (existing sessions keep working across the upgrade).

export async function getSessionGeneration(): Promise<number> {
  const g = await get("session_generation");
  return typeof g === "number" && Number.isFinite(g) ? g : 0;
}

/** Invalidate every existing session (e.g. after a password change). */
export async function bumpSessionGeneration(): Promise<number> {
  const next = (await getSessionGeneration()) + 1;
  await set("session_generation", next);
  return next;
}

/**
 * Who a new cookie is issued to (TASK-1256). `u` is the Linux username; `sv`
 * is set only for a user other than the owner and must match that user's
 * entry in the registry (src/lib/session-identity.ts) for the cookie to count.
 * Omitted entirely, the cookie is the owner's — the pre-multi-user shape.
 */
export interface SessionCookieIdentity {
  u: string;
  sv?: string;
  /** A phone paired by QR code (TASK-3703): the cookie lives while its device is listed. */
  pd?: string;
}

/**
 * Create a signed session cookie value bound to the given generation.
 * `expiresAt` (epoch seconds), when given, is signed as `exp` verbatim: a
 * caller that also sets the cookie's Max-Age counts both from ONE clock read
 * (TASK-3792), so a second boundary between two reads cannot lengthen it.
 */
export function createSessionCookie(
  durationSeconds: number,
  secret: string,
  gen: number = 0,
  identity?: SessionCookieIdentity,
  expiresAt?: number,
): string {
  const exp = expiresAt ?? Math.floor(Date.now() / 1000) + durationSeconds;
  const claims: Record<string, unknown> = { exp, gen };
  if (identity) {
    claims.u = identity.u;
    if (identity.sv) claims.sv = identity.sv;
    if (identity.pd) claims.pd = identity.pd;
  }
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  const sig = crypto.createHmac("sha256", secret).update(payload).digest("hex");
  return `${payload}.${sig}`;
}

/**
 * The verified payload of a session cookie — signature, expiry and (when
 * `expectedGen` is given) generation all checked — or `null`. Who the payload
 * speaks for is decided separately by `identityFromClaims`
 * (src/lib/session-identity.ts), which needs facts this module does not read.
 */
export function readSessionClaims(
  cookie: string,
  secret: string,
  expectedGen?: number,
): Record<string, unknown> | null {
  const [payload, sig] = cookie.split(".");
  if (!payload || !sig) return null;
  // Validate sig is valid hex and correct length (SHA-256 = 64 hex chars)
  if (!/^[0-9a-f]{64}$/i.test(sig)) return null;

  try {
    const expectedSig = crypto.createHmac("sha256", secret).update(payload).digest("hex");
    const sigBuf = Buffer.from(sig, "hex");
    const expectedBuf = Buffer.from(expectedSig, "hex");
    if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
      return null;
    }

    const data = JSON.parse(Buffer.from(payload, "base64url").toString());
    if (typeof data !== "object" || data === null) return null;
    if (typeof data.exp !== "number" || data.exp <= Math.floor(Date.now() / 1000)) return null;
    if (expectedGen !== undefined && (typeof data.gen === "number" ? data.gen : 0) !== expectedGen) {
      return null;
    }
    return data as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * Verify a session cookie — returns true if valid and not expired. When
 * `expectedGen` is provided, the cookie's generation must match (a mismatch
 * means it was minted before the last password change and is revoked).
 *
 * Says nothing about WHOSE session it is; owner-only callers go through
 * `hasOwnerSession` (src/lib/owner-session.ts).
 */
export function verifySessionCookie(cookie: string, secret: string, expectedGen?: number): boolean {
  return readSessionClaims(cookie, secret, expectedGen) !== null;
}
