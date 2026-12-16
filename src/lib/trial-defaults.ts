/**
 * A trial ClawBox's defaults at the claim (TASK-3374, docs/agents/trial-vm.md
 * "Defaults at the claim"): what the visitor finds already on, with no setting
 * touched, on the first open of the desktop. One function per card, run in
 * order by {@link runTrialClaimDefaults} — except ClawKeep's
 * ({@link connectTrialClawkeep}), which needs no ClawBox AI and runs in the
 * apply itself.
 *
 * WHEN: once ClawBox AI's sign-in task has ended well (the apply route's
 * `onEnd`), DETACHED — the task, and the chat's "getting ready" state that
 * ends with it, never waits for anything here. Every write is one the running
 * gateway applies by itself (pinned core 2026.12.2: `tts` is a shared channel
 * prefix, never a restart; `memory.search` reloads the memory-core plugin's
 * index service): nothing here stops or restarts the gateway or the web
 * server. Slow work belongs in the pool-time prepare step instead.
 *
 * Inert without `/etc/clawbox/trial.env`: a physical ClawBox never reaches it,
 * and checks again here.
 *
 * SERVER ONLY.
 */

import { isDeepStrictEqual } from "node:util";
import { applyClawaiCloudDefaults } from "@/lib/clawai-cloud-defaults";
import { cloudEmbeddingsUrl } from "@/lib/clawai-cloud-embeddings";
import {
  CLAWKEEP_SETUP_CONFIG_KEY,
  DEFAULT_SCHEDULE,
  clawkeepUnpairMark,
  readScheduleSnapshot,
  readToken,
  setClawKeepSetupComplete,
  unpairedOnlyByAccountSwitchSince,
  writeConfigServer,
  writeSchedule,
  writeToken,
} from "@/lib/clawkeep";
import {
  DEFAULT_MEMORY_SCHEDULE,
  invalidateMemoryStatusCache,
  readMemorySchedule,
  resetOpenclawMemoryIndex,
  writeMemorySchedule,
} from "@/lib/clawkeep-memory";
import { refresh as refreshMemoryScheduler } from "@/lib/clawkeep-memory-scheduler";
import { refresh as refreshClawkeepScheduler } from "@/lib/clawkeep-scheduler";
import { getKnown } from "@/lib/config-store";
import { getActiveHarness } from "@/lib/harness";
import { CLAWBOX_AI_PROXY_URL } from "@/lib/harness/credentials";
import { embedEndpointAllowed } from "@/lib/memory-embedder";
import {
  openclawEmbeddingConfigHome,
  readEmbeddingPlacement,
  setMemoryShardEnabled,
  setMemoryShardSetupComplete,
  switchToCloudEmbeddings,
} from "@/lib/memory-shard";
import { MEMORY_SHARD_SETUP_KEY } from "@/lib/memory-shard-state";
import { askOpenclawGateway, withOpenclawGatewayStopped } from "@/lib/openclaw-auth-ops";
import { startMemoryIndexRebuild } from "@/lib/openclaw-db-maintenance";
import { openclawIsAbsent, readConfig, runOpenclawConfigSetBatch } from "@/lib/openclaw-config";
import { openclawDefaultAgentId } from "@/lib/openclaw-default-agent";
import { withProviderChangeLock } from "@/lib/provider-change-lock";
import { isTrialBox, type TrialClaim } from "@/lib/trial";
import { CLAWBOX_SPEECH_MANAGED_KEY } from "@/lib/voice-output";
import {
  enableVoiceAutoReplyIfUnset,
  setVoiceAutoPlayAll,
  setVoiceShortSpoken,
  ttsHomeOf,
  VOICE_AUTO_PLAY_ALL_KEY,
  VOICE_SHORT_SPOKEN_KEY,
} from "@/lib/voice-reply";

/** What one card's step did. */
export type TrialStepResult = "applied" | "already" | "failed";

/** The context every card's step is handed. */
export interface TrialClaimContext {
  /** The claim's ClawBox AI token, saved by the sign-in task that just ended. */
  token: string;
  harness: Awaited<ReturnType<typeof getActiveHarness>>;
}

