import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Live activity (TASK-3702): the row model per source, per runtime, and the
// Stop each kind is dispatched to. The server reader is run against mocked
// sources; the Hermes live-turn registry is the real one.

const h = vi.hoisted(() => ({
  runtime: "openclaw" as "openclaw" | "hermes",
  gatewayCall: vi.fn(),
  readJobs: vi.fn(),
  listRuns: vi.fn(),
  listTeams: vi.fn(),
  listTasks: vi.fn(),
  orgMode: false,
}));

vi.mock("@/lib/harness", () => ({ getActiveHarness: vi.fn(async () => h.runtime) }));
vi.mock("@/lib/openclaw-gateway-ws", () => ({ gatewayWsCall: h.gatewayCall }));
vi.mock("@/lib/job-alerts-sources", () => ({ readJobs: h.readJobs }));
vi.mock("@/lib/coding-agent", () => ({ listRuns: h.listRuns }));
vi.mock("@/lib/coding-team", () => ({ listTeams: h.listTeams }));
vi.mock("@/lib/background-tasks", () => ({ listBackgroundTasks: h.listTasks }));
vi.mock("@/lib/org-mode-server", () => ({ readOrgMode: vi.fn(async () => h.orgMode) }));

import {
  automationRows,
  backgroundTaskRows,
  codingRows,
  cronJobIdOfKey,
  gatewaySessionRows,
  hermesTurnRows,
  mergeActivity,
  sessionKeyKind,
  stopRequestFor,
  type ActivityRow,
  type RunLike,
  type TaskLike,
  type TeamLike,
} from "@/lib/live-activity";
import { readLiveActivity } from "@/lib/live-activity-server";
import { beginLiveTurn, liveTurnActivity, liveTurnKeys, resetLiveTurns, stoppedTurnKeys, stopLiveTurns } from "@/lib/harness/hermes-live-turn";

const OWNER = { username: "owner", isOwner: true };
const NOW = 1_800_000_000_000;

function run(over: Partial<RunLike> = {}): RunLike {
  return {
    id: "run-aaaa1111",
    task: "Fix the login page",
    status: "running",
    startedAt: NOW - 120_000,
    model: "claude-opus-5-5",
    requestedModel: null,
    provider: "anthropic",
    todos: [],
    progress: [],
    team: null,
    ...over,
  };
}

function team(over: Partial<TeamLike> = {}): TeamLike {
  return { id: "team-1", goal: "Ship the report page", status: "working", createdAt: NOW - 600_000, tasks: [], ...over } as TeamLike;
}

function task(over: Partial<TaskLike> = {}): TaskLike {
  return {
    id: "task-1",
    kind: "llamacpp-install",
    title: "Installing the local model",
    label: "Gemma",
    state: "running",
    steps: [{ id: "download", label: "Downloading", state: "running", weight: 1 }],
    status: "Downloading 40%",
    startedAt: NOW - 30_000,
    cancellable: true,
    cancelRequested: false,
    ...over,
  } as TaskLike;
}

describe("session keys", () => {
  it("tells a scheduled run and a delegated child from a conversation, by the pinned core's key shapes", () => {
    expect(sessionKeyKind("agent:main:main")).toBe("chat");
    expect(sessionKeyKind("agent:main:clawbox-0123456789ab")).toBe("chat");
    expect(sessionKeyKind("agent:main:telegram:direct:42")).toBe("chat");
    expect(sessionKeyKind("agent:main:subagent:5f0c")).toBe("job");
    expect(sessionKeyKind("agent:main:cron:nightly")).toBe("automation");
    expect(sessionKeyKind("agent:main:cron:nightly:run:8821")).toBe("automation");
    expect(sessionKeyKind("cron:nightly")).toBe("automation");
    expect(cronJobIdOfKey("agent:main:cron:nightly:run:8821")).toBe("nightly");
    expect(cronJobIdOfKey("agent:main:main")).toBeNull();
  });
});

