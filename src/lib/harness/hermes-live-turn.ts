/**
 * Hermes turns that outlive the request that started them.
 *
 * THE BUG THIS EXISTS FOR (TASK-2117): on Hermes, reloading the chat while the
 * agent was answering cut the answer off and wrote "Stopped." into the
 * transcript, every time. The chat route handed `request.signal` to the turn,
 * and that signal fires for ANY end of the browser's connection — F5, a window
 * reload, a laptop lid — not only for the owner's Stop. The route could not tell
 * the two apart, so it treated every reload as a Stop.
 *
 * OpenClaw never had the problem because its turns live in the gateway, not in
 * a browser request: the page sends `chat.send`, the run belongs to the gateway,
 * and a reloaded page reads the history and hears the rest of the run on its new
 * socket. Only `chat.abort` ends a run early. This module gives the Hermes route
 * the same shape inside the one server process:
 *
 *   - a turn is registered under its transcript key and carries its OWN abort
 *     controller, which only {@link stopLiveTurns} — the owner's Stop — fires;
 *   - every frame the route streams is kept in a replay log, so a page that
 *     reloads mid-answer can re-attach and see what it missed, then hear the
 *     rest live;
 *   - the browser's connection is just a listener: when it goes, it stops
 *     listening and the turn goes on to record its answer.
 *
 * In memory only, and that is the right size for it: a turn that is running is
 * a turn this process is running, so a restart of the server ends both together
 * and the durable transcript (which records the question before the turn starts
 * and the answer when it ends) is what the next page load reads.
 *
 * On `globalThis` so every route bundle of this one server process — the chat
 * route that runs the turn, the history route that reports it, the stop that
 * ends it — reads the same registry.
 *
 * SERVER ONLY.
 */

/** One server-sent event as the chat route writes it: a name and a JSON body. */
export interface LiveTurnFrame {
  readonly event: string;
  readonly data: unknown;
}

/** A frame, or `null` once the turn has ended and nothing more will come. */
type Listener = (frame: LiveTurnFrame | null) => void;

interface LiveTurnState {
  readonly id: string;
  readonly sessionKey: string;
  /** When the route began it — which of two running turns is the newer. */
  readonly startedAt: number;
  /** What a Stop fires; a new one after a Stop Hermes did not confirm. */
  controller: AbortController;
  /** See {@link LiveTurn.cleared}. */
  cleared: boolean;
  /** See {@link LiveTurn.callerSpeaks}. */
  readonly callerSpeaks: boolean;
  readonly frames: LiveTurnFrame[];
  readonly listeners: Set<Listener>;
  ended: boolean;
  readonly settled: Promise<void>;
  resolveSettled: () => void;
}

/** The handle the route runs a turn through. */
export interface LiveTurn {
  readonly id: string;
  /** When the turn began (epoch ms): a file its reply names is the member's only if written since (TASK-2516). */
  readonly startedAt: number;
  /** The page speaks this turn's answer itself (a voice call): the route makes no clip of it. */
  readonly callerSpeaks: boolean;
  /** Fires on the owner's Stop and on nothing else. */
  readonly signal: AbortSignal;
  /**
   * Hermes did not confirm the Stop (TASK-4293): as far as anyone knows the turn
   * still runs, so it is running again, and the next Stop fires the signal given
   * back.
   */
  stopUnconfirmed(): AbortSignal;
  /**
   * Its conversation was cleared or deleted. A turn whose Stop Hermes did not
   * confirm outlives that, and must not write the conversation back.
   */
  readonly cleared: boolean;
  /** Forward a frame to everyone attached, and keep it for whoever attaches later. */
  emit(event: string, data: unknown): void;
  /** The turn is over. Idempotent; every attached stream is closed. */
  end(): void;
  /** Attach a listener; see {@link attachLiveTurn}. */
  attach(listener: Listener): () => void;
}

/**
 * How long an ENDED turn is kept for a late re-attach.
 *
 * A page that read the history while the turn was live and asks to attach a
 * moment after it ended must still be handed the ending — otherwise it would be
 * left drawing "thinking" over a turn whose answer is already on disk. A minute
 * is far beyond that window and still small: the log holds one turn's text.
 */
export const ENDED_TURN_RETENTION_MS = 60_000;

