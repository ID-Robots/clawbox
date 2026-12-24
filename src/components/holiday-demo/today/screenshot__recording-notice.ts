import type { RecorderNotice } from "@/lib/screenshot/recorder";
import { MAX_RECORDING_BYTES, MAX_RECORDING_MS } from "@/lib/screenshot/recording-files";

/**
 * The screen recorder's notices (TASK-2995) in the owner's words, for the
 * Screenshot window and the desktop's toast alike: why a recording never
 * started, or how one ended and where what was recorded went.
 */

type Translate = (key: string, params?: Record<string, string | number>) => string;

export const RECORDING_LIMIT_MINUTES = Math.round(MAX_RECORDING_MS / 60_000);
export const RECORDING_LIMIT_SIZE = `${Math.round(MAX_RECORDING_BYTES / 1024 ** 3)} GB`;

const PROBLEM_KEYS = {
  insecure: "screenshot.recordInsecure",
  unsupported: "screenshot.recordUnsupported",
  cancelled: "screenshot.recordCancelled",
  micDenied: "screenshot.recordMicDenied",
  micMissing: "screenshot.recordMicMissing",
  startFailed: "screenshot.recordStartFailed",
  diskFull: "screenshot.recordDiskFull",
} as const;

const END_KEYS = {
  stopped: null,
  limitLength: "screenshot.recordEndLimitLength",
  limitSize: "screenshot.recordEndLimitSize",
  diskFull: "screenshot.recordEndDiskFull",
  uploadFailed: "screenshot.recordEndUploadFailed",
  recorderFailed: "screenshot.recordEndRecorderFailed",
} as const;

export function recordingNoticeText(notice: RecorderNotice, t: Translate): string {
  if (notice.kind === "problem") return t(PROBLEM_KEYS[notice.problem]);
  const parts: string[] = [];
  const reason = END_KEYS[notice.end];
  if (reason) parts.push(t(reason, { minutes: RECORDING_LIMIT_MINUTES, size: RECORDING_LIMIT_SIZE }));
  if (notice.saved) {
    parts.push(t("screenshot.recordSavedAs", { name: notice.saved.name }));
    if (!notice.saved.finalized) parts.push(t("screenshot.recordSavedRaw"));
  } else {
    parts.push(
      t(notice.saveFailed ? "screenshot.recordSaveFailed" : notice.unconfirmed ? "screenshot.recordSaveUnconfirmed" : "screenshot.recordNothing"),
    );
  }
  if (notice.partial && (notice.saved || notice.unconfirmed)) parts.push(t("screenshot.recordSavedPart"));
  return parts.join(" ");
}

/** Whether a notice reports something that went wrong (red) or not (neutral). */
export function recordingNoticeIsError(notice: RecorderNotice): boolean {
  if (notice.kind === "problem") return notice.problem !== "cancelled";
  return notice.end !== "stopped" || notice.saveFailed || notice.partial || !notice.saved?.finalized;
}
