// Which turns may carry a Prime Radiant question, the asking of the box, and
// what became of a turn that got one.
//
// Everything here decides "no question" whenever it cannot prove that a person
// started this turn, at the desktop, in a chat of their own. A Telegram
// direct message can share the owner's main session, so the channel counts and
// not the key alone: on a messaging channel nobody is asked, because who writes
// there is not certain.

import { readFileSync } from "node:fs";
import { join } from "node:path";

/** The channel of the ClawBox desktop's own chat (a gateway client, not a messaging channel). */
const DESKTOP_CHANNEL = "webchat";
/** The on-device model's turns run lean (clawbox-local-lean): without the tools an answer goes back through. */
const LOCAL_PROVIDER = "llamacpp";

const NAME = "[a-z_][a-z0-9_-]{0,31}";
/** A person's own chat: the main one, an owner's tab, a ClawBox user's main or tab (src/lib/chat-scope.ts, chat-tabs.ts). */
const PERSON_CHAT_RE = new RegExp(`^agent:[a-z0-9][a-z0-9_-]{0,63}:(?:main|clawbox-[a-z0-9]{1,24}|clawbox-user-${NAME}|clawbox-utab-[0-9a-f]{12}-${NAME})$`);
/** What the id of a turn begins with that the desktop sends by itself, its greeting for one (src/lib/chat-scope.ts, DESKTOP_OWN_TURN). */
const DESKTOP_OWN_TURN = "clawbox-auto-";
/** A command, or a notice the box itself posts into a chat (coding-agent-notify.ts, coding-team.ts), on whichever line of a prompt it stands. */
const NOT_A_PERSON_RE = /(?:^\s*\/)|(?:(?:^|\n)[^\S\n]*\[(?:Coding run|Coding team|Prime Radiant review)\b)/;

/**
 * `{ sessionKey, turn }` of a turn a person started in their own desktop chat;
 * null for every other one: a cron or heartbeat run, a messaging channel, a
 * group, a subagent, another session's message, the box's own notices.
 */
export function personsTurn(event, ctx) {
  if (ctx?.trigger !== "user") return null;
  const channels = [ctx.channel, ctx.messageProvider].filter((c) => typeof c === "string" && c !== "");
  if (channels.length === 0 || channels.some((c) => c !== DESKTOP_CHANNEL)) return null;
  const origin = ctx.inputProvenance?.kind;
  if (origin !== undefined && origin !== "external_user") return null;
  if (ctx.modelProviderId === LOCAL_PROVIDER) return null;
  const sessionKey = typeof ctx.sessionKey === "string" ? ctx.sessionKey.trim().toLowerCase() : "";
  if (!PERSON_CHAT_RE.test(sessionKey)) return null;
  // The core's ordinary turn names no message of its own: there the prompt is what the person wrote.
  const message = event?.currentUserMessage ?? event?.prompt;
  if (typeof message !== "string" || !message.trim() || NOT_A_PERSON_RE.test(message)) return null;
  if ([event.currentUserMessageId, ctx.runId].some((id) => typeof id === "string" && id.startsWith(DESKTOP_OWN_TURN))) return null;
  // The admitted message's own id: the same when the core builds or tries the
  // turn again, another one when the message is sent again (chat.send's key).
  const turn = event.currentUserMessageId || ctx.runId;
  return typeof turn === "string" && turn !== "" ? { sessionKey, turn: turn.slice(0, 200) } : null;
}

const ASK_TIMEOUT_MS = 2_000;
const TOKEN_RE = /^[A-Za-z0-9._~+/=-]{16,512}$/;
/** The question is a few short lines; anything far larger is not one ClawBox wrote. */
const MAX_CONTEXT_CHARS = 6_000;

/** The MCP bearer the box's /setup-api accepts, read the way the other ClawBox plugins read it; "" when there is none. */
export function readBearer(env = process.env) {
  const fromEnv = (env.CLAWBOX_MCP_TOKEN || "").trim();
  if (TOKEN_RE.test(fromEnv)) return fromEnv;
  try {
    const token = readFileSync(join(env.CLAWBOX_ROOT || "/home/clawbox/clawbox", "data", ".mcp-token"), "utf8").trim();
    return TOKEN_RE.test(token) ? token : "";
  } catch {
    return "";
  }
}

/** One POST to /setup-api/prime-radiant/person-question; its response, or null when there is no bearer to send. Throws when the box does not answer in time. */
async function postBox(body, env) {
  const token = readBearer(env);
  if (!token) return null;
  return fetch(`${env.CLAWBOX_API_BASE || "http://127.0.0.1:80"}/setup-api/prime-radiant/person-question`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
    redirect: "manual",
    signal: AbortSignal.timeout(ASK_TIMEOUT_MS),
  });
}

