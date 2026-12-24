"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useT } from "./words";
import { browserErrorText, runBrowserAction, saveBrowserSetup } from "@/lib/browser-actions";
import StatusMessage from "@/components/StatusMessage";
import { BTN_PRIMARY, BTN_SECONDARY, CARD, FIELD } from "@/components/coding-agent-ui";

/**
 * Settings → Browser's pickers: WHICH browser opens on the box's screen, and
 * on WHICH session (profile) — ClawBox's own, a Chrome/Chromium profile found
 * in ~/.config, or a folder of the owner's.
 *
 * What it writes is the launch env file's keys (src/lib/desktop-browser-config.ts)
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

/** One row of GET /setup-api/browser/setup's `sessions` (src/lib/browser-choices.ts). */
export interface BrowserSessionView {
  path: string | null;
  dir: string;
  name: string;
  kind: "default" | "found" | "custom";
  usable: boolean;
  /** Google Chrome's default folder, where Chrome allows no remote debugging. */
  reason?: "chrome_default_profile";
  open: boolean;
  debugPort: number | null;
  inUse: boolean;
}

export interface BrowserChoicesView {
  browsers: BrowserChoiceView[];
  sessions?: BrowserSessionView[];
  cdpPort?: number;
  locked: { executable: boolean; profileDir: boolean; cdpPort: boolean };
  startedByClawbox: boolean;
  /**
   * Google Chrome: there, or whether Google builds it for this box at all.
   * `defaultInstall`: a new box's own Chrome install running, or why it left
   * the box on ClawBox's Chromium (src/lib/browser-default.ts).
   */
  chrome?: {
    installed: boolean;
    archSupported: boolean;
    arch: string;
    stepAvailable?: boolean;
    defaultInstall?: { outcome: "installing" | "failed" | "pending"; reason: string | null } | null;
  };
  /** ClawBox Vault's extension folder (when built) and whether the profile in use has it. */
  vault?: { extensionDir: string | null; extensionId: string | null; inProfile: boolean };
}

const ROW = "flex items-start gap-3 rounded-lg px-3 py-2.5 border border-white/[0.06] bg-black/20";
const PILL = "ml-2 inline-block rounded-full px-2 py-0.5 text-[10px] font-semibold align-middle";

