import { accountShown, pageAnswer, refuseUnlessOwnerPage } from "@/lib/connections/page-routes";
import { disconnectSlack, slackStatus } from "@/lib/connections/slack";
import { slackConnectOAuth } from "@/lib/oauth-config";

export const dynamic = "force-dynamic";

/** Forget the Slack account, or the sign-in under way, and end it at Slack. `revoked: false`: Slack did not confirm that. */
export async function POST(req: Request) {
  const denied = await refuseUnlessOwnerPage(req);
  if (denied) return denied;
  const account = await accountShown(req);
  if (account instanceof Response) return account;
  const config = slackConnectOAuth();
  const revoked = await disconnectSlack(config, account);
  const status = await slackStatus(config);
  return revoked === "another" ? pageAnswer(status, { problem: "failed" }, 409) : pageAnswer(status, revoked === null ? {} : { revoked });
}
