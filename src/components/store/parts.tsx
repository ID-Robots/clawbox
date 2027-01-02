"use client";

import { useMemo, useState, type CSSProperties, type MouseEvent, type ReactNode } from "react";
import { Button, Dialog, Icon, Section, Status, Working } from "@/components/kit";
import { useT } from "@/lib/i18n";
import { useTr } from "@/lib/i18n-floor";
import { CLAWBOX_APP_SOURCE } from "@/lib/store-categories";
import type { StoreApp } from "./model";
import type { Install } from "./use-install";
import "./store.css";

/** An app's picture, or its first letter. One source only: the icon route walks local-then-remote by itself. */
export function StoreIcon({ appId, name, color, big }: { appId: string; name: string; color: string; big?: boolean }) {
  const [failed, setFailed] = useState(false);
  return (
    // The letter is there from the start and the picture comes over it, so a slow one leaves no blank tile.
    <span className="st-icon" data-big={big ? "" : undefined} style={{ "--st-own": color, backgroundColor: `color-mix(in srgb, ${color} 62%, #10131c)` } as CSSProperties}>
      <span aria-hidden="true">{name[0]}</span>
      {/* Lazy and async: the catalogue is ~200 cards, and only the ones on screen should pay for a picture. */}
      {!failed && <img src={`/setup-api/apps/icon/${appId}`} alt="" loading="lazy" decoding="async" onError={() => setFailed(true)} />}
    </span>
  );
}

/** What an owner wants done, and the word that finds it. The words are English because the catalogues are. */
const GOALS = [
  { id: "mail", icon: "mail", finds: "email" },
  { id: "home", icon: "home_iot_device", finds: "home" },
  { id: "music", icon: "music_note", finds: "music" },
  { id: "calendar", icon: "calendar_month", finds: "calendar" },
  { id: "write", icon: "edit_note", finds: "writing" },
  { id: "look", icon: "travel_explore", finds: "search" },
] as const;

export function Goals({ onPick }: { onPick: (finds: string) => void }) {
  const { t } = useT();
  return (
    <Section title={t("st.goals")} bare>
      <div className="st-goals">
        {GOALS.map((goal) => <button key={goal.id} type="button" onClick={() => onPick(goal.finds)}><Icon name={goal.icon} />{t(`st.goal.${goal.id}`)}</button>)}
      </div>
    </Section>
  );
}

/** Install, how the install goes, or remove: whichever this app is at. `big` on the app's own page. */
export function InstallAction({ app, installed, install, onUninstall, big }: { app: StoreApp; installed: boolean; install: Install; onUninstall: (id: string) => void; big?: boolean }) {
  const { t, locale } = useT();
  const tr = useTr();
  const at = install.progress[app.id];
  const press = (act: () => void) => (e: MouseEvent) => { e.stopPropagation(); act(); };
  const remove = <Button kind="quiet" small={!big} icon="delete" onClick={press(() => onUninstall(app.id))}>{t("store.uninstall")}</Button>;
  if (!at) {
    if (installed) return <>{remove}</>;
    return <Button kind={big ? "main" : "key"} small={!big} icon="download" onClick={press(() => install.ask(app))}>{t("store.install")}</Button>;
  }
  switch (at.status) {
    case "installing":
      return <div className="st-wait"><Status tone="busy" live>{t("store.installing")}</Status><Working label={t("store.installing")} /></div>;
    case "success":
      return <Status tone="good" live>{tr("st.done", "Installed")}</Status>;
    case "disabled":
      // Installed, but OpenClaw left it switched off: the answer says how to turn it on, and removing it stays one press away.
      return <><span className="st-says" data-tone="warn" data-testid="plugin-disabled">{at.message}</span>{installed && remove}</>;
    case "ambiguous":
      return (
        <>
          <span className="st-says">{t("store.choosePublisher")}</span>
          {at.matches?.map((m) => <Button key={m.ref} small onClick={press(() => { void install.install(app, m.ref); })}>@{m.ownerHandle}</Button>)}
          <Button kind="quiet" small onClick={press(() => install.clear(app.id))}>{t("cancel")}</Button>
        </>
      );
    case "kept":
      return (
        <>
          <span className="st-says" data-testid="store-kept-data">{t("store.keptData", { date: new Date(at.keptUntil ?? 0).toLocaleDateString(locale, { dateStyle: "medium" }) })}</span>
          <Button small onClick={press(() => { void install.install(app, undefined, "restore"); })}>{t("store.keptRestore")}</Button>
          <Button small onClick={press(() => { void install.install(app, undefined, "fresh"); })}>{t("store.keptFresh")}</Button>
          <Button kind="quiet" small onClick={press(() => install.clear(app.id))}>{t("cancel")}</Button>
        </>
      );
    default:
      return (
        <>
          <span className="st-says" data-tone="bad" role="alert">{at.message}</span>
          {/* No Retry on a definitive refusal: the same request cannot make ClawHub grow the app. */}
          {at.retryable !== false && <Button small icon="refresh" onClick={press(() => install.ask(app))}>{t("store.retry")}</Button>}
          <Button kind="quiet" small onClick={press(() => install.clear(app.id))}>{t("window.close")}</Button>
        </>
      );
  }
}

