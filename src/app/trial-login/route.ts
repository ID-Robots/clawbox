import { NextResponse, type NextRequest } from "next/server";
import { GET as unknownPathGET } from "@/app/[...gateway]/route";
import { createSessionCookie, getSessionGeneration, getSessionSigningSecret } from "@/lib/auth";
import { recordAudit } from "@/lib/audit-log";
import { isTunnelRequest } from "@/lib/host-allowlist";
import { ownerUsername } from "@/lib/owner-username";
import { cookieClaims } from "@/lib/owner-session";
import { endPairedSession } from "@/lib/phone-pairing";
import { consumeTrialLoginToken, isTrialBox } from "@/lib/trial";
import { TRIAL_COOKIE, TRIAL_JOURNEY_COOKIE } from "@/lib/trial-client";
import { readTwoFactor } from "@/lib/two-factor";

export const dynamic = "force-dynamic";

/**
 * GET /trial-login?t=<token> — a trial VM's one-time sign-in link (TASK-3117,
 * docs/agents/trial-vm.md), where the portal sends the owner after a claim.
 *
 * The token is spent once, before its expiry, and only when its SHA-256 is the
 * one the claim, or the portal's latest login refresh (TASK-3657), stored
 * (compared in constant time, src/lib/trial.ts); then the owner gets the
 * session cookie /login would mint and lands on the desktop.
 * Anything else goes to /login with no cookie. On a box without trial.env the
 * page is not there: the request proxy keeps it behind the session gate (an
 * unknown page, /login for a visitor) and the route hands the owner to the
 * catch-all, exactly as before it existed.
 */

const SESSION_SECONDS = 86_400;
const TRIAL_COOKIE_SECONDS = 30 * 86_400;
const JOURNEY_COOKIE_SECONDS = 600;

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

/** Relative, so it never names the host the standalone server sees instead of the one the browser typed. */
function redirect(location: string): NextResponse {
  return new NextResponse(null, {
    status: 302,
    headers: { Location: location, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" },
  });
}

export async function GET(request: NextRequest) {
  // Without /etc/clawbox/trial.env the page is not there: it answers through
  // the catch-all that answered it before the route existed.
  if (!(await isTrialBox())) return unknownPathGET(request);
  let token = "";
  try {
    const values = new URL(request.url).searchParams.getAll("t");
    token = values.length === 1 ? values[0] : "";
  } catch {
    // below: no token, no sign-in
  }
  // The cookie first: a token is never spent on a sign-in that could not be made.
  const username = ownerUsername();
  let cookie: string;
  try {
    cookie = createSessionCookie(SESSION_SECONDS, await getSessionSigningSecret(), await getSessionGeneration(), { u: username });
  } catch {
    return redirect("/login");
  }
  // The link is a password-free sign-in: once the owner has turned two-factor
  // sign-in on (TASK-3114), or its state cannot be read, it is not one any
  // more. /login asks for the password and the code; the token is not spent.
  // Read after the session generation above: turning it on writes its state
  // before it ends the other sessions, so a cookie that outlives that sees it on.
  if ((await readTwoFactor()).state !== "off") return redirect("/login");
  const use = await consumeTrialLoginToken(token);
  if (!use) return redirect("/login");
  await recordAudit(
    { event: "login", actor: username, detail: { remote: isTunnelRequest(request.headers), via: "trial_link" } },
    request,
  ).catch(() => undefined);
  // As /login: a paired phone's session ends with the cookie this one replaces (TASK-3923).
  await endPairedSession(await cookieClaims(request)).catch((err) => console.error("[trial-login] ending the paired session failed:", err));

  const res = redirect("/");
  const secure = requestIsHttps(request);
  res.cookies.set("clawbox_session", cookie, { httpOnly: true, sameSite: "lax", path: "/", maxAge: SESSION_SECONDS, secure });
  res.cookies.set(TRIAL_COOKIE, "1", { sameSite: "lax", path: "/", maxAge: TRIAL_COOKIE_SECONDS, secure });
  // The journey's desktop is the first sign-in's alone; a refreshed link only signs in (TASK-3657).
  if (use === "first") res.cookies.set(TRIAL_JOURNEY_COOKIE, "1", { sameSite: "lax", path: "/", maxAge: JOURNEY_COOKIE_SECONDS, secure });
  return res;
}
