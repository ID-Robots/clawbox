/**
 * The browser side of a trial VM (TASK-3117, docs/agents/trial-vm.md).
 *
 * `/trial-login` leaves two plain cookies beside the session: `clawbox_trial`
 * (this browser was signed in by the trial link) and, for ten minutes,
 * `clawbox_trial_journey` (its first desktop has not been reported yet). Both
 * carry nothing but "1". Without them nothing here asks the box anything, so a
 * physical box's desktop makes no request it did not make before.
 */

export const TRIAL_COOKIE = "clawbox_trial";
export const TRIAL_JOURNEY_COOKIE = "clawbox_trial_journey";
const PROMPTED_KEY = "clawbox-trial-password-prompted";

function hasCookie(name: string): boolean {
  if (typeof document === "undefined") return false;
  return document.cookie.split(";").some((pair) => pair.split("=")[0].trim() === name);
}

function dropCookie(name: string): void {
  if (typeof document !== "undefined") document.cookie = `${name}=; Max-Age=0; Path=/; SameSite=Lax`;
}

/**
 * Has the trial's owner still to choose a password of their own? Asked only in
 * a browser the trial link signed in; once the answer is no, the cookie goes
 * and the box is not asked again.
 */
export async function fetchTrialPasswordPending(): Promise<boolean> {
  if (!hasCookie(TRIAL_COOKIE)) return false;
  try {
    const res = await fetch("/setup-api/trial", { cache: "no-store" });
    if (!res.ok) return false;
    const body = await res.json() as { passwordPending?: unknown };
    if (body?.passwordPending === true) return true;
    dropCookie(TRIAL_COOKIE);
    return false;
  } catch {
    return false;
  }
}

/**
 * The desktop's first render: the portal's "desktop" journey event (once, best
 * effort, never awaited), then whether the owner still has to choose a password.
 */
export async function trialDesktopFirstRender(): Promise<boolean> {
  if (!hasCookie(TRIAL_COOKIE)) return false;
  if (hasCookie(TRIAL_JOURNEY_COOKIE)) {
    dropCookie(TRIAL_JOURNEY_COOKIE);
    void fetch("/setup-api/trial/journey", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ event: "desktop" }),
      keepalive: true,
    }).catch(() => undefined);
  }
  return fetchTrialPasswordPending();
}

/** True the first time in a browser session: the desktop prompts for a password once per session. */
export function claimTrialPasswordPrompt(): boolean {
  try {
    if (sessionStorage.getItem(PROMPTED_KEY)) return false;
    sessionStorage.setItem(PROMPTED_KEY, "1");
  } catch {
    // No storage: prompt anyway.
  }
  return true;
}
