// A connect the gateway refuses only because it is still booting, and the
// ladder both chat surfaces climb through it — and, past the connect, a call
// it refuses only because the AGENT behind it is still starting, with the
// bounded wait the chat's own on-load calls go through for that.
//
// Extracted from ChatPopup for the reason chat-reasoning.ts was ("so the gating
// is unit-testable without rendering the whole chat component") and for the
// repo's own "minimise JavaScript bundle size" rule: ChatApp — the full page at
// `/app/clawbox`, which is what a phone lands on — imported this predicate from
// ChatPopup and so dragged the mascot chat's entire import graph (chat cards,
// email batch, approvals, speech, tool events) into that route's chunk. The
// predicate is pure and has always had tests that need no component.

/**
 * The gateway's `details.reason` for a connect refused only because its startup
 * sidecars are still coming up (`GATEWAY_STARTUP_UNAVAILABLE_REASON` in the
 * core's `packages/gateway-protocol/src/startup-unavailable.ts`, v2026.9.3).
 */
const GATEWAY_STARTUP_UNAVAILABLE_REASON = "startup-sidecars";

/**
 * The full page's ladder, in the mascot chat's units: a restart is ten to
 * twenty seconds, so forty tries three seconds apart outlasts a slow one and
 * still ends.
 */
export const STARTING_RETRY_DELAY_MS = 3000;
export const STARTING_MAX_RETRIES = 40;

/** The fields of an `error` frame a client keeps, so a refusal can be judged on
 *  the gateway's own protocol rather than on its English. */
export interface GatewayRefusal {
  message?: string;
  code?: string;
  retryable?: boolean;
  details?: unknown;
}

/**
 * Build the rejection for an `ok: false` frame, carrying the structured fields
 * rather than dropping them for the message alone.
 */
export function gatewayFrameError(error: Record<string, unknown> | undefined): Error & GatewayRefusal {
  const err = new Error((error?.message as string) || "Request failed") as Error & GatewayRefusal;
  if (typeof error?.code === "string") err.code = error.code;
  if (typeof error?.retryable === "boolean") err.retryable = error.retryable;
  if (error && "details" in error) err.details = error.details;
  return err;
}

/**
 * Is this a connect the gateway refuses ONLY because it is not finished booting?
 *
 * The core answers that question in its own protocol, and this is its predicate
 * (`isRetryableGatewayStartupUnavailableError`, same file as the reason above):
 * `code === "UNAVAILABLE"` AND `retryable === true` AND
 * `details.reason === "startup-sidecars"`. All three are needed — the gateway
 * sends `UNAVAILABLE` for a Control-UI build mismatch (`retryable: false`) and
 * for an unsupported socket receiver too, and retrying either is a loop.
 *
 * The prose test is the FALLBACK, for a gateway too old to send a code (and
 * only then): it reads the sentence this build sends verbatim, "gateway
 * starting; retry shortly". It is anchored on that wording rather than on a
 * bare `starting`/`not ready`, because an unanchored match silently retries a
 * refusal that will never change — which is the failure the structured test
 * above exists to remove.
 */
export function isGatewayStartingRefusal(refusal: GatewayRefusal | string | undefined): boolean {
  const err: GatewayRefusal = typeof refusal === "string" ? { message: refusal } : refusal ?? {};
  const reason = (err.details as { reason?: unknown } | undefined)?.reason;
  if (typeof err.code === "string") {
    return err.code === "UNAVAILABLE"
      && err.retryable === true
      && reason === GATEWAY_STARTUP_UNAVAILABLE_REASON;
  }
  return /\bgateway (is )?starting\b|\bretry shortly\b|\bstartup (is )?pending\b/i.test(err.message ?? "");
}

/**
 * The code the core gives an agent whose database is still being inspected and
 * prepared after a start (`agent-database-inspection-pending`, reported under
 * `agentDatabases` on its health routes — docs `gateway/health`, v2026.10.7),
 * and the preparation half alongside it.
 */
const AGENT_STARTUP_PENDING_CODE = /^agent-database-(?:inspection|preparation)-pending$/;

/**
 * The sentence the core puts on a call it refuses for that reason, e.g.
 * "Agent main has not completed startup inspection and preparation … run
 * `openclaw doctor --fix`". Anchored on "has not completed", so an inspection
 * that FAILED — a refusal waiting will not change — is not read as one still
 * running.
 */
const AGENT_STARTUP_PENDING_TEXT = /\bhas not (?:yet )?completed (?:its )?startup inspection\b/i;

