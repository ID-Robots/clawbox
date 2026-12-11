/**
 * The browser side of a trial VM (TASK-3117, docs/agents/trial-vm.md).
 *
 * `/trial-login` leaves two plain cookies beside the session: `clawbox_trial`
 * (this browser was signed in by the trial link) and, for ten minutes,
 * `clawbox_trial_journey` (its first desktop has not been reported yet). Both
 * carry nothing but "1". Without them nothing here asks the box anything, so a
 * physical box's desktop makes no request it did not make before.
 */

export const TRIAL_COOKIE = "clawbox_trial";
export const TRIAL_JOURNEY_COOKIE = "clawbox_trial_journey";
const PROMPTED_KEY = "clawbox-trial-password-prompted";

function hasCookie(name: string): boolean {
  if (typeof document === "undefined") return false;
  return document.cookie.split(";").some((pair) => pair.split("=")[0].trim() === name);
}

function dropCookie(name: string): void {
  if (typeof document !== "undefined") document.cookie = `${name}=; Max-Age=0; Path=/; SameSite=Lax`;
}

/**
 * Has the trial's owner still to choose a password of their own? Asked only in
 * a browser the trial link signed in; once the answer is no, the cookie goes
 * and the box is not asked again.
 */
export async function fetchTrialPasswordPending(): Promise<boolean> {
  return (await readTrialPasswordPending()) === true;
}

/** The same, with `null` when the box could not be asked (an HTTP error, no answer, a bad body). */
export async function readTrialPasswordPending(): Promise<boolean | null> {
  if (!hasCookie(TRIAL_COOKIE)) return false;
  try {
    const res = await fetch("/setup-api/trial", { cache: "no-store" });
    if (!res.ok) return null;
    const body = await res.json() as { passwordPending?: unknown };
    if (body?.passwordPending === true) return true;
    // Only an exact "no" drops the cookie: a body without the field is no answer.
    if (body?.passwordPending !== false) return null;
    dropCookie(TRIAL_COOKIE);
    return false;
  } catch {
    return null;
  }
}

/**
 * The desktop's first render: the portal's "desktop" journey event (best
 * effort, never awaited), then whether the owner still has to choose a password.
 * The journey cookie goes once the box said it has the event (`recorded`, or
 * `already`); after a failure it stays, and a later render asks again — on its
 * own, after the password cookie went too.
 */
export async function trialDesktopFirstRender(): Promise<boolean> {
  if (hasCookie(TRIAL_JOURNEY_COOKIE)) {
    void fetch("/setup-api/trial/journey", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ event: "desktop" }),
      keepalive: true,
    }).then(async (res) => {
      const body = await res.json().catch(() => null) as { result?: unknown } | null;
      if (res.ok && (body?.result === "recorded" || body?.result === "already")) dropCookie(TRIAL_JOURNEY_COOKIE);
    }).catch(() => undefined);
  }
  return fetchTrialPasswordPending();
}

/**
 * The claim's ClawBox AI setup (TASK-3377), as `GET /setup-api/trial` reads it:
 * `starting` while its sign-in task runs, `ready` once a token is stored and
 * nothing runs, `failed` when the task failed and left no token, `none` when
 * the claim started none (and for every answer that is not one of these).
 */
export type TrialClawaiState = "starting" | "ready" | "failed" | "none";

/** How long a held message waits for the claim's ClawBox AI setup. */
export const TRIAL_CLAWAI_WAIT_MS = 180_000;
/** How often the box is asked again while it is still setting up. */
export const TRIAL_CLAWAI_POLL_MS = 2_000;

/** The message was held for the whole wait and the setup still ran: it was not sent. */
export class TrialClawaiNotReadyError extends Error {
  constructor() {
    super("ClawBox AI is still being set up on this trial ClawBox.");
    this.name = "TrialClawaiNotReadyError";
  }
}

// Once the box has said `ready` this page does not ask again.
let clawaiReady = false;

/** Test-only: forget the `ready` this page heard. */
export function _resetTrialClawaiForTest(): void {
  clawaiReady = false;
}

/**
 * The claim's ClawBox AI setup. `trial` is the desktop's own trial flag
 * (`useSettledSessionUser()?.trial`): without it nothing is asked and the
 * answer is `none`, so a physical box's chat makes no request.
 */
export async function fetchTrialClawaiState(trial: boolean, signal?: AbortSignal): Promise<TrialClawaiState> {
  if (!trial) return "none";
  const state = await readTrialClawaiState(signal);
  return state === "unanswered" ? "none" : state;
}

