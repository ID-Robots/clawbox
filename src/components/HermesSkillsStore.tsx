'use client';

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import AgentRolesSection from '@/components/AgentRolesSection';
import { AppFrame } from '@/components/kit';
import { useT } from '@/lib/i18n';
import { useSessionUser } from '@/lib/use-session-user';
import { type HermesSkill, isRemovableOrigin } from '@/lib/hermes-skills';
import { useCopy } from './hermes-skills/copy';
import { Browse, Installed } from './hermes-skills/Lists';
import { Questions } from './hermes-skills/Questions';
import { BrowseAction, FixedOrigin } from './hermes-skills/SkillCard';
import { SkillDetail } from './hermes-skills/SkillDetail';
import { useInstalledSkills } from './hermes-skills/useInstalledSkills';
import { type AnySkill, useSkillChanges } from './hermes-skills/useSkillChanges';
import { useSkillCatalog } from './hermes-skills/useSkillCatalog';
import { useSkillDetail } from './hermes-skills/useSkillDetail';
import { useBrowseGroups, useInstalledFilter } from './hermes-skills/useSkillFilters';
import MySkills from './store/MySkills';

/** 'roles': the Agent roles (TASK-3711); 'mine': the skills made on this box, the owner's only (TASK-4110). The Hermes edition has no App Store window, so both live here. */
type Page = 'installed' | 'browse' | 'roles' | 'mine';

/**
 * Hermes-flavoured skills store: the Hermes edition's equivalent of the App
 * Store, in the same shape (TASK-3907). It manages its own installed list,
 * creates no desktop icons, and drives Hermes' own CLI (~/.hermes/skills)
 * through /setup-api/hermes/skills/*.
 *
 * This file is the SHELL: which page is open, the way into one skill and back,
 * and what is read out. The data lives in the hooks (`useSkill…`,
 * `useInstalledSkills`), installing and removing in `useSkillChanges`, what is
 * drawn in ./hermes-skills/*.
 */
