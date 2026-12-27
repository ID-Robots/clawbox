"use client";

import type { ReactNode } from "react";
import { useT } from "@/lib/i18n";
import { formatBytes } from "@/lib/format-bytes";
import { progressPercent, type InstallOutcome, type InstallProgress } from "@/lib/install-stream";
import { Bar, Fold, Note } from "../kit";

/**
 * One of the extra settings under Settings → AI → On this box: a line saying
 * what it is, and the rest one press away. Mounted while it is shut, because it
 * goes on following a download that is running.
 */
export function Card({ title, hint, busy, testId, children }: { title: string; hint?: ReactNode; busy?: boolean; testId: string; children: ReactNode }) {
  return <Fold plain keep title={title} about={hint} testId={testId} buttonTestId={`${testId}-open`}><div aria-busy={busy || undefined}>{children}</div></Fold>;
}

/**
 * What a download costs against what the box has, said BEFORE the button is
 * pressed. A box whose disk would not answer shows the size alone rather than
 * inventing a free figure.
 */
export function DiskNote({ requiredBytes, freeBytes, locale, testId }: { requiredBytes: number | null; freeBytes: number | null; locale?: string; testId?: string }) {
  const { t } = useT();
  const need = requiredBytes === null ? null : formatBytes(requiredBytes, locale);
  const free = freeBytes === null ? null : formatBytes(freeBytes, locale);
  if (!need && !free) return null;
  return (
    <span data-testid={testId}>
      {need && free ? t("localModels.install.diskBoth", { need, free }) : need ? t("localModels.install.diskNeed", { need }) : t("localModels.install.diskFree", { free: free as string })}
    </span>
  );
}

/** An install under way: the last line the route sent, and a bar when it sent enough bytes to draw one. */
export function InstallProgressView({ progress, testId }: { progress: InstallProgress | null; testId: string }) {
  const percent = progressPercent(progress);
  if (!progress) return null;
  return (
    <div className="set-meter" data-testid={testId}>
      {progress.status && <p role="status" aria-live="polite" className="k-small">{progress.status}</p>}
      {percent !== null && <div data-testid={`${testId}-bar`}><Bar percent={percent} label={progress.status || `${percent}%`} /></div>}
    </div>
  );
}

/** How it ended, on the row it was pressed on, where it can be pressed again: installed, failed with the box's reason, or stopped by the owner (not in red). */
export function InstallOutcomeView({ outcome, testId }: { outcome: InstallOutcome | null; testId: string }) {
  const { t } = useT();
  if (!outcome) return null;
  if (outcome.cancelled) return <p role="status" className="k-small" data-testid={testId}>{t("backgroundTasks.cancelled")}</p>;
  return (
    <Note tone={outcome.ok ? "good" : "bad"} testId={testId}>
      {outcome.ok ? t("localModels.install.installed") : t("localModels.install.failed", { reason: outcome.error ?? t("localModels.error.changeFailed") })}
    </Note>
  );
}
