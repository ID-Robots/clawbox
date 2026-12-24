"use client";

import type { KeyboardEvent, RefObject } from "react";
import { useT } from "@/lib/i18n";
import { Button, Icon, Menu, SearchBox } from "@/components/kit";
import { formatDate, placesFor, topName, type FileEntry, type ViewMode } from "./model";
import type { Doing } from "./doings";
import type { Drops } from "./use-drops";
import type { Folder } from "./use-folder";
import { useSizes } from "./size";

/** The places one press away: a column beside the files, or, in a small window, a page over them. */
export function Places({ folder, drops, over, away, onOpen, onClose }: { folder: Folder; drops: Drops; over: boolean; /** A file is open over it. */ away: boolean; onOpen: (path: string) => void; onClose: () => void }) {
  const { t } = useT();
  return (
    // In flow it carries no z-index at all: positioned above the window's own
    // resize handles it made the left edge of a Files window undraggable.
    <aside className={`k-side fl-places${over ? " absolute inset-0 z-[6]" : ""}`} data-over={over ? "" : undefined} inert={away || undefined}>
      <div className="k-side-top fl-places-top">
        <strong className={over ? "k-title" : "k-app-name"}>{t("files.favorites")}</strong>
        {over && <Button kind="quiet" only icon="close" aria-label={t("files.close")} title={t("files.close")} onClick={onClose} autoFocus />}
      </div>
      <nav className="k-nav" aria-label={t("files.favorites")}>
        <div className="k-nav-items">
          {placesFor(folder.memberView).map((place) => (
            <button
              key={place.path} type="button" className="k-nav-item" onClick={() => onOpen(place.path)}
              aria-current={folder.path === place.path ? "page" : undefined}
              {...drops.into(place.path)} data-drop-target={drops.dropTarget === place.path || undefined}
            >
              <Icon name={place.icon} /><span>{place.labelKey ? t(place.labelKey) : place.label}</span>
            </button>
          ))}
        </div>
      </nav>
    </aside>
  );
}

/** Where the window is, the way up from there, and what to look for. */
export function Head({ folder, drops, narrow, onOpen, onUp, onPlaces, onRefresh, searchRef }: {
  folder: Folder; drops: Drops; narrow: boolean; onOpen: (path: string) => void; onUp: () => void; onPlaces: () => void; onRefresh: () => void; searchRef: RefObject<HTMLInputElement | null>;
}) {
  const { t } = useT();
  const { path, search } = folder;
  // Home, then each folder down to the one on screen, each crumb carrying the
  // browse-relative path it opens.
  const segs = path.split("/").filter(Boolean);
  const crumbs = [{ label: topName(t, folder.memberView), path: "" }, ...segs.map((seg, i) => ({ label: seg, path: segs.slice(0, i + 1).join("/") }))];
  // Which crumbs are drawn: all of them, or — in a window too narrow for the
  // trail — the folder itself with its ancestors folded behind one "…".
  const shown = narrow && crumbs.length > 2 ? [crumbs.length - 2, crumbs.length - 1] : crumbs.map((_, i) => i);
  // What was typed in a wide window still filters a narrow one, so its field stays in sight.
  const looking = search.open || !!search.query;
  const box = (
    <SearchBox
      value={search.query} onChange={search.type} label={t("files.searchPlaceholder")} clear={t("files.clearSearch")} busy={search.searching ? t("files.searching") : null} inputRef={searchRef} autoFocus={narrow}
      onKeyDown={(e: KeyboardEvent) => {
        if (e.key === "Enter") { e.preventDefault(); if (search.query.trim()) void search.run(search.query); }
        else if (e.key === "Escape") { e.preventDefault(); search.close(); }
      }}
    />
  );
  return (
    <>
      <div className="fl-head">
        {narrow && <Button kind="quiet" only icon="menu" title={t("files.favorites")} aria-label={t("files.favorites")} onClick={onPlaces} testId="files-sidebar-toggle" />}
        <Button kind="quiet" only icon="arrow_upward" title={t("files.goUp")} aria-label={t("files.goUp")} onClick={onUp} disabled={!path} />
        {/* A trail that does not fit is clipped from the RIGHT, so the crumb that
            goes first is the folder the owner is IN. The ancestors give way
            instead: they shrink, and in a narrow window they fold into one "…"
            that still walks up a level. Every crumb is a drop target, so an
            item goes UP by being dragged onto the folder it should be in. */}
        <nav className="fl-crumbs min-w-0" data-testid="files-breadcrumbs" aria-label={t("files.whereYouAre")}>
          {shown.map((at, pos) => {
            const { label, path: to } = crumbs[at];
            const last = at === crumbs.length - 1;
            return (
              <span key={to} className={last ? "shrink-0" : "min-w-0 shrink"}>
                {pos > 0 && <Icon name="chevron_right" />}
                <button type="button" onClick={() => onOpen(to)} title={label} aria-current={last ? "location" : undefined} {...drops.into(to)} data-drop-target={drops.dropTarget === to || undefined}>
                  {pos === 0 && at > 0 ? "…" : label}
                </button>
              </span>
            );
          })}
        </nav>
        <Button kind="quiet" only icon="refresh" title={t("files.refresh")} aria-label={t("files.refresh")} onClick={onRefresh} />
        {narrow
          ? <Button kind="quiet" only icon="search" title={t("files.search")} aria-label={t("files.search")} aria-pressed={looking} onClick={() => (looking ? search.close() : search.setOpen(true))} />
          : <div className="fl-search">{box}</div>}
      </div>
      {narrow && looking && <div className="fl-search-row">{box}</div>}
    </>
  );
}

