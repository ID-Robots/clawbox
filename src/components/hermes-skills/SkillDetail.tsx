'use client';

import { type ReactNode, useEffect, useRef, useState } from 'react';
import { useOffScreen } from '@/lib/mobile-back';
import { Button, Buttons, CopyButton, Fact, Facts, Fold, Icon, Note, Pad, Row, Section, State, Status, Tag } from '@/components/kit';
import { type HermesSkill, type HermesSkillDetail, type InstalledHermesSkill, type ScanFinding, formatBytes, sourceLabel } from '@/lib/hermes-skills';
import { platformName, useCopy } from './copy';
import { ExternalUrl, ScanChip, SkillTile, TrustChip } from './primitives';
import { Docs, DocsPending } from './SkillDocs';
import { SkillKey } from './SkillKey';

type AnySkill = HermesSkill | InstalledHermesSkill;

/** A name and what it is, for the technical folds. */
function Said({ name, children }: { name: string; children: ReactNode }) {
  return <Row label={name} wrap><span className="k-row-value" style={{ overflowWrap: 'anywhere' }}>{children}</span></Row>;
}

/** What the owner has to give it, and what the box has to have. The keys first: they are the only thing to do. */
function Needs({ detail }: { detail: HermesSkillDetail }) {
  const COPY = useCopy();
  const req = detail.requirements;
  if (!req) return null;
  const missing = req.commands.filter((c) => c.present === false);
  const rest = req.commands.length > missing.length || req.dependencies.length || req.envVars.length || req.credentialFiles.length || req.compatibility;
  if (!missing.length && !rest && !req.setupHelp && !req.secrets.length) return null;
  return (
    <Section title={COPY.sectionRequirements}>
      {missing.length > 0 && <Row label={COPY.reqMissing} wrap><span className="k-row-value">{missing.map((c) => c.name).join(', ')}</span><Status tone="warn">{COPY.reqCommandMissing}</Status></Row>}
      {req.setupHelp && <Pad><p className="k-plain">{req.setupHelp}</p></Pad>}
      {req.setupHelp && req.setupHelpUrl && <Row icon="help" label={COPY.reqSetupGuide} href={req.setupHelpUrl} />}
      {req.secrets.map((s) => (s.envVar ? <SkillKey key={s.label} label={s.label} envVar={s.envVar} getUrl={s.providerUrl} />
        : s.providerUrl ? <Row key={s.label} icon="key" label={s.label} help={COPY.reqGetKey} href={s.providerUrl} /> : <Row key={s.label} icon="key" label={s.label} />))}
      {rest && (
        <Fold title={COPY.technical} plain>
          {req.commands.length > 0 && (
            <Said name={COPY.reqCommands}>
              {req.commands.map((c, i) => (
                <span key={c.name} title={c.present === null ? undefined : `${c.name}: ${c.present ? COPY.reqCommandPresent : COPY.reqCommandMissing}`}>
                  {i > 0 && ', '}<span className="k-code">{c.name}</span>{c.present === false && ` (${COPY.reqCommandMissing})`}
                </span>
              ))}
            </Said>
          )}
          {req.dependencies.length > 0 && <Said name={COPY.reqDependencies}>{req.dependencies.join(', ')}</Said>}
          {req.envVars.length > 0 && <Said name={COPY.reqEnvVars}><span className="k-code">{req.envVars.join(', ')}</span></Said>}
          {req.credentialFiles.map((f) => <Said key={f.path} name={COPY.reqCredentials}><span className="k-code">{f.path}</span>{f.description && ` ${f.description}`}</Said>)}
          {req.compatibility && <Said name={COPY.reqCompatibility}>{req.compatibility}</Said>}
        </Fold>
      )}
    </Section>
  );
}

const SEVERITY_ORDER = ['critical', 'high', 'medium', 'low', 'info'];

function severityRank(f: ScanFinding): number {
  const i = SEVERITY_ORDER.indexOf((f.severity || 'info').toLowerCase());
  return i === -1 ? SEVERITY_ORDER.length : i;
}

