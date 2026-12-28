import { NextResponse } from "next/server";
import { hasOwnerSession } from "@/lib/owner-session";
import { isSameOriginRequest } from "@/lib/same-origin";
import { CALL_LIVE_MISSING } from "@/lib/call/pick";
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

/** How a live call failed to connect, in words of our own making and never the provider's or the gateway's. */
const CONNECTION_DETAIL = /^(?:timeout|peer|(?:no )?gateway|session\.closed|offer \d{3}(?: \(\d{3}\))?)$/;

/**
 * POST /setup-api/call/readiness {why, detail?} → one line in the log: Automatic
 * placed a simple call on a box that supports live ones. Only the page knows
 * which engine a call went out on in the end. Known words only: nothing else
 * of the request is written down.
 */
export async function POST(request: Request) {
  if (!(await hasOwnerSession(request)) || !isSameOriginRequest(request)) {
    return NextResponse.json({ error: "Only the owner can call the assistant.", code: "owner_only" }, { status: 403, headers: NO_STORE });
  }
  const body = (await request.json().catch(() => null)) as { why?: unknown; detail?: unknown } | null;
  const why = CALL_LIVE_MISSING.find((one) => one === body?.why);
  if (!why) return NextResponse.json({ error: "Invalid request body", code: "bad_request" }, { status: 400, headers: NO_STORE });
  const detail = typeof body?.detail === "string" && CONNECTION_DETAIL.test(body.detail) ? ` (${body.detail})` : "";
  console.warn(`[setup-api/call] Automatic placed a simple call, live is supported here: ${why}${detail}`);
  return NextResponse.json({ ok: true }, { headers: NO_STORE });
}