/**
 * The one speech model the ClawBox AI proxy serves — the boot script's
 * `CLAWBOX_SPEECH_MODEL_ID`, which the suite pins this to.
 */
export const TRIAL_CLOUD_SPEECH_MODEL = "gpt-4o-mini-tts";

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/**
 * Is the claim's token still this box's ClawBox AI credential? The defaults run
 * detached, after the sign-in task: an account the owner connected since then
 * is never overwritten with the claim's token. Asked right before each write,
 * and the ask and the write are ONE step under the provider-change lock
 * (src/lib/provider-change-lock.ts), which the sign-out holds across its
 * removal and every `clawai_token` writer takes for its store write: no account
 * change can land between the token read here and the credential's write. One
 * that comes later finds the written entry and carries it over itself.
 */
async function claimTokenIsCurrent(token: string): Promise<boolean> {
  return (await currentClawaiToken()) === token;
}

/** The box's ClawBox AI credential as it is now (`clawai_token`), or null. */
async function currentClawaiToken(): Promise<string | null> {
  const { value } = await getKnown("clawai_token");
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/**
 * The ClawBox AI cloud voice entry, written NOW rather than at the next gateway
 * start: `gateway-pre-start.sh` is what writes it on every other box, and the
 * claim restarts nothing, so after it there was no entry for the cloud
 * defaults to select. The entry the boot script writes, field for field — the
 * proxy the chat provider was given, the one speech model, the claim's token,
 * our stamp — so its next start finds nothing to change. Only into an EMPTY
 * slot or the one ClawBox stamped: an OpenAI-compatible voice the owner set up
 * is left alone. Answers whether it wrote.
 */
async function writeCloudVoiceEntry(token: string): Promise<boolean> {
  const raw = await readConfig();
  const config = raw as Json;
  const home = ttsHomeOf(raw);
  const block = home === "tts" ? config.tts : isObject(config.messages) ? config.messages.tts : undefined;
  const providers = isObject(block) ? block.providers : undefined;
  const current = isObject(providers) ? providers.openai : undefined;
  if (current !== undefined && !(isObject(current) && current[CLAWBOX_SPEECH_MANAGED_KEY] === true)) return false;
  const chatProvider = isObject(config.models) && isObject(config.models.providers) ? config.models.providers.deepseek : undefined;
  const chatBase = isObject(chatProvider) && typeof chatProvider.baseUrl === "string" ? chatProvider.baseUrl.trim() : "";
  const entry: Json = {
    ...(isObject(current) ? current : {}),
    baseUrl: (chatBase || CLAWBOX_AI_PROXY_URL).replace(/\/+$/, ""),
    model: TRIAL_CLOUD_SPEECH_MODEL,
    apiKey: token,
    [CLAWBOX_SPEECH_MANAGED_KEY]: true,
  };
  if (isDeepStrictEqual(current, entry)) return false;
  if (!(await claimTokenIsCurrent(token))) return false;
  await runOpenclawConfigSetBatch([[`${home}.providers.openai`, JSON.stringify(entry), "--json"]]);
  return true;
}

/**
 * One of the desktop chat's own voice switches ON, only where NOTHING is
 * stored: an answer the owner gave (a stored `false` included) is never
 * overwritten, and an unreadable store writes nothing. Answers whether it wrote.
 */
async function enableChatVoiceSwitchIfUnset(key: string, setOn: (enabled: boolean) => Promise<void>): Promise<boolean> {
  const stored = await getKnown(key).catch(() => ({ value: undefined, known: false }));
  if (!stored.known || stored.value !== undefined) return false;
  await setOn(true);
  return true;
}

/**
 * VOICE (TASK-3380): speech in and spoken replies on the ClawBox AI cloud.
 *
 * Transcription needs nothing here: the cloud defaults put any linked box on
 * the cloud for it. The cloud VOICE needs its entry (above) — the defaults then
 * select it, as a trial is covered for it (`facts.trial`) — and all three
 * Settings -> Voice switches on: spoken replies, auto-play every spoken reply
 * and short spoken answers, each written only where nothing is stored. A
 * physical box never gets here, and keeps all three off.
 */
export async function applyTrialVoiceDefaults({ token, harness }: TrialClaimContext): Promise<TrialStepResult> {
  let wrote = false;
  if (harness === "openclaw" && !openclawIsAbsent()) wrote = await withProviderChangeLock(() => writeCloudVoiceEntry(token));
  if (await enableVoiceAutoReplyIfUnset(harness)) wrote = true;
  // Short answers BEFORE auto-play: a claim stopped between the two leaves
  // auto-play unset (a typed reply stays text), never auto-play without them.
  if (await enableChatVoiceSwitchIfUnset(VOICE_SHORT_SPOKEN_KEY, setVoiceShortSpoken)) wrote = true;
  if (await enableChatVoiceSwitchIfUnset(VOICE_AUTO_PLAY_ALL_KEY, setVoiceAutoPlayAll)) wrote = true;
  return wrote ? "applied" : "already";
}

/**
 * The schedule a fresh Memory Shard wizard run saves: its own defaults —
 * daily at 03:00 — switched on (`saveSchedule` in MemoryShardWizard.tsx).
 */
export const TRIAL_MEMORY_SCHEDULE = { ...DEFAULT_MEMORY_SCHEDULE, enabled: true };

/** `memory.search` (or the legacy home) out of openclaw.json. */
function memorySearchOf(config: unknown, home: string): Json | undefined {
  let node: unknown = config;
  for (const part of home.split(".")) node = isObject(node) ? node[part] : undefined;
  return isObject(node) ? node : undefined;
}

let preparingMemory: Promise<"prepared" | "already" | "skipped"> | null = null;

/**
 * POOL TIME (the apply route's `{prepare: true}`, before the VM is offered):
 * OpenClaw's memory index made ready for a claim that restarts nothing.
 *
 * At the claim the cloud embedder could only be moved to with a full pass, and
 * OpenClaw runs a full pass with the gateway STOPPED — so a paid claim used to
 * take the chat down for the pass (`promoteEmbeddings`). Done here instead,
 * inside one gateway-stopped window while nobody waits: the image's index —
 * built with no embedder, which the cloud one would read as another identity
 * and pause vector search over — is cleared (`memory reset`), `memory.search`
 * names the ClawBox AI cloud embedder with the pool's placeholder key (the
 * cloud placement is then recorded, so the claim's cloud defaults have no move
 * and no pass to make), and memory search is held OFF (`enabled: false`), so
 * the gateway makes no embedding request with a key the portal refuses — and
 * keeps no retry backoff from one — before the claim. The claim turns it on
 * with the real key ({@link applyTrialMemoryDefaults}); the core's
 * memory-core-index service reloads on that, and the claim's one memory search
 * ({@link startFirstMemoryIndex}) builds the empty index in place while the
 * gateway serves.
 *
 * One run at a time: the pool agent asks again when a slow answer timed out.
 */
export function prepareTrialMemory(placeholderKey: string): Promise<"prepared" | "already" | "skipped"> {
  preparingMemory ??= prepareMemoryOnce(placeholderKey).finally(() => {
    preparingMemory = null;
  });
  return preparingMemory;
}

async function prepareMemoryOnce(placeholderKey: string): Promise<"prepared" | "already" | "skipped"> {
  if (openclawIsAbsent()) return "skipped";
  const home = await openclawEmbeddingConfigHome();
  const search = memorySearchOf(await readConfig(), home);
  const placement = await readEmbeddingPlacement("cloud");
  if (placement.recorded && placement.source === "cloud" && search?.enabled === false) return "already";
  await withOpenclawGatewayStopped(async () => {
    const reset = await resetOpenclawMemoryIndex();
    if (!reset.ok) throw new Error(`the memory index could not be cleared (${reset.detail})`);
    await switchToCloudEmbeddings(cloudEmbeddingsUrl(), placeholderKey);
    await runOpenclawConfigSetBatch([[`${home}.enabled`, "false", "--json"]]);
  }, { waitOutStop: true });
  invalidateMemoryStatusCache();
  return "prepared";
}

/**
 * Every card's pool-time step, from the apply route's `{prepare: true}` on a
 * box with a gateway and OpenClaw as its harness. Throws when one failed: the
 * pool agent asks again on a 5xx, and every step answers `already` for what it
 * finished.
 */
export async function prepareTrialDefaults(placeholderKey: string): Promise<Record<string, string>> {
  if (!(await isTrialBox())) return {};
  return { memory: await prepareTrialMemory(placeholderKey) };
}

/**
 * OpenClaw's memory search, held off at pool time, turned ON with the claim's
 * key in one write (hot: the core's memory-core-index service reloads, the
 * gateway keeps serving). Only where it is held off and points at THIS box's
 * ClawBox AI endpoint; a key that is not a plain string is left as it is.
 */
async function releaseHeldMemorySearch(token: string): Promise<boolean> {
  if (openclawIsAbsent()) return false;
  const home = await openclawEmbeddingConfigHome();
  const search = memorySearchOf(await readConfig(), home);
  if (search?.enabled !== false) return false;
  const remote = isObject(search.remote) ? search.remote : {};
  if (typeof remote.baseUrl !== "string" || !embedEndpointAllowed("cloud", remote.baseUrl.trim())) return false;
  const keyIsPlain = remote.apiKey === undefined || typeof remote.apiKey === "string";
  // The key is the box's ClawBox AI credential as it is NOW: the claim's token,
  // or the account the owner connected since the sign-in ended — never the
  // claim's over a newer one. Search still goes on with it.
  const key = keyIsPlain ? await currentClawaiToken() : null;
  if (keyIsPlain && !key) return false;
  if (key && key !== token) console.log("[trial-defaults] memory search takes the ClawBox AI account connected since the claim");
  await runOpenclawConfigSetBatch([
    ...(keyIsPlain && key ? [[`${home}.remote.apiKey`, key]] : []),
    [`${home}.enabled`, "true", "--json"],
  ]);
  invalidateMemoryStatusCache();
  return true;
}

/** The first index at the claim: how often the gateway is asked, the pause before each ask, and its timeout. */
export const FIRST_INDEX_TRIES = 10;
export const FIRST_INDEX_PAUSE_MS = 3_000;
const FIRST_INDEX_TIMEOUT_MS = 120_000;

/**
 * The first index, built by the RUNNING gateway once memory search is on.
 * Turning it on (a hot `memory.search` reload) builds nothing by itself: on a
 * board the index stayed empty, with no identity — Memory Shard read "The
 * index fingerprint is missing. Run a full reindex.", whose pass stops the
 * gateway — until the first memory search, which syncs the index in place
 * before it answers. So the claim asks the gateway for one `memory.search`,
 * asked again while the reload is still landing ("Memory provider
 * unavailable"). Detached and never thrown: when no ask is answered, the
 * chat's first memory search builds it, as before.
 */
async function startFirstMemoryIndex(): Promise<void> {
  let lastError = "";
  try {
    const agentId = await openclawDefaultAgentId();
    for (let attempt = 1; attempt <= FIRST_INDEX_TRIES; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, FIRST_INDEX_PAUSE_MS));
      try {
        const answer = await askOpenclawGateway("memory.search", { agentId, query: "ClawBox", maxResults: 1 }, FIRST_INDEX_TIMEOUT_MS);
        if (!answer.answered) break;
        invalidateMemoryStatusCache();
        console.log(`[trial-defaults] the first memory index was built by the running gateway (ask ${attempt})`);
        return;
      } catch (err) {
        // The reload has not landed yet: asked again after the pause.
        lastError = err instanceof Error ? err.message : String(err);
      }
    }
  } catch (err) {
    // No agent to name: left to the chat's first memory search.
    lastError = err instanceof Error ? err.message : String(err);
  }
  console.warn(`[trial-defaults] the first memory index was not built at the claim${lastError ? ` (${lastError.slice(0, 300)})` : ""}; the chat's first memory search builds it`);
}

