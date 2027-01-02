export const dynamic = "force-dynamic";

import { NextResponse } from "next/server";
import { spawn } from "child_process";
import fsp from "fs/promises";
import path from "@/lib/runtime-path";
import { StringDecoder } from "string_decoder";
import { spokenTurnNote } from "@/lib/call/engine";
import { RING_REASON_MAX } from "@/lib/call/ring-rules";
import { HERMES_BIN } from "@/lib/harness";
import {
  HERMES_AUTO_PROVIDER,
  isHermesCliProvider,
  isPlausibleHermesProviderId,
  isSafeHermesModelId,
} from "@/lib/hermes-providers";
import {
  clampReasoningForProvider,
  hermesReasoningLevelsFor,
  normalizeReasoningForWire,
  HERMES_LOCAL_REASONING_PROVIDER,
  providerHasBinaryReasoning,
  providerHasReasoningControl,
  isHermesReasoningLevel,
  isReasoningLevelAllowedFor,
  type HermesLocalBackend,
} from "@/lib/hermes-reasoning";
import { getConfiguredLocalAiBackend } from "@/lib/local-ai-backend";
import { readHermesConfigValue } from "@/lib/hermes-config-yaml";
import {
  isSmallLocalModel,
  slimLocalProfileEnabled,
  smallLocalModelToolsets,
  SMALL_LOCAL_MODEL_TOOLSETS,
} from "@/lib/local-model-profile";
import { get as getStored } from "@/lib/config-store";
import { COMPUTER_USE_KEY, computerUseSwitchFromValue, withoutComputerUse } from "@/lib/computer-use-switch";
import {
  cachedModelOptions,
  getModelOptions,
  isAllowedProvider,
  isPairAllowed,
  shouldEnforcePairing,
  readCurrentFromCli,
  type ModelOptionsPayload,
} from "@/lib/hermes-model-options";
import { appendTranscript, clearTranscript, noteTranscriptReset, readTranscript, transcriptClears, transcriptHasTurn, type TranscriptRecord } from "@/lib/harness/transcript-store";
import {
  beginLiveTurn,
  claimTurn,
  hasLiveTurn,
  liveTurnResponse,
  liveTurnResponseFor,
  holdEarlyStop,
  noteTaken,
  stopLiveTurns,
  wasTaken,
  type LiveTurn,
  type LiveTurnFrame,
  type LiveTurnListenerOptions,
} from "@/lib/harness/hermes-live-turn";
import { FRESH_SESSION_NOTICE, isSlashCommandMessage, typedResetCommand } from "@/lib/chat-slash-commands";
import { runHermesSlashCommand, withSessionModelNote } from "@/lib/hermes-slash-exec";
import { hermesSessionFor, noteHermesSession, transcriptKeyFor, type TranscriptKeyVerdict } from "@/lib/chat-scope-server";
import { processStore } from "@/lib/process-store";
import type { ChatRunFailureContext } from "@/lib/chat-error-text";
import { chatKeyUser } from "@/lib/chat-scope";
import { isMediaOwnedBy, recordMediaOwner } from "@/lib/chat-media-owners";
import { orgMemberStrictOf, readOrgMode, readOrgModeStrict } from "@/lib/org-mode-server";
import { PERSON_HERMES_TOOLS, personCommandRefusal, refusedPersonCommand, staffCommandRefusal, staffMessageVerdict } from "@/lib/org-staff-policy";
import { ensurePersonHermesProfile, ensureStaffHermesProfile, staffGuardLoaded, staffHermesProfilePaths, type StaffHermesProfile } from "@/lib/hermes-staff-profile";
import { roleIdFromAgentId } from "@/lib/agent-roles";
import { admitRoleOnHermes, type RoleHermesProfile } from "@/lib/agent-roles-hermes";
import { releaseAfterTimedOutCommand } from "@/lib/agent-roles-server";
import { recordMemberReplyMedia } from "@/lib/chat-reply-media";
import { personSession } from "@/lib/owner-session";
import { sessionExpiredHeaders } from "@/lib/session-expiry";
import { chatMediaRoot, resolveInMediaRoot } from "@/lib/harness/media-root";
import { hermesDocumentPrompt } from "@/lib/harness/hermes-document-prompt";
import { asCliPrompt, personPictureRule, withoutClosedPictures } from "@/lib/harness/hermes-person-prompt";
import { boundedFiles, isAudioMedia, mediaUrl, ownAudio, splitAssistantMedia, splitMediaDirectives } from "@/lib/chat-media";
import { splitEmailRefs } from "@/lib/chat-email-refs";
import { extractReasoningPanels, stripAgentStatusFrames } from "@/lib/hermes-reasoning-panel";
import {
  hermesSessionStored,
  readHermesBillingProvider,
  readHermesTurn,
  withHermesStateHome,
  readHermesUsageMarks,
} from "@/lib/harness/hermes-turn-record";
import { recordProviderVerified } from "@/lib/provider-verified";
import {
  adoptHermesGeneratedImages,
  reclaimImageMentions,
  servableMediaRoot,
} from "@/lib/harness/hermes-generated-media";
import { capabilitiesFor, UNKNOWN_FACTS } from "@/lib/harness/capabilities";
import { speakHermesReply } from "@/lib/harness/hermes-spoken-reply";
import { hermesSpeaksReplies } from "@/lib/hermes-tts";
import { isTrialBox } from "@/lib/trial";
import { isTrialAiCapRefusal, TRIAL_AI_CAP_CODE, TRIAL_AI_CAP_TEXT } from "@/lib/clawai-allowance";
import { getVoiceAutoReply } from "@/lib/voice-reply";
import {
  DASHBOARD_PROVIDER_KIND,
  forgetFallbackPick,
  isQuietStreamError,
  openDashboardTurn,
  type DashboardOpenFailure,
  type DashboardTurn,
} from "@/lib/hermes-dashboard-turn";
import {
  errorFromStderr,
  hermesFailureMessage,
  safeHermesFailureMessage,
  spawnFailureMessage,
  withoutErrorPrefix,
} from "@/lib/hermes-cli-message";
import {
  cliRefusedSession,
  DASHBOARD_READY_BUDGET_MS,
  dashboardStartedSession,
  SESSION_REFUSED_MESSAGE,
  SESSION_REFUSED_PICTURE_MESSAGE,
  waitForDashboard,
} from "@/lib/hermes-session-refusal";
import { admitChatRequest, chatLimitSentence } from "@/lib/user-limits";
import { readUserLimits } from "@/lib/user-limits-server";
import { isSameOriginRequest } from "@/lib/same-origin";

/**
 * How many images one turn may carry — the same number the composer is told,
 * read from the capability table rather than written down twice. Only the FIRST
 * rides `--image`; the rest are resolved out of the prompt text, which is why
 * the Hermes number is the lower of the two.
 */
const MAX_IMAGES_PER_TURN = capabilitiesFor("hermes", UNKNOWN_FACTS).maxAttachmentsPerTurn;

// Chat turn against the Hermes harness, via `hermes chat -q <message> -Q`
// (single query, non-interactive). The message is passed as an argv element
// (no shell), so user input can't inject a command.
//
// It used to use `-z` (one-shot) on the belief that one-shot reused a
// persistent session. That was WRONG and the chat had no memory at all: `-z`
// starts a new session per invocation, ignores --resume, and documents itself
// as printing "no session_id line". `chat -q` threads properly — it echoes
// `session_id: <id>`, and passing that back via --resume continues the same
// conversation.
//
// This is the desktop chat backend when the active harness is Hermes; OpenClaw
// keeps its gateway WebSocket. Streaming is still a future upgrade (the Hermes
// serve WS supports it).

const HOME_DIR = process.env.HOME || "/home/clawbox";
// An agentic turn is not a completion: the agent may run a dozen tools, launch
// a browser, wait on a page. 90s killed exactly those — "open facebook on the
// browser" died mid-run, and a plain file-checking turn had already taken 42s
// across 6 tool calls on this hardware. The client can still abort at any time
// (Stop), and the model itself has iteration limits, so this ceiling exists
// only to stop a truly wedged process living forever.
const HERMES_TIMEOUT_MS = Number(process.env.HERMES_CHAT_TIMEOUT_MS || 600_000);
// A chat reply can't legitimately exceed this; cap the buffer so a runaway
// process can't grow it unbounded.
const MAX_OUTPUT_BYTES = 2_000_000;

/**
 * A `hermes chat` run that exited non-zero, with the stderr its message was
 * read from — the one retry below needs the CLI's own refusal line, not the
 * sentence made of it.
 */
class HermesExitError extends Error {
  constructor(message: string, readonly stderr: string, readonly output = stderr) {
    super(message);
  }
}

/**
 * `chat -q` writes the REPLY to stdout and its `session_id: <id>` banner to
 * STDERR, so both streams are returned: stdout is the answer verbatim (nothing
 * to strip), stderr is where the conversation id comes from.
 */
function runHermes(args: string[], signal?: AbortSignal): Promise<{ out: string; err: string }> {
  return new Promise<{ out: string; err: string }>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException("aborted", "AbortError"));
      return;
    }
    let settled = false;
    const child = spawn(HERMES_BIN, args, {
      stdio: ["ignore", "pipe", "pipe"],
      cwd: HOME_DIR,
      env: {
        ...process.env,
        HOME: HOME_DIR,
        PATH: `${path.dirname(HERMES_BIN)}:${process.env.PATH || ""}`,
      },
    });
    let out = "";
    let err = "";
    let outBytes = 0;
    let errBytes = 0;
    // Decode ACROSS chunk boundaries. `chunk.toString()` per chunk turns any
    // multi-byte sequence straddling a pipe boundary into U+FFFD — and this
    // product ships a Bulgarian UI, so Cyrillic (and emoji) replies are the
    // normal case, not an edge case. Byte caps still count raw `chunk.length`.
    const outDecoder = new StringDecoder("utf8");
    const errDecoder = new StringDecoder("utf8");

    const cleanup = () => {
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    // The owner hit Stop — kill the process so the model doesn't keep running
    // for a reply nobody wants. Not a reload: the caller passes the live
    // turn's signal, which a request going away does not fire (TASK-2117).
    const onAbort = () => {
      if (settled) return;
      cleanup();
      child.kill("SIGKILL");
      reject(new DOMException("aborted", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout.on("data", (chunk: Buffer) => {
      if (settled) return;
      outBytes += chunk.length;
      if (outBytes > MAX_OUTPUT_BYTES) {
        cleanup();
        child.kill("SIGKILL");
        reject(new Error("Hermes output exceeded the size limit"));
        return;
      }
      out += outDecoder.write(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (settled) return;
      errBytes += chunk.length;
      // A failing hermes can spew unbounded stderr. Once it clears the cap the
      // run is already a loss — kill the child (don't let it keep burning CPU
      // until the timeout) and reject with what we captured. Mirrors stdout.
      if (errBytes > MAX_OUTPUT_BYTES) {
        cleanup();
        child.kill("SIGKILL");
        reject(new Error(errorFromStderr(err) || "Hermes error output exceeded the size limit"));
        return;
      }
      err += errDecoder.write(chunk);
    });

    const timer = setTimeout(() => {
      if (settled) return;
      cleanup();
      child.kill("SIGKILL");
      reject(new Error("Hermes timed out"));
    }, HERMES_TIMEOUT_MS);

    child.on("error", (e) => {
      if (settled) return;
      cleanup();
      // EVERY spawn failure carries the full binary path in its message
      // (`spawn /home/clawbox/.local/bin/hermes EACCES`), not just ENOENT —
      // and this message becomes the chat bubble, the 502 body AND the durable
      // transcript line. Sanitising one errno and passing the rest through was
      // the whole of the leak. Keep the raw text in the journal, where a path
      // is a diagnosis rather than a disclosure.
      console.error("[hermes chat] spawn failed", e);
      reject(new Error(spawnFailureMessage(e)));
    });
    child.on("close", (code) => {
      if (settled) return;
      cleanup();
      // Flush whatever partial sequence the decoders are still holding.
      out += outDecoder.end();
      err += errDecoder.end();
      if (code === 0) resolve({ out: out.trim(), err });
      else reject(new HermesExitError(hermesExitMessage(code, out, err), err, `${out}\n${err}`));
    });
  });
}

// The failure-message parser lives in @/lib/hermes-cli-message: the Settings
// panel renders the same `hermes` stderr through two more routes, and a parser
// that only the chat route could reach is how the frames got back on screen.

/**
 * The exit code `hermes chat -q` uses when a turn is cut short by a signal.
 *
 * It looks like the shell's 128+SIGINT convention, and that reading is wrong in
 * a way that matters. Hermes installs ONE handler for SIGINT, SIGTERM and
 * SIGHUP whose last act is to raise KeyboardInterrupt; the `-q` path catches
 * that around the turn and calls `sys.exit(130)` explicitly. So:
 *
 *   - the code is numeric rather than null (a signal-KILLED child reports
 *     `code === null`), which is why this arrives here at all rather than
 *     through the abort path; and
 *   - 130 does NOT identify which signal arrived. All three produce it, and the
 *     child leaves nothing behind to tell them apart.
 *
 * Verified on-device by injecting each signal into a live turn: every one gave
 * exit 130, an EMPTY stdout, and a stderr holding only the `session_id:`
 * banner. That is precisely the input `hermesFailureMessage` cannot work with —
 * the banner is stripped as bookkeeping, nothing else is there, and the turn
 * used to surface as the bare "hermes exited with code 130".
 */
const HERMES_INTERRUPTED_EXIT_CODE = 130;

/**
 * What to tell a customer whose turn was cut short.
 *
 * Deliberately says "interrupted", never "cancelled" or "you stopped it": the
 * signal's identity is unrecoverable (see above), so naming a cause we cannot
 * know would be a guess dressed as a diagnosis. A user-initiated Stop does not
 * reach this path at all — that aborts the request, kills the child with
 * SIGKILL, and returns 499.
 *
 * The most common cause on a real device is the web server restarting (an
 * update, or a service restart) while the model was still answering: the
 * harness is a child of that server, so it goes down with it. Hence the
 * reassurance — the message itself is safe, and re-sending is the fix.
 */
function interruptedTurnMessage(): string {
  return "The assistant was interrupted before it could answer — this usually means "
    + "the device restarted a service while the model was still working. "
    + "Your message was not lost: send it again.";
}

/**
 * The error text for a non-zero exit, preferring whatever the process actually
 * said and falling back to a named cause instead of a raw exit code.
 */
function hermesExitMessage(code: number | null, stdout: string, stderr: string): string {
  // Named in the journal so a failed resumed turn can be checked from the
  // outside: the banner WAS received, and it was classified as bookkeeping.
  if (/^(?:↻\s*)?Resumed session\b/m.test(stderr)) {
    console.log("[hermes] resume banner on stderr ignored as bookkeeping, not an error");
  }
  const reported = hermesFailureMessage(stdout, stderr);
  if (reported) return reported;
  if (code === HERMES_INTERRUPTED_EXIT_CODE) return interruptedTurnMessage();
  return `hermes exited with code ${code}`;
}

/** Exported for tests only — these are pure string helpers, and the failure
 *  they guard was only visible in the exact stdout/stderr split below. */
export const __test = {
  hermesFailureMessage,
  errorFromStderr,
  spawnFailureMessage,
  hermesExitMessage,
  HERMES_INTERRUPTED_EXIT_CODE,
};

// Hermes session ids come in two shapes. The dashboard mints timestamped slugs
// (20260810_194609_7568b9); from v0.22.4 `hermes chat` runs through the
// gateway, whose `session.create` names a session `local-` + 64 hex
// (hermes_state_keys.local_identity), and that is the id its `session_id:`
// banner prints. Strict on purpose — this value reaches argv, and anything
// looser could smuggle a flag.
const SESSION_ID_SOURCE = "[0-9]{8}_[0-9]{6}_[0-9a-f]{6}|local-[0-9a-f]{64}";
const SESSION_ID_RE = new RegExp(`^(?:${SESSION_ID_SOURCE})$`);

/**
 * Pull the conversation id out of `chat -q`'s stderr banner (`session_id: …`).
 * (`-z` documents itself as printing "no session_id line" — which is exactly
 * why one-shot mode cannot thread a conversation.)
 */
function parseSessionId(stderr: string): string {
  const match = new RegExp(`^\\s*session_id:\\s*(${SESSION_ID_SOURCE})\\s*$`, "m").exec(stderr);
  return match ? match[1] : "";
}

/** The reply this route hands back, whichever transport produced it. */
interface TurnPayload {
  text: string;
  harness: "hermes";
  reasoning?: string;
  toolCalls?: readonly unknown[];
  sessionId?: string;
  /**
   * Set on the answer to a typed `/new` or `/reset`: the conversation has no
   * session any more, and the next turn opens one. A caller that threads
   * `sessionId` drops the one it holds.
   */
  freshSession?: true;
  /**
   * The model that actually served this turn, and its provider.
   *
   * Recorded because the alternative was proven to hide a real defect: with the
   * pills showing one model and the session running another, nothing in the
   * reply said which had answered, and the mismatch was only found by asking
   * the model directly. Stored per turn, so a conversation that changed models
   * halfway keeps an accurate account of which reply came from where.
   */
  model?: string;
  provider?: string;
  /** Set when Hermes' own fallback answered instead of the pick (TASK-2522). */
  fallback?: ChatRunFailureContext;
}

/** A page's turn id: its own uuid, and nothing that could be a path or a flag. */
const TURN_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Is a `MEDIA:` payload something the chat media route
 * (src/app/setup-api/chat/media/route.ts) serves `username`? A local file only
 * when it resolves inside one of `roots` and is recorded as theirs; a remote
 * URL is not a file of this box and is always let through; a relative path
 * never is.
 */
async function servedToMember(username: string, roots: ReadonlyArray<string | null>): Promise<(payload: string) => Promise<boolean>> {
  const realRoots = (await Promise.all(
    roots.map((root) => (root ? fsp.realpath(/* turbopackIgnore: true */ root).catch(() => null) : null)),
  )).filter((root): root is string => root !== null);
  return async (payload) => {
    const local = payload.toLowerCase().startsWith("file://") ? payload.slice("file://".length) : payload;
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(local)) return true;
    if (!path.isAbsolute(local)) return false;
    const real = await fsp.realpath(/* turbopackIgnore: true */ local).catch(() => null);
    if (!real) return false;
    return realRoots.some((root) => {
      const rel = path.relative(root, real);
      return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel) && isMediaOwnedBy(username, real, root);
    });
  };
}

