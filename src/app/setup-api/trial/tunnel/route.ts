import { NextResponse, type NextRequest } from "next/server";
import { GET as unknownPathGET } from "@/app/[...gateway]/route";
import { isTunnelRequest } from "@/lib/host-allowlist";
import { applyTrialBoxTunnel, isTrialBox, readTrialBoxTunnelFile } from "@/lib/trial";

export const dynamic = "force-dynamic";

/**
 * POST /setup-api/trial/tunnel — the pool agent's hand-over of the named
 * `.clawbox.tech` tunnel the portal's ready answer gave this VM (TASK-3117,
 * SPEC section 0; docs/agents/trial-vm.md). Like the apply route: the request
 * carries no authority, it must come from this box's own loopback and not
 * through the tunnel, and the credential is only what the root-owned file in
 * /run/clawbox-trial holds. The switch is the device heartbeat's
 * (`applyTrialBoxTunnel`).
 */

const LOOPBACK_PEERS = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

function fromThisBox(request: Request): boolean {
  if (isTunnelRequest(request.headers)) return false;
  const peer = request.headers.get("x-clawbox-peer")?.trim().toLowerCase();
  return !!peer && LOOPBACK_PEERS.has(peer);
}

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
  const read = await readTrialBoxTunnelFile();
  if (read.kind === "none") return NextResponse.json({ ok: false, code: "no_tunnel" }, { status: 404 });
  if (read.kind === "untrusted") {
    console.error("[trial/tunnel] refused a tunnel file that is not root's alone");
    return NextResponse.json({ ok: false, code: "untrusted_tunnel" }, { status: 403 });
  }
  if (read.kind === "invalid") return NextResponse.json({ ok: false, code: "invalid_tunnel" }, { status: 400 });
  try {
    const result = await applyTrialBoxTunnel(read.hostname, read.token);
    if (result === "refused") return NextResponse.json({ ok: false, code: "token_refused" }, { status: 409 });
    // Stored, but the tunnel is not on it: retryable, and the next hand-over restarts it.
    if (result === "restart_failed") {
      console.error("[trial/tunnel] the named tunnel was stored but the tunnel did not restart onto it");
      return NextResponse.json({ ok: false, code: "restart_failed" }, { status: 503 });
    }
    console.log(`[trial/tunnel] named tunnel ${result}`);
    return NextResponse.json({ ok: true, result });
  } catch (err) {
    console.error("[trial/tunnel] the named tunnel was not stored:", err instanceof Error ? err.name : "error");
    return NextResponse.json({ ok: false, code: "store_failed" }, { status: 500 });
  }
}
