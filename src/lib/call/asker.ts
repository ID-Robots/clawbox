import crypto from "crypto";
import { chatKeyUser } from "@/lib/chat-scope";
import { getActiveHarness } from "@/lib/harness";
import { claimToolCall, liveTurnKeys, turnsCalling } from "@/lib/harness/hermes-live-turn";
import { gatewayWsActiveSessions } from "@/lib/openclaw-gateway-ws";
import { hasOpenCall, type AskedTurn } from "./open-calls";

/** Whose assistant it is that uses `call_end`, `call_pause`, `call_ring` or `call_state`: every person of the box has the same one. */

/** The gateway answers in well under a second; the tool waits for this route. */
const ACTIVE_SESSIONS_MS = 2_500;
/** Hermes says a tool begins before it calls it, on another connection: long enough for that word to be read. */
const SAID_LATE_MS = 250;
/** What the plugin says before the conversation of a look: the run it is asked in, and of a live call's when that began. */
const ASKED_RUN = /^run=([\w-]+)(?:@(\d+))? /;
/** The mark Hermes' plugin puts on a look (`mark_look` in clawbox_local_lean). */
const LOOK_MARK_RE = /^[0-9a-f]{32}$/;

/**
 * The conversation OpenClaw's plugin named (`signedConversation` in
 * clawbox-local-lean), proven with the assistant's bearer (`authorization`); null for a name
 * without that proof, which only the model can have written.
 */
export function provenConversation(named: unknown, authorization: string): string | null {
  return provenName(named, authorization)?.replace(ASKED_RUN, "") ?? null;
}

function provenName(named: unknown, authorization: string): string | null {
  const bearer = authorization.replace(/^Bearer\s+/i, "").trim();
  const [, mark, key] = (typeof named === "string" && /^([0-9a-f]{64}) (.+)$/.exec(named)) || [];
  if (!mark) return null;
  const due = crypto.createHmac("sha256", bearer).update(`call_end ${key}`).digest();
  return crypto.timingSafeEqual(Buffer.from(mark, "hex"), due) ? key : null;
}

/** A conversation of the owner's on OpenClaw: the main one, a tab, or a channel's. */
const OWNER_CONVERSATION = /^agent:[^:]+:(?:[^:]+|[^:]+:(?:[^:]+:)?(?:direct|group|channel):.+)(?::thread:.+)?$/i;

/** Whose conversation it is, null for the owner's; undefined for a run nobody talks in (a sub-agent, a schedule), whose name does not say who started it. */
export function personOf(key: string): string | null | undefined {
  return chatKeyUser(key) ?? (/^agent:/i.test(key) && !OWNER_CONVERSATION.test(key) ? undefined : null);
}

/** The conversations on Hermes whose turn has a tool named like `tool` out right now (`turnsCalling`), with its word a moment late waited for. */
export async function hermesCalling(tool: RegExp): Promise<string[]> {
  const now = turnsCalling(tool);
  // With more turns running, one that is out already need not be the one that asks.
  if (now.length > 0 && liveTurnKeys().length === 1) return now;
  await new Promise((resolve) => setTimeout(resolve, SAID_LATE_MS));
  // One that ended meanwhile may be the one that asked.
  return [...new Set([...now, ...turnsCalling(tool)])];
}

/** The call a turn was spoken in: its page names each of them after the call (`newId` in `useCall.ts`). */
const callOf = (turn: string | undefined) => /^(.+)-\d+$/.exec(turn ?? "")?.[1];

/**
 * The turn that a tool named like `tool` is asked in, for what only a turn of
 * the right call may have; none when that is not certain. On OpenClaw the
 * plugin's proven name says which run it is. On Hermes its plugin puts a mark of
 * its own on every such call, which is in the word that the tool begins as well,
 * and so in the turn that hears it: one mark, one request.
 */
export async function askedTurns(tool: RegExp, named: unknown, authorization: string): Promise<AskedTurn[]> {
  const proven = provenName(named, authorization);
  if (proven) {
    const [, run, began] = ASKED_RUN.exec(proven) ?? [];
    return [{ conversation: proven.replace(ASKED_RUN, ""), ...(began ? { began: Number(began) } : { call: callOf(run) }) }];
  }
  if (typeof named !== "string" || !LOOK_MARK_RE.test(named)) return [];
  let asked = claimToolCall(tool, named);
  // Its word can be later than the request.
  for (let tries = 0; asked.length === 0 && tries < 4; tries += 1) {
    await new Promise((resolve) => setTimeout(resolve, SAID_LATE_MS));
    asked = claimToolCall(tool, named);
  }
  return asked.map(({ sessionKey, turnId }) => ({ conversation: sessionKey, call: callOf(turnId) }));
}

/**
 * Whose assistant asks: a ClawBox user's name, null for the owner, undefined
 * when that is not certain. On OpenClaw the box's plugin names the conversation
 * the tool was called in. Hermes calls tools without a session, so there, and
 * where the plugin did not run, it is whoever has a turn running: the asking
 * one always is. Only the owner's channels on Hermes have none that shows: with
 * a call of the owner's up, a user's turn there may not be the one that asks.
 */
export async function askerOf(named: unknown, authorization: string): Promise<string | null | undefined> {
  const conversation = provenConversation(named, authorization);
  if (conversation) return personOf(conversation);
  try {
    const { hermes, people } = await talking();
    if (people.length === 1) return hermes && people[0] !== null && hasOpenCall(null) ? undefined : people[0];
    return people.length === 0 && hermes ? null : undefined;
  } catch {
    return undefined;
  }
}

/** Everybody who has a turn running, once each. */
async function talking(): Promise<{ hermes: boolean; people: (string | null | undefined)[] }> {
  const hermes = (await getActiveHarness()) === "hermes";
  const keys = hermes
    ? liveTurnKeys().map((turn) => turn.sessionKey)
    : (await gatewayWsActiveSessions({ timeoutMs: ACTIVE_SESSIONS_MS })).sessionKeys;
  return { hermes, people: [...new Set(keys.map(personOf))] };
}

/** Whether a ClawBox user's assistant asks, though it may not be certain which user's: only users have a turn running. */
export async function askedByUser(named: unknown, authorization: string): Promise<boolean> {
  const conversation = provenConversation(named, authorization);
  if (conversation) return typeof personOf(conversation) === "string";
  try {
    const { people } = await talking();
    return people.length > 0 && people.every((person) => typeof person === "string");
  } catch {
    return false;
  }
}
