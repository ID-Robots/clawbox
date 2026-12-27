export const dynamic = "force-dynamic";

import { NextResponse } from "next/server";
import { execFile } from "child_process";
import { promisify } from "util";
import path from "@/lib/runtime-path";
import {
  getEditionSource, setActiveHarness, isHarness, harnessHealthy, isSingleHarnessEdition, type Harness,
} from "@/lib/harness";
import { refreshHarnessToolsIfSwitched } from "@/lib/harness-mcp-refresh";
import { CONFIG_ROOT, get } from "@/lib/config-store";
import { retireOnboardingRitual } from "@/lib/language-persona";
import { localAiTransitionMark, withLocalAiTransitionLock } from "@/lib/local-ai-transition-lock";
import { isSameOriginRequest } from "@/lib/same-origin";

const exec = promisify(execFile);

// Switch the active agent harness (openclaw | hermes) and refresh the shared
// identity into it. Providers/OAuth are per-harness and untouched here.
/**
 * OpenClaw's Local-only mode moved OpenClaw's model, not Hermes', and its cloud
 * AI lock would stay on there (TASK-4000): the edition swap's rule. The mode is
 * stored at the end of its switch, so one still running counts, except to a
 * caller that holds the transition lock itself (`switching`).
 */
async function localOnlyRefusal(harness: Harness, switching = false): Promise<NextResponse | null> {
  if (harness !== "hermes") return null;
  if (!switching && localAiTransitionMark().running) {
    return NextResponse.json(
      { error: "Settings → AI → AI on this box is still applying a change. Wait for it to finish before changing the harness.", code: "local_ai_changing" },
      { status: 409 },
    );
  }
  if (!(await get("local_only_mode"))) return null;
  return NextResponse.json(
    { error: "Turn off Local-only mode in Settings → AI → AI on this box before changing the harness.", code: "local_only_mode" },
    { status: 409 },
  );
}

export async function POST(request: Request) {
  if (!isSameOriginRequest(request)) {
    return NextResponse.json({ error: "This can only be done from this ClawBox's own pages.", code: "cross_origin" }, { status: 403 });
  }
  // Locked device (single-harness edition, or dual without a valid premium
  // license): switching is disabled at the API too, not just hidden in the UI.
  // Read ONCE and threaded into the persist below: between this gate and that
  // write the route runs a 60-second identity sync, and a second read landing
  // in `install.sh`'s rewrite of the edition lock would refuse a switch this
  // gate has already allowed — after the sync had run.
  const { edition } = getEditionSource();
  if (isSingleHarnessEdition(edition)) {
    return NextResponse.json(
      { error: "Harness switching is not available on this device." },
      { status: 403 },
    );
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return NextResponse.json({ error: "Expected a JSON object" }, { status: 400 });
  }

  const harness = (body as { harness?: unknown }).harness;
  if (!isHarness(harness)) {
    return NextResponse.json(
      { error: "harness must be 'openclaw' or 'hermes'" },
      { status: 400 },
    );
  }

  // Don't switch to a harness that isn't actually available on this device (the
  // UI disables it, but the API must enforce it too).
  if (!(await harnessHealthy(harness))) {
    return NextResponse.json(
      { error: `${harness} is not available on this device` },
      { status: 409 },
    );
  }

  const refused = await localOnlyRefusal(harness);
  if (refused) return refused;

  // Propagate the canonical identity to both harnesses (OpenClaw real copies +
  // gateway refresh; on Hermes the symlinks ARE the sync — there is no recall
  // index to rebuild, whatever this comment used to say) BEFORE flipping the
  // active one, so we
  // never complete a switch that leaves the selected harness without its shared
  // identity. If the sync fails, the harness is NOT switched.
  try {
    // Pass the target harness so the sync only bounces the OpenClaw gateway
    // when OpenClaw is the harness being switched to — bouncing it on a switch
    // to Hermes would leave OpenClaw briefly unreachable and reject switching
    // back.
    await exec("bash", [path.join(CONFIG_ROOT, "scripts", "clawbox-identity-sync.sh"), harness], {
      timeout: 60_000,
    });
  } catch (err) {
    console.error("[harness/select] identity sync failed; not switching:", err instanceof Error ? err.message : err);
    return NextResponse.json(
      { error: "Identity synchronization failed; harness not switched." },
      { status: 502 },
    );
  }

  // Persist the selection. Identity is already synced, so on a persistence
  // failure the device is in an uncertain state (synced but maybe not flipped);
  // return the JSON error contract and tell the client to re-read status rather
  // than letting a framework-generated 500 leak through.
  // The harness this call REPLACED, answered by the write itself, so the refresh
  // below can tell a real flip from a re-select of the one already running.
  //
  // It has to come from the persist rather than from a read of our own: a read
  // would sit above the identity sync and its 60 s budget, and two switches in
  // opposite directions inside that window both see the same predecessor — the
  // second persists its harness, concludes nothing moved, and leaves the box on
  // one harness with the agent's whole tool list built for the other.
  let previous: Harness;
  try {
    // Asked again, in turn with the mode's switch: it can have gone on during the sync.
    const persist = async () => (await localOnlyRefusal(harness, true)) ?? (await setActiveHarness(harness, edition));
    const persisted = await (harness === "hermes" ? withLocalAiTransitionLock(persist) : persist());
    if (typeof persisted !== "string") return persisted;
    previous = persisted;
  } catch (err) {
    console.error("[harness/select] failed to persist active harness:", err instanceof Error ? err.message : err);
    return NextResponse.json(
      { error: "Failed to persist the active harness; reload harness status.", reloadStatus: true },
      { status: 500 },
    );
  }
  // A set-up box runs no first-conversation ritual (TASK-1528), and the
  // retirement holds off while Hermes is in play. The identity sync above
  // restarted the gateway BEFORE this persist, so its ExecStartPre still read
  // Hermes as active and left the workspace alone; do it now rather than leave
  // the owner's first message to the ritual until the next heartbeat.
  if (harness === "openclaw") await retireOnboardingRitual();
  // The agent's own tool list is built from a startup probe of which harness is
  // active, and nothing here bounces it — so ask the harness to rebuild it. Best
  // effort, after the write: see harness-mcp-refresh.ts for why it is the whole
  // MCP reload and not a poll in the two handlers whose answer is visible.
  await refreshHarnessToolsIfSwitched(previous, harness);
  return NextResponse.json({ success: true, active: harness });
}