/** While something is looked for: where, how much of it there is, and one press to look further. */
export function Found({ folder }: { folder: Folder }) {
  const { t } = useT();
  const { search } = folder;
  if (!search.query.trim()) return null;
  return (
    <div className="fl-found" role="status">
      <span>
        {search.recursive ? t("files.searchResultsFor", { query: search.query.trim() }) : t("files.onlyHere")}
        {search.recursive && !search.searching && ` · ${folder.shown.length}`}
        {search.recursive && !search.searching && search.stoppedBy === "matches" && ` · ${t("files.searchTruncated", { count: folder.shown.length })}`}
        {/* Not "first N shown": every match found IS shown — the walk
            ran out of budget, so part of the tree was never searched. */}
        {search.recursive && !search.searching && search.stoppedBy === "scanned" && <span data-testid="files-search-stopped"> · {t("files.searchStoppedEarly")}</span>}
      </span>
      {!search.recursive && <Button small icon="travel_explore" onClick={() => void search.run(search.query)}>{t("files.searchEverywhere")}</Button>}
    </div>
  );
}

/** What can be done here, in words: put files in, make a folder, and how the folder is shown. */
export function Tools({ folder, view, onView, narrow, onUpload, onNewFolder, onToggleAll }: { folder: Folder; view: ViewMode; onView: (view: ViewMode) => void; narrow: boolean; onUpload: () => void; onNewFolder: () => void; onToggleAll: () => void }) {
  const { t } = useT();
  const { allChosen, showHidden } = folder;
  const all = allChosen ? t("files.clearSelection") : t("files.selectAll");
  const hidden = showHidden ? t("files.hideHiddenFiles") : t("files.showHiddenFiles");
  const views: { id: ViewMode; icon: string; label: string }[] = [
    { id: "grid", icon: "grid_view", label: t("files.switchToGrid") },
    { id: "list", icon: "view_list", label: t("files.switchToList") },
  ];
  return (
    <div className="fl-tools">
      <Button kind="main" small icon="upload" onClick={onUpload} testId="files-upload">{t("files.upload")}</Button>
      <Button small icon="create_new_folder" only={narrow} title={t("files.newFolder")} aria-label={narrow ? t("files.newFolder") : undefined} onClick={onNewFolder}>{narrow ? null : t("files.newFolder")}</Button>
      <span className="fl-gap" />
      <Button kind="quiet" small only icon={allChosen ? "deselect" : "select_all"} title={all} aria-label={all} aria-pressed={allChosen} disabled={folder.loading || !!folder.failed || folder.shown.length === 0} onClick={onToggleAll} testId="files-select-all" />
      <Button kind="quiet" small only icon={showHidden ? "visibility" : "visibility_off"} title={hidden} aria-label={hidden} aria-pressed={showHidden} onClick={folder.toggleShowHidden} />
      <div className="k-seg fl-view" role="group" aria-label={t("files.howShown")}>
        {views.map((one) => <button key={one.id} type="button" title={one.label} aria-label={one.label} aria-pressed={view === one.id} onClick={() => onView(one.id)}><Icon name={one.icon} /></button>)}
      </div>
    </div>
  );
}

/**
 * What a multi-selection can do. One clicked item is a selection too, but not
 * this: what can be done with it is said by its own words (`ChosenOne`).
 */
export function SelectionBar({ count, total, words, doings, onAll, onClear }: { count: number; total: number; /** There is room for the words beside the icons. */ words: boolean; doings: readonly Doing[]; onAll?: () => void; onClear: () => void }) {
  const { t } = useT();
  return (
    <div className="fl-tools fl-chosen" data-testid="files-selection-bar" role="toolbar" aria-label={t("files.selectedCount", { count })}>
      <Button kind="quiet" small only icon="close" title={t("files.clearSelection")} aria-label={t("files.clearSelection")} onClick={onClear} testId="files-selection-clear" />
      <strong data-testid="files-selection-count">{t("files.selectedOf", { count, total })}</strong>
      <span className="fl-gap" />
      {onAll && <Button kind="quiet" small only icon="select_all" title={t("files.selectAll")} aria-label={t("files.selectAll")} onClick={onAll} testId="files-select-all" />}
      {doings.map((one) => <Button key={one.id} small kind="quiet" only={!words} tone={one.tone} icon={one.icon} title={one.full ?? one.label} aria-label={one.full ?? one.label} onClick={one.run} testId={`files-selection-${one.id}`}>{words ? one.short ?? one.label : null}</Button>)}
    </div>
  );
}

/** One file chosen in a window without room for the panel: what it is, open it, and the rest behind the dots. */
export function ChosenOne({ entry, doings, onClear }: { entry: FileEntry; doings: readonly Doing[]; onClear: () => void }) {
  const { t, locale } = useT();
  const formatSize = useSizes();
  const [open, ...rest] = doings;
  return (
    <div className="fl-tools fl-chosen fl-one-chosen" data-testid="files-detail" role="toolbar" aria-label={t("files.actionsFor", { name: entry.name })}>
      <Button kind="quiet" small only icon="close" title={t("files.clearSelection")} aria-label={t("files.clearSelection")} onClick={onClear} />
      <span className="fl-chosen-name"><strong>{entry.name}</strong><span>{[entry.type === "file" ? formatSize(entry.size) : null, formatDate(entry.modified, locale)].filter(Boolean).join(" · ")}</span></span>
      <Button small icon={open.icon} onClick={open.run}>{open.label}</Button>
      <Menu label={t("files.actionsFor", { name: entry.name })} testId="files-detail-more" items={rest.map((one) => ({ id: one.id, label: one.label, icon: one.icon, tone: one.tone, onPick: one.run }))} />
    </div>
  );
}
