/**
 * Whose desktop a tool call is about (TASK-4062). Server-only.
 *
 * One person's words must never move another's desktop. A box with one person
 * is the owner's. On an organisation box too: a member of staff's assistant has
 * no ClawBox tools (config/org-staff-policy.json). On a home box with more
 * people OpenClaw's plugin names the conversation the tool was called in (a
 * chat's or a live call's), so somebody else's chat running beside it changes
 * nothing (TASK-4107). Where it named none, and on Hermes, which calls a tool
 * without saying for whom, the turns that run at this moment say who is talking
 * (`gatewayWsActiveSessions`, which has the same question to answer). With
 * several people's running, Hermes' own word on which turn has a desktop tool
 * out decides; two people even then, and on OpenClaw, are an answer nobody can
 * give: `null`. A turn just stopped counts as one more person: both runtimes
 * call it over at once, while a tool call it had made can still arrive.
 */

import { hermesCaller, hermesCalling, personOf, provenConversation } from "@/lib/call/asker";
import { chatKeyUser } from "@/lib/chat-scope";
import { getKnown } from "@/lib/config-store";
import { getActiveHarness } from "@/lib/harness";
import { readOrgMode } from "@/lib/org-mode-server";
import { ownerUsername } from "@/lib/owner-username";
import { parseUserRegistry, USERS_CONFIG_KEY } from "@/lib/session-identity";

const TURNS_TIMEOUT_MS = 3_000;
/** The tools that reach a desktop this way, as a runtime names them: `mcp__clawbox__ui_open_app`. */
export const DESKTOP_TOOL = /(?:^|_)(?:ui_open_app|ui_desktop_(?:state|arrange)|clawdle_open|prime_radiant_window(?:_look)?)$/;

/**
 * Whose assistant asks, `user: null` the owner as in chat-scope.ts; null when
 * that cannot be told. `named` is the conversation OpenClaw's plugin put on the
 * call, believed only with its proof (`provenConversation`). `tool` is what the
 * asking tools are called: only of those does a tool out on Hermes tell.
 */
export async function whoAsks(named?: unknown, authorization = "", tool?: RegExp): Promise<{ user: string | null } | null> {
  const owner = { user: null };
  try {
    if (await readOrgMode()) return owner;
    // A list that could not be read is not a box with one person.
    const { value, known } = await getKnown(USERS_CONFIG_KEY);
    if (known && parseUserRegistry(value, ownerUsername()).length === 0) return owner;
    const conversation = provenConversation(named, authorization);
    const person = conversation ? personOf(conversation) : undefined;
    if (person !== undefined) return { user: person };
    let keys: string[];
    let stopped: string[];
    if ((await getActiveHarness()) === "hermes") {
      const turns = await import("@/lib/harness/hermes-live-turn");
      keys = turns.liveTurnKeys().map((turn) => turn.sessionKey);
      stopped = turns.stoppedTurnKeys();
      if (tool && new Set([...keys, ...stopped].map(chatKeyUser)).size > 1) {
        const caller = await hermesCaller(tool);
        if (caller !== undefined) return { user: caller };
      }
    } else {
      const gateway = await import("@/lib/openclaw-gateway-ws");
      // In this order: a turn stopped between the two is in the second.
      keys = (await gateway.gatewayWsActiveSessions({ timeoutMs: TURNS_TIMEOUT_MS })).sessionKeys;
      stopped = await gateway.gatewayWsStoppedSessions({ timeoutMs: TURNS_TIMEOUT_MS });
    }
    const people = [...new Set(keys.map(chatKeyUser))];
    // No turn of the desktop chat: a channel or a job asked, and those are the owner's.
    const user = people[0] ?? null;
    return people.length > 1 || stopped.some((key) => chatKeyUser(key) !== user) ? null : { user };
  } catch (err) {
    console.warn("[desktop] cannot tell whose turn is running:", err instanceof Error ? err.message : err);
    return null;
  }
}

/**
 * The conversation a tool call comes from, for the desktop that one is on: on
 * OpenClaw the one the plugin named, on Hermes each whose turn has such a tool
 * out, or the only one that has a turn when Hermes does not say. None: a
 * channel or a job asks, or it cannot be told.
 */
export async function askedIn(named: unknown, authorization: string, tool: RegExp): Promise<string[]> {
  try {
    const conversation = provenConversation(named, authorization);
    if (conversation) return [conversation];
    if ((await getActiveHarness()) !== "hermes") return [];
    const calling = await hermesCalling(tool);
    if (calling.length > 0) return calling;
    const { liveTurnKeys } = await import("@/lib/harness/hermes-live-turn");
    const running = [...new Set(liveTurnKeys().map((turn) => turn.sessionKey))];
    return running.length === 1 ? running : [];
  } catch (err) {
    console.warn("[desktop] cannot tell which chat asks:", err instanceof Error ? err.message : err);
    return [];
  }
}
