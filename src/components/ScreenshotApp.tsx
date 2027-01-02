"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import ScreenshotEditor from "@/components/ScreenshotEditor";
import ScreenshotOverlay from "@/components/ScreenshotOverlay";
import { Button, Dialog, Note, OnePage, PageHeader } from "@/components/kit";
import { Pictures, Videos } from "@/components/screenshot/Kept";
import { How, Keys, NoVideo, RecorderSays, Ways } from "@/components/screenshot/Ways";
import { noSubscription, useCaptureOptions } from "@/components/screenshot/use-options";
import { fetchPicture, usePictures } from "@/components/screenshot/use-pictures";
import { type SavedEntry, useSaved } from "@/components/screenshot/use-saved";
import { useT } from "@/lib/i18n";
import { useOffScreen } from "@/lib/mobile-back";
import { SCREENSHOTS_DIR, isValidScreenshotName, screenshotUrl } from "@/lib/screenshot/files";
import {
  IDLE_RECORDER,
  dismissRecorderNotice,
  readRecordingAvailability,
  recorderSnapshot,
  startScreenRecording,
  stopScreenRecording,
  subscribeRecorder,
} from "@/lib/screenshot/recorder";
import { RECORDINGS_API, safeRecordingName } from "@/lib/screenshot/recording-files";
import { type CaptureEngineId, desktopOverlayMounted, requestCapture, subscribeOverlays } from "@/lib/screenshot/session";
import type { CaptureMode } from "@/lib/screenshot/shortcuts";
import { dispatchOpenApp } from "@/lib/ui-events";
import "@/components/screenshot/screenshot.css";

/**
 * The Screenshot app (TASK-1475): take a picture of the ClawBox desktop — the
 * whole screen or a part of it, now or after a wait — and save it into the
 * Screenshots folder the Files app shows, download or copy it. Edit hands the
 * picture to Clawdle (TASK-2881), where it is drawn on.
 *
 * This window is the app's FRONT: the three ways, what was saved and the
 * picture view (ScreenshotEditor.tsx). The capture itself belongs to
 * ScreenshotOverlay, which the desktop mounts once so the keys work with this
 * window closed; a finished capture is left in src/lib/screenshot/session.ts
 * for this window to take.
 *
 * Record (TASK-2995) is the screen as a video. The recording is not this
 * window's either: it lives in src/lib/screenshot/recorder.ts, so it goes on
 * with the window closed, and the overlay's indicator shows its timer and
 * Stop. This window starts it, holds the Microphone switch and lists the
 * Recordings folder.
 *
 * The parts are in src/components/screenshot/: one hook an area of state
 * (use-options, use-pictures, use-saved), Ways.tsx above and Kept.tsx below.
 */

const OPENABLE = "image/png,image/jpeg,image/webp,image/gif,image/bmp,image/avif";
const isRecording = (name: unknown) => safeRecordingName(name) === name;

