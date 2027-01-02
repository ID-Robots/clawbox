/**
 * The feature flag of the wake phrase. OFF by default: nothing shows it,
 * listens for it or answers for it. Recordings already on a box stay where
 * they are.
 */
export const WAKE_WORD_ENABLED_ENV = "CLAWBOX_WAKE_WORD_ENABLED";

/** On only for exactly `1`, so a stray value keeps it away. */
export function wakeWordEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return (env[WAKE_WORD_ENABLED_ENV] ?? "").trim() === "1";
}
