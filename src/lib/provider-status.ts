// One answer to "which AI providers is this box connected to, and which one is
// the default" — for EVERY provider, in a single call, on either harness.
//
// WHY THIS EXISTS. Before it, the connected/not state was discoverable only by
// selecting a provider in Settings and reading the panel that appeared for it:
// eight providers meant eight clicks to learn what the box was actually set up
// with, and four of them (the key-only ones) had no connected indicator at all.
// The strip that reads this is the fix, and the endpoint is what makes reading
// it one round-trip instead of one per provider.
//
// WHAT IT MAY NOT DO. Every field here is a status, never a credential: a
// state string, a label, an id. The rule is the one
// `/setup-api/chat/capabilities` already states — a page needs to know whether
// a provider WORKS, not what the key is — and it is enforced by a test that
// scans the response for token-shaped values.

import { getActiveHarness, type Harness } from "@/lib/harness";
import { isClawboxAiToken } from "@/lib/clawai-token";
import { hasClawaiToken } from "@/lib/harness/credentials";
import { clawaiTokenRejectedByPortal } from "@/lib/clawbox-ai-portal-tier";
import { readConfig, type OpenClawConfig } from "@/lib/openclaw-config";
import { readGatewayAuthProfile, readGatewayProviderAuth } from "@/lib/openclaw-auth-store";
import {
  CHATGPT_PROVIDER,
  CHATGPT_UI_PROVIDER,
  isOauthProfile,
  profileProviderId,
} from "@/lib/chatgpt-subscription";
import { get as getConfigValue } from "@/lib/config-store";
import {
  CLAWAI_PROVIDER,
  HERMES_PANEL_PROVIDERS,
  hermesProviderLabel,
} from "@/lib/hermes-providers";
import { getModelOptions, probeStillOwed } from "@/lib/hermes-model-options";
import { HERMES_LOCAL_REASONING_PROVIDER } from "@/lib/hermes-reasoning";
import { runHermesCli } from "@/lib/hermes-cli";
import {
  pluginHasSettingsRow,
  pluginRepairInProgress,
  readPluginRepairs,
  repairFor,
  type PluginRepairStage,
} from "@/lib/plugin-repair";
import { readProviderRunnable, type ProviderRunnable } from "@/lib/provider-runnable";
import { llamaCppModelName } from "@/lib/local-models";
import { EXTERNAL_ENGINE_PROVIDER, externalEngineDisplayName } from "@/lib/external-engine-shared";
import { readExternalEngine } from "@/lib/external-engine";

/**
 * What the strip paints, and the only five things it may say.
 *
 * `needs-reauth` is NOT a guess. It is the one genuinely diagnosable failure:
 * the box is POINTED AT this provider as its default and cannot authenticate to
 * it. That state is invisible today and is exactly the one worth a distinct
 * colour, because chat is broken until it is fixed. Anything else we cannot
 * tell apart from "never set up" gets `disconnected`, and anything we could not
 * ask about at all gets `unknown` rather than a cheerful default.
 *
 * `checking` and `unknown` are the two halves of what used to be one word, and
 * the split is the whole of TASK-663. `unknown` is a RESULT — we asked and the
 * source could not tell us. `checking` is the absence of a result: the harness
 * has not been reachable yet and no probe has happened at all. They looked the
 * same on the wire, so a box in its first seconds after a reboot painted every
 * provider "Unknown" under a "couldn't reach the agent" banner — a healthy box
 * reported as broken. A `checking` row therefore also counts for NOTHING
 * toward {@link ProviderStatusSummary.degraded}: there is no bad answer yet,
 * only no answer. It is time-bounded at the source, in EVERY branch, so a
 * harness that never comes back falls back to `unknown` and a degraded summary
 * rather than spinning for ever — see `probeStillOwed` in
 * `hermes-model-options.ts`, which asks systemd whether the dashboard's unit is
 * actually still starting and then bounds even that answer by the unit's own
 * `TimeoutStartSec` (`MAX_CHECKING_WINDOW_MS`).
 */
export type ProviderConnectionState =
  | "connected"
  | "disconnected"
  | "needs-reauth"
  | "checking"
  | "unknown";

/**
 * Which of a provider's credential stores a turn spends. A word the strip
 * paints, never the credential — see {@link ProviderStatusRow.credentialLane}.
 */
export type ProviderCredentialLane = "api-key" | "sign-in";

export interface ProviderStatusRow {
  /** The harness-native provider id. This is what `/providers/default` takes. */
  id: string;
  /** Vendor name for display. Brand names are not translated. */
  label: string;
  state: ProviderConnectionState;
  /** True for the provider the harness config actually names as its default. */
  isDefault: boolean;
  /**
   * Whether the box HOLDS a credential for this row, usable or not. The two
   * `needs-reauth` rows differ in exactly this: a refused ClawBox AI token or
   * a fenced Claude sign-in is still on the box (true), and the default left
   * with nothing — ClawBox AI's after its own sign-out — holds none (false).
   * The list offers a sign-out of the first and never of the second. Optional
   * for a client reading an older server; absent means "not said".
   */
  credentialHeld?: boolean;
  /**
   * WHICH of this row's credentials a turn would actually spend, when the box
   * files more than one under the provider: an API key, or a sign-in.
   *
   * OpenAI is the case this exists for. `openai:manual` (an API key) and
   * `openai:chatgpt` (the ChatGPT sign-in) are two independent stores filed
   * under one provider, and `auth.order.openai` decides which one runs — on the
   * box this was found on the KEY ran every turn while the owner, having just
   * added it beside the sign-in, could not find it anywhere in the UI. A single
   * "OpenAI GPT — Connected" row is deliberate (TASK-2055: a second row got
   * picked on a ChatGPT-only box and every turn was refused), so the row names
   * the lane instead of splitting.
   *
   * A STATUS, like every other field: a word for the store, never the
   * credential, its masked form or its id's contents. Absent means "not said"
   * — a box whose order could not be read, or a provider with one store, says
   * nothing rather than guessing. Only the OpenAI row carries it today.
   */
  credentialLane?: ProviderCredentialLane;
  /**
   * The owner's switch, orthogonal to `state`: a provider can be connected and
   * switched off at the same time, and the strip shows both facts. False only
   * for an id in `ai_disabled_providers`; see `provider-enablement.ts` for the
   * rule that keeps the default out of that list.
   */
  enabled: boolean;
  /**
   * Which Settings section configures this row, so a click on the chip lands
   * where the fix is. Local engines are configured in their own section and
   * saying "AI Provider" for them would send the user to a panel that cannot
   * change them.
   */
  section: "ai" | "localAi";
  /**
   * Present only when the boot script could not install or consent the plugin
   * this row runs on and switched it off so the gateway could start (TASK-606).
   * A row in this state is `disconnected` because it genuinely is — what this
   * adds is WHY, and something the owner can press.
   */
  needsRepair?: {
    /** What `openclaw plugins install` / `enable` takes, for the Retry. */
    pluginId: string;
    stage: PluginRepairStage;
    reason: string;
    atMs: number;
    /**
     * Present, and true, only while a repair of it is RUNNING — the owner's
     * Retry or the updater's after-update retry (TASK-1088). The row still
     * needs repair until that repair is proved; what changes is that the panel
     * says so instead of offering a second Retry over the first.
     */
    repairing?: true;
  };
}

