"use client";

import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import { Button, Loading, PageHeader, Row, SearchBox, Section, Segments, State, Status, Switch } from "@/components/kit";
import { useT } from "@/lib/i18n";
import { useTr } from "@/lib/i18n-floor";
import type { SortBy, StoreApp } from "./model";
import { AppCard, Goals, InstallQuestion } from "./parts";
import type { Install } from "./use-install";
import type { Store } from "./use-store";

/** The catalogue, or what of it is on this box already. */
export default function Browse({ store, install, installedAppIds, onUninstall, onOpen, cameFromRef, sentinelRef }: {
  store: Store; install: Install; installedAppIds: string[]; onUninstall: (id: string) => void; onOpen: (app: StoreApp) => void;
  /** The app the owner is coming back from: its card takes the focus again. */
  cameFromRef: RefObject<string | null>;
  sentinelRef: RefObject<HTMLDivElement | null>;
}) {
  const { t, locale } = useT();
  const tr = useTr();
  const { category, search, kind, sortBy, showAll, shown, loading, loadError, totalApps, answeredKind } = store;
  const mine = category === "Installed";
  const [filters, setFilters] = useState(false);
  const grid = useRef<HTMLUListElement>(null);
  useLayoutEffect(() => {
    const id = cameFromRef.current;
    if (!id || !grid.current) return;
    cameFromRef.current = null;
    // Matched on the dataset: a slug is ClawHub's to shape and not guaranteed to be selector-safe.
    for (const node of grid.current.querySelectorAll<HTMLElement>("[data-app-open]")) if (node.dataset.appOpen === id) { node.focus(); break; }
  }, [cameFromRef]);
  const front = category === "All" && !search && kind === "all";
  const count = totalApps.toLocaleString(locale);
  // No made-up count: none before the first answer, after a failed one, or for plugins a portal did not count.
  const about = mine ? t("st.mine.about") : totalApps <= 0 || (kind === "plugin" && answeredKind !== "plugin") ? t("store.poweredByNoCount")
    : answeredKind === "plugin" ? tr("store.poweredByPlugins", "Powered by ClawHub — {count} plugins", { count })
    : answeredKind === "skill" ? tr("store.poweredBySkills", "Powered by ClawHub — {count} skills", { count })
    : answeredKind ? tr("store.poweredByItems", "Powered by ClawHub — {count} skills and plugins", { count })
    : t("store.poweredBy", { count });
  const chosen = [kind === "skill" ? tr("store.skills", "Skills") : kind === "plugin" ? tr("store.plugins", "Plugins") : null, sortBy === "name" ? t("store.sortName") : null, showAll ? tr("store.showAll", "Show all") : null].filter(Boolean);
  return (
    <>
      <InstallQuestion install={install} />
      <PageHeader title={mine ? t("store.installed") : category === "All" ? t("st.browse") : store.categoryLabel(category)} about={about} />
      <div className="k-tools" role="search">
        <SearchBox value={search} onChange={store.setSearch} label={t("store.searchApps")} clear={t("st.clear")} />
        <Button icon="tune" aria-expanded={filters} aria-controls="st-filter" onClick={() => setFilters(!filters)}>{chosen.length ? chosen.join(", ") : t("st.filter")}</Button>
      </div>
      {filters && (
        <div id="st-filter">
          <Section title={t("st.filter")}>
            <Row label={t("st.filter.kind")} stack>
              <Segments label={tr("store.kind", "Kind")} value={kind} onPick={store.setKind} options={[{ id: "all", label: t("st.filter.both") }, { id: "skill", label: tr("store.skills", "Skills") }, { id: "plugin", label: tr("store.plugins", "Plugins") }]} />
            </Row>
            <Row label={t("st.filter.first")} stack>
              <Segments<SortBy> label={t("store.sort")} value={sortBy} onPick={store.setSortBy} options={[{ id: "popular", label: t("store.sortPopular") }, { id: "name", label: t("store.sortName") }]} />
            </Row>
            <Row label={t("st.filter.unchecked")} help={showAll ? <Status tone="warn">{tr("store.showAllNote", "Show all includes skills and plugins nobody has checked. Install only what you trust.")}</Status> : t("st.filter.checkedOnly")}>
              <Switch on={showAll} onChange={store.setShowAll} label={tr("store.showAll", "Show all")} />
            </Row>
          </Section>
        </div>
      )}
      {front && !loadError && (
        <Goals onPick={store.setSearch} />
      )}
      <Section title={front ? t("st.popular") : mine ? undefined : search ? t("st.found", { what: search }) : undefined} bare>
        {loading && store.apps.length === 0 ? <Loading label={t("st.loading")} rows={5} /> : (
          <ul className="st-grid" data-list={mine ? "" : undefined} ref={grid} aria-busy={loading || undefined}>
            {shown.map((app) => <AppCard key={app.id} app={app} installed={installedAppIds.includes(app.id)} install={install} onUninstall={onUninstall} onOpen={onOpen} category={store.categoryLabel(app.category)} />)}
          </ul>
        )}
        {/* A load that failed is a state of its own; "nothing found" is for an answer that matched nothing. */}
        {!loading && loadError && !mine && <State icon="cloud_off" title={t("store.loadError")} alert action={<Button kind="main" icon="refresh" onClick={store.retry}>{t("store.retry")}</Button>} />}
        {!loading && shown.length === 0 && (mine || !loadError) && (
          <State icon={mine && !search ? "deployed_code" : "search_off"} title={!mine || (installedAppIds.length > 0 && (search || store.apps.some((app) => installedAppIds.includes(app.id)))) ? t("store.noAppsFound") : installedAppIds.length === 0 ? t("store.noInstalledApps")
            // An empty list also means "nothing you typed matched"; only a box whose apps were all built here gets this.
            : tr("store.installedNotFromStore", "The apps installed on this box did not come from the store — an app built here has no store listing.")}
            testId="store-empty-state" action={search ? <Button icon="close" onClick={() => store.setSearch("")}>{t("st.clear")}</Button> : mine ? <Button onClick={() => store.setCategory("All")}>{t("st.browse")}</Button> : undefined} />
        )}
        {store.more && (
          <div className="st-more" ref={sentinelRef}>
            {store.loadingMore ? <Status tone="busy" live>{t("st.loading")}</Status> : <Button kind="quiet" onClick={() => { void store.loadMore(); }}>{t("st.more")}</Button>}
          </div>
        )}
      </Section>
    </>
  );
}
