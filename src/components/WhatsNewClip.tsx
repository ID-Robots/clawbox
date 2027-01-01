"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { LANGUAGES } from "@/lib/i18n";
import type { ClipSound } from "@/lib/use-clip-sound";

/* The short videos of the "What's new" card and of the update screen's showcase (TASK-4182). */

export const REDUCED_MOTION = "(prefers-reduced-motion: reduce)";

function mediaQuery(query: string): MediaQueryList | null {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return null;
  return window.matchMedia(query) ?? null;
}

export function useMediaQuery(query: string): boolean {
  const subscribe = useCallback((onChange: () => void) => {
    const list = mediaQuery(query);
    list?.addEventListener?.("change", onChange);
    return () => list?.removeEventListener?.("change", onChange);
  }, [query]);
  return useSyncExternalStore(subscribe, () => mediaQuery(query)?.matches === true, () => false);
}

/** A clip that has shown no first frame by now, or has stood still this long, gives way to its still. */
export const CLIP_TIMEOUT_MS = 8000;

/** Captions in the left 60% of the picture: the clip's buttons stand at the right (React hears a track's `load` in the capture phase only). */
function besideButtons({ currentTarget }: { currentTarget: HTMLTrackElement }) {
  for (const cue of Array.from(currentTarget.track.cues ?? []) as VTTCue[]) Object.assign(cue, { position: 30, size: 60 });
}

/** A clip's English captions, named in the browser's menu as the language is in Settings. */
export function ClipCaptions({ src, buttons = false }: { src: string; buttons?: boolean }) {
  return <track onLoadCapture={buttons ? besideButtons : undefined} kind="captions" src={src} srcLang="en" label={LANGUAGES.find(({ code }) => code === "en")?.label} default />;
}

/**
 * One clip, drawn over its slide's still. `playing` starts it from the top,
 * silent unless `sound`; the sound coming on starts it from the top again.
 * `paused` holds it where it is, and it goes on from there: the sound coming
 * on meanwhile moves nothing.
 * One that waits its turn (`active` false) only loads. It fails, by
 * `onFailed`, when it cannot be loaded or played, or stops moving.
 */
export function ClipVideo({ src, poster, captions, active, playing, paused = false, sound = false, loop = false, onShown, onFailed, onStarted, onEnded, onRefused, onSoundRefused, ...marks }: {
  src: string;
  poster?: string;
  captions?: string;
  active: boolean;
  playing: boolean;
  /** The owner's own pause (ClipPauseButton). */
  paused?: boolean;
  sound?: boolean;
  loop?: boolean;
  onShown?: () => void;
  onFailed: () => void;
  onStarted?: () => void;
  onEnded?: () => void;
  /** The browser plays nothing by itself, not even silently (an iPhone in Low Power Mode): the clip waits for a press. */
  onRefused: () => void;
  /** The browser wants a press on this very clip before it lets it speak (Safari), or the owner's media key paused it. */
  onSoundRefused?: () => void;
  className?: string;
  [mark: `data-${string}`]: string | undefined;
}) {
  const video = useRef<HTMLVideoElement | null>(null);
  const [shown, setShown] = useState(false);
  const wasPlaying = useRef(false);
  const hadSound = useRef(false);
  const leftPlaying = useRef(false);
  const told = useRef({ onFailed, onRefused, onSoundRefused });
  useLayoutEffect(() => { told.current = { onFailed, onRefused, onSoundRefused }; });

  // Before the effect that plays it, which needs the address back.
  useLayoutEffect(() => {
    const element = video.current;
    // Mounted again after a teardown (React's Strict Mode does so in
    // development): the address the teardown took is put back.
    if (element && !element.hasAttribute("src")) element.setAttribute("src", src);
    return () => {
      if (!element) return;
      try {
        element.pause();
        element.removeAttribute("src");
        element.load();
      } catch {
        // Nothing to stop.
      }
    };
  }, [src]);

  // In a layout effect: a slide that is left falls silent before the next one is painted.
  useLayoutEffect(() => {
    const element = video.current;
    if (!element) return;
    const starts = (playing && !wasPlaying.current) || (sound && !hadSound.current);
    // Left while it played, it is back at its top, paused or not; left paused, it is where it was.
    if (!playing && wasPlaying.current) leftPlaying.current = !paused;
    if (playing && !wasPlaying.current && leftPlaying.current) element.currentTime = 0;
    wasPlaying.current = playing;
    hadSound.current = sound;
    if (!playing || paused) {
      element.pause();
      return;
    }
    if (starts || element.ended) element.currentTime = 0;
    element.play()?.catch((reason: unknown) => {
      if ((reason as { name?: string } | null)?.name !== "NotAllowedError") return;
      if (sound) told.current.onSoundRefused?.();
      else told.current.onRefused();
    });
  }, [playing, paused, sound, src]);

  useEffect(() => {
    const element = video.current;
    // Paused, it is neither stuck nor to be started again.
    if (!active || paused || !element) return;
    let left = false;
    let timer = 0;
    const wait = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        const stuck = shown ? playing && !element.paused : true;
        if (stuck && !document.hidden) {
          told.current.onFailed();
          return;
        }
        // Paused by the system, not by us: its end, which the show waits for, would never come.
        if (playing && element.paused && !element.ended && !document.hidden) element.play()?.catch(() => { if (!left) told.current.onFailed(); });
        wait();
      }, CLIP_TIMEOUT_MS);
    };
    wait();
    element.addEventListener("timeupdate", wait);
    // Back on the page, a clip has its whole time again to go on.
    document.addEventListener("visibilitychange", wait);
    return () => {
      left = true;
      window.clearTimeout(timer);
      element.removeEventListener("timeupdate", wait);
      document.removeEventListener("visibilitychange", wait);
    };
  }, [active, playing, paused, shown]);

  return (
    <video
      ref={video}
      src={src}
      poster={poster}
      muted={!(playing && sound)}
      loop={loop}
      playsInline
      preload="auto"
      disablePictureInPicture
      tabIndex={-1}
      onLoadedData={() => { setShown(true); onShown?.(); }}
      onError={onFailed}
      // Told late, after a pause pressed in the meantime, the clip stands: that pause holds.
      onPlay={(event) => { if (!event.currentTarget.paused) onStarted?.(); }}
      onEnded={onEnded}
      onPause={(event) => { if (playing && !paused && sound && !event.currentTarget.ended) onSoundRefused?.(); }}
      data-ready={shown ? "" : undefined}
      {...marks}
    >
      {captions && <ClipCaptions src={captions} buttons />}
    </video>
  );
}

