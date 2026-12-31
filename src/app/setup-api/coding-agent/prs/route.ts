import { NextResponse } from "next/server";
import { readPullRequests } from "@/lib/coding-pr-list";
import { requireSession } from "@/lib/route-auth";

export const dynamic = "force-dynamic";

/**
 * GET → the pull requests of every GitHub repository the projects belong to
 * (src/lib/coding-pr-list.ts): the open ones, the ones merged in the last week,
 * and by name what could not be read.
 *
 * Read-only. Session-gated like the project's git block (../git): it names
 * private repositories and titles of work in them. `gh` holds the credential;
 * nothing of it comes here.
 */
export async function GET(request: Request) {
  const unauthorized = await requireSession(request);
  if (unauthorized) return unauthorized;
  try {
    return NextResponse.json((await readPullRequests()).list);
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Could not read the pull requests" }, { status: 500 });
  }
}
