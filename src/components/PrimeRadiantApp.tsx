"use client";

import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { useT } from "@/lib/i18n";
import { useOffScreen } from "@/lib/mobile-back";
import { useTr } from "@/lib/i18n-floor";
import { useRadiantWindow } from "@/lib/radiant-window";
import { useUnsavedGuard } from "@/lib/unsaved-work";
import { AppFrame, Button, Dialog, Loading, Note } from "./kit";
import { API, PRODUCT_NAME, TAB_ICONS, pageLabel, prJson, type PageListEntry, type Tab } from "./prime-radiant-ui";
import PrimeRadiantBrowse from "./PrimeRadiantBrowse";
import PrimeRadiantHistory from "./PrimeRadiantHistory";
import PrimeRadiantIcon from "./PrimeRadiantIcon";
import PrimeRadiantIngest from "./PrimeRadiantIngest";
import PrimeRadiantQuestions from "./PrimeRadiantQuestions";
import PrimeRadiantReview from "./PrimeRadiantReview";
import PrimeRadiantSettings from "./PrimeRadiantSettings";
import PageView from "./prime-radiant/PageView";
import Start, { type Asked } from "./prime-radiant/Start";
import type { Draft } from "./prime-radiant/settings-draft";
import { useNeeds } from "./prime-radiant/use-needs";
import { usePages } from "./prime-radiant/use-pages";
import { rememberRepairNotice, useVault } from "./prime-radiant/use-vault";
import type { MapHands } from "./prime-radiant-map/use-map";
import "./prime-radiant/prime-radiant.css";

