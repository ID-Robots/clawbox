import { NextResponse } from "next/server";
import { requireSession } from "@/lib/route-auth";
import { CLOUD_AI_LOCKED_CODE, isCloudAiLockedError } from "@/lib/ai-cloud-lock";
import { hasPersonSession } from "@/lib/owner-session";
import { AcceptanceChoiceError, CodingAgentError, ExperienceChoiceError, MAX_TASK_CHARS, ProviderChoiceError, httpStatusForCodingError, newRunId, startOrQueueRun } from "@/lib/coding-agent";
import { effortRefusal, isOfferedEffort } from "@/lib/coding-effort";
import { ownerStopRefusal, ownerStopWorkForRun, releaseOwnerStopHold } from "@/lib/coding-team";
import { pushPendingAction } from "@/lib/pending-actions";
import { findChatOrigin, forgetRunChatOrigin, recordRunChatOrigin } from "@/lib/coding-agent-notify";
import { chatOriginKey } from "@/lib/chat-tabs";
import { standByLocalChatModelSoon } from "@/lib/local-ai-runtime";
import { chatOnLocalModel, dropHandoffFolder, holdForOwner, localModelOnBox, settleLocalHandoff, takeTurnNote } from "@/lib/local-handoff";
import { CODING_PROVIDERS, isCodingProvider } from "@/lib/coding-provider";

export const dynamic = "force-dynamic";

/** The file-system errors a hand-off's folder can meet, the only codes its failure is logged with. */
const HANDOFF_ERROR_CODES = ["EACCES", "EPERM", "ENOENT", "ENOTDIR", "ENOSPC", "EDQUOT", "EROFS", "EIO"];

/**
 * POST { task, projectId? | directory?, resumeRunId?, provider?, model?,
 * effort?, deliverable?, acceptance?, inputs?, experience?, fixCi? } → start a
 * coding run.
 *
 * `acceptance` is the list of checks that define done for this run — 1 to 5
 * `{ text, evidence: "test" | "command" | "screenshot" | "file" }`
 * (src/lib/coding-acceptance.ts) — from the owner or the assistant. Without
 * it the run's builder drafts one first. A malformed list is 400 `invalid`
 * with its `code`; with the owner's acceptance switch off it is ignored, as
 * everything about the feature is then. The box never executes a check's
 * text: only the checker agent reads it.
 *
 * `effort` is the per-request override of the owner's effort setting
 * (Settings → Coding Agent): one of OFFERED_EFFORT_LEVELS (`low`, `medium`,
 * `high`, `xhigh`, `max`, `ultracode`), validated HERE — 400 `invalid` with `code: "effort"`
 * naming the levels — and again in `startRun`, where it stands in for the
 * owner's setting and nothing more: a reading role's cap and the read-only
 * clamp still apply after it. The Create card's Ultracode toggle asks the
 * assistant to pass it (`coding_agent_run`'s `effort`).
 *
 * `fixCi: true` with `resumeRunId` is a "Fix CI" continuation: the run named
 * had its pull request fail its checks (the record's `ci`), and the box
 * appends what failed — the checks, the failing tests, the files, the tail of
 * the failed jobs' logs — to `task`. Refused (400 `invalid`) without such a
 * failure on record, for a failure a Fix CI was already started from, and past
 * the chain's MAX_CI_FIX_ATTEMPTS.
 *
 * `experience` is what the training cluster's dispatcher selected from its
 * experience store for this task — exactly the JSON its
 * `scripts/query-store.mjs` prints, `{ rules: [{ id, rule, applies, evidence?,
 * score? }], skill? }`. The box renders it into the run's system prompt as a
 * delimited block (src/lib/coding-experience.ts) and records which rules
 * reached it on the run as `experience: { ruleIds, skill, chars }`. A
 * malformed one is 400 `invalid` with a `code`; absent or null, the run starts
 * exactly as it did before the field existed. A resume without one carries
 * the block of the run it resumes.
 *
 * `inputs` names files this run is to be given — the pictures the assistant
 * generated for the task, an attachment that arrived in chat. The device copies
 * them into a folder the run may read (src/lib/coding-run-inputs.ts), because
 * the assistant's own media tree sits inside a credential store denied to every
 * run. A path the box will not copy costs that asset and nothing else: the
 * answer's run record carries what landed and what did not.
 *
 * `provider` and `model` are the per-run override of the owner's default
 * account (Settings → Coding Agent). They are validated together, by the one
 * resolver the MCP tool also uses (src/lib/coding-provider.ts), so a model the
 * box would refuse is refused in the same words wherever it arrives — 400,
 * naming what may be used instead. A run against a provider with no credential
 * is 409 `not_ready`, the same answer a missing harness gives, because both
 * are a sentence for the owner rather than something to retry.
 *
 * Answers 202 immediately with the run record; the work continues in the
 * background and is polled through GET /setup-api/coding-agent/runs. When the
 * box is already running every run the owner allows, the run is QUEUED rather
 * than refused (`startOrQueueRun`): 202 `{ started: false, queued: true, run }`,
 * the record in status `queued` with its `queued.position`, started by the box
 * itself in order as runs end — across a restart too. The MCP
 * client's default timeout is 8 s and OpenClaw reaps the MCP process after
 * ten idle minutes, so holding this request open for the run was never an
 * option.
 *
 * Agent-callable (bearer or cookie), but re-checked in-handler: starting a
 * process that edits files is a state change, and TASK-443's rule is that
 * every such route carries its own gate. The owner's consent is the switch
 * this route enforces — when it is off the answer is 409 (see
 * httpStatusForCodingError for the mapping, and why 409).
 */