export interface ProviderStatusSummary {
  harness: Harness;
  providers: ProviderStatusRow[];
  /** The default provider's id, or null when the box has none yet. */
  defaultProvider: string | null;
  /**
   * Provider ids dropped from `providers` because this box can run NO model
   * from them — the owner's ruling on TASK-668, and the only reason a curated
   * row ever goes missing.
   *
   * Carried rather than left implicit because "absent" and "the summary could
   * not be built" look the same to a client, and a second surface that renders
   * its own hard-coded provider list (the Connect panel) has to be able to tell
   * them apart: an empty array means every row it knows about may be shown.
   */
  unrunnable: string[];
  /**
   * True when the answer came from a fallback rather than from the live box —
   * a Hermes dashboard that did not respond, or an unreadable config. The strip
   * says so rather than painting a stale answer as fact.
   *
   * A harness that is merely still STARTING is not degraded: those rows say
   * `checking` and this stays false until the wait outlives the boot window.
   * See {@link ProviderConnectionState}.
   */
  degraded: boolean;
  /**
   * Plugins that need repair and have no Settings row of their own (TASK-738).
   *
   * A core bump can strand an entry for a plugin an older core bundled —
   * `byteplus`, `vydra`, `xiaomi` on the incident box — which refuses gateway
   * readiness until something switches it off. ClawBox does switch it off, and
   * the owner then has a provider that silently stopped existing unless he is
   * told: there is no Providers row and no Channels row for `vydra` to badge.
   * These are those rows, listed under the provider list with the same notice
   * and the same Retry every other repair uses.
   *
   * NOT filtered to the `not-installed` stage, on purpose: the rule is "no
   * other surface will draw this row", not "the updater wrote it". If the boot
   * script ever marks a plugin outside `ROW_PLUGIN_IDS`, that row belongs here
   * too rather than nowhere.
   *
   * Absent rather than empty on a box that could not be asked, and absent on
   * Hermes, where nothing writes the record at all.
   */
  unattachedRepairs?: {
    pluginId: string;
    stage: PluginRepairStage;
    reason: string;
    atMs: number;
  }[];
}

/** OpenClaw's AI-provider section offers exactly these, in this order. */
const OPENCLAW_PANEL_PROVIDERS: readonly { id: string; label: string }[] = [
  { id: "clawai", label: "ClawBox AI" },
  { id: "openai", label: "OpenAI GPT" },
  { id: "anthropic", label: "Anthropic Claude" },
  { id: "google", label: "Google Gemini" },
  { id: "openrouter", label: "OpenRouter" },
  // Last, so every row above keeps its place. An API key or a SuperGrok / X
  // Premium sign-in, both at `xai:default` — either makes the row connected.
  { id: "xai", label: "xAI Grok" },
];

const LOCAL_PROVIDER_LABELS: Record<string, string> = {
  llamacpp: "Gemma 4 (on-device)",
  ollama: "Ollama Local",
  // Hermes registers the on-device model under its own slug.
  clawlocal: "Gemma 4 (on-device)",
  // The owner's external AI engine in the Local AI slot (TASK-2376), the same
  // id on both harnesses; the row is named for its model below.
  [EXTERNAL_ENGINE_PROVIDER]: "External engine",
};

const LOCAL_PROVIDER_IDS = new Set(Object.keys(LOCAL_PROVIDER_LABELS));

/**
 * The local engine row's label on OpenClaw. A llama.cpp row is named for the
 * model the box runs ("Qwen 3.6 (on-device)" on a DGX Spark), by
 * `llamaCppModelName` over the `friendlyModelName` the Local AI card uses, so
 * the strip and the card name one model. The table's label is the fallback for
 * a box with no model stored.
 */
function openclawLocalRowLabel(provider: string, storedModel: unknown): string {
  if (provider === EXTERNAL_ENGINE_PROVIDER && typeof storedModel === "string" && storedModel) {
    return externalEngineRowLabel(storedModel);
  }
  if (provider === "llamacpp" && typeof storedModel === "string") {
    const name = llamaCppModelName(storedModel);
    if (name) return `${name} (on-device)`;
  }
  return LOCAL_PROVIDER_LABELS[provider];
}

/** "Qwen3-32B (external engine)" — the model first, as the chat header shows it. */
function externalEngineRowLabel(modelOrRef: string): string {
  return `${externalEngineDisplayName(modelOrRef)} (external engine)`;
}

/**
 * Collapse OpenClaw's wire spellings of one vendor onto one id, so a provider
 * cannot appear twice in a strip whose whole job is to be scannable. Mirrors
 * the normaliser `/setup-api/ai-models/status` already uses; kept in step with
 * it deliberately, because a row the two disagreed about would show as
 * connected in one place and absent in the other.
 *
 * OpenClaw only. Hermes' ids are already canonical (`gemini`, `openai-codex`,
 * `clawlocal`) and are used verbatim — this would fold `openai-codex` onto
 * `openai`, an id no Hermes row carries. `canonicalProviderId` is the
 * harness-aware entry point.
 */
export function normalizeProviderId(provider: string | null | undefined): string | null {
  if (!provider) return null;
  const normalized = provider.trim().toLowerCase();
  if (!normalized) return null;
  if (normalized === "deepseek" || normalized === "clawai") return "clawai";
  if (normalized.startsWith("openai") || normalized === "codex") return "openai";
  if (normalized.startsWith("google")) return "google";
  if (normalized.startsWith("anthropic")) return "anthropic";
  if (normalized.startsWith("openrouter")) return "openrouter";
  if (normalized.startsWith("ollama")) return "ollama";
  if (normalized.startsWith("llamacpp")) return "llamacpp";
  return normalized;
}