/** The Map (WebGL, a layout worker) is fetched only when its page is first drawn. */
const PrimeRadiantMap = lazy(() => import("./PrimeRadiantMap"));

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
 * It opens on the search, what waits for the owner and what is new. Beside
 * it: Pages (the list, each page with its history), the Map, what needs the
 * owner (open questions, then failed checks), Add, the test questions (with
 * each owner's daily ones) and Settings (with the token usage). One page of
 * the wiki opens over any of these and leads back to where it was opened.
 * The app shows no money anywhere.
 */

/** The wiki page on screen: the way here, the last one shown; or that page's history, or the one of `of`, chosen in it. */
interface Open { trail: string[]; history: boolean; of?: string }

/** Every page whose title or path holds the words: the route gives them in parts. */
const findPages = async (words: string, signal: AbortSignal) => {
  const found: PageListEntry[] = [];
  for (;;) {
    const { total, pages } = await prJson<{ total: number; pages: PageListEntry[] }>(`${API}/pages?${new URLSearchParams({ q: words, limit: "500", offset: String(found.length) })}`, { signal });
    found.push(...pages);
    if (pages.length === 0 || found.length >= total) return found.map(({ path, title }) => ({ path, title: title || pageLabel(path) }));
  }
};

/** `windowId` is the desktop window it stands in: the assistant works it by that (radiant-window.ts). */
export default function PrimeRadiantApp({ windowId }: { windowId?: string } = {}) {
  const { t } = useT();
  /** For what shows before the dictionaries load (the window can be the first thing on screen): English, never a key. */
  const tr = useTr();
  const vault = useVault();
  const { status, phase, revision, changed } = vault;
  const [tab, setTab] = useState<Tab>("home");
  const [open, setOpen] = useState<Open | null>(null);
  /** What the pages opened here call themselves: the way back is named by the page's title, not by its file. */
  const [titles, setTitles] = useState<Readonly<Record<string, string>>>({});
  const named = useCallback((path: string, title: string) => setTitles((was) => (was[path] === title ? was : { ...was, [path]: title })), []);
  const nameOf = (path: string) => titles[path] ?? pageLabel(path);
  /** The page Back came from: the list finds it again. */
  const [left, setLeft] = useState<string | null>(null);
  const [asked, setAsked] = useState<Asked>({ text: "", searched: null });
  /** The Map's focus mode: the list steps aside for the graph (the Map's button or Escape brings it back). */
  const [mapFocus, setMapFocus] = useState(false);
  /** A small window shows the list or the page: which one. */
  const atList = useState(false);
  /** Settings the owner changed and did not save: kept while the window is open, so another page does not lose them. */
  const [draft, setDraft] = useState<Draft | null>(null);
  /** An element of its own: the guard speaks for these settings, not for what is typed elsewhere in the window. */
  const draftRef = useRef<HTMLSpanElement>(null);
  /** What Discard does, while the question is up: the window closes that somebody is closing over them. */
  const [discard, setDiscard] = useState<(() => void) | null>(null);
  useUnsavedGuard(draftRef, () => (draft ? "text" : null), (close) => setDiscard(() => close));

  const ready = phase === "ready" && !!status?.initialised;
  const needs = useNeeds(revision, ready);
  const pages = usePages(revision, ready && tab === "browse");

  // On screen once is enough, and never again on this browser: on screen is the start page, where the note is drawn.
  const repairSaid = !!vault.repaired && ready && tab === "home" && !open;
  useEffect(() => { if (repairSaid) rememberRepairNotice(); }, [repairSaid]);

  const showTab = useCallback((id: Tab) => { setOpen(null); setLeft(null); setMapFocus(false); setTab(id); }, []);
  /** From a list, or from inside another page: Back retraces it. */
  const openPage = useCallback((path: string) => {
    setMapFocus(false);
    setOpen((was) => (was && was.trail.at(-1) !== path ? { trail: [...was.trail, path], history: false } : { trail: was?.trail ?? [path], history: false }));
  }, []);
  const back = () => {
    if (!open) return;
    if (open.history) setOpen({ trail: open.trail, history: false });
    else if (open.trail.length > 1) setOpen({ trail: open.trail.slice(0, -1), history: false });
    else { setLeft(open.trail[0]); setOpen(null); }
  };
  const showHistory = () => setOpen((was) => was && { ...was, history: true });
  const path = open?.trail.at(-1) ?? null;

  /** The Map is a 3D scene with a worker behind it: off the screen it leaves the page. */
  const offScreen = useOffScreen();
  const mapHands = useRef<MapHands | null>(null);
  useRadiantWindow(windowId, {
    state: ready ? "ready" : phase === "failed" ? "failed" : "loading",
    leaveList: () => atList[1](false), tab, showTab, openPage, showHistory, back,
    page: path === null ? null : { path: open!.of ?? path, title: nameOf(open!.of ?? path), history: open!.history },
    find: findPages, asked, ask: setAsked,
    total: status?.vault?.pages ?? 0, domains: status?.vault?.domains ?? [], pages, refresh: changed,
    mapFocus, setMapFocus, map: () => mapHands.current,
  });

  if (!ready || !status) {
    return (
      <AppFrame label={PRODUCT_NAME} groups={[{ id: "app", items: [{ id: "home", label: PRODUCT_NAME, icon: "auto_stories" }] }]} page="home" onPage={() => undefined} testId="prime-radiant-app">
        <div className="k-center">
          <div className="k-intro pr-hello">
            <PrimeRadiantIcon className="pr-mark" />
            <p className="k-title" aria-hidden="true">{PRODUCT_NAME}</p>
            <p data-testid="prime-radiant-subtitle">{tr("primeRadiant.subtitle", "living wiki")}</p>
            {phase === "failed" ? (
              <div className="k-stack pr-full" data-testid="prime-radiant-init-failed">
                <Note tone="bad" title={vault.failedAt === "make" ? t("primeRadiant.initFailed") : t("primeRadiant.readFailed")}>{vault.error}</Note>
                <Button kind="main" icon="refresh" onClick={vault.retryInit} testId="prime-radiant-init-retry">{t("primeRadiant.retry")}</Button>
              </div>
            ) : (
              <div className="pr-full" data-testid="prime-radiant-loading">
                <p className="k-small">{phase === "initialising" ? tr("primeRadiant.initialising", "Creating the wiki for the first time…") : tr("primeRadiant.loading", "Loading…")}</p>
                <Loading label={phase === "initialising" ? tr("primeRadiant.initialising", "Creating the wiki for the first time…") : tr("primeRadiant.loading", "Loading…")} rows={2} />
              </div>
            )}
          </div>
        </div>
      </AppFrame>
    );
  }

  const waiting = (needs?.open ?? 0) + (needs?.held ?? 0);
  const item = (id: Tab) => ({ id, label: t(`primeRadiant.tab.${id}`), icon: TAB_ICONS[id], ...(id === "review" && waiting > 0 ? { note: t("primeRadiant.home.waiting", { n: waiting }), tone: "warn" as const } : {}) });
  const focused = tab === "map" && !open && mapFocus;
  const wiring = status.plugin.state === "conflict" && (
    <Note tone="warn" live={false} title={t("primeRadiant.wiringTitle")} testId="prime-radiant-wiring-conflict">
      {t(status.plugin.conflicts.every((c) => c === "plugin-writes") ? "primeRadiant.wiringConflictWrites" : "primeRadiant.wiringConflict")}
    </Note>
  );

  return (
    <div className="pr" data-map={tab === "map" && !open ? "" : undefined} data-focus={focused ? "" : undefined}>
      <AppFrame
        label={PRODUCT_NAME} testId="prime-radiant-app" page={tab} onPage={showTab} atList={atList} wide={tab === "map" && !open}
        groups={[
          { id: "wiki", items: (["home", "browse", "map"] as const).map(item) },
          { id: "you", items: (["review", "ingest", "questions"] as const).map(item) },
          { id: "set", items: [item("settings")] },
        ]}
        back={path === null ? null : { label: open!.history ? nameOf(path) : open!.trail.length > 1 ? nameOf(open!.trail.at(-2)!) : t(`primeRadiant.tab.${tab}`), id: `${open!.history ? "history/" : ""}${path}`, onBack: back }}
      >
        {path !== null ? (
          open!.history
            ? <PrimeRadiantHistory key={path} initialPage={path} revision={revision} onChanged={changed} onOpenPage={openPage} onPage={(of, title) => { named(of, title); setOpen((was) => was && { ...was, of }); }} />
            : <PageView key={path} path={path} revision={revision} onOpen={openPage} onTitle={named} onHistory={showHistory} />
        ) : tab === "home" ? (
          <Start status={status} needs={needs} revision={revision} asked={asked} onAsked={setAsked} onTab={showTab} onOpenPage={openPage} onRefresh={changed}>
            {vault.repaired && (
              <Note icon="cleaning_services" testId="prime-radiant-repaired" action={<Button kind="quiet" small only icon="close" aria-label={t("primeRadiant.repairedDismiss")} title={t("primeRadiant.repairedDismiss")} onClick={vault.dismissRepaired} testId="prime-radiant-repaired-dismiss" />}>
                {t("primeRadiant.repaired", { pages: vault.repaired.pages, files: vault.repaired.files })}
              </Note>
            )}
            {wiring}
          </Start>
        ) : tab === "map" ? (!offScreen &&
          <Suspense fallback={<Loading label={tr("primeRadiant.map.loading", "Drawing the map…")} rows={4} />}>
            <PrimeRadiantMap revision={revision} onOpenPage={openPage} onIngest={() => showTab("ingest")} focusMode={focused} onFocusModeChange={setMapFocus} handsRef={mapHands} />
          </Suspense>
        ) : tab === "browse" ? (
          <>
          {wiring}
          <PrimeRadiantBrowse domains={status.vault.domains} pages={pages} left={left} onOpen={openPage} onIngest={() => showTab("ingest")} />
          </>
        ) : tab === "review" ? (
          <PrimeRadiantReview revision={revision} onChanged={changed} onOpenPage={openPage} onOpenSettings={() => showTab("settings")} />
        ) : tab === "questions" ? (
          <PrimeRadiantQuestions revision={revision} domains={status.vault.domains} golden={status.golden} onChanged={changed} onOpenPage={openPage} onOpenReview={() => showTab("review")} />
        ) : tab === "ingest" ? (
          <PrimeRadiantIngest onChanged={changed} />
        ) : (
          <PrimeRadiantSettings revision={revision} onChanged={changed} draft={draft} onDraft={setDraft} />
        )}
      </AppFrame>
      <span ref={draftRef} hidden />
      <Dialog
        open={discard !== null} onClose={() => setDiscard(null)} alert title={t("files.unsavedChanges")} describedBy="prime-radiant-discard-about" testId="prime-radiant-discard"
        actions={<>
          <Button onClick={() => setDiscard(null)}>{t("cancel")}</Button>
          <Button kind="danger" onClick={() => { setDiscard(null); discard?.(); }}>{t("files.discard")}</Button>
        </>}
      >
        <p id="prime-radiant-discard-about">{t("files.unsavedAbout", { name: PRODUCT_NAME })}</p>
      </Dialog>
    </div>
  );
}
