"use client";

/**
 * The phone layout's Recents overview (TASK-3302): one card per open window,
 * minimized ones included, newest first, in a strip that scrolls sideways and
 * snaps a card to the middle. A tap on a card switches to that window, a card
 * swiped up closes it, and a tap beside the cards, Escape or Back leaves the
 * overview. page.tsx counts it as one Back level and draws it over the app on
 * screen, which stays mounted underneath — opening and closing the overview
 * never remounts it.
 *
 * WHAT A CARD SHOWS. A phone mounts only the window on screen; the others are
 * not rendered at all, and mounting one just to draw its card would start what
 * the app starts (a terminal's session, a stream, a poll). So each card shows a
 * SNAPSHOT of its window: a copy of the window's DOM — scroll positions and 2D
 * canvases included — taken when the window last left the screen, and for the
 * window on screen, as the overview opens. The copy is inert (no focus, no
 * clicks, hidden from assistive tech), and what would load or run again if
 * copied — frames, media, embeds, custom elements — stands as an empty box of
 * the same size. A window this page never showed (restored minimized from the
 * saved desktop) has no snapshot: its card is the app's icon and name.
 */
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { useT } from "@/lib/i18n";
import { DESKTOP_LAYERS } from "@/lib/window-snap";
import { PHONE_HANDLE_PX, cardDragIsVertical, cardSwipeOutcome, type Sample } from "@/lib/phone-gestures";
import { useConsumedTouchMoves } from "./PhoneGestureLayer";

export interface PhoneRecentsWindow {
  id: string;
  title: string;
  icon: ReactNode;
}

// ─── Snapshots ───

/** Copied elements that would load, play or run again: drawn as empty boxes. */
const STAND_INS = new Set(["IFRAME", "FRAME", "VIDEO", "AUDIO", "OBJECT", "EMBED"]);
const SCROLL_ATTR = "data-snapshot-scroll";

/** Copies a window's DOM into an inert picture of it, as it is right now. */
export function snapshotOf(source: HTMLElement): HTMLElement {
  const copy = source.cloneNode(true) as HTMLElement;
  const from = document.createTreeWalker(source, NodeFilter.SHOW_ELEMENT);
  const to = document.createTreeWalker(copy, NodeFilter.SHOW_ELEMENT);
  const standIns: Element[] = [];
  // The two trees are the same shape until the stand-ins go in, after the walk.
  for (let a: Node | null = from.currentNode, b: Node | null = to.currentNode; a && b; a = from.nextNode(), b = to.nextNode()) {
    const orig = a as Element;
    const el = b as Element;
    if (orig.scrollTop || orig.scrollLeft) el.setAttribute(SCROLL_ATTR, `${orig.scrollTop},${orig.scrollLeft}`);
    if (orig instanceof HTMLCanvasElement && orig.width > 0 && orig.height > 0) {
      try {
        (el as HTMLCanvasElement).getContext("2d")?.drawImage(orig, 0, 0);
      } catch { /* a canvas that cannot be read stays blank */ }
    }
    if (STAND_INS.has(orig.tagName) || orig.tagName.includes("-")) standIns.push(el);
    // Nothing in the copy may answer for the window: no ids (an SVG keeps its
    // own, which its gradients point at), no test ids, no form names — a
    // copied checked radio would uncheck the live one of the same name.
    if (!(el instanceof SVGElement)) el.removeAttribute("id");
    for (const attr of ["name", "form", "data-testid", "autofocus", "autoplay"]) el.removeAttribute(attr);
  }
  for (const el of standIns) {
    const box = document.createElement("div");
    const cls = el.getAttribute("class");
    const style = el.getAttribute("style");
    if (cls) box.setAttribute("class", cls);
    if (style) box.setAttribute("style", style);
    // A custom element's own children are plain markup: keep them.
    if (el.tagName.includes("-")) box.append(...Array.from(el.childNodes));
    el.replaceWith(box);
  }
  copy.setAttribute("inert", "");
  copy.setAttribute("aria-hidden", "true");
  copy.style.animation = "none";
  // A window kept mounted off screen (page.tsx) is hidden; its picture is not.
  copy.style.visibility = "";
  copy.style.opacity = "";
  return copy;
}

const liveWindows = new Map<string, HTMLElement>();
const snapshots = new Map<string, HTMLElement>();
const windowRefs = new Map<string, (el: HTMLElement | null) => (() => void) | undefined>();

