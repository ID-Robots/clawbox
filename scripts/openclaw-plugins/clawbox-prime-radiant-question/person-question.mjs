// Which turns may carry a Prime Radiant question, and the asking of the box.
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
/** A command, or a notice the box itself posts into a chat (coding-agent-notify.ts, coding-team.ts). */
const NOT_A_PERSON_RE = /^\s*(?:\/|\[(?:Coding run|Coding team|Prime Radiant review)\b)/;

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
  const message = event?.currentUserMessage;
  if (typeof message !== "string" || !message.trim() || NOT_A_PERSON_RE.test(message)) return null;
  // The admitted message's own id: the same on a rebuild or a retry of the turn.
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

/** The question for this turn, or null (POST /setup-api/prime-radiant/person-question). */
export async function askBox(turn, env = process.env) {
  const token = readBearer(env);
  if (!token) return null;
  const res = await fetch(`${env.CLAWBOX_API_BASE || "http://127.0.0.1:80"}/setup-api/prime-radiant/person-question`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(turn),
    redirect: "manual",
    signal: AbortSignal.timeout(ASK_TIMEOUT_MS),
  });
  return res.ok ? (await res.json())?.context : null;
}

/** The `before_prompt_build` answer for one turn: the question as system context, or nothing. */
export async function promptContext(event, ctx, ask) {
  const turn = personsTurn(event, ctx);
  if (!turn) return undefined;
  const context = await ask(turn);
  return typeof context === "string" && context !== "" && context.length <= MAX_CONTEXT_CHARS ? { appendSystemContext: context } : undefined;
}
