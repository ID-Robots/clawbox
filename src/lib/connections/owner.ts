import { askerOf, provenConversation } from "@/lib/call/asker";
import { getKnown } from "@/lib/config-store";
import { whoAsks } from "@/lib/desktop-asker";
import { getActiveHarness } from "@/lib/harness";
import { liveTurnKeys } from "@/lib/harness/hermes-live-turn";
import { readOrgMode } from "@/lib/org-mode-server";
import { ownerUsername } from "@/lib/owner-username";
import { parseUserRegistry, USERS_CONFIG_KEY } from "@/lib/session-identity";

/**
 * Does the owner ask, through their assistant? (TASK-3709.) The accounts in
 * Settings → Connections are the owner's alone, and every person of a home box
 * talks to the same assistant, with the same bearer. A box with one person is
 * the owner's. With more, OpenClaw's plugin names the conversation the tool was
 * called in (`askerOf`), and a run that names nobody (a schedule, a sub-agent)
 * is refused: it may be another person's. Hermes gives a tool no conversation,
 * so there it is whoever has a turn running: two people at once are a no, and so
 * is nobody, which may be a schedule another person made. A guest in a channel
 * (`isGuest` in the plugin) is nobody's owner, on a box with one person too.
 */
export async function ownerAsks(conversation: unknown, authorization: string): Promise<boolean> {
  if (provenConversation(conversation, authorization) === "guest") return false;
  // A list that could not be read is not a box with one person.
  const { value, known } = await getKnown(USERS_CONFIG_KEY);
  if (known && parseUserRegistry(value, ownerUsername()).length === 0) return true;
  // On an organisation box a member of staff's assistant has no ClawBox tools (config/org-staff-policy.json).
  if ((await getActiveHarness()) === "hermes") return (await whoAsks())?.user === null && (liveTurnKeys().length > 0 || (await readOrgMode()));
  const asker = await askerOf(conversation, authorization);
  return asker === null || (asker === undefined && (await readOrgMode()));
}
