import { NextResponse } from "next/server";
import { recordAudit } from "@/lib/audit-log";
import { bumpSessionGeneration, createSessionCookie, getSessionGeneration, getSessionSigningSecret, getSystemUsername, verifyPassword } from "@/lib/auth";
import { isTunnelRequest } from "@/lib/host-allowlist";
import { padResponseTime, recordFailure, recordSuccess, SHARED_BUCKET_MAX_LOCK_MS } from "@/lib/login-rate-limit";
import { cookieClaims, hasOwnerSession } from "@/lib/owner-session";
import { checkReproveLockout, lockoutBuckets, lockoutResponse, reproveOwnerPassword } from "@/lib/password-reprove";
import { clearPairingTokens, forgetPairedDevices } from "@/lib/phone-pairing";
import { isSameOriginRequest } from "@/lib/same-origin";
import { attemptSecondFactor, beginSetup, confirmSetup, oneSessionChange, readTwoFactor, syncSessionGeneration, twoFactorOffCommand } from "@/lib/two-factor";

export const dynamic = "force-dynamic";

/**
 * Settings → System → two-factor sign-in for the OWNER's login (TASK-3114,
 * src/lib/two-factor.ts). The owner's session cookie and this box's own page
 * only: never the agent's bearer, never another ClawBox user.
 *
 * GET                              → { enabled, unreadable, recoveryLeft? }
 * POST { action: "begin", password } → { secret, uri } for the QR code; the key
 *                                    is shown here once and never again
 * POST { action: "enable", code }  → { recoveryCodes } once the code is right;
 *                                    every other session ends, this one stays
 * POST { action: "disable", password, code } (a 6-digit or a recovery code)
 *
 * Wrong passwords and wrong codes are charged to the login's own buckets, the
 * owner's `user:` one included, and those clear only when everything asked
 * for was right. The `user:` bucket is one a right password alone never
 * clears while two-factor sign-in is on (/login-api and this route are the
 * only places that clear it), so a password cannot reset a code guesser's
 * throttle.
 */

const NO_STORE = { "Cache-Control": "no-store" };

function json(body: unknown, status = 200): NextResponse {
  return NextResponse.json(body, { status, headers: NO_STORE });
}

/** Same as /login's: Secure only over HTTPS (the tunnel), or the cookie never comes back. */
function requestIsHttps(req: Request): boolean {
  const xfp = req.headers.get("x-forwarded-proto")?.split(",")[0]?.trim();
  if (xfp) return xfp === "https";
  try {
    return new URL(req.url).protocol === "https:";
  } catch {
    return false;
  }
}

function unreadableResponse(): NextResponse {
  return json(
    {
      error: `Two-factor sign-in is on, but its settings cannot be read. On the box itself, run: ${twoFactorOffCommand()}`,
      code: "two_factor_unreadable",
      command: twoFactorOffCommand(),
    },
    503,
  );
}

async function ownerOnly(request: Request): Promise<NextResponse | null> {
  if (!isSameOriginRequest(request)) {
    return json({ error: "This can only be done from this ClawBox's own pages.", code: "cross_origin" }, 403);
  }
  if (!(await hasOwnerSession(request))) {
    return json({ error: "Only the box owner can change two-factor sign-in.", code: "owner_only" }, 403);
  }
  return null;
}

export async function GET(request: Request) {
  const refused = await ownerOnly(request);
  if (refused) return refused;
  const read = await readTwoFactor();
  if (read.state === "unreadable") {
    return json({ enabled: true, unreadable: true, command: twoFactorOffCommand() });
  }
  return read.state === "on"
    ? json({ enabled: true, unreadable: false, recoveryLeft: read.data.recovery.length })
    : json({ enabled: false, unreadable: false });
}

