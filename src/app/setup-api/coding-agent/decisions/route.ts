import { NextResponse } from "next/server";
import { answerApproval, listApprovals } from "@/lib/approvals-center";
import { closeStaleDecisions, getRun } from "@/lib/coding-agent";
import { DecisionError, answerDecision, getDecision, listDecisions } from "@/lib/coding-decisions";
import type { DecisionEntry } from "@/lib/coding-decision-state";
import { loadBoard } from "@/lib/coding-team-board";
import { verifyAssistantMcpBearer } from "@/lib/mcp-token";
import { personSession } from "@/lib/owner-session";
import { ownerOnlyResponse, requireSession } from "@/lib/route-auth";
import { isSameOriginRequest } from "@/lib/same-origin";

export const dynamic = "force-dynamic";

const STATUS_FOR: Record<DecisionError["code"], number> = {
  not_found: 404,
  not_a_choice: 400,
  text_required: 400,
  invalid_text: 400,
};

/**
 * The decision inbox (src/lib/coding-decisions.ts): everything a Coding Agent
 * run or team waits on a person for.
 *
 * GET ?status=open|closed|all (default open) &limit=N → { decisions }, newest
 * first. The owner's cookie or the MCP bearer: the assistant may read it —
 * the OPEN entries only, whatever it asks for, and never the owner's typed
 * words: those are not the bearer's to read. A signed-in user who is not the
 * owner reads the same, and so does a coding run's own token (mcp-token.ts).
 *
 * &approvals=1 (TASK-3701) adds { approvals, approvalsFailed }: what the
 * other agents wait on (src/lib/approvals-center.ts), newest first, and the
 * sources that could not be read. For the OWNER's cookie only — those rows
 * carry commands and mail; the bearer and anyone else get no such key.
 */
export async function GET(request: Request) {
  const unauthorized = await requireSession(request);
  if (unauthorized) return unauthorized;
  const params = new URL(request.url).searchParams;
  const raw = params.get("status") ?? "open";
  if (raw !== "open" && raw !== "closed" && raw !== "all") {
    return NextResponse.json({ error: "status must be open, closed or all.", code: "invalid" }, { status: 400 });
  }
  const limitRaw = params.get("limit");
  const limit = limitRaw !== null && /^\d{1,4}$/.test(limitRaw) ? Number(limitRaw) : undefined;
  // Closed entries — the owner's answers — are the owner's to read; a signed-in
  // user who is not the owner reads what is open, as the bearer does.
  const person = await personSession(request);
  const owner = person?.isOwner === true;
  // What nobody can act on any more is closed first — from the box's own records, no network.
  await closeStaleDecisions();
  const decisions = listDecisions({ status: owner ? raw : "open", limit });
  if (person && person.isOwner && params.get("approvals") === "1") {
    const { approvals, failed } = await listApprovals(person);
    return NextResponse.json({ decisions, approvals, approvalsFailed: failed, canAnswer: owner });
  }
  // Who may answer is the server's word: only the owner's own session does (POST).
  return NextResponse.json({ decisions: owner ? decisions : decisions.map(withoutTypedText), canAnswer: owner });
}

/**
 * An entry as anyone but the owner gets it: the owner's typed words taken out
 * of its answer — on a closed entry, and on one re-opened after its effect
 * failed, which keeps the attempted answer.
 */
function withoutTypedText(entry: DecisionEntry): DecisionEntry {
  return entry.answer?.text ? { ...entry, answer: { ...entry.answer, text: null } } : entry;
}

/** What the bearer may answer on any entry: these move nothing the owner started. */
const BEARER_CHOICES: ReadonlySet<unknown> = new Set(["reply", "leave"]);

/**
 * Whether the work an entry holds is the AGENT's — its team, else its run,
 * started by the assistant (`source: "agent"`), the rule coding_agent_resume
 * keeps ("only for a run you started"). Unknown work is not.
 */
function agentStarted(entry: DecisionEntry): boolean {
  if (entry.teamId) return loadBoard(entry.teamId)?.source === "agent";
  if (entry.runId) return getRun(entry.runId)?.source === "agent";
  return false;
}

/**
 * POST { id, choice, text?, via?, userAsked? } → { decision, already }
 *
 * Answer an entry, which resumes the work it held (coding-decision-effects.ts).
 * `already: true` when it was answered before: nothing runs a second time. A
 * failed effect comes back as an OPEN entry with `outcome.ok === false`.
 *
 * WHO. The signed-in OWNER answers, `via` "desktop" or "app" (the default); a
 * signed-in user who is not the owner is 403 `owner_only`. The MCP bearer —
 * the assistant — answers only with `userAsked: true`, its word that the owner
 * told it to, and is recorded as the assistant. A coding run holds a token of
 * its own (mcp-token.ts) and answers nothing here, with that word or without
 * it (403 `owner_only`): a bearer is let in only when it IS the assistant's. That word is not consent, so on work the OWNER
 * started the bearer may only `reply` or `leave`: a merge, a resume, a reopen or a fix round
 * there is the owner's own — the app, the desktop card or their Telegram tap
 * (403 `owner_only`). A cookie write must come from this box's own pages (403
 * `cross_origin`); the bearer sends no Origin and passes that fence.
 *
 * POST { source, id, choice } → { answered: true, already } (TASK-3701)
 *
 * A body with a `source` answers another agent's approval instead — an exec
 * or an e-mail (src/lib/approvals-center.ts): `source` one of ApprovalSource,
 * `id` the source's own, `choice` approve or reject. `already: true` when it
 * was no longer pending there. ONLY the owner's signed-in session: the MCP
 * bearer is 403 `owner_only` whatever it says (`userAsked` included — the
 * assistant and every coding run hold that one bearer), and so is a signed-in
 * user who is not the owner. A refusal of the source comes back with its own
 * status and code.
 */
