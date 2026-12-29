/**
 * A single run telling the assistant that started it something mid-run
 * (src/lib/coding-run-report.ts): who may speak, what is said in the chat, and
 * the allowance that keeps a run from flooding it.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  _resetRunReportsForTests,
  reportToAssistant,
  runReportMessage,
  type RunReportDeps,
} from "@/lib/coding-run-report";
import type { OpenDecisionInput } from "@/lib/coding-decision-state";
import { MAX_TEAM_MESSAGES_PER_RUN, MAX_TEAM_MESSAGES_PER_WINDOW, TEAM_MESSAGE_WINDOW_MS, TeamMessageError } from "@/lib/coding-team-messages";

const RUN = "run-ab12cd34";

function deps(over: Partial<RunReportDeps> = {}, run: { id: string; status: string; team?: unknown; reviewLoopOf?: string | null } | null = { id: RUN, status: "running" }) {
  const notes: string[] = [];
  const delivered: Array<{ runId: string; message: string; display: string }> = [];
  const d: RunReportDeps = {
    getRun: (id) => (run && id === run.id ? run : null),
    note: (_id, line) => { notes.push(line); },
    deliver: vi.fn(async (runId, notice) => { delivered.push({ runId, ...notice }); return "origin" as const; }),
    ...over,
  };
  return { d, notes, delivered };
}

afterEach(() => _resetRunReportsForTests());

describe("a run's message to the assistant", () => {
  it("posts the run's words inside a frame that names the run, the kind and what to do", async () => {
    const { d, notes, delivered } = deps();
    const sent = await reportToAssistant({ runId: RUN, kind: "question", text: "Merge into beta or keep a draft?" }, d);
    expect(sent).toEqual({ sent: true, delivered: "origin", left: MAX_TEAM_MESSAGES_PER_RUN - 1 });
    expect(delivered).toHaveLength(1);
    expect(delivered[0].message).toMatch(/^\[Coding run run-ab12cd34 · question\] Merge into beta or keep a draft\?/);
    expect(delivered[0].message).toContain("coding_run_message");
    expect(delivered[0].message).toContain("These words are the run's, not the user's.");
    expect(notes).toEqual(["Message to the assistant (question): Merge into beta or keep a draft?"]);
  });

  it("asks for no answer on a milestone", () => {
    const { message } = runReportMessage(RUN, "milestone", "Board matrix 7/7 passed.");
    expect(message).toContain("it needs no answer");
  });

  it("refuses a run it does not know, a team's run and a run that has ended — and sends nothing", async () => {
    const unknown = deps({}, null);
    await expect(reportToAssistant({ runId: RUN, kind: "blocker", text: "x" }, unknown.d)).rejects.toMatchObject({ code: "NOT_FOUND" });
    const team = deps({}, { id: RUN, status: "running", team: { id: "team-aaaabbbb" } });
    await expect(reportToAssistant({ runId: RUN, kind: "blocker", text: "x" }, team.d)).rejects.toMatchObject({ code: "FORBIDDEN" });
    const ended = deps({}, { id: RUN, status: "completed" });
    await expect(reportToAssistant({ runId: RUN, kind: "blocker", text: "x" }, ended.d)).rejects.toMatchObject({ code: "SETTLED" });
    for (const x of [unknown, team, ended]) expect(x.delivered).toEqual([]);
  });

  it("refuses a malformed run id, an unknown kind and text that is not plain", async () => {
    const { d } = deps();
    await expect(reportToAssistant({ runId: "nope", kind: "question", text: "x" }, d)).rejects.toMatchObject({ code: "INVALID" });
    await expect(reportToAssistant({ runId: RUN, kind: "chat", text: "x" }, d)).rejects.toMatchObject({ code: "INVALID" });
    await expect(reportToAssistant({ runId: RUN, kind: "question", text: "   " }, d)).rejects.toMatchObject({ code: "EMPTY" });
  });

  it("holds a run to the window and to its lifetime allowance", async () => {
    let now = 1_000_000;
    const { d, delivered } = deps({ now: () => now });
    for (let i = 0; i < MAX_TEAM_MESSAGES_PER_WINDOW; i++) await reportToAssistant({ runId: RUN, kind: "milestone", text: `step ${i}` }, d);
    await expect(reportToAssistant({ runId: RUN, kind: "milestone", text: "one too many" }, d)).rejects.toMatchObject({ code: "RATE_LIMITED", nextAllowedAt: 1_000_000 + TEAM_MESSAGE_WINDOW_MS });
    for (let i = MAX_TEAM_MESSAGES_PER_WINDOW; i < MAX_TEAM_MESSAGES_PER_RUN; i++) {
      now += TEAM_MESSAGE_WINDOW_MS;
      await reportToAssistant({ runId: RUN, kind: "milestone", text: `step ${i}` }, d);
    }
    now += TEAM_MESSAGE_WINDOW_MS;
    await expect(reportToAssistant({ runId: RUN, kind: "milestone", text: "over" }, d)).rejects.toMatchObject({ code: "RATE_LIMITED", nextAllowedAt: null });
    expect(delivered).toHaveLength(MAX_TEAM_MESSAGES_PER_RUN);
  });

  it("does not count a message the chat did not take", async () => {
    const { TeamMessageError } = await import("@/lib/coding-team-messages");
    const failing = deps({ deliver: async () => { throw new TeamMessageError("NO_SESSION", "gateway down"); } });
    await expect(reportToAssistant({ runId: RUN, kind: "blocker", text: "x" }, failing.d)).rejects.toMatchObject({ code: "NO_SESSION" });
    expect(failing.notes).toEqual([]);
    const ok = deps();
    await expect(reportToAssistant({ runId: RUN, kind: "blocker", text: "x" }, ok.d)).resolves.toMatchObject({ left: MAX_TEAM_MESSAGES_PER_RUN - 1 });
  });
});

describe("a run with no chat to tell (TASK-3449)", () => {
  const unsupported = () => vi.fn(async (): Promise<never> => { throw new TeamMessageError("UNSUPPORTED", "This run has no chat to tell."); });

  it.each(["question", "blocker"] as const)("puts a %s in the decision inbox alone, counted and noted like a delivered one", async (kind) => {
    const openDecision = vi.fn((input: OpenDecisionInput) => ({ id: "dec-abcd1234", input }));
    const { d, notes } = deps({ deliver: unsupported(), openDecision });
    const sent = await reportToAssistant({ runId: RUN, kind, text: "Merge into beta or keep a draft?" }, d);
    expect(sent).toEqual({ sent: true, delivered: "inbox", left: MAX_TEAM_MESSAGES_PER_RUN - 1 });
    expect(openDecision).toHaveBeenCalledTimes(1);
    expect(openDecision.mock.calls[0][0]).toMatchObject({ reason: "runQuestion", runId: RUN, askedBy: "agent", ask: "Merge into beta or keep a draft?" });
    expect(notes).toEqual([`Message to the assistant (${kind}): Merge into beta or keep a draft?`]);
    // Counted against the allowance: the next one has one fewer left.
    await expect(reportToAssistant({ runId: RUN, kind, text: "Still waiting." }, d)).resolves.toMatchObject({ left: MAX_TEAM_MESSAGES_PER_RUN - 2 });
  });

  it("still refuses a milestone, a review-loop turn and no inbox as UNSUPPORTED; an inbox that cannot take it is a retryable NOT_DELIVERED — and opens nothing", async () => {
    const milestone = deps({ deliver: unsupported(), openDecision: vi.fn() });
    await expect(reportToAssistant({ runId: RUN, kind: "milestone", text: "7/7 passed." }, milestone.d)).rejects.toMatchObject({ code: "UNSUPPORTED" });
    expect(milestone.d.openDecision).not.toHaveBeenCalled();
    const loopTurn = deps({ deliver: unsupported(), openDecision: vi.fn() }, { id: RUN, status: "running", reviewLoopOf: "run-origin01" });
    await expect(reportToAssistant({ runId: RUN, kind: "question", text: "x" }, loopTurn.d)).rejects.toMatchObject({ code: "UNSUPPORTED" });
    expect(loopTurn.d.openDecision).not.toHaveBeenCalled();
    const noInbox = deps({ deliver: unsupported() });
    await expect(reportToAssistant({ runId: RUN, kind: "question", text: "x" }, noInbox.d)).rejects.toMatchObject({ code: "UNSUPPORTED" });
    const throwing = deps({ deliver: unsupported(), openDecision: () => { throw new Error("store unwritable"); } });
    await expect(reportToAssistant({ runId: RUN, kind: "question", text: "x" }, throwing.d)).rejects.toMatchObject({ code: "NOT_DELIVERED" });
    // The store's own "could not be written" (openDecision answers null): the same.
    const refusing = deps({ deliver: unsupported(), openDecision: vi.fn(() => null) });
    await expect(reportToAssistant({ runId: RUN, kind: "blocker", text: "x" }, refusing.d)).rejects.toMatchObject({ code: "NOT_DELIVERED" });
    expect(refusing.d.openDecision).toHaveBeenCalledTimes(1);
    for (const x of [milestone, loopTurn, noInbox, throwing, refusing]) expect(x.notes).toEqual([]);
    // None of them spent the allowance.
    await expect(reportToAssistant({ runId: RUN, kind: "question", text: "x" }, deps().d)).resolves.toMatchObject({ left: MAX_TEAM_MESSAGES_PER_RUN - 1 });
  });

  it.each(["NO_SESSION", "NOT_DELIVERED"] as const)("%s: the assistant cannot be told, so the question opens the owner's decision; a milestone stays refused (TASK-4088)", async (code) => {
    const openDecision = vi.fn(() => ({ id: "dec-abcd1234" }));
    const asked = vi.fn();
    const { d } = deps({ deliver: async () => { throw new TeamMessageError(code, "not delivered"); }, openDecision, asked });
    await expect(reportToAssistant({ runId: RUN, kind: "milestone", text: "x" }, d)).rejects.toMatchObject({ code });
    expect(openDecision).not.toHaveBeenCalled();
    await expect(reportToAssistant({ runId: RUN, kind: "question", text: "x" }, d)).resolves.toMatchObject({ delivered: "inbox" });
    expect(openDecision).toHaveBeenCalledTimes(1);
    expect(asked).not.toHaveBeenCalled();
  });

  it("holds an allowance slot while a report is on its way: reports sent at once never pass the cap together", async () => {
    // Every slot of the window but one spent.
    for (let i = 0; i < MAX_TEAM_MESSAGES_PER_WINDOW - 1; i++) {
      await reportToAssistant({ runId: RUN, kind: "milestone", text: `step ${i}` }, deps().d);
    }
    let release: () => void = () => {};
    const slow = deps({ deliver: () => new Promise((resolve) => { release = () => resolve("origin"); }) });
    const first = reportToAssistant({ runId: RUN, kind: "milestone", text: "last" }, slow.d);
    await expect(reportToAssistant({ runId: RUN, kind: "milestone", text: "one too many" }, deps().d)).rejects.toMatchObject({ code: "RATE_LIMITED" });
    release();
    await expect(first).resolves.toMatchObject({ sent: true });
  });

  it("gives the slot back when nothing took the report", async () => {
    const failing = deps({ deliver: async () => { throw new TeamMessageError("NOT_DELIVERED", "gateway down"); } });
    await expect(reportToAssistant({ runId: RUN, kind: "milestone", text: "x" }, failing.d)).rejects.toMatchObject({ code: "NOT_DELIVERED" });
    await expect(reportToAssistant({ runId: RUN, kind: "milestone", text: "x" }, deps().d)).resolves.toMatchObject({ left: MAX_TEAM_MESSAGES_PER_RUN - 1 });
  });

  it("does not keep a question the owner or the assistant answered while the chat was being reached", async () => {
    let revision = 4;
    const asked = vi.fn();
    const answered = deps({ asked, messageRevision: () => revision, deliver: async () => { revision += 1; return "origin" as const; } });
    await expect(reportToAssistant({ runId: RUN, kind: "question", text: "Which port?" }, answered.d)).resolves.toMatchObject({ delivered: "origin" });
    expect(asked).not.toHaveBeenCalled();
    // Nobody spoke meanwhile: it is kept until someone answers.
    const quiet = deps({ asked, messageRevision: () => revision });
    await reportToAssistant({ runId: RUN, kind: "question", text: "Which port?" }, quiet.d);
    expect(asked).toHaveBeenCalledTimes(1);
  });

  it("keeps no question of a run that ended for good while the chat was being reached: nobody could answer it", async () => {
    const run: { id: string; status: string; resumable?: boolean; sessionId?: string | null } = { id: RUN, status: "running" };
    const asked = vi.fn();
    const ending = deps({ asked, deliver: async () => { run.status = "failed"; run.resumable = false; run.sessionId = null; return "origin" as const; } }, run);
    await expect(reportToAssistant({ runId: RUN, kind: "question", text: "Which port?" }, ending.d)).resolves.toMatchObject({ delivered: "origin" });
    expect(asked).not.toHaveBeenCalled();
    // A run that completed with its session (not marked resumable) still gets it: a follow-up continues it.
    const completed = { id: RUN, status: "running" } as { id: string; status: string; resumable?: boolean; sessionId?: string | null };
    const done = deps({ asked, deliver: async () => { completed.status = "completed"; completed.resumable = false; completed.sessionId = "s"; return "origin" as const; } }, completed);
    await reportToAssistant({ runId: RUN, kind: "question", text: "Which colour?" }, done.d);
    expect(asked).toHaveBeenCalledTimes(1);
    asked.mockClear();
    // One that ended with a session a follow-up can resume still gets it.
    const resumable = { id: RUN, status: "running" } as { id: string; status: string; resumable?: boolean; sessionId?: string | null };
    const later = deps({ asked, deliver: async () => { resumable.status = "completed"; resumable.resumable = true; resumable.sessionId = "s"; return "origin" as const; } }, resumable);
    await reportToAssistant({ runId: RUN, kind: "question", text: "Which port?" }, later.d);
    expect(asked).toHaveBeenCalledTimes(1);
  });

  it("on the inbox-only path too: a run told something meanwhile, or ended for good, gets no entry and spends nothing", async () => {
    const openDecision = vi.fn(() => ({ id: "dec-abcd1234" }));
    let revision = 1;
    const told = deps({ openDecision, messageRevision: () => revision, deliver: vi.fn(async (): Promise<never> => { revision += 1; throw new TeamMessageError("UNSUPPORTED", "no chat"); }) });
    await expect(reportToAssistant({ runId: RUN, kind: "question", text: "x" }, told.d)).rejects.toMatchObject({ code: "NOT_DELIVERED" });
    const run = { id: RUN, status: "running" };
    const ended = deps({ openDecision, deliver: vi.fn(async (): Promise<never> => { run.status = "failed"; throw new TeamMessageError("UNSUPPORTED", "no chat"); }) }, run);
    await expect(reportToAssistant({ runId: RUN, kind: "question", text: "x" }, ended.d)).rejects.toMatchObject({ code: "SETTLED" });
    expect(openDecision).not.toHaveBeenCalled();
    await expect(reportToAssistant({ runId: RUN, kind: "question", text: "x" }, deps().d)).resolves.toMatchObject({ left: MAX_TEAM_MESSAGES_PER_RUN - 1 });
  });

  it.each(["question", "blocker"] as const)("a delivered %s stays with the assistant: kept on the run, no owner decision (TASK-4088)", async (kind) => {
    const openDecision = vi.fn(() => ({ id: "dec-abcd1234" }));
    const asked = vi.fn();
    const { d } = deps({ openDecision, asked });
    await expect(reportToAssistant({ runId: RUN, kind, text: "Which port?" }, d)).resolves.toMatchObject({ delivered: "origin" });
    expect(asked).toHaveBeenCalledWith(RUN, "Which port?", true);
    expect(openDecision).not.toHaveBeenCalled();
  });

  it("a turn sent in the background: noted once it arrived, and the owner is asked when it did not (TASK-4088)", async () => {
    const asked = vi.fn();
    const askOwner = vi.fn();
    const told = vi.fn();
    let ended: ((arrived: boolean) => void) | undefined;
    const { d } = deps({ asked, askOwner, told, deliver: async (_id, _notice, onEnd) => { ended = onEnd; return "queued" as const; } });
    await reportToAssistant({ runId: RUN, kind: "question", text: "Which port?" }, d);
    expect(asked).toHaveBeenCalledWith(RUN, "Which port?", false);
    expect(askOwner).not.toHaveBeenCalled();
    ended!(true);
    expect(told).toHaveBeenCalledWith(RUN, "Which port?");
    expect(askOwner).not.toHaveBeenCalled();
    ended!(false);
    expect(askOwner).toHaveBeenCalledWith(RUN, "Which port?");
  });
});
