"use client";

import { useEffect, useLayoutEffect, useRef, type KeyboardEvent } from "react";
import { useT } from "@/lib/i18n";
import { Icon } from "@/components/kit";
import type { FileEntry } from "./model";
import type { Doing } from "./doings";
import { Glyph } from "./Listing";

/** What can be done with an item, where it was pressed. More than one chosen: the menu is the selection's. */
export function ItemMenu({ entry, count, x, y, doings, onClose }: { entry: FileEntry; count: number; x: number; y: number; doings: readonly Doing[]; /** `refocus`: the keyboard goes back to the files. */ onClose: (refocus: boolean) => void }) {
  const { t } = useT();
  const box = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  useEffect(() => { close.current = onClose; });

  // Where it was pressed, moved in from the edges by what it really measures.
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const { width, height } = el.getBoundingClientRect();
    el.style.left = `${Math.max(8, Math.min(x, window.innerWidth - width - 8))}px`;
    el.style.top = `${Math.max(8, y + height > window.innerHeight - 8 ? Math.min(y - height, window.innerHeight - height - 8) : y)}px`;
    el.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus({ preventScroll: true });
  }, [x, y]);
  // A press anywhere else puts it away, also on the desktop behind the window.
  useEffect(() => {
    const away = (e: Event) => { if (!box.current?.contains(e.target as Node | null)) close.current(false); };
    document.addEventListener("pointerdown", away, true);
    return () => document.removeEventListener("pointerdown", away, true);
  }, []);

  const keys = (e: KeyboardEvent) => {
    const rows = [...(box.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? [])];
    const at = rows.indexOf(document.activeElement as HTMLButtonElement);
    const to = e.key === "ArrowDown" ? (at + 1) % rows.length : e.key === "ArrowUp" ? (at + rows.length - 1) % rows.length : e.key === "Home" ? 0 : e.key === "End" ? rows.length - 1 : -1;
    if (to >= 0) { e.preventDefault(); rows[to]?.focus(); }
    if (e.key === "Escape" || e.key === "Tab") { e.preventDefault(); e.stopPropagation(); onClose(true); }
  };
  return (
    <div ref={box} role="menu" aria-label={count > 1 ? t("files.selectedCount", { count }) : t("files.actionsFor", { name: entry.name })} className="k-pop fl-menu" style={{ left: x, top: y }} onClick={(e) => e.stopPropagation()} onKeyDown={keys}>
      <div className="fl-menu-head">{count > 1 ? <><Icon name="library_add_check" /><span>{t("files.selectedCount", { count })}</span></> : <><Glyph entry={entry} /><span>{entry.name}</span></>}</div>
      {doings.map((one) => <button key={one.id} type="button" role="menuitem" tabIndex={-1} data-tone={one.tone} onClick={() => { onClose(true); one.run(); }}><Icon name={one.icon} />{one.label}</button>)}
    </div>
  );
}
