'use client';

import { Note } from '@/components/kit';
import { type HermesSkillDetail, sourceLabel } from '@/lib/hermes-skills';
import { ConfirmDialog } from './ConfirmDialog';
import { useCopy } from './copy';
import { DangerConfirmDialog } from './DangerConfirmDialog';
import type { SkillChanges } from './useSkillChanges';

/** What is asked before a skill comes, goes, or comes although the check found something in it. */
export function Questions({ changes, detail }: { changes: SkillChanges; detail: HermesSkillDetail | null }) {
  const COPY = useCopy();
  const { confirmInstall: coming, confirmUninstall: going, danger, setConfirmInstall, setConfirmUninstall, setDanger } = changes;
  const key = COPY.trustKey(coming?.trust);
  return (
    <>
      {coming && (
        <ConfirmDialog title={COPY.installTitle(coming.name)} icon="download" confirmLabel={COPY.install} onConfirm={() => void changes.doInstall(coming)} onCancel={() => setConfirmInstall(null)}>
          {key === 'official' || key === 'trusted' ? <p>{COPY.installTrustedBody}</p> : <Note tone="warn" live={false}>{COPY.installCommunityBody}</Note>}
          {detail?.requirements?.secrets.length ? <p>{COPY.installWillAsk(detail.requirements.secrets.map((s) => s.label))}</p> : null}
          <p className="k-small" style={{ overflowWrap: 'anywhere' }}><span className="k-code">{coming.id}</span> {[coming.source && sourceLabel(coming.source), COPY.trustBucket(key)].filter(Boolean).join(' · ')}</p>
        </ConfirmDialog>
      )}
      {going && (
        <ConfirmDialog title={COPY.uninstallTitle(going.label ?? going.name)} icon="delete" tone="danger" confirmLabel={COPY.remove} onConfirm={() => void changes.doUninstall(going)} onCancel={() => setConfirmUninstall(null)}>
          <p>{COPY.uninstallBody(detail?.install?.installPath)}</p>
        </ConfirmDialog>
      )}
      {danger && <DangerConfirmDialog warning={danger.warning} onConfirm={() => void changes.doInstall(danger.skill, true)} onCancel={() => setDanger(null)} />}
    </>
  );
}
