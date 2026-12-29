/**
 * /setup-api/coding-agent/team and /team/stop — the coding team's routes:
 * session-gated, the owner's cookie recorded as `source: "owner"` and the
 * MCP bearer as `"agent"`, the orchestrator's refusals passed through with
 * their status, the board answered as-is.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { teamCard } from "@/lib/coding-agent-slim";

const team = vi.hoisted(() => ({
  startTeam: vi.fn(),
  stopTeam: vi.fn(),
  cancelQueuedTeam: vi.fn(),
  getTeam: vi.fn(),
  listTeams: vi.fn(),
  waitForTeam: vi.fn(),
  assistantAskedAboutTeam: vi.fn(() => false),
}));
vi.mock("@/lib/coding-team", () => team);
const requireSession = vi.hoisted(() => vi.fn());
const hasPersonSession = vi.hoisted(() => vi.fn());
vi.mock("@/lib/route-auth", async () => {
  const actual = await vi.importActual<typeof import("@/lib/route-auth")>("@/lib/route-auth");
  return { ...actual, requireSession };
});
const hasOwnerSession = vi.hoisted(() => vi.fn());
vi.mock("@/lib/owner-session", () => ({ hasPersonSession, hasOwnerSession }));
const findChatOrigin = vi.hoisted(() => vi.fn());
vi.mock("@/lib/coding-agent-notify", () => ({ findChatOrigin }));
// The owner's coding machines (TASK-3655): read only when `machines` names one.
const listMachines = vi.hoisted(() => vi.fn());
// A coding run's own bearer, told from the assistant's by its text here.
const RUN_BEARER = "Bearer the-run-token";
const ASSISTANT_BEARER = "Bearer the-assistant-token";
vi.mock("@/lib/mcp-token", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/mcp-token")>()), isMcpRunBearer: (h: string | null) => h === RUN_BEARER, verifyAssistantMcpBearer: (h: string | null) => h === ASSISTANT_BEARER }));
vi.mock("@/lib/coding-machines", () => ({ listMachines }));
// The owner's Remote machines switch: on unless a case turns it off.
const getMachinesEnabled = vi.hoisted(() => vi.fn());
vi.mock("@/lib/coding-agent", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/coding-agent")>()), getMachinesEnabled }));
// The step a team is delegated, noted for its finish to tick (coding-run-progress-card.ts, TASK-3662).
const progressCard = vi.hoisted(() => ({ noteDelegatedStep: vi.fn() }));
vi.mock("@/lib/coding-run-progress-card", () => progressCard);

let GET: (req: Request) => Promise<Response>;
let POST: (req: Request) => Promise<Response>;
let STOP: (req: Request) => Promise<Response>;

const BOARD = { id: "team-abcd1234", goal: "g", source: "agent", status: "planning", tasks: [], log: [], alerts: 0, error: null };
const OWNERS = { ...BOARD, id: "team-owner001", source: "owner" };

function req(path: string, body?: unknown, extra: Record<string, string> = {}): Request {
  return new Request(`http://localhost/setup-api/coding-agent/${path}`, body === undefined
    ? { headers: { host: "localhost" } }
    : { method: "POST", headers: { host: "localhost", "content-type": "application/json", ...extra }, body: typeof body === "string" ? body : JSON.stringify(body) });
}

beforeEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  getMachinesEnabled.mockResolvedValue(true);
  requireSession.mockResolvedValue(null);
  hasPersonSession.mockResolvedValue(false);
  hasOwnerSession.mockResolvedValue(false);
  findChatOrigin.mockResolvedValue(null);
  listMachines.mockResolvedValue([{ id: "m-build001", name: "build-pc" }]);
  team.startTeam.mockResolvedValue(BOARD);
  team.stopTeam.mockReturnValue({ ...BOARD, status: "stopped" });
  team.getTeam.mockReturnValue(BOARD);
  team.listTeams.mockReturnValue([BOARD]);
  ({ GET, POST } = await import("@/app/setup-api/coding-agent/team/route"));
  ({ POST: STOP } = await import("@/app/setup-api/coding-agent/team/stop/route"));
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("GET", () => {
  it("answers one board by id, the list without, and 404 for an id it does not know", async () => {
    expect(await (await GET(req("team?id=team-abcd1234"))).json()).toEqual({ team: BOARD });
    expect(await (await GET(req("team"))).json()).toEqual({ teams: [BOARD] });
    team.getTeam.mockReturnValueOnce(null);
    const res = await GET(req("team?id=team-nope0000"));
    expect(res.status).toBe(404);
    expect((await res.json()).kind).toBe("not_found");
  });

  it("names the chat a team was asked from to the owner alone (TASK-3060)", async () => {
    const asked = { ...BOARD, originSessionKey: "agent:main:clawbox-tab1" };
    team.listTeams.mockReturnValue([asked]);
    team.getTeam.mockReturnValue(asked);
    hasPersonSession.mockResolvedValue(true); // a ClawBox user: signed in, not the owner
    for (const path of ["team", "team?slim=1"]) {
      const body = await (await GET(req(path))).json();
      expect(body.teams[0].id).toBe(BOARD.id);
      expect(body.teams[0]).not.toHaveProperty("originSessionKey");
    }
    expect((await (await GET(req("team?id=team-abcd1234"))).json()).team).not.toHaveProperty("originSessionKey");
    hasOwnerSession.mockResolvedValue(true);
    expect((await (await GET(req("team?slim=1"))).json()).teams[0].originSessionKey).toBe("agent:main:clawbox-tab1");
    expect((await (await GET(req("team?id=team-abcd1234"))).json()).team.originSessionKey).toBe("agent:main:clawbox-tab1");
  });

  it("holds ?id=&wait= open on waitForTeam, seconds capped at MAX_WAIT_MS, and reads at once without it", async () => {
    const { MAX_WAIT_MS } = await import("@/lib/coding-agent");
    team.waitForTeam.mockResolvedValue({ ...BOARD, status: "done" });
    expect(await (await GET(req("team?id=team-abcd1234&wait=30"))).json()).toEqual({ team: { ...BOARD, status: "done" } });
    expect(team.waitForTeam).toHaveBeenCalledWith("team-abcd1234", 30_000);
    await GET(req("team?id=team-abcd1234&wait=9999"));
    expect(team.waitForTeam).toHaveBeenLastCalledWith("team-abcd1234", MAX_WAIT_MS);
    team.waitForTeam.mockClear();
    await GET(req("team?id=team-abcd1234&wait=0"));
    await GET(req("team?id=team-abcd1234&wait=nope"));
    expect(team.waitForTeam).not.toHaveBeenCalled();
    expect(team.getTeam).toHaveBeenCalled();
  });

  it("answers a settled board slim on ?slim=1 — no log, its tasks' text gone — and a working one whole", async () => {
    const task = { task_id: "t1", task_description: "Write the toggle", status: "complete", result: "wrote it", review: { verdict: "accepted" as const, notes: "fine", at: 1 } };
    const done = { ...BOARD, id: "team-done00001", status: "done", log: [{ type: "note", message: "planned" }], tasks: [task] };
    const working = { ...BOARD, id: "team-work00001", status: "working", log: [{ type: "note", message: "planned" }], tasks: [task] };
    team.listTeams.mockReturnValue([done, working]);
    const slim = await (await GET(req("team?slim=1"))).json();
    // Every slim board carries `card` — the chat's team card reads it.
    expect(slim.teams[0]).toEqual({ ...done, slim: true, log: [], tasks: [{ ...task, result: null, review: { verdict: "accepted", notes: "", at: 1 } }], card: teamCard(done) });
    expect(slim.teams[1]).toEqual({ ...working, card: teamCard(working) });
    expect(slim.teams[1].card).toMatchObject({ phase: "working", tasksDone: 1, tasksTotal: 1, prNumber: null });
    expect(await (await GET(req("team"))).json()).toEqual({ teams: [done, working] });
    // One board by id is never slim.
    team.getTeam.mockReturnValue(done);
    expect(await (await GET(req("team?id=team-done00001&slim=1"))).json()).toEqual({ team: done });
  });

  it("answers the board's shape and figures with it — what the bench reads", async () => {
    const metrics = { plannerRuns: 1, workerRuns: 2, reviewerRuns: 0, leadRuns: 1, tasksPlanned: 3, tasksAdded: 0, tasksRetired: 1, tasksAcceptedFirstTry: 2, tasksRejected: 0, tokensUsed: 42_000, wallMs: 90_000, messagesSent: 3, messagesToLead: 1, messagesToSibling: 2, messagesUndelivered: 0 };
    team.getTeam.mockReturnValueOnce({ ...BOARD, shape: { parallelism: 1, review: "final", rationale: "One file." }, dynamic: true, metrics });
    const body = await (await GET(req("team?id=team-abcd1234"))).json();
    expect(body.team).toMatchObject({ shape: { parallelism: 1, review: "final" }, dynamic: true, metrics });
  });

  it("answers each run's provider and model, and the cost by provider as the board keeps them", async () => {
    const runs = [
      { id: "run-00000001", role: "planner", taskId: null, tokens: 5_000, provider: "anthropic", model: "claude-fable-5-1", modelRole: "planner" },
      { id: "run-00000002", role: "worker", taskId: "t1", tokens: 80_000, provider: "clawbox-ai", model: "deepseek-v4-flash", modelRole: "worker" },
    ];
    const tasks = [{ task_id: "t1", task_description: "Scrape", status: "complete" }];
    team.getTeam.mockReturnValueOnce({ ...BOARD, runs, tasks, metrics: { tokensUsed: 85_000, tokensByProvider: { "clawbox-ai": 80_000, anthropic: 5_000 } } });
    const body = await (await GET(req("team?id=team-abcd1234"))).json();
    expect(body.team.runs).toEqual(runs);
    expect(body.team.tasks).toEqual(tasks);
    expect(body.team.metrics.tokensByProvider).toEqual({ "clawbox-ai": 80_000, anthropic: 5_000 });
  });

  it("lists every team the assistant helped on ?helped=1, to the same people", async () => {
    team.listTeams.mockReturnValue([BOARD, OWNERS]);
    expect((await (await GET(req("team?helped=1"))).json()).teams.map((x: { id: string }) => x.id)).toEqual([BOARD.id]);
    expect(team.listTeams).toHaveBeenLastCalledWith(undefined, true);
  });

  it("needs a session", async () => {
    requireSession.mockResolvedValueOnce(new Response("{}", { status: 401 }));
    expect((await GET(req("team"))).status).toBe(401);
    expect(team.listTeams).not.toHaveBeenCalled();
  });

  it("shows the bearer only the teams it started, and refuses an owner's team with 403", async () => {
    team.listTeams.mockReturnValue([BOARD, OWNERS]);
    team.getTeam.mockImplementation((id: string) => (id === OWNERS.id ? OWNERS : BOARD));
    // The bearer: the owner's team is neither listed nor readable.
    expect((await (await GET(req("team"))).json()).teams.map((t: { id: string }) => t.id)).toEqual([BOARD.id]);
    const refused = await GET(req(`team?id=${OWNERS.id}`));
    expect(refused.status).toBe(403);
    expect((await refused.json()).kind).toBe("owner_only");
    expect((await GET(req(`team?id=${BOARD.id}`))).status).toBe(200);
    // …unless the assistant was asked to help it (TASK-4088): then it reads that board.
    const as = (authorization: string) => GET(new Request(`http://localhost/setup-api/coding-agent/team?id=${OWNERS.id}`, { headers: { host: "localhost", authorization } }));
    expect((await as(ASSISTANT_BEARER)).status).toBe(403);
    team.assistantAskedAboutTeam.mockReturnValue(true);
    expect((await as(ASSISTANT_BEARER)).status).toBe(200);
    // Never a coding run's own token.
    expect((await as(RUN_BEARER)).status).toBe(403);
    team.assistantAskedAboutTeam.mockReturnValue(false);
    // The owner: everything.
    hasPersonSession.mockResolvedValue(true);
    expect((await (await GET(req("team"))).json()).teams).toHaveLength(2);
    expect((await GET(req(`team?id=${OWNERS.id}`))).status).toBe(200);
  });
});

describe("POST", () => {
  it("starts a team for the agent, recording the source, and answers 202 with the board", async () => {
    const res = await POST(req("team", { goal: "Build it", directory: "site" }));
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ started: true, queued: false, team: BOARD });
    expect(team.startTeam).toHaveBeenCalledWith({ goal: "Build it", projectId: null, directory: "site", source: "agent" });
  });

  it("hands on the title and subtitle that were sent (TASK-4089)", async () => {
    await POST(req("team", { goal: "Build it", directory: "site", title: "People can order online", subtitle: "Until now they had to call" }));
    expect(team.startTeam).toHaveBeenLastCalledWith(expect.objectContaining({ title: "People can order online", subtitle: "Until now they had to call" }));
  });

  it("keeps the chat that asked on the board, and never asks for the owner's click", async () => {
    findChatOrigin.mockResolvedValueOnce({ harness: "openclaw", key: "agent:main:clawbox-tab1", at: 1, sole: true });
    await POST(req("team", { goal: "Build it", directory: "site" }));
    expect(team.startTeam).toHaveBeenLastCalledWith({ goal: "Build it", projectId: null, directory: "site", source: "agent", originSessionKey: "agent:main:clawbox-tab1" });
    findChatOrigin.mockResolvedValueOnce({ harness: "hermes", key: null, at: 1, sole: true });
    await POST(req("team", { goal: "Build it", directory: "site" }));
    expect(team.startTeam).toHaveBeenLastCalledWith({ goal: "Build it", projectId: null, directory: "site", source: "agent", originSessionKey: "main" });
    // A guess (several owner chats busy, or the last send standing in): no chat's (TASK-3060).
    findChatOrigin.mockResolvedValueOnce({ harness: "openclaw", key: "agent:main:clawbox-tab1", at: 1 });
    await POST(req("team", { goal: "Build it", directory: "site" }));
    expect(team.startTeam).toHaveBeenLastCalledWith({ goal: "Build it", projectId: null, directory: "site", source: "agent" });
    hasPersonSession.mockResolvedValueOnce(true);
    hasOwnerSession.mockResolvedValueOnce(true);
    findChatOrigin.mockClear();
    await POST(req("team", { goal: "Build it", directory: "site" }));
    expect(findChatOrigin).not.toHaveBeenCalled();
    expect(team.startTeam).toHaveBeenLastCalledWith({ goal: "Build it", projectId: null, directory: "site", source: "owner" });
  });

  it("notes the step a team is delegated under the team's id, for the chat it is sure of (TASK-3662)", async () => {
    findChatOrigin.mockResolvedValueOnce({ harness: "openclaw", key: "agent:main:clawbox-tab1", at: 1, sole: true });
    const before = Date.now();
    await POST(req("team", { goal: "Build it", directory: "site" }));
    await vi.waitFor(() => expect(progressCard.noteDelegatedStep).toHaveBeenCalledTimes(1));
    const [work] = progressCard.noteDelegatedStep.mock.calls[0] as [{ ids: string[]; originSessionKey: string; startedAt: number }];
    expect(work).toEqual({ ids: ["team-abcd1234"], originSessionKey: "agent:main:clawbox-tab1", startedAt: expect.any(Number) });
    expect(work.startedAt).toBeGreaterThanOrEqual(before);
  });

  it("notes no step for a chat it only guessed, nor for the owner's own click (TASK-3662)", async () => {
    team.startTeam.mockResolvedValueOnce({ ...BOARD, id: "team-guess001" });
    findChatOrigin.mockResolvedValueOnce({ harness: "openclaw", key: "agent:main:clawbox-tab1", at: 1, sole: false });
    await POST(req("team", { goal: "Build it", directory: "site" }));
    team.startTeam.mockResolvedValueOnce({ ...BOARD, id: "team-guess002" });
    findChatOrigin.mockResolvedValueOnce({ harness: "openclaw", key: "agent:main:clawbox-tab1", at: 1 });
    await POST(req("team", { goal: "Build it", directory: "site" }));
    team.startTeam.mockResolvedValueOnce(OWNERS);
    hasPersonSession.mockResolvedValueOnce(true);
    await POST(req("team", { goal: "Build it", directory: "site" }));
    // Then a chat it is sure of: by the time its note arrives, a note of the three above would have too.
    findChatOrigin.mockResolvedValueOnce({ harness: "openclaw", key: "agent:main:clawbox-tab1", at: 1, sole: true });
    await POST(req("team", { goal: "Build it", directory: "site" }));
    await vi.waitFor(() => expect(progressCard.noteDelegatedStep).toHaveBeenCalledWith(expect.objectContaining({ ids: ["team-abcd1234"] })));
    expect(progressCard.noteDelegatedStep).toHaveBeenCalledTimes(1);
  });

  it("records the owner's cookie as the source", async () => {
    hasPersonSession.mockResolvedValueOnce(true);
    hasOwnerSession.mockResolvedValueOnce(true);
    await POST(req("team", { goal: "Build it", projectId: "site" }));
    expect(team.startTeam).toHaveBeenCalledWith({ goal: "Build it", projectId: "site", directory: null, source: "owner" });
  });

  it("passes the orchestrator's refusals through with their status", async () => {
    const { CodingAgentError, httpStatusForCodingError } = await import("@/lib/coding-agent");
    for (const kind of ["disabled", "not_ready", "busy", "invalid", "not_found"] as const) {
      team.startTeam.mockRejectedValueOnce(new CodingAgentError(kind, `refused: ${kind}`));
      const res = await POST(req("team", { goal: "g" }));
      expect(res.status, kind).toBe(httpStatusForCodingError(kind));
      expect(await res.json()).toEqual({ error: `refused: ${kind}`, kind });
    }
  });

  it("answers the assistant's start on the work of a team the owner stopped 409 with code owner_stopped, and lists no failed start", async () => {
    const { OwnerStoppedTeamError } = await import("@/lib/coding-agent");
    const { listCodingStarts, resetCodingStartsForTests } = await import("@/lib/coding-run-starts");
    resetCodingStartsForTests();
    team.startTeam.mockRejectedValueOnce(new OwnerStoppedTeamError("team-stop0001", "The owner stopped coding team team-stop0001 on this work."));
    const res = await POST(req("team", { goal: "Build it", directory: "site" }));
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "The owner stopped coding team team-stop0001 on this work.", kind: "busy", code: "owner_stopped" });
    expect(listCodingStarts()).toEqual([]);
  });

  it("hands userAskedAgain to startTeam only when the body says true", async () => {
    await POST(req("team", { goal: "Build it", directory: "site", userAskedAgain: true }));
    expect(team.startTeam).toHaveBeenLastCalledWith({ goal: "Build it", projectId: null, directory: "site", source: "agent", userAskedAgain: true });
    await POST(req("team", { goal: "Build it", directory: "site", userAskedAgain: "yes" }));
    expect(team.startTeam).toHaveBeenLastCalledWith({ goal: "Build it", projectId: null, directory: "site", source: "agent" });
  });

  it("answers 409 not_ready with the role, the provider and why, when a team role's account cannot run", async () => {
    const { CodingAgentError } = await import("@/lib/coding-agent");
    const words = "The team's reviewer runs on Anthropic (anthropic), which cannot run right now: Anthropic is not connected on this ClawBox. Connect it, or choose another provider for the reviewer under Team models in the Coding Agent settings.";
    team.startTeam.mockRejectedValueOnce(new CodingAgentError("not_ready", words));
    const res = await POST(req("team", { goal: "Build it", directory: "site" }));
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: words, kind: "not_ready" });
  });

  it("refuses a body that is not JSON, and needs a session", async () => {
    expect((await POST(req("team", "{nope"))).status).toBe(400);
    requireSession.mockResolvedValueOnce(new Response("{}", { status: 401 }));
    expect((await POST(req("team", { goal: "g" }))).status).toBe(401);
    expect(team.startTeam).not.toHaveBeenCalled();
  });
});

describe("a second team", () => {
  it("is answered QUEUED, with its place, not refused", async () => {
    const queued = { ...BOARD, status: "queued", queuePosition: 1 };
    team.startTeam.mockResolvedValueOnce(queued);
    const res = await POST(req("team", { goal: "Build it" }));
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ started: false, queued: true, team: queued });
  });

  it("is canceled by the owner alone — the bearer that queued it may not", async () => {
    const queued = { ...BOARD, status: "queued", queuePosition: 1 };
    team.getTeam.mockReturnValue(queued);
    team.cancelQueuedTeam.mockReturnValue({ ...queued, status: "stopped" });
    const refused = await STOP(req("team/stop", { id: BOARD.id }));
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ kind: "owner_only", error: expect.stringMatching(/only the owner can cancel a queued team/) });
    hasPersonSession.mockResolvedValue(true);
    const ok = await STOP(req("team/stop", { id: BOARD.id }));
    expect(ok.status).toBe(200);
    expect((await ok.json()).team.status).toBe("stopped");
    expect(team.cancelQueuedTeam).toHaveBeenCalledWith(BOARD.id);
    expect(team.stopTeam).not.toHaveBeenCalled();
  });
});

describe("POST stop", () => {
  it("stops the named team and answers the board", async () => {
    const res = await STOP(req("team/stop", { id: "team-abcd1234" }));
    expect(res.status).toBe(200);
    expect((await res.json()).team.status).toBe("stopped");
    expect(team.stopTeam).toHaveBeenCalledWith("team-abcd1234");
  });

  it("needs an id, and answers 404 for a team that is not there", async () => {
    expect((await STOP(req("team/stop", {}))).status).toBe(400);
    team.getTeam.mockReturnValueOnce(null);
    expect((await STOP(req("team/stop", { teamId: "team-zzzz0000" }))).status).toBe(404);
    expect(team.stopTeam).not.toHaveBeenCalled();
  });

  it("refuses the bearer stopping an owner's team, and lets the owner", async () => {
    team.getTeam.mockReturnValue(OWNERS);
    const refused = await STOP(req("team/stop", { id: OWNERS.id }));
    expect(refused.status).toBe(403);
    expect((await refused.json()).kind).toBe("owner_only");
    expect(team.stopTeam).not.toHaveBeenCalled();
    hasPersonSession.mockResolvedValueOnce(true);
    expect((await STOP(req("team/stop", { id: OWNERS.id }))).status).toBe(200);
    expect(team.stopTeam).toHaveBeenCalledWith(OWNERS.id);
  });
});

/**
 * `effort` on POST — the team's per-request level (2026-10-30): passed to the
 * orchestrator when named, left out when not, refused here when it is not one
 * the app offers.
 */
