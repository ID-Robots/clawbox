"use client";

import { useContext, useEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent, type MouseEvent, type TouchEvent } from "react";
import "./files/files.css";
import { MobileBackSuspended, useMobileBack, usePhoneLayout } from "@/lib/mobile-back";
import { useT } from "@/lib/i18n";
import { overlayMounted, subscribeOverlays } from "@/lib/screenshot/session";
import { canMoveInto, clickSelection, parentOf, selectAll } from "@/lib/files-selection";
import { Button, Icon, Loading, State, Working } from "./kit";
import { annotateInClawdle, canAnnotate, entryId, landing, pressColumn, type FileEntry, type Sort } from "./files/model";
import { doingsFor } from "./files/doings";
import { useActions } from "./files/use-actions";
import { shieldDrag, useDrops } from "./files/use-drops";
import { useFolder, useSaid, useSize, useView } from "./files/use-folder";
import { ConflictQuestion, DeleteQuestion, NameQuestion } from "./files/Questions";
import { FolderPicker, UploadQuestion } from "./files/FolderPicker";
import { Detail } from "./files/Detail";
import { ItemMenu } from "./files/ItemMenu";
import { Listing } from "./files/Listing";
import { ChosenOne, Found, Head, Places, SelectionBar, Tools } from "./files/Toolbar";
import { Viewer } from "./files/Viewer";
import { useSizes } from "./files/size";

const BY_NAME: Sort = { by: "name", down: false };

/** The one question that is up, if any. */
type Asking =
  | { is: "folder" }
  | { is: "rename"; entry: FileEntry }
  | { is: "delete"; entries: FileEntry[] }
  | { is: "move"; entries: FileEntry[]; paths: string[] }
  | { is: "upload" }
  | null;

/**
 * Whether the Screenshot app can be reached from here. Subscribed, not read
 * once: the desktop mounts the overlay only after it has learnt its user is
 * the owner, which can be after a restored Files window has drawn.
 */
function useScreenshotReady(): boolean {
  return useSyncExternalStore(subscribeOverlays, overlayMounted, () => false);
}

/**
 * The files of the box. `initialPath` is the browse-relative folder the window
 * opens in — the Coding Agent's "Open in Files" hands a project's folder
 * through the window's record; a plain Files window starts at home.
 *
 * The shell: what is read and done lives in files/use-*.ts, what is drawn in
 * the files beside them; here they meet the keyboard, the menu and the questions.
 */