/**
 * MEMORY SHARD (TASK-3378): on, on the ClawBox AI cloud embedder, as a fresh
 * wizard run leaves it, with its first index built by the running gateway.
 *
 * The switch and the setup flag on, and the wizard's schedule — only on a box
 * whose setup flag nobody has written (an owner's own answer, either way, is
 * never overwritten), and without the paid-plan gate the enable route asks: a
 * trial's claim covers it whatever tier word it carries. No folders beyond the
 * default sources (the wizard adds none unless the owner picks one). What the
 * enable route does beside the switch is done too: the scheduler re-armed, the
 * Prime Radiant vault caught up (none on a new box). The embedder is the pool
 * step's; here it gets the claim's key and memory search goes on. On the
 * edition without OpenClaw the cloud defaults that run after this pin the
 * cloud embedder and run the first pass in process — the switch has to be on
 * by then.
 */
export async function applyTrialMemoryDefaults({ token }: TrialClaimContext): Promise<TrialStepResult> {
  // The key's read and its write under one lock: see `claimTokenIsCurrent`.
  let wrote = await withProviderChangeLock(() => releaseHeldMemorySearch(token));
  // Then the rebuild the gateway pre-start asked for, which waited while memory
  // search was held off (TASK-3491): it settles its record, and builds the
  // index on the running gateway when the ask above did not.
  if (wrote) void startFirstMemoryIndex().finally(() => void startMemoryIndexRebuild());
  const setup = await getKnown(MEMORY_SHARD_SETUP_KEY).catch(() => ({ value: undefined, known: false }));
  if (setup.known && typeof setup.value !== "boolean") {
    const schedule = await readMemorySchedule();
    if (!schedule.enabled) await writeMemorySchedule({ ...schedule, ...TRIAL_MEMORY_SCHEDULE });
    await setMemoryShardEnabled(true);
    await refreshMemoryScheduler();
    void import("@/lib/prime-radiant/shard-index")
      .then((m) => m.reindexPrimeRadiantVault())
      .catch((err) => {
        console.warn("[trial-defaults] vault index catch-up did not finish:", err instanceof Error ? err.message : "error");
      });
    await setMemoryShardSetupComplete(true);
    wrote = true;
  }
  return wrote ? "applied" : "already";
}

