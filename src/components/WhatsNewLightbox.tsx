"use client";

import { useEffect, useLayoutEffect, useRef, type MouseEvent as ReactMouseEvent, type TouchEvent as ReactTouchEvent } from "react";
import { createPortal } from "react-dom";
import { whatsNewEn } from "@/lib/edition-translations/en-whats-new";
import { useTr } from "@/lib/i18n-floor";
import { keysAreOurs, trapTab } from "@/lib/modal-keys";
import { WHATS_NEW_HIGHLIGHTS as HIGHLIGHTS } from "@/lib/whats-new";
import { useClipSound } from "@/lib/use-clip-sound";
import { CLIP_TIMEOUT_MS, ClipCaptions } from "@/components/WhatsNewClip";
import { DESKTOP_LAYERS } from "@/lib/window-snap";

/** One feature as the viewer shows it, its title already in the owner's language. */
export interface LightboxSlide {
  title: string;
  /** Its picture at full resolution, or null: it has its clip alone. */
  image: string | null;
  captions?: string;
  /** The language of its title, where it is not the desktop's. */
  lang?: string;
}

interface WhatsNewLightboxProps {
  /** The highlight whose screenshot is shown — the card's slide, which follows it. */
  index: number;
  /** What `index` counts through: this build's highlights, unless the update screen passes the release it installs. */
  slides?: readonly LightboxSlide[];
  /** Its clip, shown in the screenshot's place, or null: it has none, or it could not be played. */
  clip: string | null;
  onClipFailed: (src: string) => void;
  /** With motion off the clip waits for a press on its own controls. */
  reduced: boolean;
  /** One screenshot back (-1) or on (1). The card turns its slide with it. */
  onStep: (by: 1 | -1) => void;
  onClose: () => void;
}

/** How far a finger has to travel sideways to turn to the next screenshot, in CSS pixels. */
const SWIPE_PX = 40;

/**
 * A What's new screenshot, full screen: the feature's picture at full
 * resolution (`fullImage`), fitted to the screen and never drawn larger than
 * it is, on a dark backdrop. A feature with a clip shows that, with the
 * browser's own controls, silent until its sound is turned on there.
 *
 * ✕, Escape, or a click or tap anywhere but on a button closes it. ◀ ▶, the
 * arrow keys and a swipe move to the previous or next feature's screenshot,
 * and the card's slide moves with it, so closing lands on the feature last
 * looked at.
 *
 * Portalled to the body, over the card's own dialog: inside it, the dialog's
 * transform would make a `fixed` box hang off the dialog instead of the
 * screen. One step above the card's layer, and so still under the notice
 * layer, where a power approval prompt is drawn.
 *
 * A phone held sideways has little height: there the picture takes all of it.
 */
