import { NextResponse, type NextRequest } from "next/server";
import { GET as unknownPathGET } from "@/app/[...gateway]/route";
import { isTunnelRequest } from "@/lib/host-allowlist";
import { applyTrialRelogin, isTrialBox, readTrialReloginFile, trialPasswordPending } from "@/lib/trial";

export const dynamic = "force-dynamic";

/**
 * /setup-api/trial/relogin — a fresh one-time login for a claimed box's owner
 * while they have no password of their own (TASK-3569, SPEC section 3a). Like
 * the apply route: the request carries no authority, it must come from this
 * box's own loopback and not through the tunnel, and the token is only what
 * the root-owned file in /run/clawbox-trial holds.
 *
 * GET: `{passwordPending}`, which the pool agent's claimed ready ping reports.
 * POST `{claimId}`: the token's SHA-256 and expiry replace the spent ones
 * (`applyTrialRelogin`); `409 password_set` once the owner has a password.
 */

const LOOPBACK_PEERS = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

function fromThisBox(request: Request): boolean {
  if (isTunnelRequest(request.headers)) return false;
  const peer = request.headers.get("x-clawbox-peer")?.trim().toLowerCase();
  return !!peer && LOOPBACK_PEERS.has(peer);
}

const LOOPBACK_ONLY = { ok: false, code: "loopback_only" };

// Without /etc/clawbox/trial.env this path is not there: every method answers
// as it did before the route existed — GET through the catch-all that answered
// it then, any other method with Next's bare 405.
export async function GET(request: NextRequest) {
  if (!(await isTrialBox())) return unknownPathGET(request);
  if (!fromThisBox(request)) return NextResponse.json(LOOPBACK_ONLY, { status: 403 });
  return NextResponse.json({ ok: true, passwordPending: await trialPasswordPending() }, { headers: { "Cache-Control": "no-store" } });
}

export async function POST(request: Request) {
  if (!(await isTrialBox())) return new Response(null, { status: 405 });
  if (!fromThisBox(request)) return NextResponse.json(LOOPBACK_ONLY, { status: 403 });
  let asked: unknown = null;
  try {
    asked = ((await request.json()) as { claimId?: unknown } | null)?.claimId ?? null;
  } catch {
    // No body: the claim id is the file's own.
  }
  const read = await readTrialReloginFile();
  if (read.kind === "none") return NextResponse.json({ ok: false, code: "no_relogin" }, { status: 404 });
  if (read.kind === "untrusted") {
    console.error("[trial/relogin] refused a re-login file that is not root's alone");
    return NextResponse.json({ ok: false, code: "untrusted_relogin" }, { status: 403 });
  }
  if (read.kind === "invalid") return NextResponse.json({ ok: false, code: "invalid_relogin" }, { status: 400 });
  const { relogin } = read;
  if (asked !== null && asked !== relogin.claimId) return NextResponse.json({ ok: false, code: "claim_mismatch" }, { status: 409 });
  try {
    const result = await applyTrialRelogin(relogin);
    console.log(`[trial/relogin] claim ${relogin.claimId.slice(0, 8)}…: ${result}`);
    if (result !== "stored") return NextResponse.json({ ok: false, code: result }, { status: 409 });
    return NextResponse.json({ ok: true });
  } catch (err) {
    console.error("[trial/relogin] the login was not stored:", err instanceof Error ? err.name : "error");
    return NextResponse.json({ ok: false, code: "store_failed" }, { status: 500 });
  }
}
