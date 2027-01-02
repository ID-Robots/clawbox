"use client";

import { memo, useEffect, useRef, useState, type ReactNode } from "react";
import { openImageInClawdle, prepareBitmap } from "@/components/clawdle/open-image";
import { Button, Dialog, Icon, Note, Tag } from "@/components/kit";
import { bitmapToBlob } from "@/components/screenshot/render";
import { useT } from "@/lib/i18n";
import { useMobileBack, usePhoneLayout } from "@/lib/mobile-back";
import { canCopyImages, copyPngToClipboard } from "@/lib/screenshot/clipboard";
import {
  MAX_SCREENSHOT_BYTES,
  SCREENSHOTS_DIR,
  type ScreenshotFormat,
  formatByteSize,
  screenshotFileName,
} from "@/lib/screenshot/files";
import { MAX_IMAGE_SIDE, formatSize } from "@/lib/screenshot/geometry";
import type { SkippedSurface } from "@/lib/screenshot/session";
import { dispatchOpenApp } from "@/lib/ui-events";
import { useUnsavedGuard } from "@/lib/unsaved-work";
import "@/components/screenshot/screenshot.css";

/**
 * The Screenshot app's picture view (TASK-1475, TASK-2881): one capture, and
 * the ways out — save into the Screenshots folder, download, copy — plus Edit,
 * which hands the picture to Clawdle (src/components/ClawdleApp.tsx): a new
 * canvas the size of the picture, the picture on it, the Clawdle window
 * opened there. Drawing on a picture is Clawdle's; this view only shows it.
 */

export interface EditorImage {
  id: number;
  bitmap: HTMLCanvasElement;
  /** The file it was opened from; null for a capture that has never been saved. */
  name: string | null;
  skipped: SkippedSurface[];
  regionApplied: boolean;
  /** The source was larger than the editor's limit and was scaled down on the way in. */
  scaledDown: boolean;
}

interface ScreenshotEditorProps {
  image: EditorImage;
  /** Leave the view. Only called once the owner has agreed to lose an unsaved capture. */
  onBack: () => void;
  onDirtyChange: (dirty: boolean) => void;
  onSaved: () => void;
  /** Whether the browser's own (exact) capture can be offered for what was not captured. */
  canUseBrowserCapture: boolean;
  onBrowserCapture: () => void;
  /**
   * Whether there is a desktop to open other apps on — Files, and Clawdle for
   * Edit (the standalone page has none).
   */
  canShowInFiles: boolean;
  /** Said over the picture: another one is waiting. */
  notice?: ReactNode;
}

interface Status {
  kind: "ok" | "error" | "saved";
  text: string;
}

