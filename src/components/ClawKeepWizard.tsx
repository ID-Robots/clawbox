"use client";

import { useState } from "react";
import { useT } from "@/lib/i18n";
import ClawKeepArt from "./ClawKeepArt";
import { PairChallengeCard } from "./ClawKeepPairChallengeCard";
import { PasswordForm, passwordReady } from "./clawkeep/dialogs";
import { Weekdays } from "./clawkeep/pages/When";
import { usePairing } from "./clawkeep/use-pairing";
import { Button, Buttons, Field, Note, PageHeader, Row, Section, Segments, Switch } from "./kit";
import "./clawkeep/clawkeep.css";

/**
 * ClawKeep's first-run wizard: what it is, pair the box with the portal, seal
 * the backups with a passphrase, and pick when they run. Shown inside the
 * ClawKeep window until the owner finishes it (`status.setupComplete`) or the
 * box is paired.
 *
 * Same shape as the Coding Agent's and Memory Shard's wizards, deliberately:
 * an intro face with no card chrome and the artwork on top, then carded
 * steps, and a completion flag written only at the very end. Every step goes
 * through the routes the dashboard already uses — this is an onboarding path
 * over them, never the only way to change any of it.
 */

type Step = "intro" | "pair" | "protect" | "schedule";

/** The slice of the status the wizard reads; the dashboard's type is wider. */
export interface ClawKeepWizardStatus {
  paired: boolean;
  encryptionConfigured?: boolean;
  schedule?: {
    enabled: boolean;
    frequency: "daily" | "weekly";
    timeOfDay: string;
    weekday: number;
    retentionKeepLast: number;
  };
}

