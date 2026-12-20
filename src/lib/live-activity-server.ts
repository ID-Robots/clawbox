/**
 * The server half of src/lib/live-activity.ts: read every source of "what is
 * running right now" the active runtime has, once per poll. SERVER ONLY.
 *
 * Nothing here runs on its own — no timer, no watcher, no process: the Live
 * activity window polls `/setup-api/activity` and each poll is one read.
 *
 *   OpenClaw  the gateway's active sessions (`sessions.list`, activeOnly) and
 *             its scheduler (`cron.list`, job-alerts-sources.ts) — the two
 *             gateway calls a read makes; each opens its own socket.
 *   Hermes    the desktop chat's live turns (hermes-live-turn.ts, in this
 *             process) and the job files its ticker writes.
 *   Both      coding runs, coding teams and background tasks, all in-process.
 *
 * A source the runtime lacks is not read and not reported. One that throws or
 * does not answer within {@link SOURCE_TIMEOUT_MS} is `unavailable` in
 * `sources` and adds no rows; the others still answer.
 */

import type { ChatPrincipal } from "@/lib/chat-scope";
import { chatKeyUser } from "@/lib/chat-scope";
import { getActiveHarness, type Harness } from "@/lib/harness";
import {
  automationRows,
  backgroundTaskRows,
  codingRows,
  gatewaySessionRows,
  hermesTurnRows,
  mergeActivity,
  type ActivitySource,
  type HermesTurn,
  type LiveActivity,
  type SourceState,
} from "@/lib/live-activity";

/** How long one source may take before it is reported unavailable. */
export const SOURCE_TIMEOUT_MS = 4_000;

/** The `sessions.list` request: the running or queued sessions, as list rows. */
export const ACTIVE_SESSIONS_PARAMS = { activeOnly: true, rowMode: "compact", limit: 50 } as const;

function within<T>(work: () => T | Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer within ${ms} ms`)), ms);
    (timer as { unref?: () => void }).unref?.();
  });
  return Promise.race([Promise.resolve().then(work), deadline]).finally(() => clearTimeout(timer));
}

export async function readLiveActivity(viewer: ChatPrincipal, opts: { timeoutMs?: number } = {}): Promise<LiveActivity> {
  const timeoutMs = opts.timeoutMs ?? SOURCE_TIMEOUT_MS;
  let runtime: Harness = "openclaw";
  try {
    runtime = await getActiveHarness();
  } catch {
    /* the default edition's sources; one it lacks is then unavailable, not an error */
  }
  const sources: Partial<Record<ActivitySource, SourceState>> = {};
  const read = async <T>(source: ActivitySource, work: () => T | Promise<T>): Promise<T | null> => {
    try {
      const value = await within(work, timeoutMs);
      sources[source] = "ok";
      return value;
    } catch (err) {
      console.info(`[live-activity] ${source} not readable:`, err instanceof Error ? err.message : err);
      sources[source] = "unavailable";
      return null;
    }
  };

  const [sessions, hermes, runs, teams, tasks, jobs] = await Promise.all([
    runtime === "openclaw"
      ? read("gateway", async () => {
        const { gatewayWsCall } = await import("@/lib/openclaw-gateway-ws");
        return gatewayWsCall("sessions.list", { ...ACTIVE_SESSIONS_PARAMS }, { timeoutMs });
      })
      : null,
    runtime === "hermes"
      ? read("hermes", async () => {
        const live = await import("@/lib/harness/hermes-live-turn");
        const turns: HermesTurn[] = live.liveTurnKeys().map((turn) => ({ ...turn, activity: live.liveTurnActivity(turn.sessionKey) }));
        // Whose profile a member's turn runs on depends on the box being an organisation's.
        let orgMode = false;
        if (turns.some((turn) => chatKeyUser(turn.sessionKey) !== null)) {
          const { readOrgMode } = await import("@/lib/org-mode-server");
          orgMode = await readOrgMode();
        }
        return { turns, orgMode };
      })
      : null,
    read("coding", async () => (await import("@/lib/coding-agent")).listRuns()),
    read("teams", async () => (await import("@/lib/coding-team")).listTeams()),
    read("tasks", async () => (await import("@/lib/background-tasks")).listBackgroundTasks()),
    read("automations", async () => {
      const { readJobs } = await import("@/lib/job-alerts-sources");
      const store = await readJobs(runtime);
      if (!store.reachable) throw new Error("the scheduler's jobs could not be read");
      return store.jobs;
    }),
  ]);

  const rows = mergeActivity([
    sessions ? gatewaySessionRows(sessions, { viewer, now: Date.now() }) : [],
    hermes ? hermesTurnRows(hermes.turns, { viewer, orgMode: hermes.orgMode }) : [],
    codingRows(runs, teams, runtime),
    tasks ? backgroundTaskRows(tasks, runtime) : [],
    jobs ? automationRows(jobs, runtime) : [],
  ]);
  return { runtime, rows, sources };
}
