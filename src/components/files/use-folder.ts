"use client";

import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { useT } from "@/lib/i18n";
import { EMPTY_SELECTION, type FilesSelection } from "@/lib/files-selection";
import { entryId, noteView, refusalWords, seenAsMember, sortByColumn, sortEntries, type FileEntry, type Sort, type ViewMode } from "./model";

// ── How wide the window is ──

// The Files WINDOW's width, not the viewport's. A small Files window on a big
// screen still answers "desktop" to every media query: the sidebar stayed in
// flow, the list view's name column was left one letter per row and the
// breadcrumb was squeezed to nothing at all. Measured, the way the Coding
// Agent measures the window it puts its own sidebar in.
const NARROW_WIDTH = 640;
/** From here on there is room for what is chosen, beside the files. */
const ROOMY_WIDTH = 880;

export type Size = "narrow" | "middle" | "roomy";
/** Always "roomy" to begin with: the server has no window, and a first render that disagreed with its markup is a hydration mismatch. Corrected before the first paint. */
export function useSize(box: RefObject<HTMLElement | null>): Size {
  const [width, setWidth] = useState<number | null>(null);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    if (el.clientWidth > 0) setWidth(el.clientWidth);
    if (typeof ResizeObserver === "undefined") return;
    let ro: ResizeObserver | null = null;
    try {
      ro = new ResizeObserver((entries) => setWidth(entries[0]?.contentRect.width ?? el.clientWidth));
      ro.observe(el);
    } catch { /* a stubbed observer with no observe(): the window stays wide */ }
    return () => { try { ro?.disconnect(); } catch { /* same stub */ } };
  }, [box]);
  return width === null || width >= ROOMY_WIDTH ? "roomy" : width < NARROW_WIDTH ? "narrow" : "middle";
}

// ── What the app says about the last thing done ──

export interface Said { text: string; tone: "good" | "bad" | "busy"; /** Of how many, for a bar. */ at?: { done: number; total: number } }
export type Say = (said: Said | null, ms?: number) => void;

// One clock for the whole line. Every message used to arm its own
// uncancelled timer, so the 2 s clock a "Folder created" started wiped the
// ERROR that replaced it a moment later: the one message that has to stay
// was the one that vanished. A message with no `ms` stays until the next
// action replaces it.
export function useSaid(): [Said | null, Say] {
  const [said, setSaid] = useState<Said | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const say = useCallback<Say>((next, ms) => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    setSaid(next);
    if (next && ms) timer.current = setTimeout(() => { timer.current = null; setSaid(null); }, ms);
  }, []);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);
  return [said, say];
}

// ── Kept from one opening to the next ──

const SHOW_HIDDEN = "clawbox.files.showHidden";
const VIEW = "clawbox.files.viewMode";
const kept = (key: string) => (typeof window === "undefined" ? null : window.localStorage.getItem(key));
const keep = (key: string, value: string) => { if (typeof window !== "undefined") window.localStorage.setItem(key, value); };

/** Pictures or a list, as it was left. */
export function useView(): [ViewMode, (view: ViewMode) => void] {
  const [view, setView] = useState<ViewMode>(() => (kept(VIEW) === "grid" ? "grid" : "list"));
  return [view, useCallback((next: ViewMode) => { setView(next); keep(VIEW, next); }, [])];
}

/**
 * Said after a move, delete or upload, so the OTHER open Files windows read
 * their folder again: an item dragged from one window into a folder in another
 * is moved by the window it was dropped on, and the one it left would
 * otherwise keep showing it.
 */
const FILES_CHANGED_EVENT = "clawbox:files-changed";

// ── The folder on screen ──

