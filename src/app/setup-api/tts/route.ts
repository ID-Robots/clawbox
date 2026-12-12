export const dynamic = "force-dynamic";

import { NextResponse } from "next/server";
import { cloudAiLockedResponse, isCloudAiLocked } from "@/lib/ai-cloud-lock";
import { get as readPreference } from "@/lib/config-store";
import { getActiveHarness } from "@/lib/harness";
import {
  readHermesVoice,
  restoreHermesProviderId,
  writeHermesCloudVoice,
  HermesTtsWriteError,
} from "@/lib/hermes-tts";
import { ffmpegPresent } from "@/lib/local-models";
import { openclawIsAbsent, runOpenclawConfigSet } from "@/lib/openclaw-config";
import {
  probeBox,
  readVoiceConfig,
  ttsConfigHome,
  writeActiveVoiceProvider,
  VoiceProviderUnavailableError,
  type ActiveHarness,
} from "@/lib/voice-box";
import {
  buildVoiceOutputStatus,
  cloudSpeechTarget,
  isVoiceChoice,
  providerIdForChoice,
  selectionError,
  type VoiceChoice,
  type VoiceOutputState,
  type VoiceOutputStatus,
} from "@/lib/voice-output";
import { readLocalVoice, readVoiceState, writeLocalVoice, writeVoiceState } from "@/lib/voice-output-store";
import { isCloudVoice, isCloudVoiceFor, isLocalVoice, isVoiceLanguage } from "@/lib/voice-catalog";
import { createSerialLock } from "@/lib/serial-lock";
import { wireLocalVoice } from "@/lib/voice-local-wiring";
import {
  getVoiceAutoPlayAll,
  getVoiceAutoReply,
  getVoiceShortSpoken,
  setVoiceAutoPlayAll,
  setVoiceAutoReply,
  setVoiceShortSpoken,
  ttsAutoModeFor,
  withVoiceAutoReplyLock,
} from "@/lib/voice-reply";
import { clearOwnerChoice, noteOwnerChoice, readChoiceSource, restoreChoiceSource } from "@/lib/clawai-cloud-choice";
import { hasPersonSession } from "@/lib/owner-session";
import { sessionIdentity } from "@/lib/route-auth";
import { isSameOriginRequest } from "@/lib/same-origin";
import { logSafe } from "@/lib/log-safe";
import { clawaiPlanFollowPending, followClawaiPlanOnRecord } from "@/lib/clawai-plan-follow";

/**
 * GET  /setup-api/tts            → who speaks for this box
 * POST /setup-api/tts {select}   → pick Auto / On this box / ClawBox cloud
 * POST /setup-api/tts {voice}    → which voice an engine speaks with
 * POST /setup-api/tts {language} → the sample sentence's language on the Voice tab
 * POST /setup-api/tts {autoReply}   → spoken replies on or off (owner only)
 * POST /setup-api/tts {autoPlayAll} → whether every spoken reply in the chat
 *                                     plays by itself (owner only)
 * POST /setup-api/tts {shortSpoken} → whether the chat speaks only a reply's
 *                                     short answer (owner only)
 *
 * GET touches only the filesystem. The openclaw CLI costs 8-12 s of cold start
 * on an Orin Nano (see runOpenclawConfigSet's note), which is fine for an
 * explicit button and completely wrong for a panel the customer just opened.
 *
 * Every refusal carries a stable `code` beside its English `error`, so the
 * Voice tab can say it in the owner's language; the sentence stays for the
 * callers (and tests) that read it.
 */

const NO_STORE = { "Cache-Control": "no-store" };

