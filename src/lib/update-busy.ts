/**
 * Agent work running on the box right now, asked before an update stops it
 * (GitHub #1269). An update stops the OpenClaw gateway and restarts the setup
 * server; a sub-agent, an ACP run or a chat turn caught by that stop is killed
 * mid-task and the owner only hears "delegated task failed" afterwards.
 *
 * Counted: coding-agent runs that are live, and gateway sessions with a run
 * active or queued (`sessions.list` with `activeOnly`). A gateway that does not
 * answer (stopped, booting, or masked on a Hermes box) counts as no work: this
 * is a warning before a click, and it must never be the reason an update
 * cannot start.
 *
 * The same count holds every gateway stop of a running update back (see
 * `withGatewayStopHeldForAgentWork` in updater.ts), in two layers:
 *
 *  1. THE BUSY WAIT — up to `CLAWBOX_UPDATE_BUSY_WAIT_MS` (15 min by default)
 *     for the counted work to finish, with admission open, so the owner keeps
 *     chatting.
 *  2. THE DRAIN — then OpenClaw's own active-work fence, the one `openclaw
 *     gateway restart --safe` waits on, asked for as a stop: the gateway
 *     closes admission and reports when what it already admitted has settled,
 *     bounded like `--safe` (5 min). Only then is the gateway stopped.
 *
 * "Update anyway" (`ignoreBusy`) skips both: the stop is the plain one.
 */

import { monotonicNow } from "./monotonic-clock";

export interface ActiveAgentWork {
  /** Live coding-agent runs. */
  coding: number;
  /** Gateway sessions with a run active or queued. */
  agents: number;
  total: number;
}

/** How long the gateway gets to answer before it counts as idle. */
const GATEWAY_ASK_MS = 3_000;

export async function activeAgentWork(): Promise<ActiveAgentWork> {
  const [coding, agents] = await Promise.all([
    import("@/lib/coding-agent")
      .then((m) => m.runningCount())
      .catch(() => 0),
    import("@/lib/openclaw-gateway-ws")
      .then((m) => m.gatewayWsActiveSessions({ timeoutMs: GATEWAY_ASK_MS }))
      .then((r) => r.sessionKeys.length)
      .catch(() => 0),
  ]);
  return { coding, agents, total: coding + agents };
}

/** The busy wait's default bound: 15 minutes. */
export const UPDATE_BUSY_WAIT_DEFAULT_MS = 900_000;

/**
 * The drain's bound, OpenClaw's own: `gateway restart --safe` waits at most
 * five minutes for active work before it forces the restart.
 */
export const GATEWAY_DRAIN_MAX_MS = 300_000;

/** What the update screens are told while the runner holds a gateway stop back. */
export interface UpdateBusyWait {
  /** `waiting`: the busy wait (admission open); `draining`: the gateway's own fence (admission closed). */
  phase: "waiting" | "draining";
  /** How many runs are still active. */
  active: number;
  startedAt: number;
  /** The latest the update stops the gateway anyway: the wait's bound, plus the drain's on a step that drains after its wait. */
  until: number;
  /** How long until that latest stop, by the box's own clock at its last round (a viewer's clock may differ). */
  leftMs: number;
}

/**
 * `CLAWBOX_UPDATE_BUSY_WAIT_MS`: a whole number of milliseconds, 0 for "do not
 * wait". Anything else is the default — a typo must not turn the wait off.
 */
export function updateBusyWaitMs(env: Record<string, string | undefined> = process.env): number {
  const raw = env.CLAWBOX_UPDATE_BUSY_WAIT_MS?.trim();
  if (!raw || !/^\d+$/.test(raw)) return UPDATE_BUSY_WAIT_DEFAULT_MS;
  const ms = Number(raw);
  return Number.isSafeInteger(ms) ? ms : UPDATE_BUSY_WAIT_DEFAULT_MS;
}

/** "1 agent run" / "3 agent runs" — the runner's log and step detail, in English. */
export function describeAgentRuns(n: number): string {
  return `${n} agent run${n === 1 ? "" : "s"}`;
}

/** One line for the log: the total and what it is made of. */
export function describeAgentWork(work: ActiveAgentWork): string {
  const parts = [
    work.agents ? `${work.agents} chat/agent` : "",
    work.coding ? `${work.coding} coding-agent` : "",
  ].filter(Boolean);
  return `${describeAgentRuns(work.total)}${parts.length ? ` (${parts.join(", ")})` : ""}`;
}

