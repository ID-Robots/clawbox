"use client";

import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { useT } from "./words";
import { useTr } from "./words";
import { APP_GROUND, BTN_PRIMARY, BTN_SECONDARY, SECTION_LABEL } from "@/components/coding-agent-ui";
import {
  API,
  PRODUCT_NAME,
  announceVaultChanged,
  TABS,
  TAB_ICONS,
  errorText,
  jsonInit,
  prJson,
  type PrimeRadiantStatus,
  type Tab,
  useStableT,
} from "./prime-radiant-ui";
import PrimeRadiantBrowse from "./PrimeRadiantBrowse";
import PrimeRadiantReview from "./PrimeRadiantReview";
import PrimeRadiantHistory from "./PrimeRadiantHistory";
import PrimeRadiantLint from "./PrimeRadiantLint";
import PrimeRadiantQuestions from "./PrimeRadiantQuestions";
import PrimeRadiantIngest from "./PrimeRadiantIngest";
import PrimeRadiantSettings from "./PrimeRadiantSettings";
import PrimeRadiantUsage from "./PrimeRadiantUsage";
import PrimeRadiantIcon from "@/components/PrimeRadiantIcon";

/** The Map (WebGL, a layout worker) is fetched only when its tab is first drawn. */
const PrimeRadiantMap = lazy(() => import("./PrimeRadiantMap"));

/**
 * The one-time repair's notice is said once: remembered on this browser as
 * soon as it has been on screen, so neither a reopened window nor a second
 * repair report shows it again. It sits over Pages, never over the Map.
 */
const REPAIR_NOTICE_KEY = "clawbox.primeRadiant.repairNoticeSeen";

function repairNoticeSeen(): boolean {
  try {
    return window.localStorage.getItem(REPAIR_NOTICE_KEY) === "1";
  } catch {
    return false;
  }
}

function rememberRepairNotice(): void {
  try {
    window.localStorage.setItem(REPAIR_NOTICE_KEY, "1");
  } catch {
    // Storage refused (a private window): the notice may come back once more.
  }
}

/**
 * Prime Radiant — the "living wiki" — as its own desktop app.
 *
 * A separate app from Memory Shard on purpose: Memory Shard is the search
 * engine over everything the box remembers, Prime Radiant is the curated
 * vault of pages and claims that engine reads as one of its sources.
 *
 * The first open makes the vault: the status GET never creates anything
 * (no folder, no repository, no config write), so when it says
 * `initialised: false` the app asks `POST init` once, which builds the
 * repository and points the memory-wiki plugin at it. A refused init is
 * shown with a retry button rather than retried on its own — it writes the
 * agent's configuration, and doing that in a loop is the wrong failure mode.
 *
 * Six tabs: Map (the start page of a vault with pages; an empty vault opens
 * on Pages, whose empty state leads to Add), Pages (the list and its search,
 * each page with its history), Review (open questions, then failed checks),
 * Questions (the golden questions and the wiki's % correct, and each owner's
 * daily questions), Add, and Settings (with the token usage). The app shows
 * no money anywhere.
 */

/** A status the window can draw: a vault that exists carries its counts and its wiring. */
function isDrawableStatus(s: unknown): s is PrimeRadiantStatus {
  if (!s || typeof s !== "object") return false;
  const st = s as Partial<PrimeRadiantStatus>;
  if (typeof st.initialised !== "boolean") return false;
  return !st.initialised || (!!st.vault && typeof st.vault === "object" && !!st.plugin && typeof st.plugin === "object");
}
/** The tab strip's edge fade: a side fades only while more tabs wait past it. */
function tabStripFade(overflow: { left: boolean; right: boolean }): CSSProperties | undefined {
  if (!overflow.left && !overflow.right) return undefined;
  const mask = `linear-gradient(to right, ${overflow.left ? "transparent, black 28px" : "black"}, ${overflow.right ? "black calc(100% - 28px), transparent" : "black"})`;
  return { maskImage: mask, WebkitMaskImage: mask };
}

