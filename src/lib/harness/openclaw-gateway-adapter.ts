import { uuid } from "@/lib/chat-history-cache";
import { chatFailureNote, type ChatFailureWords } from "@/lib/chat-error-text";
import { userTabKeyFor } from "@/lib/chat-scope";
import { isSentinel, isInterSessionEnvelope } from "@/lib/chat-sentinels";
import { commandsFromOpenClawList, type SlashCommand } from "@/lib/chat-slash-commands";
import { openclawSessionTokens, type ConversationSize } from "@/lib/chat-local-fit";
import {
  isInternalRoutingMessage,
  isFailedImageGenerationNotice,
} from "@/lib/chat-internal-messages";
import {
  splitAssistantMedia,
  splitUserAttachments,
  extractAudioAttachments,
  extractFileAttachments,
  boundedAudio,
  boundedFiles,
} from "@/lib/chat-media";
import {
  asHarnessError,
  HarnessError,
  type FetchLike,
  type HarnessAdapter,
  type HarnessCapabilities,
  type HarnessStatus,
  type HistoryMessage,
  type HistoryOptions,
  type HistoryPage,
  type TurnEvent,
  type TurnRequest,
  type TurnResult,
} from "./transport";
import { spokenTurnFacts } from "@/lib/call/engine";
import { saySpokenHere } from "@/lib/this-desktop";
import { isSessionPreparationRefusal } from "@/lib/chat-gateway-starting";
import { isOfficeDocumentName, isSpreadsheetName, officeTextPath } from "@/lib/office-documents";

/**
 * The OpenClaw side of the transport, wrapping today's gateway RPCs 1:1.
 *
 * This file MOVES code; it does not rewrite it. Every method below is the call
 * the chat already made, with the same method name and the same parameter
 * shape, and the history projection is the one that shipped — see the comment
 * above `projectGatewayHistory` for why that matters more here than anywhere
 * else in this program.
 *
 * The socket itself — the handshake, the retry ladder, the `session.message`
 * subscription and the event stream that paints streaming replies — still
 * lives in the chat component and is reached through `GatewayLink`. That is
 * the deliberate seam of a strangler: the RPC vocabulary moves first, on its
 * own, so the diff can be reviewed as "same frames, new home" before anything
 * touches 500 lines of event handling.
 */

/**
 * How many rows a history read asks the gateway for. ROWS, not messages: the
 * core (2026.12.22) counts each command and each result into them, whatever
 * its docs say about skipping tool-only entries, so one task of 30 commands is
 * 62 rows and can fill a page by itself.
 */
export const HISTORY_LIMIT = 50;

/** The rows asked for with each older page (the core's own default), and how many of those one read may take. */
const OLDER_PAGE_ROWS = 200;
const MAX_OLDER_PAGES = 5;

/** What a first read wants to show before it stops reading on: this many messages, this many of them the person's. */
const ENOUGH_MESSAGES = 20;
const ENOUGH_QUESTIONS = 3;

/** A chat left open grows by every turn. Past this many rows nobody scrolled back for, the next read starts from a new page. */
const MAX_LIVE_ROWS = 1000;

/** The rows of a transcript read so far, and the cursor of the page before them: null at the start of the conversation. */
interface LoadedRows {
  rows: unknown[];
  older: string | null;
}

/**
 * How long the spoken-reply side-fetch may take before the transcript gives up
 * on it. Generous for a request that never leaves the box, and short enough
 * that a wedged local server cannot hold the history read open.
 */
export const SPOKEN_HISTORY_TIMEOUT_MS = 10_000;

/**
 * The DELTA half of `chat.history`, and the reason a read no longer has to pull
 * fifty messages to learn that one arrived.
 *
 * The RPC takes an optional `cursor`. A cursor shaped `history-page:…` asks for a
 * WINDOW of the transcript; any other cursor is a delta cursor, and the gateway
 * answers with only what was appended since it:
 *
 *   { kind: "delta", messages, deltaCursor, … }  — what happened since
 *   { kind: "reset" }                           — "I cannot tell you; read a page"
 *
 * A FULL page carries `deltaCursor` too, so a client's first read arms this and
 * every read after it is the difference.
 *
 * A delta row is an ENVELOPE — `{ sessionKey, message, messageId, messageSeq,
 * runId }` — around the same message object a page carries. `deltaHistoryRows`
 * unwraps it, so the merge feeds `projectGatewayHistory` rows of one shape.
 *
 * OPTIONAL CAPABILITY, both ways: a core that predates the cursor REJECTS the
 * param (the RPC validates what it is given) and one that predates the delta
 * simply answers a page. The first is retried once without the cursor, the
 * second is recognised by the absence of `kind` — so on an old box this is
 * exactly the full read it always was, and no caller has to know which box it
 * is talking to.
 */
