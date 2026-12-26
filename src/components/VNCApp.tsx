"use client";

import { useEffect, useImperativeHandle, useState, type Ref } from "react";
import { useT } from "@/lib/i18n";
import { Button, Dialog, Fold, Icon, Note, State, Status, Working } from "./kit";
import { useClipboard } from "./remote-screen/use-clipboard";
import { useRepair } from "./remote-screen/use-repair";
import { useScreen } from "./remote-screen/use-screen";
import "./remote-screen/remote-screen.css";

/** What a host can ask of the screen from outside: open the paste dialog. */
export interface VNCHandle {
  openPaste: () => void;
}

export type ScreenState = "connecting" | "connected" | "disconnected" | "error";

export interface VNCAppProps {
  /**
   * A picture only: no keys, no clicks reach the guest. The Coding Agent's
   * run page embeds the screen this way, so a stray click on the preview
   * cannot steer the browser a run is driving.
   */
  viewOnly?: boolean;
  /**
   * Where the paste button lives. `overlay` (the default) gives the screen a
   * line of its own above the picture, the way Remote Desktop has it; `hidden`
   * leaves it to a host that offers the same action from its own toolbar — the
   * Browser app — through `ref.openPaste()`.
   */
  pasteButton?: "overlay" | "hidden";
  /**
   * An extra screen to watch instead of the box's own, by the id the screen
   * list gave (TASK-3885) — never a port. Fixed for the life of the component:
   * a host switches screens by mounting it again (`key`). On an extra screen
   * the paste bridge is off — it writes the box's own display, not this one —
   * and the repair flow (which reinstalls the box's own VNC) is not offered.
   */
  screen?: string;
  /** Told how the connection is, for a host that draws its own controls beside the picture. */
  onState?: (state: ScreenState) => void;
  ref?: Ref<VNCHandle>;
}

/** How long an ordinary connection takes at most, before the page says that this one is slow. */
const SLOW_MS = 12_000;

/**
 * Remote Desktop: the box's own screen, with this keyboard and mouse on it.
 * The connection, the clipboard both ways and the repair are in remote-screen/.
 */
