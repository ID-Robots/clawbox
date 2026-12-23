"use client";

import FreeTierUpgradeCard from "@/components/FreeTierUpgradeCard";
import RemoteControlPanel from "@/components/RemoteControlPanel";
import { Button, Loading, PageHeader, State } from "@/components/kit";
import { useClawboxLogin } from "@/lib/use-clawbox-login";
import type { PageProps } from "../SettingsPage";

/** Needs a ClawBox account, then a paid plan, then shows the way in: each in the page itself, never as a surprise window. */
export default function Remote({ titleId, state, onSignIn }: PageProps) {
  const { t, tr } = state;
  const login = useClawboxLogin();
  return (
    <>
      <PageHeader id={titleId} title={t("set.remote")} about={t("set.remote.about")} />
      {login.loading ? <Loading label={t("settings.loadingRemote")} />
        : !login.loggedIn ? <State icon="travel_explore" title={tr("remoteControl.signInTitle", "Sign in to use Remote Control")} action={<Button kind="main" icon="open_in_new" onClick={onSignIn}>{tr("login.openPortal", "Open ClawBox Portal")}</Button>}>{tr("remoteControl.signInBody", "Remote Control needs your ClawBox account so the portal can publish a secure tunnel back to this device.")}</State>
          : <div className="k-host">{login.tier === null ? <FreeTierUpgradeCard featureName={t("remoteControl.upgrade.featureName")} description={t("remoteControl.upgrade.description")} /> : <RemoteControlPanel />}</div>}
    </>
  );
}