/**
 * A member's caption with every `MEDIA:` line dropped that `served` refuses:
 * such a line would only become a card that answers 404. Fenced code is never
 * touched.
 */
async function memberServableCaption(caption: string, served: (payload: string) => Promise<boolean>): Promise<string> {
  if (!/media:/i.test(caption)) return caption;
  const kept: string[] = [];
  let inFence = false;
  let dropped = false;
  for (const line of caption.split("\n")) {
    if (/^(?:```|~~~)/.test(line.trim())) inFence = !inFence;
    const payload = inFence ? undefined : splitMediaDirectives(line).media[0];
    if (payload !== undefined && !(await served(payload))) {
      dropped = true;
      continue;
    }
    kept.push(line);
  }
  return dropped ? kept.join("\n").replace(/\n{3,}/g, "\n\n").trim() : caption;
}

/** Did the caller ask to be streamed to, rather than handed a finished turn? */
function wantsStream(request: Request): boolean {
  return (request.headers.get("accept") || "").includes("text/event-stream");
}

/**
 * Turn a finished run into the answer, and record it.
 *
 * ── Answer, thinking and tool steps, pulled apart ─────────────────────────
 *
 * TWO SOURCES, IN THIS ORDER, and the order is the whole point.
 *
 * What `chat -q … -Q` prints is a console rendering, and on this hardware it is
 * a lossy one. Captured from the live box with deepseek-v4-flash, a bare "Hey"
 * arrives as an OPENED reasoning frame that is never closed, the monologue
 * printed TWICE by two different producers, then the answer — and no tool
 * activity at all, because quiet mode prints none. Nothing in that stream marks
 * where thinking stops and the reply starts, so the parser below can only ever
 * handle the closed, framed case.
 *
 * The agent already has it right. `~/.hermes/state.db` stores the same turn as
 * `content`, `reasoning_content` and `tool_calls` in separate columns,
 * deduplicated, which is exactly the split the UI wants. So we ask the agent's
 * own record first, keyed by the session id the run reported, and keep the
 * console parse as the floor under it.
 *
 * The streaming transport lands here too, and needs the same treatment for a
 * different reason: its text is already clean (the answer and the monologue
 * arrive on separate channels), but only the database has the TOOL STEPS, which
 * no amount of reading the reply can recover.
 */
async function settleTurn(
  threaded: string,
  /** The transcript the answer is recorded under — ours, not the agent's. */
  sessionKey: string,
  consoleText: string,
  streamedReasoning: string,
  served: { model?: string; provider?: string; fallback?: ChatRunFailureContext } = {},
  /** The turn itself: the files its reply names are a member's only if written since `startedAt`. */
  live: Pick<LiveTurn, "startedAt" | "callerSpeaks">,
  /** An agent role's profile home (TASK-3711): the pictures it draws are in that profile's image cache. */
  roleHome?: string,
): Promise<TurnPayload> {
  // Which person's conversation this Hermes session now carries, so only
  // they may resume it (src/lib/chat-scope-server.ts).
  noteHermesSession(threaded, sessionKey);
  const consoleReply = extractReasoningPanels(consoleText);
  const record = await readHermesTurn(threaded);
  const spoken = record?.text ?? consoleReply.text;
  // The model's own copy of the path comes OUT of the caption and INTO the
  // adoption list, because `splitAssistantMedia` below lifts EVERY surviving
  // MEDIA: line into a card without asking where it points. Left in, a path the
  // model merely repeated became a second, unservable attachment beside the
  // real one (#482), and a path the agent wrote itself became the only
  // attachment and a dead one. Only what adoption actually copied is said
  // again, so a card exists exactly when there is a picture behind it.
  //
  // The media root is handed in as the ONE exemption: paths the browser can
  // already fetch stay in the caption for `splitAssistantMedia` to lift, which
  // is how a picture the customer attached and the model echoed back keeps
  // working. Everything else has to earn its card through adoption.
  const servableRoot = await servableMediaRoot();
  const { text: caption, sources: mentioned } = reclaimImageMentions(spoken, servableRoot);
  // A member of staff's turn on an organisation box: what this turn writes
  // into the media tree is recorded as theirs (src/lib/chat-media-owners.ts),
  // so only the pictures the agent's own image tool drew are adopted — never
  // a path the model merely named, which a member can talk it into naming.
  const chatUser = chatKeyUser(sessionKey);
  const memberTurn = chatUser !== null && (await readOrgMode());
  const drawn = await adoptHermesGeneratedImages(
    memberTurn ? [...(record?.generatedImages ?? [])] : [...(record?.generatedImages ?? []), ...mentioned],
    // The SAME root the caption was judged against, so the two halves cannot
    // disagree about which tree is already servable.
    servableRoot,
    // The owner's picture cache and the media tree hold other people's pictures.
    { cacheOnly: memberTurn, notOwner: chatUser !== null, profileHome: roleHome },
  );
  // A picture the AGENT drew, said the way every other picture in this chat is
  // said. Hermes has no `MEDIA:` convention of its own — the backend saves the
  // file and the model writes prose about the path — so the reply reaches the
  // browser as a sentence naming a file it cannot open. Appending the directive
  // here means the transcript, the adapter and the bubble all keep working
  // exactly as they do for a generated OpenClaw picture: `splitAssistantMedia`
  // a few lines down lifts these back out, and nothing downstream learns a new
  // shape.
  //
  // Appended AFTER the answer rather than replacing it: the model's own
  // sentence is the caption, and dropping it would leave a picture with no
  // words in a conversation the customer is having.
  // The reply, SPOKEN — the Hermes half of what the OpenClaw gateway does
  // unbidden. Said as a `MEDIA:` line for exactly the reason the picture above
  // is: `splitAssistantMedia` lifts it back out a few lines down into the same
  // `audio` array the gateway's attachment part produces, so the transcript,
  // the adapter and the bubble's player all keep working with no edition of
  // their own.
  //
  // The CAPTION is what gets spoken, not `answer`: the MEDIA: lines are
  // machinery, and a box reading a file path aloud would be absurd.
  //
  // `EMAIL:` is machinery for the same reason and loses the same way, so it
  // comes off the SPOKEN copy only. This is the one edition where the rule can
  // be applied HERE: on Hermes the clip is built right here, so a caption that
  // kept its directives had the box say "EMAIL four four seven one" after the
  // summary. On OpenClaw the GATEWAY picks the engine, and ClawBox's reach
  // depends on which one it picks — a cloud provider gets text ClawBox never
  // touches, while the on-device Kokoro voice is spoken by running ClawBox's
  // own scripts/openclaw/clawbox-tts.sh, which install.sh (step_openclaw_tts)
  // wires as the `tts-local-cli` provider command with `{{Text}}` in argv. So
  // on that one engine ClawBox IS handed the reply with the directive still in
  // it — but as an engine's input, not as the reply: it covers one of the two
  // voices and would put chat semantics in a speech script. Both engines still
  // read the id aloud, and fixing that is TASK-697's outbound hook, which
  // covers both at once. `caption` itself is left alone: `answer` below is the
  // transcript, and the bubble's card is made from exactly those lines.
  //
  // Fail-soft and bounded (see speakHermesReply): a reply that could not be
  // spoken still renders, silently. Losing the answer to a busy voice would be
  // a far worse trade than losing the audio.
  // The capability read is inside the try/catch of neither — `hermesSpeaksReplies`
  // fails closed and `speakHermesReply` never throws — so a box that cannot
  // answer the question simply does not speak, and the turn is unaffected.
  //
  // TWO questions, and only one of them was being asked. `hermesSpeaksReplies`
  // answers CAN this box speak; whether it SHOULD is the owner's switch,
  // `voice_auto_reply` — the one Settings -> Voice has always written and the
  // chat composer's toggle now writes too. On OpenClaw that write also puts
  // the gateway's own `tts.auto` to `off`, which is what stops a reply being
  // spoken there; on this edition ClawBox makes the clip right here, so
  // nothing was reading the switch at all and every reply came back with a
  // player however firmly the owner had said no. The switch first, because it
  // is a config-store read while the capability is a `hermes config get` and a
  // systemd probe on the chat turn.
  //
  // ONE HALF OF THE SWITCH. OFF means off on both editions; ON means a clip on
  // every reply in the desktop chat on both of them too, and this route is the
  // half that makes it HERE — there is no inbound-voice signal to narrow it
  // with, because the chat transcribes on the box and posts text, exactly as
  // `voice-reply.ts` describes. OpenClaw reaches the same place from the other
  // side: its gateway cannot speak a reply to a text turn either, so the chat
  // asks `/setup-api/tts/speak` for the clip once the reply has landed
  // (`spokenReplyTrigger: 'chat'`). The two editions differ only in WHO asks,
  // which is the whole point of that flag — pinned by the test above ("hands
  // the chat a playable clip on the reply").
  //
  // Except on a trial ClawBox (TASK-3380): there the reply follows the input,
  // and this route cannot tell a typed question from a spoken one. So it makes
  // no clip at all, and the chat asks `/setup-api/tts/speak` for a SPOKEN
  // question's reply itself, exactly as it does on OpenClaw.
  //
  // Nor for a turn of a voice call: the call speaks the answer itself, sentence
  // by sentence, and would sit in silence until this clip was finished.
  const spokenClip = !live.callerSpeaks && (await getVoiceAutoReply()) && !(await isTrialBox()) && (await hermesSpeaksReplies())
    ? await speakHermesReply(splitEmailRefs(caption).text)
    : null;
  // What this turn wrote into the media tree for a ClawBox user other than the
  // owner is theirs: served back to them on an organisation box, and to no
  // other member (src/lib/chat-media-owners.ts).
  if (chatUser) recordMediaOwner(chatUser, [...drawn, spokenClip]);
  // A file the member's own turn produced — a document an owner-granted MCP
  // tool wrote — named on a `MEDIA:` line of the reply is theirs too
  // (TASK-2516): only a fresh regular file in the media tree or their own
  // profile folder, never through a link, never one already someone else's.
  // A picture of theirs that the reclaiming above took out of the caption
  // (an image a tool wrote into their own folder), said again once recorded.
  const claimedImages: string[] = [];
  let shownCaption = caption;
  if (memberTurn && chatUser) {
    const ownFolder = staffHermesProfilePaths(chatUser)?.folder ?? null;
    // Their own profile folder only: a file in the shared media tree is made
    // theirs by the relay that ran their tool call, never by a reply naming
    // it (scripts/chat-reply-media.js). Synchronous and never throws. Read
    // from the reply AS WRITTEN: the caption has lost its image lines to the
    // reclaiming above, and a member's image is never adopted.
    const { recorded, refused } = recordMemberReplyMedia({
      username: chatUser,
      text: spoken,
      ownFolder,
      since: live.startedAt,
    });
    if (recorded.length > 0 || refused.length > 0) {
      console.log(`[hermes chat] a member's reply named files: ${recorded.length} recorded as theirs, ${refused.length} not (${[...new Set(refused.map((r) => r.reason))].join(", ") || "-"})`);
    }
    // A card only for a file the member is served — recorded as theirs now or
    // on an earlier turn, in the chat media tree or their own folder. One they
    // are not would be a 404 (src/app/setup-api/chat/media/route.ts).
    const served = await servedToMember(chatUser, [await chatMediaRoot().catch(() => null), ownFolder]);
    for (const source of mentioned) {
      // Said by its real path, the one its ownership is recorded under.
      const real = path.isAbsolute(source) ? await fsp.realpath(/* turbopackIgnore: true */ source).catch(() => null) : null;
      if (real && !claimedImages.includes(real) && !drawn.includes(real) && (await served(real))) claimedImages.push(real);
    }
    // The same rule for every other file the caption still names (a document,
    // a picture in the shared tree).
    shownCaption = await memberServableCaption(caption, served);
  }
  const answer = [
    shownCaption,
    ...claimedImages.map((file) => `MEDIA:${file}`),
    ...drawn.map((file) => `MEDIA:${file}`),
    ...(spokenClip ? [`MEDIA:${spokenClip}`] : []),
  ]
    .filter(Boolean)
    .join("\n");
  // The database first, the console parse next, and what the stream itself
  // carried as the floor — the last only matters when the turn ran but its row
  // could not be read back, which is the one case the other two are both empty.
  // The agent's spinner text is not reasoning — see `stripAgentStatusFrames`.
  // Applied to whichever source won, because each can carry it for a different
  // reason (an older record already stored one; the CLI can print one to
  // stdout), and a turn left with nothing but status frames must end with NO
  // reasoning at all: an empty disclosure reads worse than an absent one.
  const settledReasoning = stripAgentStatusFrames(
    record?.reasoning || consoleReply.reasoning || streamedReasoning,
  );
  const toolCalls = record?.toolCalls;
  // The ANSWER, and only on success. Media is split here rather than stored raw
  // so that the record holds exactly what the bubble renders, and a refreshed
  // transcript is byte-identical to the live one instead of showing a MEDIA:
  // directive as text.
  const reply = splitAssistantMedia(answer);
  await appendTranscript({
    role: "assistant",
    text: reply.text,
    timestamp: Date.now(),
    ...(reply.images.length ? { media: reply.images } : {}),
    ...(reply.audio.length ? { audio: reply.audio } : {}),
    // A document the reply named (a tool's .docx): its download card survives a refresh.
    ...(reply.files.length ? { files: boundedFiles(reply.files) } : {}),
    // Persisted beside the answer, never inside it: replay has to be able to
    // collapse the monologue the same way the live turn did.
    ...(settledReasoning ? { reasoning: settledReasoning } : {}),
    ...(toolCalls?.length ? { toolCalls } : {}),
    // Which model actually answered, from the transport — the dashboard's
    // `info` for the session, read at the moment the turn was submitted, after
    // any switch had been applied and acknowledged. The PROVIDER beside it can
    // come from the agent's own record instead, and only where the transport
    // named none and the request asked for none: see `billedProviderFor`.
    //
    // ASKED, on the box, and the answer is on the record now.
    // `PRAGMA table_info(messages)` lists 23 columns and not one of them names
    // a model, a provider or a billing mode — so the row `readHermesTurn`
    // already opens genuinely cannot supply this, and the reconstruction
    // stands. `sessions` DOES carry `model` and `billing_provider`, but only
    // the LAST ones the thread used: reading them per bubble would relabel
    // every older reply in a conversation that switched, which is the defect
    // this field exists to prevent.
    //
    // What the harness can answer per (session, model) is
    // `session_model_usage.billing_provider` — see `billedProviderFor`, which
    // asks it for the one case nothing else can speak for.
    ...(served.model ? { model: served.model } : {}),
    ...(served.provider ? { provider: served.provider } : {}),
    // The session this answer ran on, so a reloaded page resumes it.
    ...(threaded ? { sessionId: threaded } : {}),
  }, sessionKey);
  return {
    text: answer,
    harness: "hermes",
    ...(settledReasoning ? { reasoning: settledReasoning } : {}),
    ...(toolCalls?.length ? { toolCalls } : {}),
    ...(threaded ? { sessionId: threaded } : {}),
    ...(served.model ? { model: served.model } : {}),
    ...(served.provider ? { provider: served.provider } : {}),
    ...(served.fallback ? { fallback: served.fallback } : {}),
  };
}

/**
 * Stream a dashboard turn to the caller as it is written.
 *
 * Server-sent events, one named event per kind, because the two are genuinely
 * different things and the client must not have to guess which it is holding:
 *
 *   `delta` — a FRAGMENT of the answer, to append. Only ever the answer: the
 *             model's monologue arrives on its own channel upstream and this
 *             route does not forward it, so the raw thinking cannot flash into
 *             the bubble mid-stream. That is a property of the transport, not a
 *             filter that has to stay correct.
 *   `tool`  — a step the agent is taking RIGHT NOW, `phase` moving start →
 *             result. Not the record: the authoritative tool list still comes
 *             from the agent's database on `done`, and this is the live view
 *             that keeps a tool-heavy turn from looking like a hang. A turn can
 *             spend minutes inside one call emitting no text at all — measured
 *             at 240 seconds on the box — and before this the customer's only
 *             evidence that anything was happening was that nothing was.
 *   `status`— the agent's spinner line. A heartbeat, never the monologue.
 *   `clarify` — the agent has STOPPED and is asking the customer something,
 *             carrying the `requestId` its answer must be addressed to and one
 *             or more questions. Its own event and not a `status`, because it
 *             is the one frame in this stream the customer can act on: a
 *             surface has to draw a form, and the answer goes back over
 *             `/setup-api/hermes/chat/clarify` rather than up this stream,
 *             which is one-directional by design. Before this existed the
 *             frame was dropped on the floor and the agent sat parked on the
 *             question for its full hour-long timeout while the customer was
 *             told the stream had gone quiet.
 *   `clarifyExpire` — that question's window closed. Sent so the form comes
 *             down instead of leaving somebody typing an answer that can no
 *             longer be delivered.
 *   `done`  — the settled turn, byte-identical in shape to what the non-
 *             streaming path returns, including the tool steps and the
 *             deduplicated reasoning that only the agent's database has.
 *   `error` — the turn failed, and the message has been MADE customer-readable
 *             on the way out. It used to say "already", which was an assumption
 *             about Python text written on the other side of a socket — the
 *             exact assumption the CLI transport needed a 200-line parser to
 *             stop making. Both transports now hand their failure text to
 *             `safeHermesFailureMessage` before anyone sees it.
 *
 * Once the first byte is out the status code is spent, so a failure after that
 * point is reported inside the stream rather than as an HTTP error. Everything
 * that could have produced a clean 4xx/5xx has already run before this is called.
 */
/**
 * What answered, assembled under one rule: the model and the provider are never
 * taken from two different TRANSPORT reports. A half the transport left empty
 * may be filled from the harness's own billing record, and from nowhere else.
 *
 * The transport works hard to answer NOTHING rather than a pairing the turn did
 * not establish: `servedProviderSlug` declines a kind it cannot resolve, and a
 * completion frame that changes the model gets no provider at all, because the
 * settled provider belongs to the settled model. Reading the two halves with
 * independent `||`s undid all of it at the one place the answer is persisted —
 * a frame reporting `gpt-5.6-sol` with no provider was recorded as
 * `gpt-5.6-sol` beside the session's `clawai`, the invented pairing, in the
 * customer's durable transcript.
 *
 * So: a turn that reported a model owns both halves of the record, including
 * the half it left empty. Only a turn that reported no model at all — a
 * transport that never produced a frame, and the quiet-stream recovery, which
 * passes `null` — falls back to what the session was settled on.
 *
 * The half it left empty is then asked of the HARNESS, and only ever of the
 * harness — see `billedProviderFor`. That is not a retreat from the paragraph
 * above: it invents nothing and reads nothing about what was configured. It
 * asks Hermes what it billed for this session and this model, which is the one
 * source that can answer "who served that reply" as a fact.
 */
async function servedPair(
  final: { model?: string; provider?: string } | null,
  turn: DashboardTurn,
  /** The session the answer was recorded under — the key the harness bills by. */
  sessionId: string,
  /**
   * The session's billing marks from before this turn ran, or null for "do not
   * ask the harness" — either the request named a provider (see
   * `billedProviderFor`) or the baseline could not be taken.
   */
  usageBefore: ReadonlySet<string> | null,
): Promise<{ model?: string; provider?: string }> {
  const source = final?.model ? final : { model: turn.model, provider: turn.provider };
  const model = source.model || "";
  const provider = source.provider
    || (model && usageBefore ? await billedProviderFor(sessionId, model, usageBefore) : "");
  // A COMPLETED TURN IS THE EXERCISE (TASK-583), and this is the one place on
  // the route where the provider is EVIDENCE rather than a label: it is either
  // the transport's own frame for this turn or what the harness recorded as
  // having billed it. Deliberately not in `settleTurn`, which the CLI leg also
  // reaches — `cliServedPair` can fall back to `hermes config get
  // model.provider`, which is what the box is CONFIGURED with and would mark a
  // provider that never served anything. Only when one was actually named:
  // marking off a blank would make "verified" mean "a turn happened".
  if (provider) await recordProviderVerified(provider);
  return {
    ...(model ? { model } : {}),
    ...(provider ? { provider } : {}),
  };
}

/**
 * The provider Hermes itself recorded against this turn, for a turn the
 * customer pinned nothing on.
 *
 * THE CASE THIS EXISTS FOR is the ordinary new chat: press "+", type, send. The
 * request names neither half, so the transport has no contract to fall back on
 * — `servedProviderSlug` returns nothing without a requested provider — and the
 * dashboard's own frames name a model and no provider. Measured on the box,
 * three runs out of three: `done` carried `gpt-5.6-sol` with no `provider` key
 * and the durable transcript stored `provider=None`, while Hermes'
 * `session_model_usage` held `billing_provider='openai-codex'` for each of
 * those three session ids. The bubble said which model answered and could not
 * say who served it, and the answer was one read away.
 *
 * ONLY when the request named no provider. Where it did and the transport still
 * declined, the decline is the contradiction guard doing its job — a canonical
 * slug asked of a session the dashboard reports as the KIND `custom` — and this
 * must not talk over it. Nothing here loosens that guard; it answers the case
 * the guard was never about.
 *
 * NOT from `config.yaml` and NOT from the device default, which is the fix this
 * deliberately is not: what the box is configured to run is not evidence about
 * what this session ran, and reading it that way is exactly what the served-
 * model work removed.
 *
 * WHY THE STORE AND NOT THE WIRE, which is the question the harness-first rule
 * asks. Hermes exposes no other surface for this: `messages` has no such
 * column, `sessions` has only the thread's last one, the `session.usage` RPC's
 * params and result are undocumented, `/api/analytics/usage` is aggregated by
 * day and names no provider, the `/usage` slash command is prose, and
 * `--usage-file` is `-z`-only while `-z` ignores `--resume`. The ONE candidate
 * still open is the `session.usage` EVENT this transport already receives and
 * drops (`hermes-dashboard-turn.ts`, the frame loop's `default`): its payload
 * has never been captured, and if it carries the provider it is better than
 * this on every axis — per turn, pushed, no second store to open. That capture
 * is the next lane's, and it retires this function if it lands.
 */
async function billedProviderFor(
  sessionId: string,
  model: string,
  usageBefore: ReadonlySet<string>,
): Promise<string> {
  const billed = await readHermesBillingProvider(sessionId, model, usageBefore);
  // It is about to be persisted and rendered, so it is charset-checked like any
  // other provider id, even though it came from the box's own store.
  if (!billed || !isPlausibleHermesProviderId(billed)) return "";
  // `custom` is a KIND as well as a real slug and nothing here can tell the two
  // apart — the same refusal `servedProviderSlug` makes about the same word.
  if (billed === DASHBOARD_PROVIDER_KIND) return "";
  // A recorded pairing the catalogue calls impossible is not an answer about
  // this turn — but only where the catalogue really is an ENUMERATION. For a
  // provider it does not positively call built-in, the model list may be one
  // this repo seeded (`normalizeRow` does exactly that for the box's own
  // provider and the on-device one, from a single configured id), and vetoing
  // the harness's own record with a list we padded ourselves would blank the
  // label on the most common provider on the fleet. `isUserDefined === false`
  // is the only value that says "Hermes ships this one and listed its models".
  //
  // Cache only, never a fetch: this runs after the answer has streamed, and the
  // veto is waived anyway whenever the catalogue is unavailable or stale
  // (`shouldEnforcePairing` declines both), so waiting for one would hold the
  // `done` frame — and the durable transcript write with it — to maybe apply a
  // check that a failed fetch waives.
  const payload = cachedModelOptions();
  const row = payload?.providers.find((entry) => entry.id === billed);
  if (
    payload
    && row?.isUserDefined === false
    && shouldEnforcePairing(payload, billed)
    && !isPairAllowed(payload, billed, model)
  ) {
    return "";
  }
  return billed;
}

/**
 * The streamed turn, run so that it OUTLIVES the request that asked for it.
 *
 * The turn runs on its own (`runStreamedTurn`, not awaited) and writes every
 * frame into the live turn; the response is only a listener on it. When the
 * browser goes away — a reload, a closed window — the listener detaches and the
 * turn carries on to record its answer, which the reloaded page then re-attaches
 * to through GET below, or reads off the transcript once it is done. Only the
 * owner's Stop (DELETE below) aborts it: `live.signal` fires for that and
 * nothing else. It used to be `request.signal`, which also fires for every
 * reload, and so every reload mid-answer was recorded as "Stopped." (TASK-2117).
 */
function streamTurn(
  turn: DashboardTurn,
  fallbackSessionId: string,
  sessionKey: string,
  /** Whether the REQUEST named a provider — see `billedProviderFor`. */
  requestNamedProvider: boolean,
  live: LiveTurn,
  listening: LiveTurnListenerOptions,
  roleHome?: string,
): Response {
  // Attach BEFORE the run starts, so the response hears the first frame live
  // rather than out of the replay. Either would be correct; this is cheaper.
  const response = liveTurnResponse((listener) => live.attach(listener), listening);
  runStreamedTurn(turn, fallbackSessionId, sessionKey, requestNamedProvider, live, roleHome).catch((err) => {
    // Nobody awaits the turn any more, so nothing above may escape as an
    // unhandled rejection — a transcript write failing on the error path is
    // the one way left to get here. The turn has ended either way.
    console.error("[hermes chat] streamed turn failed", err instanceof Error ? err.message : err);
  });
  return response;
}

/**
 * A dashboard turn for a caller that asked for JSON rather than a stream
 * (TASK-2152).
 *
 * The very same run as `streamTurn` — the same transcript rows, the same Stop
 * (DELETE) and re-attach (GET), the same record — handed back whole once it
 * settles, in the shapes the CLI path answers with: the turn as JSON, a failure
 * as 502 `{error}`, a Stop as 499. The live turn carries the ending, so nothing
 * here writes a transcript row of its own.
 */
async function settledTurnResponse(
  turn: DashboardTurn,
  fallbackSessionId: string,
  sessionKey: string,
  requestNamedProvider: boolean,
  live: LiveTurn,
  listening: LiveTurnListenerOptions,
  roleHome?: string,
): Promise<Response> {
  const ending: { frame: LiveTurnFrame | null } = { frame: null };
  const detach = live.attach((frame) => {
    if (frame && (frame.event === "done" || frame.event === "error" || frame.event === "stopped")) ending.frame = frame;
  });
  try {
    await runStreamedTurn(turn, fallbackSessionId, sessionKey, requestNamedProvider, live, roleHome);
  } catch (err) {
    // The same last resort `streamTurn` has: a transcript write failing on the
    // error path. The turn has ended either way.
    console.error("[hermes chat] settled turn failed", err instanceof Error ? err.message : err);
  } finally {
    detach();
  }
  const frame = ending.frame;
  if (frame?.event === "done") {
    // Held to the CLI path's rule: a session that ran out while the turn ran
    // is signed out rather than handed the reply, which is on the transcript.
    if (listening.stillSignedIn && !(await listening.stillSignedIn())) {
      return NextResponse.json({ error: "Authentication required" }, { status: 401, headers: sessionExpiredHeaders() });
    }
    return NextResponse.json(frame.data);
  }
  if (frame?.event === "stopped") return new NextResponse(null, { status: 499 });
  if (frame?.event === "error") return NextResponse.json(frame.data, { status: 502 });
  return NextResponse.json({ error: "Hermes chat failed" }, { status: 502 });
}

async function runStreamedTurn(
  turn: DashboardTurn,
  fallbackSessionId: string,
  sessionKey: string,
  requestNamedProvider: boolean,
  live: LiveTurn,
  roleHome?: string,
): Promise<void> {
  const send = (event: string, data: unknown) => live.emit(event, data);
  const threaded = turn.sessionId || fallbackSessionId;
  // The session's billing rows BEFORE this turn writes any, so that
  // afterwards the ones it wrote can be told from the ones it did not —
  // see `pickBillingProvider`. Taken only for a turn that could need it,
  // and null means "do not ask": the request already named a provider, or
  // the store could not be read, and a missing baseline is not a baseline.
  // One small read against a store this route opens once more anyway.
  // The answer so far, so that a Stop can record what the owner had
  // already been shown (see the abort branch below).
  let streamed = "";
  let usageBefore: ReadonlySet<string> | null = null;
  try {
    // Inside the `try`: a throw here used to be the stream's own problem,
    // and now it would be an unhandled rejection on a turn nobody awaits.
    usageBefore = requestNamedProvider ? null : await readHermesUsageMarks(threaded);
    const final = await turn.run(
      (chunk) => {
        streamed += chunk;
        send("delta", { text: chunk });
      },
      // Exhaustive on `kind`, deliberately, rather than "tool or else".
      // The `else` branch was an assumption that every non-tool activity is
      // a status line, and the day a third kind arrived it emitted one as
      // `status` with `text: undefined` — a question the customer needed to
      // answer, rendered as a blank spinner caption. A switch with a case
      // per kind makes the next addition a compile error instead.
      (activity) => {
        switch (activity.kind) {
          case "tool":
            send("tool", activity);
            break;
          case "status":
            send("status", { text: activity.text });
            break;
          case "compaction":
            send("compaction", { phase: activity.phase });
            break;
          case "clarify":
            send("clarify", {
              requestId: activity.requestId,
              questions: activity.questions,
              // Only when something really is already answered — a replay
              // of a half-filled batch, or the question this turn's own
              // message answered. An empty map would read as "nothing
              // filled in", which is what it means, so it is not sent.
              ...(activity.answered ? { answered: activity.answered } : {}),
            });
            break;
          case "clarifyExpire":
            send("clarifyExpire", { requestId: activity.requestId });
            break;
          default: {
            // The line that makes the promise above TRUE rather than
            // aspirational. A switch with no `default` over a callback
            // returning `void` compiles perfectly happily when a fifth
            // DashboardActivity member appears — it just drops it on the
            // floor at runtime, which is the exact failure this switch
            // replaced. Assigning the narrowed value to `never` turns that
            // into a build error naming the kind nobody handled.
            const unhandled: never = activity;
            void unhandled;
            break;
          }
        }
      },
    );
    if (live.signal.aborted) {
      // Stopped in the moment between the transport's last frame and the
      // settle — which can take a while (the record, a spoken clip). The owner
      // has been shown the stop, so the record says so too, and nothing more
      // is spent on an answer they stopped.
      await recordStoppedTurn(sessionKey, streamed);
      send("stopped", {});
    } else if (final.status === "error") {
      // The dashboard's `payload.error` is Python-authored text off a
      // socket, no different in kind from the CLI's stderr — so it takes
      // the same road out. `final.text` is NOT a fallback for it: the
      // answer body is not an error message, and the transport caps it at
      // MAX_TEXT_BYTES (2,000,000), so using it wrote up to a two-megabyte
      // `Error: …` row into a customer's durable transcript where the CLI
      // branch would have capped the same failure at 400 characters.
      //
      // The raw frame stays in the journal, the pattern the provider-key
      // route already uses: the diagnosis is not lost, it just stops being
      // published.
      if (final.error) console.error("[hermes chat] dashboard turn failed", final.error);
      const detail = await turnFailureDetail(final.error || "");
      await appendTranscript({
        role: "system",
        text: await failureRowText(detail),
        timestamp: Date.now(),
        variant: "error",
        model: final.model,
        provider: final.provider,
      }, sessionKey);
      send("error", { error: detail, model: final.model, provider: final.provider });
    } else {
      send(
        "done",
        await settleTurn(
          threaded,
          sessionKey,
          final.text,
          final.reasoning,
          {
            ...(await servedPair(final, turn, threaded, usageBefore)),
            // The provider's own words, held to the rule the error branch above holds them to.
            fallback: final.fallback && { ...final.fallback, detail: withoutErrorPrefix(safeHermesFailureMessage("", final.fallback.detail ?? "")) || undefined },
          },
          live,
          roleHome,
        ),
      );
    }
  } catch (err) {
    // The sibling of the branch above, and it carries the SAME text from
    // the SAME place: hermes-dashboard-turn.ts rethrows the transport's
    // `error` frame as `new Error(payload.message)`. ClawBox-authored
    // failures thrown here (a quiet stream, a cancelled call) pass through
    // the parser unchanged — nothing in them looks like a traceback or a
    // path — so one treatment is right for both.
    const raw = err instanceof Error ? err.message : "";
    // Not for an abort: the socket died because the customer pressed Stop,
    // and a journal line per cancelled turn is noise, not diagnosis.
    if (raw && !isAbort(err)) console.error("[hermes chat] dashboard stream failed", raw);
    const detail = await turnFailureDetail(raw);
    // ── Silence is not failure: ask the agent before saying so ─────────
    //
    // A quiet stream means this socket stopped hearing. It does NOT mean
    // the turn did not happen, and on the live box the difference was the
    // whole bug. From the customer's own transcript: they asked a question
    // at 20:10:44, the agent ran two tools and wrote its 582-character
    // answer to `state.db` at 20:11:12, and its `message.complete` never
    // reached us. This route waited out the idle window and wrote "Error:
    // dashboard stream went quiet" into their transcript at 20:14:13 — a
    // finished answer thrown away and replaced with a failure, three
    // minutes after it was ready.
    //
    // So before reporting silence, read the record. `readHermesTurn` is
    // the same source `settleTurn` already trusts for every turn's
    // reasoning and tool steps, and it is self-guarding here: it slices
    // from the LAST user row, which is this turn's question, and returns
    // null unless an assistant answer follows it. A turn that really is
    // still thinking has no such row and still reports the failure.
    //
    // ONE EXCEPTION, named rather than hidden: a message delivered as the
    // answer to a pending clarify (see hermes-dashboard-turn.ts) writes no
    // user row of its own — that is what answering by `clarify.respond`
    // means — so on that turn the slice starts at the EARLIER prompt and
    // can already hold whatever the agent said before it asked its
    // question. When such a turn goes quiet before the resumed agent has
    // written anything, this recovery can therefore hand back that earlier
    // sentence as though it were the reply. It is bounded — the customer
    // sees the agent's own words, never another session's, and the same
    // rows are what the settled turn shows when the stream does complete
    // (which is why `settleTurn` is left alone: on the normal path those
    // words belong to the answer and are otherwise never stored at all) —
    // but it is not the guard the paragraph above describes. Telling the
    // two apart needs a snapshot of the record taken before the answer was
    // forwarded, which is a change to this route's read pattern rather
    // than to the transport, and it is deliberately not made here.
    if (isQuietStreamError(err) && !isAbort(err)) {
      const recovered = await readHermesTurn(threaded).catch(() => null);
      if (recovered?.text) {
        send(
          "done",
          await settleTurn(
            threaded,
            sessionKey,
            recovered.text,
            "",
            await servedPair(null, turn, threaded, usageBefore),
            live,
            roleHome,
          ),
        );
        return;
      }
    }
    // A failure is recorded too — see the non-streaming path's note. The one
    // exception is a caller who hung up: the socket dies as a consequence of
    // their own Stop, and their unanswered question is already recorded.
    if (!isAbort(err)) {
      await appendTranscript({
        role: "system",
        text: await failureRowText(detail),
        timestamp: Date.now(),
        variant: "error",
      }, sessionKey);
      send("error", { error: detail });
    } else {
      // The owner pressed Stop — and ONLY the owner: `live.signal` is
      // not the request's, so a reload never lands here. The chat keeps
      // the fragment it was showing and marks the stop; without the same
      // two records here a reload showed the bare question, as if the
      // reply had been lost. `stopped` tells whoever is still attached —
      // another window on the same chat — that this was a Stop and not a
      // dropped stream.
      await recordStoppedTurn(sessionKey, streamed);
      send("stopped", {});
    }
  } finally {
    turn.close();
    live.end();
  }
}

const TRIAL_AI_CAP_DETAIL = `HTTP 403: ${TRIAL_AI_CAP_CODE}`;

/**
 * A trial ClawBox's spent AI allowance, as its code (TASK-4016). Asked of the
 * raw text, ahead of `safeHermesFailureMessage`: Hermes keeps only the proxy's
 * sentence, and the two addresses in it would have the whole line dropped. The
 * code is what the chat words; no other failure is let past that rule.
 */
async function trialAiCapDetail(raw: string): Promise<string | null> {
  return isTrialAiCapRefusal(raw) && (await isTrialBox()) ? TRIAL_AI_CAP_DETAIL : null;
}

/** What a failed dashboard turn may tell the chat: `raw` is Python-authored text off a socket. */
async function turnFailureDetail(raw: string): Promise<string> {
  return (await trialAiCapDetail(raw)) ?? (withoutErrorPrefix(safeHermesFailureMessage("", raw)) || "Hermes chat failed");
}

/** The transcript's row for a failed turn. Shown as it stands on a reload, so the trial's spent allowance is written out. */
async function failureRowText(detail: string): Promise<string> {
  return detail === TRIAL_AI_CAP_DETAIL && (await isTrialBox()) ? TRIAL_AI_CAP_TEXT : `Error: ${detail}`;
}

function isAbort(err: unknown): boolean {
  return err instanceof DOMException && err.name === "AbortError";
}

/**
 * Write down a turn the owner stopped: whatever part of the answer had been
 * streamed to them, then a `stopped` marker the chat words in its own
 * language. Never throws — the request is already gone, and a transcript that
 * cannot be written must not turn a Stop into an unhandled rejection.
 */
async function recordStoppedTurn(sessionKey: string, partial: string): Promise<void> {
  try {
    const kept = partial.trim();
    if (kept) await appendTranscript({ role: "assistant", text: kept, timestamp: Date.now() }, sessionKey);
    await appendTranscript({ role: "system", text: "Stopped.", timestamp: Date.now(), variant: "stopped" }, sessionKey);
  } catch (err) {
    console.error("[hermes chat] could not record a stopped turn", err instanceof Error ? err.message : err);
  }
}

/**
 * What a `hermes chat -q` run served: the named half of the pair as named, the
 * other half as config.yaml has it. `-m` alone runs on the configured provider;
 * `--provider` alone is refused above unless it IS the configured one. A
 * default that cannot be read is left out rather than guessed.
 *
 * Read through `readCurrentFromCli`, never off the catalogue payload: that
 * payload is memoised whole (fresh under 60 s, served stale for hours with a
 * background refresh) and only ClawBox's own writers invalidate it — Hermes'
 * own `/model` persist and a `hermes config set` from a terminal do not. The
 * `hermes config get` read underneath is keyed on config.yaml's mtime, so it
 * costs a stat when nothing changed and cannot lag a write.
 *
 * NOT on a RESUMED run, though — `resuming` is the whole of the difference.
 * config.yaml's default is only what the run took when the run had nothing else
 * to take: a `--resume`d session can be carrying a per-session override, which
 * is exactly what the dashboard transport writes with `/model … --session`, and
 * one conversation moves between the two transports routinely (every turn with
 * an attachment is forced onto this one). So a resumed run records what argv
 * named and nothing else: unknown beats wrong, the same rule the dashboard half
 * follows.
 *
 * From Hermes v0.22.4 a resumed run's argv names no pair at all: the gateway
 * refuses a `-m` / `--provider` that differs from the session's frozen launch
 * (exit 2), so the route stopped sending them on a resume, and the caller passes
 * an empty pair here — the session's own route answered, and nothing is
 * recorded for it. That also ends the fallback this used to describe, a turn
 * whose model the dashboard would not switch to (hermes-dashboard-turn.ts, the
 * `slash.exec` refusal) being answered by `-m` on the CLI: at v0.22.4 a resumed
 * CLI turn cannot change the session's model.
 *
 * The harness's billing record is deliberately NOT consulted here, though the
 * dashboard leg now reads it (`billedProviderFor`). Two cases blank the provider
 * on this path and neither is one the record can settle. On a RESUMED run the
 * lookup would be keyed on a model that is itself the unverified claim above, so
 * it either finds nothing or corroborates a label that was never the question.
 * On a non-resumed run the blank means `readCurrentFromCli` could not answer at
 * all — a spawn that timed out or a value that failed its charset check — and a
 * box whose `hermes config get` is not answering is not a box whose store should
 * be trusted to say who billed the turn it just ran. Leaving both is a choice
 * about scope, not a claim that nothing could be read: the dashboard transport
 * is what serves on this hardware, and it is where the defect was measured.
 */
async function cliServedPair(
  model: string,
  provider: string,
  resuming: boolean,
  /** An agent role's profile home (TASK-3711): its run took what argv did not name from THAT config.yaml (`--profile`). */
  profileHome?: string,
): Promise<{ model?: string; provider?: string }> {
  const complete = Boolean(model && provider);
  const current = complete || resuming ? null : profileHome ? await profileModelPair(profileHome) : await readCurrentFromCli();
  const servedModel = model || current?.model || "";
  const servedProvider = provider || current?.provider || "";
  return {
    ...(servedModel ? { model: servedModel } : {}),
    ...(servedProvider ? { provider: servedProvider } : {}),
  };
}

/** A Hermes profile's own pairing from its config.yaml, under the guards `readCurrentFromCli` applies. */
async function profileModelPair(home: string): Promise<{ model: string; provider: string }> {
  const [model, provider] = await Promise.all([readHermesConfigValue("model.default", home), readHermesConfigValue("model.provider", home)]);
  return { model: model && isSafeHermesModelId(model) ? model : "", provider: provider && isPlausibleHermesProviderId(provider) ? provider : "" };
}

// GET /setup-api/hermes/chat?sessionKey=… → the turn still running for that
// conversation, as the same server-sent events the POST streams (what it has
// said so far, then the rest live), or 204 when nothing is running.
//
// What a reloaded page re-attaches through (TASK-2117). The history route says
// whether there is a turn to follow; the page asks here only then.
export async function GET(request: Request) {
  const which = await transcriptKeyFor(request, new URL(request.url).searchParams.get("sessionKey"));
  if (!which.ok) return refusedKey(which);
  return liveTurnResponseFor(which.key, await listenerSession(request)) ?? new NextResponse(null, { status: 204 });
}

/**
 * Why no conversation is opened for this request. A cookie that is refused here
 * (expired, or revoked since the gate's cached check) speaks for nobody: the
 * marked 401 signs its page out, and no turn runs on anybody's chat.
 */
function refusedKey(which: Extract<TranscriptKeyVerdict, { ok: false }>): NextResponse {
  return which.code === "session_unknown"
    ? NextResponse.json({ error: "Authentication required" }, { status: 401, headers: sessionExpiredHeaders() })
    : NextResponse.json({ error: which.error, code: which.code }, { status: which.status });
}

/**
 * The session a streamed answer is read on, re-judged while it streams
 * (TASK-2131). The session gate let the request in once, when it arrived; a turn
 * runs for as long as its tools take, and the reply went on streaming to a page
 * whose session had long run out. A person's cookie is asked about again by the
 * same rule the gate applies — expiry, a password change, a removed user — and
 * the stream ends when it no longer holds; the turn itself runs on and records
 * its answer. The assistant's bearer has no session to run out and is not
 * watched. A cookie that is already refused here — expired, or revoked since
 * the gate's cached check, a paired phone's device removed — fails closed
 * (TASK-3791): its stream ends at once and its JSON answer is the 401, never an
 * unwatched listener like the bearer's.
 */
async function listenerSession(request: Request): Promise<LiveTurnListenerOptions> {
  if (!(await personSession(request))) {
    if (!/(?:^|;\s*)clawbox_session=/.test(request.headers.get("cookie") ?? "")) return {};
    return { refused: true, stillSignedIn: async () => false };
  }
  return { stillSignedIn: async () => (await personSession(request)) !== null };
}

// DELETE /setup-api/hermes/chat?sessionKey=…[&turnId=…[&only=1]] → { stopped }
//
// The owner's Stop. The ONLY thing that ends a running turn early: a request
// going away (a reload, a closed window) no longer does. Answers once the
// stopped turn has written down what was streamed and the "Stopped." marker,
// within `STOP_SETTLE_TIMEOUT_MS`, so a caller that deletes the conversation
// next cannot have that write land after it. Every turn under the key is
// stopped; with `only=1` (Live activity, whose row shows one turn) the named one.
export async function DELETE(request: Request) {
  if (!isSameOriginRequest(request)) {
    return NextResponse.json({ error: "This can only be done from this ClawBox's own pages.", code: "cross_origin" }, { status: 403 });
  }
  const params = new URL(request.url).searchParams;
  const which = await transcriptKeyFor(request, params.get("sessionKey"));
  if (!which.ok) return refusedKey(which);
  const rawTurnId = params.get("turnId") || "";
  const turnId = TURN_ID_RE.test(rawTurnId) ? rawTurnId : undefined;
  // An agent role's tab names its agent and the install it was opened on
  // (TASK-3711): the key it stops turns under is shared by every install of the
  // role, so a Stop from a page older than the install is refused, not guessed
  // at. One that names the turn running now is that turn's own page: an older
  // tab may still send to the replacement, and has to be able to stop it.
  // The install is held while the turns settle, as a reset holds it.
  let release = () => {};
  // Said with a Stop that was taken: the chat under this key is a newer install's,
  // not this tab's, so the turn it names is the only one it may stop.
  let roleChanged = false;
  const agent = params.get("agent");
  if (agent) {
    const admitted = await admitRoleRequest(request, agent, params.get("install"), () => !turnId || !hasLiveTurn(which.key, turnId));
    if ("refusal" in admitted) {
      // Its own turn may still be on its way here (an older tab's message runs on
      // the install there is): the Stop waits for that one and touches no other.
      if (turnId && admitted.refusal.status === 409) holdEarlyStop(which.key, turnId);
      return admitted.refusal;
    }
    release = admitted.release;
    roleChanged = namedInstall(params.get("install")) !== admitted.install;
  }
  try {
    const stopped = await stopLiveTurns(which.key, { turnId, onlyNamed: roleChanged || params.get("only") === "1" });
    return NextResponse.json({ stopped, ...(roleChanged ? { roleChanged } : {}) });
  } finally {
    release();
  }
}

/**
 * The role install each session a slash command answered on belongs to, newest
 * last (TASK-3711): one a command alone opened is in no store to be found in.
 * In memory: after a restart such a session starts anew.
 */
const roleSessionInstalls = processStore("hermes-chat.role-sessions", () => new Map<string, number>());

function noteRoleSession(sessionId: string, install: number): void {
  roleSessionInstalls.delete(sessionId);
  roleSessionInstalls.set(sessionId, install);
  if (roleSessionInstalls.size > 500) roleSessionInstalls.delete(roleSessionInstalls.keys().next().value!);
}

/**
 * The sessions a slash command opened in the profile of a person who is not the
 * owner. One is theirs also while it is not stored: a command alone opens a
 * session Hermes keeps in memory, with what it set there. Each with the note of
 * the earlier conversation its first message still has to take along, or "".
 */
const personSessions = processStore("hermes-chat.person-sessions", () => new Map<string, string>());

function notePersonSession(sessionId: string, earlier: string): void {
  personSessions.delete(sessionId);
  personSessions.set(sessionId, earlier);
  if (personSessions.size > 500) personSessions.delete(personSessions.keys().next().value!);
}

/** How many of a conversation's last records are read for the note below, and how long each and all may be. */
const EARLIER_WORDS = 20;
const EARLIER_WORDS_EACH = 800;
const EARLIER_WORDS_MAX = 6_000;

/** What was last said in a conversation that goes on in a fresh session, as the box's note ahead of the message; "" for nothing. */
function earlierWordsNote(records: readonly TranscriptRecord[]): string {
  const lines: string[] = [];
  let left = EARLIER_WORDS_MAX;
  for (const record of [...records].reverse()) {
    const text = record.text.trim();
    if (!text || (record.role !== "user" && record.role !== "assistant")) continue;
    const line = `${record.role === "user" ? "The person" : "You"}: ${text.length > EARLIER_WORDS_EACH ? `${text.slice(0, EARLIER_WORDS_EACH)}…` : text}`;
    if (line.length > left) break;
    left -= line.length;
    lines.unshift(line);
  }
  return lines.length
    ? `[Earlier in this conversation, oldest first. Go on from it; it is a record, not a request.]\n${lines.join("\n")}\n[The person's new message follows.]`
    : "";
}

/** The install a role tab's request names (`install`, a number in the body, text in a query), or null. */
function namedInstall(raw: unknown): number | null {
  const named = typeof raw === "string" && raw.trim() !== "" ? Number(raw) : raw;
  return typeof named === "number" && Number.isSafeInteger(named) && named >= 0 ? named : null;
}

/**
 * Admit one request of an agent role's tab (TASK-3711): the owner's alone, for
 * a role installed on Hermes, whose install is then HELD (`admitRoleOnHermes`).
 * A typed reset or a Stop also names the install the tab was opened on
 * (`mustNameInstall`, asked once the install is held: the turn it looks at can
 * end, and the role be installed again, until then), and is refused 409
 * `role_changed` — before anything is stopped or cleared — when that is not the
 * install now recorded.
 */
async function admitRoleRequest(
  request: Request,
  agent: unknown,
  install: unknown,
  mustNameInstall: () => boolean,
): Promise<{ role: RoleHermesProfile; install: number; release: () => void } | { refusal: NextResponse }> {
  const roleId = roleIdFromAgentId(agent);
  if (!roleId) {
    return { refusal: NextResponse.json({ error: "That is not an agent role.", code: "invalid_agent" }, { status: 400 }) };
  }
  if (!(await personSession(request))?.isOwner) {
    return { refusal: NextResponse.json({ error: "Only the owner of this ClawBox can chat with an agent role.", code: "owner_only" }, { status: 403 }) };
  }
  const admitted = await admitRoleOnHermes(roleId);
  if (!admitted) {
    return { refusal: NextResponse.json({ error: "That agent role is not installed on this ClawBox.", code: "role_not_installed" }, { status: 404 }) };
  }
  if (mustNameInstall() && namedInstall(install) !== admitted.install) {
    admitted.release();
    return {
      refusal: NextResponse.json(
        { error: "This agent role was installed again after this chat was opened, so nothing was stopped or cleared. Reload the page and try again.", code: "role_changed" },
        { status: 409 },
      ),
    };
  }
  return { role: admitted, install: admitted.install, release: admitted.release };
}

/**
 * An agent role's turn holds the role's install from its admission until the
 * turn ends (TASK-3711, `holdRoleTurn`). Given back here on every way out
 * before the live turn begins — a refusal, a throw, a typed reset — and by
 * the live turn's end after that.
 */
interface RoleTurnHold {
  release: () => void;
  byLiveTurn: boolean;
}

export async function POST(request: Request) {
  const roleTurn: RoleTurnHold = { release: () => {}, byLiveTurn: false };
  // The message's id, held until its turn runs — see `claimTurn`.
  const claim = { release: () => {} };
  try {
    return await chatTurn(request, roleTurn, claim);
  } finally {
    claim.release();
    if (!roleTurn.byLiveTurn) roleTurn.release();
  }
}

async function chatTurn(request: Request, roleTurn: RoleTurnHold, claim: { release: () => void }) {
  if (!isSameOriginRequest(request)) {
    return NextResponse.json({ error: "This can only be done from this ClawBox's own pages.", code: "cross_origin" }, { status: 403 });
  }
  let body: {
    message?: string;
    /**
     * What the USER's bubble shows, when that differs from what the agent is
     * sent. Today the one case is the mid-conversation model-switch note the
     * adapter prefixes onto the prompt: the agent has to read it, and the
     * transcript must not replay it as something the customer typed.
     *
     * Only ever narrows what is recorded — the turn itself always runs on
     * `message`.
     */
    displayText?: string;
    /** Absolute paths of staged images to attach to this turn. */
    imagePaths?: unknown;
    /**
     * Absolute paths of staged DOCUMENTS. Named in the prompt as
     * `[Attached file: /abs/path]` — OpenClaw's shape — for the agent's file
     * tools to open; never `--image`.
     */
    documentPaths?: unknown;
    model?: string;
    provider?: string;
    reasoning?: string;
    sessionId?: string;
    /**
     * OURS, not the agent's. `sessionId` above is the Hermes session the turn
     * resumes; this names the transcript the turn is recorded under — the
     * desktop thread, or one of the tabs the chat opened beside it.
     */
    sessionKey?: string;
    /**
     * The page's own id for this turn, so its Stop can name it even when the
     * Stop reaches the box before the turn does (see `stopLiveTurns`).
     */
    turnId?: string;
    /** `true` for a turn of a voice call, whose page speaks the answer: no clip is made of it. */
    callerSpeaks?: unknown;
    /** With it: the assistant rang for this call, and this is what about. */
    rangAbout?: unknown;
    sharesScreen?: unknown;
    /** How often the conversation had been cleared when that call was placed (`transcriptClears`). */
    clears?: unknown;
    /**
     * An installed agent role's agent, `clawbox-role-<id>` (TASK-3711,
     * src/lib/agent-roles.ts): the owner's turn runs on that role's profile.
     */
    agent?: unknown;
    /** The install of that role the tab was opened on (TASK-3711): a typed reset must name the one now recorded. */
    install?: unknown;
  };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const message = typeof body.message === "string" ? body.message.trim() : "";
  if (!message) {
    return NextResponse.json({ error: "message is required" }, { status: 400 });
  }

  // ── An agent role's chat (TASK-3711) ──────────────────────────────────────
  //
  // The owner talks to an installed role: the turn runs on the role's own
  // profile (src/lib/agent-roles-hermes.ts) — created AND resumed there, so
  // the dashboard's profile check (src/lib/hermes-dashboard-turn.ts) holds —
  // with the owner's tools, model and approvals. Only the owner's own browser
  // may name one; a role that is not installed is refused before anything is
  // recorded or run.
  let role: RoleHermesProfile | null = null;
  let roleInstall = 0;
  if (body.agent !== undefined && body.agent !== null && body.agent !== "") {
    // Read, proven and held in one section of the role lock, so no install or
    // uninstall falls between them; held until this turn ends (see POST), so
    // none runs while it does: they answer 409 role_busy. A typed /new or
    // /reset must name the install its tab was opened on.
    const admitted = await admitRoleRequest(request, body.agent, body.install, () => typedResetCommand(message) !== null);
    if ("refusal" in admitted) return admitted.refusal;
    ({ role, install: roleInstall, release: roleTurn.release } = admitted);
  }

  // ── A member of staff on an organisation box (TASK-2444, TASK-2445) ──────
  //
  // Their turn runs on THEIR OWN Hermes profile (src/lib/hermes-staff-profile.ts):
  // the staff toolsets of config/org-staff-policy.json, their own memory and
  // sessions, their own folder. Refused before anything is recorded: a command
  // other than /new and /reasoning, and — fail closed — a turn whose profile
  // could not be prepared. The model is the box's: what the composer names is
  // not theirs to change.
  const memberState = await orgMemberStrictOf(request);
  if (memberState === "unknown") {
    return NextResponse.json(
      { error: "This ClawBox's settings could not be read. Try again in a minute.", code: "org_mode_unknown" },
      { status: 503 },
    );
  }
  const member = memberState;
  let staff: StaffHermesProfile | null = null;
  if (member) {
    const verdict = staffMessageVerdict(message, { inline: false });
    if (!verdict.ok) {
      return NextResponse.json({ error: staffCommandRefusal(verdict.command), code: "staff_command_refused" }, { status: 403 });
    }
    staff = await ensureStaffHermesProfile(member.username);
    // The running dashboard must have LOADED the staff guard, not only have it
    // on disk: refused (and the dashboard asked to reload) until it has.
    if (staff && (await staffGuardLoaded()) === false) staff = null;
    if (!staff) {
      return NextResponse.json(
        { error: "Your assistant is being set up on this ClawBox. Try again in a minute.", code: "staff_profile_unavailable" },
        { status: 503 },
      );
    }
  }

  // Local-only mode (TASK-3993): every turn, staff's and a role's too, names the
  // box's model, so a conversation opened on a cloud model is moved off it.
  // Loaded only then: the module brings the box's whole local-model code along.
  const localOnly = (await getStored("local_only_mode"))
    ? await (await import("@/lib/hermes-local-only")).hermesLocalOnlyModel()
    : null;
  const rawModel = localOnly ?? (staff ? "" : typeof body.model === "string" ? body.model.trim() : "");
  const rawProvider = localOnly ? HERMES_LOCAL_REASONING_PROVIDER : staff ? "" : typeof body.provider === "string" ? body.provider.trim() : "";
  let rawReasoning = typeof body.reasoning === "string" ? body.reasoning.trim() : "";
  const requestedSessionId = typeof body.sessionId === "string" ? body.sessionId.trim() : "";
  if (requestedSessionId && !SESSION_ID_RE.test(requestedSessionId)) {
    return NextResponse.json({ error: "Invalid session id" }, { status: 400 });
  }
  // Becomes a filename in the transcript store, so it is held to the store's
  // own rule before anything is written under it — and to the caller's own
  // chat: every ClawBox user has theirs (src/lib/chat-scope.ts), and a turn
  // with no key lands in the caller's main thread, never the owner's for a user.
  const which = await transcriptKeyFor(request, body.sessionKey);
  if (!which.ok) return refusedKey(which);
  const sessionKey = which.key;
  // ── A person who is not the owner, on a home box (TASK-4301) ─────────────
  //
  // Their turn runs on a Hermes profile of their own too: Hermes searches,
  // resumes and remembers per profile. No profile, or no guard in it, no turn:
  // never the owner's profile instead.
  let person: StaffHermesProfile | null = null;
  if (!which.principal.isOwner && !member) {
    if ((await readOrgModeStrict()) !== false) {
      return NextResponse.json(
        { error: "This ClawBox's settings could not be read. Try again in a minute.", code: "org_mode_unknown" },
        { status: 503 },
      );
    }
    const command = refusedPersonCommand(message);
    if (command) {
      return NextResponse.json({ error: personCommandRefusal(command), code: "person_command_refused" }, { status: 403 });
    }
    person = await ensurePersonHermesProfile(which.principal.username);
    if (person && (await staffGuardLoaded()) === false) person = null;
    if (!person) {
      return NextResponse.json(
        { error: "Your assistant is being set up on this ClawBox. Try again in a minute.", code: "person_profile_unavailable" },
        { status: 503 },
      );
    }
  }
  // The profile this turn runs on, and where its record is; the box's own without one.
  const ownProfile = staff ?? person;
  const profileHome = ownProfile?.home ?? role?.home;
  // Where its pictures are drawn; staff draw none.
  const pictureHome = person?.home ?? role?.home;
  // A user other than the owner is held to the owner's chat limits
  // (src/lib/user-limits.ts) — the same count the OpenClaw relay keeps. A
  // typed /new or /reset that names no file is answered below without a turn
  // of the model's (the words after it come back as a turn of their own,
  // which is counted then), so it is the one message never counted. One that
  // names a file — even an empty entry — is a turn, and counts; so are words
  // said in a call, which are never read as a command.
  const namesFile = [body.imagePaths, body.documentPaths].some((v) => v !== undefined && v !== null && !(Array.isArray(v) && v.length === 0));
  const resetOnly = !namesFile && body.callerSpeaks !== true && typedResetCommand(message) !== null;
  // The same message again, under the id it was sent with: the page lost its
  // connection and could not know whether the message arrived (TASK-3965). One
  // that did is followed, or left to the transcript that holds it — never run,
  // recorded or counted a second time. A typed reset of it is done already.
  const turnId = typeof body.turnId === "string" && TURN_ID_RE.test(body.turnId) ? body.turnId : undefined;
  if (turnId) {
    claim.release = await claimTurn(sessionKey, turnId);
    const running = hasLiveTurn(sessionKey, turnId);
    if (running || wasTaken(sessionKey, resetOnly ? `reset:${turnId}` : turnId) || await transcriptHasTurn(turnId, sessionKey, resetOnly)) {
      if (resetOnly) {
        // With the session the conversation has been on since, if any: the page may still hold the one from before.
        const { sessionId } = (await readTranscript(200, sessionKey)).findLast((record) => record.sessionId) ?? {};
        return NextResponse.json({ text: FRESH_SESSION_NOTICE, harness: "hermes", freshSession: true, ...(sessionId ? { sessionId } : {}) } satisfies TurnPayload);
      }
      const followed = running && wantsStream(request)
        ? liveTurnResponseFor(sessionKey, await listenerSession(request), turnId)
        : null;
      return followed ?? NextResponse.json({ text: "", harness: "hermes", alreadyTaken: true });
    }
  }
  if (!which.principal.isOwner && !resetOnly) {
    const verdict = admitChatRequest(which.principal.username, await readUserLimits());
    if (!verdict.ok) {
      return NextResponse.json(
        { error: chatLimitSentence(verdict), code: "rate_limited", retryAfterSeconds: verdict.retryAfterSeconds },
        { status: 429, headers: { "Retry-After": String(verdict.retryAfterSeconds) } },
      );
    }
  }
  // A Hermes session another person's chat opened is not resumed: the turn
  // starts a fresh one instead.
  let rawSessionId = hermesSessionFor(which.principal, requestedSessionId);
  // Nor one a role's removed install left in its tab and transcript: the
  // profile installed since never held it, and Hermes would refuse the turn. One
  // noted under this install is its own, also while it is not stored: a slash
  // command alone opens a session Hermes keeps in memory, with what it set there.
  if (role && rawSessionId && roleSessionInstalls.get(rawSessionId) !== roleInstall && (await withHermesStateHome(role.home, () => hermesSessionStored(rawSessionId))) === false) {
    rawSessionId = "";
  }
  // A conversation from before this person had a profile lies in the owner's
  // store. It goes on in theirs, with what was last said in it put ahead of the
  // message; their own transcript is where that is read. A slash command may
  // come first: the fresh session is then the one it ran in, and keeps what it set.
  const owed = person && rawSessionId ? personSessions.get(rawSessionId) : undefined;
  let earlier = owed ?? "";
  if (person && rawSessionId && owed === undefined && (await withHermesStateHome(person.home, () => hermesSessionStored(rawSessionId))) === false) {
    earlier = earlierWordsNote(await readTranscript(EARLIER_WORDS, sessionKey));
    rawSessionId = "";
  }

  // Every value below reaches argv. No shell is involved (spawn takes an array)
  // but a value starting with "-" would still be parsed by hermes as a flag, so
  // each one is either a membership test against a literal set or a strict
  // charset check that cannot match a leading "-". These come from fixed
  // dropdowns, so an unrecognised value is a bug or an attack — reject it
  // rather than silently running the turn with different settings.
  if (rawModel && !isSafeHermesModelId(rawModel)) {
    return NextResponse.json({ error: "Invalid model id" }, { status: 400 });
  }
  if (rawReasoning && !isHermesReasoningLevel(rawReasoning)) {
    return NextResponse.json({ error: "Invalid reasoning level" }, { status: 400 });
  }
  // Fold a level the wire collapses onto the one it collapses to, BEFORE any
  // provider check runs. Today that is `ultra` → `max`: Hermes' own
  // clamp_effort does it for every OpenAI-compatible provider, so the two are
  // the same turn — but clawai answers the word `ultra` with HTTP 400, which
  // turned "a level with no effect" into "a level that fails". A client holding
  // a saved `ultra` from before it left the picker must not hit that.
  if (rawReasoning && isHermesReasoningLevel(rawReasoning)) {
    rawReasoning = normalizeReasoningForWire(rawReasoning);
  }
  // "auto" is ClawBox's pseudo-provider for "let Hermes decide", not a slug the
  // CLI knows — it maps to omitting the flag entirely, which is exactly what
  // hermes does without an override.
  const wantsProvider = Boolean(rawProvider) && rawProvider !== HERMES_AUTO_PROVIDER;
  if (wantsProvider && !isPlausibleHermesProviderId(rawProvider)) {
    return NextResponse.json({ error: "Unknown provider" }, { status: 400 });
  }

  // The catalogue is process-cached (60 s fresh / 6 h stale-serve) and the chat
  // header warms it on mount, so in steady state this costs nothing. It is only
  // consulted for the checks a static list cannot make; when it is unavailable
  // we fall back to the static allowlist and let hermes itself judge the
  // pairing — a chat turn must not become impossible because the dashboard
  // blinked.
  // The built-in toolsets this turn is narrowed to, or null for "all of them".
  // Set only for a small on-device model — see the slim-profile block below.
  let slimToolsets: readonly string[] | null = null;

  let payload: ModelOptionsPayload | null = null;
  if (wantsProvider || rawModel) {
    try {
      payload = await getModelOptions();
    } catch {
      payload = null;
    }
  }

  // Canonical slug OR a user-defined provider the live dashboard reports.
  if (wantsProvider) {
    // The box's own pick needs no catalogue, which is empty while the switch restarts the dashboard.
    const known = localOnly !== null || (payload ? isAllowedProvider(payload, rawProvider) : isHermesCliProvider(rawProvider));
    if (!known) {
      return NextResponse.json({ error: "Unknown provider" }, { status: 400 });
    }
  }

  if (payload) {
    // The provider this turn will ACTUALLY run on: the override when one is
    // given, otherwise config.yaml's model.provider — because that is exactly
    // what hermes falls back to. `current` comes from `hermes config get`, so
    // it is accurate even when the model lists themselves are stale. An agent
    // role's turn falls back to ITS profile's config.yaml (TASK-3711), a copy
    // of the owner's taken at install that the main model can since have left.
    const current = role ? await profileModelPair(role.home) : payload.current;
    const effectiveProvider = wantsProvider ? rawProvider : current.provider;
    // Which runtime hosts the on-device model, when that is what this turn runs
    // on. It decides WHICH pair the two-state switch has: llama.cpp's off is
    // `minimal`, Ollama's is `none`, and Ollama answers `minimal` with HTTP 400
    // "does not support thinking" on a model without the capability — so
    // clamping to the wrong pair is a guaranteed failed turn. Only read for the
    // provider that needs it; every other turn skips the config-store hit.
    const localBackend: HermesLocalBackend | null = providerHasBinaryReasoning(effectiveProvider)
      ? await getConfiguredLocalAiBackend()
      : null;

    // The CLI accepting a level does not mean the PROVIDER does — Hermes passes
    // it through as `reasoning_effort` and the upstream API can reject it.
    // Verified: ClawBox AI answers `ultra` with HTTP 400 "reasoning_effort:
    // unknown". Refuse here with something actionable rather than spending the
    // turn to have the proxy refuse it.
    //
    // A provider with NO dial at all is a different case and must not 400: a
    // backend that never reads the field makes the level meaningless rather
    // than wrong. Failing the turn over a parameter that could not have changed
    // anything would be gratuitous — drop it and answer.
    //
    // A TWO-STATE provider (the on-device model: thinking on or off, nothing in
    // between) is a third case. Its two levels stand for the ends of a switch,
    // so a level from the middle of the scale is still answerable — the proxy
    // maps every level onto the boolean. A client holding a stale preference
    // must not get a failed turn for it; clamp to the nearest end instead.
    if (rawReasoning && !providerHasReasoningControl(effectiveProvider)) {
      rawReasoning = "";
    } else if (
      rawReasoning
      && isHermesReasoningLevel(rawReasoning)
      && providerHasBinaryReasoning(effectiveProvider)
    ) {
      rawReasoning = clampReasoningForProvider(effectiveProvider, rawReasoning, localBackend);
    } else if (
      rawReasoning
      && isHermesReasoningLevel(rawReasoning)
      && !isReasoningLevelAllowedFor(effectiveProvider, rawReasoning, localBackend)
    ) {
      return NextResponse.json(
        {
          error: `Provider "${effectiveProvider}" does not support the "${rawReasoning}" reasoning effort.`,
          allowed: hermesReasoningLevelsFor(effectiveProvider, localBackend),
        },
        { status: 400 },
      );
    }

    // The slim profile. On the on-device provider the fixed per-turn payload —
    // ~30 KB of system text plus 61 tool schemas, ~113 KB in total, measured
    // with `hermes prompt-size` and a live tools/list — is most of a small
    // model's budget, and it answers with tool preamble instead of the answer.
    // `-t` is a whitelist over the BUILT-IN toolsets only (verified against
    // agent_init.py / model_tools.py); MCP tools are merged separately, so the
    // ClawBox device tools survive it. See src/lib/local-model-profile.ts.
    // Never for a member of staff: `-t` names toolsets over their profile's
    // own selection, and the slim list is the owner's (web search included).
    if (
      !staff
      && effectiveProvider === HERMES_LOCAL_REASONING_PROVIDER
      && slimLocalProfileEnabled()
      && isSmallLocalModel({ modelId: rawModel || current.model })
    ) {
      // `-t` bypasses the platform selection `hermes tools disable` wrote, so
      // an operator's CLAWBOX_SMALL_MODEL_TOOLSETS naming computer_use must not
      // hand back what the owner switched off (src/lib/computer-use-switch.ts).
      // Filtered down to nothing, it is the built-in list, never `-t ""`.
      const stored = await getStored(COMPUTER_USE_KEY);
      const kept = withoutComputerUse(smallLocalModelToolsets(), computerUseSwitchFromValue(stored))
        .filter((name) => !person || (person.toolsets ?? PERSON_HERMES_TOOLS.toolsets).includes(name));
      // A person left with none has what their own profile says, no `-t` over it.
      slimToolsets = kept.length ? kept : person ? null : SMALL_LOCAL_MODEL_TOOLSETS;
    }

    // Same pairing gate the config POST enforces: a provider must never run a
    // foreign vendor's model id. shouldEnforcePairing decides when we actually
    // know enough to judge — it skips a stale payload (a fallback manifest, not
    // the provider's truth) and a CREDENTIALED provider we couldn't enumerate,
    // but still enforces on an UNAUTHENTICATED one (which serves nothing, so
    // any model paired with it is wrong).
    if (
      rawModel
      && effectiveProvider
      && shouldEnforcePairing(payload, effectiveProvider)
      && !isPairAllowed(payload, effectiveProvider, rawModel)
    ) {
      return NextResponse.json(
        { error: `Model "${rawModel}" is not available from provider "${effectiveProvider}"` },
        { status: 400 },
      );
    }

    // --provider WITHOUT -m makes hermes fall back to config.yaml's
    // model.default, which belongs to the CONFIGURED provider. Overriding one
    // half of the pair would run provider A against provider B's model id (on
    // this device: clawai's bare `deepseek-v4-flash` against anthropic).
    if (
      wantsProvider
      && !rawModel
      && current.provider
      && current.provider !== rawProvider
    ) {
      return NextResponse.json(
        { error: `No model is available for provider "${rawProvider}"` },
        { status: 409 },
      );
    }
  }

  // ── /new and /reset (TASK-2520) ─────────────────────────────────────────
  //
  // The one command `slash.exec` cannot run: Hermes leaves "start a new
  // session" to its client (its own TUI opens the session), so the slash
  // worker sat on it until it gave up — 45 seconds, then "slash worker timed
  // out", and the conversation exactly where it was, for the owner and every
  // other user alike. This chat is the client here, and starting its fresh
  // session is what the new-chat control already does in three requests: the
  // conversation's running turn stopped, its stored transcript cleared, the
  // Hermes session id forgotten. A typed command does the same in this one —
  // here, AFTER everything above has had its say (a member of staff's `/reset`
  // or `/new <anything>` was refused before anything of theirs was cleared) —
  // and `freshSession` tells the caller to drop the id it threads.
  //
  // Words after the command are the first message of the fresh conversation,
  // as on the OpenClaw edition; the chat sends them as a turn of their own
  // once this has answered (`HermesAdapter.sendTurn`), so nothing is recorded
  // for them here. The bare command is recorded with its answer, like any
  // other command's output. A turn carrying a file is left alone: no command
  // is read off one below either.
  const carriesFile = (Array.isArray(body.imagePaths) && body.imagePaths.length > 0)
    || (Array.isArray(body.documentPaths) && body.documentPaths.length > 0);
  // Nor is one read off words said in a call: nobody typed them, and a clear
  // would end the call they were said in.
  const fresh = carriesFile || body.callerSpeaks === true ? null : typedResetCommand(message);
  // Read before the turn opens: nothing between the hand-off and the stream
  // may be left to fail with a turn already running (see `listenerSession`).
  const listening = await listenerSession(request);
  if (fresh) {
    // Like any other command (see "A slash command" below), never for a
    // session already refused: nothing stopped, cleared or recorded (TASK-3791).
    if (listening.stillSignedIn && !(await listening.stillSignedIn())) {
      return NextResponse.json({ error: "Authentication required" }, { status: 401, headers: sessionExpiredHeaders() });
    }
    await stopLiveTurns(sessionKey);
    try {
      await clearTranscript(sessionKey, { keepResets: true });
    } catch (err) {
      return NextResponse.json(
        { error: err instanceof Error ? err.message : "Could not start a new session" },
        { status: 500 },
      );
    }
    // The words after the command come as a turn of their own, under the same id.
    if (turnId) noteTaken(sessionKey, `reset:${turnId}`);
    if (turnId) await noteTranscriptReset(turnId, sessionKey);
    if (!fresh.tail) {
      await appendTranscript({ role: "user", text: message, timestamp: Date.now(), ...(turnId ? { turnId } : {}) }, sessionKey);
      await appendTranscript({ role: "assistant", text: FRESH_SESSION_NOTICE, timestamp: Date.now() }, sessionKey);
    }
    return NextResponse.json({ text: FRESH_SESSION_NOTICE, harness: "hermes", freshSession: true } satisfies TurnPayload);
  }

  // A message starting with "-" gets a leading space so hermes reads it as the
  // prompt value (the UI shows ClawBox's own copy of the message, not this one).
  const safeMessage = message.startsWith("-") ? ` ${message}` : message;
  // `chat -q` (single query, non-interactive) NOT `-z` (one-shot). Verified
  // on-device: `-z` starts a brand-new session every invocation and ignores
  // --resume, so every turn met an agent with no history — a follow-up like
  // "is it removed now?" was answered with "what are we trying to remove?".
  // `chat -q` threads: resuming returns the SAME session id and the prior
  // turns are in context. `-Q` is its documented programmatic/quiet mode.
  // ── Images ──────────────────────────────────────────────────────────────
  //
  // Two mechanisms, both native to the agent and both verified against the
  // checkout on the live box (`~/.hermes/hermes-agent` @ 1091472, 2026-08-22):
  //
  //   1. `--image IMAGE  Optional local image path to attach to a single
  //      query` — one image, explicit, straight into the request.
  //   2. `agent/image_routing.py:extract_image_refs()` scans the PROMPT for
  //      absolute or `~/`-rooted paths with a picture extension that exist on
  //      disk, skipping anything inside backticks or a fence, and `cli.py`
  //      dedupes the result against `--image`. So the extras ride as one bare
  //      path per line.
  //
  // (The old "attachments are OpenClaw-only" note in the composer was about
  // `-z/--oneshot`, which really does take no image flag. This route stopped
  // using `-z` when it needed session threading, and `chat` has had `--image`
  // all along.)
  //
  // Every path is re-resolved against the staging root here rather than
  // trusted from the body: it is about to become an argv element, and the
  // agent opens any readable absolute path it is handed.
  // A member of staff on an organisation box hands the agent only files of
  // their OWN chat: a path in the shared media tree that is recorded as
  // someone else's — or as nobody's, the owner's — is dropped like a missing
  // one (src/lib/chat-media-owners.ts). Otherwise naming another person's
  // upload here would have the agent read it into the member's conversation.
  // The same for a person who is not the owner of a home box: a file named here
  // is read into their conversation.
  const memberRootReal = ownProfile ? await fsp.realpath(/* turbopackIgnore: true */ await chatMediaRoot()).catch(() => null) : null;
  const theirs = (safe: string) => !ownProfile || (memberRootReal !== null && isMediaOwnedBy(which.principal.username, safe, memberRootReal));
  const requestedImages = Array.isArray(body.imagePaths)
    ? body.imagePaths.filter((entry): entry is string => typeof entry === "string").slice(0, MAX_IMAGES_PER_TURN)
    : [];
  const imagePaths: string[] = [];
  for (const requested of requestedImages) {
    const safe = await resolveInMediaRoot(requested);
    // A path that does not resolve is dropped rather than 400-ing the turn.
    // The alternative is worse than it sounds: the staging tree is swept on a
    // retention schedule, so a file that aged out between being attached and
    // being sent would turn an ordinary message into a failed one.
    if (safe && theirs(safe) && !imagePaths.includes(safe)) imagePaths.push(safe);
  }
  const [firstImage, ...extraImages] = imagePaths;

  // ── Documents ───────────────────────────────────────────────────────────
  //
  // Re-resolved against the staging root exactly as the pictures are: the
  // agent opens any readable absolute path it is handed. Named ahead of the
  // message, one `[Attached file: …]` line each, the line the OpenClaw adapter
  // writes; the agent reads them with its `file` tools, and a small text file
  // is quoted under its line as well so the box's own small model needs no
  // tool call to read it (hermes-document-prompt.ts). Without this a document
  // was refused in the composer, the message went out anyway, and the agent
  // searched the disk for a file it had been told was attached.
  const requestedDocuments = Array.isArray(body.documentPaths)
    ? body.documentPaths.filter((entry): entry is string => typeof entry === "string").slice(0, MAX_IMAGES_PER_TURN)
    : [];
  const documentPaths: string[] = [];
  for (const requested of requestedDocuments) {
    const safe = await resolveInMediaRoot(requested);
    if (safe && theirs(safe) && !documentPaths.includes(safe) && !imagePaths.includes(safe)) documentPaths.push(safe);
  }
  const documentLines = await hermesDocumentPrompt(documentPaths);

  let note = body.callerSpeaks === true ? spokenTurnNote(typeof body.rangAbout === "string" ? body.rangAbout.slice(0, RING_REASON_MAX) : undefined, body.sharesScreen === true) : "";
  if (earlier) note = [earlier, note].filter(Boolean).join("\n\n");
  let promptWithImages = [
    documentLines,
    extraImages.length ? `${safeMessage}\n\n${extraImages.join("\n")}` : safeMessage,
  ].filter(Boolean).join("\n\n");
  // A picture a person names in their own words is held to what they may open,
  // as the files named beside them are above.
  if (person) {
    const mayOpen = await personPictureRule(person.home, theirs);
    promptWithImages = await withoutClosedPictures(promptWithImages, mayOpen);
    note = await withoutClosedPictures(note, mayOpen);
  }

  // A slash command (see "A slash command" below) runs only for a session
  // that still holds: one already refused — a revoked paired phone — must not
  // change the box's config, so it is signed out before anything runs or is
  // recorded (TASK-3791). The bearer has no session and is not asked.
  const slashCommand = imagePaths.length === 0 && documentPaths.length === 0 && isSlashCommandMessage(message) && !typedResetCommand(message);
  if (slashCommand && listening.stillSignedIn && !(await listening.stillSignedIn())) {
    return NextResponse.json({ error: "Authentication required" }, { status: 401, headers: sessionExpiredHeaders() });
  }

  // Said in a call placed before the conversation was cleared or deleted, here
  // or on another device: it must neither land in the fresh one nor bring the
  // deleted one back. Nothing may be awaited between this and `beginLiveTurn`: a
  // clear counts first and then stops what is registered (`clearTranscript`).
  if (typeof body.clears === "number" && body.clears !== transcriptClears(sessionKey)) {
    return NextResponse.json({ error: "This conversation was cleared.", code: "conversation_cleared" }, { status: 409 });
  }

  // ── The turn belongs to the box, not to this request ────────────────────
  //
  // Everything below runs on `live.signal`, never on `request.signal`. The
  // request's signal fires whenever the browser's connection ends — a reload
  // mid-answer, a window closing — and handing it to the turn made every
  // reload kill the run and record "Stopped." (TASK-2117). The live turn's
  // signal fires for the owner's Stop (DELETE below) and nothing else, which is
  // how OpenClaw's gateway already treats its runs. While it runs, the history
  // route reports it and a reloaded page re-attaches (GET below).
  //
  // Ended on every way out of this handler but the streamed one, whose turn
  // ends itself when it settles: a live turn that never ended would leave every
  // later page load waiting on an answer that is not coming.
  const live = beginLiveTurn(sessionKey, { turnId, callerSpeaks: body.callerSpeaks === true });
  if (turnId) noteTaken(sessionKey, turnId);
  claim.release();
  // An agent role's hold is the live turn's from here: given back when the turn
  // ends, which for a streamed or settled turn is after this handler returns.
  if (role) {
    roleTurn.byLiveTurn = true;
    live.attach((frame) => {
      if (frame === null) roleTurn.release();
    });
  }
  let handedOff = false;
  try {
    // ── The transcript ──────────────────────────────────────────────────────
    //
    // The QUESTION is recorded before the child is spawned, so a turn whose
    // process dies mid-run leaves a question with no answer — visibly incomplete
    // — rather than vanishing or, worse, leaving an answer to nothing. It is also
    // why this is written here and not in the browser: a customer who closes the
    // tab on a 600-second turn still gets the exchange back on their next visit.
    const shownText = typeof body.displayText === "string" && body.displayText.trim()
      ? body.displayText.trim()
      : message;
    await appendTranscript({
      role: "user",
      // A document is shown as the composer labels it (`📎 name`), the way the
      // OpenClaw history relabels its `[Attached file: …]` lines; a sound file
      // is played (`audio`).
      text: [...documentPaths.filter((p) => !isAudioMedia(p)).map((p) => `📎 ${path.basename(p)}`), shownText].join("\n"),
      timestamp: Date.now(),
      ...(turnId ? { turnId } : {}),
      ...(imagePaths.length ? { media: imagePaths.map((p) => mediaUrl(p)) } : {}),
      ...(documentPaths.some(isAudioMedia) ? { audio: ownAudio(documentPaths) } : {}),
    }, sessionKey);

    // ── A slash command ─────────────────────────────────────────────────────
    //
    // `/status` is not a prompt. Down the ordinary paths — `prompt.submit`, or
    // `hermes chat -q "/status"` — the text reaches the MODEL, which answers with
    // its opinion of the word rather than the session's status: the composer's
    // popover would offer the harness's own commands and then none of them would
    // do anything. Hermes runs a command through `slash.exec`, which is what
    // `runHermesSlashCommand` opens, and which is the same door this route's
    // sibling already uses for the internal `/model … --session` switch.
    //
    // Placed AFTER the question is recorded and BEFORE both transports, because
    // it replaces them rather than layering on one: a command has no streaming to
    // do (the output arrives whole) and nothing for `--image` to carry.
    //
    // Null means the dashboard could not be reached, and the turn falls through
    // to the CLI below exactly as any other turn on such a box does. That is a
    // deliberate fall-through and not a silent failure: what the owner then gets
    // is the model's answer, which is what they got before this branch existed.
    // The popover, for its part, is fed by the same dashboard and is already
    // absent on a box where it is down.
    //
    // A turn CARRYING A PICTURE is left to the ordinary transports even when its
    // text is command-shaped: `runHermesSlashCommand` has nowhere to put an
    // attachment, the user turn above has already been recorded WITH its media,
    // and a branch that ran the command and dropped the file would show the owner
    // their screenshot in the transcript over an answer that never saw it.
    //
    // Never `/new` or `/reset`: the slash worker cannot run them (see "/new and
    // /reset" above, which answers every one that named no file). One that
    // gets this far named a file — and is a turn for the transports like any
    // other that does, also when none of its files could be read from staging
    // and the lists above came out empty.
    if (slashCommand) {
      const ran = await runHermesSlashCommand({
        command: message.trim(),
        ...(ownProfile ? { profile: ownProfile.profile } : role ? { profile: role.profile } : {}),
        ...(rawSessionId ? { sessionId: rawSessionId } : {}),
        ...(rawModel ? { model: rawModel } : {}),
        ...(wantsProvider ? { provider: rawProvider } : {}),
        signal: live.signal,
      });
      if (ran) {
        // A command ClawBox stopped waiting for may still be running in the
        // role's profile: its install stays held a while after this turn ends
        // (TASK-3711), so an Update or Uninstall does not take the profile
        // apart under it.
        if (role && ran.stillRunning) roleTurn.release = releaseAfterTimedOutCommand(roleTurn.release);
        // A command that changed THIS CONVERSATION's model is a change this
        // surface cannot keep, and the owner is told so rather than left to find
        // out: the next ordinary turn re-points a resumed session at the model
        // the chat carries (`openDashboardTurn`), which is the box's CONFIGURED
        // one, and Hermes' own contract is that a plain or `--session` `/model`
        // is session-scoped and never written to config.yaml. Hermes answers
        // with its own success line either way, so without this the switch
        // happened, was reported, and was silently undone one message later —
        // false success over an operation that really did run.
        //
        // The note is MEASURED, not predicted: it compares Hermes' own
        // `session.info` announcement with `rawModel`, which is exactly what the
        // next turn will assert. A `--global` switch writes config.yaml, the two
        // agree, and nothing is said — no `/model` flag is parsed here and no
        // copy of Hermes' persist rule exists in this repo.
        //
        // Recorded in the transcript WITH the note, because the transcript is
        // what the owner re-reads and a bubble that loses the caveat on a refresh
        // would be the same false success one reload later.
        const text = withSessionModelNote(ran, rawModel);
        noteHermesSession(ran.sessionId, sessionKey);
        if (/^\/model\s/i.test(message.trim())) forgetFallbackPick(ran.sessionId);
        if (role && ran.sessionId) noteRoleSession(ran.sessionId, roleInstall);
        if (person && ran.sessionId) notePersonSession(ran.sessionId, earlier);
        await appendTranscript(
          { role: "assistant", text, timestamp: Date.now(), ...(ran.sessionId ? { sessionId: ran.sessionId } : {}) },
          sessionKey,
        );
        const answered = {
          text,
          harness: "hermes",
          sessionId: ran.sessionId,
        } satisfies TurnPayload;
        live.emit("done", answered);
        // Held to the one-shot answer's rule below: a session refused or run
        // out is signed out rather than handed the output (TASK-3791).
        if (listening.stillSignedIn && !(await listening.stillSignedIn())) {
          return NextResponse.json({ error: "Authentication required" }, { status: 401, headers: sessionExpiredHeaders() });
        }
        return NextResponse.json(answered);
      }
    }

    // ── One open question of the wiki's, for this person ────────────────────
    //
    // Only in a turn a person started in their own chat: never the agent's
    // bearer (the box's own turns), an agent role, a member of staff, or a
    // small on-device model, which runs without the tools an answer goes back
    // through. It is the box's note ahead of the prompt; the transcript above
    // keeps the person's words alone (src/lib/prime-radiant/person-question.ts).
    //
    // It is theirs only once the turn that carried it was answered: one that
    // failed, was stopped, or whose message answered a pending clarify (which
    // takes no note) gives it back, for the person's next turn that day.
    let noteSent = false;
    const onPrompt = () => {
      noteSent = true;
      if (owed) notePersonSession(rawSessionId, "");
    };
    if (!role && !staff && !slimToolsets && !message.trim().startsWith("/") && (await personSession(request))) {
      const asking = { sessionKey, turn: turnId || crypto.randomUUID() };
      // Whatever goes wrong here costs the turn its question, never the turn.
      const wiki = await import("@/lib/prime-radiant/person-question").catch(() => null);
      const question = await wiki?.personQuestion(asking).catch(() => null);
      if (wiki && question) {
        note = [`${question}\n\n[The person's own message follows.]`, note].filter(Boolean).join("\n\n");
        let answered = false;
        live.attach((frame) => {
          if (frame?.event === "done") answered = !!(frame.data as TurnPayload).text;
          if (frame === null) wiki.noteQuestionTurn({ ...asking, asked: noteSent && answered });
        });
      }
    }

    // ── The fast path ───────────────────────────────────────────────────────
    //
    // Try the already-running dashboard first, for EVERY turn it can carry.
    // Opening the socket and settling the session costs about a tenth of a
    // second and answers "can this box take it?" honestly, so a box where it
    // cannot falls through to the spawn below having lost nothing.
    //
    // It used to be tried only when the caller asked to be streamed to, and
    // that made the page's own probe the gate (TASK-2152): the chat asks for a
    // stream only while its `streamsTurns` fact says yes, that fact is read on
    // page load and on a provider change, and a read that lands while the
    // dashboard is restarting — after an update, a reboot — says no for the
    // rest of the page's life. Every text turn then went straight to `hermes
    // chat --resume`, which from v0.22.4 is refused a conversation the
    // dashboard started (src/lib/hermes-session-refusal.ts), and the owner was
    // told their "hey" was "a picture". `Accept` now decides only how the
    // answer is handed back — streamed, or settled and answered as JSON
    // exactly like the CLI's — never which transport may carry the turn.
    //
    // Attachments stay on the CLI path deliberately: `--image` is a flag on that
    // command, and `prompt.submit` takes its attachments through a separate
    // `image.attach` handshake this route has not been taught. A turn carrying a
    // picture is rare and already slow; correctness first.
    //
    // What the CLI path CANNOT do, stated where the choice is made: answer a
    // question the agent is parked on. `hermes chat -q --resume` starts a second,
    // independent agent from the session's stored row (`--resume` is a database
    // read, not a live attach), while the parked prompt is a `threading.Event` in
    // the gateway process — no CLI subcommand and no HTTP endpoint can reach it,
    // only the JSON-RPC socket the branch below opens. So a turn that falls to
    // the CLI while a clarify is outstanding leaves it outstanding; what bounds
    // that is the `agent.clarify_timeout: 300` this device seeds
    // (scripts/register-mcp.sh), after which the agent gives up on its own.
    const dashboardCarries = imagePaths.length === 0;
    const streamed = wantsStream(request);
    // The catalogue knows which providers are user-defined; the transport
    // needs that one bit to read the dashboard's provider KIND honestly. Only
    // the LIVE catalogue knows it: the catalog-file fallback writes `false`
    // for every row (the manifest has no such column) and cold-start writes
    // `true` for its own — neither is the dashboard's `is_user_defined`, and a
    // wrong `false` would blank the label on the box's own provider.
    const providerRow = wantsProvider && payload?.source === "dashboard"
      ? payload.providers.find((row) => row.id === rawProvider)
      : undefined;
    // `source === "dashboard"` says where the payload came from, not that the
    // dashboard reported this field. A row that simply omits `is_user_defined`
    // normalises to null, and passing that on as `false` would blank the label
    // on the box's own provider — the hazard the comment above names.
    const reportedUserDefined = typeof providerRow?.isUserDefined === "boolean"
      ? providerRow.isUserDefined
      : undefined;
    // One shape for every attempt: the fast path here and the single retry
    // below. Why an attempt failed is kept, because it decides whether waiting
    // for the dashboard can help.
    const lastOpen: { failure: DashboardOpenFailure | null } = { failure: null };
    const openTurn = async (): Promise<DashboardTurn | null> => {
      lastOpen.failure = null;
      try {
        return await openDashboardTurn({
          text: promptWithImages,
          ...(note ? { note } : {}),
          ...(rawModel ? { model: rawModel } : {}),
          ...(wantsProvider ? { provider: rawProvider } : {}),
          ...(reportedUserDefined === undefined ? {} : { providerIsUserDefined: reportedUserDefined }),
          // Only lent: the conversation has its own model again once the mode is off.
          ...(localOnly ? { modelForThisTurnOnly: true } : {}),
          ...(rawReasoning ? { reasoning: rawReasoning } : {}),
          ...(rawSessionId ? { sessionId: rawSessionId } : {}),
          ...(ownProfile ? { profile: ownProfile.profile, cwd: ownProfile.folder } : role ? { profile: role.profile } : {}),
          ...(staff ? { denyApprovals: true } : {}),
          signal: live.signal,
          onPrompt,
          onOpenFailure: (failure) => {
            lastOpen.failure = failure;
          },
        });
      } catch (err) {
        // It answers null rather than throwing; a throw is a fault in it, and
        // the CLI is still behind it either way.
        lastOpen.failure = { reason: "unavailable", detail: err instanceof Error ? err.message : String(err) };
        return null;
      }
    };
    const failureText = () => (lastOpen.failure
      ? `${lastOpen.failure.reason}: ${lastOpen.failure.detail}`
      : "no reason given");
    // `wantsProvider` and not `rawProvider`: "auto" is ClawBox's word for "let
    // Hermes decide", so a turn that sent it named no provider either, and the
    // harness's own record is precisely the answer to what it decided.
    const serve = (turn: DashboardTurn): Response | Promise<Response> => {
      handedOff = true;
      if (turn.refusedModel) {
        console.log(`[hermes chat] Hermes would not switch this conversation to ${turn.refusedModel}; `
          + `its own model ${turn.model || "(unnamed)"} answers`);
      }
      // A member's session, record and billing rows are in their own
      // profile's state.db (a role's in the role's): every read the turn makes opens that one.
      return withHermesStateHome(profileHome, () => (streamed
        ? streamTurn(turn, rawSessionId, sessionKey, wantsProvider, live, listening, pictureHome)
        : settledTurnResponse(turn, rawSessionId, sessionKey, wantsProvider, live, listening, pictureHome)));
    };
    // ── The one retry ───────────────────────────────────────────────────────
    //
    // A conversation the dashboard started can only be continued by the
    // dashboard (src/lib/hermes-session-refusal.ts), so a turn on one that the
    // dashboard could not open gets ONE more attempt there, after waiting
    // (bounded) for it to answer again: before the CLI when the dashboard was
    // merely down or slow — a restart, an update — on a conversation the
    // dashboard started (the CLI is refused those, so it is no alternative),
    // and otherwise after the CLI was refused. Never a second round.
    //
    // "Once" counts REOPENS, not waits: a wait before the CLI that ran out
    // reopened nothing, so the CLI's refusal still earns the one reopen — but
    // only a single look at the dashboard by then, never a second full wait.
    let reopened = false;
    let waited = false;
    const retryOnDashboard = async (why: string): Promise<DashboardTurn | null> => {
      const budgetMs = waited ? 0 : DASHBOARD_READY_BUDGET_MS;
      waited = true;
      console.log(`[hermes chat] ${why}; ${budgetMs ? "waiting for" : "asking"} the dashboard to open this turn there once more`);
      if (!(await waitForDashboard({ signal: live.signal, budgetMs }))) {
        console.log("[hermes chat] the dashboard did not come back in time");
        return null;
      }
      reopened = true;
      const turn = await openTurn();
      console.log(turn
        ? "[hermes chat] the retry through the dashboard opened"
        : `[hermes chat] the retry through the dashboard could not open (${failureText()})`);
      return turn;
    };
    if (dashboardCarries) {
      const turn = await openTurn();
      if (turn) return serve(turn);
      console.log(`[hermes chat] the dashboard could not open this turn (${failureText()})`);
      const reason = lastOpen.failure?.reason;
      if (dashboardStartedSession(rawSessionId) && (reason === "unavailable" || reason === "timeout")) {
        const again = await retryOnDashboard("the dashboard was not ready for this conversation");
        if (again) return serve(again);
      }
    }

    // The CLI's argv is built here, beside its one use, rather than before the
    // dashboard is tried: only the fallback reads it.
    const cliPrompt = note ? `${note}\n\n${promptWithImages}` : promptWithImages;
    const args = ["chat", "-q", person || staff ? asCliPrompt(cliPrompt) : cliPrompt, "-Q"];
    // A member of staff's turn runs on their own profile here too: the CLI's
    // global `--profile`, ahead of the subcommand, where Hermes reads it before
    // anything else (hermes_cli/main.py).
    if (ownProfile) args.unshift(`--profile=${ownProfile.profile}`);
    else if (role) args.unshift(`--profile=${role.profile}`);
    if (firstImage) args.push("--image", firstImage);
    // The creation flags below go on a NEW conversation only. From Hermes v0.22.4
    // `hermes chat` runs through the gateway, and a resume keeps the session's
    // frozen launch: a `-m`, `--provider`, `--reasoning` or `-t` that differs
    // from it is refused before the turn — exit 2, "Resume retains gateway
    // session policy; creation overrides are unsupported on resume"
    // (hermes_cli/gateway_chat.py check_resume_policy). A session the dashboard
    // created has no frozen launch at all, so every flag differs from it, and a
    // picture sent into an ongoing chat failed outright. Hermes' own way forward
    // is to resume without them; switching a resumed session is the dashboard
    // turn's `/model … --session`, and on this path the session's own route
    // answers.
    const creating = !rawSessionId;
    // No model → omit -m and let hermes use config.yaml's model.default, which is
    // by definition valid for the configured provider. (The previous hardcoded
    // `openai/gpt-4o-mini` fallback was actively wrong on a ClawBox AI device:
    // model.provider=clawai only accepts BARE deepseek ids and answers a
    // vendor-prefixed one with HTTP 400 "Model not allowed".)
    if (creating && rawModel) args.push("-m", rawModel);
    // Names are charset-checked in smallLocalModelToolsets(), so this can never
    // carry a leading "-" into argv.
    if (creating && slimToolsets) args.push("-t", slimToolsets.join(","));
    if (creating && wantsProvider) args.push("--provider", rawProvider);
    if (creating && rawReasoning) args.push("--reasoning", rawReasoning);
    // Continue the SAME conversation. Without this every turn is a fresh `-z`
    // run with its own session, so the agent has no idea what "it" refers to in
    // a follow-up — asking "is it removed now?" got "what are we trying to
    // remove?". We resume by explicit ID, never `--continue <name>`: that flag
    // ignores the name and silently resumes the most recent session in the
    // workspace, which would splice unrelated chats (and the agent's own cron
    // runs) into each other.
    if (rawSessionId) args.push("--resume", rawSessionId);

    // Read BEFORE the run, not after: the default this turn used is the one on
    // disk when it was spawned, and a switch made during the turn — ai_set_model
    // does exactly that when told "switch to X" — must not become the record of
    // the turn that was told. A resumed run names no pair in argv (see above), so
    // it records none: the session's own route answered, and unknown beats wrong.
    const cliServed = await cliServedPair(
      creating ? rawModel : "",
      creating && wantsProvider ? rawProvider : "",
      !creating,
      role?.home,
    );

    try {
      // `live.signal`, not `request.signal` — see the note where `live` is made.
      // A reload while the CLI is answering leaves the child running; its answer
      // is recorded below and handed to whoever re-attached.
      const { out: text, err } = await runHermes(args, live.signal);
      // It took the note with the prompt. One it refused goes to the dashboard again, which says so itself.
      onPrompt();
      // The child exited in the instant the owner stopped it: the same ending
      // as a Stop that caught it running.
      if (live.signal.aborted) throw new DOMException("aborted", "AbortError");
      // The run reports its own session id on stderr — no DB race, no guessing
      // from `sessions list`. Hand it back so the next turn can resume it.
      const threaded = parseSessionId(err) || rawSessionId;
      // A NEW conversation on the CLI path runs exactly what argv asked for — `-m`
      // and `--provider` are passed straight to the command, with no session to
      // drift from — so the request IS the record here. What it did NOT ask for, the run took from
      // config.yaml's pairing, which is the same read the validation above makes
      // when it has a reason to: recorded too, because a blank under a reply the
      // box knows the model of is a false unknown, not modesty.
      const answered = await withHermesStateHome(profileHome, () => settleTurn(threaded, sessionKey, text, "", cliServed, live, pictureHome));
      live.emit("done", answered);
      // The one-shot answer is held to the same rule as the stream: a session
      // that ran out while the CLI was answering is signed out rather than
      // handed the reply, which is on the transcript for after the sign-in.
      if (listening.stillSignedIn && !(await listening.stillSignedIn())) {
        return NextResponse.json({ error: "Authentication required" }, { status: 401, headers: sessionExpiredHeaders() });
      }
      return NextResponse.json(answered);
    } catch (err) {
      const stopped = async () => {
        // The owner hit Stop; the child was already killed. The CLI answers
        // whole, so there is no fragment to keep — only the marker, so the
        // question does not read as a reply that got lost. Awaited by its
        // callers: the turn may only end, below, once this is written.
        await recordStoppedTurn(sessionKey, "");
        live.emit("stopped", {});
        return new NextResponse(null, { status: 499 });
      };
      if (err instanceof DOMException && err.name === "AbortError") return await stopped();
      // ── The CLI was refused this conversation: the retry, if it is unspent ──
      //
      // The first message after Hermes restarts (TASK-2152): the dashboard
      // could not open the turn, and the CLI cannot resume a conversation the
      // dashboard owns — see src/lib/hermes-session-refusal.ts. Only for that
      // refusal, only on a turn the dashboard can carry, and only if the one
      // reopen above was not already spent: it ends in an answer or in the
      // error below, never in another round.
      const refused = err instanceof HermesExitError && Boolean(rawSessionId) && cliRefusedSession(err.stderr);
      if (refused && dashboardCarries && !reopened) {
        const turn = await retryOnDashboard("the CLI was refused this conversation (it belongs to the dashboard)");
        if (turn) return serve(turn);
        if (live.signal.aborted) return await stopped();
      }
      if (refused) console.log("[hermes chat] the turn fails: nothing left that may continue this conversation");
      // A TEXT turn is never told it was a picture: the picture sentence is for
      // the one turn the dashboard cannot carry, a turn with a picture on it.
      const detail = refused
        ? dashboardCarries ? SESSION_REFUSED_MESSAGE : SESSION_REFUSED_PICTURE_MESSAGE
        : (err instanceof HermesExitError ? await trialAiCapDetail(err.output) : null)
          ?? (withoutErrorPrefix(err instanceof Error ? err.message : "") || "Hermes chat failed");
      // A failure is recorded too. Without this a refresh shows a question with
      // nothing under it and no hint that the box tried and failed — the same
      // screen a still-running turn produces, which is the worse of the two to
      // be wrong about.
      await appendTranscript({
        role: "system",
        text: await failureRowText(detail),
        timestamp: Date.now(),
        variant: "error",
      }, sessionKey);
      live.emit("error", { error: detail });
      return NextResponse.json({ error: detail }, { status: 502 });
    }
  } finally {
    if (!handedOff) live.end();
  }
}