/** One app in the grid. Its name is the button and covers the card, so a card is one stop for the keyboard and nothing in it is nested. */
export function AppCard({ app, installed, install, onUninstall, onOpen, category }: { app: StoreApp; installed: boolean; install: Install; onUninstall: (id: string) => void; onOpen: (app: StoreApp) => void; category: string }) {
  const { t, locale } = useT();
  const tr = useTr();
  const compact = useMemo(() => new Intl.NumberFormat(locale, { notation: "compact", maximumFractionDigits: 1 }), [locale]);
  const at = install.progress[app.id]?.status;
  const downloads = app.downloads === undefined ? "" : tr("store.downloadCount", "{count} downloads", { count: app.downloads.toLocaleString(locale) });
  return (
    <li className="st-card" data-app-card={app.id} data-bad={at === "error" ? "" : undefined}>
      <StoreIcon appId={app.id} name={app.name} color={app.color} />
      <div>
        <h3 className="st-name">
          <button type="button" onClick={() => onOpen(app)} data-app-open={app.id}>{app.name}</button>
          {app.official && <span role="img" title={t("store.official")} aria-label={t("store.official")}><Icon name="verified" /></span>}
          {app.source === CLAWBOX_APP_SOURCE && <span role="img" title={t("store.clawboxApp")} aria-label={t("store.clawboxApp")}><Icon name="deployed_code" /></span>}
        </h3>
        <span className="st-meta">{app.plugin && `${tr("store.plugin", "Plugin")} · `}{category}</span>
        <p className="st-about">{app.description}</p>
        <div className="st-do">
          {installed && !at && <Status tone="good">{t("st.onBox")}</Status>}
          <InstallAction app={app} installed={installed} install={install} onUninstall={onUninstall} />
          {!at && !installed && (downloads
            // Real downloads where the portal has them; an older one has only its install label.
            ? <span className="st-meta" title={downloads} aria-label={downloads} role="img">{compact.format(app.downloads!)} <Icon name="download" /></span>
            : app.installs && <span className="st-meta">{app.installs}</span>)}
        </div>
      </div>
    </li>
  );
}

/** The one question before anything is put on the box. What a skill or a plugin is, is said here and nowhere else. */
export function InstallQuestion({ install }: { install: Install }) {
  const { t } = useT();
  const tr = useTr();
  const app = install.asked;
  const own = app?.source === CLAWBOX_APP_SOURCE;
  const [what, says, go]: [ReactNode, string, string] = own ? [null, t("store.clawboxConfirmMessage"), t("store.installClawboxApp")]
    : app?.plugin ? [t("st.what.plugin"), tr("store.pluginConfirmMessage", "This plugin is code that runs inside OpenClaw. It is switched on straight away; some plugins need a setting or a key before they do anything."), tr("store.installPlugin", "Install plugin")]
    : [t("st.what.skill"), t("store.confirmMessage"), t("store.installAnyway")];
  return (
    <Dialog open={app !== null} onClose={install.dismiss} title={app ? t("store.confirmTitle", { name: app.name }) : ""}
      actions={<><Button onClick={install.dismiss}>{t("cancel")}</Button><Button kind="main" icon="download" onClick={() => { if (app) void install.install(app); }}>{go}</Button></>}
    >
      {what && <p>{what}</p>}
      <p>{says}</p>
      {!own && app && !app.official && <p className="k-small">{t("st.trust")}</p>}
    </Dialog>
  );
}
