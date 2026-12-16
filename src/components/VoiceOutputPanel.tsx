"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useT } from "@/lib/i18n";
import { CLAWAI_PLAN_CHANGED_EVENT, VOICE_SETTINGS_CHANGED_EVENT } from "@/lib/ui-events";
import { refreshClawboxPlanNow } from "@/lib/use-clawbox-login";
import SpokenReplyPlayer from "@/components/SpokenReplyPlayer";
import type {
  VoiceChoice,
  VoiceEngine,
  VoiceEngineId,
  VoiceOutputStatus,
} from "@/lib/voice-output";
import { cloudVoicesFor, LOCAL_VOICES, SAMPLE_MAX_CHARS, sampleSentence, VOICE_LANGUAGES } from "@/lib/voice-catalog";
import { findRunningBackgroundTask, followBackgroundTask, notifyBackgroundTaskStarted, readTaskStream } from "@/lib/background-task-client";
import { KOKORO_INSTALL_KIND } from "@/lib/background-task-kinds";
import { BackgroundTaskInline } from "@/components/BackgroundTaskProgress";
import { useRealClawBoxOnly } from "@/components/RealClawBoxOnlyDialog";

/**
 * Settings → Voice: three dropdowns and a sentence to hear.
 *
 *  - Speak from: the cloud voice or the voice on this box. The gateway always
 *    falls through to the other one when the first cannot speak, so this is
 *    "which one goes first" — cloud-first is the `auto` choice the tts route
 *    has always written, box-first is `local`.
 *  - Language: which language the sample sentence comes in.
 *  - Voice: the engine's own list, read from the box.
 *  - Hear it: a text box with a sample sentence and a Play button that speaks
 *    THAT text with THAT engine and voice, through /setup-api/tts/sample.
 *
 * Everything the old panel said about primaries, fallbacks and check history is
 * gone from here on the owner's request; the Local AI tab still carries the
 * engines' state. The one line about the fallback that stays is the privacy
 * one: when the box's own voice goes first but the cloud is still behind it,
 * the text can still leave the box, and the owner who picked "This box"
 * believing otherwise is told so in one muted sentence.
 */

const ENGINE_ORDER: VoiceEngineId[] = ["local", "cloud"];

function isEngine(value: unknown): value is VoiceEngine {
  if (!value || typeof value !== "object") return false;
  const e = value as Record<string, unknown>;
  return ENGINE_ORDER.includes(e.id as VoiceEngineId) && typeof e.configured === "boolean";
}

function isDisclosure(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const d = value as Record<string, unknown>;
  return (d.kind === "uses-cloud" || d.kind === "may-use-cloud")
    && Array.isArray(d.providers) && d.providers.every((p) => typeof p === "string");
}

/**
 * Validate every field the render reads — and only those. A payload that
 * passes the envelope check and throws one render later would take the whole
 * Settings window down (TASK-398); a panel that cannot read the box keeps its
 * last good reading instead.
 */
/**
 * The tts route's answer: the status, plus the owner's switch for spoken
 * replies and the two switches under it — auto-play, and short spoken answers.
 */
export type VoiceStatusAnswer = VoiceOutputStatus & {
  autoReply?: boolean;
  autoPlayAll?: boolean;
  shortSpoken?: boolean;
  /** The box is still following a plan change (the tts route's `cloudPending`). */
  cloudPending?: boolean;
};

export function isVoiceStatus(value: unknown): value is VoiceStatusAnswer {
  if (!value || typeof value !== "object") return false;
  const s = value as Record<string, unknown>;
  if (!["auto", "local", "cloud"].includes(s.choice as string)) return false;
  // Optional: a status from before a switch existed still renders, with that
  // switch shown in its default position (off).
  if (s.autoReply != null && typeof s.autoReply !== "boolean") return false;
  if (s.autoPlayAll != null && typeof s.autoPlayAll !== "boolean") return false;
  if (s.shortSpoken != null && typeof s.shortSpoken !== "boolean") return false;
  if (!Array.isArray(s.engines) || !s.engines.every(isEngine)) return false;
  if (typeof s.drifted !== "boolean") return false;
  if (s.warning !== null && typeof s.warning !== "string") return false;
  // Optional: a status from before the notice was structured still renders,
  // with its English sentence.
  if (s.disclosure != null && !isDisclosure(s.disclosure)) return false;
  if (typeof s.language !== "string") return false;
  const voice = s.voice as Record<string, unknown> | undefined;
  if (!voice || typeof voice !== "object") return false;
  return ENGINE_ORDER.every((id) => typeof voice[id] === "string");
}

/**
 * The box says spoken replies ON CHANNELS are not part of this edition.
 *
 * This used to read a top-level `supportedOnEdition: false` and hide the WHOLE
 * panel behind a card. That was the wrong scope: speaking is not an OpenClaw
 * feature — Hermes has its own voice, and the box's engines, voices and sample
 * are answered on every edition. What genuinely needs the gateway is a spoken
 * reply on WhatsApp, Telegram or Discord, so that is the only thing the note
 * now claims, and it sits BESIDE the working controls instead of replacing
 * them. Read as its own field for the same reason as before: "no voice is
 * installed" and "this edition cannot speak on channels" are different answers.
 */
