"use client";

import { memo, useState, useEffect, useRef, ReactNode, useCallback } from "react";
import { useT } from "@/lib/i18n";
import { useTr } from "@/lib/i18n-floor";
import { DESKTOP_LAYERS } from "@/lib/window-snap";
import { mainInsets, mainScreen } from "@/lib/desktop-screens";
import { useDeskScreens } from "@/lib/use-desk-screens";
import { useKioskBarInset } from "@/lib/kiosk-bar-inset";
import { useTrialBannerInset } from "@/lib/trial-banner";
import { openInKiosk } from "@/lib/kiosk-tabs-client";
import { dispatchOpenApp } from "@/lib/ui-events";
import DeskGlyph, { useDeskMenu } from "@/components/DeskGlyph";

// The Files and Documents groups ask the box, so they wait for the typing to
// pause, and a query that has changed since drops the request it made.
const SEARCH_DEBOUNCE_MS = 300;
// Rows per remote group: the launcher jumps to a thing, it is not a results page.
const SEARCH_GROUP_ROWS = 5;

/** A file-name hit from the Files route; `path` is relative to the Files root. */
interface FileHit {
  name: string;
  type: "file" | "directory";
  path: string;
}

/** A content hit from the Memory Shard index: `path` is a display name, or a vault page's path. */
interface DocumentHit {
  path: string;
  title?: string;
  snippet: string;
  source?: string;
}

/** `undefined`: not answered yet for `query`; `null`: the box gave no usable answer. */
interface SearchResults {
  query: string;
  files?: FileHit[] | null;
  /** Files stopped at its scan cap: no row there does not mean no such file. */
  filesCut?: boolean;
  documents?: DocumentHit[] | null;
}

const NO_RESULTS: SearchResults = { query: "" };

const parentFolder = (p: string) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");

function isFileHit(v: unknown): v is FileHit {
  const f = v as Partial<FileHit> | null;
  return typeof f?.name === "string" && typeof f.path === "string" && (f.type === "file" || f.type === "directory");
}

// Any answer but a good one — a 409 from a box whose memory index is
// OpenClaw's or whose Memory Shard is off, a 503, bad JSON, no network — leaves
// that group out. The launcher has nothing to say about a search the box
// cannot run.
async function searchFiles(query: string, signal: AbortSignal): Promise<Pick<SearchResults, "files" | "filesCut">> {
  try {
    const res = await fetch(`/setup-api/files?dir=&search=${encodeURIComponent(query)}`, { signal });
    if (!res.ok) return { files: null, filesCut: false };
    const data = (await res.json()) as { files?: unknown; stoppedBy?: unknown } | null;
    if (!Array.isArray(data?.files)) return { files: null, filesCut: false };
    const files = data.files
      .filter(isFileHit)
      .slice(0, SEARCH_GROUP_ROWS)
      .map(({ name, type, path }) => ({ name, type, path }));
    return { files, filesCut: data.stoppedBy === "scanned" };
  } catch {
    return { files: null, filesCut: false };
  }
}

async function searchDocuments(query: string, signal: AbortSignal): Promise<DocumentHit[] | null> {
  try {
    const res = await fetch(`/setup-api/clawkeep/memory/search?q=${encodeURIComponent(query)}&limit=${SEARCH_GROUP_ROWS}`, { signal });
    if (!res.ok) return null;
    const data = (await res.json()) as { results?: unknown } | null;
    if (!Array.isArray(data?.results)) return null;
    // One row per document: two passages of one file are one place to go.
    const seen = new Set<string>();
    const hits: DocumentHit[] = [];
    for (const raw of data.results) {
      const r = raw as Partial<DocumentHit> | null;
      if (typeof r?.path !== "string" || !r.path) continue;
      const source = typeof r.source === "string" ? r.source : undefined;
      const key = `${source ?? ""}\n${r.path}`;
      if (seen.has(key)) continue;
      seen.add(key);
      hits.push({
        path: r.path,
        title: typeof r.title === "string" && r.title ? r.title : undefined,
        snippet: typeof r.snippet === "string" ? r.snippet : "",
        source,
      });
    }
    return hits;
  } catch {
    return null;
  }
}