/**
 * The things POST does, as a list rather than a chain of `!==`.
 *
 * The value the handler uses is SELECTED OUT OF THIS ARRAY, not the body's copy
 * of one of these words. Both spell the same things and no request can
 * tell them apart — but the failure line below names the action, and a string
 * read off `request.json()` is what CodeQL reports as `js/log-injection`
 * (TASK-723). A value that came out of a literal array is not the request's
 * string at all, and that IS a barrier the query accepts: measured against the
 * query itself (TASK-742), `action` appears in no reported flow on this route.
 * The alert that stayed open on beta after that change (#464) was never about
 * this half — it ends at the `err` argument of the same `console.warn` — so it
 * is not evidence against the array, and the comment at that line owns it.
 *
 * `logSafe` alone is not a barrier that query recognises (the note in
 * ai-models/configure/route.ts says so, and it is right); `JSON.stringify` is.
 */
const ACTIONS = ["select", "voice", "language", "autoReply", "autoPlayAll", "shortSpoken"] as const;

/**
 * The owner's own switches: whether the box answers with a voice at all,
 * whether the chat plays every such answer by itself, and whether it speaks
 * only the short answer. See the gate in POST.
 */
const OWNER_ONLY_ACTIONS: ReadonlySet<(typeof ACTIONS)[number]> = new Set(["autoReply", "autoPlayAll", "shortSpoken"]);

/**
 * How long a speech write on OpenClaw waits for the running gateway to APPLY it.
 *
 * `config.patch` writes openclaw.json at once, but it answers only after the
 * gateway has applied the change. Every `tts.*` key is applied with a reload of
 * EVERY channel, and the core defers that reload until each agent run, reply
 * and request in flight has finished — up to 300 s. On a busy box the voice was
 * on disk at once and the answer came 331 s later, while the panel sat on
 * "Saving…" (TASK-2882). Nothing here needs that reload: the status and the
 * sample read the file, and the channels take the voice when the gateway
 * reloads them. So the write waits a few seconds and the file decides.
 */
const SPEECH_WRITE = { gatewayApplyWaitMs: 3_000 };

function refuse(error: string, code: string, status: number) {
  return NextResponse.json({ error, code }, { status, headers: NO_STORE });
}

/**
 * The sample language until the owner picks one is the desktop's own: a
 * German owner opening the tab should read a German sample, not set the
 * language twice. Read here, never persisted — only `{language}` writes a
 * pick — so changing the UI language later still moves the sample with it.
 */
async function withUiLanguage(state: VoiceOutputState): Promise<VoiceOutputState> {
  if (state.language) return state;
  const ui = await readPreference("pref:ui_language").catch(() => null);
  return isVoiceLanguage(ui) ? { ...state, language: ui } : state;
}

/**
 * The half of speech that really is OpenClaw's.
 *
 * A spoken reply in WhatsApp, Telegram or Discord is the GATEWAY speaking on
 * a channel, and a Hermes box has no gateway and no channels. That is a fact
 * about one half of the feature, not a reason to refuse the whole route — the
 * Voice tab itself (which engine speaks, in which voice, and the sample) is
 * answered on every edition. Exactly the shape /setup-api/stt already uses for
 * the other direction of speech, whose comment has claimed "Same shape
 * /setup-api/tts answers with" since before it was true.
 */
const CHANNELS_UNSUPPORTED = {
  supportedOnEdition: false,
  error: "Spoken replies on channels are an OpenClaw feature and are not part of this edition.",
} as const;

/**
 * Whether the box's CHANNEL replies can be spoken.
 *
 * Keyed on the ACTIVE harness, like every write on this route, and not on the
 * edition. `openclawIsAbsent()` is only ever true for the `hermes` SKU, so on
 * a licensed DUAL box switched to Hermes it said channels work — while every
 * setting on this page was being written into Hermes' config, which serves no
 * channel at all. The panel would have confirmed a voice change that the
 * WhatsApp and Telegram replies never took.
 *
 * `voiceNoteReady` is a second fact, and it is about THIS box rather than the
 * edition: a voice note is Opus, the encoder is ffmpeg, and without it every
 * spoken channel reply comes from the cloud voice however clearly the rest of
 * this page says the box speaks for itself (see `ffmpegPresent`). Reported
 * beside `supportedOnEdition` rather than folded into it, because "this
 * edition has no channels" and "this box cannot encode a voice note" are
 * different answers with different fixes.
 */
