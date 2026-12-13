import { NextResponse } from "next/server";
import { DecisionError, answerDecision, getDecision, listDecisions } from "@/lib/coding-decisions";
import { personSession } from "@/lib/owner-session";
import { requireSession } from "@/lib/route-auth";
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
 * first. The owner's cookie or the MCP bearer: the assistant may read it.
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
  return NextResponse.json({ decisions: listDecisions({ status: raw, limit }) });
}

/**
 * POST { id, choice, text?, via?, userAsked? } → { decision, already }
 *
 * Answer an entry, which resumes the work it held (coding-decision-effects.ts).
 * `already: true` when it was answered before: nothing runs a second time. A
 * failed effect comes back as an OPEN entry with `outcome.ok === false`.
 *
 * WHO. A signed-in person answers as the owner, `via` "desktop" or "app" (the
 * default). The MCP bearer — the assistant — answers only with
 * `userAsked: true`, its word that the owner told it to, and is recorded as
 * the assistant: this is the one route through which the bearer moves a run
 * the owner started, and it does so only on the owner's word (403
 * `owner_only` without it). A cookie write must come from this box's own pages
 * (403 `cross_origin`); the bearer sends no Origin and passes that fence.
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
  const id = typeof body.id === "string" ? body.id.trim() : "";
  if (!id) return NextResponse.json({ error: "A decision id is required.", code: "invalid" }, { status: 400 });

  const person = await personSession(request);
  if (!person && body.userAsked !== true) {
    return NextResponse.json(
      { error: "Only the owner answers a decision. The assistant may answer one only when the owner told it to (userAsked: true).", code: "owner_only" },
      { status: 403 },
    );
  }
  if (!getDecision(id)) {
    return NextResponse.json({ error: "There is no such decision in the inbox.", code: "not_found" }, { status: 404 });
  }
  const who = person
    ? { by: "owner" as const, via: body.via === "desktop" ? "desktop" as const : "app" as const, name: person.username }
    : { by: "assistant" as const, via: "assistant" as const, name: null };
  try {
    const { entry, already } = await answerDecision(id, { choiceId: body.choice, text: body.text }, who);
    return NextResponse.json({ decision: entry, already });
  } catch (err) {
    if (err instanceof DecisionError) {
      return NextResponse.json({ error: err.message, code: err.code }, { status: STATUS_FOR[err.code] });
    }
    return NextResponse.json({ error: err instanceof Error ? err.message : "Could not answer the decision" }, { status: 500 });
  }
}
