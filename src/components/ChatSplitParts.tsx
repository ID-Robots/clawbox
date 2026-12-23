'use client'

/**
 * The two parts of the docked chat's split that are not the chats themselves
 * (TASK-3880, src/lib/chat-split.ts): the divider between the halves, and the
 * drag of a tab out of the strip — its ghost, and the plate that shows where a
 * drop would land.
 *
 * Both write straight to the DOM while the pointer moves and tell React once,
 * the way ChatPopup's own drag and resize do: a render of a chat per pointer
 * event is what those were written to avoid.
 */

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react'
import { createPortal } from 'react-dom'
import { DESKTOP_LAYERS, clampFloatingRect, maximizedRect } from '@/lib/window-snap'
import {
  SPLIT_GAP_PX,
  SPLIT_KEY_PAGE_PX,
  SPLIT_KEY_STEP_PX,
  clampSplitRatio,
  passedDragThreshold,
  pointInRect,
  splitDropSide,
  splitRatioBounds,
  type SplitSide,
} from '@/lib/chat-split'

// ─── The divider ───────────────────────────────────────────────────────────

interface Panel { top: number; height: number }

export function ChatSplitDivider({ ratio, panelHeight, top, horizontal, width, label, getPanel, onLive, onCommit, onEnd }: {
  ratio: number
  /** The panel's height as the layout reckons it, for the values the separator reports. */
  panelHeight: number
  /** The CSS `top` the split puts it at (`splitBoxes().dividerTop`). */
  top: string
  /** The chat's own `left` or `right`, so it stands over the same column. */
  horizontal: CSSProperties
  width: number | undefined
  label: string
  /** Where the panel stands now: its top and its height, the gap included. */
  getPanel: () => Panel | null
  /** The divider is being dragged: place the chats, no render. */
  onLive: (ratio: number) => void
  /** The ratio to keep. */
  onCommit: (ratio: number) => void
  /** Escape on the divider: the same as in the second chat, the split ends. */
  onEnd: () => void
}) {
  const ref = useRef<HTMLDivElement>(null)
  const dragging = useRef<{ ratio: number; pointerId: number } | null>(null)
  const shown = Math.round(ratio * 100)
  const { min, max } = splitRatioBounds(panelHeight)

  const move = (clientY: number, pointerId: number) => {
    const p = getPanel()
    if (!p || p.height <= 0) return
    const next = clampSplitRatio((clientY - p.top) / p.height, p.height)
    dragging.current = { ratio: next, pointerId }
    ref.current?.setAttribute('aria-valuenow', String(Math.round(next * 100)))
    onLive(next)
  }
  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    // One pointer owns the drag: another finger neither restarts nor ends it.
    if (e.button !== 0 || dragging.current) return
    e.preventDefault()
    e.stopPropagation()
    e.currentTarget.setPointerCapture?.(e.pointerId)
    dragging.current = { ratio, pointerId: e.pointerId }
    ref.current?.focus({ preventScroll: true })
  }
  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (dragging.current?.pointerId !== e.pointerId) return
    move(e.clientY, e.pointerId)
  }
  const end = (e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragging.current
    if (drag?.pointerId !== e.pointerId) return
    dragging.current = null
    if (e.currentTarget.hasPointerCapture?.(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId)
    onCommit(drag.ratio)
  }
  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      onEnd()
      return
    }
    const p = getPanel()
    if (!p || p.height <= 0) return
    let next: number | null = null
    if (e.key === 'ArrowUp') next = ratio - SPLIT_KEY_STEP_PX / p.height
    else if (e.key === 'ArrowDown') next = ratio + SPLIT_KEY_STEP_PX / p.height
    else if (e.key === 'PageUp') next = ratio - SPLIT_KEY_PAGE_PX / p.height
    else if (e.key === 'PageDown') next = ratio + SPLIT_KEY_PAGE_PX / p.height
    else if (e.key === 'Home') next = 0
    else if (e.key === 'End') next = 1
    if (next === null) return
    e.preventDefault()
    e.stopPropagation()
    const kept = clampSplitRatio(next, p.height)
    onLive(kept)
    onCommit(kept)
  }

  return (
    <div
      ref={ref}
      role="separator"
      aria-orientation="horizontal"
      aria-label={label}
      aria-valuemin={Math.round(min * 100)}
      aria-valuemax={Math.round(max * 100)}
      aria-valuenow={shown}
      tabIndex={0}
      data-testid="chat-split-divider"
      data-chat-split-part="divider"
      data-chat-split-follower=""
      className="chat-surface chat-split-divider"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={end}
      onPointerCancel={end}
      onKeyDown={onKeyDown}
      style={{ position: 'fixed', top, height: SPLIT_GAP_PX, width, ...horizontal, minWidth: 0, zIndex: DESKTOP_LAYERS.chat, touchAction: 'none' }}
    >
      <span className="chat-split-grip" aria-hidden="true" />
    </div>
  )
}

