import { acknowledgeCloudBudgetNotice, pendingCloudBudgetNotice } from "@/lib/coding-machines-budget";
import { machineAnswer, machineBody, machineFailure, machineRefusal } from "@/lib/coding-machines-route";
import { personSession } from "@/lib/owner-session";
import { isSameOriginRequest } from "@/lib/same-origin";

export const dynamic = "force-dynamic";

/**
 * The cloud budget notice that no Telegram message and no desktop has shown
 * yet (TASK-3655, src/lib/coding-machines-budget.ts) — what the owner's
 * desktop asks for when it is open, shows as a toast and then acknowledges.
 *
 * GET  → { notice: { month, level, capEur, message } | null } — the OWNER's session;
 *        anyone else, the box's own agent included, is told there is none.
 * POST { month, level, capEur } → { acknowledged } — the OWNER's session only
 *        (403 `owner_only`): the notice counts as shown only when the owner's
 *        own desktop says so, never the agent or another person. Asked twice,
 *        or for a notice that has since become more urgent or been written
 *        again for another cap, it answers false.
 *
 * Errors are { error, kind }.
 */
export async function GET(request: Request) {
  const who = await personSession(request);
  if (!who?.isOwner) return machineAnswer({ notice: null });
  try {
    return machineAnswer({ notice: await pendingCloudBudgetNotice() });
  } catch (err) {
    return machineFailure(err, "read its cloud budget notice");
  }
}

export async function POST(request: Request) {
  const who = await personSession(request);
  if (!who?.isOwner) {
    return machineRefusal("Only the box owner can acknowledge the coding agent's cloud budget notice.", "owner_only", 403);
  }
  if (!isSameOriginRequest(request)) {
    return machineRefusal("Acknowledging the notice only works from this ClawBox's own pages.", "cross_origin", 403);
  }
  const body = await machineBody(request);
  if (body instanceof Response) return body;
  const { month, level, capEur } = body;
  if (typeof month !== "string" || (level !== "warn" && level !== "capped") || typeof capEur !== "number") {
    return machineRefusal("Name the notice that was shown: { month, level, capEur }.", "invalid", 400);
  }
  try {
    return machineAnswer({ acknowledged: await acknowledgeCloudBudgetNotice(month, level, capEur) });
  } catch (err) {
    return machineFailure(err, "acknowledge its cloud budget notice");
  }
}
