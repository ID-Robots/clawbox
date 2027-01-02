"use client";

import { useState, useEffect, useRef, useCallback, useMemo } from "react";
import StatusMessage from "./StatusMessage";
import OllamaModelPanel from "./OllamaModelPanel";
import LlamaCppModelPanel from "./LlamaCppModelPanel";
import { notifyProvidersChanged } from "@/lib/ui-events";
import { humanizeApiError } from "@/lib/api-error-message";
import { waitForGatewayAfterRestart } from "@/lib/wait-for-gateway";
import { notifyBackgroundTaskStarted, waitForBackgroundTaskEnd } from "@/lib/background-task-client";
import { useProviderAuthTasks } from "@/hooks/useProviderAuthTasks";
import { isClawboxAiImageModelId } from "@/lib/clawbox-ai-models";
import HermesProviderConfig from "./HermesProviderConfig";
import { parseAuthInput, tryCloseOAuthWindow } from "@/lib/oauth-utils";
import {
  getLlamaCppOverlayProgress,
  getOllamaOverlayProgress,
} from "@/lib/ai-provider-progress";
import { useOllamaModels } from "@/hooks/useOllamaModels";
import type { OllamaCallbacks } from "@/hooks/useOllamaModels";
import { useLlamaCppModels } from "@/hooks/useLlamaCppModels";
import type { LlamaCppCallbacks } from "@/hooks/useLlamaCppModels";
import { useT } from "@/lib/i18n";
import { ACCOUNT_NOT_ACTIVE_KEY, FREE_PLAN_NOT_ACTIVATED_KEY, FREE_PLAN_NOT_ACTIVATED_TEXT, PORTAL_DASHBOARD_URL, PORTAL_LOGIN_URL } from "@/lib/max-subscription";
import { useInClawBoxApp } from "@/lib/use-in-clawbox-app";
import {
  extractProviderModelId,
  isCatalogProvider,
  isValidModelId,
  isModelUsableOnSubscription,
  SUBSCRIPTION_SURFACE,
} from "@/lib/provider-models";
import { chatgptReferenceProvider } from "@/lib/chatgpt-subscription";
import { useProviderCatalog } from "@/hooks/useProviderCatalog";
import { HeaderDropdown, type HeaderDropdownOption } from "./HeaderDropdown";
import { ButtonSpinner } from "./ButtonSpinner";
import AIProviderIcon from "./AIProviderIcon";
import DeviceCodeCard from "./DeviceCodeCard";
import { Button, ButtonLink, Buttons, Field, InKit, Loading, Note, Row, SecretField, Segments, Status, Steps, Verdict } from "./kit";
import { ConfiguringOverlay, CONFIGURING_STEP_DELAYS, GENERIC_CONFIGURING_STEP_KEYS } from "./ConfiguringOverlay";
import ClawboxAiProviderRow from "./ClawboxAiProviderRow";
import ProviderRadioRow from "./ProviderRadioRow";
import ProviderConnectionLabel from "./ProviderConnectionLabel";
import ProviderDefaultHero from "./ProviderDefaultHero";
import { useProviderStatus } from "@/hooks/useProviderStatus";
import ClawboxAiPlanPicker from "./ClawboxAiPlanPicker";
import ClawboxAiDeviceLogin from "./ClawboxAiDeviceLogin";
import { useClawaiDeviceLogin } from "@/hooks/useClawaiDeviceLogin";
import XaiSignInPanel from "@/components/XaiSignInPanel";
import { cachedEdition, fetchHarness } from "@/lib/client-harness";
// Tier data + the ClawBox AI card/row/device-login now live in shared modules so
// the Hermes provider panel renders the SAME experience instead of a lookalike.
import {
  CLAWAI_TIER_STORAGE_KEY,
  UNPAIRED_DEFAULT_UI_TIER,
  readStoredUiTierChoice,
  resolveUiTier,
  type ClawaiTier,
} from "@/lib/clawbox-ai-tiers";

interface AIModelsStepProps {
  onNext?: () => void;
  embedded?: boolean;
  /** Settings only: the AI is connected, with the box's own word on it. */
  onConfigured?: (said: { type: "success" | "info"; message: string }) => void;
  /** Settings only: an AI is chosen (its own page is up) or not (the list is). */
  onChoosing?: (chosen: boolean) => void;
  providerIds?: string[];
  defaultProviderId?: string;
  currentProviderId?: string | null;
  currentModel?: string | null;
  /**
   * Whether the local model is the harness's ACTIVE selection, as opposed to
   * merely installed. `currentProviderId` only ever reported the latter, so the
   * llama.cpp panel showed an "already configured" pill — and hid its own
   * switch button — on devices that were not actually using the model.
   * Undefined keeps the old provider-id-derived behaviour for callers that
   * don't know the difference (the setup wizard).
   */
  localAiIsActive?: boolean;
  openClawAIOfferRequest?: number;
  requestedProviderId?: string | null;
  providerSelectionRequest?: number;
  title?: string;
  description?: string;
  /** Start with every provider to choose from, not only the recommended one: Settings opens this to add another. */
  startExpanded?: boolean;
  configureScope?: "primary" | "local";
  testId?: string;
}

type AuthMode = "token" | "subscription" | "local";

interface AuthOption {
  mode: AuthMode;
  label: string;
  placeholder: string;
  hint: string;
  tokenUrl?: string;
  tokenUrlLabel?: string;
}

interface Provider {
  id: string;
  name: string;
  description: string;
  authOptions: AuthOption[];
}

function normalizeSelectableProvider(provider: string | null | undefined): string | null {
  if (!provider) return null;
  const normalized = provider.trim().toLowerCase();
  if (normalized === "deepseek" || normalized === "clawai") return "clawai";
  // `codex` is the ChatGPT-subscription provider id (was `openai-codex` on
  // OpenClaw <=2026.5.x); maps to the OpenAI radio like the openai* ids.
  if (normalized.startsWith("openai") || normalized === "codex") return "openai";
  if (normalized.startsWith("google")) return "google";
  if (normalized.startsWith("anthropic")) return "anthropic";
  if (normalized.startsWith("openrouter")) return "openrouter";
  if (normalized.startsWith("ollama")) return "ollama";
  if (normalized.startsWith("llamacpp")) return "llamacpp";
  return normalized;
}

function getConnectButtonLabel(providerName?: string | null) {
  return providerName ? `Connect to ${providerName}` : "Connect";
}

/**
 * How often the plan card re-asks the portal while mounted (TASK-516). Slow on
 * purpose: the tier it protects changes on an upgrade, not on a timer, and
 * every tick is a portal round-trip. What it must beat is "forever", which is
 * what a mount-only read gave a Settings window the desktop never unmounts.
 */
const TIER_REFRESH_MS = 30_000;
/** Upper bound on one configure save: the slowest path restarts the gateway. */
export const CONFIGURE_SAVE_TIMEOUT_MS = 90_000;
export const CONFIGURE_SAVE_TIMEOUT_MESSAGE =
  "Saving took longer than 90 seconds and was stopped. Check that the device is online, then try again. If it keeps happening, restart the device and sign in again.";

type ConfiguringKind = "generic" | "ollama" | "llamacpp";

interface ConfiguringState {
  provider: string;
  kind: ConfiguringKind;
  phase: number;
  detail: string | null;
  progressPercent: number | null;
  completed: boolean;
  /** The box's sign-in task doing this save, if any; `""` until the box names it (see ConfiguringOverlay's `taskId`). */
  taskId?: string | null;
}

const PROVIDERS: Provider[] = [
  {
    id: "llamacpp",
    name: "Gemma 4",
    description: "Fast local AI for this device",
    authOptions: [
      {
        mode: "local" as AuthMode,
        label: "Local",
        placeholder: "",
        hint: "No API key needed. ClawBox manages the local Gemma 4 model for you.",
      },
    ],
  },
  {
    id: "ollama",
    name: "Ollama",
    description: "Use Ollama models locally",
    authOptions: [
      {
        mode: "local" as AuthMode,
        label: "Local",
        placeholder: "",
        hint: "No API key needed. Models run on this device.",
      },
    ],
  },
  {
    id: "clawai",
    name: "ClawBox AI",
    description: "Recommended cloud experience for ClawBox owners",
    authOptions: [
      {
        mode: "subscription",
        label: "Subscription",
        placeholder: "",
        hint: "Open the ClawBox portal and enter the device code shown below.",
      },
      {
        mode: "token",
        label: "API Key",
        placeholder: "Paste your portal token",
        hint: "Paste a portal token if you've already issued one in the ClawBox dashboard.",
        tokenUrl: PORTAL_LOGIN_URL,
        tokenUrlLabel: "Open portal",
      },
    ],
  },
  {
    id: "openai",
    name: "OpenAI GPT",
    description: "Best for business",
    authOptions: [
      {
        mode: "subscription",
        label: "Subscription",
        placeholder: "",
        hint: "Connect your ChatGPT Plus/Pro subscription via OAuth.",
      },
      {
        mode: "token",
        label: "API Key",
        placeholder: "sk-...",
        hint: "Get your API key from platform.openai.com",
        tokenUrl: "https://platform.openai.com/api-keys",
        tokenUrlLabel: "Get API Key",
      },
    ],
  },
  {
    id: "anthropic",
    name: "Anthropic Claude",
    description: "Claude models by Anthropic",
    authOptions: [
      {
        // Redirect-based OAuth (auth-code). Gated by availableOAuth, which
        // already includes "anthropic" (OAUTH_PROVIDERS.anthropic), so this
        // surfaces the Claude Pro/Max subscription sign-in in the wizard.
        mode: "subscription",
        label: "Subscription",
        placeholder: "",
        hint: "Connect your Claude Pro/Max subscription via OAuth.",
      },
      {
        mode: "token",
        label: "API Key",
        placeholder: "sk-ant-api03-...",
        hint: "Get your API key from console.anthropic.com",
        tokenUrl: "https://console.anthropic.com/settings/keys",
        tokenUrlLabel: "Get API Key",
      },
    ],
  },
  {
    id: "google",
    name: "Google Gemini",
    description: "Gemini models by Google",
    authOptions: [
      {
        mode: "token",
        label: "API Key",
        placeholder: "AIza...",
        hint: "Get your API key from Google AI Studio.",
        tokenUrl: "https://aistudio.google.com/apikey",
        tokenUrlLabel: "Get API Key",
      },
    ],
  },
  {
    id: "openrouter",
    name: "OpenRouter",
    description: "Multi-provider AI gateway",
    authOptions: [
      {
        mode: "token",
        label: "API Key",
        placeholder: "sk-or-v1-...",
        hint: "Get your API key from OpenRouter.",
        tokenUrl: "https://openrouter.ai/keys",
        tokenUrlLabel: "Get API Key",
      },
    ],
  },
  {
    id: "xai",
    name: "xAI Grok",
    description: "Grok models by xAI",
    authOptions: [
      {
        // A SuperGrok / X Premium sign-in, run by the core's own xai plugin
        // through `/setup-api/ai-models/xai-login` (XaiSignInPanel). Not in
        // OAUTH_PROVIDERS or DEVICE_AUTH_PROVIDERS: ClawBox holds no OAuth
        // client for xAI, so like ClawBox AI's it is never gated on the
        // upstream OAuth list (SELF_SERVED_SUBSCRIPTIONS).
        mode: "subscription",
        label: "Subscription",
        placeholder: "",
        hint: "Sign in with your SuperGrok or X Premium subscription.",
      },
      {
        mode: "token",
        label: "API Key",
        placeholder: "xai-...",
        hint: "Get your API key from the xAI Console.",
        tokenUrl: "https://console.x.ai",
        tokenUrlLabel: "Get API Key",
      },
    ],
  },
];

// Providers that use device code flow instead of redirect-based OAuth
const DEVICE_AUTH_PROVIDERS = new Set(["openai"]);

// Subscription tabs served by ClawBox's own routes rather than by a configured
// third-party OAuth client, so `/oauth/providers` (`availableOAuth`) does not
// gate them: ClawBox AI's device login (/clawai/start + /clawai/poll) and the
// xAI sign-in, which the core's xai plugin runs (/xai-login).
const SELF_SERVED_SUBSCRIPTIONS: ReadonlySet<string> = new Set(["clawai", "xai"]);

// One recipe for the filled action, written once. The press is a 2% scale on
// :active — the pointer is already on the control, so the feedback belongs
// under the finger rather than on hover, where a 5% grow moved the label out
// from under a thumb that had not lifted yet. Disabled reads as "not yet"
// (a quiet fill) rather than as a faded version of the live button.
const PRIMARY_ACTION_CLASS =
  "w-full min-h-[48px] px-6 btn-gradient text-white rounded-[var(--r-1)] font-semibold text-[length:var(--t-5)] cursor-pointer flex items-center justify-center gap-2 " +
  "transition-transform duration-[var(--d-1)] ease-[var(--ease-standard)] active:scale-[0.98] " +
  "disabled:bg-none disabled:bg-[var(--fill-2)] disabled:text-[var(--text-muted)] disabled:shadow-none disabled:cursor-not-allowed disabled:active:scale-100";

// The quiet inline link/toggle used for "get a new code", "restart sign-in"
// and the model-picker escape hatch.
const QUIET_LINK_CLASS =
  "bg-transparent border-none p-0 text-[length:var(--t-2)] font-semibold text-[var(--coral-bright)] hover:text-orange-300 cursor-pointer transition-colors duration-[var(--d-2)] ease-[var(--ease-standard)]";


