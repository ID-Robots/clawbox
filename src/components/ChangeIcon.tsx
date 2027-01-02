"use client";

import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { useModalDialog } from "@/hooks/useModalDialog";
import { drawCustomIcon, restoreOriginalIcon, useCustomIcon } from "@/lib/custom-icon-client";
import { MAX_ICON_PROMPT_CHARS } from "@/lib/desktop-apps";
import { glyphColorFor, ICON_COLOR_SETS, type IconColorSet } from "@/lib/icon-colors";
import { useT } from "@/lib/i18n";
import { useMobileBack, usePhoneLayout } from "@/lib/mobile-back";
import { DESKTOP_LAYERS } from "@/lib/window-snap";

/** The route's codes with a sentence of their own; anything else is "could not be drawn". */
const FAILURE_KEYS: Record<string, string> = {
  not_linked: "desktop.changeIcon.notLinked",
  allowance: "desktop.changeIcon.allowance",
  busy: "desktop.changeIcon.busy",
  local_only: "desktop.changeIcon.localOnly",
};

const COLOR_SETS = Object.keys(ICON_COLOR_SETS) as IconColorSet[];

const ROW = "w-full px-4 py-2 text-left hover:bg-white/10 flex items-center gap-3";

/** The rows an app icon's context menu gets. `appId` is the desktop's id for the app. */
export function ChangeIconMenuItems({ appId, onChange }: { appId: string; onChange: () => void }) {
  const { t } = useT();
  const custom = useCustomIcon(appId);
  const restore = async () => {
    if (await restoreOriginalIcon(appId)) {
      window.dispatchEvent(new CustomEvent("clawbox:toast", { detail: { message: t("desktop.changeIcon.restoreFailed") } }));
    }
  };
  return (
    <>
      <button onClick={onChange} data-testid="ctx-change-icon" className={ROW}>
        <span className="material-symbols-rounded" style={{ fontSize: 16 }}>brush</span> {t("desktop.changeIcon.change")}
      </button>
      {custom && (
        <button onClick={() => { void restore(); }} data-testid="ctx-restore-icon" className={ROW}>
          <span className="material-symbols-rounded" style={{ fontSize: 16 }}>undo</span> {t("desktop.changeIcon.restore")}
        </button>
      )}
    </>
  );
}

/**
 * Automatic (null: the box picks), or one of a set's colours. Native radios, so the arrow keys work. Locked while the
 * icon is drawn, but not `disabled`: that would drop the focus out of the dialog.
 */
function IconColorChoice({ value, locked, onChange }: { value: string | null; locked: boolean; onChange: (color: string | null) => void }) {
  const { t } = useT();
  const name = useId();
  const set = COLOR_SETS.find((key) => ICON_COLOR_SETS[key].some((c) => c.hex === value)) ?? null;
  const groupName = t("desktop.changeIcon.color");
  return (
    <div className={`mt-4 ${locked ? "opacity-60" : ""}`} data-testid="change-icon-colors">
      <div role="radiogroup" aria-label={groupName} aria-disabled={locked}>
        <p aria-hidden className="text-sm text-white/80">{groupName}</p>
        <div className="mt-2 flex gap-2">
          {[null, ...COLOR_SETS].map((key) => (
            <label key={key ?? "automatic"} className="relative flex-auto cursor-pointer">
              <input
                type="radio"
                name={`${name}-set`}
                checked={set === key}
                // A set starts on its first colour, so a choice is always complete.
                onChange={() => onChange(key && ICON_COLOR_SETS[key][0].hex)}
                className="peer absolute inset-0 w-full h-full opacity-0 cursor-pointer"
              />
              <span className="flex h-full min-h-11 items-center justify-center px-2 py-1 rounded-lg text-center text-sm leading-tight text-white bg-white/5 border border-white/15 peer-checked:border-orange-400 peer-checked:bg-white/10 peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-orange-400">
                {t(`desktop.changeIcon.${key ?? "automatic"}`)}
              </span>
            </label>
          ))}
        </div>
      </div>
      {set && (
        <div role="radiogroup" aria-label={t(`desktop.changeIcon.${set}`)} aria-disabled={locked} className="mt-3 grid grid-cols-4 gap-2">
          {ICON_COLOR_SETS[set].map(({ id, hex }) => (
            <label key={id} title={t(`desktop.changeIcon.color.${id}`)} className="relative cursor-pointer">
              <input
                type="radio"
                name={`${name}-color`}
                aria-label={t(`desktop.changeIcon.color.${id}`)}
                checked={value === hex}
                onChange={() => onChange(hex)}
                className="peer absolute inset-0 w-full h-full opacity-0 cursor-pointer"
              />
              <span
                className="flex h-11 items-center justify-center rounded-lg border border-white/15 peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-orange-400"
                style={{ backgroundColor: hex, color: glyphColorFor(hex) }}
              >
                {value === hex && <span className="material-symbols-rounded" aria-hidden style={{ fontSize: 22 }}>check</span>}
              </span>
            </label>
          ))}
        </div>
      )}
    </div>
  );
}

