"use client";

import { Button, DangerZone, PageHeader, Row, Section, Status } from "@/components/kit";
import { useT } from "@/lib/i18n";
import type { ClawKeepPageProps } from "../types";

/** Whose space the copies go to, and the way out of it. */
export default function Account({ ck, status }: ClawKeepPageProps) {
  const { t } = useT();
  const leaving = ck.busy === "unpair";
  return (
    <>
      <PageHeader title={t("ck.nav.account")} about={t("ck.account.about")} />
      <Section>
        <Row icon="cloud_done" label={t("clawkeep.setup.paired")}><Status tone="good">{t("clawkeep.state.paired")}</Status></Row>
        <Row icon="public" label={t("ck.account.portal")} help={t("ck.account.portalHelp")} href={`${status.server}/portal/clawkeep`} testId="clawkeep-portal" />
      </Section>
      <DangerZone title={t("ck.account.leave")}>
        <Row label={t("ck.account.leaveHelp")} wrap><Button tone="bad" icon="link_off" busy={leaving} onClick={ck.onUnpair}>{leaving ? t("clawkeep.unpairing") : t("clawkeep.unpairButton")}</Button></Row>
      </DangerZone>
    </>
  );
}
