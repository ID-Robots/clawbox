/**
 * POST /setup-api/prime-radiant/person-question `{ sessionKey, turn }` →
 * `{ context: string | null }` — the one open question this turn carries for
 * the assistant to ask, when the turn is in a chat of a person whose question
 * it is and none was asked today (person-question.ts). Asked by the box's
 * OpenClaw plugin `clawbox-prime-radiant-question` for a turn a person started
 * on the desktop; Hermes' chat route asks the module itself.
 *
 * `{ sessionKey, turn, asked }` → `{ noted }` — how a turn that was given a
 * question ended: `asked` false (its model failed, it was stopped, the plugin
 * had stopped waiting) leaves the question for the person's next turn that day.
 *
 * The assistant's own bearer only: a question given out is the person's one
 * question of the day, so no browser page and no coding run may take it.
 */
import { verifyAssistantMcpBearer } from "@/lib/mcp-token";
import { noteQuestionTurn, personQuestion } from "@/lib/prime-radiant/person-question";
import { fail, json, readJsonBody } from "@/lib/prime-radiant/route-helpers";
import { requireSession } from "@/lib/route-auth";

export const dynamic = "force-dynamic";

const text = (v: unknown, max: number) => (typeof v === "string" && v.length > 0 && v.length <= max ? v : null);

export async function POST(req: Request) {
  const denied = await requireSession(req);
  if (denied) return denied;
  if (!verifyAssistantMcpBearer(req.headers.get("authorization"))) return fail("assistant_only", "Only this box's assistant asks for this.", 403);
  const read = await readJsonBody(req);
  if (!read.ok) return read.response;
  const body = (read.body && typeof read.body === "object" ? read.body : {}) as { sessionKey?: unknown; turn?: unknown; asked?: unknown };
  const sessionKey = text(body.sessionKey, 200);
  const turn = text(body.turn, 200);
  if (!sessionKey || !turn) return fail("invalid", "Name the chat's session key and the turn.", 400);
  if (body.asked !== undefined) {
    if (typeof body.asked !== "boolean") return fail("invalid", "asked must be true or false.", 400);
    return json({ noted: noteQuestionTurn({ sessionKey, turn, asked: body.asked }) });
  }
  return json({ context: await personQuestion({ sessionKey, turn, followUp: true, signal: req.signal }) });
}