async function channelsSpeak(harness: ActiveHarness) {
  return harness === "openclaw" && !openclawIsAbsent()
    ? { supportedOnEdition: true as const, voiceNoteReady: await ffmpegPresent() }
    : CHANNELS_UNSUPPORTED;
}

type VoiceStatusBody = VoiceOutputStatus & {
  channels: typeof CHANNELS_UNSUPPORTED | { supportedOnEdition: true; voiceNoteReady: boolean };
  /** The owner's switch for spoken replies (src/lib/voice-reply.ts). */
  autoReply: boolean;
  /**
   * The owner's second switch: the chat plays a typed question's reply by
   * itself too. Stored on its own, so it keeps its position while spoken
   * replies are off — when it does nothing.
   */
  autoPlayAll: boolean;
  /**
   * The owner's third switch: the chat speaks only a reply's short answer,
   * while the written reply stays whole. Stored on its own for the same
   * reason as the one above.
   */
  shortSpoken: boolean;
  /**
   * A ClawBox AI plan change is still being followed (`@/lib/clawai-plan-follow`):
   * on OpenClaw the gateway may be restarting to arm the cloud voice of a new
   * Max plan. Present only while true, so the panel says "setting up" rather
   * than "not available" and looks again.
   */
  cloudPending?: true;
};

async function status(): Promise<VoiceStatusBody> {
  const harness = await getActiveHarness();
  const [{ config, probe }, state, localVoice, autoReply, autoPlayAll, shortSpoken] = await Promise.all([
    probeBox(harness),
    readVoiceState().then(withUiLanguage),
    readLocalVoice(),
    getVoiceAutoReply(),
    getVoiceAutoPlayAll(),
    getVoiceShortSpoken(),
  ]);
  return {
    ...buildVoiceOutputStatus(config, probe, state, localVoice),
    channels: await channelsSpeak(harness),
    autoReply,
    autoPlayAll,
    shortSpoken,
    ...(clawaiPlanFollowPending() ? { cloudPending: true as const } : {}),
  };
}

/**
 * The switch for spoken replies. The gateway's mode first, then the store:
 * a failed CLI write must leave the stored switch describing what the box
 * still does. The boot repair (ensureVoiceAutoReplyMode) never overwrites
 * a mode that is present, so the two are brought into step here and
 * nowhere else. Only the gateway has channels to answer with a voice, so
 * only a box running OpenClaw gets the mode written; the desktop chat's
 * half of the switch works on every harness.
 */
async function handleAutoReply(enabled: unknown) {
  if (typeof enabled !== "boolean") {
    return refuse("Say whether spoken replies are on or off.", "bad_request", 400);
  }
  // Under the claim's lock too: a trial's first write never lands over this answer.
  await withVoiceAutoReplyLock(async () => {
    if ((await getActiveHarness()) === "openclaw" && !openclawIsAbsent()) {
      await runOpenclawConfigSet([`${await ttsConfigHome()}.auto`, ttsAutoModeFor(enabled)], SPEECH_WRITE);
    }
    await setVoiceAutoReply(enabled);
  });
  return NextResponse.json(await status(), { headers: NO_STORE });
}

/**
 * Whether the desktop chat plays every spoken reply by itself, a typed
 * question's included. The chat's business alone: the gateway's `tts.auto`
 * stays `inbound`, because a typed question on a channel still gets a typed
 * answer, so nothing is written outside the config store and every harness
 * takes the same path.
 */
async function handleAutoPlayAll(enabled: unknown) {
  if (typeof enabled !== "boolean") {
    return refuse("Say whether every spoken reply plays by itself.", "bad_request", 400);
  }
  await setVoiceAutoPlayAll(enabled);
  return NextResponse.json(await status(), { headers: NO_STORE });
}

