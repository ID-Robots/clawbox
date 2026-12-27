"use client";

import { useEffect, useRef, useState } from "react";
import { Facts, Fold, Pad, Row, Section, Status, Tag } from "@/components/kit";
import { useT } from "@/lib/i18n";
import { useTr } from "@/lib/i18n-floor";
import { clawhubSkillUrl } from "@/lib/clawhub-url";
import { CLAWBOX_APP_SOURCE } from "@/lib/store-categories";
import InstalledPanel from "./InstalledPanel";
import { STORE_API, type AppDetail, type StoreApp } from "./model";
import { InstallAction, InstallQuestion, StoreIcon } from "./parts";
import { useInstalledApp } from "./use-installed-app";
import type { Install } from "./use-install";

/** What the listing does not carry: dates, a precise count, whether it runs code. Best effort; the page works without it. */
function useDetail(id: string): AppDetail | null {
  const [detail, setDetail] = useState<{ id: string; is: AppDetail } | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    fetch(`${STORE_API}?slug=${encodeURIComponent(id)}`, { signal: controller.signal })
      .then((r) => (r.ok ? r.json() : null))
      .then((is) => { if (is && !controller.signal.aborted) setDetail({ id, is: is as AppDetail }); })
      .catch((err) => { if ((err as Error).name !== "AbortError") console.error("[AppStore] detail fetch failed:", err); });
    return () => { controller.abort(); };
  }, [id]);
  return detail?.id === id ? detail.is : null;
}

/** The day in the reader's own way; a date the Store wrote in words stays as it is. */
const dated = (at: string, locale: string) => (Number.isNaN(Date.parse(at)) ? at : new Date(at).toLocaleDateString(locale, { dateStyle: "medium" }));

function OwnSettings({ app }: { app: StoreApp }) {
  return <InstalledPanel app={useInstalledApp(app.id, app)} appId={app.id} />;
}

/** One app: what it does, putting it on the box, and once it is there what it needs. */
export default function Detail({ app, installed, install, onUninstall, category }: { app: StoreApp; installed: boolean; install: Install; onUninstall: (id: string) => void; category: string }) {
  const { t, locale } = useT();
  const tr = useTr();
  const detail = useDetail(app.id);
  // The way in from a card gives the focus to the name of what opened; the next Tab is what can be done with it.
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { heading.current?.focus(); }, [app.id]);
  const own = app.source === CLAWBOX_APP_SOURCE;
  const at = install.progress[app.id]?.status;
  // The precise count comes back 0 even for apps with thousands of installs, so only a positive one is believed;
  // otherwise the listing's bucketed "2800+".
  const installs = detail?.installsAllTime && detail.installsAllTime > 0 ? detail.installsAllTime.toLocaleString(locale) : app.installs;
  // The publisher's name is what makes a ClawHub address real. Best is the one ClawHub itself named (`ownerHandle`);
  // the store's `developer` is a guess for an old server whose LOADED detail has no such field at all: an explicit null
  // means ClawHub could not name one, and while the detail is on its way nothing is known. The store's own page is the
  // honest fallback, and labelled as that (src/lib/clawhub-url.ts). A ClawBox app has no ClawHub page at all.
  const hubUrl = own ? app.url
    : clawhubSkillUrl(app.id, detail?.ownerHandle || undefined)
      || (detail === null || "ownerHandle" in detail ? undefined : clawhubSkillUrl(app.id, app.developer))
      || app.url;
  return (
    <>
      <InstallQuestion install={install} />
      <div className="st-head">
        <StoreIcon appId={app.id} name={app.name} color={app.color} big />
        <div>
          <h2 ref={heading} tabIndex={-1} className="k-title">{app.name}</h2>
          <p className="k-about">{app.developer || t("store.unknownDeveloper")}</p>
          <div className="st-do">
            {installed && at !== "disabled" && at !== "success" && <Status tone="good">{tr("st.done", "Installed")}</Status>}
            <InstallAction app={app} installed={installed} install={install} onUninstall={onUninstall} big />
          </div>
        </div>
      </div>
      <Section title={t("store.about")}>
        <Pad>
          {/* The store cuts its summary at 200 characters, often mid-word: the cut is marked, and the way to the whole text is right under it. */}
          <p className="k-plain" style={{ whiteSpace: "pre-line" }}>{app.description}{app.description.length >= 200 && "…"}</p>
          {(app.official || own || detail?.featured || detail?.executesCode || app.plugin) && (
            <div className="st-tags" style={{ marginTop: 12 }}>
              {detail?.featured && <Tag tone="good">{t("store.featured")}</Tag>}
              {app.official && <Tag tone="good">{t("store.official")}</Tag>}
              {own && <span title={t("store.clawboxAppHint")} data-testid="store-clawbox-app-badge"><Tag>{t("store.clawboxApp")}</Tag></span>}
              {app.plugin && <Tag>{tr("store.plugin", "Plugin")}</Tag>}
              {detail?.executesCode && <Tag tone="warn">{t("store.runsCode")}</Tag>}
            </div>
          )}
        </Pad>
        {hubUrl && <Row icon="public" label={hubUrl.startsWith("https://clawhub.ai/") ? t("store.viewOnHub") : t("store.viewInStore")} href={hubUrl} />}
      </Section>
      {installed && !app.plugin && !own && <OwnSettings app={app} />}
      <Facts facts={[
        { id: "category", name: t("store.category"), says: category },
        { id: "developer", name: t("store.developer"), says: app.developer || "—" },
        { id: "downloads", name: t("store.downloads"), says: app.downloads !== undefined ? app.downloads.toLocaleString(locale) : installs || "—" },
        { id: "version", name: t("store.version"), says: <>{app.version || "—"}{detail?.updatedAt && <span className="k-small" style={{ display: "block" }}>{t("store.updated", { date: dated(detail.updatedAt, locale) })}</span>}</> },
      ]} />
      {app.tags && app.tags.length > 0 && <Fold title={t("store.tags")} icon="sell"><Pad><div className="st-tags">{app.tags.map((tag) => <Tag key={tag}>{tag}</Tag>)}</div></Pad></Fold>}
    </>
  );
}
