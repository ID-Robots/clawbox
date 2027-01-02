/**
 * The server half of src/lib/chat-scope.ts: who a chat request is for, and
 * which conversations it may touch. SERVER ONLY.
 *
 * Every chat route that names a conversation — the Hermes transcript, its
 * pictures, the tab list, the spoken-reply repair — resolves the caller here
 * and holds the key to `mayUseChatKey`, so a ClawBox user reaches their own
 * chat and no one else's, and the owner's chat never lists theirs.
 *
 * The MCP bearer is the agent, not a person: it keeps reading the owner's
 * chat, exactly as it did before there were other users.
 */

import fs from "fs";
import path, { untraced } from "@/lib/runtime-path";
import { DATA_DIR } from "@/lib/config-store";
import { personSession } from "@/lib/owner-session";
import { getSystemUsername } from "@/lib/auth";
import { chatKeyUser, defaultTranscriptKeyFor, mayUseChatKey, type ChatPrincipal } from "@/lib/chat-scope";
import { transcriptKeyIsSafe } from "@/lib/harness/transcript-key";
import { readOrgModeStrict } from "@/lib/org-mode-server";

/**
 * The person a chat request speaks for; the owner for the agent's bearer (and
 * for no session, which middleware already refused). Null for a session whose
 * person cannot be told here (the list of people could not be read just now):
 * nobody's chats then, never the owner's.
 */
export async function chatPrincipalOf(request: Request): Promise<ChatPrincipal | null> {
  const person = await personSession(request);
  if (person) return person;
  return /(?:^|;\s*)clawbox_session=/.test(request.headers.get("cookie") ?? "") ? null : { username: getSystemUsername(), isOwner: true };
}

/** What a route answers when `chatPrincipalOf` cannot tell. */
export const SESSION_UNKNOWN = Object.freeze({
  error: "Who is signed in could not be checked just now. Try again in a moment.",
  code: "session_unknown",
} as const);

/**
 * Who may call the assistant (src/lib/call/), in the conversations
 * `mayUseChatKey` gives them: every signed-in person. Null for no session, for
 * the agent's bearer, and for a member of staff: an organisation box has no
 * calls but the owner's, and one whose switch cannot be read counts as one.
 */
export async function callPrincipalOf(request: Request): Promise<ChatPrincipal | null> {
  const person = await personSession(request);
  if (!person || person.isOwner) return person;
  return (await readOrgModeStrict()) === false ? person : null;
}

export type TranscriptKeyVerdict =
  | { ok: true; key: string; principal: ChatPrincipal }
  | { ok: false; status: 400 | 403 | 503; error: string; code: "invalid_session_key" | "not_your_chat" | "session_unknown" };

/**
 * The transcript a request names — or, when it names none, the caller's own
 * main one (`desktop` for the owner, `desktop-user-<name>` for anyone else:
 * never the owner's for a user). Refused when it is not a bare filename, or
 * when it is someone else's conversation.
 */
export async function transcriptKeyFor(request: Request, raw: unknown): Promise<TranscriptKeyVerdict> {
  const principal = await chatPrincipalOf(request);
  if (!principal) return { ok: false, status: 503, ...SESSION_UNKNOWN };
  const key = typeof raw === "string" && raw ? raw : defaultTranscriptKeyFor(principal);
  if (!transcriptKeyIsSafe(key)) {
    return { ok: false, status: 400, error: "Invalid session key", code: "invalid_session_key" };
  }
  if (!mayUseChatKey(principal, key)) {
    return { ok: false, status: 403, error: "That conversation belongs to someone else on this ClawBox.", code: "not_your_chat" };
  }
  return { ok: true, key, principal };
}

// ── Which transcript a Hermes session belongs to ─────────────────────────────
//
// A Hermes turn resumes a stored session by id (`session.resume` on the
// dashboard's JSON-RPC, `--resume` on the CLI). The id comes from the browser,
// so the box remembers which transcript key each session id was opened under
// for a ClawBox user, and a user's turn may resume only their own. An id the
// box never recorded is from the owner's chat (every session before there were
// other users is), which a user may not resume and the owner may.