export async function POST(request: Request) {
  const unauthorized = await requireSession(request);
  if (unauthorized) return unauthorized;
  if (!isSameOriginRequest(request)) {
    return NextResponse.json({ error: "A decision can only be answered from this ClawBox's own pages.", code: "cross_origin" }, { status: 403 });
  }
  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "Invalid JSON", code: "invalid" }, { status: 400 });
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return NextResponse.json({ error: "Invalid request body", code: "invalid" }, { status: 400 });
  }
  if (body.source !== undefined) return answerOtherApproval(request, body);
  const id = typeof body.id === "string" ? body.id.trim() : "";
  if (!id) return NextResponse.json({ error: "A decision id is required.", code: "invalid" }, { status: 400 });

  const person = await personSession(request);
  if (person && !person.isOwner) return ownerOnlyResponse();
  // Allow-listed: without the owner's session only the ASSISTANT's bearer goes
  // on. A coding run's token is refused even if its file is rotated between
  // the session check and this one.
  if (!person && !verifyAssistantMcpBearer(request.headers.get("authorization"))) {
    return NextResponse.json(
      { error: "Only the owner answers a decision, or the assistant when the owner told it to: a coding run cannot answer one.", code: "owner_only" },
      { status: 403 },
    );
  }
  if (!person && body.userAsked !== true) {
    return NextResponse.json(
      { error: "Only the owner answers a decision. The assistant may answer one only when the owner told it to (userAsked: true).", code: "owner_only" },
      { status: 403 },
    );
  }
  const entry = getDecision(id);
  if (!entry) {
    return NextResponse.json({ error: "There is no such decision in the inbox.", code: "not_found" }, { status: 404 });
  }
  // "Merge it anyway" waives the automatic review pass: an exception only the
  // owner makes, whoever started the work. So is a clean loop's "Merge now":
  // it is asked only because the owner's merge switch is off, which kept that
  // merge for the owner.
  if (!person && entry.status === "open" && (entry.reason === "reviewUnvouched" || entry.reason === "reviewClean") && body.choice === "mergeNow") {
    return NextResponse.json(
      {
        error: entry.reason === "reviewClean"
          ? "With merging by itself switched off, merging this pull request is the owner's call alone: in the Coding Agent app's inbox, on the desktop card or with their Telegram button."
          : "Merging a pull request whose automatic review did not finish cleanly is the owner's call alone: in the Coding Agent app's inbox, on the desktop card or with their Telegram button.",
        code: "owner_only",
      },
      { status: 403 },
    );
  }
  if (!person && entry.status === "open" && !BEARER_CHOICES.has(body.choice) && !agentStarted(entry)) {
    return NextResponse.json(
      { error: "This decision holds work the owner started, so only the owner makes that choice: in the Coding Agent app's inbox, on the desktop card or with their Telegram button. The assistant may only send a reply or leave it.", code: "owner_only" },
      { status: 403 },
    );
  }
  const who = person
    ? { by: "owner" as const, via: body.via === "desktop" ? "desktop" as const : "app" as const, name: person.username }
    : { by: "assistant" as const, via: "assistant" as const, name: null };
  try {
    const { entry: answered, already } = await answerDecision(id, { choiceId: body.choice, text: body.text }, who);
    // The bearer never gets the owner's typed words back — not on an entry the
    // owner already closed, nor on one an earlier failed answer re-opened.
    return NextResponse.json({ decision: person ? answered : withoutTypedText(answered), already });
  } catch (err) {
    if (err instanceof DecisionError) {
      return NextResponse.json({ error: err.message, code: err.code }, { status: STATUS_FOR[err.code] });
    }
    return NextResponse.json({ error: err instanceof Error ? err.message : "Could not answer the decision" }, { status: 500 });
  }
}

/** POST { source, id, choice }: the owner's session alone, then the source's own decide path. */
async function answerOtherApproval(request: Request, body: Record<string, unknown>): Promise<NextResponse> {
  const person = await personSession(request);
  if (!person) {
    return NextResponse.json(
      { error: "Only the owner approves or rejects an agent's action, signed in on this ClawBox. The assistant cannot, even when asked to.", code: "owner_only" },
      { status: 403 },
    );
  }
  if (!person.isOwner) return ownerOnlyResponse();
  const id = typeof body.id === "string" ? body.id.trim() : body.id;
  const result = await answerApproval(body.source, id, body.choice, person, undefined, request.signal);
  if (!result.ok) return NextResponse.json({ error: result.error, code: result.code }, { status: result.status });
  return NextResponse.json({ answered: true, already: result.already });
}
