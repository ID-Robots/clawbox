"use client";

/**
 * BrowserApp — the desktop browser, and the agent's access to it.
 *
 * Three faces, chosen the way the Coding Agent app chooses its own: the setup
 * WIZARD until the owner has been through it, the SETTINGS page while its
 * button is pressed, and otherwise HOME — which is the browser itself, drawn
 * on the device's own screen through VNCApp.
 *
 * Home is the point of the app: it starts Chromium if it is not running, waits
 * for it and shows the screen — with an honest word while that happens and a
 * stated reason when it cannot. The owner can switch that off (`autoOpen`), and
 * it never fires while the AGENT is browsing: `open-browser` terminates the
 * headless browser holding the CDP port, which is fair when a person asks for
 * it and not fair as a side effect of `ui_open_app("browser")`.
 *
 * The app never decides an edition's shape itself — the route says whether the
 * agent link is a switch via `alwaysOn`; see integrationIsAlwaysOn() in
 * src/app/setup-api/browser/manage/route.ts.
 */

import { useCallback, useState } from "react";
import { useT } from "@/lib/i18n";
import { spendAutoLaunch } from "@/lib/browser-auto-launch";
import { dispatchFixError } from "@/lib/ui-events";
import { openInKiosk } from "@/lib/kiosk-tabs-client";
import { MAIN_SCREEN } from "./BrowserScreenBar";
import BrowserSetupWizard from "./BrowserSetupWizard";
import BrowserSettingsPanel from "./BrowserSettingsPanel";
import { AppFrame, Button, Loading, Note, OnePage } from "./kit";
import Home from "./browser/Home";
import { useBrowser } from "./browser/use-browser";
import "./browser/browser.css";

interface BrowserAppProps {
  onOpenApp?: (appId: string) => void;
}

export default function BrowserApp({ onOpenApp }: BrowserAppProps) {
  const { t } = useT();
  const [page, setPage] = useState<"home" | "settings">("home");
  const [watched, setWatched] = useState(MAIN_SCREEN);
  const link = useBrowser(page);
  const { status, statusReadable, harnessLabel, loading, actionLoading, error, face, fetchStatus, doAction } = link;
  const name = t("app.browser");

  const openVncApp = useCallback(() => {
    if (onOpenApp) {
      onOpenApp("vnc");
      return;
    }
    openInKiosk("/app/vnc", "");
  }, [onOpenApp]);

  if (loading) {
    return <OnePage label={name}><p className="k-plain">{t("browser.checkingStatus")}</p><Loading label={t("browser.checkingStatus")} rows={2} /></OnePage>;
  }
  if (face === "home") return <Home link={link} watched={watched} onWatch={setWatched} onSettings={() => setPage("settings")} onOpenVnc={openVncApp} />;

  return (
    <AppFrame label={name} groups={[{ id: "app", items: [{ id: "home", label: name, icon: "captive_portal" }] }]} page="home" onPage={() => setPage("home")} testId="browser-settings"
      back={face === "settings" ? { label: name, id: "settings", onBack: () => setPage("home") } : null}>
      {error && <Note tone="bad" title={error} action={<Button small icon="chat" onClick={() => dispatchFixError({ source: "browser", message: error })}>{t("chat.fixMyError")}</Button>} testId="browser-error" />}
      {!error && !statusReadable && <Note tone="bad" title={t("browser.errorUnreachable")} testId="browser-no-answer">{t("browser.asksAgain")}</Note>}
      {face === "settings" ? (
        <BrowserSettingsPanel
          status={status}
          harnessLabel={harnessLabel}
          actionLoading={actionLoading}
          onAction={(action) => void doAction(action)}
          onChanged={() => { void fetchStatus(); }}
          onOpenVnc={openVncApp}
          onShowWizard={() => setPage("home")}
        />
      ) : status ? (
        <BrowserSetupWizard
          status={status}
          harnessLabel={harnessLabel}
          onChanged={() => { void fetchStatus(); }}
          onSettings={() => setPage("settings")}
          // Finishing is just "read yourself again": the flag comes back
          // true and the face flips to home. A wizard the owner left
          // WITHOUT opening the browser spends the automatic launch, so
          // home does not immediately do the thing they just skipped.
          onDone={(opened) => {
            if (!opened) spendAutoLaunch();
            void fetchStatus();
          }}
        />
      ) : null}
    </AppFrame>
  );
}
