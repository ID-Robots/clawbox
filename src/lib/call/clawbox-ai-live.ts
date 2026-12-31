import { isCloudAiLocked } from "@/lib/ai-cloud-lock";
import { isClawboxAiToken } from "@/lib/clawai-token";
import { clawboxAiProxyUrl } from "@/lib/clawbox-ai-models";
import { resolveClawaiEntitlementToken } from "@/lib/harness/credentials";
import { CLAWBOX_AI_CALL_GONE_MS, type CallErrorCode } from "./engine";
import type { ClawboxAiLive } from "./pick";

/**
 * The box's side of a live call through ClawBox AI. SERVER ONLY: the service is
 * asked with the box's own token, which never reaches a page, a log or an error.
 *
 * Two rules run through it. A START IS SENT ONCE: one without an answer may have
 * opened a call all the same, so the service is asked, never told again. And a
 * call the box opened IS ENDED BY THE BOX: when the page says so, when the page
 * has gone quiet, when nobody was there to take the answer — because until then
 * its time counts and the account can place no other.
 */

const STATE_TIMEOUT_MS = 10_000;
/** The page gives a call up after 20 s; an answer later than that finds nobody. */
const START_TIMEOUT_MS = 20_000;
const END_TIMEOUT_MS = 15_000;

/** How long an answer is used: one with live calls, "no such address", and none at all. */
const STATE_TTL_MS = 60_000;
const ABSENT_TTL_MS = 60 * 60_000;
const FAILURE_TTL_MS = 2 * 60_000;

/** A call nobody asked the time of yet: its page never got the answer. */
const UNCLAIMED_MS = 30_000;
const WATCH_MS = 5_000;
/** The service waits this long at most for an end to be confirmed: asking further ends nothing. */
const END_GIVE_UP_MS = 2 * 60 * 60_000;
/** A start that got no answer may show at the service a moment later; a service that does not say is asked on. */
const LOST_START_CHECKS_MS = [0, 4_000, 15_000, 60_000];
/** Past those, a service that cannot be reached is asked on for as long as a call can last. */
const LOST_START_GIVE_UP_MS = 30 * 60_000;
/** An account has one call at a time: past this many being cleared up, an id only a page named gets no clean-up of its own. */
const MAX_CLEARING = 8;
/** How long a new start waits for that to be cleared up. */
const LOST_START_WAIT_MS = 5_000;

interface Service {
  token: string;
  /** Undefined until, and unless, the service says it has live calls. */
  live: ClawboxAiLive | undefined;
  answered: boolean;
  at: number;
  ttl: number;
  loading: Promise<void> | null;
  /** When `loading` went out: whoever asks later waits only for the rest. */
  since: number;
}

interface HeldCall {
  /** A call belongs to the token that opened it: a new sign-in does not end the old one's. */
  token: string;
  /** Who placed it (TASK-4077). Null for one found at the service: its page is the first to name its id. */
  user: string | null;
  seenAt: number;
  claimed: boolean;
}

interface Memory {
  service: Service | null;
  held: Map<string, HeldCall>;
  ending: Map<string, Promise<EndResult>>;
  starting: boolean;
  lostStart: Promise<void> | null;
  watch: ReturnType<typeof setInterval> | null;
}

type EndResult = "ended" | "ending";

/** One per process: every route bundle has its own copy of this module. */
const KEY = Symbol.for("clawbox.call.clawboxAiLive");
const shared = globalThis as unknown as Record<symbol, Memory | undefined>;
const newMemory = (): Memory => ({ service: null, held: new Map(), ending: new Map(), starting: false, lostStart: null, watch: null });
const memory = (): Memory => (shared[KEY] ??= newMemory());

/** Test seam: what one test learned, or left open, must not reach the next. */
export function resetClawboxAiLive(): void {
  const { watch } = memory();
  if (watch) clearInterval(watch);
  shared[KEY] = newMemory();
}

const sleep = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
const seconds = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? Math.max(0, value) : 0);

/** The service's id of a call; it also goes into an address. */
export function isClawboxAiCallId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
}

/** Linked, lock or not: a call that is open has to be ended under the lock too. */
async function boxToken(): Promise<string | null> {
  const token = await resolveClawaiEntitlementToken().catch(() => null);
  // The slot can hold a DeepSeek key of the owner's own, which is not ours to send.
  return token && isClawboxAiToken(token) ? token : null;
}

/** The service in trouble, or too busy to say: asked again later. */
const isNoAnswer = (status: number) => status >= 500 || status === 408 || status === 429;

