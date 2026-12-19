"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useT } from "@/lib/i18n";
import { formatBytes } from "@/lib/format-bytes";
import { dispatchOpenApp, onStandaloneAppPage, notifyProvidersChanged } from "@/lib/ui-events";
import type { LocalModelEntry, LocalModelsSnapshot, RunState } from "@/lib/local-models";
import { fetchBackgroundTasks, followBackgroundTask, isLiveTask, notifyBackgroundTaskStarted, readTaskStream } from "@/lib/background-task-client";
import { EMBED_MODEL_DOWNLOAD_KIND, KOKORO_INSTALL_KIND, LLAMACPP_INSTALL_KIND, WHISPER_ENGINE_INSTALL_KIND } from "@/lib/background-task-kinds";
import { isConfigBusyPayload } from "@/lib/config-conflict";
import { ConfirmDialog } from "@/components/clawkeep-ui";
import { BUTTON, FOCUS_RING as PANEL_FOCUS_RING, PRIMARY_BUTTON } from "@/components/local-ai/ui";
import { BackgroundTaskInline, queuedLine } from "@/components/BackgroundTaskProgress";
import EmbeddingModelCard from "@/components/local-ai/EmbeddingModelCard";
import WhisperSizesCard from "@/components/local-ai/WhisperSizesCard";
import SttEndpointCard from "@/components/local-ai/SttEndpointCard";
import ExternalEngineCard from "@/components/local-ai/ExternalEngineCard";
import AppKeysCard from "@/components/local-ai/AppKeysCard";
import { useRealClawBoxOnly } from "@/components/RealClawBoxOnlyDialog";
import { EXTERNAL_ENGINE_PROVIDER } from "@/lib/external-engine-shared";

/**
 * Settings → Local AI: a plain inventory of everything that runs on the box
 * itself, grouped by what it is for, one compact row each.
 *
 * Three stacked cards (a provider list, a status card, a set-up wizard) and a
 * separate inventory tab all described the same handful of engines; the owner
 * asked for one list. The rows come from the inventory route; each row's
 * ROLE — primary or fallback — comes from the surface that owns that
 * decision (the provider default for the language model, the voice order for
 * speech out, the transcription order for speech in), so this panel never
 * holds a second copy of any of those.
 *
 * Every row carries the SAME four verbs as its own buttons (the owner's
 * ruling of 2026-09-15): Install when it is not here, otherwise Enable or
 * Disable and Uninstall — behind a confirm, because it takes a model off the
 * disk. The role actions (make primary, use as fallback, wake it now) stay
 * behind the "more" menu. What an engine offers beyond that — the Whisper
 * size picker, the embedder's "download again" — is drawn under its row only
 * while the engine is installed AND enabled; a disabled engine's settings are
 * settings for nothing. The ClawBox AI cloud card, the Ollama card and the
 * GGUF library that used to sit here are gone at the owner's word.
 */

type Kind = LocalModelEntry["kind"];
type Role = "primary" | "fallback" | null;
type Translate = ReturnType<typeof useT>["t"];

const GROUPS: { kind: Kind; titleKey: string; icon: string }[] = [
  { kind: "llm", titleKey: "localModels.group.llm", icon: "smart_toy" },
  { kind: "tts", titleKey: "localModels.group.tts", icon: "record_voice_over" },
  { kind: "stt", titleKey: "localModels.group.stt", icon: "mic" },
  { kind: "embedding", titleKey: "localModels.group.other", icon: "database" },
];

const RUN_LABEL_KEY: Record<RunState, string> = {
  running: "localModels.run.running",
  idle: "localModels.run.idle",
  "on-demand": "localModels.run.onDemand",
  "not-installed": "localModels.run.notInstalled",
  "not-on-this-edition": "localModels.run.notOnThisEdition",
};

const RUN_TONE: Record<RunState, string> = {
  running: "bg-cyan-500/10 text-cyan-300 border-cyan-400/20",
  idle: "bg-white/[0.06] text-[var(--text-secondary)] border-white/10",
  "on-demand": "bg-white/[0.06] text-[var(--text-secondary)] border-white/10",
  "not-installed": "bg-amber-500/10 text-amber-300 border-amber-400/20",
  "not-on-this-edition": "bg-white/[0.06] text-[var(--text-secondary)] border-white/10",
};

const RUN_STATES = Object.keys(RUN_LABEL_KEY) as RunState[];
const KINDS = GROUPS.map((g) => g.kind);
const CONTROLS = ["none", "user-unit", "system-unit"];

// The keyboard ring every focusable control here shows — the same outline
// the wizard's buttons use, so a keyboard user sees one ring across the app.
// Defined beside the install cards' own styles so the panel and the cards it
// mounts cannot show two different rings.
const FOCUS_RING = PANEL_FOCUS_RING;

/** Every field the render reads, checked before the payload is trusted. */
function isEntry(value: unknown): value is LocalModelEntry {
  if (!value || typeof value !== "object") return false;
  const m = value as Record<string, unknown>;
  for (const key of ["id", "name", "runtime", "detail"]) {
    if (typeof m[key] !== "string") return false;
  }
  if (typeof m.installed !== "boolean") return false;
  if (m.enabled !== null && typeof m.enabled !== "boolean") return false;
  for (const key of ["diskBytes", "memoryBytes"]) {
    if (m[key] !== null && typeof m[key] !== "number") return false;
  }
  return KINDS.includes(m.kind as Kind)
    && RUN_STATES.includes(m.running as RunState)
    && CONTROLS.includes(m.control as string);
}

function isSnapshot(value: unknown): value is LocalModelsSnapshot {
  if (!value || typeof value !== "object") return false;
  const models = (value as { models?: unknown }).models;
  const unavailable = (value as { unavailable?: unknown }).unavailable;
  if (!Array.isArray(models) || !Array.isArray(unavailable)) return false;
  if (!unavailable.every((u) => typeof u === "string")) return false;
  return models.every(isEntry);
}

/**
 * The name a row would carry, for an engine whose row is missing. The
 * inventory reports a failed probe by its builder id and drops the row, so
 * the banner is the only place that engine is named — and "llamacpp" next to
 * rows titled Kokoro and Whisper reads like a different list. The language
 * model's row name depends on which model is served, which is exactly what an
 * unanswered probe does not know, so its group title stands in for it.
 */
function unavailableName(id: string, t: Translate): string {
  switch (id) {
    case "llamacpp": return t("localModels.group.llm");
    case "kokoro": return "Kokoro";
    case "whisper": return "Whisper";
    // The key the row's own `nameCode` renders through.
    case "embeddings": return t("localModels.name.memorySearch");
    default: return id;
  }
}

