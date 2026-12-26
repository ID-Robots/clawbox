"use client";

import type { ReactNode } from "react";
import { DangerZone, OnePage, Pad, Button, Row, Section, Status } from "@/components/kit";
import { useT } from "@/lib/i18n";
import { useTr } from "@/lib/i18n-floor";
import { useAppTile } from "@/lib/quiet-look";
import type { StoreApp } from "./AppStore";
import InstalledPanel from "./store/InstalledPanel";
import { useInstalledApp } from "./store/use-installed-app";
import "./store/store.css";

interface InstalledAppSettingsProps {
  appId: string;
  storeApp: StoreApp;
  icon: ReactNode;
  onUninstall: (appId: string) => void;
}

/** The window of an app from the Store that has no window of its own: is it on, and what it needs to be told. */
export default function InstalledAppSettings({ appId, storeApp, icon, onUninstall }: InstalledAppSettingsProps) {
  const { t } = useT();
  const tr = useTr();
  const app = useInstalledApp(appId, storeApp);
  const plugin = !!storeApp.plugin;
  const tile = useAppTile();
  return (
    <OnePage label={storeApp.name} testId="installed-app">
      <div className="st-head">
        <span className="st-icon" data-big="" style={{ backgroundColor: tile(storeApp.color), opacity: app.enabled ? 1 : 0.55 }}>{icon}</span>
        <div>
          <h2 className="k-title">{storeApp.name}</h2>
          <div className="st-do">
            {plugin ? <Status tone="good">{tr("store.plugin", "Plugin")}</Status>
              : app.missing ? <Status tone="bad">{t("installed.notInstalledBadge")}</Status>
              : <Status tone={app.enabled ? "good" : undefined}>{app.enabled ? t("installed.active") : t("installed.disabled")}</Status>}
            {!plugin && app.skillInfo && app.enabled && <Status tone={app.skillInfo.eligible ? "good" : "warn"}>{app.skillInfo.eligible ? t("installed.ready") : t("installed.needsSetup")}</Status>}
          </div>
          <p className="k-about">{plugin ? tr("installed.pluginNote", "This plugin is part of OpenClaw now. Some plugins need a setting or a key before they do anything.") : storeApp.description}</p>
        </div>
      </div>
      {/* A plugin is OpenClaw's: there is no skill to ask about, and its settings, when it has any, are OpenClaw's own. */}
      {!plugin && <InstalledPanel app={app} appId={appId} />}
      {!plugin && app.hubUrl && <Section><Row icon="public" label={app.hubIsClawhub ? t("store.viewOnHub") : t("store.viewInStore")} href={app.hubUrl} /></Section>}
      <DangerZone title={t("st.remove")}>
        <Pad><div className="k-split"><span>{t("st.remove.about")}</span><Button tone="bad" icon="delete" onClick={() => onUninstall(appId)}>{t("store.uninstall")}</Button></div></Pad>
      </DangerZone>
    </OnePage>
  );
}