/**
 * The id a provider is keyed by in the status rows — and therefore in the
 * owner's disabled list, which must match those rows exactly or a switch
 * flipped on one id would never be seen on the other.
 */
export function canonicalProviderId(harness: Harness, provider: string | null | undefined): string | null {
  if (harness === "openclaw") return normalizeProviderId(provider);
  const trimmed = provider?.trim().toLowerCase();
  return trimmed || null;
}

/**
 * Config-store key for the providers the owner has switched off: an array of
 * canonical ids. Read here, because the status is what stamps `enabled` on
 * every row; written only by `provider-enablement.ts`, which owns the rule.
 */
export const DISABLED_PROVIDERS_KEY = "ai_disabled_providers";

/**
 * The stored list as a set, tolerant of anything that is not one: the store
 * is hand-editable JSON, and a malformed value must read as "nothing disabled"
 * rather than take the status endpoint down.
 */
export function parseDisabledProviders(raw: unknown): Set<string> {
  if (!Array.isArray(raw)) return new Set();
  return new Set(raw.filter((id): id is string => typeof id === "string" && id.length > 0));
}

function sectionFor(id: string): "ai" | "localAi" {
  return LOCAL_PROVIDER_IDS.has(id) ? "localAi" : "ai";
}

/** Is this row one of the on-device engines (Settings → Local AI), not a cloud sign-in? */
export function isLocalProviderRow(id: string): boolean {
  return LOCAL_PROVIDER_IDS.has(id);
}

/**
 * The name a row is shown under, for a server sentence about it (the
 * provider sign-out's refusals) — the same label the rows themselves carry.
 */
export function providerRowLabel(harness: Harness, id: string): string {
  if (harness === "hermes") return hermesProviderLabel(id);
  return OPENCLAW_PANEL_PROVIDERS.find((p) => p.id === id)?.label ?? LOCAL_PROVIDER_LABELS[id] ?? id;
}

/** A row before the owner's switch is stamped on it; see `readProviderStatus`. */
type UnstampedRow = Omit<ProviderStatusRow, "enabled">;
interface UnstampedSummary extends Omit<ProviderStatusSummary, "providers" | "unrunnable"> {
  providers: UnstampedRow[];
}

/**
 * The one place the five states are decided, so the two harness paths cannot
 * drift into disagreeing about what "connected" means.
 *
 * `credentialed === null` means the source could not tell us (Hermes' on-disk
 * catalogue carries no auth state), which is `unknown` — never `disconnected`.
 * Painting "not connected" over a provider we simply failed to ask about is the
 * failure mode most likely to send someone to re-enter a key that was fine.
 */
/**
 * Has the portal already refused THIS box's ClawBox AI token?
 *
 * CACHE-ONLY, which is the whole point: this reader probes nothing and is
 * polled, so it answers from what `/setup-api/ai-models/status` has already
 * asked (every 30 s, while any client is open) and says "nobody has asked" on a
 * cold process — no request, and not even a credential read. A cold answer
 * keeps beta's row exactly as it was.
 *
 * Why it belongs here at all: `credentialed` is credential PRESENCE, so a
 * revoked token painted the cyan dot and the word "Connected" on the one screen
 * the chat's own "reconnect it in Settings" sends the customer to (TASK-419).
 * `needs-reauth` is the state that was written for exactly this — "the box is
 * pointed at this provider and cannot authenticate to it".
 */
function clawaiTokenRefused(): boolean {
  return clawaiTokenRejectedByPortal();
}

function stateFor(
  credentialed: boolean | null,
  isDefault: boolean,
  /** True while the harness has not been reachable YET — see
   *  {@link ProviderConnectionState}. Only ever splits the `null` case. */
  awaitingProbe = false,
): ProviderConnectionState {
  if (credentialed === true) return "connected";
  if (credentialed === null) return awaitingProbe ? "checking" : "unknown";
  return isDefault ? "needs-reauth" : "disconnected";
}

/**
 * Hermes: the live dashboard already answers this for every provider at once
 * (`authenticated` per row) and `getModelOptions` is the memoised reader for
 * it, so the aggregate costs no more than the panel's own existing load.
 */
