import { pageAnswer, refusal, refuseUnlessOwnerPage } from "@/lib/connections/page-routes";
import { slackStatus, startSlack } from "@/lib/connections/slack";
import { slackConnectOAuth } from "@/lib/oauth-config";

export const dynamic = "force-dynamic";

/** Start a Slack sign-in: the answer carries `url`, Slack's own page for the owner's browser. The page's Origin is where the relay sends that browser back to. */
export async function POST(req: Request) {
  const denied = await refuseUnlessOwnerPage(req);
  if (denied) return denied;
  const config = slackConnectOAuth();
  if (!config) return refusal("not_configured", "ClawBox's Slack sign-in is not set up on this box.", 404);
  const started = await startSlack(config, req.headers.get("origin")?.trim() ?? "");
  if (started === "already_connected") return refusal("already_connected", "A Slack account is already connected. Disconnect it first.", 409);
  const status = await slackStatus(config);
  return typeof started === "object" ? pageAnswer(status, started) : pageAnswer(status, { problem: started }, 400);
}