/**
 * The ref for the phone's window element (page.tsx), one per window id so it
 * keeps its identity across renders. It knows the live element while the
 * window is on screen, and photographs it the moment it leaves — before React
 * takes it out of the document, while it still has its layout and scroll.
 */
export function phoneWindowRef(windowId: string) {
  let ref = windowRefs.get(windowId);
  if (!ref) {
    ref = (el: HTMLElement | null) => {
      if (!el) return undefined;
      liveWindows.set(windowId, el);
      return () => {
        if (liveWindows.get(windowId) === el) liveWindows.delete(windowId);
        try {
          snapshots.set(windowId, snapshotOf(el));
        } catch { /* a card without a picture still has the app's icon */ }
      };
    };
    windowRefs.set(windowId, ref);
  }
  return ref;
}

/** The picture a card shows: the window on screen photographed now, else its last snapshot. */
function takeSnapshot(windowId: string): HTMLElement | null {
  const live = liveWindows.get(windowId);
  if (live) {
    try {
      snapshots.set(windowId, snapshotOf(live));
    } catch { /* keep the older picture, if any */ }
  }
  return snapshots.get(windowId) ?? null;
}

/** Forgets the windows that are no longer open. */
function forgetClosed(open: ReadonlySet<string>) {
  for (const map of [liveWindows, snapshots, windowRefs]) {
    for (const id of [...map.keys()]) if (!open.has(id)) map.delete(id);
  }
}

/** Test seam: the windows Recents still holds an element or a picture of. */
export function heldPhoneWindowsForTests(): string[] {
  return [...new Set([...liveWindows.keys(), ...snapshots.keys()])];
}

/** Test seam. */
export function resetPhoneSnapshotsForTests() {
  liveWindows.clear();
  snapshots.clear();
  windowRefs.clear();
}

// ─── The overview ───

/** How long a card swiped away takes to fly off before its window closes. */
export const CARD_LEAVE_MS = 180;

function Snapshot({ windowId, screenW, screenH, scale, fallback }: {
  windowId: string;
  screenW: number;
  screenH: number;
  scale: number;
  fallback: ReactNode;
}) {
  const host = useRef<HTMLDivElement>(null);
  const [missing, setMissing] = useState(false);
  useLayoutEffect(() => {
    const target = host.current;
    const picture = takeSnapshot(windowId);
    if (!target || !picture) {
      setMissing(true);
      return;
    }
    setMissing(false);
    target.appendChild(picture);
    // Scroll offsets apply once the copy is laid out.
    const scrolled = [picture, ...Array.from(picture.querySelectorAll<HTMLElement>(`[${SCROLL_ATTR}]`))];
    for (const el of scrolled) {
      const [top, left] = (el.getAttribute(SCROLL_ATTR) ?? "").split(",").map(Number);
      if (top) el.scrollTop = top;
      if (left) el.scrollLeft = left;
    }
    return () => { picture.remove(); };
  }, [windowId]);
  return (
    <>
      <div
        ref={host}
        aria-hidden="true"
        className="pointer-events-none absolute left-0 top-0 origin-top-left overflow-hidden"
        // The window's own `fixed inset-0` resolves against this box: a
        // transformed element is the containing block of fixed descendants.
        style={{ width: screenW, height: screenH, transform: `scale(${scale})` }}
      />
      {missing && fallback}
    </>
  );
}