async function readHermesStatus(): Promise<UnstampedSummary> {
  const payload = await getModelOptions();
  const byId = new Map(payload.providers.map((row) => [row.id, row]));
  const defaultProvider = payload.current.provider || null;

  // The panel's providers, plus ClawBox AI, plus whatever the box is actually
  // set to. That last term matters: a provider configured through Hermes' own
  // dashboard is not in our curated list, and leaving it out would show a box
  // with a working default as having no default at all.
  const ids: string[] = [CLAWAI_PROVIDER, ...HERMES_PANEL_PROVIDERS.map((p) => p.id)];
  if (defaultProvider && !ids.includes(defaultProvider)) ids.push(defaultProvider);
  // The external engine is the Local AI slot (TASK-2376): listed while it is
  // selected even when the chat is on a cloud provider, as the on-device row is.
  const externalEngine = await readExternalEngine();
  if (externalEngine && !ids.includes(EXTERNAL_ENGINE_PROVIDER)) ids.push(EXTERNAL_ENGINE_PROVIDER);
  // The on-device row too, from the same key OpenClaw's is listed from below:
  // without it the panel cannot offer Local-only mode until the chat is on it (TASK-3993).
  const localEngine = await getConfigValue("local_ai_provider").catch(() => null);
  if (localEngine && !externalEngine && !ids.includes(HERMES_LOCAL_REASONING_PROVIDER)) ids.push(HERMES_LOCAL_REASONING_PROVIDER);

  // Asked once, outside the loop: it reads config and the config store, and the
  // answer is the same for every row that consults it.
  const [clawaiLinked, clawaiKeyInHarness] = await Promise.all([
    hasClawaiToken(),
    clawaiKeyInHarnessStore(),
  ]);
  const clawaiRefused = clawaiTokenRefused();

  // Did the live dashboard actually answer? `stale` is set on every fallback
  // path (dashboard down, disk-catalog cold start). It draws the line between
  // "we asked and ClawBox AI is simply not linked" (disconnected) and "we could
  // not ask at all" (unknown) — the ONLY case ClawBox AI is still allowed to be
  // unknown, because its link state is otherwise fully knowable from our own
  // stores.
  const probeAnswered = !payload.stale;

  // ...and if it did not, has it simply not had a chance yet? The dashboard is
  // not up when this server is (~11-12 s after every boot and after every
  // restart we ourselves trigger). `probeStillOwed` is the one place that
  // knows: it asks systemd whether the unit is still starting, and bounds that
  // answer as well as its own clock. Within the window a row with no auth state
  // is `checking`, not `unknown`, and the summary is not degraded — there is no
  // bad answer yet, only no answer. Once the unit has died, or either bound is
  // spent, every row goes back to today's behaviour.
  //
  // Guarded on `stale` as well: `probeStillOwed` describes the DASHBOARD, and
  // on a payload that did come from the live dashboard a row it declined to
  // judge is a real result that keeps its own word.
  const awaitingProbe = payload.stale === true && await probeStillOwed();

  const providers = ids.map((id) => {
    const isDefault = id === defaultProvider;
    const reported = byId.get(id)?.authenticated ?? null;
    // ClawBox AI's row is decided by the CREDENTIAL, in either of its homes:
    // ClawBox's own store (`hasClawaiToken`) or the harness's
    // `providers.clawai.api_key`. The dashboard's `authenticated` flag cannot
    // decide it — Hermes sets that flag for any user-defined provider whose
    // block has a base_url, key or no key, and the block outlives the token.
    //
    // Both homes matter, and the history says why. Reading only OUR store once
    // called a live linked box "Needs sign-in" (its token was Hermes' to hold;
    // caught on a device). Trusting only the dashboard's flag then called a
    // box whose token had been removed "Connected" (seen on a device too). The
    // harness's own key is the read that reconciles the two.
    //
    // A harness read that FAILED (timeout, killed CLI) is `null`, never "no
    // key": that row goes to "unknown", not to a "Needs sign-in" over a box
    // whose chat may be working. A box that plainly never linked ClawBox AI —
    // no credential anywhere, and the dashboard answered — is NOT CONNECTED,
    // not "unknown"; that word is reserved for a probe that could not say.
    // Hermes answers `authenticated: true` for ANY user-defined provider whose
    // block has a base_url — it never checks for a key. `providers.clawai` is
    // exactly such a block, and it outlives the credential: a box whose token
    // was removed kept reading "ClawBox AI: Connected" while `hasToken` was
    // false one route over. So for our own row the credential is the answer —
    // ours in the store or the harness's in `providers.clawai.api_key` — and
    // Hermes' flag only decides between "disconnected" and "unknown" while
    // the probe has not answered.
    const credentialed = id === CLAWAI_PROVIDER
      ? (clawaiLinked || clawaiKeyInHarness === true
        ? true
        : clawaiKeyInHarness === null
          ? null
          : (probeAnswered || reported !== null ? false : null))
      : reported;
    return {
      id,
      label: id === EXTERNAL_ENGINE_PROVIDER && externalEngine
        ? externalEngineRowLabel(externalEngine.modelId)
        : hermesProviderLabel(id, byId.get(id)?.name),
      state: id === CLAWAI_PROVIDER && clawaiRefused && credentialed === true
        ? "needs-reauth"
        : stateFor(credentialed, isDefault, awaitingProbe),
      isDefault,
      credentialHeld: credentialed === true,
      section: sectionFor(id),
    };
  });

  return { harness: "hermes", providers, defaultProvider, degraded: payload.stale && !awaitingProbe };
}

export { isClawboxAiToken } from "@/lib/clawai-token";

const ANTHROPIC_PROVIDER = "anthropic";

/**
 * How old a PENDING refresh marker has to be before it is nobody's any more.
 * Core gives one refresh call two minutes (`OAUTH_REFRESH_CALL_TIMEOUT_MS`,
 * 120 s on 2026.9.4) and then settles the marker one way or the other; this is
 * that ceiling and a margin. A marker still pending past it lost its owner —
 * a gateway stopped mid-renewal — and core never settles it: measured, a turn
 * waits out the two minutes on it, throws, and leaves it pending.
 */
const ORPHANED_REFRESH_MS = 150_000;

/**
 * Is this box's Claude SIGN-IN one the gateway will never use?
 *
 * `auth.profiles` in openclaw.json is metadata: it says a sign-in was filed,
 * and the credential it names lives in the gateway's own store. Core swaps an
 * OAuth credential there for an inert marker before each refresh and makes the
 * marker terminal on ANY refresh error — on the box this was found on
 * (2026-10-10), a DNS failure right after resume. Every turn then died with
 * "No API key found for provider anthropic" while the strip said Connected,
 * and the chat's own sentence sent the owner to reconnect Anthropic on the one
 * screen that called it connected. It recurs on any box that renews its token
 * while offline.
 *
 * POSITIVE EVIDENCE ONLY. True when the sign-in is all the box has for
 * Anthropic — every anthropic profile is oauth-mode and no key sits under a
 * provider definition — and the store was READ and holds a DEAD marker at each
 * of them. No store, an unreadable one, no profile there, a healthy profile:
 * all false. This takes "connected" away from a sign-in the store shows the
 * gateway cannot use, and is never a second way to say "disconnected".
 *
 * A DEAD marker, not any marker. Core commits a PENDING one before every
 * renewal and swaps the new credential in when the token endpoint answers, so
 * a healthy sign-in holds one for that round trip about three times a day —
 * measured against 2026.9.4, for as long as the endpoint took. Read as dead,
 * that was "Needs sign-in" on a working box, a greyed header row and a refused
 * model pick, and the Providers strip kept the answer, because it re-reads
 * only on a change. So: the marker core made terminal (`failed`), or a pending
 * one whose row has not been written for longer than core lets one refresh
 * run ({@link ORPHANED_REFRESH_MS}). The row's timestamp is never earlier than
 * the marker's own write, so that age can only be understated — by anything
 * but the wall clock stepping forward under a renewal in flight (the box has
 * no RTC), which reads dead for what is left of that one round trip.
 *
 * WHAT IT CANNOT SEE. A key the gateway takes from an environment — its unit's
 * own, `<stateDir>/.env`, the config's `env` block — is no part of this
 * evidence: a box hand-configured that way beside a dead sign-in reads
 * needs-reauth here while its turns still answer.
 *
 * Two read-only sqlite opens per sign-in at most (the shared store, and the
 * main agent's own database beside it — its copy of the id is the one a turn
 * resolves), and only on a box that has such a sign-in — no CLI start, no
 * gateway RPC. Exported for `/setup-api/chat/model`, so the strip and the chat
 * header ask ONE function and cannot disagree.
 */
