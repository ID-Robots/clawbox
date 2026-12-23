"use client";

/**
 * The Agent Browser's row under its header (TASK-3885): the open tabs of the
 * browser on the screen being watched — click one to bring it to the front —
 * and, once the box has more than its own screen, a picker for the screens.
 *
 * The box's own screen is always first; an extra screen is one the box's
 * registry lists (docs/agents/browser.md), and it is named here by its id and
 * nothing else — the server resolves every port. A box with one screen shows
 * the tabs and no picker, as before plus its tabs. When the chosen screen ends
 * the row says so and the app goes back to the main one.
 *
 * It asks the box every 3 s while the page is visible and not at all while it
 * is hidden (src/lib/visible-interval.ts).
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { useT } from "@/lib/i18n";
import { setVisibleInterval } from "@/lib/visible-interval";

export const MAIN_SCREEN = "main";
const POLL_MS = 3000;

interface ScreenInfo {
  id: string;
  main: boolean;
  label: string;
  until: number | null;
}

interface TabInfo {
  id: string;
  title: string;
  url: string;
  front: boolean;
  run: boolean;
}

interface BrowserScreenBarProps {
  /** The screen being watched: "main" or an extra screen's id. */
  screen: string;
  onScreen: (id: string) => void;
}

const CHIP =
  "inline-flex items-center gap-1.5 shrink-0 max-w-[12rem] h-7 px-2.5 rounded-lg border text-[11px] cursor-pointer select-none"
  + " transition-colors duration-[var(--d-2)] ease-[var(--ease-standard)]"
  + " focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--coral-ring)]";
const CHIP_FRONT = "border-white/20 bg-white/[0.14] text-[var(--text-primary)]";
const CHIP_BACK = "border-white/[0.08] bg-white/[0.04] text-[var(--text-secondary)] hover:bg-white/[0.1] hover:text-[var(--text-primary)]";

