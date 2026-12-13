/**
 * The owner's per-user limits (src/lib/user-limits.ts), read and written on
 * the server, and who a request is limited as. SERVER ONLY.
 */

import { get, getKnown, set } from "@/lib/config-store";
import { createSerialLock } from "@/lib/serial-lock";
import { USER_LIMITS_KEY, mbToBytes, userLimitsFrom, type UserLimits } from "@/lib/user-limits";

/**
 * The limits in force. A store that cannot be read gives the defaults — never
 * "no limits": a damaged data/config.json must not lift them.
 */
export async function readUserLimits(): Promise<UserLimits> {
  try {
    return userLimitsFrom(await get(USER_LIMITS_KEY));
  } catch {
    return userLimitsFrom(undefined);
  }
}

const withLimitsLock = createSerialLock();

/** Change some limits (already validated by `userLimitsPatch`); the limits now in force. */
export async function writeUserLimits(patch: Partial<UserLimits>): Promise<UserLimits> {
  return withLimitsLock(async () => {
    const { value, known } = await getKnown(USER_LIMITS_KEY);
    if (!known) throw new Error("the settings store could not be read");
    const next = { ...userLimitsFrom(value), ...patch };
    await set(USER_LIMITS_KEY, next);
    return next;
  });
}

/** A user's upload ceiling in bytes, or null for none of ours. */
export function uploadLimitBytes(limits: UserLimits): number | null {
  return mbToBytes(limits.uploadMaxMb);
}

/** A user's home quota in bytes, or null for none. */
export function homeQuotaBytes(limits: UserLimits): number | null {
  return mbToBytes(limits.homeQuotaMb);
}
