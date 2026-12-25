import { NextResponse } from "next/server";
import { readFailureKind } from "@/lib/config-store";
import { hasPersonSession, personSession } from "@/lib/owner-session";
import { sessionRequiredResponse } from "@/lib/route-auth";
import { isSameOriginRequest } from "@/lib/same-origin";
import { claimBirthdayNotice, systemAge } from "@/lib/system-birthday";

export const dynamic = "force-dynamic";

const NO_STORE = { "cache-control": "no-store" } as const;

/**
 * How old this ClawBox is (TASK-3940, src/lib/system-birthday.ts).
 *
 * GET  → { age: { since, years, months, days, birthday } | null } — null on a
 *        box that never saved the day its setup finished. A signed-in person.
 * POST → { notice: { name, years } | null } — takes the birthday notice that is
 *        due, once a year. The OWNER's session only: the agent's bearer or
 *        another user would use up the one notice unseen.
 */
export async function GET(request: Request) {
  if (!(await hasPersonSession(request))) return sessionRequiredResponse();
  return NextResponse.json({ age: await systemAge() }, { headers: NO_STORE });
}

export async function POST(request: Request) {
  const who = await personSession(request);
  if (!who?.isOwner) {
    return NextResponse.json({ error: "Only the box owner can take the birthday notice.", code: "owner_only" }, { status: 403, headers: NO_STORE });
  }
  if (!isSameOriginRequest(request)) {
    return NextResponse.json({ error: "This can only be done from this ClawBox's own pages.", code: "cross_origin" }, { status: 403, headers: NO_STORE });
  }
  try {
    return NextResponse.json({ notice: await claimBirthdayNotice() }, { headers: NO_STORE });
  } catch (err) {
    console.error("[system-age] the birthday notice could not be saved as shown:", readFailureKind(err));
    return NextResponse.json({ error: "The birthday notice could not be saved as shown." }, { status: 500, headers: NO_STORE });
  }
}
