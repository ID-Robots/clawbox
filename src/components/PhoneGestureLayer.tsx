"use client";

/**
 * The phone layout's gesture navigation (TASK-3302), drawn only below 768 px:
 *
 * - `PhoneGestureLayer` — a drag in from the left or right screen edge is Back.
 *   An indicator follows the finger and Back fires on release past the
 *   threshold; pulled back below it, nothing happens. page.tsx mounts it only
 *   while something is open, so with nothing to go back from the edges take
 *   no touches at all.
 * - `PhoneNavHandle` — the bottom handle: a swipe up is Home, a swipe up that
 *   pauses is Recents. Every gesture has a button too (a tap on the handle is
 *   Home, the recents button, a back button while an app is open), so a narrow
 *   desktop window driven by a mouse or a keyboard gets the same layout.
 *   Upright, the home screen's dock is this same zone (`PhoneDock`).
 *
 * What counts as which gesture is src/lib/phone-gestures.ts; this file only
 * feeds it pointer samples and draws. Pointer Events throughout, with
 * `touch-action: none` on the gesture zones, so the browser neither scrolls
 * nor zooms under a swipe and a mouse drags the same way a finger does.
 */
import { Fragment, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { useT } from "@/lib/i18n";
import { DESKTOP_LAYERS } from "@/lib/window-snap";
import {
  BACK_COMMIT_PX,
  EDGE_ZONE_PX,
  HandleSwipe,
  PHONE_HANDLE_PX,
  endEdgeSwipe,
  moveEdgeSwipe,
  startEdgeSwipe,
  type EdgeSide,
  type EdgeSwipe,
  type Sample,
} from "@/lib/phone-gestures";
import { PHONE_DOCK_PX } from "@/lib/phone-home-pages";

const sampleOf = (e: ReactPointerEvent): Sample => ({ x: e.clientX, y: e.clientY, t: performance.now() });

/**
 * Cancels the touch moves of a gesture zone (while `when` says so), on the
 * zone itself — a non-passive listener there, never on the document, which
 * would make every scroll on the page wait for script. `touch-action: none`
 * already keeps the browser from scrolling, but Chrome still starts a fling
 * when a fast swipe lets go, and the next tap — Recents right after Home, an
 * app's button right after Back — went to stopping that fling: no click.
 * A move the page cancelled starts no fling. The zones are looked up at mount,
 * and again when `drawn` changes.
 */
export function useConsumedTouchMoves(zones: () => Array<HTMLElement | null>, when: () => boolean = () => true, drawn = true) {
  const zonesRef = useRef(zones);
  const whenRef = useRef(when);
  useEffect(() => {
    zonesRef.current = zones;
    whenRef.current = when;
  });
  useEffect(() => {
    const els = zonesRef.current().filter((el): el is HTMLElement => !!el);
    const stop = (e: TouchEvent) => { if (e.cancelable && whenRef.current()) e.preventDefault(); };
    for (const el of els) el.addEventListener("touchmove", stop, { passive: false });
    return () => { for (const el of els) el.removeEventListener("touchmove", stop); };
  }, [drawn]);
}

/**
 * Over the launcher and the tray (`DESKTOP_LAYERS.overlay`) and the full-screen
 * chat, which Back closes too; under the notices, menus and confirmations,
 * which own their own dismissal.
 */
const EDGE_LAYER = DESKTOP_LAYERS.overlay + 1;
/** The edge strips stop above the home bar's height, clear of its corner buttons. */
const EDGE_BOTTOM = "calc(56px + env(safe-area-inset-bottom))";
const INDICATOR_PX = 44;

/**
 * A press on an edge strip that never moved was meant for what lies under the
 * strip: hand it on, so the outer 16 px of an app still answer a tap.
 */
function forwardTap(strip: HTMLElement, x: number, y: number) {
  const before = strip.style.pointerEvents;
  strip.style.pointerEvents = "none";
  const hit = document.elementFromPoint(x, y);
  strip.style.pointerEvents = before;
  if (!(hit instanceof HTMLElement)) return;
  const field = hit.closest<HTMLElement>("input, textarea, select, [contenteditable=''], [contenteditable='true']");
  if (field) field.focus();
  else hit.click();
}

export default function PhoneGestureLayer({ onBack }: { onBack: () => void }) {
  const [swipe, setSwipe] = useState<EdgeSwipe | null>(null);
  const swipeRef = useRef<EdgeSwipe | null>(null);
  const pointerRef = useRef<number | null>(null);
  const leftRef = useRef<HTMLDivElement>(null);
  const rightRef = useRef<HTMLDivElement>(null);
  useConsumedTouchMoves(() => [leftRef.current, rightRef.current]);

  const reset = () => {
    swipeRef.current = null;
    pointerRef.current = null;
    setSwipe(null);
  };

  const onPointerDown = (side: EdgeSide) => (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || pointerRef.current !== null) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture?.(e.pointerId);
    pointerRef.current = e.pointerId;
    swipeRef.current = startEdgeSwipe(side, sampleOf(e));
    setSwipe(swipeRef.current);
  };
  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!swipeRef.current || e.pointerId !== pointerRef.current) return;
    swipeRef.current = moveEdgeSwipe(swipeRef.current, sampleOf(e));
    setSwipe(swipeRef.current);
  };
  const onPointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    const current = swipeRef.current;
    if (!current || e.pointerId !== pointerRef.current) return;
    const outcome = endEdgeSwipe(current, sampleOf(e));
    reset();
    if (outcome === "back") onBack();
    else if (outcome === "tap") forwardTap(e.currentTarget, e.clientX, e.clientY);
  };
  const onPointerCancel = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.pointerId === pointerRef.current) reset();
  };

  const strip = (side: EdgeSide) => (
    <div
      key={side}
      ref={side === "left" ? leftRef : rightRef}
      data-testid={`phone-back-edge-${side}`}
      aria-hidden="true"
      className="fixed top-0"
      style={{ [side]: 0, bottom: EDGE_BOTTOM, width: EDGE_ZONE_PX, zIndex: EDGE_LAYER, touchAction: "none" }}
      onPointerDown={onPointerDown(side)}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerCancel}
      onContextMenu={(e) => e.preventDefault()}
    />
  );

  // From hidden past the edge to fully in view as the pull reaches the
  // threshold; white once letting go would be Back.
  const reach = swipe ? Math.min(swipe.pull, BACK_COMMIT_PX) / BACK_COMMIT_PX : 0;
  return (
    <>
      {strip("left")}
      {strip("right")}
      {swipe && swipe.pull > 0 && (
        <div
          data-testid="phone-back-indicator"
          data-side={swipe.side}
          data-armed={swipe.armed || undefined}
          aria-hidden="true"
          className="fixed pointer-events-none flex items-center justify-center rounded-full shadow-lg"
          style={{
            top: swipe.last.y - INDICATOR_PX / 2,
            [swipe.side]: -INDICATOR_PX + reach * (INDICATOR_PX + 8),
            width: INDICATOR_PX,
            height: INDICATOR_PX,
            zIndex: EDGE_LAYER + 1,
            background: swipe.armed ? "rgba(255, 255, 255, 0.95)" : "var(--q-dim, rgba(17, 24, 39, 0.9))",
            color: swipe.armed ? "#111827" : "rgba(255, 255, 255, 0.85)",
            border: "1px solid rgba(255, 255, 255, 0.2)",
            transform: `scale(${0.75 + 0.25 * swipe.progress})`,
            transition: "background 120ms ease, color 120ms ease",
          }}
        >
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
            <path d="M15 18l-6-6 6-6" />
          </svg>
        </div>
      )}
    </>
  );
}