/**
 * How long a Stop waits for the turn to write down that it was stopped.
 *
 * The stopped turn records what was streamed and the "Stopped." marker on its
 * way out, once Hermes confirmed it (`STOP_CONFIRM_TIMEOUT_MS`, which this has
 * to outlast), and a caller that deletes the conversation right after stopping
 * it (closing a chat tab) must not have that write land on the deleted transcript
 * afterwards. Bounded, because a turn wedged inside its transport must not hold
 * the owner's Stop hostage; the abort has already been delivered either way.
 */
export const STOP_SETTLE_TIMEOUT_MS = 7_000;

/**
 * How long a Stop for a turn that has not reached the registry yet is held for
 * it. The page's Stop and its request race: an owner who sends and stops at
 * once can have the Stop arrive while the request is still being validated, and
 * the old route stopped that turn (the request's own signal fired). Matched by
 * the turn id the page sent, so it can never stop the NEXT message instead.
 */
export const EARLY_STOP_RETENTION_MS = 60_000;

const STATE_KEY = Symbol.for("clawbox.hermes.live-turns");

interface Registry {
  readonly turns: Map<string, LiveTurnState[]>;
  /** `<sessionKey>\n<turnId>` → when the early Stop stops counting. */
  readonly earlyStops: Map<string, number>;
  /** `<sessionKey>\n<turnId>` → the request about to begin that turn, see {@link claimTurn}. */
  readonly claims: Map<string, Promise<void>>;
  /** What each conversation took already, see {@link noteTaken}. */
  readonly taken: Set<string>;
}

function shared(): Registry {
  const holder = globalThis as unknown as Record<symbol, Registry | undefined>;
  let current = holder[STATE_KEY];
  if (!current) {
    current = { turns: new Map(), earlyStops: new Map(), claims: new Map(), taken: new Set() };
    holder[STATE_KEY] = current;
  }
  return current;
}

function registry(): Map<string, LiveTurnState[]> {
  return shared().turns;
}

function earlyStopKey(sessionKey: string, turnId: string): string {
  return `${sessionKey}\n${turnId}`;
}

/**
 * At most this many early Stops are held at once. Each is a Stop that named a
 * turn the box had not seen yet, and nearly all are spent within a second; the
 * cap only bounds what a page that kept stopping turns it never sent can leave.
 */
const MAX_EARLY_STOPS = 64;

function pruneEarlyStops(now: number): void {
  const { earlyStops } = shared();
  for (const [key, until] of earlyStops) {
    if (until <= now) earlyStops.delete(key);
  }
  // Oldest first, in insertion order.
  for (const key of earlyStops.keys()) {
    if (earlyStops.size <= MAX_EARLY_STOPS) break;
    earlyStops.delete(key);
  }
}

/** How many taken messages are remembered at once, the oldest forgotten first. */
const MAX_TAKEN = 2_000;

/**
 * Remember that a conversation took the message a page sent as `id`, so a page
 * that sends it again after a dropped connection does not run it twice
 * (TASK-3965). The transcript says so too, and across a restart; this holds
 * where it cannot: its write failed, it was trimmed, or it was cleared since.
 */
export function noteTaken(sessionKey: string, id: string): void {
  const { taken } = shared();
  if (taken.size >= MAX_TAKEN) taken.delete(taken.values().next().value as string);
  taken.add(`${sessionKey}\n${id}`);
}

/** Whether {@link noteTaken} remembers this message. */
export function wasTaken(sessionKey: string, id: string): boolean {
  return shared().taken.has(`${sessionKey}\n${id}`);
}

/** Take (and spend) an early Stop for this turn, if one is waiting for it. */
function takeEarlyStop(sessionKey: string, turnId: string, now: number): boolean {
  const { earlyStops } = shared();
  pruneEarlyStops(now);
  const key = earlyStopKey(sessionKey, turnId);
  const waiting = earlyStops.has(key);
  earlyStops.delete(key);
  return waiting;
}

