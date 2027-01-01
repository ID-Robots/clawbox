"use client";

import type { DragEvent, HTMLAttributes, MouseEvent, TouchEvent } from "react";
import { useT } from "@/lib/i18n";
import { Icon } from "@/components/kit";
import { entryId, formatDate, kindOf, parentDirOf, typeLabel, type Column, type FileEntry, type Sort, type ViewMode } from "./model";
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

interface ListProps {
  /** The window, not the screen. */
  narrow: boolean;
  sort: Sort;
  onSort: (by: Column) => void;
}

function ListView({ narrow, sort, onSort, ...p }: ListingProps & ListProps) {
  const { t, locale } = useT();
  const formatSize = useSizes();
  // The columns beside the name have fixed widths (files.css), so in a 300 px-wide
  // window they left the name one letter. The type and the date are the columns that
  // go: the name ends in the one, and the other is still in the tooltip.
  const header = (by: Column, label: string, end?: boolean) => {
    const active = sort.by === by;
    return (
      <span role="columnheader" className={`fl-${by}`} aria-sort={active ? (sort.down ? "descending" : "ascending") : undefined}>
        {/* What is chosen stays chosen: a press here is not one on the empty area. */}
        <button type="button" data-end={end || undefined} onClick={(e) => { e.stopPropagation(); onSort(by); }}>
          <span className="fl-one">{label}</span>
          {active && <Icon name={sort.down ? "arrow_downward" : "arrow_upward"} />}
        </button>
      </span>
    );
  };
  return (
    <div className="fl-list" data-testid="files-list" data-narrow={narrow || undefined} data-by={sort.by} onClick={p.onBackgroundClick}>
      <div className="fl-list-head" role="table" aria-label={t("files.inFolder")}>
        <div className="fl-columns" role="row">
          {header("name", t("files.name"))}
          {!narrow && header("type", t("files.type"))}
          {header("size", t("files.size"), true)}
          {!narrow && header("changed", t("files.modified"), true)}
        </div>
      </div>
      <div role="listbox" aria-multiselectable="true" aria-label={t("files.inFolder")}>
        {p.files.map((entry) => (
          <div key={entryId(entry)} {...itemProps(p, entry)} className="fl-row fl-columns" title={`${entry.path ?? entry.name}\n${formatDate(entry.modified, locale)}`}>
            <span className="fl-row-name">
              {p.checkmarks && <span className="fl-tick" aria-hidden="true"><Icon name="check" /></span>}
              <Glyph entry={entry} open={p.isDropTarget(entry)} />
              <span>
                <span className="fl-one">{entry.name}</span>
                {p.showLocation && <span className="fl-one fl-where">{parentDirOf(entry.path) || t("files.home")}</span>}
              </span>
            </span>
            {!narrow && <span className="fl-one fl-type">{typeLabel(t, entry)}</span>}
            <span className="fl-end">{entry.type === "directory" ? "" : formatSize(entry.size)}</span>
            {!narrow && <span className="fl-end fl-changed">{formatDate(entry.modified, locale)}</span>}
          </div>
        ))}
      </div>
    </div>
  );
}

export function Listing({ view, narrow, sort, onSort, ...p }: ListingProps & ListProps & { view: ViewMode }) {
  return view === "grid" ? <GridView {...p} /> : <ListView {...p} narrow={narrow} sort={sort} onSort={onSort} />;
}
