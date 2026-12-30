'use client';

import { useCallback, useEffect, useMemo, useRef } from 'react';
import { Button, Loading, Note, PageHeader, Row, SearchBox, Section, Select, State, Status, Working } from '@/components/kit';
import { type HermesSkill, type InstalledHermesSkill, SORT_OPTIONS, type SortOption } from '@/lib/hermes-skills';
import type { InstalledFacetGroup } from '@/lib/hermes-skill-facets';
import { useT } from '@/lib/i18n';
import { Goals } from '../store/parts';
import { useCopy } from './copy';
import { ActiveFilterChips, FacetRail, type FacetGroupSpec, chipsFromGroups } from './FacetRail';
import { BrowseAction, InstalledAction, SkillCard, SkillGrid } from './SkillCard';
import type { useInstalledSkills } from './useInstalledSkills';
import type { BrowseFacetGroup, CatalogController } from './useSkillCatalog';
import type { SkillChanges } from './useSkillChanges';
import type { useInstalledFilter } from './useSkillFilters';

const FILTERS = 'hs-filters';

function FilterButton({ open, onToggle, count }: { open: boolean; onToggle: () => void; count: number }) {
  const COPY = useCopy();
  return (
    <Button icon="tune" testId="hs-filters-button" aria-expanded={open} aria-controls={FILTERS} onClick={onToggle}>
      {count > 0 ? COPY.filtersButtonWithCount(count) : COPY.filtersButton}
    </Button>
  );
}

/** Whether the panel stays open: the shell keeps it, so it is as it was on the way back from a skill. */
interface Panel { filters: boolean; setFilters: (open: boolean) => void }