function newTurnId(): string {
  return globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

function forget(state: LiveTurnState): void {
  const turns = registry().get(state.sessionKey);
  if (!turns) return;
  const left = turns.filter((turn) => turn !== state);
  if (left.length) registry().set(state.sessionKey, left);
  else registry().delete(state.sessionKey);
}

/**
 * Hand `listener` everything the turn has said so far, then — if it is still
 * running — everything it says from now on. Synchronous on purpose: the replay
 * and the subscription happen in one step, so no frame can fall between them.
 * An ended turn replays and then reports its end at once.
 */
function attach(state: LiveTurnState, listener: Listener): () => void {
  for (const frame of state.frames) listener(frame);
  if (state.ended) {
    listener(null);
    return () => {};
  }
  state.listeners.add(listener);
  return () => {
    state.listeners.delete(listener);
  };
}

/**
 * Register a turn under the transcript it is recorded in.
 *
 * More than one turn can run under the same key — a second message sent while
 * the first is still answering — and each keeps its own log. A re-attaching
 * page is handed the newest; for a Stop see {@link stopLiveTurns}.
 *
 * `turnId` is the id the page sent the turn with. A Stop that named it before
 * the turn got here (see {@link EARLY_STOP_RETENTION_MS}) aborts it at once.
 */
export function beginLiveTurn(sessionKey: string, opts: { turnId?: string; now?: number; callerSpeaks?: boolean } = {}): LiveTurn {
  let resolveSettled: () => void = () => {};
  const settled = new Promise<void>((resolve) => {
    resolveSettled = resolve;
  });
  const state: LiveTurnState = {
    id: opts.turnId || newTurnId(),
    sessionKey,
    startedAt: opts.now ?? Date.now(),
    controller: new AbortController(),
    cleared: false,
    callerSpeaks: opts.callerSpeaks === true,
    frames: [],
    listeners: new Set(),
    ended: false,
    settled,
    resolveSettled,
  };
  registry().set(sessionKey, [...(registry().get(sessionKey) ?? []), state]);
  if (opts.turnId && takeEarlyStop(sessionKey, opts.turnId, opts.now ?? Date.now())) {
    state.controller.abort();
  }
  return {
    id: state.id,
    startedAt: state.startedAt,
    callerSpeaks: state.callerSpeaks,
    get signal() {
      return state.controller.signal;
    },
    stopUnconfirmed() {
      state.controller = new AbortController();
      return state.controller.signal;
    },
    get cleared() {
      return state.cleared;
    },
    emit(event, data) {
      if (state.ended) return;
      const frame: LiveTurnFrame = { event, data };
      // The replay keeps the answer as ONE delta, however many fragments it
      // arrived in: a re-attaching page only needs the text so far, and a long
      // answer streamed token by token would otherwise be thousands of frames.
      // Only RUNS of deltas merge, so a tool step still lands where it happened.
      // A status line is only ever the latest one — the caption under the
      // thread — so a run of those keeps its last.
      const last = state.frames[state.frames.length - 1];
      const chunk = event === "delta" ? deltaText(data) : null;
      if (chunk !== null && last?.event === "delta") {
        state.frames[state.frames.length - 1] = { event: "delta", data: { text: `${deltaText(last.data) ?? ""}${chunk}` } };
      } else if (event === "status" && last?.event === "status") {
        state.frames[state.frames.length - 1] = frame;
      } else {
        state.frames.push(frame);
      }
      for (const listener of [...state.listeners]) {
        try {
          listener(frame);
        } catch {
          /* one dead listener must not cost the others their frame */
        }
      }
    },
    end() {
      if (state.ended) return;
      state.ended = true;
      const listeners = [...state.listeners];
      state.listeners.clear();
      for (const listener of listeners) {
        try {
          listener(null);
        } catch {
          /* the stream was already gone */
        }
      }
      state.resolveSettled();
      const timer = setTimeout(() => forget(state), ENDED_TURN_RETENTION_MS);
      (timer as { unref?: () => void }).unref?.();
    },
    attach(listener) {
      return attach(state, listener);
    },
  };
}

function deltaText(data: unknown): string | null {
  const text = (data as { text?: unknown } | null)?.text;
  return typeof text === "string" ? text : null;
}

/** The turn a re-attaching page should follow: the newest running one, the chat's own before a voice call's, else the newest kept. With `turnId`, only that one. */
function latest(sessionKey: string, turnId?: string): LiveTurnState | null {
  const turns = (registry().get(sessionKey) ?? []).filter((turn) => !turnId || turn.id === turnId);
  const running = turns.filter((turn) => !turn.ended);
  return running.findLast((turn) => !turn.callerSpeaks) ?? running.at(-1) ?? turns.at(-1) ?? null;
}

/**
 * Whether a turn is still running under this transcript key — one a page
 * should follow. A turn the owner has already STOPPED is not, even while it is
 * still writing its ending down: the page that pressed Stop has drawn the stop,
 * and following the turn again would paint whatever it settled under it.
 * With `turnId`, whether it is that turn.
 */
export function hasLiveTurn(sessionKey: string, turnId?: string): boolean {
  return (registry().get(sessionKey) ?? []).some((turn) => !turn.ended && !turn.controller.signal.aborted && (!turnId || turn.id === turnId));
}

/**
 * Every conversation with a turn running right now, the newest-started first.
 *
 * What a tool call from Hermes has no other way to say: the MCP server is one
 * shared process called with no session id, so when the assistant starts a
 * coding run, the turn running in a ClawBox chat at that moment is the best
 * evidence of which chat asked (src/lib/coding-agent-notify.ts). A turn the
 * owner has stopped is not running, as in {@link hasLiveTurn}. `turnId` and
 * `startedAt` are the newest one's, the turn {@link liveTurnActivity} describes.
 */
export function liveTurnKeys(): Array<{ sessionKey: string; startedAt: number; turnId: string }> {
  const out: Array<{ sessionKey: string; startedAt: number; turnId: string }> = [];
  for (const [sessionKey, turns] of registry()) {
    const running = turns.filter((turn) => !turn.ended && !turn.controller.signal.aborted);
    if (running.length === 0) continue;
    const newest = running.reduce((best, turn) => (turn.startedAt >= best.startedAt ? turn : best));
    out.push({ sessionKey, startedAt: newest.startedAt, turnId: newest.id });
  }
  return out.sort((a, b) => b.startedAt - a.startedAt);
}

/** Every conversation with a turn that was stopped and is still kept (ENDED_TURN_RETENTION_MS): a tool call of it can still be on its way. */
export function stoppedTurnKeys(): string[] {
  return [...registry()].filter(([, turns]) => turns.some((turn) => turn.controller.signal.aborted)).map(([sessionKey]) => sessionKey);
}

/**
 * The conversations whose turn has a call to a tool named like `tool` out right
 * now: Hermes said it begins (a `tool` frame) and has not said it ended. A turn
 * that was stopped meanwhile counts as long as it is kept, as in
 * {@link stoppedTurnKeys}.
 */
export function turnsCalling(tool: RegExp): string[] {
  const calling = (turn: LiveTurnState) => {
    if (turn.ended && !turn.controller.signal.aborted) return false;
    const out = new Set<unknown>();
    for (const frame of turn.frames) {
      if (frame.event !== "tool") continue;
      const { phase, id, name } = (frame.data ?? {}) as { phase?: unknown; id?: unknown; name?: unknown };
      if (phase === "result") out.delete(id);
      else if (tool.test(String(name))) out.add(id);
    }
    return out.size > 0;
  };
  return [...registry()].filter(([, turns]) => turns.some(calling)).map(([sessionKey]) => sessionKey);
}

/**
 * The running turns in which Hermes said that a tool named like `tool` begins
 * under this mark (a `tool` frame) and has not said that it ended. The mark is
 * taken off with that: it answers for one request.
 */
export function claimToolCall(tool: RegExp, mark: string): Array<{ sessionKey: string; turnId: string }> {
  const claimed: Array<{ sessionKey: string; turnId: string }> = [];
  for (const [sessionKey, turns] of registry()) {
    for (const turn of turns) {
      if (turn.ended || turn.controller.signal.aborted) continue;
      const calls = turn.frames.filter((frame) => frame.event === "tool").map((frame) => frame.data as { phase?: string; id?: string; name?: string; mark?: string });
      const at = calls.findIndex((call) => call.mark === mark && tool.test(String(call.name)));
      if (at < 0) continue;
      delete calls[at].mark;
      if (!calls.slice(at).some((call) => call.phase === "result" && call.id === calls[at].id)) claimed.push({ sessionKey, turnId: turn.id });
    }
  }
  return claimed;
}

/**
 * What the newest running turn under `sessionKey` is doing: its latest
 * `status` or `tool` frame, or null when it has said neither (or nothing is
 * running). For the Live activity view (src/lib/live-activity.ts). Read-only:
 * it attaches no listener and stops nothing.
 */
export function liveTurnActivity(sessionKey: string): LiveTurnFrame | null {
  const running = (registry().get(sessionKey) ?? []).filter((turn) => !turn.ended && !turn.controller.signal.aborted);
  const newest = running.reduce<LiveTurnState | null>((best, turn) => (!best || turn.startedAt >= best.startedAt ? turn : best), null);
  if (!newest) return null;
  for (let i = newest.frames.length - 1; i >= 0; i -= 1) {
    const frame = newest.frames[i];
    if (frame.event === "status" || frame.event === "tool") return frame;
  }
  return null;
}

/**
 * Resolves once no turn is running under `sessionKey` — at once when none is.
 * A turn begun while it waits is waited for too. No bound of its own: race it.
 */
export async function whenLiveTurnsSettle(sessionKey: string): Promise<void> {
  for (;;) {
    const running = (registry().get(sessionKey) ?? []).filter((turn) => !turn.ended);
    if (running.length === 0) return;
    await Promise.all(running.map((turn) => turn.settled));
  }
}

/**
 * Hold a Stop for the turn it names, which has not reached the registry yet;
 * nothing that is running is touched (see {@link EARLY_STOP_RETENTION_MS}).
 */
export function holdEarlyStop(sessionKey: string, turnId: string, now: number = Date.now()): void {
  if ((registry().get(sessionKey) ?? []).some((turn) => turn.id === turnId)) return;
  shared().earlyStops.set(earlyStopKey(sessionKey, turnId), now + EARLY_STOP_RETENTION_MS);
  pruneEarlyStops(now);
}

/**
 * The owner's Stop: abort every running turn under `sessionKey` and wait —
 * boundedly — for each to finish writing its own ending down. Returns how many
 * stopped, not counting an answer that was finished first, and how many Hermes
 * did not confirm: still running, or ended in an error, the connection to
 * Hermes lost.
 *
 * `turnId` names the turn the page that pressed Stop had sent; while it runs,
 * it alone is stopped. When no turn by that id has reached the registry yet,
 * the Stop is held for it instead of being lost (see
 * {@link EARLY_STOP_RETENTION_MS}), and what else runs under the key is
 * stopped, a voice call's turn excepted. With `onlyNamed` the caller may end no
 * other turn under this key.
 */
export async function stopLiveTurns(
  sessionKey: string,
  opts: { turnId?: string; onlyNamed?: boolean; clearing?: boolean; waitMs?: number; now?: number } = {},
): Promise<{ stopped: number; unconfirmed: number }> {
  const turns = (registry().get(sessionKey) ?? []).filter((turn) => !turn.ended);
  if (opts.turnId) holdEarlyStop(sessionKey, opts.turnId, opts.now);
  const named = turns.filter((turn) => turn.id === opts.turnId);
  const running = named.length || opts.onlyNamed ? named : turns.filter((turn) => !opts.turnId || !turn.callerSpeaks);
  if (!running.length) return { stopped: 0, unconfirmed: 0 };
  const waitMs = opts.waitMs ?? STOP_SETTLE_TIMEOUT_MS;
  for (const turn of running) {
    if (opts.clearing) turn.cleared = true;
    turn.controller.abort();
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    Promise.all(running.map((turn) => turn.settled)),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, waitMs);
    }),
  ]);
  if (timer) clearTimeout(timer);
  const unconfirmed = running.filter((turn) => !turn.ended || turn.frames.at(-1)?.event === "error").length;
  const answered = running.filter((turn) => turn.ended && turn.frames.at(-1)?.event === "done").length;
  return { stopped: running.length - unconfirmed - answered, unconfirmed };
}