/** The box's answer, or `unanswered` when the request failed (an HTTP error, no answer, a bad body). */
async function readTrialClawaiState(signal?: AbortSignal): Promise<TrialClawaiState | "unanswered"> {
  if (clawaiReady) return "ready";
  try {
    const res = await fetch("/setup-api/trial", signal ? { cache: "no-store", signal } : { cache: "no-store" });
    if (!res.ok) return "unanswered";
    const body = await res.json() as { clawai?: unknown };
    const state = body?.clawai;
    if (state === "ready") clawaiReady = true;
    // Only an explicit `none` is the box's answer: a body without a known
    // `clawai` is no answer, and does not end a hold the box said to keep.
    return state === "starting" || state === "ready" || state === "failed" || state === "none" ? state : "unanswered";
  } catch (err) {
    // Stop's own abort is not an answer either way: askWithin settles it.
    if (signal?.aborted) throw err;
    return "unanswered";
  }
}

function abortError(): Error {
  const err = new Error("Called off.");
  err.name = "AbortError";
  return err;
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(abortError()); return; }
    const onAbort = () => { clearTimeout(timer); reject(abortError()); };
    const timer = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * One status request bounded by Stop and by what is left of the wait: a
 * request (or body read) that stalls is called off, and settles as an
 * `AbortError` (Stop) or a `TrialClawaiNotReadyError` (the deadline), never
 * as an answer the chat would send on.
 */
async function askWithin(remainingMs: number, stop?: AbortSignal): Promise<TrialClawaiState | "unanswered"> {
  const ask = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; ask.abort(); }, remainingMs);
  const onStop = () => ask.abort();
  stop?.addEventListener("abort", onStop, { once: true });
  try {
    return await new Promise<TrialClawaiState | "unanswered">((resolve, reject) => {
      const settle = () => reject(timedOut && !stop?.aborted ? new TrialClawaiNotReadyError() : abortError());
      if (ask.signal.aborted) { settle(); return; }
      ask.signal.addEventListener("abort", settle, { once: true });
      readTrialClawaiState(ask.signal).then(resolve, reject);
    });
  } finally {
    clearTimeout(timer);
    stop?.removeEventListener("abort", onStop);
  }
}

export interface TrialClawaiWaitOptions {
  /** Ends the wait with an `AbortError` (the owner pressed Stop). */
  signal?: AbortSignal;
  /** Called once, when the first answer is `starting`: the chat says it is getting ready. */
  onWaiting?: () => void;
  deadlineMs?: number;
  pollMs?: number;
  /** Injected for tests. */
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/**
 * Hold a chat message while the claim's ClawBox AI setup runs: answers the
 * state the box settled on (anything but `starting`) — at once, with no
 * request, when `trial` is false — or throws `TrialClawaiNotReadyError` when
 * it was still `starting` after `deadlineMs`. A request that failed after the
 * box said `starting` is no answer: the wait goes on (within the deadline);
 * before that, it is `none`, as it always was.
 */
export async function waitForTrialClawai(trial: boolean, opts: TrialClawaiWaitOptions = {}): Promise<TrialClawaiState> {
  if (!trial) return "none";
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? abortableSleep;
  const deadlineMs = opts.deadlineMs ?? TRIAL_CLAWAI_WAIT_MS;
  const pollMs = opts.pollMs ?? TRIAL_CLAWAI_POLL_MS;
  const started = now();
  let told = false;
  for (;;) {
    if (opts.signal?.aborted) throw abortError();
    const state = await askWithin(Math.max(0, deadlineMs - (now() - started)), opts.signal);
    if (opts.signal?.aborted) throw abortError();
    if (state === "unanswered" && !told) return "none";
    if (state !== "starting" && state !== "unanswered") return state;
    if (now() - started >= deadlineMs) throw new TrialClawaiNotReadyError();
    if (!told) {
      told = true;
      opts.onWaiting?.();
    }
    await sleep(pollMs, opts.signal);
  }
}

/** True the first time in a browser session: the desktop prompts for a password once per session. */
export function claimTrialPasswordPrompt(): boolean {
  try {
    if (sessionStorage.getItem(PROMPTED_KEY)) return false;
    sessionStorage.setItem(PROMPTED_KEY, "1");
  } catch {
    // No storage: prompt anyway.
  }
  return true;
}