export default function HermesSkillsStore({ testId = 'hermes-skills-store' }: { testId?: string }) {
  const COPY = useCopy();
  const { t } = useT();
  const isOwner = useSessionUser()?.isOwner === true;
  const [page, setPage] = useState<Page>('installed');
  const [selected, setSelected] = useState<AnySkill | null>(null);
  // A SECOND polite region, kept apart from the one of the changes: an install
  // narration and a "42 skills match" are different announcements, and sharing
  // one node meant whichever landed second silently replaced the other.
  const [filterLive, setFilterLive] = useState('');
  const [filters, setFilters] = useState(false);

  const browsing = page === 'browse';
  const catalog = useSkillCatalog(browsing);
  const installed = useInstalledSkills();
  const inspectId = selected ? ('identifier' in selected && selected.identifier) || selected.id : null;
  // A skill picked from the Installed page is identified by its DIRECTORY name,
  // which the route may only resolve against disk when it knows that's where
  // the id came from (bare registry ids collide with bundled directories).
  const detail = useSkillDetail(inspectId, !!selected && 'origin' in selected);
  const changes = useSkillChanges(installed, detail);
  const browseGroups = useBrowseGroups(catalog);
  const filter = useInstalledFilter(installed.skills);

  // The result count, announced politely — but only when the FILTERS moved.
  // Announcing on every render would narrate scrolling, and announcing while a
  // request is still in flight would read out the previous answer's total.
  const groups = browsing ? browseGroups : filter.groups;
  const resultCount = browsing ? catalog.total : filter.shown.length;
  const filterSignature = groups.map((g) => `${g.id}:${g.selected.join('+')}`).join('|');
  // Keyed by PAGE, not just by signature: arriving on one, for the first time
  // or from the other, is not a filter change, and each has its own groups.
  // Seeding here rather than in the handler also makes a remount silent, which
  // is what a fresh view should be.
  const announced = useRef<{ page: Page; signature: string } | null>(null);
  useEffect(() => {
    if (announced.current?.page !== page) {
      announced.current = { page, signature: filterSignature };
      return;
    }
    if (browsing && (catalog.loading || catalog.stale)) return;
    if (announced.current.signature === filterSignature) return;
    announced.current = { page, signature: filterSignature };
    setFilterLive(resultCount === 0 ? COPY.liveResultsNone : COPY.liveResults(resultCount));
  }, [page, browsing, catalog.loading, catalog.stale, filterSignature, resultCount, COPY]);

  // List ↔ one skill. Where the list stood and the card that was opened are
  // both given back on Back: the list unmounts, so without this whoever opened
  // the 70th card came back to card 1 with the focus on <body>.
  const box = useRef<HTMLDivElement>(null);
  const listAt = useRef(0);
  const returnTo = useRef<string | null>(null);
  const openSkill = useCallback((skill: AnySkill) => {
    // Only when we're coming FROM the list: this same handler moves between two
    // skills (the chooser, the related ones), and those must not overwrite the
    // place we still have to return to.
    const list = box.current?.querySelector<HTMLElement>('.k-main');
    if (list && !selected) {
      listAt.current = list.scrollTop;
      returnTo.current = skill.id;
    }
    setSelected(skill);
  }, [selected]);
  const leave = useCallback(() => setSelected(null), []);
  useLayoutEffect(() => {
    const id = returnTo.current;
    const list = box.current?.querySelector<HTMLElement>('.k-main');
    if (selected || !id || !list) return;
    returnTo.current = null;
    // Match on the dataset rather than a built selector: skill ids come from
    // registries and are not guaranteed to be selector-safe.
    for (const node of list.querySelectorAll<HTMLElement>('[data-skill-open]')) if (node.dataset.skillOpen === id) { node.focus({ preventScroll: true }); break; }
    list.scrollTop = listAt.current;
  }, [selected]);

  /** Another page drops the last one's announcement, rather than leaving it beside a list it does not describe. */
  const go = useCallback((next: Page) => { setSelected(null); setPage(next); setFilterLive(''); }, []);

  const action = useMemo(() => {
    if (!selected) return null;
    // Same rule as the installed cards: only hub-installed skills get an action.
    if ('origin' in selected && !isRemovableOrigin(selected.origin)) return <FixedOrigin origin={selected.origin} />;
    // The id resolved to several skills, so it names none of them: installing
    // it can only fail. The chooser below is the whole action here.
    if (detail.ambiguous) return <span className="st-meta">{COPY.ambiguousPickFirst}</span>;
    // Hermes has just refused this id outright, which is a STRONGER reason than
    // the ambiguity above: Install cannot succeed for a skill the device says
    // does not exist, next to a note saying so.
    if (detail.error?.code === 'not_found') return null;
    return <BrowseAction skill={selected as HermesSkill} changes={changes} big />;
  }, [COPY, changes, detail.ambiguous, detail.error?.code, selected]);

  return (
    <AppFrame<Page>
      label={COPY.title} testId={testId} frameRef={box} page={page} onPage={go}
      groups={[{ id: 'main', items: [
        { id: 'installed', label: COPY.tabInstalled, icon: 'check_circle', note: installed.counts.total ? String(installed.counts.total) : null },
        { id: 'browse', label: COPY.tabBrowse, icon: 'storefront' },
        { id: 'roles', label: t('agentRoles.tab'), icon: 'groups' },
        ...(isOwner ? [{ id: 'mine' as const, label: t('st.own.title'), icon: 'lightbulb' }] : []),
      ] }]}
      back={selected ? { id: selected.id, label: 'origin' in selected ? COPY.tabInstalled : COPY.tabBrowse, onBack: leave } : null}
    >
      <Questions changes={changes} detail={detail.detail} />
      {selected ? (
        <SkillDetail
          skill={selected} detail={detail.detail} phase={detail.phase} error={detail.error && COPY.detailError(detail.error.part, detail.error.code)}
          ambiguous={detail.ambiguous} action={action} installedNames={changes.installedNames} onBack={leave} onOpenSkill={openSkill}
        />
      ) : page === 'roles' ? (
        <AgentRolesSection />
      ) : page === 'mine' ? (
        <MySkills />
      ) : browsing ? (
        <Browse catalog={catalog} groups={browseGroups} changes={changes} onOpen={openSkill} filters={filters} setFilters={setFilters} />
      ) : (
        <Installed installed={installed} filter={filter} changes={changes} onOpen={openSkill} onBrowse={() => go('browse')} filters={filters} setFilters={setFilters} />
      )}
      <p className="k-sr" role="status" aria-live="polite">{changes.live}</p>
      <p className="k-sr" role="status" aria-live="polite">{filterLive}</p>
    </AppFrame>
  );
}
