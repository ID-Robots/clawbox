export const PORTAL_LOGIN_URL = "https://clawbox.com/portal";
export const PORTAL_SUBSCRIBE_URL = `${PORTAL_LOGIN_URL}/subscribe`;
// Logged-in landing where Free users generate manual ClawBox AI tokens
// and where the device-side upgrade CTAs send users. Same URL the
// portal's auto-tier 400 message points at.
export const PORTAL_DASHBOARD_URL = `${PORTAL_LOGIN_URL}/dashboard`;
/** Where "Get the full ClawBox" and the real-ClawBox-only pop-up's "Get ClawBox" go. */
export const CLAWBOX_BUY_URL = "https://clawbox.com/buy/clawbox";
// The portal refuses a Free account with no verified card with code
// `free_plan_not_activated` (TASK-3020); this is the box's line for it,
// shown with a link to PORTAL_DASHBOARD_URL.
export const FREE_PLAN_NOT_ACTIVATED_TEXT = "Free ClawBox AI needs a verified payment card in your ClawBox portal. Nothing is charged.";
// The same line in the owner's language (src/lib/edition-translations/en-paid-gate.ts).
export const FREE_PLAN_NOT_ACTIVATED_KEY = "paidGate.freePlanNeedsCard";
// The same refusal inside the Android app: no payment card, no portal (src/lib/clawbox-app.ts).
export const ACCOUNT_NOT_ACTIVE_KEY = "inApp.accountNotActive";

export const FREE_PLAN_FEATURES = [
  "Standard daily usage",
  "Powered by DeepSeek",
  "Portal access",
] as const;

export const PRO_PLAN_FEATURES = [
  "5x more usage than Free",
  "Powered by DeepSeek",
  "Priority processing",
  "Email support",
] as const;

export const MAX_PLAN_FEATURES = [
  "Maximum usage",
  "Powered by DeepSeek",
  "1M token context window",
  "Highest priority",
  "Full support from real humans via call/meeting",
] as const;

export const MAX_PLAN_BONUSES = [
  "Free 3 months of Max with your ClawBox purchase",
] as const;

export const PURCHASE_EMAIL_NOTE =
  "Use the same email address as your ClawBox purchase to unlock the bonus.";