// ─── Dragging a tab out of the strip ───────────────────────────────────────

export interface TabDragZones {
  /** The docked chat's whole rectangle, or null when it is not on screen. */
  chat: { left: number; right: number; top: number; bottom: number; height: number } | null
  /** The header, the strip's row: let go there and the drag is cancelled. */
  header: { left: number; right: number; top: number; bottom: number } | null
  /** Whether the chat offers a split here, and why not. null: it does not (not docked). */
  split: 'ok' | 'full' | 'short' | null
  /** Whether a drop on the desktop opens a window, and the size that window has. */
  window: { w: number; h: number } | null
}

export type TabDragOutcome =
  | { kind: 'split'; side: SplitSide }
  | { kind: 'window'; at: { x: number; y: number }; size: { w: number; h: number } }
  | { kind: 'blocked'; reason: 'full' | 'short' }
  | { kind: 'cancel' }

/** What letting go at a point would do. Pure, so the table is tested. */
export function tabDropOutcome(x: number, y: number, zones: TabDragZones): TabDragOutcome {
  if (zones.header && pointInRect(x, y, zones.header)) return { kind: 'cancel' }
  if (zones.chat && pointInRect(x, y, zones.chat)) {
    if (zones.split === 'ok') return { kind: 'split', side: splitDropSide(y, { top: zones.chat.top, height: zones.chat.height }) }
    if (zones.split === 'full' || zones.split === 'short') return { kind: 'blocked', reason: zones.split }
    return { kind: 'cancel' }
  }
  if (!zones.window) return { kind: 'cancel' }
  // The window's header lands under the pointer, kept on the screen.
  const at = clampFloatingRect({ x: x - zones.window.w / 2, y: y - 20, width: zones.window.w, height: zones.window.h }, 8)
  // Above the shelf too: a window left over it has its composer and bottom edge underneath.
  const area = maximizedRect(0, { x, y })
  const top = Math.max(area.y + 8, Math.min(at.y, area.y + area.height - zones.window.h - 8))
  return { kind: 'window', at: { x: at.x, y: top }, size: zones.window }
}

