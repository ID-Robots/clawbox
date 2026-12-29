import crypto from "crypto";
import { chatKeyUser } from "@/lib/chat-scope";
import { getActiveHarness } from "@/lib/harness";
import { liveTurnKeys, turnsCalling } from "@/lib/harness/hermes-live-turn";
import { gatewayWsActiveSessions } from "@/lib/openclaw-gateway-ws";
import { hasOpenCall } from "./open-calls";

/** Whose assistant it is that uses `call_end`, `call_ring` or `call_state`: every person of the box has the same one. */

/** The gateway answers in well under a second; the tool waits for this route. */
const ACTIVE_SESSIONS_MS = 2_500;
/** Hermes says a tool begins before it calls it, on another connection: long enough for that word to be read. */
const SAID_LATE_MS = 250;
const saidLate = () => new Promise((resolve) => setTimeout(resolve, SAID_LATE_MS));
/** `call_state` as Hermes names it: `mcp__clawbox__call_state`. */
export const CALL_STATE_TOOL = /(?:^|_)call_state$/;

/**
 * The conversation OpenClaw's plugin named (`signedConversation` in
 * clawbox-local-lean), proven with the assistant's bearer (`authorization`); null for a name
 * without that proof, which only the model can have written.
 */
export function provenConversation(named: unknown, authorization: string): string | null {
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
  if (now.length > 0) return now;
  await saidLate();
  return turnsCalling(tool);
}

/**
 * With several people's turns running on Hermes, whose has a tool named like
 * `tool` out right now, by Hermes' own word (`turnsCalling`); undefined for
 * nobody's, and for more than one person's. Only for a caller that IS such a
 * tool: of any other it says nothing.
 */
export async function hermesCaller(tool: RegExp): Promise<string | null | undefined> {
  // Another person's can be out while the word on the asking one's is still on its way.
  await saidLate();
  const calling = turnsCalling(tool);
  const people = [...new Set(calling.map(chatKeyUser))];
  // A stopped turn's late call does nothing, whatever else that person has running.
  return people.length === 1 && liveTurnKeys().some((turn) => calling.includes(turn.sessionKey)) ? people[0] : undefined;
}

/**
 * Whose assistant asks: a ClawBox user's name, null for the owner, undefined
 * when that is not certain. On OpenClaw the box's plugin names the conversation
 * the tool was called in. Hermes calls tools without a session, so there, and
 * where the plugin did not run, it is whoever has a turn running: the asking
 * one always is. Of several people on Hermes it is the one with `tool` out, for
 * a caller that names one: that rests on Hermes' word coming in time and is no
 * proof, so `call_end`, which could end another person's call, does not. Only the
 * owner's channels on Hermes have none that shows: with a call of the owner's
 * up, a user's turn there may not be the one that asks.
 */
export async function askerOf(named: unknown, authorization: string, tool?: RegExp): Promise<string | null | undefined> {
  const conversation = provenConversation(named, authorization);
  if (conversation) return personOf(conversation);
  try {
    const { hermes, people } = await talking();
    if (people.length === 1) return hermes && people[0] !== null && hasOpenCall(null) ? undefined : people[0];
    if (people.length > 1 && hermes && tool) return await hermesCaller(tool);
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
