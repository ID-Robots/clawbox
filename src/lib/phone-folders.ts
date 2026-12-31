/**
 * App folders on the phone's home screen (TASK-3950), as pure functions.
 *
 * A folder is an icon among the icons: it stands in a cell under its own id
 * (`phone-folder:<n>`) and is dragged, swapped and carried to another page like
 * one. Folders are stored with the phone's cells (src/lib/phone-icon-grid.ts),
 * never in the shared `icon_grid`; the desktop and a tablet know nothing of them.
 *
 * - A drop on the MIDDLE of a cell somebody holds goes into a folder there; a
 *   drop near the cell's edge, or on an empty cell, moves or swaps as before
 *   (`phoneDropAt`). A folder never goes into a folder: it always moves.
 * - An app is in one folder at most. A folder left with one app is gone, and
 *   that app has its cell.
 * - A folder shows only the apps the phone draws right now: upright the dock's
 *   apps are left out of it, on its side the apps that are not on the desktop.
 *   With one of its apps drawn, that app alone stands in the folder's cell and
 *   the folder is kept for when the others are back.
 * - A new app is in no folder, so it takes a free cell on a page.
 */

import type { IconLayout, IconSlot } from "@/lib/desktop-icon-layout";
import {
  MAX_PHONE_FOLDER_NAME_CHARS,
  MAX_PHONE_ROWS,
  dropPhoneIcon,
  isPhoneFolderId,
  placePhoneIcons,
  type PhoneFolder,
  type PhoneIconCells,
} from "@/lib/phone-icon-grid";

export type PhoneFolders = Record<string, PhoneFolder>;

/** The home screen: the cell of every icon drawn (apps on a page, and folders), and every folder kept. */
export interface PhoneHome {
  layout: IconLayout;
  folders: PhoneFolders;
}

/** A folder as drawn: only the apps the phone shows now, two at least. */
export interface DrawnPhoneFolder {
  id: string;
  name?: string;
  apps: string[];
}

/** The middle of a cell, as a share of its width and of its height: a drop there means a folder. */
export const PHONE_FOLDER_ZONE = 0.6;

/** What letting an icon go would do: go into a folder with `onto`, or stand in `cell`. */
export interface PhoneDrop {
  cell: IconSlot;
  onto?: string;
}

const has = (record: object, key: string) => Object.prototype.hasOwnProperty.call(record, key);

/** The folder `app` is kept in, or null. */
export function phoneFolderOf(folders: PhoneFolders | undefined, app: string): string | null {
  return Object.keys(folders ?? {}).find((id) => folders![id].apps.includes(app)) ?? null;
}

/**
 * Where everything in `ids` stands, `placePhoneIcons` with the folders in it.
 * With no folder stored the layout IS `placePhoneIcons`'.
 */
export function placePhoneHome(
  ids: readonly string[],
  stored: PhoneIconCells | null,
  cols: number,
  dense: IconLayout,
): PhoneHome & { drawn: DrawnPhoneFolder[] } {
  const folders = stored?.folders ?? {};
  const drawn: DrawnPhoneFolder[] = [];
  const inside = new Set<string>();
  const cells = { ...stored?.cells };
  const order = { ...dense };
  for (const [id, folder] of Object.entries(folders)) {
    const apps = folder.apps.filter((app) => ids.includes(app));
    if (apps.length === 1) {
      if (has(cells, id)) cells[apps[0]] = cells[id];
      else delete cells[apps[0]];
    }
    if (apps.length < 2) continue;
    drawn.push({ id, ...(folder.name !== undefined ? { name: folder.name } : {}), apps });
    for (const app of apps) inside.add(app);
    // With no cell of its own it takes a free one where its first app would.
    const first = apps.find((app) => has(dense, app));
    if (first) order[id] = dense[first];
  }
  const items = [...ids.filter((id) => !inside.has(id)), ...drawn.map((folder) => folder.id)];
  return { layout: placePhoneIcons(items, stored && { ...stored, cells }, cols, order), folders, drawn };
}

/** A point `across` and `down` a cell (0 to 1 each) is on its middle. */
export function onPhoneCellMiddle(across: number, down: number): boolean {
  return Math.abs(across - 0.5) <= PHONE_FOLDER_ZONE / 2 && Math.abs(down - 0.5) <= PHONE_FOLDER_ZONE / 2;
}

/**
 * The free cell nearest after `near` (itself, if free): the rest of its page,
 * the page's cells before it, then the pages after. With no `pageRows` (the
 * scrolling grid) simply the next one down. With none left down to the last row
 * a stored cell can have, the nearest one before; null when every cell is held.
 */
export function freePhoneCell(layout: IconLayout, near: IconSlot, cols: number, pageRows?: number): IconSlot | null {
  const width = Math.max(1, Math.floor(cols) || 1);
  const held = new Set(Object.values(layout).map((slot) => slot.row * width + slot.col));
  const at = near.row * width + near.col;
  const start = pageRows ? Math.floor(at / (pageRows * width)) * pageRows * width : at;
  const limit = MAX_PHONE_ROWS * width;
  const end = pageRows ? Math.min(limit, start + pageRows * width) : limit;
  let index = at;
  while (index < end && held.has(index)) index++;
  if (index === end) {
    index = start;
    while (held.has(index)) index++;
  }
  if (index >= limit) {
    index = Math.min(start, limit) - 1;
    while (held.has(index)) index--;
    if (index < 0) return null;
  }
  return { row: Math.floor(index / width), col: index % width };
}

