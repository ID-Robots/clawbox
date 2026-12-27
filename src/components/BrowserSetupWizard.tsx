"use client";

import { useState } from "react";
import { useT } from "@/lib/i18n";
import {
  browserErrorText,
  runBrowserAction,
  saveBrowserSetup,
  type BrowserAction,
} from "@/lib/browser-actions";
import BrowserDesktopArt from "./BrowserDesktopArt";
import { Button, Buttons, Note, PageHeader, Working } from "./kit";
import type { BrowserStatus } from "./BrowserSettingsPanel";

/**
 * First-run setup for the built-in browser, shown inside the Browser window
 * until the owner finishes it (`status.setupComplete`).
 *
 * Why a wizard and not just the app: the browser needs three things to exist
 * before there is anything to look at — a Chromium a system service can start,
 * the agent's link to it on the editions where that is a switch, and the
 * window itself — and the app used to present all three as numbered cards the
 * owner had to work out the order of. This asks for them in the order the
 * device needs them, once, and then never again.
 *
 * The settings page keeps every one of these controls: this is an onboarding
 * path over the same two routes, never the only way to change any of them.
 */

type Step = "intro" | "chromium" | "link" | "open";

export default function BrowserSetupWizard({
  status,
  harnessLabel,
  onChanged,
  onDone,
  onSettings,
}: {
  status: BrowserStatus;
  harnessLabel: string;
  /** Re-read the device after a step changed something on it. */
  onChanged: () => void;
  /** The app re-reads its own status; the wizard does not own that state.
   *  `opened` says whether the browser was actually launched here, so a wizard
   *  the owner skipped out of does not land them on a home face that opens it
   *  for them a second later. */
  onDone: (opened: boolean) => void;
  /** The app's settings, which are there before the setup is. */
  onSettings?: () => void;
}) {
  const { t } = useT();
  const [step, setStep] = useState<Step>("intro");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const installed = status.chromium?.installed ?? false;
  const serviceSafe = status.chromium?.serviceSafe !== false;
  const alwaysOn = status.alwaysOn ?? false;
  const enabled = status.enabled ?? false;
  const running = status.browser?.running ?? false;

  const act = async (action: BrowserAction, key: string): Promise<boolean> => {
    setBusy(key);
    setError(null);
    const result = await runBrowserAction(action);
    // Only this action's own busy mark: a slow link request can return while
    // the owner is already in the middle of the next step (see `waiting`).
    setBusy((current) => (current === key ? null : current));
    if (!result.ok) {
      setError(browserErrorText(t, result));
      return false;
    }
    onChanged();
    return true;
  };

  // Turning the link on restarts the gateway, and the request that asked for
  // it stays open for most of a minute after the device already reports the
  // link as on. The step shows its green tick by then, so its Next must not
  // sit disabled behind a request whose answer is already known — the same
  // rule the window applies to its own buttons (BrowserApp's actionLoading).
  // Derived, not stored: what the buttons read is "busy, unless it is the
  // link request and the link is on".
  const waiting = busy === "enable" && enabled ? null : busy;

  /**
   * Mark setup finished. Both ways out of the last step end here — opening the
   * browser and skipping it — because the window is an offer, not a gate: a
   * box whose Chromium will not start today is still a box the owner has
   * finished setting up, and the settings page carries the same buttons.
   */
  const finish = async (opened: boolean) => {
    setBusy("finish");
    setError(null);
    const result = await saveBrowserSetup({ setupComplete: true });
    setBusy(null);
    if (!result.ok) {
      setError(browserErrorText(t, result, "browser.settings.saveFailed"));
      return;
    }
    onDone(opened);
  };

  /**
   * Walk in, and say so on the device first.
   *
   * With no stored answer the device reports setup as finished the moment the
   * browser WORKS — Chromium there and the link on (getBrowserSetupComplete).
   * That is right for a box that was set up before the wizard existed, and it
   * is exactly what step 2 makes true: enabling the link flipped the window to
   * its home face on the next poll and step 3 never appeared. Storing "not
   * finished" as the owner walks in makes the explicit flag the answer until
   * one of the two ways out of step 3 stores "finished".
   *
   * A failed write does not keep anyone at the door: the steps work the same,
   * the window only risks the early flip this is here to stop.
   */
  const start = async () => {
    setBusy("start");
    await saveBrowserSetup({ setupComplete: false });
    setBusy(null);
    setStep("chromium");
  };

  /** Opening it IS finishing: the home face behind this wizard is the screen
   *  the window appears on, so there is nothing left to press afterwards. */
  const openAndFinish = async () => {
    if (await act("open-browser", "open")) await finish(true);
  };

  // The link step does not exist on an edition where the link is permanent —
  // see integrationIsAlwaysOn() in the manage route.
  const totalSteps = alwaysOn ? 2 : 3;
  const stepNumber = step === "chromium" ? 1 : step === "link" ? 2 : totalSteps;

  const refused = error && <Note tone="bad" title={error} />;

  // ── The front door: what this is, and one button that starts it. ──
  if (step === "intro") {
    return (
      <div className="k-center" data-testid="browser-wizard">
        <div className="k-intro">
          <div className="k-art"><BrowserDesktopArt /></div>
          <PageHeader title={t("browser.setup.introTitle")} about={t("browser.setup.introBody", { harness: harnessLabel })} />
          {refused}
          <Buttons>
            <Button kind="main" onClick={() => void start()} disabled={waiting !== null} busy={waiting === "start"} testId="browser-wizard-start">{t("browser.setup.start")}</Button>
            {/* Nobody is trapped in a front door: "not now" finishes setup
                without touching the device, and the settings page can put
                this wizard back whenever it is wanted. */}
            <Button onClick={() => void finish(false)} disabled={waiting === "finish"} testId="browser-wizard-skip">{t("browser.setup.notNow")}</Button>
            {onSettings && <Button kind="quiet" onClick={onSettings} testId="browser-open-settings">{t("browser.openSettings")}</Button>}
          </Buttons>
        </div>
      </div>
    );
  }

  const top = (title: string, about: string) => (
    <header>
      <p className="k-small">{t("browser.setup.stepOf", { n: stepNumber, total: totalSteps })}</p>
      <PageHeader title={title} about={about} />
    </header>
  );

  return (
    <div className="k-form k-wizard" data-testid="browser-wizard">
      {/* ── Step 1: a Chromium a system service can actually start. ── */}
      {step === "chromium" && (
        <>
          {top(t("browser.setup.chromiumTitle"), t("browser.setup.chromiumHint"))}
          {installed && serviceSafe ? (
            <Note tone="good" title={status.chromium?.version || t("browser.settings.chromiumInstalled")} testId="browser-wizard-chromium-ready" />
          ) : (
            <>
              {installed && <Note tone="warn" title={t("browser.errorNotServiceSafe")} />}
              {waiting === "install"
                ? <div className="k-stack"><p className="k-help">{t("browser.setup.installSlow")}</p><Working label={t("browser.installing")} /></div>
                : null}
              <Buttons><Button kind={installed ? "key" : "main"} icon="download" onClick={() => void act("install-chromium", "install")} disabled={waiting !== null} busy={waiting === "install"} testId="browser-wizard-install">{waiting === "install" ? t("browser.installing") : t("browser.installChromium")}</Button></Buttons>
            </>
          )}
          {refused}
          <div className="k-foot">
            <Button kind="quiet" icon="chevron_left" onClick={() => setStep("intro")} disabled={waiting !== null}>{t("browser.back")}</Button>
            {/* Nothing downstream has meaning without a browser to link or
                open, so this is the one step that is a gate. */}
            <Button kind={installed ? "main" : "key"} onClick={() => setStep(alwaysOn ? "open" : "link")} disabled={!installed || waiting !== null} testId="browser-wizard-next">{t("browser.setup.next")}</Button>
          </div>
        </>
      )}

      {/* ── Step 2: let the agent drive it (switch editions only). ── */}
      {step === "link" && (
        <>
          {top(t("browser.setup.linkTitle", { harness: harnessLabel }), t("browser.setup.linkHint", { harness: harnessLabel }))}
          {enabled
            ? <Note tone="good" title={t("browser.enabledMessage", { harness: harnessLabel })} testId="browser-wizard-link-done" />
            : <Buttons><Button kind="main" onClick={() => void act("enable", "enable")} disabled={waiting !== null} busy={waiting === "enable"} testId="browser-wizard-link">{waiting === "enable" ? t("browser.enabling") : t("browser.enable")}</Button></Buttons>}
          {refused}
          <div className="k-foot">
            <Button kind="quiet" icon="chevron_left" onClick={() => setStep("chromium")} disabled={waiting !== null}>{t("browser.back")}</Button>
            {/* The window opens with or without the link — the link is what
                the AGENT needs — so this step is skippable rather than a
                gate, and says which of the two it is. */}
            <Button kind={enabled ? "main" : "key"} onClick={() => setStep("open")} disabled={waiting !== null} testId="browser-wizard-next-open">{enabled ? t("browser.setup.next") : t("browser.setup.skip")}</Button>
          </div>
        </>
      )}

      {/* ── Step 3: open it, and land on the screen it opened on. ── */}
      {step === "open" && (
        <>
          {top(t("browser.setup.openTitle"), t(running ? "browser.setup.openAlready" : "browser.setup.openHint"))}
          {refused}
          <div className="k-foot">
            <Button kind="quiet" icon="chevron_left" onClick={() => setStep(alwaysOn ? "chromium" : "link")} disabled={waiting !== null}>{t("browser.back")}</Button>
            <span className="br-last">
              {!running && <Button onClick={() => void finish(running)} disabled={waiting !== null} testId="browser-wizard-finish">{waiting === "finish" ? t("browser.setup.finishing") : t("browser.setup.skipAndFinish")}</Button>}
              <Button kind="main" onClick={() => void (running ? finish(true) : openAndFinish())} disabled={waiting !== null} busy={waiting === "open"} testId="browser-wizard-open">
                {waiting === "open" ? t("browser.opening") : running ? t("browser.setup.finish") : t("browser.openBrowser")}
              </Button>
            </span>
          </div>
        </>
      )}
    </div>
  );
}
