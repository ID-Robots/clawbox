import type { useSettledSessionUser } from "@/lib/use-session-user";

/** undefined: not known yet. null: the box did not say, which counts as the owner where nothing is at stake. */
export type SettledSessionUser = ReturnType<typeof useSettledSessionUser>;
