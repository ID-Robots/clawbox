import { answerAssistant } from "@/lib/connections/assistant";
import { SLACK_ACTIONS } from "@/lib/connections/slack-actions";

export const dynamic = "force-dynamic";

/** The assistant's `slack_*` tools (mcp/tools/connections.ts), for the owner only. */
export const POST = (request: Request) => answerAssistant(request, "slack", SLACK_ACTIONS);
