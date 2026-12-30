import type { ClawKeepMemoryStatus, MemoryRunState } from "@/lib/clawkeep-memory";
import type { PlanGate } from "@/lib/paid-plan-gate";

/** What the app knows about the feature, and what a save answers with. */
export interface MemoryShardSettingsState {
  enabled: boolean;
  setupComplete: boolean;
  /** Does this box's ClawBox AI plan cover Memory Shard, and which plan is on
   *  record? Optional: a server that predates the gate answers with none, and
   *  nothing is then drawn rather than a warning being invented. */
  planGate?: PlanGate;
}

/**
 * Is this actually a memory status?
 *
 * Load-bearing, and not defensive programming for its own sake: every e2e
 * ClawKeep test failed on this. Their mock answers any unrecognised
 * `/setup-api/*` path with `{}` and HTTP 200, `jsonOrError` accepted it, and
 * the first render then read `status.run.status` off `undefined` and threw —
 * taking the ENTIRE ClawKeep window down, backups and all, because one
 * subordinate panel got an answer it did not expect.
 *
 * The same thing happens in the field whenever this route answers something
 * else: an older build behind a proxy, a truncated response, a schema that
 * moves on. A panel is not allowed to cost the customer the app it lives in —
 * and now that the panel IS the app, the rule holds for its own window.
 */
export function isMemoryStatus(body: unknown): body is ClawKeepMemoryStatus {
  if (!body || typeof body !== "object") return false;
  const b = body as Partial<ClawKeepMemoryStatus>;
  return typeof b.health === "string"
    && typeof b.location === "string"
    && isRunState(b.run)
    && !!b.schedule && typeof b.schedule === "object" && typeof b.schedule.enabled === "boolean";
}

export function isRunState(value: unknown): value is MemoryRunState {
  return !!value && typeof value === "object" && typeof (value as Partial<MemoryRunState>).status === "string";
}

/**
 * The route names its failures in snake_case (`index_identity_mismatched`);
 * a translation key may only carry alphanumeric segments (the naming rule
 * `translations.test.ts` enforces), so the code is camel-cased before it is
 * pasted into one. Unknown codes still produce a key that resolves to
 * nothing, which is why every caller keeps the server's English as the floor.
 */
export function errorKeySuffix(code: string): string {
  return code.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());
}