/** The response headers every streamed turn is sent with. */
export const LIVE_TURN_STREAM_HEADERS: Readonly<Record<string, string>> = {
  "content-type": "text/event-stream; charset=utf-8",
  "cache-control": "no-cache, no-transform",
  connection: "keep-alive",
  // Nginx and friends buffer a proxied response by default, which would hold
  // every fragment until the turn ended and undo the whole point.
  "x-accel-buffering": "no",
};

/** How often a stream opened on a person's session asks whether that session still holds. */
export const LIVE_TURN_SESSION_RECHECK_MS = 5_000;

/** Who may go on listening: see {@link liveTurnResponse}. */
export interface LiveTurnListenerOptions {
  /**
   * Whether the session the stream was opened on is still accepted — false once
   * its cookie has expired or been revoked. Absent for a caller with no session
   * to run out (the assistant's bearer).
   */
  readonly stillSignedIn?: () => Promise<boolean>;
  /**
   * The session was already refused when the stream was asked for (TASK-3791):
   * the stream ends at once and is never attached, as a watched one ends once
   * its session no longer holds.
   */
  readonly refused?: boolean;
  /** Tests shorten it. */
  readonly recheckMs?: number;
}

/**
 * A server-sent-event response that follows a turn until it ends.
 *
 * `subscribe` is handed the listener and returns the detach. The browser going
 * away cancels the stream, and cancelling only DETACHES: the turn neither hears
 * nor cares that nobody is reading any more.
 *
 * The session gate judged the request once, when it arrived, and a turn can run
 * for many minutes — so a reply asked for just before the session ran out went
 * on streaming to a page that was signed out (TASK-2131). With `stillSignedIn`,
 * the stream asks again every `recheckMs` and ends once the answer is no. That
 * too only detaches: the turn still records its answer, which the page reads
 * from the transcript after signing in again.
 */
