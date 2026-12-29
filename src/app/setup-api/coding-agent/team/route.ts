import { randomBytes } from "crypto";
import { NextResponse } from "next/server";
import { CLOUD_AI_LOCKED_CODE, isCloudAiLockedError } from "@/lib/ai-cloud-lock";
import { CodingAgentError, getMachinesEnabled, httpStatusForCodingError, MAX_WAIT_MS, OwnerStoppedTeamError } from "@/lib/coding-agent";
import { effortRefusal, isOfferedEffort } from "@/lib/coding-effort";
import { MACHINES_OFF_KIND, MACHINES_OFF_REFUSAL, namedMachines, parseMachinesOverride } from "@/lib/coding-machines-placement";
import { listMachines } from "@/lib/coding-machines";
import { slimTeam, teamCard } from "@/lib/coding-agent-slim";
import { failCodingStart } from "@/lib/coding-run-starts";
import { findChatOrigin } from "@/lib/coding-agent-notify";
import { chatOriginKey, withoutChatOrigin } from "@/lib/chat-tabs";
import { pushPendingAction } from "@/lib/pending-actions";
import { assistantAskedAboutTeam, getTeam, listTeams, startTeam, waitForTeam } from "@/lib/coding-team";
import { givenWorkName } from "@/lib/coding-work-name";
import { hasOwnerSession, hasPersonSession } from "@/lib/owner-session";
import { isMcpRunBearer, verifyAssistantMcpBearer } from "@/lib/mcp-token";
import { requireSession } from "@/lib/route-auth";

export const dynamic = "force-dynamic";

/**
 * A coding TEAM — the multi-agent shape of the coding agent
 * (src/lib/coding-team.ts): a planner, workers, a reviewer, a blackboard.
 *
 * GET  ?id=<team-id>            → { team } — the board: tasks, audit log, alerts,
 *                                 the planner's `shape`, and `metrics` (runs per
 *                                 role, tasks planned/added/retired/accepted first
 *                                 try/rejected, tokens — in total, by role, by
 *                                 provider and by kind (input, output, cache
 *                                 written, cache read) — wall time, team messages
 *                                 sent/to the lead/to a sibling/undelivered) as of now
 * GET ?id=<team-id>&wait=<seconds> → the same, held open until the team settles
 *                                 or `wait` elapses (capped at MAX_WAIT_MS), the
 *                                 way the runs route does; the box tells the
 *                                 owner (and, on OpenClaw, the assistant's chat)
 *                                 when a team settles, so nothing need poll this
 * GET                           → { teams } — the recent boards, newest first
 * GET ?helped=1                 → every board the assistant helped, however old
 * GET ?slim=1                   → the same with every SETTLED board's log
 *                                 emptied and its tasks' briefs cut short,
 *                                 results and review notes dropped, `slim:
 *                                 true` on it — the app's live poll, merged
 *                                 over the boards it holds
 *                                 (src/lib/coding-agent-slim.ts); a team at
 *                                 work or queued is always whole. Every slim
 *                                 board carries `card` (`teamCard`): phase,
 *                                 tasks done/total, the task titles, the pull
 *                                 request number, the result's first sentence
 *                                 and the agents — the chat's team card
 * POST { goal, projectId | directory, effort? } → 202 { started: true, team }, or —
 *                                 while another team works — 202 { started:
 *                                 false, queued: true, team } with the board in
 *                                 status `queued` and its `queuePosition`.
 *                                 `effort` (one of OFFERED_EFFORT_LEVELS, else
 *                                 400 `invalid` with `code: "effort"`) is kept
 *                                 on the board and handed to every member run
 *                                 in place of the owner's setting — the role
 *                                 caps and the read-only clamp still apply.
 *                                 The bearer's start on the work of a team of
 *                                 its own that the owner stopped is 409 `code:
 *                                 "owner_stopped"` (coding-team.ts
 *                                 ownerStopRefusal) unless it sends
 *                                 `userAskedAgain: true`: the user asked again
 *                                 `machines` (optional) is where the team's
 *                                 workers and reviewers run, over the owner's
 *                                 placement: `local`, `auto` or a machine's
 *                                 name for both, or `worker=<…>,reviewer=<…>`
 *                                 (src/lib/coding-machines-placement.ts); a
 *                                 value that is none, or a name this box has
 *                                 no machine of, is 400 `invalid` with `code:
 *                                 "machines"`; any value while the owner's
 *                                 Remote machines switch is off is 409
 *                                 `machines_off`; any value on a coding
 *                                 run's own bearer, or from a signed-in user
 *                                 who is not the owner, is 403 `owner_only`,
 *                                 and the team they start goes by the owner's
 *                                 placement alone
 *
 * Session-gated like the runs. POST is admitted to the owner's cookie AND
 * the MCP bearer — the assistant is the party that usually delegates a goal —
 * but the owner's switch (`coding-agent/enable`, owner-only) gates it the way
 * it gates every run, and a team asked for while another works is QUEUED and
 * started by the box in its turn (coding-team.ts startNextQueuedTeam). `source`
 * records who asked, the way a run does, and is what the reads and the stop
 * gate on: the bearer reaches only the teams it started (403 `owner_only`
 * otherwise, and an owner's teams are left out of its listing), the owner
 * reaches every team.
 */
