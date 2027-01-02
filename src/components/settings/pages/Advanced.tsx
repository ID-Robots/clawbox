"use client";

import BackgroundJobsPanel from "@/components/BackgroundJobsPanel";
import ClawboxMcpPanel from "@/components/ClawboxMcpPanel";
import ClusterPanel from "@/components/ClusterPanel";
import ComputerUsePanel from "@/components/ComputerUsePanel";
import DbMaintenancePanel from "@/components/DbMaintenancePanel";
import HarnessPicker from "@/components/HarnessPicker";
import JobAlertsPanel from "@/components/JobAlertsPanel";
import LinkedBoxesPanel from "@/components/LinkedBoxesPanel";
import PathGuardPanel from "@/components/PathGuardPanel";
import SystemProfilePanel from "@/components/SystemProfilePanel";
import { PageHeader, Section } from "@/components/kit";
import type { PageProps } from "../SettingsPage";

/** The engine that runs the assistant, and what it may touch: its tools, the protected files, the screen. */
export function HarnessPage({ titleId, state: { t }, sessionUser }: PageProps) {
  // Only a confirmed owner: a lookup that failed is not one.
  const locked = sessionUser?.isOwner !== true;
  return (
    <>
      <PageHeader id={titleId} title={t("set.harness")} about={t("set.harness.about")} />
      <div className="k-host set-stack" data-testid="settings-harness-page">
        <HarnessPicker />
        <Section id="set-may" title={t("set.harness.may")}>
          {/* Nothing to press until the box has said whose Settings these are (TASK-4318). */}
          {sessionUser !== undefined && <ClawboxMcpPanel locked={locked} />}
          {/* Owner-only switch for the protected-path guard (TASK-1661). */}
          {sessionUser !== undefined && <PathGuardPanel locked={locked} />}
          {/* Owner-only switch for Hermes' desktop control. Draws nothing unless CLAWBOX_COMPUTER_USE_SETTING=1 (its route is a 404). */}
          <ComputerUsePanel />
        </Section>
      </div>
    </>
  );
}

/** What it does WITHOUT being asked (TASK-609) — the only place on the box that says those jobs exist — and which of its scheduled jobs fail (TASK-2179), where the alert's notice sends the owner. */
export function JobsPage({ titleId, state: { t }, links, sessionUser }: PageProps) {
  return (
    <>
      <PageHeader id={titleId} title={t("set.jobs")} about={t("set.jobs.about")} />
      <div className="k-host set-stack">
        {sessionUser !== undefined && <BackgroundJobsPanel locked={sessionUser?.isOwner !== true} />}
        <JobAlertsPanel show={links.showJobAlerts} onShown={links.jobAlertsShown} />
      </div>
    </>
  );
}

/** Desktop environment and performance mode, and the assistant's databases: set once, then left alone. */
export function PerformancePage({ titleId, state: { t }, links }: PageProps) {
  return (
    <>
      <PageHeader id={titleId} title={t("set.performance")} about={t("set.performance.about")} />
      <div className="k-host set-stack">
        <SystemProfilePanel />
        {/* The Hermes edition has no OpenClaw, and so none of its databases. */}
        {links.edition !== "hermes" && <div id="set-databases"><DbMaintenancePanel /></div>}
      </div>
    </>
  );
}

export function ClusterPage({ titleId, state: { t }, onClusterGone }: PageProps) {
  return (
    <>
      <PageHeader id={titleId} title={t("set.cluster")} about={t("set.cluster.about")} />
      {/* When the box says it has no cluster after all, the page goes and Health opens. */}
      <ClusterPanel onUnavailable={onClusterGone} />
    </>
  );
}

export function LinkedBoxesPage({ titleId, state: { t } }: PageProps) {
  return (
    <>
      <PageHeader id={titleId} title={t("set.linkedBoxes")} about={t("set.linkedBoxes.about")} />
      <div className="k-host"><LinkedBoxesPanel /></div>
    </>
  );
}