export function liveTurnResponse(
  subscribe: (listener: Listener) => () => void,
  options: LiveTurnListenerOptions = {},
): Response {
  const encoder = new TextEncoder();
  let detach: (() => void) | null = null;
  let sessionCheck: ReturnType<typeof setInterval> | null = null;
  let closed = false;
  const stopSessionCheck = () => {
    if (sessionCheck) clearInterval(sessionCheck);
    sessionCheck = null;
  };
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const close = () => {
        if (closed) return;
        closed = true;
        stopSessionCheck();
        detach?.();
        try {
          controller.close();
        } catch {
          /* the caller already went away */
        }
      };
      if (options.refused) {
        close();
        return;
      }
      const stillSignedIn = options.stillSignedIn;
      if (stillSignedIn) {
        sessionCheck = setInterval(() => {
          void stillSignedIn().then((ok) => { if (!ok) close(); }, () => {});
        }, Math.max(1, options.recheckMs ?? LIVE_TURN_SESSION_RECHECK_MS));
        sessionCheck.unref?.();
      }
      const unsubscribe = subscribe((frame) => {
        if (closed) return;
        if (frame === null) {
          close();
          return;
        }
        try {
          controller.enqueue(encoder.encode(`event: ${frame.event}\ndata: ${JSON.stringify(frame.data)}\n\n`));
        } catch {
          // Enqueueing into a stream the browser cancelled throws; the turn
          // carries on regardless, so this listener simply leaves.
          close();
        }
      });
      detach = unsubscribe;
      if (closed) unsubscribe();
    },
    cancel() {
      closed = true;
      stopSessionCheck();
      detach?.();
    },
  });
  return new Response(stream, { headers: { ...LIVE_TURN_STREAM_HEADERS } });
}