/**
 * Whether the desktop chat speaks only a reply's short answer. The chat's
 * business alone, exactly like the auto-play switch above: a channel's spoken
 * reply is the gateway's, so nothing is written outside the config store and
 * every harness takes the same path.
 */
async function handleShortSpoken(enabled: unknown) {
  if (typeof enabled !== "boolean") {
    return refuse("Say whether spoken replies are short or whole.", "bad_request", 400);
  }
  await setVoiceShortSpoken(enabled);
  return NextResponse.json(await status(), { headers: NO_STORE });
}

/*
 * Every write below goes to the harness that will actually SPEAK — the
 * openclaw CLI (`config set tts.provider`, `…providers.<cloud>.voice`;
 * OpenClaw 2 moved the block from messages.tts to a top-level tts object and
 * the readers in voice-output.ts accept both homes), or `hermes config set
 * tts.*` on a box running Hermes (see lib/hermes-tts.ts).
 *
 * Keyed on the ACTIVE harness rather than on "is the openclaw binary here",
 * which is what makes the dual SKU come out right: a dual box switched to
 * Hermes has an openclaw binary AND speaks through Hermes, so a write chosen
 * by the binary's presence would land in the config of the harness that is
 * not talking.
 */
export async function GET(request?: Request) {
  // Detached: the answer already reads the voice through the plan on record;
  // this only brings the gateway's own file round to it, once per plan — for
  // the owner and the box's own agent, never on another user's read.
  void sessionIdentity(request)
    .then((who) => (who && !who.isOwner ? undefined : followClawaiPlanOnRecord()))
    .catch(() => {});
  try {
    return NextResponse.json(await status(), { headers: NO_STORE });
  } catch (err) {
    console.warn("[setup-api/tts] could not read voice status:", err);
    return NextResponse.json({ error: "Could not read the voice settings." }, { status: 500 });
  }
}

/**
 * One writer of the voice state at a time.
 *
 * Both mutations below are "read the state, change a field, write it back",
 * and two of them can land together — two tabs, or a language pick while a
 * selection's 8-12 s CLI call is still running. Each would read the same base
 * and the second write would drop the first. Only the read-modify-write is
 * held; the openclaw CLI call stays outside it.
 */
const withVoiceState = createSerialLock();

/**
 * Which voice an engine speaks with.
 *
 * The on-device voice is the file the local script reads, so the next
 * utterance uses it with no restart — and it needs no harness branch, because
 * both harnesses run that same script. The cloud voice is the harness's own
 * per-provider key: OpenClaw's `providers.<cloud>.voice`, or Hermes'
 * `tts.openai.voice`. Both are validated against the catalogue the engine
 * accepts, so an unknown id is refused here instead of failing at speech time.
 */
async function handleVoice(engine: unknown, voice: unknown) {
  const harness = await getActiveHarness();
  if (engine === "local") {
    if (!isLocalVoice(voice)) {
      return refuse("That voice is not on this box.", "unknown_voice", 400);
    }
    // Edition-agnostic on purpose: `clawbox-tts.sh` reads this file on every
    // utterance and both harnesses run that same script, so the on-device
    // voice needs no harness branch at all.
    await writeLocalVoice(voice);
  } else if (engine === "cloud") {
    if (!isCloudVoice(voice)) {
      return refuse("The cloud voice does not have that voice.", "unknown_voice", 400);
    }
    const target = cloudSpeechTarget(await readVoiceConfig(harness));
    if (!target) {
      return refuse("That voice is not available on this box.", "not_available", 409);
    }
    // A voice some model has is not a voice THIS model has: tts-1 refuses
    // ballad and verse at speech time, which would be a saved setting that
    // never speaks.
    if (!isCloudVoiceFor(target.model, voice)) {
      return refuse(`The cloud voice's model (${target.model}) does not have that voice.`, "unknown_voice", 400);
    }
    if (harness === "hermes") {
      // Hermes' own per-provider key. Same catalogue on both editions: the
      // OpenAI-compatible slot takes the same voice names OpenClaw writes, so
      // the ids map one to one and no translation table is needed.
      await writeHermesCloudVoice(voice);
    } else {
      // The DETECTED home, not a hardcoded one: writing top-level tts.* while
      // the providers still live under the legacy messages.tts would split the
      // voice from its provider definition (and the readers prefer the
      // top-level home). ttsConfigHome() keys off the same signal the readers
      // use — where the providers actually are.
      await runOpenclawConfigSet([`${await ttsConfigHome()}.providers.${target.providerId}.voice`, voice], SPEECH_WRITE);
    }
  } else {
    return refuse("Pick the voice on this box or the cloud voice.", "unknown_engine", 400);
  }
  return NextResponse.json(await status(), { headers: NO_STORE });
}