const SESSION_KEYS_PATH = path.join(DATA_DIR, "hermes-chat-sessions.json");
// A removed user's sessions: nobody resumes one, and the record keeps them out
// of what the owner's assistant finds in its past chats (scripts/hermes-plugins/
// clawbox_staff_guard), where those from before TASK-4301 lie. That is why the
// record has no bound: an entry dropped for its age would be the owner's again.
const REMOVED_USER_KEY = "removed-user";
// The dashboard's timestamped ids, and from Hermes v0.22.4 the gateway's
// `local-` + 64 hex that a `hermes chat` turn opens (the chat route's rule).
const SESSION_ID_RE = /^(?:[0-9]{8}_[0-9]{6}_[0-9a-f]{6}|local-[0-9a-f]{64})$/;

/** The record to write back: throws when there is one that cannot be read, so it is never written over. */
function loadSessionKeys(): Record<string, string> {
  let text: string;
  try {
    text = fs.readFileSync(SESSION_KEYS_PATH, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw err;
  }
  const parsed = JSON.parse(text) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("the record of Hermes sessions is not readable");
  const out: Record<string, string> = {};
  for (const [id, key] of Object.entries(parsed as Record<string, unknown>)) {
    if (SESSION_ID_RE.test(id) && typeof key === "string" && transcriptKeyIsSafe(key)) out[id] = key;
  }
  return out;
}

/** On the disk before it takes the old one's place: a power cut leaves the one or the other, never half of it. */
function saveSessionKeys(all: Record<string, string>): void {
  const tmp = untraced(`${SESSION_KEYS_PATH}.tmp`);
  fs.writeFileSync(tmp, JSON.stringify(all), { mode: 0o600, flush: true });
  fs.renameSync(tmp, SESSION_KEYS_PATH);
}

function readSessionKeys(): Record<string, string> {
  try {
    return loadSessionKeys();
  } catch {
    return {};
  }
}

/**
 * Remember that `sessionId` carries the conversation behind `transcriptKey`.
 * Only a ClawBox user's keys are kept — an unrecorded id is the owner's. Best
 * effort, never throws.
 */
export function noteHermesSession(sessionId: string | undefined, transcriptKey: string): void {
  if (!sessionId || !SESSION_ID_RE.test(sessionId) || chatKeyUser(transcriptKey) === null) return;
  try {
    const all = loadSessionKeys();
    if (all[sessionId] === transcriptKey) return;
    all[sessionId] = transcriptKey;
    fs.mkdirSync(DATA_DIR, { recursive: true });
    saveSessionKeys(all);
  } catch (err) {
    console.warn("[chat-scope] could not record a Hermes session:", err instanceof Error ? err.message : err);
  }
}

/**
 * The session id a turn may resume: `requested` when it is this person's,
 * otherwise "" — the turn then starts a fresh session instead of continuing
 * someone else's.
 */
export function hermesSessionFor(principal: ChatPrincipal, requested: string): string {
  if (!requested) return "";
  const key = readSessionKeys()[requested];
  if (key === undefined) return principal.isOwner ? requested : "";
  if (key === REMOVED_USER_KEY) return "";
  return mayUseChatKey(principal, key) ? requested : "";
}

/** Is `sessionId` recorded as a conversation of this ClawBox user? */
export function hermesSessionIsOf(username: string, sessionId: string): boolean {
  const key = readSessionKeys()[sessionId];
  return key !== undefined && chatKeyUser(key) === username;
}

/** Take a removed user's sessions from their name, so nobody has them. Best effort. */
export function forgetHermesSessionsOf(username: string): void {
  try {
    const all = loadSessionKeys();
    let changed = false;
    for (const [id, key] of Object.entries(all)) {
      if (chatKeyUser(key) === username) {
        all[id] = REMOVED_USER_KEY;
        changed = true;
      }
    }
    if (!changed) return;
    saveSessionKeys(all);
  } catch {
    /* nothing to forget */
  }
}