export function claudeSignInFenced(config: OpenClawConfig): boolean {
  return oauthSignInFenced(config, ANTHROPIC_PROVIDER);
}

/**
 * Is this box's ChatGPT SIGN-IN one the gateway will never use? The same
 * question as {@link claudeSignInFenced}, for the same reason, asked of the
 * `openai` row's OAuth profile (`openai:chatgpt`): the mechanism is core's, not
 * Claude's — it fences ANY OAuth credential before a refresh and makes the
 * fence terminal on any refresh error — and it was met on a ChatGPT profile
 * (SUP-1023, 2026.11.3: an `expires: 1` row whose access and refresh were
 * markers, left by a refresh that could not reach the token endpoint).
 *
 * Without it a re-sign-in that was rolled back, or an expired renewal, left the
 * OpenAI card reading "Connected" over a credential every turn died on. A key
 * of the owner's own beside it (an OpenAI API key profile or provider key) means
 * the gateway can still run, so this answers false; ClawBox AI's `claw_` token,
 * which rides in the `openai` provider slot for images and voice, is not one.
 */
export function chatgptSignInFenced(config: OpenClawConfig): boolean {
  return oauthSignInFenced(config, CHATGPT_ROW_PROVIDER, (key) => typeof key !== "string" || !isClawboxAiToken(key));
}

/** The row `normalizeProviderId` files every OpenAI credential under. */
const CHATGPT_ROW_PROVIDER = "openai";

/**
 * Which of a provider's credentials a turn would spend — `api-key` or
 * `sign-in` — or undefined when the box cannot say.
 *
 * WHY A LANE AND NOT A ROW. `openai:manual` (an API key) and `openai:chatgpt`
 * (the ChatGPT sign-in) are two independent stores filed under one provider,
 * and both make the one row read "Connected". The row must stay single
 * (TASK-2055: two OpenAI rows got the wrong one picked on a ChatGPT-only box
 * and every turn was refused), so what it owes the owner is a word for which
 * store runs. Found on a box where the API key had just been pasted beside the
 * sign-in and no surface said the key was the one answering.
 *
 * HOW IT IS READ, in core's own precedence:
 *
 * 1. A key written onto the provider definition (`models.providers.openai`)
 *    wins outright. Core reads that entry BEFORE any auth profile and pins the
 *    provider to api-key mode, filtering the sign-in out of its own provider
 *    (see `clawbox-ai-models.ts` for the measured 401s). ClawBox AI's `claw_`
 *    token also rides in the `openai` slot for images and voice; it is not an
 *    OpenAI account and says nothing about this row, so it is skipped.
 * 2. Otherwise the profiles filed under the provider, in the order core tries
 *    them: its STORED order when one exists, else the config's `auth.order`.
 *    One read-only store open, this provider only — the same kind and cost
 *    `claudeSignInFenced` already pays while a Claude sign-in is on the box.
 *
 * Undefined rather than a guess when there is nothing to name: no profile, an
 * unreadable store (the truth is in a file this reader could not open, so the
 * config's order can be stale against it), or two profiles and no stated order
 * at all. Listing order is deliberately NOT
 * used as a tie-break — it is how this file happens to be written, not a
 * decision anyone made, and a row that says "using API key" because of a
 * `Record`'s key order would be confidently wrong in exactly the case this
 * field exists for. The strip treats absence as "not said".
 */
export function providerCredentialLane(
  config: OpenClawConfig,
  provider: string,
): ProviderCredentialLane | undefined {
  const laneOfType = (type: string): ProviderCredentialLane => (type.trim().toLowerCase() === "oauth" ? "sign-in" : "api-key");

  for (const [wireId, definition] of Object.entries(config.models?.providers ?? {})) {
    if (normalizeProviderId(wireId) !== provider) continue;
    const key = (definition as { apiKey?: unknown } | undefined)?.apiKey;
    if (!keyHoldsCredential(key)) continue;
    // A SecretRef is a credential of the owner's own (core resolves it); only
    // a literal ClawBox AI token is a different vendor's credential in this slot.
    if (typeof key === "string" && isClawboxAiToken(key)) continue;
    return "api-key";
  }

  const lanes = new Map<string, ProviderCredentialLane>();
  for (const [profileKey, entry] of Object.entries(config.auth?.profiles ?? {})) {
    if (normalizeProviderId(profileProviderId(profileKey, entry)) !== provider) continue;
    lanes.set(profileKey, isOauthProfile(entry) ? "sign-in" : "api-key");
  }

  // Core's stored order outranks the config one, and a profile can live in the
  // store alone (a sign-in added with `openclaw models auth login`). Never
  // throws; a v1 or Hermes home answers `no-store` and changes nothing.
  const stored = readGatewayProviderAuth(provider);
  if (stored.kind === "present") {
    for (const profile of stored.profiles) {
      if (!lanes.has(profile.profileId)) lanes.set(profile.profileId, laneOfType(profile.type));
    }
  }
  // An UNREADABLE store is not a store without an order, nor one without
  // profiles. The truth exists in a file this reader could not open: it can
  // hold a sign-in the config never lists, and its order can outrank the
  // config's. Guessing from the config here, even from a single profile,
  // would be exactly the confident wrong answer this field exists to prevent.
  if (stored.kind === "unreadable") return undefined;
  if (lanes.size === 0) return undefined;
  if (lanes.size === 1) return [...lanes.values()][0];

  const configuredOrder = config.auth?.order?.[provider];
  const order = (stored.kind === "present" ? stored.order : null)
    ?? (Array.isArray(configuredOrder) ? configuredOrder.filter((id) => typeof id === "string") : null);
  if (!order) return undefined;
  for (const profileId of order) {
    const lane = lanes.get(profileId);
    if (lane) return lane;
  }
  return undefined;
}

