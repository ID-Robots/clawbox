"use client";

import { useState } from "react";
import type { ClawKeepMemoryStatus } from "@/lib/clawkeep-memory";
import { useT } from "@/lib/i18n";
import { formatBytes, formatDuration } from "../clawkeep-ui";
import { Button, Dialog, Fold, Row } from "../kit";
import type { MemoryIndex } from "./use-index";

/** The numbers, the names and the big repair: for whoever helps the owner, one press away. */
export default function Details({ status, index, paused, advised }: { status: ClawKeepMemoryStatus; index: MemoryIndex; paused: boolean; /** The page above already offers the big repair. */ advised: boolean }) {
  const { t, locale } = useT();
  const [sure, setSure] = useState(false);
  const { run } = status;
  const n = (value: number) => value.toLocaleString(locale);
  // Who started it, what it did and how long it took — the record carries all
  // three, and without them a scheduled pass was indistinguishable from a
  // click, and "Index now" on an empty index (which runs a full build, see
  // resolveIndexMode) looked like the incremental pass it was not. Empty on
  // an old state file, and skipped.
  const last = [
    run.trigger === "schedule" ? t("clawkeep.memory.triggerSchedule") : run.trigger === "manual" ? t("clawkeep.memory.triggerManual") : "",
    run.mode === "full" ? t("clawkeep.memory.modeFull") : run.mode === "incremental" ? t("clawkeep.memory.modeIncremental") : "",
    run.finishedAtMs > 0 && run.durationMs > 0 ? formatDuration(run.durationMs) : "",
  ].filter(Boolean).join(" · ");
  return (
    <section>
      <Fold title={t("mem.details.title")} about={t("mem.details.about")} icon="info" testId="memory-shard-details" buttonTestId="memory-shard-details-open">
        <Row label={t("clawkeep.memory.pending")} value={n(status.pendingFiles)} />
        <Row label={t("clawkeep.memory.failed")} value={n(status.failedItems)} />
        <Row label={t("clawkeep.memory.sources")} value={n(status.sourceCount)} />
        <Row label={t("clawkeep.memory.chunks")} help={t("mem.details.piecesHelp")} value={n(status.chunks)} />
        <Row label={t("clawkeep.memory.indexSize")} value={status.indexBytes ? formatBytes(status.indexBytes, locale) : "—"} />
        <Row label={t("mem.details.model")} value={status.provider ? status.model || status.provider : t("clawkeep.memory.noModel")} />
        {/* The fingerprint is what makes "this index belongs to this model"
            checkable without printing a path or a key. */}
        {status.fingerprint && <Row label={t("clawkeep.memory.fingerprint")} help={t("clawkeep.memory.fingerprintHelp")} value={<span className="k-code">{status.fingerprint}</span>} />}
        {last && <Row label={t("clawkeep.memory.lastRun")} value={last} />}
        <Row label={t("clawkeep.memory.fullReindex")} help={t("mem.details.fullHelp")} wrap>
          {!advised && <Button small disabled={index.busy !== null || index.running || paused} onClick={() => setSure(true)} testId="memory-shard-full-reindex">{t("clawkeep.memory.fullReindex")}</Button>}
        </Row>
      </Fold>
      <FullQuestion open={sure} onClose={() => setSure(false)} onGo={() => void index.startIndex("full")} />
    </section>
  );
}

/** Reading everything again keeps the box busy for a long time, so it asks. */
export function FullQuestion({ open, onClose, onGo }: { open: boolean; onClose: () => void; onGo: () => void }) {
  const { t } = useT();
  return (
    <Dialog open={open} onClose={onClose} title={t("clawkeep.memory.confirmFullTitle")} testId="memory-shard-full-question"
      actions={<><Button kind="quiet" onClick={onClose}>{t("cancel")}</Button><Button kind="main" onClick={() => { onClose(); onGo(); }} testId="memory-shard-full-confirm">{t("clawkeep.memory.fullReindex")}</Button></>}>
      <p>{t("clawkeep.memory.confirmFullBody")}</p>
    </Dialog>
  );
}
