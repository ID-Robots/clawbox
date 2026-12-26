import { NextResponse } from "next/server";
import { execFile as execFileCb } from "child_process";
import { promisify } from "util";
import fs from "fs/promises";
import path from "@/lib/runtime-path";
import { recordAudit } from "@/lib/audit-log";
import { get, set } from "@/lib/config-store";
import { CHPASSWD_INPUT_PATH, CHPASSWD_SERVICE_NAME, CHPASSWD_STEP, chpasswdRecord } from "@/lib/chpasswd";
import { getSystemUsername, verifyPassword, isSafePasswordChars, bumpSessionGeneration, createSessionCookie, getSessionSigningSecret } from "@/lib/auth";
import { checkRateLimit, clientIp, resetRateLimit } from "@/lib/rate-limit";
import { hasOwnerPassword } from "@/lib/system-password";
import { requireSession, sessionRequiredResponse } from "@/lib/route-auth";
import { cookieClaims, hasOwnerSession } from "@/lib/owner-session";
import { clearPairingTokens, forgetPairedDevices } from "@/lib/phone-pairing";
import { pairedCookieSeconds } from "@/lib/session-identity";
import { startRootStep } from "@/lib/root-step-runner";
import { isSameOriginRequest } from "@/lib/same-origin";
import { trialPasswordPending } from "@/lib/trial";
import { oneSessionChange } from "@/lib/two-factor";

export const dynamic = "force-dynamic";

const execFile = promisify(execFileCb);

const PASSWORD_RATE_LIMIT = { windowMs: 15 * 60 * 1000, max: 5 };

// Lifetime of the session minted on the first-boot password set. 24h matches
// the default the login page offers and the fallback the change path uses.
const INITIAL_SESSION_SECONDS = 86400;

// Cookies are marked Secure only over HTTPS (tunnel); plain-HTTP LAN must stay
// non-Secure or the browser would never send the cookie back.
function requestIsHttps(req: Request): boolean {
  const xfp = req.headers.get("x-forwarded-proto")?.split(",")[0]?.trim();
  if (xfp) return xfp === "https";
  try {
    return new URL(req.url).protocol === "https:";
  } catch {
    return false;
  }
}

// Remaining lifetime (seconds) of the caller's current session cookie, so a
// re-issued cookie preserves roughly the chosen duration. Best effort — the
// cookie was already validated by middleware to reach this route. Returns null
// (→ caller falls back to a fresh 24h) when the cookie is absent, unparseable,
// or nearly expired; the caller just re-proved the current password, so a fresh
// window is acceptable there.
function remainingSessionSeconds(req: Request, now = Date.now()): number | null {
  const m = /(?:^|;\s*)clawbox_session=([^;]+)/.exec(req.headers.get("cookie") || "");
  if (!m) return null;
  try {
    const payload = decodeURIComponent(m[1]).split(".")[0];
    const data = JSON.parse(Buffer.from(payload, "base64url").toString());
    if (typeof data.exp !== "number") return null;
    const remaining = data.exp - Math.floor(now / 1000);
    return remaining > 60 ? Math.min(remaining, 86400) : null;
  } catch {
    return null;
  }
}

