'use client'

import React, { useEffect, useLayoutEffect, useState, useCallback, useRef, memo } from 'react'
import * as kv from '@/lib/client-kv'
import { useT } from '@/lib/i18n'
import { useTr } from '@/lib/i18n-floor'
import { type MascotPhraseSet } from '@/lib/mascot-phrases'
import { isPhraseCompatible } from '@/lib/mascot-language'
import { NEUTRAL_PACK } from '@/lib/mascot-packs'
import { frenzyQuotesFor } from '@/lib/mascot-frenzy'
import { fetchUserName, fetchPhraseSet, initialPhraseSet, clearPhraseCache, pickNameGreeting, type MascotLine } from '@/lib/mascot-client'
import { MASCOT_KEYFRAMES } from '@/lib/mascot-styles'
import { getDeskScreens, mainInsets, mainScreen } from '@/lib/desktop-screens'
import { useDeskScreens } from '@/lib/use-desk-screens'

/**
 * The stretch of screen the mascot lives on: the viewport, or — when the
 * desktop is spread over a row of monitors — the MAIN monitor, so it walks
 * the shelf it stands on instead of strolling across the gap onto a monitor
 * with no shelf. Its x is a share of this width and its floor this bottom.
 */
function stage() {
  const m = mainScreen()
  return { x: m.x, w: m.width || 1, bottom: m.y + m.height, h: m.height || 1 }
}

/** The CSS x of the mascot's centre: the `vw` it has always been on one screen. */
function stageX(pct: number): string {
  if (!getDeskScreens()) return `${pct}vw`
  const s = stage()
  return `${(s.x + (pct / 100) * s.w).toFixed(2)}px`
}
import { fetchPetStatus, PET_CHANGED_EVENT, type PetStatus } from '@/lib/pet-client'
import { PET_NEUTRAL_PACK, petSafePhrasesSync } from '@/lib/mascot-pet-voice'
import PetSprite from '@/components/PetSprite'
import EggMascot from '@/components/EggMascot'
import { BLINK_EVERY_MS, eyesClip, petLayout, widestFreeSpan, PET_BODY_PX, MASCOT_SHELF_Z_INDEX, type PetLayout, type Span } from '@/lib/pet-layout'
import { pickSpinnerVerb } from '@/lib/spinner-verbs'
import { MASCOT_MOVE_EVENT, type MascotMove, type MascotMoveDetail } from '@/lib/mascot-move'
import DeskGlyph, { useDeskMenu } from '@/components/DeskGlyph'
import { useWakePage } from '@/lib/call/wake-listen'

// ── ClawBox Mascot — lazy, sarcastic, scandalous ──
//
// Speech-bubble phrases come from `/setup-api/mascot-lines` in the locale the
// UI is currently rendering; the hand-written pack for that locale is the
// fallback, and the language-free neutral pack is the floor (it is what the
// crab says on the very first tick, before the fetch resolves — never
// English, which would be wrong on nine of the ten locales).
//
// Every bubble passes through the language gate in `say()`: a string that is
// not script-compatible with the current locale is not rendered at all.

type MascotState = 'waddle' | 'idle' | 'sleep' | 'frenzy'

/**
 * What the mascot does by itself: it stands, a still picture that blinks, and
 * now and then — one action in five, every few minutes — it goes for a stroll.
 */
const MASCOT_ACTIONS: { state: 'waddle' | 'idle'; dur: [number, number]; weight: number }[] = [
  { state: 'waddle', dur: [6000, 12000],  weight: 1 },
  { state: 'idle',   dur: [30000, 60000], weight: 4 },
]

/**
 * How often the mascot repeats that this page listens for the wake phrase. The
 * microphone sign says it all the time; this only reminds, so it comes no more
 * often than the mascot's own small talk does (a stroll every few minutes, a
 * line on every other one).
 */
export const WAKE_REMINDER_MS = 10 * 60_000
/** The first one: soon after the listening starts, and not in the same blink as the sign. */
const WAKE_FIRST_MS = 2000
const WAKE_BUBBLE_MS = 5000

/** How long the eyes stay shut in a blink. */
const BLINK_MS = 180

// ── The ground the mascot stands on ──
//
// The crab lives on the desktop floor: `bottom: 8`, in front of the shelf,
// feet hidden behind it. A pet instead walks the TOP EDGE of the bottom bar,
// so it reads as standing ON the shelf.
//
// The bar is `ChromeShelf.tsx`, which carries `data-mascot-ground` — NOT
// `Taskbar.tsx`, which is not mounted by any surface in this app. Its height
// is `56px + env(safe-area-inset-bottom)`, so the ground line is measured off
// the live element rather than written down here: the inset is a device
// property and the whole bar re-lays out on resize.
const CRAB_GROUND_PX = 8
/** Roaming range, in vw of the body's CENTRE. */
const CRAB_WALK_RANGE = { min: 5, max: 88 }
/** Drag/physics range — wider than roaming, the crab may be thrown further. */
const CRAB_BOUNDS = { min: 2, max: 92 }
/** The crab's own body box. A pet's is `PET_BODY_PX`, which is smaller. */
const CRAB_BODY_PX = 150
/**
 * How the crab ART sits inside that box.
 *
 * Every offset in this file — the bubble at `bottom: 155`, the thinking dots,
 * the ZZZ cluster, the 60px drag hit-box, the ground line the feet stand on —
 * was measured against the original artwork, whose PNG carried a third of its
 * height as transparent padding below the crab: drawn `contain` into the
 * 150px box, the visible crab was ~73px wide and ~61px tall with its feet
 * 50px above the box's bottom edge (i.e. standing on the shelf's top edge,
 * the box overlapping the bar). `public/clawbox-crab.png` is now a tight
 * square (186x146 px of crab in 192x192), so the same footprint is reproduced
 * explicitly: a 78px square whose art lands ~76px wide, ~59px tall, with its
 * feet 42 + 8.5 ≈ 50px up. Change these together with the artwork, never one
 * without the other.
 */
const CRAB_ART_PX = 78
const CRAB_ART_BOTTOM_PX = 42
/**
 * The still crab with its eyes shut, worn by the fail-open body while it
 * sleeps — the still above has them open, and a sleeping crab must not.
 * Cut from the sheet's sleep row by scripts/generate-crab-still.mjs at the
 * same scale and foot line as `/clawbox-crab.png`, so swapping the two moves
 * nothing but the eyes.
 */
const CRAB_SLEEP_SRC = '/clawbox-crab-sleep.png'

/** The eyes of that still, in its own 192 px. Its face sits 4 px lower than the
 *  open-eyed one, so a blink lifts it by that. */
const CRAB_ART_SCALE = CRAB_ART_PX / 192
const CRAB_EYES_CLIP = eyesClip([[56, 90, 34, 32], [102, 90, 34, 32]], CRAB_ART_SCALE)
const CRAB_EYES_LIFT_PX = 4 * CRAB_ART_SCALE

/**
 * Clearance between the top of the pet's VISIBLE ART and its bubble.
 *
 * Measured off the drawing, not the cell. A Petdex sheet insets its character
 * inside the 192x208 cell by an amount that differs per pet and per animation
 * row, so anchoring to the cell made the same 26px read as anything from 29px
 * (boba) to 56px (cash-cuy facepalming). `petLayout().headPx` is how far the
 * row's tallest frame actually reaches above the ground line, so the gap above
 * the head is now the same number for every pet in every state. Large enough to
 * swallow the bubble's own 6px tail and still leave an obvious gap.
 */
const PET_BUBBLE_GAP_PX = 26
/** Breathing room between a bubble and the edge of the screen. */
const BUBBLE_EDGE_MARGIN_PX = 8

/**
 * Where the mascot paints.
 *
 * The pet's layer (`MASCOT_SHELF_Z_INDEX`, shared with the fresh-box egg) is
 * defined in `pet-layout.ts` next to `PET_BODY_PX`. The crab keeps its own:
 * it sits above the shelf (10000) and always has — it is ClawBox's own
 * decoration and OpenClaw's rendering does not move.
 */
const PET_Z_INDEX = MASCOT_SHELF_Z_INDEX
const CRAB_Z_INDEX = 10001

/**
 * A pet falls harder than the crab.
 *
 * The crab's 800 px/s² is a deliberately floaty, cartoon arc for a mascot that
 * lives on the open desktop. A pet is thrown at a taskbar a few hundred pixels
 * below it, and the same numbers left it drifting: ~390 px above the bar 2.6 s
 * after release, ~6 s to settle. These land it in about a second without
 * turning the throw into a drop.
 */
const PET_PHYSICS = { gravity: 2400, friction: 420, bounciness: 0.42 }
/** The crab's, unchanged — its arc is part of how OpenClaw's desktop reads. */
const CRAB_PHYSICS = { gravity: 800, friction: 200, bounciness: 0.6 }

/** A pet strolls at a fixed px/s, so it does not sprint on a wide screen. */
const PET_WALK_SPEED_PX_S = 42
/** How far one stroll travels, in px, before the lane clamps it. */
const PET_WALK_DISTANCE_PX = { min: 90, max: 280 }
const PET_WALK_MS = { min: 2500, max: 12000 }

/**
 * How long the mascot stands still before its position is stored. Nothing
 * reads the stored position until the next page load, so there is no hurry;
 * see `saveCrabPos`.
 */
const POSITION_SETTLE_MS = 1000

interface Range { min: number; max: number }

/**
 * Take pointer capture, tolerating a pointer id that is not live.
 *
 * `setPointerCapture` throws `NotFoundError` when no active pointer carries the
 * id — a programmatic `element.click()` and an assistive-technology activation
 * both reach the handler with one. The optional call only ever guarded a
 * MISSING METHOD, so those paths surfaced an uncaught error out of the mascot.
 */
function capturePointer(e: React.PointerEvent) {
  try {
    (e.target as HTMLElement).setPointerCapture?.(e.pointerId)
  } catch {
    // Nothing to capture. Real pointers are unaffected; a synthetic click has
    // no drag to retarget in the first place.
  }
}

const clampTo = (range: Range, v: number) => Math.min(range.max, Math.max(range.min, v))

/** The tighter of two ranges, collapsed to a point if they do not overlap. */
function intersectRange(a: Range, b: Range): Range {
  const min = Math.max(a.min, b.min)
  const max = Math.min(a.max, b.max)
  return min < max ? { min, max } : { min: (min + max) / 2, max: (min + max) / 2 }
}

/** A stroll: where it starts and ends (vw of the stage) and how long it takes. */
export interface WalkPlan { startX: number; target: number; ms: number }

/** The stroll's speed curve: easeInOutQuad. */
function walkEase(t: number): number {
  return t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2
}

/**
 * Where a stroll has the body `elapsed` ms in, clamped to the lane as it is
 * now. The ONE formula a walk is drawn by, whichever way it is drawn — the
 * frame loop asks it every frame, the Web Animation is built from it and read
 * back through it (see `walkKeyframes`).
 */
export function walkXAt(lane: Range, plan: WalkPlan, elapsed: number): number {
  const t = Math.min(elapsed / plan.ms, 1)
  return clampTo(lane, plan.startX + (plan.target - plan.startX) * walkEase(t))
}

/**
 * How many evenly spaced points of the stroll its Web Animation passes
 * through. Between two of them the animation moves in a straight line, and the
 * curve it stands in for is never further than 1/(2·N²) of the distance from
 * that line — under a hundredth of a pixel for the longest stroll, 280 px.
 * That is below what the screen can show: measured in Chromium, the stroll
 * drawn this way and by the frames at the same moments differs by at most
 * 9/255 on the crab's anti-aliased edge, which is exactly what moving the
 * frame-drawn crab by 0.01 px does on its own.
 */
export const WALK_KEYFRAMES = 120

/**
 * The points a stroll's Web Animation passes through: `WALK_KEYFRAMES` evenly
 * spaced ones, plus the moments the stroll crosses an edge of the lane. A body
 * that starts outside the lane (thrown past it) is held at the edge until the
 * curve comes back inside, and that corner has to be a keyframe of its own or
 * the straight segment over it would cut it.
 */
export function walkKeyframes(lane: Range, plan: WalkPlan, transformAt: (x: number) => string): Keyframe[] {
  const offsets = new Set<number>()
  for (let i = 0; i <= WALK_KEYFRAMES; i++) offsets.add(i / WALK_KEYFRAMES)
  const span = plan.target - plan.startX
  if (span !== 0) {
    for (const edge of [lane.min, lane.max]) {
      // The share of the way the edge lies at, inverted through the curve.
      const r = (edge - plan.startX) / span
      if (r > 0 && r < 1) offsets.add(r <= 0.5 ? Math.sqrt(r / 2) : 1 - Math.sqrt(2 * (1 - r)) / 2)
    }
  }
  return [...offsets].sort((a, b) => a - b).map((offset) => ({
    offset,
    transform: transformAt(walkXAt(lane, plan, offset * plan.ms)),
  }))
}

/** No lane at all: where a walk would be if nothing stopped it. */
const ANYWHERE: Range = { min: -Infinity, max: Infinity }

/** An animation's clock as a plain number of ms (0 while it has none yet). */
function animationMs(a: Animation): number {
  return typeof a.currentTime === 'number' ? a.currentTime : 0
}

