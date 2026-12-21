import { NextResponse } from "next/server";
import fs from "fs/promises";
import path from "@/lib/runtime-path";
import os from "os";
import { execFile } from "child_process";
import { promisify } from "util";
import { get, set } from "@/lib/config-store";
import { gatewayIsAbsent, restartGateway, setControlUiAllowedOrigins } from "@/lib/openclaw-config";
import { restartGatewayAnsweringEarly } from "@/lib/gateway-hot-apply";
import { GATEWAY_STOP_SETTLE_MS, gatewayStartBudgetMs, gatewayStartPhase, waitForGatewayStartBeforeStop } from "@/lib/gateway-start-guard";
import { gatewayRestartInFlight } from "@/lib/gateway-restart-tracker";
import { getReachableIpv4 } from "@/lib/system-info";
import { startRootStep } from "@/lib/root-step-runner";
import { isSameOriginRequest } from "@/lib/same-origin";

const execFileAsync = promisify(execFile);

export const dynamic = "force-dynamic";

const HOSTNAME_ENV_PATH = path.join(
  process.env.CLAWBOX_ROOT || "/home/clawbox/clawbox",
  "data",
  "hostname.env"
);

const DEFAULT_HOSTNAME = "clawbox";
const HOSTNAME_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

function normalize(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const trimmed = input.trim().toLowerCase().replace(/\.local$/, "");
  if (!HOSTNAME_RE.test(trimmed)) return null;
  return trimmed;
}

export async function GET() {
  const configured = (await get("hostname")) as string | undefined;
  const current = os.hostname();
  const hostname = configured || current || DEFAULT_HOSTNAME;
  const ipv4 = await getReachableIpv4();
  return NextResponse.json({
    hostname,
    current,
    fqdn: `${hostname}.local`,
    ipv4,
    default: DEFAULT_HOSTNAME,
  });
}