/** `sort`: the list view's column; null leaves the order the grid has. */
export function useFolder(initialPath: string, say: Say, sort: Sort | null) {
  const { t, locale } = useT();
  const [path, setPath] = useState("");
  const [read, setFiles] = useState<FileEntry[]>([]);
  const files = useMemo(() => (sort ? sortByColumn(read, sort, t, locale) : read), [read, sort, t, locale]);
  const [memberView, setMemberView] = useState(seenAsMember);
  const [free, setFree] = useState<number | null>(null);
  /** The folder being read; null when none is. */
  const [going, setGoing] = useState<string | null>(null);
  const [failed, setFailed] = useState<{ dir: string; why: string } | null>(null);
  // Hidden by default — matches every desktop file manager. Persisted across
  // window reopens so the user's choice sticks. Reading lazily inside
  // useState's initializer guards against SSR (no `window` until mount).
  const [showHidden, setShowHiddenState] = useState<boolean>(() => kept(SHOW_HIDDEN) === "1");

  // The ref carries the current choice so the toggle can compute the next one
  // without a dependency, which is what the updater was being used for. A
  // React state updater is a pure function of the previous state — React is
  // entitled to run it twice — and this one wrote localStorage from inside it,
  // so the write happened once per render attempt rather than once per click.
  // See src/tests/unit/state-updater-purity.test.ts.
  //
  // The raw setter is renamed out of reach and every write goes through
  // `applyShowHidden`, so the mirror cannot be left behind by a writer that
  // forgets the ref line.
  const showHiddenRef = useRef(showHidden);
  const applyShowHidden = useCallback((next: boolean) => {
    showHiddenRef.current = next;
    setShowHiddenState(next);
  }, []);
  const toggleShowHidden = useCallback(() => {
    const next = !showHiddenRef.current;
    applyShowHidden(next);
    keep(SHOW_HIDDEN, next ? "1" : "0");
  }, [applyShowHidden]);

  // Many items at once: click, Ctrl/⌘-click, Shift-click, Ctrl/⌘+A — see
  // src/lib/files-selection.ts for the rules.
  const [selection, setSelection] = useState<FilesSelection>(EMPTY_SELECTION);
  const clearSelection = useCallback(() => setSelection(EMPTY_SELECTION), []);

  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [recursive, setRecursive] = useState(false);
  const [found, setResults] = useState<FileEntry[]>([]);
  const results = useMemo(() => (sort ? sortByColumn(found, sort, t, locale) : found), [found, sort, t, locale]);
  const [searching, setSearching] = useState(false);
  // Why the walk ended: "matches" (the cap — there are more) or "scanned"
  // (the tree was too big to finish, so parts of it were never looked at).
  // Two different sentences; one boolean said "first N shown" for both.
  const [stoppedBy, setStoppedBy] = useState<"matches" | "scanned" | null>(null);

  // The folder on screen, readable from `load` without giving it a dependency
  // that would remake it on every navigation.
  const pathRef = useRef(path);
  // Only the newest question's answer lands: two folders pressed one after the
  // other must not leave the first one's files under the second one's name.
  const asked = useRef(0);
  const searchAsked = useRef(0);
  /** The folder that newest question is about, until it is answered. */
  const goingRef = useRef<string | null>(null);
  const load = useCallback(async (dir: string) => {
    const mine = ++asked.current;
    searchAsked.current++;
    setGoing(dir);
    setFailed(null);
    setSelection(EMPTY_SELECTION);
    // A message with no clock is meant to outlast the ACTION it answers, not
    // the folder: "Error: Already exists" followed the owner two folders up
    // and stood over the new listing's count (sweep FT-1). Leaving the folder
    // clears the line; a reload of the same one that an ACTION fired — the
    // one "Folder created" arms just before it — keeps it. A reload the owner
    // asked for (the Refresh button) clears it at the button, not here.
    if (dir !== (goingRef.current ?? pathRef.current)) say(null);
    goingRef.current = dir;
    // Recursive results are scoped to one directory — drop them when we move
    // to another folder (the typed filter in `query` is kept and re-applies to
    // the new listing). Opening a result also closes the search.
    setRecursive(false);
    setSearching(false);
    setResults([]);
    setStoppedBy(null);
    try {
      const res = await fetch(`/setup-api/files?dir=${encodeURIComponent(dir)}`);
      const data = await res.json().catch(() => ({})) as { files?: FileEntry[]; availableSpace?: unknown; error?: unknown; code?: unknown };
      if (mine !== asked.current) return;
      if (!res.ok || !Array.isArray(data.files)) {
        setFailed({ dir, why: refusalWords(t, data) ?? (typeof data.error === "string" ? data.error : "") });
        return;
      }
      setMemberView(noteView(data));
      setFree(typeof data.availableSpace === "number" ? data.availableSpace : null);
      setFiles(sortEntries(data.files));
      setPath(dir);
      pathRef.current = dir;
    } catch {
      if (mine === asked.current) setFailed({ dir, why: t("files.noAnswer") });
    } finally {
      if (mine === asked.current) { goingRef.current = null; setGoing(null); }
    }
  }, [say, t]);

  /** Reads the folder on screen again. On the way to another one it is that one: the owner asked to be there. */
  const reload = useCallback(() => { void load(goingRef.current ?? pathRef.current); }, [load]);

  // Once a window and once a folder it is opened on: `load` is made again when
  // the language is, and that is no reason to leave the folder on screen.
  const loadRef = useRef(load);
  const reloadRef = useRef(reload);
  useEffect(() => { loadRef.current = load; reloadRef.current = reload; }, [load, reload]);
  useEffect(() => { void loadRef.current(initialPath); }, [initialPath]);

  // POSIX hidden files start with a dot. We filter client-side because the
  // server returns the full directory; this lets the toggle flip instantly
  // without a re-fetch.
  const visible = showHidden ? files : files.filter((f) => !f.name.startsWith("."));

  const relPath = useCallback((entry: FileEntry) => entry.path ?? (path ? `${path}/${entry.name}` : entry.name), [path]);

  const closeSearch = useCallback(() => {
    searchAsked.current++;
    setSearching(false);
    setSearchOpen(false);
    setQuery("");
    setRecursive(false);
    setResults([]);
    setStoppedBy(null);
  }, []);
  /** Another word typed: what was found for the last one goes. */
  const type = useCallback((next: string) => { setQuery(next); setRecursive(false); }, []);

  const runSearch = useCallback(async (q: string) => {
    const term = q.trim();
    if (!term) return;
    const mine = ++searchAsked.current;
    setSearching(true);
    setRecursive(true);
    try {
      const res = await fetch(`/setup-api/files?dir=${encodeURIComponent(path)}&search=${encodeURIComponent(term)}&hidden=${showHidden ? "1" : "0"}`);
      const data = await res.json().catch(() => ({})) as { files?: FileEntry[]; stoppedBy?: "matches" | "scanned" | null; truncated?: boolean; error?: unknown; code?: unknown };
      if (mine !== searchAsked.current) return;
      if (!res.ok || !Array.isArray(data.files)) {
        setResults([]);
        say({ tone: "bad", text: refusalWords(t, data) ?? t("files.searchFailed") });
        return;
      }
      setResults(sortEntries(data.files, (e) => e.path ?? e.name));
      // An older server answers `truncated` alone; a full match list is what
      // that always meant before the walk learned to say so.
      setStoppedBy(data.stoppedBy ?? (data.truncated ? "matches" : null));
    } catch {
      if (mine !== searchAsked.current) return;
      setResults([]);
      say({ tone: "bad", text: t("files.searchFailed") });
    } finally {
      if (mine === searchAsked.current) setSearching(false);
    }
  }, [path, showHidden, say, t]);

  // Re-render whatever is on screen after a mutation (rename/delete/save):
  // re-run the search if results are showing, otherwise reload the folder.
  const refreshView = useCallback(() => {
    if (recursive && query.trim()) void runSearch(query);
    else reload();
  }, [recursive, query, runSearch, reload]);

  // The same, for the end of a LONG action — an upload, a bulk delete, a move:
  // whatever is on screen when it finishes, not what was on screen when it
  // started, or a folder the owner walked into meanwhile is swapped back out
  // from under them.
  const refreshViewRef = useRef(refreshView);
  useEffect(() => { refreshViewRef.current = refreshView; }, [refreshView]);
  const refreshLatest = useCallback(() => refreshViewRef.current(), []);

  // The list to display: recursive results when present, else a live
  // case-insensitive filter of the current folder, else the full folder.
  const q = query.trim().toLowerCase();
  const shown = recursive ? results : q ? visible.filter((f) => f.name.toLowerCase().includes(q)) : visible;
  // Read off what is SHOWN: an item the filter hides, or one a reload took
  // away, is not acted on however it was selected.
  const chosen = shown.filter((e) => selection.ids.has(entryId(e)));

  // ── Other Files windows ──
  const instanceId = useId();
  const announce = useCallback(() => {
    window.dispatchEvent(new CustomEvent(FILES_CHANGED_EVENT, { detail: { source: instanceId } }));
  }, [instanceId]);
  // What this window shows, for the listener below without re-subscribing it
  // on every navigation. A window showing search results keeps them: a reload
  // would drop them, and the owner did not ask for that.
  const showsFolderRef = useRef(false);
  useEffect(() => { showsFolderRef.current = !recursive; }, [recursive]);
  useEffect(() => {
    const onChanged = (e: Event) => {
      if ((e as CustomEvent<{ source?: string }>).detail?.source === instanceId) return;
      if (showsFolderRef.current) reloadRef.current();
    };
    window.addEventListener(FILES_CHANGED_EVENT, onChanged);
    return () => window.removeEventListener(FILES_CHANGED_EVENT, onChanged);
  }, [instanceId]);

  return {
    path, files, visible, shown, memberView, free, failed, load, reload,
    loading: going !== null,
    /** Another folder is on its way: what is on screen is not it. A folder read again keeps its files up. */
    waiting: going !== null && (going !== path || files.length === 0),
    showHidden, toggleShowHidden,
    selection, setSelection, clearSelection, chosen,
    allChosen: shown.length > 0 && chosen.length === shown.length,
    search: { open: searchOpen, setOpen: setSearchOpen, query, type, run: runSearch, close: closeSearch, recursive, searching, stoppedBy, active: recursive || q.length > 0 },
    relPath, refreshView, refreshLatest, announce,
  };
}
export type Folder = ReturnType<typeof useFolder>;
