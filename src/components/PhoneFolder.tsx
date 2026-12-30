"use client";

/**
 * A folder of apps on the phone's home screen (TASK-3950): the small pictures
 * of its icon (`PhoneFolderTile`) and the folder open over the home screen.
 * The rules are src/lib/phone-folders.ts; page.tsx keeps the folders, and
 * drags an icon out of here the way it drags one on a page.
 */
import { useEffect, useRef, useState, type MouseEvent, type PointerEvent, type ReactNode, type RefObject } from "react";
import DeskGlyph from "@/components/DeskGlyph";
import { useConsumedTouchMoves } from "@/components/PhoneGestureLayer";
import { PublicLinkBadge } from "@/components/PublicAppLink";
import { useModalDialog } from "@/hooks/useModalDialog";
import { useT } from "@/lib/i18n";
import { MAX_PHONE_FOLDER_NAME_CHARS } from "@/lib/phone-icon-grid";
import { DESKTOP_LAYERS } from "@/lib/window-snap";

export interface PhoneFolderApp {
  /** The icon's id on the home screen. */
  id: string;
  name: string;
  /** The app's 56px tile, as it stands on a page. */
  tile: ReactNode;
  /** The app has a public link: its icon wears the badge, and so does its folder's. */
  linked: boolean;
}

/** The folder's picture: its first four apps' tiles, small. */
export function PhoneFolderTile({ apps }: { apps: PhoneFolderApp[] }) {
  return (
    <span aria-hidden="true" data-desk-part="tile" className="grid h-14 w-14 grid-cols-2 content-start gap-1 rounded-2xl bg-white/25 p-1.5 shadow-lg ring-1 ring-black/20">
      {apps.slice(0, 4).map((app) => (
        <span key={app.id} data-folder-preview={app.id} className="h-5 w-5 overflow-hidden rounded-md">
          <span className="block h-14 w-14 origin-top-left" style={{ transform: `scale(${20 / 56})` }}>{app.tile}</span>
        </span>
      ))}
    </span>
  );
}

interface PhoneFolderViewProps {
  /** The name it was given; null for the default one. */
  name: string | null;
  apps: PhoneFolderApp[];
  /** The panel, which a finger carries an app out of. */
  panelRef: RefObject<HTMLDivElement | null>;
  /** The icon being dragged, and where React has it. */
  dragged: { id: string; x: number; y: number } | null;
  /** It was carried out: the folder is out of sight until it is let go. */
  out: boolean;
  /** A long press has lifted an icon: the finger drags it rather than scrolls. */
  lifted: () => boolean;
  /** Open with the name ready to be typed. */
  rename: boolean;
  onRename: (name: string) => void;
  onOpen: (id: string) => void;
  onIconDown: (id: string, e: PointerEvent) => void;
  onIconMenu: (e: MouseEvent, id: string) => void;
  onClose: () => void;
  /** The edge swipe for Back, inside the dialog: everything outside it is inert. */
  children?: ReactNode;
}

export default function PhoneFolderView({ name, apps, panelRef, dragged, out, lifted, rename, onRename, onOpen, onIconDown, onIconMenu, onClose, children }: PhoneFolderViewProps) {
  const { t } = useT();
  const dialogRef = useModalDialog({ open: !out, onClose });
  const listRef = useRef<HTMLDivElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  useConsumedTouchMoves(() => [listRef.current], lifted);
  const label = name ?? t("desktop.folder.name");
  // What is typed is kept when the field is left, and when the folder closes with it.
  const [draft, setDraft] = useState<string | null>(null);
  const leaveName = useRef(() => {});
  useEffect(() => {
    leaveName.current = () => { if (draft !== null && draft.trim() !== label) onRename(draft); };
  });
  useEffect(() => () => leaveName.current(), []);
  useEffect(() => {
    if (!rename) return;
    nameRef.current?.focus();
    nameRef.current?.select();
  }, [rename]);

  return (
    <div
      data-testid="phone-folder"
      className="main-screen-scrim fixed inset-0 flex items-center justify-center bg-black/60"
      style={{ zIndex: DESKTOP_LAYERS.overlay, touchAction: "none", visibility: out ? "hidden" : undefined }}
      onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}
      onContextMenu={(e) => { if (!(e.target instanceof HTMLInputElement)) e.preventDefault(); }}
    >
      <div
        ref={(el) => { dialogRef.current = el; panelRef.current = el; }}
        role="dialog"
        aria-modal="true"
        aria-label={label}
        data-testid="phone-folder-panel"
        className="relative flex flex-col rounded-3xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-3 shadow-2xl"
        style={{ width: "min(calc(100% - 24px), max(344px, 62%))", maxHeight: "calc(100% - 32px - env(safe-area-inset-top) - env(safe-area-inset-bottom))" }}
      >
        <div className="flex shrink-0 items-center gap-2 pb-2">
          {/* First, so the folder opens with no keyboard over it. */}
          <button type="button" onClick={onClose} aria-label={t("shelf.close")} data-testid="phone-folder-close" className="order-last flex h-11 w-11 shrink-0 cursor-pointer items-center justify-center rounded-full text-white/70 hover:bg-white/10 active:bg-white/15">
            <DeskGlyph><span className="material-symbols-rounded" aria-hidden="true" style={{ fontSize: 20 }}>close</span></DeskGlyph>
          </button>
          <input
            ref={nameRef}
            data-testid="phone-folder-name"
            aria-label={t("desktop.folder.nameLabel")}
            value={draft ?? label}
            maxLength={MAX_PHONE_FOLDER_NAME_CHARS}
            enterKeyHint="done"
            autoComplete="off"
            onChange={(e) => setDraft(e.target.value)}
            onBlur={() => { leaveName.current(); setDraft(null); }}
            onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing) e.currentTarget.blur(); }}
            className="h-11 min-w-0 flex-1 rounded-xl bg-transparent px-3 text-lg font-semibold text-white outline-none hover:bg-white/5 focus:bg-white/10"
          />
        </div>
        <div ref={listRef} className="grid min-h-0 grid-cols-[repeat(auto-fill,minmax(96px,1fr))] overflow-y-auto overscroll-contain" style={{ touchAction: "pan-y" }}>
          {apps.map((app) => (
            // The cell keeps its place while its icon is carried about.
            <div key={app.id} className="flex h-[116px] items-start justify-center">
              <div
                data-desktop-icon-id={app.id}
                style={dragged?.id === app.id
                  ? { position: "fixed", left: dragged.x - 40, top: dragged.y - 40, zIndex: 1, opacity: 0.85, pointerEvents: "none", visibility: "visible" }
                  : undefined}
              >
                <button
                  type="button"
                  onPointerDown={(e) => onIconDown(app.id, e)}
                  onClick={() => onOpen(app.id)}
                  onContextMenu={(e) => onIconMenu(e, app.id)}
                  style={{ touchAction: "pan-y" }}
                  className="flex cursor-pointer select-none flex-col items-center justify-start gap-2 rounded-xl p-2 hover:bg-white/10 active:bg-white/15 [-webkit-touch-callout:none]"
                >
                  <span className="relative block">
                    <span aria-hidden="true">{app.tile}</span>
                    {app.linked && <PublicLinkBadge appId={app.id} />}
                  </span>
                  <span className="line-clamp-2 max-w-[80px] break-words text-center text-[13px] font-semibold leading-tight text-white hyphens-auto">{app.name}</span>
                </button>
              </div>
            </div>
          ))}
        </div>
        {children}
      </div>
    </div>
  );
}
