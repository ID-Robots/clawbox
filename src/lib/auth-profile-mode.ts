/**
 * What an `auth.profiles` entry's `mode` says about the credential behind it.
 *
 * Its own module, with no imports, so the speech-to-text preference
 * (stt-preference.ts) can ask the same question subscription-surface.ts asks
 * without loading that module's config-store and surface tables.
 * gateway-pre-start.sh carries a copy of the mode set
 * (`CLAWBOX_KEY_PROFILE_MODES`); keep the two in step.
 */

/** Auth-profile modes that mean "this provider has a bearer key of its own". */
const KEY_MODES: ReadonlySet<string> = new Set(["token", "api_key", "api-key"]);

/**
 * Does this auth profile carry a key/token of its own (as opposed to OAuth)?
 * Exported because the chat route asks the same question of the openai
 * profiles and had its own hard-coded copy of the mode set.
 */
export function isKeyModeProfile(entry: { mode?: string } | undefined): boolean {
  return typeof entry?.mode === "string" && KEY_MODES.has(entry.mode.trim().toLowerCase());
}

/**
 * A Claude account of the box's own Anthropic account list, as the gateway
 * holds it (TASK-3422): `anthropic:clawbox-<account id>`, which
 * src/lib/anthropic-gateway.ts pastes for list accounts of kind `oauth` ONLY —
 * never an API key or the Terminal's `claude` sign-in — and keeps renewed. Its
 * mode reads `token` because core must never refresh it (the list is the one
 * holder of the refresh token); what it carries is a Claude SUBSCRIPTION
 * sign-in, so a reader asking "subscription or API key?" reads it as a sign-in.
 * What core stores, and the mode, stay as they are.
 */
const ACCOUNT_LIST_BEARER_ID = /^anthropic:clawbox-[0-9a-f]{8}$/;

export function isAccountListBearerProfile(profileKey: string, entry?: { mode?: string }): boolean {
  if (!ACCOUNT_LIST_BEARER_ID.test(profileKey)) return false;
  return entry?.mode === undefined || (typeof entry.mode === "string" && entry.mode.trim().toLowerCase() === "token");
}