/** The cursor the gateway offered, if it did: the one that continues a delta, or the one of the next older page. */
function asCursor(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/**
 * The rows of a delta, unwrapped from their envelopes.
 *
 * A row with no `message` field is already a message — the shape a page returns,
 * and the shape a core that answers deltas without envelopes uses — so it is
 * passed through rather than dropped.
 */
export function deltaHistoryRows(messages: unknown): unknown[] {
  if (!Array.isArray(messages)) return [];
  return messages.map((row) => {
    if (row && typeof row === "object" && "message" in row) {
      const inner = (row as { message?: unknown }).message;
      if (inner && typeof inner === "object") return inner;
    }
    return row;
  });
}

/** The rows a transcript is drawn from. The results of commands never are, and would be most of what is kept. */
function drawnRows(messages: unknown): unknown[] {
  return deltaHistoryRows(messages).filter((row) => {
    const role = (row as { role?: unknown } | null)?.role;
    return typeof role === "string" && !/^tool/i.test(role);
  });
}

/** What names a row in every read of it: the gateway's id, or the row itself where it has none. */
function rowKey(row: unknown): unknown {
  return (row as { __openclaw?: { id?: unknown } | null } | null)?.__openclaw?.id ?? row;
}

/** `read` with the older rows `loaded` holds put back above it, when the two share a row; `read` alone when they do not. */
function withLoadedRows(loaded: LoadedRows, read: LoadedRows): LoadedRows {
  const at = new Map<unknown, number>();
  loaded.rows.forEach((row, i) => { if (!at.has(rowKey(row))) at.set(rowKey(row), i); });
  const shared = read.rows.find((row) => at.has(rowKey(row)));
  const above = shared === undefined ? 0 : at.get(rowKey(shared))!;
  return above === 0 ? read : { rows: [...loaded.rows.slice(0, above), ...read.rows], older: loaded.older };
}

/** Strip gateway wrapper tags like `<final>`, `<thinking>`, etc. */
export function stripGatewayTags(text: string): string {
  return text.replace(/<\/?(?:final|thinking|response|answer|reply)>/gi, "").trim();
}

/** Pull the text content out of a gateway message object. */
export function extractText(msg: unknown): string {
  if (!msg || typeof msg !== "object") return "";
  const m = msg as Record<string, unknown>;
  if (typeof m.text === "string") return stripGatewayTags(m.text);
  if (typeof m.content === "string") return stripGatewayTags(m.content);
  if (Array.isArray(m.content)) {
    const raw = m.content
      .map((block: unknown) => {
        if (!block || typeof block !== "object") return "";
        const b = block as Record<string, unknown>;
        if (b.type === "text" && typeof b.text === "string") return b.text;
        if (b.type === "thinking") return "";
        return "";
      })
      .filter(Boolean)
      .join("\n");
    return stripGatewayTags(raw);
  }
  return "";
}


/** The words for a stored failure: the model it names, and when it happened ("resets 3pm" counts from then). */
const wordsAsOf = (m: Record<string, unknown>, words: ChatFailureWords | undefined): ChatFailureWords | undefined => words && {
  ...words,
  ...(typeof m.timestamp === "number" ? { failedAt: m.timestamp } : {}),
  ...(typeof m.model === "string" && typeof m.provider === "string" ? { failedOn: { model: m.model, provider: m.provider } } : {}),
};

/** The gateway's `customType` for a run that ended in an error before any reply. */
const RUN_FAILED_BEFORE_REPLY = "run-failed-before-reply";

/** The gateway's own preface on that row, ahead of the raw error it quotes. */
const STORED_FAILURE_PREFACE_RE = /^\s*Your request couldn['\u2019]t be completed:\s*/i;

/**
 * The stored failure row as the chat's own failure note — the same sentence,
 * tone and button the live error frame paints (`chatFailureNote`), tagged with
 * the failed run so the live copy and this one are never shown side by side.
 * Never the row's own text: it quotes the gateway's error for an operator,
 * device path and CLI instruction included.
 */
function storedRunFailure(m: Record<string, unknown>, words: ChatFailureWords | undefined): HistoryMessage | null {
  if (m.customType !== RUN_FAILED_BEFORE_REPLY || m.display === false) return null;
  const stored = typeof m.content === "string" ? m.content : extractText(m);
  const note = chatFailureNote(stored.replace(STORED_FAILURE_PREFACE_RE, ""), undefined, wordsAsOf(m, words));
  const meta = m.__openclaw && typeof m.__openclaw === "object" ? m.__openclaw as Record<string, unknown> : null;
  const runId = typeof meta?.runId === "string" && meta.runId ? meta.runId : undefined;
  return {
    role: "system",
    text: note.text,
    timestamp: (m.timestamp as number) || 0,
    ...(runId ? { failedRun: runId } : {}),
    ...(note.variant ? { variant: note.variant } : {}),
    ...(note.actions ? { actions: note.actions } : {}),
  };
}

/**
 * An assistant row that is a provider's refusal rather than a reply
 * (`stopReason: "error"`), as the chat's own failure note — tagged with its
 * run, so the line the live error frame painted and this one are never shown
 * side by side. Never the row's own text: that is the gateway's rendering of
 * the provider's error, written for an operator.
 */
function recordedAssistantFailure(
  m: Record<string, unknown>,
  role: string,
  words: ChatFailureWords | undefined,
): HistoryMessage | null {
  if (role !== "assistant" || m.stopReason !== "error") return null;
  const raw = typeof m.errorMessage === "string" && m.errorMessage.trim() ? m.errorMessage : extractText(m);
  const note = chatFailureNote(raw, undefined, wordsAsOf(m, words));
  const meta = m.__openclaw && typeof m.__openclaw === "object" ? m.__openclaw as Record<string, unknown> : null;
  const runId = typeof meta?.runId === "string" && meta.runId ? meta.runId : undefined;
  return {
    role: "system",
    text: note.text,
    timestamp: (m.timestamp as number) || 0,
    ...(runId ? { failedRun: runId } : {}),
    ...(note.variant ? { variant: note.variant } : {}),
    ...(note.actions ? { actions: note.actions } : {}),
  };
}

/**
 * Turn a raw `chat.history` page into the transcript the chat renders.
 *
 * THE SHARPEST EDGE IN THIS PROGRAM. What looks like one function is about six
 * independent bug fixes with no unifying rule between them, each written
 * against a real customer report:
 *
 *  - sentinels are dropped;
 *  - `isInternalRoutingMessage` catches background-job results that OpenClaw
 *    routes back into the conversation as `role: "user"`, which would otherwise
 *    put a wall of internal text in the transcript attributed to the person;
 *  - `isInterSessionEnvelope` runs BEFORE `splitAssistantMedia`, so an envelope
 *    carrying a MEDIA: line is dropped whole rather than surviving as a
 *    picture;
 *  - the image-failure notice only counts if it is NEWER than the wait began,
 *    because every read returns the last 50 messages and an older failure ended
 *    the wait ~400 ms after it started;
 *  - a user image sent with no caption survives, where it used to vanish
 *    together with the answer that replied to it;
 *  - the spoken reply, stored as its own message with the same text, is folded
 *    into the preceding bubble instead of showing the answer twice.
 *
 * Re-deriving any of these is how a shipped fix reopens. It moved here byte
 * for byte and should be changed only with a customer report in hand.
 *
 * Pure — no socket, no fetch, no React — which is what lets a golden fixture
 * pin it.
 */
export function projectGatewayHistory(
  rawMessages: unknown[],
  spokenPayload: unknown,
  options?: { imageWaitFrom?: number | null; failureWords?: ChatFailureWords },
): HistoryPage {
  const imageWaitFrom = options?.imageWaitFrom ?? null;
  const watchingImage = imageWaitFrom !== null;
  let imageGenerationFailed = false;
  const chatMsgs: HistoryMessage[] = [];
  for (const msg of rawMessages) {
    // A row off the wire is not guaranteed to be an object. `extractText`
    // guards this itself, but the `role` read below runs first and would throw
    // a TypeError on a `null` or a primitive, taking the whole transcript down
    // rather than dropping one unusable row.
    if (!msg || typeof msg !== "object") continue;
    const m = msg as Record<string, unknown>;
    const role = (m.role as string)?.toLowerCase();
    // The box's own record of a run that failed before it replied. Skipped with
    // every other non-chat row until 2026-10-30, and that is how a ClawBox AI
    // turn with no usable sign-in left the owner's question with nothing under
    // it: the live error line went up, the `session.message` push for this
    // very row re-read the transcript, and the mascot chat's re-read — which
    // keeps no notes of its own — painted the transcript without it.
    if (role === "custom") {
      const failure = storedRunFailure(m, options?.failureWords);
      if (failure) chatMsgs.push(failure);
      continue;
    }
    if (role !== "user" && role !== "assistant") continue;
    // A reply that never came: the provider refused the turn. OpenClaw's
    // history renders that row as its own copy of the provider's error
    // ("LLM request rejected: … unknown variant `image_url` …", measured on a
    // lab box, TASK-2261), which painted the raw error beside the chat's own
    // failure line. It is the same failure, so it is the same line.
    const recordedFailure = recordedAssistantFailure(m, role, options?.failureWords);
    if (recordedFailure) {
      chatMsgs.push(recordedFailure);
      continue;
    }
    const raw = extractText(m);
    if (isSentinel(raw)) continue;
    // OpenClaw routes background-job results back into the conversation as
    // `role: "user"` messages. They are instructions to the agent, not
    // anything the person typed, and rendering them puts a wall of internal
    // text in the transcript attributed to the user.
    const timestamp = (m.timestamp as number) || 0;
    if (isInternalRoutingMessage(m, raw)) {
      // Only a notice NEWER than the wait counts. Every history read
      // returns the last 50 messages, so failures from earlier generations
      // are still in the window — treating those as this job's outcome
      // ended the wait ~400ms after it started and the banner never showed.
      // Both sides of the comparison are server timestamps, so a browser
      // clock that disagrees with the device cannot skew it.
      if (watchingImage && timestamp > imageWaitFrom && isFailedImageGenerationNotice(raw)) {
        imageGenerationFailed = true;
      }
      continue;
    }
    // Inter-session routing envelopes are machinery addressed to the agent,
    // not chat content — drop the whole message (TASK-416). Kept alongside
    // isInternalRoutingMessage rather than replacing it: that one catches
    // background-job results arriving as role:"user", this one catches the
    // generic envelope on either role, and the two were written against
    // different failure reports. Checked BEFORE splitAssistantMedia so an
    // envelope carrying a MEDIA: line is dropped whole rather than
    // surviving as a picture. Shared with ChatApp so the surfaces can't drift.
    if (isInterSessionEnvelope(raw, m)) continue;
    if (role === "user") {
      // The customer's own attachments come out first, as picture URLs
      // rather than as the `[Attached file: /abs/path]` lines the composer
      // wrote (TASK-436). The generic single-bracket strip below still runs
      // on what is left, so every OTHER leading prefix — `[System: …]` and
      // friends — is dropped exactly as before.
      const { text: withoutAttachments, images, audio, files } = splitUserAttachments(raw);
      const stripped = withoutAttachments.replace(/^\[[^\]]+\]\s*/, "");
      // Attachments the bubble cannot draw or play are re-labelled the way the live composer
      // labels them, so the bubble a customer sees before and after a
      // refresh is the same bubble rather than two different ones.
      const cleaned = [files.map((name) => `📎 ${name}`).join("\n"), stripped]
        .filter(Boolean)
        .join("\n");
      // An image sent with no caption used to disappear from history
      // entirely, because nothing survived the strip and this `continue`
      // took the whole turn with it — leaving the answer replying to a
      // question that was not there.
      if (!cleaned && images.length === 0 && audio.length === 0) continue;
      const idempotencyKey = typeof m.idempotencyKey === "string" ? m.idempotencyKey : undefined;
      chatMsgs.push({ role: "user", text: cleaned, timestamp, idempotencyKey, images, ...(audio.length ? { audio } : {}) });
      continue;
    }
    // Replayed history carries the same MEDIA: lines the live turn did, so
    // a reopened chat shows its pictures rather than a bare caption.
    const { text, images: directiveImages, audio: directiveAudio, files: directiveFiles } = splitAssistantMedia(raw);
    const audio = boundedAudio(extractAudioAttachments(m), directiveAudio);
    // Files the agent attached structurally (attachment parts, mediaUrl[s])
    // and by directive, so a reopened chat keeps its download cards.
    const structured = extractFileAttachments(m);
    const images = [...new Set([...directiveImages, ...structured.images])];
    const files = boundedFiles(directiveFiles, structured.files);
    if (!text && images.length === 0 && audio.length === 0 && files.length === 0) continue;
    // Replayed history repeats the live path's two-message shape: the
    // spoken reply is stored as its own message carrying the same text.
    // Folded into the preceding bubble so a reopened chat shows one answer
    // with a player rather than the answer twice.
    const previous = chatMsgs[chatMsgs.length - 1];
    if (
      text.length > 0 &&
      audio.length > 0 &&
      images.length === 0 &&
      files.length === 0 &&
      previous &&
      previous.role === "assistant" &&
      previous.text === text &&
      (previous.audio?.length ?? 0) === 0
    ) {
      previous.audio = audio;
      continue;
    }
    // The run that wrote it, off the gateway's own record: what the live final
    // for the same run is recognised by when this read painted it first
    // (TASK-2494, `withAssistantReply`).
    const meta = m.__openclaw && typeof m.__openclaw === "object" ? m.__openclaw as Record<string, unknown> : null;
    const runId = typeof meta?.runId === "string" && meta.runId ? meta.runId : undefined;
    chatMsgs.push({ role: "assistant", text, timestamp, images, audio, ...(files.length ? { files } : {}), ...(runId ? { idempotencyKey: runId } : {}) });
  }
  // Current OpenClaw merges TTS supplement records into chat.history, but
  // older supported gateways do not. The session-gated device route reads
  // the canonical transcript and returns only target timestamp + playable
  // URLs, which makes this survive a fresh browser and a full reboot.
  const durableAudio = new Map<number, string[]>();
  const spokenItems =
    spokenPayload && typeof spokenPayload === "object"
      ? (spokenPayload as { items?: unknown }).items
      : null;
  if (Array.isArray(spokenItems)) {
    for (const item of spokenItems) {
      if (!item || typeof item !== "object") continue;
      const candidate = item as { targetTimestamp?: unknown; audio?: unknown };
      if (
        typeof candidate.targetTimestamp !== "number" ||
        !Number.isFinite(candidate.targetTimestamp) ||
        !Array.isArray(candidate.audio)
      )
        continue;
      const audio = boundedAudio(
        candidate.audio.filter(
          (src): src is string => typeof src === "string" && src.length > 0 && src.length <= 4096,
        ),
      );
      if (audio.length) durableAudio.set(candidate.targetTimestamp, audio);
    }
  }
  for (let i = 0; i < chatMsgs.length; i++) {
    const message = chatMsgs[i];
    if (message.role !== "assistant" || message.audio?.length || message.timestamp <= 0) continue;
    const audio = durableAudio.get(message.timestamp);
    if (audio) chatMsgs[i] = { ...message, audio };
  }
  return { messages: chatMsgs, imageGenerationFailed };
}

/**
 * The socket, as the adapter needs to see it.
 *
 * Narrow on purpose: an adapter that could reach the WebSocket object would
 * grow socket lifecycle logic, and the whole value of this step is that the
 * lifecycle stays exactly where it already works.
 */
export interface GatewayLink {
  /** One RPC. Rejects when the socket is not open. */
  request(method: string, params: unknown): Promise<unknown>;
  /** The gateway session key this chat is bound to, or `''` before the hello. */
  sessionKey(): string;
  /** Open the socket, running the handshake and retry ladder. */
  open(): Promise<void>;
  /** Close it and drop any pending requests. */
  close(): void;
  /** Report status changes to a listener; returns the unsubscribe. */
  onStatus(cb: (status: HarnessStatus, detail?: string) => void): () => void;
  /** The scopes the gateway GRANTED the open connection (its hello, not what the page asked for); undefined when not known. */
  grantedScopes?(): readonly string[] | undefined;
}

/** The granted scopes a hello names, if it names any. */
export function helloScopes(hello: unknown): string[] | undefined {
  const scopes = (hello as { auth?: { scopes?: unknown } | null } | null | undefined)?.auth?.scopes;
  return Array.isArray(scopes) ? scopes.filter((scope): scope is string => typeof scope === "string") : undefined;
}

/** Turn a gateway rejection into the shared error vocabulary. */
function gatewayError(err: unknown): HarnessError {
  const message = err instanceof Error ? err.message : String(err ?? "");
  if (/not connected/i.test(message)) return new HarnessError("not-connected", message, err);
  if (/timeout/i.test(message)) return new HarnessError("timeout", message, err);
  return asHarnessError(err, "upstream");
}

/**
 * The answer to a `chat.send` the gateway had already taken under this key:
 * `started` and `in_flight` are followed by the run's events, these three (the
 * core's `normalizeTerminalChatSendAckStatus`) by nothing.
 */
function turnAlreadyEnded(ack: unknown): boolean {
  const status = (ack as { status?: unknown } | null | undefined)?.status;
  return status === "ok" || status === "timeout" || status === "error";
}

/** How long a turn waits for the one before it to leave the gateway, and how often it asks. */
const CLOSING_TURN_MAX_MS = 15_000;
const CLOSING_TURN_POLL_MS = 250;

/** A turn the gateway has not answered for yet; `sent` once it was handed over, `left` resolves then or when it is given up. */
interface UnsentTurn { sessionKey: string; turnId: string; until: number; stopped: boolean; sent: boolean; left: Promise<void>; leave: () => void; halt?: () => void }

/** The refusal a multi-agent gateway gives a call that names no agent. */
const AGENT_SELECTION_REQUIRED = "AGENT_SELECTION_REQUIRED";

/**
 * Did the gateway refuse because it cannot tell WHICH agent was meant?
 *
 * That answer does not change on a retry: the same request names the same
 * (missing) agent every time, so a caller must stop asking rather than loop.
 * Walks `cause` because `gatewayError` wraps the frame rejection, and reads
 * `details.code` as well as `code` since the core may nest it.
 */
export function isAgentSelectionRequired(err: unknown): boolean {
  let current: unknown = err;
  for (let depth = 0; depth < 4 && current && typeof current === "object"; depth += 1) {
    const e = current as { code?: unknown; message?: unknown; details?: unknown; cause?: unknown };
    if (e.code === AGENT_SELECTION_REQUIRED) return true;
    const details = e.details as { code?: unknown } | null | undefined;
    if (details && typeof details === "object" && details.code === AGENT_SELECTION_REQUIRED) return true;
    if (typeof e.message === "string" && e.message.includes(AGENT_SELECTION_REQUIRED)) return true;
    current = e.cause;
  }
  return false;
}

/**
 * The agent a fully qualified session key names (`agent:<agentId>:<rest>`),
 * or `undefined` for any other shape. Never guessed: a key that does not say
 * which agent it belongs to yields nothing, so no caller picks one for it.
 */
export function agentIdFromSessionKey(key: string): string | undefined {
  const parts = key.split(":");
  if (parts.length < 3 || parts[0] !== "agent" || !parts[1]) return undefined;
  return parts[1].toLowerCase();
}

/**
 * How a staged file is named in the turn. A picture on a box whose chat model
 * cannot see (TASK-2261: the vision check found Flash blind) also says how to
 * look at it: OpenClaw hands a text-only model the PATH, and a model that saw
 * pictures directly earlier in the conversation was measured answering from
 * that history instead of calling `view_image` — a description of a picture
 * nobody looked at.
 */
export function attachmentLine(attachment: { path: string; type: string }, picturesViaTool: boolean): string {
  if (picturesViaTool && typeof attachment.type === "string" && attachment.type.startsWith("image/")) {
    return `[Attached image: ${attachment.path} — you cannot see this picture directly; look at it with the view_image tool before you say anything about it]`;
  }
  // An office document is a ZIP no model reads: the staging route took its
  // text out beside it (src/lib/office-documents.ts), and the agent is pointed
  // there. The hint rides the line after ` — `, the shape the transcript's
  // reader (chat-media.ts `splitUserAttachments`) strips, so the bubble still
  // shows the file's name and nothing else.
  if (isOfficeDocumentName(attachment.path)) {
    const what = isSpreadsheetName(attachment.path) ? "its sheets as CSV" : "its text";
    return `[Attached file: ${attachment.path} — ClawBox saved ${what} in ${officeTextPath(attachment.path)}; read that file to answer from the document]`;
  }
  return `[Attached file: ${attachment.path}]`;
}

/**
 * What a page has read of its conversation. Held by its connection rather than
 * by the adapter: the chat makes a new adapter whenever what the box can do
 * changes (right after the page opens, and with every provider linked), and the
 * older pages on screen must not go with the old one.
 */
interface GatewayHistory {
  /**
   * The last raw rows read for a session, and the gateway cursor
   * that continues them.
   *
   * RAW, not projected: the six shipped fixes in `projectGatewayHistory` are
   * the reason a merge must not re-derive anything, so a delta is appended to
   * rows and the lot is projected again — one transcript, one rule set. Keyed
   * by session, because a tab switch is a different transcript and a cursor
   * pointing into the old one would graft two conversations together.
   *
   * The older pages the person scrolled back for are in `rows` too (`paged`),
   * so what a turn's end reads is added to them rather than put in their place.
   */
  delta: (LoadedRows & { sessionKey: string; cursor: string | null; paged?: boolean }) | null;

  /**
   * Which cleaned transcript `delta` belongs to.
   *
   * A read is a round trip, and the owner can clear or delete the session while
   * one is in flight (a reset is two requests of its own; the spoken-history
   * half is a third). Without this, the read finishes AFTER the reset and puts
   * the forgotten rows back as the base, and the next delta appends the new
   * conversation onto a transcript the owner believes is gone.
   */
  generation: number;

  /**
   * The order reads started in, and the one whose base is current.
   *
   * Two reads can overlap — the panel after a push, the catch-up on open — and
   * the slower one may carry the older cursor. Only a read newer than the last
   * committed one replaces the base; a stale arrival returns its own rows to
   * its caller and leaves the cache alone.
   */
  readSeq: number;
  committedSeq: number;
}

const historyByLink = new WeakMap<GatewayLink, GatewayHistory>();

export class OpenClawGatewayAdapter implements HarnessAdapter {
  readonly id = "openclaw" as const;

  constructor(
    readonly capabilities: HarnessCapabilities,
    private readonly link: GatewayLink,
    /** Injected so tests and jsdom both get the fetch they expect. Typed as
     *  the call this uses rather than as `typeof fetch`, whose runtime-specific
     *  extras (Bun adds `preconnect`) a test double has no business providing. */
    private readonly fetchImpl: FetchLike = (input, init) => fetch(input, init),
  ) {
    this.history = historyByLink.get(link) ?? { delta: null, generation: 0, readSeq: 0, committedSeq: 0 };
    historyByLink.set(link, this.history);
  }

  private readonly history: GatewayHistory;

  connect(): Promise<void> {
    return this.link.open();
  }

  disconnect(): void {
    this.link.close();
  }

  onStatus(cb: (status: HarnessStatus, detail?: string) => void): () => void {
    return this.link.onStatus(cb);
  }

  /** Turns the gateway has not taken yet, in order: they wait for the box to hear which desktop they are sent from, and for the turn before them. */
  private readonly unsent = new Set<UnsentTurn>();
  private stopUnsent(sessionKey: string, turnId?: string): void {
    for (const turn of this.unsent) {
      if (turn.sessionKey !== sessionKey || (turnId && turn.turnId !== turnId)) continue;
      turn.stopped = true;
      turn.halt?.();
    }
  }

  /**
   * The last turns the gateway took from this page, per session, newest last.
   * More than one: a turn that joined a working run is gone from
   * `activeRunIds` before that run is.
   */
  private readonly lastTurns = new Map<string, string[]>();

  /**
   * Hold a turn until the one before it has left the gateway.
   *
   * The gateway says a turn's `final` before it lets go of the session (six
   * seconds before, on a gateway that had just started). A message that arrives
   * in between is queued, and the pinned core (2026.12.22,
   * `bindQueuedPersonalCronEditor`) runs a queued message with less than its
   * sender has: it may edit automations, never plan or create one, and the
   * assistant tells the owner that the session's tool policy does not allow it.
   *
   * Only a connection the gateway granted `operator.admin` waits. Any other, or
   * one whose scopes are not known, is sent to at once and gets no more there
   * than it did. Nothing about the request changes.
   *
   * CLOSING_TURN_MAX_MS is all a turn waits, also for a gateway slow to say:
   * then it goes as before, after those said before it. A Stop ends the wait at
   * once, and the turn never goes.
   */
  private async previousTurnGone(turn: UnsentTurn, signal?: AbortSignal): Promise<void> {
    const admin = () => this.link.grantedScopes?.()?.includes("operator.admin") === true;
    if (!admin()) return;
    const halted = new Promise<void>((resolve) => {
      turn.halt = resolve;
      signal?.addEventListener("abort", () => resolve(), { once: true });
    });
    const pause = (ms: number) => Promise.race([halted, new Promise<void>((resolve) => { setTimeout(resolve, ms); })]);
    while (!turn.stopped && !signal?.aborted) {
      // Reconnected without it meanwhile: the wait is over.
      const over = !admin() || Date.now() >= turn.until;
      // Two questions of a call can wait at once: they go out in order.
      const line = [...this.unsent].filter((other) => other.sessionKey === turn.sessionKey && (other.sent || !other.stopped));
      const ahead = line.slice(0, line.indexOf(turn));
      if (over) {
        if (ahead.every((other) => other.sent)) return;
        await Promise.race([halted, Promise.all(ahead.map((other) => other.left))]);
        continue;
      }
      if (ahead.length === 0) {
        const previous = this.lastTurns.get(turn.sessionKey);
        if (!previous || previous.at(-1) === turn.turnId) return;
        const gone = this.requestHistory(turn.sessionKey, 1, null).then(({ sessionInfo }) => {
          const active = (sessionInfo as { activeRunIds?: unknown } | null | undefined)?.activeRunIds;
          return !Array.isArray(active) || !previous.some((id) => active.includes(id));
          // A session that is just closing may answer "retry": that is not a no.
        }, (err) => !isSessionPreparationRefusal(err));
        if (await Promise.race([gone, pause(turn.until - Date.now())])) return;
        if (Date.now() >= turn.until) continue;
      }
      await pause(Math.min(CLOSING_TURN_POLL_MS, turn.until - Date.now()));
    }
  }

  /**
   * The gateway ACKNOWLEDGES a turn and answers it on the event stream, so
   * this resolves with no text. `acknowledgedOnly` says so out loud rather
   * than leaving a caller to infer it from an empty string, which is exactly
   * the kind of inference that later renders "(no response)" over a reply that
   * was on its way.
   */
  async sendTurn(req: TurnRequest, _onEvent?: (event: TurnEvent) => void): Promise<TurnResult> {
    void _onEvent;
    let messageText = req.text;
    if (req.attachments.length > 0) {
      const filePaths = req.attachments.map((a) => attachmentLine(a, this.capabilities.picturesViaTool === true)).join("\n");
      messageText = [filePaths, req.text].filter(Boolean).join("\n");
    }
    // The transport contract says a turn rejects `HarnessError('aborted')` when
    // `req.signal` fires, and this adapter used to be the one that did not
    // honour it. Nothing passes a signal here today, so the gap was invisible —
    // which is exactly how it would have stayed until the first caller that
    // does, and then a Stop would have looked like a hung send.
    if (req.signal?.aborted) throw new HarnessError("aborted", "Stopped.");
    const sessionKey = req.sessionKey ?? this.link.sessionKey();
    let leave = () => {};
    const left = new Promise<void>((resolve) => { leave = resolve; });
    const turn: UnsentTurn = { sessionKey, turnId: req.idempotencyKey, until: Date.now() + CLOSING_TURN_MAX_MS, stopped: false, sent: false, left, leave };
    this.unsent.add(turn);
    let ack: unknown;
    try {
      await saySpokenHere(sessionKey);
      await this.previousTurnGone(turn, req.signal);
      if (turn.stopped || req.signal?.aborted) throw new HarnessError("aborted", "Stopped.");
      turn.sent = true;
      turn.leave();
      ack = await this.link.request("chat.send", {
        sessionKey,
        message: messageText || "(file attached)",
        deliver: false,
        idempotencyKey: req.idempotencyKey,
        ...(req.ownRun ? { queueMode: "followup" } : {}),
        ...(req.callerSpeaks ? { workContext: { page: "voice call", detail: spokenTurnFacts(req.rangAbout, req.sharesScreen) } } : {}),
      });
      this.lastTurns.set(sessionKey, [...(this.lastTurns.get(sessionKey) ?? []), req.idempotencyKey].slice(-8));
    } catch (err) {
      throw err instanceof HarnessError ? err : gatewayError(err);
    } finally {
      this.unsent.delete(turn);
      turn.leave();
    }
    // A Stop that landed while the ack was in flight still ends the run here:
    // the turn is on the gateway, and `abortTurn` is what calls it back.
    if (req.signal?.aborted) throw new HarnessError("aborted", "Stopped.");
    return { text: "", acknowledgedOnly: true, ...(turnAlreadyEnded(ack) ? { settled: true } : {}) };
  }

  /**
   * Best-effort, as it has always been: a Stop that cannot be delivered leaves
   * the run to finish on its own, and a red banner about the Stop button would
   * tell the customer nothing they can act on.
   */
  async abortTurn(turn?: { sessionKey: string; turnId: string }): Promise<void> {
    this.stopUnsent(turn?.sessionKey ?? this.link.sessionKey(), turn?.turnId);
    if (turn) {
      await this.link.request("chat.abort", { sessionKey: turn.sessionKey, runId: turn.turnId });
      return;
    }
    try {
      await this.link.request("chat.abort", { sessionKey: this.link.sessionKey() });
    } catch {
      // Nothing to abort, or the socket went away first.
    }
  }

  /**
   * Throws on failure, deliberately. The caller keeps the transcript on screen
   * and says why — blanking the view on a failed reset is the worst outcome:
   * the agent still holds the thread but the user believes it is gone.
   */
  async resetSession(): Promise<void> {
    this.stopUnsent(this.link.sessionKey());
    try {
      await this.link.request("sessions.reset", {
        key: this.link.sessionKey(),
        reason: "new",
      });
    } catch (err) {
      throw gatewayError(err);
    }
    // The rows behind this cursor are the conversation that was just forgotten.
    // Kept, they would be the base a delta appends to, and the next read would
    // put the cleared transcript back on screen.
    this.history.delta = null;
    // A read that started before this reset must not put those rows back.
    this.history.generation += 1;
    this.history.committedSeq = this.history.readSeq;
  }

  /**
   * The session row's own numbers (`sessions.describe`): the last prompt as
   * measured and the core's pre-prompt estimate, whichever is larger. The
   * limit is left to the caller, who knows the local window; the row's
   * `contextTokens` is the budget of whatever model the session is on NOW, and
   * right after a switch that can still be the cloud model's.
   */
  async conversationSize(sessionKey: string): Promise<ConversationSize | null> {
    if (!sessionKey) return null;
    try {
      const res = await this.link.request("sessions.describe", { key: sessionKey }) as { session?: unknown } | null;
      const tokens = openclawSessionTokens(res?.session ?? null);
      return tokens === null ? null : { tokens };
    } catch {
      return null;
    }
  }

  /**
   * `sessions.compact` without `maxLines`: the gateway summarizes the session
   * with its configured compaction model — the cloud model while the primary is
   * on the box (src/lib/local-compaction-model.ts). A refusal, an answer that
   * says nothing was compacted, or one whose `result` counts show the history
   * no smaller rejects: the caller offers a new chat instead. An answer
   * without both counts is taken at its word.
   */
  async compactConversation(sessionKey: string): Promise<{ tokensBefore?: number; tokensAfter?: number }> {
    let res: { ok?: unknown; compacted?: unknown; result?: { tokensBefore?: unknown; tokensAfter?: unknown } } | null;
    try {
      res = await this.link.request("sessions.compact", { key: sessionKey }) as typeof res;
    } catch (err) {
      throw gatewayError(err);
    }
    if (!res || res.ok === false || res.compacted === false) {
      throw new HarnessError("upstream", "The conversation was not shortened.");
    }
    // A history read cached before the summary would graft the old rows back.
    if (sessionKey === this.link.sessionKey()) {
      this.history.delta = null;
      this.history.generation += 1;
      this.history.committedSeq = this.history.readSeq;
    }
    const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
    const tokensBefore = num(res.result?.tokensBefore);
    const tokensAfter = num(res.result?.tokensAfter);
    // A summary that left the conversation no smaller is not a shortening
    // (the Hermes twin, /setup-api/hermes/compress, answers 409 for the same).
    if (tokensBefore !== undefined && tokensAfter !== undefined && tokensAfter >= tokensBefore) {
      throw new HarnessError("upstream", "The conversation was not shortened.");
    }
    return { tokensBefore, tokensAfter };
  }

  /**
   * `agent:<agentId>:clawbox-<id>`, fully qualified on purpose: the gateway
   * files a bare key under whichever agent is the default at the time, so this
   * is the only form that names the same session for ever. Lowercase letters
   * and digits only — the gateway lowercases keys and treats colons as
   * structure (`cron:`, `dashboard:` and friends are reserved shapes).
   */
  newSessionKey(mainSessionKey: string): string {
    const tabId = uuid().replace(/-/g, "").slice(0, 12).toLowerCase();
    // A ClawBox user other than the owner chats under their own keys
    // (src/lib/chat-scope.ts): a tab beside THEIR main is theirs too, or the
    // gateway relay would refuse it as someone else's conversation.
    const userTab = userTabKeyFor(mainSessionKey, tabId);
    if (userTab) return userTab;
    const parts = mainSessionKey.split(":");
    // Lowercased like the suffix, and for the same reason: the gateway
    // lowercases the key it files the session under, so a main key that ever
    // arrived with an uppercase agent id would leave the popup persisting a
    // tab key that no longer names the session behind it.
    const agentId = (parts[0] === "agent" && parts[1] ? parts[1] : "main").toLowerCase();
    return `agent:${agentId}:clawbox-${tabId}`;
  }

  ownsSessionKey(key: string): boolean {
    return key.startsWith("agent:");
  }

  /**
   * The gateway deletes the session behind the tab — one kept would only
   * clutter it. A session still holding a run refuses deletion, so the run is
   * aborted first and the delete gets one paced retry. Asked every time, whatever
   * this page thinks: the run may be another window's, a call's among them, and
   * the gateway answers an abort with nothing to stop just as well.
   */
  async deleteSession(key: string): Promise<void> {
    this.stopUnsent(key);
    // The transcript behind this key is going away; a cursor pointing into it
    // would graft a deleted conversation onto whatever takes its place.
    if (this.history.delta?.sessionKey === key) this.history.delta = null;
    // Same reason as the reset: a read in flight for this key belongs to a
    // transcript that is about to be deleted.
    if (key === this.link.sessionKey()) {
      this.history.generation += 1;
      this.history.committedSeq = this.history.readSeq;
    }
    await this.link.request("chat.abort", { sessionKey: key }).catch(() => { /* best effort */ });
    try {
      await this.link.request("sessions.delete", { key, deleteTranscript: true });
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 2000));
      await this.link.request("sessions.delete", { key, deleteTranscript: true }).catch(() => { /* best effort */ });
    }
  }

  async loadHistory(options?: HistoryOptions): Promise<HistoryPage> {
    const sessionKey = this.link.sessionKey();
    const limit = options?.limit ?? HISTORY_LIMIT;
    const generation = this.history.generation;
    const loaded = () => (this.history.delta?.sessionKey === sessionKey ? this.history.delta : null);
    if (!loaded()?.paged && (loaded()?.rows.length ?? 0) > MAX_LIVE_ROWS) this.history.delta = null;
    const from = options?.older ? loaded() : null;
    const older = !!from?.older;
    const readSeq = older ? 0 : ++this.history.readSeq;
    let read: LoadedRows & { cursor?: string | null; activeRun?: boolean };
    let spokenPayload: unknown;
    try {
      // Both halves at once: the transcript's rows and the durable spoken-reply
      // supplement are independent, and the supplement is a local route.
      [read, spokenPayload] = await Promise.all([
        older ? this.readNextOlderRows(sessionKey, from!) : this.readHistoryRows(sessionKey, limit),
        this.fetchImpl("/setup-api/chat/spoken-history", {
          cache: "no-store",
          // `.catch` covers a REJECTED request; it does nothing for one that
          // never settles, and this sits inside a `Promise.all` the transcript
          // load awaits. On an embedded box a stalled local request would hang
          // the history read with no error and no recovery.
          signal: AbortSignal.timeout(SPOKEN_HISTORY_TIMEOUT_MS),
        })
          .then(async (response) => (response.ok ? response.json() : { items: [] }))
          .catch(() => ({ items: [] })),
      ]);
    } catch (err) {
      throw gatewayError(err);
    }
    // The owner cleared or deleted the session while this read was out: these
    // rows are the conversation that was just forgotten, so they are neither
    // cached nor handed back to be painted.
    if (generation !== this.history.generation) {
      return projectGatewayHistory([], { items: [] }, { imageWaitFrom: options?.imageWaitFrom });
    }
    // Joined to what is loaded NOW: a turn can end while an older page is being
    // read, and an older page can land while a turn's end is.
    const current = loaded();
    let shown: LoadedRows = read;
    if (older) {
      if (current) {
        shown = withLoadedRows(read, current);
        this.history.delta = { ...current, ...shown, paged: true };
      }
    } else {
      if (current) shown = withLoadedRows(current, read);
      // The cursor is armed only when the gateway says it can continue from
      // here. A box that answered a page WITHOUT one gets the same page next
      // time, exactly as before. Only the newest read may arm it: a slower older
      // read that landed after a newer one would otherwise set the base back a
      // step.
      if (readSeq > this.history.committedSeq) {
        this.history.committedSeq = readSeq;
        this.history.delta = { sessionKey, ...shown, cursor: read.cursor ?? null, paged: current?.paged };
      }
    }
    const page = projectGatewayHistory(shown.rows, spokenPayload, { imageWaitFrom: options?.imageWaitFrom, failureWords: options?.failureWords });
    return { ...page, hasOlder: shown.older !== null, ...(read.activeRun === undefined ? {} : { activeRun: read.activeRun }) };
  }

  /**
   * The raw rows of the transcript, and the cursor that continues them.
   *
   * A delta read when the gateway gave us a cursor to spend, a full page
   * otherwise — and a full page again the moment the delta path says it cannot
   * be trusted (`kind: "reset"`, or a delta we have no base for). A full page is
   * read on from until it shows enough of the conversation, and until it meets
   * the rows already loaded, so that none of them is lost between the two.
   */
  private async readHistoryRows(
    sessionKey: string,
    limit: number,
  ): Promise<LoadedRows & { cursor: string | null; activeRun?: boolean }> {
    const base = this.history.delta?.sessionKey === sessionKey ? this.history.delta : null;
    let result = await this.requestHistory(sessionKey, limit, base?.cursor ?? null);
    // "I cannot describe what changed" — the session was cleared, the gateway
    // restarted, the cursor aged out — or a delta with nothing to merge it
    // into. Both are a page, not a failure.
    if (result.kind === "reset" || (result.kind === "delta" && !base)) {
      result = await this.requestHistory(sessionKey, limit, null);
    }
    const said = (result.sessionInfo as { hasActiveRun?: unknown } | null | undefined)?.hasActiveRun;
    const activeRun = typeof said === "boolean" ? said : undefined;
    const cursor = asCursor(result.deltaCursor);
    if (result.kind === "delta" && base) {
      return { rows: [...base.rows, ...drawnRows(result.messages)], older: base.older, cursor, activeRun };
    }
    const page = { rows: drawnRows(result.messages), older: asCursor(result.olderCursor) };
    const known = new Set(base?.rows.map(rowKey));
    const meetsLoaded = (rows: unknown[]) => known.size === 0 || rows.some((row) => known.has(rowKey(row)));
    const read = await this.readOlderRows(sessionKey, page, (rows) => {
      if (!meetsLoaded(rows)) return false;
      const { messages } = projectGatewayHistory(rows, null);
      return messages.length >= ENOUGH_MESSAGES && messages.filter((m) => m.role === "user").length >= ENOUGH_QUESTIONS;
    }).catch((err) => {
      // The newest page alone is still worth showing, but not in place of more.
      if (!meetsLoaded(page.rows)) throw err;
      return page;
    });
    return { ...read, cursor, activeRun };
  }

  /** The next older page, and the ones before it while all they hold is commands. */
  private async readNextOlderRows(sessionKey: string, from: LoadedRows): Promise<LoadedRows> {
    const shown = projectGatewayHistory(from.rows, null).messages.length;
    return this.readOlderRows(sessionKey, from, (rows) => projectGatewayHistory(rows, null).messages.length > shown);
  }

  /**
   * `from` with the pages before it put above, until `done` says there is
   * enough, the conversation starts, or the bound is reached.
   *
   * The gateway's `olderCursor` names the oldest row of its page, so rows that
   * arrive meanwhile move nothing and no row comes twice; the page that reaches
   * the start carries none.
   */
  private async readOlderRows(sessionKey: string, from: LoadedRows, done: (rows: unknown[]) => boolean): Promise<LoadedRows> {
    let { rows, older } = from;
    for (let pages = 0; older && pages < MAX_OLDER_PAGES && !done(rows); pages += 1) {
      const result = (await this.link.request("chat.history", { sessionKey, limit: OLDER_PAGE_ROWS, cursor: older })) as Record<string, unknown>;
      // The transcript was rewritten under the cursor. An empty page, and NOT
      // the start: forget the place, so the next read takes a new page.
      if (result.windowReset === true) {
        if (this.history.delta?.sessionKey === sessionKey) this.history.delta = null;
        throw new HarnessError("upstream", "The conversation changed while an older page was read.");
      }
      rows = [...drawnRows(result.messages), ...rows];
      older = asCursor(result.olderCursor);
    }
    return { rows, older };
  }

  /**
   * One `chat.history` RPC, with the delta cursor when there is one to spend.
   *
   * A core that predates the parameter REJECTS it rather than ignoring it: the
   * RPC validates what it is given. One retry without the cursor, which answers
   * with a page — and a page re-arms the base from its own result, so from then
   * on this adapter reads pages, which is what it did before the cursor existed.
   * Without that retry an old gateway would answer the chat's very first
   * history read with an error, and the transcript would never load at all.
   *
   * The cached base is deliberately NOT dropped here: if the retry fails too the
   * read failed for its own reasons (the socket went away, the box restarted),
   * and the rows are still a sound base for the next attempt. Clearing them on a
   * transient error would make the next read a full page for no reason.
   */
  private async requestHistory(
    sessionKey: string,
    limit: number,
    cursor: string | null,
  ): Promise<Record<string, unknown>> {
    const params: Record<string, unknown> = { sessionKey, limit };
    if (cursor) params.cursor = cursor;
    try {
      return (await this.link.request("chat.history", params)) as Record<string, unknown>;
    } catch (err) {
      if (!cursor) throw err;
      return (await this.link.request("chat.history", { sessionKey, limit })) as Record<string, unknown>;
    }
  }

  /**
   * The gateway's own command catalogue — `commands.list`, the RPC the core
   * has published since 2026.7 and the one its Control UI palette reads.
   * Nothing here is a list of commands written in this repo, so a box running
   * a core with a command we have never heard of still offers it, and one that
   * dropped a command stops offering it the moment it does.
   *
   * `scope: 'text'` because a ClawBox turn goes out as TEXT through
   * `chat.send`, and the core's scopes distinguish that from the platform-native
   * commands a channel like Discord registers — which, typed into this
   * composer, would do nothing. `includeArgs` is what makes a row able to say
   * `/model <model>` instead of `/model`.
   *
   * Deliberately NOT bound to a session key: passing this surface's key would
   * make the answer depend on a session that may not exist yet on a box whose
   * first turn has not been sent. It IS bound to the agent that key names
   * (`agentId`, optional on `commands.list`): a gateway with several agents
   * and explicit ownership refuses an unnamed call with
   * AGENT_SELECTION_REQUIRED. The id comes only from this chat's own session
   * key, so the catalogue is the agent the turns go to; a key that names no
   * agent sends none and leaves the choice to the gateway.
   */
  async listCommands(): Promise<readonly SlashCommand[]> {
    const agentId = agentIdFromSessionKey(this.link.sessionKey());
    try {
      const result = await this.link.request("commands.list", {
        scope: "text",
        includeArgs: true,
        ...(agentId ? { agentId } : {}),
      });
      return commandsFromOpenClawList(result);
    } catch (err) {
      throw gatewayError(err);
    }
  }

  async patchSessionDefaults(patch: { thinkingLevel?: string | null; model?: string | null }): Promise<void> {
    try {
      await this.link.request("sessions.patch", {
        key: this.link.sessionKey(),
        thinkingLevel: patch.thinkingLevel,
        ...(patch.model !== undefined ? { model: patch.model } : {}),
      });
    } catch (err) {
      throw gatewayError(err);
    }
  }

  /**
   * Never called, and correct to refuse.
   *
   * On this edition a picture is asked for by SENDING A TURN: the customer says
   * what they want, the agent reaches for its own image tool, and the answer
   * comes back with a `MEDIA:` line the ordinary reply path already renders. So
   * `capabilities.imageGenerationTrigger` is `'agent'` here and nothing in the
   * composer offers a second way to ask.
   *
   * `unsupported` and not a silent no-op, per this interface's own rule: a
   * caller that reached this line ignored the trigger, and that is a bug worth
   * failing a test over rather than a button that quietly does nothing.
   *
   * Note this does NOT contradict `canGenerateImages: true` next door. That
   * flag says a picture can be made on this box; the trigger says who makes it,
   * and only `'composer'` names this method. The pair exists precisely so this
   * body can throw without the capability table telling a lie.
   */
  async generateImage(): Promise<{ media: readonly string[] }> {
    throw new HarnessError(
      "unsupported",
      "On this box, just ask for the picture in the chat and the assistant will draw it.",
    );
  }
}