/** Everything Hermes can be taught. */
export function Browse({ catalog, groups, changes, onOpen, filters, setFilters }: Panel & { catalog: CatalogController; groups: FacetGroupSpec[]; changes: SkillChanges; onOpen: (skill: HermesSkill) => void }) {
  const COPY = useCopy();
  const { t } = useT();
  const chips = useMemo(() => chipsFromGroups(groups), [groups]);

  const sentinel = useRef<HTMLDivElement>(null);
  const { hasMore, loadMore, results } = catalog;
  const more = useRef(loadMore);
  useEffect(() => { more.current = loadMore; }, [loadMore]);
  // Armed again by every page that came, and by nothing else: a page that failed is asked for by scrolling back to the end, or with the button there.
  useEffect(() => {
    const node = sentinel.current;
    if (!node || !hasMore) return;
    const observer = new IntersectionObserver(
      (entries) => { if (entries.some((e) => e.isIntersecting)) more.current(); },
      { root: node.closest('.k-main'), rootMargin: '400px' },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [hasMore, results]);

  const q = catalog.query.trim();
  /** The one browse refusal the owner caused, and the only one Retry cannot fix. */
  const badQuery = catalog.error === 'bad_query';
  // A refusal the owner can undo by unticking, not by retrying: the rail's own
  // values, refused by the route. Retry resends exactly what was rejected.
  const badFilter = catalog.error === 'invalid_argument' || catalog.error === 'too_many_facets';
  // Two ways to earn the first-run panel: the device says it is still building
  // the index (`preparing` — true even though the request has COMPLETED, which
  // is the whole point), or a request is genuinely taking long enough that a
  // bare spinner stops being an explanation.
  const firstRun = catalog.preparing || (catalog.loading && catalog.slow);
  // Dated by the DOWNLOAD, not the publisher's build stamp — the latter never
  // moves on a refetch, so it said "21 days ago" about a fresh catalogue.
  const staleWhen = catalog.catalog?.stale ? COPY.relativeDate(catalog.catalog.fetchedAt) : undefined;
  const footnotes: string[] = [];
  // TASK-452's other half: a surface that states a number confidently and
  // wrongly. Without the offline index the counts CAN only be measured over
  // the rows that came back, so the rail says which of the two it is doing.
  if (catalog.facetScope === 'loaded') footnotes.push(COPY.facetCountsLoaded(catalog.results.length));
  footnotes.push(COPY.facetSafetyBrowseNote);
  const front = !q && catalog.activeCount === 0;
  const many = catalog.degraded ? (catalog.results.length ? COPY.degradedCount(catalog.results.length) : '') : catalog.total > 0 ? COPY.showingRange(1, catalog.results.length, catalog.total) : '';

  return (
    <>
      <PageHeader title={COPY.tabBrowse} about={catalog.catalog?.skillCount ? COPY.subtitleWithCount(catalog.catalog.skillCount) : COPY.subtitleFallback} />
      <div className="k-tools st-tools" role="search">
        <SearchBox value={catalog.query} onChange={catalog.setQuery} label={COPY.searchLabel} clear={COPY.clearSearch} busy={catalog.loading && catalog.results.length > 0 ? COPY.searchBusy : null} testId="hs-browse-search" />
        <FilterButton open={filters} onToggle={() => setFilters(!filters)} count={catalog.activeCount} />
      </div>
      <ActiveFilterChips chips={chips} onRemove={(group, id) => catalog.removeFacet(group as BrowseFacetGroup, id)} onClearAll={catalog.clearFilters} />
      {filters && (
        <>
          <Section>
            <Row label={COPY.sortLabel}>
              <Select id="hs-sort" aria-label={COPY.sortLabel} value={catalog.sort} onChange={(e) => catalog.setSort(e.target.value as SortOption)}>
                {SORT_OPTIONS.filter((s) => s !== 'popular' || catalog.selected.source.includes('browse-sh')).map((s) => <option key={s} value={s}>{COPY.sortOptions[s]}</option>)}
              </Select>
            </Row>
          </Section>
          <FacetRail id={FILTERS} groups={groups} activeCount={catalog.activeCount} onClearAll={catalog.clearFilters} footnotes={footnotes} />
        </>
      )}
      {front && !filters && !catalog.error && !catalog.preparing && <Goals onPick={catalog.setQuery} />}
      <Section title={q ? t('st.found', { what: q }) : catalog.results.length > 0 ? t('sk.all') : undefined} about={catalog.results.length > 0 ? [many, staleWhen && COPY.catalogStale(staleWhen)].filter(Boolean).join('. ') || undefined : undefined} bare>
        {firstRun && (
          <Note title={COPY.buildingCatalog}>
            <p>{COPY.buildingCatalogAuto}</p>
            <Working label={COPY.buildingCatalog} />
          </Note>
        )}
        {catalog.loading && catalog.results.length === 0 && !firstRun && <Loading label={COPY.searchBusy} rows={5} />}
        {/* A search the route would not run is the owner's to fix, not the
            device's: Retry re-sends the same rejected text, so that case
            gets the search's own icon and the button that empties it. */}
        {catalog.error && !catalog.loading && (
          <State
            icon={badQuery || badFilter ? 'search_off' : 'cloud_off'} title={COPY.browseError(catalog.error)} alert
            action={badQuery ? <Button kind="main" onClick={() => catalog.setQuery('')}>{COPY.clearSearch}</Button>
              : badFilter ? <Button kind="main" onClick={catalog.clearFilters}>{COPY.filtersClearAll}</Button>
              : <Button kind="main" icon="refresh" onClick={catalog.reload}>{COPY.retry}</Button>}
          />
        )}
        {/* "Nothing here" is a claim about the catalogue, so it may only be
            made once the device HAS one — never while it is still building. */}
        {!catalog.error && !catalog.loading && !catalog.preparing && catalog.results.length === 0 && (
          <State
            icon="search_off" title={q ? COPY.emptySearch(q) : catalog.activeCount > 0 ? COPY.emptyFiltered : COPY.emptyCatalog}
            action={catalog.activeCount > 0 ? <Button onClick={catalog.clearFilters}>{COPY.filtersClearAll}</Button> : q ? <Button icon="close" onClick={() => catalog.setQuery('')}>{COPY.clearSearch}</Button> : undefined}
          >
            {catalog.activeCount === 0 && COPY.emptySearchHint}
          </State>
        )}
        {catalog.results.length > 0 && (
          <SkillGrid busy={catalog.loading}>
            {catalog.results.map((skill) => <SkillCard key={skill.id} skill={skill} onOpen={() => onOpen(skill)} action={<BrowseAction skill={skill} changes={changes} />} />)}
          </SkillGrid>
        )}
        {hasMore && (
          <div className="st-more" ref={sentinel}>
            {catalog.appending ? <Status tone="busy">{COPY.loadingMore}</Status> : <Button kind="quiet" onClick={loadMore}>{COPY.loadMore}</Button>}
          </div>
        )}
      </Section>
    </>
  );
}

/** What is on this box: what the owner added first, what came with it after. */
export function Installed({ installed, filter, changes, onOpen, onBrowse, filters, setFilters }: Panel & {
  installed: ReturnType<typeof useInstalledSkills>; filter: ReturnType<typeof useInstalledFilter>; changes: SkillChanges; onOpen: (skill: InstalledHermesSkill) => void; onBrowse: () => void;
}) {
  const COPY = useCopy();
  const { t } = useT();
  const chips = useMemo(() => chipsFromGroups(filter.groups), [filter.groups]);
  const { skills, loading, error, refresh } = installed;
  const again = useCallback(() => { void refresh(); }, [refresh]);
  const q = filter.query.trim();
  const added = filter.shown.filter((skill) => skill.origin !== 'builtin');
  const came = filter.shown.filter((skill) => skill.origin === 'builtin');
  const list = (which: InstalledHermesSkill[]) => (
    <SkillGrid busy={loading}>
      {which.map((skill) => <SkillCard key={skill.id} skill={skill} onOpen={() => onOpen(skill)} action={<InstalledAction skill={skill} changes={changes} />} />)}
    </SkillGrid>
  );
  return (
    <>
      <PageHeader title={COPY.tabInstalled} about={t('sk.mine.about')} action={<Button icon="add" onClick={onBrowse}>{COPY.browseSkills}</Button>} />
      {skills.length > 0 && (
        <div className="k-tools st-tools" role="search">
          <SearchBox value={filter.query} onChange={filter.setQuery} label={COPY.searchLabel} clear={COPY.clearSearch} testId="hs-installed-search" />
          <FilterButton open={filters} onToggle={() => setFilters(!filters)} count={filter.activeCount} />
        </div>
      )}
      <ActiveFilterChips chips={chips} onRemove={(group, id) => filter.remove(group as InstalledFacetGroup, id)} onClearAll={filter.clear} />
      {filters && skills.length > 0 && <FacetRail id={FILTERS} groups={filter.groups} activeCount={filter.activeCount} onClearAll={filter.clear} />}
      {loading && skills.length === 0 && <Loading label={COPY.searchBusy} rows={5} />}
      {/* A failed read and an empty list are DIFFERENT answers — and a
          failed REFRESH is a third: the list on screen is still the last
          good answer, so it stays and the failure is a note above it
          rather than an empty state contradicting the grid below. */}
      {error && !loading && skills.length === 0 && <State icon="cloud_off" title={COPY.installedError} alert action={<Button kind="main" icon="refresh" onClick={again}>{COPY.retry}</Button>} />}
      {error && skills.length > 0 && <Note tone="warn" action={<Button small icon="refresh" busy={loading} onClick={again}>{COPY.retry}</Button>}>{COPY.installedStale}</Note>}
      {!error && !loading && skills.length === 0 && <State icon="extension" title={COPY.emptyInstalled} action={<Button kind="main" onClick={onBrowse}>{COPY.browseSkills}</Button>}>{COPY.emptyInstalledHint}</State>}
      {skills.length > 0 && filter.shown.length === 0 && (
        <State icon="search_off" title={q ? COPY.emptySearch(q) : COPY.emptyFiltered}
          action={filter.activeCount > 0 ? <Button onClick={filter.clear}>{COPY.filtersClearAll}</Button> : <Button icon="close" onClick={() => filter.setQuery('')}>{COPY.clearSearch}</Button>} />
      )}
      {added.length > 0 && <Section title={t('sk.added')} bare>{list(added)}</Section>}
      {came.length > 0 && <Section title={t('sk.came')} bare>{list(came)}</Section>}
    </>
  );
}
