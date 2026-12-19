/**
 * The coding run's status machine — the ONE list every consumer derives from.
 *
 * Server (coding-agent.ts), client (CodingAgentApp, the activity hook) and the
 * MCP server (mcp/tools/coding-agent.ts) each used to declare this union by
 * hand, and the persisted-status allow-list was a fourth copy: a status
 * missing from that copy made a restart silently DELETE the record (paused
 * runs and drafts vanished, found the hard way). Adding a status now means
 * adding it here, and the predicates below say what it means.
 *
 * Pure TypeScript on purpose: no Node imports, so the browser bundle and the
 * MCP process can both import it.
 */

/**
 * EVERY status a run record can carry. Gates what is read back from disk.
 * The type is DERIVED from this list, not written beside it: a status added
 * to one and not the other used to compile, and the mismatch was found at
 * the restart that dropped the record.
 */
export const RUN_STATUSES = ["running", "completed", "failed", "stopped", "paused", "draft", "gave_up", "queued", "finishing"] as const;

export type CodingRunStatus = (typeof RUN_STATUSES)[number];

export function isCodingRunStatus(value: unknown): value is CodingRunStatus {
  return typeof value === "string" && (RUN_STATUSES as readonly string[]).includes(value);
}

/**
 * The METERS a run can be PAUSED against — the things this box spends on a
 * run's behalf, can run out of, and gets back. One list, for the same reason
 * the statuses are one list: the routes write it, the record persists it, the
 * app words it and the MCP server relays it.
 *
 * Deliberately only the ones that have a writer. `images` and `speech` are
 * recorded by the media routes; `weekly`, `burst` and `embeddings` — ClawBox
 * AI's rolling allowances — by the run's own settle, when the harness's last
 * word is the proxy refusing it (`weekly_limit_exceeded`,
 * `burst_limit_exceeded`, `embeddings_weekly_limit_exceeded`). The other
 * metered things a run can exhaust do not end it in a pause and so are not
 * pause reasons: the owner's token ceiling and the per-run cost ceiling settle
 * a run as `stopped`/`failed` with a sentence of their own naming the number
 * and the way out, and the per-run picture and clip caps refuse the CALL (code
 * `cap`) while the run carries on. A meter listed here with nothing able to
 * produce it would be a sentence in ten languages that no box can ever show.
 */
// `anthropic` (TASK-902): every Anthropic account in the box's pool is at its
// usage limit, written by the run's own settle when the harness's last word is
// the CLI's limit line and no other account can take the run over. The run
// waits, paused, and the box resumes it itself at the first reset.
export const PAUSE_METERS = ["images", "speech", "weekly", "burst", "embeddings", "anthropic"] as const;

export type CodingPauseMeter = (typeof PAUSE_METERS)[number];

export function isCodingPauseMeter(value: unknown): value is CodingPauseMeter {
  return typeof value === "string" && (PAUSE_METERS as readonly string[]).includes(value);
}

/**
 * WHY a paused run is paused.
 *
 * "paused" is the one settled status that is not an ending, and it is reached
 * two ways that need different things said. A pause someone ASKED for needs
 * nothing explained — whoever pressed it knows. A pause that followed a
 * refusal is the opposite: nobody chose it, the session is intact, and the one
 * thing the owner must be told is which allowance ran out and when it comes
 * back, because until then Resume only buys the same refusal again.
 *
 * Rendered identically — a bare "Paused — resume to continue" — those two read
 * as the same event, and an API consumer cannot tell them apart at all.
 *
 * Null on a run that was never paused, and on a record written before this
 * field existed. No reader may read "no reason" as "the owner did it": only
 * the pause branch that sets it knows that, and it sets `{ kind: "owner" }`
 * explicitly rather than leaving the field null to mean it.
 */
export type CodingPauseReason =
  | { kind: "owner" }
  | {
      kind: "allowance";
      /** Which of this box's meters was spent. */
      meter: CodingPauseMeter;
      /** ISO 8601, when the allowance is next expected back. Null when upstream did not say. */
      resetsAt: string | null;
      /** The refusal as the far side worded it, kept as the account of why. */
      message: string;
    };

