import { callbackPage } from "@/lib/connections/callback-page";
import { finishMicrosoft } from "@/lib/connections/microsoft";
import { microsoftConnectOAuth } from "@/lib/oauth-config";
import { requireSession } from "@/lib/route-auth";

export const dynamic = "force-dynamic";

/** Where the clawbox.com relay sends the browser after Microsoft's page, with Microsoft's query unchanged. Bound to the sign-in the owner started as Slack's callback is. */
export async function GET(req: Request) {
  const denied = await requireSession(req, { ownerOnly: true });
  if (denied) return denied;
  const config = microsoftConnectOAuth();
  return callbackPage(req, "microsoft", config ? await finishMicrosoft(config, new URL(req.url).searchParams) : "app_setup");
}
