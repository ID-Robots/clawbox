/**
 * Free placement of the desktop icons on the PHONE layout (TASK-3302).
 *
 * The desktop's `icon_grid` (src/lib/desktop-icon-layout.ts) is an ORDER: the
 * icons always stand dense, and a drag only reorders them. On a phone (the
 * desktop's `isMobile`, a viewport under 768 px) an icon can stand in ANY cell
 * of the grid instead — alone in the bottom-right corner, with empty cells
 * around it — the way a phone's home screen works.
 *
 * Those cells are absolute, so they belong to one screen shape: they are kept
 * in THIS browser's localStorage, per signed-in user (the way
 * src/lib/desktop-state-client.ts keys its copy), with the column count they
 * were saved for — never in `icon_grid`, which every browser of the box shares
 * with the desktop layout. With no user known nothing is kept.
 *
 * The rules, as pure functions:
 * - Nothing stored draws exactly the dense row layout the phone drew before:
 *   every icon then takes the first free cell in its dense order.
 * - An icon with no stored cell takes the first free cell in reading order; the
 *   cell of an icon that is gone is dropped; a cell another column count (or a
 *   corrupt hand edit) puts out of range is re-placed the same way, and the
 *   rest keep their cells. No two icons ever share a cell.
 * - A drop on an empty cell moves only that icon; on an occupied cell the two
 *   swap (`dropPhoneIcon`).
 * - The `+` tile takes the first free cell after the last occupied one
 *   (`phoneTileCell`), and the grid covers at least the rows the screen shows
 *   (`phoneGridRows`).
 * - A stored value that is not the shape written here, or is oversized, is
 *   ignored (`parsePhoneCells`).
 * - Folders (TASK-3950) are kept in the same value, a folder's cell under its
 *   own id beside the icons'; their rules are src/lib/phone-folders.ts.
 */

import type { IconLayout, IconSlot } from "@/lib/desktop-icon-layout";

/**
 * The phone's cells as stored: where each icon stands, and the column count that
 * was drawn — and, from the home screen's pages (TASK-3386), the rows of one
 * page, so each icon stays on its page (src/lib/phone-home-pages.ts). `folders`
 * is there only once there is a folder (TASK-3950).
 */
export type PhoneIconCells = { cols: number; rows?: number; cells: IconLayout; folders?: Record<string, PhoneFolder> };

/** A folder: its apps' icon ids in order, and its name once someone gave it one. */
export type PhoneFolder = { name?: string; apps: string[] };

/** How long a finger rests on an icon before it lifts (vibrates, grows) and can be dragged. */
export const PHONE_LIFT_MS = 450;
/** How far (|dx| + |dy|, CSS px) a finger may wander and still count as resting, or as not yet moving a lifted icon. */
export const PHONE_LIFT_SLOP_PX = 10;
/** The lifted icon's visible lift, appended to the transform that moves it. */
export const PHONE_LIFT_SCALE = "scale(1.12)";

/** Past these a stored value is not ours: ignored, never repaired. */
export const MAX_PHONE_COLS = 64;
export const MAX_PHONE_ROWS = 200;
export const MAX_PHONE_ICONS = 1000;
export const MAX_PHONE_CELLS_CHARS = 65_536;
const MAX_ICON_ID_CHARS = 256;
export const MAX_PHONE_FOLDER_NAME_CHARS = 40;

/** A folder's id in `cells` and `folders`: no app id has a colon in it. */
const FOLDER_ID = /^phone-folder:[1-9]\d{0,8}$/;
export function isPhoneFolderId(id: string): boolean {
  return FOLDER_ID.test(id);
}

const LOCAL_PREFIX = "clawbox:phone-icon-cells:v1:";

type StorageLike = Pick<Storage, "getItem" | "setItem" | "removeItem">;

function browserStorage(): StorageLike | null {
  try {
    return typeof window !== "undefined" && window.localStorage ? window.localStorage : null;
  } catch {
    // A browser with storage switched off throws on the property itself.
    return null;
  }
}