export async function POST(request: Request) {
  if (!isSameOriginRequest(request)) {
    return NextResponse.json({ error: "This can only be done from this ClawBox's own pages.", code: "cross_origin" }, { status: 403 });
  }
  const ip = clientIp(request);

  if (!checkRateLimit("password", ip, PASSWORD_RATE_LIMIT)) {
    return NextResponse.json(
      { error: "Too many attempts. Please try again later." },
      { status: 429 }
    );
  }

  try {
    let body: { password?: string; currentPassword?: string };
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
    }

    const { password, currentPassword } = body;
    if (!password) {
      return NextResponse.json({ error: "Password is required" }, { status: 400 });
    }
    if (password.length < 8) {
      return NextResponse.json({ error: "Password must be at least 8 characters" }, { status: 400 });
    }
    if (!isSafePasswordChars(password)) {
      return NextResponse.json({ error: "Password must not contain control characters or newlines" }, { status: 400 });
    }

    // After the initial setup, require the current password to make a change.
    // During first-boot setup (no password configured yet), CredentialsStep
    // calls this without `currentPassword` to set the initial value.
    //
    // /etc/shadow is consulted as well as the config flag, and either one
    // saying "there is an owner's password" is enough (TASK-444a). The flag
    // alone is a cache that a factory reset wipes and a partial restore can
    // drop; on a box where config.json says "no password" but the account
    // really has one, the old check skipped `currentPassword` entirely and let
    // an unauthenticated caller take the OS account over.
    //
    // "Owner's password" deliberately excludes the factory default: the shipped
    // image and a factory reset both leave `clawbox` on the account, and this
    // very route is what the wizard uses to replace it on first boot. Treating
    // that hash as an owner 401'd the initial set on every new device.
    // `hasOwnerPassword()` returns null when it cannot read /etc/shadow at all,
    // in which case the config flag alone decides.
    //
    // Short-circuit on the flag: once it says "owned" the shadow answer cannot
    // change the outcome, and asking anyway would spawn unix_chkpwd with the
    // factory default on every legitimate password change — a "password check
    // failed" line in auth.log for an attempt nobody made.
    const flagSaysConfigured = !!(await get("password_configured"));
    const passwordAlreadyConfigured = flagSaysConfigured || (await hasOwnerPassword()) === true;
    let trialFirstSet = false;
    // The caller's own claims, read once while they still verify and before
    // anything changes: the re-issued cookie keeps a paired phone's device
    // (TASK-3703). Null only for a request with no session cookie at all (the
    // e2e-install harness under CLAWBOX_TEST_MODE).
    let callerClaims: Record<string, unknown> | null = null;

    if (passwordAlreadyConfigured) {
      // Defence in depth behind middleware: changing the owner's password is
      // never part of onboarding once an owner exists, so it needs a session
      // even if the middleware gate is somehow bypassed. Re-proving
      // `currentPassword` below is necessary but not sufficient — without this
      // the route is also an unauthenticated password oracle.
      // The owner's account itself: never another ClawBox user's to change or
      // wipe, whatever else of the desktop they share (src/lib/non-owner-scope.ts).
      const unauthorized = await requireSession(request, { ownerOnly: true });
      if (unauthorized) return unauthorized;
      // A cookie sent that no longer verifies on this read (expired in
      // between) is refused before any change: it must never come back as a
      // replacement cookie without its device.
      callerClaims = await cookieClaims(request).catch(() => null);
      if (!callerClaims && /(?:^|;\s*)clawbox_session=/.test(request.headers.get("cookie") ?? "")) {
        return sessionRequiredResponse();
      }

      // A trial VM's owner (TASK-3117) was signed in by the one-time link and
      // never knew the random password the image was made with: their first
      // password of their own needs the owner's session alone. Decided by the
      // box's own state, never by what the request carries; the
      // `password_configured_at` written below ends it.
      trialFirstSet = await trialPasswordPending();
      // That privilege is the trial link's session's alone, never a phone
      // paired from it (TASK-3703): Revoke could not take back a password the
      // phone set. Without a verified cookie there is no such session either.
      if (trialFirstSet && !callerClaims) return sessionRequiredResponse();
      if (trialFirstSet && callerClaims?.pd !== undefined) {
        return NextResponse.json(
          {
            error: "Your first password can only be set from the browser the trial link signed in, not from a paired phone.",
            code: "paired_device",
          },
          { status: 403 },
        );
      }
    }

    if (passwordAlreadyConfigured && !trialFirstSet) {
      if (!currentPassword) {
        return NextResponse.json({ error: "Current password is required" }, { status: 400 });
      }
      const ok = await verifyPassword(currentPassword);
      if (!ok) {
        return NextResponse.json({ error: "Current password is incorrect" }, { status: 401 });
      }
    }

    return await oneSessionChange(async () => {
      // Checked again in this turn: turning on two-factor sign-in from another
      // browser may have ended this session since, or this phone was revoked.
      // It changes nothing then, and gets no new cookie to go on with.
      if (callerClaims && !(await hasOwnerSession(request))) return sessionRequiredResponse();

      // Every unspent phone-pairing code ends BEFORE the OS password changes
      // (TASK-3703): a code made under the old password must not sign a phone in
      // after it, even when the generation bump below fails or the request is
      // cut off after the change. Codes that cannot be cleared change nothing; a
      // code made from here on carries the generation that bump ends.
      if (passwordAlreadyConfigured) await clearPairingTokens();

      // Write password to a secure temp file, then delegate to the root
      // systemd service (clawbox-root-update@chpasswd) since the main
      // service runs as clawbox with NoNewPrivileges=true.
      await fs.mkdir(path.dirname(CHPASSWD_INPUT_PATH), { recursive: true });
      await fs.writeFile(CHPASSWD_INPUT_PATH, chpasswdRecord(getSystemUsername(), password), {
        mode: 0o600,
      });
      try {
        // Through the root-owned launcher: it clears a previous failure itself
        // and builds the unit name from a step it validates, so the allow-list
        // needs one grant for the whole root-step surface instead of a pair per
        // instance. TASK-539.
        await startRootStep(CHPASSWD_STEP, { timeoutMs: 30_000 });
      } catch (err) {
        // Clean up the input file on failure
        await fs.unlink(CHPASSWD_INPUT_PATH).catch(() => {});
        throw err;
      }

      resetRateLimit("password", ip);

      await set("password_configured", true);
      await set("password_configured_at", new Date().toISOString());
      await recordAudit(
        { event: "owner_password_change", actor: getSystemUsername(), detail: { firstSet: !passwordAlreadyConfigured } },
        request,
      );

      // On an actual password change, revoke every session minted under the old
      // password (bump the generation) — but re-issue the caller's OWN session at
      // the new generation so a routine change doesn't force-log-out the admin
      // mid-flow. First-boot setup (no prior password) has no live session, so it
      // neither bumps nor re-issues.
      if (passwordAlreadyConfigured) {
        // A paired phone's cookie keeps its device (TASK-3703), so Revoke still
        // ends it — read above, while it was still valid, before the bump.
        const pd = callerClaims?.pd;
        const gen = await bumpSessionGeneration();
        // The paired phones were signed out with them: their rows go too, all
        // but this caller's own, so the list shows who can still sign in.
        await forgetPairedDevices(null, typeof pd === "string" ? pd : undefined).catch((err) => {
          console.error("[credentials] could not drop the signed-out paired phones:", err instanceof Error ? err.message : err);
        });
        // Re-issue is best-effort: the password change already succeeded, so a
        // failure to mint the replacement cookie must NOT turn into a 500 (that
        // would log the admin out — the exact outcome we're trying to avoid).
        // Worst case they just see the login screen, like setup/complete.
        try {
          const secret = await getSessionSigningSecret();
          // A paired phone's replacement ends when the cookie it replaces would;
          // Max-Age and the signed expiry come from one clock read (TASK-3792).
          const now = Date.now();
          const duration = typeof pd === "string" ? pairedCookieSeconds(callerClaims?.exp, now) : remainingSessionSeconds(request, now) ?? 86400;
          const res = NextResponse.json({ success: true, reauthenticated: true });
          const identity = typeof pd === "string" ? { u: getSystemUsername(), pd } : undefined;
          res.cookies.set("clawbox_session", createSessionCookie(duration, secret, gen, identity, Math.floor(now / 1000) + duration), {
            httpOnly: true,
            sameSite: "lax",
            path: "/",
            maxAge: duration,
            secure: requestIsHttps(request),
          });
          return res;
        } catch {
          return NextResponse.json({ success: true });
        }
      }

      // First-boot initial set: mint the owner's session here.
      //
      // This is what lets the bootstrap allow-list stay as small as it is. The
      // wizard's remaining steps (AI models, Telegram, setup/complete) and even
      // the hotspot write CredentialsStep makes immediately after this call now
      // run authenticated, so none of them needs a pre-auth carve-out — and the
      // window in which the device answers anything unauthenticated ends the
      // moment it has an owner. Best-effort, exactly like the re-issue path
      // above: the password is already set, so failing to mint the cookie must
      // not 500. Worst case the user sees /login and signs in with the password
      // they just chose. TASK-443.
      try {
        const secret = await getSessionSigningSecret();
        const res = NextResponse.json({ success: true, authenticated: true });
        res.cookies.set("clawbox_session", createSessionCookie(INITIAL_SESSION_SECONDS, secret, 0), {
          httpOnly: true,
          sameSite: "lax",
          path: "/",
          maxAge: INITIAL_SESSION_SECONDS,
          secure: requestIsHttps(request),
        });
        return res;
      } catch {
        return NextResponse.json({ success: true });
      }
    });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to set password" },
      { status: 500 }
    );
  }
}