async function handleLanguage(language: unknown) {
  if (!isVoiceLanguage(language)) {
    return refuse("That language is not offered.", "unknown_language", 400);
  }
  await withVoiceState(async () => {
    await writeVoiceState({ ...(await readVoiceState()), language });
  });
  return NextResponse.json(await status(), { headers: NO_STORE });
}

/**
 * Write the harness's selection, and turn a refusal into this route's answer.
 *
 * The write itself is `writeActiveVoiceProvider` in `@/lib/voice-box`, shared
 * with the cloud-defaults applier so the two cannot branch on the harness
 * differently. A refusal here must not be swallowed: a box left pointing at a
 * provider whose credential never landed answers every utterance with a 401,
 * which reads as "the voice is broken" rather than "it was never configured".
 */
async function selectProvider(
  harness: ActiveHarness,
  before: VoiceOutputStatus,
  providerId: string,
): Promise<Response | null> {
  try {
    await writeActiveVoiceProvider(harness, before.engines, providerId, SPEECH_WRITE);
  } catch (err) {
    if (err instanceof VoiceProviderUnavailableError) {
      return refuse(err.message, err.code, 409);
    }
    throw err;
  }
  return null;
}

/**
 * Why a pick of the box's own voice could not be honoured, for the answer.
 * `not_wired` is an installed engine whose provider entry could not be
 * written; `not_installed` is no engine at all.
 */
type LocalFallbackReason = "not_installed" | "not_wired";

/**
 * Settle on Auto — the default — and say so, instead of refusing.
 *
 * The owner asked for a pick the box cannot honour to fall back to the
 * default rather than end in a red error: the box keeps speaking with
 * whatever it has, the stored choice says Auto (so nothing reads back a pick
 * that never speaks), and the answer carries `fallback` so the panel can say
 * in one amber line what happened and why.
 */
async function settleOnAuto(
  harness: ActiveHarness,
  before: VoiceOutputStatus,
  requested: VoiceChoice,
  reason: LocalFallbackReason,
) {
  const providerId = providerIdForChoice("auto", before.engines);
  if (providerId && providerId !== before.activeProviderId) {
    const refused = await selectProvider(harness, before, providerId);
    if (refused) return refused;
  }
  await withVoiceState(async () => {
    await writeVoiceState({ ...(await readVoiceState()), choice: "auto" });
  });
  // The pick was NOT honoured, so it is not an owner choice to remember: the
  // box settled on Auto, and Auto is the automatic default's to move.
  await releaseVoiceToDefault();
  return NextResponse.json({ ...(await status()), fallback: { requested, reason } }, { headers: NO_STORE });
}

/**
 * Hand speech-out back to the automatic ClawBox AI cloud default — Auto and the
 * cloud, the two picks that are not a pin.
 *
 * See the call site: the write has landed, so this may not fail the answer. A
 * local pick goes through {@link pinVoiceToOwner} instead, ahead of the change
 * rather than after it, because losing THAT mark loses the decision.
 */