/**
 * What letting `id` go on `cell` would do. `middle`: the finger is on the
 * cell's middle. An app carried out of a folder has no cell to swap, so on the
 * edge of a held cell it takes the nearest free one and nobody else moves; null
 * when there is none, and it stays where it is.
 */
export function phoneDropAt(layout: IconLayout, id: string, cell: IconSlot, middle: boolean, cols: number, pageRows?: number): PhoneDrop | null {
  const there = Object.keys(layout).find((key) => key !== id && layout[key].row === cell.row && layout[key].col === cell.col);
  if (there && middle && !isPhoneFolderId(id)) return { cell, onto: there };
  if (there && !has(layout, id)) {
    const free = freePhoneCell(layout, cell, cols, pageRows);
    return free && { cell: free };
  }
  return { cell };
}

/** `app` picked up from its cell or out of its folder; a folder left with one app gives that app its cell. */
function lift(home: PhoneHome, app: string): PhoneHome {
  const layout = { ...home.layout };
  const id = phoneFolderOf(home.folders, app);
  // An app standing alone for its folder stands in the folder's cell.
  const cell = id && has(layout, id) ? layout[id] : has(layout, app) ? layout[app] : undefined;
  delete layout[app];
  if (!id) return { layout, folders: home.folders };
  const folders = { ...home.folders };
  const apps = folders[id].apps.filter((other) => other !== app);
  delete layout[id];
  if (apps.length > 1) folders[id] = { ...folders[id], apps };
  else delete folders[id];
  if (cell) layout[apps.length > 1 ? id : apps[0]] = cell;
  return { layout, folders };
}

/**
 * `app` put into the folder `onto`, or into a new folder with the app `onto`,
 * in the cell `onto` stands in. The same object comes back when nothing changes:
 * a folder, an unknown icon, or the folder the app is in already.
 */
export function joinPhoneFolder(home: PhoneHome, app: string, onto: string): PhoneHome {
  const target = isPhoneFolderId(onto) ? onto : phoneFolderOf(home.folders, onto);
  if (isPhoneFolderId(app) || app === onto || !has(home.layout, onto)) return home;
  if (target && (!has(home.folders, target) || home.folders[target].apps.includes(app))) return home;
  const cell = home.layout[onto];
  const { layout, folders } = lift(home, app);
  const last = Object.keys(home.folders).reduce((max, id) => Math.max(max, Number(id.slice(id.indexOf(":") + 1))), 0);
  const id = target ?? `phone-folder:${last + 1}`;
  delete layout[onto];
  layout[id] = cell;
  return { layout, folders: { ...folders, [id]: target ? { ...folders[target], apps: [...folders[target].apps, app] } : { apps: [onto, app] } } };
}

/** `app` out of its folder and onto the page, in the free cell nearest `near`. The same object comes back when there is none. */
export function leavePhoneFolder(home: PhoneHome, app: string, near: IconSlot, cols: number, pageRows?: number): PhoneHome {
  if (!phoneFolderOf(home.folders, app)) return home;
  const { layout, folders } = lift(home, app);
  const cell = freePhoneCell(layout, near, cols, pageRows);
  if (!cell) return home;
  layout[app] = cell;
  return { layout, folders };
}

/** `id` let go: what `phoneDropAt` said, done. The same object comes back when nothing moves. */
export function dropOnPhoneHome(home: PhoneHome, id: string, drop: PhoneDrop, cols: number, pageRows?: number): PhoneHome {
  if (drop.onto !== undefined) return joinPhoneFolder(home, id, drop.onto);
  if (!has(home.layout, id)) return leavePhoneFolder(home, id, drop.cell, cols, pageRows);
  const layout = dropPhoneIcon(home.layout, id, drop.cell);
  return layout === home.layout ? home : { ...home, layout };
}

/** The cells of `home` as they are stored: an app standing alone for its folder is the folder's cell. */
export function phoneCellsOf(home: PhoneHome): IconLayout {
  return Object.fromEntries(Object.entries(home.layout).map(([id, cell]) => [phoneFolderOf(home.folders, id) ?? id, cell]));
}

/** Stored cells less those `folders` leaves without an owner: its apps' own, and a gone folder's. */
export function dropFolderedCells(cells: IconLayout, folders: PhoneFolders): IconLayout {
  return Object.fromEntries(Object.entries(cells).filter(([id]) => (isPhoneFolderId(id) ? has(folders, id) : !phoneFolderOf(folders, id))));
}

/** The stored value with every app `gone` says is gone out of its folder. The same object when none is. */
export function pruneFolders(stored: PhoneIconCells, gone: (app: string) => boolean): PhoneIconCells {
  let home: PhoneHome = { layout: stored.cells, folders: stored.folders ?? {} };
  const leaving = Object.values(home.folders).flatMap((folder) => folder.apps.filter(gone));
  if (!leaving.length) return stored;
  for (const app of leaving) home = lift(home, app);
  const kept: PhoneIconCells = { ...stored, cells: home.layout, folders: home.folders };
  if (!Object.keys(home.folders).length) delete kept.folders;
  return kept;
}

/** Folder `id` under another name; an empty one is the default again. The same object when nothing changes. */
export function renameFolder(stored: PhoneIconCells, id: string, name: string): PhoneIconCells {
  const folder = stored.folders && has(stored.folders, id) ? stored.folders[id] : undefined;
  const next = name.trim().slice(0, MAX_PHONE_FOLDER_NAME_CHARS).trim() || undefined;
  if (!folder || next === folder.name) return stored;
  return { ...stored, folders: { ...stored.folders, [id]: { ...(next ? { name: next } : {}), apps: folder.apps } } };
}