/**
 * The Files folder a document sits in, or null. The index names a document by
 * its indexed folder's name and the path inside it — a name, not a place: a
 * different folder in Files can carry it. So the name is bound to the ONE
 * indexed folder Memory Shard lists under it (none, or two of the same name,
 * is null); `resolve` fences that path but does not promise it exists, so the
 * folder is listed before it is used.
 */
async function documentFolder(display: string): Promise<string | null> {
  const slash = display.indexOf("/");
  if (slash <= 0) return null;
  const label = display.slice(0, slash);
  try {
    const sources = await fetch("/setup-api/clawkeep/memory/sources");
    const indexed = (await sources.json().catch(() => null)) as { paths?: unknown } | null;
    if (!sources.ok || !Array.isArray(indexed?.paths)) return null;
    const roots = [...new Set(indexed.paths
      .filter((p): p is string => typeof p === "string")
      .map((p) => p.replace(/\/+$/, ""))
      .filter((p) => p.slice(p.lastIndexOf("/") + 1) === label))];
    if (roots.length !== 1) return null;
    const inner = parentFolder(display.slice(slash + 1));
    const folder = inner ? `${roots[0]}/${inner}` : roots[0];
    const res = await fetch("/setup-api/files?dir=", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "resolve", filePath: folder }),
    });
    const data = (await res.json().catch(() => null)) as { relPath?: unknown } | null;
    if (!res.ok || typeof data?.relPath !== "string") return null;
    const listed = await fetch(`/setup-api/files?dir=${encodeURIComponent(data.relPath)}`);
    return listed.ok ? data.relPath : null;
  } catch {
    return null;
  }
}

const GROUP_HEADING = "px-1 pb-1 text-[11px] font-medium uppercase tracking-wider text-white/40";
const RESULT_ROW = "w-full flex items-center gap-3 px-2 py-1.5 rounded-lg text-left hover:bg-white/10 active:bg-white/15 transition-colors cursor-pointer";

interface LauncherApp {
  id: string;
  name: string;
  color: string;
  icon: ReactNode;
  isPinned?: boolean;
}

interface ChromeLauncherProps {
  apps: LauncherApp[];
  isOpen: boolean;
  onClose: () => void;
  onAppClick: (id: string) => void;
  onPinApp?: (id: string) => void;
  onUnpinApp?: (id: string) => void;
  onAddToDesktop?: (id: string) => void;
}