function ScreenshotEditor({ image, onBack, onDirtyChange, onSaved, canUseBrowserCapture, onBrowserCapture, canShowInFiles, notice }: ScreenshotEditorProps) {
  const { t } = useT();
  // A capture that was never saved (nor handed to Clawdle) is the one thing leaving can lose.
  const [kept, setKept] = useState(image.name !== null);
  const dirty = !kept;
  const [status, setStatus] = useState<Status | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [confirmLeave, setConfirmLeave] = useState(false);
  const [noticeOpen, setNoticeOpen] = useState(true);
  const rootRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  /** What Discard does: back to the list, or the window closes that somebody is closing over the picture. */
  const discardRef = useRef(onBack);
  useUnsavedGuard(rootRef, () => (dirty ? "text" : null), (discard) => { discardRef.current = discard; setConfirmLeave(true); });

  useEffect(() => {
    onDirtyChange(dirty);
  }, [dirty, onDirtyChange]);

  useEffect(() => {
    rootRef.current?.focus({ preventScroll: true });
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    canvas.width = image.bitmap.width;
    canvas.height = image.bitmap.height;
    canvas.getContext("2d")?.drawImage(image.bitmap, 0, 0);
  }, [image.bitmap]);

  const tooLargeText = (bytes: number) =>
    t("screenshot.tooLarge", { size: formatByteSize(bytes), limit: formatByteSize(MAX_SCREENSHOT_BYTES) });

  const save = async (format: ScreenshotFormat) => {
    if (busy) return;
    setBusy(format);
    setStatus(null);
    try {
      const blob = await bitmapToBlob(image.bitmap, format);
      if (blob.size > MAX_SCREENSHOT_BYTES) {
        setStatus({ kind: "error", text: tooLargeText(blob.size) });
        return;
      }
      const name = screenshotFileName(new Date(), format);
      const response = await fetch(`/setup-api/screenshots?name=${encodeURIComponent(name)}`, {
        method: "POST",
        headers: { "content-type": blob.type },
        body: blob,
      });
      const data = (await response.json().catch(() => null)) as { ok?: boolean; name?: string; code?: string } | null;
      if (!response.ok || !data?.ok || !data.name) {
        const text =
          data?.code === "too_large"
            ? tooLargeText(blob.size)
            : data?.code === "disk_full"
              ? t("screenshot.diskFull")
              : t(response.status === 403 ? "screenshot.notYoursHelp" : "screenshot.saveFailed");
        setStatus({ kind: "error", text });
        return;
      }
      setKept(true);
      setStatus({ kind: "saved", text: t("screenshot.saved", { name: data.name }) });
      onSaved();
    } catch {
      setStatus({ kind: "error", text: t("screenshot.saveFailed") });
    } finally {
      setBusy(null);
    }
  };

  const download = async () => {
    if (busy) return;
    setBusy("download");
    try {
      const blob = await bitmapToBlob(image.bitmap, "png");
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = screenshotFileName(new Date(), "png");
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 30_000);
    } catch {
      setStatus({ kind: "error", text: t("screenshot.saveFailed") });
    } finally {
      setBusy(null);
    }
  };

  const copy = async () => {
    if (busy) return;
    if (!canCopyImages()) {
      // Plain http is not a secure context: the browser hides the picture clipboard entirely.
      setStatus({ kind: "error", text: t("screenshot.copyUnavailable") });
      return;
    }
    setBusy("copy");
    try {
      // Started inside the click's gesture, with the PNG still being encoded.
      await copyPngToClipboard(bitmapToBlob(image.bitmap, "png"));
      setStatus({ kind: "ok", text: t("screenshot.copied") });
    } catch {
      setStatus({ kind: "error", text: t("screenshot.copyFailed") });
    } finally {
      setBusy(null);
    }
  };

  const edit = async () => {
    if (busy) return;
    setBusy("edit");
    setStatus(null);
    try {
      await openImageInClawdle(await prepareBitmap(image.bitmap), image.name ?? t("app.screenshot"));
      // The picture is on a canvas of its own now: leaving here loses nothing.
      setKept(true);
    } catch {
      setStatus({ kind: "error", text: t("clawdle.editFailed") });
    } finally {
      setBusy(null);
    }
  };

  const leave = () => {
    if (dirty) { discardRef.current = onBack; setConfirmLeave(true); }
    else onBack();
  };
  // On a phone Back leaves the picture, by the same question, and not the app.
  useMobileBack(usePhoneLayout(), leave);

  const onKeyDown = (e: React.KeyboardEvent) => {
    const target = e.target as HTMLElement;
    if (target.tagName === "TEXTAREA" || target.tagName === "INPUT" || target.tagName === "SELECT") return;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
      e.preventDefault();
      void save("png");
    }
  };

  const skippedNames = Array.from(
    new Set(image.skipped.map((surface) => surface.label.trim() || t("screenshot.skippedUnnamed"))),
  );

  const partly = skippedNames.length > 0 || !image.regionApplied || image.scaledDown;

  return (
    <div ref={rootRef} tabIndex={-1} onKeyDown={onKeyDown} className="k k-frame ss-one" data-testid="screenshot-editor">
      <div className="ss-bar">
        <Button kind="quiet" only icon="arrow_back" onClick={leave} title={t("screenshot.back")} aria-label={t("screenshot.back")} testId="screenshot-back" />
        <div className="ss-name">
          <strong>{image.name ?? t("screenshot.newPicture")}</strong>
          {dirty && <Tag tone="warn">{t("screenshot.unsavedTag")}</Tag>}
          <small data-testid="screenshot-size">{formatSize(image.bitmap)}</small>
        </div>
        {/* One of the two is what to do next: keep a picture nobody has saved, or draw on one that is safe. */}
        <Button kind={dirty ? "main" : "key"} icon="save" busy={busy === "png"} disabled={!!busy} onClick={() => void save("png")} testId="screenshot-save-png">{t(dirty ? "screenshot.savePng" : "screenshot.saveCopy")}</Button>
        {canShowInFiles && <Button kind={dirty ? "key" : "main"} icon="draw" busy={busy === "edit"} disabled={!!busy} onClick={() => void edit()} title={t("clawdle.editHint")} testId="screenshot-edit">{t("clawdle.edit")}</Button>}
        <Button kind="quiet" busy={busy === "jpg"} disabled={!!busy} onClick={() => void save("jpg")} testId="screenshot-save-jpg">{t("screenshot.saveJpg")}</Button>
        <Button kind="quiet" only icon="content_copy" busy={busy === "copy"} disabled={!!busy} onClick={() => void copy()} title={t("screenshot.copy")} aria-label={t("screenshot.copy")} testId="screenshot-copy" />
        <Button kind="quiet" only icon="download" busy={busy === "download"} disabled={!!busy} onClick={() => void download()} title={t("screenshot.download")} aria-label={t("screenshot.download")} testId="screenshot-download" />
      </div>

      {notice && <div className="ss-says-bar">{notice}</div>}
      {noticeOpen && partly && (
        <div className="ss-says-bar">
          <Note
            tone="warn" testId="screenshot-notice"
            action={<>
              {skippedNames.length > 0 && canUseBrowserCapture && <Button small onClick={onBrowserCapture} testId="screenshot-retry-browser">{t("screenshot.skippedRetry")}</Button>}
              <Button small kind="quiet" onClick={() => setNoticeOpen(false)}>{t("screenshot.dismiss")}</Button>
            </>}
          >
            {skippedNames.length > 0 && <p>{t("screenshot.skippedNotice", { names: skippedNames.join(", ") })}{!canUseBrowserCapture && ` ${t("screenshot.skippedNoRetry")}`}</p>}
            {!image.regionApplied && <p>{t("screenshot.regionNotApplied")}</p>}
            {image.scaledDown && <p>{t("screenshot.scaledDown", { max: MAX_IMAGE_SIDE })}</p>}
          </Note>
        </div>
      )}

      <div className="ss-stage" data-testid="screenshot-viewport">
        <canvas ref={canvasRef} role="img" aria-label={t("clawdle.capturePreview")} data-testid="screenshot-canvas" />
      </div>

      {status && (
        <div className="ss-foot" data-tone={status.kind === "error" ? "bad" : "good"} role={status.kind === "error" ? "alert" : "status"} data-testid="screenshot-status">
          <Icon name={status.kind === "error" ? "error" : "check_circle"} />
          <span>{status.text}</span>
          {status.kind === "saved" && canShowInFiles && <Button small icon="folder_open" onClick={() => dispatchOpenApp("files", { forceNew: true, meta: { path: SCREENSHOTS_DIR } })} testId="screenshot-show-in-files">{t("screenshot.showInFiles")}</Button>}
          <Button kind="quiet" small only icon="close" onClick={() => setStatus(null)} title={t("screenshot.dismiss")} aria-label={t("screenshot.dismiss")} />
        </div>
      )}

      <Dialog
        open={confirmLeave && dirty} onClose={() => setConfirmLeave(false)} alert title={t("screenshot.discardConfirm")} testId="screenshot-discard"
        actions={<>
          <Button onClick={() => setConfirmLeave(false)}>{t("screenshot.keepEditing")}</Button>
          <Button kind="danger" onClick={() => discardRef.current()} testId="screenshot-discard-yes">{t("screenshot.discard")}</Button>
        </>}
      />
    </div>
  );
}

export default memo(ScreenshotEditor);