export default function PrimeRadiantApp() {
  const { t, locale } = useT();
  const stableT = useStableT();
  /** For what shows before the dictionaries load (the window can be the first thing on screen): English, never a key. */
  const tr = useTr();
  const [status, setStatus] = useState<PrimeRadiantStatus | null>(null);
  const [phase, setPhase] = useState<"loading" | "initialising" | "ready" | "failed">("loading");
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>("browse");
  /** The start tab is picked once, from the first status that has the vault. */
  const startPicked = useRef(false);
  /** A page opened from the Map goes back to the Map. */
  const backToMap = useRef(false);
  /** The page whose history Pages shows, opened from that page's own view (null: no history open). */
  const [historyPage, setHistoryPage] = useState<string | null>(null);
  /** The Map's focus mode: header, tabs and footer step aside for the graph (the Map's button or Escape brings them back). */
  const [mapFocus, setMapFocus] = useState(false);
  /** The page Browse shows; Search, Review, Lint and History open one here too. */
  const [browsePage, setBrowsePage] = useState<string | null>(null);
  /** Bumped by anything that changed the vault, so every tab re-reads. */
  const [revision, setRevision] = useState(0);
  /**
   * The one `POST init` this window makes, shared by every read that finds
   * the vault missing: a remount (React's development double-mount, a window
   * reopened mid-request) joins the request already out instead of firing a
   * second config write. Never aborted — the server finishes it either way.
   */
  const initRequest = useRef<Promise<unknown> | null>(null);
  /** What the one-time repair took out of the vault, when this window's `POST init` ran it. */
  const [repaired, setRepaired] = useState<{ pages: number; files: number } | null>(null);

  /**
   * A vault that is there but whose memory-wiki wiring still needs a write
   * (keys a newer ClawBox added): the same one `POST init`, in the
   * background — the window is usable meanwhile, and a failure is only
   * logged (the status keeps saying `needs-write`; the next window asks again).
   */
  /**
   * What a `POST init` answer says the one-time repair took out of the vault,
   * noted for the banner (once per window, never after it was dismissed).
   * Returns how many pages and files it touched.
   */
  const noteRepair = useCallback((res: unknown, signal?: AbortSignal): number => {
    const repair = (res as { repair?: { cleaned?: unknown[]; removed?: unknown[] } | null } | null)?.repair;
    const pages = Array.isArray(repair?.cleaned) ? repair.cleaned.length : 0;
    const files = Array.isArray(repair?.removed) ? repair.removed.length : 0;
    if (pages + files > 0 && !signal?.aborted && !repairNoticeSeen()) setRepaired({ pages, files });
    return pages + files;
  }, []);

  const rewire = useCallback((signal?: AbortSignal, pagesBefore?: number) => {
    initRequest.current ??= prJson(`${API}/init`, jsonInit("POST", {}));
    void initRequest.current
      .then(async (res) => {
        const starter = (res as { starter?: unknown } | null)?.starter;
        const touched = noteRepair(res, signal) + (Array.isArray(starter) ? starter.length : 0);
        const after = await prJson<PrimeRadiantStatus>(`${API}/status`, { signal });
        if (signal?.aborted || !isDrawableStatus(after) || !after.initialised) return;
        setStatus(after);
        // Pages another window's init wrote (this one answered `starter: []`) are a change too.
        if (touched > 0 || (pagesBefore === 0 && after.vault.pages > 0)) {
          setRevision((r) => r + 1);
          announceVaultChanged();
        }
      })
      .catch((err) => {
        if ((err as Error)?.name !== "AbortError") console.warn("[prime-radiant] memory-wiki wiring:", err);
      });
  }, [noteRepair]);

  const pickStartTab = useCallback((s: PrimeRadiantStatus) => {
    if (startPicked.current || !s.initialised) return;
    startPicked.current = true;
    setTab(s.vault.pages > 0 ? "map" : "browse");
  }, []);

  /** What to do with a status: show it, or create the vault and read again. */
  const settle = useCallback(async (s: PrimeRadiantStatus, signal?: AbortSignal) => {
    if (!isDrawableStatus(s)) throw new Error("shape");
    setStatus(s);
    if (s.initialised) {
      pickStartTab(s);
      setPhase("ready");
      // Init makes the one-time starter-pages decision (seeds an empty wiki); once made, it is not asked again.
      if (s.plugin.state === "needs-write" || s.starterPagesDone === false) rewire(signal, s.vault.pages);
      return;
    }
    setPhase("initialising");
    initRequest.current ??= prJson(`${API}/init`, jsonInit("POST", {}));
    // A first init over an existing vault can run the one-time repair too:
    // say what it took out, as a rewire does.
    noteRepair(await initRequest.current, signal);
    if (signal?.aborted) return;
    const after = await prJson<PrimeRadiantStatus>(`${API}/status`, { signal });
    if (signal?.aborted) return;
    if (!isDrawableStatus(after)) throw new Error("shape");
    setStatus(after);
    pickStartTab(after);
    setPhase(after.initialised ? "ready" : "failed");
    if (after.initialised) announceVaultChanged();
  }, [rewire, pickStartTab, noteRepair]);

  const fail = useCallback((err: unknown, signal?: AbortSignal) => {
    if ((err as Error)?.name === "AbortError" || signal?.aborted) return;
    // A refused init is shown with a retry button, never retried on its own.
    initRequest.current = null;
    setError(errorText(err, stableT));
    setPhase("failed");
  }, [stableT]);

  useEffect(() => {
    const ctl = new AbortController();
    prJson<PrimeRadiantStatus>(`${API}/status`, { signal: ctl.signal })
      .then((s) => settle(s, ctl.signal))
      .catch((err) => fail(err, ctl.signal));
    return () => ctl.abort();
  }, [settle, fail]);

  // On screen once is enough: never again on this browser.
  useEffect(() => {
    if (repaired && tab === "browse") rememberRepairNotice();
  }, [repaired, tab]);

  const changed = useCallback(() => {
    setRevision((r) => r + 1);
    // Only a status the window can draw replaces the one on screen.
    void prJson<PrimeRadiantStatus>(`${API}/status`)
      .then((s) => {
        if (isDrawableStatus(s) && s.initialised) setStatus(s);
      })
      .catch(() => undefined);
    announceVaultChanged();
  }, []);

  const retryInit = () => {
    initRequest.current = null;
    setError(null);
    setPhase("loading");
    prJson<PrimeRadiantStatus>(`${API}/status`)
      .then((s) => settle(s))
      .catch((err) => fail(err));
  };

  const showTab = useCallback((id: Tab) => {
    backToMap.current = false;
    setHistoryPage(null);
    setTab(id);
  }, []);
  const openPage = useCallback((path: string) => {
    backToMap.current = false;
    setHistoryPage(null);
    setBrowsePage(path);
    setTab("browse");
  }, []);
  const openFromMap = useCallback((path: string) => {
    backToMap.current = true;
    setHistoryPage(null);
    setBrowsePage(path);
    setTab("browse");
  }, []);
  /** Browse's own navigation; its Back from a page the Map opened returns to the Map. */
  const selectInBrowse = useCallback((path: string | null) => {
    setBrowsePage(path);
    if (path === null && backToMap.current) {
      backToMap.current = false;
      setTab("map");
    }
  }, []);
  /** A page's history opens in Pages, over the page; Back returns to the page. */
  const openHistory = useCallback((path: string) => {
    setHistoryPage(path);
    setTab("browse");
  }, []);
  const toIngest = useCallback(() => showTab("ingest"), [showTab]);

  const ready = phase === "ready" && status?.initialised;
  const focused = !!ready && tab === "map" && mapFocus;

  // The tab strip scrolls sideways on a narrow window: its edges fade where
  // more tabs wait, so the owner can see it does (B11), and the open tab is
  // brought into view whenever it changes.
  const tabStrip = useRef<HTMLElement | null>(null);
  const [tabOverflow, setTabOverflow] = useState({ left: false, right: false });
  const measureTabStrip = useCallback(() => {
    const el = tabStrip.current;
    if (!el) return;
    const left = el.scrollLeft > 1;
    const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
    setTabOverflow((o) => (o.left === left && o.right === right ? o : { left, right }));
  }, []);
  useLayoutEffect(() => {
    const el = tabStrip.current;
    if (!ready || !el) return;
    measureTabStrip();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measureTabStrip);
    // The tabs too: a language switch changes their width, not the strip's.
    for (const box of [el, ...Array.from(el.children)]) observer?.observe(box);
    window.addEventListener("resize", measureTabStrip);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", measureTabStrip);
    };
  }, [ready, measureTabStrip]);
  useEffect(() => {
    // The strip alone scrolls: scrollIntoView could move the desktop's window too.
    const el = tabStrip.current;
    const open = el?.querySelector<HTMLElement>("[data-selected]");
    if (!el || !open) return;
    const strip = el.getBoundingClientRect();
    const at = open.getBoundingClientRect();
    if (at.left < strip.left) el.scrollLeft -= strip.left - at.left + 12;
    else if (at.right > strip.right) el.scrollLeft += at.right - strip.right + 12;
  }, [tab, ready]);

  return (
    <div
      className={`h-full flex flex-col ${APP_GROUND} text-white overflow-hidden @container`}
      data-testid="prime-radiant-app"
      data-help-bounds
    >
      {/* On a phone the counts drop under the title and wrap, rather than being cut at the window's edge. */}
      <header className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 px-5 pt-4 pb-3 border-b border-white/[0.06]" hidden={focused}>
        <div className="flex items-center gap-2 min-w-0">
          <PrimeRadiantIcon className="w-5 h-5 shrink-0" />
          <h1 className="text-[15px] font-semibold tracking-[-0.01em] text-[var(--text-primary)]">{PRODUCT_NAME}</h1>
          <span className="text-xs text-[var(--text-muted)] truncate" data-testid="prime-radiant-subtitle">
            {tr("primeRadiant.subtitle", "living wiki")}
          </span>
        </div>
        {ready && status && (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 min-w-0 text-[11px] text-[var(--text-muted)]" data-testid="prime-radiant-counts">
            <span>{t("primeRadiant.countPages", { n: status.vault.pages })}</span>
            <span>{t("primeRadiant.countClaims", { n: status.vault.claims })}</span>
            <span>{t("primeRadiant.countVerified", { n: status.vault.verifiedPages })}</span>
            {typeof status.golden?.last?.percent === "number" && (
              <button
                type="button"
                className="hover:text-[var(--text-secondary)] cursor-pointer"
                onClick={() => showTab("questions")}
                data-testid="prime-radiant-count-accuracy"
              >
                {t("primeRadiant.countAccuracy", { percent: status.golden.last.percent.toLocaleString(locale) })}
              </button>
            )}
            {status.links && status.links.pages > 0 && (
              <span
                data-testid="prime-radiant-count-links"
                className={status.links.median >= status.links.target ? undefined : "text-amber-200/80"}
                title={t("primeRadiant.countLinksHint", { target: status.links.target })}
              >
                {t("primeRadiant.countLinks", { median: status.links.median })}
              </span>
            )}
          </div>
        )}
      </header>

      {ready && (
        <nav
          ref={tabStrip}
          onScroll={measureTabStrip}
          className="flex gap-1 px-3 py-2 border-b border-white/[0.06] overflow-x-auto"
          hidden={focused}
          role="tablist"
          aria-label={t("primeRadiant.tabsLabel")}
          data-overflow={[tabOverflow.left && "left", tabOverflow.right && "right"].filter(Boolean).join(" ") || undefined}
          style={tabStripFade(tabOverflow)}
        >
          {TABS.map((id) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={tab === id}
              data-selected={tab === id || undefined}
              data-testid={`prime-radiant-tab-${id}`}
              onClick={() => showTab(id)}
              className={`inline-flex items-center gap-1.5 shrink-0 rounded-lg px-3 py-1.5 text-xs font-medium cursor-pointer transition-colors ${
                tab === id
                  ? "bg-white/[0.12] text-[var(--text-primary)]"
                  : "text-[var(--text-muted)] hover:text-[var(--text-secondary)] hover:bg-white/[0.06]"
              }`}
            >
              <span className="material-symbols-rounded" style={{ fontSize: 15 }} aria-hidden="true">{TAB_ICONS[id]}</span>
              {t(`primeRadiant.tab.${id}`)}
            </button>
          ))}
        </nav>
      )}

      <main
        className={`flex-1 min-h-0 ${focused ? "p-2" : "px-5 py-4"} ${ready && tab === "map" ? "overflow-hidden flex flex-col" : "overflow-y-auto"}`}
        role={ready ? "tabpanel" : undefined}
      >
        {error && phase === "ready" && (
          <p role="alert" className="mb-3 text-xs text-red-300">{error}</p>
        )}

        {(phase === "loading" || phase === "initialising") && (
          <div className="h-full flex flex-col items-center justify-center gap-3 py-10 text-sm text-[var(--text-muted)]" role="status" aria-live="polite" data-testid="prime-radiant-loading">
            <PrimeRadiantIcon className="w-10 h-10" />
            <p className="flex items-center gap-2">
              <span className="material-symbols-rounded motion-safe:animate-spin" style={{ fontSize: 16 }} aria-hidden="true">progress_activity</span>
              {phase === "initialising" ? tr("primeRadiant.initialising", "Creating the wiki for the first time…") : tr("primeRadiant.loading", "Loading…")}
            </p>
          </div>
        )}

        {phase === "failed" && (
          <div className="max-w-md mx-auto py-10 text-center space-y-3" data-testid="prime-radiant-init-failed">
            <p className="text-sm text-[var(--text-primary)]">{t("primeRadiant.initFailed")}</p>
            {error && <p role="alert" className="text-xs text-red-300">{error}</p>}
            <button type="button" className={BTN_PRIMARY} onClick={retryInit} data-testid="prime-radiant-init-retry">
              {t("primeRadiant.retry")}
            </button>
          </div>
        )}

        {ready && status && (
          <>
            {status.plugin.state === "conflict" && (tab === "browse" || (tab === "map" && !focused)) && (
              <p className="mb-3 rounded-lg border border-amber-400/30 bg-amber-400/10 px-3 py-2 text-xs text-amber-200" data-testid="prime-radiant-wiring-conflict">
                {t(
                  status.plugin.conflicts.every((c) => c === "plugin-writes")
                    ? "primeRadiant.wiringConflictWrites"
                    : "primeRadiant.wiringConflict",
                )}
              </p>
            )}
            {repaired && tab === "browse" && (
              <div className="mb-3 flex items-start gap-2 rounded-lg border border-sky-400/30 bg-sky-400/10 pl-3 pr-1 py-1.5 text-xs text-sky-200" data-testid="prime-radiant-repaired" role="status">
                <p className="flex-1 py-0.5">{t("primeRadiant.repaired", { pages: repaired.pages, files: repaired.files })}</p>
                <button
                  type="button"
                  className="shrink-0 rounded-md p-0.5 text-sky-200/80 hover:bg-sky-400/15 hover:text-sky-100 cursor-pointer"
                  onClick={() => setRepaired(null)}
                  aria-label={t("primeRadiant.repairedDismiss")}
                  title={t("primeRadiant.repairedDismiss")}
                  data-testid="prime-radiant-repaired-dismiss"
                >
                  <span className="material-symbols-rounded" style={{ fontSize: 15 }} aria-hidden="true">close</span>
                </button>
              </div>
            )}
            {tab === "map" && (
              <div className="flex-1 min-h-0">
                <Suspense
                  fallback={
                    <p className="flex items-center gap-2 py-10 justify-center text-sm text-[var(--text-muted)]" role="status">
                      <span className="material-symbols-rounded motion-safe:animate-spin" style={{ fontSize: 16 }} aria-hidden="true">progress_activity</span>
                      {tr("primeRadiant.map.loading", "Drawing the map…")}
                    </p>
                  }
                >
                  <PrimeRadiantMap revision={revision} onOpenPage={openFromMap} onIngest={toIngest} focusMode={focused} onFocusModeChange={setMapFocus} />
                </Suspense>
              </div>
            )}
            {tab === "browse" && historyPage !== null && (
              <div className="space-y-3">
                <button type="button" className={BTN_SECONDARY} onClick={() => setHistoryPage(null)} data-testid="prime-radiant-history-back">
                  <span className="material-symbols-rounded" style={{ fontSize: 14 }} aria-hidden="true">arrow_back</span>
                  {t("primeRadiant.back")}
                </button>
                <PrimeRadiantHistory key={historyPage} initialPage={historyPage} revision={revision} onChanged={changed} onOpenPage={openPage} />
              </div>
            )}
            {tab === "browse" && historyPage === null && (
              <PrimeRadiantBrowse
                domains={status.vault.domains}
                revision={revision}
                selected={browsePage}
                onSelect={selectInBrowse}
                onHistory={openHistory}
                onIngest={toIngest}
              />
            )}
            {tab === "review" && (
              <div className="space-y-6">
                <PrimeRadiantReview revision={revision} onChanged={changed} onOpenPage={openPage} onOpenSettings={() => showTab("settings")} />
                <section className="space-y-2" data-testid="prime-radiant-review-checks">
                  <h3 className={SECTION_LABEL}>{t("primeRadiant.tab.lint")}</h3>
                  <PrimeRadiantLint revision={revision} onOpenPage={openPage} />
                </section>
              </div>
            )}
            {tab === "questions" && (
              <PrimeRadiantQuestions
                revision={revision}
                domains={status.vault.domains}
                golden={status.golden}
                onChanged={changed}
                onOpenPage={openPage}
                onOpenReview={() => showTab("review")}
              />
            )}
            {tab === "ingest" && <PrimeRadiantIngest onChanged={changed} />}
            {tab === "settings" && (
              <div className="space-y-4">
                <PrimeRadiantSettings revision={revision} onChanged={changed} />
                <PrimeRadiantUsage revision={revision} />
              </div>
            )}
          </>
        )}
      </main>
      {ready && (
        <footer className="px-5 py-2 border-t border-white/[0.06] text-[11px] text-[var(--text-muted)] flex items-center justify-between gap-2" hidden={focused}>
          <span className="truncate">
            {status?.lint.ok ? t("primeRadiant.lintOk") : t("primeRadiant.lintIssues", { errors: status?.lint.errors ?? 0, warnings: status?.lint.warnings ?? 0 })}
          </span>
          <button type="button" className={BTN_SECONDARY} onClick={changed} data-testid="prime-radiant-refresh">
            <span className="material-symbols-rounded" style={{ fontSize: 14 }} aria-hidden="true">refresh</span>
            {t("primeRadiant.refresh")}
          </button>
        </footer>
      )}
    </div>
  );
}