/** The fields one link of a rejection may carry, on itself or on its `details`. */
function refusalLinks(err: unknown): GatewayRefusal[] {
  if (typeof err === "string") return [{ message: err }];
  const links: GatewayRefusal[] = [];
  let current: unknown = err;
  // The harness adapter wraps the gateway's rejection as `cause`; four levels
  // is more than any caller nests, and the bound keeps a cyclic cause finite.
  for (let depth = 0; depth < 4 && current && typeof current === "object"; depth++) {
    links.push(current as GatewayRefusal);
    current = (current as { cause?: unknown }).cause;
  }
  return links;
}

function isAgentStartupPending(refusal: GatewayRefusal): boolean {
  const details = refusal.details as { code?: unknown; reason?: unknown } | null | undefined;
  const codes = [refusal.code, details?.code, details?.reason];
  if (codes.some((code) => typeof code === "string" && AGENT_STARTUP_PENDING_CODE.test(code))) return true;
  return typeof refusal.message === "string" && AGENT_STARTUP_PENDING_TEXT.test(refusal.message);
}

/**
 * Was this call refused only because the gateway, or the agent behind it, has
 * not finished starting?
 *
 * Right after a restart the socket is back before the agent is: the gateway
 * answers its hello and serves healthy agents while each agent's database is
 * still inspected and prepared, and a call for one of those agents is refused
 * with the core's "has not completed startup inspection and preparation" (which
 * ends by suggesting `openclaw doctor --fix` — advice for a refusal that does
 * not clear, not for the few seconds every restart passes through). The
 * gateway's own startup refusal counts too: same state, one step earlier.
 *
 * Walks `cause`, because the harness adapter wraps the frame's rejection.
 * `retryable: false` is deliberately not a veto here: the code and the
 * sentence both say "still running", and the wait that acts on this answer is
 * bounded, so a refusal that never clears still ends — quietly, and once.
 */
export function isAgentStartingRefusal(err: unknown): boolean {
  return refusalLinks(err).some((link) => isAgentStartupPending(link) || isGatewayStartingRefusal(link));
}

/**
 * The core's refusal of a `chat.send` whose session it was preparing while the
 * config or the session store changed under it (pinned core 2026.12.6,
 * `chat-send-handler` and `session-accessor`): "Session preparation changed;
 * retry." and, for a session that did not exist yet, "The original absent
 * session no longer has its prepared creation source"; and, when the change
 * reaches the session store first, its "Session access facts are unavailable;
 * retry after session storage is ready." (not its "after an uncertain write;
 * restart the Gateway" form, which asking again does not clear). All are said
 * before the turn is admitted, and the same request asked again is taken. A trial box's
 * first chat met them every time: its opener goes out the moment ClawBox AI is
 * ready, which is the moment the claim's defaults start writing openclaw.json
 * (TASK-3510).
 *
 * Three claims showed three of these wordings, so the list also holds the
 * other checks the same preparation makes on a state it captured itself and a
 * second ask captures anew: "Session storage changed while starting work",
 * "Chat session freshness was not prepared; retry." and the session store's
 * "Session creation publication owner / sharing acquisition is no longer
 * current". And the session-mutation check's own "session changed before
 * chat.send; retry the request" (`SESSION_MUTATION_AUTHORIZATION_CHANGED`,
 * raised while the send's authority is resolved, before the turn exists): a new
 * box's first chat met it when the owner sent at once, while the chat's own
 * model pick and the setup's config writes landed (TASK-3710), and the message
 * was never answered. Left out on purpose, because asking the same request again does
 * not change them: 'Session "<key>" changed / was deleted while starting
 * work' (the caller's own expectation is stale) and "Session routing changed".
 */
const SESSION_PREPARATION_CHANGED_TEXT = /\bSession preparation changed; retry\b|\bno longer has its prepared creation source\b|\bSession access facts are unavailable; retry after session storage is ready\b|\bSession storage changed while starting work\b|\bChat session freshness was not prepared; retry\b|\bSession (?:creation publication owner|sharing acquisition) is no longer current\b|\bsession changed before chat\.send; retry the request\b/i;

/** Was this `chat.send` refused only because its session's preparation changed under it? Walks `cause`. */
export function isSessionPreparationRefusal(err: unknown): boolean {
  return refusalLinks(err).some((link) => typeof link.message === "string" && SESSION_PREPARATION_CHANGED_TEXT.test(link.message));
}

/**
 * The core's refusal of a `chat.send` that reached a gateway already on its way
 * down (pinned core 2026.12.6: `workAdmissionUnavailableError` in
 * `server-methods`, `respondChatSendAdmissionError` in `chat-send-handler`).
 * Said before the turn is taken, and the same for every try on this socket: the
 * next hello is what changes it. Code first, then the reason or the wording.
 * A send cut while it was being prepared carries the core's own error instead:
 * its `GatewayDrainingError`, or its restart abort.
 */