/** `reloadKey`: a change lists the browsers again, keeping what the owner sees (a pick's restart offer). */
export default function BrowserPickers({ onChanged, reloadKey }: { onChanged: () => void; reloadKey?: string }) {
  const { t } = useT();
  const [data, setData] = useState<BrowserChoicesView | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // After a pick: it waits for the next start, and whether this browser is ClawBox's to restart.
  const [saved, setSaved] = useState<{ restartOffered: boolean; port: number | null } | null>(null);
  // The custom folder as typed; null until the owner touches the field.
  const [customDraft, setCustomDraft] = useState<string | null>(null);

  // Only the latest list is shown: an older one answering late never undoes a newer pick.
  const latestLoad = useRef(0);
  const load = useCallback(async () => {
    const id = ++latestLoad.current;
    try {
      const res = await fetch("/setup-api/browser/setup", { cache: "no-store" });
      const body = await res.json().catch(() => null) as BrowserChoicesView | null;
      if (id !== latestLoad.current) return;
      if (!res.ok || !body || !Array.isArray(body.browsers)) {
        setLoadFailed(true);
        return;
      }
      setLoadFailed(false);
      setData(body);
    } catch {
      if (id === latestLoad.current) setLoadFailed(true);
    }
  }, []);

  useEffect(() => { void load(); }, [load, reloadKey]);

  // While a new box's own Chrome install runs, read the list again until it
  // ends — Chrome landing comes before its selection — bounded (the job's own
  // limit is thirty minutes), stopped on unmount.
  const autoInstalling = data?.chrome?.defaultInstall?.outcome === "installing";
  useEffect(() => {
    if (!autoInstalling) return;
    let polls = 0;
    const timer = setInterval(() => {
      if (++polls > 360) clearInterval(timer);
      else void load();
    }, 5000);
    return () => clearInterval(timer);
  }, [autoInstalling, load]);

  const pick = async (patch: { executable?: string | null; profileDir?: string | null }, key: string) => {
    setBusy(key);
    setError(null);
    const result = await saveBrowserSetup(patch);
    setBusy(null);
    if (!result.ok) {
      setError(browserErrorText(t, result, "browser.settings.saveFailed"));
      return;
    }
    // The port a session brought with it: the one its open browser answers on.
    const port = patch.profileDir && typeof result.portTaken === "number" ? result.portTaken : null;
    setSaved({ restartOffered: result.restartOffered === true, port });
    if (patch.profileDir !== undefined) setCustomDraft(null);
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

  const installChrome = async () => {
    setBusy("install-chrome");
    setError(null);
    const result = await runBrowserAction("install-chrome");
    setBusy(null);
    if (!result.ok) {
      setError(browserErrorText(t, result, "browser.picker.chromeInstallFailed"));
      return;
    }
    await load();
    onChanged();
  };

  if (!data) {
    return loadFailed ? <StatusMessage type="error" message={t("browser.picker.loadFailed")} /> : null;
  }

  const lockedBrowser = data.locked.executable;
  const lockedSession = data.locked.profileDir;
  const sessions = data.sessions ?? [];
  const custom = sessions.find((x) => x.kind === "custom");
  const customValue = customDraft ?? custom?.dir ?? "";
  const inUseSession = sessions.find((x) => x.inUse);
  // Branded Chrome ignores --load-extension: the vault's folder goes in by hand, once.
  const brandedInUse = data.browsers.some((b) => b.inUse && b.branded);
  const vaultByHand = brandedInUse && !!data.vault?.extensionDir && !data.vault.inProfile;
  // A new box's own Chrome install: running, or why the box is still on ClawBox's Chromium.
  const defaultInstall = data.chrome?.defaultInstall ?? null;
  const chromeAutoInstalling = defaultInstall?.outcome === "installing" && !data.chrome?.installed;
  const chromeAutoFailed = !!defaultInstall && defaultInstall.outcome !== "installing"
    && data.browsers.some((b) => b.path === null && b.inUse);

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
        {vaultByHand && (
          <div className="mt-3 rounded-lg border border-white/[0.06] bg-black/20 px-3 py-2.5" data-testid="browser-picker-vault-by-hand">
            <p className="text-[11px] font-medium text-[var(--text-secondary)]">{t("browser.picker.vaultByHandTitle")}</p>
            <ol className="mt-1 list-decimal pl-4 text-[11px] leading-relaxed text-[var(--text-muted)] space-y-0.5">
              <li>{t("browser.picker.vaultStep1")}</li>
              <li>{t("browser.picker.vaultStep2")}</li>
              <li>
                {t("browser.picker.vaultStep3")}
                <span className="block font-mono break-all text-[var(--text-secondary)]">{data.vault!.extensionDir}</span>
              </li>
            </ol>
            <p className="mt-1 text-[11px] leading-relaxed text-[var(--text-muted)]">{t("browser.picker.vaultPinned")}</p>
          </div>
        )}
        {brandedInUse && data.vault?.inProfile && (
          <p className="mt-3 text-[11px] leading-relaxed text-[var(--text-muted)]" data-testid="browser-picker-vault-loaded">{t("browser.picker.vaultLoaded")}</p>
        )}
        {chromeAutoFailed && (
          <p className="mt-3 text-[11px] leading-relaxed text-amber-400" data-testid="browser-picker-chrome-default-failed">
            {t("browser.picker.chromeAutoFailed", { reason: defaultInstall?.reason ?? t("browser.picker.chromeInstallFailed") })}
          </p>
        )}
        {/* Google Chrome, when it is not there: installed from Google's own
            repository by install.sh's step, where Google builds it. */}
        {data.chrome && !data.chrome.installed && (
          <div className="mt-4 flex items-start justify-between gap-4 border-t border-[var(--border-subtle)] pt-4" data-testid="browser-picker-chrome">
            <div className="min-w-0">
              <p className="text-xs font-medium text-[var(--text-secondary)]">{t("browser.picker.chromeMissing")}</p>
              <p className="mt-1 text-[11px] leading-relaxed text-[var(--text-muted)]">
                {!data.chrome.archSupported
                  ? t("browser.picker.chromeNoBuildArch", { arch: data.chrome.arch })
                  : data.chrome.stepAvailable === false ? t("browser.picker.chromeStepMissing")
                    : chromeAutoInstalling ? t("browser.picker.chromeAutoInstalling") : t("browser.picker.chromeInstallHint")}
              </p>
            </div>
            {data.chrome.archSupported && data.chrome.stepAvailable !== false && !chromeAutoInstalling && (
              <button
                type="button"
                className={BTN_PRIMARY}
                onClick={() => void installChrome()}
                disabled={busy !== null}
                data-testid="browser-picker-install-chrome"
              >
                {busy === "install-chrome" ? t("browser.picker.chromeInstalling") : t("browser.picker.chromeInstall")}
              </button>
            )}
          </div>
        )}
      </div>

      {sessions.length > 0 && (
        <div className={CARD} data-testid="browser-session-picker">
          <h3 className="text-xs font-semibold text-[var(--text-primary)]">{t("browser.picker.sessionTitle")}</h3>
          <p className="mt-1 text-[11px] leading-relaxed text-[var(--text-muted)]">{t("browser.picker.sessionHint")}</p>
          {lockedSession && (
            <p className="mt-2 text-[11px] leading-relaxed text-amber-400" data-testid="browser-session-locked">
              {t("browser.picker.locked", { key: "CLAWBOX_BROWSER_PROFILE_DIR" })}
            </p>
          )}
          {!lockedSession && data.locked.cdpPort && (
            <p className="mt-2 text-[11px] leading-relaxed text-amber-400" data-testid="browser-session-port-locked">
              {t("browser.picker.portLocked", { key: "CLAWBOX_BROWSER_CDP_PORT" })}
            </p>
          )}
          <div className="mt-3 space-y-2" role="radiogroup" aria-label={t("browser.picker.sessionTitle")}>
            {sessions.filter((x) => x.kind !== "custom").map((x) => {
              const id = x.path ?? "default";
              const pickable = x.usable && !lockedSession && busy === null;
              return (
                <label key={id} className={`${ROW} ${x.usable && !lockedSession ? "cursor-pointer" : "opacity-60"}`} data-testid={`browser-session-${x.kind === "default" ? "default" : x.name}`}>
                  <input
                    type="radio"
                    name="browser-session"
                    className="mt-0.5 accent-[var(--coral-bright)]"
                    checked={x.inUse}
                    disabled={!pickable}
                    onChange={() => void pick({ profileDir: x.path }, `session:${id}`)}
                  />
                  <span className="min-w-0 flex-1">
                    <span className="text-xs font-medium text-[var(--text-primary)]">{x.kind === "default" ? t("browser.picker.sessionOwn") : x.name}</span>
                    {x.kind === "default" && <span className={`${PILL} bg-white/10 text-[var(--text-secondary)]`}>{t("browser.picker.default")}</span>}
                    {x.inUse && <span className={`${PILL} bg-[var(--coral-bright)]/20 text-[var(--coral-bright)]`}>{t("browser.picker.inUse")}</span>}
                    <span className="block text-[11px] text-[var(--text-muted)]">
                      {x.open
                        ? x.debugPort !== null ? t("browser.picker.sessionOpenDebug", { port: x.debugPort }) : t("browser.picker.sessionOpen")
                        : t("browser.picker.sessionClosed")}
                    </span>
                    <span className="block font-mono text-[11px] text-[var(--text-muted)] truncate" title={x.dir}>{x.dir}</span>
                    {!x.usable && (
                      <span className="block text-[11px] text-amber-400" data-testid={x.reason ? `browser-session-reason-${x.reason}` : undefined}>
                        {x.reason === "chrome_default_profile" ? t("browser.picker.chromeDefaultProfile") : t("browser.picker.sessionUnusable")}
                      </span>
                    )}
                  </span>
                  {busy === `session:${id}` && (
                    <span className="material-symbols-rounded motion-safe:animate-spin text-[var(--text-muted)]" style={{ fontSize: 16 }} aria-hidden="true">progress_activity</span>
                  )}
                </label>
              );
            })}

            {/* A folder of the owner's: typed, then saved — never on each keystroke. */}
            <div className={ROW} data-testid="browser-session-custom">
              <input
                type="radio"
                name="browser-session"
                aria-label={t("browser.picker.sessionCustom")}
                className="mt-0.5 accent-[var(--coral-bright)]"
                checked={!!custom?.inUse}
                disabled={lockedSession || busy !== null || customValue.trim() === ""}
                onChange={() => void pick({ profileDir: customValue }, "session:custom")}
              />
              <div className="min-w-0 flex-1">
                <label htmlFor="browser-session-custom-path" className="text-xs font-medium text-[var(--text-primary)]">{t("browser.picker.sessionCustom")}</label>
                {custom?.inUse && <span className={`${PILL} bg-[var(--coral-bright)]/20 text-[var(--coral-bright)]`}>{t("browser.picker.inUse")}</span>}
                {custom && (
                  <span className="block text-[11px] text-[var(--text-muted)]">
                    {custom.open
                      ? custom.debugPort !== null ? t("browser.picker.sessionOpenDebug", { port: custom.debugPort }) : t("browser.picker.sessionOpen")
                      : t("browser.picker.sessionClosed")}
                  </span>
                )}
                {/* A folder saved before Chrome's default was refused (a link to it, or one Chrome has not made yet). */}
                {custom?.reason === "chrome_default_profile" && (
                  <span className="block text-[11px] text-amber-400" data-testid="browser-session-reason-chrome_default_profile">{t("browser.picker.chromeDefaultProfile")}</span>
                )}
                <div className="mt-1.5 flex items-center gap-2">
                  <input
                    id="browser-session-custom-path"
                    type="text"
                    spellCheck={false}
                    autoComplete="off"
                    value={customValue}
                    onChange={(e) => setCustomDraft(e.target.value)}
                    onKeyDown={(e) => { if (e.key === "Enter" && busy === null && customValue.trim() !== "") void pick({ profileDir: customValue }, "session:custom"); }}
                    placeholder="~/.config/my-browser-profile"
                    disabled={lockedSession || busy !== null}
                    data-testid="browser-session-custom-path"
                    className={`flex-1 min-w-0 font-mono text-base sm:text-xs ${FIELD}`}
                  />
                  <button
                    type="button"
                    className={BTN_SECONDARY}
                    onClick={() => void pick({ profileDir: customValue }, "session:custom")}
                    disabled={lockedSession || busy !== null || customValue.trim() === "" || (custom?.inUse && customValue === custom.dir)}
                    data-testid="browser-session-custom-save"
                  >
                    {busy === "session:custom" ? t("browser.settings.saving") : t("browser.picker.sessionCustomSave")}
                  </button>
                </div>
                <p className="mt-1 text-[11px] leading-relaxed text-[var(--text-muted)]">{t("browser.picker.sessionCustomHint")}</p>
              </div>
            </div>
          </div>
          {inUseSession && inUseSession.kind !== "default" && inUseSession.open && inUseSession.debugPort === null && (
            <p className="mt-3 text-[11px] leading-relaxed text-amber-400" data-testid="browser-session-open-hint">{t("browser.picker.sessionOpenHint")}</p>
          )}
        </div>
      )}

      {saved && (
        <div className={`${CARD} flex items-start justify-between gap-4`} role="status" data-testid="browser-picker-saved">
          <p className="text-[11px] leading-relaxed text-[var(--text-secondary)]">
            {t("browser.picker.appliesNextStart")}
            {saved.port !== null && <> {t("browser.picker.sessionPortTaken", { port: saved.port })}</>}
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
