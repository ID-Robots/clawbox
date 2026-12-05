import { NextResponse } from "next/server";
import { getVersionInfo, invalidateVersionCache } from "@/lib/updater";
import { isTrialBox } from "@/lib/trial";

export const dynamic = "force-dynamic";

/**
 * Lightweight endpoint that always reports current/target versions for both
 * ClawBox and OpenClaw, regardless of update phase. Used by the desktop to
 * surface a "new version available" notification — the existing /update/status
 * route omits version info once `update_completed` has been persisted.
 *
 * Pass `?force=1` to bypass the 60s in-process cache; the System Update
 * window does this on open and on the "Check for updates" button so the user
 * doesn't see a stale "Up to date" while a newer release is sitting on origin.
 */
export async function GET(request: Request) {
  try {
    const url = new URL(request.url);
    if (url.searchParams.get("force") === "1") invalidateVersionCache();
    const versions = await getVersionInfo();
    // A trial VM is never updated in place: the trial pool rolls out new
    // images, so nothing on it offers an update (TASK-3117).
    if (await isTrialBox()) {
      const none = <T extends { current: string | null }>(c: T): T => ({ ...c, target: c.current, updateAvailable: false });
      return NextResponse.json({
        ...versions,
        clawbox: none(versions.clawbox),
        openclaw: none(versions.openclaw),
        ...(versions.hermes ? { hermes: none(versions.hermes) } : {}),
      });
    }
    return NextResponse.json(versions);
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to read versions" },
      { status: 500 },
    );
  }
}
