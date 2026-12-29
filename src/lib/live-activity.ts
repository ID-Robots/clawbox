/**
 * Live activity (TASK-3702): one list of what is running on the box right now
 * — chat turns, background agent jobs, coding runs and automations — built
 * from the sources the box already keeps. This module is the PURE half: the
 * row model, one builder per source and the per-kind Stop dispatch. No I/O;
 * src/lib/live-activity-server.ts reads the sources and hands them here.
 *
 * STOP REUSES WHAT EXISTS. A row carries a stop target only where its kind
 * already has a Stop the owner presses elsewhere, and {@link stopRequestFor}
 * names that route:
 *
 *   OpenClaw turn      POST /setup-api/activity {sessionKey}  → the gateway's
 *                      `chat.abort`, the RPC the chat's own Stop sends
 *   Hermes turn        DELETE /setup-api/hermes/chat?sessionKey=…&turnId=…&only=1
 *   coding run         POST /setup-api/coding-agent/stop {runId}
 *   coding team        POST /setup-api/coding-agent/team/stop {id}
 *   background task    POST /setup-api/background-jobs/tasks {id, action: "cancel"}
 *
 * An automation (a scheduled job's run) has no Stop: neither scheduler offers
 * one, and cutting a run short would count against the job as a failure. A
 * settings job and a task whose work cannot stop safely have none either, and
 * nor does another person's conversation (chat-scope.ts): the owner's chat
 * never touches theirs, so their row also leaves out what the turn is doing.
 *
 * Client-safe: the window imports {@link stopRequestFor} and the types.
 */

import { canCancelBackgroundTask } from "@/lib/background-task-client";
import type { BackgroundTaskView } from "@/lib/background-tasks";
import { SETTINGS_JOB_KINDS } from "@/lib/background-task-kinds";
import { agentIdOfKey, chatKeyUser, mayUseChatKey, type ChatPrincipal } from "@/lib/chat-scope";
import type { CodingRun } from "@/lib/coding-agent";
import type { TeamView } from "@/lib/coding-team";
import { isSettledTeamStatus } from "@/lib/coding-team-status";
import type { Harness } from "@/lib/harness";
import { hermesStepText } from "@/lib/harness/hermes-live-step";
import { transcriptKeyIsSafe } from "@/lib/harness/transcript-key";
import type { WatchedJob } from "@/lib/job-alerts-sources";
import { staffAgentId } from "@/lib/org-staff-policy";
import { namedRun, workTitle } from "@/lib/task-title";

export type ActivityKind = "chat" | "job" | "coding" | "automation";

/** Running, waiting its turn in a queue, or parked (a paused coding run). */
export type ActivityState = "running" | "queued" | "paused";

/** Where a row came from; the server answers each one's health in `sources`. */
export type ActivitySource = "gateway" | "hermes" | "coding" | "teams" | "tasks" | "automations";

/** `ok`: read. `unavailable`: the runtime has it, and it did not answer in time. A source the runtime lacks is absent. */
export type SourceState = "ok" | "unavailable";

/** The existing Stop a row is ended through — see the header. */
export type StopTarget =
  | { kind: "gateway"; sessionKey: string }
  | { kind: "hermes"; sessionKey: string; turnId: string }
  | { kind: "run"; runId: string }
  | { kind: "team"; teamId: string }
  | { kind: "task"; taskId: string };

export interface ActivityRow {
  /** Unique across the list: `<source>:<id>`. */
  id: string;
  kind: ActivityKind;
  runtime: Harness;
  /** Which agent is at work: an agent or profile id, a coding model, `clawbox` for the box's own work. */
  agent: string | null;
  /** What the row is about: a conversation's title, a run's task, a team's goal, a job's name. */
  title: string | null;
  state: ActivityState;
  /** What it is doing right now: a tool, a status line, a step. */
  step: string | null;
  /** Epoch ms on the box's clock. */
  startedAt: number | null;
  stop: StopTarget | null;
}

export interface LiveActivity {
  runtime: Harness;
  rows: ActivityRow[];
  sources: Partial<Record<ActivitySource, SourceState>>;
}

export interface StopRequest {
  method: "POST" | "DELETE";
  url: string;
  body: Record<string, unknown> | null;
}

/** The route this view's own Stop goes to (OpenClaw turns only). */
export const LIVE_ACTIVITY_URL = "/setup-api/activity";

