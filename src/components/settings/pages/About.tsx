"use client";

import { useCallback, useEffect, useState } from "react";
import { BuildIdentityRows, useBuildIdentity } from "@/components/BuildIdentityPanel";
import { shipsOpenclaw } from "@/components/SystemUpdateApp";
import { Button, Note, PageHeader, Row, Section } from "@/components/kit";
import { DISCORD_INVITE_URL } from "@/lib/community";
import { useT } from "@/lib/i18n";
import { formatAge, formatDay, type SystemAge } from "@/lib/system-age";
import { clockLocaleTag } from "@/lib/use-desktop-clock";
import { cleanVersion } from "@/lib/version-utils";
import type { PageProps } from "../SettingsPage";

export default function About({ titleId, state, go, canGo, versions, sessionUser }: PageProps) {
  const { t, figures: { stats }, reads } = state;
  const { info } = versions;
  // Which commit this box really runs, and whether that agrees with the code on its disk.
  const identity = useBuildIdentity(reads);
  const ageLocale = clockLocaleTag(useT().locale, typeof navigator === "undefined" ? undefined : navigator.languages);
  // How old this ClawBox is; null on a box that never saved the day.
  const [age, setAge] = useState<(SystemAge & { since: string }) | null>(null);
  useEffect(() => {
    if (!reads) return;
    fetch("/setup-api/system/age", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => setAge(typeof data?.age?.since === "string" ? data.age : null))
      .catch(() => {});
  }, [reads]);
  return (
    <>
      <PageHeader id={titleId} title={t("set.about")} about={t("set.about.about")} />
      <Section title={t("set.about.help")}>
        <Row icon="menu_book" label={t("settings.documentation")} help="clawbox.com/docs" href="https://clawbox.com/docs" />
        <Row icon="support_agent" label={t("settings.support")} help="Telegram" href="https://t.me/ClawBoxSupportBot" />
        <Row icon="forum" label={t("settings.discordCommunity")} href={DISCORD_INVITE_URL} />
        <Row icon="star" label={t("settings.starOnGitHub")} href="https://github.com/ID-Robots/clawbox" />
      </Section>
      {/* The owner's alone: the route refuses everyone else 403. */}
      {sessionUser?.isOwner === true && <Section id="set-diagnostics" title={t("set.about.files")}><Diagnostics t={t} /></Section>}
      <Section title={t("set.about.versions")}>
        <Row label="ClawBox" value={info?.clawbox.current ?? process.env.NEXT_PUBLIC_APP_VERSION ?? "unknown"}>{canGo("update") && <Button small onClick={() => go("update")} testId="settings-about-open-update">{versions.ready ? t("set.home.newer", { v: versions.ready }) : t("set.update")}</Button>}</Row>
        {/* The engine this box actually runs: the Hermes edition ships no OpenClaw at all, `dual` has both. */}
        {shipsOpenclaw(info) && <Row label="OpenClaw" value={cleanVersion(info?.openclaw.current) ?? t("settings.notInstalled")} />}
        {info?.hermes && <Row label="Hermes" value={info.hermes.current ?? t("settings.notInstalled")} />}
        <BuildIdentityRows identity={identity} />
        <Row label={t("settings.runtime")} value="Next.js + Bun" />
        <Row label={t("settings.platform")} value={stats ? `${stats.overview.arch} ${stats.overview.platform}` : "…"} />
        {age && <Row label={t("settings.runningSince")} testId="settings-about-running-since" value={`${formatDay(age.since, ageLocale)} (${formatAge(age, ageLocale)})`} />}
      </Section>
    </>
  );
}

/**
 * One zip of the box's system info and recent logs for a support ticket
 * (TASK-3508), scrubbed on the box (src/lib/diagnostics-bundle.ts). Fetched
 * rather than linked, so the wait for it shows here and a refusal says so
 * instead of being saved as the zip. Moved as it was from SettingsApp.
 */
function Diagnostics({ t }: { t: PageProps["state"]["t"] }) {
  const [now, setNow] = useState<"idle" | "busy" | "failed">("idle");
  const download = useCallback(async () => {
    setNow("busy");
    try {
      const res = await fetch("/setup-api/system/diagnostics", { cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const blob = await res.blob();
      const name = /filename="([^"]+)"/.exec(res.headers.get("content-disposition") ?? "")?.[1] ?? "clawbox-diagnostics.zip";
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = name;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
      setNow("idle");
    } catch {
      setNow("failed");
    }
  }, []);
  return (
    <>
      <Row label={t("settings.downloadDiagnostics")} help={t("settings.downloadDiagnosticsHint")} wrap><Button icon="download" busy={now === "busy"} onClick={() => void download()} testId="settings-download-diagnostics" aria-label={now === "busy" ? t("settings.downloadDiagnosticsBusy") : t("settings.downloadDiagnostics")}>{now === "busy" ? t("settings.downloadDiagnosticsBusy") : t("settings.downloadDiagnostics")}</Button></Row>
      {now === "failed" && <div className="k-pad"><Note tone="bad">{t("settings.downloadDiagnosticsFailed")}</Note></div>}
    </>
  );
}