export default function VNCApp({ viewOnly = false, pasteButton = "overlay", screen: extra, onState, ref }: VNCAppProps = {}) {
  const { t } = useT();
  const screen = useScreen(viewOnly, extra);
  const { canvasContainerRef, viewOnlyRef, openPasteModalRef, status, trouble, vncInfo, authExpired, reconnect } = screen;
  const { repairState, repairError, repair } = useRepair(screen);
  const { pasteOpen, pasteText, setPasteText, pasteBusy, pasteError, openPasteModal, closePasteModal, sendPaste, copyToast, copyToastTextToHost, dismissCopyToast } = useClipboard(screen);
  const [asked, setAsked] = useState(false);
  const [slow, setSlow] = useState(false);

  useImperativeHandle(ref, () => ({ openPaste: () => { if (!viewOnlyRef.current && !extra) openPasteModalRef.current?.(); } }), [extra, openPasteModalRef, viewOnlyRef]);

  useEffect(() => { onState?.(status); }, [onState, status]);

  const connecting = status === "connecting";
  useEffect(() => {
    if (!connecting) return;
    const timer = setTimeout(() => setSlow(true), SLOW_MS);
    return () => { clearTimeout(timer); setSlow(false); };
  }, [connecting, vncInfo]);

  if (status === "error") {
    // What a screen of its own says of its end is the answer, not something to look up.
    const ended = extra ? trouble?.said : undefined;
    const said = [ended ? undefined : trouble?.said, repairError].filter(Boolean).join("\n\n");
    const why = trouble?.why ?? "silent";
    const mayRepair = !viewOnly && !extra && (why === "off" || why === "silent");
    return (
      <div className="k-app"><div className="k rs-trouble" data-testid="vnc-trouble">
        {repairState === "repairing" || repairState === "rebooting" ? (
          <div className="k-plate rs-work" role="status">
            <p className="k-say">{t(repairState === "repairing" ? "vnc.repairing" : "vnc.rebooting")}</p>
            <Working label={t(repairState === "repairing" ? "vnc.repairing" : "vnc.rebooting")} />
            <p>{t(repairState === "repairing" ? "vnc.repairingHelp" : "vnc.rebootingHelp")}</p>
          </div>
        ) : (
          <div className="k-stack">
            <State
              icon={authExpired ? "lock_clock" : why === "notAllowed" ? "lock" : "desktop_windows"} alert title={t(`vnc.why.${why}`)}
              action={authExpired
                ? <Button kind="main" icon="refresh" onClick={() => window.location.reload()}>{t("vnc.refreshSignIn")}</Button>
                : (
                  <>
                    <Button kind={why === "notAllowed" ? "key" : "main"} icon="refresh" onClick={reconnect}>{t("vnc.retryConnection")}</Button>
                    {mayRepair && <Button icon="build" onClick={() => setAsked(true)}>{t("vnc.repairButton")}</Button>}
                  </>
                )}
            >
              {ended ?? t(`vnc.why.${why}Help`)}
            </State>
            {repairState === "failed" && !authExpired && <Note tone="bad" title={t("vnc.repairFailed")}>{t("vnc.repairFailedHelp")}</Note>}
            {said && !authExpired && <Fold title={t("vnc.said")}><div className="k-pad"><p className="k-log">{said}</p></div></Fold>}
          </div>
        )}
        <Dialog
          open={asked} onClose={() => setAsked(false)} alert title={t("vnc.repairAsk")} testId="vnc-repair-ask"
          actions={<><Button onClick={() => setAsked(false)}>{t("cancel")}</Button><Button kind="main" icon="build" onClick={() => { setAsked(false); void repair(); }} testId="vnc-repair-confirm">{t("vnc.repairConfirm")}</Button></>}
        >
          <ul className="k-list"><li>{t("vnc.repairWhat1")}</li><li>{t("vnc.repairWhat2")}</li><li>{t("vnc.repairWhat3")}</li></ul>
        </Dialog>
      </div></div>
    );
  }

  return (
    <div className="k-app"><div className="k rs">
      {pasteButton === "overlay" && !viewOnly && (
        <div className="rs-top">
          <Status tone={status === "connected" ? "good" : status === "connecting" ? "busy" : "bad"}>{t(status === "connected" ? "vnc.connected" : status === "connecting" ? "vnc.connecting" : "vnc.disconnected")}</Status>
          {status === "connected" && !extra && <Button small icon="content_paste" onClick={openPasteModal} title={t("vnc.pasteToRemote")}>{t("vnc.pasteToRemote")}</Button>}
        </div>
      )}
      <div ref={canvasContainerRef} tabIndex={0} className="rs-screen" data-testid="vnc-screen">
        {status !== "connected" && (
          <div className="rs-over">
            {connecting
              ? <div className="rs-wait" role="status"><Icon name="" spin /><p>{t("vnc.connectingDesktop")}</p>{slow && <><p>{t("vnc.slow")}</p><Button icon="refresh" onClick={reconnect}>{t("vnc.retryConnection")}</Button></>}</div>
              : <State icon="link_off" title={t(trouble ? "vnc.why.lost" : "vnc.disconnected")} action={<Button kind="main" icon="refresh" onClick={reconnect}>{t("vnc.reconnect")}</Button>}>{t("vnc.why.lostHelp")}</State>}
          </div>
        )}
        {copyToast && status === "connected" && (
          <div role="status" aria-live="polite" aria-atomic="true" className="rs-copied">
            <Icon name={copyToast.copied ? "check_circle" : "content_copy"} />
            <div>
              <p>{copyToast.copied ? t("copied") : t("vnc.copyToast.fromRemote")}</p>
              <p className="rs-text" title={copyToast.text}>{copyToast.text.slice(0, 120)}{copyToast.text.length > 120 ? "…" : ""}</p>
              {!copyToast.copied && <Button small onClick={() => void copyToastTextToHost()}>{t("vnc.copyHere")}</Button>}
            </div>
            <Button kind="quiet" small only icon="close" onClick={dismissCopyToast} aria-label={t("vnc.dismiss")} />
          </div>
        )}
      </div>
      <Dialog
        open={pasteOpen} onClose={closePasteModal} title={t("vnc.pasteToRemote")} testId="vnc-paste"
        actions={<><Button onClick={closePasteModal} disabled={pasteBusy}>{t("cancel")}</Button><Button kind="main" busy={pasteBusy} disabled={pasteText.length === 0 || pasteBusy} onClick={() => void sendPaste()}>{t("vnc.sendPaste")}</Button></>}
      >
        <p>{t("vnc.pasteHelp")}</p>
        <div className="k-box">
          <textarea
            autoFocus rows={5} value={pasteText} aria-label={t("vnc.pasteToRemote")} placeholder={t("vnc.pastePlaceholder")} onChange={(e) => setPasteText(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); void sendPaste(); } }}
          />
        </div>
        {pasteError && <Note tone="bad" title={t("vnc.pasteFailed")}>{pasteError}</Note>}
      </Dialog>
    </div></div>
  );
}
