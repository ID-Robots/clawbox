import { NextResponse, type NextRequest } from "next/server";
import { GET as unknownPathGET } from "@/app/[...gateway]/route";
import { POST as configureAiModelsPost } from "@/app/setup-api/ai-models/configure/route";
import { getActiveHarness } from "@/lib/harness";
import { applyClawaiToHermes } from "@/lib/hermes-clawai";
import { normalizeClawaiUiTier, uiTierToDeviceTier } from "@/lib/clawbox-ai-tiers";
import { isTunnelRequest } from "@/lib/host-allowlist";
import { saveOpenclawApiKey } from "@/lib/openclaw-auth-ops";
import { readGatewayProviderAuth } from "@/lib/openclaw-auth-store";
import { OPENCLAW_HOME, gatewayIsAbsent, openclawSkillsAgentArgs, restartGateway } from "@/lib/openclaw-config";
import { deepseekPluginOnDisk, installDeepseekProviderPlugin } from "@/lib/openclaw-deepseek-plugin";
import { startProviderSignInTask, type ProviderSaveOutcome } from "@/lib/provider-auth-tasks";
import { applyTrialClaim, isTrialBox, readTrialClaimFile, readTrialRecord, type TrialClaim } from "@/lib/trial";
import { connectTrialClawkeep, prepareTrialDefaults, runTrialClaimDefaults, type TrialClawkeepResult } from "@/lib/trial-defaults";

export const dynamic = "force-dynamic";

/**
 * POST /setup-api/trial/apply — the trial pool agent's hand-over of a claim
 * (TASK-3117, docs/agents/trial-vm.md). On a box that is not a trial VM it
 * answers as the path did before it existed (below).
 *
 * The request carries no authority: it only says "apply the claim now". The
 * claim is the root-owned file the agent wrote in /run/clawbox-trial, which
 * the clawbox account can read and never write. The request must still come
 * from this box's own loopback and not through the tunnel (cloudflared also
 * connects from loopback, and leaves its CF-Connecting-IP on every request).
 *
 * Fast by design (the owner is waiting): one store write; ClawBox AI starts as
 * the provider sign-in task the device-code poll runs, with the gateway
 * restart and its wait in that task, in the background. No reboot, no web
 * server restart.
 */

const LOOPBACK_PEERS = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

function fromThisBox(request: Request): boolean {
  if (isTunnelRequest(request.headers)) return false;
  const peer = request.headers.get("x-clawbox-peer")?.trim().toLowerCase();
  return !!peer && LOOPBACK_PEERS.has(peer);
}

/** The poll route's save (saveClawaiSignIn): Hermes' own apply, else the configure route. */
async function saveTrialClawai(token: string, tier: string | undefined): Promise<ProviderSaveOutcome> {
  const uiTier = normalizeClawaiUiTier(tier) ?? "flash";
  if ((await getActiveHarness()) === "hermes") {
    await applyClawaiToHermes(token, uiTierToDeviceTier(uiTier));
    return { ok: true, body: { success: true } };
  }
  const response = await configureAiModelsPost(new Request("http://localhost/setup-api/ai-models/configure", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ scope: "primary", provider: "clawai", apiKey: token, authMode: "subscription", clawaiTier: uiTier }),
  }));
  if (!response.ok) {
    console.error("[trial/apply] the ClawBox AI token was not saved:", response.status);
    return { ok: false, body: { error: "ClawBox AI could not be set up on this box." }, httpStatus: response.status };
  }
  try {
    const configured = await response.json() as Record<string, unknown>;
    return { ok: true, body: { ...configured, success: true } };
  } catch {
    return { ok: true, body: { success: true } };
  }
}

function startTrialClawai(claim: TrialClaim): "started" | "busy" | "none" {
  const token = claim.clawaiToken;
  if (!token) return "none";
  const start = startProviderSignInTask({
    provider: "clawai",
    label: "ClawBox AI",
    ask: { trialClaim: claim.claimId },
    save: () => saveTrialClawai(token, claim.clawaiTier),
    // The trial's own defaults (src/lib/trial-defaults.ts) once ClawBox AI is
    // in, DETACHED: the task — and the chat's "getting ready" that ends with
    // it — never waits for them, and they restart nothing.
    onEnd: (end) => {
      // The configure route unpairs ClawKeep when a PREVIOUS ClawBox AI token
      // differs from the one it saves; ClawKeep is connected again after the
      // save, which changes nothing unless the save undid it (TASK-3381).
      void connectTrialClawkeep(claim, { pairingOnly: true });
      if (end.ok) void runTrialClaimDefaults(token);
    },
  });
  if (!start.ok || !start.started) {
    console.warn("[trial/apply] ClawBox AI not started: another provider change holds the box");
    return "busy";
  }
  return "started";
}

/**
 * `{prepare: true}`: the pool agent, once, before its first ready ping. A first
 * ClawBox AI save on the image cost the claim two full gateway restarts (about
 * two minutes on the pool's VMs): the deepseek provider plugin was installed
 * (plugin code is loaded only at start), and the token was the first key at
 * `deepseek:default`, which the pinned core takes only offline, with the
 * gateway stopped and started around it (`saveOpenclawApiKey`). Both are done
 * here, while nobody waits, with a placeholder key that no models.providers
 * entry uses; the claim's save then finds the plugin on disk and the profile
 * held, so the running gateway takes the real token (`models.authSetApiKey`)
 * and applies the rest without a restart.
 */