export async function GET(request: Request) {
  const unauthorized = await requireSession(request);
  if (unauthorized) return unauthorized;
  // The owner gate the run routes apply: the MCP bearer sees only the teams
  // it started. An owner's team, its goal and its log are the owner's.
  const owner = await hasPersonSession(request);
  // The assistant itself, never a coding run's own token.
  const assistant = verifyAssistantMcpBearer(request.headers.get("authorization"));
  const url = new URL(request.url);
  const id = url.searchParams.get("id");
  const slim = url.searchParams.get("slim") === "1";
  // The owner's chat a team was asked from is the owner's to read (TASK-3060).
  const view = (await hasOwnerSession(request)) ? <T extends object>(t: T): T => t : withoutChatOrigin;
  if (id) {
    const waitRaw = Number(url.searchParams.get("wait") ?? "0");
    const waitMs = Number.isFinite(waitRaw) ? Math.max(0, Math.min(waitRaw, MAX_WAIT_MS / 1000)) * 1000 : 0;
    const team = waitMs > 0 ? await waitForTeam(id, waitMs) : getTeam(id);
    if (!team) return NextResponse.json({ error: "There is no coding team with that id.", kind: "not_found" }, { status: 404 });
    // …unless the assistant was asked to help it (TASK-4088).
    const asked = assistant && assistantAskedAboutTeam(team);
    if (!owner && !asked && team.source === "owner") {
      return NextResponse.json({ error: "That team was started by the owner; only the owner can read it.", kind: "owner_only" }, { status: 403 });
    }
    return NextResponse.json({ team: view(team) });
  }
  const teams = (url.searchParams.get("helped") === "1" ? listTeams(undefined, true) : listTeams()).filter((t) => owner || t.source === "agent");
  // `card` rides on every slim board — a team at work included — so the
  // chat's team card and the app's Now section read the counts, the task
  // titles, the pull request number and the result's first sentence without
  // the board (src/lib/coding-agent-slim.ts `teamCard`). Nested under one
  // key because `tasks` already names the board's own list.
  return NextResponse.json({ teams: slim ? teams.map((t) => view({ ...slimTeam(t), card: teamCard(t) })) : teams.map(view) });
}

