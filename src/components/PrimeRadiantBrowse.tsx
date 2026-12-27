"use client";

import { useEffect, useRef, useState } from "react";
import { useT } from "@/lib/i18n";
import { Button, Loading, Note, PageHeader, SearchBox, Section, Select, State } from "./kit";
import { PAGE_TYPES, formatCount } from "./prime-radiant-ui";
import PrimeRadiantSearch from "./PrimeRadiantSearch";
import PageRow from "./prime-radiant/PageRow";
import { EmptyWiki } from "./prime-radiant/Start";
import { NO_FILTERS, type Filters, type Pages } from "./prime-radiant/use-pages";

/**
 * Pages (the `browse` page): the vault's pages by domain and type. Its one
 * search field filters the list by title or path as the owner types, and
 * Enter (or the button beside it) searches inside the pages through Memory
 * Shard, the hits shown above the list.
 */
export default function PrimeRadiantBrowse({ domains, pages, left: from, onOpen, onIngest }: { domains: string[]; pages: Pages; /** The page Back came from. */ left: string | null; onOpen: (path: string) => void; onIngest: () => void }) {
  const { t, locale } = useT();
  const { filters, set, filtered, list, error, searched, setSearched } = pages;
  const [searching, setSearching] = useState(false);
  const rows = useRef<HTMLDivElement>(null);
  // Back from a page: where the owner was, with the keyboard on it.
  useEffect(() => {
    if (!from) return;
    for (const row of rows.current?.querySelectorAll<HTMLElement>("[data-path]") ?? []) if (row.dataset.path === from) { row.scrollIntoView?.({ block: "center" }); row.focus({ preventScroll: true }); break; }
    // Only for the list this page opened with.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const searchInside = () => {
    const q = filters.q.trim();
    if (!q) return;
    setSearched({ q, n: (searched?.n ?? 0) + 1 });
  };
  const close = () => { setSearched(null); setSearching(false); };
  const top = <PageHeader title={t("primeRadiant.tab.browse")} about={t("primeRadiant.browse.about")} />;

  if (list && list.total === 0 && !filtered) return <div className="k-stack" data-testid="prime-radiant-browse">{top}<EmptyWiki onAdd={onIngest} /></div>;
  const left = list ? list.total - list.pages.length : 0;
  return (
    <div className="k-stack" data-testid="prime-radiant-browse">
      {top}
      <div className="pr-find">
        <div className="k-tools">
          <SearchBox value={filters.q} label={t("primeRadiant.browse.searchPlaceholder")} clear={t("primeRadiant.home.clear")} busy={searching ? t("primeRadiant.search.searching") : null} testId="prime-radiant-browse-q"
            onChange={(q) => { set({ q: q.slice(0, 1000) }); if (!q) close(); }}
            onKeyDown={(e) => { if (e.key !== "Enter" || e.nativeEvent.isComposing) return; e.preventDefault(); searchInside(); }} />
          <Button onClick={searchInside} disabled={!filters.q.trim() || searching} testId="prime-radiant-search-go">{searching ? t("primeRadiant.search.searching") : t("primeRadiant.search.inside")}</Button>
        </div>
        <div className="pr-filters">
          <Select value={filters.domain} onChange={(e) => set({ domain: e.target.value })} aria-label={t("primeRadiant.browse.domain")} testId="prime-radiant-browse-domain">
            <option value="">{t("primeRadiant.browse.allDomains")}</option>
            {domains.map((d) => <option key={d} value={d}>{d}</option>)}
          </Select>
          <Select value={filters.type} onChange={(e) => set({ type: e.target.value })} aria-label={t("primeRadiant.browse.type")} testId="prime-radiant-browse-type">
            <option value="">{t("primeRadiant.browse.allTypes")}</option>
            {PAGE_TYPES.map((ty) => <option key={ty} value={ty}>{t(`primeRadiant.type.${ty}`)}</option>)}
          </Select>
          <Select value={filters.verified} onChange={(e) => set({ verified: e.target.value as Filters["verified"] })} aria-label={t("primeRadiant.browse.verification")} testId="prime-radiant-browse-verified">
            <option value="">{t("primeRadiant.browse.anyVerification")}</option>
            <option value="true">{t("primeRadiant.verified")}</option>
            <option value="false">{t("primeRadiant.notVerified")}</option>
          </Select>
        </div>
      </div>
      {error && <Note tone="bad">{error}</Note>}
      {searched && <PrimeRadiantSearch request={searched} onOpenPage={onOpen} onBusy={setSearching} onClose={close} />}
      {!list ? !error && <Section><Loading label={t("primeRadiant.loading")} rows={6} /></Section> : list.total === 0 ? (
        <State icon="search_off" title={t("primeRadiant.browse.none")} action={<Button onClick={() => { set(NO_FILTERS); close(); }}>{t("primeRadiant.browse.clearFilters")}</Button>} testId="prime-radiant-browse-none">{filters.q.trim() ? t("primeRadiant.browse.noneHelp") : undefined}</State>
      ) : (
        <Section title={filtered ? t("primeRadiant.browse.found", { n: formatCount(list.total, locale) }) : t("primeRadiant.countPages", { n: formatCount(list.total, locale) })}>
          <div ref={rows} data-testid="prime-radiant-page-list" className="pr-long">
            {list.pages.map((p) => (
              <PageRow key={p.path} path={p.path} title={p.title} verified={p.verified} broken={!p.valid} onOpen={onOpen} testId="prime-radiant-page-row"
                about={<>{p.summary && <span className="pr-line">{p.summary}</span>}<span className="pr-line k-small">{[p.type ? t(`primeRadiant.type.${p.type}`) : null, p.domain, t("primeRadiant.claimsCount", { n: p.claims })].filter(Boolean).join(" · ")}</span></>} />
            ))}
          </div>
          {left > 0 && (
            <div className="k-pad k-split">
              <span className="k-small">{t("primeRadiant.browse.shown", { shown: formatCount(list.pages.length, locale), total: formatCount(list.total, locale) })}</span>
              <Button busy={pages.adding} onClick={() => void pages.more()} testId="prime-radiant-browse-more">{t("primeRadiant.browse.more")}</Button>
            </div>
          )}
        </Section>
      )}
    </div>
  );
}
