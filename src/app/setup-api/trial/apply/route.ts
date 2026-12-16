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
import { get, getKnown, set, setMany } from "@/lib/config-store";
import { runningProviderAuthTask, startProviderSignInTask, type ProviderSaveOutcome, type ProviderSignInSpec } from "@/lib/provider-auth-tasks";
import { TRIAL_CLAWAI_PENDING_KEY, applyTrialClaim, isTrialBox, readTrialClaimFile, readTrialRecordKnown, type TrialClaim } from "@/lib/trial";
import { clawkeepUnpairMark, connectTrialClawkeep, prepareTrialDefaults, runTrialClaimDefaults, type TrialClawkeepResult } from "@/lib/trial-defaults";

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

function trialSignIn(claim: TrialClaim, token: string): ProviderSignInSpec {
  const unpairMark = clawkeepUnpairMark();
  return {
    provider: "clawai",
    label: "ClawBox AI",
    ask: { trialClaim: claim.claimId },
    // A save that answered ok clears the claim's pending key at once: the mark
    // of a completed save, which a save that stored the token and then failed
    // never writes (trialClawaiOwed starts that one again).
    save: async () => {
      const saved = await saveTrialClawai(token, claim.clawaiTier);
      if (saved.ok) await setMany({ [TRIAL_CLAWAI_PENDING_KEY]: undefined }).catch(() => undefined);
      return saved;
    },
    // The trial's own defaults (src/lib/trial-defaults.ts) once ClawBox AI is
    // in, DETACHED: the task — and the chat's "getting ready" that ends with
    // it — never waits for them, and they restart nothing.
    onEnd: (end) => {
      // Ended well: a replay of the claim does not start it again (the save
      // that answered ok cleared the key already). A save that did not answer
      // ok keeps it, so the pool agent's replay starts it again (trialClawaiOwed).
      if (end.ok) void setMany({ [TRIAL_CLAWAI_PENDING_KEY]: undefined }).catch(() => undefined);
      // The configure route unpairs ClawKeep when a PREVIOUS ClawBox AI token
      // differs from the one it saves; ClawKeep is connected again after the
      // save only when that guard unpaired it, and not after an owner's
      // unpair or pairing since the task started (TASK-3381).
      void connectTrialClawkeep(claim, { pairingOnly: true, afterAccountSwitchSince: unpairMark });
      if (end.ok) void runTrialClaimDefaults(token);
    },
  };
}

/** The flag claimClawaiState (src/lib/trial-clawai-state.ts) reads as "starting". */
const TRIAL_CLAWAI_QUEUE_KEY = Symbol.for("clawbox.trial.clawaiQueued");

/** How long a claim's ClawBox AI waits for another provider change to end, and how often it looks. */
const QUEUE_MAX_MS = 15 * 60_000;
const QUEUE_POLL_MS = 3_000;

/**
 * Another provider change holds the box: the claim's sign-in starts as soon as
 * it has ended (one wait per process; the chat says "getting ready" meanwhile).
 */
function queueTrialClawai(claim: TrialClaim, token: string, retryUntil: number): void {
  const g = globalThis as unknown as Record<symbol, string | undefined>;
  if (g[TRIAL_CLAWAI_QUEUE_KEY]) return;
  g[TRIAL_CLAWAI_QUEUE_KEY] = claim.claimId;
  void (async () => {
    try {
      for (const until = Math.min(Date.now() + QUEUE_MAX_MS, retryUntil); Date.now() < until;) {
        await new Promise((resolve) => setTimeout(resolve, QUEUE_POLL_MS));
        if (runningProviderAuthTask()) continue;
        if ((await get(TRIAL_CLAWAI_PENDING_KEY).catch(() => undefined)) !== claim.claimId) return;
        // A token the owner signed in with while the queue waited is never replaced.
        if (await ownerTokenStored(claim)) return;
        // The deadline again: the last wait may have ended past it.
        if (Date.now() >= until) break;
        if (startProviderSignInTask(trialSignIn(claim, token)).ok) {
          console.log("[trial/apply] ClawBox AI started after the other provider change ended");
          return;
        }
      }
      console.warn("[trial/apply] ClawBox AI not started: another provider change held the box too long");
    } catch (err) {
      console.error("[trial/apply] ClawBox AI did not start:", err instanceof Error ? err.name : "error");
    } finally {
      g[TRIAL_CLAWAI_QUEUE_KEY] = undefined;
    }
  })();
}

