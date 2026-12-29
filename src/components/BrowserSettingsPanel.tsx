"use client";

import { useState } from "react";
import { useT } from "@/lib/i18n";
import { browserErrorText, saveBrowserSetup, type BrowserAction } from "@/lib/browser-actions";
import BrowserPickers from "./BrowserPickers";
import VncResolutionSetting from "./VncResolutionSetting";
import { Button, Field, Fold, Note, PageHeader, Row, Section, Status, Switch } from "./kit";
import "./browser/browser.css";

/**
 * The Browser app's embedded settings page — everything the owner DECIDES
 * about the desktop browser, on the far side of the app's Settings button.
 *
 * What is decided often comes first (the page it starts on, whether it opens by
 * itself, whether the assistant may use it, which browser it is); the screen it
 * is drawn on and the program's own details are folded under them.
 *
 * Nothing here is invented: every control writes a route that already existed
 * or one this flow added, and the panel renders the status the APP polled
 * rather than starting a second poll of its own, so the strip and this page
 * can never disagree about whether the browser is running.
 */

/** The wire shape of GET /setup-api/browser/manage — the one definition the
 *  app, this page and the wizard all read, so the three cannot drift. */
export interface BrowserStatus {
  chromium: {
    installed: boolean;
    path?: string;
    version?: string;
    /**
     * False when the only Chromium on the box is the snap build, which
     * clawbox-browser.service cannot start. "Installed" alone was never
     * enough to promise the owner a window.
     */
    serviceSafe?: boolean;
  };
  browser: {
    running: boolean;
    pid?: number;
    cdpReady?: boolean;
    /**
     * The agent's own headless browser owns the CDP port and no desktop
     * browser window exists. A distinct state with its own words — the panel
     * used to render this as "Chromium is running on the desktop" (TASK-515).
     */
    agentBrowsing?: boolean;
    /** A browser that is not the assistant's — a person's — holds the CDP port. */
    portTaken?: boolean;
    /**
     * The browser is the owner's own and they started it, not ClawBox: Close
     * would leave it open, so the app offers Open (which brings it forward).
     */
    external?: boolean;
    /** Open on the owner's profile, but never started with the CDP port: not "starting". */
    noRemoteDebugging?: boolean;
    /**
     * The box's one browser, shared with the assistant and kept running
     * (src/lib/shared-browser.ts): there is no Close, only Open.
     */
    shared?: boolean;
  };
  /** False only where the owner chose a separate, hidden assistant browser. */
  sharedWithAssistant?: boolean;
  /** Where the assistant's old, separate profile is kept, when its sign-ins did not come along. */
  legacyAgentProfile?: string | null;
  enabled: boolean;
  /**
   * True when this edition has no integration switch because the link is
   * permanent — Hermes drives the desktop browser through the ClawBox
   * browser_* tools, which it is given at every boot. The route decides this
   * (see integrationIsAlwaysOn there); the client only renders it, so a device
   * and its UI can never disagree about whether a button should exist.
   */
  alwaysOn?: boolean;
  cdpPort?: number;
  /** The configured profile directory (src/lib/desktop-browser-config.ts). */
  profileDir?: string;
  /** False when that profile is the owner's own rather than ClawBox's. */
  ownProfile?: boolean;
  /** False only while the owner still has the setup wizard in front of them. */
  setupComplete?: boolean;
  /** Whether opening this app opens Chromium. */
  autoOpen?: boolean;
  /** Where a freshly started Chromium lands. */
  startUrl?: string;
}

