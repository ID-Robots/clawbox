"use client";

import { useCallback, useEffect, useState } from "react";
import { useT } from "@/lib/i18n";
import { browserErrorText, runBrowserAction, saveBrowserSetup } from "@/lib/browser-actions";
import StatusMessage from "./StatusMessage";
import { BTN_SECONDARY, CARD } from "./coding-agent-ui";

/**
 * Settings → Browser's pickers: WHICH browser opens on the box's screen.
 *
 * What it writes is the launch env file's key (src/lib/desktop-browser-config.ts)
 * through `/setup-api/browser/setup`, which takes only a browser its own GET
 * listed. A pick applies at the browser's NEXT start — the panel says so — and
 * a restart is offered only when the running browser is one ClawBox's unit
 * started: one the owner opened themselves is never closed from here.
 */

/** One row of GET /setup-api/browser/setup's `browsers` (src/lib/browser-choices.ts). */
export interface BrowserChoiceView {
  path: string | null;
  label: string | null;
  binary: string | null;
  version: string | null;
  usable: boolean;
  reason?: "snap" | "missing";
  branded: boolean;
  inUse: boolean;
}

export interface BrowserChoicesView {
  browsers: BrowserChoiceView[];
  locked: { executable: boolean; profileDir: boolean; cdpPort: boolean };
  startedByClawbox: boolean;
}

const ROW = "flex items-start gap-3 rounded-lg px-3 py-2.5 border border-white/[0.06] bg-black/20";
const PILL = "ml-2 inline-block rounded-full px-2 py-0.5 text-[10px] font-semibold align-middle";

export default function BrowserPickers({ onChanged }: { onChanged: () => void }) {
  const { t } = useT();
  const [data, setData] = useState<BrowserChoicesView | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // After a pick: it waits for the next start, and whether this browser is ClawBox's to restart.
  const [saved, setSaved] = useState<{ restartOffered: boolean } | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await fetch("/setup-api/browser/setup", { cache: "no-store" });
      const body = await res.json().catch(() => null) as BrowserChoicesView | null;
      if (!res.ok || !body || !Array.isArray(body.browsers)) {
        setLoadFailed(true);
        return;
      }
      setLoadFailed(false);
      setData(body);
    } catch {
      setLoadFailed(true);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const pick = async (patch: { executable?: string | null }, key: string) => {
    setBusy(key);
    setError(null);
    const result = await saveBrowserSetup(patch);
    setBusy(null);
    if (!result.ok) {
      setError(browserErrorText(t, result, "browser.settings.saveFailed"));
      return;
    }
    setSaved({ restartOffered: result.restartOffered === true });
    await load();
    onChanged();
  };

  const restart = async () => {
    setBusy("restart");
    setError(null);
    const result = await runBrowserAction("restart-browser");
    setBusy(null);
    if (!result.ok) {
      setError(browserErrorText(t, result));
      return;
    }
    setSaved(null);
    await load();
    onChanged();
  };

  if (!data) {
    return loadFailed ? <StatusMessage type="error" message={t("browser.picker.loadFailed")} /> : null;
  }

  const lockedBrowser = data.locked.executable;

  return (
    <div className="space-y-5" data-testid="browser-pickers">
      <div className={CARD} data-testid="browser-picker">
        <h3 className="text-xs font-semibold text-[var(--text-primary)]">{t("browser.picker.title")}</h3>
        <p className="mt-1 text-[11px] leading-relaxed text-[var(--text-muted)]">{t("browser.picker.hint")}</p>
        {lockedBrowser && (
          <p className="mt-2 text-[11px] leading-relaxed text-amber-400" data-testid="browser-picker-locked">
            {t("browser.picker.locked", { key: "CLAWBOX_BROWSER_EXECUTABLE" })}
          </p>
        )}
        <div className="mt-3 space-y-2" role="radiogroup" aria-label={t("browser.picker.title")}>
          {data.browsers.map((b) => {
            const id = b.path ?? "default";
            const name = b.path === null ? t("browser.picker.clawboxChromium") : b.label ?? t("browser.picker.configured");
            return (
              <label key={id} className={`${ROW} ${b.usable && !lockedBrowser ? "cursor-pointer" : "opacity-60"}`} data-testid={`browser-choice-${id}`}>
                <input
                  type="radio"
                  name="browser-choice"
                  className="mt-0.5 accent-[var(--coral-bright)]"
                  checked={b.inUse}
                  disabled={!b.usable || lockedBrowser || busy !== null}
                  onChange={() => void pick({ executable: b.path }, `browser:${id}`)}
                />
                <span className="min-w-0 flex-1">
                  <span className="text-xs font-medium text-[var(--text-primary)]">{name}</span>
                  {b.path === null && <span className={`${PILL} bg-white/10 text-[var(--text-secondary)]`}>{t("browser.picker.default")}</span>}
                  {b.inUse && <span className={`${PILL} bg-[var(--coral-bright)]/20 text-[var(--coral-bright)]`}>{t("browser.picker.inUse")}</span>}
                  {b.version && <span className="block text-[11px] text-[var(--text-muted)]">{b.version}</span>}
                  {b.binary && <span className="block font-mono text-[11px] text-[var(--text-muted)] truncate" title={b.binary}>{b.binary}</span>}
                  {b.reason === "snap" && <span className="block text-[11px] text-amber-400">{t("browser.picker.snapUnusable")}</span>}
                  {b.reason === "missing" && <span className="block text-[11px] text-amber-400">{t("browser.picker.missing")}</span>}
                </span>
                {busy === `browser:${id}` && (
                  <span className="material-symbols-rounded motion-safe:animate-spin text-[var(--text-muted)]" style={{ fontSize: 16 }} aria-hidden="true">progress_activity</span>
                )}
              </label>
            );
          })}
        </div>
      </div>

      {saved && (
        <div className={`${CARD} flex items-start justify-between gap-4`} role="status" data-testid="browser-picker-saved">
          <p className="text-[11px] leading-relaxed text-[var(--text-secondary)]">
            {t("browser.picker.appliesNextStart")}
          </p>
          {saved.restartOffered && (
            <button type="button" className={BTN_SECONDARY} onClick={() => void restart()} disabled={busy !== null} data-testid="browser-picker-restart">
              {busy === "restart" ? t("browser.picker.restarting") : t("browser.picker.restartNow")}
            </button>
          )}
        </div>
      )}

      {error && <StatusMessage type="error" message={error} />}
    </div>
  );
}
