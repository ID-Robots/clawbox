"use client";

import { useState } from "react";
import { PairChallengeCard } from "@/components/ClawKeepPairChallengeCard";
import { Button, Facts, Field, Fold, Hero, Note, Pad, type Fact, type GemTone } from "@/components/kit";
import { deriveProtection, isBackupRunning, type ProtectionState } from "@/lib/clawkeep-protection";
import { useT } from "@/lib/i18n";
import { formatBytes, formatNextRun, timeAgo } from "../../clawkeep-ui";
import { archiverReady, readRefusal, refusalText } from "../model";
import { BackupDone, LargeArchives, RestoreDone, SkippedLinks } from "../Notices";
import Progress from "../Progress";
import type { ClawKeepPageProps } from "../types";

const SAYS: Record<ProtectionState, { tone: GemTone; title: string; about: string }> = {
  protected: { tone: "good", title: "clawkeep.status.protected", about: "clawkeep.status.protectedSub" },
  // Amber, not red: a box that was protected and has drifted is a different thing from one that never was.
  lapsed: { tone: "warn", title: "clawkeep.status.lapsed", about: "clawkeep.status.lapsedSub" },
  unprotected: { tone: "bad", title: "clawkeep.status.unprotected", about: "clawkeep.status.unprotectedSub" },
};

/** Is the box safe, and the one button that makes it so. */
export default function Now({ ck, status, pairing, go }: ClawKeepPageProps) {
  const { t, locale } = useT();
  const { agent, nowMs, busy } = ck;
  // The next copy's own name, handed over with the press.
  const [name, setName] = useState("");

  if (!status.paired) {
    return pairing.challenge ? (
      <PairChallengeCard challenge={pairing.challenge} phase={pairing.phase} onCancel={pairing.cancel} onGetNewCode={() => void pairing.start()} busy={pairing.starting} />
    ) : (
      <>
        <Hero tone="warn" title={t("ck.hero.unpairedTitle")} testId="clawkeep-hero"
          actions={<Button kind="main" icon="link" busy={pairing.starting} onClick={() => void pairing.start()}>{pairing.starting ? t("clawkeep.pair.connecting") : t("clawkeep.pair.button")}</Button>}>
          <p>{t("clawkeep.pair.description", { agent })}</p>
        </Hero>
        <Facts facts={[{ id: "account", name: t("ck.fact.account"), says: <span data-testid="clawkeep-state">{t("clawkeep.state.unpaired")}</span> }]} />
      </>
    );
  }

  // A run that goes on without this window is just as busy: `busy` only knows
  // the press that was made here, before the box has said "running".
  const working = busy === "restore" ? "restore" : busy === "backup" || isBackupRunning(status, nowMs) ? "backup" : null;
  const blocked = !status.daemonInstalled || !archiverReady(status);
  const protection = deriveProtection(status, nowMs);
  const says = SAYS[protection.state];
  // A copy that only got old needs its own sentence: "your last backup didn't
  // complete" is wrong when it did and nothing has run since. And a green stone
  // over a box with the automatic backup off is the truth about the copy and
  // silence about what comes next, so that is said too.
  const about = protection.reason === "stale" ? "clawkeep.status.staleSub"
    : protection.reason === "blocked" ? "clawkeep.status.blockedSub"
    : protection.state === "protected" && !status.schedule?.enabled ? "clawkeep.status.protectedOffSub"
    : says.about;
  // A run the box REFUSED has a reason, and "one retry" would send the owner of
  // a full account to a button that can only refuse again.
  const refusal = protection.reason === "error" ? readRefusal(status.lastRefusal) : null;

  const facts: Fact[] = [
    { id: "last", name: t("clawkeep.stat.lastBackup"), says: timeAgo(status.lastBackupAtMs, t, nowMs) },
    { id: "next", name: t("ck.fact.next"), says: status.schedule?.enabled ? formatNextRun(status.nextRunAtMs, t) : t("ck.fact.byHand"), onPress: () => go("when") },
    { id: "copies", name: t("clawkeep.stat.snapshots"), says: status.snapshotCount ? `${status.snapshotCount} · ${formatBytes(status.cloudBytes, locale)}` : t("ck.fact.noCopies"), onPress: () => go("copies") },
    { id: "account", name: t("ck.fact.account"), says: <span data-testid="clawkeep-state">{t("clawkeep.state.paired")}</span>, tone: "good", onPress: () => go("account") },
  ];

  return (
    <>
      {working ? <Progress kind={working} status={status} agent={agent} onReset={ck.onResetStuck} /> : (
        <Hero tone={says.tone} title={t(says.title)} testId="clawkeep-hero"
          actions={<>
            <Button kind="main" icon="backup" disabled={blocked} onClick={() => { void ck.onBackup(name); setName(""); }}>{protection.state === "protected" ? t("clawkeep.backupNow") : t("clawkeep.protectMyOpenclaw", { agent })}</Button>
            {!blocked && status.snapshotCount > 0 && <Button icon="history" onClick={() => go("copies")}>{t("clawkeep.restoreFromSnapshot")}</Button>}
          </>}>
          <p data-testid={refusal ? "clawkeep-refusal" : undefined}>{refusal ? refusalText(refusal, t, locale) : t(about, { agent, when: timeAgo(status.lastBackupAtMs, t, nowMs) })}</p>
          {name.trim() && <p>{t("ck.name.set", { name: name.trim() })}</p>}
        </Hero>
      )}
      {ck.backupResult && !working && <BackupDone result={ck.backupResult} />}
      {ck.restoreResult && !working && <RestoreDone result={ck.restoreResult} />}
      <Facts facts={facts} testId="clawkeep-facts" />
      {/* Beside the progress on purpose: the box names them before it sends. */}
      <LargeArchives status={status} />
      <SkippedLinks status={status} />
      {/* Finished, and it left some links out. Not said while it still sends. */}
      {(status.skippedLinkCount ?? 0) > 0 && status.lastHeartbeatStatus === "ok" && <p className="k-small" data-testid="clawkeep-skipped-links-summary">{t("clawkeep.skippedLinks.summary", { count: status.skippedLinkCount ?? 0 })}</p>}
      {(status.leftOutCount ?? 0) > 0 && <p className="k-small" data-testid="clawkeep-left-out">{t("clawkeep.leftOut.summary", { count: status.leftOutCount ?? 0, size: formatBytes(status.leftOutBytes ?? 0, locale) })}</p>}
      {!blocked && !working && (
        <Fold icon="label" title={t("ck.name")} about={t("ck.name.about")}>
          <Pad><Field quiet label={t("clawkeep.backup.nameLabel")} placeholder={t("clawkeep.backup.namePlaceholder")} value={name} maxLength={120} onChange={(e) => setName(e.target.value)} /></Pad>
        </Fold>
      )}
      {!status.encryptionConfigured && <Note tone="warn" live={false} action={<Button small onClick={() => ck.setPassphraseSetup({})}>{t("ck.what.passwordDo")}</Button>}>{t("ck.what.passwordOff")}</Note>}
    </>
  );
}
