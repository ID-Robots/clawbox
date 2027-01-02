import { boundedFiles, splitAssistantMedia } from "@/lib/chat-media";
import { userTabKeyFor } from "@/lib/chat-scope";
import { uuid, type ChatToolSummary } from "@/lib/chat-history-cache";
import { isSlashCommand, typedResetCommand, type SlashCommand } from "@/lib/chat-slash-commands";
import { planLimitSentence, type ChatRunFailureContext } from "@/lib/chat-error-text";
import type { ConversationSize } from "@/lib/chat-local-fit";
import { TRIAL_AI_CAP_TEXT, trialAiCapText } from "@/lib/clawai-allowance";
import { HERMES_AUTO_PROVIDER, hermesProviderLabel } from "@/lib/hermes-providers";
import { confirmSessionStillValid, SESSION_PROBE_TIMEOUT_MS, SESSION_PROBE_URL } from "@/lib/session-expiry";
import { CUT_OFF_REPLY, reconnectDelayMs, watchForReturn } from "@/lib/chat-reconnect";
import { saySpokenHere } from "@/lib/this-desktop";
import { transcriptKeyIsSafe } from "./transcript-key";
import {
  asHarnessError,
  HarnessError,
  type ClarifyQuestion,
  type ConversationModel,
  type FetchLike,
  type HarnessAdapter,
  type HarnessCapabilities,
  type HarnessStatus,
  type HistoryMessage,
  type HistoryOptions,
  type HistoryPage,
  type RoleTabIdentity,
  type TurnEvent,
  type TurnRequest,
  type TurnResult,
} from "./transport";

/**
 * Whether a staged attachment is a picture for `--image`. The browser's MIME
 * label first; a file it could not label is judged by its extension, the same
 * set Hermes' own path resolver treats as a picture.
 */
function isImageAttachment(a: { type: string; path: string }): boolean {
  if (typeof a.type === "string" && a.type) return a.type.startsWith("image/");
  return /\.(png|jpe?g|gif|webp|bmp|avif)$/i.test(a.path);
}


/**
 * The Hermes side of the transport: one HTTP turn per message, threaded by a
 * session id the box echoes back.
 *
 * This adapter OWNS the three refs that used to sit in the chat component —
 * the resumed session id and the provider/model the last turn actually ran on.
 * All three describe "what the transport did last", which is why keeping them
 * in the component is what made the new-chat reset a component-level patch in
 * the first place: the button had to reach into transport state to clear it.
 * Here, "start a new chat" is one method call.
 */

/** What the chat surface knows that the transport needs, read at call time. */
export interface HermesTurnContext {
  /**
   * The device's own configured pairing (`config.yaml` model.provider /
   * model.default). It is the floor: the only pairing that may be assumed
   * without a live model list.
   */
  devicePairing: { provider: string; model: string };
  /** Whether the selected provider's model list has arrived yet. */
  modelsReady: boolean;
  /**
   * The conversation the popup is showing: the desktop thread, or one of the
   * tabs opened beside it. Names the transcript on the box and picks which
   * Hermes session the next turn resumes.
   */
  sessionKey: string;
  /**
   * The agent role that conversation talks to, `clawbox-role-<id>` (TASK-3711):
   * a role tab's `agent` (src/lib/chat-tabs.ts). Sent with each turn, so the
   * route runs it on the role's own profile. Absent for every other chat.
   */
  agent?: string;
  /**
   * The install of that role the tab was opened on (`install` in the roles
   * listing, src/lib/agent-roles.ts). Sent with the role's turns and its Stop,
   * so the box refuses a typed reset or a Stop from a tab that was open before
   * the role was installed again, instead of acting on the replacement.
   */
  install?: number;
  /**
   * Reads the roles listing again and answers the install of that role, for a
   * Stop pressed before the first read has come back (a page reloaded mid-turn):
   * a Stop that names no install is refused, and nothing on the page says so.
   */
  readInstall?: () => Promise<number | undefined>;
}

const CHAT_ROUTE = "/setup-api/hermes/chat";
const TRANSCRIPT_ROUTE = "/setup-api/chat/history";
const IMAGES_ROUTE = "/setup-api/chat/images";
const COMMANDS_ROUTE = "/setup-api/hermes/commands";
const SIZE_ROUTE = "/setup-api/hermes/session-size";
const COMPRESS_ROUTE = "/setup-api/hermes/compress";

/**
 * How long the command catalogue may take.
 *
 * Shorter than the transcript's, because the whole point of a completion menu
 * is that it is there by the time the second character is typed. The catalogue
 * is read from the dashboard's memory, so a box that has not answered in this
 * long is a box whose dashboard is not going to — and the composer's answer to
 * that is simply no popover, which costs the owner nothing but a menu.
 */
const COMMANDS_TIMEOUT_MS = 6_000;

/**
 * How long a transcript call may take before it is abandoned.
 *
 * The request never leaves the box, but the box is an embedded Jetson whose own
 * HTTP server can stall under load — and neither of these calls carried a
 * deadline, so a stall left the awaiting caller pending with nothing to report
 * and nothing to retry. Both `catch` arms already treat a failure as non-fatal,
 * so a timeout lands on a path that exists.
 */
const TRANSCRIPT_TIMEOUT_MS = 10_000;

/**
 * How long a Stop may take to reach the box. The route answers once the
 * stopped turn has written its ending, which it waits on for at most seven
 * seconds (`STOP_SETTLE_TIMEOUT_MS`), so this is that and a margin.
 */
const STOP_TIMEOUT_MS = 10_000;

/** The turn ids the route accepts — the chat's own uuids, and nothing that could be a path or a flag. */
const TURN_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Tool steps off the wire, re-validated rather than trusted.
 *
 * The route builds these from the agent's own database, but they arrive here as
 * JSON like anything else and are about to be rendered — so the shape is
 * checked here too. A malformed entry is dropped, never rendered as `undefined`.
 */
function toToolSummaries(value: unknown): ChatToolSummary[] {
  if (!Array.isArray(value)) return [];
  const calls: ChatToolSummary[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object") continue;
    const row = entry as Record<string, unknown>;
    const name = typeof row.name === "string" ? row.name : "";
    if (!name) continue;
    const detail = typeof row.detail === "string" ? row.detail : "";
    const status = row.status === "ok" || row.status === "error" ? row.status : undefined;
    calls.push({ name, ...(detail ? { detail } : {}), ...(status ? { status } : {}) });
  }
  return calls;
}

/**
 * The questions a clarify frame carries, re-validated rather than trusted.
 *
 * Same posture as `toToolSummaries` above and for a sharper reason: these
 * become CONTROLS. A malformed entry rendered anyway would be a button with no
 * label, or a question with no text and a submit that posts an answer to a qid
 * the agent never asked about — so an entry with nothing to ask is dropped
 * here, and a frame left with no askable question is not forwarded at all.
 *
 * `choices` is coerced to an array of strings rather than passed through: a
 * non-string choice would render as `[object Object]` on a real button.
 */
function toClarifyQuestions(value: unknown): ClarifyQuestion[] {
  if (!Array.isArray(value)) return [];
  const questions: ClarifyQuestion[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object") continue;
    const row = entry as Record<string, unknown>;
    const question = typeof row.question === "string" ? row.question.trim() : "";
    if (!question) continue;
    const choices = Array.isArray(row.choices)
      ? row.choices.filter((c): c is string => typeof c === "string" && c.length > 0)
      : [];
    questions.push({
      // A single clarify legitimately carries an empty qid — see ClarifyQuestion.
      qid: typeof row.qid === "string" ? row.qid : "",
      question,
      choices,
      multiSelect: row.multiSelect === true,
    });
  }
  return questions;
}

