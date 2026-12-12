import { NextResponse } from "next/server";
import { AcceptanceChoiceError, httpStatusForCodingError, setRunAcceptance } from "@/lib/coding-agent";
import { runLifecycleRoute } from "@/lib/coding-agent-route";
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
 * and `not_editable` (finished, or already being checked), 409.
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
    const checks = (body as { checks?: unknown } | null)?.checks;
    const source = (await hasPersonSession(request)) ? "owner" : "agent";
    try {
      const run = setRunAcceptance(id, checks, source);
      return NextResponse.json({ ok: true, run });
    } catch (err) {
      if (err instanceof AcceptanceChoiceError) {
        return NextResponse.json({ error: err.message, kind: err.kind, code: err.code }, { status: httpStatusForCodingError(err.kind) });
      }
      throw err;
    }
  },
});