/**
 * The longest refusal sentence a record will carry.
 *
 * `message` is the one field here that is upstream TEXT rather than this
 * box's own vocabulary, so it is bounded on the way in: the runs file is read
 * back on every boot and polled by two UIs, and an upstream that answered a
 * megabyte of HTML must not become a megabyte of run record.
 */
export const MAX_PAUSE_MESSAGE_CHARS = 300;

/**
 * Read a pause reason off an untrusted record, or null.
 *
 * Strict on purpose, and the ONLY parser: a hand-edited runs file, or one
 * written by a newer build that added a meter, must degrade to "no reason
 * given" rather than to a reason no surface here can word. The same rule the
 * status list is held to — an unknown string is not a new kind of pause.
 */
export function parsePauseReason(value: unknown): CodingPauseReason | null {
  if (typeof value !== "object" || value === null) return null;
  const raw = value as Record<string, unknown>;
  if (raw.kind === "owner") return { kind: "owner" };
  if (raw.kind !== "allowance") return null;
  if (!isCodingPauseMeter(raw.meter)) return null;
  // Required, unlike `resetsAt`, and the asymmetry is the point: every writer
  // of an allowance reason has the refusal in hand and records it, so a record
  // WITHOUT one was not written by this code. `resetsAt` is different — a null
  // there is a writer saying honestly that the far side named no hour, which
  // is a fact the app renders rather than a gap. A missing message was being
  // filled in with "" and the reason let through, which is exactly the
  // "degrade to a reason nothing here can vouch for" this parser exists to
  // prevent. A writer that genuinely has nothing to quote can still say so
  // with an empty string.
  if (typeof raw.message !== "string") return null;
  return {
    kind: "allowance",
    meter: raw.meter,
    // A reset time is a claim about the future; an unparseable one is no
    // claim at all, and the app says "resume when it is back" instead.
    resetsAt: typeof raw.resetsAt === "string" && !Number.isNaN(Date.parse(raw.resetsAt))
      ? raw.resetsAt
      : null,
    message: raw.message.slice(0, MAX_PAUSE_MESSAGE_CHARS),
  };
}

/**
 * What each meter is CALLED, in English, for the surfaces that have no
 * translator: the MCP description a delegated agent reads back. The app draws
 * from the locale catalogue instead — same meters, the owner's language.
 */
export const PAUSE_METER_NOUN: Record<CodingPauseMeter, string> = {
  images: "daily image allowance",
  speech: "speech allowance",
  weekly: "weekly ClawBox AI chat allowance",
  burst: "ClawBox AI 5-hour burst allowance",
  embeddings: "weekly ClawBox AI memory indexing allowance",
  anthropic: "Anthropic accounts' usage limits",
};

/**
 * The meters that are ROLLING windows rather than calendar ones. Nothing about
 * them resets at a UTC midnight: the oldest usage ages out, possibly days from
 * now, so their instant is shown with its day and in the reader's own clock —
 * never as the bare "HH:MM UTC" the per-day meters use.
 */
// `anthropic` too: an account's reset is an instant in the owner's own clock
// ("resets 10:50pm"), not a UTC day boundary.
export const ROLLING_PAUSE_METERS: readonly CodingPauseMeter[] = ["weekly", "burst", "embeddings", "anthropic"];

export function isRollingPauseMeter(meter: CodingPauseMeter): boolean {
  return ROLLING_PAUSE_METERS.includes(meter);
}

/**
 * A rolling meter's "frees up at" for a surface with no clock of its own to
 * read it in (the agent-facing text): the full instant, "YYYY-MM-DD HH:MM UTC",
 * so a delegated agent relaying it cannot mistake Friday for this afternoon.
 */