/** Whose it is and what the check found. The addresses it came from are behind a fold. */
function Safety({ detail, identifier }: { detail: HermesSkillDetail; identifier: string }) {
  const COPY = useCopy();
  const { security, provenance: from } = detail;
  const key = COPY.trustKey(detail.trust);
  const findings = (security?.findings || []).slice().sort((a, b) => severityRank(a) - severityRank(b));
  const scanned = COPY.relativeDate(security?.scannedAt);
  return (
    <Section title={COPY.sectionSecurity}>
      <Row label={COPY.trustHelp(key)} wrap><TrustChip trust={detail.trust} provider={detail.provider} /></Row>
      {security?.verdict && (
        <Row label={COPY.facetSafety} help={[security.summary, scanned].filter(Boolean).join(' · ') || undefined} wrap><ScanChip verdict={security.verdict} findings={findings.length} /></Row>
      )}
      {findings.length > 0 && (
        <Fold title={COPY.showAllFindings(findings.length)} plain open={findings.length < 4}>
          <Pad>
            <ul className="hs-finds">
              {findings.map((f, i) => (
                <li key={`${f.patternId}-${f.file}-${f.line}-${i}`}>
                  <Tag tone={severityRank(f) <= 1 ? 'bad' : 'warn'}>{f.severity || 'info'}</Tag> {f.description || f.patternId}
                  <span className="k-small" style={{ display: 'block', overflowWrap: 'anywhere' }}>{f.patternId}{f.file && ` · ${f.file}${typeof f.line === 'number' ? `:${f.line}` : ''}`}</span>
                </li>
              ))}
            </ul>
          </Pad>
        </Fold>
      )}
      <Fold title={COPY.origin} plain>
        <Row label={COPY.identifier} help={<span style={{ overflowWrap: 'anywhere' }}>{identifier}</span>}><CopyButton text={identifier} label={COPY.copyIdentifier} done={COPY.copied} /></Row>
        {from?.sourceUrl && <Said name={from.sourceUrlVerified ? COPY.provSource : COPY.provSourceUnverified}><ExternalUrl href={from.sourceUrl} /></Said>}
        {from?.repoUrl && from.repoUrl !== from.sourceUrl && <Said name={COPY.provRepo}><ExternalUrl href={from.repoUrl} /></Said>}
        {from?.detailUrl && <Said name={COPY.provDetailPage}><ExternalUrl href={from.detailUrl} /></Said>}
        {from?.homepage && <Said name={COPY.provHomepage}><ExternalUrl href={from.homepage} /></Said>}
        {typeof from?.installCount === 'number' && <Said name={COPY.provWeeklyInstalls}>{from.installCount.toLocaleString()}</Said>}
        {from?.installCommand && <Said name={COPY.provInstallCommand}><span className="k-code">{from.installCommand}</span></Said>}
        {security?.contentHashShort && <Said name={COPY.provContentHash}><span className="k-code">{security.contentHashShort}</span></Said>}
        {security?.scannerVersion && <Said name={COPY.scanner}>{security.scannerVersion}</Said>}
      </Fold>
    </Section>
  );
}

/** Its version, author, size and dates: four at a glance, the rest under them. */
function Glance({ detail }: { detail: HermesSkillDetail }) {
  const COPY = useCopy();
  const install = detail.install;
  const ago = COPY.relativeDate(install?.installedAt);
  const updated = install?.updatedAt && install.updatedAt !== install.installedAt ? COPY.relativeDate(install.updatedAt) : undefined;
  const all: [id: string, name: string, says: ReactNode][] = [
    ['version', COPY.fieldVersion, detail.version], ['author', COPY.fieldAuthor, detail.author], ['installed', COPY.fieldInstalled, ago], ['updated', COPY.fieldUpdated, updated],
    ['size', COPY.fieldSize, install?.fileCount ? `${COPY.fileCount(install.fileCount)}${install.bytes ? ` · ${formatBytes(install.bytes)}` : ''}` : undefined],
    ['category', COPY.fieldCategory, detail.category && COPY.category(detail.category)], ['license', COPY.fieldLicense, detail.license], ['platforms', COPY.fieldPlatforms, detail.platforms?.map(platformName).join(', ')], ['includes', COPY.fieldIncludes, install?.supportDirs.join(', ')],
  ];
  const told: Fact[] = all.filter(([, , says]) => says).map(([id, name, says]) => ({ id, name, says }));
  if (!told.length) return null;
  const n = told.length === 5 || told.length > 6 ? 4 : told.length;
  return (
    <Section title={COPY.sectionGlance} bare>
      <Facts facts={told.slice(0, n)} />
      {told.length > n && <Fold title={COPY.moreFacts}>{told.slice(n).map((fact) => <Said key={fact.id} name={String(fact.name)}>{fact.says}</Said>)}</Fold>}
    </Section>
  );
}

