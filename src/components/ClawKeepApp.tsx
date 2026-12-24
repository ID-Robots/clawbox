"use client";

import { useState, type ReactNode } from "react";
import { useT } from "@/lib/i18n";
import { useSecurityScanFlag } from "@/lib/use-box-switcher";
import ClawKeepWizard from "./ClawKeepWizard";
import { SecurityScanView, useSecurityScan } from "./ClawKeepSecurityScan";
import { formatNextRun } from "./clawkeep-ui";
import Dialogs from "./clawkeep/dialogs";
import { archiverReady, copyTitle, type ClawKeepSchedule, type ClawKeepStatus } from "./clawkeep/model";
import { MissingPart } from "./clawkeep/Notices";
import Account from "./clawkeep/pages/Account";
import Copies from "./clawkeep/pages/Copies";
import Now from "./clawkeep/pages/Now";
import What from "./clawkeep/pages/What";
import When from "./clawkeep/pages/When";
import type { ClawKeepPage, ClawKeepPageProps } from "./clawkeep/types";
import { useClawKeep, type ClawKeep } from "./clawkeep/use-clawkeep";
import { usePairing } from "./clawkeep/use-pairing";
import { useSchedule } from "./clawkeep/use-schedule";
import { AppFrame, Button, Fold, Loading, Note, OnePage, Pad, PageHeader, State, type NavItem } from "./kit";
import "./clawkeep/clawkeep.css";

/**
 * ClawKeep: is the box backed up, and what to do when it is not. The state and
 * the button first; the copies, the hour, what is saved and the account each on
 * a page of their own. What it knows is in clawkeep/use-*.ts.
 */
export default function ClawKeepApp() {
  const { t } = useT();
  const ck = useClawKeep();
  const { status, loadError, agent, refresh } = ck;

  if (!status) {
    return (
      <OnePage label="ClawKeep" testId="clawkeep-panel">
        {loadError === null ? <Loading label={t("clawkeep.loading")} rows={4} /> : (
          <>
            <State icon="cloud_off" alert title={t("ck.offline")} action={<Button kind="main" icon="refresh" onClick={() => void refresh()}>{t("clawkeep.retry")}</Button>}>{t("ck.offlineAbout")}</State>
            {loadError && <Fold title={t("ck.said")}><Pad><p className="k-log">{loadError}</p></Pad></Fold>}
          </>
        )}
      </OnePage>
    );
  }
  // The front door: whoever has not been through the setup gets it, and not a
  // page of things that cannot happen yet. ONE question, the same the other
  // apps ask: pairing is a step of it and must not end it.
  if (status.setupComplete === false) {
    return (
      <OnePage label="ClawKeep" testId="clawkeep-panel">
        <ClawKeepWizard status={status} agent={agent} onStatusChanged={refresh} onDone={() => { void refresh(); }} />
      </OnePage>
    );
  }
  return <Pages ck={ck} status={status} />;
}

/** A status from an older server may lack parts of the schedule. */
const planOf = (status: ClawKeepStatus): ClawKeepSchedule => status.schedule;

function Pages({ ck, status }: { ck: ClawKeep; status: ClawKeepStatus }) {
  const { t, locale } = useT();
  const [asked, setPage] = useState<ClawKeepPage>("now");
  const pairing = usePairing(ck.refresh);
  const plan = useSchedule(planOf(status), ck.onScheduleSaved, ck.setError);
  // The security scan is an experiment (TASK-3477): its page only once switched
  // on. Repairing a stuck assistant is not, and shares the page and its look.
  const scanOn = useSecurityScanFlag(true);
  const scan = useSecurityScan();
  const care = scanOn === true || (scanOn === false && scan.status?.repairAvailable === true);
  const page: ClawKeepPage = asked === "care" && scanOn !== null && !care ? "now" : !status.paired && ["copies", "when", "account"].includes(asked) ? "now" : asked;
  const forget = () => { ck.setError(null); pairing.forget(); };
  const go = (next: ClawKeepPage) => { forget(); setPage(next); };

  const items: NavItem[] = [
    { id: "now", label: t("ck.nav.now"), icon: "verified_user" },
    ...(status.paired ? [
      { id: "copies", label: t("ck.nav.copies"), icon: "history", note: status.snapshotCount ? String(status.snapshotCount) : t("ck.fact.noCopies") },
      { id: "when", label: t("ck.nav.when"), icon: "schedule", note: status.schedule?.enabled ? formatNextRun(status.nextRunAtMs, t) : t("ck.fact.byHand") },
    ] : []),
    { id: "what", label: t("ck.nav.what"), icon: "inventory_2", tone: status.encryptionConfigured ? undefined : "warn" as const },
    ...(status.paired ? [{ id: "account", label: t("ck.nav.account"), icon: "account_circle" }] : []),
    ...(care ? [{ id: "care", label: scanOn ? t("ck.nav.care") : t("ck.nav.repair"), icon: scanOn ? "security" : "build" }] : []),
  ];
  const props: ClawKeepPageProps = { ck, status, pairing, plan, go };
  const pages: Record<ClawKeepPage, () => ReactNode> = {
    now: () => <Now {...props} />, copies: () => <Copies {...props} />, when: () => <When {...props} />, what: () => <What {...props} />, account: () => <Account {...props} />,
    care: () => <><PageHeader title={scanOn ? t("ck.nav.care") : t("ck.nav.repair")} about={scanOn ? t("ck.care.about") : undefined} />{scanOn !== null && <SecurityScanView scan={scan} scanOn={scanOn} />}</>,
  };
  const said = ck.error ?? pairing.error;

  return (
    <>
      <AppFrame label="ClawKeep" groups={[{ id: "all", items }]} page={page} onPage={go} testId="clawkeep">
        {said && <Note tone="bad" testId="clawkeep-error" action={<Button small onClick={forget}>{t("ck.close")}</Button>}>{said}</Note>}
        {ck.loadError && <Note tone="warn">{t("ck.stale")}</Note>}
        {(!archiverReady(status) || !status.daemonInstalled) && <MissingPart status={status} />}
        {pages[page]()}
      </AppFrame>
      <Dialogs ck={ck} nameOf={(file) => copyTitle({ name: file }, locale)} />
    </>
  );
}
