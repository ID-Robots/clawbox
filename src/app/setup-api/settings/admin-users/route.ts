export const dynamic = "force-dynamic";

import { NextResponse } from "next/server";

import { recordAudit } from "@/lib/audit-log";
import { listUsersStrict, setUserAdmin } from "@/lib/clawbox-users";
import { readFailureKind } from "@/lib/config-store";
import { getActiveHarness } from "@/lib/harness";
import { readOrgMode } from "@/lib/org-mode-server";
import { personSession } from "@/lib/owner-session";
import { isSameOriginRequest } from "@/lib/same-origin";
import type { ClawboxUserRecord } from "@/lib/session-identity";

/**
 * /setup-api/settings/admin-users — which of the box's other users the owner
 * made admins (TASK-3981): on OpenClaw an admin's own chat has the owner's
 * rights (scripts/gateway-user-relay.js). Nobody, until the owner says so.
 *
 * OWNER ONLY, both ways: GET and POST from the owner's session, POST from this
 * ClawBox's own pages as well. Never an admin, another user, the agent's MCP
 * bearer or a coding run's token: an admin makes nobody an admin.
 *
 * GET → `{ users: [{ username, createdAt, admin }] }`. Empty where the mark does
 * nothing: on an organisation box (staff are never admins) and on Hermes, whose
 * chat has no owner-only tools to open. 500 when the registry could not be read.
 * POST `{ username, createdAt, admin: true|false }` answers the same body;
 * `createdAt` as the list gave it: an account made since under that name is 404.
 * `admin: true` where the mark does nothing is 409 (a page left open): it would
 * take effect unseen once the box changed back. `false` is always accepted.
 */

const NO_STORE = { "Cache-Control": "no-store" };

function refuse(status: number, code: string, error: string): NextResponse {
  return NextResponse.json({ error, code }, { status, headers: NO_STORE });
}

/** Does the mark do anything here? Only on OpenClaw, and never on an organisation box. */
const markApplies = async () => !(await readOrgMode()) && (await getActiveHarness().catch(() => null)) === "openclaw";

const body = (users: ClawboxUserRecord[]) => ({
  users: users.map((u) => ({ username: u.username, createdAt: u.createdAt, admin: u.admin === true })),
});

export async function GET(req: Request) {
  const who = await personSession(req);
  if (!who?.isOwner) return refuse(403, "owner_only", "Only the box owner can see who is an admin.");
  if (!(await markApplies())) return NextResponse.json(body([]), { headers: NO_STORE });
  try {
    return NextResponse.json(body(await listUsersStrict()), { headers: NO_STORE });
  } catch {
    return refuse(500, "store_read_failed", "The box's users could not be read. Try again in a moment.");
  }
}

export async function POST(req: Request) {
  const who = await personSession(req);
  if (!who?.isOwner) {
    return refuse(403, "owner_only", "Only the box owner can change who is an admin, from their own browser.");
  }
  if (!isSameOriginRequest(req)) {
    return refuse(403, "cross_origin", "Who is an admin can only be changed from this ClawBox's own pages.");
  }

  const parsed = (await req.json().catch(() => null)) as { username?: unknown; createdAt?: unknown; admin?: unknown } | null;
  if (typeof parsed?.username !== "string" || typeof parsed.createdAt !== "string" || typeof parsed.admin !== "boolean") {
    return refuse(400, "bad_body", "Name a user and their createdAt, and admin: true or false.");
  }

  if (parsed.admin && !(await markApplies())) {
    return refuse(409, "not_applicable", "Users cannot be made admins on this ClawBox as it is set up now.");
  }

  let users: ClawboxUserRecord[] | null;
  try {
    users = await setUserAdmin(parsed.username, parsed.createdAt, parsed.admin);
  } catch (err) {
    console.error("[admin-users] the change could not be saved:", readFailureKind(err));
    return refuse(500, "store_write_failed", "The change could not be saved — the ClawBox settings file could not be written. Nothing was changed.");
  }
  if (!users) return refuse(404, "not_found", "No such user.");
  await recordAudit({ event: "admin_users", actor: who.username, target: parsed.username, detail: { on: parsed.admin } }, req);
  return NextResponse.json(body(users), { headers: NO_STORE });
}