export async function POST(request: Request) {
  if (!isSameOriginRequest(request)) {
    return NextResponse.json({ error: "This can only be done from this ClawBox's own pages.", code: "cross_origin" }, { status: 403 });
  }
  let body: { hostname?: string };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const name = normalize(body.hostname);
  if (!name) {
    return NextResponse.json(
      {
        error:
          "Hostname must be 1-63 characters, lowercase letters, digits, or hyphens, and cannot start or end with a hyphen.",
      },
      { status: 400 }
    );
  }

  // Read BEFORE the write below replaces it. The wizard's Security step posts
  // the device name on every save, renamed or not, and so does every Settings
  // save that touches it — so "a POST arrived" is not "the name changed".
  const previous = await previousHostname();
  const changed = previous !== name;

  await set("hostname", name);
  await fs.mkdir(path.dirname(HOSTNAME_ENV_PATH), { recursive: true });
  await fs.writeFile(HOSTNAME_ENV_PATH, `HOSTNAME=${name}\n`, { mode: 0o600 });

  // Update OpenClaw gateway control-UI allowed origins so the chat / control
  // UI keeps working at http://<name>.local. Restart the gateway so it picks
  // up the new origin list. Both are best-effort: if either fails the
  // hostname change still proceeds (a reboot will reconcile).
  // Skipped entirely on Hermes. `setControlUiAllowedOrigins` ends in
  // `writeConfig`, which MKDIRs `~/.openclaw` and writes an
  // `openclaw.json` carrying a `gateway.controlUi.allowedOrigins` block —
  // manufacturing OpenClaw state on the one SKU whose defining property is not
  // having any, for a gateway that is removed and masked there and will never
  // read it. `restartGateway()` then no-ops. The hostname change itself is
  // unaffected either way, so this was never a false success — just litter,
  // and litter that makes `~/.openclaw` exist is the kind that misleads the
  // next person debugging an edition question.
  //
  // Hermes needs no equivalent of its own either — TASK-553 asked, and the
  // answer is no: neither Hermes nor its ClawBox proxy holds a list a rename
  // could invalidate. The reasoning and the proof are in
  // src/tests/unit/hermes-dashboard-proxy-renamed-host.test.ts.

  // Which half of the gateway leg failed, if either — the two need different
  // words, and one try around both would have blamed a gateway that was never
  // restarted for a failed origins write. `null` means nothing is outstanding:
  // both halves worked, or this edition has no gateway to have a leg at all.
  let gatewayGap: "origins" | "restart" | null = null;
  let gatewayRestarted = false;
  // A gateway that is starting (a fresh box's first start runs about a
  // minute on a board) holds this write until it is ready and then refuses
  // it, its pre-start having rewritten the file: the wizard sat on "Saving
  // the device name…" for 52 s to get a 502 (TASK-3533). Its pre-start builds
  // the allowed origins from data/hostname.env, written above, on every start,
  // so the name needs only a start after this save: a restart once this one
  // has settled — its pre-start, then the start itself — not waited for
  // here. None when another restart is in flight by then: it began after this
  // save (a start that has settled is not one), its pre-start reads the name,
  // and a second restart in a row would kill that pre-start. It settles 10 s
  // longer than the boot-time config repair waits, so that repair's restart
  // goes first and is seen; a key save's stopped window counts as one too.
  const starting = !gatewayIsAbsent() && ["pre-start", "starting"].includes(await gatewayStartPhase());
  if (starting && changed) {
    void (async () => {
      // `waitForGatewayStartBeforeStop` leaves the pre-start to its caller,
      // waited for as long as the unit lets it run: a memory-index rebuild
      // raises that well past 600 s, and a restart inside it throws it away.
      const preStartPolls = (await gatewayStartBudgetMs()) / 1_000;
      for (let i = 0; i < preStartPolls && (await gatewayStartPhase()) === "pre-start"; i++) {
        await new Promise((resolve) => setTimeout(resolve, 1_000));
      }
      await waitForGatewayStartBeforeStop({ settleMs: GATEWAY_STOP_SETTLE_MS + 10_000 });
      if (gatewayRestartInFlight()) return;
      await restartGateway({ awaitReady: false });
    })().catch((err) => console.warn("[hostname] Failed to restart the OpenClaw gateway after its start:", err));
  }
  if (!gatewayIsAbsent() && !starting) {
    let originsChanged = false;
    try {
      originsChanged = (await setControlUiAllowedOrigins(name)) === true;
    } catch (err) {
      console.warn("[hostname] Failed to update OpenClaw allowed origins:", err);
      gatewayGap = "origins";
    }
    // Only when there is a new origin list to pick up. Bouncing the gateway
    // onto the same config it already has would cost the owner a restart and
    // tell them nothing — and that is EVERY save of an unchanged name
    // (TASK-1198): the Security step re-posts the name it read, and each of
    // those used to take the assistant down mid-setup for a restart that loaded
    // nothing. A list the write DID change is still restarted for, renamed or
    // not: it is one the running gateway has never seen.
    if (!gatewayGap && (changed || originsChanged)) {
      try {
        // Answered once systemd has TAKEN the restart: the caller's next act
        // on a success is to REBOOT the box (SettingsApp posts
        // /setup-api/system/power), and the wizard does not even read this
        // response. Nor is the restart's own stop waited for: a gateway
        // stopped inside its own start-up — a fresh box's first one — drained
        // for 90 s and more while the wizard sat on "Saving the device name…"
        // (TASK-3533). A restart that is REFUSED is still reported.
        await restartGatewayAnsweringEarly();
        // Reported only once the restart call is over. One still in flight
        // when the early answer goes (held behind a key save's stopped window
        // or the gateway repair, or not yet handed to systemd) is not known to
        // be taken.
        gatewayRestarted = !gatewayRestartInFlight();
      } catch (err) {
        console.warn("[hostname] Failed to restart the OpenClaw gateway:", err);
        gatewayGap = "restart";
      }
    }
  }

    // Clear a previous failure first. clawbox-root-update@.service does not
    // set StartLimitIntervalSec=0, so a step that failed a few times hits
    // systemd's start limit and every later start is refused until something
    // resets it — which used to be nothing on this path. The chpasswd and
    // llamacpp hand-offs already did this; these did not. TASK-445.
  try {
    await startRootStep("set_hostname");
  } catch (err) {
    console.warn("[hostname] Failed to trigger set_hostname service:", err);
    return NextResponse.json(
      {
        error:
          err instanceof Error
            ? err.message
            : "Failed to apply hostname. It will be applied on next reboot.",
        hostname: name,
        fqdn: `${name}.local`,
      },
      { status: 500 }
    );
  }

  // The rename happened and the root step is running, so this is never an
  // error — but it is not a plain success either while the control UI is still
  // configured for the old name. 502 says a half is outstanding without
  // retracting the half that worked; SettingsApp reads it that way and still
  // reboots the box, which is what actually completes the rename.
  if (gatewayGap) {
    return NextResponse.json(
      {
        success: true,
        hostname: name,
        fqdn: `${name}.local`,
        gatewayRestarted: false,
        warning: gatewayGap === "origins"
          ? `Renamed, but the chat UI's allowed-origin list could not be updated — it reaches ${name}.local after the reboot.`
          : `Renamed, but the OpenClaw gateway could not be restarted — the chat UI reaches ${name}.local after the reboot.`,
      },
      { status: 502 },
    );
  }

  return NextResponse.json({
    success: true,
    hostname: name,
    fqdn: `${name}.local`,
    // Said, so a caller can tell "saved, nothing to restart" from a rename.
    changed,
    gatewayRestarted,
  });
}

/**
 * The name the box answered to before this request: the one on record, else
 * the system's own. Null when neither is a name this route could have set —
 * an unreadable store, or a system hostname outside the `.local` grammar —
 * which reads as "changed", the answer that restarts exactly as before.
 */
async function previousHostname(): Promise<string | null> {
  let configured: unknown;
  try {
    configured = await get("hostname");
  } catch {
    return null;
  }
  if (typeof configured === "string" && configured.trim()) return normalize(configured);
  return normalize(os.hostname());
}