export default function AIModelsStep({
  onNext,
  embedded = false,
  onConfigured,
  providerIds,
  defaultProviderId,
  currentProviderId = null,
  currentModel = null,
  localAiIsActive,
  openClawAIOfferRequest = 0,
  requestedProviderId = null,
  providerSelectionRequest = 0,
  title,
  description,
  startExpanded = false,
  onChoosing,
  configureScope = "primary",
  testId = "setup-step-ai-models",
}: AIModelsStepProps) {
  const { t } = useT();
  const inApp = useInClawBoxApp();
  const normalizedCurrentProvider = useMemo(
    () => normalizeSelectableProvider(currentProviderId),
    [currentProviderId],
  );
  const providerIdSet = useMemo(() => providerIds ? new Set(providerIds) : null, [providerIds]);
  const allowedProviders = useMemo(
    () => providerIdSet ? PROVIDERS.filter((provider) => providerIdSet.has(provider.id)) : PROVIDERS,
    [providerIdSet],
  );
  const resolvedDefaultProvider = useMemo(
    () => {
      if (defaultProviderId && allowedProviders.some((provider) => provider.id === defaultProviderId)) {
        return defaultProviderId;
      }
      return allowedProviders[0]?.id ?? "clawai";
    },
    [allowedProviders, defaultProviderId],
  );
  const genericSteps = useMemo(() => GENERIC_CONFIGURING_STEP_KEYS.map((key) => t(key)), [t]);
  const ollamaInstallSteps = useMemo(
    () => [
      "Preparing Ollama",
      "Downloading model files",
      "Applying ClawBox configuration",
      "Warming up local model",
    ],
    [],
  );
  const llamaCppInstallSteps = useMemo(
    () => [
      "Checking local Gemma runtime",
      "Provisioning offline Gemma 4",
      "Starting llama.cpp runtime",
      "Applying ClawBox configuration",
      "Warming up local model",
    ],
    [],
  );
  const getStepsForKind = useCallback(
    (kind: ConfiguringKind) => {
      switch (kind) {
        case "ollama":
          return ollamaInstallSteps;
        case "llamacpp":
          return llamaCppInstallSteps;
        default:
          return genericSteps;
      }
    },
    [genericSteps, llamaCppInstallSteps, ollamaInstallSteps],
  );
  const [selectedProvider, setSelectedProvider] = useState<string | null>(resolvedDefaultProvider);
  // Once the user picks a radio (via selectProvider), stop auto-syncing the
  // selection from the currently-active provider. Without this, polling on
  // the parent (Settings refreshes localAiStatus every few seconds, which
  // bumps currentProviderId) would flip the radio back to whatever is
  // currently active — so a user on Ollama who clicks "Gemma 4" sees the
  // radio flip straight back to Ollama within a second.
  const userSelectedProviderRef = useRef(false);
  const [authMode, setAuthMode] = useState<AuthMode>(
    () => allowedProviders.find((provider) => provider.id === resolvedDefaultProvider)?.authOptions[0]?.mode ?? "local",
  );
  const [showMoreProviders, setShowMoreProviders] = useState(startExpanded);
  const [availableOAuth, setAvailableOAuth] = useState<string[] | null>(null);
  // Device edition — on a Hermes edition this step doesn't apply (Hermes manages
  // its own providers/models), so we show a short Hermes panel instead.
  // Seeded from the process-wide cache so re-opening Settings (or moving
  // between its sections) skips the skeleton entirely — the edition cannot
  // change under a live page. The lazy initialiser reads null on the very first
  // mount, which is what the server rendered, so hydration still matches.
  const [edition, setEdition] = useState<string | null>(() => cachedEdition());
  useEffect(() => {
    if (edition !== null) return;
    // /harness/active, not /harness/status: both carry `edition`, but status
    // also runs per-harness liveness probes (~500 ms of retry sleep here).
    // Whatever happens, `edition` always leaves null — so the loader below can
    // never become a permanent state.
    let alive = true;
    void fetchHarness().then((d) => {
      if (alive) setEdition(d?.edition || "openclaw");
    });
    return () => { alive = false; };
    // Runs once: `edition` is only read to skip a redundant fetch, and it never
    // returns to null.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const [apiKey, setApiKey] = useState("");
  const [showKey, setShowKey] = useState(false);
  const [saving, setSaving] = useState(false);
  // ── An external AI engine already connected (TASK-2376) ──────────────────
  //
  // First-boot wizard only. A box whose owner (or provisioning) already set up
  // an external engine as Local AI used to open this step on ClawBox AI, with
  // the engine shown as "default" in the hero and no way forward but
  // "Skip — I'll use only local AI", which installs and starts llama.cpp. When
  // an engine is connected the step offers IT, selected, with a Continue that
  // installs and starts nothing. `undefined` while the one read is in flight
  // (the step waits, like for the edition, rather than flash the list); any
  // failure is `null`: the step as it always was.
  const wizardScope = !embedded && configureScope !== "local";
  const [wizardEngine, setWizardEngine] = useState<{ displayName: string; modelRef: string } | null | undefined>(
    wizardScope ? undefined : null,
  );
  const [useOtherProvider, setUseOtherProvider] = useState(false);
  const [engineBusy, setEngineBusy] = useState(false);
  // null: no detail; a string: the select route's own words, shown beside ours.
  const [engineError, setEngineError] = useState<string | null | false>(false);
  useEffect(() => {
    if (!wizardScope) return;
    let alive = true;
    // An answer settles it (an engine, or none). A failed read is asked again
    // twice before the step goes on without the engine, so a server still
    // coming up does not hide an engine the owner connected.
    const read = async () => {
      for (let attempt = 0; attempt < 3 && alive; attempt += 1) {
        if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, attempt * 1000));
        try {
          const res = await fetch("/setup-api/local-ai/external", { cache: "no-store" });
          if (res.status >= 500) continue;
          const data = res.ok ? await res.json() : null;
          const ok = data && data.configured === true && typeof data.displayName === "string" && typeof data.modelRef === "string";
          return ok ? { displayName: data.displayName as string, modelRef: data.modelRef as string } : null;
        } catch {
          // asked again
        }
      }
      return null;
    };
    void read().then((engine) => { if (alive) setWizardEngine(engine); });
    return () => { alive = false; };
  }, [wizardScope]);

  const continueWithEngine = useCallback(async () => {
    setEngineBusy(true);
    setEngineError(false);
    try {
      const res = await fetch("/setup-api/local-ai/external/select", { method: "POST" });
      if (!res.ok) {
        // The route says what to do (a window too small for Hermes, say).
        const data = await res.json().catch(() => null) as { error?: unknown } | null;
        setEngineError(typeof data?.error === "string" && data.error.trim() ? data.error.trim().slice(0, 300) : null);
        return;
      }
      notifyProvidersChanged();
      onNext?.();
    } catch {
      setEngineError(null);
    } finally {
      setEngineBusy(false);
    }
  }, [onNext]);

  const [status, setStatus] = useState<{
    type: "success" | "error" | "info";
    message: string;
  } | null>(null);
  /**
   * A save that SUCCEEDED but did not achieve all of it — today only the
   * OpenAI auth-order preference, which the configure route reports in
   * `warning` because the credential is stored either way. Held here rather
   * than shown immediately: the success overlay is still running, and a notice
   * painted underneath it is a notice nobody reads.
   */
  const [saveWarning, setSaveWarning] = useState<string | null>(null);

  const [selectedOllamaModel, setSelectedOllamaModel] = useState("llama3.2:3b");
  const [selectedLlamaCppModel, setSelectedLlamaCppModel] = useState("");
  // Per-provider model picker. The catalog (see src/lib/provider-models.ts)
  // gives us a default modelId + curated list for Anthropic, OpenAI, Google,
  // and OpenRouter. When the user re-enters the screen we try to pre-seed
  // from the currently-configured model so their existing pick survives;
  // if the current model isn't in the catalog (user typed a custom ID),
  // we flip into custom-input mode so it isn't silently overwritten.
  // Provider+authMode selects the effective CATALOGUE. For OpenAI the two auth
  // modes offer different model sets — `gpt-5.4-mini` only on the ChatGPT
  // subscription, the `-pro` tiers only on the API key — so the picker must not
  // offer ids the chosen credential will reject. (`gpt-5` is NOT one of those:
  // it is in no openai enumeration on the pinned core, only an OpenRouter slug.
  // TASK-705.)
  //
  // `codex` is the catalogue id for the subscription, and ONLY that: OpenClaw 2
  // retired the namespace and both lanes are written `openai/<id>`
  // (src/lib/chatgpt-subscription.ts). Anything that turns a catalogue id back
  // into a model reference — or a reference back into a catalogue's model id,
  // like the seeding effect below — has to go through
  // `chatgptReferenceProvider`.
  const catalogProvider = useMemo<string | null>(() => {
    if (authMode === "subscription" && selectedProvider) {
      // SUBSCRIPTION_SURFACE is the one table for "what does signing in change
      // about which models this provider can run". `catalogProvider` is its
      // wholesale-swap column (openai -> codex); its other columns are applied
      // by the catalog route as an `availableOnSubscription` stamp, not by
      // swapping, because the save namespace does not move with them.
      const swap = SUBSCRIPTION_SURFACE[selectedProvider]?.catalogProvider;
      if (swap) return swap;
    }
    return isCatalogProvider(selectedProvider) ? selectedProvider : null;
  }, [selectedProvider, authMode]);

  const activeCatalog = useProviderCatalog(catalogProvider);
  const [selectedModelId, setSelectedModelId] = useState<string>("");
  const [customModelId, setCustomModelId] = useState<string>("");
  const [useCustomModel, setUseCustomModel] = useState<boolean>(false);
  const [modelTouched, setModelTouched] = useState(false);
  // Presentation only: the catalog default is right for almost everyone and
  // the helper below already says the model can be changed from the chat
  // window later, so the picker opens as a one-line summary instead of a
  // label + 48px select + toggle + two lines of help. It is forced open
  // whenever a custom model id is in play, so a model the customer typed is
  // never hidden behind a chevron. No state the save path reads is gated on
  // this — `selectedModelId` / `customModelId` live above it either way.
  const [modelPickerOpen, setModelPickerOpen] = useState<boolean | null>(null);

  // ── Connection state, for the hero and every row ─────────────────────────
  //
  // The same aggregate the Hermes panel reads: ONE call to
  // /setup-api/providers/status for every provider at once, re-read on the
  // shared providers-changed signal. It is presentation ONLY here — this panel
  // never POSTs /providers/default, because on OpenClaw picking a radio means
  // "configure this one", not "switch to it", and that verb is not something a
  // restyle gets to change.
  //
  // Not fetched on the Hermes branch (HermesProviderConfig owns the same hook
  // and would double the request), nor on Settings -> Local AI, whose single
  // on-device row is not a "which provider answers" question and whose section
  // already carries its own status card.
  const providerStatusEnabled = configureScope !== "local" && edition !== null && edition !== "hermes";
  const { summary: providerStatus } = useProviderStatus({ enabled: providerStatusEnabled });
  const statusById = useMemo(
    () => new Map((providerStatus?.providers ?? []).map((row) => [row.id, row])),
    [providerStatus],
  );
  const defaultRow = useMemo(
    () => providerStatus?.providers.find((row) => row.isDefault) ?? null,
    [providerStatus],
  );
  /** A row's connection state, as a dot AND a word. */
  const rowStatus = useCallback((id: string) => {
    const row = statusById.get(id);
    return row
      ? <ProviderConnectionLabel state={row.state} lane={row.credentialLane} className="shrink-0" />
      : null;
  }, [statusById]);


  useEffect(() => {
    if (!activeCatalog || !selectedProvider) {
      setSelectedModelId("");
      setCustomModelId("");
      setUseCustomModel(false);
      setModelTouched(false);
      return;
    }
    if (modelTouched) return;
    // Extract modelId under the namespace the model is REFERENCED by, which is
    // not the catalogue's id for the ChatGPT subscription: its catalogue is
    // `codex` while OpenClaw 2 writes `openai/<id>`
    // (src/lib/chatgpt-subscription.ts). Comparing against the catalogue id
    // read every configured ChatGPT model as "not ours" and reset the picker
    // to the catalogue default — which the next save on this screen then
    // wrote over the model the owner had chosen.
    const currentModelId = extractProviderModelId(
      currentModel,
      chatgptReferenceProvider(activeCatalog.provider),
    );
    if (!currentModelId) {
      setSelectedModelId(activeCatalog.defaultModelId);
      setCustomModelId("");
      setUseCustomModel(false);
      return;
    }
    // A model the box is pinned to but cannot chat with is not a "custom id
    // the owner typed" — seeding it here pre-fills the field with an id the
    // configure route refuses, so Save 400s on a value this panel supplied and
    // the owner's API key never reaches disk. Fall through to the curated
    // default instead: on this box that IS the repair.
    if (isClawboxAiImageModelId(currentModelId)) {
      setSelectedModelId(activeCatalog.defaultModelId);
      setCustomModelId("");
      setUseCustomModel(false);
      return;
    }
    const inCatalog = activeCatalog.models.some((option) => option.id === currentModelId);
    if (inCatalog) {
      setSelectedModelId(currentModelId);
      setCustomModelId("");
      setUseCustomModel(false);
    } else {
      setSelectedModelId(activeCatalog.defaultModelId);
      setCustomModelId(currentModelId);
      setUseCustomModel(true);
    }
  }, [activeCatalog, currentModel, modelTouched, selectedProvider]);
  const [configuringState, setConfiguringState] = useState<ConfiguringState | null>(null);
  // Seeded from local storage because that is all this panel can know before it
  // has asked the box anything; the effect below reconciles it against the
  // portal-confirmed account as soon as an answer arrives. Local storage alone
  // is NOT the answer for a paired box — see TASK-468. With nothing stored this
  // is the unpaired default (Free): it is what Connect sends on first boot, and
  // a paired box is moved to its real plan by that reconcile.
  const [clawaiTier, setClawaiTier] = useState<ClawaiTier>(
    () => readStoredUiTierChoice() ?? UNPAIRED_DEFAULT_UI_TIER,
  );
  // Whether the box has been TOLD what the account is on. The seed above is a
  // stored intent, not an answer: it printed as "Pro plan · €9/month" on a box
  // whose own portal page said Max. Until the reconcile below hears from the
  // portal the summary says where the plan comes from instead of naming one.
  const [clawaiPlanKnown, setClawaiPlanKnown] = useState(false);
  // Set the moment the user touches the plan picker. The reconcile below must
  // never yank the card out from under a pick that already happened — on the
  // wizard this picker is someone CHOOSING a plan they do not have yet.
  const userPickedTierRef = useRef(false);
  const persistClawaiTier = useCallback((tier: ClawaiTier) => {
    userPickedTierRef.current = true;
    setClawaiTier(tier);
    if (typeof window !== "undefined") {
      try {
        window.localStorage?.setItem(CLAWAI_TIER_STORAGE_KEY, tier);
      } catch {
        // Storage may be unavailable (private mode, quota); the in-memory
        // value still drives the active connect flow.
      }
    }
  }, []);
  // OAuth redirect flow state (Anthropic)
  const [oauthStarted, setOauthStarted] = useState(false);
  const [oauthUrl, setOauthUrl] = useState<string | null>(null);
  const [authCode, setAuthCode] = useState("");
  const [exchanging, setExchanging] = useState(false);
  // A Claude account already on the box's Anthropic account list (TASK-3422):
  // Settings offers it for the chat instead of a second sign-in, through the
  // accounts card's own `use_for_chat`. Only where the chat can run on the list
  // (OpenClaw's chat) and does not yet; a chat on another provider moves only
  // when the owner presses it.
  const [listAccountLabel, setListAccountLabel] = useState<string | null>(null);
  useEffect(() => {
    if (!embedded || selectedProvider !== "anthropic" || edition === null || edition === "hermes") return;
    let alive = true;
    void fetch("/setup-api/anthropic/accounts", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((view: { accounts?: { kind?: string; status?: string; label?: string; active?: boolean }[]; gateway?: { available?: boolean; following?: boolean } | null } | null) => {
        if (!alive) return;
        const usable = view?.gateway?.available === true && !view.gateway.following
          ? (view.accounts ?? []).filter((a) => a.kind === "oauth" && a.status !== "expired" && a.status !== "revoked")
          : [];
        const shown = usable.find((a) => a.active) ?? usable[0];
        setListAccountLabel(shown && typeof shown.label === "string" ? shown.label : null);
      })
      .catch(() => {});
    return () => { alive = false; };
  }, [embedded, selectedProvider, edition]);

  // Device auth flow state (OpenAI)
  const [deviceCode, setDeviceCode] = useState<string | null>(null);
  const [deviceUrl, setDeviceUrl] = useState<string | null>(null);
  const [devicePolling, setDevicePolling] = useState(false);
  const [deviceSaving, setDeviceSaving] = useState(false);

  const pollRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const saveControllerRef = useRef<AbortController | null>(null);
  const exchangeControllerRef = useRef<AbortController | null>(null);
  const oauthStartControllerRef = useRef<AbortController | null>(null);
  const pollControllerRef = useRef<AbortController | null>(null);
  const oauthWindowRef = useRef<Window | null>(null);

  const stopPolling = useCallback(() => {
    setDevicePolling(false);
    if (pollRef.current) {
      clearTimeout(pollRef.current);
      pollRef.current = null;
    }
    pollControllerRef.current?.abort();
  }, []);

  // The ClawBox AI device-auth state machine (start → poll → configuring →
  // complete) lives in a shared hook so the Hermes provider panel runs the SAME
  // flow. Its terminal callbacks are declared further down, so they're reached
  // through a ref rather than a forward reference; the hook's own start/stop/
  // reset identities are stable.
  const clawaiFinishRef = useRef<{
    complete: (warning?: string) => void;
    error: (message: string) => void;
    configuring: (taskId?: string) => void;
  }>({ complete: () => {}, error: () => {}, configuring: () => {} });
  /**
   * The provider sign-in task (TASK-2148) this panel is following, or has
   * followed: its own save's, the ClawBox AI device login's, or one it took up
   * on opening. One the box runs that this is not is taken up (see below).
   */
  const followedConnectRef = useRef<string | null>(null);

  const clawaiLogin = useClawaiDeviceLogin({
    scope: configureScope,
    getTier: () => clawaiTier,
    onStart: () => setStatus(null),
    onBusyChange: setSaving,
    onConfiguring: (taskId) => clawaiFinishRef.current.configuring(taskId),
    // The warning travels: a ClawBox AI sign-in is a `subscription` save, so it
    // takes the doctor stop and the deferred session sweep — the one path most
    // likely to produce the sentence, and until now the one that dropped it.
    onComplete: (warning) => clawaiFinishRef.current.complete(warning),
    onError: (message) => clawaiFinishRef.current.error(message),
  });
  // Stable identities (see the hook) — pulled out so effects/callbacks can
  // depend on them directly instead of on the whole result object.
  const { start: startClawaiLogin, stop: stopClawaiLogin, reset: resetClawaiLogin } = clawaiLogin;

  // The box MOVED to ClawBox AI — a sign-in finished here or elsewhere — so a
  // device login still running is over. A move, never a first reading: Settings
  // opened on the ClawBox AI sign-in (the pitch card's Connect, a chat's "Sign
  // in to ClawBox AI again") starts the login before the status read lands, and
  // on a box whose stale config still names ClawBox AI that first answer is
  // `clawai` — which aborted the start it had just made (seen on a board,
  // 2026-10-30: `POST /clawai/start 200 … aborted`, no code on screen, a
  // Connect button that "did nothing at all").
  const previousCurrentProviderRef = useRef<string | null>(null);
  useEffect(() => {
    const previous = previousCurrentProviderRef.current;
    previousCurrentProviderRef.current = normalizedCurrentProvider;
    if (normalizedCurrentProvider !== "clawai" || previous === null || previous === "clawai") return;
    stopClawaiLogin();
    resetClawaiLogin();
    setSaving(false);
    setStatus((current) => (current?.type === "error" ? null : current));
  }, [normalizedCurrentProvider, stopClawaiLogin, resetClawaiLogin]);

  // ── Make the plan card agree with the account ─────────────────────────────
  //
  // This panel used to seed the plan purely from local storage and never ask
  // the box anything, so on a browser that had never stored a tier — every
  // customer's first visit, and every visit after clearing site data — it fell
  // back to the hardcoded "flash" and rendered "Pro plan · €9/month". On a Max
  // box that sat directly under a MAX badge in the same panel, contradicting
  // it, and the same state is what `payload.clawaiTier` writes on save, so a
  // save from that screen downgraded a €49 account off its Max model id
  // without saying so. (TASK-468.)
  //
  // `resolveUiTier` is the rule the Hermes panel has always used; it now lives
  // in the shared tier module so these two panels cannot drift again. It reads
  // the account only when the box is actually paired, so the wizard's
  // choose-a-plan flow on an unpaired box keeps the seed above.
  //
  // Not once per mount but on a slow poll (TASK-516): the desktop keeps the
  // Settings window mounted while it is "closed", so a mount-only read froze
  // the allowance at whatever the page load saw. The one moment the line is
  // needed — right after the chat refused a picture at the cap — it showed the
  // morning's number and contradicted the assistant on the same screen. The
  // interval matches how the Voice and Local Models panels stay honest, and it
  // pauses while the tab is hidden so a background desktop does not poll the
  // portal all day; coming back to the tab refreshes immediately.
  useEffect(() => {
    let controller: AbortController | null = null;
    const refresh = () => {
      controller?.abort();
      const own = new AbortController();
      controller = own;
      fetch("/setup-api/ai-models/status", { cache: "no-store", signal: own.signal })
        .then((res) => (res.ok ? res.json() : null))
        .then((data) => {
          if (!data || typeof data !== "object") return;
          // Only a live portal answer may move the card. `tierSource: "picker"`
          // means the status route never reached the portal this cycle, and the
          // stored device tier cannot tell Free from "we never asked" — guessing
          // from it is how a Free user got shown a paid plan in the first place.
          if (data.clawaiConfigured !== true || data.tierSource !== "portal") return;
          // The account is now known, whoever ends up deciding what the card
          // shows — so this is set BEFORE the pick guard below, not after it.
          setClawaiPlanKnown(true);
          // The tier guard sits at resolution time, not at fetch time: a pick
          // made while this request was in flight must win over its answer.
          if (userPickedTierRef.current) return;
          setClawaiTier(resolveUiTier(true, data.clawaiAccountTier ?? null));
        })
        .catch(() => {
          // Offline or mid-restart: keep the stored intent rather than blanking
          // or guessing at someone's subscription.
        });
    };
    // The mount read gets the same visibility gate as the ticks: a panel
    // mounting in a background tab waits for `visibilitychange` like any
    // other hidden refresh would.
    if (typeof document === "undefined" || document.visibilityState !== "hidden") refresh();
    const interval = setInterval(() => {
      if (typeof document === "undefined" || document.visibilityState !== "hidden") refresh();
    }, TIER_REFRESH_MS);
    const onVisible = () => {
      if (document.visibilityState === "visible") refresh();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(interval);
      document.removeEventListener("visibilitychange", onVisible);
      controller?.abort();
    };
  }, []);

  useEffect(() => {
    fetch("/setup-api/ai-models/oauth/providers")
      .then((res) => res.json())
      .then((data) => { if (Array.isArray(data.providers)) setAvailableOAuth(data.providers); })
      .catch((err) => {
        console.error("[AIModelsStep] Failed to fetch OAuth providers:", err);
        setAvailableOAuth([]);
      });
    return () => {
      saveControllerRef.current?.abort();
      exchangeControllerRef.current?.abort();
      oauthStartControllerRef.current?.abort();
      pollControllerRef.current?.abort();
    };
  }, []);

  const showError = useCallback((message: string) => {
    setConfiguringState(null);
    // A failure never inherits the previous save's warning.
    setSaveWarning(null);
    setStatus({ type: "error", message });
  }, []);

  const showConfiguring = useCallback((kind: ConfiguringKind = "generic", taskId: string | null = null) => {
    setSaveWarning(null);
    tryCloseOAuthWindow(oauthWindowRef);
    setSaving(false);
    setExchanging(false);
    setDeviceSaving(false);
    setConfiguringState({
      provider: selectedProvider ?? "anthropic",
      kind,
      phase: 0,
      detail: null,
      progressPercent: null,
      completed: false,
      taskId,
    });
  }, [selectedProvider]);

  const completeConfiguring = useCallback((providerOverride?: string) => {
    const fallbackProvider = providerOverride ?? selectedProvider ?? "anthropic";
    setConfiguringState((current) => {
      const nextProvider = current?.provider ?? fallbackProvider;
      const nextKind = current?.kind
        ?? (nextProvider === "ollama" ? "ollama" : nextProvider === "llamacpp" ? "llamacpp" : "generic");
      const steps = getStepsForKind(nextKind);
      return {
        provider: nextProvider,
        kind: nextKind,
        phase: Math.max(0, steps.length - 1),
        detail: current?.detail ?? null,
        progressPercent: current?.progressPercent ?? null,
        completed: true,
      };
    });
  }, [getStepsForKind, selectedProvider]);

  const showSuccessAndContinue = useCallback((warning?: unknown) => {
    setSaveWarning(typeof warning === "string" && warning.trim() ? warning : null);
    tryCloseOAuthWindow(oauthWindowRef);
    resetClawaiLogin();
    // Dispatch the gateway-restart signal as soon as we know the configure
    // round-trip succeeded — well before the success overlay's 900 ms exit
    // timer expires. The chat popup listens for this event to extend its
    // reconnect budget, so emitting it early keeps the chat from giving up
    // with "Could not connect to gateway" while the restart is still in
    // flight after a fresh ClawBox AI handoff.
    if (configureScope === "primary" && typeof window !== "undefined") {
      window.dispatchEvent(new Event("clawbox:primary-ai-configured"));
    }
    // "The providers changed." Emitted HERE rather than from each host, because
    // this is the one point every OpenClaw configure success passes through —
    // pasted key, provider OAuth, and the ClawBox AI device login alike — and
    // both the wizard and the embedded Settings panel reach it. A host-side
    // emit would have to be repeated per host and would miss whichever one was
    // added next.
    notifyProvidersChanged();
    completeConfiguring();
  }, [completeConfiguring, configureScope, resetClawaiLogin]);

  /**
   * Finish a configure the server has answered.
   *
   * A save that had to restart the gateway — a subscription sign-in, whose
   * credential migration stops it — is answered as soon as the restart is
   * underway (`gatewayRestarting`, TASK-1535), because holding the request
   * until the gateway was back ran it past what the browser and the tunnel
   * would wait for. Settings keeps the configuring overlay up until
   * /setup-api/gateway/health says the gateway is back, so "configured" still
   * means the chat can use it; the server's notice joins the warning only when
   * it is not back within the wait. The wizard does not wait here: its next
   * steps do not need the gateway, and its completion step waits for it anyway.
   */
  const finishConfigure = useCallback(async (data: Record<string, unknown>, signal: AbortSignal) => {
    let warning = data.warning;
    if (embedded && data.gatewayRestarting === true) {
      const back = await waitForGatewayAfterRestart({ signal });
      if (signal.aborted) return;
      if (!back && typeof data.restartingNotice === "string" && data.restartingNotice.trim()) {
        warning = [typeof warning === "string" ? warning.trim() : "", data.restartingNotice].filter(Boolean).join(" ");
      }
    }
    showSuccessAndContinue(warning);
  }, [embedded, showSuccessAndContinue]);

  /** The chat onto the account already on the box's list (TASK-3422): no sign-in. */
  const chatOnListAccount = useCallback(async () => {
    showConfiguring("generic", embedded ? "" : null);
    try {
      const res = await fetch("/setup-api/anthropic/accounts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "use_for_chat" }),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: unknown; warning?: unknown };
      if (!res.ok) return showError(typeof data.error === "string" && data.error ? data.error : t("settings.anthropicAccounts.actionFailed"));
      // The chat is on the list now: nothing left to offer.
      setListAccountLabel(null);
      showSuccessAndContinue(data.warning);
    } catch (err) {
      showError(`Failed: ${err instanceof Error ? err.message : err}`);
    }
  }, [embedded, showConfiguring, showError, showSuccessAndContinue, t]);

  // Wire the device-login hook's terminal callbacks now that the overlay
  // helpers exist. Going through the ref (rather than passing them to the hook
  // directly) keeps the hook above them in source order without a forward
  // reference, and keeps its start/stop/reset identities stable. The device
  // flow is only ever entered from a click, i.e. long after the first commit,
  // so updating the ref in an effect is soon enough.
  useEffect(() => {
    clawaiFinishRef.current = {
      complete: showSuccessAndContinue,
      error: showError,
      configuring: (taskId) => {
        // The device login drives its own ending (its poll): a follow of the
        // same task this panel took up on its own steps aside for it.
        if (taskId) {
          if (followedConnectRef.current === taskId) saveControllerRef.current?.abort();
          followedConnectRef.current = taskId;
        }
        showConfiguring("generic", taskId ?? null);
      },
    };
  }, [showConfiguring, showError, showSuccessAndContinue]);

  // Route errors are English sentences written for whoever is reading them —
  // fine for the ones nobody can act on, wrong for the ones we know how to say
  // in the customer's language. A route that returns a `code` gets translated;
  // everything else falls through to the text it sent, as before.
  const TRANSLATED_ERROR_CODES: Record<string, string> = useMemo(
    () => ({ local_ai_runtime_unavailable: "ai.localRuntimeUnavailable" }),
    [],
  );

  const extractError = useCallback(async (res: Response, fallback: string) => {
    const data = await res.json().catch(() => ({}));
    const key = typeof data.code === "string" ? TRANSLATED_ERROR_CODES[data.code] : undefined;
    if (key) return t(key);
    // The whole body, not `data.error`: `humanizeApiError` reads the sentence
    // out of whichever field carries it and answers `fallback` when none does,
    // so a shape this component has not met renders as the fallback rather
    // than as its own JSON.
    return humanizeApiError(data, fallback);
  }, [TRANSLATED_ERROR_CODES, t]);

  /**
   * Follow the box's sign-in task to its end (TASK-2148). Settings asks the
   * configure route for its save as a background task, so the save is the
   * box's and closing the window loses nothing; this panel only watches it.
   * The task's steps light the overlay's rows and its headline is the
   * overlay's line; its ending is the save's — on success the route's own
   * answer with the restart already waited out.
   */
  const followConnectTask = useCallback(async (taskId: string, signal: AbortSignal) => {
    followedConnectRef.current = taskId;
    setConfiguringState((current) => (current ? { ...current, taskId } : current));
    notifyBackgroundTaskStarted(taskId);
    const ended = await waitForBackgroundTaskEnd(taskId, {
      signal,
      onUpdate: (task) => {
        if (task.state !== "running") return;
        const step = task.steps.find((s) => s.state === "running")?.id;
        const atLeast = step === "verify" ? 3 : step === "restart" ? 2 : 1;
        setConfiguringState((current) => (current && !current.completed && current.kind === "generic"
          ? { ...current, phase: Math.max(current.phase, atLeast), detail: task.status ?? current.detail }
          : current));
      },
    });
    if (signal.aborted) return;
    if (!ended) return showError("The box no longer knows this sign-in. Check the provider list above; if it is not connected, try again.");
    if (ended.state === "succeeded") {
      // The box's own verdict is the overlay's last line: "Connected to …"
      // once the row reads connected, "Saved the … sign-in" when it does not
      // (yet) — never a claim the box did not make.
      const verdict = typeof ended.result?.status === "string" ? ended.result.status : null;
      setConfiguringState((current) => (current ? { ...current, detail: verdict } : current));
      return finishConfigure(ended.result ?? { success: true }, signal);
    }
    const code = typeof ended.result?.code === "string" ? ended.result.code : undefined;
    const key = code ? TRANSLATED_ERROR_CODES[code] : undefined;
    showError(key ? t(key) : humanizeApiError(ended.error, "Failed to configure"));
  }, [TRANSLATED_ERROR_CODES, finishConfigure, showError, t]);

  // A sign-in the box is running that this panel is not following — saved
  // before Settings was closed, or in another tab or on another device — is
  // taken up on opening (TASK-2148): the same overlay, followed to the same
  // ending, instead of a panel that offers to connect a provider the box is
  // connecting right now. Settings only, and not on the Hermes edition, whose
  // panel is HermesProviderConfig (the provider list above shows it there).
  const { running: providerChange } = useProviderAuthTasks(embedded && edition !== null && edition !== "hermes");
  useEffect(() => {
    if (providerChange?.action !== "sign-in" || configuringState) return;
    if (followedConnectRef.current === providerChange.id) return;
    const controller = new AbortController();
    saveControllerRef.current?.abort();
    saveControllerRef.current = controller;
    // The box's task is external state this panel follows, like the device
    // login's poll.
    setStatus(null);
    setSaveWarning(null);
    setConfiguringState({
      provider: normalizeSelectableProvider(providerChange.provider) ?? providerChange.provider,
      kind: "generic",
      phase: 1,
      detail: providerChange.status,
      progressPercent: null,
      completed: false,
    });
    void followConnectTask(providerChange.id, controller.signal);
  }, [configuringState, followConnectTask, providerChange]);

  // Ollama hook
  const ollamaCallbacks = useMemo<OllamaCallbacks>(() => ({
    onSaveSuccess: () => showSuccessAndContinue(),
    onSaveError: (message: string) => showError(message),
    onPullError: (message: string) => showError(message),
    onDeleteError: (message: string) => showError(message),
    onClearStatus: () => setStatus(null),
  }), [showError, showSuccessAndContinue]);

  const {
    ollamaRunning,
    ollamaModels,
    ollamaSearch,
    ollamaSearchResults,
    ollamaSearching,
    ollamaPulling,
    ollamaPullProgress,
    ollamaSaving,
    ollamaMaxParamBillions,
    checkOllamaStatus,
    handleOllamaSearchChange,
    pullOllamaModel,
    cancelOllamaPull,
    saveOllamaConfig,
    deleteOllamaModel,
    formatOllamaBytes,
    clearSearch,
  } = useOllamaModels(ollamaCallbacks, configureScope);

  const llamaCppCallbacks = useMemo<LlamaCppCallbacks>(() => ({
    onSaveSuccess: () => showSuccessAndContinue(),
    onSaveError: (message: string) => showError(message),
    onClearStatus: () => setStatus(null),
  }), [showError, showSuccessAndContinue]);

  const {
    llamaCppRunning,
    llamaCppInstalled,
    llamaCppSaving,
    llamaCppProgress,
    checkLlamaCppStatus,
    saveLlamaCppConfig,
    activateLocalOnly,
  } = useLlamaCppModels(llamaCppCallbacks, configureScope);

  const getAvailableAuthOptionsForProvider = useCallback((providerId: string | null) => {
    if (!providerId) return [];
    const provider = allowedProviders.find((p) => p.id === providerId);
    return provider?.authOptions.filter((opt) => {
      if (opt.mode === "subscription" && availableOAuth !== null && !SELF_SERVED_SUBSCRIPTIONS.has(providerId)) {
        // ClawBox AI's Subscription tab is served by our own routes
        // (/clawai/start + /clawai/poll) so the upstream OAuth provider
        // list doesn't gate it. Other providers stay gated since their
        // subscription flow needs a configured OAuth client.
        return availableOAuth.includes(providerId);
      }
      return true;
    }) ?? [];
  }, [allowedProviders, availableOAuth]);

  const syncProviderSelection = useCallback((providerId: string) => {
    stopPolling();
    oauthStartControllerRef.current?.abort();
    tryCloseOAuthWindow(oauthWindowRef);
    setSelectedProvider(providerId);
    setAuthMode(getAvailableAuthOptionsForProvider(providerId)[0]?.mode ?? "token");
    setModelTouched(false);
    setApiKey("");
    setShowKey(false);
    setStatus(null);
    setOauthStarted(false);
    setOauthUrl(null);
    setAuthCode("");
    setDeviceCode(null);
    setDeviceUrl(null);
    setDeviceSaving(false);
    setConfiguringState(null);
    if (providerId === "ollama") checkOllamaStatus();
    if (providerId === "llamacpp") checkLlamaCppStatus();
  }, [
    checkLlamaCppStatus,
    checkOllamaStatus,
    getAvailableAuthOptionsForProvider,
    stopPolling,
  ]);

  const configuringKind = configuringState?.kind;
  const configuringCompleted = configuringState?.completed ?? false;

  useEffect(() => {
    if (selectedProvider && allowedProviders.some((provider) => provider.id === selectedProvider)) {
      return;
    }
    if (!resolvedDefaultProvider) return;
    syncProviderSelection(resolvedDefaultProvider);
  }, [allowedProviders, resolvedDefaultProvider, selectedProvider, syncProviderSelection]);

  useEffect(() => {
    const options = getAvailableAuthOptionsForProvider(selectedProvider);
    if (!options.length) return;
    if (!options.some((opt) => opt.mode === authMode)) {
      setModelTouched(false);
      setAuthMode(options[0].mode);
    }
  }, [authMode, getAvailableAuthOptionsForProvider, selectedProvider]);

  useEffect(() => {
    if (!normalizedCurrentProvider) return;
    if (!allowedProviders.some((provider) => provider.id === normalizedCurrentProvider)) return;

    // Respect a user's explicit radio click — once they've picked a
    // provider, don't yank the selection back to whatever the parent
    // reports as currently-active. Still update the selected model slug
    // inside the active provider's panel, because that affects which
    // item is highlighted inside the list and isn't the same as the
    // provider-switch.
    if (!userSelectedProviderRef.current && selectedProvider !== normalizedCurrentProvider) {
      syncProviderSelection(normalizedCurrentProvider);
    }

    if (typeof currentModel === "string") {
      if (currentModel.startsWith("ollama/")) {
        setSelectedOllamaModel(currentModel.replace(/^ollama\//, ""));
      } else if (currentModel.startsWith("llamacpp/")) {
        setSelectedLlamaCppModel(currentModel.replace(/^llamacpp\//, ""));
      }
    }
  }, [
    allowedProviders,
    currentModel,
    normalizedCurrentProvider,
    selectedProvider,
    syncProviderSelection,
  ]);

  useEffect(() => {
    if (selectedProvider === "llamacpp") checkLlamaCppStatus();
    if (selectedProvider === "ollama") checkOllamaStatus();
  }, [selectedProvider, checkLlamaCppStatus, checkOllamaStatus]);

  useEffect(() => {
    if (configuringKind !== "generic" || configuringCompleted) return;

    // Every row except the last one is timed. The last row belongs to
    // `completeConfiguring`, so "Almost ready" appears when the request has
    // actually come back and never before it.
    const lastTimedIndex = CONFIGURING_STEP_DELAYS.length - 2;
    const timers = CONFIGURING_STEP_DELAYS.map((delay, index) =>
      index === 0 || index > lastTimedIndex
        ? null
        : setTimeout(() => {
            setConfiguringState((current) => {
              if (!current || current.kind !== "generic" || current.completed) return current;
              return { ...current, phase: Math.max(current.phase, index) };
            });
          }, delay),
    );

    return () => {
      timers.forEach((timer) => {
        if (timer) clearTimeout(timer);
      });
    };
  }, [configuringCompleted, configuringKind]);

  useEffect(() => {
    if (selectedProvider !== "ollama") return;
    if (!ollamaPulling && !ollamaSaving) return;

    const next = getOllamaOverlayProgress(
      {
        pulling: ollamaPulling,
        saving: !!ollamaSaving,
        pullProgress: ollamaPullProgress,
      },
      ollamaInstallSteps.length,
    );

    setConfiguringState({
      provider: "ollama",
      kind: "ollama",
      phase: next.phase,
      detail: next.detail,
      progressPercent: next.progressPercent,
      completed: false,
    });
  }, [
    ollamaInstallSteps.length,
    ollamaPullProgress,
    ollamaPulling,
    ollamaSaving,
    selectedProvider,
  ]);

  useEffect(() => {
    // Deliberately NOT gated on `selectedProvider` any more. `llamaCppSaving`
    // is set by exactly one thing — this hook's install — so it is the whole
    // condition. "Skip — I'll use only local AI" runs that install with a
    // DIFFERENT radio still selected (ClawBox AI is the wizard's default and
    // the customer never left it), and under the old gate its NDJSON status
    // lines landed in `llamaCppProgress` and were simply never painted: an
    // install that can spend minutes provisioning sat behind a form that
    // looked idle.
    if (!llamaCppSaving) return;

    const next = getLlamaCppOverlayProgress(llamaCppProgress, llamaCppInstallSteps.length);
    setConfiguringState({
      provider: "llamacpp",
      kind: "llamacpp",
      phase: next.phase,
      detail: next.detail,
      progressPercent: next.progressPercent,
      completed: false,
    });
  }, [llamaCppInstallSteps.length, llamaCppProgress, llamaCppSaving]);

  const selectProvider = useCallback((id: string) => {
    userSelectedProviderRef.current = true;
    // The list was expanded to make this choice; the choice is made, so it
    // closes on the chosen row rather than leaving the catalogue open above
    // the controls the customer now has to reach.
    setShowMoreProviders(false);
    syncProviderSelection(id);
  }, [syncProviderSelection]);

  const saveProviderConfig = useCallback(async (payload: Record<string, unknown>) => {
    saveControllerRef.current?.abort();
    const controller = new AbortController();
    saveControllerRef.current = controller;

    setSaving(true);
    // Settings' save is a task of the box, not named until the 202.
    showConfiguring("generic", embedded ? "" : null);
    // The overlay is timer-driven, so a save the box never answers would sit
    // on "warming up" forever. Bound the request and say what to do instead.
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, CONFIGURE_SAVE_TIMEOUT_MS);
    try {
      const res = await fetch("/setup-api/ai-models/configure", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // Settings asks for the save as a task of the box (TASK-2148); the
        // wizard keeps the request-long save.
        body: JSON.stringify({ scope: configureScope, ...payload, ...(embedded ? { background: true } : {}) }),
        signal: controller.signal,
      });
      // The bound is the request's: a task it started is followed for as long
      // as the box runs it.
      clearTimeout(timeout);
      if (controller.signal.aborted) return;
      if (!res.ok) return showError(await extractError(res, "Failed to configure"));
      const data = await res.json();
      if (controller.signal.aborted) return;
      if (res.status === 202 && typeof data.taskId === "string") {
        await followConnectTask(data.taskId, controller.signal);
      } else if (data.success) {
        await finishConfigure(data, controller.signal);
      } else {
        showError(humanizeApiError(data.error, "Failed to configure"));
      }
    } catch (err) {
      if (timedOut) {
        setSaving(false);
        return showError(CONFIGURE_SAVE_TIMEOUT_MESSAGE);
      }
      if (err instanceof DOMException && err.name === "AbortError") return;
      showError(`Failed: ${err instanceof Error ? err.message : err}`);
    } finally {
      clearTimeout(timeout);
      if (!controller.signal.aborted) setSaving(false);
    }
  }, [configureScope, embedded, extractError, finishConfigure, followConnectTask, showConfiguring, showError]);

  const selected = allowedProviders.find((p) => p.id === selectedProvider);
  // A ClawBox AI sign-in that failed says why just under its card, which on
  // the Providers page is below the fold: the owner who pressed a button
  // elsewhere (the pitch card, a chat's "Sign in to ClawBox AI again") would
  // otherwise see nothing happen at all. Brought into view at once and again
  // while the page settles: on a board (2026-10-30) the provider rows above it
  // finished loading after the scroll and pushed the line 54 px back out.
  const statusRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (status?.type !== "error" || selected?.id !== "clawai") return;
    const show = () => statusRef.current?.scrollIntoView?.({ block: "nearest" });
    show();
    const timers = [300, 900, 1800].map((ms) => window.setTimeout(show, ms));
    return () => timers.forEach((timer) => window.clearTimeout(timer));
  }, [status, selected?.id]);
  // Filter out subscription option for providers whose OAuth isn't configured on the backend
  const effectiveAuthOptions = selected?.authOptions.filter((opt) => {
    if (opt.mode === "subscription" && availableOAuth !== null && !SELF_SERVED_SUBSCRIPTIONS.has(selected.id)) {
      // ClawBox AI's Subscription tab routes through our own
      // /clawai/start + /clawai/poll endpoints — there's no third-party
      // OAuth client to gate on, so the upstream `availableOAuth` list
      // doesn't apply. Other providers stay gated by it because their
      // subscription flow needs configured OAuth client credentials.
      return availableOAuth.includes(selected.id);
    }
    return true;
  }) ?? [];
  const activeAuth =
    effectiveAuthOptions.find((a) => a.mode === authMode) ??
    effectiveAuthOptions[0];
  const currentAuthMode = activeAuth?.mode ?? authMode;
  const isSubscription = currentAuthMode === "subscription";

  // The one rule, named once — and now named in provider-models.ts, next to
  // the SUBSCRIPTION_SURFACE table it reads, because the chat header's inline
  // model switcher has to apply the same rule to the same catalogue.
  const isModelUsable = useCallback(
    (model: { availableOnSubscription?: boolean }) =>
      isModelUsableOnSubscription(model, isSubscription),
    [isSubscription],
  );

  /**
   * The curated model id the picker SHOWS and the save path SENDS — one value,
   * so the screen can never promise a model the request does not carry.
   *
   * Derived rather than corrected by an effect: reaching the Subscription tab
   * with an API-key-only model already picked (Claude Mythos 5, chosen on the
   * API Key tab moments earlier) used to leave it selected AND saveable, and a
   * state write from an effect would still leave one render where the blocked
   * id was live. `""` means the catalogue holds nothing this auth mode can run;
   * every caller below treats that as "send no model" rather than sending one
   * the customer has just been told is unavailable.
   */
  /**
   * The catalog default when this credential can route it, else the first model
   * that it can, else `""`. The ONE fallback in this component — the curated
   * picker and the blank-custom-field path both take it, so neither can quietly
   * resurrect `activeCatalog.defaultModelId` when that default is a model the
   * picker has just greyed out.
   */
  const usableDefaultModelId = useMemo(() => {
    if (!activeCatalog) return "";
    const usable = activeCatalog.models.filter(isModelUsable);
    return (usable.find((m) => m.id === activeCatalog.defaultModelId) ?? usable[0])?.id ?? "";
  }, [activeCatalog, isModelUsable]);

  const effectiveModelId = useMemo(() => {
    const requested = selectedModelId.trim();
    if (!activeCatalog || useCustomModel) return requested;
    const picked = activeCatalog.models.find((m) => m.id === requested);
    if (picked && isModelUsable(picked)) return picked.id;
    return usableDefaultModelId;
  }, [activeCatalog, selectedModelId, useCustomModel, isModelUsable, usableDefaultModelId]);

  /**
   * The catalogue HAS models and this auth mode can run none of them.
   *
   * Not gated on `useCustomModel`: a blank custom field falls back to the
   * catalogue too, so custom mode is not an exemption from the question.
   *
   * `models.length > 0` is load-bearing, not an oversight. An EMPTY catalogue
   * means the device could not enumerate one — that is "we do not know what
   * this credential can run", not "it can run nothing", and refusing the
   * sign-in on no data would be the same lie as offering Mythos was, pointing
   * the other way. On that path the save simply sends no `model` and the
   * server applies its own provider default, which is what it did before any
   * of this. (`useProviderCatalog` always falls back to the curated arrays in
   * provider-models.ts, so today this is unreachable — the condition is here
   * to keep it unreachable for the right reason.)
   *
   * A `fallback` catalogue is excluded for the same reason an empty one is: the
   * curated cold-start rows are not this box's catalogue, so "this credential
   * can run none of them" is a verdict about a list the device never confirmed.
   */
  const noUsableCatalogModel = Boolean(
    activeCatalog
    && !activeCatalog.fallback
    && activeCatalog.models.length > 0
    && !usableDefaultModelId,
  );

  const getRequestedCatalogModelId = useCallback((fallbackToDefault = false) => {
    if (!activeCatalog) return "";
    if (useCustomModel) {
      const typed = customModelId.trim();
      // A blank custom field falls back to a model this credential can actually
      // route — never to the raw catalog default, which the picker may have
      // just greyed out.
      return typed || (fallbackToDefault ? usableDefaultModelId : "");
    }
    // No `fallbackToDefault` on the curated path: `effectiveModelId` already
    // resolves to the catalog default when this credential can route it, so
    // the only way it is empty is that NOTHING in the catalogue can — and
    // falling back to the default there would post the very model the picker
    // has just greyed out.
    return effectiveModelId;
  }, [activeCatalog, customModelId, effectiveModelId, usableDefaultModelId, useCustomModel]);

  const saveModel = async () => {
    if (!selectedProvider) return showError(t("ai.selectProvider"));
    if (!apiKey.trim()) return showError(t("ai.enterKey"));
    const payload: Record<string, unknown> = {
      provider: selectedProvider,
      apiKey: apiKey.trim(),
      authMode,
    };
    if (selectedProvider === "clawai") {
      payload.clawaiTier = clawaiTier;
    } else if (activeCatalog) {
      const requestedId = getRequestedCatalogModelId();
      if (!requestedId) {
        // A typed custom id is always allowed through — the refusal is only for
        // "we have nothing to send", and which message depends on why.
        return showError(noUsableCatalogModel
          ? t("ai.modelNoneAvailable")
          : `Please choose a model for ${selectedProvider}`);
      }
      if (!isValidModelId(activeCatalog.provider, requestedId)) {
        return showError(`Invalid model ID for ${activeCatalog.provider}: ${requestedId}`);
      }
      payload.model = requestedId;
    }
    await saveProviderConfig(payload);
  };

  const lastHandledOfferRef = useRef(0);
  useEffect(() => {
    if (!openClawAIOfferRequest || openClawAIOfferRequest === lastHandledOfferRef.current) return;
    if (!allowedProviders.some((provider) => provider.id === "clawai")) return;
    // The Hermes panel has a sign-in of its own and starts that one.
    if (edition === null || (edition === "hermes" && configureScope !== "local")) return;
    lastHandledOfferRef.current = openClawAIOfferRequest;
    selectProvider("clawai");
    void startClawaiLogin();
  }, [allowedProviders, startClawaiLogin, openClawAIOfferRequest, selectProvider, edition, configureScope]);

  const lastHandledProviderSelectionRef = useRef(0);
  useEffect(() => {
    if (!providerSelectionRequest || providerSelectionRequest === lastHandledProviderSelectionRef.current) return;
    const normalizedRequestedProvider = normalizeSelectableProvider(requestedProviderId);
    if (!normalizedRequestedProvider) return;
    if (!allowedProviders.some((provider) => provider.id === normalizedRequestedProvider)) return;
    lastHandledProviderSelectionRef.current = providerSelectionRequest;
    selectProvider(normalizedRequestedProvider);
  }, [allowedProviders, providerSelectionRequest, requestedProviderId, selectProvider]);

  /**
   * One button, two meanings — and only one of them is a decline.
   *
   * In the embedded Local-AI scope the label is a plain t("skip"), which claims
   * nothing beyond moving on, so it still only moves on.
   *
   * In the wizard the label is t("ai.skipUseLocalOnly") — "Skip — I'll use only
   * local AI" — which is a CHOICE of provider wearing a skip's clothes. It used
   * to only advance, and the box it left behind had
   * `agents.defaults.model.primary` set to `llamacpp/gemma4-e2b-it-q4_0` with
   * `models.providers` still EMPTY: nothing had registered the provider that
   * name resolves through, so every chat turn died with "Unknown model:
   * llamacpp/gemma4-e2b-it-q4_0" on a box whose GGUF had been on disk the whole
   * time. So configure it here, through the same request Settings → Local AI →
   * "Make primary" sends (see `activateLocalOnly`).
   */
  const handleSkipAction = useCallback(async () => {
    setStatus(null);
    stopPolling();
    // Only the wizard's primary-scope step makes the local-AI promise, and only
    // a step that was actually given `llamacpp` to offer can keep it. A
    // cloud-only `providerIds` list still gets the honest no-op rather than an
    // install of a provider this screen is not configuring.
    const canConfigureLocal =
      configureScope !== "local"
      && allowedProviders.some((provider) => provider.id === "llamacpp");
    if (!canConfigureLocal) {
      onNext?.();
      return;
    }
    // The selected radio is deliberately left alone: the customer never chose
    // it and moving it would abort a half-finished OAuth and discard a typed
    // key (see syncProviderSelection). The progress overlay does not need it —
    // its effect keys on `llamaCppSaving` alone.
    //
    // Deliberately no onNext() here either: the hook's callbacks own both
    // terminal transitions. Success runs showSuccessAndContinue → the overlay's
    // completion → onNext, so the wizard advances only once the box can
    // actually answer; failure runs showError, which keeps the customer on this
    // step with the reason instead of advancing a wizard that configured
    // nothing and calling that "use only local AI".
    await activateLocalOnly();
  }, [activateLocalOnly, allowedProviders, configureScope, onNext, stopPolling]);

  // Save token received from any OAuth flow (device or redirect)
  const saveOAuthToken = useCallback(async (
    tokenData: { access_token?: string; id_token?: string; refresh_token?: string; expires_in?: number; projectId?: string; oauthHandoff?: boolean }
  ) => {
    if (noUsableCatalogModel && !getRequestedCatalogModelId(true)) {
      // Every model in the catalogue sits outside this sign-in's surface and
      // the customer has not typed one of their own. Say so, rather than
      // configuring the provider and letting the server's own default — which
      // comes from the same catalogue — fail at the first turn. Before the
      // controller, so a refused save leaves no live one behind.
      return showError(t("ai.modelNoneAvailable"));
    }
    saveControllerRef.current?.abort();
    const controller = new AbortController();
    saveControllerRef.current = controller;

    showConfiguring("generic", embedded ? "" : null);

    try {
      // For subscription flows (ChatGPT OAuth), include the user's model pick
      // so the backend writes the chosen id instead of the PROVIDERS
      // subscriptionOverride default. Without this, picking a model in the
      // wizard would silently be ignored for OAuth providers. The reference
      // the backend writes is `openai/<chosen>` — the `codex` namespace this
      // comment used to name is retired (src/lib/chatgpt-subscription.ts).
      const subscriptionModel = getRequestedCatalogModelId(true);
      // Device-auth (server-side handoff): the provider tokens were persisted
      // to a server-only file by device-poll, so we send no token fields —
      // just the handoff flag telling configure to read them there. The
      // redirect/exchange path (Anthropic) still posts the real tokens.
      const configureBody = tokenData.oauthHandoff
        ? {
            scope: configureScope,
            provider: selectedProvider,
            authMode: "subscription",
            oauthHandoff: true,
            // projectId is not a secret (a GCP identifier) — relay it in the
            // body for the Google handoff since the server-only token file
            // doesn't carry it.
            ...(tokenData.projectId ? { projectId: tokenData.projectId } : {}),
            ...(subscriptionModel ? { model: subscriptionModel } : {}),
          }
        : {
            scope: configureScope,
            provider: selectedProvider,
            apiKey: tokenData.access_token,
            authMode: "subscription",
            idToken: tokenData.id_token,
            refreshToken: tokenData.refresh_token,
            expiresIn: tokenData.expires_in,
            ...(tokenData.projectId ? { projectId: tokenData.projectId } : {}),
            ...(subscriptionModel ? { model: subscriptionModel } : {}),
          };
      const saveRes = await fetch("/setup-api/ai-models/configure", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...configureBody, ...(embedded ? { background: true } : {}) }),
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      if (!saveRes.ok) return showError(await extractError(saveRes, "Failed to save token"));
      const saveData = await saveRes.json();
      if (controller.signal.aborted) return;
      if (saveRes.status === 202 && typeof saveData.taskId === "string") {
        await followConnectTask(saveData.taskId, controller.signal);
      } else if (saveData.success) {
        await finishConfigure(saveData, controller.signal);
      } else {
        showError(humanizeApiError(saveData.error, "Failed to save token"));
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return;
      showError(`Failed: ${err instanceof Error ? err.message : err}`);
    }
  }, [configureScope, embedded, extractError, finishConfigure, followConnectTask, getRequestedCatalogModelId, noUsableCatalogModel, selectedProvider, showConfiguring, showError, t]);

  // --- Device auth flow (OpenAI, Google) ---

  const deviceAuthLabels = useMemo<Record<string, {
    description: string;
    button: string;
    success: string;
  }>>(() => ({
    openai: {
      description: t("ai.openaiConnectDesc"),
      button: t("ai.openaiConnect"),
      success: t("ai.openaiSuccess"),
    },
  }), [t]);
  const currentDevice = deviceAuthLabels[selectedProvider ?? "openai"] ?? deviceAuthLabels.openai;

  const pollDeviceAuth = useCallback(async (interval: number) => {
    pollControllerRef.current?.abort();
    const controller = new AbortController();
    pollControllerRef.current = controller;

    try {
      const res = await fetch("/setup-api/ai-models/oauth/device-poll", {
        method: "POST",
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;

      if (!res.ok) {
        const errMsg = await extractError(res, "Polling failed");
        // Session expired or invalid — stop polling
        stopPolling();
        showError(errMsg);
        return;
      }

      const data = await res.json();
      if (controller.signal.aborted) return;

      if (data.status === "complete") {
        stopPolling();
        setDeviceSaving(true);
        // Tokens never touch the browser: device-poll persisted them to a
        // server-only file. Signal the configure route to read them there.
        await saveOAuthToken({ oauthHandoff: true });
        return;
      }

      if (data.status === "pending") {
        // Schedule next poll
        pollRef.current = setTimeout(() => pollDeviceAuth(interval), interval * 1000);
        return;
      }

      // Unexpected response
      if (data.error) {
        stopPolling();
        showError(humanizeApiError(data.error, "Sign-in did not complete"));
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return;
      // Network error — retry
      pollRef.current = setTimeout(() => pollDeviceAuth(interval), interval * 1000);
    }
  }, [extractError, showError, stopPolling, saveOAuthToken]);

  const startDeviceAuth = async () => {
    stopPolling();
    oauthStartControllerRef.current?.abort();
    const controller = new AbortController();
    oauthStartControllerRef.current = controller;

    setStatus(null);
    setDeviceCode(null);
    setDeviceUrl(null);

    try {
      const res = await fetch("/setup-api/ai-models/oauth/device-start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider: selectedProvider }),
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      if (!res.ok) return showError(await extractError(res, "Failed to start device auth"));
      const data = await res.json();
      if (controller.signal.aborted) return;

      if (data.user_code && data.verification_url) {
        setDeviceCode(data.user_code);
        setDeviceUrl(data.verification_url);
        setDevicePolling(true);
        // Start polling
        const interval = data.interval || 5;
        pollRef.current = setTimeout(() => pollDeviceAuth(interval), interval * 1000);
      } else {
        showError("Unexpected response from device auth");
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return;
      showError(`Failed: ${err instanceof Error ? err.message : err}`);
    }
  };

  // --- Redirect OAuth flow (Anthropic) ---

  /**
   * Start redirect OAuth without losing the click's browser user activation.
   *
   * The authorization URL comes from an awaited device request. Opening it
   * only after that await lets popup blockers reject a legitimate sign-in, so
   * reserve a blank tab synchronously and navigate it when the URL arrives.
   * The rendered URL remains a direct recovery path when even that reservation
   * is blocked (or an embedded browser refuses scripted windows entirely).
   */
  const startOAuth = async () => {
    oauthStartControllerRef.current?.abort();
    const controller = new AbortController();
    oauthStartControllerRef.current = controller;

    tryCloseOAuthWindow(oauthWindowRef);
    let preparedWindow: Window | null = null;
    try {
      preparedWindow = window.open("about:blank", "_blank");
      if (preparedWindow) oauthWindowRef.current = preparedWindow;
    } catch {
      // Embedded browsers may reject window.open itself. The direct link shown
      // after the request is the recovery path, so the request still proceeds.
    }

    setStatus(null);
    setOauthStarted(false);
    setOauthUrl(null);
    setAuthCode("");
    try {
      const res = await fetch("/setup-api/ai-models/oauth/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider: selectedProvider }),
        signal: controller.signal,
      });
      if (controller.signal.aborted) {
        if (oauthWindowRef.current === preparedWindow) tryCloseOAuthWindow(oauthWindowRef);
        return;
      }
      if (!res.ok) {
        const message = await extractError(res, "Failed to start OAuth");
        if (oauthWindowRef.current === preparedWindow) tryCloseOAuthWindow(oauthWindowRef);
        return showError(message);
      }
      const data = await res.json();
      if (controller.signal.aborted) {
        if (oauthWindowRef.current === preparedWindow) tryCloseOAuthWindow(oauthWindowRef);
        return;
      }
      const authorizationUrl = typeof data.url === "string" && data.url ? data.url : null;
      if (authorizationUrl) {
        setOauthUrl(authorizationUrl);
        if (preparedWindow && !preparedWindow.closed) {
          try {
            preparedWindow.location.replace(authorizationUrl);
          } catch {
            // The direct link below remains usable if the reserved tab was
            // closed or its WindowProxy cannot be navigated.
          }
        }
        setOauthStarted(true);
      } else {
        if (oauthWindowRef.current === preparedWindow) tryCloseOAuthWindow(oauthWindowRef);
        showError("Unexpected response from OAuth");
      }
    } catch (err) {
      if (oauthWindowRef.current === preparedWindow) tryCloseOAuthWindow(oauthWindowRef);
      if (err instanceof DOMException && err.name === "AbortError") return;
      showError(`Failed: ${err instanceof Error ? err.message : err}`);
    }
  };

  const exchangeCode = async () => {
    if (!authCode.trim()) return showError(t("ai.enterKey"));

    const parsedCode = parseAuthInput(authCode);
    if (!parsedCode) return showError("Could not extract authorization code from input");

    exchangeControllerRef.current?.abort();
    const controller = new AbortController();
    exchangeControllerRef.current = controller;

    setExchanging(true);
    setStatus(null);
    showConfiguring();
    try {
      const exchangeRes = await fetch("/setup-api/ai-models/oauth/exchange", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: parsedCode }),
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      if (!exchangeRes.ok) return showError(await extractError(exchangeRes, "Token exchange failed"));
      const tokenData = await exchangeRes.json();
      if (controller.signal.aborted) return;
      // Exchange now persists the tokens server-side and returns only a status
      // (keeping access/refresh/id tokens off the plain-HTTP setup-AP hop), so
      // complete the config through the same server-side handoff the
      // device-code flow uses. projectId (non-secret) is relayed for Google.
      if (tokenData.status !== "complete") {
        return showError(humanizeApiError(tokenData.error, "Sign-in did not complete"));
      }
      await saveOAuthToken({ oauthHandoff: true, projectId: tokenData.projectId });
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return;
      showError(`Failed: ${err instanceof Error ? err.message : err}`);
    } finally {
      if (!controller.signal.aborted) setExchanging(false);
    }
  };

  // ClawBox AI's description lives in the shared row (CLAWBOX_AI_DESCRIPTION).
  const providerDesc: Record<string, string> = {
    anthropic: t("ai.claudeModels"),
    openai: t("ai.gptModels"),
    google: t("ai.geminiModels"),
    openrouter: t("ai.multiProvider"),
    xai: t("ai.grokModels"),
    ollama: t("ai.runLocally"),
    llamacpp: "GGUF + llama.cpp for 8GB devices",
  };

  const useDeviceAuth = isSubscription && DEVICE_AUTH_PROVIDERS.has(selectedProvider ?? "");

  // A model the SUBSCRIPTION surface does not carry is SHOWN, not hidden, and
  // it says why. `availableOnSubscription === undefined` means the box could
  // not enumerate that surface — unknown is not "no", so nothing gets marked
  // and the customer keeps the whole list.
  const modelOptions: HeaderDropdownOption[] = useMemo(
    () => (activeCatalog?.models ?? []).map((option) => {
      const blocked = !isModelUsable(option);
      return {
        id: option.id,
        label: option.label,
        // The live catalog ships no hint for most providers, and the old
        // `{label} — {hint}` template rendered a dangling em-dash on every one
        // of those rows. Falling back to the model id also tells the two rows
        // that both label themselves "Claude Haiku 4.5" apart.
        hint: option.hint || option.id,
        disabled: blocked,
        unavailableReason: blocked ? t("ai.modelNeedsApiKey") : undefined,
      };
    }),
    [activeCatalog, isModelUsable, t],
  );
  const hasBlockedModel = modelOptions.some((option) => option.disabled);

  const oauthLabels: Record<string, {
    button: string;
    description: string;
    success: string;
    steps: string[];
    inputLabel: string;
    inputPlaceholder: string;
  }> = {
    anthropic: {
      button: t("ai.anthropicConnect"),
      description: t("ai.anthropicConnectDesc"),
      success: t("ai.anthropicSuccess"),
      steps: [t("ai.anthropicStep1"), t("ai.anthropicStep2"), t("ai.anthropicStep3")],
      inputLabel: t("ai.anthropicInputLabel"),
      inputPlaceholder: t("ai.anthropicInputPlaceholder"),
    },
    openai: {
      button: t("ai.openaiConnect"),
      description: t("ai.openaiConnectDesc"),
      success: t("ai.openaiSuccess"),
      steps: [t("ai.openaiStep1"), t("ai.openaiStep2"), t("ai.openaiStep3")],
      inputLabel: t("ai.openaiInputLabel"),
      inputPlaceholder: t("ai.openaiInputPlaceholder"),
    },
    google: {
      button: t("ai.googleConnect"),
      description: t("ai.googleConnectDesc"),
      success: t("ai.googleSuccess"),
      steps: [t("ai.googleStep1"), t("ai.googleStep2"), t("ai.googleStep3")],
      inputLabel: t("ai.googleInputLabel"),
      inputPlaceholder: t("ai.googleInputPlaceholder"),
    },
  };
  const DEFAULT_OAUTH_PROVIDER = "anthropic";
  const currentOAuth = oauthLabels[selectedProvider ?? DEFAULT_OAUTH_PROVIDER] ?? oauthLabels[DEFAULT_OAUTH_PROVIDER];
  const selectedConnectLabel = getConnectButtonLabel(selected?.name);

  // --- Render helpers ---

  const renderProviderModelPicker = () => {
    if (!activeCatalog || !selected) return null;
    const modelPickerExpanded = modelPickerOpen || useCustomModel;
    const currentModelLabel =
      activeCatalog.models.find((option) => option.id === effectiveModelId)?.label
      || effectiveModelId
      || activeCatalog.defaultModelId;
    if (!modelPickerExpanded) {
      return (
        <button
          type="button"
          onClick={() => setModelPickerOpen(true)}
          aria-expanded={false}
          className="mt-4 flex w-full min-h-[44px] items-center justify-between gap-3 px-4 py-2 bg-[var(--fill-1)] border border-[var(--hair-2)] rounded-[var(--r-1)] text-left cursor-pointer hover:bg-[var(--fill-2)] transition-colors duration-[var(--d-2)] ease-[var(--ease-standard)]"
        >
          <span className="flex min-w-0 flex-col">
            <span className="text-[length:var(--t-2)] font-semibold text-[var(--text-secondary)]">
              {t("ai.model")}
            </span>
            {/* Wrapped, not clipped: this line is the model id, which is the
                one thing a customer opens this button to read, and "Change"
                beside it never shrinks. Same call as the provider hero. */}
            <span className="break-words text-[length:var(--t-4)] text-[var(--text-primary)]">
              {currentModelLabel}
            </span>
          </span>
          <span className="shrink-0 text-[length:var(--t-2)] font-semibold text-[var(--coral-bright)]">
            {t("ai.modelChange")}
          </span>
        </button>
      );
    }
    return (
      <div className="mt-4">
        <label
          htmlFor="ai-provider-model"
          className="block text-[length:var(--t-2)] font-semibold text-[var(--text-secondary)] mb-2"
        >
          {t("ai.model")}
        </label>
        {!useCustomModel ? (
          // NOT a native <select>. Its <option> list is painted by the browser
          // — white ground, pale text, no way to theme it — so on this dark
          // wizard the OPEN list was unreadable, and a native option cannot
          // carry the second line that says why a row is unavailable.
          <HeaderDropdown
            id="ai-provider-model"
            variant="field"
            hermes={edition === "hermes"}
            ariaLabel={t("ai.model")}
            value={effectiveModelId}
            options={modelOptions}
            onChange={(id) => {
              setModelTouched(true);
              setSelectedModelId(id);
            }}
          />
        ) : (
          <input
            id="ai-provider-model"
            type="text"
            value={customModelId}
            onChange={(e) => {
              setModelTouched(true);
              setCustomModelId(e.target.value);
            }}
            placeholder={
              selected.id === "openrouter"
                ? "org/model-id (e.g. mistralai/mistral-large)"
                : `model-id (e.g. ${activeCatalog.defaultModelId})`
            }
            spellCheck={false}
            autoComplete="off"
            className="w-full min-h-[48px] px-4 py-3 bg-[var(--fill-2)] border border-[var(--hair-2)] rounded-[var(--r-2)] text-[length:var(--t-4)] text-[var(--text-primary)] outline-none focus:border-[var(--coral-bright)] transition-colors duration-[var(--d-2)] ease-[var(--ease-standard)] placeholder:text-[var(--text-muted)]"
          />
        )}
        {activeCatalog.allowCustom && (
          <button
            type="button"
            onClick={() => {
              setModelTouched(true);
              setUseCustomModel((value) => !value);
            }}
            className="mt-2 bg-transparent p-0 text-[length:var(--t-2)] font-semibold text-[var(--coral-bright)] hover:text-orange-300 cursor-pointer border-none"
          >
            {useCustomModel
              ? t("ai.modelCuratedToggle")
              : t("ai.modelCustomToggle")}
          </button>
        )}
        {hasBlockedModel && !useCustomModel && (
          <p className="mt-2 text-[length:var(--t-2)] leading-[1.5] text-[var(--text-secondary)]">
            {t("ai.modelSubscriptionNote")}
          </p>
        )}
        <p className="mt-2 text-[length:var(--t-2)] leading-[1.5] text-[var(--text-muted)]">
          {selected.id === "openrouter"
            ? t("ai.modelHelpOpenRouter")
            : t("ai.modelHelp")}
        </p>
      </div>
    );
  };

  const renderDeviceAuth = () => (
    <div>
      <p className="text-[length:var(--t-2)] text-[var(--text-secondary)] mb-4 leading-[1.6]">
        {currentDevice.description}
      </p>

      {!deviceCode ? (
        <button
          type="button"
          onClick={startDeviceAuth}
          className={PRIMARY_ACTION_CLASS}
        >
          {selectedConnectLabel}
        </button>
      ) : (
        <div>
          <div className="mb-4 p-4 bg-[var(--bg-deep)] border border-[var(--border-subtle)] rounded-[var(--r-1)] text-center">
            <button
              type="button"
              onClick={() => {
                const win = window.open(deviceUrl!, "_blank");
                if (win) {
                  oauthWindowRef.current = win;
                }
              }}
              className="w-full min-h-[48px] px-4 bg-[var(--coral-bright)] hover:bg-orange-500 text-white font-semibold rounded-[var(--r-1)] transition-colors duration-[var(--d-2)] ease-[var(--ease-standard)] text-[length:var(--t-4)] cursor-pointer"
            >
              {t("ai.openAuthPage")}
            </button>
            <p className="text-[length:var(--t-2)] text-[var(--text-secondary)] mt-4 mb-2">{t("ai.thenEnterCode")}</p>
            <div className="px-4 py-3 bg-[var(--bg-surface)] rounded-[var(--r-1)] inline-flex items-center gap-2">
              <span className="text-[length:var(--t-6)] font-mono font-bold text-[var(--text-primary)] tracking-[0.16em] select-all">
                {deviceCode}
              </span>
              <button
                type="button"
                onClick={() => {
                  try {
                    const ta = document.createElement("textarea");
                    ta.value = deviceCode!;
                    ta.style.position = "fixed";
                    ta.style.opacity = "0";
                    document.body.appendChild(ta);
                    ta.select();
                    document.execCommand("copy");
                    document.body.removeChild(ta);
                    const btn = document.getElementById("copy-code-btn");
                    if (btn) { btn.textContent = t("copied"); setTimeout(() => { btn.textContent = t("copy"); }, 1500); }
                  } catch { /* ignore */ }
                }}
                id="copy-code-btn"
                className="ml-1 px-2 py-1 text-[length:var(--t-2)] font-semibold text-[var(--coral-bright)] bg-[var(--bg-deep)] border border-[var(--border-subtle)] rounded-[var(--r-1)] hover:bg-[var(--bg-surface)] cursor-pointer transition-colors duration-[var(--d-2)] ease-[var(--ease-standard)]"
              >
                {t("copy")}
              </button>
            </div>
            <p className="mt-2 text-[length:var(--t-2)] text-[var(--text-muted)]">
              {t("ai.codeExpires")}
            </p>
          </div>

          {(devicePolling || deviceSaving) && (
            <div className="flex items-center gap-2 text-[length:var(--t-2)] text-[var(--text-secondary)]">
              <span className="inline-block w-3.5 h-3.5 border-2 border-[var(--coral-bright)] border-t-transparent rounded-full animate-spin" />
              {deviceSaving ? t("ai.authorizedConnecting") : t("ai.waitingAuth")}
            </div>
          )}

          <button
            type="button"
            onClick={startDeviceAuth}
            className={`mt-2 ${QUIET_LINK_CLASS}`}
          >
            {t("ai.getNewCode")}
          </button>
        </div>
      )}
    </div>
  );

  const renderRedirectOAuth = () => (
    <div>
      <p className="text-[length:var(--t-2)] text-[var(--text-secondary)] mb-4 leading-[1.6]">
        {currentOAuth.description}
      </p>

      {selectedProvider === "anthropic" && listAccountLabel && !oauthStarted && (
        <div className="mb-4 p-3 bg-[var(--bg-deep)] border border-[var(--border-subtle)] rounded-[var(--r-1)]" data-testid="ai-anthropic-use-list-account">
          <p className="text-[length:var(--t-2)] text-[var(--text-secondary)] mb-3 leading-[1.5]">
            {t("settings.anthropicAccounts.chatFromListHint", { label: listAccountLabel })}
          </p>
          <button type="button" onClick={() => void chatOnListAccount()} className={PRIMARY_ACTION_CLASS}>
            {t("settings.anthropicAccounts.chatFromList", { label: listAccountLabel })}
          </button>
          <p className="mt-3 text-[length:var(--t-2)] text-[var(--text-muted)] leading-[1.5]">
            {t("settings.anthropicAccounts.chatFromListOther")}
          </p>
        </div>
      )}

      {!oauthStarted ? (
        <button
          type="button"
          onClick={startOAuth}
          className={PRIMARY_ACTION_CLASS}
        >
          {selectedConnectLabel}
        </button>
      ) : (
        <div>
          {oauthUrl && (
            <a
              href={oauthUrl}
              target="_blank"
              rel="noopener noreferrer"
              className={`mb-3 inline-flex ${QUIET_LINK_CLASS}`}
            >
              {t("ai.openAuthPage")}
            </a>
          )}
          {/* A numbered list, not three lines separated by <br>: the steps
              are an ordered list, so a screen reader should be told how
              many there are and which one it is on. */}
          <ol className="mb-4 p-3 bg-[var(--bg-deep)] border border-[var(--border-subtle)] rounded-[var(--r-1)] list-none space-y-1">
            {currentOAuth.steps.map((step, i) => (
              <li key={i} className="flex gap-2 text-[length:var(--t-2)] leading-[1.5] text-[var(--text-primary)]">
                <span aria-hidden="true" className="shrink-0 font-semibold text-[var(--coral-bright)] tabular-nums">
                  {i + 1}.
                </span>
                <span className="min-w-0">{step}</span>
              </li>
            ))}
          </ol>

          <label
            htmlFor="oauth-auth-code"
            className="block text-[length:var(--t-2)] font-semibold text-[var(--text-secondary)] mb-2"
          >
            {currentOAuth.inputLabel}
          </label>
          <input
            id="oauth-auth-code"
            type="text"
            value={authCode}
            onChange={(e) => setAuthCode(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") exchangeCode();
            }}
            placeholder={currentOAuth.inputPlaceholder}
            spellCheck={false}
            autoComplete="off"
            className="w-full min-h-[48px] px-4 py-3 bg-[var(--fill-2)] border border-[var(--hair-2)] rounded-[var(--r-2)] text-[length:var(--t-4)] text-[var(--text-primary)] outline-none focus:border-[var(--coral-bright)] transition-colors duration-[var(--d-2)] ease-[var(--ease-standard)] placeholder:text-[var(--text-muted)]"
          />

          <button
            type="button"
            onClick={startOAuth}
            className={`mt-2 ${QUIET_LINK_CLASS}`}
          >
            {t("ai.restartAuth")}
          </button>
        </div>
      )}
    </div>
  );

  const handleConfiguringDone = useCallback(() => {
    // A warning REPLACES the "Configured" line rather than joining it: the
    // save did land, and repeating that while withholding the part that did
    // not is how a non-fatal failure stays invisible. Amber, not green.
    const settled: { type: "success" | "info"; message: string } = saveWarning
      ? { type: "info", message: saveWarning }
      : { type: "success", message: embedded ? t("set.connect.done", { name: configuringState?.provider === "clawai" ? "ClawBox AI" : PROVIDERS.find((p) => p.id === configuringState?.provider)?.name ?? "AI" }) : t("ai.configured") };
    if (embedded) {
      setConfiguringState(null);
      setStatus(settled);
      onConfigured?.(settled);
    } else if (onNext) {
      // The wizard advances off this step, so nothing rendered here survives
      // the transition. The device-auth card it lands on has no manual
      // continue control, so HOLDING here would strand a first-run owner
      // behind a link labelled "Skip — use local only".
      //
      // What is being traded, stated plainly rather than wished away: the
      // wizard branch discards whatever `saveWarning` holds. There are two
      // producers, and neither is worth stopping a first-run wizard for.
      //
      // There is no gateway warning to lose: the configure route never waits
      // for a restarted gateway (TASK-1535 — it answers once the restart is
      // underway, and most saves no longer restart at all), and only Settings
      // waits for it on the page. Deliberate — a slow gateway must not stop a
      // first-run wizard, and the box recovers within seconds. A gateway that
      // never comes back is not silent either;
      // it surfaces at the chat the wizard hands off to, which cannot open a
      // session without one. (The ChatGPT-order warning is a Settings-only
      // state and really does reappear there.)
      //
      // The unresolvable-primary warning (TASK-705) IS reachable here, and it
      // is dropped rather than shown: it says an id is in no catalogue the box
      // has, and the answer to that is to pick a model — which is the very
      // screen the owner is on, and the Settings row they will land on next.
      // Holding the wizard on it would strand them behind a card with no
      // continue control. Its four other call sites (the ClawBox AI poll, the
      // llama.cpp install route, the Ollama hook) drop it too; carrying it
      // through all of them is its own change.
      if (saveWarning) console.warn("[ai-models] configure warning:", saveWarning);
      onNext();
    } else {
      setConfiguringState(null);
      setStatus(settled);
    }
  }, [embedded, configuringState?.provider, onNext, onConfigured, saveWarning, t]);

  useEffect(() => {
    if (!configuringState?.completed) return;
    const timer = setTimeout(handleConfiguringDone, 900);
    return () => clearTimeout(timer);
  }, [configuringState?.completed, handleConfiguringDone]);

  // EVERY provider this panel was asked to offer, including one the box can
  // currently run no model from (TASK-668). This is the CONNECT list, and
  // connecting is the way out of that state: saving a cloud provider writes its
  // configured model rows and `models.mode: "merge"`, which is what makes it
  // routable again. Hiding it here would leave a box with no door — the
  // Providers strip above drops such a row precisely because this one does not.
  const baseProviders = providerIdSet ? allowedProviders : PROVIDERS;
  // The list opens on the provider that is actually in play and keeps the rest
  // one tap behind the same toggle that used to reveal only the secondary
  // ones. Four rows plus that toggle is ~350px of catalogue standing on top of
  // a card whose whole job is one button, and the customer taking the default
  // — ClawBox AI, already selected — was being asked to scroll past the
  // alternatives to reach it. Nothing is removed: the toggle is always there
  // while anything is hidden, and choosing from the expanded list closes it
  // again (see selectProvider) so browsing the options never leaves the action
  // stranded below the fold.
  //
  // The `selectedInList` guard matters for the frame between a provider set
  // changing and the effect that re-points `selectedProvider` at it: filtering
  // on a selection that isn't there yet would render an empty list.
  const selectedInList = baseProviders.some((provider) => provider.id === selectedProvider);
  const providerListCollapsed = !showMoreProviders && selectedInList && baseProviders.length > 1;
  const displayedProviders = providerListCollapsed
    ? baseProviders.filter((provider) => provider.id === selectedProvider)
    : baseProviders;
  const shouldShowMoreProviders = providerListCollapsed;
  const resolvedTitle = title ?? t("ai.title");
  const resolvedDescription = description ?? t("ai.description");

  /** The other way in to the same AI: whatever the first had begun is dropped. */
  const pickAuth = (mode: AuthMode) => {
    if (selected?.id === "clawai") {
      stopClawaiLogin();
      resetClawaiLogin();
    } else {
      stopPolling();
      oauthStartControllerRef.current?.abort();
      tryCloseOAuthWindow(oauthWindowRef);
      setModelTouched(false);
      setOauthStarted(false);
      setOauthUrl(null);
      setAuthCode("");
      setDeviceCode(null);
      setDeviceUrl(null);
    }
    setAuthMode(mode);
    setApiKey("");
    setShowKey(false);
    setStatus(null);
  };

  // Settings: first the list, then the page of the one that was chosen. The
  // heading of what is on screen takes the focus when that changes.
  const choosing = !(selectedInList && providerListCollapsed) && baseProviders.length > 1;
  const stepRef = useRef<HTMLDivElement>(null);
  const wasChoosing = useRef(choosing);
  useEffect(() => {
    if (!embedded || edition === "hermes") return;
    onChoosing?.(!choosing);
    if (wasChoosing.current !== choosing) stepRef.current?.focus();
    wasChoosing.current = choosing;
  }, [embedded, edition, choosing, onChoosing]);

  /** Settings: how the chosen AI is connected. One orange button at any moment. */
  const connectInKit = () => {
    if (!selected || !activeAuth) return null;
    const isClawai = selected.id === "clawai";
    const connect = (onClick: () => void, busy: boolean, ready: boolean) => <Buttons><Button kind="main" busy={busy} disabled={!ready} onClick={onClick}>{busy ? t("connecting") : t("settings.connect")}</Button></Buttons>;
    if (isSubscription) {
      if (isClawai) return <ClawboxAiDeviceLogin deviceCode={clawaiLogin.deviceCode} verificationUrl={clawaiLogin.verificationUrl} polling={clawaiLogin.polling} busy={saving} onStart={() => { void startClawaiLogin(); }} />;
      if (selected.id === "xai") return <XaiSignInPanel t={t} startLabel={t("ai.xaiSignInButton")} onSignedIn={() => void saveOAuthToken({})} />;
      if (useDeviceAuth) {
        return deviceCode && deviceUrl
          ? <><DeviceCodeCard code={deviceCode} verificationUrl={deviceUrl} polling={devicePolling && !deviceSaving} onNewCode={startDeviceAuth} />{deviceSaving && <Status tone="busy" live>{t("ai.authorizedConnecting")}</Status>}</>
          : <><p>{currentDevice.description}</p><Buttons><Button kind="main" onClick={startDeviceAuth}>{currentDevice.button}</Button></Buttons></>;
      }
      if (oauthStarted) {
        return (
          <>
            <Steps>{currentOAuth.steps.map((step) => <li key={step}>{step}</li>)}</Steps>
            <Field id="oauth-auth-code" label={currentOAuth.inputLabel} value={authCode} placeholder={currentOAuth.inputPlaceholder} spellCheck={false} autoComplete="off" onChange={(e) => setAuthCode(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") exchangeCode(); }} />
            <Buttons>
              <Button kind="main" busy={exchanging} disabled={!authCode.trim()} onClick={exchangeCode}>{exchanging ? t("connecting") : t("settings.connect")}</Button>
              {oauthUrl && <ButtonLink kind="quiet" icon="open_in_new" href={oauthUrl}>{t("ai.openAuthPage")}</ButtonLink>}
              <Button kind="quiet" onClick={startOAuth}>{t("ai.restartAuth")}</Button>
            </Buttons>
          </>
        );
      }
      const listed = selectedProvider === "anthropic" && listAccountLabel;
      return (
        <>
          {listed && (
            <Note live={false} testId="ai-anthropic-use-list-account" action={<Button kind="main" onClick={() => void chatOnListAccount()}>{t("settings.anthropicAccounts.chatFromList", { label: listAccountLabel })}</Button>}>
              {t("settings.anthropicAccounts.chatFromListHint", { label: listAccountLabel })}
            </Note>
          )}
          <p>{listed ? t("settings.anthropicAccounts.chatFromListOther") : currentOAuth.description}</p>
          <Buttons><Button kind={listed ? "key" : "main"} onClick={startOAuth}>{currentOAuth.button}</Button></Buttons>
        </>
      );
    }
    return (
      <>
        <SecretField id={isClawai ? "clawai-portal-token" : "ai-api-key"} label={isClawai ? t("set.connect.clawaiKey") : t("set.connect.key", { name: selected.name })} show={t("login.showKey")} hide={t("login.hideKey")} value={apiKey} placeholder={isClawai ? t("ai.pastePortalToken") : activeAuth.placeholder}
          help={isClawai ? t("set.connect.clawaiKeyHelp") : <>{activeAuth.hint}{selected.id === "xai" && <> {t("ai.xaiReplacesSignIn")}</>}</>}
          onChange={(e) => { setApiKey(e.target.value); if (status?.type === "error") setStatus(null); }} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); void saveModel(); } }} />
        <Buttons>
          <Button kind="main" busy={saving} disabled={isClawai && !apiKey.trim()} onClick={saveModel}>{saving ? t("connecting") : t("settings.connect")}</Button>
          {(isClawai || activeAuth.tokenUrl) && <ButtonLink kind="quiet" icon="open_in_new" href={isClawai ? PORTAL_LOGIN_URL : activeAuth.tokenUrl}>{isClawai ? t("ai.clawboxPortal") : activeAuth.tokenUrlLabel === "Get API Key" ? t("ai.getApiKey") : t("ai.getToken")}</ButtonLink>}
        </Buttons>
      </>
    );
  };

  /** Settings: which of this AI's models answers. The usual one is already picked, so it is one line until "Change". */
  const modelInKit = () => {
    if (!activeCatalog || !selected || selected.id === "clawai") return null;
    const id = useCustomModel ? customModelId.trim() : effectiveModelId;
    const now = activeCatalog.models.find((option) => option.id === id)?.label || id || activeCatalog.defaultModelId;
    // Shut by hand, a typed model stays the one that is sent, and this line names it.
    const open = modelPickerOpen ?? useCustomModel;
    return (
      <>
        <Row label={t("ai.model")} help={now}><Button small kind="quiet" aria-label={`${t("ai.model")}: ${now}. ${t("ai.modelChange")}`} aria-expanded={open} onClick={() => { setModelPickerOpen(!open); if (open && !customModelId.trim()) setUseCustomModel(false); }}>{t("ai.modelChange")}</Button></Row>
        {open && (
          <div className="k-pad">
            {useCustomModel
              ? <Field id="ai-provider-model" label={t("ai.model")} quiet value={customModelId} spellCheck={false} autoComplete="off" placeholder={selected.id === "openrouter" ? "org/model-id (e.g. mistralai/mistral-large)" : `model-id (e.g. ${activeCatalog.defaultModelId})`} onChange={(e) => { setModelTouched(true); setCustomModelId(e.target.value); }} />
              : <HeaderDropdown id="ai-provider-model" variant="field" hermes={edition === "hermes"} ariaLabel={t("ai.model")} value={effectiveModelId} options={modelOptions} onChange={(id) => { setModelTouched(true); setSelectedModelId(id); }} />}
            {hasBlockedModel && !useCustomModel && <p className="k-small">{t("ai.modelSubscriptionNote")}</p>}
            <p className="k-small">{t(selected.id === "openrouter" ? "ai.modelHelpOpenRouter" : "ai.modelHelp")}</p>
            {activeCatalog.allowCustom && <Buttons><Button small kind="quiet" onClick={() => { setModelTouched(true); setUseCustomModel((value) => !value); }}>{t(useCustomModel ? "ai.modelCuratedToggle" : "ai.modelCustomToggle")}</Button></Buttons>}
          </div>
        )}
      </>
    );
  };

  if (embedded && edition === null) return <div data-testid={testId}><Loading label={t("ai.loadingPanel")} rows={4} /></div>;
  if (embedded && edition !== "hermes") {
    const said = status && (status.message === FREE_PLAN_NOT_ACTIVATED_TEXT ? { ...status, message: inApp ? t(ACCOUNT_NOT_ACTIVE_KEY) : <>{t(FREE_PLAN_NOT_ACTIVATED_KEY)} <a className="k-link" href={PORTAL_DASHBOARD_URL} target="_blank" rel="noopener noreferrer">{PORTAL_DASHBOARD_URL}</a></> } : status);
    const nameOf = (id: string) => (id === "clawai" ? "ClawBox AI" : PROVIDERS.find((p) => p.id === id)?.name ?? "AI");
    return (
      <InKit value={true}>
        <div data-testid={testId} ref={stepRef} tabIndex={-1} style={{ outline: "none" }}>
          {configuringState && (
            <ConfiguringOverlay provider={configuringState.provider} providerName={nameOf(configuringState.provider)} steps={getStepsForKind(configuringState.kind)} phase={configuringState.phase}
              detail={configuringState.detail} progressPercent={configuringState.progressPercent} completed={configuringState.completed} taskId={configuringState.taskId} t={t} />
          )}
          {/* Hidden, not taken away, while the box connects: a failure comes back to what was typed. */}
          <div hidden={!!configuringState} className="set-stack">
            {choosing || !selected ? (
              <ul className="k-plate" aria-label={t("settings.providers.radioGroupLabel")}>
                {baseProviders.map((provider) => (
                  <li key={provider.id}>
                    {provider.id === "clawai"
                      ? <ClawboxAiProviderRow radioName="ai-provider" selected={false} onSelect={() => selectProvider("clawai")} statusSlot={rowStatus("clawai")} />
                      : <ProviderRadioRow radioName="ai-provider" value={provider.id} selected={false} onSelect={() => selectProvider(provider.id)} name={provider.name} description={providerDesc[provider.id] ?? provider.description} statusSlot={rowStatus(provider.id)} />}
                  </li>
                ))}
              </ul>
            ) : (
              <div className="k-plate" data-testid={`ai-connect-${selected.id}`}>
                <Row wrap mark={<AIProviderIcon provider={selected.id} size={34} />} label={<h3 className="k-say">{nameOf(selected.id)}</h3>} help={selected.id === "clawai" ? undefined : providerDesc[selected.id] ?? selected.description} value={rowStatus(selected.id) ?? undefined}>
                  {baseProviders.length > 1 && <Button small kind="quiet" onClick={() => setShowMoreProviders(true)}>{t("set.connect.other")}</Button>}
                </Row>
                {selected.id === "clawai" && <ClawboxAiPlanPicker tier={clawaiTier} onTierChange={persistClawaiTier} planKnown={clawaiPlanKnown} />}
                <div className="k-pad set-connect">
                  {effectiveAuthOptions.length > 1 && (
                    <Segments label={t("set.connect.how")} value={currentAuthMode} onPick={pickAuth}
                      options={effectiveAuthOptions.map((opt) => ({ id: opt.mode, label: t(opt.mode === "subscription" ? "set.connect.withAccount" : "set.connect.withKey") }))} />
                  )}
                  {connectInKit()}
                  {said && <div ref={statusRef}><Verdict said={said} /></div>}
                </div>
                {modelInKit()}
              </div>
            )}
          </div>
        </div>
      </InKit>
    );
  }

  // Edition resolves asynchronously (see the /harness/active effect above).
  // Until it lands, render a NEUTRAL skeleton rather than the OpenClaw
  // radiogroup: on a Hermes device the OpenClaw provider list would otherwise
  // paint for the length of the round-trip and then be swapped for the Hermes
  // panel — a visible flash of the wrong product. The skeleton reuses the exact
  // wrapper + card shell BOTH branches render (same width, padding, radius and
  // position), so only the card's inner content changes when the edition
  // arrives — no layout jump. `data-testid` is kept so anything waiting on the
  // step doesn't race the fetch.
  //
  // The row count is taken from `displayedProviders`, which is known
  // SYNCHRONOUSLY here: a hardcoded five rows was one too many for the wizard
  // (4 primary providers) and four too many for Settings → Local AI (a single
  // llamacpp row), so the card visibly collapsed the moment the edition landed.
  // The contextual area below the list reserves the same min-height both
  // branches use for their selected-provider controls.
  if (edition === null || (wizardScope && wizardEngine === undefined)) {
    return (
      <div className="w-full max-w-[520px]" data-testid={testId}>
        <div className="card-surface rounded-[var(--r-3)] p-5 sm:p-8" role="status" aria-busy="true">
          <span className="sr-only">{t("ai.loadingPanel")}</span>
          <div aria-hidden="true" className="animate-pulse">
            <div className="h-8 w-2/3 rounded-[var(--r-1)] bg-[var(--fill-3)] mb-2" />
            <div className="h-4 w-full rounded-[var(--r-1)] bg-[var(--fill-2)] mb-2" />
            <div className="h-4 w-4/5 rounded-[var(--r-1)] bg-[var(--fill-2)] mb-6" />
            <div className="border border-[var(--border-subtle)] rounded-[var(--r-1)] bg-[var(--bg-deep)]/50 overflow-hidden">
              {Array.from({ length: Math.max(1, displayedProviders.length) }, (_, row) => (
                <div key={row} className="flex items-center gap-3 px-4 py-3.5 border-b border-[var(--hair)] last:border-b-0">
                  <span className="w-5 h-5 rounded-full bg-[var(--fill-3)] shrink-0" />
                  <span className="w-8 h-8 rounded-[var(--r-1)] bg-[var(--fill-3)] shrink-0" />
                  <span className="flex-1 min-w-0">
                    <span className="block h-3.5 w-1/3 rounded-[var(--r-1)] bg-[var(--fill-3)] mb-2" />
                    <span className="block h-3 w-2/3 rounded-[var(--r-1)] bg-[var(--fill-2)]" />
                  </span>
                </div>
              ))}
            </div>
            <div className="mt-5 min-h-[240px]">
              <div className="h-12 w-full rounded-[var(--r-1)] bg-[var(--fill-2)]" />
            </div>
          </div>
        </div>
      </div>
    );
  }

  // An external engine is connected (TASK-2376): it is THE choice, selected,
  // on both editions — Continue makes it the chat's model and installs or
  // starts nothing on the box. Another provider stays one tap away.
  if (wizardScope && wizardEngine && !useOtherProvider) {
    return (
      <div className="w-full max-w-[520px]" data-testid={testId}>
        <div className="card-surface rounded-[var(--r-3)] p-5 sm:p-8">
          <h1 className="text-[length:var(--t-6)] leading-[1.15] font-bold font-display mb-2">{resolvedTitle}</h1>
          <p className="text-[length:var(--t-4)] leading-[1.6] text-[var(--text-secondary)] mb-6">{resolvedDescription}</p>
          <div role="radiogroup" aria-label={t("settings.providers.radioGroupLabel")} className="border border-[var(--border-subtle)] rounded-[var(--r-1)] bg-[var(--bg-deep)]/50 overflow-hidden">
            <div
              role="radio"
              aria-checked="true"
              tabIndex={0}
              data-testid="setup-external-engine-choice"
              className="flex items-center gap-3 px-4 py-3.5 bg-[var(--fill-2)]"
            >
              <span aria-hidden="true" className="w-5 h-5 rounded-full border-2 border-[var(--coral-bright)] flex items-center justify-center shrink-0">
                <span className="w-2.5 h-2.5 rounded-full bg-[var(--coral-bright)]" />
              </span>
              <span className="material-symbols-rounded text-[var(--coral-bright)] shrink-0" style={{ fontSize: 24 }} aria-hidden="true">hub</span>
              <span className="flex-1 min-w-0">
                <span className="block text-[length:var(--t-4)] font-semibold text-[var(--text-primary)] truncate">
                  {t("localModels.external.subtitle", { model: wizardEngine.displayName })}
                </span>
                <span className="block text-[length:var(--t-2)] text-[var(--text-secondary)]">{t("localModels.external.wizard.connected")}</span>
              </span>
            </div>
          </div>
          <p className="mt-4 text-[length:var(--t-3)] leading-[1.6] text-[var(--text-secondary)]">{t("localModels.external.wizard.hint")}</p>
          {engineError !== false && (
            <p role="alert" data-testid="setup-external-engine-error" className="mt-3 text-[length:var(--t-3)] text-red-300">
              {t("localModels.external.wizard.failed", { model: wizardEngine.displayName })}
              {engineError && <span className="block mt-1 text-[var(--text-secondary)]">{engineError}</span>}
            </p>
          )}
          <div className="mt-5">
            <button
              type="button"
              data-testid="setup-external-engine-continue"
              onClick={() => void continueWithEngine()}
              disabled={engineBusy}
              className={PRIMARY_ACTION_CLASS}
            >
              {engineBusy && ButtonSpinner}
              {t("localModels.external.wizard.continue", { model: wizardEngine.displayName })}
            </button>
          </div>
          <div className="mt-3 text-center">
            <button
              type="button"
              data-testid="setup-external-engine-use-other"
              onClick={() => setUseOtherProvider(true)}
              disabled={engineBusy}
              className="min-h-[40px] px-3 rounded-[var(--r-1)] text-[length:var(--t-2)] font-semibold text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--fill-2)] bg-transparent border-none cursor-pointer"
            >
              {t("localModels.external.wizard.useOther")}
            </button>
          </div>
        </div>
      </div>
    );
  }

  // Back to the engine, for an owner who looked at the other providers first.
  // Not while a provider's save is out: it would land after Continue and take
  // the chat back from the engine.
  const backToEngine = wizardScope && wizardEngine && !saving && !configuringState ? (
    <button
      type="button"
      data-testid="setup-external-engine-back"
      onClick={() => setUseOtherProvider(false)}
      className="min-h-[40px] px-3 rounded-[var(--r-1)] text-[length:var(--t-2)] font-semibold text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--fill-2)] bg-transparent border-none cursor-pointer"
    >
      {t("localModels.external.wizard.backToEngine", { model: wizardEngine.displayName })}
    </button>
  ) : null;

  // Hermes edition: providers/models are managed by Hermes, not the OpenClaw
  // provider config this step drives — render Hermes' own model/provider/key
  // config instead.
  //
  // EXCEPT when this step is scoped to the local model (Settings → Local AI).
  // llama.cpp and Ollama run on the device and are configured through the
  // local-ai routes, which are the same on both harnesses — so the Hermes panel
  // has nothing to do with them. Handing it the local section replaced a single
  // "Gemma 4" row with the whole cloud provider list (Anthropic, OpenAI,
  // DeepSeek, ClawBox AI…), which is not what "Local AI" means.
  if (edition === "hermes" && configureScope !== "local") {
    return <HermesProviderConfig
      embedded={embedded}
      onChoosing={onChoosing}
      onConfigured={onConfigured}
      onNext={onNext}
      testId={testId}
      // The wizard's heading and intro, so step 4 reads alike on both editions;
      // Settings passes nothing and keeps the panel's own title.
      title={embedded ? undefined : resolvedTitle}
      description={embedded ? undefined : resolvedDescription}
      requestedProviderId={requestedProviderId}
      providerSelectionRequest={providerSelectionRequest}
      openClawAIOfferRequest={openClawAIOfferRequest}
      footer={backToEngine}
    />;
  }

  return (
    <div className="w-full max-w-[520px]" data-testid={testId}>
      <div className="card-surface rounded-[var(--r-3)] p-5 sm:p-8 relative overflow-hidden">
        {configuringState && (
          <ConfiguringOverlay
            provider={configuringState.provider}
            providerName={PROVIDERS.find((p) => p.id === configuringState.provider)?.name ?? "AI"}
            steps={getStepsForKind(configuringState.kind)}
            phase={configuringState.phase}
            detail={configuringState.detail}
            progressPercent={configuringState.progressPercent}
            completed={configuringState.completed}
            taskId={configuringState.taskId}
            t={t}
          />
        )}
        {/* Hide form content when configuring overlay is shown */}
        <div className={configuringState ? "invisible h-0 overflow-hidden" : ""}>
        <h1 className="text-[length:var(--t-6)] leading-[1.15] font-bold font-display mb-2">
          {resolvedTitle}
        </h1>
        <p className="text-[length:var(--t-4)] leading-[1.6] text-[var(--text-secondary)] mb-6">
          {resolvedDescription}
        </p>

        {/* THE HERO — what is answering right now: vendor, model, connection,
            in one line of sight. Absent until the box HAS a default, which is
            the honest state through most of first-run setup, and absent on
            Settings -> Local AI, where the box's cloud default is not the
            question the page is asking. */}
        {defaultRow && configureScope !== "local" && (
          <ProviderDefaultHero
            row={defaultRow}
            model={currentModel ?? ""}
          />
        )}

        <div role="radiogroup" aria-label={t("settings.providers.radioGroupLabel")} className="border border-[var(--border-subtle)] rounded-[var(--r-1)] bg-[var(--bg-deep)]/50 overflow-hidden">
          {displayedProviders.map((provider) => {
            const isSelected = selectedProvider === provider.id;
            const isDefault = statusById.get(provider.id)?.isDefault ?? false;
            // ClawBox AI's row is shared verbatim with the Hermes provider panel
            // (same component, not a lookalike) so the two can never drift.
            if (provider.id === "clawai") {
              return (
                <ClawboxAiProviderRow
                  key={provider.id}
                  radioName="ai-provider"
                  selected={isSelected}
                  onSelect={() => selectProvider(provider.id)}
                  isDefault={isDefault}
                  statusSlot={rowStatus(provider.id)}
                />
              );
            }
            return (
              <ProviderRadioRow
                key={provider.id}
                radioName="ai-provider"
                value={provider.id}
                selected={isSelected}
                onSelect={() => selectProvider(provider.id)}
                isDefault={isDefault}
                name={provider.name}
                description={providerDesc[provider.id] ?? provider.description}
                statusSlot={rowStatus(provider.id)}
                badges={provider.id === "llamacpp" ? (
                  /* Cyan is DONE-and-verified everywhere else in the box;
                     "runs entirely on this device" is the one other fact it is
                     allowed to carry, and it is the fact this row exists to
                     state. */
                  <span className="px-1.5 py-0.5 text-[length:var(--t-1)] font-bold uppercase tracking-[0.06em] rounded-[var(--r-1)] bg-[var(--cyan-wash)] text-[var(--cyan-bright)] leading-none">
                    {t("ai.fullyLocal")}
                  </span>
                ) : null}
              />
            );
          })}
          {shouldShowMoreProviders && (
            <button
              type="button"
              onClick={() => setShowMoreProviders(true)}
              aria-expanded={false}
              // No border-top of its own: the row above it is no longer the
              // list's last child, so that row's bottom hairline is already
              // the divider. Two would draw a 2px seam.
              className="flex w-full min-h-[48px] items-center gap-2 px-4 py-3 text-[length:var(--t-4)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] bg-transparent border-none cursor-pointer hover:bg-[var(--fill-3)] transition-colors duration-[var(--d-2)] ease-[var(--ease-standard)] text-left"
            >
              <span className="material-symbols-rounded shrink-0" aria-hidden="true" style={{ fontSize: 18 }}>expand_more</span>
              {t("ai.showMore")}
            </button>
          )}
        </div>

        {selected?.id === "ollama" && (
          <div className="mt-3 space-y-4">
            <OllamaModelPanel
              ollamaRunning={ollamaRunning}
              ollamaModels={ollamaModels}
              ollamaSaving={ollamaSaving}
              ollamaSearch={ollamaSearch}
              ollamaSearching={ollamaSearching}
              ollamaSearchResults={ollamaSearchResults}
              ollamaPulling={ollamaPulling}
              ollamaPullProgress={ollamaPullProgress}
              selectedOllamaModel={selectedOllamaModel}
              setSelectedOllamaModel={setSelectedOllamaModel}
              saveOllamaConfig={saveOllamaConfig}
              deleteOllamaModel={deleteOllamaModel}
              handleOllamaSearchChange={handleOllamaSearchChange}
              clearSearch={clearSearch}
              pullOllamaModel={pullOllamaModel}
              cancelOllamaPull={cancelOllamaPull}
              maxParamBillions={ollamaMaxParamBillions}
              formatOllamaBytes={formatOllamaBytes}
              radioGroupName="ollama-model"
              buttonSpinner={ButtonSpinner}
            />
          </div>
        )}

        {selected?.id === "llamacpp" && (
          <div className="mt-3 space-y-4">
            <LlamaCppModelPanel
              llamaCppRunning={llamaCppRunning}
              llamaCppInstalled={llamaCppInstalled}
              llamaCppIsActive={localAiIsActive ?? normalizedCurrentProvider === "llamacpp"}
              llamaCppSaving={llamaCppSaving}
              llamaCppProgress={llamaCppProgress}
              selectedLlamaCppModel={selectedLlamaCppModel}
              setSelectedLlamaCppModel={setSelectedLlamaCppModel}
              saveLlamaCppConfig={saveLlamaCppConfig}
              buttonSpinner={ButtonSpinner}
            />
          </div>
        )}

        {selected && selected.id !== "ollama" && selected.id !== "llamacpp" && selected.id !== "clawai" && activeAuth && (
          <div className="mt-3">
            {effectiveAuthOptions.length > 1 && (
              <div className="flex gap-1 mb-4 p-1 bg-[var(--bg-deep)] rounded-[var(--r-1)]">
                {effectiveAuthOptions.map((opt) => (
                  <button
                    type="button"
                    key={opt.mode}
                    onClick={() => pickAuth(opt.mode)}
                    className={`flex-1 min-h-[40px] px-2 rounded-[var(--r-1)] text-[length:var(--t-4)] font-semibold transition-colors duration-[var(--d-2)] ease-[var(--ease-standard)] cursor-pointer border-none ${
                      authMode === opt.mode
                        ? "bg-[var(--fill-3)] text-[var(--text-primary)]"
                        : "bg-transparent text-[var(--text-muted)] hover:text-[var(--text-secondary)]"
                    }`}
                  >
                    {opt.mode === "token" ? t("ai.apiKey") : opt.mode === "subscription" ? t("ai.subscription") : opt.mode === "local" && selected?.id === "clawai" ? t("ai.free") : opt.mode === "local" ? t("ai.local") : opt.label}
                  </button>
                ))}
              </div>
            )}

            {isSubscription ? (
              selected.id === "xai" ? (
                <XaiSignInPanel
                  t={t}
                  startLabel={t("ai.xaiSignInButton")}
                  // No token to hand over — the plugin stored it — so this is
                  // the ordinary subscription save with an empty body, which
                  // the configure route finishes for xAI (see `isXaiSignIn`).
                  onSignedIn={() => void saveOAuthToken({})}
                />
              ) : useDeviceAuth ? renderDeviceAuth() : renderRedirectOAuth()
            ) : (
              /* Standard API Key Flow */
              <div>
                {activeAuth.tokenUrl && (
                  <a
                    href={activeAuth.tokenUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1.5 mb-3 text-[length:var(--t-2)] font-semibold text-[var(--coral-bright)] hover:text-orange-300 transition-colors duration-[var(--d-2)] ease-[var(--ease-standard)]"
                  >
                    {activeAuth.tokenUrlLabel === "Get API Key" ? t("ai.getApiKey") : t("ai.getToken")}
                    <span className="material-symbols-rounded" aria-hidden="true" style={{ fontSize: 14 }}>open_in_new</span>
                  </a>
                )}

                <label
                  htmlFor="ai-api-key"
                  className="block text-[length:var(--t-2)] font-semibold text-[var(--text-secondary)] mb-2"
                >
                  {selected.name} API Key
                </label>
                <div className="relative">
                  <input
                    id="ai-api-key"
                    type={showKey ? "text" : "password"}
                    value={apiKey}
                    onChange={(e) => setApiKey(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") saveModel();
                    }}
                    placeholder={activeAuth.placeholder}
                    spellCheck={false}
                    autoComplete="off"
                    className="w-full min-h-[48px] px-4 py-3 pr-12 bg-[var(--fill-2)] border border-[var(--hair-2)] rounded-[var(--r-2)] text-[length:var(--t-4)] text-[var(--text-primary)] outline-none focus:border-[var(--coral-bright)] transition-colors duration-[var(--d-2)] ease-[var(--ease-standard)] placeholder:text-[var(--text-muted)]"
                  />
                  <button
                    type="button"
                    onClick={() => setShowKey((v) => !v)}
                    aria-label={showKey ? t("login.hideKey") : t("login.showKey")}
                    className="absolute right-1 top-1/2 -translate-y-1/2 flex items-center justify-center w-10 h-10 rounded-[var(--r-1)] text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--fill-3)] bg-transparent border-none cursor-pointer transition-colors duration-[var(--d-2)] ease-[var(--ease-standard)]"
                  >
                    <span className="material-symbols-rounded" aria-hidden="true" style={{ fontSize: 18 }}>{showKey ? "visibility_off" : "visibility"}</span>
                  </button>
                </div>
                <p className="mt-2 text-[length:var(--t-2)] leading-[1.5] text-[var(--text-muted)]">{activeAuth.hint}</p>
                {/* Both xAI modes live at one credential slot, so a key saved
                    here takes the place of a Grok sign-in — said before the
                    owner saves, not after. */}
                {selected.id === "xai" && (
                  <p className="mt-1 text-[length:var(--t-2)] leading-[1.5] text-[var(--text-muted)]">{t("ai.xaiReplacesSignIn")}</p>
                )}
              </div>
            )}
            {renderProviderModelPicker()}
          </div>
        )}

        {/* Stays an inset well rather than the coral accent panel the rest of
            this system gives a first-party surface: the plan card inside it
            is shared with the Hermes panel and already paints itself in
            coral-wash on a coral edge, so a coral ground here would erase
            it. Radius joins the ladder (12 → 8); the surface does not move
            until the shared card can move with it. */}
        {selected?.id === "clawai" && (
          <div className="mt-3 rounded-[var(--r-1)] border border-[var(--border-subtle)] bg-[var(--bg-deep)]/70 p-4">
            <ClawboxAiPlanPicker
              tier={clawaiTier}
              onTierChange={persistClawaiTier}
              planKnown={clawaiPlanKnown}
            />

            {/* Subscription / API Key tabs — same shape as the OpenAI
                provider, so users get one mental model for "device-flow
                vs paste a key". */}
            {effectiveAuthOptions.length > 1 && (
              <div className="mt-4 flex gap-1 p-1 bg-[var(--bg-deep)] rounded-[var(--r-1)]">
                {effectiveAuthOptions.map((opt) => (
                  <button
                    type="button"
                    key={opt.mode}
                    onClick={() => pickAuth(opt.mode)}
                    className={`flex-1 min-h-[40px] px-2 rounded-[var(--r-1)] text-[length:var(--t-4)] font-semibold transition-colors duration-[var(--d-2)] ease-[var(--ease-standard)] cursor-pointer border-none ${
                      authMode === opt.mode
                        ? "bg-[var(--fill-3)] text-[var(--text-primary)]"
                        : "bg-transparent text-[var(--text-muted)] hover:text-[var(--text-secondary)]"
                    }`}
                  >
                    {opt.mode === "subscription" ? t("ai.subscription") : t("ai.apiKey")}
                  </button>
                ))}
              </div>
            )}

            {/* Subscription tab — RFC 8628-style device-authorisation flow.
                Render either the kick-off button (no code yet) or the
                code + Open authorization page + polling indicator. */}
            {currentAuthMode === "subscription" && (
              <ClawboxAiDeviceLogin
                deviceCode={clawaiLogin.deviceCode}
                verificationUrl={clawaiLogin.verificationUrl}
                polling={clawaiLogin.polling}
                busy={saving}
                onStart={() => { void startClawaiLogin(); }}
              />
            )}

            {/* API Key tab — direct token paste, same UX as other providers.
                Power-user fallback: under auto-tier the device-code flow
                works for everyone, but pasting a manually-generated token
                stays available for users who already have one. */}
            {currentAuthMode === "token" && (
              <div className="mt-4">
                <label htmlFor="clawai-portal-token" className="block text-[length:var(--t-2)] font-semibold text-[var(--text-secondary)] mb-2">
                  Portal token
                </label>
                <div className="relative">
                  <input
                    id="clawai-portal-token"
                    type={showKey ? "text" : "password"}
                    value={apiKey}
                    onChange={(e) => {
                      setApiKey(e.target.value);
                      if (status?.type === "error") setStatus(null);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        saveModel();
                      }
                    }}
                    placeholder={t("ai.pastePortalToken")}
                    spellCheck={false}
                    autoComplete="off"
                    className="w-full min-h-[48px] px-4 py-3 pr-12 text-[length:var(--t-4)] bg-[var(--fill-2)] border border-[var(--hair-2)] rounded-[var(--r-2)] text-[var(--text-primary)] outline-none transition-colors duration-[var(--d-2)] ease-[var(--ease-standard)] focus:border-[var(--coral-bright)] placeholder:text-[var(--text-muted)]"
                  />
                  <button
                    type="button"
                    onClick={() => setShowKey((v) => !v)}
                    aria-label={showKey ? t("login.hideToken") : t("login.showToken")}
                    className="absolute right-1 top-1/2 -translate-y-1/2 flex items-center justify-center w-10 h-10 rounded-[var(--r-1)] text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--fill-3)] bg-transparent border-none cursor-pointer transition-colors duration-[var(--d-2)] ease-[var(--ease-standard)]"
                  >
                    <span className="material-symbols-rounded" aria-hidden="true" style={{ fontSize: 18 }}>
                      {showKey ? "visibility_off" : "visibility"}
                    </span>
                  </button>
                </div>
                <p className="mt-2 text-[length:var(--t-2)] leading-[1.5] text-[var(--text-muted)]">
                  {t("ai.issueTokenPrefix")} <a href={PORTAL_LOGIN_URL} target="_blank" rel="noopener noreferrer" className="text-[var(--coral-bright)] underline">{t("ai.clawboxPortal")}</a> {t("ai.issueTokenSuffix")}
                </p>
              </div>
            )}
          </div>
        )}

        {status && (
          <div ref={statusRef}>
            <StatusMessage type={status.type} message={status.message === FREE_PLAN_NOT_ACTIVATED_TEXT ? inApp ? t(ACCOUNT_NOT_ACTIVE_KEY) : <>{t(FREE_PLAN_NOT_ACTIVATED_KEY)} <a href={PORTAL_DASHBOARD_URL} target="_blank" rel="noopener noreferrer" className="underline">{PORTAL_DASHBOARD_URL}</a></> : status.message} />
          </div>
        )}

        <div className="flex items-center gap-3 mt-5">
          {selected?.id === "clawai" ? (
            currentAuthMode === "token" ? (
              <button
                type="button"
                onClick={saveModel}
                disabled={saving || !apiKey.trim()}
                className={PRIMARY_ACTION_CLASS}
              >
                {saving && ButtonSpinner}
                {saving ? t("ai.configuring") : selectedConnectLabel}
              </button>
            ) : (
              /* Subscription tab drives its own button via the device-auth
                 panel above; no extra Connect button here. */
              null
            )
          ) : selected?.id === "ollama" ? (
            null /* Ollama has its own buttons above */
          ) : selected?.id === "llamacpp" ? (
            null /* llama.cpp has its own button above */
          ) : isSubscription ? (
            useDeviceAuth || selected?.id === "xai" ? (
              /* Device auth has no manual submit button — it auto-completes via polling */
              null
            ) : (
              oauthStarted && (
                <button
                  type="button"
                  onClick={exchangeCode}
                  disabled={exchanging || !authCode.trim()}
                  className={PRIMARY_ACTION_CLASS}
                >
                  {exchanging && ButtonSpinner}
                  {exchanging ? t("connecting") : selectedConnectLabel}
                </button>
              )
            )
          ) : (
            <button
              type="button"
              onClick={saveModel}
              disabled={saving || !selectedProvider}
              className={PRIMARY_ACTION_CLASS}
            >
              {saving && ButtonSpinner}
              {saving ? t("connecting") : selectedConnectLabel}
            </button>
          )}
        </div>
        {backToEngine && (
          // With an engine connected the local choice IS the engine: the
          // llama.cpp skip below would install and start the very runtime the
          // engine replaces (and its configure is refused while it is selected).
          <div className="mt-3 text-center">{backToEngine}</div>
        )}
        {!embedded && !(wizardScope && wizardEngine) && (
          <div className="mt-3 text-center">
            <button
              type="button"
              onClick={handleSkipAction}
              // In the wizard this button now installs, starts and registers the
              // local model, which takes tens of seconds — so it stays down for
              // its own work as well as the Connect button's. The progress and
              // any failure are reported by the same overlay and status line
              // every other configure on this step uses.
              disabled={saving || llamaCppSaving !== false}
              className="min-h-[40px] px-3 rounded-[var(--r-1)] text-[length:var(--t-2)] font-semibold text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--fill-2)] bg-transparent border-none cursor-pointer transition-colors duration-[var(--d-2)] ease-[var(--ease-standard)] disabled:cursor-not-allowed"
            >
              {llamaCppSaving !== false && ButtonSpinner}
              {configureScope === "local" ? t("skip") : t("ai.skipUseLocalOnly")}
            </button>
          </div>
        )}
        </div>
      </div>
    </div>
  );
}