/**
 * Does a provider definition's `apiKey` name a credential of its own?
 *
 * BOTH SPELLINGS ARE REAL, and reading only one of them is the defect this
 * closes. A literal string is the key itself. A non-empty OBJECT is the
 * SecretRef core resolves (`{source, provider, id}`): the key lives in the
 * secret store, and whether that ref still resolves is `openclaw secrets audit`'s
 * answer, not this reader's — the same reading {@link oauthSignInFenced} has
 * always made. Tested for the string alone, a SecretRef-keyed provider read as
 * having no credential: on a box whose OpenRouter key was filed as a file ref
 * (2026-11-30) the strip said "disconnected", the row was not listed and the
 * chat picker offered none of its models, while a gateway turn on
 * `openrouter/auto` answered normally.
 */
export function keyHoldsCredential(value: unknown): boolean {
  if (typeof value === "string") return value.trim() !== "";
  return !!value && typeof value === "object" && Object.keys(value as object).length > 0;
}

/**
 * The shared body: every OAuth profile filed under `provider` is a dead marker
 * in the gateway's store, and nothing else of the owner's could answer.
 * `countsAsKey` says which provider-definition keys are credentials of that
 * provider's own (all of them, unless the caller knows better).
 */
function oauthSignInFenced(
  config: OpenClawConfig,
  provider: string,
  countsAsKey: (key: unknown) => boolean = () => true,
): boolean {
  for (const [wireId, definition] of Object.entries(config.models?.providers ?? {})) {
    const key = (definition as { apiKey?: unknown } | undefined)?.apiKey;
    // A string, or the SecretRef object core resolves (`{source, provider, id}`): either is a key of its own.
    const keyed = keyHoldsCredential(key);
    if (keyed && countsAsKey(key) && normalizeProviderId(wireId) === provider) return false;
  }
  const signIns: string[] = [];
  for (const [profileKey, entry] of Object.entries(config.auth?.profiles ?? {})) {
    if (normalizeProviderId(profileProviderId(profileKey, entry)) !== provider) continue;
    // An API key or a setup token beside the sign-in is a credential of its
    // own, and the gateway can run on it whatever the sign-in's state.
    if (!isOauthProfile(entry)) return false;
    signIns.push(profileKey);
  }
  return signIns.length > 0 && signIns.every((profileId) => {
    const stored = readGatewayAuthProfile(profileId);
    if (stored.kind !== "present") return false;
    if (stored.fence === "failed") return true;
    return stored.fence === "pending"
      && stored.storeUpdatedAtMs !== null
      && Date.now() - stored.storeUpdatedAtMs > ORPHANED_REFRESH_MS;
  });
}

/**
 * The providers `openclaw.json` holds a credential for: an auth profile filed
 * under the provider, or a key under its provider definition. ONE reader for
 * the Providers strip and the chat picker (`/setup-api/chat/model`), so the two
 * cannot disagree about who is connected — and the picker offers no row the
 * gateway has nothing to authenticate with (TASK-2055).
 *
 * The auth-profile MODE splits OpenAI into the picker's two rows. Both
 * credentials are filed under `openai`, but an OAuth profile is the ChatGPT
 * sign-in — the `codex` row ({@link CHATGPT_UI_PROVIDER}), which routes only
 * the subscription's models — and a key or token is the API-key row. Read as
 * one provider, a box signed in with ChatGPT alone offered "OpenAI GPT" too,
 * and every pick on it was refused. The strip folds the two back into its one
 * OpenAI row through {@link normalizeProviderId}.
 *
 * `normalize` collapses aliases BEFORE ids are counted, for the reason
 * `subscriptionOnlyProviders` spells out (deepseek and clawai are one provider
 * under two names). Pure and synchronous: no store, no CLI, no probe.
 */
export function credentialedProviders(
  config: OpenClawConfig,
  normalize: (provider: string) => string | null = normalizeProviderId,
): Set<string> {
  const credentialed = new Set<string>();
  const add = (provider: string) => {
    const id = normalize(provider);
    if (id) credentialed.add(id);
  };
  for (const [profileKey, entry] of Object.entries(config.auth?.profiles ?? {})) {
    const provider = profileProviderId(profileKey, entry);
    if (!provider) continue;
    add(isOauthProfile(entry) && provider === CHATGPT_PROVIDER ? CHATGPT_UI_PROVIDER : provider);
  }
  for (const [wireId, definition] of Object.entries(config.models?.providers ?? {})) {
    const key = (definition as { apiKey?: unknown } | undefined)?.apiKey;
    if (!keyHoldsCredential(key)) continue;
    if (typeof key !== "string") {
      // A SecretRef is a credential of its own, and core is what resolves it.
      // It cannot be classified as a ClawBox AI token: that test reads the
      // token's shape, and what the config holds here is the ref, not the value.
      add(wireId);
      continue;
    }
    // ClawBox AI's images and cloud voice ride in the `openai` slot — its
    // OpenAI-compatible routes on our proxy, keyed with the claw_ token. That
    // is a ClawBox AI credential wherever it sits, not an OpenAI account, and
    // a box with only ClawBox AI linked was reading "OpenAI: Connected".
    add(isClawboxAiToken(key) ? CLAWAI_PROVIDER : wireId);
  }
  return credentialed;
}

/**
 * OpenClaw: `openclaw.json` is the answer for every row but one. A provider is
 * connected when {@link credentialedProviders} says so — the reader
 * `/setup-api/chat/model` builds its dropdown from, so the strip and the chat
 * can never disagree about who is available. The one exception is a Claude
 * sign-in the gateway's store holds only a dead marker for
 * ({@link claudeSignInFenced}).
 */
