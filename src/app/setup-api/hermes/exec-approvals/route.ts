// POST /setup-api/hermes/exec-approvals — a Hermes process's pending tool
// approvals, reported by ClawBox's own plugin inside it, for the Approvals view.
//
//   POST { origin, rows: [{ id, platform, profile, command, description, createdAt, expiresAt }],
//          results: [{ id, resolved }] } -> { answers: [{ id, choice: "once" | "deny" }] }
//
// WHO CALLS THIS. Only scripts/hermes-plugins/clawbox_email_directives/
// exec_approvals.py, from inside the Hermes gateway or dashboard, with the MCP
// bearer it already uses for the e-mail and decision hooks. THE BEARER IS
// REQUIRED EXPLICITLY: a page the owner visits cannot reach this with the
// owner's cookie. The bearer alone is not enough either — the assistant's MCP
// server and coding runs hold it too: the request must also carry the reporter
// secret only the plugin reads (`hermesReporterSecret`, src/lib/hermes-approvals.ts).
//
// WHAT IT CANNOT DO. Approve anything. It replaces the caller's mirror rows and
// collects answers the OWNER gave in the Approvals view (the decisions route,
// owner session only); every answer is carried out by the plugin with Hermes'
// own resolve, which checks the request is still pending. Hermes stays the
// truth; see src/lib/hermes-approvals.ts.

export const dynamic = "force-dynamic";

import { NextResponse } from "next/server";
import { verifyMcpBearer } from "@/lib/mcp-token";
import { HERMES_REPORTER_HEADER, reportHermesExecApprovals, verifyHermesReporter } from "@/lib/hermes-approvals";

/** 50 rows of an 8,000-character command and a 4,000-character reason, every character JSON-escaped (6 bytes). */
const MAX_BODY_BYTES = 4 * 1024 * 1024;

export async function POST(request: Request) {
  if (!verifyMcpBearer(request.headers.get("authorization"))) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }
  // Checked after the bearer, so only a bearer holder can have the secret minted.
  if (!verifyHermesReporter(request.headers.get(HERMES_REPORTER_HEADER))) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }
  const declared = Number(request.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    return NextResponse.json({ error: "Body too large" }, { status: 413 });
  }
  let body: unknown;
  try {
    const raw = await request.text();
    if (raw.length > MAX_BODY_BYTES) {
      return NextResponse.json({ error: "Body too large" }, { status: 413 });
    }
    body = JSON.parse(raw);
  } catch {
    return NextResponse.json({ error: "Expected a JSON body" }, { status: 400 });
  }
  const answer = reportHermesExecApprovals(body);
  if (!answer) return NextResponse.json({ error: "Expected { origin, rows }" }, { status: 400 });
  return NextResponse.json(answer);
}
