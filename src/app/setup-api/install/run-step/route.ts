import { NextResponse } from "next/server";
import { requireSession } from "@/lib/route-auth";
import { UI_ROOT_STEPS } from "@/lib/root-steps";
import { readRootStepJournalTail, rootStepUnit } from "@/lib/root-step-journal";
import { startRootStep } from "@/lib/root-step-runner";
import { isSameOriginRequest } from "@/lib/same-origin";
import { REMOTE_ACCESS_GROUP, REMOTE_ACCESS_KIND } from "@/lib/background-task-kinds";
import { routeAsSettingsJob } from "@/lib/settings-jobs";

export const dynamic = "force-dynamic";

// POST /setup-api/install/run-step  body: { step: "<step_name>" }
//
// Runs `install.sh --step <step>` via the clawbox-root-update@.service
// systemd template (root-privileged; the clawbox-setup web service runs as
// the unprivileged `clawbox` user). Synchronous — the request stays open
// until the install step finishes so the UI can chain a reboot or refresh
// on success.
//
// Steps are whitelisted on top of install.sh's own DISPATCH_STEPS list. Only
// steps that are safe to invoke from a clicked button in the UI go in. Anything
// that would reboot, modify networking, or wipe state stays out — we don't want
// a one-tap escalation surface.
//
// This list is advisory-in-depth: systemd starts whatever instance name it is
// handed, so the authoritative check is the one the root-owned dispatcher does
// (config/clawbox-root-step.sh). Keeping both in src/lib/root-steps.ts is what
// lets a test pin them together. TASK-445.
const ALLOWED_STEPS = new Set(UI_ROOT_STEPS);

// Most install steps complete in ~30-120s on a warm Jetson. vnc_install /
// chromium_install can take several minutes when apt has to fetch fresh.
// 10 min is the cap; longer than that the user should retry rather than
// stare at a stuck request.
const STEP_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * What THIS run of the step wrote, for the failure the caller is shown.
 *
 * Bounded by `sinceMs`, the moment this request started the unit: the journal
 * is persistent, so a 60-line tail of a step the owner has already retried
 * runs back through the previous attempt and offers its output as evidence for
 * this one. root-step-journal.ts carries the rest of the reasoning.
 */
async function getJournalTail(step: string, sinceMs: number): Promise<string> {
  try {
    return (await readRootStepJournalTail(step, { sinceMs, lines: 60, timeoutMs: 10_000 })).trim();
  } catch {
    return "";
  }
}

export async function POST(req: Request) {
  if (!isSameOriginRequest(req)) {
    return NextResponse.json({ error: "This can only be done from this ClawBox's own pages.", code: "cross_origin" }, { status: 403 });
  }
  // Starts clawbox-root-update@<step>.service, which runs install.sh as root.
  // Its only callers are VNCApp and RemoteControlPanel — desktop apps, always
  // post-setup — so it fails closed unconditionally. TASK-443/445.
  const unauthorized = await requireSession(req);
  if (unauthorized) return unauthorized;
  // Settings → Remote Access asks for cloudflared's install as a job of the
  // box (TASK-2157): a download the window no longer waits on.
  const job = await routeAsSettingsJob(req, {
    path: "/setup-api/install/run-step",
    kind: REMOTE_ACCESS_KIND,
    group: REMOTE_ACCESS_GROUP,
    describe: (body) => ({
      subject: String(body.step),
      action: "install",
      label: "Remote Access",
      title: body.step === "cloudflared_install" ? "Installing Remote Access (cloudflared)" : `Running ${String(body.step)}`,
      status: "Downloading and installing…",
      done: "Installed.",
    }),
    handler: runStep,
  });
  return job ?? runStep(req);
}

async function runStep(req: Request): Promise<Response> {
  let step: string;
  try {
    const body = (await req.json()) as { step?: unknown };
    if (typeof body.step !== "string") {
      return NextResponse.json(
        { ok: false, error: "Body must include 'step' as a string." },
        { status: 400, headers: { "Cache-Control": "no-store" } },
      );
    }
    step = body.step;
  } catch {
    return NextResponse.json(
      { ok: false, error: "Invalid JSON body." },
      { status: 400, headers: { "Cache-Control": "no-store" } },
    );
  }

  if (!ALLOWED_STEPS.has(step)) {
    return NextResponse.json(
      { ok: false, error: `Step '${step}' is not allowed from the UI.` },
      { status: 400, headers: { "Cache-Control": "no-store" } },
    );
  }

  const serviceName = rootStepUnit(step);
  // Before the start: the journal read in the catch is bounded to this run.
  const startedAt = Date.now();
  try {
    // Through the root-owned launcher, which clears a previous failure
    // itself and builds the unit name from a step it validates. This used to
    // be an UNPRIVILEGED `systemctl start`, authorised by the polkit
    // `manage-units` grant with no unit condition -- the same action that
    // authorises `systemd-run`, i.e. arbitrary root with no password.
    // TASK-539.
    await startRootStep(step, { timeoutMs: STEP_TIMEOUT_MS });

    return NextResponse.json(
      { ok: true, step },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (err) {
    const tail = await getJournalTail(step, startedAt);
    // Persist a structured failure record so post-mortems don't have to
    // scrape the response body. journalctl is the source of truth, but
    // having the same tail in our service logs makes it discoverable
    // alongside surrounding requests.
    console.error(JSON.stringify({
      level: "error",
      source: "install/run-step",
      step,
      service: serviceName,
      message: err instanceof Error ? err.message : String(err),
      journalTail: tail.slice(-2000),
    }));
    return NextResponse.json(
      {
        ok: false,
        step,
        error: err instanceof Error ? err.message : `${step} failed`,
        journalTail: tail.slice(-2000),
      },
      { status: 500, headers: { "Cache-Control": "no-store" } },
    );
  }
}