function channelsUnavailable(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const channels = (value as { channels?: unknown }).channels;
  if (!channels || typeof channels !== "object") return false;
  return (channels as { supportedOnEdition?: unknown }).supportedOnEdition === false;
}

/**
 * The box HAS channels and cannot speak on them in its own voice.
 *
 * A voice note is Opus and Kokoro speaks WAV, so the encoder — ffmpeg — is
 * what stands between the two. Without it every Telegram voice note is
 * answered by the CLOUD voice while this page, the Local AI tab and the
 * gateway's own status all say the box speaks for itself. That is the one
 * state in this feature nothing on the box could see, which is why it is said
 * in amber here rather than left to a line in the gateway log.
 *
 * Asked as its own question (`voiceNoteReady === false`, never a falsy test):
 * a status from a server that predates the field says nothing about ffmpeg,
 * and a warning invented out of `undefined` would be worse than silence.
 */
function channelVoiceNotesMissing(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const channels = (value as { channels?: unknown }).channels;
  if (!channels || typeof channels !== "object") return false;
  const c = channels as { supportedOnEdition?: unknown; voiceNoteReady?: unknown };
  return c.supportedOnEdition === true && c.voiceNoteReady === false;
}

/**
 * Wake the engine on the box, without waiting for it.
 *
 * The Kokoro server keeps the model on the GPU and stops itself after five
 * idle minutes; the first utterance after that pays a 13-19 s cold start. An
 * owner who has just picked "This box" is usually about to press Play, so the
 * model is asked for at the moment of the pick and is resident by then. Fire
 * and forget in both directions: a box with no engine of its own answers 409,
 * and that refusal must not colour a selection that worked.
 */
function warmLocalVoice() {
  void fetch("/setup-api/tts/warm", { method: "POST" }).catch(() => { /* the next utterance cold-starts */ });
}

/**
 * The refusal codes the tts routes answer with, and the key that says each in
 * the owner's language. A code not listed here (or a refusal from an older
 * server with no code at all) shows the box's English sentence instead — a
 * refusal must never be lost to a missing translation.
 */
const REFUSAL_KEYS: Record<string, string> = {
  local_memory: "settings.voice.error.localMemory",
  local_failed: "settings.voice.error.localFailed",
  local_timeout: "settings.voice.error.localTimeout",
  no_local_voice: "settings.voice.error.noLocalVoice",
  cloud_not_set_up: "settings.voice.error.cloudNotSetUp",
  cloud_no_answer: "settings.voice.error.cloudNoAnswer",
  cloud_refused: "settings.voice.error.cloudRefused",
  cloud_no_audio: "settings.voice.error.cloudNoAudio",
  busy: "settings.voice.error.busy",
  not_available: "settings.voice.error.notAvailable",
  no_voice: "settings.voice.error.noVoice",
  cannot_change: "settings.voice.error.cannotChange",
};

/** How long a local sample may take before the panel says the voice is warming up. */
const WARMING_AFTER_SECONDS = 3;

/**
 * How often the panel looks again while the box follows a plan change. On
 * OpenClaw that is a gateway restart to arm the cloud voice — 20-50 s on a
 * board — so a few reads cover it without a stream of them.
 */
const PLAN_FOLLOW_RECHECK_MS = 5_000;

/**
 * How long the panel waits for a write's answer before it stops waiting and
 * reads the box again. Every control is disabled while a write is out, so an
 * answer that is slow (a CLI fallback, a gateway still starting) or lost on
 * the way must not keep them disabled for as long as the tab stays open. A
 * voice change answers in a few seconds; this is the backstop, not the wait.
 */
const WRITE_ANSWER_MS = 15_000;

const CARD = "rounded-2xl border border-[var(--border-subtle)] bg-[var(--surface-card)] p-5";
const ROW = "flex items-center justify-between gap-4";
const SELECT = "min-w-[12rem] max-w-[60%] rounded-lg border border-white/10 bg-[var(--bg-elevated)] px-3 py-2 text-sm text-[var(--text-primary)] disabled:opacity-50";
const LABEL = "text-sm font-medium text-[var(--text-primary)]";
const MUTED = "text-xs text-[var(--text-muted)]";

