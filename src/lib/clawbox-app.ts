/**
 * Is this page shown inside our Android app? (TASK-4053)
 *
 * The app's web view adds `ClawBoxApp/<version>` to its User-Agent. Google Play
 * wants an app's digital subscriptions sold through Play's own billing, so with
 * the mark the box offers no way to buy or change a plan, credits or a box: a
 * limit is still named, without a link, a price or where to buy. Without the
 * mark nothing changes.
 *
 * The server passes the request's header; the browser reads its own. Components
 * use `useInClawBoxApp` (./use-in-clawbox-app).
 */
export function isClawBoxAppAgent(userAgent: string | null | undefined): boolean {
  return /\bClawBoxApp\//.test(userAgent ?? "");
}

/** The browser's own answer. False on the server. */
export function inClawBoxApp(): boolean {
  // Not `window`: the MCP server type-checks this file too, without the DOM.
  return isClawBoxAppAgent((globalThis as { navigator?: { userAgent?: string } }).navigator?.userAgent);
}