export default function FilesApp({ initialPath = "" }: { initialPath?: string } = {}) {
  const { t } = useT();
  const formatSize = useSizes();
  const screenshotReady = useScreenshotReady();
  const root = useRef<HTMLDivElement>(null);
  const searchBox = useRef<HTMLInputElement>(null);
  const longPress = useRef<ReturnType<typeof setTimeout> | null>(null);
  const size = useSize(root);
  const narrow = size === "narrow";
  const [said, say] = useSaid();
  const [view, setView] = useView();
  const [pressed, setSort] = useState<Sort>(BY_NAME);
  // A narrow window has no Type and no Changed to show an arrow on: by name until it is wide again.
  const sort = narrow && (pressed.by === "type" || pressed.by === "changed") ? BY_NAME : pressed;
  const folder = useFolder(initialPath, say, view === "list" ? sort : null);
  const actions = useActions(folder, say);
  const drops = useDrops(folder, actions);
  // A touch screen has no Ctrl key: "Select" in an item's menu makes a tap
  // add or remove items until the selection is empty again.
  const [selectMode, setSelectMode] = useState(false);
  const [asking, setAsking] = useState<Asking>(null);
  const [viewer, setViewer] = useState<{ relPath: string; entry: FileEntry } | null>(null);
  const [menu, setMenu] = useState<{ entry: FileEntry; x: number; y: number } | null>(null);
  /** Small window only: the places are a page over the files. */
  const [placesOpen, setPlacesOpen] = useState(false);
  const { path, shown, chosen, selection, setSelection, clearSelection, search, load, relPath } = folder;
  const placesOver = narrow && placesOpen;

  const goUp = () => { if (path) void load(parentOf(path)); };

  // On a phone, Back walks up the folder tree one level per press (and closes
  // an open file or the places first) instead of closing Files. An open file
  // claims Back inside Viewer, so unsaved edits get the discard prompt.
  const phoneLayout = usePhoneLayout();
  const depth = path.split("/").filter(Boolean).length;
  useMobileBack(phoneLayout && depth > 0, goUp, depth);
  useMobileBack(phoneLayout && placesOver, () => setPlacesOpen(false));
  // Kept mounted off screen on a phone (page.tsx, TASK-3385): a pending Delete
  // is cancelled, since on return it could act on a target that changed
  // meanwhile, and a playing preview is paused. Neither comes back by itself.
  const offScreen = useContext(MobileBackSuspended);
  useEffect(() => {
    if (!offScreen) return;
    setAsking((was) => (was?.is === "delete" ? null : was));
    root.current?.querySelectorAll<HTMLMediaElement>("audio, video").forEach((m) => m.pause());
  }, [offScreen]);

  // ── Choosing ──

  const order = shown.map(entryId);
  const multi = chosen.length > 1 || (selectMode && chosen.length > 0);
  useEffect(() => {
    if (selectMode && chosen.length === 0) setSelectMode(false);
  }, [selectMode, chosen.length]);
  const clickItem = (e: MouseEvent, entry: FileEntry) => {
    e.stopPropagation();
    setMenu(null);
    setSelection(clickSelection(selection, order, entryId(entry), { range: e.shiftKey, toggle: e.ctrlKey || e.metaKey || selectMode }));
  };
  const selectShown = () => setSelection(selectAll(order));
  const clear = () => { clearSelection(); setSelectMode(false); };

  // ── Going ──

  const leavePlaces = () => { if (placesOver) { setPlacesOpen(false); root.current?.focus({ preventScroll: true }); } };
  const openFolder = (dir: string) => {
    leavePlaces();
    if (search.open || search.active) search.close();
    void load(dir);
  };
  // Open: directories navigate (search results jump to their real location);
  // files open in the in-window viewer/editor.
  const open = (entry: FileEntry) => {
    if (entry.type === "file") { setViewer({ relPath: relPath(entry), entry }); return; }
    const next = relPath(entry);
    if (search.recursive) search.close();
    void load(next);
  };

  // ── Doing ──

  const ask = (next: Asking) => { setMenu(null); setAsking(next); };
  const askDelete = (entries: FileEntry[]) => { if (entries.length > 0) ask({ is: "delete", entries }); };
  const annotate = (entry: FileEntry) => {
    void annotateInClawdle(relPath(entry), entry.name).then((ok) => { if (!ok) say({ tone: "bad", text: t("clawdle.editFailed") }); });
  };
  const doings = (entries: FileEntry[], fromMenu: boolean) => {
    const [entry] = entries;
    return doingsFor(t, entries, {
      open: () => open(entry),
      annotate: entry.type === "file" && canAnnotate(entry.name, entry.size, screenshotReady) ? () => annotate(entry) : undefined,
      download: () => actions.download(entries),
      rename: () => ask({ is: "rename", entry }),
      // The folder picker opens on the folder they are in.
      move: () => ask({ is: "move", entries, paths: entries.map(relPath) }),
      select: fromMenu && !selectMode ? () => { setSelection({ ids: new Set([entryId(entry)]), anchor: entryId(entry) }); setSelectMode(true); } : undefined,
      delete: () => askDelete(entries),
    });
  };

  // The listing's shortcuts, while nothing else has the keys: a text field,
  // the open file, a dialog or the item menu each keep their own.
  const keys = (e: KeyboardEvent) => {
    if (viewer || asking || actions.conflict || menu) return;
    const target = e.target as HTMLElement | null;
    if (target?.closest?.("input, textarea, select, [contenteditable='true']")) return;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "a") {
      if (shown.length === 0) return;
      e.preventDefault();
      e.stopPropagation();
      selectShown();
    } else if (e.key === "Escape" && placesOver) {
      e.preventDefault();
      leavePlaces();
    } else if (e.key === "Escape" && chosen.length > 0) {
      e.preventDefault();
      clearSelection();
    } else if ((e.key === "Delete" || (e.key === "Backspace" && e.metaKey)) && chosen.length > 0) {
      e.preventDefault();
      askDelete(chosen);
    } else if (e.key === "Enter" && chosen.length === 1 && !target?.closest?.("button")) {
      e.preventDefault();
      open(chosen[0]);
    }
  };

  // A right-click inside a multi-selection is about the selection; anywhere
  // else it selects the item it landed on, the way it always did.
  const openMenu = (entry: FileEntry, x: number, y: number) => {
    const id = entryId(entry);
    if (!selection.ids.has(id)) setSelection({ ids: new Set([id]), anchor: id });
    setMenu({ entry, x, y });
  };
  const endPress = () => {
    if (longPress.current) clearTimeout(longPress.current);
    longPress.current = null;
  };
  const startPress = (e: TouchEvent, entry: FileEntry) => {
    const { clientX, clientY } = e.touches[0];
    endPress();
    longPress.current = setTimeout(() => { longPress.current = null; openMenu(entry, clientX, clientY); }, 500);
  };
  useEffect(() => () => { if (longPress.current) clearTimeout(longPress.current); }, []);
  const menuFor = menu && (multi && selection.ids.has(entryId(menu.entry)) ? chosen : [menu.entry]);

  // ── What is said at the foot ──

  const hiddenHere = folder.files.length - folder.visible.length;
  const counted = folder.failed || folder.waiting ? null : search.active
    ? search.searching ? null : t("files.results", { count: shown.length })
    : t("files.items", { count: folder.visible.length });

  return (
    // The questions are asked over the desktop but belong to this window, so it
    // keeps the drags over them to itself too.
    <div className="k-app" onDragEnter={shieldDrag} onDragOver={shieldDrag} onDragLeave={shieldDrag} onDrop={shieldDrag}>
      <div
        ref={root}
        // Focusable, so a click anywhere in the window gives it the keys —
        // Ctrl/⌘+A, Delete and Escape work on the selection.
        tabIndex={-1}
        className="k k-frame fl"
        data-testid="files-app"
        data-narrow={narrow || undefined}
        onClick={() => setMenu(null)}
        onKeyDown={keys}
      >
        <h1 className="k-sr">{t("app.files")}</h1>
        {(!narrow || placesOver) && <Places folder={folder} drops={drops} over={placesOver} away={!!viewer} onOpen={openFolder} onClose={leavePlaces} />}

        <div className="fl-main" inert={placesOver || !!viewer || undefined}>
          <Head folder={folder} drops={drops} narrow={narrow} searchRef={searchBox} onOpen={openFolder} onUp={goUp} onPlaces={() => setPlacesOpen(true)} onRefresh={() => { say(null); folder.refreshView(); }} />
          {size !== "roomy" && multi
            ? <SelectionBar count={chosen.length} total={shown.length} words={!narrow} doings={doings(chosen, false)} onAll={folder.allChosen ? undefined : selectShown} onClear={clear} />
            : <Tools folder={folder} view={view} onView={setView} narrow={narrow} onUpload={() => ask({ is: "upload" })} onNewFolder={() => ask({ is: "folder" })} onToggleAll={() => (folder.allChosen ? clearSelection() : selectShown())} />}

          <Found folder={folder} />

          <div className="fl-area" {...drops.zone} data-over={drops.over || undefined} aria-busy={folder.loading || undefined}>
            {drops.over && <div className="fl-drop"><Icon name="upload_file" /><strong>{t("files.dropToUpload")}</strong><span>{t("files.uploadTo")} {actions.folderLabel(path)}</span></div>}
            {folder.waiting || (search.searching && shown.length === 0) ? (
              <div className="fl-pad"><Loading label={search.searching ? t("files.searching") : t("files.loading")} rows={5} /></div>
            ) : folder.failed ? (
              <div className="k-center fl-pad">
                <State alert icon="error" title={t("files.cannotOpen")} action={<><Button icon="refresh" onClick={() => void load(folder.failed!.dir)}>{t("files.retry")}</Button>{folder.failed.dir !== path && <Button kind="quiet" onClick={() => void load(path)}>{t("files.backTo", { folder: actions.folderLabel(path) })}</Button>}</>}>
                  {folder.failed.why}
                </State>
              </div>
            ) : shown.length > 0 ? (
              <Listing
                view={view} narrow={narrow} sort={sort} onSort={(by) => { setMenu(null); setSort(pressColumn(sort, by)); }} files={shown} showLocation={search.recursive} selectedIds={selection.ids} checkmarks={multi}
                onItemClick={clickItem} onBackgroundClick={clearSelection} onOpen={open}
                onContextMenu={(e, entry) => { e.preventDefault(); e.stopPropagation(); openMenu(entry, e.clientX, e.clientY); }}
                onLongPressStart={startPress} onLongPressEnd={endPress} onItemDragStart={drops.item.onDragStart} onItemDragEnd={drops.item.onDragEnd}
                folderDropProps={(entry) => drops.into(relPath(entry))} isDropTarget={(entry) => drops.dropTarget === relPath(entry)}
              />
            ) : search.active ? (
              <div className="k-center fl-pad"><State icon="search_off" title={t("files.searchNoResults", { query: search.query.trim() })} action={<Button onClick={search.close}>{t("files.clearSearch")}</Button>} /></div>
            ) : hiddenHere > 0 ? (
              <div className="k-center fl-pad"><State icon="visibility_off" title={t("files.hiddenAllItems")} action={<Button icon="visibility" onClick={folder.toggleShowHidden}>{t("files.showHiddenFiles")}</Button>} /></div>
            ) : (
              <div className="k-center fl-pad"><State icon="folder_open" title={t("files.emptyFolder")}>{t("files.dropOrUpload")}</State></div>
            )}
          </div>

          {/* Under the listing: one clicked file is no reason to take Upload away. */}
          {size !== "roomy" && !multi && chosen.length > 0 && <ChosenOne entry={chosen[0]} doings={doings(chosen, false)} onClear={clear} />}

          <footer className="fl-foot" data-tone={said?.tone}>
            {said?.at && <Working percent={(said.at.done / said.at.total) * 100} label={said.text} />}
            {said && <Icon name={said.tone === "bad" ? "error" : said.tone === "good" ? "check_circle" : ""} spin={said.tone === "busy"} />}
            <span data-testid="files-status" role={said?.tone === "bad" ? "alert" : "status"}>
              {said ? said.text : counted}
              {/* The count of hidden entries belongs to the COUNT, not to
                  "Folder created · 22 hidden". */}
              {!said && counted && !search.active && hiddenHere > 0 && ` · ${t("files.hiddenCount", { count: hiddenHere })}`}
              {!said && chosen.length > 0 && <span data-testid="files-status-selected"> · {t("files.selectedCount", { count: chosen.length })}</span>}
            </span>
            {said?.tone === "bad" && <Button kind="quiet" small only icon="close" aria-label={t("files.dismiss")} title={t("files.dismiss")} onClick={() => say(null)} />}
            {!said && size !== "roomy" && chosen.length === 0 && folder.free !== null && !folder.memberView && <span className="fl-free">{t("files.freeSpace", { size: formatSize(folder.free) })}</span>}
          </footer>
        </div>

        {size === "roomy" && <Detail folder={folder} multi={multi} away={!!viewer} doings={chosen.length > 0 ? doings(chosen, false) : []} onClear={clear} />}

        {menu && menuFor && (
          <ItemMenu entry={menu.entry} count={menuFor.length} x={menu.x} y={menu.y} doings={doings(menuFor, !multi)} onClose={(refocus) => { setMenu(null); if (refocus) root.current?.focus({ preventScroll: true }); }} />
        )}

        {viewer && <Viewer key={viewer.relPath} relPath={viewer.relPath} entry={viewer.entry} narrow={narrow} screenshotReady={screenshotReady} onClose={() => { setViewer(null); root.current?.focus({ preventScroll: true }); }} onSaved={folder.refreshView} />}
      </div>

      {asking?.is === "folder" && <NameQuestion onCancel={() => setAsking(null)} onName={(name) => { setAsking(null); void actions.createFolder(name); }} />}
      {asking?.is === "rename" && <NameQuestion entry={asking.entry} onCancel={() => setAsking(null)} onName={(name) => { setAsking(null); void actions.rename(asking.entry, name); }} />}
      {asking?.is === "delete" && <DeleteQuestion entries={asking.entries} onCancel={() => setAsking(null)} onDelete={() => { setAsking(null); void actions.remove(asking.entries); }} />}
      {asking?.is === "move" && (
        <FolderPicker
          testId="files-move-dialog"
          title={asking.entries.length === 1 ? t("files.moveTitleOne", { name: asking.entries[0].name }) : t("files.moveTitleMany", { count: asking.entries.length })}
          confirmLabel={t("files.moveHere")}
          // Opens where the items are, so the owner starts one step from anywhere.
          initialDir={parentOf(asking.paths[0])}
          showHidden={folder.showHidden}
          movingPaths={asking.paths}
          canConfirm={(dir) => canMoveInto(asking.paths, dir)}
          onCancel={() => setAsking(null)}
          onConfirm={(dir) => { setAsking(null); void actions.move(asking.paths, dir); }}
        />
      )}
      {asking?.is === "upload" && <UploadQuestion initialDir={landing(path, folder.memberView)} showHidden={folder.showHidden} onCancel={() => setAsking(null)} onUpload={(files, dir) => { setAsking(null); void actions.upload(files, dir); }} />}
      {actions.conflict && <ConflictQuestion conflict={actions.conflict} folderName={actions.folderLabel(actions.conflict.dest)} onAnswer={actions.answerConflict} />}
    </div>
  );
}
