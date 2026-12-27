import { NextResponse } from "next/server";
import { hasOwnerSession } from "@/lib/owner-session";
import { isSameOriginRequest } from "@/lib/same-origin";
import { readCallReadiness } from "@/lib/call/readiness";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };
/** The gateway's own bound on a session key is 512; a longer one names nothing. */
const SESSION_KEY_MAX = 512;

/**
 * GET /setup-api/call/readiness?sessionKey=&fresh= → which engine a voice call
 * would use on this box, or why there is none. `fresh=1` after a sign-in or a
 * sign-out, which makes the kept answer wrong at once. The owner's browser
 * only: calls are the owner's (src/lib/call/engine.ts), and so is what is
 * signed in here.
 */
export async function GET(request: Request) {
  if (!(await hasOwnerSession(request))) {
    return NextResponse.json({ error: "Only the owner can call the assistant.", code: "owner_only" }, { status: 403, headers: NO_STORE });
  }
  if (!isSameOriginRequest(request)) {
    return NextResponse.json({ error: "Calls only work from this ClawBox's own pages.", code: "cross_origin" }, { status: 403, headers: NO_STORE });
  }
  const query = new URL(request.url).searchParams;
  const sessionKey = (query.get("sessionKey") ?? "").trim();
  if (sessionKey.length > SESSION_KEY_MAX) {
    return NextResponse.json({ error: "Invalid conversation.", code: "bad_request" }, { status: 400, headers: NO_STORE });
  }
  try {
    return NextResponse.json(await readCallReadiness(sessionKey, { fresh: query.get("fresh") === "1" }), { headers: NO_STORE });
  } catch (err) {
    console.warn("[setup-api/call] could not read the call readiness:", err instanceof Error ? err.name : "unknown");
    return NextResponse.json({ error: "Could not check whether calls work here.", code: "failed" }, { status: 500, headers: NO_STORE });
  }
}