/** What the claim did for ClawKeep, as the apply answers it. */
export type TrialClawkeepResult = "connected" | "none" | "failed";

/**
 * The schedule a trial's ClawKeep runs on: ClawKeep's own default slot and
 * retention (daily at 02:00, the newest 10 snapshots kept), switched on.
 */
export const TRIAL_CLAWKEEP_SCHEDULE = { ...DEFAULT_SCHEDULE, enabled: true };

/**
 * CLAWKEEP (TASK-3381): connected to the trial owner's portal account, with
 * scheduled backups on.
 *
 * AT THE APPLY, not after ClawBox AI's sign-in: ClawKeep holds its OWN
 * credential — the claim's optional `clawkeepToken` — and the apply's answer
 * says what happened. In order: config.toml's `server` set to the claim's
 * portal origin (the one place the daemon reads its portal from, so the token
 * is never sent to another one), the token stored where a device-code pairing
 * stores it (`~/.clawkeep/token`), ClawKeep marked set up (no wizard), and
 * auto-backup switched on at the default slot and retention and armed — the
 * schedule route's own sequence. Files and one store key the web server reads
 * as it goes: nothing stops or restarts the gateway or the web server. Each is
 * written only when it changes something, so the same claim twice changes
 * nothing and a second apply finishes a first that stopped half-way; an
 * auto-backup already on is left as it is.
 *
 * Not done: no passphrase — an open owner decision, so the first scheduled
 * run stops at ClawKeep's own "set a passphrase" state — and no listing of the
 * account's snapshots (a new trial account has none). A claim without the
 * field leaves ClawKeep exactly as it is. Never throws: a failure is logged
 * without the token or any body, answered `failed`, and the claim applies.
 */
