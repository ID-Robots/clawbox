/**
 * Two chats in the docked chat panel, one above the other (TASK-3880).
 *
 * The panel is the main chat. A split gives the lower or upper part of its
 * height to a second chat, bound to one of the strip's tabs (ChatPopup hosts it
 * as a pinned popup, the one a tab's own window uses), and a divider between
 * them. Pure and client-safe: the geometry, the drop zones and the one record
 * the browser keeps.
 *
 * `ratio` is always the share of the panel the UPPER chat has, whichever chat
 * that is, so the divider keeps its place when the tab is moved to the other
 * side.
 */

/** Which side of the main chat the second chat stands on. */
export type SplitSide = 'above' | 'below'

export interface ChatSplit {
  /** The tab's session key: the one conversation the second chat shows. */
  session: string
  side: SplitSide
  /** The upper chat's share of the panel's height, 0..1. */
  ratio: number
}

/** The gap between the two chats, which the divider's hit area fills. */
export const SPLIT_GAP_PX = 8
/** Each chat's own floor: its header, a few lines of conversation and the composer. */
export const SPLIT_MIN_PANE_PX = 250
export const DEFAULT_SPLIT_RATIO = 0.5
/** What an arrow key moves the divider by, and what PageUp / PageDown move it by. */
export const SPLIT_KEY_STEP_PX = 16
export const SPLIT_KEY_PAGE_PX = 80

const STORAGE_KEY = 'clawbox-chat-split'

/** Each person's own split: two people on one browser never share a tab. */
export function splitStorageKey(chatUser: string | null | undefined): string {
  return chatUser ? `${STORAGE_KEY}:user:${chatUser}` : STORAGE_KEY
}

/** Whether a panel this tall (px) has room for two chats and the gap. */
export function splitFits(panelHeight: number): boolean {
  return Number.isFinite(panelHeight) && panelHeight >= 2 * SPLIT_MIN_PANE_PX + SPLIT_GAP_PX
}

/** The smallest and largest share the upper chat may have in a panel this tall. */
export function splitRatioBounds(panelHeight: number): { min: number; max: number } {
  if (!(panelHeight > 0)) return { min: 0.5, max: 0.5 }
  // Each chat is its share of the panel less half the gap, so the floor is
  // measured from there: a bare 250 / panelHeight left each a few px short.
  const min = Math.min(0.5, (SPLIT_MIN_PANE_PX + SPLIT_GAP_PX / 2) / panelHeight)
  return { min, max: 1 - min }
}

/** A ratio kept between the floors of a panel this tall; a bad one is the middle. */
export function clampSplitRatio(ratio: number, panelHeight: number): number {
  const { min, max } = splitRatioBounds(panelHeight)
  const value = Number.isFinite(ratio) ? ratio : DEFAULT_SPLIT_RATIO
  return Math.min(max, Math.max(min, value))
}

/** The side a drop at `y` lands on: the upper half of the chat, or the lower. */
export function splitDropSide(y: number, rect: { top: number; height: number }): SplitSide {
  return y < rect.top + rect.height / 2 ? 'above' : 'below'
}

/** Is a point inside a rectangle (edges inclusive)? */
export function pointInRect(x: number, y: number, rect: { left: number; right: number; top: number; bottom: number }): boolean {
  return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom
}

/** Has a pointer travelled far enough from where it went down to be dragging? */
export const TAB_DRAG_THRESHOLD_PX = 6
export function passedDragThreshold(dx: number, dy: number, pointerType: string): boolean {
  const far = Math.hypot(dx, dy) >= TAB_DRAG_THRESHOLD_PX
  // A finger moving along the strip scrolls it; only a move that leaves it
  // sideways-or-down is a drag.
  return pointerType === 'touch' ? far && Math.abs(dy) > Math.abs(dx) : far
}

/** The CSS box of one chat in the panel: a `top` and a `bottom` against the viewport. */
export interface SplitBox { top: string; bottom: string }

/**
 * Where the two chats and the divider stand. `top` is the panel's top edge in
 * px and `bottom` the CSS length of its bottom inset (a calc() is fine); both
 * are what the single docked chat is placed with. The panel's height is what
 * is left between them, and percentages in `top` / `bottom` of a fixed box
 * resolve against the same viewport they are measured from.
 */
export function splitBoxes(split: Pick<ChatSplit, 'side' | 'ratio'>, top: number, bottom: string): { main: SplitBox; pane: SplitBox; dividerTop: string } {
  const h = `(100% - ${top}px - (${bottom}))`
  const half = SPLIT_GAP_PX / 2
  const upper: SplitBox = { top: `${top}px`, bottom: `calc((${bottom}) + (1 - ${split.ratio}) * ${h} + ${half}px)` }
  const lower: SplitBox = { top: `calc(${top}px + ${split.ratio} * ${h} + ${half}px)`, bottom: `calc(${bottom})` }
  return {
    main: split.side === 'above' ? lower : upper,
    pane: split.side === 'above' ? upper : lower,
    dividerTop: `calc(${top}px + ${split.ratio} * ${h} - ${half}px)`,
  }
}

/** A stored or received value read as a split, or null when it is not one. */
export function parseSplit(raw: unknown): ChatSplit | null {
  if (!raw || typeof raw !== 'object') return null
  const { session, side, ratio } = raw as { session?: unknown; side?: unknown; ratio?: unknown }
  if (typeof session !== 'string' || session.length === 0) return null
  if (side !== 'above' && side !== 'below') return null
  return { session, side, ratio: typeof ratio === 'number' && ratio > 0 && ratio < 1 ? ratio : DEFAULT_SPLIT_RATIO }
}

export function readStoredSplit(storageKey: string): ChatSplit | null {
  if (typeof window === 'undefined') return null
  try {
    const raw = window.localStorage?.getItem(storageKey)
    return raw ? parseSplit(JSON.parse(raw)) : null
  } catch {
    return null
  }
}

/** Remembers the split, or forgets it when there is none. */
export function writeStoredSplit(storageKey: string, split: ChatSplit | null): void {
  try {
    if (split) window.localStorage?.setItem(storageKey, JSON.stringify(split))
    else window.localStorage?.removeItem(storageKey)
  } catch { /* localStorage unavailable */ }
}
