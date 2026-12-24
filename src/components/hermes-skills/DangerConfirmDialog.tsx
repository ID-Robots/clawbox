'use client';

import { useState } from 'react';
import { Button, Check, Dialog, Fold, Icon, Note, Pad } from '@/components/kit';
import type { SkillDangerWarning } from '@/lib/hermes-skill-capabilities';
import { useCopy } from './copy';

// TASK-452 — the dialog a customer sees when the device's own scanner flagged
// the skill they asked for.
//
// The ruling (2026-08-24): WARN and CONFIRM, never hard-block, and the same
// flow at every trust tier including `official`. So this is not an error state
// with an OK button — it is a decision, and it is built to be made honestly:
//
//   * the headline is what the skill CAN DO to the device, in the customer's
//     words ("run commands on your device"), derived from the scan rather than
//     quoting its pattern ids;
//   * the scanner's own findings are still there, one click away, because a
//     summary nobody can check is not evidence;
//   * the confirm button is disabled until a checkbox is ticked, so the
//     decision cannot be made by muscle memory — the plain ConfirmDialog's
//     "press Enter" affordance is exactly wrong here;
//   * Cancel is first in DOM order, so the shared focus trap lands there.

const CAPABILITY_ICONS: Record<string, string> = {
  shell: 'terminal',
  filesystem: 'folder_open',
  network: 'public',
  credentials: 'key',
  browser: 'web',
  system: 'settings',
  agentInstructions: 'smart_toy',
  other: 'help',
};

export function DangerConfirmDialog({ warning, onConfirm, onCancel }: {
  warning: SkillDangerWarning;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const COPY = useCopy();
  const [understood, setUnderstood] = useState(false);
  const { critical, high } = warning.severityCounts;
  const capabilities = warning.capabilities.filter((c) => c.id !== 'other');
  const otherCount = warning.capabilities.find((c) => c.id === 'other')?.count ?? 0;

  return (
    <Dialog
      open
      alert
      onClose={onCancel}
      testId="skill-danger-dialog"
      title={COPY.dangerTitle(warning.name)}
      actions={
        <>
          <Button onClick={onCancel}>{COPY.dangerCancel}</Button>
          <Button kind="danger" onClick={onConfirm} disabled={!understood} testId="skill-danger-confirm">{COPY.dangerInstallAnyway}</Button>
        </>
      }
    >
      <Note tone="warn" live={false}>{COPY.dangerLead(warning.verdict || 'flagged')}</Note>
      <div>
        <p style={{ fontWeight: 600 }}>{COPY.dangerCanDo}</p>
        {capabilities.length > 0 ? (
          <ul className="hs-can" data-testid="skill-danger-capabilities">
            {capabilities.map((c) => (
              <li key={c.id}>
                <Icon name={CAPABILITY_ICONS[c.id] || 'help'} />
                <span>
                  {COPY.capability(c.id)}
                  {c.locations.length > 0 && <span className="k-small" style={{ display: 'block', overflowWrap: 'anywhere' }}>{c.locations.join(', ')}</span>}
                </span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="k-small">{COPY.dangerNoCapabilities}</p>
        )}
        {otherCount > 0 && <p className="k-small">{COPY.dangerOther(otherCount)}</p>}
      </div>
      {/* The trust tier is shown precisely BECAUSE it used to be the reason
          nobody was asked: an `official` skill with a dangerous verdict was
          installed silently. Naming it here makes the exemption visible. */}
      <p className="k-small">{COPY.dangerTrustNote}</p>
      {warning.findings.length > 0 && (
        <Fold title={COPY.dangerShowFindings(warning.findings.length)} about={critical > 0 || high > 0 ? COPY.dangerSeverity(critical, high) : undefined}>
          <Pad>
            <ul className="hs-finds" data-testid="skill-danger-findings">
              {warning.findings.map((f, i) => (
                <li key={`${f.patternId || 'f'}-${i}`}>
                  <strong>{(f.severity || 'info').toUpperCase()}</strong> <span className="k-code">{[f.category, f.file && `${f.file}${f.line ? `:${f.line}` : ''}`].filter(Boolean).join(' ')}</span>
                  {f.description && <span className="k-small" style={{ display: 'block' }}>{f.description}</span>}
                </li>
              ))}
            </ul>
          </Pad>
        </Fold>
      )}
      <Check on={understood} onChange={setUnderstood} label={COPY.dangerUnderstand} testId="skill-danger-understood" />
    </Dialog>
  );
}
