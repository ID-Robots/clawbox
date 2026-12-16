import { NextResponse, type NextRequest } from "next/server";
import { GET as unknownPathGET } from "@/app/[...gateway]/route";
import { isTunnelRequest } from "@/lib/host-allowlist";
import { isTrialBox, refreshTrialLogin } from "@/lib/trial";

export const dynamic = "force-dynamic";

/**
 * POST /setup-api/trial/login-refresh — the pool agent's hand-over of a new
 * sign-in link for the claimed box (TASK-3657, docs/agents/trial-vm.md):
 * `{claimId, loginTokenSha256, loginTokenExpiresAt}`. The portal minted the
 * token; only its SHA-256 reaches the box. Like the other hand-overs, only
 * from this box's own loopback and not through the tunnel, and JSON only, so
 * no web page a browser on the box shows can send it without a CORS preflight
 * (which nothing here answers). The body is its own authority: a process on
 * the box that can reach the loopback as the clawbox account can read the
 * session secret and sign itself in anyway, and the claim must be the box's.
 */

const LOOPBACK_PEERS = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

function fromThisBox(request: Request): boolean {
  if (isTunnelRequest(request.headers)) return false;
  const peer = request.headers.get("x-clawbox-peer")?.trim().toLowerCase();
  return !!peer && LOOPBACK_PEERS.has(peer);
}

const REFUSED_STATUS = {
  invalid_login_hash: 400,
  invalid_login_expiry: 400,
  not_claimed: 409,
  claim_mismatch: 409,
  stale_login_hash: 409,
  too_many_login_links: 409,
  claim_state_unknown: 503,
} as const;

// Without /etc/clawbox/trial.env this path is not there: every method answers
// as it did before the route existed — GET through the catch-all that answered
// it then, any other method with Next's bare 405.
export async function GET(request: NextRequest) {
  return unknownPathGET(request);
}

export async function POST(request: Request) {
  if (!(await isTrialBox())) return new Response(null, { status: 405 });
  if (!fromThisBox(request)) {
    return NextResponse.json({ ok: false, code: "loopback_only" }, { status: 403 });
  }
  if (!/^application\/json\s*(?:;|$)/i.test(request.headers.get("content-type") ?? "")) {
    return NextResponse.json({ ok: false, code: "json_only" }, { status: 415 });
  }
  let body: Record<string, unknown> | null = null;
  try {
    const parsed: unknown = await request.json();
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
  } catch {
    // below
  }
  if (!body) return NextResponse.json({ ok: false, code: "invalid_body" }, { status: 400 });
  try {
    const result = await refreshTrialLogin({
      claimId: body.claimId,
      loginTokenSha256: body.loginTokenSha256,
      loginTokenExpiresAt: body.loginTokenExpiresAt,
    });
    if (!result.ok) {
      console.warn(`[trial/login-refresh] refused: ${result.code}`);
      return NextResponse.json({ ok: false, code: result.code }, { status: REFUSED_STATUS[result.code] });
    }
    console.log(`[trial/login-refresh] ${result.already ? "that sign-in link is in place already" : "a new sign-in link is in place"}`);
    return NextResponse.json({ ok: true, already: result.already });
  } catch (err) {
    console.error("[trial/login-refresh] the sign-in link was not stored:", err instanceof Error ? err.name : "error");
    return NextResponse.json({ ok: false, code: "store_failed" }, { status: 500 });
  }
}