function ClawBoxMascot({ onTap, frozen, thinking, onPositionChange, rightInset, leftInset }: { onTap?: (x?: number) => void; frozen?: boolean; thinking?: boolean; onPositionChange?: (x: number) => void; rightInset?: number; leftInset?: number } = {}) {
  const { locale, localeResolved } = useT()
  const tr = useTr()
  // The verb at the thinking dots, picked once per thinking episode so it
  // reads as one word for one wait, not a slot machine.
  const [thinkingVerb, setThinkingVerb] = useState<string | null>(null)
  useEffect(() => {
    if (!thinking) { setThinkingVerb(null); return }
    setThinkingVerb((prev) => pickSpinnerVerb(prev))
  }, [thinking])
  // Read by `say()` — the language gate must judge against the locale the UI
  // is rendering RIGHT NOW, and `say` is a stable callback.
  //
  // Empty until the provider's `pref:ui_language` fetch lands. Every
  // I18nProvider starts at a PROVISIONAL "en", and the first bubble is
  // scheduled 500ms (sleep-resume) to 2000ms after mount — squarely inside
  // that window. Gating against the provisional value would wave English
  // through on a Bulgarian box; gating against "" fails closed, so only
  // script-neutral lines (the neutral pack) render until the language is
  // known. See `isPhraseCompatible`: an unknown locale allows "neutral" only.
  const gateLocale = localeResolved ? locale : ''
  const localeRef = useRef(gateLocale)
  localeRef.current = gateLocale
  const frozenRef = useRef(false)
  const chatOpenRef = useRef(frozen)
  chatOpenRef.current = frozen
  const onPositionChangeRef = useRef(onPositionChange)
  onPositionChangeRef.current = onPositionChange
  // ─── All mutable state in refs to avoid stale closures ───
  const DEFAULT_POS = { x: 85 }
  const savedPos = useRef<{ x: number } | null>(null)
  if (savedPos.current === null) {
    savedPos.current = kv.getJSON<{ x: number }>('clawbox-crab-pos') ?? DEFAULT_POS
  }
  const xRef = useRef(savedPos.current?.x ?? DEFAULT_POS.x)
  const [mounted, setMounted] = useState(false)

  // Speech
  const [speech, setSpeech] = useState('')
  const speechTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  /** What the bubble says, also between `say` and the render that shows it. */
  const speechRef = useRef(speech)
  speechRef.current = speech
  const say = useCallback((line: string | MascotLine | null | undefined, ms = 3000) => {
    // Call sites index phrase-category arrays; an empty category yields
    // `undefined`, and the destructuring below would throw from inside a timer
    // (the frenzy and sleep cycles both call `say` on an interval). Bail here,
    // once, rather than guarding every call site.
    if (line == null) return
    const template = typeof line === 'string' ? line : line.template
    const text = typeof line === 'string' ? line : line.text
    // ── INV-1 render gate ──
    // Nothing reaches a bubble unless it is script-compatible with the UI
    // locale. Judged on the TEMPLATE, before `{name}` was substituted: the
    // owner's name may be in any script and must not silence the crab.
    if (!isPhraseCompatible(template, localeRef.current)) return
    // Clear any in-flight clear timer first: without this, an older bubble's
    // timeout fires and blanks a newer bubble early (visible flicker during
    // frenzy / rapid taps), and a late fire can setState after unmount.
    if (speechTimerRef.current) clearTimeout(speechTimerRef.current)
    speechRef.current = text
    setSpeech(text)
    speechTimerRef.current = setTimeout(() => setSpeech(''), ms)
  }, [])
  const sayRef = useRef<((line: string | MascotLine, ms?: number) => void) | null>(null)
  sayRef.current = say

  // Simple sleeping state (no tamagotchi engine)
  const [isSleeping, setIsSleeping] = useState(false)
  const isSleepingRef = useRef(false)
  isSleepingRef.current = isSleeping

  // Hidden state (persisted) + context menu
  const [hidden, setHiddenState] = useState(() => {
    if (typeof window === 'undefined') return false
    return kv.get('clawbox-mascot-hidden') === '1'
  })
  // Mirrors `hidden` so the show/hide event handlers can read it without a
  // dependency and without an updater. Seeded from the same initializer, and
  // advanced by `applyHidden` — the only writer, because the raw setter is
  // renamed out of reach. A mirror advanced by convention is an invisible lost
  // write, and the purity rule cannot see one: it reports side effects INSIDE
  // an updater, never a missing ref advance outside one.
  const hiddenRef = useRef(hidden)
  const applyHidden = useCallback((next: boolean) => {
    hiddenRef.current = next
    setHiddenState(next)
  }, [])
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number } | null>(null)
  const ctxMenuRef = useDeskMenu(ctxMenu)
  const ctxOpenedAt = useRef(0)

  // ── Which body this mascot wears ──
  //
  // Every edition wears the pet the user picked in Settings → Appearance
  // (since 2026-09-07 OpenClaw has the same picker, on ClawBox's own store).
  // With NO pet picked the route's `placeholder` decides: the crab wherever
  // ClawBox's own harness runs, the egg on a Hermes-only box — the crab is
  // ClawBox's own brand and is not offered on a device that does not run
  // ClawBox's own harness.
  //
  // Since 2026-09-17 that crab ARRIVES AS A PET: the route answers the brand
  // body (`vibrant-clawd`, bundled — src/lib/pet-builtin.ts) with `brand: true`
  // where the placeholder is the crab, so this component gets a descriptor
  // rather than nothing and the nine-state sheet replaces the still PNG. The
  // `<img src="/clawbox-crab.png">` below is now only the FAIL-OPEN body: an
  // unreachable route, a server that predates the pack, or a bundled sheet this
  // build could not read. It stays for exactly that reason.
  //
  // `null` means "not known yet". We hold the whole mascot back for that one
  // round-trip rather than painting a crab and swapping it: a Hermes box must
  // never flash the crab, and on OpenClaw the delay is a local fetch on a
  // decoration that idles for two seconds before its first move anyway.
  //
  // A fresh Hermes box has no pet installed (upstream installs none, and the
  // first one is a ~2.2 MB download), so `supported && !active` wears the
  // fresh-box egg (`EggMascot`) instead — a placeholder that sits on the shelf
  // and hatches a random curated pet when clicked (the picker still changes it). Still no crab: that is
  // ClawBox's own brand, not a stand-in on someone else's harness. The body
  // choice itself is the guard ladder just above the render (search
  // `EggMascot`).
  const [petStatus, setPetStatus] = useState<PetStatus | null>(null)
  const petStatusRef = useRef<PetStatus | null>(null)
  petStatusRef.current = petStatus
  useEffect(() => {
    let cancelled = false
    const load = () => { fetchPetStatus().then(s => { if (!cancelled) setPetStatus(s) }) }
    load()
    window.addEventListener(PET_CHANGED_EVENT, load)
    return () => { cancelled = true; window.removeEventListener(PET_CHANGED_EVENT, load) }
  }, [])
  const pet = petStatus?.supported ? petStatus.active : null
  /**
   * The body on screen is ClawBox's own crab, drawn from its sprite sheet.
   *
   * Since 2026-09-17 the brand crab is a nine-state pack (`vibrant-clawd`,
   * shipped in the repo) rather than a still PNG, so the pet path renders it —
   * every roam, throw, bubble, squash and hit box below is the pet's, tuned for
   * a sprite standing on the shelf, and none of it needed a second renderer.
   * Exactly two things still follow the BRAND rather than the sprite: what this
   * mascot calls itself (`data-mascot`), and its voice. A crab may say "claws".
   */
  const brandCrab = !!pet?.brand

  // ── Where this body may go ──
  //
  // Three numbers, all of which differ between the crab and a pet: the ground
  // line, the roaming range and the drag/physics bounds. Refs because the
  // movement code runs inside rAF loops and stable callbacks; `groundPx` is
  // mirrored into state because the resting `bottom` is a rendered style.
  const groundRef = useRef(CRAB_GROUND_PX)
  const [groundPx, setGroundPx] = useState(CRAB_GROUND_PX)
  // Over a row of monitors the floor is the MAIN monitor's bottom; `bottom` is
  // measured from the viewport's, so the gap between the two rides along
  // (0 with one screen).
  const deskScreens = useDeskScreens()
  const groundLift = deskScreens ? mainInsets().bottom : 0
  const walkRangeRef = useRef<Range>({ ...CRAB_WALK_RANGE })
  const boundsRef = useRef<Range>({ ...CRAB_BOUNDS })
  /** The body box currently worn. Read by the physics loop, which used to
   *  hardcode the crab's 150 and stopped a flung pet 38px short of the ceiling. */
  const bodyPxRef = useRef(CRAB_BODY_PX)
  bodyPxRef.current = pet ? PET_BODY_PX : CRAB_BODY_PX
  /**
   * How far the body is ABOVE its ground line, in px.
   *
   * The single vertical truth. It used to be split between an imperative
   * `bottom: 0px` + `translateY(-posY)` written by the physics loop and a
   * declarative `bottom: physicsActive ? 0 : groundPx` written by React, and
   * the two disagreed on every path where one ran without the other: the
   * mascot settled 56px INTO the taskbar (the imperative `bottom` stuck while
   * the translateY was gone), or dropped a whole ground height the instant
   * physics turned on with a stale `posY`. Now `bottom` is always `groundPx`
   * and every writer — physics, drag, the jump hop, the React render — puts
   * its offset here, so there is nothing left to desynchronise.
   */
  const liftRef = useRef(0)
  /** Re-run the ground/lane measurement. Set by the effect below. */
  const measureRef = useRef<(() => boolean) | null>(null)

  // The ground line and the roaming lane are LAID OUT, not animated, so this is
  // a layout effect: an ordinary effect let the pet paint one frame at the
  // crab's 8px desktop floor and then visibly jump onto the bar.
  useLayoutEffect(() => {
    // A new body is a new lane. A stroll the compositor draws runs a path fixed
    // against the old one, so it goes on as frames, which read the lane live.
    if (walkAnimRef.current) handOffWalkRef.current?.()
    if (!pet) {
      groundRef.current = CRAB_GROUND_PX
      walkRangeRef.current = { ...CRAB_WALK_RANGE }
      boundsRef.current = { ...CRAB_BOUNDS }
      measureRef.current = null
      setGroundPx(CRAB_GROUND_PX)
      return
    }
    let observer: ResizeObserver | null = null
    let observed: Element | null = null
    let watchable = true
    // Wrapped because this is decoration: a runtime without ResizeObserver —
    // or with a partial stand-in for one — must cost the mascot a live
    // remeasure, not its whole existence. An effect that throws unmounts the
    // tree, and the desktop would lose its mascot over a resize listener.
    const watch = (el: Element) => {
      if (observed === el || !watchable) return
      try {
        if (typeof ResizeObserver !== 'function') { watchable = false; return }
        observer?.disconnect()
        observer = new ResizeObserver(() => { measure() })
        observer.observe(el)
        observed = el
      } catch (err) {
        // Said once: `measure` runs on every resize, and a runtime with a
        // half-implemented stand-in would otherwise log on each one.
        console.warn('[mascot] could not watch the shelf for resizes:', err)
        watchable = false
        observer = null
        observed = null
      }
    }

    const measure = (): boolean => {
      const el = document.querySelector('[data-mascot-ground]') as HTMLElement | null
      if (!el) return false
      // Before the lane moves under it: a stroll the compositor draws is handed
      // to the frames at the place it has reached on the lane it was given.
      if (walkAnimRef.current) handOffWalkRef.current?.()
      const rect = el.getBoundingClientRect()
      const st = stage()
      const vw = st.w
      if (rect.width <= 0 || rect.height <= 0) return false
      // The shelf can REMOUNT (the dock re-renders when an app is installed),
      // which left the observer holding a detached node and only
      // `window.resize` still working. Re-point it at what is on screen now.
      watch(el)
      // The pet's feet sit on the bar's top edge; `bottom` is measured from
      // the viewport bottom, which is what the mascot's `position: fixed` uses.
      const ground = Math.max(0, Math.round(st.bottom - rect.top))
      groundRef.current = ground
      setGroundPx(ground)

      // The desktop icon grid's bottom padding is exactly the bar height, so
      // its lowest icons stand IN the pet's band — the pet covered the bottom
      // icon and, at a body box of `pointer-events: auto`, swallowed its clicks.
      // Subtract whatever actually intrudes rather than assuming a column
      // width: the grid is centred and its geometry changes with the viewport.
      const half = PET_BODY_PX / 2
      const bandTop = rect.top - PET_BODY_PX
      const blockers: Span[] = []
      document.querySelectorAll('[data-desktop-icon-id]').forEach((node) => {
        const r = (node as HTMLElement).getBoundingClientRect()
        if (r.width <= 0 || r.height <= 0) return
        if (r.bottom <= bandTop || r.top >= rect.top) return
        blockers.push({ lo: r.left, hi: r.right })
      })
      const free = widestFreeSpan(rect.left, rect.right, blockers)
      // Only honour the gap if a pet can actually stroll in it; a desktop
      // packed edge to edge should leave it on the bar, not pin it to a point.
      const usable = free.hi - free.lo >= PET_BODY_PX * 3 ? free : { lo: rect.left, hi: rect.right }

      // The shelf is full-bleed today, so this mostly reproduces the crab's
      // own range — but it is derived from the bar rather than assumed, which
      // is what keeps the pet ON it if the bar is ever inset or centred.
      const onBar: Range = {
        min: ((usable.lo - st.x + half) / vw) * 100,
        max: ((usable.hi - st.x - half) / vw) * 100,
      }
      // Mutated in place, never replaced: an in-flight walk captures the range
      // object once and clamps against it for the next 6-12 s, so handing out
      // a NEW object on resize left that walk driving the pet off the new bar.
      const walk = intersectRange(onBar, CRAB_WALK_RANGE)
      walkRangeRef.current.min = walk.min
      walkRangeRef.current.max = walk.max
      const bounds = intersectRange(onBar, CRAB_BOUNDS)
      boundsRef.current.min = bounds.min
      boundsRef.current.max = bounds.max
      xRef.current = clampTo(boundsRef.current, xRef.current)
      updateCrabPosRef.current?.()
      return true
    }
    measureRef.current = measure

    // The shelf can mount after the mascot does. A single failed
    // querySelector used to leave the pet standing at the crab's 8px floor,
    // behind the bar, for the rest of the session — this effect only re-runs
    // when the PET changes, which it never did.
    let retries = 0
    let timer: ReturnType<typeof setTimeout> | null = null
    const attempt = () => {
      timer = null
      if (measure()) return
      if (++retries > 40) {
        console.warn('[mascot] no [data-mascot-ground] on this surface; the pet keeps the desktop floor')
        return
      }
      timer = setTimeout(attempt, 100)
    }
    attempt()

    const onResize = () => { measure() }
    window.addEventListener('resize', onResize)
    return () => {
      if (timer) clearTimeout(timer)
      measureRef.current = null
      window.removeEventListener('resize', onResize)
      try { observer?.disconnect() } catch { /* same reason as above */ }
    }
  }, [pet])

  // A monitor added, removed or made main moves the stage under the mascot:
  // measure its lane and floor again and redraw it where it now stands.
  useEffect(() => {
    if (!measureRef.current?.()) updateCrabPosRef.current?.()
  }, [deskScreens])

  // Categorized phrase set for the current locale. Starts on whatever can be
  // had synchronously — the locale's pack if it is already in memory, the
  // language-free neutral pack otherwise — so the first bubble is never in
  // the wrong language. Re-fetches when the locale changes so a language
  // switch flips the bag immediately instead of at the next midnight expiry.
  const phrasesRef = useRef<MascotPhraseSet>(NEUTRAL_PACK)
  const sassLinesRef = useRef<string[]>(NEUTRAL_PACK.sass)

  // ── Crab lines are the crab's ──
  //
  // A pet never speaks a crab-literal line, in any category or locale. The
  // route already filters what it serves, but the filter is repeated here
  // because the client has two other sources the server never sees: the
  // synchronous first set (`initialPhraseSet`, drawn straight from the pack)
  // and the neutral floor. It also has to survive a pet being picked AFTER
  // the phrases were fetched — Settings fires PET_CHANGED_EVENT, and
  // re-deriving from the raw set is cheaper and quicker than another fetch.
  const rawPhrasesRef = useRef<MascotPhraseSet>(NEUTRAL_PACK)
  const petVoiceRef = useRef(false)
  /** The floor every category falls back to — crab-free while a pet is worn. */
  const neutralRef = useRef<MascotPhraseSet>(NEUTRAL_PACK)
  const applyVoice = useCallback((raw: MascotPhraseSet, loc: string) => {
    rawPhrasesRef.current = raw
    const next = petVoiceRef.current ? petSafePhrasesSync(raw, loc) : raw
    phrasesRef.current = next
    sassLinesRef.current = next.sass
  }, [])
  useEffect(() => {
    // `brandCrab` and not `!pet`: the filter exists so someone else's pet does
    // not claim the crab's anatomy, and the crab is not someone else's pet.
    petVoiceRef.current = !!pet && !brandCrab
    neutralRef.current = pet && !brandCrab ? PET_NEUTRAL_PACK : NEUTRAL_PACK
    applyVoice(rawPhrasesRef.current, locale)
  }, [pet, brandCrab, locale, applyVoice])

  // Per-effect token so a slow fetch from a stale locale (e.g. en→bg→en in
  // quick succession) can't overwrite the phrase set with the wrong language.
  const phraseFetchTokenRef = useRef(0)
  useEffect(() => {
    // Wait for the real locale. Seeding from the provisional "en" would hand
    // a non-English box the full ENGLISH pack (`packForSync('en')` — `en` is
    // the one pack bundled statically, so it is always "already loaded"), and
    // the fetch would ask the server for `?locale=en`, which unconditionally
    // kicks off a ~3 minute on-device generation for a language this box will
    // never show — and leaves the model busy when the real locale's request
    // arrives moments later. The refs stay on NEUTRAL_PACK until then.
    if (!localeResolved) return
    const load = () => {
      const myToken = ++phraseFetchTokenRef.current
      applyVoice(initialPhraseSet(locale), locale)
      fetchPhraseSet(locale).then((phrases) => {
        if (myToken !== phraseFetchTokenRef.current) return
        applyVoice(phrases, locale)
      })
    }
    load()
    // Settings just had the device generate a new batch. The client cache is
    // keyed by day, so without dropping it the new lines would not show up
    // until tomorrow — which reads as the button having done nothing. The
    // reloaded set goes through `applyVoice` like every other one, so a worn
    // pet does not start speaking crab lines just because they are new.
    const onRegenerated = () => { clearPhraseCache(); load() }
    window.addEventListener('clawbox-mascot-phrases-changed', onRegenerated)
    return () => window.removeEventListener('clawbox-mascot-phrases-changed', onRegenerated)
  }, [locale, localeResolved, applyVoice])

  // User name (from `ui_user_name` preference) — used in occasional name
  // greetings. Falls back to a randomly-picked friendly placeholder so
  // popups still feel personal even before the user sets a name.
  const userNameRef = useRef<string | null>(null)
  useEffect(() => {
    let cancelled = false
    fetchUserName().then(name => { if (!cancelled) userNameRef.current = name })
    const onChanged = () => { fetchUserName().then(name => { if (!cancelled) userNameRef.current = name }) }
    window.addEventListener('clawbox-user-name-changed', onChanged)
    return () => { cancelled = true; window.removeEventListener('clawbox-user-name-changed', onChanged) }
  }, [])

  // Resolve a name to use right now: the configured one, or a random
  // fallback from the current phrase set so the same placeholder doesn't
  // get stuck on screen.
  const resolveName = useCallback((): string => {
    if (userNameRef.current) return userNameRef.current
    const fallbacks = phrasesRef.current.nameFallbacks.length > 0
      ? phrasesRef.current.nameFallbacks
      : neutralRef.current.nameFallbacks
    return fallbacks[Math.floor(Math.random() * fallbacks.length)]
  }, [])

  // Close context menu on click/right-click elsewhere, or on Escape.
  useEffect(() => {
    if (!ctxMenu) return
    const close = (e: Event) => {
      if (Date.now() - ctxOpenedAt.current < 100) return
      e.preventDefault()
      setCtxMenu(null)
    }
    // Escape closes the innermost thing open, and while this menu is up that
    // is the menu — so it is taken on the document's capture phase and stopped
    // there, the way HeaderDropdown's list and the desktop's dialogs take it.
    // Without it the menu ignored the key entirely and only an outside click
    // would dismiss it.
    const closeOnEscape = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      e.stopPropagation()
      setCtxMenu(null)
    }
    window.addEventListener('click', close)
    window.addEventListener('contextmenu', close)
    document.addEventListener('keydown', closeOnEscape, true)
    return () => {
      window.removeEventListener('click', close)
      window.removeEventListener('contextmenu', close)
      document.removeEventListener('keydown', closeOnEscape, true)
    }
  }, [ctxMenu])

  // ─── DOM refs for direct manipulation (no React re-renders during animation) ───
  const crabElRef = useRef<HTMLDivElement>(null)
  const jumpYRef = useRef(0)
  const facingRef = useRef<'left' | 'right'>('right')
  /** The pet's bubble, its measured width, and the clamp that keeps it on
   *  screen — see `positionBubble`. */
  const bubbleElRef = useRef<HTMLDivElement>(null)
  const bubbleWRef = useRef(0)
  const positionBubbleRef = useRef<(() => void) | null>(null)

  // ─── Render state (only for things that need React re-render) ───
  const [facing, setFacing] = useState<'left' | 'right'>('right')
  const [state, setState] = useState<MascotState>('idle')
  const [frenzy, setFrenzy] = useState(false)
  // Read by `doAction`, which is a stable callback and would otherwise close
  // over a stale `frenzy`. See the bail-out there.
  const frenzyRef = useRef(false)
  const [moneyParticles, setMoneyParticles] = useState<{id: number; x: number; delay: number; duration: number; emoji: string}[]>([])
  const [damageFloaters, setDamageFloaters] = useState<{id: number; dmg: number; x: number}[]>([])
  const stateTimeout = useRef<ReturnType<typeof setTimeout>>(null)
  const walkInterval = useRef<ReturnType<typeof setInterval>>(null)
  /** A stroll the compositor is drawing, and its plan — see `walkAnimated`. */
  const walkAnimRef = useRef<{ anim: Animation; plan: WalkPlan } | null>(null)
  /** Hand an animated stroll to the frame loop. Set where it is defined. */
  const handOffWalkRef = useRef<(() => void) | null>(null)
  /** The frame loop, for itself to start over from. Set where it is defined. */
  const walkOnFramesRef = useRef<((plan: WalkPlan, startTime: number) => void) | null>(null)
  const frenzyTimeout = useRef<ReturnType<typeof setTimeout>>(null)
  const frenzyIntervalsRef = useRef<ReturnType<typeof setInterval>[]>([])
  const doActionRef = useRef<() => void>(() => {})
  /** Where the assistant asked the mascot to go, until it sets off (`doAction`). */
  const orderRef = useRef<Exclude<MascotMove, 'stop'> | null>(null)
  /** The page's first action (or the nap it resumes): an order comes before it. */
  const firstActionRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const draggingRef = useRef(false)
  /** A walk is under way (`walkTo` until `standStill`). */
  const walkingRef = useRef(false)
  const dragOffsetRef = useRef({ x: 0, y: 0 })
  // ImpactJS-style physics engine state
  const physicsRef = useRef({
    active: false,
    velX: 0,        // px/s
    velY: 0,        // px/s
    posY: 0,        // px from bottom of screen
    /** Ignore platforms until the next real landing — how the mascot steps
     *  OFF a desktop icon it settled on instead of re-landing on it forever. */
    dropThrough: false,
    /** Told to stop in the air: no bounce, and the long rest once it is down. */
    settle: false,
    gravity: 800,   // px/s² — lighter, more floaty
    friction: 200,  // px/s decel — less friction, slides more
    bounciness: 0.6,
    minBounceVel: 40,
    maxVel: 2500,   // higher max so you can really fling it
    lastTime: 0,
    lastPointerX: 0,
    lastPointerY: 0,
    lastPointerTime: 0,
  })
  const physicsRAF = useRef<number>(0)

  // ─── The stored position: written once a movement has settled ───
  //
  // `clawbox-crab-pos` is read exactly once, when the desktop loads, to put
  // the mascot back where it stood (`savedPos` above). It used to be written
  // by the same call as the transform: every animation frame of a walk, a
  // frenzy or the retreat from a docked chat, and again on each action's lane
  // measurement and each turn on the spot. client-kv throttles to a POST every
  // 500 ms, so that was two POSTs a second for as long as the mascot moved —
  // measured at ~0.4 a second around the clock, each one a rewrite of the
  // whole data/kv.json on the box's flash — for values nothing ever read.
  //
  // A request to save now only counts a move. One timer looks every
  // POSITION_SETTLE_MS and stores the position once nothing has moved since
  // its last look (one to two settle periods after the movement ended), and
  // never re-sends the value that is already stored. A reload in the middle of
  // a walk still brings the mascot back mid-walk: `pagehide` stores a
  // position that is still settling at once (see the effect below).
  //
  // A stroll the compositor draws (see `walkAnimated`) counts no moves while
  // it lasts — nothing writes the position frame by frame — so it is "still
  // moving" for as long as it runs, and a store in the middle of one reads the
  // body's place off the animation's clock first.
  const storedPosRef = useRef<string | null | undefined>(undefined)
  if (storedPosRef.current === undefined) storedPosRef.current = kv.get('clawbox-crab-pos')
  const moveSeqRef = useRef(0)
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  /** Bring `xRef` up to where an animated stroll has the body right now. */
  const syncWalkX = useCallback(() => {
    const w = walkAnimRef.current
    if (w) xRef.current = walkXAt(walkRangeRef.current, w.plan, animationMs(w.anim))
  }, [])

  /** Store the position now, unless it is the one already stored. True when it wrote. */
  const storeCrabPos = useCallback((): boolean => {
    if (saveTimerRef.current) { clearTimeout(saveTimerRef.current); saveTimerRef.current = null }
    syncWalkX()
    const value = JSON.stringify({ x: xRef.current })
    if (value === storedPosRef.current) return false
    storedPosRef.current = value
    kv.set('clawbox-crab-pos', value)
    return true
  }, [syncWalkX])

  /** The position moved: store it once it settles. Cheap enough for every frame. */
  const saveCrabPos = useCallback(() => {
    moveSeqRef.current++
    if (saveTimerRef.current) return
    const look = (seen: number) => {
      saveTimerRef.current = setTimeout(() => {
        // Still moving: look again a full settle period later.
        if (moveSeqRef.current !== seen || walkAnimRef.current) { look(moveSeqRef.current); return }
        storeCrabPos()
      }, POSITION_SETTLE_MS)
    }
    look(moveSeqRef.current)
  }, [storeCrabPos])

  // A position still settling when the mascot goes — the page reloading or
  // closing, or the desktop unmounting it — is stored at once, and on the way
  // out of the page sent as a request that outlives it.
  useEffect(() => {
    const onPageHide = () => {
      if ((saveTimerRef.current || walkAnimRef.current) && storeCrabPos()) kv.flush()
    }
    window.addEventListener('pagehide', onPageHide)
    return () => {
      window.removeEventListener('pagehide', onPageHide)
      if (saveTimerRef.current || walkAnimRef.current) storeCrabPos()
    }
  }, [storeCrabPos])

  /**
   * The mascot's transform, and the only place it is written.
   *
   * `translateY` is not optional here. It used to be missing from this path
   * entirely, so `jumpYRef` was written 60x/s by the jump and frenzy loops and
   * read by nothing — the pet played its `jumping` row glued to the ground
   * line. And `scaleX` used to be missing from the PHYSICS path, so a bubble
   * that spoke mid-throw (an impact reaction does) counter-flipped a flip that
   * was not applied and rendered its text mirror-reversed.
   */
  const crabTransformAt = useCallback((x: number) => {
    const scaleX = facingRef.current === 'left' ? -1 : 1
    const y = jumpYRef.current - liftRef.current
    return `translateX(calc(${stageX(x)} - 50%)) translateY(${y.toFixed(2)}px) scaleX(${scaleX})`
  }, [])
  const writeCrabTransform = useCallback(() => {
    // Something other than the stroll is drawing the mascot — a turn, a hop,
    // a new floor or stage. A stroll the compositor draws runs a path fixed
    // when it started and cannot take that in, so it goes on as frames from
    // here, which is what every stroll was (see `walkAnimated`).
    if (walkAnimRef.current) handOffWalkRef.current?.()
    const el = crabElRef.current
    if (!el) return
    el.style.transform = crabTransformAt(xRef.current)
    positionBubbleRef.current?.()
  }, [crabTransformAt])

  const updateCrabPos = useCallback(() => {
    writeCrabTransform()
    saveCrabPos()
  }, [writeCrabTransform, saveCrabPos])

  /**
   * Keep the pet's bubble on screen.
   *
   * It is centred on the body and capped at 210px with nothing clamping it
   * against the viewport, so at the left end of the lane it ran off the edge —
   * border, corner and leading glyph sliced off at x=0. Wrapping caps the
   * WIDTH; it never repositions. The shift is expressed in the shell's own
   * coordinate space, which is mirrored when the pet faces left, hence the sign.
   *
   * Imperative for the same reason the position is: the pet walks inside a rAF
   * loop that deliberately never re-renders React.
   */
  const bubbleTransformRef = useRef('')
  const positionBubble = useCallback(() => {
    const el = bubbleElRef.current
    const width = bubbleWRef.current
    if (!el || width <= 0) return
    const st = stage()
    const vw = st.w
    const centre = (xRef.current / 100) * vw
    const m = BUBBLE_EDGE_MARGIN_PX
    let shift = 0
    if (centre - width / 2 < m) shift = m - (centre - width / 2)
    else if (centre + width / 2 > vw - m) shift = vw - m - (centre + width / 2)
    const mirrored = facingRef.current === 'left'
    const local = (shift * (mirrored ? -1 : 1)).toFixed(2)
    const next = `translateX(calc(-50% + ${local}px)) scaleX(${mirrored ? -1 : 1})`
    // Called from the position writer, which runs every animation frame; most
    // frames do not move the bubble at all.
    if (next === bubbleTransformRef.current) return
    bubbleTransformRef.current = next
    el.style.transform = next
  }, [])
  positionBubbleRef.current = positionBubble
  // The ground/lane measurement runs before this callback exists in source
  // order, and re-clamps the mascot into the taskbar the moment it resolves.
  const updateCrabPosRef = useRef<(() => void) | null>(null)
  updateCrabPosRef.current = updateCrabPos

  // Wrapper setters that update refs + DOM directly (no React setState for position)
  const setX = useCallback((v: number | ((p: number) => number)) => {
    // Before the new value lands: handing a stroll over reads its own place.
    if (walkAnimRef.current) handOffWalkRef.current?.()
    if (typeof v === 'function') xRef.current = v(xRef.current)
    else xRef.current = v
    updateCrabPos()
  }, [updateCrabPos])

  const setJumpY = useCallback((v: number) => {
    jumpYRef.current = v
    // Position has not changed — no reason to touch localStorage 60x/s.
    writeCrabTransform()
  }, [writeCrabTransform])

  /**
   * Face a direction. Ref AND state, always.
   *
   * The rendered transform reads the ref; the speech bubble's counter-flip
   * reads the state. The physics loop used to write only the ref, so after a
   * throw changed direction the two disagreed and the bubble rendered its text
   * (and its tail) mirrored until something else called this.
   */
  const faceTowards = useCallback((dir: 'left' | 'right') => {
    if (facingRef.current === dir) return
    // A stroll drawn by the compositor carries the facing it started with.
    if (walkAnimRef.current) handOffWalkRef.current?.()
    facingRef.current = dir
    setFacing(dir)
  }, [])

  const setFacingDirect = useCallback((dir: 'left' | 'right') => {
    faceTowards(dir)
    updateCrabPos()
  }, [faceTowards, updateCrabPos])

  // ─── The stroll: drawn by the compositor, carried on as frames when it must ───
  //
  // A stroll used to be a requestAnimationFrame loop writing the transform on
  // every frame: a style recalc, a main-thread frame and a commit, 60 times a
  // second for its 2.5-12 s — about a fifth of the mascot's waking time.
  // Measured in Chromium with the body's waddle running as it does during a
  // stroll: 37-53 ms of main-thread work and 60 style recalcs a second, against
  // ~1 ms and none for the same stroll as a Web Animation, which the
  // compositor runs by itself.
  //
  // The animation is built from the stroll's own formula (`walkKeyframes` /
  // `walkXAt`), and every place that ever stopped the loop stops it through
  // `stopWalk`, which reads where the body is off the animation's clock —
  // never off the screen — and leaves it drawn exactly there. What only the
  // frames could do is react DURING a stroll: to a new lane or stage, a turn,
  // a hop, the root being made again, a pet's bubble that has to be kept on
  // screen frame by frame. Each of those hands the stroll to the frame loop at
  // the very moment the animation had reached (`handOffWalk`), and the frames
  // carry it on as they always did. A browser without Web Animations, and the
  // test runner, walk in frames from the start.

  /**
   * The walk is over: the picture is the standing one again. EVERY end of a
   * walk comes through here — both arrivals and `stopWalk`. The walking picture
   * used to be taken off only by the next action, 2-6 s after the body had
   * arrived (and as long after a grab, a throw or a cancelled press), so the
   * mascot walked on the spot in between.
   */
  const standStill = useCallback(() => {
    walkingRef.current = false
    setState((s) => (s === 'waddle' || s === 'frenzy' ? 'idle' : s))
  }, [])

  /** The stroll as frames: the loop every stroll used to be, from `startTime`. */
  const walkOnFrames = useCallback((plan: WalkPlan, startTime: number) => {
    // A frame is DRAWN only once the body has moved far enough to show it.
    // The stroll is slow — 42 px/s on average, far slower where it eases in
    // and out — so at 60 Hz many frames move it by a fraction of a pixel, and
    // each transform written for one cost a style recalc and a commit for
    // nothing the screen could show. Half a DEVICE pixel is the bound: the
    // body drawn is never further than that from where it really is, and a
    // frame that moves it more is drawn exactly as before, so no cadence is
    // imposed. (A 30 fps cap would halve the frames, but at the walk's peak,
    // ~84 px/s, its 2.8 px steps judder on a 60 Hz screen.)
    const minStep = (0.5 / (window.devicePixelRatio || 1) / stage().w) * 100
    let drawnX = xRef.current
    const animate = (now: number) => {
      const t = Math.min((now - startTime) / plan.ms, 1)
      // Read the lane every frame. Captured once, a mid-walk resize left this
      // clamping against a range the bar no longer has.
      const cx = walkXAt(walkRangeRef.current, plan, now - startTime)
      xRef.current = cx

      const onPath = walkXAt(ANYWHERE, plan, now - startTime) === cx
      // The lane shrank past the body, and the way still leads into it: walk on
      // from the new edge, rather than on the spot until the old path is back.
      if (t < 1 && !onPath && Math.abs(clampTo(walkRangeRef.current, plan.target) - cx) >= 0.2) {
        setX(cx)
        walkOnFramesRef.current?.({ startX: cx, target: plan.target, ms: plan.ms - (now - startTime) }, now)
        return
      }
      // An edge of the lane that cut the way short is the end of it: the body
      // cannot go on, so its legs must not either.
      if (t < 1 && onPath) {
        if (Math.abs(cx - drawnX) >= minStep) {
          drawnX = cx
          setX(cx)
        }
        walkInterval.current = requestAnimationFrame(animate) as unknown as ReturnType<typeof setInterval>
      } else {
        xRef.current = t < 1 ? cx : clampTo(walkRangeRef.current, plan.target)
        setX(xRef.current)
        standStill()
      }
    }
    walkInterval.current = requestAnimationFrame(animate) as unknown as ReturnType<typeof setInterval>
  }, [setX, standStill])
  walkOnFramesRef.current = walkOnFrames

  /** A window resize moves the stage under an animated stroll's fixed path. */
  const onWalkResize = useCallback(() => { handOffWalkRef.current?.() }, [])

  /** Forget the animated stroll (the caller has its plan and its clock). */
  const releaseWalkAnimation = useCallback(() => {
    walkAnimRef.current = null
    window.removeEventListener('resize', onWalkResize)
  }, [onWalkResize])

  /**
   * Start a stroll as a Web Animation. False when it has to be frames: no Web
   * Animations, nothing drawn, or a pet's bubble up — `positionBubble` keeps
   * that on screen frame by frame, and only the frames can follow it.
   */
  const walkAnimated = useCallback((plan: WalkPlan): boolean => {
    const el = crabElRef.current
    if (!el || typeof el.animate !== 'function' || bubbleElRef.current) return false
    let anim: Animation
    try {
      anim = el.animate(walkKeyframes(walkRangeRef.current, plan, crabTransformAt), {
        duration: plan.ms,
        easing: 'linear',
        // Held on the last point until `onfinish` writes the same place into
        // the element's own style, so the end is never a frame without it.
        fill: 'forwards',
      })
    } catch {
      return false
    }
    walkAnimRef.current = { anim, plan }
    window.addEventListener('resize', onWalkResize)
    anim.onfinish = () => {
      if (walkAnimRef.current?.anim !== anim) return
      releaseWalkAnimation()
      // Where the frames end a stroll: on its target, against today's lane.
      xRef.current = clampTo(walkRangeRef.current, plan.target)
      setX(xRef.current)
      anim.cancel()
      standStill()
    }
    return true
  }, [crabTransformAt, onWalkResize, releaseWalkAnimation, setX, standStill])

  /**
   * Carry an animated stroll on as frames, from the time the animation had
   * reached: its own start time on the document timeline, the clock a frame's
   * timestamp is read on, so the first frame lands where the next compositor
   * frame would have.
   */
  const handOffWalk = useCallback(() => {
    const w = walkAnimRef.current
    if (!w) return
    const elapsed = animationMs(w.anim)
    const startTime = typeof w.anim.startTime === 'number' ? w.anim.startTime : performance.now() - elapsed
    releaseWalkAnimation()
    xRef.current = walkXAt(walkRangeRef.current, w.plan, elapsed)
    // A move, as the frame drawn here would have been: a stroll handed over
    // as the mascot unmounts is then still stored (see `storeCrabPos`).
    updateCrabPos()
    w.anim.cancel()
    walkOnFrames(w.plan, startTime)
  }, [releaseWalkAnimation, updateCrabPos, walkOnFrames])
  handOffWalkRef.current = handOffWalk

  /**
   * Stop a stroll where it stands — every interrupt goes through here: a grab,
   * a new action, sleep, a frenzy, the chat opening, the mascot going away.
   * The frame loop simply stops (the body is where its last frame drew it);
   * an animated stroll is drawn, and stored, where its clock says it is.
   */
  const stopWalk = useCallback(() => {
    if (walkInterval.current) { cancelAnimationFrame(walkInterval.current as unknown as number); clearInterval(walkInterval.current) }
    standStill()
    const w = walkAnimRef.current
    if (!w) return
    const elapsed = animationMs(w.anim)
    releaseWalkAnimation()
    xRef.current = walkXAt(walkRangeRef.current, w.plan, elapsed)
    updateCrabPos()
    w.anim.cancel()
  }, [releaseWalkAnimation, updateCrabPos, standStill])

  /**
   * Walk to `target` (vw), or as far as the lane goes — the stroll's and the
   * assistant's one way to move the body. Answers how long it takes; 0 when
   * the body is already there, and then it stands: a walk that goes nowhere is
   * no walk. Under reduced motion it is there at once.
   */
  const walkTo = useCallback((target: number): number => {
    const lane = walkRangeRef.current // live object — mutated in place by measure()
    const vw = stage().w
    // A body thrown past the lane's end is drawn at that end from the first step.
    const startX = clampTo(lane, xRef.current)
    const end = clampTo(lane, target)
    if (Math.abs(end - startX) < 0.2) {
      // Let go past this very end, however little: it steps back onto it.
      if (xRef.current !== startX) setX(end)
      return 0
    }
    // Facing follows the actual travel, not the intent.
    setFacingDirect(end > startX ? 'right' : 'left')
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches) { setX(end); return 0 }
    const travelPx = (Math.abs(end - startX) / 100) * vw
    const ms = Math.min(PET_WALK_MS.max, Math.max(PET_WALK_MS.min, (travelPx / PET_WALK_SPEED_PX_S) * 1000))
    setState('waddle')
    walkingRef.current = true
    // Drawn by the compositor where it can be, as frames where it cannot —
    // the same stroll either way (see `walkAnimated`).
    const plan: WalkPlan = { startX, target: end, ms }
    const startTime = performance.now()
    if (!walkAnimated(plan)) walkOnFrames(plan, startTime)
    return ms
  }, [setFacingDirect, setX, walkAnimated, walkOnFrames])

  /** The root element. A stroll the compositor draws lives ON it: when the
   *  root goes (hidden, the egg) the stroll carries on as frames, which go on
   *  walking whatever is drawn — exactly what every stroll used to do. */
  const setCrabEl = useCallback((el: HTMLDivElement | null) => {
    if (crabElRef.current === el) return
    if (walkAnimRef.current) handOffWalkRef.current?.()
    crabElRef.current = el
  }, [])

  /**
   * The landing squash.
   *
   * The crab deforms its `<img>`. A pet has no `<img>` — it is a
   * background-image div carrying its own centring and facing transform — so
   * the crab's version silently never played for one, and a pet landed dead
   * flat. The pet rides two custom properties the sprite's transform already
   * multiplies in, so the squash cannot clobber the centring or the flip.
   */
  const squashBody = useCallback(() => {
    const root = crabElRef.current
    if (!root) return
    const img = root.querySelector('img')
    if (img) {
      img.style.transition = 'transform 0.1s'
      img.style.transform = 'scaleY(0.7) scaleX(1.3)'
      setTimeout(() => { img.style.transform = ''; img.style.transition = '' }, 150)
      return
    }
    const sprite = root.querySelector('[data-pet]') as HTMLElement | null
    if (!sprite) return
    sprite.style.transition = 'transform 0.1s'
    sprite.style.setProperty('--pet-squash-x', '1.3')
    sprite.style.setProperty('--pet-squash-y', '0.7')
    setTimeout(() => {
      sprite.style.removeProperty('--pet-squash-x')
      sprite.style.removeProperty('--pet-squash-y')
      sprite.style.transition = ''
    }, 150)
  }, [])

  // A pet is thrown AT a bar a few hundred pixels below it, where the crab's
  // deliberately floaty arc read as drifting: ~390px above the bar 2.6s after
  // release and ~6s to come to rest. The crab keeps its own numbers exactly.
  useEffect(() => {
    const p = physicsRef.current
    const tuning = pet ? PET_PHYSICS : CRAB_PHYSICS
    p.gravity = tuning.gravity
    p.friction = tuning.friction
    p.bounciness = tuning.bounciness
  }, [pet])

  // ─── Impact damage: take health damage when hitting surfaces at high speed ───
  const IMPACT_THRESHOLD = 600  // px/s — below this, no damage
  const IMPACT_DAMAGE_SCALE = 0.025 // damage per px/s above threshold
  const applyImpactDamage = useCallback((impactVel: number) => {
    const speed = Math.abs(impactVel)
    if (speed < IMPACT_THRESHOLD) return
    const dmg = (speed - IMPACT_THRESHOLD) * IMPACT_DAMAGE_SCALE
    // Spawn floating damage number
    const id = Date.now() + Math.random()
    const x = -20 + Math.random() * 40
    setDamageFloaters(prev => [...prev, { id, dmg: Math.round(dmg), x }])
    setTimeout(() => setDamageFloaters(prev => prev.filter(f => f.id !== id)), 1200)
    // Emoji-only on purpose: an impact reaction has to work in every locale,
    // and the phrase packs have no "ouch" category.
    if (speed > 1200) say('💀💥', 1500)
    else if (speed > 800) say('🤕', 1200)
  }, [say])

  // ─── ImpactJS-style physics tick (runs after drop) ───
  const physicsLoop = useCallback(function runPhysicsLoop() {
    const p = physicsRef.current
    if (!p.active || draggingRef.current) return

    const rest = () => {
      // Put to sleep on the way down: `stateTimeout` is the end of its nap.
      if (isSleepingRef.current) return
      if (stateTimeout.current) clearTimeout(stateTimeout.current)
      stateTimeout.current = setTimeout(() => doActionRef.current(), p.settle ? randRange(...MASCOT_ACTIONS[1].dur) : 2000)
    }
    const now = performance.now()
    const dt = Math.min((now - p.lastTime) / 1000, 0.05) // cap delta to avoid spiral
    p.lastTime = now

    // Apply gravity (ImpactJS: vel.y += gravity * tick * gravityFactor)
    p.velY += p.gravity * dt

    // Apply friction to X (ImpactJS getNewVelocity with friction)
    if (p.velX > 0) {
      p.velX = Math.max(0, p.velX - p.friction * dt)
    } else if (p.velX < 0) {
      p.velX = Math.min(0, p.velX + p.friction * dt)
    }

    // Clamp velocity
    p.velX = Math.max(-p.maxVel, Math.min(p.maxVel, p.velX))
    p.velY = Math.max(-p.maxVel, Math.min(p.maxVel, p.velY))

    // Move
    const st = stage()
    const vw = st.w
    // The floor line in screen coordinates: the main monitor's bottom.
    const vh = st.bottom
    xRef.current += (p.velX * dt / vw) * 100
    p.posY -= p.velY * dt // posY = height from ground, velY positive = falling

    // ─── Collision: platforms (desktop icons with data-crab-platform) ───
    const crabPxX = st.x + (xRef.current / 100) * vw
    const crabBottom = vh - p.posY  // crab's feet in screen coords (from top)
    // Crab hitbox: narrower than the full 150px image — just the body (~60px wide, centered)
    const crabHitW = 60
    const crabLeft = crabPxX - crabHitW / 2
    const crabRight = crabPxX + crabHitW / 2
    let landedOnPlatform = false

    const platforms: Element[] = p.dropThrough
      ? []
      : Array.from(document.querySelectorAll('[data-crab-platform]'))
    platforms.forEach((el) => {
      const rect = (el as HTMLElement).getBoundingClientRect()
      // Horizontal overlap check with tight hitbox
      if (crabRight > rect.left && crabLeft < rect.right) {
        const platformTop = rect.top
        // A "platform" at or below the ground line is not one — the shelf's own
        // app buttons carry `data-crab-platform` and their tops sit a few px
        // INSIDE the bar, which is how a pet ended up resting sunk into it.
        if (platformTop >= vh - groundRef.current) return
        // Falling onto platform: crab feet crossing platform top
        if (p.velY > 0 && crabBottom >= platformTop && crabBottom <= platformTop + rect.height * 0.5) {
          p.posY = vh - platformTop
          landedOnPlatform = true
        }
        // Already standing on platform
        if (Math.abs(crabBottom - platformTop) < 5 && p.velY >= 0) {
          p.posY = vh - platformTop
          landedOnPlatform = true
        }
      }
    })

    if (landedOnPlatform) {
      applyImpactDamage(p.velY)
      if (!p.settle && p.bounciness > 0 && Math.abs(p.velY) > p.minBounceVel) {
        p.velY *= -p.bounciness
        squashBody()
      } else {
        p.velY = 0
        if (Math.abs(p.velX) < 5) {
          // Perch. The resting height lives in `liftRef` like every other
          // vertical offset, so settling on an icon no longer means "settle,
          // then get teleported down to the shelf by the next React render" —
          // there IS a state for standing on a platform now. The next action
          // steps off it (see doAction).
          p.active = false
          liftRef.current = Math.max(0, p.posY - groundRef.current)
          updateCrabPos()
          rest()
          return
        }
      }
    }

    // ─── Collision: floor ───
    // Floor (crab feet on shelf — crab image hangs below anchor point)
    const crabFloor = groundRef.current
    if (p.posY <= crabFloor) {
      p.posY = crabFloor
      applyImpactDamage(p.velY)
      if (!p.settle && p.bounciness > 0 && Math.abs(p.velY) > p.minBounceVel) {
        p.velY *= -p.bounciness
        squashBody()
      } else {
        p.velY = 0
        // Landed — stop physics if X vel is also ~0
        if (Math.abs(p.velX) < 5) {
          p.active = false
          p.dropThrough = false
          liftRef.current = 0
          updateCrabPos()
          rest()
          return
        }
      }
    }

    // ─── Collision: ceiling ───
    const crabVh = stage().h
    // The body box, not the crab's 150: a pet's is smaller, and hardcoding the
    // crab's stopped a flung pet nearly 40px short of the ceiling.
    const bodyBox = bodyPxRef.current
    if (p.posY >= crabVh - bodyBox) {
      p.posY = crabVh - bodyBox
      applyImpactDamage(p.velY)
      if (Math.abs(p.velY) > p.minBounceVel) p.velY = Math.abs(p.velY) * p.bounciness
      else p.velY = 0
    }
    // ─── Collision: walls ───
    // For a pet the walls are the ends of the taskbar it lives on, so a throw
    // bounces along the bar instead of dropping it beside one.
    const bounds = boundsRef.current
    if (xRef.current <= bounds.min) {
      xRef.current = bounds.min
      applyImpactDamage(p.velX)
      if (Math.abs(p.velX) > p.minBounceVel) {
        p.velX *= -p.bounciness
      } else {
        p.velX = 0
      }
    }
    if (xRef.current >= bounds.max) {
      xRef.current = bounds.max
      applyImpactDamage(p.velX)
      if (Math.abs(p.velX) > p.minBounceVel) {
        p.velX *= -p.bounciness
      } else {
        p.velX = 0
      }
    }

    // Update facing based on velocity. `faceTowards` no-ops unless the
    // direction really changed, so this is one setState per turn, not per frame.
    if (p.velX > 30) faceTowards('right')
    else if (p.velX < -30) faceTowards('left')

    // Render. `bottom` is never touched — it is `groundPx` for the whole life
    // of the element and the height lives in the transform.
    liftRef.current = p.posY - groundRef.current
    writeCrabTransform()

    physicsRAF.current = requestAnimationFrame(runPhysicsLoop)
  }, [updateCrabPos, applyImpactDamage, faceTowards, squashBody, writeCrabTransform])

  // ─── Crab drag + tap detection ───
  const dragStartPos = useRef({ x: 0, y: 0 })
  const didDragRef = useRef(false)
  /** The pointer the press is following — see `handlePointerCancel`. */
  const dragPointerRef = useRef<number | null>(null)

  const handlePointerDown = useCallback((e: React.PointerEvent) => {
    // Right-click — let onContextMenu handle it, don't start drag/tap
    if (e.button === 2) return
    e.preventDefault(); e.stopPropagation()
    // A press is not yet a drag: real drag/physics only starts once the pointer
    // crosses the threshold in handlePointerMove, so a plain TAP (to open the
    // chat) leaves the mascot exactly where it stands.
    draggingRef.current = true
    didDragRef.current = false
    dragPointerRef.current = e.pointerId
    dragStartPos.current = { x: e.clientX, y: e.clientY }
    const p = physicsRef.current
    p.active = false
    p.dropThrough = false
    // Seed the physics' idea of where the body is. A stale `posY` of 0 was
    // read by the very next render and dropped the mascot a whole ground
    // height before the loop corrected it.
    p.posY = groundRef.current + liftRef.current
    if (physicsRAF.current) cancelAnimationFrame(physicsRAF.current)
    if (stateTimeout.current) clearTimeout(stateTimeout.current)
    stopWalk()
    orderRef.current = null
    const rect = crabElRef.current?.getBoundingClientRect()
    if (rect) dragOffsetRef.current = { x: e.clientX - rect.left - rect.width / 2, y: e.clientY - rect.top - rect.height / 2 }
    p.lastPointerX = e.clientX; p.lastPointerY = e.clientY; p.lastPointerTime = performance.now()
    p.velX = 0; p.velY = 0
    capturePointer(e)
  }, [stopWalk])

  const handlePointerMove = useCallback((e: React.PointerEvent) => {
    if (!draggingRef.current) return
    e.preventDefault()
    // Detect actual drag vs tap
    const dx = e.clientX - dragStartPos.current.x, dy = e.clientY - dragStartPos.current.y
    // Below the drag threshold we treat this as a potential tap: keep the crab
    // perfectly still (no physics mode, no transform rewrite) so clicking to
    // open the chat never nudges it. Only on crossing the threshold do we enter
    // physics/drag mode and re-baseline the velocity tracking to here.
    if (!didDragRef.current) {
      if (dx * dx + dy * dy <= 25) return
      didDragRef.current = true
      const pp = physicsRef.current
      pp.lastPointerX = e.clientX; pp.lastPointerY = e.clientY; pp.lastPointerTime = performance.now()
    }
    const st = stage()
    const vw = st.w, vh = st.bottom, now = performance.now()
    const p = physicsRef.current
    const dt = (now - p.lastPointerTime) / 1000
    if (dt > 0.005) {
      p.velX = (e.clientX - p.lastPointerX) / dt
      p.velY = (e.clientY - p.lastPointerY) / dt
      p.lastPointerX = e.clientX; p.lastPointerY = e.clientY; p.lastPointerTime = now
    }
    xRef.current = clampTo(boundsRef.current, ((e.clientX - st.x - dragOffsetRef.current.x) / vw) * 100)
    onPositionChangeRef.current?.(xRef.current)
    const posY = Math.max(0, vh - e.clientY - 20)
    physicsRef.current.posY = posY
    liftRef.current = posY - groundRef.current
    writeCrabTransform()
  }, [writeCrabTransform])

  /** What a tap does: open the chat, then a line of sass. Shared with the
   *  keyboard, because the shelf hides its own chat button while the mascot is
   *  shown — so a mascot that could only be tapped left a keyboard user with
   *  no way through it at all. */
  const wakeSleepRef = useRef<(() => void) | null>(null)
  const resumeNapRef = useRef<(() => void) | null>(null)
  const tapMascot = useCallback(() => {
    // Mid-stroll from the keyboard, the body is where the animation has it.
    syncWalkX()
    // Works even when sleeping.
    if (onTap) onTap(xRef.current)
    // The press took the nap's end away (`stateTimeout`): put it back.
    if (isSleepingRef.current) { resumeNapRef.current?.(); return }
    const sl = sassLinesRef.current; say(sl[Math.floor(Math.random() * sl.length)], 3000)
    // Restart the action loop so mascot doesn't freeze after tap
    if (stateTimeout.current) clearTimeout(stateTimeout.current)
    stateTimeout.current = setTimeout(() => doActionRef.current(), 3500)
  }, [onTap, say, syncWalkX])

  /** Let go of a mascot that was dragged: physics plays out the drop with the
   *  pointer's last velocity, and the landing resumes normal actions. Shared
   *  by a release and a pointer the system took away mid-drag. */
  const dropMascot = useCallback(() => {
    // Drag-and-drop while sleeping wakes the mascot
    if (isSleepingRef.current) wakeSleepRef.current?.()
    const p = physicsRef.current
    p.velX = Math.max(-p.maxVel, Math.min(p.maxVel, p.velX))
    p.velY = Math.max(-p.maxVel, Math.min(p.maxVel, p.velY))
    p.lastTime = performance.now()
    p.settle = false
    p.active = true
    physicsRAF.current = requestAnimationFrame(physicsLoop)
  }, [physicsLoop])

  const handlePointerUp = useCallback(() => {
    if (!draggingRef.current) return
    draggingRef.current = false

    // Tap detection — if pointer barely moved, trigger sass/chat
    if (!didDragRef.current) {
      tapMascot()
      return
    }

    dropMascot()
  }, [dropMascot, tapMascot])

  const randRange = (min: number, max: number) => min + Math.random() * (max - min)

  /**
   * What it says as it sets off on a stroll, half of the time. Nothing is said
   * while it stands: a bubble that pops up is a thing that moves.
   */
  const getSpeech = (): string | MascotLine | null => {
    if (Math.random() < 0.5) return null
    const phrases = phrasesRef.current
    // Sometimes greet the user by name.
    if (Math.random() < 0.25) return pickNameGreeting(resolveName(), phrases)
    const opts = [...sassLinesRef.current, ...phrases.idle]
    return opts[Math.floor(Math.random() * opts.length)]
  }

  // The clamp needs the bubble's real width, and only its TEXT can change it.
  // Measured once per bubble rather than read back every animation frame.
  useLayoutEffect(() => {
    const el = bubbleElRef.current
    if (!el) { bubbleWRef.current = 0; bubbleTransformRef.current = ''; return }
    // The clamp follows the body frame by frame, which a stroll the compositor
    // draws cannot do: it goes on as frames from here (see `walkAnimated`).
    if (walkAnimRef.current) handOffWalkRef.current?.()
    bubbleWRef.current = el.offsetWidth
    bubbleTransformRef.current = ''
    positionBubble()
  }, [speech, pet, positionBubble])

  const pickAction = useCallback(() => {
    const total = MASCOT_ACTIONS.reduce((s, a) => s + a.weight, 0)
    let r = Math.random() * total
    for (const a of MASCOT_ACTIONS) { r -= a.weight; if (r <= 0) return a }
    return MASCOT_ACTIONS[0]
  }, [])

  const SLEEP_KEY = 'clawbox-mascot-sleep'

  /** The end of a nap, `remainingMs` from now. While asleep this is what
   *  `stateTimeout` holds — the action loop does not run during a nap. */
  const endSleepIn = useCallback((remainingMs: number) => {
    stateTimeout.current = setTimeout(() => {
      setSpeech('')
      setState('idle')
      setIsSleeping(false)
      kv.remove(SLEEP_KEY)
      stateTimeout.current = setTimeout(() => doActionRef.current(), 1000)
    }, remainingMs) as ReturnType<typeof setTimeout>
  }, [])

  // Start or resume sleep for a given remaining duration (ms)
  const startSleep = useCallback((remainingMs: number) => {
    if (stateTimeout.current) clearTimeout(stateTimeout.current)
    stopWalk()
    setState('sleep')
    // One line from the locale's own pack as it nods off; then it is quiet.
    say(phrasesRef.current.sleep[0], 4000)
    endSleepIn(remainingMs)
  }, [say, stopWalk, endSleepIn])

  // Wake from sleep — clears all sleep state
  const wakeSleep = useCallback(() => {
    if (stateTimeout.current) clearTimeout(stateTimeout.current)
    setSpeech('')
    setState('idle')
    setIsSleeping(false)
    kv.remove(SLEEP_KEY)
    say('😤☀️', 2500)
  }, [say])
  /** Asleep with its end taken away by a press: it sleeps on to the same moment. */
  const resumeNap = useCallback(() => {
    if (stateTimeout.current) clearTimeout(stateTimeout.current)
    endSleepIn(Math.max(0, (kv.getJSON<number>(SLEEP_KEY) ?? 0) - Date.now()))
  }, [endSleepIn])
  useEffect(() => {
    wakeSleepRef.current = wakeSleep
    resumeNapRef.current = resumeNap
  }, [wakeSleep, resumeNap])

  /**
   * The system took the pointer away mid-press: `pointercancel` (a touch the
   * browser claimed for a pan or a gesture, a palm rejected, the pen leaving
   * range) or the capture lost on its own. Neither is followed by a
   * `pointerup`, and the press had already stopped everything — the next
   * action's timer, the stroll, a throw still in the air — and taken the
   * pointer. Left at that, `draggingRef` stayed set with nothing to clear it:
   * the mascot stood frozen until it was touched again, and a mouse merely
   * hovering over it dragged it about.
   *
   * A press that had moved is dropped exactly as a release drops it (the
   * landing stores the position and resumes the action loop). One that had
   * not is NOT a tap — the owner did not let go, so the chat does not open —
   * and only the loop it interrupted is put back: the next action after the
   * pause a landing takes, or, asleep, the nap's own end, which is the timer
   * the press cleared and which the action loop cannot stand in for.
   *
   * A normal release fires `lostpointercapture` too, right after `pointerup`;
   * by then `draggingRef` is clear and this does nothing. So does a cancel of
   * any pointer but the one the press is following — a second finger's.
   */
  const handlePointerCancel = useCallback((e: React.PointerEvent) => {
    if (!draggingRef.current || e.pointerId !== dragPointerRef.current) return
    draggingRef.current = false
    if (didDragRef.current) {
      dropMascot()
      return
    }
    if (isSleepingRef.current) { resumeNap(); return }
    if (stateTimeout.current) clearTimeout(stateTimeout.current)
    // Held off the ground — caught mid-throw, or standing on an icon. The
    // press stopped the physics and zeroed its velocity, so let it finish the
    // fall from where it was held, the way a release would: re-arming the
    // action loop instead left it hanging in the air for two seconds and then
    // stepped it off THROUGH the icon it would have landed on.
    if (liftRef.current > 0.5) {
      dropMascot()
      return
    }
    stateTimeout.current = setTimeout(() => doActionRef.current(), 2000)
  }, [dropMascot, resumeNap])

  // mascotSleep — stops movement, sleeps for 10-15 min (or until dragged)
  const mascotSleep = useCallback(() => {
    setIsSleeping(true)
    const sleepDuration = (10 + Math.random() * 5) * 60 * 1000
    const wakeAt = Date.now() + sleepDuration
    kv.setJSON(SLEEP_KEY, wakeAt)
    startSleep(sleepDuration)
  }, [startSleep])

  // The docked chat stands at the main monitor's right (or left) edge.
  const insetsRef = useRef({ left: 0, right: 0 })
  insetsRef.current = { left: leftInset ?? 0, right: rightInset ?? 0 }
  /** The stretch of the lane a docked chat leaves clear, and the middle of it. */
  const clearLane = useCallback((): Range & { middle: number } => {
    const { left, right } = insetsRef.current
    const vw = stage().w
    // Half the body — a pet's is narrower than the crab's — and breathing room
    // between mascot and panel edge.
    const clear = bodyPxRef.current / 2 + 24
    // Clamped into the lane rather than to a bare 5vw floor, so a wide chat
    // panel cannot push the mascot past the end of the bar it stands on.
    const inLane = (centerPx: number) => clampTo(walkRangeRef.current, (centerPx / vw) * 100)
    const min = left > 0 ? inLane(left + clear) : walkRangeRef.current.min
    const max = right > 0 ? inLane(vw - right - clear) : walkRangeRef.current.max
    return { min, max, middle: inLane((left + vw - right) / 2) }
  }, [])

  const doAction = useCallback(() => {
    // Don't start new actions while frozen — but what the assistant was asked
    // for it does with the chat open too.
    if (frozenRef.current && !orderRef.current) return
    if (isSleepingRef.current) return // No random actions while sleeping
    if (draggingRef.current) return // The owner has it; letting go goes on from there
    // A frenzy owns the crab for its whole 60 s — its own rAF run, its quote
    // cycle, its jumps. `handleNewOrder` cancels the pending `stateTimeout`,
    // but not the mount's own first-action timer, so the ambient loop used to
    // wake up mid-celebration: it cleared the frenzy's walk rAF (the crab
    // stopped dead and strolled off) and dropped an idle/sleep line — "💤" —
    // into the bubble between two frenzy quotes. Skipping without rescheduling
    // is safe: the 60 s end-timer calls `doAction` again, and so does an
    // unfreeze.
    if (frenzyRef.current) return
    // One loop, whoever called: a fresh page arms two timers, and the second
    // loop cut the first one's walks short.
    if (stateTimeout.current) clearTimeout(stateTimeout.current)
    stopWalk()

    // Nothing is drawn: the owner hid the mascot, /setup-api/pets has not
    // answered yet, or the fresh-box egg stands in for it. Acting anyway ran a
    // 60 Hz walk loop, a re-render per bubble and a stored position, forever,
    // for a mascot nobody could see. Stand at rest instead and look again
    // after the loop's own pause, so the first action once the body is on
    // screen comes on the cadence it always had — and it does not appear
    // waddling on the spot, mid-way through an action nobody saw start.
    if (!crabElRef.current) {
      setState('idle')
      stateTimeout.current = setTimeout(() => doActionRef.current(), randRange(2000, 6000))
      return
    }

    // The lane comes from live geometry — the bar, and the desktop icons that
    // stand in the pet's band. Both move (a resize, a dragged icon), so re-read
    // them before committing to a 6-12 s walk.
    measureRef.current?.()

    // Standing on a desktop icon rather than the ground? Step off first: the
    // resting `bottom` is the shelf, and walking from up here is walking on air.
    // The physics settle schedules the next action, so this just defers.
    if (liftRef.current > 0.5) {
      const pp = physicsRef.current
      pp.velX = 0
      pp.velY = 0
      pp.posY = groundRef.current + liftRef.current
      // Fall THROUGH the icon that is currently underfoot, or the collision
      // test would land the mascot straight back on it, every two seconds.
      pp.dropThrough = true
      pp.settle = false
      pp.lastTime = performance.now()
      pp.active = true
      if (physicsRAF.current) cancelAnimationFrame(physicsRAF.current)
      physicsRAF.current = requestAnimationFrame(physicsLoop)
      return
    }
    // Still sliding along the ground from a throw: a walk takes over from it.
    physicsRef.current.active = false

    // Where the assistant sent it: an end of the lane, or the middle of the
    // screen — of what a docked chat leaves of it.
    const order = orderRef.current
    if (order) {
      orderRef.current = null
      const { min, max, middle } = clearLane()
      const ms = walkTo(order === 'left' ? min : order === 'right' ? max : middle)
      stateTimeout.current = setTimeout(() => doActionRef.current(), ms + randRange(...MASCOT_ACTIONS[1].dur))
      return
    }

    const action = pickAction()
    /** What the next action is scheduled off — a walk sets its own. */
    let actionMs = 0

    if (action.state === 'waddle') {
      const startX = xRef.current
      const walk = walkRangeRef.current // live object — mutated in place by measure()

      // The body strolls up and down its stretch of the desktop.
      //
      // Distance is picked in PIXELS and the duration follows from it, so the
      // stroll reads at one speed on every screen. The old `randRange(-18,18)`
      // vw over a fixed 6-12 s covered 345px on a 1920 desktop and 144px on
      // an 800 one — the same pet, sprinting or crawling by viewport width.
      const vw = stage().w
      const distPx = randRange(PET_WALK_DISTANCE_PX.min, PET_WALK_DISTANCE_PX.max)
      const dir = Math.random() < 0.5 ? -1 : 1
      let newTarget = clampTo(walk, startX + ((dir * distPx) / vw) * 100)
      // Already flat against that end of the lane? Turn round, rather than
      // "walking" nowhere for ten seconds.
      if (Math.abs(newTarget - startX) < 0.2) {
        newTarget = clampTo(walk, startX - ((dir * distPx) / vw) * 100)
      }
      actionMs = walkTo(newTarget)
      const line = actionMs > 0 ? getSpeech() : null
      if (line) say(line, Math.min(actionMs - 500, 4000))
    }

    // It stood, or had nowhere to walk to.
    if (actionMs === 0) actionMs = randRange(...MASCOT_ACTIONS[1].dur)
    stateTimeout.current = setTimeout(() => doActionRef.current(), actionMs + randRange(2000, 6000))
  }, [pickAction, physicsLoop, stopWalk, walkTo, clearLane])
  useEffect(() => {
    doActionRef.current = doAction
  }, [doAction])

  // Listen for new order events — FRENZY MODE
  // Randomize positions on mount to avoid hydration mismatch
  useEffect(() => {
    // Positions already loaded from localStorage in ref init
    updateCrabPos()
    setMounted(true)
  }, [updateCrabPos])

  useEffect(() => {
    if (!mounted || !onPositionChange) return
    onPositionChange(xRef.current)
  }, [mounted, onPositionChange])

  useEffect(() => {
    const moneyEmojis = ['💰', '💵', '💸', '🤑', '💎', '🪙', '💲', '€']

    const handleNewOrder = () => {
      // Skip the frenzy (60s of autonomous running + spawns) when motion is
      // reduced or the crab is frozen (chat open) — frozenRef reflects
      // `frozen || reducedMotion`, so this honours the OS reduce-motion setting.
      if (frozenRef.current) return
      // Cancel current action
      if (stateTimeout.current) clearTimeout(stateTimeout.current)
      stopWalk()
      if (frenzyTimeout.current) clearTimeout(frenzyTimeout.current)

      // FRENZY MODE — 60 seconds of excited running + quotes + money
      setFrenzy(true)
      frenzyRef.current = true
      setState('frenzy')

      // Excited fast walk — bounce across screen
      let frenzyDir: 'left' | 'right' = Math.random() > 0.5 ? 'right' : 'left'
      setFacingDirect(frenzyDir)

      let lastFrenzyFrame = 0
      const frenzyAnimate = (now: number) => {
        if (frozenRef.current) return // stop rescheduling once frozen mid-frenzy
        if (!lastFrenzyFrame) lastFrenzyFrame = now
        const dt = now - lastFrenzyFrame
        if (dt >= 16) { // ~60fps cap
          lastFrenzyFrame = now
          const speed = 0.4 * (dt / 25) // normalize speed to frame time
          // The measured lane, not a hardcoded 5-88: those are the CRAB's vw
          // margins, and at a narrow viewport 5vw hangs a third of a pet's body
          // off the screen. For the crab the two are the same numbers.
          const lane = walkRangeRef.current
          const next = xRef.current + (frenzyDir === 'right' ? speed : -speed)
          xRef.current = clampTo(lane, next)
          setX(xRef.current)
          if (next >= lane.max) { frenzyDir = 'left'; setFacingDirect('left') }
          if (next <= lane.min) { frenzyDir = 'right'; setFacingDirect('right') }
        }
        walkInterval.current = requestAnimationFrame(frenzyAnimate) as unknown as ReturnType<typeof setInterval>
      }
      walkInterval.current = requestAnimationFrame(frenzyAnimate) as unknown as ReturnType<typeof setInterval>

      // The frenzy quotes are a hardcoded easter egg that only exists in two
      // languages, so they are keyed BY LANGUAGE. Every other locale shouts
      // its own pack's power lines. (This used to filter one flat array by
      // SCRIPT, which let all 19 English lines through on de/es/fr/it/nl/sv.)
      const quotes = frenzyQuotesFor(localeRef.current, phrasesRef.current, neutralRef.current, petVoiceRef.current)

      // Cycle through quotes every 5 seconds — longer display for readability
      let quoteIdx = 0
      say(quotes[0], 4500)
      frenzyIntervalsRef.current.forEach(clearInterval)
      frenzyIntervalsRef.current = []
      const quoteInterval = setInterval(() => {
        quoteIdx = (quoteIdx + 1) % quotes.length
        say(quotes[quoteIdx], 4500)
      }, 5000)

      // Spawn money waves every 3 seconds
      const spawnMoney = () => {
        const particles = Array.from({ length: 15 }, (_, i) => ({
          id: Date.now() + i,
          x: Math.random() * 180 - 40,
          delay: Math.random() * 1,
          duration: 2 + Math.random() * 1.5,
          emoji: moneyEmojis[Math.floor(Math.random() * moneyEmojis.length)],
        }))
        setMoneyParticles(particles)
      }
      spawnMoney()
      const moneyInterval = setInterval(spawnMoney, 3000)

      // Random jumps during frenzy
      const jumpInterval = setInterval(() => {
        if (Math.random() < 0.4) {
          const jStart = performance.now()
          const jLoop = (now: number) => {
            if (frozenRef.current) { setJumpY(0); return } // freeze cancels an in-flight jump
            const t = Math.min((now - jStart) / 375, 1) // 15 frames * 25ms
            setJumpY(-Math.sin(t * Math.PI) * 35)
            if (t < 1) requestAnimationFrame(jLoop)
            else setJumpY(0)
          }
          requestAnimationFrame(jLoop)
        }
      }, 2000)

      frenzyIntervalsRef.current = [quoteInterval, moneyInterval, jumpInterval]

      // End frenzy after 60 seconds
      frenzyTimeout.current = setTimeout(() => {
        stopFrenzy()
        doActionRef.current()
      }, 60000)
    }

    window.addEventListener('clawbox-new-order', handleNewOrder)
    return () => window.removeEventListener('clawbox-new-order', handleNewOrder)
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    // Restore saved position (from localStorage via savedPos ref), or randomize on first visit
    updateCrabPos()
    // Random facing
    const dir = Math.random() > 0.5 ? 'right' : 'left'
    facingRef.current = dir
    setFacing(dir)

    // Resume sleep if mascot was sleeping before refresh
    let savedSleep = 0
    savedSleep = kv.getJSON<number>('clawbox-mascot-sleep') ?? 0
    const remaining = savedSleep - Date.now()
    const startDelay = remaining > 1000
      ? setTimeout(() => { setIsSleeping(true); startSleep(remaining) }, 500)
      : setTimeout(doAction, 2000)
    firstActionRef.current = startDelay
    // Clean up expired sleep key
    if (savedSleep && remaining <= 1000) kv.remove('clawbox-mascot-sleep')
    return () => {
      clearTimeout(startDelay)
      if (stateTimeout.current) clearTimeout(stateTimeout.current)
      stopWalk()
      if (frenzyTimeout.current) clearTimeout(frenzyTimeout.current)
      frenzyIntervalsRef.current.forEach(clearInterval)
      if (physicsRAF.current) cancelAnimationFrame(physicsRAF.current)
      if (speechTimerRef.current) clearTimeout(speechTimerRef.current)
    }
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  const bodyAnimation = (() => {
    // A pet animates by STEPPING THROUGH SPRITESHEET FRAMES, so none of these
    // keyframes apply to it: every one of them transforms a whole image
    // (rotate/translate/skew), which would wobble the sheet rather than select
    // a frame. PetSprite carries its own animation; the shell adds none.
    if (pet) return undefined
    // Thinking animation overrides when bot is processing
    if (thinking) return 'mascot-thinking 1.5s ease-in-out infinite'
    switch (state) {
      case 'waddle': return 'mascot-waddle 1.2s ease-in-out infinite'
      case 'frenzy': return 'mascot-frenzy 0.5s ease-in-out infinite'
      // Standing and sleeping are still pictures.
      default: return undefined
    }
  })()

  // Honor the OS "reduce motion" setting. The global CSS guard neutralizes the
  // crab's keyframe animations, but its autonomous walking/dancing is driven by
  // a JS rAF loop — continuous motion a vestibular-sensitive user can't stop.
  // Reuse the freeze mechanism to hold the crab still under reduced-motion.
  const [reducedMotion, setReducedMotion] = useState(false)
  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)')
    const update = () => setReducedMotion(mq.matches)
    update()
    mq.addEventListener?.('change', update)
    return () => mq.removeEventListener?.('change', update)
  }, [])

  // The one thing that moves on a standing mascot: its eyes.
  const [blink, setBlink] = useState(false)
  const blinks = !thinking && !reducedMotion && state === 'idle'
  useEffect(() => {
    if (!blinks) return
    let shut: ReturnType<typeof setTimeout> | null = null
    const every = setInterval(() => {
      if (document.visibilityState === 'hidden') return
      setBlink(true)
      shut = setTimeout(() => setBlink(false), BLINK_MS)
    }, BLINK_EVERY_MS)
    return () => { clearInterval(every); if (shut) clearTimeout(shut); setBlink(false) }
  }, [blinks])

  // Tear down an in-flight frenzy: the rAF walk loop, the quote/money/jump
  // intervals, the 60s end-timer, and the visual state they drove. Safe to call
  // when no frenzy is running. Used both by the natural 60s end and when the
  // crab freezes mid-frenzy (chat opens, or reduced-motion turns on) — without
  // it those intervals would keep firing say()/money/jumps for up to a minute
  // after the crab was supposed to hold still. (An already-scheduled jump rAF
  // can't be cancelled by handle here, so its jLoop also bails on frozenRef.)
  const stopFrenzy = useCallback(() => {
    if (frenzyTimeout.current) { clearTimeout(frenzyTimeout.current); frenzyTimeout.current = null }
    frenzyIntervalsRef.current.forEach(clearInterval)
    frenzyIntervalsRef.current = []
    stopWalk()
    walkInterval.current = null
    setFrenzy(false)
    frenzyRef.current = false
    setMoneyParticles([])
    setJumpY(0)
  }, [stopWalk])

  // Freeze/unfreeze mascot (chat popup open, or reduced-motion)
  useEffect(() => {
    const effFrozen = frozen || reducedMotion
    frozenRef.current = effFrozen
    if (effFrozen) {
      // Stop all movement — stay in place
      orderRef.current = null
      stopFrenzy() // cancel an active frenzy, not just block new ones
      setSpeech('')
      // A nap goes on, and `stateTimeout` is its end.
      if (isSleepingRef.current) return
      if (stateTimeout.current) clearTimeout(stateTimeout.current)
      setState('idle')
    } else if (!isSleepingRef.current && !walkingRef.current) {
      // Resume the action loop. (Mid-walk — the assistant's, the only one the
      // chat lets run — it goes on by itself: the walk set its next action.)
      if (stateTimeout.current) clearTimeout(stateTimeout.current)
      stateTimeout.current = setTimeout(() => doActionRef.current(), 1000)
    }
  }, [frozen, reducedMotion, stopFrenzy])

  // The assistant's `ui_mascot_move` (page.tsx hands it over): answered here
  // and now, done by the action loop — the walk is the stroll's own.
  useEffect(() => {
    const onMove = (e: Event) => {
      const detail = (e as CustomEvent<MascotMoveDetail>).detail
      // Hidden, the egg, or pets still loading: the page says which.
      if (!crabElRef.current) return
      if (draggingRef.current) { detail.answer = 'held'; return }
      detail.answer = 'done'
      if (detail.to !== 'stop') kv.remove(SLEEP_KEY) // it is up, also after a reload
      if (firstActionRef.current && !kv.get(SLEEP_KEY)) clearTimeout(firstActionRef.current)
      if (detail.to === 'stop') {
        orderRef.current = null
        // Asleep it stands already, and `stateTimeout` is the end of its nap.
        if (isSleepingRef.current) return
        stopFrenzy()
        if (stateTimeout.current) clearTimeout(stateTimeout.current)
        const p = physicsRef.current
        if (p.active && liftRef.current > 0.5) {
          // Thrown and still in the air: straight down from here, and the
          // landing takes the long rest.
          p.velX = 0
          p.velY = Math.max(0, p.velY)
          p.settle = true
          return
        }
        if (p.active) {
          // Sliding along the ground: that is over now.
          p.active = false
          p.dropThrough = false
          cancelAnimationFrame(physicsRAF.current)
          liftRef.current = 0
          updateCrabPos()
        }
        stateTimeout.current = setTimeout(() => doActionRef.current(), randRange(...MASCOT_ACTIONS[1].dur))
        return
      }
      if (isSleepingRef.current) { wakeSleepRef.current?.(); isSleepingRef.current = false }
      stopFrenzy()
      if (stateTimeout.current) clearTimeout(stateTimeout.current)
      orderRef.current = detail.to
      doActionRef.current()
    }
    window.addEventListener(MASCOT_MOVE_EVENT, onMove)
    return () => window.removeEventListener(MASCOT_MOVE_EVENT, onMove)
  }, [stopFrenzy, updateCrabPos])

  // ─── The wake phrase: now and then, that this page listens for it ───
  // Skipped, not put off, while the mascot says something else, celebrates,
  // sleeps, has its menu open, is not on screen, or keeps quiet beside the open
  // chat, which covers the place of its bubble. Any change of the listening, the
  // phrase or the language ends it, bubble and timer.
  const { listening, phrase } = useWakePage()
  const listens = listening === 'listening'
  const wakeText = tr('call.wake.listening', 'Listening for “{phrase}”', { phrase })
  // For the language gate: the phrase is English in every language.
  const wakeTemplate = tr('call.wake.listening', 'Listening for “{phrase}”', { phrase: '' })
  useEffect(() => {
    if (!listens || !gateLocale) return
    let mine: typeof speechTimerRef.current = null
    let next: ReturnType<typeof setTimeout>
    const remind = () => {
      next = setTimeout(remind, WAKE_REMINDER_MS)
      if (speechRef.current || frenzyRef.current || isSleepingRef.current || ctxMenuRef.current || chatOpenRef.current || !crabElRef.current) return
      say({ template: wakeTemplate, text: wakeText }, WAKE_BUBBLE_MS)
      mine = speechTimerRef.current
    }
    next = setTimeout(remind, WAKE_FIRST_MS)
    return () => {
      clearTimeout(next)
      // A newer message has a timer of its own, and stays.
      if (!mine || speechTimerRef.current !== mine) return
      clearTimeout(mine)
      setSpeech('')
    }
  }, [listens, gateLocale, wakeText, wakeTemplate, say, ctxMenuRef])

  // ─── Keep the crab clear of a docked chat panel ───
  // When the chat opens as a vertical side panel (rightInset = its width in px),
  // the crab must stay on the visible desktop to the LEFT of the panel — the
  // panel has a higher z-index, so anything under it is hidden. If the crab
  // would sit behind the panel, glide it into view. When the panel closes
  // (inset back to 0) we leave the crab where it is — no snapping.
  // A chat docked to the LEFT (leftInset) is the same rule mirrored: the crab
  // stays to the panel's right.
  useEffect(() => {
    const inset = rightInset ?? 0
    const insetLeft = leftInset ?? 0
    if (inset <= 0 && insetLeft <= 0) return
    const lane = clearLane()

    // Mid-walk, the body is where the animation has it.
    syncWalkX()
    const startCrab = xRef.current
    const targetCrab = inset > 0
      ? Math.min(startCrab, lane.max)
      : Math.max(startCrab, lane.min)
    if (targetCrab === startCrab) return
    // A walk under way would pull against the retreat, and take it back.
    stopWalk()

    // Face away from the panel as it retreats so the walk reads naturally.
    setFacingDirect(inset > 0 ? 'left' : 'right')
    let raf = 0
    const t0 = performance.now()
    const dur = 520
    const step = (now: number) => {
      const t = Math.min((now - t0) / dur, 1)
      const e = 1 - Math.pow(1 - t, 3) // easeOutCubic
      xRef.current = clampTo(boundsRef.current, startCrab + (targetCrab - startCrab) * e)
      updateCrabPos()
      if (t < 1) raf = requestAnimationFrame(step)
    }
    raf = requestAnimationFrame(step)
    return () => { if (raf) cancelAnimationFrame(raf) }
  }, [rightInset, leftInset, pet, updateCrabPos, setFacingDirect, clearLane, stopWalk, syncWalkX])

  // Listen for show/hide mascot events from desktop context menu
  useEffect(() => {
    // Outside the updater, guarded on the ref. These wrote `kv` from INSIDE the
    // `setHidden` updater, so React running it twice wrote the cache twice and
    // queued a second debounced POST to /setup-api/kv. The same file already
    // writes it correctly from the context menu below; these two were the
    // instances the rule could not name, because `kv.set` has no capital after
    // `set`.
    const showHandler = () => {
      if (!hiddenRef.current) return
      applyHidden(false)
      kv.remove('clawbox-mascot-hidden')
    }
    const hideHandler = () => {
      if (hiddenRef.current) return
      applyHidden(true)
      kv.set('clawbox-mascot-hidden', '1')
    }
    window.addEventListener('clawbox-show-mascot', showHandler)
    window.addEventListener('clawbox-hide-mascot', hideHandler)
    return () => { window.removeEventListener('clawbox-show-mascot', showHandler); window.removeEventListener('clawbox-hide-mascot', hideHandler) }
  }, [applyHidden])

  if (!mounted) return null // avoid hydration mismatch — render only on client
  if (hidden) return null
  // Waiting on /setup-api/pets — see the petStatus comment above.
  if (petStatus === null) return null
  // Hermes edition with nothing picked yet: no crab — that is ClawBox's own
  // brand and is not worn on someone else's harness — but an egg, so a fresh
  // box does not read as a broken one and the picker is one click away.
  //
  // This is the ONLY way `EggMascot` is reached, which is what keeps it off
  // OpenClaw: the route says `placeholder: "crab"` wherever ClawBox's own
  // harness runs, and every fail-open path in `pet-client.ts` answers
  // `supported: false` with the crab — an unreachable pets route keeps it.
  if (petStatus.supported && !pet && petStatus.placeholder === "egg") return <EggMascot />

  /** The body box this mascot occupies. Every offset below is relative to it. */
  const bodyPx = pet ? PET_BODY_PX : CRAB_BODY_PX
  const bodyHalf = bodyPx / 2
  /**
   * Where the pet's ART is inside that box, for the pose being drawn.
   *
   * The cell is 192x208 with the character inset inside it by a different
   * amount per pet, per row and per frame, so anything hung off the CELL —
   * the bubble, the thinking dots, the ZZZ cluster, the drag hit-box — was
   * hung off empty space. `headPx` is how far the drawing really reaches above
   * the ground line; `artInsetPx` is how far in from the cell's sides it sits.
   */
  const layout: PetLayout | null = pet ? petLayout(pet, { state, thinking, facing }, bodyPx) : null
  /** Where the visible head is, measured from the body box's TOP. */
  const headTopPx = layout ? Math.max(0, bodyPx - layout.headPx) : 0

  return (
    <>
      <style>{MASCOT_KEYFRAMES}</style>
      <div ref={setCrabEl}
        // The MASCOT, not the renderer: ClawBox's own crab is still the crab
        // when it is drawn from a spritesheet, and `[data-mascot="crab"]` is
        // what the desktop's e2e placement spec looks for. A pet the owner
        // picked is a pet. `PetSprite`'s own `data-pet="<slug>"` is the finer
        // signal when a test needs to know which sheet is on screen.
        data-mascot={pet && !brandCrab ? 'pet' : 'crab'}
        // A control, not decoration: while the mascot is shown the shelf hides
        // its own chat button, so this drawing is the way to the chat — and it
        // was a bare <div> with no role, no tab stop and no name, unreachable
        // by keyboard or screen reader. Enter and Space do what a tap does.
        role="button"
        tabIndex={0}
        aria-label={tr('mascot.openChat', 'Open chat')}
        onKeyDown={(e) => {
          if (e.key !== 'Enter' && e.key !== ' ') return
          // Space would scroll the desktop under it otherwise.
          e.preventDefault()
          tapMascot()
        }}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerCancel}
        onLostPointerCapture={handlePointerCancel}
        onContextMenu={(e) => {
          e.preventDefault()
          e.stopPropagation()
          ctxOpenedAt.current = Date.now()
          setCtxMenu({ x: e.clientX, y: e.clientY })
        }}
        style={{
        position: 'fixed', left: 0,
        // The crab's shelf is the desktop floor; a pet's is the taskbar's top
        // edge, measured from the bar itself. This is the ONLY thing that sets
        // the element's `bottom` — every vertical offset (drag, throw, hop,
        // perching on an icon) is carried in the transform below, so the
        // imperative and declarative paths cannot contradict each other.
        bottom: groundPx + groundLift,
        // Written from the same refs, in the same shape, as
        // `writeCrabTransform` — a re-render during a drag or a throw must
        // reproduce the frame the rAF loop just drew, not a different one.
        transform: `translateX(calc(${stageX(xRef.current)} - 50%)) translateY(${(jumpYRef.current - liftRef.current).toFixed(2)}px) scaleX(${facing === 'left' ? -1 : 1})`,
        zIndex: pet ? PET_Z_INDEX : CRAB_Z_INDEX,
        // A pet's box is mostly transparent, and at `auto` its 104px square
        // took the click meant for whatever stands behind it — a desktop icon's
        // label, most visibly. Only the drawn art is grabbable; see the hit box
        // inside the body div. The crab's box hangs over the shelf too, and there
        // it took the clicks on the clock, the battery and the pinned apps: its
        // picture alone is grabbable.
        pointerEvents: 'none',
        cursor: 'grab',
        touchAction: 'none',
        // A long touch on the crab's picture must stay the mascot's press: on
        // iOS it otherwise opens the system image menu (or lifts the picture
        // for a drag), which cancels the pointer mid-hold. The picture itself
        // is `draggable={false}` for the same reason.
        WebkitTouchCallout: 'none',
        // `transform` only. The filter below is never animated — it switches
        // between a glow and `none` when the state does — and naming it here
        // made the browser keep a separate render surface for the mascot at all
        // times: measured at twice the render passes per second (122 against
        // 60), `filter: none` included. The transform and `position: fixed`
        // already make this the stacking context and the containing block for
        // the bubble, the Zs and the floaters, so nothing lays out differently.
        willChange: 'transform',
        filter: isSleeping
          ? 'var(--q-glow-drop, drop-shadow(0 0 10px rgba(147,197,253,0.3)))'
          : frenzy
            ? 'var(--q-glow-drop, drop-shadow(0 0 20px rgba(251,191,36,0.8)))'
            : thinking
              ? 'var(--q-glow-drop, drop-shadow(0 0 12px rgba(99,179,237,0.6)))'
              : 'none',
      }}>
        {/* Body. A pet's box is smaller than the crab's, and everything
            anchored to it — bubble, damage numbers, power effects — is
            measured off `bodyPx` rather than the crab's 150 so the whole
            composition scales together. */}
        <div data-frenzy={frenzy ? '1' : undefined} style={{ animation: bodyAnimation, width: bodyPx, height: bodyPx, position: 'relative', willChange: 'transform' }}>
          {pet && layout ? (
            <>
              <PetSprite pet={pet} state={state} thinking={thinking} facing={facing} blink={blink} />
              {/* Grab handle: the drawn art, not the cell. Symmetric on
                  purpose — the sprite cancels the shell's flip on directional
                  rows, so a left/right-specific box would land on the wrong
                  side of the pet half the time. */}
              <div
                data-mascot-hit=""
                style={{
                  position: 'absolute',
                  bottom: 0,
                  left: bodyHalf - layout.dispW / 2 + layout.artInsetPx,
                  width: Math.max(24, layout.dispW - layout.artInsetPx * 2),
                  height: Math.max(24, layout.headPx),
                  pointerEvents: 'auto',
                  cursor: 'grab',
                  touchAction: 'none',
                }}
              />
            </>
          ) : (
            // Thinking outranks sleep, as it does for `bodyAnim` and the pet.
            <>
              <img src={state === 'sleep' && !thinking ? CRAB_SLEEP_SRC : '/clawbox-crab.png'} alt="" draggable={false} style={{
                position: 'absolute', bottom: CRAB_ART_BOTTOM_PX, left: (CRAB_BODY_PX - CRAB_ART_PX) / 2,
                width: CRAB_ART_PX, height: CRAB_ART_PX, objectFit: 'contain',
                pointerEvents: 'auto', touchAction: 'none',
              }} />
              {/* Its own layer, always there: put in for the blink alone it had
                  Chrome draw the whole crab again, smoothed a little differently. */}
              <img data-crab-blink="" src={CRAB_SLEEP_SRC} alt="" draggable={false} style={{
                position: 'absolute', bottom: CRAB_ART_BOTTOM_PX + CRAB_EYES_LIFT_PX, left: (CRAB_BODY_PX - CRAB_ART_PX) / 2,
                width: CRAB_ART_PX, height: CRAB_ART_PX, clipPath: CRAB_EYES_CLIP, pointerEvents: 'none',
                opacity: blink ? 1 : 0, willChange: 'opacity',
              }} />
            </>
          )}
          {/* FRENZY MODE — money rain + shockwaves */}
          {frenzy && (
            <>
              {moneyParticles.map(p => (
                <div key={p.id} style={{
                  position: 'absolute', bottom: 50, left: p.x,
                  fontSize: '2rem',
                  animation: `money-rain ${p.duration}s ease-out ${p.delay}s both`,
                  pointerEvents: 'none',
                }}>{p.emoji}</div>
              ))}
              {[0, 0.6].map(delay => (
                <div key={delay} style={{
                  position: 'absolute', top: '50%', left: '50%',
                  width: 80, height: 80, borderRadius: '50%',
                  border: '3px solid rgba(251,191,36,0.7)',
                  animation: `frenzy-ring 1s ease-out ${delay}s infinite`,
                  pointerEvents: 'none',
                }} />
              ))}
            </>
          )}
        </div>
        {/* Floating damage numbers */}
        {damageFloaters.map(f => (
          <div key={f.id} style={{
            position: 'absolute', bottom: bodyPx - 30, left: bodyHalf + f.x,
            transform: 'translateX(-50%)',
            pointerEvents: 'none', zIndex: 11,
            animation: 'damage-float 1.2s ease-out forwards',
          }}>
            <span style={{
              color: '#ef4444', fontSize: '1.4rem', fontWeight: 900,
              textShadow: 'var(--q-glow, 0 0 8px rgba(239,68,68,0.8), 0 2px 4px rgba(0,0,0,0.5))',
              whiteSpace: 'nowrap',
            }}>-{f.dmg} HP</span>
          </div>
        ))}
        {/* Speech bubble — OUTSIDE body div so it doesn't wobble.
            Two dialects. The crab's is unchanged: a wide, round, solid-colour
            lozenge sized for a 150px illustration that fills its box and for
            lines that never wrap. A Petdex sprite is a 192x208 pixel-art cell
            with real headroom above the character, so the same bubble floats a
            long way over the pet's head, and its 400px nowrap slab dwarfs a
            ~138px body. The pet's bubble therefore sits lower, wraps inside a
            width close to the sprite's own, and is drawn the way the art is:
            hard 2px edge, 4px corners, a solid offset shadow instead of a
            blur, and a square tail rotated to a point. */}
        {/* Not while the context menu is up: the menu is drawn upward from the
            cursor and the bubble hangs above the head, so a right-click on a
            speaking mascot painted the menu straight over its own words. The
            menu is what the owner just asked for, so the bubble gives way —
            and comes back when the menu goes, if its timer has not run out. */}
        {speech && !ctxMenu && (() => {
          const accent = frenzy ? 'var(--q-bubble, rgba(251,191,36,0.95))'
            : 'var(--q-bubble, rgba(249,115,22,0.92))'
          const flip = `translateX(-50%) scaleX(${facing === 'left' ? -1 : 1})`

          if (pet) {
            const bg = frenzy ? 'var(--q-bubble, rgba(41,27,3,0.96))' : 'var(--q-bubble, rgba(17,19,26,0.96))'
            const vw = typeof window !== 'undefined' ? stage().w : 0
            return (
              <div ref={bubbleElRef} style={{
                // Off the top of the DRAWING, so the gap above the head reads
                // the same 26px for a pet that fills its cell and one that sits
                // low in it. Off the cell it measured 29px for boba and 56px
                // for cash-cuy mid-facepalm.
                position: 'absolute', bottom: (layout?.headPx ?? bodyPx) + PET_BUBBLE_GAP_PX, left: bodyHalf,
                // Overwritten by `positionBubble` as soon as the width is
                // known; this is the un-clamped first paint.
                transform: flip,
                zIndex: 10,
                // `width: max-content` is load-bearing. The shell is only as
                // wide as the 150px body, so an auto-width absolute child at
                // left:75 gets a 75px containing block and every line wraps
                // into a column one word wide. The crab never hit this because
                // its bubble is `nowrap` and simply overflows. Sizing to the
                // content first, then capping, wraps at 210px instead.
                width: 'max-content',
                // Never wider than the screen it has to fit inside.
                maxWidth: vw > 0 ? Math.min(210, vw - BUBBLE_EDGE_MARGIN_PX * 2) : 210,
              }}>
                <div data-speech="1" style={{
                  background: bg,
                  color: 'var(--q-ink, #fff)',
                  padding: '7px 12px',
                  border: `2px solid ${accent}`,
                  borderRadius: 4,
                  boxShadow: 'var(--q-glow, 0 3px 0 rgba(0,0,0,0.45))',
                  fontSize: frenzy ? '1rem' : '0.95rem',
                  fontWeight: 600,
                  letterSpacing: '0.2px',
                  // Wraps instead of running off the screen — a pet stands at
                  // the shelf's edge as often as its middle.
                  whiteSpace: 'normal',
                  overflowWrap: 'anywhere',
                  lineHeight: 1.35,
                  animation: 'speech-pop 0.3s ease-out forwards',
                  textAlign: 'center' as const,
                }}>
                  {speech}
                  {/* A rotated square, so the tail carries the same 2px edge
                      as the bubble rather than being a borderless triangle. */}
                  <div style={{
                    position: 'absolute', bottom: -6, left: '50%',
                    width: 10, height: 10,
                    transform: 'translateX(-50%) rotate(45deg)',
                    background: bg,
                    borderRight: `2px solid ${accent}`,
                    borderBottom: `2px solid ${accent}`,
                  }} />
                </div>
              </div>
            )
          }

          return (
            <div style={{
              position: 'absolute', bottom: 155, left: bodyHalf,
              transform: flip,
              zIndex: 10,
            }}>
              <div data-speech="1" style={{
                background: accent,
                color: frenzy ? 'var(--q-ink, #000)' : 'var(--q-ink, #fff)',
                padding: frenzy ? '10px 20px' : '8px 18px',
                boxShadow: 'var(--q-bubble-ring, none)',
                borderRadius: 12, fontSize: frenzy ? '1.2rem' : '1.1rem', fontWeight: 700,
                whiteSpace: 'nowrap',
                lineHeight: 1.3,
                animation: 'speech-pop 0.3s ease-out forwards',
                textAlign: 'center' as const,
              }}>
                {speech}
                <div style={{ position: 'absolute', bottom: -8, left: '50%', transform: 'translateX(-50%)', width: 0, height: 0, borderLeft: '8px solid transparent', borderRight: '8px solid transparent', borderTop: `8px solid ${accent}` }} />
              </div>
            </div>
          )
        })()}
        {/* The Zs of a sleeping mascot: they stand, one above the other. */}
        {isSleeping && (
          <div style={{
            // 30/15 were measured against the crab's 150px illustration. A pet
            // is a smaller box with the art inset inside it, so the cluster is
            // hung off the drawn head instead.
            position: 'absolute',
            top: pet ? headTopPx + 4 : 30,
            right: pet ? Math.round(bodyPx * 0.12) : 15,
            pointerEvents: 'none', zIndex: 11,
          }}>
            {[0, 1, 2].map((i) => (
              <div key={i} style={{
                position: 'absolute',
                fontSize: [14, 18, 24][i],
                fontWeight: 900,
                color: 'rgba(147,197,253,0.9)',
                textShadow: 'var(--q-glow, 0 0 8px rgba(147,197,253,0.5))',
                left: i * 10,
                top: -i * 16,
              }}>Z</div>
            ))}
          </div>
        )}
        {/* Thinking indicator — dots above mascot head, and for the crab a
            spinner verb beside them ("Percolating…", "Scuttling…") — the same
            deliberately-English whimsy vocabulary the chat's status line
            draws on (src/lib/spinner-verbs.ts). Picked once per thinking
            episode; the pet keeps plain dots, spinner whimsy is crab voice. */}
        {thinking && (
          <div style={{
            position: 'absolute', top: pet ? headTopPx - 14 : -5, left: '50%', transform: 'translateX(-50%)',
            display: 'flex', gap: 5, alignItems: 'center', zIndex: 11,
            pointerEvents: 'none',
          }}>
            {[0, 0.2, 0.4].map((delay, i) => (
              <div key={i} style={{
                width: 8, height: 8, borderRadius: '50%',
                background: 'rgba(99,179,237,0.9)',
                boxShadow: 'var(--q-glow, 0 0 6px rgba(99,179,237,0.5))',
                animation: `think-dot 1.2s ${delay}s ease-in-out infinite`,
              }} />
            ))}
            {/* The crab's verb is the crab's whether it is drawn from CSS or
                from the bundled pack: `brandCrab` is still the crab, as
                `data-mascot` says, so only someone else's pet goes without. */}
            {(!pet || brandCrab) && thinkingVerb && (
              <div data-testid="mascot-thinking-verb" style={{
                marginLeft: 4, padding: '2px 8px', borderRadius: 999,
                background: 'var(--q-raised, rgba(13,17,23,0.85))', border: '1px solid var(--q-line, rgba(99,179,237,0.35))',
                color: 'var(--q-ink-2, rgba(191,219,254,0.95))', fontSize: 11, fontWeight: 600,
                whiteSpace: 'nowrap',
              }}>
                {thinkingVerb}…
              </div>
            )}
          </div>
        )}

      </div>

      {/* Mascot right-click context menu. No backdrop blur under its fill:
          #2d2d2d is opaque and covers the border and the rounded corners too,
          so the blur could not be seen — and it sat right over the mascot,
          re-run on every step of the animation beneath it. */}
      {ctxMenu && (
        <div
          ref={ctxMenuRef}
          data-desk-part="menu"
          data-testid="mascot-context-menu"
          className="fixed z-[99999] min-w-[220px] py-1 bg-[#2d2d2d] rounded-lg shadow-2xl border border-white/10 text-sm text-white/90"
          style={{
            left: Math.min(ctxMenu.x, window.innerWidth - 240),
            top: ctxMenu.y - 8,
            transform: 'translateY(-100%)',
          }}
          onClick={() => setCtxMenu(null)}
        >
          {!isSleeping && (
            <button
              onClick={() => { mascotSleep(); setCtxMenu(null) }}
              className="w-full px-4 py-2 text-left hover:bg-white/10 flex items-center gap-3"
            >
              <DeskGlyph name="bedtime"><span className="text-base">💤</span></DeskGlyph> {tr('mascot.menuSleep', 'Sleep')}
            </button>
          )}
          <button
            onClick={() => { applyHidden(true); kv.set('clawbox-mascot-hidden', '1'); setCtxMenu(null); window.dispatchEvent(new Event('clawbox-hide-mascot')) }}
            className="w-full px-4 py-2 text-left hover:bg-white/10 flex items-center gap-3 text-red-400"
          >
            <DeskGlyph name="visibility_off"><span className="text-base">👁️‍🗨️</span></DeskGlyph> {tr('mascot.menuHide', 'Hide mascot')}
          </button>
        </div>
      )}
    </>
  )
}


export default memo(ClawBoxMascot)