export async function connectTrialClawkeep(
  claim: Pick<TrialClaim, "clawkeepToken" | "portalUrl">,
  // The sign-in task's reconnect after an account-switch unpair: the pairing
  // only. The schedule is the apply's, and an owner who switched auto-backup
  // off since then keeps it off. `afterAccountSwitchSince` (a
  // `clawkeepUnpairMark()` taken when the task started): only when the
  // save's account-switch guard unpaired ClawKeep since, the owner did not
  // unpair it since, and no token is there now — an owner's unpair or
  // pairing is never undone.
  opts: { pairingOnly?: boolean; afterAccountSwitchSince?: number } = {},
): Promise<TrialClawkeepResult> {
  const token = claim.clawkeepToken;
  if (!token) return "none";
  try {
    if (!(await isTrialBox())) return "none";
    const wrote: string[] = [];
    const pair = async () => {
      if (opts.afterAccountSwitchSince !== undefined
          && (!unpairedOnlyByAccountSwitchSince(opts.afterAccountSwitchSince) || (await readToken()) !== null)) {
        return false;
      }
      if (await writeConfigServer(claim.portalUrl)) wrote.push("server");
      if ((await readToken()) !== token) {
        await writeToken(token);
        wrote.push("token");
      }
      return true;
    };
    // The reconnect's guard and its token write under the lock the owner's
    // ClawKeep pair and unpair routes take: neither lands between them. The
    // apply's own connect has no guard and does not wait for the lock.
    if (!(await (opts.afterAccountSwitchSince !== undefined ? withProviderChangeLock(pair) : pair()))) return "none";
    if ((await getKnown(CLAWKEEP_SETUP_CONFIG_KEY)).value !== true) {
      await setClawKeepSetupComplete(true);
      wrote.push("set up");
    }
    const current = opts.pairingOnly ? null : await readScheduleSnapshot();
    // A schedule file that is there but cannot be read is not "off": left as it is.
    if (current?.unreadable) throw Object.assign(new Error("schedule unreadable"), { code: "schedule_unreadable" });
    if (current && !current.schedule.enabled) {
      const saved = await writeSchedule(TRIAL_CLAWKEEP_SCHEDULE);
      await refreshClawkeepScheduler(saved.schedule, saved.quotaHoldSinceMs);
      wrote.push("schedule");
    }
    console.log(`[trial-defaults] ClawKeep connected to the trial's portal (${wrote.join(", ") || "already"})`);
    return "connected";
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code;
    console.warn("[trial-defaults] ClawKeep could not be connected:", typeof code === "string" ? code : err instanceof Error ? err.name : "error");
    return "failed";
  }
}

