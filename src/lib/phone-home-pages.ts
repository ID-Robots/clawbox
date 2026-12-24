/**
 * The phone's home screen as pages (TASK-3386), the way an iPhone's is.
 *
 * Held upright (a viewport under 768 px, at least as tall as it is wide) the
 * home screen shows EVERY app as icons on pages of a fixed number of rows that
 * fill the screen; a swipe left or right turns the page, with dots above the
 * dock for where you are. Landscape, a tablet and the desktop keep the scrolling
 * grid as before.
 *
 * The icons keep their free cells (src/lib/phone-icon-grid.ts) in ONE row space
 * across the pages: row `r` stands on page `floor(r / rows)`, at row `r % rows`
 * of it, so placing, dropping and swapping need no page of their own. The rows
 * per page are stored with the cells, so a screen of another height keeps each
 * icon on its page (`rebasePhoneCells`).
 *
 * Every rule here is pure — numbers in, numbers out — so the swipe and the page
 * math are tested without a DOM; page.tsx only measures and draws.
 */

import type { IconLayout, IconSlot } from "@/lib/desktop-icon-layout";
import { MAX_PHONE_ROWS, phoneGridRows, type PhoneIconCells } from "@/lib/phone-icon-grid";

/** The page dots' strip between the icons and the dock. */
export const PHONE_PAGE_DOTS_PX = 28;
/**
 * What a page's rows are counted over at the bottom: the height of the bar that
 * stood there before the dock. The dock is taller, and that comes out of the
 * cells' height, never out of the row count: a page saved with N rows keeps
 * them, and every icon its place (`rebasePhoneCells`).
 */
export const PHONE_BAR_PX = 56;
/** The dock under the home pages, without the safe-area inset (TASK-3946): a 72px row and 8px under it. */
export const PHONE_DOCK_PX = 80;
/** The dock's apps, left to right: built-in app ids. One this desktop does not have is left out. */
export const PHONE_DOCK_APP_IDS: readonly string[] = ["clawbox", "browser", "files", "settings"];
/** Travel before a press on the home screen is a swipe rather than a tap (as an icon's lift slop). */
export const PAGE_SWIPE_SLOP_PX = 10;
/** A flick: the finger's speed (px/ms) over the swipe's last moments that turns the page whatever the distance. */
export const PAGE_FLICK_SPEED = 0.3;
/** How far past the first or the last page a drag goes, as a share of the finger's travel. */
export const PAGE_EDGE_RESISTANCE = 0.3;
/** The snap into a page: never quicker or slower than these (ms). */
export const PAGE_SNAP_MIN_MS = 180;
export const PAGE_SNAP_MAX_MS = 380;
/** A lifted icon held this close to the screen's side… */
export const PAGE_EDGE_ZONE_PX = 24;
/** …this long turns the page under it. */
export const PAGE_EDGE_HOLD_MS = 600;
/** The samples a flick's speed is read from (ms). */
export const PAGE_FLICK_WINDOW_MS = 100;

export interface PageSample {
  x: number;
  t: number;
}

/** The phone is held upright: the phone layout, at least as tall as wide (CSS's `orientation: portrait`). */
export function isPhonePortrait(width: number, height: number): boolean {
  return Number.isFinite(width) && Number.isFinite(height) && width > 0 && width < 768 && height >= width;
}

/**
 * Rows on one page: as many rows of at least `cellH` as fit between the top
 * reserve and the dots above the bar. Never fewer than one.
 */
export function phonePageRows(viewportHeight: number, topReserve: number, cellH: number): number {
  if (!(cellH > 0)) return 1;
  const room = viewportHeight - topReserve - PHONE_BAR_PX - PHONE_PAGE_DOTS_PX;
  return Math.max(1, Math.min(MAX_PHONE_ROWS, Math.floor(room / cellH) || 1));
}

/** The page a cell stands on, and its row on that page. */
export function phonePageOf(slot: IconSlot, rows: number): { page: number; row: number } {
  const per = Math.max(1, Math.floor(rows) || 1);
  return { page: Math.floor(slot.row / per), row: slot.row % per };
}

/** Pages the home screen has: every page an icon or the `+` tile stands on, at least one. */
export function phonePageCount(layout: IconLayout, rows: number, tile: IconSlot | null): number {
  const per = Math.max(1, Math.floor(rows) || 1);
  return Math.ceil(phoneGridRows(layout, per, tile) / per);
}