describe("OpenClaw: the gateway's active sessions", () => {
  const payload = {
    sessions: [
      { key: "agent:main:main", agentId: "main", hasActiveRun: true, status: "running", startedAt: NOW - 5_000, derivedTitle: "Weather", agentStatus: { note: "Searching the web", expiresAt: NOW + 60_000 } },
      { key: "agent:coder:subagent:5f0c", hasActiveRun: true, status: "queued", lastInteractionAt: NOW - 9_000 },
      { key: "agent:main:cron:nightly:run:8821", agentId: "main", hasActiveRun: true, startedAt: NOW - 50_000 },
      { key: "agent:main:clawbox-user-ivan", agentId: "main", hasActiveRun: true, derivedTitle: "Ivan's private chat", agentStatus: { note: "Reading mail", expiresAt: NOW + 60_000 } },
      { key: "agent:main:clawbox-0123456789ab", hasActiveRun: false },
      { key: "agent:main:discord:channel:7", agentStatus: { note: "old note", expiresAt: NOW - 1 } },
      { hasActiveRun: true },
    ],
  };

  it("answers one row per running session: its agent, its step and its start", () => {
    const rows = gatewaySessionRows(payload, { viewer: OWNER, now: NOW });
    expect(rows.map((r) => r.id)).toEqual([
      "gateway:agent:main:main",
      "gateway:agent:coder:subagent:5f0c",
      "gateway:agent:main:cron:nightly:run:8821",
      "gateway:agent:main:clawbox-user-ivan",
      "gateway:agent:main:discord:channel:7",
    ]);
    expect(rows[0]).toEqual({
      id: "gateway:agent:main:main",
      kind: "chat",
      runtime: "openclaw",
      agent: "main",
      title: "Weather",
      state: "running",
      step: "Searching the web",
      startedAt: NOW - 5_000,
      stop: { kind: "gateway", sessionKey: "agent:main:main" },
    });
    // A delegated child is a background job; its agent comes from the key when the row names none.
    expect(rows[1]).toMatchObject({ kind: "job", agent: "coder", state: "queued", startedAt: NOW - 9_000, stop: { kind: "gateway" } });
    // A note past its expiry is not what the turn is doing now.
    expect(rows[4].step).toBeNull();
  });

  it("gives a scheduled run and another person's conversation no Stop, and keeps that person's chat out of view", () => {
    const rows = gatewaySessionRows(payload, { viewer: OWNER, now: NOW });
    expect(rows[2]).toMatchObject({ kind: "automation", stop: null });
    expect(rows[3]).toMatchObject({ kind: "chat", agent: "main", title: null, step: null, stop: null });
  });

  it("keeps the per-agent `global` sentinels apart and gives them no Stop: the key alone does not say whose run", () => {
    const rows = gatewaySessionRows(
      { sessions: [{ key: "global", agentId: "main", hasActiveRun: true }, { key: "global", agentId: "coder", hasActiveRun: true }, { key: "agent:main:global", hasActiveRun: true }] },
      { viewer: OWNER, now: NOW },
    );
    expect(rows.map((r) => [r.id, r.agent, r.stop])).toEqual([
      ["gateway:main:global", "main", null],
      ["gateway:coder:global", "coder", null],
      ["gateway:agent:main:global", "main", { kind: "gateway", sessionKey: "agent:main:global" }],
    ]);
  });

  it("answers no rows for an answer without a session list", () => {
    expect(gatewaySessionRows({}, { viewer: OWNER, now: NOW })).toEqual([]);
    expect(gatewaySessionRows(null, { viewer: OWNER, now: NOW })).toEqual([]);
  });
});

