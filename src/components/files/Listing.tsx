"use client";

import type { DragEvent, HTMLAttributes, MouseEvent, TouchEvent } from "react";
import { useT } from "@/lib/i18n";
import { Icon } from "@/components/kit";
import { entryId, formatDate, kindOf, parentDirOf, type FileEntry, type ViewMode } from "./model";
import { useSizes } from "./size";

/** The name without its ending: a long one breaks before ".mp4", not inside it. */
const beforeEnding = (name: string) => name.slice(0, name.lastIndexOf(".") > 0 ? name.lastIndexOf(".") : name.length);

/** What both views take: the listing, the selection, and every gesture on an item. */
export interface ListingProps {
  files: FileEntry[];
  showLocation?: boolean;
  selectedIds: ReadonlySet<string>;
  /** Draw a tick on each selected item — while more than one is, or in select mode. */
  checkmarks: boolean;
  onItemClick: (e: MouseEvent, entry: FileEntry) => void;
  onBackgroundClick: () => void;
  onOpen: (entry: FileEntry) => void;
  onContextMenu: (e: MouseEvent, entry: FileEntry) => void;
  onLongPressStart: (e: TouchEvent, entry: FileEntry) => void;
  onLongPressEnd: () => void;
  onItemDragStart: (e: DragEvent, entry: FileEntry) => void;
  onItemDragEnd: () => void;
  /** The drop handlers that make a FOLDER item a place to move into. */
  folderDropProps: (entry: FileEntry) => Pick<HTMLAttributes<HTMLElement>, "onDragOver" | "onDragLeave" | "onDrop">;
  isDropTarget: (entry: FileEntry) => boolean;
}

/** The props every item carries, whichever view draws it. */
function itemProps(p: ListingProps, entry: FileEntry) {
  const id = entryId(entry);
  const selected = p.selectedIds.has(id);
  return {
    role: "option" as const,
    "aria-selected": selected,
    "data-testid": "files-entry",
    "data-name": entry.name,
    "data-selected": selected || undefined,
    "data-drop-target": p.isDropTarget(entry) || undefined,
    draggable: true,
    onClick: (e: MouseEvent) => p.onItemClick(e, entry),
    onDoubleClick: () => p.onOpen(entry),
    onContextMenu: (e: MouseEvent) => p.onContextMenu(e, entry),
    onTouchStart: (e: TouchEvent) => p.onLongPressStart(e, entry),
    onTouchEnd: p.onLongPressEnd,
    onTouchMove: p.onLongPressEnd,
    onDragStart: (e: DragEvent) => p.onItemDragStart(e, entry),
    onDragEnd: p.onItemDragEnd,
    ...(entry.type === "directory" ? p.folderDropProps(entry) : {}),
  };
}

/** The drawing of a file: what kind it is by its shape, a folder by its colour. */
export function Glyph({ entry, open }: { entry: Pick<FileEntry, "name" | "type">; open?: boolean }) {
  const { icon, kind } = kindOf(entry);
  return <span className="fl-glyph" data-kind={kind}><Icon name={open ? "folder_open" : icon} /></span>;
}

function GridView(p: ListingProps) {
  const { t } = useT();
  return (
    <div className="fl-grid" data-testid="files-grid" role="listbox" aria-multiselectable="true" aria-label={t("files.inFolder")} onClick={p.onBackgroundClick}>
      {p.files.map((entry) => (
        <div key={entryId(entry)} {...itemProps(p, entry)} className="fl-tile" title={p.showLocation && entry.path ? entry.path : entry.name}>
          {p.checkmarks && <span className="fl-tick" aria-hidden="true"><Icon name="check" /></span>}
          <Glyph entry={entry} open={p.isDropTarget(entry)} />
          <span className="fl-name">{beforeEnding(entry.name)}<wbr />{entry.name.slice(beforeEnding(entry.name).length)}</span>
          {p.showLocation && <span className="fl-where">{parentDirOf(entry.path) || t("files.home")}</span>}
        </div>
      ))}
    </div>
  );
}

function ListView({ narrow, ...p }: ListingProps & { /** The window, not the screen. */ narrow?: boolean }) {
  const { t, locale } = useT();
  const formatSize = useSizes();
  // 80 px of size and 160 px of date are fixed, so in a 300 px-wide window
  // they left the name one letter. The date is the column that goes: it is the
  // widest and the least of the three, and it is still in the tooltip.
  const columns = { gridTemplateColumns: narrow ? "1fr 80px" : "1fr 80px 160px" };
  return (
    <div className="fl-list" data-testid="files-list" data-narrow={narrow || undefined} onClick={p.onBackgroundClick}>
      <div className="fl-list-head" style={columns} aria-hidden="true">
        <span>{t("files.name")}</span>
        <span className="fl-end">{t("files.size")}</span>
        {!narrow && <span className="fl-end">{t("files.modified")}</span>}
      </div>
      <div role="listbox" aria-multiselectable="true" aria-label={t("files.inFolder")}>
        {p.files.map((entry) => (
          <div key={entryId(entry)} {...itemProps(p, entry)} className="fl-row" style={columns} title={`${entry.path ?? entry.name}\n${formatDate(entry.modified, locale)}`}>
            <span className="fl-row-name">
              {p.checkmarks && <span className="fl-tick" aria-hidden="true"><Icon name="check" /></span>}
              <Glyph entry={entry} open={p.isDropTarget(entry)} />
              <span>
                <span className="fl-one">{entry.name}</span>
                {p.showLocation && <span className="fl-one fl-where">{parentDirOf(entry.path) || t("files.home")}</span>}
              </span>
            </span>
            <span className="fl-end">{entry.type === "directory" ? "" : formatSize(entry.size)}</span>
            {!narrow && <span className="fl-end">{formatDate(entry.modified, locale)}</span>}
          </div>
        ))}
      </div>
    </div>
  );
}

export function Listing({ view, narrow, ...p }: ListingProps & { view: ViewMode; narrow: boolean }) {
  return view === "grid" ? <GridView {...p} /> : <ListView {...p} narrow={narrow} />;
}
