import { NextResponse } from "next/server";
import { askOwner, assistantAskedAtCap, CodingAgentError, getRun, helpCappedRun, httpStatusForCodingError, resumeRun } from "@/lib/coding-agent";
import { runLifecycleRoute } from "@/lib/coding-agent-route";
import { RunMessageError } from "@/lib/coding-run-messages";
import { helpTeam, ownerStopRefusal, releaseOwnerStopHold } from "@/lib/coding-team";
import { verifyAssistantMcpBearer } from "@/lib/mcp-token";
import { hasPersonSession } from "@/lib/owner-session";
import { requireSession } from "@/lib/route-auth";

export const dynamic = "force-dynamic";

/** What the assistant says as it helps: the words for the run, or — with `askOwner` — the question for the owner. */
function helpOf(body: unknown): { message: string; ask: boolean } {
  const b = (body ?? {}) as { message?: unknown; askOwner?: unknown };
  return { message: typeof b.message === "string" ? b.message.trim() : "", ask: b.askOwner === true };
}

const resumeOneRun = runLifecycleRoute({
  verb: "resume",
  // The owner's run the assistant was asked to help: at its cap, or (to hand it over) over a question.
  assistantMay: (run) => assistantAskedAtCap(run) || !!run.asks?.length,
  act: async (id, body, request) => {
    const run = (await hasPersonSession(request)) ? null : getRun(id);
    const { message, ask } = helpOf(body);
    // Helping is the assistant's alone: never a coding run's own token, its own run included.
    if (run && (ask || message || assistantAskedAtCap(run)) && !verifyAssistantMcpBearer(request.headers.get("authorization"))) {
      return NextResponse.json({ error: "Only the assistant helps a run this way; the owner answers in the inbox.", kind: "owner_only" }, { status: 403 });
    }
    if (run && ask) return NextResponse.json({ run: askOwner(id, message), handedOver: true });
    // A question alone lets the assistant answer or hand over an owner's run, never resume it.
    if (run?.source === "owner" && !assistantAskedAtCap(run)) {
      return NextResponse.json({ error: "That run was started by the owner; only they can resume it.", kind: "owner_only" }, { status: 403 });
    }
    const work = run ? { directory: run.directory, text: run.task, runId: id } : null;
    const askedAgain = (body as { userAskedAgain?: unknown } | undefined)?.userAskedAgain === true;
    if (work && !askedAgain) {
      const held = ownerStopRefusal(work);
      if (held) return NextResponse.json({ error: held.message, kind: held.kind, code: held.code }, { status: httpStatusForCodingError(held.kind) });
    }
    if (run?.fixRounds?.stop?.ownerLeft && !askedAgain) {
      return NextResponse.json({ error: `The owner kept run ${id} for themselves. Go on with it only when the user asks for that in a new message.`, kind: "busy", code: "owner_stopped" }, { status: 409 });
    }
    let resumed;
    try {
      // The run's history names who resumed it: the assistant's bearer is not the owner.
      resumed = await (!run ? resumeRun(id) : message || assistantAskedAtCap(run) ? helpCappedRun(id, message) : resumeRun(id, { answerer: "the assistant" }));
    } catch (err) {
      if (err instanceof RunMessageError) return NextResponse.json({ error: err.message, code: err.code }, { status: 400 });
      throw err;
    }
    if (work && askedAgain) releaseOwnerStopHold(work);
    return NextResponse.json({ run: resumed }, { status: 202 });
  },
});

/**
 * POST { runId, message?, askOwner? } → resume a PAUSED run in place (same record, same session).
 * 202: the work carries on in the background, like a start. The ownership
 * gate mirrors /pause: only the owner resumes the owner's runs — but for one
 * the assistant was asked to help at its fix-round cap (coding-agent-route.ts).
 * The bearer's
 * resume of a run on the work of a team of its own that the owner stopped —
 * one of that team's workers, or a run in its folder — is 409 `code:
 * "owner_stopped"` unless the body says `userAskedAgain: true`, as a start is
 * (coding-team.ts ownerStopRefusal). So is one of a run at its cap that the
 * owner kept ("Leave it to me", or Stop).
 *
 * The bearer's `message` goes to the run as it resumes; at the cap it is the
 * help round's guidance, and the run gets fresh fix rounds (helpCappedRun).
 * `askOwner: true` resumes nothing: it puts the point, `message` being the
 * question, before the owner as their card (200, `handedOver`).
 *
 * POST { teamId, message?, askOwner? } → { team } — the same help for a coding
 * team its cap stopped (coding-team.ts helpTeam). The assistant's bearer alone:
 * the owner answers their card.
 */
export async function POST(request: Request): Promise<NextResponse> {
  const body = (await request.clone().json().catch(() => null)) as { teamId?: unknown } | null;
  if (typeof body?.teamId !== "string") return resumeOneRun(request);
  const unauthorized = await requireSession(request);
  if (unauthorized) return unauthorized;
  if (!verifyAssistantMcpBearer(request.headers.get("authorization"))) {
    return NextResponse.json({ error: "Only the assistant helps a team this way; the owner answers in the inbox.", kind: "owner_only" }, { status: 403 });
  }
  try {
    const { message, ask } = helpOf(body);
    const team = await helpTeam(body.teamId.trim(), message, ask);
    return NextResponse.json({ team, ...(ask ? { handedOver: true } : {}) }, { status: ask ? 200 : 202 });
  } catch (err) {
    if (err instanceof CodingAgentError) return NextResponse.json({ error: err.message, kind: err.kind }, { status: httpStatusForCodingError(err.kind) });
    return NextResponse.json({ error: err instanceof Error ? err.message : "Could not help the coding team" }, { status: 500 });
  }
}
