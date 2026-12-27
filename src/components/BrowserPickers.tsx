"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useT } from "@/lib/i18n";
import { browserErrorText, runBrowserAction, saveBrowserSetup } from "@/lib/browser-actions";
import { Button, Field, Fold, Icon, Note, Row, Section, Tag } from "./kit";
import "./browser/browser.css";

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

type Picked = "browser" | "session";

/** One radio of a list whose rows say more than a word: a kit pick with tags beside the name and lines under it. */
function Choice({ group, name, tags, lines, testId, pickable, checked, offered, spinning, where, onPick }: { group: string; name: string; tags: ReactNode; lines: ReactNode; testId: string; /** Not greyed: it could be picked now or after this save. */ offered: boolean; pickable: boolean; checked: boolean; spinning: boolean; where?: string; onPick: () => void }) {
  return (
    <label className="k-pick" data-off={offered ? undefined : ""} data-testid={testId} title={where}>
      <input type="radio" name={group} checked={checked} disabled={!pickable} onChange={onPick} />
      <span className="k-row-text"><span className="k-row-label">{name}<span className="br-tags">{tags}</span></span><span className="k-row-help">{lines}</span></span>
      {spinning && <Icon name="" spin />}
    </label>
  );
}

/** `reloadKey`: a change lists the browsers again, keeping what the owner sees (a pick's restart offer). */
export default function BrowserPickers({ onChanged, reloadKey }: { onChanged: () => void; reloadKey?: string }) {
  const { t } = useT();
  const [data, setData] = useState<BrowserChoicesView | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  // Said under the list it is about: the sessions are folded, and a page's end is far from either.
  const [error, setError] = useState<{ at: Picked; says: string } | null>(null);
  // After a pick: it waits for the next start, and whether this browser is ClawBox's to restart.
  const [saved, setSaved] = useState<{ at: Picked; restartOffered: boolean; port: number | null } | null>(null);
  /** Folded until the owner opens it, unless the profile in use has something to say. */
  const [sessionsOpen, setSessionsOpen] = useState<boolean | null>(null);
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

  useEffect(() => { void (async () => { await load(); })(); }, [load, reloadKey]);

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
    const at: Picked = patch.profileDir !== undefined ? "session" : "browser";
    if (!result.ok) {
      setError({ at, says: browserErrorText(t, result, "browser.settings.saveFailed") });
      return;
    }
    // The port a session brought with it: the one its open browser answers on.
    const port = patch.profileDir && typeof result.portTaken === "number" ? result.portTaken : null;
    setSaved({ at, restartOffered: result.restartOffered === true, port });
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
      setError({ at: saved?.at ?? "browser", says: browserErrorText(t, result) });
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
      setError({ at: "browser", says: browserErrorText(t, result, "browser.picker.chromeInstallFailed") });
      return;
    }
    await load();
    onChanged();
  };

  if (!data) {
    return loadFailed ? <Note tone="bad" title={t("browser.picker.loadFailed")} action={<Button small icon="refresh" onClick={() => { setLoadFailed(false); void load(); }} testId="browser-pickers-retry">{t("browser.picker.tryAgain")}</Button>} /> : null;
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

  /** Two programs of one name are told apart by where they are; otherwise the path is under "For the technically minded". */
  const twin = (b: BrowserChoiceView) => data.browsers.filter((other) => other.label === b.label).length > 1;
  const usual = <Tag>{t("browser.picker.default")}</Tag>;
  const openWords = (x: BrowserSessionView) => (x.open ? x.debugPort !== null ? t("browser.picker.sessionOpenDebug", { port: x.debugPort }) : t("browser.picker.sessionOpen") : t("browser.picker.sessionClosed"));
  const sessionName = (x: BrowserSessionView) => (x.kind === "default" ? t("browser.picker.sessionOwn") : x.kind === "custom" ? t("browser.picker.sessionCustom") : x.name);
  /** This profile is open in a browser the assistant cannot reach: Open would do nothing until it is closed. */
  const stuck = !!inUseSession && inUseSession.kind !== "default" && inUseSession.open && inUseSession.debugPort === null;
  const answer = (at: Picked) => (
    <>
      {saved?.at === at && (
        <Note tone="good" title={t("browser.picker.appliesNextStart")} testId="browser-picker-saved" action={saved.restartOffered && <Button small onClick={() => void restart()} disabled={busy !== null} busy={busy === "restart"} testId="browser-picker-restart">{t(busy === "restart" ? "browser.picker.restarting" : "browser.picker.restartNow")}</Button>}>
          {saved.port !== null ? t("browser.picker.sessionPortTaken", { port: saved.port }) : undefined}
        </Note>
      )}
      {error?.at === at && <Note tone="bad" title={error.says} testId="browser-picker-refused" />}
    </>
  );

  return (
    <div className="br-pickers" data-testid="browser-pickers">
      <Section title={t("browser.picker.title")} about={t("browser.picker.hint")} testId="browser-picker">
        {lockedBrowser && <p className="br-line" data-tone="warn" data-testid="browser-picker-locked">{t("browser.picker.locked", { key: "CLAWBOX_BROWSER_EXECUTABLE" })}</p>}
        <div role="radiogroup" aria-label={t("browser.picker.title")}>
          {data.browsers.map((b) => {
            const id = b.path ?? "default";
            return (
              <Choice
                key={id} group="browser-choice" testId={`browser-choice-${id}`} name={b.path === null ? t("browser.picker.clawboxChromium") : b.label ?? t("browser.picker.configured")}
                tags={b.path === null && usual} where={b.binary ?? undefined} checked={b.inUse} offered={b.usable && !lockedBrowser} pickable={b.usable && !lockedBrowser && busy === null} spinning={busy === `browser:${id}`}
                onPick={() => void pick({ executable: b.path }, `browser:${id}`)}
                lines={(
                  <>
                    {b.version}
                    {b.binary && (twin(b) || !b.usable) && <span className="br-path">{b.binary}</span>}
                    {b.reason === "snap" && <span className="br-why">{t("browser.picker.snapUnusable")}</span>}
                    {b.reason === "missing" && <span className="br-why">{t("browser.picker.missing")}</span>}
                  </>
                )}
              />
            );
          })}
        </div>
        {/* Google Chrome, when it is not there: installed from Google's own
            repository by install.sh's step, where Google builds it. */}
        {data.chrome && !data.chrome.installed && (
          <Row
            label={t("browser.picker.chromeMissing")} testId="browser-picker-chrome" wrap
            help={!data.chrome.archSupported
              ? t("browser.picker.chromeNoBuildArch", { arch: data.chrome.arch })
              : data.chrome.stepAvailable === false ? t("browser.picker.chromeStepMissing")
                : chromeAutoInstalling ? t("browser.picker.chromeAutoInstalling") : t("browser.picker.chromeInstallHint")}
          >
            {data.chrome.archSupported && data.chrome.stepAvailable !== false && !chromeAutoInstalling && (
              <Button onClick={() => void installChrome()} disabled={busy !== null} busy={busy === "install-chrome"} testId="browser-picker-install-chrome">{t(busy === "install-chrome" ? "browser.picker.chromeInstalling" : "browser.picker.chromeInstall")}</Button>
            )}
          </Row>
        )}
      </Section>
      {answer("browser")}
      {chromeAutoFailed && <Note tone="warn" title={t("browser.picker.chromeAutoFailed", { reason: defaultInstall?.reason ?? t("browser.picker.chromeInstallFailed") })} testId="browser-picker-chrome-default-failed" live={false} />}
      {vaultByHand && (
        <Note title={t("browser.picker.vaultByHandTitle")} icon="extension" testId="browser-picker-vault-by-hand" live={false}>
          <ol className="br-steps">
            <li>{t("browser.picker.vaultStep1")}</li>
            <li>{t("browser.picker.vaultStep2")}</li>
            <li>{t("browser.picker.vaultStep3")}<span className="br-path">{data.vault!.extensionDir}</span></li>
          </ol>
          {t("browser.picker.vaultPinned")}
        </Note>
      )}
      {brandedInUse && data.vault?.inProfile && <p className="k-help" data-testid="browser-picker-vault-loaded">{t("browser.picker.vaultLoaded")}</p>}

      {sessions.length > 0 && (
        <Fold title={t("browser.picker.sessionTitle")} about={inUseSession ? sessionName(inUseSession) : undefined} icon="account_circle" open={sessionsOpen ?? stuck} onToggle={setSessionsOpen} testId="browser-session-picker" buttonTestId="browser-session-fold">
          <p className="br-line">{t("browser.picker.sessionHint")}</p>
          {lockedSession && <p className="br-line" data-tone="warn" data-testid="browser-session-locked">{t("browser.picker.locked", { key: "CLAWBOX_BROWSER_PROFILE_DIR" })}</p>}
          {!lockedSession && data.locked.cdpPort && <p className="br-line" data-tone="warn" data-testid="browser-session-port-locked">{t("browser.picker.portLocked", { key: "CLAWBOX_BROWSER_CDP_PORT" })}</p>}
          <div role="radiogroup" aria-label={t("browser.picker.sessionTitle")}>
            {sessions.filter((x) => x.kind !== "custom").map((x) => {
              const id = x.path ?? "default";
              return (
                <Choice
                  key={id} group="browser-session" testId={`browser-session-${x.kind === "default" ? "default" : x.name}`} name={sessionName(x)} tags={x.kind === "default" && usual}
                  checked={x.inUse} offered={x.usable && !lockedSession} pickable={x.usable && !lockedSession && busy === null} spinning={busy === `session:${id}`} onPick={() => void pick({ profileDir: x.path }, `session:${id}`)}
                  lines={(
                    <>
                      {openWords(x)}
                      <span className="br-path">{x.dir}</span>
                      {!x.usable && <span className="br-why" data-testid={x.reason ? `browser-session-reason-${x.reason}` : undefined}>{t(x.reason === "chrome_default_profile" ? "browser.picker.chromeDefaultProfile" : "browser.picker.sessionUnusable")}</span>}
                    </>
                  )}
                />
              );
            })}

            {/* A folder of the owner's: typed, then saved — never on each keystroke. */}
            <div data-testid="browser-session-custom">
              <Choice
                group="browser-session" testId="browser-session-custom-pick" name={t("browser.picker.sessionCustom")} tags={null} checked={!!custom?.inUse} offered={!lockedSession} pickable={!lockedSession && busy === null && customValue.trim() !== ""} spinning={busy === "session:custom"}
                onPick={() => void pick({ profileDir: customValue }, "session:custom")}
                lines={(
                  <>
                    {custom && openWords(custom)}
                    {/* A folder saved before Chrome's default was refused (a link to it, or one Chrome has not made yet). */}
                    {custom?.reason === "chrome_default_profile" && <span className="br-why" data-testid="browser-session-reason-chrome_default_profile">{t("browser.picker.chromeDefaultProfile")}</span>}
                  </>
                )}
              />
              <div className="br-own k-join">
                <Field
                  label={t("browser.picker.sessionCustom")} quiet type="text" spellCheck={false} autoComplete="off" value={customValue} placeholder="~/.config/my-browser-profile" disabled={lockedSession || busy !== null} help={t("browser.picker.sessionCustomHint")} testId="browser-session-custom-path"
                  onChange={(e) => setCustomDraft(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter" && busy === null && customValue.trim() !== "") void pick({ profileDir: customValue }, "session:custom"); }}
                />
                <Button onClick={() => void pick({ profileDir: customValue }, "session:custom")} disabled={lockedSession || busy !== null || customValue.trim() === "" || (custom?.inUse && customValue === custom.dir)} busy={busy === "session:custom"} testId="browser-session-custom-save">{t(busy === "session:custom" ? "browser.settings.saving" : "browser.picker.sessionCustomSave")}</Button>
              </div>
            </div>
          </div>
          {stuck && <p className="br-line" data-tone="warn" data-testid="browser-session-open-hint">{t("browser.picker.sessionOpenHint")}</p>}
          <div className="br-answer">{answer("session")}</div>
        </Fold>
      )}
    </div>
  );
}