/**
 * A row's name, runtime or detail line. The inventory sends each as a code
 * (`nameCode`, `runtimeCode`, `detailCode`, with `params` for the names it
 * mentions) beside the English sentence. The code goes through the catalogue;
 * the English stands in when there is no code, or the code has no key — an
 * older server, a code this build does not know — because `t()` answers an
 * unknown key with the key itself, and that must never reach the row.
 */
function rowText(t: Translate, prefix: string, code: string | undefined, params: Record<string, string> | undefined, english: string): string {
  if (!code) return english;
  const key = `${prefix}.${code}`;
  const text = t(key, params);
  return text === key ? english : text;
}

/**
 * Memory search pointed at an embedder that is not this box — with or without
 * a note that the one on this box failed to start. Either way the row is the
 * cloud's, and there is nothing of this box's for it to install or remove.
 */
function isCloudEmbedding(entry: LocalModelEntry): boolean {
  return entry.detailCode === "embeddingsCloud" || entry.detailCode === "embeddingsCloudLocalFailed";
}

/** The on-device roles by kind, each read from the surface that decides it. */
type Roles = Partial<Record<Kind, Role>>;

interface Action {
  id: string;
  labelKey: string;
  run: () => Promise<Response>;
  /** Red, for an action that takes a configured model away. */
  destructive?: boolean;
  /** The route streams progress (see readTaskStream) instead of answering JSON. */
  streams?: true;
  /**
   * Shown, but not available yet — and the sentence (a catalogue key) saying
   * what to do first. A verb the owner cannot find reads as missing; one that
   * says why it is greyed out reads as a step.
   */
  blockedKey?: string;
  /**
   * Follows a task already running on the box (the panel re-attaching on
   * open) instead of starting one: nothing new is started, so the trial
   * box's real-ClawBox-only gate never stands in its way.
   */
  follows?: true;
}

/**
 * What one row offers, decided from the facts the row shows.
 *
 * `install` stands alone on a row that is not here; `toggle` is the standing
 * switch (Enable or Disable) and `uninstall` the removal, both on an installed
 * row; `menu` is the role actions behind the "more" button.
 */
interface RowControls {
  install: Action | null;
  toggle: Action | null;
  uninstall: Action | null;
  menu: Action[];
}

const NO_CONTROLS: RowControls = { install: null, toggle: null, uninstall: null, menu: [] };
/** The verbs that bring an on-device model up — a trial box answers them with the real-ClawBox-only pop-up (TASK-3232). */
const ON_DEVICE_STARTS: ReadonlySet<string> = new Set(["install", "enable", "turn-on", "primary"]);

const post = (url: string, body: unknown) =>
  fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
const del = (url: string) => fetch(url, { method: "DELETE" });

/**
 * The installs that run as background tasks of the server, and the row each
 * belongs to: a Settings reopened while one runs follows it again on that row.
 */
const BACKGROUND_TASK_ROWS: Record<string, string> = {
  [LLAMACPP_INSTALL_KIND]: "llamacpp",
  [WHISPER_ENGINE_INSTALL_KIND]: "whisper",
  [KOKORO_INSTALL_KIND]: "kokoro",
  // The memory model's first download is this row's Install; "Download again"
  // on a model that is here is the card under the row, which follows its own.
  [EMBED_MODEL_DOWNLOAD_KIND]: "embeddings",
};

/** `record` without `key`, or `record` itself when it has none (no re-render for nothing). */
function withoutKey<T>(record: Record<string, T>, key: string): Record<string, T> {
  if (!(key in record)) return record;
  const rest = { ...record };
  delete rest[key];
  return rest;
}

/** An engine whose extra settings are worth drawing: here, and not switched off. */
const usable = (entry: LocalModelEntry) => entry.installed && entry.enabled !== false;