const GATEWAY_RESTARTING_REASON = "gateway-restarting";
const GATEWAY_RESTARTING_TEXT = /\bunavailable during gateway restart\b|\bGateway is restarting; retry after reconnecting\b|\bGateway is restarting\. Please try again shortly\b|\bGateway is shutting down\. Please try again once it is back online\b|\bagent run aborted for restart\b/i;

export function isGatewayRestartingRefusal(err: unknown): boolean {
  return refusalLinks(err).some((link) => link.code === "UNAVAILABLE"
    && ((link.details as { reason?: unknown } | null | undefined)?.reason === GATEWAY_RESTARTING_REASON
      || GATEWAY_RESTARTING_TEXT.test(link.message ?? "")));
}

/**
 * The same moment one step later: the send was let in and its admission closed
 * under it. It does not name the restart, so it is asked again on the ordinary
 * waits, and the next answer (the refusal above, or the closed socket) says.
 * All are checks the core makes before it dispatches the turn; one that had
 * already stored the message answers the same key with how that stands. The
 * core's code for them is the step's (INVALID_REQUEST while it reads the
 * attachments, UNAVAILABLE after), so either counts.
 */
const ADMISSION_ENDED_TEXT = /\bChat input actor admission ended\b|\bChat admission ended or was cancelled; submit a new turn\b|\bChat source preparation custody ended\b|\bPending input ownership ended; submit a new turn to continue\b|\bgateway root work continuation is no longer active\b|\bChat input is being admitted; retry the same request\b/i;

function isAdmissionEndedRefusal(err: unknown): boolean {
  return refusalLinks(err).some((link) => (link.code === "UNAVAILABLE" || link.code === "INVALID_REQUEST") && ADMISSION_ENDED_TEXT.test(link.message ?? ""));
}

/**
 * The `chat` event the core broadcasts beside either refusal (its text, no
 * code) or beside a send the restart cancelled. While the send itself is still
 * unanswered, that answer decides, and this frame ends nothing.
 */
export function isRestartTwin(payload: Record<string, unknown>): boolean {
  if (payload.state === "aborted") return payload.stopReason === "restart";
  const text = typeof payload.errorMessage === "string" ? payload.errorMessage : "";
  return payload.state === "error" && (GATEWAY_RESTARTING_TEXT.test(text) || ADMISSION_ENDED_TEXT.test(text));
}

/** The close code of a socket the gateway ends because it restarts ("service restart"). */
export const SERVICE_RESTART_CLOSE_CODE = 1012;

/** Did the socket go before this call was answered (or before it was sent)? Both chats' own words for it. */
export function isConnectionLost(err: unknown): boolean {
  return refusalLinks(err).some((link) => /^(?:not connected|connection restarted)$/i.test(link.message ?? ""));
}

/** A resend the core refuses because it had taken the message and the restart cancelled it. */
export function isInputCancelledRefusal(err: unknown): boolean {
  return refusalLinks(err).some((link) => (link.details as { reason?: unknown } | null | undefined)?.reason === "chat-input-cancelled");
}

/**
 * May a send whose socket closed before the ack go out again under its key?
 *
 * Only a message for the agent. The core stores it as `<key>:user` before any
 * agent work and looks that row up when the key comes back, after a restart too
 * (`readChatSendRetryComparison`), so the second ask never starts a second run.
 * A text command (the core's own test: it starts with "/") is run without that
 * row, and the core's memory of the key dies with the process.
 */
export function canResendUnacknowledged(text: string): boolean {
  return !text.trim().startsWith("/");
}

/** The gateway never came back for a send that waited for it. The sentence is the chats' own for a queued one. */
export class UndeliveredSendError extends Error {
  constructor() {
    super("Could not deliver 1 queued message — gateway is unreachable.");
    this.name = "UndeliveredSendError";
  }
}

/** Longer than any reconnect ladder: the end of a wait for a gateway that refuses as restarting and never does. */
const RECONNECT_WAIT_MS = 10 * 60_000;

/** The sends waiting for the next hello, in either chat. */
export class ReconnectWaits {
  private readonly waiting = new Set<(err?: Error) => void>();
  /** Given up since the last hello: a send that only now learns its socket went must not wait for nothing. */
  private lost: Error | undefined;

  /** Resolves on the next hello; rejects when `signal` fires or the chat gives the gateway up. */
  next(signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) { reject(abortError()); return; }
      if (this.lost) { reject(this.lost); return; }
      const settle = (err?: Error) => {
        clearTimeout(timer);
        this.waiting.delete(settle);
        signal?.removeEventListener("abort", onAbort);
        if (err) reject(err); else resolve();
      };
      const onAbort = () => settle(abortError());
      const timer = setTimeout(() => settle(new UndeliveredSendError()), RECONNECT_WAIT_MS);
      signal?.addEventListener("abort", onAbort, { once: true });
      this.waiting.add(settle);
    });
  }

  settle(err?: Error): void {
    this.lost = err;
    for (const settle of [...this.waiting]) settle(err);
  }
}