const POOL_PLACEHOLDER_KEY = "claw_trial_pool_placeholder";

async function prepareTrialClawai(started: number): Promise<Response> {
  if (await readTrialRecord()) return NextResponse.json({ ok: true, prepared: "claimed" });
  if (gatewayIsAbsent() || (await getActiveHarness()) === "hermes") return NextResponse.json({ ok: true, prepared: "skipped" });
  try {
    let pluginInstalled = false;
    if (!(await deepseekPluginOnDisk(OPENCLAW_HOME))) {
      const plugin = await installDeepseekProviderPlugin();
      if (!plugin.installed) throw new Error("the deepseek provider plugin was not installed");
      pluginInstalled = true;
    }
    const read = readGatewayProviderAuth("deepseek");
    const held = read.kind === "present" && read.profiles.some((p) => p.profileId === "deepseek:default");
    if (!held) {
      // Offline, with the gateway stopped and started again: that start loads the plugin too.
      const [, agentId] = await openclawSkillsAgentArgs();
      await saveOpenclawApiKey("deepseek", "deepseek:default", POOL_PLACEHOLDER_KEY, agentId);
    } else if (pluginInstalled) {
      await restartGateway();
    }
    // The trial defaults' own pool-time steps (src/lib/trial-defaults.ts):
    // Memory Shard's cloud embedder and an empty index, so the claim starts
    // its first index without stopping the gateway.
    const defaults = await prepareTrialDefaults(POOL_PLACEHOLDER_KEY);
    const ms = Date.now() - started;
    console.log(`[trial/apply] ClawBox AI prepared for a claim in ${ms} ms (plugin ${pluginInstalled ? "installed" : "on disk"}, profile ${held ? "held" : "placeholder"}, memory ${defaults.memory ?? "-"})`);
    return NextResponse.json({ ok: true, prepared: pluginInstalled || !held ? "prepared" : "already", ...defaults, ms });
  } catch (err) {
    console.error("[trial/apply] ClawBox AI could not be prepared:", err instanceof Error ? err.message : "error");
    return NextResponse.json({ ok: false, code: "prepare_failed" }, { status: 500 });
  }
}

// Without /etc/clawbox/trial.env this path is not there: every method answers
// as it did before the route existed — GET through the catch-all that answered
// it then, any other method with Next's bare 405.
export async function GET(request: NextRequest) {
  return unknownPathGET(request);
}

export async function POST(request: Request) {
  const started = Date.now();
  if (!(await isTrialBox())) return new Response(null, { status: 405 });
  if (!fromThisBox(request)) {
    return NextResponse.json({ ok: false, code: "loopback_only" }, { status: 403 });
  }
  let asked: unknown = null;
  let prepare = false;
  try {
    const body = await request.json() as { claimId?: unknown; prepare?: unknown } | null;
    asked = body?.claimId ?? null;
    prepare = body?.prepare === true;
  } catch {
    // No body: apply whatever claim is waiting.
  }
  if (prepare) return prepareTrialClawai(started);

  const read = await readTrialClaimFile();
  if (read.kind === "none") return NextResponse.json({ ok: false, code: "no_claim" }, { status: 404 });
  if (read.kind === "untrusted") {
    console.error("[trial/apply] refused a claim file that is not root's alone");
    return NextResponse.json({ ok: false, code: "untrusted_claim" }, { status: 403 });
  }
  if (read.kind === "invalid") return NextResponse.json({ ok: false, code: "invalid_claim" }, { status: 400 });
  const { claim } = read;
  if (asked !== null && asked !== claim.claimId) {
    return NextResponse.json({ ok: false, code: "claim_mismatch" }, { status: 409 });
  }

  const applied = await applyTrialClaim(claim);
  if (!applied.ok) {
    return NextResponse.json({ ok: false, code: applied.code }, { status: 409 });
  }
  // ClawKeep (TASK-3381) on its own credential, before ClawBox AI's save
  // starts; on every apply of the claim, as it changes nothing twice. Never
  // throws, never fails the claim.
  const clawkeep: TrialClawkeepResult = await connectTrialClawkeep(claim);
  let clawai: "started" | "busy" | "none" | "failed" = "none";
  if (!applied.already) {
    try {
      clawai = startTrialClawai(claim);
    } catch (err) {
      clawai = "failed";
      console.error("[trial/apply] ClawBox AI did not start:", err instanceof Error ? err.name : "error");
    }
  }
  const appliedMs = Date.now() - started;
  console.log(`[trial/apply] claim ${claim.claimId.slice(0, 8)}… ${applied.already ? "already applied" : "applied"} in ${appliedMs} ms (ClawBox AI: ${clawai}, ClawKeep: ${clawkeep})`);
  return NextResponse.json({ ok: true, claimId: claim.claimId, already: applied.already, clawai, clawkeep, appliedMs });
}
