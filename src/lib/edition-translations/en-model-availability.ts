/**
 * What the chat says when a model cannot run on the owner's own account: a
 * provider answered with a rate limit of ZERO (no API credit or quota for that
 * model yet — xAI's "Requests per Minute (actual/limit): 0/0"), or no longer
 * offers the model. Read by src/lib/chat-error-text.ts (the failed turn's
 * sentence) and src/lib/model-fallback-chat.ts (the line that says which model
 * the chat moved to).
 *
 * {model} and {fallback} are model names as the picker shows them, {provider}
 * the company ("xAI") — or, on the one-click switch and the lines after it,
 * the picker row of ANOTHER provider ("ChatGPT") — and {console} where that
 * provider takes API credit ("console.x.ai"). `AccountNoQuota` is the one calm
 * notice when no model of the provider runs on the account at all.
 */
export const modelAvailabilityEn: Record<string, string> = {
  "chat.modelUnavailableNoQuota":
    "That message did not go through — {model} is not available on this {provider} account: its rate limit is 0, so there is no API credit or quota for it yet. Pick another model in the header, or add credit at {console}, then send it again.",
  "chat.modelUnavailablePlanLimitWeekly": "That message did not go through — {model} has reached its weekly limit with {provider}.",
  "chat.modelUnavailablePlanLimitFiveHour": "That message did not go through — {model} has reached its 5-hour limit with {provider}.",
  "chat.modelUnavailablePlanLimitUsage": "That message did not go through — {model} has reached its usage limit with {provider}.",
  "chat.modelUnavailablePlanLimitSwitch": "To carry on now, pick another model in the chat header, or another provider in Settings, under AI.",
  "chat.modelUnavailableZeroQuota":
    "{model} is not available on this {provider} account — its rate limit is 0 (no API credit or quota for it yet).",
  "chat.modelUnavailableNotFound": "{provider} no longer offers {model} to this account.",
  "chat.modelUnavailableResent": "Switched the chat to {fallback} and sent your message again.",
  "chat.modelUnavailableSwitched": "Switched the chat to {fallback} — send your message again.",
  "chat.modelUnavailableSwitching": "Moving the chat to {fallback} and sending your message again.",
  "chat.modelUnavailablePick": "Pick {fallback} in the chat header and send your message again.",
  "chat.modelUnavailableNone": "No other {provider} model is available on this account — pick another provider in the chat header.",
  "chat.modelUnavailableAddCredit": "To use {model}, add credit at {console}.",
  "chat.modelUnavailableAccountNoQuota": "Your {provider} account has no API quota right now ({provider} sets it by your spend). Add credit at {console}, or switch provider.",
  "chat.modelUnavailableOpenProviders": "Settings → AI",
  "chat.modelUnavailableClawaiSignIn": "Sign in to ClawBox AI again",
  "chat.modelUnavailableClawaiRefused": "That message did not go through — ClawBox AI is not accepting this box's sign-in any more. Sign in to ClawBox AI again in Settings, under AI, then send it again.",
  "chat.modelUnavailableSwitchTo": "Switch to {provider}",
  "chat.modelUnavailableSwitchedTo": "Switched the chat to {provider} — send your message again.",
  "chat.modelUnavailableSwitchFailed": "Could not switch the chat to {provider} — try again, or pick it in Settings → AI.",
};