/** The dock under the phone's home pages, held upright (TASK-3946). */
export interface PhoneDock {
  /** The home grid's columns: the dock's icons stand in them. */
  cols: number;
  apps: { id: string; name: string; icon: ReactNode }[];
  onOpen: (id: string) => void;
  /** The icon's menu: a held touch let go, a right click. */
  onMenu: (id: string, x: number, y: number) => void;
}

/** The dock app a press or a click landed on. */
const dockAppAt = (target: EventTarget) =>
  (target instanceof Element ? target.closest("[data-dock-app]")?.getAttribute("data-dock-app") : null) ?? null;

interface PhoneNavHandleProps {
  /** The dock in place of the handle: a swipe up from it is the handle's. */
  dock?: PhoneDock;
  /** The dock's voice message button, beside the chat's own icon; absent where the box cannot transcribe. */
  onVoice?: () => void;
  /** Opens the system panel; the dock's button for who cannot swipe. */
  onPanel?: () => void;
  /** An app (or the overview) fills the screen: the bar is only the handle strip, with back and recents beside it. */
  compact?: boolean;
  recentsOpen?: boolean;
  onHome?: () => void;
  onRecents?: () => void;
  onBack?: () => void;
}

/**
 * The phone bar's gesture handle and the buttons that stand in for its
 * gestures. In the home bar it sits between the launcher and the tray, where
 * the open-apps row was; with an app open it is the whole bar. Upright, the
 * home screen has the dock instead: a row of apps, no handle drawn.
 */
