"use client";

import { memo, useEffect, useRef, useState } from "react";
import { Icon } from "@/components/file-icons";
import { openImageInClawdle, prepareBitmap } from "@/components/clawdle/open-image";
import { bitmapToBlob } from "@/components/screenshot/render";
import { useT } from "@/lib/i18n";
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
}

interface Status {
  kind: "ok" | "error" | "saved";
  text: string;
}

function ToolButton({
  icon,
  label,
  disabled = false,
  onClick,
  testId,
}: {
  icon: string;
  label: string;
  disabled?: boolean;
  onClick: () => void;
  testId?: string;
}) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      aria-disabled={disabled || undefined}
      onClick={disabled ? undefined : onClick}
      data-testid={testId}
      className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-lg text-[var(--text-secondary)] transition-colors hover:bg-white/[0.08] hover:text-[var(--text-primary)] ${
        disabled ? "cursor-default opacity-35 hover:bg-transparent" : "cursor-pointer"
      }`}
    >
      <Icon name={icon} size={20} />
    </button>
  );
}

function ScreenshotEditor({ image, onBack, onDirtyChange, onSaved, canUseBrowserCapture, onBrowserCapture, canShowInFiles }: ScreenshotEditorProps) {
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
              : t("screenshot.saveFailed");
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
    if (dirty) setConfirmLeave(true);
    else onBack();
  };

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

  return (
    <div
      ref={rootRef}
      tabIndex={-1}
      onKeyDown={onKeyDown}
      className="flex h-full min-h-0 flex-col bg-[var(--bg-deep)] text-[var(--text-primary)] outline-none"
      data-testid="screenshot-editor"
    >
      {/* Actions */}
      <div className="flex shrink-0 flex-wrap items-center gap-1 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1.5">
        <ToolButton icon="arrow_back" label={t("screenshot.back")} onClick={leave} testId="screenshot-back" />
        <span className="ml-1 hidden shrink-0 text-xs tabular-nums text-[var(--text-muted)] md:inline" data-testid="screenshot-size">
          {formatSize(image.bitmap)}
        </span>
        <span className="min-w-2 flex-1" />
        {canShowInFiles && (
          <button
            type="button"
            onClick={() => void edit()}
            disabled={!!busy}
            title={t("clawdle.editHint")}
            className="flex h-9 shrink-0 cursor-pointer items-center gap-1.5 rounded-lg bg-[var(--coral-bright)] px-3 text-sm font-medium text-white hover:brightness-110 disabled:cursor-default disabled:opacity-50"
            data-testid="screenshot-edit"
          >
            <Icon name={busy === "edit" ? "progress_activity" : "draw"} size={18} className={busy === "edit" ? "motion-safe:animate-spin" : ""} />
            {t("clawdle.edit")}
          </button>
        )}
        <button
          type="button"
          onClick={() => void save("png")}
          disabled={!!busy}
          className="flex h-9 shrink-0 cursor-pointer items-center gap-1.5 rounded-lg bg-white/[0.08] px-3 text-sm text-[var(--text-primary)] hover:bg-white/[0.14] disabled:cursor-default disabled:opacity-50"
          data-testid="screenshot-save-png"
        >
          <Icon name={busy === "png" ? "progress_activity" : "save"} size={18} className={busy === "png" ? "motion-safe:animate-spin" : ""} />
          {t("screenshot.savePng")}
        </button>
        <button
          type="button"
          onClick={() => void save("jpg")}
          disabled={!!busy}
          className="flex h-9 shrink-0 cursor-pointer items-center gap-1.5 rounded-lg bg-white/[0.08] px-3 text-sm text-[var(--text-primary)] hover:bg-white/[0.14] disabled:cursor-default disabled:opacity-50"
          data-testid="screenshot-save-jpg"
        >
          {busy === "jpg" && <Icon name="progress_activity" size={18} className="motion-safe:animate-spin" />}
          {t("screenshot.saveJpg")}
        </button>
        <ToolButton icon="download" label={t("screenshot.download")} disabled={!!busy} onClick={() => void download()} testId="screenshot-download" />
        <ToolButton icon="content_copy" label={t("screenshot.copy")} disabled={!!busy} onClick={() => void copy()} testId="screenshot-copy" />
      </div>

      {confirmLeave && (
        <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-amber-500/30 bg-amber-500/10 px-3 py-2 text-sm" role="alertdialog" data-testid="screenshot-discard">
          <Icon name="warning" size={18} color="#fbbf24" />
          <span className="min-w-0 flex-1">{t("screenshot.discardConfirm")}</span>
          <button type="button" onClick={onBack} className="cursor-pointer rounded-lg bg-red-500/80 px-3 py-1.5 text-sm font-medium text-white hover:bg-red-500" data-testid="screenshot-discard-yes">
            {t("screenshot.discard")}
          </button>
          <button type="button" onClick={() => setConfirmLeave(false)} className="cursor-pointer rounded-lg bg-white/[0.08] px-3 py-1.5 text-sm hover:bg-white/[0.14]">
            {t("screenshot.keepEditing")}
          </button>
        </div>
      )}

      {noticeOpen && (skippedNames.length > 0 || !image.regionApplied || image.scaledDown) && (
        <div className="flex shrink-0 items-start gap-2 border-b border-amber-500/30 bg-amber-500/10 px-3 py-2 text-sm" role="status" data-testid="screenshot-notice">
          <Icon name="info" size={18} color="#fbbf24" className="mt-0.5 shrink-0" />
          <div className="min-w-0 flex-1 space-y-1">
            {skippedNames.length > 0 && (
              <p>
                {t("screenshot.skippedNotice", { names: skippedNames.join(", ") })}{" "}
                {!canUseBrowserCapture && <span className="text-[var(--text-secondary)]">{t("screenshot.skippedNoRetry")}</span>}
              </p>
            )}
            {!image.regionApplied && <p>{t("screenshot.regionNotApplied")}</p>}
            {image.scaledDown && <p>{t("screenshot.scaledDown", { max: MAX_IMAGE_SIDE })}</p>}
            {skippedNames.length > 0 && canUseBrowserCapture && (
              <button
                type="button"
                onClick={onBrowserCapture}
                className="cursor-pointer rounded-lg bg-white/[0.1] px-3 py-1.5 text-sm hover:bg-white/[0.18]"
                data-testid="screenshot-retry-browser"
              >
                {t("screenshot.skippedRetry")}
              </button>
            )}
          </div>
          <button
            type="button"
            onClick={() => setNoticeOpen(false)}
            title={t("screenshot.dismiss")}
            aria-label={t("screenshot.dismiss")}
            className="cursor-pointer rounded-md p-1 text-[var(--text-secondary)] hover:bg-white/[0.08] hover:text-[var(--text-primary)]"
          >
            <Icon name="close" size={18} />
          </button>
        </div>
      )}

      {/* The picture */}
      <div className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden bg-[#0b0f17] p-4" data-testid="screenshot-viewport">
        <canvas
          ref={canvasRef}
          aria-label={t("clawdle.capturePreview")}
          data-testid="screenshot-canvas"
          className="block max-h-full max-w-full object-contain shadow-[0_0_0_1px_rgba(255,255,255,0.08),0_12px_40px_rgba(0,0,0,0.5)]"
        />
      </div>

      {status && (
        <div
          className={`flex shrink-0 items-center gap-2 border-t px-3 py-2 text-sm ${
            status.kind === "error" ? "border-red-500/30 bg-red-500/10 text-red-200" : "border-emerald-500/30 bg-emerald-500/10 text-emerald-100"
          }`}
          role={status.kind === "error" ? "alert" : "status"}
          data-testid="screenshot-status"
        >
          <Icon name={status.kind === "error" ? "error" : "check_circle"} size={18} className="shrink-0" />
          <span className="min-w-0 flex-1">{status.text}</span>
          {status.kind === "saved" && canShowInFiles && (
            <button
              type="button"
              onClick={() => dispatchOpenApp("files", { forceNew: true, meta: { path: SCREENSHOTS_DIR } })}
              className="shrink-0 cursor-pointer rounded-lg bg-white/[0.1] px-3 py-1.5 text-sm hover:bg-white/[0.18]"
              data-testid="screenshot-show-in-files"
            >
              {t("screenshot.showInFiles")}
            </button>
          )}
          <button
            type="button"
            onClick={() => setStatus(null)}
            title={t("screenshot.dismiss")}
            aria-label={t("screenshot.dismiss")}
            className="shrink-0 cursor-pointer rounded-md p-1 hover:bg-white/[0.08]"
          >
            <Icon name="close" size={18} />
          </button>
        </div>
      )}
    </div>
  );
}

export default memo(ScreenshotEditor);
