import { NextResponse } from "next/server";

import { ClawKeepError, getStatus } from "@/lib/clawkeep";
import { isRepairRunning } from "@/lib/gateway-repair";
import { isSecurityScanEnabled, isSecurityScanRunning } from "@/lib/security-scan";

export const dynamic = "force-dynamic";

// GET /setup-api/clawkeep → unified status snapshot used by ClawKeepApp.tsx.
// Sub-actions live under /setup-api/clawkeep/{config,backup,unpair,pair/*}.
// `securityScanRunning` rides along for the desktop's corner spinner, which
// reads this same 5 s poll rather than asking the box a second time. A scan
// counts only while the owner's experiment switch is on (TASK-3477); an
// OpenClaw repair, which is not part of the experiment, always does.
export async function GET() {
  try {
    const body = await getStatus();
    const scanOn = await isSecurityScanEnabled();
    return NextResponse.json(
      { ...body, securityScanRunning: (scanOn && isSecurityScanRunning()) || isRepairRunning() },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (err) {
    const statusCode = err instanceof ClawKeepError ? err.status : 500;
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to load ClawKeep status" },
      { status: statusCode, headers: { "Cache-Control": "no-store" } },
    );
  }
}