async function ask(token: string, path: string, timeoutMs: number, init: RequestInit = {}): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${clawboxAiProxyUrl()}/${path}`, {
    ...init,
    cache: "no-store",
    headers: { ...init.headers, Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let body: unknown = null;
  try { body = JSON.parse(text); } catch { /* an edge's page: the status says enough */ }
  return { status: res.status, body: record(body) };
}

const OWNER_CODES: Record<string, CallErrorCode> = {
  usage_limit: "limit",
  upgrade_required: "limit_reached",
  trial_ai_cap_reached: "limit_reached",
  live_call_active: "call_active",
  missing_token: "clawai_sign_in",
  invalid_token: "clawai_sign_in",
  box_token_required: "clawai_sign_in",
  linked_box_required: "clawai_sign_in",
  email_not_verified: "email_unconfirmed",
};

/** What the service's code means to the owner. `limit` names the day the minutes come back, so it needs one. */
function ownerCode(code: unknown, resetsAt: string | null): CallErrorCode {
  const known = typeof code === "string" && Object.hasOwn(OWNER_CODES, code) ? OWNER_CODES[code] : "try_later";
  return known === "limit" && !resetsAt ? "limit_reached" : known;
}

function readState(body: Record<string, unknown>): ClawboxAiLive {
  const allowance = record(body.allowance);
  const resetsAt = typeof allowance.resetsAt === "string" && !Number.isNaN(Date.parse(allowance.resetsAt)) ? allowance.resetsAt : null;
  const planSeconds = seconds(allowance.remainingSeconds);
  const creditSeconds = seconds(record(body.credits).remainingSeconds);
  const limit = record(body.limits).callSeconds;
  const open = record(body.call);
  let call: ClawboxAiLive["call"] = null;
  if (isClawboxAiCallId(open.id)) {
    const byLength = typeof limit === "number" ? Math.max(0, limit - seconds(open.seconds)) : Infinity;
    const byMinutes = seconds(open.heldSeconds) + planSeconds + creditSeconds;
    call = { id: open.id, secondsLeft: Math.min(byLength, byMinutes), capped: byLength < byMinutes };
  }
  const available = body.available === true;
  const nextCallSeconds = Math.min(planSeconds + creditSeconds, typeof limit === "number" ? limit : Infinity);
  return { available, reason: available ? null : ownerCode(body.code, resetsAt), resetsAt, planSeconds, creditSeconds, nextCallSeconds, call };
}

/** The next question goes to the service: something it answers by has changed. What it said last stands until then. */
function outdateState(): void {
  const mine = memory();
  // A new record: an answer still on its way to the old one is from before the change.
  if (mine.service) mine.service = { ...mine.service, at: 0, ttl: 0, loading: null };
}

function load(service: Service): Promise<void> {
  service.since = Date.now();
  const loading = ask(service.token, "live/sessions", STATE_TIMEOUT_MS)
    .then(({ status, body }) => {
      // Only the service's own word counts: what there is, or that this sign-in
      // will not do. Anything else — no such address, a service in trouble —
      // leaves the box's calls as they are.
      const { code } = record(body.error);
      service.live = status === 200 && typeof body.available === "boolean" ? readState(body)
        : (status === 401 || status === 403) && ownerCode(code, null) !== "try_later" ? readState({ available: false, code })
        : undefined;
      service.ttl = service.live ? STATE_TTL_MS : status === 404 ? ABSENT_TTL_MS : FAILURE_TTL_MS;
      // An answer from before a call ended would take that call up again.
      if (service.live?.call && memory().service === service) adopt(service.live.call.id, service.token);
    }, () => {
      service.live = undefined;
      service.ttl = FAILURE_TTL_MS;
    })
    .finally(() => {
      service.answered = true;
      service.at = Date.now();
      service.loading = null;
    });
  service.loading = loading;
  return loading;
}

/**
 * Whether live calls through ClawBox AI are there, and what is left. Undefined
 * without the service, the sign-in or cloud AI; null while the service has not
 * answered. Waits at most `waitMs`, counted from when the question went out: for
 * a service that had live calls the last time; `firstWaitMs` for any other.
 */
export async function readClawboxAiLive({ fresh = false, maxAgeMs = Infinity, waitMs = 0, firstWaitMs = waitMs }: { fresh?: boolean; maxAgeMs?: number; waitMs?: number; firstWaitMs?: number } = {}): Promise<ClawboxAiLive | null | undefined> {
  if (await isCloudAiLocked()) return undefined;
  const token = await boxToken();
  if (!token) return undefined;
  const mine = memory();
  // Several chats ask at once after one change: a question that is out answers them all.
  if (mine.service?.token !== token) mine.service = null;
  else if (fresh && !mine.service.loading) outdateState();
  const service = (mine.service ??= { token, live: undefined, answered: false, at: 0, ttl: 0, loading: null, since: 0 });
  if (service.answered && Date.now() - service.at < Math.min(service.ttl, maxAgeMs)) return service.live;
  const loading = service.loading ?? load(service);
  const patience = service.live ? waitMs : firstWaitMs;
  const wait = service.since + patience - Date.now();
  if (wait > 0) await Promise.race([loading, sleep(wait)]);
  // Nothing else can call there: what it had not the last time is still being asked.
  if (service.loading && !service.live && patience > 0) return null;
  return service.answered ? service.live : null;
}

/* ── A call the box opened ─────────────────────────────────────────────── */

function hold(id: string, token: string, claimed: boolean, user: string | null = null): void {
  const mine = memory();
  mine.held.set(id, { token, user, seenAt: Date.now(), claimed });
  if (mine.watch) return;
  mine.watch = setInterval(() => void endAbandoned(), WATCH_MS);
  mine.watch.unref?.();
}

/**
 * A call the service has open for this box and nobody here knows of: from before
 * this server was restarted, or from a start whose answer was lost. Its page has
 * the usual time to ask about it, then it is ended.
 */
function adopt(id: string, token: string, user: string | null = null): void {
  const mine = memory();
  if (mine.starting || mine.lostStart || mine.held.has(id) || mine.ending.has(id)) return;
  hold(id, token, true, user);
}

async function endAbandoned(): Promise<void> {
  const mine = memory();
  const locked = mine.held.size > 0 && await isCloudAiLocked();
  const now = Date.now();
  for (const [id, call] of [...mine.held]) {
    if (locked || now - call.seenAt > (call.claimed ? CLAWBOX_AI_CALL_GONE_MS : UNCLAIMED_MS)) void endClawboxAiCall(id);
  }
  if (mine.held.size === 0 && mine.watch) {
    clearInterval(mine.watch);
    mine.watch = null;
  }
}

/** Nobody sees or ends a call that another person of the box placed. */
export function isSomeoneElsesCall(id: string, user: string): boolean {
  const placedBy = memory().held.get(id)?.user ?? null;
  return placedBy !== null && placedBy !== user;
}

/** What the service says, for that person's page: the id of a call is what ends it, so it goes to nobody but its caller. */
export function withoutOthersCall(live: ClawboxAiLive, user: string): ClawboxAiLive {
  return live.call && memory().held.get(live.call.id)?.user !== user ? { ...live, call: null } : live;
}

/** The page is still in this call. One from before a restart is taken up again. */
export async function claimClawboxAiCall(id: string, user: string): Promise<void> {
  const mine = memory();
  const call = mine.held.get(id);
  if (call) {
    call.seenAt = Date.now();
    call.claimed = true;
    call.user ??= user;
    return;
  }
  const token = await boxToken();
  if (token && mine.held.size + mine.ending.size < MAX_CLEARING) adopt(id, token, user);
}

export type StartResult =
  | { ok: true; id: string; sdp: string }
  | { ok: false; code: CallErrorCode; /** `limit`: when the minutes come back. */ detail?: string };

/** `gone`: the page that made the offer. The start itself is never cut short: whether it opened a call has to be known. */
export async function startClawboxAiCall(offer: string, gone: AbortSignal, user: string): Promise<StartResult> {
  const mine = memory();
  if (mine.lostStart) await Promise.race([mine.lostStart, sleep(LOST_START_WAIT_MS)]);
  // One of the box's calls is just being closed, as after a pause that was short: the service has one at a time.
  for (const until = Date.now() + LOST_START_WAIT_MS; mine.ending.size > 0 && Date.now() < until;) await sleep(200);
  const token = await boxToken();
  if (!token) return { ok: false, code: "clawai_sign_in" };
  // Again, after those waits: under the lock not even the offer goes out.
  if (await isCloudAiLocked()) return { ok: false, code: "no_engine" };
  // Nothing is waited for from here on: another start could go wrong meanwhile.
  if (gone.aborted) return { ok: false, code: "try_later" };
  if (mine.lostStart) return { ok: false, code: "try_later" };
  if (mine.starting) return { ok: false, code: "call_active" };
  mine.starting = true;
  let answer: Awaited<ReturnType<typeof ask>> | null;
  try {
    answer = await ask(token, "live/sessions", START_TIMEOUT_MS, {
      method: "POST",
      headers: { "Content-Type": "application/sdp" },
      body: offer,
    });
  } catch {
    answer = null;
  } finally {
    mine.starting = false;
    outdateState();
  }
  const code = record(answer?.body.error).code;
  if (answer?.status === 201 && isClawboxAiCallId(answer.body.id)) {
    const { id, sdp } = answer.body;
    hold(id, token, false, user);
    // The lock can have been turned on while the service answered: then no page gets a line to it.
    if (await isCloudAiLocked()) {
      void endClawboxAiCall(id);
      return { ok: false, code: "no_engine" };
    }
    if (typeof sdp === "string" && sdp && !gone.aborted) return { ok: true, id, sdp };
    void endClawboxAiCall(id);
    return { ok: false, code: "try_later" };
  }
  if (!answer || answer.status < 400 || (answer.status >= 500 && typeof code !== "string")) {
    // No answer, or an edge's instead of the service's: it may have opened a call.
    mine.lostStart = endLostStart(token).finally(() => { mine.lostStart = null; });
    return { ok: false, code: "try_later" };
  }
  console.warn(`[call] ClawBox AI refused a live call: ${answer.status}${typeof code === "string" && /^[a-z_]{1,40}$/.test(code) ? ` ${code}` : ""}`);
  const resetsAt = code === "usage_limit" ? (await readClawboxAiLive({ waitMs: LOST_START_WAIT_MS }))?.resetsAt ?? null : null;
  const reason = ownerCode(code, resetsAt);
  return { ok: false, code: reason, ...(reason === "limit" && resetsAt ? { detail: resetsAt } : {}) };
}

/** Nobody has the answer of that start, so nobody can be in its call. */
async function endLostStart(token: string): Promise<void> {
  const from = Date.now();
  let reached = true;
  for (let n = 0; n < LOST_START_CHECKS_MS.length || (!reached && Date.now() - from < LOST_START_GIVE_UP_MS); n++) {
    const pause = LOST_START_CHECKS_MS[n] ?? LOST_START_CHECKS_MS.at(-1);
    if (pause) await sleep(pause);
    const said = await ask(token, "live/sessions", STATE_TIMEOUT_MS).catch(() => null);
    reached = said !== null && !isNoAnswer(said.status);
    if (said?.status !== 200) continue;
    const { call, reason } = readState(said.body);
    // A call can be open there before the service can name it.
    if (!call && pause && reason !== "call_active") return;
    if (!call) continue;
    // Another page's, from before that start: it goes on.
    if (memory().held.has(call.id)) return;
    hold(call.id, token, true);
    await endClawboxAiCall(call.id);
    return;
  }
}

/**
 * Ends a call: answers with what the service said first, and asks on by itself
 * while it is still ending or did not answer. Whoever asks again meanwhile joins in.
 */
export function endClawboxAiCall(id: string): Promise<EndResult> {
  const mine = memory();
  const running = mine.ending.get(id);
  if (running) return running;
  const owned = mine.held.get(id)?.token;
  // Any id can be named by a page: past the bound such a one is asked for once and not again.
  if (!owned && mine.ending.size >= MAX_CLEARING) return boxToken().then((token) => (token ? askEnd(token, id) : "ended"));
  mine.held.delete(id);
  const first = new Promise<EndResult>((resolve) => {
    void (async () => {
      const token = owned ?? await boxToken();
      const giveUp = Date.now() + END_GIVE_UP_MS;
      for (let pause = 2_000; Date.now() < giveUp; pause = Math.min(pause * 2, 30_000)) {
        const said = token ? await askEnd(token, id) : "ended";
        resolve(said);
        if (said === "ended") break;
        await sleep(pause);
      }
    })().finally(() => {
      resolve("ending");
      mine.ending.delete(id);
      outdateState();
    });
  });
  mine.ending.set(id, first);
  return first;
}

async function askEnd(token: string, id: string): Promise<EndResult> {
  try {
    const { status } = await ask(token, `live/sessions/${id}/end`, END_TIMEOUT_MS, { method: "POST" });
    if (status === 200) return "ended";
    // A refusal stays one: no such call, no such address, or a token that is no longer good.
    if (status >= 400 && !isNoAnswer(status)) {
      console.warn(`[call] ClawBox AI has no live call of this box to end: ${status}`);
      return "ended";
    }
  } catch { /* not reached: asked again */ }
  return "ending";
}
