"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { formatBytes } from "@/lib/format-bytes";
import { useT } from "@/lib/i18n";
import { findRunningBackgroundTask } from "@/lib/background-task-client";
import { WHISPER_SIZE_DOWNLOAD_KIND } from "@/lib/background-task-kinds";
import { BackgroundTaskInline } from "@/components/BackgroundTaskProgress";
import { Button, Pad, Row, Status } from "@/components/kit";
import { Card, DiskNote, InstallOutcomeView, InstallProgressView } from "@/components/local-ai/ui";
import { describeRefusal, useStreamedInstall } from "@/components/local-ai/use-streamed-install";
import { useRealClawBoxOnly } from "@/components/RealClawBoxOnlyDialog";

/**
 * Settings → Local AI → the size this box transcribes with.
 *
 * Whisper arrives as `base` on every box. The other three are one click away
 * (the owner's decision, 2026-09-14) and the card is honest about what the
 * click costs: the download's size against the box's free space, before the
 * button, and the same refusal the route would give if it does not fit.
 *
 * SWAPPING DOES NOT INTERRUPT TRANSCRIPTION. The route fetches the new weights
 * whole before it points the unit at them, so until the download finishes the
 * microphone keeps using the size that is already here — and the restart is a
 * `try-restart`, so an engine that was off stays off. The card says which of
 * those two happened rather than claiming the change is live.
 */

interface SizeRow {
  id: string;
  bytes: number;
  cached: boolean;
  diskBytes: number | null;
}

interface WhisperState {
  installed: boolean;
  running: boolean;
  active: string | null;
  sizes: SizeRow[];
  freeBytes: number | null;
  reserveBytes: number;
}

function isState(value: unknown): value is WhisperState {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  if (typeof v.installed !== "boolean") return false;
  if (!Array.isArray(v.sizes)) return false;
  return v.sizes.every((s) => {
    const row = s as Record<string, unknown>;
    return typeof row?.id === "string" && typeof row?.bytes === "number" && typeof row?.cached === "boolean";
  });
}

export default function WhisperSizesCard({ onChanged }: { onChanged?: () => void }) {
  const { t, locale } = useT();
  const [state, setState] = useState<WhisperState | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const install = useStreamedInstall();
  // Download/Use put an on-device model to work: on a trial box they open the
  // real-ClawBox-only pop-up instead (Remove only frees disk, and stays).
  const { gate: realOnlyGate, dialog: realOnlyDialog } = useRealClawBoxOnly();

  const refresh = useCallback(async () => {
    try {
      const res = await fetch("/setup-api/whisper", { cache: "no-store" });
      const data = res.ok ? await res.json() : null;
      if (isState(data)) setState(data);
    } catch {
      /* keep the last good reading rather than blanking the card */
    }
  }, []);

  useEffect(() => { void refresh(); }, [refresh]);

  // RE-ATTACH. A size download is a background task of the box: a Settings
  // reopened while one runs follows it again on its own row, with its
  // progress, its Cancel and its verdict. Once per mount.
  const { follow } = install;
  const attachedRef = useRef(false);
  useEffect(() => {
    if (attachedRef.current) return;
    let alive = true;
    void findRunningBackgroundTask([WHISPER_SIZE_DOWNLOAD_KIND]).then(async (task) => {
      const size = typeof task?.meta?.size === "string" ? task.meta.size : null;
      if (!alive || !task || !size || attachedRef.current) return;
      attachedRef.current = true;
      const ok = await follow(size, task.id);
      await refresh();
      if (ok) onChanged?.();
    });
    return () => { alive = false; };
  }, [follow, onChanged, refresh]);

  const use = async (size: string) => {
    if (realOnlyGate("localAi")) return;
    setNote(null);
    const ok = await install.run(size, (signal) => fetch("/setup-api/whisper", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ size }),
      signal,
    }));
    await refresh();
    if (ok) onChanged?.();
  };

  const remove = async (size: string) => {
    setRemoving(size);
    setNote(null);
    install.reset();
    try {
      const res = await fetch(`/setup-api/whisper?size=${encodeURIComponent(size)}`, { method: "DELETE" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setNote(describeRefusal(t, locale, data as Record<string, unknown>));
        return;
      }
      const freed = typeof data?.freedBytes === "number" ? formatBytes(data.freedBytes, locale) : null;
      if (freed) setNote(t("localModels.install.freed", { size: freed }));
      if (isState(data)) setState((prev) => (prev ? { ...prev, ...data } : prev));
      await refresh();
      onChanged?.();
    } catch {
      setNote(t("localModels.error.unreachable"));
    } finally {
      setRemoving(null);
    }
  };

  if (!state) return null;

  const anyBusy = install.busy !== null || removing !== null;
  return (
    <Card testId="local-ai-whisper-card" title={t("localModels.whisper.title")} hint={t("localModels.whisper.hint")} busy={anyBusy}>
      {!state.installed ? <Pad testId="local-ai-whisper-absent"><p className="k-small">{t("localModels.whisper.notInstalled")}</p></Pad> : (
        <ul className="set-rows">
          {state.sizes.map((size) => {
            const active = state.active === size.id;
            const busy = install.busy === size.id;
            return (
              <li key={size.id}>
                <Row wrap testId={`local-ai-whisper-${size.id}`} label={<span style={{ textTransform: "capitalize" }}>{size.id}</span>}
                  help={size.cached ? t("localModels.disk", { size: formatBytes(size.diskBytes ?? size.bytes, locale) ?? "" }) : <DiskNote requiredBytes={size.bytes} freeBytes={state.freeBytes} locale={locale} testId={`local-ai-whisper-disk-${size.id}`} />}>
                  {active && <Status tone="good" testId={`local-ai-whisper-active-${size.id}`}>{t("localModels.whisper.active")}</Status>}
                  {!active && <Button small busy={busy} disabled={anyBusy} onClick={() => void use(size.id)} testId={`local-ai-whisper-use-${size.id}`}>{busy ? t("localModels.install.downloading") : t(size.cached ? "localModels.whisper.use" : "localModels.install.download")}</Button>}
                  {size.cached && !active && <Button small kind="quiet" tone="bad" disabled={anyBusy} onClick={() => void remove(size.id)} testId={`local-ai-whisper-remove-${size.id}`}>{t(removing === size.id ? "localModels.install.removing" : "localModels.install.remove")}</Button>}
                </Row>
                {busy && <Pad>{install.taskId ? <BackgroundTaskInline taskId={install.taskId} testId={`local-ai-whisper-task-${size.id}`} /> : <InstallProgressView progress={install.progress} testId={`local-ai-whisper-progress-${size.id}`} />}</Pad>}
              </li>
            );
          })}
        </ul>
      )}
      {(install.outcome || note) && <Pad><InstallOutcomeView outcome={install.outcome} testId="local-ai-whisper-outcome" />{note && <p role="status" className="k-small" data-testid="local-ai-whisper-note">{note}</p>}</Pad>}
      {realOnlyDialog}
    </Card>
  );
}