/** The slide a clip's button is on is replaced as the show turns: the focus goes on to the same button of the next slide. */
function useKeptFocus(refocusRef: ClipSound["refocusRef"], name: "sound" | "pause") {
  const button = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const element = button.current;
    if (refocusRef.current === name) {
      if (document.activeElement === document.body) element?.focus({ preventScroll: true });
      refocusRef.current = null;
    }
    return () => { if (document.activeElement === element) refocusRef.current = name; };
  }, [refocusRef, name]);
  return button;
}

const CLIP_BUTTON = "absolute bottom-2 z-[13] flex h-11 w-11 items-center justify-center rounded-full border transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-orange-300";
const CLIP_BUTTON_DARK = "border-[#ffffff66] bg-[#0a0f19e6] text-[#fff] hover:bg-[#0a0f19]";

/** The pause button on a clip, beside its speaker button; paused, it plays the clip on from there. */
export function ClipPauseButton({ clip, paused, onPaused, pauseLabel, playLabel }: { clip: ClipSound; paused: boolean; onPaused: (paused: boolean) => void; pauseLabel: string; playLabel: string }) {
  const label = paused ? playLabel : pauseLabel;
  return (
    <button
      ref={useKeptFocus(clip.refocusRef, "pause")}
      type="button"
      onClick={() => onPaused(!paused)}
      aria-label={label}
      title={label}
      data-clip-pause=""
      className={`${CLIP_BUTTON} right-[3.75rem] ${CLIP_BUTTON_DARK} cursor-pointer`}
    >
      <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        {paused ? <path d="M8 5.5v13l10-6.5z" /> : <path d="M9 6v12M15 6v12" strokeWidth="3.5" />}
      </svg>
    </button>
  );
}

/** The speaker button on a clip: its sound, off until it is pressed. Inline SVG, as the box may be down (see UpdateWhatsNewShowcase). */
export function ClipSoundButton({ clip, label, takenLabel, className = "" }: { clip: ClipSound; label: string; takenLabel: string; className?: string }) {
  const { sound, taken, set, refocusRef } = clip;
  const button = useKeptFocus(refocusRef, "sound");
  return (
    <button
      ref={button}
      type="button"
      onClick={() => { if (!taken) set(!sound); }}
      aria-pressed={sound}
      aria-label={label}
      aria-disabled={taken || undefined}
      title={taken ? takenLabel : label}
      data-clip-sound=""
      className={`${CLIP_BUTTON} right-2 ${
        sound ? "border-[#f97316] bg-[#c2410c] text-[#fff]" : CLIP_BUTTON_DARK
      } ${taken ? "cursor-not-allowed opacity-50" : "cursor-pointer"} ${className}`}
    >
      <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M4 9h4l5-4v14l-5-4H4z" fill="currentColor" />
        {sound ? <path d="M16 9a4 4 0 0 1 0 6M18.5 6.5a8 8 0 0 1 0 11" /> : <path d="m17 9.5 5 5m0-5-5 5" />}
      </svg>
    </button>
  );
}