describe("Hermes: the desktop chat's live turns", () => {
  it("rows the owner's turns as `main` with the chat's own Stop, and a member's without one", () => {
    const rows = hermesTurnRows(
      [
        { sessionKey: "desktop", turnId: "t-1", startedAt: NOW - 3_000, activity: { event: "tool", data: { kind: "tool", phase: "start", id: "t1", name: "web_search" } } },
        { sessionKey: "desktop-0123456789ab", turnId: "t-2", startedAt: NOW - 4_000, activity: { event: "status", data: { text: "Thinking it over" } } },
        { sessionKey: "desktop-user-ivan", turnId: "t-3", startedAt: NOW - 1_000, activity: { event: "status", data: { text: "Reading mail" } } },
      ],
      { viewer: OWNER },
    );
    expect(rows[0]).toEqual({
      id: "hermes:desktop",
      kind: "chat",
      runtime: "hermes",
      agent: "main",
      title: null,
      state: "running",
      step: "web_search",
      startedAt: NOW - 3_000,
      stop: { kind: "hermes", sessionKey: "desktop", turnId: "t-1" },
    });
    expect(rows[1]).toMatchObject({ step: "Thinking it over", stop: { kind: "hermes", sessionKey: "desktop-0123456789ab", turnId: "t-2" } });
    expect(rows[2]).toMatchObject({ agent: "main", step: null, stop: null });
  });

  it("names a member of staff's own profile as the agent on an organisation box", () => {
    const [row] = hermesTurnRows([{ sessionKey: "desktop-user-ivan", turnId: "t-1", startedAt: NOW }], { viewer: OWNER, orgMode: true });
    expect(row.agent).toBe("clawbox-staff-ivan");
    expect(row.stop).toBeNull();
  });

  describe("the registry's read-only accessor", () => {
    beforeEach(() => resetLiveTurns());
    afterEach(() => resetLiveTurns());

    it("answers the newest running turn's latest status or tool frame, and stops nothing", async () => {
      const turn = beginLiveTurn("desktop", { now: NOW });
      expect(liveTurnActivity("desktop")).toBeNull();
      turn.emit("status", { text: "Thinking" });
      turn.emit("delta", { text: "Hel" });
      turn.emit("tool", { kind: "tool", phase: "start", id: "t1", name: "read_file" });
      turn.emit("delta", { text: "lo" });
      expect(liveTurnActivity("desktop")).toEqual({ event: "tool", data: { kind: "tool", phase: "start", id: "t1", name: "read_file" } });
      expect(turn.signal.aborted).toBe(false);
      expect(liveTurnKeys()).toEqual([{ sessionKey: "desktop", startedAt: NOW, turnId: turn.id }]);
      // A newer turn under the same key is the one the row shows and stops.
      const next = beginLiveTurn("desktop", { now: NOW + 1 });
      expect(liveTurnKeys()).toEqual([{ sessionKey: "desktop", startedAt: NOW + 1, turnId: next.id }]);
      await stopLiveTurns("desktop", { waitMs: 1 });
      expect(liveTurnActivity("desktop")).toBeNull();
      expect(liveTurnActivity("desktop-nobody")).toBeNull();
    });
  });
});

describe("coding runs and teams", () => {
  it("rows live runs with the in-progress todo, else the latest progress line, and the run's own Stop", () => {
    const rows = codingRows(
      [
        run({ id: "run-a", todos: [{ content: "Write tests", status: "in_progress", activeForm: "Writing tests" }], progress: ["Read src/a.ts"] }),
        run({ id: "run-b", progress: ["Read src/a.ts", "Ran the unit tests"], startedAt: NOW - 1_000 }),
        run({ id: "run-c", status: "paused", progress: ["stale"] }),
        run({ id: "run-d", status: "queued" }),
        run({ id: "run-e", status: "completed" }),
        run({ id: "run-f", status: "failed" }),
      ],
      [],
      "openclaw",
    );
    expect(rows.map((r) => [r.id, r.state, r.step])).toEqual([
      ["run:run-a", "running", "Writing tests"],
      ["run:run-b", "running", "Ran the unit tests"],
      ["run:run-c", "paused", null],
      ["run:run-d", "queued", null],
    ]);
    expect(rows[0]).toMatchObject({ kind: "coding", agent: "claude-opus-5-5", title: "Fix the login page", stop: { kind: "run", runId: "run-a" } });
  });

  it("folds a live team's member run into the team's row, which carries the team's Stop", () => {
    const rows = codingRows(
      [run({ id: "run-w", team: { id: "team-1", role: "worker", taskId: "t1" }, progress: ["Edited src/page.tsx"] }), run({ id: "run-x", team: { id: "team-old", role: "worker", taskId: null } })],
      [team({ tasks: [{ task_id: "t1", task_description: "Build the page", status: "in_progress" }] as TeamLike["tasks"] }), team({ id: "team-done", status: "done" })],
      "hermes",
    );
    expect(rows.map((r) => r.id)).toEqual(["run:run-x", "team:team-1"]);
    // A worker whose team was not listed still stops through its team.
    expect(rows[0].stop).toEqual({ kind: "team", teamId: "team-old" });
    expect(rows[1]).toEqual({
      id: "team:team-1",
      kind: "coding",
      runtime: "hermes",
      agent: "claude-opus-5-5",
      title: "Ship the report page",
      state: "running",
      step: "Edited src/page.tsx",
      startedAt: NOW - 600_000,
      stop: { kind: "team", teamId: "team-1" },
    });
    // With no member running, the task in progress is the step.
    const [alone] = codingRows([], [team({ tasks: [{ task_id: "t1", task_description: "Build the page", status: "in_progress" }] as TeamLike["tasks"] })], "openclaw");
    expect(alone).toMatchObject({ agent: null, step: "Build the page" });
  });

  it("calls each by its own title, and by readable words of the brief where it has none (TASK-4089)", () => {
    const rows = codingRows([run({ title: "Login remembers you" }), run({ id: "run-b", task: "TASK-12: fix the login page" })], [team({ title: "People can order online" })], "openclaw");
    expect(rows.map((r) => r.title)).toEqual(["Login remembers you", "fix the login page", "People can order online"]);
    // A check the box started goes by the run it is about, not by the box's instructions.
    expect(codingRows([run({ status: "completed", title: "Login remembers you" }), run({ id: "run-c", task: "Check the work of another run.", acceptanceOf: run().id })], [], "openclaw").map((r) => r.title)).toEqual(["Login remembers you"]);
    // Nothing left to read: the app's own word for its kind, not the card and the repository.
    expect(codingRows([run({ task: "TASK-12, repo acme/shop, base origin/main" })], [], "openclaw")[0].title).toBeNull();
  });

  it("answers no rows when neither list could be read", () => {
    expect(codingRows(null, null, "openclaw")).toEqual([]);
  });
});