function RecentsCard({ win, width, height, screenW, screenH, onSwitch, onClose }: {
  win: PhoneRecentsWindow;
  width: number;
  height: number;
  screenW: number;
  screenH: number;
  onSwitch: (id: string) => void;
  onClose: (id: string) => void;
}) {
  const { t } = useT();
  const drag = useRef<{ pointer: number; samples: Sample[]; vertical: boolean } | null>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  // Only once the drag is the card's: sideways stays the strip's scroll.
  useConsumedTouchMoves(() => [cardRef.current], () => !!drag.current?.vertical);
  const swallowClick = useRef(false);
  const leaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [lift, setLift] = useState(0);
  const [dragging, setDragging] = useState(false);
  const [leaving, setLeaving] = useState(false);
  useEffect(() => () => { if (leaveTimer.current) clearTimeout(leaveTimer.current); }, []);

  const close = () => {
    if (leaving) return;
    setLeaving(true);
    setLift(height * 1.4);
    leaveTimer.current = setTimeout(() => onClose(win.id), CARD_LEAVE_MS);
  };
  const sample = (e: ReactPointerEvent): Sample => ({ x: e.clientX, y: e.clientY, t: performance.now() });

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || drag.current || leaving) return;
    swallowClick.current = false;
    drag.current = { pointer: e.pointerId, samples: [sample(e)], vertical: false };
  };
  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d || e.pointerId !== d.pointer) return;
    const p = sample(e);
    d.samples.push(p);
    if (!d.vertical && cardDragIsVertical(d.samples[0], p)) {
      // Up and away: the card's. Sideways stays the strip's scroll
      // (`touch-action: pan-x`), which cancels this pointer.
      d.vertical = true;
      swallowClick.current = true;
      setDragging(true);
      e.currentTarget.setPointerCapture?.(e.pointerId);
    }
    if (d.vertical) setLift(Math.max(0, d.samples[0].y - p.y));
  };
  const onPointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d || e.pointerId !== d.pointer) return;
    drag.current = null;
    setDragging(false);
    if (!d.vertical) return;
    d.samples.push(sample(e));
    if (cardSwipeOutcome(d.samples, height) === "close") close();
    else setLift(0);
  };
  const onPointerCancel = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (drag.current?.pointer !== e.pointerId) return;
    drag.current = null;
    setDragging(false);
    if (!leaving) setLift(0);
  };
  // True for the click that ends a drag: it is swallowed, once.
  const dragClick = () => {
    const was = swallowClick.current;
    swallowClick.current = false;
    return was;
  };

  const iconAndName = (
    <span className="flex min-w-0 items-center gap-2">
      <span className="flex h-6 w-6 shrink-0 items-center justify-center" aria-hidden="true">{win.icon}</span>
      <span className="truncate text-sm font-medium text-white/90">{win.title}</span>
    </span>
  );

  return (
    <div
      ref={cardRef}
      data-testid="phone-recents-card"
      data-window-id={win.id}
      className="flex shrink-0 flex-col gap-2"
      style={{
        width,
        scrollSnapAlign: "center",
        touchAction: "pan-x",
        transform: `translateY(${-lift}px)`,
        opacity: leaving ? 0 : Math.max(0.3, 1 - lift / (height * 1.2)),
        transition: dragging ? "none" : `transform ${CARD_LEAVE_MS}ms ease, opacity ${CARD_LEAVE_MS}ms ease`,
      }}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerCancel}
    >
      <div className="flex h-8 items-center justify-between gap-2 px-1">
        {iconAndName}
        <button
          type="button"
          onClick={() => { if (!dragClick()) close(); }}
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-white/70 hover:bg-white/10 active:bg-white/15 cursor-pointer"
          title={t("shelf.recentsClose", { name: win.title })}
          aria-label={t("shelf.recentsClose", { name: win.title })}
          data-testid="phone-recents-close"
        >
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" aria-hidden="true">
            <path d="M6 6l12 12M18 6L6 18" />
          </svg>
        </button>
      </div>
      <div
        className="relative overflow-hidden rounded-2xl border border-white/10 bg-[#0d1117] shadow-2xl"
        style={{ width, height }}
      >
        <Snapshot
          windowId={win.id}
          screenW={screenW}
          screenH={screenH}
          scale={width / screenW}
          fallback={
            <div data-testid="phone-recents-placeholder" className="absolute inset-0 flex flex-col items-center justify-center gap-3">
              <span className="flex h-14 w-14 items-center justify-center [&>*]:scale-125" aria-hidden="true">{win.icon}</span>
              <span className="max-w-[80%] truncate text-sm text-white/70">{win.title}</span>
            </div>
          }
        />
        {/* The card's tap target lies OVER the picture, never around it: the
            picture is a copy of the app, buttons and all, and a button may
            hold no other. */}
        <button
          type="button"
          onClick={() => { if (!dragClick()) onSwitch(win.id); }}
          className="absolute inset-0 cursor-pointer"
          aria-label={t("shelf.recentsSwitchTo", { name: win.title })}
          title={t("shelf.recentsSwitchTo", { name: win.title })}
          data-testid="phone-recents-switch"
        />
      </div>
    </div>
  );
}

interface PhoneRecentsProps {
  open: boolean;
  /** Every open window on this desktop, minimized ones included, newest first. */
  windows: PhoneRecentsWindow[];
  onSwitch: (id: string) => void;
  onClose: (id: string) => void;
  /** Leave the overview for what was on screen. */
  onDismiss: () => void;
}