/**
 * How long after the claim its ClawBox AI sign-in is started again by a replay
 * (the pool agent replays the apply every minute, with the claim file kept):
 * refused as busy past the queue, ended not ok, or cut by a web-server restart.
 */
const TRIAL_CLAWAI_RETRY_MS = 30 * 60_000;

/**
 * A stored ClawBox AI token that is not the claim's own: one the owner signed
 * in with since the claim, never replaced. Unreadable counts as stored.
 */
async function ownerTokenStored(claim: TrialClaim): Promise<boolean | "unknown"> {
  const stored = await getKnown("clawai_token").catch(() => ({ known: false as const, value: undefined }));
  if (!stored.known) return "unknown";
  return typeof stored.value === "string" && stored.value.trim() !== "" && stored.value !== claim.clawaiToken;
}

/**
 * A replay of the claim: is its ClawBox AI sign-in still to start? Not once its
 * save completed (the pending key is cleared then), nor over a token the owner
 * signed in with since, nor past TRIAL_CLAWAI_RETRY_MS with no provider change
 * running: the pending key is cleared then, the answer is `none`, and the agent
 * removes the claim file. The claim's own token stored with the key still
 * pending is a save that failed after storing it: started again. "unknown":
 * the store could not be read, and the agent asks again.
 */
async function trialClawaiOwed(claim: TrialClaim, claimedAt: string): Promise<boolean | "unknown"> {
  if (!claim.clawaiToken) return false;
  const pending = await getKnown(TRIAL_CLAWAI_PENDING_KEY);
  if (!pending.known) return "unknown";
  if (pending.value !== claim.claimId) return false;
  const owners = await ownerTokenStored(claim);
  if (owners === "unknown") return "unknown";
  if (!owners && Date.now() - Date.parse(claimedAt) < TRIAL_CLAWAI_RETRY_MS) return true;
  if (!owners && runningProviderAuthTask()) return true;
  if (!owners) console.warn("[trial/apply] ClawBox AI not started again: the claim's retry time is over");
  await setMany({ [TRIAL_CLAWAI_PENDING_KEY]: undefined });
  return false;
}

