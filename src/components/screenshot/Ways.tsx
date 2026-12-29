"use client";

import { Button, Fold, Icon, Note, Pad, Row, Segments, Switch } from "@/components/kit";
import type { CaptureOptions } from "@/components/screenshot/use-options";
import { RECORDING_LIMIT_MINUTES, RECORDING_LIMIT_SIZE, recordingNoticeIsError, recordingNoticeText } from "@/components/screenshot/recording-notice";
import { useRecordingClock } from "@/components/screenshot/recording-clock";
import { useT } from "@/lib/i18n";
import type { RecorderNotice, RecorderSnapshot, readRecordingAvailability } from "@/lib/screenshot/recorder";
import type { CaptureEngineId } from "@/lib/screenshot/session";
import { type CaptureMode, CAPTURE_SHORTCUTS } from "@/lib/screenshot/shortcuts";

export const DELAYS = [0, 3, 5] as const;
export const RECORD_NOTE_ID = "screenshot-record-unavailable";

/** The three things this app does, each a press. */
export function Ways({ recorder, unavailable, onCapture, onRecord }: { recorder: RecorderSnapshot; /** Video cannot be recorded here: the note under this says why. */ unavailable: boolean; onCapture: (mode: CaptureMode) => void; onRecord: () => void }) {
  const { t } = useT();
  const { phase } = recorder;
  const clock = useRecordingClock(phase === "recording" ? recorder.startedAt : null);
  const waiting = phase === "starting" || phase === "saving";
  return (
    <div className="ss-ways" role="group" aria-label={t("screenshot.captureTitle")}>
      <button type="button" className="k-btn ss-way" data-kind="main" onClick={() => onCapture("full")} data-testid="screenshot-capture-full">
        <Icon name="screenshot_monitor" /><strong>{t("screenshot.captureFull")}</strong><small>{t("screenshot.captureFullHint")}</small>
      </button>
      <button type="button" className="k-btn ss-way" data-kind="key" onClick={() => onCapture("region")} data-testid="screenshot-capture-region">
        <Icon name="screenshot_region" /><strong>{t("screenshot.captureRegion")}</strong><small>{t("screenshot.captureRegionHint")}</small>
      </button>
      {/* Always drawn: where this page cannot record, the note under it says why. */}
      <button
        type="button" className="k-btn ss-way" data-kind={phase === "recording" ? "danger" : "key"} onClick={onRecord} disabled={phase === "saving"}
        aria-describedby={unavailable ? RECORD_NOTE_ID : undefined} data-testid="screenshot-record" data-phase={phase}
      >
        {phase === "idle" ? <span className="k-i material-symbols-rounded ss-dot" aria-hidden="true">radio_button_checked</span> : <Icon name={phase === "recording" ? "stop_circle" : ""} spin={waiting} />}
        <strong>{t(phase === "recording" ? "screenshot.recordStop" : phase === "starting" ? "screenshot.cancel" : phase === "saving" ? "screenshot.recordSaving" : "screenshot.record")}</strong>
        {phase !== "saving" && <small>{phase === "recording" ? clock : t(phase === "starting" ? "screenshot.recordStartingHint" : "screenshot.recordHint")}</small>}
      </button>
    </div>
  );
}

/** What came of the last recording. */
export function RecorderSays({ notice, onClose }: { notice: RecorderNotice; onClose: () => void }) {
  const { t } = useT();
  return (
    <Note tone={recordingNoticeIsError(notice) ? "bad" : undefined} icon={recordingNoticeIsError(notice) ? undefined : "videocam"} testId="screenshot-record-notice" action={<Button small onClick={onClose}>{t("screenshot.dismiss")}</Button>}>
      {recordingNoticeText(notice, t)}
    </Note>
  );
}

/** Before it is taken: what is set each time stands open, how it works is behind a line that says how it is. */
export function How({ how, delay, onDelay, recordable, idle }: { how: CaptureOptions; delay: number; onDelay: (seconds: number) => void; recordable: boolean; idle: boolean }) {
  const { t } = useT();
  const { options, change, engine, browserCapture } = how;
  return (
    <div className="k-plate">
      {/* The browser asks before it takes one, so a wait would only be spent on its question. */}
      {engine === "dom" && (
        <Row label={t("screenshot.delay")} help={t("screenshot.delayHelp")} wrap>
          <Segments
            label={t("screenshot.delay")} value={String(delay)} onPick={(id) => onDelay(Number(id))}
            options={DELAYS.map((seconds) => ({ id: String(seconds), label: seconds === 0 ? t("screenshot.delayNone") : t("screenshot.delaySeconds", { seconds }) }))}
          />
        </Row>
      )}
      {recordable && (
        <Row label={t("screenshot.microphone")} help={t("screenshot.microphoneHint")}>
          <Switch on={options.microphone} onChange={(microphone) => change({ microphone })} label={t("screenshot.microphone")} disabled={!idle} testId="screenshot-microphone" />
        </Row>
      )}
      <Fold plain title={t("screenshot.how")} about={t(engine === "dom" ? "screenshot.howBox" : "screenshot.howBrowser")} buttonTestId="screenshot-how">
        <Row label={t("screenshot.engine")} help={<span data-testid="screenshot-engine-note">{t(engine === "display" ? "screenshot.engineBrowserNote" : "screenshot.engineBuiltInNote")}{!browserCapture && ` ${t("screenshot.engineBrowserUnavailable")}`}</span>} value={browserCapture ? undefined : t("screenshot.engineBuiltIn")} wrap>
          {browserCapture && (
            <Segments
              label={t("screenshot.engine")} value={engine} onPick={(next: CaptureEngineId) => change({ engine: next })}
              options={[{ id: "dom" as CaptureEngineId, label: t("screenshot.engineBuiltIn") }, { id: "display" as CaptureEngineId, label: t("screenshot.engineBrowser") }]}
            />
          )}
        </Row>
        <Row label={t("screenshot.hideWindow")}>
          <Switch on={options.hideWindow} onChange={(hideWindow) => change({ hideWindow })} label={t("screenshot.hideWindow")} testId="screenshot-hide-window" />
        </Row>
        {recordable && <Row label={t("screenshot.recordings")} help={<span data-testid="screenshot-record-note">{t("screenshot.recordNote", { minutes: RECORDING_LIMIT_MINUTES, size: RECORDING_LIMIT_SIZE })}</span>} />}
      </Fold>
    </div>
  );
}

/** Why there is no video at this address, and what to do about it. */
export function NoVideo({ why }: { why: Exclude<ReturnType<typeof readRecordingAvailability>, "ok"> }) {
  const { t } = useT();
  return (
    <div id={RECORD_NOTE_ID} data-testid={RECORD_NOTE_ID} className="ss-kept">
      {t(why === "insecure" ? "screenshot.recordInsecure" : "screenshot.recordUnsupported")}
    </div>
  );
}

export function Keys() {
  const { t } = useT();
  return (
    <Fold title={t("screenshot.shortcuts")} icon="keyboard">
      {CAPTURE_SHORTCUTS.map((shortcut) => (
        <Row key={shortcut.id} label={t(shortcut.labelKey)}><span className="ss-keys">{shortcut.keys.map((keys) => <kbd key={keys}>{keys}</kbd>)}</span></Row>
      ))}
      <Pad><p className="ss-kept">{t("screenshot.shortcutsNote")}</p><p className="ss-kept">{t("screenshot.openHint")}</p></Pad>
    </Fold>
  );
}