describe("background tasks", () => {
  it("offers the task list's Cancel exactly where the task's card does", () => {
    const rows = backgroundTaskRows(
      [
        task({ id: "a" }),
        task({ id: "b", cancellable: false }),
        task({ id: "c", state: "queued", cancellable: false, steps: [], status: null }),
        task({ id: "d", kind: "provider-sign-in" }),
        task({ id: "e", cancelRequested: true }),
        task({ id: "f", state: "succeeded" }),
      ],
      "openclaw",
    );
    expect(rows.map((r) => [r.id, r.state, r.stop])).toEqual([
      ["task:a", "running", { kind: "task", taskId: "a" }],
      ["task:b", "running", null],
      ["task:c", "queued", { kind: "task", taskId: "c" }],
      ["task:d", "running", null],
      ["task:e", "running", null],
    ]);
    expect(rows[0]).toMatchObject({ kind: "job", agent: "clawbox", title: "Installing the local model", step: "Downloading", startedAt: NOW - 30_000 });
  });
});

describe("automations", () => {
  it("rows the scheduler's running jobs with no Stop", () => {
    const jobs = [
      { id: "nightly", name: "Nightly report", running: true },
      { id: "idle", name: "Idle job", running: false },
    ];
    expect(automationRows(jobs, "openclaw")).toEqual([
      { id: "automation:nightly", kind: "automation", runtime: "openclaw", agent: null, title: "Nightly report", state: "running", step: null, startedAt: null, stop: null },
    ]);
    const [hermes] = automationRows([{ id: "coder/daily-brief", name: "Daily brief", running: true }], "hermes");
    expect(hermes).toMatchObject({ agent: "coder", runtime: "hermes", stop: null });
    expect(automationRows([{ id: "daily", name: "Daily", running: true }], "hermes")[0].agent).toBe("main");
  });

  it("is one row with the gateway's session of the same run: the session's agent and start, the job's name", () => {
    const sessions = gatewaySessionRows(
      { sessions: [{ key: "agent:main:cron:nightly:run:8821", agentId: "main", hasActiveRun: true, startedAt: NOW - 50_000 }] },
      { viewer: OWNER, now: NOW },
    );
    const jobs = automationRows([{ id: "nightly", name: "Nightly report", running: true }, { id: "other", name: "Other job", running: true }], "openclaw");
    const rows = mergeActivity([sessions, jobs]);
    expect(rows.map((r) => r.id)).toEqual(["gateway:agent:main:cron:nightly:run:8821", "automation:other"]);
    expect(rows[0]).toMatchObject({ kind: "automation", agent: "main", title: "Nightly report", startedAt: NOW - 50_000, stop: null });
  });

  it("matches a job id with capitals and names the row after the job even when the session has a title", () => {
    const session = { id: "gateway:agent:main:cron:Nightly-A:run:1", kind: "automation", title: "cron run", startedAt: NOW - 1_000 } as ActivityRow;
    const rows = mergeActivity([[session], automationRows([{ id: "Nightly-A", name: "Nightly report", running: true }], "openclaw")]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: session.id, title: "Nightly report" });
  });

  it("lists the newest start first, rows with no start last", () => {
    const rows = mergeActivity([
      [{ id: "task:old", startedAt: NOW - 9_000 } as ActivityRow, { id: "automation:x", startedAt: null } as ActivityRow],
      [{ id: "run:new", startedAt: NOW - 1_000 } as ActivityRow],
    ]);
    expect(rows.map((r) => r.id)).toEqual(["run:new", "task:old", "automation:x"]);
  });
});