export async function POST(request: Request) {
  const unauthorized = await requireSession(request);
  if (unauthorized) return unauthorized;
  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
  }
  if (!body || typeof body !== "object") return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
  if (body.effort !== undefined && body.effort !== null && !isOfferedEffort(body.effort)) {
    return NextResponse.json({ error: effortRefusal(body.effort), kind: "invalid", code: "effort" }, { status: 400 });
  }
  // Which host gets the team's code and credentials, or what EC2 spends, is the
  // owner's or the assistant's to choose (the settings route's rule for
  // rolePlacement): no coding run's own, and no other user's, whatever bearer came with the cookie.
  const person = await hasPersonSession(request);
  const mayPlace = (await hasOwnerSession(request)) || !(person || isMcpRunBearer(request.headers.get("authorization")));
  if (!mayPlace && body.machines !== undefined && body.machines !== null && body.machines !== "") {
    return NextResponse.json({ error: "Where a coding team's workers and reviewers run is the owner's or the assistant's to choose, never a coding run's or another user's. Start the team without `machines`: the owner's placement applies.", kind: "owner_only", code: "machines" }, { status: 403 });
  }
  // Refused here, as the effort is; the store is read only when the value names a machine.
  let machines = parseMachinesOverride(body.machines);
  // Remote machines off (the owner's switch): any placement is refused, before the store is read.
  if ((!machines.ok || machines.value) && !(await getMachinesEnabled())) {
    return NextResponse.json({ error: MACHINES_OFF_REFUSAL, kind: MACHINES_OFF_KIND, code: MACHINES_OFF_KIND }, { status: 409 });
  }
  if (machines.ok && namedMachines(machines.value).length > 0) {
    // A list that cannot be read is said as that, never as a name that is not one.
    const known = await listMachines().catch(() => null);
    if (!known) return NextResponse.json({ error: "This ClawBox could not read its list of machines; try again.", kind: "store_unreadable", code: "machines" }, { status: 503 });
    machines = parseMachinesOverride(body.machines, known.map((m) => m.name));
  }
  if (!machines.ok) return NextResponse.json({ error: machines.error, kind: "invalid", code: "machines" }, { status: 400 });
  const goal = typeof body.goal === "string" ? body.goal : "";
  const projectId = typeof body.projectId === "string" ? body.projectId : null;
  const directory = typeof body.directory === "string" ? body.directory : null;
  const source = person ? "owner" : "agent";
  // Which of the owner's chats the assistant is answering while it asks — as
  // the run route does, asked now while that turn runs: only that chat draws
  // the team's card (TASK-3059). Never for the owner's own click.
  const chatOrigin = source === "agent" ? await findChatOrigin() : null;
  // Only when the box is sure which chat it was (the run route's rule).
  const originSessionKey = chatOrigin?.sole ? chatOriginKey(chatOrigin.key) : null;
  try {
    const team = await startTeam({
      goal,
      title: body.title,
      subtitle: body.subtitle,
      projectId,
      directory,
      source,
      ...(originSessionKey ? { originSessionKey } : {}),
      ...(body.effort !== undefined && body.effort !== null ? { effort: body.effort } : {}),
      ...(machines.value ? { machines: body.machines } : {}),
      ...(mayPlace ? {} : { ownerPlacement: true }),
      ...(body.userAskedAgain === true ? { userAskedAgain: true } : {}),
      // The run route's `inputs`, passed through unvalidated for its reason:
      // each run of the team judges and copies every path on its own.
      ...(body.inputs !== undefined && body.inputs !== null ? { inputs: body.inputs } : {}),
    });
    const queued = team.status === "queued";
    // The step this team is delegated, for its finish to tick (TASK-3662; see the run route).
    if (originSessionKey) {
      void import("@/lib/coding-run-progress-card")
        .then(({ noteDelegatedStep }) => noteDelegatedStep({ ids: [team.id], originSessionKey, startedAt: Date.now() }))
        .catch(() => { /* only the team-id link is left at the finish */ });
    }
    // Every open desktop hears that a team began (the run route does the
    // same): the chat's team card is there within one poll, whoever asked.
    void pushPendingAction(
      { type: "coding_team", phase: queued ? "queued" : "started", teamId: team.id, projectId: team.projectId, goal: team.goal.split(/\r?\n/)[0].slice(0, 160) },
      `coding-team:${team.id}`,
    ).catch((err: unknown) => {
      console.error("[coding-agent/team] desktop notice failed:", err instanceof Error ? err.message : err);
    });
    return NextResponse.json({ started: !queued, queued, team }, { status: 202 });
  } catch (err) {
    // The assistant starting again a team the owner stopped: nothing failed,
    // so no failed-start card — the owner's stopped team is the card.
    if (err instanceof OwnerStoppedTeamError) {
      return NextResponse.json({ error: err.message, kind: err.kind, code: err.code }, { status: httpStatusForCodingError(err.kind) });
    }
    // No board was written, so no card would ever appear: the runs list's
    // `starting` carries the refusal for a while (src/lib/coding-run-starts.ts),
    // and the desktops re-read at once, so the chat shows WHY no team began.
    const startId = `start-${randomBytes(4).toString("hex")}`;
    failCodingStart(startId, err instanceof Error ? err.message : "Could not start the team", { kind: "team", task: goal, ...givenWorkName(body), projectId, directory, source, originSessionKey });
    void pushPendingAction({ type: "coding_team", phase: "failed", teamId: startId }, `coding-team-failed:${startId}`).catch((noticeErr: unknown) => {
      console.error("[coding-agent/team] desktop notice failed:", noticeErr instanceof Error ? noticeErr.message : noticeErr);
    });
    if (err instanceof CodingAgentError) {
      // The local-only AI lock's refusal (TASK-2501) keeps its code.
      const code = isCloudAiLockedError(err) ? { code: CLOUD_AI_LOCKED_CODE } : {};
      return NextResponse.json({ error: err.message, kind: err.kind, ...code }, { status: httpStatusForCodingError(err.kind) });
    }
    return NextResponse.json({ error: err instanceof Error ? err.message : "Could not start the team" }, { status: 500 });
  }
}
