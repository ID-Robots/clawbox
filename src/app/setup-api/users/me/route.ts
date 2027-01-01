import { NextResponse } from "next/server";
import { wakeWordEnabled } from "@/lib/call/wake-word-switch";
import { listUsers } from "@/lib/clawbox-users";
import { cookieClaims } from "@/lib/owner-session";
import { pairedCookieFlags, renewPairedSession } from "@/lib/phone-pairing";
import { sessionIdentity } from "@/lib/route-auth";
import { readOpenclawShared } from "@/lib/openclaw-sharing";
import { readOrgMode } from "@/lib/org-mode-server";
import { sessionExpiredHeaders } from "@/lib/session-expiry";
import { isTrialBox } from "@/lib/trial";

export const dynamic = "force-dynamic";

// Who is signed in on this browser (TASK-1256). The one users route a
// non-owner reaches (src/lib/non-owner-scope.ts): the desktop asks it once to
// know whose name to show and whether to offer the owner's apps — OpenClaw
// among them while the owner shares it (`openclawShared`, not a secret).
//
// Cookie only — the MCP bearer is the agent, not a person, and gets 401.
// Also the probe a page sends to learn whether its session is still good
// (SESSION_PROBE_URL, src/lib/session-expiry.ts), so its 401 is marked as the
// session gate's.
export async function GET(request: Request) {
  const identity = await sessionIdentity(request);
  if (!identity) {
    return NextResponse.json({ error: "Authentication required" }, { status: 401, headers: sessionExpiredHeaders() });
  }
  // A paired phone asks this whenever it opens or returns to the desktop: its
  // "last seen" in Settings → Remote Control (TASK-3703) and, with it, its
  // session renewed (TASK-3923). No other session is renewed.
  let renewed: Awaited<ReturnType<typeof renewPairedSession>> = null;
  try {
    const claims = await cookieClaims(request);
    if (claims?.pd !== undefined) renewed = await renewPairedSession(claims);
  } catch {
    // best-effort: the answer never waits on it failing
  }
  let multiUser = false;
  try {
    multiUser = (await listUsers()).length > 0;
  } catch {
    multiUser = false;
  }
  const [openclawShared, orgMode, trial] = await Promise.all([readOpenclawShared(), readOrgMode(), isTrialBox()]);
  const res = NextResponse.json(
    // `trial` only on a trial VM (TASK-3117), so the desktop never offers a
    // ClawBox AI login there; every other box answers as before. `wakeWord`
    // only for the owner of a box with that flag on.
    { username: identity.username, isOwner: identity.isOwner, multiUser, openclawShared, orgMode, ...(trial ? { trial: true } : {}), ...(identity.isOwner && wakeWordEnabled() ? { wakeWord: true } : {}) },
    { headers: { "cache-control": "no-store" } },
  );
  if (renewed) res.cookies.set("clawbox_session", renewed.value, pairedCookieFlags(request, renewed.maxAge));
  return res;
}