export default function VoiceOutputPanel({ active }: { active: boolean }) {
  const { t } = useT();
  // A trial box (TASK-3232): the repair below installs the box's own voice,
  // so it opens "Available only on the real ClawBox" there instead.
  const realOnly = useRealClawBoxOnly();
  const [status, setStatus] = useState<VoiceStatusAnswer | null>(null);
  const [noChannelSpeech, setNoChannelSpeech] = useState(false);
  // Channels this box has, in a voice that is not its own — see
  // channelVoiceNotesMissing. `installing` counts the seconds, like the sample
  // player, because the repair is an apt transaction on an Orin.
  const [noVoiceNotes, setNoVoiceNotes] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [installFailed, setInstallFailed] = useState(false);
  const [installingFor, setInstallingFor] = useState(0);
  // The background task the repair follows (src/lib/background-tasks.ts), once
  // the stream's first line named it: what the inline progress is drawn from.
  const [installTaskId, setInstallTaskId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // The box settled on the default instead of the pick, and said so (the
  // tts route's `fallback`). Amber, not red: nothing is broken, the owner's
  // pick just could not be honoured, and the line says which voice speaks.
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<"post" | "play" | null>(null);
  // What the write in flight is for, so the wait can be named: "Saving…" for
  // the owner's own change, and a different line for the one the panel
  // starts by itself (the Auto reconcile below).
  const [writing, setWriting] = useState<"save" | "reconcile" | null>(null);
  const [speakingFor, setSpeakingFor] = useState(0);
  const [sample, setSample] = useState<string | null>(null);
  const [clipUrl, setClipUrl] = useState<string | null>(null);
  const [autoplayBlocked, setAutoplayBlocked] = useState(false);
  const playerRef = useRef<HTMLAudioElement | null>(null);
  const clipUrlRef = useRef<string | null>(null);
  // Counts the settings events that moved a switch (see the listener below).
  // A read that was in flight when one landed is OLDER than it — the event
  // is sent only once the box has taken the change — so `load` reads again
  // rather than put back a position the owner has just moved.
  const switchEventsRef = useRef(0);

  // Answers what it read, so a caller that CHANGED the box can publish the
  // refreshed facts (see installVoiceNotes); null whenever nothing readable
  // came back and the panel kept its last reading.
  const load = useCallback(async (): Promise<VoiceStatusAnswer | null> => {
    try {
      // Bounded: a read overtaken by an event is asked again, and only a
      // storm of events could overtake three in a row — then the panel keeps
      // the reading it has, which the events themselves keep current.
      for (let attempt = 0; attempt < 3; attempt++) {
        const eventsAtStart = switchEventsRef.current;
        const res = await fetch("/setup-api/tts", { cache: "no-store" });
        const data = await res.json();
        // Both pieces of state follow the same "keep the last good reading" rule.
        // Set before the guard, an error body — `res.ok` is never checked — would
        // read as `channelsUnavailable: false` and quietly clear a note the box
        // had already given us, while `status` correctly kept its last value.
        if (!isVoiceStatus(data)) return null;
        if (switchEventsRef.current !== eventsAtStart) continue;
        setNoChannelSpeech(channelsUnavailable(data));
        setNoVoiceNotes(channelVoiceNotesMissing(data));
        setStatus(data);
        return data;
      }
      return null;
    } catch {
      /* keep the last good reading rather than blanking the panel */
      return null;
    }
  }, []);

  useEffect(() => {
    if (!active) return;
    // The box's reading is external state the panel synchronises to, and
    // `load` sets it only once its fetch has answered — never in this tick.
    load();
    // And the plan behind it: the cloud voice comes with Max, and an account
    // upgraded on the portal is seen by the status poll. Asked now, so opening
    // Voice does not wait out the poll's interval to find the new plan.
    refreshClawboxPlanNow();
  }, [active, load]);

  /**
   * Follow the PLAN, not only the switches: when the poll records a new plan
   * the box starts following it (src/lib/clawai-plan-follow.ts), and while it
   * does — a gateway restart to arm the cloud voice, on OpenClaw — the box says
   * so (`cloudPending`) and the panel looks again until it is done. Before,
   * the panel read the box once per visit, and the cloud voice of a new Max
   * plan stayed "not available" on screen however long the owner waited.
   */
  useEffect(() => {
    if (!active) return;
    const onPlanChanged = () => void load();
    window.addEventListener(CLAWAI_PLAN_CHANGED_EVENT, onPlanChanged);
    return () => window.removeEventListener(CLAWAI_PLAN_CHANGED_EVENT, onPlanChanged);
  }, [active, load]);

  const followingPlan = status?.cloudPending === true;
  useEffect(() => {
    if (!active || !followingPlan) return;
    const timer = window.setInterval(() => void load(), PLAN_FOLLOW_RECHECK_MS);
    return () => window.clearInterval(timer);
  }, [active, followingPlan, load]);

  /**
   * Follow the switch when it is moved somewhere else.
   *
   * Nothing else writes it today — the chat composer's own toggle was taken
   * back out (TASK-782), so this panel is the one writer and the chat is the
   * one reader. The listener stays because the event is the contract between
   * them, not this panel's private business: a second Settings surface, a
   * phone on `/app/settings` beside a desktop, or the next writer to be added
   * would otherwise leave a tab showing the old position of a switch that had
   * already moved, and the next press here would write the stale value back.
   */
  useEffect(() => {
    const onChanged = (event: Event) => {
      const detail = (event as CustomEvent<{ autoReply?: unknown; autoPlayAll?: unknown; shortSpoken?: unknown }>).detail;
      // Each switch on its own: a writer that names only one (or an older
      // one that predates the others) must not move the rest.
      const moved: Partial<VoiceStatusAnswer> = {};
      if (typeof detail?.autoReply === "boolean") moved.autoReply = detail.autoReply;
      if (typeof detail?.autoPlayAll === "boolean") moved.autoPlayAll = detail.autoPlayAll;
      if (typeof detail?.shortSpoken === "boolean") moved.shortSpoken = detail.shortSpoken;
      if (Object.keys(moved).length === 0) return;
      switchEventsRef.current += 1;
      setStatus((prev) => (prev ? { ...prev, ...moved } : prev));
    };
    window.addEventListener(VOICE_SETTINGS_CHANGED_EVENT, onChanged);
    return () => window.removeEventListener(VOICE_SETTINGS_CHANGED_EVENT, onChanged);
  }, []);

  // Release the last clip's object URL when the panel goes away.
  useEffect(() => () => {
    if (clipUrlRef.current) URL.revokeObjectURL(clipUrlRef.current);
  }, []);

  /**
   * Start the clip the moment it arrives, and say so when the browser refuses.
   *
   * A browser may decline programmatic playback — Safari and every browser in
   * a stricter mode want the gesture and the sound in the same tick, and an
   * await for the audio breaks that. That refusal used to be the end of it:
   * the panel said "Could not play that here" and the owner had nothing to
   * press. The player below is rendered either way, so a refusal costs one
   * click on a real control rather than the feature.
   */
  useEffect(() => {
    if (!clipUrl) return;
    // Pre-2016 browsers and jsdom return nothing from play().
    const started = playerRef.current?.play();
    if (started && typeof started.catch === "function") {
      started.catch(() => setAutoplayBlocked(true));
    }
  }, [clipUrl]);

  // A sample on the box pays a full Kokoro cold start whenever kokoro-server
  // is off — 13-17 s measured on an Orin Nano — and "Speaking…" alone for
  // that long reads as a hang. Count the seconds, so the wait is visibly
  // progressing, and name the reason once it is clearly a cold start.
  // The counter is reset where the play request starts (see `play`), not
  // here: a synchronous setState in an effect body cascades a render.
  useEffect(() => {
    if (busy !== "play") return;
    const startedAt = Date.now();
    const timer = window.setInterval(() => setSpeakingFor(Math.floor((Date.now() - startedAt) / 1000)), 1000);
    return () => window.clearInterval(timer);
  }, [busy]);

  // Same counter for the ffmpeg repair below, and for the same reason: it is
  // an apt transaction on an Orin, minutes rather than seconds, and a button
  // that only says "Installing…" for that long reads as a button that failed.
  useEffect(() => {
    if (!installing) return;
    const startedAt = Date.now();
    const timer = window.setInterval(() => setInstallingFor(Math.floor((Date.now() - startedAt) / 1000)), 1000);
    return () => window.clearInterval(timer);
  }, [installing]);

  /**
   * Repair the channel voice, from the page that says it is broken.
   *
   * The work is install.sh's own `voice_kokoro_install` step — the same one the Local
   * AI tab's Kokoro install runs, which now asks apt for ffmpeg — started as
   * root through /setup-api/tts/install. The route STREAMS NDJSON: `status`
   * lines while it works, then one closing `success` or `error`. The lines are
   * not rendered here (a repair is one fact, not a build log), so the whole
   * body is read and only its last decision is kept; the panel then re-reads
   * the box, which is what makes the amber block disappear.
   *
   * The install is a background task of the server, so it runs on with
   * Settings closed; `follow` is a task already running, which a reopened tab
   * follows again (below) instead of showing the button as idle over it.
   */
  const installVoiceNotes = useCallback(async (follow?: string) => {
    setInstallingFor(0);
    setInstalling(true);
    setInstallFailed(false);
    try {
      const res = follow
        ? await followBackgroundTask(follow)
        : await fetch("/setup-api/tts/install", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{}",
        });
      // A refusal answers JSON, which the reader takes as its closing line.
      const outcome = await readTaskStream(res, () => {}, (taskId) => {
        setInstallTaskId(taskId);
        // The desktop's corner card asks at once rather than at its next poll.
        notifyBackgroundTaskStarted(taskId);
      });
      const ok = outcome.ok;
      setInstallFailed(!ok);
      const refreshed = await load();
      // This button INSTALLS the voice, so it changes the one fact the chat
      // uses to decide whether to ask for a reply's clip at all: a chat told
      // earlier that no engine was configured would have stayed silent until
      // the page was reloaded. Only on a real success, and only with what the
      // box answered afterwards — the same rule `post` follows below.
      if (ok && refreshed) {
        window.dispatchEvent(new CustomEvent(VOICE_SETTINGS_CHANGED_EVENT, {
          detail: {
            autoReply: refreshed.autoReply === true,
            autoPlayAll: refreshed.autoPlayAll === true,
            shortSpoken: refreshed.shortSpoken === true,
            engines: refreshed.engines,
          },
        }));
      }
    } catch {
      setInstallFailed(true);
    } finally {
      setInstalling(false);
      setInstallTaskId(null);
    }
  }, [load]);

  // RE-ATTACH: an install this tab (or the Local AI row) started before
  // Settings closed is followed again on the repair button. Once per mount.
  const attachedRef = useRef(false);
  useEffect(() => {
    if (attachedRef.current) return;
    let alive = true;
    void findRunningBackgroundTask([KOKORO_INSTALL_KIND]).then((task) => {
      if (!alive || !task || attachedRef.current) return;
      attachedRef.current = true;
      void installVoiceNotes(task.id);
    });
    return () => { alive = false; };
  }, [installVoiceNotes]);

  /**
   * A refusal in the owner's language when the box sent a code for it, its
   * own English sentence when it did not, and the caller's fallback when it
   * sent nothing readable at all.
   */
  const refusalText = useCallback((data: unknown, fallback: string): string => {
    const body = (data && typeof data === "object" ? data : {}) as Record<string, unknown>;
    const key = typeof body.code === "string" ? REFUSAL_KEYS[body.code] : undefined;
    if (key) {
      const params: Record<string, string | number> = {};
      for (const name of ["available", "needed", "status"]) {
        if (body[name] != null) params[name] = String(body[name]);
      }
      const text = t(key, params);
      return typeof body.reason === "string" ? `${text} (${body.reason})` : text;
    }
    return typeof body.error === "string" ? body.error : fallback;
  }, [t]);

  /**
   * Drop the clip. A sample made with one engine, voice and language sitting
   * under controls that now say another reads as a sample of the new ones —
   * and, if it was still playing, keeps speaking in the old voice through the
   * switch. The ref is cleared too, so the unmount cleanup cannot revoke it a
   * second time.
   */
  const clearClip = useCallback(() => {
    if (clipUrlRef.current) URL.revokeObjectURL(clipUrlRef.current);
    clipUrlRef.current = null;
    setClipUrl(null);
    setAutoplayBlocked(false);
  }, []);

  const post = useCallback(async (body: Record<string, unknown>, reason: "save" | "reconcile" = "save") => {
    setBusy("post");
    setWriting(reason);
    setError(null);
    setNotice(null);
    const answer = new AbortController();
    const giveUp = window.setTimeout(() => answer.abort(), WRITE_ANSWER_MS);
    try {
      const res = await fetch("/setup-api/tts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: answer.signal,
      });
      const data = await res.json().catch(() => ({}));
      if (answer.signal.aborted) return;
      if (!res.ok) {
        setError(refusalText(data, t("settings.voice.error.changeFailed")));
        return;
      }
      if (isVoiceStatus(data)) {
        setStatus(data);
        // The open chat decides per reply whether to ask for a clip at all —
        // from the switch AND from whether this box still has an engine to
        // speak with — so it hears about every write, not only about
        // `autoReply`. `select` and the ffmpeg repair are what install or
        // retire this box's voice, and a chat docked beside this page kept
        // showing the old answer until it was closed and reopened. The
        // auto-play and short-answer switches ride along for the same reason:
        // the chat reads them the moment the next reply lands, with no reopen
        // in between.
        window.dispatchEvent(new CustomEvent(VOICE_SETTINGS_CHANGED_EVENT, {
          detail: {
            autoReply: data.autoReply === true,
            autoPlayAll: data.autoPlayAll === true,
            shortSpoken: data.shortSpoken === true,
            engines: data.engines,
          },
        }));
      }
      if (data && typeof data === "object" && (data as { fallback?: unknown }).fallback) {
        setNotice(t("settings.voice.fallback"));
      }
    } catch {
      if (!answer.signal.aborted) setError(t("settings.voice.error.unreachable"));
    } finally {
      window.clearTimeout(giveUp);
      setBusy(null);
      setWriting(null);
      // The answer never came in time: the write may still land on the box,
      // so the controls come back with what the box says now, not the guess.
      if (answer.signal.aborted) void load();
    }
  }, [load, refusalText, t]);

  // Auto is a standing instruction, not a one-off write: if the engine it
  // resolves to is not the one the box is configured for, move the box rather
  // than telling the customer to click their own choice again. Once per mount,
  // so a write that does not clear the drift cannot become a loop.
  const reconciled = useRef(false);
  useEffect(() => {
    if (!active || !status || busy) return;
    if (status.choice !== "auto" || !status.drifted) return;
    if (reconciled.current) return;
    reconciled.current = true;
    void post({ action: "select", choice: "auto" }, "reconcile");
  }, [active, status, busy, post]);

  const play = useCallback(async (engine: VoiceEngineId, voice: string, text: string) => {
    setSpeakingFor(0);
    setBusy("play");
    setError(null);
    setAutoplayBlocked(false);
    try {
      const res = await fetch("/setup-api/tts/sample", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text, engine, voice }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        setError(refusalText(data, t("settings.voice.error.sampleHttp", { status: res.status })));
        return;
      }
      const blob = await res.blob();
      if (clipUrlRef.current) URL.revokeObjectURL(clipUrlRef.current);
      clipUrlRef.current = URL.createObjectURL(blob);
      setClipUrl(clipUrlRef.current);
    } catch (err) {
      // The reason, not a shrug: a request the network dropped and a browser
      // that would not hand over the bytes are different faults with
      // different fixes, and "could not play that here" named neither.
      setError(t("settings.voice.error.sampleFetch", { reason: err instanceof Error ? err.message : "unknown error" }));
    } finally {
      setBusy(null);
    }
  }, [refusalText, t]);

  if (!status) {
    return (
      <div className="max-w-2xl space-y-3" data-testid="voice-output-loading">
        {[0, 1].map(i => (
          <div key={i} className={`${CARD} animate-pulse`}>
            <div className="h-3 w-40 rounded bg-white/[0.08]" />
            <div className="h-2 w-64 rounded bg-white/[0.06] mt-3" />
          </div>
        ))}
      </div>
    );
  }

  const engineById = (id: VoiceEngineId) => status.engines.find(e => e.id === id) ?? null;
  /**
   * The engine that goes first. `cloud` (explicit, legacy) reads as
   * cloud-first; `auto` reads as whatever the box resolved it to, because on a
   * box with no cloud voice `auto` means "the local one" — and a select that
   * showed the disabled "not available" option as chosen, over a list of cloud
   * voices the box cannot speak with, would be describing a different box.
   */
  const source: VoiceEngineId =
    status.choice === "local" || (status.choice === "auto" && status.preferredEngine === "local") ? "local" : "cloud";
  const cloud = engineById("cloud");
  const local = engineById("local");
  const voice = status.voice[source];
  // Only the voices the configured cloud model accepts: tts-1 refuses two of
  // the eleven, and a dropdown entry that plays an error is not a voice.
  const voices = source === "local" ? LOCAL_VOICES : cloudVoicesFor(status.cloudModel);
  const text = sample ?? sampleSentence(status.language);
  const disabled = busy !== null;
  // An engine the box does not have cannot audition. `choice: "cloud"` is a
  // legacy value the panel still honours, so the source CAN be an engine
  // whose option is greyed out — and a Play that then asked the box to speak
  // with it only produced a refusal to read.
  const canSpeak = engineById(source)?.configured === true;
  // Auto-play has nothing to play, and short answers nothing to shorten,
  // while spoken replies are off.
  const spokenRepliesOn = status.autoReply === true;

  const optionLabel = (engine: VoiceEngine | null, nameKey: string, missingKey: string) =>
    engine?.configured ? t(nameKey) : `${t(nameKey)} — ${t(missingKey)}`;

  const chooseSource = (next: VoiceEngineId) => {
    const choice: VoiceChoice = next === "local" ? "local" : "auto";
    clearClip();
    // Ahead of the write, not after it: the write is the openclaw CLI's 8-12 s
    // cold start, and the model load this asks for runs in that time instead
    // of after the owner has already pressed Play.
    if (next === "local") warmLocalVoice();
    void post({ action: "select", choice });
  };

  return (
    <div className="max-w-2xl space-y-4" data-testid="voice-panel">
      {error && (
        <div role="alert" className="rounded-xl border border-red-500/20 bg-red-500/[0.06] px-4 py-3 text-sm text-red-300">
          {error}
        </div>
      )}
      {notice && (
        <div role="status" data-testid="voice-fallback-notice" className="rounded-xl border border-amber-500/20 bg-amber-500/[0.06] px-4 py-3 text-sm text-amber-200">
          {notice}
        </div>
      )}

      <div className={`${CARD} space-y-4`}>
        <div className={ROW}>
          <label htmlFor="voice-source" className={LABEL}>{t("settings.voice.speakFrom")}</label>
          <select
            id="voice-source"
            data-testid="voice-source"
            className={SELECT}
            value={source}
            disabled={disabled}
            onChange={(e) => chooseSource(e.target.value as VoiceEngineId)}
          >
            <option value="cloud" disabled={!cloud?.configured}>
              {optionLabel(
                cloud,
                "settings.voice.source.cloud",
                followingPlan ? "settings.voice.source.cloudPending" : "settings.voice.source.cloudMissing",
              )}
            </option>
            <option value="local" disabled={!local?.configured}>
              {optionLabel(local, "settings.voice.source.local", "settings.voice.source.localMissing")}
            </option>
          </select>
        </div>
        {/* The wait is the openclaw CLI's 8-12 s cold start per write. The
            select keeps showing the box's answer rather than an optimistic
            one — the route can refuse — so the wait is named instead. */}
        {busy === "post" && (
          <p role="status" aria-busy="true" className={MUTED} data-testid="voice-saving">
            {writing === "reconcile" ? t("settings.voice.restoringAuto") : t("settings.voice.saving")}
          </p>
        )}
        <div className={ROW}>
          <label htmlFor="voice-language" className={LABEL}>{t("settings.voice.language")}</label>
          <select
            id="voice-language"
            data-testid="voice-language"
            className={SELECT}
            value={status.language}
            disabled={disabled}
            onChange={(e) => {
              setSample(null);
              clearClip();
              void post({ action: "language", language: e.target.value });
            }}
          >
            {VOICE_LANGUAGES.map((l) => <option key={l.id} value={l.id}>{l.label}</option>)}
          </select>
        </div>

        <div className={ROW}>
          <label htmlFor="voice-voice" className={LABEL}>{t("settings.voice.voice")}</label>
          <select
            id="voice-voice"
            data-testid="voice-voice"
            className={SELECT}
            value={voice}
            disabled={disabled}
            onChange={(e) => {
              clearClip();
              void post({ action: "voice", engine: source, voice: e.target.value });
            }}
          >
            {voices.map((v) => <option key={v.id} value={v.id}>{t(v.labelKey)}</option>)}
          </select>
        </div>
        {source === "local" && status.language !== "en" && (
          <p className={MUTED} data-testid="voice-local-english-only">
            {t("settings.voice.localEnglishOnly")}
          </p>
        )}
      </div>

      <div className={`${CARD} space-y-3`}>
        <label htmlFor="voice-sample-text" className={LABEL}>{t("settings.voice.hearIt")}</label>
        <textarea
          id="voice-sample-text"
          data-testid="voice-sample-text"
          className="w-full rounded-lg border border-white/10 bg-[var(--bg-elevated)] px-3 py-2 text-sm text-[var(--text-primary)] resize-y min-h-[4.5rem]"
          maxLength={SAMPLE_MAX_CHARS}
          value={text}
          onChange={(e) => setSample(e.target.value)}
        />
        <div className="flex items-center justify-between gap-3">
          <span className={MUTED}>{text.length}/{SAMPLE_MAX_CHARS}</span>
          <button
            type="button"
            data-testid="voice-play"
            disabled={disabled || !canSpeak || !text.trim()}
            aria-busy={busy === "play"}
            onClick={() => { if (canSpeak) void play(source, voice, text); }}
            className="rounded-xl bg-[var(--coral-bright)] px-4 py-2 text-sm font-semibold text-white cursor-pointer disabled:opacity-50 shrink-0"
          >
            {busy === "play" ? t("settings.voice.speakingFor", { seconds: speakingFor }) : t("settings.voice.play")}
          </button>
        </div>
        {busy === "play" && source === "local" && speakingFor >= WARMING_AFTER_SECONDS && (
          <p role="status" className={MUTED} data-testid="voice-local-warming">
            {t("settings.voice.localWarming")}
          </p>
        )}

        {/* Keyed by the URL so each clip gets its own element — a reused one
            keeps the previous decode and will not start the new sound. */}
        {clipUrl && (
          <div className="space-y-1">
            {/* The same player a spoken reply gets in the chat — one
                component, so the two surfaces cannot drift into offering
                different controls for the same sound. `autoPlay` is this
                surface's alone: a sample is asked for, a reply is not.
                `playerRef` still reaches the element itself, because the
                autoplay-refused path calls play() on it directly. */}
            <SpokenReplyPlayer
              key={clipUrl}
              src={clipUrl}
              audioTestId="voice-sample-audio"
              label={t("settings.voice.sampleAudio")}
              downloadName="voice-sample.wav"
              autoPlay
              onAudioElement={(element) => { playerRef.current = element; }}
              onError={() => setError(t("settings.voice.error.playerFailed"))}
            />
            {autoplayBlocked && (
              <p className={MUTED} data-testid="voice-autoplay-blocked">
                {t("settings.voice.autoplayBlocked")}
              </p>
            )}
          </div>
        )}
      </div>

      {/* Spoken replies, and the ONLY control for them: the composer's speaker
          button was taken back out at the owner's word (TASK-782). Off by
          default. The gateway answers the channels (`tts.auto: "inbound"`);
          in the desktop chat the reply's clip is made on the box on every
          harness — asked for by the chat on OpenClaw, attached by the chat
          route on Hermes — so a typed question's reply has a player here too
          and a spoken one plays on its own. The hint says exactly that, which
          is why it is not the one-line label it looks like it could be. */}
      <div className={`${CARD} space-y-4`}>
        <div className={ROW}>
          <div className="min-w-0">
            <label htmlFor="voice-auto-reply" className={LABEL}>{t("settings.voice.autoReply")}</label>
            <p className={`${MUTED} mt-0.5`}>{t("settings.voice.autoReplyHint")}</p>
          </div>
          <button
            id="voice-auto-reply"
            type="button"
            role="switch"
            aria-checked={status.autoReply === true}
            disabled={disabled}
            onClick={() => void post({ action: "autoReply", enabled: status.autoReply !== true })}
            data-testid="voice-auto-reply"
            className={`relative inline-flex h-6 w-11 items-center rounded-full transition-colors cursor-pointer disabled:opacity-50 shrink-0 ${
              status.autoReply === true ? "bg-[var(--coral-bright)]" : "bg-gray-600"
            }`}
          >
            <span className={`inline-block h-4 w-4 rounded-full bg-white transition-transform ${status.autoReply === true ? "translate-x-6" : "translate-x-1"}`} />
          </button>
        </div>

        {/* Auto-play, under the switch it depends on and in the same card.
            That a typed question's reply waits on its player is the DEFAULT,
            not a rule: on, the chat plays it the moment it exists, exactly
            as it plays a spoken question's. With spoken replies off there is
            no clip to play, so the switch is greyed out and says why — and
            keeps its position, so turning spoken replies back on brings the
            owner's choice back with it. */}
        <div className={`${ROW} border-t border-[var(--border-subtle)] pt-4`} data-testid="voice-auto-play-all-row">
          <div className="min-w-0">
            <label
              htmlFor="voice-auto-play-all"
              className={`${LABEL} ${spokenRepliesOn ? "" : "opacity-60"}`}
            >
              {t("settings.voice.autoPlayAll")}
            </label>
            <p id="voice-auto-play-all-hint" className={`${MUTED} mt-0.5`} data-testid="voice-auto-play-all-hint">
              {spokenRepliesOn ? t("settings.voice.autoPlayAllHint") : t("settings.voice.autoPlayAllNeedsSpokenReplies")}
            </p>
          </div>
          <button
            id="voice-auto-play-all"
            type="button"
            role="switch"
            aria-checked={status.autoPlayAll === true}
            aria-describedby="voice-auto-play-all-hint"
            disabled={disabled || !spokenRepliesOn}
            onClick={() => void post({ action: "autoPlayAll", enabled: status.autoPlayAll !== true })}
            data-testid="voice-auto-play-all"
            className={`relative inline-flex h-6 w-11 items-center rounded-full transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed shrink-0 ${
              status.autoPlayAll === true ? "bg-[var(--coral-bright)]" : "bg-gray-600"
            }`}
          >
            <span className={`inline-block h-4 w-4 rounded-full bg-white transition-transform ${status.autoPlayAll === true ? "translate-x-6" : "translate-x-1"}`} />
          </button>
        </div>

        {/* Short spoken answers, the third switch on spoken replies. Off by
            default, and off means exactly what the voice did before it
            existed: the whole reply is spoken. On, the voice says only the
            main answer, so it starts sooner; the written reply in the chat
            keeps every word either way. Greyed out under the same rule as
            auto-play, and for the same reason — with spoken replies off there
            is nothing spoken to shorten — keeping its position meanwhile. */}
        <div className={`${ROW} border-t border-[var(--border-subtle)] pt-4`} data-testid="voice-short-spoken-row">
          <div className="min-w-0">
            <label
              htmlFor="voice-short-spoken"
              className={`${LABEL} ${spokenRepliesOn ? "" : "opacity-60"}`}
            >
              {t("settings.voice.shortSpoken")}
            </label>
            <p id="voice-short-spoken-hint" className={`${MUTED} mt-0.5`} data-testid="voice-short-spoken-hint">
              {spokenRepliesOn ? t("settings.voice.shortSpokenHint") : t("settings.voice.autoPlayAllNeedsSpokenReplies")}
            </p>
          </div>
          <button
            id="voice-short-spoken"
            type="button"
            role="switch"
            aria-checked={status.shortSpoken === true}
            aria-describedby="voice-short-spoken-hint"
            disabled={disabled || !spokenRepliesOn}
            onClick={() => void post({ action: "shortSpoken", enabled: status.shortSpoken !== true })}
            data-testid="voice-short-spoken"
            className={`relative inline-flex h-6 w-11 items-center rounded-full transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed shrink-0 ${
              status.shortSpoken === true ? "bg-[var(--coral-bright)]" : "bg-gray-600"
            }`}
          >
            <span className={`inline-block h-4 w-4 rounded-full bg-white transition-transform ${status.shortSpoken === true ? "translate-x-6" : "translate-x-1"}`} />
          </button>
        </div>
      </div>

      {/* Which VOICE the channels will use, when the box's own cannot reach
          them. Under the switch it qualifies, and only while that switch is on
          — with spoken replies off nothing speaks on a channel at all, and an
          amber line about the voice of a reply that is never made is noise.
          The button repairs it from here, because a shipped box whose Kokoro
          is already installed has no other route to the fix: the Local AI
          tab's Install only appears on a Kokoro that is missing. */}
      {noVoiceNotes && status.autoReply === true && (
        <div
          role="status"
          data-testid="voice-channel-voice-notes"
          className="rounded-xl border border-amber-500/20 bg-amber-500/[0.06] px-4 py-3 text-sm text-amber-200 space-y-2"
        >
          <p>{t("settings.voice.channelVoiceNotes")}</p>
          {installFailed && (
            <p data-testid="voice-channel-voice-notes-failed">{t("settings.voice.channelVoiceNotesFailed")}</p>
          )}
          <button
            type="button"
            data-testid="voice-channel-voice-notes-fix"
            disabled={installing}
            aria-busy={installing}
            onClick={() => { if (!realOnly.gate("localAi")) void installVoiceNotes(); }}
            className="rounded-lg border border-amber-500/30 px-3 py-1.5 text-xs font-semibold text-amber-100 cursor-pointer disabled:opacity-50"
          >
            {installing
              ? t("settings.voice.channelVoiceNotesInstalling", { seconds: installingFor })
              : t("settings.voice.channelVoiceNotesFix")}
          </button>
          {installing && installTaskId && (
            <BackgroundTaskInline taskId={installTaskId} testId="voice-channel-voice-notes-task" />
          )}
        </div>
      )}

      {/* The one half of speech that really is the gateway's. Said once, at the
          bottom, so the controls above are not framed as unavailable: this box
          speaks in its own chat perfectly well. */}
      {noChannelSpeech && (
        <div className={`${CARD} space-y-2`} data-testid="voice-channels-unavailable">
          <div className="flex items-center gap-2">
            <span className="material-symbols-rounded text-[var(--text-muted)]" style={{ fontSize: 22 }} aria-hidden="true">
              voice_over_off
            </span>
            <h3 className="font-semibold text-[var(--text-primary)]">{t("settings.voice.channelsUnavailable.title")}</h3>
          </div>
          <p className="text-sm text-[var(--text-secondary)] leading-relaxed">
            {t("settings.voice.channelsUnavailable.body")}
          </p>
        </div>
      )}
      {realOnly.dialog}
    </div>
  );
}
