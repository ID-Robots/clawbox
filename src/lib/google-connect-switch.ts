import { googleConnectOAuth } from "@/lib/oauth-config";

/**
 * The feature flag of the Google card in Settings → Connections. OFF by
 * default: ClawBox's own Google client is not ready, so nothing shows or offers
 * the card. A box that has that client, or an account connected with it, keeps
 * the card whatever the flag says (`shown` in google-connect.ts), so nobody
 * loses Disconnect. No other Google sign-in reads this.
 */
export const GOOGLE_CONNECT_ENABLED_ENV = "CLAWBOX_GOOGLE_CONNECT_ENABLED";

type Env = Record<string, string | undefined>;

/** On only for exactly `1`, so a stray value keeps the card away. */
export function googleConnectEnabled(env: Env = process.env): boolean {
  return (env[GOOGLE_CONNECT_ENABLED_ENV] ?? "").trim() === "1";
}

/** Whether an owner who has not connected Google finds the card in Settings. */
export function googleConnectOffered(env: Env = process.env): boolean {
  return googleConnectEnabled(env) || googleConnectOAuth(env) !== null;
}