async function releaseVoiceToDefault(): Promise<void> {
  try {
    await clearOwnerChoice("tts");
  } catch (err) {
    console.warn("[setup-api/tts] could not record who chose the voice:", err instanceof Error ? err.message : err);
  }
}

/**
 * Mark the box's own voice as the OWNER's pick, before the pick is acted on.
 *
 * Why ahead, and why this one is allowed to fail the request when
 * `recordVoiceChoiceSource` is not. The two directions are not symmetrical:
 *
 *  - Writing `owner` is what STOPS the ClawBox AI cloud default from moving the
 *    voice at the next boot. Written after the transition and swallowed on
 *    failure — which is what this route used to do — a box whose `tts_choice_source`
 *    already read `auto` (anyone who has ever selected Auto or the cloud voice)
 *    came out of a successful local pick still reading `auto`.
 *    `ownerChoiceFrom("auto", true)` answers false, so the next boot's applier
 *    called `promoteTts()` and put the cloud voice back — silently undoing a
 *    decision the owner had been told had been saved. The stored `local` choice
 *    only grandfathers a box whose key is ABSENT, so it does not catch this.
 *  - Clearing it hands the capability back to a default that is allowed to move
 *    it anyway, so a clear that does not land costs nothing but a boot.
 *
 * So the mark goes down first and a store that will not take it is a refused
 * selection, not a quiet one. Answers the undo: the caller runs it on every path
 * out of the selection that did not complete, so a pin never outlives the change
 * it was written for.
 */
async function pinVoiceToOwner(): Promise<() => Promise<void>> {
  const previous = await readChoiceSource("tts");
  await noteOwnerChoice("tts");
  return async () => {
    try {
      await restoreChoiceSource("tts", previous);
    } catch (err) {
      console.warn("[setup-api/tts] could not undo the voice pin:", err instanceof Error ? err.message : err);
    }
  };
}

async function handleSelect(choice: VoiceChoice) {
  const harness = await getActiveHarness();
  if (harness === "hermes") {
    const { withHermesVoiceTransition } = await import("@/lib/hermes-voice-transition");
    return withHermesVoiceTransition(() => handleSelectUnlocked(choice, harness));
  }
  return handleSelectUnlocked(choice, harness);
}