/**
 * The waits between tries while the agent starts; the last one repeats. A
 * restart's agent is usually ready within seconds, so the first try back is
 * soon, and a slow one is not asked every second for two minutes.
 */
export const AGENT_STARTING_RETRY_DELAYS_MS: readonly number[] = [1_000, 2_000, 4_000, 8_000, 15_000];

/**
 * How long a call waits for a starting agent before it says so. A measured
 * restart is ten to twenty seconds; two minutes outlasts a slow one on a busy
 * box and still ends.
 */
export const AGENT_STARTING_DEADLINE_MS = 120_000;

/** A call that was still refused as "starting" when its wait ran out. `cause` is the last refusal. */
export class AgentStartingTimeoutError extends Error {
  constructor(
    readonly attempts: number,
    readonly cause?: unknown,
  ) {
    super(`still starting after ${attempts} attempt${attempts === 1 ? "" : "s"}`);
    this.name = "AgentStartingTimeoutError";
  }
}

function abortError(): Error {
  const err = new Error("Called off.");
  err.name = "AbortError";
  return err;
}

/** Wait `ms`, or reject the moment `signal` fires. */
function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(abortError()); return; }
    const onAbort = () => { clearTimeout(timer); reject(abortError()); };
    const timer = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** How many restarts or drops one call waits out before it is given back as failed. */
const MAX_RESTARTS_PER_CALL = 5;

export interface AgentStartingRetryOptions {
  /** Ends the wait (rejecting with an `AbortError`) — a newer call, a new socket, an unmount. */
  signal?: AbortSignal;
  delaysMs?: readonly number[];
  deadlineMs?: number;
  /** Called before each wait; `attempt` is the one just refused (1-based). */
  onWaiting?: (info: { attempt: number; delayMs: number }) => void;
  /**
   * For a `chat.send`: resolves on the next hello. Given, a call refused because
   * the gateway is going down waits for that and is asked once more, and so is
   * one whose socket closed before the answer when `resendLost` allows it.
   * `resendLost: false` (a command) is not asked again either way.
   */
  reconnected?: (signal?: AbortSignal) => Promise<void>;
  resendLost?: boolean;
  /** Injected for tests; `Date.now` otherwise. */
  now?: () => number;
  /** Injected for tests; a real timer otherwise. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/**
 * Run `attempt` until it answers, retrying only while the agent is starting
 * (or a turn's session preparation changed under it: `isSessionPreparationRefusal`).
 *
 * Any other failure is the caller's, at once and unchanged — a wait cannot fix
 * it and the caller already knows what to say about it. A refusal still
 * "starting" when the next wait would cross `deadlineMs` ends as an
 * `AgentStartingTimeoutError` carrying it; `signal` ends the wait as an
 * `AbortError`, which is nobody's failure to show. A restart (`reconnected`)
 * starts the deadline again: the wait for the hello is not the agent's.
 */
export async function retryWhileAgentStarting<T>(
  attempt: () => Promise<T>,
  opts: AgentStartingRetryOptions = {},
): Promise<T> {
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? abortableSleep;
  const delays = opts.delaysMs && opts.delaysMs.length > 0 ? opts.delaysMs : AGENT_STARTING_RETRY_DELAYS_MS;
  const deadlineMs = opts.deadlineMs ?? AGENT_STARTING_DEADLINE_MS;
  let started = now();
  let restarts = 0;
  for (let attempts = 1; ; attempts++) {
    if (opts.signal?.aborted) throw abortError();
    try {
      return await attempt();
    } catch (err) {
      if (opts.signal?.aborted) throw abortError();
      // Nor a command after a restart refusal: on a shared box the relay may
      // already have run the reset a typed `/new …` starts with.
      // Bounded: a gateway that comes back only to drop the call again would
      // hold this turn, and all that is queued behind it, for ever.
      if (opts.reconnected && restarts < MAX_RESTARTS_PER_CALL && ((opts.resendLost !== false && isGatewayRestartingRefusal(err)) || (opts.resendLost && isConnectionLost(err)))) {
        opts.onWaiting?.({ attempt: attempts, delayMs: 0 });
        await opts.reconnected(opts.signal);
        started = now();
        restarts++;
        continue;
      }
      if (!isAgentStartingRefusal(err) && !isSessionPreparationRefusal(err)
        && !(opts.reconnected && opts.resendLost !== false && isAdmissionEndedRefusal(err))) throw err;
      const delayMs = delays[Math.min(attempts - 1, delays.length - 1)];
      if (now() - started + delayMs > deadlineMs) throw new AgentStartingTimeoutError(attempts, err);
      opts.onWaiting?.({ attempt: attempts, delayMs });
      await sleep(delayMs, opts.signal);
    }
  }
}
