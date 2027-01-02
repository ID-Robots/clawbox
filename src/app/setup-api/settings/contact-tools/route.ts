export const dynamic = "force-dynamic";

import { NextResponse } from "next/server";

import { recordAudit } from "@/lib/audit-log";
import { readContactTools, setContactTools } from "@/lib/contact-tools";
import { personSession } from "@/lib/owner-session";
import { isSameOriginRequest } from "@/lib/same-origin";

/**
 * /setup-api/settings/contact-tools — which contacts in the chat apps may have
 * the assistant use commands and files of this box (TASK-4226,
 * docs/agents/contacts.md). Nobody but the owner, until allowed.
 *
 * OWNER ONLY, both ways, and POST only from this ClawBox's own pages. Never the
 * agent's MCP bearer: the assistant a contact writes to cannot let them in.
 *
 * GET → `{ contacts: [{ channel, id, name?, tools: "off"|"on"|"custom"|"owner" }] }`;
 * "custom" is a setting made by hand, which ClawBox does not change.
 * POST `{ channel, id, allowed: true|false }` answers the same body; 404 for
 * somebody who is no contact, is the owner, or was set by hand.
 */

const NO_STORE = { "Cache-Control": "no-store" };

function refuse(status: number, code: string, error: string): NextResponse {
  return NextResponse.json({ error, code }, { status, headers: NO_STORE });
}

export async function GET(req: Request) {
  const who = await personSession(req);
  if (!who?.isOwner) return refuse(403, "owner_only", "Only the box owner can see what contacts may use.");
  try {
    return NextResponse.json({ contacts: await readContactTools() }, { headers: NO_STORE });
  } catch (err) {
    console.error("[contact-tools] the contacts could not be read:", err instanceof Error ? err.message : err);
    return refuse(500, "read_failed", "The contacts could not be read. Try again in a moment.");
  }
}

export async function POST(req: Request) {
  const who = await personSession(req);
  if (!who?.isOwner) return refuse(403, "owner_only", "Only the box owner can change what contacts may use, from their own browser.");
  if (!isSameOriginRequest(req)) return refuse(403, "cross_origin", "What contacts may use can only be changed from this ClawBox's own pages.");

  const body = (await req.json().catch(() => null)) as { channel?: unknown; id?: unknown; allowed?: unknown } | null;
  if (typeof body?.channel !== "string" || typeof body.id !== "string" || !body.id || typeof body.allowed !== "boolean") {
    return refuse(400, "bad_body", "Name a contact's channel and id, and allowed: true or false.");
  }
  try {
    if (!await setContactTools(body.channel, body.id, body.allowed)) return refuse(404, "not_found", "No such contact, or what they may use was set by hand.");
    await recordAudit({ event: "contact_tools", actor: who.username, target: `${body.channel}:${body.id}`, detail: { on: body.allowed } }, req);
    // Saved: a list that cannot be read now is the page's to ask for again.
    const contacts = await readContactTools().catch(() => undefined);
    return NextResponse.json({ contacts }, { headers: NO_STORE });
  } catch (err) {
    console.error("[contact-tools] the change could not be saved:", err instanceof Error ? err.message : err);
    return refuse(500, "write_failed", "The change could not be saved. Try again in a moment.");
  }
}
