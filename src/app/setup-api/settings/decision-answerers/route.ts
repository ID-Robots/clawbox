export const dynamic = "force-dynamic";

import { NextResponse } from "next/server";

import { recordAudit } from "@/lib/audit-log";
import { listUsersStrict, setMayAnswerDecisions } from "@/lib/clawbox-users";
import { readFailureKind } from "@/lib/config-store";
import { readOrgMode } from "@/lib/org-mode-server";
import { personSession } from "@/lib/owner-session";
import { isSameOriginRequest } from "@/lib/same-origin";
import type { ClawboxUserRecord } from "@/lib/session-identity";

/**
 * /setup-api/settings/decision-answerers — which of the box's other users the
 * owner lets answer Coding Agent decisions from their own login (TASK-3892;
 * coding-agent/decisions reads it on every answer). Nobody, until picked.
 *
 * OWNER ONLY, both ways: GET and POST from the owner's session, POST from this
 * ClawBox's own pages as well. Never a picked user, another user, the agent's
 * MCP bearer or a coding run's token: nobody lets themselves in.
 *
 * GET → `{ users: [{ username, createdAt, allowed }] }`. Empty on an organisation box,
 * where nobody but the owner has the Coding Agent (src/lib/org-mode.ts); 500 when
 * the registry could not be read, never an empty list for it.
 * POST `{ username, createdAt, allowed: true|false }` answers the same body;
 * `createdAt` as the list gave it: an account made since under that name is 404.
 */

const NO_STORE = { "Cache-Control": "no-store" };

function refuse(status: number, code: string, error: string): NextResponse {
  return NextResponse.json({ error, code }, { status, headers: NO_STORE });
}

const body = (users: ClawboxUserRecord[]) => ({
  users: users.map((u) => ({ username: u.username, createdAt: u.createdAt, allowed: u.answersDecisions === true })),
});

export async function GET(req: Request) {
  const who = await personSession(req);
  if (!who?.isOwner) return refuse(403, "owner_only", "Only the box owner can see who may answer decisions.");
  if (await readOrgMode()) return NextResponse.json(body([]), { headers: NO_STORE });
  try {
    return NextResponse.json(body(await listUsersStrict()), { headers: NO_STORE });
  } catch {
    return refuse(500, "store_read_failed", "The box's users could not be read. Try again in a moment.");
  }
}

export async function POST(req: Request) {
  const who = await personSession(req);
  if (!who?.isOwner) {
    return refuse(403, "owner_only", "Only the box owner can change who may answer decisions, from their own browser.");
  }
  if (!isSameOriginRequest(req)) {
    return refuse(403, "cross_origin", "Who may answer decisions can only be changed from this ClawBox's own pages.");
  }

  const parsed = (await req.json().catch(() => null)) as { username?: unknown; createdAt?: unknown; allowed?: unknown } | null;
  if (typeof parsed?.username !== "string" || typeof parsed.createdAt !== "string" || typeof parsed.allowed !== "boolean") {
    return refuse(400, "bad_body", "Name a user and their createdAt, and allowed: true or false.");
  }

  let users: ClawboxUserRecord[] | null;
  try {
    users = await setMayAnswerDecisions(parsed.username, parsed.createdAt, parsed.allowed);
  } catch (err) {
    console.error("[decision-answerers] the change could not be saved:", readFailureKind(err));
    return refuse(500, "store_write_failed", "The change could not be saved — the ClawBox settings file could not be written. Nothing was changed.");
  }
  if (!users) return refuse(404, "not_found", "No such user.");
  await recordAudit({ event: "decision_answerers", actor: who.username, target: parsed.username, detail: { on: parsed.allowed } }, req);
  return NextResponse.json(body(users), { headers: NO_STORE });
}