export function PhoneNavHandle({ dock, onVoice, onPanel, compact = false, recentsOpen = false, onHome, onRecents, onBack }: PhoneNavHandleProps) {
  const { t } = useT();
  const swipeRef = useRef<HandleSwipe | null>(null);
  const pointerRef = useRef<number | null>(null);
  const zoneRef = useRef<HTMLDivElement>(null);
  useConsumedTouchMoves(() => [zoneRef.current]);
  const holdTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // A drag ends in a click on whatever button it started on; that click is
  // the drag's, not a tap.
  const swallowClick = useRef(false);
  const [lift, setLift] = useState(0);
  const recentsOpenRef = useRef(recentsOpen);
  const onRecentsRef = useRef(onRecents);
  useEffect(() => {
    recentsOpenRef.current = recentsOpen;
    onRecentsRef.current = onRecents;
  });
  useEffect(() => () => { if (holdTimer.current) clearTimeout(holdTimer.current); }, []);

  const clearHold = () => {
    if (holdTimer.current) clearTimeout(holdTimer.current);
    holdTimer.current = null;
  };
  const openRecents = () => {
    // Held while the overview is already up: it stays up.
    if (!recentsOpenRef.current) onRecentsRef.current?.();
  };
  // A finger held still sends no more moves: the hold is timed here.
  const armHold = (now: number) => {
    clearHold();
    const due = swipeRef.current?.holdDue;
    if (due == null) return;
    holdTimer.current = setTimeout(() => {
      holdTimer.current = null;
      const swipe = swipeRef.current;
      const t = performance.now();
      if (swipe && swipe.tick(t) === "recents") openRecents();
      else armHold(t);
    }, Math.max(0, due - now));
  };
  const finish = () => {
    clearHold();
    swipeRef.current = null;
    pointerRef.current = null;
    setLift(0);
  };

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    if (pointerRef.current !== null) {
      // A second finger is not a second press. A new first one is: the last
      // press ended unheard, its button gone from under it.
      if (!e.isPrimary) return;
      finish();
    }
    swallowClick.current = false;
    pointerRef.current = e.pointerId;
    swipeRef.current = new HandleSwipe(sampleOf(e));
    // Held from the press — a mouse is not, on its own — so a drag that leaves
    // the strip on its first move is still followed to its release. Held by
    // the button pressed, whose click a tap still is.
    const pressed = e.target instanceof Element ? e.target.closest("button") : null;
    (pressed ?? e.currentTarget).setPointerCapture?.(e.pointerId);
  };
  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const swipe = swipeRef.current;
    if (!swipe || e.pointerId !== pointerRef.current) return;
    const wasDragging = swipe.dragging;
    const p = sampleOf(e);
    const held = swipe.move(p);
    // Taken only once it is a drag: a tap keeps its own click on the button
    // under it (a captured pointer's click goes to the capturing element).
    if (swipe.dragging && !wasDragging) {
      swallowClick.current = true;
      if (!e.currentTarget.hasPointerCapture?.(e.pointerId)) e.currentTarget.setPointerCapture?.(e.pointerId);
    }
    setLift(swipe.lift);
    if (held === "recents") { clearHold(); openRecents(); } else armHold(p.t);
  };
  const onPointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    const swipe = swipeRef.current;
    if (!swipe || e.pointerId !== pointerRef.current) return;
    const outcome = swipe.end(sampleOf(e));
    const dragged = swipe.dragging;
    finish();
    if (outcome === "home") onHome?.();
    else if (outcome === "recents") openRecents();
    // "tap" is the button's own click; "held" already opened Recents.
    else if (outcome === "cancel" && !dragged && dock) {
      // Held still past a tap: the icon's menu, as on the home grid.
      const id = dockAppAt(e.target);
      if (!id) return;
      swallowClick.current = true;
      dock.onMenu(id, e.clientX, e.clientY);
    }
  };
  const onPointerCancel = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.pointerId === pointerRef.current) finish();
  };
  // True for the click that ends a drag: it is swallowed, once.
  const dragClick = () => {
    const was = swallowClick.current;
    swallowClick.current = false;
    return was;
  };

  const pill = (
    <span
      aria-hidden="true"
      className="block w-full rounded-full bg-white/70"
      style={{
        height: compact ? 4 : 5,
        transform: `translateY(${-Math.min(lift, 24)}px)`,
        transition: lift === 0 ? "transform 150ms ease" : "none",
      }}
    />
  );
  if (dock) {
    // Out of sight until the keyboard is on them; a screen reader always finds them.
    const cellWidth = `${100 / Math.max(1, dock.cols, dock.apps.length + (onVoice ? 1 : 0))}%`;
    const spare = "sr-only focus-visible:not-sr-only focus-visible:rounded-full focus-visible:bg-[var(--dk-plate,#1e2939)] focus-visible:px-4 focus-visible:py-2 text-sm text-white";
    return (
      <div
        ref={zoneRef}
        role="group"
        aria-label={t("shelf.dock")}
        data-testid="phone-dock"
        data-phone-dock=""
        className="relative flex w-full items-start justify-center select-none [-webkit-touch-callout:none]"
        style={{ touchAction: "none", height: PHONE_DOCK_PX }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerCancel}
        // A key's click (`detail` 0) is never the end of a drag.
        onClickCapture={(e) => { if (dragClick() && e.detail !== 0) { e.preventDefault(); e.stopPropagation(); } }}
        onContextMenu={(e) => {
          e.preventDefault();
          e.stopPropagation();
          // A finger's own long press opens the menu as it is let go (above).
          const id = pointerRef.current === null ? dockAppAt(e.target) : null;
          if (id) dock.onMenu(id, e.clientX, e.clientY);
        }}
      >
        <div aria-hidden="true" data-dock-plate="" className="pointer-events-none absolute inset-x-2 top-0 h-[72px] rounded-[28px] bg-white/15" />
        {dock.apps.map((app, i) => (
          // As wide as a column of the grid above; narrower only where the
          // screen has fewer columns than the dock has buttons.
          <Fragment key={app.id}>
          <div className="relative flex h-[72px] min-w-0 items-center justify-center" style={{ width: cellWidth }}>
            <button
              type="button"
              onClick={() => dock.onOpen(app.id)}
              className="rounded-2xl cursor-pointer transition-transform duration-200 hover:scale-105 active:scale-95"
              title={app.name}
              aria-label={app.name}
              data-dock-app={app.id}
              data-testid={`phone-dock-${app.id}`}
            >
              {app.icon}
            </button>
          </div>
          {onVoice && i === 0 && (
            <div className="relative flex h-[72px] min-w-0 items-center justify-center" style={{ width: cellWidth }}>
              <button
                type="button"
                // A double press is one press, as on the shelf.
                onClick={(e) => { if (e.detail < 2) onVoice(); }}
                className="chat-voice-pill !h-14 !w-14 !p-0"
                title={t("chat.voice.record")}
                aria-label={t("chat.voice.record")}
                data-testid="shelf-voice-button"
              >
                <span className="material-symbols-rounded" style={{ fontSize: 32 }} aria-hidden="true">mic</span>
              </button>
            </div>
          )}
          </Fragment>
        ))}
        <div className="absolute bottom-full right-3 flex gap-2">
          <button type="button" onClick={onPanel} className={spare} data-testid="shelf-panel-button">{t("shelf.systemPanel")}</button>
          <button type="button" onClick={onRecents} aria-expanded={recentsOpen} className={spare} data-testid="shelf-recents-button">{t("shelf.recents")}</button>
        </div>
      </div>
    );
  }

  const iconButton = "flex items-center justify-center rounded-full hover:bg-white/10 active:bg-white/15 transition-colors cursor-pointer text-white/70";

  return (
    <div
      ref={zoneRef}
      data-testid="shelf-phone-nav"
      // What Tab may reach beside the Recents overview (PhoneRecents).
      data-phone-nav=""
      data-compact={compact || undefined}
      className={compact
        ? "flex w-full min-w-0 items-center justify-between select-none"
        : "flex-1 min-w-0 flex items-center justify-center gap-2 self-stretch select-none"}
      style={{ touchAction: "none", ...(compact ? { height: PHONE_HANDLE_PX } : {}) }}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerCancel}
    >
      {compact && (
        <button
          type="button"
          onClick={() => { if (!dragClick()) onBack?.(); }}
          className={`${iconButton} h-5 w-11 shrink-0`}
          title={t("shelf.back")}
          aria-label={t("shelf.back")}
          data-testid="shelf-back-button"
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M15 18l-6-6 6-6" />
          </svg>
        </button>
      )}
      <button
        type="button"
        onClick={() => { if (!dragClick()) onHome?.(); }}
        // It gives way on a narrow bar (a 280px cover screen): the pill
        // shortens instead of reaching over the launcher.
        className={`flex min-w-0 flex-1 items-center justify-center cursor-pointer ${compact ? "h-5 max-w-36 px-4" : "h-10 max-w-28 px-3"}`}
        title={t("shelf.home")}
        aria-label={t("shelf.home")}
        data-testid="shelf-home-handle"
      >
        {pill}
      </button>
      <button
        type="button"
        onClick={() => { if (!dragClick()) onRecents?.(); }}
        className={`${iconButton} shrink-0 ${compact ? "h-5 w-11" : "h-10 w-10"}`}
        title={t("shelf.recents")}
        aria-label={t("shelf.recents")}
        aria-expanded={recentsOpen}
        data-testid="shelf-recents-button"
      >
        {/* Android's recents square, drawn here so it needs no glyph. */}
        <svg width={compact ? 13 : 18} height={compact ? 13 : 18} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" aria-hidden="true">
          <rect x="4" y="4" width="16" height="16" rx="3" />
        </svg>
      </button>
    </div>
  );
}