async function readOpenclawStatus(): Promise<UnstampedSummary> {
  const config = await readConfig();
  const credentialed = credentialedProviders(config);
  // The ClawBox AI credential can live in the config store instead of the
  // config file (a box migrated from a Hermes install), and `hasClawaiToken`
  // is the helper that knows both homes.
  const clawaiRefused = clawaiTokenRefused();
  if (await hasClawaiToken()) credentialed.add(CLAWAI_PROVIDER);
  // Asked once, and only of a row that would otherwise read Connected.
  const claudeFenced = credentialed.has(ANTHROPIC_PROVIDER) && claudeSignInFenced(config);
  // And the ChatGPT sign-in, by the same rule (SUP-1023).
  const chatgptFenced = credentialed.has(CHATGPT_ROW_PROVIDER) && chatgptSignInFenced(config);
  // Which OpenAI credential runs: his pasted key or the sign-in he already had.
  // Only asked of a row that holds one — a provider with nothing to name gets
  // no line, and no store read.
  // Not while the sign-in is fenced: a credential the gateway has already
  // rejected is not the one a turn spends, and the row's state already says so.
  const openaiLane = credentialed.has(CHATGPT_ROW_PROVIDER) && !chatgptFenced
    ? providerCredentialLane(config, CHATGPT_ROW_PROVIDER)
    : undefined;

  const primary = config.agents?.defaults?.model?.primary ?? null;
  const defaultProvider = normalizeProviderId(primary ? primary.split("/")[0] : null);

  const rows: { id: string; label: string }[] = [...OPENCLAW_PANEL_PROVIDERS];

  // The configured local engine, when there is one. It belongs in a strip
  // titled "what is connected" even though it is configured elsewhere — the
  // `section` field is what keeps a click on it honest.
  const storedLocal = await getConfigValue("local_ai_provider").catch(() => null);
  const localProvider = normalizeProviderId(
    typeof storedLocal === "string" ? storedLocal : null,
  );
  if (localProvider && LOCAL_PROVIDER_IDS.has(localProvider)) {
    const storedModel = await getConfigValue("local_ai_model").catch(() => null);
    rows.push({ id: localProvider, label: openclawLocalRowLabel(localProvider, storedModel) });
    credentialed.add(localProvider);
  }
  if (defaultProvider && !rows.some((r) => r.id === defaultProvider)) {
    rows.push({
      id: defaultProvider,
      // The setup wizard's scope "primary" stores no local engine, so a box
      // whose local model came from there reaches this row from its primary.
      label: LOCAL_PROVIDER_IDS.has(defaultProvider)
        ? openclawLocalRowLabel(defaultProvider, primary)
        : defaultProvider,
    });
  }

  const providers = rows.map(({ id, label }) => {
    const isDefault = id === defaultProvider;
    return {
      id,
      label,
      // No `awaitingProbe` here, deliberately: this reader PROBES NOTHING. It
      // answers from whatever `openclaw.json` it just read, so `credentialed`
      // is a definite yes or no for every row and there is no window in which
      // a probe answer is owed. OpenClaw's gateway has no equivalent to ask
      // either — its only non-WebSocket endpoints are the `/healthz`,
      // `/readyz` and `/startupz` liveness probes, none of which carries
      // provider auth.
      //
      // A separate question, deliberately NOT answered here: `readConfig`
      // collapses every read failure (EACCES, a file caught half-written by a
      // concurrent `config set`) into `{}`, so an unreadable config reads as
      // "nothing configured" rather than as `degraded` — which is what the
      // summary's own doc promises. Same shape of false failure as the one
      // this fix addresses, different reader, and it needs `readConfigStrict`
      // rather than a probe state.
      state: (id === CLAWAI_PROVIDER && clawaiRefused && credentialed.has(id))
        || (id === ANTHROPIC_PROVIDER && claudeFenced)
        || (id === CHATGPT_ROW_PROVIDER && chatgptFenced)
        ? "needs-reauth"
        : stateFor(credentialed.has(id), isDefault),
      isDefault,
      credentialHeld: credentialed.has(id),
      ...(id === CHATGPT_ROW_PROVIDER && openaiLane ? { credentialLane: openaiLane } : {}),
      section: sectionFor(id),
    };
  });

  return { harness: "openclaw", providers, defaultProvider, degraded: false };
}

/**
 * Does the harness hold a ClawBox AI key in its own store?
 *
 * `true` / `false` / `null` (could not ask). Asked with the CLI directly rather
 * than through `hermes-config-cache`: that cache memoises VALUES for the life
 * of the file, and this value is a credential — the rest of the codebase keeps
 * that stdout away from every log and dump, and a memo would be one more copy.
 * Only the boolean is kept, and only for a short while, because the strip is
 * polled and the CLI costs ~600 ms per ask.
 */
let clawaiKeyProbe: { at: number; value: boolean | null } | null = null;
const CLAWAI_KEY_PROBE_TTL_MS = 30_000;

/**
 * Drop the remembered answer: the provider sign-out has just taken the key
 * out of Hermes' config, and the row must not read "Connected" for another
 * 30 s over a key that is gone.
 */
export function forgetClawaiKeyProbe(): void {
  clawaiKeyProbe = null;
}
async function clawaiKeyInHarnessStore(): Promise<boolean | null> {
  if (clawaiKeyProbe && Date.now() - clawaiKeyProbe.at < CLAWAI_KEY_PROBE_TTL_MS) return clawaiKeyProbe.value;
  let value: boolean | null;
  try {
    const res = await runHermesCli(["config", "get", `providers.${CLAWAI_PROVIDER}.api_key`], { timeoutMs: 10_000 });
    if (res.code === 0) value = res.stdout.trim().length > 0;
    // `hermes config get` on an unset key: "Config key not set: …", non-zero.
    else if (/not set/i.test(`${res.stdout}\n${res.stderr}`)) value = false;
    else value = null;
  } catch {
    value = null;
  }
  clawaiKeyProbe = { at: Date.now(), value };
  return value;
}

/**
 * The catalogues that answer for one ROW.
 *
 * A row can stand for more than one: `codex` — the ChatGPT-subscription
 * catalogue — normalises onto the `openai` row, and a box signed in to ChatGPT
 * with no API key runs on the one while the other has nothing.
 */
const CATALOGUES_BY_ROW: ReadonlyMap<string, readonly string[]> = new Map(
  Object.entries({
    clawai: ["clawai"],
    openai: ["openai", "codex"],
    anthropic: ["anthropic"],
    google: ["google"],
    openrouter: ["openrouter"],
    xai: ["xai"],
  }),
);

/**
 * "Can this box run any model from the provider this ROW stands for?"
 *
 * `none` demands UNANIMITY, and every catalogue behind the row must actually
 * have answered: one `some` keeps the row, and so does one that nobody has
 * asked about. That is what stops a ChatGPT-subscription box losing its OpenAI
 * row because the API-key catalogue is empty — and, since `codex` has no
 * enumeration on this core at all (`hasNoEnumerationOnThisCore` in the catalog
 * route), it means the OpenAI row is never hidden today. Deliberate: the
 * alternative is hiding the row a subscription box actually runs on.
 */
export function providerRowRunnable(
  rowId: string,
  verdicts: Map<string, ProviderRunnable>,
): ProviderRunnable {
  const catalogues = CATALOGUES_BY_ROW.get(rowId) ?? [rowId];
  let sawNone = false;
  for (const catalogue of catalogues) {
    const verdict = verdicts.get(catalogue);
    if (verdict === "some") return "some";
    if (verdict === "none") sawNone = true;
    else return "unknown";
  }
  return sawNone ? "none" : "unknown";
}

