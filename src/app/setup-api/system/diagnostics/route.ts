import { NextResponse } from "next/server";
import { diagnosticsFileName, diagnosticsSources } from "@/lib/diagnostics-bundle";
import { requireSession } from "@/lib/route-auth";
import { isSameOriginRequest } from "@/lib/same-origin";
import { zipResponseStream } from "@/lib/zip-writer";

export const dynamic = "force-dynamic";

/**
 * GET → one .zip for a support ticket: system info, the newest update logs and
 *       the recent service journals, every text scrubbed of tokens, keys,
 *       passwords and cookies — see src/lib/diagnostics-bundle.ts.
 *
 * OWNER-ONLY, and never the agent's MCP bearer: the logs describe the whole
 * box. Only from this box's own pages, so another site cannot have the
 * owner's browser fetch it. A download only: nothing leaves the box but the
 * response.
 */
export async function GET(request: Request) {
  const denied = await requireSession(request, { ownerOnly: true });
  if (denied) return denied;
  if (!isSameOriginRequest(request)) {
    return NextResponse.json(
      { error: "Diagnostics can only be downloaded from this ClawBox's own pages.", code: "cross_origin" },
      { status: 403 },
    );
  }
  console.error("[diagnostics] the owner downloaded a diagnostics bundle");
  return new Response(zipResponseStream(diagnosticsSources()), {
    headers: {
      "Content-Type": "application/zip",
      // A fixed prefix and a UTC stamp: nothing in it needs escaping, and no host name.
      "Content-Disposition": `attachment; filename="${diagnosticsFileName(Date.now())}"`,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