export default function ClawKeepWizard({
  status,
  agent,
  onStatusChanged,
  onDone,
}: {
  status: ClawKeepWizardStatus;
  /** The name of the agent this box archives — "OpenClaw" or "Hermes". */
  agent: string;
  /** Re-read the status: pairing and the passphrase change it under the wizard. */
  onStatusChanged: () => Promise<void> | void;
  onDone: () => void;
}) {
  const { t } = useT();
  const [step, setStep] = useState<Step>("intro");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // ─── Step 1: linking the account — the app's own loop (use-pairing.ts) ───
  const pairing = usePairing(onStatusChanged);

  // ─── Step 2: the passphrase — the dashboard's modal, as a step ───
  const [pw, setPw] = useState("");
  const [confirm, setConfirm] = useState("");
  const [acknowledged, setAcknowledged] = useState(false);
  const passphraseOk = passwordReady(pw, confirm, acknowledged);

  const savePassphrase = async () => {
    setBusy("protect");
    setError(null);
    try {
      const res = await fetch("/setup-api/clawkeep/encryption", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ passphrase: pw, confirm }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(body.error || `HTTP ${res.status}`);
      }
      await onStatusChanged();
      setStep("schedule");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  // ─── Step 3: when it runs, then done ───
  const [autoBackup, setAutoBackup] = useState(true);
  const [frequency, setFrequency] = useState<"daily" | "weekly">(status.schedule?.frequency ?? "daily");
  const [time, setTime] = useState(status.schedule?.timeOfDay ?? "03:00");
  const [weekday, setWeekday] = useState(status.schedule?.weekday ?? 0);
  const [firstBackup, setFirstBackup] = useState(true);

  const markDone = async () => {
    const res = await fetch("/setup-api/clawkeep/setup", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ setupComplete: true }),
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(body.error || t("clawkeep.setup.finishFailed"));
    }
  };

  const finish = async () => {
    setBusy("finish");
    setError(null);
    try {
      // The whole object, under the route's own names. The route keeps any
      // field a body leaves out; this step still sends all five, carrying the
      // retention count over from the status, so what is saved is what it shows.
      const saved = await fetch("/setup-api/clawkeep/schedule", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          enabled: autoBackup,
          frequency,
          timeOfDay: time,
          weekday,
          retentionKeepLast: status.schedule?.retentionKeepLast ?? 0,
        }),
      });
      if (!saved.ok) {
        const body = (await saved.json().catch(() => ({}))) as { error?: string };
        throw new Error(body.error || t("clawkeep.setup.scheduleFailed"));
      }
      await markDone();
      if (firstBackup && status.paired) {
        // Fire and forget: the dashboard the owner lands on shows the run.
        fetch("/setup-api/clawkeep/backup", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })
          .catch(() => { /* the dashboard says so if it did not start */ });
      }
      onDone();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  /** Leave the wizard without pairing: the dashboard's own Pair card waits. */
  const skip = async () => {
    setBusy("skip");
    setError(null);
    try {
      await markDone();
      onDone();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const stepNumber = step === "pair" ? 1 : step === "protect" ? 2 : 3;
  const TOTAL_STEPS = 3;
  const said = step === "pair" ? pairing.error ?? error : error;
  const trouble = said && <Note tone="bad">{said}</Note>;
  const to = (next: Step) => { setError(null); setStep(next); };

  if (step === "intro") {
    return (
      <div className="k-center" data-testid="clawkeep-wizard">
        <div className="ck-intro">
          <div className="k-art"><ClawKeepArt /></div>
          <PageHeader title={t("clawkeep.setup.introTitle")} about={t("clawkeep.setup.introBody", { agent })} />
          <Buttons>
            <Button kind="main" icon="shield_lock" onClick={() => to(status.paired ? "protect" : "pair")} testId="clawkeep-wizard-enable">{t("clawkeep.setup.enable")}</Button>
            <Button kind="quiet" busy={busy === "skip"} disabled={busy !== null} onClick={() => void skip()} testId="clawkeep-wizard-skip">{busy === "skip" ? t("clawkeep.setup.working") : t("clawkeep.setup.skip")}</Button>
          </Buttons>
          {trouble}
        </div>
      </div>
    );
  }

  const top = (title: string, about: string) => (
    <header>
      <p className="k-small" data-testid="clawkeep-wizard-step">{t("clawkeep.setup.stepOf", { n: stepNumber, total: TOTAL_STEPS })}</p>
      <PageHeader title={title} about={about} />
    </header>
  );
  const back = (to_: Step) => <Button kind="quiet" icon="chevron_left" disabled={busy !== null} onClick={() => to(to_)}>{t("clawkeep.setup.back")}</Button>;

  return (
    <div className="k-form ck-steps" data-testid="clawkeep-wizard">
      {step === "pair" && (
        <>
          {top(t("clawkeep.setup.pairTitle"), t("clawkeep.pair.description", { agent }))}
          {status.paired ? (
            <Note tone="good" testId="clawkeep-wizard-paired">{t("clawkeep.setup.paired")}</Note>
          ) : pairing.challenge ? (
            <PairChallengeCard challenge={pairing.challenge} phase={pairing.phase} onCancel={pairing.cancel} onGetNewCode={() => void pairing.start()} busy={pairing.starting} />
          ) : (
            <Button kind="main" icon="link" busy={pairing.starting} onClick={() => void pairing.start()} testId="clawkeep-wizard-pair">{pairing.starting ? t("clawkeep.pair.connecting") : t("clawkeep.pair.button")}</Button>
          )}
          {trouble}
          <div className="k-foot">
            {back("intro")}
            <Button kind={status.paired ? "main" : "key"} disabled={!status.paired} onClick={() => to("protect")} testId="clawkeep-wizard-next">{t("clawkeep.setup.next")}</Button>
          </div>
        </>
      )}

      {step === "protect" && (
        <>
          {top(t("clawkeep.encryption.setTitle"), t("clawkeep.encryption.setDescription"))}
          {status.encryptionConfigured ? (
            <Note tone="good" testId="clawkeep-wizard-protected">{t("clawkeep.setup.alreadyProtected")}</Note>
          ) : (
            <PasswordForm pw={pw} setPw={setPw} confirm={confirm} setConfirm={setConfirm} ack={acknowledged} setAck={setAcknowledged} disabled={busy !== null}
              testIds={{ pw: "clawkeep-wizard-passphrase", confirm: "clawkeep-wizard-confirm", ack: "clawkeep-wizard-ack" }} />
          )}
          {trouble}
          <div className="k-foot">
            {back("pair")}
            {status.encryptionConfigured
              ? <Button kind="main" onClick={() => to("schedule")} testId="clawkeep-wizard-next">{t("clawkeep.setup.next")}</Button>
              : <Button kind="main" busy={busy === "protect"} disabled={!passphraseOk || busy !== null} onClick={() => void savePassphrase()} testId="clawkeep-wizard-next">{busy === "protect" ? t("clawkeep.encryption.saving") : t("clawkeep.setup.next")}</Button>}
          </div>
        </>
      )}

      {step === "schedule" && (
        <>
          {top(t("clawkeep.setup.scheduleTitle"), t("clawkeep.setup.scheduleBody"))}
          <Section>
            <Row label={t("clawkeep.setup.autoBackup")}><Switch on={autoBackup} onChange={setAutoBackup} label={t("clawkeep.setup.autoBackup")} testId="clawkeep-wizard-auto" /></Row>
            {autoBackup && (
              <>
                <Row label={t("ck.when.how")} stack>
                  <Segments label={t("ck.when.how")} value={frequency} onPick={setFrequency} options={[{ id: "daily", label: t("clawkeep.schedule.daily") }, { id: "weekly", label: t("clawkeep.schedule.weekly") }]} />
                </Row>
                {frequency === "weekly" && <Row label={t("clawkeep.schedule.day")} stack><Weekdays value={weekday} onPick={setWeekday} /></Row>}
                <Row label={t("ck.when.time")} help={t("ck.when.timeHelp")}><div className="ck-time"><Field quiet type="time" label={t("clawkeep.schedule.time")} value={time} onChange={(e) => setTime(e.target.value)} /></div></Row>
              </>
            )}
            {status.paired && <Row label={t("clawkeep.setup.firstBackup")}><Switch on={firstBackup} onChange={setFirstBackup} label={t("clawkeep.setup.firstBackup")} testId="clawkeep-wizard-first-backup" /></Row>}
          </Section>
          {trouble}
          <div className="k-foot">
            {back("protect")}
            <Button kind="main" busy={busy === "finish"} disabled={busy !== null || (autoBackup && !time)} onClick={() => void finish()} testId="clawkeep-wizard-finish">{busy === "finish" ? t("clawkeep.setup.working") : t("clawkeep.setup.finish")}</Button>
          </div>
        </>
      )}
    </div>
  );
}