export default function ScreenshotApp() {
  const { t } = useT();
  const rootRef = useRef<HTMLDivElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const [error, setError] = useState<"screenshot.openFailed" | "screenshot.deleteFailed" | "screenshot.recordingDeleteFailed" | null>(null);
  const openFailed = useCallback(() => setError("screenshot.openFailed"), []);

  const shown = useCallback(() => setError(null), []);

  const pictures = usePictures(openFailed, shown);
  const how = useCaptureOptions();
  const { engine, browserCapture, microphoneNow } = how;
  const hideWindow = how.options.hideWindow;
  const [delay, setDelay] = useState<number>(0);

  // The screen recorder: its state outlives this window (recorder.ts).
  const recorder = useSyncExternalStore(subscribeRecorder, recorderSnapshot, () => IDLE_RECORDER);
  const recordAvailability = useSyncExternalStore(noSubscription, readRecordingAvailability, () => "ok" as const);
  // Whether the DESKTOP has its overlay up. Followed, not read once: a window
  // restored on a refresh can draw before the desktop has learnt its user is
  // the owner and mounted the overlay. Reading it once left this window with
  // an overlay of its own beside the desktop's — two takers for one Print
  // Screen — and with its desktop-only buttons hidden for good.
  const onDesktop = useSyncExternalStore(subscribeOverlays, desktopOverlayMounted, () => true);
  // A video that plays stops with its window out of sight, and stays at its place.
  const offScreen = useOffScreen();
  useEffect(() => { if (offScreen) rootRef.current?.querySelectorAll("video").forEach((one) => one.pause()); }, [offScreen]);

  const shots = useSaved("/setup-api/screenshots", isValidScreenshotName, null);
  // Read again each time a recording has ended: the file it became is new.
  const videos = useSaved(RECORDINGS_API, isRecording, recorder.notice?.kind === "ended" ? recorder.notice.id : null);
  const [playing, setPlaying] = useState<SavedEntry | null>(null);
  const [deleting, setDeleting] = useState<{ what: "picture" | "video"; name: string; busy?: boolean } | null>(null);

  const remove = async () => {
    if (!deleting) return;
    const { what, name } = deleting;
    setDeleting({ what, name, busy: true });
    const gone = await (what === "picture" ? shots : videos).remove(name);
    if (!gone) setError(what === "picture" ? "screenshot.deleteFailed" : "screenshot.recordingDeleteFailed");
    else setPlaying((now) => (what === "video" && now?.name === name ? null : now));
    setDeleting(null);
  };

  const onRecord = useCallback(() => {
    const phase = recorderSnapshot().phase;
    // Straight into the recorder, with no await first: the browser asks for
    // the screen only while it still sees this click.
    if (phase === "idle") startScreenRecording({ microphone: microphoneNow() });
    else if (phase !== "saving") stopScreenRecording();
  }, [microphoneNow]);
  // The page's own note already says why there is no recording here; the same words again as a notice would be noise.
  const notice =
    recorder.notice &&
    !(recorder.notice.kind === "problem" && recordAvailability !== "ok" && (recorder.notice.problem === "insecure" || recorder.notice.problem === "unsupported"))
      ? recorder.notice
      : null;

  const capture = useCallback(
    (mode: CaptureMode, withEngine: CaptureEngineId = engine) => {
      // On the desktop the app sits in a ChromeWindow; on a phone it IS the screen.
      const host = rootRef.current?.closest<HTMLElement>("[data-window-id], .mobile-app-window") ?? null;
      // No delay with the browser's own capture: its prompt would only appear
      // AFTER the wait (closing the menu the wait was for), and past a few
      // seconds the browser refuses the call for want of a fresh click.
      requestCapture({ mode, delay: withEngine === "display" ? 0 : delay, engine: withEngine, hide: hideWindow ? host : null });
    },
    [delay, engine, hideWindow],
  );
  const onBrowserCapture = useCallback(() => capture("full", "display"), [capture]);

  const open = (load: () => Promise<Blob>, name: string | null) => { setError(null); void pictures.openBlob(load, name); };

  // No desktop under the app (the standalone /app/screenshot page): it brings the overlay itself.
  const overlay = onDesktop ? null : <ScreenshotOverlay owner="app" />;

  if (pictures.current) {
    // The overlay keeps its place in both views: a picture that opens must not take a running countdown with it.
    return (
      <>
        {overlay}
        <div ref={rootRef} className="k-app" data-testid="screenshot-app">
          <ScreenshotEditor
            key={pictures.current.id}
            image={pictures.current}
            onBack={pictures.leave}
            onDirtyChange={pictures.onDirtyChange}
            onSaved={shots.load}
            canUseBrowserCapture={browserCapture}
            onBrowserCapture={onBrowserCapture}
            canShowInFiles={onDesktop}
            notice={pictures.waiting > 0 && (
              <Note
                icon="photo_camera" testId="screenshot-queued"
                action={<>
                  <Button small onClick={pictures.showNext} testId="screenshot-queued-open">{t("screenshot.waitingLook")}</Button>
                  <Button small kind="quiet" onClick={pictures.dropNext} testId="screenshot-queued-drop">{t("screenshot.waitingDrop")}</Button>
                </>}
              >
                {pictures.waiting > 1 ? t("screenshot.waitingMany", { count: pictures.waiting }) : t("screenshot.incomingReady")}
              </Note>
            )}
          />
        </div>
      </>
    );
  }

  return (
    <>
      {overlay}
      <OnePage label={t("app.screenshot")} testId="screenshot-app" frameRef={rootRef}>
        <PageHeader title={t("app.screenshot")} about={t("screenshot.tagline")} />
        {error && <Note tone="bad" action={<Button small onClick={() => setError(null)}>{t("screenshot.dismiss")}</Button>}>{t(error)}</Note>}
        <Ways recorder={recorder} unavailable={recordAvailability !== "ok"} onCapture={capture} onRecord={onRecord} />
        <div className="ss-under">
          {notice && <RecorderSays notice={notice} onClose={() => dismissRecorderNotice(notice.id)} />}
          {recordAvailability !== "ok" && <NoVideo why={recordAvailability} />}
          <How how={how} delay={delay} onDelay={setDelay} recordable={recordAvailability === "ok"} idle={recorder.phase === "idle"} />
        </div>
        <Pictures
          saved={shots} opening={pictures.opening}
          onOpen={(entry) => open(() => fetchPicture(screenshotUrl(entry.name, entry.modified)), entry.name)}
          onDelete={(name) => setDeleting({ what: "picture", name })}
          onOpenFile={() => fileInput.current?.click()}
          onShowFolder={onDesktop ? () => dispatchOpenApp("files", { forceNew: true, meta: { path: SCREENSHOTS_DIR } }) : null}
        />
        <Videos saved={videos} playing={playing} onPlay={setPlaying} onDelete={(name) => setDeleting({ what: "video", name })} />
        <div className="ss-under"><Keys /></div>
        <input
          ref={fileInput}
          type="file"
          accept={OPENABLE}
          hidden
          data-testid="screenshot-file-input"
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = "";
            if (file) open(async () => file, file.name);
          }}
        />
      </OnePage>
      <Dialog
        open={!!deleting} onClose={() => setDeleting(null)} locked={deleting?.busy} alert
        title={t(deleting?.what === "video" ? "screenshot.deleteVideoTitle" : "screenshot.deletePictureTitle")}
        actions={<>
          <Button onClick={() => setDeleting(null)} disabled={deleting?.busy}>{t("screenshot.cancel")}</Button>
          <Button kind="danger" busy={deleting?.busy} onClick={() => void remove()} testId={deleting?.what === "video" ? "screenshot-recording-delete-confirm" : "screenshot-delete-confirm"}>{t("screenshot.delete")}</Button>
        </>}
      >
        <p>{t("screenshot.deleteForGood", { name: deleting?.name ?? "" })}</p>
      </Dialog>
    </>
  );
}
