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
 *
 * `?surface=update` is that window's own ask (Settings -> System Update):
 * there a trial box sees what is really available too.
 */
export async function GET(request: Request) {
  try {
    const url = new URL(request.url);
    if (url.searchParams.get("force") === "1") invalidateVersionCache();
    const versions = await getVersionInfo();
    // A trial is never offered an update unasked (TASK-3117): the desktop's
    // notice and every other surface read none. It still updates in place
    // from Settings -> System Update (TASK-3179), which is told the truth.
    if (url.searchParams.get("surface") !== "update" && (await isTrialBox())) {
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
