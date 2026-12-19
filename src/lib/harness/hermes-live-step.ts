/**
 * The raw step of a Hermes chat frame for the live-activity view: the status
 * line's text, or the tool's name. `status` and `tool` are the Hermes chat
 * route's own server-sent events (hermes-live-turn.ts `liveTurnActivity`), not
 * OpenClaw gateway events, so the comparison lives in a Hermes file, where
 * scripts/harness-contract reads it as Hermes code.
 */
export function hermesStepText(activity: { event: string; data: unknown } | null | undefined): unknown {
  if (!activity) return null;
  const data = activity.data && typeof activity.data === "object" && !Array.isArray(activity.data) ? (activity.data as Record<string, unknown>) : null;
  if (activity.event === "status") return data?.text;
  if (activity.event === "tool") return data?.name;
  return null;
}