export async function POST(request: Request) {
  const refused = await ownerOnly(request);
  if (refused) return refused;

  const startedAt = Date.now();
  const owner = getSystemUsername();
  const buckets = [...lockoutBuckets(request), { key: `user:${owner}`, maxLockMs: SHARED_BUCKET_MAX_LOCK_MS }];
  const charge = async (): Promise<number> => {
    let worst = 0;
    for (const bucket of buckets) {
      const after = await recordFailure(bucket.key, { maxLockMs: bucket.maxLockMs });
      if (after.locked) worst = Math.max(worst, after.retryAfterSeconds);
    }
    return worst;
  };
  const locked = await checkReproveLockout(buckets, startedAt);
  if (locked) return locked;

  let body: { action?: unknown; password?: unknown; code?: unknown };
  try {
    const parsed: unknown = await request.json();
    if (typeof parsed !== "object" || parsed === null) return json({ error: "Invalid JSON" }, 400);
    body = parsed;
  } catch {
    return json({ error: "Invalid JSON" }, 400);
  }
  // The verb is drawn from the allow-list, not compared against the body: each
  // arm below proves the password or a code itself, and an unknown verb is
  // refused before any of them runs (CodeQL js/user-controlled-bypass).
  const ACTIONS = ["begin", "enable", "disable"] as const;
  const verb = ACTIONS.find((candidate) => candidate === body.action);
  if (!verb) return json({ error: "Unknown action" }, 400);
  const password = typeof body.password === "string" ? body.password : "";
  const code = typeof body.code === "string" ? body.code.trim() : "";

  if (verb === "begin") {
    const read = await readTwoFactor();
    if (read.state === "unreadable") return unreadableResponse();
    if (read.state === "on") return json({ error: "Two-factor sign-in is already on.", code: "already_on" }, 409);
    // Read before the password check: one changed meanwhile ends this setup too.
    const generation = await getSessionGeneration();
    const wrong = await reproveOwnerPassword(password, buckets, startedAt);
    if (wrong) return wrong;
    await padResponseTime(startedAt);
    return json(beginSetup(owner, generation));
  }

  if (verb === "enable") {
    // Up to its answer: a turn-off from another session waits until the other
    // sessions are ended and the recovery codes are on their way, so the codes
    // are never those of a setup that was already gone.
    return oneSessionChange(async () => {
      // The caller's own claims, read while they still verify (before the bump
      // below): the re-issued cookie keeps a paired phone's device and the
      // expiry this session already had. Read in this turn: a session that a
      // turn-on before it ended, or a phone revoked since, does not go on.
      const claims = (await hasOwnerSession(request)) ? await cookieClaims(request) : null;
      if (!claims) return json({ error: "Authentication required" }, 401);
      // The lockout too: a wrong code sent together with this one may have
      // caused it since the check above.
      const lockedSince = await checkReproveLockout(buckets, startedAt);
      if (lockedSince) return lockedSince;
      const result = await confirmSetup(code, await getSessionGeneration());
      if (!result.ok) {
        if (result.code === "unreadable") return unreadableResponse();
        if (result.code === "already_on") return json({ error: "Two-factor sign-in is already on.", code: "already_on" }, 409);
        if (result.code === "no_setup") return json({ error: "This setup has expired. Start again.", code: "no_setup" }, 409);
        if (result.code === "write_failed") return json({ error: "The box could not save two-factor sign-in.", code: "write_failed" }, 500);
        const worst = await charge();
        return worst > 0
          ? lockoutResponse(worst)
          : json({ error: "That code is not right. Check the time on your phone and try again.", code: "bad_code" }, 400);
      }

      // Every other session ends and this one stays, as an owner's password
      // change does (system/credentials): unspent pairing codes go, then the
      // generation moves. On only if that worked: otherwise it is turned off
      // again and the owner is told, so no session from before stays signed in
      // behind a second factor the owner believes is guarding it.
      const pd = typeof claims.pd === "string" ? claims.pd : undefined;
      let gen: number;
      try {
        await clearPairingTokens();
        gen = await bumpSessionGeneration();
        // Right after the sessions ended: a phone paired again since then
        // stays. Before the sync: this rewrites config.json too.
        await forgetPairedDevices(null, pd).catch(() => undefined);
        await syncSessionGeneration();
      } catch (err) {
        console.error("[two-factor] could not end the other sessions:", err instanceof Error ? err.message : err);
        try {
          // Only this request's own setup: one turned on since then stays.
          if ((await result.undo()) === "replaced") {
            return json({ error: "Two-factor sign-in was set up again from another session, and that setup is on.", code: "already_on" }, 409);
          }
        } catch (undo) {
          // It is on, so the owner gets the recovery codes and is told the rest.
          console.error("[two-factor] could not turn it off again:", undo instanceof Error ? undo.message : undo);
          await recordAudit({ event: "two_factor", actor: owner, detail: { on: true, remote: isTunnelRequest(request.headers) } }, request);
          return json(
            {
              error: "Two-factor sign-in is on, but the box could not sign the other sessions out. Save the recovery codes, then turn it off and on again.",
              code: "on_sessions_not_ended",
              recoveryCodes: result.recoveryCodes,
            },
            500,
          );
        }
        return json({ error: "The box could not sign the other sessions out, so two-factor sign-in stays off. Try again.", code: "sessions_not_ended" }, 500);
      }
      await recordAudit({ event: "two_factor", actor: owner, detail: { on: true, remote: isTunnelRequest(request.headers) } }, request);
      for (const bucket of buckets) await recordSuccess(bucket.key);
      // Re-signing this browser is best effort, as in system/credentials: the
      // codes are shown whatever happens, two-factor sign-in is on now.
      const res = json({ success: true, recoveryCodes: result.recoveryCodes });
      try {
        const now = Math.floor(Date.now() / 1000);
        const exp = typeof claims.exp === "number" ? claims.exp : now;
        const seconds = Math.max(1, exp - now);
        const cookie = createSessionCookie(seconds, await getSessionSigningSecret(), gen, { u: owner, ...(pd ? { pd } : {}) }, now + seconds);
        res.cookies.set("clawbox_session", cookie, {
          httpOnly: true,
          sameSite: "lax",
          path: "/",
          maxAge: seconds,
          secure: requestIsHttps(request),
        });
      } catch (err) {
        console.error("[two-factor] could not re-sign this session:", err instanceof Error ? err.message : err);
      }
      return res;
    });
  }

  if (verb === "disable") {
    if (!password || !code) {
      await padResponseTime(startedAt);
      return json({ error: "Password and code are required", code: "missing" }, 400);
    }
    // Not reproveOwnerPassword: it clears the buckets on a right password,
    // and here they may clear only once the code is right too.
    if (!(await verifyPassword(password))) {
      const worst = await charge();
      await padResponseTime(startedAt);
      return worst > 0 ? lockoutResponse(worst) : json({ error: "Incorrect password", code: "bad_password" }, 401);
    }
    // The session again in this turn: one ended since by a turn-on or a
    // password change turns nothing off.
    const attempt = await oneSessionChange(async () => (await ownerOnly(request)) ?? attemptSecondFactor(code, buckets, true));
    if (attempt instanceof NextResponse) return attempt;
    const { second, retryAfterSeconds } = attempt;
    if (second === "locked") {
      await padResponseTime(startedAt);
      return lockoutResponse(retryAfterSeconds);
    }
    if (second === "unreadable") return unreadableResponse();
    if (second === "write_failed") return json({ error: "The box could not turn two-factor sign-in off.", code: "write_failed" }, 500);
    if (second === "bad") {
      await recordAudit({ event: "two_factor", actor: owner, detail: { code: true, locked: retryAfterSeconds > 0, remote: isTunnelRequest(request.headers) } }, request);
      await padResponseTime(startedAt);
      return retryAfterSeconds > 0 ? lockoutResponse(retryAfterSeconds) : json({ error: "Incorrect or already used code", code: "bad_code" }, 400);
    }
    for (const bucket of buckets) await recordSuccess(bucket.key);
    if (second !== "off") {
      await recordAudit(
        { event: "two_factor", actor: owner, detail: { on: false, remote: isTunnelRequest(request.headers), ...(second === "recovery" ? { recovery: true } : {}) } },
        request,
      );
    }
    await padResponseTime(startedAt);
    return json({ success: true, enabled: false });
  }

  return json({ error: "Unknown action" }, 400);
}