async function handleSelectUnlocked(choice: VoiceChoice, harness: ActiveHarness) {
  let { config, probe } = await probeBox(harness);

  // The box's own voice, installed but not wired: Kokoro is there (stamp,
  // unit) and only OpenClaw's `tts-local-cli` provider entry is missing — the
  // state install.sh leaves behind when another provider was already
  // selected. The owner's pick is the moment to write it, not a refusal to
  // read. OpenClaw only: Hermes' provider is registered by install.sh itself.
  let wiringFailed = false;
  if (choice === "local" && harness !== "hermes" && probe.engineInstalled && !(probe.providerConfigured && probe.commandPresent)) {
    if (openclawIsAbsent()) {
      return refuse("This box cannot change the voice.", "cannot_change", 409);
    }
    const wired = await wireLocalVoice(await ttsConfigHome());
    if (wired.ok) {
      ({ config, probe } = await probeBox(harness));
    } else {
      wiringFailed = true;
    }
  }

  const state = await readVoiceState();
  const before = buildVoiceOutputStatus(config, probe, state);

  const refusal = selectionError(choice, before.engines);
  if (refusal && choice === "local") {
    // Not a red error: the default voice stays, and the answer says why.
    return settleOnAuto(harness, before, choice, probe.engineInstalled || wiringFailed ? "not_wired" : "not_installed");
  }
  // A cloud voice the box cannot use is still refused out loud: the cloud
  // engine has nothing on this box to install or wire, so "fall back" would
  // only hide that the box is not entitled to it.
  if (refusal) {
    return refuse(refusal, choice === "auto" ? "no_voice" : "not_available", 409);
  }
  const providerId = providerIdForChoice(choice, before.engines);
  if (!providerId) {
    return refuse("That voice is not available on this box.", "not_available", 409);
  }

  const changingProvider = providerId !== before.activeProviderId;
  // The shared view intentionally hides custom/factory providers. Keep the
  // native selection for rollback, rather than replacing it with that view.
  const previousHermesVoice = harness === "hermes" && changingProvider ? await readHermesVoice() : null;
  if (previousHermesVoice?.unread.provider) {
    return refuse("This box could not read its current voice. Please try again.", "cannot_change", 409);
  }

  // THE OWNER PIN IS PART OF THE SELECTION, not bookkeeping after it — see
  // `pinVoiceToOwner`. From here to the end of the state write, every way out
  // that is not a completed selection runs `undoPin` first.
  let undoPin: (() => Promise<void>) | null = null;
  if (choice === "local") {
    try {
      undoPin = await pinVoiceToOwner();
    } catch (err) {
      console.warn("[setup-api/tts] could not pin the voice to the owner:", err instanceof Error ? err.message : err);
      return refuse(
        "This box could not record that you picked its own voice, so the change was not made. Please try again.",
        "cannot_change",
        500,
      );
    }
  }

  try {
    if (changingProvider) {
      const refused = await selectProvider(harness, before, providerId);
      if (refused) {
        await undoPin?.();
        return refused;
      }
    }

    // Re-read under the lock: the copy above decided the refusal, but the CLI
    // call between then and now can take 12 s, and a language picked in the
    // meantime must not be written over by the stale copy.
    await withVoiceState(async () => {
      if (harness === "hermes") {
        // A failed removal must not leave a persisted explicit local preference
        // alongside a marker that tells the next relink to restore cloud voice.
        const { clearHermesVoiceStanddown } = await import("@/lib/hermes-voice-standdown");
        try {
          await clearHermesVoiceStanddown();
        } catch (error) {
          if (previousHermesVoice) await restoreHermesProviderId(previousHermesVoice.provider);
          throw error;
        }
      }
      await writeVoiceState({ ...(await readVoiceState()), choice });
    });
  } catch (err) {
    // EVERY way out that is not a completed selection, including the CLI write
    // that threw rather than refusing: a pin may not outlive the change it was
    // written for.
    await undoPin?.();
    throw err;
  }

  // Auto and the cloud hand the capability back to the automatic default, and
  // that direction stays HERE — after the writes have landed. Outside the state
  // lock on purpose: it is a different key in a different store, and holding
  // the lock across a second write buys nothing.
  //
  // Best effort, because the voice HAS changed by now: a store that would not
  // take the bookkeeping must not be reported as a voice that did not change,
  // and a clear that is lost only leaves a default free to move a capability it
  // was being handed anyway.
  if (choice !== "local") await releaseVoiceToDefault();
  return NextResponse.json(await status(), { headers: NO_STORE });
}

