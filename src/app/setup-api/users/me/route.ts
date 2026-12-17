import { NextResponse } from "next/server";
import { listUsers } from "@/lib/clawbox-users";
import { cookieClaims } from "@/lib/owner-session";
import { touchPairedDevice } from "@/lib/phone-pairing";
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
  // A paired phone's "last seen" in Settings → Remote Control (TASK-3703).
  try {
    await touchPairedDevice((await cookieClaims(request))?.pd);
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
  return NextResponse.json(
    // `trial` only on a trial VM (TASK-3117), so the desktop never offers a
    // ClawBox AI login there; every other box answers as before.
    { username: identity.username, isOwner: identity.isOwner, multiUser, openclawShared, orgMode, ...(trial ? { trial: true } : {}) },
    { headers: { "cache-control": "no-store" } },
  );
}
