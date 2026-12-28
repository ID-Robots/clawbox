import { NextResponse } from "next/server";
import { askedByUser } from "@/lib/call/asker";
import { currentRing, readRingSettings, ringOwner } from "@/lib/call/ring";
import { isRingKind, RING_REASON_MAX, type RingAnswer } from "@/lib/call/ring-rules";
import { verifyAssistantMcpBearer } from "@/lib/mcp-token";
import { hasOwnerSession } from "@/lib/owner-session";
import { isSameOriginRequest } from "@/lib/same-origin";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };
const refuse = (error: string, code: string, status: number) => NextResponse.json({ error, code }, { status, headers: NO_STORE });
/** One line, whatever was sent. */
const line = (value: unknown) => (typeof value === "string" ? value.replace(/[\s\p{Cc}]+/gu, " ").trim() : "");

/** GET /setup-api/call/ring → what is ringing now, for the owner's own pages. `enabled`: whether anything may, so a page knows how often to ask. */
export async function GET(request: Request) {
  if (!(await hasOwnerSession(request))) return refuse("The assistant only rings the owner.", "owner_only", 403);
  if (!isSameOriginRequest(request)) return refuse("Calls only work from this ClawBox's own pages.", "cross_origin", 403);
  const [ring, { enabled }] = await Promise.all([currentRing(), readRingSettings()]);
  return NextResponse.json({ enabled, ring }, { headers: NO_STORE });
}

/**
 * POST /setup-api/call/ring {about, topic, kind, conversation?} → the assistant's `call_ring`
 * tool. Its own bearer only, never a coding run's. Whether it rings is decided
 * by the owner's settings (src/lib/call/ring.ts), and it takes no address: it
 * can ring the owner's open pages and nothing else. Asked for in a ClawBox
 * user's conversation it does not ring (TASK-4077). A schedule or a sub-agent,
 * which name nobody, may: a finished job is what most rings are about.
 */
export async function POST(request: Request) {
  const authorization = request.headers.get("authorization") ?? "";
  if (!verifyAssistantMcpBearer(authorization)) return refuse("Only this ClawBox's assistant can ring from here.", "assistant_only", 403);
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  // Quoted for the assistant later, in 128 characters: what quoting makes longer would cost the line its end.
  const about = line(body?.about).replace(/"/g, "'").replace(/\\/g, "/");
  const topic = line(body?.topic);
  if (!about || about.length > RING_REASON_MAX || !topic || topic.length > RING_REASON_MAX || !isRingKind(body?.kind)) return refuse("Invalid ring.", "bad_request", 400);
  if (await askedByUser(body?.conversation, authorization)) return NextResponse.json({ ringing: false, reason: "not_owner" } satisfies RingAnswer, { headers: NO_STORE });
  return NextResponse.json(await ringOwner({ about, topic, kind: body.kind }), { headers: NO_STORE });
}