export default function PhoneRecents({ open, windows, onSwitch, onClose, onDismiss }: PhoneRecentsProps) {
  const { t } = useT();
  const openKey = windows.map((w) => w.id).join("\n");
  // Mounted for as long as the desktop is, phone layout or not, so the
  // snapshots of windows closed by any route — Back, a card, the app itself,
  // a desktop window after the phone layout widened — are let go.
  useEffect(() => {
    forgetClosed(new Set(openKey ? openKey.split("\n") : []));
  }, [openKey]);

  const dismissRef = useRef(onDismiss);
  useEffect(() => { dismissRef.current = onDismiss; });
  const dialogRef = useRef<HTMLDivElement>(null);
  // A dialog to the keyboard too: the focus moves in as it opens, Tab goes
  // round its cards and the bar's navigation (`data-phone-nav`, still up
  // beside it) — never to the app underneath, which stays mounted — and the
  // focus goes back where it was as it closes.
  useEffect(() => {
    if (!open) return;
    const dialog = dialogRef.current;
    const before = document.activeElement;
    dialog?.focus({ preventScroll: true });
    const onKey = (e: KeyboardEvent) => {
      // Stopped here: the chat, which may be open under the overview, closes on Escape too.
      if (e.key === "Escape") { e.stopPropagation(); dismissRef.current(); }
      if (e.key !== "Tab" || !dialog) return;
      e.preventDefault();
      const stops = [dialog, ...document.querySelectorAll<HTMLElement>("[data-phone-nav]")]
        .flatMap((root) => Array.from(root.querySelectorAll<HTMLElement>("button:not([disabled]), [href], [tabindex]:not([tabindex='-1'])")))
        .filter((el) => !el.closest("[inert]"));
      if (stops.length === 0) return;
      const at = stops.indexOf(document.activeElement as HTMLElement);
      const next = at === -1 ? (e.shiftKey ? stops.length - 1 : 0) : (at + (e.shiftKey ? -1 : 1) + stops.length) % stops.length;
      stops[next].focus();
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      const now = document.activeElement;
      if (before instanceof HTMLElement && before !== document.body && before.isConnected && (!now || now === document.body || dialog?.contains(now))) {
        before.focus({ preventScroll: true });
      }
    };
  }, [open]);

  if (!open) return null;

  const screenW = Math.max(1, window.innerWidth);
  const screenH = Math.max(1, window.innerHeight);
  // A card is the screen in miniature: as wide as leaves its neighbours
  // peeking in at both sides, and short enough for its title above it.
  const room = screenH - 160;
  const width = Math.round(Math.max(120, Math.min(screenW * 0.64, 340, (room * screenW) / screenH)));
  const height = Math.round((width * screenH) / screenW);
  const leaveOnEmptySpace = (e: ReactMouseEvent) => { if (e.target === e.currentTarget) onDismiss(); };

  return (
    <div
      ref={dialogRef}
      data-desk-part="recents"
      data-testid="phone-recents"
      role="dialog"
      aria-modal="true"
      aria-label={t("shelf.recents")}
      tabIndex={-1}
      className="fixed inset-0 flex flex-col outline-none"
      style={{
        // Over every window and the home grid, under the bar: the handle and
        // the recents button stay reachable while it is up.
        zIndex: DESKTOP_LAYERS.shelf - 1,
        background: "rgba(8, 10, 14, 0.86)",
        paddingTop: "env(safe-area-inset-top)",
        paddingBottom: `calc(${PHONE_HANDLE_PX}px + env(safe-area-inset-bottom))`,
      }}
      onClick={leaveOnEmptySpace}
    >
      {windows.length === 0 ? (
        <div className="flex flex-1 items-center justify-center" onClick={leaveOnEmptySpace}>
          <p data-testid="phone-recents-empty" className="text-sm text-white/60">{t("shelf.recentsEmpty")}</p>
        </div>
      ) : (
        <div
          data-testid="phone-recents-strip"
          className="flex flex-1 items-center gap-4 overflow-x-auto overflow-y-hidden [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          style={{ scrollSnapType: "x mandatory", paddingInline: Math.max(16, (screenW - width) / 2), overscrollBehavior: "contain" }}
          onClick={leaveOnEmptySpace}
        >
          {windows.map((win) => (
            <RecentsCard
              key={win.id}
              win={win}
              width={width}
              height={height}
              screenW={screenW}
              screenH={screenH}
              onSwitch={onSwitch}
              onClose={onClose}
            />
          ))}
        </div>
      )}
    </div>
  );
}