describe("stop dispatch per kind", () => {
  const row = (kind: ActivityRow["kind"], stop: ActivityRow["stop"]) => ({ kind, stop });

  it("sends each kind to its own existing route", () => {
    expect(stopRequestFor(row("chat", { kind: "gateway", sessionKey: "agent:main:main" }))).toEqual({
      method: "POST",
      url: "/setup-api/activity",
      body: { sessionKey: "agent:main:main" },
    });
    expect(stopRequestFor(row("job", { kind: "gateway", sessionKey: "agent:main:subagent:5f0c" }))).toEqual({
      method: "POST",
      url: "/setup-api/activity",
      body: { sessionKey: "agent:main:subagent:5f0c" },
    });
    expect(stopRequestFor(row("chat", { kind: "hermes", sessionKey: "desktop-0123456789ab", turnId: "t-2" }))).toEqual({
      method: "DELETE",
      url: "/setup-api/hermes/chat?sessionKey=desktop-0123456789ab&turnId=t-2&only=1",
      body: null,
    });
    expect(stopRequestFor(row("coding", { kind: "run", runId: "run-aaaa1111" }))).toEqual({
      method: "POST",
      url: "/setup-api/coding-agent/stop",
      body: { runId: "run-aaaa1111" },
    });
    expect(stopRequestFor(row("coding", { kind: "team", teamId: "team-1" }))).toEqual({
      method: "POST",
      url: "/setup-api/coding-agent/team/stop",
      body: { id: "team-1" },
    });
    expect(stopRequestFor(row("job", { kind: "task", taskId: "task-1" }))).toEqual({
      method: "POST",
      url: "/setup-api/background-jobs/tasks",
      body: { id: "task-1", action: "cancel" },
    });
  });

  it("answers null for an automation, a task that cannot stop and a row with no target", () => {
    expect(stopRequestFor(row("automation", { kind: "gateway", sessionKey: "agent:main:cron:nightly" }))).toBeNull();
    const [automation] = automationRows([{ id: "nightly", name: "Nightly", running: true }], "openclaw");
    expect(stopRequestFor(automation)).toBeNull();
    const [stuck] = backgroundTaskRows([task({ cancellable: false })], "openclaw");
    expect(stopRequestFor(stuck)).toBeNull();
    expect(stopRequestFor(row("chat", null))).toBeNull();
  });
});

