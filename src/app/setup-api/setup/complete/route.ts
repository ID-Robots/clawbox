export const dynamic = "force-dynamic";

import { NextResponse } from "next/server";
import { getKnownMany, setMany } from "@/lib/config-store";
import { getSessionSigningSecret, createSessionCookie, getSessionGeneration, getSystemUsername } from "@/lib/auth";
import { cookieClaims } from "@/lib/owner-session";
import { requireSession, sessionIdentity } from "@/lib/route-auth";
import { pairedCookieSeconds } from "@/lib/session-identity";
import { applyDeferredLanguagePersona, retireOnboardingRitual } from "@/lib/language-persona";
import { isSameOriginRequest } from "@/lib/same-origin";
import { runBrowserDefaultJob } from "@/lib/browser-default";
import { BIRTHDAY_NOTICE_KEY, clockIsSet } from "@/lib/system-birthday";

export async function POST(request: Request) {
  if (!isSameOriginRequest(request)) {
    return NextResponse.json({ error: "This can only be done from this ClawBox's own pages.", code: "cross_origin" }, { status: 403 });
  }
  // Second line of defence, the same one setup/reset carries. Middleware's
  // bootstrap allow-list (src/lib/setup-api-gate.ts) already keeps this route
  // shut to an anonymous caller — but a handler that mints a 24 h owner
  // session on the strength of that list alone falls open the day the list is
  // loosened or a path reaches it around the matcher. `allowBootstrap` stays
  // false on purpose: a box with no owner must never be marked complete, and
  // the wizard always holds the cookie CredentialsStep minted by the time it
  // posts here. `requireSession` (not `hasPersonSession`) because it honours
  // CLAWBOX_TEST_MODE, which the e2e-install harness — driving the wizard with
  // no cookie jar, and later posting here to harvest a fresh session — relies on.
  // `ownerOnly` because the cookie below carries no user, and a cookie without
  // one is the owner's: a user the owner added, or the agent's bearer, would
  // otherwise walk out of here as the owner (4.3 bug 1).
  const unauthorized = await requireSession(request, { ownerOnly: true });
  if (unauthorized) return unauthorized;

  // The FIRST setup's date is kept: Settings > About counts this ClawBox's
  // age from it (TASK-3940). A box set up without a date stays without one,
  // and so does one whose clock is not set yet: a wrong date is worse. A store
  // that cannot be read now may hold one, so nothing is written over it.
  const { values, known } = await getKnownMany(["setup_complete", "setup_completed_at"]);
  if (!known) return NextResponse.json({ error: "Failed to complete setup" }, { status: 500 });
  const completedAt = values.setup_completed_at;
  try {
    const first = completedAt ?? (values.setup_complete === true || (await clockIsSet()) === false ? undefined : new Date().toISOString());
    await setMany({
      setup_complete: true,
      setup_completed_at: first,
      // Years counted from another date (a claim that landed during a factory reset) say nothing about this one.
      ...(completedAt ? {} : { [BIRTHDAY_NOTICE_KEY]: undefined }),
      setup_progress_step: undefined,
    });

    // A set-up box answers its first chat message normally (TASK-1528): end
    // the first-conversation ritual the gateway armed at first boot, then pay
    // the persona the language the wizard's picker had to defer for it. Both
    // never throw, and both are repeated by the heartbeat and the gateway's
    // ExecStartPre, so a failure here costs minutes, not the setup.
    await retireOnboardingRitual();
    await applyDeferredLanguagePersona();

    // Google Chrome as a new box's browser (TASK-3481): where the boot job
    // could not install it yet — a factory-reset box has no internet before
    // the wizard — it tries again now. Not awaited: never rejects, and setup
    // never waits for a browser install.
    void runBrowserDefaultJob("setup-complete");

    // Auto-login after first setup so user isn't shown the login screen
    const res = NextResponse.json({ success: true });
    try {
      const secret = await getSessionSigningSecret();
      const gen = await getSessionGeneration();
      // A paired phone's cookie keeps its device (TASK-3703), so Revoke still ends it.
      // A cookie sent that no longer verifies as the owner's (expired, revoked
      // meanwhile, or never the owner's where test mode let it in) is not an
      // unpaired owner's: it gets no fresh owner cookie. Only a request with no
      // cookie at all (the e2e-install harness) gets one minted.
      const claims = await cookieClaims(request, gen);
      const sentCookie = /(?:^|;\s*)clawbox_session=/.test(request.headers.get("cookie") ?? "");
      const owner = claims !== null && (await sessionIdentity(request))?.isOwner === true;
      if (owner || !sentCookie) {
        const pd = claims?.pd;
        // 24h session, current generation; a paired phone's ends when the cookie it replaces would.
        // Max-Age and the signed expiry come from one clock read (TASK-3792).
        const now = Date.now();
        const seconds = typeof pd === "string" ? pairedCookieSeconds(claims?.exp, now) : 86400;
        const cookie = createSessionCookie(
          seconds,
          secret,
          gen,
          typeof pd === "string" ? { u: getSystemUsername(), pd } : undefined,
          Math.floor(now / 1000) + seconds,
        );
        res.cookies.set("clawbox_session", cookie, {
          httpOnly: true,
          sameSite: "lax",
          path: "/",
          maxAge: seconds,
          secure: false,
        });
      }
    } catch {
      // Non-fatal: user will just see the login screen
    }
    return res;
  } catch (err) {
    // Rollback on partial failure
    await setMany({
      setup_complete: values.setup_complete,
      setup_completed_at: completedAt,
    }).catch(() => {});
    return NextResponse.json(
      {
        error:
          err instanceof Error ? err.message : "Failed to complete setup",
      },
      { status: 500 }
    );
  }
}
