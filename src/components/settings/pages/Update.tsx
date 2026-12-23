"use client";

import SystemUpdateApp from "@/components/SystemUpdateApp";
import { PageHeader } from "@/components/kit";
import type { PageProps } from "../SettingsPage";

export default function Update({ titleId, state: { t } }: PageProps) {
  return (
    <>
      <PageHeader id={titleId} title={t("set.update")} about={t("set.update.about")} />
      <div className="k-host" data-testid="settings-update-section"><SystemUpdateApp embedded /></div>
    </>
  );
}