export default function BrowserScreenBar({ screen, onScreen }: BrowserScreenBarProps) {
  const { t } = useT();
  const [screens, setScreens] = useState<ScreenInfo[]>([]);
  // The tabs as last read, and of WHICH screen: tabs of the screen the person
  // has left are never drawn under the one they chose.
  const [read, setRead] = useState<{ screen: string; tabs: TabInfo[] } | null>(null);
  const [ended, setEnded] = useState<string | null>(null);
  const [activateFailed, setActivateFailed] = useState(false);
  // What the in-flight reads were asked about: an answer for a screen the
  // person has since left is dropped, not drawn.
  const screenRef = useRef(screen);
  const labels = useRef(new Map<string, string>());

  const refresh = useCallback(async () => {
    const asked = screenRef.current;
    try {
      const [listRes, tabsRes] = await Promise.all([
        fetch("/setup-api/vnc/screens", { cache: "no-store" }),
        fetch(`/setup-api/vnc/screens/tabs?screen=${encodeURIComponent(asked)}`, { cache: "no-store" }),
      ]);
      if (asked !== screenRef.current) return;
      let list: ScreenInfo[] | null = null;
      if (listRes.ok) {
        const data = await listRes.json() as { screens?: ScreenInfo[] };
        if (Array.isArray(data.screens)) list = data.screens;
      }
      // Asked again after the body: the person may have chosen another screen meanwhile.
      if (asked !== screenRef.current) return;
      if (list) {
        // Labels are kept past the screen: the notice that it ended names it.
        for (const s of list) labels.current.set(s.id, s.label);
        setScreens(list);
      }
      const gone = asked !== MAIN_SCREEN && ((list !== null && !list.some((s) => s.id === asked)) || tabsRes.status === 404);
      if (gone) {
        // The screen the person was watching has ended: say so, go home.
        setEnded(labels.current.get(asked) || asked);
        setRead(null);
        onScreen(MAIN_SCREEN);
        return;
      }
      if (tabsRes.ok) {
        const data = await tabsRes.json() as { tabs?: TabInfo[] };
        if (Array.isArray(data.tabs)) setRead({ screen: asked, tabs: data.tabs });
      }
    } catch {
      // The box did not answer this time; the next tick asks again.
    }
  }, [onScreen]);

  useEffect(() => {
    screenRef.current = screen;
    void refresh();
    return setVisibleInterval(() => void refresh(), POLL_MS);
  }, [screen, refresh]);

  const tabsKnown = read?.screen === screen;
  const tabs = tabsKnown ? read.tabs : [];

  const activate = async (tab: TabInfo) => {
    setActivateFailed(false);
    // The picture follows the click; the list says so a moment later.
    setRead((prev) => prev && { ...prev, tabs: prev.tabs.map((x) => ({ ...x, front: x.id === tab.id && !tab.run })) });
    try {
      const res = await fetch("/setup-api/vnc/screens/activate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ screen, tab: tab.id }),
      });
      if (!res.ok && res.status !== 404 && screenRef.current === screen) setActivateFailed(true);
    } catch {
      if (screenRef.current === screen) setActivateFailed(true);
    }
    await refresh();
  };

  const stateText = (s: ScreenInfo) => {
    if (s.main) return t("browser.screens.main");
    const state = s.until
      ? t("browser.screens.until", { time: new Date(s.until).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) })
      : t("browser.screens.live");
    return `${s.label} · ${state}`;
  };

  return (
    <>
      <div className="@container shrink-0 flex items-center gap-2 px-4 py-1.5 border-b border-white/10 min-w-0" data-testid="browser-screens-row">
        {screens.length > 1 && (
          <select
            value={screen}
            onChange={(e) => {
              setEnded(null);
              setActivateFailed(false);
              onScreen(e.target.value);
            }}
            aria-label={t("browser.screens.label")}
            data-testid="browser-screen-picker"
            className="shrink-0 max-w-[10rem] @md:max-w-[16rem] h-7 rounded-lg border border-white/[0.08] bg-[var(--bg-deep)] px-2 text-[11px] text-[var(--text-primary)] cursor-pointer focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--coral-ring)]"
          >
            {screens.map((s) => (
              <option key={s.id} value={s.id}>{stateText(s)}</option>
            ))}
          </select>
        )}
        <div
          role="group"
          aria-label={t("browser.tabs.label")}
          data-testid="browser-tabs"
          className="flex-1 min-w-0 flex items-center gap-1.5 overflow-x-auto py-0.5"
        >
          {tabsKnown && tabs.length === 0 && (
            <span className="text-[11px] text-[var(--text-muted)] truncate">{t("browser.tabs.empty")}</span>
          )}
          {tabs.map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => void activate(tab)}
              aria-current={tab.front ? "true" : undefined}
              title={tab.run ? `${t("browser.tabs.runTitle")}\n${tab.url}` : tab.url}
              data-testid="browser-tab"
              data-run={tab.run ? "true" : undefined}
              className={`${CHIP} ${tab.front ? CHIP_FRONT : CHIP_BACK}`}
            >
              <span className="material-symbols-rounded shrink-0" style={{ fontSize: 14 }} aria-hidden="true">
                {tab.run ? "smart_toy" : "web_asset"}
              </span>
              <span className="truncate">{tab.title}</span>
              {tab.run && (
                <span className="shrink-0 rounded px-1 text-[9px] font-semibold uppercase tracking-wider bg-white/[0.1]">
                  {t("browser.tabs.run")}
                </span>
              )}
            </button>
          ))}
        </div>
      </div>
      {(ended || activateFailed) && (
        <div
          role="status"
          data-testid="browser-screens-notice"
          className="shrink-0 flex items-center gap-2 px-4 py-1.5 border-b border-white/10 bg-amber-400/10 text-[11px] text-amber-200/90"
        >
          <span className="flex-1 min-w-0">
            {ended ? t("browser.screens.ended", { label: ended }) : t("browser.tabs.activateFailed")}
          </span>
          <button
            type="button"
            onClick={() => {
              setEnded(null);
              setActivateFailed(false);
            }}
            aria-label={t("vnc.dismiss")}
            className="shrink-0 cursor-pointer text-amber-200/70 hover:text-amber-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--coral-ring)]"
          >
            <span className="material-symbols-rounded" style={{ fontSize: 14 }} aria-hidden="true">close</span>
          </button>
        </div>
      )}
    </>
  );
}
