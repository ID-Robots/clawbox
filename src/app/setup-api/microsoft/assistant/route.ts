import { answerAssistant } from "@/lib/connections/assistant";
import { MICROSOFT_ACTIONS } from "@/lib/connections/microsoft-actions";

export const dynamic = "force-dynamic";

/** The assistant's `microsoft_*` tools (mcp/tools/connections.ts), for the owner only. */
export const POST = (request: Request) => answerAssistant(request, "microsoft", MICROSOFT_ACTIONS);
