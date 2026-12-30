"use client";

import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { Icon } from "./parts";

export interface NavItem { id: string; label: string; icon: string; /** How it is there now, one or two words; drawn on the phone's list, said everywhere. */ note?: string | null; tone?: "warn" | "bad" }
export interface NavGroup { id: string; label?: string; items: readonly NavItem[]; /** Shut until asked for; opens by itself when the open page is inside. */ folded?: boolean }

/** Is there room for the list beside the page? By the window's own width, so a narrow window on a big screen gets the phone's layout too. */
export function useNarrow(box: RefObject<HTMLElement | null>, under = 620): boolean {
  const [narrow, setNarrow] = useState(false);
  useLayoutEffect(() => {
    const look = () => { const own = box.current?.clientWidth ?? 0; setNarrow(window.innerWidth < 640 || (own > 0 && own < under)); };
    look();
    window.addEventListener("resize", look);
    const watch = typeof ResizeObserver === "undefined" || !box.current ? null : new ResizeObserver(look);
    if (box.current) watch?.observe(box.current);
    return () => { window.removeEventListener("resize", look); watch?.disconnect(); };
  }, [box, under]);
  return narrow;
}

export interface FrameProps {
  /** The app's name: what the list of pages is called. */
  label: string;
  groups: readonly NavGroup[];
  current: string | null;
  onPick: (id: string) => void;
  /** Over the list; when it `takesOver`, the list steps aside for what was found. */
  search?: ReactNode;
  found?: ReactNode;
  narrow: boolean;
  /** Narrow only: is the list on screen, or the page? */
  showList: boolean;
  onBack: () => void;
  backLabel: string;
  /** The page is the document's `main` where the app IS the page, a named region in a window. */
  asPage?: boolean;
  titleId?: string;
  pageKey: string;
  /** Pages that share this are the tabs of one: going between them starts at the top, but the tab that was pressed stays where it is. */
  tabsKey?: string;
  children: ReactNode;
  testId?: string;
  frameRef?: RefObject<HTMLDivElement | null>;
}

/** Sidebar and page. Every app with more than one page stands in this. */
export default function Frame({ label, groups, current, onPick, search, found, narrow, showList, onBack, backLabel, asPage, titleId, pageKey, tabsKey, children, testId, frameRef }: FrameProps) {
  const main = useRef<HTMLDivElement>(null);
  const [unfolded, setUnfolded] = useState<ReadonlySet<string>>(new Set());
  // A new page starts at its top, before the app around it puts a list back where it stood.
  useLayoutEffect(() => { if (main.current) main.current.scrollTop = 0; }, [pageKey]);
  // The lit row is always in sight, also when a link or the search went there.
  const nav = useRef<HTMLElement>(null);
  useEffect(() => { nav.current?.querySelector('[aria-current="page"]')?.scrollIntoView?.({ block: "nearest" }); }, [current, found]);
  const Region = asPage ? "main" : "section";
  const item = (one: NavItem) => (
    <button key={one.id} type="button" className="k-nav-item" aria-current={!narrow && one.id === current ? "page" : undefined} onClick={() => onPick(one.id)} data-testid={`${testId}-nav-${one.id}`}>
      <Icon name={one.icon} />
      <span>{one.label}{one.note && <span className={narrow ? "k-nav-note" : "k-sr"}>{narrow ? one.note : ` ${one.note}`}</span>}</span>
      {one.tone && <span className="k-status" data-tone={one.tone} aria-hidden="true" />}
      {narrow && <Icon name="chevron_right" />}
    </button>
  );
  // On a phone the list is a screen of its own: it is the landmark then, and its title the page's.
  const Side = narrow ? Region : "div";
  const ListTitle = asPage ? "h1" : "h2";
  const list = (
    <Side className="k-side" aria-labelledby={narrow && !asPage ? titleId : undefined}>
      {search && <div className="k-side-top">{narrow && <ListTitle id={titleId} className="k-title" style={{ marginBottom: 14 }}>{label}</ListTitle>}{search}</div>}
      <nav className="k-nav" aria-label={label} ref={nav}>
        {found ?? groups.map((group) => {
          const open = !group.folded || unfolded.has(group.id) || group.items.some((one) => one.id === current && !narrow);
          return (
            <div key={group.id} className="k-nav-group" role={group.label ? "group" : undefined} aria-label={group.label}>
              {group.folded ? (
                <div className="k-nav-items">
                  <button type="button" className="k-nav-item" aria-expanded={open} data-testid={`${testId}-nav-more`} onClick={() => setUnfolded((was) => { const next = new Set(was); if (!next.delete(group.id)) next.add(group.id); return next; })}>
                    <Icon name={open ? "expand_less" : "expand_more"} /><span>{group.label}</span>
                  </button>
                  {open && group.items.map(item)}
                </div>
              ) : (
                <>
                  {group.label && <span className="k-nav-label" aria-hidden="true">{group.label}</span>}
                  <div className="k-nav-items">{group.items.map(item)}</div>
                </>
              )}
            </div>
          );
        })}
      </nav>
    </Side>
  );
  return (
    <div ref={frameRef} className="k k-frame" data-narrow={narrow ? "" : undefined} data-testid={testId}>
      {(!narrow || showList) && list}
      {(!narrow || !showList) && (
        <>
          {narrow && <button type="button" className="k-back" onClick={onBack} data-testid={`${testId}-back`}><Icon name="chevron_left" />{backLabel}</button>}
          <div className="k-main" ref={main}>
            <Region key={tabsKey ?? pageKey} className="k-page" aria-labelledby={asPage ? undefined : titleId}>{children}</Region>
          </div>
        </>
      )}
    </div>
  );
}