export function phoneCellsKey(user: string): string {
  return `${LOCAL_PREFIX}${user}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function own(record: Record<string, unknown>, key: string): unknown {
  return Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined;
}

function isCount(value: unknown, max: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value < max;
}

/** The stored folders, rebuilt; null for any the page would not write: under two apps, an app twice, a folder in a folder. */
function parseFolders(value: unknown): Record<string, PhoneFolder> | null {
  if (!isRecord(value)) return null;
  const seen = new Set<string>();
  const rebuilt: Array<[string, PhoneFolder]> = [];
  for (const [id, folder] of Object.entries(value)) {
    if (!isPhoneFolderId(id) || !isRecord(folder)) return null;
    const name = own(folder, "name");
    const apps = own(folder, "apps");
    if (name !== undefined && (typeof name !== "string" || !name.trim() || name.length > MAX_PHONE_FOLDER_NAME_CHARS)) return null;
    if (!Array.isArray(apps) || apps.length < 2) return null;
    for (const app of apps as unknown[]) {
      if (typeof app !== "string" || !app || app.length > MAX_ICON_ID_CHARS || isPhoneFolderId(app) || seen.has(app)) return null;
      seen.add(app);
    }
    rebuilt.push([id, { ...(name !== undefined ? { name: name as string } : {}), apps: [...(apps as string[])] }]);
  }
  return seen.size > MAX_PHONE_ICONS ? null : Object.fromEntries(rebuilt);
}

/**
 * The stored value, rebuilt field by field — or null for anything that is not
 * exactly what `writePhoneCells` writes: not JSON, oversized, a column count out
 * of range, too many icons, any cell that is not two whole numbers inside the
 * column count it claims, or a bad folder. Ignored whole rather than half-trusted.
 */
export function parsePhoneCells(raw: unknown): PhoneIconCells | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_PHONE_CELLS_CHARS) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(value)) return null;
  const cols = own(value, "cols");
  const rows = own(value, "rows");
  const cells = own(value, "cells");
  if (typeof cols !== "number" || !Number.isInteger(cols) || cols < 1 || cols > MAX_PHONE_COLS) return null;
  if (rows !== undefined && (typeof rows !== "number" || !Number.isInteger(rows) || rows < 1 || rows > MAX_PHONE_ROWS)) return null;
  if (!isRecord(cells)) return null;
  const entries = Object.entries(cells);
  if (entries.length > MAX_PHONE_ICONS) return null;
  const rebuilt: Array<[string, IconSlot]> = [];
  for (const [id, cell] of entries) {
    if (!id || id.length > MAX_ICON_ID_CHARS || !isRecord(cell)) return null;
    const row = own(cell, "row");
    const col = own(cell, "col");
    if (!isCount(row, MAX_PHONE_ROWS) || !isCount(col, cols)) return null;
    rebuilt.push([id, { row, col }]);
  }
  const stored = own(value, "folders");
  const folders = stored === undefined ? {} : parseFolders(stored);
  if (!folders) return null;
  // fromEntries defines own properties, so an id such as `__proto__` stays an id.
  return { cols, ...(rows !== undefined ? { rows: rows as number } : {}), cells: Object.fromEntries(rebuilt), ...(Object.keys(folders).length ? { folders } : {}) };
}

/** This browser's cells for `user`, or null (none, unreadable, or not ours). */
export function readPhoneCells(user: string, storage: StorageLike | null = browserStorage()): PhoneIconCells | null {
  if (!storage || !user) return null;
  try {
    return parsePhoneCells(storage.getItem(phoneCellsKey(user)));
  } catch {
    return null;
  }
}

/** Keep `value` for `user` in this browser. A value the reader would ignore is not written. */
export function writePhoneCells(user: string, value: PhoneIconCells, storage: StorageLike | null = browserStorage()): void {
  if (!storage || !user) return;
  const raw = JSON.stringify({ cols: value.cols, ...(value.rows !== undefined ? { rows: value.rows } : {}), cells: value.cells, ...(value.folders ? { folders: value.folders } : {}) });
  if (!parsePhoneCells(raw)) return;
  try {
    storage.setItem(phoneCellsKey(user), raw);
  } catch {
    // Quota, or storage switched off: the cells last until the page goes.
  }
}

/** Forget `user`'s cells in this browser ("Arrange icons" on the phone). */
export function forgetPhoneCells(user: string, storage: StorageLike | null = browserStorage()): void {
  if (!storage || !user) return;
  try {
    storage.removeItem(phoneCellsKey(user));
  } catch {
    // Storage switched off: there is nothing kept to forget.
  }
}

function columns(cols: number): number {
  return Math.max(1, Math.floor(cols) || 1);
}

/**
 * Where every icon in `ids` stands on a phone grid `cols` wide.
 *
 * `dense` is the phone's dense row layout (`layoutIcons` in row flow, same
 * `cols`): its reading order decides who keeps a contested cell and in which
 * order the icons without one take the free cells, so with nothing stored the
 * result IS `dense`. A stored cell is kept when it is inside `cols` and nobody
 * earlier in that order holds it; every other icon takes the first free cell in
 * reading order. Stored cells of icons not in `ids` are dropped.
 */
export function placePhoneIcons(
  ids: readonly string[],
  stored: PhoneIconCells | null,
  cols: number,
  dense: IconLayout,
): IconLayout {
  const width = columns(cols);
  const denseIndex = (id: string): number => {
    const slot = own(dense, id) as IconSlot | undefined;
    return slot ? slot.row * width + slot.col : Number.MAX_SAFE_INTEGER;
  };
  const order = ids
    .map((id, i) => ({ id, i, at: denseIndex(id) }))
    .sort((a, b) => a.at - b.at || a.i - b.i)
    .map((entry) => entry.id);
  const cells = stored ? stored.cells : {};
  const taken = new Set<number>();
  const layout: IconLayout = {};
  const rest: string[] = [];
  for (const id of order) {
    const cell = own(cells, id) as IconSlot | undefined;
    const index = cell && isCount(cell.row, MAX_PHONE_ROWS) && isCount(cell.col, width) ? cell.row * width + cell.col : -1;
    if (index === -1 || taken.has(index)) {
      rest.push(id);
      continue;
    }
    taken.add(index);
    layout[id] = { row: cell!.row, col: cell!.col };
  }
  let next = 0;
  for (const id of rest) {
    while (taken.has(next)) next++;
    taken.add(next);
    layout[id] = { row: Math.floor(next / width), col: next % width };
  }
  return layout;
}

/**
 * `id` dropped on `target`: an empty cell moves only `id`; a cell another icon
 * holds swaps the two. The same layout object comes back when nothing moves (an
 * unknown icon, a bad cell, or a drop on its own cell).
 */
export function dropPhoneIcon(layout: IconLayout, id: string, target: IconSlot): IconLayout {
  const from = own(layout, id) as IconSlot | undefined;
  if (!from || !isCount(target.row, MAX_PHONE_ROWS) || !Number.isInteger(target.col) || target.col < 0) return layout;
  if (from.row === target.row && from.col === target.col) return layout;
  const next: IconLayout = { ...layout, [id]: { row: target.row, col: target.col } };
  const other = Object.keys(layout).find((key) => key !== id && layout[key].row === target.row && layout[key].col === target.col);
  if (other) next[other] = { row: from.row, col: from.col };
  return next;
}

/** The `+` tile's cell: the first free cell after the last occupied one, in reading order. */
export function phoneTileCell(layout: IconLayout, cols: number): IconSlot {
  const width = columns(cols);
  let last = -1;
  for (const slot of Object.values(layout)) last = Math.max(last, slot.row * width + slot.col);
  const index = last + 1;
  return { row: Math.floor(index / width), col: index % width };
}

/** Rows the phone grid draws: at least the `visibleRows` the screen shows, more when an icon or the tile stands lower. */
export function phoneGridRows(layout: IconLayout, visibleRows: number, tile: IconSlot | null): number {
  let rows = Math.max(1, Math.floor(visibleRows) || 1);
  for (const slot of Object.values(layout)) rows = Math.max(rows, slot.row + 1);
  if (tile) rows = Math.max(rows, tile.row + 1);
  return rows;
}

/**
 * The cell under a point, for a grid of `cols` x `rows` cells drawn in `rect`;
 * null outside it (a drop there goes home). The grid's element can be taller
 * than its rows — it reaches the bottom of the screen — and that last strip
 * belongs to the last row.
 */
export function phoneCellAt(
  x: number,
  y: number,
  rect: { left: number; top: number; width: number; height: number },
  cellW: number,
  cellH: number,
  cols: number,
  rows: number,
): IconSlot | null {
  if (!(cellW > 0) || !(cellH > 0)) return null;
  if (x < rect.left || x >= rect.left + rect.width || y < rect.top || y >= rect.top + rect.height) return null;
  const col = Math.floor((x - rect.left) / cellW);
  if (col >= columns(cols)) return null;
  const row = Math.min(Math.floor((y - rect.top) / cellH), Math.max(1, Math.floor(rows) || 1) - 1);
  return { row, col };
}