export async function POST(req: Request) {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return refuse("Invalid request body", "bad_request", 400);
  }
  const { action: rawAction, choice, engine, voice, language, enabled } = (body ?? {}) as Record<string, unknown>;

  const action = ACTIONS.find((name) => name === rawAction);
  if (!action) {
    return refuse("Unknown action.", "bad_request", 400);
  }
  // OWNER ONLY for the switch, and from OUR page: whether the box answers a
  // voice message with audio — through the cloud voice, which sends the
  // words off the box — is the person's decision, and the agent holds the
  // MCP bearer the middleware also admits here (same rule as the stt route);
  // the cookie rides on a POST any other site fires at the box (same-origin.ts).
  // The auto-play switch under it takes the same gate: whether the box starts
  // talking at whoever is at the desk is the owner's call just the same, and
  // so is how much of a reply it says out loud (the short-answer switch).
  const ownerOnly = OWNER_ONLY_ACTIONS.has(action);
  if (ownerOnly && !(await hasPersonSession(req))) {
    return NextResponse.json(
      { error: "Changing spoken replies needs a signed-in browser session.", kind: "owner_only", code: "owner_only" },
      { status: 403, headers: NO_STORE },
    );
  }
  if (ownerOnly && !isSameOriginRequest(req)) {
    return NextResponse.json(
      { error: "Changing spoken replies only works from this ClawBox's own pages.", kind: "cross_origin", code: "cross_origin" },
      { status: 403, headers: NO_STORE },
    );
  }
  if (action === "select" && !isVoiceChoice(choice)) {
    return refuse("Pick Auto, this box, or ClawBox cloud.", "bad_request", 400);
  }
  // The local-only AI lock (TASK-2501): the cloud voice is not a choice, and
  // neither is its voice list. "Auto" and "this box" still are.
  if (((action === "select" && choice === "cloud") || (action === "voice" && engine === "cloud")) && (await isCloudAiLocked())) {
    return cloudAiLockedResponse("Local-only AI is on: replies are spoken by this box's own voice only.");
  }

  // One boundary for every branch. Every step here is filesystem work or a
  // spawn: a full disk, a read-only data dir or a missing CLI must come back as
  // a message the panel can show, not as a framework error page that leaves the
  // box with nothing in its log.
  try {
    if (action === "voice") return await handleVoice(engine, voice);
    if (action === "language") return await handleLanguage(language);
    if (action === "autoReply") return await handleAutoReply(enabled);
    if (action === "autoPlayAll") return await handleAutoPlayAll(enabled);
    if (action === "shortSpoken") return await handleShortSpoken(enabled);
    return await handleSelect(choice as VoiceChoice);
  } catch (err) {
    // THE ERROR, NOT THE ACTION, is what CodeQL reported here (#464), and the
    // note above `ACTIONS` was answering the wrong half: `action` never
    // appeared in the flow — the array selection is a barrier that query does
    // accept. The path it does report is
    // `req.json()` -> `body.voice` -> `handleVoice` ->
    // `runOpenclawConfigSet([…, voice])` -> the CLI's own failure ->
    // `openclaw-config.ts`'s wrapper -> this `err`, so the value written to
    // the journal is the openclaw CLI's stderr with the request's own string
    // inside it, at whatever length and with whatever newlines it carries.
    //
    // `logSafe` bounds the record (one value, one line, capped) and
    // `JSON.stringify` is what the query recognises as a barrier —
    // `ai-models/configure/route.ts` reaches for the same pair at its own two
    // flagged lines. The STACK goes with this, deliberately: what is worth
    // reading here is which action failed and what the harness said, and the
    // frames are of this route's own `await`s.
    //
    // A WIDER CAP THAN THE HOUSE DEFAULT, because this line is the whole
    // record. `spawnOpenclaw` rejects with the CLI's entire stderr as the
    // message (`openclaw-config.ts`), the panel is told a fixed sentence, and
    // nothing else on the box writes that stderr anywhere — so 200 characters
    // of plugin-load noise plus `...[+N chars]` would BE the failure report.
    // Still bounded, and still one line: the rule is that one caller does not
    // decide how much gets written, not that little is.
    //
    // The GET path's own line (`status()` below) still logs the raw error, and
    // that is deliberate: it takes no `Request`, so neither half of this rule —
    // an injected record, a caller-sized one — can reach it, and its stack is
    // worth keeping.
    console.warn(
      `[setup-api/tts] ${action} failed:`,
      JSON.stringify(logSafe(err instanceof Error ? err.message : String(err), 600)),
    );
    // A harness that refused the write is a 409 the panel can explain, not a
    // 500: the box is reachable and said no. Anything else really is a fault.
    if (err instanceof HermesTtsWriteError) {
      return refuse("This box could not change the voice.", "cannot_change", 409);
    }
    return refuse("Could not change the voice on this box.", "cannot_change", 500);
  }
}
