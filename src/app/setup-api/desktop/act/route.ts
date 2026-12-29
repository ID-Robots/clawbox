import { NextResponse } from "next/server";
import { readJsonObject } from "@/lib/bounded-json";
import { readCommand, type ActAnswer } from "@/lib/desktop-command";
import { DESKTOP_TOOL, whoAsks } from "@/lib/desktop-asker";
import { askDesktop } from "@/lib/desktop-line";
import { verifyAssistantMcpBearer } from "@/lib/mcp-token";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };
const MAX_BODY_BYTES = 8 * 1024;

const UNHEARD = {
  no_desktop: "No ClawBox desktop of this user is open right now, so nothing was moved.",
  in_background: "The ClawBox desktop is open only in a browser tab in the background, so nothing was moved.",
  no_answer: "The desktop did not answer in time, so whether it changed is not known.",
} as const;

/**
 * POST /setup-api/desktop/act {action, target?, place?, size?, monitor?, state?, inside?, conversation?}
 * → what the desktop its user touched last did about it, in that page's own
 * words (src/lib/desktop-hands.ts), or why no desktop did. Always 200 for an
 * answer: a refusal is one. `conversation` is the box's own mark of who asks
 * (`whoAsks`), never the model's word.
 *
 * The assistant's alone: a coding run's token is refused, and a person has the
 * mouse.
 */
export async function POST(request: Request) {
  const authorization = request.headers.get("authorization");
  if (!verifyAssistantMcpBearer(authorization)) {
    return NextResponse.json({ error: "Only the assistant arranges a desktop this way.", code: "assistant_only" }, { status: 403, headers: NO_STORE });
  }
  const read = await readJsonObject(request, MAX_BODY_BYTES);
  const command = read.ok ? readCommand(read.body) : null;
  if (!read.ok || !command) return NextResponse.json({ error: "Invalid desktop action.", code: "bad_request" }, { status: 400, headers: NO_STORE });
  const answer = (body: ActAnswer) => NextResponse.json(body, { headers: NO_STORE });

  const asker = await whoAsks(read.body.conversation, authorization ?? "", DESKTOP_TOOL);
  if (!asker) {
    return answer({ ok: false, code: "whose_desktop", message: "Several people are talking to this ClawBox, or were a moment ago, and it cannot tell whose desktop this is about, so nothing was moved." });
  }
  const asked = await askDesktop(asker.user, command);
  if (!asked.heard) return answer({ ok: false, code: asked.reason, message: UNHEARD[asked.reason] });
  return answer({ ...asked.result, desktop: asked.desktop.name, others: asked.others.map((other) => other.name) });
}