/**
 * Where a cell is drawn on the pager, as shares of ONE page's box: page `p`
 * stands `p` page widths to the right of the first. Strings, so the cells fill
 * whatever height the page is given (the bar's safe-area inset included).
 */
export function phonePageCellBox(slot: IconSlot, cols: number, rows: number): { left: string; top: string; width: string; height: string } {
  const width = Math.max(1, Math.floor(cols) || 1);
  const { page, row } = phonePageOf(slot, rows);
  const per = Math.max(1, Math.floor(rows) || 1);
  const pct = (n: number) => `${Math.round(n * 1000) / 1000}%`;
  return {
    left: pct(page * 100 + (slot.col * 100) / width),
    top: pct((row * 100) / per),
    width: pct(100 / width),
    height: pct(100 / per),
  };
}

/**
 * Stored cells re-based onto pages of `rows` rows. Each icon keeps its page and
 * its row on it when that row still exists; an icon whose row is gone (a
 * shorter screen) loses its cell and takes a free one. Cells saved with no page
 * height (TASK-3302's scrolling grid) are already one row space: kept as they
 * are. The same object comes back when nothing changes.
 */
export function rebasePhoneCells(stored: PhoneIconCells | null, rows: number): PhoneIconCells | null {
  const per = Math.max(1, Math.floor(rows) || 1);
  if (!stored || stored.rows === undefined || stored.rows === per) return stored;
  const from = stored.rows;
  const kept: Array<[string, IconSlot]> = [];
  for (const [id, cell] of Object.entries(stored.cells)) {
    const page = Math.floor(cell.row / from);
    const row = cell.row % from;
    const next = page * per + row;
    if (row < per && next < MAX_PHONE_ROWS) kept.push([id, { row: next, col: cell.col }]);
  }
  return { cols: stored.cols, rows: per, cells: Object.fromEntries(kept) };
}

/**
 * What a drop on the phone ON ITS SIDE keeps: the landscape grid's cells, plus
 * what only the upright pages know — the page height already stored (so
 * `rebasePhoneCells` still keeps each icon on its page) and the cells of apps
 * landscape does not draw (those standing only on the home pages).
 *
 * No two apps ever share a cell: where a landscape icon now stands on a cell
 * such an app held (dropped onto it), the two swap — the app takes that icon's
 * previous stored cell. When that cell is not free either, the app keeps no
 * cell and takes the first free one upright (`placePhoneIcons`).
 *
 * Only `dropped` — the icon the user let go of — may displace such an app. Any
 * other landscape icon on its cell (one landscape placed by itself, e.g. a new
 * app with no cell yet) is not written: the app keeps its cell, and that icon
 * takes the first free cell upright. With no `dropped` given, every icon on
 * such a cell counts as dropped.
 */
export function landscapeCellsToStore(stored: PhoneIconCells | null, cells: IconLayout, cols: number, dropped?: string): PhoneIconCells {
  const kept: IconLayout = {};
  const written: IconLayout = { ...cells };
  const at = (slot: IconSlot) => `${slot.row}:${slot.col}`;
  const taken = new Set(Object.values(cells).map(at));
  const storedCells = stored?.cells ?? {};
  for (const [id, cell] of Object.entries(storedCells)) {
    if (Object.prototype.hasOwnProperty.call(cells, id)) continue;
    let place: IconSlot | undefined = cell;
    if (taken.has(at(cell))) {
      const over = Object.keys(cells).find((other) => at(cells[other]) === at(cell));
      if (over && dropped !== undefined && over !== dropped) {
        delete written[over];
        kept[id] = cell;
        continue;
      }
      const previous = over && Object.prototype.hasOwnProperty.call(storedCells, over) ? storedCells[over] : undefined;
      place = previous && !taken.has(at(previous)) ? previous : undefined;
    }
    if (!place) continue;
    kept[id] = place;
    taken.add(at(place));
  }
  const merged = { ...kept, ...written };
  // A kept cell may stand right of a narrower grid's edge: the stored column
  // count covers it, or the write is rejected (`parsePhoneCells`).
  const width = Object.values(merged).reduce((w, cell) => Math.max(w, cell.col + 1), cols);
  return { cols: width, ...(stored?.rows !== undefined ? { rows: stored.rows } : {}), cells: merged };
}