/** The question for this turn, or null. */
export async function askBox(turn, env = process.env) {
  const res = await postBox(turn, env);
  return (res?.ok ? await res.json() : null)?.context ?? null;
}

/** Tells the box how a turn it gave a question for ended: `{ sessionKey, turn, asked }`. Throws when the box did not take it; one it calls no report at all is done with. */
export async function tellBox(ended, env = process.env) {
  const res = await postBox(ended, env);
  if (!res?.ok && res?.status !== 400) throw new Error("the box did not take how the turn ended");
}

/** The most sessions whose turn's ending is kept for the box; past it the oldest goes, and its question waits for another day. */
const MAX_OWED = 20;

/**
 * Tells the box every ending in `owed` (session key -> `{ sessionKey, turn,
 * asked }`), and keeps the ones it does not take. Never throws.
 */
export async function tellOwed(tell, owed) {
  await Promise.all(
    [...owed].map(async ([key, ended]) => {
      try {
        await tell(ended);
        if (owed.get(key) === ended) owed.delete(key);
      } catch {
        // Kept, for before the next question.
      }
    }),
  );
}

/**
 * The `before_prompt_build` answer for one turn: the question as system context,
 * or nothing. `carried` (session key -> turn) keeps what the box was asked for
 * until {@link turnEnded}. It is noted before the box is asked: a box that
 * answers too late has given its question to a turn that never got it.
 */
export async function promptContext(event, ctx, ask, carried = new Map()) {
  const turn = personsTurn(event, ctx);
  if (!turn) return undefined;
  const entry = { turn: turn.turn, runId: ctx.runId, got: false };
  carried.set(turn.sessionKey, entry);
  const context = await ask(turn);
  if (typeof context !== "string" || context === "") {
    if (carried.get(turn.sessionKey) === entry) carried.delete(turn.sessionKey);
    return undefined;
  }
  if (context.length > MAX_CONTEXT_CHARS) return undefined;
  entry.got = true;
  return { appendSystemContext: context };
}

/** Whether the run gave the person an answer. A model's own error can end a run the core calls a success: the last message says so. */
export function answered(event) {
  if (event?.success !== true) return false;
  const last = Array.isArray(event.messages) ? event.messages.findLast((m) => m?.role === "user" || m?.role === "assistant") : undefined;
  if (!last) return true;
  if (last.role === "user" || last.stopReason === "error" || last.stopReason === "aborted") return false;
  if (typeof last.content === "string") return last.content.trim() !== "";
  return !Array.isArray(last.content) || last.content.some((part) => typeof part?.text === "string" && part.text.trim() !== "");
}

/**
 * The `agent_end` of a run: when it carried a question, the box hears whether
 * the person was asked it. A turn whose model failed, that was stopped, or that
 * never got the box's answer did not ask, and its question goes to their next one.
 * What the box does not take stays in `owed`, one ending a session ({@link tellOwed}).
 */
export async function turnEnded(event, ctx, tell, carried, owed = new Map()) {
  const sessionKey = typeof ctx?.sessionKey === "string" ? ctx.sessionKey.trim().toLowerCase() : "";
  const entry = carried.get(sessionKey);
  const runId = ctx?.runId ?? event?.runId;
  // Another run of the same session (a compaction, a memory flush) is not the turn.
  if (!entry || (entry.runId && runId && entry.runId !== runId)) return;
  carried.delete(sessionKey);
  owed.delete(sessionKey);
  owed.set(sessionKey, { sessionKey, turn: entry.turn, asked: entry.got && answered(event) });
  if (owed.size > MAX_OWED) owed.delete(owed.keys().next().value);
  await tellOwed(tell, owed);
}
