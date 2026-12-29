import { microsoftStatus, pollMicrosoft } from "@/lib/connections/microsoft";
import { pageAnswer, refusal, refuseUnlessOwnerPage } from "@/lib/connections/page-routes";
import { microsoftConnectOAuth } from "@/lib/oauth-config";

export const dynamic = "force-dynamic";

/** Has the owner signed in at Microsoft? Asked by the page while it shows the code; Microsoft is asked no more often than it allows. */
export async function POST(req: Request) {
  const denied = await refuseUnlessOwnerPage(req);
  if (denied) return denied;
  const config = microsoftConnectOAuth();
  if (!config) return refusal("not_configured", "ClawBox's Microsoft sign-in is not set up on this box.", 404);
  const outcome = await pollMicrosoft(config);
  const status = await microsoftStatus(config);
  return pageAnswer(status, outcome && outcome !== "connected" ? { problem: outcome } : {});
}