/**
 * The aggregate, for whichever harness this box runs.
 *
 * Never throws: a box that cannot answer reports `degraded` with no rows,
 * because the strip's job is to be readable at a glance and a confidently wrong
 * "not connected" is worse than an honest "could not ask".
 */
export async function readProviderStatus(): Promise<ProviderStatusSummary> {
  const harness = await getActiveHarness().catch(() => "openclaw" as Harness);
  try {
    const summary = harness === "hermes" ? await readHermesStatus() : await readOpenclawStatus();
    // Stamped once, here, rather than inside each reader: the switch is the
    // same fact on both harnesses, and one site cannot disagree with itself
    // about what "enabled" means.
    const disabled = parseDisabledProviders(
      await getConfigValue(DISABLED_PROVIDERS_KEY).catch(() => null),
    );
    // Same reason, same place: what the boot script could not make loadable is
    // one fact about the box, and stamping it here keeps the two harness
    // readers from having to know about it at all. On Hermes the file never
    // exists and this is an empty map, so the badge is absent by construction.
    const repairs = await readPluginRepairs();
    // TASK-668, the owner's ruling: a provider this box can run NO model from
    // is not offered at all. The verdict is read from what the enumeration the
    // catalog route already performs recorded — no probe, no fork — and a
    // provider with no recorded answer keeps its row exactly as on beta.
    //
    // OpenClaw only. Hermes' rows carry a `total` from the dashboard, but a
    // zero there is documented (see `shouldEnforcePairing` in
    // hermes-model-options.ts) as "credentialed and its /v1/models could not be
    // enumerated" as often as "serves nothing" — the two are indistinguishable
    // under `include_unconfigured=true`, so hiding on it would delete a working
    // provider. Hermes keeps every panel row until that answer exists.
    const verdicts = summary.harness === "openclaw"
      ? await readProviderRunnable().catch(() => new Map<string, ProviderRunnable>())
      : new Map<string, ProviderRunnable>();
    const candidates = summary.providers
      .filter((row) => {
        // The connection state is NOT consulted, and that is a change of mind
        // with a reason. It was, so that hiding a row could never take away the
        // way out of the state that hid it — but the way out is the "Connect AI
        // Provider" list, and that list no longer hides anything (see
        // `AIModelsStep`). The strip answers "what is this box set up with and
        // can it run"; a provider it can run nothing from does not belong in
        // that answer whether or not a credential is sitting there.
        //
        // The provider the box is POINTED AT is never named. It is the reason
        // chat is broken, and a row nobody can see is a row nobody can change.
        if (row.isDefault) return false;
        // Nor is one whose plugin the boot script had to switch off: that row
        // carries the Retry, the single affordance that repairs it (TASK-606).
        if (repairFor(repairs, row.id)) return false;
        return providerRowRunnable(row.id, verdicts) === "none";
      })
      .map((row) => row.id);
    // ...and if that would leave the strip showing the default row alone, it is
    // none of them.
    //
    // The counts come from `openclaw models list`, and one failure can answer
    // `count: 0` for several providers at once — a models.json the core cannot
    // load, a config caught half-written, a gateway restart mid-refresh. Each of
    // those is a clean zero per provider and none of them is a fact about what
    // the box can run. Rather than guess which, the strip declines to act when
    // the answer is "everything": a whole panel reduced to the default row is
    // never the honest reading, and the owner's connected key would be nowhere
    // on the screen for the six hours a record lives.
    //
    // MEASURED AGAINST THE ROWS THE STRIP RENDERS, not against every row in this
    // summary, and that is the whole of whether the rule works. Counting all of
    // them made it unsatisfiable on every box: three of the five panel rows can
    // never be candidates — `openai` stands for the `codex` catalogue too and
    // that one is never enumerated, `clawai` is served from a two-row literal,
    // and `openrouter`'s REST fetcher never records an authoritative empty — so
    // "every non-default row is a candidate" could not happen while the harm it
    // guards against (default + one connected provider, that one hidden) could.
    //
    // The filter mirrors `AiProviderList`'s, deliberately and with the coupling
    // named: that component decides what the strip shows, and this decides what
    // may be taken away from it. A change to one is a change to both. It cannot
    // be shared as code — this module reads the config off disk and the
    // component is a client one.
    //
    // The chat picker carries the same refusal in its own words
    // (`chat/model/route.ts`, "if every cloud option would go, none does"). This
    // is that rule on the surface that had none.
    const stripHideable = summary.providers
      .filter((row) => (row.state === "connected" || row.state === "needs-reauth")
        && row.section !== "localAi"
        && !row.isDefault)
      .map((row) => row.id);
    const wouldEmptyTheStrip = stripHideable.length > 0
      && stripHideable.every((id) => candidates.includes(id));
    const unrunnable = wouldEmptyTheStrip ? [] : candidates;
    // The rows no provider or channel row will draw. Split here rather than in
    // the panel so the two surfaces cannot disagree about which is which: the
    // badge below and this list are fed from one read and one rule.
    const unattachedRepairs = Object.values(repairs)
      .filter((row) => !pluginHasSettingsRow(row.id))
      .map((row) => ({
        pluginId: row.id,
        stage: row.stage,
        reason: row.reason,
        atMs: row.atMs,
      }));
    return {
      ...summary,
      // ADVISORY, and the rows stay. Dropping them server-side made a hidden
      // provider render in the Connect list with no connection label at all —
      // `statusById` had nothing for it — and took its enable/disable switch
      // with it. The strip does its own hiding (`AiProviderList`), which is
      // where it already filters by state, and every other consumer keeps a
      // complete answer.
      unrunnable,
      ...(unattachedRepairs.length > 0 ? { unattachedRepairs } : {}),
      providers: summary.providers.map((row) => {
        const repair = repairFor(repairs, row.id);
        return {
          ...row,
          enabled: !disabled.has(row.id),
          ...(repair
            ? {
              needsRepair: {
                pluginId: repair.id,
                stage: repair.stage,
                reason: repair.reason,
                atMs: repair.atMs,
                ...(pluginRepairInProgress(repair) ? { repairing: true as const } : {}),
              },
            }
            : {}),
        };
      }),
    };
  } catch {
    return { harness, providers: [], defaultProvider: null, unrunnable: [], degraded: true };
  }
}
