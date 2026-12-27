'use client';

import { useCallback, useMemo, useState } from 'react';
import { type InstalledHermesSkill, MAX_FACET_VALUES, sourceLabel } from '@/lib/hermes-skills';
import {
  type InstalledFacetGroup,
  type InstalledSelection,
  EMPTY_INSTALLED_SELECTION,
  INSTALLED_FACET_GROUPS,
  SAFETY_BUCKETS,
  TRUST_BUCKETS,
  categoryLabelFromKey,
  facetInstalled,
  fixedFacets,
  rankFacets,
} from '@/lib/hermes-skill-facets';
import { useCopy } from './copy';
import type { FacetGroupSpec } from './FacetRail';
import type { CatalogController } from './useSkillCatalog';

/**
 * What the two lists can be narrowed by (TASK-3907: moved out of
 * HermesSkillsStore.tsx as it was): the store's own counts for what can be
 * added, this box's for what is on it.
 */

/** The store's list. */
export function useBrowseGroups(catalog: CatalogController): FacetGroupSpec[] {
  const COPY = useCopy();
  const { toggleFacet } = catalog;
  const trustFacetLabel = useCallback((id: string) => COPY.trustBucket(id), [COPY]);
  return useMemo<FacetGroupSpec[]>(
    () => [
      {
        id: 'trust',
        legend: COPY.facetTrust,
        options: catalog.facets.trust.map((f) => ({ ...f, label: trustFacetLabel(f.id) })),
        selected: catalog.selected.trust,
        onToggle: (id) => toggleFacet('trust', id),
      },
      {
        id: 'source',
        legend: COPY.sourceLabel,
        options: catalog.facets.sources,
        selected: catalog.selected.source,
        onToggle: (id) => toggleFacet('source', id),
      },
      {
        id: 'category',
        legend: COPY.categoryLabel,
        options: catalog.facets.categories.map((f) => ({ ...f, label: COPY.category(f.id) || f.label })),
        selected: catalog.selected.category,
        onToggle: (id) => toggleFacet('category', id),
        // Only 739 of the device's 90 605 catalogue rows declare a category, so
        // the group says how much of the result set it can even speak for,
        // rather than letting its buckets imply they add up to the total.
        note:
          catalog.total > 0
            ? COPY.facetCategoryCoverage(catalog.categoryCoverage, catalog.total)
            : undefined,
      },
      {
        id: 'provider',
        legend: COPY.providerLabel,
        options: catalog.facets.providers,
        selected: catalog.selected.provider,
        onToggle: (id) => toggleFacet('provider', id),
      },
    ],
    [
      COPY,
      catalog.facets,
      catalog.selected,
      catalog.categoryCoverage,
      catalog.total,
      toggleFacet,
      trustFacetLabel,
    ],
  );
}

/** The skills on this box, searched and narrowed. */
export function useInstalledFilter(skills: InstalledHermesSkill[]) {
  const COPY = useCopy();
  const [installedQuery, setInstalledQuery] = useState('');
  const [installedSelection, setInstalledSelection] = useState<InstalledSelection>(EMPTY_INSTALLED_SELECTION);
  // The text search runs FIRST so the rail's counts describe what the search
  // left behind — the same relationship Browse has, where the server counts
  // facets over the query-matched rows.
  const installedSearched = useMemo(() => {
    const q = installedQuery.trim().toLowerCase();
    if (!q) return skills;
    return skills.filter(
      (s) =>
        s.name.toLowerCase().includes(q) ||
        s.id.toLowerCase().includes(q) ||
        (s.description || '').toLowerCase().includes(q),
    );
  }, [skills, installedQuery]);

  const installedFacets = useMemo(
    () => facetInstalled(installedSearched, installedSelection),
    [installedSearched, installedSelection],
  );
  const installedFiltered = installedFacets.rows;
  const installedActiveCount = INSTALLED_FACET_GROUPS.reduce(
    (n, group) => n + installedSelection[group].length,
    0,
  );

  const toggleInstalledFacet = useCallback((group: InstalledFacetGroup, id: string) => {
    setInstalledSelection((prev) => ({
      ...prev,
      [group]: prev[group].includes(id) ? prev[group].filter((v) => v !== id) : [...prev[group], id],
    }));
  }, []);
  const removeInstalledFacet = useCallback((group: InstalledFacetGroup, id: string) => {
    setInstalledSelection((prev) => ({ ...prev, [group]: prev[group].filter((v) => v !== id) }));
  }, []);
  const clearInstalledFilters = useCallback(() => setInstalledSelection(EMPTY_INSTALLED_SELECTION), []);

  // Trust and safety are fixed vocabularies, so their labels are COPY; a source
  // id or a category key is registry DATA and is labelled from itself. The two
  // origins the device invents (`builtin`, `local`) do have copy, and reusing
  // the store's own origin words keeps one vocabulary on the card and the rail.
  const trustFacetLabel = useCallback((id: string) => COPY.trustBucket(id), [COPY]);
  const safetyFacetLabel = useCallback((id: string) => COPY.safetyBucket(id), [COPY]);
  const sourceFacetLabel = useCallback(
    (id: string) =>
      id === 'builtin' ? COPY.originBuiltin : id === 'local' ? COPY.originLocal : sourceLabel(id),
    [COPY],
  );
  const installedGroups = useMemo<FacetGroupSpec[]>(
    () => [
      {
        id: 'trust',
        legend: COPY.facetTrust,
        options: fixedFacets(
          TRUST_BUCKETS,
          installedFacets.counts.trust,
          installedSelection.trust,
          trustFacetLabel,
        ),
        selected: installedSelection.trust,
        onToggle: (id) => toggleInstalledFacet('trust', id),
      },
      {
        id: 'safety',
        legend: COPY.facetSafety,
        options: fixedFacets(
          SAFETY_BUCKETS,
          installedFacets.counts.safety,
          installedSelection.safety,
          safetyFacetLabel,
        ),
        selected: installedSelection.safety,
        onToggle: (id) => toggleInstalledFacet('safety', id),
      },
      {
        id: 'category',
        legend: COPY.categoryLabel,
        options: rankFacets(
          installedFacets.counts.category,
          installedSelection.category,
          (id) => COPY.category(id) || categoryLabelFromKey(id),
          MAX_FACET_VALUES,
        ),
        selected: installedSelection.category,
        onToggle: (id) => toggleInstalledFacet('category', id),
      },
      {
        id: 'source',
        legend: COPY.sourceLabel,
        options: rankFacets(
          installedFacets.counts.source,
          installedSelection.source,
          sourceFacetLabel,
          MAX_FACET_VALUES,
        ),
        selected: installedSelection.source,
        onToggle: (id) => toggleInstalledFacet('source', id),
      },
    ],
    [
      COPY,
      installedFacets.counts,
      installedSelection,
      safetyFacetLabel,
      sourceFacetLabel,
      toggleInstalledFacet,
      trustFacetLabel,
    ],
  );

  return { query: installedQuery, setQuery: setInstalledQuery, shown: installedFiltered, groups: installedGroups, activeCount: installedActiveCount, remove: removeInstalledFacet, clear: clearInstalledFilters };
}