/** One skill: what it does, putting it on the box or taking it off, what it needs, and whether to believe it. */
export function SkillDetail({ skill, detail, phase, error, ambiguous, action, installedNames, onBack, onOpenSkill }: {
  skill: AnySkill;
  detail: HermesSkillDetail | null;
  phase: 'idle' | 'meta' | 'docs' | 'done';
  error: string | null;
  ambiguous: { query: string; candidates: HermesSkill[] } | null;
  action: ReactNode;
  installedNames: Set<string>;
  onBack: () => void;
  onOpenSkill: (skill: HermesSkill) => void;
}) {
  const COPY = useCopy();
  const offScreen = useOffScreen();
  useEffect(() => {
    if (offScreen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented) onBack();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onBack, offScreen]);

  // Opening a card unmounts the grid, so focus falls back to <body>: a keyboard
  // user would have to tab from the top of the document and a screen reader
  // would announce nothing. Move it to this skill's name instead. (The store
  // gives the focus back to the card on Back.)
  const headingRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => { headingRef.current?.focus({ preventScroll: true }); }, [skill.id]);
  const [allTags, setAllTags] = useState(false);

  const identifier = ('identifier' in skill && skill.identifier) || skill.id;
  const description = detail?.description || skill.description;
  const provenanceNote = detail?.provenanceNote || ('provenanceNote' in skill ? skill.provenanceNote : undefined);
  const tags = detail?.tags || skill.tags || [];
  const platforms = detail?.platforms || ('platforms' in skill ? skill.platforms : undefined);
  const incompatible = detail?.incompatible ?? ('incompatible' in skill ? skill.incompatible : false);
  const trust = COPY.trustKey(detail?.trust || skill.trust);
  const source = detail?.source || skill.source;

  // The documentation is still on its way: no body yet, and the fetch that
  // would bring one has not finished. The SKELETON covers every pre-`done`
  // phase, because during `meta` the panel has nothing else in it — every card
  // below is gated on `detail` — and removing it would replace a placeholder
  // with a blank body.
  const docsPending = phase !== 'done' && !detail?.body;
  // What is ANNOUNCED, and what the stopwatch times, is narrower: only the
  // phase that shells out to `hermes skills inspect`. Phase 1 never spawns the
  // CLI, and `useSkillDetail` reports `meta` for a frame on every selection
  // change, so saying "loading documentation" there would announce a fetch
  // that has not started and time a request that is usually sub-second.
  const docsFetching = phase === 'docs';
  // The identity `useSkillDetail` fetches and caches on — `detailKey()` there.
  const fetchKey = `${'origin' in skill ? 'i' : 'b'}:${identifier}`;

  return (
    <div className="k-stack" data-testid="skill-detail">
      <div className="st-head">
        <SkillTile name={skill.name} category={detail?.category || skill.category} tags={tags} large />
        <div>
          <h2 ref={headingRef} tabIndex={-1} className="k-title">{detail?.name || skill.name}</h2>
          <p className="k-about">{[detail?.provider || COPY.trustBucket(trust), trust !== 'official' && source && sourceLabel(source)].filter(Boolean).join(' · ')}</p>
          <div className="st-do">{action}</div>
        </div>
      </div>

      {/* Anything that changes whether the owner should install it. */}
      {incompatible && platforms?.length ? <Note tone="warn" live={false}>{COPY.platformWarning(platforms)}</Note> : null}
      {'enabled' in skill && skill.enabled === false && <Note live={false} title={COPY.skillDisabled}>{COPY.skillDisabledHelp}</Note>}
      {trust === 'community' && !('origin' in skill) && <Note tone="warn" live={false}>{COPY.trustHelp('community')}</Note>}
      {error && <Note>{error}</Note>}

      {ambiguous ? (
        <Section title={COPY.ambiguousTitle(ambiguous.candidates.length, ambiguous.query)}>
          {ambiguous.candidates.map((c) => <Row key={c.id} label={c.name} help={<>{c.source && `${sourceLabel(c.source)} · `}{c.id}</>} value={COPY.trustBucket(COPY.trustKey(c.trust))} onPress={() => onOpenSkill(c)} />)}
        </Section>
      ) : (
        <>
          {(description || provenanceNote) && (
            <Section title={COPY.sectionAbout}>
              <Pad>
                <p className="k-plain" style={{ whiteSpace: 'pre-line', overflowWrap: 'anywhere' }}>{description || provenanceNote}</p>
                {tags.length > 0 && (
                  <div className="st-tags" style={{ marginTop: 12 }}>
                    {tags.slice(0, allTags ? undefined : 8).map((tag) => <Tag key={tag}>{tag}</Tag>)}
                    {tags.length > 8 && !allTags && <Button kind="quiet" small onClick={() => setAllTags(true)}>{COPY.filtersShowAll(tags.length - 8)}</Button>}
                  </div>
                )}
              </Pad>
            </Section>
          )}
          {detail && <Needs detail={detail} />}
          {detail && <Glance detail={detail} />}
          {detail && <Safety detail={detail} identifier={identifier} />}
          {detail?.relatedSkills?.length ? (
            <Section title={COPY.sectionRelated} bare>
              <Buttons>
                {detail.relatedSkills.map((name) => <Button key={name} small onClick={() => onOpenSkill({ id: name, name })}><Icon name={installedNames.has(name) ? 'check_circle' : 'extension'} />{name}{installedNames.has(name) && <span className="k-sr"> ({COPY.installed})</span>}</Button>)}
              </Buttons>
            </Section>
          ) : null}
          {docsPending && <DocsPending key={`${fetchKey}:${docsFetching}`} fetching={docsFetching} />}
          {detail?.body && <Docs detail={detail} />}
          {phase === 'done' && detail && !detail.body && <State icon="description" title={COPY.docsUnavailable} />}
        </>
      )}
      {/* MOUNTED IN EVERY STATE, empty when there is nothing to say. A live
          region that appears together with its text announces a node
          insertion, which assistive tech may drop; one that is already
          there announces a text CHANGE, which it will not — and the same
          applies on the way out, where the emptying is what says the wait
          is over. So it sits outside the branch below, which unmounts.
          (The same reasoning, and the same shape, as AiProviderList's.) */}
      <p className="k-sr" role="status" aria-live="polite">{docsFetching ? COPY.docsLoading : ''}</p>
    </div>
  );
}