/**
 * The `answered` map off a reconnect replay, string keys to string values only.
 *
 * An already-locked answer decides whether a question renders as a control or
 * as a read-only summary, so a value of the wrong type here would put an
 * un-answerable question back in front of the customer.
 */
function toAnsweredMap(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const answered: Record<string, string> = {};
  for (const [qid, answer] of Object.entries(value as Record<string, unknown>)) {
    if (typeof answer === "string") answered[qid] = answer;
  }
  return answered;
}

/**
 * One row off the wire, or not a message at all.
 *
 * The store is a file on a disk a shell can reach and the route re-validates
 * on the way out, but this is the last gate before a value becomes a rendered
 * bubble, and a `role` the UI has no branch for renders as nothing at all —
 * a silently missing message rather than a visible fault.
 */
function isHistoryMessage(row: unknown): row is HistoryMessage {
  if (!row || typeof row !== "object") return false;
  const value = row as Record<string, unknown>;
  return (
    (value.role === "user" || value.role === "assistant" || value.role === "system") &&
    typeof value.text === "string" &&
    typeof value.timestamp === "number"
  );
}

/** The fallback a settled turn reports, when another model answered it (TASK-2522). */
function fallbackOf(data: Record<string, unknown>): ChatRunFailureContext | undefined {
  return data.fallback && typeof data.fallback === "object" ? data.fallback : undefined;
}

/** Is this the streamed answer, or the ordinary one-shot JSON body? */
function isEventStream(res: { headers?: { get(name: string): string | null } }): boolean {
  return (res.headers?.get("content-type") || "").includes("text/event-stream");
}

/**
 * Read a streamed turn, painting it as it arrives and returning what the JSON
 * path would have returned.
 *
 * The frames are server-sent events with three names, and the split matters:
 * `delta` carries a FRAGMENT of the answer and nothing else — the route never
 * forwards the model's monologue on this channel — while `done` carries the
 * settled turn, which is the only thing that has the tool steps and the
 * deduplicated thinking. So the caller sees text appear immediately and still
 * ends up with exactly the record the non-streaming path would have produced.
 *
 * Fragments are accumulated here rather than passed on raw, because `TurnEvent`
 * says a delta is the answer SO FAR. One renderer, both harnesses.
 *
 * A stream that ends without a `done` is a failure, not an empty answer: the
 * connection dropped mid-turn, and silently resolving with the partial text
 * would record a truncated reply as if the agent had finished.
 *
 * The box also ends a stream whose session ran out while the turn was still
 * answering (TASK-2131). So before such a stream is reported cut off,
 * `onCutOff` asks whether the session still holds — which takes the page to
 * /login when it does not, rather than leaving a signed-out chat on screen
 * with "cut off" under its last reply.
 */
async function readStreamedTurn(
  res: Response,
  // OPTIONAL, because the route can stream to a caller that never asked: a
  // proxy that upgrades the response, or a version skew between the two halves
  // of an upgrade. The adapter only ASKS when someone is listening, but what it
  // asked for does not decide what arrives — and a non-null assertion here
  // turned that case into a TypeError that lost a turn the box had already run.
  onEvent?: (event: TurnEvent) => void,
  onCutOff?: () => Promise<unknown>,
): Promise<Record<string, unknown>> {
  const body = res.body;
  if (!body) throw new HarnessError("upstream", "Hermes streamed an empty response");
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let answer = "";
  let settled: Record<string, unknown> | null = null;
  let failure = "";
  let failedOn: unknown;
  let stopped: Record<string, unknown> | null = null;

  const consume = (frame: string) => {
    let name = "message";
    const data: string[] = [];
    for (const line of frame.split("\n")) {
      if (line.startsWith("event:")) name = line.slice(6).trim();
      // The space after the colon is part of the framing, not the payload.
      else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
    }
    if (!data.length) return;
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(data.join("\n")) as Record<string, unknown>;
    } catch {
      // A frame we cannot read is dropped rather than failing the turn: the
      // authoritative record still arrives on `done`.
      return;
    }
    if (name === "delta") {
      const chunk = typeof payload.text === "string" ? payload.text : "";
      if (!chunk) return;
      answer += chunk;
      onEvent?.({ kind: "delta", text: answer });
    } else if (name === "tool") {
      // Live progress. Forwarded only when it names a tool and a phase the
      // surface can act on — a malformed frame must not be able to draw a pill
      // with no name, and the authoritative list still arrives on `done`.
      const toolName = typeof payload.name === "string" ? payload.name : "";
      const phase = payload.phase === "result" ? "result" : "start";
      const id = typeof payload.id === "string" && payload.id ? payload.id : toolName;
      if (!toolName) return;
      const detail = typeof payload.detail === "string" ? payload.detail : "";
      const status = payload.status === "error" ? "error" : payload.status === "ok" ? "ok" : undefined;
      onEvent?.({
        kind: "tool",
        phase,
        id,
        name: toolName,
        ...(detail ? { detail } : {}),
        ...(status ? { status } : {}),
      });
    } else if (name === "clarify") {
      // The agent has parked on a question. Forwarded only when it names the
      // request it belongs to AND has something askable: without `requestId`
      // no answer could ever be routed back, and a card with no question is a
      // dead control the customer cannot dismiss. Unlike `tool`, nothing later
      // in the turn repairs a dropped clarify — the turn simply waits — so the
      // validation is about not rendering a prompt that cannot work, not about
      // deferring to a better copy on `done`.
      const requestId = typeof payload.requestId === "string" ? payload.requestId : "";
      if (!requestId) return;
      const questions = toClarifyQuestions(payload.questions);
      if (!questions.length) return;
      const answered = toAnsweredMap(payload.answered);
      onEvent?.({
        kind: "clarify",
        requestId,
        questions,
        // Omitted rather than sent empty: `answered` present-but-empty and
        // absent mean the same thing to a renderer, and the optional field
        // reads as "this is a replay" where it appears.
        ...(Object.keys(answered).length ? { answered } : {}),
      });
    } else if (name === "clarifyExpire") {
      const requestId = typeof payload.requestId === "string" ? payload.requestId : "";
      if (requestId) onEvent?.({ kind: "clarifyExpire", requestId });
    } else if (name === "status") {
      const text = typeof payload.text === "string" ? payload.text : "";
      if (text) onEvent?.({ kind: "status", text });
    } else if (name === "compaction") {
      if (payload.phase === "start" || payload.phase === "end") onEvent?.({ kind: "compaction", phase: payload.phase });
    } else if (name === "done") {
      settled = payload;
    } else if (name === "error") {
      failure = typeof payload.error === "string" && payload.error ? payload.error : "Hermes chat failed";
      failedOn = payload;
    } else if (name === "stopped") {
      // The box stopped the turn on the owner's word — this page's Stop or
      // another window's. Not a dropped stream, so not "cut off".
      stopped = payload;
    }
  };

  for (;;) {
    // A connection that dies mid-answer rejects the read; it is a stream that
    // ended without its `done`, judged below. A Stop's own abort is not.
    const { done, value } = await reader.read().catch((err: unknown) => {
      if ((err as { name?: unknown } | null)?.name === "AbortError") throw err;
      return { done: true, value: undefined };
    });
    if (value) buffer += decoder.decode(value, { stream: true });
    // Frames are separated by a blank line. Split on what is complete and keep
    // the remainder — a chunk boundary lands mid-frame constantly.
    let split = buffer.indexOf("\n\n");
    while (split !== -1) {
      consume(buffer.slice(0, split));
      buffer = buffer.slice(split + 2);
      split = buffer.indexOf("\n\n");
    }
    if (done) break;
  }
  if (buffer.trim()) consume(buffer);

  if (stopped) return { sessionId: (stopped as Record<string, unknown>).sessionId, stopped: true };
  if (failure) throw new HarnessError("upstream", failure, failedOn);
  if (!settled) {
    await onCutOff?.().catch(() => {});
    throw new HarnessError("upstream", CUT_OFF_REPLY);
  }
  return settled;
}