interface Clock {
  /** Elapsed time against the bound: monotonic, so a boot-time clock step neither ends nor stretches a wait. */
  now?: () => number;
  /** The wall clock, for a time the gateway stamped (a drain lease's `expiresAtMs`). */
  wallNow?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const realSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export type BusyWaitOutcome =
  | { kind: "idle"; waitedMs: number }
  /** The owner chose "Update anyway" while it waited. */
  | { kind: "released"; work: ActiveAgentWork; waitedMs: number }
  /** The bound ran out with work still active: the update goes ahead anyway. */
  | { kind: "expired"; work: ActiveAgentWork; waitedMs: number };

export interface BusyWaitOptions extends Clock {
  maxMs: number;
  read: () => Promise<ActiveAgentWork>;
  /** True once the owner has chosen "Update anyway". */
  released?: () => boolean;
  /** Called on every round that still finds work. */
  onWaiting?: (work: ActiveAgentWork, waitedMs: number) => void;
  pollMs?: number;
}

/**
 * Wait until no agent work is active, the owner releases the wait, or `maxMs`
 * has passed. Asked first without waiting, so an idle box costs one read.
 */
export async function waitForAgentWork(options: BusyWaitOptions): Promise<BusyWaitOutcome> {
  const now = options.now ?? monotonicNow;
  const sleep = options.sleep ?? realSleep;
  const pollMs = options.pollMs ?? 10_000;
  const startedAt = now();
  for (;;) {
    const work = await options.read();
    const waitedMs = now() - startedAt;
    if (work.total === 0) return { kind: "idle", waitedMs };
    if (options.released?.()) return { kind: "released", work, waitedMs };
    if (waitedMs >= options.maxMs) return { kind: "expired", work, waitedMs };
    options.onWaiting?.(work, waitedMs);
    await sleepUnlessReleased(Math.min(pollMs, options.maxMs - waitedMs), sleep, options.released);
  }
}

/** Sleep in short slices so "Update anyway" is answered within a second or two. */
async function sleepUnlessReleased(ms: number, sleep: (ms: number) => Promise<void>, released?: () => boolean): Promise<void> {
  let left = Math.max(0, ms);
  while (left > 0) {
    if (released?.()) return;
    const slice = Math.min(left, 1_000);
    await sleep(slice);
    left -= slice;
  }
}

/** One gateway RPC; throws when the gateway does not answer or refuses. */
export type GatewayCall = (method: string, params: Record<string, unknown>) => Promise<Record<string, unknown>>;

/**
 * The drain's calls answer slower by design: with final chat writes or other
 * protected work pending, the core holds `gateway.suspend.status` (and
 * preparation) for up to 15 s before it answers. Cut shorter, a drain doing
 * exactly its job reads as a gateway that has gone away.
 */
const GATEWAY_SUSPEND_TIMEOUT_MS = 30_000;

/** The gateway's own WebSocket, imported when asked: this module is loaded with the updater at boot. */
export const gatewayCall: GatewayCall = async (method, params) => {
  const { gatewayWsCall } = await import("@/lib/openclaw-gateway-ws");
  return gatewayWsCall(method, params, {
    timeoutMs: method.startsWith("gateway.suspend.") ? GATEWAY_SUSPEND_TIMEOUT_MS : GATEWAY_ASK_MS,
  });
};

/**
 * Reopen admission on a gateway this update drained but did not stop (the step
 * failed before its stop, or never needed one). Best-effort and quiet: a
 * gateway that has since exited took its lease with it, and its successor
 * answers an id it never issued with a refusal that changes nothing.
 */
export async function resumeGatewayAdmission(suspensionId: string, call: GatewayCall = gatewayCall): Promise<void> {
  try {
    await call("gateway.suspend.resume", { suspensionId });
  } catch {
    /* gone, or not ours to resume */
  }
}

export type DrainOutcome =
  /** Everything admitted has settled; admission is closed until the lease is resumed or the gateway exits. */
  | { kind: "ready"; suspensionId: string; waitedMs: number }
  /** The owner chose "Update anyway" mid-drain. The lease is still held. */
  | { kind: "released"; suspensionId: string; active: number; waitedMs: number }
  /** The bound ran out with work still active. The lease is still held. */
  | { kind: "expired"; suspensionId: string; active: number; waitedMs: number }
  /**
   * No drain: the gateway did not answer, refused, or is a core without drain
   * mode. `suspensionId` is a lease taken before the drain broke off, which
   * may still be held: resume it once the stop is done.
   */
  | { kind: "unavailable"; reason: string; suspensionId?: string };

export interface DrainOptions extends Clock {
  call: GatewayCall;
  /** Stable for this one stop; the core renews a lease only for the same id. */
  requestId: string;
  maxMs: number;
  released?: () => boolean;
  onDraining?: (active: number, waitedMs: number) => void;
}

/** Renew a draining lease once less than this is left of its two minutes. */
const LEASE_RENEW_MARGIN_MS = 45_000;

/**
 * Transport failures in a row (a timeout, a dropped socket) a held drain rides
 * out before it decides the gateway has gone. One slow or lost answer is not a
 * gateway that exited, and ending the drain on it stops the gateway mid-drain.
 */
const DRAIN_TRANSPORT_FAILURES_TOLERATED = 3;

function drainState(answer: Record<string, unknown>): { status: string; suspensionId: string | null; active: number; retryAfterMs: number; expiresAtMs: number | null } {
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
  return {
    status: typeof answer.status === "string" ? answer.status : "",
    suspensionId: typeof answer.suspensionId === "string" && answer.suspensionId ? answer.suspensionId : null,
    active: Math.max(0, num(answer.activeCount) ?? 0),
    retryAfterMs: num(answer.retryAfterMs) ?? 5_000,
    expiresAtMs: num(answer.expiresAtMs),
  };
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Drain the gateway for a stop, through the core's cooperative-suspension
 * fence in drain mode (`gateway.suspend.prepare` with `drain: true` and
 * `terminalPolicy: "terminate"`, the documented form for a release update):
 * admission closes, what was admitted keeps running, and the lease turns
 * `ready` once it has all settled. Polled with `gateway.suspend.status` at the
 * pace the core asks for, renewed with the same request before its two minutes
 * run out, and bounded by `maxMs`.
 *
 * Never throws. A gateway that does not answer, a core that answers `busy`
 * (refuse-only: no drain mode, nothing held) or any refusal is `unavailable`,
 * and the caller stops the gateway exactly as it did before.
 */
export async function drainGatewayForStop(options: DrainOptions): Promise<DrainOutcome> {
  const now = options.now ?? monotonicNow;
  const wallNow = options.wallNow ?? Date.now;
  const sleep = options.sleep ?? realSleep;
  const params = { requestId: options.requestId, terminalPolicy: "terminate", drain: true };
  const startedAt = now();
  let state;
  try {
    state = drainState(await options.call("gateway.suspend.prepare", params));
  } catch (err) {
    return { kind: "unavailable", reason: errorText(err) };
  }
  if (!state.suspensionId || (state.status !== "ready" && state.status !== "draining")) {
    return { kind: "unavailable", reason: `the gateway answered "${state.status || "nothing"}" to a drain request` };
  }
  let suspensionId = state.suspensionId;
  let transportFailures = 0;
  for (;;) {
    const waitedMs = now() - startedAt;
    if (state.status === "ready") return { kind: "ready", suspensionId, waitedMs };
    if (options.released?.()) return { kind: "released", suspensionId, active: state.active, waitedMs };
    if (waitedMs >= options.maxMs) return { kind: "expired", suspensionId, active: state.active, waitedMs };
    options.onDraining?.(state.active, waitedMs);
    await sleepUnlessReleased(Math.min(Math.max(state.retryAfterMs, 1_000), 10_000, options.maxMs - waitedMs), sleep, options.released);
    // A sleep that ended at the bound sends no further call: one can take its whole timeout.
    if (options.released?.() || now() - startedAt >= options.maxMs) continue;
    const renew = state.expiresAtMs !== null && state.expiresAtMs - wallNow() < LEASE_RENEW_MARGIN_MS;
    try {
      const answer = await options.call(
        renew ? "gateway.suspend.prepare" : "gateway.suspend.status",
        renew ? params : { suspensionId },
      );
      const next = drainState(answer);
      if (next.status === "ready" || next.status === "draining") {
        state = { ...next, expiresAtMs: next.expiresAtMs ?? state.expiresAtMs };
        suspensionId = next.suspensionId ?? suspensionId;
      } else if (next.status === "running") {
        // The lease is gone (expired between polls): ask for it again.
        const again = drainState(await options.call("gateway.suspend.prepare", params));
        if (!again.suspensionId || (again.status !== "ready" && again.status !== "draining")) {
          return { kind: "unavailable", reason: `the drain lease lapsed and the gateway answered "${again.status || "nothing"}"` };
        }
        state = again;
        suspensionId = again.suspensionId;
      }
      transportFailures = 0;
    } catch (err) {
      // A retryable refusal keeps the drain going; so does a transport failure
      // or two. A gateway that keeps not answering has nothing left to drain
      // or to hold, and any other refusal ends the drain.
      if ((err as { code?: unknown }).code === "UNAVAILABLE") continue;
      if ((err as { name?: unknown }).name !== "GatewayRpcError" && ++transportFailures < DRAIN_TRANSPORT_FAILURES_TOLERATED) continue;
      return { kind: "unavailable", reason: errorText(err), suspensionId };
    }
  }
}