export default function WhatsNewLightbox({ index, slides, clip, onClipFailed, reduced, onStep, onClose }: WhatsNewLightboxProps) {
  // English where the catalogue did not load: the update screen opens this while the box is down.
  const tr = useTr();
  const t = (key: string, params?: Record<string, string | number>) => tr(key, whatsNewEn[key], params);
  const all: readonly LightboxSlide[] = slides ?? HIGHLIGHTS.map(({ title, fullImage, captions }) => ({ title: t(title), image: fullImage, captions }));
  const total = all.length;
  const item = all[index];
  const { title } = item;
  const rootRef = useRef<HTMLDivElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const sound = useClipSound(index, reduced);
  const touchStartX = useRef<number | null>(null);
  // A swipe that turned the picture must not also count as the tap that closes it.
  const swiped = useRef(false);

  const stepRef = useRef(onStep);
  const closeRef = useRef(onClose);
  useEffect(() => {
    stepRef.current = onStep;
    closeRef.current = onClose;
  }, [onStep, onClose]);

  // A video taken off the page would play on.
  useLayoutEffect(() => {
    const video = videoRef.current;
    if (!reduced) void video?.play()?.catch(() => {});
    return () => video?.pause();
  }, [clip, reduced]);

  // One that stands still for as long without having been paused gives way to its picture, as on the card.
  useEffect(() => {
    const video = videoRef.current;
    if (!video || !clip) return;
    let timer = 0;
    const wait = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        if (video.paused || video.ended || document.hidden) wait();
        else onClipFailed(clip);
      }, CLIP_TIMEOUT_MS);
    };
    wait();
    for (const moved of ["timeupdate", "play"]) video.addEventListener(moved, wait);
    document.addEventListener("visibilitychange", wait);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", wait);
      for (const moved of ["timeupdate", "play"]) video.removeEventListener(moved, wait);
    };
  }, [clip, onClipFailed]);

  useEffect(() => {
    closeButtonRef.current?.focus({ preventScroll: true });
  }, []);

  // Escape closes the view (and only the view: the card stays), the arrows
  // turn, Tab stays inside. The card's own handler stands aside while this is
  // up, and a surface stacked over this one keeps its keys.
  useLayoutEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
      const root = rootRef.current;
      if (!root || !keysAreOurs(root, root)) return;
      if (event.key === "Tab") {
        trapTab(event, root);
        return;
      }
      // The arrows are the video's while the focus is on it: they seek.
      if (event.key !== "Escape" && event.target instanceof HTMLVideoElement) return;
      if (event.key === "Escape") closeRef.current();
      else if (event.key === "ArrowRight") stepRef.current(1);
      else if (event.key === "ArrowLeft") stepRef.current(-1);
      else return;
      event.preventDefault();
      event.stopPropagation();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  // The neighbours' full pictures are fetched while this one is looked at.
  const before = all[index - 1]?.image;
  const after = all[index + 1]?.image;
  useEffect(() => {
    if (typeof Image === "undefined") return;
    for (const neighbour of [before, after]) {
      if (!neighbour) continue;
      const img = new Image();
      img.src = neighbour;
    }
  }, [before, after]);

  const onTouchStart = (event: ReactTouchEvent) => {
    // A finger along the video's own timeline turns nothing.
    touchStartX.current = event.target instanceof HTMLVideoElement ? null : event.touches[0]?.clientX ?? null;
    swiped.current = false;
  };
  const onTouchEnd = (event: ReactTouchEvent) => {
    const start = touchStartX.current;
    touchStartX.current = null;
    const end = event.changedTouches[0]?.clientX;
    if (start === null || end === undefined) return;
    if (end - start <= -SWIPE_PX) { swiped.current = true; onStep(1); }
    else if (end - start >= SWIPE_PX) { swiped.current = true; onStep(-1); }
  };
  // Anywhere but a button or a video: the picture, its caption or the dark around it.
  const onClick = (event: ReactMouseEvent) => {
    if (swiped.current) { swiped.current = false; return; }
    if ((event.target as HTMLElement).closest("button, video")) return;
    onClose();
  };

  const control =
    "flex items-center justify-center rounded-full border-none bg-white/10 text-white backdrop-blur-sm transition-colors hover:bg-white/20 cursor-pointer disabled:cursor-default disabled:opacity-0";

  return createPortal(
    <div
      ref={rootRef}
      role="dialog"
      aria-modal="true"
      aria-label={t("whatsNew.fullscreenLabel", { title })}
      // `main-screen-scrim`: in monitor mode, on the main monitor (globals.css).
      className="main-screen-scrim fixed inset-0 flex items-center justify-center bg-black/90 px-2 py-14 sm:px-16 [@media(max-height:500px)]:px-16 [@media(max-height:500px)]:py-2 animate-in motion-reduce:animate-none fade-in duration-150"
      style={{ zIndex: DESKTOP_LAYERS.overlay + 1 }}
      onClick={onClick}
      onTouchStart={onTouchStart}
      onTouchEnd={onTouchEnd}
      data-testid="whats-new-lightbox"
      data-slide={index}
    >
      <button
        ref={closeButtonRef}
        type="button"
        onClick={onClose}
        aria-label={t("whatsNew.closeFullscreen")}
        className={`${control} absolute right-3 top-3 h-10 w-10`}
        style={{ top: "max(0.75rem, env(safe-area-inset-top))" }}
      >
        <span className="material-symbols-rounded" style={{ fontSize: 22 }} aria-hidden="true">close</span>
      </button>

      {/* Sized in % of the scrim, which is the main monitor in monitor mode:
          a viewport unit there is the whole row of monitors. */}
      <div className="flex h-full max-w-full flex-col items-center justify-center">
        {clip ? (
          <video
            key={clip}
            ref={videoRef}
            src={clip}
            poster={item.image ?? undefined}
            aria-label={title}
            controls
            // The controls are the browser's; what silences every clip silences this one.
            muted={!sound.sound}
            playsInline
            preload={reduced ? "none" : "auto"}
            onVolumeChange={(event) => {
              const video = event.currentTarget;
              if (sound.taken) video.muted = true;
              else sound.set(!video.muted);
            }}
            onError={() => onClipFailed(clip)}
            className="block aspect-[16/10] min-h-0 landscape:h-[50rem] portrait:w-[80rem] max-w-full max-h-[calc(100%-4.25rem)] sm:max-h-[calc(100%-2.25rem)] rounded-lg bg-black object-contain shadow-2xl"
            data-testid="whats-new-lightbox-video"
          >
            {item.captions && <ClipCaptions src={item.captions} />}
          </video>
        ) : item.image && (
          // eslint-disable-next-line @next/next/no-img-element -- a fixed asset from public/, drawn at its own size
          <img
            key={item.image}
            src={item.image}
            alt={title}
            decoding="async"
            draggable={false}
            className="block h-auto w-auto min-h-0 max-w-full max-h-[calc(100%-4.25rem)] sm:max-h-[calc(100%-2.25rem)] rounded-lg object-contain shadow-2xl select-none"
            data-testid="whats-new-lightbox-image"
          />
        )}
        {/* On a phone ◀ ▶ sit under the picture, either side of the caption:
            at its sides they covered its edges. From `sm` up there is room
            for them at the sides of the screen. */}
        <div className="mt-3 flex w-full items-center justify-center gap-3">
          <button
            type="button"
            onClick={() => onStep(-1)}
            disabled={index === 0}
            aria-label={t("whatsNew.previousScreenshot")}
            className={`${control} h-11 w-11 shrink-0 sm:absolute sm:left-3 sm:top-1/2 sm:-translate-y-1/2`}
          >
            <span className="material-symbols-rounded" style={{ fontSize: 28 }} aria-hidden="true">chevron_left</span>
          </button>
          <p className="m-0 min-w-0 text-center text-sm text-white/85">
            <span lang={item.lang}>{title}</span>
            <span className="text-white/45"> · {t("whatsNew.slideLabel", { current: index + 1, total })}</span>
          </p>
          <button
            type="button"
            onClick={() => onStep(1)}
            disabled={index === total - 1}
            aria-label={t("whatsNew.nextScreenshot")}
            className={`${control} h-11 w-11 shrink-0 sm:absolute sm:right-3 sm:top-1/2 sm:-translate-y-1/2`}
          >
            <span className="material-symbols-rounded" style={{ fontSize: 28 }} aria-hidden="true">chevron_right</span>
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