// Responsive grid: more cols/rows on bigger screens
function useLauncherGrid() {
  const [grid, setGrid] = useState({ cols: 5, rows: 2 });
  useEffect(() => {
    const update = () => {
      const w = window.innerWidth;
      const h = window.innerHeight;
      const cols = 4;
      const rows = h >= 900 ? 3 : h >= 700 ? 2 : 2;
      setGrid({ cols, rows });
    };
    update();
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, []);
  return grid;
}

function ChromeLauncher({
  apps,
  isOpen,
  onClose,
  onAppClick,
  onAddToDesktop,
  onPinApp,
  onUnpinApp,
}: ChromeLauncherProps) {
  const { t } = useT();
  // The English floor: a raw `launcher.page` is worse copy than an
  // untranslated "Page 2", and on an aria-label it is what a screen reader
  // would read out. One hook for the whole desktop (src/lib/i18n-floor.ts) —
  // six components had grown a private copy of this and every one of them
  // handed placeholder substitution to `t`, which the no-provider fallback
  // does not do.
  const tr = useTr();
  // Above the shelf on the main monitor when the desktop is spread over several.
  const deskScreens = useDeskScreens();
  const onMain = deskScreens ? { main: mainScreen(), ins: mainInsets() } : null;
  // The kiosk bar and a trial box's banner, fixed over the top of the page.
  const barInset = useKioskBarInset() + useTrialBannerInset();
  const { cols: gridCols, rows: gridRows } = useLauncherGrid();
  const appsPerPage = gridCols * gridRows;
  const [searchQuery, setSearchQuery] = useState("");
  const [results, setResults] = useState<SearchResults>(NO_RESULTS);
  const [currentPage, setCurrentPage] = useState(0);
  const [animationState, setAnimationState] = useState<"closed" | "opening" | "open" | "closing">("closed");
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number; app: LauncherApp } | null>(null);
  const ctxMenuRef = useDeskMenu(ctxMenu);
  const searchRef = useRef<HTMLInputElement>(null);
  const prevOpenRef = useRef(isOpen);
  const ctxOpenedAt = useRef(0);
  const boxRef = useRef<HTMLDivElement>(null);
  // Swipe tracking
  const swipeStartX = useRef(0);
  const swipeStartY = useRef(0);
  const swiping = useRef(false);

  const filteredApps = apps.filter((app) =>
    app.name.toLowerCase().includes(searchQuery.toLowerCase())
  );

  const totalPages = Math.max(1, Math.ceil(filteredApps.length / appsPerPage));
  const pageStart = currentPage * appsPerPage;
  const pageApps = filteredApps.slice(pageStart, pageStart + appsPerPage);

  // Files and Documents: what the box answered last. A newer query keeps the
  // older rows on screen until its own answer lands, so the panel does not
  // collapse and regrow under the typing.
  const query = searchQuery.trim();
  const searching = query !== "";
  const fileHits = searching ? results.files ?? [] : [];
  const documentHits = searching ? results.documents ?? [] : [];

  // A pick starts the close: from then on nothing more is asked, so a query
  // the user has settled on an app or a file does not still go out.
  const closing = animationState === "closing";
  useEffect(() => {
    if (!isOpen || closing || !query) return;
    const controller = new AbortController();
    const { signal } = controller;
    const land = (part: Omit<SearchResults, "query">) => {
      if (signal.aborted) return;
      setResults((prev) => ({ ...(prev.query === query ? prev : { query }), ...part }));
    };
    const timer = window.setTimeout(() => {
      void searchFiles(query, signal).then(land);
      void searchDocuments(query, signal).then((documents) => land({ documents }));
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [isOpen, closing, query]);

  // Handle open/close state transitions
  useEffect(() => {
    let animationTimer: number | null = null;
    let focusTimer: number | null = null;
    if (isOpen && !prevOpenRef.current) {
      animationTimer = window.setTimeout(() => {
        setSearchQuery("");
        setResults(NO_RESULTS);
        setCtxMenu(null);
        setCurrentPage(0);
        setAnimationState("opening");
        focusTimer = window.setTimeout(() => {
          setAnimationState("open");
          // Skip auto-focus on touch/mobile so the soft keyboard doesn't pop
          // up automatically (causing a viewport gap above the keyboard).
          const isTouch = typeof window !== "undefined" && (window.matchMedia("(hover: none) and (pointer: coarse)").matches || window.innerWidth < 768);
          if (!isTouch) searchRef.current?.focus();
        }, 50);
      }, 0);
    } else if (!isOpen && prevOpenRef.current) {
      animationTimer = window.setTimeout(() => {
        setAnimationState("closed");
        setResults(NO_RESULTS);
        setCtxMenu(null);
      }, 0);
    }
    prevOpenRef.current = isOpen;
    return () => {
      if (animationTimer !== null) window.clearTimeout(animationTimer);
      if (focusTimer !== null) window.clearTimeout(focusTimer);
    };
  }, [isOpen]);

  // Close context menu on click/right-click elsewhere
  useEffect(() => {
    if (!ctxMenu) return;
    const close = () => {
      setCtxMenu(null);
    };
    const closeCtx = (e: Event) => {
      if (Date.now() - ctxOpenedAt.current < 100) return;
      e.preventDefault();
      setCtxMenu(null);
    };
    window.addEventListener("click", close);
    window.addEventListener("contextmenu", closeCtx);
    return () => {
      window.removeEventListener("click", close);
      window.removeEventListener("contextmenu", closeCtx);
    };
  }, [ctxMenu]);

  const handleClose = useCallback(() => {
    setAnimationState("closing");
    setTimeout(() => {
      onClose();
    }, 200);
  }, [onClose]);

  const handleAppClick = useCallback((id: string) => {
    handleClose();
    setTimeout(() => onAppClick(id), 200);
  }, [handleClose, onAppClick]);

  // A Files window of its own, at the hit. Files opens on a FOLDER (a file's
  // path there fails to load), so a file opens at the folder it is in.
  const openFileHit = useCallback((hit: FileHit) => {
    handleClose();
    const path = hit.type === "directory" ? hit.path : parentFolder(hit.path);
    setTimeout(() => dispatchOpenApp("files", { forceNew: true, meta: { path } }), 200);
  }, [handleClose]);

  // Best effort: the document's folder in Files when the box can name it,
  // Memory Shard otherwise. A vault page is Prime Radiant's, not a file in Files.
  const openDocumentHit = useCallback((hit: DocumentHit) => {
    handleClose();
    const closed = new Promise<void>((done) => setTimeout(done, 200));
    if (hit.source === "prime-radiant") {
      void closed.then(() => onAppClick("prime-radiant"));
      return;
    }
    void Promise.all([documentFolder(hit.path), closed]).then(([path]) => {
      if (path === null) onAppClick("memory-shard");
      else dispatchOpenApp("files", { forceNew: true, meta: { path } });
    });
  }, [handleClose, onAppClick]);

  // Paging only. Escape is deliberately NOT handled here: the window listener
  // below already answers it from anywhere, and while focus was inside the
  // panel BOTH fired for one key — two `handleClose()` calls, two 200ms timers
  // and `onClose()` twice, which closes the launcher and then whatever the
  // desktop put in its place. It also closed the whole launcher on the Escape
  // that was meant to dismiss an open tile menu, since only the listener below
  // knows about `ctxMenu`.
  const handleKeyDown = useCallback((e: React.KeyboardEvent) => {
    if (e.key === "ArrowLeft") {
      setCurrentPage(p => Math.max(0, p - 1));
    } else if (e.key === "ArrowRight") {
      setCurrentPage(p => Math.min(totalPages - 1, p + 1));
    }
  }, [totalPages]);

  // Escape belongs to the launcher, not to whatever has focus inside it. The
  // handler above rides on the panel div, so as soon as focus left it — a tile's
  // context menu, "Add to desktop", a click on the backdrop — Escape did
  // nothing and the only way out was to find the backdrop and click it.
  useEffect(() => {
    if (!isOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (ctxMenu) { setCtxMenu(null); return; }
      handleClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [isOpen, ctxMenu, handleClose]);

  // Swipe handlers
  const handleTouchStart = useCallback((e: React.TouchEvent) => {
    swipeStartX.current = e.touches[0].clientX;
    swipeStartY.current = e.touches[0].clientY;
    swiping.current = true;
  }, []);

  const handleTouchEnd = useCallback((e: React.TouchEvent) => {
    if (!swiping.current) return;
    swiping.current = false;
    const dx = e.changedTouches[0].clientX - swipeStartX.current;
    const dy = e.changedTouches[0].clientY - swipeStartY.current;
    // Only horizontal swipe (more X than Y movement, min 50px)
    if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy)) {
      if (dx < 0) {
        setCurrentPage(p => Math.min(totalPages - 1, p + 1));
      } else {
        setCurrentPage(p => Math.max(0, p - 1));
      }
    }
  }, [totalPages]);

  // Mouse wheel to change pages
  const handleWheel = useCallback((e: React.WheelEvent) => {
    if (totalPages <= 1) return;
    // A panel too tall for the screen scrolls under the wheel: the wheel does not page it too.
    const box = boxRef.current;
    if (box && box.scrollHeight > box.clientHeight) return;
    if (e.deltaY > 0) {
      setCurrentPage(p => Math.min(totalPages - 1, p + 1));
    } else if (e.deltaY < 0) {
      setCurrentPage(p => Math.max(0, p - 1));
    }
  }, [totalPages]);

  // Don't render if closed
  if (animationState === "closed" && !isOpen) return null;

  const isClosing = animationState === "closing";

  return (
    <>
      {/* Backdrop. The launcher is a modal, so it sits on the overlay layer —
          ABOVE the chat, which used to paint over nine of the twelve tiles and
          swallow the clicks meant for them (see DESKTOP_LAYERS). */}
      <div
        data-testid="app-launcher-backdrop"
        className={`fixed inset-0 transition-opacity duration-200 ${
          isClosing ? "opacity-0 pointer-events-none" : "opacity-100"
        }`}
        style={{ background: "rgba(0, 0, 0, 0.3)", zIndex: DESKTOP_LAYERS.overlay }}
        onClick={handleClose}
        onContextMenu={(e) => {
          e.preventDefault();
          handleClose();
        }}
      />

      {/* Launcher panel */}
      <div
        style={{
          maxWidth: gridCols * 100 + 32,
          bottom: 56 + (onMain?.ins.bottom ?? 0),
          zIndex: DESKTOP_LAYERS.overlay + 1,
          ...(onMain ? { left: onMain.main.x + onMain.main.width / 2, maxWidth: Math.min(gridCols * 100 + 32, onMain.main.width) } : {}),
        }}
        data-testid="app-launcher"
        className={`fixed left-1/2 -translate-x-1/2 w-full transition-all duration-200 ${
          isClosing ? "translate-y-full opacity-0 pointer-events-none" : "translate-y-0 opacity-100"
        }`}
        onKeyDown={handleKeyDown}
      >
        {/* Never taller than the room between the shelf and the kiosk bar or
            trial banner on the main screen: on a short screen the panel
            scrolls under its search bar (72px, kept clear of a tile that
            focus scrolls to) instead of pushing the bar off the top. */}
        <div
          ref={boxRef}
          data-desk-part="launcher"
          className="rounded-t-2xl overflow-y-auto overflow-x-hidden overscroll-contain scroll-pt-[72px]"
          style={{
            maxHeight: `calc(100dvh - ${56 + barInset + (onMain ? onMain.ins.bottom + onMain.ins.top : 0)}px)`,
            // No backdrop blur: at 0.95 the blurred desktop was 5% of what the
            // panel shows, and the blur cost a pass over everything beneath it
            // on every frame anything there moved — the mascot always does.
            // Without it the desktop shows through SHARP, so the fill is made
            // that much more opaque that an icon's label under the panel stays
            // below what the eye picks out (2% of it, against 5% blurred).
            background: "rgba(17, 24, 39, 0.98)",
            border: "1px solid rgba(255, 255, 255, 0.1)",
            borderBottom: "none",
          }}
        >
          {/* Search bar — it stays in view while the panel scrolls. */}
          <div className="p-4 pb-3 sticky top-0 z-10" style={{ background: "rgb(17, 24, 39)" }}>
            <div className="relative">
              <DeskGlyph><span className="material-symbols-rounded absolute left-3 top-1/2 -translate-y-1/2 text-white/40" style={{ fontSize: 20 }}>search</span></DeskGlyph>
              <input
                ref={searchRef}
                type="text"
                placeholder={t("launcher.searchPlaceholder")}
                value={searchQuery}
                onChange={(e) => {
                  setSearchQuery(e.target.value);
                  setCurrentPage(0);
                  if (!e.target.value.trim()) setResults(NO_RESULTS);
                }}
                onKeyDown={(e) => {
                  if (e.key !== "Enter" || !query) return;
                  // The first result on screen: an app, else a file, else a document.
                  // A file or document only once Files has answered THIS query: an
                  // older query's rows stay on screen but are not Enter's to open,
                  // and a document must not jump ahead of a file still on its way.
                  const filesIn = results.query === query && results.files !== undefined;
                  const app = filteredApps[0];
                  const file = filesIn ? fileHits[0] : undefined;
                  const doc = filesIn ? documentHits[0] : undefined;
                  if (app) handleAppClick(app.id);
                  else if (file) openFileHit(file);
                  else if (doc) openDocumentHit(doc);
                  // Nothing found: the store's search, as Enter always did — but
                  // only once both searches have answered this query, so an
                  // Enter typed ahead of a local row does not leave for the store,
                  // and never after Files stopped at its scan cap: a file past it
                  // may still match, so the store stays the Store app's to open.
                  else if (filesIn && !results.filesCut && results.documents !== undefined) {
                    openInKiosk(`https://clawbox.com/store?q=${encodeURIComponent(query)}`);
                  }
                }}
                className="w-full h-11 pl-10 pr-4 bg-white/5 border border-white/10 rounded-full text-white placeholder-white/40 text-sm focus:outline-none focus:border-white/20 focus:bg-white/10 transition-colors"
              />
            </div>
          </div>

          {/* App grid — paginated */}
          <div
            className="px-4 pb-2"
            role="group"
            aria-label={t("launcher.groupApps")}
            onTouchStart={handleTouchStart}
            onTouchEnd={handleTouchEnd}
            onWheel={handleWheel}
          >
            {searching && <div aria-hidden="true" className={GROUP_HEADING}>{t("launcher.groupApps")}</div>}
            {/* The grid holds its height while typing, so the search box does not
                jump, until files or documents arrive to take that room. */}
            <div className="grid gap-3" style={{ gridTemplateColumns: `repeat(${gridCols}, minmax(0, 1fr))`, minHeight: fileHits.length > 0 || documentHits.length > 0 ? 0 : gridRows * 88 }}>
              {pageApps.map((app) => (
                <button
                  key={app.id}
                  onClick={() => handleAppClick(app.id)}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    ctxOpenedAt.current = Date.now();
                    setCtxMenu({ x: e.clientX, y: e.clientY, app });
                  }}
                  className="flex flex-col items-center gap-2 p-3 rounded-xl hover:bg-white/10 active:bg-white/15 transition-colors cursor-pointer group"
                >
                  {/* App icon */}
                  <div
                    data-desk-part="tile"
                    className="w-12 h-12 rounded-full flex items-center justify-center shadow-lg group-hover:scale-105 transition-transform"
                    style={{ backgroundColor: app.color }}
                  >
                    {app.icon}
                  </div>
                  {/* App name */}
                  <span className="text-xs text-white/80 text-center w-full">
                    {app.name}
                  </span>
                </button>
              ))}
            </div>

            {filteredApps.length === 0 && (
              <div className="text-center py-8 text-white/40 text-sm">
                {t("launcher.noAppsFound")}
              </div>
            )}
          </div>

          {/* Page dots */}
          {totalPages > 1 && (
            <div className="flex items-center justify-center gap-1.5 pb-4 pt-1">
              {Array.from({ length: totalPages }, (_, i) => (
                <button
                  key={i}
                  onClick={() => setCurrentPage(i)}
                  // A dot has no text, so without this a screen reader announces
                  // "button" twice over and the page you are on is invisible.
                  aria-label={tr("launcher.page", "Page {n}").replace("{n}", String(i + 1))}
                  aria-current={i === currentPage ? "true" : undefined}
                  className={`rounded-full transition-all duration-200 ${
                    i === currentPage
                      ? "w-5 h-2 bg-white/70"
                      : "w-2 h-2 bg-white/25 hover:bg-white/40"
                  }`}
                />
              ))}
            </div>
          )}

          {/* Files by name and documents by content, from the box. */}
          {(fileHits.length > 0 || documentHits.length > 0) && (
            <div className="px-4 pb-3 max-h-[35vh] overflow-y-auto">
              {fileHits.length > 0 && (
                <div role="group" aria-label={t("launcher.groupFiles")} className="pb-2">
                  <div aria-hidden="true" className={GROUP_HEADING}>{t("launcher.groupFiles")}</div>
                  {fileHits.map((hit) => {
                    const folder = parentFolder(hit.path);
                    return (
                      <button key={hit.path} type="button" title={hit.path} onClick={() => openFileHit(hit)} className={RESULT_ROW}>
                        <DeskGlyph><span aria-hidden="true" className="material-symbols-rounded text-white/50" style={{ fontSize: 20 }}>
                          {hit.type === "directory" ? "folder" : "description"}
                        </span></DeskGlyph>
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-sm text-white/90">{hit.name}</span>
                          {folder && <span className="block truncate text-xs text-white/40">{folder}</span>}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}
              {documentHits.length > 0 && (
                <div role="group" aria-label={t("launcher.groupDocuments")}>
                  <div aria-hidden="true" className={GROUP_HEADING}>{t("launcher.groupDocuments")}</div>
                  {documentHits.map((hit) => (
                    <button key={`${hit.source ?? ""}:${hit.path}`} type="button" title={hit.path} onClick={() => openDocumentHit(hit)} className={RESULT_ROW}>
                      <DeskGlyph><span aria-hidden="true" className="material-symbols-rounded text-white/50" style={{ fontSize: 20 }}>article</span></DeskGlyph>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm text-white/90">{hit.title ?? hit.path}</span>
                        {hit.snippet && <span className="block truncate text-xs text-white/40">{hit.snippet}</span>}
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Launcher context menu. No backdrop blur: its fill is opaque, so the
          blur could not be seen — it only cost a pass over what lay beneath. */}
      {ctxMenu && (
        <div
          ref={ctxMenuRef}
          data-desk-part="menu"
          className="fixed min-w-[180px] py-1 bg-[#2d2d2d] rounded-lg shadow-2xl border border-white/10 text-sm text-white/90"
          style={{
            left: Math.min(ctxMenu.x, window.innerWidth - 200),
            top: Math.min(ctxMenu.y, window.innerHeight - 150),
            zIndex: DESKTOP_LAYERS.menu,
          }}
          onClick={() => setCtxMenu(null)}
        >
          <div className="px-4 py-1.5 text-xs text-white/40 font-medium truncate">
            {ctxMenu.app.name}
          </div>
          <div className="border-t border-white/10 my-0.5" />

          <button
            onClick={() => handleAppClick(ctxMenu.app.id)}
            className="w-full px-4 py-2 text-left hover:bg-white/10 flex items-center gap-3"
          >
            <DeskGlyph name="open"><span className="text-base">▶️</span></DeskGlyph> {t("launcher.open")}
          </button>

          {ctxMenu.app.isPinned ? (
            <button
              onClick={() => { if (onUnpinApp) onUnpinApp(ctxMenu.app.id); }}
              className="w-full px-4 py-2 text-left hover:bg-white/10 flex items-center gap-3"
            >
              <DeskGlyph name="keep"><span className="text-base">📌</span></DeskGlyph> {t("launcher.unpinFromShelf")}
            </button>
          ) : (
            <button
              onClick={() => { if (onPinApp) onPinApp(ctxMenu.app.id); }}
              className="w-full px-4 py-2 text-left hover:bg-white/10 flex items-center gap-3"
            >
              <DeskGlyph name="keep"><span className="text-base">📌</span></DeskGlyph> {t("launcher.pinToShelf")}
            </button>
          )}

          {onAddToDesktop && (
            <button
              // The icon lands on the desktop BEHIND the launcher, so the
              // action is only finished once the launcher is out of the way.
              // It used to stay up with its backdrop swallowing the next click.
              onClick={() => { onAddToDesktop(ctxMenu.app.id); handleClose(); }}
              className="w-full px-4 py-2 text-left hover:bg-white/10 flex items-center gap-3"
            >
              <DeskGlyph name="desktop_windows"><span className="text-base">🖥️</span></DeskGlyph> {t("launcher.addToDesktop")}
            </button>
          )}
        </div>
      )}
    </>
  );
}

// Memoized: the desktop hands it props that keep their identity while they
// mean the same thing (the apps list is memoized there, every handler is
// stable), so a desktop render that does not concern the launcher — a window
// focused, a poll answered — no longer rebuilds its grid.
export default memo(ChromeLauncher);