function startTrialClawai(claim: TrialClaim, claimedAt: string): "started" | "queued" | "none" {
  const token = claim.clawaiToken;
  if (!token) return "none";
  // The same claim's sign-in already running is answered as started (one task per ask).
  if (startProviderSignInTask(trialSignIn(claim, token)).ok) return "started";
  console.warn("[trial/apply] ClawBox AI queued: another provider change holds the box");
  // Not past the claim's retry time: no sign-in starts after the agent gave its file up.
  queueTrialClawai(claim, token, Date.parse(claimedAt) + TRIAL_CLAWAI_RETRY_MS);
  return "queued";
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
/** A plugin installed beside a held profile whose gateway restart has not succeeded yet. */
const PREPARE_RELOAD_PENDING_KEY = "trial_prepare_reload_pending";

async function prepareTrialClawai(started: number): Promise<Response> {
  // The claim's ids (no secret in them): the agent puts back a claimed marker
  // it could not write, so it reports this claim instead of polling for another.
  // Read strictly: a store that cannot be read is not "no claim", and the agent
  // asks again on this answer until it is.
  const { record: claimed, known } = await readTrialRecordKnown();
  if (!known) return NextResponse.json({ ok: false, code: "claim_state_unknown" }, { status: 503 });
  if (claimed) return NextResponse.json({ ok: true, prepared: "claimed", claimId: claimed.claimId, journeyId: claimed.journeyId, claimedAt: claimed.claimedAt });
  if (gatewayIsAbsent() || (await getActiveHarness()) === "hermes") return NextResponse.json({ ok: true, prepared: "skipped" });
  try {
    let pluginInstalled = false;
    if (!(await deepseekPluginOnDisk(OPENCLAW_HOME))) {
      // Noted before the install: a gateway restart that fails after it is
      // tried again by the next prepare, which finds the plugin on disk.
      await set(PREPARE_RELOAD_PENDING_KEY, true);
      const plugin = await installDeepseekProviderPlugin();
      if (!plugin.installed) throw new Error("the deepseek provider plugin was not installed");
      pluginInstalled = true;
    }
    const reloadPending = pluginInstalled || (await get(PREPARE_RELOAD_PENDING_KEY)) === true;
    const read = readGatewayProviderAuth("deepseek");
    const held = read.kind === "present" && read.profiles.some((p) => p.profileId === "deepseek:default");
    if (!held) {
      // Offline, with the gateway stopped and started again: that start loads the plugin too.
      const [, agentId] = await openclawSkillsAgentArgs();
      await saveOpenclawApiKey("deepseek", "deepseek:default", POOL_PLACEHOLDER_KEY, agentId);
    } else if (reloadPending) {
      await restartGateway();
    }
    if (reloadPending) await setMany({ [PREPARE_RELOAD_PENDING_KEY]: undefined });
    // The trial defaults' own pool-time steps (src/lib/trial-defaults.ts):
    // Memory Shard's cloud embedder and an empty index, so the claim starts
    // its first index without stopping the gateway.
    const defaults = await prepareTrialDefaults(POOL_PLACEHOLDER_KEY);
    const ms = Date.now() - started;
    console.log(`[trial/apply] ClawBox AI prepared for a claim in ${ms} ms (plugin ${pluginInstalled ? "installed" : reloadPending ? "on disk, reloaded" : "on disk"}, profile ${held ? "held" : "placeholder"}, memory ${defaults.memory ?? "-"})`);
    return NextResponse.json({ ok: true, prepared: reloadPending || !held ? "prepared" : "already", ...defaults, ms });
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
  let clawaiOnly = false;
  try {
    const body = await request.json() as { claimId?: unknown; prepare?: unknown; clawaiOnly?: unknown } | null;
    asked = body?.claimId ?? null;
    prepare = body?.prepare === true;
    clawaiOnly = body?.clawaiOnly === true;
  } catch {
    // No body: apply whatever claim is waiting.
  }
  if (prepare) return prepareTrialClawai(started);

  // A replay of a claim the box holds is read as of its claim: its login link
  // may have expired since, and its ClawBox AI token is still needed.
  // Read strictly: a store that cannot be read is not "no claim held"; the agent asks again.
  const { record: held, known } = await readTrialRecordKnown();
  if (!known) return NextResponse.json({ ok: false, code: "claim_state_unknown" }, { status: 503 });
  // One time for the first read and the `claimedAt` it stores: a later reading
  // past the login link's expiry would make every replay read the claim expired.
  const now = Date.now();
  const heldAt = held ? Date.parse(held.claimedAt) : NaN;
  const read = await readTrialClaimFile(undefined, Number.isFinite(heldAt) ? heldAt : now);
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

  const applied = await applyTrialClaim(claim, now);
  if (!applied.ok) {
    return NextResponse.json({ ok: false, code: applied.code }, { status: 409 });
  }
  // ClawKeep (TASK-3381) on its own credential, before ClawBox AI's save
  // starts; on every apply of the claim, as it changes nothing twice. Never
  // throws, never fails the claim. Not on the agent's ClawBox AI replay of a
  // claim applied already (`clawaiOnly`): an owner's unpair or auto-backup
  // switch-off since the claim stays as the owner has it.
  const clawkeep: TrialClawkeepResult = clawaiOnly && applied.already ? "none" : await connectTrialClawkeep(claim);
  let clawai: "started" | "queued" | "none" | "failed" = "none";
  // The first apply, and a replay while the claim's ClawBox AI sign-in has
  // not run to a good end (refused as busy, ended not ok, or the server
  // stopped before it). Any answer but `none` keeps the agent replaying.
  const owed = applied.already ? await trialClawaiOwed(claim, applied.record.claimedAt) : true;
  if (owed === "unknown") clawai = "failed";
  else if (owed) {
    try {
      clawai = startTrialClawai(claim, applied.record.claimedAt);
    } catch (err) {
      clawai = "failed";
      console.error("[trial/apply] ClawBox AI did not start:", err instanceof Error ? err.name : "error");
    }
  }
  const appliedMs = Date.now() - started;
  console.log(`[trial/apply] claim ${claim.claimId.slice(0, 8)}… ${applied.already ? "already applied" : "applied"} in ${appliedMs} ms (ClawBox AI: ${clawai}, ClawKeep: ${clawkeep})`);
  return NextResponse.json({ ok: true, claimId: claim.claimId, already: applied.already, clawai, clawkeep, appliedMs });
}