export async function POST(request: Request) {
  const unauthorized = await requireSession(request);
  if (unauthorized) return unauthorized;

  let body: {
    task?: unknown; title?: unknown; subtitle?: unknown; projectId?: unknown; directory?: unknown; resumeRunId?: unknown;
    provider?: unknown; model?: unknown; effort?: unknown; deliverable?: unknown; acceptance?: unknown;
    inputs?: unknown; experience?: unknown; fixCi?: unknown; userAskedAgain?: unknown; baseBranch?: unknown; turnNote?: unknown;
  };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }
  if (typeof body !== "object" || body === null) {
    return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
  }
  const task = typeof body.task === "string" ? body.task : "";
  if (!task.trim()) {
    return NextResponse.json({ error: "A task is required.", kind: "invalid" }, { status: 400 });
  }
  if (task.length > MAX_TASK_CHARS) {
    return NextResponse.json(
      { error: `The task is too long: at most ${MAX_TASK_CHARS} characters.`, kind: "invalid" },
      { status: 413 },
    );
  }
  // A level this box does not offer is refused before anything is read or
  // held, with a `code` so the MCP tool advises on the right argument.
  if (body.effort !== undefined && body.effort !== null && !isOfferedEffort(body.effort)) {
    return NextResponse.json({ error: effortRefusal(body.effort), kind: "invalid", code: "effort" }, { status: 400 });
  }

  // Who is asking decides how the run is labelled, nothing more: an owner
  // clicking in Settings holds a cookie, the agent holds the bearer.
  const source = (await hasPersonSession(request)) ? "owner" : "agent";
  // The folder a hand-off made for this run: removed again when the run is refused (TASK-3614).
  let handoffFolder: string | null = null;
  // Which model made the call (TASK-3660 P2): its runtime's note for this call, taken once, by the id the
  // runtime set in the call (`turnNote`). One that cannot be trusted ("untrusted") decides nothing, and the
  // owner's guard below runs whatever the chat model is.
  const turnNote = source === "agent" ? await takeTurnNote(task, body.turnNote) : null;
  const noted = turnNote === "untrusted" ? null : turnNote;
  const localTurn = source === "agent" && (noted ? noted.local : await chatOnLocalModel());

  // A hand-off from the on-device chat model (TASK-3583): a fresh folder when
  // it named no folder this box has, and a cloud provider, never its own
  // engine (src/lib/local-handoff.ts). A cloud model's call is untouched. Which
  // model made the call is the turn's own, from its runtime's note (TASK-3660 P2).
  if (localTurn) {
    // Named as startRun reads it: undefined, null and "" name nothing.
    const named = (value: unknown) => value !== undefined && value !== null && value !== "";
    // A provider this box does not have is refused, never swapped for an account the caller did not name.
    if (named(body.provider) && !isCodingProvider(body.provider)) {
      return NextResponse.json(
        { error: `Unknown provider. Use one of: ${CODING_PROVIDERS.join(", ")}.`, kind: "invalid", code: "provider" },
        { status: 400 },
      );
    }
    // A resume continues in its run's folder, on its run's provider; one of a run on the box's own engine is
    // refused. Under the local-only AI lock the request runs as it came (null).
    let handoff: Awaited<ReturnType<typeof settleLocalHandoff>>;
    try {
      handoff = await settleLocalHandoff({ task, projectId: body.projectId, directory: body.directory, provider: body.provider, model: body.model, resumeRunId: body.resumeRunId });
    } catch (err) {
      // Only the error's code, and only one of these literals: its message carries a folder named after the task.
      const code = (err as NodeJS.ErrnoException)?.code;
      console.error("[coding-agent/run] hand-off failed:", HANDOFF_ERROR_CODES.find((known) => known === code) ?? "error");
      return NextResponse.json({ error: err instanceof Error ? err.message : "Could not prepare the hand-off" }, { status: 500 });
    }
    // A named account that is not ready answers as the start's own readiness refusal does (TASK-3614): restore it, do not switch accounts.
    if (handoff && !handoff.ok && handoff.code === "not_ready") return NextResponse.json({ error: handoff.error, kind: "not_ready" }, { status: httpStatusForCodingError("not_ready") });
    if (handoff && !handoff.ok) return NextResponse.json({ error: handoff.error, kind: "invalid", code: handoff.code }, { status: 400 });
    if (handoff) body = { ...body, projectId: handoff.projectId ?? undefined, directory: handoff.directory ?? undefined, provider: handoff.provider, model: handoff.model };
    if (handoff?.madeFolder) handoffFolder = handoff.madeFolder;
  }

  // The assistant's run on the work of a team of its own that the owner
  // stopped waits for the user to ask again (`userAskedAgain`), as a team
  // does — refused before the desktops hear of a start, so no card appears.
  // A start that says the user asked again lifts the hold once it has begun.
  const askedAgain = body.userAskedAgain === true;
  const holdWork = source === "agent"
    ? await ownerStopWorkForRun({
      task,
      projectId: typeof body.projectId === "string" ? body.projectId : null,
      directory: typeof body.directory === "string" ? body.directory : null,
      resumeRunId: typeof body.resumeRunId === "string" ? body.resumeRunId : null,
    })
    : null;
  if (holdWork && !askedAgain) {
    const held = ownerStopRefusal(holdWork);
    if (held) {
      await dropHandoffFolder(handoffFolder);
      return NextResponse.json({ error: held.message, kind: held.kind, code: held.code }, { status: httpStatusForCodingError(held.kind) });
    }
  }

  // GUARD (TASK-3660): this turn's files would go to a cloud model from a folder (or a path the task
  // names) that already holds some. Nothing starts; the owner answers on the desktop card, and only that
  // answer starts it. After the owner's-stop hold: work the owner stopped is refused, never a card.
  // Fails closed: only this call's own note saying a cloud model made it skips it (takeTurnNote), or,
  // for a call that left no note at all, a box where no turn can be on the on-device model.
  if (source === "agent" && noted?.local !== false && (localTurn || turnNote !== null || await localModelOnBox())) {
    let held: Awaited<ReturnType<typeof holdForOwner>>;
    try {
      held = await holdForOwner({
        task, title: body.title, subtitle: body.subtitle, projectId: body.projectId, directory: body.directory, resumeRunId: body.resumeRunId, provider: body.provider, model: body.model,
        effort: body.effort, deliverable: body.deliverable, acceptance: body.acceptance, inputs: body.inputs, experience: body.experience,
        baseBranch: body.baseBranch, fixCi: body.fixCi, userAskedAgain: body.userAskedAgain,
        // The card drops it again on No or when it runs out (round 9).
        madeFolder: handoffFolder ?? undefined,
      });
    } catch (err) {
      // Not asked is not allowed: the run does not start.
      console.error("[coding-agent/run] could not ask the owner:", err instanceof Error ? err.message : err);
      await dropHandoffFolder(handoffFolder);
      return NextResponse.json({ error: "Could not ask the owner about this coding run" }, { status: 500 });
    }
    if (held) {
      // Kept for the card that holds this request, which removes it on No or expiry; refused (another card is up), it holds nothing.
      if (held.busy) await dropHandoffFolder(handoffFolder);
      return NextResponse.json({ error: held.error, kind: "owner_confirm", code: held.code }, { status: 409 });
    }
  }

  // The id the run will carry, named now: the runs list shows this start
  // under it from this moment (startOrQueueRun announces it before its first
  // await), and every open desktop is told at once — before the worktree, the
  // account and the spawn, which used to be all the owner waited through with
  // nothing on screen. The desktop only nudges its poll on it.
  const runId = newRunId();
  notifyDesktop({ type: "coding_run", phase: "starting", runId }, `coding-run-start:${runId}`);

  // Which of the owner's chats the assistant is answering while it asks for
  // this run — asked NOW, while that chat's turn is still running — so the
  // chat hears when the run ends (coding-agent-notify.ts). Never for the
  // owner's own click: the app they clicked in is where they look. Kept under
  // the id before the start, which a run that fails at once can end inside.
  // Several owner chats busy (`sole: false`) and the request names none: which
  // one asked is not known, so no chat is told rather than the one picked by
  // recency — the run stays in the Coding Agent app (TASK-3660).
  const asked = source === "agent" ? await findChatOrigin() : null;
  const chatOrigin = asked?.sole === false ? null : asked;
  if (chatOrigin) recordRunChatOrigin(runId, chatOrigin);

  try {
    const { run, queued } = await startOrQueueRun({
      runId,
      task,
      title: body.title,
      subtitle: body.subtitle,
      projectId: typeof body.projectId === "string" ? body.projectId : null,
      directory: typeof body.directory === "string" ? body.directory : null,
      resumeRunId: typeof body.resumeRunId === "string" ? body.resumeRunId : null,
      // The same chat, kept on the record: only that chat draws the run's
      // card (TASK-3059). The box's answer, never the caller's — and only
      // when it is sure: with several owner chats busy (or none it could
      // see) the run stays in the Coding Agent app alone (TASK-3060).
      originSessionKey: chatOrigin?.sole ? chatOriginKey(chatOrigin.key) : null,
      // Passed through untouched: startRun validates the pair, so this route
      // cannot accept a combination the MCP tool would refuse, or the reverse.
      provider: body.provider,
      model: body.model,
      // Validated above; `startRun` checks it once more and applies it where
      // the owner's effort is read, before the role caps and the read-only clamp.
      ...(body.effort !== undefined && body.effort !== null ? { effort: body.effort } : {}),
      source,
      // Passed through unvalidated ON PURPOSE: `startRun` reads it through the
      // one reader (`readDeliverableInput`), which is also what the draft route
      // uses, and throws `invalid` with the reason — so the two routes cannot
      // disagree about what this box accepts. `source` is what decides whether a
      // `command` deliverable is allowed; it is derived above from the owner's
      // cookie, never from the body.
      deliverable: body.deliverable,
      // The checks that define done. Unvalidated for the reason `deliverable`
      // is: `startRun` reads it through `readAcceptanceInput`, the reader the
      // draft and acceptance routes use too, and refuses with a coded `invalid`.
      // Who wrote it (owner or assistant) comes from `source`, never the body.
      ...(body.acceptance !== undefined && body.acceptance !== null ? { acceptance: body.acceptance } : {}),
      // Absolute paths of files this run is to be GIVEN. Passed through
      // unvalidated for the reason `deliverable` is: `startRun` reads the list
      // through the one reader and judges each path on its own, answering a
      // coded refusal per entry rather than losing the task over one of them.
      // The assistant needs this because it writes its generated media inside
      // its own state directory, which no run may read.
      inputs: body.inputs,
      // Unvalidated for the reason `deliverable` is: `startRun` reads it through
      // `readExperienceInput`, which refuses with a stable code, so nothing a
      // caller sent reaches the run's prompt before that reader has passed it.
      experience: body.experience,
      // Unvalidated for the reason `deliverable` is: `startRun` reads it
      // through `requireBaseBranch` and refuses a malformed or missing branch.
      ...(body.baseBranch !== undefined && body.baseBranch !== null ? { baseBranch: body.baseBranch } : {}),
      // Only ever `true` or absent: what failed is the box's to append, from
      // its own record of the named run — never the caller's.
      ...(body.fixCi === true ? { fixCi: true } : {}),
    });
    if (chatOrigin && run.id !== runId) recordRunChatOrigin(run.id, chatOrigin);
    // The step this run is delegated, as that chat's progress card shows it
    // once the delegating turn has written it: the run's finish ticks it
    // (coding-run-progress-card.ts, TASK-3662). Only for the chat it is sure of.
    if (chatOrigin?.sole) {
      const ids = [run.id, ...(run.resumedFrom ? [run.resumedFrom] : [])];
      const originSessionKey = chatOriginKey(chatOrigin.key);
      void import("@/lib/coding-run-progress-card")
        .then(({ noteDelegatedStep }) => noteDelegatedStep({ ids, originSessionKey, startedAt: Date.now() }))
        .catch(() => { /* only the run-id link is left at the finish */ });
    }
    // Every open desktop hears that a run began — the ROUTE says so, not the
    // MCP tool, so a run started from another device, the owner's own click
    // or the review pass shows up as a chat card within one poll. The
    // desktop only nudges its poll on it; the run record stays the truth.
    notifyDesktop(
      { type: "coding_run", phase: queued ? "queued" : "started", runId: run.id, projectId: run.projectId, ...(run.team ? { teamId: run.team.id } : {}) },
      `coding-run:${run.id}`,
    );
    if (holdWork && askedAgain) releaseOwnerStopHold(holdWork);
    // A run on a cloud provider needs the memory the on-device chat model
    // holds (TASK-3583): it stands by once the turn that asked for the run has
    // its reply, not after the idle standby — a queued run too, which starts
    // within minutes. A run on the box's own engine needs that model. Best
    // effort: never the start's failure.
    if (run.provider !== "local") {
      void standByLocalChatModelSoon().catch((err: unknown) => {
        console.warn("[coding-agent/run] could not stand the local model by:", err instanceof Error ? err.message : err);
      });
    }
    return NextResponse.json({ started: !queued, queued, run }, { status: 202 });
  } catch (err) {
    await dropHandoffFolder(handoffFolder);
    // The start the desktops were told of will not happen: they re-read, and
    // the runs list's `starting` says why (startOrQueueRun listed it failed).
    notifyDesktop({ type: "coding_run", phase: "failed", runId }, `coding-run-failed:${runId}`);
    // The assistant has the refusal as this call's answer; no notice will
    // ever be due under this id, so its chat record goes with it.
    if (chatOrigin) forgetRunChatOrigin(runId);
    if (err instanceof CodingAgentError) {
      // The provider/model refusal carries a `code` beside the shared 400, so a
      // caller can tell "that pair is not on this box" from "that folder is not
      // allowed" — both are `kind: "invalid"`, and the MCP tool advises on the
      // wrong argument without it. Anything else answers exactly as before.
      // So is the local-only AI lock's refusal (TASK-2501): a `not_ready` like
      // a missing sign-in, which only its code tells apart.
      const code = err instanceof ProviderChoiceError || err instanceof ExperienceChoiceError || err instanceof AcceptanceChoiceError
        ? { code: err.code }
        : isCloudAiLockedError(err) ? { code: CLOUD_AI_LOCKED_CODE } : {};
      return NextResponse.json({ error: err.message, kind: err.kind, ...code }, { status: httpStatusForCodingError(err.kind) });
    }
    console.error("[coding-agent/run] failed to start:", err instanceof Error ? err.message : err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Could not start the coding run" },
      { status: 500 },
    );
  }
}

/** One notice on the desktop ring, fire-and-forget: a notice that fails is logged, never the start's failure. */
function notifyDesktop(action: Record<string, unknown>, id: string): void {
  void pushPendingAction(action, id).catch((err: unknown) => {
    console.error("[coding-agent/run] desktop notice failed:", err instanceof Error ? err.message : err);
  });
}
