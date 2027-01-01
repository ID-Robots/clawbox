/**
 * The feature flag of the wake phrase. OFF by default: no voice model may ship
 * with ClawBox yet, so nothing shows it, listens for it or answers for it.
 * Recordings and models already on a box stay where they are.
 */
export const WAKE_WORD_ENABLED_ENV = "CLAWBOX_WAKE_WORD_ENABLED";

/** On only for exactly `1`, so a stray value keeps it away. */
export function wakeWordEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return (env[WAKE_WORD_ENABLED_ENV] ?? "").trim() === "1";
}
