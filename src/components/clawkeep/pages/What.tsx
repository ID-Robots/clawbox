"use client";

import { Button, Note, Pad, PageHeader, Row, Section, Status } from "@/components/kit";
import { backupSourceFor } from "@/lib/harness/backup-source";
import { useT } from "@/lib/i18n";
import { formatBytes } from "../../clawkeep-ui";
import type { ClawKeepPageProps } from "../types";

/**
 * What travels in a copy from THIS box. Said and not left to be guessed: the
 * copy holds the box's own keys. The list is per edition and comes from
 * `backupSourceFor`, whose Hermes half is pinned by test to the archiver's own
 * list, so it cannot describe a backup that is not made.
 */
export default function What({ ck, status }: ClawKeepPageProps) {
  const { t, locale } = useT();
  const source = backupSourceFor(status.agent === "hermes" ? "hermes" : "openclaw");
  return (
    <>
      <PageHeader title={t("ck.nav.what")} about={t("ck.what.about")} />
      <Section>
        <Row icon="key" label={t("ck.what.password")} wrap help={status.encryptionConfigured ? t("ck.what.passwordOn") : t("ck.what.passwordOff")}>
          {status.encryptionConfigured ? <Status tone="good">{t("set.on")}</Status> : <Button onClick={() => ck.setPassphraseSetup({})}>{t("ck.what.passwordDo")}</Button>}
        </Row>
      </Section>
      <Section title={t("ck.what.in")} testId="clawkeep-contents">
        <Pad><ul className="k-list">{source.includesKeys.map((key) => <li key={key}>{t(key)}</li>)}</ul></Pad>
      </Section>
      {status.backupContainsCredentials !== false && <Note tone="warn" live={false} icon="lock" testId="clawkeep-contents-warning">{t("clawkeep.contents.credentialWarning")}</Note>}
      {source.excludesKeys.length > 0 && (
        <Section title={t("ck.what.out")} testId="clawkeep-contents-excluded">
          <Pad>
            <ul className="k-list">{source.excludesKeys.map((key) => <li key={key}>{t(key)}</li>)}</ul>
            {(status.leftOutCount ?? 0) > 0 && <p className="k-small" data-testid="clawkeep-contents-left-out">{t("clawkeep.contents.leftOutLast", { count: status.leftOutCount ?? 0, size: formatBytes(status.leftOutBytes ?? 0, locale) })}</p>}
          </Pad>
        </Section>
      )}
    </>
  );
}
