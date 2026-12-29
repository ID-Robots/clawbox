import { NextResponse } from "next/server";
import { AcceptanceChoiceError, acceptRun, getRun, httpStatusForCodingError, setRunAcceptance } from "@/lib/coding-agent";
import { runLifecycleRoute } from "@/lib/coding-agent-route";
import { listBoards } from "@/lib/coding-team-board";
import { verifyAssistantMcpBearer } from "@/lib/mcp-token";
import { hasPersonSession } from "@/lib/owner-session";
import { isSameOriginRequest } from "@/lib/same-origin";

export const dynamic = "force-dynamic";

/**
 * POST { runId, checks } → set the checks that define done for a run
 * (src/lib/coding-acceptance.ts): 1 to 5 `{ text, evidence: "test" |
 * "command" | "screenshot" | "file" }`, replacing the list it holds — the
 * builder's draft, or one given before.
 *
 * Only while the run is a draft, queued, or running and its checker has not
 * yet looked at the list; the list then becomes the run's GIVEN one, checked
 * whatever the run's size. An unattended run nobody edits keeps its builder's
 * draft. Refusals carry a stable `code`: the list's own (`bad_list`,
 * `too_few`, `too_many`, `bad_check`, `bad_text`, `bad_evidence`, 400), and the
 * run's — `off` (the owner's acceptance switch was off when the run was made)
 * and `not_editable` (finished, or already being checked), 409 — and
 * `owner_list`, 403 `owner_only`, to the assistant replacing a list the
 * owner set: weakening the check on its own work is the owner's alone.
 *
 * POST { runId, accept: true, reason? } → take a run that GAVE UP on its checks
 * as it is (`acceptRun`): completed, marked with who and why, its failed checks
 * kept, nothing started or merged. The owner on any run; the assistant's own
 * bearer on a single run it started, with a reason — never on a team's, the one
 * run a team's plan became included — and never a coding run's own token (403
 * `owner_only`). 409 `not_settled` while the run is at work, waiting or being
 * checked, 409 `not_acceptable` when no failed checks ended it, 409
 * `owner_stopped` to the assistant for one the owner kept at its cap, unless
 * `userAskedAgain: true` as on /resume, 400 `reason_required`.
 *
 * The session check, the `id` alias, the 404 and the owner gate are the
 * factory's (coding-agent-route.ts): agent-callable, with a run the OWNER
 * started answering 403 to the MCP bearer. Same-origin on top, for the
 * message route's reason: these are WORDS a checker agent with a shell will
 * act on, and a cross-site form carries the owner's cookie without a
 * preflight. The box itself never executes a check's text.
 */
export const POST = runLifecycleRoute({
  verb: "change the acceptance checks of",
  act: async (id, body, request) => {
    if (!isSameOriginRequest(request)) {
      return NextResponse.json(
        { error: "Acceptance checks can only be changed from this ClawBox's own pages.", code: "cross_origin" },
        { status: 403 },
      );
    }
    const { checks, accept, reason, userAskedAgain } = (body ?? {}) as { checks?: unknown; accept?: unknown; reason?: unknown; userAskedAgain?: unknown };
    const source = (await hasPersonSession(request)) ? "owner" : "agent";
    if (accept === true && source === "agent"
      && (!verifyAssistantMcpBearer(request.headers.get("authorization")) || getRun(id)?.team || getRun(id)?.teamPlan || listBoards().some((b) => b.runs.some((r) => r.id === id)))) {
      return NextResponse.json({ error: "Only the owner can accept this run as it is; the assistant accepts a single run it started itself.", kind: "owner_only", code: "owner_only" }, { status: 403 });
    }
    if (accept === true && source === "agent" && userAskedAgain !== true && getRun(id)?.fixRounds?.stop?.ownerLeft) {
      return NextResponse.json({ error: `The owner kept run ${id} for themselves. Accept it only when the user asks for that in a new message.`, kind: "busy", code: "owner_stopped" }, { status: 409 });
    }
    try {
      const run = accept === true ? acceptRun(id, source === "owner" ? "owner" : "assistant", reason) : setRunAcceptance(id, checks, source);
      return NextResponse.json({ ok: true, run });
    } catch (err) {
      if (err instanceof AcceptanceChoiceError) {
        // The owner's own list, refused to the assistant like the factory's owner gate.
        if (err.code === "owner_list") return NextResponse.json({ error: err.message, kind: "owner_only", code: err.code }, { status: 403 });
        return NextResponse.json({ error: err.message, kind: err.kind, code: err.code }, { status: httpStatusForCodingError(err.kind) });
      }
      throw err;
    }
  },
});
