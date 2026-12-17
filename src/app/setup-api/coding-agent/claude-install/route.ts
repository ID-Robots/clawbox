import { NextResponse } from "next/server";
import { getCodingAgentStatus, retryClaudeInstall } from "@/lib/coding-agent";
import { hasPersonSession } from "@/lib/owner-session";
import { isSameOriginRequest } from "@/lib/same-origin";

export const dynamic = "force-dynamic";

/**
 * POST → the owner's Retry after the box failed to put a missing `claude`
 * back (TASK-3412, src/lib/coding-harness-repair.ts): a new attempt now,
 * skipping the backoff between failed attempts — never a second one beside an
 * attempt in flight, and nothing at all where `claude` is already installed.
 * Answers the status payload, re-read, as the enable route does.
 *
 * Owner only and same origin, like the enable route: middleware admits the
 * MCP bearer on /setup-api/*, and a download on the agent's say-so is not the
 * agent's to ask for. Its reads of the status start an attempt when one is due
 * anyway; what only the owner may do is skip the wait.
 */
export async function POST(request: Request) {
  if (!isSameOriginRequest(request)) {
    return NextResponse.json({ error: "This can only be done from this ClawBox's own pages.", code: "cross_origin" }, { status: 403 });
  }
  if (!(await hasPersonSession(request))) {
    return NextResponse.json(
      { error: "Installing the coding tool again needs a signed-in browser session.", kind: "owner_only" },
      { status: 403 },
    );
  }
  try {
    console.error("[coding-agent] the owner asked to install Claude Code again");
    await retryClaudeInstall();
    return NextResponse.json(await getCodingAgentStatus());
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "The coding tool could not be installed again" },
      { status: 500 },
    );
  }
}