export function pauseResetInstant(resetsAt: string | null): string | null {
  const clock = pauseResetClock(resetsAt);
  if (!clock || !resetsAt) return null;
  return `${new Date(Date.parse(resetsAt)).toISOString().slice(0, 10)} ${clock} UTC`;
}

/**
 * A reset instant as the clock the owner reads: "HH:MM UTC", or null when
 * there is no instant to show.
 *
 * UTC and not the box's zone, deliberately: the allowance itself is counted
 * per UTC day, and an hour rendered in local time would be a different claim
 * about a fact this box does not get to reinterpret. Shared so the app and
 * the agent-facing text cannot round the same moment two ways.
 */
export function pauseResetClock(resetsAt: string | null): string | null {
  if (!resetsAt) return null;
  const at = Date.parse(resetsAt);
  if (Number.isNaN(at)) return null;
  const d = new Date(at);
  return `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
}

/**
 * A run that WORKED, reported itself finished, and did not leave the
 * deliverable behind — after every attempt this box gives it.
 *
 * Its own ending rather than `failed`, because the two need different things
 * said and offer different next steps. `failed` means the harness could not
 * finish: it hit a ceiling, the provider refused, the process died, and `error`
 * carries a device fault the owner may have to fix. `gave_up` means the harness
 * finished and what it produced is not what was asked for — the session is
 * intact, the work so far is on disk, and the one thing that helps is Resume.
 * Folded into `failed` it read as a broken box, and the Resume that would have
 * fixed it was offered nowhere (see CodingRun.deliverable).
 */
export function isGaveUp(status: CodingRunStatus): boolean {
  return status === "gave_up";
}

/** A process exists for this run right now. */
export function isLive(status: CodingRunStatus): boolean {
  return status === "running";
}

/**
 * Held by the owner, not history: a live run, a paused one waiting to be
 * resumed, a draft waiting to be started, a QUEUED one waiting for a slot.
 * Never cleared, never trimmed to make room, never picked as "the last
 * finished run".
 */
export function isHeld(status: CodingRunStatus): boolean {
  return status === "running" || status === "paused" || status === "draft" || status === "queued";
}

/**
 * Waiting for a slot: the box was already running every run it allows
 * (`coding_agent_max_parallel_runs`) when this one was asked for, so it was
 * QUEUED rather than refused — persisted, started by the box itself, in the
 * order asked, when a run ends. Not live (no process, no slot), and not
 * settled. Only the owner cancels one.
 */
export function isQueued(status: CodingRunStatus): boolean {
  return status === "queued";
}

/**
 * The agent said it was done and the box is running the project's finish
 * steps on its work (src/lib/coding-finish-steps.ts). Not live (no harness),
 * not held, and not settled either: the record reads `completed` once they
 * end, whatever they found.
 */
export function isFinishing(status: CodingRunStatus): boolean {
  return status === "finishing";
}

/** Over, one way or another — what the history list and the review pass look at. */
export function isSettled(status: CodingRunStatus): boolean {
  return !isHeld(status) && !isFinishing(status);
}

/**
 * Holds a session the owner can still carry on in.
 *
 * NOT the same question as `isHeld`, and that is why it is its own predicate. A
 * `gave_up` run is SETTLED — it belongs in the history list, it is drawn as an
 * ending, the review pass and the gate are done with it — and at the same time
 * `resumeRun` accepts it and its card offers Resume, because its Claude Code
 * session is intact and its work is on disk. Folding it into `isHeld` would
 * flip `isSettled` and with it every reader of "is this run over".
 *
 * What this answers is the RETENTION question: may the box delete this record,
 * and its evidence folder, without being asked? For a run the owner is expected
 * to resume, no — the trim that makes room for a new run would take the session
 * with it, which is the bug `isHeld` was given its own comment about for paused
 * runs and drafts. The owner's own Clear history reads it too, for the reason
 * written there: a run that holds a resumable session is not "finished".
 */
export function holdsResumableSession(status: CodingRunStatus): boolean {
  return isHeld(status) || isGaveUp(status);
}
