import { callbackPage } from "@/lib/connections/callback-page";
import { finishSlack } from "@/lib/connections/slack";
import { slackConnectOAuth } from "@/lib/oauth-config";
import { requireSession } from "@/lib/route-auth";

export const dynamic = "force-dynamic";

/**
 * Where the clawbox.com relay sends the browser after Slack's page, with
 * Slack's query unchanged (docs/agents/connections.md). It comes from another
 * site, so there is no Origin to check: the one-use state, the owner's session
 * and the PKCE verifier only this box has bind it to the sign-in the owner
 * started, as in Connect Google.
 */
export async function GET(req: Request) {
  const denied = await requireSession(req, { ownerOnly: true });
  if (denied) return denied;
  const config = slackConnectOAuth();
  return callbackPage(req, "slack", config ? await finishSlack(config, new URL(req.url).searchParams) : "app_setup");
}