/**
 * The response body as an object, or an empty one.
 *
 * A route is not obliged to answer JSON — an upstream can interpose an HTML
 * error page, and a 503 may carry no body at all. Callers here only ever read
 * named fields off the result, so an empty object is the honest stand-in and
 * lets the STATUS decide what went wrong.
 */
async function readJsonBody(res: Response, onCutOff?: () => void): Promise<Record<string, unknown>> {
  try {
    const parsed = await res.json();
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch (err) {
    // A body that arrived whole and is not JSON is a SyntaxError; any other failure is the connection's.
    if ((err as { name?: unknown } | null)?.name !== "SyntaxError") onCutOff?.();
    return {};
  }
}

export class HermesAdapter implements HarnessAdapter {
  readonly id = "hermes" as const;

  /**
   * The Hermes session behind each conversation this surface has open, by
   * session key. Empty until that conversation's first reply reports one;
   * every later turn on the same key resumes it, which is what gives the
   * conversation memory — and keeping them apart is what lets a second tab be
   * a second conversation rather than a second view of the first.
   */
  private readonly sessions = new Map<string, string>();
  /**
   * The model each of those sessions answers on, as its turns recorded it. A
   * resumed session keeps its frozen launch from Hermes v0.22.4, so this is
   * what the conversation goes on answering with after the header changes
   * model — see `conversationModel`.
   */
  private readonly sessionModels = new Map<string, ConversationModel>();
  /**
   * The in-flight turn per conversation, so Stop aborts the one the owner is
   * looking at and closing a tab aborts its own. A turn left running in
   * another tab is the point of a second tab, not collateral.
   *
   * Aborting one only stops THIS PAGE reading it. The turn itself runs on the
   * box, outlives the request (a reload must not stop it — TASK-2117), and is
   * stopped by `stopOnBox`, which is what Stop and closing a tab also call.
   * `turnId` is the one this page sent, so a Stop that beats the request to
   * the box still lands on it. `followed` is one it only reads, after a reload,
   * as the box named it: for Stop, which ends that turn alone.
   */
  private readonly inFlight = new Map<string, { controller: AbortController; turnId?: string; followed?: string; stopping?: boolean }>();
  /** Turns not sent yet, by conversation: the box knows none of them, so a Stop ends each of them here. */
  private readonly unsent = new Map<AbortController, string>();
  private readonly statusListeners = new Set<(s: HarnessStatus, detail?: string) => void>();
  /** Ends the wait for a box that stopped answering; null while it answers. */
  private stopWaiting: (() => void) | null = null;

  constructor(
    readonly capabilities: HarnessCapabilities,
    /** The conversation on screen, or the one named: a message held for a dropped connection, and a voice call, go to where they were said. */
    private readonly context: (sessionKey?: string) => HermesTurnContext,
    /** See the note on the gateway adapter: the narrow call, not `typeof fetch`. */
    private readonly fetchImpl: FetchLike = (input, init) => fetch(input, init),
  ) {}

  /**
   * There is nothing to hold open, so this reports connected and resolves.
   *
   * The chat used to do exactly this inline, and it read as a lie: a component
   * that says "connected" with no socket behind it. It is the same answer here,
   * but it is now the adapter's answer and it comes with
   * `capabilities.hasLiveConnection === false`, which tells the UI not to
   * render a connection banner at all rather than to render a green one about
   * a wire that does not exist.
   *
   * What CAN go away is the box itself — the network, a tunnel, its web server.
   * That is noticed by the request that failed, see `connectionLost`.
   */
  async connect(): Promise<void> {
    if (!this.stopWaiting) this.emit("connected");
  }

  /**
   * Stop READING: the page is going away. The turns themselves go on on the box
   * and are recorded there, which is the whole point — a page that unmounts on
   * a reload must not be what ends an answer. Only `abortTurn` stops one.
   */
  disconnect(): void {
    for (const { controller } of this.inFlight.values()) controller.abort();
    this.inFlight.clear();
    this.stopWaiting?.();
  }

  /**
   * The box stopped answering this page (TASK-3965): report "connecting", ask
   * again on the chats' own reconnect ladder until it answers, then report
   * "connected" — which sends what was held meanwhile.
   */
  private connectionLost(): void {
    if (this.stopWaiting || this.statusListeners.size === 0) return;
    let tries = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let asked = 0;
    const ask = async () => {
      const mine = ++asked;
      timer = null;
      const back = await this.boxAnswers();
      if (this.stopWaiting !== stop) return;
      // A question outdated by the network's return decides nothing.
      if (!back) { if (mine === asked) wait(); return; }
      stop();
      this.emit("connected");
    };
    const wait = () => { timer = setTimeout(() => { void ask(); }, reconnectDelayMs(tries++)); };
    const unwatch = watchForReturn((networkBack) => {
      if (!timer && !networkBack) return;
      if (timer) clearTimeout(timer);
      tries = 0;
      void ask();
    });
    const stop = () => {
      unwatch();
      if (timer) clearTimeout(timer);
      this.stopWaiting = null;
    };
    this.stopWaiting = stop;
    this.emit("connecting");
    wait();
  }

  private async boxAnswers(): Promise<boolean> {
    try {
      const res = await this.fetchImpl(SESSION_PROBE_URL, { cache: "no-store", signal: AbortSignal.timeout(SESSION_PROBE_TIMEOUT_MS) });
      return res.ok;
    } catch {
      return false;
    }
  }

  /** The connection went away under a message: the chat holds it and sends it again under the same id. */
  private droppedTurn(cause: unknown): HarnessError {
    this.connectionLost();
    return new HarnessError("not-connected", "Not connected", cause);
  }

  onStatus(cb: (status: HarnessStatus, detail?: string) => void): () => void {
    this.statusListeners.add(cb);
    return () => {
      this.statusListeners.delete(cb);
    };
  }

  private emit(status: HarnessStatus, detail?: string) {
    for (const cb of this.statusListeners) cb(status, detail);
  }

  /**
   * A typed `/new` or `/reset` is two turns when words follow it (TASK-2520).
   *
   * Hermes starts a session in its CLIENT — its own TUI opens the new one — so
   * the command is not something `slash.exec` can run: handed to the slash
   * worker like any other command it sat there until the worker gave up, and
   * 45 seconds later the chat said "slash worker timed out" over a
   * conversation that was exactly where it had been (v0.23.1, the owner and
   * every other user alike). The chat route starts the fresh session itself
   * now and answers `freshSession`, which `settledTurn` reads as "forget the
   * session this conversation was on".
   *
   * The command goes out AS TYPED, so the box judges the whole message before
   * anything is cleared — a member of staff's `/new <anything>` is refused
   * there, and nothing of theirs is lost to a command they may not send. Only
   * once the box has said the session is fresh do the words after the command
   * go out, as the first message of the new conversation (as on the OpenClaw
   * edition). A turn carrying a file is left alone, as the route leaves it.
   */
  async sendTurn(req: TurnRequest, onEvent?: (event: TurnEvent) => void): Promise<TurnResult> {
    // Read NOW, once, for both requests: the owner may be in another tab by
    // the time the box has answered the first, and the words after the command
    // belong to the conversation the command was typed in — not to whichever
    // one is on screen by then. Nor is it the one on screen when the turn was
    // held before it came here (a trial box getting ClawBox AI ready, a dropped
    // connection): a turn that names its conversation goes to that one, and to
    // that one's role. A voice call names no role (it goes on while the owner
    // opens another tab): the role is then read for the conversation it names.
    const { devicePairing, modelsReady, ...shown } = this.context(req.sessionKey);
    const ctx = { devicePairing, modelsReady, ...(req.sessionKey === undefined || !req.role ? shown : { sessionKey: req.sessionKey, ...req.role }) };
    const typed = req.attachments.length === 0 && !req.callerSpeaks ? typedResetCommand(req.text) : null;
    if (!typed?.tail) return (await this.postTurn(ctx, req, onEvent)).result;
    const started = await this.postTurn(ctx, req);
    // A box that did not start a fresh session answered the message some
    // other way; that answer is the turn's.
    if (!started.fresh) return started.result;
    return (await this.postTurn(ctx, { ...req, text: typed.tail }, onEvent)).result;
  }

  /**
   * One request to the chat route for the conversation `ctx` names: the
   * settled turn, and whether the box said that conversation's session is fresh.
   */
  private async postTurn(
    ctx: HermesTurnContext,
    req: TurnRequest,
    onEvent?: (event: TurnEvent) => void,
  ): Promise<{ result: TurnResult; fresh: boolean }> {
    // Ask to be streamed to whenever the caller is listening. The route honours
    // the header when it can and answers with ordinary JSON when it cannot, so
    // asking is never a commitment — see `readStreamedTurn`.
    //
    // It used to be asked only while `capabilities.streamsTurns` said yes, and
    // that fact is read on page load and on a provider change and then kept: a
    // read that landed while the dashboard was restarting (an update, a reboot)
    // kept this page from streaming for the rest of its life, after the
    // dashboard was long back (TASK-2152). The route tries the dashboard for
    // every text turn anyway, so the probe can only ever have downgraded a turn
    // that would stream to one that arrives whole.
    const streaming = typeof onEvent === "function";
    // Captured NOW: the owner may be in another tab by the time the reply
    // lands, and the session id it reports belongs to the conversation that
    // asked, not to the one on screen.
    const key = ctx.sessionKey;
    const resumed = this.sessions.get(key);
    const controller = new AbortController();
    // Sent with the turn, so a Stop pressed before the route has registered it
    // is still matched to it. Only a value the route will accept is sent.
    const turnId = TURN_ID_RE.test(req.idempotencyKey) ? req.idempotencyKey : undefined;
    // A voice call's turn runs beside the chat's own, and Stop is for the chat's.
    if (!req.callerSpeaks || !this.inFlight.has(key)) this.inFlight.set(key, { controller, ...(turnId ? { turnId } : {}) });
    this.unsent.set(controller, key);
    const abortFromCaller = () => controller.abort();
    // A signal that is ALREADY aborted never fires its event again, so a Stop
    // that landed between building the turn and sending it would otherwise be
    // ignored and the request would go out anyway.
    if (req.signal?.aborted) controller.abort();
    else req.signal?.addEventListener("abort", abortFromCaller, { once: true });
    const provider = req.provider ?? "";
    const model = req.model ?? "";
    const reasoning = req.reasoning ?? "";
    try {
      if (provider && provider !== HERMES_AUTO_PROVIDER && !model && provider !== ctx.devicePairing.provider) {
        // Sending --provider without -m makes hermes fall back to config.yaml's
        // model.default, which belongs to the CONFIGURED provider — i.e. it
        // would run this provider against another one's model id. The route
        // rejects that too (409); catching it here turns a raw error into an
        // actionable one instead of burning a turn.
        throw new HarnessError(
          "invalid-input",
          ctx.modelsReady
            ? `No models are available for ${hermesProviderLabel(provider)} on this device. ` +
              "Add credentials for it in Settings, or pick another provider."
            : `Still loading ${hermesProviderLabel(provider)}'s models — try again in a moment.`,
        );
      }
      // A mid-conversation switch is a TRANSPORT concern, and it is now handled
      // as one: the chat route re-points the live session at the new
      // model/provider before submitting the prompt (`/model … --session` on
      // the dashboard socket — see hermes-dashboard-turn).
      //
      // This used to prepend a "[System note: this conversation has just been
      // switched to model …]" paragraph to the customer's own message instead.
      // It was never true. Nothing was switched — the resume call dropped the
      // override — so the note asked the model to claim a change that had not
      // happened, and the model, being asked in the message body rather than
      // told by its harness, correctly refused: "That 'system note' arrived
      // inside your chat message, not from my actual harness — my real session
      // configuration still says claude-fable-5." Configuration is never
      // message content; the message is now exactly what the customer typed.
      const outbound = req.text;
      const imageAttachments = req.attachments.filter((a) => isImageAttachment(a));
      const documentAttachments = req.attachments.filter((a) => !isImageAttachment(a));
      // A typed reset names the install its tab is on. One not known yet (a page
      // reloaded a moment ago) is read first, as a Stop does; a known one is kept.
      const install = ctx.agent && ctx.install === undefined && typedResetCommand(outbound)
        ? await ctx.readInstall?.().catch(() => undefined)
        : ctx.install;
      await saySpokenHere(key);
      if (controller.signal.aborted) throw new HarnessError("aborted", "Stopped.");
      this.unsent.delete(controller);
      const res = await this.fetchImpl(CHAT_ROUTE, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          // A request, not a demand. The route streams when the box can and
          // answers JSON when it cannot, and both are handled below.
          ...(streaming ? { Accept: "text/event-stream" } : {}),
        },
        body: JSON.stringify({
          message: outbound,
          // Staged absolute paths. The route re-resolves every one of them
          // against the staging root before any of it reaches argv — this side
          // is a convenience, not a check.
          // Pictures ride `--image`; anything else is named in the prompt for
          // the agent's file tools (the route writes the line).
          ...(imageAttachments.length
            ? { imagePaths: imageAttachments.map((a) => a.path) }
            : {}),
          ...(documentAttachments.length
            ? { documentPaths: documentAttachments.map((a) => a.path) }
            : {}),
          ...(model ? { model } : {}),
          ...(provider ? { provider } : {}),
          ...(reasoning ? { reasoning } : {}),
          // Which transcript the route records this turn under. OURS — the
          // agent's own id is `sessionId` below.
          sessionKey: key,
          // Continue this conversation instead of starting a fresh agent every
          // turn — otherwise a follow-up like "is it removed now?" reaches an
          // agent with no idea what "it" is.
          ...(resumed ? { sessionId: resumed } : {}),
          ...(turnId ? { turnId } : {}),
          ...(req.callerSpeaks ? { callerSpeaks: true, ...(req.rangAbout ? { rangAbout: req.rangAbout } : {}), ...(req.sharesScreen ? { sharesScreen: true } : {}) } : {}),
          ...(req.clears !== undefined ? { clears: req.clears } : {}),
          // An agent role's tab: the turn runs on that role's profile. Read
          // from the context captured above, like the key, so a reply never
          // lands on the role of a tab the owner has since moved to.
          ...(ctx.agent ? { agent: ctx.agent, ...(install !== undefined ? { install } : {}) } : {}),
        }),
        signal: controller.signal,
      }).catch((err: unknown) => {
        if (controller.signal.aborted || !turnId) throw err;
        throw this.droppedTurn(err);
      });
      // A streamed answer is read frame by frame; anything else is one JSON
      // body. The CONTENT TYPE decides, not what we asked for — the route falls
      // back to spawning the CLI whenever the box cannot stream this minute,
      // and that answer must still be understood.
      //
      // The JSON side is read defensively, and the status is branched on below
      // rather than above: parsing first meant a non-JSON error body — a
      // proxy's HTML 502, an empty 503 — rejected inside `res.json()`, and the
      // catch relabelled it `upstream` carrying the parser's text, so a 409
      // reached the user as "Unexpected token <" instead of the actionable
      // `invalid-input` the route actually sent.
      let cut = false;
      const data = isEventStream(res)
        ? await readStreamedTurn(res, onEvent, async () => { cut = await this.confirmSession(); }).catch((err: unknown) => {
          if (!cut || controller.signal.aborted || !turnId) throw err;
          throw this.droppedTurn(err);
        })
        : await readJsonBody(res, () => { cut = true; });
      // Reading the body is where a Stop most often lands — it is the long
      // part of the turn on both paths. On the JSON path a failed parse comes
      // back as an empty object, which would otherwise sail on and be returned
      // as a successful turn with no text; the run has to end as the abort it
      // was. The STREAMED path never reaches here after a Stop — it throws out
      // of `readStreamedTurn` — so the same question is asked again in the
      // catch below, which is what covers both.
      if (controller.signal.aborted) throw new HarnessError("aborted", "Stopped.");
      // The box stopped the turn on the owner's word from somewhere else — a
      // second window's Stop — and the route answers that with 499. A Stop, so
      // not "Hermes chat failed" under the reply that was stopped.
      if (res.status === 499 || data.stopped === true) throw this.stoppedTurn(key, data);
      // A tunnel's or a proxy's own page, for a box that is not there: the
      // route itself always says why it failed.
      if (res.status >= 502 && typeof data.error !== "string" && turnId) throw this.droppedTurn(undefined);
      // An answer that broke off half way says nothing: ask again under the same id.
      if (res.ok && cut && turnId) throw this.droppedTurn(undefined);
      // This box took the message already, before the connection dropped.
      if (data.alreadyTaken === true) return { result: { text: "", acknowledgedOnly: true, settled: true }, fresh: false };
      if (!res.ok) {
        throw new HarnessError(
          data?.code === "conversation_cleared" ? "cleared" : res.status === 409 || res.status === 400 ? "invalid-input" : "upstream",
          typeof data?.error === "string" && data.error ? data.error : "Hermes chat failed",
        );
      }
      return { result: this.settledTurn(key, resumed, data), fresh: data.freshSession === true };
    } catch (err) {
      // A STOP IS NOT AN UPSTREAM FAILURE, whichever way the body ended.
      //
      // An abandoned stream does not come back as an empty object: it throws —
      // on an `error` frame, and on a stream that ends without `done` — so the
      // check above the parse is reached only on the JSON path. A Stop whose
      // stream closed cleanly first (the route's own `controller.close()`
      // racing the client's abort, a proxy dropping the SSE body) therefore
      // arrived here as `upstream` + "The reply was cut off before it
      // finished.", and the surface put a red error line under the answer the
      // owner had just asked it to stop writing.
      if (controller.signal.aborted) throw new HarnessError("aborted", "Stopped.");
      throw asHarnessError(err, "upstream");
    } finally {
      req.signal?.removeEventListener("abort", abortFromCaller);
      this.unsent.delete(controller);
      if (this.inFlight.get(key)?.controller === controller) this.inFlight.delete(key);
    }
  }

  /**
   * The box stopped the turn. The session it ran on is the conversation's, also
   * when it was its first answer: the next message continues in it (TASK-4293).
   */
  private stoppedTurn(key: string, data: Record<string, unknown>): HarnessError {
    if (typeof data.sessionId === "string" && data.sessionId) this.sessions.set(key, data.sessionId);
    return new HarnessError("aborted", "Stopped.");
  }

  /**
   * The settled turn the route sent — on `done`, or as the JSON body — as the
   * result the chat paints, with the session it ran on remembered for the
   * conversation's next turn.
   */
  private settledTurn(key: string, resumed: string | undefined, data: Record<string, unknown>): TurnResult {
    // The box started a fresh session for this conversation (a typed /new or
    // /reset): the id it was on, and the model that session ran, go.
    if (data.freshSession === true) {
      this.sessions.delete(key);
      this.sessionModels.delete(key);
    }
    if (typeof data.sessionId === "string" && data.sessionId) {
      this.sessions.set(key, data.sessionId);
    }
    this.holdSessionModel(key, resumed, data);
    // Same MEDIA: split as the gateway path, so a picture renders the same
    // way whichever edition answered.
    const reply = splitAssistantMedia(typeof data.text === "string" ? data.text : "");
    // Thinking and tool steps ride BESIDE the answer. The route separated
    // them from the CLI's console output (or, where it could, read them
    // straight out of the agent's own record); folding them back into `text`
    // here would put the monologue right back in the bubble.
    // Named for what it IS — the monologue that came BACK — because
    // `reasoning` in `sendTurn` is already the effort level we sent.
    const thinking = typeof data.reasoning === "string" && data.reasoning ? data.reasoning : "";
    const toolCalls = toToolSummaries(data.toolCalls);
    return {
      text: reply.text,
      media: reply.images,
      audio: reply.audio,
      // A document the reply named, as the download card the transcript replays too.
      ...(reply.files.length ? { files: boundedFiles(reply.files) } : {}),
      ...(thinking ? { reasoning: thinking } : {}),
      ...(toolCalls.length ? { toolCalls } : {}),
      // What answered, as the route recorded it — the dashboard's own
      // session info after any switch, or the argv the CLI ran with. Not
      // `req.model`: that is what was ASKED for, and the two disagreeing is
      // the whole reason the record exists.
      ...(typeof data.model === "string" && data.model ? { model: data.model } : {}),
      ...(typeof data.provider === "string" && data.provider ? { provider: data.provider } : {}),
      ...(fallbackOf(data) ? { fallback: fallbackOf(data) } : {}),
    };
  }

  /**
   * Ask the box whether this page's session still holds, through the same fetch
   * the turn went out on; when it does not, the page goes to /login
   * (src/lib/session-expiry.ts).
   */
  private confirmSession(): Promise<boolean> {
    return confirmSessionStillValid((input, init) => this.fetchImpl(input, init));
  }

  /**
   * Follow the turn the box is still running for the conversation on screen —
   * the one a reload cut this page off from (TASK-2117).
   *
   * The route replays what the turn has said so far and then streams the rest,
   * in the same frames `sendTurn` reads, so the result is exactly the one the
   * page that sent it would have had. Null when nothing is running (204), and
   * also when the route will not say (an older box, a refusal): the transcript
   * then shows the answer once it is written, on the chat's next read.
   *
   * Registered as this conversation's in-flight turn, so Stop reaches it.
   */
  async attachLiveTurn(onEvent?: (event: TurnEvent) => void): Promise<TurnResult | null> {
    const key = this.context().sessionKey;
    const resumed = this.sessions.get(key);
    const controller = new AbortController();
    const following: { controller: AbortController; followed?: string } = { controller };
    this.inFlight.set(key, following);
    let cut = false;
    try {
      const res = await this.fetchImpl(`${CHAT_ROUTE}?sessionKey=${encodeURIComponent(key)}`, {
        headers: { Accept: "text/event-stream" },
        cache: "no-store",
        signal: controller.signal,
      }).catch((err: unknown) => { cut = true; throw err; });
      if (controller.signal.aborted) throw new HarnessError("aborted", "Stopped.");
      if (!res.ok || res.status === 204 || !isEventStream(res)) return null;
      const followed = res.headers.get("x-clawbox-turn-id") ?? "";
      if (TURN_ID_RE.test(followed)) following.followed = followed;
      const data = await readStreamedTurn(res, onEvent, async () => { cut = await this.confirmSession(); });
      if (controller.signal.aborted) throw new HarnessError("aborted", "Stopped.");
      if (data.stopped === true) throw this.stoppedTurn(key, data);
      return this.settledTurn(key, resumed, data);
    } catch (err) {
      if (controller.signal.aborted) throw new HarnessError("aborted", "Stopped.");
      // Cut off from it again: the read after the reconnect finds it, or its answer.
      if (cut) {
        this.connectionLost();
        return null;
      }
      throw asHarnessError(err, "upstream");
    } finally {
      if (this.inFlight.get(key)?.controller === controller) this.inFlight.delete(key);
    }
  }

  /**
   * Ask the box to stop the conversation's turn. This page reads on until the
   * box says that it stopped, which ends the turn with the same `aborted` as
   * ever (TASK-4293): the page used to stop reading at once and say "Stopped."
   * while the assistant worked on. The route records what was streamed and the
   * "Stopped." marker itself.
   */
  async abortTurn(turn?: { sessionKey: string; turnId: string }): Promise<void | "unconfirmed"> {
    if (turn) {
      const told = await this.stopOnBox(turn.sessionKey, turn.turnId, `${await this.roleQuery(this.context(turn.sessionKey))}&only=1`);
      if (told === "away") throw this.droppedTurn(undefined);
      // Refused by a box that is there: still owed, and asked again after the next drop.
      if (told === "refused") throw new HarnessError("upstream", "The box did not take the Stop.");
      return told === "unconfirmed" ? told : undefined;
    }
    const ctx = this.context();
    const key = ctx.sessionKey;
    const running = this.inFlight.get(key);
    // Pressed again while the box is still being asked.
    if (running?.stopping) return;
    this.dropUnsent(key);
    if (running) running.stopping = true;
    const role = await this.roleQuery(ctx);
    // An install read only now may answer late, with a newer turn of this tab running: this one alone is stopped.
    const turnId = running?.turnId ?? running?.followed;
    const told = await this.stopOnBox(key, turnId, ctx.agent && ctx.install === undefined && turnId ? `${role}&only=1` : role);
    if (!running) return told === "unconfirmed" ? told : undefined;
    running.stopping = false;
    // One that never left this page has nothing to confirm.
    if (told !== "taken" && !running.controller.signal.aborted) return "unconfirmed";
  }

  /** This page's end of a closed or cleared conversation: it reads its turn no more, and sends none that still waits. Gives the one it was reading. */
  private stopHere(key: string) {
    const running = this.inFlight.get(key);
    running?.controller.abort();
    this.dropUnsent(key);
    return running;
  }

  /** The conversation's turns that still wait here are not sent: the box knows none of them. */
  private dropUnsent(key: string): void {
    for (const [controller, conversation] of this.unsent) if (conversation === key) controller.abort();
  }

  /**
   * Ask the route to stop the turn `turnId`, or every turn running under `key`.
   * Best effort and never rejects: Stop is a button, and a box that cannot be
   * reached has nothing to stop that this page could act on. `role` is {@link roleQuery}'s. Answers
   * whether the box took the Stop, took it without Hermes confirming that it
   * stopped, refused it, or was not there to be told.
   */
  private async stopOnBox(key: string, turnId: string | undefined, role: string): Promise<"taken" | "unconfirmed" | "refused" | "away"> {
    const query = `sessionKey=${encodeURIComponent(key)}${turnId ? `&turnId=${encodeURIComponent(turnId)}` : ""}${role}`;
    try {
      const res = await this.fetchImpl(`${CHAT_ROUTE}?${query}`, {
        method: "DELETE",
        signal: AbortSignal.timeout(STOP_TIMEOUT_MS),
      });
      if (res.ok) return (await readJsonBody(res)).unconfirmed ? "unconfirmed" : "taken";
      console.warn("[hermes-adapter] the box did not take the Stop:", res.status);
      return res.status < 502 ? "refused" : "away";
    } catch {
      console.warn("[hermes-adapter] could not reach the box to stop the turn");
      return "away";
    }
  }

  /**
   * What a role's tab names in its Stop and in the transcript DELETE after it:
   * its agent and the install it was opened on (TASK-3711), read once for both.
   * The box compares them with the install it records and refuses each on its
   * own (409 `role_changed`). Empty for any other tab.
   */
  private async roleQuery(tab: RoleTabIdentity): Promise<string> {
    if (!tab.agent) return "";
    const install = tab.install ?? await tab.readInstall?.().catch(() => undefined);
    return `&agent=${encodeURIComponent(tab.agent)}${install !== undefined ? `&install=${install}` : ""}`;
  }

  /**
   * Forgetting the resumed session id IS the reset.
   *
   * The next message goes out with no `--resume`, so `hermes chat -q` opens a
   * fresh session on the box and the agent genuinely does not have the old
   * conversation. The provider/model the last turn ran on go with it: they
   * describe the conversation that just ended, and a stale pair would make the
   * first turn of the new one announce a "switch" that never happened.
   *
   * Idempotent — the (+) button is double-clickable. Rejects only when the box
   * refused it because the role was installed again (TASK-3711): that chat is
   * the new install's and is still there, so it is not reported as cleared.
   */
  async resetSession(): Promise<void> {
    const ctx = this.context();
    const key = ctx.sessionKey;
    // A turn still answering the conversation being forgotten is stopped
    // first — here, and on the box, where it would otherwise go on to write
    // its answer into the transcript this is about to clear: it no longer ends
    // with the request that sent it (TASK-2117). Never rejects either.
    const running = this.stopHere(key);
    const role = await this.roleQuery(ctx);
    await this.stopOnBox(key, running?.turnId, role);
    const [session, model] = [this.sessions.get(key), this.sessionModels.get(key)];
    this.sessions.delete(key);
    this.sessionModels.delete(key);
    // …and the replay log with it. Clearing only the session id would make the
    // agent forget while the screen refilled with the old conversation on the
    // next refresh — the worst of both, and exactly the split the durable
    // transcript could introduce if the two halves of "forget" ever drifted.
    const refused = await this.deleteTranscript(key, role);
    if (!refused) return;
    if (session !== undefined && !this.sessions.has(key)) {
      this.sessions.set(key, session);
      if (model) this.sessionModels.set(key, model);
    }
    throw new Error(refused);
  }

  /**
   * `<main>-<id>`: a bare filename, because the transcript store turns it into
   * one (`transcriptKeyIsSafe` is the contract). The Hermes session behind it
   * is opened by the first turn — sent with no id to resume, `hermes chat -q`
   * starts a fresh one and reports it back.
   */
  newSessionKey(mainSessionKey: string): string {
    const tabId = uuid().replace(/-/g, "").slice(0, 12).toLowerCase();
    // A ClawBox user's tab carries their name after the id (src/lib/chat-scope.ts),
    // so it names them alone however their username is spelled.
    return userTabKeyFor(mainSessionKey, tabId) ?? `${mainSessionKey}-${tabId}`;
  }

  ownsSessionKey(key: string): boolean {
    return transcriptKeyIsSafe(key);
  }

  /**
   * Abort whatever the tab was still running, forget its session id, delete
   * its transcript. Only the last is a request, and it is the same
   * best-effort call a reset makes.
   *
   * A role's tab says whose it was (TASK-3711): the context names another tab by
   * now. When the role was installed again since that tab was opened, the
   * transcript under its key is the new install's, and the box leaves it.
   */
  async deleteSession(key: string, opts: { running: boolean } & RoleTabIdentity): Promise<void> {
    const running = opts.running ? this.stopHere(key) : this.inFlight.get(key);
    // Stopped on the box BEFORE the transcript goes, and whatever this page
    // thinks: a turn can be running there that no page is following — one
    // left across a reload in a tab nobody re-opened, or sent from another
    // device. The stopped turn writes its own ending and the route answers
    // only once it has, so no write of it can land on the deleted transcript.
    const role = await this.roleQuery(opts);
    await this.stopOnBox(key, running?.turnId, role);
    this.sessions.delete(key);
    this.sessionModels.delete(key);
    await this.deleteTranscript(key, role);
  }

  /**
   * Only while a session is threaded: a conversation with none — a new chat,
   * or one this page reloaded into whose transcript recorded no session id —
   * opens a fresh session on its next turn, and that one runs on whatever the
   * header sends.
   */
  conversationModel(sessionKey: string): ConversationModel | null {
    if (!this.sessions.has(sessionKey)) return null;
    return this.sessionModels.get(sessionKey) ?? null;
  }

  /**
   * The session's live history as `state.db` holds it, estimated in tokens by
   * the size route, with Hermes' own compression line for the local window as
   * the limit (TASK-2127). A conversation with no session threaded yet — a new
   * chat — has nothing to measure.
   */
  async conversationSize(sessionKey: string): Promise<ConversationSize | null> {
    const sessionId = this.sessions.get(sessionKey);
    if (!sessionId) return null;
    // A role tab's session is in the role's profile (TASK-3711): the route measures it there.
    const ctx = this.context();
    const agent = ctx.sessionKey === sessionKey ? ctx.agent : undefined;
    try {
      const res = await this.fetchImpl(
        `${SIZE_ROUTE}?sessionId=${encodeURIComponent(sessionId)}${agent ? `&agent=${encodeURIComponent(agent)}` : ""}`,
        { cache: "no-store" },
      );
      if (!res.ok) return null;
      const data = await readJsonBody(res);
      const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null);
      const tokens = num(data.tokens);
      return tokens === null ? null : { tokens, window: num(data.window), limit: num(data.limit) };
    } catch {
      return null;
    }
  }

  /**
   * Hermes' own manual compression (`session.compress`) on the conversation's
   * session, through the compress route — the summary runs on the auxiliary
   * compression model, which is ClawBox AI while Local AI is on
   * (src/lib/hermes-local-ai.ts). Resolves only when Hermes says it
   * compressed: a "nothing to compress" is a refusal, never a success.
   */
  async compactConversation(sessionKey: string): Promise<{ tokensBefore?: number; tokensAfter?: number }> {
    const sessionId = this.sessions.get(sessionKey);
    if (!sessionId) throw new HarnessError("invalid-input", "This conversation has no session to shorten yet.");
    // A role tab's session is shortened in the role's profile (TASK-3711).
    const ctx = this.context();
    const agent = ctx.sessionKey === sessionKey ? ctx.agent : undefined;
    let res: Response;
    try {
      res = await this.fetchImpl(COMPRESS_ROUTE, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId, ...(agent ? { agent } : {}) }),
      });
    } catch (err) {
      throw asHarnessError(err, "upstream");
    }
    const data = await readJsonBody(res);
    if (!res.ok || data.compressed !== true) {
      throw new HarnessError("upstream", typeof data.error === "string" && data.error ? data.error : "The conversation was not shortened.");
    }
    const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
    return { tokensBefore: num(data.tokensBefore), tokensAfter: num(data.tokensAfter) };
  }

  /**
   * Keep what the session behind `key` answers on, after a turn that came
   * back. A turn that recorded a model settles it — the dashboard's own session
   * info after any `/model … --session` switch, or the argv a NEW CLI session
   * ran with. A RESUMED turn that recorded nothing was answered by the
   * session's own route (the v0.22.4 CLI resume sends no `-m`), which is the
   * model it already held, so that stays. A session this turn OPENED with
   * nothing recorded is unknown, and unknown claims nothing.
   */
  private holdSessionModel(key: string, resumed: string | undefined, turn: Record<string, unknown>): void {
    const threaded = this.sessions.get(key);
    // A fallback answers one turn; the session stays on the pick it stood in for.
    const data: Record<string, unknown> = { ...(fallbackOf(turn) ?? turn) };
    const model = typeof data.model === "string" ? data.model.trim() : "";
    if (!threaded) {
      this.sessionModels.delete(key);
    } else if (model) {
      const provider = typeof data.provider === "string" ? data.provider.trim() : "";
      this.sessionModels.set(key, { model, ...(provider ? { provider } : {}) });
    } else if (threaded !== resumed) {
      this.sessionModels.delete(key);
    }
  }

  /**
   * Deliberately not fatal. The agent has ALREADY forgotten by the time this
   * runs (dropping the session id is the reset that matters), so throwing here
   * would report a failed reset that in fact succeeded — and a restart is a
   * double-clickable button, so this stays idempotent. One the box refused as
   * another install's is answered with its words: nothing was cleared.
   */
  private async deleteTranscript(key: string, role: string): Promise<string | undefined> {
    try {
      const res = await this.fetchImpl(`${TRANSCRIPT_ROUTE}?sessionKey=${encodeURIComponent(key)}${role}`, {
        method: "DELETE",
        signal: AbortSignal.timeout(TRANSCRIPT_TIMEOUT_MS),
      });
      if (!res.ok) {
        console.warn("[hermes-adapter] could not clear the stored transcript:", res.status);
        const body = (res.status === 409 ? await res.json().catch(() => null) : null) as { code?: string; error?: string } | null;
        if (body?.code === "role_changed") return body.error ?? "This agent role was installed again.";
      }
    } catch {
      console.warn("[hermes-adapter] could not reach the transcript store to clear it");
    }
  }

  /**
   * The conversation as the box recorded it, so a refresh does not empty a
   * screen the agent still remembers.
   *
   * This reads OUR replay log, never the agent's own session database. The two
   * answer different questions and only one of them may decide what is drawn:
   * see the note at the top of `transcript-store.ts`.
   */
  async loadHistory(options?: HistoryOptions): Promise<HistoryPage> {
    const limit = options?.limit ?? 50;
    const key = this.context().sessionKey;
    try {
      const res = await this.fetchImpl(`${TRANSCRIPT_ROUTE}?sessionKey=${encodeURIComponent(key)}&limit=${encodeURIComponent(String(limit))}`, {
        // The transcript is the one thing on this surface that MUST NOT be
        // served from a cache: a reset writes an empty store and a stale 200
        // would repaint the conversation the user just deleted.
        cache: "no-store",
        signal: AbortSignal.timeout(TRANSCRIPT_TIMEOUT_MS),
      });
      if (!res.ok) {
        throw new HarnessError("upstream", "Could not read the stored transcript.");
      }
      const data = await res.json();
      const rows = Array.isArray(data?.messages) ? data.messages : [];
      // The session the conversation on screen ran on. A reloaded page has no
      // id of its own, and without this its next turn opened a fresh session
      // that knew nothing of what it redraws. A live page keeps its own.
      if (typeof data?.sessionId === "string" && data.sessionId && !this.sessions.has(key)) {
        this.sessions.set(key, data.sessionId);
      }
      return {
        // A spent plan limit in the live line's own words (TASK-2523): the box stores the provider's.
        messages: rows.filter(isHistoryMessage).map((row: HistoryMessage) => {
          // Stored for every reader, so the Android app takes the shop out of it here.
          if (row.text === TRIAL_AI_CAP_TEXT) return { ...row, text: trialAiCapText() };
          const text = row.variant === "error" && options?.failureWords
            ? planLimitSentence(row.text, undefined, { ...options.failureWords, failedOn: row, failedAt: row.timestamp })
            : null;
          return text ? { ...row, text } : row;
        }),
        // There is no image-generation wait to resolve on this path: the
        // OpenClaw failure notice this reports is a gateway artefact with no
        // Hermes equivalent, so the honest answer is always "no verdict".
        imageGenerationFailed: false,
        // The box is still answering this conversation — a reload landed
        // mid-turn. The chat follows it through `attachLiveTurn`.
        ...(data?.liveTurn === true ? { liveTurn: true } : {}),
      };
    } catch (err) {
      // One failed read may be the read's own trouble; a box that answers
      // nothing at all is away.
      if (!this.stopWaiting) void this.boxAnswers().then((answers) => { if (!answers) this.connectionLost(); });
      throw asHarnessError(err, "upstream");
    }
  }

  /**
   * Hermes' own command catalogue, through the box's route.
   *
   * The normalising already happened server-side (the route reads
   * `commands.catalog` off the dashboard socket and hands back rows), so this
   * is a read and a shape check — but it IS a shape check, because the rows are
   * about to be rendered and a route can be reached by anything that has the
   * owner's cookie.
   *
   * Rejects when the route failed — AND when it answered `available: false`,
   * which is the route saying it could not ask the dashboard at all.
   *
   * That flag was deliberately dropped here once, on the reasoning that the
   * composer's answer to both is no popover and the catalogue is re-asked on
   * the next connect either way. The second half was never true on THIS
   * edition: `connect()` emits `connected` once and there is no socket to
   * cycle, so a 200-with-an-empty-list from a dashboard that was restarting
   * became "this box has no commands" for the life of the page. Reading it puts
   * the two back on the right side of the transport contract — a rejection
   * means "could not ask", which is exactly what this is, and it is what the
   * hook's bounded retry acts on. An empty list beside `available: true` stays
   * an ANSWER and is returned as one.
   */
  async listCommands(): Promise<readonly SlashCommand[]> {
    try {
      const res = await this.fetchImpl(COMMANDS_ROUTE, {
        cache: "no-store",
        signal: AbortSignal.timeout(COMMANDS_TIMEOUT_MS),
      });
      if (!res.ok) {
        throw new HarnessError("upstream", "Could not read the command list.");
      }
      const data = await res.json();
      // Only an EXPLICIT false: a server that predates the flag says nothing,
      // and "it did not say" must not become "it could not ask".
      if (data?.available === false) {
        throw new HarnessError("upstream", "Could not reach this box's command catalogue.");
      }
      const rows = Array.isArray(data?.commands) ? data.commands : [];
      return rows.filter(isSlashCommand);
    } catch (err) {
      throw asHarnessError(err, "upstream");
    }
  }

  /**
   * Draw one picture through the box's own images route.
   *
   * This is the half of image generation that OpenClaw gets from its agent and
   * Hermes could not: its image-generation provider slot ships EMPTY, so before
   * this a request for a picture reached no provider and the turn ran until it
   * timed out. The trigger moves to the composer and the box makes the call —
   * see `imageGenerationTrigger`, which is also where a box whose slot HAS been
   * filled goes back to being asked in plain words instead.
   *
   * NOT threaded through `sessionId`, and that is a deliberate limit rather
   * than an oversight: the picture is fetched from the proxy without the agent
   * being involved, so the conversation the agent remembers does not contain
   * it and a follow-up like "make it bluer" cannot work. The transcript the
   * SCREEN replays does contain it, which is what keeps the two honest — the
   * customer sees exactly what the box did.
   *
   * The route writes both transcript records itself, before and after the
   * upstream call, so a customer who closes the tab on a 15-second generation
   * still finds the picture waiting on their next visit.
   */
  async generateImage(prompt: string, signal?: AbortSignal): Promise<{ media: readonly string[] }> {
    if (this.capabilities.imageGenerationTrigger !== "composer") {
      throw new HarnessError("unsupported", "This box cannot generate pictures.");
    }
    let res: Response;
    try {
      res = await this.fetchImpl(IMAGES_ROUTE, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // Recorded under the conversation that asked for it, like a turn.
        body: JSON.stringify({ prompt, sessionKey: this.context().sessionKey }),
        ...(signal ? { signal } : {}),
      });
    } catch (err) {
      throw asHarnessError(err, "upstream");
    }
    // The customer hit Stop. Not a failure, and it must not become a red
    // bubble — same contract as a stopped turn.
    if (res.status === 499 || signal?.aborted) {
      throw new HarnessError("aborted", "Stopped.");
    }
    const data = await readJsonBody(res);
    if (!res.ok) {
      const message = typeof data.error === "string" && data.error
        ? data.error
        : "Could not generate the picture.";
      // The route's own statuses, mapped to the affordance each one wants: 503
      // is "link this box" and belongs on `not-configured`, a 4xx is the
      // prompt, and everything else is the far side having a bad day.
      throw new HarnessError(
        res.status === 503
          ? "not-configured"
          : res.status >= 400 && res.status < 500
            ? "invalid-input"
            : "upstream",
        message,
      );
    }
    const media = Array.isArray(data.media)
      ? data.media.filter((ref): ref is string => typeof ref === "string" && ref.length > 0)
      : [];
    if (media.length === 0) {
      // A 200 with nothing in it would otherwise end the wait with an empty
      // bubble, which reads as "the box drew nothing" rather than as a fault.
      throw new HarnessError("upstream", "ClawBox AI returned no picture.");
    }
    return { media };
  }

  async patchSessionDefaults(_patch: { thinkingLevel?: string | null }): Promise<void> {
    void _patch;
    // Hermes carries its reasoning level on the turn itself
    // (`capabilities.reasoningScope === 'per-turn'`), so there is nothing
    // sticky to patch. Never called: `canPatchSessionDefaults` is false and
    // `shouldPatchSessionDefaults` checks it first.
    throw new HarnessError("unsupported", "This harness has no sticky session defaults.");
  }

  /** Test seam: the session id the conversation on screen is threaded through. */
  get threadedSessionId(): string {
    return this.sessions.get(this.context().sessionKey) ?? "";
  }
}
