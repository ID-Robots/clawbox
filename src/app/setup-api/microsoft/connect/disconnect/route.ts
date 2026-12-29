import { disconnectMicrosoft, microsoftStatus } from "@/lib/connections/microsoft";
import { pageAnswer, refuseUnlessOwnerPage } from "@/lib/connections/page-routes";
import { microsoftConnectOAuth } from "@/lib/oauth-config";

export const dynamic = "force-dynamic";

/** Forget the Microsoft account, or the sign-in under way. Also when the client id is gone. */
export async function POST(req: Request) {
  const denied = await refuseUnlessOwnerPage(req);
  if (denied) return denied;
  await disconnectMicrosoft();
  return pageAnswer(await microsoftStatus(microsoftConnectOAuth()));
}