describe("the server reader, per runtime", () => {
  beforeEach(() => {
    resetLiveTurns();
    h.runtime = "openclaw";
    h.orgMode = false;
    h.gatewayCall.mockReset();
    h.readJobs.mockReset();
    h.listRuns.mockReset().mockReturnValue([run()]);
    h.listTeams.mockReset().mockReturnValue([]);
    h.listTasks.mockReset().mockReturnValue([task()]);
    h.readJobs.mockResolvedValue({ runtime: "openclaw", reachable: true, jobs: [{ id: "nightly", name: "Nightly report", running: true }] });
    h.gatewayCall.mockResolvedValue({
      sessions: [
        { key: "agent:main:main", agentId: "main", hasActiveRun: true, startedAt: NOW - 1_000 },
        { key: "agent:main:cron:nightly", agentId: "main", hasActiveRun: true, startedAt: NOW - 2_000 },
      ],
    });
  });
  afterEach(() => resetLiveTurns());

  it("OpenClaw: reads the gateway once for sessions, plus the in-process lists; Hermes turns are absent, not an error", async () => {
    const activity = await readLiveActivity(OWNER);
    expect(h.gatewayCall).toHaveBeenCalledTimes(1);
    expect(h.gatewayCall).toHaveBeenCalledWith("sessions.list", { activeOnly: true, rowMode: "compact", limit: 50 }, expect.anything());
    expect(h.readJobs).toHaveBeenCalledWith("openclaw");
    expect(activity.runtime).toBe("openclaw");
    expect(activity.sources).toEqual({ gateway: "ok", coding: "ok", teams: "ok", tasks: "ok", automations: "ok" });
    expect(activity.rows.map((r) => r.id).sort()).toEqual([
      "gateway:agent:main:cron:nightly",
      "gateway:agent:main:main",
      "run:run-aaaa1111",
      "task:task-1",
    ]);
    expect(activity.rows.find((r) => r.id === "gateway:agent:main:cron:nightly")).toMatchObject({ kind: "automation", title: "Nightly report", stop: null });
  });

  it("Hermes: reads the live turns in this process and never the gateway; the gateway's source is absent", async () => {
    h.runtime = "hermes";
    h.readJobs.mockResolvedValue({ runtime: "hermes", reachable: true, jobs: [] });
    const turn = beginLiveTurn("desktop", { now: NOW });
    turn.emit("status", { text: "Looking it up" });
    const activity = await readLiveActivity(OWNER);
    expect(h.gatewayCall).not.toHaveBeenCalled();
    expect(h.readJobs).toHaveBeenCalledWith("hermes");
    expect(activity.runtime).toBe("hermes");
    expect(activity.sources).toEqual({ hermes: "ok", coding: "ok", teams: "ok", tasks: "ok", automations: "ok" });
    expect(activity.rows.find((r) => r.id === "hermes:desktop")).toMatchObject({
      kind: "chat",
      agent: "main",
      step: "Looking it up",
      stop: { kind: "hermes", sessionKey: "desktop" },
    });
    expect(activity.rows.find((r) => r.id === "run:run-aaaa1111")?.runtime).toBe("hermes");
    turn.end();
  });

  it("Hermes with nothing running: no chat rows and no error", async () => {
    h.runtime = "hermes";
    h.listRuns.mockReturnValue([]);
    h.listTasks.mockReturnValue([]);
    h.readJobs.mockResolvedValue({ runtime: "hermes", reachable: true, jobs: [] });
    const activity = await readLiveActivity(OWNER);
    expect(activity.rows).toEqual([]);
    expect(activity.sources.hermes).toBe("ok");
  });

  it("reports a source that fails or does not answer as unavailable, and still answers the rest", async () => {
    h.gatewayCall.mockRejectedValue(new Error("connect ECONNREFUSED"));
    h.readJobs.mockResolvedValue({ runtime: "openclaw", reachable: false, jobs: [] });
    h.listTeams.mockImplementation(() => {
      throw new Error("boards unreadable");
    });
    h.listTasks.mockImplementation(() => new Promise(() => {}));
    const activity = await readLiveActivity(OWNER, { timeoutMs: 20 });
    expect(activity.sources).toEqual({ gateway: "unavailable", coding: "ok", teams: "unavailable", tasks: "unavailable", automations: "unavailable" });
    expect(activity.rows.map((r) => r.id)).toEqual(["run:run-aaaa1111"]);
  });
});

// TASK-4062: the desktop's tools have to know a stopped turn from one that never was.
describe("a Hermes turn that was stopped", () => {
  it("is no longer running and is still known, while one that ended by itself is neither", async () => {
    resetLiveTurns();
    const [stopped, done] = ["clawbox-stopped-turn", "clawbox-done-turn"];
    const one = beginLiveTurn(stopped);
    beginLiveTurn(done).end();
    const stopping = stopLiveTurns(stopped);
    expect(liveTurnKeys().map((turn) => turn.sessionKey)).not.toContain(stopped);
    expect(stoppedTurnKeys()).toEqual([stopped]);
    one.end();
    await stopping;
    expect(stoppedTurnKeys()).toEqual([stopped]);
  });
});