/**
 * The response a re-attaching page is sent: the newest turn under `sessionKey`,
 * replayed and then followed live. Null when there is none to follow — none
 * ran, or it ended long enough ago that the transcript is the only account of
 * it. A turn that ended within {@link ENDED_TURN_RETENTION_MS} is replayed to
 * its end, so a page that read the history a moment before the answer landed
 * is still handed it. With `turnId`, that turn alone. `x-clawbox-turn-id` names
 * the turn, for the Stop of the page that follows it (TASK-4293).
 */
export function liveTurnResponseFor(sessionKey: string, options: LiveTurnListenerOptions = {}, turnId?: string): Response | null {
  const state = latest(sessionKey, turnId);
  if (!state) return null;
  const response = liveTurnResponse((listener) => attach(state, listener), options);
  response.headers.set("x-clawbox-turn-id", state.id);
  return response;
}

/**
 * Hold the id a message was sent under until its turn has begun, or the request
 * has ended without one (TASK-3965). A page that lost its connection sends the
 * message again under the same id, and the first copy may still be on its way
 * to {@link beginLiveTurn}: the second waits here, then finds it running.
 * Returns the release; safe to call more than once.
 */
export async function claimTurn(sessionKey: string, turnId: string): Promise<() => void> {
  const { claims } = shared();
  const key = earlyStopKey(sessionKey, turnId);
  for (let held = claims.get(key); held; held = claims.get(key)) await held;
  let done: () => void = () => {};
  const claim = new Promise<void>((resolve) => { done = resolve; });
  claims.set(key, claim);
  return () => {
    if (claims.get(key) === claim) claims.delete(key);
    done();
  };
}

/** Test seam: forget every turn and every held Stop. */
export function resetLiveTurns(): void {
  registry().clear();
  shared().earlyStops.clear();
  shared().claims.clear();
  shared().taken.clear();
}
