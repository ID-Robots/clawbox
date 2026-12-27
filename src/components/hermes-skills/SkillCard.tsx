'use client';

import type { ReactNode } from 'react';
import { Button, Icon, Status, Working } from '@/components/kit';
import { type HermesSkill, type InstalledHermesSkill, isRemovableOrigin, sourceLabel } from '@/lib/hermes-skills';
import { platformName, useCopy } from './copy';
import { SkillTile } from './primitives';
import type { AnySkill, SkillChanges } from './useSkillChanges';

// One card shape for both lists, the App Store's. The order is fixed: what it
// is, whose it is, what it does, anything that stops it working on this box,
// then the action.

function isInstalledSkill(skill: AnySkill): skill is InstalledHermesSkill {
  return 'origin' in skill;
}

export function SkillCard({ skill, onOpen, action }: { skill: AnySkill; onOpen: () => void; action: ReactNode }) {
  const COPY = useCopy();
  const mine = isInstalledSkill(skill) ? skill : null;
  const theirs = mine ? null : (skill as HermesSkill);
  const installedAgo = COPY.relativeDate(mine?.installedAt);
  const key = COPY.trustKey(skill.trust);
  const checked = key === 'official' || key === 'trusted';
  const about = mine
    ? [COPY.category(mine.category), installedAgo && COPY.installedAgo(installedAgo)]
    // Whose it is; nobody having looked at it is said on its page and before it is installed.
    : [theirs?.provider || COPY.trustBucket(key), key !== 'official' && skill.source && sourceLabel(skill.source), theirs?.hostname];
  const flagged = mine?.scanVerdict && (mine.scanVerdict.toLowerCase() !== 'safe' || !!mine.scanFindingCount);
  return (
    <li className="st-card" data-testid="skill-card" data-skill-enabled={mine ? String(mine.enabled !== false) : undefined}>
      <SkillTile name={skill.name} category={skill.category} tags={skill.tags} />
      <div>
        <h3 className="st-name">
          {/* Its name covers the card, so a card is ONE stop for the keyboard and the action stays separate.
              The store finds this button by id to give the focus back. */}
          <button type="button" onClick={onOpen} data-skill-open={skill.id}>{skill.name}</button>
          {checked && <span role="img" title={COPY.trustHelp(key)} aria-label={COPY.trustBucket(key)}><Icon name="verified" /></span>}
        </h3>
        <span className="st-meta">{about.filter(Boolean).join(' · ')}</span>
        {(skill.description || theirs?.provenanceNote) && <p className="st-about">{skill.description || theirs?.provenanceNote}</p>}
        {(mine?.enabled === false || flagged || (mine?.incompatible && mine.platforms)) && (
          <div className="st-flags">
            {/* TASK-452: `enabled` is computed from Hermes' own `skills.disabled`, and this is where it is shown. */}
            {mine?.enabled === false && <span title={COPY.skillDisabledHelp}><Status>{COPY.skillDisabled}</Status></span>}
            {flagged && <Status tone="warn">{COPY.scanFlagged(mine?.scanFindingCount || 0)}</Status>}
            {mine?.incompatible && mine.platforms && <Status tone="warn">{COPY.platformOnly(mine.platforms.map(platformName))}</Status>}
          </div>
        )}
        <div className="st-do">
          {action}
          {typeof theirs?.installCount === 'number' && <span className="st-meta">{theirs.installCount.toLocaleString()} <Icon name="download" /></span>}
        </div>
      </div>
    </li>
  );
}

export function SkillGrid({ children, busy }: { children: ReactNode; busy?: boolean }) {
  return <ul className="st-grid" role="list" aria-busy={busy || undefined}>{children}</ul>;
}

/** What went wrong, in full: it used to be cut to one line, with the rest in a hint no finger can open. */
function Refused({ state }: { state: { status: string; message?: string } }) {
  return <span className="st-says" data-tone={state.status === 'unknown' ? 'warn' : 'bad'}>{state.message}</span>;
}

/** Install, how the install goes, or remove: whichever this skill of the store is at. */
export function BrowseAction({ skill, changes, big }: { skill: HermesSkill; changes: SkillChanges; big?: boolean }) {
  const COPY = useCopy();
  const state = changes.progress[skill.id];
  const target = changes.uninstallTargetFor(skill);
  const remove = target && <Button kind="quiet" small={!big} icon="delete" onClick={() => changes.setConfirmUninstall(target)}>{COPY.remove}</Button>;
  const doing = state?.removing ? COPY.removing : COPY.installing;
  if (state?.status === 'working') return <div className="st-wait"><Status tone="busy">{doing}</Status><Working label={doing} /></div>;
  if (state?.status === 'error' || state?.status === 'unknown') {
    return (
      <>
        <Refused state={state} />
        {/*
          The button has to be the one the message asks for. A hub row
          exists for this skill, so the install just failed over a copy that
          is ON the device — the two refusals that say so ("remove it from
          the Skills store and install it again", and the leftover a
          rollback could not undo) both name removal as the next step, and
          Retry is the one action that cannot work: the installer meets the
          lock entry and exits 0 without fetching. `target` is null for
          anything the store cannot remove, so a skill that is genuinely not
          installed keeps Retry.
        */}
        {remove || <Button small={!big} icon="refresh" onClick={() => changes.setConfirmInstall(skill)}>{COPY.retry}</Button>}
      </>
    );
  }
  if (state?.status === 'success' || changes.isInstalled(skill)) return <><Status tone="good">{COPY.installed}</Status>{remove}</>;
  return <span data-testid="skill-install-btn"><Button kind={big ? 'main' : 'key'} small={!big} icon="download" onClick={() => changes.setConfirmInstall(skill)}>{COPY.install}</Button></span>;
}

/** Where a skill of this box came from, for the two kinds the store cannot remove. */
export function FixedOrigin({ origin }: { origin: InstalledHermesSkill['origin'] }) {
  const COPY = useCopy();
  return <span className="st-meta" title={origin === 'local' ? COPY.originLocalHelp : undefined}>{origin === 'builtin' ? COPY.builtinLocked : COPY.originLocal}</span>;
}

/** A skill that is on this box: remove it, when the store may. */
export function InstalledAction({ skill, changes, big }: { skill: InstalledHermesSkill; changes: SkillChanges; big?: boolean }) {
  const COPY = useCopy();
  const state = changes.progress[skill.id];
  if (state?.status === 'working') return <div className="st-wait"><Status tone="busy">{COPY.removing}</Status><Working label={COPY.removing} /></div>;
  if (state?.status === 'error' || state?.status === 'unknown') return <Refused state={state} />;
  // Only skills the STORE installed are removable: `hermes skills uninstall`
  // works off the hub lock, so offering Remove for a bundled skill or one
  // the agent wrote itself would be a button that can only fail.
  if (!isRemovableOrigin(skill.origin)) return <FixedOrigin origin={skill.origin} />;
  return (
    <Button kind="quiet" small={!big} icon="delete" onClick={() => changes.setConfirmUninstall({ name: skill.id, key: skill.id, identifier: skill.identifier, label: skill.name || skill.id })}>
      {COPY.remove}
    </Button>
  );
}
