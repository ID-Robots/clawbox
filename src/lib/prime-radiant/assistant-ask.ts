/**
 * How a night asks the box's assistant (assistant-batch.ts): one turn on
 * either edition, in a session of its own that no person reads. Handed to the
 * pass by who starts it (the scheduler and the Run now route), never a default
 * of the pass itself, so a pass in a test cannot reach a real assistant.
 *
 * SERVER ONLY.
 */

import type { AskAssistant } from "./assistant-batch";
import { stubEnabled } from "./flash-client";

/** The session's name: `agent:<main agent>:prime-radiant` on OpenClaw, the transcript `prime-radiant` on Hermes. */
export const ASSISTANT_SESSION = "prime-radiant";

export const askBoxAssistant: AskAssistant = async (message, idempotencyKey) => {
  // The end-to-end harness: no call leaves the machine, and the stand-in takes what it is given.
  if (stubEnabled()) return true;
  const { askAssistantInOwnSession } = await import("@/lib/coding-agent-notify");
  return askAssistantInOwnSession(ASSISTANT_SESSION, { message, display: message.split("\n")[0] }, idempotencyKey);
};
