import { NextResponse } from "next/server";

import { runRepair } from "@/lib/gateway-repair";
import { hasOwnerSession } from "@/lib/owner-session";
import { isSameOriginRequest } from "@/lib/same-origin";
import { getSecurityScanStatus, isSecurityScanEnabled, setAiReview, setAutoFix, startSecurityScan } from "@/lib/security-scan";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

// GET /setup-api/clawkeep/security-scan — the ClawKeep app's Security scan
// section: running or not, when it started, "Enable auto fixes", the last
// result and the last OpenClaw repair (src/lib/security-scan.ts).
export async function GET() {
  try {
    return NextResponse.json(await getSecurityScanStatus(), { headers: NO_STORE });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to read the security scan" },
      { status: 500, headers: NO_STORE },
    );
  }
}

/** The owner's own browser on this box's pages: other signed-in users, the agent's bearer and other sites are refused. */
async function refused(request: Request): Promise<NextResponse | null> {
  if (await hasOwnerSession(request) && isSameOriginRequest(request)) return null;
  return NextResponse.json(
    {
      error: "The security scan needs the owner's signed-in browser session on this ClawBox's own pages.",
      code: "owner_only",
      kind: "owner_only",
    },
    { status: 403, headers: NO_STORE },
  );
}

// POST { action: "scan" } — "Scan now"; { action: "repair" } — "Repair now".
// Both single-flight: a second press while one runs starts nothing and is
// answered `started: false`.
export async function POST(request: Request) {
  const denied = await refused(request);
  if (denied) return denied;
  let action: unknown;
  try {
    action = ((await request.json()) as { action?: unknown })?.action;
  } catch {
    action = undefined;
  }
  if (action === "scan") {
    // The experiment switch (TASK-3477): off, no scan starts.
    if (!(await isSecurityScanEnabled())) {
      return NextResponse.json(
        { error: "The security scan is switched off in Settings.", code: "disabled", started: false },
        { status: 409, headers: NO_STORE },
      );
    }
    const { started, startedAtMs } = startSecurityScan("owner");
    return NextResponse.json({ started, running: true, startedAtMs }, { status: started ? 202 : 200, headers: NO_STORE });
  }
  if (action === "repair") {
    const { started } = runRepair("owner");
    return NextResponse.json({ started, running: true }, { status: started ? 202 : 200, headers: NO_STORE });
  }
  return NextResponse.json({ error: "Unknown action", code: "invalid_action" }, { status: 400, headers: NO_STORE });
}

// PUT { autoFix: boolean } — the "Enable auto fixes" checkbox.
export async function PUT(request: Request) {
  const denied = await refused(request);
  if (denied) return denied;
  let body: { autoFix?: unknown; aiReview?: unknown } | null;
  try {
    body = (await request.json()) as { autoFix?: unknown; aiReview?: unknown } | null;
  } catch {
    body = null;
  }
  // "Explain the findings with AI": the owner's opt-in, the same way as auto fixes.
  if (body && typeof body === "object" && "aiReview" in body) {
    const aiReview = body.aiReview;
    if (typeof aiReview !== "boolean") {
      return NextResponse.json({ error: "aiReview must be true or false", code: "invalid_body" }, { status: 400, headers: NO_STORE });
    }
    try {
      await setAiReview(aiReview);
      return NextResponse.json({ aiReview }, { headers: NO_STORE });
    } catch (err) {
      return NextResponse.json(
        { error: err instanceof Error ? err.message : "Could not save the setting" },
        { status: 500, headers: NO_STORE },
      );
    }
  }
  const autoFix = body?.autoFix;
  if (typeof autoFix !== "boolean") {
    return NextResponse.json({ error: "autoFix must be true or false", code: "invalid_body" }, { status: 400, headers: NO_STORE });
  }
  try {
    await setAutoFix(autoFix);
    return NextResponse.json({ autoFix }, { headers: NO_STORE });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Could not save the setting" },
      { status: 500, headers: NO_STORE },
    );
  }
}