export default function BrowserSettingsPanel({
  status,
  harnessLabel,
  actionLoading,
  onAction,
  onChanged,
  onOpenVnc,
  onShowWizard,
}: {
  status: BrowserStatus | null;
  harnessLabel: string;
  /** The manage action in flight, if any — the app owns that spinner. */
  actionLoading: BrowserAction | null;
  onAction: (action: BrowserAction) => void;
  /** Re-read the manage status after a write to the settings route. */
  onChanged: () => void;
  onOpenVnc: () => void;
  /** Put the wizard back in front of the owner, from the app's home face. */
  onShowWizard: () => void;
}) {
  const { t } = useT();
  const [busy, setBusy] = useState<string | null>(null);
  /** Why the last change was refused, said beside what was changed. */
  const [error, setError] = useState<{ at: string; says: string } | null>(null);
  // A draft, so typing does not fight the status the app keeps re-reading:
  // null means "nothing typed yet", and the field falls through to the
  // device's value until the owner touches it.
  const [urlDraft, setUrlDraft] = useState<string | null>(null);
  const urlValue = urlDraft ?? status?.startUrl ?? "";

  const save = async (patch: { setupComplete?: boolean; autoOpen?: boolean; startUrl?: string | null }, key: string) => {
    setBusy(key);
    setError(null);
    const result = await saveBrowserSetup(patch);
    setBusy(null);
    if (!result.ok) {
      setError({ at: key, says: browserErrorText(t, result, "browser.settings.saveFailed") });
      return false;
    }
    onChanged();
    return true;
  };

  const chromium = status?.chromium;
  const serviceSafe = chromium?.serviceSafe !== false;
  const alwaysOn = status?.alwaysOn ?? false;
  const isEnabled = status?.enabled ?? false;
  const running = status?.browser?.running ?? false;
  const shared = status?.sharedWithAssistant ?? false;
  const closable = running && !status?.browser?.external && !status?.browser?.shared;
  const busyAnywhere = busy !== null || actionLoading !== null;

  const saveStart = () => void save({ startUrl: urlValue }, "startUrl");
  const refused = (...keys: string[]) => error && keys.includes(error.at) && <Note tone="bad" title={error.says} testId="browser-settings-refused" />;

  return (
    <div className="br-settings" data-testid="browser-settings-panel">
      <PageHeader title={t("browser.settings.title")} about={shared ? <span data-testid="browser-settings-shared">{t("browser.settings.sharedHint")}</span> : undefined} />

      {/* A browser that is not there, or that a system service cannot start, comes before every choice about it. */}
      {status && (!chromium?.installed || !serviceSafe) && (
        <Note
          tone="warn" title={t(chromium?.installed ? "browser.cannotTitle" : "browser.noneTitle")} testId={chromium?.installed ? "browser-settings-snap-warning" : "browser-settings-none"}
          action={<Button kind="main" icon="download" onClick={() => onAction("install-chromium")} disabled={busyAnywhere} busy={actionLoading === "install-chromium"} testId="browser-settings-install">{actionLoading === "install-chromium" ? t("browser.installing") : t("browser.installChromium")}</Button>}
        >
          {t(chromium?.installed ? "browser.errorNotServiceSafe" : "browser.chromiumRequired")}
          {actionLoading === "install-chromium" && <> {t("browser.setup.installSlow")}</>}
        </Note>
      )}

      {/* ── The window itself: open or not, where it starts, and whether it opens by itself. ── */}
      <Section title={t("browser.desktopBrowser")}>
        <Row label={t("browser.settings.nowLabel")} help={<Status tone={running ? "good" : undefined}>{t(running ? "browser.isOpen" : "browser.settings.notRunning")}</Status>} wrap>
          {/* A browser the owner started themselves is not ClawBox's to close
              (the route refuses): Open brings it forward instead. */}
          <Button onClick={() => onAction(closable ? "close-browser" : "open-browser")} disabled={busyAnywhere || !isEnabled || !chromium?.installed} busy={actionLoading === "open-browser" || actionLoading === "close-browser"} testId="browser-settings-power">
            {actionLoading === "open-browser" ? t("browser.opening") : actionLoading === "close-browser" ? t("browser.closing") : t(closable ? "browser.closeBrowser" : running ? "browser.bringForward" : "browser.openBrowser")}
          </Button>
        </Row>
        {/* ── Where a freshly started Chromium lands. ── */}
        <Row label={t("browser.settings.startUrlLabel")} help={t("browser.settings.startUrlHint")} stack>
          <div className="k-join">
            <Field
              label={t("browser.settings.startUrlLabel")} quiet type="url" inputMode="url" spellCheck={false} value={urlValue} placeholder="about:blank" testId="browser-settings-start-url"
              onChange={(e) => setUrlDraft(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") saveStart(); }}
            />
            <Button onClick={saveStart} disabled={busyAnywhere || urlValue === (status?.startUrl ?? "")} busy={busy === "startUrl"} testId="browser-settings-start-url-save">{busy === "startUrl" ? t("browser.settings.saving") : t("browser.settings.save")}</Button>
          </div>
        </Row>
        {/* Nothing to open by itself where the browser never closes. */}
        {!shared && (
          <Row label={t("browser.settings.autoOpenLabel")} help={t("browser.settings.autoOpenHint")}>
            <Switch on={status?.autoOpen !== false} busy={busy === "autoOpen"} disabled={busyAnywhere || !status} label={t("browser.settings.autoOpenLabel")} onChange={(next) => void save({ autoOpen: next }, "autoOpen")} testId="browser-settings-auto-open" />
          </Row>
        )}
      </Section>
      {refused("startUrl", "autoOpen")}

      {/* ── The link to the agent: a switch on OpenClaw, permanent on Hermes. ── */}
      <Section title={t("browser.settings.assistantTitle")}>
        <Row
          label={t("browser.openclawIntegration", { harness: harnessLabel })}
          help={(
            <>
              {t(alwaysOn ? "browser.builtInMessage" : isEnabled ? "browser.enabledMessage" : "browser.disabledMessage", { harness: harnessLabel })}
              {shared && status?.legacyAgentProfile && <span className="br-more" data-testid="browser-settings-legacy-profile">{t("browser.settings.legacyProfileNote", { path: status.legacyAgentProfile })}</span>}
            </>
          )}
        >
          {/* No switch where there is no choice: the link is part of the
              edition, so anything offered here would be a control that does
              nothing — or, as it did before, one that only ever errored. */}
          {!alwaysOn && (
            <Switch on={isEnabled} busy={actionLoading === "enable" || actionLoading === "disable"} disabled={busyAnywhere || !chromium?.installed} label={t("browser.openclawIntegration", { harness: harnessLabel })} onChange={(next) => onAction(next ? "enable" : "disable")} testId="browser-settings-link" />
          )}
        </Row>
      </Section>

      {/* ── Which browser and session open on the screen (owner's pick). ──
          Listed again when the Chromium above changes (an install), so its
          default row is never the one from before. */}
      <BrowserPickers reloadKey={`${chromium?.installed ?? ""}|${chromium?.path ?? ""}`} onChanged={onChanged} />

      {/* ── The screen the window is drawn on, and how big it is (virtual display only). ── */}
      <Fold title={t("browser.settings.remoteTitle")} about={t("browser.settings.remoteAbout")} icon="desktop_windows" buttonTestId="browser-settings-screen">
        <Row label={t("browser.settings.remoteOpen")} help={t("browser.settings.remoteHint")} wrap><Button onClick={onOpenVnc} testId="browser-settings-open-vnc">{t("browser.openInVNC")}</Button></Row>
        <div data-testid="browser-settings-vnc-resolution"><VncResolutionSetting /></div>
      </Fold>

      {/* ── The program a system service starts, and how the assistant reaches it, by its own names. ── */}
      <Fold title={t("browser.settings.techTitle")} about={t("browser.settings.techAbout")} icon="terminal" buttonTestId="browser-settings-tech">
        <Row label={t("browser.chromiumBrowser")} help={<>{chromium?.installed ? (chromium.version || t("browser.settings.chromiumInstalled")) : t("browser.picker.missing")}{chromium?.path && <span className="br-path">{chromium.path}</span>}</>} wrap>
          {chromium?.installed && serviceSafe && (
            <Button onClick={() => onAction("install-chromium")} disabled={busyAnywhere} busy={actionLoading === "install-chromium"} testId="browser-settings-install">{actionLoading === "install-chromium" ? t("browser.installing") : t("browser.settings.reinstall")}</Button>
          )}
        </Row>
        {isEnabled && (
          <>
            {/* Name the actual mechanism. "tools profile: full" is the
                OpenClaw config key the switch writes; on an always-on
                edition there is no such key, and the honest detail is
                which tools the agent holds. */}
            <Row label={t("browser.settings.techLink")} help={<span className="br-path">{alwaysOn ? "browser_open · browser_navigate · browser_screenshot" : "tools profile: full"}</span>} />
            <Row label={t("browser.settings.techPort")} value={<span className="k-mono">{status?.cdpPort ?? 18800}</span>} />
            <Row label={t("browser.settings.techProfile")} help={<span className="br-path">{status?.profileDir ? `${status.profileDir}/` : "~/.config/clawbox-browser/"}</span>} />
          </>
        )}
      </Fold>

      {/* ── The front door, if the owner wants to see it again. ── */}
      <Section>
        <Row label={t("browser.settings.setupTitle")} help={t("browser.settings.setupHint")} wrap>
          <Button
            // Only the flag: clearing the link or the install alongside it
            // would show a wizard whose first two steps are already done and
            // whose "Connect" would restart a gateway nobody asked about.
            onClick={() => void save({ setupComplete: false }, "wizard").then((ok) => { if (ok) onShowWizard(); })}
            disabled={busyAnywhere} busy={busy === "wizard"} testId="browser-settings-show-wizard"
          >
            {t("browser.settings.showWizard")}
          </Button>
        </Row>
      </Section>
      {refused("wizard")}
    </div>
  );
}
