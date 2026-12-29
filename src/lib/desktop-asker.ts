/**
 * Whose desktop a tool call is about (TASK-4062). Server-only.
 *
 * Neither runtime tells a ClawBox tool which person's turn called it, and one
 * person's words must never move another's desktop. A box with one person is
 * the owner's. On an organisation box too: a member of staff's assistant has no
 * ClawBox tools (config/org-staff-policy.json). On a home box with more people
 * the turns that run at this moment say who is talking
 * (`gatewayWsActiveSessions`, which has the same question to answer), and two
 * people at once are an answer nobody can give: `null`. A turn just stopped
 * counts as one more person: both runtimes call it over at once, while a tool
 * call it had made can still arrive.
 */

import { chatKeyUser } from "@/lib/chat-scope";
import { getKnown } from "@/lib/config-store";
import { getActiveHarness } from "@/lib/harness";
import { readOrgMode } from "@/lib/org-mode-server";
import { ownerUsername } from "@/lib/owner-username";
import { parseUserRegistry, USERS_CONFIG_KEY } from "@/lib/session-identity";

const TURNS_TIMEOUT_MS = 3_000;

/** `user: null` is the owner, as in chat-scope.ts. */
export async function whoAsks(): Promise<{ user: string | null } | null> {
  const owner = { user: null };
  try {
    if (await readOrgMode()) return owner;
    // A list that could not be read is not a box with one person.
    const { value, known } = await getKnown(USERS_CONFIG_KEY);
    if (known && parseUserRegistry(value, ownerUsername()).length === 0) return owner;
    let keys: string[];
    let stopped: string[];
    if ((await getActiveHarness()) === "hermes") {
      const turns = await import("@/lib/harness/hermes-live-turn");
      keys = turns.liveTurnKeys().map((turn) => turn.sessionKey);
      stopped = turns.stoppedTurnKeys();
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
