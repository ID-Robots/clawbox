"use client";

import { type ReactNode, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import ClawboxAiProviderRow from "./ClawboxAiProviderRow";
import ProviderRadioRow from "./ProviderRadioRow";
import ClawboxAiPlanPicker from "./ClawboxAiPlanPicker";
import ClawboxAiDeviceLogin from "./ClawboxAiDeviceLogin";
import { ConfiguringOverlay, CONFIGURING_STEP_DELAYS, HERMES_CONFIGURING_STEP_KEYS } from "./ConfiguringOverlay";
import ProviderConnectionLabel from "./ProviderConnectionLabel";
import AIProviderIcon from "./AIProviderIcon";
import { Button, ButtonLink, Buttons, Field, InKit, Note, Row, SecretField, Select, Status as Says, Steps, Tabs, Verdict, tabPanel } from "./kit";
import { useClawaiDeviceLogin } from "@/hooks/useClawaiDeviceLogin";
import { useProviderStatus } from "@/hooks/useProviderStatus";
import { useProviderAuthTasks } from "@/hooks/useProviderAuthTasks";
import { waitForBackgroundTaskEnd } from "@/lib/background-task-client";
import { settingsJobFetch } from "@/lib/settings-job-client";
import { useLlamaCppModels } from "@/hooks/useLlamaCppModels";
import { copyToClipboard } from "@/lib/clipboard";
import { useT } from "@/lib/i18n";
import { notifyHermesModelState, useHermesModelOptions } from "@/hooks/useHermesModelOptions";
import { notifyProvidersChanged } from "@/lib/ui-events";
import { openInKiosk } from "@/lib/kiosk-tabs-client";
import { ACCOUNT_NOT_ACTIVE_KEY, FREE_PLAN_NOT_ACTIVATED_KEY, FREE_PLAN_NOT_ACTIVATED_TEXT, PORTAL_DASHBOARD_URL } from "@/lib/max-subscription";
import { useInClawBoxApp } from "@/lib/use-in-clawbox-app";
import {
  HERMES_PANEL_PROVIDERS,
  CLAWAI_PROVIDER,
  hermesProviderLabel,
} from "@/lib/hermes-providers";
import {
  CLAWAI_TIER_INFO,
  CLAWAI_TIER_STORAGE_KEY,
  UNPAIRED_DEFAULT_UI_TIER,
  resolveUiTier,
  uiTierToDeviceTier,
  type ClawaiTier,
} from "@/lib/clawbox-ai-tiers";

// The AI Providers section — Hermes edition. ONE section that answers all three
// provider questions: what is running, what else is connected, and how to
// change either.
//
// IT USED TO BE TWO. A "Connections" chip strip sat above this panel listing
// every provider's state with a star on the default, and this panel listed the
// same providers again as radio rows with none of that state on them. Two lists
// of the same eight vendors, a hand's breadth apart, disagreeing about what
// they were for — and the strip's star meant "make default" while the panel's
// radio meant "configure", which is two different verbs on one noun. The owner
// picked the merge: a HERO card naming the current default (vendor, model,
// connection) over the radio list everyone already knows, each row now honest
// about its own connection. The strip is gone; its data hook is what feeds this.
//
// The radio therefore carries BOTH verbs, resolved by the row's own state:
//   • a CONNECTED provider     → becomes the default (POST /providers/default)
//   • a not-yet-connected one  → opens its sign-in/key flow first, as before
// which is the honest reading of "pick this one" in each case.
//
// Everything below the list is unchanged, and still drives Hermes' OWN native
// switching:
//   • model + provider  → POST /setup-api/hermes/models  (hermes config set)
//   • provider API key  → POST /setup-api/hermes/provider-key (hermes auth add)
//   • ClawBox AI        → POST /setup-api/hermes/clawai (custom provider through Hermes)
// Only ClawBox AI's device-login is ClawBox-specific; everything else is Hermes-native.
//
// The model list is SCOPED to the selected provider (REQ 1). Scoping is done by
// the server — /setup-api/hermes/models?provider=X returns that provider's own
// live ids and blanks `current` when the saved model belongs to someone else —
// so this component never has to know that e.g. OpenRouter spells a model
// "anthropic/claude-opus-4.8" while direct Anthropic spells it "claude-opus-4-8".

interface ClawaiState {
  hasToken: boolean;
  tier: "flash" | "pro";
  tierStored: "flash" | "pro" | null;
  active: boolean;
  model: string;
}

type Status = { kind: "ok" | "err"; msg: string } | null;

// One in-flight provider sign-in, driven entirely from this panel through the
// same-origin /setup-api/hermes/oauth/* routes. The Hermes dashboard's own
// OAuth page sits behind the :8090 auth proxy, which remote access
// (clawbox-tunnel on :80, Cloudflare quick tunnel) does not forward — sending
// the browser there gave tunnel users a blank tab and no credentials.
type OauthSignin =
  | { stage: "starting"; providerId: string }
  | { stage: "pkce"; providerId: string; sessionId: string; authUrl: string; error?: string }
  | {
      stage: "device";
      providerId: string;
      sessionId: string;
      userCode: string;
      verificationUrl: string;
      pollMs: number;
      /** Epoch ms; the poll loop's hard deadline, from the session's expires_in. */
      expiresAt: number;
    }
  | { stage: "failed"; providerId: string; message: string };

/** One row of /setup-api/hermes/oauth. `flow: "external"` means the Hermes
 *  dashboard will not run the login; `cliAvailable` says whether ClawBox can
 *  drive the provider's own CLI login instead, and `cliFlow` how that reads. */
interface OauthEntry {
  loggedIn: boolean;
  flow: string;
  docsUrl?: string;
  cliCommand?: string;
  cliAvailable?: boolean;
  cliFlow?: string;
}

/** Only ever open or render a dashboard-supplied URL if it is plain http(s) —
 *  anything else (javascript:, data:, a bare token) must not reach window.open
 *  or an href. */
function isHttpUrl(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    const u = new URL(value);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

interface Props {
  embedded?: boolean;
  onNext?: () => void;
  testId?: string;
  /**
   * The wizard's own heading and intro ("Connect AI Provider" / "Select your
   * AI provider…"), so step 4 reads the same on both editions. Settings leaves
   * them unset and keeps this panel's own title.
   */
  title?: string;
  description?: string;
  /**
   * Select this provider's row, so a deep-link into Settings lands on the panel
   * that configures it rather than merely on the section.
   */
  requestedProviderId?: string | null;
  /**
   * Bumped by the caller on every request. A counter rather than watching the
   * id, so asking for the SAME provider again re-selects it after the customer
   * has moved to another row in the meantime.
   */
  providerSelectionRequest?: number;
  /** Bumped when a ClawBox AI sign-in was asked for (the chat's button): start it, whatever the row says. */
  openClawAIOfferRequest?: number;
  /**
   * Drawn under the panel's card: the setup wizard's way back to an external
   * engine that was already connected (AIModelsStep, TASK-2376). It replaces
   * the local-only Skip — the engine is the local choice, and Skip would turn
   * the on-device model on — and waits while a save or a connect is out, which
   * would otherwise land after the engine was chosen.
   */
  footer?: ReactNode;
  /** Settings only: this AI answers from now on. A sign-in alone does not say it: a model is still to be saved. */
  onConfigured?: (said: { type: "success" | "info"; message: string }) => void;
  /** Settings only: an AI is chosen (its own page is up) or not (the list is). */
  onChoosing?: (chosen: boolean) => void;
}

// The OpenClaw AI-models step advances the wizard after a successful configure
// (AIModelsStep's handleConfiguringDone), long enough for the "connected" state
// to register and short enough not to feel stalled. This panel is the SAME step
// on a Hermes device, so it advances the same way — and holds for one second so
// the cyan "Connected" affirmation (see the wizard overlay below) draws and is
// read as a deliberate beat rather than a jarring jump to the next step.
const AUTO_ADVANCE_DELAY_MS = 1000;
/** The overlay stays up at least this long even when the connect is instant —
 *  two rows light up (0 s and 2 s) before the DONE beat. */
const WIZARD_MIN_CONFIGURING_MS = 2500;
/** How long the "Connected!" beat shows before the wizard advances. */
const CONFIGURING_DONE_DWELL_MS = 900;
/** A connect that has not landed by then gives the form back. */
const CONFIGURING_WATCHDOG_MS = 120_000;
const LOCAL_AI_PROVIDER = "llamacpp";
const LAST_CONFIGURING_PHASE = HERMES_CONFIGURING_STEP_KEYS.length - 1;

// The provider registry is shared with the server routes (/setup-api/hermes/*
// imports it), so it cannot call `t` — but a row's `description` is copy, not
// data, and this panel is the only place it is rendered. Re-key it here, by
// slug: a slug may carry a hyphen ("openai-codex") and a catalogue key segment
// may not. A provider with no entry keeps the registry's own English rather
// than rendering a raw key.
const PROVIDER_DESCRIPTION_KEYS: Record<string, string> = {
  openrouter: "hermesProvider.row.desc.openrouter",
  anthropic: "hermesProvider.row.desc.anthropic",
  "openai-codex": "hermesProvider.row.desc.openaiCodex",
  gemini: "hermesProvider.row.desc.gemini",
  zai: "hermesProvider.row.desc.zai",
  "kimi-coding": "hermesProvider.row.desc.kimiCoding",
  copilot: "hermesProvider.row.desc.copilot",
  nous: "hermesProvider.row.desc.nous",
};

export default function HermesProviderConfig({
  embedded,
  onNext,
  testId,
  title,
  description,
  requestedProviderId,
  providerSelectionRequest = 0,
  openClawAIOfferRequest = 0,
  footer,
  onConfigured,
  onChoosing,
}: Props) {
  const { t } = useT();
  const inApp = useInClawBoxApp();
  const uid = useId();
  // Wizard only: the list opens on the one recommended card, the rest a tap
  // away — the same shape as the OpenClaw step. Settings always shows every
  // row (this panel is the connection strip there).
  const [showMoreProviders, setShowMoreProviders] = useState(false);
  // Progress overlay, the same one the OpenClaw step shows: every connect
  // (device-code handoff, OAuth sign-in, API key, Save) runs behind it, holds
  // it for at least WIZARD_MIN_CONFIGURING_MS so the rows are seen to light
  // up, then shows the DONE beat. The wizard then advances; Settings drops the
  // overlay and re-reads the strip. Before this the ClawBox AI handoff
  // surfaced as one muted line and every other connect jumped straight to a
  // tick — nothing read as "connecting".
  const [configuring, setConfiguring] = useState<{
    provider: string;
    startedAt: number;
    phase: number;
    completed: boolean;
    /** The device login's sign-in task (see ConfiguringOverlay's `taskId`); Settings' own saves are `followingTask`. */
    taskId?: string;
  } | null>(null);
  const configuringSteps = useMemo(() => HERMES_CONFIGURING_STEP_KEYS.map((key) => t(key)), [t]);

  // Seeded from the DEVICE's configured provider by the mount effect below;
  // "openrouter" is only the pre-resolution placeholder. Under REQ 1's scoping
  // an unseeded panel is actively misleading — it would present OpenRouter's
  // scoped list, with OpenRouter's recommended default preselected, for a
  // device running something else, one Save click away from switching it.
  // In the wizard the recommended card is the one that opens selected, exactly
  // like the OpenClaw step; the device seed below still wins once it answers.
  const [selectedProvider, setSelectedProvider] = useState<string>(embedded ? "openrouter" : CLAWAI_PROVIDER);
  // Set as soon as the user touches a radio. The async device reads below must
  // never yank the selection out from under a click that already happened.
  const userPickedProviderRef = useRef(false);
  // Set when we send the user off to the dashboard's OAuth page, so the focus
  // listener knows this tab-return is worth re-checking credentials for.
  const oauthTabOpenedRef = useRef(false);
  // The user's explicit pick, if any. `model` (below) is derived from this
  // plus the live scope, so a pick can never outlive the provider it belongs to.
  const [picked, setPicked] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveStatus, setSaveStatus] = useState<Status>(null);

  // ── Auto-advance ───────────────────────────────────────────────────────────
  //
  // Set ONLY once a configure round-trip has actually succeeded — a provider
  // sign-in that happens out of band (the dashboard's own OAuth page, opened in
  // another tab by openHermesOAuth) deliberately does NOT set it: returning from
  // that tab has not configured anything yet, the user still has to save. So a
  // half-finished sign-in can never carry the wizard forward.
  const [configured, setConfigured] = useState(false);
  const advancedRef = useRef(false);
  // `onNext` is an inline arrow from the wizard, so its identity changes on
  // every parent render. Held in a ref so a re-render cannot restart the timer.
  const onNextRef = useRef(onNext);
  useEffect(() => { onNextRef.current = onNext; }, [onNext]);

  /** Put the overlay up for `provider` (no-op if already up). */
  const beginConfiguring = useCallback((provider: string, taskId?: string) => {
    setConfiguring((current) => current ?? { provider, startedAt: Date.now(), phase: 0, completed: false, ...(taskId ? { taskId } : {}) });
  }, []);
  // True only while a "use only local AI" activation is still wanted: a
  // cancel (Start over / watchdog) clears it so a late result cannot advance
  // or report into a screen the owner already took back.
  const localActivationRef = useRef(false);
  const abortConfiguring = useCallback(() => {
    localActivationRef.current = false;
    setConfiguring(null);
  }, []);
  /** The connect landed: mark it, and make sure the overlay is up to carry the
   *  DONE beat — then the wizard advances, Settings returns to the panel. */
  const answersRef = useRef<string | null>(null);
  const onConfiguredRef = useRef(onConfigured);
  useEffect(() => { onConfiguredRef.current = onConfigured; }, [onConfigured]);
  const finishWizardStep = useCallback((provider: string, answers = false) => {
    answersRef.current = answers ? provider : null;
    setConfigured(true);
    beginConfiguring(provider);
  }, [beginConfiguring]);

  // Once the connect landed, let the overlay run out its minimum, then tick
  // the last row. Re-armed on every phase tick, but the deadline is absolute.
  useEffect(() => {
    if (!configured || !configuring || configuring.completed) return;
    const wait = Math.max(0, WIZARD_MIN_CONFIGURING_MS - (Date.now() - configuring.startedAt));
    const timer = setTimeout(() => {
      setConfiguring((current) => (current ? { ...current, phase: LAST_CONFIGURING_PHASE, completed: true } : current));
    }, wait);
    return () => clearTimeout(timer);
  }, [configured, configuring]);

  useEffect(() => {
    // After the DONE beat: the wizard advances (only it passes an onNext);
    // Settings has nowhere to go, so it drops the overlay, arms itself for the
    // next connect and asks the strip to re-read — the row a sign-in just
    // connected still read "Not connected" until the next poll.
    if (!configured) return;
    if (configuring && !configuring.completed) return;
    const timer = setTimeout(() => {
      if (embedded) {
        setConfiguring(null);
        setConfigured(false);
        notifyProvidersChanged();
        const now = answersRef.current;
        if (now) onConfiguredRef.current?.({ type: "success", message: t("set.connect.done", { name: now === CLAWAI_PROVIDER ? "ClawBox AI" : HERMES_PANEL_PROVIDERS.find((p) => p.id === now)?.name ?? now }) });
        return;
      }
      if (advancedRef.current) return;
      advancedRef.current = true;
      onNextRef.current?.();
    }, configuring?.completed ? CONFIGURING_DONE_DWELL_MS : AUTO_ADVANCE_DELAY_MS);
    return () => clearTimeout(timer);
  }, [configured, embedded, configuring, t]);

  // Tell every already-open view — the chat popup's provider picker, and this
  // panel's own scoped model list — that the device's providers/model/tier
  // changed, so they re-read instead of naming the previous provider (and
  // blocking legal turns) until the whole page is reloaded. Mirrors the
  // OpenClaw side's "clawbox:chat-model-state-changed".
  //
  // Emit it from EVERY path that leaves the device configured differently, not
  // just the Save button: a provider connected through the ClawBox AI device
  // login or through Hermes' own OAuth is exactly the case where the user
  // expects to switch straight to it in chat.
  const notifyChatHeader = useCallback(() => {
    // Both names. The Hermes-specific one because listeners predating the
    // shared signal still key on it, and the edition-neutral one so a listener
    // written since — the connection strip, the capability probe — does not
    // have to know which harness it happens to be mounted on.
    notifyHermesModelState();
    notifyProvidersChanged();
  }, []);

  // ── Inline provider OAuth ──────────────────────────────────────────────────
  //
  // Held in a ref as well so unmount cleanup can abandon the dashboard-side
  // session without the cleanup effect re-running on every state change.
  // Mirrored SYNCHRONOUSLY with every write, not from a passive effect: the
  // "Start over" click reads it inside the event handler, and an effect that
  // has not flushed yet (a loaded CI runner, a slow tablet) let the handler
  // see the previous stage and skip the cancel the dashboard was owed.
  const signinRef = useRef<OauthSignin | null>(null);
  const [signinState, setSigninState] = useState<OauthSignin | null>(null);
  const signin = signinState;
  const setSignin = useCallback((next: OauthSignin | null) => {
    signinRef.current = next;
    setSigninState(next);
  }, []);
  const [oauthCode, setOauthCode] = useState("");
  const [oauthBusy, setOauthBusy] = useState(false);
  const [codeCopied, setCodeCopied] = useState(false);
  // Bumped by every reset/unmount so a /start response that lands AFTER the
  // user moved on (switched rows, hit Start over, left the panel) knows it was
  // abandoned and hands its session straight back to the dashboard instead of
  // resurrecting a flow nobody is looking at.
  const signinGenRef = useRef(0);

  const cancelOauthSession = useCallback((sessionId: string) => {
    // Best-effort; keepalive lets the request outlive an unmounting page.
    void fetch("/setup-api/hermes/oauth/cancel", {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId }),
      keepalive: true,
    }).catch(() => {});
  }, []);

  const resetSignin = useCallback(() => {
    const s = signinRef.current;
    signinGenRef.current += 1;
    if (s && (s.stage === "pkce" || s.stage === "device")) cancelOauthSession(s.sessionId);
    setSignin(null);
    setOauthCode("");
    setCodeCopied(false);
  }, [cancelOauthSession]);

  useEffect(() => () => {
    // Panel going away mid-flow: don't leave a half-open session on the
    // dashboard until its expiry.
    const s = signinRef.current;
    signinGenRef.current += 1;
    if (s && (s.stage === "pkce" || s.stage === "device")) cancelOauthSession(s.sessionId);
  }, [cancelOauthSession]);

  const pickProvider = useCallback((id: string) => {
    userPickedProviderRef.current = true;
    setSelectedProvider(id);
    setPicked("");
    setSaveStatus(null);
    // A half-finished sign-in belongs to the row being left.
    resetSignin();
  }, [resetSignin]);

  // ── Connection state, for the hero and every row ───────────────────────────
  //
  // The same hook the removed connection strip used, unchanged: one call to
  // /setup-api/providers/status for every provider at once, re-read on the
  // shared providers-changed signal. Owning it here is what lets one section do
  // what two used to.
  const {
    summary,
    error: statusError,
    settingDefault,
    defaultError,
    defaultWarning,
    setDefault,
  } = useProviderStatus();

  const statusById = useMemo(
    () => new Map((summary?.providers ?? []).map((row) => [row.id, row])),
    [summary],
  );

  const [chosen, setChosen] = useState(false);
  /**
   * Pick a row.
   *
   * A connected provider is one the box could switch to right now, so choosing
   * it MEANS "make this the default" and is written through immediately — the
   * hero repaints from the server's answer a moment later, never from an
   * assumption that the write landed. Anything else can only be chosen in the
   * aspirational sense: it selects the row and lets the sign-in / API-key
   * controls below do their work first, exactly as this picker always did.
   *
   * Selecting the provider that is ALREADY the default writes nothing — there
   * is nothing to change, and a POST would still cost the box a config write.
   */
  const choose = useCallback((id: string) => {
    pickProvider(id);
    // A pick folds the list back to the chosen row, as the OpenClaw step does.
    setShowMoreProviders(false);
    setChosen(true);
    const row = statusById.get(id);
    if (row?.state === "connected" && !row.isDefault) void setDefault(id);
  }, [pickProvider, statusById, setDefault]);

  // Settings: first the list, then the page of the one that was chosen, which takes the focus.
  const stepRef = useRef<HTMLDivElement>(null);
  const wasChosen = useRef(false);
  useEffect(() => {
    if (!embedded) return;
    onChoosing?.(chosen);
    if (wasChosen.current !== chosen) stepRef.current?.focus();
    wasChosen.current = chosen;
  }, [embedded, chosen, onChoosing]);

  const isClawaiSelected = selectedProvider === CLAWAI_PROVIDER;
  // Collapsed = only the selected row is on screen, behind it "Show more
  // providers…". Never in Settings, where every row's state must stay visible.
  const listCollapsed = !showMoreProviders;

  // ClawBox AI — a managed provider that still runs THROUGH Hermes.
  const [clawai, setClawai] = useState<ClawaiState | null>(null);
  // The unpaired default until the mount read below answers; `resolveUiTier`
  // then keeps a stored choice and moves a paired box to its real plan.
  const [uiTier, setUiTier] = useState<ClawaiTier>(UNPAIRED_DEFAULT_UI_TIER);
  // The UI tier the device is currently RUNNING (null until we know). Compared
  // against `uiTier` to decide whether "Switch to …" is actionable — comparing
  // device tiers instead collapsed Free and Pro onto the same value, so a Free
  // user could never press "Switch to Pro" and a Pro user could never go back.
  const [appliedUiTier, setAppliedUiTier] = useState<ClawaiTier | null>(null);
  const [applyingClawai, setApplyingClawai] = useState(false);
  const [clawaiStatus, setClawaiStatus] = useState<Status>(null);
  const [loginBusy, setLoginBusy] = useState(false);

  // Hermes native provider-OAuth status (anthropic PKCE, openai-codex device-code, …).
  const [oauth, setOauth] = useState<Record<string, OauthEntry>>({});
  // "Sign in | API key" on a provider that offers both; the tab is per pick.
  const [authTab, setAuthTab] = useState<"signin" | "key">("signin");

  // ClawBox AI has no model dropdown: its model is derived from the tier and
  // must stay a BARE id (a vendor-prefixed slug gets HTTP 400 "Model not
  // allowed" from the proxy), so it is never fed through the catalogue.
  const { scope, loading, refresh: refreshModels } = useHermesModelOptions(
    isClawaiSelected ? null : selectedProvider,
  );

  // The effective model is DERIVED, not synced by an effect: a pick the newly
  // selected provider doesn't serve is dropped on the spot, so the dropdown can
  // never sit on a foreign vendor's id for even one frame. This is the fix for
  // "select Anthropic, dropdown still shows deepseek/deepseek-v4-flash".
  const model = useMemo(() => {
    if (!scope) return "";
    if (picked && scope.models.some((m) => m.id === picked)) return picked;
    return scope.current || scope.defaultModel;
  }, [scope, picked]);
  const modelInScope = Boolean(model) && Boolean(scope?.models.some((m) => m.id === model));

  const fetchClawai = useCallback(async (): Promise<ClawaiState | null> => {
    try {
      const res = await fetch("/setup-api/hermes/clawai", { cache: "no-store" });
      if (!res.ok) return null;
      return (await res.json()) as ClawaiState;
    } catch {
      return null;
    }
  }, []);

  const reloadClawai = useCallback(async () => {
    const data = await fetchClawai();
    if (data) {
      setClawai(data);
      setAppliedUiTier(data.active ? resolveUiTier(data.hasToken, data.tierStored) : null);
    }
  }, [fetchClawai]);

  /**
   * The pairing the DEVICE is configured for, from the unscoped GET.
   *
   * The model half is what the hero names. It cannot come from `scope`, which
   * is deliberately scoped to the SELECTED row — the moment a customer clicks
   * another vendor to look at it, `scope.current` stops describing what the box
   * is running, which is the one thing the hero must never get wrong.
   */
  const fetchDevicePairing = useCallback(async (): Promise<{ provider: string; model: string; credentialed: boolean } | null> => {
    try {
      const res = await fetch("/setup-api/hermes/models", { cache: "no-store" });
      if (!res.ok) return null;
      const data = (await res.json()) as {
        provider?: unknown;
        current?: unknown;
        providers?: { id?: unknown; credentialPresent?: unknown; authenticated?: unknown }[];
      };
      const provider = typeof data.provider === "string" ? data.provider : "";
      const row = Array.isArray(data.providers) ? data.providers.find((p) => p?.id === provider) : undefined;
      return {
        provider,
        model: typeof data.current === "string" ? data.current : "",
        // Whether the harness holds a credential for that provider. Hermes'
        // built-in default is OpenRouter, so on a box nobody has configured
        // the pairing still names it — with nothing behind it.
        credentialed: row?.credentialPresent === true || row?.authenticated === true,
      };
    } catch {
      // Null, never a blank pairing. Callers keep the last good answer instead
      // of blanking the hero'''s model line on a transient failure — the same
      // rule the status hook already follows, for the same reason.
      return null;
    }
  }, []);

  useEffect(() => {
    let alive = true;
    void (async () => {
      const [data, pairing] = await Promise.all([fetchClawai(), fetchDevicePairing()]);
      if (!alive) return;
      if (data) {
        setClawai(data);
        setUiTier(resolveUiTier(data.hasToken, data.tierStored));
        setAppliedUiTier(data.active ? resolveUiTier(data.hasToken, data.tierStored) : null);
      }
      // Both reads are async, so a user can already have clicked a row by now —
      // silently bouncing them back would discard their pick and the scoped
      // fetch it started.
      if (userPickedProviderRef.current) return;
      if (data?.active) {
        setSelectedProvider(CLAWAI_PROVIDER);
      } else if (
        pairing?.provider
        && HERMES_PANEL_PROVIDERS.some((p) => p.id === pairing.provider)
        // Settings shows what the harness is set to, credential or not. The
        // wizard opens on ClawBox AI unless the pairing is one the owner has
        // actually connected — the harness's factory default is not a choice.
        && (embedded || pairing.credentialed)
      ) {
        setSelectedProvider(pairing.provider);
      }
    })();
    return () => { alive = false; };
  }, [fetchClawai, fetchDevicePairing, embedded]);



  // A chip in the connection strip was clicked. Treated exactly like a click on
  // this panel's own radio row — including setting `userPickedProviderRef`, so
  // the mount seed above (which may still be in flight) cannot bounce the
  // selection back to the device's current provider a beat later.
  //
  // Keyed on the request counter alone: re-running when the id changes as well
  // would re-apply a stale request after the customer had moved on.
  useEffect(() => {
    if (!providerSelectionRequest) return;
    const requested = requestedProviderId?.trim();
    if (!requested) return;
    const known = requested === CLAWAI_PROVIDER
      || HERMES_PANEL_PROVIDERS.some((p) => p.id === requested);
    // A provider this panel has no row for cannot be selected in it. Silently
    // ignored rather than written into state, which would leave the radio group
    // with nothing checked and the scoped model list asking for a provider the
    // customer cannot see.
    if (!known) return;
    userPickedProviderRef.current = true;
    setSelectedProvider(requested);
    setChosen(true);
    // The remembered model belongs to whichever provider was selected before.
    setPicked("");
    setAuthTab("signin");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [providerSelectionRequest]);

  const loadOauth = useCallback(async (): Promise<void> => {
    try {
      const res = await fetch("/setup-api/hermes/oauth", { cache: "no-store" });
      if (!res.ok) return;
      const d = (await res.json()) as {
        providers?: ({ id: string } & OauthEntry)[];
      };
      const map: Record<string, OauthEntry> = {};
      for (const p of d.providers ?? [])
        map[p.id] = { loggedIn: p.loggedIn, flow: p.flow, docsUrl: p.docsUrl, cliCommand: p.cliCommand, cliAvailable: p.cliAvailable, cliFlow: p.cliFlow };
      setOauth(map);
    } catch {
      /* OAuth affordances just won't show; non-fatal */
    }
  }, []);

  useEffect(() => {
    void loadOauth();
  }, [loadOauth]);

  // Sign-in happens OUT OF BAND: the user completes PKCE/device-code in the
  // Hermes dashboard, in another tab, on another port. Nothing tells this page
  // (or the server's model cache) that credentials appeared, so a provider the
  // user just connected kept showing as unauthenticated with no models until
  // the cache aged out — it looked like the sign-in hadn't worked.
  // Re-check when the user comes back to this tab, and force a server-side
  // refresh so Hermes re-enumerates that provider's live model list.
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onFocus = () => {
      if (!oauthTabOpenedRef.current) return;
      oauthTabOpenedRef.current = false;
      void loadOauth();
      refreshModels();
      // The credential that just appeared can flip a provider from
      // `authenticated: false` to true, which is what decides whether the chat
      // offers it at all — so the chat has to re-read too, not just this panel.
      notifyChatHeader();
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [loadOauth, refreshModels, notifyChatHeader]);

  // In the WIZARD, a connected provider is all the step needs: pin it as the
  // device's pairing with its OWN recommended default model (omit `model` → the
  // server writes that provider's recommended id) so chat works out of the box,
  // then let the auto-advance effect carry the wizard forward. Best-effort: the
  // provider is already connected, so the step is DONE whether or not this
  // pairing write lands — a slow catalogue must never strand the owner on a step
  // they have finished. Settings never calls this: there the owner picks a
  // default deliberately and there is nowhere to advance to.
  const commitWizardDefault = useCallback(async (providerId: string) => {
    beginConfiguring(providerId);
    try {
      const res = await fetch("/setup-api/hermes/models", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider: providerId }),
      });
      if (res.ok) notifyChatHeader();
    } catch {
      // Non-fatal — see above. Chat falls back to the provider's own default.
    }
    finishWizardStep(providerId);
  }, [notifyChatHeader, finishWizardStep]);

  // A finished sign-in is a credential appearing server-side — the panel, the
  // model cache and the chat header all have to re-read, same as the old
  // return-from-dashboard-tab case. Flip the local flag first so Connected
  // shows immediately instead of after the status round-trip.
  const onOauthConnected = useCallback((providerId: string) => {
    setSignin(null);
    setOauthCode("");
    setCodeCopied(false);
    setOauth((m) => ({ ...m, [providerId]: { ...(m[providerId] ?? { flow: "" }), loggedIn: true } }));
    void loadOauth();
    refreshModels();
    notifyChatHeader();
    // First-boot: connecting a provider completes the step. Auto-set its
    // recommended default and advance — no model-picking or Save click required.
    if (embedded) finishWizardStep(providerId);
    else void commitWizardDefault(providerId);
  }, [loadOauth, refreshModels, notifyChatHeader, embedded, commitWizardDefault, finishWizardStep]);

  async function startOauth(providerId: string) {
    resetSignin();
    const gen = signinGenRef.current;
    setSignin({ stage: "starting", providerId });
    try {
      const res = await fetch("/setup-api/hermes/oauth/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ providerId }),
      });
      const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok) {
        // The box's own failure codes get the panel's words; the scrubbed
        // reason, when there is one, rides along as detail.
        const reason = typeof data.error === "string" && data.error ? data.error : "";
        const headline = data.code === "cli_missing"
          ? t("hermesProvider.oauth.cliMissingDesc", { provider: hermesProviderLabel(providerId) })
          : data.code === "cli_login_failed"
            ? t("hermesProvider.oauth.startFailed")
            : "";
        throw new Error(headline ? (reason ? `${headline} ${reason}` : headline) : reason || `HTTP ${res.status}`);
      }
      const sessionId = typeof data.session_id === "string" ? data.session_id : "";
      if (data.status === "approved") {
        // A tool that was already signed in: nothing to open, nothing to paste.
        onOauthConnected(providerId);
        return;
      }
      if (gen !== signinGenRef.current) {
        // Abandoned mid-start: give the session back instead of leaking it.
        if (sessionId) cancelOauthSession(sessionId);
        return;
      }
      if (data.flow === "pkce" && sessionId && isHttpUrl(data.auth_url)) {
        // The provider's consent page ends by SHOWING a code the user copies
        // back here (Anthropic's redirect_uri is its own console) — nothing
        // ever redirects back to this origin, which is why the flow survives
        // any tunnel.
        openInKiosk(data.auth_url);
        setSignin({ stage: "pkce", providerId, sessionId, authUrl: data.auth_url });
      } else if (data.flow === "device_code" && sessionId) {
        const interval =
          typeof data.poll_interval === "number" && data.poll_interval > 0 ? data.poll_interval : 5;
        const expiresIn =
          typeof data.expires_in === "number" && data.expires_in > 0 ? data.expires_in : 900;
        setSignin({
          stage: "device",
          providerId,
          sessionId,
          userCode: typeof data.user_code === "string" ? data.user_code : "",
          verificationUrl: isHttpUrl(data.verification_url) ? data.verification_url : "",
          pollMs: Math.max(3, interval) * 1000,
          expiresAt: Date.now() + expiresIn * 1000,
        });
      } else {
        throw new Error(t("hermesProvider.oauth.unexpectedResponse"));
      }
    } catch (e) {
      if (gen !== signinGenRef.current) return;
      setSignin({
        stage: "failed",
        providerId,
        message: e instanceof Error ? e.message : t("hermesProvider.oauth.startFailed"),
      });
    }
  }

  async function submitOauthCode() {
    const s = signin;
    if (!s || s.stage !== "pkce") return;
    const code = oauthCode.trim();
    if (!code) return;
    setOauthBusy(true);
    try {
      const res = await fetch("/setup-api/hermes/oauth/submit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ providerId: s.providerId, sessionId: s.sessionId, code }),
      });
      const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok || data.ok === false) {
        const msg =
          typeof data.message === "string" && data.message
            ? data.message
            : data.code === "code_rejected"
              ? t("hermesProvider.oauth.codeRejected")
              : typeof data.error === "string" && data.error
                ? data.error
                : `HTTP ${res.status}`;
        throw new Error(msg);
      }
      onOauthConnected(s.providerId);
    } catch (e) {
      // Stay on the paste step: a mistyped code must not force a new session.
      setSignin({ ...s, error: e instanceof Error ? e.message : t("hermesProvider.oauth.codeRejected") });
    } finally {
      setOauthBusy(false);
    }
  }

  // Device-code sessions resolve out of band (the user approves on the
  // provider's site), so poll until a terminal status. Recursive timeout, not
  // an interval: a slow relay must never stack requests.
  useEffect(() => {
    if (!signin || signin.stage !== "device") return;
    const { providerId, sessionId, pollMs, expiresAt } = signin;
    let alive = true;
    let timer: ReturnType<typeof setTimeout>;
    const tick = async () => {
      let terminal = false;
      // Hard deadline from the session's own expires_in: even if every poll
      // errors (relay down, dashboard restarting), the loop cannot outlive the
      // session it is polling for.
      if (Date.now() >= expiresAt) {
        setSignin({
          stage: "failed",
          providerId,
          message: t("hermesProvider.oauth.expired"),
        });
        return;
      }
      try {
        const res = await fetch(
          `/setup-api/hermes/oauth/poll?providerId=${encodeURIComponent(providerId)}&sessionId=${encodeURIComponent(sessionId)}`,
          { cache: "no-store" },
        );
        const data = (await res.json().catch(() => ({}))) as {
          status?: unknown;
          error_message?: unknown;
          error?: unknown;
        };
        if (!alive) return;
        const status = typeof data.status === "string" ? data.status : "";
        // A 4xx is the relay's verdict on THIS session — not found, expired, or
        // minted for another provider — and it answers with `error`, never
        // `status`. Reading `status` alone made those bodies indistinguishable
        // from "keep polling", so a session that was already dead sat behind
        // "Waiting for approval..." until the deadline above. 5xx stays
        // transient (the dashboard may be mid-restart) and the deadline still
        // bounds that case.
        if (!res.ok && res.status < 500) {
          terminal = true;
          setSignin({
            stage: "failed",
            providerId,
            message:
              typeof data.error === "string" && data.error
                ? data.error
                : "Sign-in failed. Try again.",
          });
        } else if (status === "approved") {
          terminal = true;
          onOauthConnected(providerId);
        } else if (status === "error" || status === "expired") {
          terminal = true;
          setSignin({
            stage: "failed",
            providerId,
            message:
              typeof data.error_message === "string" && data.error_message
                ? data.error_message
                : status === "expired"
                  ? t("hermesProvider.oauth.expired")
                  : t("hermesProvider.oauth.failed"),
          });
        }
      } catch {
        // Transient relay error: keep polling until the session itself expires.
      }
      if (alive && !terminal) timer = setTimeout(tick, pollMs);
    };
    timer = setTimeout(tick, pollMs);
    return () => { alive = false; clearTimeout(timer); };
  }, [signin, onOauthConnected, t]);

  function copyUserCode(code: string) {
    // copyToClipboard, not navigator.clipboard directly: the device is served
    // over plain http on the LAN, where the async clipboard API doesn't exist.
    void copyToClipboard(code).then((ok) => setCodeCopied(ok));
  }

  const changeUiTier = useCallback((tier: ClawaiTier) => {
    setUiTier(tier);
    setClawaiStatus(null);
    if (typeof window === "undefined") return;
    try {
      window.localStorage?.setItem(CLAWAI_TIER_STORAGE_KEY, tier);
    } catch {
      // Storage may be unavailable (private mode, quota); the in-memory value
      // still drives the connect/apply flow.
    }
  }, []);

  // ── The box's work, not the window's (TASK-2148) ─────────────────────────
  //
  // In Settings a save is a background task of the box
  // (src/lib/provider-auth-tasks.ts): posted with `background: true`, answered
  // 202 at once, and followed here to its ending — which the desktop's corner
  // card shows too, and which a Settings closed half-way does not lose.
  /** Stops the following once this panel is gone; the box's task goes on. */
  const lifeRef = useRef<AbortController | null>(null);
  useEffect(() => {
    const life = new AbortController();
    lifeRef.current = life;
    return () => life.abort();
  }, []);
  /** The sign-in task this panel follows (or followed), so it is never taken up twice. */
  const followedTaskRef = useRef<string | null>(null);
  /**
   * The box's task the overlay stands for right now. Its ending is the box's:
   * the watchdog that gives a wedged in-request save its form back does not
   * apply, and there is no "Start over" to offer over work that cannot stop.
   */
  const [followingTask, setFollowingTask] = useState<string | null>(null);
  const postAsTask = useCallback(async (url: string, body: Record<string, unknown>): Promise<{ ok: boolean; status: number; data: Record<string, unknown> }> => {
    // A task the box has not named yet: the overlay holds its first row (and,
    // being falsy, this keeps the watchdog and "Start over" as they were).
    setFollowingTask("");
    try {
      const res = await settingsJobFetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: lifeRef.current?.signal,
      }, {
        onStarted: (taskId) => {
          followedTaskRef.current = taskId;
          setFollowingTask(taskId);
        },
      });
      const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      return { ok: res.ok && data.success !== false, status: res.status, data };
    } catch {
      return { ok: false, status: 500, data: { error: t("hermesProvider.save.failed") } };
    } finally {
      setFollowingTask(null);
    }
  }, [t]);

  const login = useClawaiDeviceLogin({
    scope: "primary",
    getTier: () => uiTier,
    onStart: () => setClawaiStatus(null),
    onBusyChange: setLoginBusy,
    onConfiguring: (taskId) => {
      // The device login follows its own task to the end (its poll).
      if (taskId) followedTaskRef.current = taskId;
      setClawaiStatus({ kind: "ok", msg: t("hermesProvider.clawai.finishingSetup") });
      beginConfiguring(CLAWAI_PROVIDER, taskId);
    },
    onComplete: () => {
      // Only reached on the poll's terminal `complete` status, i.e. after the
      // device finished configuring — never mid-handshake.
      void reloadClawai();
      setSelectedProvider(CLAWAI_PROVIDER);
      // The device-code handoff configures the provider server-side, so this is
      // a successful configure like any other — the chat picker has to hear it.
      notifyChatHeader();
      setClawaiStatus({ kind: "ok", msg: t("hermesProvider.clawai.nowActive") });
      finishWizardStep(CLAWAI_PROVIDER, true);
    },
    onError: (msg) => {
      abortConfiguring();
      setClawaiStatus({ kind: "err", msg });
    },
  });

  const startClawaiLogin = login.start;
  const handledOfferRef = useRef(0);
  useEffect(() => {
    if (!openClawAIOfferRequest || openClawAIOfferRequest === handledOfferRef.current) return;
    handledOfferRef.current = openClawAIOfferRequest;
    userPickedProviderRef.current = true;
    setSelectedProvider(CLAWAI_PROVIDER);
    setChosen(true);
    void startClawaiLogin();
  }, [openClawAIOfferRequest, startClawaiLogin]);

  // A sign-in the box is running that this panel is not following — saved
  // before Settings was closed, in another tab or on another device — is
  // taken up on opening: the same overlay, the same ending, and no second
  // connect offered over it.
  const { running: providerChange } = useProviderAuthTasks(embedded === true);
  useEffect(() => {
    if (providerChange?.action !== "sign-in" || configuring) return;
    if (followedTaskRef.current === providerChange.id) return;
    const { id, provider } = providerChange;
    followedTaskRef.current = id;
    // The box's task is external state this panel follows, like the device
    // login's poll.
    beginConfiguring(provider);
    setFollowingTask(id);
    void waitForBackgroundTaskEnd(id, { signal: lifeRef.current?.signal }).then((ended) => {
      if (!ended || lifeRef.current?.signal.aborted) return;
      setFollowingTask(null);
      if (ended.state === "succeeded") {
        refreshModels();
        void reloadClawai();
        notifyChatHeader();
        finishWizardStep(provider);
        return;
      }
      abortConfiguring();
      setSaveStatus({ kind: "err", msg: ended.error ?? t("hermesProvider.save.failed") });
    });
  }, [abortConfiguring, beginConfiguring, configuring, finishWizardStep, notifyChatHeader, providerChange, refreshModels, reloadClawai, t]);

  // The overlay hides every control, so it must never be the whole screen for
  // good: a configure that wedges (a `hermes config set` that hangs — the
  // failure the config cache was written around) used to leave the form
  // usable behind one muted line. A watchdog drops the overlay with an honest
  // message, and the owner can cancel earlier by hand.
  const cancelConfiguring = useCallback(() => {
    abortConfiguring();
    login.stop();
    login.reset();
    setClawaiStatus({ kind: "err", msg: t("hermesProvider.oauth.expired") });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [abortConfiguring, t]);
  useEffect(() => {
    if (!configuring || configured || followingTask) return;
    const timer = setTimeout(cancelConfiguring, CONFIGURING_WATCHDOG_MS);
    return () => clearTimeout(timer);
  }, [configuring, configured, cancelConfiguring, followingTask]);

  // Advance the overlay rows on the same schedule as the OpenClaw step. The
  // last row is only ticked by the poll's terminal `complete`, never by time.
  const configuringRunning = configuring !== null && !configuring.completed;
  useEffect(() => {
    if (!configuringRunning) return;
    const timers = CONFIGURING_STEP_DELAYS.slice(1, -1).map((delay, index) =>
      setTimeout(() => {
        setConfiguring((current) =>
          current && !current.completed ? { ...current, phase: Math.max(current.phase, index + 1) } : current,
        );
      }, delay),
    );
    return () => timers.forEach(clearTimeout);
  }, [configuringRunning]);
  // "Skip — I'll use only local AI" is a choice of provider, not a decline: it
  // used to only advance, leaving Hermes with no inference provider at all.
  // Configure local AI through the same request the OpenClaw step and
  // Settings → Local AI → "Make primary" send, and advance only once it landed
  // (finishWizardStep → overlay DONE beat → onNext); a failure drops the
  // overlay and keeps the owner here with the reason.
  const [localStatus, setLocalStatus] = useState<Status>(null);
  const localAiCallbacks = useMemo(() => ({
    onSaveSuccess: () => {
      if (!localActivationRef.current) return;
      notifyChatHeader();
      finishWizardStep(LOCAL_AI_PROVIDER);
    },
    onSaveError: (message: string) => {
      if (!localActivationRef.current) return;
      abortConfiguring();
      setLocalStatus({ kind: "err", msg: message });
    },
    onClearStatus: () => setLocalStatus(null),
  }), [abortConfiguring, finishWizardStep, notifyChatHeader]);
  const { llamaCppSaving, activateLocalOnly } = useLlamaCppModels(localAiCallbacks);
  const handleSkipLocalOnly = useCallback(async () => {
    setLocalStatus(null);
    beginConfiguring(LOCAL_AI_PROVIDER);
    localActivationRef.current = true;
    await activateLocalOnly();
  }, [activateLocalOnly, beginConfiguring]);

  const configuringProviderName = configuring
    ? (configuring.provider === CLAWAI_PROVIDER
      ? "ClawBox AI"
      : configuring.provider === LOCAL_AI_PROVIDER
      ? "Local AI"
      : HERMES_PANEL_PROVIDERS.find((p) => p.id === configuring.provider)?.name ?? configuring.provider)
    : "";

  // ADVANCED FALLBACK ONLY: the Hermes dashboard's /env page via its auth-gated
  // proxy on :8090. LAN-only — tunnels don't forward that port, which is
  // exactly why the inline flow above exists; nothing depends on this link.
  // The flag is what the focus listener above keys on: we only re-check (and
  // pay for a live provider re-enumeration) when the user actually went off to
  // sign in, not on every incidental tab switch.
  function openHermesOAuth() {
    if (typeof window === "undefined") return;
    const url = `${window.location.protocol}//${window.location.hostname}:8090/env`;
    oauthTabOpenedRef.current = true;
    openInKiosk(url);
  }

  const selectedDef = useMemo(
    () => HERMES_PANEL_PROVIDERS.find((p) => p.id === selectedProvider),
    [selectedProvider],
  );
  /** A key has been typed for a provider that accepts one — on its own a valid
   *  reason to submit, even with no model selectable yet. */
  const hasPendingKey = Boolean(selectedDef?.keyProvider) && apiKey.trim().length > 0;

  // Compared in UI-tier space (Free/Pro/Max), not device-tier space.
  const clawaiDirty = !clawai?.active || appliedUiTier === null || uiTier !== appliedUiTier;

  /**
   * Apply a token the user pasted from the portal instead of running the
   * device-code handoff. OpenClaw has offered this for ClawBox AI all along (its
   * "API key" auth tab); the Hermes panel only had the code flow, so a device
   * that couldn't complete the handoff had no way in. The route stores the
   * token and configures the provider in one call — errors propagate so the
   * field can show them inline.
   */
  async function applyClawaiToken(token: string): Promise<void> {
    beginConfiguring(CLAWAI_PROVIDER);
    try {
      await applyClawaiTokenInner(token);
    } catch (err) {
      abortConfiguring();
      throw err;
    }
  }

  async function applyClawaiTokenInner(token: string): Promise<void> {
    const body = { token, tier: uiTierToDeviceTier(uiTier) };
    if (embedded) {
      const saved = await postAsTask("/setup-api/hermes/clawai", body);
      if (!saved.ok) throw new Error(typeof saved.data.error === "string" && saved.data.error ? saved.data.error : `HTTP ${saved.status}`);
    } else {
      const res = await fetch("/setup-api/hermes/clawai", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
    }
    await reloadClawai();
    setSelectedProvider(CLAWAI_PROVIDER);
    notifyChatHeader();
    setClawaiStatus({ kind: "ok", msg: t("hermesProvider.clawai.nowActive") });
    finishWizardStep(CLAWAI_PROVIDER, true);
  }

  async function applyClawai() {
    setApplyingClawai(true);
    setClawaiStatus(null);
    beginConfiguring(CLAWAI_PROVIDER);
    try {
      // Send the UI tier the button is LABELLED with. The route accepts the
      // three-tier vocabulary and does the device mapping itself; sending the
      // device tier here made "Switch to Free" post the Pro plan's model.
      let data: { model?: string; error?: unknown };
      if (embedded) {
        const saved = await postAsTask("/setup-api/hermes/clawai", { tier: uiTier });
        if (!saved.ok) throw new Error(typeof saved.data.error === "string" && saved.data.error ? saved.data.error : `HTTP ${saved.status}`);
        data = saved.data as { model?: string };
      } else {
        const res = await fetch("/setup-api/hermes/clawai", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ tier: uiTier }),
        });
        data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(typeof data?.error === "string" && data.error ? data.error : `HTTP ${res.status}`);
      }
      const applied = uiTierToDeviceTier(uiTier);
      setClawai((c) => (c ? { ...c, active: true, tier: applied, tierStored: applied, model: typeof data.model === "string" ? data.model : c.model } : c));
      setAppliedUiTier(uiTier);
      setClawaiStatus({ kind: "ok", msg: t("hermesProvider.clawai.nowActive") });
      notifyChatHeader();
      finishWizardStep(CLAWAI_PROVIDER, true);
    } catch (e) {
      abortConfiguring();
      setClawaiStatus({ kind: "err", msg: e instanceof Error ? e.message : t("hermesProvider.clawai.switchFailed") });
    } finally {
      setApplyingClawai(false);
    }
  }

  function saveErrorMessage(data: { error?: unknown }, statusCode: number, keySaved: boolean): string {
    const name = selectedDef?.name ?? selectedProvider;
    if (data?.error === "provider_unauthenticated") {
      // The key DID land (its own POST returned 200); Hermes just hasn't
      // published a model list for the provider yet. Saying "no credentials"
      // here would be flatly wrong and send the user back to re-paste it.
      return keySaved
        ? t("hermesProvider.save.keySavedNoCatalog", { provider: name })
        : t("hermesProvider.save.noCredentials", { provider: name });
    }
    if (data?.error === "catalog_unavailable") {
      return t("hermesProvider.save.catalogUnavailable", { provider: name });
    }
    return typeof data?.error === "string" && data.error ? data.error : `HTTP ${statusCode}`;
  }

  async function saveModelProvider() {
    setSaving(true);
    beginConfiguring(selectedProvider);
    setSaveStatus(null);
    try {
      const key = apiKey.trim();
      const savingKey = Boolean(selectedDef?.keyProvider) && Boolean(key);

      // CREDENTIAL FIRST. `hermes auth add` is what flips a provider's
      // `authenticated` flag and unlocks its model list, so it has to land
      // before the pairing write. The old order POSTed the pairing first, which
      // meant (a) for an unauthenticated provider the pairing 409'd and the key
      // the user had just pasted was thrown away, and (b) when it did succeed
      // but the key write then failed, the device was already switched to a
      // provider it could not authenticate against, with no rollback.
      if (embedded) {
        // One task of the box: the key, then the pick (TASK-2148).
        const saved = await postAsTask("/setup-api/hermes/models", {
          provider: selectedProvider,
          ...(modelInScope ? { model } : {}),
          ...(savingKey ? { apiKey: key } : {}),
        });
        if (!saved.ok) throw new Error(saveErrorMessage(saved.data, saved.status, saved.data.keySaved === true));
        if (savingKey) {
          setApiKey("");
          refreshModels();
        }
      } else {
        if (savingKey) {
          const kr = await fetch("/setup-api/hermes/provider-key", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ provider: selectedProvider, apiKey: key }),
          });
          const kd = await kr.json().catch(() => ({}));
          if (!kr.ok) throw new Error(typeof kd?.error === "string" && kd.error ? kd.error : `Key: HTTP ${kr.status}`);
          setApiKey("");
          // Pull the now-unlocked live list (the server dropped its cache too).
          refreshModels();
        }

        // Omit the model when we hold no in-scope id — typically right after a
        // first key save, while the list was still empty. The server then writes
        // that provider's OWN recommended default; it can never write a foreign
        // vendor's id, so leaving the choice to it is strictly safer than sending
        // whatever the (empty) dropdown had.
        const res = await fetch("/setup-api/hermes/models", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ provider: selectedProvider, ...(modelInScope ? { model } : {}) }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(saveErrorMessage(data, res.status, savingKey));
      }

      // Selecting a non-clawai provider means ClawBox AI is no longer active.
      setClawai((c) => (c ? { ...c, active: false } : c));
      setAppliedUiTier(null);
      if (!modelInScope) refreshModels();
      setSaveStatus({
        kind: "ok",
        msg: savingKey ? t("hermesProvider.save.keySavedOk") : t("hermesProvider.save.ok"),
      });
      notifyChatHeader();
      finishWizardStep(selectedProvider, true);
    } catch (e) {
      abortConfiguring();
      setSaveStatus({ kind: "err", msg: e instanceof Error ? e.message : t("hermesProvider.save.failed") });
    } finally {
      setSaving(false);
    }
  }

  const selectCls =
    "w-full rounded-lg bg-[var(--bg-deep)] border border-[var(--border-subtle)] px-3 py-2.5 text-sm text-[var(--text-primary)] focus:outline-none focus:border-[var(--coral-bright)]";
  const labelCls = "block text-xs font-semibold uppercase tracking-wide text-[var(--text-secondary)] mb-1.5";
  /** A row's connection state, pulsing while its "make default" call is out. */
  const rowStatus = (id: string) => {
    const row = statusById.get(id);
    if (!row) return null;
    return (
      <ProviderConnectionLabel
        state={row.state}
        className={`shrink-0 ${settingDefault === id ? "animate-pulse" : ""}`}
      />
    );
  };

  function statusLine(s: Status) {
    if (!s) return null;
    // Save/connect results were previously silent to a screen reader.
    return (
      <p
        role={s.kind === "err" ? "alert" : "status"}
        aria-live="polite"
        className={`text-xs mt-1.5 ${s.kind === "ok" ? "text-emerald-400" : "text-red-400"}`}
      >
        {s.msg === FREE_PLAN_NOT_ACTIVATED_TEXT ? inApp ? t(ACCOUNT_NOT_ACTIVE_KEY) : <>{t(FREE_PLAN_NOT_ACTIVATED_KEY)} <a href={PORTAL_DASHBOARD_URL} target="_blank" rel="noopener noreferrer" className="underline">{PORTAL_DASHBOARD_URL}</a></> : s.msg}
      </p>
    );
  }



  // The sign-in card's shape for the selected provider. An "external" flow
  // (Hermes' dashboard will not run it) is still a sign-in when ClawBox can
  // drive the provider's CLI login; only then does the button show.
  const oauthEntry = selectedDef?.oauthId ? oauth[selectedDef.oauthId] : undefined;
  const oauthExternal = oauthEntry?.flow === "external";
  const oauthCanSignIn = Boolean(selectedDef?.oauthId) && (!oauthExternal || oauthEntry?.cliAvailable === true);
  const showAuthTabs = Boolean(selectedDef?.keyProvider) && oauthCanSignIn && !oauthEntry?.loggedIn;
  const apiKeyField = selectedDef?.keyProvider ? (
    <div>
      <label className={labelCls} htmlFor={`${uid}-key`}>
        {t("hermesProvider.key.label", { provider: selectedDef.name })}
      </label>
      <input
        id={`${uid}-key`}
        type="password"
        className={selectCls}
        placeholder={t("hermesProvider.key.placeholder")}
        value={apiKey}
        autoComplete="off"
        onChange={(e) => setApiKey(e.target.value)}
      />
    </div>
  ) : null;

  /** Settings: the sign-in with the provider's own account, one step on screen at a time. */
  const signInKit = (oauthId: string, first: boolean) => {
    const st = oauth[oauthId];
    const name = selectedDef?.name ?? selectedProvider;
    const external = st?.flow === "external";
    const cliDriven = external && st?.cliAvailable === true;
    const flow = signin && signin.providerId === oauthId ? signin : null;
    const again = <Button kind="quiet" onClick={resetSignin}>{t("hermesProvider.oauth.startOver")}</Button>;
    if (st?.loggedIn) return <Says tone="good">{t("hermesProvider.oauth.connectedDesc")}</Says>;
    if (flow?.stage === "starting") return <Says tone="busy" live>{t("hermesProvider.oauth.starting", { provider: name })}</Says>;
    if (flow?.stage === "pkce") {
      return (
        <>
          <p>{t("hermesProvider.oauth.pkceInstructions", { provider: name })}</p>
          <Field id={`${uid}-oauth-code`} label={t("hermesProvider.oauth.codeLabel", { provider: name })} value={oauthCode} autoComplete="off" error={flow.error} onChange={(e) => setOauthCode(e.target.value)} />
          <Buttons>
            <Button kind="main" busy={oauthBusy} disabled={!oauthCode.trim()} onClick={() => { void submitOauthCode(); }}>{t(oauthBusy ? "hermesProvider.oauth.submitting" : "hermesProvider.oauth.submitCode")}</Button>
            <ButtonLink kind="quiet" icon="open_in_new" href={flow.authUrl}>{t("hermesProvider.oauth.reopenSignInPage")}</ButtonLink>
            {again}
          </Buttons>
        </>
      );
    }
    if (flow?.stage === "device") {
      return (
        <>
          <p>{t("hermesProvider.oauth.deviceInstructions", { provider: name })}</p>
          <div className="set-code">
            <span className="k-mono" data-testid="hermes-oauth-user-code">{flow.userCode}</span>
            <Button small kind="quiet" icon={codeCopied ? "check" : "content_copy"} onClick={() => copyUserCode(flow.userCode)}>{t(codeCopied ? "hermesProvider.oauth.copied" : "hermesProvider.oauth.copyCode")}</Button>
          </div>
          <Buttons>{flow.verificationUrl && <ButtonLink kind="main" icon="open_in_new" href={flow.verificationUrl}>{t("hermesProvider.oauth.openVerificationPage")}</ButtonLink>}{again}</Buttons>
          <Says tone="busy" live>{t("hermesProvider.oauth.waitingApproval")}</Says>
        </>
      );
    }
    return (
      <>
        {flow?.stage === "failed" && <Note tone="bad">{flow.message}</Note>}
        <p>{external ? t(cliDriven ? "hermesProvider.oauth.attendedDesc" : "hermesProvider.oauth.cliMissingDesc", { provider: name }) : t("hermesProvider.oauth.availableDesc")}</p>
        {oauthCanSignIn && !flow && (
          <div data-testid="hermes-oauth-steps">
            <Steps>
              <li>{t("hermesProvider.oauth.stepPress", { provider: name })}</li>
              <li>{t("hermesProvider.oauth.stepApprove", { provider: name })}</li>
              <li>{(external ? st?.cliFlow : st?.flow) === "device_code" ? t("hermesProvider.oauth.stepEnterCode") : t("hermesProvider.oauth.stepPasteCode", { provider: name })}</li>
            </Steps>
          </div>
        )}
        <Buttons>
          {oauthCanSignIn && <Button kind={first ? "main" : "key"} onClick={() => { void startOauth(oauthId); }}>{t(flow ? "hermesProvider.oauth.tryAgain" : "hermesProvider.oauth.signIn")}</Button>}
          {external && !cliDriven && st?.docsUrl && <ButtonLink kind="quiet" icon="open_in_new" href={st.docsUrl}>{t("hermesProvider.oauth.learnMore")}</ButtonLink>}
          {!external && <Button kind="quiet" onClick={openHermesOAuth}>{t("hermesProvider.oauth.dashboardLink")}</Button>}
        </Buttons>
      </>
    );
  };

  // A refused token is still a token, so the row's own state says when a new
  // sign-in is needed; any other state, "not known" included, leaves the account
  // as it is. A sign-in under way keeps its code up whatever the row says meanwhile.
  const clawaiSignedIn = !!clawai?.hasToken && !login.polling && statusById.get(CLAWAI_PROVIDER)?.state !== "needs-reauth";

  /** Settings: which of this provider's models answers. Only once it has a sign-in: without one there is nothing to pick from. */
  const modelKit = () => (
    <>
      {scope?.authenticated !== false && (
        <Row stack label={<label htmlFor={`${uid}-model`}>{t("hermesProvider.model.label")}</label>}>
          <Select id={`${uid}-model`} value={model} disabled={loading || !scope?.models.length} aria-busy={loading} onChange={(e) => setPicked(e.target.value)}>
            {loading && <option value="">{t("hermesProvider.model.loading")}</option>}
            {!loading && !scope?.models.length && <option value="">{t("hermesProvider.model.noModels")}</option>}
            {(scope?.models ?? []).map((m) => <option key={m.id} value={m.id}>{m.id}{m.description ? ` — ${m.description}` : ""}</option>)}
          </Select>
        </Row>
      )}
      {(scope?.warning || scope?.savedElsewhere || (scope?.stale && !loading)) && (
        <div className="k-pad">
          {scope.savedElsewhere && (
            <p className="k-small">
              {t("hermesProvider.model.savedElsewherePrefix")} <b>{hermesProviderLabel(scope.savedElsewhere.provider)}</b>
              {scope.savedElsewhere.model ? <> · <span className="k-mono">{scope.savedElsewhere.model}</span></> : null}
              {t("hermesProvider.model.savedElsewhereSuffix", { provider: selectedDef?.name ?? selectedProvider })}
            </p>
          )}
          {scope.warning && <p className="k-small">{scope.warning}</p>}
          {/* `degraded` first: a box that HAD a live list and lost it, which the other two do not say. */}
          {scope.stale && !loading && <p className="k-small">{t(scope.degraded ? "settings.providers.degraded" : scope.source === "cold-start" ? "hermesProvider.model.staleColdStart" : "hermesProvider.model.staleCached")}</p>}
        </div>
      )}
    </>
  );

  if (embedded) {
    const said = (s: Status) => s && <Verdict said={{ type: s.kind === "ok" ? "success" : "error", message: s.msg === FREE_PLAN_NOT_ACTIVATED_TEXT ? inApp ? t(ACCOUNT_NOT_ACTIVE_KEY) : <>{t(FREE_PLAN_NOT_ACTIVATED_KEY)} <a className="k-link" href={PORTAL_DASHBOARD_URL} target="_blank" rel="noopener noreferrer">{PORTAL_DASHBOARD_URL}</a></> : s.msg }} />;
    const oauthId = selectedDef?.oauthId;
    const byKey = Boolean(selectedDef?.keyProvider) && (!showAuthTabs || authTab === "key");
    const signsIn = Boolean(oauthId) && !(showAuthTabs && authTab === "key");
    // Nothing to save while the way in is a sign-in that has not happened: then the sign-in is the one orange button.
    const canSave = byKey || oauthEntry?.loggedIn || modelInScope;
    return (
      <InKit value={true}>
        <div data-testid={testId} ref={stepRef} tabIndex={-1} style={{ outline: "none" }}>
          {configuring && (
            <ConfiguringOverlay provider={configuring.provider} providerName={configuringProviderName} steps={configuringSteps} phase={configuring.phase} detail={null} progressPercent={null} completed={configuring.completed}
              onCancel={configuring.completed || followingTask ? undefined : cancelConfiguring} cancelLabel={t("hermesProvider.oauth.startOver")} taskId={followingTask ?? configuring.taskId} t={t} />
          )}
          <div hidden={!!configuring} className="set-stack">
            {summary?.degraded && <Note tone="warn" live={false}>{t("settings.providers.degraded")}</Note>}
            {statusError && !summary && <Note tone="warn">{t("settings.providers.loadFailed")}</Note>}
            {defaultError && <Note tone="bad">{t("settings.providers.defaultFailed", { message: defaultError })}</Note>}
            <output aria-live="polite" className={defaultWarning ? "k-note" : "k-sr"} data-tone="warn">{defaultWarning ?? ""}</output>
            {!chosen ? (
              <ul className="k-plate" aria-label={t("settings.providers.radioGroupLabel")}>
                <li><ClawboxAiProviderRow radioName="hermes-ai-provider" selected={false} onSelect={() => choose(CLAWAI_PROVIDER)} statusSlot={rowStatus(CLAWAI_PROVIDER)} /></li>
                {HERMES_PANEL_PROVIDERS.map((provider) => (
                  <li key={provider.id}>
                    <ProviderRadioRow radioName="hermes-ai-provider" value={provider.id} selected={false} onSelect={() => choose(provider.id)} name={provider.name}
                      description={PROVIDER_DESCRIPTION_KEYS[provider.id] ? t(PROVIDER_DESCRIPTION_KEYS[provider.id]) : provider.description} statusSlot={rowStatus(provider.id)} />
                  </li>
                ))}
              </ul>
            ) : (
              <div className="k-plate" data-testid={`ai-connect-${selectedProvider}`}>
                <Row wrap mark={<AIProviderIcon provider={selectedProvider} size={34} />} label={<h3 className="k-say">{isClawaiSelected ? "ClawBox AI" : selectedDef?.name}</h3>} help={selectedDef && PROVIDER_DESCRIPTION_KEYS[selectedDef.id] ? t(PROVIDER_DESCRIPTION_KEYS[selectedDef.id]) : undefined} value={rowStatus(selectedProvider) ?? undefined}>
                  <Button small kind="quiet" onClick={() => setChosen(false)}>{t("set.connect.other")}</Button>
                </Row>
                {isClawaiSelected ? (
                  <>
                    {/* `hasToken` is all this panel knows of an account; without one the plan is a default and must not be named as the owner's. */}
                    <ClawboxAiPlanPicker tier={uiTier} onTierChange={changeUiTier} disabled={applyingClawai || loginBusy} planKnown={!!clawai?.hasToken} />
                    <div className="k-pad set-connect">
                      {clawaiSignedIn
                        ? <Buttons><Button kind="main" busy={applyingClawai} disabled={!clawaiDirty} onClick={applyClawai}>{applyingClawai ? t("hermesProvider.clawai.switching") : clawaiDirty ? t("hermesProvider.clawai.switchTo", { tier: CLAWAI_TIER_INFO[uiTier].pillLabel }) : t("hermesProvider.clawai.inUse")}</Button></Buttons>
                        : <ClawboxAiDeviceLogin deviceCode={login.deviceCode} verificationUrl={login.verificationUrl} polling={login.polling} busy={loginBusy} onStart={() => { void login.start(); }} onSubmitToken={applyClawaiToken} />}
                      {clawaiSignedIn && clawai?.model && <p className="k-small">{t("hermesProvider.clawai.modelLabel")} <span className="k-mono">{clawai.model}</span></p>}
                      {said(clawaiStatus)}
                    </div>
                  </>
                ) : (
                  <>
                    <div className="k-pad set-connect">
                      {showAuthTabs && (
                        <Tabs base={`${uid}-way`} label={t("hermesProvider.oauth.signInWith", { provider: selectedDef?.name ?? "" })} value={authTab} onPick={setAuthTab}
                          tabs={[{ id: "signin", label: t("set.connect.withAccount") }, { id: "key", label: t("set.connect.withKey") }]} />
                      )}
                      <div className="set-stack" {...(showAuthTabs ? tabPanel(`${uid}-way`, authTab) : {})}>
                        {signsIn && oauthId && signInKit(oauthId, !canSave)}
                        {byKey && <SecretField id={`${uid}-key`} label={t("set.connect.key", { name: selectedDef?.name ?? "" })} show={t("login.showKey")} hide={t("login.hideKey")} placeholder={t("hermesProvider.key.placeholder")} value={apiKey} onChange={(e) => setApiKey(e.target.value)} />}
                      </div>
                    </div>
                    {modelKit()}
                    {(canSave || saveStatus) && (
                      <div className="k-pad">
                        {canSave && <Buttons><Button kind="main" busy={saving} disabled={(loading && !hasPendingKey) || (!modelInScope && !hasPendingKey)} onClick={saveModelProvider}>{t(saving ? "hermesProvider.save.saving" : "hermesProvider.save.button")}</Button></Buttons>}
                        {said(saveStatus)}
                      </div>
                    )}
                  </>
                )}
              </div>
            )}
          </div>
        </div>
      </InKit>
    );
  }

  return (
    <div className="w-full max-w-[520px]" data-testid={testId}>
      <div className="card-surface rounded-2xl p-5 sm:p-8 relative overflow-hidden">
        {configuring && (
          <ConfiguringOverlay
            provider={configuring.provider}
            providerName={configuringProviderName}
            steps={configuringSteps}
            phase={configuring.phase}
            detail={null}
            progressPercent={null}
            completed={configuring.completed}
            onCancel={configuring.completed || followingTask ? undefined : cancelConfiguring}
            cancelLabel={t("hermesProvider.oauth.startOver")}
            taskId={followingTask ?? configuring.taskId}
            t={t}
          />
        )}
        <div className={configuring ? "invisible h-0 overflow-hidden" : ""} aria-hidden={configuring ? true : undefined}>
        <h1 className="text-xl sm:text-2xl font-bold font-display mb-1">{title ?? t("hermesProvider.title")}</h1>
        <p id={`${uid}-intro`} className="text-[var(--text-secondary)] mb-5 leading-relaxed text-sm">
          {description ?? t("hermesProvider.intro")}
        </p>


        {/* Provider radio-cards (OpenClaw-style), now each carrying its own
            connection state on the right. */}
        <div
          role="radiogroup"
          aria-label={t("settings.providers.radioGroupLabel")}
          aria-describedby={`${uid}-intro`}
          className="border border-[var(--border-subtle)] rounded-lg bg-[var(--bg-deep)]/50 overflow-hidden"
        >
          {/* Identical to the OpenClaw wizard's row — same component, not a lookalike. */}
          {(!listCollapsed || isClawaiSelected) && (
          <ClawboxAiProviderRow
            radioName="hermes-ai-provider"
            selected={isClawaiSelected}
            isDefault={statusById.get(CLAWAI_PROVIDER)?.isDefault ?? false}
            onSelect={() => choose(CLAWAI_PROVIDER)}
            trailingBadge={clawai?.active ? (
              <span className="px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide rounded bg-emerald-500/15 text-emerald-400 leading-none">
                {t("hermesProvider.clawai.activeBadge")}
              </span>
            ) : null}
            statusSlot={rowStatus(CLAWAI_PROVIDER)}
          />
          )}
          {HERMES_PANEL_PROVIDERS.filter((provider) => !listCollapsed || provider.id === selectedProvider).map((provider) => {
            const descriptionKey = PROVIDER_DESCRIPTION_KEYS[provider.id];
            return (
              <ProviderRadioRow
                key={provider.id}
                radioName="hermes-ai-provider"
                value={provider.id}
                selected={selectedProvider === provider.id}
                onSelect={() => choose(provider.id)}
                isDefault={statusById.get(provider.id)?.isDefault ?? false}
                name={provider.name}
                description={descriptionKey ? t(descriptionKey) : provider.description}
                statusSlot={rowStatus(provider.id)}
              />
            );
          })}
          {listCollapsed && (
            <button
              type="button"
              onClick={() => setShowMoreProviders(true)}
              aria-expanded={false}
              // Same control as the OpenClaw step's: no border-top of its own,
              // the row above already draws the divider.
              className="flex w-full min-h-[48px] items-center gap-2 px-4 py-3 text-[length:var(--t-4)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-surface)] transition-colors"
            >
              <span className="material-symbols-rounded shrink-0" aria-hidden="true" style={{ fontSize: 18 }}>expand_more</span>
              {t("ai.showMore")}
            </button>
          )}
        </div>

        {summary?.degraded && (
          <p className="mt-3 text-[11px] text-[var(--amber-ink)] opacity-80">
            {t("settings.providers.degraded")}
          </p>
        )}
        {statusError && !summary && (
          <p className="mt-3 text-[11px] text-[var(--text-muted)]">
            {t("settings.providers.loadFailed")}
          </p>
        )}
        {defaultError && (
          <output
            aria-live="polite"
            className="mt-3 block rounded-lg border border-[var(--red-edge)] bg-[var(--red-wash)] px-3 py-2 text-xs text-[var(--red-ink)]"
          >
            {t("settings.providers.defaultFailed", { message: defaultError })}
          </output>
        )}
        {/* The hook's OTHER answer: the default WAS written and the box
            qualified it. Unreachable on Hermes today — /setup-api/providers/default
            takes the setHermesPairing leg, whose POST returns no top-level
            `warning` on any exit — but this is the third consumer of a shared
            hook whose two siblings both render it, and a dropped notice is
            silent by construction. Amber, never the red above: the change
            landed.

            MOUNTED IN EVERY STATE, like AiProviderList's equivalent: `<output>`
            carries an implicit `role="status"`, and a live region that appears
            together with its text announces a node insertion, which assistive
            tech may drop. The chrome is what is conditional, not the node. */}
        <output
          aria-live="polite"
          className={defaultWarning
            ? "mt-3 block rounded-lg border border-amber-500/20 bg-amber-500/[0.06] px-3 py-2 text-xs text-amber-200"
            : ""}
        >
          {defaultWarning ?? ""}
        </output>

        {/* Contextual controls for the selection. The min-height keeps the card
            from resizing under the cursor while the user arrows down the list. */}
        <div className="mt-5 min-h-[240px]">
          {isClawaiSelected ? (
            <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-deep)]/70 p-4">
              {/* `hasToken` is this panel's whole notion of "the box is signed
                  in to an account"; without it `uiTier` is a default, and a
                  default must not be printed as the owner's plan. */}
              <ClawboxAiPlanPicker
                tier={uiTier}
                onTierChange={changeUiTier}
                disabled={applyingClawai || loginBusy}
                planKnown={!!clawai?.hasToken}
              />
              {clawaiSignedIn ? (
                <>
                  <button
                    type="button"
                    onClick={applyClawai}
                    disabled={applyingClawai || !clawaiDirty}
                    className="mt-4 w-full rounded-xl bg-[var(--coral-bright)] text-white font-semibold py-2.5 hover:opacity-90 transition-opacity disabled:opacity-50"
                  >
                    {applyingClawai
                      ? t("hermesProvider.clawai.switching")
                      : clawaiDirty
                        ? t("hermesProvider.clawai.switchTo", { tier: CLAWAI_TIER_INFO[uiTier].pillLabel })
                        : t("hermesProvider.clawai.inUse")}
                  </button>
                  {clawai?.model && (
                    <p className="mt-1.5 text-[11px] text-[var(--text-muted)]">
                      {t("hermesProvider.clawai.modelLabel")} <span className="font-mono">{clawai.model}</span>
                    </p>
                  )}
                </>
              ) : (
                <ClawboxAiDeviceLogin
                  deviceCode={login.deviceCode}
                  verificationUrl={login.verificationUrl}
                  polling={login.polling}
                  busy={loginBusy}
                  onStart={() => { void login.start(); }}
                  onSubmitToken={applyClawaiToken}
                />
              )}
              {statusLine(clawaiStatus)}
            </div>
          ) : (
            <div className="space-y-4">
              {selectedDef?.oauthId && (() => {
                const oauthId = selectedDef.oauthId;
                const st = oauth[oauthId];
                const connected = st?.loggedIn;
                const external = st?.flow === "external";
                const cliDriven = external && st?.cliAvailable === true;
                const effectiveFlow = external ? st?.cliFlow : st?.flow;
                const flow = signin && signin.providerId === oauthId ? signin : null;
                const showSignInButton = !connected && oauthCanSignIn && (!flow || flow.stage === "failed");
                const keyTab = showAuthTabs && authTab === "key";
                return (
                  <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-deep)]/50 p-3">
                    {showAuthTabs && (
                      <div
                        role="tablist"
                        aria-label={t("hermesProvider.oauth.signInWith", { provider: selectedDef.name })}
                        className="mb-3 grid grid-cols-2 gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-card)] p-0.5"
                      >
                        {(["signin", "key"] as const).map((tab) => (
                          <button
                            key={tab}
                            type="button"
                            role="tab"
                            aria-selected={authTab === tab}
                            onClick={() => setAuthTab(tab)}
                            className={`rounded-md px-3 py-1.5 text-sm font-semibold transition-colors ${
                              authTab === tab
                                ? "bg-[var(--bg-deep)] text-[var(--text-primary)] shadow-[inset_0_0_0_1px_var(--border-subtle)]"
                                : "text-[var(--text-muted)] hover:text-[var(--text-secondary)]"
                            }`}
                          >
                            {tab === "signin" ? t("hermesProvider.oauth.tabSignIn") : t("hermesProvider.oauth.tabApiKey")}
                          </button>
                        ))}
                      </div>
                    )}
                    {keyTab ? apiKeyField : (<>
                    <div className="flex items-center justify-between gap-3">
                      <div className="min-w-0">
                        <p className="text-sm font-medium text-gray-200">
                          {t("hermesProvider.oauth.signInWith", { provider: selectedDef.name })}
                        </p>
                        <p className="text-xs text-[var(--text-muted)]">
                          {connected
                            ? t("hermesProvider.oauth.connectedDesc")
                            : external
                              ? (cliDriven
                                ? t("hermesProvider.oauth.attendedDesc", { provider: selectedDef.name })
                                : t("hermesProvider.oauth.cliMissingDesc", { provider: selectedDef.name }))
                              : t("hermesProvider.oauth.availableDesc")}
                        </p>
                      </div>
                      {connected && (
                        <span className="shrink-0 flex items-center gap-1 text-xs font-semibold text-emerald-400">
                          <span className="material-symbols-rounded" style={{ fontSize: 14 }}>check_circle</span>
                          {t("hermesProvider.oauth.connectedBadge")}
                        </span>
                      )}
                      {showSignInButton && (
                        <button
                          type="button"
                          onClick={() => { void startOauth(oauthId); }}
                          className="shrink-0 rounded-lg bg-[var(--coral-bright)] px-3 py-2 text-sm font-semibold text-white hover:opacity-90 transition-opacity"
                        >
                          {flow?.stage === "failed"
                            ? t("hermesProvider.oauth.tryAgain")
                            : t("hermesProvider.oauth.signIn")}
                        </button>
                      )}
                    </div>
                    {!connected && external && !cliDriven && st?.docsUrl && (
                      <a
                        href={st.docsUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="mt-2 inline-block text-xs font-semibold text-[var(--coral-bright)] underline"
                      >
                        {t("hermesProvider.oauth.learnMore")}
                      </a>
                    )}
                    {showSignInButton && !flow && (
                      // What pressing the button sets off, before it is
                      // pressed: the page that opens, and the code that comes
                      // back — the two moments an owner is not warned about.
                      <ol className="mt-3 space-y-1.5 text-xs text-[var(--text-secondary)]" data-testid="hermes-oauth-steps">
                        {[
                          t("hermesProvider.oauth.stepPress", { provider: selectedDef.name }),
                          t("hermesProvider.oauth.stepApprove", { provider: selectedDef.name }),
                          effectiveFlow === "device_code"
                            ? t("hermesProvider.oauth.stepEnterCode")
                            : t("hermesProvider.oauth.stepPasteCode", { provider: selectedDef.name }),
                        ].map((step, index) => (
                          <li key={index} className="flex gap-2">
                            <span className="min-w-[20px] rounded border border-[var(--border-subtle)] text-center font-mono text-[10px] leading-4 text-[var(--coral-bright)]">{index + 1}</span>
                            <span>{step}</span>
                          </li>
                        ))}
                      </ol>
                    )}
                    {!connected && flow?.stage === "starting" && (
                      <p className="mt-3 text-xs text-[var(--text-muted)]" role="status" aria-live="polite">
                        {t("hermesProvider.oauth.starting", { provider: selectedDef.name })}
                      </p>
                    )}
                    {!connected && flow?.stage === "pkce" && (
                      <div className="mt-3 space-y-2">
                        <p className="text-xs text-[var(--text-muted)]">
                          {t("hermesProvider.oauth.pkceInstructions", { provider: selectedDef.name })}{" "}
                          <a
                            href={flow.authUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="underline text-[var(--text-secondary)]"
                          >
                            {t("hermesProvider.oauth.reopenSignInPage")}
                          </a>
                        </p>
                        <label className="sr-only" htmlFor={`${uid}-oauth-code`}>
                          {t("hermesProvider.oauth.codeLabel", { provider: selectedDef.name })}
                        </label>
                        <input
                          id={`${uid}-oauth-code`}
                          type="text"
                          className={selectCls}
                          placeholder={t("hermesProvider.oauth.codeLabel", { provider: selectedDef.name })}
                          value={oauthCode}
                          autoComplete="off"
                          onChange={(e) => setOauthCode(e.target.value)}
                        />
                        <div className="flex items-center gap-3">
                          <button
                            type="button"
                            onClick={() => { void submitOauthCode(); }}
                            disabled={oauthBusy || !oauthCode.trim()}
                            className="rounded-lg bg-[var(--coral-bright)] px-3 py-2 text-sm font-semibold text-white hover:opacity-90 transition-opacity disabled:opacity-50"
                          >
                            {oauthBusy
                              ? t("hermesProvider.oauth.submitting")
                              : t("hermesProvider.oauth.submitCode")}
                          </button>
                          <button
                            type="button"
                            onClick={resetSignin}
                            className="text-xs text-[var(--text-muted)] underline hover:text-[var(--text-secondary)]"
                          >
                            {t("hermesProvider.oauth.startOver")}
                          </button>
                        </div>
                        {flow.error && (
                          <p role="alert" aria-live="polite" className="text-xs text-red-400">{flow.error}</p>
                        )}
                      </div>
                    )}
                    {!connected && flow?.stage === "device" && (
                      <div className="mt-3 space-y-2">
                        <p className="text-xs text-[var(--text-muted)]">
                          {t("hermesProvider.oauth.deviceInstructions", { provider: selectedDef.name })}
                        </p>
                        <div className="flex items-center gap-2">
                          <span
                            data-testid="hermes-oauth-user-code"
                            className="rounded-lg bg-[var(--bg-deep)] border border-[var(--border-subtle)] px-3 py-2 text-base font-mono font-semibold tracking-widest text-[var(--text-primary)]"
                          >
                            {flow.userCode}
                          </span>
                          <button
                            type="button"
                            onClick={() => copyUserCode(flow.userCode)}
                            className="rounded-lg border border-[var(--border-subtle)] px-2.5 py-2 text-xs font-semibold text-[var(--text-secondary)] hover:bg-[var(--surface-card)] transition-colors"
                          >
                            {codeCopied ? t("hermesProvider.oauth.copied") : t("hermesProvider.oauth.copyCode")}
                          </button>
                        </div>
                        {flow.verificationUrl && (
                          <a
                            href={flow.verificationUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-block text-xs font-semibold text-[var(--coral-bright)] underline"
                          >
                            {t("hermesProvider.oauth.openVerificationPage")}
                          </a>
                        )}
                        <div className="flex items-center gap-3">
                          <p className="text-xs text-[var(--text-muted)]" role="status" aria-live="polite">
                            {t("hermesProvider.oauth.waitingApproval")}
                          </p>
                          <button
                            type="button"
                            onClick={resetSignin}
                            className="text-xs text-[var(--text-muted)] underline hover:text-[var(--text-secondary)]"
                          >
                            {t("hermesProvider.oauth.startOver")}
                          </button>
                        </div>
                      </div>
                    )}
                    {!connected && flow?.stage === "failed" && (
                      <p role="alert" aria-live="polite" className="mt-2 text-xs text-red-400">{flow.message}</p>
                    )}
                    {!connected && !external && (
                      <p className="mt-2 text-[11px] text-[var(--text-muted)]">
                        {t("hermesProvider.oauth.advancedLabel")}{" "}
                        <button
                          type="button"
                          onClick={openHermesOAuth}
                          className="underline hover:text-[var(--text-secondary)]"
                        >
                          {t("hermesProvider.oauth.dashboardLink")}
                        </button>
                      </p>
                    )}
                    </>)}
                  </div>
                );
              })()}
              {!showAuthTabs && apiKeyField}

              <button
                type="button"
                onClick={saveModelProvider}
                // Refuse a provider/model mismatch client-side too — a cheap
                // echo of the server's 400 so the button is never enabled in a
                // state the POST would reject.
                //
                // …but a provider with no credentials yet has an EMPTY model
                // list by definition, so gating on `modelInScope` alone made
                // Save permanently disabled for exactly the providers whose key
                // this field exists to collect. A pending key is its own reason
                // to enable it (the save path stores the key first, then lets
                // the server pick that provider's own default model).
                //
                // `loading` is now held for the whole catalogue retry while the
                // box answers with a placeholder (the Hermes dashboard is down
                // or still booting) — and pasting a key is the very gesture that
                // recovers such a box, so it must not be greyed out waiting for
                // a catalogue `saveModelProvider` does not need. The model
                // <select> beside it still shows its spinner.
                disabled={saving || (loading && !hasPendingKey) || (!modelInScope && !hasPendingKey)}
                className="w-full rounded-xl bg-[var(--coral-bright)] text-white font-semibold py-3 hover:opacity-90 transition-opacity disabled:opacity-50"
              >
                {saving ? t("hermesProvider.save.saving") : t("hermesProvider.save.button")}
              </button>
              {statusLine(saveStatus)}
            </div>
          )}
        </div>

        {!footer && (
          <button
            type="button"
            onClick={handleSkipLocalOnly}
            disabled={saving || llamaCppSaving !== false}
            className="mt-7 w-full min-h-[40px] px-3 rounded-[var(--r-1)] text-[length:var(--t-2)] font-semibold text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-surface)] transition-colors disabled:cursor-not-allowed disabled:opacity-60"
          >
            {t("ai.skipUseLocalOnly")}
          </button>
        )}
        {statusLine(localStatus)}
        </div>
      </div>
      {footer && !saving && !configuring && <div className="mt-3 text-center">{footer}</div>}
    </div>
  );
}