export default function LocalAiPanel({ active, edition }: { active: boolean; edition: string | null }) {
  const { t, locale } = useT();
  /**
   * What the red banner is allowed to say about a refused change.
   *
   * The banner paints the server's `error` verbatim, which is how "The
   * OpenClaw CLI is not available on this edition." once reached a Hermes
   * owner (see the local-only route's UNSUPPORTED block). The config-mutation
   * conflict is the same shape and reads worse — it tells the owner to re-run
   * a command they have never typed — so it is claimed here and answered in
   * the box's own language.
   *
   * Matched on the PAYLOAD, not only on the status: `isConfigBusyPayload`
   * knows the code a current route sends AND the CLI's own wording, so a
   * conflict still reaches this in its raw form — from a server mid-upgrade,
   * or from a sibling route that relays it — and is translated rather than
   * painted. Every other failure keeps the sentence the server chose for it.
   */
  const failureText = useCallback((data: unknown): string => {
    if (isConfigBusyPayload(data)) return t("localModels.error.configBusy");
    const message = (data as { error?: unknown } | null)?.error;
    return typeof message === "string" && message ? message : t("localModels.error.changeFailed");
  }, [t]);
  const [snapshot, setSnapshot] = useState<LocalModelsSnapshot | null>(null);
  const [roles, setRoles] = useState<Roles>({});
  // An external AI engine holds the Local AI slot (TASK-2376): the on-device
  // model keeps Install / Uninstall, but nothing here may wire it to the chat.
  const [externalSelected, setExternalSelected] = useState(false);
  /**
   * Whether the ClawBox cloud is behind the transcription row's OTHER engine.
   *
   * "Use as fallback" hands the capability back to the automatic ClawBox AI
   * default, and on a box with no subscription that default IS the engine on
   * the box — so on such a box the action cannot change anything, and the row
   * would go on reading "primary" after it. A button that can only be a no-op
   * is the same dead end the Gemma row's removal avoids; the row simply offers
   * nothing until there is a cloud to fall back to.
   */
  const [sttCloudReady, setSttCloudReady] = useState(true);
  // Bumped on every read of the transcription status, so the speech-server
  // card reads it again when a sibling (Whisper's Use) changed the engine.
  const [sttVersion, setSttVersion] = useState(0);
  const [localOnly, setLocalOnly] = useState<boolean | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Not an error: a change that WENT THROUGH, which the box then qualified.
  // Three writers, one channel — a voice pick that settled on the default (the
  // tts route's `fallback`), "Use as fallback" posting
  // /setup-api/providers/default, and the local-only switch posting
  // /setup-api/local-ai/exclusive. The last two apply live on OpenClaw, without
  // a gateway restart (TASK-1535), and answer `ok` with a `warning` when they
  // could not: the gateway is restarting to apply the change, or that restart
  // was refused (a unit masked by an update in flight). Its own channel,
  // because the red box below is for changes that did NOT happen: a failure
  // painted over a landed change sends the owner to repeat it. Amber, and
  // cleared by the next action.
  const [notice, setNotice] = useState<string | null>(null);
  // Only the FIRST read has nothing to fall back on; a later failed poll keeps
  // the last good reading. So this is only ever true while there is no snapshot.
  const [loadFailed, setLoadFailed] = useState(false);
  // One entry per row with a request in flight — two rows can be busy at
  // once, and each keeps its own spinner until its own request settles.
  const [pending, setPending] = useState<ReadonlySet<string>>(() => new Set());
  // A trial box (TASK-3232): what brings Gemma, Kokoro or Whisper up on the
  // box opens "Available only on the real ClawBox" instead; removals, the
  // memory embedder and an external engine act as on every other box.
  const { gate: realOnlyGate, dialog: realOnlyDialog } = useRealClawBoxOnly();
  // A cloud VM (TASK-3413): no model for memory search is offered on the box,
  // so its row has no Install and says why (embed/status `localOffered`).
  const [embedNotOffered, setEmbedNotOffered] = useState(false);
  // The last progress line of a streaming action, by row.
  const [progress, setProgress] = useState<Record<string, string>>({});
  // Rows whose install is waiting its turn behind another (TASK-2128), with
  // what it waits for — kept as facts and said at render time, so the line is
  // in the owner's language whenever the catalogue arrives.
  const [queuedRows, setQueuedRows] = useState<Record<string, { kind: string; label: string } | null>>({});
  // Rows whose action is a background task of the server, with the task: it
  // runs on with Settings closed, the row says so, and draws the task's steps,
  // time left and log (BackgroundTaskInline).
  const [backgroundRows, setBackgroundRows] = useState<ReadonlyMap<string, string>>(() => new Map());
  // Tasks this mount already followed, so a re-read never follows one twice.
  const followedTasksRef = useRef(new Set<string>());
  const [menuFor, setMenuFor] = useState<string | null>(null);
  const [focusedItem, setFocusedItem] = useState(0);
  // The Uninstall waiting on the owner's yes. The action is kept with the
  // row, so a dialog opened over one engine cannot run another's removal.
  const [confirm, setConfirm] = useState<{ entry: LocalModelEntry; action: Action } | null>(null);
  // An action takes seconds; the poll must not overwrite any row mid-flight.
  const pendingRef = useRef(new Set<string>());
  const snapshotRef = useRef<LocalModelsSnapshot | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  // Each row's "more" button, so a closing menu can hand focus back to it.
  const triggerRefs = useRef(new Map<string, HTMLButtonElement>());

  const applySnapshot = useCallback((next: LocalModelsSnapshot) => {
    snapshotRef.current = next;
    setSnapshot(next);
    setLoadFailed(false);
  }, []);

  const refreshRoles = useCallback(async () => {
    const read = async (url: string) => {
      try {
        const res = await fetch(url, { cache: "no-store" });
        return res.ok ? await res.json() : null;
      } catch {
        return null;
      }
    };
    const [providers, tts, stt] = await Promise.all([
      read("/setup-api/providers/status"),
      read("/setup-api/tts"),
      read("/setup-api/stt"),
    ]);
    const rows = Array.isArray(providers?.providers) ? providers.providers as { section: string; state: string; isDefault: boolean }[] : [];
    // The provider list already says which row is the on-device one — and
    // whether the slot is the owner's external engine instead, whose row is
    // not this panel's llama.cpp.
    const local = rows.find((r) => r.section === "localAi" && (r as { id?: string }).id !== EXTERNAL_ENGINE_PROVIDER);
    // Only an ANSWER changes it: a failed read is not "no engine selected",
    // and taking it as one would offer Gemma's Enable for a 409.
    if (Array.isArray(providers?.providers)) {
      setExternalSelected(rows.some((r) => (r as { id?: string }).id === EXTERNAL_ENGINE_PROVIDER));
    }
    const llm: Role = !local ? null : local.isDefault ? "primary" : local.state === "connected" ? "fallback" : null;
    const localVoice = Array.isArray(tts?.engines) && (tts.engines as { id: string; configured: boolean }[]).some((e) => e.id === "local" && e.configured);
    const ttsRole: Role = !localVoice ? null : tts?.choice === "local" ? "primary" : "fallback";
    const localStt = stt?.engines?.local?.installed === true;
    // A fallback only while the box's engine is in the chain: under the
    // local-only AI lock the chain is the chosen engine alone (TASK-2501), so
    // with the owner's own speech server chosen Whisper is neither.
    const sttRole: Role = !localStt
      ? null
      : stt?.primary === "local"
        ? "primary"
        : !Array.isArray(stt?.chain) || (stt.chain as unknown[]).includes("local") ? "fallback" : null;
    // Explicitly `!== false`, so a server that predates the field — or one whose
    // read failed — leaves the action where it has always been rather than
    // hiding it on a box that can use it. And the cloud has to be IN the chain:
    // a token the transcribe route will not send (an owner's own DeepSeek key,
    // a sign-in whose profile is recorded as OAuth) still reads `configured`,
    // and falling back to it put the only working engine behind one that hears
    // nothing.
    const sttChain: unknown[] | null = Array.isArray(stt?.chain) ? stt.chain : null;
    setSttCloudReady(stt?.engines?.cloud?.configured !== false && (sttChain === null || sttChain.includes("cloud")));
    setRoles({ llm, tts: ttsRole, stt: sttRole });
    setSttVersion((v) => v + 1);
  }, []);

  const refresh = useCallback(async () => {
    try {
      const res = await fetch("/setup-api/local-models", { cache: "no-store" });
      const data = res.ok ? await res.json() : null;
      if (isSnapshot(data)) {
        // A row with an action in flight keeps what it showed — the poll must
        // not flip it mid-flight. Every OTHER row takes the new reading: with
        // several installs going at once (one running, others queued), the one
        // that just finished has to read "installed" now, not when the last of
        // them ends — or its Install button comes back and starts it again.
        const busy = pendingRef.current;
        const prev = snapshotRef.current;
        applySnapshot(busy.size > 0 && prev
          ? { ...data, models: data.models.map((m) => (busy.has(m.id) ? prev.models.find((p) => p.id === m.id) ?? m : m)) }
          : data);
        return;
      }
    } catch {
      /* fall through: keep the last good reading rather than blanking the page */
    }
    // With no reading yet the skeleton would pulse forever; say so instead.
    // The poll keeps trying, so the message clears itself once the box answers.
    if (!snapshotRef.current) setLoadFailed(true);
  }, [applySnapshot]);

  // The inventory (is it running, how much memory) changes on its own, so it
  // is polled — but not while the tab is hidden, where nobody sees it and the
  // box pays eight process spawns a tick. Roles change only through this
  // panel's own actions, so they are read once here and again after each one.
  useEffect(() => {
    if (!active) return;
    void refresh();
    void refreshRoles();
    // Once: a box does not become a cloud VM while the tab is open. Only an
    // answer of `false` hides Install — a failed read or an older server
    // leaves the row as it was, also after an earlier answer on a reopen.
    fetch("/setup-api/embed/status", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => setEmbedNotOffered((was) => (typeof d?.localOffered === "boolean" ? !d.localOffered : was)))
      .catch(() => {});
    if (edition !== "hermes") {
      fetch("/setup-api/local-ai/exclusive", { cache: "no-store" })
        .then((r) => r.json())
        .then((d) => setLocalOnly(!!d.enabled))
        .catch(() => setLocalOnly(false));
    }
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") void refresh();
    }, 5000);
    return () => clearInterval(timer);
  }, [active, edition, refresh, refreshRoles]);

  // The menu closes on a click anywhere else or on Escape, like any menu.
  // Escape hands focus back to the button that opened it — the item that had
  // focus is about to unmount, and focus falling to <body> loses the owner's
  // place. A click elsewhere does not: focus belongs to what was clicked.
  useEffect(() => {
    if (!menuFor) return;
    const onDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) setMenuFor(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      triggerRefs.current.get(menuFor)?.focus();
      setMenuFor(null);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [menuFor]);

  // Opening puts focus on the first item; the arrows move it (roving
  // tabindex, the pattern the Files app's context menu uses).
  useEffect(() => {
    if (!menuFor) return;
    const items = menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]');
    items?.[focusedItem]?.focus();
  }, [menuFor, focusedItem]);

  const openMenu = (id: string) => {
    setFocusedItem(0);
    setMenuFor(id);
  };

  const onMenuKeyDown = (e: React.KeyboardEvent, id: string, count: number) => {
    switch (e.key) {
      case "ArrowDown":
        e.preventDefault();
        setFocusedItem((i) => (i + 1) % count);
        break;
      case "ArrowUp":
        e.preventDefault();
        setFocusedItem((i) => (i - 1 + count) % count);
        break;
      case "Home":
        e.preventDefault();
        setFocusedItem(0);
        break;
      case "End":
        e.preventDefault();
        setFocusedItem(count - 1);
        break;
      case "Tab":
        // Tabbing out closes the menu. Focus goes back to the button first so
        // the browser's own Tab carries on from there, not from a node that
        // no longer exists.
        triggerRefs.current.get(id)?.focus();
        setMenuFor(null);
        break;
    }
  };

  const runAction = useCallback(async (entry: LocalModelEntry, action: Action, from: "menu" | "row" = "row") => {
    // The item just activated unmounts with the menu; its button stays. A
    // row button keeps its own focus.
    if (from === "menu") triggerRefs.current.get(entry.id)?.focus();
    setMenuFor(null);
    if (!action.follows && entry.kind !== "embedding" && ON_DEVICE_STARTS.has(action.id) && realOnlyGate("localAi")) return;
    pendingRef.current.add(entry.id);
    setPending((p) => new Set(p).add(entry.id));
    setError(null);
    setNotice(null);
    try {
      const res = await action.run();
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        setError(failureText(data));
        return;
      }
      if (action.streams) {
        // Follows the task again if the stream is cut short (a restart).
        const outcome = await readTaskStream(res, (line) => {
          // Waiting its turn behind another install: the row names what it
          // waits for. Once it starts, the work's own lines take over.
          if (line.queued === true) {
            setQueuedRows((q) => ({ ...q, [entry.id]: line.behind ?? null }));
            return;
          }
          if (line.queued === false || line.status) setQueuedRows((q) => withoutKey(q, entry.id));
          if (line.status) setProgress((p) => ({ ...p, [entry.id]: line.status as string }));
        }, (taskId) => {
          followedTasksRef.current.add(taskId);
          setBackgroundRows((rows) => new Map(rows).set(entry.id, taskId));
          // The desktop's corner card asks at once rather than at its next poll.
          notifyBackgroundTaskStarted(taskId);
        });
        // A Cancel the owner pressed is not a failure to paint red.
        if (!outcome.ok && !outcome.cancelled) setError(outcome.error ?? t("localModels.error.changeFailed"));
        // A successful install/activation changes the device pairing. Tell
        // already-mounted chat and provider pickers only after the terminal
        // success line, not the initial HTTP 200 of a still-running stream.
        else if (entry.kind === "llm") notifyProvidersChanged();
        return;
      }
      const data = await res.json().catch(() => ({}));
      if (entry.kind === "llm") notifyProvidersChanged();
      if (isSnapshot(data)) applySnapshot(data);
      // Everything the box qualified a landed change with, in one line: the
      // gateway restart it could not confirm, the disk an uninstall gave back,
      // a voice pick it settled on the default — the last said for the case it
      // was: a pick refused, or the picked engine just taken off the box.
      const notes: string[] = [];
      if (typeof data?.warning === "string" && data.warning) notes.push(data.warning);
      const freed = typeof data?.freedBytes === "number" ? formatBytes(data.freedBytes, locale) : null;
      if (freed) notes.push(t("localModels.install.freed", { size: freed }));
      if (data && typeof data === "object" && "fallback" in data && data.fallback) {
        notes.push(t(action.id === "uninstall" ? "localModels.notice.voiceReleased" : "localModels.notice.voiceFallback"));
      }
      if (notes.length > 0) setNotice(notes.join(" "));
    } catch {
      setError(t("localModels.error.unreachable"));
    } finally {
      pendingRef.current.delete(entry.id);
      setPending((p) => {
        const next = new Set(p);
        next.delete(entry.id);
        return next;
      });
      setProgress((p) => withoutKey(p, entry.id));
      setQueuedRows((q) => withoutKey(q, entry.id));
      setBackgroundRows((rows) => {
        if (!rows.has(entry.id)) return rows;
        const next = new Map(rows);
        next.delete(entry.id);
        return next;
      });
      // This row is no longer in flight, so the re-read updates it even while
      // other rows still are (refresh keeps only theirs); roles are cheap.
      void refresh();
      void refreshRoles();
    }
  }, [applySnapshot, failureText, locale, realOnlyGate, refresh, refreshRoles, t]);

  // RE-ATTACH. An install started here runs as a background task of the
  // server (src/lib/background-tasks.ts), so a Settings closed mid-install comes
  // back to a row that is still installing: each running task is followed again
  // on its row, through the same reader, spinner and verdict as the click that
  // started it. Once the inventory has arrived, because the row is drawn from it.
  const hasSnapshot = snapshot !== null;
  // The memory model's row flips to "not installed" while "Download again"
  // has the old copy set aside — the card under it, which was following the
  // download, unmounts with it — so the row looks again then and carries on.
  const embeddingsInstalled = snapshot?.models.find((m) => m.id === "embeddings")?.installed ?? null;
  useEffect(() => {
    if (!active || !hasSnapshot) return;
    let cancelled = false;
    void fetchBackgroundTasks().then((tasks) => {
      if (cancelled || !tasks) return;
      for (const task of tasks) {
        const rowId = BACKGROUND_TASK_ROWS[task.kind];
        // Running, or still queued behind another install: either way the
        // row is busy with it and shows it.
        if (!isLiveTask(task) || !rowId) continue;
        if (followedTasksRef.current.has(task.id) || pendingRef.current.has(rowId)) continue;
        const entry = snapshotRef.current?.models.find((m) => m.id === rowId);
        if (!entry) continue;
        // An installed memory model's download is the card's to follow.
        if (rowId === "embeddings" && entry.installed) continue;
        followedTasksRef.current.add(task.id);
        void runAction(entry, {
          id: "install",
          labelKey: "localModels.menu.install",
          streams: true,
          follows: true,
          run: () => followBackgroundTask(task.id),
        });
      }
    });
    return () => { cancelled = true; };
  }, [active, hasSnapshot, embeddingsInstalled, runAction]);

  const toggleLocalOnly = useCallback(async (next: boolean) => {
    setLocalOnly(null);
    // A refusal from the last flip must not outlive a flip that went through.
    setError(null);
    setNotice(null);
    try {
      const res = await post("/setup-api/local-ai/exclusive", { enabled: next });
      const data = await res.json().catch(() => ({}));
      // That route answers 200 with a `warning` when the flip was written but
      // the gateway restart behind it was not — the one sentence explaining why
      // the switch has not taken effect yet, and it was being dropped.
      if (typeof data?.warning === "string" && data.warning) setNotice(data.warning);
      if (!res.ok) setError(failureText(data));
      setLocalOnly(res.ok ? next : !next);
    } catch {
      setError(t("localModels.error.unreachable"));
      setLocalOnly(!next);
    }
  }, [failureText, t]);

  // A card finished an install or a removal: the inventory above it is stale
  // the moment that happens, and so are the roles read from the tts/stt/provider
  // surfaces (a new local chat model is a provider change).
  const afterInstall = useCallback(() => {
    void refresh();
    void refreshRoles();
  }, [refresh, refreshRoles]);

  /**
   * What a row can do, decided from the same facts the row shows. Only verbs
   * that have a route on this box are offered, and each posts to the surface
   * that owns the change — this panel never writes routing state of its own.
   *
   *  - Kokoro and Whisper: the standing switch is their user unit
   *    (`/setup-api/local-models`, stop + disable, never a removal); Install is
   *    install.sh's own voice step for the one and the speech engine install
   *    for the other; Uninstall is each route's own DELETE.
   *  - Gemma: Enable wires it as the fallback (the install route, which also
   *    starts it), Disable is "turn off Local AI"; Make primary stays in the
   *    menu. Uninstall takes the blessed GGUF, which the next update puts back.
   *  - The memory embedder: Install and Uninstall through its own route; it
   *    has no switch, because the proxy owns its lifecycle, and its deeper
   *    controls are Memory Shard's.
   */
  const controlsFor = (entry: LocalModelEntry): RowControls => {
    if (entry.running === "not-on-this-edition") return NO_CONTROLS;
    const menu: Action[] = [];
    let install: Action | null = null;
    let toggle: Action | null = null;
    let uninstall: Action | null = null;
    const unitToggle = (): Action => ({
      id: entry.enabled ? "disable" : "enable",
      labelKey: entry.enabled ? "localModels.menu.disable" : "localModels.menu.enable",
      run: () => post("/setup-api/local-models", { id: entry.id, enabled: !entry.enabled }),
    });
    const removal = (url: string): Action => ({
      id: "uninstall",
      labelKey: "localModels.menu.uninstall",
      destructive: true,
      run: () => del(url),
    });

    if (entry.control !== "none" && entry.enabled !== null && entry.installed) {
      // Enabled but not running is the engine's standby (or a unit that
      // exited with an error): the next request would start it, and so does
      // this, without the wait. Same route, same body as Enable — the engine
      // is already enabled, so the route only has the start left to do.
      if (entry.enabled && entry.running !== "running") {
        menu.push({
          id: "turn-on",
          labelKey: "localModels.menu.turnOn",
          run: () => post("/setup-api/local-models", { id: entry.id, enabled: true }),
        });
      }
      toggle = unitToggle();
    }

    switch (entry.kind) {
      case "llm": {
        if (entry.id !== "llamacpp") break;
        if (externalSelected) {
          // Uninstall only. Install, Enable and Make primary all end in the
          // configure route, which refuses the on-device model while the
          // engine holds the slot (409 `external_engine_selected`) — the
          // engine's own Remove comes first.
          if (entry.installed) uninstall = removal("/setup-api/llamacpp/models?engine=1");
          break;
        }
        if (!entry.installed) {
          install = { id: "install", labelKey: "localModels.menu.install", streams: true, run: () => post("/setup-api/llamacpp/install", { scope: "local" }) };
          break;
        }
        const makePrimary: Action = { id: "primary", labelKey: "localModels.menu.makePrimary", streams: true, run: () => post("/setup-api/llamacpp/install", { scope: "local", activate: true }) };
        if (roles.llm == null) {
          // Not wired to anything: Enable is what "use as fallback" did.
          toggle = { id: "enable", labelKey: "localModels.menu.enable", streams: true, run: () => post("/setup-api/llamacpp/install", { scope: "local" }) };
          menu.push(makePrimary);
        } else {
          toggle = { id: "disable", labelKey: "localModels.menu.disable", destructive: true, run: () => post("/setup-api/local-ai", { action: "disable" }) };
          if (roles.llm === "primary") {
            menu.push({ id: "fallback", labelKey: "localModels.menu.useAsFallback", run: () => post("/setup-api/providers/default", { provider: "clawai" }) });
          } else {
            menu.push(makePrimary);
          }
        }
        // Not while Gemma is the model the box answers with: the route refuses
        // that (409 `in_use`), and the menu's "Use as fallback" is the step
        // that comes first. A button that can only be refused is a dead end —
        // and a button that is simply missing reads as "this cannot be
        // uninstalled", so it is shown greyed out, saying what to do first.
        uninstall = roles.llm === "primary"
          ? { ...removal("/setup-api/llamacpp/models?engine=1"), blockedKey: "localModels.uninstall.switchChatFirst" }
          : removal("/setup-api/llamacpp/models?engine=1");
        break;
      }
      case "tts": {
        if (entry.installed) {
          if (roles.tts === "primary") {
            menu.push({ id: "fallback", labelKey: "localModels.menu.useAsFallback", run: () => post("/setup-api/tts", { action: "select", choice: "auto" }) });
          } else {
            menu.push({ id: "primary", labelKey: "localModels.menu.makePrimary", run: () => post("/setup-api/tts", { action: "select", choice: "local" }) });
          }
          uninstall = removal("/setup-api/tts/install");
        } else {
          // The voice on the box is installed by install.sh's own step, started
          // as root and followed line by line — the same stream shape the Gemma
          // install answers with. Every edition: `step_openclaw_tts --kokoro`
          // installs the engine and registers it with whichever harness the box
          // runs (Hermes' `clawbox-local` provider included), and since the
          // update installs nothing this button is the only way in.
          install = { id: "install", labelKey: "localModels.menu.install", streams: true, run: () => post("/setup-api/tts/install", {}) };
        }
        break;
      }
      case "stt": {
        if (entry.installed) {
          if (roles.stt === "primary") {
            // Only while there is a cloud engine to fall back to — see sttCloudReady.
            if (sttCloudReady) {
              menu.push({ id: "fallback", labelKey: "localModels.menu.useAsFallback", run: () => post("/setup-api/stt", { primary: "cloud" }) });
            }
          } else {
            menu.push({ id: "primary", labelKey: "localModels.menu.makePrimary", run: () => post("/setup-api/stt", { primary: "local" }) });
          }
          uninstall = removal("/setup-api/whisper?scope=engine");
        } else {
          // The engine itself (faster-whisper and its unit); a size is picked
          // from the card under the row once it is here.
          install = { id: "install", labelKey: "localModels.menu.install", streams: true, run: () => post("/setup-api/whisper", { action: "install-engine" }) };
        }
        break;
      }
      case "embedding": {
        // An embedder somewhere else has nothing on this box to remove.
        if (isCloudEmbedding(entry)) break;
        if (entry.installed) uninstall = removal("/setup-api/embed/install");
        // A cloud VM offers no model on the box (TASK-3413): nothing to install.
        else if (!embedNotOffered) install = { id: "install", labelKey: "localModels.menu.install", streams: true, run: () => post("/setup-api/embed/install", {}) };
        break;
      }
    }
    return { install, toggle, uninstall, menu };
  };

  // The agent-model role belongs to the engine Local AI manages (llama.cpp);
  // Ollama serves extra models and is not the on-device provider row.
  const roleFor = (entry: LocalModelEntry): Role => {
    if (!entry.installed) return null;
    if (entry.kind === "llm" && entry.managedBy !== "localAi") return null;
    return roles[entry.kind] ?? null;
  };

  /**
   * The card an engine draws under its group — its settings beyond the four
   * verbs — and only while the engine is installed and not switched off. The
   * panel's own refresh is what every card reports a change to: a size
   * download writes something the row above describes, and a card that
   * updated only itself would leave the row claiming the old state until the
   * five-second poll came round.
   */
  const cardFor = (kind: Kind, entries: LocalModelEntry[]): React.ReactNode => {
    const engine = entries.find((e) => e.kind === kind);
    if (!engine || !usable(engine)) return null;
    if (kind === "stt") return <WhisperSizesCard onChanged={afterInstall} />;
    // Under the cloud's row too (TASK-2418): the row has nothing of this
    // box's to install or remove, but the models on this box are still
    // fetched here — a download that can only start once the index has moved
    // off the cloud left an owner on the cloud no way to get one ready. The
    // card says that switching onto it is Memory Shard's, and its "Use" waits
    // for that switch.
    if (kind === "embedding") return <EmbeddingModelCard onChanged={afterInstall} />;
    return null;
  };

  if (!snapshot) {
    return (
      <div className="max-w-2xl space-y-3" data-testid="local-ai-loading">
        {loadFailed && (
          <div role="alert" className="rounded-xl border border-amber-500/20 bg-amber-500/[0.06] px-4 py-3 text-sm text-amber-200" data-testid="local-ai-load-failed">
            {t("settings.localAi.loadFailed")}
          </div>
        )}
        {[0, 1, 2].map((i) => (
          <div key={i} className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--surface-card)] p-5 motion-safe:animate-pulse">
            <div className="h-3 w-40 rounded bg-white/[0.08]" />
            <div className="h-2 w-64 rounded bg-white/[0.06] mt-3" />
          </div>
        ))}
      </div>
    );
  }

  return (
    <div className="max-w-2xl space-y-4" data-testid="local-ai-panel">
      <p className="text-sm text-[var(--text-secondary)]">{t("localModels.intro")}</p>

      {error && (
        <div role="alert" className="rounded-xl border border-red-500/20 bg-red-500/[0.06] px-4 py-3 text-sm text-red-300">
          {error}
        </div>
      )}
      {/* Mounted in every state: a live region that appears along with its text
          announces a node insertion, which assistive tech may drop — and this
          sentence is the only thing saying the change landed. Chrome is
          conditional, the node is not.
          `sr-only` when empty, not "": this parent is `space-y-4`, whose
          `> * + *` gives an empty in-flow div a 1 rem margin AND another to the
          block after it — a permanent gap on every visit in the normal state.
          Out of flow it costs nothing, and the node and its text stay in the
          accessibility tree, which is the whole point of mounting it. */}
      <div
        role="status"
        aria-live="polite"
        data-testid="local-ai-notice"
        className={notice
          ? "rounded-xl border border-amber-500/20 bg-amber-500/[0.06] px-4 py-3 text-sm text-amber-200"
          : "sr-only"}
      >
        {notice ?? ""}
      </div>
      {snapshot.unavailable.length > 0 && (
        <div className="rounded-xl border border-amber-500/20 bg-amber-500/[0.06] px-4 py-3 text-sm text-amber-200" data-testid="local-ai-unavailable">
          {t("localModels.unavailable", { list: snapshot.unavailable.map((id) => unavailableName(id, t)).join(", ") })}
        </div>
      )}

      {/* Local-only mode is OpenClaw's fallback-chain machinery; Hermes has no
          equivalent, so the switch is not offered there. */}
      {edition !== "hermes" && roles.llm != null && (
        <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--surface-card)] px-4 py-3 flex items-center justify-between gap-4">
          <div className="min-w-0">
            <div className="text-sm font-semibold text-[var(--text-primary)]">{t("localModels.localOnly.title")}</div>
            <p className="text-xs text-[var(--text-secondary)] mt-0.5">{t("localModels.localOnly.hint")}</p>
          </div>
          <button
            type="button"
            role="switch"
            aria-label={t("localModels.localOnly.title")}
            aria-checked={!!localOnly}
            aria-busy={localOnly === null}
            disabled={localOnly === null}
            onClick={() => void toggleLocalOnly(!localOnly)}
            data-testid="local-ai-local-only"
            className={`relative inline-flex h-6 w-11 items-center rounded-full transition-colors cursor-pointer disabled:opacity-50 shrink-0 ${FOCUS_RING} focus-visible:outline-offset-2 ${
              localOnly ? "bg-[var(--coral-bright)]" : "bg-gray-600"
            }`}
          >
            <span className={`inline-block h-4 w-4 rounded-full bg-white transition-transform ${localOnly ? "translate-x-6" : "translate-x-1"}`} />
          </button>
        </div>
      )}

      {/* The owner's own OpenAI-compatible server as Local AI (TASK-2376), on
          both editions. */}
      <ExternalEngineCard onChanged={afterInstall} />

      {/* Each app's own key to the box's local model, its use, and Revoke (TASK-3509). */}
      <AppKeysCard />

      {GROUPS.map((group) => {
        const entries = snapshot.models.filter((m) => m.kind === group.kind);
        if (entries.length === 0) return null;
        const card = cardFor(group.kind, entries);
        return (
          <section key={group.kind} data-testid={`local-ai-group-${group.kind}`}>
            <h3 className="flex items-center gap-2 text-[10px] font-semibold text-[var(--text-muted)] uppercase tracking-widest mb-2 px-1">
              <span className="material-symbols-rounded text-[var(--coral-bright)]" style={{ fontSize: 16 }} aria-hidden="true">{group.icon}</span>
              {t(group.titleKey)}
            </h3>
            <ul className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--surface-card)] divide-y divide-white/[0.06]">
              {entries.map((entry) => {
                const role = roleFor(entry);
                const controls = controlsFor(entry);
                const actions = controls.menu;
                const busy = pending.has(entry.id);
                const disk = formatBytes(entry.diskBytes);
                const memory = formatBytes(entry.memoryBytes);
                const open = menuFor === entry.id;
                const name = rowText(t, "localModels.name", entry.nameCode, entry.params, entry.name);
                const runtime = rowText(t, "localModels.runtime", entry.runtimeCode, entry.params, entry.runtime);
                // On a cloud VM the memory row's "Set it up" would point at a
                // download the box refuses: it says why there is none instead.
                const detail = entry.kind === "embedding" && embedNotOffered && !isCloudEmbedding(entry)
                  ? t("localModels.embed.unavailable.cloudVm")
                  : rowText(t, "localModels.detail", entry.detailCode, entry.params, entry.detail);
                return (
                  <li key={entry.id} className="relative flex items-center gap-3 px-4 py-3" aria-busy={busy} data-testid={`local-model-${entry.id}`}>
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="text-sm font-semibold text-[var(--text-primary)]">{name}</span>
                        <span className={`text-[10px] px-2 py-0.5 rounded-full border ${RUN_TONE[entry.running]}`}>
                          {t(RUN_LABEL_KEY[entry.running])}
                        </span>
                        {role && (
                          <span
                            data-testid={`local-model-role-${entry.id}`}
                            className={`text-[10px] font-semibold uppercase tracking-wider px-2 py-0.5 rounded-full border ${
                              role === "primary"
                                ? "text-[var(--coral-bright)] border-[var(--coral-bright)]/40"
                                : "text-[var(--text-secondary)] border-white/15"
                            }`}
                          >
                            {t(role === "primary" ? "localModels.role.primary" : "localModels.role.fallback")}
                          </span>
                        )}
                      </div>
                      {/* Wraps rather than truncates: on a phone the memory
                          figure is the last thing on the line, and an ellipsis
                          there hid the one number the row carries. Secondary,
                          not muted: the figures must not be the dimmest text
                          in the row (muted fails AA on the card). */}
                      <p className="text-xs text-[var(--text-secondary)] mt-0.5 break-words">
                        {runtime}
                        {disk ? ` · ${t("localModels.disk", { size: disk })}` : ""}
                        {memory ? ` · ${t("localModels.memoryInUse", { size: memory })}` : ""}
                      </p>
                      <p className="text-xs text-[var(--text-secondary)] mt-1">{detail}</p>
                      {controls.uninstall?.blockedKey && (
                        <p
                          id={`local-model-blocked-${entry.id}`}
                          className="text-xs text-[var(--text-secondary)] mt-1"
                          data-testid={`local-model-blocked-${entry.id}`}
                        >
                          {t(controls.uninstall.blockedKey)}
                        </p>
                      )}
                      {busy && (entry.id in queuedRows || progress[entry.id]) && (
                        <p className="text-xs text-[var(--text-secondary)] mt-1 break-words" data-testid={`local-model-progress-${entry.id}`}>
                          {entry.id in queuedRows ? queuedLine(t, queuedRows[entry.id]) : progress[entry.id]}
                        </p>
                      )}
                      {busy && backgroundRows.has(entry.id) && (
                        <>
                          <p className="text-xs text-[var(--text-secondary)] mt-0.5" data-testid={`local-model-background-${entry.id}`}>
                            {t("backgroundTasks.closeHint")}
                          </p>
                          <BackgroundTaskInline
                            taskId={backgroundRows.get(entry.id) ?? null}
                            testId={`local-model-task-${entry.id}`}
                            showHeadline={false}
                            showHint={false}
                          />
                        </>
                      )}
                    </div>

                    {busy && (
                      <span className="material-symbols-rounded motion-safe:animate-spin text-[var(--text-secondary)]" style={{ fontSize: 18 }} aria-hidden="true">
                        progress_activity
                      </span>
                    )}

                    {/* The row's own verbs, then the role menu. aria-disabled
                        rather than disabled while the action runs, so a
                        keyboard user is not dropped to <body> for the seconds
                        it takes. */}
                    <div className="flex items-center gap-2 shrink-0 flex-wrap justify-end">
                      {entry.managedBy === "clawkeep" && (
                        // The index this row embeds for is managed in Memory
                        // Shard now; ClawKeep only keeps a card pointing there.
                        // Opening ClawKeep would cost the owner a second click
                        // to reach the thing they were sent to manage. On the
                        // standalone page there is no desktop to open a window
                        // into, so the button navigates there instead.
                        <button
                          type="button"
                          onClick={() => {
                            if (onStandaloneAppPage()) window.location.assign("/app/memory-shard");
                            else dispatchOpenApp("memory-shard");
                          }}
                          className={BUTTON}
                          data-testid={`local-model-manage-${entry.id}`}
                        >
                          {t("localModels.menu.manageInMemoryShard")}
                        </button>
                      )}
                      {controls.install && (
                        <button
                          type="button"
                          aria-disabled={busy}
                          onClick={() => { if (!busy && controls.install) void runAction(entry, controls.install); }}
                          className={`${PRIMARY_BUTTON} aria-disabled:opacity-50 aria-disabled:cursor-default`}
                          data-testid={`local-model-action-${entry.id}-install`}
                        >
                          {t(controls.install.labelKey)}
                        </button>
                      )}
                      {controls.toggle && (
                        <button
                          type="button"
                          aria-disabled={busy}
                          onClick={() => { if (!busy && controls.toggle) void runAction(entry, controls.toggle); }}
                          className={`${BUTTON} aria-disabled:opacity-50 aria-disabled:cursor-default`}
                          data-testid={`local-model-action-${entry.id}-${controls.toggle.id}`}
                        >
                          {t(controls.toggle.labelKey)}
                        </button>
                      )}
                      {controls.uninstall && (
                        <button
                          type="button"
                          aria-disabled={busy || !!controls.uninstall.blockedKey}
                          aria-describedby={controls.uninstall.blockedKey ? `local-model-blocked-${entry.id}` : undefined}
                          title={controls.uninstall.blockedKey ? t(controls.uninstall.blockedKey) : undefined}
                          onClick={() => {
                            if (!busy && controls.uninstall && !controls.uninstall.blockedKey) setConfirm({ entry, action: controls.uninstall });
                          }}
                          className={`${BUTTON} text-red-300 aria-disabled:opacity-50 aria-disabled:cursor-default`}
                          data-testid={`local-model-action-${entry.id}-uninstall`}
                        >
                          {t(controls.uninstall.labelKey)}
                        </button>
                      )}
                      {actions.length > 0 && (
                        <div className="relative shrink-0" ref={open ? menuRef : undefined}>
                          {/* aria-disabled, not disabled: the button keeps
                              focus through the seconds the action takes, so
                              a keyboard user is not dropped to <body>. */}
                          <button
                            type="button"
                            ref={(el) => {
                              if (el) triggerRefs.current.set(entry.id, el);
                              else triggerRefs.current.delete(entry.id);
                            }}
                            aria-label={t("localModels.menu.more", { name })}
                            aria-haspopup="menu"
                            aria-expanded={open}
                            aria-disabled={busy}
                            onClick={() => {
                              if (busy) return;
                              if (open) setMenuFor(null);
                              else openMenu(entry.id);
                            }}
                            data-testid={`local-model-menu-${entry.id}`}
                            className={`w-8 h-8 rounded-lg border border-white/10 text-[var(--text-secondary)] hover:bg-white/5 aria-disabled:opacity-50 aria-disabled:cursor-default flex items-center justify-center ${FOCUS_RING}`}
                          >
                            <span className="material-symbols-rounded" style={{ fontSize: 18 }} aria-hidden="true">more_horiz</span>
                          </button>
                          {open && (
                            <div
                              role="menu"
                              aria-label={t("localModels.menu.more", { name })}
                              onKeyDown={(e) => onMenuKeyDown(e, entry.id, actions.length)}
                              className="absolute right-0 top-9 z-20 min-w-[12rem] rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] shadow-2xl py-1"
                            >
                              {actions.map((action, i) => (
                                <button
                                  key={action.id}
                                  type="button"
                                  role="menuitem"
                                  tabIndex={i === focusedItem ? 0 : -1}
                                  onClick={() => void runAction(entry, action, "menu")}
                                  data-testid={`local-model-action-${entry.id}-${action.id}`}
                                  className={`w-full text-left px-3 py-2 text-sm hover:bg-white/[0.06] ${FOCUS_RING} focus-visible:-outline-offset-2 ${
                                    action.destructive ? "text-red-300" : "text-[var(--text-primary)]"
                                  }`}
                                >
                                  {t(action.labelKey)}
                                </button>
                              ))}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
            {card && <div className="mt-3">{card}</div>}
            {/* The owner's own speech server (TASK-2501 PR-D), whether or not
                Whisper is on the box: it is the engine a box without one
                transcribes with under the local-only AI lock. */}
            {group.kind === "stt" && <div className="mt-3"><SttEndpointCard onChanged={afterInstall} refreshSignal={sttVersion} /></div>}
          </section>
        );
      })}

      {confirm && (() => {
        const name = rowText(t, "localModels.name", confirm.entry.nameCode, confirm.entry.params, confirm.entry.name);
        const { entry, action } = confirm;
        return (
          <ConfirmDialog
            title={t("localModels.uninstall.title", { name })}
            body={(
              <div data-testid="local-ai-uninstall-dialog">
                <p>{t("localModels.uninstall.body", { name })}</p>
                {/* Gemma is the one model install.sh caches on every box, so a
                    removal here lasts until the next update — said before the
                    button, not discovered after it. */}
                {entry.id === "llamacpp" && (
                  <p className="mt-2" data-testid="local-ai-uninstall-gemma-note">{t("localModels.uninstall.gemmaNote")}</p>
                )}
              </div>
            )}
            confirmLabel={t("localModels.uninstall.confirm")}
            danger
            onCancel={() => setConfirm(null)}
            onConfirm={() => {
              setConfirm(null);
              void runAction(entry, action);
            }}
          />
        );
      })()}
      {realOnlyDialog}
    </div>
  );
}