/** Asks what the icon should show and has the box draw it. Closing it while it draws stops the drawing. */
export function ChangeIconDialog({ appId, appName, color, icon, onClose }: {
  appId: string;
  appName: string;
  color: string;
  icon: ReactNode;
  onClose: () => void;
}) {
  const { t } = useT();
  const titleId = useId();
  const panelRef = useModalDialog<HTMLDivElement>({ onClose });
  useMobileBack(usePhoneLayout(), onClose);
  const [prompt, setPrompt] = useState("");
  /** Null: the box picks the colour. */
  const [background, setBackground] = useState<string | null>(null);
  const [drawing, setDrawing] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);

  const submit = async () => {
    if (request.current || !prompt.trim()) return;
    const controller = new AbortController();
    request.current = controller;
    setDrawing(true);
    setFailure(null);
    const code = await drawCustomIcon({ id: appId, prompt, name: appName, color: background ?? undefined }, controller.signal);
    if (controller.signal.aborted) return;
    request.current = null;
    if (!code) return onClose();
    setDrawing(false);
    setFailure(FAILURE_KEYS[code] ?? "desktop.changeIcon.failed");
  };

  return (
    <div
      className="main-screen-scrim fixed inset-0 flex items-center justify-center bg-black/65"
      style={{ zIndex: DESKTOP_LAYERS.modal }}
      // A stray tap beside the dialog must not throw away a picture being drawn.
      onClick={drawing ? undefined : onClose}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-testid="change-icon-dialog"
        className="bg-[var(--bg-elevated)] border border-white/10 rounded-2xl shadow-2xl p-6 max-w-sm w-full mx-4 max-h-[calc(100dvh-2rem)] overflow-y-auto"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-4 mb-5">
          <div className="w-14 h-14 rounded-2xl shrink-0 flex items-center justify-center" style={{ backgroundColor: color }}>{icon}</div>
          <div className="min-w-0">
            <h3 id={titleId} className="text-lg font-semibold text-white">{t("desktop.changeIcon.change")}</h3>
            <p className="text-sm text-white/60 truncate">{appName}</p>
          </div>
        </div>
        <form onSubmit={(e) => { e.preventDefault(); void submit(); }}>
          <label className="block text-sm text-white/80">
            {t("desktop.changeIcon.label")}
            <input
              type="text"
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              readOnly={drawing}
              maxLength={MAX_ICON_PROMPT_CHARS}
              placeholder={t("desktop.changeIcon.placeholder")}
              autoComplete="off"
              data-testid="change-icon-prompt"
              className="mt-2 w-full px-3 py-2 rounded-lg text-base bg-white/5 border border-white/15 text-white placeholder:text-white/35 focus:outline-none focus:border-orange-400 read-only:opacity-60"
            />
          </label>
          <IconColorChoice value={background} locked={drawing} onChange={(next) => { if (!drawing) setBackground(next); }} />
          {drawing && (
            <p role="status" data-testid="change-icon-drawing" className="mt-3 text-sm text-white/70 flex items-center gap-2">
              <span className="material-symbols-rounded motion-safe:animate-spin" aria-hidden style={{ fontSize: 18 }}>progress_activity</span>
              {t("desktop.changeIcon.drawing")}
            </p>
          )}
          {failure && <p role="alert" data-testid="change-icon-failure" className="mt-3 text-sm text-red-300">{t(failure)}</p>}
          <div className="flex gap-3 mt-6">
            <button type="button" onClick={onClose} data-testid="change-icon-cancel" className="flex-1 px-4 py-2 rounded-lg text-sm font-medium bg-white/10 hover:bg-white/15 text-white transition-colors cursor-pointer">
              {t("cancel")}
            </button>
            <button type="submit" disabled={drawing || !prompt.trim()} data-testid="change-icon-generate" className="flex-1 px-4 py-2 rounded-lg text-sm font-medium bg-orange-500 hover:bg-orange-400 text-white transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-default">
              {t("desktop.changeIcon.generate")}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
