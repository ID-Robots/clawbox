import { NextResponse } from "next/server";

import { isInternalRequest } from "@/lib/internal-token";
import { isSecurityScanEnabled, startSecurityScan } from "@/lib/security-scan";

export const dynamic = "force-dynamic";

// POST /setup-api/clawkeep/security-scan/tick — the daily kick from
// clawbox-security-scan.timer (config/clawbox-security-scan.service curls it
// on loopback). Pre-auth in src/proxy.ts so the timer works before anyone has
// signed in, and therefore never anonymous: only our own unit, presenting the
// per-install internal token (src/lib/internal-token.ts), starts a scan here.
// Answers at once — the scan runs in this process — and a scan already
// running is left alone (single-flight). With the owner's experiment switch
// off (TASK-3477, the default) it starts nothing and answers `disabled`.
export async function POST(request: Request) {
  if (!isInternalRequest(request)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: { "Cache-Control": "no-store" } });
  }
  if (!(await isSecurityScanEnabled())) {
    return NextResponse.json({ started: false, disabled: true }, { headers: { "Cache-Control": "no-store" } });
  }
  const { started, startedAtMs } = startSecurityScan("timer");
  return NextResponse.json({ started, startedAtMs }, { headers: { "Cache-Control": "no-store" } });
}