const MAX_TEXT = 160;

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/** One line, bounded; null for nothing. */
function line(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = value.replace(/\s+/g, " ").trim();
  if (!text) return null;
  return text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT - 1)}…` : text;
}

function epochMs(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

// ── Session keys ────────────────────────────────────────────────────────────

/** A key's part after `agent:<id>:`, or the key itself when it has no agent prefix. */
function restOfKey(key: string): string {
  const m = /^agent:[^:]+:(.*)$/i.exec(key.trim());
  return (m ? m[1] : key.trim()).toLowerCase();
}

/**
 * The job a scheduled run's session belongs to, or null for any other key.
 * The pinned core files a cron job's runs under `cron:<jobId>` — agent-scoped
 * as `agent:<id>:cron:<jobId>`, a run of it as `…:cron:<jobId>:run:<runId>`
 * (`isCronSessionKey`, `isCronRunSessionKey`).
 */
export function cronJobIdOfKey(key: string): string | null {
  const m = /^cron:([^:]+)/.exec(restOfKey(key));
  return m ? m[1] : null;
}

/**
 * What a gateway session's run is: a scheduled job's (`cron:`) is an
 * automation, a delegated child's (`subagent:`, the core's `isSubagentSessionKey`)
 * a background job, and every other conversation — the main chat, a tab, a
 * channel's — a chat turn.
 */
export function sessionKeyKind(key: string): ActivityKind {
  if (cronJobIdOfKey(key) !== null) return "automation";
  return restOfKey(key).startsWith("subagent:") ? "job" : "chat";
}

/**
 * The raw `global` / `unknown` sentinel keys an active-only `sessions.list`
 * answers once per agent (rpc-bootstrap-and-events.md in the pinned core) —
 * not the literal `agent:<id>:global`, which names one session.
 */
export function isSentinelSessionKey(key: string): boolean {
  const k = key.trim().toLowerCase();
  return k === "global" || k === "unknown";
}

// ── OpenClaw: sessions.list (activeOnly) ─────────────────────────────────────

/**
 * The gateway's active sessions as rows. `payload` is the `sessions.list`
 * answer (`{ sessions: [...] }`, compact rows). A row that says it has no
 * active run is not taken; a row with no key cannot be named and is dropped.
 */
export function gatewaySessionRows(payload: unknown, opts: { viewer: ChatPrincipal; now: number }): ActivityRow[] {
  const list = record(payload)?.sessions;
  if (!Array.isArray(list)) return [];
  const rows: ActivityRow[] = [];
  const seen = new Set<string>();
  for (const raw of list) {
    const session = record(raw);
    const key = typeof session?.key === "string" ? session.key.trim() : "";
    if (!session || !key || session.hasActiveRun === false) continue;
    const agent = typeof session.agentId === "string" && session.agentId.trim() ? session.agentId.trim().toLowerCase() : agentIdOfKey(key);
    // A raw `global` / `unknown` sentinel is listed once per agent under the
    // same key, so only key and agent together name it, and a stop by key
    // alone could not say which agent's run it means: such a row gets none.
    const sentinel = isSentinelSessionKey(key);
    const id = sentinel ? `gateway:${agent}:${key}` : `gateway:${key}`;
    if (seen.has(id)) continue;
    seen.add(id);
    const kind = sessionKeyKind(key);
    const theirs = chatKeyUser(key) !== null;
    const status = record(session.agentStatus);
    const note = status && (epochMs(status.expiresAt) ?? 0) > opts.now ? line(status.note) : null;
    const step = note ?? line(record(session.observerDigest)?.headline);
    rows.push({
      id,
      kind,
      runtime: "openclaw",
      agent,
      title: theirs ? null : line(session.label) ?? line(session.displayName) ?? line(session.derivedTitle),
      state: session.status === "queued" ? "queued" : "running",
      step: theirs ? null : step,
      // The run's own start when the row says it; else the input that set it off.
      startedAt: epochMs(session.startedAt) ?? epochMs(session.lastInteractionAt),
      stop: kind !== "automation" && !sentinel && mayUseChatKey(opts.viewer, key) ? { kind: "gateway", sessionKey: key } : null,
    });
  }
  return rows;
}

// ── Hermes: the desktop chat's live turns ────────────────────────────────────

export interface HermesTurn {
  sessionKey: string;
  turnId: string;
  startedAt: number;
  /** The turn's latest `status` or `tool` frame (hermes-live-turn.ts `liveTurnActivity`). */
  activity?: { event: string; data: unknown } | null;
}

/** A Hermes frame as a step: the status line's text, or the tool's name. */
export function hermesStep(activity: HermesTurn["activity"]): string | null {
  return line(hermesStepText(activity));
}

/**
 * Every running Hermes chat turn as a row. The agent is `main`, except for a
 * member of staff on an organisation box (`orgMode`), whose turns run on their
 * own profile (hermes-staff-profile.ts). Stop is the chat's own DELETE for the
 * turn the row shows — the next one under its key may be another install's of a role —
 * offered only for a key the viewer may use — the gate that route applies
 * (`transcriptKeyFor`).
 */
export function hermesTurnRows(turns: readonly HermesTurn[], opts: { viewer: ChatPrincipal; orgMode?: boolean }): ActivityRow[] {
  return turns
    .filter((turn) => typeof turn.sessionKey === "string" && turn.sessionKey)
    .map((turn) => {
      const user = chatKeyUser(turn.sessionKey);
      const stoppable = transcriptKeyIsSafe(turn.sessionKey) && mayUseChatKey(opts.viewer, turn.sessionKey);
      return {
        id: `hermes:${turn.sessionKey}`,
        kind: "chat" as const,
        runtime: "hermes" as const,
        agent: user !== null && opts.orgMode ? staffAgentId(user) ?? "main" : "main",
        title: null,
        state: "running" as const,
        step: user === null ? hermesStep(turn.activity) : null,
        startedAt: epochMs(turn.startedAt),
        stop: stoppable ? { kind: "hermes" as const, sessionKey: turn.sessionKey, turnId: turn.turnId } : null,
      };
    });
}

// ── Coding runs and teams ────────────────────────────────────────────────────

export type RunLike = Pick<CodingRun, "id" | "task" | "title" | "status" | "startedAt" | "model" | "requestedModel" | "provider" | "todos" | "progress" | "team"> & Partial<Pick<CodingRun, "reviewOf" | "acceptanceOf" | "reviewLoopOf">>;
export type TeamLike = Pick<TeamView, "id" | "goal" | "title" | "status" | "createdAt" | "tasks">;

const LIVE_RUN_STATUSES: ReadonlySet<string> = new Set(["running", "paused", "queued"]);

function runAgent(run: RunLike): string {
  return run.model || run.requestedModel || run.provider;
}

/** The in-progress todo's present-tense form, else the run's latest progress line. */
export function runStep(run: Pick<RunLike, "todos" | "progress">): string | null {
  const now = (run.todos ?? []).find((todo) => todo.status === "in_progress");
  const todo = line(now?.activeForm) ?? line(now?.content);
  if (todo) return todo;
  const progress = run.progress ?? [];
  return line(progress[progress.length - 1]);
}

/**
 * Live coding runs (running, paused, queued) and live teams as rows. A run a
 * live team is working through is the team's row, not one of its own — it
 * lends the team its agent and its step — so the team's Stop, which stops
 * that run with it, is the one offered.
 */
export function codingRows(runs: readonly RunLike[] | null, teams: readonly TeamLike[] | null, runtime: Harness): ActivityRow[] {
  const liveRuns = (runs ?? []).filter((run) => LIVE_RUN_STATUSES.has(run.status));
  const liveTeams = (teams ?? []).filter((team) => !isSettledTeamStatus(team.status));
  const teamIds = new Set(liveTeams.map((team) => team.id));
  const rows: ActivityRow[] = [];
  for (const run of liveRuns) {
    if (run.team && teamIds.has(run.team.id)) continue;
    const state = run.status === "running" ? "running" : run.status === "paused" ? "paused" : "queued";
    rows.push({
      id: `run:${run.id}`,
      kind: "coding",
      runtime,
      agent: runAgent(run),
      title: line(workTitle(namedRun(run, (id) => runs?.find((r) => r.id === id)), MAX_TEXT)),
      state,
      step: state === "running" ? runStep(run) : null,
      startedAt: epochMs(run.startedAt),
      // A team's worker whose team this read did not list (beyond the boards
      // read, or the read failed) is still the team's: its Stop is the team's.
      stop: run.team ? { kind: "team", teamId: run.team.id } : { kind: "run", runId: run.id },
    });
  }
  for (const team of liveTeams) {
    const member = liveRuns.find((run) => run.team?.id === team.id && run.status === "running");
    const task = (team.tasks ?? []).find((t) => t.status === "in_progress");
    rows.push({
      id: `team:${team.id}`,
      kind: "coding",
      runtime,
      agent: member ? runAgent(member) : null,
      title: line(workTitle(team, MAX_TEXT)),
      state: team.status === "queued" ? "queued" : "running",
      step: (member ? runStep(member) : null) ?? line(task?.task_description),
      startedAt: epochMs(team.createdAt),
      stop: { kind: "team", teamId: team.id },
    });
  }
  return rows;
}

// ── Background tasks ─────────────────────────────────────────────────────────

export type TaskLike = Pick<BackgroundTaskView, "id" | "kind" | "title" | "label" | "state" | "steps" | "status" | "startedAt" | "cancellable" | "cancelRequested">;

/**
 * Live background tasks (running or queued) as job rows. Stop is the task
 * list's own Cancel, offered exactly where the task's card offers it
 * (`canCancelBackgroundTask`) — and never for a settings job, which its
 * Settings surface owns.
 */
export function backgroundTaskRows(tasks: readonly TaskLike[], runtime: Harness): ActivityRow[] {
  return tasks
    .filter((task) => task.state === "running" || task.state === "queued")
    .map((task) => {
      const running = (task.steps ?? []).find((step) => step.state === "running");
      const stoppable = !SETTINGS_JOB_KINDS.includes(task.kind) && canCancelBackgroundTask(task);
      return {
        id: `task:${task.id}`,
        kind: "job" as const,
        runtime,
        agent: "clawbox",
        title: line(task.title) ?? line(task.label),
        state: task.state === "queued" ? ("queued" as const) : ("running" as const),
        step: line(running?.label) ?? line(task.status),
        startedAt: epochMs(task.startedAt),
        stop: stoppable ? { kind: "task" as const, taskId: task.id } : null,
      };
    });
}

// ── Automations ──────────────────────────────────────────────────────────────

export type JobLike = Pick<WatchedJob, "id" | "name" | "running">;

/**
 * The scheduler's running jobs as automation rows, with no Stop (see the
 * header). A Hermes job id is `<profile>/<id>` for a profile's own job.
 */
export function automationRows(jobs: readonly JobLike[], runtime: Harness): ActivityRow[] {
  return jobs
    .filter((job) => job.running)
    .map((job) => {
      const slash = runtime === "hermes" ? job.id.indexOf("/") : -1;
      return {
        id: `automation:${job.id}`,
        kind: "automation" as const,
        runtime,
        agent: runtime === "hermes" ? (slash > 0 ? job.id.slice(0, slash) : "main") : null,
        title: line(job.name),
        state: "running" as const,
        step: null,
        startedAt: null,
        stop: null,
      };
    });
}

// ── The list ─────────────────────────────────────────────────────────────────

/**
 * Every source's rows as one list, newest first. A scheduled run the gateway
 * lists as a session and the scheduler lists as a running job is ONE row: the
 * session's (it knows the agent and the start), named after the job.
 */
export function mergeActivity(groups: ReadonlyArray<readonly ActivityRow[]>): ActivityRow[] {
  const all = groups.flat();
  const automations = new Map(
    // Keyed lower-case: cronJobIdOfKey reads the session key lower-cased.
    all.filter((row) => row.id.startsWith("automation:")).map((row) => [row.id.slice("automation:".length).toLowerCase(), row] as const),
  );
  const merged: ActivityRow[] = [];
  const absorbed = new Set<string>();
  for (const row of all) {
    if (row.id.startsWith("automation:")) continue;
    const jobId = row.id.startsWith("gateway:") ? cronJobIdOfKey(row.id.slice("gateway:".length)) : null;
    const job = jobId ? automations.get(jobId) : undefined;
    if (job) {
      absorbed.add(jobId as string);
      merged.push({ ...row, title: job.title ?? row.title });
    } else {
      merged.push(row);
    }
  }
  for (const [jobId, row] of automations) if (!absorbed.has(jobId)) merged.push(row);
  return merged.sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0) || a.id.localeCompare(b.id));
}

// ── Stop ─────────────────────────────────────────────────────────────────────

/** The existing route that stops `row`, or null when it has none. */
export function stopRequestFor(row: Pick<ActivityRow, "kind" | "stop">): StopRequest | null {
  const target = row.stop;
  if (!target || row.kind === "automation") return null;
  switch (target.kind) {
    case "gateway":
      return { method: "POST", url: LIVE_ACTIVITY_URL, body: { sessionKey: target.sessionKey } };
    case "hermes":
      return { method: "DELETE", url: `/setup-api/hermes/chat?sessionKey=${encodeURIComponent(target.sessionKey)}&turnId=${encodeURIComponent(target.turnId)}&only=1`, body: null };
    case "run":
      return { method: "POST", url: "/setup-api/coding-agent/stop", body: { runId: target.runId } };
    case "team":
      return { method: "POST", url: "/setup-api/coding-agent/team/stop", body: { id: target.teamId } };
    case "task":
      return { method: "POST", url: "/setup-api/background-jobs/tasks", body: { id: target.taskId, action: "cancel" } };
    default:
      return null;
  }
}