export function useChatTabDrag({ zones, onDrop, words }: {
  zones: () => TabDragZones
  onDrop: (key: string, outcome: Extract<TabDragOutcome, { kind: 'split' | 'window' }>) => void
  /** The two sentences a plate can carry. */
  words: { full: string; short: string }
}) {
  const [label, setLabel] = useState<string | null>(null)
  const plate = useRef<HTMLDivElement>(null)
  const plateText = useRef<HTMLSpanElement>(null)
  const ghost = useRef<HTMLDivElement>(null)
  const last = useRef<{ x: number; y: number; outcome: TabDragOutcome }>({ x: 0, y: 0, outcome: { kind: 'cancel' } })
  const stop = useRef<((drop: boolean, held?: boolean) => void) | null>(null)
  const zonesRef = useRef(zones)
  const onDropRef = useRef(onDrop)
  const wordsRef = useRef(words)
  useEffect(() => { zonesRef.current = zones; onDropRef.current = onDrop; wordsRef.current = words })

  // The plate and the ghost, put where the pointer says. Straight onto the DOM.
  const paint = useCallback(() => {
    const { x, y, outcome } = last.current
    const g = ghost.current
    if (g) g.style.transform = `translate(${Math.round(x + 14)}px, ${Math.round(y + 14)}px)`
    const p = plate.current
    const t = plateText.current
    if (!p || !t) return
    p.dataset.kind = outcome.kind
    t.textContent = outcome.kind === 'blocked' ? wordsRef.current[outcome.reason] : ''
    const c = zonesRef.current().chat
    if (outcome.kind === 'window') {
      Object.assign(p.style, { left: `${outcome.at.x}px`, top: `${outcome.at.y}px`, width: `${outcome.size.w}px`, height: `${outcome.size.h}px` })
    } else if (c && (outcome.kind === 'split' || outcome.kind === 'blocked')) {
      const half = outcome.kind === 'split' ? c.height / 2 : c.height
      const upper = outcome.kind === 'blocked' || outcome.side === 'above'
      Object.assign(p.style, { left: `${c.left}px`, width: `${c.right - c.left}px`, height: `${half}px`, top: `${upper ? c.top : c.top + c.height / 2}px` })
    }
  }, [])
  useLayoutEffect(() => { if (label !== null) paint() }, [label, paint])

  const begin = useCallback((e: ReactPointerEvent, key: string, text: string) => {
    if (stop.current || (e.pointerType === 'mouse' && e.button !== 0)) return
    const startX = e.clientX
    const startY = e.clientY
    const { pointerType, pointerId } = e
    let dragging = false
    const bodyStyle = document.body.style
    const before = { cursor: bodyStyle.cursor, userSelect: bodyStyle.userSelect }

    // The finger that took the tab is the drag's; another one on the screen is not.
    const onMove = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return
      if (!dragging) {
        if (!passedDragThreshold(ev.clientX - startX, ev.clientY - startY, pointerType)) return
        dragging = true
        bodyStyle.cursor = 'grabbing'
        bodyStyle.userSelect = 'none'
        setLabel(text)
      }
      const outcome = tabDropOutcome(ev.clientX, ev.clientY, zonesRef.current())
      last.current = { x: ev.clientX, y: ev.clientY, outcome }
      paint()
    }
    const end = (drop: boolean, held = false) => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onCancel)
      window.removeEventListener('keydown', onKey, true)
      stop.current = null
      bodyStyle.cursor = before.cursor
      bodyStyle.userSelect = before.userSelect
      if (!dragging) return
      setLabel(null)
      // The click that follows a drag is not a click on a tab: it would switch to
      // it. Taken at the window, once, before anything else sees it.
      const swallow = (ev: Event) => { ev.stopPropagation(); ev.preventDefault() }
      const disarm = () => {
        window.removeEventListener('click', swallow, true)
        window.removeEventListener('pointerup', released, true)
        window.removeEventListener('pointercancel', released, true)
        window.removeEventListener('pointerdown', disarm, true)
      }
      const released = (ev: PointerEvent) => { if (ev.pointerId === pointerId) window.setTimeout(disarm, 0) }
      window.addEventListener('click', swallow, { capture: true, once: true })
      // Ended with the pointer still down (Escape): its click comes when it is let go.
      if (held) {
        window.addEventListener('pointerup', released, true)
        window.addEventListener('pointercancel', released, true)
        window.addEventListener('pointerdown', disarm, true)
      } else window.setTimeout(disarm, 0)
      const outcome = last.current.outcome
      if (drop && (outcome.kind === 'split' || outcome.kind === 'window')) onDropRef.current(key, outcome)
    }
    const onUp = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return
      if (dragging) last.current = { x: ev.clientX, y: ev.clientY, outcome: tabDropOutcome(ev.clientX, ev.clientY, zonesRef.current()) }
      end(true)
    }
    const onCancel = (ev: PointerEvent) => { if (ev.pointerId === pointerId) end(false) }
    // Escape ends the drag and is the drag's alone: the chat closes on it too,
    // and a key that cancels a gesture must not also close the window it is in.
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key !== 'Escape' || !dragging) return
      ev.stopPropagation()
      ev.preventDefault()
      end(false, true)
    }
    stop.current = end
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onCancel)
    window.addEventListener('keydown', onKey, true)
  }, [paint])

  // A chat that goes away mid-drag takes the drag with it, dropping nothing.
  useEffect(() => () => { stop.current?.(false, true) }, [])

  const layer = label !== null && typeof document !== 'undefined'
    ? createPortal(
        <div className="chat-surface chat-tab-drag" data-testid="chat-tab-drag" aria-hidden="true" style={{ zIndex: DESKTOP_LAYERS.menu }}>
          <div ref={plate} className="chat-drop-plate" data-testid="chat-drop-plate" data-kind="cancel"><span ref={plateText} /></div>
          <div ref={ghost} className="chat-tab-ghost" data-testid="chat-tab-ghost">{label}</div>
        </div>,
        document.body,
      )
    : null

  return { begin, layer, dragging: label !== null }
}
