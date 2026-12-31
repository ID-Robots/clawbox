import { microsoftStatus, startMicrosoft } from "@/lib/connections/microsoft";
import { pageAnswer, refusal, refuseUnlessOwnerPage } from "@/lib/connections/page-routes";
import { microsoftConnectOAuth } from "@/lib/oauth-config";

export const dynamic = "force-dynamic";

/** Start a Microsoft sign-in: the answer carries `url`, Microsoft's own page for the owner's browser, or, where the relay cannot send that browser back to the page's Origin, the code the owner types on Microsoft's page. */
export async function POST(req: Request) {
  const denied = await refuseUnlessOwnerPage(req);
  if (denied) return denied;
  const config = microsoftConnectOAuth();
  if (!config) return refusal("not_configured", "ClawBox's Microsoft sign-in is not set up on this box.", 404);
  const started = await startMicrosoft(config, req.headers.get("origin")?.trim() ?? "");
  if (started === "already_connected") return refusal("already_connected", "A Microsoft account is already connected. Disconnect it first.", 409);
  const status = await microsoftStatus(config);
  return typeof started === "object" ? pageAnswer(status, started) : pageAnswer(status, { problem: started }, 502);
}