describe("POST effort", () => {
  it("hands an offered level to startTeam and leaves it out when none was named", async () => {
    await POST(req("team", { goal: "Build it", directory: "site", effort: "ultracode" }));
    expect(team.startTeam).toHaveBeenCalledWith({ goal: "Build it", projectId: null, directory: "site", source: "agent", effort: "ultracode" });
    await POST(req("team", { goal: "Build it", directory: "site" }));
    expect(team.startTeam.mock.calls[1][0]).not.toHaveProperty("effort");
  });

  it("refuses a level the app does not offer with 400 and a code, before startTeam", async () => {
    for (const effort of ["turbo", "Max", "", 7]) {
      team.startTeam.mockClear();
      const res = await POST(req("team", { goal: "Build it", directory: "site", effort }));
      expect(res.status, String(effort)).toBe(400);
      expect(await res.json()).toMatchObject({ kind: "invalid", code: "effort" });
      expect(team.startTeam).not.toHaveBeenCalled();
    }
  });
});

/**
 * `machines` on POST (TASK-3655) — where the team's workers and reviewers run,
 * over the owner's placement: passed to the orchestrator as sent when it is a
 * placement, left out when not given, and refused here — 400 with a code, as
 * the effort is — when it is none or names a machine the box does not have.
 */
describe("POST machines", () => {
  it("hands a placement to startTeam as sent and leaves it out when none was named", async () => {
    for (const machines of ["local", "worker=build-pc,reviewer=auto", " Reviewer = LOCAL ", { worker: "auto" }]) {
      team.startTeam.mockClear();
      const res = await POST(req("team", { goal: "Build it", directory: "site", machines }));
      expect(res.status, JSON.stringify(machines)).toBe(202);
      expect(team.startTeam).toHaveBeenCalledWith({ goal: "Build it", projectId: null, directory: "site", source: "agent", machines });
    }
    // The store is read only for a value that names a machine.
    expect(listMachines).toHaveBeenCalledTimes(1);
    team.startTeam.mockClear();
    for (const machines of [undefined, null, ""]) await POST(req("team", { goal: "Build it", directory: "site", machines }));
    for (const call of team.startTeam.mock.calls) expect(call[0]).not.toHaveProperty("machines");
  });

  it("refuses what is no placement, the planner, and a machine the box does not have, with 400 and a code, before startTeam", async () => {
    for (const machines of ["everywhere please", "worker=build-pc,worker=auto", "planner=build-pc", "tester=auto", "worker=", "m-build001", 7, ["local"], "x".repeat(200), "worker=nowhere"]) {
      team.startTeam.mockClear();
      const res = await POST(req("team", { goal: "Build it", directory: "site", machines }));
      expect(res.status, JSON.stringify(machines)).toBe(400);
      expect(await res.json()).toMatchObject({ kind: "invalid", code: "machines" });
      expect(team.startTeam).not.toHaveBeenCalled();
    }
    // The unknown name says which machines there are.
    const res = await POST(req("team", { goal: "Build it", directory: "site", machines: "nowhere" }));
    expect((await res.json()).error).toMatch(/"nowhere" is not one of this box's machines \(build-pc\)/);
    // A list that cannot be read is said as that, not as an unknown name.
    listMachines.mockRejectedValueOnce(new Error("EACCES"));
    team.startTeam.mockClear();
    const unread = await POST(req("team", { goal: "Build it", directory: "site", machines: "worker=build-pc" }));
    expect(unread.status).toBe(503);
    expect(await unread.json()).toMatchObject({ kind: "store_unreadable", code: "machines" });
    expect(team.startTeam).not.toHaveBeenCalled();
  });

  it("refuses any value with 409 machines_off while Remote machines are off, before the store or startTeam, and starts a team that names none", async () => {
    getMachinesEnabled.mockResolvedValue(false);
    for (const machines of ["auto", "worker=build-pc", "everywhere please", { worker: "auto" }]) {
      const res = await POST(req("team", { goal: "Build it", directory: "site", machines }));
      expect(res.status, JSON.stringify(machines)).toBe(409);
      expect(await res.json()).toMatchObject({ kind: "machines_off", code: "machines_off", error: expect.stringMatching(/Coding Agent app -> Settings/) });
    }
    expect(listMachines).not.toHaveBeenCalled();
    expect(team.startTeam).not.toHaveBeenCalled();
    expect((await POST(req("team", { goal: "Build it", directory: "site", machines: "" }))).status).toBe(202);
  });

  it("refuses any placement on a coding run's own bearer with 403 owner_only, and starts its team on the owner's placement alone", async () => {
    const run = { authorization: RUN_BEARER };
    for (const machines of ["auto", "worker=build-pc", { reviewer: "build-pc" }, "nowhere"]) {
      const res = await POST(req("team", { goal: "Build it", directory: "site", machines }, run));
      expect(res.status, JSON.stringify(machines)).toBe(403);
      expect(await res.json()).toMatchObject({ kind: "owner_only", code: "machines" });
    }
    expect(listMachines).not.toHaveBeenCalled();
    expect(team.startTeam).not.toHaveBeenCalled();
    expect((await POST(req("team", { goal: "Build it on build-pc", directory: "site" }, run))).status).toBe(202);
    expect(team.startTeam).toHaveBeenCalledWith({ goal: "Build it on build-pc", projectId: null, directory: "site", source: "agent", ownerPlacement: true });
    // The owner's own session stays the owner's, whatever header came with it.
    hasPersonSession.mockResolvedValue(true);
    hasOwnerSession.mockResolvedValue(true);
    expect((await POST(req("team", { goal: "Build it", directory: "site", machines: "auto" }, run))).status).toBe(202);
  });

  it("refuses any placement from a signed-in user who is not the owner, with a run's bearer or without, and starts their team on the owner's placement alone", async () => {
    hasPersonSession.mockResolvedValue(true);
    for (const extra of [{ authorization: RUN_BEARER }, undefined]) {
      team.startTeam.mockClear();
      const res = await POST(req("team", { goal: "Build it", directory: "site", machines: "worker=build-pc" }, extra));
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ kind: "owner_only", code: "machines" });
      expect(team.startTeam).not.toHaveBeenCalled();
      expect((await POST(req("team", { goal: "Build it on build-pc", directory: "site" }, extra))).status).toBe(202);
      expect(team.startTeam).toHaveBeenCalledWith({ goal: "Build it on build-pc", projectId: null, directory: "site", source: "owner", ownerPlacement: true });
    }
    expect(listMachines).not.toHaveBeenCalled();
  });
});

/** `inputs` on POST (TASK-3483): the run route's files, handed to the orchestrator as sent, and left out when none were named. */
describe("POST inputs", () => {
  it("hands the named files to startTeam and leaves them out when none were named", async () => {
    await POST(req("team", { goal: "Build it", directory: "site", inputs: ["/home/clawbox/Documents/brief.md"] }));
    expect(team.startTeam).toHaveBeenCalledWith({ goal: "Build it", projectId: null, directory: "site", source: "agent", inputs: ["/home/clawbox/Documents/brief.md"] });
    await POST(req("team", { goal: "Build it", directory: "site" }));
    expect(team.startTeam.mock.calls[1][0]).not.toHaveProperty("inputs");
  });
});