/**
 * The cell under a point on the pager. `rect` is the first page's box where it
 * stands NOW (its left moves with the pages); a point right of it falls on a
 * later page. Null outside the pages' height or left of the first page.
 */
export function phonePagedCellAt(
  x: number,
  y: number,
  rect: { left: number; top: number; width: number; height: number },
  cols: number,
  rows: number,
): IconSlot | null {
  const width = Math.max(1, Math.floor(cols) || 1);
  const per = Math.max(1, Math.floor(rows) || 1);
  if (!(rect.width > 0) || !(rect.height > 0)) return null;
  const dx = x - rect.left;
  const dy = y - rect.top;
  if (dx < 0 || dy < 0 || dy >= rect.height) return null;
  const page = Math.floor(dx / rect.width);
  const col = Math.min(width - 1, Math.floor(((dx - page * rect.width) / rect.width) * width));
  const row = Math.min(per - 1, Math.floor((dy / rect.height) * per));
  const at = page * per + row;
  return at < MAX_PHONE_ROWS ? { row: at, col } : null;
}

/**
 * The pager's position (px from the first page) for a drag: inside the pages
 * it follows the finger; past the first or the last it gives only a share of
 * the travel, the rubber band a phone draws there.
 */
export function rubberBand(position: number, max: number): number {
  const end = Math.max(0, max);
  if (position < 0) return position * PAGE_EDGE_RESISTANCE;
  if (position > end) return end + (position - end) * PAGE_EDGE_RESISTANCE;
  return position;
}

/** The finger's speed along x (px/ms, positive to the right) over the last PAGE_FLICK_WINDOW_MS of `samples` (oldest first). */
export function swipeSpeed(samples: readonly PageSample[]): number {
  const last = samples[samples.length - 1];
  if (!last) return 0;
  let first = last;
  for (let i = samples.length - 2; i >= 0; i--) {
    if (last.t - samples[i].t > PAGE_FLICK_WINDOW_MS) break;
    first = samples[i];
  }
  const dt = last.t - first.t;
  return dt > 0 ? (last.x - first.x) / dt : 0;
}

/**
 * The page a let-go swipe lands on. `position` is where the pager stands (px
 * from the first page), `speed` the finger's (px/ms, positive to the right),
 * `fromPage` the page the swipe began on. A flick turns the page in its
 * direction; a slower let-go lands on the nearest page. One page per swipe, as
 * on a phone, and never past the first or the last.
 */
export function snapPhonePage(position: number, speed: number, width: number, pageCount: number, fromPage: number): number {
  const last = Math.max(0, Math.floor(pageCount) - 1);
  if (!(width > 0) || last === 0) return 0;
  const exact = position / width;
  let page: number;
  if (Math.abs(speed) >= PAGE_FLICK_SPEED) page = speed < 0 ? Math.floor(exact) + 1 : Math.ceil(exact) - 1;
  else page = Math.round(exact);
  page = Math.min(fromPage + 1, Math.max(fromPage - 1, page));
  return Math.min(last, Math.max(0, page));
}

/**
 * How long the snap into a page takes. The snap eases out (`easeOutCubic`),
 * which starts at 3 × distance / duration: matched to the finger's speed when
 * it let go, the page carries on at that speed and settles — the momentum.
 */
export function snapDuration(distance: number, speed: number): number {
  const d = Math.abs(distance);
  if (d < 0.5) return 0;
  const v = Math.abs(speed);
  const t = v > 0 ? (3 * d) / v : PAGE_SNAP_MAX_MS;
  return Math.round(Math.min(PAGE_SNAP_MAX_MS, Math.max(PAGE_SNAP_MIN_MS, t)));
}

/** The snap's easing: fast first, settling into the page. */
export function easeOutCubic(t: number): number {
  const c = Math.min(1, Math.max(0, t));
  return 1 - (1 - c) ** 3;
}

/** A lifted icon at `x` on a screen `width` wide turns the page: -1 at the left side, 1 at the right, 0 elsewhere. */
export function edgeTurn(x: number, width: number): -1 | 0 | 1 {
  if (!(width > 0)) return 0;
  if (x <= PAGE_EDGE_ZONE_PX) return -1;
  if (x >= width - PAGE_EDGE_ZONE_PX) return 1;
  return 0;
}