/** The cards, in the order they run. A card's own step is one line here. */
const CLAIM_STEPS: readonly (readonly [string, (context: TrialClaimContext) => Promise<TrialStepResult>])[] = [
  ["voice", applyTrialVoiceDefaults],
  ["memory", applyTrialMemoryDefaults],
];

/**
 * Every card's claim-time default, then the ClawBox AI cloud defaults once for
 * all of them, so what the steps wrote is selected — the cloud voice, and the
 * cloud transcription any linked box gets — on Hermes as on OpenClaw (the
 * Hermes claim's save runs no applier of its own). Never rejects: each card is
 * attempted on its own, and a failure is logged and answered, never thrown.
 */
export async function runTrialClaimDefaults(token: string): Promise<Record<string, TrialStepResult>> {
  const done: Record<string, TrialStepResult> = {};
  try {
    if (!token.trim() || !(await isTrialBox())) return done;
    const context: TrialClaimContext = { token: token.trim(), harness: await getActiveHarness() };
    for (const [card, step] of CLAIM_STEPS) {
      try {
        done[card] = await step(context);
      } catch (err) {
        done[card] = "failed";
        console.warn(`[trial-defaults] ${card} could not be set up:`, err instanceof Error ? err.message : "error");
      }
    }
    await applyClawaiCloudDefaults({ trigger: "link" });
    console.log(`[trial-defaults] claim defaults: ${Object.entries(done).map(([card, result]) => `${card} ${result}`).join(", ")}`);
  } catch (err) {
    console.warn("[trial-defaults] the claim defaults did not finish:", err instanceof Error ? err.message : "error");
  }
  return done;
}

/** The mark `connectTrialClawkeep`'s `afterAccountSwitchSince` compares against. */
export { clawkeepUnpairMark };
