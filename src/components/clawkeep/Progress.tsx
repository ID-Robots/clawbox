"use client";

import { useEffect, useState } from "react";
import { Button, Hero, Pad, Section, Working } from "@/components/kit";
import { boxNowMs } from "@/lib/box-clock";
import { useT } from "@/lib/i18n";
import { formatBytes } from "../clawkeep-ui";
import { RESET_HINT_AFTER_MS, STEP_LABEL_KEYS, type ClawKeepStatus } from "./model";

/** A backup or a restore on its way: what is happening now and how far it is. */
export default function Progress({ kind, status, agent, onReset }: { kind: "backup" | "restore"; status: ClawKeepStatus; agent: string; onReset: () => void }) {
  const { t, locale } = useT();
  // Sampled by a tick, so the drawing itself reads no clock. The box's own, as
  // the upload's start and the heartbeat are stamped on it.
  const [nowMs, setNowMs] = useState(0);
  useEffect(() => {
    const tick = () => setNowMs(boxNowMs());
    tick();
    const id = window.setInterval(tick, 1000);
    return () => window.clearInterval(id);
  }, []);
  const backup = kind === "backup";
  // Sending is the only part whose size is known; the others only go on.
  const total = backup ? status.uploadBytesTotal : 0;
  const done = Math.min(status.uploadBytesDone ?? 0, total);
  const sending = total > 0 && status.uploadStartedAtMs > 0 && nowMs > 0;
  const speed = sending ? done / Math.max(0.001, (nowMs - status.uploadStartedAtMs) / 1000) : 0;
  const step = backup ? STEP_LABEL_KEYS[status.currentStep] : undefined;
  const says = step ? t(step) : backup ? t("clawkeep.progress.backupFallback") : t("clawkeep.progress.restoreFallback", { agent });
  // Only ever an offer: a big box may send for hours. Not for a restore, where
  // stopping to look at it would be dangerous.
  const quiet = backup && status.lastHeartbeatAtMs > 0 && nowMs > 0 && nowMs - status.lastHeartbeatAtMs > RESET_HINT_AFTER_MS;
  return (
    <>
      <Hero tone="busy" title={backup ? t("clawkeep.progress.backupTitle", { agent }) : t("clawkeep.progress.restoreTitle")} testId="clawkeep-progress">
        <p>{says}</p>
      </Hero>
      <Section>
        <Pad>
          <Working label={backup ? t("clawkeep.progress.backupAria") : t("clawkeep.progress.restoreAria")} percent={sending ? (done / total) * 100 : null} tone={backup ? undefined : "warn"} />
          {sending && (
            <p className="k-split k-small">
              <span>{t("ck.hero.busyUpload", { done: formatBytes(done, locale), total: formatBytes(total, locale) })}</span>
              <span>{formatBytes(Math.round(speed), locale)}/s</span>
            </p>
          )}
          <p className="k-split">
            <span>{backup ? t("clawkeep.progress.backupHint") : t("clawkeep.progress.restoreHint")}</span>
            {quiet && <Button kind="quiet" small onClick={onReset}>{t("clawkeep.progress.resetStuck")}</Button>}
          </p>
        </Pad>
      </Section>
    </>
  );
}
