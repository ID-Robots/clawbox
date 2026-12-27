"use client";

import { useRef, useState } from "react";
import { useT } from "@/lib/i18n";
import { dispatchFixError } from "@/lib/ui-events";
import BrowserScreenBar, { MAIN_SCREEN } from "../BrowserScreenBar";
import VNCApp, { type ScreenState, type VNCHandle } from "../VNCApp";
import { Button, Icon, Note, State, Status, type Tone } from "../kit";
import type { BrowserLink } from "./use-browser";

/**
 * The browser itself: how it is, what may be done with it, and the box's
 * screen it is drawn on. The screen is mounted whatever Chromium is doing: an
 * idle desktop is an honest picture of the box, and VNCApp carries its own way
 * back for a screen that is missing. What a picture cannot say (closed, out of
 * sight, nothing to open) is said on a card over it, with the way out.
 */
export default function Home({ link, watched, onWatch, onSettings, onOpenVnc }: {
  link: BrowserLink;
  /** The screen being watched: the box's own, or an extra one the box lists (BrowserScreenBar). The app's, so that a look at the settings does not change it. */
  watched: string;
  onWatch: (screen: string) => void;
  onSettings: () => void;
  onOpenVnc: () => void;
}) {
  const { t } = useT();
  const { status, statusReadable, harnessLabel, actionLoading, error, doAction, browserRunning, noRemoteDebugging, closable, starting, agentBrowsing, chromiumInstalled, canRunBrowser } = link;
  // The screen, for the header's own Paste button.
  const vncRef = useRef<VNCHandle>(null);
  const [screen, setScreen] = useState<ScreenState>("connecting");
  // Open, Close and Paste belong to the box's own browser.
  const onMain = watched === MAIN_SCREEN;
  /** The owner put the card aside to look at the screen under it, for the state the card was about. */
  const [aside, setAside] = useState<string | null>(null);

  const harness = harnessLabel;
  const shared = status?.sharedWithAssistant ?? false;
  const busy = actionLoading !== null;
  const [tone, says]: [Tone | undefined, string] = !statusReadable
    ? ["bad", t("browser.noAnswer")]
    : starting ? ["busy", t("browser.startingChromium")]
      : actionLoading === "close-browser" ? ["busy", t("browser.closing")]
        : noRemoteDebugging ? ["warn", t("browser.runningNoDebugging")]
          : browserRunning ? ["good", t("browser.isOpen")]
            : agentBrowsing ? ["warn", t("browser.agentBrowsingShort", { harness })]
              : [undefined, t("browser.settings.notRunning")];

  const over = !statusReadable || starting || browserRunning || screen === "error" ? null : agentBrowsing ? "agent" : canRunBrowser ? "closed" : "cannot";
  // Put aside for this once: opened, or about something else in the meantime, the next card is news again.
  const [seen, setSeen] = useState(over);
  if (over !== seen) {
    setSeen(over);
    if (over !== null || browserRunning || starting) setAside(null);
  }
  const card = onMain && over && over !== aside ? over : null;
  const lookAside = <Button kind="quiet" onClick={() => setAside(card)}>{t("browser.lookAtScreen")}</Button>;

  return (
    <div className="k-app"><div className="k br">
      {/* ONE row, and it wraps: held to one line its buttons are wider than a phone, whose frame scrolls nowhere,
          so Settings (which lives in this app exactly so that a phone can reach it) would be cut off. */}
      <div className="br-top" data-testid="browser-header">
        <div className="br-how">
          {onMain && <Status tone={tone} testId="browser-state" live>{says}</Status>}
          <p>{t(shared ? "browser.sharedShort" : "browser.apartShort", { harness })}</p>
        </div>
        <div className="br-do">
          {onMain && (closable ? (
            <Button small onClick={() => void doAction("close-browser")} disabled={busy} busy={actionLoading === "close-browser"} testId="browser-close">{t("browser.closeBrowser")}</Button>
          ) : card === null && (
            <Button small kind={browserRunning || screen === "error" ? "key" : "main"} onClick={() => void doAction("open-browser")} disabled={busy || !canRunBrowser} busy={actionLoading === "open-browser"} testId="browser-open">
              {t(browserRunning ? "browser.bringForward" : "browser.openBrowser")}
            </Button>
          ))}
          {/* The screen's own paste dialog, opened from here beside every other control. The paste bridge writes the box's own display, so an extra screen has none. */}
          {onMain && <Button small icon="content_paste" onClick={() => vncRef.current?.openPaste()} disabled={screen !== "connected"} testId="browser-paste" aria-label={t("vnc.pasteToRemote")} title={t("vnc.pasteToRemote")}><span className="br-word">{t("vnc.pasteToRemote")}</span></Button>}
          <Button small icon="desktop_windows" onClick={onOpenVnc} testId="browser-open-vnc" aria-label={t("browser.openInVNC")} title={t("browser.openInVNC")}><span className="br-word">{t("browser.openInVNC")}</span></Button>
          {/* The settings live IN this app, on the desktop and on /app/browser alike, so a phone reaches them too. */}
          <Button small icon="settings" onClick={onSettings} testId="browser-open-settings" aria-label={t("browser.openSettings")} title={t("browser.openSettings")}><span className="br-word">{t("browser.openSettings")}</span></Button>
        </div>
      </div>

      <BrowserScreenBar screen={watched} onScreen={onWatch} />
      {onMain && (error || !statusReadable) && (
        <div className="br-said">
          {error ? (
            <Note tone="bad" title={error} action={<><Button small icon="chat" onClick={() => dispatchFixError({ source: "browser", message: error })}>{t("chat.fixMyError")}</Button><Button small kind="quiet" onClick={onSettings}>{t("browser.openSettings")}</Button></>} testId="browser-error" />
          ) : (
            <Note tone="bad" title={t("browser.errorUnreachable")} testId="browser-no-answer">{t("browser.asksAgain")}</Note>
          )}
        </div>
      )}

      <div className="br-screen">
        <VNCApp key={watched} ref={vncRef} pasteButton="hidden" screen={onMain ? undefined : watched} onState={setScreen} />
        {starting && onMain && <div className="br-starting" data-testid="browser-starting-pill"><Icon name="" spin />{t("browser.startingChromium")}</div>}
        {card && (
          <div className="br-card">
            {card === "closed" && (
              <State icon="web_asset_off" title={t("browser.closedTitle")} testId="browser-closed" action={<><Button kind="main" icon="open_in_browser" onClick={() => void doAction("open-browser")} disabled={busy} testId="browser-open">{t("browser.openBrowser")}</Button>{lookAside}</>}>
                {t("browser.closedHelp")}
              </State>
            )}
            {card === "agent" && (
              <State icon="visibility_off" title={t("browser.agentBrowsingShort", { harness })} action={<><Button kind="main" onClick={() => void doAction("open-browser")} disabled={busy} testId="browser-move-browsing">{t("browser.moveBrowsing")}</Button>{lookAside}</>}>
                {t("browser.agentHeadlessMessage", { harness })}
              </State>
            )}
            {card === "cannot" && (
              <State icon={chromiumInstalled ? "web_asset_off" : "download"} title={t(chromiumInstalled ? "browser.cannotTitle" : "browser.noneTitle")} action={<><Button kind="main" icon="settings" onClick={onSettings}>{t("browser.toSettings")}</Button>{lookAside}</>}>
                <span data-testid="browser-cannot-run">
                  {!chromiumInstalled
                    ? t("browser.chromiumRequired")
                    : status?.chromium?.serviceSafe === false
                      ? t("browser.errorNotServiceSafe")
                      : t("browser.disabledMessage", { harness })}
                </span>
              </State>
            )}
          </div>
        )}
      </div>
    </div></div>
  );
}
